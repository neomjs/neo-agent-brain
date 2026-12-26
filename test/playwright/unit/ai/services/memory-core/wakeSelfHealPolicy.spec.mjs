import {expect, test}          from '@playwright/test';
import {projectWakeDelivery}   from '../../../../../../ai/services/memory-core/wakeDeliveryProjection.mjs';
import {WITHDRAWAL_PROVENANCE} from '../../../../../../ai/services/memory-core/wakeSubscriptionStatusPolicy.mjs';
import {
    RECEIPT_STATES,
    REPAIR_RECIPES,
    SAFE_AUTOMATED_CLASSES,
    WAKE_FAILURE_CLASSES,
    buildWakeRepairTaskPayload,
    classifyWakeFailure,
    detectWakeDeliveryFailures,
    evaluateAntiThrashCap,
    evaluateClass2Admission,
    evaluateRecoveryReceipt,
    isRepairRoutingDeduplicated,
    selectRepairRecipient
} from '../../../../../../ai/services/memory-core/wakeSelfHealPolicy.mjs';

const
    T0          = Date.parse('2026-12-26T10:00:00.000Z'),
    MINUTE      = 60 * 1000,
    THRESHOLD_N = 3,
    WINDOW_T    = 5 * MINUTE;

const makeRecord = (state, offsetMs, extra = {}) => ({
    recordKey         : `rec-${state}-${offsetMs}-${extra.subscriptionId || 'sub-a'}`,
    subscriptionId    : 'WAKE_SUB:sub-a',
    state,
    acceptedAt        : new Date(T0 + offsetMs).toISOString(),
    dispatchFinishedAt: new Date(T0 + offsetMs + 1000).toISOString(),
    ...extra
});

test.describe('wakeSelfHealPolicy — AC-1 detector thresholds, unreadable projection, and failure classification', () => {
    test('AC-1 · fires on sustained consecutiveFailures >= N held for > T and stays quiet below either threshold (red-first)', () => {
        const records = [
            makeRecord('failed', 0,          {outcomeReason: '-2700 Target app lost frontmost status'}),
            makeRecord('failed', 1 * MINUTE, {outcomeReason: '-2700 Target app lost frontmost status'}),
            makeRecord('failed', 2 * MINUTE, {outcomeReason: '-2700 Target app lost frontmost status'})
        ];
        const subscriptions = projectWakeDelivery(records);
        const delivery      = {deliveryReadable: true, deliveryReadReason: 'observed', subscriptions, receiver: {state: 'unknown'}};
        const routes        = new Map([['@neo-opus-ada', [{id: 'WAKE_SUB:sub-a', withdrawn: false, adapter: 'osascript'}]]]);

        expect(subscriptions['WAKE_SUB:sub-a'].failureStreakStartedAt).toBe(new Date(T0 + 1000).toISOString());

        // Red-first: exactly at T (not strictly > T) -> must NOT fire
        const atBoundary = detectWakeDeliveryFailures({
            delivery,
            routesByIdentity            : routes,
            now                         : T0 + 1000 + WINDOW_T,
            consecutiveFailuresThreshold: THRESHOLD_N,
            sustainedDurationMs         : WINDOW_T
        });
        expect(atBoundary.state).toBe('observed');
        expect(atBoundary.diagnoses).toEqual([]);

        // Red-first: below T -> must NOT fire
        const belowT = detectWakeDeliveryFailures({
            delivery,
            routesByIdentity            : routes,
            now                         : T0 + 1000 + WINDOW_T - 1,
            consecutiveFailuresThreshold: THRESHOLD_N,
            sustainedDurationMs         : WINDOW_T
        });
        expect(belowT.diagnoses).toEqual([]);

        // Red-first: below N even when held > T -> must NOT fire
        const belowN = detectWakeDeliveryFailures({
            delivery: {
                deliveryReadable  : true,
                deliveryReadReason: 'observed',
                subscriptions     : projectWakeDelivery(records.slice(0, 2)),
                receiver          : {state: 'unknown'}
            },
            routesByIdentity            : routes,
            now                         : T0 + 10 * MINUTE,
            consecutiveFailuresThreshold: THRESHOLD_N,
            sustainedDurationMs         : WINDOW_T
        });
        expect(belowN.diagnoses).toEqual([]);

        // Fires strictly past T with consecutiveFailures >= N
        const fired = detectWakeDeliveryFailures({
            delivery,
            routesByIdentity            : routes,
            now                         : T0 + 1000 + WINDOW_T + 1,
            consecutiveFailuresThreshold: THRESHOLD_N,
            sustainedDurationMs         : WINDOW_T
        });
        expect(fired.state).toBe('observed');
        expect(fired.diagnoses).toHaveLength(1);
        expect(fired.diagnoses[0]).toMatchObject({
            seat               : '@neo-opus-ada',
            subscriptionId     : 'WAKE_SUB:sub-a',
            class              : WAKE_FAILURE_CLASSES.OSASCRIPT_FOCUS_LOST,
            lastOutcomeReason  : '-2700 Target app lost frontmost status',
            consecutiveFailures: 3,
            heldForMs          : WINDOW_T + 1,
            routeFamily        : 'osascript'
        });
    });

    test('AC-1 · records unknown without firing on unreadable, unconfigured, or malformed projections', () => {
        for (const delivery of [
            null,
            {deliveryReadable: false, deliveryReadReason: 'unreadable', subscriptions: {}, receiver: {state: 'unknown'}},
            {deliveryReadable: false, deliveryReadReason: 'unconfigured', subscriptions: {}, receiver: {state: 'unknown'}}
        ]) {
            const result = detectWakeDeliveryFailures({
                delivery,
                now                         : T0 + 10 * MINUTE,
                consecutiveFailuresThreshold: THRESHOLD_N,
                sustainedDurationMs         : WINDOW_T
            });

            expect(result.state).toBe('unknown');
            expect(result.readable).toBe(false);
            expect(result.diagnoses).toEqual([]);
        }
    });

    test('AC-1 + AC-7 · automatically withdrawn route after HTTP timeouts fires Class 2 even with 0 receiver failure records; intentional pause stays quiet', () => {
        // Older delivered record at T0; sender withdrew automatically at T0 + 2m after 3 HTTP timeouts.
        const subscriptions = projectWakeDelivery([makeRecord('delivered', 0)]);
        const delivery      = {deliveryReadable: true, deliveryReadReason: 'observed', subscriptions, receiver: {state: 'unknown'}};

        const autoRoutes = new Map([['@neo-gpt-emmy', [{
            id                         : 'WAKE_SUB:sub-a',
            withdrawn                  : true,
            withdrawalProvenance       : WITHDRAWAL_PROVENANCE.AUTOMATIC,
            withdrawalReason           : 'http-delivery-error:TimeoutError:The operation was aborted due to timeout',
            withdrawnAt                : new Date(T0 + 2 * MINUTE).toISOString(),
            degradedConsecutiveFailures: 3,
            adapter                    : 'primary-session'
        }]]]);

        const autoDetected = detectWakeDeliveryFailures({
            delivery,
            routesByIdentity            : autoRoutes,
            now                         : T0 + 8 * MINUTE,
            consecutiveFailuresThreshold: THRESHOLD_N,
            sustainedDurationMs         : WINDOW_T
        });
        expect(autoDetected.diagnoses).toHaveLength(1);
        expect(autoDetected.diagnoses[0]).toMatchObject({
            seat                : '@neo-gpt-emmy',
            subscriptionId      : 'WAKE_SUB:sub-a',
            class               : WAKE_FAILURE_CLASSES.ROUTE_WITHDRAWN,
            withdrawn           : true,
            withdrawalProvenance: WITHDRAWAL_PROVENANCE.AUTOMATIC
        });

        // Intentional pause must NOT fire a fault diagnosis.
        const intentionalRoutes = new Map([['@neo-gpt-emmy', [{
            id                         : 'WAKE_SUB:sub-a',
            withdrawn                  : true,
            withdrawalProvenance       : WITHDRAWAL_PROVENANCE.INTENTIONAL,
            withdrawalReason           : 'owner-paused',
            withdrawnAt                : new Date(T0 + 2 * MINUTE).toISOString(),
            degradedConsecutiveFailures: 3,
            adapter                    : 'primary-session'
        }]]]);

        const pausedDetected = detectWakeDeliveryFailures({
            delivery,
            routesByIdentity            : intentionalRoutes,
            now                         : T0 + 8 * MINUTE,
            consecutiveFailuresThreshold: THRESHOLD_N,
            sustainedDurationMs         : WINDOW_T
        });
        expect(pausedDetected.diagnoses).toEqual([]);
        expect(pausedDetected.skippedIntentional).toEqual([
            {seat: '@neo-gpt-emmy', subscriptionId: 'WAKE_SUB:sub-a', reason: 'intentional-owner-pause'}
        ]);
    });

    test('classifies all six measured failure classes plus unclassified accurately', () => {
        expect(classifyWakeFailure({lastOutcomeReason: 'uv__threadpool_cleanup deadlock'})).toBe(WAKE_FAILURE_CLASSES.DAEMON_DEADLOCK);
        expect(classifyWakeFailure({
            lastOutcomeReason: 'fetch failed: ECONNREFUSED',
            receiver         : {state: 'observed', lastSweepAgeMs: 10 * MINUTE, stuckExitsLastHour: 1}
        })).toBe(WAKE_FAILURE_CLASSES.DAEMON_DEADLOCK);
        expect(classifyWakeFailure({route: {withdrawn: true, withdrawalReason: 'http-delivery-failures'}}))
            .toBe(WAKE_FAILURE_CLASSES.ROUTE_WITHDRAWN);
        expect(classifyWakeFailure({lastOutcomeReason: '-2700 Target app lost frontmost status'}))
            .toBe(WAKE_FAILURE_CLASSES.OSASCRIPT_FOCUS_LOST);
        expect(classifyWakeFailure({lastOutcomeReason: 'osascript is not allowed assistive access (-25211)'}))
            .toBe(WAKE_FAILURE_CLASSES.ACCESSIBILITY_CONSENT);
        expect(classifyWakeFailure({lastOutcomeReason: "opencode-server envelope requires 'agentIdentity'"}))
            .toBe(WAKE_FAILURE_CLASSES.ENVELOPE_SCHEMA);
        expect(classifyWakeFailure({lastOutcomeReason: 'system-events-unavailable'}))
            .toBe(WAKE_FAILURE_CLASSES.SYSTEM_EVENTS_STUCK);
        expect(classifyWakeFailure({lastOutcomeReason: 'unexpected-unknown-error'}))
            .toBe(WAKE_FAILURE_CLASSES.UNCLASSIFIED);

        // Closed safe automated set is Classes 1 & 2 ONLY.
        expect([...SAFE_AUTOMATED_CLASSES].sort()).toEqual([
            WAKE_FAILURE_CLASSES.DAEMON_DEADLOCK,
            WAKE_FAILURE_CLASSES.ROUTE_WITHDRAWN
        ]);
    });
});

test.describe('wakeSelfHealPolicy — AC-2, AC-3, AC-4, AC-5, AC-6, AC-7 pure guards', () => {
    test('AC-2 · persisted anti-thrash cap admits first action, suppresses inside window, re-admits after expiry', () => {
        const capWindow = 30 * MINUTE;

        expect(evaluateAntiThrashCap({
            events             : [],
            targetKey          : 'wake-receiver:daemon',
            now                : T0,
            windowMs           : capWindow,
            maxActionsPerWindow: 1
        }).admitted).toBe(true);

        const events = [{type: 'action', targetKey: 'wake-receiver:daemon', status: 'executed', at: T0}];

        const inside = evaluateAntiThrashCap({
            events,
            targetKey          : 'wake-receiver:daemon',
            now                : T0 + 10 * MINUTE,
            windowMs           : capWindow,
            maxActionsPerWindow: 1
        });
        expect(inside.admitted).toBe(false);
        expect(inside.reason).toBe('anti-thrash-cap-exhausted');
        expect(inside.retryAfterMs).toBe(20 * MINUTE);

        const expired = evaluateAntiThrashCap({
            events,
            targetKey          : 'wake-receiver:daemon',
            now                : T0 + capWindow,
            windowMs           : capWindow,
            maxActionsPerWindow: 1
        });
        expect(expired.admitted).toBe(true);
    });

    test('AC-3 + AC-4 · selects first reachable peer of a differing route family; operator ONLY for Class 4 or no reachable peer', () => {
        const peers = [
            {seat: '@neo-opus-ada',   routeFamily: 'osascript',       wakeState: 'reachable',     participationStatus: 'active', asleep: false},
            {seat: '@neo-opus-grace', routeFamily: 'osascript',       wakeState: 'reachable',     participationStatus: 'active', asleep: false},
            {seat: '@neo-gpt-euclid', routeFamily: 'primary-session', wakeState: 'undeliverable', participationStatus: 'active', asleep: false},
            {seat: '@neo-kimi-iris',  routeFamily: 'kimi-pull-bridge', wakeState: 'reachable',    participationStatus: 'operator_benched', asleep: false},
            {seat: '@neo-gemini-julia', routeFamily: 'primary-session', wakeState: 'reachable',   participationStatus: 'active', asleep: true},
            {seat: '@neo-gpt-emmy',   routeFamily: 'primary-session', wakeState: 'reachable',     participationStatus: 'active', asleep: false},
            {seat: '@neo-gemini-maryam', routeFamily: 'pull',         wakeState: 'reachable',     participationStatus: 'active', asleep: false}
        ];

        // Class 3 -> skips failing seat, same-family Grace, undeliverable Euclid, benched Iris, sleeping Julia -> picks Emmy!
        expect(selectRepairRecipient({
            failingSeat       : '@neo-opus-ada',
            failingRouteFamily: 'osascript',
            peers,
            operatorIdentity  : '@tobiu',
            failureClass      : WAKE_FAILURE_CLASSES.OSASCRIPT_FOCUS_LOST
        })).toEqual({
            kind       : 'peer',
            recipient  : '@neo-gpt-emmy',
            routeFamily: 'primary-session',
            reason     : 'reachable-cross-family-peer'
        });

        // Class 4 (-25211) -> ALWAYS operator, NEVER a peer even when reachable cross-family peers exist!
        expect(selectRepairRecipient({
            failingSeat       : '@neo-opus-ada',
            failingRouteFamily: 'osascript',
            peers,
            operatorIdentity  : '@tobiu',
            failureClass      : WAKE_FAILURE_CLASSES.ACCESSIBILITY_CONSENT
        })).toEqual({
            kind       : 'operator',
            recipient  : '@tobiu',
            routeFamily: null,
            reason     : 'class-4-accessibility-consent'
        });

        // No reachable differing-family peer -> operator last resort!
        expect(selectRepairRecipient({
            failingSeat       : '@neo-opus-ada',
            failingRouteFamily: 'osascript',
            peers             : peers.slice(0, 5),
            operatorIdentity  : '@tobiu',
            failureClass      : WAKE_FAILURE_CLASSES.ENVELOPE_SCHEMA
        })).toEqual({
            kind       : 'operator',
            recipient  : '@tobiu',
            routeFamily: null,
            reason     : 'no-reachable-peer'
        });
    });

    test('AC-3 · per-seat deduplication suppresses repeats inside window without suppressing other seats', () => {
        const events = [{type: 'repair-task-routed', seat: '@neo-opus-ada', messageId: 'MESSAGE:1', at: T0}];

        expect(isRepairRoutingDeduplicated({events, seat: '@neo-opus-ada', now: T0 + 10 * MINUTE, windowMs: 60 * MINUTE}).deduplicated).toBe(true);
        expect(isRepairRoutingDeduplicated({events, seat: '@neo-gpt-emmy', now: T0 + 10 * MINUTE, windowMs: 60 * MINUTE}).deduplicated).toBe(false);
        expect(isRepairRoutingDeduplicated({events, seat: '@neo-opus-ada', now: T0 + 60 * MINUTE, windowMs: 60 * MINUTE}).deduplicated).toBe(false);
    });

    test('AC-3 + AC-4 · task payload includes taskState Submitted, class recipe, exact dialog/reason, and owner-scope boundary', () => {
        const payload = buildWakeRepairTaskPayload({
            diagnosis: {
                seat               : '@neo-opus-ada',
                subscriptionId     : 'WAKE_SUB:sub-a',
                class              : WAKE_FAILURE_CLASSES.ACCESSIBILITY_CONSENT,
                lastOutcomeReason  : 'osascript is not allowed assistive access (-25211)',
                consecutiveFailures: 4,
                heldForMs          : 6 * MINUTE,
                routeFamily        : 'osascript'
            },
            recipient       : '@tobiu',
            recipientKind   : 'operator',
            triggerReason   : 'outside-safe-set',
            escalationReason: 'class-4-accessibility-consent'
        });

        expect(payload.to).toBe('@tobiu');
        expect(payload.subject).toContain('[wake-repair]');
        expect(payload.task).toEqual({state: 'Submitted'});
        expect(payload.body).toContain('osascript is not allowed assistive access (-25211)');
        expect(payload.body).toContain(REPAIR_RECIPES[WAKE_FAILURE_CLASSES.ACCESSIBILITY_CONSENT]);
        expect(payload.body).toContain('Owner-Scope Boundary');
    });

    test('AC-5 · non-vacuity: plane with every route delivering emits zero diagnoses across a full window', () => {
        const delivery = {
            deliveryReadable  : true,
            deliveryReadReason: 'observed',
            subscriptions     : projectWakeDelivery([
                makeRecord('delivered', 0, {subscriptionId: 'WAKE_SUB:ada'}),
                makeRecord('delivered', 2 * MINUTE, {subscriptionId: 'WAKE_SUB:emmy'})
            ]),
            receiver: {state: 'observed', lastSweepAgeMs: 15_000, stuckExitsLastHour: 0}
        };
        const routes = new Map([
            ['@neo-opus-ada', [{id: 'WAKE_SUB:ada', withdrawn: false, adapter: 'osascript'}]],
            ['@neo-gpt-emmy', [{id: 'WAKE_SUB:emmy', withdrawn: false, adapter: 'primary-session'}]]
        ]);

        for (const offset of [0, 3 * MINUTE, 5 * MINUTE, 10 * MINUTE, 60 * MINUTE]) {
            const result = detectWakeDeliveryFailures({
                delivery,
                routesByIdentity            : routes,
                now                         : T0 + offset,
                consecutiveFailuresThreshold: THRESHOLD_N,
                sustainedDurationMs         : WINDOW_T
            });

            expect(result.state).toBe('observed');
            expect(result.diagnoses).toEqual([]);
        }
    });

    test('AC-6 · receipt strictly separates awaiting-dispatch, dispatch-restored (healed:false), and agent-resumed (healed:true)', () => {
        const actionAt = T0;

        // Pre-action delivery MUST NOT count as post-action dispatch-restored.
        const preActionOnly = evaluateRecoveryReceipt({
            actionAt,
            delivery: {
                deliveryReadable: true,
                subscriptions   : {
                    'WAKE_SUB:sub-a': {
                        state              : 'reachable',
                        consecutiveFailures: 0,
                        lastDeliveredAt    : new Date(T0 - 1000).toISOString()
                    }
                }
            },
            subscriptionId  : 'WAKE_SUB:sub-a',
            now             : T0 + 2 * MINUTE,
            receiptTimeoutMs: 10 * MINUTE
        });
        expect(preActionOnly.state).toBe(RECEIPT_STATES.AWAITING_DISPATCH);
        expect(preActionOnly.healed).toBe(false);

        // Timeout without post-action delivery -> receipt-failed.
        const timedOut = evaluateRecoveryReceipt({
            actionAt,
            delivery        : {deliveryReadable: true, subscriptions: {}},
            subscriptionId  : 'WAKE_SUB:sub-a',
            now             : T0 + 11 * MINUTE,
            receiptTimeoutMs: 10 * MINUTE
        });
        expect(timedOut.state).toBe(RECEIPT_STATES.RECEIPT_FAILED);
        expect(timedOut.healed).toBe(false);

        // Real post-action delivered dispatch, NO post-dispatch ack (even with pre-dispatch memory!) -> dispatch-restored ONLY, NEVER healed!
        const deliveredAt    = new Date(T0 + 2 * MINUTE).toISOString();
        const deliveredNoAck = evaluateRecoveryReceipt({
            actionAt,
            delivery: {
                deliveryReadable: true,
                subscriptions   : {
                    'WAKE_SUB:sub-a': {state: 'reachable', consecutiveFailures: 0, lastDeliveredAt: deliveredAt}
                }
            },
            subscriptionId  : 'WAKE_SUB:sub-a',
            turnPresence    : {startedAt: new Date(T0 + 1 * MINUTE).toISOString(), lastProgressAt: new Date(T0 + 1 * MINUTE).toISOString()},
            lastMemoryAt    : new Date(T0 + 2 * MINUTE).toISOString(), // equal, not strictly post-dispatch
            now             : T0 + 4 * MINUTE,
            receiptTimeoutMs: 10 * MINUTE
        });
        expect(deliveredNoAck.state).toBe(RECEIPT_STATES.DISPATCH_RESTORED);
        expect(deliveredNoAck.healed).toBe(false);
        expect(deliveredNoAck.deliveredAt).toBe(deliveredAt);
        expect(deliveredNoAck.acknowledgedAt).toBeNull();

        // Post-dispatch record_turn_presence -> agent-resumed (healed: true).
        const turnAck = evaluateRecoveryReceipt({
            actionAt,
            delivery: {
                deliveryReadable: true,
                subscriptions   : {
                    'WAKE_SUB:sub-a': {state: 'reachable', consecutiveFailures: 0, lastDeliveredAt: deliveredAt}
                }
            },
            subscriptionId  : 'WAKE_SUB:sub-a',
            turnPresence    : {startedAt: new Date(T0 + 3 * MINUTE).toISOString(), lastProgressAt: new Date(T0 + 3 * MINUTE).toISOString()},
            now             : T0 + 4 * MINUTE,
            receiptTimeoutMs: 10 * MINUTE
        });
        expect(turnAck.state).toBe(RECEIPT_STATES.AGENT_RESUMED);
        expect(turnAck.healed).toBe(true);
        expect(turnAck.ackSource).toBe('turn-presence');

        // Post-dispatch add_memory -> agent-resumed (healed: true).
        const memoryAck = evaluateRecoveryReceipt({
            actionAt,
            delivery: {
                deliveryReadable: true,
                subscriptions   : {
                    'WAKE_SUB:sub-a': {state: 'reachable', consecutiveFailures: 0, lastDeliveredAt: deliveredAt}
                }
            },
            subscriptionId  : 'WAKE_SUB:sub-a',
            lastMemoryAt    : new Date(T0 + 3 * MINUTE).toISOString(),
            now             : T0 + 4 * MINUTE,
            receiptTimeoutMs: 10 * MINUTE
        });
        expect(memoryAck.state).toBe(RECEIPT_STATES.AGENT_RESUMED);
        expect(memoryAck.healed).toBe(true);
        expect(memoryAck.ackSource).toBe('add-memory');
    });

    test('AC-7 · Class 2 admission refuses intentional pause, unproven provenance, foreign scope, benched, and sleeping seats (red-first)', () => {
        const autoSub = {id: 'WAKE_SUB:a', agentIdentity: '@neo-gpt-emmy', withdrawalProvenance: WITHDRAWAL_PROVENANCE.AUTOMATIC};

        // Red-first: intentional pause MUST be refused.
        expect(evaluateClass2Admission({
            subscription  : {...autoSub, withdrawalProvenance: WITHDRAWAL_PROVENANCE.INTENTIONAL},
            actingIdentity: '@neo-gpt-emmy'
        })).toEqual({admitted: false, reason: 'intentional-owner-pause'});

        // Red-first: unproven/missing provenance fails closed.
        expect(evaluateClass2Admission({
            subscription  : {...autoSub, withdrawalProvenance: null},
            actingIdentity: '@neo-gpt-emmy'
        })).toEqual({admitted: false, reason: 'unproven-withdrawal-provenance'});

        // Red-first: foreign caller identity (non-owner scope) MUST be refused.
        expect(evaluateClass2Admission({
            subscription  : autoSub,
            actingIdentity: '@neo-opus-ada'
        })).toEqual({admitted: false, reason: 'owner-scope-required'});

        // Red-first: benched or sleeping seats refused.
        expect(evaluateClass2Admission({
            subscription           : autoSub,
            actingIdentity         : '@neo-gpt-emmy',
            seatParticipationStatus: 'operator_benched'
        })).toEqual({admitted: false, reason: 'seat-benched'});

        expect(evaluateClass2Admission({
            subscription  : autoSub,
            actingIdentity: '@neo-gpt-emmy',
            seatAsleep    : true
        })).toEqual({admitted: false, reason: 'seat-asleep'});

        // Admits ONLY automatic withdrawal under owner scope on an active awake seat.
        expect(evaluateClass2Admission({
            subscription  : autoSub,
            actingIdentity: '@neo-gpt-emmy'
        })).toEqual({admitted: true, reason: 'automatic-withdrawal-owner-scoped'});
    });
});
