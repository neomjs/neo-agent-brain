import http                              from 'http';
import {execFile}                        from 'child_process';
import {createHash}                      from 'node:crypto';
import fs                                from 'node:fs';
import os                                from 'os';
import path                              from 'path';
import aiConfig                          from '../../mcp/server/memory-core/config.mjs';
import {isEmbeddingContextBelowSafeBand} from '../../embeddingSafeBand.mjs';
import {PROVIDER_LANE_ENDPOINT_CONTRACT} from '../../scripts/diagnostics/providerLaneComposition.mjs';
import {createLazyLogger}                from '../../mcp/server/shared/logger.mjs';
import {
    buildOllamaEvalAttribution,
    extractOllamaEvalSample
} from '../../provider/Ollama.mjs';
import {
    isGraphModelProviderSupported,
    isOpenAiCompatibleProvider,
    resolveGraphModelProvider
} from './providerDispatch.mjs';
import {withLmsEmbeddingInputSuffix}     from '../shared/vector/lmsEmbeddingInputSuffix.mjs';
import {observeUnqueuedProviderActivity} from '../shared/providerActivityLedger.mjs';
import {readSecretCarrier}               from '../shared/secretCarrier.mjs';
import {writeFileAtomicSync}             from '../shared/atomicFileWrite.mjs';

const logger = createLazyLogger(() => import('../../mcp/server/memory-core/logger.mjs').then(mod => mod.default));

let defaultLmsLoadFailureGuard           = null,
    defaultLmsLoadFailureGuardPolicyKey  = null,
    defaultLmsReplacementFailureStore    = null,
    defaultLmsReplacementFailureStoreKey = null;

/**
 * @summary Creates a process-wide FIFO promise serializer so concurrent operations never overlap.
 * @returns {Function}
 */
function createSerialQueue() {
    let tail = Promise.resolve();

    return task => {
        const next = tail.catch(() => {}).then(task);

        tail = next.catch(() => {});
        return next;
    };
}

const
    enqueueEmbeddingServingProbe       = createSerialQueue(),
    enqueueLmsResidencyMutation        = createSerialQueue(),
    providerDiscoveryCache             = new Map(),
    providerDiscoveryForceInflight     = new Map(),
    ollamaWarmInflight                 = new Map(),
    PROVIDER_DISCOVERY_FORCE           = 'force',
    PROVIDER_DISCOVERY_ROUTINE         = 'routine',
    LMS_LOAD_FAILURE_MESSAGE_MAX_CHARS = 1000,
    LMS_CONTEXT_LENGTH_KEYS            = ['contextLength', 'context_length', 'context', 'contextWindow', 'context_window', 'n_ctx', 'num_ctx'],
    LMS_PARALLEL_KEYS                  = ['parallel', 'parallelism', 'slots', 'numParallel', 'num_parallel'],
    LMS_PASSTHROUGH_KEYS               = ['type', 'modelKey', 'format', 'displayName', 'publisher', 'path', 'indexedModelIdentifier', 'architecture', 'ttlMs'];

/**
 * @summary Stable code for a readiness caller whose Ollama warm wait ended before provider work.
 * @type {String}
 */
export const OLLAMA_WARM_PROVIDER_PENDING_CODE = 'OLLAMA_WARM_PROVIDER_PENDING';

/**
 * Default LM Studio CLI bin directory. `lms bootstrap` installs the CLI here; an interactive shell
 * has it on PATH, but a daemon / MCP-server launch env often does not — so a bare `execFile('lms', …)`
 * ENOENTs and false-negatives the provider as unavailable while it is actually healthy (blocking
 * KB + Memory Core embedding ops).
 * @type {String}
 */
const LMS_DEFAULT_BIN_DIR = path.join(os.homedir(), '.lmstudio', 'bin');

/**
 * @summary Builds execFile options for the `lms` CLI with its bin dir guaranteed on PATH.
 *
 * Augmenting PATH here makes the `lms` readiness probe (`fetchLmsLoadedModels`) robust to the launch
 * env, fixing `spawn lms ENOENT` false-negatives. Idempotent — never duplicates an already-present bin
 * dir. The caller's extra options are preserved, INCLUDING a caller-supplied `extra.env` (merged, not
 * clobbered). Probe and additive-load children share this one PATH policy so readiness cannot discover
 * the CLI successfully and then fail to resolve it for the subsequent load.
 *
 * @param {Object} [extra={}] Extra execFile options (e.g. `{timeout}`, `{env}`) merged into the result.
 * @returns {Object} execFile options carrying an augmented `PATH` env (caller `extra.env` preserved).
 */
/**
 * @summary True when an OBSERVED model id satisfies a REQUIRED one. Directional, and Ollama-only.
 *
 * Ollama canonicalises stored models to `name:tag` and reports an untagged pull as `name:latest`.
 * Our config carries the untagged name — `NEO_OLLAMA_EMBEDDING_MODEL=qwen3-embedding` is valid Ollama
 * and what every deployment uses — so an exact comparison reports a **resident** model as missing,
 * permanently: warming it produces the same `:latest` id that already failed to match.
 *
 * That false negative is not cosmetic. It reaches an actuator — `missingModels` becomes
 * `missing-required-model`, which `ContainerHealthDiagnosisService` classes as recoverable and answers
 * with `warmProvider`. The requirement can never be satisfied, so the warm has no exit.
 *
 * **Three bounds, each of which a laxer rule would break:**
 *
 * 1. **Directional.** Only an UNTAGGED requirement accepts a `:latest` observation. A requirement
 *    written `x:latest` is a pin and stays exact — equivalence must not erase which side owns the
 *    requirement, or a config pin silently becomes a suggestion.
 * 2. **Ollama-only.** LM Studio ids carry no implicit tag (`google/gemma-4-26b-a4b` is the whole id),
 *    so folding tags there would accept a model the deployment does not serve.
 * 3. **`:latest` only.** `qwen3-embedding:8b` and `qwen3-embedding:4b` are different models with
 *    different vector dimensions. Collapsing arbitrary tags would let a plane embed against the wrong
 *    model and corrupt a corpus — far worse than the loop this fixes.
 *
 * @param {*} required Configured model id (owns the requirement).
 * @param {*} observed Model id reported by the provider.
 * @param {String} provider Provider key; only `'ollama'` carries the implicit-tag semantics.
 * @returns {Boolean}
 */
export function satisfiesRequiredModelId(required, observed, provider) {
    if (typeof required !== 'string' || typeof observed !== 'string' || !required) {
        return false;
    }

    if (required === observed) {
        return true;
    }

    return provider === 'ollama' && !required.includes(':') && observed === `${required}:latest`;
}

/**
 * @summary The `openAiCompatible` lane's form of {@link satisfiesRequiredModelId}: it tolerates
 * Ollama's implicit `:latest`, because on this lane Ollama cannot be ruled out.
 *
 * The lane is defined by a wire protocol rather than by a runtime, so a call site here never learns
 * which provider answered. It does not have to: `aiConfig.openAiCompatible.host` defaults to
 * `http://127.0.0.1:11434` — byte-identical to `aiConfig.ollama.host` — and the lane's own config
 * JSDoc names "Ollama's OpenAI-compatible surface" among what it covers. So the shipped default IS
 * Ollama, and an exact compare refuses a model that is loaded and serving: Ollama reports an
 * untagged pull as `name:latest`, `/v1/models` returns ids verbatim, and `qwen3-embedding` therefore
 * never equals the `qwen3-embedding:latest` it is looking at. The same mechanism was measured on a
 * real plane once already, on the ollama lane; this is it arriving on a second one.
 *
 * **The `'ollama'` argument selects the RULE, and is not a claim about who answered.** The rule is
 * the right one regardless: it is directional and tag-only, so it accepts a more specific observed
 * id for an untagged requirement and never the reverse — a requirement that names a tag still gets
 * an exact compare.
 *
 * Delegating rather than restating the predicate is deliberate. The sibling `redactCredentials`
 * module exists because five private copies of one rule drifted; a second copy of the implicit-tag
 * rule would start that story here, and the copy that drifts is always the one nobody is looking at.
 *
 * @param {*} required Configured model id (owns the requirement).
 * @param {*} observed Model id reported by the endpoint.
 * @returns {Boolean}
 */
export function satisfiesRequiredModelIdOnOpenAiCompatibleLane(required, observed) {
    return satisfiesRequiredModelId(required, observed, 'ollama');
}

/**
 * @summary Resolves which REQUIRED id (if any) an observed id satisfies — the keyed-lookup form of
 * `satisfiesRequiredModelId`, for maps whose keys are configured ids.
 *
 * Needed wherever a requirement is looked up BY the observed id: a `Map` keyed on the configured
 * `qwen3-embedding` misses an observed `qwen3-embedding:latest`, and a missed context requirement is
 * a requirement not enforced — a low-context alias would pass the very check meant to reject it.
 *
 * @param {*} observed Model id reported by the provider.
 * @param {Iterable<String>} requiredIds Configured ids.
 * @param {String} provider
 * @returns {String|null} The satisfied required id, or null.
 */
export function resolveRequiredModelId(observed, requiredIds, provider) {
    for (const required of requiredIds) {
        if (satisfiesRequiredModelId(required, observed, provider)) {
            return required;
        }
    }

    return null;
}

export function lmsExecOptions(extra = {}) {
    // Merge the caller's env (if any) over process.env, then derive + augment PATH from THAT merged env,
    // so a caller-supplied `extra.env` (and its own PATH) is preserved rather than clobbered.
    const baseEnv = {...process.env, ...(extra.env || {})},
          sep     = process.platform === 'win32' ? ';' : ':',
          curr    = baseEnv.PATH || '',
          PATH    = curr.split(sep).includes(LMS_DEFAULT_BIN_DIR)
              ? curr
              : (curr ? `${curr}${sep}${LMS_DEFAULT_BIN_DIR}` : LMS_DEFAULT_BIN_DIR);

    return {...extra, env: {...baseEnv, PATH}};
}

/**
 * @module ai/services/graph/ProviderReadinessHelper
 */

/**
 * @summary Resolves the OpenAI-compatible host used by one REM graph-provider option.
 * @param {Object} config
 * @returns {String|undefined}
 */
export function getOpenAiCompatibleHost(config = aiConfig) {
    return config.openAiCompatible?.host;
}

/**
 * @summary Clears provider-discovery caches for deterministic tests and explicit diagnostics.
 * @returns {void}
 */
export function clearProviderDiscoveryProbeCache() {
    providerDiscoveryCache.clear();
    providerDiscoveryForceInflight.clear();
}

/**
 * @summary Validates the requested provider-discovery freshness contract.
 * @param {Object} options
 * @param {String} options.freshness Either `force` or `routine`.
 * @param {Number} [options.cacheTtlMs] Routine-cache freshness window.
 * @param {String} options.caller Caller name for fail-loud errors.
 * @returns {void}
 */
function assertProviderDiscoveryFreshness({freshness, cacheTtlMs, caller}) {
    if (![PROVIDER_DISCOVERY_FORCE, PROVIDER_DISCOVERY_ROUTINE].includes(freshness)) {
        throw new TypeError(`${caller}: freshness must be '${PROVIDER_DISCOVERY_FORCE}' or '${PROVIDER_DISCOVERY_ROUTINE}'`);
    }

    if (freshness === PROVIDER_DISCOVERY_ROUTINE && (!Neo.isNumber(cacheTtlMs) || cacheTtlMs < 0)) {
        throw new TypeError(`${caller}: cacheTtlMs must be a non-negative number for routine provider discovery`);
    }
}

/**
 * @summary Runs one provider-discovery probe with routine TTL caching or force-fresh coalescing.
 * @param {Object} options
 * @param {String} options.key Stable probe identity.
 * @param {String} options.freshness Either `force` or `routine`.
 * @param {Number} [options.cacheTtlMs] Routine-cache freshness window.
 * @param {String} options.caller Caller name for fail-loud errors.
 * @param {Function} options.runProbe Probe executor.
 * @returns {Promise<*>}
 */
async function runProviderDiscoveryProbe({
    key,
    freshness = PROVIDER_DISCOVERY_FORCE,
    cacheTtlMs,
    caller,
    runProbe
}) {
    assertProviderDiscoveryFreshness({freshness, cacheTtlMs, caller});

    if (freshness === PROVIDER_DISCOVERY_ROUTINE) {
        const
            cached = providerDiscoveryCache.get(key),
            now    = Date.now();

        if (cached?.promise) {
            return cached.promise;
        }

        if (cached && now <= cached.expiresAt) {
            return cached.value;
        }

        const promise = Promise.resolve()
            .then(runProbe)
            .then(value => {
                providerDiscoveryCache.set(key, {
                    value,
                    expiresAt: Date.now() + cacheTtlMs
                });

                return value;
            })
            .catch(error => {
                if (providerDiscoveryCache.get(key)?.promise === promise) {
                    providerDiscoveryCache.delete(key);
                }

                throw error;
            });

        providerDiscoveryCache.set(key, {promise});
        return promise;
    }

    const forceKey = `${PROVIDER_DISCOVERY_FORCE}:${key}`;

    if (providerDiscoveryForceInflight.has(forceKey)) {
        return providerDiscoveryForceInflight.get(forceKey);
    }

    const promise = Promise.resolve()
        .then(runProbe)
        .finally(() => providerDiscoveryForceInflight.delete(forceKey));

    providerDiscoveryForceInflight.set(forceKey, promise);
    return promise;
}

/**
 * @summary Extracts model identifiers from an OpenAI-compatible `/v1/models` payload.
 *
 * LM Studio, MLX, vLLM, and llama.cpp-compatible servers all expose the OpenAI
 * `data: [{id}]` shape for this endpoint. The extra `model` / `name` fallbacks
 * keep the readiness probe tolerant of local-server variants without changing the
 * public contract.
 *
 * @param {Object} payload Parsed `/v1/models` response.
 * @returns {String[]}
 */
export function getOpenAiCompatibleModelIds(payload) {
    if (!Array.isArray(payload?.data)) {
        return [];
    }

    return payload.data
        .map(item => item?.id || item?.model || item?.name)
        .filter(Boolean);
}

/**
 * @summary Throws a TypeError when a required precondition does not hold.
 * @param {*} condition Truthy precondition.
 * @param {String} message Fail-loud TypeError message.
 * @returns {void}
 */
function assertRequired(condition, message) {
    if (!condition) {
        throw new TypeError(message);
    }
}

/**
 * @summary Validates required numeric retry-loop timing parameters (`attempts`, `delayMs`, `timeoutMs`).
 * @param {String} caller Exported function name for fail-loud errors.
 * @param {Object} timing Timing arguments.
 * @param {String} [suffix=''] Optional guidance suffix appended to the error message.
 * @returns {void}
 */
function assertRetryTiming(caller, {attempts, delayMs, timeoutMs}, suffix = '') {
    assertRequired(
        typeof attempts === 'number' && typeof delayMs === 'number' && typeof timeoutMs === 'number',
        `${caller}: attempts, delayMs, and timeoutMs are required${suffix}`
    );
}

/**
 * @summary Builds freshness/TTL discovery options, omitting `cacheTtlMs` unless freshness is `routine`.
 * @param {String} freshness Discovery freshness mode (`'force'` or `'routine'`).
 * @param {Number} [cacheTtlMs] Routine cache TTL in milliseconds.
 * @returns {{freshness: String, cacheTtlMs: Number|undefined}}
 */
function buildDiscoveryFreshnessOptions(freshness, cacheTtlMs) {
    return {
        freshness,
        cacheTtlMs: freshness === PROVIDER_DISCOVERY_ROUTINE ? cacheTtlMs : undefined
    };
}

/**
 * @summary Reads response body text safely when the fetch response exposes `text()`.
 * @param {Object} response Fetch response object.
 * @returns {Promise<String>}
 */
async function readResponseText(response) {
    return typeof response.text === 'function' ? await response.text() : '';
}

/**
 * @summary Extracts optional child-process settlement metadata (`code`, `signal`, `killed`) from an error.
 * @param {*} error Error or failure value.
 * @returns {Object}
 */
function extractCliErrorMetadata(error) {
    if (!error || typeof error !== 'object') {
        return {};
    }

    return {
        ...(error.code === undefined ? {} : {code: error.code}),
        ...(error.signal === undefined ? {} : {signal: error.signal}),
        ...(error.killed === undefined ? {} : {killed: error.killed === true})
    };
}

/**
 * @summary Normalizes an LMS CLI error or message into a bounded, home-redacted diagnostic string.
 * @param {*} error Error or message value.
 * @param {Object} [options]
 * @param {String} [options.fallback='unknown LM Studio load failure'] Fallback text when empty.
 * @param {Boolean} [options.redactImperatives=false] Scrub `lms load`/`lms unload`/`operator action` phrasing.
 * @returns {String}
 */
function sanitizeLmsFailureMessage(error, {
    fallback          = 'unknown LM Studio load failure',
    redactImperatives = false
} = {}) {
    let text = String(error?.message || error || fallback).replaceAll(os.homedir(), '~');

    if (redactImperatives) {
        text = text
            .replace(/\blms\s+(unload|load)\b/gi, 'LM Studio $1')
            .replace(/\boperator action\b/gi, 'automated heal');
    }

    return text.replace(/\s+/g, ' ').trim().slice(0, LMS_LOAD_FAILURE_MESSAGE_MAX_CHARS);
}

/**
 * @summary Executes an `lms` CLI subcommand with bounded timeout, SIGKILL settlement, and optional abort support.
 * @param {Object} options
 * @param {String[]} options.args CLI arguments passed to `lms`.
 * @param {String} options.operation Diagnostic label for failure wrapping.
 * @param {Number} options.timeoutMs Bounded child lifetime in milliseconds.
 * @param {Function} [options.execFileFn=execFile] Child-process seam for tests.
 * @param {AbortSignal} [options.signal] Optional caller-owned abort signal.
 * @param {String} [options.abortMessage] Optional fallback error message when aborted without an Error reason.
 * @returns {Promise<{stdout: String, stderr: String}>}
 */
function execLmsCli({args, operation, timeoutMs, execFileFn = execFile, signal, abortMessage}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            const abortError = signal.reason instanceof Error ? signal.reason : Object.assign(
                new Error(abortMessage || `${operation} aborted`),
                {name: 'AbortError', code: 'ABORT_ERR'}
            );

            reject(abortError);
            return;
        }

        execFileFn('lms', args, lmsExecOptions({
            timeout   : timeoutMs,
            killSignal: 'SIGKILL',
            ...(signal ? {signal} : {})
        }), (error, stdout = '', stderr = '') => {
            if (error) {
                const isCallerAbort = signal?.aborted && (
                    error === signal.reason ||
                    error?.cause === signal.reason ||
                    error?.name === 'AbortError' ||
                    error?.code === 'ABORT_ERR'
                );

                if (isCallerAbort) {
                    reject(signal.reason instanceof Error ? signal.reason : error);
                    return;
                }

                reject(createLmsCliError(operation, error, stderr));
                return;
            }

            resolve({stdout, stderr});
        });
    });
}

/**
 * @summary Retries an async probe up to `attempts` times with a fixed `delayMs` pause between failures.
 * @param {Object} options
 * @param {Number} options.attempts Maximum attempt count.
 * @param {Number} options.delayMs Delay in milliseconds between failed attempts.
 * @param {String} options.failurePrefix Error prefix when all attempts fail.
 * @param {Function} options.run Async probe body.
 * @returns {Promise<{attempt: Number, value: *}>}
 */
async function retryProbe({attempts, delayMs, failurePrefix, run}) {
    let lastError;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            return {attempt, value: await run(attempt)};
        } catch (error) {
            lastError = error;
            if (attempt < attempts) {
                await new Promise(resolve => setTimeout(resolve, delayMs));
            }
        }
    }

    throw new Error(`${failurePrefix}: ${lastError?.message || lastError}`);
}

/**
 * @summary Refuses a privileged provider mutation when the live recovery-authority oracle is no longer held.
 * @param {Function|null} isAuthorityHeld Optional authority oracle; non-functions pass without refusal.
 * @param {String} message Fail-loud error message.
 * @returns {void}
 */
function assertRuntimeAuthorityHeld(isAuthorityHeld, message) {
    if (typeof isAuthorityHeld === 'function' && isAuthorityHeld() !== true) {
        throw Object.assign(new Error(message), {reason: 'runtime-authority-lost'});
    }
}

/**
 * @summary Refuses a provider mutation when live demand admission has closed, attaching partial/uncertain disposition evidence.
 * @param {Object} options
 * @param {Function|null} options.isEffectStillAdmitted Optional demand-admission oracle.
 * @param {String} options.message Fail-loud refusal message.
 * @param {String} options.provider Provider key (`'openAiCompatible'` or `'ollama'`).
 * @param {Boolean} options.priorProviderEffect True when an earlier mutation in this pass already took effect.
 * @param {Boolean} options.priorAttemptUncertain True when no effect is confirmed but an earlier attempt failed.
 * @param {*} options.refusedModel Refused model id or role envelope.
 * @param {Function} options.buildResidencyFields Lazy factory for provider-specific residency lists.
 * @returns {void}
 */
function assertRuntimeEffectAdmitted({
    isEffectStillAdmitted,
    message,
    provider,
    priorProviderEffect,
    priorAttemptUncertain,
    refusedModel,
    buildResidencyFields
}) {
    if (typeof isEffectStillAdmitted !== 'function' || isEffectStillAdmitted() === true) {
        return;
    }

    const error = new Error(message);

    error.reason = priorProviderEffect
        ? 'runtime-effect-partially-applied'
        : priorAttemptUncertain
            ? 'runtime-effect-disposition-uncertain'
            : 'runtime-effect-not-admitted';

    if (priorProviderEffect || priorAttemptUncertain) {
        error.effectDisposition = priorProviderEffect ? 'partial' : 'uncertain';
        error.providerResidency = {
            action   : 'warm-provider',
            provider,
            ready    : false,
            admission: priorProviderEffect ? 'refused-after-partial' : 'refused-after-uncertain-attempt',
            refusedModel,
            ...buildResidencyFields()
        };
    }

    throw error;
}

/**
 * @summary Returns true when an error represents a runtime authority or effect-admission refusal.
 * @param {*} error Thrown error.
 * @param {Object} [options]
 * @param {Boolean} [options.includeAuthority=true] Whether `runtime-authority-*` reasons count as admission terminals.
 * @returns {Boolean}
 */
function isRuntimeAdmissionError(error, {includeAuthority = true} = {}) {
    const reason = error?.reason;

    if (typeof reason !== 'string') {
        return false;
    }

    return reason.startsWith('runtime-effect-') || (includeAuthority && reason.startsWith('runtime-authority-'));
}

/**
 * @summary Summarizes observed vs required model residency under one provider's model-id matching rule.
 *
 * Keeps required-available, extra, and missing derived from the same predicate so a payload can
 * never contradict itself (e.g. reporting an Ollama `:latest` alias as both extra and missing).
 *
 * THE production seam (`probeProviderParallelModelCapacity` feeds `DeploymentStateBridgeService`,
 * whose residency verdict licenses `warmProvider`): comparing exact ids here — while provider
 * helpers canonicalise — would leave the actuator driven by a permanent false negative with green
 * helper tests over it.
 *
 * @param {Object} options
 * @param {String[]} options.requiredModels Unique configured model ids.
 * @param {String[]} options.availableModelIds Unique observed model ids.
 * @param {String} options.provider Provider key (`'ollama'` or `'openAiCompatible'`).
 * @param {Number} options.requireParallelModels Configured parallel-model threshold.
 * @returns {{missingModels: String[], extraModels: String[], observedCount: Number, observedRequiredCount: Number, requiredResidentModels: Number}}
 */
function summarizeModelResidency({requiredModels, availableModelIds, provider, requireParallelModels}) {
    const satisfiedBy = id => resolveRequiredModelId(id, requiredModels, provider);

    return {
        missingModels         : requiredModels.filter(required =>
            !availableModelIds.some(observed => satisfiesRequiredModelId(required, observed, provider))),
        extraModels           : availableModelIds.filter(id => !satisfiedBy(id)),
        observedCount         : availableModelIds.length,
        observedRequiredCount : availableModelIds.filter(satisfiedBy).length,
        requiredResidentModels: Math.min(requireParallelModels, requiredModels.length)
    };
}

/**
 * @summary Builds a `{[modelId]: maxFiniteNumber}` map from `[modelId, value]` pairs.
 *
 * Same-model chat+embedding edge: when both roles share a model id (operator points chat +
 * embedding at the same identifier), keeps the LARGER cap so the role with the bigger envelope or
 * slot demand is not silently reduced by the smaller role's threshold.
 *
 * @param {Array<[String|undefined, *]>} entries Candidate `[modelId, value]` pairs.
 * @returns {Object}
 */
function buildRoleMaxMap(entries) {
    const map = {};

    for (const [modelId, value] of entries) {
        if (!modelId || !Neo.isNumber(value)) {
            continue;
        }
        if (map[modelId] === undefined || value > map[modelId]) {
            map[modelId] = value;
        }
    }

    return map;
}

/**
 * @summary Selects active configured provider roles (`modelProvider`, `graphProvider`, `embeddingProvider`) matching one provider family.
 * @param {Object} options
 * @param {Object} options.config aiConfig-shaped provider config.
 * @param {Function} options.matchesProvider Predicate over a configured provider key.
 * @param {String} [options.chatModel] Chat-role model identifier.
 * @param {String} [options.embeddingModel] Embedding-role model identifier.
 * @param {Number} [options.chatContextLength] Chat-role context limit.
 * @param {Number} [options.embeddingContextLength] Embedding-role context limit.
 * @param {Number} [options.chatParallel] Chat-role parallel slot count.
 * @param {Number} [options.embeddingParallel] Embedding-role parallel slot count.
 * @returns {Object[]}
 */
function selectProviderRoles({
    config,
    matchesProvider,
    chatModel,
    embeddingModel,
    chatContextLength,
    embeddingContextLength,
    chatParallel,
    embeddingParallel
}) {
    return [{
        provider     : config.modelProvider,
        providerRole : 'modelProvider',
        role         : 'chat',
        model        : chatModel,
        contextLength: chatContextLength,
        ...(chatParallel === undefined ? {} : {parallel: chatParallel})
    }, {
        provider     : config.graphProvider,
        providerRole : 'graphProvider',
        role         : 'chat',
        model        : chatModel,
        contextLength: chatContextLength,
        ...(chatParallel === undefined ? {} : {parallel: chatParallel})
    }, {
        provider     : config.embeddingProvider,
        providerRole : 'embeddingProvider',
        role         : 'embedding',
        model        : embeddingModel,
        contextLength: embeddingContextLength,
        ...(embeddingParallel === undefined ? {} : {parallel: embeddingParallel})
    }].filter(entry => matchesProvider(entry.provider) && entry.model);
}

/**
 * @summary Converts CLI/API numeric fields into finite numbers when possible.
 * @param {*} value Candidate numeric value.
 * @returns {Number|undefined}
 */
function toFiniteNumber(value) {
    if (Neo.isNumber(value)) {
        return value;
    }

    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);

        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }
}

/**
 * @summary Preserves execFile timeout/settlement evidence in LMS CLI diagnostics.
 * @param {Error} error Child-process failure.
 * @returns {String}
 * @private
 */
function describeLmsCliFailure(error) {
    const details = [error?.message || String(error)];

    if (error?.killed !== undefined) details.push(`killed=${error.killed === true}`);
    if (error?.signal) details.push(`signal=${error.signal}`);

    return details.join('; ');
}

/**
 * @summary Wraps an LMS CLI child failure without discarding settlement metadata.
 * @param {String} operation Human-readable CLI operation.
 * @param {Error} cause Raw execFile error.
 * @param {String} [stderr] Captured standard error.
 * @returns {Error}
 * @private
 */
function createLmsCliError(operation, cause, stderr = '') {
    const error = new Error(`${operation} failed: ${describeLmsCliFailure(cause)}${stderr ? `; stderr=${stderr.trim()}` : ''}`, {cause});

    error.code   = cause?.code;
    error.killed = cause?.killed === true;
    error.signal = cause?.signal;

    return error;
}

/**
 * @summary Recognizes LM Studio's identifier-collision refusal.
 *
 * `lms load` refuses with `A model with identifier <id> already exists.` when an instance under
 * that identifier is already resident. `loadLmsModel()` rejects every CLI failure uniformly, so
 * without this predicate the collision is indistinguishable from a real load failure — the ensure
 * verify stays unsatisfied and the supervisor retries forever (once measured: twelve cycles in six minutes).
 *
 * **A collision is not a failure.** It reports that the desired end state may already hold, which
 * is a question about the resident instance's *shape*, not about the load. Callers answer it by
 * re-probing and classifying rather than by retrying the load.
 *
 * Matched case-insensitively against the composed message because `createLmsCliError()` folds
 * stderr into it; matching the identifier is deliberately avoided, since the id is caller-supplied
 * and a substring match on it would admit unrelated failures that happen to quote the model name.
 *
 * @param {Error|Object} error Rejection from `loadLmsModel()` or an injected loader.
 * @returns {Boolean}
 */
export function isLmsIdentifierCollision(error) {
    return /model with identifier .* already exists/i.test(String(error?.message || ''));
}

/**
 * @summary Reads the first finite numeric value from a row using tolerant field aliases.
 * @param {Object} row Parsed LM Studio `lms ps --json` row.
 * @param {String[]} keys Candidate field names.
 * @returns {Number|undefined}
 */
function readNumericField(row, keys, {strict = false, fieldName = 'numeric metadata'} = {}) {
    const observed = [];

    for (const key of keys) {
        if (!Object.hasOwn(row || {}, key) || row[key] === null || row[key] === undefined || row[key] === '') {
            continue;
        }

        const value = toFiniteNumber(row[key]);

        if (value === undefined || (strict && (!Number.isInteger(value) || value <= 0))) {
            if (strict) {
                throw new TypeError(`lms ps --json returned invalid ${fieldName}`);
            }

            continue;
        }

        observed.push(value);
    }

    if (strict && new Set(observed).size > 1) {
        throw new TypeError(`lms ps --json returned conflicting ${fieldName}`);
    }

    return observed[0];
}

/**
 * @summary Classifies one configured model from a trustworthy `lms ps` snapshot.
 *
 * `missing` is positive non-residency evidence and permits an additive load. `unknown` is never
 * mutation authority. LM Studio legitimately reports `parallel:null` for embedding residents, so
 * an unobservable parallel remains readiness-compatible while numeric mismatches stay report-only.
 *
 * @param {Object} options
 * @param {Object[]} options.loadedModels Normalized loaded-model rows.
 * @param {String} options.model Exact configured LM Studio identifier.
 * @param {Object} [options.contextLengths] Required context map.
 * @param {Object} [options.parallels] Required parallel map.
 * @returns {Object} Classified observation.
 * @private
 */
function classifyLmsLoadedModelObservation({
    loadedModels,
    model,
    contextLengths = {},
    parallels      = {}
}) {
    const exactRows = (Array.isArray(loadedModels) ? loadedModels : []).filter(item => item?.id === model);

    if (exactRows.length === 0) {
        return {status: 'missing', model};
    }
    if (exactRows.length !== 1) {
        return {
            status: 'unknown',
            model,
            reason: 'conflicting-exact-rows'
        };
    }

    const observed         = exactRows[0],
          requiredContext  = contextLengths?.[model],
          requiredParallel = parallels?.[model],
          hasContextGate   = Neo.isNumber(requiredContext),
          hasParallelGate  = Neo.isNumber(requiredParallel);

    if (hasContextGate && !Neo.isNumber(observed.contextLength)) {
        return {
            status: 'unknown',
            model,
            observed,
            reason: 'context-metadata-unknown'
        };
    }

    const contextGap  = hasContextGate && observed.contextLength < requiredContext,
          parallelGap = hasParallelGate && Neo.isNumber(observed.parallel) && observed.parallel !== requiredParallel;

    if (contextGap || parallelGap) {
        return {
            status               : 'mismatch',
            model,
            observed,
            contextLength        : observed.contextLength,
            requiredContextLength: hasContextGate ? requiredContext : undefined,
            parallel             : observed.parallel,
            requiredParallel     : hasParallelGate ? requiredParallel : undefined
        };
    }

    return {
        status: 'sufficient',
        model,
        observed
    };
}

/**
 * @summary Extracts loaded LM Studio model metadata from `lms ps --json`.
 *
 * LM Studio CLI output has evolved across versions, so this normalizer accepts
 * common array/object envelopes and field aliases while preserving only the
 * readiness facts Neo needs: model id, loaded context length, and parallel slots.
 *
 * @param {Object[]|Object} payload Parsed JSON payload from `lms ps --json`.
 * @param {Object} [options]
 * @param {Boolean} [options.strict=false] Reject invalid envelopes, rows, and duplicate exact ids.
 * @returns {Object[]}
 */
export function getLmsLoadedModels(payload, {strict = false} = {}) {
    const rows = [payload, payload?.models, payload?.data, payload?.loadedModels].find(Array.isArray) ?? null;

    if (!rows) {
        assertRequired(!strict, 'lms ps --json returned an invalid loaded-model envelope');
        return [];
    }

    const models = [];
    const seen   = new Set();

    for (const row of rows) {
        const identifiers = ['id', 'identifier', 'model', 'name']
            .filter(key => Object.hasOwn(row || {}, key) && row[key] !== null && row[key] !== undefined && row[key] !== '')
            .map(key => row[key]);
        const id = identifiers[0] || (!strict ? row?.path || row?.modelKey : undefined);

        if (strict && (identifiers.some(value => typeof value !== 'string' || value.trim() === '') ||
            new Set(identifiers).size > 1)) {
            throw new TypeError('lms ps --json returned conflicting or invalid loaded-model identifiers');
        }
        if (!id || (strict && (typeof id !== 'string' || id.trim() === ''))) {
            assertRequired(!strict, 'lms ps --json returned a loaded-model row without an identifier');
            continue;
        }
        if (seen.has(id)) {
            assertRequired(!strict, `lms ps --json returned conflicting rows for '${id}'`);
            continue;
        }

        seen.add(id);
        const model = {
            id,
            contextLength: readNumericField(row, LMS_CONTEXT_LENGTH_KEYS, {strict, fieldName: `context metadata for '${id}'`}),
            parallel     : readNumericField(row, LMS_PARALLEL_KEYS, {strict, fieldName: `parallel metadata for '${id}'`})
        };

        for (const key of LMS_PASSTHROUGH_KEYS) {
            if (row?.[key] !== undefined) {
                model[key] = row[key];
            }
        }

        models.push(model);
    }

    return models;
}

/**
 * @summary Fetches loaded LM Studio model metadata using the CLI's JSON surface.
 * @probeDisposition observation
 * @param {Object} options
 * @param {Number} options.timeoutMs CLI timeout. Required; no module-level default.
 * @param {Function} [options.execFileFn=execFile] Child-process seam for tests.
 * @param {String} [options.freshness='force'] `routine` enables TTL caching; `force` bypasses completed cache.
 * @param {Number} [options.cacheTtlMs] Required for routine caching.
 * @param {AbortSignal} [options.signal] Caller-owned cancellation signal. Signal-bearing probes are
 *     intentionally not coalesced because one caller must not abort another caller's shared child.
 * @param {Boolean} [options.unshared=false] Bypass cache and in-flight coalescing for an additive
 *     load decision's immediate observation boundary.
 * @returns {Promise<Object[]>}
 */
export function fetchLmsLoadedModels({
    timeoutMs,
    execFileFn = execFile,
    freshness  = PROVIDER_DISCOVERY_FORCE,
    cacheTtlMs,
    signal,
    unshared = false
} = {}) {
    if (typeof timeoutMs !== 'number') {
        return Promise.reject(new TypeError('fetchLmsLoadedModels: timeoutMs is required'));
    }

    const runProbe = async () => {
        const {stdout} = await execLmsCli({
            args        : ['ps', '--json'],
            operation   : 'lms ps --json',
            timeoutMs,
            execFileFn,
            signal,
            abortMessage: 'fetchLmsLoadedModels aborted'
        });

        try {
            if (!stdout.trim()) {
                throw new TypeError('lms ps --json returned empty output');
            }

            return getLmsLoadedModels(JSON.parse(stdout), {strict: true});
        } catch (parseError) {
            throw new Error(`lms ps --json returned invalid JSON: ${parseError.message}`);
        }
    };

    if (signal || unshared) {
        assertProviderDiscoveryFreshness({freshness, cacheTtlMs, caller: 'fetchLmsLoadedModels'});
        return runProbe();
    }

    return runProviderDiscoveryProbe({
        key   : `lms-loaded-models:${timeoutMs}`,
        freshness,
        cacheTtlMs,
        caller: 'fetchLmsLoadedModels',
        runProbe
    });
}

/**
 * @summary Normalizes Ollama running-model entries (strings or `/api/ps` objects) into deduplicated `{id, contextLength}` rows.
 * @param {Array<String|Object>} items Raw model ids or `/api/ps` model entries.
 * @param {Object} [options]
 * @param {Boolean} [options.preferId=false] Prefer `.id` over `.name`/`.model` and accept bare strings.
 * @returns {Object[]}
 */
function normalizeOllamaModelRows(items, {preferId = false} = {}) {
    if (!Array.isArray(items)) {
        return [];
    }

    const map = new Map();

    for (const item of items) {
        if (preferId && typeof item === 'string') {
            if (item) map.set(item, {id: item, contextLength: undefined});
            continue;
        }

        const id = preferId ? (item?.id || item?.name || item?.model) : (item?.name || item?.model || item?.id);
        if (!id || (!preferId && map.has(id))) {
            continue;
        }

        const contextLength = preferId && Neo.isNumber(item.contextLength)
            ? item.contextLength
            : (Neo.isNumber(item?.context_length) ? item.context_length : undefined);

        map.set(id, {id, contextLength});
    }

    return [...map.values()];
}

/**
 * @summary Extracts currently loaded model identifiers from an Ollama `/api/ps` payload.
 *
 * Native Ollama exposes currently resident models as `models: [{name, model}]`.
 * `id` is accepted as a tolerance seam for compatible local-server variants, but
 * the returned list still represents observed residency, not a config default.
 *
 * @param {Object} payload Parsed `/api/ps` response.
 * @returns {String[]}
 */
export function getOllamaRunningModelIds(payload) {
    return getOllamaRunningModels(payload).map(item => item.id);
}

/**
 * @summary Extracts resident native Ollama model metadata from `/api/ps`.
 *
 * Ollama reports the loaded context as `context_length` per running model. The
 * readiness layer preserves it so a model that is merely resident at the default
 * 4K-ish context window cannot satisfy Neo's configured local-model context cap.
 *
 * @param {Object} payload Parsed `/api/ps` response.
 * @returns {Object[]}
 */
export function getOllamaRunningModels(payload) {
    return normalizeOllamaModelRows(payload?.models);
}

/**
 * @summary Fetches model ids from an OpenAI-compatible provider.
 * @probeDisposition intervention (abort-in-flight)
 *
 * @param {Object} options
 * @param {String} options.host Provider host.
 * @param {Number} options.timeoutMs HTTP timeout. Required; no module-level default.
 * @param {String} [options.apiKey] The lane's key, sent as a bearer when given. An endpoint behind a key answers a
 * keyless enumeration with 401/403, or 404 before it routes. A failure carries the HTTP `status`.
 * @param {Function} [options.fetchFn=fetch] Fetch seam for tests.
 * @param {String} [options.freshness='force'] `routine` enables TTL caching; `force` bypasses completed cache.
 * @param {Number} [options.cacheTtlMs] Required for routine caching.
 * @returns {Promise<String[]>}
 */
export async function fetchOpenAiCompatibleModelIds({
    host,
    timeoutMs,
    apiKey,
    fetchFn    = fetch,
    freshness  = PROVIDER_DISCOVERY_FORCE,
    cacheTtlMs
} = {}) {
    assertRequired(host, 'fetchOpenAiCompatibleModelIds: host is required');
    assertRequired(typeof timeoutMs === 'number', 'fetchOpenAiCompatibleModelIds: timeoutMs is required');

    // an observation belongs to the credential that asked: the cache is scoped by a fingerprint, never the key itself
    const scope = apiKey ? `bearer:${createHash('sha256').update(apiKey).digest('hex').slice(0, 16)}` : 'anonymous';

    return runProviderDiscoveryProbe({
        key   : `openai-compatible-models:${host}:${timeoutMs}:${scope}`,
        freshness,
        cacheTtlMs,
        caller: 'fetchOpenAiCompatibleModelIds',
        async runProbe() {
            // composed as the client composes `${host}/v1/chat/completions`, so a hosted prefix (`/v1beta/openai`) stays
            const url      = `${host.replace(/\/+$/, '')}/v1/models`;
            const response = await fetchFn(url, {
                method: 'GET',
                ...(apiKey && {headers: {authorization: `Bearer ${apiKey}`}}),
                signal: AbortSignal.timeout(timeoutMs)
            });

            if (!response.ok) {
                const text = await readResponseText(response);

                throw Object.assign(
                    new Error(`OpenAI-compatible model enumeration failed: HTTP ${response.status}${text ? ` - ${text}` : ''}`),
                    {status: response.status}
                );
            }

            return getOpenAiCompatibleModelIds(await response.json());
        }
    });
}

/**
 * @summary Checks OpenAI-compatible embedding readiness through metadata or one tiny canary.
 * @probeDisposition intervention (abort-in-flight, occupy-slot, advance-state)
 *
 * Metadata-only mode evaluates authoritative LM Studio resident-context rows and performs no
 * embedding request or input-suffix work. Canary mode verifies `/v1/embeddings` can serve the
 * configured model without returning or logging vector bodies. In canary mode, the caller owns
 * load gating through `shouldRun`; a skipped decision returns an explicit degraded envelope instead
 * of issuing provider work during heavy maintenance or known contention.
 *
 * @param {Object} options
 * @param {String} options.host Provider host.
 * @param {String} options.model Embedding model identifier.
 * @param {String} [options.input] Tiny canary text. Required unless `metadataOnly`; capped at 256 UTF-8 bytes.
 * @param {Number} options.timeoutMs HTTP timeout. Required; no module-level default.
 * @param {String} [options.apiKey] Optional OpenAI-compatible bearer token.
 * @param {Object[]} [options.lmsLoadedModels] LMS metadata rows; required evidence in metadata-only mode and optional suffix metadata in canary mode.
 * @param {Boolean} [options.metadataOnly=false] Check authoritative LMS context without issuing an embedding canary.
 * @param {Function} [options.fetchFn=fetch] Fetch seam for tests.
 * @param {Function} [options.shouldRun] Optional canary-mode load/backpressure gate.
 * @returns {Promise<Object>}
 */
export async function checkOpenAiCompatibleEmbeddingServing({
    host,
    model,
    input,
    timeoutMs,
    apiKey,
    lmsLoadedModels = [],
    metadataOnly = false,
    fetchFn = fetch,
    shouldRun
} = {}) {
    assertRequired(host, 'checkOpenAiCompatibleEmbeddingServing: host is required');
    assertRequired(model, 'checkOpenAiCompatibleEmbeddingServing: model is required');
    assertRequired(typeof timeoutMs === 'number', 'checkOpenAiCompatibleEmbeddingServing: timeoutMs is required');
    assertRequired(metadataOnly || (Neo.isString(input) && input.length > 0), 'checkOpenAiCompatibleEmbeddingServing: non-empty input is required');
    assertRequired(metadataOnly || Buffer.byteLength(input, 'utf8') <= 256, 'checkOpenAiCompatibleEmbeddingServing: input must be <= 256 UTF-8 bytes');

    const base        = {provider: 'openAiCompatible', host, model},
          degraded    = extra => ({ready: false, degraded: true, ...base, ...extra}),
          readyResult = extra => ({ready: true, degraded: false, ...base, ...extra}),
          gate        = !metadataOnly && shouldRun ? await shouldRun({host, model, timeoutMs}) : true;

    if (gate === false || gate?.run === false || gate?.skipped === true) {
        return degraded({
            skipped: true,
            reason : gate?.reason || 'embedding-serving-canary-skipped',
            warning: gate?.warning || `[provider/openAiCompatible] embedding-serving canary skipped for '${model}': ${gate?.reason || 'load gate returned false'}`
        });
    }

    const loadedModel = Array.isArray(lmsLoadedModels)
        ? lmsLoadedModels.find(item => item?.id === model)
        : null;

    // The probe input is deliberately tiny, so it answers "can the provider answer at all" — and a
    // lane whose per-slot context is below the safe band would pass it while being unable to hold a
    // single safe-band input. Readiness must answer the harder question: when the loaded context is
    // known and below the band, the lane is NOT ready, and both numbers are named because the
    // actionable surface is whichever one is wrong. A truncated embed is silent and permanent; a
    // false not-ready is loud and recoverable, so the floor fires on knowledge, not on doubt.
    const safeProcessingLimitTokens = aiConfig.localModels.embedding.safeProcessingLimitTokens;

    if (loadedModel && Number.isFinite(Number(loadedModel.contextLength)) &&
        isEmbeddingContextBelowSafeBand(loadedModel.contextLength, safeProcessingLimitTokens)) {
        return degraded({
            reason : 'embedding-context-below-safe-band',
            warning: `[provider/openAiCompatible] embedding lane for '${model}' cannot hold a safe-band input (loadedContext=${loadedModel.contextLength}, safeProcessingLimitTokens=${safeProcessingLimitTokens})`
        });
    }

    if (metadataOnly) {
        if (!loadedModel || !Number.isFinite(Number(loadedModel.contextLength))) {
            return degraded({
                reason : 'embedding-context-unobservable',
                warning: `[provider/openAiCompatible] embedding lane context for '${model}' is not observable`
            });
        }

        return readyResult({observedContextLength: Number(loadedModel.contextLength)});
    }

    const headers      = {'content-type': 'application/json', ...(apiKey ? {authorization: `Bearer ${apiKey}`} : {})};
    const requestInput = withLmsEmbeddingInputSuffix(input, loadedModel);

    const runProbe = async () => {
        const response = await fetchFn(new URL('/v1/embeddings', host).toString(), {
            method: 'POST',
            headers,
            body  : JSON.stringify({model, input: requestInput}),
            signal: AbortSignal.timeout(timeoutMs)
        });

        if (!response.ok) {
            const text    = await readResponseText(response),
                  message = `HTTP ${response.status}${text ? ` - ${text.slice(0, 256)}` : ''}`;

            return degraded({
                status : response.status,
                error  : {message},
                warning: `[provider/openAiCompatible] embedding-serving canary failed for '${model}': ${message}`
            });
        }

        const payload = await response.json(),
              vector  = payload?.data?.[0]?.embedding;

        if (!Array.isArray(vector)) {
            return degraded({
                error  : {message: 'response did not contain data[0].embedding[]'},
                warning: `[provider/openAiCompatible] embedding-serving canary failed for '${model}': response did not contain data[0].embedding[]`
            });
        }

        return readyResult({vectorLength: vector.length});
    };

    return enqueueEmbeddingServingProbe(runProbe).catch(error => degraded({
        error  : {message: error?.message || String(error), code: error?.code},
        warning: `[provider/openAiCompatible] embedding-serving canary failed for '${model}': ${error?.message || error}`
    }));
}

/**
 * @summary Reads the embedding engine's live slot shape from `/slots` — ONE SHOT, never per request.
 * @probeDisposition intervention (abort-in-flight)
 *
 * The path and field names come from `PROVIDER_LANE_ENDPOINT_CONTRACT.embedding.slotContext` rather
 * than being spelled here, so the endpoint has one owner.
 *
 * **Why one-shot is load-bearing:** every per-request `/slots` probe was deliberately removed from
 * the dispatch path, because the endpoint starves under full embedding grind and gating on it
 * manufactures failures out of expected state. That reasoning is about the REQUEST PATH. At boot the
 * lane is not under grind, which is the one moment the reading is trustworthy. Callers must therefore
 * invoke this exactly once and cache the result; a recurring caller re-creates the removed pattern.
 *
 * Returns `null` on any transport or status failure rather than throwing: the caller records an
 * explicit unobservable verdict, and an exception at orchestrator boot degrades container liveness
 * into a restart lever.
 *
 * @param {Object} options
 * @param {String} options.host Embedding provider host.
 * @param {Number} options.timeoutMs HTTP timeout. Required; no module-level default.
 * @param {Function} [options.fetchFn=fetch] Fetch seam for tests.
 * @returns {Promise<Object[]|null>} Decoded `/slots` payload, or `null` when unreadable.
 */
export async function fetchEmbeddingLaneSlots({host, timeoutMs, fetchFn = fetch} = {}) {
    assertRequired(host, 'fetchEmbeddingLaneSlots: host is required');
    assertRequired(typeof timeoutMs === 'number', 'fetchEmbeddingLaneSlots: timeoutMs is required');

    const {path, method} = PROVIDER_LANE_ENDPOINT_CONTRACT.embedding.slotContext;

    try {
        const response = await fetchFn(new URL(path, host).toString(), {
            method,
            signal: AbortSignal.timeout(timeoutMs)
        });

        return response?.ok ? await response.json() : null
    } catch {
        return null
    }
}

/**
 * @summary Fetches currently resident model ids from native Ollama.
 *
 * @param {Object} options
 * @param {String} options.host Provider host.
 * @param {Number} options.timeoutMs HTTP timeout. Required; no module-level default.
 * @param {Function} [options.fetchFn=fetch] Fetch seam for tests.
 * @returns {Promise<String[]>}
 */
export async function fetchOllamaRunningModelIds({host, timeoutMs, fetchFn = fetch} = {}) {
    return (await fetchOllamaRunningModels({host, timeoutMs, fetchFn})).map(item => item.id);
}

/**
 * @summary Fetches resident native Ollama model metadata from `/api/ps`.
 * @probeDisposition intervention (abort-in-flight)
 * @param {Object} options
 * @param {String} options.host Provider host.
 * @param {Number} options.timeoutMs HTTP timeout. Required; no module-level default.
 * @param {Function} [options.fetchFn=fetch] Fetch seam for tests.
 * @returns {Promise<Object[]>}
 */
export async function fetchOllamaRunningModels({host, timeoutMs, fetchFn = fetch} = {}) {
    assertRequired(host, 'fetchOllamaRunningModels: host is required');
    assertRequired(typeof timeoutMs === 'number', 'fetchOllamaRunningModels: timeoutMs is required');

    const url      = new URL('/api/ps', host).toString();
    const response = await fetchFn(url, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
        const text = await readResponseText(response);
        throw new Error(`Ollama running-model enumeration failed: HTTP ${response.status}${text ? ` - ${text}` : ''}`);
    }

    return getOllamaRunningModels(await response.json());
}

/**
 * @summary Warms one native Ollama model without abandoning dispatched provider work.
 * @probeDisposition intervention (occupy-slot, warm-or-evict, advance-state)
 *
 * Native Ollama is not an OpenAI-compatible provider behind a different selector:
 * chat/generation work is warmed through `/api/chat`, while vector work is warmed
 * through `/api/embed`. `keep_alive` flows from operator config so readiness
 * matches the same residency policy used by normal provider calls. One in-flight
 * warm is coalesced per exact provider/model shape. The caller deadline ends only
 * the readiness wait: the underlying fetch is never aborted, remains handled, and
 * is reused by later readiness cycles until it actually settles.
 *
 * @param {Object} options
 * @param {String} options.host Ollama host.
 * @param {String} options.model Ollama model identifier.
 * @param {String} options.role Either `'chat'` or `'embedding'`.
 * @param {String|Number} [options.keepAlive] Ollama keep_alive value.
 * @param {Number} [options.contextLength] Native Ollama `options.num_ctx` warm-up override.
 * @param {Number} options.timeoutMs Caller wait deadline. Required; no module-level default.
 * @param {Function} [options.fetchFn=fetch] Fetch seam for tests.
 * @param {Object|null} [options.providerActivityRecorder] Best-effort provider lifecycle sink.
 * @param {String} [options.service='orchestrator'] Source-owned provider activity service.
 * @param {Object} [options.log=logger] Logger seam.
 * @returns {Promise<Object>} Completed warm result or explicit `{pending: true}` disposition.
 */
export async function warmOllamaRoleModel({
    host,
    model,
    role,
    keepAlive,
    contextLength,
    timeoutMs,
    fetchFn = fetch,
    providerActivityRecorder = null,
    service = 'orchestrator',
    log = logger
} = {}) {
    assertRequired(host, 'warmOllamaRoleModel: host is required');
    assertRequired(model, 'warmOllamaRoleModel: model is required');
    assertRequired(Number.isFinite(timeoutMs) && timeoutMs > 0, 'warmOllamaRoleModel: timeoutMs must be a positive number');
    assertRequired(role === 'chat' || role === 'embedding', "warmOllamaRoleModel: role must be 'chat' or 'embedding'");
    assertRequired(
        keepAlive === undefined || typeof keepAlive === 'string' || Number.isFinite(keepAlive),
        'warmOllamaRoleModel: keepAlive must be a string or finite number when provided'
    );

    const endpoint = role === 'embedding' ? '/api/embed' : '/api/chat';
    const payload  = {
        ...(role === 'embedding'
            ? {model, input: ''}
            : {model, messages: [{role: 'user', content: ''}], stream: false}),
        ...(keepAlive !== undefined ? {keep_alive: keepAlive} : {}),
        ...(Neo.isNumber(contextLength) ? {options: {num_ctx: contextLength}} : {})
    };

    const operationKey = JSON.stringify([
        new URL(endpoint, host).toString(),
        model,
        role,
        Neo.isNumber(contextLength) ? contextLength : null,
        keepAlive === undefined ? ['omitted'] : ['provided', keepAlive]
    ]);
    let providerPromise = ollamaWarmInflight.get(operationKey);

    if (!providerPromise) {
        providerPromise = observeUnqueuedProviderActivity({
            recorder: providerActivityRecorder,
            activity: {
                model,
                operationStage: 'unknown',
                priority      : 'unknown',
                provider      : 'ollama',
                role,
                service
            },
            task: async () => {
                const response = await fetchFn(new URL(endpoint, host).toString(), {
                    method : 'POST',
                    headers: {'content-type': 'application/json'},
                    body   : JSON.stringify(payload)
                });

                if (!response.ok) {
                    const text = await readResponseText(response);
                    throw new Error(`Ollama ${role} model warmup failed for '${model}': HTTP ${response.status}${text ? ` - ${text}` : ''}`);
                }

                let raw = null;

                if (typeof response.text === 'function') {
                    const text = await response.text();

                    if (text.trim()) {
                        try {
                            raw = JSON.parse(text);
                        } catch {
                            raw = null;
                        }
                    }
                } else if (typeof response.json === 'function') {
                    try {
                        raw = await response.json();
                    } catch {
                        raw = null;
                    }
                }

                return {
                    model,
                    role,
                    endpoint,
                    evalSample: extractOllamaEvalSample(raw, {model, role})
                };
            }
        });
        ollamaWarmInflight.set(operationKey, providerPromise);
        const clearInflight = () => {
            if (ollamaWarmInflight.get(operationKey) === providerPromise) {
                ollamaWarmInflight.delete(operationKey);
            }
        };
        providerPromise.then(clearInflight, clearInflight);
    }

    return new Promise((resolve, reject) => {
        let settled = false;

        const timer = setTimeout(() => {
            if (settled) return;

            settled = true;
            log.warn?.(`[ProviderReadinessHelper] Ollama ${role} model '${model}' warm is still in flight after ${timeoutMs}ms; retaining and coalescing provider work.`);
            resolve({
                code                   : OLLAMA_WARM_PROVIDER_PENDING_CODE,
                model,
                role,
                endpoint,
                pending                : true,
                providerWorkDisposition: 'in-flight',
                timeoutMs
            });
        }, timeoutMs);
        const settle = (fn, value) => {
            if (settled) return;

            settled = true;
            clearTimeout(timer);
            fn(value);
        };

        providerPromise.then(
            value => settle(resolve, value),
            error => settle(reject, error)
        );
    });
}

/**
 * @summary Invokes `lms load <model> [--context-length <N>]` for one LM Studio model.
 *
 * When `contextLength` is provided, appends `--context-length <N>` to the `lms`
 * CLI arguments so the model loads with the operator-declared context window
 * instead of the modelfile default (typically 4K-8K). Closes the silent
 * context-mismatch failure mode where downstream chat invocations exceed the
 * loaded-model cap and return empty bodies.
 *
 * @param {String} model LM Studio model identifier.
 * @param {Object} [options]
 * @param {Function} [options.execFileFn=execFile] Child-process seam for tests.
 * @param {Number} [options.contextLength] LM Studio loaded-model context-window override (tokens).
 * @param {Number} [options.parallel] LM Studio loaded-model parallel-slot count (`--parallel`). Each
 * slot holds an independent KV cache at the loaded context window, so the slot count multiplies the
 * model's resident RAM. Omit to inherit the lms default; set low for a lease-serialized role whose
 * concurrent demand is 1 (the chat model) to reclaim the idle KV-cache multiplier.
 * @param {String} [options.identifier] Stable LM Studio loaded-model identifier.
 * @param {Number} options.timeoutMs Bounded child lifetime.
 * @probeDisposition intervention (warm-or-evict, advance-state)
 * @returns {Promise<{stdout: String, stderr: String}>}
 */
export async function loadLmsModel(model, {execFileFn = execFile, contextLength, parallel, identifier, timeoutMs} = {}) {
    assertRequired(model, 'loadLmsModel: model is required');
    assertRequired(Neo.isNumber(timeoutMs) && timeoutMs > 0, 'loadLmsModel: timeoutMs is required');

    const args = ['load', model];
    if (Neo.isNumber(contextLength)) args.push('--context-length', String(contextLength));
    if (Neo.isNumber(parallel)) args.push('--parallel', String(parallel));
    if (Neo.isString(identifier) && identifier) args.push('--identifier', identifier);

    return execLmsCli({args, operation: `lms load ${model}`, timeoutMs, execFileFn});
}

/**
 * @summary Invokes `lms unload <identifier>` to evict a diagnosed wrong resident model in LM Studio.
 *
 * Restored strictly for the wrong-resident self-heal (`ensureLmsModelsLoaded` under `warm-provider`):
 * evicts one pinned role's mis-shaped resident or foreign resident before loading the configured shape.
 *
 * @param {String} identifier LM Studio resident model identifier.
 * @param {Object} [options]
 * @param {Function} [options.execFileFn=execFile] Child-process seam for tests.
 * @param {Number} options.timeoutMs Bounded child lifetime.
 * @probeDisposition intervention (warm-or-evict, advance-state)
 * @returns {Promise<{stdout: String, stderr: String}>}
 */
export async function unloadLmsModel(identifier, {execFileFn = execFile, timeoutMs} = {}) {
    assertRequired(Neo.isString(identifier) && identifier, 'unloadLmsModel: identifier is required');
    assertRequired(Neo.isNumber(timeoutMs) && timeoutMs > 0, 'unloadLmsModel: timeoutMs is required');

    return execLmsCli({
        args     : ['unload', identifier],
        operation: `LM Studio CLI unload (${identifier})`,
        timeoutMs,
        execFileFn
    });
}

/**
 * @summary Extracts the selected LM Studio runtime rows from `lms runtime ls` output.
 *
 * The CLI exposes no JSON mode, so these rows are deliberately opaque evidence rather than a parsed
 * runtime schema. Whitespace is normalized to keep the fingerprint stable while the full selected
 * row remains operator-readable. An empty array means the vendor surface was readable but did not
 * expose a selected runtime.
 *
 * @param {String} output Human-readable `lms runtime ls` output.
 * @returns {String[]} Selected runtime rows, sorted for stable fingerprinting.
 */
export function getLmsSelectedRuntimeRows(output) {
    assertRequired(Neo.isString(output), 'getLmsSelectedRuntimeRows: output must be a string');

    return output
        .split(/\r?\n/)
        .map(line => line.trim().replace(/\s+/g, ' '))
        .filter(line => line.includes('✓'))
        .sort()
}

/**
 * @summary Observes LM Studio's selected runtime rows without interpreting the vendor table schema.
 * @probeDisposition observation
 * @param {Object} [options]
 * @param {Function} [options.execFileFn=execFile] Child-process seam for tests.
 * @param {Number} options.timeoutMs Bounded child lifetime.
 * @returns {Promise<String[]>}
 */
export async function fetchLmsSelectedRuntimeRows({execFileFn = execFile, timeoutMs} = {}) {
    assertRequired(Neo.isNumber(timeoutMs) && timeoutMs > 0, 'fetchLmsSelectedRuntimeRows: timeoutMs is required');

    const {stdout} = await execLmsCli({args: ['runtime', 'ls'], operation: 'lms runtime ls', timeoutMs, execFileFn});

    return getLmsSelectedRuntimeRows(stdout);
}

/**
 * @summary Creates a finite, same-fingerprint guard for LM Studio additive-load failures.
 *
 * This is intentionally narrower than `boundedRetryGate`: an LMS identifier collision becomes a
 * failure only AFTER the residency re-probe declines to adopt it, and the stable error fingerprint
 * exists only after the load settles. A pre-run generic failure gate would count the collision too
 * early and cannot rotate on an error that changes during the run.
 *
 * The guard owns no scheduling and never invokes `lms load`. Callers ask `beforeAttempt()`, run the
 * existing load/adoption flow when admitted, then call `recordFailure()` only for a failure that
 * survived collision classification. Runtime rows are best-effort opaque evidence, never the sole
 * correctness key: only an observed-A → observed-B change re-arms immediately; an unavailable
 * vendor observation is represented explicitly as `unknown` and preserves the prior generation.
 * Terminal generations permit one half-open attempt after `halfOpenAfterMs`, so an unreadable or
 * format-drifted runtime surface cannot make recovery impossible. The guard reserves the NEXT
 * half-open window when admitting that attempt — before caller code runs — so a caller which must
 * throw without recording a load failure cannot leave the elapsed window open to every later cycle.
 * The vendor table cannot identify which selected runtime owns one missing model, so any observed
 * selected-row-set change grants one fresh bounded generation; that safe-but-imprecise re-arm can
 * never recreate an unbounded loop.
 *
 * @param {Object} options
 * @param {Number} options.maxEquivalentFailures Consecutive equal-fingerprint budget.
 * @param {Number} options.halfOpenAfterMs Delay before one terminal half-open attempt.
 * @param {Function} [options.fetchRuntimeRows=fetchLmsSelectedRuntimeRows] Runtime observation seam.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @returns {{beforeAttempt: Function, recordFailure: Function, clear: Function, snapshot: Function}}
 */
export function createLmsLoadFailureGuard({
    maxEquivalentFailures,
    halfOpenAfterMs,
    fetchRuntimeRows = fetchLmsSelectedRuntimeRows,
    now = Date.now
} = {}) {
    for (const [name, value] of Object.entries({maxEquivalentFailures, halfOpenAfterMs})) {
        if (!Neo.isNumber(value) || value <= 0) {
            throw new TypeError(`createLmsLoadFailureGuard: ${name} must be a positive number`);
        }
    }

    const states      = new Map(),
          readRuntime = async timeoutMs => {
              try {
                  const rows = await fetchRuntimeRows({timeoutMs});

                  return {status: rows.length ? 'observed' : 'unknown', selectedRows: rows};
              } catch (error) {
                  return {status: 'unknown', selectedRows: [], error: sanitizeLmsFailureMessage(error)};
              }
          };
    const buildStateKey      = ({host, model}) => JSON.stringify({host, model});
    const buildGenerationKey = ({host, model, contextLength, parallel, identifier}) => JSON.stringify({
        host,
        model,
        identifier   : identifier || model,
        contextLength: Neo.isNumber(contextLength) ? contextLength : null,
        parallel     : Neo.isNumber(parallel) ? parallel : null
    });
    const project = state => state ? structuredClone({
        status            : state.terminal ? 'open' : 'tracking',
        host              : state.host,
        model             : state.model,
        generationKey     : state.generationKey,
        failureFingerprint: state.failureFingerprint,
        failureStreak     : state.failureStreak,
        failureBudget     : maxEquivalentFailures,
        halfOpenAfterMs   : state.halfOpenAfterMs,
        nextAttemptAt     : state.nextAttemptAt,
        terminal          : state.terminal,
        stopReason        : state.stopReason,
        runtime           : state.runtime,
        runtimeObservation: state.runtimeObservation,
        failure           : state.failure,
        retryDisposition  : state.terminal ? 'blocked-until-half-open-or-change' : 'retry-on-next-scheduled-cycle',
        resumeVia         : 'observed runtime/model/load-shape change, resident observation, process restart, or half-open probe'
    }) : null;

    return {
        async beforeAttempt({host, model, contextLength, parallel, identifier, timeoutMs}) {
            const runtime          = await readRuntime(timeoutMs),
                  stateKey         = buildStateKey({host, model}),
                  generationKey    = buildGenerationKey({host, model, contextLength, parallel, identifier}),
                  state            = states.get(stateKey),
                  effectiveRuntime = runtime.status === 'unknown' && state?.runtime?.status === 'observed'
                      ? state.runtime
                      : runtime,
                  currentTime      = now(),
                  admit            = (extra = {}) => ({
                      admitted          : true,
                      generationKey,
                      host,
                      model,
                      runtime           : effectiveRuntime,
                      runtimeObservation: runtime,
                      stateKey,
                      ...extra
                  });

            if (!state || state.generationKey !== generationKey) {
                return admit();
            }
            if (state.runtime.status === 'observed' && runtime.status === 'observed' &&
                JSON.stringify(state.runtime.selectedRows) !== JSON.stringify(runtime.selectedRows)) {
                states.delete(stateKey);
                return admit({runtime});
            }
            if (!state.terminal) {
                return admit({halfOpen: false});
            }
            if (currentTime >= state.nextAttemptAt) {
                // Reserve before returning control to the caller. Some correct terminal paths
                // (runtime-authority / runtime-effect failures) must rethrow without calling either
                // `recordFailure()` or `clear()`. Without this write the elapsed window stays open
                // and every subsequent readiness cycle becomes another "one" half-open probe.
                state.nextAttemptAt = currentTime + state.halfOpenAfterMs;

                return admit({halfOpen: true});
            }

            return {
                admitted: false,
                ...project(state),
                runtimeObservation: runtime
            }
        },

        recordFailure({attempt, error}) {
            const failure            = {message: sanitizeLmsFailureMessage(error), ...extractCliErrorMetadata(error)},
                  failureFingerprint = JSON.stringify(failure),
                  prior              = states.get(attempt.stateKey),
                  continues          = prior?.generationKey === attempt.generationKey &&
                      prior.failureFingerprint === failureFingerprint,
                  failureStreak      = continues ? prior.failureStreak + 1 : 1,
                  terminal           = failureStreak >= maxEquivalentFailures,
                  state              = {
                      host         : attempt.host,
                      model        : attempt.model,
                      generationKey: attempt.generationKey,
                      failureFingerprint,
                      failureStreak,
                      halfOpenAfterMs,
                      nextAttemptAt: terminal ? now() + halfOpenAfterMs : now(),
                      terminal,
                      stopReason   : terminal
                          ? `identical LM Studio load failure budget exhausted (${failureStreak}/${maxEquivalentFailures})`
                          : null,
                      runtime           : attempt.runtime,
                      runtimeObservation: attempt.runtimeObservation,
                      failure
                  };

            states.set(attempt.stateKey, state);
            return project(state)
        },

        clear({host, model}) {
            states.delete(buildStateKey({host, model}));
        },

        snapshot({host, model}) {
            return project(states.get(buildStateKey({host, model})))
        }
    }
}

/**
 * @summary Returns the process-shared LMS load-failure guard for the resolved AiConfig policy.
 *
 * The policy fingerprint makes reactive config changes replace the state holder instead of leaving
 * an old attempt budget alive under new operator values. Tests that inject `loadModel` remain
 * circuit-free unless they explicitly inject a guard; production callers share this one budget.
 *
 * @returns {Object}
 * @private
 */
function getDefaultLmsLoadFailureGuard() {
    const policy = aiConfig.orchestrator.lms.loadFailureCircuit,
          key    = JSON.stringify({
              maxEquivalentFailures: policy.maxEquivalentFailures,
              halfOpenAfterMs      : policy.halfOpenAfterMs
          });

    if (!defaultLmsLoadFailureGuard || defaultLmsLoadFailureGuardPolicyKey !== key) {
        defaultLmsLoadFailureGuard = createLmsLoadFailureGuard({
            maxEquivalentFailures: policy.maxEquivalentFailures,
            halfOpenAfterMs      : policy.halfOpenAfterMs
        });
        defaultLmsLoadFailureGuardPolicyKey = key;
    }

    return defaultLmsLoadFailureGuard
}

/**
 * @summary Sanitizes CLI failure text so replacement diagnostics never emit `lms load` or `lms unload`
 * imperatives addressed to an operator.
 * @param {*} message Raw failure message or Error.
 * @returns {String}
 * @private
 */
function sanitizeLmsReplacementMessage(message) {
    return sanitizeLmsFailureMessage(message, {
        fallback         : 'unknown LM Studio replacement failure',
        redactImperatives: true
    });
}

/**
 * @summary Persists per-role consecutive replacement-failure counts so anti-thrash survives restarts.
 *
 * Missing state files resolve to `0` failures. Each failed replacement increments the role counter;
 * once `count >= maxFailures`, further `unload` / `load` mutations for that role and target shape are
 * suppressed (`heal-exhausted`) until a successful `replaced` resets the counter to `0`.
 *
 * @param {Object} [options]
 * @param {String|null} [options.statePath=null] Optional JSON persistence path; `null` keeps state in memory.
 * @param {Number} [options.maxFailures=3] Consecutive failed-replacement ceiling per role.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @returns {{getEntry: Function, getCount: Function, isExhausted: Function, recordFailure: Function, recordReplaced: Function, snapshot: Function}}
 */
export function createLmsReplacementFailureStore({
    statePath = null,
    maxFailures = 3,
    now = Date.now
} = {}) {
    if (!Neo.isNumber(maxFailures) || maxFailures <= 0) {
        throw new TypeError('createLmsReplacementFailureStore: maxFailures must be a positive number');
    }

    let memoryRoles = {};

    const buildTargetShapeKey = ({model, contextLength, parallel} = {}) => JSON.stringify({
        model        : model || null,
        contextLength: Neo.isNumber(contextLength) ? contextLength : null,
        parallel     : Neo.isNumber(parallel) ? parallel : null
    });

    const readRoles = () => {
        if (!statePath) {
            return memoryRoles;
        }

        try {
            const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));

            return parsed && typeof parsed.roles === 'object' && parsed.roles !== null
                ? {...parsed.roles}
                : {};
        } catch {
            return {};
        }
    };

    const writeRoles = roles => {
        if (!statePath) {
            memoryRoles = {...roles};
            return;
        }

        writeFileAtomicSync(statePath, JSON.stringify({schemaVersion: 1, roles}, null, 2), {mode: 0o644});
    };

    const normalizeEntry = (roleKey, raw) => {
        const count = Number.isInteger(raw?.count) && raw.count > 0 ? raw.count : 0;

        return {
            role          : roleKey,
            count,
            maxFailures,
            exhausted     : count >= maxFailures,
            targetShapeKey: typeof raw?.targetShapeKey === 'string' ? raw.targetShapeKey : null,
            model         : typeof raw?.model === 'string' ? raw.model : null,
            unloadedModel : typeof raw?.unloadedModel === 'string' ? raw.unloadedModel : null,
            lastError     : typeof raw?.lastError === 'string' ? raw.lastError : null,
            updatedAt     : Number.isFinite(raw?.updatedAt) ? raw.updatedAt : null
        };
    };

    return {
        getEntry(roleKey) {
            const roles = readRoles();

            return normalizeEntry(roleKey, roles[roleKey]);
        },

        getCount(roleKey) {
            return this.getEntry(roleKey).count;
        },

        isExhausted(roleKey, targetShape = null) {
            const entry = this.getEntry(roleKey);

            if (entry.count < maxFailures) {
                return false;
            }
            if (targetShape && entry.targetShapeKey && buildTargetShapeKey(targetShape) !== entry.targetShapeKey) {
                return false;
            }

            return true;
        },

        recordFailure(roleKey, {model = null, unloadedModel = null, targetShape = null, error = null} = {}) {
            const roles          = readRoles(),
                  prior          = normalizeEntry(roleKey, roles[roleKey]),
                  nextShapeKey   = targetShape ? buildTargetShapeKey(targetShape) : prior.targetShapeKey,
                  sameGeneration = !prior.targetShapeKey || !nextShapeKey || prior.targetShapeKey === nextShapeKey,
                  nextCount      = (sameGeneration ? prior.count : 0) + 1,
                  nextRaw        = {
                      role          : roleKey,
                      count         : nextCount,
                      targetShapeKey: nextShapeKey,
                      model         : model || prior.model,
                      unloadedModel : unloadedModel || prior.unloadedModel,
                      lastError     : sanitizeLmsReplacementMessage(error),
                      updatedAt     : now()
                  };

            roles[roleKey] = nextRaw;
            writeRoles(roles);

            return normalizeEntry(roleKey, nextRaw);
        },

        recordReplaced(roleKey) {
            const roles = readRoles();

            if (Object.hasOwn(roles, roleKey)) {
                delete roles[roleKey];
                writeRoles(roles);
            }

            return normalizeEntry(roleKey, null);
        },

        snapshot() {
            const roles = readRoles();

            return Object.fromEntries(
                Object.keys(roles).map(roleKey => [roleKey, normalizeEntry(roleKey, roles[roleKey])])
            );
        }
    };
}

/**
 * @summary Resolves the per-role consecutive replacement-failure cap from an explicit override or live AiConfig.
 * @param {Number} [override] Optional positive numeric override.
 * @returns {Number}
 * @private
 */
function resolveMaxReplacementFailures(override) {
    return Neo.isNumber(override) && override > 0
        ? override
        : aiConfig.orchestrator.lms.loadFailureCircuit.maxEquivalentFailures;
}

/**
 * @summary Returns the process-shared persisted replacement-failure store for the resolved AiConfig policy.
 * @returns {Object}
 * @private
 */
function getDefaultLmsReplacementFailureStore(maxFailuresOverride) {
    const statePath   = aiConfig.orchestrator.recoveryActuator.lmsReplacementFailuresPath,
          maxFailures = resolveMaxReplacementFailures(maxFailuresOverride),
          key         = JSON.stringify({statePath, maxFailures});

    if (!defaultLmsReplacementFailureStore || defaultLmsReplacementFailureStoreKey !== key) {
        defaultLmsReplacementFailureStore    = createLmsReplacementFailureStore({statePath, maxFailures});
        defaultLmsReplacementFailureStoreKey = key;
    }

    return defaultLmsReplacementFailureStore;
}

/**
 * @summary Normalizes diagnosed wrong-resident observations to `{configuredModel -> observedModel}` for
 * foreign-resident eviction.
 *
 * Same-identifier shape mismatches (`observedModel === configuredModel`) are assessed directly from
 * `lms ps --json`, so this map retains only diagnosed foreign identifiers proven to answer a configured
 * role's requests.
 *
 * @param {Array<Object>|Object|null} [diagnosedWrongResidents=null]
 * @returns {Map<String, String>}
 * @private
 */
function normalizeDiagnosedForeignByModel(diagnosedWrongResidents = null) {
    const map = new Map();

    if (!diagnosedWrongResidents || typeof diagnosedWrongResidents !== 'object') {
        return map;
    }

    const pairs = Array.isArray(diagnosedWrongResidents)
        ? diagnosedWrongResidents.map(entry => [entry?.configuredModel, entry?.observedModel])
        : Object.entries(diagnosedWrongResidents);

    for (const [configuredModel, observedModel] of pairs) {
        const cleanConfigured = typeof configuredModel === 'string' ? configuredModel.trim() : '',
              cleanObserved   = typeof observedModel === 'string' ? observedModel.trim() : '';

        if (cleanConfigured && cleanObserved && cleanObserved !== cleanConfigured && !map.has(cleanConfigured)) {
            map.set(cleanConfigured, cleanObserved);
        }
    }

    return map;
}

/**
 * @summary Creates a bound LM Studio readiness helper instance sharing one persisted replacement-failure store.
 *
 * Allows callers and unit tests to construct a fresh helper instance over the same `replacementStatePath`
 * (simulating a host-edge restart) and verify that `heal-exhausted` counters survive across instances.
 *
 * @param {Object} [defaults]
 * @param {String|null} [defaults.replacementStatePath] Persisted failure-counter JSON path (defaults to the resolved `AiConfig` leaf; `null` keeps state in memory).
 * @param {Number} [defaults.maxReplacementFailures] Per-role consecutive failure budget.
 * @param {Object} [defaults.replacementFailureStore] Optional pre-constructed store.
 * @returns {{replacementFailureStore: Object, ensureLmsModelsLoaded: Function}}
 */
export function createLmsReadinessHelper({
    replacementStatePath,
    maxReplacementFailures,
    replacementFailureStore,
    ...defaults
} = {}) {
    const maxFailures       = resolveMaxReplacementFailures(maxReplacementFailures),
          resolvedStatePath = replacementStatePath === undefined
              ? aiConfig.orchestrator.recoveryActuator.lmsReplacementFailuresPath
              : replacementStatePath,
          store             = replacementFailureStore || createLmsReplacementFailureStore({
              statePath: resolvedStatePath,
              maxFailures
          });

    return {
        replacementFailureStore: store,
        ensureLmsModelsLoaded  : (options = {}) => ensureLmsModelsLoaded({
            ...defaults,
            replacementFailureStore: store,
            maxReplacementFailures : maxFailures,
            ...options
        })
    };
}

/**
 * @summary Builds the per-model `--context-length` override map for `ensureLmsModelsLoaded`.
 *
 * Composes the resolved chat + embedding model identifiers with their respective
 * role-keyed context-length thresholds into the `{[modelId]: tokens}` shape the
 * helper's `contextLengths` parameter consumes. Callers (Orchestrator boot path)
 * resolve the four inputs from their own config substrate and pass them in —
 * keeps this helper module decoupled from any specific config-shape source.
 *
 * Skips entries when the model id is missing OR the context-length is not a
 * finite number, so partially-configured deployments produce a partial map
 * rather than corrupted entries.
 *
 * @param {Object} options
 * @param {String} [options.chatModel] Chat model identifier (e.g. `aiConfig.openAiCompatible.model`).
 * @param {String} [options.embeddingModel] Embedding model identifier.
 * @param {Number} [options.chatContextLength] Chat-role context window in tokens.
 * @param {Number} [options.embeddingContextLength] Embedding-role context window in tokens.
 * @returns {Object} Map keyed by model id with finite-number context-length values.
 */
export function buildLmsContextLengthsMap({
    chatModel,
    embeddingModel,
    chatContextLength,
    embeddingContextLength
} = {}) {
    return buildRoleMaxMap([
        [chatModel, chatContextLength],
        [embeddingModel, embeddingContextLength]
    ]);
}

/**
 * @summary Builds the LM Studio preload set from configured provider-role selectors.
 *
 * The state-provider config chooses which provider serves each role. The OpenAI-compatible
 * model defaults remain populated even when a role is routed to Gemini or native Ollama, so
 * this helper must never infer activity from non-null model leaves. It only includes roles
 * whose selector explicitly targets the OpenAI-compatible surface that LM Studio serves.
 *
 * Role ownership:
 * - `modelProvider`: session-summary chat role.
 * - `graphProvider`: REM graph-generation chat role.
 * - `embeddingProvider`: vector embedding role.
 *
 * @param {Object} config aiConfig-shaped provider config.
 * @returns {{models: String[], contextLengths: Object, parallels: Object}} Role-aware LMS preload config.
 */
export function buildLmsPreloadConfig(config = aiConfig) {
    const openAiCompatibleConfig = config.openAiCompatible,
          roles                  = selectProviderRoles({
              config,
              matchesProvider       : isOpenAiCompatibleProvider,
              chatModel             : openAiCompatibleConfig.model,
              embeddingModel        : openAiCompatibleConfig.embeddingModel,
              chatContextLength     : config.localModels.chat.contextLimitTokens,
              embeddingContextLength: config.localModels.embedding.contextLimitTokens,
              chatParallel          : config.localModels.chat.parallel,
              embeddingParallel     : config.localModels.embedding.parallel
          });

    // `--parallel` is a per-model request-slot count (each slot = an independent KV cache = a RAM
    // multiplier), distinct from `requireParallelModels` (how many DISTINCT models stay co-resident).
    // Keyed by model id so each selected role carries one additive-load option and shape expectation.
    // When an operator points chat + embedding at one LM Studio id, keep the larger requested slot count.
    return {
        models        : [...new Set(roles.map(role => role.model))],
        contextLengths: buildRoleMaxMap(roles.map(role => [role.model, role.contextLength])),
        parallels     : buildRoleMaxMap(roles.map(role => [role.model, role.parallel]))
    };
}

/**
 * @summary Maps active OpenAI-compatible LM Studio model ids to their owning logical role key.
 *
 * Used by the wrong-resident self-heal (`ensureLmsModelsLoaded`) so per-role replacement failure
 * counters track the role (`'chat'`, `'embedding'`, or `'chat+embedding'` when shared) across
 * model-id reconfigurations and daemon restarts.
 *
 * @param {Object} [config=aiConfig] aiConfig-shaped provider config.
 * @returns {Object} Map of `{[modelId]: 'chat'|'embedding'|'chat+embedding'}`.
 */
export function buildLmsRoleByModelMap(config = aiConfig) {
    const openAiCompatibleConfig = config.openAiCompatible,
          roles                  = selectProviderRoles({
              config,
              matchesProvider: isOpenAiCompatibleProvider,
              chatModel      : openAiCompatibleConfig.model,
              embeddingModel : openAiCompatibleConfig.embeddingModel
          }),
          roleByModel            = {};

    for (const {model, role} of roles) {
        if (!roleByModel[model]) {
            roleByModel[model] = role;
        } else if (roleByModel[model] !== role) {
            roleByModel[model] = 'chat+embedding';
        }
    }

    return roleByModel;
}

/**
 * @summary Builds the native Ollama readiness set from provider-role selectors.
 *
 * Non-null Ollama model leaves are deployment configuration, not proof that the
 * native Ollama provider owns a role. This mirrors {@link buildLmsPreloadConfig}:
 * only explicit provider selectors participate, preserving operator choice when
 * chat, graph, or embedding is routed to another provider family.
 *
 * @param {Object} config aiConfig-shaped provider config.
 * @returns {{provider: String, host: String, keepAlive: *, requireParallelModels: Number, model: String, embeddingModel: String, roles: Object[], models: String[], contextLengths: Object}}
 */
export function buildOllamaReadinessConfig(config = aiConfig) {
    const ollamaConfig           = config.ollama,
          chatModel              = ollamaConfig.model,
          embeddingModel         = ollamaConfig.embeddingModel,
          chatContextLength      = config.localModels.chat.contextLimitTokens,
          embeddingContextLength = config.localModels.embedding.contextLimitTokens,
          roles                  = selectProviderRoles({
              config,
              matchesProvider       : provider => provider === 'ollama',
              chatModel,
              embeddingModel,
              chatContextLength,
              embeddingContextLength
          }),
          dedupedRoles           = roles.filter((role, index, all) =>
              all.findIndex(item => item.role === role.role && item.model === role.model) === index
          );

    return {
        provider             : 'ollama',
        host                 : ollamaConfig.host,
        keepAlive            : ollamaConfig.keep_alive,
        requireParallelModels: ollamaConfig.requireParallelModels,
        model                : chatModel,
        embeddingModel,
        roles                : dedupedRoles,
        models               : [...new Set(dedupedRoles.map(role => role.model))],
        contextLengths       : buildRoleMaxMap(dedupedRoles.map(role => [role.model, role.contextLength]))
    };
}

/**
 * @summary Formats the non-imperative heal receipt when wrong LM Studio residents are replaced.
 * @param {Object[]} replacedModels Completed replacement entries.
 * @returns {String}
 * @private
 */
function formatLmsReplacedSummary(replacedModels = []) {
    return replacedModels.map(item => {
        const shapeParts = [
            ...(Neo.isNumber(item.contextLength) ? [`context ${item.contextLength}`] : []),
            ...(Neo.isNumber(item.parallel) ? [`parallel ${item.parallel}`] : [])
        ];
        const observedSuffix = Neo.isNumber(item.observedContextLength) || Neo.isNumber(item.observedParallel)
            ? ` (was context ${item.observedContextLength ?? 'unknown'}` +
                `${Neo.isNumber(item.observedParallel) ? `, parallel ${item.observedParallel}` : ''})`
            : '';

        return `LM Studio healed role '${item.role}': unloaded '${item.unloadedModel}'${observedSuffix} and loaded '${item.loadedModel}'` +
            `${shapeParts.length ? ` (${shapeParts.join(', ')})` : ''}`;
    }).join('; ');
}

/**
 * @summary Formats the non-imperative exhaustion receipt when per-role replacement reaches its cap.
 * @param {Object[]} exhaustedEntries Exhausted per-role failure entries.
 * @returns {String}
 * @private
 */
function formatLmsHealExhaustedSummary(exhaustedEntries = []) {
    return exhaustedEntries.map(entry =>
        `LM Studio resident heal exhausted for role '${entry.role}'` +
        `${entry.model ? ` ('${entry.model}')` : ''} after ${entry.count}/${entry.maxFailures} failed replacement(s); ` +
        `further unloads suppressed until a replacement succeeds` +
        `${entry.lastError ? `. Last failure: ${entry.lastError}` : ''}`
    ).join('; ');
}

/**
 * @summary Formats the non-imperative degraded receipt when a replacement attempt fails below the cap.
 * @param {Object[]} failedEntries Failed per-role replacement entries.
 * @returns {String}
 * @private
 */
function formatLmsReplacementFailedSummary(failedEntries = []) {
    return failedEntries.map(entry =>
        `LM Studio resident replacement failed for role '${entry.role}'` +
        `${entry.model ? ` ('${entry.model}')` : ''} (attempt ${entry.count}/${entry.maxFailures})` +
        `${entry.lastError ? `: ${entry.lastError}` : ''}`
    ).join('; ');
}

/**
 * @summary Ensures LM Studio has all configured OpenAI-compatible models loaded, self-healing wrong residents.
 *
 * The orchestrator-owned `lms server start` task gets the server process running;
 * this helper adds the model-residency half by probing `/v1/models` and `lms ps --json`,
 * replacing any pinned role resident at the wrong shape (or a diagnosed foreign resident answering a
 * missing role's requests)
 * via `unloadLmsModel` + `loadLmsModel`, additively loading missing roles, and re-probing until the
 * endpoint enumerates the configured shape.
 *
 * Every call runs behind one process-wide FIFO so the supervisor readiness hook and recovery
 * actuator cannot overlap mutations. Unreadable metadata (`metadata-unknown`) refuses all mutation;
 * routine passes over already-sufficient residents touch nothing (the suffixed-resident control arm). Per-role
 * replacement failures increment a persisted counter; after `maxReplacementFailures` consecutive
 * failures for a role, the helper returns `status: 'heal-exhausted'` (`observationStatus: 'heal-exhausted'`)
 * with the heal receipt on `operatorDiagnostic.summary` and issues no further unloads for that role
 * until a `replaced` resets the counter.
 *
 * @param {Object} options
 * @param {String} options.host OpenAI-compatible host.
 * @param {String[]} options.models Required resident model ids.
 * @param {Number} options.attempts Probe attempts after load.
 * @param {Number} options.delayMs Delay between probes.
 * @param {Number} options.timeoutMs HTTP probe timeout.
 * @param {Object} [options.contextLengths] Per-model context-length map keyed by model id.
 * @param {Object} [options.parallels] Per-model `--parallel` map keyed by model id.
 * @param {Object} [options.roleByModel] Logical role key map (`{[modelId]: 'chat'|'embedding'}`).
 * @param {Array<Object>|Object|null} [options.diagnosedWrongResidents=null] Diagnosed `{configuredModel, observedModel}` entries licensing foreign-resident eviction.
 * @param {Boolean} [options.allowPartial=false] Return degraded readiness instead of throwing when one model cannot be loaded.
 * @param {Function} [options.fetchModelIds] Injectable model-list probe.
 * @param {Function} [options.fetchLoadedModels] Injectable loaded-model metadata probe.
 * @param {Function} [options.execFileFn] Injectable CLI child-process seam for both `unloadLmsModel` and `loadLmsModel`.
 * @param {Function} [options.loadModel] Injectable model-load function.
 * @param {Function} [options.unloadModel] Injectable model-unload function.
 * @param {Object|null} [options.loadFailureGuard] Stateful LMS load-failure admission guard.
 * @param {Object|null} [options.replacementFailureStore] Persisted per-role replacement-failure store.
 * @param {String|null} [options.replacementStatePath] Optional JSON file path for persisted replacement failures (`null` keeps state in memory).
 * @param {Number} [options.maxReplacementFailures] Consecutive per-role replacement failure cap before `heal-exhausted`.
 * @param {Boolean} [options.allowExhaustedRetry=false] Admit one replacement attempt on an exhausted role to reset on `replaced`.
 * @param {Function} [options.embeddingServingProbe] Optional bounded embedding-serving canary seam.
 * @param {String} [options.modelDiscoveryFreshness='force'] Routine callers may use `routine`; post-mutation probes force-refresh.
 * @param {Number} [options.modelDiscoveryCacheTtlMs] Required when `modelDiscoveryFreshness` is `routine`.
 * @param {Object} [options.log=logger] Logger seam.
 * @param {Function|null} [options.isAuthorityHeld] Optional live recovery-authority oracle.
 * @param {Function|null} [options.isEffectStillAdmitted] Optional demand oracle checked immediately
 *     before each unload or load.
 * @probeDisposition intervention (abort-in-flight, occupy-slot, warm-or-evict, advance-state)
 * @returns {Promise<Object>}
 */
export function ensureLmsModelsLoaded(options = {}) {
    return enqueueLmsResidencyMutation(() => ensureLmsModelsLoadedOnce(options));
}

/**
 * @summary Executes one LMS residency repair after the process-wide mutation queue admits it.
 * @param {Object} options Validated by the repair body.
 * @returns {Promise<Object>}
 */
async function ensureLmsModelsLoadedOnce({
    host,
    models,
    attempts,
    delayMs,
    timeoutMs,
    contextLengths = {},
    parallels      = {},
    roleByModel    = {},
    diagnosedWrongResidents = null,
    allowPartial   = false,
    fetchModelIds     = opts => fetchOpenAiCompatibleModelIds(opts),
    fetchLoadedModels = opts => fetchLmsLoadedModels(opts),
    execFileFn        = null,
    loadModel         = null,
    unloadModel       = null,
    loadFailureGuard,
    replacementFailureStore,
    replacementStatePath,
    maxReplacementFailures,
    allowExhaustedRetry = false,
    embeddingServingProbe,
    modelDiscoveryFreshness = PROVIDER_DISCOVERY_FORCE,
    modelDiscoveryCacheTtlMs,
    log               = logger,
    isAuthorityHeld   = null,
    isEffectStillAdmitted = null
} = {}) {
    assertRequired(Array.isArray(models) && models.length > 0, 'ensureLmsModelsLoaded: models must contain at least one configured model');
    assertRetryTiming('ensureLmsModelsLoaded', {attempts, delayMs, timeoutMs});

    const requiredModels = [...new Set(models.filter(Boolean))];
    assertRequired(requiredModels.length > 0, 'ensureLmsModelsLoaded: models must contain at least one configured model');

    const mutationTimeoutMs = Math.max(
              timeoutMs,
              attempts * timeoutMs + Math.max(0, attempts - 1) * delayMs
          ),
          effectiveExecFileFn             = execFileFn || execFile,
          effectiveLoadFailureGuard       = loadFailureGuard === undefined
              ? (loadModel || execFileFn) ? null : getDefaultLmsLoadFailureGuard()
              : loadFailureGuard,
          effectiveMaxReplacementFailures = resolveMaxReplacementFailures(maxReplacementFailures),
          effectiveReplacementStore       = replacementFailureStore || (
              replacementStatePath !== undefined
                  ? createLmsReplacementFailureStore({statePath: replacementStatePath, maxFailures: effectiveMaxReplacementFailures})
                  : getDefaultLmsReplacementFailureStore(effectiveMaxReplacementFailures)
          ),
          diagnosedForeignByModel         = normalizeDiagnosedForeignByModel(diagnosedWrongResidents),
          resolveRoleKey                  = model => (typeof roleByModel?.[model] === 'string' && roleByModel[model]) || model,
          cliOptions                      = options => ({...options, execFileFn: effectiveExecFileFn, timeoutMs: mutationTimeoutMs}),
          invokeLoadModel                 = loadModel || ((model, options) => loadLmsModel(model, cliOptions(options))),
          invokeUnloadModel               = unloadModel || (
              (loadModel && !execFileFn)
                  ? async () => ({stdout: '', stderr: ''})
                  : (identifier, options) => unloadLmsModel(identifier, cliOptions(options))
          );
    const assertMutationAdmitted = refusedModel => {
        assertRuntimeAuthorityHeld(isAuthorityHeld, 'Authority moved before an LM Studio residency mutation; refusing.');
        assertRuntimeEffectAdmitted({
            isEffectStillAdmitted,
            message              : 'Provider demand changed before an LM Studio residency mutation; refusing.',
            provider             : 'openAiCompatible',
            priorProviderEffect  : loadedModels.length > 0 || unloadedModels.length > 0,
            priorAttemptUncertain: loadedModels.length === 0 && unloadedModels.length === 0 && failedModels.length > 0,
            refusedModel,
            buildResidencyFields : () => ({
                attemptedModels: [...attemptedModels],
                loadedModels   : [...loadedModels],
                unloadedModels : [...unloadedModels],
                failedModels   : [...failedModels]
            })
        });
    };
    const buildLoadOptions = model => {
        const contextLength = contextLengths?.[model],
              parallel      = parallels?.[model],
              loadOptions   = {identifier: model};

        if (Neo.isNumber(contextLength)) loadOptions.contextLength = contextLength;
        if (Neo.isNumber(parallel)) loadOptions.parallel = parallel;

        return {contextLength, parallel, loadOptions};
    };
    const loadedShape = rows => ({
        lmsLoadedModels: rows,
        loadedContexts : Object.fromEntries(rows.map(item => [item.id, item.contextLength])),
        loadedParallels: Object.fromEntries(rows.map(item => [item.id, item.parallel]))
    });
    const assessResidency = rows => {
        const observations = requiredModels.map(model => classifyLmsLoadedModelObservation({
            loadedModels: rows,
            model,
            contextLengths,
            parallels
        }));

        for (const observation of observations) {
            if (observation.status === 'sufficient') {
                effectiveLoadFailureGuard?.clear?.({host, model: observation.model});
            }
        }

        return {
            unknown     : observations.filter(item => item.status === 'unknown'),
            missing     : observations.filter(item => item.status === 'missing').map(item => item.model),
            insufficient: observations
                .filter(item => item.status === 'mismatch')
                .map(({model, contextLength, requiredContextLength, parallel, requiredParallel}) => ({
                    model, contextLength, requiredContextLength, parallel, requiredParallel
                }))
        };
    };
    const probeCatalog = (phase, freshness = modelDiscoveryFreshness) => retryProbe({
        attempts,
        delayMs,
        failurePrefix: `LM Studio model readiness failed during ${phase}`,
        run          : () => fetchModelIds({
            host,
            timeoutMs,
            ...buildDiscoveryFreshnessOptions(freshness, modelDiscoveryCacheTtlMs)
        })
    });

    let   availableModels    = (await probeCatalog('initial /v1/models probe')).value;
    let   activeLoadedModels = [];
    const attemptedModels    = [],
          loadedModels        = [],
          unloadedModels      = [],
          adoptedModels       = [],
          failedModels        = [],
          blockedModels       = [],
          loadFailureCircuits = [];
    const buildResult = ({
        ready,
        status,
        observationStatus,
        rows = activeLoadedModels,
        missingModels = [],
        unknownLoadedModels = [],
        insufficientLoadedModels = [],
        replacedModels = [],
        exhaustedRoles = [],
        failedReplacements = [],
        observedLoadError,
        attempt = 1,
        elapsedMs
    }) => {
        const activeLoadFailureCircuits = loadFailureCircuits
                  .map(item => effectiveLoadFailureGuard?.snapshot?.({host, model: item.model}) ?? item)
                  .filter(Boolean),
              terminalCircuit       = activeLoadFailureCircuits.find(item => item.terminal),
              circuitSummary        = terminalCircuit
                  ? `LM Studio load circuit open for '${terminalCircuit.model}' after ` +
                      `${terminalCircuit.failureStreak} identical failures; selected runtimes=` +
                      `${terminalCircuit.runtime.selectedRows.join(', ') || 'unknown'}; ` +
                      `resume via ${terminalCircuit.resumeVia}. Last failure: ${sanitizeLmsReplacementMessage(terminalCircuit.failure.message)}`
                  : '',
              exhaustedSummary      = exhaustedRoles.length ? formatLmsHealExhaustedSummary(exhaustedRoles) : '',
              replacedSummary       = replacedModels.length ? formatLmsReplacedSummary(replacedModels) : '',
              failedReplaceSummary  = !exhaustedSummary && failedReplacements.length
                  ? formatLmsReplacementFailedSummary(failedReplacements)
                  : '',
              diagnosticCode        = exhaustedSummary
                  ? 'LMS_HEAL_EXHAUSTED'
                  : terminalCircuit
                      ? 'LMS_LOAD_FAILURE_CIRCUIT_OPEN'
                      : failedReplaceSummary
                          ? 'LMS_REPLACEMENT_FAILED'
                          : replacedSummary
                              ? 'LMS_RESIDENT_REPLACED'
                              : null,
              diagnosticSummary     = [circuitSummary, exhaustedSummary, failedReplaceSummary, replacedSummary]
                  .filter(Boolean)
                  .join(' · ')
                  .slice(0, 1600),
              operatorDiagnostic    = diagnosticCode && diagnosticSummary
                  ? {code: diagnosticCode, summary: diagnosticSummary}
                  : null,
              effectiveObsStatus    = terminalCircuit
                  ? 'load-blocked'
                  : (observationStatus || status || undefined),
              replacementSnapshot   = effectiveReplacementStore.snapshot();

        return {
            ready,
            degraded: !ready,
            ...(status ? {status} : {}),
            ...(effectiveObsStatus ? {observationStatus: effectiveObsStatus} : {}),
            loadedModels,
            adoptedModels,
            attemptedModels,
            failedModels,
            ...(replacedModels.length ? {replacedModels} : {}),
            ...(Object.keys(replacementSnapshot).length ? {replacementFailures: replacementSnapshot} : {}),
            ...(blockedModels.length ? {blockedModels} : {}),
            ...(activeLoadFailureCircuits.length ? {loadFailureCircuits: activeLoadFailureCircuits} : {}),
            ...(operatorDiagnostic ? {operatorDiagnostic} : {}),
            cleanupFailedModels: [],
            unloadedModels,
            missingModels,
            unknownLoadedModels,
            insufficientLoadedModels,
            ...(observedLoadError ? {observedLoadError} : {}),
            requiredModels,
            availableModels,
            ...loadedShape(rows),
            attempts: attempt,
            ...(elapsedMs === undefined ? {} : {elapsedMs})
        };
    };
    const failObservation = ({status, warning, ...rest}) => {
        const cleanWarning = sanitizeLmsReplacementMessage(warning);

        log.warn?.(`[ProviderReadinessHelper] ${cleanWarning}`);
        if (!allowPartial && status !== 'heal-exhausted') {
            throw new Error(cleanWarning);
        }

        return buildResult({
            ready            : false,
            ...(status === 'heal-exhausted' || status === 'replacement-failed' ? {status} : {}),
            observationStatus: status,
            ...rest
        });
    };
    const completeReadyResult = async result => {
        if (result.ready !== true || typeof embeddingServingProbe !== 'function') {
            return result;
        }

        let embeddingServing;

        try {
            embeddingServing = await embeddingServingProbe({
                host,
                timeoutMs,
                requiredModels,
                availableModels     : result.availableModels,
                lmsLoadedModels     : result.lmsLoadedModels,
                loadedContexts      : result.loadedContexts,
                loadedParallels     : result.loadedParallels,
                loadedParallelsKnown: Object.fromEntries(result.lmsLoadedModels.map(item => [item.id, Neo.isNumber(item.parallel)]))
            });
        } catch (error) {
            embeddingServing = {
                ready   : false,
                degraded: true,
                error   : {message: error?.message || String(error)},
                warning : `[provider/openAiCompatible] embedding-serving canary failed: ${error?.message || error}`
            };
        }

        if (embeddingServing?.ready === true) {
            return {...result, embeddingServing};
        }
        if (embeddingServing?.warning) {
            log.warn?.(`[ProviderReadinessHelper] ${embeddingServing.warning}`);
        }

        return {...result, ready: false, degraded: true, embeddingServing};
    };
    const fetchResidency = async options => {
        try {
            return await fetchLoadedModels(options);
        } catch (error) {
            return failObservation({
                status           : 'metadata-unknown',
                warning          : `LM Studio loaded-model readiness failed: ${error.message}`,
                observedLoadError: error.message
            });
        }
    };
    const forceResidencyOptions    = {timeoutMs, freshness: PROVIDER_DISCOVERY_FORCE, unshared: true};
    const observeVerifiedResidency = async (options, context = 'loaded-model observation') => {
        const rows = await fetchResidency(options);

        if (!Array.isArray(rows)) {
            return {refusal: rows};
        }

        activeLoadedModels = rows;
        const nextAssessment = assessResidency(rows);

        if (nextAssessment.unknown.length) {
            return {
                refusal: failObservation({
                    status             : 'metadata-unknown',
                    warning            : `LM Studio ${context} failed: ${nextAssessment.unknown.map(item => `${item.model} (${item.reason})`).join('; ')}`,
                    rows,
                    unknownLoadedModels: nextAssessment.unknown
                })
            };
        }

        return {rows, assessment: nextAssessment};
    };

    const initialObservation = await observeVerifiedResidency({
        timeoutMs,
        ...buildDiscoveryFreshnessOptions(modelDiscoveryFreshness, modelDiscoveryCacheTtlMs)
    });
    if (initialObservation.refusal) {
        return initialObservation.refusal;
    }

    let assessment = initialObservation.assessment;

    if (assessment.missing.length || (assessment.insufficient.length && modelDiscoveryFreshness !== PROVIDER_DISCOVERY_FORCE)) {
        const fresh = await observeVerifiedResidency(forceResidencyOptions, 'force-fresh loaded-model preflight');

        if (fresh.refusal) {
            return fresh.refusal;
        }
        assessment = fresh.assessment;
    }

    // Build bounded per-role replacement plan (at most one replacement per role per pass):
    // 1. Pinned identifier resident at the wrong contextLength or parallel shape.
    // 2. Diagnosed foreign resident proven to answer a missing role's requests.
    const replacementPlans    = [],
          seenRoles           = new Set(),
          replacedMissing     = new Set(),
          scheduleReplacement = (role, plan) => {
              if (seenRoles.has(role)) return false;

              seenRoles.add(role);
              replacementPlans.push({role, ...plan});
              return true;
          };

    for (const mismatch of assessment.insufficient) {
        scheduleReplacement(resolveRoleKey(mismatch.model), {
            unloadId             : mismatch.model,
            loadModelId          : mismatch.model,
            observedContextLength: mismatch.contextLength,
            observedParallel     : mismatch.parallel
        });
    }

    if (assessment.missing.length > 0 && diagnosedForeignByModel.size > 0) {
        const scheduledForeignIds = new Set();

        for (const missingModel of assessment.missing) {
            const role               = resolveRoleKey(missingModel),
                  diagnosedForeignId = !seenRoles.has(role) && diagnosedForeignByModel.get(missingModel);
            if (!diagnosedForeignId || scheduledForeignIds.has(diagnosedForeignId)) continue;

            const foreignRow = activeLoadedModels.find(row =>
                row?.id === diagnosedForeignId &&
                !requiredModels.includes(row.id) &&
                !requiredModels.some(required => row.id.startsWith(`${required}:`))
            );
            if (!foreignRow) continue;

            scheduledForeignIds.add(foreignRow.id);
            replacedMissing.add(missingModel);
            scheduleReplacement(role, {
                unloadId             : foreignRow.id,
                loadModelId          : missingModel,
                observedContextLength: foreignRow.contextLength,
                observedParallel     : foreignRow.parallel,
                foreignResident      : true
            });
        }
    }

    const additiveMissing          = assessment.missing.filter(model => !replacedMissing.has(model)),
          dispatchedReplacements   = [],
          failedReplacements       = [],
          exhaustedRoles           = [],
          recordReplacementFailure = ({
              plan,
              contextLength = plan.contextLength,
              parallel = plan.parallel,
              targetShape = plan.targetShape,
              error
          }) => {
              const entry = effectiveReplacementStore.recordFailure(plan.role, {
                  model        : plan.loadModelId,
                  unloadedModel: plan.unloadId,
                  targetShape,
                  error
              });

              failedModels.push({
                  role         : plan.role,
                  model        : plan.loadModelId,
                  unloadedModel: plan.unloadId,
                  contextLength,
                  parallel,
                  error        : entry.lastError,
                  ...extractCliErrorMetadata(error)
              });
              failedReplacements.push(entry);
              if (entry.exhausted) {
                  exhaustedRoles.push(entry);
              }

              const failureLine = entry.exhausted
                  ? formatLmsHealExhaustedSummary([entry])
                  : formatLmsReplacementFailedSummary([entry]);

              log.warn?.(`[ProviderReadinessHelper] ${failureLine}`);
              return {entry, failureLine};
          };

    for (const plan of replacementPlans) {
        const {contextLength, parallel, loadOptions} = buildLoadOptions(plan.loadModelId),
              targetShape                            = {model: plan.loadModelId, contextLength, parallel};

        if (!allowExhaustedRetry && effectiveReplacementStore.isExhausted(plan.role, targetShape)) {
            const entry = effectiveReplacementStore.getEntry(plan.role);

            exhaustedRoles.push(entry);
            log.warn?.(`[ProviderReadinessHelper] ${formatLmsHealExhaustedSummary([entry])}`);
            continue;
        }

        try {
            assertMutationAdmitted(plan.loadModelId);
            attemptedModels.push(plan.loadModelId);
            await invokeUnloadModel(plan.unloadId);
            unloadedModels.push(plan.unloadId);

            assertMutationAdmitted(plan.loadModelId);
            await invokeLoadModel(plan.loadModelId, loadOptions);
            loadedModels.push(plan.loadModelId);
            dispatchedReplacements.push({...plan, contextLength, parallel, targetShape});
        } catch (error) {
            if (isRuntimeAdmissionError(error)) {
                throw error;
            }

            const {entry, failureLine} = recordReplacementFailure({plan, contextLength, parallel, targetShape, error});

            if (!allowPartial && !entry.exhausted) {
                throw new Error(failureLine, {cause: error});
            }
        }
    }

    for (const model of additiveMissing) {
        const immediate = await observeVerifiedResidency(
            forceResidencyOptions,
            `immediate loaded-model witness for '${model}'`
        );

        if (immediate.refusal) {
            return immediate.refusal;
        }
        if (!immediate.assessment.missing.includes(model)) {
            continue;
        }

        const {contextLength, parallel, loadOptions} = buildLoadOptions(model),
              loadAttempt                            = typeof effectiveLoadFailureGuard?.beforeAttempt === 'function'
                  ? await effectiveLoadFailureGuard.beforeAttempt({
                      host,
                      model,
                      contextLength,
                      parallel,
                      identifier: model,
                      timeoutMs
                  })
                  : {admitted: true};

        if (loadAttempt.admitted === false) {
            const blocked = {
                model,
                contextLength,
                parallel,
                error             : `LM Studio load suppressed: ${loadAttempt.stopReason || loadAttempt.status}`,
                code              : 'LMS_LOAD_RETRY_BLOCKED',
                loadFailureCircuit: loadAttempt
            };

            blockedModels.push(blocked);
            failedModels.push(blocked);
            loadFailureCircuits.push(loadAttempt);
            log.warn?.(`[ProviderReadinessHelper] LM Studio model '${model}' preload suppressed by its load-failure circuit.`);
            continue;
        }

        try {
            assertMutationAdmitted(model);
            attemptedModels.push(model);
            await invokeLoadModel(model, loadOptions);
            loadedModels.push(model);
            effectiveLoadFailureGuard?.clear?.({host, model});
        } catch (error) {
            if (isRuntimeAdmissionError(error)) {
                throw error;
            }

            if (isLmsIdentifierCollision(error)) {
                const collisionRows = await fetchResidency(forceResidencyOptions);

                if (Array.isArray(collisionRows)) {
                    const observation = classifyLmsLoadedModelObservation({
                        loadedModels: collisionRows,
                        model,
                        contextLengths,
                        parallels
                    });

                    if (observation.status === 'sufficient') {
                        adoptedModels.push({model, contextLength, parallel, observed: observation.observed});
                        log.info?.(`[ProviderReadinessHelper] LM Studio model '${model}' already resident and sufficient; adopted instead of replaced.`);
                        activeLoadedModels = collisionRows;
                        effectiveLoadFailureGuard?.clear?.({host, model});
                        continue;
                    }

                    error.lmsCollisionObservation = observation.status;
                }
            }

            const loadFailureCircuit = typeof effectiveLoadFailureGuard?.recordFailure === 'function'
                      ? effectiveLoadFailureGuard.recordFailure({attempt: loadAttempt, error})
                      : null,
                  failed             = {
                      model,
                      contextLength,
                      parallel,
                      error: sanitizeLmsReplacementMessage(loadFailureCircuit?.failure?.message || error.message),
                      ...extractCliErrorMetadata(error),
                      ...(loadFailureCircuit ? {loadFailureCircuit} : {})
                  };

            failedModels.push(failed);
            if (loadFailureCircuit) {
                loadFailureCircuits.push(loadFailureCircuit);
                error.lmsLoadFailureCircuit = loadFailureCircuit;
            }
            log.warn?.(`[ProviderReadinessHelper] LM Studio model '${model}' preload failed: ${failed.error}`);

            if (!allowPartial) {
                if (loadFailureCircuit) {
                    throw Object.assign(new Error(failed.error, {cause: error}), {
                        code                 : error.code,
                        killed               : error.killed,
                        signal               : error.signal,
                        lmsLoadFailureCircuit: loadFailureCircuit
                    });
                }
                throw error;
            }
        }
    }

    if (exhaustedRoles.length > 0 && !dispatchedReplacements.length && !failedReplacements.length && !additiveMissing.length) {
        return buildResult({
            ready                   : false,
            status                  : 'heal-exhausted',
            missingModels           : assessment.missing,
            insufficientLoadedModels: assessment.insufficient,
            exhaustedRoles
        });
    }

    const startedAt                = Date.now(),
          completedByRole          = new Map(),
          resolveReplacementStatus = (ready, replacedModels) =>
              ready && replacedModels.length > 0
                  ? 'replaced'
                  : exhaustedRoles.length > 0
                      ? 'heal-exhausted'
                      : (failedReplacements.length > 0 || assessment.insufficient.length > 0)
                          ? 'replacement-failed'
                          : undefined;
    let missingModels = [];

    for (let attempt = 1; attempt <= attempts; attempt++) {
        availableModels = (await probeCatalog('post-load /v1/models probe', PROVIDER_DISCOVERY_FORCE)).value;

        const verified = await observeVerifiedResidency(forceResidencyOptions, 'post-load observation');

        if (verified.refusal) {
            return verified.refusal;
        }
        assessment = verified.assessment;

        const catalogMissing = requiredModels.filter(model => !availableModels.includes(model));

        missingModels = [...new Set([...catalogMissing, ...assessment.missing])];

        for (const plan of dispatchedReplacements) {
            const converged = !missingModels.includes(plan.loadModelId) &&
                !assessment.insufficient.some(item => item.model === plan.loadModelId);

            if (converged && !completedByRole.has(plan.role)) {
                effectiveReplacementStore.recordReplaced(plan.role);
                completedByRole.set(plan.role, {
                    role                 : plan.role,
                    unloadedModel        : plan.unloadId,
                    loadedModel          : plan.loadModelId,
                    contextLength        : plan.contextLength,
                    parallel             : plan.parallel,
                    observedContextLength: plan.observedContextLength,
                    observedParallel     : plan.observedParallel
                });
            }
        }

        if (missingModels.length === 0 && assessment.insufficient.length === 0) {
            const ready          = failedModels.length === 0 && exhaustedRoles.length === 0,
                  replacedModels = [...completedByRole.values()],
                  resultStatus   = resolveReplacementStatus(ready, replacedModels);

            return completeReadyResult(buildResult({
                ready,
                status   : resultStatus,
                replacedModels,
                exhaustedRoles,
                failedReplacements,
                attempt,
                elapsedMs: Date.now() - startedAt
            }));
        }
        if (attempt < attempts) {
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }

    for (const plan of dispatchedReplacements) {
        if (completedByRole.has(plan.role)) continue;

        const stillMismatch = assessment.insufficient.find(item => item.model === plan.loadModelId),
              reason        = stillMismatch
                  ? `post-load resident '${plan.loadModelId}' still at context ${stillMismatch.contextLength ?? 'unknown'}` +
                      `${Neo.isNumber(stillMismatch.requiredParallel) ? `, parallel ${stillMismatch.parallel ?? 'unknown'}` : ''}; ` +
                      `expected context ${stillMismatch.requiredContextLength ?? 'any'}` +
                      `${Neo.isNumber(stillMismatch.requiredParallel) ? `, parallel ${stillMismatch.requiredParallel}` : ''}`
                  : `post-load model '${plan.loadModelId}' missing from residency verification`;

        recordReplacementFailure({plan, error: reason});
    }

    const replacedModels = [...completedByRole.values()],
          degradedStatus = resolveReplacementStatus(false, replacedModels);

    if (allowPartial || degradedStatus === 'heal-exhausted') {
        return buildResult({
            ready                   : false,
            status                  : degradedStatus,
            missingModels,
            insufficientLoadedModels: assessment.insufficient,
            replacedModels,
            exhaustedRoles,
            failedReplacements,
            attempt                 : attempts,
            elapsedMs               : Date.now() - startedAt
        });
    }

    throw new Error(
        degradedStatus === 'replacement-failed'
            ? formatLmsReplacementFailedSummary(failedReplacements)
            : `LM Studio model readiness failed: missing ${missingModels.join(', ')} from ${host}/v1/models after ` +
                `${attempts} attempt(s). Verify the configured model files exist and raise the LM Studio loaded-model cap so chat and embedding models can stay resident together.`
    );
}

/**
 * @summary Ensures native Ollama has all configured role models resident.
 * @probeDisposition intervention (abort-in-flight, occupy-slot, warm-or-evict, advance-state)
 *
 * Ollama has no `lms load` equivalent and must be warmed through its native API.
 * This helper probes `/api/ps`, warms missing or under-context role/model pairs through
 * `/api/chat` or `/api/embed`, and then verifies that the required chat and
 * embedding models are resident together at the configured context. Partial failure returns a degraded
 * readiness envelope when `allowPartial` is true so callers can fail readiness
 * with operator-actionable diagnostics instead of emitting warning-only drift.
 *
 * @param {Object} options
 * @param {String} options.host Ollama host.
 * @param {Object[]} options.roles Role entries from {@link buildOllamaReadinessConfig}.
 * @param {Number} options.requireParallelModels Minimum resident-model count.
 * @param {Number} options.attempts Probe attempts after warm-up.
 * @param {Number} options.delayMs Delay between probes.
 * @param {Number} options.timeoutMs HTTP probe timeout.
 * @param {String|Number} [options.keepAlive] Ollama keep_alive value.
 * @param {Boolean} [options.allowPartial=false] Return degraded readiness instead of throwing when one role cannot be warmed.
 * @param {Function} [options.fetchModelIds] Injectable `/api/ps` probe. May return model ids or `{id, contextLength}` entries.
 * @param {Function} [options.warmModel] Injectable warm-up function.
 * @param {Object|null} [options.providerActivityRecorder] Best-effort native warm lifecycle sink.
 * @param {Function|null} [options.isEffectStillAdmitted=null] Live provider-demand admission oracle.
 * @param {Object} [options.log=logger] Logger seam.
 * @returns {Promise<Object>}
 */
export async function ensureOllamaModelsReady({
    host,
    roles,
    requireParallelModels,
    attempts,
    delayMs,
    timeoutMs,
    keepAlive,
    allowPartial = false,
    fetchModelIds = opts => fetchOllamaRunningModels(opts),
    warmModel     = (role, options) => warmOllamaRoleModel({...role, ...options}),
    providerActivityRecorder = null,
    log           = logger,
    isAuthorityHeld = null,
    isEffectStillAdmitted = null
} = {}) {
    assertRequired(Array.isArray(roles) && roles.length > 0, 'ensureOllamaModelsReady: roles must contain at least one configured Ollama role');
    assertRequired(Neo.isNumber(requireParallelModels), 'ensureOllamaModelsReady: requireParallelModels is required');
    assertRetryTiming('ensureOllamaModelsReady', {attempts, delayMs, timeoutMs});

    const requiredModels = [...new Set(roles.map(role => role.model).filter(Boolean))];
    assertRequired(requiredModels.length > 0, 'ensureOllamaModelsReady: roles must contain at least one configured model');

    const toIds = available => available.map(item => item.id);
    // ONE predicate behind every derived verdict — required-available, extra, missing, and context.
    // A model-identity rule applied at only some of them produces a payload that contradicts itself:
    // a resident `x:latest` reported as EXTRA while `x` is reported as MISSING, in the same result.
    const summarizeResidency = available => summarizeModelResidency({
        requiredModels,
        availableModelIds: toIds(available),
        provider         : 'ollama',
        requireParallelModels
    });
    const contextRequirements = new Map(Object.entries(
        buildRoleMaxMap(roles.map(role => [role.model, role.contextLength]))
    ));
    const toRoleEnvelope = role => ({
        model       : role.model,
        role        : role.role,
        providerRole: role.providerRole,
        ...(Neo.isNumber(role.contextLength) ? {contextLength: role.contextLength} : {})
    });
    // Resolved by requirement, not by exact key: a context requirement keyed on the configured
    // `qwen3-embedding` would MISS an observed `qwen3-embedding:latest`, and a requirement that is
    // not found is a requirement not enforced — the low-context alias would pass the check that
    // exists to reject it. A missed lookup here fails OPEN, which is the dangerous direction.
    const getInsufficientContext = available => available
        .map(item => ({item, required: resolveRequiredModelId(item.id, contextRequirements.keys(), 'ollama')}))
        .filter(({item, required}) => required !== null &&
            (!Neo.isNumber(item.contextLength) || item.contextLength < contextRequirements.get(required)))
        .map(({item, required}) => ({
            model                : required,
            ...(item.id !== required ? {observedModel: item.id} : {}),
            contextLength        : item.contextLength,
            requiredContextLength: contextRequirements.get(required)
        }));
    const formatPendingWarning = items =>
        `[provider/ollama] model warm still in flight: ${items.map(item => `${item.role}:${item.model}`).join(', ')}; provider work remains coalesced and will be re-observed on the next readiness cycle.`;
    const formatContextWarning = items => items.length
        ? `[provider/ollama] loaded context too small: ${items.map(item => `${item.observedModel || item.model} observed=${item.contextLength ?? 'unknown'} required>=${item.requiredContextLength}`).join(', ')}; warm with options.num_ctx matching localModels context caps.`
        : null;
    const getActivePendingModels = (missing, insufficient) => {
        const contextIds = new Set(insufficient.map(item => item.model));

        return pendingModels.filter(item => missing.includes(item.model) || contextIds.has(item.model));
    };
    const buildDegradedWarning = ({available, residency, contextItems, pending}) =>
        pending.length
            ? formatPendingWarning(pending)
            : (formatContextWarning(contextItems) || createParallelModelCapacityWarning({
                provider       : 'ollama',
                model          : roles.find(role => role.role === 'chat')?.model,
                embeddingModel : roles.find(role => role.role === 'embedding')?.model,
                requiredModels,
                availableModels: toIds(available),
                ...residency,
                requireParallelModels: residency.requiredResidentModels
            }));
    const probeModels = phase => retryProbe({
        attempts,
        delayMs,
        failurePrefix: `Ollama model readiness failed during ${phase}`,
        run          : async () => normalizeOllamaModelRows(await fetchModelIds({host, timeoutMs}), {preferId: true})
    });

    const startedAt          = Date.now(),
          warmedModels       = [],
          failedModels       = [],
          pendingModels      = [],
          attemptedModels    = [],
          evalSamples        = [],
          getEvalAttribution = () => evalSamples.length ? buildOllamaEvalAttribution(evalSamples) : null;

    const buildOllamaResult = ({
        ready                     = false,
        available                 = [],
        residency                 = summarizeResidency(available),
        insufficientContextModels = [],
        pending                   = pendingModels,
        warning                   = null,
        attempt                   = attempts,
        error,
        includeObservedDetails    = true
    }) => ({
        ready,
        degraded     : !ready,
        provider     : 'ollama',
        host,
        warmedModels,
        attemptedModels,
        failedModels,
        pendingModels: pending,
        ...residency,
        insufficientContextModels,
        requiredModels,
        availableModels: toIds(available),
        ...(includeObservedDetails ? {loadedContexts: Object.fromEntries(available.map(item => [item.id, item.contextLength]))} : {}),
        requireParallelModels,
        ...(error ? {error} : {}),
        warning,
        ...(includeObservedDetails ? {ollamaEvalAttribution: getEvalAttribution()} : {}),
        attempts : attempt,
        elapsedMs: Date.now() - startedAt
    });

    let availableModels, initialProbeAttempt;

    try {
        ({value: availableModels, attempt: initialProbeAttempt} = await probeModels('initial /api/ps probe'));
    } catch (error) {
        if (!allowPartial) {
            throw error;
        }

        return buildOllamaResult({
            error                 : {message: error.message},
            warning               : `[provider/ollama] model residency probe failed: ${error.message}`,
            includeObservedDetails: false
        });
    }

    const initialResidency           = summarizeResidency(availableModels),
          initialMissing             = initialResidency.missingModels,
          initialInsufficientContext = getInsufficientContext(availableModels),
          initialContextModelIds     = new Set(initialInsufficientContext.map(item => item.model)),
          rolesToWarm                = roles.filter(role => initialMissing.includes(role.model) || initialContextModelIds.has(role.model));

    for (const role of rolesToWarm) {
        const roleEnvelope = toRoleEnvelope(role);
        const announceWarm = () => {
            attemptedModels.push(roleEnvelope);

            const contextSuffix = Neo.isNumber(role.contextLength) ? ` with num_ctx ${role.contextLength}` : '';
            log.info?.(`[ProviderReadinessHelper] Warming native Ollama ${role.role} model '${role.model}'${contextSuffix} via ${role.role === 'embedding' ? '/api/embed' : '/api/chat'}.`);
        };

        // Preserve the existing caller contract byte-for-byte when there is no live-demand oracle:
        // attempted accounting and logger failures remain outside the provider-result catch.
        if (typeof isEffectStillAdmitted !== 'function') {
            announceWarm();
        }

        try {
            const warmOptions = {
                host,
                keepAlive,
                timeoutMs,
                ...(providerActivityRecorder ? {providerActivityRecorder} : {}),
                ...(Neo.isNumber(role.contextLength) ? {contextLength: role.contextLength} : {})
            };

            // Asserted immediately before EACH warm, not once on entry: every iteration sits behind
            // a fresh await, so an entry check is stale here. Null oracle is not a refusal (startup
            // and readiness callers hold no lease and are unaffected).
            assertRuntimeAuthorityHeld(isAuthorityHeld, 'Authority moved before an Ollama model warm; refusing.');
            assertRuntimeEffectAdmitted({
                isEffectStillAdmitted,
                message              : 'Provider demand changed before an Ollama model warm; refusing.',
                provider             : 'ollama',
                priorProviderEffect  : warmedModels.length > 0 || pendingModels.length > 0,
                priorAttemptUncertain: warmedModels.length === 0 && pendingModels.length === 0 && failedModels.length > 0,
                refusedModel         : roleEnvelope,
                buildResidencyFields : () => ({
                    attemptedModels: attemptedModels.map(toRoleEnvelope),
                    warmedModels   : warmedModels.map(toRoleEnvelope),
                    pendingModels  : pendingModels.map(toRoleEnvelope),
                    failedModels   : failedModels.map(toRoleEnvelope)
                })
            });

            if (typeof isEffectStillAdmitted === 'function') {
                announceWarm();
            }

            const warmResult = await warmModel(role, warmOptions);

            if (warmResult?.pending) {
                pendingModels.push({
                    ...roleEnvelope,
                    code                   : warmResult.code,
                    providerWorkDisposition: warmResult.providerWorkDisposition,
                    timeoutMs              : warmResult.timeoutMs
                });
                continue;
            }

            if (warmResult?.evalSample) {
                evalSamples.push(warmResult.evalSample);
            }

            warmedModels.push({
                ...roleEnvelope,
                ...(warmResult?.evalSample ? {evalSample: warmResult.evalSample} : {})
            });
        } catch (error) {
            // These are admission terminals, not degraded provider results. A refusal before the
            // first warm stays zero-effect. A confirmed prior warm is partial; a failed prior
            // attempt is uncertain because the provider-dispatch boundary is not proven.
            if (isRuntimeAdmissionError(error, {includeAuthority: typeof isEffectStillAdmitted === 'function'})) {
                throw error;
            }

            failedModels.push({
                ...roleEnvelope,
                error: error.message
            });
            log.warn?.(`[ProviderReadinessHelper] Ollama ${role.role} model '${role.model}' warm-up failed: ${error.message}`);

            if (!allowPartial) {
                throw error;
            }
        }
    }

    if (pendingModels.length > 0) {
        return buildOllamaResult({
            available                : availableModels,
            residency                : initialResidency,
            insufficientContextModels: initialInsufficientContext,
            warning                  : formatPendingWarning(pendingModels),
            attempt                  : initialProbeAttempt
        });
    }

    let residency                 = initialResidency,
        insufficientContextModels = initialInsufficientContext;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        ({value: availableModels} = await probeModels('post-warm /api/ps probe'));
        residency                 = summarizeResidency(availableModels);
        insufficientContextModels = getInsufficientContext(availableModels);

        const {missingModels}     = residency,
              failedModelIds      = new Set(failedModels.map(item => item.model)),
              activePendingModels = getActivePendingModels(missingModels, insufficientContextModels),
              serviceableMissing  = missingModels.filter(model => !failedModelIds.has(model)),
              serviceableContext  = insufficientContextModels.filter(item => !failedModelIds.has(item.model)),
              capacityReady       = residency.observedRequiredCount >= residency.requiredResidentModels,
              ready               = capacityReady && missingModels.length === 0 && insufficientContextModels.length === 0 && failedModels.length === 0 && activePendingModels.length === 0,
              capacityOnlyGap     = missingModels.length === 0 && !capacityReady,
              contextOnlyGap      = missingModels.length === 0 && serviceableContext.length > 0;

        if (ready || (allowPartial && (serviceableMissing.length === 0 || capacityOnlyGap || contextOnlyGap))) {
            return buildOllamaResult({
                ready,
                available: availableModels,
                residency,
                insufficientContextModels,
                pending  : activePendingModels,
                warning  : ready ? null : buildDegradedWarning({
                    available   : availableModels,
                    residency,
                    contextItems: serviceableContext,
                    pending     : activePendingModels
                }),
                attempt
            });
        }

        if (attempt < attempts) {
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }

    const activePendingModels = getActivePendingModels(residency.missingModels, insufficientContextModels),
          warning             = buildDegradedWarning({
              available   : availableModels,
              residency,
              contextItems: insufficientContextModels,
              pending     : activePendingModels
          });

    if (allowPartial) {
        return buildOllamaResult({
            available: availableModels,
            residency,
            insufficientContextModels,
            pending  : activePendingModels,
            warning
        });
    }

    throw new Error(`Ollama model readiness failed: ${warning}`);
}

/**
 * @summary Restores the active provider role-set residency before higher-cost recovery actions.
 * @probeDisposition intervention (abort-in-flight, occupy-slot, warm-or-evict, advance-state)
 *
 * This is the bounded recovery companion to the read-only parallel-capacity probe:
 * LM Studio is repaired through the orchestrator-owned `lms load` path, while
 * native Ollama is warmed through its role-specific HTTP endpoints. Remote or
 * disabled OpenAI-compatible deployments remain observe-only and return a
 * degraded envelope instead of attempting a local CLI mutation.
 *
 * @param {Object} options
 * @param {Object} [options.config=aiConfig] Provider-source config.
 * @param {Number} options.attempts Probe attempts after warm-up.
 * @param {Number} options.delayMs Delay between probes.
 * @param {Number} options.timeoutMs HTTP/CLI probe timeout.
 * @param {Object} [options.log=logger] Logger seam.
 * @param {Function} [options.lmsRepairFn=ensureLmsModelsLoaded] Test seam for LM Studio repair.
 * @param {Function} [options.ollamaRepairFn=ensureOllamaModelsReady] Test seam for native Ollama repair.
 * @param {Function|null} [options.isAuthorityHeld=null] Live recovery-authority oracle.
 * @param {Function|null} [options.isEffectStillAdmitted=null] Live provider-demand admission oracle.
 * @param {Object[]|null} [options.diagnosedWrongResidents=null] Diagnosed `{configuredModel, observedModel}` entries for foreign-resident eviction.
 * @returns {Promise<Object>} Provider readiness repair result.
 */
export async function repairProviderRoleSetResidency({
    config = aiConfig,
    attempts,
    delayMs,
    timeoutMs,
    log = logger,
    lmsRepairFn = ensureLmsModelsLoaded,
    ollamaRepairFn = ensureOllamaModelsReady,
    isAuthorityHeld = null,
    isEffectStillAdmitted = null,
    diagnosedWrongResidents = null
} = {}) {
    /**
     * Re-asserted immediately before the repair dispatches, after the read-only config resolution
     * above it. @neo-gpt-emmy required this and I argued against it — that a lease concern does not
     * belong in a provider-readiness module. That objection was about COUPLING; hers was about a
     * privileged effect firing without authority, which is SAFETY. Safety outranks coupling, and I
     * weighted them the wrong way round.
     *
     * A warm is not a durable mutation of shared state the way an overlay or a ledger append is, so
     * a successor re-warming is idempotent — but "the effect is recoverable" is not the same as "the
     * effect may fire unauthorised", and only the second question is this guard's business.
     */
    const assertHeld = () => assertRuntimeAuthorityHeld(
        isAuthorityHeld,
        'Authority moved before the provider residency repair; refusing.'
    );
    assertRequired(config && typeof config === 'object', 'repairProviderRoleSetResidency: config is required');
    assertRetryTiming('repairProviderRoleSetResidency', {attempts, delayMs, timeoutMs});

    const provider            = resolveGraphModelProvider(config),
          skippedResult       = (reason, extra = {}) => ({ready: true, skipped: true, provider, reason, ...extra}),
          sharedRepairOptions = {
              allowPartial: true,
              attempts,
              delayMs,
              timeoutMs,
              log,
              // Into the helper, not merely before it: the default helper polls and warms/loads
              // per role, so each mutation sits behind its own await and only a per-mutation check binds them.
              isAuthorityHeld,
              ...(typeof isEffectStillAdmitted === 'function' ? {isEffectStillAdmitted} : {})
          };

    if (provider === 'ollama') {
        const readinessConfig = buildOllamaReadinessConfig(config);

        if (readinessConfig.roles.length === 0) {
            return skippedResult('no-active-ollama-roles');
        }

        // Last point owned before the warm sequence leaves this process. The role
        // resolution above is read-only, so nothing has been mutated if this refuses.
        assertHeld();

        const result = await ollamaRepairFn({
            ...sharedRepairOptions,
            host                 : readinessConfig.host,
            roles                : readinessConfig.roles,
            keepAlive            : readinessConfig.keepAlive,
            requireParallelModels: readinessConfig.requireParallelModels
        });

        return {...result, provider, action: 'warm-provider'};
    }

    if (isOpenAiCompatibleProvider(provider)) {
        if (config.orchestrator.lms.enabled !== true) {
            return skippedResult('lms-disabled', {
                ready   : false,
                degraded: true,
                warning : '[provider/openAiCompatible] provider role-set repair requires orchestrator.lms.enabled=true; non-LM-Studio OpenAI-compatible endpoints remain observe-only.'
            });
        }

        const preloadConfig = buildLmsPreloadConfig(config),
              roleByModel   = buildLmsRoleByModelMap(config),
              host          = getOpenAiCompatibleHost(config);

        if (preloadConfig.models.length === 0) {
            return skippedResult('no-active-openai-compatible-roles');
        }

        // Same last-owned point on the LMS arm. Both providers reach a privileged effect from this
        // function, so fencing only the ollama branch would leave the other open — the exact
        // half-fixed shape this PR has already produced once.
        assertHeld();

        const result = await lmsRepairFn({
            ...sharedRepairOptions,
            host,
            models        : preloadConfig.models,
            contextLengths: preloadConfig.contextLengths,
            parallels     : preloadConfig.parallels,
            roleByModel,
            ...(Array.isArray(diagnosedWrongResidents) && diagnosedWrongResidents.length > 0
                ? {diagnosedWrongResidents}
                : {})
        });

        return {...result, provider, host, action: 'warm-provider'};
    }

    return skippedResult('unsupported-provider', {supported: false});
}

/**
 * @summary Builds the provider readiness target for the resolved REM graph provider.
 * @param {Object} config
 * @returns {Object}
 */
export function getGraphProviderReadinessTarget(config = aiConfig) {
    const provider  = resolveGraphModelProvider(config);
    const supported = isGraphModelProviderSupported(provider);

    if (!supported) {
        return {
            provider,
            supported,
            endpoint      : null,
            host          : null,
            model         : null,
            embeddingModel: null,
            roles         : [],
            url           : null
        };
    }

    const isOllama       = provider === 'ollama',
          providerConfig = isOllama ? config.ollama : config.openAiCompatible,
          host           = isOllama ? config.ollama?.host : getOpenAiCompatibleHost(config),
          endpoint       = isOllama ? '/api/tags' : '/v1/models',
          model          = providerConfig?.model,
          embeddingModel = config.embeddingProvider === provider ? providerConfig?.embeddingModel : null,
          roles          = [
              {providerRole: 'graphProvider', role: 'chat', model},
              ...(config.modelProvider === provider ? [{providerRole: 'modelProvider', role: 'chat', model}] : []),
              ...(embeddingModel ? [{providerRole: 'embeddingProvider', role: 'embedding', model: embeddingModel}] : [])
          ],
          url            = host ? `${host.replace(/\/+$/, '')}${endpoint}` : null;

    return {provider, supported, endpoint, host, model, embeddingModel, roles, url};
}

/**
 * @summary Builds the configured chat / embedding model set for capacity probes.
 * @param {Object} target Provider readiness target.
 * @returns {String[]}
 */
export function getRequiredProviderModels(target) {
    const roleModels = Array.isArray(target?.roles)
        ? target.roles.map(role => role?.model)
        : [target?.model, target?.embeddingModel];

    return [...new Set(roleModels.filter(Boolean))];
}

/**
 * @summary Creates the operator-facing warning for insufficient parallel model residency.
 * @param {Object} options
 * @returns {String}
 */
export function createParallelModelCapacityWarning({
    provider,
    model,
    embeddingModel,
    requiredModels,
    availableModels,
    missingModels,
    extraModels = [],
    observedCount,
    observedRequiredCount,
    requireParallelModels
}) {
    const available        = availableModels.length ? availableModels.join(', ') : 'none';
    const missing          = missingModels.length ? missingModels.join(', ') : 'none';
    const extra            = extraModels.length ? extraModels.join(', ') : 'none';
    const requiredObserved = Neo.isNumber(observedRequiredCount) ? observedRequiredCount : observedCount;
    const base             = `[provider/${provider}] expected ${requireParallelModels}+ required models loaded ` +
        `(chat=${model || 'unset'}, embedding=${embeddingModel || 'unset'}); observed ${requiredObserved} required / ${observedCount} total loaded ` +
        `(available=${available}, required=${requiredModels.join(', ') || 'none'}, missing=${missing}, extra=${extra}); ` +
        'model swap penalty likely;';

    if (provider === 'ollama' && missingModels.length) {
        return `${base} pull missing configured model(s): ${missingModels.map(item => `ollama pull ${item}`).join(' && ')}.`;
    }

    return provider === 'ollama'
        ? `${base} set OLLAMA_MAX_LOADED_MODELS=${requireParallelModels} in the Ollama server environment.`
        : `${base} raise the OpenAI-compatible server loaded-model cap to ${requireParallelModels} and pre-load the required model set.`;
}

/**
 * Definition-owned probe disposition metadata for {@link probeProviderParallelModelCapacity}.
 * @type {Readonly<{probeDisposition: 'intervention', interventionEffect: ReadonlyArray<String>}>}
 */
export const PROBE_PROVIDER_PARALLEL_MODEL_CAPACITY_DISPOSITION = Object.freeze({
    probeDisposition  : 'intervention',
    interventionEffect: Object.freeze(['abort-in-flight'])
});

/**
 * @summary Probes whether the configured graph provider has its active role models resident together.
 * @probeDisposition intervention (abort-in-flight)
 *
 * This is an observability check only. It never mutates provider state and it does
 * not substitute defaults for missing config leaves; callers decide whether to warn
 * or fail based on the returned envelope.
 *
 * @param {Object} options
 * @param {Object} [options.config=aiConfig] Provider-source config (aiConfig-shaped).
 * @param {Number} options.timeoutMs HTTP probe timeout. Required; no module-level default.
 * @param {Function} [options.fetchOpenAiCompatibleModels] Injectable OpenAI-compatible model-list probe.
 * @param {Function} [options.fetchOllamaModels] Injectable Ollama running-model probe.
 * @param {String} [options.modelDiscoveryFreshness='force'] Routine callers may use `routine`; diagnostics/recovery keep `force`.
 * @param {Number} [options.modelDiscoveryCacheTtlMs] Required when `modelDiscoveryFreshness` is `routine`.
 * @returns {Promise<Object>}
 */
export async function probeProviderParallelModelCapacity({
    config = aiConfig,
    timeoutMs,
    fetchOpenAiCompatibleModels = opts => fetchOpenAiCompatibleModelIds(opts),
    fetchOllamaModels           = opts => fetchOllamaRunningModelIds(opts),
    modelDiscoveryFreshness     = PROVIDER_DISCOVERY_FORCE,
    modelDiscoveryCacheTtlMs
} = {}) {
    assertRequired(config && typeof config === 'object', 'probeProviderParallelModelCapacity: config is required');
    assertRequired(typeof timeoutMs === 'number', 'probeProviderParallelModelCapacity: timeoutMs is required');

    const target      = getGraphProviderReadinessTarget(config),
          disposition = {
              probeDisposition  : PROBE_PROVIDER_PARALLEL_MODEL_CAPACITY_DISPOSITION.probeDisposition,
              interventionEffect: [...PROBE_PROVIDER_PARALLEL_MODEL_CAPACITY_DISPOSITION.interventionEffect]
          };

    if (!target.supported || !target.host) {
        return {
            ready    : true,
            skipped  : true,
            provider : target.provider,
            supported: target.supported,
            reason   : target.supported ? 'missing-host' : 'unsupported-provider',
            ...disposition
        };
    }

    const requireParallelModels = config[target.provider]?.requireParallelModels;
    assertRequired(
        Neo.isNumber(requireParallelModels),
        `probeProviderParallelModelCapacity: config.${target.provider}.requireParallelModels must be configured as a number`
    );

    const requiredModels  = getRequiredProviderModels(target);
    const availableModels = target.provider === 'ollama'
        ? await fetchOllamaModels({host: target.host, timeoutMs})
        : await fetchOpenAiCompatibleModels({
            host: target.host,
            timeoutMs,
            ...buildDiscoveryFreshnessOptions(modelDiscoveryFreshness, modelDiscoveryCacheTtlMs)
        });
    const uniqueAvailable = [...new Set(availableModels)];
    const residency       = summarizeModelResidency({
        requiredModels,
        availableModelIds: uniqueAvailable,
        provider         : target.provider,
        requireParallelModels
    });
    const ready = residency.observedRequiredCount >= residency.requiredResidentModels && residency.missingModels.length === 0;

    return {
        ready,
        provider       : target.provider,
        host           : target.host,
        model          : target.model,
        embeddingModel : target.embeddingModel,
        requireParallelModels,
        requiredModels,
        availableModels: uniqueAvailable,
        ...residency,
        ...disposition,
        warning        : ready ? null : createParallelModelCapacityWarning({
            provider       : target.provider,
            model          : target.model,
            embeddingModel : target.embeddingModel,
            requiredModels,
            availableModels: uniqueAvailable,
            ...residency,
            requireParallelModels: residency.requiredResidentModels
        })
    };
}

Object.assign(probeProviderParallelModelCapacity, PROBE_PROVIDER_PARALLEL_MODEL_CAPACITY_DISPOSITION);

/**
 * @summary Emits a non-blocking warning when provider model residency cannot satisfy the REM cycle.
 *
 * The provider must already be reachable before callers invoke this helper. Probe
 * failures become WARN records, not boot blockers, because readiness itself is
 * owned by `waitForProvider()`.
 *
 * @param {Object} options
 * @param {Object} [options.config=aiConfig] Provider-source config (aiConfig-shaped).
 * @param {Number} options.timeoutMs HTTP probe timeout. Required; no module-level default.
 * @param {Object} [options.log=logger] Logger seam.
 * @returns {Promise<Object>}
 */
export async function warnProviderParallelModelCapacity({
    config = aiConfig,
    timeoutMs,
    log = logger,
    ...probeOptions
} = {}) {
    try {
        const result = await probeProviderParallelModelCapacity({
            config,
            timeoutMs,
            ...probeOptions
        });

        if (!result.ready && result.warning) {
            log.warn?.(result.warning, result);
        }

        return result;
    } catch (error) {
        const provider = config ? resolveGraphModelProvider(config) : 'unknown';
        const result   = {
            ready  : false,
            provider,
            error  : {message: error?.message || String(error)},
            warning: `[provider/${provider}] parallel-model capacity probe failed: ${error?.message || error}`
        };

        log.warn?.(result.warning, result);
        return result;
    }
}

/**
 * @summary Probes the configured graph provider used by the REM pipeline.
 * @probeDisposition intervention (abort-in-flight)
 * @param {Object} options
 * @param {Object} options.config Provider-source config (aiConfig-shaped).
 * @param {Number} options.timeoutMs HTTP probe abandon threshold. Required; no module-level default.
 * @param {String} [options.modelDiscoveryFreshness='force'] Routine callers may use `routine`; diagnostics/recovery keep `force`.
 * @param {Number} [options.modelDiscoveryCacheTtlMs] Required when `modelDiscoveryFreshness` is `routine`.
 * @returns {Promise<Boolean>}
 */
export function checkProvider({
    config,
    timeoutMs,
    modelDiscoveryFreshness = PROVIDER_DISCOVERY_FORCE,
    modelDiscoveryCacheTtlMs
} = {}) {
    assertRequired(typeof timeoutMs === 'number', 'checkProvider: timeoutMs is required (pass from config.orchestrator.providerReadiness.timeoutMs)');
    const
        source = config ?? aiConfig.data,
        target = getGraphProviderReadinessTarget(source);

    if (!target.supported || !target.url) {
        return Promise.resolve(false);
    }

    if (target.provider === 'openAiCompatible') {
        return fetchOpenAiCompatibleModelIds({
            host  : target.host,
            timeoutMs,
            // read where it is used; a carrier misconfiguration throws here, never folded into "not ready"
            apiKey: readSecretCarrier({
                value    : source.openAiCompatible.apiKey,
                file     : source.openAiCompatible.apiKeyFile,
                valueName: 'openAiCompatible.apiKey',
                fileName : 'openAiCompatible.apiKeyFile'
            }),
            ...buildDiscoveryFreshnessOptions(modelDiscoveryFreshness, modelDiscoveryCacheTtlMs)
        }).then(() => true, () => false);
    }

    return new Promise(resolve => {
        let   settled = false;
        const settle  = value => {
            if (!settled) {
                settled = true;
                resolve(value);
            }
        };

        const req = http.get(target.url, response => {
            response.resume();
            settle(true);
        });

        req.setTimeout(timeoutMs, () => {
            req.destroy();
            settle(false);
        });
        req.on('error', () => settle(false));
    });
}

/**
 * @summary Waits for the local graph provider readiness loop while exposing deterministic test seams.
 * @probeDisposition intervention (abort-in-flight)
 *
 * Probe parameters are required arguments; callers read
 * `AiConfig.orchestrator.providerReadiness` and pass the values explicitly so
 * configuration remains the single source of truth.
 *
 * @param {Object} options
 * @param {Function} [options.checkProvider] Injectable probe (defaults to `checkProvider` bound to the same `timeoutMs`).
 * @param {Number} options.attempts Retry cap.
 * @param {Number} options.delayMs Between-probe wait.
 * @param {Number} options.timeoutMs HTTP probe abandon threshold (also flows into the default `checkProvider` when no override is provided).
 * @param {String} [options.modelDiscoveryFreshness='force'] Routine callers may use `routine`; diagnostics/recovery keep `force`.
 * @param {Number} [options.modelDiscoveryCacheTtlMs] Required when `modelDiscoveryFreshness` is `routine`.
 * @param {Object} [options.output] Writable stream for dot-progress (defaults to `process.stdout`).
 * @returns {Promise<Object>}
 */
export async function waitForProvider({
    checkProvider: providerCheck,
    attempts,
    delayMs,
    timeoutMs,
    modelDiscoveryFreshness = PROVIDER_DISCOVERY_FORCE,
    modelDiscoveryCacheTtlMs,
    output = process.stdout
} = {}) {
    assertRetryTiming('waitForProvider', {attempts, delayMs, timeoutMs}, ' (pass from config.orchestrator.providerReadiness)');

    const probe = providerCheck ?? (() => checkProvider({
        timeoutMs,
        modelDiscoveryFreshness,
        modelDiscoveryCacheTtlMs
    }));
    const startedAt       = Date.now(),
          buildWaitResult = (running, attemptCount) => ({
              running,
              attempts : attemptCount,
              elapsedMs: Date.now() - startedAt,
              timeoutMs: attempts * delayMs
          });

    for (let i = 0; i < attempts; i++) {
        if (await probe()) {
            return buildWaitResult(true, i + 1);
        }

        output.write('.');
        await new Promise(resolve => setTimeout(resolve, delayMs));
    }

    return buildWaitResult(false, attempts);
}

/**
 * @summary Validates the required provider-readiness config shape without substituting defaults.
 * @param {Object} readinessConfig `AiConfig.orchestrator.providerReadiness`.
 * @returns {Object}
 */
export function assertProviderReadinessConfig(readinessConfig) {
    assertRequired(
        readinessConfig && typeof readinessConfig === 'object',
        'AiConfig.orchestrator.providerReadiness is required; copy the providerReadiness block from ai/config.template.mjs or set its env-backed values in ai/config.mjs'
    );

    const missing = ['attempts', 'delayMs', 'timeoutMs', 'routineCacheTtlMs'].filter(key => typeof readinessConfig[key] !== 'number');
    assertRequired(
        missing.length === 0,
        `AiConfig.orchestrator.providerReadiness.${missing.join('|')} must be configured as number(s); no code-level fallback is applied`
    );

    return readinessConfig;
}

/**
 * @summary Builds the durable provider-timeout breadcrumb for REM-cycle callers.
 *
 * Field values flow from `config` and `waitResult` verbatim. Missing inputs
 * surface as `undefined` on the returned envelope (fail-loud); consumers MUST
 * tolerate undefined rather than relying on substitution.
 *
 * @param {Object} options
 * @param {Object} options.config Provider-source config (aiConfig-shaped).
 * @param {Object} [options.waitResult] Result envelope from `waitForProvider`; omit when emitting on the unsupported-provider path.
 * @param {Object} [options.lifecycleStatus] Consumer-sourced lifecycle snapshot; surfaces verbatim on the envelope.
 * @param {String} [options.reason] One of `'PROVIDER_READINESS_TIMEOUT'`, `'UNSUPPORTED_GRAPH_PROVIDER'`, `'PROVIDER_MODEL_RESIDENCY_DEGRADED'`.
 * @returns {Object}
 */
export function createProviderFailureDiagnostic({
    config = aiConfig,
    waitResult,
    lifecycleStatus,
    reason = 'PROVIDER_READINESS_TIMEOUT',
    capacity
} = {}) {
    const target      = getGraphProviderReadinessTarget(config);
    const unsupported = reason === 'UNSUPPORTED_GRAPH_PROVIDER';
    const degraded    = reason === 'PROVIDER_MODEL_RESIDENCY_DEGRADED';

    return {
        event          : unsupported
            ? 'runSandman.unsupported_graph_provider'
            : degraded
                ? 'runSandman.provider_model_residency_degraded'
                : 'runSandman.provider_readiness_timeout',
        reason,
        provider      : target.provider,
        graphProvider : target.provider,
        modelProvider : config.modelProvider,
        host          : target.host,
        endpoint      : target.endpoint,
        url           : target.url,
        supported     : target.supported,
        model         : target.model,
        embeddingModel: target.embeddingModel,
        attempts      : waitResult?.attempts,
        elapsedMs     : waitResult?.elapsedMs,
        timeoutMs     : waitResult?.timeoutMs,
        capacity,
        lifecycleStatus,
        nextAction    : degraded && capacity?.warning
            ? capacity.warning
            : target.supported
            ? (
                target.provider === 'openAiCompatible'
                    ? 'Start the configured OpenAI-compatible / MLX provider, then rerun npm run ai:run-sandman.'
                    : `Start the configured ${target.provider} provider, then rerun npm run ai:run-sandman.`
            )
            : "Set NEO_GRAPH_PROVIDER to 'openAiCompatible' or 'ollama', then rerun npm run ai:run-sandman."
    };
}

/**
 * @summary Records provider-readiness failure through terminal output and durable MC logging.
 * @param {Object} diagnostic
 * @param {Object} sinks
 * @param {Object} sinks.log
 * @param {Function} sinks.stderr
 * @returns {Promise<Object>}
 */
export async function recordProviderReadinessFailure(
    diagnostic,
    {
        log    = logger,
        stderr = console.error
    } = {}
) {
    const message = diagnostic.reason === 'UNSUPPORTED_GRAPH_PROVIDER'
        ? `\n❌ Unsupported Sandman graph provider '${diagnostic.graphProvider}'. Expected one of: 'ollama', 'openAiCompatible'.`
        : diagnostic.reason === 'PROVIDER_MODEL_RESIDENCY_DEGRADED'
            ? `\n❌ ${diagnostic.provider} provider model residency degraded on ${diagnostic.host}. ${diagnostic.nextAction}`
        : `\n❌ ${diagnostic.provider} provider is not running on ${diagnostic.host}${diagnostic.endpoint || ''}. Please start the configured provider manually.`;

    stderr(message);
    log.error(
        diagnostic.reason === 'UNSUPPORTED_GRAPH_PROVIDER'
            ? '[runSandman] unsupported graph provider'
            : diagnostic.reason === 'PROVIDER_MODEL_RESIDENCY_DEGRADED'
                ? `[runSandman] ${diagnostic.provider} provider model residency degraded`
            : `[runSandman] ${diagnostic.provider} provider readiness timeout`,
        diagnostic
    );

    if (typeof log.flush === 'function') {
        await log.flush();
    }

    return {message, diagnostic};
}
