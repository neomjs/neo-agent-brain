import Base                 from 'neo.mjs/src/core/Base.mjs';
import FleetRegistryService from '../FleetRegistryService.mjs';
import {isOwnerPrincipal}   from '../SeatOperatorRegistryService.mjs';

/**
 * @summary What the services share in which a person decides something for an agent: who that person is, and whether
 * this seat is theirs to decide for.
 *
 * Answering an agent's question, signing it in and setting its options ask the same rule here, so the next command
 * can't forget half of it. The person comes from the admission the server stamped, never from the request.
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
     * @summary The name under which whoever stands behind this admission acts, or `null` when nobody does.
     * @param {Object|null} admission What the server stamped on the request: `{ownerPrincipal}`.
     * @returns {String|null}
     */
    actorOf(admission) {
        const principal = admission?.ownerPrincipal;

        return isOwnerPrincipal(principal) ? principal : null
    }

    /**
     * @summary May whoever stands behind this admission decide for this seat, and under which name is that recorded?
     * @param {Object|null} admission See {@link #actorOf}.
     * @param {String}      seatId
     * @param {Object|null} [registry=null] For this one call.
     * @returns {{actor: String, ok: true}|{ok: false, reason: String}} `reason` as
     *     {@link Neo.ai.services.fleet.FleetRegistryService#operatesSeat} gives it
     */
    decidesForSeat(admission, seatId, registry=null) {
        const actor = this.actorOf(admission);

        if (!actor) {
            return {ok: false, reason: 'no-principal'}
        }

        const {operates, reason} = (registry ?? this.getRegistry()).operatesSeat(actor, seatId);

        return operates ? {actor, ok: true} : {ok: false, reason}
    }

    /**
     * @summary The registry that knows who operates which seat.
     * @returns {Object}
     * @protected
     */
    getRegistry() {
        return this.registry ?? FleetRegistryService
    }
}

export default Neo.setupClass(SeatService);
