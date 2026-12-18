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

let openAiCompatibleEmbeddingServingProbeQueue = Promise.resolve(),
    lmsResidencyMutationQueue                  = Promise.resolve(),
    defaultLmsLoadFailureGuard                 = null,
    defaultLmsLoadFailureGuardPolicyKey        = null,
    defaultLmsReplacementFailureStore          = null,
    defaultLmsReplacementFailureStoreKey       = null;

const
    providerDiscoveryCache             = new Map(),
    providerDiscoveryForceInflight     = new Map(),
    ollamaWarmInflight                 = new Map(),
    PROVIDER_DISCOVERY_FORCE           = 'force',
    PROVIDER_DISCOVERY_ROUTINE         = 'routine',
    LMS_LOAD_FAILURE_MESSAGE_MAX_CHARS = 1000;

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
 * @summary Resolves the OpenAI-compatible host that serves the embedding role.
 *
 * Substitutes nothing: the config's `embeddingHost` formula already falls back to the chat host, so a
 * plain-object config must carry the resolved value.
 *
 * @param {Object} config
 * @returns {String|undefined}
 */
export function getOpenAiCompatibleEmbeddingHost(config = aiConfig) {
    return config.openAiCompatible?.embeddingHost;
}

/**
 * @summary Drops trailing slashes from a provider host, as the readiness probes do when composing their URLs.
 * @param {String|undefined} host
 * @returns {String|undefined}
 */
function stripTrailingSlashes(host) {
    return host ? host.replace(/\/+$/, '') : host;
}

/**
 * @summary True when the OpenAI-compatible embedding role runs on the same server as the chat roles.
 * @param {Object} config aiConfig-shaped provider config.
 * @returns {Boolean}
 */
function isEmbeddingServedOnChatHost(config) {
    return stripTrailingSlashes(getOpenAiCompatibleEmbeddingHost(config)) ===
        stripTrailingSlashes(getOpenAiCompatibleHost(config));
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
    const rows = Array.isArray(payload)
        ? payload
        : Array.isArray(payload?.models)
            ? payload.models
            : Array.isArray(payload?.data)
                ? payload.data
                : Array.isArray(payload?.loadedModels)
                    ? payload.loadedModels
                    : null;

    if (!rows) {
        if (strict) {
            throw new TypeError('lms ps --json returned an invalid loaded-model envelope');
        }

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
            if (strict) {
                throw new TypeError('lms ps --json returned a loaded-model row without an identifier');
            }

            continue;
        }
        if (seen.has(id)) {
            if (strict) {
                throw new TypeError(`lms ps --json returned conflicting rows for '${id}'`);
            }

            continue;
        }

        seen.add(id);
        const model = {
            id,
            contextLength: readNumericField(row, [
                'contextLength',
                'context_length',
                'context',
                'contextWindow',
                'context_window',
                'n_ctx',
                'num_ctx'
            ], {strict, fieldName: `context metadata for '${id}'`}),
            parallel: readNumericField(row, [
                'parallel',
                'parallelism',
                'slots',
                'numParallel',
                'num_parallel'
            ], {strict, fieldName: `parallel metadata for '${id}'`})
        };

        for (const key of ['type', 'modelKey', 'format', 'displayName', 'publisher', 'path', 'indexedModelIdentifier', 'architecture', 'ttlMs']) {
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

    const runProbe = () => new Promise((resolve, reject) => {
        if (signal?.aborted) {
            const abortError = signal.reason instanceof Error ? signal.reason : Object.assign(
                new Error('fetchLmsLoadedModels aborted'),
                {name: 'AbortError', code: 'ABORT_ERR'}
            );

            reject(abortError);
            return;
        }

        execFileFn('lms', ['ps', '--json'], lmsExecOptions({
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

                reject(createLmsCliError('lms ps --json', error, stderr));
                return;
            }

            try {
                if (!stdout.trim()) {
                    throw new TypeError('lms ps --json returned empty output');
                }

                resolve(getLmsLoadedModels(JSON.parse(stdout), {strict: true}));
            } catch (parseError) {
                reject(new Error(`lms ps --json returned invalid JSON: ${parseError.message}`));
            }
        });
    });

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
    if (!Array.isArray(payload?.models)) {
        return [];
    }

    const models = [];
    const seen   = new Set();

    for (const item of payload.models) {
        const id = item?.name || item?.model || item?.id;
        if (!id || seen.has(id)) {
            continue;
        }

        seen.add(id);
        models.push({
            id,
            contextLength: Neo.isNumber(item?.context_length) ? item.context_length : undefined
        });
    }

    return models;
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
    if (!host) {
        throw new TypeError('fetchOpenAiCompatibleModelIds: host is required');
    }
    if (typeof timeoutMs !== 'number') {
        throw new TypeError('fetchOpenAiCompatibleModelIds: timeoutMs is required');
    }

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
                const text = typeof response.text === 'function' ? await response.text() : '';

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
    if (!host) {
        throw new TypeError('checkOpenAiCompatibleEmbeddingServing: host is required');
    }
    if (!model) {
        throw new TypeError('checkOpenAiCompatibleEmbeddingServing: model is required');
    }
    if (typeof timeoutMs !== 'number') {
        throw new TypeError('checkOpenAiCompatibleEmbeddingServing: timeoutMs is required');
    }
    if (!metadataOnly && (!Neo.isString(input) || input.length === 0)) {
        throw new TypeError('checkOpenAiCompatibleEmbeddingServing: non-empty input is required');
    }
    if (!metadataOnly && Buffer.byteLength(input, 'utf8') > 256) {
        throw new TypeError('checkOpenAiCompatibleEmbeddingServing: input must be <= 256 UTF-8 bytes');
    }

    const gate = !metadataOnly && shouldRun ? await shouldRun({host, model, timeoutMs}) : true;

    if (gate === false || gate?.run === false || gate?.skipped === true) {
        return {
            ready   : false,
            degraded: true,
            skipped : true,
            provider: 'openAiCompatible',
            host,
            model,
            reason  : gate?.reason || 'embedding-serving-canary-skipped',
            warning : gate?.warning || `[provider/openAiCompatible] embedding-serving canary skipped for '${model}': ${gate?.reason || 'load gate returned false'}`
        };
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
        return {
            ready   : false,
            degraded: true,
            provider: 'openAiCompatible',
            host,
            model,
            reason  : 'embedding-context-below-safe-band',
            warning : `[provider/openAiCompatible] embedding lane for '${model}' cannot hold a safe-band input (loadedContext=${loadedModel.contextLength}, safeProcessingLimitTokens=${safeProcessingLimitTokens})`
        };
    }

    if (metadataOnly) {
        if (!loadedModel || !Number.isFinite(Number(loadedModel.contextLength))) {
            return {
                ready   : false,
                degraded: true,
                provider: 'openAiCompatible',
                host,
                model,
                reason  : 'embedding-context-unobservable',
                warning : `[provider/openAiCompatible] embedding lane context for '${model}' is not observable`
            };
        }

        return {
            ready                : true,
            degraded             : false,
            provider             : 'openAiCompatible',
            host,
            model,
            observedContextLength: Number(loadedModel.contextLength)
        }
    }

    const headers = {'content-type': 'application/json'};
    if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
    }
    const requestInput = withLmsEmbeddingInputSuffix(input, loadedModel);

    const runProbe = async () => {
        const response = await fetchFn(new URL('/v1/embeddings', host).toString(), {
            method: 'POST',
            headers,
            body  : JSON.stringify({model, input: requestInput}),
            signal: AbortSignal.timeout(timeoutMs)
        });

        if (!response.ok) {
            const text    = typeof response.text === 'function' ? await response.text() : '',
                  message = `HTTP ${response.status}${text ? ` - ${text.slice(0, 256)}` : ''}`;

            return {
                ready   : false,
                degraded: true,
                provider: 'openAiCompatible',
                host,
                model,
                status  : response.status,
                error   : {message},
                warning : `[provider/openAiCompatible] embedding-serving canary failed for '${model}': ${message}`
            };
        }

        const payload = await response.json(),
              vector  = payload?.data?.[0]?.embedding;

        if (!Array.isArray(vector)) {
            return {
                ready   : false,
                degraded: true,
                provider: 'openAiCompatible',
                host,
                model,
                error   : {message: 'response did not contain data[0].embedding[]'},
                warning : `[provider/openAiCompatible] embedding-serving canary failed for '${model}': response did not contain data[0].embedding[]`
            };
        }

        return {
            ready       : true,
            degraded    : false,
            provider    : 'openAiCompatible',
            host,
            model,
            vectorLength: vector.length
        };
    };

    const queuedProbe = openAiCompatibleEmbeddingServingProbeQueue
        .catch(() => {})
        .then(runProbe)
        .catch(error => ({
            ready   : false,
            degraded: true,
            provider: 'openAiCompatible',
            host,
            model,
            error   : {
                message: error?.message || String(error),
                code   : error?.code
            },
            warning : `[provider/openAiCompatible] embedding-serving canary failed for '${model}': ${error?.message || error}`
        }));

    openAiCompatibleEmbeddingServingProbeQueue = queuedProbe.catch(() => {});

    return queuedProbe;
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
    if (!host) {
        throw new TypeError('fetchEmbeddingLaneSlots: host is required');
    }
    if (typeof timeoutMs !== 'number') {
        throw new TypeError('fetchEmbeddingLaneSlots: timeoutMs is required');
    }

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
    if (!host) {
        throw new TypeError('fetchOllamaRunningModels: host is required');
    }
    if (typeof timeoutMs !== 'number') {
        throw new TypeError('fetchOllamaRunningModels: timeoutMs is required');
    }

    const url      = new URL('/api/ps', host).toString();
    const response = await fetchFn(url, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
        const text = typeof response.text === 'function' ? await response.text() : '';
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
    if (!host) {
        throw new TypeError('warmOllamaRoleModel: host is required');
    }
    if (!model) {
        throw new TypeError('warmOllamaRoleModel: model is required');
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new TypeError('warmOllamaRoleModel: timeoutMs must be a positive number');
    }
    if (role !== 'chat' && role !== 'embedding') {
        throw new TypeError("warmOllamaRoleModel: role must be 'chat' or 'embedding'");
    }
    if (keepAlive !== undefined && typeof keepAlive !== 'string' && !Number.isFinite(keepAlive)) {
        throw new TypeError('warmOllamaRoleModel: keepAlive must be a string or finite number when provided');
    }

    const endpoint = role === 'embedding' ? '/api/embed' : '/api/chat';
    const payload  = role === 'embedding'
        ? {model, input: ''}
        : {model, messages: [{role: 'user', content: ''}], stream: false};

    if (keepAlive !== undefined) {
        payload.keep_alive = keepAlive;
    }
    if (Neo.isNumber(contextLength)) {
        payload.options = {
            ...(payload.options || {}),
            num_ctx: contextLength
        };
    }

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
                    const text = typeof response.text === 'function' ? await response.text() : '';
                    throw new Error(`Ollama ${role} model warmup failed for '${model}': HTTP ${response.status}${text ? ` - ${text}` : ''}`);
                }

                let raw = null;

                if (typeof response.text === 'function') {
                    const text = await response.text();

                    if (text.trim()) {
                        try {
                            raw = JSON.parse(text);
                        } catch (error) {
                            raw = null;
                        }
                    }
                } else if (typeof response.json === 'function') {
                    try {
                        raw = await response.json();
                    } catch (error) {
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
        providerPromise.then(
            () => {
                if (ollamaWarmInflight.get(operationKey) === providerPromise) {
                    ollamaWarmInflight.delete(operationKey);
                }
            },
            () => {
                if (ollamaWarmInflight.get(operationKey) === providerPromise) {
                    ollamaWarmInflight.delete(operationKey);
                }
            }
        );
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
export function loadLmsModel(model, {execFileFn = execFile, contextLength, parallel, identifier, timeoutMs} = {}) {
    if (!model) {
        return Promise.reject(new TypeError('loadLmsModel: model is required'));
    }
    if (!Neo.isNumber(timeoutMs) || timeoutMs <= 0) {
        return Promise.reject(new TypeError('loadLmsModel: timeoutMs is required'));
    }

    const args = ['load', model];
    if (Neo.isNumber(contextLength)) {
        args.push('--context-length', String(contextLength));
    }
    if (Neo.isNumber(parallel)) {
        args.push('--parallel', String(parallel));
    }
    if (Neo.isString(identifier) && identifier) {
        args.push('--identifier', identifier);
    }

    return new Promise((resolve, reject) => {
        execFileFn('lms', args, lmsExecOptions({timeout: timeoutMs, killSignal: 'SIGKILL'}), (error, stdout = '', stderr = '') => {
            if (error) {
                reject(createLmsCliError(`lms load ${model}`, error, stderr));
                return;
            }

            resolve({stdout, stderr});
        });
    });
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
export function unloadLmsModel(identifier, {execFileFn = execFile, timeoutMs} = {}) {
    if (!Neo.isString(identifier) || !identifier) {
        return Promise.reject(new TypeError('unloadLmsModel: identifier is required'));
    }
    if (!Neo.isNumber(timeoutMs) || timeoutMs <= 0) {
        return Promise.reject(new TypeError('unloadLmsModel: timeoutMs is required'));
    }

    return new Promise((resolve, reject) => {
        execFileFn('lms', ['unload', identifier], lmsExecOptions({timeout: timeoutMs, killSignal: 'SIGKILL'}), (error, stdout = '', stderr = '') => {
            if (error) {
                reject(createLmsCliError(`LM Studio CLI unload (${identifier})`, error, stderr));
                return;
            }

            resolve({stdout, stderr});
        });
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
    if (!Neo.isString(output)) {
        throw new TypeError('getLmsSelectedRuntimeRows: output must be a string');
    }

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
export function fetchLmsSelectedRuntimeRows({execFileFn = execFile, timeoutMs} = {}) {
    if (!Neo.isNumber(timeoutMs) || timeoutMs <= 0) {
        return Promise.reject(new TypeError('fetchLmsSelectedRuntimeRows: timeoutMs is required'));
    }

    return new Promise((resolve, reject) => {
        execFileFn('lms', ['runtime', 'ls'], lmsExecOptions({timeout: timeoutMs, killSignal: 'SIGKILL'}),
            (error, stdout = '', stderr = '') => {
                if (error) {
                    reject(createLmsCliError('lms runtime ls', error, stderr));
                    return;
                }

                resolve(getLmsSelectedRuntimeRows(stdout));
            });
    });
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

    const states          = new Map();
    const sanitizeMessage = error => String(error?.message || error || 'unknown LM Studio load failure')
        .replaceAll(os.homedir(), '~')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, LMS_LOAD_FAILURE_MESSAGE_MAX_CHARS);
    const readRuntime = async timeoutMs => {
        try {
            const rows = await fetchRuntimeRows({timeoutMs});

            return {
                status      : rows.length ? 'observed' : 'unknown',
                selectedRows: rows
            }
        } catch (error) {
            return {
                status      : 'unknown',
                selectedRows: [],
                error       : sanitizeMessage(error)
            }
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
                  currentTime   = now();

            if (!state || state.generationKey !== generationKey) {
                return {admitted: true, generationKey, host, model, runtime: effectiveRuntime, runtimeObservation: runtime, stateKey};
            }
            if (state.runtime.status === 'observed' && runtime.status === 'observed' &&
                JSON.stringify(state.runtime.selectedRows) !== JSON.stringify(runtime.selectedRows)) {
                states.delete(stateKey);
                return {admitted: true, generationKey, host, model, runtime, runtimeObservation: runtime, stateKey};
            }
            if (!state.terminal) {
                return {
                    admitted          : true,
                    generationKey,
                    halfOpen          : false,
                    host,
                    model,
                    runtime           : effectiveRuntime,
                    runtimeObservation: runtime,
                    stateKey
                };
            }
            if (currentTime >= state.nextAttemptAt) {
                // Reserve before returning control to the caller. Some correct terminal paths
                // (runtime-authority / runtime-effect failures) must rethrow without calling either
                // `recordFailure()` or `clear()`. Without this write the elapsed window stays open
                // and every subsequent readiness cycle becomes another "one" half-open probe.
                state.nextAttemptAt = currentTime + state.halfOpenAfterMs;

                return {
                    admitted          : true,
                    generationKey,
                    halfOpen          : true,
                    host,
                    model,
                    runtime           : effectiveRuntime,
                    runtimeObservation: runtime,
                    stateKey
                };
            }

            return {
                admitted: false,
                ...project(state),
                runtimeObservation: runtime
            }
        },

        recordFailure({attempt, error}) {
            const failure = {
                message: sanitizeMessage(error),
                ...(error?.code === undefined ? {} : {code: error.code}),
                ...(error?.signal === undefined ? {} : {signal: error.signal}),
                ...(error?.killed === undefined ? {} : {killed: error.killed === true})
            };
            const failureFingerprint = JSON.stringify(failure),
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
    return String(message?.message || message || 'unknown LM Studio replacement failure')
        .replaceAll(os.homedir(), '~')
        .replace(/\blms\s+(unload|load)\b/gi, 'LM Studio $1')
        .replace(/\boperator action\b/gi, 'automated heal')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, LMS_LOAD_FAILURE_MESSAGE_MAX_CHARS);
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
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return {};
            }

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
 * @summary Returns the process-shared persisted replacement-failure store for the resolved AiConfig policy.
 * @returns {Object}
 * @private
 */
function getDefaultLmsReplacementFailureStore(maxFailuresOverride) {
    const statePath   = aiConfig.orchestrator.recoveryActuator.lmsReplacementFailuresPath,
          maxFailures = Neo.isNumber(maxFailuresOverride) && maxFailuresOverride > 0
              ? maxFailuresOverride
              : aiConfig.orchestrator.lms.loadFailureCircuit.maxEquivalentFailures,
          key         = JSON.stringify({statePath, maxFailures});

    if (!defaultLmsReplacementFailureStore || defaultLmsReplacementFailureStoreKey !== key) {
        defaultLmsReplacementFailureStore = createLmsReplacementFailureStore({
            statePath,
            maxFailures
        });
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

    if (Array.isArray(diagnosedWrongResidents)) {
        for (const entry of diagnosedWrongResidents) {
            const configuredModel = typeof entry?.configuredModel === 'string' ? entry.configuredModel.trim() : '',
                  observedModel   = typeof entry?.observedModel === 'string' ? entry.observedModel.trim() : '';

            if (configuredModel && observedModel && observedModel !== configuredModel && !map.has(configuredModel)) {
                map.set(configuredModel, observedModel);
            }
        }
        return map;
    }

    if (diagnosedWrongResidents && typeof diagnosedWrongResidents === 'object') {
        for (const [configuredModel, observedModel] of Object.entries(diagnosedWrongResidents)) {
            const cleanConfigured = typeof configuredModel === 'string' ? configuredModel.trim() : '',
                  cleanObserved   = typeof observedModel === 'string' ? observedModel.trim() : '';

            if (cleanConfigured && cleanObserved && cleanObserved !== cleanConfigured) {
                map.set(cleanConfigured, cleanObserved);
            }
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
    const maxFailures = Neo.isNumber(maxReplacementFailures) && maxReplacementFailures > 0
              ? maxReplacementFailures
              : aiConfig.orchestrator.lms.loadFailureCircuit.maxEquivalentFailures,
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
    const map    = {};
    const setMax = (modelId, value) => {
        if (!modelId || !Neo.isNumber(value)) {
            return;
        }
        // Same-model chat+embedding edge: when both roles share a model id (operator
        // points chat + embedding at the same identifier), keep the LARGER cap so
        // the role with the bigger context-window envelope is not silently capped
        // by the smaller role's threshold.
        if (map[modelId] === undefined || value > map[modelId]) {
            map[modelId] = value;
        }
    };
    setMax(chatModel, chatContextLength);
    setMax(embeddingModel, embeddingContextLength);
    return map;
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
 * - `embeddingProvider`: vector embedding role, only while it runs on the chat host: LM Studio serves that
 *   host, so an embedding model served on a separate `embeddingHost` is not its to load.
 *
 * @param {Object} config aiConfig-shaped provider config.
 * @returns {{models: String[], contextLengths: Object, parallels: Object}} Role-aware LMS preload config.
 */
export function buildLmsPreloadConfig(config = aiConfig) {
    const openAiCompatibleConfig = config.openAiCompatible,
          embeddingOnChatHost    = isEmbeddingServedOnChatHost(config),
          chatModel              = openAiCompatibleConfig.model,
          embeddingModel         = openAiCompatibleConfig.embeddingModel,
          chatContextLength      = config.localModels.chat.contextLimitTokens,
          embeddingContextLength = config.localModels.embedding.contextLimitTokens,
          chatParallel           = config.localModels.chat.parallel,
          embeddingParallel      = config.localModels.embedding.parallel,
          roles                  = [{
              provider     : config.modelProvider,
              model        : chatModel,
              contextRole  : 'chat',
              contextLength: chatContextLength
          }, {
              provider     : config.graphProvider,
              model        : chatModel,
              contextRole  : 'chat',
              contextLength: chatContextLength
          }, {
              provider     : config.embeddingProvider,
              model        : embeddingModel,
              contextRole  : 'embedding',
              contextLength: embeddingContextLength
          }].filter(role => isOpenAiCompatibleProvider(role.provider) && role.model &&
              (role.contextRole === 'chat' || embeddingOnChatHost));

    const models              = [...new Set(roles.map(role => role.model))],
          selectedContextRole = role => roles.some(({contextRole}) => contextRole === role),
          contextLengths      = buildLmsContextLengthsMap({
              chatModel     : selectedContextRole('chat') ? chatModel : undefined,
              embeddingModel: selectedContextRole('embedding') ? embeddingModel : undefined,
              chatContextLength,
              embeddingContextLength
    });

    // `--parallel` is a per-model request-slot count (each slot = an independent KV cache = a RAM
    // multiplier), distinct from `requireParallelModels` (how many DISTINCT models stay co-resident).
    // Keyed by model id so each selected role carries one additive-load option and shape expectation.
    // When an operator points chat + embedding at one LM Studio id, keep the larger requested slot count.
    const parallels   = {};
    const setParallel = (model, value) => {
        if (!model || !Neo.isNumber(value)) {
            return;
        }
        if (parallels[model] === undefined || value > parallels[model]) {
            parallels[model] = value;
        }
    };

    if (selectedContextRole('chat')) {
        setParallel(chatModel, chatParallel);
    }
    if (selectedContextRole('embedding')) {
        setParallel(embeddingModel, embeddingParallel);
    }

    return {models, contextLengths, parallels}
}

/**
 * @summary Maps active OpenAI-compatible LM Studio model ids to their owning logical role key.
 *
 * Used by the wrong-resident self-heal (`ensureLmsModelsLoaded`) so per-role replacement failure
 * counters track the role (`'chat'`, `'embedding'`, or `'chat+embedding'` when shared) across
 * model-id reconfigurations and daemon restarts. Like {@link buildLmsPreloadConfig}, it leaves out an
 * embedding role served on a separate `embeddingHost`.
 *
 * @param {Object} [config=aiConfig] aiConfig-shaped provider config.
 * @returns {Object} Map of `{[modelId]: 'chat'|'embedding'|'chat+embedding'}`.
 */
export function buildLmsRoleByModelMap(config = aiConfig) {
    const openAiCompatibleConfig = config.openAiCompatible,
          embeddingOnChatHost    = isEmbeddingServedOnChatHost(config),
          chatModel              = openAiCompatibleConfig.model,
          embeddingModel         = openAiCompatibleConfig.embeddingModel,
          roles                  = [{
              provider   : config.modelProvider,
              model      : chatModel,
              contextRole: 'chat'
          }, {
              provider   : config.graphProvider,
              model      : chatModel,
              contextRole: 'chat'
          }, {
              provider   : config.embeddingProvider,
              model      : embeddingModel,
              contextRole: 'embedding'
          }].filter(role => isOpenAiCompatibleProvider(role.provider) && role.model &&
              (role.contextRole === 'chat' || embeddingOnChatHost)),
          roleByModel            = {};

    for (const {model, contextRole} of roles) {
        if (!roleByModel[model]) {
            roleByModel[model] = contextRole;
        } else if (roleByModel[model] !== contextRole) {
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
          roles                  = [{
              provider     : config.modelProvider,
              providerRole : 'modelProvider',
              role         : 'chat',
              model        : chatModel,
              contextLength: chatContextLength
          }, {
              provider     : config.graphProvider,
              providerRole : 'graphProvider',
              role         : 'chat',
              model        : chatModel,
              contextLength: chatContextLength
          }, {
              provider     : config.embeddingProvider,
              providerRole : 'embeddingProvider',
              role         : 'embedding',
              model        : embeddingModel,
              contextLength: embeddingContextLength
          }].filter(role => role.provider === 'ollama' && role.model);

    const dedupedRoles = [];
    const seenRoles    = new Set();

    for (const role of roles) {
        const key = `${role.role}:${role.model}`;
        if (!seenRoles.has(key)) {
            seenRoles.add(key);
            dedupedRoles.push(role);
        }
    }

    return {
        provider             : 'ollama',
        host                 : ollamaConfig.host,
        keepAlive            : ollamaConfig.keep_alive,
        requireParallelModels: ollamaConfig.requireParallelModels,
        model                : chatModel,
        embeddingModel,
        roles                : dedupedRoles,
        models               : [...new Set(dedupedRoles.map(role => role.model))],
        contextLengths       : buildLmsContextLengthsMap({
            chatModel     : dedupedRoles.some(role => role.role === 'chat') ? chatModel : undefined,
            embeddingModel: dedupedRoles.some(role => role.role === 'embedding') ? embeddingModel : undefined,
            chatContextLength,
            embeddingContextLength
        })
    }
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
    const queuedRepair = lmsResidencyMutationQueue
        .catch(() => {})
        .then(() => ensureLmsModelsLoadedOnce(options));

    lmsResidencyMutationQueue = queuedRepair.catch(() => {});

    return queuedRepair;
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
    if (!Array.isArray(models) || models.length === 0) {
        throw new TypeError('ensureLmsModelsLoaded: models must contain at least one configured model');
    }
    if (typeof attempts !== 'number' || typeof delayMs !== 'number' || typeof timeoutMs !== 'number') {
        throw new TypeError('ensureLmsModelsLoaded: attempts, delayMs, and timeoutMs are required');
    }

    const requiredModels = [...new Set(models.filter(Boolean))];
    if (requiredModels.length === 0) {
        throw new TypeError('ensureLmsModelsLoaded: models must contain at least one configured model');
    }

    const mutationTimeoutMs = Math.max(
          timeoutMs,
          attempts * timeoutMs + Math.max(0, attempts - 1) * delayMs
    ),
          effectiveExecFileFn             = execFileFn || execFile,
          effectiveLoadFailureGuard       = loadFailureGuard === undefined
              ? (loadModel || execFileFn) ? null : getDefaultLmsLoadFailureGuard()
              : loadFailureGuard,
          effectiveMaxReplacementFailures = Neo.isNumber(maxReplacementFailures) && maxReplacementFailures > 0
              ? maxReplacementFailures
              : aiConfig.orchestrator.lms.loadFailureCircuit.maxEquivalentFailures,
          effectiveReplacementStore       = replacementFailureStore || (
              replacementStatePath !== undefined
                  ? createLmsReplacementFailureStore({
                      statePath  : replacementStatePath,
                      maxFailures: effectiveMaxReplacementFailures
                  })
                  : getDefaultLmsReplacementFailureStore(effectiveMaxReplacementFailures)
          ),
          diagnosedForeignByModel         = normalizeDiagnosedForeignByModel(diagnosedWrongResidents),
          resolveRoleKey                  = model => (
              typeof roleByModel?.[model] === 'string' && roleByModel[model]
                  ? roleByModel[model]
                  : model
          );
    const invokeLoadModel = loadModel || ((model, options) => loadLmsModel(model, {
        ...options,
        execFileFn: effectiveExecFileFn,
        timeoutMs : mutationTimeoutMs
    }));
    const invokeUnloadModel = unloadModel || (
        (loadModel && !execFileFn)
            ? async () => ({stdout: '', stderr: ''})
            : (identifier, options) => unloadLmsModel(identifier, {
                ...options,
                execFileFn: effectiveExecFileFn,
                timeoutMs : mutationTimeoutMs
            })
    );
    const assertMutationAdmitted = ({attemptedModels, loadedModels, unloadedModels = [], failedModels, refusedModel}) => {
        if (typeof isAuthorityHeld === 'function' && isAuthorityHeld() !== true) {
            const error = new Error('Authority moved before an LM Studio residency mutation; refusing.');

            error.reason = 'runtime-authority-lost';
            throw error;
        }
        if (typeof isEffectStillAdmitted === 'function' && isEffectStillAdmitted() !== true) {
            const error               = new Error('Provider demand changed before an LM Studio residency mutation; refusing.');
            const priorProviderEffect = loadedModels.length > 0 || unloadedModels.length > 0,
                  priorAttemptUncertain = !priorProviderEffect && failedModels.length > 0;

            error.reason = priorProviderEffect
                ? 'runtime-effect-partially-applied'
                : priorAttemptUncertain
                    ? 'runtime-effect-disposition-uncertain'
                    : 'runtime-effect-not-admitted';

            if (priorProviderEffect || priorAttemptUncertain) {
                error.effectDisposition = priorProviderEffect ? 'partial' : 'uncertain';
                error.providerResidency = {
                    action         : 'warm-provider',
                    provider       : 'openAiCompatible',
                    ready          : false,
                    admission      : priorProviderEffect ? 'refused-after-partial' : 'refused-after-uncertain-attempt',
                    refusedModel,
                    attemptedModels: [...attemptedModels],
                    loadedModels   : [...loadedModels],
                    unloadedModels : [...unloadedModels],
                    failedModels   : [...failedModels]
                };
            }
            throw error;
        }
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
            insufficient: observations.filter(item => item.status === 'mismatch').map(item => ({
                model                : item.model,
                contextLength        : item.contextLength,
                requiredContextLength: item.requiredContextLength,
                parallel             : item.parallel,
                requiredParallel     : item.requiredParallel
            }))
        };
    };
    const probeCatalog = async (phase, freshness = modelDiscoveryFreshness) => {
        let lastError;

        for (let attempt = 1; attempt <= attempts; attempt++) {
            try {
                return {
                    attempt,
                    availableModels: await fetchModelIds({
                        host,
                        timeoutMs,
                        freshness,
                        cacheTtlMs: freshness === PROVIDER_DISCOVERY_ROUTINE ? modelDiscoveryCacheTtlMs : undefined
                    })
                };
            } catch (error) {
                lastError = error;
                if (attempt < attempts) {
                    await new Promise(resolve => setTimeout(resolve, delayMs));
                }
            }
        }

        throw new Error(`LM Studio model readiness failed during ${phase}: ${lastError?.message || lastError}`);
    };

    let   availableModels    = (await probeCatalog('initial /v1/models probe')).availableModels;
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
    const failObservation = ({
        status,
        warning,
        rows = activeLoadedModels,
        missingModels = [],
        unknownLoadedModels = [],
        insufficientLoadedModels = [],
        exhaustedRoles = [],
        failedReplacements = [],
        observedLoadError,
        attempt,
        elapsedMs
    }) => {
        const cleanWarning = sanitizeLmsReplacementMessage(warning);

        log.warn?.(`[ProviderReadinessHelper] ${cleanWarning}`);
        if (!allowPartial && status !== 'heal-exhausted') {
            throw new Error(cleanWarning);
        }

        return buildResult({
            ready            : false,
            ...(status === 'heal-exhausted' || status === 'replacement-failed' ? {status} : {}),
            observationStatus: status,
            rows,
            missingModels,
            unknownLoadedModels,
            insufficientLoadedModels,
            exhaustedRoles,
            failedReplacements,
            observedLoadError,
            attempt,
            elapsedMs
        });
    };
    const rejectUnreadableObservation = (assessment, rows, context = 'loaded-model observation') => {
        if (assessment.unknown.length) {
            return failObservation({
                status             : 'metadata-unknown',
                warning            : `LM Studio ${context} failed: ${assessment.unknown.map(item => `${item.model} (${item.reason})`).join('; ')}`,
                rows,
                unknownLoadedModels: assessment.unknown
            });
        }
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

    activeLoadedModels = await fetchResidency({
        timeoutMs,
        freshness : modelDiscoveryFreshness,
        cacheTtlMs: modelDiscoveryFreshness === PROVIDER_DISCOVERY_ROUTINE ? modelDiscoveryCacheTtlMs : undefined
    });
    if (!Array.isArray(activeLoadedModels)) {
        return activeLoadedModels;
    }

    let   assessment     = assessResidency(activeLoadedModels);
    const initialRefusal = rejectUnreadableObservation(assessment, activeLoadedModels);

    if (initialRefusal) {
        return initialRefusal;
    }

    if (assessment.missing.length || (assessment.insufficient.length && modelDiscoveryFreshness !== PROVIDER_DISCOVERY_FORCE)) {
        const fresh = await fetchResidency({
            timeoutMs,
            freshness: PROVIDER_DISCOVERY_FORCE,
            unshared : true
        });

        if (!Array.isArray(fresh)) {
            return fresh;
        }

        activeLoadedModels = fresh;
        assessment = assessResidency(fresh);
        const freshRefusal = rejectUnreadableObservation(assessment, fresh, 'force-fresh loaded-model preflight');

        if (freshRefusal) {
            return freshRefusal;
        }
    }

    // Build bounded per-role replacement plan (at most one replacement per role per pass):
    // 1. Pinned identifier resident at the wrong contextLength or parallel shape.
    // 2. Diagnosed foreign resident proven to answer a missing role's requests.
    const replacementPlans = [],
          seenRoles        = new Set(),
          replacedMissing  = new Set();

    for (const mismatch of assessment.insufficient) {
        const role = resolveRoleKey(mismatch.model);
        if (seenRoles.has(role)) continue;

        seenRoles.add(role);
        replacementPlans.push({
            role,
            unloadId             : mismatch.model,
            loadModelId          : mismatch.model,
            observedContextLength: mismatch.contextLength,
            observedParallel     : mismatch.parallel
        });
    }

    if (assessment.missing.length > 0 && diagnosedForeignByModel.size > 0) {
        const scheduledForeignIds = new Set();

        for (const missingModel of assessment.missing) {
            const role = resolveRoleKey(missingModel);
            if (seenRoles.has(role)) continue;

            const diagnosedForeignId = diagnosedForeignByModel.get(missingModel);
            if (!diagnosedForeignId || scheduledForeignIds.has(diagnosedForeignId)) continue;

            const foreignRow = activeLoadedModels.find(row =>
                row?.id === diagnosedForeignId &&
                !requiredModels.includes(row.id) &&
                !requiredModels.some(required => row.id.startsWith(`${required}:`))
            );
            if (!foreignRow) continue;

            scheduledForeignIds.add(foreignRow.id);
            seenRoles.add(role);
            replacedMissing.add(missingModel);
            replacementPlans.push({
                role,
                unloadId             : foreignRow.id,
                loadModelId          : missingModel,
                observedContextLength: foreignRow.contextLength,
                observedParallel     : foreignRow.parallel,
                foreignResident      : true
            });
        }
    }

    const additiveMissing        = assessment.missing.filter(model => !replacedMissing.has(model)),
          dispatchedReplacements = [],
          failedReplacements     = [],
          exhaustedRoles         = [];

    for (const plan of replacementPlans) {
        const contextLength = contextLengths?.[plan.loadModelId],
              parallel      = parallels?.[plan.loadModelId],
              targetShape   = {model: plan.loadModelId, contextLength, parallel};

        if (!allowExhaustedRetry && effectiveReplacementStore.isExhausted(plan.role, targetShape)) {
            const entry = effectiveReplacementStore.getEntry(plan.role);

            exhaustedRoles.push(entry);
            log.warn?.(`[ProviderReadinessHelper] ${formatLmsHealExhaustedSummary([entry])}`);
            continue;
        }

        const loadOptions = {identifier: plan.loadModelId};
        if (Neo.isNumber(contextLength)) loadOptions.contextLength = contextLength;
        if (Neo.isNumber(parallel)) loadOptions.parallel = parallel;

        try {
            assertMutationAdmitted({
                attemptedModels,
                loadedModels,
                unloadedModels,
                failedModels,
                refusedModel: plan.loadModelId
            });
            attemptedModels.push(plan.loadModelId);
            await invokeUnloadModel(plan.unloadId);
            unloadedModels.push(plan.unloadId);

            assertMutationAdmitted({
                attemptedModels,
                loadedModels,
                unloadedModels,
                failedModels,
                refusedModel: plan.loadModelId
            });
            await invokeLoadModel(plan.loadModelId, loadOptions);
            loadedModels.push(plan.loadModelId);
            dispatchedReplacements.push({...plan, contextLength, parallel, targetShape});
        } catch (error) {
            if (error?.reason?.startsWith('runtime-authority-') || error?.reason?.startsWith('runtime-effect-')) {
                throw error;
            }

            const cleanError = sanitizeLmsReplacementMessage(error),
                  entry      = effectiveReplacementStore.recordFailure(plan.role, {
                      model        : plan.loadModelId,
                      unloadedModel: plan.unloadId,
                      targetShape,
                      error        : cleanError
                  }),
                  failed     = {
                      role         : plan.role,
                      model        : plan.loadModelId,
                      unloadedModel: plan.unloadId,
                      contextLength,
                      parallel,
                      error        : cleanError,
                      ...(error?.code === undefined ? {} : {code: error.code}),
                      ...(error?.signal === undefined ? {} : {signal: error.signal}),
                      ...(error?.killed === undefined ? {} : {killed: error.killed === true})
                  };

            failedModels.push(failed);
            failedReplacements.push(entry);
            if (entry.exhausted) {
                exhaustedRoles.push(entry);
            }

            const failureLine = entry.exhausted
                ? formatLmsHealExhaustedSummary([entry])
                : formatLmsReplacementFailedSummary([entry]);
            log.warn?.(`[ProviderReadinessHelper] ${failureLine}`);

            if (!allowPartial && !entry.exhausted) {
                throw new Error(failureLine, {cause: error});
            }
        }
    }

    for (const model of additiveMissing) {
        const immediate = await fetchResidency({
            timeoutMs,
            freshness: PROVIDER_DISCOVERY_FORCE,
            unshared : true
        });

        if (!Array.isArray(immediate)) {
            return immediate;
        }

        activeLoadedModels = immediate;
        const immediateAssessment = assessResidency(immediate),
              immediateRefusal    = rejectUnreadableObservation(
                  immediateAssessment,
                  immediate,
                  `immediate loaded-model witness for '${model}'`
              );

        if (immediateRefusal) {
            return immediateRefusal;
        }
        if (!immediateAssessment.missing.includes(model)) {
            continue;
        }

        const contextLength = contextLengths?.[model],
              parallel      = parallels?.[model],
              loadOptions   = {identifier: model};

        if (Neo.isNumber(contextLength)) loadOptions.contextLength = contextLength;
        if (Neo.isNumber(parallel)) loadOptions.parallel = parallel;

        const loadAttempt = typeof effectiveLoadFailureGuard?.beforeAttempt === 'function'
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
            assertMutationAdmitted({
                attemptedModels,
                loadedModels,
                unloadedModels,
                failedModels,
                refusedModel: model
            });
            attemptedModels.push(model);
            await invokeLoadModel(model, loadOptions);
            loadedModels.push(model);
            effectiveLoadFailureGuard?.clear?.({host, model});
        } catch (error) {
            if (error?.reason?.startsWith('runtime-authority-') || error?.reason?.startsWith('runtime-effect-')) {
                throw error;
            }

            if (isLmsIdentifierCollision(error)) {
                const collisionRows = await fetchResidency({
                    timeoutMs,
                    freshness: PROVIDER_DISCOVERY_FORCE,
                    unshared : true
                });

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
                : null;
            const cleanMessage = sanitizeLmsReplacementMessage(loadFailureCircuit?.failure?.message || error.message);
            const failed       = {
                model,
                contextLength,
                parallel,
                error: cleanMessage,
                ...(error?.code === undefined ? {} : {code: error.code}),
                ...(error?.signal === undefined ? {} : {signal: error.signal}),
                ...(error?.killed === undefined ? {} : {killed: error.killed === true}),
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
                    const guardedError = new Error(failed.error, {cause: error});

                    guardedError.code                  = error.code;
                    guardedError.killed                = error.killed;
                    guardedError.signal                = error.signal;
                    guardedError.lmsLoadFailureCircuit = loadFailureCircuit;
                    throw guardedError;
                }
                throw error;
            }
        }
    }

    if (
        exhaustedRoles.length > 0 &&
        dispatchedReplacements.length === 0 &&
        failedReplacements.length === 0 &&
        additiveMissing.length === 0
    ) {
        return buildResult({
            ready                   : false,
            status                  : 'heal-exhausted',
            observationStatus       : 'heal-exhausted',
            rows                    : activeLoadedModels,
            missingModels           : assessment.missing,
            insufficientLoadedModels: assessment.insufficient,
            exhaustedRoles,
            attempt                 : 1
        });
    }

    const startedAt       = Date.now(),
          completedByRole = new Map();
    let missingModels = [];

    for (let attempt = 1; attempt <= attempts; attempt++) {
        availableModels = (await probeCatalog('post-load /v1/models probe', PROVIDER_DISCOVERY_FORCE)).availableModels;

        const finalRows = await fetchResidency({
            timeoutMs,
            freshness: PROVIDER_DISCOVERY_FORCE,
            unshared : true
        });

        if (!Array.isArray(finalRows)) {
            return finalRows;
        }

        activeLoadedModels = finalRows;
        assessment = assessResidency(finalRows);
        const finalRefusal = rejectUnreadableObservation(assessment, finalRows, 'post-load observation');

        if (finalRefusal) {
            return finalRefusal;
        }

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
                  resultStatus   = ready && replacedModels.length > 0
                      ? 'replaced'
                      : exhaustedRoles.length > 0
                          ? 'heal-exhausted'
                          : failedReplacements.length > 0
                              ? 'replacement-failed'
                              : undefined;

            return completeReadyResult(buildResult({
                ready,
                status           : resultStatus,
                observationStatus: resultStatus,
                rows             : finalRows,
                replacedModels,
                exhaustedRoles,
                failedReplacements,
                attempt,
                elapsedMs        : Date.now() - startedAt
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
                  : `post-load model '${plan.loadModelId}' missing from residency verification`,
              entry         = effectiveReplacementStore.recordFailure(plan.role, {
                  model        : plan.loadModelId,
                  unloadedModel: plan.unloadId,
                  targetShape  : plan.targetShape,
                  error        : reason
              });

        failedModels.push({
            role         : plan.role,
            model        : plan.loadModelId,
            unloadedModel: plan.unloadId,
            contextLength: plan.contextLength,
            parallel     : plan.parallel,
            error        : entry.lastError
        });
        failedReplacements.push(entry);
        if (entry.exhausted) {
            exhaustedRoles.push(entry);
        }
        log.warn?.(`[ProviderReadinessHelper] ${entry.exhausted ? formatLmsHealExhaustedSummary([entry]) : formatLmsReplacementFailedSummary([entry])}`);
    }

    const replacedModels = [...completedByRole.values()],
          degradedStatus = exhaustedRoles.length > 0
              ? 'heal-exhausted'
              : (failedReplacements.length > 0 || assessment.insufficient.length > 0)
                  ? 'replacement-failed'
                  : undefined;

    if (allowPartial || degradedStatus === 'heal-exhausted') {
        return buildResult({
            ready                   : false,
            status                  : degradedStatus,
            observationStatus       : degradedStatus,
            rows                    : activeLoadedModels,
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
    if (!Array.isArray(roles) || roles.length === 0) {
        throw new TypeError('ensureOllamaModelsReady: roles must contain at least one configured Ollama role');
    }

    /**
     * Asserted immediately before EACH warm, not once on entry. This function polls readiness and
     * warms per role in a loop, so every iteration sits behind a fresh await — a single entry check
     * would bind the first warm and nothing after it.
     *
     * Null oracle is not a refusal: startup and readiness callers hold no lease and are unaffected.
     */
    const assertHeld = () => {
        if (typeof isAuthorityHeld === 'function' && isAuthorityHeld() !== true) {
            const error = new Error('Authority moved before an Ollama model warm; refusing.');

            error.reason = 'runtime-authority-lost';

            throw error;
        }
    };
    const assertEffectAdmitted = ({attemptedModels, failedModels, pendingModels, refusedModel, warmedModels}) => {
        if (typeof isEffectStillAdmitted === 'function' && isEffectStillAdmitted() !== true) {
            const error = new Error('Provider demand changed before an Ollama model warm; refusing.');

            const priorProviderEffect   = warmedModels.length > 0 || pendingModels.length > 0,
                  priorAttemptUncertain = !priorProviderEffect && failedModels.length > 0;

            if (priorProviderEffect) {
                error.reason = 'runtime-effect-partially-applied';
            } else if (priorAttemptUncertain) {
                error.reason = 'runtime-effect-disposition-uncertain';
            } else {
                error.reason = 'runtime-effect-not-admitted';
            }

            if (priorProviderEffect || priorAttemptUncertain) {
                error.effectDisposition = priorProviderEffect ? 'partial' : 'uncertain';
                error.providerResidency = {
                    action         : 'warm-provider',
                    provider       : 'ollama',
                    ready          : false,
                    admission      : priorProviderEffect ? 'refused-after-partial' : 'refused-after-uncertain-attempt',
                    refusedModel,
                    attemptedModels: attemptedModels.map(toRoleEnvelope),
                    warmedModels   : warmedModels.map(toRoleEnvelope),
                    pendingModels  : pendingModels.map(toRoleEnvelope),
                    failedModels   : failedModels.map(toRoleEnvelope)
                };
            }

            throw error;
        }
    };
    if (!Neo.isNumber(requireParallelModels)) {
        throw new TypeError('ensureOllamaModelsReady: requireParallelModels is required');
    }
    if (typeof attempts !== 'number' || typeof delayMs !== 'number' || typeof timeoutMs !== 'number') {
        throw new TypeError('ensureOllamaModelsReady: attempts, delayMs, and timeoutMs are required');
    }

    const requiredModels = [...new Set(roles.map(role => role.model).filter(Boolean))];
    if (requiredModels.length === 0) {
        throw new TypeError('ensureOllamaModelsReady: roles must contain at least one configured model');
    }

    const requiredResidentModels = Math.min(requireParallelModels, requiredModels.length);
    const requiredModelSet       = new Set(requiredModels);
    const normalizeAvailable     = available => [...new Map((Array.isArray(available) ? available : []).map(item => {
        if (typeof item === 'string') {
            return [item, {id: item, contextLength: undefined}];
        }
        const id = item?.id || item?.name || item?.model;
        return id ? [id, {
            id,
            contextLength: Neo.isNumber(item.contextLength) ? item.contextLength :
                Neo.isNumber(item.context_length) ? item.context_length : undefined
        }] : null;
    }).filter(Boolean)).values()];
    const toIds = available => available.map(item => item.id);
    // ONE predicate behind every derived verdict — required-available, extra, missing, and context.
    // A model-identity rule applied at only some of them produces a payload that contradicts itself:
    // a resident `x:latest` reported as EXTRA while `x` is reported as MISSING, in the same result.
    const satisfiesRequired    = item => resolveRequiredModelId(item.id, requiredModelSet, 'ollama');
    const getRequiredAvailable = available => available.filter(satisfiesRequired);
    const getExtraModels       = available => toIds(available.filter(item => !satisfiesRequired(item)));
    const contextRequirements  = roles.reduce((map, role) => {
        if (!role.model || !Neo.isNumber(role.contextLength)) {
            return map;
        }

        const current = map.get(role.model);
        if (!Neo.isNumber(current) || role.contextLength > current) {
            map.set(role.model, role.contextLength);
        }

        return map;
    }, new Map());
    const toRoleEnvelope = role => ({
        model       : role.model,
        role        : role.role,
        providerRole: role.providerRole,
        ...(Neo.isNumber(role.contextLength) ? {contextLength: role.contextLength} : {})
    });
    const getMissing = available => requiredModels.filter(model =>
        !toIds(available).some(observed => satisfiesRequiredModelId(model, observed, 'ollama')));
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
    const getWarning = ({availableModels, missingModels, observedRequiredCount}) => {
        const availableModelIds = toIds(availableModels);

        return createParallelModelCapacityWarning({
            provider             : 'ollama',
            model                : roles.find(role => role.role === 'chat')?.model,
            embeddingModel       : roles.find(role => role.role === 'embedding')?.model,
            requiredModels,
            availableModels      : availableModelIds,
            missingModels,
            extraModels          : getExtraModels(availableModels),
            observedCount        : availableModelIds.length,
            observedRequiredCount,
            requireParallelModels: requiredResidentModels
        });
    };

    const probeModels = async phase => {
        let lastError;

        for (let attempt = 1; attempt <= attempts; attempt++) {
            try {
                return {
                    attempt,
                    availableModels: normalizeAvailable(await fetchModelIds({host, timeoutMs}))
                };
            } catch (error) {
                lastError = error;
                if (attempt < attempts) {
                    await new Promise(resolve => setTimeout(resolve, delayMs));
                }
            }
        }

        throw new Error(`Ollama model readiness failed during ${phase}: ${lastError?.message || lastError}`);
    };

    const startedAt = Date.now();
    let availableModels, initialProbeAttempt;

    try {
        ({availableModels, attempt: initialProbeAttempt} = await probeModels('initial /api/ps probe'));
    } catch (error) {
        if (!allowPartial) {
            throw error;
        }

        return {
            ready                    : false,
            degraded                 : true,
            provider                 : 'ollama',
            host,
            requiredModels,
            availableModels          : [],
            extraModels              : [],
            missingModels            : requiredModels,
            insufficientContextModels: [],
            observedCount            : 0,
            observedRequiredCount    : 0,
            requireParallelModels,
            requiredResidentModels,
            warmedModels             : [],
            attemptedModels          : [],
            failedModels             : [],
            pendingModels            : [],
            error                    : {message: error.message},
            warning                  : `[provider/ollama] model residency probe failed: ${error.message}`,
            attempts,
            elapsedMs                : Date.now() - startedAt
        };
    }

    const initialMissing             = getMissing(availableModels);
    const initialInsufficientContext = getInsufficientContext(availableModels);
    const initialContextModelIds     = new Set(initialInsufficientContext.map(item => item.model));
    const rolesToWarm                = roles.filter(role => initialMissing.includes(role.model) || initialContextModelIds.has(role.model));
    const warmedModels               = [];
    const failedModels               = [];
    const pendingModels              = [];
    const attemptedModels            = [];
    const evalSamples                = [];
    const getEvalAttribution         = () => evalSamples.length ? buildOllamaEvalAttribution(evalSamples) : null;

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
            const warmOptions = {host, keepAlive, timeoutMs};
            if (providerActivityRecorder) {
                warmOptions.providerActivityRecorder = providerActivityRecorder;
            }
            if (Neo.isNumber(role.contextLength)) {
                warmOptions.contextLength = role.contextLength;
            }

            // Last point owned before this specific warm leaves the process. The readiness poll and
            // the previous role's warm are both awaited above, so the entry check is stale here.
            assertHeld();
            assertEffectAdmitted({
                attemptedModels,
                failedModels,
                pendingModels,
                refusedModel: roleEnvelope,
                warmedModels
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
            // The first refusal stays zero-effect. A confirmed prior warm is partial; a failed
            // prior attempt is uncertain because the provider-dispatch boundary is not proven.
            if ((error?.reason === 'runtime-authority-lost' && typeof isEffectStillAdmitted === 'function') ||
                error?.reason === 'runtime-effect-not-admitted' || error?.reason === 'runtime-effect-partially-applied' ||
                error?.reason === 'runtime-effect-disposition-uncertain') {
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
        const observedRequiredCount = getRequiredAvailable(availableModels).length;

        return {
            ready                    : false,
            degraded                 : true,
            provider                 : 'ollama',
            host,
            warmedModels,
            attemptedModels,
            failedModels,
            pendingModels,
            missingModels            : initialMissing,
            insufficientContextModels: initialInsufficientContext,
            requiredModels,
            availableModels          : toIds(availableModels),
            extraModels              : getExtraModels(availableModels),
            loadedContexts           : Object.fromEntries(availableModels.map(item => [item.id, item.contextLength])),
            observedCount            : availableModels.length,
            observedRequiredCount,
            requireParallelModels,
            requiredResidentModels,
            warning                  : `[provider/ollama] model warm still in flight: ${pendingModels.map(item => `${item.role}:${item.model}`).join(', ')}; provider work remains coalesced and will be re-observed on the next readiness cycle.`,
            ollamaEvalAttribution    : getEvalAttribution(),
            attempts                 : initialProbeAttempt,
            elapsedMs                : Date.now() - startedAt
        };
    }

    let missingModels             = initialMissing;
    let insufficientContextModels = initialInsufficientContext;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        ({availableModels} = await probeModels('post-warm /api/ps probe'));
        missingModels = getMissing(availableModels);
        insufficientContextModels = getInsufficientContext(availableModels);

        const failedModelIds        = new Set(failedModels.map(item => item.model));
        const contextModelIds       = new Set(insufficientContextModels.map(item => item.model));
        const activePendingModels   = pendingModels.filter(item => missingModels.includes(item.model) || contextModelIds.has(item.model));
        const serviceableMissing    = missingModels.filter(model => !failedModelIds.has(model));
        const serviceableContext    = insufficientContextModels.filter(item => !failedModelIds.has(item.model));
        const observedCount         = availableModels.length;
        const observedRequiredCount = getRequiredAvailable(availableModels).length;
        const capacityReady         = observedRequiredCount >= requiredResidentModels;
        const ready                 = capacityReady && missingModels.length === 0 && insufficientContextModels.length === 0 && failedModels.length === 0 && activePendingModels.length === 0;
        const capacityOnlyGap       = missingModels.length === 0 && !capacityReady;

        const contextOnlyGap = missingModels.length === 0 && serviceableContext.length > 0;

        if (ready || (allowPartial && (serviceableMissing.length === 0 || capacityOnlyGap || contextOnlyGap))) {
            const degraded       = !ready;
            const contextWarning = serviceableContext.length
                ? `[provider/ollama] loaded context too small: ${serviceableContext.map(item => `${item.observedModel || item.model} observed=${item.contextLength ?? 'unknown'} required>=${item.requiredContextLength}`).join(', ')}; warm with options.num_ctx matching localModels context caps.`
                : null;
            return {
                ready,
                degraded,
                provider       : 'ollama',
                host,
                warmedModels,
                attemptedModels,
                failedModels,
                pendingModels  : activePendingModels,
                missingModels,
                insufficientContextModels,
                requiredModels,
                availableModels: toIds(availableModels),
                extraModels    : getExtraModels(availableModels),
                loadedContexts : Object.fromEntries(availableModels.map(item => [item.id, item.contextLength])),
                observedCount,
                observedRequiredCount,
                requireParallelModels,
                requiredResidentModels,
                warning        : degraded
                    ? (activePendingModels.length
                        ? `[provider/ollama] model warm still in flight: ${activePendingModels.map(item => `${item.role}:${item.model}`).join(', ')}; provider work remains coalesced and will be re-observed on the next readiness cycle.`
                        : (contextWarning || getWarning({availableModels, missingModels, observedRequiredCount})))
                    : null,
                ollamaEvalAttribution: getEvalAttribution(),
                attempts             : attempt,
                elapsedMs            : Date.now() - startedAt
            };
        }

        if (attempt < attempts) {
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }

    const contextWarning = insufficientContextModels.length
        ? `[provider/ollama] loaded context too small: ${insufficientContextModels.map(item => `${item.observedModel || item.model} observed=${item.contextLength ?? 'unknown'} required>=${item.requiredContextLength}`).join(', ')}; warm with options.num_ctx matching localModels context caps.`
        : null;
    const observedRequiredCount = getRequiredAvailable(availableModels).length;
    const contextModelIds       = new Set(insufficientContextModels.map(item => item.model));
    const activePendingModels   = pendingModels.filter(item => missingModels.includes(item.model) || contextModelIds.has(item.model));
    const warning               = activePendingModels.length
        ? `[provider/ollama] model warm still in flight: ${activePendingModels.map(item => `${item.role}:${item.model}`).join(', ')}; provider work remains coalesced and will be re-observed on the next readiness cycle.`
        : (contextWarning || getWarning({availableModels, missingModels, observedRequiredCount}));
    if (allowPartial) {
        return {
            ready                : false,
            degraded             : true,
            provider             : 'ollama',
            host,
            warmedModels,
            attemptedModels,
            failedModels,
            pendingModels        : activePendingModels,
            missingModels,
            insufficientContextModels,
            requiredModels,
            availableModels      : toIds(availableModels),
            extraModels          : getExtraModels(availableModels),
            loadedContexts       : Object.fromEntries(availableModels.map(item => [item.id, item.contextLength])),
            observedCount        : availableModels.length,
            observedRequiredCount,
            requireParallelModels,
            requiredResidentModels,
            warning,
            ollamaEvalAttribution: getEvalAttribution(),
            attempts,
            elapsedMs            : Date.now() - startedAt
        };
    }

    throw new Error(
        `Ollama model readiness failed: ${warning}`
    );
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
    const assertHeld = () => {
        if (typeof isAuthorityHeld === 'function' && isAuthorityHeld() !== true) {
            const error = new Error('Authority moved before the provider residency repair; refusing.');

            error.reason = 'runtime-authority-lost';

            throw error;
        }
    };
    if (!config || typeof config !== 'object') {
        throw new TypeError('repairProviderRoleSetResidency: config is required');
    }
    if (typeof attempts !== 'number' || typeof delayMs !== 'number' || typeof timeoutMs !== 'number') {
        throw new TypeError('repairProviderRoleSetResidency: attempts, delayMs, and timeoutMs are required');
    }

    const provider = resolveGraphModelProvider(config);

    if (provider === 'ollama') {
        const readinessConfig = buildOllamaReadinessConfig(config);

        if (readinessConfig.roles.length === 0) {
            return {
                ready  : true,
                skipped: true,
                provider,
                reason : 'no-active-ollama-roles'
            };
        }

        // Last point owned before the warm sequence leaves this process. The role
        // resolution above is read-only, so nothing has been mutated if this refuses.
        assertHeld();

        const result = await ollamaRepairFn({
            host                 : readinessConfig.host,
            roles                : readinessConfig.roles,
            keepAlive            : readinessConfig.keepAlive,
            requireParallelModels: readinessConfig.requireParallelModels,
            allowPartial         : true,
            attempts,
            delayMs,
            timeoutMs,
            log,
            // Into the helper, not merely before it: the default helper polls and warms per role,
            // so each warm sits behind its own await and only a per-mutation check binds them.
            isAuthorityHeld,
            ...(typeof isEffectStillAdmitted === 'function' ? {isEffectStillAdmitted} : {})
        });

        return {
            ...result,
            provider,
            action: 'warm-provider'
        };
    }

    if (isOpenAiCompatibleProvider(provider)) {
        if (config.orchestrator.lms.enabled !== true) {
            return {
                ready   : false,
                degraded: true,
                skipped : true,
                provider,
                reason  : 'lms-disabled',
                warning : '[provider/openAiCompatible] provider role-set repair requires orchestrator.lms.enabled=true; non-LM-Studio OpenAI-compatible endpoints remain observe-only.'
            };
        }

        const preloadConfig = buildLmsPreloadConfig(config),
              roleByModel   = buildLmsRoleByModelMap(config);

        if (preloadConfig.models.length === 0) {
            return {
                ready  : true,
                skipped: true,
                provider,
                reason : 'no-active-openai-compatible-roles'
            };
        }

        // Same last-owned point on the LMS arm. Both providers reach a privileged effect from this
        // function, so fencing only the ollama branch would leave the other open — the exact
        // half-fixed shape this PR has already produced once.
        assertHeld();

        const result = await lmsRepairFn({
            // Same reason as the ollama arm: the default helper may add missing models one by one.
            isAuthorityHeld,
            ...(typeof isEffectStillAdmitted === 'function'
                ? {isEffectStillAdmitted}
                : {}),
            host          : getOpenAiCompatibleHost(config),
            models        : preloadConfig.models,
            contextLengths: preloadConfig.contextLengths,
            parallels     : preloadConfig.parallels,
            roleByModel,
            ...(Array.isArray(diagnosedWrongResidents) && diagnosedWrongResidents.length > 0
                ? {diagnosedWrongResidents}
                : {}),
            allowPartial  : true,
            attempts,
            delayMs,
            timeoutMs,
            log
        });

        return {
            ...result,
            provider,
            host  : getOpenAiCompatibleHost(config),
            action: 'warm-provider'
        };
    }

    return {
        ready    : true,
        skipped  : true,
        provider,
        supported: false,
        reason   : 'unsupported-provider'
    };
}

/**
 * @summary Groups provider roles into the servers that answer them, chat server first.
 *
 * Hosts compare without trailing slashes, so `http://h:1/` and `http://h:1` are one server, which keeps the
 * host spelling its first role carried.
 *
 * @param {Object[]} roles Readiness roles, each stamped with its `host`, chat roles first.
 * @param {String} endpoint Model-listing path every server of the provider answers.
 * @returns {{host: String|undefined, endpoint: String, url: String|null, roles: Object[]}[]}
 */
function groupProviderRolesByServer(roles, endpoint) {
    return [...Map.groupBy(roles, role => stripTrailingSlashes(role.host))].map(([key, serverRoles]) => ({
        host : serverRoles[0].host,
        endpoint,
        url  : serverRoles[0].host ? `${key}${endpoint}` : null,
        roles: serverRoles
    }));
}

/**
 * @summary Builds the provider readiness target for the resolved REM graph provider.
 *
 * `host`, `url` and `model` describe the chat server. Each role carries the `host` that serves it, and
 * `servers` groups the roles by that host: one server unless the OpenAI-compatible embedding role runs on its
 * own `embeddingHost`. Ollama serves every role from its one host.
 *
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
            embeddingHost : null,
            model         : null,
            embeddingModel: null,
            roles         : [],
            servers       : [],
            url           : null
        };
    }

    const isOllama = provider === 'ollama';
    const host     = isOllama
        ? config.ollama?.host
        : getOpenAiCompatibleHost(config);
    const endpoint       = isOllama ? '/api/tags' : '/v1/models';
    const model          = isOllama ? config.ollama?.model : config.openAiCompatible?.model;
    const embeddingModel = config.embeddingProvider === provider
        ? (isOllama ? config.ollama?.embeddingModel : config.openAiCompatible?.embeddingModel)
        : null;
    const embeddingHost  = embeddingModel ? (isOllama ? host : getOpenAiCompatibleEmbeddingHost(config)) : null;
    const roles = [{providerRole: 'graphProvider', role: 'chat', model, host}];

    if (config.modelProvider === provider) {
        roles.push({providerRole: 'modelProvider', role: 'chat', model, host});
    }
    if (embeddingModel) {
        roles.push({providerRole: 'embeddingProvider', role: 'embedding', model: embeddingModel, host: embeddingHost});
    }
    const servers = groupProviderRolesByServer(roles, endpoint);

    return {
        provider,
        supported,
        endpoint,
        host,
        embeddingHost,
        model,
        embeddingModel,
        roles,
        servers,
        url: servers[0].url
    };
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
 * @summary Judges one provider server's resident models against the models its own roles require.
 *
 * Pure: the caller supplies what the server reported. Required ids resolve through
 * {@link satisfiesRequiredModelId}, so the Ollama `:latest` rule and LM Studio's exact ids hold per server.
 *
 * @param {Object} options
 * @param {String} options.provider Provider key.
 * @param {String[]} options.requiredModels Models the roles on this server need.
 * @param {String[]} options.availableModels Models the server reported; duplicates are folded.
 * @param {Number} options.requireParallelModels Configured co-residency requirement for the provider.
 * @returns {{ready: Boolean, requiredModels: String[], availableModels: String[], extraModels: String[], missingModels: String[], observedCount: Number, observedRequiredCount: Number, requiredResidentModels: Number}}
 */
function evaluateServerResidency({provider, requiredModels, availableModels, requireParallelModels}) {
    const uniqueAvailable = [...new Set(availableModels)];
    // THE production seam: this result feeds `DeploymentStateBridgeService`, whose residency verdict
    // licenses `warmProvider`. Comparing exactly here — while the helpers below canonicalise — would
    // leave the actuator driven by the very false negative this fixes, with green helper tests over it.
    const satisfiedBy   = model => resolveRequiredModelId(model, requiredModels, provider);
    const missingModels = requiredModels.filter(required =>
        !uniqueAvailable.some(observed => satisfiesRequiredModelId(required, observed, provider)));
    const extraModels            = uniqueAvailable.filter(model => !satisfiedBy(model));
    const observedCount          = uniqueAvailable.length;
    const observedRequiredCount  = uniqueAvailable.filter(satisfiedBy).length;
    const requiredResidentModels = Math.min(requireParallelModels, requiredModels.length);

    return {
        ready          : observedRequiredCount >= requiredResidentModels && missingModels.length === 0,
        requiredModels,
        availableModels: uniqueAvailable,
        extraModels,
        missingModels,
        observedCount,
        observedRequiredCount,
        requiredResidentModels
    };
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
 * Each server the target names is judged against the models its own roles require, so an embedding role on a
 * separate `embeddingHost` is not judged by the chat server's catalog. The envelope's lists are the ordered
 * unions and its counts the sums across servers; `servers` keeps each server's own verdict, and one server
 * reproduces its verdict unchanged.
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
    if (!config || typeof config !== 'object') {
        throw new TypeError('probeProviderParallelModelCapacity: config is required');
    }
    if (typeof timeoutMs !== 'number') {
        throw new TypeError('probeProviderParallelModelCapacity: timeoutMs is required');
    }

    const target = getGraphProviderReadinessTarget(config);

    if (!target.supported || !target.host) {
        return {
            ready             : true,
            skipped           : true,
            provider          : target.provider,
            supported         : target.supported,
            reason            : target.supported ? 'missing-host' : 'unsupported-provider',
            probeDisposition  : PROBE_PROVIDER_PARALLEL_MODEL_CAPACITY_DISPOSITION.probeDisposition,
            interventionEffect: [...PROBE_PROVIDER_PARALLEL_MODEL_CAPACITY_DISPOSITION.interventionEffect]
        };
    }

    const providerConfig        = config[target.provider];
    const requireParallelModels = providerConfig?.requireParallelModels;

    if (!Neo.isNumber(requireParallelModels)) {
        throw new TypeError(`probeProviderParallelModelCapacity: config.${target.provider}.requireParallelModels must be configured as a number`);
    }

    const servers = await Promise.all(target.servers.map(async server => {
        const reportedModels = target.provider === 'ollama'
            ? await fetchOllamaModels({host: server.host, timeoutMs})
            : await fetchOpenAiCompatibleModels({
                host      : server.host,
                timeoutMs,
                freshness : modelDiscoveryFreshness,
                cacheTtlMs: modelDiscoveryFreshness === PROVIDER_DISCOVERY_ROUTINE
                    ? modelDiscoveryCacheTtlMs
                    : undefined
            });

        return {
            host: server.host,
            ...evaluateServerResidency({
                provider       : target.provider,
                requiredModels : getRequiredProviderModels(server),
                availableModels: reportedModels,
                requireParallelModels
            })
        };
    }));
    const union                  = key => [...new Set(servers.flatMap(server => server[key]))];
    const sum                    = key => servers.reduce((total, server) => total + server[key], 0);
    const ready                  = servers.every(server => server.ready);
    const requiredModels         = union('requiredModels');
    const availableModels        = union('availableModels');
    const extraModels            = union('extraModels');
    const missingModels          = union('missingModels');
    const observedCount          = sum('observedCount');
    const observedRequiredCount  = sum('observedRequiredCount');
    const requiredResidentModels = sum('requiredResidentModels');

    return {
        ready,
        provider          : target.provider,
        host              : target.host,
        embeddingHost     : target.embeddingHost,
        model             : target.model,
        embeddingModel    : target.embeddingModel,
        requireParallelModels,
        requiredModels,
        availableModels,
        extraModels,
        missingModels,
        observedCount,
        observedRequiredCount,
        requiredResidentModels,
        servers,
        probeDisposition  : PROBE_PROVIDER_PARALLEL_MODEL_CAPACITY_DISPOSITION.probeDisposition,
        interventionEffect: [...PROBE_PROVIDER_PARALLEL_MODEL_CAPACITY_DISPOSITION.interventionEffect],
        warning           : ready ? null : createParallelModelCapacityWarning({
            provider             : target.provider,
            model                : target.model,
            embeddingModel       : target.embeddingModel,
            requiredModels,
            availableModels,
            missingModels,
            extraModels,
            observedCount,
            observedRequiredCount,
            requireParallelModels: requiredResidentModels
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
 *
 * Ready means every server the target names answers: an embedding role on its own `embeddingHost` is probed
 * beside the chat server, and one server costs one request.
 *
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
    if (typeof timeoutMs !== 'number') {
        throw new TypeError('checkProvider: timeoutMs is required (pass from config.orchestrator.providerReadiness.timeoutMs)');
    }
    const
        source = config ?? aiConfig.data,
        target = getGraphProviderReadinessTarget(source);

    if (!target.supported || !target.url) {
        return Promise.resolve(false);
    }

    if (target.provider === 'openAiCompatible') {
        // read where it is used; a carrier misconfiguration throws here, never folded into "not ready"
        const apiKey = readSecretCarrier({
            value    : source.openAiCompatible.apiKey,
            file     : source.openAiCompatible.apiKeyFile,
            valueName: 'openAiCompatible.apiKey',
            fileName : 'openAiCompatible.apiKeyFile'
        });

        return Promise.all(target.servers.map(server => fetchOpenAiCompatibleModelIds({
            host      : server.host,
            timeoutMs,
            apiKey,
            freshness : modelDiscoveryFreshness,
            cacheTtlMs: modelDiscoveryFreshness === PROVIDER_DISCOVERY_ROUTINE
                ? modelDiscoveryCacheTtlMs
                : undefined
        }).then(() => true, () => false))).then(answers => answers.every(Boolean));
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
    if (typeof attempts !== 'number' || typeof delayMs !== 'number' || typeof timeoutMs !== 'number') {
        throw new TypeError('waitForProvider: attempts, delayMs, and timeoutMs are required (pass from config.orchestrator.providerReadiness)');
    }

    const probe = providerCheck ?? (() => checkProvider({
        timeoutMs,
        modelDiscoveryFreshness,
        modelDiscoveryCacheTtlMs
    }));
    const startedAt = Date.now();

    for (let i = 0; i < attempts; i++) {
        if (await probe()) {
            return {
                running  : true,
                attempts : i + 1,
                elapsedMs: Date.now() - startedAt,
                timeoutMs: attempts * delayMs
            };
        }

        output.write('.');
        await new Promise(resolve => setTimeout(resolve, delayMs));
    }

    return {
        running  : false,
        attempts,
        elapsedMs: Date.now() - startedAt,
        timeoutMs: attempts * delayMs
    };
}

/**
 * @summary Validates the required provider-readiness config shape without substituting defaults.
 * @param {Object} readinessConfig `AiConfig.orchestrator.providerReadiness`.
 * @returns {Object}
 */
export function assertProviderReadinessConfig(readinessConfig) {
    if (!readinessConfig || typeof readinessConfig !== 'object') {
        throw new TypeError('AiConfig.orchestrator.providerReadiness is required; copy the providerReadiness block from ai/config.template.mjs or set its env-backed values in ai/config.mjs');
    }

    const missing = ['attempts', 'delayMs', 'timeoutMs', 'routineCacheTtlMs'].filter(key => typeof readinessConfig[key] !== 'number');
    if (missing.length > 0) {
        throw new TypeError(`AiConfig.orchestrator.providerReadiness.${missing.join('|')} must be configured as number(s); no code-level fallback is applied`);
    }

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
        embeddingHost : target.embeddingHost,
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
