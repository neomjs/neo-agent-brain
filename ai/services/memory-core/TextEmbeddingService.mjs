import {GoogleGenerativeAI, GoogleGenerativeAIAbortError} from '@google/generative-ai';
import aiConfig                                           from '../../mcp/server/memory-core/config.mjs';
import Base                                               from 'neo.mjs/src/core/Base.mjs';
import {resolveCompletedPrefix, resolveDispatchPlan, resolveEmbeddingTaskBudget}
                                                                          from './helpers/embeddingDispatchPlan.mjs';
import logger                                                             from '../../mcp/server/memory-core/logger.mjs';
import OllamaProvider                                                     from '../../provider/Ollama.mjs';
import {isEmbeddingContextBelowSafeBand}                                  from '../../embeddingSafeBand.mjs';
import {withLmsEmbeddingInputSuffix}                                      from '../shared/vector/lmsEmbeddingInputSuffix.mjs';
import {createProviderActivityLifecycle, observeUnqueuedProviderActivity} from '../shared/providerActivityLedger.mjs';
import EmbeddingAdmission                                                 from './helpers/EmbeddingAdmission.mjs';
import MemoryCoreRecorderService                                          from './MemoryCoreRecorderService.mjs';
import {readSecretCarrier}                                                from '../shared/secretCarrier.mjs';
import {refuseZeroVectors}                                                from './helpers/refuseZeroVectors.mjs';
import {
    OPENAI_COMPATIBLE_REQUEST_TIMEOUT_CODE,
    PROVIDER_TIMEOUT_CODE,
    isProviderTimeoutCode
}                                                                         from '../../provider/createTimeoutError.mjs';
import {
    assertServedModel,
    hostedModelAliasesAllowed,
    isModelMismatchCode
}                                                                         from '../../provider/createStreamFailureError.mjs';
import {bytesToTokens, emitConsumerFriction}                              from './helpers/consumerFrictionHelper.mjs';

const DEFAULT_OPENAI_COMPATIBLE_REQUEST_TIMEOUT_MS = 60 * 60 * 1000;
const OPENAI_COMPATIBLE_CONTENTION_HTTP_ERROR_RE   = /openAiCompatible embedding error HTTP (408|429|503|504):/;
const EMBEDDING_OPERATION_LABEL_MAX_LENGTH         = 120;
const ABORT_REASON_CODES                           = [
    'ABORT_ERR',
    'EMBEDDING_PROBE_TIMEOUT',
    OPENAI_COMPATIBLE_REQUEST_TIMEOUT_CODE,
    PROVIDER_TIMEOUT_CODE
];
const ABORT_REASON_NAMES = ['AbortError', 'Error', 'GoogleGenerativeAIAbortError'];

/**
 * @summary Source-owned code for an embedding request whose configured model is not resident.
 *
 * This shared Memory Core service must not mint a downstream Knowledge Base `KB_*` code. The KB
 * ingestion boundary translates this provider-neutral cause into its own durable vocabulary.
 * @type {String}
 */
export const EMBEDDING_MODEL_NOT_RESIDENT_CODE = 'EMBEDDING_MODEL_NOT_RESIDENT';

/**
 * @summary Disposition for a model that WAS resident at preflight and is gone by the time the batch
 * reaches a later chunk. Carried BESIDE the code, never instead of it.
 *
 * Distinct from {@link EMBEDDING_MODEL_NOT_RESIDENT_CODE} because the two demand OPPOSITE responses and
 * were previously indistinguishable. *Never resident* is a deployment or configuration fault — the wrong
 * identifier, an unloaded model, a mis-pointed host — and no amount of retrying fixes it. *Evicted
 * mid-batch* means the configuration was correct and a co-resident model took the slot, which is a
 * capacity and co-residency question. Reporting both as "not resident" sends an operator to re-check a
 * configuration that was already right.
 *
 * The distinction is free: residency is already observed at preflight, so this only requires remembering
 * that it was, rather than probing again per chunk — which at stock leaves would add ~13,000 `lms` CLI
 * spawns to a full corpus sync.
 * @type {String}
 */
export const EMBEDDING_RESIDENCY_EVICTED_MID_BATCH = 'evicted-mid-batch';

/**
 * @summary Disposition for a model that was never observed resident for this operation.
 * @type {String}
 */
export const EMBEDDING_RESIDENCY_NEVER_RESIDENT = 'never-resident';

/**
 * @summary Stamps a source-owned error code on an error instance and returns it.
 * @param {Error} error The error instance to tag.
 * @param {String} code Source-owned error code constant.
 * @returns {Error}
 */
function markErrorCode(error, code) {
    error.code = code;
    return error
}

/**
 * @summary Source-owned code for a batch embedding abandoned at a cooperative lease yield-point.
 *
 * A yield MUST be distinguishable from a failure at the consumer boundary: the caller has to release the
 * heavy-maintenance lease and resume on the next sweep, never spend its retry budget re-attempting work it
 * deliberately stopped. Returning a partial embedding array cannot express that — it would silently
 * misalign with the caller's `ids` at upsert time.
 * @type {String}
 */
export const EMBEDDING_BATCH_YIELDED_CODE = 'EMBEDDING_BATCH_YIELDED';

/**
 * @summary Source-owned code for a current embedding input classified beyond provider context.
 *
 * Minted when Neo's bounded LM Studio token estimate exceeds an otherwise policy-compliant resident
 * context, or when an OpenAI-compatible provider returns the exact structured
 * `exceed_context_size_error` refusal. If the resident itself is below the declared lane policy,
 * that repairable context cause takes precedence because reloading the model may make the same input
 * fit. A truncated embedding must never be stored, so the KB boundary rejects only this input cause.
 *
 * This shared Memory Core service must not mint a downstream Knowledge Base `KB_*` code; the KB
 * ingestion boundary translates this cause into its own durable vocabulary.
 * @type {String}
 */
export const EMBEDDING_INPUT_TRUNCATED_CODE = 'EMBEDDING_INPUT_TRUNCATED';

/**
 * @summary Source-owned code for a loaded embedding context below Neo's active lane contract.
 *
 * A resident may be below the configured requirement or safe-processing band while still holding
 * the current input. That is a repairable deployment/context-policy mismatch, not proof that this
 * input was or would be truncated. Knowledge Base therefore translates it distinctly and keeps it
 * deferrable rather than discarding work under the permanent-input refusal.
 * @type {String}
 */
export const EMBEDDING_CONTEXT_INSUFFICIENT_CODE = 'EMBEDDING_CONTEXT_INSUFFICIENT';

/**
 * @summary Recognizes the pinned llama.cpp context-overflow refusal without provider-prose inference.
 * @param {Number} statusCode HTTP status code.
 * @param {String} body Raw response body.
 * @returns {Boolean}
 */
function isStructuredEmbeddingContextOverflow(statusCode, body) {
    if (statusCode !== 400 || typeof body !== 'string' || body.length === 0) return false;

    try {
        const payload = JSON.parse(body),
              detail  = payload?.error ?? payload;

        return detail?.code === 400 && detail?.type === 'exceed_context_size_error' &&
            Number.isSafeInteger(detail.n_prompt_tokens) && detail.n_prompt_tokens > 0 &&
            Number.isSafeInteger(detail.n_ctx) && detail.n_ctx > 0 &&
            detail.n_prompt_tokens >= detail.n_ctx
    } catch {
        return false
    }
}

/**
 * @summary Classifies a cooperative batch-yield abandonment at the consumer boundary.
 * @param {Error} error The error raised by a batch embedding call.
 * @returns {Boolean}
 */
export function isEmbeddingBatchYieldError(error) {
    return error?.code === EMBEDDING_BATCH_YIELDED_CODE
}

/**
 * @summary Orders accumulated provider-chunk results into a caller-aligned embedding array.
 *
 * The single producer for BOTH the resolved batch and the yield error's partial payload. Two call
 * sites re-deriving this ordering could disagree, and a disagreement here is a vector silently
 * upserted under the wrong id.
 * @param {Object[]} data Accumulated `{index, embedding}` entries.
 * @returns {number[][]}
 */
function toOrderedEmbeddings(data, expectedCount) {
    const ordered = data.slice().sort((a, b) => a.index - b.index);

    // The provider's `index` is the ONLY thing binding a vector to its input, and sorting alone does not
    // preserve it: a sparse response (`[{index: 1}]`) sorts to position 0, so the caller upserts input 1's
    // vector under input 0's id — no length mismatch, no error, a permanently wrong row. `expectedCount` is
    // derived from what was SENT, never from what came back, so a short response cannot define its own
    // correctness. Only after this check does array position equal provider index by construction.
    if (ordered.length !== expectedCount) {
        throw new Error(`openAiCompatible embedding response returned ${ordered.length} vector(s) for ${expectedCount} input(s); refusing to bind vectors to inputs by position`);
    }

    ordered.forEach((entry, position) => {
        if (entry.index !== position) {
            throw new Error(`openAiCompatible embedding response is not densely indexed: position ${position} carries provider index ${entry.index}; refusing to bind vectors to inputs by position`);
        }
    });

    return ordered.map(d => d.embedding)
}

/**
 * @summary Extracts the densely-indexed carried prefix and attaches its metadata to an error atomically.
 *
 * Single producer for BOTH failure-path work conservation and cooperative lease-yield abandonment.
 * Positional ordering is validated via {@link toOrderedEmbeddings} BEFORE any metadata property is
 * written, so an unprovable prefix throws cleanly without leaving a partial count on the error.
 *
 * @param {Error} error Failure or yield error to decorate.
 * @param {Object} options
 * @param {{chunkCount: Number, droppedChunkCount: Number, textCount: Number}} options.carried Measured prefix summary.
 * @param {Number} options.totalChunkCount Provider chunks the batch would otherwise have issued.
 * @param {Object[]} options.data Accumulated `{index, embedding}` entries for the batch.
 * @returns {Error}
 */
function attachCarriedEmbeddings(error, {carried, totalChunkCount, data}) {
    const embeddings = toOrderedEmbeddings(
        data.filter(entry => entry.index < carried.textCount),
        carried.textCount
    );

    return Object.assign(error, {
        completedChunkCount: carried.chunkCount,
        totalChunkCount,
        completedTextCount : carried.textCount,
        embeddings
    });
}

/**
 * @summary Allowed embedding call options mapped to `[predicate, expectedTypeDescription]`.
 * @type {Object<String, [Function, String]>}
 */
const EMBEDDING_OPTION_TYPES = {
    signal                  : [v => typeof v?.aborted === 'boolean' && typeof v?.addEventListener === 'function' && typeof v?.removeEventListener === 'function', 'an AbortSignal'],
    deadlineMs              : [v => Number.isFinite(v) && v > 0, 'a positive number'],
    operationLabel          : [v => typeof v === 'string', 'a string'],
    operationStage          : [v => typeof v === 'string', 'a string'],
    onProviderTimeout       : [v => typeof v === 'function', 'a function'],
    service                 : [v => typeof v === 'string', 'a string'],
    providerActivityRecorder: [v => v === null || typeof v === 'object', 'an object or null'],
    shouldYield             : [v => typeof v === 'function', 'a function']
};

/**
 * @summary Normalizes the additive embedding-call options without widening provider authority.
 * @param {Object} options Caller options.
 * @param {String} defaultOperationLabel Provider-scoped fallback label.
 * @returns {Object}
 */
function normalizeEmbeddingOptions(options, defaultOperationLabel) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError('TextEmbeddingService: options must be an object');
    }

    const unknownKeys = Object.keys(options).filter(key => !Object.hasOwn(EMBEDDING_OPTION_TYPES, key));

    if (unknownKeys.length > 0) {
        throw new TypeError(`TextEmbeddingService: unsupported embedding option(s): ${unknownKeys.join(', ')}`);
    }

    for (const [key, [isValid, expected]] of Object.entries(EMBEDDING_OPTION_TYPES)) {
        if (options[key] !== undefined && !isValid(options[key])) {
            throw new TypeError(`TextEmbeddingService: options.${key} must be ${expected}`);
        }
    }

    if (options.deadlineMs !== undefined && options.signal === undefined) {
        throw new TypeError('TextEmbeddingService: options.deadlineMs requires options.signal');
    }

    const requestedLabel = options.operationLabel?.trim() || defaultOperationLabel;

    return {
        deadlineMs              : options.deadlineMs,
        operationLabel          : requestedLabel.substring(0, EMBEDDING_OPERATION_LABEL_MAX_LENGTH),
        operationStage          : options.operationStage || 'unknown',
        onProviderTimeout       : options.onProviderTimeout,
        providerActivityRecorder: options.providerActivityRecorder === undefined
            ? MemoryCoreRecorderService
            : options.providerActivityRecorder,
        service    : options.service || 'unknown',
        shouldYield: options.shouldYield,
        signal     : options.signal
    };
}

/**
 * @summary Resolves the configured model identifier for one explicit embedding provider.
 * @param {String} provider Explicit embedding provider.
 * @returns {String}
 */
export function getEmbeddingModel(provider) {
    if (provider === 'openAiCompatible') return aiConfig.openAiCompatible.embeddingModel;
    if (provider === 'ollama') return aiConfig.ollama.embeddingModel || aiConfig.ollama.model;
    if (provider === 'gemini') return aiConfig.embeddingModel;

    return 'unknown';
}

/**
 * @summary Records one admitted batch at the recorder that owns its current process.
 *
 * This is best-effort observability: a recorder failure must not change provider behavior. Calling
 * it only at the final provider branch excludes invalid and pre-aborted requests from the ratio.
 * @param {Object|null} recorder Process-local telemetry recorder.
 * @param {String[]} texts Batch inputs admitted to provider work.
 * @returns {void}
 */
function recordEmbeddingSubmissions(recorder, texts) {
    if (typeof recorder?.recordEmbeddingSubmissions !== 'function') return;

    try {
        recorder.recordEmbeddingSubmissions({texts, submittedAt: Date.now()});
    } catch (error) {
        logger.warn('[TextEmbeddingService] Failed to record embedding identities:', error.message);
    }
}

/**
 * @summary Restores an Error-valued caller abort reason or creates the bounded structural fallback.
 * @param {AbortSignal} signal Aborted upstream signal.
 * @param {String} operationLabel Bounded operation label.
 * @returns {Error}
 */
function getEmbeddingAbortError(signal, operationLabel) {
    if (signal?.reason instanceof Error) return signal.reason;

    return Object.assign(new Error(`${operationLabel} aborted`), {
        name: 'AbortError',
        code: 'ABORT_ERR',
        operationLabel
    });
}

/**
 * @summary Distinguishes caller cancellation from an earlier provider failure that already won the race.
 * @param {Error} error Observed adapter/provider error.
 * @param {AbortSignal|undefined} signal Caller signal.
 * @returns {Boolean}
 */
function isCallerAbortError(error, signal) {
    if (!signal?.aborted) return false;
    if (error === signal.reason) return true;

    return error?.name === 'AbortError' ||
        error instanceof GoogleGenerativeAIAbortError ||
        error?.code === 'ABORT_ERR';
}

/**
 * @summary Normalizes an adapter/transport error into the caller's abort error when upstream aborted.
 * @param {Error} error Observed adapter or transport error.
 * @param {AbortSignal|undefined} signal Caller cancellation signal.
 * @param {String} operationLabel Bounded operation label.
 * @returns {Error}
 */
function normalizeAbortError(error, signal, operationLabel) {
    return isCallerAbortError(error, signal) ? getEmbeddingAbortError(signal, operationLabel) : error;
}

/**
 * @summary Settles one provider-activity lifecycle row with the current timestamp.
 * @param {Object} lifecycle Activity lifecycle handle from `createProviderActivityLifecycle`.
 * @param {Boolean} success Whether the provider call succeeded.
 * @param {String} [failureStage] Optional ledger failure stage (`'queue'`).
 * @returns {void}
 */
function settleLifecycle(lifecycle, success, failureStage) {
    lifecycle.onSettled(failureStage ? {completedAt: Date.now(), failureStage, success} : {completedAt: Date.now(), success});
}

/**
 * @summary Classifies OpenAI-compatible model-load/residency error shapes (`'A'`, `'B'`, `'C'`), or `null`.
 * @param {String} [message=''] Error message from the HTTP transport.
 * @returns {'A'|'B'|'C'|null}
 */
function classifyModelLoadErrorShape(message = '') {
    const isModelLoad = (message.includes('HTTP 400') && (
        message.includes('Model was unloaded') ||
        (message.includes('Failed to load model') && message.includes('Operation canceled'))
    )) || message.includes('HTTP 404');

    if (!isModelLoad) return null;

    return message.includes('Model was unloaded') ? 'A' : message.includes('HTTP 404') ? 'C' : 'B';
}

/**
 * @summary Estimates the largest text input in an embedding request.
 *
 * Providers truncate each input string independently, so batch safety uses the
 * largest member rather than the aggregate byte length of the whole batch envelope.
 * @param {String|String[]} inputData The text or array of texts to embed.
 * @returns {{inputBytes: Number, inputTokensEstimate: Number}}
 */
function getEmbeddingInputEstimate(inputData) {
    const texts      = Array.isArray(inputData) ? inputData : [inputData];
    let   inputBytes = 0;

    for (const text of texts) {
        inputBytes = Math.max(inputBytes, Buffer.byteLength(typeof text === 'string' ? text : '', 'utf8'));
    }

    return {inputBytes, inputTokensEstimate: bytesToTokens(inputBytes)};
}

/**
 * @summary Computes the admission shape one queued OpenAI-compatible post presents to the gate.
 *
 * `Array.isArray` is load-bearing, NOT defensive: a scalar `inputData` is a string whose `.length`
 * is character count rather than input count. Only an array's length is a task count.
 * @param {Object} task Queued post.
 * @returns {{weight: Number, priority: String}}
 */
function getOpenAiCompatibleAdmissionShape(task) {
    return {
        weight  : Array.isArray(task?.inputData) ? EmbeddingAdmission.normaliseWeight(task.inputData.length) : 1,
        priority: task?.priority
    };
}

/**
 * @summary Fails synchronously before an aborted embedding phase can start more local work.
 * @param {AbortSignal|undefined} signal Upstream cancellation signal.
 * @param {String} operationLabel Bounded operation label.
 * @param {Object} [operation] Mutable local-phase record for causal abort identity.
 * @returns {void}
 */
function throwIfEmbeddingAborted(signal, operationLabel, operation) {
    if (!signal?.aborted) return;

    const error = getEmbeddingAbortError(signal, operationLabel);

    if (operation) operation.callerAbortError = error;
    throw error;
}

/**
 * @summary Builds a single-settlement wrapper with optional cleanup and abort-signal wiring.
 * @param {Function} resolve Promise resolve callback.
 * @param {Function} reject Promise reject callback.
 * @param {Object} [options]
 * @param {Function} [options.cleanup] Optional cleanup hook invoked once on first settlement.
 * @param {AbortSignal} [options.signal] Optional cancellation signal to listen on.
 * @param {Function} [options.onAbort] Abort callback bound with `{once: true}` and detached on settlement.
 * @returns {{detachAbort: Function, isSettled: Function, resolve: Function, reject: Function}}
 */
function createSingleSettler(resolve, reject, {cleanup, signal, onAbort} = {}) {
    let settled = false;

    const detachAbort = () => signal && onAbort && signal.removeEventListener('abort', onAbort),
          settle      = (fn, value) => {
              if (settled) return false;

              settled = true;
              detachAbort();
              cleanup?.();
              fn(value);
              return true;
          };

    if (signal && onAbort) signal.addEventListener('abort', onAbort, {once: true});

    return {
        detachAbort,
        isSettled: () => settled,
        resolve  : value => settle(resolve, value),
        reject   : error => settle(reject, error)
    };
}

/**
 * @summary Settles one caller abort without abandoning the already-dispatched provider promise.
 *
 * Native Ollama can continue computing after the client socket closes. The caller therefore gets
 * its exact abort reason promptly, while `providerPromise` remains independently handled and the
 * provider-activity lifecycle stays open until the provider response or provider-owned timeout.
 * The source tag lives on the local operation record rather than the caller-owned Error, which may
 * be frozen and must never be mutated.
 *
 * @param {Object} options
 * @param {Promise<*>} options.providerPromise Independently observed provider operation.
 * @param {AbortSignal|undefined} options.signal Caller-owned cancellation signal.
 * @param {String} options.operationLabel Bounded operation label.
 * @param {Object} options.operation Mutable local-phase observability record.
 * @param {Object} options.providerOutcome Direct raw-provider settlement latch.
 * @returns {Promise<*>}
 */
function settleCallerWhileProviderContinues({providerPromise, signal, operationLabel, operation, providerOutcome}) {
    if (!signal) return providerPromise;

    return new Promise((resolve, reject) => {
        // Provider settlement callbacks registered before this abort are already queued.
        // Giving them one microtask preserves a provider error that causally won first,
        // while a genuinely pending provider still loses promptly to caller cancellation.
        const onAbort = () => queueMicrotask(() => {
                  if (settler.isSettled() || providerOutcome.state !== 'pending') return;

                  operation.callerAbortError = getEmbeddingAbortError(signal, operationLabel);
                  operation.phase            = 'caller-aborted-provider-pending';
                  settler.reject(operation.callerAbortError);
              }),
              settler = createSingleSettler(resolve, reject, {signal, onAbort});

        providerPromise.then(settler.resolve, settler.reject);
        if (signal.aborted) onAbort();
    });
}

/**
 * @summary Waits on a Neo-owned timer that is cancelled and detached on upstream abort.
 * @param {Number} delayMs Delay in milliseconds.
 * @param {AbortSignal|undefined} signal Upstream cancellation signal.
 * @param {String} operationLabel Bounded operation label.
 * @returns {Promise<void>}
 */
function waitForAbortableDelay(delayMs, signal, operationLabel) {
    throwIfEmbeddingAborted(signal, operationLabel);

    return new Promise((resolve, reject) => {
        let timer;

        const onAbort = () => settler.reject(getEmbeddingAbortError(signal, operationLabel)),
              settler = createSingleSettler(resolve, reject, {signal, onAbort, cleanup: () => clearTimeout(timer)});

        timer = setTimeout(() => settler.resolve(), Math.max(0, delayMs || 0));
        if (signal?.aborted) onAbort();
    });
}

/**
 * @summary Projects an abort error into a bounded structural log reason.
 * @param {Error} error Caller or provider abort error.
 * @returns {String}
 */
function describeEmbeddingAbortReason(error) {
    if (ABORT_REASON_CODES.includes(error?.code)) return error.code;

    return ABORT_REASON_NAMES.includes(error?.name) ? error.name : 'Error';
}

/**
 * @summary Emits bounded, input-free observability for one caller-owned embedding abort.
 * @param {Object} options Abort observation.
 * @returns {void}
 */
function logEmbeddingAbort({provider, operation, error}) {
    logger.warn('[TextEmbeddingService] embedding operation aborted.', {
        provider,
        operationLabel: operation.operationLabel,
        phase         : operation.phase,
        classification: error?.code === 'EMBEDDING_PROBE_TIMEOUT' ? 'consumer-probe-timeout' : 'upstream-abort',
        durationMs    : Math.max(0, Date.now() - operation.startedAt),
        reason        : describeEmbeddingAbortReason(error)
    });
}

/**
 * @summary The Gemini key from its two carriers, read at the use site: the value leaf, else the file
 * sibling read at this call; `''` when neither is set, an error naming both leaves when both are.
 * @returns {String}
 */
function readGeminiApiKey() {
    return readSecretCarrier({value: aiConfig.geminiApiKey, file: aiConfig.geminiApiKeyFile, valueName: 'geminiApiKey', fileName: 'geminiApiKeyFile'});
}

/**
 * Determines whether TextEmbeddingService needs a Gemini embedding client for the active provider.
 * Kept pure so config-consolidation tests can pin the single-provider gate without
 * constructing the singleton or requiring a live `GEMINI_API_KEY`.
 * @param {Object} [cfg=aiConfig] aiConfig-shaped input.
 * @returns {Boolean}
 */
export function shouldInitializeGeminiEmbeddingClient(cfg = aiConfig) {
    return cfg.embeddingProvider === 'gemini';
}

/**
 * @summary Detects OpenAI-compatible embedding failures that indicate request contention or timeout.
 *
 * The existing unload retry handles LM Studio JIT-unload cases. This helper isolates the distinct
 * busy/queued request class so interactive single embeddings can retry without treating ordinary
 * model-load or malformed-request failures as contention.
 *
 * @param {Error} error The request error to classify.
 * @returns {Boolean}
 */
export function isOpenAiCompatibleContentionTimeoutError(error) {
    const code = error?.code || '';

    // Deliberately NOT `isProviderTimeoutCode`: this predicate answers "should the interactive
    // single-embed retry", which is a superset on one axis (the HTTP contention message) and a
    // subset on another — `PROVIDER_TIMEOUT` is absent because the OpenAI-compatible embedding
    // transport never stamps it. Swapping in the shared four-code predicate would widen contention
    // retry rather than deduplicate it, so the two classifiers stay separate on purpose.
    return code === OPENAI_COMPATIBLE_REQUEST_TIMEOUT_CODE ||
        code === 'ETIMEDOUT' ||
        code === 'ESOCKETTIMEDOUT' ||
        OPENAI_COMPATIBLE_CONTENTION_HTTP_ERROR_RE.test(error?.message || '');
}

/**
 * @summary Runs the caller-owned provider-timeout circuit hook BEFORE local admission advances —
 * the one ordered notification both local embedding providers share.
 *
 * **Why one helper rather than a branch per provider.** The two paths have genuinely different
 * admission machinery (native Ollama: a capped slot released on provider settlement; OpenAI-compatible:
 * a single-lane queue whose drain selects the next task immediately after a rejection), but they owe
 * the caller the identical *ordering* guarantee: if this attempt timed out, the caller's circuit is
 * told before anything else can be dispatched into the provider that just failed. Expressing that
 * ordering twice is what let it exist in only one of them.
 *
 * **What this helper does NOT own.** It does not create, hold, or reason about the tenant-run circuit;
 * it does not author the circuit-open reason; and it never converts a hook failure into an outcome.
 * The caller owns its `AbortController` and its distinct circuit-open error — this layer owns only
 * "typed timeout detected → notify synchronously → let the source error stand".
 *
 * **The containment cell, stated exactly.** A hook
 * that synchronously opens its circuit and *then* throws is contained here — the source provider error
 * survives, admission is not stalled, and a queued task's synchronous removal is not undone. A hook
 * that throws *before* opening its circuit is explicitly outside the guarantee: this layer will not
 * invent fallback circuit authority, so a later dispatch is possible and is the caller's contract to
 * keep, not this helper's to synthesize.
 *
 * @param {Object} options
 * @param {Error} options.error The settled provider failure to classify.
 * @param {Function} [options.onProviderTimeout] Caller-owned synchronous circuit hook.
 * @param {String} options.providerLabel Bounded provider name for the diagnostic log only.
 * @returns {Boolean} `true` when the error was a typed provider timeout (whether or not a hook ran).
 */
export function notifyProviderTimeout({error, onProviderTimeout, providerLabel}) {
    if (!isProviderTimeoutCode(error?.code)) return false;

    try {
        onProviderTimeout?.(error);
    } catch (hookError) {
        // The hook is an advisory circuit signal, never a replacement for the source provider error.
        // Preserve the timing-out repository's timeout identity even when a caller supplied a broken
        // hook, and keep the log bounded to structural error identity — never hook or prompt content.
        logger.warn(`[TextEmbeddingService] ${providerLabel} provider-timeout hook failed.`, {errorName: hookError?.name || 'Error'});
    }

    return true;
}

/**
 * @summary Formats the timeout value used in OpenAI-compatible embedding timeout errors.
 * @param {Number} requestTimeoutMs The timeout in milliseconds.
 * @returns {String}
 */
function describeOpenAiCompatibleTimeout(requestTimeoutMs) {
    return requestTimeoutMs === DEFAULT_OPENAI_COMPATIBLE_REQUEST_TIMEOUT_MS ? '1 hour' : `${requestTimeoutMs}ms`;
}

/**
 * @summary Fails loudly when a resolved positive-number config leaf is invalid.
 * @param {Number} value Resolved numeric config value.
 * @param {String} label Config label for the error message.
 * @returns {Number}
 */
function assertPositiveNumber(value, label) {
    if (!Number.isFinite(value) || value <= 0) {
        throw new TypeError(`TextEmbeddingService: ${label} must be a positive number, got ${value}`);
    }

    return value
}

/**
 * @summary Service for creating embedding vectors for text.
 *
 * This wrapper service interfaces with the Google Generative AI API (Gemini) to generate vector embeddings
 * for text inputs. These embeddings are essential for the semantic search capabilities of the memory
 * and summary collections.
 *
 * @class Neo.ai.services.memory-core.TextEmbeddingService
 * @extends Neo.core.Base
 * @singleton
 */
class TextEmbeddingService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.memory-core.TextEmbeddingService'
         * @protected
         */
        className: 'Neo.ai.services.memory-core.TextEmbeddingService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * @member {GoogleGenerativeAI|null} embeddingModel_=null
         * @protected
         * @reactive
         */
        embeddingModel_: null,
        /**
         * Lazy-instantiated `Neo.ai.provider.Ollama` instance used by the native
         * Ollama embedding-dispatch path. Created on first `embedText`/`embedTexts`
         * call with `explicitProvider === 'ollama'`. Tests inject a fake by setting
         * this directly via the singleton, bypassing the lazy-init path.
         * @member {Object|null} ollamaProvider_=null
         * @protected
         * @reactive
         */
        ollamaProvider_: null,
        /**
         * Optional test seam for LM Studio loaded-model context probes.
         * @member {Function|null} openAiCompatibleLoadedModelsProbe=null
         * @protected
         */
        openAiCompatibleLoadedModelsProbe: null
    }

    #openAiCompatiblePostQueue        = [];
    // A COUNT, not a boolean. The boolean it replaces was a single-worker re-entrancy guard, and it
    // was the real concurrency bound on this path: the dispatch loop above could issue N requests and
    // they queued behind one drain. Bounded by the declared parallelism, so the provider's own stated
    // width is the only authority.
    #openAiCompatiblePostQueueWorkers = 0;
    // Provider TASKS in flight, not posts. One multi-input POST is one task per input, and the budget
    // is written in tasks, so admission counts the same unit. The gate owns that count and the
    // interactive-headroom ceiling; this queue keeps only its ORDERING — selection among waiting posts
    // is a concern the native path never had, so it is not duplication with the native path.
    #openAiAdmission = new EmbeddingAdmission({
        resolveBudget   : () => resolveEmbeddingTaskBudget(aiConfig.localModels.embedding.parallel),
        createAbortError: getEmbeddingAbortError
    });

    // Native Ollama admission control. This path reached the provider through
    // `observeUnqueuedProviderActivity` — which observes and does NOT admit — so its concurrency was
    // emergent from caller count. Four callers meant four resident-model requests, which is the
    // observed shape on a real plane rather than a hypothetical one.
    //
    // The cap is resolved by a FUNCTION, not captured as a number: an operator override then takes
    // effect on the next admission rather than at the next process start. The gate throws on a value
    // it cannot honour — a fractional cap would report one number while admitting its ceiling, and a
    // non-finite cap turns the lane into either an unbounded path or a permanent stall.
    #ollamaAdmission = new EmbeddingAdmission({
        resolveBudget   : () => aiConfig.ollama.maxInFlightEmbeddings,
        createAbortError: getEmbeddingAbortError
    });

    /**
     * @param {Object} config The configuration object.
     */
    construct(config) {
        super.construct(config);

        if (shouldInitializeGeminiEmbeddingClient(aiConfig)) {
            const apiKey = readGeminiApiKey();
            if (!apiKey) {
                logger.warn('⚠️  [TextEmbeddingService] no Gemini key is set (geminiApiKey or geminiApiKeyFile). Semantic search features with Gemini will be unavailable.');
            } else {
                const genAI = new GoogleGenerativeAI(apiKey);
                this.embeddingModel = genAI.getGenerativeModel({model: aiConfig.embeddingModel});
            }
        }
    }

    /**
     * @summary Queues OpenAI-compatible embedding posts behind an interactive-first scheduler.
     *
     * A local OpenAI-compatible engine schedules TASKS: one multi-input embedding POST expands to one
     * task per input. This queue owns admission ORDER **and** admission VOLUME — it lets a
     * latency-sensitive single embedding overtake queued KB-sync batch work, and it is the only place
     * that can bound total outstanding tasks, because it is the only place every caller is visible.
     * `resolveDispatchPlan` still reserves per `embedTexts` call, and that reservation is sound for
     * one caller and insufficient for two: each satisfies its own and they jointly fill the budget.
     *
     * @param {String|String[]} inputData The text or array of texts to embed.
     * @param {Object} options The `#postOpenAiCompatible` retry/timeout options.
     * @param {'interactive'|'batch'} priority The request lane priority.
     * @returns {Promise<Object>}
     * @private
     */
    #enqueueOpenAiCompatiblePost(inputData, options, priority) {
        const {operation, operationLabel, providerActivity, providerActivityRecorder, signal} = options;
        const lifecycle                                                                       = createProviderActivityLifecycle({
            recorder: providerActivityRecorder,
            activity: {...providerActivity, model: 'unknown', priority}
        });

        options.providerActivityLifecycle = lifecycle;
        throwIfEmbeddingAborted(signal, operationLabel);
        lifecycle.onEnqueued({enqueuedAt: Date.now()});

        return new Promise((resolve, reject) => {
            const onAbort = () => {
                      if (task.dispatched || settler.isSettled()) return;

                      const taskIndex = this.#openAiCompatiblePostQueue.indexOf(task);

                      if (taskIndex !== -1) this.#openAiCompatiblePostQueue.splice(taskIndex, 1);

                      settleLifecycle(lifecycle, false, 'queue');
                      settler.reject(getEmbeddingAbortError(signal, operationLabel));
                  },
                  settler = createSingleSettler(resolve, reject, {signal, onAbort}),
                  task    = {
                      dispatched            : false,
                      inputData,
                      interactiveBypassCount: 0,
                      options,
                      priority,
                      lifecycle,
                      resolve               : settler.resolve,
                      reject                : settler.reject,
                      markDispatched        : () => {
                          task.dispatched = true;
                          settler.detachAbort();
                      }
                  };

            if (signal?.aborted) {
                onAbort();
                return;
            }

            operation.phase = 'queued';
            this.#openAiCompatiblePostQueue.push(task);
            this.#drainOpenAiCompatiblePostQueue();
        });
    }

    /**
     * @summary Admits queue workers up to the declared parallelism, preferring interactive work.
     *
     * Every worker selects through {@link #peekNextOpenAiCompatiblePostQueueIndex}, so the
     * interactive-first fairness contract is unchanged: an interactive item still overtakes queued
     * batch work, and it now becomes runnable when any worker frees rather than only the single one.
     *
     * No latency claim is made here. Whether that reduces interactive wait in practice depends on the
     * engine's own scheduling and has not been measured; what IS structural is the headroom, and it is
     * enforced HERE — batch posts are admitted only to `taskBudget - 1` while interactive posts may
     * use the whole budget, so a single-task interactive request has a slot to take rather than a
     * queue to wait behind. Enforcing it per call cannot hold: two batch callers each stay inside
     * their own reservation and jointly leave nothing free.
     *
     * Not `await`ed: a caller enqueues and waits on its own task's promise, never on the drain.
     * @returns {void}
     * @private
     */
    #drainOpenAiCompatiblePostQueue() {
        // Admission lives HERE, and the placement is the fix rather than a detail.
        // `resolveDispatchPlan` reserves headroom per `embedTexts` call, which is sound for one caller
        // and silently false for two: each satisfies its own reservation and they jointly overshoot the
        // budget the reservation exists to protect.
        //
        // A worker cannot enforce it by declining after being spawned. An async function that returns
        // before its first `await` runs synchronously to its `finally`, so the worker count is already
        // back down when control reaches this loop — which respawns it, and the pair spins without
        // bound. Admission must decide BEFORE a worker exists.
        const maxTasks = resolveEmbeddingTaskBudget(aiConfig.localModels.embedding.parallel);

        while (this.#openAiCompatiblePostQueueWorkers < maxTasks && this.#openAiCompatiblePostQueue.length > 0) {
            const {index} = this.#peekNextOpenAiCompatiblePostQueueIndex();

            // A slot withheld here returns the moment a settling worker re-drains.
            if (index === -1 || !this.#openAiAdmission.canAdmit(getOpenAiCompatibleAdmissionShape(this.#openAiCompatiblePostQueue[index]))) {
                break;
            }

            this.#openAiCompatiblePostQueueWorkers++;
            this.#runOpenAiCompatiblePostQueueWorker();
        }
    }

    /**
     * @summary Drains queued posts until the queue empties or admission declines, then retires.
     * @returns {Promise<void>}
     * @private
     */
    async #runOpenAiCompatiblePostQueueWorker() {
        try {
            while (this.#openAiCompatiblePostQueue.length > 0) {
                const {index: taskIndex, bypassedBatchIndex} = this.#peekNextOpenAiCompatiblePostQueueIndex();

                if (taskIndex === -1) break;

                const shape  = getOpenAiCompatibleAdmissionShape(this.#openAiCompatiblePostQueue[taskIndex]),
                      weight = shape.weight;

                // The drain admitted this worker once. A worker looping to a SECOND task re-checks,
                // because capacity may have been taken since. `canAdmit` rather than `tryAcquire`
                // because the post stays QUEUED when the answer is no.
                if (!this.#openAiAdmission.canAdmit(shape)) break;

                // Apply fairness bypass only when actually dispatching, so admission peeks remain side-effect-free.
                if (bypassedBatchIndex !== -1) this.#openAiCompatiblePostQueue[bypassedBatchIndex].interactiveBypassCount++;

                const task = this.#openAiCompatiblePostQueue.splice(taskIndex, 1)[0];

                task.markDispatched();
                this.#openAiAdmission.admit({weight});
                task.lifecycle.onStarted({startedAt: Date.now()});

                let result, err, ok = false;

                try {
                    result = await this.#postOpenAiCompatible(task.inputData, task.options);
                    ok     = true;
                } catch (error) {
                    err = error;
                }

                this.#openAiAdmission.release({weight});
                settleLifecycle(task.lifecycle, ok);

                if (ok) {
                    task.resolve(result);
                } else {
                    // The queue task owns final failure after `#postOpenAiCompatible` exhausts retries.
                    // Notify before `reject` so the caller's circuit opens before any continuation or
                    // subsequent queue selection dispatches into the provider that just failed.
                    notifyProviderTimeout({
                        error            : err,
                        onProviderTimeout: task.options?.onProviderTimeout,
                        providerLabel    : 'OpenAI-compatible'
                    });
                    task.reject(err);
                }
            }
        } finally {
            this.#openAiCompatiblePostQueueWorkers--;

            // Wake capacity once, on retirement, rather than after every settle. This worker's own
            // loop already re-checks admission and picks up freed capacity itself, so retirement is
            // the only moment another worker is genuinely needed.
            if (this.#openAiCompatiblePostQueue.length > 0) this.#drainOpenAiCompatiblePostQueue();
        }
    }

    /**
     * @summary Selects the next OpenAI-compatible queue item without starving either priority lane.
     *
     * One interactive item may overtake an already-waiting batch item. If both lanes remain queued,
     * the next selection admits the oldest batch before another interactive item can overtake it.
     * The counter advances on selections rather than elapsed time, keeping the fairness guarantee
     * deterministic and local to the queue that owns admission.
     *
     * @returns {{index: Number, bypassedBatchIndex: Number}}
     * @private
     */
    #peekNextOpenAiCompatiblePostQueueIndex() {
        const firstBatchIndex       = this.#openAiCompatiblePostQueue.findIndex(item => item.priority === 'batch'),
              firstInteractiveIndex = this.#openAiCompatiblePostQueue.findIndex(item => item.priority === 'interactive');

        if (firstBatchIndex === -1 || firstInteractiveIndex === -1) {
            return {index: firstInteractiveIndex === -1 ? firstBatchIndex : firstInteractiveIndex, bypassedBatchIndex: -1};
        }

        // The bypass is reported here and applied by {@link #runOpenAiCompatiblePostQueueWorker} only
        // when dispatch actually happens, keeping admission peeks side-effect-free.
        return this.#openAiCompatiblePostQueue[firstBatchIndex].interactiveBypassCount > 0
            ? {index: firstBatchIndex, bypassedBatchIndex: -1}
            : {index: firstInteractiveIndex, bypassedBatchIndex: firstBatchIndex};
    }

    /**
     * @summary Determines whether the active OpenAI-compatible endpoint is the orchestrator-owned LM Studio lane.
     *
     * OpenAI-compatible covers LM Studio, Ollama's compatibility surface, llama.cpp, vLLM, and
     * CI fixture servers. The `lms ps` loaded-context probe is valid only for the LM Studio CLI
     * lane, identified by the configured `orchestrator.lms.port` owning the provider host.
     *
     * @returns {Boolean}
     * @private
     */
    #shouldAssertOpenAiCompatibleEmbeddingContext() {
        // The probe seam deliberately does NOT answer this one. Context enforcement is lane-specific:
        // letting an injected probe imply the LMS lane would demand `contextLength` from seams that
        // supply only ids.
        if (Neo.config.unitTestMode || aiConfig.orchestrator.lms.enabled !== true) return false;

        const host = aiConfig.openAiCompatible.host;

        try {
            return new URL(host).port === aiConfig.orchestrator.lms.port;
        } catch (error) {
            throw new TypeError(`TextEmbeddingService: openAiCompatible.host must be a valid URL for embedding context enforcement, got '${host}': ${error.message}`);
        }
    }

    /**
     * @summary Reads and validates the active OpenAI-compatible / LM Studio embedding model metadata.
     *
     * Verifies served model identity across OpenAI-compatible endpoints (`GET /v1/models` or test seam),
     * and enforces loaded context metadata on the orchestrator-owned LM Studio lane (`lms ps`).
     *
     * @param {AbortSignal|undefined} signal Upstream cancellation signal.
     * @param {String} operationLabel Bounded operation label.
     * @param {Object} operation Mutable local-phase observability record.
     * @returns {Promise<{configuredContextLength: Number, loadedModel: Object, model: String}|null>}
     * @private
     */
    async #getOpenAiCompatibleEmbeddingRuntime(signal, operationLabel, operation) {
        operation.phase = 'preflight';
        throwIfEmbeddingAborted(signal, operationLabel);

        // Identity verification runs on every OpenAI-compatible endpoint with host + model outside
        // unitTestMode (or whenever a test installs `openAiCompatibleLoadedModelsProbe`).
        if (!this.openAiCompatibleLoadedModelsProbe && (
            Neo.config.unitTestMode || !aiConfig.openAiCompatible.host || !aiConfig.openAiCompatible.embeddingModel
        )) {
            return null;
        }

        const
            configuredContextLength = aiConfig.localModels.embedding.contextLimitTokens,
            timeoutMs               = aiConfig.orchestrator.providerReadiness.timeoutMs,
            model                   = aiConfig.openAiCompatible.embeddingModel;

        assertPositiveNumber(configuredContextLength, 'localModels.embedding.contextLimitTokens');
        assertPositiveNumber(timeoutMs, 'orchestrator.providerReadiness.timeoutMs');
        if (!model) {
            throw new TypeError('TextEmbeddingService: openAiCompatible.embeddingModel is required for embedding context enforcement');
        }

        let loadedModels;

        try {
            if (this.openAiCompatibleLoadedModelsProbe) {
                loadedModels = await this.openAiCompatibleLoadedModelsProbe({timeoutMs, signal});
            } else {
                const readinessHelper = await import('../graph/providerReadinessHelper.mjs');

                throwIfEmbeddingAborted(signal, operationLabel);

                if (this.#shouldAssertOpenAiCompatibleEmbeddingContext()) {
                    loadedModels = await readinessHelper.fetchLmsLoadedModels({timeoutMs, signal});
                } else {
                    // `null` means UNANSWERABLE (proxy/minimal runtime returned 200 with no enumerable ids);
                    // `[]` means answered-and-empty (`lms ps` or injected test probe).
                    const ids = await readinessHelper.fetchOpenAiCompatibleModelIds({host: aiConfig.openAiCompatible.host, timeoutMs});

                    loadedModels = ids.length > 0 ? ids.map(id => ({id})) : null;
                }
            }
        } catch (error) {
            if (isCallerAbortError(error, signal)) throw getEmbeddingAbortError(signal, operationLabel);

            // The LM Studio lane refuses when its orchestrator-owned `lms ps` probe fails; other
            // OpenAI-compatible endpoints degrade to unknown rather than turning an observability gap
            // into an outage.
            if (this.#shouldAssertOpenAiCompatibleEmbeddingContext()) {
                throw new Error(`TextEmbeddingService: unable to verify LM Studio embedding context for '${model}': ${error.message}`);
            }

            return null;
        }

        throwIfEmbeddingAborted(signal, operationLabel);
        if (loadedModels === null) return null;

        const {satisfiesRequiredModelIdOnOpenAiCompatibleLane} = await import('../graph/providerReadinessHelper.mjs');

        throwIfEmbeddingAborted(signal, operationLabel);

        const loadedModel = loadedModels.find(item => satisfiesRequiredModelIdOnOpenAiCompatibleLane(model, item.id));

        if (!loadedModel) {
            const lane        = this.#shouldAssertOpenAiCompatibleEmbeddingContext() ? 'LM Studio' : 'OpenAI-compatible',
                  observedIds = loadedModels.map(item => item.id).filter(Boolean).slice(0, 5).join(', ') || 'none',
                  error       = markErrorCode(
                      new Error(`TextEmbeddingService: ${lane} embedding model '${model}' is not resident under its configured identifier; observed=${observedIds}`),
                      EMBEDDING_MODEL_NOT_RESIDENT_CODE
                  );

            error.residencyDisposition = EMBEDDING_RESIDENCY_NEVER_RESIDENT;
            throw error;
        }

        if (this.#shouldAssertOpenAiCompatibleEmbeddingContext() && !Neo.isNumber(loadedModel.contextLength)) {
            throw new Error(`TextEmbeddingService: LM Studio embedding model '${model}' has unknown loaded context; configured>=${configuredContextLength}`);
        }

        // Record observed residency so a later 404 mid-batch distinguishes eviction from never-resident.
        operation.residentAtPreflight = true;

        return {configuredContextLength, loadedModel, model};
    }

    /**
     * @summary Enforces the loaded LM Studio context contract and refuses current-input overflow.
     * @param {String|String[]} inputData The text or array of texts to embed.
     * @param {{configuredContextLength: Number, loadedModel: Object, model: String}|null} runtime LMS runtime metadata.
     * @returns {void}
     * @private
     */
    #assertOpenAiCompatibleEmbeddingContext(inputData, runtime) {
        // Explicit numeric guard: `/v1/models` rows carry ids without `contextLength`, so enforcement
        // declines rather than relying on JS coercion against `undefined`.
        if (!Neo.isNumber(runtime?.loadedModel?.contextLength)) return;

        const
            {configuredContextLength, loadedModel, model} = runtime,
            safeProcessingLimitTokens                     = aiConfig.localModels.embedding.safeProcessingLimitTokens,
            estimate                                      = getEmbeddingInputEstimate(inputData),
            contextInsufficient                           = loadedModel.contextLength < configuredContextLength
                || isEmbeddingContextBelowSafeBand(loadedModel.contextLength, safeProcessingLimitTokens),
            inputExceedsContext                           = estimate.inputTokensEstimate > loadedModel.contextLength;

        if (!contextInsufficient && !inputExceedsContext) return;

        if (!contextInsufficient) {
            this.#emitEmbeddingFriction({
                provider                 : 'openAiCompatible',
                model,
                symptom                  : 'context-overflow',
                emissionPoint            : 'pre-invocation',
                suggestionKind           : 'split-document',
                estimate,
                contextLimitTokens       : configuredContextLength,
                safeProcessingLimitTokens: loadedModel.contextLength,
                note                     : 'OpenAI-compatible embedding request would exceed the observed loaded LM Studio embedding context.'
            });
        }

        logger.warn('[TextEmbeddingService] Refusing OpenAI-compatible embedding after LM Studio context verification failed.', {
            model,
            loadedContextLength: loadedModel.contextLength,
            configuredContextLength,
            safeProcessingLimitTokens,
            inputTokensEstimate: estimate.inputTokensEstimate
        });

        throw markErrorCode(
            new Error(`TextEmbeddingService: LM Studio embedding context too small for '${model}' (loaded=${loadedModel.contextLength}, configured>=${configuredContextLength}, safeProcessingLimitTokens=${safeProcessingLimitTokens}, inputEstimate=${estimate.inputTokensEstimate})`),
            contextInsufficient ? EMBEDDING_CONTEXT_INSUFFICIENT_CODE : EMBEDDING_INPUT_TRUNCATED_CODE
        );
    }

    /**
     * @summary Executes OpenAI-compatible /v1/embeddings POST requests with bounded retry semantics.
     *
     * Retries unloaded-model failures for both single and batch embeddings. Single interactive
     * embeddings can additionally opt into a shorter contention timeout + retry budget, preventing
     * `add_memory` from waiting behind a serialized batch until the MCP client times out.
     * The same endpoint shape is used by LM Studio desktop, `lms server start`, MLX, llama.cpp,
     * and other local OpenAI-format embedding servers.
     *
     * @param {String|String[]} inputData The text or array of texts to embed.
     * @param {Object} options
     * @param {Number} options.unloadRetriesLeft Number of unload retries remaining.
     * @param {Number} [options.contentionRetriesLeft=0] Number of contention-timeout retries remaining.
     * @param {Number} [options.requestTimeoutMs=3600000] Request timeout in milliseconds.
     * @param {AbortSignal} [options.signal] Upstream cancellation signal.
     * @param {String} options.operationLabel Bounded operation label.
     * @param {Object} options.operation Mutable local-phase observability record.
     * @returns {Promise<Object>}
     * @private
     */
    async #postOpenAiCompatible(inputData, options) {
        const {
            unloadRetriesLeft,
            contentionRetriesLeft = 0,
            requestTimeoutMs      = DEFAULT_OPENAI_COMPATIBLE_REQUEST_TIMEOUT_MS,
            signal,
            operationLabel,
            operation,
            providerActivityLifecycle
        } = options;
        const {
            apiKey,
            unloadRetryDelayMs     = 500,
            contentionRetryDelayMs = 1000
        } = aiConfig.openAiCompatible;
        // Read as explicit member expressions so leaf greps see `openAiCompatible.host` and `embeddingModel`.
        const host           = aiConfig.openAiCompatible.host,
              embeddingModel = aiConfig.openAiCompatible.embeddingModel;

        try {
            operation.phase = 'transport-setup';
            throwIfEmbeddingAborted(signal, operationLabel);

            const parsedUrl  = new URL(`${host}/v1/embeddings`),
                  httpModule = parsedUrl.protocol === 'https:' ? await import('https') : await import('http');

            throwIfEmbeddingAborted(signal, operationLabel);

            const reqHeaders = {'Content-Type': 'application/json'};

            if (apiKey) reqHeaders.Authorization = `Bearer ${apiKey}`;

            operation.phase = 'in-flight';

            return await new Promise((resolve, reject) => {
                let req;

                const destroyRequest = err => {
                          settler.reject(err);
                          if (req && !req.destroyed) req.destroy(err);
                      },
                      // Neo owns the single `'abort'` listener and single request destroy so settlement
                      // detaches synchronously without waiting for Node's socket-close teardown.
                      onAbort        = () => destroyRequest(getEmbeddingAbortError(signal, operationLabel)),
                      onStreamError  = err => settler.reject(normalizeAbortError(err, signal, operationLabel)),
                      settler        = createSingleSettler(resolve, reject, {signal, onAbort});

                try {
                    req = httpModule.request(parsedUrl, {method: 'POST', headers: reqHeaders, timeout: requestTimeoutMs}, res => {
                        let body = '';

                        res.on('data', chunk => body += chunk);
                        res.on('end', () => {
                            if (res.statusCode < 200 || res.statusCode >= 300) {
                                // `HTTP <status>:` prefix MUST stay verbatim for OPENAI_COMPATIBLE_CONTENTION_HTTP_ERROR_RE.
                                const httpError = new Error(`openAiCompatible embedding error HTTP ${res.statusCode}: ${body} [endpoint=${parsedUrl.href}, model='${embeddingModel}']`);

                                return settler.reject(isStructuredEmbeddingContextOverflow(res.statusCode, body)
                                    ? markErrorCode(httpError, EMBEDDING_INPUT_TRUNCATED_CODE)
                                    : httpError);
                            }

                            try {
                                let result;

                                try {
                                    result = JSON.parse(body);
                                } catch (e) {
                                    throw new Error(`Failed to parse openAiCompatible response: ${e.message}`);
                                }

                                assertServedModel({
                                    payload       : result,
                                    provider      : 'openAiCompatible',
                                    lane          : 'embedding',
                                    requested     : embeddingModel,
                                    host,
                                    modelName     : embeddingModel,
                                    allowDateAlias: hostedModelAliasesAllowed(host),
                                    log           : (...args) => logger.warn(...args)
                                });
                                settler.resolve(result);
                            } catch (e) {
                                settler.reject(e);
                            }
                        });
                        res.on('error', onStreamError);
                    });
                } catch (err) {
                    settler.reject(err);
                    return;
                }

                req.on('error', onStreamError);
                req.on('timeout', () => destroyRequest(markErrorCode(
                    new Error(`openAiCompatible request timed out after ${describeOpenAiCompatibleTimeout(requestTimeoutMs)}`),
                    OPENAI_COMPATIBLE_REQUEST_TIMEOUT_CODE
                )));

                if (signal?.aborted) {
                    onAbort();
                } else {
                    providerActivityLifecycle?.onDispatch({model: embeddingModel});
                    req.write(JSON.stringify({model: embeddingModel, input: inputData}));
                    req.end();
                }
            });
        } catch (err) {
            if (isCallerAbortError(err, signal)) throw getEmbeddingAbortError(signal, operationLabel);

            if (isModelMismatchCode(err?.code)) {
                this.#emitEmbeddingFriction({
                    provider : 'openAiCompatible',
                    model    : embeddingModel,
                    symptom  : 'model-mismatch',
                    inputData,
                    note     : `Served model '${err?.served}' does not match requested model '${err?.requested}'.`,
                    warnLabel: 'embedding model-mismatch'
                });
            }

            const modelLoadShape = classifyModelLoadErrorShape(err.message);

            if (modelLoadShape) {
                markErrorCode(err, EMBEDDING_MODEL_NOT_RESIDENT_CODE);

                // Strictly `true` (observed at preflight), never merely truthy: an unrun preflight
                // leaves `residencyDisposition` absent rather than fabricating `never-resident`.
                if (!(unloadRetriesLeft > 0) && operation.residentAtPreflight === true) {
                    err.residencyDisposition = EMBEDDING_RESIDENCY_EVICTED_MID_BATCH;
                }
            }

            const retryAfter = async (delayMs, message, nextRetries) => {
                logger.log(`[TextEmbeddingService] ${message}`);
                operation.phase = 'retry-delay';
                await waitForAbortableDelay(delayMs, signal, operationLabel);
                return this.#postOpenAiCompatible(inputData, {...options, ...nextRetries});
            };

            if (unloadRetriesLeft > 0 && modelLoadShape) {
                return retryAfter(
                    unloadRetryDelayMs,
                    `embedding-provider model-load failure detected (Shape ${modelLoadShape}), retrying (remaining retries: ${unloadRetriesLeft})`,
                    {unloadRetriesLeft: unloadRetriesLeft - 1}
                );
            }

            const isContentionTimeout = isOpenAiCompatibleContentionTimeoutError(err);

            if (contentionRetriesLeft > 0 && isContentionTimeout) {
                return retryAfter(
                    contentionRetryDelayMs,
                    `embedding-provider contention timeout detected, retrying (remaining contention retries: ${contentionRetriesLeft})`,
                    {contentionRetriesLeft: contentionRetriesLeft - 1}
                );
            }

            if (isContentionTimeout) {
                this.#emitEmbeddingFriction({
                    provider : 'openAiCompatible',
                    model    : embeddingModel,
                    symptom  : 'timeout',
                    inputData,
                    note     : `OpenAI-compatible embedding request timed out after ${describeOpenAiCompatibleTimeout(requestTimeoutMs)}: ${String(err?.message || err).substring(0, 160)}`,
                    warnLabel: 'embedding timeout'
                });
            }

            logger.error(`[TextEmbeddingService] Failed to generate embedding from openAiCompatible:`, err.message);
            throw err;
        }
    }

    /**
     * @summary Emits one structured ConsumerFriction record for an embedding provider boundary.
     * @param {Object} options
     * @param {String} options.provider Provider identifier (`openAiCompatible` or `ollama`).
     * @param {String} options.model Resolved embedding model identifier.
     * @param {String} options.symptom ConsumerFriction symptom enum value.
     * @param {String} options.note Bounded diagnostic note.
     * @param {String|String[]} [options.inputData] Raw input used to estimate bytes/tokens when `estimate` is omitted.
     * @param {{inputBytes: Number, inputTokensEstimate: Number}} [options.estimate] Precomputed input estimate.
     * @param {String} [options.emissionPoint='post-invocation-failure'] Friction emission point.
     * @param {String} [options.suggestionKind='unknown'] Suggested remediation kind.
     * @param {Number} [options.contextLimitTokens] Override context limit; defaults to `aiConfig.localModels.embedding.contextLimitTokens`.
     * @param {Number} [options.safeProcessingLimitTokens] Override safe band; defaults to `aiConfig.localModels.embedding.safeProcessingLimitTokens`.
     * @param {String|null} [options.warnLabel=null] Warning label when emission failures are swallowed; `null` rethrows.
     * @returns {void}
     * @private
     */
    #emitEmbeddingFriction({
        provider,
        model,
        symptom,
        note,
        inputData,
        estimate       = getEmbeddingInputEstimate(inputData),
        emissionPoint  = 'post-invocation-failure',
        suggestionKind = 'unknown',
        contextLimitTokens,
        safeProcessingLimitTokens,
        warnLabel      = null
    }) {
        const emit = () => emitConsumerFriction({
            assetRef                 : `${provider}:${model}`,
            consumer                 : `TextEmbeddingService.${provider}`,
            model,
            symptom,
            emissionPoint,
            suggestionKind,
            inputBytes               : estimate.inputBytes,
            inputTokensEstimate      : estimate.inputTokensEstimate,
            contextLimitTokens       : contextLimitTokens ?? aiConfig.localModels.embedding.contextLimitTokens,
            safeProcessingLimitTokens: safeProcessingLimitTokens ?? aiConfig.localModels.embedding.safeProcessingLimitTokens,
            serviceDomain            : 'memory-core',
            note
        });

        if (warnLabel === null) {
            emit();
            return
        }

        try {
            emit();
        } catch (frictionError) {
            logger.warn(`[TextEmbeddingService] Failed to emit ${warnLabel} friction.`, frictionError.message);
        }
    }

    /**
     * @summary Lazy-instantiates or returns the cached native Ollama provider client.
     *
     * Reads host + embeddingModel from `aiConfig.ollama`. Caches the instance on the
     * singleton's reactive `ollamaProvider_` slot. Test seam: tests can set
     * `TextEmbeddingService.ollamaProvider` directly with a fake to bypass real-host
     * instantiation.
     *
     * @returns {OllamaProvider}
     * @protected
     */
    #getOllamaProvider() {
        if (this.ollamaProvider) return this.ollamaProvider;

        const config   = aiConfig.ollama;
        const provider = Neo.create(OllamaProvider, {
            host          : config.host,
            modelName     : config.model,
            embeddingModel: config.embeddingModel
        });
        this.ollamaProvider = provider;
        return provider;
    }

    /**
     * @summary Runs native Ollama embedding while separating caller abort from provider settlement.
     * @param {String|String[]} inputData Text input to embed.
     * @param {String} operationLabel Safe diagnostic label for timeout errors.
     * @param {AbortSignal|undefined} signal Upstream cancellation signal.
     * @param {Function|undefined} onProviderTimeout Synchronous provider-timeout circuit hook.
     * @param {Object} operation Mutable local-phase observability record.
     * @param {Object|null} providerActivityRecorder Best-effort telemetry sink.
     * @param {Object} providerActivity Bounded provider activity descriptor.
     * @param {String[]|null} [identityTexts=null] Batch identities to record after provider validation.
     * @returns {Promise<Object>}
     * @private
     */
    async #embedOllama(inputData, operationLabel, signal, onProviderTimeout, operation, providerActivityRecorder, providerActivity, identityTexts = null) {
        const timeoutMs = aiConfig.ollama.embeddingTimeoutMs;
        const
            provider         = this.#getOllamaProvider(),
            dispatchModel    = provider.embeddingModel || provider.modelName || 'unknown',
            requestTimeoutMs = assertPositiveNumber(timeoutMs, 'ollama.embeddingTimeoutMs'),
            providerOutcome  = {state: 'pending'};

        // The activity row opens BEFORE admission, because the wait is part of what happened.
        //
        // This path used to reach the provider through `observeUnqueuedProviderActivity`, which
        // stamps `queueDisposition: 'not-applicable'` and `enqueuedAt === startedAt`. Once native
        // admission landed the queue became real, and the observation kept describing it as absent —
        // so a caller that waited behind the cap published a null wait, and an operator staring at
        // provider metrics could not separate "the provider is slow" from "Neo made it wait". Those
        // demand opposite responses: raise the model's resources, or raise the cap. That is the
        // discrimination a starved external plane needed and did not have.
        //
        // `neo-queued` for BOTH branches, including the uncontended one, on purpose: a disposition
        // that only appears under contention makes the queue look like it materializes at load,
        // rather than being a property of the path. The uncontended call records a measured ~zero
        // wait, which is a fact, not an absence.
        const lifecycle = createProviderActivityLifecycle({
            recorder        : providerActivityRecorder,
            activity        : {...providerActivity, model: dispatchModel},
            queueDisposition: 'neo-queued'
        });

        lifecycle.onEnqueued({enqueuedAt: Date.now()});

        // Admission before the provider call. The uncontended path takes the synchronous branch and
        // does NOT await — an await here, even one that resolves immediately, hands control back to
        // the caller, so a caller that aborts on the next line cancels BEFORE the provider is reached.
        // Admission must be FREE when there is room, or it silently re-times every caller's
        // cancellation. That is why `tryAcquire` is synchronous and `acquire` is only ever reached
        // once the cap actually binds.
        try {
            if (!this.#ollamaAdmission.tryAcquire()) {
                operation.phase = 'awaiting-admission';
                await this.#ollamaAdmission.acquire({
                    signal,
                    label  : operationLabel,
                    onPhase: phase => { operation.phase = phase }
                });
            }
        } catch (error) {
            // Causal abort identity is stamped HERE because the gate is provider-neutral. Guarded
            // so a configuration defect from `tryAcquire` is never mislabeled as a caller abort.
            if (isCallerAbortError(error, signal)) operation.callerAbortError = error;

            settleLifecycle(lifecycle, false, 'queue');
            throw error;
        }

        // The slot is held from here. Start stamps the boundary between waiting and executing.
        lifecycle.onStarted({startedAt: Date.now()});

        try {
            operation.phase = 'in-flight';
            throwIfEmbeddingAborted(signal, operationLabel, operation);
        } catch (error) {
            this.#ollamaAdmission.release();
            settleLifecycle(lifecycle, false, 'queue');
            throw error;
        }

        if (identityTexts !== null) recordEmbeddingSubmissions(providerActivityRecorder, identityTexts);

        const recordProviderFailure = error => {
            providerOutcome.state = 'rejected';
            if (error?.code === PROVIDER_TIMEOUT_CODE) {
                this.#emitEmbeddingFriction({
                    provider : 'ollama',
                    model    : getEmbeddingModel('ollama'),
                    symptom  : 'timeout',
                    inputData,
                    note     : `Native Ollama embedding request timed out after ${requestTimeoutMs}ms: ${String(error?.message || error).substring(0, 160)}`,
                    warnLabel: 'native Ollama embedding timeout'
                });
            }
        };
        const providerPromise = (async () => {
            try {
                const rawProviderPromise = Promise.resolve(provider.embed(inputData, {
                    num_ctx  : aiConfig.localModels.embedding.contextLimitTokens,
                    operationLabel,
                    timeoutMs: requestTimeoutMs,
                    truncate : false
                }));

                rawProviderPromise.then(() => providerOutcome.state = 'fulfilled', recordProviderFailure);

                const result = await rawProviderPromise;

                settleLifecycle(lifecycle, true);
                return result;
            } catch (error) {
                if (providerOutcome.state === 'pending') recordProviderFailure(error);
                settleLifecycle(lifecycle, false);
                throw error;
            }
        })();

        // Release when the PROVIDER settles, NOT when the caller does. Notify caller circuit BEFORE
        // releasing the slot so never-dispatched waiters are removed before admission advances.
        providerPromise.then(
            () => this.#ollamaAdmission.release(),
            error => {
                try {
                    notifyProviderTimeout({error, onProviderTimeout, providerLabel: 'Native Ollama'});
                } finally {
                    this.#ollamaAdmission.release();
                }
            }
        );

        return settleCallerWhileProviderContinues({providerPromise, signal, operationLabel, operation, providerOutcome});
    }

    /**
     * @summary Embeds a text array through OpenAI-compatible chunked batch requests.
     *
     * Sending a whole KB-sync batch as one provider call can monopolize the engine for minutes, so the
     * batch is divided into spans and the lease bound is consulted between them — that is what lets an
     * interactive single embedding enter the queue rather than waiting out the batch.
     *
     * Capacity is accounted in TASKS, not requests: one multi-input POST becomes one task per input, so
     * a batch's offered work is `concurrency × width`. `resolveDispatchPlan` resolves both against the
     * declared budget and holds one task back where the budget allows it, which is where the
     * interactive-headroom guarantee lives. A budget of one reserves nothing — there is nothing to
     * reserve from — and keeps its configured width unchanged.
     *
     * @param {String[]} texts The texts to embed.
     * @param {Object} options Abort and observability context.
     * @param {Function} [options.onProviderTimeout] Caller-owned synchronous provider-timeout circuit
     *     hook, carried to the queue task so the drain can notify before selecting another task.
     * @param {Function} [options.shouldYield] Cooperative heavy-maintenance-lease yield predicate.
     * @returns {Promise<number[][]>}
     * @private
     */
    async #embedOpenAiCompatibleBatch(texts, options) {
        const {
            onProviderTimeout,
            operation,
            operationLabel,
            providerActivity,
            providerActivityRecorder,
            shouldYield,
            signal
        } = options;
        const {
            unloadRetryCount        = 3,
            batchEmbeddingChunkSize = 5,
            batchEmbeddingTimeoutMs = DEFAULT_OPENAI_COMPATIBLE_REQUEST_TIMEOUT_MS,
            batchEmbeddingYieldMs   = 0
        } = aiConfig.openAiCompatible;

        const {spans, concurrency: maxInFlight} = resolveDispatchPlan({
                  textCount   : texts.length,
                  requestWidth: batchEmbeddingChunkSize,
                  taskBudget  : resolveEmbeddingTaskBudget(aiConfig.localModels.embedding.parallel)
              }),
              requestTimeoutMs = assertPositiveNumber(batchEmbeddingTimeoutMs, 'openAiCompatible.batchEmbeddingTimeoutMs'),
              totalChunkCount  = spans.length,
              completedFlags   = new Array(totalChunkCount).fill(false),
              inFlight         = new Set(),
              data             = [];

        let nextSpanIndex = 0,
            firstError    = null,
            yielded       = false;

        /**
         * Issues one span and registers its settlement. Rejections are captured rather than thrown so
         * the pool can drain paid-for in-flight work before reporting failure.
         * @param {Number} spanIndex
         * @returns {Promise}
         */
        const dispatchSpan = spanIndex => {
            const span  = spans[spanIndex],
                  chunk = texts.slice(span.offset, span.offset + span.count);

            recordEmbeddingSubmissions(providerActivityRecorder, chunk);

            const settled = this.#enqueueOpenAiCompatiblePost(chunk, {
                unloadRetriesLeft: unloadRetryCount,
                requestTimeoutMs,
                signal,
                operationLabel,
                onProviderTimeout,
                operation,
                providerActivity,
                providerActivityRecorder
            }, 'batch').then(result => {
                const items = result.data || [];

                refuseZeroVectors(items.map(item => item.embedding), 'openAiCompatible');
                data.push(...items.map(item => ({...item, index: span.offset + item.index})));
                completedFlags[spanIndex] = true;
            }).catch(err => {
                // Producer attribution for the failed request; first error wins under concurrency.
                err.failedTextOffset = span.offset;
                err.failedTextCount  = span.count;
                firstError ??= err;
            }).finally(() => inFlight.delete(settled));

            inFlight.add(settled);
            return settled;
        };

        while (nextSpanIndex < totalChunkCount && !firstError && !yielded) {
            throwIfEmbeddingAborted(signal, operationLabel);

            // Cooperative heavy-maintenance-lease yield-point: between admissions, and only after at
            // least one carryable prefix span has landed (forward-progress guarantee).
            if (resolveCompletedPrefix({spans, completedFlags}).chunkCount > 0 && shouldYield?.()) {
                yielded = true;
                break;
            }

            while (inFlight.size < maxInFlight && nextSpanIndex < totalChunkCount && !firstError) {
                operation.phase = 'batch-chunk';
                dispatchSpan(nextSpanIndex++);

                if (batchEmbeddingYieldMs > 0 && nextSpanIndex < totalChunkCount) {
                    operation.phase = 'batch-yield';
                    await waitForAbortableDelay(batchEmbeddingYieldMs, signal, operationLabel);
                }
            }

            if (inFlight.size > 0) await Promise.race([...inFlight]);
        }

        // Drain outstanding requests so already-paid provider work can extend the carryable prefix.
        while (inFlight.size > 0) await Promise.race([...inFlight]);

        const carried = resolveCompletedPrefix({spans, completedFlags});

        operation.droppedCompletedChunkCount = carried.droppedChunkCount;

        // Provider failure / caller abort outranks an earlier cooperative yield vote.
        if (firstError) {
            firstError.droppedCompletedChunkCount = carried.droppedChunkCount;

            if (carried.chunkCount > 0) {
                try {
                    attachCarriedEmbeddings(firstError, {carried, totalChunkCount, data});
                } catch {
                    // Positional binding could not be proven; the failure travels uncarried.
                }
            }

            throw firstError;
        }

        if (yielded) {
            operation.phase = 'lease-yield';

            const yieldError = attachCarriedEmbeddings(
                markErrorCode(
                    new Error(`openAiCompatible batch embedding yielded the heavy-maintenance lease after ${carried.chunkCount}/${totalChunkCount} provider chunk(s), ${carried.textCount} embedding(s) carried`),
                    EMBEDDING_BATCH_YIELDED_CODE
                ),
                {carried, totalChunkCount, data}
            );

            yieldError.droppedCompletedChunkCount = carried.droppedChunkCount;
            throw yieldError;
        }

        return toOrderedEmbeddings(data, texts.length);
    }

    /**
     * @summary Runs a single or batch Gemini embedding request under unqueued activity observation.
     * @param {Object} options
     * @param {String|String[]} options.input Single text or array of texts to embed.
     * @param {Boolean} options.isBatch Whether `input` is a batch array.
     * @param {Object} options.operation Mutable local-phase observability record.
     * @param {Object} options.providerActivity Bounded provider activity descriptor.
     * @param {Object|null} options.providerActivityRecorder Best-effort telemetry sink.
     * @param {AbortSignal|undefined} options.signal Upstream cancellation signal.
     * @returns {Promise<number[]|number[][]>}
     * @private
     */
    async #embedGemini({input, isBatch, operation, providerActivity, providerActivityRecorder, signal}) {
        if (!readGeminiApiKey()) throw new Error('Semantic search unavailable: no Gemini key is set (geminiApiKey or geminiApiKeyFile).');
        if (!this.embeddingModel) throw new Error('Google Generative AI Client not initialized properly.');

        operation.phase = 'in-flight';
        const callOptions = signal ? {signal} : undefined;
        let task;

        if (isBatch) {
            const requestModel = aiConfig.embeddingModel,
                  requests     = input.map(text => ({model: requestModel, content: {parts: [{text}]}}));

            recordEmbeddingSubmissions(providerActivityRecorder, input);
            task = () => this.embeddingModel.batchEmbedContents({requests}, callOptions);
        } else {
            task = () => this.embeddingModel.embedContent(input, callOptions);
        }

        const result = await observeUnqueuedProviderActivity({
                  recorder: providerActivityRecorder,
                  activity: {...providerActivity, model: this.embeddingModel.model || 'unknown'},
                  task
              }),
              vectors = refuseZeroVectors(
                  isBatch ? result.embeddings.map(e => e.values) : [result.embedding.values],
                  'gemini'
              );

        return isBatch ? vectors : vectors[0];
    }

    /**
     * @summary Shared dispatch envelope for `embedText` and `embedTexts`.
     * @param {String|String[]} input Single text or array of texts to embed.
     * @param {String} explicitProvider Explicit embedding provider.
     * @param {Object} options Caller options.
     * @param {Object} mode
     * @param {String} mode.methodName Public method name (`embedText` or `embedTexts`).
     * @param {'interactive'|'batch'} mode.priority Provider activity priority.
     * @param {Boolean} mode.isBatch Whether `input` is a batch array.
     * @returns {Promise<number[]|number[][]>}
     * @private
     */
    async #executeEmbedding(input, explicitProvider, options, {methodName, priority, isBatch}) {
        if (!explicitProvider) throw new Error(`TextEmbeddingService.${methodName} requires an explicit provider argument`);

        const defaultOperationLabel = explicitProvider === 'ollama'
            ? `TextEmbeddingService.${methodName} native Ollama embedding`
            : `TextEmbeddingService.${methodName} ${explicitProvider} embedding`;
        const {
            deadlineMs,
            operationLabel,
            operationStage,
            onProviderTimeout,
            providerActivityRecorder,
            service,
            shouldYield,
            signal
        } = normalizeEmbeddingOptions(options, defaultOperationLabel);
        const providerActivity = {
                  model   : getEmbeddingModel(explicitProvider),
                  operationStage,
                  priority,
                  provider: explicitProvider,
                  role    : 'embedding',
                  service
              },
              operation        = {operationLabel, phase: 'entry', startedAt: Date.now()};

        try {
            throwIfEmbeddingAborted(signal, operationLabel, operation);

            if (explicitProvider === 'openAiCompatible') {
                const runtime      = await this.#getOpenAiCompatibleEmbeddingRuntime(signal, operationLabel, operation),
                      requestInput = runtime ? withLmsEmbeddingInputSuffix(input, runtime.loadedModel, {log: logger}) : input;

                throwIfEmbeddingAborted(signal, operationLabel);
                this.#assertOpenAiCompatibleEmbeddingContext(requestInput, runtime);

                if (isBatch) {
                    return this.#embedOpenAiCompatibleBatch(requestInput, {
                        operation, operationLabel, onProviderTimeout, providerActivity, providerActivityRecorder, shouldYield, signal
                    });
                }

                const {unloadRetryCount = 3, contentionRetryCount = 2, contentionTimeoutMs = 15000} = aiConfig.openAiCompatible,
                      hasCallerDeadline = deadlineMs !== undefined,
                      result            = await this.#enqueueOpenAiCompatiblePost(requestInput, {
                          unloadRetriesLeft    : unloadRetryCount,
                          contentionRetriesLeft: hasCallerDeadline ? 0 : contentionRetryCount,
                          requestTimeoutMs     : hasCallerDeadline ? deadlineMs : contentionTimeoutMs,
                          signal, operationLabel, onProviderTimeout, operation, providerActivity, providerActivityRecorder
                      }, 'interactive');

                return refuseZeroVectors([result.data?.[0]?.embedding], explicitProvider)[0];
            }

            if (explicitProvider === 'ollama') {
                // Ollama's `/api/embed` accepts both single strings and arrays natively.
                const result = await this.#embedOllama(
                    input, operationLabel, signal, onProviderTimeout, operation, providerActivityRecorder, providerActivity,
                    isBatch ? input : null
                );

                if (!isBatch) return refuseZeroVectors([result.embeddings?.[0]], explicitProvider)[0];

                // Length is the ONLY thing binding a native-ollama vector to its input (no per-item index).
                const ollamaEmbeddings = result.embeddings;

                if (!Array.isArray(ollamaEmbeddings) || ollamaEmbeddings.length !== input.length) {
                    throw new Error(`ollama embedding response returned ${Array.isArray(ollamaEmbeddings) ? ollamaEmbeddings.length : 'no'} vector(s) for ${input.length} input(s); refusing to bind vectors to inputs by position`);
                }

                return refuseZeroVectors(ollamaEmbeddings, explicitProvider);
            }

            if (explicitProvider === 'gemini') {
                return await this.#embedGemini({input, isBatch, operation, providerActivity, providerActivityRecorder, signal});
            }

            // Unknown provider names fail loudly rather than silently fall back to Gemini.
            throw new Error(`TextEmbeddingService: unsupported embedding provider '${explicitProvider}'. Expected one of: 'gemini', 'openAiCompatible', 'ollama'.`);
        } catch (error) {
            const abortError = explicitProvider === 'ollama'
                ? (error === operation.callerAbortError ? operation.callerAbortError : null)
                : (isCallerAbortError(error, signal) ? getEmbeddingAbortError(signal, operationLabel) : null);

            if (abortError) {
                logEmbeddingAbort({provider: explicitProvider, operation, error: abortError});
                throw abortError;
            }

            throw error;
        }
    }

    /**
     * @summary Creates one embedding vector for interactive write/query paths.
     *
     * The OpenAI-compatible branch uses the contention retry budget because single embeddings are
     * latency-sensitive (`add_memory`, query, frontier) and must fail/retry inside the service before
     * the MCP request envelope times out. A caller that supplies `deadlineMs` alongside its abort
     * signal owns the aggregate deadline instead: that call receives one timed contention attempt
     * whose socket timeout matches the caller budget, so a shorter fixed contention ladder cannot
     * silently replace the declared deadline or multiply abandoned work. Model-residency failures
     * retain their separate bounded retry semantics.
     *
     * @param {String} text The text to embed.
     * @param {String} explicitProvider The embedding provider to use.
     * @param {Object} [options={}] Abort/diagnostic options.
     * @param {Number} [options.deadlineMs] Caller-owned whole-call deadline carried by `options.signal`.
     * @param {AbortSignal} [options.signal] Caller-owned cancellation signal.
     * @param {String} [options.operationLabel] Bounded diagnostic label.
     * @param {String} [options.operationStage='unknown'] Stable low-cardinality stage.
     * @param {Function} [options.onProviderTimeout] Synchronous native-provider timeout hook.
     * @param {String} [options.service='unknown'] Stable service owner.
     * @param {Object|null} [options.providerActivityRecorder] Best-effort telemetry sink.
     * @returns {Promise<number[]>}
     */
    async embedText(text, explicitProvider, options = {}) {
        return this.#executeEmbedding(text, explicitProvider, options, {
            methodName: 'embedText',
            priority  : 'interactive',
            isBatch   : false
        });
    }

    /**
     * @summary Creates embedding vectors for batch ingestion paths.
     *
     * The OpenAI-compatible branch preserves the long request timeout and only applies unload retry,
     * so legitimate KB-sync batches are not cut short by the interactive contention timeout.
     *
     * @param {String[]} texts The texts to embed.
     * @param {String} explicitProvider The embedding provider to use.
     * @param {Object} [options={}] Abort/diagnostic options.
     * @param {AbortSignal} [options.signal] Caller-owned cancellation signal.
     * @param {String} [options.operationLabel] Bounded diagnostic label.
     * @param {String} [options.operationStage='unknown'] Stable low-cardinality stage.
     * @param {Function} [options.onProviderTimeout] Synchronous native-provider timeout hook.
     * @param {String} [options.service='unknown'] Stable service owner.
     * @param {Object|null} [options.providerActivityRecorder] Best-effort telemetry sink.
     * @param {Function} [options.shouldYield] Cooperative heavy-maintenance-lease yield predicate,
     *     consulted BETWEEN provider chunks (never before the first). When it returns truthy the batch is
     *     abandoned with an {@link EMBEDDING_BATCH_YIELDED_CODE} error rather than a partial array, so the
     *     lease holder can release and resume instead of retrying work it deliberately stopped.
     * @returns {Promise<number[][]>}
     */
    async embedTexts(texts, explicitProvider, options = {}) {
        return this.#executeEmbedding(texts, explicitProvider, options, {
            methodName: 'embedTexts',
            priority  : 'batch',
            isBatch   : true
        });
    }
}

export default Neo.setupClass(TextEmbeddingService);
