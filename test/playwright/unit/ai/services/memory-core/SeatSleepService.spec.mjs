import {setup} from '../../../../setup.mjs';

const appName = 'SeatSleepServiceTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}         from '@playwright/test';
import Neo                    from 'neo.mjs/src/Neo.mjs';
import * as core              from 'neo.mjs/src/core/_export.mjs';
import RequestContextService  from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import fs                     from 'fs';
import path                   from 'path';
import * as yaml              from 'js-yaml';
import {fileURLToPath}        from 'url';
import {buildOutputZodSchema} from '../../../../../../ai/mcp/validation/openApiValidator.mjs';
import {
    hasDeliverableWakeRoute,
    readActiveSeatSleep,
    readSeatSleepRecord
} from '../../../../../../ai/daemons/wake/seatSleep.mjs';
import {
    SUNSET_HANDOVER_TAG,
    holdsSeatWakes,
    readSleepingSeatDetails,
    readSleepingSeats,
    sunsetProperties
} from '../../../../../../ai/daemons/wake/sunsetReceipt.mjs';
import {
    runSeatSleepWakes,
    runSessionRotation
} from '../../../../../../ai/daemons/orchestrator/scheduling/sessionRotation.mjs';
import {match} from '../../../../../../ai/services/memory-core/heartbeatPulseEvaluator.mjs';

if (!Neo.get) Neo.get = () => null;

const repoRoot          = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..'),
      memoryCoreOpenApi = yaml.load(fs.readFileSync(path.join(repoRoot, 'ai/mcp/server/memory-core/openapi.yaml'), 'utf8')),
      setOutputSchema   = buildOutputZodSchema(memoryCoreOpenApi, memoryCoreOpenApi.paths['/seat-sleep/set'].post);

/**
 * @summary Cross-harness voluntary seat sleep (`set_seat_sleep`): durable wake holds without
 * sunsetting, early high-priority wake and `wakeEarly: false`, timed resume without rotation,
 * composition with sunset rotation, and `who_is_online` projection across all families.
 */
test.describe('Neo.ai.services.memory-core.SeatSleepService', () => {
    test.describe.configure({mode: 'serial'});

    let GraphService, LifecycleService, SeatSleepService, WakeSubscriptionService;

    const NOW_MS    = Date.now(),
          HOUR_MS   = 60 * 60 * 1000,
          T0        = new Date(NOW_MS - 3 * HOUR_MS).toISOString(),
          T1        = new Date(NOW_MS - 2 * HOUR_MS).toISOString(),
          T2        = new Date(NOW_MS - HOUR_MS).toISOString(),
          WAKE_AT   = new Date(NOW_MS + 5 * HOUR_MS).toISOString(),
          PAST_WAKE = new Date(NOW_MS + 5 * HOUR_MS + 60 * 1000).toISOString(),
          TOO_FAR   = new Date(NOW_MS + 45 * 24 * HOUR_MS).toISOString(),
          WINDOW_MS = 30 * 60 * 1000,
          operator  = {userId: 'tobiu',   agentIdentityNodeId: '@tobiu'},
          maryam    = {userId: 'maryam',  agentIdentityNodeId: '@neo-gemini-maryam'},
          euclid    = {userId: 'euclid',  agentIdentityNodeId: '@neo-gpt-euclid'},
          mnemo     = {userId: 'mnemo',   agentIdentityNodeId: '@neo-fable-mnemosyne'},
          as        = (ctx, fn)             => RequestContextService.run(ctx, fn),
          set       = (ctx, args, now = T0) => as(ctx, () => SeatSleepService.setSeatSleep({now, ...args})),
          sqlite    = ()                    => GraphService.db.storage.db;

    const addSubscription = ({id, agentIdentity, trigger = 'SENT_TO_ME', harnessTarget = 'a2a-webhook', status = 'active'}) => {
        GraphService.upsertNode({
            id,
            type      : 'WAKE_SUBSCRIPTION',
            name      : id,
            properties: {
                agentIdentity,
                trigger,
                harnessTarget,
                status,
                sharedEntity: true
            }
        });
    };

    const addDirectMessage = ({id, from, to, sentAt, priority = 'normal', wakeSuppressed = false, readAt = null, taggedConcepts = [], wakeAt, wakeEarly}) => {
        GraphService.upsertNode({
            id,
            type      : 'MESSAGE',
            name      : id,
            properties: {
                from,
                to,
                subject     : id,
                bodyText    : id,
                priority,
                sentAt,
                readAt,
                archivedAt  : null,
                wakeSuppressed,
                taggedConcepts,
                sharedEntity: true,
                ...(wakeAt !== undefined ? {wakeAt} : {}),
                ...(wakeEarly !== undefined ? {wakeEarly} : {})
            }
        });
    };

    test.beforeAll(async () => {
        GraphService            = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        LifecycleService        = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
        SeatSleepService        = (await import('../../../../../../ai/services/memory-core/SeatSleepService.mjs')).default;
        WakeSubscriptionService = (await import('../../../../../../ai/services/memory-core/WakeSubscriptionService.mjs')).default;

        if (!LifecycleService._initPromise) {
            await LifecycleService.initAsync();
        } else {
            await LifecycleService.ready();
        }
    });

    test.afterAll(async () => {
        const {cleanupChromaManager} = await import('./util.mjs');
        await cleanupChromaManager();
    });

    test.beforeEach(async () => {
        GraphService.db.nodes.clear();
        GraphService.db.edges.clear();
        GraphService.db.vicinityLoadedNodes.clear();
        await GraphService.db.storage.clear();
        GraphService.db.storage.db.exec('DELETE FROM GraphLog');

        GraphService.upsertNode({id: '@tobiu',               type: 'AgentIdentity', name: 'Tobi',      properties: {accountType: 'human', githubLogin: 'tobiu'}});
        GraphService.upsertNode({id: '@neo-gemini-maryam',   type: 'AgentIdentity', name: 'Maryam',    properties: {accountType: 'agent', githubLogin: 'neo-gemini-maryam'}});
        GraphService.upsertNode({id: '@neo-gpt-euclid',      type: 'AgentIdentity', name: 'Euclid',    properties: {accountType: 'agent', githubLogin: 'neo-gpt-euclid'}});
        GraphService.upsertNode({id: '@neo-fable-mnemosyne', type: 'AgentIdentity', name: 'Mnemosyne', properties: {accountType: 'agent', githubLogin: 'neo-fable-mnemosyne'}});
    });

    test('AC-1 & AC-5: any harness with a push or pull wake route sleeps and wakes without SESSION_ROTATE', () => {
        // Antigravity (push) and Codex (pull) have NO SESSION_ROTATE route.
        addSubscription({id: 'WAKE_SUB:maryam-push', agentIdentity: '@neo-gemini-maryam', harnessTarget: 'a2a-webhook'});
        addSubscription({id: 'WAKE_SUB:euclid-pull', agentIdentity: '@neo-gpt-euclid',    harnessTarget: 'none'});

        const pushRes = set(maryam, {action: 'sleep', wakeAt: WAKE_AT, reason: 'weekly budget reset'});
        expect(() => setOutputSchema.parse(pushRes)).not.toThrow();
        expect(pushRes).toEqual({
            seatSleep: {
                identity : '@neo-gemini-maryam',
                state    : 'asleep',
                since    : T0,
                wakeAt   : WAKE_AT,
                wakeEarly: true,
                reason   : 'weekly budget reset',
                setBy    : '@neo-gemini-maryam'
            },
            changed: true
        });

        const pullRes = set(euclid, {action: 'sleep', wakeAt: String(Date.parse(WAKE_AT))});
        expect(pullRes.changed).toBe(true);
        expect(pullRes.seatSleep.wakeAt).toBe(WAKE_AT);

        // Idempotent repeat reports changed: false; updating reason reports changed: true.
        expect(set(maryam, {action: 'sleep', wakeAt: WAKE_AT, reason: 'weekly budget reset'}, T1).changed).toBe(false);
        expect(set(maryam, {action: 'sleep', wakeAt: WAKE_AT, reason: 'updated'}, T1).changed).toBe(true);

        // Operator-only sleep requires no wake route at all.
        const opSleep = set(mnemo, {action: 'sleep', wakeAt: 'operator', reason: 'paused until Monday'});
        expect(opSleep.seatSleep).toMatchObject({state: 'asleep', wakeAt: 'operator', wakeEarly: false});

        // Shared entity is readable across tenant boundaries and holds wakes.
        expect(as(euclid, () => GraphService.getNodeRecord({id: 'SEAT_SLEEP:@neo-gemini-maryam'}))?.properties.state).toBe('asleep');
        expect(holdsSeatWakes(sqlite(), '@neo-gemini-maryam', {now: Date.parse(T1), windowMs: WINDOW_MS})).toBe(true);
        expect(holdsSeatWakes(sqlite(), '@neo-gpt-euclid',    {now: Date.parse(T1), windowMs: WINDOW_MS})).toBe(true);
        expect(holdsSeatWakes(sqlite(), '@neo-fable-mnemosyne', {now: Date.parse(T1), windowMs: WINDOW_MS})).toBe(true);

        // Manual wake clears sleep immediately and is idempotent on repeat.
        const woke = set(maryam, {action: 'wake'}, T1);
        expect(() => setOutputSchema.parse(woke)).not.toThrow();
        expect(woke).toEqual({
            seatSleep: {
                identity  : '@neo-gemini-maryam',
                state     : 'awake',
                since     : null,
                wakeAt    : null,
                wakeEarly : null,
                reason    : null,
                setBy     : '@neo-gemini-maryam',
                wokenAt   : T1,
                wakeReason: 'manual'
            },
            changed: true
        });
        expect(holdsSeatWakes(sqlite(), '@neo-gemini-maryam', {now: Date.parse(T1), windowMs: WINDOW_MS})).toBe(false);
        expect(set(maryam, {action: 'wake'}, T2).changed).toBe(false);

        // Human operator may wake another seat explicitly.
        const opWake = set(operator, {action: 'wake', targetIdentity: '@neo-fable-mnemosyne'}, T2);
        expect(opWake.changed).toBe(true);
        expect(opWake.seatSleep.setBy).toBe('@tobiu');
        expect(holdsSeatWakes(sqlite(), '@neo-fable-mnemosyne', {now: Date.parse(T2), windowMs: WINDOW_MS})).toBe(false)
    });

    test('AC-7: refuses unbound identity, cross-seat agent mutations, invalid inputs, and missing wake routes', () => {
        addSubscription({id: 'WAKE_SUB:maryam-push', agentIdentity: '@neo-gemini-maryam', harnessTarget: 'a2a-webhook'});
        // A SESSION_ROTATE-only route does not satisfy timed non-sunset wake.
        addSubscription({id: 'WAKE_SUB:mnemo-rotate', agentIdentity: '@neo-fable-mnemosyne', trigger: 'SESSION_ROTATE', harnessTarget: 'a2a-webhook'});

        expect(() => SeatSleepService.setSeatSleep({action: 'sleep', wakeAt: WAKE_AT, now: T0})).toThrow(/identity/i);
        expect(() => set(maryam, {action: 'snooze', wakeAt: WAKE_AT})).toThrow(/Invalid action/);
        expect(() => set(maryam, {action: 'sleep', wakeAt: WAKE_AT, targetIdentity: '@neo-gpt-euclid'})).toThrow(/Refused: only the seat itself or the human operator/);
        expect(() => set(maryam, {action: 'wake', targetIdentity: '@neo-gpt-euclid'})).toThrow(/Refused: only the seat itself or the human operator/);
        expect(() => set(maryam, {action: 'sleep'})).toThrow(/wakeAt is required/);
        expect(() => set(maryam, {action: 'sleep', wakeAt: T0})).toThrow(/Invalid wakeAt/);
        expect(() => set(maryam, {action: 'sleep', wakeAt: '2026-12-13T14:00:00'})).toThrow(/Invalid wakeAt/);
        expect(() => set(maryam, {action: 'sleep', wakeAt: TOO_FAR})).toThrow(/Invalid wakeAt/);
        expect(() => set(maryam, {action: 'sleep', wakeAt: 'operator', wakeEarly: true})).toThrow(/wakeEarly needs a timed wakeAt/);
        expect(() => set(maryam, {action: 'sleep', wakeAt: WAKE_AT, wakeEarly: 'yes'})).toThrow(/Invalid wakeEarly/);
        expect(() => set(maryam, {action: 'sleep', wakeAt: WAKE_AT, reason: 'x'.repeat(241)})).toThrow(/maximum length/);
        expect(() => set(maryam, {action: 'wake', wakeAt: WAKE_AT})).toThrow(/apply to action 'sleep' only/);
        expect(() => set(maryam, {action: 'wake', reason: 'done'})).toThrow(/apply to action 'sleep' only/);
        expect(() => set(euclid, {action: 'sleep', wakeAt: WAKE_AT})).toThrow(/no active push or pull wake route/);
        expect(() => set(mnemo, {action: 'sleep', wakeAt: WAKE_AT})).toThrow(/no active push or pull wake route/);

        expect(hasDeliverableWakeRoute(sqlite(), '@neo-fable-mnemosyne')).toBe(false);
        expect(readSeatSleepRecord(sqlite(), '@neo-gpt-euclid')).toBeNull()
    });

    test('AC-2: holds normal/low/open-work wakes, wakes early on high-priority 1:1 DM without snap-back, and honors wakeEarly: false', async () => {
        addSubscription({id: 'WAKE_SUB:maryam-pull', agentIdentity: '@neo-gemini-maryam', harnessTarget: 'none'});
        addSubscription({id: 'WAKE_SUB:euclid-push', agentIdentity: '@neo-gpt-euclid',    harnessTarget: 'a2a-webhook'});

        // Pre-sleep high-priority mail (earlier AND same-millisecond before sleep) must stay suppressed.
        addDirectMessage({id: 'MESSAGE:pre-early', from: '@tobiu', to: '@neo-gemini-maryam', sentAt: '2026-12-13T09:59:59.000Z', priority: 'high'});
        addDirectMessage({id: 'MESSAGE:pre-same',  from: '@tobiu', to: '@neo-gemini-maryam', sentAt: T0, priority: 'high'});

        set(maryam, {action: 'sleep', wakeAt: WAKE_AT, wakeEarly: true});
        set(euclid, {action: 'sleep', wakeAt: WAKE_AT, wakeEarly: false});

        // Pre-sleep mail (including same-ms) does NOT break the new sleep window.
        expect(holdsSeatWakes(sqlite(), '@neo-gemini-maryam', {now: Date.parse(T0), windowMs: WINDOW_MS})).toBe(true);

        // Normal DM, high-priority broadcast, and wake-suppressed high-priority DM stay held.
        addDirectMessage({id: 'MESSAGE:norm-1', from: '@neo-gpt-euclid', to: '@neo-gemini-maryam', sentAt: T1, priority: 'normal'});
        addDirectMessage({id: 'MESSAGE:bc-1',   from: '@neo-gpt-euclid', to: 'AGENT:*',            sentAt: T1, priority: 'high'});
        addDirectMessage({id: 'MESSAGE:supp-1', from: '@neo-gpt-euclid', to: '@neo-gemini-maryam', sentAt: T1, priority: 'high', wakeSuppressed: true});

        expect(holdsSeatWakes(sqlite(), '@neo-gemini-maryam', {now: Date.parse(T1), windowMs: WINDOW_MS})).toBe(true);

        const heldPoll = await as(maryam, () => WakeSubscriptionService.pollDigest({subscriptionId: 'WAKE_SUB:maryam-pull', sinceLogId: 1}));
        expect(heldPoll).toMatchObject({pending: 0, watermark: 1});
        expect(heldPoll.reason).toContain(`held while the seat sleeps until ${WAKE_AT}`);

        // Non-suppressed high-priority 1:1 DM breaks sleep for wakeEarly: true, but NOT for wakeEarly: false.
        addDirectMessage({id: 'MESSAGE:hi-1', from: '@tobiu', to: '@neo-gemini-maryam', sentAt: T2, priority: 'high'});
        addDirectMessage({id: 'MESSAGE:hi-2', from: '@tobiu', to: '@neo-gpt-euclid',    sentAt: T2, priority: 'high'});

        expect(holdsSeatWakes(sqlite(), '@neo-gemini-maryam', {now: Date.parse(T2), windowMs: WINDOW_MS})).toBe(false);
        expect(readActiveSeatSleep(sqlite(), '@neo-gemini-maryam', Date.parse(T2))).toBeNull();
        expect(holdsSeatWakes(sqlite(), '@neo-gpt-euclid', {now: Date.parse(T2), windowMs: WINDOW_MS})).toBe(true);

        // Marking the early-waker DM read AND archiving it before the scheduler sweeps must NOT snap back asleep.
        sqlite().prepare("UPDATE Nodes SET data = json_set(data, '$.properties.readAt', ?, '$.properties.archivedAt', ?) WHERE id = ?").run(T2, T2, 'MESSAGE:hi-1');
        expect(holdsSeatWakes(sqlite(), '@neo-gemini-maryam', {now: Date.parse(T2), windowMs: WINDOW_MS})).toBe(false);
        expect(readActiveSeatSleep(sqlite(), '@neo-gemini-maryam', Date.parse(T2))).toBeNull();

        // Same-millisecond post-sleep high-priority DM also survives both mark_read and archive_message before sweep.
        set(maryam, {action: 'sleep', wakeAt: WAKE_AT, wakeEarly: true}, T2);
        expect(holdsSeatWakes(sqlite(), '@neo-gemini-maryam', {now: Date.parse(T2), windowMs: WINDOW_MS})).toBe(true);
        addDirectMessage({id: 'MESSAGE:hi-same-ms', from: '@tobiu', to: '@neo-gemini-maryam', sentAt: T2, priority: 'high'});
        expect(holdsSeatWakes(sqlite(), '@neo-gemini-maryam', {now: Date.parse(T2), windowMs: WINDOW_MS})).toBe(false);
        sqlite().prepare("UPDATE Nodes SET data = json_set(data, '$.properties.readAt', ?, '$.properties.archivedAt', ?) WHERE id = ?").run(T2, T2, 'MESSAGE:hi-same-ms');
        expect(holdsSeatWakes(sqlite(), '@neo-gemini-maryam', {now: Date.parse(T2), windowMs: WINDOW_MS})).toBe(false);
        expect(readActiveSeatSleep(sqlite(), '@neo-gemini-maryam', Date.parse(T2))).toBeNull()
    });

    test('AC-3: timed wakeAt elapses for push and pull-only seats -> real WakeSubscriptionService emitter delivers once, retries on skip/throw, no rotation', async () => {
        addSubscription({id: 'WAKE_SUB:maryam-push', agentIdentity: '@neo-gemini-maryam', harnessTarget: 'a2a-webhook'});
        addSubscription({id: 'WAKE_SUB:euclid-pull', agentIdentity: '@neo-gpt-euclid',    harnessTarget: 'none'});
        addSubscription({id: 'WAKE_SUB:mnemo-push',  agentIdentity: '@neo-fable-mnemosyne', harnessTarget: 'a2a-webhook'});
        addSubscription({id: 'WAKE_SUB:mnemo-rot',   agentIdentity: '@neo-fable-mnemosyne', trigger: 'SESSION_ROTATE', harnessTarget: 'a2a-webhook'});

        // Heartbeat pulses never match SESSION_ROTATE routes, and match both push and pull ('none') routes.
        const trace = {entity_type: 'heartbeat_pulse', entity_id: 'HEARTBEAT_PULSE:@neo-fable-mnemosyne:p1', log_id: 7};
        expect(match({trigger: 'SESSION_ROTATE', harnessTarget: 'a2a-webhook', agentIdentity: '@neo-fable-mnemosyne'}, {}, trace)).toBeNull();
        expect(match({trigger: 'SENT_TO_ME',     harnessTarget: 'a2a-webhook', agentIdentity: '@neo-fable-mnemosyne'}, {}, trace)).toMatchObject({type: 'heartbeat_pulse'});
        expect(match({trigger: 'SENT_TO_ME',     harnessTarget: 'none',        agentIdentity: '@neo-fable-mnemosyne'}, {}, trace)).toMatchObject({type: 'heartbeat_pulse'});

        // Pull-only consumer establishes baseline watermark with zero unread mail before sleeping.
        const baseline = await as(euclid, () => WakeSubscriptionService.pollDigest({subscriptionId: 'WAKE_SUB:euclid-pull', sinceLogId: 0}));
        expect(baseline.pending).toBe(0);

        set(maryam, {action: 'sleep', wakeAt: WAKE_AT, wakeEarly: false});
        set(euclid, {action: 'sleep', wakeAt: WAKE_AT, wakeEarly: false});

        // Before wakeAt: nothing emitted.
        expect(await runSeatSleepWakes({
            db           : sqlite(),
            emitWakePulse: opts => WakeSubscriptionService.emitHeartbeatPulse(opts),
            windowMs     : WINDOW_MS,
            now          : Date.parse(T2)
        })).toEqual({woken: 0, settledEarly: 0, handedToRotation: 0, deferred: 0});

        // First attempt at wakeAt throws for push seat and skips for pull seat: timer MUST NOT be consumed!
        const failedPass = await runSeatSleepWakes({
            db           : sqlite(),
            emitWakePulse: async ({targetIdentity}) => {
                if (targetIdentity === '@neo-gemini-maryam') throw new Error('simulated push storage error');
                return {status: 'skipped', reason: 'route-temporarily-inactive', targetIdentity}
            },
            windowMs: WINDOW_MS,
            now     : Date.parse(PAST_WAKE)
        });
        expect(failedPass).toEqual({woken: 0, settledEarly: 0, handedToRotation: 0, deferred: 2});
        expect(readSeatSleepRecord(sqlite(), '@neo-gemini-maryam')).toMatchObject({state: 'asleep', wakeDelivery: {state: 'retry', lastStatus: 'error'}});
        expect(readSeatSleepRecord(sqlite(), '@neo-gpt-euclid')).toMatchObject({state: 'asleep', wakeDelivery: {state: 'retry', lastStatus: 'skipped'}});

        // Recovery pass through real WakeSubscriptionService.emitHeartbeatPulse emits once for each seat.
        const delivered = [];
        const rotRun    = await runSessionRotation({
            db                         : sqlite(),
            deliver                    : async (_sub, env) => { delivered.push(env); return 'delivered' },
            emitWakePulse              : opts => WakeSubscriptionService.emitHeartbeatPulse(opts),
            operatorPresence           : {mode: 'away', until: null},
            windowMs                   : WINDOW_MS,
            minIntervalMs              : 5 * 60 * 1000,
            deliveredWithoutSuccessorMs: 10 * 60 * 1000,
            writeLog                   : () => {},
            now                        : Date.parse(PAST_WAKE) + 30_000
        });
        expect(rotRun).toMatchObject({requested: 0});
        expect(delivered).toEqual([]);
        expect(readSeatSleepRecord(sqlite(), '@neo-gemini-maryam')).toMatchObject({state: 'awake', wakeReason: 'scheduled', wakeDelivery: {state: 'emitted'}});
        expect(readSeatSleepRecord(sqlite(), '@neo-gpt-euclid')).toMatchObject({state: 'awake', wakeReason: 'scheduled', wakeDelivery: {state: 'emitted'}});

        // Real poll-only consumer gets the wake digest with ZERO mail, then sees 0 pending after advancing watermark.
        const pullWake = await as(euclid, () => WakeSubscriptionService.pollDigest({subscriptionId: 'WAKE_SUB:euclid-pull', sinceLogId: baseline.watermark}));
        expect(pullWake.pending).toBe(1);
        expect(pullWake.eventsReplayed).toBe(1);
        expect(pullWake.digest).toContain('[WAKE]');
        expect(pullWake.digest).toContain('1 heartbeat pulses');

        const afterPoll = await as(euclid, () => WakeSubscriptionService.pollDigest({subscriptionId: 'WAKE_SUB:euclid-pull', sinceLogId: pullWake.watermark}));
        expect(afterPoll.pending).toBe(0);

        // Further scheduler sweep emits zero duplicate pulses and zero rotations.
        const pulseCountBefore = sqlite().prepare("SELECT COUNT(*) AS c FROM GraphLog WHERE entity_type = 'heartbeat_pulse'").get().c;
        expect(await runSeatSleepWakes({
            db           : sqlite(),
            emitWakePulse: opts => WakeSubscriptionService.emitHeartbeatPulse(opts),
            windowMs     : WINDOW_MS,
            now          : Date.parse(PAST_WAKE) + 90_000
        })).toEqual({woken: 0, settledEarly: 0, handedToRotation: 0, deferred: 0});
        expect(sqlite().prepare("SELECT COUNT(*) AS c FROM GraphLog WHERE entity_type = 'heartbeat_pulse'").get().c).toBe(pulseCountBefore)
    });

    test('AC-4: sunset while asleep holds rotation without expiring, wakes cleanly on schedule, and allows wakeAt: operator without rotation route', async () => {
        // Non-rotatable seat can send sunset handover with wakeAt: 'operator', still refused timed wakeAt.
        expect(sunsetProperties(sqlite(), {
            from          : '@neo-gemini-maryam',
            to            : '@neo-gemini-maryam',
            taggedConcepts: [SUNSET_HANDOVER_TAG],
            wakeAt        : 'operator',
            now           : Date.parse(T0)
        })).toEqual({wakeAt: 'operator'});
        expect(() => sunsetProperties(sqlite(), {
            from          : '@neo-gemini-maryam',
            to            : '@neo-gemini-maryam',
            taggedConcepts: [SUNSET_HANDOVER_TAG],
            wakeAt        : WAKE_AT,
            now           : Date.parse(T0)
        })).toThrow(/no rotation route/);

        addDirectMessage({
            id            : 'MESSAGE:maryam-op-sunset',
            from          : '@neo-gemini-maryam',
            to            : '@neo-gemini-maryam',
            sentAt        : T0,
            taggedConcepts: [SUNSET_HANDOVER_TAG],
            wakeAt        : 'operator'
        });
        expect(holdsSeatWakes(sqlite(), '@neo-gemini-maryam', {now: Date.parse(T2), windowMs: WINDOW_MS})).toBe(true);
        expect(readSleepingSeats(sqlite(), {now: Date.parse(T2), windowMs: WINDOW_MS})['@neo-gemini-maryam']).toBe('operator');

        // Rotatable seat sleeps via set_seat_sleep, then sunsets WITHOUT wakeAt on the handover.
        addSubscription({id: 'WAKE_SUB:mnemo-push', agentIdentity: '@neo-fable-mnemosyne', harnessTarget: 'a2a-webhook'});
        addSubscription({id: 'WAKE_SUB:mnemo-rot',  agentIdentity: '@neo-fable-mnemosyne', trigger: 'SESSION_ROTATE', harnessTarget: 'a2a-webhook'});

        set(mnemo, {action: 'sleep', wakeAt: WAKE_AT, wakeEarly: false});
        addDirectMessage({
            id            : 'MESSAGE:mnemo-sunset',
            from          : '@neo-fable-mnemosyne',
            to            : '@neo-fable-mnemosyne',
            sentAt        : T1,
            taggedConcepts: [SUNSET_HANDOVER_TAG]
        });

        const delivered = [], pulses = [];
        // Well past windowMs (2h after T0 / 1h after T1), seat is STILL asleep — never rotates early or marks incomplete!
        const midRun = await runSessionRotation({
            db                         : sqlite(),
            deliver                    : async (_sub, env) => { delivered.push(env); return 'delivered' },
            operatorPresence           : {mode: 'away', until: null},
            windowMs                   : WINDOW_MS,
            minIntervalMs              : 5 * 60 * 1000,
            deliveredWithoutSuccessorMs: 10 * 60 * 1000,
            writeLog                   : () => {},
            now                        : Date.parse(T2)
        });
        expect(midRun).toMatchObject({waiting: 1, requested: 0, incomplete: 0});
        expect(delivered).toEqual([]);

        // At wakeAt: runSeatSleepWakes hands off to sessionRotation without emitting a pulse to the dead session.
        const wakePass = await runSeatSleepWakes({
            db           : sqlite(),
            emitWakePulse: async opts => { pulses.push(opts); return {status: 'emitted'} },
            windowMs     : WINDOW_MS,
            now          : Date.parse(PAST_WAKE)
        });
        expect(wakePass).toEqual({woken: 0, settledEarly: 0, handedToRotation: 1, deferred: 0});
        expect(pulses).toEqual([]);

        const rotRun = await runSessionRotation({
            db                         : sqlite(),
            deliver                    : async (_sub, env) => { delivered.push(env); return 'delivered' },
            operatorPresence           : {mode: 'away', until: null},
            windowMs                   : WINDOW_MS,
            minIntervalMs              : 5 * 60 * 1000,
            deliveredWithoutSuccessorMs: 10 * 60 * 1000,
            writeLog                   : () => {},
            now                        : Date.parse(PAST_WAKE)
        });
        expect(rotRun).toMatchObject({requested: 1, incomplete: 0});
        expect(delivered).toHaveLength(1)
    });

    test('AC-6: who_is_online exposes sleeping seats from all families and clears them once awake', async () => {
        addSubscription({id: 'WAKE_SUB:maryam-push', agentIdentity: '@neo-gemini-maryam',   harnessTarget: 'a2a-webhook'});
        addSubscription({id: 'WAKE_SUB:euclid-pull', agentIdentity: '@neo-gpt-euclid',      harnessTarget: 'none'});
        addSubscription({id: 'WAKE_SUB:mnemo-push',  agentIdentity: '@neo-fable-mnemosyne', harnessTarget: 'a2a-webhook'});

        set(maryam, {action: 'sleep', wakeAt: WAKE_AT, reason: 'gemini budget'});
        set(euclid, {action: 'sleep', wakeAt: 'operator', reason: 'operator quiet'});
        set(mnemo,  {action: 'sleep', wakeAt: WAKE_AT, wakeEarly: false, reason: 'fable weekly limit'});

        const details = readSleepingSeatDetails(sqlite(), {now: Date.parse(T1), windowMs: WINDOW_MS});
        expect(details.get('@neo-gemini-maryam')).toMatchObject({wakeAt: WAKE_AT, wakeEarly: true, reason: 'gemini budget', source: 'seat_sleep'});
        expect(details.get('@neo-gpt-euclid')).toMatchObject({wakeAt: 'operator', wakeEarly: false, reason: 'operator quiet', source: 'seat_sleep'});
        expect(details.get('@neo-fable-mnemosyne')).toMatchObject({wakeAt: WAKE_AT, wakeEarly: false, reason: 'fable weekly limit', source: 'seat_sleep'});

        const terse   = await WakeSubscriptionService.whoIsOnline({now: T1}),
              verbose = await WakeSubscriptionService.whoIsOnline({verbose: true, now: T1});

        expect(terse.asleep).toEqual({
            '@neo-gemini-maryam'  : WAKE_AT,
            '@neo-gpt-euclid'     : 'operator',
            '@neo-fable-mnemosyne': WAKE_AT
        });
        expect(verbose.asleep).toEqual(terse.asleep);
        expect(verbose.agents.find(a => a.identity === '@neo-gemini-maryam')?.sleep).toMatchObject({
            wakeAt   : WAKE_AT,
            wakeEarly: true,
            reason   : 'gemini budget',
            source   : 'seat_sleep'
        });

        set(maryam, {action: 'wake'}, T2);
        const afterWake = await WakeSubscriptionService.whoIsOnline({verbose: true, now: T2});
        expect(afterWake.asleep['@neo-gemini-maryam']).toBeUndefined();
        expect(afterWake.agents.find(a => a.identity === '@neo-gemini-maryam')?.sleep).toBeNull();
        expect(afterWake.asleep['@neo-gpt-euclid']).toBe('operator');
        expect(afterWake.asleep['@neo-fable-mnemosyne']).toBe(WAKE_AT)
    });

    test('hard quota projection and recovery never overwrite an operator-only sleep',async()=>{
        const TurnPresenceService = (await import('../../../../../../ai/services/memory-core/TurnPresenceService.mjs')).default;
        set(euclid,{action:'sleep',wakeAt:'operator',reason:'operator pause'});
        await as(euclid,()=>TurnPresenceService.recordTurnPresence({action:'capacity',now:T1,capacity:{
            observedAt:T1,source:'codex-desktop-rate-limit-observer',windows:[{kind:'seat-quota',percentUsed:100,resetsAt:WAKE_AT}]
        }}));
        const first = await WakeSubscriptionService.whoIsOnline({now:T1});
        expect(first.asleep['@neo-gpt-euclid']).toBe('operator');
        expect(first.rateLimited['@neo-gpt-euclid']).toBe(WAKE_AT);
        await as(euclid,()=>TurnPresenceService.recordTurnPresence({action:'terminal',terminalState:'completed',source:'add_memory',now:T2}));
        const recovered = await WakeSubscriptionService.whoIsOnline({now:T2});
        expect(recovered.rateLimited?.['@neo-gpt-euclid']).toBeUndefined();
        expect(recovered.asleep['@neo-gpt-euclid']).toBe('operator');
    });

    test('AC-4 & AC-5: set_seat_sleep({action: wake}) wakes a legacy sunset-handover sleep early and routes through MCP toolService', async () => {
        const {callTool} = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs');

        addSubscription({id: 'WAKE_SUB:mnemo-push', agentIdentity: '@neo-fable-mnemosyne', harnessTarget: 'a2a-webhook'});
        addSubscription({id: 'WAKE_SUB:mnemo-rot',  agentIdentity: '@neo-fable-mnemosyne', trigger: 'SESSION_ROTATE', harnessTarget: 'a2a-webhook'});
        addDirectMessage({
            id            : 'MESSAGE:mnemo-legacy-sleep',
            from          : '@neo-fable-mnemosyne',
            to            : '@neo-fable-mnemosyne',
            sentAt        : T0,
            taggedConcepts: [SUNSET_HANDOVER_TAG],
            wakeAt        : WAKE_AT,
            wakeEarly     : false
        });

        expect(readSleepingSeats(sqlite(), {now: Date.parse(T1), windowMs: WINDOW_MS})['@neo-fable-mnemosyne']).toBe(WAKE_AT);

        // Operator wakes the legacy sunset-handover seat early via set_seat_sleep.
        const woke = set(operator, {action: 'wake', targetIdentity: '@neo-fable-mnemosyne'}, T1);
        expect(woke.changed).toBe(true);
        expect(readSleepingSeats(sqlite(), {now: Date.parse(T1), windowMs: WINDOW_MS})['@neo-fable-mnemosyne']).toBeUndefined();

        const delivered = [];
        const rotRun    = await runSessionRotation({
            db                         : sqlite(),
            deliver                    : async (_sub, env) => { delivered.push(env); return 'delivered' },
            operatorPresence           : {mode: 'present', until: null},
            windowMs                   : WINDOW_MS,
            minIntervalMs              : 5 * 60 * 1000,
            deliveredWithoutSuccessorMs: 10 * 60 * 1000,
            writeLog                   : () => {},
            now                        : Date.parse(T1)
        });
        expect(rotRun).toMatchObject({requested: 1, incomplete: 0});
        expect(delivered).toHaveLength(1);

        // Real MCP callTool dispatch works end-to-end with server-derived caller identity.
        const mcpSleep = await as(maryam, () => callTool('set_seat_sleep', {
            action: 'sleep',
            wakeAt: 'operator',
            reason: 'quiet window via MCP'
        }));
        expect(() => setOutputSchema.parse(mcpSleep)).not.toThrow();
        expect(mcpSleep.seatSleep).toMatchObject({
            identity : '@neo-gemini-maryam',
            state    : 'asleep',
            wakeAt   : 'operator',
            wakeEarly: false,
            reason   : 'quiet window via MCP'
        });
        const mcpWake = await as(maryam, () => callTool('set_seat_sleep', {action: 'wake'}));
        expect(mcpWake.changed).toBe(true);
        expect(mcpWake.seatSleep.state).toBe('awake')
    })
});
