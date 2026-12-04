import {randomUUID} from 'node:crypto';
import fs           from 'node:fs';
import fsPromises   from 'node:fs/promises';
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
 * @summary Runs `fn` under an exclusive `wx` lockfile at `${filePath}${suffix}`, enforcing
 * stale-reclaim, timeout, claim-error, and exact-raw release-fence policies.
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

    let locked           = false;
    let writtenRaw       = null;
    let immediateRetries = 0;

    while (true) {
        try {
            try {
                writtenRaw = JSON.stringify({pid, token, startedAt: now()});
                await fsImpl.writeFile(lockPath, writtenRaw, writeOptions);
                locked = true;
                break
            } catch (err) {
                if (err?.code !== 'EEXIST') throw err;

                const raw = await readLockRaw(lockPath, fsImpl);

                if (raw === null) {
                    if (now() >= deadline) break;
                    if (immediateRetries++ < 2) continue
                } else if (isLockStale(raw, {now, ttlMs, reclaimDeadPid, isAlive, onCorrupt})
                    && await readLockRaw(lockPath, fsImpl) === raw) {
                    try {
                        await fsImpl.unlink(lockPath);
                        if (immediateRetries++ < 2) continue
                    } catch (unlinkErr) {
                        if (unlinkErr?.code !== 'ENOENT') throw unlinkErr
                    }
                }
            }
        } catch (err) {
            if (onClaimError === 'run-unlocked') {
                log('warn', `[file-mutex] unexpected claim error (${err?.code ?? err?.name ?? 'error'}); running unlocked`);
                return {result: await fn(), locked: false}
            }

            throw err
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
        // Exact-raw match fences against same-PID writers clobbering a successor after TTL reclaim.
        try {
            if (await readLockRaw(lockPath, fsImpl) === writtenRaw) {
                await fsImpl.unlink(lockPath)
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

    try {
        return fn()
    } finally {
        try { fsImpl.closeSync(fd) } catch {}
        try { fsImpl.rmSync(lockPath, {force: true}) } catch {}
    }
}
