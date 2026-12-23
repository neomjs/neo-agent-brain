/**
 * @module ai/daemons/wake/fleetPrimarySessionWake
 * @summary Delivers an accepted receiver record to the newest started main session of its live Fleet instance.
 * The signed event identifies a peer. Only the host manifest, admitted bundle and live process lease
 * supply local paths. An opt-in is scoped to one Fleet agent and one receiver state directory.
 */
import {execFile}                                    from 'node:child_process';
import {randomUUID}                                  from 'node:crypto';
import fs                                            from 'node:fs/promises';
import os                                            from 'node:os';
import path                                          from 'node:path';
import {isDeepStrictEqual, promisify}                from 'node:util';
import {deriveCodexHome, guiProfileDir}              from '../../services/fleet/deriveHarnessLaunchSpec.mjs';
import {codexWakePullPath}                           from '../../services/fleet/codexHookLauncher.mjs';
import {writeFileAtomic}                             from '../../services/shared/atomicFileWrite.mjs';
import * as antigravity                              from './antigravitySessionWake.mjs';
import {executeAntigravitySessionRotation}           from './antigravitySessionRotation.mjs';
import * as codex                                    from './codexSessionWake.mjs';
import {formatLocalWakeDigest}                       from './localWakeAdapters.mjs';
import {isIdleOnlyEnvelope}                          from './contextGatePolicy.mjs';
import {antigravityOwnerLockOptions, withOutboxLock} from './outboxLock.mjs';
import {
    isUrgentWakeEnvelope,
    SOURCE_EVENTS_HANDLED_REASON
} from '../../services/memory-core/wakeCoalescePolicy.mjs';
import {
    formatPrimaryWakeBatch,
    isBatchCapablePrimaryFamily,
    matchesPrimaryWakeMember,
    MAX_PRIMARY_WAKE_BATCH_EVENTS,
    MAX_URGENT_SPOOL_CANDIDATES,
    selectPrimaryWakeBatch,
    selectUrgentPrimaryWakeBatch,
    selectUrgentPrimaryWakeTurn
} from './primaryWakeBatch.mjs';
import {
    bindPrimarySession,
    deliverPrimarySessionWake,
    primaryWakeAttemptRecorded,
    readPrimarySessionWake
} from './primarySessionWake.mjs';
import {
    ACTIVE_TURN_ADAPTER_DEPENDENCY,
    ACTIVE_TURN_UNAVAILABLE_REASON,
    CODEX_HOOK_DIAGNOSTIC_REASONS,
    hasPrimaryWakeRecipient,
    isSpoolPointerActive,
    isUrgentWakeRecord,
    NATIVE_DIAGNOSTIC_REASONS,
    NATIVE_DISPATCH_REASONS,
    primaryRotationAttemptPath,
    primaryRotationSpoolPath,
    primaryWakeSpoolPath,
    readWakeRecord,
    ROOT_START_CHANGED,
    STALLED_ACTIVE_TURN_MS,
    STALLED_ACTIVE_TURN_REASON,
    urgentPrimaryWakeSpoolPath
} from './primaryWakeSpool.mjs';
import {
    isSessionRotation,
    routeAdmits,
    SESSION_ROTATE_EVENT_TYPE,
    WAKE_DIGEST_EVENT_TYPE
} from './sessionRotation.mjs';
import {TERMINAL_STATES, WakeReceiverState}                      from './receiverState.mjs';
import {observePrimaryWakeSelection}                             from './primaryWakeSelection.mjs';
import {readPrivateWakeJson as readPrivate, readNativeWakeOptIn} from './nativeWakeEnrollment.mjs';
export {enrollNativeWake, readNativeWakeOptIn}                                  from './nativeWakeEnrollment.mjs';

const exec       = promisify(execFile);
const bareFamily = new Set(['antigravity', 'codex-desktop']);
const isKey      = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const UUID       = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const pending    = reason => ({status: 'pending', reason});
const unknown    = reason => ({status: 'unknown', reason});

function absolute(value) {
    return typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value && value !== path.parse(value).root
}

/**
 * @summary Names a failure for a log line by its code or its kind. The message stays out: it can carry local paths.
 * @param {*} error
 * @returns {String}
 */
function failureName(error) {
    return String(error?.code ?? error?.name ?? typeof error)
}

function statePathFor(stateDir, seat) {
    if (!absolute(stateDir) || !/^@[a-z0-9][a-z0-9-]*$/.test(seat)) throw new Error('Invalid receiver seat');
    return path.join(stateDir, 'primary-sessions', seat.slice(1) + '.json')
}

async function processAt(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    const {stdout} = await exec('/bin/ps', ['-ww', '-p', String(pid), '-o', 'stat=,lstart=,command='], {
        timeout: 2000, maxBuffer: 65536, env: {LC_ALL: 'C', TZ: 'UTC'}
    });
    const match = stdout.trim().match(/^(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/);
    return match && !match[1].startsWith('Z') ? {startedAt:match[2].replace(/\s+/g, ' '),command:match[3]} : null
}

/** @summary Re-proves the instance's admitted executable, profile and PID birth time for each send. */
export async function observePrimaryWakeResident(config, inspect = processAt) {
    const {instanceHome, family, appBundle, agentId} = config;
    const lease                                      = await readPrivate(path.join(instanceHome, '.neo-fleet-seat-lease.json'));
    if (!lease || lease.agentId !== agentId || lease.harnessType !== family || !absolute(lease.cwd) ||
        !isKey(lease.harnessGenerationId) || path.basename(path.dirname(appBundle)) !== lease.harnessGenerationId) return null;
    const proc    = await inspect(lease.pid);
    const main    = path.join(appBundle, 'Contents', 'MacOS', family === 'antigravity' ? 'Antigravity' : 'ChatGPT');
    const profile = ' --user-data-dir=' + guiProfileDir(family,instanceHome);
    if (!proc || proc.startedAt !== lease.pidStartedAt || !proc.command.startsWith(main + ' ') ||
        !(proc.command.endsWith(profile) || proc.command.includes(profile + ' '))) return null;
    return {pid: lease.pid, startedAt: proc.startedAt, generation: lease.pid + ':' + proc.startedAt, workspaceRoot: lease.cwd}
}

/** @summary Checks a receiver record's original scope before it enters a native grant. */
function validReceiverRecord(record, subscriptionId, seat) {
    return record?.subscriptionId === subscriptionId && record.route?.agentIdentity === seat &&
        record.envelope?.subscriptionId === subscriptionId && record.envelope.agentIdentity === seat &&
        record.envelope.eventType === 'wake/digest'
}

/** @summary Applies the candidate gates again when admitting or redeeming a frozen ordinary or urgent digest. */
function eligibleBatchRecord(record, subscriptionId, publicRoute, urgent = false) {
    return validReceiverRecord(record, subscriptionId, publicRoute.agentIdentity) &&
        ['pending', 'dispatching'].includes(record.state) && isUrgentWakeRecord(record) === urgent && !isIdleOnlyEnvelope(record.envelope) &&
        isDeepStrictEqual(record.route.harnessTargetMetadata, publicRoute.harnessTargetMetadata) &&
        isDeepStrictEqual(record.route.adapterConfig, publicRoute.adapterConfig)
}

/** @summary Revalidate the receiver's signed high-priority decision at its original acceptance time. */
function eligiblePull(record, subscriptionId, route) {
    return eligibleBatchRecord(record, subscriptionId, route, true) && !record.deferReason?.startsWith('context-gate:') &&
        !record.expectedRecipient && isUrgentWakeEnvelope(record.envelope, Date.parse(record.acceptedAt))
}

function wakeText(nonce) {
    return '[NEO_WAKE_V1:' + nonce + '] [WAKE]'
}

/** @summary Reads the latest real main-session start with the owning harness's native metadata. */
async function latestRoot(config, live, statePath, stateDir, appDataDir, codexTransport, antigravityTransport, seat, inspectResident, signal = null) {
    const {family, instanceHome, projectId} = config;
    const isCodex                           = family === 'codex-desktop';
    const databasePath                      = path.join(appDataDir, 'conversation_summaries.db');
    if (!isCodex && typeof antigravityTransport.reconcileAntigravityStarts === 'function') {
        await antigravityTransport.reconcileAntigravityStarts({
            databasePath,
            appDataDir,
            projectId,
            generation: live.generation,
            statePath,
            stateDir,
            agentId   : config.agentId,
            ...(signal ? {signal} : {})
        }).catch(error => { if (error?.code === 'ABORT_ERR') throw error; return null });
    }
    const target = isCodex
        ? (await codexTransport.listCodexWakeTargets({home:deriveCodexHome({harnessType:family,instanceHome}),workspaceRoot:live.workspaceRoot}))[0]
        : await antigravityTransport.latestAntigravityWakeTarget({instanceHome,appDataDir,databasePath,
            projectId,projectRoot:live.workspaceRoot,generation:live.generation,statePath});
    if (target?.root !== true) return null;
    const observation = await observePrimaryWakeSelection({
        selectionPath:statePath + '.selection.json',seat,family,generation:live.generation,threadId:target.threadId,
        order:isCodex ? target.startedAt : target.startSequence,
        proof:{verified:true,kind:isCodex ? 'codex-start' : 'antigravity-sequence',threadStartMs:isCodex ? target.threadStartMs : undefined},
        verifyContinuity:async () => {
            const {binding} = await readPrimarySessionWake({statePath});
            return binding?.seat === seat && binding.family === family && binding.generation === live.generation &&
                binding.threadId === target.threadId && target.workspaceRoot === live.workspaceRoot
        },
        verifyGeneration:async () => (await inspectResident(config))?.generation === live.generation,
        ...(signal ? {signal} : {})
    });
    if (observation.status === 'accepted') return target;
    if (isCodex && observation.reason === 'root start changed') return {root:false, reason:ROOT_START_CHANGED};
    return null
}

/**
 * @summary Redeems a wake inside its recipient hook. Native transports carry only an opaque nonce.
 * The admission checks the current signed route, current process lifetime, outstanding intent and
 * newest main session before revealing any mailbox data. A refusing old owner leaves the event
 * available for its successor. The private claim is also required alongside the native turn receipt.
 */
export async function consumeNativeWakePrompt({manifestPath,stateDir,agentId,family,threadId,nonce,turnId,pull,
    inspectResident = observePrimaryWakeResident,codexTransport = codex,antigravityTransport = antigravity,
    appDataDir = path.join(os.homedir(),'.gemini','antigravity'), denyOnly = false, expectedGeneration = null}) {
    const denied = {admitted:false};
    if (!UUID.test(nonce ?? '') || !UUID.test(threadId ?? '')) return denied;
    const enrollment = await readNativeWakeOptIn({manifestPath,agentId,family});
    if (!enrollment || enrollment.stateDir !== stateDir) return denied;
    const manifest = await readPrivate(manifestPath);
    const routes   = Object.entries(manifest?.routes ?? {}).filter(([,route]) =>
        route?.harnessTargetMetadata?.adapter === 'primary-session' && routeAdmits(route) === WAKE_DIGEST_EVENT_TYPE &&
        route.adapterConfig?.primarySession?.agentId === agentId && route.adapterConfig.primarySession.family === family);
    if (routes.length !== 1) return denied;
    const [subscriptionId,route] = routes[0], config = route.adapterConfig.primarySession;
    const statePath              = statePathFor(stateDir,route.agentIdentity);
    return withOutboxLock(statePath, async () => {
        const {binding,inflight,urgentInflight} = await readPrimarySessionWake({statePath});
        const isUrgentMatch                     = urgentInflight?.status === 'unknown' && urgentInflight.nonce === nonce,
              isNormalMatch = !isUrgentMatch && inflight?.status === 'unknown' && inflight.nonce === nonce,
              activeAttempt = isUrgentMatch ? urgentInflight : (isNormalMatch ? inflight : null);
        if (!activeAttempt || binding?.threadId !== threadId ||
            binding.seat !== route.agentIdentity || binding.family !== family) return denied;
        const state = new WakeReceiverState({stateDir}), record = await state.read(activeAttempt.recordKey);
        if (!validReceiverRecord(record, subscriptionId, binding.seat) || !['pending','dispatching'].includes(record.state)) return denied;
        const active = family === 'codex-desktop' && activeAttempt.deliveryMode === 'active-turn';
        if (Boolean(pull) !== active) return denied;
        if (active) {
            if (!isUrgentMatch || !config.hookLauncherPath || !UUID.test(turnId) || turnId !== activeAttempt.activeTurnId ||
                pull.home !== deriveCodexHome({harnessType:family, instanceHome:config.instanceHome}) ||
                !eligiblePull(record, subscriptionId, route)) return denied;
            const request = await readPrivate(codexWakePullPath(stateDir, agentId));
            if (request?.nonce !== nonce || request.threadId !== threadId || request.turnId !== turnId ||
                !isKey(request.configHash) || request.configHash !== pull.configHash ||
                !isKey(request.moduleHash) || request.moduleHash !== pull.moduleHash) return denied
        }
        let records;
        if (activeAttempt.members) {
            const publicRoute = {agentIdentity:route.agentIdentity,harnessTargetMetadata:route.harnessTargetMetadata,adapterConfig:route.adapterConfig};
            const members     = activeAttempt.members;
            if ((!isNormalMatch && !(isUrgentMatch && activeAttempt.deliveryMode !== 'active-turn')) ||
                !isBatchCapablePrimaryFamily(family) || !Array.isArray(members) ||
                members.length < 2 || members.length > MAX_PRIMARY_WAKE_BATCH_EVENTS || members[0]?.recordKey !== record.recordKey) return denied;
            records = [];
            for (const member of members) {
                const original = member === members[0] ? record : await state.read(member?.recordKey).catch(() => null);
                if (!eligibleBatchRecord(original, subscriptionId, publicRoute, isUrgentMatch) || !matchesPrimaryWakeMember(original, member)) return denied;
                records.push(original)
            }
            const expected = isUrgentMatch ? selectUrgentPrimaryWakeBatch(records) : selectPrimaryWakeBatch(records);
            if (!isDeepStrictEqual(expected, members)) return denied
        }
        const claimPath = statePath + (isUrgentMatch ? '.urgent.claim.json' : '.claim.json');
        const previous  = await readPrivate(claimPath);
        if (previous?.nonce === nonce) return denied;
        // A correlated hook has spent this marker. Only this exact bound attempt may certify its
        // refusal; a missing Codex turn ID cannot establish a native hook invocation.
        const refuseSpent = async reason => {
            if (active || family === 'codex-desktop' && !UUID.test(turnId ?? '')) return denied;
            return withOutboxLock(manifestPath,async () => {
                const liveRoute = (await readPrivate(manifestPath))?.routes?.[subscriptionId];
                if (!isDeepStrictEqual(liveRoute,route) ||
                    (await readNativeWakeOptIn({manifestPath,agentId,family}))?.stateDir !== stateDir) return denied;
                await writeFileAtomic(claimPath, JSON.stringify({nonce,recordKey:activeAttempt.recordKey,threadId,
                    generation:binding.generation,turnId:typeof turnId === 'string' ? turnId : null,admitted:false,reason}), {mode:0o600,fsync:true});
                return denied
            })
        };
        // The App-owned adapter may report an already-correlated native invocation whose root
        // observer failed. This path cannot grant content or act on a different bound nonce.
        if (denyOnly === true) return family === 'antigravity' && expectedGeneration === binding.generation
            ? refuseSpent('selection-unavailable') : denied;
        const live = await Promise.resolve().then(() => inspectResident(config)).catch(() => null);
        if (!live) return refuseSpent('resident-unavailable');
        if (live.generation !== binding.generation) return denied;
        if (active && !pull.ancestors?.some(item => item.pid === live.pid && item.startedAt.replace(/\s+/g, ' ') === live.startedAt)) return denied;
        let selected;
        try { selected = await latestRoot(config,live,statePath,stateDir,appDataDir,codexTransport,antigravityTransport,binding.seat,inspectResident) }
        catch { return refuseSpent('selection-unavailable') }
        const matches = selected?.root === true && selected.threadId === threadId;
        if (selected?.root !== true) return refuseSpent(selected?.reason || 'selection-unavailable');
        if (active) {
            if (!matches || selected.rolloutPath !== pull.transcriptPath || selected.workspaceRoot !== live.workspaceRoot) return denied;
            const activity = await codexTransport.readCodexWakeActivity({home: pull.home, threadId, receiptOffset: selected.receiptOffset});
            if (activity.state !== 'busy' || activity.turnId !== turnId) return denied;
            const current = await inspectResident(config);
            if (current?.generation !== live.generation || current.workspaceRoot !== live.workspaceRoot) return denied
        }
        // Keep process checks, hook inventory and the reverse lifecycle scan outside the publication lock.
        return withOutboxLock(manifestPath,async () => {
            const liveRoute = (await readPrivate(manifestPath))?.routes?.[subscriptionId];
            if (!isDeepStrictEqual(liveRoute,route) ||
                (await readNativeWakeOptIn({manifestPath,agentId,family}))?.stateDir !== stateDir) return denied;
            // Withdraw before committing. A crash here leaves no claim and no returned content.
            if (active) {
                // A main may have started while scanning or waiting for the lock. Recheck both
                // orderings and the cursor without waiting on SQLite. Defer on any change.
                const [confirmed] = await codexTransport.listCodexWakeTargets({
                    home: pull.home, workspaceRoot: live.workspaceRoot, indexTimeoutMs: 0
                });
                if (!isDeepStrictEqual(confirmed, selected) || performance.now() >= pull.deadline) return denied;
                await fs.unlink(codexWakePullPath(stateDir, agentId))
            }
            const receiptToken = randomUUID(), observedAt = new Date().toISOString();
            await writeFileAtomic(claimPath, JSON.stringify({nonce,receiptToken,recordKey:activeAttempt.recordKey,threadId,generation:binding.generation,
                ...(active ? {cursor:selected.receiptOffset} : {}),
                turnId: typeof turnId === 'string' ? turnId : null, admitted:matches, ...(matches ? {observedAt} : {})}), {mode:0o600,fsync:true});
            return matches ? {admitted:true,digest:(records ? formatPrimaryWakeBatch(records) : formatLocalWakeDigest(record.envelope))+
                '\n[NEO_WAKE_RECEIVED:'+receiptToken+']'} : denied
        }, active ? {acquireTimeoutMs: 250} : {})
    }, antigravityOwnerLockOptions({family, generation: expectedGeneration, extra: pull ? {acquireTimeoutMs: 250} : null}))
}

function resolveClockMs(now) {
    if (typeof now === 'function') {
        const value = now();
        return typeof value === 'number' && Number.isFinite(value) ? value : Date.now()
    }
    if (typeof now === 'number' && Number.isFinite(now)) return now;
    if (typeof now === 'string' && now.length > 0) {
        const parsed = Date.parse(now);
        if (Number.isFinite(parsed)) return parsed
    }
    return Date.now()
}

/**
 * @summary Tracks continuous non-idle Antigravity root hold start and `transcript.jsonl` byte growth.
 * Preserves `holdStartedAt` and the last valid transcript `{dev, ino, size}` sample across consecutive
 * non-idle sweeps (including transient unreadable samples), skips redundant `.hold.json` writes when
 * unchanged, and sets `stalled: true` only when zero transcript growth reaches `stalledHoldThresholdMs`.
 */
async function observeAntigravityBusyHold({holdPath, generation, threadId, appDataDir, antigravityTransport, nowMs, stalledHoldThresholdMs}) {
    const nowIso   = new Date(nowMs).toISOString();
    let   progress = null;
    if (typeof antigravityTransport.readAntigravityTranscriptProgress === 'function') {
        try {
            progress = await antigravityTransport.readAntigravityTranscriptProgress({appDataDir, threadId})
        } catch {
            progress = null
        }
    }

    const currentSize = Number.isSafeInteger(progress?.size) && progress.size >= 0 ? progress.size : null,
          currentIno  = Number.isSafeInteger(progress?.ino) ? progress.ino : null,
          currentDev  = Number.isSafeInteger(progress?.dev) ? progress.dev : null,
          previous    = await readPrivate(holdPath),
          sameHold    = previous?.generation === generation &&
              previous?.threadId === threadId &&
              typeof previous?.holdStartedAt === 'string' &&
              Number.isFinite(Date.parse(previous.holdStartedAt)),
          holdStartedAt = sameHold ? previous.holdStartedAt : nowIso,
          prevSize      = sameHold && Number.isSafeInteger(previous.transcriptSize) && previous.transcriptSize >= 0 ? previous.transcriptSize : null,
          prevIno       = sameHold && Number.isSafeInteger(previous.transcriptIno) ? previous.transcriptIno : null,
          prevDev       = sameHold && Number.isSafeInteger(previous.transcriptDev) ? previous.transcriptDev : null;

    let lastGrowthAt = sameHold && typeof previous.lastTranscriptGrowthAt === 'string' &&
        Number.isFinite(Date.parse(previous.lastTranscriptGrowthAt))
        ? previous.lastTranscriptGrowthAt
        : holdStartedAt;

    if (sameHold && currentSize !== null) {
        const grew = prevSize === null
            ? currentSize > 0
            : (currentDev !== prevDev || currentIno !== prevIno || currentSize > prevSize);
        if (grew) {
            lastGrowthAt = nowIso
        }
    }

    const nextDev   = currentSize !== null ? currentDev  : prevDev,
          nextIno   = currentSize !== null ? currentIno  : prevIno,
          nextSize  = currentSize !== null ? currentSize : prevSize,
          unchanged = sameHold &&
              previous.holdStartedAt === holdStartedAt &&
              previous.lastTranscriptGrowthAt === lastGrowthAt &&
              previous.transcriptDev === nextDev &&
              previous.transcriptIno === nextIno &&
              previous.transcriptSize === nextSize;

    if (!unchanged) {
        await writeFileAtomic(holdPath, JSON.stringify({
            generation,
            threadId,
            holdStartedAt,
            lastTranscriptGrowthAt: lastGrowthAt,
            transcriptDev         : nextDev,
            transcriptIno         : nextIno,
            transcriptSize        : nextSize
        }), {mode: 0o600, fsync: true}).catch(() => {})
    }

    const zeroGrowthMs = Math.max(0, nowMs - Date.parse(lastGrowthAt));
    return {
        holdStartedAt,
        lastTranscriptGrowthAt: lastGrowthAt,
        stalled               : Number.isFinite(stalledHoldThresholdMs) && stalledHoldThresholdMs >= 0 && zeroGrowthMs >= stalledHoldThresholdMs
    }
}

/**
 * @summary Reconciles one native record, tracking continuous non-idle Antigravity root hold age and stalled zero-growth state.
 * Antigravity's App-owned sidecar takes the same record and lock.
 * @param {Object} record Signed receiver record with its local manifest projection.
 * @param {Object} options Receiver state plus optional App-sidecar process proof and stalled-hold clock/threshold overrides.
 * @returns {Promise<Object>} Delivered only on recipient evidence. Uncertain sends stay pending for reconciliation.
 */
export async function dispatchFleetPrimarySessionWake(record, {state, stateDir, manifestPath, sidecar, currentRoute, inspectResident = observePrimaryWakeResident,
    verifyCodexRoute, commitNormalAttempt, commitUrgentAttempt, codexTransport = codex, antigravityTransport = antigravity,
    appDataDir = path.join(os.homedir(), '.gemini', 'antigravity'), now = null, stalledHoldThresholdMs = STALLED_ACTIVE_TURN_MS} = {}) {
    const route = record?.route, config = route?.adapterConfig?.primarySession, seat = route?.agentIdentity;
    if (!config || !bareFamily.has(config.family) || !isKey(record.recordKey)) return pending('invalid native route');
    const {family, instanceHome, appBundle, projectId} = config;
    const statePath                                    = statePathFor(stateDir, seat);
    await fs.mkdir(path.dirname(statePath), {recursive: true, mode: 0o700});
    const live = await inspectResident(config).catch(() => null);
    if (!live) return pending('harness instance unproven');
    if (config.projectRoot && config.projectRoot !== live.workspaceRoot) return pending('workspace changed');
    const isCodex     = family === 'codex-desktop', home = isCodex && deriveCodexHome({harnessType:family, instanceHome});
    const lockSignal  = isCodex ? null : sidecar?.signal ?? null;
    const generation  = live.generation;
    const lockOptions = antigravityOwnerLockOptions({family, ownerPid: isCodex ? null : sidecar?.appPid ?? null, generation, signal: lockSignal});
    const recorded    = async key => (await readWakeRecord(state, key))?.state === 'delivered';
    const readBinding = () => readPrimarySessionWake({statePath});
    const select      = async () => {
        const now = await inspectResident(config);
        if (now?.generation !== generation) return null;
        return latestRoot(config,live,statePath,stateDir,appDataDir,codexTransport,antigravityTransport,seat,inspectResident,lockSignal)
    };
    let before = await readBinding();
    if ((before.inflight?.status === 'unknown' || before.urgentInflight?.status === 'unknown') && before.binding) {
        // The nonce conveys no message. Redemption and withdrawal of its unclaimed grant share
        // the recipient lock, so a late marker cannot disclose the digest after replacement.
        await withOutboxLock(statePath, async () => {
            const current = await readBinding();
            if (current.version !== before.version) return;
            const canWithdrawNormal = current.inflight?.status === 'unknown' && current.inflight.nonce === before.inflight?.nonce &&
                !await readPrivate(statePath + '.claim.json').then(c => c?.nonce === current.inflight.nonce && c.admitted === true);
            const canWithdrawUrgent = current.urgentInflight?.status === 'unknown' && current.urgentInflight.nonce === before.urgentInflight?.nonce &&
                !await readPrivate(statePath + '.urgent.claim.json').then(c => c?.nonce === current.urgentInflight.nonce && c.admitted === true);
            if (!canWithdrawNormal && !canWithdrawUrgent) return;
            const next        = await select().catch(error => { if (error?.code === 'ABORT_ERR') throw error; return null });
            const handoff     = next?.root && (current.binding.generation !== generation || current.binding.threadId !== next.threadId);
            let   expiredPull = false;
            if (isCodex && canWithdrawUrgent && current.urgentInflight.deliveryMode === 'active-turn') {
                // A missing hint after a sender crash is safe to restage only while the same
                // recipient lock proves that no hook has claimed this nonce.
                const file     = codexWakePullPath(stateDir, config.agentId), request = await readPrivate(file);
                const activity = !handoff && next?.root && await codexTransport.readCodexWakeActivity({home, threadId:next.threadId});
                expiredPull = request?.nonce !== current.urgentInflight.nonce || activity?.state === 'idle' ||
                    activity?.state === 'busy' && activity.turnId !== current.urgentInflight.activeTurnId;
                if ((handoff || expiredPull) && request?.nonce === current.urgentInflight.nonce) await fs.rm(file, {force:true})
            }
            if (handoff || expiredPull) {
                await writeFileAtomic(statePath, JSON.stringify({
                    ...current,
                    ...(handoff && canWithdrawNormal ? {inflight:null} : {}),
                    ...(canWithdrawUrgent ? {urgentInflight:null} : {})
                }), {mode:0o600,fsync:true})
            }
        }, lockOptions);
        before = await readBinding()
    }

    if (!isCodex && !sidecar) return pending('awaiting App sidecar');
    if (!isCodex && (sidecar.appPid !== live.pid || sidecar.appStart !== live.startedAt ||
        sidecar.appBundle !== appBundle || sidecar.instanceHome !== instanceHome)) return pending('sidecar does not own instance');
    const slotReady = async attempt => !attempt || (attempt.status === 'delivered' && await primaryWakeAttemptRecorded(attempt, recorded));
    let selected;
    if (await slotReady(before.inflight) && await slotReady(before.urgentInflight)) {
        selected = await select().catch(error => { if (error?.code === 'ABORT_ERR') throw error; return null });
        if (!selected?.root) return pending(selected?.reason ? `native-recipient:${selected.reason}` : 'latest started main session is unproven');
        if (before.binding?.threadId !== selected.threadId || before.binding?.generation !== generation) {
            const result = await bindPrimarySession({statePath,seat,generation,family,threadId:selected.threadId,
                expectedVersion:before.version,proveTarget:async () => (selected = await select()),isRecordedDelivered:recorded,
                ...(lockSignal ? {signal: lockSignal} : {})});
            if (result.status !== 'bound') return pending(selected?.root === false ? `native-recipient:${selected.reason}` : result.reason)
        }
    }
    const prior = await readBinding();
    if (!prior.binding || (prior.binding.generation !== generation &&
        prior.inflight?.recordKey !== record.recordKey &&
        prior.urgentInflight?.recordKey !== record.recordKey)) {
        return unknown('previous launch has an unresolved wake')
    }
    const deliveryGeneration = prior.binding.generation;
    const binary             = path.join(appBundle, 'Contents/Resources/codex-cli/bin/codex');
    const verifyCodex        = ({threadId}, activeTurn = false) => codexTransport.verifyCodexWakeAdmission({
        home, binary, threadId, activeTurn, workspaceRoot:live.workspaceRoot, generation, manifestPath, stateDir, agentId:config.agentId,
        runtimePid:live.pid, nodePath:config.hookNodePath, modulePath:config.hookModulePath,
        ...(config.hookLauncherPath ? {launcherPath: config.hookLauncherPath} : {})
    });
    const codexAdmissionDenial = admission => {
        const reason = typeof admission?.reason === 'string' ? `native-recipient:${admission.reason}` : null;
        return reason && CODEX_HOOK_DIAGNOSTIC_REASONS.includes(reason) ? {root: false, reason} : null
    };
    const urgent        = isUrgentWakeRecord(record) || prior.urgentInflight?.recordKey === record.recordKey;
    const cursorPathFor = slotUrgent => statePath + (slotUrgent ? '.urgent.cursor.json' : '.cursor.json');
    const claimPathFor  = slotUrgent => statePath + (slotUrgent ? '.urgent.claim.json' : '.claim.json');
    const holdPath      = statePath + '.hold.json';
    const clearBusyHold = () => fs.rm(holdPath, {force: true}).catch(() => {});
    let   denialReason  = null,
          activeHoldObservation = null,
          result                = await deliverPrimarySessionWake({
        statePath,seat,generation:deliveryGeneration,family,recordKey:record.recordKey,urgent,
        ownerPid:isCodex ? null : sidecar?.appPid ?? null,
        signal:isCodex ? null : sidecar?.signal ?? null,
        isRecordedDelivered:recorded,commitNormalAttempt,commitUrgentAttempt,
        readTarget: async (binding, {urgent: slotUrgent} = {}) => {
            activeHoldObservation = null;
            if (binding.generation !== generation) return null;
            const root = await select();
            if (root?.root === false) return {root:false, reason:`native-recipient:${root.reason}`};
            if (root?.threadId !== binding.threadId) return null;
            if (isCodex) {
                const activity = await codexTransport.readCodexWakeActivity({home, threadId:root.threadId});
                if (!slotUrgent) {
                    if (activity.state !== 'idle') return null;
                    const admission = await verifyCodex(root);
                    return admission?.verified === true ? root : codexAdmissionDenial(admission)
                }
                if (activity.state === 'idle') {
                    const admission = await verifyCodex(root);
                    return admission?.verified === true ? {...root, deliveryMode: 'idle'} : codexAdmissionDenial(admission)
                }
                if (activity.state !== 'busy') return null;
                if (!config.hookLauncherPath || !verifyCodexRoute) {
                    return {root: false, reason: ACTIVE_TURN_UNAVAILABLE_REASON, dependency: ACTIVE_TURN_ADAPTER_DEPENDENCY}
                }
                if (!UUID.test(activity.turnId) || !eligiblePull(record, record.subscriptionId, route)) return null;
                const admission = await verifyCodex(root, true);
                return admission?.verified === true
                    ? {...root, deliveryMode: 'active-turn', activeTurnId: activity.turnId, admission}
                    : codexAdmissionDenial(admission)
            }
            if (!slotUrgent) {
                if (root.status !== 'CASCADE_RUN_STATUS_IDLE') {
                    const hold = await observeAntigravityBusyHold({
                        holdPath,
                        generation,
                        threadId: root.threadId,
                        appDataDir,
                        antigravityTransport,
                        nowMs   : resolveClockMs(now),
                        stalledHoldThresholdMs
                    });
                    activeHoldObservation = hold;
                    return hold.stalled
                        ? {
                            root                  : false,
                            reason                : STALLED_ACTIVE_TURN_REASON,
                            holdStartedAt         : hold.holdStartedAt,
                            lastTranscriptGrowthAt: hold.lastTranscriptGrowthAt
                        }
                        : null
                }
                await clearBusyHold();
                const admission = await antigravityTransport.verifyAntigravityWakeAdmission({instanceHome,appDataDir,projectId,threadId:root.threadId,generation,statePath});
                return admission?.verified === true ? root : null
            }
            if (root.status === 'CASCADE_RUN_STATUS_IDLE') {
                await clearBusyHold();
                const admission = await antigravityTransport.verifyAntigravityWakeAdmission({instanceHome,appDataDir,projectId,threadId:root.threadId,generation,statePath});
                return admission?.verified === true ? {...root, deliveryMode: 'idle'} : null
            }
            const hasActiveTurnAdapter = typeof antigravityTransport.sendAntigravityActiveTurnWake === 'function' &&
                typeof antigravityTransport.readAntigravityActiveTurnReceipt === 'function';
            if (!hasActiveTurnAdapter) {
                const hold = await observeAntigravityBusyHold({
                    holdPath,
                    generation,
                    threadId: root.threadId,
                    appDataDir,
                    antigravityTransport,
                    nowMs   : resolveClockMs(now),
                    stalledHoldThresholdMs
                });
                activeHoldObservation = hold;
                return {
                    root                  : false,
                    reason                : hold.stalled ? STALLED_ACTIVE_TURN_REASON : ACTIVE_TURN_UNAVAILABLE_REASON,
                    dependency            : ACTIVE_TURN_ADAPTER_DEPENDENCY,
                    holdStartedAt         : hold.holdStartedAt,
                    lastTranscriptGrowthAt: hold.lastTranscriptGrowthAt
                }
            }
            const admission = await antigravityTransport.verifyAntigravityWakeAdmission({instanceHome,appDataDir,projectId,threadId:root.threadId,generation,statePath});
            if (admission?.verified === true) {
                return {...root, deliveryMode: 'active-turn', activeTurnId: root.activeTurnId ?? null}
            }
            const hold = await observeAntigravityBusyHold({
                holdPath,
                generation,
                threadId: root.threadId,
                appDataDir,
                antigravityTransport,
                nowMs   : resolveClockMs(now),
                stalledHoldThresholdMs
            });
            activeHoldObservation = hold;
            return hold.stalled
                ? {
                    root                  : false,
                    reason                : STALLED_ACTIVE_TURN_REASON,
                    holdStartedAt         : hold.holdStartedAt,
                    lastTranscriptGrowthAt: hold.lastTranscriptGrowthAt
                }
                : null
        },
        send: async ({binding,nonce,urgent:slotUrgent,attempt,target}) => {
            if (binding.generation !== generation || (currentRoute && !await currentRoute()) || lockSignal?.aborted) return {status:'not-sent'};
            const {threadId} = binding, text = wakeText(nonce);
            let root;
            try {
                root = await select();
            } catch (error) {
                if (error?.code === 'ABORT_ERR') return {status:'not-sent'};
                throw error
            }
            if (lockSignal?.aborted) return {status:'not-sent'};
            if (root?.threadId !== threadId) {
                if (root?.root === false) denialReason = root.reason;
                return {status:'not-sent'}
            }
            if (isCodex && verifyCodexRoute && !await verifyCodexRoute(config, live).catch(() => false)) return {status:'not-sent'};
            const activeTurn = attempt.deliveryMode === 'active-turn';
            if (isCodex && activeTurn) {
                return withOutboxLock(statePath, async () => {
                    const activity                 = await codexTransport.readCodexWakeActivity({home, threadId});
                    const {configHash, moduleHash} = target.admission;
                    if ((await readBinding()).urgentInflight?.nonce !== nonce || !isKey(configHash) || !isKey(moduleHash) ||
                        activity.state !== 'busy' || activity.turnId !== attempt.activeTurnId) return {status:'not-sent'};
                    await writeFileAtomic(codexWakePullPath(stateDir, config.agentId), JSON.stringify({
                        nonce, threadId, turnId:activity.turnId, configHash, moduleHash
                    }), {mode:0o600,fsync:true});
                    return {status:'pending'}
                })
            }
            const cursor = isCodex ? root.receiptOffset : antigravityTransport.captureAntigravityWakeCursor({appDataDir,threadId});
            await writeFileAtomic(cursorPathFor(slotUrgent), JSON.stringify({nonce,cursor}), {mode:0o600,fsync:true});
            if (isCodex) return codexTransport.sendCodexSessionWake({binary,home,threadId,text,verifyAdmission:verifyCodex});
            return activeTurn
                ? antigravityTransport.sendAntigravityActiveTurnWake({threadId,turnId:target?.activeTurnId ?? null,message:text,
                    agentapiExecutable:sidecar.environment.ANTIGRAVITY_AGENTAPI_EXE, environment:sidecar.environment,
                    ...(sidecar.signal ? {signal:sidecar.signal} : {})})
                : antigravityTransport.sendAntigravitySessionWake({threadId,message:text,
                    agentapiExecutable:sidecar.environment.ANTIGRAVITY_AGENTAPI_EXE, environment:sidecar.environment,
                    ...(sidecar.signal ? {signal:sidecar.signal} : {})})
        },
        readReceipt: async ({binding,nonce,recordKey,urgent:slotUrgent,attempt}) => {
            const {threadId}     = binding, text = wakeText(nonce), activeTurn = attempt?.deliveryMode === 'active-turn';
            const claim          = await readPrivate(claimPathFor(slotUrgent));
            const saved          = isCodex && activeTurn ? claim : await readPrivate(cursorPathFor(slotUrgent));
            const readAgySummary = async () => {
                const databasePath = path.join(appDataDir,'conversation_summaries.db');
                const summary      = await Promise.resolve()
                    .then(() => antigravityTransport.readAntigravityWakeThreadState
                        ? antigravityTransport.readAntigravityWakeThreadState({databasePath,projectId,threadId})
                        : antigravityTransport.readAntigravityWakeTarget?.({databasePath,projectId,threadId}))
                    .catch(() => null);
                return {targetStatus: summary?.status ?? null, threadTerminated: summary?.terminated === true};
            };
            if (claim?.nonce !== nonce) {
                if (saved?.nonce !== nonce || activeTurn) return null;
                if (isCodex) {
                    const proof = await codexTransport.readCodexWakeReceipt({home,threadId,text,receiptOffset:saved.cursor});
                    return proof?.state === 'turn-unacknowledged' && proof.threadId === threadId ? {...binding,recordKey,nonce,status:'unacknowledged'} : null
                }
                const {targetStatus, threadTerminated} = await readAgySummary();
                const proof                            = await antigravityTransport.readAntigravityWakeReceipt({
                    appDataDir,threadId,text,cursor:saved.cursor,targetStatus,settleUnacknowledged:true,ownerTerminated:threadTerminated
                });
                return proof?.outcome === 'turn-unacknowledged' ? {...binding,recordKey,nonce,status:'unacknowledged'} : null
            }
            if (claim.recordKey !== recordKey || claim.generation !== binding.generation || claim.threadId !== threadId) return null;
            if (claim.admitted === false) {
                denialReason = ['resident-unavailable', 'selection-unavailable', ROOT_START_CHANGED].includes(claim.reason) ? claim.reason : null;
                return {...binding,recordKey,nonce,status:'not-sent'}
            }
            if (claim.admitted !== true) return null;
            if (isCodex && activeTurn && (!UUID.test(attempt.activeTurnId) || claim.turnId !== attempt.activeTurnId)) return null;
            const agySummary      = !isCodex && !activeTurn ? await readAgySummary() : null;
            const ownerTerminated = Boolean(agySummary && (binding.generation !== generation || agySummary.threadTerminated));
            if (saved?.nonce !== nonce) {
                return ownerTerminated ? {...binding,recordKey,nonce,status:'unacknowledged'} : null;
            }
            const proof = isCodex
                ? await codexTransport.readCodexWakeReceipt({home,threadId,text,receiptToken:claim.receiptToken,receiptOffset:saved.cursor,
                    ...(activeTurn ? {activeTurnId:attempt.activeTurnId} : {})})
                : (activeTurn && typeof antigravityTransport.readAntigravityActiveTurnReceipt === 'function'
                    ? antigravityTransport.readAntigravityActiveTurnReceipt({appDataDir,threadId,text,receiptToken:claim.receiptToken,cursor:saved.cursor})
                    : antigravityTransport.readAntigravityWakeReceipt({appDataDir,threadId,text,receiptToken:claim.receiptToken,cursor:saved.cursor,
                        targetStatus:agySummary?.targetStatus ?? null,settleUnacknowledged:true,ownerTerminated}));
            if (isCodex && activeTurn) {
                if (proof?.state !== 'turn-sampled' || proof.threadId !== threadId || proof.turnId !== attempt.activeTurnId ||
                    typeof proof.observedAt !== 'string' || !(Date.parse(proof.observedAt) >= Date.parse(attempt.attemptedAt))) return null;
                return {...binding,recordKey,nonce,status:'consumed',observedAt:proof.observedAt}
            }
            if (['turn-started', 'turn-steered'].includes(proof?.state) || proof?.outcome === 'observed') {
                if (isCodex && claim.turnId && claim.turnId !== proof.turnId) return null;
                const observedAt = typeof proof?.observedAt === 'string' ? proof.observedAt : (typeof claim.observedAt === 'string' ? claim.observedAt : null);
                return {...binding,recordKey,nonce,status:'consumed',...(observedAt ? {observedAt} : {})}
            }
            if (!isCodex && !activeTurn && (proof?.outcome === 'turn-unacknowledged' || ownerTerminated)) {
                return {...binding,recordKey,nonce,status:'unacknowledged'}
            }
            return null
        }
    });
    if (result.status === 'pending' && denialReason) result = {...result,reason:`native-recipient:${denialReason}`};
    if (result.status === 'pending' && activeHoldObservation) {
        result = {
            ...result,
            holdStartedAt         : activeHoldObservation.holdStartedAt,
            lastTranscriptGrowthAt: activeHoldObservation.lastTranscriptGrowthAt
        }
    }
    if (result.status === 'delivered' && result.nonce) result = {...result,recipient:{...prior.binding,recordKey:record.recordKey,nonce:result.nonce}};
    return result
}

/**
 * @summary Handles only receiver records for the sidecar's own running App instance. The host manifest supplies
 * the address; the host-private pointer supplies only a record key, never a recipient or executable.
 */
export async function dispatchAntigravitySidecarRecords({manifestPath,stateDir,environment,signal = null,...app}) {
    const manifest = await readPrivate(manifestPath);
    const state    = new WakeReceiverState({stateDir});
    for (const [subscriptionId, route] of Object.entries(manifest?.routes ?? {})) {
        if (signal?.aborted) return;
        const config = route?.adapterConfig?.primarySession;
        if (config?.family !== 'antigravity' || config.instanceHome !== app.instanceHome || config.appBundle !== app.appBundle ||
            route.harnessTargetMetadata?.adapter !== 'primary-session') continue;
        const enrollment = await readNativeWakeOptIn({manifestPath,agentId:config.agentId,family:config.family});
        if (enrollment?.stateDir !== stateDir) continue;
        const live = await observePrimaryWakeResident(config).catch(() => null);
        if (!live || live.pid !== app.appPid || live.startedAt !== app.appStart || config.projectRoot !== live.workspaceRoot) continue;
        const statePath  = statePathFor(stateDir,route.agentIdentity);
        const appDataDir = path.join(os.homedir(),'.gemini','antigravity');
        await fs.mkdir(path.dirname(statePath),{recursive:true,mode:0o700});
        await antigravity.initializeAntigravityStarts({databasePath:path.join(appDataDir,'conversation_summaries.db'),
            appDataDir,projectId:config.projectId,generation:live.generation,statePath,stateDir,agentId:config.agentId,
            ...(signal ? {signal} : {})});
        const sidecarContext = {environment,...(signal ? {signal} : {}),...app};
        if (routeAdmits(route) === SESSION_ROTATE_EVENT_TYPE) {
            await drainAntigravityRotationRecord({state,stateDir,manifestPath,subscriptionId,route,sidecar:sidecarContext});
        } else {
            await drainFleetPrimaryWakeRecord({state,stateDir,manifestPath,subscriptionId,route,sidecar:sidecarContext});
        }
    }
}

/** @summary Revalidates host route/resident custody and executes one staged Antigravity `session/rotate` record under the seat rotation effect lock. */
export async function drainAntigravityRotationRecord({state, stateDir, manifestPath, subscriptionId, route, sidecar,
    inspectResident = observePrimaryWakeResident, antigravityTransport = antigravity,
    appDataDir = path.join(os.homedir(), '.gemini', 'antigravity'), now = Date.now}) {
    const config = route?.adapterConfig?.primarySession;
    if (route?.harnessTargetMetadata?.adapter !== 'primary-session' || routeAdmits(route) !== SESSION_ROTATE_EVENT_TYPE ||
        config?.family !== 'antigravity' || !config.projectId || !config.projectRoot || !sidecar) return;
    if ((await readNativeWakeOptIn({manifestPath, agentId: config.agentId, family: config.family}))?.stateDir !== stateDir) return;
    const current = (await readPrivate(manifestPath))?.routes?.[subscriptionId];
    if (!current || current.agentIdentity !== route.agentIdentity || current.harnessTargetMetadata?.adapter !== 'primary-session' ||
        routeAdmits(current) !== SESSION_ROTATE_EVENT_TYPE || !isDeepStrictEqual(current.adapterConfig?.primarySession, config)) return;

    const seat = route.agentIdentity, pointerPath = primaryRotationSpoolPath(stateDir, seat), pointer = await readPrivate(pointerPath);
    if (!pointer || !isKey(pointer.recordKey)) return;
    const record = await readWakeRecord(state, pointer.recordKey);
    if (!record || record.subscriptionId !== subscriptionId || record.route?.agentIdentity !== seat ||
        record.envelope?.subscriptionId !== subscriptionId || record.envelope?.agentIdentity !== seat ||
        !isSessionRotation(record.envelope) || !['pending', 'dispatching'].includes(record.state)) return;

    const statePath    = statePathFor(stateDir, seat), attemptPath = primaryRotationAttemptPath(stateDir, seat),
          databasePath = path.join(appDataDir, 'conversation_summaries.db'),
          ownerPid     = Number.isInteger(sidecar.appPid) && sidecar.appPid > 0 ? sidecar.appPid : null,
          effectLock   = {
              ttlMs        : null, ...(sidecar.signal ? {signal: sidecar.signal} : {}), ...(ownerPid ? {holderMetadata: {ownerPid}} : {}),
              isHolderStale: (holder, {isAlive}) => Number.isInteger(holder.ownerPid) && holder.ownerPid > 0 ? !isAlive(holder.ownerPid) : false
          };

    await fs.mkdir(path.dirname(statePath), {recursive: true, mode: 0o700});
    return withOutboxLock(`${statePath}.rotate.effect`, async () => {
        const writeStatus = reason => writeFileAtomic(pointerPath + '.status', JSON.stringify({recordKey: record.recordKey, subscriptionId, reason}), {mode: 0o600, fsync: true});
        const writeResult = async payload => {
            await writeFileAtomic(pointerPath + '.result', JSON.stringify({recordKey: record.recordKey, subscriptionId, ...payload}), {mode: 0o600, fsync: true});
            await fs.rm(pointerPath + '.status', {force: true});
        };
        const live = await inspectResident(config).catch(() => null);
        if (!live || live.pid !== sidecar.appPid || live.startedAt !== sidecar.appStart ||
            live.workspaceRoot !== config.projectRoot || sidecar.instanceHome !== config.instanceHome || sidecar.appBundle !== config.appBundle) {
            return writeStatus('native-recipient:resident-unavailable');
        }
        if (!isDeepStrictEqual((await readPrivate(manifestPath))?.routes?.[subscriptionId], current)) return writeStatus('native-recipient:awaiting-readiness');

        const outcome = await executeAntigravitySessionRotation({
            record, config, live, sidecar, statePath, stateDir, appDataDir, databasePath, nowMs: resolveClockMs(now),
            readPriorAttempt: () => readPrivate(attemptPath),
            writeAttempt    : payload => writeFileAtomic(attemptPath, JSON.stringify(payload), {mode: 0o600, fsync: true}),
            transport       : antigravityTransport
        });
        if (outcome.status === 'delivered') {
            const {generation, threadId, nonce, observedAt, bindingState} = outcome.attempt;
            return writeResult({
                status             : 'delivered',
                recipient          : {seat, generation, threadId, recordKey: record.recordKey, nonce},
                recipientObservedAt: observedAt,
                ...(bindingState === 'bound' || bindingState === 'deferred' ? {bindingState} : {})
            });
        }
        if (outcome.status === 'failed' || outcome.status === 'unknown') {
            return writeResult({status: outcome.status, terminal: true, outcomeReason: outcome.outcomeReason});
        }
        return writeStatus(NATIVE_DISPATCH_REASONS.includes(outcome.reason) ? outcome.reason : 'native-recipient:awaiting-readiness');
    }, effectLock);
}

/** @summary Revalidates the host route, drains urgent spool pointers before ordinary ones, persists `.status` `holdStartedAt`, and publishes correlated receipt fields. */
export async function drainFleetPrimaryWakeRecord({state,stateDir,manifestPath,subscriptionId,route,sidecar,verifyCodexRoute,now = null,stalledHoldThresholdMs = STALLED_ACTIVE_TURN_MS,dispatch = dispatchFleetPrimarySessionWake}) {
    if (route.harnessTargetMetadata?.adapter !== 'primary-session') return;
    const config = route.adapterConfig?.primarySession;
    if (!config || (await readNativeWakeOptIn({manifestPath,agentId:config.agentId,family:config.family}))?.stateDir !== stateDir) return;
    const current = (await readPrivate(manifestPath))?.routes?.[subscriptionId];
    if (!current || current.agentIdentity !== route.agentIdentity || current.harnessTargetMetadata?.adapter !== 'primary-session' ||
        current.admits !== 'wake/digest' || !isDeepStrictEqual(current.adapterConfig?.primarySession,config)) return;
    const publicRoute  = {agentIdentity:route.agentIdentity,harnessTargetMetadata:route.harnessTargetMetadata,adapterConfig:route.adapterConfig};
    const currentRoute = async () =>
        isDeepStrictEqual((await readPrivate(manifestPath))?.routes?.[subscriptionId],current) &&
        (await readNativeWakeOptIn({manifestPath,agentId:config.agentId,family:config.family}))?.stateDir === stateDir;

    const urgentPath         = urgentPrimaryWakeSpoolPath(stateDir,route.agentIdentity),
          urgentFairnessPath = urgentPath + '.fairness',
          normalPath         = primaryWakeSpoolPath(stateDir,route.agentIdentity),
          statePath          = statePathFor(stateDir,route.agentIdentity),
          isRecorded         = async key => (await readWakeRecord(state, key))?.state === 'delivered',
          urgentSlotReady    = async attempt => !attempt || (attempt.status === 'delivered' && await primaryWakeAttemptRecorded(attempt, isRecorded));

    /** @summary Both the anchor and its queued neighbours must still be free for urgent batching. */
    const canPlanUrgent = record =>
        eligibleBatchRecord(record, subscriptionId, publicRoute, true) &&
        !record.deferReason?.startsWith('context-gate:') &&
        !record.expectedRecipient && !record.nativeInitiatedAt;

    const isAdmittedUrgentCandidate = record =>
        record.state === 'pending' && canPlanUrgent(record) &&
        (record.deferReason === 'earlier urgent native wake outstanding' ||
         record.deferReason === 'awaiting the native recipient' ||
         NATIVE_DIAGNOSTIC_REASONS.includes(record.deferReason));

    const boundUrgentCandidatePool = keys => keys.length <= MAX_URGENT_SPOOL_CANDIDATES
        ? keys
        : [
            ...keys.slice(0, MAX_PRIMARY_WAKE_BATCH_EVENTS - 1),
            ...keys.slice(-(MAX_URGENT_SPOOL_CANDIDATES - MAX_PRIMARY_WAKE_BATCH_EVENTS + 1))
        ];

    /** @summary Plans the next uncommitted urgent turn from chronologically sorted eligible candidates and persisted fairness state. */
    const planUncommittedUrgentTurn = async (pointer, anchor) => {
        if (!canPlanUrgent(anchor)) return null;
        let rawKeys;
        if (Array.isArray(pointer.candidates)) {
            rawKeys = pointer.candidates
        } else {
            const pendingRecords = await state.list('pending');
            rawKeys = pendingRecords
                .filter(item => item.recordKey !== pointer.recordKey &&
                    item.deferReason === 'earlier urgent native wake outstanding' &&
                    validReceiverRecord(item, subscriptionId, publicRoute.agentIdentity))
                .map(item => item.recordKey)
        }
        const poolKeys = [],
              seenKeys = new Set([pointer.recordKey]);
        for (const key of rawKeys) {
            if (!isKey(key)) return null;
            if (!seenKeys.has(key)) {
                seenKeys.add(key);
                poolKeys.push(key)
            }
        }
        const boundedKeys = boundUrgentCandidatePool(poolKeys),
              eligible    = [anchor];
        for (const key of boundedKeys) {
            const candidate = await state.read(key).catch(() => null);
            if (!candidate || typeof candidate.acceptedAt !== 'string') continue;
            if (isAdmittedUrgentCandidate(candidate)) eligible.push(candidate)
        }
        eligible.sort((left, right) =>
            (left.acceptedAt || '').localeCompare(right.acceptedAt || '') ||
            left.recordKey.localeCompare(right.recordKey)
        );
        const fairness        = await readPrivate(urgentFairnessPath),
              anchorDelivered = isKey(fairness?.anchorRecordKey) &&
                  (await readWakeRecord(state, fairness.anchorRecordKey).catch(() => null))?.state === 'delivered',
              effectivePreferFreshTail = anchorDelivered
                  ? fairness?.preferFreshTail === true
                  : fairness?.fallbackPreferFreshTail === true,
              plan = selectUrgentPrimaryWakeTurn(eligible, {preferFreshTail: effectivePreferFreshTail});
        return plan ? {...plan, eligible, allPoolKeys: [pointer.recordKey, ...poolKeys], effectivePreferFreshTail} : null
    };

    const lockOptions = antigravityOwnerLockOptions({
        family  : config.family,
        ownerPid: config.family === 'antigravity' ? sidecar?.appPid ?? null : null,
        signal  : sidecar?.signal ?? null
    });

    /** @summary Re-anchors an uncommitted urgent spool pointer onto the planned turn's anchor record before dispatch. */
    const prepareUrgentPointer = () => withOutboxLock(normalPath, async () => {
        if (!isBatchCapablePrimaryFamily(config.family) || !await currentRoute()) return;
        const pointer = await readPrivate(urgentPath);
        if (!pointer || !isKey(pointer.recordKey)) return;
        const sessionState = await readPrimarySessionWake({statePath}).catch(() => null);
        if (!await urgentSlotReady(sessionState?.urgentInflight)) return;
        const anchor = await state.read(pointer.recordKey).catch(() => null);
        const planned = await planUncommittedUrgentTurn(pointer, anchor);
        if (!planned) return;
        const nextAnchorKey = planned.anchorRecord.recordKey,
              nextPool      = boundUrgentCandidatePool(planned.allPoolKeys.filter(key => key !== nextAnchorKey));
        if (nextAnchorKey !== pointer.recordKey || !Array.isArray(pointer.candidates) || !isDeepStrictEqual(pointer.candidates, nextPool)) {
            if (nextAnchorKey !== pointer.recordKey) {
                await fs.rm(urgentPath + '.status', {force: true})
            }
            await writeFileAtomic(urgentPath, JSON.stringify({
                recordKey : nextAnchorKey,
                urgent    : true,
                candidates: nextPool
            }), {mode: 0o600, fsync: true})
        }
    }, lockOptions);

    const commitOrdinary = (recordKey, commit) => withOutboxLock(normalPath, async () => {
        const pointer = await readPrivate(normalPath);
        if (pointer?.recordKey !== recordKey || !await currentRoute()) return pending('ordinary pointer changed');
        const sessionState = await readPrimarySessionWake({statePath}).catch(() => null);
        if (await isSpoolPointerActive(await readPrivate(urgentPath), state, sessionState?.urgentInflight)) return pending('urgent native wake outstanding');
        const anchor = await state.read(recordKey);
        if (!validReceiverRecord(anchor, subscriptionId, publicRoute.agentIdentity) ||
            !['pending','dispatching'].includes(anchor.state)) return pending('ordinary record changed');
        if (anchor.deferReason?.startsWith('context-gate:')) return pending('ordinary record deferred by context');
        if (!eligibleBatchRecord(anchor, subscriptionId, publicRoute)) return commit();
        const candidates = [],
              keys       = Array.isArray(pointer.candidates) ? pointer.candidates.slice(0, MAX_PRIMARY_WAKE_BATCH_EVENTS - 1) : [];

        // Staging reflects eligibility at the time of each receiver pass. Order by original acceptance
        // before selecting a prefix, so a later append cannot move older waiting content behind it.
        for (const key of keys) {
            if (!isKey(key)) return commit();
            const record = await state.read(key).catch(() => null);
            if (typeof record?.acceptedAt !== 'string') return commit();
            candidates.push(record)
        }

        const records = [anchor];
        candidates.sort((left, right) => left.acceptedAt.localeCompare(right.acceptedAt));

        for (const record of candidates) {
            if (!validReceiverRecord(record, subscriptionId, publicRoute.agentIdentity)) break;
            if (TERMINAL_STATES.has(record.state) || isIdleOnlyEnvelope(record.envelope)) continue;
            if (record.acceptedAt < anchor.acceptedAt) return commit();
            // The receiver enters dispatching before its next gate check. Prior eligibility cannot
            // admit this record or let a newer content record pass it while that check is in flight.
            if (!eligibleBatchRecord(record, subscriptionId, publicRoute) || record.expectedRecipient || record.nativeInitiatedAt ||
                record.state !== 'pending' || record.deferReason !== 'earlier native wake outstanding') break;
            records.push(record)
        }

        return commit(selectPrimaryWakeBatch(records))
    }, lockOptions);

    const commitUrgent = (recordKey, commit, activeTurn) => withOutboxLock(normalPath, async () => {
        const pointer = await readPrivate(urgentPath);
        if (pointer?.recordKey !== recordKey || !await currentRoute()) return pending('urgent pointer changed');
        const anchor = await state.read(recordKey);
        if (!validReceiverRecord(anchor, subscriptionId, publicRoute.agentIdentity) ||
            !['pending','dispatching'].includes(anchor.state)) return pending('urgent record changed');
        if (anchor.deferReason?.startsWith('context-gate:')) return pending('urgent record deferred by context');
        if (activeTurn) return eligiblePull(anchor, subscriptionId, publicRoute) ? commit() : pending('urgent record changed');
        const planned = await planUncommittedUrgentTurn(pointer, anchor);
        if (!planned) return commit();

        let members, nextPreferFreshTail;
        if (planned.anchorRecord.recordKey === recordKey) {
            members             = planned.members;
            nextPreferFreshTail = planned.nextPreferFreshTail
        } else {
            const reanchored = [anchor, ...planned.eligible.filter(item => item.recordKey !== recordKey)];
            members             = selectUrgentPrimaryWakeBatch(reanchored);
            const newestKey    = planned.eligible.at(-1)?.recordKey,
                  selectedKeys = new Set(members ? members.map(item => item.recordKey) : [recordKey]);
            nextPreferFreshTail = Boolean(newestKey && !selectedKeys.has(newestKey) && !planned.effectivePreferFreshTail)
        }

        await writeFileAtomic(urgentFairnessPath, JSON.stringify({
            anchorRecordKey        : recordKey,
            preferFreshTail        : nextPreferFreshTail,
            fallbackPreferFreshTail: planned.effectivePreferFreshTail
        }), {mode: 0o600, fsync: true});
        return commit(members)
    }, lockOptions);

    /** @summary Retire a pre-fix, unclaimed active-turn grant after settlement won the race to the recipient lock. */
    const retireHandledPull = async recordKey => {
        const prior = (await readPrimarySessionWake({statePath})).urgentInflight;
        if (prior?.recordKey !== recordKey || prior.status !== 'unknown' || prior.deliveryMode !== 'active-turn' ||
            prior.members !== undefined || !UUID.test(prior.nonce) || !UUID.test(prior.activeTurnId)) return;

        const retire = async () => {
            const current = await readPrimarySessionWake({statePath}), {binding} = current;
            if (binding?.seat !== route.agentIdentity || binding.family !== config.family ||
                !UUID.test(binding.threadId) || !isDeepStrictEqual(current.urgentInflight, prior) || !await currentRoute()) return;
            const pointer = await readPrivate(urgentPath), record = await readWakeRecord(state, recordKey);
            if (pointer?.recordKey !== recordKey || record?.recordKey !== recordKey ||
                !validReceiverRecord(record, subscriptionId, binding.seat) || !isUrgentWakeRecord(record) ||
                record.state !== 'skipped' || record.outcomeReason !== SOURCE_EVENTS_HANDLED_REASON ||
                record.expectedRecipient || record.nativeInitiatedAt) return;
            const claim = await readPrivate(statePath + '.urgent.claim.json');
            if (claim !== null && (!UUID.test(claim?.nonce) || claim.nonce === prior.nonce)) return;

            const file = codexWakePullPath(stateDir, config.agentId), hint = await readPrivate(file);
            if (hint?.nonce === prior.nonce) {
                if (hint.threadId !== binding.threadId || hint.turnId !== prior.activeTurnId) return;
                await fs.rm(file, {force:true})
            }
            await writeFileAtomic(statePath, JSON.stringify({...current, urgentInflight:null}), {mode:0o600, fsync:true})
        };
        // Same lock order as delivery: serialize the effect, exclude redemption, then check the spool.
        await withOutboxLock(statePath + '.effect', () =>
            withOutboxLock(statePath, () => withOutboxLock(normalPath, retire)))
    };

    const drainPointer = async pointerPath => {
        const pointer = await readPrivate(pointerPath);
        if (!pointer || !isKey(pointer.recordKey)) return {active:false};
        const record = await readWakeRecord(state, pointer.recordKey);
        if (!record) throw Object.assign(new Error(`Wake receiver record '${pointer.recordKey}' missing`), {code: 'ENOENT'});
        if (pointerPath === urgentPath && config.family === 'codex-desktop' &&
            record.state === 'skipped' && record.outcomeReason === SOURCE_EVENTS_HANDLED_REASON) {
            await retireHandledPull(pointer.recordKey)
        }
        if (!validReceiverRecord(record,subscriptionId,route.agentIdentity) || !['pending','dispatching'].includes(record.state)) {
            return {active:false}
        }
        const batchCapable = isBatchCapablePrimaryFamily(config.family);
        const result       = await dispatch({...record,route:publicRoute},{state,stateDir,manifestPath,sidecar,currentRoute,verifyCodexRoute,now,stalledHoldThresholdMs,
            ...(batchCapable && pointerPath === normalPath ? {commitNormalAttempt: commit => commitOrdinary(record.recordKey,commit)} : {}),
            ...(batchCapable && pointerPath === urgentPath ? {commitUrgentAttempt: (commit, activeTurn) => commitUrgent(record.recordKey,commit,activeTurn)} : {})});
        if (result?.status === 'delivered' && hasPrimaryWakeRecipient(result.recipient, {seat:route.agentIdentity, recordKey:record.recordKey})) {
            const {recordKey} = record;
            await writeFileAtomic(pointerPath+'.result', JSON.stringify({
                recordKey,
                subscriptionId,
                recipient: result.recipient,
                ...(typeof result.recipientObservedAt === 'string' ? {recipientObservedAt: result.recipientObservedAt} : {}),
                ...(result.acknowledged === false ? {acknowledged: false} : {})
            }), {mode:0o600,fsync:true});
            await fs.rm(pointerPath+'.status', {force: true});
            return {active:false}
        }
        // Only fixed diagnostics cross back to the receiver; never project vendor errors or payloads.
        const reason = NATIVE_DISPATCH_REASONS.includes(result?.reason)
            ? result.reason : result?.status === 'unknown' ? 'native-recipient:receipt-unproven' : 'native-recipient:awaiting-readiness';
        const dependency = (reason === ACTIVE_TURN_UNAVAILABLE_REASON || result?.dependency)
            ? (result?.dependency || ACTIVE_TURN_ADAPTER_DEPENDENCY)
            : null,
              validIso      = value => typeof value === 'string' && Number.isFinite(Date.parse(value)),
              holdStartedAt = reason !== 'native-recipient:receipt-unproven' && validIso(result?.holdStartedAt)
                  ? result.holdStartedAt
                  : null,
              growthAt      = holdStartedAt && validIso(result?.lastTranscriptGrowthAt)
                  ? result.lastTranscriptGrowthAt
                  : null;
        await writeFileAtomic(pointerPath+'.status', JSON.stringify({
            recordKey: record.recordKey,
            subscriptionId,
            reason,
            ...(dependency ? {dependency} : {}),
            ...(holdStartedAt ? {holdStartedAt} : {}),
            ...(growthAt ? {lastTranscriptGrowthAt: growthAt} : {})
        }), {mode:0o600,fsync:true});
        return {active:true}
    };

    await prepareUrgentPointer();
    const urgentOutcome = await drainPointer(urgentPath);
    if (!urgentOutcome.active) {
        await drainPointer(normalPath);
        return
    }
    const normalPointer = await readPrivate(normalPath);
    if (!normalPointer || !isKey(normalPointer.recordKey)) return;
    const sessionState = await readPrimarySessionWake({statePath:statePathFor(stateDir,route.agentIdentity)}).catch(() => null);
    if (sessionState?.inflight?.recordKey === normalPointer.recordKey) {
        await drainPointer(normalPath)
    }
}

/**
 * @summary Owns native Codex dispatch in the host Fleet process. Antigravity's App sidecar
 * independently consumes its requests. An inactive host reads only its enrollment directory.
 * @returns {{stop:Function}} Stops scheduling and waits for an in-flight pass.
 */
export function startFleetPrimaryWakePump({manifestPath,verifyCodexRoute = async () => false,intervalMs=5000,logger=console,drainRecord=drainFleetPrimaryWakeRecord}) {
    let timer, stopped=false, running=Promise.resolve();
    async function tick() {
        try {
            const dir     = path.join(path.dirname(manifestPath),'primary-session-seats');
            const entries = await fs.readdir(dir).catch(error => { if(error.code==='ENOENT') return []; throw error });
            if (entries.length) {
                const manifest = await readPrivate(manifestPath);
                for (const [subscriptionId,route] of Object.entries(manifest?.routes ?? {})) {
                    const config = route?.adapterConfig?.primarySession;
                    if (config?.family !== 'codex-desktop' || route.harnessTargetMetadata?.adapter !== 'primary-session' ||
                        routeAdmits(route) !== WAKE_DIGEST_EVENT_TYPE) continue;
                    try {
                        const enrollment = await readNativeWakeOptIn({manifestPath,agentId:config.agentId,family:config.family});
                        if (!enrollment) continue;
                        const stateDir = enrollment.stateDir, state=new WakeReceiverState({stateDir});
                        await drainRecord({state,stateDir,manifestPath,subscriptionId,route,verifyCodexRoute})
                    } catch (error) {
                        logger.warn?.(`Native wake route ${subscriptionId} could not reconcile (${failureName(error)}); its signed record remains pending.`)
                    }
                }
            }
        } catch (error) { logger.warn?.(`Native wake pass could not reconcile a seat (${failureName(error)}); signed records remain pending.`) }
        if (!stopped) schedule(intervalMs)
    }
    function schedule(delay) {
        timer=setTimeout(() => { running=tick() },delay);
        timer.unref?.()
    }
    schedule(0);
    return {stop: async () => { stopped=true; clearTimeout(timer); await running }}
}
