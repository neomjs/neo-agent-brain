import {test, expect} from '@playwright/test';
import {randomUUID}   from 'node:crypto';
import fs             from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';
import {
    dispatchFleetPrimarySessionWake,
    drainFleetPrimaryWakeRecord,
    enrollNativeWake
} from '../../../../../../ai/daemons/wake/fleetPrimarySessionWake.mjs';
import {readPrimarySessionWake}                       from '../../../../../../ai/daemons/wake/primarySessionWake.mjs';
import {stagePrimaryWake, urgentPrimaryWakeSpoolPath} from '../../../../../../ai/daemons/wake/primaryWakeSpool.mjs';
import {RECORD_RETENTION_MS, WakeReceiverState}       from '../../../../../../ai/daemons/wake/receiverState.mjs';
import {codexWakePullPath}                            from '../../../../../../ai/services/fleet/codexHookLauncher.mjs';
import {SOURCE_EVENTS_HANDLED_REASON}                 from '../../../../../../ai/services/memory-core/wakeCoalescePolicy.mjs';

const agentId = 'fixture', seat = '@fixture', family = 'codex-desktop', subscriptionId = 'WAKE_SUB:fixture';
let root, stateDir, state, manifestPath, route, statePath, pull, urgentPath, threadId, turnId;
const save    = (file, value) => fs.writeFile(file, JSON.stringify(value), {mode: 0o600});
const binding = () => readPrimarySessionWake({statePath});
const handled = record => state.transition(record.recordKey, 'pending', 'skipped', {outcomeReason: SOURCE_EVENTS_HANDLED_REASON});

test.beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'wake-settlement-'));
    stateDir = path.join(root, 'receiver');
    state = new WakeReceiverState({stateDir});
    await state.init();
    threadId = randomUUID();
    turnId = randomUUID();
    statePath = path.join(stateDir, 'primary-sessions', agentId + '.json');
    pull = codexWakePullPath(stateDir, agentId);
    urgentPath = urgentPrimaryWakeSpoolPath(stateDir, seat);
    manifestPath = path.join(root, 'routes.json');
    route = {
        agentIdentity: seat, admits: 'wake/digest', harnessTargetMetadata: {adapter: 'primary-session'},
        adapterConfig: {primarySession: {agentId, family, instanceHome: root, appBundle: path.join(root, 'Codex.app'), hookLauncherPath: '/fixture'}}
    };
    await save(manifestPath, {schemaVersion: 1, routes: {[subscriptionId]: route}});
    await enrollNativeWake({manifestPath, stateDir, agentId, family})
});
test.afterEach(async () => fs.rm(root, {force: true, recursive: true}));

/** @summary Stage a real receiver digest and retain its key for the settlement order under test. */
async function accept(urgent = true) {
    const eventId  = randomUUID(), sourceEventIds = ['MESSAGE:' + eventId], priority = urgent ? 'high' : 'normal';
    const {record} = await state.accept({
        subscriptionId, eventId, sourceEventIds, route, metadata: {urgent},
        envelope: {eventType: 'wake/digest', agentIdentity: seat, subscriptionId, payload: {
            totalEvents: 1, urgent, sourceEventIds, breakdown: {sent_to_me: {count: 1, highestPriority: priority, latest: {priority}}}
        }}
    });
    await stagePrimaryWake(record, {state, stateDir});
    return record
}

/** @summary Interleave settlement after the drain reads the pointer but before it acquires the recipient lock. */
function drain(beforeDispatch, busy = true) {
    return drainFleetPrimaryWakeRecord({
        state, stateDir, manifestPath, subscriptionId, route,
        dispatch: async (record, options) => {
            await beforeDispatch?.(record);
            return dispatchFleetPrimarySessionWake(record, {
                ...options,
                inspectResident : async () => ({generation: '7:birth', workspaceRoot: root}),
                verifyCodexRoute: async () => true,
                codexTransport  : {
                    listCodexWakeTargets    : async () => [{root: true, threadId, startedAt: 1000, receiptOffset: 0}],
                    readCodexWakeActivity   : async () => busy ? {state: 'busy', turnId} : {state: 'idle'},
                    verifyCodexWakeAdmission: async () => ({verified: true, configHash: 'a'.repeat(64), moduleHash: 'b'.repeat(64)}),
                    sendCodexSessionWake    : async () => ({state: 'enqueued'}),
                    readCodexWakeReceipt    : async () => ({state: 'unknown'})
                }
            })
        }
    })
}

test('a handled record cannot acquire an urgent grant after the drain selected it', async () => {
    const first = await accept();
    await drain(handled);
    expect((await state.read(first.recordKey)).state).toBe('skipped');
    expect((await binding()).urgentInflight).toBeNull();
    await expect(fs.stat(pull)).rejects.toHaveProperty('code', 'ENOENT');
    const next = await accept();
    await drain();
    expect((await binding()).urgentInflight).toMatchObject({recordKey: next.recordKey, deliveryMode: 'active-turn'})
});

test('a replaced pointer cannot send the stale selection into an active turn', async () => {
    await accept();
    const other = await accept();
    await drain(() => save(urgentPath, {recordKey: other.recordKey, urgent: true}));
    expect((await binding()).urgentInflight).toBeNull();
    await expect(fs.stat(pull)).rejects.toHaveProperty('code', 'ENOENT');
    expect(JSON.parse(await fs.readFile(urgentPath, 'utf8')).recordKey).toBe(other.recordKey)
});

for (const archived of [false, true]) {
    test(`reconcile an unclaimed handled pull and let the next wake through (archived=${archived})`, async () => {
        const first = await accept();
        await drain();
        const previous = await binding(), stuck = previous.urgentInflight;
        expect(stuck).toMatchObject({status: 'unknown', deliveryMode: 'active-turn', recordKey: first.recordKey});
        expect(JSON.parse(await fs.readFile(pull, 'utf8')).nonce).toBe(stuck.nonce);
        await handled(first);
        if (archived) await state.pruneRecords({now: Date.now() + RECORD_RETENTION_MS + 1000});
        await drain();
        await drain();
        expect(await binding()).toEqual({...previous, urgentInflight: null});
        await expect(fs.stat(pull)).rejects.toHaveProperty('code', 'ENOENT');
        expect((await state.readIncludingRetired(first.recordKey)).state).toBe('skipped');
        const next = await accept(archived);
        await drain(null, archived);
        expect((await binding())[archived ? 'urgentInflight' : 'inflight']).toMatchObject({recordKey: next.recordKey})
    })
}

test('a different skip reason does not revoke a grant', async () => {
    const first = await accept();
    await drain();
    const previous = await binding();
    await state.transition(first.recordKey, 'pending', 'skipped', {outcomeReason: 'unrelated'});
    await drain();
    expect(await binding()).toEqual(previous);
    expect(JSON.parse(await fs.readFile(pull, 'utf8')).nonce).toBe(previous.urgentInflight.nonce)
});

test('recovery across a restart preserves another hint, the normal attempt and an older claim', async () => {
    const first = await accept();
    await drain();
    const previous = await binding(), other = {status: 'unknown', nonce: randomUUID(), recordKey: 'b'.repeat(64)};
    const hint     = {nonce: randomUUID(), turnId: randomUUID(), threadId};
    previous.binding.generation = '6:prior';
    previous.inflight = other;
    await save(statePath, previous);
    await save(pull, hint);
    await save(statePath + '.urgent.claim.json', {...other, admitted: true});
    await handled(first);
    await drain();
    expect(await binding()).toEqual({...previous, urgentInflight: null});
    expect(JSON.parse(await fs.readFile(pull, 'utf8'))).toEqual(hint);
    expect(JSON.parse(await fs.readFile(statePath + '.urgent.claim.json', 'utf8')).nonce).toBe(other.nonce)
});

test('an admitted claim, malformed claim or batched attempt keeps its ownership', async () => {
    const first = await accept();
    await drain();
    const original = await binding(), attempt = original.urgentInflight;
    await handled(first);
    for (const claim of [{...original.binding, nonce: attempt.nonce, recordKey: first.recordKey, admitted: true}, {}]) {
        await save(statePath + '.urgent.claim.json', claim);
        await drain();
        expect(await binding()).toEqual(original)
    }
    await fs.unlink(statePath + '.urgent.claim.json');
    for (const change of [{members: [{recordKey: first.recordKey}, {recordKey: 'a'.repeat(64)}]}, {status: 'delivered'}, {deliveryMode: 'idle'}]) {
        const protectedState = {...original, urgentInflight: {...attempt, ...change}};
        await save(statePath, protectedState);
        await drain();
        expect(await binding()).toEqual(protectedState)
    }
});
