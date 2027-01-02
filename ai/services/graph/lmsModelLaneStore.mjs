/**
 * @module ai/services/graph/lmsModelLaneStore
 * @summary Atomic single-file operator decision record for LM Studio embedding and chat model lanes.
 */
import fs                from 'node:fs';
import fsPromises        from 'node:fs/promises';
import path              from 'node:path';
import {writeFileAtomic} from '../shared/atomicFileWrite.mjs';

export const
    LMS_MODEL_LANES        = Object.freeze(['embedding', 'chat']),
    MAX_LANE_REASON_LENGTH = 500;

const
    CONTROL_CHAR_RE   = /[\u0000-\u001f\u007f]/u,
    FILE_MODE         = 0o644,
    writeChainsByPath = new Map();

const isPlainObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(v));

const sanitizeError = err => (typeof err === 'string' ? err : (err?.message || String(err || 'unknown error')))
    .replace(/\s+/g, ' ').trim().slice(0, 240);

/**
 * @summary Checks whether `value` is a recognized model lane (`'embedding'` or `'chat'`).
 * @param {*} value
 * @returns {Boolean}
 */
export const isValidModelLane = value => typeof value === 'string' && LMS_MODEL_LANES.includes(value);

/**
 * @summary Checks whether an observed `lms ps --json` row id matches a configured model id.
 * @param {String} observedId
 * @param {String} modelId
 * @returns {Boolean}
 */
export const matchesConfiguredModelId = (observedId, modelId) =>
    typeof observedId === 'string' && typeof modelId === 'string' && modelId.length > 0 &&
    (observedId === modelId || observedId.startsWith(`${modelId}:`));

/**
 * @summary Validates and normalizes an optional operator reason string.
 * @param {*} reason
 * @returns {{ok: Boolean, value: (String|null), error: (String|null)}}
 */
export function normalizeLaneReason(reason) {
    if (reason === undefined || reason === null) return {ok: true, value: null, error: null};
    if (typeof reason !== 'string') return {ok: false, value: null, error: 'reason must be a string or null'};
    if (CONTROL_CHAR_RE.test(reason)) return {ok: false, value: null, error: 'reason must not contain control characters'};
    const trimmed = reason.trim();
    if (trimmed.length === 0) return {ok: true, value: null, error: null};
    if (trimmed.length > MAX_LANE_REASON_LENGTH) return {ok: false, value: null, error: `reason must be at most ${MAX_LANE_REASON_LENGTH} characters`};
    return {ok: true, value: trimmed, error: null};
}

/**
 * @summary Builds the default enabled lane record (missing record means both lanes are on).
 * @returns {{embedding: Object, chat: Object}}
 */
export function createDefaultLaneRecord() {
    return {
        embedding: {enabled: true, since: null, by: null, reason: null},
        chat     : {enabled: true, since: null, by: null, reason: null}
    };
}

/**
 * @summary Strictly validates a parsed `{embedding, chat}` lane record object.
 * @param {*} parsed
 * @returns {{ok: true, lanes: Object}|{ok: false, error: String}}
 */
export function validateModelLaneRecord(parsed) {
    if (!isPlainObject(parsed)) return {ok: false, error: 'model lane record must be a JSON object'};
    const lanes = {};

    for (const lane of LMS_MODEL_LANES) {
        const entry = parsed[lane];
        if (!isPlainObject(entry)) return {ok: false, error: `lane '${lane}' entry must be an object`};
        if (typeof entry.enabled !== 'boolean') return {ok: false, error: `lane '${lane}' enabled flag must be a boolean`};
        if (entry.since != null && (typeof entry.since !== 'string' || !Number.isFinite(Date.parse(entry.since)))) {
            return {ok: false, error: `lane '${lane}' since must be an ISO-8601 string or null`};
        }
        if (entry.by != null && typeof entry.by !== 'string') return {ok: false, error: `lane '${lane}' by must be a string or null`};
        if (entry.reason != null && typeof entry.reason !== 'string') return {ok: false, error: `lane '${lane}' reason must be a string or null`};
        lanes[lane] = {enabled: entry.enabled, since: entry.since ?? null, by: entry.by ?? null, reason: entry.reason ?? null};
    }

    return {ok: true, lanes};
}

/**
 * @summary Reads the single operator lane record synchronously without throwing.
 * Missing/empty path returns enabled defaults; corrupt/unreadable files keep `fallback` and set `brokenRecord: true`.
 * @param {String|null|undefined} recordPath
 * @param {Object} [options={}]
 * @param {Object|null} [options.fallback=null]
 * @param {Object} [options.fsModule=fs]
 * @returns {{ok: Boolean, exists: Boolean, brokenRecord: Boolean, recordError: (String|null), lanes: Object}}
 */
export function readModelLaneRecordSync(recordPath, {fallback = null, fsModule = fs} = {}) {
    const trimmedPath = typeof recordPath === 'string' ? recordPath.trim() : '';
    const okMissing   = () => ({ok: true, exists: false, brokenRecord: false, recordError: null, lanes: createDefaultLaneRecord()});
    const broken      = recordError => ({ok: false, exists: true, brokenRecord: true, recordError, lanes: structuredClone(fallback ?? createDefaultLaneRecord())});

    if (!trimmedPath) return okMissing();

    let raw;
    try {
        raw = fsModule.readFileSync(trimmedPath, 'utf8');
    } catch (error) {
        return error?.code === 'ENOENT' ? okMissing() : broken(`unreadable model lane record: ${sanitizeError(error)}`);
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        return broken(`invalid JSON in model lane record: ${sanitizeError(error)}`);
    }

    const validated = validateModelLaneRecord(parsed);
    return validated.ok
        ? {ok: true, exists: true, brokenRecord: false, recordError: null, lanes: validated.lanes}
        : broken(validated.error);
}

/**
 * @summary Serializes concurrent writes targeting one path within the current process.
 * @param {String} resolvedPath
 * @param {Function} task
 * @returns {Promise<*>}
 * @private
 */
function enqueuePathWrite(resolvedPath, task) {
    const next = (writeChainsByPath.get(resolvedPath) ?? Promise.resolve()).then(task, task);
    const tail = next.catch(() => {});
    writeChainsByPath.set(resolvedPath, tail);
    tail.finally(() => { if (writeChainsByPath.get(resolvedPath) === tail) writeChainsByPath.delete(resolvedPath); });
    return next;
}

/**
 * @summary Atomically persists one lane decision (`enabled`, `since`, `by`, optional `reason`).
 * Refuses corrupt records without overwriting; repeating the current `enabled` state leaves `since` unchanged.
 * @param {Object} options
 * @param {String} options.recordPath
 * @param {'embedding'|'chat'} options.lane
 * @param {Boolean} options.enabled
 * @param {String} options.by
 * @param {String|null} [options.reason=null]
 * @param {Function} [options.now=Date.now]
 * @param {Object} [options.fsModule=fsPromises]
 * @param {Object} [options.syncFsModule=fs]
 * @returns {Promise<Object>}
 */
export async function writeModelLaneDecision({
    recordPath, lane, enabled, by, reason = null,
    now = () => Date.now(), fsModule = fsPromises, syncFsModule = fs
} = {}) {
    const trimmedPath = typeof recordPath === 'string' ? recordPath.trim() : '';
    if (!trimmedPath) return {ok: false, status: 'refused', code: 'not-applicable', reason: 'Model lane record path is not configured.'};
    if (!isValidModelLane(lane)) return {ok: false, status: 'rejected', code: 'invalid-lane', reason: `Invalid model lane '${String(lane)}'; expected 'embedding' or 'chat'.`};
    if (typeof enabled !== 'boolean') return {ok: false, status: 'rejected', code: 'invalid-enabled', reason: 'enabled must be a boolean.'};
    if (typeof by !== 'string' || !by.trim()) return {ok: false, status: 'refused', code: 'invalid-actor', reason: 'Actor identity must be a non-empty string.'};

    const checkedReason = normalizeLaneReason(reason);
    if (!checkedReason.ok) return {ok: false, status: 'rejected', code: 'invalid-reason', reason: checkedReason.error};

    const resolvedPath = path.resolve(trimmedPath);
    return enqueuePathWrite(resolvedPath, async () => {
        const current = readModelLaneRecordSync(resolvedPath, {fsModule: syncFsModule});
        if (current.brokenRecord) {
            return {ok: false, status: 'refused', code: 'broken-record', recordError: current.recordError, reason: `Refusing to overwrite broken model lane record: ${current.recordError}`};
        }
        if (current.lanes[lane].enabled === enabled) {
            return {ok: true, status: 'ok', changed: false, lane, enabled, lanes: structuredClone(current.lanes)};
        }

        const nextLanes = {
            ...current.lanes,
            [lane]: {enabled, since: new Date(now()).toISOString(), by: by.trim(), reason: checkedReason.value}
        };
        await writeFileAtomic(resolvedPath, `${JSON.stringify(nextLanes, null, 2)}\n`, {fsModule, mode: FILE_MODE});
        return {ok: true, status: 'ok', changed: true, lane, enabled, lanes: structuredClone(nextLanes)};
    });
}

/**
 * @summary Maps a logical role string (`'chat'`, `'embedding'`, `'chat+embedding'`) to its owning lane(s).
 * @param {String|undefined|null} role
 * @returns {String[]}
 */
export function lanesForModelRole(role) {
    if (role === 'chat')           return ['chat'];
    if (role === 'embedding')      return ['embedding'];
    if (role === 'chat+embedding') return ['chat', 'embedding'];
    return [];
}

/**
 * @summary Partitions configured LMS models into active vs disabled sets under the current lane decisions.
 * @param {Object} options
 * @param {String[]} options.models
 * @param {Object} [options.roleByModel={}]
 * @param {Object|null} [options.decisions=null]
 * @returns {Object}
 */
export function partitionLmsModelsByLaneDecision({models = [], roleByModel = {}, decisions = null} = {}) {
    const
        laneMap              = decisions?.lanes ?? decisions,
        configuredModels     = [...new Set((Array.isArray(models) ? models : []).filter(Boolean))],
        embeddingLaneEnabled = laneMap?.embedding?.enabled !== false,
        chatLaneEnabled      = laneMap?.chat?.enabled !== false,
        laneEnabled          = {embedding: embeddingLaneEnabled, chat: chatLaneEnabled},
        modelsByLane         = {embedding: [], chat: []},
        activeModels         = [],
        disabledModels       = [];

    for (const model of configuredModels) {
        const lanes = lanesForModelRole(roleByModel?.[model]);
        for (const lane of lanes) modelsByLane[lane].push(model);
        if (lanes.length === 0 || lanes.some(lane => laneEnabled[lane])) activeModels.push(model);
        else disabledModels.push({model, lanes});
    }

    return {
        configuredModels, activeModels, disabledModels,
        disabledLanes: LMS_MODEL_LANES.filter(lane => !laneEnabled[lane]),
        modelsByLane, embeddingLaneEnabled, chatLaneEnabled
    };
}
