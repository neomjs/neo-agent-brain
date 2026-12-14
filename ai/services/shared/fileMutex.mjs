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
function isLockStale(raw, {now, ttlMs, reclaimDeadPid, isAlive, onCorrupt, isHolderStale}) {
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

    if (typeof isHolderStale === 'function') {
        const holderStale = isHolderStale(holder, {now, isAlive});

        if (holderStale === true)  return true;
        if (holderStale === false) return false
    }

    if (ttlMs === null) return false;

    return Number.isFinite(holder.startedAt)
        ? now() - holder.startedAt > ttlMs
        : onCorrupt === 'reclaim'
}

/**
 * @summary Enters the lifecycle guard for `lockPath`, re-reads the lockfile inside the guard,
 * verifies ownership, and unlinks only when `shouldUnlink(currentRaw)` holds.
 * @private
 */
async function unlinkGuarded(lockPath, fsImpl, guardFs, guardStaleAfterMs, shouldUnlink) {
    const guard = await enterLifecycleGuard({leasePath: lockPath, fsModule: guardFs, guardStaleAfterMs});

    if (!guard) return 'unentered';

    try {
        const currentRaw = await readLockRaw(lockPath, fsImpl);

        if (currentRaw === null) return 'vanished';
        if (!shouldUnlink(currentRaw)) return 'held';

        if (!await verifyLifecycleGuardOwnership({ownerFilePath: guard.ownerFilePath, fsModule: guardFs})) {
            return 'held'
        }

        try {
            await fsImpl.unlink(lockPath);
            return 'unlinked'
        } catch (err) {
            if (err?.code === 'ENOENT') return 'vanished';
            throw err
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
    timeoutErrorCode    = 'FILE_MUTEX_TIMEOUT',
    timeoutErrorMessage,
    holderMetadata      = null,
    isHolderStale       = null,
    signal              = null,
    guardStaleAfterMs,
    pid                 = process.pid,
    token: tokenOption,
    now                 = Date.now,
    fs: fsImpl          = fsPromises,
    isAlive             = isPidAlive,
    sleep,
    log                 = () => {}
} = {}) {
    const lockPath     = `${filePath}${suffix}`;
    const token        = typeof tokenOption === 'string' ? tokenOption : randomUUID();
    const writeOptions = {encoding: 'utf8', flag: 'wx', ...(mode !== undefined ? {mode} : {})};
    const deadline     = now() + acquireTimeoutMs;
    const canReclaim   = reclaimDeadPid || ttlMs !== null || onCorrupt === 'reclaim' || typeof isHolderStale === 'function';
    const stalePolicy  = {now, ttlMs, reclaimDeadPid, isAlive, onCorrupt, isHolderStale};
    const extraMeta    = holderMetadata && typeof holderMetadata === 'object' && !Array.isArray(holderMetadata)
        ? holderMetadata
        : null;
    const waitRetry = typeof sleep === 'function'
        ? sleep
        : ms => new Promise(resolve => {
            if (signal?.aborted) { resolve(); return }
            const timer = setTimeout(done, ms);
            function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
            signal?.addEventListener('abort', done, {once: true})
        });
    const guardFs = typeof fsImpl?.remove === 'function' && typeof fsImpl?.ensureDir === 'function'
        ? fsImpl
        : fsExtra;

    let locked           = false;
    let writtenRaw       = null;
    let immediateRetries = 0;

    while (true) {
        if (signal?.aborted) {
            const abortError = new Error(`fileMutex: acquisition aborted for '${lockPath}'`);
            abortError.code  = 'ABORT_ERR';
            throw abortError
        }

        try {
            writtenRaw = JSON.stringify({...(extraMeta ?? {}), pid, token, startedAt: now()});
            await fsImpl.writeFile(lockPath, writtenRaw, writeOptions);
            locked = true;
            break
        } catch (err) {
            if (err?.code !== 'EEXIST') {
                if (onClaimError === 'run-unlocked') {
                    log('warn', `[file-mutex] unexpected claim error (${err?.code ?? err?.name ?? 'error'}); running unlocked`);
                    return {result: await fn(), locked: false}
                }

                throw err
            }
        }

        if (canReclaim) {
            let outcome = 'held';

            try {
                const raw = await readLockRaw(lockPath, fsImpl);

                if (raw === null) {
                    outcome = 'vanished'
                } else if (isLockStale(raw, stalePolicy)) {
                    outcome = await unlinkGuarded(
                        lockPath,
                        fsImpl,
                        guardFs,
                        guardStaleAfterMs,
                        cur => cur === raw && isLockStale(cur, stalePolicy)
                    )
                }
            } catch {
                // Existing-lock inspection or reclaim failures (e.g. EACCES on readLockRaw/unlink)
                // must wait out the bounded retry loop rather than triggering onClaimError.
            }

            if (outcome === 'vanished' || outcome === 'unlinked') {
                if (now() >= deadline) break;
                if (immediateRetries++ < 2) continue
            }
        }

        if (now() >= deadline) break;
        immediateRetries = 0;
        await waitRetry(retryIntervalMs);
        if (signal?.aborted) {
            const abortError = new Error(`fileMutex: acquisition aborted for '${lockPath}'`);
            abortError.code  = 'ABORT_ERR';
            throw abortError
        }
        if (now() >= deadline) break
    }

    if (!locked) {
        if (onTimeout === 'run-unlocked') return {result: await fn(), locked: false};
        if (onTimeout === 'skip') return {result: undefined, locked: false};
        const timeoutError = new Error(timeoutErrorMessage ?? `fileMutex: could not acquire '${lockPath}' within ${acquireTimeoutMs}ms`);

        if (typeof timeoutErrorCode === 'string' && timeoutErrorCode) {
            timeoutError.code = timeoutErrorCode
        }

        throw timeoutError
    }

    try {
        return {result: await fn(), locked: true}
    } finally {
        // Exact-raw match inside the lifecycle guard fences against same-PID writers or
        // check-to-unlink races clobbering a successor's lock.
        try {
            const result = await unlinkGuarded(lockPath, fsImpl, guardFs, guardStaleAfterMs, cur => cur === writtenRaw);

            if (result === 'unentered' && onReleaseError === 'throw') {
                throw new Error(`fileMutex: could not enter release guard for '${lockPath}'`)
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

    let hasFnError = false;

    try {
        return fn()
    } catch (error) {
        hasFnError = true;
        throw error
    } finally {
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

        if (!hasFnError && cleanupError) throw cleanupError
    }
}
