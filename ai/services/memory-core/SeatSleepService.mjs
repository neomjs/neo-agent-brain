import crypto                          from 'node:crypto';
import Base                            from 'neo.mjs/src/core/Base.mjs';
import GraphService                    from './GraphService.mjs';
import {isHumanOperatorIdentity}       from './MailboxService.mjs';
import {normalizeAgentIdentityNodeId}  from '../../graph/normalizeAgentIdentityNodeId.mjs';
import {WAKE_BY_OPERATOR, parseWakeAt} from '../../daemons/wake/sessionRotation.mjs';
import {
    SEAT_SLEEP_MAX_REASON_CHARS,
    SEAT_SLEEP_NODE_TYPE,
    hasDeliverableWakeRoute,
    readActiveSeatSleep,
    readPreSleepHighMessageIds,
    readSeatSleepStatus,
    seatSleepNodeId
} from '../../daemons/wake/seatSleep.mjs';
import {hasActiveSunsetSleep} from '../../daemons/wake/sunsetReceipt.mjs';
import RequestContextService  from '../../mcp/server/shared/services/RequestContextService.mjs';

/**
 * @summary Durable per-seat voluntary sleep / quiet-window state (`set_seat_sleep`).
 *
 * Lets any seat across every harness (`claude-desktop`, `antigravity`, `codex-desktop`,
 * `opencode-desktop`) hold normal/low wakes and open-work wakes until a scheduled `wakeAt`
 * or explicit `'operator'` wake without executing `/session-sunset` or holding a `SESSION_ROTATE`
 * route. Caller identity is server-derived: a seat changes only its own sleep state unless the
 * authenticated caller is the registered human operator.
 *
 * @class Neo.ai.services.memory-core.SeatSleepService
 * @extends Neo.core.Base
 * @singleton
 */
class SeatSleepService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.memory-core.SeatSleepService'
         * @protected
         */
        className: 'Neo.ai.services.memory-core.SeatSleepService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @member {String[]} actions=['sleep','wake']
     * @protected
     */
    actions = ['sleep', 'wake']

    /**
     * @summary Reads one seat's evaluated voluntary sleep state at `now`.
     * @param {String} identity Canonical or bare seat identity.
     * @param {Date|String|Number} [now=new Date()] Clock source.
     * @returns {Object}
     */
    getSeatSleep(identity, now = new Date()) {
        const sqlite = GraphService.db?.storage?.db;
        const target = normalizeAgentIdentityNodeId(identity);

        if (!sqlite) {
            return {
                identity : target,
                state    : 'awake',
                since    : null,
                wakeAt   : null,
                wakeEarly: null,
                reason   : null,
                setBy    : null
            }
        }

        const status = readSeatSleepStatus(sqlite, target, this._toMs(now));

        return this._publicRecord({...status, identity: target})
    }

    /**
     * @summary Sets or clears a seat's durable sleep window (`set_seat_sleep`).
     * A seat may sleep or wake only itself; a human operator principal may pass `targetIdentity`
     * to sleep or wake any seat. Timed auto-wake requires an active push or pull wake route
     * (never requiring `SESSION_ROTATE`); `wakeAt: 'operator'` is always permitted.
     * @param {Object} options
     * @param {'sleep'|'wake'} options.action
     * @param {String} [options.wakeAt] UTC ISO date-time with zone, epoch ms, or `'operator'` (`sleep` only).
     * @param {Boolean} [options.wakeEarly] Whether unread `priority: 'high'` 1:1 DMs wake early (`sleep` with timed `wakeAt` only; default `true`).
     * @param {String} [options.reason] Optional short reason (max 240 chars, `sleep` only).
     * @param {String} [options.targetIdentity] Optional target seat (`@<identity>`); only human operators may target another seat.
     * @param {Date|String|Number} [options.now=new Date()] Clock source (internal test seam).
     * @returns {{seatSleep: Object, changed: Boolean}}
     */
    setSeatSleep({action, wakeAt, wakeEarly, reason, targetIdentity, now = new Date()} = {}) {
        GraphService.requireDb('SeatSleepService.setSeatSleep');

        const caller = RequestContextService.getAgentIdentityNodeId();

        if (!caller) {
            throw RequestContextService.unboundIdentityError('set seat sleep')
        }

        if (!this.actions.includes(action)) {
            throw new Error(`Invalid action '${action}'. Must be one of: ${this.actions.join(', ')}.`)
        }

        const target = targetIdentity !== undefined && targetIdentity !== null && String(targetIdentity).trim().length > 0
            ? normalizeAgentIdentityNodeId(targetIdentity)
            : caller;

        if (target !== caller && !isHumanOperatorIdentity(GraphService.db, caller)) {
            throw new Error(`Refused: only the seat itself or the human operator may change sleep state for '${target}', not '${caller}'.`)
        }

        const sqlite = GraphService.db.storage.db,
              nowMs  = this._toMs(now),
              nowIso = new Date(nowMs).toISOString();

        const prevVoluntary = readActiveSeatSleep(sqlite, target, nowMs);
        let   prevSunset    = false;

        try {
            prevSunset = hasActiveSunsetSleep(sqlite, target, nowMs)
        } catch {
            prevSunset = false
        }

        if (action === 'wake') {
            if (wakeAt !== undefined || wakeEarly !== undefined || reason !== undefined) {
                throw new Error("wakeAt, wakeEarly, and reason apply to action 'sleep' only.")
            }

            const record = {
                identity          : target,
                state             : 'awake',
                sleepId           : null,
                since             : null,
                lastSleepSince    : prevVoluntary?.since ?? null,
                wakeAt            : null,
                wakeEarly         : null,
                reason            : null,
                setBy             : caller,
                wokenAt           : nowIso,
                manualWokenAt     : nowIso,
                heldUntil         : null,
                wakeReason        : 'manual',
                wokenBy           : null,
                preSleepMessageIds: [],
                wakeDelivery      : null,
                updatedAt         : nowIso
            };

            GraphService.upsertNode({
                id         : seatSleepNodeId(target),
                type       : SEAT_SLEEP_NODE_TYPE,
                name       : `Seat sleep (${target})`,
                description: 'Voluntary quiet-window / sleep state for one seat.',
                properties : {...record, sharedEntity: true}
            });

            return {
                seatSleep: this._publicRecord(record),
                changed  : Boolean(prevVoluntary || prevSunset)
            }
        }

        if (wakeAt === undefined || wakeAt === null || String(wakeAt).trim().length === 0) {
            throw new Error("wakeAt is required when action is 'sleep'.")
        }

        const normalizedWakeAt = parseWakeAt(wakeAt, nowMs);

        if (wakeEarly !== undefined && typeof wakeEarly !== 'boolean') {
            throw new Error('Invalid wakeEarly: must be a boolean.')
        }

        if (wakeEarly !== undefined && normalizedWakeAt === WAKE_BY_OPERATOR) {
            throw new Error("wakeEarly needs a timed wakeAt: without one, no message can be early.")
        }

        let normalizedReason = null;

        if (reason !== undefined && reason !== null) {
            if (typeof reason !== 'string') {
                throw new Error('Invalid reason: must be a string.')
            }

            const trimmed = reason.trim();

            if (trimmed.length > SEAT_SLEEP_MAX_REASON_CHARS) {
                throw new Error(`Invalid reason: exceeds maximum length of ${SEAT_SLEEP_MAX_REASON_CHARS} characters.`)
            }

            normalizedReason = trimmed.length > 0 ? trimmed : null
        }

        if (normalizedWakeAt !== WAKE_BY_OPERATOR && !hasDeliverableWakeRoute(sqlite, target)) {
            throw new Error(
                `The plane cannot wake ${target} automatically at ${normalizedWakeAt}: the seat has no active push or pull wake route. ` +
                `Use wakeAt: '${WAKE_BY_OPERATOR}' to hold wakes until manually woken.`
            )
        }

        const effectiveWakeEarly = normalizedWakeAt === WAKE_BY_OPERATOR ? false : wakeEarly !== false,
              changed            = !prevVoluntary
                  || prevVoluntary.wakeAt !== normalizedWakeAt
                  || prevVoluntary.wakeEarly !== effectiveWakeEarly
                  || (prevVoluntary.reason ?? null) !== normalizedReason;

        if (!changed && prevVoluntary) {
            return {
                seatSleep: this._publicRecord(prevVoluntary),
                changed  : false
            }
        }

        const preSleepMessageIds = effectiveWakeEarly
                  ? readPreSleepHighMessageIds(sqlite, target, nowIso)
                  : [],
              record             = {
                  identity          : target,
                  state             : 'asleep',
                  sleepId           : crypto.randomUUID(),
                  since             : nowIso,
                  wakeAt            : normalizedWakeAt,
                  wakeEarly         : effectiveWakeEarly,
                  reason            : normalizedReason,
                  setBy             : caller,
                  source            : 'seat_sleep',
                  wokenAt           : null,
                  manualWokenAt     : null,
                  heldUntil         : null,
                  wakeReason        : null,
                  wokenBy           : null,
                  preSleepMessageIds,
                  wakeDelivery      : null,
                  updatedAt         : nowIso
              };

        GraphService.upsertNode({
            id         : seatSleepNodeId(target),
            type       : SEAT_SLEEP_NODE_TYPE,
            name       : `Seat sleep (${target})`,
            description: 'Voluntary quiet-window / sleep state for one seat.',
            properties : {...record, sharedEntity: true}
        });

        return {
            seatSleep: this._publicRecord(record),
            changed
        }
    }

    /**
     * @summary Projects the stable public MCP response shape for a sleep record.
     * @param {Object} record
     * @returns {Object}
     * @protected
     */
    _publicRecord(record) {
        return {
            identity : record.identity,
            state    : record.state,
            since    : record.since ?? null,
            wakeAt   : record.wakeAt ?? null,
            wakeEarly: record.wakeEarly ?? null,
            reason   : record.reason ?? null,
            setBy    : record.setBy ?? null,
            ...(record.wokenAt    ? {wokenAt   : record.wokenAt}    : {}),
            ...(record.wakeReason ? {wakeReason: record.wakeReason} : {}),
            ...(record.wokenBy    ? {wokenBy   : record.wokenBy}    : {}),
            ...(record.expired    ? {expired   : true}              : {})
        }
    }

    /**
     * @param {Date|String|Number} value
     * @returns {Number}
     * @protected
     */
    _toMs(value) {
        const ms = new Date(value).getTime();

        if (Number.isNaN(ms)) {
            throw new Error(`Invalid seat sleep timestamp: ${value}`)
        }

        return ms
    }
}

export default Neo.setupClass(SeatSleepService);
