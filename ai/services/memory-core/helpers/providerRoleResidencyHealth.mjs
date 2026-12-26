import {
    isLoopbackProviderHost,
    resolveConfiguredModelRoles,
    ROLE_RESIDENCY_DEGRADING_STATES,
    ROLE_RESIDENCY_STATES
}                                  from '../../graph/roleResidencyProbe.mjs';
import {satisfiesRequiredModelId}  from '../../graph/providerReadinessHelper.mjs';

/**
 * @module ai/services/memory-core/helpers/providerRoleResidencyHealth
 * @summary Projects per-role model residency from the deployment-state snapshot into
 * Memory Core's healthcheck `providers.<role>.residency` blocks and folds `missing` /
 * `mis-shaped` states into healthcheck `status`.
 *
 * Invariants:
 * - Every configured role (`chat`, `embedding`, plus `graph` when separately configured/resolved)
 *   carries an explicit `residency` record; an absent, stale, unreadable, or config-mismatched
 *   record renders `state: 'unknown'`, NEVER `'resident'`.
 * - `providers.summary` mirrors the `chat` role's residency so existing `providers.summary`
 *   consumers observe residency without breaking legacy fields (`active`, `host`, `model`, `local`).
 * - Any configured role whose fresh residency state is `'missing'` or `'mis-shaped'` degrades
 *   healthcheck `status` (`healthy` -> `degraded`, preserving `'unhealthy'`), withdraws the
 *   all-clear detail line, and explicitly names the affected role in `details`.
 * - `'resident'`, `'transient'`, `'external'`, and `'unknown'` never degrade `status`.
 */

const
    ALL_FEATURES_OPERATIONAL_DETAIL = 'All features are operational',
    VALID_RESIDENCY_STATE_SET       = new Set(ROLE_RESIDENCY_STATES);

/**
 * @summary Builds a canonical absent/unobserved residency record (`state: 'unknown'`, never `'resident'`).
 * @param {Object} options
 * @param {String} options.role Logical model role key.
 * @param {String|null} options.provider Configured provider key.
 * @param {String|null} options.model Configured model id.
 * @param {Number|null} [options.requiredContextLength=null] Required context length in tokens.
 * @param {String} options.reason Diagnostic reason for the unknown state.
 * @returns {Object}
 */
export function createUnknownRoleResidency({
    role,
    provider              = null,
    model                 = null,
    requiredContextLength = null,
    reason                = 'role-residency-record-absent'
}) {
    return {
        role,
        provider             : provider ?? null,
        model                : model ?? null,
        state                : 'unknown',
        contextLength        : null,
        requiredContextLength: Number.isFinite(requiredContextLength) ? requiredContextLength : null,
        observedAt           : null,
        error                : reason
    };
}

/**
 * @summary Projects a configured non-embedding role specification into a healthcheck provider block.
 * @param {Object} spec Resolved role specification from {@link resolveConfiguredModelRoles}.
 * @returns {{active: String, host: String|null, model: String|null, local: Boolean}}
 */
function buildRoleProviderMeta(spec) {
    return {
        active: spec.provider,
        host  : spec.host ?? null,
        model : spec.model ?? null,
        local : isLoopbackProviderHost(spec.host)
    };
}

/**
 * @summary Builds the base `providers` payload block with absent-record `unknown` residency per role.
 *
 * Ensures even uncomposed `HealthService.healthcheck()` responses expose `providers.<role>.residency`
 * as `unknown` (never absent and never `resident`) until a fresh deployment-state inspection is folded.
 *
 * @param {Object} cfg AiConfig-shaped configuration object.
 * @param {Object} baseBlocks Pre-built `{embedding, summary}` provider route blocks.
 * @returns {Object} Providers object keyed by role (`embedding`, `chat`, `summary`, plus `graph` when distinct).
 */
export function buildConfiguredProvidersWithDefaultResidency(cfg, {embedding, summary} = {}) {
    const
        roles  = resolveConfiguredModelRoles(cfg),
        byRole = Object.fromEntries(roles.map(spec => [
            spec.role,
            createUnknownRoleResidency({
                role                 : spec.role,
                provider             : spec.provider,
                model                : spec.model,
                requiredContextLength: spec.requiredContextLength,
                reason               : 'role-residency-record-absent'
            })
        ])),
        chatSpec  = roles.find(spec => spec.role === 'chat'),
        graphSpec = roles.find(spec => spec.role === 'graph'),
        chatBase  = summary ? {...summary} : buildRoleProviderMeta(chatSpec),
        providers = {
            embedding: {
                ...(embedding || {}),
                residency: byRole.embedding
            },
            chat: {
                ...chatBase,
                residency: byRole.chat
            },
            summary: {
                ...chatBase,
                residency: byRole.chat
            }
        };

    if (graphSpec) {
        providers.graph = {
            ...buildRoleProviderMeta(graphSpec),
            residency: byRole.graph
        };
    }

    return providers;
}

/**
 * @summary Parses either epoch-ms numbers or ISO timestamps into epoch ms.
 * @param {Number|String|null|undefined} value Candidate timestamp.
 * @returns {Number} Epoch ms or `NaN`.
 */
function parseObservedAtMs(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : Number.NaN;
    }

    if (typeof value === 'string' && value.trim() !== '') {
        return Date.parse(value);
    }

    return Number.NaN;
}

/**
 * @summary Resolves one role's residency record against snapshot inspection freshness and active config.
 * @param {Object} options
 * @param {Object} options.spec Configured role spec.
 * @param {Object|null} options.inspection Deployment-state snapshot inspection.
 * @param {Number} options.now Evaluation clock in epoch ms.
 * @param {Number|null} options.staleAfterMs Freshness bound in ms; `<= 0` disables record-age checks.
 * @returns {Object} Normalized residency record for `spec.role`.
 */
function resolveRoleResidencyRecord({spec, inspection, now, staleAfterMs}) {
    if (!inspection || inspection.status === 'unavailable') {
        return createUnknownRoleResidency({
            role                 : spec.role,
            provider             : spec.provider,
            model                : spec.model,
            requiredContextLength: spec.requiredContextLength,
            reason               : inspection?.reason || 'deployment-snapshot-unavailable'
        });
    }

    if (inspection.status !== 'available' || inspection.ok !== true) {
        return createUnknownRoleResidency({
            role                 : spec.role,
            provider             : spec.provider,
            model                : spec.model,
            requiredContextLength: spec.requiredContextLength,
            reason               : inspection.reason || `deployment-snapshot-${inspection.status || 'unavailable'}`
        });
    }

    const
        roleMap = inspection.snapshot?.roleResidency,
        raw     = roleMap && typeof roleMap === 'object' ? roleMap[spec.role] : null;

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return createUnknownRoleResidency({
            role                 : spec.role,
            provider             : spec.provider,
            model                : spec.model,
            requiredContextLength: spec.requiredContextLength,
            reason               : 'role-residency-record-absent'
        });
    }

    if (typeof raw.state !== 'string' || !VALID_RESIDENCY_STATE_SET.has(raw.state)) {
        return createUnknownRoleResidency({
            role                 : spec.role,
            provider             : spec.provider,
            model                : spec.model,
            requiredContextLength: spec.requiredContextLength,
            reason               : 'role-residency-record-invalid'
        });
    }

    const observedAtMs = parseObservedAtMs(raw.observedAt);
    if (Number.isFinite(staleAfterMs) && staleAfterMs > 0) {
        if (!Number.isFinite(observedAtMs) || now - observedAtMs > staleAfterMs) {
            return createUnknownRoleResidency({
                role                 : spec.role,
                provider             : spec.provider,
                model                : spec.model,
                requiredContextLength: spec.requiredContextLength,
                reason               : 'role-residency-record-stale'
            });
        }
    }

    if (raw.provider && raw.provider !== spec.provider) {
        return createUnknownRoleResidency({
            role                 : spec.role,
            provider             : spec.provider,
            model                : spec.model,
            requiredContextLength: spec.requiredContextLength,
            reason               : `role-residency-provider-mismatch (observed '${raw.provider}', configured '${spec.provider}')`
        });
    }

    if (spec.model && raw.model && !satisfiesRequiredModelId(spec.model, raw.model, spec.provider)) {
        return createUnknownRoleResidency({
            role                 : spec.role,
            provider             : spec.provider,
            model                : spec.model,
            requiredContextLength: spec.requiredContextLength,
            reason               : `role-residency-model-mismatch (observed '${raw.model}', configured '${spec.model}')`
        });
    }

    return {
        role                 : spec.role,
        provider             : raw.provider ?? spec.provider,
        model                : raw.model ?? spec.model ?? null,
        state                : raw.state,
        contextLength        : Number.isFinite(raw.contextLength) ? raw.contextLength : null,
        requiredContextLength: Number.isFinite(raw.requiredContextLength)
            ? raw.requiredContextLength
            : (spec.requiredContextLength ?? null),
        observedAt           : raw.observedAt ?? null,
        ...(typeof raw.error  === 'string' && raw.error  ? {error : raw.error}  : {}),
        ...(typeof raw.detail === 'string' && raw.detail ? {detail: raw.detail} : {})
    };
}

/**
 * @summary Formats the operator-facing degradation detail line for one degraded model role.
 * @param {Object} record Resolved per-role residency record (`missing` or `mis-shaped`).
 * @returns {String}
 */
function formatDegradedRoleDetail(record) {
    const
        modelLabel = record.model ? `'${record.model}'` : '<unconfigured>',
        base       = `Model role '${record.role}' residency is ${record.state} (provider '${record.provider}', model ${modelLabel})`;

    if (record.state === 'mis-shaped') {
        const shapeSuffix = Number.isFinite(record.contextLength) || Number.isFinite(record.requiredContextLength)
            ? `: contextLength ${record.contextLength ?? 'unknown'} < required ${record.requiredContextLength ?? 'unknown'}`
            : (record.detail ? `: ${record.detail}` : '');

        return `${base}${shapeSuffix}.`;
    }

    return record.detail ? `${base}: ${record.detail}` : `${base}.`;
}

/**
 * @summary Folds per-role model residency from a deployment-state snapshot into a Memory Core
 * healthcheck payload, populating `providers.<role>.residency` and degrading `status` whenever
 * any configured role is `missing` or `mis-shaped`.
 *
 * Pure and non-mutating against any cached `providers` / `details` objects: clones `payload.providers`
 * and `payload.details` before attaching residency or appending degradation messages.
 *
 * @param {Object} options
 * @param {Object} options.payload Healthcheck payload to enrich.
 * @param {Object|null} [options.inspection=null] `readDeploymentStateSnapshot()` result.
 * @param {Object} [options.cfg] AiConfig-shaped configuration; defaults to live `AiConfig`.
 * @param {Number} [options.now=Date.now()] Evaluation clock in epoch ms.
 * @param {Number|null} [options.staleAfterMs=null] Freshness bound applied to each role's `observedAt`.
 * @returns {{status: 'clear'|'degraded', degradedRoles: String[], roles: Object}}
 */
export function foldProviderRoleResidency({
    payload,
    inspection   = null,
    cfg,
    now          = Date.now(),
    staleAfterMs = null
}) {
    const
        configuredRoles = resolveConfiguredModelRoles(cfg),
        resolvedByRole  = {},
        degradedRecords = [];

    for (const spec of configuredRoles) {
        const record = resolveRoleResidencyRecord({
            spec,
            inspection,
            now,
            staleAfterMs
        });

        resolvedByRole[spec.role] = record;

        if (ROLE_RESIDENCY_DEGRADING_STATES.has(record.state)) {
            degradedRecords.push(record);
        }
    }

    const
        existingProviders = payload.providers && typeof payload.providers === 'object' ? payload.providers : {},
        chatSpec          = configuredRoles.find(spec => spec.role === 'chat'),
        embeddingSpec     = configuredRoles.find(spec => spec.role === 'embedding'),
        graphSpec         = configuredRoles.find(spec => spec.role === 'graph'),
        chatBase          = existingProviders.chat
            ? {...existingProviders.chat}
            : (existingProviders.summary ? {...existingProviders.summary} : buildRoleProviderMeta(chatSpec)),
        nextProviders     = {
            ...existingProviders,
            embedding: {
                ...(existingProviders.embedding || buildRoleProviderMeta(embeddingSpec)),
                residency: resolvedByRole.embedding
            },
            chat: {
                ...chatBase,
                residency: resolvedByRole.chat
            },
            summary: {
                ...(existingProviders.summary ? {...existingProviders.summary} : chatBase),
                residency: resolvedByRole.chat
            }
        };

    if (graphSpec) {
        nextProviders.graph = {
            ...(existingProviders.graph || buildRoleProviderMeta(graphSpec)),
            residency: resolvedByRole.graph
        };
    }

    payload.providers = nextProviders;

    if (degradedRecords.length > 0) {
        payload.status = payload.status === 'unhealthy' ? 'unhealthy' : 'degraded';

        const baseDetails = (Array.isArray(payload.details) ? payload.details : [])
            .filter(detail => detail !== ALL_FEATURES_OPERATIONAL_DETAIL && !detail.startsWith("Model role '"));

        for (const record of degradedRecords) {
            baseDetails.push(formatDegradedRoleDetail(record));
        }

        payload.details = baseDetails;
    }

    return {
        status       : degradedRecords.length > 0 ? 'degraded' : 'clear',
        degradedRoles: degradedRecords.map(record => record.role),
        roles        : resolvedByRole
    };
}

/**
 * @summary Projects one embedding provider selector into the common healthcheck sub-block shape.
 * @param {Object} cfg aiConfig-shaped input.
 * @param {String} active The selected provider key.
 * @param {String} configName The aiConfig key name used in scoped error messages.
 * @returns {{active: String, host: String|null, model: String|null, dimensions: Number, error: String|undefined}}
 */
export function buildSingleEmbeddingProviderBlock(cfg, active, configName) {
    const dimensions = cfg.vectorDimension;

    switch (active) {
        case 'openAiCompatible':
            return {
                active,
                host : cfg.openAiCompatible?.host || null,
                model: cfg.openAiCompatible?.embeddingModel || null,
                dimensions
            };
        case 'ollama':
            return {
                active,
                host : cfg.ollama?.host || null,
                model: cfg.ollama?.embeddingModel || null,
                dimensions
            };
        case 'gemini':
            return {
                active,
                host : null,
                model: cfg.embeddingModel || null,
                dimensions
            };
        default:
            return {
                active,
                host : null,
                model: null,
                dimensions,
                error: `Unrecognized ${configName}: '${active}'. Expected 'gemini' | 'openAiCompatible' | 'ollama'.`
            };
    }
}
