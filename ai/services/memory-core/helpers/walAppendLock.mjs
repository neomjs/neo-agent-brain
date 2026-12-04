import {withFileMutex} from '../../shared/fileMutex.mjs';

/**
 * @module ai/services/memory-core/helpers/walAppendLock
 * @summary Per-segment-file exclusive write-lock for concurrent `appendWalMemory` writers.
 * Delegates to {@link module:ai/services/shared/fileMutex.withFileMutex} with never-fail
 * turn-save semantics: reclaims dead-PID, TTL-exceeded, and corrupt locks, and falls through unlocked.
 */

export const APPEND_LOCK_SUFFIX = '.lock';

/**
 * @summary Runs `fn` under an exclusive lock, or falls through unlocked so turn-save never blocks.
 * @param {String}   filePath
 * @param {Function} fn
 * @param {Object}   [options]
 * @returns {Promise<{result: *, locked: Boolean}>}
 */
export function withAppendLock(filePath, fn, options = {}) {
    return withFileMutex(filePath, fn, {
        ...options,
        suffix          : APPEND_LOCK_SUFFIX,
        ttlMs           : options.ttlMs ?? 2000,
        acquireTimeoutMs: options.acquireTimeoutMs ?? 5000,
        retryIntervalMs : options.retryIntervalMs ?? 15,
        reclaimDeadPid  : true,
        onCorrupt       : 'reclaim',
        onTimeout       : 'run-unlocked',
        onClaimError    : 'run-unlocked'
    })
}
