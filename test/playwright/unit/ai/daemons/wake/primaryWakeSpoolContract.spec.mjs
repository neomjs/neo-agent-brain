import {test, expect} from '@playwright/test';
import fs             from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';
import {
    hasPrimaryWakeRecipient,
    isSpoolPointerActive,
    NATIVE_DIAGNOSTIC_REASONS,
    NATIVE_DISPATCH_REASONS,
    primaryWakeSeatForAddress,
    primaryWakeSpoolPath,
    SIDECAR_UNRESPONSIVE_MS,
    SIDECAR_UNRESPONSIVE_REASON,
    stagePrimaryWake,
    urgentPrimaryWakeSpoolPath
} from '../../../../../../ai/daemons/wake/primaryWakeSpool.mjs';
import {
    RECORD_RETENTION_MS,
    WakeReceiverState
} from '../../../../../../ai/daemons/wake/receiverState.mjs';
import {OUTBOX_LOCK_TIMEOUT_CODE} from '../../../../../../ai/daemons/wake/outboxLock.mjs';

const DAY = 24 * 60 * 60 * 1000;

test('receipt correlation requires seat, key, generation and both UUIDs', () => {
    const context   = {seat:'@ada',recordKey:'a'.repeat(64)},
          recipient = {...context,generation:'g',threadId:'11111111-1111-1111-1111-111111111111',nonce:'22222222-2222-2222-2222-222222222222'};
    expect(hasPrimaryWakeRecipient(recipient,context)).toBe(true);
    for (const bad of [{seat:'@other'},{recordKey:'b'.repeat(64)},{generation:''},{threadId:'bad'},{nonce:'bad'}]) {
        expect(hasPrimaryWakeRecipient({...recipient,...bad},context)).toBe(false)
    }
});

test('native profiles bind the canonical seat and exact family layout', () => {
    for (const [family,address] of [['codex-desktop','/agents/ada/harness/codex-desktop/electron-profile'],['antigravity','/agents/ada/harness/antigravity']]) {
        expect(primaryWakeSeatForAddress({family,instanceAddress:address,agentId:'ada'})).toEqual({agentId:'ada',instanceHome:`/agents/ada/harness/${family}`});
        expect(primaryWakeSeatForAddress({family,instanceAddress:address,agentId:'other'})).toBeNull();
        expect(primaryWakeSeatForAddress({family,instanceAddress:address+'/../wrong'})).toBeNull()
    }
    expect(primaryWakeSeatForAddress({family:'codex-desktop',instanceAddress:'/agents/ada/harness/codex-desktop/wrong'})).toBeNull()
});

test.describe('archived spool pointers (#2117)', () => {
    const seat  = '@fixture',
          sub   = 'WAKE_SUB:spool-archive',
          route = {
              agentIdentity        : seat,
              harnessTargetMetadata: {adapter: 'primary-session'},
              adapterConfig        : {primarySession: {agentId: 'fixture', family: 'codex-desktop'}}
          };

    let stateDir, state, now, expired, recent;

    const accept = ({eventId, sourceEventIds, acceptedAt = recent, urgent = false}) => state.accept({
        subscriptionId: sub,
        eventId,
        sourceEventIds,
        acceptedAt,
        envelope      : {
            eventType     : 'wake/digest',
            agentIdentity : seat,
            subscriptionId: sub,
            payload       : {totalEvents: 1, urgent}
        },
        route,
        metadata: {urgent}
    }).then(result => result.record);

    const exists = filePath => fs.access(filePath).then(() => true, () => false);

    test.beforeEach(async () => {
        now      = Date.now();
        expired  = new Date(now - RECORD_RETENTION_MS - DAY).toISOString();
        recent   = new Date(now - DAY).toISOString();
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-primary-spool-'));
        state    = new WakeReceiverState({stateDir});
        await state.init();
    });

    test.afterEach(async () => {
        await fs.rm(stateDir, {recursive: true, force: true});
    });

    test('isSpoolPointerActive settles archived terminal pointers and still fails closed on missing/corrupt/pending/partial records', async () => {
        const archivedSkipped   = await accept({eventId: 'arch-skip',   sourceEventIds: ['MESSAGE:arch-skip'],   acceptedAt: expired, urgent: true});
        const archivedDelivered = await accept({eventId: 'arch-deliv',  sourceEventIds: ['MESSAGE:arch-deliv'],  acceptedAt: expired});
        const batchA            = await accept({eventId: 'arch-batchA', sourceEventIds: ['MESSAGE:arch-batchA'], acceptedAt: expired});
        const batchB            = await accept({eventId: 'arch-batchB', sourceEventIds: ['MESSAGE:arch-batchB'], acceptedAt: expired});
        const livePending       = await accept({eventId: 'live-pend',   sourceEventIds: ['MESSAGE:live-pend'],   acceptedAt: recent});

        await state.transition(archivedSkipped.recordKey,   'pending', 'skipped');
        await state.transition(archivedDelivered.recordKey, 'pending', 'delivered');
        await state.transition(batchA.recordKey,            'pending', 'delivered');
        await state.transition(batchB.recordKey,            'pending', 'delivered');

        expect(await state.pruneRecords({now})).toBe(4);
        for (const retired of [archivedSkipped, archivedDelivered, batchA, batchB]) {
            expect(await exists(state.getRecordPath(retired.recordKey))).toBe(false);
            expect(await exists(state.getArchivePath(retired.recordKey))).toBe(true);
        }

        // a) Uncommitted pointer, delivered singleton attempt, and delivered multi-member batch attempt settle false once archived.
        expect(await isSpoolPointerActive({recordKey: archivedSkipped.recordKey, urgent: true}, state, null)).toBe(false);
        expect(await isSpoolPointerActive({recordKey: archivedDelivered.recordKey}, state, null)).toBe(false);
        expect(await isSpoolPointerActive(
            {recordKey: archivedDelivered.recordKey},
            state,
            {recordKey: archivedDelivered.recordKey, status: 'delivered'}
        )).toBe(false);
        expect(await isSpoolPointerActive(
            {recordKey: batchA.recordKey},
            state,
            {
                recordKey: batchA.recordKey,
                status   : 'delivered',
                members  : [{recordKey: batchA.recordKey}, {recordKey: batchB.recordKey}]
            }
        )).toBe(false);

        // b) Fail-closed checks: missing unarchived key, corrupt archive JSON, non-terminal live pending, partial/skipped batch, minimal {read} stub.
        expect(await isSpoolPointerActive({recordKey: 'c'.repeat(64), urgent: true}, state, null)).toBe(true);

        const corruptArchiveKey = 'd'.repeat(64);
        await fs.mkdir(path.dirname(state.getArchivePath(corruptArchiveKey)), {recursive: true});
        await fs.writeFile(state.getArchivePath(corruptArchiveKey), '{broken');
        expect(await isSpoolPointerActive({recordKey: corruptArchiveKey}, state, null)).toBe(true);

        expect(await isSpoolPointerActive({recordKey: livePending.recordKey}, state, null)).toBe(true);

        expect(await isSpoolPointerActive(
            {recordKey: batchA.recordKey},
            state,
            {
                recordKey: batchA.recordKey,
                status   : 'delivered',
                members  : [{recordKey: batchA.recordKey}, {recordKey: archivedSkipped.recordKey}]
            }
        )).toBe(true);
        expect(await isSpoolPointerActive(
            {recordKey: batchA.recordKey},
            state,
            {
                recordKey: batchA.recordKey,
                status   : 'delivered',
                members  : [{recordKey: batchA.recordKey}, {recordKey: 'e'.repeat(64)}]
            }
        )).toBe(true);

        const minimalMissingStub  = {read: async () => { throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'}); }};
        const minimalTerminalStub = {read: async () => ({state: 'delivered'})};
        expect(await isSpoolPointerActive({recordKey: archivedDelivered.recordKey}, minimalMissingStub, null)).toBe(true);
        expect(await isSpoolPointerActive({recordKey: archivedDelivered.recordKey}, minimalTerminalStub, null)).toBe(false);
    });

    test('stagePrimaryWake unblocks ordinary and urgent wakes after archived urgent retirement, cleans stale .urgent files, and holds missing keys', async () => {
        const normalPointer = primaryWakeSpoolPath(stateDir, seat);
        const urgentPointer = urgentPrimaryWakeSpoolPath(stateDir, seat);
        const sessionPath   = path.join(stateDir, 'primary-sessions', 'fixture.json');

        // 1. Archived skipped urgent wake unblocks a subsequent ordinary wake and cleans stale .urgent.request.json + .status.
        const skippedUrgent = await accept({eventId: 'u-skip', sourceEventIds: ['MESSAGE:u-skip'], acceptedAt: expired, urgent: true});
        await stagePrimaryWake(skippedUrgent, {state, stateDir});
        await fs.writeFile(urgentPointer + '.status', JSON.stringify({
            recordKey     : skippedUrgent.recordKey,
            subscriptionId: sub,
            reason        : 'native-recipient:awaiting-readiness'
        }), {mode: 0o600});
        await state.transition(skippedUrgent.recordKey, 'pending', 'skipped');
        expect(await state.pruneRecords({now})).toBe(1);

        const ordinary = await accept({eventId: 'ord-1', sourceEventIds: ['MESSAGE:ord-1'], acceptedAt: recent, urgent: false});
        expect(await stagePrimaryWake(ordinary, {state, stateDir})).toEqual({
            status: 'pending',
            reason: 'awaiting the native recipient'
        });
        expect(JSON.parse(await fs.readFile(normalPointer, 'utf8'))).toEqual({recordKey: ordinary.recordKey});
        expect(await exists(urgentPointer)).toBe(false);
        expect(await exists(urgentPointer + '.status')).toBe(false);

        // Mark ordinary terminal so it does not hold normalPointer for the remaining checks.
        await state.transition(ordinary.recordKey, 'pending', 'delivered');

        // 2. Archived delivered urgent wake (with urgentInflight attempt) unblocks a subsequent urgent wake.
        const deliveredUrgent = await accept({eventId: 'u-deliv', sourceEventIds: ['MESSAGE:u-deliv'], acceptedAt: expired, urgent: true});
        await stagePrimaryWake(deliveredUrgent, {state, stateDir});
        await fs.writeFile(urgentPointer + '.status', JSON.stringify({
            recordKey     : deliveredUrgent.recordKey,
            subscriptionId: sub,
            reason        : 'native-recipient:awaiting-readiness'
        }), {mode: 0o600});
        await fs.writeFile(sessionPath, JSON.stringify({
            version       : 1,
            binding       : null,
            inflight      : null,
            urgentInflight: {
                status   : 'delivered',
                recordKey: deliveredUrgent.recordKey,
                nonce    : '11111111-1111-4111-8111-111111111111'
            }
        }), {mode: 0o600});
        await state.transition(deliveredUrgent.recordKey, 'pending', 'delivered');
        expect(await state.pruneRecords({now})).toBe(1);

        const nextUrgent = await accept({eventId: 'u-next', sourceEventIds: ['MESSAGE:u-next'], acceptedAt: recent, urgent: true});
        expect(await stagePrimaryWake(nextUrgent, {state, stateDir})).toEqual({
            status: 'pending',
            reason: 'awaiting the native recipient'
        });
        expect(JSON.parse(await fs.readFile(urgentPointer, 'utf8'))).toEqual({recordKey: nextUrgent.recordKey, urgent: true});
        expect(await exists(urgentPointer + '.status')).toBe(false);
        await state.transition(nextUrgent.recordKey, 'pending', 'delivered');

        // 3. Missing unarchived key in .urgent.request.json fails closed for BOTH ordinary and urgent wakes.
        const missingKey = 'f'.repeat(64);
        await fs.writeFile(sessionPath, JSON.stringify({version: 1, binding: null, inflight: null, urgentInflight: null}), {mode: 0o600});
        await fs.writeFile(urgentPointer, JSON.stringify({recordKey: missingKey, urgent: true}), {mode: 0o600});
        await fs.writeFile(urgentPointer + '.status', JSON.stringify({
            recordKey     : missingKey,
            subscriptionId: sub,
            reason        : 'native-recipient:awaiting-readiness'
        }), {mode: 0o600});

        const blockedOrdinary = await accept({eventId: 'ord-blocked', sourceEventIds: ['MESSAGE:ord-blocked'], acceptedAt: recent, urgent: false});
        const blockedUrgent   = await accept({eventId: 'u-blocked',   sourceEventIds: ['MESSAGE:u-blocked'],   acceptedAt: recent, urgent: true});

        expect(await stagePrimaryWake(blockedOrdinary, {state, stateDir})).toEqual({
            status: 'pending',
            reason: 'urgent native wake outstanding'
        });
        expect(await stagePrimaryWake(blockedUrgent, {state, stateDir})).toEqual({
            status: 'pending',
            reason: 'earlier urgent native wake outstanding'
        });
        expect(await exists(urgentPointer)).toBe(true);
        expect(await exists(urgentPointer + '.status')).toBe(true);
    });

    test('stagePrimaryWake surfaces native-recipient:sidecar-unresponsive past 60s without .status/.result and clears on response (#2467)', async () => {
        expect(SIDECAR_UNRESPONSIVE_MS).toBe(60_000);
        expect(SIDECAR_UNRESPONSIVE_REASON).toBe('native-recipient:sidecar-unresponsive');
        expect(NATIVE_DIAGNOSTIC_REASONS).toContain(SIDECAR_UNRESPONSIVE_REASON);
        expect(NATIVE_DISPATCH_REASONS).not.toContain(SIDECAR_UNRESPONSIVE_REASON);

        const t0 = Date.parse('2026-12-21T02:00:00.000Z');

        for (const urgent of [false, true]) {
            const pointerPath = urgent ? urgentPrimaryWakeSpoolPath(stateDir, seat) : primaryWakeSpoolPath(stateDir, seat);
            const rec         = await accept({
                eventId       : urgent ? 'unresp-urgent' : 'unresp-normal',
                sourceEventIds: [urgent ? 'MESSAGE:unresp-u' : 'MESSAGE:unresp-n'],
                acceptedAt    : new Date(t0).toISOString(),
                urgent
            });
            const aged = {...rec, hostStagedAt: new Date(t0).toISOString()};

            // Fresh pointer write never false-positives even if record already carried an older hostStagedAt.
            expect(await stagePrimaryWake(aged, {state, stateDir, now: () => t0 + SIDECAR_UNRESPONSIVE_MS + 5_000})).toEqual({
                status: 'pending',
                reason: 'awaiting the native recipient'
            });
            expect(JSON.parse(await fs.readFile(pointerPath, 'utf8'))).toEqual(
                urgent ? {recordKey: rec.recordKey, urgent: true} : {recordKey: rec.recordKey}
            );

            // Below threshold stays awaiting; at/past 60s with no matching .status or .result flags sidecar-unresponsive.
            expect(await stagePrimaryWake(aged, {state, stateDir, now: () => t0 + SIDECAR_UNRESPONSIVE_MS - 1})).toEqual({
                status: 'pending',
                reason: 'awaiting the native recipient'
            });

            // A stale .status for another recordKey does not mask an unresponsive recipient.
            await fs.writeFile(pointerPath + '.status', JSON.stringify({
                recordKey     : '9'.repeat(64),
                subscriptionId: sub,
                reason        : 'native-recipient:awaiting-readiness'
            }), {mode: 0o600});
            expect(await stagePrimaryWake(aged, {state, stateDir, now: () => t0 + SIDECAR_UNRESPONSIVE_MS})).toEqual({
                status: 'pending',
                reason: SIDECAR_UNRESPONSIVE_REASON
            });

            // Matching .status immediately clears sidecar-unresponsive.
            await fs.writeFile(pointerPath + '.status', JSON.stringify({
                recordKey     : rec.recordKey,
                subscriptionId: sub,
                reason        : 'native-recipient:awaiting-readiness'
            }), {mode: 0o600});
            expect(await stagePrimaryWake(aged, {state, stateDir, now: () => t0 + SIDECAR_UNRESPONSIVE_MS + 10_000})).toEqual({
                status: 'pending',
                reason: 'native-recipient:awaiting-readiness'
            });

            // Matching .result settles as delivered.
            await fs.writeFile(pointerPath + '.result', JSON.stringify({
                recordKey     : rec.recordKey,
                subscriptionId: sub,
                recipient     : {
                    seat,
                    generation: '10:birth',
                    recordKey : rec.recordKey,
                    threadId  : '11111111-1111-4111-8111-111111111111',
                    nonce     : '22222222-2222-4222-8222-222222222222'
                }
            }), {mode: 0o600});
            expect((await stagePrimaryWake(aged, {state, stateDir, now: () => t0 + SIDECAR_UNRESPONSIVE_MS + 15_000})).status).toBe('delivered');
            await state.transition(rec.recordKey, 'pending', 'delivered');
        }
    });

    test('stagePrimaryWake reclaims dead-ownerPid Antigravity orphan locks on normalPointer without stamping ownerPid, while Codex stays dead-PID-only (#2479)', async () => {
        const localDir  = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-spool-orphan-'));
        const localSt   = new WakeReceiverState({stateDir: localDir});
        const alivePids = new Set([9001, 2000, process.pid]);
        const lockOpts  = {isAlive: pid => alivePids.has(pid), acquireTimeoutMs: 100, retryIntervalMs: 10};
        const orphan    = JSON.stringify({pid: 9001, ownerPid: 1000, token: 'orphan', startedAt: Date.now()});

        try {
            await localSt.init();
            const agySeat    = '@neo-agy',
                  agyPointer = primaryWakeSpoolPath(localDir, agySeat),
                  agyRecord  = await localSt.accept({
                      subscriptionId: 'WAKE_SUB:agy',
                      eventId       : 'evt-agy-orphan',
                      sourceEventIds: ['MESSAGE:agy-orphan'],
                      envelope      : {eventId: 'evt-agy-orphan', agentIdentity: agySeat, payload: {totalEvents: 1}},
                      route         : {agentIdentity: agySeat, adapterConfig: {primarySession: {family: 'antigravity'}}}
                  });
            await fs.mkdir(path.dirname(agyPointer), {recursive: true, mode: 0o700});
            await fs.writeFile(`${agyPointer}.lock`, orphan, 'utf8');

            const staged = await stagePrimaryWake(agyRecord.record, {state: localSt, stateDir: localDir, lockOptions: lockOpts});
            expect(staged).toEqual({status: 'pending', reason: 'awaiting the native recipient'});
            expect(await exists(`${agyPointer}.lock`)).toBe(false);

            const codexSeat    = '@neo-codex',
                  codexPointer = primaryWakeSpoolPath(localDir, codexSeat),
                  codexRecord  = await localSt.accept({
                      subscriptionId: 'WAKE_SUB:codex',
                      eventId       : 'evt-codex-orphan',
                      sourceEventIds: ['MESSAGE:codex-orphan'],
                      envelope      : {eventId: 'evt-codex-orphan', agentIdentity: codexSeat, payload: {totalEvents: 1}},
                      route         : {agentIdentity: codexSeat, adapterConfig: {primarySession: {family: 'codex-desktop'}}}
                  });
            await fs.writeFile(`${codexPointer}.lock`, orphan, 'utf8');
            await expect(stagePrimaryWake(codexRecord.record, {state: localSt, stateDir: localDir, lockOptions: lockOpts}))
                .rejects.toMatchObject({code: OUTBOX_LOCK_TIMEOUT_CODE});
        } finally {
            await fs.rm(localDir, {recursive: true, force: true});
        }
    });
});
