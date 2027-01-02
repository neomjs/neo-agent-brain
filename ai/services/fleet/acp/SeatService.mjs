import Base                 from 'neo.mjs/src/core/Base.mjs';
import FleetRegistryService from '../FleetRegistryService.mjs';
import {isOwnerPrincipal}   from '../SeatOperatorRegistryService.mjs';

/**
 * @summary Checks whether `value` is a plain JSON object (non-null, non-array).
 * @param {*} value
 * @returns {Boolean}
 */
export function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @summary Checks whether `value` is a non-empty string after trimming whitespace.
 * @param {*} value
 * @returns {Boolean}
 */
export function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0
}

/**
 * @summary What the services share in which a person decides something for an agent: who that person is, whether
 * this seat is theirs to decide for, and the live seat registry they attach to.
 *
 * Answering an agent's question, signing it in, setting its options and sending it prompts ask the same admission
 * rule here, so the next command can't forget half of it. The person comes from the admission the server stamped,
 * never from the request.
 *
 * A plane login decides for the seats its principal operates. This computer's own server has no login: it lets whoever
 * holds its bearer decide for a seat whose agent it runs. That is custody of a process, never ownership of a seat.
 *
 * Subclasses that coordinate live `Seat` instances inherit {@link #seats}, {@link #registerSeat}, {@link #getSeat},
 * {@link #unregisterSeat}, and {@link #destroy}, customizing per-seat listeners or teardown through
 * {@link #onSeatRegistered} and {@link #onSeatUnregistered}.
 *
 * @class Neo.ai.services.fleet.acp.SeatService
 * @extends Neo.core.Base
 */
class SeatService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.SeatService'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.SeatService',
        /**
         * Another registry than the `FleetRegistryService`, as tests bring one.
         * @member {Object|null} registry=null
         */
        registry: null
    }

    /**
     * Registered live ACP seats keyed by `seatId` (`{cleanup, id, seat}`).
     * @member {Map<String, Object>} seats
     * @protected
     */
    seats = new Map()

    /**
     * @summary The name under which whoever stands behind this admission acts, or `null` when nobody does.
     * @param {Object|null} admission What the server stamped on the request: `{ownerPrincipal}` from a plane login,
     *     or `{local: true, viewer, runsHere}` from this computer's own server.
     * @returns {String|null} The principal, or `local:<viewer>`, which names no verified person
     */
    actorOf(admission) {
        const principal = admission?.ownerPrincipal;

        if (isOwnerPrincipal(principal)) return principal;

        return admission?.local === true && admission.viewer ? `local:${admission.viewer}` : null
    }

    /**
     * @summary May whoever stands behind this admission decide for this seat, and under which name is that recorded?
     * @param {Object|null} admission See {@link #actorOf}.
     * @param {String}      seatId
     * @param {Object|null} [registry=null] For this one call.
     * @returns {{actor: String, ok: true}|{ok: false, reason: String}} `reason` as
     *     {@link Neo.ai.services.fleet.FleetRegistryService#operatesSeat} gives it, or `not-running-here`
     */
    decidesForSeat(admission, seatId, registry=null) {
        const actor = this.actorOf(admission);

        if (!actor) {
            return {ok: false, reason: 'no-principal'}
        }

        // Custody answers for itself and asks no registry: only a principal can operate a seat
        if (!isOwnerPrincipal(actor)) {
            return admission.runsHere?.(seatId) === true ? {actor, ok: true} : {ok: false, reason: 'not-running-here'}
        }

        const {operates, reason} = (registry ?? this.getRegistry()).operatesSeat(actor, seatId);

        return operates ? {actor, ok: true} : {ok: false, reason}
    }

    /**
     * @summary Detaches all registered seats before destroying this service.
     * @param {...*} args
     */
    destroy(...args) {
        if (this.seats) {
            for (const seatId of [...this.seats.keys()]) {
                this.unregisterSeat(seatId)
            }
        }

        super.destroy(...args)
    }

    /**
     * @summary The registry that knows who operates which seat.
     * @returns {Object}
     * @protected
     */
    getRegistry() {
        return this.registry ?? FleetRegistryService
    }

    /**
     * @summary Returns the currently registered live `Seat` instance for `seatId`, or `null`.
     * @param {String} seatId
     * @returns {Neo.ai.services.fleet.acp.Seat|null}
     */
    getSeat(seatId) {
        if (!isNonEmptyString(seatId) || !this.seats) return null;

        return this.seats.get(seatId.trim())?.seat ?? null
    }

    /**
     * @summary Lifecycle hook invoked by {@link #registerSeat} after storing `entry` in {@link #seats}.
     * Subclasses override this to subscribe seat listeners and optionally return a cleanup closure.
     * @param {{cleanup: Function|null, id: String, seat: Neo.ai.services.fleet.acp.Seat}} entry
     * @returns {Function|null|void}
     * @protected
     */
    onSeatRegistered(entry) {
        return null
    }

    /**
     * @summary Lifecycle hook invoked by {@link #unregisterSeat} after removing `entry` from
     * {@link #seats} and immediately before running `entry.cleanup`.
     * @param {{cleanup: Function|null, id: String, seat: Neo.ai.services.fleet.acp.Seat}} entry
     * @protected
     */
    onSeatUnregistered(entry) {}

    /**
     * @summary Registers a live ACP seat by `seatId`. Replacing an existing registration cleanly
     * detaches the previous entry via {@link #unregisterSeat}; the returned cleanup hook releases
     * strictly this registration so a stale cleanup cannot detach a successor.
     * @param {String}                         seatId
     * @param {Neo.ai.services.fleet.acp.Seat} seat
     * @returns {Function} Idempotent registration-scoped unregister hook.
     */
    registerSeat(seatId, seat) {
        if (!isNonEmptyString(seatId) || !seat) {
            throw new TypeError(`${this.constructor.name}.registerSeat requires a non-empty seatId and a Seat instance`)
        }

        const
            id    = seatId.trim(),
            entry = {cleanup: null, id, seat};

        this.unregisterSeat(id);
        this.seats.set(id, entry);

        try {
            const cleanup = this.onSeatRegistered(entry);

            if (typeof cleanup === 'function') {
                entry.cleanup = cleanup
            }
        } catch (error) {
            if (this.seats.get(id) === entry) {
                this.seats.delete(id)
            }

            throw error
        }

        return () => this.unregisterSeat(id, entry)
    }

    /**
     * @summary Unregisters a seat and runs any subclass teardown hook and cleanup closure. When
     * `expectedEntry` is provided, a stale cleanup hook cannot detach a successor registration.
     * @param {String}      seatId
     * @param {Object|null} [expectedEntry=null]
     */
    unregisterSeat(seatId, expectedEntry=null) {
        if (this.isDestroyed || !this.seats || !isNonEmptyString(seatId)) return;

        const
            id    = seatId.trim(),
            entry = this.seats.get(id);

        if (!entry || (expectedEntry && entry !== expectedEntry)) return;

        this.seats.delete(id);
        this.onSeatUnregistered(entry);
        entry.cleanup?.()
    }
}

export default Neo.setupClass(SeatService);
