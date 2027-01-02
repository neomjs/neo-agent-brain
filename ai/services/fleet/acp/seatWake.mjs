/**
 * @module ai/services/fleet/acp/seatWake
 * @summary Pure helpers for {@link Neo.ai.services.fleet.acp.Seat}'s in-memory wake queue:
 * delivery admission/deduplication, bounded primary wake batch coalescing, wake-progress
 * event detection across canonical ACP v1/v2 events, auth-required re-queueing, and
 * reactive wake-state projection.
 */

import {formatPrimaryWakeBatch, MAX_PRIMARY_WAKE_BATCH_EVENTS} from '../../../daemons/wake/primaryWakeBatch.mjs';

/**
 * Maximum UTF-8 byte budget for a single coalesced wake prompt dispatched to a seat.
 * @type {Number}
 */
export const MAX_WAKE_BATCH_BYTES = 16 * 1024;

const WAKE_ACCEPT_ITEM_KINDS = Object.freeze(new Set(['plan', 'thought', 'tool_call']));

/**
 * @summary Builds the frozen secret-free {@link Neo.ai.services.fleet.acp.Seat#wakeState} snapshot.
 * @param {Object} data
 * @param {Number} data.deliveredCount
 * @param {Number} data.pendingCount
 * @param {String} data.seatState
 * @returns {Readonly<{deliveredCount: Number, pendingCount: Number, waitingForLogin: Boolean}>}
 */
export function buildWakeStateSnapshot({deliveredCount, pendingCount, seatState}) {
    return Object.freeze({
        deliveredCount,
        pendingCount,
        waitingForLogin: seatState === 'login' && pendingCount > 0
    })
}

/**
 * @summary Removes already-settled wake `deliveryId`s from a seat's queued wakes.
 * @param {Object[]} wakeQueue
 * @param {String[]} deliveryIds
 * @returns {{cleared: Number, queue: Object[]}}
 */
export function cancelQueuedWakes(wakeQueue, deliveryIds=[]) {
    if (!Array.isArray(deliveryIds) || deliveryIds.length === 0 || wakeQueue.length === 0) {
        return {cleared: 0, queue: wakeQueue}
    }

    const drop = new Set(
        deliveryIds
            .filter(id => typeof id === 'string' && id.trim().length > 0)
            .map(id => id.trim())
    );

    if (drop.size === 0) {
        return {cleared: 0, queue: wakeQueue}
    }

    const queue = wakeQueue.filter(item => !item.deliveryId || !drop.has(item.deliveryId));

    return {cleared: wakeQueue.length - queue.length, queue}
}

/**
 * @summary Evaluates an incoming wake digest against a seat's delivered cache, active batch,
 * lifecycle state, and in-memory queue, returning either an immediate response or a validated
 * queue entry ready to append.
 * @param {Object}        seat
 * @param {Object}        options
 * @param {String|null}   [options.deliveryId=null]
 * @param {String}        options.digest
 * @param {Object|null}   [options.envelope=null]
 * @param {String[]|null} [options.sourceEventIds=null]
 * @returns {{entry: Object|null, immediate: Object|null}}
 */
export function evaluateWakeDelivery(seat, {deliveryId=null, digest, envelope=null, sourceEventIds=null}={}) {
    if (typeof digest !== 'string' || digest.trim().length === 0) {
        return {entry: null, immediate: {accepted: false, reason: 'invalid-digest', state: seat.state, status: 'refused'}}
    }

    const id = typeof deliveryId === 'string' && deliveryId.trim() ? deliveryId.trim() : null;

    if (id && seat.deliveredWakes.has(id)) {
        const prior = seat.deliveredWakes.get(id);

        return {
            entry    : null,
            immediate: {
                accepted      : true,
                coalescedCount: prior.coalescedCount,
                duplicate     : true,
                promptId      : prior.promptId,
                sessionId     : prior.sessionId,
                status        : 'delivered'
            }
        }
    }

    if (id && seat.activeWakeTurn?.deliveryIds.includes(id)) {
        const batch = seat.activeWakeTurn;

        if (batch.settled) {
            return {
                entry    : null,
                immediate: {
                    accepted      : true,
                    coalescedCount: batch.coalescedCount,
                    duplicate     : true,
                    promptId      : batch.promptId,
                    sessionId     : batch.sessionId,
                    status        : 'delivered'
                }
            }
        }

        return {
            entry    : null,
            immediate: {
                accepted    : false,
                duplicate   : true,
                pendingWakes: seat.pendingWakes,
                reason      : 'in-flight',
                state       : seat.state,
                status      : 'deferred'
            }
        }
    }

    if (seat.child && seat.ending) {
        return {entry: null, immediate: {accepted: false, reason: 'seat-ending', state: seat.state, status: 'refused'}}
    }

    if (seat.state === 'failed') {
        return {entry: null, immediate: {accepted: false, reason: 'seat-failed', state: seat.state, status: 'refused'}}
    }

    if (!seat.child || seat.state === 'stopped') {
        return {entry: null, immediate: {accepted: false, reason: 'seat-stopped', state: seat.state, status: 'refused'}}
    }

    if (id && seat.wakeQueue.some(item => item.deliveryId === id)) {
        return {
            entry    : null,
            immediate: {
                accepted    : false,
                duplicate   : true,
                pendingWakes: seat.pendingWakes,
                reason      : `seat-${seat.state}`,
                state       : seat.state,
                status      : 'deferred'
            }
        }
    }

    const sources = Array.isArray(sourceEventIds) && sourceEventIds.length > 0
        ? sourceEventIds
        : (Array.isArray(envelope?.payload?.sourceEventIds) ? envelope.payload.sourceEventIds : []);

    return {
        entry    : {deliveryId: id, digest, envelope, sourceEventIds: sources},
        immediate: null
    }
}

/**
 * @summary Reports whether a canonical inner ACP event represents genuine agent turn progress
 * sufficient to mark an active wake prompt batch as accepted (excluding dropped metadata,
 * user-message echoes, usage updates, and foreground state transitions).
 * @param {Object|null} event
 * @returns {Boolean}
 */
export function isWakeProgressEvent(event) {
    return Boolean(
        event &&
        (event.type === 'item_appear' || event.type === 'item_change') &&
        ((event.itemKind === 'message' && event.role === 'agent') || WAKE_ACCEPT_ITEM_KINDS.has(event.itemKind))
    )
}

/**
 * @summary Partitions queued wake entries into one bounded coalesced prompt batch capped at
 * `MAX_PRIMARY_WAKE_BATCH_EVENTS` events and `MAX_WAKE_BATCH_BYTES` UTF-8 bytes, returning
 * any overflow entries to hold for the next idle boundary.
 * @param {Object[]} eligible
 * @returns {{overflow: Object[], selected: Object[], text: String}}
 */
export function partitionWakeBatch(eligible) {
    const
        selected = [],
        overflow = [],
        canBatch = item => Boolean(item.envelope?.payload && Array.isArray(item.sourceEventIds) && item.sourceEventIds.length > 0),
        format   = items => items.length === 1
            ? items[0].digest
            : (items.every(canBatch)
                ? formatPrimaryWakeBatch(items)
                : items.map(item => item.digest).join('\n\n---\n\n'));

    let eventCount = 0;

    for (const item of eligible) {
        const
            itemEvents = Math.max(1, item.sourceEventIds?.length || 1),
            candidate  = [...selected, item];

        if (selected.length > 0 && (
            eventCount + itemEvents > MAX_PRIMARY_WAKE_BATCH_EVENTS ||
            Buffer.byteLength(format(candidate), 'utf8') > MAX_WAKE_BATCH_BYTES
        )) {
            overflow.push(item);
            continue
        }

        selected.push(item);
        eventCount += itemEvents
    }

    return {
        overflow,
        selected,
        text: format(selected)
    }
}

/**
 * @summary Records an accepted wake `deliveryId` in a bounded in-memory `Map`, evicting the oldest
 * entries once `maxEntries` is exceeded.
 * @param {Map<String, Object>} deliveredWakes
 * @param {String}              deliveryId
 * @param {Object}              receipt
 * @param {Number}              [maxEntries=512]
 */
export function recordDeliveredWakeReceipt(deliveredWakes, deliveryId, receipt, maxEntries=512) {
    const max = Math.max(1, maxEntries ?? 512);

    deliveredWakes.delete(deliveryId);
    deliveredWakes.set(deliveryId, Object.freeze({...receipt}));

    while (deliveredWakes.size > max) {
        const oldestKey = deliveredWakes.keys().next().value;

        deliveredWakes.delete(oldestKey)
    }
}

/**
 * @summary Drains queued wake digests on `seat` into one bounded coalesced `session/prompt` turn
 * when idle, returning `true` if a batch was launched.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Function}                       emptyFn
 * @returns {Boolean}
 */
export function dispatchSeatWakeQueue(seat, emptyFn) {
    if (
        !seat.wakeQueue.length || seat.isDestroyed || seat.ending || !seat.child ||
        seat.state !== 'idle' || seat.reloading || seat.pendingReload ||
        seat.optionBag?.flushing || seat.optionBag?.pendingChanges?.length
    ) {
        return false
    }

    const {overflow, selected, text} = partitionWakeBatch(seat.wakeQueue);

    seat.wakeQueue = overflow;
    seat.updateWakeState();

    const batch = {
        coalescedCount: selected.length,
        deliveryIds   : selected.map(item => item.deliveryId).filter(Boolean),
        items         : selected,
        promptId      : `wake-prompt-${++seat.wakePromptSeq}`,
        sessionId     : seat.sessionId,
        settled       : false
    };

    seat.activeWakeTurn = batch;
    seat.runTurn({
        content  : [{type: 'text', text}],
        reject   : emptyFn,
        resolve  : emptyFn,
        source   : 'wake',
        wakeBatch: batch
    });

    return true
}

/**
 * @summary Marks an active wake batch accepted on `seat`, records its `deliveryId`s, and emits `wake`.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Object|null}                    batch
 */
export function acceptSeatWakeBatch(seat, batch) {
    if (!batch || batch.settled) return;

    batch.settled = true;

    const acceptedAt = new Date().toISOString();

    for (const deliveryId of batch.deliveryIds) {
        seat.recordDeliveredWake(deliveryId, {
            acceptedAt,
            coalescedCount: batch.coalescedCount,
            promptId      : batch.promptId,
            sessionId     : batch.sessionId
        })
    }

    seat.updateWakeState();
    seat.isDestroyed || seat.fire('wake', {
        coalescedCount: batch.coalescedCount,
        deliveryIds   : [...batch.deliveryIds],
        promptId      : batch.promptId,
        seat,
        sessionId     : batch.sessionId
    })
}

/**
 * @summary Re-queues unsettled wake batch items at the head of `wakeQueue` when `session/prompt`
 * fails with `authRequired`, preserving order without duplicating already-queued `deliveryId`s.
 * @param {Object[]}    wakeQueue
 * @param {Object|null} wakeBatch
 */
export function requeueAuthRequiredWakeBatch(wakeQueue, wakeBatch) {
    if (!wakeBatch || wakeBatch.settled || !Array.isArray(wakeBatch.items)) return;

    const
        queuedIds = new Set(wakeQueue.map(item => item.deliveryId).filter(Boolean)),
        requeued  = wakeBatch.items.filter(item => !item.deliveryId || !queuedIds.has(item.deliveryId));

    if (requeued.length) {
        wakeQueue.unshift(...requeued)
    }
}
