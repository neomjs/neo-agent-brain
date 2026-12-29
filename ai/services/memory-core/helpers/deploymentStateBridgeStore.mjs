import fs                from 'fs-extra';
import {StringDecoder}   from 'node:string_decoder';
import {writeFileAtomic} from '../../shared/atomicFileWrite.mjs';
import {
    ACTIVE_RECOVERY_RUN_RETENTION_CLASS
} from './recoveryRunStateStore.mjs';
import {
    calculateDockerCpuPercent,
    calculateDockerMemoryInUseBytes,
    calculateDockerMemoryPercent,
    isNodeCommand,
    isObjectRecord,
    parseDeclaredHeapCeilingMb,
    toSafeBoolean,
    toSafeNumber,
    toSafeString
} from '../../../daemons/orchestrator/services/containerHealthEvaluators.mjs';

export {toSafeNumber as numberOrNull};

export const DEPLOYMENT_STATE_BRIDGE_SCHEMA_VERSION = 1;

/**
 * @summary Runtime-access failure reasons classified as service lookup failures.
 * @member {Set<String>} LOOKUP_FAILURE_REASONS
 */
export const LOOKUP_FAILURE_REASONS = new Set([
    'compose-service-no-match', 'compose-service-ambiguous', 'docker-socket-forbidden',
    'docker-socket-unavailable', 'docker-container-list-failed', 'docker-container-list-invalid-json',
    'docker-container-list-invalid-shape', 'runtime-access-disabled', 'runtime-mechanism-unsupported',
    'runtime-sidecar-unimplemented', 'runtime-service-not-allowlisted'
]);

/**
 * Restart-bearing recovery actions whose positive settlement moves Docker's restart count.
 * @summary Restart-bearing recovery action names tracked for planned-restart subtraction.
 * @member {Set<String>} PLANNED_RESTART_ACTIONS
 */
export const PLANNED_RESTART_ACTIONS = new Set(['reconfigure', 'restart']);

const DEFAULT_MAX_SNAPSHOT_BYTES = 256 * 1024;
const DEFAULT_STALE_AFTER_MS     = 2 * 60 * 1000;

const CURRENT_SNAPSHOT_SECTIONS = [
    'services',
    'bridgeDiagnostics',
    'recoveryRuns',
    'selfHeal',
    'tenantRepoSync',
    'maintenance',
    'heavyMaintenanceStarvation',
    'engineDisk'
];

// Additive schema-compatible sections: produced when present, tolerated absent in older snapshots
// (a snapshot predating the section's introduction stays valid, never degraded for its absence).
const ADDITIVE_SNAPSHOT_SECTIONS = ['maintenance', 'heavyMaintenanceStarvation', 'engineDisk'];

const CURRENT_PRODUCER_METADATA = Object.freeze({
    name         : 'orchestrator-deployment-state-bridge',
    schemaVersion: DEPLOYMENT_STATE_BRIDGE_SCHEMA_VERSION,
    sections     : CURRENT_SNAPSHOT_SECTIONS
});

/**
 * @summary Builds a bounded deployment-state snapshot envelope for KB/MC read tools.
 *
 * The bridge snapshot is a model-free file handoff. It deliberately contains only bounded,
 * allowlisted service state already collected by the internal orchestrator holder; KB/MC read
 * tools consume this file without receiving Docker/socket/shell authority.
 *
 * @param {Object} options
 * @param {Number} [options.generatedAt=Date.now()] Snapshot timestamp in epoch ms.
 * @param {String} [options.source='orchestrator-deployment-state-bridge'] Producer label.
 * @param {Object[]} [options.services=[]] Bounded per-service snapshots.
 * @param {Object|null} [options.bridgeDiagnostics=null] Bounded bridge-level runtime-access diagnosis.
 * @param {Object|null} [options.recoveryRuns=null] Bounded recovery-run ledger snapshot.
 * @param {Object|null} [options.selfHeal=null] Bounded self-heal immune-system status (heal-ledger summary + recent events).
 * @param {Object|null} [options.tenantRepoSync=null] Bounded tenant-repo-sync scheduler/task/config snapshot.
 * @param {Object|null} [options.heavyMaintenanceStarvation=null] Bounded heavy-maintenance starvation verdict
 * (four-posture receipt from the starvation watchdog: `posture`, `checkedAt`, `degradeAfterMs`, `waiterCount`,
 * `unreadableCount`, `leaseHolder`, `leaseStatus`, `holderYield` — the holder task's last-cycle
 * `{taskName, leaseYielded, observedYieldCause, cycleAt}`, every field present and null when it records
 * nothing — and `breaches[]`, each breach carrying its own `reasonCode` / `blockingTaskName` /
 * `leaseOwner`, since the check-time holder is identical across every breach and cannot name any one
 * waiter's cause); additive/tolerated-absent, consumed by the Memory Core aggregate-health fold, which
 * degrades only on a FRESH `degraded` posture.
 * @param {Object} [options.producer=CURRENT_PRODUCER_METADATA] Bounded snapshot producer metadata.
 * @returns {Object}
 */
export function createDeploymentStateSnapshot({
    generatedAt = Date.now(),
    source = 'orchestrator-deployment-state-bridge',
    services = [],
    bridgeDiagnostics = null,
    recoveryRuns = null,
    selfHeal = null,
    tenantRepoSync = null,
    maintenance = null,
    heavyMaintenanceStarvation = null,
    engineDisk = null,
    producer = CURRENT_PRODUCER_METADATA
} = {}) {
    if (!Number.isFinite(generatedAt)) {
        throw new TypeError('createDeploymentStateSnapshot: generatedAt must be finite');
    }

    if (!Array.isArray(services)) {
        throw new TypeError('createDeploymentStateSnapshot: services must be an array');
    }

    const snapshot = {
        schemaVersion: DEPLOYMENT_STATE_BRIDGE_SCHEMA_VERSION,
        recordType   : 'deployment-state-snapshot',
        generatedAt,
        source,
        producer     : sanitizeProducerMetadata(producer),
        services,
        bridgeDiagnostics,
        recoveryRuns,
        selfHeal,
        tenantRepoSync
    };

    // Absent-before-first-run: the block is OMITTED (never fabricated as null); older consumers
    // tolerate the absence, and the schema inspector treats additive sections as tolerated-absent.
    if (maintenance !== null && maintenance !== undefined) {
        snapshot.maintenance = maintenance
    }

    // Same tolerated-absent contract: present only once the starvation watchdog has produced a
    // verdict, so a snapshot predating the lane (or a plane with the lane disabled and never run)
    // is indistinguishable from before this section existed.
    if (heavyMaintenanceStarvation !== null && heavyMaintenanceStarvation !== undefined) {
        snapshot.heavyMaintenanceStarvation = heavyMaintenanceStarvation
    }

    if (engineDisk !== null && engineDisk !== undefined) {
        snapshot.engineDisk = engineDisk
    }

    return snapshot
}

/**
 * @summary Projects the last known death for one service, keeping "could not observe" apart from
 * "observed, and there is none".
 *
 * The distinction is the whole point. A bare `null` answers both "the bridge could not read the
 * snapshot" and "the bridge read it and this service has never died", and a caller cannot tell them
 * apart — which is the incident this channel exists to close, replayed one layer up: every observer
 * reported a clean exit while the service had been OOM-killed. A healthcheck that answers `null`
 * for both states is indistinguishable from the defect it was added to detect.
 *
 * So the status travels BESIDE the record, and `record` is non-null only under `available`. The
 * vocabulary is not new: it is the one `readInspection` already returns (`available`, `stale`,
 * `degraded`, `unavailable`) plus the two states the inspection cannot see — a channel switched off,
 * and a service that is not in a snapshot we did read. The same projection is already applied to
 * maintenance as `observationStatus` by the Memory Core healthcheck, so this makes the death channel
 * consistent with its sibling rather than introducing a second idiom.
 *
 * Two states are resolved by the CALLER, which is the layer that owns the knowledge: `channelEnabled`
 * is passed in from the healthcheck's own `includeEvents` leaf, so the config read stays with the
 * config-owning consumer instead of reaching down into a helper.
 *
 * @param {Object} inspection Deployment snapshot inspection.
 * @param {String} serviceKey Compose service key.
 * @param {Object} [options]
 * @param {Boolean} [options.channelEnabled=true] Whether the REM/docker-event death channel is on.
 * @returns {{status: String, record: Object|null, reason: String|null}}
 */
export function selectLastServiceDeath(inspection, serviceKey, {channelEnabled = true} = {}) {
    if (channelEnabled === false) {
        return {status: 'disabled', record: null, reason: 'event-channel-disabled'}
    }

    // Could not observe. The inspection already names WHICH way, so the reason is forwarded rather
    // than re-invented — `stale` keeps `snapshot-stale`, `degraded` keeps its schema reason, and an
    // unreadable file keeps whatever the read reported.
    if (inspection?.ok !== true) {
        return {
            status: inspection?.status ?? 'unavailable',
            record: null,
            reason: inspection?.reason ?? 'snapshot-unreadable'
        }
    }

    if (typeof serviceKey !== 'string') {
        return {status: 'unknown', record: null, reason: 'service-key-absent'}
    }

    const services = Array.isArray(inspection.snapshot?.services) ? inspection.snapshot.services : [],
          service  = services.find(entry => entry?.serviceKey === serviceKey);

    // Read succeeded, and the service is not in it. Distinct from an empty `deaths` list: this plane
    // does not run the service, so there is nothing to have died.
    if (!service) {
        return {status: 'unknown', record: null, reason: 'service-absent'}
    }

    // The service entry carries its own event read's status beside its deaths (`deathRead`, written
    // by the bridge each cycle). A read that failed, or a channel switched off at the bridge, is
    // forwarded as such: a channel that could not look is not a channel that saw nothing — the same
    // rule the snapshot-level statuses above follow, one level down. A snapshot written before the
    // field existed carries none and keeps the observed reading.
    const deathRead = service.deathRead;

    if (deathRead && typeof deathRead === 'object' && deathRead.status !== 'available') {
        return {
            status: deathRead.status === 'disabled' ? 'disabled' : 'unavailable',
            record: null,
            reason: deathRead.unavailableReason ?? 'event-read-failed'
        }
    }

    // Observed, definitively. `record` is null here and ONLY here, and it means "no death recorded".
    return {
        status: 'available',
        record: Array.isArray(service.deaths) && service.deaths.length > 0 ? service.deaths[0] : null,
        reason: null
    };
}

/**
 * @summary Writes a deployment-state snapshot atomically.
 * @param {Object} options
 * @param {String} options.filePath Destination JSON file.
 * @param {Object} options.snapshot Snapshot payload.
 * @param {Number} [options.maxBytes=262144] Hard serialized-size cap.
 * @returns {Promise<{ok: Boolean, filePath: String, bytes: Number}>}
 */
export async function writeDeploymentStateSnapshot({
    filePath,
    snapshot,
    maxBytes = DEFAULT_MAX_SNAPSHOT_BYTES
} = {}) {
    assertFilePath(filePath, 'writeDeploymentStateSnapshot');

    const json  = `${JSON.stringify(snapshot, null, 2)}\n`,
          bytes = Buffer.byteLength(json, 'utf8');

    if (bytes > maxBytes) {
        throw new Error(`Deployment state snapshot exceeds ${maxBytes} bytes`);
    }

    // Was `${filePath}.${pid}.${Date.now()}.tmp` — `Date.now()` has millisecond resolution, so two
    // snapshots written inside one tick by the same process collided. The primitive's UUID does not.
    await writeFileAtomic(filePath, json);

    return {ok: true, filePath, bytes};
}

/**
 * @summary Reads the latest deployment-state bridge snapshot.
 * @param {Object} options
 * @param {String} options.filePath Snapshot JSON file.
 * @param {Number} [options.now=Date.now()] Current time in epoch ms.
 * @param {Number} [options.staleAfterMs=120000] Freshness window; <=0 disables stale classification.
 * @param {Number} [options.maxBytes=262144] Hard read-size cap.
 * @returns {Promise<Object>}
 */
export async function readDeploymentStateSnapshot({
    filePath,
    now = Date.now(),
    staleAfterMs = DEFAULT_STALE_AFTER_MS,
    maxBytes = DEFAULT_MAX_SNAPSHOT_BYTES
} = {}) {
    if (!filePath) {
        return unavailable({reason: 'snapshot-path-unconfigured'});
    }

    try {
        const stat = await fs.stat(filePath);

        if (stat.size > maxBytes) {
            return unavailable({filePath, reason: 'snapshot-too-large', details: {size: stat.size, maxBytes}});
        }

        const snapshot          = JSON.parse(await fs.readFile(filePath, 'utf8')),
              ageMs             = Number.isFinite(snapshot.generatedAt) ? Math.max(0, now - snapshot.generatedAt) : null,
              stale             = Number.isFinite(ageMs) && staleAfterMs > 0 && ageMs > staleAfterMs,
              schemaDiagnostics = inspectSnapshotSchema(snapshot),
              base              = {filePath, ageMs, staleAfterMs, snapshot, schemaDiagnostics};

        if (stale) {
            return {ok: false, status: 'stale', ...base, reason: 'snapshot-stale'};
        }

        if (schemaDiagnostics.status === 'degraded') {
            return {ok: false, status: 'degraded', ...base, reason: schemaDiagnostics.reason, details: schemaDiagnostics};
        }

        return {ok: true, status: 'available', ...base, reason: null};
    } catch (error) {
        if (error.code === 'ENOENT') {
            return unavailable({filePath, reason: 'snapshot-missing'});
        }

        return unavailable({filePath, reason: 'snapshot-read-failed', details: {message: error.message}});
    }
}

/** @summary Shared UTF-8 byte-bounding scaffold for head and tail slices. */
function boundUtf8(value, maxBytes, sliceFn) {
    const text = value == null ? '' : String(value);

    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
        return {text: '', truncated: text.length > 0, maxBytes};
    }

    const buffer = Buffer.from(text, 'utf8');

    if (buffer.length <= maxBytes) {
        return {text, truncated: false, maxBytes};
    }

    return {text: sliceFn(buffer), truncated: true, maxBytes};
}

/**
 * @summary Bounds a UTF-8 string to the last `maxBytes` bytes.
 * @param {String|null|undefined} value Text to bound.
 * @param {Number} maxBytes Byte cap.
 * @returns {{text: String, truncated: Boolean, maxBytes: Number}}
 */
export function boundUtf8Tail(value, maxBytes) {
    return boundUtf8(value, maxBytes, buffer => buffer.subarray(buffer.length - maxBytes).toString('utf8'));
}

/**
 * @summary Bounds a UTF-8 string to the FIRST `maxBytes` bytes, cut on a line boundary.
 *
 * The twin of {@link boundUtf8Tail}, for the one case where the beginning is the payload: a
 * container's startup output. A tail bound keeps the end because that is where a death is written;
 * a head bound keeps the beginning because that is where a process reports what it decided — its
 * resolved geometry, allocation plan and negotiated features, each emitted exactly once.
 *
 * **It cuts back to the last complete line, which its twin does not.** That is a deliberate
 * difference rather than an inconsistency: a truncated head is read forward by a human looking for a
 * specific reported value, so a dangling half-line invites misreading a number that was cut in two.
 *
 * **The multi-byte guarantee holds on BOTH branches, and it used to hold on one.** Cutting to a line
 * boundary removes the split-character case for free — but only when there IS a newline inside the
 * cap. A single line longer than the whole budget takes the byte cut instead, and a byte cut can land
 * mid-character, which `toString('utf8')` renders as U+FFFD. That is the branch a reader reaches
 * exactly when the head is one enormous line, and a replacement character inside a reported number is
 * the misreading this bound exists to prevent. The decoder below withholds an incomplete trailing
 * sequence rather than emitting a broken one, so the claim is now unconditional.
 *
 * @param {String|null|undefined} value Text to bound.
 * @param {Number} maxBytes Byte cap.
 * @returns {{text: String, truncated: Boolean, maxBytes: Number}}
 */
export function boundUtf8Head(value, maxBytes) {
    return boundUtf8(value, maxBytes, buffer => {
        // `write()` retains an incomplete trailing multi-byte sequence instead of emitting it, so the
        // slice never ends in a half character. Decoding with `toString('utf8')` would emit U+FFFD there,
        // and the newline cut below only hides it when a newline exists to cut at.
        const sliced      = new StringDecoder('utf8').write(buffer.subarray(0, maxBytes)),
              lastNewline = sliced.lastIndexOf('\n');

        // No newline inside the cap means one line longer than the whole budget — keep the byte cut
        // rather than returning nothing, since an over-long single line is still evidence.
        return lastNewline > 0 ? sliced.slice(0, lastNewline + 1) : sliced;
    });
}

function unavailable({filePath = null, reason, details = null}) {
    return {
        ok      : false,
        status  : 'unavailable',
        filePath,
        ageMs   : null,
        snapshot: null,
        reason,
        details
    };
}

function inspectSnapshotSchema(snapshot) {
    const
        missingSections = CURRENT_SNAPSHOT_SECTIONS
            .filter(section => !ADDITIVE_SNAPSHOT_SECTIONS.includes(section))
            .filter(section => !Object.hasOwn(snapshot || {}, section)),
        producer        = sanitizeProducerMetadata(snapshot?.producer),
        producerMissing = !snapshot?.producer;

    let status = 'available',
        reason = null;

    if (missingSections.length > 0) {
        status = 'degraded';
        reason = 'snapshot-section-missing';
    } else if (producerMissing) {
        status = 'degraded';
        reason = 'snapshot-producer-metadata-missing';
    }

    return {
        schemaVersion          : DEPLOYMENT_STATE_BRIDGE_SCHEMA_VERSION,
        recordType             : 'deployment-state-schema-diagnostics',
        status,
        reason,
        expectedSections       : CURRENT_SNAPSHOT_SECTIONS,
        missingSections,
        producerMetadataPresent: !producerMissing,
        producer
    };
}

function sanitizeProducerMetadata(producer) {
    const source = producer && typeof producer === 'object' ? producer : CURRENT_PRODUCER_METADATA;

    return {
        name         : typeof source.name === 'string' ? source.name : CURRENT_PRODUCER_METADATA.name,
        schemaVersion: Number.isFinite(source.schemaVersion) ? source.schemaVersion : DEPLOYMENT_STATE_BRIDGE_SCHEMA_VERSION,
        sections     : Array.isArray(source.sections)
            ? source.sections.filter(section => CURRENT_SNAPSHOT_SECTIONS.includes(section))
            : [...CURRENT_SNAPSHOT_SECTIONS]
    };
}

function assertFilePath(filePath, callerName) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
        throw new TypeError(`${callerName}: filePath is required`);
    }
}

/**
 * @summary Identifies a terminal that claims an uncertain restart settled as applied.
 * @param {Object} entry Recovery-run entry.
 * @param {String} serviceKey Compose service whose count is being projected.
 * @returns {Boolean}
 */
export function isAppliedRestartSettlementCandidate(entry, serviceKey) {
    const details = entry?.details;

    return details?.reasonCode === 'restart-effect-observed-applied' &&
        details?.effectDisposition === 'applied' &&
        details?.serviceKey === serviceKey &&
        PLANNED_RESTART_ACTIONS.has(details?.action) &&
        entry?.targetIdentity?.kind === 'compose-service' &&
        entry.targetIdentity.id === serviceKey;
}

/**
 * @summary Verifies the same-container StartedAt movement behind an applied settlement claim.
 * @param {Object} entry Recovery-run entry.
 * @param {String} serviceKey Compose service whose count is being projected.
 * @returns {Boolean}
 */
export function hasPositiveRestartSettlementEvidence(entry, serviceKey) {
    if (!isAppliedRestartSettlementCandidate(entry, serviceKey)) return false;
    if (
        entry.status !== 'actioned' ||
        entry.reobserveRequest !== null ||
        entry.details?.status !== 'actioned' ||
        !Number.isFinite(entry.completedAt)
    ) return false;

    const baseline      = entry.details?.reobservation?.baseline,
          observed      = entry.details?.reobservation?.observed,
          baselineAt    = Date.parse(baseline?.startedAt || ''),
          observedAt    = Date.parse(observed?.startedAt || ''),
          sameContainer = typeof baseline?.containerId === 'string' &&
              baseline.containerId.length > 0 &&
              baseline.containerId === observed?.containerId;

    return sameContainer && Number.isFinite(baselineAt) && Number.isFinite(observedAt) && observedAt > baselineAt;
}

/**
 * @summary Normalizes legacy array and completeness-bearing recovery-run reader results.
 * @param {Array|Object} readResult            Raw recovery-run reader result.
 * @param {Boolean}      [includeActive=false] Whether to extract active retention-class entries.
 * @returns {{entries: Array|undefined, activeEntries?: Array|undefined, completeness: Object|undefined}}
 */
export function normalizeRecoveryRunRead(readResult, includeActive = false) {
    const isArray = Array.isArray(readResult),
          entries = isArray ? readResult : readResult?.entries,
          result  = {entries, completeness: isArray ? {status: 'complete'} : readResult?.completeness};

    if (includeActive) {
        result.activeEntries = Array.isArray(readResult?.activeEntries)
            ? readResult.activeEntries
            : entries?.filter(entry => entry?.details?.retentionClass === ACTIVE_RECOVERY_RUN_RETENTION_CLASS);
    }

    return result;
}

/**
 * @summary Summarizes a container's Docker inspect payload into the bounded bridge projection.
 * @param {Object|null} inspect Docker inspect payload.
 * @param {Function} summarizeProbeReliability Health-ring reliability summarizer.
 * @returns {Object|null}
 */
export function summarizeInspect(inspect, summarizeProbeReliability) {
    if (!isObjectRecord(inspect)) return null;

    const state = inspect.State || {};

    return {
        name        : inspect.Name || null,
        image       : inspect.Config?.Image || inspect.Image || null,
        restartCount: toSafeNumber(inspect.RestartCount),
        // Admitted by this ticket's Contract Ledger. Paired with `stats.memoryLimitBytes`, which is
        // already published, it lets a reader see a ceiling declared BELOW the container's own
        // allowance — the shape that aborts Node while the cgroup still looks half-idle.
        //
        // `nodeCommand` travels WITH it because the two are only meaningful together: a null ceiling
        // is a finding on a Node service and a non-event on anything else. Publishing the ceiling
        // alone would make every reader re-derive the qualifier, and re-derivation is where the
        // image-name proxy gets invented.
        declaredHeapCeilingMb: parseDeclaredHeapCeilingMb(inspect.Config?.Cmd),
        nodeCommand          : isNodeCommand(inspect.Config?.Cmd),
        // Named `currentRun`, not `state`. A
        // container runtime's `State` block describes the run that is happening NOW, so after an OOM
        // kill and restart it reports the NEW run's `ExitCode: 0` and `OOMKilled: false` — which is
        // how seven hours of work got built on "the process exited cleanly" for a container that had
        // been killed. A reader who sees an unqualified `exitCode` under a service has no way to know
        // which run it describes, and the wrong default assumption is the dangerous one.
        //
        // The cause of a restart is in `deaths[]` beside this, and it is the only place it is
        // trustworthy. These fields stay, because a current run's own exit status is real
        // information; they are named so it cannot be mistaken for the death that preceded it.
        currentRun: {
            status    : state.Status || null,
            health    : state.Health?.Status || null,
            startedAt : state.StartedAt || null,
            finishedAt: state.FinishedAt || null,
            exitCode  : toSafeNumber(state.ExitCode),
            oomKilled : toSafeBoolean(state.OOMKilled),
            error     : state.Error || null,
            // Published BESIDE `health`, never folded into it. `health` remains the runtime's own
            // verdict — consumers and the recovery lane depend on that meaning being untouched —
            // while this carries the rate that verdict cannot express.
            probeReliability: summarizeProbeReliability(state.Health)
        }
    };
}

/**
 * Counts the lines of a published text, treating a trailing terminator as ending the last line
 * rather than starting a new empty one.
 *
 * `'a\nb\n'.split('\n')` is three segments and two lines — the third is what follows the final
 * terminator, which is nothing. Reporting three would put the record at odds with anyone who counts
 * what they were given, and the count is the field that gets used.
 *
 * @summary Lines in a text, where a trailing newline terminates rather than opens a line.
 * @param {String} text
 * @returns {Number}
 */
export function countLines(text) {
    if (!text) return 0;

    const segments = text.split('\n').length;

    return text.endsWith('\n') ? segments - 1 : segments;
}

/** @summary Summarizes a Docker stats payload into bounded CPU, memory, and PID metrics. */
export function summarizeStats(stats) {
    if (!isObjectRecord(stats)) return null;

    return {
        cpuPercent      : calculateDockerCpuPercent(stats),
        memoryPercent   : calculateDockerMemoryPercent(stats),
        memoryUsageBytes: toSafeNumber(Number(stats.memory_stats?.usage)),
        // what the percent counts: usage without the file cache the kernel reclaims first
        memoryInUseBytes: calculateDockerMemoryInUseBytes(stats),
        memoryLimitBytes: toSafeNumber(Number(stats.memory_stats?.limit)),
        pidsCurrent     : toSafeNumber(Number(stats.pids_stats?.current))
    };
}

/** @summary Bounds and packages container tail logs alongside the optional startup-head envelope. */
export function summarizeLogs(logs, maxBytes, {sameTarget = false, startup = null} = {}) {
    // A missing tail read must not suppress the startup head: the two come from separate reads and
    // fail independently, so collapsing them would hide a head that was successfully captured behind
    // an unrelated tail failure.
    if (!isObjectRecord(logs)) return startup ? {startup} : null;

    const bounded = boundUtf8Tail(logs.logs, maxBytes);

    return {
        // The head of THIS incarnation, where the process reported what it decided. Always an
        // envelope, never a bare string — every unavailable arm carries its own reason, so an absent
        // head is never read as "this service printed nothing at startup".
        startup,
        // `incarnationBounded` is set ONLY from the producer's echoed receipt — never from a
        // caller-supplied flag and never inferred here. A consumer that attributes a death to this
        // slice is trusting that the daemon actually applied the interval, so the claim has to
        // originate where it was applied rather than where it is wanted.
        appliedSince: toSafeString(logs.appliedSince),
        appliedUntil: toSafeString(logs.appliedUntil),
        // BOTH proofs or nothing: the producer applied a real interval, AND it applied it to the
        // same container the stopped fact describes.
        incarnationBounded: logs.bounded === true && sameTarget === true,
        maxBytes          : bounded.maxBytes,
        tail              : toSafeNumber(logs.tail),
        text              : bounded.text,
        truncated         : bounded.truncated
    };
}

/** @summary Projects a runtime-access error into a bounded diagnostic entry. */
export function summarizeRuntimeAccessError(error, {operation}) {
    return {
        operation,
        message: error.message,
        reason : error.reason || 'runtime-access-error',
        code   : error.code || null,
        details: sanitizeRuntimeAccessDetails(error.details)
    };
}

/** @summary Reduces runtime-access error details to its safe public allowlist. */
export function sanitizeRuntimeAccessDetails(details) {
    if (!isObjectRecord(details)) return null;

    return {
        enabled             : Boolean(details.enabled),
        mechanism           : details.mechanism || null,
        composeProject      : details.composeProject || null,
        allowedServices     : copyArray(details.allowedServices),
        readOperations      : copyArray(details.readOperations),
        lifecycleOperations : copyArray(details.lifecycleOperations),
        auditMode           : details.auditMode || null,
        socketPathConfigured: Boolean(details.socketPathConfigured),
        serviceKey          : details.serviceKey || null,
        filters             : details.filters || null,
        matchCount          : toSafeNumber(details.matchCount),
        hints               : unique(copyArray(details.hints).filter(Boolean))
    };
}

/** @summary Reports whether any error on a service snapshot is a runtime lookup failure. */
export function hasLookupFailure(service) {
    return (service.errors || []).some(error => LOOKUP_FAILURE_REASONS.has(error.reason));
}

/** @summary Builds deduplicated remediation hints for bridge-level lookup failures. */
export function buildBridgeHints({reason, failureReasonCounts}) {
    const hints = [];

    if (reason === 'broad-service-lookup-failure') {
        hints.push('All observed services failed runtime lookup; verify the orchestrator Docker socket mount and Compose project/service labels before investigating individual services.');
    }

    if (failureReasonCounts['compose-service-no-match']) {
        hints.push('If the stack uses a non-default Compose project, set NEO_ORCHESTRATOR_RUNTIME_ACCESS_COMPOSE_PROJECT to the project label shown by Docker Compose.');
        hints.push('Ensure NEO_ORCHESTRATOR_RUNTIME_ACCESS_ALLOWED_SERVICES and NEO_DEPLOYMENT_STATE_BRIDGE_ALLOWED_SERVICES name Docker com.docker.compose.service labels, not container names.');
    }

    if (failureReasonCounts['compose-service-ambiguous']) {
        hints.push('Multiple containers matched a service label; configure NEO_ORCHESTRATOR_RUNTIME_ACCESS_COMPOSE_PROJECT to disambiguate.');
    }

    if (failureReasonCounts['docker-socket-unavailable'] || failureReasonCounts['docker-socket-forbidden']) {
        hints.push('Mount /var/run/docker.sock into the orchestrator with sufficient read permissions when B1 runtime diagnostics are intended, or disable runtime access explicitly.');
    }

    return unique(hints);
}

/** @summary Counts items grouped by a derived key function. */
export function countBy(values, getKey = value => value) {
    return values.reduce((acc, value) => {
        const key = getKey(value);
        acc[key] = (acc[key] || 0) + 1;
        return acc;
    }, {});
}

/** @summary Returns a deduplicated array preserving first-seen order. */
export function unique(values) {
    return [...new Set(values)];
}

/** @summary Checks whether a candidate service key contains only safe identifier characters. */
export function isSafeServiceKey(value) {
    return typeof value === 'string' && /^[a-zA-Z0-9_.-]+$/.test(value);
}

/**
 * @summary Folds Docker OOM/die events into a bounded newest-first death history.
 * @param {Object[]} events Normalized Docker events.
 * @param {Object[]} [previous=[]] Previously published death records.
 * @param {Number} [limit=10] Maximum records to retain.
 * @returns {Object[]}
 */
export function foldDockerDeathEvents(events, previous = [], limit = 10) {
    return foldDockerDeathWindow(events, {deaths: previous}, limit).deaths
}

/**
 * @summary Carries unmatched OOM events into the next successful read of the same service.
 * @param {Object[]} events Normalized events, including any cursor overlap.
 * @param {Object} [previous] Prior successful fold. Only deaths are published.
 * @param {Number} [limit=10] Maximum deaths and maximum pending containers retained separately.
 * @param {Number} [pendingSinceMs=0] Oldest pending OOM still eligible for carry-over.
 * @returns {{deaths: Object[], pending: Object[]}} Newest first, at most one pending event per container.
 */
export function foldDockerDeathWindow(events, previous = {}, limit = 10, pendingSinceMs = 0) {
    if (!Number.isInteger(limit) || limit < 0) {
        throw new TypeError('foldDockerDeathEvents: limit must be a non-negative integer');
    }

    const merged      = new Map(),
          recordDeath = (atMs, exitCode, oomKilled) => {
              if (!Number.isFinite(atMs)) return;

              const normalized = {at: new Date(atMs).toISOString(), exitCode: toSafeNumber(exitCode), oomKilled: oomKilled === true},
                    key        = `${normalized.at}|${normalized.exitCode ?? 'null'}`,
                    prior      = merged.get(key);

              merged.set(key, prior?.oomKilled ? prior : normalized);
          };

    for (const record of copyArray(previous.deaths)) {
        recordDeath(Date.parse(record?.at || ''), record?.exitCode, record?.oomKilled);
    }

    const pending = new Map(),
          current = copyArray(events).filter(event => positiveNumberOrNull(event?.atMs) !== null),
          carried = copyArray(previous.pending).filter(oom => oom.atMs >= pendingSinceMs &&
              !current.some(event => event.containerId === oom.containerId && event.atMs === oom.atMs &&
                  String(event.action).toLowerCase() === 'oom'));

    // Let the replay establish ordering when an OOM and death share a timestamp.
    const ordered = carried.concat(current);

    // Replayed deaths can predate a pending OOM. Merge in event time before consuming it.
    for (const event of ordered.sort((a, b) => a.atMs - b.atMs)) {
        const {containerId, atMs} = event,
              action              = String(event.action || '').toLowerCase();

        if (typeof containerId !== 'string' || !containerId) continue;

        if (action === 'oom') {
            pending.set(containerId, {containerId, atMs, action})
        } else if (action === 'die') {
            recordDeath(atMs, event.exitCode, pending.delete(containerId))
        }
    }

    return {
        deaths : [...merged.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit),
        pending: [...pending.values()].filter(event => event.atMs >= pendingSinceMs).sort((a, b) => b.atMs - a.atMs).slice(0, limit)
    }
}

/**
 * Builds a stable, order-independent signature of the snapshot's per-service status. Used to
 * edge-trigger the success log: an unchanged signature means a healthy steady-state write whose
 * log line carries no new information and is therefore suppressed.
 * @summary Order-independent per-service status signature for edge-triggered bridge logging.
 * @param {Object[]} services Collected per-service snapshot envelopes.
 * @returns {String}
 */
export function buildServiceStateSignature(services) {
    return (Array.isArray(services) ? services : [])
        .map(service => `${service.serviceKey}:${service.status}`)
        .sort()
        .join(',');
}

/** @summary Creates an Error tagged with a stable diagnostic `code`. */
export function createDiagnosticError(code, message = code) {
    return Object.assign(new Error(message), {code});
}

/** @summary Projects an error into a bounded `{reason, code, messageClass}` diagnostic envelope. */
export function summarizeDiagnosticError(error, reason) {
    return {reason, code: error.code || null, messageClass: error.name || 'Error'};
}

/**
 * @summary Shallow-copies an array value or returns an empty array for non-arrays.
 * @param {*} value Candidate array.
 * @returns {Array}
 */
export function copyArray(value) {
    return Array.isArray(value) ? [...value] : [];
}

/**
 * @summary Formats a positive finite epoch timestamp as an ISO string, or `null`.
 * @param {*} value Candidate epoch ms.
 * @returns {String|null}
 */
export function positiveIsoOrNull(value) {
    return positiveNumberOrNull(value) !== null ? new Date(value).toISOString() : null;
}

/**
 * @summary Returns a positive finite number or `null`.
 * @param {*} value Candidate number.
 * @returns {Number|null}
 */
export function positiveNumberOrNull(value) {
    return Number.isFinite(value) && value > 0 ? value : null;
}
