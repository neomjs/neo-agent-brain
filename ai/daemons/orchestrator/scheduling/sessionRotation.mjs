import {
    compareAndWriteSeatSleep,
    findEmittedHeartbeatPulseLogId,
    readDueTimedSeatSleeps,
    readSeatSleepStatus
} from '../../wake/seatSleep.mjs';
import {
    countDirectMessagesBetween,
    getActiveSessionRotateRoutes,
    isOperatorSunsetHandoverAsleep,
    readEarlyWaker,
    readSunsetReceipt,
    writeSessionRotation
} from '../../wake/sunsetReceipt.mjs';
import {retireSessionFromSettledSunsetReceipt} from '../../../services/memory-core/helpers/sessionBindingStore.mjs';
import {
    WRITER_CLOSE_WAIT_MS,
    buildRotationEnvelope,
    buildRotationPrompt,
    decideRotation,
    effectiveDueAt,
    isAsleep,
    isReceiptOpen,
    readReceiverAnswer,
    rotationEventId
} from '../../wake/sessionRotation.mjs';

/**
 * @module ai/daemons/orchestrator/scheduling/sessionRotation
 * @summary Container-plane lane that turns a seat's sunset handover into a fresh session: it reads
 * each rotatable seat's receipt, sends one signed `session/rotate` envelope per receipt to the seat's
 * `SESSION_ROTATE` route, and records every step on the handover node.
 *
 * Contract:
 * - **Authority class:** `container-plane`, because the receipt, the turn presence and the session
 *   memories are all in the graph. The host's wake receiver opens the session; this lane only asks.
 * - **One request per receipt:** the event id is `session-rotate:<receipt id>`, written to the receipt
 *   before the send. A send the receiver never accepted is sent again under the same id, so a retry is
 *   the receiver's duplicate rather than a second session.
 * - **Guards** ({@link decideRotation}): a prompt or a successor marker after the receipt refuses it, and
 *   so does a second request of one seat inside the minimum interval. The refusal and its reason are
 *   recorded.
 * - **Records:** `requested`, `completed` (the successor marker, the old session id, the new one the
 *   marker was sent from, and the messages the wake hold kept; a marker sent before the server stamped
 *   its session leaves `newSessionId` `null`),
 *   `refused`, `incomplete` (the window passed). Each one is a log line, and the record stays on the
 *   handover node's `sessionRotation`.
 * - **A wake time delays the request:** a handover's `wakeAt` is when its rotation is due, and the window counts
 *   from there. An unread high-priority direct message wakes the seat earlier (`wokenBy` on the record), unless
 *   the handover says `wakeEarly: false`.
 * - **The hold reaches the receiver:** the envelope carries `holdUntil`, the receipt's due time plus the
 *   window, so a receiver waiting for its opening (a closed app, a locked screen, a person at the keyboard)
 *   never types after the plane stopped holding the seat's wakes.
 * - **A failed rotation closes early:** the orchestrator reads the receiver's record of a delivered request
 *   through the read-only bind of the receiver's records (`readRotationRecord`). A record that ended on the
 *   host (`failed`, `skipped`, `unknown`) closes the receipt as `incomplete` (`receiver-<state>`) on this
 *   run, which ends the wake hold; without the bind, or with no record, the window stays the bound.
 * - **A typed rotation nobody answers closes at its bound:** a `delivered` record proves the keystrokes ran,
 *   not that a session started. With no successor marker `deliveredWithoutSuccessorMs` after the record's
 *   `dispatchFinishedAt`, the receipt closes as `incomplete` (`no-successor-after-delivery`), which ends the
 *   hold; a record without that time keeps the window.
 * - **A close that never comes ends the wait:** a repeat receipt needs its writer's save. With no turn of the seat
 *   live and no such save {@link WRITER_CLOSE_WAIT_MS} after it was due, the receipt closes as `incomplete`
 *   (`writer-close-missing`), which ends the hold.
 * - **`incomplete` is told:** an ERROR line alone reaches nobody, so one `defect-note:` per receipt reports
 *   what the plane knows (the receiver's end state and reason, or that no save or successor marker arrived, and
 *   what a record that was still open waited for last) and
 *   asks for the seat's window to be checked before anyone starts a session by hand: a session may have
 *   started without sending its marker, or the released wakes may have resumed the old one. Its hand-start
 *   prompt says the session was started by hand, never that the plane opened it.
 */

/**
 * @summary Composes the defect note for a receipt the plane recorded `incomplete`.
 * @param {Object} options
 * @param {String} options.identity The seat.
 * @param {Object} options.receipt The handover: `{id, sentAt, wakeAt}`.
 * @param {Object} [options.rotation] Its `sessionRotation` record, absent when nothing was requested.
 * @param {String} options.reason The verdict's reason.
 * @param {String|null} [options.waitedFor] What the receiver's record last waited for, when it was still open as the window closed.
 * @param {Number} options.windowMs
 * @returns {{subject: String, body: String, taggedConcepts: String[]}}
 */
export function composeIncompleteRotationNote({identity, receipt, rotation, reason, waitedFor = null, windowMs}) {
    const due                       = receipt.wakeAt ? `the wake time ${receipt.wakeAt} of its` : 'its',
          [missing, boundMs, cause] = reason === 'writer-close-missing'
              ? ['save of its writer', WRITER_CLOSE_WAIT_MS, 'no save closed the turn that wrote the handover and no turn of the seat is live, so it never asked for a fresh session.']
              : ['successor marker',   windowMs,             'no successor marker answered the handover in time.'];

    return {
        subject: `defect-note: session rotation broke ${identity}: no ${missing} within ${Math.round(boundMs / 60000)} min of ${due} sunset handover ${receipt.id}`,
        body   : [
            `The plane recorded the rotation incomplete (${reason}): ${cause}`,
            'The plane cannot see whether a session opened without sending a successor marker.',
            ...(waitedFor ? [`The receiver had not closed its record yet. When the plane read it, it was waiting for: ${waitedFor}.`] : []),
            `- handover: ${receipt.id}, sent ${receipt.sentAt}`,
            `- rotation: requested ${rotation?.requestedAt ?? 'never'}, delivered ${rotation?.deliveredAt ?? 'never'}`,
            '',
            'Check the seat\'s window first. A session working there needs no second one: a fresh one, or the old one a released wake resumed, which writes `[sunset rescinded]`.',
            'If there is none, start one by hand, with a first prompt that says so, e.g.:',
            `/context-recovery Fresh session for ${identity}, started by hand after your sunset handover ${receipt.id}: the plane saw no successor marker for it. Read the handover first.`
        ].join('\n'),
        taggedConcepts: ['defect-note', 'session-rotation']
    }
}

/**
 * @summary Composes the defect note for a receipt the receiver's record ended.
 * @param {Object} options
 * @param {String} options.identity The seat.
 * @param {Object} options.receipt The handover: `{id, sentAt}`.
 * @param {Object} options.rotation Its `sessionRotation` record.
 * @param {Object} options.answer {@link readReceiverAnswer}'s `ended` answer.
 * @returns {{subject: String, body: String, taggedConcepts: String[]}}
 */
export function composeReceiverEndedRotationNote({identity, receipt, rotation, answer}) {
    return {
        subject: `defect-note: session rotation broke ${identity}: the receiver recorded it ${answer.state} for its sunset handover ${receipt.id}`,
        body   : [
            `The receiver recorded the rotation ${answer.state}${answer.at ? ` at ${answer.at}` : ''}${answer.reason ? `: ${answer.reason}` : ''}.`,
            'The plane closed the receipt, so the seat\'s wakes reach its old session again.',
            `- handover: ${receipt.id}, sent ${receipt.sentAt}`,
            `- rotation: requested ${rotation.requestedAt ?? 'never'}, delivered ${rotation.deliveredAt}`,
            '',
            'Check the seat\'s window first. A session working there needs no second one.',
            'If there is none, start one by hand, with a first prompt that says so, e.g.:',
            `/context-recovery Fresh session for ${identity}, started by hand after your sunset handover ${receipt.id}: the host's rotation ${answer.state}. Read the handover first.`
        ].join('\n'),
        taggedConcepts: ['defect-note', 'session-rotation']
    }
}

/**
 * @summary Composes the defect note for a receipt whose typed rotation no session answered.
 * @param {Object} options
 * @param {String} options.identity The seat.
 * @param {Object} options.receipt The handover: `{id, sentAt}`.
 * @param {Object} options.rotation Its `sessionRotation` record.
 * @param {Object} options.answer {@link readReceiverAnswer}'s `delivered` answer.
 * @param {Number} options.deliveredWithoutSuccessorMs
 * @returns {{subject: String, body: String, taggedConcepts: String[]}}
 */
export function composeUnansweredRotationNote({identity, receipt, rotation, answer, deliveredWithoutSuccessorMs}) {
    const minutes = Math.round(deliveredWithoutSuccessorMs / 60000);

    return {
        subject: `defect-note: session rotation broke ${identity}: the receiver typed it, and no session answered its sunset handover ${receipt.id} within ${minutes} min`,
        body   : [
            `The receiver recorded the rotation delivered at ${answer.at}: its keystrokes ran, which does not prove a session started. No successor marker followed within ${minutes} min, so the plane closed the receipt, and the seat's wakes reach its old session again.`,
            `- handover: ${receipt.id}, sent ${receipt.sentAt}`,
            `- rotation: requested ${rotation.requestedAt ?? 'never'}, delivered ${rotation.deliveredAt}, typed ${answer.at}`,
            '',
            'Check the seat\'s window first. A session working there needs no second one: the typed one, or the old one a released wake resumed, which writes `[sunset rescinded]`.',
            'If there is none, start one by hand, with a first prompt that says so, e.g.:',
            `/context-recovery Fresh session for ${identity}, started by hand after your sunset handover ${receipt.id}: the host typed the rotation and no session answered it. Read the handover first.`
        ].join('\n'),
        taggedConcepts: ['defect-note', 'session-rotation']
    }
}

/**
 * @summary Reads the receiver's answer for a request it accepted that nothing has settled yet.
 * @param {Object} options
 * @param {Function} [options.readRotationRecord]
 * @param {Object|null} options.read `readSunsetReceipt`'s answer.
 * @param {Object} options.route The seat's `SESSION_ROTATE` route.
 * @param {String} options.identity
 * @param {Function} options.writeLog
 * @returns {Promise<Object|undefined>} {@link readReceiverAnswer}'s answer; `undefined` when there is nothing to ask.
 */
async function askReceiver({readRotationRecord, read, route, identity, writeLog}) {
    const rotation = read?.receipt.sessionRotation;

    if (!readRotationRecord || rotation?.state !== 'requested' || !rotation.deliveredAt || read.successor) return;

    try {
        return readReceiverAnswer(await readRotationRecord({subscriptionId: rotation.subscriptionId ?? route.id, eventId: rotation.eventId}))
    } catch (error) {
        writeLog('WARN', `[Orchestrator] session-rotation: the receiver's record for ${identity} is unreadable (${error.message}), receipt ${read.receipt.id}`);
        return readReceiverAnswer(null)
    }
}

/**
 * @summary Settles due or early-woken voluntary `SEAT_SLEEP` records across all harnesses and wakes
 * non-sunsetted seats over their normal wake route without triggering session rotation.
 *
 * Every settlement write is guarded by {@link compareAndWriteSeatSleep} against the active sleep
 * generation so a concurrent replacement or cancellation during another seat's emit never receives
 * a stale write or signal. Timed non-sunset wakes persist their pending pulse obligation before
 * emitting and only consume the timer once emission succeeds (`status === 'emitted'` or already
 * present in `GraphLog`), leaving skipped or failed deliveries retryable on the next pass.
 *
 * @param {Object} options
 * @param {Object} options.db Open `better-sqlite3` handle on the graph store.
 * @param {Function} options.emitWakePulse `({targetIdentity, pulseId}) => Promise<Object>` normal wake emitter.
 * @param {Number} options.windowMs Rotation lookback window used to detect whether the seat also sunsetted.
 * @param {Function} [options.writeLog] `(level, message)`.
 * @param {Number} [options.now=Date.now()]
 * @returns {Promise<{woken: Number, settledEarly: Number, handedToRotation: Number, deferred: Number}>}
 */
export async function runSeatSleepWakes({db, emitWakePulse, windowMs, writeLog = () => {}, now = Date.now()}) {
    const nowIso         = new Date(now).toISOString(),
          rotationRoutes = new Set(getActiveSessionRotateRoutes(db).map(route => route.properties.agentIdentity)),
          outcome        = {woken: 0, settledEarly: 0, handedToRotation: 0, deferred: 0};

    for (const item of readDueTimedSeatSleeps(db, now)) {
        const {kind, id, identity, record, earlyWaker} = item;

        if (kind === 'early_waker') {
            const settled = compareAndWriteSeatSleep(db, id, record, {
                ...record,
                state             : 'awake',
                sleepId           : null,
                since             : null,
                lastSleepSince    : record.since ?? null,
                wakeAt            : null,
                wakeEarly         : null,
                reason            : null,
                wokenAt           : nowIso,
                manualWokenAt     : record.manualWokenAt ?? null,
                heldUntil         : earlyWaker.sentAt ?? nowIso,
                wakeReason        : 'early_waker',
                wokenBy           : earlyWaker.id,
                preSleepMessageIds: [],
                wakeDelivery      : null,
                updatedAt         : nowIso
            });

            if (settled) {
                writeLog('INFO', `[Orchestrator] seat-sleep: settled early wake for ${identity} via ${earlyWaker.id}`);
                outcome.settledEarly++
            }
            continue
        }

        const sinceIso = record.since && Date.parse(record.since) < now - windowMs
                  ? record.since
                  : new Date(now - windowMs).toISOString(),
              hasOpenSunset = (rotationRoutes.has(identity)
                  && isReceiptOpen(readSunsetReceipt(db, identity, {sinceIso, nowIso})))
                  || isOperatorSunsetHandoverAsleep(db, identity, {
                      now,
                      windowMs,
                      manualWokenAt: record.manualWokenAt ?? null,
                      heldUntil    : record.wakeAt
                  });

        if (hasOpenSunset) {
            const handed = compareAndWriteSeatSleep(db, id, record, {
                ...record,
                state             : 'awake',
                sleepId           : null,
                since             : null,
                lastSleepSince    : record.since ?? null,
                wakeAt            : null,
                wakeEarly         : null,
                reason            : null,
                wokenAt           : nowIso,
                manualWokenAt     : record.manualWokenAt ?? null,
                heldUntil         : record.wakeAt,
                wakeReason        : 'sunset_rotation',
                wokenBy           : null,
                preSleepMessageIds: [],
                wakeDelivery      : null,
                updatedAt         : nowIso
            });

            if (handed) {
                writeLog('INFO', `[Orchestrator] seat-sleep: sleep until ${record.wakeAt} elapsed for sunsetted ${identity}; handing off to session-rotation`);
                outcome.handedToRotation++
            }
            continue
        }

        const pulseId = record.wakeDelivery?.pulseId
            ?? (record.sleepId ? `seat-sleep-${record.sleepId}` : `seat-sleep-${Date.parse(record.wakeAt) || now}`);

        // Crash-recovery idempotency: if a prior pass wrote the GraphLog pulse before crashing
        // prior to finalizing SEAT_SLEEP, finalize now without emitting a duplicate pulse.
        const existingLogId = findEmittedHeartbeatPulseLogId(db, identity, pulseId);

        if (existingLogId !== null) {
            const finalized = compareAndWriteSeatSleep(db, id, record, {
                ...record,
                state             : 'awake',
                sleepId           : null,
                since             : null,
                lastSleepSince    : record.since ?? null,
                wakeAt            : null,
                wakeEarly         : null,
                reason            : null,
                wokenAt           : nowIso,
                manualWokenAt     : record.manualWokenAt ?? null,
                heldUntil         : record.wakeAt,
                wakeReason        : 'scheduled',
                wokenBy           : null,
                preSleepMessageIds: [],
                wakeDelivery      : {
                    ...(record.wakeDelivery || {}),
                    state    : 'emitted',
                    pulseId,
                    logId    : existingLogId,
                    emittedAt: nowIso
                },
                updatedAt         : nowIso
            });

            if (finalized) {
                writeLog('INFO', `[Orchestrator] seat-sleep: finalized previously emitted wake pulse for ${identity} (GraphLog ${existingLogId})`);
                outcome.woken++
            }
            continue
        }

        const pendingProperties = {
            ...record,
            wakeDelivery: {
                state         : 'pending',
                pulseId,
                firstAttemptAt: record.wakeDelivery?.firstAttemptAt ?? nowIso,
                lastAttemptAt : nowIso,
                attempts      : (record.wakeDelivery?.attempts ?? 0) + 1
            }
        };

        // Persist the handoff / retry obligation guarded by the current sleep generation BEFORE
        // emitting so a replaced or cancelled sleep receives neither a stale write nor a signal.
        if (!compareAndWriteSeatSleep(db, id, record, pendingProperties)) {
            continue
        }

        let result    = null,
            emitError = null;

        try {
            result = await emitWakePulse?.({targetIdentity: identity, pulseId})
        } catch (error) {
            emitError = error
        }

        if (result?.status !== 'emitted') {
            compareAndWriteSeatSleep(db, id, pendingProperties, {
                ...pendingProperties,
                wakeDelivery: {
                    ...pendingProperties.wakeDelivery,
                    state     : 'retry',
                    lastStatus: emitError ? 'error' : (result?.status ?? 'unconfirmed'),
                    lastError : emitError?.message ?? result?.reason ?? null
                }
            });
            writeLog('WARN', `[Orchestrator] seat-sleep: wake pulse for ${identity} did not emit (${emitError?.message ?? result?.reason ?? result?.status ?? 'unconfirmed'}); keeping retry obligation`);
            outcome.deferred++;
            continue
        }

        const settled = compareAndWriteSeatSleep(db, id, pendingProperties, {
            ...pendingProperties,
            state             : 'awake',
            sleepId           : null,
            since             : null,
            lastSleepSince    : record.since ?? null,
            wakeAt            : null,
            wakeEarly         : null,
            reason            : null,
            wokenAt           : nowIso,
            manualWokenAt     : record.manualWokenAt ?? null,
            heldUntil         : record.wakeAt,
            wakeReason        : 'scheduled',
            wokenBy           : null,
            preSleepMessageIds: [],
            wakeDelivery      : {
                ...pendingProperties.wakeDelivery,
                state    : 'emitted',
                logId    : result.logId ?? null,
                emittedAt: nowIso
            },
            updatedAt         : nowIso
        });

        if (settled) {
            writeLog('INFO', `[Orchestrator] seat-sleep: woke ${identity} at scheduled wakeAt ${record.wakeAt} (emitted)`);
            outcome.woken++
        }
    }

    return outcome
}

/**
 * @summary Runs one pass over every seat with an active rotation route.
 * @param {Object} options
 * @param {Object} options.db Open `better-sqlite3` handle on the graph store.
 * @param {Function} options.deliver `(subscription, envelope) => Promise<'delivered'|'skipped'|'failed'>`.
 * @param {Object} options.operatorPresence `{mode, until}` for the fresh session's prompt.
 * @param {Number} options.windowMs How long a receipt may wait for its fresh session.
 * @param {Number} options.minIntervalMs Minimum time between two requests of one seat.
 * @param {Number} options.deliveredWithoutSuccessorMs How long a typed rotation may wait for its successor
 *   marker, counted from the receiver's dispatch.
 * @param {Function} options.writeLog `(level, message)`.
 * @param {Function} [options.publishDefectNote] `(note) => Promise`, the mailbox publisher an `incomplete`
 *   record's note goes through.
 * @param {Function} [options.readNextPromise] `identity => Object|null`, the seat's next row of the dated register
 *   for the prompt. Its text is private, so no log line carries it.
 * @param {Function} [options.readRotationRecord] `({subscriptionId, eventId}) => Promise<Object|null>`, the
 *   receiver's record of a delivered request; absent where the receiver's records are not bound.
 * @param {Map<String, String>} [options.waitsLogged] The wait reason last logged per receipt id. A caller
 *   that keeps it across passes logs each receipt's wait once per reason; a receipt that stops waiting
 *   leaves it.
 * @param {Function} [options.emitWakePulse] When supplied, settles due/early-woken voluntary seat sleeps before rotating.
 * @param {Number} [options.now=Date.now()]
 * @returns {Promise<{requested: Number, completed: Number, refused: Number, incomplete: Number, waiting: Number}>}
 */
export async function runSessionRotation({db, deliver, emitWakePulse, operatorPresence, windowMs, minIntervalMs, deliveredWithoutSuccessorMs, writeLog, publishDefectNote, readNextPromise, readRotationRecord, waitsLogged = new Map(), now = Date.now()}) {
    if (typeof emitWakePulse === 'function') {
        await runSeatSleepWakes({db, emitWakePulse, windowMs, writeLog, now})
    }

    const nowIso     = new Date(now).toISOString(),
          lookbackMs = 2 * windowMs + minIntervalMs,
          sinceIso   = new Date(now - lookbackMs).toISOString(),
          outcome    = {requested: 0, completed: 0, refused: 0, incomplete: 0, waiting: 0},
          routes     = new Map(getActiveSessionRotateRoutes(db).map(route => [route.properties.agentIdentity, route])),
          waiting    = new Set();

    for (const [identity, route] of routes) {
        const sleepStatus    = readSeatSleepStatus(db, identity, now),
              seatSleep      = sleepStatus.asleep ? sleepStatus : null,
              manualWokenAt  = sleepStatus.manualWokenAt ?? null,
              heldUntil      = sleepStatus.heldUntil ?? null,
              sleepSince     = sleepStatus.since ?? sleepStatus.lastSleepSince,
              seatSince      = sleepSince && sleepSince < sinceIso ? sleepSince : sinceIso,
              asked          = readSunsetReceipt(db, identity, {sinceIso: seatSince, nowIso}),
              answer         = await askReceiver({readRotationRecord, read: asked, route, identity, writeLog}),
              // the record read awaited, so a successor marker or another pass may have answered the receipt meanwhile
              read           = ['ended', 'delivered'].includes(answer?.answer) ? readSunsetReceipt(db, identity, {sinceIso: seatSince, nowIso}) : asked,
              receipt        = read?.receipt,
              rotation       = receipt?.sessionRotation,
              // an answer counts only for the request it was read for
              receiverAnswer = receipt?.id === asked?.receipt.id && rotation?.eventId === asked?.receipt.sessionRotation?.eventId ? answer : undefined,
              earlyWaker     = seatSleep
                  ? null
                  : (isAsleep(read, now, {seatSleep, manualWokenAt, heldUntil}) && receipt.wakeEarly
                      ? readEarlyWaker(db, identity, {sinceIso: new Date(Date.parse(receipt.sentAt) - lookbackMs).toISOString()})
                      : null),
              verdict        = decideRotation({read, now, windowMs, minIntervalMs, deliveredWithoutSuccessorMs, receiverAnswer, earlyWaker, seatSleep, manualWokenAt, heldUntil});

        if (verdict.action === 'none') continue;

        if (verdict.action === 'wait') {
            waiting.add(receipt.id);

            if (waitsLogged.get(receipt.id) !== verdict.reason) {
                waitsLogged.set(receipt.id, verdict.reason);
                writeLog('INFO', `[Orchestrator] session-rotation: waiting for ${identity} (${verdict.reason}), receipt ${receipt.id}`);
            }
            outcome.waiting++;
            continue
        }

        if (verdict.action === 'refuse') {
            // a refused re-send keeps its event id and its failed attempt on the record
            writeSessionRotation(db, receipt.id, {
                ...rotation,
                state       : 'refused',
                reason      : verdict.reason,
                refusedAt   : nowIso,
                oldSessionId: read.oldSessionId
            });
            writeLog('INFO', `[Orchestrator] session-rotation: refused for ${identity} (${verdict.reason}), receipt ${receipt.id}`);
            outcome.refused++;
            continue
        }

        if (verdict.action === 'incomplete') {
            const ended      = receiverAnswer?.answer === 'ended',
                  unanswered = verdict.reason === 'no-successor-after-delivery',
                  // plane and host close at the same deadline: whoever looks first finds the host's record open, with its last wait
                  waitedFor  = receiverAnswer?.answer === 'waiting' ? receiverAnswer.reason : null;

            writeSessionRotation(db, receipt.id, {
                ...rotation,
                state       : 'incomplete',
                reason      : verdict.reason,
                incompleteAt: nowIso,
                ...(ended      ? {receiverState: receiverAnswer.state, receiverReason: receiverAnswer.reason, receiverEndedAt: receiverAnswer.at} : {}),
                ...(unanswered ? {receiverDeliveredAt: receiverAnswer.at} : {}),
                ...(waitedFor  ? {receiverWaitedFor: waitedFor} : {})
            });
            writeLog('ERROR', `[Orchestrator] session-rotation: incomplete for ${identity} (${verdict.reason}), receipt ${receipt.id}`);
            outcome.incomplete++;

            // `incomplete` is terminal, so this branch runs once per receipt and so does its note.
            try {
                await publishDefectNote?.(ended
                    ? composeReceiverEndedRotationNote({identity, receipt, rotation, answer: receiverAnswer})
                    : unanswered
                        ? composeUnansweredRotationNote({identity, receipt, rotation, answer: receiverAnswer, deliveredWithoutSuccessorMs})
                        : composeIncompleteRotationNote({identity, receipt, rotation, windowMs, waitedFor, reason: verdict.reason}));
            } catch (error) {
                writeLog('WARN', `[Orchestrator] session-rotation: the incomplete note for ${identity} failed (${error.message}), receipt ${receipt.id}`);
            }
            continue
        }

        if (verdict.action === 'complete') {
            const {id: successorMessageId, sentAt, originSessionId: newSessionId} = read.successor,
                  heldMessages                                                    = countDirectMessagesBetween(db, identity, {afterIso: receipt.sentAt, untilIso: sentAt});

            writeSessionRotation(db, receipt.id, {...rotation, state: 'completed', completedAt: nowIso, successorMessageId, newSessionId, heldMessages});
            retireSessionFromSettledSunsetReceipt(db, {
                identity,
                receiptId        : receipt.id,
                fallbackSessionId: rotation?.oldSessionId || read.oldSessionId,
                excludedSessionId: newSessionId,
                now
            });
            writeLog('INFO', `[Orchestrator] session-rotation: completed for ${identity}, session ${rotation.oldSessionId} → successor ${successorMessageId} in session ${newSessionId ?? 'unstamped'}, receipt ${receipt.id}, ${heldMessages} held message(s)`);
            outcome.completed++;
            continue
        }

        // `request`: the id is on the receipt before the envelope leaves, so no failure path below can
        // produce a second request for this receipt under another id.
        const record = rotation || {
            state         : 'requested',
            eventId       : rotationEventId(receipt.id),
            subscriptionId: route.id,
            oldSessionId  : read.oldSessionId,
            requestedAt   : nowIso,
            ...(earlyWaker ? {wokenBy: earlyWaker.id} : {})
        };

        writeSessionRotation(db, receipt.id, record);

        const delivery = await deliver(route, buildRotationEnvelope({
            subscription    : route,
            receiptMessageId: receipt.id,
            oldSessionId    : record.oldSessionId,
            prompt          : buildRotationPrompt({agentIdentity: identity, receiptMessageId: receipt.id, operatorPresence, promise: readNextPromise?.(identity), wakeAt: receipt.wakeAt ?? seatSleep?.wakeAt ?? null, wokenBy: record.wokenBy}),
            emittedAt       : nowIso,
            holdUntil       : new Date(effectiveDueAt(receipt, {seatSleep, manualWokenAt, heldUntil}) + windowMs).toISOString()
        }));

        writeSessionRotation(db, receipt.id, delivery === 'delivered'
            ? {...record, deliveredAt: nowIso}
            : {...record, lastDelivery: delivery, lastAttemptAt: nowIso});

        writeLog(delivery === 'delivered' ? 'INFO' : 'WARN',
            `[Orchestrator] session-rotation: requested for ${identity} (${delivery}), session ${record.oldSessionId}, receipt ${receipt.id}${record.wokenBy ? `, woken early by ${record.wokenBy}` : ''}`);
        outcome.requested++
    }

    // a receipt that stopped waiting logs again if it waits once more
    [...waitsLogged.keys()].filter(id => !waiting.has(id)).forEach(id => waitsLogged.delete(id));

    return outcome
}
