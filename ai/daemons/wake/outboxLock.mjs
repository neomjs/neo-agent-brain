import {withFileMutex} from '../../services/shared/fileMutex.mjs';

/**
 * @module ai/daemons/wake/outboxLock
 * @summary Strict cross-process mutex for the wake-outbox append/compact contract.
 * Delegates to {@link module:ai/services/shared/fileMutex.withFileMutex} with no TTL,
 * dead-PID reclaim, fail-closed corrupt handling, and throw-on-timeout posture.
 */

export const OUTBOX_LOCK_SUFFIX       = '.lock';
export const OUTBOX_LOCK_TIMEOUT_CODE = 'OUTBOX_LOCK_TIMEOUT';

/**
 * @summary Extracts a positive integer Antigravity App owner PID from an explicit PID or `<pid>:<start>` generation.
 * @param {Number|null} [ownerPid=null]
 * @param {String|null} [generation=null]
 * @returns {Number|null}
 */
export function parseAntigravityOwnerPid(ownerPid = null, generation = null) {
    if (Number.isInteger(ownerPid) && ownerPid > 0) return ownerPid;
    if (typeof generation !== 'string') return null;
    const match = generation.match(/^([1-9]\d*):/);
    if (!match) return null;
    const parsed = Number.parseInt(match[1], 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

/**
 * @summary Builds `withOutboxLock` options enabling guarded dead-`ownerPid` orphan reclaim for Antigravity locks
 * without wall-clock TTLs. Only Antigravity App callers stamp `holderMetadata: {ownerPid}`; host daemons pass
 * `stampOwner: false` so they reclaim dead-App orphans without stamping their own PID, while non-Antigravity
 * families remain strictly on dead-PID reclaim alone.
 * @param {Object}      [options]
 * @param {String|null} [options.family='antigravity']
 * @param {Number|null} [options.ownerPid=null]
 * @param {String|null} [options.generation=null]
 * @param {Boolean}     [options.stampOwner=true]
 * @param {AbortSignal|null} [options.signal=null]
 * @param {Object|null} [options.extra=null]
 * @returns {Object|undefined}
 */
export function antigravityOwnerLockOptions({family = 'antigravity', ownerPid = null, generation = null, stampOwner = true, signal = null, extra = null} = {}) {
    const isAntigravity = family === 'antigravity';
    const validOwnerPid = isAntigravity && stampOwner ? parseAntigravityOwnerPid(ownerPid, generation) : null;
    if (!isAntigravity && !signal && !extra) return undefined;
    return {
        ...(extra ?? {}),
        ...(signal ? {signal} : {}),
        ...(isAntigravity ? {
            ttlMs: null,
            ...(validOwnerPid ? {holderMetadata: {ownerPid: validOwnerPid}} : {}),
            isHolderStale: (holder, {isAlive}) =>
                Number.isInteger(holder.ownerPid) && holder.ownerPid > 0
                    ? !isAlive(holder.ownerPid)
                    : false
        } : {})
    }
}

/**
 * @summary Runs `fn` under the strict outbox lock; throws a coded timeout error (`OUTBOX_LOCK_TIMEOUT`)
 * and never runs unlocked. Callers default to no TTL unless they explicitly opt into one.
 * @param {String}   filePath
 * @param {Function} fn
 * @param {Object}   [options]
 * @returns {Promise<*>}
 */
export async function withOutboxLock(filePath, fn, options = {}) {
    const acquireTimeoutMs = options.acquireTimeoutMs ?? 10_000;
    const {result}         = await withFileMutex(filePath, fn, {
        ...options,
        acquireTimeoutMs,
        retryIntervalMs    : options.retryIntervalMs ?? 25,
        suffix             : OUTBOX_LOCK_SUFFIX,
        ttlMs              : options.ttlMs ?? null,
        reclaimDeadPid     : true,
        onCorrupt          : 'fail-closed',
        onTimeout          : 'throw',
        timeoutErrorCode   : options.timeoutErrorCode ?? OUTBOX_LOCK_TIMEOUT_CODE,
        timeoutErrorMessage: `outboxLock: could not acquire '${filePath}${OUTBOX_LOCK_SUFFIX}' within ${acquireTimeoutMs}ms — refusing to write unlocked`
    });

    return result
}
