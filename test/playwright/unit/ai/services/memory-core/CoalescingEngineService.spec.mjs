import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'CoalescingEngineServiceTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}  from '@playwright/test';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import StateProvider   from 'neo.mjs/src/state/Provider.mjs';
import fs              from 'fs-extra';
import path            from 'path';
import {fileURLToPath} from 'url';

// Pure policy modules (no Neo dependency) — safe as static imports ahead of the dynamic service loads.
import {MESSAGE_WAKE_MAX_AGE_MS} from '../../../../../../ai/services/memory-core/wakeCoalescePolicy.mjs';
import {isIdleOnlyEnvelope}      from '../../../../../../ai/daemons/wake/contextGatePolicy.mjs';
import {selectPrimaryWakeBatch}  from '../../../../../../ai/daemons/wake/primaryWakeBatch.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../');

let CoalescingEngineService;
let WebhookDeliveryService;

const buildEnvelope = (eventType, payload, logId = 1) => ({
    schemaVersion : '1.0',
    eventType,
    eventId       : `01HEVT${Math.random().toString(36).slice(2, 12).toUpperCase()}`,
    logId,
    agentIdentity : '@alice',
    subscriptionId: 'WAKE_SUB:test',
    // Production `SENT_TO_ME` payloads always carry the MESSAGE node's canonical `sentAt`
    // (`buildSentToMeInner`); fixtures default to a FRESH stamp so the flush-time age gate
    // admits them. Pass `sentAt: undefined` explicitly to keep a timestamp-less payload.
    payload       : eventType === 'wake/sent_to_me' && !('sentAt' in payload)
        ? {sentAt: new Date().toISOString(), ...payload}
        : payload,
    emittedAt     : new Date().toISOString()
});

const buildSubscription = (overrides = {}) => ({
    id                   : 'WAKE_SUB:test',
    agentIdentity        : '@alice',
    harnessTarget        : 'a2a-webhook',
    harnessTargetMetadata: {url: 'https://example.com/wake', signingKey: 'k', ...(overrides.harnessTargetMetadata || {})},
    ...overrides
});

test.describe('CoalescingEngineService', () => {
    const dispatchDefaults = Object.freeze({
        coalesceWindowSeconds       : 30,
        flushRefractorySeconds      : 120,
        flushHardCapSeconds         : 300,
        urgentCoalesceWindowMs      : 50,
        urgentFlushRefractorySeconds: 5
    });

    /** @summary Cancel timers on their owning clock before releasing the test's injected callbacks. */
    const resetCoalescer = () => {
        CoalescingEngineService.clearAll();
        CoalescingEngineService.configure(dispatchDefaults);
    };

    let originalDeliver;
    let deliverCalls;

    test.beforeAll(async () => {
        const aiConfig = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        // Isolation is by construction: `collections.*` already resolve to per-process randomized
        // `test-*` names under `UNIT_TEST_MODE`, and Chroma isolates one level higher still, at the
        // database (`databaseTest`). Repointing the shared singleton duplicated that with a coarser
        // generator and left the names pointing here for the rest of the worker's life.

        CoalescingEngineService = (await import('../../../../../../ai/services/memory-core/CoalescingEngineService.mjs')).default;
        WebhookDeliveryService  = (await import('../../../../../../ai/services/memory-core/WebhookDeliveryService.mjs')).default;
        originalDeliver         = WebhookDeliveryService.deliver?.bind(WebhookDeliveryService);
    });

    test.beforeEach(() => {
        deliverCalls = [];
        WebhookDeliveryService.deliver = async (subscription, eventData) => {
            deliverCalls.push({subscription, eventData});
            return 'delivered';
        };
        resetCoalescer();
    });

    test.afterEach(resetCoalescer);

    test.afterAll(async () => {
        const { cleanupChromaManager } = await import('./util.mjs');
        await cleanupChromaManager();
        if (originalDeliver) WebhookDeliveryService.deliver = originalDeliver;
    });

    // -----------------------------------------------------------------------------
    // Window resolution + clamping
    // -----------------------------------------------------------------------------

    test('_resolveWindowMs falls back to default 30s when no override', () => {
        const ms = CoalescingEngineService._resolveWindowMs(buildSubscription());
        expect(ms).toBe(30 * 1000);
    });

    test('_resolveWindowMs honors per-subscription coalesceWindow override', () => {
        const sub = buildSubscription({harnessTargetMetadata: {coalesceWindow: 60}});
        expect(CoalescingEngineService._resolveWindowMs(sub)).toBe(60 * 1000);
    });

    test('_resolveWindowMs clamps negative override to 0', () => {
        const sub = buildSubscription({harnessTargetMetadata: {coalesceWindow: -10}});
        expect(CoalescingEngineService._resolveWindowMs(sub)).toBe(0);
    });

    test('_resolveWindowMs clamps over-300s override to 300s max', () => {
        const sub = buildSubscription({harnessTargetMetadata: {coalesceWindow: 999}});
        expect(CoalescingEngineService._resolveWindowMs(sub)).toBe(300 * 1000);
    });

    test('_resolveWindowMs honors override of 0 for immediate flush', () => {
        const sub = buildSubscription({harnessTargetMetadata: {coalesceWindow: 0}});
        expect(CoalescingEngineService._resolveWindowMs(sub)).toBe(0);
    });

    // -----------------------------------------------------------------------------
    // Coalescing behavior
    // -----------------------------------------------------------------------------

    test('coalesces multiple events within the window into a single digest', async () => {
        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me',         {messageId: 'M1', from: '@bob'}, 10));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me',         {messageId: 'M2', from: '@bob'}, 11));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/task_state_changed', {taskId: 'T1', newState: 'Working'}, 12));

        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls.length).toBe(1);
        const digest = deliverCalls[0].eventData;
        expect(digest.eventType).toBe('wake/digest');
        expect(digest.payload.totalEvents).toBe(3);
        expect(digest.payload.breakdown.sent_to_me.count).toBe(2);
        expect(digest.payload.breakdown.task_state_changed.count).toBe(1);
        expect(digest.payload.breakdown.permission_granted.count).toBe(0);
    });

    test('a repeated message can batch with a later digest and remains visible on other subscriptions and flushes', async () => {
        const
            sub     = buildSubscription(),
            other   = buildSubscription({id: 'WAKE_SUB:other'}),
            message = buildEnvelope('wake/sent_to_me', {messageId: 'MESSAGE:A'}, 10),
            replay  = buildEnvelope('wake/sent_to_me', {...message.payload}, 11),
            record  = (envelope, key) => ({envelope, recordKey: key.repeat(64), sourceEventIds: envelope.payload.sourceEventIds});

        CoalescingEngineService.enqueue(sub, message);
        CoalescingEngineService.enqueue(sub, replay);
        CoalescingEngineService.enqueue(other, message);
        await CoalescingEngineService.flushAll();

        expect(deliverCalls).toHaveLength(2);
        const first = deliverCalls.find(call => call.subscription.id === sub.id).eventData;
        expect(first.payload.sourceEventIds).toEqual(['MESSAGE:A']);
        expect(first.payload.totalEvents).toBe(1);
        expect(first.payload.breakdown.sent_to_me.count).toBe(1);
        expect(first.logId).toBe(11);
        expect(deliverCalls.find(call => call.subscription.id === other.id).eventData.payload.sourceEventIds).toEqual(['MESSAGE:A']);

        CoalescingEngineService.enqueue(sub, message);
        await CoalescingEngineService.flushAll();
        expect(deliverCalls[2].eventData.eventId).toBe(first.eventId);

        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'MESSAGE:C'}, 12));
        await CoalescingEngineService.flushAll();
        expect(selectPrimaryWakeBatch([record(first, 'a'), record(deliverCalls[3].eventData, 'c')])).toHaveLength(2)
    });

    test('distinct messages with the same subject and transitions on the same task survive a replayed tail', async () => {
        const
            sub     = buildSubscription(),
            now     = Date.now(),
            earlier = {messageId: 'MESSAGE:A', subject: 'update', sentAt: new Date(now - 1000).toISOString(), priority: 'high'},
            later   = {messageId: 'MESSAGE:B', subject: 'update', sentAt: new Date(now).toISOString(), priority: 'normal'};

        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', earlier, 10));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', later, 11));
        for (const [logId, newState] of [[12, 'Working'], [13, 'Completed']]) {
            const event = buildEnvelope('wake/task_state_changed', {taskId: 'T1', newState}, logId);
            CoalescingEngineService.enqueue(sub, {...event, sourceEventId: 'transition-' + logId})
        }
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {...earlier}, 14));
        await CoalescingEngineService.flushAll();

        const {logId, payload} = deliverCalls[0].eventData;
        expect(logId).toBe(14);
        expect(payload.totalEvents).toBe(4);
        expect(payload.sourceEventIds).toEqual(['MESSAGE:A', 'MESSAGE:B', 'transition-12', 'transition-13']);
        expect(payload.breakdown.sent_to_me).toMatchObject({count: 2, latest: later, highestPriority: 'high'});
        expect(payload.breakdown.task_state_changed.count).toBe(2)
    });

    test('immediate-flush (coalesceWindow=0) dispatches synchronously', async () => {
        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1'}));

        // Immediate-flush path schedules dispatch synchronously inside enqueue;
        // give the microtask queue a tick to drain the async deliver call.
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(deliverCalls.length).toBe(1);
        expect(deliverCalls[0].eventData.eventType).toBe('wake/digest');
        expect(deliverCalls[0].eventData.payload.totalEvents).toBe(1);
    });

    test('digest envelope preserves the latest payload per trigger type', async () => {
        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1', subject: 'first'}));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M2', subject: 'second'}));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M3', subject: 'latest'}));

        await new Promise(resolve => setTimeout(resolve, 100));

        const digest = deliverCalls[0].eventData;
        expect(digest.payload.breakdown.sent_to_me.latest.messageId).toBe('M3');
        expect(digest.payload.breakdown.sent_to_me.latest.subject).toBe('latest');
    });

    test('digest envelope preserves logId of last event for cursor-based catchup', async () => {
        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1'}, 100));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M2'}, 105));

        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls[0].eventData.logId).toBe(105);
    });

    test('digest identity is stable for the same subscription and canonical source events', () => {
        const sub    = buildSubscription();
        const events = [
            buildEnvelope('wake/sent_to_me', {messageId: 'M1'}, 100),
            buildEnvelope('wake/heartbeat_pulse', {pulseId: 'P1'}, 101)
        ];
        const first  = CoalescingEngineService._buildDigestEnvelope(sub, events, Date.now());
        const second = CoalescingEngineService._buildDigestEnvelope(sub, events, Date.now());

        expect(first.eventId).toBe(second.eventId);
        expect(first.payload.sourceEventIds).toEqual(['M1', 'P1']);
        expect(first.payload.breakdown.heartbeat_pulse.count).toBe(1);
    });

    test('the heartbeat bucket tallies every pulse by source, and the receiver policy reads the tally, not the latest pointer', () => {
        const sub      = buildSubscription();
        const idleOnly = CoalescingEngineService._buildDigestEnvelope(sub, [
            buildEnvelope('wake/heartbeat_pulse', {pulseId: 'idle-out-nudge.e30'}, 100),
            buildEnvelope('wake/heartbeat_pulse', {pulseId: 'idle-out-nudge.e31'}, 101)
        ], Date.now());
        const mixed = CoalescingEngineService._buildDigestEnvelope(sub, [
            buildEnvelope('wake/heartbeat_pulse', {pulseId: 'github-notification.e30'}, 100),
            buildEnvelope('wake/heartbeat_pulse', {pulseId: 'idle-out-nudge.e31'}, 101),
            buildEnvelope('wake/heartbeat_pulse', {pulseId: 'P1'}, 102)
        ], Date.now());

        expect(idleOnly.payload.breakdown.heartbeat_pulse).toMatchObject({count: 2, sources: {'idle-out-nudge': 2}});
        expect(isIdleOnlyEnvelope(idleOnly)).toBe(true);

        // The newest pulse is the idle one, so `latest` alone would read as a reminder; the tally keeps
        // the notification (and the prefix-less pulse) visible, and the policy delivers.
        expect(mixed.payload.breakdown.heartbeat_pulse).toMatchObject({
            count  : 3,
            latest : {pulseId: 'P1'},
            sources: {'github-notification': 1, 'idle-out-nudge': 1, unknown: 1}
        });
        expect(isIdleOnlyEnvelope(mixed)).toBe(false);
    });

    test('digest preserves the strongest coalesced message priority when the latest is weaker', () => {
        const sub    = buildSubscription();
        const digest = CoalescingEngineService._buildDigestEnvelope(sub, [
            buildEnvelope('wake/sent_to_me', {messageId: 'M1', priority: 'high'}, 100),
            buildEnvelope('wake/sent_to_me', {messageId: 'M2', priority: 'normal'}, 101)
        ], Date.now());

        expect(digest.payload.breakdown.sent_to_me).toMatchObject({
            count          : 2,
            highestPriority: 'high',
            latest         : {messageId: 'M2', priority: 'normal'}
        });
    });

    test('a failed delivery does not arm the post-flush refractory', async () => {
        CoalescingEngineService.configure({
            coalesceWindowSeconds       : 0,
            flushRefractorySeconds      : 60,
            flushHardCapSeconds         : 300,
            urgentCoalesceWindowMs      : 50,
            urgentFlushRefractorySeconds: 5
        });
        WebhookDeliveryService.deliver = async (subscription, eventData) => {
            deliverCalls.push({subscription, eventData});
            return 'failed';
        };

        const sub = buildSubscription({harnessTargetMetadata: {coalesceWindow: 0}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1'}));
        await new Promise(resolve => setTimeout(resolve, 10));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M2'}));
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(deliverCalls).toHaveLength(2);
        expect(CoalescingEngineService.lastFlushAtBySub.has(sub.id)).toBe(false);
    });

    test('an event queued during delivery waits for the confirmed-delivery refractory', async () => {
        CoalescingEngineService.configure({
            coalesceWindowSeconds       : 0,
            flushRefractorySeconds      : 0.05,
            flushHardCapSeconds         : 1,
            urgentCoalesceWindowMs      : 50,
            urgentFlushRefractorySeconds: 5
        });

        let releaseFirst, markFirstStarted;
        const firstStarted = new Promise(resolve => { markFirstStarted = resolve; });
        const firstRelease = new Promise(resolve => { releaseFirst = resolve; });

        WebhookDeliveryService.deliver = async (subscription, eventData) => {
            deliverCalls.push({subscription, eventData, startedAt: Date.now()});
            if (deliverCalls.length === 1) {
                markFirstStarted();
                await firstRelease;
            }
            return 'delivered';
        };

        const sub = buildSubscription({harnessTargetMetadata: {coalesceWindow: 0.001}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1'}));
        await firstStarted;

        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M2'}));
        releaseFirst();

        await new Promise(resolve => setTimeout(resolve, 20));
        expect(deliverCalls).toHaveLength(1);

        await new Promise(resolve => setTimeout(resolve, 60));
        expect(deliverCalls).toHaveLength(2);
        expect(deliverCalls[1].startedAt - deliverCalls[0].startedAt).toBeGreaterThanOrEqual(45);
    });

    // -----------------------------------------------------------------------------
    // Dispatch routing
    // -----------------------------------------------------------------------------

    test('dispatches a2a-webhook subscriptions to WebhookDeliveryService.deliver', async () => {
        const sub = buildSubscription({harnessTarget: 'a2a-webhook', harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1'}));
        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls.length).toBe(1);
        expect(deliverCalls[0].subscription.id).toBe('WAKE_SUB:test');
        expect(deliverCalls[0].subscription.properties.harnessTargetMetadata.url).toBe('https://example.com/wake');
    });

    test('dispatches mcp-notifications subscriptions via mcpServer.notification', async () => {
        let notificationCalledWith = null;
        CoalescingEngineService.addMcpServer({
            notification: async (args) => {
                notificationCalledWith = args;
            }
        });

        const sub = buildSubscription({harnessTarget: 'mcp-notifications', harnessTargetMetadata: {coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1'}));
        await new Promise(resolve => setTimeout(resolve, 100));

        expect(notificationCalledWith).not.toBeNull();
        expect(notificationCalledWith.method).toBe('notifications/message');
        // MCP notifications preserve the coalesced event type and payload envelope.
        expect(notificationCalledWith.params.eventType).toBe('wake/sent_to_me');
        expect(notificationCalledWith.params.payload.messageId).toBe('M1');

        // cleanup
        CoalescingEngineService.clearMcpServers();
    });

    test('does NOT dispatch bridge-daemon subscriptions (Shape C handles its own coalescing)', async () => {
        const sub = buildSubscription({harnessTarget: 'bridge-daemon', harnessTargetMetadata: {coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1'}));
        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls.length).toBe(0);
    });

    test('does NOT dispatch disabled subscriptions', async () => {
        const sub = buildSubscription({harnessTarget: 'disabled', harnessTargetMetadata: {coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1'}));
        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls.length).toBe(0);
    });

    // -----------------------------------------------------------------------------
    // Lifecycle (flushAll, clearAll)
    // -----------------------------------------------------------------------------

    test('flushAll force-flushes pending subscriptions immediately', async () => {
        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 60}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1'}));
        expect(deliverCalls.length).toBe(0);

        await CoalescingEngineService.flushAll();
        expect(deliverCalls.length).toBe(1);
    });

    test('clearAll cancels pending timers without dispatching', async () => {
        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1'}));
        CoalescingEngineService.clearAll();

        await new Promise(resolve => setTimeout(resolve, 100));
        expect(deliverCalls.length).toBe(0);
    });

    test('per-subscription state is isolated', async () => {
        const subA = {...buildSubscription(), id: 'WAKE_SUB:A', harnessTargetMetadata: {url: 'https://a.example.com', coalesceWindow: 0.05}};
        const subB = {...buildSubscription(), id: 'WAKE_SUB:B', harnessTargetMetadata: {url: 'https://b.example.com', coalesceWindow: 0.05}};
        CoalescingEngineService.enqueue(subA, buildEnvelope('wake/sent_to_me', {messageId: 'A1'}));
        CoalescingEngineService.enqueue(subB, buildEnvelope('wake/sent_to_me', {messageId: 'B1'}));
        CoalescingEngineService.enqueue(subA, buildEnvelope('wake/sent_to_me', {messageId: 'A2'}));

        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls.length).toBe(2);
        const aDigest = deliverCalls.find(c => c.subscription.id === 'WAKE_SUB:A')?.eventData;
        const bDigest = deliverCalls.find(c => c.subscription.id === 'WAKE_SUB:B')?.eventData;
        expect(aDigest?.payload.totalEvents).toBe(2);
        expect(bDigest?.payload.totalEvents).toBe(1);
    });

    // -----------------------------------------------------------------------------
    // Digest `latest` — recency, never iteration position
    // -----------------------------------------------------------------------------

    test('an out-of-order queue names the NEWEST event as latest, not the last-iterated one', () => {
        // The live enablement-day shape: the fresh message was enqueued FIRST, then a replay
        // batch of stale backlog events — and last-write-wins pointed at the backlog.
        const fresh = buildEnvelope('wake/sent_to_me', {
            subject: 'the fresh 11:21 message',
            sentAt : '2026-08-01T11:21:47.000Z'
        });
        const staleBatch = [1, 2, 3].map(n => buildEnvelope('wake/sent_to_me', {
            subject: `stale backlog probe ${n}`,
            sentAt : '2026-07-31T23:04:46.000Z'
        }));

        const digest = CoalescingEngineService._buildDigestEnvelope(
            buildSubscription(),
            [fresh, ...staleBatch],
            Date.now() - 150000
        );

        expect(digest.payload.breakdown.sent_to_me.latest.subject).toBe('the fresh 11:21 message');
        expect(digest.payload.breakdown.sent_to_me.count).toBe(4)
    });

    test('arrival-ordered queues behave exactly as before (recency matches iteration)', () => {
        const stale = buildEnvelope('wake/sent_to_me', {subject: 'older', sentAt: '2026-07-31T23:04:46.000Z'});
        const fresh = buildEnvelope('wake/sent_to_me', {subject: 'newer', sentAt: '2026-08-01T11:21:47.000Z'});

        const digest = CoalescingEngineService._buildDigestEnvelope(buildSubscription(), [stale, fresh], Date.now() - 150000);

        expect(digest.payload.breakdown.sent_to_me.latest.subject).toBe('newer')
    });

    test('equal timestamps keep the last-enqueued one (no drift for same-instant events)', () => {
        const ts  = '2026-08-01T11:21:47.000Z',
              one = buildEnvelope('wake/sent_to_me', {subject: 'first', sentAt: ts}),
              two = buildEnvelope('wake/sent_to_me', {subject: 'second', sentAt: ts});

        const digest = CoalescingEngineService._buildDigestEnvelope(buildSubscription(), [one, two], Date.now() - 150000);

        expect(digest.payload.breakdown.sent_to_me.latest.subject).toBe('second')
    });

    test('timestamp-less payloads fall back to last-write-wins, never re-ordered by guesswork', () => {
        const noTs = subject => {
            const env = buildEnvelope('wake/sent_to_me', {subject, sentAt: undefined});
            delete env.emittedAt;
            return env;
        };

        const first  = noTs('first-no-ts'),
              second = noTs('second-no-ts');

        const digest = CoalescingEngineService._buildDigestEnvelope(buildSubscription(), [first, second], Date.now() - 150000);

        expect(digest.payload.breakdown.sent_to_me.latest.subject).toBe('second-no-ts')
    });

    test('the envelope emittedAt is the recency fallback when the payload carries no sentAt', () => {
        const noSentAt = (subject, emittedAt) => {
            const env = buildEnvelope('wake/sent_to_me', {subject, sentAt: undefined});
            env.emittedAt = emittedAt;
            return env;
        };

        const newerPayloadOlderPosition = noSentAt('newer-payload', '2026-08-01T11:21:47.000Z');
        const olderPayloadNewerPosition = noSentAt('older-payload', '2026-07-31T23:04:46.000Z');

        const digest = CoalescingEngineService._buildDigestEnvelope(
            buildSubscription(),
            [newerPayloadOlderPosition, olderPayloadNewerPosition],
            Date.now() - 150000
        );

        expect(digest.payload.breakdown.sent_to_me.latest.subject).toBe('newer-payload')
    });

    // -----------------------------------------------------------------------------
    // Digest `latest` — wire-faithful per-bucket payload clocks
    // -----------------------------------------------------------------------------

    test('permission_granted resolves latest by payload.grantedAt, not position', () => {
        // Wire shape per WakeSubscriptionService.mjs:1431-1433: {scope, grantedBy, grantedAt} — no sentAt.
        const fresh = buildEnvelope('wake/permission_granted', {scope: 'CAN_REVIEW', grantedBy: '@bob', grantedAt: '2026-08-01T11:21:47.000Z'});
        const stale = buildEnvelope('wake/permission_granted', {scope: 'CAN_MERGE',  grantedBy: '@bob', grantedAt: '2026-07-31T23:04:46.000Z'});

        const digest = CoalescingEngineService._buildDigestEnvelope(buildSubscription(), [fresh, stale], Date.now() - 150000);

        expect(digest.payload.breakdown.permission_granted.latest.scope).toBe('CAN_REVIEW')
    });

    test('task_state_changed resolves latest by payload.lastModifiedAt, not position', () => {
        // Wire shape: the immutable typed-row payload carries the canonical transition clock.
        const fresh = buildEnvelope('wake/task_state_changed', {taskId: 'T1', newState: 'Working',   lastModifiedAt: '2026-08-01T11:21:47.000Z'});
        const stale = buildEnvelope('wake/task_state_changed', {taskId: 'T1', newState: 'Submitted', lastModifiedAt: '2026-07-31T23:04:46.000Z'});

        const digest = CoalescingEngineService._buildDigestEnvelope(buildSubscription(), [fresh, stale], Date.now() - 150000);

        expect(digest.payload.breakdown.task_state_changed.latest.newState).toBe('Working')
    });

    test('a payload clock beats a newer-position envelope emittedAt', () => {
        // A replayed grant with a true delivery-time stamp must not lose to a fresh wrap of
        // an older logical event: grantedAt (11:21) wins over the later emittedAt.
        const stamped = buildEnvelope('wake/permission_granted', {scope: 'CAN_REVIEW', grantedBy: '@bob', grantedAt: '2026-08-01T11:21:47.000Z'});
        stamped.emittedAt = '2026-07-31T23:04:46.000Z';
        const wrappedFresh = buildEnvelope('wake/permission_granted', {scope: 'CAN_MERGE', grantedBy: '@bob', grantedAt: '2026-07-31T23:04:46.000Z'});

        const digest = CoalescingEngineService._buildDigestEnvelope(buildSubscription(), [stamped, wrappedFresh], Date.now() - 150000);

        expect(digest.payload.breakdown.permission_granted.latest.scope).toBe('CAN_REVIEW')
    });

    test('heartbeat_pulse carries no payload clock and resolves by envelope emittedAt', () => {
        const newerWrapOlderPosition = buildEnvelope('wake/heartbeat_pulse', {targetIdentity: '@alice', pulseId: 'P-new'});
        newerWrapOlderPosition.emittedAt = '2026-08-01T11:21:47.000Z';
        const olderWrapNewerPosition = buildEnvelope('wake/heartbeat_pulse', {targetIdentity: '@alice', pulseId: 'P-old'});
        olderWrapNewerPosition.emittedAt = '2026-07-31T23:04:46.000Z';

        const digest = CoalescingEngineService._buildDigestEnvelope(buildSubscription(), [newerWrapOlderPosition, olderWrapNewerPosition], Date.now() - 150000);

        expect(digest.payload.breakdown.heartbeat_pulse.latest.pulseId).toBe('P-new')
    });

    test('all four breakdown buckets track recency, not position', () => {
        const events = [
            buildEnvelope('wake/sent_to_me',        {subject: 'fresh-stm',  sentAt: '2026-08-01T11:21:47.000Z'}),
            buildEnvelope('wake/task_state_changed', {subject: 'fresh-tsc',  sentAt: '2026-08-01T11:21:47.000Z'}),
            buildEnvelope('wake/permission_granted', {subject: 'fresh-pg',   sentAt: '2026-08-01T11:21:47.000Z'}),
            buildEnvelope('wake/heartbeat_pulse',    {subject: 'fresh-hbp',  sentAt: '2026-08-01T11:21:47.000Z'}),
            buildEnvelope('wake/sent_to_me',        {subject: 'stale-stm',  sentAt: '2026-07-31T23:04:46.000Z'}),
            buildEnvelope('wake/task_state_changed', {subject: 'stale-tsc',  sentAt: '2026-07-31T23:04:46.000Z'}),
            buildEnvelope('wake/permission_granted', {subject: 'stale-pg',   sentAt: '2026-07-31T23:04:46.000Z'}),
            buildEnvelope('wake/heartbeat_pulse',    {subject: 'stale-hbp',  sentAt: '2026-07-31T23:04:46.000Z'})
        ];

        const digest = CoalescingEngineService._buildDigestEnvelope(buildSubscription(), events, Date.now() - 150000),
              b      = digest.payload.breakdown;

        expect(b.sent_to_me.latest.subject).toBe('fresh-stm');
        expect(b.task_state_changed.latest.subject).toBe('fresh-tsc');
        expect(b.permission_granted.latest.subject).toBe('fresh-pg');
        expect(b.heartbeat_pulse.latest.subject).toBe('fresh-hbp');
        expect(b.sent_to_me.count).toBe(2);
        expect(b.sent_to_me.highestPriority).toBe('normal')
    });

    // -----------------------------------------------------------------------------
    // Read-state reconciliation
    //
    // The digest counted QUEUED EVENTS and never consulted read-state, so a message delivered, read
    // and acted on hours ago still contributed to the count and could be named `latest`. These arms
    // pin both the reconciliation and — more importantly — its FAIL-SAFE boundary: this is the whole
    // swarm's wake path, and suppressing a wake on uncertainty is worse than the wrong count it
    // replaces, because a wrong number is visible in the wake and a missing wake is visible to nobody.
    // -----------------------------------------------------------------------------

    /**
     * @summary A committed read before flush removes the event from every digest field.
     *
     * The original reconciliation skipped read messages while populating the breakdown, then built
     * `totalEvents`, source ids, digest identity, and the tail `logId` from the unfiltered queue. A
     * read HIGH tail therefore produced a normal-priority header claiming one extra event, with no
     * corresponding detail when it was the only item. This mixed arm pins the one-surviving-set
     * contract across every aggregate, not only the bucket that already worked.
     */
    test('an already-read HIGH tail is excluded from every digest field and cannot be named latest', async () => {
        CoalescingEngineService.configure(dispatchDefaults, {
            resolveDeliveryReadState: messageId => messageId === 'M-READ' ? {readAt: '2026-08-10T10:00:00.000Z'} : {}
        });

        const
            sub    = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}}),
            unread = buildEnvelope('wake/sent_to_me', {
                messageId: 'M-UNREAD',
                subject  : 'actually new',
                priority : 'normal'
            }, 10),
            read   = buildEnvelope('wake/sent_to_me', {
                messageId: 'M-READ',
                subject  : 'handled before flush',
                priority : 'high'
            }, 11);

        CoalescingEngineService.enqueue(sub, unread);
        CoalescingEngineService.enqueue(sub, read);
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {...read.payload}, 12));

        await new Promise(resolve => setTimeout(resolve, 100));

        const
            digest   = deliverCalls[0].eventData,
            expected = CoalescingEngineService._buildDigestEnvelope(sub, [unread], Date.now());

        expect(digest.payload.totalEvents).toBe(1);
        expect(digest.payload.sourceEventIds).toEqual(['M-UNREAD']);
        expect(digest.eventId, 'digest identity is derived from the admitted source ids').toBe(expected.eventId);
        expect(digest.logId, 'the read queue tail cannot remain the delivery cursor').toBe(10);
        expect(digest.payload.breakdown.sent_to_me.count).toBe(1);
        expect(digest.payload.breakdown.sent_to_me.latest.messageId).toBe('M-UNREAD');
        expect(digest.payload.breakdown.sent_to_me.highestPriority,
            'a read HIGH message cannot shape interruption priority').toBe('normal')
    });

    /**
     * @summary An all-read queue is consumed without dispatch, retry, or refractory state.
     *
     * This is the exact live regression: the direct message was read inside the 150-second window,
     * yet the outer queue length still produced `[WAKE] … 1 events` while every rendered bucket was
     * zero. Suppression telemetry is deliberately bounded to count + recipient; logging the subject
     * or body would turn a wake-safety repair into a content leak.
     */
    test('an all-read queue is consumed without a header-only wake or refractory claim', async () => {
        CoalescingEngineService.configure(dispatchDefaults, {
            resolveDeliveryReadState: () => ({readAt: '2026-08-23T22:53:02.704Z'})
        });

        const
            logger       = (await import('../../../../../../ai/mcp/server/memory-core/logger.mjs')).default,
            originalInfo = logger.info,
            infoCalls    = [],
            sub          = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});

        logger.info = message => infoCalls.push(String(message));

        try {
            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-READ',
                subject  : 'must never enter suppression telemetry',
                body     : 'nor may the body'
            }, 10));

            await new Promise(resolve => setTimeout(resolve, 100));
        } finally {
            logger.info = originalInfo;
        }

        expect(deliverCalls, 'a consumed message cannot price a harness turn').toEqual([]);
        expect(CoalescingEngineService.coalesceState.size, 'the queue is consumed, not re-armed').toBe(0);
        expect(CoalescingEngineService.lastFlushAtBySub.has(sub.id),
            'nothing delivered, so no refractory may be claimed').toBe(false);
        expect(CoalescingEngineService.dispatchInFlight.has(sub.id),
            'no delivery means no retry-bearing dispatch promise').toBe(false);

        const telemetry = infoCalls.join('\n');

        expect(telemetry).toContain('Suppressed 1 already-read message wake event(s) for @alice at flush');
        expect(telemetry).not.toContain('M-READ');
        expect(telemetry).not.toContain('must never enter suppression telemetry');
        expect(telemetry).not.toContain('nor may the body')
    });

    test('NON-VACUITY — the same two events both count when neither is read', async () => {
        // Without this arm the assertion above passes against a resolver that suppresses everything.
        CoalescingEngineService.configure(dispatchDefaults, {
            resolveDeliveryReadState: () => ({})
        });

        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M-READ'},   10));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M-UNREAD'}, 11));

        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls[0].eventData.payload.breakdown.sent_to_me.count).toBe(2);
    });

    /**
     * @summary AC-6 — a digest never names a `latest` the recipient cannot open.
     *
     * The consumer half of the two-shape repair. `missing` is a POSITIVE finding from the resolver
     * (no MESSAGE row exists), deliberately distinct from `{}` (graph unavailable). The distinction
     * carries the whole behaviour: the event still COUNTS, because something really was queued and
     * hiding it is the suppression failure mode this feature exists to avoid — but it must not
     * become the pointer, because a `latest` is an invitation to open something, and naming an
     * absent row sends the recipient hunting for a message that is not there.
     *
     * Injecting the resolver is correct HERE and only here: this arm is about what the coalescer
     * does with an answer. That the real resolver produces that answer against real graph rows is
     * proven separately in `MailboxService.spec.mjs`, because a hand-injected fixture is
     * structurally incapable of falsifying the producer — which is exactly how the broadcast-only
     * reader survived review the first time.
     */
    test('AC-6 — a MISSING message counts but can never be named latest', async () => {
        CoalescingEngineService.configure(dispatchDefaults, {
            resolveDeliveryReadState: messageId => messageId === 'M-GONE' ? {missing: true} : {present: true}
        });

        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});

        // M-GONE is the NEWEST, so recency alone would elect it — the disqualification has to be
        // what keeps it out, not ordering luck.
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M-REAL', subject: 'openable'}, 10));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M-GONE', subject: 'row deleted'}, 11));

        await new Promise(resolve => setTimeout(resolve, 100));

        const digest = deliverCalls[0].eventData;

        expect(digest.payload.breakdown.sent_to_me.count, 'a queued event still counts').toBe(2);
        expect(digest.payload.breakdown.sent_to_me.latest.messageId,
            'latest must fall back to the openable message').toBe('M-REAL')
    });

    test('FAIL-SAFE — a resolver that THROWS renders the event rather than dropping it', async () => {
        CoalescingEngineService.configure(dispatchDefaults, {
            resolveDeliveryReadState: () => { throw new Error('graph unavailable') }
        });

        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1'}, 10));

        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls.length).toBe(1);
        expect(deliverCalls[0].eventData.payload.breakdown.sent_to_me.count).toBe(1);
    });

    test('FAIL-SAFE — no resolver injected renders exactly as before read-state existed', async () => {
        CoalescingEngineService.configure(dispatchDefaults);

        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M1'}, 10));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M2'}, 11));

        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls[0].eventData.payload.breakdown.sent_to_me.count).toBe(2);
    });

    test('configure REFUSES a non-function resolver rather than silently ignoring it', () => {
        expect(() => CoalescingEngineService.configure(dispatchDefaults, {
            resolveDeliveryReadState: 'not-a-function'
        })).toThrow(/resolveDeliveryReadState/);
    });

    /**
     * @summary `configure` must accept the wake-dispatch config as a LIVE AiConfig node.
     *
     * **The production failure this exists to prevent, measured.** The first version of this feature
     * added `resolveDeliveryReadState` as one more key on the config bag, which forced the Memory Core
     * entrypoint to call `configure({...wakeDispatch, resolveDeliveryReadState})`. Every arm above
     * stayed green because they all hand `configure` a plain object literal — and a plain object
     * spreads perfectly. Production does not pass a plain object. It passes an `AiConfig` node, whose
     * `get` trap resolves override-else-inherit up the parent chain while its `ownKeys` trap
     * (`Provider#getTopLevelDataKeys`) then enumerated **local `#dataConfigs` only**. The
     * wake-dispatch leaves are declared on the Tier-1 root, so the spread produced `{}` — measured,
     * not inferred — and mc-server died at boot on a validation error naming a leaf that was
     * plainly set. Thirty-plus
     * integration specs then failed with `ECONNREFUSED`, every one of them downstream of that.
     *
     * **Why a real two-Provider hierarchy and not a mock.** A hand-rolled proxy asserting
     * "ownKeys returns []" would test my model of the trap rather than the trap. This builds the
     * actual primitive — a parent holding the data, a child resolving through it — so `configure` reads
     * through the real resolution path. The one
     * substitution against production is the leaf VALUES (30/120/300 rather than the shipped
     * 150/120/300); the parent/child resolution path, the proxy, and both traps are the real ones.
     */
    test('REGRESSION — configure accepts a live AiConfig node whose leaves are INHERITED, not local', () => {
        const
            parent = Neo.create(StateProvider, {
                data: {
                    wakeDispatch: {
                        coalesceWindowSeconds       : 30,
                        flushRefractorySeconds      : 120,
                        flushHardCapSeconds         : 300,
                        urgentCoalesceWindowMs      : 50,
                        urgentFlushRefractorySeconds: 5
                    }
                }
            }),
            child  = Neo.create(StateProvider, {data: {unrelatedLocalLeaf: 1}});

        child.getParent = () => parent;

        const node = child.data.wakeDispatch;

        // The node inherits its leaves. The engine now enumerates them too, so a spread is no longer
        // lossy, but configure keeps reading the node by reference.
        expect(node.coalesceWindowSeconds, 'the named read must resolve up the parent chain').toBe(30);

        // The repair: configure must survive the node itself, by reference.
        expect(() => CoalescingEngineService.configure(node, {resolveDeliveryReadState: null})).not.toThrow();
        expect(CoalescingEngineService.defaultWindowSeconds).toBe(30);
        expect(CoalescingEngineService.refractoryMs).toBe(120000);
        expect(CoalescingEngineService.hardCapMs).toBe(300000);
        expect(CoalescingEngineService.urgentWindowMs).toBe(50);
        expect(CoalescingEngineService.urgentRefractoryMs).toBe(5000);

        parent.destroy?.();
        child.destroy?.()
    });

    test('REGRESSION — the Memory Core entrypoint hands the node over without materializing it', () => {
        // The behavioural arm above proves `configure` CAN take a live node; it cannot prove the
        // entrypoint actually does. This is the call site that broke, asserted directly — a future
        // edit reintroducing the spread fails here even if it never runs a container.
        const serverSource = fs.readFileSync(
            path.join(repoRoot, 'ai/mcp/server/memory-core/Server.mjs'), 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/^\s*\/\/.*$/gm, '');

        expect(serverSource, 'never spread an AiConfig node — `ownKeys` drops inherited leaves')
            .not.toMatch(/configure\(\s*\{\s*\.\.\.\s*wakeDispatch/);
        expect(serverSource, 'the node must still reach configure by reference')
            .toMatch(/CoalescingEngineService\.configure\(\s*wakeDispatch\s*,/)
    });

    // -----------------------------------------------------------------------------
    // Flush-time age admission
    //
    // The daemon gated replayed backlog by canonical `sentAt` from the start; the engine's Shape
    // A/B flush did not — so a replayed GraphLog `DELIVERED_TO` edge surfaced a 25-hour-old
    // lane-claim as the digest `latest`, the highest-cost payload class there is (one peer nearly
    // pointed at another over territory both were correctly building inside). These arms pin the
    // gate, the surviving-set derivation (count / latest / priority / sourceEventIds / logId all
    // describe the SAME read), and the fail-closed boundary. The daemon sibling pins the shared
    // partition policy in `daemon.spec.mjs`; the pure boundary lives in `coalescePolicy.spec.mjs`.
    // -----------------------------------------------------------------------------

    test('AC-1 — a message older than MESSAGE_WAKE_MAX_AGE_MS produces NO wake; the queue is consumed', async () => {
        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
            messageId: 'M-STALE',
            subject  : 'replayed backlog',
            sentAt   : new Date(Date.now() - MESSAGE_WAKE_MAX_AGE_MS - 1).toISOString()
        }));

        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls.length, 'an expired message must consume its queue without a zero-event wake').toBe(0);
        expect(CoalescingEngineService.coalesceState.size, 'the queue is consumed, not re-armed').toBe(0);
        expect(CoalescingEngineService.lastFlushAtBySub.has(sub.id),
            'nothing was delivered, so no refractory may be claimed').toBe(false);
        // Mailbox state is structurally untouched: the engine holds no mailbox handle, so
        // suppression is digest-only — the old unread row remains listable via `list_messages`.
    });

    test('AC-5 — a 25-hour-old replayed lane-claim is never named latest, counted, or priority-shaping', async () => {
        const staleSubject = '[lane-claim][#16906] orphaned Post-Merge Validation guard';
        const sub          = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        // Instance 2's exact shape: receipt appended at fresh GraphLog position 5829858 for a
        // message authored 2026-08-10T20:09:25Z — position fresh, authored age ~25h.
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
            messageId: 'M-STALE',
            subject  : staleSubject,
            priority : 'high',
            sentAt   : new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
        }, 5829858));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
            messageId: 'M-FRESH',
            subject  : 'actually new'
        }, 5829859));

        await new Promise(resolve => setTimeout(resolve, 100));

        // The fresh sibling delivering IS the non-vacuity witness: a suppress-everything gate reds here.
        expect(deliverCalls.length).toBe(1);
        const digest = deliverCalls[0].eventData;
        expect(digest.payload.totalEvents, 'the count describes the surviving read only').toBe(1);
        expect(digest.payload.sourceEventIds).toEqual(['M-FRESH']);
        expect(digest.logId, 'logId anchors to the last SURVIVING event, not the stale queue tail').toBe(5829859);
        expect(digest.payload.breakdown.sent_to_me.count).toBe(1);
        expect(digest.payload.breakdown.sent_to_me.latest.messageId).toBe('M-FRESH');
        expect(digest.payload.breakdown.sent_to_me.highestPriority,
            'a dead lane’s HIGH must not spoof the digest priority').toBe('normal');
        expect(JSON.stringify(digest)).not.toContain('M-STALE');
        expect(JSON.stringify(digest)).not.toContain(staleSubject);
    });

    test('non-message events are never age-gated — a fresh task transition survives a stale queue-mate', async () => {
        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
            messageId: 'M-STALE',
            sentAt   : new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
        }));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/task_state_changed', {
            taskId: 'T1', newState: 'Working', lastModifiedAt: new Date().toISOString()
        }));

        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls.length).toBe(1);
        const digest = deliverCalls[0].eventData;
        expect(digest.payload.totalEvents).toBe(1);
        expect(digest.payload.breakdown.task_state_changed.count).toBe(1);
        expect(digest.payload.breakdown.task_state_changed.latest.newState).toBe('Working');
        expect(digest.payload.breakdown.sent_to_me.count).toBe(0);
    });

    test('fail-closed — a missing or malformed sentAt cannot manufacture a live wake', async () => {
        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M-NO-TS',  sentAt: undefined}));
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {messageId: 'M-BAD-TS', sentAt: 'not-a-date'}));

        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls.length,
            'unverifiable age fails closed, daemon-symmetric — mailbox data, never a wake').toBe(0);
    });

    test('the admission boundary itself is unchanged — a message inside the horizon still wakes', async () => {
        const sub = buildSubscription({harnessTargetMetadata: {url: 'https://example.com/wake', coalesceWindow: 0.05}});
        CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
            messageId: 'M-EDGE',
            // 5s inside the horizon: pins the boundary semantics without a flush-timing flake.
            sentAt   : new Date(Date.now() - MESSAGE_WAKE_MAX_AGE_MS + 5000).toISOString()
        }));

        await new Promise(resolve => setTimeout(resolve, 100));

        expect(deliverCalls.length, 'inside the one-hour horizon the wake must still fire').toBe(1);
        expect(deliverCalls[0].eventData.payload.breakdown.sent_to_me.latest.messageId).toBe('M-EDGE');
    });

    function createFakeClock(initialMs = Date.parse('2026-11-15T09:00:00.000Z')) {
        let now    = initialMs,
            nextId = 1;
        const timers = new Map();

        return {
            now        : () => now,
            iso        : (offsetMs = 0) => new Date(now + offsetMs).toISOString(),
            pendingSize: () => timers.size,
            setTimer   : (fn, delayMs) => {
                const id = nextId++;
                timers.set(id, {id, dueAt: now + Math.max(0, delayMs), fn});
                return id
            },
            clearTimer : id => {
                timers.delete(id)
            },
            async advanceTo(targetMs) {
                while (true) {
                    let earliest = null;
                    for (const entry of timers.values()) {
                        if (entry.dueAt <= targetMs && (!earliest || entry.dueAt < earliest.dueAt || (entry.dueAt === earliest.dueAt && entry.id < earliest.id))) {
                            earliest = entry;
                        }
                    }
                    if (!earliest) break;
                    timers.delete(earliest.id);
                    now = earliest.dueAt;
                    earliest.fn();
                    await Promise.resolve();
                    await Promise.resolve();
                }
                now = Math.max(now, targetMs);
                await Promise.resolve();
                await Promise.resolve();
            },
            async advanceBy(deltaMs) {
                await this.advanceTo(now + deltaMs);
            }
        }
    }

    for (const harnessTarget of ['a2a-webhook', 'mcp-notifications']) {
        test(harnessTarget + ' respects a bench, retries an unavailable participation read and delivers exactly once', async () => {
            const engine = CoalescingEngineService, clock = createFakeClock(), raw = [],
                  sub    = buildSubscription({harnessTarget}),
                  event  = id => buildEnvelope('wake/sent_to_me', {messageId: id, sentAt: clock.iso(), priority: 'high'}),
                  calls  = () => raw.length + deliverCalls.length;
            let participation = 'active';
            engine.configure({
                coalesceWindowSeconds : 1, flushRefractorySeconds: 10, flushHardCapSeconds: 5,
                urgentCoalesceWindowMs: 50, urgentFlushRefractorySeconds: 5
            }, {
                nowFn               : clock.now, setTimerFn: clock.setTimer, clearTimerFn: clock.clearTimer,
                resolveDeliveryHold : () => { throw new Error('unreadable courtesy hold') },
                resolveParticipation: identity => {
                    if (identity !== '@alice') throw new Error('unexpected recipient');
                    if (participation === 'unavailable') throw new Error('store unavailable');
                    return participation
                }
            });
            const sink = {notification: async ({params}) => raw.push(params)};
            engine.addMcpServer(sink);
            try {
                if (harnessTarget === 'a2a-webhook') {
                    engine.enqueue(sub, event('queued'));
                    expect(engine.coalesceState.has(sub.id)).toBe(true);
                }
                participation = 'operator_benched';
                await engine.flushAll();
                expect(engine.coalesceState.has(sub.id)).toBe(false);
                engine.enqueue(sub, event('benched'));
                expect(engine.coalesceState.has(sub.id)).toBe(false);
                await engine.flushAll();
                expect(calls()).toBe(0);
                expect(engine.coalesceState.has(sub.id)).toBe(false);
                expect(engine.lastFlushAtBySub.has(sub.id)).toBe(false);
                expect(engine.lastUrgentFlushAtBySub.has(sub.id)).toBe(false);

                participation = 'unavailable';
                const retained = event('retained');
                engine.enqueue(sub, retained);
                await engine.flushAll();
                expect(calls()).toBe(0);
                expect(clock.pendingSize()).toBe(1);
                expect(engine.coalesceState.get(sub.id).queue).toEqual([retained]);
                await clock.advanceBy(5000);
                expect(calls()).toBe(0);
                expect(clock.pendingSize()).toBe(1);

                participation = undefined;
                await clock.advanceBy(5000);
                expect(calls()).toBe(1);
                if (harnessTarget === 'mcp-notifications') expect(raw).toEqual([retained]);
                else expect(deliverCalls[0].eventData.payload.sourceEventIds).toEqual(['retained']);
                expect(clock.pendingSize()).toBe(0);
            } finally {
                engine.removeMcpServer(sink)
            }
        });
    }

    test('a deferred webhook retry preserves arrivals during dispatch and reconciles the combined queue', async () => {
        const engine = CoalescingEngineService, clock = createFakeClock(), sub = buildSubscription({id: 'WAKE_SUB:retry-arrival'}),
              event  = id => buildEnvelope('wake/sent_to_me', {messageId: id, sentAt: clock.iso()});
        engine.configure({
            coalesceWindowSeconds : 1, flushRefractorySeconds: 10, flushHardCapSeconds: 5,
            urgentCoalesceWindowMs: 50, urgentFlushRefractorySeconds: 5
        }, {
            nowFn               : clock.now, setTimerFn: clock.setTimer, clearTimerFn: clock.clearTimer,
            resolveParticipation: () => 'active'
        });
        const savedFetch   = globalThis.fetch, savedTimeout = WebhookDeliveryService.attemptTimeoutMs,
              savedDeliver = WebhookDeliveryService.deliver, attempts = [];
        try {
            WebhookDeliveryService.configure({attemptTimeoutSeconds: 30});
            WebhookDeliveryService.deliver = originalDeliver;
            globalThis.fetch = async (url, {body}) => {
                attempts.push(JSON.parse(body).payload.sourceEventIds);
                if (attempts.length === 1) {
                    await Promise.resolve();
                    engine.enqueue(sub, event('during'));
                    engine.resolveParticipation = () => { throw new Error('lost during backoff') };
                    return {ok: false, status: 503}
                }
                return {ok: true, status: 202}
            };
            engine.enqueue(sub, event('before'));
            await engine.flushAll();
            expect(attempts).toEqual([['before']]);
            expect(engine.lastFlushAtBySub.has(sub.id)).toBe(false);
            expect(clock.pendingSize()).toBe(1);

            engine.resolveParticipation = () => 'active';
            await clock.advanceBy(5000);
            await engine.dispatchInFlight.get(sub.id);
            expect(attempts).toEqual([['before'], ['before', 'during']]);
            expect(clock.pendingSize()).toBe(0)
        } finally {
            globalThis.fetch = savedFetch;
            WebhookDeliveryService.attemptTimeoutMs = savedTimeout;
            WebhookDeliveryService.deliver = savedDeliver;
            WebhookDeliveryService.consecutiveFailures.delete(sub.id);
        }
    });

    test.describe('Urgent A2A coalescing & refractory bypass (fake-clock controls)', () => {

        test('a timer-fired flush runs as the host job wake-digest-flush (#1955)', async () => {
            const clock = createFakeClock(),
                  jobs  = [];

            CoalescingEngineService.configure({
                coalesceWindowSeconds       : 150,
                flushRefractorySeconds      : 120,
                flushHardCapSeconds         : 300,
                urgentCoalesceWindowMs      : 50,
                urgentFlushRefractorySeconds: 5
            }, {
                resolveDeliveryReadState: () => ({}),
                nowFn                   : clock.now,
                setTimerFn              : clock.setTimer,
                clearTimerFn            : clock.clearTimer,
                trackJob                : async (name, fn) => {
                    jobs.push(name);
                    return fn()
                }
            });

            CoalescingEngineService.enqueue(buildSubscription({
                id                   : 'WAKE_SUB:job-seat',
                agentIdentity        : '@job',
                harnessTargetMetadata: {url: 'https://example.com/job'}
            }), buildEnvelope('wake/sent_to_me', {
                messageId: 'M-JOB-1',
                priority : 'normal',
                sentAt   : clock.iso()
            }, 100));

            await clock.advanceBy(151_000);

            expect(jobs).toEqual(['wake-digest-flush']);
            expect(deliverCalls.length).toBe(1)
        });

        test('AC-1 — high event expedites during ordinary 150s debounce and 120s refractory while normal control holds', async () => {
            const clock = createFakeClock();
            CoalescingEngineService.configure({
                coalesceWindowSeconds       : 150,
                flushRefractorySeconds      : 120,
                flushHardCapSeconds         : 300,
                urgentCoalesceWindowMs      : 50,
                urgentFlushRefractorySeconds: 5
            }, {
                resolveDeliveryReadState: () => ({}),
                nowFn                   : clock.now,
                setTimerFn              : clock.setTimer,
                clearTimerFn            : clock.clearTimer
            });

            const controlSub = buildSubscription({
                id                   : 'WAKE_SUB:control-seat',
                agentIdentity        : '@control',
                harnessTargetMetadata: {url: 'https://example.com/control'}
            });
            const urgentSub = buildSubscription({
                id                   : 'WAKE_SUB:urgent-seat',
                agentIdentity        : '@urgent',
                harnessTargetMetadata: {url: 'https://example.com/urgent'}
            });

            CoalescingEngineService.enqueue(controlSub, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-CTRL-1',
                priority : 'normal',
                sentAt   : clock.iso()
            }, 100));
            CoalescingEngineService.enqueue(urgentSub, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-NORM-1',
                priority : 'normal',
                sentAt   : clock.iso()
            }, 101));

            await clock.advanceBy(5_000);
            expect(deliverCalls.length).toBe(0);

            CoalescingEngineService.enqueue(urgentSub, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-HIGH-1',
                priority : 'high',
                sentAt   : clock.iso()
            }, 102));

            await clock.advanceBy(49);
            expect(deliverCalls.length).toBe(0);

            await clock.advanceBy(1);
            expect(deliverCalls.length).toBe(1);
            expect(deliverCalls[0].subscription.id).toBe('WAKE_SUB:urgent-seat');
            expect(deliverCalls[0].eventData.payload.urgent).toBe(true);
            expect(deliverCalls[0].eventData.payload.sourceEventIds).toEqual(['M-NORM-1', 'M-HIGH-1']);

            await clock.advanceBy(6_000);
            CoalescingEngineService.enqueue(urgentSub, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-HIGH-2',
                priority : 'high',
                sentAt   : clock.iso()
            }, 103));

            await clock.advanceBy(50);
            expect(deliverCalls.length, 'urgent wake bypasses active 120s ordinary refractory').toBe(2);
            expect(deliverCalls[1].eventData.payload.sourceEventIds).toEqual(['M-HIGH-2']);

            expect(deliverCalls.some(c => c.subscription.id === 'WAKE_SUB:control-seat'),
                'ordinary control remains held until its 150s window').toBe(false);
            await clock.advanceTo(clock.now() + 140_000);
            expect(deliverCalls.filter(c => c.subscription.id === 'WAKE_SUB:control-seat').length).toBe(1);
        });

        test('AC-1 — already-read, stale, or read-before-flush high events never expedite ordinary wakes', async () => {
            const clock   = createFakeClock(),
                  readMap = new Set(['M-READ-ENQUEUE']);
            CoalescingEngineService.configure({
                coalesceWindowSeconds       : 150,
                flushRefractorySeconds      : 120,
                flushHardCapSeconds         : 300,
                urgentCoalesceWindowMs      : 50,
                urgentFlushRefractorySeconds: 5
            }, {
                resolveDeliveryReadState: messageId => readMap.has(messageId) ? {readAt: clock.iso()} : {},
                nowFn                   : clock.now,
                setTimerFn              : clock.setTimer,
                clearTimerFn            : clock.clearTimer
            });

            const sub = buildSubscription({
                id                   : 'WAKE_SUB:guarded',
                agentIdentity        : '@guarded',
                harnessTargetMetadata: {url: 'https://example.com/guarded'}
            });

            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-ORDINARY',
                priority : 'normal',
                sentAt   : clock.iso()
            }, 200));

            await clock.advanceBy(1_000);
            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-READ-ENQUEUE',
                priority : 'high',
                sentAt   : clock.iso()
            }, 202));
            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-STALE-HIGH',
                priority : 'high',
                sentAt   : new Date(clock.now() - MESSAGE_WAKE_MAX_AGE_MS - 5_000).toISOString()
            }, 203));
            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/task_state_changed', {
                taskId        : 'TASK:1',
                priority      : 'high',
                newState      : 'Working',
                lastModifiedAt: clock.iso()
            }, 204));

            await clock.advanceBy(5_000);
            expect(deliverCalls.length, 'disqualified high candidates must not expedite').toBe(0);
            expect(CoalescingEngineService.getPendingPolicySnapshot().find(entry => entry.messageId === 'M-STALE-HIGH')).toMatchObject({
                messageId: 'M-STALE-HIGH',
                priority : 'high',
                urgent   : false
            });

            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-READ-BEFORE-FLUSH',
                priority : 'high',
                sentAt   : clock.iso()
            }, 205));
            readMap.add('M-READ-BEFORE-FLUSH');

            await clock.advanceBy(100);
            expect(deliverCalls.length, 'high marked read before flush restores ordinary debounce hold').toBe(0);

            const policySnapshot = CoalescingEngineService.getPendingPolicySnapshot();
            expect(Array.isArray(policySnapshot)).toBe(true);
            expect(policySnapshot.find(entry => entry.messageId === 'M-ORDINARY')).toMatchObject({
                messageId     : 'M-ORDINARY',
                subscriptionId: 'WAKE_SUB:guarded',
                urgent        : false
            });

            await clock.advanceBy(150_000);
            expect(deliverCalls.length).toBe(1);
            expect(deliverCalls[0].eventData.payload.urgent).toBe(false);
            expect(deliverCalls[0].eventData.payload.sourceEventIds).toEqual(['M-ORDINARY', 'TASK:1']);
        });

        test('AC-1 & AC-3 — normal flood never delays active urgent timer; repeated high burst batches boundedly and trailing normal delivers', async () => {
            const clock = createFakeClock();
            CoalescingEngineService.configure({
                coalesceWindowSeconds       : 150,
                flushRefractorySeconds      : 120,
                flushHardCapSeconds         : 300,
                urgentCoalesceWindowMs      : 50,
                urgentFlushRefractorySeconds: 5
            }, {
                resolveDeliveryReadState: () => ({}),
                nowFn                   : clock.now,
                setTimerFn              : clock.setTimer,
                clearTimerFn            : clock.clearTimer
            });

            const sub = buildSubscription({
                id                   : 'WAKE_SUB:burst',
                agentIdentity        : '@burst',
                harnessTargetMetadata: {url: 'https://example.com/burst'}
            });

            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-URG-0',
                priority : 'high',
                sentAt   : clock.iso()
            }, 300));

            for (let i = 1; i <= 8; i++) {
                await clock.advanceBy(5);
                CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                    messageId: `M-FLOOD-${i}`,
                    priority : 'normal',
                    sentAt   : clock.iso()
                }, 300 + i));
            }

            await clock.advanceBy(10);
            expect(deliverCalls.length, 'normal flood cannot push urgent timer past 50ms').toBe(1);
            expect(deliverCalls[0].eventData.payload.sourceEventIds).toContain('M-URG-0');
            expect(deliverCalls[0].eventData.payload.sourceEventIds).toContain('M-FLOOD-8');

            for (let i = 1; i <= 10; i++) {
                await clock.advanceBy(400);
                CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                    messageId: `M-BURST-HIGH-${i}`,
                    priority : 'high',
                    sentAt   : clock.iso()
                }, 400 + i));
            }

            await clock.advanceBy(6_000);
            expect(deliverCalls.length, '10 rapid high events coalesce within urgent refractory').toBeLessThanOrEqual(3);
            const deliveredIds = deliverCalls.flatMap(call => call.eventData.payload.sourceEventIds);
            for (let i = 1; i <= 10; i++) {
                expect(deliveredIds).toContain(`M-BURST-HIGH-${i}`);
            }

            const countBeforeTrailing = deliverCalls.length;
            await clock.advanceBy(1_000);
            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-AFTER-BURST-NORMAL',
                priority : 'normal',
                sentAt   : clock.iso()
            }, 500));

            await clock.advanceBy(1_000);
            expect(deliverCalls.length).toBe(countBeforeTrailing);

            await clock.advanceBy(150_000);
            expect(deliverCalls.length).toBe(countBeforeTrailing + 1);
            expect(deliverCalls.at(-1).eventData.payload.sourceEventIds).toEqual(['M-AFTER-BURST-NORMAL']);
        });

        test('AC-4 — _buildDigestEnvelope preserves per-message messageSentAt and getPendingPolicySnapshot reports array per (sub, messageId)', async () => {
            const clock = createFakeClock();
            CoalescingEngineService.configure({
                coalesceWindowSeconds       : 150,
                flushRefractorySeconds      : 120,
                flushHardCapSeconds         : 300,
                urgentCoalesceWindowMs      : 50,
                urgentFlushRefractorySeconds: 5
            }, {
                resolveDeliveryReadState: () => ({}),
                nowFn                   : clock.now,
                setTimerFn              : clock.setTimer,
                clearTimerFn            : clock.clearTimer
            });

            const subA = buildSubscription({id: 'WAKE_SUB:a', agentIdentity: '@a', harnessTargetMetadata: {url: 'https://example.com/a'}});
            const subB = buildSubscription({id: 'WAKE_SUB:b', agentIdentity: '@b', harnessTargetMetadata: {url: 'https://example.com/b'}});

            const earlySentAt = new Date(clock.now() - 40_000).toISOString();
            CoalescingEngineService.enqueue(subA, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-EARLY-NORMAL',
                priority : 'normal',
                sentAt   : earlySentAt
            }, 601));
            CoalescingEngineService.enqueue(subB, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-EARLY-NORMAL',
                priority : 'normal',
                sentAt   : earlySentAt
            }, 602));

            await clock.advanceBy(100);
            const lateUrgentSentAt = clock.iso();
            CoalescingEngineService.enqueue(subA, buildEnvelope('wake/sent_to_me', {
                messageId: 'M-LATE-URGENT',
                priority : 'high',
                sentAt   : lateUrgentSentAt
            }, 603));

            const snapBeforeFlush = CoalescingEngineService.getPendingPolicySnapshot();
            expect(snapBeforeFlush.filter(e => e.messageId === 'M-EARLY-NORMAL')).toHaveLength(2);
            expect(snapBeforeFlush.find(e => e.subscriptionId === 'WAKE_SUB:a' && e.messageId === 'M-EARLY-NORMAL')?.urgent).toBe(false);
            expect(snapBeforeFlush.find(e => e.subscriptionId === 'WAKE_SUB:a' && e.messageId === 'M-LATE-URGENT')?.urgent).toBe(true);

            await clock.advanceBy(50);
            expect(deliverCalls).toHaveLength(1);
            expect(deliverCalls[0].eventData.payload.messageSentAt).toEqual({
                'M-EARLY-NORMAL': earlySentAt,
                'M-LATE-URGENT' : lateUrgentSentAt
            });
        });

        test('configure rejects missing urgentCoalesceWindowMs or urgentFlushRefractorySeconds', () => {
            expect(() => CoalescingEngineService.configure({
                coalesceWindowSeconds : 30,
                flushRefractorySeconds: 120,
                flushHardCapSeconds   : 300
            })).toThrow(/urgentCoalesceWindowMs/);

            expect(() => CoalescingEngineService.configure({
                coalesceWindowSeconds : 30,
                flushRefractorySeconds: 120,
                flushHardCapSeconds   : 300,
                urgentCoalesceWindowMs: 50
            })).toThrow(/urgentFlushRefractorySeconds/);
        });

        test('AC-4(c) — real CoalescingEngineService -> signed receiver -> readWakeDelivery round-trip preserves ISO firstQueuedAt and policyWaitMs', async () => {
            const [{default: crypto}, {default: os}, {createWakeReceiver}, {WakeReceiverState}, {readWakeDelivery}] = await Promise.all([
                import('node:crypto'),
                import('node:os'),
                import('../../../../../../ai/daemons/wake/receiver.mjs'),
                import('../../../../../../ai/daemons/wake/receiverState.mjs'),
                import('../../../../../../ai/services/memory-core/wakeDeliveryReader.mjs')
            ]);

            const dir        = await fs.mkdtemp(path.join(os.tmpdir(), 'coalescer-rt-'));
            const signingKey = crypto.randomBytes(32).toString('hex');
            const t0         = Date.parse('2026-11-15T09:00:00.000Z');
            let   currentNow = t0;
            let receiver, server;

            try {
                const state = new WakeReceiverState({stateDir: path.join(dir, 'state')});
                await state.init();
                const manifestPath = path.join(dir, 'manifest.json');
                const subId        = 'WAKE_SUB:coalesce-rt';
                const route        = {
                    agentIdentity        : '@roundtrip',
                    signingKey,
                    admits               : 'wake/digest',
                    harnessTargetMetadata: {adapter: 'tmux', tmuxSession: 'coalesce-rt'},
                    adapterConfig        : {attemptTimeoutMs: 1000}
                };
                const manifest = {schemaVersion: 1, routes: {[subId]: route}};
                await fs.writeFile(manifestPath, JSON.stringify(manifest), {mode: 0o600});

                receiver = createWakeReceiver({
                    manifest,
                    state,
                    manifestPath,
                    clock   : () => currentNow + 25,
                    dispatch: async () => 'delivered',
                    logger  : {log(){}, warn(){}, error(){}}
                });
                server = receiver.server;
                await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
                const url = `http://127.0.0.1:${server.address().port}/wake`;

                const originalDeliver = WebhookDeliveryService.deliver;
                let   postStatus      = null;
                WebhookDeliveryService.deliver = async (_subscription, envelope) => {
                    const body      = JSON.stringify(envelope),
                          signature = crypto.createHmac('sha256', signingKey).update(body).digest('hex');
                    const response = await fetch(url, {
                        method : 'POST',
                        headers: {
                            'content-type'              : 'application/json',
                            'x-neo-wake-subscription-id': subId,
                            'x-neo-wake-event-id'       : envelope.eventId,
                            'x-neo-wake-schema-version' : '1.0',
                            'x-neo-wake-signature'      : signature
                        },
                        body
                    });
                    postStatus = response.status;
                    return response.status === 202 ? 'delivered' : 'failed';
                };

                CoalescingEngineService.configure(dispatchDefaults, {
                    resolveDeliveryReadState: () => ({}),
                    nowFn                   : () => currentNow,
                    setTimerFn              : () => 1,
                    clearTimerFn            : () => {}
                });

                const sub = buildSubscription({
                    id                   : subId,
                    agentIdentity        : '@roundtrip',
                    harnessTargetMetadata: {url, signingKey}
                });

                CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                    messageId: 'MESSAGE:coalesce-rt-1',
                    priority : 'high',
                    sentAt   : new Date(t0 - 1_000).toISOString()
                }, 701));

                currentNow = t0 + 50;
                await CoalescingEngineService.flushAll();
                await receiver.drain();
                expect(postStatus).toBe(202);

                const reading = await readWakeDelivery({
                    recordsDir   : state.recordsDir,
                    messageIds   : ['MESSAGE:coalesce-rt-1'],
                    includeStages: true,
                    policyQueue  : []
                });
                expect(reading.messageStages['MESSAGE:coalesce-rt-1']).toMatchObject({
                    stage       : 'delivered',
                    settled     : true,
                    urgent      : true,
                    policyWaitMs: 50,
                    timestamps  : {
                        sourceSentAt : new Date(t0 - 1_000).toISOString(),
                        firstQueuedAt: new Date(t0).toISOString(),
                        emittedAt    : new Date(t0 + 50).toISOString()
                    }
                });
            } finally {
                WebhookDeliveryService.deliver = originalDeliver;
                CoalescingEngineService.clearAll();
                if (server) await new Promise(resolve => server.close(resolve));
                await fs.remove(dir);
            }
        });
    });

    test.describe('open-work wake supersession at flush (#2162)', () => {
        const
            SENT_AT = '2026-12-07T00:14:44.051Z',
            NOW_MS  = Date.parse('2026-12-07T00:17:58.000Z'),
            NEWER   = '2026-12-07T00:17:29.198Z';

        test('configure rejects non-function resolveOpenWork', () => {
            expect(() => CoalescingEngineService.configure(dispatchDefaults, {resolveOpenWork: 'bad'})).toThrow(/resolveOpenWork/)
        });

        test('all-superseded open-work queue clears without dispatch or arming refractory', async () => {
            const sub = buildSubscription({harnessTargetMetadata: {coalesceWindow: 0}});

            CoalescingEngineService.configure(dispatchDefaults, {
                nowFn          : () => NOW_MS,
                resolveOpenWork: () => ({
                    state           : 'ok',
                    coverage        : 'complete',
                    observedAt      : NEWER,
                    unobserved      : 0,
                    authoredComplete: true,
                    authored        : [{repo: 'neomjs/neo-agent-brain', number: 2160, stale: false, observedAt: NEWER, holder: {role: 'none', kind: null}}],
                    reviewing       : []
                })
            });

            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'MESSAGE:dead-repair-ci',
                from     : '@system',
                sentAt   : SENT_AT,
                openWork : {repo: 'neomjs/neo-agent-brain', number: 2160, kind: 'repair-ci'}
            }, 901));

            await CoalescingEngineService.flushAll();

            expect(deliverCalls).toHaveLength(0);
            expect(CoalescingEngineService.coalesceState.has(sub.id)).toBe(false);
            expect(CoalescingEngineService.lastFlushAtBySub.has(sub.id)).toBe(false)
        });

        test('mixed queue suppresses only the superseded open-work wake and delivers the surviving peer DM', async () => {
            const sub = buildSubscription({harnessTargetMetadata: {coalesceWindow: 0}});

            CoalescingEngineService.configure(dispatchDefaults, {
                nowFn          : () => NOW_MS,
                resolveOpenWork: () => ({
                    state           : 'ok',
                    coverage        : 'complete',
                    observedAt      : NEWER,
                    unobserved      : 0,
                    authoredComplete: true,
                    authored        : [{repo: 'neomjs/neo-agent-brain', number: 2160, stale: false, observedAt: NEWER, holder: {role: 'none', kind: null}}],
                    reviewing       : []
                })
            });

            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'MESSAGE:dead-repair-ci',
                from     : '@system',
                subject  : 'dead repair-ci',
                sentAt   : SENT_AT,
                openWork : {repo: 'neomjs/neo-agent-brain', number: 2160, kind: 'repair-ci'}
            }, 902));
            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'MESSAGE:live-peer-dm',
                from     : '@bob',
                subject  : 'live peer note',
                sentAt   : SENT_AT
            }, 903));

            await CoalescingEngineService.flushAll();

            expect(deliverCalls).toHaveLength(1);
            expect(deliverCalls[0].eventData.payload.totalEvents).toBe(1);
            expect(deliverCalls[0].eventData.payload.sourceEventIds).toEqual(['MESSAGE:live-peer-dm'])
        });

        test('re-anchors push deadline from surviving events when a superseded leading open-work wake drops at normal timed flush (#2162)', async () => {
            const clock = createFakeClock(NOW_MS);
            const sub   = buildSubscription({
                id                   : 'WAKE_SUB:reanchor-timed',
                agentIdentity        : '@alice',
                harnessTargetMetadata: {url: 'https://example.com/reanchor'}
            });

            CoalescingEngineService.configure({
                coalesceWindowSeconds       : 30,
                flushRefractorySeconds      : 120,
                flushHardCapSeconds         : 30,
                urgentCoalesceWindowMs      : 50,
                urgentFlushRefractorySeconds: 5
            }, {
                nowFn          : clock.now,
                setTimerFn     : clock.setTimer,
                clearTimerFn   : clock.clearTimer,
                resolveOpenWork: () => ({
                    state           : 'ok',
                    coverage        : 'complete',
                    observedAt      : new Date(NOW_MS + 15_000).toISOString(),
                    unobserved      : 0,
                    authoredComplete: true,
                    authored        : [{
                        repo      : 'neomjs/neo-agent-brain',
                        number    : 2160,
                        stale     : false,
                        observedAt: new Date(NOW_MS + 15_000).toISOString(),
                        holder    : {role: 'reviewer', kind: 'review'}
                    }],
                    reviewing       : []
                })
            });

            // t=0s: superseded author wake anchors initial 30s hard-cap deadline
            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'MESSAGE:dead-author-0s',
                from     : '@system',
                subject  : '[open-work:address-changes] neomjs/neo-agent-brain#2160',
                sentAt   : clock.iso(),
                openWork : {repo: 'neomjs/neo-agent-brain', number: 2160, kind: 'address-changes'}
            }, 910));

            // t=29s: ordinary peer DM arrives 1s before the superseded wake's 30s cap
            await clock.advanceBy(29_000);
            const peerEnqueuedAt = clock.now();
            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'MESSAGE:peer-dm-29s',
                from     : '@bob',
                subject  : 'peer note at 29s',
                sentAt   : clock.iso()
            }, 911));

            // t=30s: normal unforced flush drops the 0s wake and re-anchors the peer DM for its own 30s window
            await clock.advanceBy(1_000);
            expect(deliverCalls, '1s-old peer DM must NOT flush on the superseded wake\'s deadline').toHaveLength(0);
            expect(CoalescingEngineService.coalesceState.get(sub.id)?.firstQueuedAt).toBe(peerEnqueuedAt);

            // t=58.999s: still inside the peer DM's own 30s batching window
            await clock.advanceBy(28_999);
            expect(deliverCalls).toHaveLength(0);

            // t=59s (29s + 30s): peer DM delivers cleanly with its own firstQueuedAt
            await clock.advanceBy(1);
            expect(deliverCalls).toHaveLength(1);
            expect(deliverCalls[0].eventData.payload.totalEvents).toBe(1);
            expect(deliverCalls[0].eventData.payload.sourceEventIds).toEqual(['MESSAGE:peer-dm-29s']);
            expect(deliverCalls[0].eventData.payload.firstQueuedAt).toBe(new Date(peerEnqueuedAt).toISOString());
            expect(CoalescingEngineService.coalesceState.has(sub.id)).toBe(false);

            // Advancing further confirms exact-once delivery
            await clock.advanceBy(60_000);
            expect(deliverCalls).toHaveLength(1)
        });

        test('throwing resolveOpenWork fails open and delivers the queued open-work wake', async () => {
            const sub = buildSubscription({harnessTargetMetadata: {coalesceWindow: 0}});

            CoalescingEngineService.configure(dispatchDefaults, {
                nowFn          : () => NOW_MS,
                resolveOpenWork: () => { throw new Error('boom') }
            });

            CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                messageId: 'MESSAGE:keep-on-throw',
                from     : '@system',
                sentAt   : SENT_AT,
                openWork : {repo: 'neomjs/neo-agent-brain', number: 2160, kind: 'repair-ci'}
            }, 904));

            await CoalescingEngineService.flushAll();

            expect(deliverCalls).toHaveLength(1);
            expect(deliverCalls[0].eventData.payload.sourceEventIds).toEqual(['MESSAGE:keep-on-throw'])
        });

        test('a seat that an open P0 binds is woken by a peer and not by its own work elsewhere, and its digest carries the P0', async () => {
            // both wakes ride one flush
            const sub = buildSubscription({harnessTargetMetadata: {coalesceWindow: 30}}),
                  ask = async (resolveOpenP0, logId, resolveOpenWork = () => null) => {
                      deliverCalls.length = 0;
                      CoalescingEngineService.clearAll();
                      CoalescingEngineService.configure(dispatchDefaults, {nowFn: () => NOW_MS, resolveOpenWork, resolveOpenP0});
                      CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                          messageId: 'MESSAGE:closeout',
                          from     : '@system',
                          sentAt   : SENT_AT,
                          openWork : {repo: 'neomjs/neo', number: 7, kind: 'closeout'}
                      }, logId));
                      CoalescingEngineService.enqueue(sub, buildEnvelope('wake/sent_to_me', {
                          messageId: 'MESSAGE:peer', from: '@bob', subject: 'about the P0', sentAt: SENT_AT
                      }, logId + 1));
                      await CoalescingEngineService.flushAll();
                      return deliverCalls.flatMap(({eventData}) => eventData.payload)
                  },
                  asked = [],
                  [bound, ...more] = await ask(identity => {
                      asked.push(identity);
                      return {id: 'p0-fire', item: 'the fire', kind: 'p0', scope: ['neomjs/neo-stage'], seats: ['alice']}
                  }, 910);

            expect(more).toEqual([]);
            expect(bound.sourceEventIds).toEqual(['MESSAGE:peer']);
            // the host prints the row and needs no more of a private register
            expect(bound.p0).toEqual({id: 'p0-fire', item: 'the fire'});
            // one answer for the filter and the text: a P0 that closes in between can't split them
            expect(asked).toEqual([sub.agentIdentity]);

            // without the seat's copy, what is its own by kind is held all the same
            for (const resolveOpenWork of [null, () => { throw new Error('no copy') }]) {
                const payloads = await ask(() => ({id: 'p0-fire', item: 'the fire'}), 915, resolveOpenWork);

                expect(payloads.map(({sourceEventIds, p0}) => [sourceEventIds, p0.id])).toEqual([[['MESSAGE:peer'], 'p0-fire']])
            }

            // no P0, and a reader that fails: both wakes, and the digest of today
            for (const resolveOpenP0 of [() => null, () => { throw new Error('the fire') }, null]) {
                const payloads = await ask(resolveOpenP0, 920);

                expect(payloads.flatMap(({sourceEventIds}) => sourceEventIds)).toEqual(['MESSAGE:closeout', 'MESSAGE:peer']);
                payloads.forEach(payload => expect(payload).not.toHaveProperty('p0'))
            }

            expect(() => CoalescingEngineService.configure(dispatchDefaults, {resolveOpenP0: 'bad'})).toThrow(/resolveOpenP0/)
        })
    });

});
