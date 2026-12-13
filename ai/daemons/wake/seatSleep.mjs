import {activeWakeSubscriptionStatusSql} from '../../services/memory-core/wakeSubscriptionStatusPolicy.mjs';
import {
    HEARTBEAT_PULSE_ENTITY_PREFIX,
    HEARTBEAT_PULSE_ENTITY_TYPE
} from '../../services/memory-core/heartbeatPulseEvaluator.mjs';
import {
    SESSION_ROTATE_TRIGGER,
    WAKE_BY_OPERATOR
} from './sessionRotation.mjs';

/**
 * @module ai/daemons/wake/seatSleep
 * @summary Pure SQLite readers and evaluators for voluntary per-seat sleep state (`SEAT_SLEEP:<identity>`).
 *
 * Kept free of Neo, AiConfig, and store-package imports so Memory Core's wake hold, `who_is_online`,
 * `SeatSleepService`, and the orchestrator's scheduling loop share one fact set without widening
 * `hostBarrelImportReach.spec.mjs`.
 *
 * @see ai/services/memory-core/SeatSleepService.mjs
 * @see ai/daemons/wake/sunsetReceipt.mjs
 * @see ai/daemons/orchestrator/scheduling/sessionRotation.mjs
 */

/**
 * Graph node type/label for a seat's voluntary sleep record.
 * @type {String}
 */
export const SEAT_SLEEP_NODE_TYPE = 'SEAT_SLEEP';

/**
 * Prefix for per-seat voluntary sleep node ids (`SEAT_SLEEP:@<identity>`).
 * @type {String}
 */
export const SEAT_SLEEP_ID_PREFIX = 'SEAT_SLEEP:';

/**
 * Maximum length of a voluntary sleep reason string.
 * @type {Number}
 */
export const SEAT_SLEEP_MAX_REASON_CHARS = 240;

/**
 * @summary Canonical graph node id for one seat's voluntary sleep record.
 * @param {String} identity Canonical `@<identity>`.
 * @returns {String}
 */
export function seatSleepNodeId(identity) {
    return `${SEAT_SLEEP_ID_PREFIX}${identity}`
}

/**
 * @summary Whether a seat holds at least one active push or pull wake route (never requiring `SESSION_ROTATE`).
 * A timed automatic wake needs a route the plane or seat's pull loop can reach when `wakeAt` elapses;
 * `wakeAt: 'operator'` needs no route because a person wakes the seat explicitly.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {String} identity Canonical `@<identity>`.
 * @returns {Boolean}
 */
export function hasDeliverableWakeRoute(db, identity) {
    const row = db.prepare(`
        SELECT 1
        FROM Nodes
        WHERE json_extract(data, '$.label') = 'WAKE_SUBSCRIPTION'
          AND json_extract(data, '$.properties.agentIdentity') = ?
          AND json_extract(data, '$.properties.trigger') <> ?
          AND json_extract(data, '$.properties.harnessTarget') IN ('a2a-webhook', 'bridge-daemon', 'none')
          AND ${activeWakeSubscriptionStatusSql()}
        LIMIT 1
    `).get(identity, SESSION_ROTATE_TRIGGER);

    return Boolean(row)
}

/**
 * @summary Reads one seat's stored voluntary sleep properties directly from SQLite.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {String} identity Canonical `@<identity>`.
 * @returns {Object|null}
 */
export function readSeatSleepRecord(db, identity) {
    const row = db.prepare('SELECT data FROM Nodes WHERE id = ?').get(seatSleepNodeId(identity));

    if (!row?.data) return null;

    try {
        return JSON.parse(row.data)?.properties ?? null
    } catch {
        return null
    }
}

/**
 * @summary Reads every `SEAT_SLEEP:*` record stored in SQLite.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @returns {Array<{id: String, properties: Object}>}
 */
export function readAllSeatSleepRecords(db) {
    const rows = db.prepare("SELECT id, data FROM Nodes WHERE id LIKE 'SEAT_SLEEP:%'").all();

    return rows.reduce((acc, row) => {
        try {
            const properties = JSON.parse(row.data)?.properties;
            if (properties && typeof properties.identity === 'string') {
                acc.push({id: row.id, properties})
            }
        } catch {
            // Skip malformed records rather than blocking other seats.
        }
        return acc
    }, [])
}

/**
 * @summary Lists high-priority 1:1 direct messages already present at or after `sinceIso` when a
 * voluntary sleep begins, so pre-sleep same-millisecond mail never falsely breaks the new window.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {String} identity Canonical `@<identity>`.
 * @param {String} sinceIso ISO timestamp when the sleep window starts.
 * @returns {String[]} Message node ids.
 */
export function readPreSleepHighMessageIds(db, identity, sinceIso) {
    if (!db || !sinceIso) return [];

    return db.prepare(`
        SELECT id
        FROM Nodes
        WHERE id LIKE 'MESSAGE:%'
          AND json_extract(data, '$.properties.sentAt') >= ?
          AND json_extract(data, '$.properties.to') = ?
          AND json_extract(data, '$.properties.from') <> ?
          AND json_extract(data, '$.properties.priority') = 'high'
          AND COALESCE(json_extract(data, '$.properties.wakeSuppressed'), 0) = 0
        ORDER BY id ASC
    `).all(sinceIso, identity, identity).map(row => row.id)
}

/**
 * @summary Earliest high-priority 1:1 direct message that breaks a voluntary timed sleep.
 * Evaluates immutable admission properties only (`sentAt >= sinceIso`, recipient/sender, priority,
 * `wakeSuppressed`, and `preSleepMessageIds` captured when sleep began) so later `mark_read` or
 * `archive_message` mutations before the scheduler sweeps never snap a woken seat back asleep.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {String} identity Canonical `@<identity>`.
 * @param {Object} options
 * @param {String} options.sinceIso ISO timestamp when the current sleep window started.
 * @param {String[]} [options.excludedIds=[]] High-priority message ids already present before sleep started.
 * @returns {{id: String, sentAt: String}|null}
 */
export function readSleepEarlyWaker(db, identity, {sinceIso, excludedIds = []}) {
    if (!sinceIso) return null;

    const rows     = db.prepare(`
              SELECT id, json_extract(data, '$.properties.sentAt') AS sentAt
              FROM Nodes
              WHERE id LIKE 'MESSAGE:%'
                AND json_extract(data, '$.properties.sentAt') >= ?
                AND json_extract(data, '$.properties.to') = ?
                AND json_extract(data, '$.properties.from') <> ?
                AND json_extract(data, '$.properties.priority') = 'high'
                AND COALESCE(json_extract(data, '$.properties.wakeSuppressed'), 0) = 0
              ORDER BY json_extract(data, '$.properties.sentAt') ASC, id ASC
          `).all(sinceIso, identity, identity),
          excluded = excludedIds.length > 0 ? new Set(excludedIds) : null;

    for (const row of rows) {
        if (!excluded || !excluded.has(row.id)) return row
    }

    return null
}

/**
 * @summary Evaluates one stored `SEAT_SLEEP` record against `now` and early-waker mail.
 * Distinguishes explicit manual wakes (`manualWokenAt`) from automatic timed/early sleep
 * settlement (`heldUntil`) so automatic settlement preserves independent sunset deadlines.
 * @param {Object|null} db Open `better-sqlite3` handle (used for early-waker lookup when `wakeEarly !== false`).
 * @param {Object|null} record Stored `SEAT_SLEEP` properties.
 * @param {Number} now Epoch ms.
 * @returns {Object} Evaluated status (`{asleep, state, identity, since, wakeAt, wakeEarly, reason, setBy, source?, expired?, earlyWaker?, wokenAt?, manualWokenAt?, heldUntil?, wakeReason?, wokenBy?}`).
 */
export function evaluateSeatSleep(db, record, now) {
    const manualWokenAt = record?.manualWokenAt ?? (record?.wakeReason === 'manual' ? record?.wokenAt ?? null : null);

    if (!record || record.state !== 'asleep') {
        return {
            asleep        : false,
            state         : 'awake',
            identity      : record?.identity ?? null,
            sleepId       : null,
            since         : null,
            wakeAt        : null,
            wakeEarly     : null,
            reason        : null,
            setBy         : record?.setBy ?? null,
            wokenAt       : record?.wokenAt ?? null,
            manualWokenAt,
            heldUntil     : record?.heldUntil ?? null,
            wakeReason    : record?.wakeReason ?? null,
            wokenBy       : record?.wokenBy ?? null,
            lastSleepSince: record?.lastSleepSince ?? record?.since ?? null
        }
    }

    const
        identity  = record.identity,
        wakeAt    = record.wakeAt,
        wakeEarly = wakeAt === WAKE_BY_OPERATOR ? false : record.wakeEarly !== false,
        base      = {
            identity,
            sleepId: record.sleepId ?? null,
            since  : record.since ?? null,
            wakeAt,
            wakeEarly,
            reason : record.reason ?? null,
            setBy  : record.setBy ?? null,
            source : record.source ?? 'seat_sleep'
        };

    if (wakeAt !== WAKE_BY_OPERATOR) {
        const wakeMs = Date.parse(wakeAt);

        if (!Number.isFinite(wakeMs) || wakeMs <= now) {
            return {
                ...base,
                asleep       : false,
                state        : 'awake',
                expired      : true,
                manualWokenAt: null,
                heldUntil    : record.wakeAt ?? null
            }
        }

        if (wakeEarly && db) {
            const earlyWaker = readSleepEarlyWaker(db, identity, {
                sinceIso   : record.since,
                excludedIds: Array.isArray(record.preSleepMessageIds) ? record.preSleepMessageIds : []
            });

            if (earlyWaker) {
                return {
                    ...base,
                    asleep       : false,
                    state        : 'awake',
                    earlyWaker,
                    wokenBy      : earlyWaker.id,
                    wakeReason   : 'early_waker',
                    manualWokenAt: null,
                    heldUntil    : earlyWaker.sentAt ?? null
                }
            }
        }
    }

    return {
        ...base,
        asleep       : true,
        state        : 'asleep',
        manualWokenAt: null,
        heldUntil    : null
    }
}

/**
 * @summary Returns the active voluntary sleep status for `identity`, or `null` when awake/expired/woken early.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {String} identity Canonical `@<identity>`.
 * @param {Number} now Epoch ms.
 * @returns {Object|null}
 */
export function readActiveSeatSleep(db, identity, now) {
    const status = evaluateSeatSleep(db, readSeatSleepRecord(db, identity), now);

    return status.asleep ? status : null
}

/**
 * @summary Returns the full evaluated sleep status for `identity` (including `wokenAt` after manual wake).
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {String} identity Canonical `@<identity>`.
 * @param {Number} now Epoch ms.
 * @returns {Object}
 */
export function readSeatSleepStatus(db, identity, now) {
    return evaluateSeatSleep(db, readSeatSleepRecord(db, identity), now)
}

/**
 * @summary Returns all seats currently asleep via `SEAT_SLEEP` records across every harness/family.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {Number} now Epoch ms.
 * @returns {Map<String, Object>} Identity → active evaluated sleep record.
 */
export function readActiveVoluntarySleeps(db, now) {
    const active = new Map();

    for (const {properties} of readAllSeatSleepRecords(db)) {
        const status = evaluateSeatSleep(db, properties, now);

        if (status.asleep) {
            active.set(properties.identity, status)
        }
    }

    return active
}

/**
 * @summary Lists persisted `state: 'asleep'` records whose timed `wakeAt` elapsed or whose early waker arrived.
 * Used by the orchestrator's periodic pass to settle expired records and emit a normal wake pulse
 * for non-sunsetted seats without triggering session rotation.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {Number} now Epoch ms.
 * @returns {Array<{kind: 'due'|'early_waker', id: String, identity: String, record: Object, earlyWaker?: Object}>}
 */
export function readDueTimedSeatSleeps(db, now) {
    const due = [];

    for (const {id, properties} of readAllSeatSleepRecords(db)) {
        if (properties.state !== 'asleep' || properties.wakeAt === WAKE_BY_OPERATOR) continue;

        const wakeMs = Date.parse(properties.wakeAt);

        if (properties.wakeEarly !== false) {
            const earlyWaker = readSleepEarlyWaker(db, properties.identity, {
                sinceIso   : properties.since,
                excludedIds: Array.isArray(properties.preSleepMessageIds) ? properties.preSleepMessageIds : []
            });

            if (earlyWaker) {
                due.push({kind: 'early_waker', id, identity: properties.identity, record: properties, earlyWaker});
                continue
            }
        }

        if (!Number.isFinite(wakeMs) || wakeMs <= now) {
            due.push({kind: 'due', id, identity: properties.identity, record: properties})
        }
    }

    return due
}

/**
 * @summary Checks whether a heartbeat pulse with `pulseId` was already written to `GraphLog`
 * for `identity`, making crash-recovery settlement idempotent without emitting a duplicate pulse.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {String} identity Canonical `@<identity>`.
 * @param {String} pulseId Caller-owned pulse id.
 * @returns {Number|null} Existing `GraphLog.log_id`, or `null` when absent or no `GraphLog` table exists.
 */
export function findEmittedHeartbeatPulseLogId(db, identity, pulseId) {
    if (!db || !identity || !pulseId) return null;

    const entityId = `${HEARTBEAT_PULSE_ENTITY_PREFIX}:${identity}:${pulseId}`;

    try {
        const row = db.prepare(`
            SELECT log_id
            FROM GraphLog
            WHERE entity_type = ?
              AND entity_id = ?
            ORDER BY log_id DESC
            LIMIT 1
        `).get(HEARTBEAT_PULSE_ENTITY_TYPE, entityId);

        return row?.log_id ?? null
    } catch {
        return null
    }
}

/**
 * @summary Updates one `SEAT_SLEEP` node's properties in SQLite only when the live stored row
 * still matches `expected`'s sleep generation (`state = 'asleep'`, `sleepId`, `since`, `wakeAt`,
 * and `wakeDelivery.attempts`). Prevents stale scheduler snapshots from overwriting a replaced or
 * cancelled sleep window.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {String} id Node id (`SEAT_SLEEP:@<identity>`).
 * @param {Object} expected Previously read properties snapshot.
 * @param {Object} properties Complete replacement properties object.
 * @returns {Boolean} `true` when the row matched and updated; `false` on concurrent change.
 */
export function compareAndWriteSeatSleep(db, id, expected, properties) {
    const result = db.prepare(`
        UPDATE Nodes
        SET data = json_set(data, '$.properties', json(?))
        WHERE id = ?
          AND json_extract(data, '$.properties.state') = 'asleep'
          AND COALESCE(json_extract(data, '$.properties.sleepId'), '') = ?
          AND COALESCE(json_extract(data, '$.properties.since'), '') = ?
          AND COALESCE(json_extract(data, '$.properties.wakeAt'), '') = ?
          AND COALESCE(json_extract(data, '$.properties.wakeDelivery.attempts'), 0) = ?
    `).run(
        JSON.stringify(properties),
        id,
        expected?.sleepId ?? '',
        expected?.since ?? '',
        expected?.wakeAt ?? '',
        expected?.wakeDelivery?.attempts ?? 0
    );

    return result.changes > 0
}

/**
 * @summary Updates one `SEAT_SLEEP` node's properties in SQLite without loading `GraphService`.
 * @param {Object} db Open `better-sqlite3` handle on the graph store.
 * @param {String} id Node id (`SEAT_SLEEP:@<identity>`).
 * @param {Object} properties Complete replacement properties object.
 */
export function writeSeatSleepProperties(db, id, properties) {
    db.prepare("UPDATE Nodes SET data = json_set(data, '$.properties', json(?)) WHERE id = ?")
        .run(JSON.stringify(properties), id)
}
