import {spawnSync}           from 'node:child_process';
import {WAKE_RECEIVER_LABEL} from '../../services/fleet/wakeReceiverPlist.mjs';

/**
 * @module ai/daemons/wake/wakeReceiverHostActuator
 * @summary Graphless, read-only PID discovery and bounded `SIGKILL` relaunch seam for a deadlocked
 * host wake receiver (`com.neomjs.agent-os-wake`, Class 1 `uv__threadpool_cleanup` recovery).
 *
 * Keeps host process signaling cleanly separated from Memory Core graph state and AiConfig so unit
 * specs inject deterministic `spawnSyncFn` / `killPidFn` doubles without touching real host processes.
 * Sending `SIGKILL` bypasses Node/libuv's `uv__threadpool_cleanup` shutdown deadlock so macOS
 * `launchd` (`KeepAlive: true`) respawns a fresh process. Never reports `dispatch-restored`: the
 * caller must observe a real `delivered` dispatch from the respawned receiver.
 */

const PROBE_TIMEOUT_MS = 2000;

/**
 * @summary Resolves the active PID of the launchd-supervised wake receiver without mutating host state.
 * @param {Object} [options]
 * @param {String} [options.label=WAKE_RECEIVER_LABEL] LaunchAgent label.
 * @param {String} [options.platform=process.platform] Host platform (`darwin` required for launchd).
 * @param {Function} [options.spawnSyncFn=spawnSync] Injectable child-process seam.
 * @returns {{status: 'running'|'stopped'|'unreadable'|'unsupported', pid: Number|null, source: String|null}}
 */
export function resolveWakeReceiverPid({
    label       = WAKE_RECEIVER_LABEL,
    platform    = process.platform,
    spawnSyncFn = spawnSync
} = {}) {
    if (platform !== 'darwin') {
        return {status: 'unsupported', pid: null, source: null};
    }

    const launchctl = spawnSyncFn('launchctl', ['list', label], {
        encoding: 'utf8',
        timeout : PROBE_TIMEOUT_MS
    });

    if (launchctl && !launchctl.error && !launchctl.signal && launchctl.status === 0) {
        const
            stdout   = String(launchctl.stdout || ''),
            pidMatch = /"PID"\s*=\s*(\d+)\s*;/i.exec(stdout) || /\bpid\s*=\s*(\d+)/i.exec(stdout);

        if (pidMatch) {
            const pid = Number.parseInt(pidMatch[1], 10);

            if (Number.isInteger(pid) && pid > 0) {
                return {status: 'running', pid, source: 'launchctl'};
            }
        }

        return {status: 'stopped', pid: null, source: 'launchctl'};
    }

    const pgrep = spawnSyncFn('pgrep', ['-f', 'ai/daemons/wake/receiver.mjs'], {
        encoding: 'utf8',
        timeout : PROBE_TIMEOUT_MS
    });

    if (!pgrep || pgrep.error || pgrep.signal) {
        return {status: 'unreadable', pid: null, source: null};
    }

    if (pgrep.status === 1) {
        return {status: 'stopped', pid: null, source: 'pgrep'};
    }

    if (pgrep.status !== 0) {
        return {status: 'unreadable', pid: null, source: null};
    }

    const pids = String(pgrep.stdout || '')
        .split(/\r?\n/)
        .map(line => Number.parseInt(line.trim(), 10))
        .filter(pid => Number.isInteger(pid) && pid > 0);

    return pids.length > 0
        ? {status: 'running', pid: pids[0], source: 'pgrep'}
        : {status: 'stopped', pid: null, source: 'pgrep'};
}

/**
 * @summary Sends one bounded `SIGKILL` to a deadlocked wake receiver PID so `launchd` respawns it.
 *
 * Treats `ESRCH` (already exited between probe and kill) as benign (`ok: true, code: 'ESRCH'`).
 * Refuses to kill without a resolved positive integer PID.
 *
 * @param {Object} [options]
 * @param {Number|null} [options.pid=null] Explicit PID; when omitted, resolved via {@link resolveWakeReceiverPid}.
 * @param {String} [options.label=WAKE_RECEIVER_LABEL] LaunchAgent label.
 * @param {String} [options.platform=process.platform] Host platform.
 * @param {Function} [options.spawnSyncFn=spawnSync] Injectable probe seam.
 * @param {Function} [options.killPidFn=process.kill] Injectable signal seam.
 * @returns {{ok: Boolean, pid: Number|null, signal: 'SIGKILL', code?: String, reason?: String}}
 */
export function relaunchDeadlockedWakeReceiver({
    pid         = null,
    label       = WAKE_RECEIVER_LABEL,
    platform    = process.platform,
    spawnSyncFn = spawnSync,
    killPidFn   = process.kill
} = {}) {
    let targetPid = pid;

    if (!Number.isInteger(targetPid) || targetPid <= 0) {
        const probe = resolveWakeReceiverPid({label, platform, spawnSyncFn});

        if (probe.status !== 'running' || !Number.isInteger(probe.pid) || probe.pid <= 0) {
            return {
                ok    : false,
                pid   : null,
                signal: 'SIGKILL',
                reason: `receiver-pid-${probe.status}`
            };
        }

        targetPid = probe.pid;
    }

    try {
        killPidFn(targetPid, 'SIGKILL');
        return {ok: true, pid: targetPid, signal: 'SIGKILL'};
    } catch (error) {
        if (error?.code === 'ESRCH') {
            return {ok: true, pid: targetPid, signal: 'SIGKILL', code: 'ESRCH'};
        }

        return {
            ok    : false,
            pid   : targetPid,
            signal: 'SIGKILL',
            code  : String(error?.code || error?.message || 'kill-error'),
            reason: 'sigkill-failed'
        };
    }
}
