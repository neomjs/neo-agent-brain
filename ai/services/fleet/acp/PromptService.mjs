import SeatService            from './SeatService.mjs';
import {hasPendingOptionWork} from './seatOptions.mjs';

/**
 * Maximum UTF-8 byte length accepted for a single person-sent prompt text (`64 KB`).
 * @type {Number}
 */
export const MAX_PROMPT_BYTES = 64 * 1024;

const
    ALLOWED_CANCEL_KEYS    = new Set(['agentId']),
    ALLOWED_PROMPT_KEYS    = new Set(['agentId', 'text']),
    PROMPTABLE_SEAT_STATES = new Set(['asks', 'busy', 'idle']);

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
 * @summary Host-side coordinator for person-sent ACP seat prompts (`promptSeat`) and turn
 * cancellation (`cancelSeatTurn`) behind Fleet operator admission.
 *
 * Security and lifecycle invariants:
 * - **Server-stamped actor provenance:** strict parameter allowlists reject any caller-supplied
 *   identity or provenance field (`viewer`, `operator`, `author`, `ownerPrincipal`, `source`,
 *   `local`, `runsHere`, etc.); the authenticated actor from {@link #decidesForSeat} is passed
 *   to `Seat#prompt` as `{author, source: 'cockpit'}` so the transcript records both who held
 *   cockpit admission and that the text arrived through the cockpit wire.
 * - **Authorization before state inspection:** every call asks {@link #decidesForSeat} before
 *   reading seat state, so unauthorized viewers cannot probe whether a seat is stopped, waiting
 *   for login, idle, or mid-turn.
 * - **Explicit state gating:** `Seat#prompt` queues in every state except `idle` (including
 *   `login`). `promptSeat` refuses `stopped`, `ending`, `login`, and non-promptable states
 *   before calling `Seat#prompt`, ensuring nothing is queued when the seat cannot accept work.
 * - **Immediate response & detached rejection guard:** `promptSeat` answers at once with
 *   `started` or `queued` (with `ahead`, counting an active turn plus queued prompts ahead of
 *   this one) without awaiting turn completion, and catches the unawaited turn promise so a
 *   later process exit never raises an unhandled rejection in the Fleet host.
 * @class Neo.ai.services.fleet.acp.PromptService
 * @extends Neo.ai.services.fleet.acp.SeatService
 * @singleton
 */
class PromptService extends SeatService {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.PromptService'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.PromptService',
        /**
         * Maximum UTF-8 byte length accepted for a prompt text.
         * @member {Number} maxPromptBytes=MAX_PROMPT_BYTES
         */
        maxPromptBytes: MAX_PROMPT_BYTES,
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * Registered live ACP seats keyed by `seatId` (`{id, seat}`).
     * @member {Map<String, Object>} seats
     * @protected
     */
    seats = new Map()

    /**
     * @summary Fleet wire verb `cancelSeatTurn({agentId})`: cancels the running turn on an
     * admitted operator's ACP seat without stopping the agent process. Returns `idle` when no
     * turn is running.
     * @param {Object}      [params={}]
     * @param {String}       params.agentId
     * @param {Object|null} [admission=null] Server-stamped admission from Fleet ingress.
     * @param {Object}      [options={}]
     * @param {Object|null} [options.registry=null]
     * @returns {Object}
     */
    cancelSeatTurn(params={}, admission=null, {registry=null}={}) {
        if (
            !isPlainObject(params) ||
            Object.keys(params).some(key => !ALLOWED_CANCEL_KEYS.has(key))
        ) {
            return {ok: false, reason: 'invalid-params', status: 'rejected'}
        }

        const {agentId} = params;

        if (!isNonEmptyString(agentId)) {
            return {ok: false, reason: 'agentId must be a non-empty string', status: 'rejected'}
        }

        const
            seatId = agentId.trim(),
            auth   = this.decidesForSeat(admission, seatId, registry);

        if (!auth.ok) {
            return {agentId: seatId, ok: false, reason: auth.reason, status: 'refused'}
        }

        const seat = this.seats.get(seatId)?.seat ?? null;

        if (!seat || seat.isDestroyed || !seat.child || seat.ending || !seat.cancel()) {
            return {
                agentId  : seatId,
                ok       : false,
                reason   : 'idle',
                seatState: seat && !seat.isDestroyed ? seat.state : 'stopped'
            }
        }

        return {
            agentId: seatId,
            ok     : true,
            status : 'cancelling'
        }
    }

    /**
     * @summary Clears all registered seats on destroy.
     * @param {...*} args
     */
    destroy(...args) {
        for (const seatId of [...this.seats.keys()]) {
            this.unregisterSeat(seatId)
        }

        super.destroy(...args)
    }

    /**
     * @summary Returns the currently registered live `Seat` instance for `seatId`, or `null`.
     * @param {String} seatId
     * @returns {Neo.ai.services.fleet.acp.Seat|null}
     */
    getSeat(seatId) {
        return this.seats.get(seatId)?.seat ?? null
    }

    /**
     * @summary Fleet wire verb `promptSeat({agentId, text})`: validates input and seat state,
     * submits a person's prompt to an admitted operator's ACP seat with stamped `{author, source}`,
     * and answers immediately with `started` or `queued` (`ahead`).
     * @param {Object}      [params={}]
     * @param {String}       params.agentId
     * @param {String}       params.text
     * @param {Object|null} [admission=null] Server-stamped admission from Fleet ingress.
     * @param {Object}      [options={}]
     * @param {Object|null} [options.registry=null]
     * @returns {Object}
     */
    promptSeat(params={}, admission=null, {registry=null}={}) {
        if (
            !isPlainObject(params) ||
            Object.keys(params).some(key => !ALLOWED_PROMPT_KEYS.has(key))
        ) {
            return {ok: false, reason: 'invalid-params', status: 'rejected'}
        }

        const {agentId, text} = params;

        if (!isNonEmptyString(agentId)) {
            return {ok: false, reason: 'agentId must be a non-empty string', status: 'rejected'}
        }

        const
            seatId = agentId.trim(),
            auth   = this.decidesForSeat(admission, seatId, registry);

        if (!auth.ok) {
            return {agentId: seatId, ok: false, reason: auth.reason, status: 'refused'}
        }

        if (typeof text !== 'string' || text.trim().length === 0) {
            return {agentId: seatId, ok: false, reason: 'empty', status: 'rejected'}
        }

        const maxBytes = Number.isInteger(this.maxPromptBytes) && this.maxPromptBytes > 0
            ? this.maxPromptBytes
            : MAX_PROMPT_BYTES;

        if (Buffer.byteLength(text, 'utf8') > maxBytes) {
            return {agentId: seatId, ok: false, reason: 'too-long', status: 'rejected'}
        }

        const seat = this.seats.get(seatId)?.seat ?? null;

        if (!seat || seat.isDestroyed) {
            return {agentId: seatId, ok: false, reason: 'stopped', seatState: 'stopped', status: 'refused'}
        }

        if (seat.child && seat.ending) {
            return {agentId: seatId, ok: false, reason: 'ending', seatState: seat.state, status: 'refused'}
        }

        if (!seat.child || seat.state === 'stopped' || seat.state === 'failed') {
            return {agentId: seatId, ok: false, reason: 'stopped', seatState: seat.state, status: 'refused'}
        }

        if (seat.state === 'login') {
            return {agentId: seatId, ok: false, reason: 'login', seatState: 'login', status: 'refused'}
        }

        if (!PROMPTABLE_SEAT_STATES.has(seat.state)) {
            return {agentId: seatId, ok: false, reason: seat.state, seatState: seat.state, status: 'refused'}
        }

        const
            turnActive = seat.state === 'busy' || seat.state === 'asks',
            queued     = seat.state !== 'idle' || Boolean(seat.reloading) || Boolean(seat.pendingReload) || hasPendingOptionWork(seat),
            ahead      = queued ? (turnActive ? 1 : 0) + (Array.isArray(seat.queue) ? seat.queue.length : 0) : 0;

        seat.prompt(text, {author: auth.actor, source: 'cockpit'}).catch(Neo.emptyFn);

        if (queued) {
            return {
                agentId: seatId,
                ahead,
                ok     : true,
                status : 'queued'
            }
        }

        return {
            agentId: seatId,
            ok     : true,
            status : 'started'
        }
    }

    /**
     * @summary Registers a live ACP seat for prompt and turn-cancellation routing. Replacing an
     * existing registration cleanly removes the previous entry; the returned cleanup hook releases
     * strictly this registration.
     * @param {String}                         seatId
     * @param {Neo.ai.services.fleet.acp.Seat} seat
     * @returns {Function} Idempotent registration-scoped unregister hook.
     */
    registerSeat(seatId, seat) {
        if (!isNonEmptyString(seatId) || !seat) {
            throw new TypeError('PromptService.registerSeat requires a non-empty seatId and a Seat instance')
        }

        const
            id    = seatId.trim(),
            entry = {id, seat};

        this.unregisterSeat(id);
        this.seats.set(id, entry);

        return () => this.unregisterSeat(id, entry)
    }

    /**
     * @summary Unregisters a seat from prompt routing. When `expectedEntry` is provided, a stale
     * cleanup hook cannot detach a successor registration.
     * @param {String}      seatId
     * @param {Object|null} [expectedEntry=null]
     */
    unregisterSeat(seatId, expectedEntry=null) {
        if (this.isDestroyed || !this.seats) return;

        const entry = this.seats.get(seatId);

        if (!entry || (expectedEntry && entry !== expectedEntry)) return;

        this.seats.delete(seatId)
    }
}

export default Neo.setupClass(PromptService);
