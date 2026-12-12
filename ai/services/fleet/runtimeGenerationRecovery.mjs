import path                                                              from 'node:path';
import {isDeepStrictEqual}                                               from 'node:util';
import {LAUNCH_ADMISSION_PROTOCOL, readRuntimeGeneration,
        runtimeGenerationPin}                                            from './runtimeGeneration.mjs';
import {assertRuntimeGenerationReferences, waitForRuntimeGenerationReferences} from './runtimeGenerationLease.mjs';

/**
 * @module ai/services/fleet/runtimeGenerationRecovery
 * @summary Boot-time prefetch and reference-guarded recovery helpers for retained runtime generations.
 * Kept separate from {@link module:ai/services/fleet/runtimeGeneration} so the verifier stays
 * self-contained for packaged and minimal-fixture consumers that load only the checker and its contract.
 */

/**
 * @summary Starts concurrent verification of distinct retained runtime directories under a single
 * reference-exclusion guard so recovery overlaps Fleet boot rather than running serially afterwards.
 * @param {Object} options
 * @param {Object|null} options.previous Previous admission journal record.
 * @param {Object} options.currentPin Running generation pin (verified separately via `installedRuntime`).
 * @param {Function} [options.acquireGuard=waitForRuntimeGenerationReferences] Reference-exclusion guard acquirer.
 * @param {Function} [options.verifyRuntime=readRuntimeGeneration] Payload verification seam.
 * @param {AbortSignal} [options.signal] Optional abort signal while waiting for exclusion.
 * @returns {Object|null} Active prefetch handle `{guardPromise, reads, verifyRuntime, release}`, or `null` when nothing retained needs verification.
 */
export function createRetainedRuntimePrefetch({
    previous,
    currentPin,
    acquireGuard  = waitForRuntimeGenerationReferences,
    verifyRuntime = readRuntimeGeneration,
    signal
}) {
    if (!previous?.handoffProved || !currentPin?.directory) return null;
    const retained = new Map();
    for (const saved of previous.snapshot?.generations ?? []) {
        if (saved?.state !== 'active' || !saved.runtime?.directory) continue;
        let retainedPin;
        try { retainedPin = runtimeGenerationPin(saved.runtime) } catch { continue }
        if (isDeepStrictEqual(retainedPin, currentPin)) continue;
        const key = JSON.stringify(retainedPin);
        if (!retained.has(key)) retained.set(key, retainedPin.directory);
    }
    if (!retained.size) return null;
    let   guard        = null, released = false;
    const guardPromise = acquireGuard({directory: path.dirname(currentPin.directory), signal}).then(held => { guard = held; return held });
    const reads        = new Map([...retained.entries()].map(([key, dir]) => [key, guardPromise.then(() => verifyRuntime({directory: dir}))]));
    guardPromise.catch(() => {});
    reads.forEach(promise => promise.catch(() => {}));
    return {
        guardPromise,
        reads,
        verifyRuntime,
        async release() {
            if (released) return;
            released = true;
            const held = guard ?? await guardPromise.catch(() => null);
            if (held) held.release();
        }
    }
}

/**
 * @summary Builds the per-recovery verified runtime map seeded from matching boot-time prefetch reads
 * and the already verified running generation so each generation is inventoried at most once per boot.
 * @param {Object} options
 * @param {Object|null} [options.installedRuntime] Bound current runtime from {@link bindCurrentRuntime}.
 * @param {Object|null} [options.prefetch] Active handle from {@link createRetainedRuntimePrefetch}.
 * @param {Function} [options.verifyRuntime=readRuntimeGeneration] Payload verification seam for this recovery.
 * @returns {Map<String, Promise<Object>>} Seeded map keyed by canonical pin JSON.
 */
export function seedVerifiedRuntimeMap({installedRuntime = null, prefetch = null, verifyRuntime = readRuntimeGeneration} = {}) {
    const verified = new Map(),
          current  = installedRuntime?.verified ??
              (installedRuntime?.generation?.compatibility?.launchProtocol === LAUNCH_ADMISSION_PROTOCOL &&
                  typeof installedRuntime.verify !== 'function' ? installedRuntime.generation : null);
    if (prefetch?.reads && prefetch.verifyRuntime === verifyRuntime) {
        for (const [key, promise] of prefetch.reads) verified.set(key, promise);
    }
    if (current) verified.set(JSON.stringify(runtimeGenerationPin(current)), Promise.resolve(current));
    return verified
}

/**
 * @summary Executes a guarded runtime recovery callback using an active boot prefetch guard when present,
 * or acquiring a fresh reference-exclusion guard otherwise, asserting exclusion and releasing in `finally`.
 * @param {Object} options
 * @param {Object|null} [options.installedRuntime] Bound current runtime.
 * @param {Object|null} [options.prefetch] Explicit handle from {@link createRetainedRuntimePrefetch}.
 * @param {String} [options.directory] Canonical parent directory of the running runtime generation.
 * @param {Function} [options.acquireGuard=waitForRuntimeGenerationReferences] Reference-exclusion guard acquirer.
 * @param {Function} [options.assertGuard=assertRuntimeGenerationReferences] Reference-exclusion assertion check.
 * @param {AbortSignal} [options.signal] Optional abort signal.
 * @param {Function} options.run Async callback receiving `(guard, activePrefetch)`.
 * @returns {Promise<*>} Result of `run`.
 */
export async function runWithRuntimePrefetch({
    installedRuntime = null,
    prefetch         = null,
    directory        = null,
    acquireGuard     = waitForRuntimeGenerationReferences,
    assertGuard      = assertRuntimeGenerationReferences,
    signal,
    run
}) {
    const activePrefetch = prefetch ?? null;
    const runtimeDir     = directory ?? path.dirname(runtimeGenerationPin(installedRuntime?.generation).directory);
    const guard          = activePrefetch ? await activePrefetch.guardPromise : await acquireGuard({directory: runtimeDir, signal});
    try {
        const result = await run(guard, activePrefetch);
        assertGuard(guard, runtimeDir);
        return result;
    } finally {
        if (activePrefetch) await activePrefetch.release();
        else guard.release();
    }
}
