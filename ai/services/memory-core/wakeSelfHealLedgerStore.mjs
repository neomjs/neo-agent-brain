import {appendFile, mkdir, readFile, stat} from 'node:fs/promises';
import path                                from 'node:path';
import {writeFileAtomic}                   from '../shared/atomicFileWrite.mjs';

/**
 * @module ai/services/memory-core/wakeSelfHealLedgerStore
 * @summary Durable append-only JSONL ledger for wake-plane self-healing diagnoses, bounded recovery
 * actions, two-state receipts (`dispatch-restored` vs `agent-resumed`), and deduplicated peer/operator
 * repair routing.
 *
 * Stored inside the delivery projection's records directory under {@link WAKE_SELF_HEAL_LEDGER_FILE}
 * (`wake-self-heal.ndjson`). Because the filename does not end in `.json`, neither `WakeReceiverState`
 * nor `wakeDeliveryReader`'s dispatch-record scan confuses it with a wake dispatch record, while a
 * container Memory Core reading the existing read-only records mount sees the ledger automatically
 * with zero new mounts or polling watchdogs.
 *
 * Persisting anti-thrash and routing-dedupe history directly in this append-only ledger means caps
 * survive process restarts mechanically, never living in process memory alone.
 *
 * Pure edge-I/O only: imports neither `Neo` nor `AiConfig` and owns no runtime retention defaults
 * (the AiConfig-consuming boundary validates and passes `maxEvents` and `triggerBytes` explicitly).
 */

/**
 * Ledger filename inside the wake delivery records directory. Does not end in `.json` so record
 * scanners skip it, matching `retired.ndjson` and `receiver.liveness`.
 * @type {String}
 */
export const WAKE_SELF_HEAL_LEDGER_FILE = 'wake-self-heal.ndjson';

/**
 * @summary Resolves the wake self-heal JSONL ledger path within a state or records directory.
 * @param {String} dir Target directory.
 * @returns {String}
 */
export function getWakeSelfHealLedgerPath(dir) {
    if (typeof dir !== 'string' || dir.length === 0) {
        throw new TypeError('getWakeSelfHealLedgerPath: dir is required');
    }

    return path.join(dir, WAKE_SELF_HEAL_LEDGER_FILE);
}

/**
 * @summary Validates wake self-heal ledger retention parameters at the AiConfig-consuming boundary
 * so malformed config fails visibly before reaching the append path.
 * @param {Number} maxEvents Keep-most-recent event cap (`orchestrator.wakeSelfHeal.ledgerMaxEvents`).
 * @param {Number} triggerBytes Byte threshold arming amortized pruning (`orchestrator.wakeSelfHeal.ledgerPruneTriggerBytes`).
 * @returns {{maxEvents: Number, triggerBytes: Number}}
 */
export function validateWakeSelfHealLedgerRetention(maxEvents, triggerBytes) {
    for (const [name, value] of [['maxEvents', maxEvents], ['triggerBytes', triggerBytes]]) {
        if (!Number.isFinite(value) || value < 0) {
            throw new TypeError(`wake-self-heal ledger retention: ${name} must be a finite, non-negative number, got ${value}`);
        }
    }

    return {maxEvents, triggerBytes};
}

/**
 * @summary Appends one wake self-heal event to the durable JSONL ledger, stamping `at` from `now`
 * when omitted and running an amortized keep-most-recent prune when retention bounds are supplied.
 * @param {Object} entry JSON-serializable ledger event.
 * @param {Object} options
 * @param {String} options.dir Directory holding {@link WAKE_SELF_HEAL_LEDGER_FILE}.
 * @param {Number} [options.now=Date.now()] Epoch ms timestamp fallback.
 * @param {Number} [options.maxEvents] Retention cap from AiConfig; prune stays inert when omitted.
 * @param {Number} [options.triggerBytes] Byte size trigger from AiConfig; prune stays inert when omitted.
 * @returns {Promise<String>} Path to the ledger file written.
 */
export async function appendWakeSelfHealEvent(entry, {dir, now = Date.now(), maxEvents, triggerBytes} = {}) {
    if (!entry || typeof entry !== 'object') {
        throw new TypeError('appendWakeSelfHealEvent: entry object is required');
    }

    if (typeof dir !== 'string' || dir.length === 0) {
        throw new TypeError('appendWakeSelfHealEvent: dir is required');
    }

    const
        at       = Number.isFinite(entry.at) ? entry.at : (Number.isFinite(now) ? now : Date.now()),
        timed    = {...entry, at, atIso: entry.atIso || new Date(at).toISOString()},
        filePath = getWakeSelfHealLedgerPath(dir);

    await mkdir(dir, {recursive: true});
    await appendFile(filePath, `${JSON.stringify(timed)}\n`, 'utf8');

    if (Number.isFinite(triggerBytes) && Number.isFinite(maxEvents)) {
        try {
            const {size} = await stat(filePath);

            if (size > triggerBytes) {
                await pruneWakeSelfHealLedger({dir, maxEvents});
            }
        } catch {
            // Observability pruning must never break the recovery path; prior ledger remains intact.
        }
    }

    return filePath;
}

/**
 * @summary Reads all wake self-heal ledger events in append order (oldest to newest).
 *
 * A missing file (`ENOENT`) is a measured empty ledger (`readable: true, reason: 'empty'`).
 * A corrupt line is skipped rather than poisoning the whole stream. A file-level read failure
 * (`EACCES`, `EISDIR`, etc.) returns `readable: false, reason: 'unreadable'` so callers degrade
 * honestly instead of treating unreadable storage as empty history.
 *
 * @param {Object} [options]
 * @param {String} options.dir Directory holding {@link WAKE_SELF_HEAL_LEDGER_FILE}.
 * @returns {Promise<{readable: Boolean, reason: 'observed'|'empty'|'unreadable'|'unconfigured', events: Object[], error?: String}>}
 */
export async function readWakeSelfHealLedger({dir} = {}) {
    if (typeof dir !== 'string' || dir.length === 0) {
        return {readable: false, reason: 'unconfigured', events: []};
    }

    let text;

    try {
        text = await readFile(getWakeSelfHealLedgerPath(dir), 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return {readable: true, reason: 'empty', events: []};
        }

        return {
            readable: false,
            reason  : 'unreadable',
            error   : error?.message || String(error),
            events  : []
        };
    }

    const events = [];

    for (const line of text.split('\n')) {
        if (!line.trim()) continue;

        try {
            const parsed = JSON.parse(line);

            if (parsed && typeof parsed === 'object') {
                events.push(parsed);
            }
        } catch {
            // Skip malformed trailing/partial lines without discarding valid history.
        }
    }

    return {
        readable: true,
        reason  : events.length > 0 ? 'observed' : 'empty',
        events
    };
}

/**
 * @summary Bounds the wake self-heal ledger to the newest `maxEvents` entries via atomic replace.
 * @param {Object} options
 * @param {String} options.dir Directory holding {@link WAKE_SELF_HEAL_LEDGER_FILE}.
 * @param {Number} options.maxEvents Maximum events to retain.
 * @returns {Promise<{pruned: Number, retained: Number}>}
 */
export async function pruneWakeSelfHealLedger({dir, maxEvents} = {}) {
    if (typeof dir !== 'string' || dir.length === 0) {
        throw new TypeError('pruneWakeSelfHealLedger: dir is required');
    }

    if (!Number.isFinite(maxEvents) || maxEvents < 0) {
        throw new TypeError(`pruneWakeSelfHealLedger: finite non-negative maxEvents is required, got ${maxEvents}`);
    }

    const read = await readWakeSelfHealLedger({dir});

    if (!read.readable || read.events.length <= maxEvents) {
        return {pruned: 0, retained: read.events.length};
    }

    const
        retained = read.events.slice(read.events.length - maxEvents),
        payload  = retained.length > 0 ? `${retained.map(event => JSON.stringify(event)).join('\n')}\n` : '';

    await writeFileAtomic(getWakeSelfHealLedgerPath(dir), payload, {preserveMode: true});

    return {
        pruned  : read.events.length - retained.length,
        retained: retained.length
    };
}

/**
 * @summary Folds the append-only wake self-heal ledger into per-subscription and per-seat recovery
 * status plus open executed actions awaiting `dispatch-restored` / `agent-resumed` receipts.
 *
 * Pure: performs no I/O. Keeps `dispatch-restored` (`healed: false`) strictly distinct from
 * `agent-resumed` (`healed: true`).
 *
 * @param {Object[]} [events=[]] Ledger events in append order (oldest to newest).
 * @returns {{
 *   total: Number,
 *   byType: Object<String, Number>,
 *   byFailureClass: Object<String, Number>,
 *   lastEventAt: Number|null,
 *   bySubscription: Object<String, Object>,
 *   bySeat: Object<String, Object>,
 *   openActions: Object[]
 * }}
 */
export function summarizeWakeSelfHealLedger(events = []) {
    const
        rows           = Array.isArray(events) ? events : [],
        byType         = {},
        byFailureClass = {},
        bySubscription = {},
        bySeat         = {},
        actionsById    = new Map(),
        receiptsByAct  = new Map();

    let lastEventAt = null;

    const ensure = (map, key) => {
        if (!key) return null;

        map[key] ??= {
            lastDiagnosis: null,
            lastAction   : null,
            receipt      : null,
            lastRouted   : null,
            lastEscalated: null
        };

        return map[key];
    };

    for (const event of rows) {
        if (!event || typeof event !== 'object') continue;

        const
            type         = typeof event.type === 'string' ? event.type : 'unknown',
            failureClass = typeof event.failureClass === 'string' ? event.failureClass : null;

        byType[type] = (byType[type] ?? 0) + 1;

        if (failureClass) {
            byFailureClass[failureClass] = (byFailureClass[failureClass] ?? 0) + 1;
        }

        if (Number.isFinite(event.at) && (lastEventAt === null || event.at > lastEventAt)) {
            lastEventAt = event.at;
        }

        const
            subBucket  = ensure(bySubscription, event.subscriptionId),
            seatBucket = ensure(bySeat, event.seat);

        if (type === 'diagnosis') {
            if (subBucket)  subBucket.lastDiagnosis  = event;
            if (seatBucket) seatBucket.lastDiagnosis = event;
        } else if (type === 'action') {
            if (subBucket)  subBucket.lastAction  = event;
            if (seatBucket) seatBucket.lastAction = event;

            if (event.status === 'executed' && typeof event.actionId === 'string' && event.actionId.length > 0) {
                actionsById.set(event.actionId, event);
            }
        } else if (type === 'receipt') {
            const receiptView = {
                actionId      : event.actionId ?? null,
                state         : event.state ?? 'unknown',
                healed        : event.state === 'agent-resumed',
                deliveredAt   : event.deliveredAt ?? null,
                acknowledgedAt: event.acknowledgedAt ?? null,
                ackSource     : event.ackSource ?? null,
                reason        : event.reason ?? null,
                at            : event.at ?? null
            };

            if (subBucket)  subBucket.receipt  = receiptView;
            if (seatBucket) seatBucket.receipt = receiptView;

            if (typeof event.actionId === 'string' && event.actionId.length > 0) {
                const prior = receiptsByAct.get(event.actionId) || new Set();

                prior.add(event.state);
                receiptsByAct.set(event.actionId, prior);
            }
        } else if (type === 'repair-task-routed') {
            if (subBucket)  subBucket.lastRouted  = event;
            if (seatBucket) seatBucket.lastRouted = event;
        } else if (type === 'operator-escalated') {
            if (subBucket)  subBucket.lastEscalated  = event;
            if (seatBucket) seatBucket.lastEscalated = event;
        }
    }

    const openActions = [];

    for (const [actionId, action] of actionsById) {
        const states = receiptsByAct.get(actionId) || new Set();

        if (!states.has('agent-resumed') && !states.has('receipt-failed')) {
            openActions.push({
                ...action,
                dispatchRestoredRecorded: states.has('dispatch-restored')
            });
        }
    }

    return {
        total: rows.length,
        byType,
        byFailureClass,
        lastEventAt,
        bySubscription,
        bySeat,
        openActions
    };
}
