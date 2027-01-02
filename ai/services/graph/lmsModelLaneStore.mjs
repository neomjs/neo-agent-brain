/**
 * @module ai/services/graph/lmsModelLaneStore
 * @summary Durable host-edge operator decision store and observed residency snapshot for LM Studio
 * embedding and chat model lanes.
 *
 * The operator lane switch is durable runtime state in the host-edge state directory, never an
 * AiConfig leaf. Two sibling JSON files live in the host-edge state directory (read-only accessible
 * to container services through the existing host-edge bind mount):
 * - `lms-model-lanes.json`: operator decisions for `'embedding'` and `'chat'` with monotonic CAS
 *   `revision`, actor/timestamp/reason metadata, and an append-only history log.
 * - `lms-model-residency.json`: observed residency published atomically by the host edge after
 *   `lms ps --json` checks (loaded flag, held memory bytes, model id, timestamp, and whether a
 *   model was observed loaded against an off decision).
 *
 * Missing decision records default to both lanes enabled (`true`). Corrupt or unreadable decision
 * records never crash callers: the store keeps the last known valid effective state in place and
 * flags `brokenRecord: true` with `recordError` and `recordHealth` for the read surface.
 */
import fs                                     from 'node:fs';
import fsPromises                             from 'node:fs/promises';
import path                                   from 'node:path';
import {writeFileAtomic, writeFileAtomicSync} from '../shared/atomicFileWrite.mjs';

export const
    LMS_MODEL_LANES                        = Object.freeze(['embedding', 'chat']),
    LMS_MODEL_LANE_DECISIONS_FILENAME      = 'lms-model-lanes.json',
    LMS_MODEL_LANE_OBSERVED_FILENAME       = 'lms-model-residency.json',
    LMS_MODEL_LANE_SCHEMA_VERSION          = 1,
    LMS_MODEL_LANE_OBSERVED_SCHEMA_VERSION = 1,
    MAX_LANE_REASON_LENGTH                 = 500;

const
    CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u,
    FILE_MODE       = 0o644;

/**
 * @summary Checks whether `value` is a plain JSON object.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @summary Checks whether `value` is a safe non-negative integer.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isNonNegInt(value) {
    return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

/**
 * @summary Checks whether `value` is a recognized model lane (`'embedding'` or `'chat'`).
 * @param {*} value
 * @returns {Boolean}
 */
export function isValidModelLane(value) {
    return typeof value === 'string' && LMS_MODEL_LANES.includes(value);
}

/**
 * @summary Resolves the decision-record JSON path inside a host-edge state directory.
 * @param {String|null|undefined} stateDir Host-edge state directory.
 * @returns {String|null}
 */
export function resolveModelLaneDecisionsPath(stateDir) {
    return typeof stateDir === 'string' && stateDir.trim()
        ? path.join(stateDir.trim(), LMS_MODEL_LANE_DECISIONS_FILENAME)
        : null;
}

/**
 * @summary Resolves the observed-residency JSON path inside a host-edge state directory.
 * @param {String|null|undefined} stateDir Host-edge state directory.
 * @returns {String|null}
 */
export function resolveModelLaneObservedPath(stateDir) {
    return typeof stateDir === 'string' && stateDir.trim()
        ? path.join(stateDir.trim(), LMS_MODEL_LANE_OBSERVED_FILENAME)
        : null;
}

/**
 * @summary Resolves the host-edge state directory from already-resolved runtime coordinates without
 * reading environment variables.
 * @param {Object} [options={}]
 * @param {String|null} [options.explicitStateDir=null] Caller-supplied directory override.
 * @param {String|null} [options.focusV1ProjectionPath=null] Resolved Focus (v1) projection file path.
 * @param {String|null} [options.orchestratorDataDir=null] Resolved orchestrator runtime state root.
 * @param {String|null} [options.authorityProfile=null] Resolved orchestrator authority profile.
 * @param {Boolean} [options.lmsEnabled=false] Whether the local LM Studio task is enabled.
 * @param {String|null} [options.fallbackHostEdgeDir=null] Optional host-edge profile default dir.
 * @returns {String|null}
 */
export function resolveHostEdgeModelLaneStateDir({
    explicitStateDir      = null,
    focusV1ProjectionPath = null,
    orchestratorDataDir   = null,
    authorityProfile      = null,
    lmsEnabled            = false,
    fallbackHostEdgeDir   = null
} = {}) {
    if (typeof explicitStateDir === 'string' && explicitStateDir.trim()) {
        return explicitStateDir.trim();
    }
    if (authorityProfile === 'host-edge' && typeof orchestratorDataDir === 'string' && orchestratorDataDir.trim()) {
        return orchestratorDataDir.trim();
    }
    if (typeof focusV1ProjectionPath === 'string' && focusV1ProjectionPath.trim()) {
        return path.dirname(focusV1ProjectionPath.trim());
    }
    if (lmsEnabled === true && typeof orchestratorDataDir === 'string' && orchestratorDataDir.trim()) {
        return orchestratorDataDir.trim();
    }
    if (typeof fallbackHostEdgeDir === 'string' && fallbackHostEdgeDir.trim()) {
        return fallbackHostEdgeDir.trim();
    }

    return null;
}

/**
 * @summary Builds the default enabled lane entry.
 * @returns {{enabled: Boolean, updatedBy: null, updatedAt: null, reason: null, revision: Number}}
 * @private
 */
function createDefaultLaneEntry() {
    return {
        enabled  : true,
        updatedBy: null,
        updatedAt: null,
        reason   : null,
        revision : 0
    };
}

/**
 * @summary Builds the default decision document (missing record = both lanes enabled).
 * @returns {{schemaVersion: Number, revision: Number, lanes: Object, history: Array}}
 * @private
 */
export function createDefaultModelLaneDocument() {
    return {
        schemaVersion: LMS_MODEL_LANE_SCHEMA_VERSION,
        revision     : 0,
        lanes        : {
            embedding: createDefaultLaneEntry(),
            chat     : createDefaultLaneEntry()
        },
        history: []
    };
}

/**
 * @summary Sanitizes a record-parse or filesystem error into a short diagnostic string.
 * @param {*} error
 * @returns {String}
 * @private
 */
function sanitizeRecordError(error) {
    const raw = typeof error === 'string' ? error : (error?.message || String(error || 'unknown record error'));

    return raw.replace(/\s+/g, ' ').trim().slice(0, 240);
}

/**
 * @summary Validates and normalizes an optional operator reason string.
 * @param {*} reason
 * @returns {{ok: Boolean, value: (String|null), error: (String|null)}}
 * @private
 */
export function normalizeLaneReason(reason) {
    if (reason === undefined || reason === null) {
        return {ok: true, value: null, error: null};
    }
    if (typeof reason !== 'string') {
        return {ok: false, value: null, error: 'reason must be a string or null'};
    }
    if (CONTROL_CHAR_RE.test(reason)) {
        return {ok: false, value: null, error: 'reason must not contain control characters'};
    }

    const trimmed = reason.trim();

    if (trimmed.length === 0) {
        return {ok: true, value: null, error: null};
    }
    if (trimmed.length > MAX_LANE_REASON_LENGTH) {
        return {ok: false, value: null, error: `reason must be at most ${MAX_LANE_REASON_LENGTH} characters`};
    }

    return {ok: true, value: trimmed, error: null};
}

/**
 * @summary Validates a single lane entry inside a persisted decision document.
 * @param {*} entry
 * @param {String} lane
 * @returns {{ok: Boolean, entry?: Object, error?: String}}
 * @private
 */
function validateLaneEntry(entry, lane) {
    if (!isPlainObject(entry)) {
        return {ok: false, error: `lane '${lane}' entry must be an object`};
    }
    if (typeof entry.enabled !== 'boolean') {
        return {ok: false, error: `lane '${lane}' enabled flag must be a boolean`};
    }
    if (entry.updatedBy !== null && entry.updatedBy !== undefined && typeof entry.updatedBy !== 'string') {
        return {ok: false, error: `lane '${lane}' updatedBy must be a string or null`};
    }
    if (entry.updatedAt !== null && entry.updatedAt !== undefined &&
        (typeof entry.updatedAt !== 'string' || !Number.isFinite(Date.parse(entry.updatedAt)))) {
        return {ok: false, error: `lane '${lane}' updatedAt must be an ISO-8601 string or null`};
    }
    if (entry.reason !== null && entry.reason !== undefined && typeof entry.reason !== 'string') {
        return {ok: false, error: `lane '${lane}' reason must be a string or null`};
    }

    const revision = entry.revision === undefined ? 0 : entry.revision;

    if (!isNonNegInt(revision)) {
        return {ok: false, error: `lane '${lane}' revision must be a non-negative integer`};
    }

    return {
        ok   : true,
        entry: {
            enabled  : entry.enabled,
            updatedBy: entry.updatedBy ?? null,
            updatedAt: entry.updatedAt ?? null,
            reason   : entry.reason ?? null,
            revision
        }
    };
}

/**
 * @summary Validates a persisted `lms-model-lanes.json` payload strictly so torn/corrupt records
 * are detected and surfaced rather than silently rewritten.
 * @param {*} parsed
 * @returns {{ok: Boolean, doc?: Object, error?: String}}
 */
export function validateModelLaneDocument(parsed) {
    if (!isPlainObject(parsed)) {
        return {ok: false, error: 'model lane record must be a JSON object'};
    }
    if (parsed.schemaVersion !== LMS_MODEL_LANE_SCHEMA_VERSION) {
        return {ok: false, error: `unsupported model lane schemaVersion '${String(parsed.schemaVersion)}'`};
    }
    if (!isNonNegInt(parsed.revision)) {
        return {ok: false, error: 'model lane revision must be a non-negative integer'};
    }
    if (!isPlainObject(parsed.lanes)) {
        return {ok: false, error: 'model lane record is missing lanes map'};
    }
    if (!Array.isArray(parsed.history)) {
        return {ok: false, error: 'model lane record is missing history array'};
    }

    const lanes = {};

    for (const lane of LMS_MODEL_LANES) {
        const checked = validateLaneEntry(parsed.lanes[lane], lane);

        if (!checked.ok) {
            return {ok: false, error: checked.error};
        }

        lanes[lane] = checked.entry;
    }

    const history = [];

    for (let i = 0; i < parsed.history.length; i++) {
        const row = parsed.history[i];

        if (!isPlainObject(row) ||
            !isNonNegInt(row.revision) ||
            !isValidModelLane(row.lane) ||
            typeof row.from !== 'boolean' ||
            typeof row.to !== 'boolean' ||
            typeof row.updatedBy !== 'string' ||
            !row.updatedBy.trim() ||
            typeof row.updatedAt !== 'string' ||
            !Number.isFinite(Date.parse(row.updatedAt)) ||
            (row.reason !== null && row.reason !== undefined && typeof row.reason !== 'string')) {
            return {ok: false, error: `model lane history entry #${i} is malformed`};
        }

        history.push({
            revision : row.revision,
            lane     : row.lane,
            from     : row.from,
            to       : row.to,
            updatedBy: row.updatedBy,
            updatedAt: row.updatedAt,
            reason   : row.reason ?? null
        });
    }

    return {
        ok : true,
        doc: {
            schemaVersion: LMS_MODEL_LANE_SCHEMA_VERSION,
            revision     : parsed.revision,
            lanes,
            history
        }
    };
}

/**
 * @summary Validates a persisted `lms-model-residency.json` payload.
 * @param {*} parsed
 * @returns {{ok: Boolean, observation?: Object, error?: String}}
 */
export function validateModelLaneObservation(parsed) {
    if (!isPlainObject(parsed)) {
        return {ok: false, error: 'model residency observation must be a JSON object'};
    }
    if (parsed.schemaVersion !== LMS_MODEL_LANE_OBSERVED_SCHEMA_VERSION) {
        return {ok: false, error: `unsupported residency schemaVersion '${String(parsed.schemaVersion)}'`};
    }
    if (typeof parsed.applicable !== 'boolean') {
        return {ok: false, error: 'model residency observation missing boolean applicable flag'};
    }
    if (typeof parsed.observedAt !== 'string' || !Number.isFinite(Date.parse(parsed.observedAt))) {
        return {ok: false, error: 'model residency observation missing valid observedAt timestamp'};
    }
    if (!isPlainObject(parsed.lanes)) {
        return {ok: false, error: 'model residency observation missing lanes map'};
    }

    const lanes = {};

    for (const lane of LMS_MODEL_LANES) {
        const row = parsed.lanes[lane];

        if (!isPlainObject(row) || typeof row.loaded !== 'boolean') {
            return {ok: false, error: `model residency observation for lane '${lane}' is malformed`};
        }

        const memoryBytes = row.memoryBytes === null || row.memoryBytes === undefined
            ? null
            : (Number.isFinite(row.memoryBytes) && row.memoryBytes >= 0 ? row.memoryBytes : NaN);

        if (Number.isNaN(memoryBytes)) {
            return {ok: false, error: `model residency memoryBytes for lane '${lane}' is invalid`};
        }

        lanes[lane] = {
            model        : typeof row.model === 'string' && row.model.trim() ? row.model.trim() : null,
            models       : Array.isArray(row.models) ? row.models.filter(m => typeof m === 'string' && m.trim()) : [],
            loaded       : row.loaded,
            memoryBytes,
            contextLength: Number.isFinite(row.contextLength) && row.contextLength > 0 ? row.contextLength : null,
            observedAt   : typeof row.observedAt === 'string' && Number.isFinite(Date.parse(row.observedAt))
                ? row.observedAt
                : parsed.observedAt,
            loadedAgainstDecision: row.loadedAgainstDecision === true
        };
    }

    return {
        ok         : true,
        observation: {
            schemaVersion: LMS_MODEL_LANE_OBSERVED_SCHEMA_VERSION,
            applicable   : parsed.applicable,
            host         : typeof parsed.host === 'string' && parsed.host.trim() ? parsed.host.trim() : null,
            observedAt   : parsed.observedAt,
            lanes
        }
    };
}

/**
 * @summary Maps a logical role string (`'chat'`, `'embedding'`, `'chat+embedding'`) to its owning
 * lane name(s). Unrecognized roles return an empty array so non-lane callers stay unaffected.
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
 * @summary Partitions configured LMS models into active vs disabled sets under the current lane
 * decisions. A shared `'chat+embedding'` model stays active if either lane is enabled and is only
 * disabled when both lanes are off. Models with no lane mapping remain active.
 * @param {Object} options
 * @param {String[]} options.models Configured model ids.
 * @param {Object} [options.roleByModel={}] Map of `{[modelId]: 'chat'|'embedding'|'chat+embedding'}`.
 * @param {Object} [options.decisions] Current decision snapshot from the lane store.
 * @returns {{configuredModels: String[], activeModels: String[], disabledModels: Array<{model: String, lanes: String[]}>, disabledLanes: String[], modelsByLane: {embedding: String[], chat: String[]}, embeddingLaneEnabled: Boolean, chatLaneEnabled: Boolean}}
 */
export function partitionLmsModelsByLaneDecision({models = [], roleByModel = {}, decisions = null} = {}) {
    const
        configuredModels     = [...new Set((Array.isArray(models) ? models : []).filter(Boolean))],
        embeddingLaneEnabled = decisions?.lanes?.embedding?.enabled !== false,
        chatLaneEnabled      = decisions?.lanes?.chat?.enabled !== false,
        laneEnabled          = {embedding: embeddingLaneEnabled, chat: chatLaneEnabled},
        disabledLanes        = LMS_MODEL_LANES.filter(lane => !laneEnabled[lane]),
        modelsByLane         = {embedding: [], chat: []},
        activeModels         = [],
        disabledModels       = [];

    for (const model of configuredModels) {
        const lanes = lanesForModelRole(roleByModel?.[model]);

        for (const lane of lanes) {
            modelsByLane[lane].push(model);
        }

        if (lanes.length === 0 || lanes.some(lane => laneEnabled[lane])) {
            activeModels.push(model);
        } else {
            disabledModels.push({model, lanes});
        }
    }

    return {
        configuredModels,
        activeModels,
        disabledModels,
        disabledLanes,
        modelsByLane,
        embeddingLaneEnabled,
        chatLaneEnabled
    };
}

/**
 * @summary Formats a decision-read envelope from a validated document and record health flags.
 * @param {Object} options
 * @returns {Object}
 * @private
 */
function buildDecisionEnvelope({doc, exists, brokenRecord, recordError}) {
    const cloned = structuredClone(doc);

    return {
        ok          : !brokenRecord,
        exists,
        brokenRecord,
        recordError : brokenRecord ? recordError : null,
        recordHealth: {
            status: brokenRecord ? 'broken' : 'ok',
            error : brokenRecord ? recordError : null
        },
        schemaVersion: cloned.schemaVersion,
        revision     : cloned.revision,
        lanes        : cloned.lanes,
        history      : cloned.history
    };
}

/**
 * @summary Creates a durable, atomic compare-and-set store for operator model-lane decisions and
 * host-edge observed residency snapshots.
 *
 * When `stateDir` is `null`, the store operates purely in memory (for isolated unit tests). When
 * `stateDir` is a directory path, decisions persist to `<stateDir>/lms-model-lanes.json` and
 * observed residency persists to `<stateDir>/lms-model-residency.json` via atomic temp+rename.
 *
 * @param {Object} [options={}]
 * @param {String|null} [options.stateDir=null] Host-edge state directory path (or `null` for in-memory).
 * @param {Object} [options.fsModule=fsPromises] Async fs seam for tests.
 * @param {Object} [options.syncFsModule=fs] Sync fs seam for tests.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @returns {Object} Store API (`readDecisionsSync`, `readDecisions`, `setLane`, `writeObservationSync`, `writeObservation`, `readObservationSync`, `readObservation`, `getDecisionsPath`, `getObservedPath`).
 */
export function createLmsModelLaneStore({
    stateDir     = null,
    fsModule     = fsPromises,
    syncFsModule = fs,
    now          = () => Date.now()
} = {}) {
    const
        decisionsPath = resolveModelLaneDecisionsPath(stateDir),
        observedPath  = resolveModelLaneObservedPath(stateDir);

    let
        memoryDoc         = null,
        memoryObservation = null,
        lastKnownGood     = createDefaultModelLaneDocument(),
        writeChain        = Promise.resolve();

    /**
     * @summary Serializes async mutations on this store instance.
     * @param {Function} task
     * @returns {Promise<*>}
     * @private
     */
    function enqueueWrite(task) {
        const next = writeChain.then(task, task);

        writeChain = next.catch(() => {});
        return next;
    }

    /**
     * @summary Evaluates raw JSON text read from the decisions file, preserving `lastKnownGood` on
     * parse or schema errors.
     * @param {String} raw
     * @returns {Object}
     * @private
     */
    function parseDecisionsText(raw) {
        let parsed;

        try {
            parsed = JSON.parse(raw);
        } catch (error) {
            return buildDecisionEnvelope({
                doc         : lastKnownGood,
                exists      : true,
                brokenRecord: true,
                recordError : `invalid JSON in ${LMS_MODEL_LANE_DECISIONS_FILENAME}: ${sanitizeRecordError(error)}`
            });
        }

        const validated = validateModelLaneDocument(parsed);

        if (!validated.ok) {
            return buildDecisionEnvelope({
                doc         : lastKnownGood,
                exists      : true,
                brokenRecord: true,
                recordError : validated.error
            });
        }

        lastKnownGood = structuredClone(validated.doc);
        return buildDecisionEnvelope({
            doc         : validated.doc,
            exists      : true,
            brokenRecord: false,
            recordError : null
        });
    }

    /**
     * @summary Synchronously reads the operator lane decisions without throwing. Missing record
     * means both lanes enabled; corrupt/unreadable record preserves the last known good state and
     * reports `brokenRecord: true`.
     * @returns {Object}
     */
    function readDecisionsSync() {
        if (!decisionsPath) {
            const doc = memoryDoc ?? createDefaultModelLaneDocument();

            lastKnownGood = structuredClone(doc);
            return buildDecisionEnvelope({
                doc,
                exists      : memoryDoc !== null,
                brokenRecord: false,
                recordError : null
            });
        }

        try {
            const raw = syncFsModule.readFileSync(decisionsPath, 'utf8');

            return parseDecisionsText(raw);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                const defaults = createDefaultModelLaneDocument();

                lastKnownGood = structuredClone(defaults);
                return buildDecisionEnvelope({
                    doc         : defaults,
                    exists      : false,
                    brokenRecord: false,
                    recordError : null
                });
            }

            return buildDecisionEnvelope({
                doc         : lastKnownGood,
                exists      : true,
                brokenRecord: true,
                recordError : `unreadable ${LMS_MODEL_LANE_DECISIONS_FILENAME}: ${sanitizeRecordError(error)}`
            });
        }
    }

    /**
     * @summary Asynchronously reads the operator lane decisions without throwing.
     * @returns {Promise<Object>}
     */
    async function readDecisions() {
        if (!decisionsPath) {
            return readDecisionsSync();
        }

        try {
            const raw = await fsModule.readFile(decisionsPath, 'utf8');

            return parseDecisionsText(raw);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                const defaults = createDefaultModelLaneDocument();

                lastKnownGood = structuredClone(defaults);
                return buildDecisionEnvelope({
                    doc         : defaults,
                    exists      : false,
                    brokenRecord: false,
                    recordError : null
                });
            }

            return buildDecisionEnvelope({
                doc         : lastKnownGood,
                exists      : true,
                brokenRecord: true,
                recordError : `unreadable ${LMS_MODEL_LANE_DECISIONS_FILENAME}: ${sanitizeRecordError(error)}`
            });
        }
    }

    /**
     * @summary Persists one operator lane decision atomically with compare-and-set revision checks
     * and append-only history.
     * @param {Object} options
     * @param {'embedding'|'chat'} options.lane Target model lane.
     * @param {Boolean} options.enabled Desired state (`true` = on, `false` = off).
     * @param {String} options.updatedBy Server-stamped operator identity.
     * @param {String|null} [options.reason=null] Optional bounded reason.
     * @param {Number} [options.expectedRevision] Optional CAS guard against concurrent edits.
     * @param {Number} [options.nowMs=now()] Optional clock override.
     * @returns {Promise<Object>}
     */
    async function setLane({
        lane,
        enabled,
        updatedBy,
        reason           = null,
        expectedRevision = undefined,
        nowMs            = now()
    } = {}) {
        if (!isValidModelLane(lane)) {
            return {
                ok     : false,
                status : 'rejected',
                refused: 'invalid-lane',
                code   : 'invalid-lane',
                reason : `invalid model lane '${String(lane)}'; expected 'embedding' or 'chat'`
            };
        }

        if (typeof enabled !== 'boolean') {
            return {
                ok     : false,
                status : 'rejected',
                refused: 'invalid-enabled',
                code   : 'invalid-enabled',
                reason : 'enabled must be a boolean'
            };
        }

        if (typeof updatedBy !== 'string' || !updatedBy.trim()) {
            return {
                ok     : false,
                status : 'refused',
                refused: 'invalid-actor',
                code   : 'invalid-actor',
                reason : 'updatedBy must be a non-empty server-stamped actor'
            };
        }

        if (expectedRevision !== undefined && !isNonNegInt(expectedRevision)) {
            return {
                ok     : false,
                status : 'rejected',
                refused: 'invalid-expected-revision',
                code   : 'invalid-expected-revision',
                reason : 'expectedRevision must be a non-negative integer'
            };
        }

        const checkedReason = normalizeLaneReason(reason);

        if (!checkedReason.ok) {
            return {
                ok     : false,
                status : 'rejected',
                refused: 'invalid-reason',
                code   : 'invalid-reason',
                reason : checkedReason.error
            };
        }

        return enqueueWrite(async () => {
            const current = await readDecisions();

            if (current.brokenRecord) {
                return {
                    ok             : false,
                    status         : 'refused',
                    refused        : 'broken-record',
                    code           : 'broken-record',
                    currentRevision: current.revision,
                    recordError    : current.recordError,
                    reason         : `refusing to overwrite broken model lane record: ${current.recordError}`
                };
            }

            if (expectedRevision !== undefined && current.revision !== expectedRevision) {
                return {
                    ok             : false,
                    status         : 'conflict',
                    refused        : 'revision-conflict',
                    code           : 'revision-conflict',
                    currentRevision: current.revision,
                    expectedRevision,
                    reason         : `model lane record moved (expected revision ${expectedRevision}, current ${current.revision})`
                };
            }

            const
                actor         = updatedBy.trim(),
                isoNow        = new Date(nowMs).toISOString(),
                previousEntry = current.lanes[lane],
                nextRevision  = current.revision + 1,
                nextEntry     = {
                    enabled,
                    updatedBy: actor,
                    updatedAt: isoNow,
                    reason   : checkedReason.value,
                    revision : nextRevision
                },
                historyEntry    = {
                    revision : nextRevision,
                    lane,
                    from     : previousEntry.enabled,
                    to       : enabled,
                    updatedBy: actor,
                    updatedAt: isoNow,
                    reason   : checkedReason.value
                },
                nextDoc         = {
                    schemaVersion: LMS_MODEL_LANE_SCHEMA_VERSION,
                    revision     : nextRevision,
                    lanes        : {
                        ...current.lanes,
                        [lane]: nextEntry
                    },
                    history      : [...current.history, historyEntry]
                };

            if (decisionsPath) {
                await writeFileAtomic(decisionsPath, `${JSON.stringify(nextDoc, null, 2)}\n`, {
                    fsModule,
                    mode: FILE_MODE
                });
            } else {
                memoryDoc = structuredClone(nextDoc);
            }

            lastKnownGood = structuredClone(nextDoc);

            return {
                ok      : true,
                status  : 'ok',
                changed : previousEntry.enabled !== enabled,
                lane,
                enabled,
                revision: nextRevision,
                entry   : structuredClone(nextEntry),
                lanes   : structuredClone(nextDoc.lanes),
                history : structuredClone(nextDoc.history)
            };
        });
    }

    /**
     * @summary Synchronously writes a validated observed residency snapshot atomically beside the
     * decision record.
     * @param {Object} observation Validated residency snapshot.
     * @returns {Object} The validated observation written.
     */
    function writeObservationSync(observation) {
        const validated = validateModelLaneObservation(observation);

        if (!validated.ok) {
            throw new TypeError(`writeObservationSync: ${validated.error}`);
        }

        if (observedPath) {
            writeFileAtomicSync(observedPath, `${JSON.stringify(validated.observation, null, 2)}\n`, {
                fsModule: syncFsModule,
                mode    : FILE_MODE
            });
        } else {
            memoryObservation = structuredClone(validated.observation);
        }

        return structuredClone(validated.observation);
    }

    /**
     * @summary Asynchronously writes a validated observed residency snapshot atomically.
     * @param {Object} observation Validated residency snapshot.
     * @returns {Promise<Object>}
     */
    async function writeObservation(observation) {
        const validated = validateModelLaneObservation(observation);

        if (!validated.ok) {
            throw new TypeError(`writeObservation: ${validated.error}`);
        }

        if (observedPath) {
            await writeFileAtomic(observedPath, `${JSON.stringify(validated.observation, null, 2)}\n`, {
                fsModule,
                mode: FILE_MODE
            });
        } else {
            memoryObservation = structuredClone(validated.observation);
        }

        return structuredClone(validated.observation);
    }

    /**
     * @summary Parses observed residency JSON without throwing.
     * @param {String} raw
     * @returns {Object}
     * @private
     */
    function parseObservationText(raw) {
        let parsed;

        try {
            parsed = JSON.parse(raw);
        } catch (error) {
            const message = `invalid JSON in ${LMS_MODEL_LANE_OBSERVED_FILENAME}: ${sanitizeRecordError(error)}`;

            return {
                ok               : false,
                exists           : true,
                brokenObservation: true,
                observation      : null,
                health           : {status: 'broken', error: message}
            };
        }

        const validated = validateModelLaneObservation(parsed);

        if (!validated.ok) {
            return {
                ok               : false,
                exists           : true,
                brokenObservation: true,
                observation      : null,
                health           : {status: 'broken', error: validated.error}
            };
        }

        return {
            ok               : true,
            exists           : true,
            brokenObservation: false,
            observation      : structuredClone(validated.observation),
            health           : {status: 'ok', error: null}
        };
    }

    /**
     * @summary Synchronously reads the observed residency snapshot without throwing.
     * @returns {Object}
     */
    function readObservationSync() {
        if (!observedPath) {
            return memoryObservation
                ? {
                    ok               : true,
                    exists           : true,
                    brokenObservation: false,
                    observation      : structuredClone(memoryObservation),
                    health           : {status: 'ok', error: null}
                }
                : {
                    ok               : true,
                    exists           : false,
                    brokenObservation: false,
                    observation      : null,
                    health           : {status: 'missing', error: null}
                };
        }

        try {
            return parseObservationText(syncFsModule.readFileSync(observedPath, 'utf8'));
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return {
                    ok               : true,
                    exists           : false,
                    brokenObservation: false,
                    observation      : null,
                    health           : {status: 'missing', error: null}
                };
            }

            const message = `unreadable ${LMS_MODEL_LANE_OBSERVED_FILENAME}: ${sanitizeRecordError(error)}`;

            return {
                ok               : false,
                exists           : true,
                brokenObservation: true,
                observation      : null,
                health           : {status: 'broken', error: message}
            };
        }
    }

    /**
     * @summary Asynchronously reads the observed residency snapshot without throwing.
     * @returns {Promise<Object>}
     */
    async function readObservation() {
        if (!observedPath) {
            return readObservationSync();
        }

        try {
            return parseObservationText(await fsModule.readFile(observedPath, 'utf8'));
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return {
                    ok               : true,
                    exists           : false,
                    brokenObservation: false,
                    observation      : null,
                    health           : {status: 'missing', error: null}
                };
            }

            const message = `unreadable ${LMS_MODEL_LANE_OBSERVED_FILENAME}: ${sanitizeRecordError(error)}`;

            return {
                ok               : false,
                exists           : true,
                brokenObservation: true,
                observation      : null,
                health           : {status: 'broken', error: message}
            };
        }
    }

    return {
        getDecisionsPath: () => decisionsPath,
        getObservedPath : () => observedPath,
        readDecisions,
        readDecisionsSync,
        readObservation,
        readObservationSync,
        setLane,
        writeObservation,
        writeObservationSync
    };
}
