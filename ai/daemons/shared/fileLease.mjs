/**
 * @module ai/daemons/shared/fileLease
 * @summary The shared single-owner file lease: atomic claim, refuse-no-takeover, guarded stale
 * reclaim, heartbeat pulse, and loss-detecting revalidation — owner-token identity, liveness
 * strategy INJECTED, and every read-verify-mutate transition serialized through the shared
 * lifecycle guard (`./lifecycleGuard.mjs`).
 *
 * One implementation serving two liveness domains:
 *
 *   - **Same-namespace** contenders (embed drain daemon vs in-process server loop): boot identity
 *     rejects persisted locks from a previous container epoch, then the pid-liveness probe
 *     (`process.kill(pid, 0)`; ESRCH → dead/reclaimable, EPERM → alive/must not displace) governs
 *     contenders within the current boot. See `ai/daemons/embed/drainLock.mjs`.
 *   - **Cross-namespace** contenders (host bare process vs Docker container): pid probes are
 *     BLIND — Docker Desktop runs containers in a VM, so a container's pid has no host-namespace
 *     existence and `kill(pid, 0)` reads a LIVE holder as dead, reclaiming its lease and starting
 *     the duplicate the lease exists to refuse (verified on the maintainer machine). The
 *     authority lease (`ai/daemons/orchestrator/authorityLease.mjs`) therefore injects
 *     TTL-liveness: a lease younger than its TTL reads HELD regardless of pid visibility; older
 *     reads stale and is reclaimed.
 *
 * **Identity is an opaque owner token, never a pid.** Numeric pids collide across pid namespaces
 * (a host process and a container process can both be pid 7), so pid-equality cannot mean
 * "ours." Every acquisition mints a `ownerToken` (injectable for deterministic tests); release,
 * pulse, and same-owner reclaim all key on it.
 *
 * **Mutations are guarded.** Reclaim, pulse, and release enter the identity-carrying lifecycle
 * guard and re-inspect the lease INSIDE the critical section — a successor that claims between a
 * holder's read and its heartbeat write can no longer be overwritten by that write, and a late
 * release re-inspects before unlinking. Plain acquisition stays outside the guard: an exclusive
 * `wx` create is already atomic.
 *
 * Holder-side contract: the holder refreshes `lastPulse` via `pulse()` on its existing cadence;
 * a pulse that finds the file missing, corrupt, or re-recorded by a successor throws
 * {@link FileLeaseLostError} — the holder routes to its refusal path and never continues
 * silently.
 *
 * Pure + fully injectable (fs, clock, liveness, token, guard seams) — process-lifecycle wiring
 * (acquire-at-boot, pulse-on-cadence, release-on-shutdown) belongs to the consuming daemon.
 */

import crypto                                 from 'crypto';
import fs                                     from 'fs-extra';
import os                                     from 'node:os';
import path                                   from 'path';
import {writeFileAtomic, writeFileAtomicSync} from '../../services/shared/atomicFileWrite.mjs';
import {
    enterLifecycleGuard,
    enterLifecycleGuardSync,
    exitLifecycleGuard,
    exitLifecycleGuardSync,
    LIFECYCLE_GUARD_SUFFIX,
    lifecycleGuardPath,
    verifyLifecycleGuardOwnership,
    verifyLifecycleGuardOwnershipSync
} from './lifecycleGuard.mjs';

export {LIFECYCLE_GUARD_SUFFIX};

/**
 * @summary Captures this Node process start once so a reused PID cannot make a lease or lock
 * from a previous process epoch look live after a container restart.
 * @type {Number}
 */
export const CURRENT_PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;

/**
 * @summary Converts a Date, numeric epoch ms, or date string into epoch milliseconds.
 * @param {Date|Number|String} value
 * @returns {Number}
 */
export function toEpochMs(value) {
    if (value instanceof Date || (value && typeof value.getTime === 'function')) return value.getTime();
    if (typeof value === 'number') return value;
    return typeof value === 'string' ? Date.parse(value) : NaN;
}

/**
 * @summary Same-namespace PID liveness probe (`process.kill(pid, 0)`).
 * Rejects non-integer or non-positive PIDs as dead (`false`). `ESRCH` is dead (`false`); `EPERM`
 * means a live process exists that cannot be signalled by this user (`true`).
 * @param {Number|String} pid
 * @returns {Boolean}
 */
export function isPidAlive(pid) {
    if (typeof pid !== 'number' && typeof pid !== 'string') {
        return false;
    }

    const numericPid = Number(pid);

    if (!Number.isInteger(numericPid) || numericPid <= 0) {
        return false;
    }

    try {
        process.kill(numericPid, 0);
        return true;
    } catch (error) {
        return error?.code === 'EPERM';
    }
}

/**
 * @summary Classifies whether a persisted same-namespace holder belongs to a live current epoch.
 * A different recorded `bootId` is stale regardless of PID liveness. For matching or legacy
 * absent `bootId`, an equal PID whose recorded start predates `currentProcessStartedAt` is also
 * stale when `now` is at or after `currentProcessStartedAt`; all other cases delegate to `isAlive`.
 * @param {Object} [options]
 * @param {String} [options.holderBootId]
 * @param {Number|String} [options.holderPid]
 * @param {Date|Number|String} [options.holderStartedAt]
 * @param {String} [options.currentBootId=os.hostname()]
 * @param {Number|String} [options.currentPid=process.pid]
 * @param {Date|Number|String} [options.currentProcessStartedAt=CURRENT_PROCESS_STARTED_AT]
 * @param {Date|Number|String} [options.now=Date.now()]
 * @param {Function} [options.isAlive=isPidAlive]
 * @returns {Boolean}
 */
export function isSameNamespaceEpochFresh({
    holderBootId,
    holderPid,
    holderStartedAt,
    currentBootId           = os.hostname(),
    currentPid              = process.pid,
    currentProcessStartedAt = CURRENT_PROCESS_STARTED_AT,
    now                     = Date.now(),
    isAlive                 = isPidAlive
} = {}) {
    if (
        typeof holderBootId === 'string' &&
        holderBootId.length > 0 &&
        typeof currentBootId === 'string' &&
        currentBootId.length > 0 &&
        holderBootId !== currentBootId
    ) {
        return false;
    }

    const holderStartedAtMs         = toEpochMs(holderStartedAt),
          currentProcessStartedAtMs = toEpochMs(currentProcessStartedAt),
          nowMs                     = toEpochMs(now);

    if (
        holderPid !== undefined &&
        holderPid !== null &&
        Number(holderPid) === Number(currentPid) &&
        Number.isFinite(holderStartedAtMs) &&
        Number.isFinite(currentProcessStartedAtMs) &&
        Number.isFinite(nowMs) &&
        nowMs >= currentProcessStartedAtMs &&
        holderStartedAtMs < currentProcessStartedAtMs
    ) {
        return false;
    }

    return Boolean(isAlive(holderPid));
}

/**
 * @summary Thrown when a lease is held by a DIFFERENT verifiably-live holder, or — fail-closed —
 * when the persisted lease state cannot be judged (corrupt and the consumer's policy is refuse).
 * Carries the holder descriptor so the caller can fail loud with an actionable message.
 */
export class FileLeaseHeldError extends Error {
    constructor({lockPath, holder, requester, lockLabel = 'file', remediation = ''}) {
        const who = holder
            ? `${holder.owner} pid ${holder.pid} (since ${holder.startedAt})`
            : 'an unverifiable holder (corrupt or unreadable lease state — refusing rather than guessing)';

        // The holder's identity being byte-identical to the requester's is an OBSERVATION, not a
        // conclusion: it is consistent with the same slot restarting inside the freshness window and
        // meeting its own predecessor's lease, and it is also consistent with two genuinely distinct
        // processes that are simply indistinguishable by this identity. Containers make the second
        // case unfalsifiable from here — hostname is the container id and the entrypoint is always
        // pid 1 — which is exactly why the message reports what was measured and lets the reader draw
        // the conclusion.
        //
        // It matters because the caller's remediation ("stop the duplicate") is actively misleading
        // in the restart-loop case: an operator hunts for a second process that does not exist while
        // the loop's real cause scrolls past above it in the same log.
        const holderIdentityMatchesRequester = Boolean(holder) &&
            holder.owner === requester.owner && holder.pid === requester.pid;

        const guidance = holderIdentityMatchesRequester
            ? `The holder's identity is indistinguishable from yours, so this may be your own previous ` +
              `instance inside the lease freshness window rather than a second live process — check ` +
              `whether the previous instance stopped before hunting for a duplicate.`
            : remediation;

        super(`${lockLabel} lease ${lockPath} is held by ${who}; ${requester.owner} pid ${requester.pid} ` +
            `refuses to start a duplicate (single-owner invariant). ${guidance}`.trim());

        this.name      = 'FileLeaseHeldError';
        this.code      = 'FILE_LEASE_HELD';
        this.lockPath  = lockPath;
        this.holder    = holder;
        this.requester = requester;

        /**
         * Whether the recorded holder's `owner` and `pid` are byte-identical to the requester's.
         *
         * Strictly the measured comparison — it does NOT assert that the holder is a dead
         * predecessor, because this frame cannot distinguish that from two live processes with
         * indistinguishable identities. A consumer wanting that stronger claim must corroborate it
         * with something this error does not carry, such as restart count or process liveness.
         * @type {Boolean}
         */
        this.holderIdentityMatchesRequester = holderIdentityMatchesRequester;
    }
}

/**
 * @summary Thrown by `pulse()` when the holder's own lease is gone — missing, corrupt, or
 * re-recorded by a successor after a stale reclaim. The holder must route to its refusal path.
 */
export class FileLeaseLostError extends Error {
    constructor({lockPath, pid, reason}) {
        super(`file lease ${lockPath} is no longer ours (pid ${pid}): ${reason}. ` +
            'Route to the refusal path — never silent continuation.');

        this.name     = 'FileLeaseLostError';
        this.code     = 'FILE_LEASE_LOST';
        this.lockPath = lockPath;
        this.pid      = pid;
    }
}

/**
 * @summary Default same-namespace PID liveness predicate for file leases.
 * @param {Object} options
 * @param {Object} options.holder Parsed lease descriptor.
 * @returns {Boolean}
 */
function defaultIsHeldFresh({holder}) {
    return isPidAlive(holder?.pid);
}

/**
 * Reads + parses the holder descriptor, or `null` when the file is absent (raced away), corrupt
 * (unparseable), or INVALID (missing a numeric pid, missing an owner token, or carrying
 * unparseable `startedAt` / `lastPulse` dates). Date fields are validated because liveness
 * strategies compute on them: a descriptor whose dates do not parse is unjudgeable, not stale —
 * and under a refuse policy unjudgeable must fail closed, never silently reclaim.
 * @param {String} lockPath
 * @param {Object} fsImpl
 * @returns {Object|null}
 */
export function readFileLeaseHolder(lockPath, fsImpl = fs) {
    return inspectFileLeaseHolder(lockPath, fsImpl) ?? null;
}

/**
 * @summary Reads the holder and distinguishes a missing lease from an unjudgeable record.
 * @param {String} lockPath
 * @param {Object} fsImpl
 * @returns {Object|null|undefined} Holder, null for unjudgeable state, or undefined for a missing lease.
 */
function inspectFileLeaseHolder(lockPath, fsImpl) {
    try {
        const parsed = JSON.parse(fsImpl.readFileSync(lockPath, 'utf8'));

        return (parsed
            && Number.isInteger(parsed.pid)
            && typeof parsed.ownerToken === 'string'
            && Number.isFinite(Date.parse(parsed.startedAt))
            && Number.isFinite(Date.parse(parsed.lastPulse)))
            ? parsed
            : null;
    } catch (err) {
        return err.code === 'ENOENT' ? undefined : null;
    }
}

/**
 * Atomically claims a lease file, enforcing single-owner.
 *
 * Writes `<dir>/<filename>` with an exclusive (`wx`) flag. If the file already exists, the
 * claimant enters the lifecycle guard and re-inspects INSIDE the critical section:
 *  - held by a DIFFERENT token whose lease the injected `isHeldFresh` reads as live → throws the
 *    injected held-error (refuse, no takeover);
 *  - missing after the initial conflict → retry the exclusive claim without unlinking;
 *  - stale by the injected liveness, or OUR token → unlinked inside the guard and re-claimed;
 *  - corrupt → the `onCorrupt` policy decides: `'refuse'` (fail-closed held-error) or
 *    `'reclaim'`.
 *
 * @param {Object}   options
 * @param {String}   options.dir             Lease directory (created recursively when absent).
 * @param {String}   options.filename        Lease file name inside `dir`.
 * @param {String}   options.owner           Holder identity for diagnostics.
 * @param {Object}   [options.fields]        Extra descriptor fields (e.g. `{profile}`).
 * @param {Number}   [options.pid]           Owning pid (defaults to `process.pid`).
 * @param {String}   [options.token]         Owner-token seam (defaults to a fresh UUID).
 * @param {Function} [options.now]           Clock (epoch ms). Defaults to `Date.now`.
 * @param {Object}   [options.fs]            Filesystem impl (injected for specs). Defaults to `fs-extra`.
 * @param {Function} [options.isHeldFresh]   Liveness strategy `({holder, now}) => boolean`.
 *     Defaults to the same-namespace pid probe. Cross-namespace consumers inject TTL-liveness.
 * @param {Function} [options.createHeldError] Held-error factory `({lockPath, holder, requester}) => Error`.
 * @param {Function} [options.log]           `(level, message)` sink. Defaults to a no-op.
 * @param {String}   [options.lockLabel]     Human label for log/error lines.
 * @param {String}   [options.remediation]   Operator guidance appended to the refusal.
 * @param {String}   [options.onCorrupt]     `'reclaim'` (default — a corrupt lease never wedges)
 *     or `'refuse'` (fail-closed: unjudgeable authority state refuses).
 * @returns {{lockPath: String, pid: Number, owner: String, ownerToken: String, pulse: Function, release: Function}}
 * @throws {Error} The injected held-error when a different live holder owns the lease.
 */
export function acquireFileLease({
    dir,
    filename,
    owner,
    fields     = {},
    pid        = process.pid,
    token      = crypto.randomUUID(),
    now        = Date.now,
    fs: fsImpl = fs,
    isHeldFresh    = defaultIsHeldFresh,
    createHeldError,
    log        = () => {},
    lockLabel  = 'file',
    remediation = '',
    onCorrupt  = 'reclaim'
} = {}) {
    const lockPath  = path.join(dir, filename);
    const startedAt = new Date(now()).toISOString();

    const heldError = createHeldError || (({lockPath: lp, holder, requester}) =>
        new FileLeaseHeldError({lockPath: lp, holder, requester, lockLabel, remediation}));

    fsImpl.mkdirSync(dir, {recursive: true});

    const makeHandle = () => {
        let released = false;

        return {
            lockPath,
            pid,
            owner,
            ownerToken: token,
            /**
             * The heartbeat, guarded: enters the lifecycle guard, re-inspects INSIDE, verifies
             * the lease is still OURS (owner token), then refreshes `lastPulse`. A contender's
             * reclaim can no longer slip between our read and our write — and our write can no
             * longer overwrite a successor that legitimately claimed while we were paused.
             * Throws {@link FileLeaseLostError} when the lease is missing, corrupt, or
             * re-recorded by a successor — the holder's cue to route to its refusal path.
             * @returns {{held: Boolean, contended: Boolean}}
             */
            pulse() {
                const guard = enterLifecycleGuardSync({leasePath: lockPath, fsModule: fsImpl});

                if (!guard) {
                    // Contention exhausted: someone else is mid-transition. That is UNVERIFIED,
                    // not held — the caller must defer this sweep and revalidate next cadence;
                    // reporting held here would treat someone else's live transition as proof
                    // of our authority.
                    return {contended: true, held: false};
                }

                try {
                    const holder = readFileLeaseHolder(lockPath, fsImpl);

                    if (!holder) {
                        throw new FileLeaseLostError({lockPath, pid, reason: 'lease file missing or corrupt'});
                    }

                    if (holder.ownerToken !== token) {
                        throw new FileLeaseLostError({
                            lockPath, pid,
                            reason: `reclaimed by ${holder.owner} pid ${holder.pid} (since ${holder.startedAt})`
                        });
                    }

                    if (!verifyLifecycleGuardOwnershipSync({ownerFilePath: guard.ownerFilePath, fsModule: fsImpl})) {
                        throw new FileLeaseLostError({lockPath, pid, reason: 'lifecycle guard evicted mid-pulse'});
                    }

                    const refreshed = JSON.stringify({...holder, lastPulse: new Date(now()).toISOString()});

                    if (
                        typeof fsImpl.renameSync === 'function'
                        && typeof fsImpl.mkdirSync === 'function'
                        && typeof fsImpl.rmSync === 'function'
                        && typeof fsImpl.statSync === 'function'
                        && typeof fsImpl.chmodSync === 'function'
                    ) {
                        writeFileAtomicSync(lockPath, refreshed, {fsModule: fsImpl, preserveMode: true});
                    } else {
                        fsImpl.writeFileSync(lockPath, refreshed, {encoding: 'utf8'});
                    }

                    return {contended: false, held: true};
                } finally {
                    exitLifecycleGuardSync({ownerFilePath: guard.ownerFilePath, fsModule: fsImpl});
                }
            },
            /**
             * Idempotent release, guarded: unlinks the lease iff it still records OUR owner
             * token, re-inspected inside the lifecycle guard — a displaced holder's late release
             * never deletes a successor's lease.
             * @returns {void}
             */
            release() {
                if (released) return;
                released = true;

                const guard = enterLifecycleGuardSync({leasePath: lockPath, fsModule: fsImpl});
                if (!guard) return; // contended — a stale leftover reclaims via the liveness strategy

                try {
                    const holder = readFileLeaseHolder(lockPath, fsImpl);
                    if (holder && holder.ownerToken === token && verifyLifecycleGuardOwnershipSync({ownerFilePath: guard.ownerFilePath, fsModule: fsImpl})) {
                        fsImpl.unlinkSync(lockPath);
                        log('INFO', `[file-lease] released by ${owner} pid ${pid} (${lockPath})`);
                    }
                } catch (err) {
                    // Best-effort: a failed release leaves a stale lease the next claimant reclaims
                    // via the liveness strategy — never a correctness hazard.
                } finally {
                    exitLifecycleGuardSync({ownerFilePath: guard.ownerFilePath, fsModule: fsImpl});
                }
            }
        };
    };

    // At most two passes: claim; on EEXIST, guarded inspect + (if reclaimable) unlink + re-claim.
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            writeExclusiveLeaseSync(
                lockPath,
                JSON.stringify({pid, owner, ownerToken: token, ...fields, startedAt, lastPulse: startedAt}),
                fsImpl
            );
            log('INFO', `[file-lease] acquired by ${owner} pid ${pid} (${lockPath})`);
            return makeHandle();
        } catch (err) {
            if (err.code !== 'EEXIST') throw err;

            const guard = enterLifecycleGuardSync({leasePath: lockPath, fsModule: fsImpl});

            if (!guard) {
                throw heldError({lockPath, holder: readFileLeaseHolder(lockPath, fsImpl), requester: {owner, pid}});
            }

            try {
                const holder = inspectFileLeaseHolder(lockPath, fsImpl);

                if (holder === undefined) continue;

                if (holder && holder.ownerToken !== token && isHeldFresh({holder, now: now()})) {
                    throw heldError({lockPath, holder, requester: {owner, pid}});
                }

                if (!holder && onCorrupt === 'refuse') {
                    throw heldError({lockPath, holder: null, requester: {owner, pid}});
                }

                // Stale, our own token, or corrupt-by-reclaim-policy → unlink INSIDE the guard.
                log('INFO', `[file-lease] reclaiming ${holder ? `stale lease (held by ${holder.owner} pid ${holder.pid})` : 'corrupt lease'} at ${lockPath}`);

                if (!verifyLifecycleGuardOwnershipSync({ownerFilePath: guard.ownerFilePath, fsModule: fsImpl})) {
                    continue; // evicted mid-section — the evictor's claim settles the name
                }

                fsImpl.unlinkSync(lockPath);
            } finally {
                exitLifecycleGuardSync({ownerFilePath: guard.ownerFilePath, fsModule: fsImpl});
            }
        }
    }

    // Both passes lost the wx race: another claimant re-claimed between our guarded unlink and
    // the retry — refuse rather than a third pass.
    throw heldError({lockPath, holder: readFileLeaseHolder(lockPath, fsImpl), requester: {owner, pid}});
}

/**
 * @summary Holds a same-host lease in an existing protected directory and verifies its release.
 * Unlike the low-level best-effort handle, this guard refuses unproved release. Only a definite
 * absent PID permits stale acquisition; unreadable/corrupt ownership never authorizes takeover.
 * Directory creation and domain-specific evidence checks remain the caller's responsibility.
 * @param {Object} options
 * @param {String} options.directory Existing canonical, owner-controlled directory.
 * @param {String} options.filename Lease basename.
 * @param {String} options.owner Diagnostic owner label.
 * @param {Object} [options.fileSystem=fs] Synchronous filesystem seam.
 * @param {Function} [options.acquireLease=acquireFileLease] Low-level lease seam.
 * @param {Number} [options.uid=process.getuid()] Expected local owner.
 * @returns {{assertCurrent:Function, release:Function}} Release returns true only after observed removal or replacement.
 */
export function holdFileLease({directory, filename, owner, fileSystem = fs, acquireLease = acquireFileLease, uid = process.getuid?.()}) {
    const refuse = reason => Object.assign(new Error(`File lease guard refused: ${reason}.`), {code: 'FILE_LEASE_GUARD_REFUSED', reason});
    if (!path.isAbsolute(directory || '') || !Number.isInteger(uid) || typeof filename !== 'string' ||
        !filename || filename !== path.basename(filename) || ['.', '..'].includes(filename)) throw refuse('invalid-binding');

    /** @summary Revalidates the protected namespace without creating or following a redirected directory. */
    function readDirectory() {
        const stat = fileSystem.lstatSync(directory);
        if (!stat.isDirectory() || stat.uid !== uid || stat.mode & 0o022 ||
            fileSystem.realpathSync(directory) !== path.resolve(directory)) throw refuse('directory-custody');
        return stat;
    }
    const original = readDirectory();
    const lease    = acquireLease({dir: directory, filename, owner, fs: fileSystem, onCorrupt: 'refuse',
        isHeldFresh({holder}) {
            try { process.kill(holder.pid, 0); return true } catch (error) { return error.code !== 'ESRCH' }
        }});
    let closed = false, released = false;

    /** @summary Rechecks this acquisition's directory and owner token before the caller mutates its resource. */
    function assertCurrent() {
        if (closed) throw refuse('guard-closed');
        const stat = readDirectory();
        if (stat.dev !== original.dev || stat.ino !== original.ino || !lease.pulse().held) throw refuse('ownership-unproved');
    }

    /** @summary Observes this token gone or replaced; never deletes a foreign holder after failed release. */
    function release() {
        if (released) return true;
        closed = true;
        lease.release();
        try {
            const before = fileSystem.lstatSync(lease.lockPath, {bigint: true});
            if (!before.isFile() || before.uid !== BigInt(uid) || before.mode & 0o022n) throw refuse('release-unproved');
            const holder = readFileLeaseHolder(lease.lockPath, fileSystem);
            const after  = fileSystem.lstatSync(lease.lockPath, {bigint: true});
            if (!holder || holder.ownerToken === lease.ownerToken ||
                ['dev', 'ino', 'uid', 'mode', 'size', 'mtimeNs', 'ctimeNs'].some(key => before[key] !== after[key])) throw refuse('release-unproved');
        } catch (error) {
            if (error.code !== 'ENOENT') throw refuse('release-unproved');
        }
        released = true;
        return true;
    }
    try {
        assertCurrent();
        return {assertCurrent, release};
    } catch (error) {
        release();
        throw error;
    }
}

function classifyGuardedLeaseReadError(err) {
    if (err.code === 'ENOENT') {
        return {status: 'missing', active: false, stale: false, lease: null};
    }

    return {status: 'unreadable', active: false, stale: true, lease: null, error: err.message};
}

function assertStalePredicate(isStale, fnName) {
    if (typeof isStale !== 'function') {
        throw new TypeError(`${fnName}: isStale predicate function is required.`);
    }
}

function assertNonEmptyToken(token, guardErrorPrefix) {
    if (typeof token !== 'string' || !token.trim()) {
        throw new TypeError(`${guardErrorPrefix}: a non-empty string token is required.`);
    }
}

function classifyGuardedLeaseRaw(raw, {isStale}) {
    let lease;

    try {
        lease = JSON.parse(raw);
    } catch (err) {
        return {status: 'malformed', active: false, stale: true, lease: null, error: err.message};
    }

    const stale = Boolean(isStale(lease));

    return {
        status: stale ? 'stale' : 'active',
        active: !stale,
        stale,
        lease
    };
}

function formatGuardedAcquireOutcome(previousStatus, lease) {
    if (previousStatus === 'missing') {
        return {status: 'acquired', acquired: true, lease};
    }

    return {
        status  : previousStatus === 'malformed' ? 'acquired-after-malformed' : 'acquired-after-stale',
        acquired: true,
        previousStatus,
        lease
    };
}

function checkGuardedLeaseOwnership(current, token, tokenField, flagName) {
    if (current.status === 'missing') {
        return {status: 'missing', [flagName]: false};
    }

    const storedToken = current.lease && typeof current.lease[tokenField] === 'string'
        ? current.lease[tokenField]
        : '';

    if (!storedToken || typeof token !== 'string' || !token.trim() || storedToken !== token) {
        return {status: 'not-owner', [flagName]: false, lease: current.lease};
    }

    return null;
}

function buildScratchPath(targetPath) {
    return `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
}

function isLinkUnsupported(err) {
    return err?.code === 'ENOTSUP' || err?.code === 'EOPNOTSUPP';
}

function hasScratchCleanup(fsModule) {
    return typeof fsModule.rm === 'function' || typeof fsModule.remove === 'function' || typeof fsModule.unlink === 'function';
}

function hasScratchCleanupSync(fsModule) {
    return typeof fsModule.rmSync === 'function' || typeof fsModule.removeSync === 'function' || typeof fsModule.unlinkSync === 'function';
}

async function cleanupScratch(scratchPath, fsModule) {
    if (typeof fsModule.rm === 'function') {
        await fsModule.rm(scratchPath, {force: true}).catch(() => {});
    } else if (typeof fsModule.remove === 'function') {
        await fsModule.remove(scratchPath).catch(() => {});
    } else if (typeof fsModule.unlink === 'function') {
        await fsModule.unlink(scratchPath).catch(() => {});
    }
}

function cleanupScratchSync(scratchPath, fsModule) {
    try {
        if (typeof fsModule.rmSync === 'function') {
            fsModule.rmSync(scratchPath, {force: true});
        } else if (typeof fsModule.removeSync === 'function') {
            fsModule.removeSync(scratchPath);
        } else if (typeof fsModule.unlinkSync === 'function') {
            fsModule.unlinkSync(scratchPath);
        }
    } catch {}
}

/**
 * @summary Atomically publishes a complete lease payload at `leasePath` without exposing a
 * transient 0-byte inode: writes to a unique same-directory scratch file, links it onto `leasePath`
 * (`EEXIST` on contention), and removes the scratch entry in `finally`.
 * @param {String} leasePath
 * @param {String} payload
 * @param {Object} fsModule
 * @returns {Promise<void>}
 */
async function writeExclusiveGuardedLease(leasePath, payload, fsModule) {
    await fsModule.ensureDir(path.dirname(leasePath));

    if (typeof fsModule.link !== 'function' || !hasScratchCleanup(fsModule)) {
        await fsModule.writeFile(leasePath, payload, {encoding: 'utf8', flag: 'wx'});
        return;
    }

    const scratch = buildScratchPath(leasePath);

    try {
        await fsModule.writeFile(scratch, payload, {encoding: 'utf8', flag: 'wx'});

        try {
            await fsModule.link(scratch, leasePath);
        } catch (err) {
            if (isLinkUnsupported(err)) {
                await fsModule.writeFile(leasePath, payload, {encoding: 'utf8', flag: 'wx'});
                return;
            }

            throw err;
        }
    } finally {
        await cleanupScratch(scratch, fsModule);
    }
}

/**
 * @summary Synchronous mirror of {@link writeExclusiveGuardedLease} used by both
 * `acquireGuardedFileLeaseSync` and `acquireFileLease`.
 * @param {String}  leasePath
 * @param {String}  payload
 * @param {Object}  fsModule
 * @param {Object}  [options]
 * @param {Boolean} [options.ensureDir=false]
 * @returns {void}
 */
function writeExclusiveLeaseSync(leasePath, payload, fsModule, {ensureDir = false} = {}) {
    if (ensureDir) {
        fsModule.ensureDirSync(path.dirname(leasePath));
    }

    if (typeof fsModule.linkSync !== 'function' || !hasScratchCleanupSync(fsModule)) {
        fsModule.writeFileSync(leasePath, payload, {encoding: 'utf8', flag: 'wx'});
        return;
    }

    const scratch = buildScratchPath(leasePath);

    try {
        fsModule.writeFileSync(scratch, payload, {encoding: 'utf8', flag: 'wx'});

        try {
            fsModule.linkSync(scratch, leasePath);
        } catch (err) {
            if (isLinkUnsupported(err)) {
                fsModule.writeFileSync(leasePath, payload, {encoding: 'utf8', flag: 'wx'});
                return;
            }

            throw err;
        }
    } finally {
        cleanupScratchSync(scratch, fsModule);
    }
}

function writeExclusiveGuardedLeaseSync(leasePath, payload, fsModule) {
    writeExclusiveLeaseSync(leasePath, payload, fsModule, {ensureDir: true});
}

/**
 * @summary Reads and classifies a guarded JSON lease file using a read-only `readFile` call.
 * @param {Object} options
 * @param {String} options.leasePath Canonical lease file path.
 * @param {Object} [options.fsModule=fs] File-system implementation seam.
 * @param {Function} options.isStale Predicate `(lease) => boolean` classifying whether a parsed lease is stale.
 * @returns {Promise<Object>}
 */
export async function inspectGuardedFileLease({leasePath, fsModule = fs, isStale} = {}) {
    assertStalePredicate(isStale, 'inspectGuardedFileLease');

    let raw;

    try {
        raw = await fsModule.readFile(leasePath, 'utf8');
    } catch (err) {
        return classifyGuardedLeaseReadError(err);
    }

    return classifyGuardedLeaseRaw(raw, {isStale});
}

/**
 * @summary Synchronous mirror of {@link inspectGuardedFileLease} using `readFileSync` only.
 * @param {Object} options See {@link inspectGuardedFileLease}.
 * @returns {Object}
 */
export function inspectGuardedFileLeaseSync({leasePath, fsModule = fs, isStale} = {}) {
    assertStalePredicate(isStale, 'inspectGuardedFileLeaseSync');

    let raw;

    try {
        raw = fsModule.readFileSync(leasePath, 'utf8');
    } catch (err) {
        return classifyGuardedLeaseReadError(err);
    }

    return classifyGuardedLeaseRaw(raw, {isStale});
}

/**
 * @summary Atomically acquires a JSON file lease (`wx`) with lifecycle-guarded stale/malformed recovery.
 * @param {Object} options
 * @param {String} options.leasePath Canonical lease file path.
 * @param {Object} options.lease Lease payload to serialize and persist.
 * @param {Object} [options.fsModule=fs] File-system implementation seam.
 * @param {Number} [options.guardStaleAfterMs] Lifecycle-guard crash-recovery age override.
 * @param {Function} options.isStale Predicate `(lease) => boolean` classifying whether an existing lease is stale.
 * @returns {Promise<Object>}
 */
export async function acquireGuardedFileLease({leasePath, lease, fsModule = fs, guardStaleAfterMs, isStale} = {}) {
    assertStalePredicate(isStale, 'acquireGuardedFileLease');

    const payload = JSON.stringify(lease, null, 2);

    try {
        await writeExclusiveGuardedLease(leasePath, payload, fsModule);
        return {status: 'acquired', acquired: true, lease};
    } catch (err) {
        if (err.code !== 'EEXIST') throw err;
    }

    const current = await inspectGuardedFileLease({leasePath, fsModule, isStale});
    if (current.active) {
        return {status: 'held', acquired: false, lease: current.lease};
    }

    const guardEntry = await enterLifecycleGuard({leasePath, fsModule, guardStaleAfterMs});
    if (!guardEntry) {
        const raced = await inspectGuardedFileLease({leasePath, fsModule, isStale});
        return {status: 'held', acquired: false, guardContended: true, lease: raced.lease};
    }

    try {
        const reinspect = await inspectGuardedFileLease({leasePath, fsModule, isStale});
        if (reinspect.active) {
            return {status: 'held', acquired: false, lease: reinspect.lease};
        }

        if (reinspect.status !== 'missing') {
            if (!await verifyLifecycleGuardOwnership({ownerFilePath: guardEntry.ownerFilePath, fsModule})) {
                const raced = await inspectGuardedFileLease({leasePath, fsModule, isStale});
                return {status: 'held', acquired: false, guardEvicted: true, lease: raced.lease};
            }

            try {
                await fsModule.unlink(leasePath);
            } catch (err) {
                if (err.code !== 'ENOENT') throw err;
            }
        }

        try {
            await writeExclusiveGuardedLease(leasePath, payload, fsModule);
        } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            const raced = await inspectGuardedFileLease({leasePath, fsModule, isStale});
            return {status: 'held', acquired: false, lease: raced.lease};
        }

        return formatGuardedAcquireOutcome(reinspect.status, lease);
    } finally {
        await exitLifecycleGuard({ownerFilePath: guardEntry.ownerFilePath, fsModule});
    }
}

/**
 * @summary Synchronous mirror of {@link acquireGuardedFileLease}.
 * @param {Object} options See {@link acquireGuardedFileLease}.
 * @returns {Object}
 */
export function acquireGuardedFileLeaseSync({leasePath, lease, fsModule = fs, guardStaleAfterMs, isStale} = {}) {
    assertStalePredicate(isStale, 'acquireGuardedFileLeaseSync');

    const payload = JSON.stringify(lease, null, 2);

    try {
        writeExclusiveGuardedLeaseSync(leasePath, payload, fsModule);
        return {status: 'acquired', acquired: true, lease};
    } catch (err) {
        if (err.code !== 'EEXIST') throw err;
    }

    const current = inspectGuardedFileLeaseSync({leasePath, fsModule, isStale});
    if (current.active) {
        return {status: 'held', acquired: false, lease: current.lease};
    }

    const guardEntry = enterLifecycleGuardSync({leasePath, fsModule, guardStaleAfterMs});
    if (!guardEntry) {
        const raced = inspectGuardedFileLeaseSync({leasePath, fsModule, isStale});
        return {status: 'held', acquired: false, guardContended: true, lease: raced.lease};
    }

    try {
        const reinspect = inspectGuardedFileLeaseSync({leasePath, fsModule, isStale});
        if (reinspect.active) {
            return {status: 'held', acquired: false, lease: reinspect.lease};
        }

        if (reinspect.status !== 'missing') {
            if (!verifyLifecycleGuardOwnershipSync({ownerFilePath: guardEntry.ownerFilePath, fsModule})) {
                const raced = inspectGuardedFileLeaseSync({leasePath, fsModule, isStale});
                return {status: 'held', acquired: false, guardEvicted: true, lease: raced.lease};
            }

            try {
                fsModule.unlinkSync(leasePath);
            } catch (err) {
                if (err.code !== 'ENOENT') throw err;
            }
        }

        try {
            writeExclusiveGuardedLeaseSync(leasePath, payload, fsModule);
        } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            const raced = inspectGuardedFileLeaseSync({leasePath, fsModule, isStale});
            return {status: 'held', acquired: false, lease: raced.lease};
        }

        return formatGuardedAcquireOutcome(reinspect.status, lease);
    } finally {
        exitLifecycleGuardSync({ownerFilePath: guardEntry.ownerFilePath, fsModule});
    }
}

async function runGuardedTokenMutation({
    leasePath,
    token,
    tokenField = 'token',
    flagName,
    fsModule   = fs,
    guardStaleAfterMs,
    isStale    = () => false,
    guardErrorPrefix
}, onOwned) {
    assertNonEmptyToken(token, guardErrorPrefix);
    assertStalePredicate(isStale, guardErrorPrefix);

    const guardEntry = await enterLifecycleGuard({leasePath, fsModule, guardStaleAfterMs});
    if (!guardEntry) {
        throw new Error(`${guardErrorPrefix} could not enter the lifecycle guard: ${lifecycleGuardPath(leasePath)}`);
    }

    try {
        const current = await inspectGuardedFileLease({leasePath, fsModule, isStale});
        const denied  = checkGuardedLeaseOwnership(current, token, tokenField, flagName);
        if (denied) return denied;

        if (!await verifyLifecycleGuardOwnership({ownerFilePath: guardEntry.ownerFilePath, fsModule})) {
            return {status: 'not-owner', [flagName]: false, guardEvicted: true, lease: current.lease};
        }

        return await onOwned(current, fsModule);
    } finally {
        await exitLifecycleGuard({ownerFilePath: guardEntry.ownerFilePath, fsModule});
    }
}

function runGuardedTokenMutationSync({
    leasePath,
    token,
    tokenField = 'token',
    flagName,
    fsModule   = fs,
    guardStaleAfterMs,
    isStale    = () => false,
    guardErrorPrefix
}, onOwned) {
    assertNonEmptyToken(token, guardErrorPrefix);
    assertStalePredicate(isStale, guardErrorPrefix);

    const guardEntry = enterLifecycleGuardSync({leasePath, fsModule, guardStaleAfterMs});
    if (!guardEntry) {
        throw new Error(`${guardErrorPrefix} could not enter the lifecycle guard: ${lifecycleGuardPath(leasePath)}`);
    }

    try {
        const current = inspectGuardedFileLeaseSync({leasePath, fsModule, isStale});
        const denied  = checkGuardedLeaseOwnership(current, token, tokenField, flagName);
        if (denied) return denied;

        if (!verifyLifecycleGuardOwnershipSync({ownerFilePath: guardEntry.ownerFilePath, fsModule})) {
            return {status: 'not-owner', [flagName]: false, guardEvicted: true, lease: current.lease};
        }

        return onOwned(current, fsModule);
    } finally {
        exitLifecycleGuardSync({ownerFilePath: guardEntry.ownerFilePath, fsModule});
    }
}

/**
 * @summary Releases a guarded file lease inside the lifecycle guard when the caller token matches.
 * @param {Object} options
 * @param {String} options.leasePath Canonical lease file path.
 * @param {String} options.token Expected owner release token.
 * @param {String} [options.tokenField='token'] Property name holding the token in the lease payload.
 * @param {Object} [options.fsModule=fs] File-system implementation seam.
 * @param {Number} [options.guardStaleAfterMs] Lifecycle-guard crash-recovery age override.
 * @param {Function} options.isStale Predicate `(lease) => boolean` passed to lease inspection.
 * @param {String} [options.guardErrorPrefix='File lease release'] Prefix for guard-contention errors.
 * @returns {Promise<Object>}
 */
export async function releaseGuardedFileLease(options) {
    return runGuardedTokenMutation(
        {guardErrorPrefix: 'File lease release', ...options, flagName: 'released'},
        async (current, fsModule) => {
            await fsModule.remove(options.leasePath);
            return {status: 'released', released: true, lease: current.lease};
        }
    );
}

/**
 * @summary Synchronous mirror of {@link releaseGuardedFileLease}.
 * @param {Object} options See {@link releaseGuardedFileLease}.
 * @returns {Object}
 */
export function releaseGuardedFileLeaseSync(options) {
    return runGuardedTokenMutationSync(
        {guardErrorPrefix: 'File lease release', ...options, flagName: 'released'},
        (current, fsModule) => {
            fsModule.removeSync(options.leasePath);
            return {status: 'released', released: true, lease: current.lease};
        }
    );
}

/**
 * @summary Renews a guarded file lease atomically inside the lifecycle guard when the caller token matches.
 * @param {Object} options
 * @param {String} options.leasePath Canonical lease file path.
 * @param {String} options.token Expected owner release token.
 * @param {String} [options.tokenField='token'] Property name holding the token in the lease payload.
 * @param {Function} options.buildRenewedLease Factory `(currentLease) => renewedLease`.
 * @param {Object} [options.fsModule=fs] File-system implementation seam.
 * @param {Boolean} [options.fsync=true] Whether atomic rewrite flushes file + directory entries to disk.
 * @param {Number} [options.guardStaleAfterMs] Lifecycle-guard crash-recovery age override.
 * @param {Function} options.isStale Predicate `(lease) => boolean` passed to lease inspection.
 * @param {String} [options.guardErrorPrefix='File lease renewal'] Prefix for guard-contention errors.
 * @returns {Promise<Object>}
 */
export async function renewGuardedFileLease(options = {}) {
    if (typeof options.buildRenewedLease !== 'function') {
        throw new TypeError('renewGuardedFileLease: buildRenewedLease factory function is required.');
    }

    return runGuardedTokenMutation(
        {guardErrorPrefix: 'File lease renewal', ...options, flagName: 'renewed'},
        async (current, fsModule) => {
            const renewed = options.buildRenewedLease(current.lease);
            await writeFileAtomic(options.leasePath, JSON.stringify(renewed, null, 2), {
                fsModule,
                fsync: options.fsync ?? true
            });
            return {status: 'renewed', renewed: true, lease: renewed};
        }
    );
}

/**
 * @summary Synchronous mirror of {@link renewGuardedFileLease}.
 * @param {Object} options See {@link renewGuardedFileLease}.
 * @returns {Object}
 */
export function renewGuardedFileLeaseSync(options = {}) {
    if (typeof options.buildRenewedLease !== 'function') {
        throw new TypeError('renewGuardedFileLeaseSync: buildRenewedLease factory function is required.');
    }

    return runGuardedTokenMutationSync(
        {guardErrorPrefix: 'File lease renewal', ...options, flagName: 'renewed'},
        (current, fsModule) => {
            const renewed = options.buildRenewedLease(current.lease);
            writeFileAtomicSync(options.leasePath, JSON.stringify(renewed, null, 2), {
                fsModule,
                fsync: options.fsync ?? true
            });
            return {status: 'renewed', renewed: true, lease: renewed};
        }
    );
}
