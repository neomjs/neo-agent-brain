import fs                                                          from 'node:fs';
import path                                                        from 'node:path';
import {isDeepStrictEqual}                                         from 'node:util';
import {LAUNCH_ADMISSION_REASONS}                                  from '../../../src/fleet/contract/launchAdmission.mjs';
import {HARNESS_GENERATION_FAMILIES}                               from './harnessGeneration.mjs';
import {createResidentMcpInputOwner, restoreLaunchCredentialOwner} from './launchCredentialOwners.mjs';
import {recoverLaunchProfileGrants}                                from './launchProfileCustody.mjs';
import {LAUNCH_ADMISSION_PROTOCOL, readRuntimeGeneration,
        readRuntimeGenerationRecord, runtimeGenerationPin}                   from './runtimeGeneration.mjs';
import {assertRuntimeGenerationReferences, waitForRuntimeGenerationReferences} from './runtimeGenerationLease.mjs';

/**
 * @module ai/services/fleet/runtimeGenerationRecovery
 * @summary Boot-time prefetch, reference-guarded custody recovery, original-input reconstruction,
 * and handoff survivor verification for retained runtime generations. Kept separate from
 * {@link module:ai/services/fleet/runtimeGeneration} so the verifier stays self-contained for
 * packaged and minimal-fixture consumers that load only the checker and its contract.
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

/** @summary True when `record` is still the active tracked lifecycle record matching `start`. */
const isMatchingTrackedStart = (lifecycle, record, start, adopted = true) =>
    Boolean(record) && lifecycle.processes.get(start.agentId) === record && lifecycle.matchesRuntimeStart(record, start, {adopted});

/**
 * @summary Reads, caches, and validates a runtime generation against its pinned descriptor and protocol.
 * @param {Object} options `{verified, pin, read}`
 * @returns {Promise<Boolean>} True when the read runtime matches `pin` and `LAUNCH_ADMISSION_PROTOCOL`.
 */
export async function verifyRuntimePin({verified, pin, read}) {
    const key = JSON.stringify(pin);
    if (!verified.has(key)) verified.set(key, Promise.resolve().then(() => read({directory: pin.directory})));
    const runtime = await verified.get(key);
    return Boolean(runtime) && isDeepStrictEqual(runtimeGenerationPin(runtime), pin) &&
        runtime.compatibility?.launchProtocol === LAUNCH_ADMISSION_PROTOCOL
}

/**
 * @summary Reads the original launch profile and reconstructs transient credential/resident input owners
 * and a liveness probe for recovery (`adopted: true`) or handoff (`adopted: false`).
 * @param {Object} options `{lifecycle, start, saved, tenantService, readGrants, adopted}`
 * @returns {Promise<{capabilities: Object, owners: Object, residentInputs: Object, probe: Function}>}
 */
export async function readOriginalRuntimeInputs({
    lifecycle, start, saved, tenantService, readGrants = recoverLaunchProfileGrants, adopted = true
}) {
    const record = lifecycle.processes.get(start.agentId), registry = lifecycle.getRegistry();
    if (!isMatchingTrackedStart(lifecycle, record, start, adopted)) throw new Error('original Start record missing or changed');
    const capabilities = await readGrants({managedRoot: fs.realpathSync(lifecycle.getInstanceRoot()),
        instanceHome: record.instanceHome, workspaceRoot: record.cwd, binding: start.profile});
    const owners = Object.fromEntries(Object.entries(saved.credentialBindings).map(([name, binding]) =>
        [name, restoreLaunchCredentialOwner(binding, {registry, tenantService})]));
    const residentInputs = Object.fromEntries(Object.entries(saved.residentBindings).map(([key, source]) =>
        [key, createResidentMcpInputOwner({binding: source.binding, names: source.names, read: () => lifecycle.readResidentMcpInput(key)})]));
    const probe = () => isMatchingTrackedStart(lifecycle, record, start, adopted) &&
        !record.runtimeUnresolved ? lifecycle.probeSeat(record) : 'unknown';
    return {capabilities, owners, residentInputs, probe}
}

/**
 * @summary Verifies retained runtime pins, restores original launch admissions, runs the post-recovery
 * record pass for non-restored seats, and persists the resulting admission snapshot.
 * @param {Object} options `{lifecycle, tenantService, verifyRuntime, readGrants, runtimeReferenceGuard, prefetch}`
 * @returns {Promise<Object[]>} Admission dispositions.
 */
export async function verifyRecoveredRuntimeSeats({
    lifecycle, tenantService, verifyRuntime = readRuntimeGeneration, readGrants = recoverLaunchProfileGrants,
    runtimeReferenceGuard, prefetch = null
}) {
    const
        admission  = lifecycle.getLaunchAdmission(),
        previous   = admission.journal.previous,
        verified   = seedVerifiedRuntimeMap({installedRuntime: lifecycle.installedRuntime, prefetch, verifyRuntime}),
        currentPin = lifecycle.installedRuntime?.generation ? runtimeGenerationPin(lifecycle.installedRuntime.generation) : null,
        readRecord = async options => (await readRuntimeGenerationRecord(options)) ??
            (verifyRuntime !== readRuntimeGeneration ? verifyRuntime(options) : null);

    const verifyPin = async (start, read = verifyRuntime) => {
        const record = lifecycle.processes.get(start.agentId);
        if (!isMatchingTrackedStart(lifecycle, record, start)) return false;
        const useInstalled = read === verifyRuntime && isDeepStrictEqual(start.runtime, currentPin) && typeof lifecycle.installedRuntime?.verify === 'function';
        try {
            const pinValid = await verifyRuntimePin({verified, pin: start.runtime,
                read: useInstalled ? () => lifecycle.installedRuntime.verify(verifyRuntime) : read});
            record.runtimeUnresolved = !pinValid || !isMatchingTrackedStart(lifecycle, record, start) || lifecycle.probeSeat(record) !== 'live';
        } catch {}
        return !record.runtimeUnresolved
    };

    const dispositions = await admission.recover({registry: lifecycle.getRegistry(), runtimeReferenceGuard, restoreSeat: async (start, saved) => {
        if (!await verifyPin(start, verifyRuntime)) throw new Error('runtime pin unverified');
        return readOriginalRuntimeInputs({lifecycle, start, saved, tenantService, readGrants})
    }});
    await Promise.all((previous?.snapshot.seats ?? []).map(({start}) => verifyPin(start, readRecord)));
    admission.persistAdmission();
    return dispositions
}

/**
 * @summary Produces one surviving seat's handoff verdict, preserving `adopted: false` so live child
 * processes started by this Fleet qualify for handoff alongside adopted seats.
 * @param {Object} options `{lifecycle, record, start, admission, verified, tenantService, verifyRuntime, readGrants}`
 * @returns {Promise<{unprovedServers: Array<[String, String]>}>} `[serverKey, reason]` pairs to revoke.
 */
export async function verifySurvivor({lifecycle, record, start, admission, verified, tenantService, verifyRuntime, readGrants}) {
    const unprovedServers = [];
    if (record.runtimeUnresolved || !lifecycle.matchesRuntimeStart(record, start, {adopted: false}) || lifecycle.probeSeat(record) !== 'live') {
        throw new Error(`seat ${record.id} is not a live original Start`)
    }
    if (!await verifyRuntimePin({verified, pin: start.runtime, read: verifyRuntime})) throw new Error(`runtime pin changed: ${record.id}`);
    if (!start.admissionGeneration) return {unprovedServers};
    const saved = admission.admissionSnapshot().generations.find(row => row.id === start.admissionGeneration);
    if (saved?.state === 'revoked' || saved?.state === 'stale') return {unprovedServers};
    if (saved?.state !== 'active') throw new Error(`admission generation missing: ${record.id}`);
    const recovered = await readOriginalRuntimeInputs({lifecycle, start, saved, tenantService, readGrants, adopted: false});
    for (const server of admission.recoverServers({saved, start, recovered}).values()) {
        if (server.state === 'revoked') continue;
        const resident = recovered.residentInputs[server.key], env = resident ? resident.read() : {},
              missing  = env === null || server.resident.some(name => server.required.includes(name) && typeof env[name] !== 'string'),
              values   = missing ? null : server.owned.map(name => recovered.owners[name].resolve());
        if (missing || values.some(value => typeof value !== 'string' || !value.trim())) {
            unprovedServers.push([server.key, LAUNCH_ADMISSION_REASONS.CREDENTIAL_MISSING]);
            continue
        }
        const port   = typeof env.NEO_NL_PORT === 'string' && /^[1-9][0-9]{0,4}$/.test(env.NEO_NL_PORT) ? Number(env.NEO_NL_PORT) : null,
              proofs = await Promise.all(server.owned.map((name, index) => admission.prove(admission.generations.get(start.agentId), name, values[index], port)));
        if (proofs.some(row => row.verdict !== 'proved') || resident && !resident.matches()) {
            unprovedServers.push([server.key, LAUNCH_ADMISSION_REASONS.RECOVERY_UNVERIFIED])
        }
    }
    if (recovered.probe() !== 'live') throw new Error(`process not live: ${record.id}`);
    return {unprovedServers}
}

/**
 * @summary Verifies all surviving seats in parallel before the issuer seals handoff succession,
 * revoking only unproved seats or server grants and reporting each settled outcome to `witness`.
 * @param {Object} options `{lifecycle, tenantService, verifyRuntime, readGrants, witness}`
 * @returns {Promise<void>}
 */
export async function verifyHandoffSurvivors({
    lifecycle, tenantService, verifyRuntime = readRuntimeGenerationRecord, readGrants = recoverLaunchProfileGrants, witness
}) {
    if (lifecycle.pendingStarts.size) throw new Error('a Start is pending');
    lifecycle.adoptLeasedSeats();
    const admission = lifecycle.getLaunchAdmission(), verified = new Map(), survivors = [];
    for (const record of lifecycle.processes.values()) {
        if (record.state === 'stopped' && !record.ownershipUnresolved && !record.cleanupUnresolved) continue;
        const start = record.runtimeStart;
        if (!start && record.pid == null && !record.child && !record.adopted && !record.ownershipUnresolved && !record.cleanupUnresolved) continue;
        if (!start) throw new Error(`seat ${record.id} is not a live original Start`);
        survivors.push([record, start])
    }
    const outcomes = await Promise.allSettled(survivors.map(async ([record, start]) => {
        const verdict = await verifySurvivor({lifecycle, record, start, admission, verified, tenantService, verifyRuntime, readGrants})
            .catch(error => ({unproved: error?.message || 'unproved'}));
        // The revocations sit outside the verdict, so a failed durable write still refuses the handoff.
        if (verdict.unproved) {
            record.runtimeUnresolved = true;
            if (start.admissionGeneration) admission.revoke(start.agentId, LAUNCH_ADMISSION_REASONS.RECOVERY_UNVERIFIED, {generation: start.admissionGeneration});
            witness(`survivor ${start.agentId}: unresolved (${verdict.unproved})`);
            return
        }
        for (const [key, reason] of verdict.unprovedServers) {
            admission.revokeServerGrant(start.agentId, key, reason, {generation: start.admissionGeneration})
        }
        witness(`survivor ${start.agentId}: ${verdict.unprovedServers.length ? verdict.unprovedServers.map(([key]) => key).join(', ') + ' revoked' : 'verified'}`)
    }));
    const failed = outcomes.find(outcome => outcome.status === 'rejected');
    if (failed) throw failed.reason
}

/** @summary True when `harnessType` is a family managed by harness generations. */
export const hasGenerationFamily = harnessType => Object.hasOwn(HARNESS_GENERATION_FAMILIES, harnessType);

/** @summary Formats a harness generation id to its 12-character log prefix. */
export const shortGenerationId = id => String(id).slice(0, 12);

/**
 * @summary Whether a Start's launch admission owns the seat's Bridge token. A packaged Start whose admission plan
 * enables `neural-link` gets a renewing owner ({@link FleetLifecycleService#launchAdmissionOwners}): every launch
 * redeems a token minted for it, so the seat env carries no static copy.
 * @param {Object|null} runtimeGeneration The Start's packaged runtime, or the pin its record keeps.
 * @param {Object|null} launchAdmission The Start's `{generation, plan, …}` admission.
 * @returns {Boolean}
 */
export function admissionOwnsBridgeToken(runtimeGeneration, launchAdmission) {
    return Boolean(runtimeGeneration) && launchAdmission?.plan.some(row => row.key === 'neural-link' && row.enabled) === true
}
