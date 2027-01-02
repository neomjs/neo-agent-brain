import {randomUUID}                    from 'node:crypto';
import {ERROR_CODES, protocolError}    from './framing.mjs';
import {buildWorkingRulesBlocks}       from './servers.mjs';
import {flushPendingSeatOptionChanges} from './seatOptions.mjs';
import {requeueAuthRequiredWakeBatch}  from './seatWake.mjs';

/**
 * @module ai/services/fleet/acp/seatPrompts
 * @summary Prompt-queue and turn-execution helpers owned by `Neo.ai.services.fleet.acp.Seat`:
 * constructs normalized queued turns, executes one ACP turn with working-rules injection,
 * turn-cancellation attribution, and login-expiry handling, and drains undelivered prompts back
 * through `Seat#promptUndelivered` (for transcript recording and live SSE streaming) whenever a
 * seat stops, crashes, or drops into `login` before queued texts run.
 */

/**
 * @summary Builds one normalized queued turn entry for `Seat#queue`. Cockpit prompts default to
 * `dropOnLogin: true` so waiting person-sent texts are returned when a turn loses authentication
 * instead of executing unexpectedly hours later after a future login.
 * @param {String|Object[]} content
 * @param {Object}          options
 * @param {String|null}     [options.author=null]
 * @param {Boolean|null}    [options.dropOnLogin=null]
 * @param {Function}        options.reject
 * @param {Function}        options.resolve
 * @param {String|null}     [options.source=null]
 * @returns {Object}
 */
export function createQueuedPrompt(content, {author=null, dropOnLogin=null, reject, resolve, source=null}) {
    const resolvedSource = typeof source === 'string' && source.trim() ? source.trim() : null;

    return {
        author     : typeof author === 'string' && author.trim() ? author.trim() : null,
        content    : typeof content === 'string' ? [{type: 'text', text: content}] : content,
        dropOnLogin: typeof dropOnLogin === 'boolean' ? dropOnLogin : resolvedSource === 'cockpit',
        reject,
        resolve,
        source     : resolvedSource
    }
}

/**
 * @summary Emits `promptUndelivered` for each never-started queued turn in FIFO order (with
 * redacted content and `promptSource` so `Observable#fire` never clobbers `source`) and rejects
 * each turn's promise with `error`.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Object[]}                       turns
 * @param {'stopped'|'crashed'|'login'}    reason
 * @param {Error}                          error
 */
export function drainUndeliveredPrompts(seat, turns, reason, error) {
    if (!Array.isArray(turns) || turns.length === 0) return;

    for (const turn of turns) {
        if (!seat.isDestroyed) {
            seat.fire('promptUndelivered', {
                ...(turn.author ? {author: turn.author} : {}),
                content: seat.redact(turn.content),
                ...(turn.source ? {promptSource: turn.source} : {}),
                reason,
                seat,
                sessionId: seat.sessionId
            })
        }

        turn.reject(error)
    }
}

/**
 * @summary Removes all `dropOnLogin` prompts (such as person-sent cockpit texts) from `seat.queue`
 * when a seat enters `login`, updates reactive `loginState`, and drains them back as undelivered
 * with `reason: 'login'` while leaving programmatic callers that await across login intact.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Error}                          error
 */
export function drainLoginPrompts(seat, error) {
    if (!Array.isArray(seat.queue) || seat.queue.length === 0) return;

    const
        dropped = [],
        kept    = [];

    for (const turn of seat.queue) {
        (turn.dropOnLogin ? dropped : kept).push(turn)
    }

    if (dropped.length === 0) return;

    seat.queue = kept;
    seat.updateLoginState();
    drainUndeliveredPrompts(seat, dropped, 'login', error)
}

/**
 * @summary Executes one ACP turn on `seat`, injecting session working rules once, firing
 * `turnStart` / `promptAccepted` / `turnEnd` (including `cancelledBy` when cancelled by an actor),
 * returning queued cockpit prompts on `-32000` login expiry, and flushing deferred options/reloads
 * before settling back into `idle`.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Object}                         turn
 * @param {String|null}                    [turn.author=null]
 * @param {Object[]}                       turn.content
 * @param {Function}                       turn.reject
 * @param {Function}                       turn.resolve
 * @param {String|null}                    [turn.source=null]
 * @param {Object|null}                    [turn.wakeBatch=null]
 * @returns {Promise<void>}
 */
export async function runSeatTurn(seat, {author=null, content, reject, resolve, source=null, wakeBatch=null}) {
    let promptBlocks = content,
        deliverRules = Boolean(seat.workingRules && seat.rulesDeliveredSessionId !== seat.sessionId),
        answer;

    if (deliverRules) {
        const ruleBlocks = buildWorkingRulesBlocks(seat.workingRules, seat.agent?.capabilities ?? null);

        if (ruleBlocks.length) {
            promptBlocks = [...ruleBlocks, ...content]
        }
    }

    const
        turnId         = `${seat.sessionId ?? 'session'}:${randomUUID()}`,
        nowFn          = typeof seat.usageNow === 'function' ? seat.usageNow : () => new Date(),
        startedAt      = new Date(nowFn()).toISOString(),
        resolvedSource = source ?? (wakeBatch ? 'wake' : null);

    seat.turn            = new AbortController();
    seat.turnCancelledBy = null;
    seat.state           = 'busy';
    // Observable#fire overwrites top-level `source` with `seat.id`, so turn origin rides as `promptSource`.
    seat.fire('turnStart', {...(author ? {author} : {}), content: seat.redact(content), ...(resolvedSource ? {promptSource: resolvedSource} : {}), seat, sessionId: seat.sessionId, startedAt, turnId});

    try {
        const {completesOnResponse, method, params} = seat.connection.encodePrompt({content: promptBlocks, sessionId: seat.sessionId});

        if (completesOnResponse) {
            answer = await seat.connection.request({method, params})
        } else {
            const
                deferred = Promise.withResolvers(),
                pending  = seat.turnDone = {
                    ...deferred,
                    active   : false,
                    sessionId: seat.sessionId
                };

            pending.promise.catch(Neo.emptyFn);
            const accepted = await seat.connection.request({method, params});

            if (accepted?.messageId && !seat.isDestroyed) {
                seat.fire('promptAccepted', {
                    messageId: accepted.messageId,
                    seat,
                    sessionId: seat.sessionId
                })
            }

            answer = await pending.promise;

            if (accepted?.messageId && answer && typeof answer === 'object' && answer.messageId == null) {
                answer = {...answer, messageId: accepted.messageId}
            }
        }

        seat.flushUpdateStream();

        if (deliverRules) {
            seat.rulesDeliveredSessionId = seat.sessionId
        }

        if (wakeBatch && !wakeBatch.settled) {
            seat.markActiveWakeAccepted(wakeBatch)
        }

        const cancelledBy = answer?.stopReason === 'cancelled' || seat.turn?.signal.aborted ? seat.turnCancelledBy : null;

        seat.turnCancelledBy = null;

        seat.isDestroyed || seat.fire('turnEnd', {
            answer    : seat.redact(answer),
            background: Boolean(answer?.background),
            ...(cancelledBy ? {cancelledBy} : {}),
            endedAt   : new Date(nowFn()).toISOString(),
            error     : null,
            errorData : null,
            seat,
            sessionId : seat.sessionId,
            startedAt,
            stopReason: answer?.stopReason ?? null,
            turnId,
            usage     : answer?.usage ?? null
        });

        resolve(answer)
    } catch (error) {
        seat.turnDone = null;
        seat.flushUpdateStream();

        if (seat.connection?.closeReason) {
            // The process ends with its connection. The sender hears of it once the state says so too
            await seat.exit.promise;
            error = protocolError('session/prompt', {message: seat.exitReason})
        }

        const
            cancelledBy  = seat.turnCancelledBy,
            scrubbed     = seat.redactError(error),
            authRequired = scrubbed?.code === ERROR_CODES.authRequired,
            stopped      = !seat.child && seat.state === 'stopped';

        seat.turnCancelledBy = null;

        if (authRequired) {
            requeueAuthRequiredWakeBatch(seat.wakeQueue, wakeBatch);
            seat.lastAuthError       = scrubbed.message;
            seat.loginStatusOverride = null;

            if (!seat.isDestroyed && !seat.ending && seat.child) {
                seat.turn  = null;
                seat.state = 'login'
            }
        } else if (wakeBatch && !wakeBatch.settled) {
            wakeBatch.settled = true
        }

        seat.isDestroyed || seat.fire('turnEnd', {
            answer    : null,
            ...(cancelledBy ? {cancelledBy} : {}),
            endedAt   : new Date(nowFn()).toISOString(),
            error     : stopped ? null : (scrubbed?.message ?? seat.redact(String(error))),
            errorData : stopped ? null : (error?.data ? seat.redact(error.data) : null),
            seat,
            sessionId : seat.sessionId,
            startedAt,
            stopReason: stopped ? 'interrupted' : 'error',
            turnId,
            usage     : null
        });

        authRequired && drainLoginPrompts(seat, scrubbed);
        reject(scrubbed)
    } finally {
        if (wakeBatch && seat.activeWakeTurn === wakeBatch) {
            seat.activeWakeTurn = null
        }
    }

    // A seat that is ending has no next turn, its agent no longer listens
    if (!seat.isDestroyed && (seat.state === 'busy' || seat.state === 'asks') && !seat.ending) {
        seat.turn = null;
        seat.optionBag?.pendingChanges.length && await flushPendingSeatOptionChanges(seat);

        if (seat.pendingReload) {
            await seat.flushPendingReload()
        } else if (!seat.isDestroyed && (seat.state === 'busy' || seat.state === 'asks') && !seat.ending) {
            seat.state = 'idle'
        }
    }
}
