import {randomUUID} from 'node:crypto';
import fs           from 'node:fs';
import fsPromises   from 'node:fs/promises';
import fsExtra      from 'fs-extra';
import {
    enterLifecycleGuard,
    exitLifecycleGuard,
    verifyLifecycleGuardOwnership
} from '../../daemons/shared/lifecycleGuard.mjs';
import {isPidAlive} from '../../daemons/shared/fileLease.mjs';

/**
 * @module ai/services/shared/fileMutex
 * @summary Shared exclusive `wx` lockfile primitives: bounded async spin-wait mutex
 * ({@link withFileMutex}) and non-blocking sync try-lock ({@link withSyncTryFileLock}).
 */

/** @summary Resolves an `fs-extra`-compatible module for the lifecycle guard directory protocol. @private */
function resolveGuardFs(fsImpl) {
    return typeof fsImpl?.remove === 'function' && typeof fsImpl?.ensureDir === 'function'
        ? fsImpl
        : fsExtra
}

/** @summary Reads raw UTF-8 bytes of `lockPath`, returning `null` on `ENOENT`. @private */
async function readLockRaw(lockPath, fsImpl) {
    try {
        return await fsImpl.readFile(lockPath, 'utf8')
    } catch (err) {
        if (err?.code === 'ENOENT') return null;
        throw err
    }
}

/** @summary Classifies whether an existing lock descriptor is stale under policy. @private */
function isLockStale(raw, {now, ttlMs, reclaimDeadPid, isAlive, onCorrupt}) {
    let holder;

    try {
        holder = JSON.parse(raw)
    } catch {
        return onCorrupt === 'reclaim'
    }

    if (!holder || typeof holder !== 'object' || Array.isArray(holder)
        || !Number.isInteger(holder.pid) || holder.pid <= 0) {
        return onCorrupt === 'reclaim'
    }

    if (reclaimDeadPid && !isAlive(holder.pid)) return true;
    if (ttlMs === null) return false;

    return Number.isFinite(holder.startedAt)
        ? now() - holder.startedAt > ttlMs
        : onCorrupt === 'reclaim'
}

/**
 * @summary Inspects an existing lockfile after `EEXIST` and, if stale under policy, unlinks it
 * inside the identity-carrying lifecycle guard so check and delete cannot be split across a race.
 * @private
 */
async function reclaimStaleLockGuarded({
    lockPath,
    fsImpl,
    guardFs,
    guardStaleAfterMs,
    stalePolicy
}) {
    const raw = await readLockRaw(lockPath, fsImpl);

    if (raw === null) return 'vanished';
    if (!isLockStale(raw, stalePolicy)) return 'held';

    const guardOptions = {leasePath: lockPath, fsModule: guardFs};

    if (guardStaleAfterMs !== undefined) {
        guardOptions.guardStaleAfterMs = guardStaleAfterMs
    }

    const guard = await enterLifecycleGuard(guardOptions);

    if (!guard) return 'held';

    try {
        const currentRaw = await readLockRaw(lockPath, fsImpl);

        if (currentRaw === null) return 'vanished';

        if (currentRaw !== raw || !isLockStale(currentRaw, stalePolicy)) {
            return 'held'
        }

        if (!await verifyLifecycleGuardOwnership({ownerFilePath: guard.ownerFilePath, fsModule: guardFs})) {
            return 'held'
        }

        try {
            await fsImpl.unlink(lockPath);
            return 'reclaimed'
        } catch (unlinkErr) {
            if (unlinkErr?.code === 'ENOENT') return 'vanished';
            throw unlinkErr
        }
    } finally {
        await exitLifecycleGuard({ownerFilePath: guard.ownerFilePath, fsModule: guardFs})
    }
}

/**
 * @summary Runs `fn` under an exclusive `wx` lockfile at `${filePath}${suffix}`, enforcing
 * guarded stale-reclaim, timeout, claim-error, and guarded exact-raw release-fence policies.
 * @param {String}   filePath
 * @param {Function} fn
 * @param {Object}   [options] Policies and test injection seams.
 * @returns {Promise<{result: *, locked: Boolean}>}
 */
export async function withFileMutex(filePath, fn, {
    suffix              = '.lock',
    acquireTimeoutMs    = 5_000,
    retryIntervalMs     = 15,
    ttlMs               = null,
    reclaimDeadPid      = true,
    onCorrupt           = 'fail-closed',
    onTimeout           = 'throw',
    onClaimError        = 'throw',
    onReleaseError      = 'ignore',
    mode,
    timeoutErrorMessage,
    guardStaleAfterMs,
    pid                 = process.pid,
    token: tokenOption,
    now                 = Date.now,
    fs: fsImpl          = fsPromises,
    isAlive             = isPidAlive,
    sleep               = ms => new Promise(resolve => setTimeout(resolve, ms)),
    log                 = () => {}
} = {}) {
    const lockPath     = `${filePath}${suffix}`;
    const token        = typeof tokenOption === 'string' ? tokenOption : randomUUID();
    const writeOptions = {encoding: 'utf8', flag: 'wx', ...(mode !== undefined ? {mode} : {})};
    const deadline     = now() + acquireTimeoutMs;
    const canReclaim   = reclaimDeadPid || ttlMs !== null || onCorrupt === 'reclaim';
    const guardFs      = resolveGuardFs(fsImpl);
    const stalePolicy  = {now, ttlMs, reclaimDeadPid, isAlive, onCorrupt};

    let locked           = false;
    let writtenRaw       = null;
    let immediateRetries = 0;

    while (true) {
        let claimErr = null;

        try {
            writtenRaw = JSON.stringify({pid, token, startedAt: now()});
            await fsImpl.writeFile(lockPath, writtenRaw, writeOptions);
            locked = true;
            break
        } catch (err) {
            if (err?.code !== 'EEXIST') {
                claimErr = err
            }
        }

        if (claimErr) {
            if (onClaimError === 'run-unlocked') {
                log('warn', `[file-mutex] unexpected claim error (${claimErr?.code ?? claimErr?.name ?? 'error'}); running unlocked`);
                return {result: await fn(), locked: false}
            }

            throw claimErr
        }

        if (canReclaim) {
            let outcome = 'held';

            try {
                outcome = await reclaimStaleLockGuarded({
                    lockPath,
                    fsImpl,
                    guardFs,
                    guardStaleAfterMs,
                    stalePolicy
                })
            } catch {
                // Existing-lock inspection or reclaim failures (e.g. EACCES on readLockRaw/unlink)
                // must wait out the bounded retry loop rather than triggering onClaimError.
            }

            if (outcome === 'vanished' || outcome === 'reclaimed') {
                if (now() >= deadline) break;
                if (immediateRetries++ < 2) continue
            }
        }

        if (now() >= deadline) break;
        immediateRetries = 0;
        await sleep(retryIntervalMs);
        if (now() >= deadline) break
    }

    if (!locked) {
        if (onTimeout === 'run-unlocked') return {result: await fn(), locked: false};
        if (onTimeout === 'skip') return {result: undefined, locked: false};
        throw new Error(timeoutErrorMessage ?? `fileMutex: could not acquire '${lockPath}' within ${acquireTimeoutMs}ms`)
    }

    try {
        return {result: await fn(), locked: true}
    } finally {
        // Exact-raw match inside the lifecycle guard fences against same-PID writers or
        // check-to-unlink races clobbering a successor's lock.
        try {
            const guardOptions = {leasePath: lockPath, fsModule: guardFs};

            if (guardStaleAfterMs !== undefined) {
                guardOptions.guardStaleAfterMs = guardStaleAfterMs
            }

            const guard = await enterLifecycleGuard(guardOptions);

            if (!guard) {
                if (onReleaseError === 'throw') {
                    throw new Error(`fileMutex: could not enter release guard for '${lockPath}'`)
                }
            } else {
                try {
                    if (await readLockRaw(lockPath, fsImpl) === writtenRaw
                        && await verifyLifecycleGuardOwnership({ownerFilePath: guard.ownerFilePath, fsModule: guardFs})) {
                        await fsImpl.unlink(lockPath)
                    }
                } finally {
                    await exitLifecycleGuard({ownerFilePath: guard.ownerFilePath, fsModule: guardFs})
                }
            }
        } catch (err) {
            if (err?.code !== 'ENOENT' && onReleaseError === 'throw') throw err
        }
    }
}

/**
 * @summary Runs `fn` synchronously under a non-blocking exclusive `wx` lockfile when `apply` is
 * true, returning `{ok: false, refused: 'busy', reason}` on `EEXIST`.
 * @param {Object} options
 * @returns {*}
 */
export function withSyncTryFileLock({dataDir, lockPath, apply = true, busyReason, fn, fs: fsImpl = fs}) {
    if (!apply) return fn();

    fsImpl.mkdirSync(dataDir, {recursive: true, mode: 0o700});

    let fd;

    try {
        fd = fsImpl.openSync(lockPath, 'wx', 0o600)
    } catch (error) {
        if (error?.code === 'EEXIST') return {ok: false, refused: 'busy', reason: busyReason};
        throw error
    }

    let fnError;
    let hasFnError = false;
    let result;

    try {
        result = fn()
    } catch (error) {
        fnError    = error;
        hasFnError = true
    }

    let cleanupError = null;

    try {
        fsImpl.closeSync(fd)
    } catch (error) {
        cleanupError = error
    }

    try {
        fsImpl.rmSync(lockPath, {force: true})
    } catch (error) {
        cleanupError ??= error
    }

    if (hasFnError) throw fnError;
    if (cleanupError) throw cleanupError;

    return result
}
