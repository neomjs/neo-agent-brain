/**
 * @module ai/daemons/wake/primaryWakeSpool
 * @summary Exchanges record keys and receipted outcomes across the receiver/Fleet boundary.
 * The graphless receiver persists the signed envelope. Fleet alone inspects harness databases.
 */
import fs                                            from 'node:fs/promises';
import path                                          from 'node:path';
import {antigravityOwnerLockOptions, withOutboxLock} from './outboxLock.mjs';
import {
    isBatchCapablePrimaryFamily,
    matchesPrimaryWakeMember,
    MAX_PRIMARY_WAKE_BATCH_EVENTS,
    MAX_URGENT_SPOOL_CANDIDATES
} from './primaryWakeBatch.mjs';
import {primaryWakeAttemptRecorded, readPrimarySessionWake} from './primarySessionWake.mjs';
import {TERMINAL_STATES}                                    from './receiverState.mjs';
export {
    isBatchCapablePrimaryFamily,
    MAX_PRIMARY_WAKE_BATCH_EVENTS,
    MAX_URGENT_SPOOL_CANDIDATES
} from './primaryWakeBatch.mjs';
import {readPrivateWakeJson}      from './nativeWakeEnrollment.mjs';
import {
    isSessionRotation,
    routeAdmits,
    SESSION_ROTATE_EVENT_TYPE,
    WAKE_DIGEST_EVENT_TYPE
} from './sessionRotation.mjs';
import {writeFileAtomic}                                   from '../../services/shared/atomicFileWrite.mjs';
import {hasValidPrimarySessionHookFields, isCanonicalPath} from '../../services/fleet/codexHookLauncher.mjs';
import {deriveAgentInstanceHome}                           from '../../services/fleet/deriveAgentInstanceHome.mjs';
import {deriveHarnessWakeAddress}                          from '../../services/fleet/deriveHarnessLaunchSpec.mjs';

const keyPattern             = /^[a-f0-9]{64}$/;
const uuid                   = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SEAT_ID                = /^(?!\.{1,2}$)(?!-)[a-z0-9._-]{1,100}$/;
const MODEL_ID_PATTERN       = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
const PRIMARY_SESSION_FIELDS = Object.freeze([
    'instanceHome', 'appBundle', 'agentId', 'family', 'projectId', 'projectRoot', 'model',
    'hookNodePath', 'hookModulePath', 'hookLauncherPath'
]);

export const ACTIVE_TURN_UNAVAILABLE_REASON = 'native-recipient:active-turn-adapter-unavailable';
export const ACTIVE_TURN_ADAPTER_DEPENDENCY = '#1741';
/** @summary Diagnostic reason emitted when a non-idle Antigravity root has zero transcript growth across `STALLED_ACTIVE_TURN_MS`. */
export const STALLED_ACTIVE_TURN_REASON     = 'native-recipient:stalled-active-turn';
/** @summary Default zero-transcript-growth duration (`15m`) before a busy Antigravity root is flagged as stalled. */
export const STALLED_ACTIVE_TURN_MS         = 15 * 60 * 1000;
/** @summary Diagnostic reason emitted when a staged native wake receives no `.status` or `.result` within `SIDECAR_UNRESPONSIVE_MS`. */
export const SIDECAR_UNRESPONSIVE_REASON    = 'native-recipient:sidecar-unresponsive';
/** @summary Default elapsed time (`60s`) after `hostStagedAt` with no `.status` or `.result` before flagging an unresponsive native recipient. */
export const SIDECAR_UNRESPONSIVE_MS        = 60 * 1000;
export const ROOT_START_CHANGED             = 'selection-root-start-changed';
/**
 * @summary Closed, secret-free refusal taxonomy returned by `verifyCodexWakeAdmission` when
 * Codex wake-hook admission cannot be proved.
 * @type {ReadonlyArray<String>}
 */
export const CODEX_HOOK_ADMISSION_REASONS   = Object.freeze([
    'codex-hook-missing',
    'codex-hook-disabled',
    'codex-hook-untrusted',
    'codex-hook-modified',
    'codex-hook-awaiting-presence',
    'codex-hook-inventory-unavailable'
]);
/** @summary Closed native-recipient diagnostic reasons emitted when Codex wake-hook admission fails. */
export const CODEX_HOOK_DIAGNOSTIC_REASONS  = Object.freeze([
    'native-recipient:codex-hook-missing',
    'native-recipient:codex-hook-disabled',
    'native-recipient:codex-hook-untrusted',
    'native-recipient:codex-hook-modified',
    'native-recipient:codex-hook-awaiting-presence',
    'native-recipient:codex-hook-inventory-unavailable'
]);
/** @summary Diagnostic reason emitted when a native Antigravity rotation waits for the bound root turn to go idle. */
export const ROTATION_WAITING_FOR_IDLE_REASON      = 'native-recipient:rotation-waiting-for-idle';
/** @summary Diagnostic reason emitted when the sidecar lacks a valid loopback LS address or CSRF token for rotation. */
export const ROTATION_CAPABILITY_UNAVAILABLE_REASON = 'native-recipient:rotation-capability-unavailable';
/** @summary Diagnostic reason emitted when a rotated Antigravity conversation exists but `.starts.json` root registration has not durably completed yet. */
export const ROTATION_REGISTRATION_PENDING_REASON   = 'native-recipient:rotation-registration-pending';
export const NATIVE_DISPATCH_REASONS        = Object.freeze([
    'native-recipient:resident-unavailable',
    'native-recipient:selection-unavailable',
    `native-recipient:${ROOT_START_CHANGED}`,
    ACTIVE_TURN_UNAVAILABLE_REASON,
    STALLED_ACTIVE_TURN_REASON,
    ROTATION_WAITING_FOR_IDLE_REASON,
    ROTATION_CAPABILITY_UNAVAILABLE_REASON,
    ROTATION_REGISTRATION_PENDING_REASON,
    ...CODEX_HOOK_DIAGNOSTIC_REASONS
]);
export const NATIVE_DIAGNOSTIC_REASONS      = Object.freeze([
    ...NATIVE_DISPATCH_REASONS,
    'native-recipient:receipt-unproven',
    'native-recipient:awaiting-readiness',
    SIDECAR_UNRESPONSIVE_REASON
]);

/** @summary Validates a native receipt against the exact signed record and mailbox principal. */
export function hasPrimaryWakeRecipient(recipient, {seat, recordKey}) {
    return recipient?.seat === seat && recipient.recordKey === recordKey &&
        typeof recipient.generation === 'string' && recipient.generation.length > 0 &&
        uuid.test(recipient.threadId ?? '') && uuid.test(recipient.nonce ?? '')
}

/** @summary Resolves a native profile only when its address is the canonical Fleet seat layout. */
export function primaryWakeSeatForAddress({family, instanceAddress, agentId, allowUnmatchedProfile = false} = {}) {
    if (!['codex-desktop', 'antigravity'].includes(family) || typeof instanceAddress !== 'string' ||
        !path.isAbsolute(instanceAddress) || path.normalize(instanceAddress) !== instanceAddress) return null;
    const home   = family === 'codex-desktop' ? path.dirname(instanceAddress) : instanceAddress,
          parent = path.dirname(home), seat = path.basename(path.dirname(parent)), root = path.dirname(path.dirname(parent));
    try {
        if ((agentId !== undefined && agentId !== seat) ||
            deriveAgentInstanceHome({instanceRoot:root, agentId:seat, harnessType:family}) !== home ||
            (!allowUnmatchedProfile && deriveHarnessWakeAddress({harnessType:family,instanceHome:home})?.instanceAddress !== instanceAddress)) return null;
        return {agentId:seat, instanceHome:home}
    } catch { return null }
}

/** @summary Validates host-owned `primary-session` route metadata for wake (`codex-desktop`/`antigravity`) or rotation (`antigravity`). */
export function isValidPrimarySessionRoute(route, metadata) {
    const config = route?.adapterConfig?.primarySession,
          admits = routeAdmits(route),
          seat   = primaryWakeSeatForAddress({family: config?.family, instanceAddress: metadata?.instanceAddress, agentId: config?.agentId});

    if (!config || typeof config !== 'object' || Array.isArray(config) ||
        Object.keys(config).some(key => !PRIMARY_SESSION_FIELDS.includes(key)) ||
        !['codex-desktop', 'antigravity'].includes(config.family) ||
        !isCanonicalPath(config.instanceHome) || !isCanonicalPath(config.appBundle) ||
        !hasValidPrimarySessionHookFields(config) ||
        typeof config.agentId !== 'string' || !SEAT_ID.test(config.agentId) ||
        !/^@[a-z0-9][a-z0-9-]*$/.test(route?.agentIdentity || '') ||
        (config.projectRoot !== undefined && !isCanonicalPath(config.projectRoot)) ||
        (config.projectId !== undefined && (typeof config.projectId !== 'string' || !config.projectId)) ||
        (config.model !== undefined && (config.family !== 'antigravity' || typeof config.model !== 'string' || !MODEL_ID_PATTERN.test(config.model))) ||
        metadata?.addressType !== 'userDataDir' || seat?.instanceHome !== config.instanceHome) {
        return false;
    }

    if (route.admits === WAKE_DIGEST_EVENT_TYPE) return true;
    return admits === SESSION_ROTATE_EVENT_TYPE && config.family === 'antigravity' &&
        typeof config.projectId === 'string' && config.projectId.length > 0 && isCanonicalPath(config.projectRoot)
}

/** @summary Derives the ordinary outstanding pointer for a validated mailbox principal. */
export function primaryWakeSpoolPath(stateDir, seat) {
    if (!path.isAbsolute(stateDir || '') || !/^@[a-z0-9][a-z0-9-]*$/.test(seat ?? '')) throw new Error('Invalid native wake spool');
    return path.join(stateDir, 'primary-sessions', seat.slice(1) + '.request.json')
}

/** @summary Derives the independent urgent pointer for a validated mailbox principal. */
export function urgentPrimaryWakeSpoolPath(stateDir, seat) {
    if (!path.isAbsolute(stateDir || '') || !/^@[a-z0-9][a-z0-9-]*$/.test(seat ?? '')) throw new Error('Invalid native wake spool');
    return path.join(stateDir, 'primary-sessions', seat.slice(1) + '.urgent.request.json')
}

/** @summary Derives the isolated session-rotation pointer for a validated mailbox principal. */
export function primaryRotationSpoolPath(stateDir, seat) {
    if (!path.isAbsolute(stateDir || '') || !/^@[a-z0-9][a-z0-9-]*$/.test(seat ?? '')) throw new Error('Invalid native rotation spool');
    return path.join(stateDir, 'primary-sessions', seat.slice(1) + '.rotate.request.json')
}

/** @summary Derives the durable rotation attempt path for a validated mailbox principal. */
export function primaryRotationAttemptPath(stateDir, seat) {
    if (!path.isAbsolute(stateDir || '') || !/^@[a-z0-9][a-z0-9-]*$/.test(seat ?? '')) throw new Error('Invalid native rotation attempt path');
    return path.join(stateDir, 'primary-sessions', seat.slice(1) + '.json.rotate.json')
}

/**
 * @summary Defer reasons emitted by the host wake spool when another in-flight or staged wake
 * already occupies the target slot (`waiting-for-spool`, before the host chat boundary is reached).
 */
export const SPOOL_CONTENTION_REASONS = Object.freeze([
    'earlier urgent native wake outstanding',
    'urgent native wake outstanding',
    'earlier native wake outstanding'
]);

/**
 * @summary Returns whether a receiver record explicitly carries the stamped `urgent` flag.
 * Pre-PR records lacking `record.urgent` evaluate deterministically to `false` so stale legacy
 * records cannot re-enter urgent preemption or wedge a seat across restarts.
 * @param {Object|null} record
 * @returns {Boolean}
 */
export function isUrgentWakeRecord(record) {
    return record?.urgent === true
}

/**
 * @summary Reads a wake receiver record from live `records/` or `archive/` when supported,
 * falling back to `state.read(key)` for minimal test doubles.
 * @param {Object} state The receiver's record store.
 * @param {String} key   The 64-hex stable record key.
 * @returns {Promise<Object|null>}
 */
export function readWakeRecord(state, key) {
    return typeof state?.readIncludingRetired === 'function'
        ? state.readIncludingRetired(key)
        : state.read(key)
}

/**
 * @summary Keeps a staged pointer occupied until its persisted receipt covers every linked record,
 * or until a staged-but-uncommitted record is superseded into a terminal receiver state (including
 * terminal records retired into `archive/` by `pruneRecords()`).
 * @param {Object|null} entry The selected spool pointer.
 * @param {Object} state The receiver's record store.
 * @param {Object|null} [attempt] The corresponding native attempt, when present.
 * @returns {Promise<Boolean>}
 */
export async function isSpoolPointerActive(entry, state, attempt) {
    if (!entry) return false;
    if (!keyPattern.test(entry.recordKey)) return true;
    try {
        if (attempt?.recordKey === entry.recordKey) {
            if (attempt.members) {
                return attempt.status !== 'delivered' ||
                    !await primaryWakeAttemptRecorded(attempt, async key => (await readWakeRecord(state, key))?.state === 'delivered')
            }

            return attempt.status !== 'delivered' || (await readWakeRecord(state, entry.recordKey))?.state !== 'delivered'
        }

        const record = await readWakeRecord(state, entry.recordKey);
        return !record || !TERMINAL_STATES.has(record.state)
    } catch {
        return true
    }
}

/** @summary Projects `.result` delivery receipts, `.status` hold diagnostics, or unresponsive-recipient expiry for a staged pointer. */
async function readSpoolOutcome(pointer, record, seat, key, {now = Date.now, sidecarUnresponsiveMs = SIDECAR_UNRESPONSIVE_MS, justStaged = false} = {}) {
    const outcome = await readPrivateWakeJson(pointer + '.result');
    if (outcome?.recordKey === key && outcome.subscriptionId === record.subscriptionId &&
        hasPrimaryWakeRecipient(outcome.recipient, {seat, recordKey: key})) {
        return {
            status   : 'delivered',
            recipient: outcome.recipient,
            ...(typeof outcome.recipientObservedAt === 'string' ? {recipientObservedAt: outcome.recipientObservedAt} : {}),
            ...(outcome.acknowledged === false ? {acknowledged: false} : {})
        }
    }
    const markStaged = out => {
        if (justStaged) Object.defineProperty(out, 'pointerStaged', {value: true, enumerable: false});
        return out
    };
    const diagnostic = await readPrivateWakeJson(pointer + '.status');
    if (diagnostic?.recordKey === key && diagnostic.subscriptionId === record.subscriptionId &&
        NATIVE_DIAGNOSTIC_REASONS.includes(diagnostic.reason)) {
        const validIso = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
        return markStaged({
            status: 'pending',
            reason: diagnostic.reason,
            ...(diagnostic.dependency ? {dependency: diagnostic.dependency} : {}),
            ...(validIso(diagnostic.holdStartedAt) ? {holdStartedAt: diagnostic.holdStartedAt} : {}),
            ...(validIso(diagnostic.lastTranscriptGrowthAt) ? {lastTranscriptGrowthAt: diagnostic.lastTranscriptGrowthAt} : {})
        })
    }
    if (!justStaged) {
        const stagedAtMs = typeof record.hostStagedAt === 'string' ? Date.parse(record.hostStagedAt) : NaN,
              nowMs      = typeof now === 'function' ? now() : now;
        if (Number.isFinite(stagedAtMs) && Number.isFinite(nowMs) &&
            Number.isFinite(sidecarUnresponsiveMs) && sidecarUnresponsiveMs >= 0 &&
            nowMs - stagedAtMs >= sidecarUnresponsiveMs) {
            return {status: 'pending', reason: SIDECAR_UNRESPONSIVE_REASON}
        }
    }
    return markStaged({status: 'pending', reason: 'awaiting the native recipient'})
}

/**
 * @summary Reads a completed native batch's authoritative receipt for an original receiver record.
 * The Fleet slot survives a lost spool publication or a removed subscription. Reading it cannot
 * admit a future send. Legacy dispatch and ordinary singleton settlements still use spool results.
 * @param {Object} record The immutable signed envelope's receiver record.
 * @param {String} stateDir The receiver's local state directory.
 * @param {Map} receipts Pass-local cache of each seat's private attempt snapshot.
 * @returns {Promise<Object|null>}
 */
/**
 * @summary Checks whether durable sidecar attempt state proves a rotation for `record` has already
 * dispatched or created a conversation, so receiver expiry never drops post-creation registration
 * recovery or ambiguous-creation reconciliation across drain ordering or receiver restarts.
 * @param {Object} record
 * @param {String} stateDir
 * @returns {Promise<Boolean>}
 */
export async function hasPrimaryRotationCreatedAttempt(record, stateDir) {
    const seat = record?.route?.agentIdentity || record?.envelope?.agentIdentity,
          key  = record?.recordKey;

    if (!seat || !keyPattern.test(key || '')) return false;

    let attempt;
    try {
        attempt = await readPrivateWakeJson(primaryRotationAttemptPath(stateDir, seat))
    } catch {
        return false
    }

    if (!attempt || attempt.recordKey !== key || attempt.subscriptionId !== record.subscriptionId) {
        return false
    }

    if ((attempt.status === 'pending_registration' || attempt.status === 'delivered') &&
        uuid.test(attempt.threadId || '') && uuid.test(attempt.nonce || '')) {
        return true
    }

    return attempt.status === 'unknown' && attempt.ambiguous === true && uuid.test(attempt.nonce || '')
}

/** @summary Projects `.result` delivery/terminal outcomes or `.status` hold diagnostics for a staged rotation pointer. */
export async function readPrimaryRotationOutcome(record, stateDir) {
    const seat    = record?.route?.agentIdentity,
          key     = record?.recordKey,
          pointer = primaryRotationSpoolPath(stateDir, seat),
          outcome = await readPrivateWakeJson(pointer + '.result');

    if (outcome?.recordKey === key && outcome.subscriptionId === record.subscriptionId) {
        if ((outcome.status === undefined || outcome.status === 'delivered') &&
            hasPrimaryWakeRecipient(outcome.recipient, {seat, recordKey: key})) {
            const bindingState = outcome.bindingState === 'bound' || outcome.bindingState === 'deferred'
                ? outcome.bindingState
                : undefined;
            return {
                status   : 'delivered',
                recipient: outcome.recipient,
                ...(typeof outcome.recipientObservedAt === 'string' ? {recipientObservedAt: outcome.recipientObservedAt} : {}),
                ...(bindingState ? {bindingState} : {})
            }
        }
        if (outcome.status === 'failed' || (outcome.status === 'unknown' && outcome.terminal === true)) {
            return {
                status       : outcome.status,
                terminal     : true,
                outcomeReason: typeof outcome.outcomeReason === 'string' && outcome.outcomeReason
                    ? outcome.outcomeReason
                    : `native-rotation-${outcome.status}`
            }
        }
    }

    const diagnostic = await readPrivateWakeJson(pointer + '.status');
    if (diagnostic?.recordKey === key && diagnostic.subscriptionId === record.subscriptionId &&
        NATIVE_DIAGNOSTIC_REASONS.includes(diagnostic.reason)) {
        return {status: 'pending', reason: diagnostic.reason}
    }
    return {status: 'pending', reason: 'awaiting the native recipient'}
}

/** @summary Stages a signed `session/rotate` record on its isolated per-seat rotation spool without blocking wake pointers. */
export async function stagePrimaryRotation(record, {state, stateDir, lockOptions = null}) {
    const seat          = record.route?.agentIdentity,
          key           = record.recordKey,
          family        = record.route?.adapterConfig?.primarySession?.family ?? null,
          rotatePointer = primaryRotationSpoolPath(stateDir, seat);

    if (!keyPattern.test(key)) throw new Error('Invalid rotation record key');
    await fs.mkdir(path.dirname(rotatePointer), {recursive: true, mode: 0o700});

    return withOutboxLock(rotatePointer, async () => {
        const current = await readPrivateWakeJson(rotatePointer);
        if (current?.recordKey === key) return readPrimaryRotationOutcome(record, stateDir);

        if (current) {
            const prior = keyPattern.test(current.recordKey)
                ? await readWakeRecord(state, current.recordKey).catch(() => null)
                : null;
            if (!prior || !TERMINAL_STATES.has(prior.state)) {
                return {status: 'pending', reason: 'earlier native rotation outstanding'}
            }
        }

        const existingResult = await readPrivateWakeJson(rotatePointer + '.result');
        if (existingResult && existingResult.recordKey !== key) {
            await fs.rm(rotatePointer + '.result', {force: true})
        }
        await fs.rm(rotatePointer + '.status', {force: true});
        await writeFileAtomic(rotatePointer, JSON.stringify({recordKey: key}), {mode: 0o600, fsync: true});
        return readPrimaryRotationOutcome(record, stateDir)
    }, antigravityOwnerLockOptions({family, stampOwner: false, extra: lockOptions}))
}

export async function readPrimaryWakeBatchReceipt(record, stateDir, receipts) {
    if (isSessionRotation(record?.envelope)) {
        const outcome = await readPrimaryRotationOutcome(record, stateDir).catch(() => null);
        return outcome?.status === 'delivered' ? outcome : null
    }
    if (!record.nativeStatus) return null;
    const seat      = record.route?.agentIdentity,
          statePath = path.join(path.dirname(primaryWakeSpoolPath(stateDir, seat)), seat.slice(1) + '.json');
    if (!receipts.has(seat)) receipts.set(seat, readPrimarySessionWake({statePath}));
    const batched = batchReceipt(record, await receipts.get(seat));
    if (batched) return batched;
    if (!isUrgentWakeRecord(record)) return null;
    const urgentPointer = urgentPrimaryWakeSpoolPath(stateDir, seat),
          currentUrgent = await readPrivateWakeJson(urgentPointer);
    if (currentUrgent?.recordKey !== record.recordKey) return null;
    const outcome = await readSpoolOutcome(urgentPointer, record, seat, record.recordKey);
    return outcome.status === 'delivered' ? outcome : null
}

/** @summary Projects one member from the exact completed native attempt and its immutable binding. */
function batchReceipt(record, sessionState) {
    const {binding} = sessionState ?? {},
          attempt   = isUrgentWakeRecord(record) ? sessionState?.urgentInflight : sessionState?.inflight;
    if (attempt?.status !== 'delivered' || !Array.isArray(attempt.members) ||
        !attempt.members.some(member => matchesPrimaryWakeMember(record, member)) ||
        !isBatchCapablePrimaryFamily(binding?.family) || binding.seat !== record.route?.agentIdentity ||
        binding.seat !== record.envelope?.agentIdentity) return null;

    const recipient = {seat:binding.seat, generation:binding.generation, threadId:binding.threadId,
        recordKey:record.recordKey, nonce:attempt.nonce};
    if (!hasPrimaryWakeRecipient(recipient, {seat:binding.seat, recordKey:record.recordKey})) return null;
    return {
        status: 'delivered',
        recipient,
        ...(typeof attempt.recipientObservedAt === 'string' ? {recipientObservedAt:attempt.recipientObservedAt} : {}),
        ...(attempt.acknowledged === false ? {acknowledged:false} : {})
    }
}

/** @summary Stages a signed record for host consumption, routing `session/rotate` to its isolated spool and wakes to ordinary/urgent pointers. */
export async function stagePrimaryWake(record, {state, stateDir, now = Date.now, sidecarUnresponsiveMs = SIDECAR_UNRESPONSIVE_MS, lockOptions = null}) {
    if (isSessionRotation(record?.envelope)) {
        return stagePrimaryRotation(record, {state, stateDir, lockOptions})
    }
    const
        seat             = record.route?.agentIdentity,
        key              = record.recordKey,
        family           = record.route?.adapterConfig?.primarySession?.family ?? null,
        normalPointer    = primaryWakeSpoolPath(stateDir, seat),
        urgentPointer    = urgentPrimaryWakeSpoolPath(stateDir, seat),
        sessionStatePath = path.join(stateDir, 'primary-sessions', seat.slice(1) + '.json');

    if (!keyPattern.test(key)) throw new Error('Invalid wake record key');
    await fs.mkdir(path.dirname(normalPointer), {recursive: true, mode: 0o700});

    return withOutboxLock(normalPointer, async () => {
        const
            currentNormal = await readPrivateWakeJson(normalPointer),
            currentUrgent = await readPrivateWakeJson(urgentPointer),
            sessionState  = await readPrivateWakeJson(sessionStatePath),
            urgentAttempt = sessionState?.urgentInflight,
            urgent        = isUrgentWakeRecord(record) || currentUrgent?.recordKey === key || urgentAttempt?.recordKey === key;

        if (urgent) {
            const receipt = batchReceipt(record, sessionState);
            if (receipt) return receipt;
            let justStaged = false;
            if (currentUrgent?.recordKey !== key) {
                if (await isSpoolPointerActive(currentUrgent, state, urgentAttempt)) {
                    if (isBatchCapablePrimaryFamily(record.route?.adapterConfig?.primarySession?.family) &&
                        urgentAttempt?.recordKey !== currentUrgent.recordKey && !record.expectedRecipient && !record.nativeInitiatedAt) {
                        const candidates = Array.isArray(currentUrgent.candidates) ? currentUrgent.candidates : [];
                        if (!candidates.includes(key)) {
                            const anchor = await state.read(currentUrgent.recordKey).catch(() => null);
                            if (anchor?.subscriptionId === record.subscriptionId) {
                                const nextCandidates = candidates.length < MAX_URGENT_SPOOL_CANDIDATES
                                    ? [...candidates, key]
                                    : [...candidates.slice(0, MAX_PRIMARY_WAKE_BATCH_EVENTS - 1),
                                        ...candidates.slice(-(MAX_URGENT_SPOOL_CANDIDATES - MAX_PRIMARY_WAKE_BATCH_EVENTS)), key];
                                await writeFileAtomic(urgentPointer, JSON.stringify({...currentUrgent, candidates: nextCandidates}),
                                    {mode: 0o600, fsync: true})
                            }
                        }
                    }
                    return {status: 'pending', reason: 'earlier urgent native wake outstanding'}
                }
                if (currentNormal?.recordKey && currentNormal.recordKey !== key &&
                    sessionState?.inflight?.recordKey !== currentNormal.recordKey) {
                    await fs.rm(normalPointer, {force: true});
                    await fs.rm(normalPointer + '.status', {force: true});
                }
                await fs.rm(urgentPointer + '.status', {force: true});
                await writeFileAtomic(urgentPointer, JSON.stringify({recordKey: key, urgent: true}), {mode: 0o600, fsync: true});
                justStaged = true
            }
            return readSpoolOutcome(urgentPointer, record, seat, key, {now, sidecarUnresponsiveMs, justStaged})
        }

        const receipt = batchReceipt(record, sessionState);
        if (receipt) return receipt;
        if (currentNormal?.recordKey === key) return readSpoolOutcome(normalPointer, record, seat, key, {now, sidecarUnresponsiveMs, justStaged: false});
        const attempt = sessionState?.inflight;

        if (sessionState?.inflight?.recordKey !== key && currentUrgent?.recordKey !== key) {
            if (await isSpoolPointerActive(currentUrgent, state, urgentAttempt)) {
                return {status: 'pending', reason: 'urgent native wake outstanding'}
            }
            if (currentUrgent) {
                await fs.rm(urgentPointer, {force: true});
                await fs.rm(urgentPointer + '.status', {force: true})
            }
        }

        if (await isSpoolPointerActive(currentNormal, state, attempt)) {
            // The receiver adds candidates only after admitting the original record to its native adapter.
            // Once Fleet commits the attempt, the queue can no longer change its membership.
            if (isBatchCapablePrimaryFamily(record.route?.adapterConfig?.primarySession?.family) &&
                attempt?.recordKey !== currentNormal.recordKey && !record.expectedRecipient && !record.nativeInitiatedAt) {
                const candidates = Array.isArray(currentNormal.candidates) ? currentNormal.candidates : [];
                if (candidates.length < MAX_PRIMARY_WAKE_BATCH_EVENTS - 1 && !candidates.includes(key)) {
                    const anchor = await state.read(currentNormal.recordKey).catch(() => null);

                    if (anchor?.subscriptionId === record.subscriptionId) {
                        await writeFileAtomic(normalPointer, JSON.stringify({...currentNormal, candidates: [...candidates, key]}),
                            {mode: 0o600, fsync: true})
                    }
                }
            }

            return {status: 'pending', reason: 'earlier native wake outstanding'}
        }

        await fs.rm(normalPointer + '.status', {force: true});
        await writeFileAtomic(normalPointer, JSON.stringify({recordKey: key}), {mode: 0o600, fsync: true});
        return readSpoolOutcome(normalPointer, record, seat, key, {now, sidecarUnresponsiveMs, justStaged: true})
    }, antigravityOwnerLockOptions({family, stampOwner: false, extra: lockOptions}))
}

/**
 * @summary Builds the pending-state transition patch and one-shot unresponsive warning for a deferred native wake.
 * @param {Object} options
 * @param {Object} options.record
 * @param {Object|null} options.result
 * @param {'pending'|'unknown'} options.outcome
 * @param {String} options.attemptIso
 * @param {String|null} options.blockedByWake
 * @param {Object|null} [options.expectedRecipient]
 * @param {Object} [options.pendingGatePatch]
 * @returns {{patch: Object, unresponsiveWarning: String|null}}
 */
export function buildNativePendingTransition({record, result, outcome, attemptIso, blockedByWake, expectedRecipient = null, pendingGatePatch = {}}) {
    const
        deferReason     = String(result?.reason || 'primary-session-unresolved'),
        spoolBlocked    = SPOOL_CONTENTION_REASONS.includes(deferReason),
        awaitingReceipt = outcome === 'unknown' || deferReason === 'native-recipient:receipt-unproven',
        waitStage       = awaitingReceipt
            ? 'waiting-for-receipt'
            : (spoolBlocked ? 'waiting-for-spool' : 'waiting-for-chat-boundary'),
        namedDependency = result?.dependency || (deferReason === ACTIVE_TURN_UNAVAILABLE_REASON ? ACTIVE_TURN_ADAPTER_DEPENDENCY : null),
        validIso        = value => typeof value === 'string' && Number.isFinite(Date.parse(value)),
        holdStartedAt   = !awaitingReceipt && !spoolBlocked && validIso(result?.holdStartedAt) ? result.holdStartedAt : null,
        growthAt        = holdStartedAt && validIso(result?.lastTranscriptGrowthAt) ? result.lastTranscriptGrowthAt : null,
        stagedAt        = spoolBlocked
            ? record.hostStagedAt
            : (result?.pointerStaged === true || record.waitStage === 'waiting-for-spool' ? attemptIso : (record.hostStagedAt || attemptIso)),
        unresponsiveWarning = deferReason === SIDECAR_UNRESPONSIVE_REASON && record.deferReason !== SIDECAR_UNRESPONSIVE_REASON
            ? `[Wake Receiver] native recipient unresponsive for ${record.subscriptionId} (${record.route?.agentIdentity}): staged since ${stagedAt} with no .status or .result`
            : null;

    return {
        patch: {
            deferReason,
            nativeStatus          : outcome,
            ...(stagedAt ? {hostStagedAt: stagedAt} : {}),
            waitStage,
            namedDependency       : namedDependency || null,
            holdStartedAt,
            lastTranscriptGrowthAt: growthAt,
            blockedByWake,
            ...(awaitingReceipt ? {nativeInitiatedAt: record.nativeInitiatedAt || attemptIso} : {}),
            ...(expectedRecipient ? {expectedRecipient} : {}),
            ...pendingGatePatch
        },
        unresponsiveWarning
    }
}
