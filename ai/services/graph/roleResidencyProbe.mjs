import AiConfig                         from '../../config.mjs';
import {
    fetchLmsLoadedModels,
    satisfiesRequiredModelId
}                                       from './providerReadinessHelper.mjs';
import {readSecretCarrier}              from '../shared/secretCarrier.mjs';

/**
 * @module ai/services/graph/roleResidencyProbe
 * @summary Per-role model residency observation across LM Studio, native Ollama, and remote hosts.
 *
 * Residency is observed per configured logical model role (`chat`, `embedding`, plus `graph` when
 * separately configured/resolved) against each role's own configured provider endpoint — keyed by
 * role, never gated on Docker Compose service enumeration.
 *
 * One dedicated adapter owns each provider kind, and `/v1/models` is never treated as residency:
 * - **LM Studio:** observes loaded instances, loaded context shape (`contextLength` vs
 *   `requiredContextLength`), and pinned vs TTL (`resident` | `transient` | `missing` | `mis-shaped`).
 * - **Ollama:** observes `/api/ps` loaded rows, context length, and `expires_at` / `keep_alive`
 *   pinning (`resident` | `transient` | `missing` | `mis-shaped`).
 * - **Remote / hosted (Gemini or remote OpenAI-compatible host):** classifies as `external`
 *   (availability only, not local residency).
 * - **Probe failure / unreachable / malformed response:** classifies as `unknown` with the probe
 *   error, never `resident`.
 */

/**
 * Valid per-role residency state vocabulary.
 * @type {ReadonlyArray<String>}
 */
export const ROLE_RESIDENCY_STATES = Object.freeze([
    'resident',
    'transient',
    'missing',
    'mis-shaped',
    'external',
    'unknown'
]);

/**
 * Residency states that represent a serving impairment for a configured model role.
 * @type {ReadonlySet<String>}
 */
export const ROLE_RESIDENCY_DEGRADING_STATES = Object.freeze(new Set([
    'missing',
    'mis-shaped'
]));

const
    LOOPBACK_HOSTNAMES       = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0']),
    LOCAL_BRIDGE_HOSTNAMES   = new Set(['host.docker.internal', 'gateway.docker.internal']),
    OLLAMA_PINNED_HORIZON_MS = 10 * 365 * 24 * 60 * 60 * 1000,
    TTL_POSITIVE_FIELDS      = Object.freeze([
        'ttlMs',
        'ttl',
        'remainingTtlMs',
        'remainingTtlSeconds',
        'idleTtlMs',
        'idleTtlSeconds'
    ]),
    EXPIRY_FIELDS            = Object.freeze(['expiresAt', 'expires_at']),
    CONTEXT_LENGTH_FIELDS    = Object.freeze([
        'contextLength',
        'loaded_context_length',
        'loadedContextLength',
        'context_length',
        'context',
        'contextWindow',
        'context_window',
        'n_ctx',
        'num_ctx'
    ]),
    PARALLEL_FIELDS          = Object.freeze([
        'parallel',
        'parallelism',
        'slots',
        'numParallel',
        'num_parallel'
    ]);

/**
 * @summary Parses a positive finite numeric value from numbers or numeric strings.
 * @param {*} value Candidate numeric input.
 * @returns {Number|null}
 */
function toPositiveFiniteNumber(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) && value > 0 ? value : null;
    }

    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }

    return null;
}

/**
 * @summary Parses any finite numeric value from numbers or numeric strings.
 * @param {*} value Candidate numeric input.
 * @returns {Number|null}
 */
function toFiniteNumber(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }

    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }

    return null;
}

/**
 * @summary Strips IPv6 brackets and lowercases a parsed URL hostname.
 * @param {String} host Endpoint URL string.
 * @returns {String|null}
 */
function extractHostname(host) {
    if (typeof host !== 'string' || !host.trim()) {
        return null;
    }

    try {
        return new URL(host).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    } catch {
        return null;
    }
}

/**
 * @summary Returns true when a hostname belongs to RFC1918 private IPv4 address space.
 * @param {String} hostname Lowercased hostname.
 * @returns {Boolean}
 */
function isPrivateIpv4(hostname) {
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) {
        return true;
    }
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)) {
        return true;
    }

    const match = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(hostname);
    if (match) {
        const octet = Number(match[1]);
        return octet >= 16 && octet <= 31;
    }

    return false;
}

/**
 * @summary Reports whether a provider endpoint URL targets a loopback address on this host.
 * @param {String|null|undefined} host Provider endpoint URL.
 * @returns {Boolean}
 */
export function isLoopbackProviderHost(host) {
    const hostname = extractHostname(host);

    if (!hostname) {
        return false;
    }

    return LOOPBACK_HOSTNAMES.has(hostname) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/**
 * @summary Reports whether a provider endpoint URL targets a local or in-plane runtime host.
 *
 * Loopback addresses, Docker host bridges (`host.docker.internal`), private RFC1918 addresses,
 * `.local` / `.internal` hostnames, and single-label Compose service DNS names are local/in-plane
 * runtimes whose model residency is observable. Public hosted domains (e.g. `api.openai.com`,
 * `openrouter.ai`, `generativelanguage.googleapis.com`) classify as remote (`external`).
 *
 * @param {String|null|undefined} host Provider endpoint URL.
 * @returns {Boolean}
 */
export function isLocalProviderHost(host) {
    const hostname = extractHostname(host);

    if (!hostname) {
        return false;
    }

    if (
        isLoopbackProviderHost(host) ||
        LOCAL_BRIDGE_HOSTNAMES.has(hostname) ||
        isPrivateIpv4(hostname) ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal')
    ) {
        return true;
    }

    // Single-label Compose service DNS (e.g. `http://local-model:11434`, `http://embedding-model:8080`).
    return !hostname.includes('.') && !hostname.includes(':');
}

/**
 * @summary Resolves one logical role descriptor from an AiConfig-shaped configuration object.
 * @param {Object} source AiConfig-shaped object.
 * @param {'chat'|'embedding'|'graph'} role Logical role key.
 * @param {String|null|undefined} provider Configured provider selector for this role.
 * @returns {Object}
 */
function buildRoleSpec(source, role, provider) {
    const
        isEmbedding        = role === 'embedding',
        localRoleConfig    = isEmbedding ? source.localModels?.embedding : source.localModels?.chat,
        configuredContext  = toPositiveFiniteNumber(localRoleConfig?.contextLimitTokens),
        configuredParallel = toPositiveFiniteNumber(localRoleConfig?.parallel);

    if (provider === 'openAiCompatible') {
        const
            host                  = source.openAiCompatible?.host || null,
            model                 = (isEmbedding ? source.openAiCompatible?.embeddingModel : source.openAiCompatible?.model) || null,
            local                 = isLocalProviderHost(host),
            requiredContextLength = local ? configuredContext : null;

        return {
            role,
            provider,
            providerKind    : local ? 'lm-studio' : 'remote',
            host,
            model,
            requiredContextLength,
            requiredParallel: local ? configuredParallel : null
        };
    }

    if (provider === 'ollama') {
        const
            host  = source.ollama?.host || null,
            model = (isEmbedding ? source.ollama?.embeddingModel : source.ollama?.model) || null;

        return {
            role,
            provider,
            providerKind         : 'ollama',
            host,
            model,
            requiredContextLength: configuredContext,
            keepAlive            : source.ollama?.keep_alive
        };
    }

    if (provider === 'gemini') {
        return {
            role,
            provider,
            providerKind         : 'remote',
            host                 : null,
            model                : (isEmbedding ? source.embeddingModel : source.modelName) || null,
            requiredContextLength: null
        };
    }

    return {
        role,
        provider             : provider || 'unknown',
        providerKind         : 'unsupported',
        host                 : null,
        model                : null,
        requiredContextLength: null
    };
}

/**
 * @summary Resolves all configured logical model roles (`chat`, `embedding`, and `graph` if
 * separately configured/resolved) from an AiConfig-shaped configuration object.
 *
 * `graph` is included only when `graphProvider` is configured and resolves to a distinct
 * `(provider, host, model)` tuple from `chat`, preventing redundant duplicate role records when
 * chat and graph share one route while guaranteeing independent observation on split configurations
 * (e.g. Gemini chat + local Ollama graph).
 *
 * @param {Object} [config] AiConfig-shaped source; defaults to the live `AiConfig` SSOT.
 * @returns {Object[]} Ordered array of resolved role specifications.
 */
export function resolveConfiguredModelRoles(config) {
    const
        source    = config === undefined ? AiConfig : config,
        chat      = buildRoleSpec(source, 'chat', source.modelProvider),
        embedding = buildRoleSpec(source, 'embedding', source.embeddingProvider),
        roles     = [chat, embedding];

    if (typeof source.graphProvider === 'string' && source.graphProvider.trim() !== '') {
        const graph = buildRoleSpec(source, 'graph', source.graphProvider);

        if (
            graph.provider !== chat.provider ||
            graph.host !== chat.host ||
            graph.model !== chat.model
        ) {
            roles.push(graph);
        }
    }

    return roles;
}

/**
 * @summary Creates a canonical per-role residency record.
 * @param {Object} fields Record fields.
 * @returns {Object}
 */
function createResidencyRecord({
    role,
    provider,
    model = null,
    state,
    contextLength = null,
    requiredContextLength = null,
    observedAt,
    error,
    detail
}) {
    return {
        role,
        provider             : provider ?? 'unknown',
        model                : model ?? null,
        state,
        contextLength        : Number.isFinite(contextLength) ? contextLength : null,
        requiredContextLength: Number.isFinite(requiredContextLength) ? requiredContextLength : null,
        observedAt,
        ...(error  ? {error}  : {}),
        ...(detail ? {detail} : {})
    };
}

/**
 * @summary Reads the first finite positive numeric field from a row across known aliases.
 * @param {Object} row Candidate provider row.
 * @param {ReadonlyArray<String>} keys Candidate field names.
 * @returns {Number|null}
 */
function readPositiveNumericField(row, keys) {
    for (const key of keys) {
        if (!Object.hasOwn(row || {}, key)) {
            continue;
        }
        const parsed = toPositiveFiniteNumber(row[key]);
        if (parsed !== null) {
            return parsed;
        }
    }

    return null;
}

/**
 * @summary Classifies whether an LM Studio loaded row carries a finite idle TTL or is pinned.
 * @param {Object} row Normalized LM Studio loaded row.
 * @param {Number} observedAt Epoch ms observation timestamp.
 * @returns {{pinned: Boolean, detail: String|null}}
 */
function classifyLmStudioPinning(row, observedAt) {
    if (row?.pinned === false) {
        return {pinned: false, detail: 'LM Studio loaded instance is not pinned (transient residency).'};
    }

    for (const key of TTL_POSITIVE_FIELDS) {
        if (!Object.hasOwn(row || {}, key)) {
            continue;
        }

        const raw = row[key];
        if (raw === null || raw === undefined || raw === '') {
            continue;
        }

        const numeric = toFiniteNumber(raw);
        if (numeric !== null) {
            if (numeric > 0) {
                return {pinned: false, detail: `LM Studio loaded instance has active TTL (${key}=${numeric}).`};
            }
            continue;
        }

        const text = String(raw).trim().toLowerCase();
        if (text && !['none', 'infinite', 'never', 'pinned', 'null', 'false'].includes(text)) {
            return {pinned: false, detail: `LM Studio loaded instance has active TTL (${key}=${raw}).`};
        }
    }

    for (const key of EXPIRY_FIELDS) {
        if (!Object.hasOwn(row || {}, key) || row[key] === null || row[key] === undefined || row[key] === '') {
            continue;
        }

        const expiry = classifyExpiryTimestamp(row[key], observedAt);
        if (expiry.status === 'expiring' || expiry.status === 'expired') {
            return {pinned: false, detail: `LM Studio loaded instance expires (${key}=${row[key]}).`};
        }
    }

    return {pinned: true, detail: null};
}

/**
 * @summary Normalizes LM Studio loaded-model rows from `lms ps --json`, `/api/v0/models`, or `/api/v1/models`.
 *
 * Rows carrying an explicit `state` field (LM Studio `/api/v0/models`) are filtered strictly to
 * `state === 'loaded'` so downloaded-but-unloaded models never read as resident. Rows from
 * `lms ps --json` carry only loaded instances and omit `state`.
 *
 * @param {Object[]|Object} payload Parsed LM Studio residency payload.
 * @returns {Object[]} Normalized loaded model rows.
 */
export function parseLmStudioLoadedModels(payload) {
    if (!payload || typeof payload !== 'object') {
        throw new TypeError('LM Studio residency payload must be an array or object');
    }

    const rawRows = Array.isArray(payload)
        ? payload
        : Array.isArray(payload.models)
            ? payload.models
            : Array.isArray(payload.data)
                ? payload.data
                : Array.isArray(payload.loadedModels)
                    ? payload.loadedModels
                    : null;

    if (!rawRows) {
        throw new TypeError('LM Studio residency payload returned an invalid model envelope');
    }

    const loaded = [];

    for (const row of rawRows) {
        if (!row || typeof row !== 'object') {
            continue;
        }

        // LM Studio v1 `/api/v1/models` exposes active instances under `loaded_instances[]`.
        if (Array.isArray(row.loaded_instances)) {
            for (const instance of row.loaded_instances) {
                const instanceId = instance?.id || instance?.identifier || row.key || row.id;
                if (!instanceId || typeof instanceId !== 'string') {
                    continue;
                }

                loaded.push({
                    id           : instanceId,
                    contextLength: readPositiveNumericField(instance?.config || instance, CONTEXT_LENGTH_FIELDS),
                    parallel     : readPositiveNumericField(instance?.config || instance, PARALLEL_FIELDS),
                    ttlMs        : instance?.ttlMs ?? instance?.ttl ?? instance?.config?.ttl ?? null,
                    expiresAt    : instance?.expiresAt ?? instance?.expires_at ?? null,
                    pinned       : instance?.pinned
                });
            }
            continue;
        }

        // LM Studio v0 `/api/v0/models` lists both loaded and not-loaded models; only loaded counts.
        if (typeof row.state === 'string' && row.state.toLowerCase() !== 'loaded') {
            continue;
        }

        const id = row.id || row.identifier || row.model || row.name;
        if (!id || typeof id !== 'string') {
            continue;
        }

        const normalized = {
            id,
            contextLength: readPositiveNumericField(row, CONTEXT_LENGTH_FIELDS),
            parallel     : readPositiveNumericField(row, PARALLEL_FIELDS),
            pinned       : row.pinned
        };

        for (const key of [...TTL_POSITIVE_FIELDS, ...EXPIRY_FIELDS]) {
            if (Object.hasOwn(row, key)) {
                normalized[key] = row[key];
            }
        }

        loaded.push(normalized);
    }

    return loaded;
}

/**
 * @summary Fetches loaded LM Studio models over native HTTP (`GET /api/v0/models`), never `/v1/models`.
 * @probeDisposition intervention (abort-in-flight)
 * @param {Object} options
 * @param {String} options.host LM Studio base URL.
 * @param {Number} options.timeoutMs HTTP deadline in ms.
 * @param {String|null} [options.apiKey=null] Optional bearer token.
 * @param {Function} [options.fetchFn=fetch] Injectable fetch implementation for tests.
 * @returns {Promise<Object[]>} Normalized loaded model rows.
 */
export async function fetchLmStudioHttpLoadedModels({
    host,
    timeoutMs,
    apiKey  = null,
    fetchFn = fetch
} = {}) {
    if (!host) {
        throw new TypeError('fetchLmStudioHttpLoadedModels: host is required');
    }
    if (typeof timeoutMs !== 'number') {
        throw new TypeError('fetchLmStudioHttpLoadedModels: timeoutMs is required');
    }

    const
        url      = `${host.replace(/\/+$/, '')}/api/v0/models`,
        response = await fetchFn(url, {
            method: 'GET',
            ...(apiKey ? {headers: {authorization: `Bearer ${apiKey}`}} : {}),
            signal: AbortSignal.timeout(timeoutMs)
        });

    if (!response?.ok) {
        const text = typeof response?.text === 'function' ? await response.text() : '';
        throw new Error(`LM Studio /api/v0/models probe failed: HTTP ${response?.status ?? 'unknown'}${text ? ` - ${text}` : ''}`);
    }

    return parseLmStudioLoadedModels(await response.json());
}

/**
 * @summary Classifies one role's LM Studio residency from normalized loaded-model rows.
 * @param {Object} options
 * @param {String} options.role Logical model role (`chat`, `embedding`, `graph`).
 * @param {String} options.model Configured exact LM Studio model identifier.
 * @param {Object[]} options.loadedModels Loaded model rows from `lms ps --json` or `/api/v0/models`.
 * @param {Number|null} [options.requiredContextLength=null] Required context window in tokens.
 * @param {Number} options.observedAt Epoch ms observation timestamp.
 * @returns {Object} Canonical role residency record.
 */
export function classifyLmStudioRoleResidency({
    role,
    model,
    loadedModels,
    requiredContextLength = null,
    observedAt
}) {
    const record = (state, extra = {}) => createResidencyRecord({
        role,
        provider: 'openAiCompatible',
        model,
        state,
        requiredContextLength,
        observedAt,
        ...extra
    });

    if (!model) {
        return record('unknown', {model: null, error: `No OpenAI-compatible model is configured for role '${role}'.`});
    }

    const
        rows    = parseLmStudioLoadedModels(loadedModels),
        matches = rows.filter(row => row.id === model);

    if (matches.length === 0) {
        return record('missing', {detail: `Model '${model}' is not loaded in LM Studio.`});
    }

    if (matches.length > 1) {
        return record('unknown', {error: `Conflicting LM Studio loaded rows for '${model}' (${matches.length} entries).`});
    }

    const
        observed       = matches[0],
        contextLength  = toPositiveFiniteNumber(observed.contextLength),
        hasContextGate = toPositiveFiniteNumber(requiredContextLength) !== null;

    if (hasContextGate && contextLength === null) {
        return record('unknown', {error: `LM Studio loaded row for '${model}' omitted contextLength metadata.`});
    }

    if (hasContextGate && contextLength < requiredContextLength) {
        return record('mis-shaped', {
            contextLength,
            detail: `Model '${model}' is loaded at contextLength ${contextLength}, below required ${requiredContextLength}.`
        });
    }

    const pinning = classifyLmStudioPinning(observed, observedAt);

    return pinning.pinned
        ? record('resident', {contextLength})
        : record('transient', {contextLength, detail: pinning.detail});
}

/**
 * @summary Classifies an Ollama `expires_at` timestamp against the observation clock.
 *
 * Go zero-time (`0001-01-01T00:00:00Z`) and far-future sentinels (`> observedAt + 10 years`,
 * such as Go's `MaxInt64` year-2262 value) represent non-expiring `keep_alive: -1` pins.
 * Any normal finite timestamp represents transient residency (either expiring soon or already
 * past expiry awaiting eviction).
 *
 * @param {String|Number|null|undefined} expiresAt Raw `expires_at` value from `/api/ps`.
 * @param {Number} observedAt Epoch ms observation timestamp.
 * @returns {{status: 'absent'|'pinned'|'expiring'|'expired'|'invalid', parsedMs: Number|null}}
 */
function classifyExpiryTimestamp(expiresAt, observedAt) {
    if (expiresAt === null || expiresAt === undefined || expiresAt === '') {
        return {status: 'absent', parsedMs: null};
    }

    const parsedMs = typeof expiresAt === 'number' ? expiresAt : Date.parse(String(expiresAt));

    if (!Number.isFinite(parsedMs)) {
        return {status: 'invalid', parsedMs: null};
    }

    if (parsedMs <= 0 || parsedMs - observedAt > OLLAMA_PINNED_HORIZON_MS) {
        return {status: 'pinned', parsedMs};
    }

    return {
        status  : parsedMs <= observedAt ? 'expired' : 'expiring',
        parsedMs
    };
}

/**
 * @summary Returns true when an Ollama `keep_alive` config value represents a finite expiration.
 * @param {*} keepAlive Configured `ollama.keep_alive` value.
 * @returns {Boolean}
 */
function isFiniteOllamaKeepAlive(keepAlive) {
    if (keepAlive === undefined || keepAlive === null || keepAlive === '') {
        return false;
    }

    if (typeof keepAlive === 'number') {
        return Number.isFinite(keepAlive) && keepAlive >= 0;
    }

    const text = String(keepAlive).trim();
    if (!text || text.startsWith('-')) {
        return false;
    }

    return true;
}

/**
 * @summary Extracts resident Ollama models (including `context_length` and `expires_at`) from `/api/ps`.
 * @param {Object} payload Parsed `/api/ps` response object.
 * @returns {Object[]} Normalized running Ollama model rows.
 */
export function parseOllamaRunningModels(payload) {
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.models)) {
        throw new TypeError('Ollama /api/ps payload must contain a models array');
    }

    const
        models = [],
        seen   = new Set();

    for (const item of payload.models) {
        const id = item?.name || item?.model || item?.id;
        if (!id || typeof id !== 'string' || seen.has(id)) {
            continue;
        }

        seen.add(id);
        models.push({
            id,
            contextLength: readPositiveNumericField(item, CONTEXT_LENGTH_FIELDS),
            expiresAt    : item?.expires_at ?? item?.expiresAt ?? null
        });
    }

    return models;
}

/**
 * @summary Fetches resident Ollama models from native `GET /api/ps`, never `/v1/models`.
 * @probeDisposition intervention (abort-in-flight)
 * @param {Object} options
 * @param {String} options.host Ollama base URL.
 * @param {Number} options.timeoutMs HTTP deadline in ms.
 * @param {Function} [options.fetchFn=fetch] Injectable fetch implementation for tests.
 * @returns {Promise<Object[]>} Normalized running Ollama model rows.
 */
export async function fetchOllamaRoleResidencyModels({
    host,
    timeoutMs,
    fetchFn = fetch
} = {}) {
    if (!host) {
        throw new TypeError('fetchOllamaRoleResidencyModels: host is required');
    }
    if (typeof timeoutMs !== 'number') {
        throw new TypeError('fetchOllamaRoleResidencyModels: timeoutMs is required');
    }

    const
        url      = new URL('/api/ps', host).toString(),
        response = await fetchFn(url, {
            method: 'GET',
            signal: AbortSignal.timeout(timeoutMs)
        });

    if (!response?.ok) {
        const text = typeof response?.text === 'function' ? await response.text() : '';
        throw new Error(`Ollama /api/ps probe failed: HTTP ${response?.status ?? 'unknown'}${text ? ` - ${text}` : ''}`);
    }

    return parseOllamaRunningModels(await response.json());
}

/**
 * @summary Classifies one role's Ollama residency from parsed `/api/ps` running-model rows.
 * @param {Object} options
 * @param {String} options.role Logical model role (`chat`, `embedding`, `graph`).
 * @param {String} options.model Configured Ollama model identifier.
 * @param {Object[]} options.runningModels Normalized rows from `parseOllamaRunningModels`.
 * @param {Number|null} [options.requiredContextLength=null] Required context window in tokens.
 * @param {*} [options.keepAlive] Configured `ollama.keep_alive` policy.
 * @param {Number} options.observedAt Epoch ms observation timestamp.
 * @returns {Object} Canonical role residency record.
 */
export function classifyOllamaRoleResidency({
    role,
    model,
    runningModels,
    requiredContextLength = null,
    keepAlive,
    observedAt
}) {
    const record = (state, extra = {}) => createResidencyRecord({
        role,
        provider: 'ollama',
        model,
        state,
        requiredContextLength,
        observedAt,
        ...extra
    });

    if (!model) {
        return record('unknown', {model: null, error: `No Ollama model is configured for role '${role}'.`});
    }

    const
        rows  = Array.isArray(runningModels) ? runningModels : parseOllamaRunningModels(runningModels),
        match = rows.find(row => satisfiesRequiredModelId(model, row?.id, 'ollama'));

    if (!match) {
        return record('missing', {detail: `Model '${model}' is not loaded in Ollama /api/ps.`});
    }

    const
        contextLength  = toPositiveFiniteNumber(match.contextLength),
        hasContextGate = toPositiveFiniteNumber(requiredContextLength) !== null;

    if (hasContextGate && contextLength !== null && contextLength < requiredContextLength) {
        return record('mis-shaped', {
            contextLength,
            detail: `Model '${model}' is loaded in Ollama at contextLength ${contextLength}, below required ${requiredContextLength}.`
        });
    }

    const expiry = classifyExpiryTimestamp(match.expiresAt, observedAt);

    if (expiry.status === 'invalid') {
        return record('unknown', {contextLength, error: `Ollama /api/ps returned unparseable expires_at '${match.expiresAt}' for '${model}'.`});
    }
    if (expiry.status === 'expired') {
        return record('transient', {contextLength, detail: `Model '${model}' in Ollama /api/ps expired at ${match.expiresAt}.`});
    }
    if (expiry.status === 'expiring') {
        return record('transient', {contextLength, detail: `Model '${model}' in Ollama /api/ps is transient (expires_at=${match.expiresAt}).`});
    }
    if (expiry.status === 'absent' && isFiniteOllamaKeepAlive(keepAlive)) {
        return record('transient', {contextLength, detail: `Model '${model}' in Ollama is governed by finite keep_alive=${keepAlive}.`});
    }

    return record('resident', {contextLength});
}

/**
 * @summary Classifies a remote/hosted provider role as `external` (availability only, not residency).
 * @param {Object} options
 * @param {String} options.role Logical model role.
 * @param {String} options.provider Configured provider key.
 * @param {String|null} options.model Configured model identifier.
 * @param {Number} options.observedAt Epoch ms observation timestamp.
 * @returns {Object} Canonical role residency record.
 */
export function classifyExternalRoleResidency({role, provider, model, observedAt}) {
    return createResidencyRecord({
        role,
        provider,
        model,
        state                : 'external',
        contextLength        : null,
        requiredContextLength: null,
        observedAt
    });
}

/**
 * @summary Resolves the optional OpenAI-compatible API key for LM Studio HTTP residency probes.
 * @param {Object} source AiConfig-shaped configuration object.
 * @returns {String|null}
 */
function readOptionalOpenAiCompatibleApiKey(source) {
    const
        value = source.openAiCompatible?.apiKey,
        file  = source.openAiCompatible?.apiKeyFile;

    if (!value && !file) {
        return null;
    }

    return readSecretCarrier({
        value    : value || '',
        file     : file || '',
        valueName: 'openAiCompatible.apiKey',
        fileName : 'openAiCompatible.apiKeyFile'
    });
}

/**
 * @summary Builds a role-keyed `unknown` residency map for every configured role on probe failure.
 * @param {Object} options
 * @param {Object} [options.config] AiConfig-shaped configuration; defaults to live `AiConfig`.
 * @param {Number} options.observedAt Epoch ms observation timestamp.
 * @param {Error|String} options.error Probe error or message.
 * @returns {Object} Role-keyed map `{[role]: residencyRecord}` with `state: 'unknown'`.
 */
export function buildUnknownRoleResidencyMap({config, observedAt, error}) {
    const message = error?.message || String(error);

    return Object.fromEntries(resolveConfiguredModelRoles(config).map(spec => [
        spec.role,
        createResidencyRecord({
            role                 : spec.role,
            provider             : spec.provider,
            model                : spec.model,
            state                : 'unknown',
            contextLength        : null,
            requiredContextLength: spec.requiredContextLength,
            observedAt,
            error                : message
        })
    ]));
}

/**
 * @summary Observes residency for every configured model role against its configured endpoint.
 * @probeDisposition intervention (abort-in-flight)
 *
 * Keyed by logical role (`chat`, `embedding`, plus `graph` when separately configured/resolved),
 * never by Docker Compose service key. Shares one fresh probe per `(providerKind, host)` within
 * a single sweep so co-located roles do not double-probe the same runtime. Probe failures degrade
 * that role cleanly to `unknown` with the probe error — never `resident` and never throwing.
 *
 * @param {Object} [options]
 * @param {Object} [options.config] AiConfig-shaped configuration; defaults to live `AiConfig`.
 * @param {Number} [options.observedAt=Date.now()] Epoch ms observation timestamp.
 * @param {Number} options.timeoutMs Probe timeout in ms.
 * @param {Function|null} [options.fetchLmsModels=null] Injectable LM Studio loaded-model probe.
 * @param {Function|null} [options.fetchOllamaModels=null] Injectable Ollama `/api/ps` probe.
 * @param {Function} [options.fetchFn=fetch] Injectable HTTP fetch seam for default adapters.
 * @returns {Promise<Object>} Role-keyed map `{[role]: residencyRecord}`.
 */
export async function observeConfiguredRoleResidency({
    config,
    observedAt        = Date.now(),
    timeoutMs,
    fetchLmsModels    = null,
    fetchOllamaModels = null,
    fetchFn           = fetch
} = {}) {
    if (typeof timeoutMs !== 'number') {
        throw new TypeError('observeConfiguredRoleResidency: timeoutMs is required');
    }

    const
        source     = config === undefined ? AiConfig : config,
        roles      = resolveConfiguredModelRoles(source),
        probeCache = new Map(),
        records    = {};

    const runMemoized = (key, loader) => {
        if (!probeCache.has(key)) {
            probeCache.set(key, Promise.resolve().then(loader).then(
                value => ({ok: true, value}),
                error => ({ok: false, error})
            ));
        }
        return probeCache.get(key);
    };

    const loadLmStudioForHost = host => runMemoized(`lm-studio:${host}`, async () => {
        if (typeof fetchLmsModels === 'function') {
            return fetchLmsModels({host, timeoutMs});
        }

        if (isLoopbackProviderHost(host)) {
            try {
                return await fetchLmsLoadedModels({timeoutMs, unshared: true});
            } catch (cliError) {
                if (cliError?.code !== 'ENOENT') {
                    throw cliError;
                }
            }
        }

        return fetchLmStudioHttpLoadedModels({
            host,
            timeoutMs,
            apiKey: readOptionalOpenAiCompatibleApiKey(source),
            fetchFn
        });
    });

    const loadOllamaForHost = host => runMemoized(`ollama:${host}`, async () => {
        if (typeof fetchOllamaModels === 'function') {
            const payload = await fetchOllamaModels({host, timeoutMs});
            return Array.isArray(payload) ? payload : parseOllamaRunningModels(payload);
        }

        return fetchOllamaRoleResidencyModels({host, timeoutMs, fetchFn});
    });

    for (const spec of roles) {
        if (spec.providerKind === 'remote') {
            records[spec.role] = classifyExternalRoleResidency({
                role    : spec.role,
                provider: spec.provider,
                model   : spec.model,
                observedAt
            });
            continue;
        }

        if (spec.providerKind === 'unsupported') {
            records[spec.role] = createResidencyRecord({
                role                 : spec.role,
                provider             : spec.provider,
                model                : spec.model,
                state                : 'unknown',
                requiredContextLength: spec.requiredContextLength,
                observedAt,
                error                : `Unsupported provider '${spec.provider}' for role '${spec.role}'.`
            });
            continue;
        }

        if (!spec.host) {
            records[spec.role] = createResidencyRecord({
                role                 : spec.role,
                provider             : spec.provider,
                model                : spec.model,
                state                : 'unknown',
                requiredContextLength: spec.requiredContextLength,
                observedAt,
                error                : `No host configured for ${spec.provider} role '${spec.role}'.`
            });
            continue;
        }

        if (spec.providerKind === 'lm-studio') {
            const outcome = await loadLmStudioForHost(spec.host);

            if (!outcome.ok) {
                records[spec.role] = createResidencyRecord({
                    role                 : spec.role,
                    provider             : spec.provider,
                    model                : spec.model,
                    state                : 'unknown',
                    requiredContextLength: spec.requiredContextLength,
                    observedAt,
                    error                : outcome.error?.message || String(outcome.error)
                });
                continue;
            }

            try {
                records[spec.role] = classifyLmStudioRoleResidency({
                    role                 : spec.role,
                    model                : spec.model,
                    loadedModels         : outcome.value,
                    requiredContextLength: spec.requiredContextLength,
                    observedAt
                });
            } catch (classifyError) {
                records[spec.role] = createResidencyRecord({
                    role                 : spec.role,
                    provider             : spec.provider,
                    model                : spec.model,
                    state                : 'unknown',
                    requiredContextLength: spec.requiredContextLength,
                    observedAt,
                    error                : classifyError?.message || String(classifyError)
                });
            }
            continue;
        }

        if (spec.providerKind === 'ollama') {
            const outcome = await loadOllamaForHost(spec.host);

            if (!outcome.ok) {
                records[spec.role] = createResidencyRecord({
                    role                 : spec.role,
                    provider             : spec.provider,
                    model                : spec.model,
                    state                : 'unknown',
                    requiredContextLength: spec.requiredContextLength,
                    observedAt,
                    error                : outcome.error?.message || String(outcome.error)
                });
                continue;
            }

            try {
                records[spec.role] = classifyOllamaRoleResidency({
                    role                 : spec.role,
                    model                : spec.model,
                    runningModels        : outcome.value,
                    requiredContextLength: spec.requiredContextLength,
                    keepAlive            : spec.keepAlive,
                    observedAt
                });
            } catch (classifyError) {
                records[spec.role] = createResidencyRecord({
                    role                 : spec.role,
                    provider             : spec.provider,
                    model                : spec.model,
                    state                : 'unknown',
                    requiredContextLength: spec.requiredContextLength,
                    observedAt,
                    error                : classifyError?.message || String(classifyError)
                });
            }
        }
    }

    return records;
}
