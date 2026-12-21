/**
 * @summary Pure policy governing the wake daemon's event-coalescing and message-admission shape:
 * the rolling window, hard flush cap, post-flush refractory, and canonical mailbox-age horizon.
 *
 * **Failure mode this replaces (the wake-per-message cadence):** the daemon's original
 * 30-second FIXED window armed on the first queued event and flushed at window end. That bundles
 * INTRA-burst traffic (one peer sending three messages in seconds) — but the dominant swarm cadence
 * is INTER-turn: lifecycle messages land 1–5 minutes apart during an active evening, so each caught
 * its own window and every message became its own wake. A wake costs a full harness turn (system
 * prompt + context reload), so a single-event wake spends tens of thousands of tokens to deliver
 * one message header.
 *
 * **The policy (mechanism in `daemon.mjs`, decisions here):**
 * - **Rolling window:** every newly queued event re-arms the flush timer to the full window —
 *   trailing arrivals join the digest instead of arming the next wake. Quiet-for-`window` flushes.
 * - **Hard cap:** the digest flushes no later than {@link COALESCE_HARD_CAP_MS} after its FIRST
 *   queued event, however busy the stream — rolling extension never withholds a wake indefinitely.
 *   The cap is also the ceiling for per-subscription window overrides (the pre-existing clamp).
 * - **Post-flush refractory:** for {@link POST_FLUSH_REFRACTORY_MS} after a delivered digest, a new
 *   flush is holdable to the refractory boundary — events arriving just after a flush queue into
 *   the NEXT digest rather than immediately re-arming a wake at just-outside-window spacing.
 *   (Per-recipient mirror of the swarm-idle `swarmWakeCooldownSeconds` precedent.)
 * - **Explicit immediate wins:** a subscription whose override resolves the window to `0` opted
 *   into per-event dispatch; neither the refractory nor the cap applies to it.
 * - **Canonical message age:** a MESSAGE may create live interruption urgency for one hour after
 *   its server-stamped `sentAt`. Older, future, missing, or malformed timestamps stay mailbox data
 *   but fail closed for wake delivery; replay GraphLog position never substitutes for authored age.
 *   Admission itself ({@link isMessageWakeFresh}) and the flush-time partition
 *   ({@link partitionMessageWakesByFreshness}) both live here, consumed by every wake producer.
 *
 * Kept pure (no timers, DB, config, or daemon state) so the policy is unit-testable in isolation,
 * mirroring the daemon's other focused modules (`flushDeferPolicy.mjs`, `queries.mjs`,
 * `wokenWatermark.mjs`). The daemon supplies `firstQueuedAt` / `lastFlushAt`; this module only
 * decides delays and message-age admission.
 *
 * Memory Core now owns this policy for Shape B. The legacy Shape-C daemon imports the same
 * functions until the graph-tailing route is removed at cutover, so the transition cannot fork
 * the turn-priced wake contract.
 *
 * @module ai/services/memory-core/wakeCoalescePolicy
 */

/**
 * Hard ceiling (ms) on digest latency: a queue flushes no later than this after its first queued
 * event, regardless of rolling extensions or the refractory. Also the clamp ceiling for
 * per-subscription window overrides (10-minute design ceiling).
 * @type {Number}
 */
export const COALESCE_HARD_CAP_MS = 600000;

/**
 * Quiet period (ms) after a DELIVERED digest during which a new flush is held to the refractory
 * boundary. Bundles 2–10 min follow-up arrivals into one digest while keeping isolated wakes
 * after quiet at `coalesceWindowSeconds` (150 s).
 * @type {Number}
 */
export const POST_FLUSH_REFRACTORY_MS = 600000;

/**
 * Maximum age (ms) at which a canonical mailbox MESSAGE may still create a live wake. Older
 * messages remain authoritative mailbox history, but replaying them cannot manufacture current
 * interruption urgency. This is a mechanism safety ceiling, not an operator-tunable route policy.
 * @type {Number}
 */
export const MESSAGE_WAKE_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Signed envelope `eventType` sent from Memory Core to a Shape-B host receiver's `/wake/settle`
 * endpoint when `MESSAGE:*` or `TASK:*` wake sources are durably handled.
 * @type {String}
 */
export const WAKE_SETTLE_EVENT_TYPE = 'wake/settle';

/** @summary Maximum source IDs in a settlement request. @type {Number} */
export const MAX_SETTLEMENT_IDS = 500;

/** @summary Minimum time between retries of the same still-pending set, in milliseconds. @type {Number} */
export const SETTLEMENT_RETRY_MS = 60000;

/**
 * Outcome reason stamped on a receiver record skipped via `POST /wake/settle`. Transparent to both
 * `consecutiveFailures` and `consecutiveSkips` in `wakeDeliveryProjection`.
 * @type {String}
 */
export const SOURCE_EVENTS_HANDLED_REASON = 'source-events-already-handled';

const
    SETTLEABLE_SOURCE_ID_REGEX    = /^(?:MESSAGE|TASK):(?!\s*$)\S+$/,
    OPEN_WORK_TASK_PREFIX         = 'open-work:',
    OPEN_WORK_PRODUCER_ROLE       = 'fleet-open-work',
    OPEN_WORK_SYSTEM_SENDER       = '@system',
    STRICT_AUTHOR_OPEN_WORK_KINDS = new Set(['address-changes', 'route-review', 'await-prerequisite']),
    DUAL_AUTHOR_OPEN_WORK_KINDS   = new Set(['repair-ci', 'rebase']);

/**
 * @summary Extracts verified `{repo, number, kind}` identity from a `@system` Fleet open-work
 * wake MESSAGE node, or returns `null` for non-open-work or malformed nodes.
 * @param {Object|null} messageNode Graph MESSAGE node.
 * @returns {{repo: String, number: Number, kind: String}|null}
 */
export function parseOpenWorkWakeIdentity(messageNode) {
    const
        props = messageNode?.properties,
        task  = props?.task;

    if (props?.from !== OPEN_WORK_SYSTEM_SENDER ||
        task?.producerRole !== OPEN_WORK_PRODUCER_ROLE ||
        typeof task.id !== 'string' ||
        !task.id.startsWith(OPEN_WORK_TASK_PREFIX)
    ) {
        return null
    }

    let tuple;

    try {
        tuple = JSON.parse(task.id.slice(OPEN_WORK_TASK_PREFIX.length))
    } catch {
        return null
    }

    if (!Array.isArray(tuple) || tuple.length < 5) return null;

    const [repo, number, , , kind] = tuple;

    if (typeof repo !== 'string' || repo.length === 0 ||
        !Number.isInteger(number) || number < 1 ||
        typeof kind !== 'string' || kind.length === 0 || kind !== task.kind
    ) {
        return null
    }

    return {repo, number, kind}
}

/**
 * @summary Returns whether a queued open-work wake is provably superseded by a strictly newer,
 * complete `openWorkCopyStore` snapshot. Fails open (`false`) when per-PR observation time cannot
 * prove a newer read, when absence cannot be distinguished from projection aging (`unobserved`)
 * or an incomplete seat search (`authoredComplete`), or on partial/stale coverage, unknown holder,
 * rotation-capable absence, or non-holder action kind.
 * @param {Object|null} event    Wake event envelope (`wake/sent_to_me`) or flat payload.
 * @param {Object|null} openWork Result of `openWorkCopyStore#ownOpenWorkOf` for the recipient.
 * @returns {Boolean} `true` only when the queued open-work action is provably superseded.
 */
export function isOpenWorkWakeSuperseded(event, openWork) {
    if (!event || (event.eventType && event.eventType !== 'wake/sent_to_me')) return false;
    if (openWork?.state !== 'ok' || openWork.coverage !== 'complete')        return false;

    const
        payload      = event.payload ?? event,
        ref          = payload?.openWork,
        sentAt       = payload?.sentAt,
        sentAtMs     = typeof sentAt === 'string' ? Date.parse(sentAt) : NaN,
        observedAtMs = typeof openWork.observedAt === 'string' ? Date.parse(openWork.observedAt) : NaN;

    if (!ref || typeof ref.repo !== 'string' || !Number.isInteger(ref.number) || ref.number < 1 ||
        typeof ref.kind !== 'string' || !Number.isFinite(sentAtMs) || !Number.isFinite(observedAtMs) ||
        observedAtMs <= sentAtMs
    ) {
        return false
    }

    const isRowNewer = row => {
        const rowObservedAtMs = typeof row?.observedAt === 'string' ? Date.parse(row.observedAt) : NaN;

        return Number.isFinite(rowObservedAtMs) && rowObservedAtMs > sentAtMs
    };

    const isStrictAuthor = STRICT_AUTHOR_OPEN_WORK_KINDS.has(ref.kind);

    if (isStrictAuthor || DUAL_AUTHOR_OPEN_WORK_KINDS.has(ref.kind)) {
        if (!Array.isArray(openWork.authored)) return false;

        const row = openWork.authored.find(item => item?.repo === ref.repo && item?.number === ref.number);

        if (!row) {
            return isStrictAuthor && openWork.unobserved === 0 && openWork.authoredComplete === true
        }

        if (!isRowNewer(row) || row.stale === true || typeof row.holder?.role !== 'string' || row.holder.role === 'unknown') {
            return false
        }

        return row.holder.role !== 'author' || row.holder.kind !== ref.kind
    }

    if (ref.kind === 'review') {
        if (!Array.isArray(openWork.reviewing)) return false;

        const row = openWork.reviewing.find(item => item?.repo === ref.repo && item?.number === ref.number);

        if (!row || !isRowNewer(row) || row.stale === true || typeof row.holder?.role !== 'string' || row.holder.role === 'unknown') {
            return false
        }

        return row.holder.role !== 'reviewer' || row.holder.kind !== 'review'
    }

    return false
}

/**
 * @summary Partitions wake events into surviving (`eligible`) and open-work-superseded
 * (`suppressed`) lists, preserving arrival order. Shared across push flush and pull poll paths.
 * @param {Object[]}    events   Queued or collected wake envelopes.
 * @param {Object|null} openWork Result of `openWorkCopyStore#ownOpenWorkOf` for the recipient.
 * @returns {{eligible: Object[], suppressed: Object[]}}
 */
export function partitionSupersededOpenWorkWakes(events, openWork) {
    if (!Array.isArray(events) || events.length === 0 || openWork?.state !== 'ok' || openWork.coverage !== 'complete') {
        return {eligible: Array.isArray(events) ? events : [], suppressed: []}
    }

    const eligible = [], suppressed = [];

    for (const event of events) {
        (isOpenWorkWakeSuperseded(event, openWork) ? suppressed : eligible).push(event)
    }

    return {eligible, suppressed}
}

/**
 * @summary Groups wake event envelopes by trigger bucket for digest construction.
 * @param {Object[]} events Surviving wake event envelopes.
 * @returns {{messages: Object[], tasks: Object[], permissions: Object[], heartbeats: Object[], pending: Number}}
 */
export function groupWakeEventsByBucket(events) {
    const
        messages    = [],
        tasks       = [],
        permissions = [],
        heartbeats  = [];

    for (const {eventType, payload = {}} of events) {
        if      (eventType === 'wake/sent_to_me')         messages.push({priority: 'normal', ...payload});
        else if (eventType === 'wake/task_state_changed') tasks.push(payload);
        else if (eventType === 'wake/permission_granted') permissions.push(payload);
        else if (eventType === 'wake/heartbeat_pulse')    heartbeats.push(payload);
    }

    return {
        messages,
        tasks,
        permissions,
        heartbeats,
        pending: messages.length + tasks.length + permissions.length + heartbeats.length
    }
}

/**
 * @summary Returns whether a wake source identifier represents a settleable mailbox message or task.
 * Heartbeat pulses, permission grants, bare UUIDs, and fallback event IDs are never settleable.
 * @param {*} value
 * @returns {Boolean}
 */
export function isSettleableSourceEventId(value) {
    return typeof value === 'string' && SETTLEABLE_SOURCE_ID_REGEX.test(value)
}

/**
 * @summary Checks that a pending receiver record carries only settleable message/task wake sources
 * and zero non-settleable digest buckets (`heartbeat_pulse`, `permission_granted`, `task_state_changed`).
 * Shared by both the graphless host receiver and Memory Core's historical backlog sweep so neither half
 * can drift on which pending digests are eligible for positive-attestation settlement.
 * @param {Object|null} record
 * @returns {Boolean}
 */
export function isSettleableWakeRecord(record) {
    if (record?.state !== 'pending' || record.envelope?.eventType !== 'wake/digest') {
        return false
    }

    const ids = record.sourceEventIds;
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every(isSettleableSourceEventId)) {
        return false
    }

    const breakdown = record.envelope?.payload?.breakdown;
    if (breakdown && typeof breakdown === 'object') {
        if ((breakdown.heartbeat_pulse?.count || 0) > 0 ||
            (breakdown.permission_granted?.count || 0) > 0 ||
            (breakdown.task_state_changed?.count || 0) > 0
        ) {
            return false
        }
    }

    return true
}

/**
 * @summary Pack complete records into bounded requests. The receiver checks one request at a time,
 * so a shared source may need to travel in more than one batch. Never attest a partial record.
 * @param {Object[]} records Eligible pending records from the recipient's active subscriptions.
 * @param {Set<String>} handled Positive read and terminal task evidence for this recipient.
 * @returns {Object} Batches, distinct ID count and an order-independent retry key.
 */
export function planWakeSettlement(records, handled) {
    const batches = [], keys = [], ids = new Set(), batch = new Set();

    for (const {recordKey, subscriptionId, eventId, acceptedAt, sourceEventIds} of records) {
        if (!sourceEventIds.every(id => handled.has(id))) continue;

        const group = new Set(sourceEventIds);
        if (group.size > MAX_SETTLEMENT_IDS) continue;

        const extra = [...group].filter(id => !batch.has(id)).length;
        if (batch.size + extra > MAX_SETTLEMENT_IDS) {
            batches.push([...batch]);
            batch.clear();
        }
        for (const id of group) {
            batch.add(id);
            ids.add(id);
        }
        keys.push([recordKey, subscriptionId, eventId, acceptedAt]);
    }

    if (batch.size) batches.push([...batch]);
    return {batches, count: ids.size, signature: JSON.stringify([keys.sort(), [...ids].sort()])};
}

/**
 * @summary Returns whether a canonical mailbox timestamp is still eligible for live wake delivery.
 *
 * `MailboxService.addMessage()` owns `sentAt` and stamps it with `Date#toISOString()`. Requiring
 * that exact canonical shape makes missing, malformed, numeric, and future timestamps fail closed;
 * GraphLog insertion time is deliberately irrelevant because projection replay can make an old
 * message look newly inserted. The one-hour boundary is closed.
 *
 * @param {Object} opts
 * @param {String} opts.sentAt Canonical mailbox `sentAt` ISO timestamp.
 * @param {Number} [opts.now=Date.now()] Current epoch ms.
 * @param {Number} [opts.maxAgeMs=MESSAGE_WAKE_MAX_AGE_MS] Mechanism ceiling; injectable for pure
 *     policy witnesses, not wired to runtime configuration.
 * @returns {Boolean} Whether the message may contribute to a live wake digest.
 */
export function isMessageWakeFresh({sentAt, now = Date.now(), maxAgeMs = MESSAGE_WAKE_MAX_AGE_MS}) {
    if (typeof sentAt !== 'string' || !Number.isFinite(now) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
        return false
    }

    const sentAtMs = Date.parse(sentAt);

    if (!Number.isFinite(sentAtMs) || new Date(sentAtMs).toISOString() !== sentAt) return false;

    const ageMs = now - sentAtMs;

    return ageMs >= 0 && ageMs <= maxAgeMs
}

/**
 * @summary Partitions message wake events by canonical mailbox age at the flush / delivery boundary.
 *
 * The single age-admission pass shared by BOTH wake producers — the standalone daemon (Shape C)
 * and `CoalescingEngineService` (Shapes A/B) — so the turn-priced wake contract cannot fork across
 * the cutover: the engine once shipped without the daemon's gate, and a replayed day-old
 * lane-claim surfaced as a digest `latest`.
 *
 * The event's `sentAt` comes from the immutable MESSAGE node through the shared `SENT_TO_ME`
 * evaluator (`buildSentToMeInner`). GraphLog position and envelope arrival time are intentionally
 * not consulted: projection replay can append a new position for an old message. The daemon's
 * events carry `sentAt` at the top level; the engine's envelopes carry it at `payload.sentAt` —
 * both resolve here, and a missing or malformed value fails closed via {@link isMessageWakeFresh}.
 *
 * Suppressed events are returned to the caller so it can still advance durable consumption state
 * without exposing their subjects or mutating mailbox read state.
 *
 * @param {Object[]} messages Coalesced message-class wake events (message events only — task,
 *     permission, and heartbeat events carry their own clocks and are never age-gated).
 * @param {Number}   [now=Date.now()] Current epoch ms, shared across one partition pass.
 * @returns {{eligible: Object[], suppressed: Object[], oldestAgeMs: Number|null}}
 */
export function partitionMessageWakesByFreshness(messages, now = Date.now()) {
    const eligible    = [], suppressed = [];
    let   oldestAgeMs = null;

    for (const event of messages) {
        const sentAt = event?.sentAt ?? event?.payload?.sentAt;

        if (isMessageWakeFresh({sentAt, now})) {
            eligible.push(event);
            continue;
        }

        suppressed.push(event);

        const sentAtMs = typeof sentAt === 'string' ? Date.parse(sentAt) : NaN,
              ageMs    = now - sentAtMs;

        if (Number.isFinite(ageMs) && ageMs >= 0) {
            oldestAgeMs = Math.max(oldestAgeMs ?? 0, ageMs);
        }
    }

    return {eligible, suppressed, oldestAgeMs}
}

/**
 * @summary Resolves one subscription's effective coalescing window in ms.
 *
 * Override-else-default, then clamped into `[0, COALESCE_HARD_CAP_MS]` — the exact semantics the
 * daemon previously inlined (`undefined`/`null` override falls through to the default; `0` is a
 * meaningful explicit immediate-dispatch choice, not an absent value).
 *
 * @param {Object}      opts
 * @param {Number|null} [opts.overrideSeconds] `harnessTargetMetadata.coalesceWindow` (seconds).
 * @param {Number}      opts.defaultSeconds    The config-leaf default (seconds).
 * @param {Number}      [opts.capMs=COALESCE_HARD_CAP_MS] Configured hard-cap ceiling.
 * @returns {Number} Effective window in ms.
 */
export function resolveCoalesceWindowMs({overrideSeconds, defaultSeconds, capMs = COALESCE_HARD_CAP_MS}) {
    let seconds = overrideSeconds ?? defaultSeconds;

    seconds = Math.max(0, Math.min(capMs / 1000, seconds));

    return seconds * 1000
}

/**
 * @summary Computes the flush-timer delay for a (re-)armed coalescing queue.
 *
 * Called on EVERY queued event (the rolling re-arm) with the queue's stable `firstQueuedAt` and
 * the subscription's last delivered-flush time:
 * - base delay = the full window (rolling: trailing events keep extending);
 * - raised to the post-flush refractory boundary when the last delivery was recent
 *   (`max(window, refractory remaining)`);
 * - bounded by the hard cap measured from the FIRST queued event (`min(…, cap remaining)`) — the
 *   cap beats the refractory by design: it is the worst-case latency guarantee, the refractory is
 *   only an anti-chatter floor.
 * - `windowMs === 0` returns `0` unconditionally — explicit immediate dispatch wins over both.
 *
 * @param {Object} opts
 * @param {Number} opts.now             Current epoch ms.
 * @param {Number} opts.windowMs        Effective window from {@link resolveCoalesceWindowMs}.
 * @param {Number} opts.firstQueuedAt   Epoch ms the queue's FIRST event arrived (stable per queue).
 * @param {Number} [opts.lastFlushAt=0] Epoch ms of the last DELIVERED digest for this
 *     subscription (`0` when none — no refractory).
 * @returns {Number} Timer delay in ms (`0` = flush now).
 */
export function computeFlushDelayMs({now, windowMs, firstQueuedAt, lastFlushAt = 0, refractoryMs = POST_FLUSH_REFRACTORY_MS, capMs = COALESCE_HARD_CAP_MS}) {
    if (windowMs === 0) return 0;

    const
        refractoryFloor = Math.max(0, (lastFlushAt + refractoryMs) - now),
        capRemaining    = Math.max(0, (firstQueuedAt + capMs) - now);

    return Math.min(Math.max(windowMs, refractoryFloor), capRemaining)
}

/**
 * @summary The FLUSH-TIME hold gate — how long an already-due flush must still wait.
 *
 * A flush timer's delay is computed at ARM time ({@link computeFlushDelayMs}), so it cannot see
 * deliveries that CONFIRM after it was armed — the canonical case being events that queued while
 * the previous digest's adapter attempt was in flight: their timer fires moments after that
 * delivery settles, and dispatching immediately is exactly the back-to-back double-prompt the
 * refractory exists to prevent. Called at the top of the flush with the NOW-settled
 * `lastFlushAt`:
 * - returns the remaining refractory when one is active — bounded by the remaining hard cap
 *   (the cap beats the refractory here exactly as it does at arm time);
 * - returns `0` when the flush may proceed;
 * - `windowMs === 0` returns `0` unconditionally — the explicit-immediate contract again.
 *
 * @param {Object} opts
 * @param {Number} opts.now             Current epoch ms.
 * @param {Number} opts.windowMs        Effective window from {@link resolveCoalesceWindowMs}.
 * @param {Number} opts.firstQueuedAt   Epoch ms the queue's FIRST event arrived.
 * @param {Number} [opts.lastFlushAt=0] Epoch ms of the last CONFIRMED delivery (`0` = none).
 * @param {Number} [opts.refractoryMs=POST_FLUSH_REFRACTORY_MS] Mechanism constant; parameterized
 *     so the daemon can thread its env-tunable value (its established constant-override idiom)
 *     and witnesses can drive short spans.
 * @param {Number} [opts.capMs=COALESCE_HARD_CAP_MS] Mechanism constant; same parameterization.
 * @returns {Number} Remaining hold in ms (`0` = flush now).
 */
export function computeFlushHoldMs({now, windowMs, firstQueuedAt, lastFlushAt = 0, refractoryMs = POST_FLUSH_REFRACTORY_MS, capMs = COALESCE_HARD_CAP_MS}) {
    if (windowMs === 0) return 0;

    const
        refractoryRemaining = Math.max(0, (lastFlushAt + refractoryMs) - now),
        capRemaining        = Math.max(0, (firstQueuedAt + capMs) - now);

    return Math.min(refractoryRemaining, capRemaining)
}

/**
 * @summary Returns whether a raw wake event qualifies as a fresh high-priority message signal for
 * urgent scheduling. Supports both Memory Core envelopes (`eventType: 'wake/sent_to_me'`) and
 * standalone daemon flat message records (`type: 'message'`).
 * @param {Object} event Wake event envelope or daemon flat message event.
 * @param {Number} [now=Date.now()] Current epoch ms (compared against canonical mailbox `sentAt`).
 * @returns {Boolean}
 */
export function isUrgentWakeEvent(event, now = Date.now()) {
    const payload = event?.eventType === 'wake/sent_to_me'
        ? event.payload
        : event?.type === 'message'
            ? event
            : null;

    if (!payload || payload.priority !== 'high') {
        return false
    }

    return isMessageWakeFresh({sentAt: payload.sentAt, now})
}

/**
 * @summary Returns whether an accepted `wake/digest` envelope qualifies for urgent drain/spool dispatch.
 * @param {Object} envelope Signed `wake/digest` envelope.
 * @param {Number} [now=Date.now()] Current epoch ms.
 * @returns {Boolean}
 */
export function isUrgentWakeEnvelope(envelope, now = Date.now()) {
    if (envelope?.eventType !== 'wake/digest') return false;

    const
        payload  = envelope.payload,
        sentToMe = payload?.breakdown?.sent_to_me;

    if (!payload || payload.urgent === false) return false;
    if (!sentToMe || !(sentToMe.count > 0)) return false;
    if (sentToMe.highestPriority !== 'high' && sentToMe.latest?.priority !== 'high') return false;

    const candidateSentAt = payload.latestUrgentSentAt ?? sentToMe.latest?.sentAt;

    if (candidateSentAt !== undefined) {
        return isMessageWakeFresh({sentAt: candidateSentAt, now})
    }

    return true
}

/**
 * @summary Computes the bounded flush delay for a queue containing at least one eligible urgent event.
 * @param {Object} opts
 * @param {Number} opts.now Current epoch ms.
 * @param {Number} opts.windowMs Effective ordinary coalescing window in ms.
 * @param {Number} opts.firstUrgentQueuedAt Epoch ms of the queue's first urgent arrival.
 * @param {Number} [opts.lastUrgentFlushAt=0] Epoch ms of the last delivered urgent digest.
 * @param {Number} opts.urgentWindowMs     Fixed micro-window in ms (from `AiConfig.orchestrator.wakeDispatch.urgentCoalesceWindowMs`).
 * @param {Number} opts.urgentRefractoryMs Post-urgent refractory floor in ms (from `AiConfig.orchestrator.wakeDispatch.urgentFlushRefractorySeconds * 1000`).
 * @param {Number} [opts.capMs=COALESCE_HARD_CAP_MS] Hard cap ceiling in ms.
 * @returns {Number} Timer delay in ms.
 */
export function computeUrgentFlushDelayMs({
    now,
    windowMs,
    firstUrgentQueuedAt,
    lastUrgentFlushAt  = 0,
    urgentWindowMs,
    urgentRefractoryMs,
    capMs              = COALESCE_HARD_CAP_MS
}) {
    if (windowMs === 0) return 0;

    const
        effectiveUrgentWindowMs = Math.min(windowMs, Math.max(0, urgentWindowMs)),
        windowRemaining         = Math.max(0, (firstUrgentQueuedAt + effectiveUrgentWindowMs) - now),
        refractoryFloor         = Math.max(0, (lastUrgentFlushAt + urgentRefractoryMs) - now),
        capRemaining            = Math.max(0, (firstUrgentQueuedAt + capMs) - now);

    return Math.min(Math.max(windowRemaining, refractoryFloor), capRemaining)
}

/**
 * @summary Computes the flush-time hold remaining for an already-due urgent queue.
 * @param {Object} opts
 * @param {Number} opts.now Current epoch ms.
 * @param {Number} opts.windowMs Effective ordinary coalescing window in ms.
 * @param {Number} opts.firstUrgentQueuedAt Epoch ms of the queue's first urgent arrival.
 * @param {Number} [opts.lastUrgentFlushAt=0] Epoch ms of the last delivered urgent digest.
 * @param {Number} opts.urgentRefractoryMs Post-urgent refractory floor in ms (from `AiConfig.orchestrator.wakeDispatch.urgentFlushRefractorySeconds * 1000`).
 * @param {Number} [opts.capMs=COALESCE_HARD_CAP_MS] Hard cap ceiling in ms.
 * @returns {Number} Remaining hold in ms.
 */
export function computeUrgentFlushHoldMs({
    now,
    windowMs,
    firstUrgentQueuedAt,
    lastUrgentFlushAt  = 0,
    urgentRefractoryMs,
    capMs              = COALESCE_HARD_CAP_MS
}) {
    if (windowMs === 0) return 0;

    const
        refractoryRemaining = Math.max(0, (lastUrgentFlushAt + urgentRefractoryMs) - now),
        capRemaining        = Math.max(0, (firstUrgentQueuedAt + capMs) - now);

    return Math.min(refractoryRemaining, capRemaining)
}

/**
 * @summary Builds the pure arm-time/flush-time timing bag for a queued subscription from its
 * queue state and `wakeDispatch` leaves (destructured by name to remain proxy-safe).
 * @param {Object}      opts
 * @param {Number}      opts.now
 * @param {Object[]}    opts.queue
 * @param {Number}      opts.firstQueuedAt
 * @param {Number|null} [opts.firstUrgentQueuedAt=null]
 * @param {Number}      [opts.lastFlushAt=0]
 * @param {Number}      [opts.lastUrgentFlushAt=0]
 * @param {Number|null} [opts.overrideSeconds]
 * @param {Object}      opts.wakeDispatch
 * @returns {Object}
 */
export function buildQueueCoalescePolicyInput({
    now,
    queue               = [],
    firstQueuedAt,
    firstUrgentQueuedAt = null,
    lastFlushAt         = 0,
    lastUrgentFlushAt   = 0,
    overrideSeconds,
    wakeDispatch
}) {
    const {
        coalesceWindowSeconds,
        flushRefractorySeconds,
        flushHardCapSeconds,
        urgentCoalesceWindowMs,
        urgentFlushRefractorySeconds
    } = wakeDispatch;
    const capMs = flushHardCapSeconds * 1000;

    return {
        now,
        urgent             : queue.some(event => isUrgentWakeEvent(event, now)),
        windowMs           : resolveCoalesceWindowMs({overrideSeconds, defaultSeconds: coalesceWindowSeconds, capMs}),
        firstQueuedAt,
        firstUrgentQueuedAt: firstUrgentQueuedAt ?? firstQueuedAt,
        lastFlushAt,
        lastUrgentFlushAt,
        refractoryMs       : flushRefractorySeconds * 1000,
        urgentWindowMs     : urgentCoalesceWindowMs,
        urgentRefractoryMs : urgentFlushRefractorySeconds * 1000,
        capMs
    }
}

/**
 * @summary Resolves arm-time flush delay for a queue that may hold fresh urgent events.
 * @param {Object}  opts Policy inputs shared across ordinary and urgent flush scheduling.
 * @param {Boolean} opts.urgent Whether the queue holds at least one fresh urgent message event.
 * @returns {Number} Timer delay in ms.
 */
export function computeQueueFlushDelayMs(opts) {
    return opts.urgent ? computeUrgentFlushDelayMs(opts) : computeFlushDelayMs(opts)
}

/**
 * @summary Resolves flush-time hold remaining for a queue that may hold fresh urgent events.
 * @param {Object}  opts Policy inputs shared across ordinary and urgent flush holds.
 * @param {Boolean} opts.urgent Whether the queue holds at least one fresh urgent message event.
 * @returns {Number} Remaining hold in ms (`0` = flush now).
 */
export function computeQueueFlushHoldMs(opts) {
    return opts.urgent ? computeUrgentFlushHoldMs(opts) : computeFlushHoldMs(opts)
}

/**
 * @summary Whether a pull route may report its pending events now. A pull route arms no timer, since
 * its seat polls, so the policy that times a push route's flush is asked at read time instead.
 *
 * {@link computeFlushDelayMs} evaluated at the newest arrival is the moment a push route's rolling
 * timer would fire; {@link computeFlushHoldMs} then applies the refractory of a delivery since. Fresh
 * high-priority arrivals take the urgent micro-window, held only by the refractory of the last digest that
 * carried an urgent event, as a push route's engine keeps the two delivery stamps apart.
 * @param {Object}   opts
 * @param {Number}   opts.now                      Current epoch ms.
 * @param {Number[]} opts.queuedAt                 Arrival times of the pending events, epoch ms.
 * @param {Number[]} [opts.urgentQueuedAt=[]]      Arrival times of the pending events {@link isUrgentWakeEvent} accepts.
 * @param {Number}   [opts.lastFlushAt=0]          Epoch ms of the route's last delivered digest (`0` = none).
 * @param {Number}   [opts.lastUrgentFlushAt=0]    Epoch ms of its last digest that carried an urgent event (`0` = none).
 * @param {Number}   opts.windowMs                 Effective window from {@link resolveCoalesceWindowMs}.
 * @param {Number}   opts.urgentWindowMs           Urgent micro-window in ms.
 * @param {Number}   opts.urgentRefractoryMs       Post-urgent refractory floor in ms.
 * @param {Number}   [opts.refractoryMs=POST_FLUSH_REFRACTORY_MS] Mechanism constant, as in {@link computeFlushHoldMs}.
 * @param {Number}   [opts.capMs=COALESCE_HARD_CAP_MS]           Mechanism constant, as in {@link computeFlushHoldMs}.
 * @returns {Boolean}
 */
export function isPullDigestDue({
    now,
    queuedAt,
    urgentQueuedAt    = [],
    lastFlushAt       = 0,
    lastUrgentFlushAt = 0,
    windowMs,
    urgentWindowMs,
    urgentRefractoryMs,
    refractoryMs   = POST_FLUSH_REFRACTORY_MS,
    capMs          = COALESCE_HARD_CAP_MS
}) {
    if (!queuedAt.length) return false;

    if (urgentQueuedAt.length) {
        const
            firstUrgentQueuedAt = Math.min(...urgentQueuedAt),
            urgent              = {windowMs, firstUrgentQueuedAt, lastUrgentFlushAt, urgentRefractoryMs, capMs},
            urgentDueAt         = firstUrgentQueuedAt + computeUrgentFlushDelayMs({...urgent, now: firstUrgentQueuedAt, urgentWindowMs});

        if (now >= urgentDueAt && computeUrgentFlushHoldMs({...urgent, now}) === 0) return true
    }

    const
        firstQueuedAt = Math.min(...queuedAt),
        lastQueuedAt  = Math.max(...queuedAt),
        ordinary      = {windowMs, firstQueuedAt, lastFlushAt, refractoryMs, capMs},
        dueAt         = lastQueuedAt + computeFlushDelayMs({...ordinary, now: lastQueuedAt});

    return now >= dueAt && computeFlushHoldMs({...ordinary, now}) === 0
}
