import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'MailboxWakeSettleTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import                             'neo.mjs/src/manager/Instance.mjs';
import fs                    from 'node:fs/promises';
import os                    from 'node:os';
import path                  from 'node:path';
import RequestContextService from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import {createWakeReceiver}  from '../../../../../../ai/daemons/wake/receiver.mjs';
import {WakeReceiverState}   from '../../../../../../ai/daemons/wake/receiverState.mjs';
import {readWakeDelivery}    from '../../../../../../ai/services/memory-core/wakeDeliveryReader.mjs';
import {SETTLEMENT_RETRY_MS} from '../../../../../../ai/services/memory-core/wakeCoalescePolicy.mjs';

test.describe.configure({mode: 'serial'});

test.describe('MailboxService ↔ WakeSubscriptionService ↔ createWakeReceiver settled-source skip', () => {
    let GraphService, LifecycleService, MailboxService, WakeSubscriptionService, WebhookDeliveryService;
    let baseUrl, originalReadFn, receiver, signingKey, state, stateDir, subscriptionId;

    const SENDER    = '@wake-settle-sender',
          RECIPIENT = '@wake-settle-recipient';

    test.beforeAll(async () => {
        GraphService            = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        MailboxService          = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).default;
        WakeSubscriptionService = (await import('../../../../../../ai/services/memory-core/WakeSubscriptionService.mjs')).default;
        WebhookDeliveryService  = (await import('../../../../../../ai/services/memory-core/WebhookDeliveryService.mjs')).default;
        LifecycleService        = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;

        if (!LifecycleService._initPromise) {
            await LifecycleService.initAsync();
        } else {
            await LifecycleService.ready();
        }

        originalReadFn = WakeSubscriptionService.wakeDeliveryReadFn;
        WebhookDeliveryService.configure({attemptTimeoutSeconds: 5});

        GraphService.upsertNode({id: SENDER,    type: 'AgentIdentity', name: 'Wake Settle Sender',    properties: {accountType: 'agent'}});
        GraphService.upsertNode({id: RECIPIENT, type: 'AgentIdentity', name: 'Wake Settle Recipient', properties: {accountType: 'agent'}});
    });

    test.afterAll(() => {
        WakeSubscriptionService.wakeDeliveryReadFn = originalReadFn;
        GraphService.removeNodes([SENDER, RECIPIENT]);
    });

    test.beforeEach(async () => {
        stateDir       = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-mailbox-wake-settle-'));
        state          = new WakeReceiverState({stateDir});
        signingKey     = 'b'.repeat(64);
        subscriptionId = `WAKE_SUB:settle-${Date.now()}`;

        await state.init();
        receiver = createWakeReceiver({
            manifest: {
                schemaVersion: 1,
                routes       : {
                    [subscriptionId]: {
                        signingKey,
                        agentIdentity        : RECIPIENT,
                        admits               : 'wake/digest',
                        harnessTargetMetadata: {adapter: 'tmux', tmuxSession: 'settle-spec'},
                        adapterConfig        : {attemptTimeoutMs: 100}
                    }
                }
            },
            state,
            // Park every dispatch as deferred so accepted digests remain `pending` in WakeReceiverState.
            dispatch       : async () => ({outcome: 'deferred', outcomeReason: 'system-events-recycled'}),
            rotationRetryMs: 60_000,
            logger         : {error() {}, warn() {}, log() {}}
        });

        await new Promise((resolve, reject) => {
            receiver.server.once('error', reject);
            receiver.server.listen(0, '127.0.0.1', resolve);
        });
        baseUrl = `http://127.0.0.1:${receiver.server.address().port}`;

        GraphService.upsertNode({
            id        : subscriptionId,
            type      : 'WAKE_SUBSCRIPTION',
            properties: {
                agentIdentity        : RECIPIENT,
                trigger              : 'SENT_TO_ME',
                status               : 'active',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {
                    url        : `${baseUrl}/wake`,
                    signingKey,
                    adapter    : 'tmux',
                    tmuxSession: 'settle-spec'
                }
            }
        });

        WakeSubscriptionService.wakeDeliveryReadFn = opts => readWakeDelivery({...opts, recordsDir: state.recordsDir});
    });

    test.afterEach(async () => {
        await WakeSubscriptionService._pendingSettlements.get(RECIPIENT)?.promise;
        GraphService.removeNodes([subscriptionId]);
        await new Promise(resolve => receiver.server.close(resolve));
        await fs.rm(stateDir, {recursive: true, force: true});
    });

    const asRecipient = callback => RequestContextService.run({agentIdentityNodeId: RECIPIENT}, callback);
    const sendDirect  = (subject, extra = {}) => RequestContextService.run({agentIdentityNodeId: SENDER}, () =>
        MailboxService.addMessage({to: RECIPIENT, subject, body: 'fixture', ...extra}));

    const acceptPendingDigest = async (eventId, sourceEventIds, adapter = 'tmux') => (await state.accept({
        subscriptionId,
        eventId,
        sourceEventIds,
        route   : {agentIdentity: RECIPIENT, harnessTargetMetadata: {adapter, tmuxSession: 'settle-spec'}, adapterConfig: {attemptTimeoutMs: 100}},
        envelope: {
            schemaVersion: '1.0',
            eventType    : 'wake/digest',
            eventId,
            subscriptionId,
            agentIdentity: RECIPIENT,
            payload      : {
                totalEvents: sourceEventIds.length,
                sourceEventIds,
                breakdown  : {sent_to_me: {count: sourceEventIds.length}}
            }
        }
    })).record;

    test('incremental markRead and terminal transitionTask settle matching pending receiver records while preserving unread digests', async () => {
        const msg1    = await sendDirect('incremental 1');
        const msg2    = await sendDirect('incremental 2');
        const taskMsg = await sendDirect('task item', {
            task: {id: 'open-work-review-1', state: 'Submitted', assignee: RECIPIENT}
        });

        const recMsg1 = await acceptPendingDigest('wake-digest:inc-1', [msg1.messageId]);
        const recMsg2 = await acceptPendingDigest('wake-digest:inc-2', [msg2.messageId]);
        const recTask = await acceptPendingDigest('wake-digest:inc-task', ['TASK:open-work-review-1', taskMsg.messageId]);

        await asRecipient(() => MailboxService.markRead({messageId: [msg1.messageId, taskMsg.messageId]}));

        await expect.poll(async () => (await state.read(recMsg1.recordKey)).state).toBe('skipped');
        await receiver.drain();
        expect((await state.read(recMsg1.recordKey)).outcomeReason).toBe('source-events-already-handled');
        expect((await state.read(recMsg2.recordKey)).state).toBe('pending');
        // recTask still awaits TASK:open-work-review-1 terminal transition
        expect((await state.read(recTask.recordKey)).state).toBe('pending');

        await asRecipient(() => MailboxService.transitionTask({taskId: taskMsg.messageId, newState: 'Working'}));
        await receiver.drain();
        expect((await state.read(recTask.recordKey)).state).toBe('pending');

        await asRecipient(() => MailboxService.transitionTask({taskId: taskMsg.messageId, newState: 'Completed'}));
        await expect.poll(async () => (await state.read(recTask.recordKey)).state).toBe('skipped');
        await receiver.drain();
        expect((await state.read(recTask.recordKey)).outcomeReason).toBe('source-events-already-handled');

        // Clean up unread msg2 so next serial test starts at unreadCount === 0
        await asRecipient(() => MailboxService.markRead({messageId: msg2.messageId}));
        await expect.poll(async () => (await state.read(recMsg2.recordKey)).state).toBe('skipped');
        await receiver.drain();
    });

    test('separate reads settle the complete digest while an unrelated message remains unread', async () => {
        const a = await sendDirect('first read'), b = await sendDirect('second read'), c = await sendDirect('leave unread'),
              complete = await acceptPendingDigest('wake-digest:split', [a.messageId, b.messageId]),
              mixed    = await acceptPendingDigest('wake-digest:mixed', [a.messageId, c.messageId]);

        await asRecipient(() => MailboxService.markRead({messageId: a.messageId}));
        await WakeSubscriptionService._pendingSettlements.get(RECIPIENT).promise;
        expect((await state.read(complete.recordKey)).state).toBe('pending');

        await asRecipient(() => MailboxService.markRead({messageId: b.messageId}));
        await expect.poll(async () => (await state.read(complete.recordKey)).state).toBe('skipped');
        const counts = await asRecipient(() => MailboxService.listMessages({status: 'unread', projection: 'counts'}));
        expect(counts.unreadCount).toBe(1);

        await expect.poll(async () => (await state.read(mixed.recordKey)).state).toBe('pending');
        expect(MailboxService._resolveHandledWakeSources([c.messageId], RECIPIENT).size).toBe(0);
        await asRecipient(() => MailboxService.markRead({messageId: c.messageId}));
        await expect.poll(async () => (await state.read(mixed.recordKey)).state).toBe('skipped');
    });

    test('a nonempty inbox still reconciles an earlier broadcast for this recipient only', async () => {
        const other = '@wake-settle-other';
        GraphService.upsertNode({id: other, type: 'AgentIdentity', name: 'Other recipient', properties: {accountType: 'agent'}});
        try {
            const {messageId} = await sendDirect('broadcast', {to: 'AGENT:*'}),
                  unrelated   = await sendDirect('unrelated unread'),
                  counts      = () => asRecipient(() => MailboxService.listMessages({status: 'unread', projection: 'counts'}));

            await RequestContextService.run({agentIdentityNodeId: other}, () => MailboxService.markRead({messageId}));
            await WakeSubscriptionService._pendingSettlements.get(other).promise;
            const record = await acceptPendingDigest('wake-digest:broadcast', [messageId, messageId]);

            expect((await counts()).unreadCount).toBe(2);
            await WakeSubscriptionService._pendingSettlements.get(RECIPIENT).promise;
            expect((await state.read(record.recordKey)).state).toBe('pending');

            // Simulate a read committed while the receiver was unavailable.
            await asRecipient(() => MailboxService.markRead({messageId}, {_skipSettle: true}));
            expect((await counts()).unreadCount).toBe(1);
            await expect.poll(async () => (await state.read(record.recordKey)).state).toBe('skipped');
            await asRecipient(() => MailboxService.markRead({messageId: unrelated.messageId}));
        } finally {
            GraphService.removeNodes([other]);
        }
    });

    test('a protected record is eligible again after release with no change to its source IDs', async () => {
        const {messageId} = await sendDirect('protected'),
              record      = await acceptPendingDigest('wake-digest:protected', [messageId], 'primary-session'),
              directory   = path.join(stateDir, 'primary-sessions'),
              slot        = path.join(directory, RECIPIENT.slice(1) + '.json'),
              sweep       = now => WakeSubscriptionService.reconcileHistoricalPendingWakes(RECIPIENT, {
                  now, resolveHandledSources: (ids, owner) => MailboxService._resolveHandledWakeSources(ids, owner)
              });

        await asRecipient(() => MailboxService.markRead({messageId}, {_skipSettle: true}));
        await fs.mkdir(directory, {recursive: true, mode: 0o700});
        const binding = {seat: RECIPIENT, generation: '100:boot', family: 'codex-desktop', threadId: '11111111-1111-4111-8111-111111111111'};
        await fs.writeFile(slot, JSON.stringify({
            version: 1, binding, inflight: {recordKey: record.recordKey, status: 'unknown', nonce: '22222222-2222-4222-8222-222222222222'}
        }), {mode: 0o600});
        expect((await sweep(0)).settledRoutes).toBe(1);
        expect((await state.read(record.recordKey)).state).toBe('pending');

        await fs.writeFile(slot, JSON.stringify({version: 2, binding, inflight: null, urgentInflight: null}));
        expect((await sweep(1)).settledRoutes).toBe(0);
        expect((await sweep(SETTLEMENT_RETRY_MS)).settledRoutes).toBe(1);
        expect((await state.read(record.recordKey)).state).toBe('skipped');
    });

    test('retry after failure preserves shared IDs across the 500-source boundary', async () => {
        const ids      = Array.from({length: 501}, (_, i) => 'MESSAGE:' + String(i).padStart(3, '0')),
              records  = [await acceptPendingDigest('wake-digest:many', ids.slice(0, 500)),
                          await acceptPendingDigest('wake-digest:pair', [ids[0], ids[500]])],
              original = WebhookDeliveryService.deliverSettle,
              sweep    = now => WakeSubscriptionService.reconcileHistoricalPendingWakes(RECIPIENT, {
                  now, resolveHandledSources: () => ids
              });
        try {
            WebhookDeliveryService.deliverSettle = async () => 'failed';
            expect((await sweep(0)).settledRoutes).toBe(0);
        } finally {
            WebhookDeliveryService.deliverSettle = original;
        }
        expect((await sweep(1)).settledRoutes).toBe(0);
        expect((await sweep(SETTLEMENT_RETRY_MS)).settledRoutes).toBe(1);
        for (const record of records) expect((await state.read(record.recordKey)).state).toBe('skipped');
    });

    test('a burst shares one read and a change during an unavailable read gets one trailing pass', async () => {
        const service  = WakeSubscriptionService,
              original = service.wakeDeliveryReadFn,
              started  = Promise.withResolvers(),
              first    = Promise.withResolvers(),
              read     = () => service.scheduleWakeSettlement(RECIPIENT, [], () => {
                  resolutions++;
                  return [];
              });
        let calls = 0, resolutions = 0;
        service.wakeDeliveryReadFn = () => {
            calls++;
            started.resolve();
            return first.promise;
        };
        try {
            const pass = read();
            expect(read()).toBe(pass);
            await started.promise;
            expect(calls).toBe(1);
            expect(read()).toBe(pass);
            expect(read()).toBe(pass);
            first.resolve({deliveryReadable: false});
            await pass;
            expect(calls).toBe(2);
            expect(resolutions).toBe(0);
            expect(service._pendingSettlements.has(RECIPIENT)).toBe(false);
        } finally {
            first.resolve({deliveryReadable: false});
            service.wakeDeliveryReadFn = original;
        }
    });

    test('historical 189-record pending backlog settles on unreadCount === 0 while unhandled records stay pending', async () => {
        const settledIds = [];
        for (let bit = 0; bit < 8; bit++) {
            const msg = await sendDirect(`historical already-read ${bit}`);
            settledIds.push(msg.messageId);
        }
        // Mark read BEFORE the 189 historical pending records are written (simulating pre-existing queue)
        await asRecipient(() => MailboxService.markRead({messageId: settledIds}));
        await WakeSubscriptionService._pendingSettlements.get(RECIPIENT).promise;
        await receiver.drain();

        const historicalKeys = [];
        for (let mask = 1; mask <= 189; mask++) {
            const subset = settledIds.filter((_, bit) => (mask & (1 << bit)) !== 0);
            const record = await acceptPendingDigest(`wake-digest:hist-${mask}`, subset);
            historicalKeys.push(record.recordKey);
        }
        const unhandledRecord = await acceptPendingDigest('wake-digest:hist-unhandled', ['MESSAGE:not-in-graph']);

        expect((await state.list('pending')).length).toBe(190);

        const counts = await asRecipient(() => MailboxService.listMessages({status: 'unread', projection: 'counts'}));
        expect(counts.unreadCount).toBe(0);

        await expect.poll(async () => (await state.list('skipped')).length).toBe(189);
        await receiver.drain();
        const skipped = await state.list('skipped');
        expect(new Set(skipped.map(r => r.recordKey))).toEqual(new Set(historicalKeys));
        expect((await state.read(unhandledRecord.recordKey)).state).toBe('pending');
    });

    test('a deliverSettle that never resolves leaves markRead and zero-unread counts returning promptly', async () => {
        const msg = await sendDirect('off-path promptness');
        await acceptPendingDigest('wake-digest:off-path', [msg.messageId]);

        const originalDeliverSettle = WebhookDeliveryService.deliverSettle;
        const {promise, resolve} = Promise.withResolvers();
        let settleInvocations = 0;
        WebhookDeliveryService.deliverSettle = () => {
            settleInvocations++;
            return promise;
        };

        try {
            const tMark = performance.now();
            const markRes = await asRecipient(() => MailboxService.markRead({messageId: msg.messageId}));
            const markElapsedMs = performance.now() - tMark;
            expect(markRes.status).toBe('read');
            expect(markElapsedMs).toBeLessThan(250);

            const tCounts = performance.now();
            const countsRes = await asRecipient(() => MailboxService.listMessages({status: 'unread', projection: 'counts'}));
            const countsElapsedMs = performance.now() - tCounts;
            expect(countsRes.unreadCount).toBe(0);
            expect(countsElapsedMs).toBeLessThan(250);

            await expect.poll(() => settleInvocations).toBeGreaterThanOrEqual(1);
        } finally {
            WebhookDeliveryService.deliverSettle = originalDeliverSettle;
            resolve('skipped');
        }
    });

    test('historical sweep sends only wholly-settleable records, batches TASK:* lookups in one query, and skips unchanged candidate sets', async () => {
        const settledMsg = await sendDirect('partial digest handled half');
        const taskMsgA   = await sendDirect('batch task A', {
            task: {id: 'batch-task-1', state: 'Submitted', assignee: RECIPIENT}
        });
        const taskMsgB   = await sendDirect('batch task B', {
            task: {id: 'batch-task-2', state: 'Submitted', assignee: RECIPIENT}
        });

        const originalDeliverSettle = WebhookDeliveryService.deliverSettle;
        // Suppress incremental HTTP settles during fixture setup so sentEnvelopes measures only the historical sweep.
        WebhookDeliveryService.deliverSettle = async () => 'skipped';

        await asRecipient(() => MailboxService.markRead({
            messageId: [settledMsg.messageId, taskMsgA.messageId, taskMsgB.messageId]
        }));
        await asRecipient(() => MailboxService.transitionTask({taskId: taskMsgA.messageId, newState: 'Working'}));
        await asRecipient(() => MailboxService.transitionTask({taskId: taskMsgA.messageId, newState: 'Completed'}));
        await asRecipient(() => MailboxService.transitionTask({taskId: taskMsgB.messageId, newState: 'Working'}));
        await asRecipient(() => MailboxService.transitionTask({taskId: taskMsgB.messageId, newState: 'Failed'}));
        await WakeSubscriptionService._pendingSettlements.get(RECIPIENT).promise;

        // Seed 4 pending records:
        // 1. Non-settleable pulse breakdown (receiver would refuse)
        await state.accept({
            subscriptionId,
            eventId       : 'wake-digest:refused-pulse',
            sourceEventIds: ['HEARTBEAT_PULSE:@wake-settle-recipient:1'],
            route         : {agentIdentity: RECIPIENT, harnessTargetMetadata: {adapter: 'tmux', tmuxSession: 'settle-spec'}, adapterConfig: {attemptTimeoutMs: 100}},
            envelope      : {
                schemaVersion: '1.0',
                eventType    : 'wake/digest',
                eventId      : 'wake-digest:refused-pulse',
                subscriptionId,
                agentIdentity: RECIPIENT,
                payload      : {
                    totalEvents   : 1,
                    sourceEventIds: ['HEARTBEAT_PULSE:@wake-settle-recipient:1'],
                    breakdown     : {heartbeat_pulse: {count: 1}}
                }
            }
        });
        // 2. Partially handled digest (settledMsg + unhandled sibling -> receiver would refuse)
        await acceptPendingDigest('wake-digest:refused-partial', [settledMsg.messageId, 'MESSAGE:unhandled-sibling']);
        // 3 & 4. Two wholly-settleable TASK:* digests
        await acceptPendingDigest('wake-digest:task-batch-1', ['TASK:batch-task-1']);
        await acceptPendingDigest('wake-digest:task-batch-2', ['TASK:batch-task-2']);

        const sqlite          = GraphService.db.storage.db;
        const originalPrepare = sqlite.prepare.bind(sqlite);
        const sentEnvelopes   = [];
        let   taskBatchSqlCount = 0;

        sqlite.prepare = sql => {
            if (typeof sql === 'string' && sql.includes("$.properties.task.id") && sql.includes('json_each')) {
                taskBatchSqlCount++;
            }
            return originalPrepare(sql);
        };
        // Return 'skipped' (simulating un-upgraded or non-mutating endpoint) so pending records remain unchanged on disk.
        WebhookDeliveryService.deliverSettle = async (_sub, envelope) => {
            sentEnvelopes.push(envelope);
            return 'skipped';
        };

        try {
            const firstCounts = await asRecipient(() => MailboxService.listMessages({status: 'unread', projection: 'counts'}));
            expect(firstCounts.unreadCount).toBe(0);

            await expect.poll(() => sentEnvelopes.length).toBe(1);
            expect(taskBatchSqlCount).toBe(1);
            expect(sentEnvelopes[0].payload.settledSourceEventIds.slice().sort()).toEqual([
                'TASK:batch-task-1',
                'TASK:batch-task-2'
            ]);

            // Second zero-unread counts call over unchanged pending records sends NO settle.
            taskBatchSqlCount = 0;
            const secondCounts = await asRecipient(() => MailboxService.listMessages({status: 'unread', projection: 'counts'}));
            expect(secondCounts.unreadCount).toBe(0);

            await WakeSubscriptionService.reconcileHistoricalPendingWakes(RECIPIENT, {
                resolveHandledSources: (ids, owner) => MailboxService._resolveHandledWakeSources(ids, owner)
            });
            expect(sentEnvelopes.length).toBe(1);
        } finally {
            sqlite.prepare                       = originalPrepare;
            WebhookDeliveryService.deliverSettle = originalDeliverSettle;
        }
    });
});
