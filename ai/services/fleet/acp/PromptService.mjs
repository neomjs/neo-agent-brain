import SeatService, {
    isNonEmptyString,
    isPlainObject
}                               from './SeatService.mjs';
import {hasPendingOptionWork}   from './seatOptions.mjs';

/**
 * Maximum UTF-8 byte length accepted for a single person-sent prompt text (`64 KB`).
 * @type {Number}
 */
export const MAX_PROMPT_BYTES = 64 * 1024;

/**
 * Maximum number of waiting queued prompts permitted per seat before refusing with `too-many`.
 * @type {Number}
 */
export const MAX_QUEUED_PROMPTS = 16;

const
    ALLOWED_CANCEL_KEYS    = new Set(['agentId']),
    ALLOWED_PROMPT_KEYS    = new Set(['agentId', 'text']),
    PROMPTABLE_SEAT_STATES = new Set(['asks', 'busy', 'idle']);

/**
 * @summary Host-side coordinator for person-sent ACP seat prompts (`promptSeat`) and turn
 * cancellation (`cancelSeatTurn`) behind Fleet operator admission.
 *
 * Security and lifecycle invariants:
 * - **Server-stamped actor provenance:** strict parameter allowlists reject any caller-supplied
 *   identity or provenance field (`viewer`, `operator`, `author`, `ownerPrincipal`, `source`,
 *   `local`, `runsHere`, etc.); the authenticated actor from {@link #decidesForSeat} is passed
 *   to `Seat#prompt` as `{author, source: 'cockpit'}` and to `Seat#cancel` as `{actor}` so both
 *   messages and cancelled turn ends record who acted.
 * - **Authorization before state inspection:** every call asks {@link #decidesForSeat} before
 *   reading seat state, so unauthorized viewers cannot probe whether a seat is stopped, waiting
 *   for login, idle, or mid-turn.
 * - **Explicit state gating & bounded queue:** `promptSeat` refuses `stopped`, `ending`, `login`,
 *   and non-promptable states before calling `Seat#prompt`, caps waiting queued prompts at
 *   {@link #maxQueuedPrompts} (`too-many`), and relies on `Seat` to drain never-started cockpit
 *   prompts back into the transcript and SSE stream as `undelivered` (`stopped`, `crashed`, or
 *   `login`) so no accepted text vanishes silently or executes hours later after a re-login.
 * - **Immediate response & detached rejection guard:** `promptSeat` answers at once with
 *   `started` or `queued` (with `ahead`, counting an active turn plus queued prompts ahead of
 *   this one) without awaiting turn completion, and catches the unawaited turn promise so a
 *   later exit or login expiry never raises an unhandled rejection in the Fleet host.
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
         * Maximum number of waiting queued prompts permitted per seat.
         * @member {Number} maxQueuedPrompts=MAX_QUEUED_PROMPTS
         */
        maxQueuedPrompts: MAX_QUEUED_PROMPTS,
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Fleet wire verb `cancelSeatTurn({agentId})`: cancels the running turn on an
     * admitted operator's ACP seat without stopping the agent process, stamping the authenticated
     * actor onto the cancelled turn end. Returns `idle` when no turn is running.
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

        const seat = this.getSeat(seatId);

        if (!seat || seat.isDestroyed || !seat.child || seat.ending || !seat.cancel({actor: auth.actor})) {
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
     * @summary Fleet wire verb `promptSeat({agentId, text})`: validates input, seat state, and
     * queue cap, submits a person's prompt to an admitted operator's ACP seat with stamped
     * `{author, source: 'cockpit'}`, and answers immediately with `started` or `queued` (`ahead`).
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

        const seat = this.getSeat(seatId);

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
            turnActive   = seat.state === 'busy' || seat.state === 'asks',
            queued       = seat.state !== 'idle' || Boolean(seat.reloading) || Boolean(seat.pendingReload) || hasPendingOptionWork(seat),
            waitingCount = Array.isArray(seat.queue) ? seat.queue.length : 0,
            maxQueued    = Number.isInteger(this.maxQueuedPrompts) && this.maxQueuedPrompts > 0
                ? this.maxQueuedPrompts
                : MAX_QUEUED_PROMPTS;

        if (queued && waitingCount >= maxQueued) {
            return {agentId: seatId, ok: false, reason: 'too-many', status: 'refused'}
        }

        const ahead = queued ? (turnActive ? 1 : 0) + waitingCount : 0;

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
}

export default Neo.setupClass(PromptService);
