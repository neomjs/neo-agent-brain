import crypto                                                      from 'crypto';
import {AsyncLocalStorage}                                         from 'node:async_hooks';
import {recordEmbeddingSubmissions as persistEmbeddingSubmissions} from './embeddingIdentityLedger.mjs';

const providerActivityContext = new AsyncLocalStorage();

/**
 * @summary Stable low-cardinality operation stages allowed in provider activity telemetry.
 * @type {ReadonlyArray<String>}
 */
export const PROVIDER_ACTIVITY_STAGES = Object.freeze([
    'adr-migration-embedding',
    'embedding-canary',
    'graph-ingestion-embedding',
    'kb-ask-synthesis',
    'kb-query-embedding',
    'kb-stale-embedding-repair',
    'kb-tenant-ingestion-embedding',
    'mc-import-reembed',
    'mc-message-backfill-embedding',
    'mc-mini-summary',
    'mc-query-embedding',
    'mc-session-summary',
    'mc-summary-embedding',
    'mc-wal-drain-embedding',
    'orchestrator-recovery-embedding',
    'rem-topology',
    'rem-tri-vector',
    'vector-maintenance-embedding',
    'unknown'
]);

/**
 * @summary Maximum SQLite lock wait allowed on provider-activity telemetry writes.
 * @type {Number}
 */
export const PROVIDER_ACTIVITY_BUSY_TIMEOUT_MS = 50;

/**
 * @summary Interval at which live producer processes refresh their liveness row in SQLite.
 * @type {Number}
 */
export const PROVIDER_ACTIVITY_HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * @summary Maximum heartbeat age before a producer epoch degrades from live to unknown, or to dead once a successor claims its slot.
 * @type {Number}
 */
export const PROVIDER_ACTIVITY_PRODUCER_TTL_MS = 35_000;

/**
 * @summary Multiplier on an activity's own role-class deadline before its in-flight row may be reaped.
 *
 * Reaping is NOT liveness inference: a dead writer's fresh row and a live writer's slow row are
 * byte-identical to age alone, so age only earns a reap past `factor x deadline`, where
 * the row is definitionally leaked regardless of who wrote it — every provider request carries a hard
 * client-side `timeoutMs`, and the row settles when that promise settles, so a started row that
 * outlives its class deadline by a wide margin has lost its settle by construction. The factor is the
 * safety margin that keeps this true across services whose per-class deadlines differ (a reader reaps
 * another service's rows with its own bounds; 4x dwarfs that variance) and across clock skew between
 * writer and reader processes. Unknown roles and unsupplied classes are never reaped: when in doubt,
 * the ledger over-reports demand rather than blinding it — fabricating idle is the unsafe direction
 * for every recovery consumer of this projection.
 * @type {Number}
 */
export const PROVIDER_ACTIVITY_REAP_FACTOR = 4;

/**
 * @summary Runs one collection operation with source-owned provider attribution in async context.
 * @param {Object} activity Stable stage/service attribution.
 * @param {Function} task Collection-operation thunk.
 * @returns {*}
 */
export function runWithProviderActivityContext(activity, task) {
    if (typeof task !== 'function') {
        throw new TypeError('providerActivityLedger: task must be a function');
    }

    return providerActivityContext.run({
        operationStage: activity?.operationStage || 'unknown',
        service       : activity?.service || 'unknown'
    }, task);
}

/**
 * @summary Returns the current source-owned collection attribution without inferring one.
 * @returns {Object|null}
 */
export function getProviderActivityContext() {
    return providerActivityContext.getStore() || null;
}

const ACTIVITY_ROLES         = new Set(['chat', 'embedding', 'unknown']);
const FAILURE_STAGES         = new Set(['provider', 'queue', 'unknown']);
const PRIORITIES             = new Set(['batch', 'interactive', 'unknown']);
const PROVIDERS              = new Set(['gemini', 'ollama', 'openAiCompatible', 'unknown']);
const QUEUE_DISPOSITIONS     = new Set(['neo-queued', 'not-applicable', 'unknown']);
const SERVICES               = new Set(['dream-pipeline', 'knowledge-base', 'memory-core', 'orchestrator', 'unknown']);
const STAGES                 = new Set(PROVIDER_ACTIVITY_STAGES);
const MAX_MODEL_NAME_CHARS   = 160;
const MAX_PRODUCER_KEY_CHARS = 160;

/**
 * @summary Normalizes one bounded exclusive producer-slot identifier, or returns `null` when absent/invalid.
 * @param {*} value Candidate producer-slot identifier.
 * @returns {String|null}
 */
function normalizeProducerKey(value) {
    if (typeof value !== 'string') return null;

    const trimmed = value.trim();

    return trimmed
        && trimmed.length <= MAX_PRODUCER_KEY_CHARS
        && /^[A-Za-z0-9._:@/-]+$/.test(trimmed)
        ? trimmed
        : null;
}

/**
 * @summary Normalizes one value against a closed telemetry vocabulary.
 * @param {*} value Candidate value.
 * @param {Set<String>} allowed Allowed values.
 * @returns {String}
 */
function normalizeEnum(value, allowed) {
    return typeof value === 'string' && allowed.has(value) ? value : 'unknown';
}

/**
 * @summary Retains only a bounded non-secret model identifier.
 * @param {*} value Candidate model identifier.
 * @returns {String}
 */
function normalizeModel(value) {
    if (typeof value !== 'string') return 'unknown';

    const trimmed        = value.trim(),
          slashCount     = (trimmed.match(/\//g) || []).length,
          credentialLike = /^(?:sk-|ghp_|github_pat_|glpat-|AIza)/i.test(trimmed),
          endpointLike   = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]|[a-z0-9.-]+\.[a-z]{2,}):\d+$/i.test(trimmed),
          pathLike       = /^(?:\/|[A-Za-z]:[\\/])/.test(trimmed) || trimmed.includes('..');

    return trimmed
        && trimmed.length <= MAX_MODEL_NAME_CHARS
        && !trimmed.includes('://')
        && !trimmed.includes('@')
        && slashCount <= 1
        && !credentialLike
        && !endpointLike
        && !pathLike
        && /^[A-Za-z0-9._:+/-]+$/.test(trimmed)
        ? trimmed
        : 'unknown';
}

/**
 * @summary Creates the bounded provider-activity table and its observer indexes.
 * @param {Object} db Open better-sqlite3 database.
 * @returns {void}
 */
export function ensureProviderActivitySchema(db) {
    if (!db) return;

    db.exec(`
        CREATE TABLE IF NOT EXISTS provider_activity_log (
            activity_id       TEXT PRIMARY KEY,
            service           TEXT NOT NULL,
            operation_stage   TEXT NOT NULL,
            role              TEXT NOT NULL,
            provider          TEXT NOT NULL,
            model             TEXT NOT NULL,
            priority          TEXT NOT NULL,
            enqueued_at       INTEGER NOT NULL,
            started_at        INTEGER,
            completed_at      INTEGER,
            queue_disposition TEXT NOT NULL,
            queue_wait_ms     INTEGER,
            execution_ms      INTEGER,
            success           INTEGER,
            failure_stage     TEXT,
            reaped_at         INTEGER,
            reap_disposition  TEXT,
            producer_epoch    TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_provider_activity_enqueued
            ON provider_activity_log(enqueued_at);
        CREATE INDEX IF NOT EXISTS idx_provider_activity_completed
            ON provider_activity_log(completed_at);
        CREATE INDEX IF NOT EXISTS idx_provider_activity_stage
            ON provider_activity_log(operation_stage);
        CREATE TABLE IF NOT EXISTS provider_activity_producers (
            producer_epoch TEXT PRIMARY KEY,
            producer_key   TEXT,
            service        TEXT NOT NULL,
            started_at     INTEGER NOT NULL,
            last_seen_at   INTEGER NOT NULL,
            stopped_at     INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_provider_activity_producers_last_seen
            ON provider_activity_producers(last_seen_at);
    `);

    // Additive migration for tables created before reaping or producer liveness existed. Column order
    // must match the CREATE above, so a migrated table and a fresh one are indistinguishable to readers.
    const columns = db.prepare(`PRAGMA table_info(provider_activity_log)`).all().map(column => column.name);

    if (!columns.includes('reaped_at')) {
        db.exec(`ALTER TABLE provider_activity_log ADD COLUMN reaped_at INTEGER`);
    }
    if (!columns.includes('reap_disposition')) {
        db.exec(`ALTER TABLE provider_activity_log ADD COLUMN reap_disposition TEXT`);
    }
    if (!columns.includes('producer_epoch')) {
        db.exec(`ALTER TABLE provider_activity_log ADD COLUMN producer_epoch TEXT`);
    }

    const producerColumns = db.prepare(`PRAGMA table_info(provider_activity_producers)`).all().map(column => column.name);

    if (!producerColumns.includes('producer_key')) {
        db.exec(`ALTER TABLE provider_activity_producers ADD COLUMN producer_key TEXT`);
    }
    if (!producerColumns.includes('stopped_at')) {
        db.exec(`ALTER TABLE provider_activity_producers ADD COLUMN stopped_at INTEGER`);
    }

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_provider_activity_producer_epoch
            ON provider_activity_log(producer_epoch);
        CREATE INDEX IF NOT EXISTS idx_provider_activity_producers_key
            ON provider_activity_producers(producer_key, last_seen_at);
    `);
}

/**
 * @summary Upserts the liveness heartbeat row for one producer epoch.
 * @param {Object} db Open better-sqlite3 database.
 * @param {Object} [options]
 * @param {String} options.producerEpoch Non-empty producer epoch identifier.
 * @param {String|null} [options.producerKey=null] Optional exclusive producer-slot identifier finer than `service`.
 * @param {String} [options.service='unknown'] Owning service identifier.
 * @param {Number} [options.now=Date.now()] Heartbeat timestamp in epoch ms.
 * @returns {void}
 */
export function touchProviderActivityProducer(db, {producerEpoch, producerKey = null, service = 'unknown', now = Date.now()} = {}) {
    const normalizedEpoch = typeof producerEpoch === 'string' ? producerEpoch.trim() : '';

    if (!db || !normalizedEpoch || !Number.isFinite(now)) return;

    db.prepare(`
        INSERT INTO provider_activity_producers (
            producer_epoch, producer_key, service, started_at, last_seen_at, stopped_at
        ) VALUES (
            @producerEpoch, @producerKey, @service, @now, @now, NULL
        )
        ON CONFLICT(producer_epoch) DO UPDATE SET
            producer_key = COALESCE(excluded.producer_key, producer_key),
            last_seen_at = MAX(last_seen_at, excluded.last_seen_at)
    `).run({
        producerEpoch: normalizedEpoch,
        producerKey  : normalizeProducerKey(producerKey),
        service      : normalizeEnum(service, SERVICES),
        now
    });
}

/**
 * @summary Records one producer epoch's own explicit stop boundary in SQLite.
 *
 * A suspended process (for example during host sleep) executes no code and cannot emit a stop
 * record. Writing `stopped_at` therefore gives readers positive proof that this epoch has ended.
 * @param {Object} db Open better-sqlite3 database.
 * @param {Object} [options]
 * @param {String} options.producerEpoch Non-empty producer epoch identifier.
 * @param {Number} [options.now=Date.now()] Stop timestamp in epoch ms.
 * @returns {void}
 */
export function stopProviderActivityProducer(db, {producerEpoch, now = Date.now()} = {}) {
    const normalizedEpoch = typeof producerEpoch === 'string' ? producerEpoch.trim() : '';

    if (!db || !normalizedEpoch || !Number.isFinite(now)) return;

    db.prepare(`
        UPDATE provider_activity_producers
           SET stopped_at   = COALESCE(stopped_at, @now),
               last_seen_at = MAX(last_seen_at, @now)
         WHERE producer_epoch = @producerEpoch
    `).run({
        producerEpoch: normalizedEpoch,
        now
    });
}

/**
 * @summary Starts an unref'd best-effort heartbeat keeping one producer epoch live in SQLite.
 * @param {Object} db Open better-sqlite3 database.
 * @param {Object} [options]
 * @param {String} [options.producerEpoch=crypto.randomUUID()] Producer epoch identifier.
 * @param {String|null} [options.producerKey=null] Optional exclusive producer-slot identifier finer than `service`.
 * @param {String} [options.service='unknown'] Owning service identifier.
 * @param {Number} [options.intervalMs=PROVIDER_ACTIVITY_HEARTBEAT_INTERVAL_MS] Heartbeat cadence.
 * @param {Function} [options.now=Date.now] Clock seam returning epoch ms.
 * @param {Function|null} [options.onTouchFailure=null] Optional failure observer invoked when a heartbeat write throws.
 * @param {Boolean} [options.registerExitHandler=true] When true, records `stopped_at` on clean Node process exit.
 * @returns {{db: Object, producerEpoch: String, getProducerKey: Function, setProducerKey: Function, touch: Function, stop: Function}}
 */
export function startProviderActivityHeartbeat(db, {
    producerEpoch       = crypto.randomUUID(),
    producerKey         = null,
    service             = 'unknown',
    intervalMs          = PROVIDER_ACTIVITY_HEARTBEAT_INTERVAL_MS,
    now                 = Date.now,
    onTouchFailure      = null,
    registerExitHandler = true
} = {}) {
    let currentProducerKey = normalizeProducerKey(producerKey),
        stopped            = false,
        timer              = null;

    const onExit = () => {
        stop({recordStop: true});
    };

    const detachExit = () => {
        if (registerExitHandler) {
            process.off('exit', onExit);
        }
    };

    const stop = ({recordStop = true, ts = now()} = {}) => {
        if (timer !== null) {
            clearInterval(timer);
            timer = null;
        }
        detachExit();

        if (stopped) return;
        stopped = true;

        if (recordStop && db && db.open !== false && typeof producerEpoch === 'string' && producerEpoch.trim() && Number.isFinite(ts)) {
            try {
                stopProviderActivityProducer(db, {producerEpoch, now: ts});
            } catch {
                // Best-effort teardown: clean shutdown must never throw from telemetry bookkeeping.
            }
        }
    };

    const touch = (ts = now()) => {
        if (stopped || !db || db.open === false) {
            stop({recordStop: false});
            return false;
        }
        if (typeof producerEpoch !== 'string' || !producerEpoch.trim() || !Number.isFinite(ts)) {
            return false;
        }

        try {
            touchProviderActivityProducer(db, {
                producerEpoch,
                producerKey: currentProducerKey,
                service,
                now        : ts
            });
            return true;
        } catch (error) {
            try {
                Promise.resolve(onTouchFailure?.(error)).catch(() => {});
            } catch {
                // Swallow observer failure so diagnostics never destabilize producers.
            }
            return false;
        }
    };

    const setProducerKey = (nextProducerKey, ts = now()) => {
        currentProducerKey = normalizeProducerKey(nextProducerKey);
        return touch(ts);
    };

    touch();

    if (registerExitHandler) {
        process.once('exit', onExit);
    }

    if (Number.isFinite(intervalMs) && intervalMs > 0) {
        timer = setInterval(() => touch(), intervalMs);
        timer.unref?.();
    }

    return {
        db,
        producerEpoch,
        getProducerKey: () => currentProducerKey,
        setProducerKey,
        touch,
        stop
    };
}

/**
 * @summary Attaches or refreshes one recorder service's producer heartbeat for its active SQLite handle.
 * @param {Object} recorder Recorder instance owning `db`, `producerEpoch`, `producerSlotKey`, and `providerActivityHeartbeat`.
 * @param {Object} options
 * @param {String} options.service Owning service identifier.
 * @param {Function|null} [options.onTouchFailure=null] Optional heartbeat-write failure observer.
 * @returns {void}
 */
export function attachRecorderProviderActivityHeartbeat(recorder, {service, onTouchFailure = null} = {}) {
    if (!recorder?.db) return;

    if (!recorder.providerActivityHeartbeat || recorder.providerActivityHeartbeat.db !== recorder.db) {
        detachRecorderProviderActivityHeartbeat(recorder);
        recorder.providerActivityHeartbeat = startProviderActivityHeartbeat(recorder.db, {
            producerKey: recorder.producerSlotKey || null,
            service,
            onTouchFailure
        });
        recorder.producerEpoch = recorder.providerActivityHeartbeat.producerEpoch;
    }
}

/**
 * @summary Stops and detaches one recorder service's active producer heartbeat.
 * @param {Object} recorder Recorder instance.
 * @returns {void}
 */
export function detachRecorderProviderActivityHeartbeat(recorder) {
    if (!recorder) return;

    recorder.providerActivityHeartbeat?.stop();
    recorder.providerActivityHeartbeat = null;
    recorder.producerEpoch             = null;
}

/**
 * @summary Claims an exclusive producer slot key on a recorder service once its process owns that slot.
 * @param {Object} recorder Recorder instance.
 * @param {String|null} producerKey Exclusive slot key finer than `service`, or `null` to clear.
 * @returns {void}
 */
export function claimRecorderProducerSlot(recorder, producerKey) {
    if (!recorder) return;

    recorder.producerSlotKey = normalizeProducerKey(producerKey);
    recorder.providerActivityHeartbeat?.setProducerKey(recorder.producerSlotKey);
}

const RECORDER_PROVIDER_ACTIVITY_MUTATIONS = new Map([
    ['complete', {fn: completeProviderActivity, label: 'provider completion', publishSuccess: true,  touch: true}],
    ['refine',   {fn: refineProviderActivity,   label: 'provider-dispatch',   publishSuccess: false, touch: false}],
    ['start',    {fn: startProviderActivity,    label: 'provider-start',      publishSuccess: false, touch: true}]
]);

/**
 * @summary Persists one bounded provider admission boundary for a recorder service.
 * @param {Object} recorder Recorder instance owning `db`, `producerEpoch`, `providerActivityHeartbeat`, and `providerActivityStatusWriter`.
 * @param {Object} [entry={}] Provider activity descriptor.
 * @param {Object} [context] Recorder logging context (`logger`, `logPrefix`).
 * @returns {String|null} Opaque activity id, or `null` when unavailable or failed.
 */
export function beginRecorderProviderActivity(recorder, entry = {}, {logger = null, logPrefix = '[RecorderService]'} = {}) {
    if (!recorder?.db) {
        recorder?.providerActivityStatusWriter?.publishFailure(Date.now());
        return null;
    }

    try {
        recorder.ensureProviderActivityHeartbeat();
        recorder.providerActivityHeartbeat?.touch();

        return beginProviderActivity(recorder.db, {
            ...entry,
            producerEpoch: entry.producerEpoch !== undefined ? entry.producerEpoch : recorder.producerEpoch
        });
    } catch (error) {
        recorder.providerActivityStatusWriter?.publishFailure(Date.now());
        logger?.warn(`${logPrefix} Failed to persist provider admission telemetry:`, error.message);
        return null;
    }
}

/**
 * @summary Persists a `start`, `refine`, or `complete` lifecycle transition for a recorder service.
 * @param {Object} recorder Recorder instance owning `db`, `providerActivityHeartbeat`, and `providerActivityStatusWriter`.
 * @param {'start'|'refine'|'complete'} operation Lifecycle mutation to execute.
 * @param {String} activityId Opaque activity id.
 * @param {*} payload Operation-specific argument (`startedAt`, dispatch refinement, or completion outcome).
 * @param {Object} [context] Recorder logging context (`logger`, `logPrefix`).
 * @returns {void}
 */
export function runRecorderProviderActivityMutation(recorder, operation, activityId, payload, {logger = null, logPrefix = '[RecorderService]'} = {}) {
    const spec = RECORDER_PROVIDER_ACTIVITY_MUTATIONS.get(operation);

    if (!spec) {
        throw new TypeError(`providerActivityLedger: unsupported recorder mutation '${operation}'`);
    }
    if (!activityId) return;
    if (!recorder?.db) {
        recorder?.providerActivityStatusWriter?.publishFailure(Date.now());
        return;
    }

    try {
        spec.fn(recorder.db, activityId, payload);

        if (spec.touch) {
            recorder.providerActivityHeartbeat?.touch();
        }
        if (spec.publishSuccess) {
            recorder.providerActivityStatusWriter?.publishSuccess(Date.now());
        }
    } catch (error) {
        recorder.providerActivityStatusWriter?.publishFailure(Date.now());
        logger?.warn(`${logPrefix} Failed to persist ${spec.label} telemetry:`, error.message);
    }
}

/**
 * @summary Persists batch embedding submission identities for a recorder service without publishing failure on absent DB.
 * @param {Object} recorder Recorder instance owning `db` and `providerActivityStatusWriter`.
 * @param {Object} [options] Batch identity options (`texts`, `submittedAt`).
 * @param {Object} [context] Recorder attribution and logging context (`logger`, `logPrefix`, `source`).
 * @returns {void}
 */
export function recordRecorderEmbeddingSubmissions(recorder, {texts = [], submittedAt = Date.now()} = {}, {logger = null, logPrefix = '[RecorderService]', source = 'unknown'} = {}) {
    if (!recorder?.db) return;

    try {
        persistEmbeddingSubmissions(recorder.db, {
            source,
            submittedAt,
            texts
        });
        recorder.providerActivityStatusWriter?.publishSuccess(Date.now());
    } catch (error) {
        recorder.providerActivityStatusWriter?.publishFailure(Date.now());
        logger?.warn(`${logPrefix} Failed to persist embedding identity telemetry:`, error.message);
    }
}

/**
 * @summary Persists one provider activity admission boundary without retaining payloads or identity.
 * @param {Object} db Open better-sqlite3 database.
 * @param {Object} entry Bounded activity descriptor.
 * @returns {String} Opaque activity id.
 */
export function beginProviderActivity(db, entry = {}) {
    const
        activityId       = crypto.randomUUID(),
        enqueuedAt       = Number.isFinite(entry.enqueuedAt) ? entry.enqueuedAt : Date.now(),
        queueDisposition = normalizeEnum(entry.queueDisposition, QUEUE_DISPOSITIONS),
        startedAt        = Number.isFinite(entry.startedAt) ? entry.startedAt : null,
        queueWaitMs      = queueDisposition === 'neo-queued' && startedAt !== null
            ? Math.max(0, startedAt - enqueuedAt)
            : null,
        producerEpoch    = typeof entry.producerEpoch === 'string' && entry.producerEpoch.trim()
            ? entry.producerEpoch.trim()
            : null;

    db.prepare(`
        INSERT INTO provider_activity_log (
            activity_id, service, operation_stage, role, provider, model, priority,
            enqueued_at, started_at, completed_at, queue_disposition, queue_wait_ms,
            execution_ms, success, failure_stage, producer_epoch
        ) VALUES (
            @activity_id, @service, @operation_stage, @role, @provider, @model, @priority,
            @enqueued_at, @started_at, NULL, @queue_disposition, @queue_wait_ms,
            NULL, NULL, NULL, @producer_epoch
        )
    `).run({
        activity_id      : activityId,
        service          : normalizeEnum(entry.service, SERVICES),
        operation_stage  : normalizeEnum(entry.operationStage, STAGES),
        role             : normalizeEnum(entry.role, ACTIVITY_ROLES),
        provider         : normalizeEnum(entry.provider, PROVIDERS),
        model            : normalizeModel(entry.model),
        priority         : normalizeEnum(entry.priority, PRIORITIES),
        enqueued_at      : enqueuedAt,
        started_at       : startedAt,
        queue_disposition: queueDisposition,
        queue_wait_ms    : queueWaitMs,
        producer_epoch   : producerEpoch
    });

    return activityId;
}

/**
 * @summary Marks the provider execution boundary for an admitted queued activity.
 *
 * A start is positive proof of life, so it clears a prior `abandoned` reap: that disposition inferred
 * "no live caller remains to dispatch this" from age alone, and the start refutes it. Clearing
 * resurrects the row into the in-flight counts it truthfully belongs to.
 * @param {Object} db Open better-sqlite3 database.
 * @param {String} activityId Opaque activity id.
 * @param {Number} [startedAt=Date.now()] Provider-start timestamp.
 * @returns {void}
 */
export function startProviderActivity(db, activityId, startedAt = Date.now()) {
    if (!activityId || !Number.isFinite(startedAt)) return;

    db.prepare(`
        UPDATE provider_activity_log
           SET started_at = @startedAt,
               queue_wait_ms = CASE
                   WHEN queue_disposition = 'neo-queued' THEN MAX(0, @startedAt - enqueued_at)
                   ELSE NULL
               END,
               reaped_at        = NULL,
               reap_disposition = NULL
         WHERE activity_id = @activityId
           AND completed_at IS NULL
    `).run({activityId, startedAt});
}

/**
 * @summary Refines one admitted row with the model selected by provider-owned dispatch code.
 * @param {Object} db Open better-sqlite3 database.
 * @param {String} activityId Opaque activity id.
 * @param {Object} activity Dispatch-bound activity refinement.
 * @returns {void}
 */
export function refineProviderActivity(db, activityId, activity = {}) {
    if (!activityId || !Object.hasOwn(activity, 'model')) return;

    db.prepare(`
        UPDATE provider_activity_log
           SET model = @model
         WHERE activity_id = @activityId
           AND completed_at IS NULL
    `).run({
        activityId,
        model: normalizeModel(activity.model)
    });
}

/**
 * @summary Completes one provider activity lifecycle with bounded structural outcome data.
 *
 * A reaped row is terminal bookkeeping, not an in-flight request: its settle arriving after the reap
 * is the lost settle finally landing, so the guard absorbs it — a reaped record is neither success
 * nor failure and must never surface as a completion.
 * @param {Object} db Open better-sqlite3 database.
 * @param {String} activityId Opaque activity id.
 * @param {Object} outcome Completion data.
 * @returns {void}
 */
export function completeProviderActivity(db, activityId, outcome = {}) {
    if (!activityId) return;

    const completedAt = Number.isFinite(outcome.completedAt) ? outcome.completedAt : Date.now();

    db.prepare(`
        UPDATE provider_activity_log
           SET completed_at = @completedAt,
               execution_ms = CASE
                   WHEN started_at IS NULL THEN NULL
                   ELSE MAX(0, @completedAt - started_at)
               END,
               success = @success,
               failure_stage = @failureStage
         WHERE activity_id = @activityId
           AND completed_at IS NULL
           AND reaped_at IS NULL
    `).run({
        activityId,
        completedAt,
        success     : outcome.success === true ? 1 : 0,
        failureStage: outcome.success === true ? null : normalizeEnum(outcome.failureStage, FAILURE_STAGES)
    });
}

/**
 * @summary Creates queue lifecycle callbacks that forward only bounded activity metadata to a recorder.
 * Recorder failures are swallowed so diagnostics cannot change provider scheduling or results.
 * @param {Object} options Lifecycle configuration.
 * @returns {Object}
 */
export function createProviderActivityLifecycle({recorder, activity = {}, queueDisposition = 'neo-queued'} = {}) {
    let activityId              = null,
        dispatchedModel         = null,
        dispatchModelConflicted = false;

    const invoke = (method, ...args) => {
        try {
            return recorder?.[method]?.(...args);
        } catch {
            return null;
        }
    };

    return {
        onEnqueued({enqueuedAt}) {
            activityId = invoke('beginProviderActivity', {
                ...activity,
                enqueuedAt,
                queueDisposition
            }) || null;
        },

        onStarted({startedAt}) {
            invoke('startProviderActivity', activityId, startedAt);
        },

        onDispatch(dispatchActivity = {}) {
            if (!Object.hasOwn(dispatchActivity, 'model')) return;

            const model = dispatchActivity.model;

            if (dispatchModelConflicted) return;
            if (dispatchedModel === null) {
                dispatchedModel = model;
            } else if (model !== dispatchedModel) {
                dispatchModelConflicted = true;
            } else {
                return;
            }

            invoke('refineProviderActivity', activityId, {
                model: dispatchModelConflicted ? 'unknown' : model
            });
        },

        onSettled({completedAt, failureStage = 'provider', success}) {
            invoke('completeProviderActivity', activityId, {
                completedAt,
                failureStage,
                success
            });
        }
    };
}

/**
 * @summary Executes a provider call that has no Neo-owned queue while recording a truthful null wait.
 * @param {Object} options Activity wrapper options.
 * @param {Function} options.task Provider-call thunk.
 * @param {Object} [options.recorder] Best-effort provider activity recorder.
 * @param {Object} [options.activity] Bounded activity descriptor.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @returns {Promise<*>}
 */
export async function observeUnqueuedProviderActivity({task, recorder, activity = {}, now = Date.now}) {
    const lifecycle = createProviderActivityLifecycle({
        recorder,
        activity,
        queueDisposition: 'not-applicable'
    });
    const startedAt = now();

    lifecycle.onEnqueued({enqueuedAt: startedAt});
    lifecycle.onStarted({startedAt});

    try {
        const result = await task();

        lifecycle.onSettled({completedAt: now(), success: true});
        return result;
    } catch (error) {
        lifecycle.onSettled({completedAt: now(), success: false});
        throw error;
    }
}

/**
 * @summary Reaps in-flight rows whose age exceeds their own role-class deadline by `factor`.
 *
 * Marks — never deletes — definitionally-leaked records so the live-demand projections stop counting
 * them while the evidence stays queryable. Two dispositions, because the two leak shapes differ:
 *
 * - `unsettled` (started, never completed): the provider request carries a hard client-side
 *   `timeoutMs` and the row settles when that promise settles, so a started row older than
 *   `factor x deadline` has lost its settle by construction (process death, provider-side work
 *   stranded past a client disconnect, a boundary crossed mid-flight). Terminal: a settle landing
 *   after the reap is the lost settle, and `completeProviderActivity` absorbs it.
 * - `abandoned` (never started): the abort path settles a live caller's queued row, so a queued row
 *   older than `factor x deadline` is a lost settle with overwhelming probability — but a caller
 *   without a cancellation signal in a starvation regime could still be legitimately waiting.
 *   Reversible on proof of life: `startProviderActivity` clears the reap and the row rejoins the
 *   counts.
 *
 * The bound derives from the item's own class — `deadlineMsByRole` maps the row's `role` to the
 * widest deadline the CALLER can cite for that class from its own config (the embedding deadline is
 * a shared leaf; chat deadlines vary by service and the factor absorbs the variance). Rows whose
 * role has no supplied deadline, and `unknown` rows, are never reaped: when provenance is missing the
 * ledger keeps counting, because fabricated idleness is the unsafe direction for recovery consumers.
 *
 * @param {Object} db Open better-sqlite3 database.
 * @param {Object} options Reap bounds.
 * @param {Object<String,Number>} [options.deadlineMsByRole=null] Role-class deadline map, e.g. `{embedding: 300000}`.
 * @param {Number} [options.now=Date.now()] Observation epoch.
 * @param {Number} [options.factor=PROVIDER_ACTIVITY_REAP_FACTOR] Deadline multiplier.
 * @returns {{abandoned: Number, unsettled: Number}} Rows reaped by this call, per disposition.
 */
export function reapProviderActivity(db, {deadlineMsByRole = null, now = Date.now(), factor = PROVIDER_ACTIVITY_REAP_FACTOR} = {}) {
    const reaped = {abandoned: 0, unsettled: 0};

    if (!db || !deadlineMsByRole || !Number.isFinite(now)) return reaped;

    const safeFactor = Number.isFinite(factor) && factor > 0 ? factor : PROVIDER_ACTIVITY_REAP_FACTOR;

    for (const [role, deadlineMs] of Object.entries(deadlineMsByRole)) {
        if (!ACTIVITY_ROLES.has(role) || role === 'unknown') continue;
        if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) continue;

        const bound = deadlineMs * safeFactor;

        reaped.unsettled += db.prepare(`
            UPDATE provider_activity_log
               SET reaped_at        = @now,
                   reap_disposition = 'unsettled'
             WHERE completed_at IS NULL
               AND reaped_at    IS NULL
               AND started_at   IS NOT NULL
               AND role = @role
               AND @now - started_at > @bound
        `).run({now, role, bound}).changes;

        reaped.abandoned += db.prepare(`
            UPDATE provider_activity_log
               SET reaped_at        = @now,
                   reap_disposition = 'abandoned'
             WHERE completed_at IS NULL
               AND reaped_at    IS NULL
               AND started_at   IS NULL
               AND role = @role
               AND @now - enqueued_at > @bound
        `).run({now, role, bound}).changes;
    }

    return reaped;
}

/**
 * @summary Returns bounded aggregate, in-flight, and recent provider activity projections.
 *
 * When `activityDeadlineMs` is supplied the read reaps first (`reapProviderActivity`), so a snapshot
 * never reports a count the ledger itself can see is stale — the reap cadence rides the existing
 * poll/read paths rather than a dedicated timer. Reaped rows stay in the table and surface under
 * `reaped` with their disposition; they are excluded from every in-flight count and are never
 * reported as completions.
 *
 * When `producerLivenessTtlMs` is positive, uncompleted unreaped rows join `provider_activity_producers`
 * by `producer_epoch`: a producer is classified dead ONLY on positive evidence a suspended producer
 * cannot produce — either its own explicit stop record (`stopped_at IS NOT NULL`) or a stale heartbeat
 * (`now - last_seen_at > producerLivenessTtlMs`) superseded by a newer epoch for the same exclusive
 * `producer_key`. Dead-producer rows leave live demand while staying retained in `provider_activity_log`.
 * Stale heartbeats without positive proof of death (for example after host sleep, an event-loop stall,
 * or failing heartbeat writes), missing/unregistered epochs, and reads without a liveness TTL all fail
 * closed as unknown: they stay counted in live demand and increment `unknownLivenessInFlight`.
 * @param {Object} db Open better-sqlite3 database.
 * @param {Object} options Observer bounds.
 * @param {Object<String,Number>} [options.activityDeadlineMs=null] Role-class deadline map enabling reap-on-read.
 * @param {Number} [options.reapFactor=PROVIDER_ACTIVITY_REAP_FACTOR] Deadline multiplier for reap-on-read.
 * @param {Number|null} [options.producerLivenessTtlMs=null] Heartbeat freshness window; stale epochs without death proof fail closed as unknown.
 * @returns {Object}
 */
export function getProviderActivityMetrics(db, {
    sinceTs,
    limit,
    now                   = Date.now(),
    nativeAdmissionCaps   = null,
    activityDeadlineMs    = null,
    reapFactor            = PROVIDER_ACTIVITY_REAP_FACTOR,
    producerLivenessTtlMs = null
} = {}) {
    const reapedThisRead = activityDeadlineMs
        ? reapProviderActivity(db, {deadlineMsByRole: activityDeadlineMs, now, factor: reapFactor})
        : {abandoned: 0, unsettled: 0};

    const
        hasLivenessTtl = Number.isFinite(producerLivenessTtlMs) && producerLivenessTtlMs > 0,
        livenessParams = {
            hasLivenessTtl       : hasLivenessTtl ? 1 : 0,
            now,
            producerLivenessTtlMs: hasLivenessTtl ? producerLivenessTtlMs : 0
        },
        deadProducerPredicate = `(
            p.producer_epoch IS NOT NULL
            AND (
                p.stopped_at IS NOT NULL
                OR (
                    (@now - p.last_seen_at) > @producerLivenessTtlMs
                    AND p.producer_key IS NOT NULL
                    AND EXISTS (
                        SELECT 1
                          FROM provider_activity_producers s
                         WHERE s.producer_key   = p.producer_key
                           AND s.producer_epoch != p.producer_epoch
                           AND s.last_seen_at   > p.last_seen_at
                    )
                )
            )
        )`,
        liveOrUnknownSql = `(@hasLivenessTtl = 0 OR NOT ${deadProducerPredicate})`,
        unknownPredicate = `(
            @hasLivenessTtl = 0
            OR a.producer_epoch IS NULL
            OR p.producer_epoch IS NULL
            OR (
                p.stopped_at IS NULL
                AND (@now - p.last_seen_at) > @producerLivenessTtlMs
                AND NOT ${deadProducerPredicate}
            )
        )`;

    const
        aggregates = db.prepare(`
            SELECT a.service, a.operation_stage, a.role, a.provider, a.model, a.priority, a.queue_disposition,
                   COUNT(*) AS calls,
                   SUM(CASE WHEN a.success = 0 THEN 1 ELSE 0 END) AS failures,
                   SUM(CASE WHEN a.completed_at IS NULL AND a.reaped_at IS NULL AND ${liveOrUnknownSql} THEN 1 ELSE 0 END) AS in_flight,
                   ROUND(AVG(a.queue_wait_ms), 2) AS avg_queue_wait_ms,
                   MAX(a.queue_wait_ms) AS max_queue_wait_ms,
                   ROUND(AVG(a.execution_ms), 2) AS avg_execution_ms,
                   MAX(a.execution_ms) AS max_execution_ms,
                   MAX(COALESCE(a.completed_at, a.started_at, a.enqueued_at)) AS last_seen_at
              FROM provider_activity_log a
              LEFT JOIN provider_activity_producers p ON p.producer_epoch = a.producer_epoch
             WHERE a.enqueued_at >= @sinceTs
             GROUP BY a.service, a.operation_stage, a.role, a.provider, a.model, a.priority, a.queue_disposition
             ORDER BY calls DESC, a.operation_stage ASC
             LIMIT @limit
        `).all({sinceTs, limit, ...livenessParams}),
        totalActivities = db.prepare(`
            SELECT COUNT(*) AS total
              FROM provider_activity_log
             WHERE enqueued_at >= @sinceTs
        `).get({sinceTs})?.total || 0,
        // In-flight work is bounded by `limit`, never by the historical lookback. A caller may narrow
        // `sinceTs` to recent completions, but an unresolved provider call older than that window is
        // still live demand. Filtering it out manufactures an "idle" provider from an active one — the
        // unsafe direction for every recovery consumer of this projection. REAPED rows are excluded:
        // they are leaked bookkeeping, not demand.
        inFlightCounts = db.prepare(`
            SELECT COUNT(*) AS total,
                   SUM(CASE WHEN ${unknownPredicate} THEN 1 ELSE 0 END) AS unknown_total
              FROM provider_activity_log a
              LEFT JOIN provider_activity_producers p ON p.producer_epoch = a.producer_epoch
             WHERE a.completed_at IS NULL
               AND a.reaped_at    IS NULL
               AND ${liveOrUnknownSql}
        `).get(livenessParams),
        totalInFlight           = inFlightCounts?.total || 0,
        unknownLivenessInFlight = inFlightCounts?.unknown_total || 0,
        totalRecentCompletions  = db.prepare(`
            SELECT COUNT(*) AS total
              FROM provider_activity_log
             WHERE completed_at >= @sinceTs
        `).get({sinceTs})?.total || 0,
        inFlightRows = db.prepare(`
            SELECT a.activity_id, a.service, a.operation_stage, a.role, a.provider, a.model, a.priority,
                   a.enqueued_at, a.started_at, a.queue_disposition, a.queue_wait_ms
              FROM provider_activity_log a
              LEFT JOIN provider_activity_producers p ON p.producer_epoch = a.producer_epoch
             WHERE a.completed_at IS NULL
               AND a.reaped_at    IS NULL
               AND ${liveOrUnknownSql}
             ORDER BY a.enqueued_at ASC, a.activity_id ASC
             LIMIT @limit
        `).all({limit, ...livenessParams}),
        recentRows = db.prepare(`
            SELECT activity_id, service, operation_stage, role, provider, model, priority,
                   enqueued_at, started_at, completed_at, queue_disposition, queue_wait_ms,
                   execution_ms, success, failure_stage
              FROM provider_activity_log
             WHERE completed_at >= @sinceTs
             ORDER BY completed_at DESC, activity_id ASC
             LIMIT @limit
        `).all({sinceTs, limit}),
        // Reaped rows are retained evidence, not demand and not completions. `reaped_at` is Neo
        // bookkeeping, so it deliberately does NOT feed `last_seen_at` — that field answers "when
        // did the provider last see traffic", and a reap is not provider traffic.
        totalReaped = db.prepare(`
            SELECT COUNT(*) AS total
              FROM provider_activity_log
             WHERE reaped_at IS NOT NULL
        `).get()?.total || 0,
        reapedRows = db.prepare(`
            SELECT activity_id, service, operation_stage, role, provider, model, priority,
                   enqueued_at, started_at, queue_disposition, queue_wait_ms,
                   reaped_at, reap_disposition
              FROM provider_activity_log
             WHERE reaped_at IS NOT NULL
             ORDER BY reaped_at DESC, activity_id ASC
             LIMIT @limit
        `).all({limit});

    const projectBase = row => ({
        activityId      : row.activity_id,
        service         : row.service,
        operationStage  : row.operation_stage,
        role            : row.role,
        provider        : row.provider,
        model           : row.model,
        priority        : row.priority,
        enqueuedAt      : new Date(row.enqueued_at).toISOString(),
        startedAt       : row.started_at === null ? null : new Date(row.started_at).toISOString(),
        queueDisposition: row.queue_disposition,
        queueWaitMs     : row.queue_wait_ms ?? null
    });

    // NATIVE ADMISSION DEMAND, derived from rows rather than from a second source of truth.
    //
    // Once the producer opens its row BEFORE admission and starts it only after acquiring a slot,
    // the queue's live state is already in the table: a row with no `started_at` is waiting, a
    // started row with no `completed_at` is executing. No separate admission store is needed, and a
    // process-local getter could not have answered this anyway — the observer is a different OS
    // process from the producer.
    //
    // A LIMITER IS PER PROCESS, SO THE PROJECTION MUST BE PER SERVICE. This table is shared: the
    // Knowledge Base and Memory Core are separate OS processes, each with its OWN static
    // `TextEmbeddingService` limiter. Grouping by provider alone sums them, so two well-behaved
    // processes at cap 4 project as `{cap: 4, executing: 8}` — a cap violation that never happened.
    // A fabricated alarm is worse than no instrument: it sends an operator to fix a limiter that is
    // working. @neo-gpt found this by reasoning about the deployment topology, not the row shape.
    //
    // Keyed `service::provider`, and the caller supplies caps under the same key, so a cap can only
    // ever label the demand of the process that declared it.
    //
    // `cap` is INJECTED by the caller, which reads the config leaf at its own use site — this module
    // must not import AiConfig. A caller supplies a cap for ITS OWN service only, so any other
    // service's rows report `cap: null`: unknown, honestly. A fabricated `0` would read as
    // "admission is closed", the most alarming possible value, when the truth is only that this
    // reader has no authority over that process's ceiling.
    const nativeAdmission = {};

    for (const row of db.prepare(`
        SELECT a.service, a.provider,
               SUM(CASE WHEN a.started_at IS NULL THEN 1 ELSE 0 END) AS waiting,
               SUM(CASE WHEN a.started_at IS NOT NULL THEN 1 ELSE 0 END) AS executing
          FROM provider_activity_log a
          LEFT JOIN provider_activity_producers p ON p.producer_epoch = a.producer_epoch
         WHERE a.completed_at IS NULL
           AND a.reaped_at    IS NULL
           AND a.queue_disposition = 'neo-queued'
           AND ${liveOrUnknownSql}
         GROUP BY a.service, a.provider
    `).all(livenessParams)) {
        nativeAdmission[`${row.service}::${row.provider}`] = {
            service  : row.service,
            provider : row.provider,
            cap      : nativeAdmissionCaps?.[`${row.service}::${row.provider}`] ?? null,
            executing: row.executing || 0,
            waiting  : row.waiting   || 0
        }
    }

    // A cap that was declared but has no live demand must still be reported. Omitting it makes a
    // configured-but-idle queue indistinguishable from one that does not exist, and "no rows" is
    // exactly what a wedged plane looks like from the wrong angle.
    for (const [key, cap] of Object.entries(nativeAdmissionCaps || {})) {
        const [service, provider] = key.split('::');

        // A malformed key is SKIPPED, not emitted with `provider: undefined`. A garbage row in a
        // public projection is worse than a missing one: a consumer cannot tell it from a real
        // provider it has never heard of, and the field is declared required-and-typed.
        if (!service || !provider) continue;

        nativeAdmission[key] ??= {service, provider, cap, executing: 0, waiting: 0}
    }

    return {
        status                    : 'ok',
        nativeAdmission,
        totalActivities,
        totalInFlight,
        unknownLivenessInFlight,
        totalRecentCompletions,
        totalReaped,
        inFlightTruncated         : totalInFlight > inFlightRows.length,
        recentCompletionsTruncated: totalRecentCompletions > recentRows.length,
        reapedTruncated           : totalReaped > reapedRows.length,
        reapedThisRead,
        aggregates                : aggregates.map(row => ({
            service         : row.service,
            operationStage  : row.operation_stage,
            role            : row.role,
            provider        : row.provider,
            model           : row.model,
            priority        : row.priority,
            queueDisposition: row.queue_disposition,
            calls           : row.calls,
            failures        : row.failures || 0,
            inFlight        : row.in_flight || 0,
            avgQueueWaitMs  : row.avg_queue_wait_ms ?? null,
            maxQueueWaitMs  : row.max_queue_wait_ms ?? null,
            avgExecutionMs  : row.avg_execution_ms ?? null,
            maxExecutionMs  : row.max_execution_ms ?? null,
            lastSeenAt      : row.last_seen_at === null ? null : new Date(row.last_seen_at).toISOString()
        })),
        inFlight: inFlightRows.map(row => ({
            ...projectBase(row),
            elapsedMs: Math.max(0, now - row.enqueued_at)
        })),
        recentCompletions: recentRows.map(row => ({
            ...projectBase(row),
            completedAt : new Date(row.completed_at).toISOString(),
            executionMs : row.execution_ms ?? null,
            success     : row.success === 1,
            failureStage: row.failure_stage === null ? null : normalizeEnum(row.failure_stage, FAILURE_STAGES)
        })),
        reaped: reapedRows.map(row => ({
            ...projectBase(row),
            reapedAt   : new Date(row.reaped_at).toISOString(),
            disposition: row.reap_disposition,
            ageMs      : Math.max(0, now - row.enqueued_at)
        }))
    };
}
