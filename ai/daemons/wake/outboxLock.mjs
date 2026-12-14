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
