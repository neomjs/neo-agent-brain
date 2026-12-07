import {readSecretCarrier} from './secretCarrier.mjs';

/**
 * @module ai/services/shared/providerRoleResidency
 * @summary Pure per-role (`chat`, `embedding`) provider residency parsers, classifiers, probe
 * observer, and healthcheck fold.
 *
 * Structural fast-path note (sibling of `ai/services/shared/embeddingProbe.mjs` and
 * `ai/services/shared/processHeapObservation.mjs`): this module stays pure and config-agnostic. It
 * never imports `AiConfig` and never reads `process.env`; callers resolve `AiConfig` at the use
 * site and pass plain `cfg` or resolved role specs in.
 *
 * Observing residency per compose service key misses host-side providers, split-lane endpoints, and
 * mismatched role models whenever the bridge does not enumerate the target service. Observing per
 * configured role (`chat`, `embedding`) directly against each role's active provider and endpoint
 * closes that visibility gap without touching the existing container-diagnosis path.
 */

const
    OLLAMA_PINNED_HORIZON_MS         = 10 * 365 * 86400 * 1000,
    LM_STUDIO_HTTP_FALLBACK_STATUSES = new Set([404, 405, 501]),
    LOOPBACK_HOSTNAMES               = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * @summary Returns whether a parsed URL hostname targets the local loopback interface.
 * @param {String} hostname Parsed URL hostname.
 * @returns {Boolean}
 */
function isLoopbackHostname(hostname) {
    return LOOPBACK_HOSTNAMES.has(String(hostname || '').toLowerCase())
}

/**
 * @summary Closed vocabulary of per-role provider residency states.
 * @type {ReadonlyArray<String>}
 */
export const PROVIDER_ROLE_RESIDENCY_STATES = Object.freeze([
    'resident',
    'transient',
    'missing',
    'mis-shaped',
    'external',
    'unknown'
]);

/**
 * @summary Builds a bounded canonical residency record with all 12 fields explicit.
 * @param {Object} fields Record field overrides.
 * @returns {Object}
 */
function buildResidencyRecord({
    role,
    provider              = null,
    model                 = null,
    state                 = 'unknown',
    contextLength         = null,
    requiredContextLength = null,
    observedAt            = null,
    adapter               = null,
    pinned                = null,
    ttlMs                 = null,
    expiresAt             = null,
    reason                = null
}) {
    return {
        role,
        provider,
        model,
        state,
        contextLength,
        requiredContextLength,
        observedAt,
        adapter,
        pinned,
        ttlMs,
        expiresAt,
        reason
    }
}

/**
 * @summary Normalizes a clock value or callback into an epoch-ms number and ISO timestamp.
 * @param {Function|Number|Date|String} [now=Date.now] Clock source or instant.
 * @returns {{nowMs: Number, observedAt: String}}
 */
function resolveInstant(now = Date.now) {
    const raw = typeof now === 'function' ? now() : now;
    let ms;

    if (typeof raw === 'number' && Number.isFinite(raw)) {
        ms = raw
    } else if (raw instanceof Date && Number.isFinite(raw.getTime())) {
        ms = raw.getTime()
    } else if (typeof raw === 'string') {
        const parsed = Date.parse(raw);
        ms = Number.isFinite(parsed) ? parsed : Date.now()
    } else {
        ms = Date.now()
    }

    return {
        nowMs     : ms,
        observedAt: new Date(ms).toISOString()
    }
}

/**
 * @summary Resolves one canonical role specification (`chat` or `embedding`) from a plain config object.
 * @param {Object} config Plain `AiConfig`-shaped object.
 * @param {'chat'|'embedding'} role Role name.
 * @returns {Object}
 */
function resolveRoleSpec(config, role) {
    const
        provider              = role === 'chat'
            ? (config.modelProvider || 'openAiCompatible')
            : (config.embeddingProvider || 'openAiCompatible'),
        localModels           = config.localModels,
        roleLimits            = localModels && (role === 'chat' ? localModels.chat : localModels.embedding),
        rawLimit              = roleLimits ? roleLimits.contextLimitTokens : null,
        requiredContextLength = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : null;

    if (provider === 'openAiCompatible') {
        const
            oai   = config.openAiCompatible,
            host  = oai && oai.host ? oai.host : null,
            model = oai ? (role === 'chat' ? (oai.model || null) : (oai.embeddingModel || null)) : null;

        let apiKey      = null,
            apiKeyError = null;

        if (oai) {
            try {
                const resolved = readSecretCarrier({
                    value    : oai.apiKey,
                    file     : oai.apiKeyFile,
                    valueName: 'openAiCompatible.apiKey',
                    fileName : 'openAiCompatible.apiKeyFile'
                });
                apiKey = resolved || null
            } catch (error) {
                apiKeyError = error.message
            }
        }

        return {role, provider, host, model, requiredContextLength, apiKey, apiKeyError}
    }

    if (provider === 'ollama') {
        const
            ollama = config.ollama,
            host   = ollama && ollama.host ? ollama.host : null,
            model  = ollama ? (role === 'chat' ? (ollama.model || null) : (ollama.embeddingModel || null)) : null;

        return {role, provider, host, model, requiredContextLength, apiKey: null, apiKeyError: null}
    }

    if (provider === 'gemini') {
        const model = role === 'chat' ? (config.modelName || null) : (config.embeddingModel || null);

        return {role, provider, host: null, model, requiredContextLength: null, apiKey: null, apiKeyError: null}
    }

    return {role, provider, host: null, model: null, requiredContextLength: null, apiKey: null, apiKeyError: null}
}

/**
 * @summary Resolves the canonical `chat` and `embedding` role specifications from a plain config object.
 *
 * Accepts a plain `cfg` (e.g. `AiConfig` passed by an entrypoint) and never imports `AiConfig` or
 * reads `process.env` itself. Credentials are resolved via `readSecretCarrier` when `apiKeyFile` is
 * present, capturing carrier errors without throwing or exposing secrets.
 *
 * @param {Object} cfg Plain `AiConfig`-shaped object.
 * @returns {{chat: Object, embedding: Object}}
 */
export function resolveConfiguredRoleSpecs(cfg) {
    const config = cfg && typeof cfg === 'object' ? cfg : {};

    return {
        chat     : resolveRoleSpec(config, 'chat'),
        embedding: resolveRoleSpec(config, 'embedding')
    }
}

/**
 * @summary Reads an explicit LM Studio TTL field (`ttl_ms` / `ttlMs`) without collapsing `null` to `undefined`.
 *
 * Explicit `null` means pinned (no idle TTL), a finite non-negative number is the TTL in ms (`0` = pinned,
 * `> 0` = transient), and omitted or malformed values (strings, booleans, `NaN`, negative numbers,
 * `undefined`) return `{present: false}` so callers never fabricate `pinned: true`.
 *
 * @param {...Object} sources Candidate objects checked in precedence order.
 * @returns {{present: Boolean, ttlMs: Number|null|undefined}}
 */
function readExplicitTtlField(...sources) {
    for (const source of sources) {
        if (!source || typeof source !== 'object') {
            continue
        }

        for (const key of ['ttl_ms', 'ttlMs']) {
            if (Object.hasOwn(source, key)) {
                const value = source[key];

                if (value === null) {
                    return {present: true, ttlMs: null}
                }

                if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
                    return {present: true, ttlMs: value}
                }

                return {present: false, ttlMs: undefined}
            }
        }
    }

    return {present: false, ttlMs: undefined}
}

/**
 * @summary Merges loopback `lms ps --json` TTL metadata onto HTTP-observed LM Studio rows only when
 *          the CLI inventory reconciles 1:1 with the configured endpoint's HTTP inventory.
 *
 * Keeps loaded membership (`id`, `modelKey`) and shape (`contextLength`) strictly bound to the
 * configured HTTP endpoint. Any disagreeing, partial, extra, or shape-conflicting CLI inventory is
 * discarded so a separate local LM Studio instance can never mark an HTTP-loaded model `missing` or
 * manufacture residency for an unloaded model.
 *
 * @param {Array<Object>} httpLoadedModels Authoritative loaded rows parsed from the endpoint's HTTP API.
 * @param {Array<Object>} cliRows Loaded rows returned by `lms ps --json`.
 * @returns {Array<Object>} HTTP rows, with CLI `ttlMs` attached only for 1:1 attributed instances.
 */
function reconcileLoopbackLmsCliPinMetadata(httpLoadedModels, cliRows) {
    if (!Array.isArray(httpLoadedModels) || httpLoadedModels.length === 0 ||
        !Array.isArray(cliRows) || cliRows.length !== httpLoadedModels.length
    ) {
        return httpLoadedModels
    }

    const usedCliIndices = new Set();
    const enriched       = [];

    for (const httpRow of httpLoadedModels) {
        const candidateIndices = [];

        for (let i = 0; i < cliRows.length; i++) {
            if (usedCliIndices.has(i)) {
                continue
            }

            const cliRow = cliRows[i];

            if (!cliRow || typeof cliRow !== 'object' || cliRow.id !== httpRow.id) {
                continue
            }

            if (typeof httpRow.modelKey === 'string' && httpRow.modelKey &&
                typeof cliRow.modelKey === 'string' && cliRow.modelKey &&
                cliRow.modelKey !== httpRow.modelKey
            ) {
                continue
            }

            if (Number.isFinite(httpRow.contextLength) && Number.isFinite(cliRow.contextLength) &&
                cliRow.contextLength !== httpRow.contextLength
            ) {
                continue
            }

            candidateIndices.push(i)
        }

        if (candidateIndices.length !== 1) {
            return httpLoadedModels
        }

        const matchedIdx = candidateIndices[0];
        usedCliIndices.add(matchedIdx);

        const cliTtl = readExplicitTtlField(cliRows[matchedIdx]);

        if (!Object.hasOwn(httpRow, 'ttlMs') && cliTtl.present) {
            enriched.push({...httpRow, ttlMs: cliTtl.ttlMs})
        } else {
            enriched.push({...httpRow})
        }
    }

    return usedCliIndices.size === cliRows.length ? enriched : httpLoadedModels
}

/**
 * @summary Parses an LM Studio `/api/v1/models` payload into normalized loaded-instance rows.
 * @param {Object} payload Parsed JSON response from `/api/v1/models`.
 * @returns {Array<{id: String, modelKey: String|null, contextLength: Number|null, ttlMs: Number|null}>|null}
 *     Normalized loaded rows, or `null` when `payload` is not a valid LM Studio v1 models envelope.
 */
export function parseLmStudioV1Models(payload) {
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.models)) {
        return null
    }

    if (payload.models.length > 0 &&
        !payload.models.some(entry => entry && typeof entry === 'object' && Array.isArray(entry.loaded_instances))
    ) {
        return null
    }

    const loaded = [];

    for (const entry of payload.models) {
        if (!entry || typeof entry !== 'object' || !Array.isArray(entry.loaded_instances)) {
            continue
        }

        const modelKey = typeof entry.key === 'string' && entry.key.trim() ? entry.key : null;

        for (const instance of entry.loaded_instances) {
            if (!instance || typeof instance !== 'object') {
                continue
            }

            const id = typeof instance.id === 'string' && instance.id.trim()
                ? instance.id
                : modelKey;

            if (!id) {
                continue
            }

            const
                config        = instance.config && typeof instance.config === 'object' ? instance.config : {},
                contextLength = Number.isFinite(config.context_length)
                    ? config.context_length
                    : (Number.isFinite(config.contextLength) ? config.contextLength : null),
                ttlField      = readExplicitTtlField(instance, entry),
                row           = {id, modelKey, contextLength};

            if (ttlField.present) {
                row.ttlMs = ttlField.ttlMs
            }

            loaded.push(row)
        }
    }

    return loaded
}

/**
 * @summary Parses an LM Studio `/api/v0/models` payload into normalized loaded-model rows.
 *
 * Requires at least one row with a string `state` field so a generic OpenAI `/v1/models`
 * response (`{data: [{id, object: 'model'}]}`) is never mistaken for LM Studio.
 *
 * @param {Object} payload Parsed JSON response from `/api/v0/models`.
 * @returns {Array<{id: String, contextLength: Number|null, ttlMs: Number|null}>|null}
 *     Normalized loaded rows (`state === 'loaded'`), or `null` when `payload` lacks LM Studio `state` fields.
 */
export function parseLmStudioV0Models(payload) {
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.data)) {
        return null
    }

    if (!payload.data.some(row => row && typeof row === 'object' && typeof row.state === 'string')) {
        return null
    }

    const loaded = [];

    for (const row of payload.data) {
        if (!row || typeof row !== 'object' || row.state !== 'loaded') {
            continue
        }
        if (typeof row.id !== 'string' || row.id.trim() === '') {
            continue
        }

        const
            contextLength = Number.isFinite(row.loaded_context_length)
                ? row.loaded_context_length
                : (Number.isFinite(row.context_length) ? row.context_length : null),
            ttlField      = readExplicitTtlField(row),
            entry         = {id: row.id, contextLength};

        if (ttlField.present) {
            entry.ttlMs = ttlField.ttlMs
        }

        loaded.push(entry)
    }

    return loaded
}

/**
 * @summary Parses an Ollama `/api/ps` payload into normalized running-model rows.
 * @param {Object} payload Parsed JSON response from `/api/ps`.
 * @returns {Array<{id: String, contextLength: Number|null, expiresAt: String|null}>|null}
 *     Normalized running rows, or `null` when `payload` is not a valid `/api/ps` envelope.
 */
export function parseOllamaPsModels(payload) {
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.models)) {
        return null
    }

    const running = [];

    for (const row of payload.models) {
        if (!row || typeof row !== 'object') {
            continue
        }

        const id = (typeof row.name === 'string' && row.name.trim())
            ? row.name
            : ((typeof row.model === 'string' && row.model.trim())
                ? row.model
                : ((typeof row.id === 'string' && row.id.trim()) ? row.id : null));

        if (!id) {
            continue
        }

        const
            contextLength = Number.isFinite(row.context_length)
                ? row.context_length
                : (Number.isFinite(row.contextLength) ? row.contextLength : null),
            expiresAt     = typeof row.expires_at === 'string' && row.expires_at.trim()
                ? row.expires_at
                : (typeof row.expiresAt === 'string' && row.expiresAt.trim() ? row.expiresAt : null);

        running.push({id, contextLength, expiresAt})
    }

    return running
}

/**
 * @summary Classifies one role's residency against LM Studio loaded-model metadata.
 * @param {Object} options
 * @param {'chat'|'embedding'} options.role Role name.
 * @param {String} [options.provider='openAiCompatible'] Active provider selector.
 * @param {String|null} options.model Configured model identifier.
 * @param {Array<Object>} options.loadedModels Normalized LM Studio loaded-model rows.
 * @param {Number|null} [options.requiredContextLength=null] Minimum required context window.
 * @param {String|null} options.observedAt ISO observation timestamp.
 * @returns {Object} Canonical residency record.
 */
export function classifyLmStudioRoleResidency({
    role,
    provider              = 'openAiCompatible',
    model,
    loadedModels,
    requiredContextLength = null,
    observedAt
}) {
    const normalizedRequired = Number.isFinite(requiredContextLength) && requiredContextLength > 0
        ? requiredContextLength
        : null;

    if (typeof model !== 'string' || model.trim() === '') {
        return buildResidencyRecord({
            role,
            provider,
            model                : model ?? null,
            state                : 'unknown',
            requiredContextLength: normalizedRequired,
            observedAt,
            adapter              : 'lm-studio',
            reason               : `configured ${role} model is empty`
        })
    }

    const
        rows    = Array.isArray(loadedModels) ? loadedModels : [],
        matches = rows.filter(row => row && (row.id === model || row.identifier === model || row.modelKey === model));

    if (matches.length === 0) {
        return buildResidencyRecord({
            role,
            provider,
            model,
            state                : 'missing',
            requiredContextLength: normalizedRequired,
            observedAt,
            adapter              : 'lm-studio',
            reason               : `${role} model '${model}' is not loaded in LM Studio`
        })
    }

    if (matches.length > 1) {
        return buildResidencyRecord({
            role,
            provider,
            model,
            state                : 'unknown',
            requiredContextLength: normalizedRequired,
            observedAt,
            adapter              : 'lm-studio',
            reason               : 'conflicting-loaded-rows'
        })
    }

    const
        match              = matches[0],
        contextLength      = Number.isFinite(match.contextLength) ? match.contextLength : null,
        hasExplicitNullTtl = Object.hasOwn(match, 'ttlMs') && match.ttlMs === null,
        ttlMs              = typeof match.ttlMs === 'number' && Number.isFinite(match.ttlMs) && match.ttlMs >= 0
            ? match.ttlMs
            : null,
        pinned             = ttlMs !== null && ttlMs > 0
            ? false
            : ((hasExplicitNullTtl || ttlMs === 0) ? true : null);

    if (normalizedRequired !== null && Number.isFinite(contextLength) && contextLength < normalizedRequired) {
        return buildResidencyRecord({
            role,
            provider,
            model,
            state                : 'mis-shaped',
            contextLength,
            requiredContextLength: normalizedRequired,
            observedAt,
            adapter              : 'lm-studio',
            pinned,
            ttlMs,
            reason               : `${role} model '${model}' loaded contextLength ${contextLength} < required ${normalizedRequired}`
        })
    }

    if (ttlMs !== null && ttlMs > 0) {
        return buildResidencyRecord({
            role,
            provider,
            model,
            state                : 'transient',
            contextLength,
            requiredContextLength: normalizedRequired,
            observedAt,
            adapter              : 'lm-studio',
            pinned               : false,
            ttlMs,
            reason               : `${role} model '${model}' loaded with TTL ${ttlMs}ms`
        })
    }

    return buildResidencyRecord({
        role,
        provider,
        model,
        state                : 'resident',
        contextLength,
        requiredContextLength: normalizedRequired,
        observedAt,
        adapter              : 'lm-studio',
        pinned,
        ttlMs
    })
}

/**
 * @summary Classifies one role's residency against Ollama `/api/ps` running-model metadata.
 * @param {Object} options
 * @param {'chat'|'embedding'} options.role Role name.
 * @param {String} [options.provider='ollama'] Active provider selector.
 * @param {String|null} options.model Configured model identifier.
 * @param {Array<Object>} options.runningModels Normalized Ollama running-model rows.
 * @param {Number|null} [options.requiredContextLength=null] Minimum required context window.
 * @param {String|null} options.observedAt ISO observation timestamp.
 * @param {Number} [options.nowMs=Date.now()] Current epoch-ms clock for expiration evaluation.
 * @returns {Object} Canonical residency record.
 */
export function classifyOllamaRoleResidency({
    role,
    provider              = 'ollama',
    model,
    runningModels,
    requiredContextLength = null,
    observedAt,
    nowMs                 = Date.now()
}) {
    const normalizedRequired = Number.isFinite(requiredContextLength) && requiredContextLength > 0
        ? requiredContextLength
        : null;

    if (typeof model !== 'string' || model.trim() === '') {
        return buildResidencyRecord({
            role,
            provider,
            model                : model ?? null,
            state                : 'unknown',
            requiredContextLength: normalizedRequired,
            observedAt,
            adapter              : 'ollama',
            reason               : `configured ${role} model is empty`
        })
    }

    const
        rows    = Array.isArray(runningModels) ? runningModels : [],
        matches = rows.filter(row => {
            if (!row || typeof row.id !== 'string') {
                return false
            }

            return row.id === model || (!model.includes(':') && row.id === `${model}:latest`)
        });

    if (matches.length === 0) {
        return buildResidencyRecord({
            role,
            provider,
            model,
            state                : 'missing',
            requiredContextLength: normalizedRequired,
            observedAt,
            adapter              : 'ollama',
            reason               : `${role} model '${model}' is not running in Ollama`
        })
    }

    if (matches.length > 1) {
        return buildResidencyRecord({
            role,
            provider,
            model,
            state                : 'unknown',
            requiredContextLength: normalizedRequired,
            observedAt,
            adapter              : 'ollama',
            reason               : 'conflicting-loaded-rows'
        })
    }

    const
        match            = matches[0],
        contextLength    = Number.isFinite(match.contextLength) ? match.contextLength : null,
        expiresAt        = typeof match.expiresAt === 'string' && match.expiresAt.trim() ? match.expiresAt : null,
        expiresAtMs      = expiresAt ? Date.parse(expiresAt) : NaN,
        isPinnedSentinel = Boolean(
            expiresAt && (
                expiresAt.startsWith('0001-') ||
                (Number.isFinite(expiresAtMs) && (expiresAtMs <= 0 || expiresAtMs - nowMs > OLLAMA_PINNED_HORIZON_MS))
            )
        );

    if (!isPinnedSentinel && Number.isFinite(expiresAtMs) && expiresAtMs > 0 && expiresAtMs <= nowMs) {
        return buildResidencyRecord({
            role,
            provider,
            model,
            state                : 'missing',
            requiredContextLength: normalizedRequired,
            observedAt,
            adapter              : 'ollama',
            pinned               : false,
            expiresAt,
            reason               : 'ollama-keep-alive-expired'
        })
    }

    if (normalizedRequired !== null && Number.isFinite(contextLength) && contextLength < normalizedRequired) {
        return buildResidencyRecord({
            role,
            provider,
            model,
            state                : 'mis-shaped',
            contextLength,
            requiredContextLength: normalizedRequired,
            observedAt,
            adapter              : 'ollama',
            pinned               : isPinnedSentinel ? true : (Number.isFinite(expiresAtMs) ? false : null),
            expiresAt,
            reason               : `${role} model '${model}' running contextLength ${contextLength} < required ${normalizedRequired}`
        })
    }

    if (!isPinnedSentinel && Number.isFinite(expiresAtMs) && expiresAtMs > nowMs &&
        (expiresAtMs - nowMs <= OLLAMA_PINNED_HORIZON_MS)
    ) {
        return buildResidencyRecord({
            role,
            provider,
            model,
            state                : 'transient',
            contextLength,
            requiredContextLength: normalizedRequired,
            observedAt,
            adapter              : 'ollama',
            pinned               : false,
            expiresAt,
            reason               : `${role} model '${model}' running with expiring keep_alive (${expiresAt})`
        })
    }

    return buildResidencyRecord({
        role,
        provider,
        model,
        state                : 'resident',
        contextLength,
        requiredContextLength: normalizedRequired,
        observedAt,
        adapter              : 'ollama',
        pinned               : isPinnedSentinel ? true : null,
        expiresAt
    })
}

/**
 * @summary Classifies one role's residency for an external or generic OpenAI-compatible provider.
 * @param {Object} options
 * @param {'chat'|'embedding'} options.role Role name.
 * @param {String} options.provider Active provider selector.
 * @param {String|null} options.model Configured model identifier.
 * @param {Boolean} [options.available=true] Whether the external endpoint was reachable.
 * @param {String|null} [options.error=null] Probe error description when unreachable.
 * @param {String|null} options.observedAt ISO observation timestamp.
 * @returns {Object} Canonical residency record.
 */
export function classifyExternalRoleResidency({
    role,
    provider,
    model,
    available = true,
    error     = null,
    observedAt
}) {
    if (error || available === false) {
        return buildResidencyRecord({
            role,
            provider,
            model,
            state  : 'unknown',
            observedAt,
            adapter: 'external',
            reason : error || 'provider endpoint unreachable'
        })
    }

    return buildResidencyRecord({
        role,
        provider,
        model,
        state  : 'external',
        observedAt,
        adapter: 'external'
    })
}

/**
 * @summary Probes Ollama `/api/ps` once for a host and returns normalized running models or an error.
 * @probeDisposition intervention (abort-in-flight)
 * @param {Object} options
 * @param {String} options.host Ollama base URL.
 * @param {Number} options.timeoutMs Request deadline in ms.
 * @param {Function} options.fetchFn Fetch implementation.
 * @returns {Promise<{kind: 'ollama', runningModels: Array<Object>}|{kind: 'error', reason: String}>}
 */
async function probeOllamaHost({host, timeoutMs, fetchFn}) {
    try {
        const
            url      = `${host.replace(/\/+$/, '')}/api/ps`,
            response = await fetchFn(url, {
                method: 'GET',
                signal: AbortSignal.timeout(timeoutMs)
            });

        if (!response.ok) {
            return {kind: 'error', reason: `Ollama /api/ps returned HTTP ${response.status}`}
        }

        const runningModels = parseOllamaPsModels(await response.json());

        if (!runningModels) {
            return {kind: 'error', reason: 'Ollama /api/ps returned invalid payload'}
        }

        return {kind: 'ollama', runningModels}
    } catch (error) {
        return {kind: 'error', reason: error?.message || String(error)}
    }
}

/**
 * @summary Probes an OpenAI-compatible host once, separating LM Studio residency from external endpoints.
 * @probeDisposition intervention (abort-in-flight)
 * @param {Object} options
 * @param {String} options.host OpenAI-compatible base URL.
 * @param {String|null} [options.apiKey=null] Optional bearer token.
 * @param {Number} options.timeoutMs Request deadline in ms.
 * @param {Function} options.fetchFn Fetch implementation.
 * @param {Function|null} [options.fetchLmsLoadedModelsFn=null] Optional local `lms ps` probe seam.
 * @returns {Promise<{kind: 'lm-studio', loadedModels: Array<Object>}|{kind: 'external'}|{kind: 'error', reason: String}>}
 */
async function probeOpenAiCompatibleHost({host, apiKey, timeoutMs, fetchFn, fetchLmsLoadedModelsFn}) {
    let parsedUrl;

    try {
        parsedUrl = new URL(host)
    } catch {
        return {kind: 'error', reason: `Invalid openAiCompatible host URL: ${host}`}
    }

    const
        baseOrigin  = parsedUrl.origin,
        isRootPath  = parsedUrl.pathname === '/' || parsedUrl.pathname === '',
        isLoopback  = isLoopbackHostname(parsedUrl.hostname),
        trimmedHost = host.replace(/\/+$/, ''),
        headers     = apiKey ? {authorization: `Bearer ${apiKey}`} : undefined,
        requestInit = () => ({
            method: 'GET',
            ...(headers ? {headers} : {}),
            signal: AbortSignal.timeout(timeoutMs)
        });

    // Enrich confirmed loopback LM Studio rows with `lms ps --json` TTL metadata only when the CLI
    // inventory reconciles 1:1 with the configured endpoint's HTTP rows. Membership and shape stay
    // bound to the configured HTTP endpoint so a disagreeing CLI never marks a model missing/resident.
    const maybeEnrichLoopbackLms = async httpLoadedModels => {
        if (!isLoopback || typeof fetchLmsLoadedModelsFn !== 'function' ||
            !Array.isArray(httpLoadedModels) || httpLoadedModels.length === 0
        ) {
            return httpLoadedModels
        }

        try {
            const cliRows = await fetchLmsLoadedModelsFn({host: baseOrigin, timeoutMs});

            return reconcileLoopbackLmsCliPinMetadata(httpLoadedModels, cliRows)
        } catch {
            // Containerized or CLI-less hosts fall back cleanly to the HTTP rows already read.
        }

        return httpLoadedModels
    };

    try {
        if (isRootPath) {
            const v1Response = await fetchFn(`${baseOrigin}/api/v1/models`, requestInit());

            if (v1Response.ok) {
                const loadedModels = parseLmStudioV1Models(await v1Response.json());

                if (loadedModels !== null) {
                    return {kind: 'lm-studio', loadedModels: await maybeEnrichLoopbackLms(loadedModels)}
                }
            } else if (!LM_STUDIO_HTTP_FALLBACK_STATUSES.has(v1Response.status)) {
                return {kind: 'error', reason: `LM Studio /api/v1/models returned HTTP ${v1Response.status}`}
            }

            const v0Response = await fetchFn(`${baseOrigin}/api/v0/models`, requestInit());

            if (v0Response.ok) {
                const loadedModels = parseLmStudioV0Models(await v0Response.json());

                if (loadedModels !== null) {
                    return {kind: 'lm-studio', loadedModels: await maybeEnrichLoopbackLms(loadedModels)}
                }
            } else if (!LM_STUDIO_HTTP_FALLBACK_STATUSES.has(v0Response.status)) {
                return {kind: 'error', reason: `LM Studio /api/v0/models returned HTTP ${v0Response.status}`}
            }
        }

        const genericResponse = await fetchFn(`${trimmedHost}/v1/models`, requestInit());

        if (genericResponse.ok) {
            return {kind: 'external'}
        }

        return {kind: 'error', reason: `OpenAI-compatible /v1/models returned HTTP ${genericResponse.status}`}
    } catch (error) {
        return {kind: 'error', reason: error?.message || String(error)}
    }
}

/**
 * @summary Observes live residency for both configured model roles (`chat` and `embedding`).
 * @probeDisposition intervention (abort-in-flight)
 *
 * Deduplicates endpoint probes per unique `(provider, host)` pair within one snapshot cycle so a
 * shared LM Studio or Ollama host answers once for both roles. Generic OpenAI-compatible hosts
 * that lack LM Studio residency surfaces classify as `'external'`, never `'resident'`.
 *
 * @param {Object} options
 * @param {{chat: Object, embedding: Object}} options.roles Resolved role specs from {@link resolveConfiguredRoleSpecs}.
 * @param {Number} options.timeoutMs HTTP / CLI probe timeout in milliseconds.
 * @param {Function} [options.fetchFn=fetch] Fetch implementation for deterministic tests.
 * @param {Function|null} [options.fetchLmsLoadedModelsFn=null] Optional `lms ps` probe seam.
 * @param {Function|Number|Date|String} [options.now=Date.now] Clock source or timestamp.
 * @returns {Promise<{schemaVersion: Number, recordType: String, observedAt: String, roles: {chat: Object, embedding: Object}}>}
 */
export async function observeProviderRoleResidency({
    roles,
    timeoutMs,
    fetchFn                = fetch,
    fetchLmsLoadedModelsFn = null,
    now                    = Date.now
}) {
    const
        {nowMs, observedAt} = resolveInstant(now),
        probeCache          = new Map();

    const getCachedProbe = (key, factory) => {
        if (!probeCache.has(key)) {
            probeCache.set(key, factory())
        }

        return probeCache.get(key)
    };

    const observeRole = async (roleName, spec) => {
        if (!spec || typeof spec !== 'object') {
            return buildResidencyRecord({
                role  : roleName,
                state : 'unknown',
                observedAt,
                reason: `missing role specification for '${roleName}'`
            })
        }

        const {provider, host, model, requiredContextLength, apiKey, apiKeyError} = spec;

        if (provider === 'gemini') {
            return classifyExternalRoleResidency({
                role     : roleName,
                provider,
                model,
                available: true,
                observedAt
            })
        }

        if (provider === 'ollama') {
            if (!host) {
                return buildResidencyRecord({
                    role   : roleName,
                    provider,
                    model,
                    state  : 'unknown',
                    requiredContextLength,
                    observedAt,
                    adapter: 'ollama',
                    reason : 'ollama host is unconfigured'
                })
            }

            const probe = await getCachedProbe(
                `ollama::${host}`,
                () => probeOllamaHost({host, timeoutMs, fetchFn})
            );

            if (probe.kind === 'error') {
                return buildResidencyRecord({
                    role   : roleName,
                    provider,
                    model,
                    state  : 'unknown',
                    requiredContextLength,
                    observedAt,
                    adapter: 'ollama',
                    reason : probe.reason
                })
            }

            return classifyOllamaRoleResidency({
                role         : roleName,
                provider,
                model,
                runningModels: probe.runningModels,
                requiredContextLength,
                observedAt,
                nowMs
            })
        }

        if (provider === 'openAiCompatible') {
            if (!host) {
                return buildResidencyRecord({
                    role   : roleName,
                    provider,
                    model,
                    state  : 'unknown',
                    requiredContextLength,
                    observedAt,
                    adapter: 'openAiCompatible',
                    reason : 'openAiCompatible host is unconfigured'
                })
            }

            if (apiKeyError) {
                return buildResidencyRecord({
                    role   : roleName,
                    provider,
                    model,
                    state  : 'unknown',
                    requiredContextLength,
                    observedAt,
                    adapter: 'openAiCompatible',
                    reason : apiKeyError
                })
            }

            const probe = await getCachedProbe(
                `openAiCompatible::${host}`,
                () => probeOpenAiCompatibleHost({host, apiKey, timeoutMs, fetchFn, fetchLmsLoadedModelsFn})
            );

            if (probe.kind === 'lm-studio') {
                return classifyLmStudioRoleResidency({
                    role        : roleName,
                    provider,
                    model,
                    loadedModels: probe.loadedModels,
                    requiredContextLength,
                    observedAt
                })
            }

            if (probe.kind === 'external') {
                return classifyExternalRoleResidency({
                    role     : roleName,
                    provider,
                    model,
                    available: true,
                    observedAt
                })
            }

            return buildResidencyRecord({
                role   : roleName,
                provider,
                model,
                state  : 'unknown',
                requiredContextLength,
                observedAt,
                adapter: 'openAiCompatible',
                reason : probe.reason
            })
        }

        return buildResidencyRecord({
            role  : roleName,
            provider,
            model,
            state : 'unknown',
            requiredContextLength,
            observedAt,
            reason: `Unsupported ${roleName} provider '${provider}'`
        })
    };

    const [chat, embedding] = await Promise.all([
        observeRole('chat', roles?.chat),
        observeRole('embedding', roles?.embedding)
    ]);

    return {
        schemaVersion: 1,
        recordType   : 'provider-role-residency',
        observedAt,
        roles        : {chat, embedding}
    }
}

/**
 * @summary Builds an unconfirmed `unknown` residency record when the snapshot or role is unavailable/stale.
 * @param {Object} options
 * @param {'chat'|'embedding'} options.role Role name.
 * @param {Object|null} options.providerBlock Existing `payload.providers.<summary|embedding>` block.
 * @param {String} options.reason Diagnostic reason for the `unknown` classification.
 * @returns {Object} Canonical residency record with `state: 'unknown'`.
 */
function buildFallbackUnknownRecord({role, providerBlock, reason}) {
    return buildResidencyRecord({
        role,
        provider: providerBlock?.active ?? providerBlock?.provider ?? null,
        model   : providerBlock?.model ?? null,
        state   : 'unknown',
        reason
    })
}

/**
 * @summary Folds the deployment snapshot's `providerRoleResidency` section into a Memory Core healthcheck payload.
 *
 * Attaches `residency` onto `payload.providers.embedding`, `payload.providers.summary`, and
 * `payload.providers.chat` (using `unknown` — never `resident` — when the snapshot or role is
 * missing, stale, or unavailable). Degrades `payload.status` and records an advisory only when the
 * snapshot is `available` and a fresh role record reports `missing` or `mis-shaped`.
 *
 * @param {Object} options
 * @param {Object} options.payload Health payload (mutated: `providers`, `status`, `details`, `posture`/`advisories`).
 * @param {Object|null} options.inspection `readDeploymentStateSnapshot()` result, or `null`.
 * @param {Number} [options.now=Date.now()] Current epoch-ms clock for record freshness.
 * @param {Number} [options.staleAfterMs=0] Maximum allowed age of `record.observedAt` (`<= 0` skips age check).
 * @param {Function|null} [options.noteAdvisory=null] Advisory callback `(payload, advisory) => void`.
 * @param {String} [options.allFeaturesOperationalDetail='All features are operational'] All-clear detail string to strip on degradation.
 * @returns {{state: String, roles: {chat: String, embedding: String}}}
 */
export function foldProviderRoleResidency({
    payload,
    inspection,
    now                          = Date.now(),
    staleAfterMs                 = 0,
    noteAdvisory                 = null,
    allFeaturesOperationalDetail = 'All features are operational'
}) {
    const
        snapshotAvailable = inspection?.ok === true && inspection?.status === 'available',
        section           = snapshotAvailable ? (inspection.snapshot?.providerRoleResidency ?? null) : null,
        providers         = payload.providers && typeof payload.providers === 'object' ? {...payload.providers} : {},
        summaryBlock      = providers.summary && typeof providers.summary === 'object' ? providers.summary : null,
        embeddingBlock    = providers.embedding && typeof providers.embedding === 'object' ? providers.embedding : null;

    const unavailableReason = !inspection || inspection.status === 'unavailable'
        ? (inspection?.reason || 'deployment-snapshot-unavailable')
        : (inspection.status !== 'available'
            ? (inspection.reason || `deployment-snapshot-${inspection.status}`)
            : (!section ? 'provider-role-residency-absent' : null));

    const resolveRoleRecord = (role, providerBlock) => {
        if (unavailableReason) {
            return buildFallbackUnknownRecord({role, providerBlock, reason: unavailableReason})
        }

        const rawRecord = section?.roles?.[role];

        if (!rawRecord || typeof rawRecord !== 'object') {
            return buildFallbackUnknownRecord({role, providerBlock, reason: 'provider-role-residency-role-missing'})
        }

        if (!PROVIDER_ROLE_RESIDENCY_STATES.includes(rawRecord.state)) {
            return buildFallbackUnknownRecord({role, providerBlock, reason: 'provider-role-residency-invalid-state'})
        }

        const observedAtMs = typeof rawRecord.observedAt === 'string' ? Date.parse(rawRecord.observedAt) : NaN;

        if (!Number.isFinite(observedAtMs) || (staleAfterMs > 0 && now - observedAtMs > staleAfterMs)) {
            return buildFallbackUnknownRecord({role, providerBlock, reason: 'provider-role-residency-stale'})
        }

        const
            liveProvider = typeof providerBlock?.active === 'string' && providerBlock.active.trim()
                ? providerBlock.active.trim()
                : (typeof providerBlock?.provider === 'string' && providerBlock.provider.trim()
                    ? providerBlock.provider.trim()
                    : null),
            liveModel    = typeof providerBlock?.model === 'string' && providerBlock.model.trim()
                ? providerBlock.model.trim()
                : null,
            snapProvider = typeof rawRecord.provider === 'string' && rawRecord.provider.trim()
                ? rawRecord.provider.trim()
                : null,
            snapModel    = typeof rawRecord.model === 'string' && rawRecord.model.trim()
                ? rawRecord.model.trim()
                : null;

        if (liveProvider && snapProvider !== liveProvider) {
            return buildFallbackUnknownRecord({role, providerBlock, reason: 'provider-role-residency-provider-mismatch'})
        }

        if (liveModel && snapModel !== liveModel) {
            return buildFallbackUnknownRecord({role, providerBlock, reason: 'provider-role-residency-model-mismatch'})
        }

        return {
            ...rawRecord,
            fresh: true
        }
    };

    const
        rawChat      = resolveRoleRecord('chat', summaryBlock),
        rawEmbedding = resolveRoleRecord('embedding', embeddingBlock),
        chatFresh    = rawChat.fresh === true,
        embedFresh   = rawEmbedding.fresh === true;

    delete rawChat.fresh;
    delete rawEmbedding.fresh;

    const
        chatRecord      = rawChat,
        embeddingRecord = rawEmbedding;

    providers.embedding = {...(embeddingBlock || {}), residency: embeddingRecord};
    providers.summary   = {...(summaryBlock || {}), residency: chatRecord};
    providers.chat      = {...(summaryBlock || {}), residency: chatRecord};
    payload.providers   = providers;

    const degradedRoles = [];

    if (snapshotAvailable) {
        if (chatFresh && (chatRecord.state === 'missing' || chatRecord.state === 'mis-shaped')) {
            degradedRoles.push(chatRecord)
        }
        if (embedFresh && (embeddingRecord.state === 'missing' || embeddingRecord.state === 'mis-shaped')) {
            degradedRoles.push(embeddingRecord)
        }
    }

    if (degradedRoles.length > 0) {
        payload.status  = payload.status === 'unhealthy' ? 'unhealthy' : 'degraded';
        payload.details = (Array.isArray(payload.details) ? payload.details : [])
            .filter(detail => detail !== allFeaturesOperationalDetail);

        for (const rec of degradedRoles) {
            const reasonSuffix = rec.reason ? `: ${rec.reason}` : '';
            payload.details.push(
                `Provider role '${rec.role}' (${rec.provider || 'unknown'}:${rec.model || 'unknown'}) ` +
                `residency is ${rec.state}${reasonSuffix}.`
            )
        }

        noteAdvisory?.(payload, {
            axis : 'providerResidency',
            state: 'degraded',
            roles: degradedRoles.map(rec => ({
                role    : rec.role,
                provider: rec.provider ?? null,
                model   : rec.model ?? null,
                state   : rec.state,
                reason  : rec.reason ?? null
            }))
        })
    }

    let state;

    if (!inspection || inspection.status === 'unavailable') {
        state = 'snapshot-unavailable'
    } else if (inspection.status !== 'available') {
        state = `snapshot-${inspection.status}`
    } else if (!section) {
        state = 'absent'
    } else if (degradedRoles.length > 0) {
        state = 'consumed-degraded'
    } else if (!chatFresh && !embedFresh) {
        state = 'receipt-stale'
    } else {
        state = 'consumed-clear'
    }

    return {
        state,
        roles: {
            chat     : chatRecord.state,
            embedding: embeddingRecord.state
        }
    }
}
