import crypto                                   from 'node:crypto';
import Base                                     from 'neo.mjs/src/core/Base.mjs';
import AiConfig                                 from '../../mcp/server/memory-core/config.mjs';
import logger                                   from '../../mcp/server/memory-core/logger.mjs';
import RequestContextService, {normalizeUserId} from '../../mcp/server/shared/services/RequestContextService.mjs';
import GraphService                             from './GraphService.mjs';
import MailboxService                           from './MailboxService.mjs';
import TurnPresenceService                      from './TurnPresenceService.mjs';
import WakeSubscriptionService                  from './WakeSubscriptionService.mjs';
import {SYSTEM_SENDER}                          from '../../graph/mailboxRoots.mjs';
import {relaunchDeadlockedWakeReceiver}         from '../../daemons/wake/wakeReceiverHostActuator.mjs';
import {readWakeDelivery}                       from './wakeDeliveryReader.mjs';
import {readWakeRoutesByIdentity}               from './readActiveWakeSubscriptionIdentities.mjs';
import {WITHDRAWAL_PROVENANCE}                  from './wakeSubscriptionStatusPolicy.mjs';
import {
    appendWakeSelfHealEvent,
    readWakeSelfHealLedger,
    summarizeWakeSelfHealLedger,
    validateWakeSelfHealLedgerRetention
} from './wakeSelfHealLedgerStore.mjs';
import {
    RECEIPT_STATES,
    SAFE_AUTOMATED_CLASSES,
    WAKE_FAILURE_CLASSES,
    buildWakeRepairTaskPayload,
    detectWakeDeliveryFailures,
    evaluateAntiThrashCap,
    evaluateClass2Admission,
    evaluateRecoveryReceipt,
    isRepairRoutingDeduplicated,
    selectRepairRecipient
} from './wakeSelfHealPolicy.mjs';

/**
 * @module ai/services/memory-core/WakeSelfHealService
 * @summary Consumer of the existing wake delivery projection implementing bounded wake-plane
 * self-healing: sustained-failure detection over existing records, bounded Class 1 (launchd receiver
 * relaunch) and Class 2 (owner-scoped automatic-withdrawal resume) recovery under a persisted
 * anti-thrash cap, two-state receipt separation (`dispatch-restored` vs `agent-resumed`),
 * deduplicated cross-family `[wake-repair]` peer task routing, operator last-resort escalation, and
 * durable ledger recording on the delivery projection's ledger.
 */

/**
 * @summary Records an owner-scoped intentional pause on a wake subscription so Class 2 self-healing
 * refuses to resume it automatically (AC-7).
 *
 * Caller identity is resolved strictly from `RequestContextService`; a foreign caller is rejected.
 *
 * @param {Object} options
 * @param {String} options.subscriptionId Target `WAKE_SUB:*` identifier.
 * @param {String} [options.reason='owner-paused'] Optional operator/owner pause note.
 * @param {Number|Date|String} [options.now=Date.now()] Clock override for deterministic tests.
 * @param {Object} [options.graphService=GraphService] Injectable GraphService seam.
 * @param {Object} [options.requestContextService=RequestContextService] Injectable RequestContext seam.
 * @param {Object} [options.wakeSubscriptionService=WakeSubscriptionService] Injectable WakeSubscriptionService seam.
 * @returns {{subscriptionId: String, status: 'degraded', withdrawalProvenance: 'intentional', withdrawnBy: String, withdrawnAt: String}}
 */
export function recordIntentionalWakePause({
    subscriptionId,
    reason                  = 'owner-paused',
    now                     = Date.now(),
    graphService            = GraphService,
    requestContextService   = RequestContextService,
    wakeSubscriptionService = WakeSubscriptionService
} = {}) {
    const caller = requestContextService.getAgentIdentityNodeId();

    if (!caller) {
        throw requestContextService.unboundIdentityError('pause subscription');
    }

    if (!subscriptionId) {
        throw new Error("Missing 'subscriptionId' parameter.");
    }

    const subscription = wakeSubscriptionService._loadSubscription(subscriptionId);

    if (!subscription) {
        throw new Error(`Subscription not found: ${subscriptionId}`);
    }

    if (subscription.agentIdentity !== caller) {
        throw new Error(`Permission denied: subscription ${subscriptionId} is owned by ${subscription.agentIdentity}, not ${caller}.`);
    }

    const withdrawnAt = new Date(now).toISOString();

    graphService.upsertNode({
        id        : subscriptionId,
        properties: {
            status              : 'degraded',
            withdrawalProvenance: WITHDRAWAL_PROVENANCE.INTENTIONAL,
            withdrawalReason    : String(reason || 'owner-paused').slice(0, 240),
            withdrawnAt,
            withdrawnBy         : caller
        }
    });

    wakeSubscriptionService.subscriptionCache?.delete(subscriptionId);

    return {
        subscriptionId,
        status              : 'degraded',
        withdrawalProvenance: WITHDRAWAL_PROVENANCE.INTENTIONAL,
        withdrawnBy         : caller,
        withdrawnAt
    };
}

/**
 * @summary Builds a normalized peer-reachability list and per-seat metadata map from a verbose
 * `who_is_online` payload plus durable routes.
 * @param {Object|null} roster Verbose `who_is_online` response.
 * @param {Map<String, Object[]>|null} routesByIdentity Durable routes by seat identity.
 * @returns {{peers: Object[], seatInfoByIdentity: Map<String, Object>, operatorIdentity: String|null}}
 * @private
 */
function projectPeersFromRoster(roster, routesByIdentity) {
    const
        peers              = [],
        seatInfoByIdentity = new Map(),
        agents             = Array.isArray(roster?.agents) ? roster.agents : [];

    for (const agent of agents) {
        if (!agent?.identity) continue;

        const
            routes      = routesByIdentity?.get(agent.identity) || [],
            activeRoute = routes.find(route => !route.withdrawn) || routes[0] || null,
            routeFamily = activeRoute?.adapter || (activeRoute?.pull ? 'pull' : null) || agent.family || null,
            asleep      = Boolean(
                (agent.sleep && (agent.sleep.state === undefined || agent.sleep.state === 'asleep')) ||
                (roster?.asleep && Object.hasOwn(roster.asleep, agent.identity))
            ),
            entry       = {
                seat               : agent.identity,
                family             : agent.family ?? null,
                routeFamily,
                wakeState          : agent.wake?.state ?? 'unknown',
                participationStatus: agent.participationStatus || 'active',
                asleep,
                turnPresence       : agent.signals?.turnPresence ?? null,
                lastMemoryAt       : agent.signals?.activityRecency?.lastActivityAt ?? null
            };

        peers.push(entry);
        seatInfoByIdentity.set(agent.identity, entry);
    }

    return {peers, seatInfoByIdentity};
}

/**
 * @class Neo.ai.services.memory-core.WakeSelfHealService
 * @extends Neo.core.Base
 */
export class WakeSelfHealService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.memory-core.WakeSelfHealService'
         * @protected
         */
        className: 'Neo.ai.services.memory-core.WakeSelfHealService'
    }

    /**
     * Explicit records directory override for isolated tests; when null reads
     * `AiConfig.fleet.wakeReceiverRecordsDir` at the use site.
     * @member {String|null} recordsDir=null
     */
    recordsDir = null

    /**
     * Explicit ledger directory override; defaults to the resolved `recordsDir` so the ledger
     * lives directly beside the delivery projection's dispatch records.
     * @member {String|null} ledgerDir=null
     */
    ledgerDir = null

    /**
     * Injectable delivery reader seam; defaults to `readWakeDelivery`.
     * @member {Function|null} readDeliveryFn=null
     */
    readDeliveryFn = null

    /**
     * Injectable durable route reader seam; defaults to `readWakeRoutesByIdentity({includeWithdrawalProvenance: true})`.
     * @member {Function|null} readRoutesFn=null
     */
    readRoutesFn = null

    /**
     * Injectable peer-roster reader seam (`(now) => Promise<{peers, seatInfoByIdentity, operatorIdentity?}>`).
     * @member {Function|null} readPeersFn=null
     */
    readPeersFn = null

    /**
     * Injectable seat acknowledgement reader seam (`(seat, now) => Promise<{turnPresence, lastMemoryAt}>`).
     * @member {Function|null} readSeatAckFn=null
     */
    readSeatAckFn = null

    /**
     * Injectable Class 1 host relaunch actuator seam (`(diagnosis) => Promise<{ok, pid, signal, reason?}>`).
     * @member {Function|null} relaunchReceiverFn=null
     */
    relaunchReceiverFn = null

    /**
     * Injectable Class 2 owner-scoped resume seam (`({owner, subscriptionId, subscription}) => Promise<Object>`).
     * @member {Function|null} resumeSubscriptionAsOwnerFn=null
     */
    resumeSubscriptionAsOwnerFn = null

    /**
     * Injectable A2A task sender seam (`(payload) => Promise<{messageId, taskState?}>`).
     * @member {Function|null} sendA2aTaskFn=null
     */
    sendA2aTaskFn = null

    /**
     * Registered human operator identity for last-resort and Class 4 escalations.
     * @member {String|null} operatorIdentity=null
     */
    operatorIdentity = null

    /**
     * Clock injection seam; defaults to `Date.now`.
     * @member {Function|null} nowFn=null
     */
    nowFn = null

    /**
     * Logger sink.
     * @member {Object} logSink=logger
     */
    logSink = logger

    /**
     * @summary Returns current epoch milliseconds from the injected clock or `Date.now()`.
     * @returns {Number}
     */
    now() {
        return typeof this.nowFn === 'function' ? this.nowFn() : Date.now();
    }

    /**
     * @summary Resolves the active wake delivery records directory at the use site.
     * @returns {String}
     * @protected
     */
    resolveRecordsDir() {
        return this.recordsDir ?? AiConfig.fleet.wakeReceiverRecordsDir;
    }

    /**
     * @summary Resolves the active ledger directory (co-located with `recordsDir` unless overridden).
     * @returns {String}
     * @protected
     */
    resolveLedgerDir() {
        return this.ledgerDir ?? this.resolveRecordsDir();
    }

    /**
     * @summary Resolves wake self-healing policy thresholds from AiConfig at the use site,
     * allowing per-call scalar overrides in unit specs without mutating shared config.
     * @param {Object} [overrides={}]
     * @returns {Object}
     * @protected
     */
    resolvePolicy(overrides = {}) {
        const
            consecutiveFailuresThreshold = overrides.consecutiveFailuresThreshold ?? AiConfig.orchestrator.wakeSelfHeal.consecutiveFailuresThreshold,
            sustainedDurationMs          = overrides.sustainedDurationMs          ?? AiConfig.orchestrator.wakeSelfHeal.sustainedDurationMs,
            antiThrashWindowMs           = overrides.antiThrashWindowMs           ?? AiConfig.orchestrator.wakeSelfHeal.antiThrashWindowMs,
            maxActionsPerWindow          = overrides.maxActionsPerWindow          ?? AiConfig.orchestrator.wakeSelfHeal.maxActionsPerWindow,
            repairTaskWindowMs           = overrides.repairTaskWindowMs           ?? AiConfig.orchestrator.wakeSelfHeal.repairTaskWindowMs,
            receiptTimeoutMs             = overrides.receiptTimeoutMs             ?? AiConfig.orchestrator.wakeSelfHeal.receiptTimeoutMs,
            retention                    = validateWakeSelfHealLedgerRetention(
                overrides.ledgerMaxEvents         ?? AiConfig.orchestrator.wakeSelfHeal.ledgerMaxEvents,
                overrides.ledgerPruneTriggerBytes ?? AiConfig.orchestrator.wakeSelfHeal.ledgerPruneTriggerBytes
            );

        return {
            consecutiveFailuresThreshold,
            sustainedDurationMs,
            antiThrashWindowMs,
            maxActionsPerWindow,
            repairTaskWindowMs,
            receiptTimeoutMs,
            retention
        };
    }

    /**
     * @summary Appends an event to the durable wake self-heal ledger and appends it to the in-memory
     * pass snapshot so subsequent checks in the same pass see persisted history immediately.
     * @param {Object[]} ledgerEvents Mutable list of events loaded for this pass.
     * @param {Object} entry Ledger entry to persist.
     * @param {Object} options
     * @param {String} options.ledgerDir
     * @param {Number} options.now
     * @param {{maxEvents: Number, triggerBytes: Number}} options.retention
     * @returns {Promise<Object>} Stamped event.
     * @protected
     */
    async appendLedger(ledgerEvents, entry, {ledgerDir, now, retention}) {
        const stamped = {
            ...entry,
            at   : Number.isFinite(entry.at) ? entry.at : now,
            atIso: entry.atIso || new Date(Number.isFinite(entry.at) ? entry.at : now).toISOString()
        };

        if (ledgerDir) {
            await appendWakeSelfHealEvent(stamped, {
                dir         : ledgerDir,
                now         : stamped.at,
                maxEvents   : retention.maxEvents,
                triggerBytes: retention.triggerBytes
            });
        }

        ledgerEvents.push(stamped);

        return stamped;
    }

    /**
     * @summary Resolves the human operator identity from explicit config or durable AgentIdentity nodes.
     * @returns {String|null}
     * @protected
     */
    resolveOperatorIdentity() {
        if (this.operatorIdentity) return this.operatorIdentity;

        const sqlite = GraphService.db?.storage?.db;

        if (!sqlite) return null;

        try {
            const row = sqlite.prepare(`
                SELECT id FROM Nodes
                WHERE json_extract(data, '$.label') = 'AgentIdentity'
                  AND json_extract(data, '$.properties.accountType') = 'human'
                ORDER BY id ASC
                LIMIT 1
            `).get();

            return row?.id ?? null;
        } catch {
            return null;
        }
    }

    /**
     * @summary Reads the live peer roster and per-seat metadata via injected seam or `whoIsOnline`.
     * @param {Map<String, Object[]>|null} routesByIdentity
     * @param {Number} now
     * @returns {Promise<{peers: Object[], seatInfoByIdentity: Map<String, Object>, operatorIdentity: String|null}>}
     * @protected
     */
    async loadPeers(routesByIdentity, now) {
        if (typeof this.readPeersFn === 'function') {
            const supplied = await this.readPeersFn(now, routesByIdentity);

            if (Array.isArray(supplied)) {
                const seatInfoByIdentity = new Map(supplied.filter(peer => peer?.seat).map(peer => [peer.seat, peer]));

                return {peers: supplied, seatInfoByIdentity, operatorIdentity: this.resolveOperatorIdentity()};
            }

            if (supplied && typeof supplied === 'object') {
                const
                    peers              = Array.isArray(supplied.peers) ? supplied.peers : [],
                    seatInfoByIdentity = supplied.seatInfoByIdentity instanceof Map
                        ? supplied.seatInfoByIdentity
                        : new Map(peers.filter(peer => peer?.seat).map(peer => [peer.seat, peer]));

                return {
                    peers,
                    seatInfoByIdentity,
                    operatorIdentity: supplied.operatorIdentity ?? this.resolveOperatorIdentity()
                };
            }
        }

        try {
            const
                roster    = await WakeSubscriptionService.whoIsOnline({verbose: true, now}),
                projected = projectPeersFromRoster(roster, routesByIdentity);

            return {...projected, operatorIdentity: this.resolveOperatorIdentity()};
        } catch {
            return {peers: [], seatInfoByIdentity: new Map(), operatorIdentity: this.resolveOperatorIdentity()};
        }
    }

    /**
     * @summary Reads a seat's post-dispatch acknowledgement signals (`record_turn_presence` and
     * `add_memory`) for AC-6 receipt separation.
     * @param {String} seat
     * @param {Number} now
     * @param {Map<String, Object>} seatInfoByIdentity
     * @returns {Promise<{turnPresence: Object|null, lastMemoryAt: String|null}>}
     * @protected
     */
    async loadSeatAck(seat, now, seatInfoByIdentity) {
        if (typeof this.readSeatAckFn === 'function') {
            return (await this.readSeatAckFn(seat, now)) || {turnPresence: null, lastMemoryAt: null};
        }

        const fromRoster = seatInfoByIdentity?.get(seat);

        if (fromRoster && (fromRoster.turnPresence || fromRoster.lastMemoryAt)) {
            return {
                turnPresence: fromRoster.turnPresence ?? null,
                lastMemoryAt: fromRoster.lastMemoryAt ?? null
            };
        }

        let turnPresence = null,
            lastMemoryAt = null;

        try {
            turnPresence = TurnPresenceService.getFreshTurnPresence(seat, now);
        } catch {
            turnPresence = null;
        }

        try {
            const activity = WakeSubscriptionService._readActivityRecency?.(seat, now);

            lastMemoryAt = activity?.lastActivityAt ?? null;
        } catch {
            lastMemoryAt = null;
        }

        return {turnPresence, lastMemoryAt};
    }

    /**
     * @summary Default Class 2 owner-scoped resume executing strictly under the route owner's
     * `RequestContextService` identity scope.
     * @param {Object} options
     * @param {String} options.owner Route owner identity.
     * @param {String} options.subscriptionId Target subscription id.
     * @returns {Promise<Object>}
     * @protected
     */
    async defaultResumeAsOwner({owner, subscriptionId}) {
        return RequestContextService.run(
            {agentIdentityNodeId: owner, userId: normalizeUserId(owner)},
            () => WakeSubscriptionService.resume({subscriptionId})
        );
    }

    /**
     * @summary Default A2A `[wake-repair]` task sender routed through `MailboxService.addMessage`
     * under system sender context.
     * @param {Object} payload Payload built by {@link buildWakeRepairTaskPayload}.
     * @returns {Promise<{messageId: String|null, taskState: String}>}
     * @protected
     */
    async defaultSendA2aTask(payload) {
        const result = await RequestContextService.run(
            {agentIdentityNodeId: SYSTEM_SENDER.id, userId: normalizeUserId(SYSTEM_SENDER.id)},
            () => MailboxService.addMessage(payload)
        );

        return {
            messageId: result?.messageId ?? result?.id ?? null,
            taskState: result?.task?.state ?? payload.task?.state ?? 'Submitted'
        };
    }

    /**
     * @summary Routes one deduplicated `[wake-repair]` peer task or operator escalation and records
     * the outcome on the durable ledger (AC-3 + AC-4).
     * @param {Object} options
     * @param {Object} options.diagnosis
     * @param {String} options.triggerReason
     * @param {Object[]} options.peers
     * @param {String|null} options.operatorIdentity
     * @param {Object[]} options.ledgerEvents
     * @param {String} options.ledgerDir
     * @param {Number} options.now
     * @param {Object} options.policy
     * @returns {Promise<Object>}
     * @protected
     */
    async routeRepair({diagnosis, triggerReason, peers, operatorIdentity, ledgerEvents, ledgerDir, now, policy}) {
        const dedupe = isRepairRoutingDeduplicated({
            events  : ledgerEvents,
            seat    : diagnosis.seat,
            now,
            windowMs: policy.repairTaskWindowMs
        });

        if (dedupe.deduplicated) {
            const suppressed = await this.appendLedger(ledgerEvents, {
                type          : 'repair-task-suppressed',
                seat          : diagnosis.seat,
                subscriptionId: diagnosis.subscriptionId,
                failureClass  : diagnosis.class,
                diagnosisId   : diagnosis.diagnosisId,
                triggerReason,
                reason        : 'dedupe-window-active',
                priorAt       : dedupe.priorAt,
                priorMessageId: dedupe.priorMessageId
            }, {ledgerDir, now, retention: policy.retention});

            return {status: 'suppressed-dedupe', event: suppressed};
        }

        const selection = selectRepairRecipient({
            failingSeat       : diagnosis.seat,
            failingRouteFamily: diagnosis.routeFamily,
            peers,
            operatorIdentity,
            failureClass      : diagnosis.class
        });

        if (selection.kind === 'none' || !selection.recipient) {
            const unroutable = await this.appendLedger(ledgerEvents, {
                type          : 'repair-task-unroutable',
                seat          : diagnosis.seat,
                subscriptionId: diagnosis.subscriptionId,
                failureClass  : diagnosis.class,
                diagnosisId   : diagnosis.diagnosisId,
                triggerReason,
                reason        : selection.reason
            }, {ledgerDir, now, retention: policy.retention});

            return {status: 'unroutable', event: unroutable};
        }

        const
            payload = buildWakeRepairTaskPayload({
                diagnosis,
                recipient       : selection.recipient,
                recipientKind   : selection.kind,
                triggerReason,
                escalationReason: selection.kind === 'operator' ? selection.reason : null
            }),
            sender  = this.sendA2aTaskFn || (msg => this.defaultSendA2aTask(msg)),
            sent    = await sender(payload);

        if (selection.kind === 'operator') {
            const event = await this.appendLedger(ledgerEvents, {
                type            : 'operator-escalated',
                seat            : diagnosis.seat,
                subscriptionId  : diagnosis.subscriptionId,
                failureClass    : diagnosis.class,
                diagnosisId     : diagnosis.diagnosisId,
                operatorIdentity: selection.recipient,
                messageId       : sent?.messageId ?? null,
                taskState       : sent?.taskState ?? 'Submitted',
                reason          : selection.reason,
                exactReason     : diagnosis.lastOutcomeReason ?? null,
                triggerReason
            }, {ledgerDir, now, retention: policy.retention});

            return {status: 'operator-escalated', recipient: selection.recipient, payload, event};
        }

        const event = await this.appendLedger(ledgerEvents, {
            type             : 'repair-task-routed',
            seat             : diagnosis.seat,
            subscriptionId   : diagnosis.subscriptionId,
            failureClass     : diagnosis.class,
            diagnosisId      : diagnosis.diagnosisId,
            targetSeat       : selection.recipient,
            targetRouteFamily: selection.routeFamily,
            messageId        : sent?.messageId ?? null,
            taskState        : sent?.taskState ?? 'Submitted',
            triggerReason
        }, {ledgerDir, now, retention: policy.retention});

        return {status: 'peer-routed', recipient: selection.recipient, routeFamily: selection.routeFamily, payload, event};
    }

    /**
     * @summary Runs one wake self-healing reconciliation pass over the existing delivery projection.
     *
     * Never creates a background timer or second polling watchdog: callers invoke this on an
     * existing cadence (such as `SwarmHeartbeatService#pulse`) or on demand.
     *
     * @param {Object} [options]
     * @param {Number|Date|String} [options.now=this.now()] Observation clock.
     * @param {Object} [options.thresholds={}] Optional scalar policy overrides for deterministic unit tests.
     * @returns {Promise<{
     *   state: 'observed'|'unknown',
     *   diagnoses: Object[],
     *   actions: Object[],
     *   receipts: Object[],
     *   routed: Object[]
     * }>}
     */
    async reconcile({now = this.now(), thresholds = {}} = {}) {
        const
            nowMs      = now instanceof Date ? now.getTime() : Number(now),
            recordsDir = this.resolveRecordsDir(),
            ledgerDir  = this.resolveLedgerDir(),
            policy     = this.resolvePolicy(thresholds),
            delivery   = await (this.readDeliveryFn
                ? this.readDeliveryFn({recordsDir, now: nowMs})
                : readWakeDelivery({recordsDir}));

        const ledgerRead   = ledgerDir ? await readWakeSelfHealLedger({dir: ledgerDir}) : {readable: false, reason: 'unconfigured', events: []};
        const ledgerEvents = ledgerRead.readable ? [...ledgerRead.events] : [];

        // AC-1: unreadable projection records `unknown` and fires nothing.
        if (!delivery || delivery.deliveryReadable !== true) {
            const reason = delivery?.deliveryReadReason || 'projection-unreadable';

            if (ledgerDir && ledgerRead.readable) {
                await this.appendLedger(ledgerEvents, {
                    type : 'unreadable-projection',
                    state: 'unknown',
                    reason
                }, {ledgerDir, now: nowMs, retention: policy.retention});
            }

            return {state: 'unknown', reason, diagnoses: [], actions: [], receipts: [], routed: []};
        }

        let routesByIdentity = null;

        try {
            routesByIdentity = this.readRoutesFn
                ? await this.readRoutesFn()
                : await readWakeRoutesByIdentity({includeWithdrawalProvenance: true});
        } catch {
            routesByIdentity = null;
        }

        const
            {peers, seatInfoByIdentity, operatorIdentity} = await this.loadPeers(routesByIdentity, nowMs),
            receipts                                      = [],
            actions                                       = [],
            routed                                        = [];

        // Step 1: Reconcile open receipts from previous executed Class 1 / Class 2 actions.
        const priorSummary = summarizeWakeSelfHealLedger(ledgerEvents);

        for (const openAction of priorSummary.openActions) {
            const
                ack     = await this.loadSeatAck(openAction.seat, nowMs, seatInfoByIdentity),
                verdict = evaluateRecoveryReceipt({
                    actionAt        : openAction.at,
                    delivery,
                    subscriptionId  : openAction.subscriptionId,
                    turnPresence    : ack.turnPresence,
                    lastMemoryAt    : ack.lastMemoryAt,
                    now             : nowMs,
                    receiptTimeoutMs: policy.receiptTimeoutMs
                });

            if (verdict.state === RECEIPT_STATES.DISPATCH_RESTORED && !openAction.dispatchRestoredRecorded) {
                const event = await this.appendLedger(ledgerEvents, {
                    type          : 'receipt',
                    actionId      : openAction.actionId,
                    seat          : openAction.seat,
                    subscriptionId: openAction.subscriptionId,
                    failureClass  : openAction.failureClass,
                    state         : RECEIPT_STATES.DISPATCH_RESTORED,
                    healed        : false,
                    deliveredAt   : verdict.deliveredAt,
                    acknowledgedAt: null,
                    ackSource     : null
                }, {ledgerDir, now: nowMs, retention: policy.retention});

                receipts.push(event);
            } else if (verdict.state === RECEIPT_STATES.AGENT_RESUMED) {
                if (!openAction.dispatchRestoredRecorded) {
                    const restoredEvent = await this.appendLedger(ledgerEvents, {
                        type          : 'receipt',
                        actionId      : openAction.actionId,
                        seat          : openAction.seat,
                        subscriptionId: openAction.subscriptionId,
                        failureClass  : openAction.failureClass,
                        state         : RECEIPT_STATES.DISPATCH_RESTORED,
                        healed        : false,
                        deliveredAt   : verdict.deliveredAt,
                        acknowledgedAt: null,
                        ackSource     : null
                    }, {ledgerDir, now: nowMs, retention: policy.retention});

                    receipts.push(restoredEvent);
                }

                const resumedEvent = await this.appendLedger(ledgerEvents, {
                    type          : 'receipt',
                    actionId      : openAction.actionId,
                    seat          : openAction.seat,
                    subscriptionId: openAction.subscriptionId,
                    failureClass  : openAction.failureClass,
                    state         : RECEIPT_STATES.AGENT_RESUMED,
                    healed        : true,
                    deliveredAt   : verdict.deliveredAt,
                    acknowledgedAt: verdict.acknowledgedAt,
                    ackSource     : verdict.ackSource
                }, {ledgerDir, now: nowMs, retention: policy.retention});

                receipts.push(resumedEvent);
            } else if (verdict.state === RECEIPT_STATES.RECEIPT_FAILED) {
                const failedEvent = await this.appendLedger(ledgerEvents, {
                    type          : 'receipt',
                    actionId      : openAction.actionId,
                    seat          : openAction.seat,
                    subscriptionId: openAction.subscriptionId,
                    failureClass  : openAction.failureClass,
                    state         : RECEIPT_STATES.RECEIPT_FAILED,
                    healed        : false,
                    deliveredAt   : null,
                    acknowledgedAt: null,
                    ackSource     : null,
                    reason        : verdict.reason
                }, {ledgerDir, now: nowMs, retention: policy.retention});

                receipts.push(failedEvent);

                const
                    seatInfo  = seatInfoByIdentity.get(openAction.seat),
                    diagnosis = {
                        diagnosisId        : openAction.diagnosisId || `${openAction.subscriptionId}:${openAction.failureClass}:${openAction.at}`,
                        seat               : openAction.seat,
                        subscriptionId     : openAction.subscriptionId,
                        class              : openAction.failureClass,
                        lastOutcomeReason  : openAction.lastOutcomeReason || verdict.reason,
                        consecutiveFailures: openAction.consecutiveFailures ?? policy.consecutiveFailuresThreshold,
                        heldForMs          : nowMs - openAction.at,
                        routeFamily        : openAction.routeFamily ?? seatInfo?.routeFamily ?? null
                    };

                routed.push(await this.routeRepair({
                    diagnosis,
                    triggerReason: 'receipt-failed',
                    peers,
                    operatorIdentity,
                    ledgerEvents,
                    ledgerDir,
                    now          : nowMs,
                    policy
                }));
            }
        }

        // Step 2: Detect sustained failures on the existing delivery projection (AC-1 + AC-5).
        const detection = detectWakeDeliveryFailures({
            delivery,
            routesByIdentity,
            seatInfoByIdentity,
            now                         : nowMs,
            consecutiveFailuresThreshold: policy.consecutiveFailuresThreshold,
            sustainedDurationMs         : policy.sustainedDurationMs
        });

        if (detection.diagnoses.length === 0) {
            return {state: 'observed', diagnoses: [], actions, receipts, routed};
        }

        const refreshedOpen = new Set(summarizeWakeSelfHealLedger(ledgerEvents).openActions.map(item => item.subscriptionId));

        // Step 3: Act on Classes 1 & 2 (bounded + anti-thrash + owner-scoped) or route repair tasks.
        for (const diagnosis of detection.diagnoses) {
            await this.appendLedger(ledgerEvents, {
                type               : 'diagnosis',
                diagnosisId        : diagnosis.diagnosisId,
                seat               : diagnosis.seat,
                subscriptionId     : diagnosis.subscriptionId,
                failureClass       : diagnosis.class,
                lastOutcomeReason  : diagnosis.lastOutcomeReason,
                consecutiveFailures: diagnosis.consecutiveFailures,
                heldForMs          : diagnosis.heldForMs,
                streakStartedAt    : diagnosis.streakStartedAt,
                routeFamily        : diagnosis.routeFamily
            }, {ledgerDir, now: nowMs, retention: policy.retention});

            if (refreshedOpen.has(diagnosis.subscriptionId)) {
                continue;
            }

            if (!SAFE_AUTOMATED_CLASSES.has(diagnosis.class)) {
                routed.push(await this.routeRepair({
                    diagnosis,
                    triggerReason: 'outside-safe-set',
                    peers,
                    operatorIdentity,
                    ledgerEvents,
                    ledgerDir,
                    now          : nowMs,
                    policy
                }));
                continue;
            }

            const
                isClass1  = diagnosis.class === WAKE_FAILURE_CLASSES.DAEMON_DEADLOCK,
                targetKey = isClass1 ? 'wake-receiver:daemon' : `subscription:${diagnosis.subscriptionId}`,
                cap       = evaluateAntiThrashCap({
                    events             : ledgerEvents,
                    targetKey,
                    now                : nowMs,
                    windowMs           : policy.antiThrashWindowMs,
                    maxActionsPerWindow: policy.maxActionsPerWindow
                });

            if (!cap.admitted) {
                const suppressed = await this.appendLedger(ledgerEvents, {
                    type               : 'action',
                    seat               : diagnosis.seat,
                    subscriptionId     : diagnosis.subscriptionId,
                    failureClass       : diagnosis.class,
                    action             : isClass1 ? 'relaunch-receiver' : 'resume-subscription',
                    targetKey,
                    status             : 'suppressed-anti-thrash',
                    diagnosisId        : diagnosis.diagnosisId,
                    lastOutcomeReason  : diagnosis.lastOutcomeReason,
                    consecutiveFailures: diagnosis.consecutiveFailures,
                    routeFamily        : diagnosis.routeFamily,
                    detail             : {reason: cap.reason, recentCount: cap.recentCount, retryAfterMs: cap.retryAfterMs}
                }, {ledgerDir, now: nowMs, retention: policy.retention});

                actions.push(suppressed);
                continue;
            }

            const actionId = `wake-heal:${crypto.randomUUID()}`;

            if (isClass1) {
                const relaunch = await (this.relaunchReceiverFn
                    ? this.relaunchReceiverFn(diagnosis)
                    : relaunchDeadlockedWakeReceiver());

                const status = relaunch?.ok ? 'executed' : 'failed';
                const event  = await this.appendLedger(ledgerEvents, {
                    type               : 'action',
                    actionId,
                    seat               : diagnosis.seat,
                    subscriptionId     : diagnosis.subscriptionId,
                    failureClass       : diagnosis.class,
                    action             : 'relaunch-receiver',
                    targetKey,
                    status,
                    diagnosisId        : diagnosis.diagnosisId,
                    lastOutcomeReason  : diagnosis.lastOutcomeReason,
                    consecutiveFailures: diagnosis.consecutiveFailures,
                    routeFamily        : diagnosis.routeFamily,
                    detail             : relaunch
                }, {ledgerDir, now: nowMs, retention: policy.retention});

                actions.push(event);

                if (!relaunch?.ok) {
                    routed.push(await this.routeRepair({
                        diagnosis,
                        triggerReason: 'action-failed',
                        peers,
                        operatorIdentity,
                        ledgerEvents,
                        ledgerDir,
                        now          : nowMs,
                        policy
                    }));
                }

                continue;
            }

            // Class 2: owner-scoped automatic withdrawal resume (AC-7).
            const
                seatRoutes   = routesByIdentity?.get?.(diagnosis.seat) || [],
                matchedRoute = seatRoutes.find(route => route.id === diagnosis.subscriptionId) || {
                    id                  : diagnosis.subscriptionId,
                    agentIdentity       : diagnosis.seat,
                    withdrawn           : diagnosis.withdrawn,
                    withdrawalProvenance: diagnosis.withdrawalProvenance
                },
                seatInfo     = seatInfoByIdentity.get(diagnosis.seat),
                subscription = {
                    ...matchedRoute,
                    agentIdentity: matchedRoute.agentIdentity ?? diagnosis.seat
                },
                admission    = evaluateClass2Admission({
                    subscription,
                    actingIdentity         : subscription.agentIdentity,
                    seatParticipationStatus: seatInfo?.participationStatus || 'active',
                    seatAsleep             : seatInfo?.asleep === true
                });

            if (!admission.admitted) {
                const refused = await this.appendLedger(ledgerEvents, {
                    type               : 'action',
                    actionId,
                    seat               : diagnosis.seat,
                    subscriptionId     : diagnosis.subscriptionId,
                    failureClass       : diagnosis.class,
                    action             : 'resume-subscription',
                    targetKey,
                    status             : `refused-${admission.reason}`,
                    diagnosisId        : diagnosis.diagnosisId,
                    lastOutcomeReason  : diagnosis.lastOutcomeReason,
                    consecutiveFailures: diagnosis.consecutiveFailures,
                    routeFamily        : diagnosis.routeFamily,
                    detail             : {reason: admission.reason}
                }, {ledgerDir, now: nowMs, retention: policy.retention});

                actions.push(refused);

                if (!['intentional-owner-pause', 'seat-benched', 'seat-asleep'].includes(admission.reason)) {
                    routed.push(await this.routeRepair({
                        diagnosis,
                        triggerReason: 'action-refused',
                        peers,
                        operatorIdentity,
                        ledgerEvents,
                        ledgerDir,
                        now          : nowMs,
                        policy
                    }));
                }

                continue;
            }

            try {
                const resumer = this.resumeSubscriptionAsOwnerFn || (args => this.defaultResumeAsOwner(args));
                const resumed = await resumer({
                    owner         : subscription.agentIdentity,
                    subscriptionId: diagnosis.subscriptionId,
                    subscription
                });

                const event = await this.appendLedger(ledgerEvents, {
                    type               : 'action',
                    actionId,
                    seat               : diagnosis.seat,
                    subscriptionId     : diagnosis.subscriptionId,
                    failureClass       : diagnosis.class,
                    action             : 'resume-subscription',
                    targetKey,
                    status             : 'executed',
                    ownerScoped        : true,
                    actingIdentity     : subscription.agentIdentity,
                    diagnosisId        : diagnosis.diagnosisId,
                    lastOutcomeReason  : diagnosis.lastOutcomeReason,
                    consecutiveFailures: diagnosis.consecutiveFailures,
                    routeFamily        : diagnosis.routeFamily,
                    detail             : resumed ?? {status: 'active'}
                }, {ledgerDir, now: nowMs, retention: policy.retention});

                actions.push(event);
            } catch (error) {
                const failed = await this.appendLedger(ledgerEvents, {
                    type               : 'action',
                    actionId,
                    seat               : diagnosis.seat,
                    subscriptionId     : diagnosis.subscriptionId,
                    failureClass       : diagnosis.class,
                    action             : 'resume-subscription',
                    targetKey,
                    status             : 'failed',
                    diagnosisId        : diagnosis.diagnosisId,
                    lastOutcomeReason  : diagnosis.lastOutcomeReason,
                    consecutiveFailures: diagnosis.consecutiveFailures,
                    routeFamily        : diagnosis.routeFamily,
                    detail             : {error: error?.message || String(error)}
                }, {ledgerDir, now: nowMs, retention: policy.retention});

                actions.push(failed);
                routed.push(await this.routeRepair({
                    diagnosis,
                    triggerReason: 'action-failed',
                    peers,
                    operatorIdentity,
                    ledgerEvents,
                    ledgerDir,
                    now          : nowMs,
                    policy
                }));
            }
        }

        return {
            state    : 'observed',
            diagnoses: detection.diagnoses,
            actions,
            receipts,
            routed
        };
    }
}

export default Neo.setupClass(WakeSelfHealService);
