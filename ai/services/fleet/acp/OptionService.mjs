import Base                 from 'neo.mjs/src/core/Base.mjs';
import FleetRegistryService from '../FleetRegistryService.mjs';
import {
    hasForgedOptionProvenanceKey,
    isValidOptionValue
} from './optionHelpers.mjs';

const ALLOWED_SET_KEYS = new Set(['agentId', 'confirmed', 'optionId', 'value']);

/**
 * @summary Checks whether `value` is a plain JSON object.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @summary Checks whether `value` is a non-empty trimmed string.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0
}

/**
 * @summary Host-side coordinator for ACP seat config options (`model`, `mode`, `thought_level`,
 * boolean toggles, and any unknown category offered by an agent) behind Fleet operator admission.
 *
 * Security and lifecycle invariants:
 * - **Server-stamped actor provenance:** caller-supplied identity fields (`actor`, `decidedBy`,
 *   `ownerPrincipal`, `principal`, etc.) are rejected; the admitted `admission.ownerPrincipal` is
 *   stamped as the change actor and recorded in the seat's transcript.
 * - **Operator authorization:** every read or write checks `FleetRegistryService#operatesSeat`
 *   before reaching the registered seat.
 * - **Oversight protection:** oversight-removing modes are delegated to `seat.setOption`, which
 *   never auto-enables them without confirmation.
 * - **Mid-turn safety:** changes issued while a seat is `busy` or `asks` return immediately with
 *   `status: 'queued'` and apply cleanly once the running turn ends, before the next prompt.
 *
 * Events:
 * - `optionChange`: `{actor, agentId, category, changeKind, name, optionId, previousValue, reason, sessionId, value}`
 * - `optionDeferredSettled`: `{agentId, error?, ok, optionId, reason, status, value}` fired when a queued mid-turn option change finishes, fails, or is cancelled.
 * @class Neo.ai.services.fleet.acp.OptionService
 * @extends Neo.core.Base
 * @singleton
 */
class OptionService extends Base {
    /**
     * @member {Boolean} observable=true
     * @static
     */
    static observable = true

    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.OptionService'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.OptionService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * Optional `FleetRegistryService` collaborator override for tests (`operatesSeat`).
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
     * @summary Authorizes an admitted principal to manage options for `seatId`.
     * @param {String}      seatId
     * @param {String}      principal
     * @param {Object|null} [registryOverride=null]
     * @returns {{ok: Boolean, reason?: String}}
     * @protected
     */
    authorizeViewer(seatId, principal, registryOverride=null) {
        const
            registry = registryOverride ?? this.registry ?? FleetRegistryService,
            check    = registry?.operatesSeat?.(principal, seatId);

        if (check?.operates) return {ok: true};

        return {ok: false, reason: check?.reason ?? 'unauthorized'}
    }

    /**
     * @summary Detaches all registered seats on destroy.
     * @param {...*} args
     */
    destroy(...args) {
        for (const seatId of [...this.seats.keys()]) {
            this.unregisterSeat(seatId)
        }

        super.destroy(...args)
    }

    /**
     * @summary Returns the authorized card-ready option snapshot for one registered ACP seat.
     * @param {Object}      [params={}]
     * @param {String}       params.agentId
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` from Fleet admission.
     * @param {Object}      [options={}]
     * @param {Object|null} [options.registry=null]
     * @returns {Object}
     */
    getOptionState(params={}, admission=null, {registry=null}={}) {
        if (!isPlainObject(params) || hasForgedOptionProvenanceKey(params)) {
            return {ok: false, reason: 'invalid-params', status: 'rejected'}
        }

        const {agentId} = params;

        if (!isNonEmptyString(agentId)) {
            return {ok: false, reason: 'agentId must be a non-empty string', status: 'rejected'}
        }

        const
            seatId    = agentId.trim(),
            principal = admission?.ownerPrincipal;

        if (!isNonEmptyString(principal)) {
            return {agentId: seatId, ok: false, reason: 'no-principal', status: 'refused'}
        }

        const auth = this.authorizeViewer(seatId, principal, registry);

        if (!auth.ok) {
            return {agentId: seatId, ok: false, reason: auth.reason, status: 'refused'}
        }

        const entry = this.seats.get(seatId);

        if (!entry) {
            return {agentId: seatId, ok: false, reason: 'seat-not-registered', status: 'unavailable'}
        }

        return {
            agentId      : seatId,
            configOptions: entry.seat.configOptions,
            ok           : true,
            optionState  : entry.seat.optionState,
            seatState    : entry.seat.state,
            status       : 'ok'
        }
    }

    /**
     * @summary Registers a live ACP seat for option coordination and forwards `optionChange` events.
     * Replacing an existing registration cleanly detaches the previous listener; the returned
     * cleanup hook releases strictly this registration.
     * @param {String}                         seatId
     * @param {Neo.ai.services.fleet.acp.Seat} seat
     * @returns {Function} Idempotent registration-scoped unregister hook.
     */
    registerSeat(seatId, seat) {
        if (!isNonEmptyString(seatId) || !seat) {
            throw new TypeError('OptionService.registerSeat requires a non-empty seatId and a Seat instance')
        }

        const id = seatId.trim();

        this.unregisterSeat(id);

        let entry;

        const onOptionChange = event => {
            if (this.isDestroyed || seat.isDestroyed || this.seats.get(id) !== entry) return;

            this.fire('optionChange', {
                actor        : event.actor,
                agentId      : id,
                category     : event.category,
                changeKind   : event.changeKind,
                name         : event.name,
                optionId     : event.optionId,
                previousValue: event.previousValue,
                reason       : event.reason,
                sessionId    : event.sessionId,
                value        : event.value
            })
        };

        entry = {
            cleanup: () => {
                if (!seat.isDestroyed) {
                    seat.un('optionChange', onOptionChange)
                }
            },
            id,
            seat
        };

        seat.on('optionChange', onOptionChange);
        this.seats.set(id, entry);

        return () => this.unregisterSeat(id, entry)
    }

    /**
     * @summary Fleet wire verb `setSeatOption({agentId, optionId, value, confirmed?})`: sets one
     * config option on an admitted operator's ACP seat. Strips internal non-serializable fields so
     * the returned payload is strictly wire-safe JSON.
     * @param {Object}      [params={}]
     * @param {String}       params.agentId
     * @param {Boolean}     [params.confirmed=false]
     * @param {String}       params.optionId
     * @param {String|Boolean} params.value
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` from Fleet admission.
     * @param {Object}      [options={}]
     * @param {Object|null} [options.registry=null]
     * @returns {Promise<Object>}
     */
    async setSeatOption(params={}, admission=null, {registry=null}={}) {
        if (
            !isPlainObject(params) ||
            hasForgedOptionProvenanceKey(params) ||
            Object.keys(params).some(key => !ALLOWED_SET_KEYS.has(key))
        ) {
            return {ok: false, reason: 'invalid-params', status: 'rejected'}
        }

        const {agentId, confirmed, optionId, value} = params;

        if (!isNonEmptyString(agentId) || !isNonEmptyString(optionId)) {
            return {ok: false, reason: 'agentId and optionId must be non-empty strings', status: 'rejected'}
        }

        if (!isValidOptionValue(value)) {
            return {ok: false, reason: 'value must be a non-empty string or boolean', status: 'rejected'}
        }

        if (confirmed !== undefined && typeof confirmed !== 'boolean') {
            return {ok: false, reason: 'confirmed must be a boolean', status: 'rejected'}
        }

        const
            seatId    = agentId.trim(),
            optId     = optionId.trim(),
            principal = admission?.ownerPrincipal;

        if (!isNonEmptyString(principal)) {
            return {agentId: seatId, ok: false, optionId: optId, reason: 'no-principal', status: 'refused'}
        }

        const auth = this.authorizeViewer(seatId, principal, registry);

        if (!auth.ok) {
            return {agentId: seatId, ok: false, optionId: optId, reason: auth.reason, status: 'refused'}
        }

        const entry = this.seats.get(seatId);

        if (!entry) {
            return {agentId: seatId, ok: false, optionId: optId, reason: 'seat-not-registered', status: 'unavailable'}
        }

        const result = await entry.seat.setOption({
            actor    : principal,
            confirmed: confirmed === true,
            optionId : optId,
            value
        });

        const {applied, ...wireSafe} = result;

        if (applied && typeof applied.then === 'function') {
            applied.then(
                finalResult => {
                    if (this.isDestroyed || this.seats.get(seatId) !== entry) return;

                    this.fire('optionDeferredSettled', {
                        agentId : seatId,
                        ok      : Boolean(finalResult?.ok),
                        optionId: optId,
                        reason  : finalResult?.reason ?? null,
                        status  : finalResult?.status ?? 'settled',
                        value   : finalResult?.value ?? value
                    })
                },
                error => {
                    if (this.isDestroyed || this.seats.get(seatId) !== entry) return;

                    const reason = error instanceof Error ? error.message : String(error ?? 'deferred-option-failed');

                    this.fire('optionDeferredSettled', {
                        agentId : seatId,
                        error   : reason,
                        ok      : false,
                        optionId: optId,
                        reason,
                        status  : 'failed',
                        value
                    })
                }
            )
        }

        return {
            agentId: seatId,
            ...wireSafe
        }
    }

    /**
     * @summary Unregisters a seat from option coordination and removes its listener. When
     * `expectedEntry` is provided, a stale cleanup hook cannot detach a successor registration.
     * @param {String}      seatId
     * @param {Object|null} [expectedEntry=null]
     */
    unregisterSeat(seatId, expectedEntry=null) {
        if (this.isDestroyed || !this.seats) return;

        const entry = this.seats.get(seatId);

        if (!entry || (expectedEntry && entry !== expectedEntry)) return;

        this.seats.delete(seatId);
        entry.cleanup()
    }
}

export default Neo.setupClass(OptionService);
