import fs                from 'fs-extra';
import {StringDecoder}   from 'node:string_decoder';
import {writeFileAtomic} from '../../shared/atomicFileWrite.mjs';

export const DEPLOYMENT_STATE_BRIDGE_SCHEMA_VERSION = 1;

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
    'engineDisk',
    'roleResidency'
];

// Additive schema-compatible sections: produced when present, tolerated absent in older snapshots
// (a snapshot predating the section's introduction stays valid, never degraded for its absence).
const ADDITIVE_SNAPSHOT_SECTIONS = ['maintenance', 'heavyMaintenanceStarvation', 'engineDisk', 'roleResidency'];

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
 * @param {Object|null} [options.engineDisk=null] Bounded Docker engine disk snapshot.
 * @param {Object|null} [options.roleResidency=null] Per-role model residency map keyed by logical
 * model role (`chat`, `embedding`, plus `graph` when separately configured/resolved), observed
 * directly against each role's configured provider endpoint rather than gated on Compose services.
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
    roleResidency = null,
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

    if (roleResidency !== null && roleResidency !== undefined) {
        snapshot.roleResidency = roleResidency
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
              schemaDiagnostics = inspectSnapshotSchema(snapshot);

        if (stale) {
            return {
                ok    : false,
                status: 'stale',
                filePath,
                ageMs,
                staleAfterMs,
                snapshot,
                schemaDiagnostics,
                reason: 'snapshot-stale'
            };
        }

        if (schemaDiagnostics.status === 'degraded') {
            return {
                ok     : false,
                status : 'degraded',
                filePath,
                ageMs,
                staleAfterMs,
                snapshot,
                schemaDiagnostics,
                reason : schemaDiagnostics.reason,
                details: schemaDiagnostics
            };
        }

        return {
            ok    : true,
            status: 'available',
            filePath,
            ageMs,
            staleAfterMs,
            snapshot,
            schemaDiagnostics,
            reason: null
        };
    } catch (error) {
        if (error.code === 'ENOENT') {
            return unavailable({filePath, reason: 'snapshot-missing'});
        }

        return unavailable({filePath, reason: 'snapshot-read-failed', details: {message: error.message}});
    }
}

/**
 * @summary Bounds a UTF-8 string to the last `maxBytes` bytes.
 * @param {String|null|undefined} value Text to bound.
 * @param {Number} maxBytes Byte cap.
 * @returns {{text: String, truncated: Boolean, maxBytes: Number}}
 */
export function boundUtf8Tail(value, maxBytes) {
    const text = value == null ? '' : String(value);

    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
        return {text: '', truncated: text.length > 0, maxBytes};
    }

    const buffer = Buffer.from(text, 'utf8');
    if (buffer.length <= maxBytes) {
        return {text, truncated: false, maxBytes};
    }

    return {
        text     : buffer.subarray(buffer.length - maxBytes).toString('utf8'),
        truncated: true,
        maxBytes
    };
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
    const text = value == null ? '' : String(value);

    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
        return {text: '', truncated: text.length > 0, maxBytes};
    }

    const buffer = Buffer.from(text, 'utf8');

    if (buffer.length <= maxBytes) {
        return {text, truncated: false, maxBytes};
    }

    // `write()` retains an incomplete trailing multi-byte sequence instead of emitting it, so the
    // slice never ends in a half character. Decoding with `toString('utf8')` would emit U+FFFD there,
    // and the newline cut below only hides it when a newline exists to cut at.
    const sliced      = new StringDecoder('utf8').write(buffer.subarray(0, maxBytes)),
          lastNewline = sliced.lastIndexOf('\n');

    return {
        // No newline inside the cap means one line longer than the whole budget — keep the byte cut
        // rather than returning nothing, since an over-long single line is still evidence.
        text     : lastNewline > 0 ? sliced.slice(0, lastNewline + 1) : sliced,
        truncated: true,
        maxBytes
    };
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
