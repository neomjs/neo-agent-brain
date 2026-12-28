import {test, expect} from '@playwright/test';
import crypto         from 'node:crypto';
import fs             from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';

import {
    HUMAN_INPUT_ACTIVE,
    HUMAN_INPUT_QUIET_MS,
    HUMAN_INPUT_UNKNOWN,
    ROTATION_ACTIVATION_LOST,
    ROTATION_APP_CLOSED,
    ROTATION_APP_SETTLE_MS,
    ROTATION_ATTEMPT_TIMED_OUT,
    ROTATION_AWAITING_SESSION_START,
    ROTATION_CONFIRM_WAIT_MS,
    ROTATION_EXPIRED,
    ROTATION_FRONT_LOST,
    ROTATION_MAX_ACTIVATION_LOSSES,
    ROTATION_MAX_AGE_MS,
    ROTATION_MAX_TIMEOUT_RETRIES,
    ROTATION_SCREEN_LOCKED,
    ROTATION_SESSION_CONFIRMED_DELIVERED,
    ROTATION_SESSION_NOT_STARTED,
    ROTATION_SUPERSEDED,
    ROTATION_TIMEOUT_CONFIRMED_DELIVERED,
    SESSION_ROTATE_EVENT_TYPE,
    admittedEventType,
    buildRotationEnvelope,
    decideRotation,
    evaluateCleanRotationExit,
    evaluateGuiRotationDispatch,
    evaluateHumanInput,
    evaluateRotationAttemptTimeout,
    evaluateRotationGuard,
    extractHolderSessionId,
    hasReceiptIdentity,
    isNewSeatSession,
    isPreSessionFailure,
    isRotationExpired,
    isSessionRotation,
    readReceiverAnswer,
    rotationDeadline,
    rotationEventId,
    rotationPrompt,
    routeAdmits
} from '../../../../../../ai/daemons/wake/sessionRotation.mjs';
import {
    buildOsascriptArgs,
    dispatchLocalWake,
    findRotationApp,
    readHumanIdleMs,
    readScreenLocked
} from '../../../../../../ai/daemons/wake/localWakeAdapters.mjs';
import {resolveGuiInstancePid}                        from '../../../../../../ai/daemons/wake/instanceResolver.mjs';
import {createWakeReceiver, loadWakeReceiverManifest} from '../../../../../../ai/daemons/wake/receiver.mjs';
import {WakeReceiverState, getWakeRecordKey}          from '../../../../../../ai/daemons/wake/receiverState.mjs';

/**
 * A seat that writes its sunset handover continues in a fresh session: the plane emits one signed
 * `session/rotate` event, and the host wake receiver opens the session in that seat's own window and
 * submits the first prompt. These arms pin the receiver half:
 * - a rotation route admits only rotations, and a wake route only wakes;
 * - the step needs the seat's own instance and the app's fresh-session shortcut, and waits for a closed app;
 * - it never types while a person is using the computer;
 * - a wake's keystrokes are unchanged.
 */

const PROMPT = 'Hi @neo-opus-ada, /context-recovery first please. Handover: MESSAGE:r1.';

const rotationEnvelope = (overrides = {}) => ({
    schemaVersion : '1.0',
    eventType     : SESSION_ROTATE_EVENT_TYPE,
    eventId       : 'session-rotate:MESSAGE:r1',
    subscriptionId: 'WAKE_SUB:rotate',
    agentIdentity : '@neo-opus-ada',
    payload       : {receiptMessageId: 'MESSAGE:r1', oldSessionId: 'session-old', reason: 'sunset_restart', prompt: PROMPT},
    emittedAt     : '2026-11-13T17:00:00.000Z',
    ...overrides
});

const rotationRecord = ({meta = {}, envelope = {}, acceptedAt = new Date().toISOString(), adapterConfig = {attemptTimeoutMs: 10_000}} = {}) => ({
    subscriptionId: 'WAKE_SUB:rotate',
    acceptedAt,
    envelope      : rotationEnvelope(envelope),
    route         : {
        agentIdentity        : '@neo-opus-ada',
        admits               : SESSION_ROTATE_EVENT_TYPE,
        harnessTargetMetadata: {
            adapter        : 'osascript',
            appName        : 'Claude',
            addressType    : 'userDataDir',
            instanceAddress: '/seats/neo-opus-ada/claude-desktop',
            ...meta
        },
        adapterConfig
    }
});

const quietEffects = overrides => ({
    platform             : 'darwin',
    log                  : {log() {}, warn() {}, error() {}},
    homedir              : os.homedir,
    fs,
    fetch                : globalThis.fetch,
    getDefaultTarget     : async () => ({status: 'ok', pid: 4242}),
    resolveGuiInstancePid: async () => 4242,
    readHumanIdleMs      : () => HUMAN_INPUT_QUIET_MS,
    readProcessStartTime : () => null,
    readScreenLocked     : () => false,
    spawnAsync           : async () => '',
    ...overrides
});

// The seat's app as the host shows it, through the real resolver: `pid` is null while it is closed.
const seatApp = app => ({
    resolveGuiInstancePid: options => resolveGuiInstancePid({...options, getInstancePidFn: async () => app.pid}),
    readProcessStartTime : () => {
        const [day, date, month, year, time] = new Date(app.startedAt).toUTCString().replace(',', '').split(' ');

        return `${day} ${month} ${date} ${time} ${year}`
    }
});

const typedPaste = calls => calls.filter(call => call.args.some(arg => String(arg).includes('keystroke "v"')));

test.describe('ai/daemons/wake/sessionRotation — the contract', () => {
    test('only a SESSION_ROTATE route admits session/rotate; every other route admits the wake digest', () => {
        expect(admittedEventType({trigger: 'SESSION_ROTATE'})).toBe(SESSION_ROTATE_EVENT_TYPE);
        expect(admittedEventType({trigger: 'SENT_TO_ME'})).toBeNull();
        expect(admittedEventType()).toBeNull();
        expect(routeAdmits({})).toBe('wake/digest');
        expect(routeAdmits({admits: SESSION_ROTATE_EVENT_TYPE})).toBe(SESSION_ROTATE_EVENT_TYPE);
        expect(isSessionRotation(rotationEnvelope())).toBe(true);
        expect(isSessionRotation({eventType: 'wake/digest'})).toBe(false)
    });

    test('a rotation without a non-blank prompt has nothing to type', () => {
        expect(rotationPrompt(rotationEnvelope())).toBe(PROMPT);
        expect(rotationPrompt(rotationEnvelope({payload: {prompt: '   '}}))).toBeNull();
        expect(rotationPrompt(rotationEnvelope({payload: {}}))).toBeNull()
    });

    test('a rotation types at a 15 s pause, longer than its own typing, and an unreadable clock defers', () => {
        expect(evaluateHumanInput(15_000)).toEqual({action: 'type'});
        expect(evaluateHumanInput(14_999)).toEqual({action: 'defer', reason: HUMAN_INPUT_ACTIVE});
        expect(evaluateHumanInput(null)).toEqual({action: 'defer', reason: HUMAN_INPUT_UNKNOWN})
    });

    test('a rotation is on time for a minute after its accept, and an unreadable accept time is late', () => {
        const acceptedAt = '2026-11-14T21:54:52.831Z',
              accepted   = Date.parse(acceptedAt);

        expect(isRotationExpired({acceptedAt}, accepted + ROTATION_MAX_AGE_MS - 1)).toBe(false);
        expect(isRotationExpired({acceptedAt}, accepted + ROTATION_MAX_AGE_MS)).toBe(true);
        // The 21:54Z receipt was typed 9 min after its accept, into a seat restarted by hand.
        expect(isRotationExpired({acceptedAt}, Date.parse('2026-11-14T22:03:55.277Z'))).toBe(true);
        expect(isRotationExpired({}, accepted)).toBe(true)
    });

    test('#1770: under the plane\'s hold, the hold alone ends the wait', () => {
        // Ada's 22:28Z rotation: accepted 22:28:59.604Z, failed `session-rotate-expired` at 22:30:00.065Z after ten
        // `human-input-active` defers. The hold is the one its handover would carry: sent 22:28:36.733Z, plus 3 h.
        const acceptedAt = '2026-11-15T22:28:59.604Z',
              holdUntil  = '2026-11-16T01:28:36.733Z',
              envelope   = rotationEnvelope({payload: {holdUntil}});

        expect(isRotationExpired({acceptedAt, envelope}, Date.parse('2026-11-15T22:30:00.065Z'))).toBe(false);
        expect(isRotationExpired({acceptedAt, envelope}, Date.parse(holdUntil) - 1)).toBe(false);
        expect(isRotationExpired({acceptedAt, envelope}, Date.parse(holdUntil))).toBe(true);
        // A hold that ends inside the minute wins too.
        expect(rotationDeadline({acceptedAt, envelope: rotationEnvelope({payload: {holdUntil: '2026-11-15T22:29:10.000Z'}})}))
            .toBe(Date.parse('2026-11-15T22:29:10.000Z'));
        // A record that cannot be aged is late, hold or not.
        expect(isRotationExpired({envelope}, Date.parse(acceptedAt))).toBe(true)
    });

    test('#1770 AC-4 (Emmy\'s Round 1): without a valid signed hold, the bound stays the wall-clock minute', () => {
        const acceptedAt = '2026-11-15T00:00:00.000Z',
              accepted   = Date.parse(acceptedAt);

        // An older plane sends no hold; a malformed one is no hold either.
        for (const envelope of [undefined, rotationEnvelope(), rotationEnvelope({payload: {holdUntil: 'not-a-date'}})]) {
            const label = JSON.stringify(envelope?.payload ?? null);

            expect(isRotationExpired({acceptedAt, envelope}, accepted + ROTATION_MAX_AGE_MS - 1), label).toBe(false);
            expect(isRotationExpired({acceptedAt, envelope}, accepted + ROTATION_MAX_AGE_MS), label).toBe(true);
            expect(rotationDeadline({acceptedAt, envelope}), label).toBe(accepted + ROTATION_MAX_AGE_MS)
        }
    });

    test('#1770: the lock flag is read from the IORegistry root without a grant', () => {
        const users = locked => '+-o Root  <class IORegistryEntry>\n    "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,' +
                  `${locked ? '"CGSSessionScreenIsLocked"=Yes,' : ''}"kCGSSessionUserIDKey"=501})\n`,
              calls = [],
              ioreg = result => (command, args) => { calls.push([command, ...args]); return {status: 0, signal: null, ...result} };

        expect(readScreenLocked({platform: 'darwin', spawnSyncFn: ioreg({stdout: users(true)})})).toBe(true);
        expect(calls[0]).toEqual(['ioreg', '-n', 'Root', '-d', '1']);
        expect(readScreenLocked({platform: 'darwin', spawnSyncFn: ioreg({stdout: users(false)})})).toBe(false);
        // Without the console sessions, the flag's absence proves nothing.
        expect(readScreenLocked({platform: 'darwin', spawnSyncFn: ioreg({stdout: '+-o Root\n'})})).toBeNull();
        expect(readScreenLocked({platform: 'darwin', spawnSyncFn: ioreg({status: 1, stdout: users(true)})})).toBeNull();
        expect(readScreenLocked({platform: 'linux', spawnSyncFn: ioreg({stdout: users(true)})})).toBeNull()
    });

    test('#1770: the envelope carries the plane\'s hold only when the plane sends one', () => {
        const base = {
            subscription    : {id: 'WAKE_SUB:rotate', properties: {agentIdentity: '@neo-opus-ada'}},
            receiptMessageId: 'MESSAGE:r1',
            oldSessionId    : 'session-old',
            prompt          : PROMPT,
            emittedAt       : '2026-11-15T19:43:21.851Z'
        };

        expect(buildRotationEnvelope({...base, holdUntil: '2026-11-15T22:43:00.000Z'}).payload.holdUntil).toBe('2026-11-15T22:43:00.000Z');
        expect(buildRotationEnvelope(base).payload).not.toHaveProperty('holdUntil')
    });

    test('a front lost at any check before the prompt\'s Return started no session; the checks after it and every refusal stay final', () => {
        // The phases come from the script itself, so a check added later is classified here too.
        const lines = buildOsascriptArgs({
            appName             : 'Claude', digest: 'boot', instancePid: 4242, tabShortcut: '3', focusSeedSequence: 'r-undo',
            freshSessionShortcut: 'n', freshSessionCutoffSec: 1763247600, freshSessionModel: 'claude-opus-5-5'
        }).map(String);

        const submit = lines.lastIndexOf('      key code 36'),
              checks = lines.flatMap((line, index) => {
                  const phase = line.match(/my assertTargetFrontmost\(.*"([^"]+)"\)$/)?.[1];
                  return phase ? [{phase, early: index < submit}] : []
              });

        expect([...new Set(checks.filter(check => check.early).map(check => check.phase))]).toEqual([
            'after activation', 'before fresh session', 'after fresh session', 'before prompt clear',
            'before wake clipboard set', 'before wake paste', 'before model command', 'after model command'
        ]);

        for (const {phase, early} of checks) {
            expect(isPreSessionFailure(`5129:5135: execution error: Target app lost frontmost status ${phase} (-2700)`), phase).toBe(early)
        }

        expect(isPreSessionFailure('execution error: Seat holder changed before the fresh session (-2700)')).toBe(false);
        expect(isPreSessionFailure('execution error: Rotation deadline passed before the fresh session (-2700)')).toBe(false);
        expect(isPreSessionFailure('execution error: Exact target process changed before prompt clear (-2700)')).toBe(false);
        expect(isPreSessionFailure(undefined)).toBe(false)
    });

    test('the idle clock is read from IOHIDSystem without a grant', () => {
        const idle  = '  | "HIDIdleTime" = 61000000000\n',
              ioreg = result => () => ({status: 0, signal: null, ...result});

        expect(readHumanIdleMs({platform: 'darwin', spawnSyncFn: ioreg({stdout: idle})})).toBe(61_000);
        expect(readHumanIdleMs({platform: 'darwin', spawnSyncFn: ioreg({stdout: 'no idle key here'})})).toBeNull();
        expect(readHumanIdleMs({platform: 'linux', spawnSyncFn: ioreg({stdout: idle})})).toBeNull()
    });

    test('a failed, killed or timed-out read is no observation, even with numeric output', () => {
        const idle = '  | "HIDIdleTime" = 61000000000\n';

        for (const failed of [
            {status: 1, signal: null, stdout: idle},
            {status: null, signal: 'SIGTERM', stdout: idle},
            {status: null, signal: null, error: new Error('spawnSync ioreg ETIMEDOUT'), stdout: idle}
        ]) {
            expect(readHumanIdleMs({platform: 'darwin', spawnSyncFn: () => failed}), JSON.stringify(failed)).toBeNull()
        }
    });

    test('a rotation\'s event id is its receipt\'s, so one receipt is one record', () => {
        const envelope = rotationEnvelope();

        expect(envelope.eventId).toBe(rotationEventId('MESSAGE:r1'));
        expect(hasReceiptIdentity(envelope)).toBe(true);
        expect(hasReceiptIdentity(rotationEnvelope({eventId: 'session-rotate:other'}))).toBe(false);
        expect(hasReceiptIdentity(rotationEnvelope({payload: {prompt: PROMPT}}))).toBe(false)
    });

    test('#2621: evaluateRotationAttemptTimeout, evaluateRotationGuard, and evaluateGuiRotationDispatch enforce session-id identity and late-attempt witness', () => {
        expect(extractHolderSessionId('old-session#59730')).toBe('old-session');
        expect(extractHolderSessionId('old-session#')).toBe('old-session');
        expect(extractHolderSessionId('old-session')).toBe('old-session');
        for (const malformed of [null, undefined, '', '#', '#61002', 42]) {
            expect(extractHolderSessionId(malformed), String(malformed)).toBeNull()
        }

        expect(isNewSeatSession('old-session#59730', 'new-session#59730')).toBe(true);
        expect(isNewSeatSession('old-session#59730', 'new-session#61002')).toBe(true);
        expect(isNewSeatSession(null, 'new-session#8')).toBe(true);
        expect(isNewSeatSession('old-session#59730', 'old-session#61002')).toBe(false);
        expect(isNewSeatSession('old-session#59730', 'old-session#59730')).toBe(false);
        expect(isNewSeatSession('old-session#59730', '#61002')).toBe(false);
        expect(isNewSeatSession('#59730', 'old-session#61002')).toBe(false);

        expect(evaluateRotationAttemptTimeout({baseline: 'old#7', holder: 'new#8', expired: false, timeoutRetries: 0}))
            .toEqual({action: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED});
        expect(evaluateRotationAttemptTimeout({baseline: 'old#7', holder: 'new#7', expired: false, timeoutRetries: 0}))
            .toEqual({action: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED});
        expect(evaluateRotationAttemptTimeout({baseline: 'old#7', holder: 'new#8', expired: true, timeoutRetries: 1}))
            .toEqual({action: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED});
        expect(evaluateRotationAttemptTimeout({baseline: null, holder: 'new#8', expired: false, timeoutRetries: 0}))
            .toEqual({action: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED});
        expect(evaluateRotationAttemptTimeout({baseline: 'old#7', holder: 'old#7', expired: false, timeoutRetries: 0, lateOutcome: 'delivered'}))
            .toEqual({action: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED});
        expect(evaluateRotationAttemptTimeout({baseline: 'old#7', holder: null, expired: true, timeoutRetries: 1, lateOutcome: {outcome: 'delivered'}}))
            .toEqual({action: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED});

        // Same session id with a new PID (restarted app resumed by a person) is superseded, never delivered.
        expect(evaluateRotationAttemptTimeout({baseline: 'old-session#59730', holder: 'old-session#61002', expired: false, timeoutRetries: 0}))
            .toEqual({action: 'failed', outcomeReason: ROTATION_SUPERSEDED});
        expect(evaluateRotationAttemptTimeout({baseline: 'old-session#59730', holder: 'old-session#61002', expired: false, timeoutRetries: 1}))
            .toEqual({action: 'failed', outcomeReason: ROTATION_SUPERSEDED});
        expect(evaluateRotationAttemptTimeout({baseline: 'old-session#59730', holder: 'old-session#61002', expired: true, timeoutRetries: 0}))
            .toEqual({action: 'failed', outcomeReason: ROTATION_EXPIRED});

        expect(evaluateRotationAttemptTimeout({baseline: 'old#7', holder: 'old#7', expired: false, timeoutRetries: 0}))
            .toEqual({action: 'defer', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT});
        expect(evaluateRotationAttemptTimeout({baseline: 'old#7', holder: 'old#7', expired: false, timeoutRetries: ROTATION_MAX_TIMEOUT_RETRIES}))
            .toEqual({action: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT});
        expect(evaluateRotationAttemptTimeout({baseline: 'old#7', holder: 'old#7', expired: true, timeoutRetries: 0}))
            .toEqual({action: 'failed', outcomeReason: ROTATION_EXPIRED});
        expect(evaluateRotationAttemptTimeout({baseline: 'old#7', holder: 'old#7', expired: true, timeoutRetries: 1}))
            .toEqual({action: 'failed', outcomeReason: ROTATION_EXPIRED});

        for (const args of [
            {baseline: 'old#7', holder: null, expired: false, timeoutRetries: 0},
            {baseline: 'old#7', holder: null, expired: true, timeoutRetries: 0},
            {baseline: 'old#7', holder: '#61002', expired: false, timeoutRetries: 0},
            {baseline: '#59730', holder: 'old#61002', expired: false, timeoutRetries: 0},
            {baseline: null, holder: null, expired: false, timeoutRetries: 0},
            {baseline: null, holder: null, expired: true, timeoutRetries: 0}
        ]) {
            expect(evaluateRotationAttemptTimeout(args), JSON.stringify(args))
                .toEqual({action: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT})
        }

        // evaluateRotationGuard truth table (pre-timeout & post-timeout session-id checks)
        expect(evaluateRotationGuard({baseline: 'old-session#59730', holder: 'old-session#61002', postTimeout: false})).toBe(ROTATION_SUPERSEDED);
        expect(evaluateRotationGuard({baseline: 'old-session#59730', holder: 'old-session#61002', postTimeout: true})).toBe(ROTATION_SUPERSEDED);
        expect(evaluateRotationGuard({baseline: 'old-session#59730', holder: 'new-session#59730', postTimeout: true})).toBe(ROTATION_TIMEOUT_CONFIRMED_DELIVERED);
        expect(evaluateRotationGuard({baseline: 'old-session#59730', holder: 'new-session#61002', postTimeout: true})).toBe(ROTATION_TIMEOUT_CONFIRMED_DELIVERED);
        expect(evaluateRotationGuard({baseline: 'old-session#59730', holder: 'old-session#59730', postTimeout: true})).toBeNull();
        expect(evaluateRotationGuard({baseline: 'old-session#59730', holder: null, postTimeout: true})).toBe(ROTATION_ATTEMPT_TIMED_OUT);
        expect(evaluateRotationGuard({baseline: 'old-session#59730', holder: '#61002', postTimeout: true})).toBe(ROTATION_ATTEMPT_TIMED_OUT);
        expect(evaluateRotationGuard({baseline: '#59730', holder: 'old-session#61002', postTimeout: true})).toBe(ROTATION_ATTEMPT_TIMED_OUT);

        // evaluateGuiRotationDispatch truth table (latePending/lateOutcome & PID-only change)
        const now    = Date.parse('2026-11-15T00:05:00.000Z'),
              active = {
                  subscriptionId     : 'WAKE_SUB:rotate',
                  acceptedAt         : '2026-11-15T00:00:00.000Z',
                  seatHolder         : 'old-session#59730',
                  attemptTimeoutCount: 1,
                  envelope           : rotationEnvelope({payload: {...rotationEnvelope().payload, holdUntil: '2026-11-15T01:00:00.000Z'}})
              };

        expect(evaluateGuiRotationDispatch({record: active, holder: 'old-session#61002', now, screenLocked: false}))
            .toMatchObject({action: 'transition', state: 'failed', patch: {outcomeReason: ROTATION_SUPERSEDED}});
        expect(evaluateGuiRotationDispatch({record: active, holder: 'new-session#59730', now, screenLocked: false}))
            .toMatchObject({action: 'transition', state: 'delivered', patch: {outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED}});
        expect(evaluateGuiRotationDispatch({record: active, holder: 'old-session#59730', now, screenLocked: false, lateOutcome: 'delivered'}))
            .toMatchObject({action: 'transition', state: 'delivered', patch: {outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED}});
        expect(evaluateGuiRotationDispatch({record: active, holder: 'old-session#59730', now, screenLocked: false, latePending: true}))
            .toMatchObject({action: 'defer', state: 'pending', retryKind: 'app', patch: {deferReason: ROTATION_ATTEMPT_TIMED_OUT}});
        expect(evaluateGuiRotationDispatch({record: active, holder: 'old-session#59730', now: Date.parse('2026-11-15T02:00:00.000Z'), screenLocked: false, latePending: true}))
            .toMatchObject({action: 'transition', state: 'failed', patch: {outcomeReason: ROTATION_EXPIRED}});
        expect(evaluateGuiRotationDispatch({record: active, holder: '#61002', now, screenLocked: false}))
            .toMatchObject({action: 'transition', state: 'unknown', patch: {outcomeReason: ROTATION_ATTEMPT_TIMED_OUT}});

        const waiting = readReceiverAnswer({state: 'pending', deferReason: ROTATION_ATTEMPT_TIMED_OUT});
        expect(waiting).toEqual({answer: 'waiting', state: 'pending', reason: ROTATION_ATTEMPT_TIMED_OUT});
        expect(decideRotation({
            read                       : {receipt: {id: 'MESSAGE:r1', sentAt: '2026-11-15T00:00:00.000Z', sessionRotation: {state: 'requested', deliveredAt: '2026-11-15T00:00:01.000Z'}}},
            now                        : Date.parse('2026-11-15T00:05:00.000Z'),
            windowMs                   : 60 * 60 * 1000,
            minIntervalMs              : 30 * 60 * 1000,
            deliveredWithoutSuccessorMs: 10 * 60 * 1000,
            receiverAnswer             : waiting
        })).toEqual({action: 'wait', reason: 'receiver-has-request'});
        expect(readReceiverAnswer({state: 'failed', outcomeReason: ROTATION_EXPIRED, deferReason: ROTATION_ATTEMPT_TIMED_OUT}).reason)
            .toBe(`${ROTATION_EXPIRED}, it waited for: ${ROTATION_ATTEMPT_TIMED_OUT}`)
    });
});

test.describe('ai/daemons/wake/sessionRotation — the osascript step', () => {
    test('a quiet keyboard opens a fresh session in the seat\'s window and submits the prompt there', async () => {
        const calls  = [];
        const result = await dispatchLocalWake(rotationRecord(), quietEffects({
            spawnAsync: async (command, args) => { calls.push({command, args}); return '' }
        }));

        expect(result).toBe('delivered');

        const [delivery] = typedPaste(calls),
              lines      = delivery.args.map(String),
              tab        = lines.indexOf('      keystroke "3" using command down'),
              fresh      = lines.indexOf('      keystroke "n" using command down'),
              clear      = lines.findIndex(line => line.includes('"before prompt clear"'));

        expect(tab).toBeGreaterThan(-1);
        expect(fresh).toBeGreaterThan(tab);
        expect(clear).toBeGreaterThan(fresh);
        expect(lines.at(-1)).toBe(PROMPT);
        // Addressed by the seat's own process, never by app name.
        expect(lines.some(line => line.includes('tell application "Claude" to activate'))).toBe(false)
    });

    test('a person at the keyboard defers the rotation without a single keystroke', async () => {
        const calls  = [];
        const result = await dispatchLocalWake(rotationRecord(), quietEffects({
            readHumanIdleMs: () => 1_000,
            spawnAsync     : async (command, args) => { calls.push({command, args}); return '' }
        }));

        expect(result).toEqual({outcome: 'deferred', outcomeReason: HUMAN_INPUT_ACTIVE});
        expect(typedPaste(calls)).toHaveLength(0)
    });

    test('#2409: a closed app, or one that started a moment ago, defers the rotation without a keystroke', async () => {
        const calls = [],
              run   = app => dispatchLocalWake(rotationRecord(), quietEffects({
                  ...seatApp(app),
                  spawnAsync: async (command, args) => { calls.push({command, args}); return '' }
              }));

        expect(await run({pid: null})).toEqual({outcome: 'deferred', outcomeReason: ROTATION_APP_CLOSED});
        expect(await run({pid: 4242, startedAt: Date.now() - 2_000})).toEqual({outcome: 'deferred', outcomeReason: ROTATION_APP_CLOSED});
        expect(calls).toEqual([]);

        expect(await run({pid: 4242, startedAt: Date.now() - ROTATION_APP_SETTLE_MS})).toBe('delivered');
        expect(typedPaste(calls)).toHaveLength(1)
    });

    test('a window that loses the front before the prompt\'s Return defers the rotation, as a lock when one took it; a refusal fails it', async () => {
        let   locked = false;
        const run    = (message, lockInScript) => {
            locked = false;

            return dispatchLocalWake(rotationRecord(), quietEffects({
                readScreenLocked: () => locked,
                spawnAsync      : async (command, args) => {
                    if (args.some(arg => String(arg).includes('keystroke "v"'))) {
                        locked = lockInScript;
                        throw new Error(`5129:5135: execution error: ${message} (-2700)`)
                    }
                    return ''
                }
            }))
        };

        for (const phase of ['after activation', 'before fresh session', 'before prompt clear', 'before wake paste']) {
            const lost = `Target app lost frontmost status ${phase}`;

            expect(await run(lost, false), phase).toEqual({outcome: 'deferred', outcomeReason: ROTATION_ACTIVATION_LOST});
            expect(await run(lost, true),  phase).toEqual({outcome: 'deferred', outcomeReason: ROTATION_SCREEN_LOCKED})
        }

        expect(await run('Seat holder changed before the fresh session', false)).toMatchObject({outcome: 'failed'})
    });

    test('#1770 (Emmy\'s Round 1): a lock that engages while the pid is resolved defers the rotation without a keystroke', async () => {
        let   locked = false;
        const calls  = [];
        const result = await dispatchLocalWake(rotationRecord(), quietEffects({
            resolveGuiInstancePid: async () => { locked = true; return 4242 },
            readScreenLocked     : () => locked,
            spawnAsync           : async (command, args) => { calls.push({command, args}); return '' }
        }));

        expect(result).toEqual({outcome: 'deferred', outcomeReason: ROTATION_SCREEN_LOCKED});
        expect(typedPaste(calls)).toHaveLength(0)
    });

    test('#1770 (Emmy\'s Round 1): the adapter hands the script the record\'s own deadline, not the time left', async () => {
        const acceptedAt = new Date(Date.now() - 20_000).toISOString(),
              calls      = [];

        await dispatchLocalWake(rotationRecord({acceptedAt}), quietEffects({
            spawnAsync: async (command, args) => { calls.push(args.map(String)); return '' }
        }));

        const typed = calls.find(args => args.some(arg => arg.includes('keystroke "v"')));

        expect(typed).toContain(`      if rotationNow >= ${Math.floor((Date.parse(acceptedAt) + ROTATION_MAX_AGE_MS) / 1000)} then error "Rotation deadline passed before the fresh session"`)
    });

    test('#1770: under the plane\'s hold, the script\'s cutoff is the hold\'s end', async () => {
        const holdUntil = new Date(Date.now() + 3 * 60 * ROTATION_MAX_AGE_MS).toISOString(),
              calls     = [];

        await dispatchLocalWake(rotationRecord({envelope: {payload: {...rotationEnvelope().payload, holdUntil}}}), quietEffects({
            spawnAsync: async (command, args) => { calls.push(args.map(String)); return '' }
        }));

        const typed = calls.find(args => args.some(arg => arg.includes('keystroke "v"')));

        expect(typed).toContain(`      if rotationNow >= ${Math.floor(Date.parse(holdUntil) / 1000)} then error "Rotation deadline passed before the fresh session"`)
    });

    test('Emmy\'s control: a deadline crossed while the idle clock is read opens no session', async () => {
        const calls  = [];
        const result = await dispatchLocalWake(
            rotationRecord({acceptedAt: new Date(Date.now() - (ROTATION_MAX_AGE_MS - 10)).toISOString()}),
            quietEffects({
                readHumanIdleMs: async () => { await new Promise(resolve => setTimeout(resolve, 30)); return HUMAN_INPUT_QUIET_MS },
                spawnAsync     : async (command, args) => { calls.push({command, args}); return '' }
            })
        );

        expect(result).toEqual({outcome: 'failed', outcomeReason: ROTATION_EXPIRED});
        expect(typedPaste(calls)).toHaveLength(0)
    });

    test('Emmy\'s control: an attempt that outlives its adapter timeout opens no session when it settles', async () => {
        const calls  = [];
        const result = await dispatchLocalWake(
            rotationRecord({adapterConfig: {attemptTimeoutMs: 10}}),
            quietEffects({
                readHumanIdleMs: async () => { await new Promise(resolve => setTimeout(resolve, 50)); return HUMAN_INPUT_QUIET_MS },
                spawnAsync     : async (command, args) => { calls.push({command, args}); return '' }
            })
        );

        expect(result).toMatchObject({outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT});
        expect(typeof result.late?.then).toBe('function');
        expect(await result.late).toEqual({outcome: 'failed', outcomeReason: 'session-rotate-aborted'});
        expect(typedPaste(calls)).toHaveLength(0)
    });

    test('a seat another session claimed since the first attempt vetoes the keystroke', async () => {
        const calls  = [];
        const result = await dispatchLocalWake(rotationRecord(), quietEffects({
            rotationGuard: () => ROTATION_SUPERSEDED,
            spawnAsync   : async (command, args) => { calls.push({command, args}); return '' }
        }));

        expect(result).toEqual({outcome: 'failed', outcomeReason: ROTATION_SUPERSEDED});
        expect(typedPaste(calls)).toHaveLength(0)
    });

    test('#1770 (Emmy\'s Round 1): the script checks an absolute cutoff last, after the holder, so a late child opens nothing late', () => {
        const lines = buildOsascriptArgs({
                  appName           : 'Claude', digest: 'boot', instancePid: 4242, freshSessionShortcut: 'n', freshSessionCutoffSec: 1763247600,
                  freshSessionHolder: {path: '/seats/ada/listeners/neo-opus-ada.json', sessionId: 'old-session'}
              }).map(String),
              fresh = lines.indexOf('      keystroke "n" using command down');

        expect(lines[fresh - 8]).toBe('      if rotationHolderNow is not "old-session" then error "Seat holder changed before the fresh session"');
        // A lock that engaged after the activation is caught at the front, before Cmd+N.
        expect(lines[fresh - 6]).toBe('      my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "before fresh session")');
        expect(lines[fresh - 4]).toBe('      tell current application to set rotationNow to ((do shell script "/bin/date +%s") as integer)');
        expect(lines[fresh - 2]).toBe('      if rotationNow >= 1763247600 then error "Rotation deadline passed before the fresh session"');
        // No duration anywhere: a timer the script starts would begin when a late child does.
        expect(lines.some(line => line.includes('(current date)'))).toBe(false)
    });

    test('Emmy\'s Round-2 control: the script re-reads the seat holder right before the fresh-session keystroke', () => {
        const lines = buildOsascriptArgs({
                  appName           : 'Claude', digest: 'boot', instancePid: 4242, freshSessionShortcut: 'n', freshSessionCutoffSec: 1763247600,
                  freshSessionHolder: {path: '/seats/ada/listeners/neo-opus-ada.json', sessionId: 'old-session'}
              }).map(String),
              fresh = lines.indexOf('      keystroke "n" using command down');

        // Exactly the owner, never `delivered.sessionId`, which can still name the old session. Only the front
        // and cutoff checks sit between it and Cmd+N.
        expect(lines[fresh - 10]).toBe('      tell current application to set rotationHolderNow to (do shell script "/usr/bin/plutil -extract owner.sessionId raw -o - " & quoted form of "/seats/ada/listeners/neo-opus-ada.json")');
        expect(lines[fresh - 8]).toBe('      if rotationHolderNow is not "old-session" then error "Seat holder changed before the fresh session"')
    });

    test('Emmy\'s Round-2 control: with no holder at the first attempt, the script requires the record still absent before Cmd+N', () => {
        const lines = buildOsascriptArgs({
                  appName           : 'Claude', digest: 'boot', instancePid: 4242, freshSessionShortcut: 'n', freshSessionCutoffSec: 1763247600,
                  freshSessionHolder: {path: '/seats/ada/listeners/neo-opus-ada.json', sessionId: null}
              }).map(String),
              fresh = lines.indexOf('      keystroke "n" using command down');

        expect(lines[fresh - 10]).toBe('      tell current application to set rotationHolderNow to (do shell script "test -e " & quoted form of "/seats/ada/listeners/neo-opus-ada.json" & " && echo present || true")');
        expect(lines[fresh - 8]).toBe('      if rotationHolderNow is not "" then error "Seat holder appeared before the fresh session"')
    });

    test('the receiver hands the adapter the expected absence when the first attempt found no holder', async () => {
        const stateDir         = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-absent-')),
              listenerStateDir = path.join(stateDir, 'listeners'),
              state            = new WakeReceiverState({stateDir}),
              seen             = [];

        try {
            await state.init();
            const receiver = createWakeReceiver({
                manifest: {schemaVersion: 1, routes: {'WAKE_SUB:rotate': {
                    signingKey           : 'e'.repeat(64), agentIdentity: '@neo-opus-ada', admits: SESSION_ROTATE_EVENT_TYPE,
                    harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', addressType: 'userDataDir', instanceAddress: '/seats/ada'},
                    adapterConfig        : {attemptTimeoutMs: 100}
                }}},
                state, listenerStateDir, logger: {error() {}, warn() {}, log() {}}, readScreenLocked: () => false,
                dispatch: async (record, deps) => { seen.push(deps); return 'delivered' }
            });

            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
            await receiver.drain();

            expect(seen[0].rotationHolder).toEqual({path: path.join(listenerStateDir, 'neo-opus-ada.json'), sessionId: null});
            await new Promise(resolve => receiver.server.close(() => resolve()));
        } finally {
            await fs.rm(stateDir, {recursive: true, force: true})
        }
    });

    test('the idle clock is read last: after the pid lookup, before the first keystroke', async () => {
        const order  = [];
        const result = await dispatchLocalWake(rotationRecord(), quietEffects({
            resolveGuiInstancePid: async () => { order.push('pid'); return 4242 },
            readHumanIdleMs      : () => { order.push('idle'); return HUMAN_INPUT_QUIET_MS },
            spawnAsync           : async () => { order.push('type'); return '' }
        }));

        expect(result).toBe('delivered');
        expect(order).toEqual(['pid', 'idle', 'type'])
    });

    test('activity that resumes during the pid lookup defers the rotation before any osascript runs', async () => {
        let   busy   = false,
              starts = 0;
        const result = await dispatchLocalWake(rotationRecord(), quietEffects({
            resolveGuiInstancePid: async () => { busy = true; return 4242 },
            readHumanIdleMs      : () => busy ? 0 : HUMAN_INPUT_QUIET_MS,
            spawnAsync           : async () => { starts++; return '' }
        }));

        expect(result).toEqual({outcome: 'deferred', outcomeReason: HUMAN_INPUT_ACTIVE});
        expect(starts).toBe(0)
    });

    test('an unreadable idle clock defers rather than guesses', async () => {
        const result = await dispatchLocalWake(rotationRecord(), quietEffects({readHumanIdleMs: () => null}));

        expect(result).toEqual({outcome: 'deferred', outcomeReason: HUMAN_INPUT_UNKNOWN})
    });

    test('a rotation without the seat\'s own instance is refused before any osascript runs', async () => {
        const calls   = [];
        let   lookups = 0;
        const result  = await dispatchLocalWake(
            rotationRecord({meta: {addressType: undefined, instanceAddress: undefined}}),
            quietEffects({
                getDefaultTarget: async () => { lookups++; return {status: 'ok', pid: 4242} },
                spawnAsync      : async (command, args) => { calls.push({command, args}); return '' }
            })
        );

        expect(result).toEqual({outcome: 'failed', outcomeReason: 'session-rotate-requires-addressed-instance'});
        expect(calls).toHaveLength(0);
        expect(lookups, 'the app-name default target is never consulted').toBe(0)
    });

    test('an app with no measured fresh-session shortcut is refused', async () => {
        const result = await dispatchLocalWake(
            rotationRecord({meta: {appName: 'Codex', focusSeedKey: 'r'}}),
            quietEffects()
        );

        expect(result).toEqual({outcome: 'failed', outcomeReason: 'session-rotate-without-fresh-session-shortcut:Codex'})
    });

    test('a rotation without a prompt, or on another transport, is refused', async () => {
        expect(await dispatchLocalWake(rotationRecord({envelope: {payload: {prompt: ''}}}), quietEffects()))
            .toEqual({outcome: 'failed', outcomeReason: 'session-rotate-without-prompt'});
        expect(await dispatchLocalWake(rotationRecord({meta: {adapter: 'tmux', tmuxSession: 'seat'}}), quietEffects()))
            .toEqual({outcome: 'failed', outcomeReason: 'session-rotate-unsupported-adapter:tmux'})
    });

    test('a wake keeps its keystrokes: the fresh-session step adds exactly Cmd+N, its wait and a front check before the next key', () => {
        const wake     = buildOsascriptArgs({appName: 'Claude', digest: 'wake', instancePid: 4242, tabShortcut: '3'}),
              rotation = buildOsascriptArgs({appName: 'Claude', digest: 'wake', instancePid: 4242, tabShortcut: '3', freshSessionShortcut: 'n'}),
              fresh    = rotation.indexOf('      keystroke "n" using command down');

        expect(wake.some(arg => String(arg).includes('keystroke "n"'))).toBe(false);
        expect(rotation[fresh + 4]).toContain('"after fresh session"');
        expect([...rotation.slice(0, fresh - 1), ...rotation.slice(fresh + 5)]).toEqual(wake)
    });

    test('a rotation with a recorded model types /model <id> after the draft is cut and before the prompt is pasted, and nothing else changes', () => {
        const base  = {appName: 'Claude', digest: 'boot', instancePid: 4242, freshSessionShortcut: 'n', focusSeedSequence: 'r-undo'},
              plain = buildOsascriptArgs(base).map(String),
              lines = buildOsascriptArgs({...base, freshSessionModel: 'claude-opus-5-5'}).map(String),
              model = lines.indexOf('      keystroke "/model claude-opus-5-5"');

        expect(plain.some(line => line.includes('/model'))).toBe(false);
        // A draft left in the composer is in the clipboard before the command's Return, never submitted with it.
        expect(model).toBeGreaterThan(lines.indexOf('      keystroke "x" using command down'));
        expect(model).toBeGreaterThan(lines.indexOf('    set userInput to the clipboard as string'));
        expect(model).toBeLessThan(lines.indexOf('      keystroke "v" using command down'));
        expect(lines[model - 2]).toBe('      my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "before model command")');
        expect(lines[model + 4]).toBe('      key code 36');
        // The prompt is pasted right after a front check, never blind behind the command's own wait.
        expect(lines[model + 8]).toBe('      my assertTargetFrontmost(targetAppName, targetBundleId, targetProcessId, targetAutomationId, "after model command")');
        expect(lines[model + 10]).toBe('      keystroke "v" using command down');
        expect([...lines.slice(0, model - 3), ...lines.slice(model + 9)]).toEqual(plain)
    });

    test('the adapter reads the last-run model from the seat\'s own instance home, for a Claude rotation addressed by it', async () => {
        const asked   = [],
              calls   = [],
              effects = quietEffects({
                  readSeatLastRunModel: dir => { asked.push(dir); return 'claude-opus-5-5' },
                  spawnAsync          : async (command, args) => { calls.push(args.map(String)); return '' }
              });

        await dispatchLocalWake(rotationRecord(), effects);

        expect(asked).toEqual(['/seats/neo-opus-ada/claude-desktop']);
        expect(calls.find(args => args.some(arg => arg.includes('keystroke "v"')))).toContain('      keystroke "/model claude-opus-5-5"');

        await dispatchLocalWake(rotationRecord({meta: {addressType: 'pid', instanceAddress: '4242'}}), effects);

        expect(asked).toHaveLength(1)
    });
});

test.describe('ai/daemons/wake/sessionRotation — the receiver', () => {
    const signingKey = 'c'.repeat(64);
    const manifest   = {
        schemaVersion: 1,
        routes       : {
            'WAKE_SUB:wake': {
                signingKey,
                agentIdentity        : '@neo-opus-ada',
                harnessTargetMetadata: {adapter: 'tmux', tmuxSession: 'seat'},
                adapterConfig        : {attemptTimeoutMs: 100, contextGate: {maxContextTokens: 10, warnContextTokens: 5}}
            },
            'WAKE_SUB:rotate': {
                signingKey,
                agentIdentity        : '@neo-opus-ada',
                admits               : SESSION_ROTATE_EVENT_TYPE,
                harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', addressType: 'userDataDir', instanceAddress: '/seats/ada'},
                adapterConfig        : {attemptTimeoutMs: 100, contextGate: {maxContextTokens: 10, warnContextTokens: 5}}
            }
        }
    };

    let baseUrl, dispatched, dispatchResult, probes, receiver, state, stateDir;

    test.beforeEach(async () => {
        stateDir       = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-session-rotation-'));
        state          = new WakeReceiverState({stateDir});
        await state.init();
        dispatched     = [];
        dispatchResult = 'delivered';
        probes         = 0;
        receiver       = createWakeReceiver({
            manifest,
            state,
            dispatch    : async record => { dispatched.push(record); return dispatchResult },
            contextProbe: async () => { probes++; return null },
            logger      : {error() {}, warn() {}, log() {}},
            // The host's own lock state never reaches a spec: an arm that needs a lock says so.
            readScreenLocked: () => false
        });
        await new Promise(resolve => receiver.server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${receiver.server.address().port}`
    });

    test.afterEach(async () => {
        await new Promise(resolve => receiver.server.close(resolve));
        // A 202 answers before its record is written: let the serial drain settle before the directory goes.
        await receiver.drain();
        await fs.rm(stateDir, {recursive: true, force: true})
    });

    const post = (subscriptionId, envelope) => {
        const body = JSON.stringify({...envelope, subscriptionId});

        return fetch(`${baseUrl}/wake`, {
            method : 'POST',
            headers: {
                'content-type'              : 'application/json',
                'x-neo-wake-event-id'       : envelope.eventId,
                'x-neo-wake-subscription-id': subscriptionId,
                'x-neo-wake-schema-version' : '1.0',
                'x-neo-wake-signature'      : crypto.createHmac('sha256', signingKey).update(body).digest('hex')
            },
            body
        })
    };

    const wakeEnvelope = {
        schemaVersion: '1.0',
        eventType    : 'wake/digest',
        eventId      : 'wake-digest:1',
        agentIdentity: '@neo-opus-ada',
        payload      : {totalEvents: 1, sourceEventIds: ['MESSAGE:1']},
        emittedAt    : '2026-11-13T17:00:00.000Z'
    };

    test('a rotation route admits a rotation and refuses a wake; a wake route refuses a rotation', async () => {
        expect((await post('WAKE_SUB:rotate', rotationEnvelope())).status).toBe(202);
        expect((await post('WAKE_SUB:rotate', wakeEnvelope)).status).toBe(409);
        expect((await post('WAKE_SUB:wake', rotationEnvelope())).status).toBe(409);
        expect((await post('WAKE_SUB:wake', wakeEnvelope)).status).toBe(202)
    });

    test('one receipt rotates once: a re-emitted event is a duplicate', async () => {
        expect((await post('WAKE_SUB:rotate', rotationEnvelope())).status).toBe(202);
        await receiver.drain();

        const again = await post('WAKE_SUB:rotate', rotationEnvelope());

        expect(again.status).toBe(200);
        expect(await again.json()).toMatchObject({status: 'duplicate'});
        await receiver.drain();
        expect(dispatched).toHaveLength(1)
    });

    test('one receipt rotates once: another event id for the same receipt is refused, a new receipt rotates', async () => {
        expect((await post('WAKE_SUB:rotate', rotationEnvelope())).status).toBe(202);
        await receiver.drain();

        const relabelled = await post('WAKE_SUB:rotate', rotationEnvelope({eventId: 'session-rotate:MESSAGE:r1-again'})),
              noReceipt  = await post('WAKE_SUB:rotate', rotationEnvelope({eventId: 'session-rotate:', payload: {prompt: PROMPT}}));

        expect(relabelled.status).toBe(409);
        expect(await relabelled.json()).toEqual({error: 'rotation-receipt-mismatch'});
        expect(noReceipt.status).toBe(409);

        const next = rotationEnvelope({
            eventId: rotationEventId('MESSAGE:r2'),
            payload: {receiptMessageId: 'MESSAGE:r2', oldSessionId: 'session-old-2', reason: 'sunset_restart', prompt: PROMPT}
        });

        expect((await post('WAKE_SUB:rotate', next)).status).toBe(202);
        await receiver.drain();
        expect(dispatched.map(record => record.envelope.payload.receiptMessageId)).toEqual(['MESSAGE:r1', 'MESSAGE:r2'])
    });

    test('the context gate never holds a rotation back: it exists because the session is full', async () => {
        await post('WAKE_SUB:rotate', rotationEnvelope());
        await receiver.drain();
        expect(probes).toBe(0);
        expect(dispatched).toHaveLength(1);

        await post('WAKE_SUB:wake', wakeEnvelope);
        await receiver.drain();
        expect(probes, 'a wake on a gated route is still probed').toBe(1)
    });

    // A receiver of its own over the same state: these arms set the retry interval and the clock.
    const rotationReceiver = (results, options) => createWakeReceiver({
        manifest,
        state,
        dispatch        : async record => { dispatched.push(record); return results.shift() ?? 'delivered' },
        logger          : {error() {}, warn() {}, log() {}},
        readScreenLocked: () => false,
        ...options
    });
    const rotationKey = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1'});

    test('a person at the keyboard defers the rotation, and it is asked again within a second, not at the next re-drain', async () => {
        const quick = rotationReceiver([{outcome: 'deferred', outcomeReason: HUMAN_INPUT_ACTIVE}], {rotationRetryMs: 20});

        // Accepted directly: an HTTP accept starts a drain of its own.
        await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
        await quick.drain();

        expect(await state.read(rotationKey)).toMatchObject({state: 'pending', deferCount: 1, deferReason: HUMAN_INPUT_ACTIVE});

        await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('delivered');
        expect(dispatched).toHaveLength(2)
    });

    test('a rotation past its age fails without a keystroke, however long it was deferred', async () => {
        const late = rotationReceiver([], {clock: () => Date.now() + ROTATION_MAX_AGE_MS});

        await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
        await late.drain();

        expect(dispatched).toEqual([]);
        expect(await state.read(rotationKey)).toMatchObject({state: 'failed', outcomeReason: 'session-rotate-expired'})
    });

    test('a rotation\'s end is one receiver line beside its record, and a skip keeps its reason', async () => {
        const lines   = [],
              logger  = {log: line => lines.push(line), warn: line => lines.push(line), error() {}},
              reason  = 'instance-unresolved: No running Claude instance found for userDataDir=\'/seats/ada\'.',
              ended   = () => lines.filter(line => line.startsWith('[Wake Receiver] rotation ')),
              another = async (receipt, result) => {
                  const eventId = `session-rotate:MESSAGE:${receipt}`;

                  await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId, envelope: rotationEnvelope({
                      eventId,
                      payload: {receiptMessageId: `MESSAGE:${receipt}`, oldSessionId: 'session-old', reason: 'sunset_restart', prompt: PROMPT}
                  })});
                  await rotationReceiver([result], {logger}).drain()
              };

        await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
        await rotationReceiver([{outcome: 'skipped', outcomeReason: reason}], {logger}).drain();

        expect(await state.read(rotationKey)).toMatchObject({state: 'skipped', outcomeReason: reason});
        expect(ended()).toEqual([`[Wake Receiver] rotation skipped WAKE_SUB:rotate (${reason})`]);

        await another('r2', 'delivered');
        await another('r3', {outcome: 'failed', outcomeReason: 'Seat holder changed before the fresh session'});

        expect(ended()).toEqual([
            `[Wake Receiver] rotation skipped WAKE_SUB:rotate (${reason})`,
            '[Wake Receiver] rotation delivered WAKE_SUB:rotate',
            '[Wake Receiver] rotation failed WAKE_SUB:rotate (Seat holder changed before the fresh session)'
        ])
    });

    test('Emmy\'s control: a session opened by hand during a defer supersedes the rotation, with no second dispatch', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-listeners-')),
              holder           = sessionId => fs.writeFile(path.join(listenerStateDir, 'neo-opus-ada.json'), JSON.stringify({owner: {sessionId, session: {pid: 7}}})),
              quick            = rotationReceiver([{outcome: 'deferred', outcomeReason: HUMAN_INPUT_ACTIVE}], {rotationRetryMs: 200, listenerStateDir});

        try {
            await holder('old-session');
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
            await quick.drain();

            expect(await state.read(rotationKey)).toMatchObject({state: 'pending', seatHolder: 'old-session#7'});

            await holder('opened-by-hand');

            await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('failed');
            expect((await state.read(rotationKey)).outcomeReason).toBe(ROTATION_SUPERSEDED);
            expect(dispatched).toHaveLength(1)
        } finally {
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });

    test('Emmy\'s Round-2 control: a holder that appears after an unreadable first read supersedes the rotation', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-listeners-')),
              quick            = rotationReceiver([{outcome: 'deferred', outcomeReason: HUMAN_INPUT_ACTIVE}], {rotationRetryMs: 200, listenerStateDir});

        try {
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
            await quick.drain();

            expect(await state.read(rotationKey)).toMatchObject({state: 'pending', seatHolder: null});

            await fs.writeFile(path.join(listenerStateDir, 'neo-opus-ada.json'), JSON.stringify({owner: {sessionId: 'opened-by-hand', session: {pid: 9}}}));

            await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('failed');
            expect((await state.read(rotationKey)).outcomeReason).toBe(ROTATION_SUPERSEDED);
            expect(dispatched).toHaveLength(1)
        } finally {
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });

    test('a front lost after Cmd+N is asked again through the real adapter, and the next attempt delivers; a window that keeps losing it fails', async () => {
        const attempt = async losses => {
            let typed = 0;

            const eventId = `session-rotate:MESSAGE:lost-${losses}`,
                  key     = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId}),
                  quick   = rotationReceiver([], {
                      rotationRetryMs: 20,
                      dispatch       : record => dispatchLocalWake(record, quietEffects({
                          spawnAsync: async (command, args) => {
                              if (args.some(arg => String(arg).includes('keystroke "v"')) && ++typed <= losses) {
                                  throw new Error('5129:5135: execution error: Target app lost frontmost status before prompt clear (-2700)')
                              }
                              return ''
                          }
                      }))
                  });

            await state.accept({
                subscriptionId: 'WAKE_SUB:rotate',
                eventId,
                envelope      : rotationEnvelope({eventId, payload: {...rotationEnvelope().payload, receiptMessageId: `MESSAGE:lost-${losses}`}}),
                route         : manifest.routes['WAKE_SUB:rotate']
            });
            await quick.drain();
            await expect.poll(async () => (await state.read(key)).state, {timeout: 2_000}).toMatch(/^(delivered|failed)$/);

            return {record: await state.read(key), typed}
        };

        expect(await attempt(1)).toMatchObject({typed: 2, record: {state: 'delivered', frontLostCount: 1}});
        expect(await attempt(ROTATION_MAX_ACTIVATION_LOSSES)).toMatchObject({
            typed : ROTATION_MAX_ACTIVATION_LOSSES,
            record: {state: 'failed', outcomeReason: ROTATION_FRONT_LOST, frontLostCount: ROTATION_MAX_ACTIVATION_LOSSES}
        })
    });

    const heldEnvelope = () => rotationEnvelope({
        payload: {...rotationEnvelope().payload, holdUntil: new Date(Date.now() + 3 * 60 * ROTATION_MAX_AGE_MS).toISOString()}
    });

    test('#1770: under the plane\'s hold, a person working past the minute keeps the rotation waiting; it types at the first pause', async () => {
        let   offset = 0;
        const quick  = rotationReceiver(
            Array.from({length: 10}, () => ({outcome: 'deferred', outcomeReason: HUMAN_INPUT_ACTIVE})),
            {rotationRetryMs: 60_000, clock: () => Date.now() + offset}
        );

        await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: heldEnvelope()});

        // Ada's 22:28Z rotation: ten such defers across its first minute, then `session-rotate-expired`.
        for (let defer = 0; defer < 10; defer++) {
            offset = defer * 6_000;
            await quick.drain()
        }

        expect(await state.read(rotationKey)).toMatchObject({state: 'pending', deferReason: HUMAN_INPUT_ACTIVE, deferCount: 10});

        offset = 2 * ROTATION_MAX_AGE_MS;
        await quick.drain();

        expect((await state.read(rotationKey)).state).toBe('delivered');
        expect(dispatched).toHaveLength(11)
    });

    test('#1770: lost activations fail the rotation at their cap, and a person at the keyboard is not one', async () => {
        const lost  = () => ({outcome: 'deferred', outcomeReason: ROTATION_ACTIVATION_LOST}),
              quick = rotationReceiver([
                  ...Array.from({length: ROTATION_MAX_ACTIVATION_LOSSES - 1}, lost),
                  {outcome: 'deferred', outcomeReason: HUMAN_INPUT_ACTIVE},
                  lost()
              ], {rotationRetryMs: 20});

        await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: heldEnvelope()});
        await quick.drain();

        await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('failed');
        expect(await state.read(rotationKey)).toMatchObject({
            outcomeReason : ROTATION_FRONT_LOST,
            frontLostCount: ROTATION_MAX_ACTIVATION_LOSSES,
            deferCount    : ROTATION_MAX_ACTIVATION_LOSSES + 1
        });
        expect(dispatched).toHaveLength(ROTATION_MAX_ACTIVATION_LOSSES + 1)
    });

    test('#1770 AC-2: a rotation accepted on a locked screen waits past its minute with no dispatch, then types after the unlock', async () => {
        let   locked = true, offset = 0;
        const quick  = rotationReceiver([], {rotationRetryMs: 20, clock: () => Date.now() + offset, readScreenLocked: () => locked}),
              holdUntil = new Date(Date.now() + 3 * 60 * ROTATION_MAX_AGE_MS).toISOString();

        // The plane's signed hold is what lets the rotation wait past the minute.
        await state.accept({
            subscriptionId: 'WAKE_SUB:rotate',
            eventId       : 'session-rotate:MESSAGE:r1',
            envelope      : rotationEnvelope({payload: {...rotationEnvelope().payload, holdUntil}})
        });
        await quick.drain();

        expect(await state.read(rotationKey)).toMatchObject({state: 'pending', deferReason: ROTATION_SCREEN_LOCKED});

        // The 19:27Z and 19:43Z rotations each expired 60 s after their accept, behind this lock.
        offset = 5 * ROTATION_MAX_AGE_MS;
        await quick.drain();

        expect((await state.read(rotationKey)).state).toBe('pending');
        expect(dispatched).toEqual([]);

        locked = false;

        await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('delivered');
        expect(dispatched).toHaveLength(1)
    });

    test('#1770 AC-3: a seat claimed during the lock fails the rotation superseded after the unlock, with no dispatch', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-listeners-')),
              holder           = sessionId => fs.writeFile(path.join(listenerStateDir, 'neo-opus-ada.json'), JSON.stringify({owner: {sessionId, session: {pid: 7}}}));
        let   locked = true;
        const quick  = rotationReceiver([], {rotationRetryMs: 20, listenerStateDir, readScreenLocked: () => locked});

        try {
            await holder('old-session');
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
            await quick.drain();

            // The first pass recorded the holder although the lock kept the adapter from running.
            expect(await state.read(rotationKey)).toMatchObject({state: 'pending', deferReason: ROTATION_SCREEN_LOCKED, seatHolder: 'old-session#7'});

            await holder('opened-from-elsewhere');
            locked = false;

            await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('failed');
            expect((await state.read(rotationKey)).outcomeReason).toBe(ROTATION_SUPERSEDED);
            expect(dispatched).toEqual([])
        } finally {
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });

    test('#1770 AC-4: a lock that outlasts the plane\'s hold fails the rotation expired, with no dispatch', async () => {
        let   offset    = 0;
        const holdUntil = new Date(Date.now() + 2 * ROTATION_MAX_AGE_MS).toISOString(),
              quick     = rotationReceiver([], {rotationRetryMs: 20, clock: () => Date.now() + offset, readScreenLocked: () => true});

        await state.accept({
            subscriptionId: 'WAKE_SUB:rotate',
            eventId       : 'session-rotate:MESSAGE:r1',
            envelope      : rotationEnvelope({payload: {...rotationEnvelope().payload, holdUntil}})
        });
        await quick.drain();

        expect((await state.read(rotationKey)).deferReason).toBe(ROTATION_SCREEN_LOCKED);

        offset = 3 * ROTATION_MAX_AGE_MS;

        await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('failed');
        expect((await state.read(rotationKey)).outcomeReason).toBe(ROTATION_EXPIRED);
        expect(dispatched).toEqual([])
    });

    test('#1770: while the lock holds, a waiting rotation is neither claimed nor rewritten', async () => {
        let   locked = true;
        const quick  = rotationReceiver([], {rotationRetryMs: 20, readScreenLocked: () => locked});

        await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
        await quick.drain();

        const waiting = await state.read(rotationKey);

        // Its retries keep asking about every 20 ms: none of them may touch the record.
        await new Promise(resolve => setTimeout(resolve, 150));
        await quick.drain();

        expect(await state.read(rotationKey)).toEqual(waiting);
        expect(dispatched).toEqual([]);

        locked = false;
        await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('delivered')
    });

    test('#1770 AC-4 (Emmy\'s Round 1): behind a lock, a rotation from an older plane still expires a minute after its accept', async () => {
        let   offset = 0;
        const quick  = rotationReceiver([], {rotationRetryMs: 20, clock: () => Date.now() + offset, readScreenLocked: () => true});

        await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
        await quick.drain();

        expect((await state.read(rotationKey)).deferReason).toBe(ROTATION_SCREEN_LOCKED);

        offset = ROTATION_MAX_AGE_MS;

        await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('failed');
        expect((await state.read(rotationKey)).outcomeReason).toBe(ROTATION_EXPIRED);
        expect(dispatched).toEqual([])
    });

    test('#1770 (Emmy\'s Round 1): a lock the adapter saw at its last boundary parks the rotation as a lock', async () => {
        const quick = rotationReceiver([{outcome: 'deferred', outcomeReason: ROTATION_SCREEN_LOCKED}], {rotationRetryMs: 60_000});

        await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
        await quick.drain();

        expect(dispatched).toHaveLength(1);
        expect(await state.read(rotationKey)).toMatchObject({state: 'pending', deferReason: ROTATION_SCREEN_LOCKED, deferCount: 1, frontLostCount: 0})
    });

    test('#2409 AC-1: a rotation asked for while its app is closed opens the session once the app runs, from one request', async () => {
        const app     = {pid: null},
              calls   = [],
              effects = quietEffects({...seatApp(app), spawnAsync: async (command, args) => { calls.push({command, args}); return '' }}),
              quick   = rotationReceiver([], {
                  appRetryMs : 20,
                  dispatch   : record => dispatchLocalWake(record, effects),
                  findSeatApp: record => findRotationApp(record, {...effects, now: Date.now})
              }),
              looks   = () => new Promise(resolve => setTimeout(resolve, 150)),
              holdUntil = new Date(Date.now() + 3 * 60 * ROTATION_MAX_AGE_MS).toISOString();

        await state.accept({
            subscriptionId: 'WAKE_SUB:rotate',
            eventId       : 'session-rotate:MESSAGE:r1',
            envelope      : rotationEnvelope({payload: {...rotationEnvelope().payload, holdUntil}}),
            route         : rotationRecord().route
        });
        await quick.drain();

        const waiting = await state.read(rotationKey);

        expect(waiting).toMatchObject({state: 'pending', deferReason: ROTATION_APP_CLOSED, deferCount: 1});

        // Its looks come about every 20 ms, on a closed app and on one that takes no input yet: none touches the record.
        await looks();
        Object.assign(app, {pid: 4242, startedAt: Date.now()});
        await looks();

        expect(await state.read(rotationKey)).toEqual(waiting);
        expect(calls).toEqual([]);

        app.startedAt -= ROTATION_APP_SETTLE_MS;

        await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('delivered');
        expect(typedPaste(calls)).toHaveLength(1)
    });

    test('#2409 AC-2: a prompt in the seat after the start supersedes the rotation that waited for its app, with no second dispatch', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-listeners-')),
              holder           = pid => fs.writeFile(path.join(listenerStateDir, 'neo-opus-ada.json'), JSON.stringify({owner: {sessionId: 'old-session', session: {pid}}}));
        let   app = null;

        try {
            await holder(7);
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
            await rotationReceiver([{outcome: 'deferred', outcomeReason: ROTATION_APP_CLOSED}], {appRetryMs: 200, listenerStateDir, findSeatApp: async () => app}).drain();

            // The app restored the old session, and a person prompted it there: same session, new process.
            await holder(8);
            app = 4242;

            await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('failed');
            expect((await state.read(rotationKey)).outcomeReason).toBe(ROTATION_SUPERSEDED);
            expect(dispatched).toHaveLength(1)
        } finally {
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });

    test('#2409 AC-2: an app that stays closed fails the rotation at the hold\'s end, and the plane reads what it waited for', async () => {
        let   offset    = 0;
        const holdUntil = new Date(Date.now() + 2 * ROTATION_MAX_AGE_MS).toISOString(),
              quick     = rotationReceiver([{outcome: 'deferred', outcomeReason: ROTATION_APP_CLOSED}], {appRetryMs: 20, clock: () => Date.now() + offset, findSeatApp: async () => null});

        await state.accept({
            subscriptionId: 'WAKE_SUB:rotate',
            eventId       : 'session-rotate:MESSAGE:r1',
            envelope      : rotationEnvelope({payload: {...rotationEnvelope().payload, holdUntil}})
        });
        await quick.drain();

        offset = 3 * ROTATION_MAX_AGE_MS;

        await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('failed');
        expect(readReceiverAnswer(await state.read(rotationKey)).reason).toBe(`${ROTATION_EXPIRED}, it waited for: ${ROTATION_APP_CLOSED}`);
        expect(dispatched).toHaveLength(1)
    });

    test('#2409: a lookup that fails is not a closed app: the rotation is tried again', async () => {
        const quick = rotationReceiver([{outcome: 'deferred', outcomeReason: ROTATION_APP_CLOSED}], {
            appRetryMs : 20,
            findSeatApp: async () => { throw Error('ps failed') }
        });

        await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
        await quick.drain();

        await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('delivered');
        expect(dispatched).toHaveLength(2)
    });

    test('#2409: a rotation that waits for its app does not slow down one that waits for a pause', async () => {
        const eventId = 'session-rotate:MESSAGE:r2',
              quick   = rotationReceiver(
                  [{outcome: 'deferred', outcomeReason: ROTATION_APP_CLOSED}, {outcome: 'deferred', outcomeReason: HUMAN_INPUT_ACTIVE}],
                  {appRetryMs: 60_000, rotationRetryMs: 20, findSeatApp: async () => null}
              );

        await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
        await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId, envelope: rotationEnvelope({eventId, payload: {...rotationEnvelope().payload, receiptMessageId: 'MESSAGE:r2'}})});
        await quick.drain();

        await expect.poll(async () => (await state.read(getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId}))).state, {timeout: 2_000}).toBe('delivered');
        expect((await state.read(rotationKey)).state).toBe('pending')
    });

    test('#1770: an unreadable lock state keeps today\'s path', async () => {
        const quick = rotationReceiver([], {readScreenLocked: () => null});

        await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: rotationEnvelope()});
        await quick.drain();

        expect(dispatched).toHaveLength(1);
        expect((await state.read(rotationKey)).state).toBe('delivered')
    });

    test('#2621: timed-out rotation with new concrete holder on second look confirms delivered without a second dispatch', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-timeout-confirm-')),
              writeHolder      = (sessionId, pid = 7) => fs.writeFile(path.join(listenerStateDir, 'neo-opus-ada.json'), JSON.stringify({owner: {sessionId, session: {pid}}}));

        try {
            for (const [suffix, timeoutResult] of [['r-bare', 'unknown'], ['r-obj', {outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT}]]) {
                const eventId = `session-rotate:MESSAGE:${suffix}`,
                      key     = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId}),
                      calls   = [];

                await writeHolder('old-session', 7);
                const quick = rotationReceiver([], {
                    listenerStateDir,
                    dispatch: async record => {
                        calls.push(record);
                        await writeHolder(`new-session-${suffix}`, 8);
                        return timeoutResult
                    }
                });

                await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId, envelope: rotationEnvelope({eventId, payload: {...rotationEnvelope().payload, receiptMessageId: `MESSAGE:${suffix}`}})});
                await quick.drain();

                expect(calls, suffix).toHaveLength(1);
                expect(await state.read(key), suffix).toMatchObject({state: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED})
            }
        } finally {
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });

    test('#2621: timed-out rotation with unchanged old holder inside hold defers once and delivers on retry', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-timeout-retry-')),
              writeHolder      = sessionId => fs.writeFile(path.join(listenerStateDir, 'neo-opus-ada.json'), JSON.stringify({owner: {sessionId, session: {pid: 7}}}));

        try {
            await writeHolder('old-session');
            let   attempt = 0;
            const quick   = rotationReceiver([], {
                appRetryMs: 20,
                listenerStateDir,
                dispatch  : async record => {
                    dispatched.push(record);
                    if (++attempt === 1) return {outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT};
                    await writeHolder('new-session');
                    return 'delivered'
                }
            });

            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: heldEnvelope()});
            await quick.drain();

            expect(await state.read(rotationKey)).toMatchObject({
                state              : 'pending',
                deferReason        : ROTATION_ATTEMPT_TIMED_OUT,
                attemptTimeoutCount: 1,
                seatHolder         : 'old-session#7'
            });

            await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('delivered');
            expect(dispatched).toHaveLength(2)
        } finally {
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });

    test('#2621: timed-out rotation whose second attempt also times out terminates unknown with no third attempt', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-timeout-cap-'));

        try {
            await fs.writeFile(path.join(listenerStateDir, 'neo-opus-ada.json'), JSON.stringify({owner: {sessionId: 'old-session', session: {pid: 7}}}));
            const timeout = {outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT},
                  quick   = rotationReceiver([timeout, timeout, 'delivered'], {appRetryMs: 20, listenerStateDir});

            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: heldEnvelope()});
            await quick.drain();

            await expect.poll(async () => (await state.read(rotationKey)).state, {timeout: 2_000}).toBe('unknown');
            expect(await state.read(rotationKey)).toMatchObject({
                state              : 'unknown',
                outcomeReason      : ROTATION_ATTEMPT_TIMED_OUT,
                attemptTimeoutCount: 1
            });
            await new Promise(resolve => setTimeout(resolve, 80));
            expect(dispatched).toHaveLength(2)
        } finally {
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });

    test('#2621: missing listenerStateDir, null baseline, or unreadable holder fails closed to terminal unknown with zero blind retry', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-timeout-failclosed-')),
              listenerFile     = path.join(listenerStateDir, 'neo-opus-ada.json');

        try {
            // 1. Missing listenerStateDir
            const k1 = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:fc1'});
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:fc1', envelope: heldEnvelope()});
            await rotationReceiver([{outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT}], {appRetryMs: 20}).drain();
            expect(await state.read(k1)).toMatchObject({state: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT});
            expect(dispatched).toHaveLength(1);

            // 2. listenerStateDir set but baseline is null (no listener file)
            const k2 = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:fc2'});
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:fc2', envelope: rotationEnvelope({eventId: 'session-rotate:MESSAGE:fc2', payload: {...heldEnvelope().payload, receiptMessageId: 'MESSAGE:fc2'}})});
            await rotationReceiver([{outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT}], {appRetryMs: 20, listenerStateDir}).drain();
            expect(await state.read(k2)).toMatchObject({state: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT});
            expect(dispatched).toHaveLength(2);

            // 3. Concrete baseline vanished on second look right after timeout
            const k3 = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:fc3'});
            await fs.writeFile(listenerFile, JSON.stringify({owner: {sessionId: 'old-session', session: {pid: 7}}}));
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:fc3', envelope: rotationEnvelope({eventId: 'session-rotate:MESSAGE:fc3', payload: {...heldEnvelope().payload, receiptMessageId: 'MESSAGE:fc3'}})});
            await rotationReceiver([], {
                appRetryMs: 20,
                listenerStateDir,
                dispatch  : async record => {
                    dispatched.push(record);
                    await fs.unlink(listenerFile);
                    return {outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT}
                }
            }).drain();
            expect(await state.read(k3)).toMatchObject({state: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT});
            expect(dispatched).toHaveLength(3);

            // 4. Concrete baseline vanished between defer and post-timeout retry drain -> terminal unknown, zero 2nd dispatch
            const k4 = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:fc4'});
            await fs.writeFile(listenerFile, JSON.stringify({owner: {sessionId: 'old-session', session: {pid: 7}}}));
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:fc4', envelope: rotationEnvelope({eventId: 'session-rotate:MESSAGE:fc4', payload: {...heldEnvelope().payload, receiptMessageId: 'MESSAGE:fc4'}})});
            const r4 = rotationReceiver([{outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT}], {appRetryMs: 60_000, listenerStateDir});
            await r4.drain();
            expect(await state.read(k4)).toMatchObject({state: 'pending', attemptTimeoutCount: 1});
            await fs.writeFile(listenerFile, '{corrupt');
            await r4.drain();
            expect(await state.read(k4)).toMatchObject({state: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT});
            expect(dispatched).toHaveLength(4)
        } finally {
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });

    test('#2621: slow attempt #1 keeps the record parked while running and settles delivered on return with zero second dispatch', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-timeout-race-')),
              listenerFile     = path.join(listenerStateDir, 'neo-opus-ada.json'),
              osascriptCalls   = [];
        let   releaseFirst, firstReturned;
        const firstGate    = new Promise(resolve => { releaseFirst = resolve }),
              firstSettled = new Promise(resolve => { firstReturned = resolve });

        try {
            await fs.writeFile(listenerFile, JSON.stringify({owner: {sessionId: 'old-session', session: {pid: 7}}}));
            const route = {
                ...manifest.routes['WAKE_SUB:rotate'],
                adapterConfig: {attemptTimeoutMs: 80}
            };
            const quick = rotationReceiver([], {
                appRetryMs: 60_000,
                listenerStateDir,
                manifest  : {schemaVersion: 1, routes: {'WAKE_SUB:rotate': route}},
                dispatch  : async (record, deps) => {
                    dispatched.push(record);
                    const res = await dispatchLocalWake(record, quietEffects({
                        ...deps,
                        spawnAsync: async (command, args) => {
                            osascriptCalls.push({command, args});
                            if (osascriptCalls.length === 1) {
                                await firstGate;
                                await fs.writeFile(listenerFile, JSON.stringify({owner: {sessionId: 'new-session', session: {pid: 8}}}));
                            }
                            return ''
                        }
                    }));
                    res?.late?.then(() => firstReturned());
                    return res
                }
            });

            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: heldEnvelope(), route});
            await quick.drain();

            const parked = await state.read(rotationKey);
            expect(parked).toMatchObject({
                state              : 'pending',
                deferReason        : ROTATION_ATTEMPT_TIMED_OUT,
                attemptTimeoutCount: 1
            });
            expect(osascriptCalls).toHaveLength(1);

            // Draining while the first attempt is still running parks without touching the record or launching a second attempt.
            await quick.drain();
            expect(await state.read(rotationKey)).toEqual(parked);
            expect(dispatched).toHaveLength(1);

            // Once the first attempt finishes, the next drain settles delivered with zero second dispatch or spawn.
            releaseFirst();
            await firstSettled;
            await quick.drain();

            expect(await state.read(rotationKey)).toMatchObject({
                state        : 'delivered',
                outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED
            });
            expect(dispatched).toHaveLength(1);
            expect(osascriptCalls).toHaveLength(1);

            // Also verify post-timeout non-delivered fallback (e.g., after a restart without `late`, osascript plutil catches the change right before Cmd+N).
            const kPlutil = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:plutil'});
            await fs.writeFile(listenerFile, JSON.stringify({owner: {sessionId: 'old-p', session: {pid: 7}}}));
            await state.accept({
                subscriptionId: 'WAKE_SUB:rotate',
                eventId       : 'session-rotate:MESSAGE:plutil',
                envelope      : rotationEnvelope({eventId: 'session-rotate:MESSAGE:plutil', payload: {...heldEnvelope().payload, receiptMessageId: 'MESSAGE:plutil'}})
            });
            let   step      = 0;
            const plutilRec = rotationReceiver([], {
                appRetryMs: 60_000,
                listenerStateDir,
                dispatch  : async () => {
                    if (++step === 1) return {outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT};
                    await fs.writeFile(listenerFile, JSON.stringify({owner: {sessionId: 'new-p', session: {pid: 9}}}));
                    return {outcome: 'failed', outcomeReason: 'Seat holder changed before the fresh session'}
                }
            });
            await plutilRec.drain();
            await plutilRec.drain();
            expect(await state.read(kPlutil)).toMatchObject({state: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED})
        } finally {
            releaseFirst?.();
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });

    for (const [label, firstLookupMs, typingMs] of [['as it happened', 612, 128], ['the first attempt comes back right after its limit', 305, 219]]) {
        test(`#2621: a second attempt gets its full time limit: ${label}`, async () => {
            const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-timeout-queue-')),
                  listenerFile     = path.join(listenerStateDir, 'neo-opus-ada.json'),
                  wait             = ms => new Promise(resolve => setTimeout(resolve, ms)),
                  route            = {...manifest.routes['WAKE_SUB:rotate'], adapterConfig: {attemptTimeoutMs: 300}};
            let   lookups = 0, typed = 0;

            try {
                await fs.writeFile(listenerFile, JSON.stringify({owner: {sessionId: 'old-session', session: {pid: 7}}}));

                const quick = rotationReceiver([], {
                    appRetryMs: 50, rotationRetryMs: 10, listenerStateDir,
                    manifest  : {schemaVersion: 1, routes: {'WAKE_SUB:rotate': route}},
                    dispatch  : (record, deps) => dispatchLocalWake(record, quietEffects({
                        ...deps,
                        resolveGuiInstancePid: async () => { await wait(++lookups === 1 ? firstLookupMs : 3); return 4242 },
                        spawnAsync           : async () => {
                            typed++;
                            await wait(typingMs);
                            await fs.writeFile(listenerFile, JSON.stringify({owner: {sessionId: 'new-session', session: {pid: 8}}}));
                            return ''
                        }
                    }))
                });

                await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: heldEnvelope(), route});
                await quick.drain();
                await expect.poll(async () => ['pending', 'dispatching'].includes((await state.read(rotationKey)).state), {timeout: 5_000, intervals: [5]}).toBe(false);
                expect({state: (await state.read(rotationKey)).state, typed}).toEqual({state: 'delivered', typed: 1})
            } finally {
                await fs.rm(listenerStateDir, {recursive: true, force: true})
            }
        })
    }

    test('#2621 RA-1: a late success from attempt #1 whose listener claim never updates settles delivered and types one session', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-timeout-noclaim-')),
              listenerFile     = path.join(listenerStateDir, 'neo-opus-ada.json'),
              wait             = ms => new Promise(resolve => setTimeout(resolve, ms)),
              route            = {...manifest.routes['WAKE_SUB:rotate'], adapterConfig: {attemptTimeoutMs: 150}};
        let   typed = 0;

        try {
            await fs.writeFile(listenerFile, JSON.stringify({owner: {sessionId: 'old-session', session: {pid: 7}}}));

            const quick = rotationReceiver([], {
                appRetryMs: 40, rotationRetryMs: 10, listenerStateDir,
                manifest  : {schemaVersion: 1, routes: {'WAKE_SUB:rotate': route}},
                dispatch  : (record, deps) => dispatchLocalWake(record, quietEffects({
                    ...deps,
                    spawnAsync: async () => {
                        typed++;
                        await wait(320);
                        // Listener claim file deliberately never updates (e.g. 10s hook timeout).
                        return ''
                    }
                }))
            });

            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: heldEnvelope(), route});
            await quick.drain();
            await expect.poll(async () => ['pending', 'dispatching'].includes((await state.read(rotationKey)).state), {timeout: 5_000, intervals: [5]}).toBe(false);
            expect(await state.read(rotationKey)).toMatchObject({
                state        : 'delivered',
                outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED
            });
            expect(typed).toBe(1)
        } finally {
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });

    test('#2621 RA-2: same session id with a new PID after a timeout supersedes the rotation instead of claiming delivered', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-timeout-pid-')),
              listenerFile     = path.join(listenerStateDir, 'neo-opus-ada.json'),
              writeHolder      = pid => fs.writeFile(listenerFile, JSON.stringify({owner: {sessionId: 'old-session', session: {pid}}}));

        try {
            await writeHolder(59730);
            const quick = rotationReceiver(
                [{outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT}, 'delivered'],
                {appRetryMs: 60_000, listenerStateDir}
            );

            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:r1', envelope: heldEnvelope()});
            await quick.drain();
            expect(await state.read(rotationKey)).toMatchObject({state: 'pending', attemptTimeoutCount: 1, seatHolder: 'old-session#59730'});

            // App closed, restarted, and a person prompted the restored old session (same sessionId, new PID).
            await writeHolder(61002);
            await quick.drain();

            expect(await state.read(rotationKey)).toMatchObject({
                state        : 'failed',
                outcomeReason: ROTATION_SUPERSEDED
            });
            expect(dispatched).toHaveLength(1)
        } finally {
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });

    test('#2621: hold expired after timeout confirms delivered for a new concrete holder and fails expired for an unchanged old holder', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-timeout-expiry-')),
              listenerFile     = path.join(listenerStateDir, 'neo-opus-ada.json'),
              writeHolder      = sessionId => fs.writeFile(listenerFile, JSON.stringify({owner: {sessionId, session: {pid: 7}}}));

        try {
            // Case A: deferred after timeout, then hold expires while the first attempt finishes -> delivered, zero 2nd dispatch.
            let   offset    = 0;
            const holdUntil = new Date(Date.now() + 2 * ROTATION_MAX_AGE_MS).toISOString(),
                  envA      = rotationEnvelope({eventId: 'session-rotate:MESSAGE:exp-delivered', payload: {...rotationEnvelope().payload, receiptMessageId: 'MESSAGE:exp-delivered', holdUntil}}),
                  keyA      = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: envA.eventId}),
                  recA      = rotationReceiver([{outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT}], {appRetryMs: 60_000, listenerStateDir, clock: () => Date.now() + offset});

            await writeHolder('old-session');
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: envA.eventId, envelope: envA});
            await recA.drain();
            expect(await state.read(keyA)).toMatchObject({state: 'pending', attemptTimeoutCount: 1});

            await writeHolder('new-session-after-hold');
            offset = 3 * ROTATION_MAX_AGE_MS;
            await recA.drain();

            expect(await state.read(keyA)).toMatchObject({state: 'delivered', outcomeReason: ROTATION_TIMEOUT_CONFIRMED_DELIVERED});
            expect(dispatched).toHaveLength(1);

            // Case B: deferred after timeout, then hold expires with unchanged old holder -> failed expired, waited-for carries timeout reason.
            offset = 0;
            const envB = rotationEnvelope({eventId: 'session-rotate:MESSAGE:exp-failed', payload: {...rotationEnvelope().payload, receiptMessageId: 'MESSAGE:exp-failed', holdUntil}}),
                  keyB = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: envB.eventId}),
                  recB = rotationReceiver([{outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT}], {appRetryMs: 60_000, listenerStateDir, clock: () => Date.now() + offset});

            await writeHolder('old-session');
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: envB.eventId, envelope: envB});
            await recB.drain();
            offset = 3 * ROTATION_MAX_AGE_MS;
            await recB.drain();

            const expiredRecord = await state.read(keyB);
            expect(expiredRecord).toMatchObject({state: 'failed', outcomeReason: ROTATION_EXPIRED, deferReason: ROTATION_ATTEMPT_TIMED_OUT});
            expect(readReceiverAnswer(expiredRecord).reason).toBe(`${ROTATION_EXPIRED}, it waited for: ${ROTATION_ATTEMPT_TIMED_OUT}`);
            expect(dispatched).toHaveLength(2)
        } finally {
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });

    test('clean GUI rotation exit confirms new session immediately, during 60s wait, or retries once and fails on second miss', async () => {
        const listenerStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-clean-confirm-')),
              listenerFile     = path.join(listenerStateDir, 'neo-opus-ada.json'),
              writeHolder      = (sessionId, pid = 7) => fs.writeFile(listenerFile, JSON.stringify({owner: {sessionId, session: {pid}}}));

        try {
            // Pure contract check on evaluateCleanRotationExit
            expect(evaluateCleanRotationExit({baseline: null, holder: null})).toEqual({action: 'delivered', outcomeReason: null});
            expect(evaluateCleanRotationExit({baseline: 'old#7', holder: 'new#8'})).toEqual({action: 'delivered', outcomeReason: ROTATION_SESSION_CONFIRMED_DELIVERED});
            expect(evaluateCleanRotationExit({baseline: 'old#7', holder: 'old#7'})).toEqual({action: 'defer', outcomeReason: ROTATION_AWAITING_SESSION_START});
            expect(ROTATION_CONFIRM_WAIT_MS).toBe(60_000);

            // Arm 1 (AC-2): holder changed at once during script execution -> delivered immediately, 1 dispatch.
            await writeHolder('old-1');
            const k1     = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:c1'}),
                  calls1 = [];
            const r1 = rotationReceiver([], {
                listenerStateDir,
                rotationRetryMs: 60_000,
                dispatch       : async record => {
                    calls1.push(record);
                    await writeHolder('new-1', 8);
                    return 'delivered'
                }
            });
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:c1', envelope: rotationEnvelope({eventId: 'session-rotate:MESSAGE:c1', payload: {...heldEnvelope().payload, receiptMessageId: 'MESSAGE:c1'}})});
            await r1.drain();
            expect(calls1).toHaveLength(1);
            expect(await state.read(k1)).toMatchObject({state: 'delivered', outcomeReason: ROTATION_SESSION_CONFIRMED_DELIVERED});

            // Arm 2 (AC-3): holder unchanged on exit, changes during 60s wait -> delivered without second attempt.
            await writeHolder('old-2');
            let   nowMs = Date.now();
            const k2    = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:c2'}),
                  calls2 = [];
            const r2 = rotationReceiver([], {
                listenerStateDir,
                clock                : () => nowMs,
                rotationRetryMs      : 60_000,
                rotationConfirmWaitMs: 60_000,
                dispatch             : async record => { calls2.push(record); return 'delivered' }
            });
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:c2', envelope: rotationEnvelope({eventId: 'session-rotate:MESSAGE:c2', payload: {...heldEnvelope().payload, receiptMessageId: 'MESSAGE:c2'}})});
            await r2.drain();
            expect(await state.read(k2)).toMatchObject({state: 'pending', deferReason: ROTATION_AWAITING_SESSION_START, seatHolder: 'old-2#7'});

            nowMs += 15_000;
            await r2.drain();
            expect(await state.read(k2)).toMatchObject({state: 'pending', deferReason: ROTATION_AWAITING_SESSION_START});
            expect(calls2).toHaveLength(1);

            await writeHolder('new-2', 9);
            nowMs += 5_000;
            await r2.drain();
            expect(calls2).toHaveLength(1);
            expect(await state.read(k2)).toMatchObject({state: 'delivered', outcomeReason: ROTATION_SESSION_CONFIRMED_DELIVERED});

            // Arm 3 (AC-1): holder unchanged across 60s -> retries once inside hold -> second miss fails ROTATION_SESSION_NOT_STARTED.
            await writeHolder('old-3');
            let   now3 = Date.now();
            const k3   = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:c3'}),
                  calls3 = [];
            const r3 = rotationReceiver([], {
                listenerStateDir,
                clock                : () => now3,
                rotationRetryMs      : 60_000,
                rotationConfirmWaitMs: 60_000,
                dispatch             : async record => { calls3.push(record); return 'delivered' }
            });
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:c3', envelope: rotationEnvelope({eventId: 'session-rotate:MESSAGE:c3', payload: {...heldEnvelope().payload, receiptMessageId: 'MESSAGE:c3'}})});
            await r3.drain();
            expect(calls3).toHaveLength(1);
            expect(await state.read(k3)).toMatchObject({state: 'pending', deferReason: ROTATION_AWAITING_SESSION_START});

            now3 += 59_000;
            await r3.drain();
            expect(calls3).toHaveLength(1);

            // At 60s, second attempt dispatches cleanly and enters a second confirmation wait.
            now3 += 1_000;
            await r3.drain();
            expect(calls3).toHaveLength(2);
            expect(await state.read(k3)).toMatchObject({
                state                : 'pending',
                deferReason          : ROTATION_AWAITING_SESSION_START,
                sessionStartMissCount: 1
            });

            // Second miss after 60s terminates failed (plane closes receipt on next run, zero 3rd dispatch).
            now3 += 60_000;
            await r3.drain();
            expect(calls3).toHaveLength(2);
            const failedRec = await state.read(k3);
            expect(failedRec).toMatchObject({state: 'failed', outcomeReason: ROTATION_SESSION_NOT_STARTED});
            expect(readReceiverAnswer(failedRec)).toMatchObject({answer: 'ended', state: 'failed', reason: ROTATION_SESSION_NOT_STARTED});

            // Shared budget with timeout retry: after 1 timeout retry, a clean-exit miss ends failed with zero 3rd attempt.
            await writeHolder('old-4');
            let   now4 = Date.now(), step4 = 0;
            const k4   = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:c4'}),
                  calls4 = [];
            const r4 = rotationReceiver([], {
                listenerStateDir,
                clock                : () => now4,
                appRetryMs           : 60_000,
                rotationRetryMs      : 60_000,
                rotationConfirmWaitMs: 60_000,
                dispatch             : async record => {
                    calls4.push(record);
                    return ++step4 === 1 ? {outcome: 'unknown', outcomeReason: ROTATION_ATTEMPT_TIMED_OUT} : 'delivered'
                }
            });
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:c4', envelope: rotationEnvelope({eventId: 'session-rotate:MESSAGE:c4', payload: {...heldEnvelope().payload, receiptMessageId: 'MESSAGE:c4'}})});
            await r4.drain();
            expect(calls4).toHaveLength(1);
            await r4.drain();
            expect(calls4).toHaveLength(2);
            expect(await state.read(k4)).toMatchObject({state: 'pending', deferReason: ROTATION_AWAITING_SESSION_START, attemptTimeoutCount: 1});
            now4 += 60_000;
            await r4.drain();
            expect(calls4).toHaveLength(2);
            expect(await state.read(k4)).toMatchObject({state: 'failed', outcomeReason: ROTATION_SESSION_NOT_STARTED});

            // Postponed retry arm: clean-exit attempt 1 misses 60s, attempt 2 defers (`human-input-active`),
            // then a new session takes the seat -> resolves `delivered` rather than `failed` (`session-rotate-superseded`).
            await writeHolder('old-6');
            let   now6   = Date.now(), step6 = 0;
            const k6     = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:c6'}),
                  calls6 = [];
            const r6 = rotationReceiver([], {
                listenerStateDir,
                clock                : () => now6,
                rotationRetryMs      : 60_000,
                rotationConfirmWaitMs: 60_000,
                dispatch             : async record => {
                    calls6.push(record);
                    return ++step6 === 1 ? 'delivered' : {outcome: 'deferred', outcomeReason: 'human-input-active'}
                }
            });
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:c6', envelope: rotationEnvelope({eventId: 'session-rotate:MESSAGE:c6', payload: {...heldEnvelope().payload, receiptMessageId: 'MESSAGE:c6'}})});
            await r6.drain();
            expect(calls6).toHaveLength(1);
            expect(await state.read(k6)).toMatchObject({state: 'pending', deferReason: ROTATION_AWAITING_SESSION_START});

            now6 += 60_000;
            await r6.drain();
            expect(calls6).toHaveLength(2);
            expect(await state.read(k6)).toMatchObject({state: 'pending', deferReason: 'human-input-active', sessionStartMissCount: 1});

            await writeHolder('new-6', 11);
            now6 += 5_000;
            await r6.drain();
            expect(calls6).toHaveLength(2);
            const lateDelivered = await state.read(k6);
            expect(lateDelivered).toMatchObject({state: 'delivered', outcomeReason: ROTATION_SESSION_CONFIRMED_DELIVERED});
            expect(readReceiverAnswer(lateDelivered)).toMatchObject({answer: 'delivered', state: 'delivered'});

            // Arm 4 (AC-4): no holder record -> clean exit finishes delivered immediately (ends as today).
            await fs.unlink(listenerFile);
            const k5     = getWakeRecordKey({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:c5'}),
                  calls5 = [];
            const r5 = rotationReceiver([], {
                listenerStateDir,
                rotationRetryMs: 60_000,
                dispatch       : async record => { calls5.push(record); return 'delivered' }
            });
            await state.accept({subscriptionId: 'WAKE_SUB:rotate', eventId: 'session-rotate:MESSAGE:c5', envelope: rotationEnvelope({eventId: 'session-rotate:MESSAGE:c5', payload: {...heldEnvelope().payload, receiptMessageId: 'MESSAGE:c5'}})});
            await r5.drain();
            expect(calls5).toHaveLength(1);
            expect(await state.read(k5)).toMatchObject({state: 'delivered'});

            // Arm 5 (AC-5): AppleScript draft restore never pastes a draft equal to the rotation's own prompt back into the composer.
            const rotArgs = buildOsascriptArgs({appName: 'Claude', digest: 'Sunset prompt', freshSessionShortcut: 'n', instancePid: 4242});
            expect(rotArgs).toContain('  if userInput is not "" and userInput is not wakePayload then')
        } finally {
            await fs.rm(listenerStateDir, {recursive: true, force: true})
        }
    });
});

test.describe('ai/daemons/wake/sessionRotation — the manifest loader', () => {
    const route = overrides => ({
        signingKey           : 'd'.repeat(64),
        agentIdentity        : '@neo-opus-ada',
        admits               : SESSION_ROTATE_EVENT_TYPE,
        harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', addressType: 'userDataDir', instanceAddress: '/seats/ada'},
        adapterConfig        : {attemptTimeoutMs: 100},
        ...overrides
    });

    const load = async routeEntry => {
        const dir          = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rotation-manifest-')),
              manifestPath = path.join(dir, 'routes.json');

        try {
            await fs.writeFile(manifestPath, JSON.stringify({schemaVersion: 1, routes: {'WAKE_SUB:rotate': routeEntry}}), {mode: 0o600});
            return await loadWakeReceiverManifest(manifestPath)
        } finally {
            await fs.rm(dir, {recursive: true, force: true})
        }
    };

    test('a rotation route loads only on instance-addressed osascript or host-admitted antigravity primary-session', async () => {
        const agyHome  = '/agents/neo-gemini-maryam/harness/antigravity';
        const agyRoute = (configOverrides = {}) => route({
            agentIdentity        : '@neo-gemini-maryam',
            harnessTargetMetadata: {adapter: 'primary-session', addressType: 'userDataDir', instanceAddress: agyHome},
            adapterConfig        : {
                attemptTimeoutMs: 30_000,
                primarySession  : {
                    agentId     : 'neo-gemini-maryam',
                    family      : 'antigravity',
                    instanceHome: agyHome,
                    appBundle   : '/opt/generation/Antigravity.app',
                    projectId   : '961a1461-1264-4cd1-84ea-0102a3fdbb9c',
                    projectRoot : '/agents/neo-gemini-maryam/neomjs/neo',
                    ...configOverrides
                }
            }
        });

        await expect(load(route())).resolves.toMatchObject({schemaVersion: 1});
        await expect(load(agyRoute())).resolves.toMatchObject({schemaVersion: 1});
        await expect(load(agyRoute({projectId: undefined}))).rejects.toThrow('invalid primary-session admission');
        await expect(load(agyRoute({projectRoot: undefined}))).rejects.toThrow('invalid primary-session admission');
        await expect(load(route({
            agentIdentity        : '@neo-gpt-euclid',
            harnessTargetMetadata: {adapter: 'primary-session', addressType: 'userDataDir', instanceAddress: '/agents/neo-gpt-euclid/harness/codex-desktop/electron-profile'},
            adapterConfig        : {
                attemptTimeoutMs: 30_000,
                primarySession  : {
                    agentId     : 'neo-gpt-euclid',
                    family      : 'codex-desktop',
                    instanceHome: '/agents/neo-gpt-euclid/harness/codex-desktop',
                    appBundle   : '/opt/generation/Codex.app'
                }
            }
        }))).rejects.toThrow('invalid primary-session admission');
        await expect(load(route({harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude'}})))
            .rejects.toThrow('only on an instance-addressed osascript or antigravity primary-session route');
        await expect(load(route({harnessTargetMetadata: {adapter: 'tmux', tmuxSession: 'seat'}})))
            .rejects.toThrow('only on an instance-addressed osascript or antigravity primary-session route');
        await expect(load(route({admits: 'session/clear'}))).rejects.toThrow('unsupported envelope type')
    });
});
