/**
 * @module ai/daemons/wake/sessionRotation
 * @summary The session-rotation contract between the plane's emitter and the host wake receiver:
 * one trigger, one envelope type, the human-input quiet window a typed rotation waits for, and the
 * emitter's verdicts over a seat's sunset receipt.
 *
 * A seat that writes its sunset handover continues in a fresh session opened through the signed
 * channel its wakes use, but never through a wake route. A `SESSION_ROTATE` subscription publishes a
 * route that admits only `session/rotate` envelopes, and every other route admits only `wake/digest`.
 * So a rotation cannot be typed into a seat as a wake, and a wake digest cannot open a session.
 *
 * **Why typing waits for an opening, and for how long.** A typed delivery races a person using the same
 * computer: the frontmost assertion catches focus lost before a keystroke batch, while focus lost between
 * a check and a keystroke sends the text to another window. So a rotation types only on an unlocked screen,
 * at a pause in keyboard and pointer, and an unreadable idle clock defers rather than guessing. A closed app
 * ({@link ROTATION_APP_CLOSED}) is waited for as well: whoever closes a seat and starts it again gets the session
 * its handover asked for, not the one the app restores.
 *
 * Under the plane's signed hold a rotation waits for its opening until the hold ends ({@link rotationDeadline}), because
 * nothing a shorter bound guards is left: the plane holds the seat's wakes, so none reach the session that
 * ended, and a session someone starts by hand claims the seat on its first prompt, which the holder fence
 * reads right before Cmd+N. A shorter bound only loses the rotation to a host that stays busy past it. A lost
 * front is asked again too, since no session exists yet ({@link isPreSessionFailure}), but only
 * {@link ROTATION_MAX_ACTIVATION_LOSSES} times: each attempt takes the front from whatever a person has open.
 * A timed-out attempt stays in view until it returns, settling `delivered` if it landed or a new session id
 * claimed the seat and otherwise retrying at most {@link ROTATION_MAX_TIMEOUT_RETRIES} time inside the hold.
 * An envelope without a valid hold keeps {@link ROTATION_MAX_AGE_MS}.
 *
 * Pure (no fs, spawn or timers), so Memory Core, the manifest builder, the receiver and its adapters
 * share one fact set without widening any of their dependency closures. The rotation lane and the wake
 * hold read the same verdicts, so the plane never holds a seat's wakes for a receipt it will not rotate.
 *
 * @see ai/daemons/orchestrator/scheduling/sessionRotation.mjs
 * @see ai/daemons/wake/receiver.mjs
 * @see ai/daemons/wake/localWakeAdapters.mjs
 * @see ai/daemons/wake/buildReceiverManifest.mjs
 */

/**
 * The subscription trigger whose route carries rotations. No wake evaluator matches it
 * (`wakeCoalescePolicy.mjs` matches its triggers by name), so it never receives a digest.
 * @type {String}
 */
export const SESSION_ROTATE_TRIGGER = 'SESSION_ROTATE';

/**
 * The envelope type a rotation route admits.
 * @type {String}
 */
export const SESSION_ROTATE_EVENT_TYPE = 'session/rotate';

/**
 * The envelope type every route without an `admits` field admits: the wake digest.
 * @type {String}
 */
export const WAKE_DIGEST_EVENT_TYPE = 'wake/digest';

/**
 * How long the host's keyboard and pointer must be untouched before a rotation types. It outlasts the typing,
 * about six seconds from the activation to the prompt's Return, so a person pausing at work rarely takes the
 * front back halfway.
 * @type {Number}
 */
export const HUMAN_INPUT_QUIET_MS = 15 * 1000;

/**
 * How long after its accept the receiver may type a rotation whose envelope carries no valid hold, as from an
 * older plane: the receiver cannot tell when that plane stops holding the seat's wakes, so the wait keeps a
 * wall-clock bound. Past it the rotation fails without a keystroke (`session-rotate-expired`).
 * @type {Number}
 */
export const ROTATION_MAX_AGE_MS = 60 * 1000;

/**
 * How many attempts may lose the front before a rotation fails ({@link ROTATION_FRONT_LOST}). Each one took
 * the front from whatever a person had open, so a window that cannot keep it is not asked for hours.
 * @type {Number}
 */
export const ROTATION_MAX_ACTIVATION_LOSSES = 5;

/**
 * How many consecutive pre-activation `system-events-unavailable` defers a rotation may take on a
 * non-stuck host before failing cleanly, preventing an unbounded retry loop until `holdUntil`.
 * @type {Number}
 */
export const ROTATION_MAX_SYSTEM_EVENTS_DEFERS = 3;

/**
 * Defer reason: a stuck `System Events` process was recycled once via `SIGKILL`; the next retry's
 * Apple Event relaunches it.
 * @type {String}
 */
export const SYSTEM_EVENTS_RECYCLED = 'system-events-recycled';

/**
 * Outcome reason: `System Events` failed before activation and was either healthy/unreadable or
 * already past the persisted recycle cap.
 * @type {String}
 */
export const SYSTEM_EVENTS_UNAVAILABLE = 'system-events-unavailable';

/**
 * Phase marker raised by the AppleScript resolution block before activation when `System Events`
 * cannot answer.
 * @type {String}
 */
export const SYSTEM_EVENTS_UNAVAILABLE_BEFORE_ACTIVATION = 'System Events unavailable before activation';

/**
 * How soon the receiver asks a deferred rotation again, instead of at its next periodic re-drain.
 * @type {Number}
 */
export const ROTATION_RETRY_MS = 1000;

/**
 * Defer reason: the seat's window lost the front before the prompt's Return, so no session started, and the
 * rotation may ask again up to {@link ROTATION_MAX_ACTIVATION_LOSSES} times.
 * @type {String}
 */
export const ROTATION_ACTIVATION_LOST = 'activation-lost';

/**
 * Failure reason: the seat's window lost the front {@link ROTATION_MAX_ACTIVATION_LOSSES} times, each before
 * the prompt's Return, so no session started.
 * @type {String}
 */
export const ROTATION_FRONT_LOST = 'session-rotate-front-lost';

/**
 * Defer reason: the screen is locked, so no window can take the front. The rotation waits for the unlock
 * without activating, never past its deadline ({@link rotationDeadline}).
 * @type {String}
 */
export const ROTATION_SCREEN_LOCKED = 'screen-locked';

/**
 * Defer reason: the seat's app is closed, or started less than {@link ROTATION_APP_SETTLE_MS} ago, so no window
 * takes input yet. The rotation waits for the app, never past its deadline ({@link rotationDeadline}).
 * @type {String}
 */
export const ROTATION_APP_CLOSED = 'app-closed';

/**
 * How long a seat's app must have run before a rotation types into it. Claude Desktop takes input 1 to 3 seconds
 * after its start.
 * @type {Number}
 */
export const ROTATION_APP_SETTLE_MS = 10 * 1000;

/**
 * How soon the receiver looks again for the app a rotation waits for. Each look lists the host's processes, so it
 * comes less often than {@link ROTATION_RETRY_MS}.
 * @type {Number}
 */
export const ROTATION_APP_RETRY_MS = 5 * 1000;

/**
 * Failure reason: the rotation was still untyped at its deadline ({@link rotationDeadline}), so it opens
 * no session.
 * @type {String}
 */
export const ROTATION_EXPIRED = 'session-rotate-expired';

/**
 * Failure reason: the receiver stopped waiting for this attempt (its timeout fired), so work that
 * settles later opens no session.
 * @type {String}
 */
export const ROTATION_ABORTED = 'session-rotate-aborted';

/**
 * Failure reason: another session claimed the seat ({@link seatHolderKey}) after the rotation's first
 * attempt, so a fresh session would be a second live session of the seat.
 * @type {String}
 */
export const ROTATION_SUPERSEDED = 'session-rotate-superseded';

/**
 * Defer/unknown reason: a GUI rotation attempt outlived `attemptTimeoutMs`.
 * @type {String}
 */
export const ROTATION_ATTEMPT_TIMED_OUT = 'session-rotate-attempt-timed-out';

/**
 * Delivered reason: a timed-out GUI rotation was confirmed by its late attempt returning delivered
 * or by observing a concrete new seat session id.
 * @type {String}
 */
export const ROTATION_TIMEOUT_CONFIRMED_DELIVERED = 'session-rotate-timeout-confirmed-delivered';

/**
 * Maximum post-timeout or post-clean-exit re-dispatch attempts allowed when the concrete baseline session still holds the seat.
 * @type {Number}
 */
export const ROTATION_MAX_TIMEOUT_RETRIES = 1;

/**
 * How long after a clean GUI rotation script exit the receiver waits for a new session to claim the seat before
 * treating the prompt as lost and re-asking once inside the hold.
 * @type {Number}
 */
export const ROTATION_CONFIRM_WAIT_MS = 60 * 1000;

/**
 * Defer reason: a GUI rotation script exited cleanly, and the receiver is waiting up to {@link ROTATION_CONFIRM_WAIT_MS}
 * for a new seat session id to replace the recorded baseline holder before marking `delivered`.
 * @type {String}
 */
export const ROTATION_AWAITING_SESSION_START = 'session-rotate-awaiting-session-start';

/**
 * Delivered reason: a clean GUI rotation exit was confirmed by observing a concrete new seat session id.
 * @type {String}
 */
export const ROTATION_SESSION_CONFIRMED_DELIVERED = 'session-rotate-session-confirmed-delivered';

/**
 * Failure reason: a clean GUI rotation exit left the seat on the old session past {@link ROTATION_CONFIRM_WAIT_MS}
 * with no remaining retry budget.
 * @type {String}
 */
export const ROTATION_SESSION_NOT_STARTED = 'session-rotate-session-not-started';

/**
 * Defer reason: a person used the keyboard or pointer within {@link HUMAN_INPUT_QUIET_MS}.
 * @type {String}
 */
export const HUMAN_INPUT_ACTIVE = 'human-input-active';

/**
 * Defer reason: the idle clock could not be read, so the rotation waits rather than guesses.
 * @type {String}
 */
export const HUMAN_INPUT_UNKNOWN = 'human-input-unknown';

/**
 * @summary The envelope type a subscription's route admits, or `null` for the wake default.
 * @param {Object} subscription A `WAKE_SUBSCRIPTION` record.
 * @param {String} [subscription.trigger]
 * @returns {String|null} `session/rotate` for a rotation route, else `null` (the manifest omits the field).
 */
export function admittedEventType({trigger} = {}) {
    return trigger === SESSION_ROTATE_TRIGGER ? SESSION_ROTATE_EVENT_TYPE : null
}

/**
 * @summary The envelope type a published route admits.
 * @param {Object} route A receiver manifest route.
 * @returns {String} The route's `admits`, defaulting to `wake/digest`.
 */
export function routeAdmits(route) {
    return route?.admits || WAKE_DIGEST_EVENT_TYPE
}

/**
 * @summary Whether an envelope asks for a fresh session rather than delivering a wake.
 * @param {Object} envelope A signed Shape-B envelope.
 * @returns {Boolean}
 */
export function isSessionRotation(envelope) {
    return envelope?.eventType === SESSION_ROTATE_EVENT_TYPE
}

/**
 * @summary The one event id a rotation for this receipt may carry, so a re-emission is the same record.
 * @param {String} receiptMessageId The sunset handover's message id.
 * @returns {String}
 */
export function rotationEventId(receiptMessageId) {
    return `session-rotate:${receiptMessageId}`
}

/**
 * @summary Whether a rotation names its receipt and carries that receipt's event id.
 *
 * The receiver keys its records by event id, so an id chosen apart from the receipt would let one
 * handover open two sessions.
 *
 * @param {Object} envelope A `session/rotate` envelope.
 * @returns {Boolean}
 */
export function hasReceiptIdentity(envelope) {
    const receipt = envelope?.payload?.receiptMessageId;

    return typeof receipt === 'string' && receipt.length > 0 && envelope.eventId === rotationEventId(receipt)
}

/**
 * @summary The first prompt a rotation types into the fresh session, or `null` when it carries none.
 * @param {Object} envelope A `session/rotate` envelope.
 * @returns {String|null}
 */
export function rotationPrompt(envelope) {
    const prompt = envelope?.payload?.prompt;

    return typeof prompt === 'string' && prompt.trim() ? prompt : null
}

/**
 * @summary Decides whether a rotation may type now, from the host's human-input idle time.
 * @param {Number|null} idleMs Milliseconds since the last keyboard or pointer input, `null` when unreadable.
 * @returns {{action: 'type'}|{action: 'defer', reason: String}}
 */
export function evaluateHumanInput(idleMs) {
    if (!Number.isFinite(idleMs)) return {action: 'defer', reason: HUMAN_INPUT_UNKNOWN};
    if (idleMs < HUMAN_INPUT_QUIET_MS) return {action: 'defer', reason: HUMAN_INPUT_ACTIVE};

    return {action: 'type'}
}

/**
 * @summary Whether a rotation is too old to type. An unreadable accept time is too old: a rotation that
 * cannot be aged cannot be shown to be on time.
 * @param {Object} record The receiver record ({@link rotationDeadline}).
 * @param {Number} now
 * @returns {Boolean}
 */
export function isRotationExpired(record, now) {
    return !(now < rotationDeadline(record))
}

/**
 * @summary The last moment a rotation may open its session: the envelope's `holdUntil`, where the plane stops
 * holding the seat's wakes for it, or {@link ROTATION_MAX_AGE_MS} after its accept without a valid hold.
 * @param {Object} record The receiver record.
 * @param {String} record.acceptedAt
 * @param {Object} [record.envelope] Its `payload.holdUntil`, when the plane sent one.
 * @returns {Number} Epoch ms, `NaN` for an unreadable accept time (never on time).
 */
export function rotationDeadline({acceptedAt, envelope} = {}) {
    const accepted = Date.parse(acceptedAt),
          hold     = Date.parse(envelope?.payload?.holdUntil);

    return Number.isFinite(accepted) && Number.isFinite(hold) ? hold : accepted + ROTATION_MAX_AGE_MS
}

/**
 * @summary The session that holds a Claude seat, from the wake listener's record: the session the seat's
 * last prompt claimed it for. A session someone opens claims the seat on its first prompt, so a holder
 * that changed since a rotation's first attempt names a successor the rotation must not duplicate.
 * @param {Object|null} record The listener record (`wakeListenerHook.mjs`).
 * @returns {String|null} `<sessionId>#<pid>`, or `null` without a readable holder.
 */
export function seatHolderKey(record) {
    const owner = record?.owner;

    return typeof owner?.sessionId === 'string' && owner.sessionId ? `${owner.sessionId}#${owner.session?.pid ?? ''}` : null
}

/**
 * @summary Extracts the non-empty session id prefix from a {@link seatHolderKey} (`<sessionId>#<pid>`),
 * or `null` when missing or malformed.
 * @param {String|null} [holder=null]
 * @returns {String|null}
 */
export function extractHolderSessionId(holder = null) {
    if (typeof holder !== 'string' || holder.length === 0) return null;
    const sep = holder.indexOf('#');
    const id  = sep >= 0 ? holder.slice(0, sep) : holder;

    return id.length > 0 ? id : null
}

/**
 * @summary Whether a live seat holder names a concrete new session id relative to the recorded baseline.
 * A restarted app that restores the same session id under a different process id is not a new session.
 * @param {String|null} [baseline=null]
 * @param {String|null} [holder=null]
 * @returns {Boolean}
 */
export function isNewSeatSession(baseline = null, holder = null) {
    const holderSession = extractHolderSessionId(holder);

    if (!holderSession) return false;
    if (baseline == null) return true;

    const baseSession = extractHolderSessionId(baseline);

    return baseSession !== null && holderSession !== baseSession
}

const isDeliveredOutcome = value => value === 'delivered' || value?.outcome === 'delivered';

/**
 * @summary Decides what the receiver does when a GUI rotation attempt times out (`unknown`),
 * from the seat holder observed before and after the attempt and any settled late outcome.
 * @param {Object} [options]
 * @param {String|null} [options.baseline=null] Holder recorded before the attempt.
 * @param {String|null} [options.holder=null] Current holder read after the timeout.
 * @param {Boolean} [options.expired=false] Whether the rotation deadline has passed.
 * @param {Number} [options.timeoutRetries=0] Post-timeout retries already consumed.
 * @param {String|Object|null} [options.lateOutcome=null] Settled late outcome from the timed-out attempt, if known.
 * @returns {{action: 'delivered'|'defer'|'failed'|'unknown', outcomeReason: String}}
 */
export function evaluateRotationAttemptTimeout({baseline = null, holder = null, expired = false, timeoutRetries = 0, lateOutcome = null} = {}) {
    if (isDeliveredOutcome(lateOutcome) || isNewSeatSession(baseline, holder)) {
        return {action: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED}
    }
    const baseSession   = extractHolderSessionId(baseline),
          holderSession = extractHolderSessionId(holder);

    if (!baseSession || !holderSession) {
        return {action: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT}
    }
    if (expired) {
        return {action: 'failed', outcomeReason: ROTATION_EXPIRED}
    }
    if (holder !== baseline) {
        return {action: 'failed', outcomeReason: ROTATION_SUPERSEDED}
    }
    return {
        action       : (timeoutRetries || 0) < ROTATION_MAX_TIMEOUT_RETRIES ? 'defer' : 'unknown',
        outcomeReason: ROTATION_ATTEMPT_TIMED_OUT
    }
}

/**
 * @summary Evaluates the adapter-boundary holder fence for a GUI rotation right before Cmd+N.
 * @param {Object} [options]
 * @param {String|null} [options.baseline=null] Recorded baseline holder.
 * @param {String|null} [options.holder=null] Live seat holder.
 * @param {Boolean} [options.postTimeout=false] Whether this dispatch is a post-timeout retry.
 * @returns {String|null} Veto or confirmation reason, or `null` to proceed.
 */
export function evaluateRotationGuard({baseline = null, holder = null, postTimeout = false} = {}) {
    if (!postTimeout) return holder !== (baseline ?? null) ? ROTATION_SUPERSEDED : null;
    if (isNewSeatSession(baseline, holder)) return ROTATION_TIMEOUT_CONFIRMED_DELIVERED;
    if (!extractHolderSessionId(baseline) || !extractHolderSessionId(holder)) return ROTATION_ATTEMPT_TIMED_OUT;
    return holder !== baseline ? ROTATION_SUPERSEDED : null
}

/**
 * @summary Decides whether a clean GUI rotation script exit can immediately finish as `delivered` or must park
 * awaiting a concrete new seat session id (`isNewSeatSession`).
 * @param {Object} [options]
 * @param {String|null} [options.baseline=null] Holder recorded before the attempt.
 * @param {String|null} [options.holder=null] Live holder read after the clean exit.
 * @returns {{action: 'delivered'|'defer', outcomeReason: String|null}}
 */
export function evaluateCleanRotationExit({baseline = null, holder = null} = {}) {
    if (!extractHolderSessionId(baseline)) return {action: 'delivered', outcomeReason: null};
    if (isNewSeatSession(baseline, holder)) return {action: 'delivered', outcomeReason: ROTATION_SESSION_CONFIRMED_DELIVERED};
    return {action: 'defer', outcomeReason: ROTATION_AWAITING_SESSION_START}
}

/**
 * @summary Resolves the post-dispatch outcome for a GUI rotation attempt across clean-exit confirmation,
 * post-retry session confirmation, and timeout deferral under the shared bounded retry cap.
 * @param {Object} options
 * @param {Object} options.record Dispatching receiver record.
 * @param {String} options.outcome Adapter outcome string.
 * @param {String|undefined} [options.outcomeReason] Adapter outcome reason.
 * @param {String|null} options.holder Live seat holder read after dispatch.
 * @param {Number} options.now Clock epoch ms.
 * @returns {{outcome: String, outcomeReason: String|undefined}}
 */
export function resolveGuiRotationOutcome({record, outcome, outcomeReason, holder, now}) {
    const usedRetries = (record.attemptTimeoutCount || 0) + (record.sessionStartMissCount || 0);

    if (usedRetries > 0 && outcome !== 'delivered' && isNewSeatSession(record.seatHolder, holder)) {
        return {outcome: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED}
    }
    if (outcome === 'delivered') {
        const clean = evaluateCleanRotationExit({baseline: record.seatHolder, holder});
        return {outcome: clean.action === 'defer' ? 'deferred' : clean.action, outcomeReason: clean.outcomeReason ?? outcomeReason}
    }
    if (outcome === 'unknown') {
        const decision = evaluateRotationAttemptTimeout({
            baseline      : record.seatHolder,
            holder,
            expired       : isRotationExpired(record, now),
            timeoutRetries: usedRetries
        });
        return {outcome: decision.action === 'defer' ? 'deferred' : decision.action, outcomeReason: decision.outcomeReason}
    }
    return {outcome, outcomeReason}
}

/**
 * @summary Evaluates pre-dispatch GUI rotation guards (clean-exit session confirmation, late-attempt settlement,
 * post-timeout confirmation/fail-closed, deadline expiration, holder supersession, and locked-screen deferral).
 * @param {Object} options
 * @param {Object} options.record Dispatching receiver record.
 * @param {String|null} options.holder Current seat holder.
 * @param {Number} options.now Clock epoch ms.
 * @param {Boolean|null} options.screenLocked Current host lock state.
 * @param {Boolean} [options.latePending=false] Whether a prior timed-out attempt is still unsettled.
 * @param {String|Object|null} [options.lateOutcome=null] Settled outcome of the prior timed-out attempt, if any.
 * @param {Number} [options.confirmWaitMs=ROTATION_CONFIRM_WAIT_MS] Clean-exit session-start confirmation window.
 * @returns {Object} Either `{action: 'dispatch', seatHolder, postTimeout, sessionStartMissCount?}` or `{action: 'transition'|'defer', state, patch, logLevel, log, retryKind?}`.
 */
export function evaluateGuiRotationDispatch({record, holder, now, screenLocked, latePending = false, lateOutcome = null, confirmWaitMs = ROTATION_CONFIRM_WAIT_MS}) {
    const baseline = record.seatHolder === undefined ? holder : record.seatHolder,
          nowIso   = new Date(now).toISOString(),
          sub      = record.subscriptionId,
          end      = (state, patch, logLevel, log, action = 'transition', extra = {}) => ({action, state, patch, logLevel, log, ...extra});

    let sessionStartMissCount = record.sessionStartMissCount || 0;

    if (record.deferReason === ROTATION_AWAITING_SESSION_START) {
        if (isNewSeatSession(baseline, holder)) {
            return end('delivered', {
                outcomeReason         : ROTATION_SESSION_CONFIRMED_DELIVERED, cleanExitAt: null, holdStartedAt: null,
                lastTranscriptGrowthAt: null, waitStage: 'delivered', recipientObservedAt: nowIso, dispatchFinishedAt: nowIso
            }, 'log', `[Wake Receiver] rotation delivered ${sub} (${ROTATION_SESSION_CONFIRMED_DELIVERED})`)
        }
        const cleanExitMs = Date.parse(record.cleanExitAt),
              waitElapsed = !Number.isFinite(cleanExitMs) || (now - cleanExitMs) >= confirmWaitMs;
        if (!waitElapsed && !isRotationExpired(record, now)) {
            return end('pending', {
                deferredAt : nowIso, deferReason: ROTATION_AWAITING_SESSION_START,
                cleanExitAt: record.cleanExitAt, seatHolder: baseline ?? null
            }, null, null, 'defer')
        }
        if (isRotationExpired(record, now)) {
            return end('failed', {outcomeReason: ROTATION_EXPIRED, cleanExitAt: null, dispatchFinishedAt: nowIso}, 'error',
                `[Wake Receiver] rotation EXPIRED ${sub}: no new session started before its hold ended`)
        }
        if (!extractHolderSessionId(holder)) {
            return end('failed', {outcomeReason: ROTATION_SESSION_NOT_STARTED, cleanExitAt: null, dispatchFinishedAt: nowIso}, 'error',
                `[Wake Receiver] rotation FAILED ${sub} (${ROTATION_SESSION_NOT_STARTED}): holder unreadable after clean exit`)
        }
        if (holder !== baseline) {
            return end('failed', {outcomeReason: ROTATION_SUPERSEDED, cleanExitAt: null, dispatchFinishedAt: nowIso}, 'error',
                `[Wake Receiver] rotation SUPERSEDED ${sub}: another session holds ${record.envelope.agentIdentity} since the first attempt; failed without a keystroke`)
        }
        const usedRetries = (record.attemptTimeoutCount || 0) + sessionStartMissCount;
        if (usedRetries >= ROTATION_MAX_TIMEOUT_RETRIES) {
            return end('failed', {outcomeReason: ROTATION_SESSION_NOT_STARTED, cleanExitAt: null, dispatchFinishedAt: nowIso}, 'error',
                `[Wake Receiver] rotation FAILED ${sub} (${ROTATION_SESSION_NOT_STARTED}): no new session started within ${confirmWaitMs} ms on retry`)
        }
        sessionStartMissCount += 1;
    }

    const postTimeout = (record.attemptTimeoutCount || 0) > 0 || sessionStartMissCount > 0;

    if (postTimeout) {
        const hadTimeout = (record.attemptTimeoutCount || 0) > 0;
        if (isDeliveredOutcome(lateOutcome) || isNewSeatSession(baseline, holder)) {
            const outcomeReason = hadTimeout ? ROTATION_TIMEOUT_CONFIRMED_DELIVERED : ROTATION_SESSION_CONFIRMED_DELIVERED;
            return end('delivered', {
                outcomeReason, holdStartedAt: null, lastTranscriptGrowthAt: null,
                waitStage: 'delivered', recipientObservedAt: nowIso, dispatchFinishedAt: nowIso
            }, 'log', `[Wake Receiver] rotation delivered ${sub} (${outcomeReason})`)
        }
        if (hadTimeout && latePending && !isRotationExpired(record, now)) {
            return end('pending', {deferredAt: nowIso, deferReason: ROTATION_ATTEMPT_TIMED_OUT, seatHolder: baseline ?? null},
                null, null, 'defer', {retryKind: 'app'})
        }
        if (!extractHolderSessionId(baseline) || !extractHolderSessionId(holder)) {
            const reason = hadTimeout ? ROTATION_ATTEMPT_TIMED_OUT : ROTATION_SESSION_NOT_STARTED;
            return end(hadTimeout ? 'unknown' : 'failed', {
                outcomeReason: reason, holdStartedAt: null, lastTranscriptGrowthAt: null, dispatchFinishedAt: nowIso
            }, hadTimeout ? 'warn' : 'error', `[Wake Receiver] rotation ${hadTimeout ? 'unknown' : 'FAILED'} ${sub} (${reason})`)
        }
    }

    if (isRotationExpired(record, now)) {
        return end('failed', {outcomeReason: ROTATION_EXPIRED, cleanExitAt: null, dispatchFinishedAt: nowIso}, 'error',
            `[Wake Receiver] rotation EXPIRED ${sub}: not opened by its hold's end, or ${ROTATION_MAX_AGE_MS} ms after its accept without a hold`)
    }
    if (holder !== baseline) {
        return end('failed', {outcomeReason: ROTATION_SUPERSEDED, cleanExitAt: null, dispatchFinishedAt: nowIso}, 'error',
            `[Wake Receiver] rotation SUPERSEDED ${sub}: another session holds ${record.envelope.agentIdentity} since the first attempt; failed without a keystroke`)
    }

    const seatHolder = baseline ?? null;

    if (screenLocked === true) {
        const holdUntil = record.envelope.payload?.holdUntil;
        return end('pending', {
            deferredAt: nowIso, deferReason: ROTATION_SCREEN_LOCKED, cleanExitAt: null, seatHolder,
            ...(sessionStartMissCount > 0 ? {sessionStartMissCount} : {})
        },
            record.deferReason !== ROTATION_SCREEN_LOCKED ? 'warn' : null,
            `[Wake Receiver] rotation WAITING ${sub}: the screen is locked; it types after the unlock${holdUntil ? `, never past ${holdUntil}` : `, inside ${ROTATION_MAX_AGE_MS} ms of its accept`}`,
            'defer')
    }

    return {action: 'dispatch', seatHolder, postTimeout, sessionStartMissCount}
}

/**
 * @summary Builds the state transition for a deferred GUI rotation outcome, enforcing activation-loss
 * and System Events bounds while tracking post-timeout and clean-exit retry counts.
 * @param {Object} options
 * @param {Object} options.record Dispatching receiver record.
 * @param {String} [options.outcomeReason] Defer cause.
 * @param {Number} options.now Clock epoch ms.
 * @param {Number} options.rotationRetryMs Standard rotation retry delay.
 * @param {Number} options.appRetryMs Slower retry delay for closed apps and timed-out attempts.
 * @returns {{state: 'pending'|'failed', retryMs: Number|null, patch: Object, logLevel: String, log: String}}
 */
export function evaluateRotationDeferredOutcome({record, outcomeReason, now, rotationRetryMs, appRetryMs}) {
    const deferCount                   = (record.deferCount || 0) + 1,
          frontLost                    = (record.frontLostCount || 0) + (outcomeReason === ROTATION_ACTIVATION_LOST ? 1 : 0),
          systemEventsUnavailableCount = (record.systemEventsUnavailableCount || 0) + (outcomeReason === SYSTEM_EVENTS_UNAVAILABLE ? 1 : 0),
          attemptTimeoutCount          = (record.attemptTimeoutCount || 0) + (outcomeReason === ROTATION_ATTEMPT_TIMED_OUT ? 1 : 0),
          sessionStartMissCount        = record.sessionStartMissCount || 0,
          nowIso                       = new Date(now).toISOString(),
          sub                          = record.subscriptionId;

    if (frontLost >= ROTATION_MAX_ACTIVATION_LOSSES) {
        return {
            state: 'failed', retryMs: null, logLevel: 'error',
            patch: {outcomeReason: ROTATION_FRONT_LOST, deferCount, frontLostCount: frontLost, dispatchFinishedAt: nowIso},
            log  : `[Wake Receiver] rotation FRONT-LOST ${sub}: the seat's window lost the front ${frontLost} times before its prompt was sent; no session started`
        }
    }
    if (systemEventsUnavailableCount >= ROTATION_MAX_SYSTEM_EVENTS_DEFERS) {
        return {
            state: 'failed', retryMs: null, logLevel: 'error',
            patch: {outcomeReason: SYSTEM_EVENTS_UNAVAILABLE, deferCount, frontLostCount: frontLost, systemEventsUnavailableCount, dispatchFinishedAt: nowIso},
            log  : `[Wake Receiver] rotation SYSTEM-EVENTS-UNAVAILABLE ${sub}: System Events failed before activation ${systemEventsUnavailableCount} times; failed without opening a session`
        }
    }

    const retryMs = (outcomeReason === ROTATION_APP_CLOSED || outcomeReason === ROTATION_ATTEMPT_TIMED_OUT) ? appRetryMs : rotationRetryMs;

    return {
        state: 'pending', retryMs, logLevel: outcomeReason === ROTATION_AWAITING_SESSION_START ? 'log' : 'warn',
        patch: {
            deferCount, deferredAt: nowIso, deferReason: outcomeReason || 'unknown',
            seatHolder: record.seatHolder ?? null, frontLostCount: frontLost, systemEventsUnavailableCount,
            ...(outcomeReason === ROTATION_AWAITING_SESSION_START ? {cleanExitAt: nowIso} : {cleanExitAt: null}),
            ...(attemptTimeoutCount > 0 ? {attemptTimeoutCount} : {}),
            ...(sessionStartMissCount > 0 ? {sessionStartMissCount} : {})
        },
        log  : outcomeReason === ROTATION_AWAITING_SESSION_START
            ? `[Wake Receiver] rotation AWAITING-SESSION ${sub}: script exited cleanly; waiting for new seat session before delivered`
            : `[Wake Receiver] rotation DEFERRED ${sub} (${outcomeReason}); asked again in ${retryMs} ms until it types or its deadline passes (defer #${deferCount}, front lost ${frontLost}/${ROTATION_MAX_ACTIVATION_LOSSES})`
    }
}

/**
 * @summary Whether a failed delivery script failed inside the pre-activation `System Events`
 * resolution block.
 * @param {String} [reason] The adapter's `outcomeReason`: the script's error text.
 * @returns {Boolean}
 */
export function isPreActivationSystemEventsFailure(reason) {
    return String(reason ?? '').toLowerCase().includes(SYSTEM_EVENTS_UNAVAILABLE_BEFORE_ACTIVATION.toLowerCase())
}

/**
 * @summary Whether a failed rotation script stopped before its prompt's Return, so no session started and
 * asking again starts at most one. Cmd+N only shows an empty composer: Claude creates a session with its first
 * prompt. Every front check precedes that Return except the two that restore a person's draft. The holder and
 * cutoff refusals, and a seat process that changed, stay final.
 * @param {String} [reason] The adapter's `outcomeReason`: the script's error text.
 * @returns {Boolean}
 */
export function isPreSessionFailure(reason) {
    return isPreActivationSystemEventsFailure(reason) ||
        /lost frontmost status (?!before user input restore)/.test(String(reason ?? ''))
}

/**
 * The reason every rotation carries: the seat ended its session by writing a sunset handover.
 * @type {String}
 */
export const SESSION_ROTATION_REASON = 'sunset_restart';

/**
 * The states of a receipt's `sessionRotation` record after which nothing more happens for it.
 * @type {String[]}
 */
export const TERMINAL_ROTATION_STATES = Object.freeze(['completed', 'incomplete', 'refused']);

/**
 * The receiver record states that end a rotation without typing its prompt: `failed` (a refusal, a script
 * error, or a front lost too often), `skipped` (the seat's address was not resolvable) and `unknown` (the
 * receiver stopped mid-dispatch, or a timed-out attempt ended without late confirmation, a new session id,
 * or remaining bounded re-ask).
 * @type {String[]}
 */
export const RECEIVER_ENDED_STATES = Object.freeze(['failed', 'skipped', 'unknown']);

/**
 * @summary What the receiver's record of a rotation tells the plane.
 *
 * - `none`: the plane read no record. Never accepted, or the records are not readable here; the window
 *   stays the bound.
 * - `waiting`: `pending`, which includes a deferral (`deferReason`, a locked screen or a closed app among
 *   them), or `dispatching`.
 * - `delivered`: the rotation succeeded at `at` — confirmed by a new seat session when the seat has a holder
 *   record, or by the clean dispatch exit when none exists. The fresh session's marker completes the receipt.
 * - `ended`: one of {@link RECEIVER_ENDED_STATES}; nothing more happens on the host. An expired rotation's
 *   reason names what it waited for.
 *
 * @param {Object|null} record A receiver record, `{state, outcomeReason?, deferReason?, dispatchFinishedAt?}`.
 * @returns {{answer: String, state?: String, reason?: String, at?: String|null}}
 */
export function readReceiverAnswer(record) {
    const state = record?.state;

    if (RECEIVER_ENDED_STATES.includes(state)) {
        const {outcomeReason: reason = null, deferReason} = record,
              waitedFor                                   = reason === ROTATION_EXPIRED && deferReason ? `, it waited for: ${deferReason}` : '';

        return {answer: 'ended', state, reason: reason && reason + waitedFor, at: record.dispatchFinishedAt ?? record.updatedAt ?? null}
    }
    if (state === 'delivered')                          return {answer: 'delivered', state, at: record.dispatchFinishedAt ?? null};
    if (state === 'pending' || state === 'dispatching') return {answer: 'waiting', state, reason: record.deferReason ?? null};

    return {answer: 'none'}
}

/**
 * The tag of the quiet self-DM a fresh session sends in reply to the handover it continues
 * (`context-recovery` step 1a). The marker names the successor, not a Memory Core session id: an MCP
 * reconnect mints a new id inside the old transcript.
 * @type {String}
 */
export const SUNSET_SUCCESSOR_TAG = 'sunset-successor';

/**
 * The `wakeAt` of a handover whose seat only a person wakes.
 * @type {String}
 */
export const WAKE_BY_OPERATOR = 'operator';

/**
 * The longest sleep a handover may ask for. A later time is a wrong year or a wrong unit and would darken the
 * seat unnoticed; a seat without a time to wake says {@link WAKE_BY_OPERATOR}.
 * @type {Number}
 */
export const MAX_SLEEP_MS = 31 * 24 * 60 * 60 * 1000;

/**
 * How long a due receipt waits for its writer's close while no turn of the seat is live. By then the turn that
 * wrote it is over and no close is coming, so a longer wait would only keep the seat dark.
 * @type {Number}
 */
export const WRITER_CLOSE_WAIT_MS = 30 * 60 * 1000;

/**
 * @summary The wake time a sunset handover stores, from what its author wrote.
 * @param {String} value An ISO date-time with its zone, epoch milliseconds, or {@link WAKE_BY_OPERATOR}.
 * @param {Number} now The plane's clock.
 * @returns {String} A UTC ISO time, or {@link WAKE_BY_OPERATOR}.
 */
export function parseWakeAt(value, now) {
    const text = String(value).trim(),
          at   = /^\d+$/.test(text) ? Number(text) : /T.*(Z|[+-]\d\d:?\d\d)$/i.test(text) ? Date.parse(text) : NaN;

    if (text === WAKE_BY_OPERATOR) return text;

    if (!(at > now && at <= now + MAX_SLEEP_MS)) {
        throw new Error(
            `Invalid wakeAt '${value}'. Give a time in the next ${MAX_SLEEP_MS / 86400000} days, as an ISO date-time with its zone ` +
            `(2026-12-12T06:00:00Z) or in epoch milliseconds, or '${WAKE_BY_OPERATOR}'. The plane's clock reads ${new Date(now).toISOString()}.`
        )
    }

    return new Date(at).toISOString()
}

/**
 * @summary When a receipt's rotation is due, the time its window counts from: its wake time, else its `sentAt`.
 * @param {Object} receipt `readSunsetReceipt`'s `receipt`.
 * @returns {Number} Epoch ms; `Infinity` for {@link WAKE_BY_OPERATOR}, so no window ever closes that receipt.
 */
export function receiptDueAt({sentAt, wakeAt}) {
    return wakeAt === WAKE_BY_OPERATOR ? Infinity : Date.parse(wakeAt ?? sentAt)
}

/**
 * @summary Effective due timestamp for a sunset receipt, accounting for voluntary seat sleep (`seatSleep`),
 * explicit deliberate manual wake (`manualWokenAt`), and automatic sleep hold release (`heldUntil`).
 * Only a deliberate manual wake may shorten an independent sunset handover deadline; automatic timed or
 * early voluntary-sleep settlement uses `Math.max(base, heldMs)` so independent later or `'operator'`
 * sunset holds are preserved while receipts held past their original window by voluntary sleep still rotate.
 * @param {Object} receipt `readSunsetReceipt`'s `receipt`.
 * @param {Object} [options]
 * @param {Object|null} [options.seatSleep] Active voluntary sleep record (`{asleep: true, wakeAt}`), if any.
 * @param {String|null} [options.manualWokenAt] ISO timestamp of an explicit `set_seat_sleep({action: 'wake'})`.
 * @param {String|null} [options.heldUntil] ISO timestamp when an automatic voluntary sleep hold ended.
 * @returns {Number} Epoch ms; `Infinity` while awaiting `'operator'`.
 */
export function effectiveDueAt(receipt, {seatSleep = null, manualWokenAt = null, heldUntil = null} = {}) {
    const base = receiptDueAt(receipt);

    if (seatSleep?.asleep) {
        const sleepDue = seatSleep.wakeAt === WAKE_BY_OPERATOR ? Infinity : Date.parse(seatSleep.wakeAt);

        return Math.max(base, sleepDue)
    }

    if (manualWokenAt && manualWokenAt >= receipt.sentAt) {
        const wokenMs = Date.parse(manualWokenAt);

        if (Number.isFinite(wokenMs)) {
            return wokenMs
        }
    }

    if (heldUntil && heldUntil >= receipt.sentAt) {
        const heldMs = Date.parse(heldUntil);

        if (Number.isFinite(heldMs)) {
            return Math.max(base, heldMs)
        }
    }

    return base
}

/**
 * @summary Whether a seat sleeps on purpose: its receipt is open, nothing was requested for it, and its wake
 * time lies ahead.
 * @param {Object|null} read `readSunsetReceipt`'s answer.
 * @param {Number} now
 * @param {Object} [options]
 * @param {Object|null} [options.seatSleep] Active voluntary sleep record, if any.
 * @param {String|null} [options.manualWokenAt] ISO timestamp of an explicit manual wake.
 * @param {String|null} [options.heldUntil] ISO timestamp when an automatic voluntary sleep hold ended.
 * @returns {Boolean}
 */
export function isAsleep(read, now, options = {}) {
    return isReceiptOpen(read) && !read.receipt.sessionRotation && now < effectiveDueAt(read.receipt, options)
}

/**
 * @summary The first prompt the receiver types into the fresh session. It names the successor marker,
 * so the rotation completes even where the session's `context-recovery` does not send one yet, and says why
 * the session starts now when its handover named a wake time.
 * @param {Object} options
 * @param {String} options.agentIdentity The seat, `@<identity>`.
 * @param {String} options.receiptMessageId The sunset handover the session continues from.
 * @param {Object} options.operatorPresence `{mode, until}` from the plane's operator record.
 * @param {Object|null} [options.promise] The seat's next row of the dated register, `{id, item, due, kind}`. It is named
 *   as an act before the handover's other steps, because the handover puts what its writer avoids last. A row of
 *   kind `p0` may lack `due`.
 * @param {Object|null} [options.mountain] The row of the seat's mountain, `{id, item}`. An open P0 silences it.
 * @param {String|null} [options.wakeAt] The handover's wake time.
 * @param {String} [options.wokenBy] The id of the message that woke the seat before it.
 * @returns {String}
 */
export function buildRotationPrompt({agentIdentity, receiptMessageId, operatorPresence, mountain, promise, wakeAt, wokenBy}) {
    const until = operatorPresence.mode === 'away' && operatorPresence.until ? ` until ${operatorPresence.until}` : '',
          when  = wakeAt ? `${wokenBy ? 'before' : 'at'} the wake time (${wakeAt}) of` : 'after',
          first = wokenBy ? `the unread high-priority ${wokenBy} woke you, so read the handover first, then that message` : 'read it first',
          // the prompt is typed into a window, where a line break would send it half written
          line  = row => String(row.item).replace(/\s+/g, ' ').trim(),
          isP0  = promise?.kind === 'p0',
          stays = mountain && !isP0 ? ` Your mountain stays ${line(mountain)} (row ${mountain.id}). A new session doesn't change that: its next step comes before anything the handover puts first.` : '',
          act   = !promise ? '' : isP0
              ? ` Before the handover's other steps stands an open P0: ${line(promise)} (row ${promise.id}). Nothing else comes before it, and only the operator closes it.`
              : ` Before the handover's other steps, move your next dated promise: ${line(promise)} (row ${promise.id}, due ${promise.due}). It leaves with its receipt.`;

    return `/context-recovery Fresh session for ${agentIdentity}, opened by the plane ${when} your sunset handover ${receiptMessageId}: ${first}, then send the quiet [sunset successor] self-DM tagged ${SUNSET_SUCCESSOR_TAG} with inReplyTo ${receiptMessageId}.${stays}${act} The operator is ${operatorPresence.mode}${until}.`
}

/**
 * @summary The signed rotation envelope for one receipt, addressed to the seat's `SESSION_ROTATE` route.
 * Its event id is the receipt's, so a re-emission is the receiver's duplicate, never a second session.
 * @param {Object} options
 * @param {Object} options.subscription The route: `{id, properties: {agentIdentity}}`.
 * @param {String} options.receiptMessageId
 * @param {String|null} options.oldSessionId
 * @param {String} options.prompt
 * @param {String} options.emittedAt
 * @param {String} [options.holdUntil] When the plane stops holding the seat's wakes for this receipt: the
 * receiver never types the rotation later ({@link rotationDeadline}).
 * @returns {Object}
 */
export function buildRotationEnvelope({subscription, receiptMessageId, oldSessionId, prompt, emittedAt, holdUntil}) {
    return {
        schemaVersion : '1.0',
        eventType     : SESSION_ROTATE_EVENT_TYPE,
        eventId       : rotationEventId(receiptMessageId),
        agentIdentity : subscription.properties.agentIdentity,
        subscriptionId: subscription.id,
        payload       : {receiptMessageId, oldSessionId, reason: SESSION_ROTATION_REASON, prompt, ...(holdUntil ? {holdUntil} : {})},
        emittedAt
    }
}

/**
 * @summary Whether a receipt still waits for its fresh session: not settled, and no prompt or successor
 * marker has answered it. A prompt after the receipt is a person at the old session or the fresh
 * session's first prompt; either way the old session is no longer the one to wait on.
 * @param {Object|null} read `readSunsetReceipt`'s answer.
 * @returns {Boolean}
 */
export function isReceiptOpen(read) {
    return !!read &&
        !TERMINAL_ROTATION_STATES.includes(read.receipt.sessionRotation?.state) &&
        !read.promptedTurnAt &&
        !read.successor
}

/**
 * @summary Whether the plane holds a seat's wakes: an open receipt, a route that can rotate the seat,
 * and the receipt inside its window, which a wake time moves ({@link receiptDueAt}).
 *
 * Every wake delivered after a receipt starts a full-context turn in a session that has ended, and
 * that turn can only refuse. Held, the wakes stay unread and reach the fresh session, which inherits
 * the seat's watermark. A rotation the receiver's record shows ended closes its receipt on the lane's
 * next run; otherwise the window bounds the hold, so a rotation that never completes releases the wakes
 * to the old session rather than leaving the seat unreachable.
 *
 * @param {Object} options
 * @param {Object|null} options.read `readSunsetReceipt`'s answer.
 * @param {Boolean} options.hasRotationRoute
 * @param {Number} options.now
 * @param {Number} options.windowMs
 * @returns {Boolean}
 */
export function holdsWakes({read, hasRotationRoute, now, windowMs, seatSleep = null, manualWokenAt = null, heldUntil = null}) {
    return hasRotationRoute && isReceiptOpen(read) && now - effectiveDueAt(read.receipt, {seatSleep, manualWokenAt, heldUntil}) < windowMs
}

/**
 * @summary Decides what the rotation lane does with one seat's receipt on this run.
 *
 * - `request`: send the rotation (a first send, or a re-send of one the receiver never accepted:
 *   the event id makes it the same record). A re-send passes the prompt and live-turn guards again,
 *   since a person may resume the old session after a first send failed.
 * - `complete`: a successor marker replies to the receipt since the request. A Memory Core session id
 *   that changes inside the old transcript is no successor.
 * - `refuse`: the receipt never gets a rotation, with the reason recorded on it.
 * - `incomplete`: the receiver's record ended the rotation (`receiver-<state>`), the receiver typed it and no
 *   successor marker came within `deliveredWithoutSuccessorMs` (`no-successor-after-delivery`), no close came
 *   within {@link WRITER_CLOSE_WAIT_MS} of the due time and no turn is live (`writer-close-missing`), or the window
 *   passed without a fresh session.
 * - `wait`: nothing to do yet: the seat sleeps until its wake time (`asleep`), the turn that wrote the receipt
 *   is still live, the receiver has the request, or (`writer-close-pending`) a receipt after a predecessor's
 *   successor marker shows no close by the seat's newest saver. Nothing then tells the successor's own sunset
 *   from the predecessor's late writer, so the receipt stays pending until a close attributes it or that wait
 *   ends; no marker age decides it. A stamped turn that saved before its handover is closed a few minutes after
 *   it (`releaseByWriterStamp`). The minimum interval delays any receipt until `lastRequestedAt + minIntervalMs`,
 *   with or without a wake time; a prompt or a successor meanwhile still refuses.
 * - `none`: no receipt, or one already settled.
 *
 * The receipt count never holds a rotation: the read always carries counts or `'missing'`, and both
 * rotate. The context size is never an input: the seat chose to end.
 *
 * @param {Object} options
 * @param {Object|null} options.read `readSunsetReceipt`'s answer.
 * @param {Number} options.now
 * @param {Number} options.windowMs How long a receipt may stay open once it is due ({@link receiptDueAt}).
 * @param {Number} options.minIntervalMs Minimum time between two rotation requests of one seat.
 * @param {Number} options.deliveredWithoutSuccessorMs How long a typed rotation may wait for its successor
 *   marker, counted from the receiver's dispatch.
 * @param {Object} [options.receiverAnswer] {@link readReceiverAnswer} for the receipt's record; absent when
 *   the plane reads no records.
 * @param {Object|null} [options.earlyWaker] The message that wakes a sleeping seat before its time.
 * @param {Object|null} [options.seatSleep] Active voluntary sleep record holding rotation until `wakeAt`.
 * @param {String|null} [options.manualWokenAt] ISO timestamp of an explicit manual wake.
 * @param {String|null} [options.heldUntil] ISO timestamp when an automatic voluntary sleep hold ended.
 * @returns {{action: String, reason?: String}}
 */
export function decideRotation({read, now, windowMs, minIntervalMs, deliveredWithoutSuccessorMs, receiverAnswer, earlyWaker, seatSleep = null, manualWokenAt = null, heldUntil = null}) {
    const rotation = read?.receipt.sessionRotation;

    if (!read || TERMINAL_ROTATION_STATES.includes(rotation?.state)) return {action: 'none'};

    const dueAt      = effectiveDueAt(read.receipt, {seatSleep, manualWokenAt, heldUntil}),
          pastWindow = now - dueAt >= windowMs;

    if (rotation) {
        if (read.successor)       return {action: 'complete'};
        // a record that ended on the host closes the receipt now, not at the window's end
        if (rotation.deliveredAt && receiverAnswer?.answer === 'ended') return {action: 'incomplete', reason: `receiver-${receiverAnswer.state}`};
        // a typed prompt no session answers closes at the bound; a record without its dispatch time keeps the window
        if (rotation.deliveredAt && receiverAnswer?.answer === 'delivered' && now - Date.parse(receiverAnswer.at) >= deliveredWithoutSuccessorMs) {
            return {action: 'incomplete', reason: 'no-successor-after-delivery'}
        }
        if (pastWindow)           return {action: 'incomplete', reason: rotation.deliveredAt ? 'no-fresh-session' : 'undelivered'};
        if (rotation.deliveredAt) return {action: 'wait', reason: 'receiver-has-request'};
        // a re-send answers to the guards a first send answers to
        if (read.promptedTurnAt)  return {action: 'refuse', reason: 'prompted-after-receipt'};
        if (read.liveTurnUntil)   return {action: 'wait', reason: 'live-turn'};

        return {action: 'request'}
    }

    if (read.promptedTurnAt)            return {action: 'refuse', reason: 'prompted-after-receipt'};
    if (read.successor)                 return {action: 'refuse', reason: 'successor-present'};
    if (pastWindow)                     return {action: 'incomplete', reason: 'receipt-not-consumed'};
    if (isAsleep(read, now, {seatSleep, manualWokenAt, heldUntil}) && !earlyWaker) return {action: 'wait', reason: 'asleep'};
    if (read.lastRequestedAt && now - Date.parse(read.lastRequestedAt) < minIntervalMs) {
        return {action: 'wait', reason: 'minimum-interval'}
    }
    if (read.liveTurnUntil) return {action: 'wait', reason: 'live-turn'};
    if (read.predecessor && !read.writerClosedAt) {
        return now - dueAt < WRITER_CLOSE_WAIT_MS
            ? {action: 'wait', reason: 'writer-close-pending'}
            : {action: 'incomplete', reason: 'writer-close-missing'}
    }

    return {action: 'request'}
}
