/**
 * @module ai/services/fleet/modelLaneService
 * @summary Fleet wire service for reading and setting LM Studio model-lane switches
 * (`getModelLaneState` and `setModelLaneState`).
 *
 * Reads the single decision record at `AiConfig.orchestrator.lms.laneRecordPath` and queries
 * LM Studio live via `lms ps --json` on every read. Admission enforces server-stamped Fleet
 * provenance, refuses seat tokens, registered seat identities, unstamped callers, and
 * caller-supplied provenance fields, and gates lane-changing writes behind `confirmed: true`
 * (`confirmation-required` carrying the canonical 8-key `asked` prompt).
 */
import fs         from 'node:fs';
import fsPromises from 'node:fs/promises';
import AiConfig   from '../../config.mjs';
import {
    buildConfirmationRequiredResponse,
    revealInvisibleCharacters
}                                         from './acp/permissionFormatting.mjs';
import {redactValue}                    from './acp/transcriptParts.mjs';
import {isOwnerPrincipal}               from './SeatOperatorRegistryService.mjs';
import {describeOperatorSeatConflation} from './operatorSeatConflation.mjs';
import {fetchLmsLoadedModels}           from '../graph/providerReadinessHelper.mjs';
import {
    isValidModelLane,
    LMS_MODEL_LANES,
    matchesConfiguredModelId,
    normalizeLaneReason,
    readModelLaneRecordSync,
    writeModelLaneDecision
} from '../graph/lmsModelLaneStore.mjs';

/**
 * Caller-supplied provenance/identity keys refused on `setModelLaneState`.
 * @type {ReadonlySet<String>}
 */
export const FORGED_MODEL_LANE_PROVENANCE_KEYS = Object.freeze(new Set([
    'actor', 'admittedPrincipal', 'by', 'decidedAt', 'decidedBy', 'from',
    'operator', 'operatorPrincipal', 'ownerPrincipal', 'principal',
    'provenance', 'since', 'subject', 'updatedAt', 'updatedBy',
    'viewer', 'viewerIdentity', 'who'
]));

const
    ALLOWED_SET_KEYS                = new Set(['confirmed', 'enabled', 'lane', 'reason']),
    DEFAULT_UNLOAD_SETTLE_WINDOW_MS = 30_000,
    laneLabels                      = Object.freeze({
        chat     : 'Chat model',
        embedding: 'Embedding model'
    }),
    laneImpactLines                 = Object.freeze({
        chat: Object.freeze({
            off: 'When off: Knowledge Base answers and session summaries using this LM Studio model wait or fail until it is on again.',
            on : 'When on: LM Studio can load this chat model again for Knowledge Base answers and session summaries configured to use it.'
        }),
        embedding: Object.freeze({
            off: 'When off: semantic memory search using this LM Studio model waits until it is on again.',
            on : 'When on: LM Studio can load this embedding model again for semantic memory search configured to use it.'
        })
    }),
    isPlainObject                   = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v) &&
        [Object.prototype, null].includes(Object.getPrototypeOf(v));

const buildModelLaneConfirmationPrompt = ({lane, model = null, enabled, currentEnabled, reason = null}) => {
    const
        laneLabel  = laneLabels[lane] ?? 'Model',
        cleanModel = typeof model === 'string' && model.trim() ? model.trim() : null,
        fromLabel  = currentEnabled ? 'On' : 'Off',
        toLabel    = enabled ? 'On' : 'Off',
        headline   = cleanModel
            ? `${laneLabel} (${cleanModel}): ${fromLabel} -> ${toLabel}`
            : `${laneLabel}: ${fromLabel} -> ${toLabel}`,
        impact        = laneImpactLines[lane][enabled ? 'on' : 'off'],
        cleanHeadline = revealInvisibleCharacters(headline),
        cleanImpact   = revealInvisibleCharacters(impact),
        trimmedReason = typeof reason === 'string' && reason.trim().length > 0 ? redactValue(reason.trim()) : null,
        cleanReason   = trimmedReason ? revealInvisibleCharacters(trimmedReason) : null,
        hidden        = [...new Set([
            ...cleanHeadline.hiddenCodePoints,
            ...cleanImpact.hiddenCodePoints,
            ...(cleanReason?.hiddenCodePoints ?? [])
        ])].sort(),
        header        = `${cleanHeadline.text}\n${cleanImpact.text}`,
        details       = cleanReason ? `${header}\n\nReason:\n${cleanReason.text}` : header;

    return Object.freeze({
        agentTitle         : null,
        command            : null,
        details,
        hasHiddenCharacters: hidden.length > 0,
        hiddenCodePoints   : Object.freeze(hidden),
        kind               : 'model_lane',
        paths              : Object.freeze([]),
        summary            : `${cleanHeadline.text} — ${cleanImpact.text}`
    });
};

const extractRowMemoryBytes = row => {
    for (const key of ['sizeBytes', 'memoryBytes', 'size']) {
        if (typeof row?.[key] === 'number' && Number.isFinite(row[key]) && row[key] >= 0) return row[key];
    }
    return null;
};

const extractRowsStatus = rows => {
    const statuses = rows
        .map(row => typeof row?.status === 'string' ? row.status.trim() : '')
        .filter(Boolean);

    return statuses.find(status => status !== 'idle') ?? statuses[0] ?? null;
};

const extractRowsQueued = rows => {
    const counts = rows
        .map(row => row?.queued)
        .filter(value => typeof value === 'number' && Number.isInteger(value) && value >= 0);

    return counts.length > 0 ? counts.reduce((sum, count) => sum + count, 0) : null;
};

const extractRowsLastUsedTime = rows => {
    const times = rows
        .map(row => row?.lastUsedTime)
        .filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);

    return times.length > 0 ? Math.max(...times) : null;
};

const sanitizeProbeError = err => (typeof err === 'string' ? err : (err?.message || String(err || 'lms ps probe failed')))
    .replace(/\s+/g, ' ').trim().slice(0, 240);

/**
 * @summary Checks whether `params` carries any forged caller-supplied provenance key.
 * @param {*} params
 * @returns {Boolean}
 */
export const hasForgedModelLaneProvenanceKey = params =>
    isPlainObject(params) && Object.keys(params).some(key => FORGED_MODEL_LANE_PROVENANCE_KEYS.has(key));

const buildEmptyLaneView = lane => ({
    lane, enabled: true, since: null, by: null, reason: null, model: null,
    loaded    : null, memoryBytes: null, contextLength: null,
    status    : null, queued: null, lastUsedTime: null,
    observedAt: null, pendingUnload: false, loadedAgainstDecision: false
});

/**
 * @summary Returns the honest `not-applicable` envelope for hosts without a declared LM Studio lane record.
 * @param {Object} [options={}]
 * @param {String} [options.reason='not-applicable']
 * @returns {Object}
 */
export function createNotApplicableModelLaneState({reason = 'not-applicable'} = {}) {
    return {
        applicable  : false, reason,
        recordHealth: {status: 'ok', error: null}, brokenRecord: false, recordError: null,
        lmsReachable: null, lmsError: null, host: null, observedAt: null,
        lanes       : {embedding: buildEmptyLaneView('embedding'), chat: buildEmptyLaneView('chat')}
    };
}

/**
 * @summary Validates Fleet transport admission for `setModelLaneState` (refuses seats, unstamped
 * callers, and non-operators).
 * @param {Object|null} admission
 * @param {Object} [options={}]
 * @returns {{ok: true, actor: String}|{ok: false, code: String, reason: String}}
 */
export function resolveModelLaneOperatorActor(admission, {listRegisteredSeatIds = null, isOperator = null} = {}) {
    if (!isPlainObject(admission)) {
        return {ok: false, code: 'no-principal', reason: 'Operator admission is required to change model lanes.'};
    }
    if (admission.source === 'seat-token' || admission.authSource === 'seat-token' || admission.isSeatCredential === true) {
        return {ok: false, code: 'seat-credential-refused', reason: 'A seat credential cannot change model lanes.'};
    }
    if (isOwnerPrincipal(admission.ownerPrincipal)) {
        return typeof isOperator === 'function' && isOperator(admission.ownerPrincipal, admission) !== true
            ? {ok: false, code: 'not-operator', reason: 'Caller is not admitted to change model lanes.'}
            : {ok: true, actor: admission.ownerPrincipal};
    }
    if (admission.local === true && typeof admission.viewer === 'string' && admission.viewer.trim().length > 0) {
        const
            viewer     = admission.viewer.trim(),
            conflation = describeOperatorSeatConflation({
                viewerIdentity: viewer,
                registeredIds : typeof listRegisteredSeatIds === 'function' ? listRegisteredSeatIds() : []
            });

        if (conflation?.conflated === true) {
            return {ok: false, code: 'seat-identity-refused', reason: `Registered seat '${conflation.seatIdentity}' cannot change model lanes.`};
        }
        if (typeof isOperator === 'function' && isOperator(viewer, admission) !== true) {
            return {ok: false, code: 'not-operator', reason: 'Caller is not admitted to change model lanes.'};
        }
        return {ok: true, actor: `local:${viewer}`};
    }
    return {ok: false, code: 'no-principal', reason: 'Operator admission is required to change model lanes.'};
}

/**
 * @summary Validates `setModelLaneState` parameters (`lane`, `enabled`, optional `reason`, optional `confirmed`).
 * @param {*} params
 * @returns {Object}
 */
export function validateSetModelLaneParams(params) {
    if (!isPlainObject(params)) return {ok: false, status: 'rejected', code: 'invalid-input', reason: 'setModelLaneState requires a plain object payload.'};
    if (hasForgedModelLaneProvenanceKey(params)) {
        return {ok: false, status: 'refused', code: 'forged-provenance', reason: 'Caller-supplied identity or provenance fields are refused; actor identity comes strictly from admission.'};
    }
    for (const key of Object.keys(params)) {
        if (!ALLOWED_SET_KEYS.has(key)) return {ok: false, status: 'rejected', code: 'invalid-input', reason: `Unknown setModelLaneState parameter '${key}'.`};
    }
    if (!isValidModelLane(params.lane)) return {ok: false, status: 'rejected', code: 'invalid-lane', reason: `Invalid lane '${String(params.lane)}'; expected 'embedding' or 'chat'.`};
    if (typeof params.enabled !== 'boolean') return {ok: false, status: 'rejected', code: 'invalid-enabled', reason: 'enabled must be a boolean.'};
    if (Object.hasOwn(params, 'confirmed') && typeof params.confirmed !== 'boolean') {
        return {ok: false, status: 'rejected', code: 'invalid-confirmed', reason: 'confirmed must be a boolean.'};
    }
    const checkedReason = normalizeLaneReason(params.reason);
    if (!checkedReason.ok) return {ok: false, status: 'rejected', code: 'invalid-reason', reason: checkedReason.error};
    return {ok: true, confirmed: params.confirmed === true, lane: params.lane, enabled: params.enabled, reason: checkedReason.value};
}

/**
 * @summary Shared fail-closed gate for `setModelLaneState` (provenance -> admission -> params).
 * @param {*} params
 * @param {Object|null} admission
 * @param {Object} options
 * @returns {Object}
 * @private
 */
function admitModelLaneWrite(params, admission, {listRegisteredSeatIds = null, isOperator = null} = {}) {
    if (hasForgedModelLaneProvenanceKey(params)) {
        return {ok: false, status: 'refused', code: 'forged-provenance', reason: 'Caller-supplied identity or provenance fields are refused; actor identity comes strictly from admission.'};
    }
    const auth = resolveModelLaneOperatorActor(admission, {listRegisteredSeatIds, isOperator});
    if (!auth.ok) return {ok: false, status: 'refused', code: auth.code, reason: auth.reason};
    const checked = validateSetModelLaneParams(params);
    return checked.ok ? {ok: true, actor: auth.actor, ...checked} : checked;
}

/**
 * @summary Handles `setModelLaneState` on an unwired bridge: enforces admission first, then `not-applicable`.
 * @param {*} params
 * @param {Object|null} [admission=null]
 * @param {Object} [options={}]
 * @returns {Object}
 */
export function refuseUnwiredModelLaneSet(params, admission = null, options = {}) {
    const admitted = admitModelLaneWrite(params, admission, options);
    return admitted.ok
        ? {ok: false, status: 'refused', code: 'not-applicable', reason: 'Model lane control does not apply on this host (no LM Studio lane record declared).'}
        : admitted;
}

/**
 * @summary Creates the Fleet model-lane service backing `getModelLaneState` and `setModelLaneState`.
 * Reads `AiConfig.orchestrator.lms.laneRecordPath` and queries LM Studio live via `lms ps --json`.
 * @param {Object} [options={}]
 * @returns {{getModelLaneState: Function, setModelLaneState: Function}}
 */
export function createModelLaneService({
    laneRecordPath, configuredModels = null, host = null, applicable = undefined,
    fetchLoadedModels = null, execFileFn = null, listRegisteredSeatIds = null, isOperator = null,
    onDecisionChanged = null, fsModule = fs, fsPromisesModule = fsPromises,
    unloadSettleWindowMs = DEFAULT_UNLOAD_SETTLE_WINDOW_MS, now = () => Date.now()
} = {}) {
    let lastValidLanes = null;

    const resolveRecordPath = () => {
        const raw = laneRecordPath === undefined ? AiConfig.orchestrator.lms.laneRecordPath : laneRecordPath;
        return typeof raw === 'string' ? raw.trim() : '';
    };
    const checkApplicable  = recordPath => typeof applicable === 'boolean' ? applicable : recordPath.length > 0;
    const resolveLaneModel = lane => {
        const raw = configuredModels && Object.hasOwn(configuredModels, lane) && configuredModels[lane] !== undefined
            ? configuredModels[lane]
            : (lane === 'embedding' ? AiConfig.openAiCompatible.embeddingModel : AiConfig.openAiCompatible.model);
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    };

    async function queryLiveLmsResidency() {
        try {
            const rows = typeof fetchLoadedModels === 'function'
                ? await fetchLoadedModels()
                : await fetchLmsLoadedModels({
                    timeoutMs: AiConfig.orchestrator.providerReadiness.timeoutMs,
                    freshness: 'force', unshared: true,
                    ...(execFileFn ? {execFileFn} : {})
                });
            return {reachable: true, rows: Array.isArray(rows) ? rows : [], observedAt: new Date(now()).toISOString(), error: null};
        } catch (error) {
            return {reachable: false, rows: [], observedAt: null, error: sanitizeProbeError(error)};
        }
    }

    /**
     * @summary Reads the decision record and asks LM Studio live for current residency, held memory,
     * and live `lms ps` work state (`status`, `queued`, `lastUsedTime`).
     * @returns {Promise<Object>}
     */
    async function getModelLaneState() {
        const recordPath = resolveRecordPath();
        if (!checkApplicable(recordPath)) return createNotApplicableModelLaneState();

        const decisionRead = readModelLaneRecordSync(recordPath, {fallback: lastValidLanes, fsModule});
        if (decisionRead.ok) lastValidLanes = structuredClone(decisionRead.lanes);

        const
            live         = await queryLiveLmsResidency(),
            nowMs        = now(),
            resolvedHost = host ?? AiConfig.openAiCompatible.host,
            lanes        = {};

        for (const lane of LMS_MODEL_LANES) {
            const
                decisionLane  = decisionRead.lanes[lane],
                laneModel     = resolveLaneModel(lane),
                matchedRows   = live.reachable && laneModel ? live.rows.filter(row => matchesConfiguredModelId(row?.id, laneModel)) : [],
                loaded        = live.reachable ? matchedRows.length > 0 : null,
                sizes         = matchedRows.map(extractRowMemoryBytes).filter(v => v !== null),
                memoryBytes   = !live.reachable ? null : (!loaded ? 0 : (sizes.length > 0 ? sizes.reduce((sum, b) => sum + b, 0) : null)),
                contextRow    = matchedRows.find(row => Number.isFinite(row?.contextLength) && row.contextLength > 0),
                status        = loaded ? extractRowsStatus(matchedRows)       : null,
                queued        = loaded ? extractRowsQueued(matchedRows)       : null,
                lastUsedTime  = loaded ? extractRowsLastUsedTime(matchedRows) : null,
                sinceMs       = decisionLane.since ? Date.parse(decisionLane.since) : NaN,
                decisionAgeMs = Number.isFinite(sinceMs) ? Math.max(0, nowMs - sinceMs) : Infinity,
                pendingUnload = Boolean(loaded === true && decisionLane.enabled === false && decisionAgeMs < unloadSettleWindowMs);

            lanes[lane] = {
                lane, enabled: decisionLane.enabled, since: decisionLane.since, by: decisionLane.by,
                reason       : decisionLane.reason, model: laneModel, loaded, memoryBytes,
                contextLength: contextRow ? contextRow.contextLength : null,
                status, queued, lastUsedTime,
                observedAt           : live.observedAt, pendingUnload,
                loadedAgainstDecision: Boolean(loaded === true && decisionLane.enabled === false && !pendingUnload)
            };
        }

        return {
            applicable  : true, reason: null,
            recordHealth: {status: decisionRead.brokenRecord ? 'broken' : 'ok', error: decisionRead.recordError},
            brokenRecord: decisionRead.brokenRecord, recordError: decisionRead.recordError,
            lmsReachable: live.reachable, lmsError: live.error,
            host        : typeof resolvedHost === 'string' && resolvedHost.trim() ? resolvedHost.trim() : null,
            observedAt  : live.observedAt, lanes
        };
    }

    /**
     * @summary Persists one lane switch atomically (idempotent repeat preserves `since`) and returns live state.
     * @param {Object} [params={}]
     * @param {Object|null} [admission=null]
     * @returns {Promise<Object>}
     */
    async function setModelLaneState(params = {}, admission = null) {
        const admitted = admitModelLaneWrite(params, admission, {listRegisteredSeatIds, isOperator});
        if (!admitted.ok) return admitted;

        const recordPath = resolveRecordPath();
        if (!checkApplicable(recordPath)) {
            return {ok: false, status: 'refused', code: 'not-applicable', reason: 'Model lane control does not apply on this host (no LM Studio lane record declared).'};
        }

        const currentRead = readModelLaneRecordSync(recordPath, {fallback: lastValidLanes, fsModule});
        if (!currentRead.brokenRecord && currentRead.lanes[admitted.lane].enabled !== admitted.enabled && admitted.confirmed !== true) {
            return buildConfirmationRequiredResponse({
                asked: buildModelLaneConfirmationPrompt({
                    lane          : admitted.lane,
                    model         : resolveLaneModel(admitted.lane),
                    enabled       : admitted.enabled,
                    currentEnabled: currentRead.lanes[admitted.lane].enabled,
                    reason        : admitted.reason
                }),
                extra: {
                    lane   : admitted.lane,
                    enabled: admitted.enabled
                }
            });
        }

        const writeResult = await writeModelLaneDecision({
            recordPath, lane: admitted.lane, enabled: admitted.enabled, by: admitted.actor,
            reason: admitted.reason, now, fsModule: fsPromisesModule, syncFsModule: fsModule
        });
        if (!writeResult.ok) {
            return {
                ok: false, status: writeResult.status ?? 'refused', code: writeResult.code, reason: writeResult.reason,
                ...(writeResult.recordError ? {recordError: writeResult.recordError} : {})
            };
        }

        lastValidLanes = structuredClone(writeResult.lanes);
        if (writeResult.changed && typeof onDecisionChanged === 'function') {
            try { await onDecisionChanged({lane: admitted.lane, enabled: admitted.enabled, by: admitted.actor, since: writeResult.lanes[admitted.lane].since}); } catch {}
        }

        return {ok: true, status: 'ok', changed: writeResult.changed, lane: admitted.lane, enabled: admitted.enabled, ...(await getModelLaneState())};
    }

    return {getModelLaneState, setModelLaneState};
}

/**
 * @summary Wires a model-lane service onto `FleetControlBridge`.
 * @param {Object} options
 * @returns {Object}
 */
export function wireModelLaneService({bridge, ...options} = {}) {
    const service = createModelLaneService(options);
    if (bridge) bridge.modelLaneService = service;
    return service;
}
