/**
 * @module ai/daemons/embed/drainLock
 * @summary Per-WAL-directory drain lock — the sole-drainer invariant, mechanically enforced.
 *
 * This module is now a THIN SPECIALIZATION of the shared file-lease core
 * (`ai/daemons/shared/fileLease.mjs`), keeping its original public API
 * (`acquireDrainLock`, `DrainLockHeldError`, `DRAIN_LOCK_FILENAME`) byte-compatible so the embed
 * daemon, the message drain wrapper, and the memory-core server's in-process loop consume it
 * unchanged.
 *
 * The drain lock combines boot identity with PID-liveness. Its two mutually-exclusive hosts (the
 * orchestrator-supervised embed daemon and the in-process drain loop) are same-namespace processes
 * within one boot, so `process.kill(pid, 0)` remains the live-holder probe there. The lock file can
 * outlive a Docker container, however, and every replacement container starts its server as PID 1.
 * `bootId` plus a legacy same-PID/process-start fallback distinguish that dead epoch before the PID
 * probe. Cross-namespace liveness (host vs Docker container, where pid probes are blind) remains
 * the authority lease's TTL strategy — same core, different injected `isHeldFresh`; see the core
 * module's JSDoc.
 */

import os from 'node:os';

import {
    acquireFileLease,
    CURRENT_PROCESS_STARTED_AT,
    FileLeaseHeldError,
    isPidAlive,
    isSameNamespaceEpochFresh
} from '../shared/fileLease.mjs';

/**
 * Lock file name placed inside the WAL directory.
 * @type {String}
 */
export const DRAIN_LOCK_FILENAME = '.drain-lock';

const DEFAULT_LOCK_LABEL = 'WAL';
const DEFAULT_REMEDIATION =
    'Disable one drain host for this deployment — the embed daemon OR memoryWal.inProcessDrain.';

/**
 * @summary Error thrown when the drain lock is already held by a DIFFERENT live host. Carries the
 * holder descriptor so the caller can fail loud with an actionable, holder-naming message.
 */
export class DrainLockHeldError extends Error {
    constructor({lockPath, holder, requester, lockLabel = DEFAULT_LOCK_LABEL, remediation = DEFAULT_REMEDIATION}) {
        const who = holder
            ? `${holder.owner} pid ${holder.pid} (since ${holder.startedAt})`
            : 'an unknown live process';

        super(`${lockLabel} drain lock ${lockPath} is held by ${who}; ${requester.owner} pid ${requester.pid} ` +
            'refuses to start a second drain loop on the same WAL directory (sole-drainer invariant). ' +
            remediation);

        this.name      = 'DrainLockHeldError';
        this.code      = 'DRAIN_LOCK_HELD';
        this.lockPath  = lockPath;
        this.holder    = holder;
        this.requester = requester;
    }
}

/**
 * @summary Atomically claims the drain lock for a WAL directory, enforcing single-host drain.
 * Specialization of {@link acquireFileLease} with the WAL filename, drain-specific refusal text,
 * and boot/process-epoch-aware same-namespace PID-liveness.
 *
 * @param {Object}   options
 * @param {String}   options.dir       WAL directory (the resolved `memoryWal.dir` leaf).
 * @param {String}   options.owner     Host kind for diagnostics: `'daemon'` | `'in-process'`.
 * @param {Number}   [options.pid]     Owning pid (defaults to `process.pid`).
 * @param {Function} [options.now]     Clock (epoch ms) for `startedAt`. Defaults to `Date.now`.
 * @param {String}   [options.bootId]  Boot discriminator. Defaults to `os.hostname()`.
 * @param {Number}   [options.currentProcessStartedAt] Current process start in epoch ms.
 * @param {Object}   [options.fs]      Filesystem impl (injected for specs). Defaults to `fs-extra`.
 * @param {Function} [options.isAlive] Liveness probe `(pid) => boolean`. Defaults to a `process.kill` probe.
 * @param {Function} [options.log]     `(level, message)` sink. Defaults to a no-op.
 * @param {String}   [options.lockLabel] Human label for log/error lines.
 * @param {String}   [options.remediation] Operator guidance appended to the refusal.
 * @returns {{lockPath: String, pid: Number, owner: String, pulse: Function, release: Function}}
 * @throws {DrainLockHeldError} When a different live host already holds the lock.
 */
export function acquireDrainLock({
    dir,
    owner,
    pid        = process.pid,
    now        = Date.now,
    bootId     = os.hostname(),
    currentProcessStartedAt = CURRENT_PROCESS_STARTED_AT,
    fs: fsImpl,
    isAlive    = isPidAlive,
    log        = () => {},
    lockLabel  = DEFAULT_LOCK_LABEL,
    remediation = DEFAULT_REMEDIATION
} = {}) {
    return acquireFileLease({
        dir,
        filename   : DRAIN_LOCK_FILENAME,
        owner,
        pid,
        now,
        fields     : {bootId},
        fs         : fsImpl,
        log,
        isHeldFresh: ({holder, now: currentTime}) => isSameNamespaceEpochFresh({
            holderBootId   : holder.bootId,
            holderPid      : holder.pid,
            holderStartedAt: holder.startedAt,
            currentBootId  : bootId,
            currentPid     : pid,
            currentProcessStartedAt,
            now            : currentTime,
            isAlive
        }),
        createHeldError: ({lockPath, holder, requester}) =>
            new DrainLockHeldError({lockPath, holder, requester, lockLabel, remediation})
    });
}
