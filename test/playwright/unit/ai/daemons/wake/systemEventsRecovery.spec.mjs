import {test, expect} from '@playwright/test';
import fs             from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';

import {buildOsascriptArgs, dispatchLocalWake} from '../../../../../../ai/daemons/wake/localWakeAdapters.mjs';
import {createWakeReceiver}                    from '../../../../../../ai/daemons/wake/receiver.mjs';
import {WakeReceiverState, getWakeRecordKey}   from '../../../../../../ai/daemons/wake/receiverState.mjs';
import {
    SYSTEM_EVENTS_RECYCLE_WINDOW_MS,
    readSystemEventsHostState
} from '../../../../../../ai/daemons/wake/systemEventsRecovery.mjs';
import {
    HUMAN_INPUT_QUIET_MS,
    ROTATION_ACTIVATION_LOST,
    ROTATION_EXPIRED,
    ROTATION_MAX_SYSTEM_EVENTS_DEFERS,
    ROTATION_SUPERSEDED,
    SESSION_ROTATE_EVENT_TYPE,
    SYSTEM_EVENTS_RECYCLED,
    SYSTEM_EVENTS_UNAVAILABLE,
    SYSTEM_EVENTS_UNAVAILABLE_BEFORE_ACTIVATION,
    buildRotationEnvelope,
    isPreActivationSystemEventsFailure,
    isPreSessionFailure
} from '../../../../../../ai/daemons/wake/sessionRotation.mjs';

const PRE_ACTIVATION_600 = `1306:1518: execution error: ${SYSTEM_EVENTS_UNAVAILABLE_BEFORE_ACTIVATION}: Application isn’t running. (-600) (-2700)`;
const PROMPT             = '/context-recovery Fresh session for @neo-opus-grace';

const wakeRecord = (overrides = {}) => ({
    recordKey     : 'a'.repeat(64),
    subscriptionId: 'WAKE_SUB:antigravity-seat',
    acceptedAt    : new Date().toISOString(),
    envelope      : {
        schemaVersion : '1.0',
        eventType     : 'wake/digest',
        eventId       : 'wake:1',
        agentIdentity : '@neo-gemini-maryam',
        subscriptionId: 'WAKE_SUB:antigravity-seat',
        payload       : {totalEvents: 1, breakdown: {sent_to_me: {count: 1, latest: {subject: 'ping', priority: 'normal'}}}},
        emittedAt     : new Date().toISOString()
    },
    route: {
        agentIdentity        : '@neo-gemini-maryam',
        harnessTargetMetadata: {
            adapter    : 'tmux',
            tmuxSession: 'seat-maryam'
        },
        adapterConfig: {attemptTimeoutMs: 5_000}
    },
    ...overrides
});

const rotationEnvelope = (overrides = {}) => ({
    ...buildRotationEnvelope({
        subscription    : {id: 'WAKE_SUB:rotate', properties: {agentIdentity: '@neo-opus-grace'}},
        receiptMessageId: 'MESSAGE:r-se',
        oldSessionId    : 'old-session',
        prompt          : PROMPT,
        emittedAt       : new Date().toISOString(),
        holdUntil       : new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString()
    }),
    ...overrides
});

const rotationRecord = (overrides = {}) => ({
    recordKey     : 'b'.repeat(64),
    subscriptionId: 'WAKE_SUB:rotate',
    acceptedAt    : new Date().toISOString(),
    envelope      : rotationEnvelope(overrides.envelope),
    route         : {
        agentIdentity        : '@neo-opus-grace',
        harnessTargetMetadata: {
            adapter        : 'osascript',
            appName        : 'Claude',
            addressType    : 'userDataDir',
            instanceAddress: '/seats/grace/claude',
            ...overrides.meta
        },
        adapterConfig: {attemptTimeoutMs: 5_000, ...overrides.adapterConfig}
    },
    ...(overrides.acceptedAt ? {acceptedAt: overrides.acceptedAt} : {})
});

/**
 * @summary Builds a deterministic read-only probe responder for `pgrep`, `ps`, and `lsappinfo`.
 * Throws loudly if any caller attempts to invoke `osascript` through the probe seam.
 */
function hostProbeResponder({pids = [], states = {}, lsappinfoStdout = '', lsappinfoStatus = 0, calls = []} = {}) {
    return (command, args = []) => {
        calls.push({command, args});
        if (command === 'osascript') {
            throw new Error('Probe path must never invoke osascript / send an Apple Event');
        }
        if (command === 'pgrep') {
            if (pids.length === 0) return {status: 1, signal: null, stdout: '', stderr: ''};
            return {status: 0, signal: null, stdout: `${pids.join('\n')}\n`, stderr: ''};
        }
        if (command === 'ps') {
            const pidIndex = args.indexOf('-p');
            const pid      = pidIndex >= 0 ? Number(args[pidIndex + 1]) : null;
            const stat     = states[pid];
            if (!stat) return {status: 1, signal: null, stdout: '', stderr: ''};
            return {status: 0, signal: null, stdout: `${stat}   \n`, stderr: ''};
        }
        if (command === 'lsappinfo') {
            return {status: lsappinfoStatus, signal: null, stdout: lsappinfoStdout, stderr: ''};
        }
        return {status: 1, signal: null, stdout: '', stderr: `unexpected command: ${command}`};
    };
}

test.describe('ai/daemons/wake/systemEventsRecovery — #2036 stuck System Events recovery', () => {
    let stateDir;

    test.beforeEach(async () => {
        stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-se-recovery-'));
    });

    test.afterEach(async () => {
        await fs.rm(stateDir, {recursive: true, force: true});
    });

    test('AC-1: resolution block names the before-activation phase; post-activation errors keep today\'s reasons', async () => {
        const addressedScript = buildOsascriptArgs({appName: 'Claude', digest: 'ping', instancePid: 4242}).join('\n');
        const bundleScript    = buildOsascriptArgs({appName: 'Claude', digest: 'ping', instancePid: null}).join('\n');

        const marker = `${SYSTEM_EVENTS_UNAVAILABLE_BEFORE_ACTIVATION}: `;

        expect(addressedScript).toContain(marker);
        expect(addressedScript.indexOf(marker))
            .toBeLessThan(addressedScript.indexOf('set savedClipboard'));
        expect(addressedScript).toContain('if errMsg is "Exact target process missing" or errMsg is "Exact target process changed" then error errMsg number errNum');

        expect(bundleScript).toContain(marker);
        expect(bundleScript.indexOf(marker))
            .toBeLessThan(bundleScript.indexOf('set savedClipboard'));

        expect(isPreActivationSystemEventsFailure(PRE_ACTIVATION_600)).toBe(true);
        expect(isPreSessionFailure(PRE_ACTIVATION_600)).toBe(true);

        const logs         = [];
        const preActResult = await dispatchLocalWake(rotationRecord(), {
            platform             : 'darwin',
            stateDir,
            readHumanIdleMs      : () => HUMAN_INPUT_QUIET_MS + 1_000,
            readScreenLocked     : () => false,
            resolveGuiInstancePid: async () => 4242,
            log                  : {log() {}, warn: line => logs.push(line), error: line => logs.push(line)},
            spawnSyncFn          : hostProbeResponder({pids: [18289], states: {18289: 'S'}, lsappinfoStdout: '    pid = 18289 !cgsConnection\n'}),
            spawnAsync           : async () => { throw new Error(PRE_ACTIVATION_600); }
        });

        expect(preActResult).toEqual({outcome: 'deferred', outcomeReason: 'system-events-unavailable'});
        expect(preActResult.outcomeReason).not.toContain('execution error');
        expect(logs.join('\n')).toContain('before activation');

        // Failure after activation keeps today's exact stderr reason unchanged.
        const postActResult = await dispatchLocalWake(rotationRecord(), {
            platform             : 'darwin',
            stateDir,
            readHumanIdleMs      : () => HUMAN_INPUT_QUIET_MS + 1_000,
            readScreenLocked     : () => false,
            resolveGuiInstancePid: async () => 4242,
            log                  : {log() {}, warn() {}, error() {}},
            spawnAsync           : async () => { throw new Error('osascript failed after Return (-2700)'); }
        });

        expect(postActResult).toEqual({
            outcome      : 'failed',
            outcomeReason: 'osascript failed after Return (-2700)'
        });
    });

    test('AC-2: present-but-unregistered System Events recycles once with persisted receipt, then suppresses inside cap without sending Apple Events', async () => {
        const probeCalls = [];
        const killed     = [];
        const logs       = [];
        let   nowMs      = Date.now();
        let   spawnCount = 0;

        const baseDeps = () => ({
            platform             : 'darwin',
            stateDir,
            now                  : () => nowMs,
            readHumanIdleMs      : () => HUMAN_INPUT_QUIET_MS + 1_000,
            readScreenLocked     : () => false,
            resolveGuiInstancePid: async () => 4242,
            log                  : {log: l => logs.push(l), warn: l => logs.push(l), error: l => logs.push(l)},
            killPid              : (pid, signal) => { killed.push({pid, signal}); },
            spawnSyncFn          : hostProbeResponder({
                pids           : [74305],
                states         : {74305: 'T'},
                lsappinfoStdout: '',
                calls          : probeCalls
            }),
            spawnAsync           : async () => {
                spawnCount++;
                throw new Error(PRE_ACTIVATION_600);
            }
        });

        // Arm 1: first diagnosis recycles stuck pid once, persists action & receipt, returns deferred.
        const first = await dispatchLocalWake(rotationRecord({acceptedAt: new Date(nowMs).toISOString()}), baseDeps());

        expect(first).toEqual({outcome: 'deferred', outcomeReason: 'system-events-recycled'});
        expect(killed).toEqual([{pid: 74305, signal: 'SIGKILL'}]);
        expect(spawnCount).toBe(1);
        expect(probeCalls.some(c => c.command === 'osascript')).toBe(false);
        expect(probeCalls.map(c => c.command)).toEqual(['pgrep', 'ps', 'lsappinfo']);

        const persistedPath  = path.join(stateDir, 'system-events-recovery.json');
        const persistedFirst = JSON.parse(await fs.readFile(persistedPath, 'utf8'));

        expect(persistedFirst.action.killedPids).toEqual([74305]);
        expect(persistedFirst.action.signal).toBe('SIGKILL');
        expect(persistedFirst.receipt.status).toBe('pending-relaunch');

        // Arm 2: second diagnosis inside the cap window recycles nothing, updates receipt, and fails with system-events-unavailable.
        nowMs += 30_000;
        const second = await dispatchLocalWake(rotationRecord({acceptedAt: new Date(nowMs).toISOString()}), baseDeps());

        expect(second).toEqual({outcome: 'failed', outcomeReason: 'system-events-unavailable'});
        expect(killed).toHaveLength(1);
        expect(spawnCount).toBe(2);

        const persistedSecond = JSON.parse(await fs.readFile(persistedPath, 'utf8'));
        expect(persistedSecond.receipt.status).toBe('relaunch-unregistered');
        expect(persistedSecond.receipt.registeredPid).toBeNull();
    });

    test('AC-2 receipt reconciliation: successful retry after recycle records relaunch-registered with the new pid', async () => {
        const killed = [];
        let   nowMs  = Date.now();

        const first = await dispatchLocalWake(rotationRecord({acceptedAt: new Date(nowMs).toISOString()}), {
            platform             : 'darwin',
            stateDir,
            now                  : () => nowMs,
            readHumanIdleMs      : () => HUMAN_INPUT_QUIET_MS + 1_000,
            readScreenLocked     : () => false,
            resolveGuiInstancePid: async () => 4242,
            log                  : {log() {}, warn() {}, error() {}},
            killPid              : (pid, signal) => { killed.push({pid, signal}); },
            spawnSyncFn          : hostProbeResponder({pids: [74305], states: {74305: 'S'}, lsappinfoStdout: ''}),
            spawnAsync           : async () => { throw new Error(PRE_ACTIVATION_600); }
        });

        expect(first).toEqual({outcome: 'deferred', outcomeReason: 'system-events-recycled'});
        expect(killed).toEqual([{pid: 74305, signal: 'SIGKILL'}]);

        // Retry succeeds after macOS relaunched System Events on pid 99942.
        nowMs += 2_000;
        const retry = await dispatchLocalWake(rotationRecord({acceptedAt: new Date(nowMs).toISOString()}), {
            platform             : 'darwin',
            stateDir,
            now                  : () => nowMs,
            readHumanIdleMs      : () => HUMAN_INPUT_QUIET_MS + 1_000,
            readScreenLocked     : () => false,
            resolveGuiInstancePid: async () => 4242,
            log                  : {log() {}, warn() {}, error() {}},
            killPid              : (pid, signal) => { killed.push({pid, signal}); },
            spawnSyncFn          : hostProbeResponder({
                pids           : [99942],
                states         : {99942: 'S'},
                lsappinfoStdout: '    pid = 99942 !cgsConnection\n'
            }),
            spawnAsync           : async () => ''
        });

        expect(retry).toBe('delivered');
        expect(killed).toHaveLength(1);

        const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'system-events-recovery.json'), 'utf8'));
        expect(persisted.receipt.status).toBe('relaunch-registered');
        expect(persisted.receipt.registeredPid).toBe(99942);
    });

    test('AC-3 (non-vacuity): with System Events registered and running, a -600 recycles nothing', async () => {
        const killed = [];
        const result = await dispatchLocalWake(rotationRecord(), {
            platform             : 'darwin',
            stateDir,
            readHumanIdleMs      : () => HUMAN_INPUT_QUIET_MS + 1_000,
            readScreenLocked     : () => false,
            resolveGuiInstancePid: async () => 4242,
            log                  : {log() {}, warn() {}, error() {}},
            killPid              : (pid, signal) => { killed.push({pid, signal}); },
            spawnSyncFn          : hostProbeResponder({
                pids           : [18289],
                states         : {18289: 'S'},
                lsappinfoStdout: '    pid = 18289 !cgsConnection !signalled\n'
            }),
            spawnAsync           : async () => { throw new Error(PRE_ACTIVATION_600); }
        });

        expect(result).toEqual({outcome: 'deferred', outcomeReason: 'system-events-unavailable'});
        expect(killed).toEqual([]);
        await expect(fs.access(path.join(stateDir, 'system-events-recovery.json'))).rejects.toThrow();
    });

    test('AC-4: a session/rotate failing in the resolution block defers instead of failing, and still honours rotationDeadline and the holder fence', async () => {
        const killed = [];
        let   nowMs  = Date.now();
        let   holder = null;

        const deps = (overrides = {}) => ({
            platform             : 'darwin',
            stateDir,
            now                  : () => nowMs,
            readHumanIdleMs      : () => HUMAN_INPUT_QUIET_MS + 1_000,
            readProcessStartTime : () => null,
            readScreenLocked     : () => false,
            resolveGuiInstancePid: async () => 4242,
            rotationGuard        : () => holder,
            log                  : {log() {}, warn() {}, error() {}},
            killPid              : (pid, signal) => { killed.push({pid, signal}); },
            spawnSyncFn          : hostProbeResponder({pids: [74305], states: {74305: 'T'}, lsappinfoStdout: ''}),
            spawnAsync           : async () => { throw new Error(PRE_ACTIVATION_600); },
            ...overrides
        });

        // Stuck host: first attempt recycles and defers as system-events-recycled (never activation-lost).
        const rec        = rotationRecord({acceptedAt: new Date(nowMs).toISOString()});
        const firstStuck = await dispatchLocalWake(rec, deps());

        expect(firstStuck).toEqual({outcome: 'deferred', outcomeReason: 'system-events-recycled'});
        expect(firstStuck.outcomeReason).not.toBe(ROTATION_ACTIVATION_LOST);
        expect(killed).toEqual([{pid: 74305, signal: 'SIGKILL'}]);

        // On retry, holder fence still vetoes before Cmd+N.
        holder = ROTATION_SUPERSEDED;
        expect(await dispatchLocalWake(rec, deps({spawnAsync: async () => ''}))).toEqual({
            outcome      : 'failed',
            outcomeReason: ROTATION_SUPERSEDED
        });

        // On retry, expired rotationDeadline still vetoes before Cmd+N.
        holder = null;
        nowMs  = Date.parse(rec.envelope.payload.holdUntil) + 1_000;
        expect(await dispatchLocalWake(rec, deps({spawnAsync: async () => ''}))).toEqual({
            outcome      : 'failed',
            outcomeReason: ROTATION_EXPIRED
        });

        // Non-stuck transient resolution failure on a fresh rotation still defers on first attempt (not failed, not activation-lost).
        const freshDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-se-rot-fresh-'));
        try {
            const freshNow = Date.now();
            const freshRec = rotationRecord({acceptedAt: new Date(freshNow).toISOString()});
            const nonStuck = await dispatchLocalWake(freshRec, deps({
                stateDir   : freshDir,
                now        : () => freshNow,
                spawnSyncFn: hostProbeResponder({
                    pids           : [18289],
                    states         : {18289: 'S'},
                    lsappinfoStdout: '    pid = 18289 !cgsConnection\n'
                })
            }));

            expect(nonStuck).toEqual({outcome: 'deferred', outcomeReason: 'system-events-unavailable'});
            expect(nonStuck.outcomeReason).not.toBe(ROTATION_ACTIVATION_LOST);
        } finally {
            await fs.rm(freshDir, {recursive: true, force: true});
        }
    });

    test('AC-4 receiver integration: receiver passes stateDir, retries deferred rotation without counting activation-lost, and heals on relaunch', async () => {
        const state = new WakeReceiverState({stateDir});
        await state.init();

        const killed   = [];
        let   attempts = 0;
        let   healed   = false;
        const manifest = {
            schemaVersion: 1,
            routes       : {
                'WAKE_SUB:rotate': {
                    signingKey           : 'd'.repeat(64),
                    agentIdentity        : '@neo-opus-grace',
                    admits               : SESSION_ROTATE_EVENT_TYPE,
                    harnessTargetMetadata: {
                        adapter        : 'osascript',
                        appName        : 'Claude',
                        addressType    : 'userDataDir',
                        instanceAddress: '/seats/grace/claude'
                    },
                    adapterConfig: {attemptTimeoutMs: 5_000}
                }
            }
        };

        const receiver = createWakeReceiver({
            manifest,
            state,
            rotationRetryMs : 20,
            readScreenLocked: () => false,
            logger          : {log() {}, warn() {}, error() {}},
            dispatch        : (record, deps) => {
                expect(deps.stateDir).toBe(stateDir);
                return dispatchLocalWake(record, {
                    ...deps,
                    platform             : 'darwin',
                    readHumanIdleMs      : () => HUMAN_INPUT_QUIET_MS + 1_000,
                    readScreenLocked     : () => false,
                    resolveGuiInstancePid: async () => 4242,
                    killPid              : (pid, signal) => { killed.push({pid, signal}); healed = true; },
                    spawnSyncFn          : hostProbeResponder(healed
                        ? {pids: [99942], states: {99942: 'S'}, lsappinfoStdout: '    pid = 99942 !cgsConnection\n'}
                        : {pids: [74305], states: {74305: 'T'}, lsappinfoStdout: ''}),
                    spawnAsync           : async () => {
                        attempts++;
                        if (!healed) throw new Error(PRE_ACTIVATION_600);
                        return '';
                    }
                });
            }
        });

        const env       = rotationEnvelope();
        const recordKey = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: env.eventId});
        await state.accept({
            subscriptionId: 'WAKE_SUB:rotate',
            eventId       : env.eventId,
            envelope      : env,
            route         : manifest.routes['WAKE_SUB:rotate']
        });

        await receiver.drain();
        await expect.poll(async () => (await state.read(recordKey)).state, {timeout: 2_000}).toBe('delivered');

        const finalRecord = await state.read(recordKey);
        expect(attempts).toBe(2);
        expect(killed).toEqual([{pid: 74305, signal: 'SIGKILL'}]);
        expect(finalRecord.frontLostCount).toBe(0);
        expect(finalRecord.deferReason).toBe('system-events-recycled');

        const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'system-events-recovery.json'), 'utf8'));
        expect(persisted.receipt.status).toBe('relaunch-registered');
        expect(persisted.receipt.registeredPid).toBe(99942);
    });

    test('host probe safety & cap window: unreadable lsappinfo on running S fails safe, multi-PID targets only stuck pid, and window expiry permits next recycle', async () => {
        const unreadable = readSystemEventsHostState({
            platform   : 'darwin',
            spawnSyncFn: hostProbeResponder({pids: [18289], states: {18289: 'S'}, lsappinfoStatus: 1, lsappinfoStdout: ''})
        });
        expect(unreadable.status).toBe('unreadable');
        expect(unreadable.stuckPids).toEqual([]);

        const stoppedWithUnreadableLs = readSystemEventsHostState({
            platform   : 'darwin',
            spawnSyncFn: hostProbeResponder({pids: [74305], states: {74305: 'Ts'}, lsappinfoStatus: 1, lsappinfoStdout: ''})
        });
        expect(stoppedWithUnreadableLs.status).toBe('stuck');
        expect(stoppedWithUnreadableLs.stuckPids).toEqual([74305]);

        const mixed = readSystemEventsHostState({
            platform   : 'darwin',
            spawnSyncFn: hostProbeResponder({
                pids           : [18289, 74305],
                states         : {18289: 'S', 74305: 'T'},
                lsappinfoStdout: '    pid = 18289 !cgsConnection\n'
            })
        });
        expect(mixed.status).toBe('stuck');
        expect(mixed.stuckPids).toEqual([74305]);

        const killed = [];
        let   nowMs  = Date.now();
        const run    = () => dispatchLocalWake(rotationRecord({
            acceptedAt: new Date(nowMs).toISOString(),
            envelope  : {payload: {...rotationEnvelope().payload, holdUntil: new Date(nowMs + 3 * 60 * 60 * 1000).toISOString()}}
        }), {
            platform             : 'darwin',
            stateDir,
            now                  : () => nowMs,
            readHumanIdleMs      : () => HUMAN_INPUT_QUIET_MS + 1_000,
            readScreenLocked     : () => false,
            resolveGuiInstancePid: async () => 4242,
            log                  : {log() {}, warn() {}, error() {}},
            killPid              : (pid, signal) => { killed.push({pid, signal}); },
            spawnSyncFn          : hostProbeResponder({pids: [74305], states: {74305: 'T'}, lsappinfoStdout: ''}),
            spawnAsync           : async () => { throw new Error(PRE_ACTIVATION_600); }
        });

        expect(await run()).toEqual({outcome: 'deferred', outcomeReason: 'system-events-recycled'});
        nowMs += SYSTEM_EVENTS_RECYCLE_WINDOW_MS + 1_000;
        expect(await run()).toEqual({outcome: 'deferred', outcomeReason: 'system-events-recycled'});
        expect(killed).toHaveLength(2);
    });

    test('a wake deferred after a recycle is asked again by itself, with its envelope unchanged, and fails after 20 deferrals', async () => {
        const state = new WakeReceiverState({stateDir});
        await state.init();

        const {envelope, route, subscriptionId} = wakeRecord(),
              asked                             = [],
              receiver                          = createWakeReceiver({
                  manifest       : {schemaVersion: 1, routes: {[subscriptionId]: {...route, signingKey: 'f'.repeat(64)}}},
                  state,
                  rotationRetryMs: 1,
                  logger         : {log() {}, warn() {}, error() {}},
                  dispatch       : async record => {
                      asked.push(record);
                      return {outcome: 'deferred', outcomeReason: SYSTEM_EVENTS_RECYCLED}
                  }
              });

        await state.accept({subscriptionId, eventId: envelope.eventId, envelope});
        await receiver.drain();

        const read = () => state.read(getWakeRecordKey({subscriptionId, eventId: envelope.eventId}));
        await expect.poll(async () => (await read()).state, {timeout: 5_000, intervals: [10]}).toBe('failed');

        expect(await read()).toMatchObject({
            deferCount   : 21,
            deferReason  : SYSTEM_EVENTS_RECYCLED,
            outcomeReason: `defer-bound-exhausted:${SYSTEM_EVENTS_RECYCLED}`
        });
        expect(asked).toHaveLength(21);
        for (const record of asked) expect(record.envelope).toEqual(envelope);
    });

    test('receiver bounds repeated non-stuck system-events-unavailable rotation defers instead of spinning until holdUntil', async () => {
        const state = new WakeReceiverState({stateDir});
        await state.init();

        let   attempts = 0;
        const manifest = {
            schemaVersion: 1,
            routes       : {
                'WAKE_SUB:rotate': {
                    signingKey           : 'e'.repeat(64),
                    agentIdentity        : '@neo-opus-grace',
                    admits               : SESSION_ROTATE_EVENT_TYPE,
                    harnessTargetMetadata: {
                        adapter        : 'osascript',
                        appName        : 'Claude',
                        addressType    : 'userDataDir',
                        instanceAddress: '/seats/grace/claude'
                    },
                    adapterConfig: {attemptTimeoutMs: 5_000}
                }
            }
        };

        const receiver = createWakeReceiver({
            manifest,
            state,
            rotationRetryMs : 20,
            readScreenLocked: () => false,
            logger          : {log() {}, warn() {}, error() {}},
            dispatch        : (record, deps) => dispatchLocalWake(record, {
                ...deps,
                platform             : 'darwin',
                readHumanIdleMs      : () => HUMAN_INPUT_QUIET_MS + 1_000,
                readScreenLocked     : () => false,
                resolveGuiInstancePid: async () => 4242,
                spawnSyncFn          : hostProbeResponder({
                    pids           : [18289],
                    states         : {18289: 'S'},
                    lsappinfoStdout: '    pid = 18289 !cgsConnection\n'
                }),
                spawnAsync           : async () => {
                    attempts++;
                    throw new Error(PRE_ACTIVATION_600);
                }
            })
        });

        const env       = rotationEnvelope();
        const recordKey = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: env.eventId});
        await state.accept({
            subscriptionId: 'WAKE_SUB:rotate',
            eventId       : env.eventId,
            envelope      : env,
            route         : manifest.routes['WAKE_SUB:rotate']
        });

        await receiver.drain();
        await expect.poll(async () => (await state.read(recordKey)).state, {timeout: 2_000}).toBe('failed');

        const finalRecord = await state.read(recordKey);
        expect(attempts).toBe(ROTATION_MAX_SYSTEM_EVENTS_DEFERS);
        expect(finalRecord.outcomeReason).toBe(SYSTEM_EVENTS_UNAVAILABLE);
        expect(finalRecord.frontLostCount).toBe(0);
    });
});
