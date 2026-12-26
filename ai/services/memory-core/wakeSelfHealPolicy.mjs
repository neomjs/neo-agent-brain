import {WITHDRAWAL_PROVENANCE} from './wakeSubscriptionStatusPolicy.mjs';

/**
 * @module ai/services/memory-core/wakeSelfHealPolicy
 * @summary Pure detector, failure-class classifier, persisted anti-thrash gate, owner-scoped
 * Class 2 admission gate, two-state receipt evaluator (`dispatch-restored` vs `agent-resumed`),
 * cross-family reachable peer selector, and `[wake-repair]` task payload builder for wake-plane
 * self-healing.
 *
 * Pure by construction (no I/O, no `Neo`, no `AiConfig` imports): every threshold is passed by
 * the AiConfig-consuming service boundary so every acceptance criterion is unit-testable with zero
 * global config mutation and zero daemon dependencies.
 */

/**
 * Measured wake delivery failure classes.
 * Only Classes 1 and 2 are in {@link SAFE_AUTOMATED_CLASSES}; Classes 3–6 and `unclassified`
 * route to a reachable cross-family peer (or directly to the operator for Class 4).
 * @type {Readonly<Object<String, String>>}
 */
export const WAKE_FAILURE_CLASSES = Object.freeze({
    DAEMON_DEADLOCK      : 'class-1-daemon-deadlock',
    ROUTE_WITHDRAWN      : 'class-2-route-withdrawn',
    OSASCRIPT_FOCUS_LOST : 'class-3-osascript-focus-lost',
    ACCESSIBILITY_CONSENT: 'class-4-accessibility-consent',
    ENVELOPE_SCHEMA      : 'class-5-envelope-schema',
    SYSTEM_EVENTS_STUCK  : 'class-6-system-events-stuck',
    UNCLASSIFIED         : 'unclassified'
});

/**
 * The closed set of measured-safe automated recovery classes.
 * @type {ReadonlySet<String>}
 */
export const SAFE_AUTOMATED_CLASSES = Object.freeze(new Set([
    WAKE_FAILURE_CLASSES.DAEMON_DEADLOCK,
    WAKE_FAILURE_CLASSES.ROUTE_WITHDRAWN
]));

/**
 * Two-state recovery receipt vocabulary (plus intermediate/failure states).
 * `dispatch-restored` proves only that a real receiver `delivered` dispatch landed after the action;
 * `agent-resumed` is the ONLY healed state and requires the seat's own post-dispatch
 * `record_turn_presence` or `add_memory` acknowledgement.
 * @type {Readonly<Object<String, String>>}
 */
export const RECEIPT_STATES = Object.freeze({
    AWAITING_DISPATCH: 'awaiting-dispatch',
    DISPATCH_RESTORED: 'dispatch-restored',
    AGENT_RESUMED    : 'agent-resumed',
    RECEIPT_FAILED   : 'receipt-failed'
});

/**
 * Class-keyed repair recipes attached to routed `[wake-repair]` tasks and operator escalations.
 * Every recipe states owner-scope boundaries explicitly so a repair recipient never acts outside
 * its authority over the route owner's decisions.
 * @type {Readonly<Object<String, String>>}
 */
export const REPAIR_RECIPES = Object.freeze({
    [WAKE_FAILURE_CLASSES.DAEMON_DEADLOCK]:
        'Class 1 (daemon deadlock / uv__threadpool_cleanup): inspect `com.neomjs.agent-os-wake` PID via `launchctl list com.neomjs.agent-os-wake`, send `SIGKILL` so launchd respawns a fresh receiver, and verify a real `delivered` dispatch plus seat turn/memory resumption. Do not mutate another seat\'s subscription.',
    [WAKE_FAILURE_CLASSES.ROUTE_WITHDRAWN]:
        'Class 2 (withdrawn route): verify withdrawal provenance before any resume. Automatic delivery-timeout withdrawals may only be resumed under the route owner\'s scope; NEVER resume an intentional owner pause or benched/sleeping seat without owner direction.',
    [WAKE_FAILURE_CLASSES.OSASCRIPT_FOCUS_LOST]:
        'Class 3 (-2700 Target app lost frontmost status / osascript activation loss): automated focus retries are out of bounds. Inspect host desktop focus/activation state for the failing harness (or migrate toward native primary-session delivery) and coordinate with the route owner before touching owner-scoped routes.',
    [WAKE_FAILURE_CLASSES.ACCESSIBILITY_CONSENT]:
        'Class 4 (-25211 Accessibility consent denied): no automation is possible. Operator action required in macOS System Settings -> Privacy & Security -> Accessibility to restore assistive access for the wake host / osascript runner.',
    [WAKE_FAILURE_CLASSES.ENVELOPE_SCHEMA]:
        'Class 5 (envelope schema / missing agentIdentity / stale owner process / signing mismatch): route repair requires owner-scoped envelope or subscription regeneration. Stop at the owner\'s scope — do not alter another seat\'s envelope or signing key without owner participation.',
    [WAKE_FAILURE_CLASSES.SYSTEM_EVENTS_STUCK]:
        'Class 6 (System Events stuck / -600 pid collision): check `system-events-recovery.json` in the receiver state directory to confirm whether the adapter\'s bounded SIGKILL recycle cap was exhausted, inspect `lsappinfo` / `ps` for stopped `System Events` PIDs, and avoid mutating the seat\'s subscription.',
    [WAKE_FAILURE_CLASSES.UNCLASSIFIED]:
        'Unclassified sustained wake delivery failure: inspect the receiver dispatch records and `receiver.liveness` for the exact `lastOutcomeReason`, diagnose root cause, and stop at the route owner\'s scope before modifying any owner-scoped subscription or pause state.'
});

const
    CLASS_4_PATTERN        = /-25211|not allowed assistive access|accessibility consent/i,
    CLASS_1_PATTERN        = /uv__threadpool_cleanup|daemon-deadlock|receiver-deadlock|receiver-hung|stuck-step|watchdog-exit/i,
    CLASS_1_TRANSPORT_HINT = /econnrefused|etimedout|timeout|socket hang up|fetch failed|receiver-restarted/i,
    CLASS_3_PATTERN        = /-2700|target app lost frontmost status|front-lost|activation-lost/i,
    CLASS_5_PATTERN        = /requires 'agentidentity'|pre-identity|envelope|stale owner process|signed-route-mismatch|missing-signing-key|schema-mismatch/i,
    CLASS_6_PATTERN        = /system-events-unavailable|system-events-recycled|-600.*application isn't running/i,
    DEFAULT_SWEEP_STALE_MS = 5 * 60 * 1000;

/**
 * @summary Parses an ISO string, Date, or epoch-ms value into finite epoch milliseconds, or `null`.
 * @param {*} value
 * @returns {Number|null}
 */
export function parseEpochMs(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();

    if (typeof value === 'string' && value.length > 0) {
        const parsed = Date.parse(value);

        return Number.isFinite(parsed) ? parsed : null;
    }

    return null;
}

/**
 * @summary Classifies a sustained wake delivery failure into one of the measured failure classes.
 *
 * Precedence is deliberate: Class 4 (`-25211` Accessibility consent) always routes to the operator
 * and never triggers automation; Class 1 (`daemon-deadlock`) takes priority over generic route
 * withdrawal when the receiver itself is wedged; Class 2 (`route-withdrawn`) covers sender-withdrawn
 * routes (`status: 'degraded'`); Classes 3, 5, and 6 map to their measured signatures; anything else
 * classifies as `unclassified`.
 *
 * @param {Object} [options]
 * @param {String|null} [options.lastOutcomeReason=null] Receiver or delivery failure reason.
 * @param {Object|null} [options.route=null] Route metadata (`{withdrawn, withdrawalProvenance, withdrawalReason, refusal}`).
 * @param {Object|null} [options.receiver=null] Receiver liveness projection (`{state, lastSweepAgeMs, stuckExitsLastHour}`).
 * @param {Number} [options.receiverSweepStaleMs=300000] Sweep age past which an observed receiver counts as hung.
 * @returns {String} One of {@link WAKE_FAILURE_CLASSES}.
 */
export function classifyWakeFailure({
    lastOutcomeReason    = null,
    route                = null,
    receiver             = null,
    receiverSweepStaleMs = DEFAULT_SWEEP_STALE_MS
} = {}) {
    const
        reasonText  = String(lastOutcomeReason || ''),
        combined    = [lastOutcomeReason, route?.withdrawalReason, route?.refusal].filter(Boolean).join(' '),
        receiverBad = receiver?.state === 'observed' && (
            (Number.isFinite(receiver.stuckExitsLastHour) && receiver.stuckExitsLastHour > 0) ||
            (Number.isFinite(receiver.lastSweepAgeMs) && receiver.lastSweepAgeMs > receiverSweepStaleMs)
        );

    if (CLASS_4_PATTERN.test(combined)) {
        return WAKE_FAILURE_CLASSES.ACCESSIBILITY_CONSENT;
    }

    if (CLASS_1_PATTERN.test(combined) || (receiverBad && (!reasonText || CLASS_1_TRANSPORT_HINT.test(combined)))) {
        return WAKE_FAILURE_CLASSES.DAEMON_DEADLOCK;
    }

    if (route?.withdrawn === true || route?.status === 'degraded') {
        return WAKE_FAILURE_CLASSES.ROUTE_WITHDRAWN;
    }

    if (CLASS_3_PATTERN.test(combined)) {
        return WAKE_FAILURE_CLASSES.OSASCRIPT_FOCUS_LOST;
    }

    if (CLASS_5_PATTERN.test(combined)) {
        return WAKE_FAILURE_CLASSES.ENVELOPE_SCHEMA;
    }

    if (CLASS_6_PATTERN.test(combined)) {
        return WAKE_FAILURE_CLASSES.SYSTEM_EVENTS_STUCK;
    }

    return WAKE_FAILURE_CLASSES.UNCLASSIFIED;
}

/**
 * @summary Evaluates the existing wake delivery projection and emits sustained-failure diagnoses
 * (`{seat, subscriptionId, class, lastOutcomeReason, ...}`) when `consecutiveFailures >= N` has been
 * held for strictly longer than `T`.
 *
 * Reads only what the existing projection already produces — never creates a second polling state.
 * An unreadable projection degrades honestly to `{state: 'unknown', readable: false, diagnoses: []}`
 * and fires nothing. A route with `withdrawalProvenance === 'intentional'` is never emitted as a
 * fault diagnosis.
 *
 * @param {Object} options
 * @param {Object|null} options.delivery Existing `readWakeDelivery()` / `projectWakeDelivery()` envelope.
 * @param {Map<String, Object[]>|Object|null} [options.routesByIdentity=null] Routes keyed by seat identity.
 * @param {Object<String, Object>|Map<String, Object>|null} [options.seatInfoByIdentity=null] Optional per-seat metadata (`{routeFamily, family, participationStatus, asleep}`).
 * @param {Number|String|Date} [options.now=Date.now()] Current clock timestamp.
 * @param {Number} options.consecutiveFailuresThreshold Failure count floor `N` (from AiConfig leaf).
 * @param {Number} options.sustainedDurationMs Sustained duration floor `T` in ms (from AiConfig leaf).
 * @param {Number} [options.receiverSweepStaleMs=300000] Sweep staleness bound for Class 1 classification.
 * @returns {{
 *   state: 'observed'|'unknown',
 *   readable: Boolean,
 *   reason: String|null,
 *   diagnoses: Object[],
 *   skippedIntentional: Object[]
 * }}
 */
export function detectWakeDeliveryFailures({
    delivery,
    routesByIdentity             = null,
    seatInfoByIdentity           = null,
    now                          = Date.now(),
    consecutiveFailuresThreshold,
    sustainedDurationMs,
    receiverSweepStaleMs         = DEFAULT_SWEEP_STALE_MS
} = {}) {
    if (!Number.isFinite(consecutiveFailuresThreshold) || consecutiveFailuresThreshold < 1) {
        throw new TypeError(`detectWakeDeliveryFailures: consecutiveFailuresThreshold must be >= 1, got ${consecutiveFailuresThreshold}`);
    }

    if (!Number.isFinite(sustainedDurationMs) || sustainedDurationMs < 0) {
        throw new TypeError(`detectWakeDeliveryFailures: sustainedDurationMs must be >= 0, got ${sustainedDurationMs}`);
    }

    if (!delivery || delivery.deliveryReadable !== true || !delivery.subscriptions || typeof delivery.subscriptions !== 'object') {
        return {
            state             : 'unknown',
            readable          : false,
            reason            : delivery?.deliveryReadReason || 'projection-unreadable',
            diagnoses         : [],
            skippedIntentional: []
        };
    }

    const
        nowMs              = parseEpochMs(now),
        diagnoses          = [],
        skippedIntentional = [],
        candidates         = [];

    if (nowMs === null) {
        return {
            state             : 'unknown',
            readable          : false,
            reason            : 'invalid-clock',
            diagnoses         : [],
            skippedIntentional: []
        };
    }

    const seatInfoOf = identity => {
        if (!identity || !seatInfoByIdentity) return null;
        return seatInfoByIdentity instanceof Map
            ? seatInfoByIdentity.get(identity) ?? null
            : seatInfoByIdentity[identity] ?? null;
    };

    const seenSubscriptionIds = new Set();

    if (routesByIdentity) {
        const entries = routesByIdentity instanceof Map
            ? [...routesByIdentity.entries()]
            : Object.entries(routesByIdentity);

        for (const [seat, routes] of entries) {
            for (const route of Array.isArray(routes) ? routes : []) {
                if (!route?.id) continue;
                seenSubscriptionIds.add(route.id);
                candidates.push({
                    seat,
                    subscriptionId: route.id,
                    route,
                    verdict       : delivery.subscriptions[route.id] ?? null
                });
            }
        }
    }

    // Also evaluate synthetic or standalone verdicts present directly on the delivery projection
    // when no separate route map supplied them.
    for (const [subscriptionId, verdict] of Object.entries(delivery.subscriptions)) {
        if (seenSubscriptionIds.has(subscriptionId) || !verdict || typeof verdict !== 'object') continue;

        candidates.push({
            seat : verdict.seat ?? verdict.agentIdentity ?? null,
            subscriptionId,
            route: {
                id                         : subscriptionId,
                withdrawn                  : Boolean(verdict.withdrawn),
                withdrawalProvenance       : verdict.withdrawalProvenance ?? null,
                withdrawalReason           : verdict.withdrawalReason ?? null,
                withdrawnAt                : verdict.withdrawnAt ?? null,
                refusal                    : verdict.refusal ?? null,
                degradedConsecutiveFailures: verdict.degradedConsecutiveFailures ?? null,
                adapter                    : verdict.adapter ?? null
            },
            verdict
        });
    }

    for (const {seat, subscriptionId, route, verdict} of candidates) {
        const seatInfo = seatInfoOf(seat);

        // An intentional owner pause is NOT a failure — never fire a diagnosis or trigger Class 2.
        if (route?.withdrawn && route.withdrawalProvenance === WITHDRAWAL_PROVENANCE.INTENTIONAL) {
            skippedIntentional.push({seat, subscriptionId, reason: 'intentional-owner-pause'});
            continue;
        }

        const
            lastDeliveredMs = parseEpochMs(verdict?.lastDeliveredAt),
            withdrawnAtMs   = parseEpochMs(route?.withdrawnAt),
            activeWithdrawn = Boolean(route?.withdrawn) && (
                lastDeliveredMs === null ||
                withdrawnAtMs === null ||
                withdrawnAtMs >= lastDeliveredMs
            );

        // Healthy or unconcluded non-withdrawn routes never fire.
        if (!activeWithdrawn) {
            if (!verdict || verdict.state !== 'unreachable') continue;
        }

        const consecutiveFailures = activeWithdrawn
            ? Math.max(
                Number.isFinite(verdict?.consecutiveFailures) ? verdict.consecutiveFailures : 0,
                Number.isFinite(route?.degradedConsecutiveFailures) ? route.degradedConsecutiveFailures : 0
            )
            : (Number.isFinite(verdict?.consecutiveFailures) ? verdict.consecutiveFailures : 0);

        if (consecutiveFailures < consecutiveFailuresThreshold) {
            continue;
        }

        const streakStartMs =
            parseEpochMs(verdict?.thresholdReachedAt) ??
            parseEpochMs(verdict?.failureStreakStartedAt) ??
            (activeWithdrawn ? withdrawnAtMs : null) ??
            parseEpochMs(verdict?.lastAttemptedAt);

        if (streakStartMs === null) {
            continue;
        }

        const heldForMs = nowMs - streakStartMs;

        // Strictly `> T` per AC-1: a route at or below T has not yet crossed the sustained window.
        if (!(heldForMs > sustainedDurationMs)) {
            continue;
        }

        const
            lastOutcomeReason = verdict?.lastOutcomeReason ?? route?.withdrawalReason ?? route?.refusal ?? null,
            failureClass      = classifyWakeFailure({
                lastOutcomeReason,
                route   : activeWithdrawn ? route : {...(route || {}), withdrawn: false},
                receiver: delivery.receiver ?? null,
                receiverSweepStaleMs
            }),
            routeFamily = verdict?.routeFamily ?? seatInfo?.routeFamily ?? route?.adapter ?? seatInfo?.family ?? null;

        diagnoses.push({
            diagnosisId         : `${subscriptionId}:${failureClass}:${streakStartMs}`,
            seat                : seat || 'unknown',
            subscriptionId,
            class               : failureClass,
            lastOutcomeReason,
            consecutiveFailures,
            heldForMs,
            streakStartedAt     : new Date(streakStartMs).toISOString(),
            withdrawn           : activeWithdrawn,
            withdrawalProvenance: route?.withdrawalProvenance ?? null,
            withdrawalReason    : route?.withdrawalReason ?? null,
            routeFamily
        });
    }

    return {
        state   : 'observed',
        readable: true,
        reason  : delivery.deliveryReadReason || 'observed',
        diagnoses,
        skippedIntentional
    };
}

/**
 * @summary Evaluates the persisted anti-thrash cap for a recovery target from durable ledger events.
 * @param {Object} options
 * @param {Object[]} [options.events=[]] Durable ledger events.
 * @param {String} options.targetKey Stable action target key (`'wake-receiver:daemon'` or `'subscription:<id>'`).
 * @param {Number|String|Date} [options.now=Date.now()] Current clock.
 * @param {Number} options.windowMs Anti-thrash window in ms.
 * @param {Number} options.maxActionsPerWindow Maximum actions permitted in `windowMs`.
 * @returns {{admitted: Boolean, reason: String, recentCount: Number, lastActionAt: Number|null, retryAfterMs: Number}}
 */
export function evaluateAntiThrashCap({
    events = [],
    targetKey,
    now    = Date.now(),
    windowMs,
    maxActionsPerWindow
} = {}) {
    const nowMs = parseEpochMs(now);

    if (nowMs === null || !targetKey || !Number.isFinite(windowMs) || !Number.isFinite(maxActionsPerWindow)) {
        return {admitted: false, reason: 'invalid-anti-thrash-bounds', recentCount: 0, lastActionAt: null, retryAfterMs: 0};
    }

    const recent = (Array.isArray(events) ? events : []).filter(event =>
        event?.type === 'action' &&
        event.targetKey === targetKey &&
        (event.status === 'executed' || event.status === 'failed') &&
        Number.isFinite(event.at) &&
        event.at <= nowMs &&
        (nowMs - event.at) < windowMs
    );

    const lastActionAt = recent.length > 0 ? Math.max(...recent.map(event => event.at)) : null;

    if (recent.length >= maxActionsPerWindow) {
        const oldestRelevant = Math.min(...recent.map(event => event.at));

        return {
            admitted    : false,
            reason      : 'anti-thrash-cap-exhausted',
            recentCount : recent.length,
            lastActionAt,
            retryAfterMs: Math.max(0, (oldestRelevant + windowMs) - nowMs)
        };
    }

    return {
        admitted    : true,
        reason      : 'within-cap',
        recentCount : recent.length,
        lastActionAt,
        retryAfterMs: 0
    };
}

/**
 * @summary Admission guard for Class 2 (`route-withdrawn`) owner-scoped resume (AC-7).
 *
 * Refuses intentional owner pauses, unproven/missing withdrawal provenance, benched or voluntarily
 * sleeping seats, and any caller identity that is not the route's own owner.
 *
 * @param {Object} options
 * @param {Object|null} options.subscription Subscription / route metadata (`{agentIdentity, withdrawalProvenance, withdrawn, status}`).
 * @param {String|null} options.actingIdentity Identity under whose authority resume would execute.
 * @param {String|null} [options.seatParticipationStatus='active'] Roster participation status (`'active'` required).
 * @param {Boolean} [options.seatAsleep=false] Whether the seat is in voluntary sleep.
 * @returns {{admitted: Boolean, reason: String}}
 */
export function evaluateClass2Admission({
    subscription,
    actingIdentity,
    seatParticipationStatus = 'active',
    seatAsleep              = false
} = {}) {
    if (!subscription || typeof subscription !== 'object') {
        return {admitted: false, reason: 'subscription-missing'};
    }

    const owner = subscription.agentIdentity ?? subscription.seat ?? null;

    if (!owner || !actingIdentity || actingIdentity !== owner) {
        return {admitted: false, reason: 'owner-scope-required'};
    }

    if (subscription.withdrawalProvenance === WITHDRAWAL_PROVENANCE.INTENTIONAL) {
        return {admitted: false, reason: 'intentional-owner-pause'};
    }

    if (seatParticipationStatus && seatParticipationStatus !== 'active') {
        return {admitted: false, reason: 'seat-benched'};
    }

    if (seatAsleep === true) {
        return {admitted: false, reason: 'seat-asleep'};
    }

    if (subscription.withdrawalProvenance !== WITHDRAWAL_PROVENANCE.AUTOMATIC) {
        return {admitted: false, reason: 'unproven-withdrawal-provenance'};
    }

    return {admitted: true, reason: 'automatic-withdrawal-owner-scoped'};
}

/**
 * @summary Evaluates the two-state recovery receipt after a Class 1 or Class 2 action (AC-2 + AC-6).
 *
 * Separation invariant:
 * - No real post-action `delivered` dispatch from the receiver -> `awaiting-dispatch` (or
 *   `receipt-failed` once `receiptTimeoutMs` elapses). Script exit codes or `resume()` success
 *   responses NEVER count as `dispatch-restored`.
 * - A real post-action `delivered` dispatch (`deliveredAt > actionAt` with `consecutiveFailures === 0`)
 *   with NO subsequent seat acknowledgement -> `dispatch-restored` (`healed: false` — NEVER `healed`).
 * - A real post-action `delivered` dispatch PLUS the seat's own `record_turn_presence` or
 *   `add_memory` strictly after `deliveredAt` -> `agent-resumed` (`healed: true`).
 *
 * @param {Object} options
 * @param {Number|String|Date} options.actionAt Timestamp when the recovery action executed.
 * @param {Object|null} options.delivery Current `readWakeDelivery()` snapshot.
 * @param {String} options.subscriptionId Target subscription id.
 * @param {Object|null} [options.turnPresence=null] Seat's newest turn-presence beacon (`{startedAt, lastProgressAt}`).
 * @param {String|Number|Date|null} [options.lastMemoryAt=null] Seat's newest `add_memory` timestamp.
 * @param {Number|String|Date} [options.now=Date.now()] Current clock.
 * @param {Number} options.receiptTimeoutMs Wait ceiling before an unconfirmed action fails its receipt.
 * @returns {{
 *   state: String,
 *   healed: Boolean,
 *   deliveredAt: String|null,
 *   acknowledgedAt: String|null,
 *   ackSource: 'turn-presence'|'add-memory'|null,
 *   reason: String|null
 * }}
 */
export function evaluateRecoveryReceipt({
    actionAt,
    delivery,
    subscriptionId,
    turnPresence     = null,
    lastMemoryAt     = null,
    now              = Date.now(),
    receiptTimeoutMs
} = {}) {
    const
        actionAtMs = parseEpochMs(actionAt),
        nowMs      = parseEpochMs(now);

    if (actionAtMs === null || nowMs === null) {
        return {
            state         : RECEIPT_STATES.RECEIPT_FAILED,
            healed        : false,
            deliveredAt   : null,
            acknowledgedAt: null,
            ackSource     : null,
            reason        : 'invalid-receipt-clock'
        };
    }

    const
        verdict         = delivery?.deliveryReadable === true ? delivery.subscriptions?.[subscriptionId] ?? null : null,
        deliveredAtMs   = parseEpochMs(verdict?.lastDeliveredAt),
        hasPostDelivery = Boolean(
            verdict &&
            deliveredAtMs !== null &&
            deliveredAtMs > actionAtMs &&
            verdict.consecutiveFailures === 0
        );

    if (!hasPostDelivery) {
        if (Number.isFinite(receiptTimeoutMs) && (nowMs - actionAtMs) > receiptTimeoutMs) {
            return {
                state         : RECEIPT_STATES.RECEIPT_FAILED,
                healed        : false,
                deliveredAt   : null,
                acknowledgedAt: null,
                ackSource     : null,
                reason        : 'no-post-action-delivery-within-timeout'
            };
        }

        return {
            state         : RECEIPT_STATES.AWAITING_DISPATCH,
            healed        : false,
            deliveredAt   : null,
            acknowledgedAt: null,
            ackSource     : null,
            reason        : 'waiting-for-delivered-dispatch'
        };
    }

    const
        deliveredAtIso = new Date(deliveredAtMs).toISOString(),
        turnCandidates = [parseEpochMs(turnPresence?.startedAt), parseEpochMs(turnPresence?.lastProgressAt)]
            .filter(ms => ms !== null && ms > deliveredAtMs),
        turnAckMs       = turnCandidates.length > 0 ? Math.min(...turnCandidates) : null,
        memoryRawMs     = parseEpochMs(lastMemoryAt),
        memoryAckMs     = memoryRawMs !== null && memoryRawMs > deliveredAtMs ? memoryRawMs : null;

    if (turnAckMs !== null || memoryAckMs !== null) {
        const
            pickTurn = turnAckMs !== null && (memoryAckMs === null || turnAckMs <= memoryAckMs),
            ackMs    = pickTurn ? turnAckMs : memoryAckMs;

        return {
            state         : RECEIPT_STATES.AGENT_RESUMED,
            healed        : true,
            deliveredAt   : deliveredAtIso,
            acknowledgedAt: new Date(ackMs).toISOString(),
            ackSource     : pickTurn ? 'turn-presence' : 'add-memory',
            reason        : null
        };
    }

    return {
        state         : RECEIPT_STATES.DISPATCH_RESTORED,
        healed        : false,
        deliveredAt   : deliveredAtIso,
        acknowledgedAt: null,
        ackSource     : null,
        reason        : 'awaiting-seat-acknowledgement'
    };
}

/**
 * @summary Selects the single repair recipient for a diagnosis outside the safe automated set or
 * following a failed action/receipt (AC-3 + AC-4).
 *
 * Rules:
 * - Class 4 (`-25211` Accessibility consent) ALWAYS escalates directly to the operator.
 * - Otherwise picks the first active, awake, `reachable` peer whose `routeFamily` differs from the
 *   failing seat's (never the failing seat itself, never an unknown-family peer).
 * - Addresses the operator ONLY when Class 4 OR no qualifying reachable cross-family peer exists.
 *
 * @param {Object} options
 * @param {String} options.failingSeat Failing seat canonical identity.
 * @param {String|null} options.failingRouteFamily Failing seat's route family (adapter / harness / model family).
 * @param {Object[]} [options.peers=[]] Candidate peers (`{seat, routeFamily, wakeState, participationStatus?, asleep?}`).
 * @param {String|null} [options.operatorIdentity=null] Registered human operator identity.
 * @param {String} options.failureClass One of {@link WAKE_FAILURE_CLASSES}.
 * @returns {{kind: 'peer'|'operator'|'none', recipient: String|null, routeFamily: String|null, reason: String}}
 */
export function selectRepairRecipient({
    failingSeat,
    failingRouteFamily = null,
    peers              = [],
    operatorIdentity   = null,
    failureClass
} = {}) {
    if (failureClass === WAKE_FAILURE_CLASSES.ACCESSIBILITY_CONSENT) {
        return operatorIdentity
            ? {kind: 'operator', recipient: operatorIdentity, routeFamily: null, reason: 'class-4-accessibility-consent'}
            : {kind: 'none', recipient: null, routeFamily: null, reason: 'class-4-no-operator-configured'};
    }

    for (const peer of Array.isArray(peers) ? peers : []) {
        if (!peer || typeof peer.seat !== 'string' || peer.seat.length === 0) continue;
        if (peer.seat === failingSeat) continue;
        if (peer.participationStatus && peer.participationStatus !== 'active') continue;
        if (peer.asleep === true) continue;
        if (peer.wakeState !== 'reachable') continue;

        const peerRouteFamily = peer.routeFamily ?? null;

        if (!peerRouteFamily) continue;
        if (failingRouteFamily && peerRouteFamily === failingRouteFamily) continue;

        return {
            kind       : 'peer',
            recipient  : peer.seat,
            routeFamily: peerRouteFamily,
            reason     : 'reachable-cross-family-peer'
        };
    }

    if (operatorIdentity) {
        return {
            kind       : 'operator',
            recipient  : operatorIdentity,
            routeFamily: null,
            reason     : 'no-reachable-peer'
        };
    }

    return {
        kind       : 'none',
        recipient  : null,
        routeFamily: null,
        reason     : 'no-reachable-peer-or-operator'
    };
}

/**
 * @summary Checks whether a failing seat already had a `[wake-repair]` peer task or operator
 * escalation routed inside the deduplication window (AC-3 + AC-4).
 * @param {Object} options
 * @param {Object[]} [options.events=[]] Durable ledger events.
 * @param {String} options.seat Failing seat identity.
 * @param {Number|String|Date} [options.now=Date.now()] Current clock.
 * @param {Number} options.windowMs Deduplication window in ms.
 * @returns {{deduplicated: Boolean, priorAt: Number|null, priorMessageId: String|null, priorType: String|null}}
 */
export function isRepairRoutingDeduplicated({events = [], seat, now = Date.now(), windowMs} = {}) {
    const nowMs = parseEpochMs(now);

    if (nowMs === null || !seat || !Number.isFinite(windowMs)) {
        return {deduplicated: false, priorAt: null, priorMessageId: null, priorType: null};
    }

    const recent = (Array.isArray(events) ? events : []).filter(event =>
        (event?.type === 'repair-task-routed' || event?.type === 'operator-escalated') &&
        event.seat === seat &&
        Number.isFinite(event.at) &&
        event.at <= nowMs &&
        (nowMs - event.at) < windowMs
    );

    if (recent.length === 0) {
        return {deduplicated: false, priorAt: null, priorMessageId: null, priorType: null};
    }

    const latest = recent[recent.length - 1];

    return {
        deduplicated  : true,
        priorAt       : latest.at,
        priorMessageId: latest.messageId ?? null,
        priorType     : latest.type
    };
}

/**
 * @summary Builds the A2A `addMessage` task payload for a `[wake-repair]` peer task or operator
 * escalation, attaching the structured diagnosis, class-specific repair recipe, exact dialog/reason,
 * and explicit owner-scope boundary statement.
 * @param {Object} options
 * @param {Object} options.diagnosis Diagnosis object emitted by {@link detectWakeDeliveryFailures}.
 * @param {String} options.recipient Target peer or operator identity.
 * @param {'peer'|'operator'} options.recipientKind Recipient classification.
 * @param {String} [options.triggerReason='outside-safe-set'] Why routing fired (`outside-safe-set`, `receipt-failed`, `action-failed`).
 * @param {String|null} [options.escalationReason=null] Operator escalation reason when `recipientKind === 'operator'`.
 * @returns {Object} `MailboxService.addMessage` argument envelope carrying `task: {state: 'Submitted'}`.
 */
export function buildWakeRepairTaskPayload({
    diagnosis,
    recipient,
    recipientKind,
    triggerReason    = 'outside-safe-set',
    escalationReason = null
} = {}) {
    const
        failureClass = diagnosis?.class || WAKE_FAILURE_CLASSES.UNCLASSIFIED,
        recipe       = REPAIR_RECIPES[failureClass] || REPAIR_RECIPES[WAKE_FAILURE_CLASSES.UNCLASSIFIED],
        exactReason  = diagnosis?.lastOutcomeReason || 'none recorded',
        isOperator   = recipientKind === 'operator',
        subject      = isOperator
            ? `[wake-repair][operator] ${diagnosis.seat} (${failureClass})`
            : `[wake-repair] ${diagnosis.seat} (${failureClass})`;

    const lines = [
        `Wake delivery sustained failure detected for ${diagnosis.seat}.`,
        '',
        '### Diagnosis',
        `- Seat: \`${diagnosis.seat}\``,
        `- Subscription: \`${diagnosis.subscriptionId}\``,
        `- Failure Class: \`${failureClass}\``,
        `- Trigger: \`${triggerReason}\``,
        `- Consecutive Failures: ${diagnosis.consecutiveFailures}`,
        `- Held Duration (ms): ${diagnosis.heldForMs}`,
        `- Route Family: \`${diagnosis.routeFamily ?? 'unknown'}\``,
        `- Exact Reason / Dialog: ${exactReason}`,
        ...(escalationReason ? [`- Escalation Reason: \`${escalationReason}\``] : []),
        '',
        '### Class Repair Recipe',
        recipe,
        '',
        '### Owner-Scope Boundary',
        `You are a repair recipient, not an authority over ${diagnosis.seat}'s route decisions. ` +
        'Do not resume an intentionally paused route or modify owner-scoped subscription/envelope state outside owner authority; ' +
        'stop at the owner\'s scope and coordinate with the route owner.'
    ];

    return {
        to            : recipient,
        subject,
        body          : lines.join('\n'),
        priority      : 'high',
        wakeSuppressed: false,
        taggedConcepts: ['wake-repair', failureClass],
        task          : {state: 'Submitted'}
    };
}
