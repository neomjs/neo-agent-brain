/**
 * @module ai/daemons/wake/systemEventsRecovery
 * @summary Host-side diagnosis, bounded single-recycle actuator, and durable receipt store for a
 * stuck macOS `System Events` process on the `osascript` wake/rotation path.
 *
 * When LaunchServices still holds a recycled PID for a dead process, a newly spawned `System Events`
 * fails check-in, stays suspended (`ps` state `T`) and unregistered (`lsappinfo` returns no entry),
 * and answers every Apple Event with `-600` (`Application isn't running`). This module keeps all
 * probes strictly read-only and Apple-Event-free (`pgrep`, `ps`, `lsappinfo`), enforces one bounded
 * `SIGKILL` per window persisted in the receiver's `stateDir` (one bounded action per diagnosis with
 * a persisted anti-thrash cap), and records both the recycle action and its post-relaunch receipt.
 *
 * Graphless and SQLite-free so the host receiver dependency closure stays minimal.
 *
 * @see ai/daemons/wake/localWakeAdapters.mjs
 * @see ai/daemons/wake/sessionRotation.mjs
 * @see ai/daemons/wake/receiver.mjs
 */
import fs                from 'node:fs/promises';
import path              from 'node:path';
import {spawnSync}       from 'node:child_process';
import {writeFileAtomic} from '../../services/shared/atomicFileWrite.mjs';
import {
    SYSTEM_EVENTS_RECYCLED,
    SYSTEM_EVENTS_UNAVAILABLE
} from './sessionRotation.mjs';

/**
 * @summary Minimum interval between two autonomous `System Events` recycles on one host.
 * One recycle per window prevents thrashing when LaunchServices keeps refusing check-ins.
 * @type {Number}
 */
export const SYSTEM_EVENTS_RECYCLE_WINDOW_MS = 10 * 60 * 1000;

/**
 * @summary Durable JSON file in the receiver's `stateDir` holding the persisted anti-thrash cap,
 * last recycle action, and relaunch registration receipt. Sits in `stateDir` (outside `records/`),
 * so record scanners never confuse it with a wake record.
 * @type {String}
 */
export const SYSTEM_EVENTS_RECOVERY_STATE_FILE = 'system-events-recovery.json';

const PROBE_TIMEOUT_MS         = 2000;
const SYSTEM_EVENTS_APP_BUNDLE = 'com.apple.systemevents';
const SYSTEM_EVENTS_PROC_NAME  = 'System Events';

/**
 * @summary Probes `System Events` process presence, kernel state, and LaunchServices registration
 * using read-only OS utilities that send zero Apple Events.
 *
 * A `System Events` PID is classified as **stuck** only when:
 * - its kernel `ps` state starts with `T` (stopped/suspended), OR
 * - `lsappinfo` succeeded cleanly (`status === 0`) and did not report that PID as registered for
 *   `com.apple.systemevents`.
 *
 * When `lsappinfo` itself is unreadable (non-zero exit, signal, or spawn error) and the running
 * process is not in state `T`, the probe returns `unreadable` rather than guessing `stuck`, so a
 * healthy `System Events` is never killed on a broken probe.
 *
 * @param {Object} [options]
 * @param {String} [options.platform=process.platform]
 * @param {Function} [options.spawnSyncFn=spawnSync] Child-process seam for tests.
 * @returns {{
 *   status: 'healthy'|'stuck'|'absent'|'unreadable'|'unsupported',
 *   pids: Number[],
 *   states: Object<String, String|null>,
 *   registrationReadable: Boolean,
 *   registeredPid: Number|null,
 *   stuckPids: Number[]
 * }}
 */
export function readSystemEventsHostState({platform = process.platform, spawnSyncFn = spawnSync} = {}) {
    if (platform !== 'darwin') {
        return {
            status              : 'unsupported',
            pids                : [],
            states              : {},
            registrationReadable: false,
            registeredPid       : null,
            stuckPids           : []
        };
    }

    const pgrepResult = spawnSyncFn('pgrep', ['-x', SYSTEM_EVENTS_PROC_NAME], {
        encoding: 'utf8',
        timeout : PROBE_TIMEOUT_MS
    });

    if (!pgrepResult || pgrepResult.error || pgrepResult.signal) {
        return {
            status              : 'unreadable',
            pids                : [],
            states              : {},
            registrationReadable: false,
            registeredPid       : null,
            stuckPids           : []
        };
    }

    if (pgrepResult.status === 1) {
        return {
            status              : 'absent',
            pids                : [],
            states              : {},
            registrationReadable: false,
            registeredPid       : null,
            stuckPids           : []
        };
    }

    if (pgrepResult.status !== 0) {
        return {
            status              : 'unreadable',
            pids                : [],
            states              : {},
            registrationReadable: false,
            registeredPid       : null,
            stuckPids           : []
        };
    }

    const pids = String(pgrepResult.stdout || '')
        .split(/\r?\n/)
        .map(line => Number.parseInt(line.trim(), 10))
        .filter(pid => Number.isInteger(pid) && pid > 0);

    if (pids.length === 0) {
        return {
            status              : 'absent',
            pids                : [],
            states              : {},
            registrationReadable: false,
            registeredPid       : null,
            stuckPids           : []
        };
    }

    const states = {};
    for (const pid of pids) {
        const psResult = spawnSyncFn('ps', ['-o', 'stat=', '-p', String(pid)], {
            encoding: 'utf8',
            timeout : PROBE_TIMEOUT_MS
        });

        if (psResult && !psResult.error && !psResult.signal && psResult.status === 0) {
            const stat = String(psResult.stdout || '').trim();
            states[pid] = stat.length > 0 ? stat : null;
        } else {
            states[pid] = null;
        }
    }

    const lsResult             = spawnSyncFn('lsappinfo', ['info', '-only', 'pid', '-app', SYSTEM_EVENTS_APP_BUNDLE], {
        encoding: 'utf8',
        timeout : PROBE_TIMEOUT_MS
    });
    const registrationReadable = Boolean(lsResult && !lsResult.error && !lsResult.signal && lsResult.status === 0);
    const pidMatch             = registrationReadable ? /\bpid\s*=\s*(\d+)/.exec(String(lsResult.stdout || '')) : null;
    const registeredPid        = pidMatch ? Number.parseInt(pidMatch[1], 10) : null;

    const stuckPids = pids.filter(pid => {
        const isStopped      = typeof states[pid] === 'string' && states[pid].startsWith('T');
        const isUnregistered = registrationReadable && registeredPid !== pid;
        return isStopped || isUnregistered;
    });

    const status = stuckPids.length > 0
        ? 'stuck'
        : (registrationReadable ? 'healthy' : 'unreadable');

    return {
        status,
        pids,
        states,
        registrationReadable,
        registeredPid,
        stuckPids
    };
}

/**
 * @summary Reads the persisted `System Events` recovery record from `stateDir`, or `null` when absent.
 * @param {Object} options
 * @param {String|null|undefined} options.stateDir Receiver state directory.
 * @param {Object} [options.fsModule=fs] Async fs surface.
 * @returns {Promise<Object|null>}
 */
export async function readSystemEventsRecoveryState({stateDir, fsModule = fs} = {}) {
    if (!stateDir) return null;

    const filePath = path.join(stateDir, SYSTEM_EVENTS_RECOVERY_STATE_FILE);

    try {
        return JSON.parse(await fsModule.readFile(filePath, 'utf8'));
    } catch {
        return null;
    }
}

/**
 * @summary Atomically persists the `System Events` recovery record into `stateDir` (`0600`).
 * @param {Object} options
 * @param {String} options.stateDir Receiver state directory.
 * @param {Object} options.record Serializable action/cap/receipt record.
 * @param {Object} [options.fsModule=fs] Async fs surface.
 * @returns {Promise<String>} Path written.
 */
export async function writeSystemEventsRecoveryState({stateDir, record, fsModule = fs}) {
    const filePath = path.join(stateDir, SYSTEM_EVENTS_RECOVERY_STATE_FILE);

    return writeFileAtomic(filePath, JSON.stringify(record, null, 2) + '\n', {
        fsModule,
        mode: 0o600
    });
}

/**
 * @summary Sends a signal to a host process id, treating `ESRCH` (already exited) as benign.
 * @param {Number} pid
 * @param {String} signal
 * @param {Function} [killFn=process.kill]
 * @returns {{pid: Number, signal: String, ok: Boolean, code?: String}}
 * @private
 */
function signalPid(pid, signal, killFn = process.kill) {
    try {
        killFn(pid, signal);
        return {pid, signal, ok: true};
    } catch (error) {
        if (error?.code === 'ESRCH') {
            return {pid, signal, ok: true, code: 'ESRCH'};
        }
        return {pid, signal, ok: false, code: String(error?.code || error?.message || 'kill-error')};
    }
}

/**
 * @summary Evaluates a pre-activation `System Events` failure, recycles a stuck process at most
 * once per persisted window, records the action/receipt, and returns the structured adapter outcome.
 *
 * Never leaks raw AppleScript stderr into `outcomeReason`.
 *
 * @param {Object} options
 * @param {Object} options.effects Injected host effect surface (`platform`, `spawnSyncFn`, `killPid`, `now`, `log`, `recoveryFs`).
 * @param {String} options.reason Raw script error naming the before-activation phase.
 * @param {String|null|undefined} options.stateDir Receiver state directory holding the persisted cap.
 * @param {String} options.subscriptionId Subscription id for structured logs.
 * @param {Number} [options.windowMs=SYSTEM_EVENTS_RECYCLE_WINDOW_MS] Anti-thrash recycle window.
 * @returns {Promise<{
 *   action: 'recycled'|'cap-exhausted'|'none'|'no-state-dir',
 *   capExhausted: Boolean,
 *   host: Object,
 *   record?: Object|null,
 *   outcome: {outcome: 'deferred'|'failed', outcomeReason: String}
 * }>}
 */
export async function recoverStuckSystemEvents({
    effects,
    reason,
    stateDir,
    subscriptionId,
    windowMs = SYSTEM_EVENTS_RECYCLE_WINDOW_MS
}) {
    const nowFn     = effects.now || Date.now;
    const nowMs     = nowFn();
    const nowIso    = new Date(nowMs).toISOString();
    const fsModule  = effects.recoveryFs || fs;
    const probeFn   = effects.readSystemEventsHostState || readSystemEventsHostState;
    const host      = probeFn({platform: effects.platform, spawnSyncFn: effects.spawnSyncFn});
    const existing  = await readSystemEventsRecoveryState({stateDir, fsModule});
    const insideCap = Boolean(
        existing &&
        Number.isFinite(existing.lastRecycledAtMs) &&
        nowMs - existing.lastRecycledAtMs < windowMs
    );

    if (host.status !== 'stuck') {
        if (stateDir && existing?.receipt?.status === 'pending-relaunch') {
            const receiptStatus = host.registeredPid !== null ? 'relaunch-registered' : 'relaunch-unregistered';
            const updated       = {
                ...existing,
                receipt: {
                    status       : receiptStatus,
                    observedAt   : nowIso,
                    registeredPid: host.registeredPid,
                    pids         : host.pids,
                    states       : host.states
                }
            };
            await writeSystemEventsRecoveryState({stateDir, record: updated, fsModule});
            effects.log?.warn?.(
                `[Wake Receiver] System Events recycle receipt for ${subscriptionId}: ` +
                `${receiptStatus} (registeredPid=${host.registeredPid ?? 'none'}, host=${host.status})`
            );
        }

        effects.log?.warn?.(
            `[Wake Receiver] ${SYSTEM_EVENTS_UNAVAILABLE} (before activation) for ${subscriptionId}: ` +
            `host=${host.status} (pids=${host.pids.join(',') || 'none'}, registeredPid=${host.registeredPid ?? 'none'}); no recycle`
        );

        return {
            action      : 'none',
            capExhausted: false,
            host,
            record      : existing,
            outcome     : {outcome: 'failed', outcomeReason: SYSTEM_EVENTS_UNAVAILABLE}
        };
    }

    if (insideCap) {
        const receiptStatus = host.registeredPid !== null ? 'relaunch-registered' : 'relaunch-unregistered';
        const updated       = {
            ...existing,
            capSuppressedCount: (existing.capSuppressedCount || 0) + 1,
            lastSuppressedAt  : nowIso,
            receipt           : {
                status       : receiptStatus,
                observedAt   : nowIso,
                registeredPid: host.registeredPid,
                pids         : host.pids,
                states       : host.states
            }
        };

        if (stateDir) {
            await writeSystemEventsRecoveryState({stateDir, record: updated, fsModule});
        }

        effects.log?.error?.(
            `[Wake Receiver] ${SYSTEM_EVENTS_UNAVAILABLE} (before activation) for ${subscriptionId}: ` +
            `stuck pid(s) ${host.stuckPids.join(',')} suppressed by recycle cap ` +
            `(last recycled ${existing.lastRecycledAt}, receipt=${receiptStatus})`
        );

        return {
            action      : 'cap-exhausted',
            capExhausted: true,
            host,
            record      : updated,
            outcome     : {outcome: 'failed', outcomeReason: SYSTEM_EVENTS_UNAVAILABLE}
        };
    }

    if (!stateDir) {
        effects.log?.warn?.(
            `[Wake Receiver] ${SYSTEM_EVENTS_UNAVAILABLE} (before activation) for ${subscriptionId}: ` +
            `stuck pid(s) ${host.stuckPids.join(',')} detected without stateDir for persisted recycle cap; refusing unpersisted recycle`
        );

        return {
            action      : 'no-state-dir',
            capExhausted: false,
            host,
            record      : null,
            outcome     : {outcome: 'failed', outcomeReason: SYSTEM_EVENTS_UNAVAILABLE}
        };
    }

    const killFn      = effects.killPid || process.kill;
    const killResults = host.stuckPids.map(pid => signalPid(pid, 'SIGKILL', killFn));
    const killedPids  = killResults.filter(item => item.ok).map(item => item.pid);
    const record      = {
        schemaVersion   : 1,
        lastRecycledAt  : nowIso,
        lastRecycledAtMs: nowMs,
        windowMs,
        action          : {
            signal             : 'SIGKILL',
            killedPids,
            killResults,
            observedPids       : host.pids,
            observedStates     : host.states,
            registeredPidBefore: host.registeredPid,
            phase              : 'before activation',
            subscriptionId,
            triggerReason      : String(reason || '').slice(0, 240)
        },
        receipt: {
            status       : killedPids.length > 0 ? 'pending-relaunch' : 'kill-failed',
            observedAt   : killedPids.length > 0 ? null : nowIso,
            registeredPid: null,
            pids         : [],
            states       : {}
        }
    };

    await writeSystemEventsRecoveryState({stateDir, record, fsModule});

    if (killedPids.length === 0) {
        effects.log?.error?.(
            `[Wake Receiver] ${SYSTEM_EVENTS_UNAVAILABLE} (before activation) for ${subscriptionId}: ` +
            `SIGKILL failed for stuck System Events pid(s) ${host.stuckPids.join(',')}`
        );

        return {
            action      : 'none',
            capExhausted: false,
            host,
            record,
            outcome     : {outcome: 'failed', outcomeReason: SYSTEM_EVENTS_UNAVAILABLE}
        };
    }

    effects.log?.warn?.(
        `[Wake Receiver] System Events recycled (before activation) for ${subscriptionId}: ` +
        `sent SIGKILL to stuck pid(s) ${killedPids.join(',')} ` +
        `(states=${JSON.stringify(host.states)}, registeredPid=${host.registeredPid ?? 'none'}); awaiting relaunch on retry`
    );

    return {
        action      : 'recycled',
        capExhausted: false,
        host,
        record,
        outcome     : {outcome: 'deferred', outcomeReason: SYSTEM_EVENTS_RECYCLED}
    };
}

/**
 * @summary Reconciles an open `pending-relaunch` recovery receipt after a subsequent Apple Event
 * succeeds, confirming via read-only `lsappinfo`/`pgrep`/`ps` whether the relaunched `System Events`
 * registered cleanly. Fast no-op when no pending receipt exists.
 *
 * @param {Object} options
 * @param {Object} options.effects Injected host effect surface.
 * @param {String|null|undefined} options.stateDir Receiver state directory.
 * @param {String} options.subscriptionId Subscription id for structured logs.
 * @returns {Promise<Object|null>} Updated recovery record, or `null` when nothing was pending.
 */
export async function reconcileSystemEventsRelaunchReceipt({effects, stateDir, subscriptionId}) {
    if (!stateDir) return null;

    const fsModule = effects.recoveryFs || fs;
    const existing = await readSystemEventsRecoveryState({stateDir, fsModule});

    if (existing?.receipt?.status !== 'pending-relaunch') return null;

    const nowFn         = effects.now || Date.now;
    const nowIso        = new Date(nowFn()).toISOString();
    const probeFn       = effects.readSystemEventsHostState || readSystemEventsHostState;
    const host          = probeFn({platform: effects.platform, spawnSyncFn: effects.spawnSyncFn});
    const receiptStatus = host.registeredPid !== null ? 'relaunch-registered' : 'relaunch-unregistered';
    const updated       = {
        ...existing,
        receipt: {
            status       : receiptStatus,
            observedAt   : nowIso,
            registeredPid: host.registeredPid,
            pids         : host.pids,
            states       : host.states
        }
    };

    await writeSystemEventsRecoveryState({stateDir, record: updated, fsModule});
    effects.log?.log?.(
        `[Wake Receiver] System Events recycle receipt for ${subscriptionId}: ` +
        `${receiptStatus} (registeredPid=${host.registeredPid ?? 'none'}, pids=${host.pids.join(',') || 'none'})`
    );

    return updated;
}
