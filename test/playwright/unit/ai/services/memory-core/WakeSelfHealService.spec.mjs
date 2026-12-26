import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'WakeSelfHealServiceTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import fs                  from 'node:fs/promises';
import os                  from 'node:os';
import path                from 'node:path';
import {expect, test}      from '@playwright/test';
import Neo                 from 'neo.mjs/src/Neo.mjs';
import * as core           from 'neo.mjs/src/core/_export.mjs';
import Tier1Config         from '../../../../../../ai/config.template.mjs';
import {WakeReceiverState} from '../../../../../../ai/daemons/wake/receiverState.mjs';
import {
    relaunchDeadlockedWakeReceiver,
    resolveWakeReceiverPid
} from '../../../../../../ai/daemons/wake/wakeReceiverHostActuator.mjs';
import {readWakeDelivery}         from '../../../../../../ai/services/memory-core/wakeDeliveryReader.mjs';
import {readWakeRoutesByIdentity} from '../../../../../../ai/services/memory-core/readActiveWakeSubscriptionIdentities.mjs';
import {WITHDRAWAL_PROVENANCE}    from '../../../../../../ai/services/memory-core/wakeSubscriptionStatusPolicy.mjs';
import {
    WAKE_SELF_HEAL_LEDGER_FILE,
    pruneWakeSelfHealLedger,
    readWakeSelfHealLedger,
    summarizeWakeSelfHealLedger,
    validateWakeSelfHealLedgerRetention
} from '../../../../../../ai/services/memory-core/wakeSelfHealLedgerStore.mjs';
import {
    RECEIPT_STATES,
    WAKE_FAILURE_CLASSES
} from '../../../../../../ai/services/memory-core/wakeSelfHealPolicy.mjs';
import WakeSelfHealService, {recordIntentionalWakePause} from '../../../../../../ai/services/memory-core/WakeSelfHealService.mjs';
import {SYSTEM_SENDER}                                   from '../../../../../../ai/graph/mailboxRoots.mjs';
import GraphService                                      from '../../../../../../ai/services/memory-core/GraphService.mjs';
import MailboxService                                    from '../../../../../../ai/services/memory-core/MailboxService.mjs';
import TurnPresenceService                               from '../../../../../../ai/services/memory-core/TurnPresenceService.mjs';
import WakeSubscriptionService                           from '../../../../../../ai/services/memory-core/WakeSubscriptionService.mjs';
import WebhookDeliveryService                            from '../../../../../../ai/services/memory-core/WebhookDeliveryService.mjs';
import RequestContextService, {normalizeUserId}          from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';

const
    T0     = Date.parse('2026-12-26T12:00:00.000Z'),
    MINUTE = 60 * 1000;

const tmpRoot = () => fs.mkdtemp(path.join(os.tmpdir(), 'wake-self-heal-'));

async function writeReceiverRecord(recordsDir, record) {
    await fs.mkdir(recordsDir, {recursive: true});
    await fs.writeFile(path.join(recordsDir, `${record.recordKey}.json`), JSON.stringify(record));
}

test.describe('wakeReceiverHostActuator — Class 1 host PID discovery and SIGKILL seam', () => {
    test('parses launchctl PID, falls back to pgrep, handles ESRCH and unsupported platforms cleanly', () => {
        const fromLaunchctl = resolveWakeReceiverPid({
            platform   : 'darwin',
            spawnSyncFn: cmd => cmd === 'launchctl'
                ? {status: 0, stdout: '{\n\t"PID" = 42424;\n\t"Label" = "com.neomjs.agent-os-wake";\n};\n'}
                : {status: 1, stdout: ''}
        });
        expect(fromLaunchctl).toEqual({status: 'running', pid: 42424, source: 'launchctl'});

        const fromPgrep = resolveWakeReceiverPid({
            platform   : 'darwin',
            spawnSyncFn: cmd => cmd === 'launchctl'
                ? {status: 113, stdout: ''}
                : {status: 0, stdout: '51515\n'}
        });
        expect(fromPgrep).toEqual({status: 'running', pid: 51515, source: 'pgrep'});

        expect(resolveWakeReceiverPid({platform: 'linux'})).toEqual({status: 'unsupported', pid: null, source: null});

        const killed = [];
        const ok     = relaunchDeadlockedWakeReceiver({
            pid      : 42424,
            killPidFn: (pid, sig) => killed.push({pid, sig})
        });
        expect(ok).toEqual({ok: true, pid: 42424, signal: 'SIGKILL'});
        expect(killed).toEqual([{pid: 42424, sig: 'SIGKILL'}]);

        const esrch = relaunchDeadlockedWakeReceiver({
            pid      : 42424,
            killPidFn: () => {
                const err = new Error('gone');
                err.code = 'ESRCH';
                throw err;
            }
        });
        expect(esrch).toEqual({ok: true, pid: 42424, signal: 'SIGKILL', code: 'ESRCH'});

        const missing = relaunchDeadlockedWakeReceiver({
            platform   : 'darwin',
            spawnSyncFn: () => ({status: 1, stdout: ''})
        });
        expect(missing.ok).toBe(false);
        expect(missing.reason).toBe('receiver-pid-stopped');
    });
});

test.describe('WakeSelfHealService — ADR-0019 config, AC-1..AC-7, persisted ledger & live-substrate arms', () => {
    test('ADR-0019 · exposes declarative wakeSelfHeal AiConfig leaves without mutation', () => {
        expect(Tier1Config.orchestrator.wakeSelfHeal.consecutiveFailuresThreshold).toBe(3);
        expect(Tier1Config.orchestrator.wakeSelfHeal.sustainedDurationMs).toBe(5 * MINUTE);
        expect(Tier1Config.orchestrator.wakeSelfHeal.antiThrashWindowMs).toBe(30 * MINUTE);
        expect(Tier1Config.orchestrator.wakeSelfHeal.maxActionsPerWindow).toBe(1);
        expect(Tier1Config.orchestrator.wakeSelfHeal.repairTaskWindowMs).toBe(60 * MINUTE);
        expect(Tier1Config.orchestrator.wakeSelfHeal.receiptTimeoutMs).toBe(10 * MINUTE);
        expect(validateWakeSelfHealLedgerRetention(
            Tier1Config.orchestrator.wakeSelfHeal.ledgerMaxEvents,
            Tier1Config.orchestrator.wakeSelfHeal.ledgerPruneTriggerBytes
        )).toEqual({maxEvents: 2000, triggerBytes: 1024 * 1024});
    });

    test('AC-1 · unreadable delivery projection records unknown on the ledger without firing or acting', async () => {
        const root      = await tmpRoot(),
              ledgerDir = path.join(root, 'ledger');

        try {
            let acted  = 0,
                routed = 0;

            const service = Neo.create(WakeSelfHealService, {
                recordsDir        : path.join(root, 'bad-records'),
                ledgerDir,
                readDeliveryFn    : async () => ({deliveryReadable: false, deliveryReadReason: 'unreadable', subscriptions: {}, receiver: {state: 'unknown'}}),
                relaunchReceiverFn: async () => { acted++; return {ok: true, pid: 100}; },
                sendA2aTaskFn     : async () => { routed++; return {messageId: 'MESSAGE:nope'}; }
            });

            const res = await service.reconcile({now: T0 + 10 * MINUTE});

            expect(res.state).toBe('unknown');
            expect(res.diagnoses).toEqual([]);
            expect(acted).toBe(0);
            expect(routed).toBe(0);

            const ledger = await readWakeSelfHealLedger({dir: ledgerDir});
            expect(ledger.readable).toBe(true);
            expect(ledger.events).toHaveLength(1);
            expect(ledger.events[0]).toMatchObject({type: 'unreadable-projection', state: 'unknown', reason: 'unreadable'});
        } finally {
            await fs.rm(root, {recursive: true, force: true});
        }
    });

    test('AC-2 + AC-6 + Ledger · Class 1 deadlocked receiver kills PID once under persisted anti-thrash cap, records dispatch-restored only on real delivered record, and agent-resumed only after seat ack', async () => {
        const root      = await tmpRoot(),
              state     = new WakeReceiverState({stateDir: root}),
              subId     = 'WAKE_SUB:class1-deadlock',
              killCalls = [],
              sentTasks = [];

        await state.init();

        try {
            for (let i = 0; i < 3; i++) {
                await writeReceiverRecord(state.recordsDir, {
                    recordKey         : `fail-c1-${i}`,
                    subscriptionId    : subId,
                    state             : 'failed',
                    outcomeReason     : 'uv__threadpool_cleanup receiver deadlock',
                    acceptedAt        : new Date(T0 + i * MINUTE).toISOString(),
                    dispatchFinishedAt: new Date(T0 + i * MINUTE + 500).toISOString()
                });
            }

            const
                routes = new Map([['@neo-gemini-maryam', [{id: subId, withdrawn: false, adapter: 'osascript'}]]]),
                peers  = [
                    {seat: '@neo-gemini-maryam', routeFamily: 'osascript', wakeState: 'undeliverable', participationStatus: 'active', asleep: false},
                    {seat: '@neo-gpt-emmy',      routeFamily: 'primary-session', wakeState: 'reachable', participationStatus: 'active', asleep: false}
                ];

            let seatAck = {turnPresence: null, lastMemoryAt: null};

            const makeService = () => Neo.create(WakeSelfHealService, {
                recordsDir        : state.recordsDir,
                readRoutesFn      : async () => routes,
                readPeersFn       : async () => ({peers, operatorIdentity: '@tobiu'}),
                readSeatAckFn     : async () => seatAck,
                relaunchReceiverFn: async () => {
                    killCalls.push(99101);
                    return {ok: true, pid: 99101, signal: 'SIGKILL'};
                },
                sendA2aTaskFn     : async payload => {
                    sentTasks.push(payload);
                    return {messageId: `MESSAGE:${sentTasks.length}`, taskState: 'Submitted'};
                }
            });

            // Pass 1 at T0 + 6m (> 5m): executes Class 1 SIGKILL ONCE; MUST NOT record dispatch-restored from exit code!
            const pass1 = await makeService().reconcile({now: T0 + 6 * MINUTE});
            expect(pass1.diagnoses).toHaveLength(1);
            expect(pass1.diagnoses[0].class).toBe(WAKE_FAILURE_CLASSES.DAEMON_DEADLOCK);
            expect(pass1.actions).toHaveLength(1);
            expect(pass1.actions[0].status).toBe('executed');
            expect(pass1.receipts).toEqual([]);
            expect(killCalls).toEqual([99101]);

            // Verify ledger does NOT read dispatch-restored or healed yet.
            const deliveryMid = await readWakeDelivery({recordsDir: state.recordsDir, includeSelfHealLedger: true});
            expect(deliveryMid.selfHealLedger.readable).toBe(true);
            expect(deliveryMid.selfHealLedger.summary.bySubscription[subId].receipt).toBeNull();
            // Ledger file itself MUST NOT pollute subscriptions map.
            expect(Object.keys(deliveryMid.subscriptions)).toEqual([subId]);

            // Now simulate a REAL receiver delivered dispatch after the relaunch (T0 + 7m), still NO seat ack.
            const delivered = await state.accept({
                subscriptionId: subId,
                eventId       : 'evt-post-relaunch',
                envelope      : {eventType: 'wake/digest'},
                route         : {agentIdentity: '@neo-gemini-maryam'},
                acceptedAt    : new Date(T0 + 7 * MINUTE).toISOString()
            });
            await state.transition(delivered.record.recordKey, 'pending', 'delivered', {
                dispatchFinishedAt: new Date(T0 + 7 * MINUTE + 500).toISOString()
            });

            // Pass 2 on a FRESH service instance (simulating restart): records dispatch-restored (healed: false)!
            const pass2 = await makeService().reconcile({now: T0 + 8 * MINUTE});
            expect(pass2.receipts).toHaveLength(1);
            expect(pass2.receipts[0]).toMatchObject({
                state : RECEIPT_STATES.DISPATCH_RESTORED,
                healed: false
            });
            expect(killCalls).toHaveLength(1);

            const afterDispatch = await readWakeDelivery({recordsDir: state.recordsDir, includeSelfHealLedger: true});
            expect(afterDispatch.selfHealLedger.summary.bySubscription[subId].receipt).toMatchObject({
                state : RECEIPT_STATES.DISPATCH_RESTORED,
                healed: false
            });

            // Seat now emits record_turn_presence AFTER the delivered dispatch (T0 + 8m30s).
            seatAck = {
                turnPresence: {startedAt: new Date(T0 + 8 * MINUTE + 30_000).toISOString(), lastProgressAt: new Date(T0 + 8 * MINUTE + 30_000).toISOString()},
                lastMemoryAt: null
            };

            const pass3 = await makeService().reconcile({now: T0 + 9 * MINUTE});
            expect(pass3.receipts).toHaveLength(1);
            expect(pass3.receipts[0]).toMatchObject({
                state    : RECEIPT_STATES.AGENT_RESUMED,
                healed   : true,
                ackSource: 'turn-presence'
            });

            const afterAck = await readWakeDelivery({recordsDir: state.recordsDir, includeSelfHealLedger: true});
            expect(afterAck.selfHealLedger.summary.bySubscription[subId].receipt).toMatchObject({
                state    : RECEIPT_STATES.AGENT_RESUMED,
                healed   : true,
                ackSource: 'turn-presence'
            });

            // Second sustained Class 1 failure inside the 30m persisted anti-thrash cap (on a FRESH instance!):
            // MUST be recorded as suppressed-anti-thrash and MUST NOT kill again!
            for (let i = 0; i < 3; i++) {
                await writeReceiverRecord(state.recordsDir, {
                    recordKey         : `fail-c1-second-${i}`,
                    subscriptionId    : subId,
                    state             : 'failed',
                    outcomeReason     : 'uv__threadpool_cleanup second deadlock',
                    acceptedAt        : new Date(T0 + 10 * MINUTE + i * MINUTE).toISOString(),
                    dispatchFinishedAt: new Date(T0 + 10 * MINUTE + i * MINUTE + 500).toISOString()
                });
            }

            const pass4 = await makeService().reconcile({now: T0 + 17 * MINUTE});
            expect(pass4.diagnoses).toHaveLength(1);
            expect(pass4.actions).toHaveLength(1);
            expect(pass4.actions[0].status).toBe('suppressed-anti-thrash');
            expect(killCalls).toHaveLength(1); // NEVER killed a second time inside the persisted cap!
            expect(sentTasks).toHaveLength(0);
        } finally {
            await fs.rm(root, {recursive: true, force: true});
        }
    });

    test('AC-2 + AC-3 · failed receipt after Class 1 action escalates to exactly one [wake-repair] peer task', async () => {
        const root      = await tmpRoot(),
              records   = path.join(root, 'records'),
              subId     = 'WAKE_SUB:receipt-fail',
              sentTasks = [];

        try {
            for (let i = 0; i < 3; i++) {
                await writeReceiverRecord(records, {
                    recordKey         : `rf-${i}`,
                    subscriptionId    : subId,
                    state             : 'failed',
                    outcomeReason     : 'uv__threadpool_cleanup hung',
                    acceptedAt        : new Date(T0 + i * MINUTE).toISOString(),
                    dispatchFinishedAt: new Date(T0 + i * MINUTE + 500).toISOString()
                });
            }

            const service = Neo.create(WakeSelfHealService, {
                recordsDir  : records,
                readRoutesFn: async () => new Map([['@neo-opus-ada', [{id: subId, withdrawn: false, adapter: 'osascript'}]]]),
                readPeersFn : async () => ({
                    peers: [
                        {seat: '@neo-opus-ada',  routeFamily: 'osascript',       wakeState: 'undeliverable', participationStatus: 'active', asleep: false},
                        {seat: '@neo-gpt-emmy',  routeFamily: 'primary-session', wakeState: 'reachable',     participationStatus: 'active', asleep: false}
                    ],
                    operatorIdentity: '@tobiu'
                }),
                readSeatAckFn     : async () => ({turnPresence: null, lastMemoryAt: null}),
                relaunchReceiverFn: async () => ({ok: true, pid: 777, signal: 'SIGKILL'}),
                sendA2aTaskFn     : async payload => {
                    sentTasks.push(payload);
                    return {messageId: `MESSAGE:rf-${sentTasks.length}`, taskState: 'Submitted'};
                }
            });

            await service.reconcile({now: T0 + 6 * MINUTE});
            expect(sentTasks).toHaveLength(0);

            // Past receiptTimeoutMs (10m) with no delivered dispatch -> receipt-failed + ONE [wake-repair] peer task!
            const pass2 = await service.reconcile({now: T0 + 17 * MINUTE});
            expect(pass2.receipts).toHaveLength(1);
            expect(pass2.receipts[0]).toMatchObject({state: RECEIPT_STATES.RECEIPT_FAILED, healed: false});
            expect(sentTasks).toHaveLength(1);
            expect(sentTasks[0].to).toBe('@neo-gpt-emmy');
            expect(sentTasks[0].task).toEqual({state: 'Submitted'});
            expect(sentTasks[0].body).toContain('receipt-failed');
        } finally {
            await fs.rm(root, {recursive: true, force: true});
        }
    });

    test('AC-3 + AC-4 · deduplicates [wake-repair] per seat per window; routes Class 4 and no-peer to operator with exact dialog/reason', async () => {
        const root      = await tmpRoot(),
              records   = path.join(root, 'records'),
              sentTasks = [];

        try {
            const subClass3 = 'WAKE_SUB:c3',
                  subClass4 = 'WAKE_SUB:c4',
                  subClass5 = 'WAKE_SUB:c5';

            for (let i = 0; i < 3; i++) {
                await writeReceiverRecord(records, {
                    recordKey         : `c3-${i}`,
                    subscriptionId    : subClass3,
                    state             : 'failed',
                    outcomeReason     : '-2700 Target app lost frontmost status',
                    acceptedAt        : new Date(T0 + i * MINUTE).toISOString(),
                    dispatchFinishedAt: new Date(T0 + i * MINUTE + 500).toISOString()
                });
                await writeReceiverRecord(records, {
                    recordKey         : `c4-${i}`,
                    subscriptionId    : subClass4,
                    state             : 'failed',
                    outcomeReason     : 'osascript is not allowed assistive access (-25211)',
                    acceptedAt        : new Date(T0 + i * MINUTE).toISOString(),
                    dispatchFinishedAt: new Date(T0 + i * MINUTE + 500).toISOString()
                });
                await writeReceiverRecord(records, {
                    recordKey         : `c5-${i}`,
                    subscriptionId    : subClass5,
                    state             : 'failed',
                    outcomeReason     : "opencode-server envelope requires 'agentIdentity'",
                    acceptedAt        : new Date(T0 + i * MINUTE).toISOString(),
                    dispatchFinishedAt: new Date(T0 + i * MINUTE + 500).toISOString()
                });
            }

            const routes = new Map([
                ['@neo-opus-ada',    [{id: subClass3, withdrawn: false, adapter: 'osascript'}]],
                ['@neo-opus-grace',  [{id: subClass4, withdrawn: false, adapter: 'osascript'}]],
                ['@neo-kimi-phoebe', [{id: subClass5, withdrawn: false, adapter: 'opencode-server'}]]
            ]);

            const peersWithCrossFamily = [
                {seat: '@neo-opus-ada',    routeFamily: 'osascript',       wakeState: 'undeliverable', participationStatus: 'active', asleep: false},
                {seat: '@neo-opus-vega',   routeFamily: 'osascript',       wakeState: 'reachable',     participationStatus: 'active', asleep: false},
                {seat: '@neo-gpt-emmy',    routeFamily: 'primary-session', wakeState: 'reachable',     participationStatus: 'active', asleep: false},
                {seat: '@neo-gemini-julia', routeFamily: 'primary-session', wakeState: 'reachable',    participationStatus: 'active', asleep: false}
            ];

            const makeService = peers => Neo.create(WakeSelfHealService, {
                recordsDir   : records,
                readRoutesFn : async () => routes,
                readPeersFn  : async () => ({peers, operatorIdentity: '@tobiu'}),
                readSeatAckFn: async () => ({turnPresence: null, lastMemoryAt: null}),
                sendA2aTaskFn: async payload => {
                    sentTasks.push(payload);
                    return {messageId: `MESSAGE:t-${sentTasks.length}`, taskState: 'Submitted'};
                }
            });

            // Pass 1:
            // - Class 3 (@neo-opus-ada, osascript) -> skips same-family Vega, routes to @neo-gpt-emmy!
            // - Class 4 (@neo-opus-grace, -25211) -> routes to operator @tobiu carrying exact -25211 dialog!
            // - Class 5 (@neo-kimi-phoebe, opencode-server) -> routes to @neo-opus-vega (first reachable differing family)!
            await makeService(peersWithCrossFamily).reconcile({now: T0 + 6 * MINUTE});

            expect(sentTasks).toHaveLength(3);
            expect(sentTasks[0]).toMatchObject({to: '@neo-gpt-emmy', task: {state: 'Submitted'}});
            expect(sentTasks[0].subject).toContain('[wake-repair]');
            expect(sentTasks[0].body).toContain('-2700 Target app lost frontmost status');
            expect(sentTasks[0].body).toContain('Owner-Scope Boundary');

            expect(sentTasks[1]).toMatchObject({to: '@tobiu', task: {state: 'Submitted'}});
            expect(sentTasks[1].body).toContain('osascript is not allowed assistive access (-25211)');

            expect(sentTasks[2]).toMatchObject({to: '@neo-opus-vega', task: {state: 'Submitted'}});
            expect(sentTasks[2].body).toContain("opencode-server envelope requires 'agentIdentity'");

            // Pass 2 inside 60m dedupe window (fresh service instance!) -> routes NOTHING!
            const pass2 = await makeService(peersWithCrossFamily).reconcile({now: T0 + 20 * MINUTE});
            expect(sentTasks).toHaveLength(3);
            expect(pass2.routed.every(item => item.status === 'suppressed-dedupe')).toBe(true);

            // Pass 3 after 60m dedupe window with NO reachable peers -> Class 3 now escalates to operator @tobiu!
            const beforePass3 = sentTasks.length;
            await makeService([]).reconcile({now: T0 + 70 * MINUTE});
            const pass3Sent = sentTasks.slice(beforePass3);
            expect(pass3Sent.every(msg => msg.to === '@tobiu')).toBe(true);
            expect(pass3Sent.some(msg => msg.body.includes('no-reachable-peer'))).toBe(true);
        } finally {
            await fs.rm(root, {recursive: true, force: true});
        }
    });

    test('AC-5 · non-vacuity: healthy delivering plane acts on nothing and routes nothing across a full window', async () => {
        const root    = await tmpRoot(),
              records = path.join(root, 'records');

        try {
            await writeReceiverRecord(records, {
                recordKey         : 'ok-1',
                subscriptionId    : 'WAKE_SUB:healthy-1',
                state             : 'delivered',
                acceptedAt        : new Date(T0).toISOString(),
                dispatchFinishedAt: new Date(T0 + 500).toISOString()
            });

            let actions = 0,
                routed  = 0;

            const service = Neo.create(WakeSelfHealService, {
                recordsDir                 : records,
                readRoutesFn               : async () => new Map([['@neo-gpt-emmy', [{id: 'WAKE_SUB:healthy-1', withdrawn: false, adapter: 'primary-session'}]]]),
                readPeersFn                : async () => ({peers: [{seat: '@neo-gpt-emmy', routeFamily: 'primary-session', wakeState: 'reachable', participationStatus: 'active'}], operatorIdentity: '@tobiu'}),
                relaunchReceiverFn         : async () => { actions++; return {ok: true, pid: 1}; },
                resumeSubscriptionAsOwnerFn: async () => { actions++; return {status: 'active'}; },
                sendA2aTaskFn              : async () => { routed++; return {messageId: 'MESSAGE:x'}; }
            });

            for (const offset of [0, 3 * MINUTE, 6 * MINUTE, 30 * MINUTE, 65 * MINUTE]) {
                const res = await service.reconcile({now: T0 + offset});
                expect(res.diagnoses).toEqual([]);
                expect(res.actions).toEqual([]);
                expect(res.routed).toEqual([]);
            }

            expect(actions).toBe(0);
            expect(routed).toBe(0);
            expect((await readWakeSelfHealLedger({dir: records})).reason).toBe('empty');
        } finally {
            await fs.rm(root, {recursive: true, force: true});
        }
    });

    test('LIVE SUBSTRATE · AC-2, AC-3, AC-6, AC-7 with real GraphService, WebhookDeliveryService, WakeSubscriptionService, MailboxService, TurnPresenceService, and WakeReceiverState', async () => {
        await GraphService.ready();

        const root          = await tmpRoot(),
              state         = new WakeReceiverState({stateDir: root}),
              originalFetch = global.fetch,
              originalTimer = global.setTimeout;

        await state.init();

        const seedIdentity = (id, accountType = 'agent') => {
            GraphService.upsertNode({
                id,
                type      : 'AgentIdentity',
                name      : id,
                properties: {
                    name               : id,
                    githubLogin        : id.replace(/^@/, ''),
                    accountType,
                    participationStatus: 'active'
                }
            });
        };

        const runAs = (identity, fn) => RequestContextService.run(
            {agentIdentityNodeId: identity, userId: normalizeUserId(identity)},
            fn
        );

        try {
            GraphService.upsertNode(SYSTEM_SENDER);
            seedIdentity('@tobiu', 'human');
            seedIdentity('@neo-live-emmy', 'agent');
            seedIdentity('@neo-live-ada', 'agent');
            seedIdentity('@neo-live-maryam', 'agent');

            // 1. Subscribe disposable Class 2 route for @neo-live-emmy and degrade it via real WebhookDeliveryService!
            const subAuto = await runAs('@neo-live-emmy', () => WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {url: 'http://127.0.0.1:1/wake', adapter: 'primary-session'}
            }));

            // Subscribe disposable intentionally-paused route for @neo-live-ada!
            const subPaused = await runAs('@neo-live-ada', () => WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {url: 'http://127.0.0.1:2/wake', adapter: 'osascript'}
            }));

            // Subscribe disposable Class 5 failing route for @neo-live-maryam!
            const subClass5 = await runAs('@neo-live-maryam', () => WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {url: 'http://127.0.0.1:3/wake', adapter: 'opencode-server'}
            }));

            // Foreign caller MUST be rejected when trying to pause @neo-live-ada's route.
            expect(() => runAs('@neo-live-emmy', () => recordIntentionalWakePause({
                subscriptionId: subPaused.subscriptionId,
                reason        : 'unauthorized-attempt',
                now           : T0
            }))).toThrow(/Permission denied/);

            // Owner records intentional pause on @neo-live-ada's route (AC-7).
            const paused = runAs('@neo-live-ada', () => recordIntentionalWakePause({
                subscriptionId: subPaused.subscriptionId,
                reason        : 'planned maintenance pause',
                now           : T0
            }));
            expect(paused.withdrawalProvenance).toBe(WITHDRAWAL_PROVENANCE.INTENTIONAL);

            // Real WebhookDeliveryService degrades @neo-live-emmy after 3 HTTP timeouts (automatic provenance!).
            WebhookDeliveryService.configure({attemptTimeoutSeconds: 1});
            WebhookDeliveryService.consecutiveFailures.clear();
            WebhookDeliveryService.degradedSubscriptions.clear();
            global.setTimeout = fn => originalTimer(fn, 1);
            global.fetch      = async () => { throw new Error('HTTP request timeout'); };

            const autoNode = GraphService.getUnscopedNodeRecord({id: subAuto.subscriptionId, writer: 'test'});
            for (let i = 0; i < 3; i++) {
                expect(await WebhookDeliveryService.deliver(autoNode, {eventId: `evt-timeout-${i}`})).toBe('failed');
            }
            global.setTimeout = originalTimer;
            global.fetch      = originalFetch;

            // Backdate withdrawnAt to T0 so it has been held > T at now = T0 + 10m.
            GraphService.upsertNode({
                id        : subAuto.subscriptionId,
                properties: {withdrawnAt: new Date(T0).toISOString()}
            });

            // Verify readWakeRoutesByIdentity({includeWithdrawalProvenance: true}) reads automatic vs intentional!
            const durableRoutes = await readWakeRoutesByIdentity({includeWithdrawalProvenance: true});
            const emmyRoute     = durableRoutes.get('@neo-live-emmy')?.find(r => r.id === subAuto.subscriptionId);
            const adaRoute      = durableRoutes.get('@neo-live-ada')?.find(r => r.id === subPaused.subscriptionId);
            expect(emmyRoute).toMatchObject({withdrawn: true, withdrawalProvenance: WITHDRAWAL_PROVENANCE.AUTOMATIC, degradedConsecutiveFailures: 3});
            expect(adaRoute).toMatchObject({withdrawn: true, withdrawalProvenance: WITHDRAWAL_PROVENANCE.INTENTIONAL});

            // Write 3 Class 5 failures for @neo-live-maryam into real receiver records!
            for (let i = 0; i < 3; i++) {
                await writeReceiverRecord(state.recordsDir, {
                    recordKey         : `live-c5-${i}`,
                    subscriptionId    : subClass5.subscriptionId,
                    state             : 'failed',
                    outcomeReason     : "opencode-server envelope requires 'agentIdentity'",
                    acceptedAt        : new Date(T0 + i * MINUTE).toISOString(),
                    dispatchFinishedAt: new Date(T0 + i * MINUTE + 500).toISOString()
                });
            }

            const service = Neo.create(WakeSelfHealService, {
                recordsDir      : state.recordsDir,
                operatorIdentity: '@tobiu',
                readPeersFn     : async () => ({
                    peers: [
                        {seat: '@neo-live-maryam', routeFamily: 'opencode-server', wakeState: 'undeliverable', participationStatus: 'active', asleep: false},
                        {seat: '@neo-live-emmy',   routeFamily: 'primary-session', wakeState: 'reachable',     participationStatus: 'active', asleep: false}
                    ],
                    operatorIdentity: '@tobiu'
                })
            });

            // Reconcile at T0 + 10m:
            // - @neo-live-emmy Class 2 automatically resumed owner-scoped!
            // - @neo-live-ada intentional pause untouched (stays degraded)!
            // - @neo-live-maryam Class 5 routes one real [wake-repair] task into @neo-live-emmy's real MailboxService!
            const pass1 = await service.reconcile({now: T0 + 10 * MINUTE});

            expect(pass1.actions.some(a => a.subscriptionId === subAuto.subscriptionId && a.status === 'executed' && a.ownerScoped === true)).toBe(true);
            expect(GraphService.getUnscopedNodeRecord({id: subAuto.subscriptionId, writer: 'test'}).properties.status).toBe('active');
            expect(WebhookDeliveryService.degradedSubscriptions.has(subAuto.subscriptionId)).toBe(false);
            expect(GraphService.getUnscopedNodeRecord({id: subPaused.subscriptionId, writer: 'test'}).properties.status).toBe('degraded');

            expect(pass1.routed).toHaveLength(1);
            expect(pass1.routed[0]).toMatchObject({status: 'peer-routed', recipient: '@neo-live-emmy'});

            const emmyInbox = await runAs('@neo-live-emmy', () => MailboxService.listMessages({
                box       : 'inbox',
                taskStates: ['Submitted']
            }));
            const repairTask = (emmyInbox.messages || []).find(m => String(m.subject || '').includes('[wake-repair]') && String(m.subject || '').includes('@neo-live-maryam'));
            expect(repairTask, 'real [wake-repair] A2A task must land in the reachable cross-family peer mailbox').toBeDefined();
            expect(repairTask.taskState || repairTask.task?.state).toBe('Submitted');

            // Witness AC-6 on live TurnPresenceService:
            // 1) Real delivered dispatch on receiver -> dispatch-restored (NOT healed!)
            const postResume = await state.accept({
                subscriptionId: subAuto.subscriptionId,
                eventId       : 'evt-live-delivered',
                envelope      : {eventType: 'wake/digest'},
                route         : {agentIdentity: '@neo-live-emmy'},
                acceptedAt    : new Date(T0 + 11 * MINUTE).toISOString()
            });
            await state.transition(postResume.record.recordKey, 'pending', 'delivered', {
                dispatchFinishedAt: new Date(T0 + 11 * MINUTE + 500).toISOString()
            });

            const pass2 = await service.reconcile({now: T0 + 12 * MINUTE});
            expect(pass2.receipts.find(r => r.subscriptionId === subAuto.subscriptionId)).toMatchObject({
                state : RECEIPT_STATES.DISPATCH_RESTORED,
                healed: false
            });

            // 2) Seat @neo-live-emmy records real turn presence post-dispatch -> agent-resumed (healed: true!)
            runAs('@neo-live-emmy', () => TurnPresenceService.recordTurnPresence({
                action: 'start',
                source: 'live-test-harness',
                now   : T0 + 12 * MINUTE + 30_000
            }));

            const pass3 = await service.reconcile({now: T0 + 13 * MINUTE});
            expect(pass3.receipts.find(r => r.subscriptionId === subAuto.subscriptionId)).toMatchObject({
                state    : RECEIPT_STATES.AGENT_RESUMED,
                healed   : true,
                ackSource: 'turn-presence'
            });

            // Verify prune keeps newest events atomically on wake-self-heal.ndjson
            const beforePrune = await readWakeSelfHealLedger({dir: state.recordsDir});
            expect(beforePrune.events.length).toBeGreaterThanOrEqual(4);
            expect(summarizeWakeSelfHealLedger(beforePrune.events).bySubscription[subAuto.subscriptionId].receipt.healed).toBe(true);

            const pruned = await pruneWakeSelfHealLedger({dir: state.recordsDir, maxEvents: 2});
            expect(pruned.retained).toBe(2);
            expect((await readWakeSelfHealLedger({dir: state.recordsDir})).events).toHaveLength(2);
            expect(WAKE_SELF_HEAL_LEDGER_FILE).toBe('wake-self-heal.ndjson');

            // Verify second AC-6 acknowledgement channel on live SQLite AGENT_MEMORY (`add_memory` post-dispatch).
            const subMemoryAck = await runAs('@neo-live-ada', () => WakeSubscriptionService.subscribe({
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {url: 'http://127.0.0.1:4/wake', adapter: 'primary-session'}
            }));
            GraphService.upsertNode({
                id        : subMemoryAck.subscriptionId,
                properties: {
                    status                     : 'degraded',
                    withdrawalProvenance       : WITHDRAWAL_PROVENANCE.AUTOMATIC,
                    withdrawalReason           : 'HTTP request timeout',
                    withdrawnAt                : new Date(T0).toISOString(),
                    withdrawnBy                : 'system:webhook-delivery',
                    degradedConsecutiveFailures: 3
                }
            });
            WakeSubscriptionService.subscriptionCache?.delete(subMemoryAck.subscriptionId);

            const memService = Neo.create(WakeSelfHealService, {
                recordsDir      : state.recordsDir,
                operatorIdentity: '@tobiu',
                readPeersFn     : async () => ({
                    peers           : [{seat: '@neo-live-ada', routeFamily: 'primary-session', wakeState: 'unreachable', participationStatus: 'active', asleep: false}],
                    operatorIdentity: '@tobiu'
                })
            });

            const memPass1 = await memService.reconcile({now: T0 + 20 * MINUTE});
            expect(memPass1.actions.some(a => a.subscriptionId === subMemoryAck.subscriptionId && a.status === 'executed')).toBe(true);

            const memDelivered = await state.accept({
                subscriptionId: subMemoryAck.subscriptionId,
                eventId       : 'evt-live-mem-delivered',
                envelope      : {eventType: 'wake/digest'},
                route         : {agentIdentity: '@neo-live-ada'},
                acceptedAt    : new Date(T0 + 21 * MINUTE).toISOString()
            });
            await state.transition(memDelivered.record.recordKey, 'pending', 'delivered', {
                dispatchFinishedAt: new Date(T0 + 21 * MINUTE + 500).toISOString()
            });

            const memPass2 = await memService.reconcile({now: T0 + 22 * MINUTE});
            expect(memPass2.receipts.find(r => r.subscriptionId === subMemoryAck.subscriptionId)).toMatchObject({
                state : RECEIPT_STATES.DISPATCH_RESTORED,
                healed: false
            });

            // Seat writes its own AGENT_MEMORY post-dispatch -> transitions to agent-resumed (`ackSource: 'add-memory'`).
            GraphService.upsertNode({
                id        : 'MEMORY:live-wake-ack-test',
                type      : 'AGENT_MEMORY',
                name      : 'post-wake-turn-memory',
                properties: {
                    agentIdentity: '@neo-live-ada',
                    timestamp    : new Date(T0 + 22 * MINUTE + 15_000).toISOString()
                }
            });

            const memPass3 = await memService.reconcile({now: T0 + 23 * MINUTE});
            expect(memPass3.receipts.find(r => r.subscriptionId === subMemoryAck.subscriptionId)).toMatchObject({
                state    : RECEIPT_STATES.AGENT_RESUMED,
                healed   : true,
                ackSource: 'add-memory'
            });
        } finally {
            global.setTimeout = originalTimer;
            global.fetch      = originalFetch;
            await fs.rm(root, {recursive: true, force: true});
        }
    });

    test('loadPeers maps live whoIsOnline sleep objects ({wakeAt}) and roster.asleep as asleep seats', async () => {
        const originalWhoIsOnline = WakeSubscriptionService.whoIsOnline;

        try {
            WakeSubscriptionService.whoIsOnline = async () => ({
                asleep: {'@neo-sleeping-peer': '2026-12-26T18:00:00.000Z'},
                agents: [
                    {
                        identity           : '@neo-sleeping-peer',
                        family             : 'gpt',
                        participationStatus: 'active',
                        wake               : {state: 'reachable'},
                        sleep              : {wakeAt: '2026-12-26T18:00:00.000Z'},
                        signals            : {}
                    },
                    {
                        identity           : '@neo-awake-peer',
                        family             : 'claude',
                        participationStatus: 'active',
                        wake               : {state: 'reachable'},
                        sleep              : null,
                        signals            : {}
                    }
                ]
            });

            const
                service = Neo.create(WakeSelfHealService),
                routes  = new Map([
                    ['@neo-sleeping-peer', [{id: 'WAKE_SUB:sleep', adapter: 'primary-session', withdrawn: false}]],
                    ['@neo-awake-peer',    [{id: 'WAKE_SUB:awake', adapter: 'opencode-server', withdrawn: false}]]
                ]),
                loaded  = await service.loadPeers(routes, T0);

            expect(loaded.seatInfoByIdentity.get('@neo-sleeping-peer').asleep).toBe(true);
            expect(loaded.seatInfoByIdentity.get('@neo-awake-peer').asleep).toBe(false);
        } finally {
            WakeSubscriptionService.whoIsOnline = originalWhoIsOnline;
        }
    });
});
