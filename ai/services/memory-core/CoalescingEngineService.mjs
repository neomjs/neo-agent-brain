import crypto                 from 'crypto';
import Base                   from 'neo.mjs/src/core/Base.mjs';
import WebhookDeliveryService from './WebhookDeliveryService.mjs';
import logger                 from '../../mcp/server/memory-core/logger.mjs';
import {
    computeFlushDelayMs,
    computeFlushHoldMs,
    computeUrgentFlushDelayMs,
    computeUrgentFlushHoldMs,
    isMessageWakeFresh,
    isUrgentWakeEvent,
    partitionMessageWakesByFreshness,
    partitionSupersededOpenWorkWakes,
    resolveCoalesceWindowMs
} from './wakeCoalescePolicy.mjs';

const WAKE_PRIORITY_RANKS = Object.freeze({
    low   : 0,
    normal: 1,
    high  : 2
});

/**
 * @summary Token-economy throttle / coalescing engine for the cross-harness
 * autonomous wake substrate.
 *
 * Wake events MUST NOT be 1:1 with the underlying event stream at high velocity. This
 * engine batches per-subscription events within the entrypoint-injected wake-dispatch policy,
 * overridable per subscription via `harnessTargetMetadata.coalesceWindow`, and emits a single
 * **digest** payload at window-flush time. Without this throttle,
 * broadcast bursts and Task state transition flurries cause catastrophic token burn
 * and session thrashing.
 *
 * **Layering:** consumers call `enqueue(subscription, event)` when an event matches a
 * subscription's trigger+filter spec. The engine maintains a per-subscription timer; at
 * timer fire, it builds a structured digest payload and dispatches to the channel
 * appropriate for `subscription.harnessTarget`:
 * - `mcp-notifications` → raw MCP notification emit-point for direct MCP clients
 * - `a2a-webhook` → `WebhookDeliveryService.deliver` (Shape B, already wired)
 * - `bridge-daemon` → no-op (Shape C handles its own coalescing in-process per ADR §6.3)
 * - `disabled` / `none` → no-op (subscription opted out of push)
 *
 * Shape B and the sunset-bound Shape C daemon consume the same pure rolling-window /
 * refractory / hard-cap policy module. This engine owns the in-process Shape A + Shape B
 * routing and only arms its refractory after a confirmed delivery.
 *
 * @class Neo.ai.services.memory-core.CoalescingEngineService
 * @extends Neo.core.Base
 * @singleton
 * @see learn/agentos/decisions/0002-phase3-wake-substrate-standards-alignment.md §6.4
 */

/**
 * @summary Resolves an event's recency timestamp for digest `latest` selection.
 *
 * Payload-level event times win first, one wire-contract field per event type: `sentAt`
 * (mailbox events carry the message's own send time — the recency an agent reads the
 * pointer by), `grantedAt` (permission grants carry the delivery-time stamp minted in
 * WakeSubscriptionService), `lastModifiedAt` (Task transitions carry the canonical
 * transition clock). The envelope's `emittedAt` is the fallback (numeric
 * epoch or ISO string). Returns `null` when nothing is resolvable — the caller then keeps
 * the previous last-write-wins behavior, so timestamp-less events are never re-ordered
 * by guesswork.
 *
 * @see buildWakeDigest (ai/daemons/wake/wakeDigestBuilder.mjs) — the daemon-side sibling seam for
 *      per-bucket "latest" recency; string digest vs this service's structured digest envelope.
 *      Deliberately separate implementations (spawn-only daemon entrypoint vs Neo singleton) —
 *      repair one, check the other.
 *
 * @param {Object} event Wake event envelope.
 * @returns {Number|null} Epoch ms, or null when no timestamp is resolvable.
 */
function resolveEventTimestamp(event) {
    const payload = event?.payload;

    for (const field of ['sentAt', 'grantedAt', 'lastModifiedAt']) {
        const value = payload?.[field];

        if (typeof value === 'string') {
            const ts = Date.parse(value);

            if (Number.isFinite(ts)) {
                return ts
            }
        }
    }

    const emitted = event?.emittedAt;

    if (typeof emitted === 'number' && Number.isFinite(emitted)) {
        return emitted
    }

    if (typeof emitted === 'string') {
        const ts = Date.parse(emitted);

        if (Number.isFinite(ts)) {
            return ts
        }
    }

    return null
}

class CoalescingEngineService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.memory-core.CoalescingEngineService'
         * @protected
         */
        className: 'Neo.ai.services.memory-core.CoalescingEngineService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @member {Number|null} defaultWindowSeconds=null
     * @protected
     * @summary Entrypoint-injected coalescing window for wake-digest delivery.
     */
    defaultWindowSeconds = null

    /**
     * @member {Function|null} resolveDeliveryReadState=null
     * @protected
     * @summary Entrypoint-injected `(messageId, recipient) => {readAt?}` background read-state reader.
     *
     * FAIL-SAFE, never fail-closed. When this is null — or throws — the digest renders exactly as it
     * did before read-state existed. This is the whole swarm's wake path: a reconciliation bug that
     * SUPPRESSES wakes is strictly worse than the mislabelled count it replaces, because a wrong
     * number is visible in the wake and a missing wake is visible to nobody.
     */
    resolveDeliveryReadState = null

    /**
     * @member {Function|null} resolveDeliveryHold=null
     * @protected
     * @summary Entrypoint-injected `(recipient) => Boolean`: whether a seat's digest waits in its queue.
     * Today that is the session-rotation hold (`WakeSubscriptionService#holdsWakesForRotation`): no
     * wake reaches a session that ended with a sunset handover.
     *
     * FAIL-SAFE like the read-state reader: null, a falsy answer or a throw delivers.
     */
    resolveDeliveryHold = null

    /**
     * @summary Injected durable AgentIdentity participation reader. Stale activity is not a bench.
     * @member {Function|null} resolveParticipation
     * @protected
     */
    resolveParticipation = null

    /**
     * @member {Function|null} resolveOpenWork=null
     * @protected
     * @summary Entrypoint-injected `(recipient, {now}) => openWorkSnapshot` reader for flush-time
     * open-work wake supersession. Fail-safe: null, incomplete/stale snapshots, or throws keep all wakes.
     */
    resolveOpenWork = null

    /**
     * @member {Function|null} resolveOpenP0=null
     * @protected
     * @summary Entrypoint-injected `(recipient) => Object|null` reader of the open P0 that binds a seat, see
     * {@link #openP0Of}.
     */
    resolveOpenP0 = null

    /**
     * @member {Function|null} trackJob=null
     * @protected
     * @summary Entrypoint-injected `(name, fn) => Promise` that runs a timer-fired flush as the job
     * `wake-digest-flush` (`MemoryCoreRecorderService#trackJob`), so an event-loop block inside it is named.
     * Null runs the flush as it is.
     */
    trackJob = null

    /**
     * @member {Number|null} refractoryMs=null
     * @protected
     * @summary Entrypoint-injected post-delivery refractory in milliseconds.
     */
    refractoryMs = null

    /**
     * @member {Number|null} hardCapMs=null
     * @protected
     * @summary Entrypoint-injected maximum queue age in milliseconds.
     */
    hardCapMs = null

    /**
     * @member {Number|null} urgentWindowMs=null
     * @protected
     * @summary Entrypoint-injected fixed micro-window (ms) for urgent wake coalescing.
     */
    urgentWindowMs = null

    /**
     * @member {Number|null} urgentRefractoryMs=null
     * @protected
     * @summary Entrypoint-injected minimum post-urgent-flush refractory interval in milliseconds.
     */
    urgentRefractoryMs = null

    /**
     * @member {Set<McpServer>} mcpServers
     * @protected
     */
    mcpServers = new Set()

    /**
     * Per-subscription queue + timer state.
     * Structure: `Map<subscriptionId, {queue: Object[], timer: ?TimerId, scheduledAt: ?Number, subscription: Object, firstQueuedAt: Number, lastOrdinaryQueuedAt: ?Number, firstUrgentQueuedAt: ?Number}>`
     * Populated lazily on first enqueue; cleared on flush.
     * @member {Map<String, Object>} coalesceState
     * @protected
     */
    coalesceState = new Map()

    /**
     * Last confirmed delivery time by subscription. Failed, skipped, and unknown outcomes never
     * arm the refractory because they do not prove that a turn-priced wake reached the seat.
     * @member {Map<String, Number>}
     * @protected
     */
    lastFlushAtBySub = new Map()

    /**
     * @member {Map<String, Number>} lastUrgentFlushAtBySub
     * @protected
     * @summary Last confirmed urgent digest delivery time by subscription.
     */
    lastUrgentFlushAtBySub = new Map()

    /**
     * @member {Function} nowFn
     * @protected
     * @summary Injectable epoch-ms clock seam for deterministic policy verification.
     */
    nowFn = () => Date.now()

    /**
     * @member {Function} setTimerFn
     * @protected
     * @summary Injectable timer-scheduling seam for deterministic policy verification.
     */
    setTimerFn = (fn, ms) => setTimeout(fn, ms)

    /**
     * @member {Function} clearTimerFn
     * @protected
     * @summary Injectable timer-cancellation seam for deterministic policy verification.
     */
    clearTimerFn = timer => clearTimeout(timer)

    /**
     * One active digest dispatch per subscription.
     *
     * A new event can arrive after a queue has been detached for delivery but before the
     * confirmed-delivery refractory is armed. The next flush waits on this promise so it evaluates
     * rolling/refractory/hard-cap policy against the completed outcome rather than dispatching a
     * second turn-priced wake concurrently.
     * @member {Map<String, Promise>}
     * @protected
     */
    dispatchInFlight = new Map()

    /**
     * @summary Injects the canonical AiConfig wake-dispatch leaves at the Memory Core entrypoint.
     *
     * The service deliberately does not import `AiConfig`: the Memory Core entrypoint is the
     * composition root, preventing hidden defaults from drifting across deployment topology.
     *
     * **Why the collaborator takes its OWN parameter instead of riding in `dispatchConfig`.** The
     * first argument is an `AiConfig` node — a `Neo.state.Provider` proxy, not a plain object — and
     * the caller must be able to hand it over **by reference**. Adding one more key to that bag reads
     * as harmless and forces the caller to build `{...wakeDispatch, extra}`, which is the one
     * operation the proxy cannot survive: the `get` trap resolves `override-else-inherit` up the
     * parent chain, but the `ownKeys` trap (`Provider#getTopLevelDataKeys`) enumerates **local
     * `#dataConfigs` only**. These leaves are declared on the Tier-1 root (`ai/configBase.mjs`), so
     * for the Memory Core child provider `{...wakeDispatch}` is measurably `{}` while every named
     * read still returns its number. The spread does not warn, throw, or degrade — it silently
     * substitutes an empty object, and the first symptom is a validation error naming a leaf the
     * caller can plainly see is set.
     *
     * Destructuring below is safe for exactly the same reason it is dangerous above: naming the keys
     * goes through the `get` trap. **Never add a rest element (`...rest`) to that pattern** — rest,
     * like spread, is `ownKeys`, and would reintroduce this failure from the other side.
     *
     * @param {Object} dispatchConfig The `AiConfig` wake-dispatch node. Passed by reference; never materialized.
     * @param {Number} dispatchConfig.coalesceWindowSeconds
     * @param {Number} dispatchConfig.flushRefractorySeconds
     * @param {Number} dispatchConfig.flushHardCapSeconds
     * @param {Number} dispatchConfig.urgentCoalesceWindowMs
     * @param {Number} dispatchConfig.urgentFlushRefractorySeconds
     * @param {Object}          [collaborators]                          Wiring, not configuration.
     * @param {Function|null}   [collaborators.resolveDeliveryReadState] `(messageId, recipient) => {readAt?}`
     * @param {Function|null}   [collaborators.resolveDeliveryHold]      `(recipient) => Boolean`
     * @param {Function|null}   [collaborators.resolveParticipation]     `(recipient) => String|undefined`
     * @param {Function|null}   [collaborators.resolveOpenWork]          `(recipient, {now}) => Object`
     * @param {Function|null}   [collaborators.resolveOpenP0]            `(recipient) => Object|null`
     * @param {Function|null}   [collaborators.nowFn]                    `() => Number`
     * @param {Function|null}   [collaborators.setTimerFn]               `(fn, delayMs) => TimerId`
     * @param {Function|null}   [collaborators.clearTimerFn]             `(timerId) => void`
     * @param {Function|null}   [collaborators.trackJob]                 `(name, fn) => Promise`
     */
    configure({coalesceWindowSeconds, flushRefractorySeconds, flushHardCapSeconds, urgentCoalesceWindowMs, urgentFlushRefractorySeconds} = {},
        {resolveDeliveryReadState = null, resolveDeliveryHold = null, resolveParticipation = null, resolveOpenWork = null, resolveOpenP0 = null, nowFn = null, setTimerFn = null, clearTimerFn = null, trackJob = null} = {}
    ) {
        const values = {coalesceWindowSeconds, flushRefractorySeconds, flushHardCapSeconds, urgentCoalesceWindowMs, urgentFlushRefractorySeconds};

        for (const [name, collaborator] of Object.entries({resolveDeliveryReadState, resolveDeliveryHold, resolveParticipation, resolveOpenWork, resolveOpenP0, nowFn, setTimerFn, clearTimerFn, trackJob})) {
            if (collaborator !== null && typeof collaborator !== 'function') {
                throw new Error(`CoalescingEngineService.configure requires '${name}' to be a function or null`);
            }
        }

        for (const [name, value] of Object.entries(values)) {
            if (!Number.isFinite(value) || value < 0) {
                throw new Error(`CoalescingEngineService.configure requires non-negative finite '${name}'`);
            }
        }
        if (flushHardCapSeconds === 0) {
            throw new Error("CoalescingEngineService.configure requires 'flushHardCapSeconds' greater than zero");
        }

        this.defaultWindowSeconds     = coalesceWindowSeconds;
        this.refractoryMs             = flushRefractorySeconds * 1000;
        this.hardCapMs                = flushHardCapSeconds * 1000;
        this.urgentWindowMs           = urgentCoalesceWindowMs;
        this.urgentRefractoryMs       = urgentFlushRefractorySeconds * 1000;
        this.resolveDeliveryReadState = resolveDeliveryReadState;
        this.resolveDeliveryHold      = resolveDeliveryHold;
        this.resolveParticipation     = resolveParticipation;
        this.resolveOpenWork          = resolveOpenWork;
        this.resolveOpenP0            = resolveOpenP0;
        this.nowFn                    = nowFn || (() => Date.now());
        this.setTimerFn               = setTimerFn || ((fn, ms) => setTimeout(fn, ms));
        this.clearTimerFn             = clearTimerFn || (timer => clearTimeout(timer));
        this.trackJob                 = trackJob;
    }

    /**
     * @summary Flushes a subscription from its timer, as the job `wake-digest-flush` when a host wired
     * {@link CoalescingEngineService#trackJob}. A flush a caller starts runs inside that caller's own span.
     * @protected
     * @param {String} subscriptionId
     * @returns {Promise<*>}
     */
    _flushFromTimer(subscriptionId) {
        return this.trackJob ? this.trackJob('wake-digest-flush', () => this._flush(subscriptionId)) : this._flush(subscriptionId)
    }

    /**
     * @summary Registers an MCP server instance for push notifications.
     * @description Provides the engine with the handle needed to dispatch
     * notifications (Shape A) back to the client. Should be populated at boot
     * or per-Streamable-HTTP session.
     * @param {McpServer} mcpServer
     */
    addMcpServer(mcpServer) {
        if (mcpServer) {
            this.mcpServers.add(mcpServer);
        }
    }

    /**
     * @summary Removes an MCP server instance.
     * @param {McpServer} mcpServer
     */
    removeMcpServer(mcpServer) {
        if (mcpServer) {
            this.mcpServers.delete(mcpServer);
        }
    }

    /**
     * @summary Clears all registered MCP server instances.
     */
    clearMcpServers() {
        this.mcpServers.clear();
    }

    /**
     * Enqueue an event for coalesced delivery to a subscription. Starts (or extends)
     * the per-subscription timer; on fire, the engine builds a digest and dispatches.
     *
     * @param {Object} subscription Cached WAKE_SUBSCRIPTION entry (must include `id`,
     *   `agentIdentity`, `harnessTarget`, `harnessTargetMetadata`)
     * @param {Object} event Trigger-matched event envelope (must include `eventType`,
     *   `payload`, `logId`, `eventId`)
     * @returns {void}
     */
    enqueue(subscription, event) {
        const subId = subscription.id;
        if (!subId) {
            logger.warn('[CoalescingEngine] enqueue called with subscription missing id; dropping event.');
            return;
        }

        const target = subscription.harnessTarget;
        if (target === 'disabled' || target === 'none') return;

        let   state = this.coalesceState.get(subId);
        const block = this.wakeBlockReason(subscription.agentIdentity);
        if (block === 'operator_benched') {
            if (state?.timer) this.clearTimerFn(state.timer);
            this.coalesceState.delete(subId);
            return;
        }
        if (target === 'mcp-notifications' && !block && !state) {
            void this._dispatch(subscription, event);
            return;
        }

        this._assertConfigured();

        const
            now               = this.nowFn(),
            isUrgent          = this._isUrgentQueuedEvent(subscription, event, now),
            canExtendOrdinary = this._canExtendOrdinaryWindow(subscription, event, now);

        if (!state) {
            state = {
                queue               : [event],
                queuedMeta          : new Map([[event, {queuedAt: now, canExtendOrdinary}]]),
                timer               : null,
                scheduledAt         : null,
                subscription,
                firstQueuedAt       : now,
                lastOrdinaryQueuedAt: isUrgent ? null : now,
                firstUrgentQueuedAt : isUrgent ? now : null
            };
            this.coalesceState.set(subId, state);
        } else {
            state.subscription = subscription;
            state.queue.push(event);
            state.queuedMeta ??= new Map();
            if (!state.queuedMeta.has(event)) {
                state.queuedMeta.set(event, {queuedAt: now, canExtendOrdinary});
            }

            if (isUrgent) {
                state.firstUrgentQueuedAt ??= now;
            } else if (canExtendOrdinary) {
                state.lastOrdinaryQueuedAt = now;
            } else {
                return;
            }
        }

        if (block) return this._deferWake(state);
        if (target === 'mcp-notifications') {
            void this._flush(subId);
            return;
        }
        const windowMs = this._resolveWindowMs(subscription);

        if (windowMs === 0) {
            if (state.timer) {
                this.clearTimerFn(state.timer);
                state.timer       = null;
                state.scheduledAt = null;
            }
            void this._flush(subId);
            return;
        }

        if (state.firstUrgentQueuedAt !== null) {
            const
                delayMs  = computeUrgentFlushDelayMs({
                    now,
                    windowMs,
                    firstUrgentQueuedAt: state.firstUrgentQueuedAt,
                    lastUrgentFlushAt  : this.lastUrgentFlushAtBySub.get(subId) || 0,
                    urgentWindowMs     : this.urgentWindowMs,
                    urgentRefractoryMs : this.urgentRefractoryMs,
                    capMs              : this.hardCapMs
                }),
                targetAt = now + delayMs;

            if (state.timer && state.scheduledAt !== null && targetAt >= state.scheduledAt) {
                return;
            }

            if (state.timer) {
                this.clearTimerFn(state.timer);
            }

            if (delayMs === 0) {
                state.timer       = null;
                state.scheduledAt = null;
                void this._flush(subId);
                return;
            }

            state.scheduledAt = targetAt;
            state.timer       = this.setTimerFn(() => {
                void this._flushFromTimer(subId);
            }, delayMs);
            return;
        }

        if (state.timer) this.clearTimerFn(state.timer);

        const delayMs = computeFlushDelayMs({
            now,
            windowMs,
            firstQueuedAt: state.firstQueuedAt,
            lastFlushAt  : this.lastFlushAtBySub.get(subId) || 0,
            refractoryMs : this.refractoryMs,
            capMs        : this.hardCapMs
        });

        if (delayMs === 0) {
            state.timer       = null;
            state.scheduledAt = null;
            void this._flush(subId);
            return;
        }

        state.scheduledAt = now + delayMs;
        state.timer       = this.setTimerFn(() => {
            void this._flushFromTimer(subId);
        }, delayMs);
    }

    /**
     * @summary Returns whether a queued event is Already Read according to the injected read-state resolver.
     * @protected
     * @param {Object} subscription
     * @param {Object} event
     * @returns {Boolean}
     */
    _isCommittedReadEvent(subscription, event) {
        if (event?.eventType !== 'wake/sent_to_me') return false;
        if (!this.resolveDeliveryReadState || !subscription?.agentIdentity) return false;

        const messageId = event.payload?.messageId;

        if (!messageId) return false;

        try {
            return Boolean(this.resolveDeliveryReadState(messageId, subscription.agentIdentity)?.readAt)
        } catch (error) {
            logger.warn?.(`[CoalescingEngine] read-state lookup failed for ${messageId}; rendering as unread: ${error.message}`);
            return false
        }
    }

    /**
     * @summary Returns whether an incoming event qualifies for urgent coalescing/refractory bypass.
     * @protected
     * @param {Object} subscription
     * @param {Object} event
     * @param {Number} now
     * @returns {Boolean}
     */
    _isUrgentQueuedEvent(subscription, event, now) {
        if (!isUrgentWakeEvent(event, now)) return false;

        return !this._isCommittedReadEvent(subscription, event)
    }

    /**
     * @summary Returns whether an incoming event may roll forward an existing ordinary debounce window.
     * @protected
     * @param {Object} subscription
     * @param {Object} event
     * @param {Number} now
     * @returns {Boolean}
     */
    _canExtendOrdinaryWindow(subscription, event, now) {
        if (event?.eventType !== 'wake/sent_to_me') return true;
        if (!isMessageWakeFresh({sentAt: event.payload?.sentAt, now})) return false;

        return !this._isCommittedReadEvent(subscription, event)
    }

    /**
     * Force-flush all subscriptions immediately. Used for graceful shutdown + tests.
     * @returns {Promise<void>}
     */
    async flushAll() {
        const ids = Array.from(this.coalesceState.keys());
        await Promise.all(ids.map(id => this._flush(id, {force: true})));
    }

    /**
     * Clear all per-subscription state without dispatching. Used for tests.
     * @returns {void}
     */
    clearAll() {
        for (const state of this.coalesceState.values()) {
            if (state.timer) this.clearTimerFn(state.timer);
        }
        this.coalesceState.clear();
        this.lastFlushAtBySub.clear();
        this.lastUrgentFlushAtBySub.clear();
    }

    /**
     * @summary Returns a read-only array snapshot of message entries currently queued in coalescing/refractory policy.
     * @param {Number} [now=this.nowFn()] Epoch ms used to evaluate per-event urgent policy eligibility.
     * @returns {Array<{messageId: String, subscriptionId: String, firstQueuedAt: String|null, sentAt: String|null, priority: String, urgent: Boolean}>}
     */
    getPendingPolicySnapshot(now = this.nowFn()) {
        const snapshot = [];

        for (const [subscriptionId, state] of this.coalesceState.entries()) {
            const firstQueuedIso = Number.isFinite(state.firstQueuedAt)
                ? new Date(state.firstQueuedAt).toISOString()
                : null;

            for (const event of state.queue) {
                if (event?.eventType !== 'wake/sent_to_me') continue;
                const messageId = event.sourceEventId || event.payload?.messageId;
                if (typeof messageId !== 'string' || !messageId) continue;

                snapshot.push({
                    messageId,
                    subscriptionId,
                    firstQueuedAt: firstQueuedIso,
                    sentAt       : typeof event.payload?.sentAt === 'string' ? event.payload.sentAt : null,
                    priority     : typeof event.payload?.priority === 'string' ? event.payload.priority : 'normal',
                    urgent       : this._isUrgentQueuedEvent(state.subscription, event, now)
                });
            }
        }

        return snapshot
    }

    /**
     * @summary Checks the current operator decision for push, retry and pull. A missing node
     * is eligible. A failed read cannot authorize delivery, unlike the courtesy hold below.
     * @param {String} identity Canonical recipient.
     * @returns {'operator_benched'|'participation_unavailable'|null}
     */
    wakeBlockReason(identity) {
        try {
            return this.resolveParticipation?.(identity) === 'operator_benched' ? 'operator_benched' : null;
        } catch (error) {
            logger.warn(`[CoalescingEngine] Cannot read participation for ${identity}, deferring wake: ${error.message}`);
            return 'participation_unavailable';
        }
    }

    /**
     * @summary Rechecks a held queue at the hard cap. Preserve a timer already armed by new arrivals.
     * @param {Object} state Pending coalescer state.
     * @protected
     */
    _deferWake(state) {
        if (state.timer) return;
        state.scheduledAt = this.nowFn() + this.hardCapMs;
        state.timer = this.setTimerFn(() => {
            void this._flushFromTimer(state.subscription.id);
        }, this.hardCapMs);
    }

    /**
     * @summary Whether the courtesy hold keeps a digest queued after participation admission. A hold that
     * throws delivers: a withheld wake must never be the cost of an unreadable hold.
     * @param {Object} subscription
     * @returns {Boolean}
     * @protected
     */
    _holdsDelivery(subscription) {
        if (!this.resolveDeliveryHold || !subscription.agentIdentity) return false;

        try {
            return this.resolveDeliveryHold(subscription.agentIdentity) === true
        } catch (error) {
            logger.warn(`[CoalescingEngine] the delivery hold for ${subscription.id} could not be read, so it delivers: ${error.message}`);
            return false
        }
    }

    /**
     * Resolves the effective coalescing window in milliseconds for a subscription.
     * Reads `harnessTargetMetadata.coalesceWindow` (seconds), falls back to default,
     * clamps to [0, maxWindowSeconds].
     *
     * @protected
     * @param {Object} subscription
     * @returns {Number} window in milliseconds (0 = immediate-flush)
     */
    _resolveWindowMs(subscription) {
        this._assertConfigured();

        const meta = subscription.harnessTargetMetadata || {};
        return resolveCoalesceWindowMs({
            overrideSeconds: meta.coalesceWindow,
            defaultSeconds : this.defaultWindowSeconds,
            capMs          : this.hardCapMs
        });
    }

    /**
     * @summary Fails loudly when the Memory Core entrypoint did not inject canonical wake policy.
     * @protected
     */
    _assertConfigured() {
        if (![this.defaultWindowSeconds, this.refractoryMs, this.hardCapMs, this.urgentWindowMs, this.urgentRefractoryMs].every(Number.isFinite)) {
            throw new Error('CoalescingEngineService is not configured by the Memory Core entrypoint');
        }
    }

    /**
     * @summary Recheck queued work before dispatch. A bench retires the push without touching
     * mail. An unavailable participation read always retains and re-arms, even on forced flush.
     *
     * @protected
     * @param {String} subscriptionId
     * @param {Object} [options]
     * @param {Boolean} [options.force=false] Skip timing delays during shutdown or tests.
     * @returns {Promise<void>}
     */
    async _flush(subscriptionId, {force = false} = {}) {
        const state = this.coalesceState.get(subscriptionId);
        if (!state || state.queue.length === 0) {
            this.coalesceState.delete(subscriptionId);
            return;
        }

        const activeDispatch = this.dispatchInFlight.get(subscriptionId);
        if (activeDispatch) {
            if (state.timer) {
                this.clearTimerFn(state.timer);
                state.timer       = null;
                state.scheduledAt = null;
            }
            if (await activeDispatch === 'deferred') return;
            return this._flush(subscriptionId, {force});
        }

        const {queue, subscription} = state;
        if (state.timer) {
            this.clearTimerFn(state.timer);
            state.timer       = null;
            state.scheduledAt = null;
        }

        const block = this.wakeBlockReason(subscription.agentIdentity);
        if (block === 'operator_benched') {
            this.coalesceState.delete(subscriptionId);
            return;
        }
        if (block) return this._deferWake(state);

        // A held seat keeps its queue, and the flush is tried again at the hard cap. On release the
        // read-state reconciliation below drops what a fresh session read meanwhile. A forced flush
        // leaves the queue as well: the messages stay unread in the mailbox either way.
        if (subscription.harnessTarget !== 'mcp-notifications' && this._holdsDelivery(subscription)) {
            if (!force) this._deferWake(state);
            return;
        }

        const now = this.nowFn();

        // Canonical mailbox-age admission, applied BEFORE any digest field is derived — the Shape
        // A/B twin of the daemon's flush-time gate. A replayed GraphLog `DELIVERED_TO` edge
        // re-surfaces an old unread MESSAGE as a fresh delta; without this gate the digest counts
        // it, names it `latest`, and lets a dead lane's HIGH priority spoof an interruption — a
        // replayed lane-claim is the highest-cost shape, since it points one peer at another over
        // territory both already hold correctly. Mailbox state stays untouched — old unread mail
        // remains listable; it simply cannot manufacture live interruption urgency.
        const ageAdmitted = this._partitionExpiredMessageWakes(subscription, queue, now);

        if (ageAdmitted.length === 0) {
            // Every queued message event was past the admission horizon (or carried no verifiable
            // `sentAt` — fail-closed, daemon-symmetric): consume the queue WITHOUT dispatching a
            // zero-event wake. No `lastFlushAtBySub` arming — nothing was delivered, so no
            // refractory may be claimed.
            this.coalesceState.delete(subscriptionId);
            return;
        }

        // Reconcile read-state before the digest exists, for the same reason freshness lives above:
        // every outer field and rendered bucket must describe ONE admitted event set. The prior
        // implementation skipped committed-read messages only while incrementing buckets, then
        // derived `totalEvents`, source ids, digest identity, and the tail `logId` from the original
        // queue — producing a turn-priced `[WAKE] … 1 events` header with zero detail when a message
        // was read inside the coalescing window.
        const {events: readSurviving, unopenableEvents} = this._reconcileMessageWakeReadState(subscription, ageAdmitted);

        if (readSurviving.length === 0) {
            // A committed read is user authority, not a delivery failure. Consume the queue without
            // dispatch/retry/refractory; the durable mailbox state is already the receipt.
            this.coalesceState.delete(subscriptionId);
            return;
        }

        // Read once: the same answer decides which wakes the P0 holds back and how the digest ends.
        const
            p0        = this.openP0Of(subscription.agentIdentity),
            surviving = this._reconcileSupersededOpenWorkWakes(subscription, readSurviving, now, p0);

        if (surviving.length === 0) {
            this.coalesceState.delete(subscriptionId);
            return;
        }

        if (subscription.harnessTarget === 'mcp-notifications') {
            this.coalesceState.delete(subscriptionId);
            await Promise.all(surviving.map(event => this._dispatch(subscription, event)));
            return;
        }

        const
            {
                firstQueuedAt       : effectiveFirstQueuedAt,
                lastOrdinaryQueuedAt: effectiveLastOrdinaryAt,
                firstUrgentQueuedAt : effectiveFirstUrgentQueuedAt,
                hasSurvivingUrgent
            } = this._deriveSurvivingTiming(state, surviving, unopenableEvents, now, surviving.length < queue.length);

        if (!force) {
            const windowMs = this._resolveWindowMs(subscription);
            let   holdMs   = 0;

            if (hasSurvivingUrgent) {
                holdMs = computeUrgentFlushHoldMs({
                    now,
                    windowMs,
                    firstUrgentQueuedAt: effectiveFirstUrgentQueuedAt ?? effectiveFirstQueuedAt,
                    lastUrgentFlushAt  : this.lastUrgentFlushAtBySub.get(subscriptionId) || 0,
                    urgentRefractoryMs : this.urgentRefractoryMs,
                    capMs              : this.hardCapMs
                });
            } else {
                const
                    debounceRemaining = windowMs === 0 ? 0 : Math.max(0, (effectiveLastOrdinaryAt + windowMs) - now),
                    refractoryHold    = computeFlushHoldMs({
                        now,
                        windowMs,
                        firstQueuedAt: effectiveFirstQueuedAt,
                        lastFlushAt  : this.lastFlushAtBySub.get(subscriptionId) || 0,
                        refractoryMs : this.refractoryMs,
                        capMs        : this.hardCapMs
                    }),
                    capRemaining      = windowMs === 0 ? 0 : Math.max(0, (effectiveFirstQueuedAt + this.hardCapMs) - now);

                holdMs = Math.min(Math.max(debounceRemaining, refractoryHold), capRemaining);
            }

            if (holdMs > 0) {
                state.queue                = surviving;
                state.firstQueuedAt        = effectiveFirstQueuedAt;
                state.lastOrdinaryQueuedAt = hasSurvivingUrgent ? null : effectiveLastOrdinaryAt;
                state.firstUrgentQueuedAt  = effectiveFirstUrgentQueuedAt;

                if (state.queuedMeta) {
                    const survivingSet = new Set(surviving);
                    for (const evt of state.queuedMeta.keys()) {
                        if (!survivingSet.has(evt)) state.queuedMeta.delete(evt);
                    }
                }

                state.scheduledAt = now + holdMs;
                state.timer       = this.setTimerFn(() => {
                    void this._flushFromTimer(subscriptionId);
                }, holdMs);
                return;
            }
        }

        this.coalesceState.delete(subscriptionId);

        const
            digest          = this._buildDigestEnvelope(subscription, surviving, effectiveFirstQueuedAt, {
                unopenableEvents,
                now,
                p0,
                urgent: hasSurvivingUrgent
            }),
            dispatchPromise = this._dispatch(subscription, digest)
            .then(outcome => {
                if (outcome === 'deferred') {
                    // New events may have arrived while the webhook was backing off. Keep their
                    // timer and route, and prepend the older work before the next reconciliation.
                    const next = this.coalesceState.get(subscriptionId);
                    if (next) {
                        next.queue = surviving.concat(next.queue);
                        next.queuedMeta = new Map([...state.queuedMeta, ...next.queuedMeta]);
                        next.firstQueuedAt = effectiveFirstQueuedAt;
                        next.firstUrgentQueuedAt = effectiveFirstUrgentQueuedAt ?? next.firstUrgentQueuedAt;
                    } else {
                        state.queue = surviving;
                        state.firstQueuedAt = effectiveFirstQueuedAt;
                        state.firstUrgentQueuedAt = effectiveFirstUrgentQueuedAt;
                        state.lastOrdinaryQueuedAt = effectiveLastOrdinaryAt;
                        this.coalesceState.set(subscriptionId, state);
                    }
                    this._deferWake(next ?? state);
                } else if (outcome === 'delivered') {
                    const settledAt = this.nowFn();
                    this.lastFlushAtBySub.set(subscriptionId, settledAt);
                    if (hasSurvivingUrgent) {
                        this.lastUrgentFlushAtBySub.set(subscriptionId, settledAt);
                    }
                }
                return outcome;
            })
            .finally(() => {
                if (this.dispatchInFlight.get(subscriptionId) === dispatchPromise) {
                    this.dispatchInFlight.delete(subscriptionId);
                }
            });

        this.dispatchInFlight.set(subscriptionId, dispatchPromise);
        await dispatchPromise;
    }

    /**
     * @summary Drops expired `wake/sent_to_me` events before ANY digest field is derived.
     *
     * Only message events are age-gated — task transitions, permission grants, and heartbeat pulses
     * carry their own clocks and contracts and pass through untouched. The partition itself is the
     * shared policy in `wakeCoalescePolicy.mjs` (one admission pass for daemon + engine, so the two
     * producers cannot drift); this wrapper only routes the mixed queue through it while preserving
     * arrival order, and emits bounded observability — count and oldest age, never mailbox content.
     *
     * Because the filter runs ahead of `_buildDigestEnvelope`, `totalEvents`, `sourceEventIds`, the
     * digest identity hash, `logId`, every bucket `count` / `latest`, and `highestPriority` all
     * describe the SAME surviving read: the preview can never name a message outside the set the
     * count describes.
     *
     * @protected
     * @param {Object}   subscription Owning cached subscription (observability only).
     * @param {Object[]} events       Raw queued wake-event envelopes, in arrival order.
     * @param {Number}   [now=this.nowFn()] Current epoch ms.
     * @returns {Object[]} Surviving envelopes in arrival order (the SAME array when nothing expired).
     */
    _partitionExpiredMessageWakes(subscription, events, now = this.nowFn()) {
        const messageEvents = events.filter(event => event?.eventType === 'wake/sent_to_me');

        if (messageEvents.length === 0) return events;

        const {suppressed, oldestAgeMs} = partitionMessageWakesByFreshness(messageEvents, now);

        if (suppressed.length === 0) return events;

        logger.info(`[CoalescingEngine] Suppressed ${suppressed.length} stale/invalid message wake event(s) for ` +
            `${subscription.agentIdentity || subscription.id} at flush; oldestAgeMs=${oldestAgeMs ?? 'unknown'}.`);

        const suppressedSet = new Set(suppressed);

        return events.filter(event => !suppressedSet.has(event))
    }

    /**
     * @summary Reconciles queued MESSAGE wakes against committed recipient read-state before digest construction.
     *
     * Four outcomes stay deliberately distinct:
     *
     * - `{readAt}` — committed user action; remove the event from every digest field.
     * - `{missing: true}` — a positive no-row finding; keep the queued fact/count but disqualify it
     *   from `latest`, preserving the existing openability contract.
     * - `{}` / no resolver — graph state is UNKNOWN; keep the event fail-safe.
     * - resolver throw — keep the event and warn; a visible extra wake is safer than a missing one.
     *
     * The pass is synchronous and its result feeds `_buildDigestEnvelope` immediately, so read-state
     * cannot be consulted once for aggregate identity and again for rendered buckets. Suppression
     * telemetry names only count + recipient/subscription; mailbox content never enters the log.
     *
     * @protected
     * @param {Object}   subscription Owning cached subscription.
     * @param {Object[]} events       Age-admitted queued wake envelopes.
     * @returns {{events: Object[], unopenableEvents: Set<Object>}} One surviving set plus the
     * positively-missing events that may count but cannot become a `latest` pointer.
     */
    _reconcileMessageWakeReadState(subscription, events) {
        const unopenableEvents = new Set();

        if (!this.resolveDeliveryReadState || !subscription.agentIdentity) {
            return {events, unopenableEvents}
        }

        const suppressed = new Set();

        for (const event of events) {
            if (event?.eventType !== 'wake/sent_to_me') continue;

            const messageId = event.payload?.messageId;

            if (!messageId) continue;

            let state = null;

            try {
                state = this.resolveDeliveryReadState(messageId, subscription.agentIdentity)
            } catch (error) {
                logger.warn?.(`[CoalescingEngine] read-state lookup failed for ${messageId}; rendering as unread: ${error.message}`);
                continue
            }

            if (state?.readAt) {
                suppressed.add(event)
            } else if (state?.missing === true) {
                unopenableEvents.add(event)
            }
        }

        if (suppressed.size === 0) return {events, unopenableEvents};

        logger.info(`[CoalescingEngine] Suppressed ${suppressed.size} already-read message wake event(s) for ` +
            `${subscription.agentIdentity || subscription.id} at flush.`);

        return {
            events: events.filter(event => !suppressed.has(event)),
            unopenableEvents
        }
    }

    /**
     * @summary Derives effective queue timing anchors from the surviving event set after flush-time
     * admission/suppression passes so a dropped leading event cannot force surviving events to flush
     * on an expired deadline.
     * @protected
     * @param {Object}      state            Per-subscription coalescing state.
     * @param {Object[]}    surviving        Surviving wake envelopes in arrival order.
     * @param {Set<Object>} unopenableEvents Positively-missing MESSAGE events.
     * @param {Number}      now              Current epoch ms.
     * @param {Boolean}     pruned           Whether at least one queued event was dropped before delivery.
     * @returns {{firstQueuedAt: Number, lastOrdinaryQueuedAt: Number, firstUrgentQueuedAt: Number|null, hasSurvivingUrgent: Boolean}}
     */
    _deriveSurvivingTiming(state, surviving, unopenableEvents, now, pruned) {
        const hasSurvivingUrgent = surviving.some(evt => !unopenableEvents.has(evt) && isUrgentWakeEvent(evt, now));

        if (!pruned || !state.queuedMeta) {
            return {
                firstQueuedAt       : state.firstQueuedAt,
                lastOrdinaryQueuedAt: state.lastOrdinaryQueuedAt ?? state.firstQueuedAt,
                firstUrgentQueuedAt : hasSurvivingUrgent ? (state.firstUrgentQueuedAt ?? state.firstQueuedAt) : null,
                hasSurvivingUrgent
            }
        }

        let minQueuedAt   = Infinity,
            maxOrdinaryAt = -Infinity,
            minUrgentAt   = Infinity;

        for (const evt of surviving) {
            const
                meta     = state.queuedMeta.get(evt),
                queuedAt = meta?.queuedAt ?? state.firstQueuedAt;

            if (queuedAt < minQueuedAt) minQueuedAt = queuedAt;

            if (!unopenableEvents.has(evt) && isUrgentWakeEvent(evt, now)) {
                if (queuedAt < minUrgentAt) minUrgentAt = queuedAt;
            } else if (meta?.canExtendOrdinary !== false && queuedAt > maxOrdinaryAt) {
                maxOrdinaryAt = queuedAt;
            }
        }

        const firstQueuedAt = Number.isFinite(minQueuedAt) ? minQueuedAt : state.firstQueuedAt;

        return {
            firstQueuedAt,
            lastOrdinaryQueuedAt: Number.isFinite(maxOrdinaryAt) ? maxOrdinaryAt : firstQueuedAt,
            firstUrgentQueuedAt : Number.isFinite(minUrgentAt) ? minUrgentAt : null,
            hasSurvivingUrgent
        }
    }

    /**
     * @summary The open P0 that binds a seat, as its wakes need it, or `null`. Push and poll read it here. A reader that
     * fails costs no wake, and the row's text reaches no log.
     * @param {String} identity The seat, `@<handle>`.
     * @returns {{id: String, item: String, scope: String[]}|null}
     */
    openP0Of(identity) {
        try {
            const row = identity ? this.resolveOpenP0?.(identity) : null;

            return row ? {id: row.id, item: row.item, scope: Array.isArray(row.scope) ? row.scope : []} : null
        } catch {
            logger.warn?.(`[CoalescingEngine] the open P0 of ${identity} could not be read; its wakes stay as they are.`);
            return null
        }
    }

    /**
     * @summary Drops queued open-work wakes provably superseded by a strictly newer, complete
     * `openWorkCopyStore` snapshot, and those an open P0 holds back. Fail-safe on missing reader, partial/stale
     * snapshot, or throw: without a snapshot nothing is superseded, and the P0 still holds what is the seat's own by kind.
     * @protected
     * @param {Object}      subscription Owning cached subscription.
     * @param {Object[]}    events       Surviving wake envelopes after age and read-state passes.
     * @param {Number}      [now=this.nowFn()] Current epoch ms.
     * @param {Object|null} [p0=null]    This flush's {@link #openP0Of}.
     * @returns {Object[]} Surviving envelopes in arrival order.
     */
    _reconcileSupersededOpenWorkWakes(subscription, events, now = this.nowFn(), p0 = null) {
        if (!this.resolveOpenWork && !p0 || !subscription.agentIdentity) return events;
        if (!events.some(event => event?.eventType === 'wake/sent_to_me' && event.payload?.openWork)) return events;

        let openWork = null;

        try {
            openWork = this.resolveOpenWork?.(subscription.agentIdentity, {now}) ?? null
        } catch (error) {
            logger.warn?.(`[CoalescingEngine] open-work lookup failed for ${subscription.agentIdentity}; no queued wake counts as superseded: ${error.message}`)
        }

        const {eligible, suppressed} = partitionSupersededOpenWorkWakes(events, openWork, p0);

        if (suppressed.length === 0) return events;

        logger.info(`[CoalescingEngine] Suppressed ${suppressed.length} superseded or held open-work wake event(s) for ` +
            `${subscription.agentIdentity || subscription.id} at flush.`);

        return eligible
    }

    /**
     * @summary Builds one push digest per subscription. Replayed messages count once in first-seen
     * order. All admitted observations still inform priority, recency and the trailing log cursor.
     *
     * Each bucket's `latest` resolves by the truest clock its payload carries:
     * `sent_to_me` by the message's `sentAt`, `permission_granted` by the delivery-time
     * `grantedAt`, `task_state_changed` by the transition clock `lastModifiedAt` — true
     * event times, so an out-of-order queue (replay batch, restart re-walk, multi-source
     * evaluation) cannot point `latest` at a stale event while a newer one is present.
     * `heartbeat_pulse` carries no payload clock and resolves by the envelope's
     * `emittedAt` (wrap/arrival time, which tracks position under in-order arrival);
     * timestamp-less payloads keep last-write-wins. The pointer is what agents use to
     * decide whether a wake is worth acting on, so each bucket claims only the recency
     * its own wire contract can prove.
     *
     * @protected
     * @param {Object} subscription
     * @param {Object[]} events Queued event envelopes
     * @param {Number} firstQueuedAt Epoch ms when the first event in this window was enqueued
     * @param {Object} [options]
     * @param {Set<Object>} [options.unopenableEvents] Positively-missing MESSAGE events which count
     * but cannot become the `latest` pointer.
     * @param {Number} [options.now] Epoch ms when the digest is emitted.
     * @param {Object|null} [options.p0] The open P0 that binds the seat ({@link #openP0Of}).
     * @param {Boolean} [options.urgent] Explicit surviving urgency verdict.
     * @returns {Object} Digest envelope
     */
    _buildDigestEnvelope(subscription, events, firstQueuedAt, {unopenableEvents = new Set(), now = this.nowFn(), p0 = null, urgent} = {}) {
        const breakdown = {
            sent_to_me        : {count: 0, latest: null, latestTs: null, highestPriority: 'normal'},
            task_state_changed: {count: 0, latest: null, latestTs: null},
            permission_granted: {count: 0, latest: null, latestTs: null},
            heartbeat_pulse   : {count: 0, latest: null, latestTs: null, sources: {}}
        };

        const bucketOf = {
            'wake/sent_to_me'        : 'sent_to_me',
            'wake/task_state_changed': 'task_state_changed',
            'wake/permission_granted': 'permission_granted',
            'wake/heartbeat_pulse'   : 'heartbeat_pulse'
        };

        let earliestSentAt     = null,
            earliestSentAtMs   = null,
            latestUrgentSentAt = null,
            latestUrgentMs     = null;
        const
            messageSentAt  = Object.create(null),
            seenMessages   = new Set(),
            sourceEventIds = [];

        for (const evt of events) {
            const
                bucketKey  = bucketOf[evt.eventType],
                sourceId   = this._getSourceEventId(evt),
                messageId  = bucketKey === 'sent_to_me' ? evt.payload?.messageId : null,
                identified = typeof messageId === 'string' && messageId.trim() !== '',
                repeated   = identified && seenMessages.has(sourceId);

            if (!repeated) sourceEventIds.push(sourceId);
            if (identified) seenMessages.add(sourceId);

            if (!bucketKey) {
                continue
            }

            const bucket = breakdown[bucketKey];

            if (!repeated) bucket.count++;

            const ts = resolveEventTimestamp(evt);

            // Recency wins over position; a timestamp-less candidate keeps last-write-wins. An
            // unopenable event is disqualified from the pointer only — it has already been counted.
            if (!unopenableEvents.has(evt) && (bucket.latest === null || ts === null || ts >= bucket.latestTs)) {
                bucket.latest   = evt.payload;
                bucket.latestTs = ts ?? bucket.latestTs;
            }

            // Every pulse counted by its pulse-id prefix (`<source>.<payload>`), so the receiver's
            // active-session skip can tell an idle-out reminder from a GitHub notification riding
            // the same transport — the `latest` pointer alone hides a content pulse coalesced behind
            // a newer idle pulse. A pulse without a prefix counts as `unknown`.
            if (bucketKey === 'heartbeat_pulse') {
                const pulseId = String(evt.payload?.pulseId ?? ''),
                      source  = pulseId.includes('.') ? pulseId.slice(0, pulseId.indexOf('.')) : 'unknown';

                bucket.sources[source] = (bucket.sources[source] || 0) + 1;
            }

            if (bucketKey === 'sent_to_me') {
                const priority = Object.hasOwn(WAKE_PRIORITY_RANKS, evt.payload?.priority)
                    ? evt.payload.priority
                    : 'normal';

                if (WAKE_PRIORITY_RANKS[priority] > WAKE_PRIORITY_RANKS[bucket.highestPriority]) {
                    bucket.highestPriority = priority;
                }

                const sentAt = evt.payload?.sentAt;

                if (typeof sentAt === 'string') {
                    const sentMs = Date.parse(sentAt);

                    if (Number.isFinite(sentMs)) {
                        if (sourceId && sourceId !== 'unknown') {
                            messageSentAt[sourceId] = sentAt;
                        }
                        if (earliestSentAtMs === null || sentMs < earliestSentAtMs) {
                            earliestSentAtMs = sentMs;
                            earliestSentAt   = sentAt;
                        }
                        if (!unopenableEvents.has(evt) && isUrgentWakeEvent(evt, now) &&
                            (latestUrgentMs === null || sentMs >= latestUrgentMs)
                        ) {
                            latestUrgentMs     = sentMs;
                            latestUrgentSentAt = sentAt;
                        }
                    }
                }
            }
        }

        const
            emittedAt      = new Date(now),
            isUrgent       = urgent ?? events.some(evt => !unopenableEvents.has(evt) && isUrgentWakeEvent(evt, now)),
            eventId        = `wake-digest:${crypto
                .createHash('sha256')
                .update(JSON.stringify([subscription.id, sourceEventIds]))
                .digest('hex')}`;

        return {
            schemaVersion : '1.0',
            eventType     : 'wake/digest',
            eventId,
            logId         : events[events.length - 1]?.logId,
            agentIdentity : subscription.agentIdentity,
            subscriptionId: subscription.id,
            payload       : {
                totalEvents  : sourceEventIds.length,
                breakdown,
                sourceEventIds,
                windowMs     : Number.isFinite(firstQueuedAt) ? Math.max(0, emittedAt.getTime() - firstQueuedAt) : 0,
                firstQueuedAt: Number.isFinite(firstQueuedAt) ? new Date(firstQueuedAt).toISOString() : emittedAt.toISOString(),
                urgent       : Boolean(isUrgent),
                ...(p0 ? {p0: {id: p0.id, item: p0.item}} : {}),
                ...(Object.keys(messageSentAt).length > 0 ? {messageSentAt} : {}),
                ...(earliestSentAt ? {earliestSentAt} : {}),
                ...(latestUrgentSentAt ? {latestUrgentSentAt} : {})
            },
            emittedAt: emittedAt.toISOString()
        };
    }

    /**
     * @summary Resolves the stable source identity used for digest retry/dedupe.
     *
     * Typed GraphLog rows already expose `sourceEventId`; mailbox and heartbeat events expose
     * their canonical domain ids in payload. The generated envelope id is the final fallback.
     *
     * @param {Object} event Wake event envelope.
     * @returns {String}
     * @protected
     */
    _getSourceEventId(event) {
        const payload = event?.payload || {};

        return String(
            event?.sourceEventId
            || payload.messageId
            || payload.taskId
            || payload.permissionId
            || payload.pulseId
            || event?.eventId
            || 'unknown'
        );
    }

    /**
     * @summary Dispatches a webhook digest or a raw MCP event after participation admission.
     *
     * @protected
     * @param {Object} subscription
     * @param {Object} envelope Raw event for MCP, digest for webhook delivery.
     * @returns {Promise<'delivered'|'skipped'|'deferred'|'failed'>}
     */
    async _dispatch(subscription, envelope) {
        const target = subscription.harnessTarget;

        if (target === 'a2a-webhook') {
            const subscriptionForDelivery = {
                id        : subscription.id,
                properties: {
                    harnessTargetMetadata: subscription.harnessTargetMetadata || {}
                }
            };
            try {
                return await WebhookDeliveryService.deliver(subscriptionForDelivery, envelope,
                    () => this.wakeBlockReason(subscription.agentIdentity));
            } catch (e) {
                logger.error(`[CoalescingEngine] WebhookDeliveryService.deliver failed for ${subscription.id}: ${e.message}`);
                return 'failed';
            }
        }

        if (target === 'mcp-notifications') {
            if (this.mcpServers.size === 0) {
                logger.warn(`[CoalescingEngine] mcp-notifications event dropped — no mcpServers registered: ${subscription.id}`);
                return 'skipped';
            }

            let delivered = false;
            for (const server of this.mcpServers) {
                try {
                    await server.notification({
                        method: 'notifications/message',
                        params: envelope
                    });
                    delivered = true;
                } catch (e) {
                    logger.error(`[CoalescingEngine] mcp-notifications dispatch failed for ${subscription.id} on server: ${e.message}`);
                }
            }
            return delivered ? 'delivered' : 'failed';
        }

        if (target === 'bridge-daemon' || target === 'disabled' || target === 'none') {
            // Wake daemon coalesces in-process per ADR §6.3 (out-of-process consumer).
            // disabled/none subscriptions opted out of push; heartbeat polling covers
            // them per ADR §6.5 (Heartbeat-Bypass Detection).
            return 'skipped';
        }

        logger.warn(`[CoalescingEngine] Unknown harnessTarget '${target}' for ${subscription.id}, dropping event.`);
        return 'skipped';
    }
}

export default Neo.setupClass(CoalescingEngineService);
