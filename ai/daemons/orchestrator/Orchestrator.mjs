// Class bootstrap belongs to `daemon.mjs`; this consumed class relies on global Neo.
import fs              from 'fs-extra';
import net             from 'net';
import path            from 'path';
import ClassSystemUtil from 'neo.mjs/src/util/ClassSystem.mjs';
import AiConfig        from '../../config.mjs';
import OrchestratorBase, {
    pruneOldDailyLogs,
    rotateLogFileIfNewDay
} from './OrchestratorBase.mjs';
import HealthService, {
    createEmbeddingProbeTimeoutError
}                      from '../../services/memory-core/HealthService.mjs';
import SQLite          from '../../graph/storage/SQLite.mjs';
import {
    describeMemoryWindowReachability,
    describeSaturationThresholdDomain
}                                                                                from './services/memoryPressureDisposition.mjs';
import TenantRepoSyncService                                                      from './services/TenantRepoSyncService.mjs';
import {getDueTask as summaryGetDueTaskImport}                                    from './scheduling/summary.mjs';
import {getDueTask as backupGetDueTaskImport}                                     from './scheduling/backup.mjs';
import {getDueTask as graphLogCompactionGetDueTaskImport}                         from './scheduling/graphLogCompaction.mjs';
import {getDueTask as goldenPathGetDueTaskImport}                                 from './scheduling/goldenPath.mjs';
import {getDueTask as dreamGetDueTaskImport}                                      from './scheduling/dream.mjs';
import {getDueTask as embedDrainLivenessWatchdogGetDueTaskImport}                 from './scheduling/embedDrainLivenessWatchdog.mjs';
import {getDueTask as datedItemsOverdueGetDueTaskImport}                          from './scheduling/datedItemsOverdue.mjs';
import {runSessionRotation}                                                       from './scheduling/sessionRotation.mjs';
import kbConfig                                                                   from '../../mcp/server/knowledge-base/config.mjs';
import memoryCoreConfig                                                           from '../../mcp/server/memory-core/config.mjs';
import {resolveVectorGenerationElectionDir}                                       from '../../services/shared/vector/generationElectionStore.mjs';
import MailboxService                                                             from '../../services/memory-core/MailboxService.mjs';
import WakeSubscriptionService                                                    from '../../services/memory-core/WakeSubscriptionService.mjs';
import WebhookDeliveryService                                                     from '../../services/memory-core/WebhookDeliveryService.mjs';
import {readWakeRecord}                                                           from '../../services/memory-core/wakeDeliveryReader.mjs';
import OperatorPresenceService                                                    from '../../services/memory-core/OperatorPresenceService.mjs';
import RequestContextService                                                      from '../../mcp/server/shared/services/RequestContextService.mjs';
import {normalizeAgentIdentityNodeId}                                             from '../../graph/normalizeAgentIdentityNodeId.mjs';
import DeploymentRuntimeAccessService                                             from './services/DeploymentRuntimeAccessService.mjs';
import DeploymentStateBridgeService                                               from './services/DeploymentStateBridgeService.mjs';
import RecoveryActuatorService                                                    from './services/RecoveryActuatorService.mjs';
import ContainerHealthControllerService                                           from './services/ContainerHealthControllerService.mjs';
import ContainerHealthDiagnosisService                                            from './services/ContainerHealthDiagnosisService.mjs';
import DiskPressureDefectService, {reconcileSnapshotDefects}                      from './services/DiskPressureDefectService.mjs';
import {buildBootIdentitySource}                                                  from './services/buildBootIdentitySource.mjs';
import {recordBootIdentityFact}                                                   from './services/recordBootIdentityFact.mjs';
import DataIntegrityDiagnosisService                                              from './services/DataIntegrityDiagnosisService.mjs';
import DataRecoveryActuatorService                                                from './services/DataRecoveryActuatorService.mjs';
import {auditChromaVectorCoverage}                                                from '../../scripts/maintenance/checkChromaIntegrity.mjs';
import {createReEmbedMissingHeal, createReEmbedMissingHealOperation}              from '../../services/memory-core/helpers/reEmbedMissingHeal.mjs';
import {appendHealEvent, healEventsToRecentRuns, queryHealLedger, readHealLedger} from '../../services/memory-core/helpers/healEventLedgerStore.mjs';
import {validateHealLedgerRetention, HEAL_LEDGER_DIR_NAME}                        from '../../services/memory-core/helpers/healEventLedgerStore.mjs';
import {detectChronicUnsafeInput}                                                 from '../../services/memory-core/helpers/healActionDispatch.mjs';
import {quarantineCollection, storeFenceTargets, unquarantineCollection}          from '../../services/memory-core/helpers/quarantineStore.mjs';
import {createFreezeHealOperation, createStoreFenceOperations, runFreezeReprobe}  from '../../services/memory-core/helpers/freezeReprobeRunner.mjs';
import {createThrottleShedHealOperation}                                          from '../../services/memory-core/helpers/throttleShedHeal.mjs';
import {
    createDefragHealOperation,
    measureChromaDiskHeadroom,
    streamKbBundleIntoCollection,
    validateCanonicalCollectionAgainstBundle,
    waitForChromaHeartbeat
} from '../../services/memory-core/helpers/defragHeal.mjs';
import {decideSystemicCircuit, foldSystemicCircuitState}                          from '../../services/memory-core/helpers/healSystemicCircuit.mjs';
import {
    KB_ChromaManager,
    KB_DatabaseService,
    KB_LifecycleService,
    Memory_ChromaManager as ChromaManager,
    Memory_GraphService as GraphService,
    Memory_StorageRouter as StorageRouter,
    Memory_TextEmbeddingService as TextEmbeddingService
} from '../../services.mjs';
import {createRestoreEmptyTargetOperation} from '../../services/memory-core/helpers/restoreEmptyTargetOperation.mjs';
import {createRestoreTargetSetStorage}     from '../../services/memory-core/helpers/restoreTargetSetStorage.mjs';
import {
    appendRestoreTargetSetTransition,
    readRestoreTargetSetTransitions
} from '../../services/memory-core/helpers/restoreTargetSetStateStore.mjs';
import {buildDataIntegrityCoverageDiagnosis}    from './services/dataIntegrityCoverageDiagnosis.mjs';
import {assembleDataIntegrityEvidence}          from './services/dataIntegrityEvidenceAssembler.mjs';
import {createLiveDimensionConsistencyGatherer} from './services/dimensionConsistencyGatherer.mjs';
import {
    createLiveKbDeadElementGatherer,
    readLiveKbDeadElements
} from './services/kbDeadElementGatherer.mjs';
import {createRemDigestion}                           from '../../../src/evolution/createRemDigestion.mjs';
import ConceptDiscoveryService                        from '../../services/ingestion/ConceptDiscoveryService.mjs';
import SwarmHeartbeatService                          from './services/SwarmHeartbeatService.mjs';
import GoldenPathSynthesizer                          from '../../services/graph/GoldenPathSynthesizer.mjs';
import {getDueTask as tenantRepoSyncGetDueTaskImport} from './scheduling/tenantRepoSync.mjs';
import {authorityLeaseFilename}                       from './authorityLease.mjs';
import {FileLeaseLostError}                           from '../shared/fileLease.mjs';
import {writeBootIdentityFact}                        from './services/bootIdentityFactStore.mjs';
import {
    getProviderActivityMetrics,
    PROVIDER_ACTIVITY_PRODUCER_TTL_MS
} from '../../services/shared/providerActivityLedger.mjs';
import {inspectProviderActivityStatus} from '../../services/shared/providerActivityStatusStore.mjs';
import {withHeavyMaintenanceLease}     from './services/heavyMaintenanceLeasePrimitives.mjs';

import {resolveCloudOnlyDefault} from './services/deploymentDurabilityPosture.mjs';

export {pruneOldDailyLogs, rotateLogFileIfNewDay};

/**
 * Stable waiter identity for the provider-residency repair actuator.
 *
 * It is deliberately NOT in `DEFAULT_HEAVY_MAINTENANCE_TASK_NAMES`: this actuator competes for the
 * heavy lane but is not itself heavy maintenance, so it registers a wait without joining the mutex
 * that would then block on itself.
 * @type {String}
 */
const PROVIDER_RESIDENCY_TASK_NAME = 'provider-residency-repair';

/**
 * Deadline for the boot-time configured-tenant-repo coverage prewarm. An internal liveness bound
 * rather than deployment policy: exceeding it costs ranking precision on the first sweep (the
 * unresolved fail-safe posture still ranks bootstrap), while an unbounded wait would stop the
 * daemon from polling at all.
 * @type {Number}
 */
export const CONFIGURED_TENANT_REPO_PREWARM_TIMEOUT_MS = 10_000;

/** @summary Opens/creates the orchestrator sqlite DB via the shared Memory Core schema bootstrap. */
export async function initializeDatabaseSelfBootstrap(dbPath) {
    const storage = Neo.create(SQLite, {dbPath});
    await storage.ready();
    return storage.db;
}

/**
 * Resolves a cloud-deployment-aware boolean toggle from `AiConfig.orchestrator.cloudOnly[key]`.
 * Inverse of `resolveDeploymentEnabled`: `null` in cloudOnly means "use the deployment-profile
 * default" (cloud = enabled, local = disabled); explicit `true`/`false` overrides. Used for
 * lanes classified cloud-deployable by the deployment policy (e.g. `tenant-repo-sync`).
 *
 * @param {String} key
 * @returns {Boolean}
 */
// Exported so a cross-module controller (e.g. the recovery actuator's B1 compose-service selection
// point) can consult a cloudOnly mode-gate without scattering raw `deploymentMode` reads — the
// reactive-config-as-single-source-of-truth pattern: read resolved leaves at the use site, never re-derive.
export function resolveCloudOnlyEnabled(key) {
    return resolveCloudOnlyDefault(AiConfig.orchestrator.cloudOnly[key], AiConfig.orchestrator.deploymentMode);
}

/**
 * Target-set restore storage methods forwarded lazily by `restore-empty-target`.
 * @type {ReadonlyArray<String>}
 */
const RESTORE_STORAGE_METHODS = Object.freeze([
    'inspectFreshTargetSet', 'stageTargetSet', 'validateStagedTargetSet', 'promoteComponent',
    'revalidateProductionTargetSet', 'reconcileAttempt', 'cleanupUnpromotedStaging', 'cleanupCommittedArtifacts'
]);

/**
 * Container-plane reactive service slots instantiated in dependency order during `initPlaneServices()`.
 * `containerHealthControllerService` MUST follow `recoveryActuatorService` so construction wiring receives it.
 * @type {ReadonlyArray<String>}
 */
const PLANE_SERVICE_SLOTS = Object.freeze([
    'deploymentRuntimeAccessService', 'containerHealthDiagnosisService', 'deploymentStateBridgeService',
    'recoveryActuatorService', 'containerHealthControllerService', 'diskPressureDefectService',
    'dataRecoveryActuatorService', 'dataIntegrityDiagnosisService'
]);

/**
 * @summary Ensures the container-plane graph database is ready before a graph-backed maintenance pass.
 * @param {String} surface Caller label passed to `GraphService.requireDb`.
 * @returns {Promise<void>}
 */
async function requireGraphReady(surface) {
    await GraphService.ready();
    GraphService.requireDb(surface);
}

/**
 * @summary Races a boot-path promise against a timer deadline, clearing the timer on settlement.
 * Resolves `true` when `promise` settles before `deadlineMs`, or `false` on deadline; propagates rejections.
 * @param {Promise<*>|undefined} promise Boot-path promise to bound.
 * @param {Number} deadlineMs Maximum wait in milliseconds.
 * @returns {Promise<Boolean>}
 */
async function raceWithDeadline(promise, deadlineMs) {
    let timer;

    try {
        return await Promise.race([
            Promise.resolve(promise).then(() => true),
            new Promise(resolve => { timer = setTimeout(() => resolve(false), deadlineMs); })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * @summary Container-plane Neo daemon class for Agent OS maintenance scheduling.
 *
 * Extends {@link Neo.ai.daemons.OrchestratorBase} with container-plane capabilities
 * (graph storage, Chroma, container health/recovery, tenant repo sync, REM digestion,
 * and Golden Path synthesis). `host-edge` processes use `OrchestratorBase` directly so
 * importing the daemon never pulls container-plane stores or MCP server loggers.
 *
 * @class Neo.ai.daemons.Orchestrator
 * @extends Neo.ai.daemons.OrchestratorBase
 * @singleton
 * @see ai/daemons/orchestrator/daemon.mjs
 * @see ai/daemons/orchestrator/OrchestratorBase.mjs
 * @see ai/daemons/orchestrator/scheduling/summary.mjs
 * @see ai/services/memory-core/HealthService.mjs#recordTaskOutcome
 * @see learn/agentos/v13-path.md
 */
export class Orchestrator extends OrchestratorBase {
    static config = {
        className                        : 'Neo.ai.daemons.Orchestrator',
        singleton                        : true,
        deploymentRuntimeAccessService_  : null,
        deploymentStateBridgeService_    : null,
        containerHealthDiagnosisService_ : null,
        containerHealthControllerService_: null,
        diskPressureDefectService_       : null,
        dataRecoveryActuatorService_     : null,
        dataIntegrityDiagnosisService_   : null,
        healthService                    : HealthService
    }

    tenantRepoSyncService    = TenantRepoSyncService
    /** @summary Defers community storage imports until this authority owns an executing task. */
    communityReconciliationService = {
        runTask: async options => {
            if (!this.isTaskAuthorityOwned('community-reconciliation')) {
                return {status: 'skipped', reasonCode: 'COMMUNITY_RECONCILIATION_AUTHORITY_NOT_OWNED'}
            }
            const {default: service} = await import('./services/CommunityReconciliationService.mjs');
            return service.runTask(options)
        }
    }
    remDigestion             = createRemDigestion()
    conceptDiscoveryService  = ConceptDiscoveryService
    swarmHeartbeatService    = SwarmHeartbeatService
    goldenPathSynthesizer    = GoldenPathSynthesizer
    initializeDatabaseFn     = initializeDatabaseSelfBootstrap
    /** @summary Reads the resolved provider-telemetry enablement leaf at use time. */
    providerActivityTelemetryEnabledReader = () => memoryCoreConfig.toolTelemetry.enabled
    /** @summary Reads recorder-owned health sidecars for the provider-activity projection. */
    providerActivityStatusReader = inspectProviderActivityStatus
    summaryGetDueTask        = summaryGetDueTaskImport
    backupGetDueTask         = backupGetDueTaskImport
    graphLogCompactionGetDueTask = graphLogCompactionGetDueTaskImport
    tenantRepoSyncGetDueTask = tenantRepoSyncGetDueTaskImport
    dreamGetDueTask          = dreamGetDueTaskImport
    goldenPathGetDueTask     = goldenPathGetDueTaskImport
    embedDrainLivenessWatchdogGetDueTask = embedDrainLivenessWatchdogGetDueTaskImport
    datedItemsOverdueGetDueTask          = datedItemsOverdueGetDueTaskImport
    recordBootIdentityFactFn       = recordBootIdentityFact

    embeddingAuthorizationFlight  = null
    /** @summary The session-rotation lane's logged wait reason per receipt, kept across passes. */
    rotationWaitsLogged           = new Map()

    deploymentRuntimeAccessWriteLog  = (level, msg) => this.writeLog(level, msg)
    deploymentStateBridgeWriteLog    = (level, msg) => this.writeLog(level, msg)
    containerHealthControllerWriteLog = (level, msg) => this.writeLog(level, msg)

    /**
     * @summary Broadcasts a high-priority swarm/operator stall alarm over A2A and nudges the harness owner.
     *
     * Each transport leg is independently guarded so a failure in one never suppresses the other.
     * `wakeSuppressed: false` is REQUIRED on the `AGENT:*` broadcast: fan-out is quiet by default, so
     * omitting it would leave a pipeline-wide stall alarm mute until natural seat intake.
     *
     * @param {Object} options
     * @param {String} options.label Watchdog label used in failure logs.
     * @param {String} options.subject Alarm subject line.
     * @param {String} options.body Durable alarm body.
     * @returns {Promise<void>}
     */
    async dispatchStallAlarm({label, subject, body}) {
        const sender = process.env.NEO_AGENT_IDENTITY
            ? normalizeAgentIdentityNodeId(process.env.NEO_AGENT_IDENTITY)
            : '@system';

        try {
            await RequestContextService.run({agentIdentityNodeId: sender}, () =>
                MailboxService.addMessage({to: 'AGENT:*', subject, body, priority: 'high', wakeSuppressed: false})
            );
        } catch (e) {
            this.writeLog('ERROR', `[Orchestrator] ${label} stall-alarm A2A broadcast failed: ${e.message}`);
        }

        const targetIdentity = this.swarmHeartbeatIdentity;
        if (targetIdentity) {
            try {
                await WakeSubscriptionService.emitHeartbeatPulse({targetIdentity: normalizeAgentIdentityNodeId(targetIdentity)});
            } catch (e) {
                this.writeLog('ERROR', `[Orchestrator] ${label} stall-alarm wake pulse failed: ${e.message}`);
            }
        }
    }

    /**
     * @summary One-shot active alarm dispatcher for the embed-drain liveness watchdog.
     *
     * The watchdog's PASSIVE leg is its `recordTaskOutcome` health record (every check); this is the
     * ACTIVE leg, fired once on stall-onset by the scheduling pipeline. Bound arrow field so it can be
     * passed as `services.embedDrainLivenessAlarmDispatcher`.
     *
     * @param {Object} payload
     * @param {Number} payload.ageMs Age of the oldest un-embedded WAL record.
     * @param {Number} payload.pendingCount Pending (un-embedded) record count.
     * @param {Number} payload.thresholdMs Stall threshold that tripped.
     * @param {Number|null} payload.stalledSince Epoch ms the stall was first observed.
     * @returns {Promise<void>}
     */
    embedDrainLivenessAlarmDispatcher = async ({ageMs, pendingCount, thresholdMs, stalledSince} = {}) => {
        const stalledSinceIso = Number.isFinite(stalledSince) ? new Date(stalledSince).toISOString() : 'unknown';
        const ageHours        = (ageMs / (60 * 60 * 1000)).toFixed(1);
        const subject         = `[embed-drain-stall] oldest un-embedded WAL record is ${ageHours}h old`;
        const body            =
            `The embed-drain liveness watchdog detected a STALLED embed pipeline.\n\n` +
            `- oldest un-embedded WAL record age: ${ageMs}ms (~${ageHours}h)\n` +
            `- pending (un-embedded) record count: ${pendingCount}\n` +
            `- stall threshold: ${thresholdMs}ms\n` +
            `- stalled since: ${stalledSinceIso}\n\n` +
            `The embed drain has stopped reconciling the WAL (process-alive != draining). Semantic recall ` +
            `degrades while the backlog grows. Investigate the embed daemon / drain lock on the drainer clone.`;

        await this.dispatchStallAlarm({label: 'embed-drain', subject, body});
    }

    /**
     * @summary Publishes an observation or handover defect note through the mailbox; rejection keeps the receipt retryable.
     * @param {{subject: String, body: String, taggedConcepts?: String[]}} note Defect-note payload (`taggedConcepts` forwarded when provided).
     * @returns {Promise<Object>} The accepted mailbox write receipt.
     */
    async publishDefectNote(note) {
        const identity = this.swarmHeartbeatIdentity;

        return RequestContextService.run({
            agentIdentityNodeId: identity ? normalizeAgentIdentityNodeId(identity) : '@system'
        }, () => MailboxService.addMessage({priority: 'normal', wakeSuppressed: true, ...note, to: 'AGENT:*'}, {deferProjection: true}));
    }

    /**
     * @summary Publishes a handover defect through the mailbox; rejection keeps the receipt retryable.
     * @param {{subject: String, body: String}} note Counts and source-message identity, never the private handover body.
     * @returns {Promise<Object>} The accepted mailbox write receipt.
     */
    async publishFocusItemsDefect(note) {
        return (this?.publishDefectNote || Orchestrator.prototype.publishDefectNote).call(this, note);
    }

    /**
     * @summary One-shot active alarm dispatcher for the REM consolidation-liveness watchdog.
     *
     * Mirrors {@link #embedDrainLivenessAlarmDispatcher}: dispatches a durable swarm/operator A2A alarm
     * carrying the consolidation-stall payload, then best-effort nudges the harness owner.
     *
     * @param {Object} payload
     * @param {Boolean} payload.hasCycle Whether a successful REM cycle has ever been observed.
     * @param {String|null} payload.lastCompletedAt ISO timestamp of the last successful REM cycle.
     * @param {Number} payload.stalenessMs Age since the last successful REM cycle.
     * @param {Number} payload.undigestedCount Count of sessions still waiting for graph digestion.
     * @param {Number} payload.thresholdMs Stall threshold that tripped.
     * @param {Number|null} payload.stalledSince Epoch ms the stall was first observed.
     * @returns {Promise<void>}
     */
    remConsolidationLivenessAlarmDispatcher = async ({hasCycle, lastCompletedAt, stalenessMs, undigestedCount, thresholdMs, stalledSince} = {}) => {
        const stalledSinceIso = Number.isFinite(stalledSince) ? new Date(stalledSince).toISOString() : 'unknown';
        const staleHours      = (Number(stalenessMs || 0) / (60 * 60 * 1000)).toFixed(1);
        const subject         = hasCycle
            ? `[rem-consolidation-stall] last REM cycle is ${staleHours}h stale`
            : `[rem-consolidation-stall] no REM cycle recorded with ${undigestedCount} undigested sessions`;
        const body            =
            `The REM consolidation-liveness watchdog detected a STALLED graph-digestion pipeline.\n\n` +
            `- last successful REM cycle: ${lastCompletedAt || 'none recorded'}\n` +
            `- age since last successful cycle: ${stalenessMs}ms (~${staleHours}h)\n` +
            `- undigested session count: ${undigestedCount}\n` +
            `- stall threshold: ${thresholdMs}ms\n` +
            `- stalled since: ${stalledSinceIso}\n\n` +
            `Golden Path can keep producing a fresh forecast while the graph stops absorbing sessions. ` +
            `Investigate the dream / REM consolidation lane on the host that owns local graph digestion.`;

        await this.dispatchStallAlarm({label: 'REM consolidation', subject, body});
    }

    /**
     * @summary Sends one overdue-register A2A message from the container plane as the `@system` principal.
     * Direct messages (`to: '@<owner>'`) wake the owner (`wakeSuppressed: false`); fallback `AGENT:*`
     * broadcasts carry `wakeSuppressed: true`.
     * @param {{to: String, subject: String, body: String}} message
     * @returns {Promise<Object>}
     */
    async datedItemsOverdueSendMessage({to, subject, body}) {
        return RequestContextService.run({
            agentIdentityNodeId: '@system',
            principalClass     : 'system',
            sessionId          : 'dated-items-overdue'
        }, () => MailboxService.addMessage({to, subject, body, priority: 'normal', wakeSuppressed: to === 'AGENT:*'}));
    }

    /**
     * @summary Runs the Task expiry sweep for the `task-expiry-sweep` lane against this plane's graph.
     * Without a graph the sweep reports a successful sweep of nothing, so this throws instead and the
     * lane records the run as failed.
     * @returns {Promise<{success: Boolean, sweptCount: Number}>}
     */
    async sweepExpiredTasks() {
        await requireGraphReady('Orchestrator.sweepExpiredTasks');
        return MailboxService.sweepExpiredTasks()
    }

    /**
     * @summary Runs one pass of the `session-rotation` lane: each sunset receipt on this plane's graph
     * becomes one signed `session/rotate` request to its seat's route, and a request the receiver's record
     * shows ended closes its receipt. Throws without a graph, like the expiry sweep, so the lane records
     * the run as failed rather than as a pass over nothing.
     * @returns {Promise<Object>} The pass's counts.
     */
    async rotateSunsetSessions() {
        await requireGraphReady('Orchestrator.rotateSunsetSessions');
        const {windowMs, minIntervalMs, deliveredWithoutSuccessorMs} = AiConfig.orchestrator.sessionRotation;
        return runSessionRotation({
            db              : GraphService.db.storage.db,
            deliver         : (subscription, envelope) => WebhookDeliveryService.deliver(subscription, envelope),
            emitWakePulse   : opts => WakeSubscriptionService.emitHeartbeatPulse(opts),
            operatorPresence: OperatorPresenceService.getOperatorPresence(),
            windowMs, minIntervalMs, deliveredWithoutSuccessorMs,
            writeLog          : this.writeLog.bind(this),
            publishDefectNote : note => this.publishDefectNote(note),
            readRotationRecord: readWakeRecord,
            waitsLogged       : this.rotationWaitsLogged
        })
    }

    /**
     * @param {Neo.ai.daemons.services.DeploymentRuntimeAccessService|Object|null} value
     * @returns {Neo.ai.daemons.services.DeploymentRuntimeAccessService}
     */
    beforeSetDeploymentRuntimeAccessService(value) {
        return ClassSystemUtil.beforeSetInstance(value, DeploymentRuntimeAccessService, {
            runtimeAccessConfig: AiConfig.orchestrator.deploymentRuntimeAccess,
            writeLog           : this.deploymentRuntimeAccessWriteLog
        });
    }

    /**
     * @param {Neo.ai.daemons.services.ContainerHealthDiagnosisService|Object|null} value
     * @returns {Neo.ai.daemons.services.ContainerHealthDiagnosisService}
     */
    beforeSetContainerHealthDiagnosisService(value) {
        // Resolved at the use site and injected — the service holds no env reader of its own.
        const {deploymentStateBridge, diskPressure, memorySaturation, restartChurn} = AiConfig.orchestrator;

        // An unspannable memory window is not a tuning choice — it is a detector that cannot fire on
        // any scheduling path, and it looks identical from the outside to a service that is never
        // saturated. Refusing to start is the honest response: the operator gets both numbers and the
        // two leaves that produce them, instead of a green plane with a dead ceiling watch. This
        // exact pair shipped once (120000ms against a permanent 30000ms span) and CI was green.
        const reachability = describeMemoryWindowReachability({
            windowMs         : memorySaturation.windowMs,
            statsSampleWindow: deploymentStateBridge.statsSampleWindow,
            writeIntervalMs  : deploymentStateBridge.writeIntervalMs
        });

        // Domain before geometry: an impossible threshold makes the window question moot, and the
        // clearer error is the one naming the leaf that cannot mean anything.
        const thresholds = describeSaturationThresholdDomain({
            percent     : memorySaturation.percent,
            storePercent: memorySaturation.storePercent
        });

        if (!thresholds.valid) {
            throw new Error(
                `Orchestrator: memory-saturation threshold(s) outside 0 < n <= 100: ` +
                thresholds.invalid.map(key => `${key}=${memorySaturation[key]}`).join(', ') +
                '. A threshold of 0 reports every sample set as saturated; above 100 can never be ' +
                'reached, which disables the detector and is indistinguishable from a healthy plane. ' +
                'Set NEO_MEMORY_SATURATION_PERCENT / NEO_STORE_MEMORY_SATURATION_PERCENT inside the domain.'
            );
        }

        if (!reachability.reachable) {
            throw new Error(
                `Orchestrator: memory-saturation window ${reachability.windowMs}ms cannot be spanned. ` +
                `Retaining ${deploymentStateBridge.statsSampleWindow} samples at a ` +
                `${deploymentStateBridge.writeIntervalMs}ms cadence measures at most ` +
                `${reachability.maxSpannableMs}ms, so the fact would never be emitted. Lower ` +
                'NEO_MEMORY_SATURATION_WINDOW_MS or raise NEO_DEPLOYMENT_STATE_BRIDGE_STATS_SAMPLE_WINDOW.'
            );
        }

        return ClassSystemUtil.beforeSetInstance(value, ContainerHealthDiagnosisService, {
            diagnosisConfig: {
                diskPressurePercent          : diskPressure.percent,
                diskPressureWindowMs         : diskPressure.windowMs,
                minReclaimableBuildCacheBytes: diskPressure.minReclaimableBuildCacheBytes,
                // The saturation thresholds decide whether a lane at its ceiling is reported at all,
                // so they are leaves resolved here rather than constants inside the service — same
                // reason and same shape as the churn trio beside them.
                memorySaturationPercent     : memorySaturation.percent,
                // Memory's own window. The service's shared `sampleWindowMs` is deliberately NOT
                // injected from here: it clocks CPU saturation and provider-activity freshness, and
                // a memory leaf has no business moving either.
                memorySaturationWindowMs    : memorySaturation.windowMs,
                restartChurnSeverity        : restartChurn.severity,
                restartChurnThreshold       : restartChurn.threshold,
                restartChurnWindowMs        : restartChurn.windowMs,
                storeMemorySaturationPercent: memorySaturation.storePercent
            },
            // A reader rather than a snapshot keeps a reactive endpoint override visible at the
            // diagnosis use site without threading ollamaHost through diagnosisConfig.
            ollamaHostReader: () => AiConfig.ollama.host
        });
    }

    /**
     * @summary Resolves the heal-event ledger directory beneath a runtime data root.
     * @param {String} [dataDir=this.dataDir] Runtime data directory.
     * @returns {String}
     */
    getHealLedgerDir(dataDir = this.dataDir) {
        return path.join(dataDir, HEAL_LEDGER_DIR_NAME);
    }

    /**
     * @summary Reads and validates heal-ledger retention bounds fresh from the AiConfig provider.
     * @returns {{maxEvents: Number, triggerBytes: Number}}
     */
    getHealLedgerRetention() {
        return validateHealLedgerRetention(
            AiConfig.orchestrator.recoveryActuator.healLedger.maxEvents,
            AiConfig.orchestrator.recoveryActuator.healLedger.pruneTriggerBytes
        );
    }

    /**
     * @summary Appends one event to the heal ledger using freshly validated AiConfig retention bounds.
     * @param {Object} event Heal ledger event payload.
     * @param {Number} [now] Event epoch timestamp.
     * @param {String} [dir=this.getHealLedgerDir()] Optional ledger directory override.
     * @returns {Promise<Object>}
     */
    appendHealLedgerEvent(event, now, dir = this.getHealLedgerDir()) {
        return appendHealEvent(event, {dir, now, ...this.getHealLedgerRetention()});
    }

    /**
     * @summary Runs a task under the shared heavy-maintenance lease using this plane's lease path and staleness bound.
     * @param {Function} task Lease-protected callback.
     * @param {Object} options Lease acquisition options (`owner`, `reason`, optional `metadata` / `kbWriteExclusive`).
     * @returns {Promise<Object>}
     */
    withPlaneHeavyMaintenanceLease(task, options) {
        return withHeavyMaintenanceLease(task, {
            ...options,
            leasePath   : this.maintenanceBackpressureService.resolveHeavyMaintenanceLeasePath(),
            staleAfterMs: AiConfig.orchestrator.heavyMaintenanceLease.staleAfterMs
        });
    }

    /**
     * @summary Executes a recovery task under the heavy-maintenance lease, normalizing unacquired leases to a deferral result.
     * @param {Function} task Lease-protected callback.
     * @param {Object} options Lease acquisition options.
     * @returns {Promise<Object>}
     */
    async withDeferredWriterFence(task, options) {
        const outcome = await this.withPlaneHeavyMaintenanceLease(task, options);

        return ['completed', 'inherited'].includes(outcome.status)
            ? outcome.result
            : {
                status: 'deferred',
                detail: {
                    reason: 'writer-fence-not-acquired',
                    holder: outcome.lease?.owner ?? null
                }
            };
    }

    /**
     * @summary Shared KB store-observation collaborators for dead-element gathering and defrag re-reads.
     * @returns {{kbChromaManager: Object, runtimeAccessService: Object}}
     */
    getKbObservationDeps() {
        return {
            kbChromaManager     : this.kbChromaManager || KB_ChromaManager,
            runtimeAccessService: this.deploymentRuntimeAccessService
        };
    }

    /**
     * @summary Builds the reactive controller that routes container-health diagnoses to the actuator.
     *
     * The heal-ledger dir and its retention are resolved HERE, at the use site, and injected — the
     * controller holds no config reader of its own, and binding to the same `dataDir` leaf the bridge's
     * `selfHeal` reader uses is what makes a controller heal-event visible in the snapshot at all.
     *
     * @param {Neo.ai.daemons.services.ContainerHealthControllerService|Object|null} value
     * @returns {Neo.ai.daemons.services.ContainerHealthControllerService}
     */
    beforeSetContainerHealthControllerService(value) {
        return ClassSystemUtil.beforeSetInstance(value, ContainerHealthControllerService, {
            recoveryActuator     : this.recoveryActuatorService,
            // Per-effect fence. The batch-level pulse in `consumeContainerHealthDecisions` answers "may
            // this sweep act"; this answers "may THIS service be acted on now", which is a different
            // question once a snapshot carries several unhealthy services and each actuation takes time.
            isAuthorityHeld      : () => this.hasObservationWriteAuthority(),
            // Recovery effects that compete with provider work consume this at their own last-owned
            // boundary. Residual restart refuses newly-admitted provider work; residency repair
            // refuses to join a declared heavy-maintenance lane after every intervening readiness await.
            isEffectStillAdmitted: decision => {
                if (decision?.diagnosis?.details?.classificationReason === 'ollama-residual-load-restart') {
                    return this.isOllamaResidualRestartStillAdmitted();
                }
                if (decision?.actionClass === 'warm-provider') {
                    return this.isProviderWarmStillAdmitted();
                }

                return true;
            },
            healLedgerDir      : this.getHealLedgerDir(),
            healLedgerRetention: this.getHealLedgerRetention(),
            writeLog           : this.containerHealthControllerWriteLog
        });
    }

    /**
     * @summary Evaluates whether this orchestrator currently holds live observation-write authority.
     * @returns {Boolean}
     */
    hasObservationWriteAuthority() {
        return !this.authorityLeaseLost && this.pulseAuthorityLease() === 'held';
    }

    /**
     * @summary Shared options for snapshot-backed defect-note reconciler services.
     * @returns {Object}
     */
    getDefectReconcilerOptions() {
        return {
            stateDir                    : this.dataDir,
            hasObservationWriteAuthority: () => this.hasObservationWriteAuthority(),
            publishDefectNote           : note => this.publishDefectNote(note)
        };
    }

    /**
     * @summary Builds the episode-scoped disk-pressure defect-note reconciler paired with the container-health controller.
     * @param {Neo.ai.daemons.orchestrator.services.DiskPressureDefectService|Object|null} value
     * @returns {Neo.ai.daemons.orchestrator.services.DiskPressureDefectService}
     */
    beforeSetDiskPressureDefectService(value) {
        return ClassSystemUtil.beforeSetInstance(value, DiskPressureDefectService, this.getDefectReconcilerOptions());
    }

    /**
     * @param {Neo.ai.daemons.services.DeploymentStateBridgeService|Object|null} value
     * @returns {Neo.ai.daemons.services.DeploymentStateBridgeService}
     */
    beforeSetDeploymentStateBridgeService(value) {
        return ClassSystemUtil.beforeSetInstance(value, DeploymentStateBridgeService, {
            runtimeAccessService       : this.deploymentRuntimeAccessService,
            diagnosisService           : this.containerHealthDiagnosisService,
            taskStateService           : this.taskStateService,
            tenantRepoSyncService      : this.tenantRepoSyncService,
            tenantRepoSyncEnabledReader: () => this.tenantRepoSyncEnabled,
            providerActivityProbe      : options => this.readProviderActivityProjection(options),
            providerActivityWindowMs   : memoryCoreConfig.toolTelemetry.aggregateWindowMs,
            providerActivityLimit      : memoryCoreConfig.toolTelemetry.aggregateLimit,
            healLedgerDir              : this.getHealLedgerDir(),
            writeLog                   : this.deploymentStateBridgeWriteLog
        });
    }

    /**
     * @summary Reads the recorder-owned provider ledger from the canonical container-plane database.
     * Disabled, unavailable, or unhealthy recorder state is explicit and can never mean idle.
     * @param {Object} options
     * @param {Number} options.sinceTs Inclusive recent-completion cutoff.
     * @param {Number} options.limit Projection row bound.
     * @param {Number} options.observedAt Observation epoch.
     * @returns {Object}
     */
    readProviderActivityProjection({sinceTs, limit, observedAt}) {
        const unavailable = unavailableReason => ({status: 'unavailable', unavailableReason});

        if (this.providerActivityTelemetryEnabledReader() !== true) return unavailable('provider-activity-disabled');
        // Container-plane boot opens this exact shared graph database before polling. Do not depend
        // on GraphService readiness: swarm heartbeat is one initializer, but intentionally defaults
        // off on canonical Agent OS deployments.
        if (!this.db) return unavailable('graph-database-unavailable');

        let projection;

        try {
            projection = getProviderActivityMetrics(this.db, {
                limit,
                now                  : observedAt,
                sinceTs,
                producerLivenessTtlMs: PROVIDER_ACTIVITY_PRODUCER_TTL_MS,
                // Reap-on-read bounds, read at this use site because the shared ledger must not
                // import AiConfig. Same values the Memory Core recorder injects: the widest deadline
                // per role class this reader can cite. Unknown classes are never reaped — the ledger
                // over-reports demand rather than blinding it.
                activityDeadlineMs: {
                    chat     : memoryCoreConfig.sessionSummaryTimeoutMs,
                    embedding: memoryCoreConfig.ollama.embeddingTimeoutMs
                }
            });
        } catch (error) {
            // Reap-on-read makes this a WRITING read: a lock storm or corruption now throws where
            // the path previously only read. Degradation in this method is explicit by contract —
            // an escaped throw would propagate through `isOllamaResidualRestartStillAdmitted` as an
            // unstructured error instead of an unavailable state that can never mean idle.
            this.deploymentStateBridgeWriteLog?.('ERROR', `provider-activity projection read failed: ${error?.message || error}`);
            return unavailable('provider-activity-read-failed');
        }

        const observer = this.providerActivityStatusReader({dbPath: memoryCoreConfig.storagePaths.graph, sinceTs});

        return {
            ...projection,
            status: observer.status,
            ...(observer.status === 'ok' ? {} : {unavailableReason: 'recorder-status-not-ok'})
        };
    }

    /**
     * @summary Revalidates zero live provider demand at the lifecycle effect boundary.
     * @returns {Boolean}
     */
    isOllamaResidualRestartStillAdmitted() {
        const observedAt = Date.now(),
              projection = this.readProviderActivityProjection({
                  sinceTs: observedAt - memoryCoreConfig.toolTelemetry.aggregateWindowMs,
                  limit  : memoryCoreConfig.toolTelemetry.aggregateLimit,
                  observedAt
              });

        return projection.status === 'ok' && projection.totalInFlight === 0 &&
            projection.inFlightTruncated === false && Array.isArray(projection.inFlight) &&
            projection.inFlight.length === 0;
    }

    /**
     * @summary Revalidates that provider residency repair will not join an active heavy lane.
     *
     * The task-state check covers a running lane even between its provider calls; the shared lease
     * covers a cross-daemon holder and survives process boundaries. Lease inspection already fails
     * closed in {@link isHeavyMaintenanceLeaseActive}, so an unreadable authority artifact cannot be
     * interpreted as spare inference capacity.
     *
     * @param {Number} [now=Date.now()] Observation epoch.
     * @returns {Boolean}
     */
    isProviderWarmStillAdmitted(now = Date.now()) {
        let activeTask;

        try {
            activeTask = this.maintenanceBackpressureService.getActiveHeavyMaintenanceTask();
        } catch (error) {
            // An inspection FAULT is not contention: there is no competitor to register a wait
            // against, and recording one would attribute a broken read to a starving actuator.
            this.writeLog('ERROR', `[Orchestrator] Heavy-maintenance task inspection failed; deferring provider residency repair: ${error.message}`);
            return false;
        }

        const deferralReason = activeTask
            ? `heavy maintenance task ${activeTask} is active`
            : this.isHeavyMaintenanceLeaseActive(now)
                ? 'the shared heavy-maintenance lease is active or could not be inspected'
                : null;

        if (deferralReason) {
            this.writeLog('INFO', `[Orchestrator] Deferring provider residency repair; ${deferralReason}.`);
            this.recordProviderResidencyDeferral({reasonText: deferralReason, blockingTaskName: activeTask || null});
            return false;
        }

        // Admitted: it is running, so it must stop counting as a competitor. Leaving the entry
        // behind would make other acquirers yield to work that already proceeded.
        this.maintenanceBackpressureService.clearWaiter(PROVIDER_RESIDENCY_TASK_NAME);

        return true;
    }

    /**
     * @summary Records a provider-residency deferral as a MEASURED wait, not just a log line.
     *
     * This actuator used to inspect-and-skip: it logged on every deferred poll and registered
     * nothing, so it could never appear in `listActiveWaitersSync` and therefore never in the
     * starvation receipt that `foldHeavyMaintenanceStarvation` scores. On one plane it deferred
     * every ~30s for hours while the health surface reported three breaches and not this one —
     * the surface was not wrong, it was scoring a population this consumer never joined.
     *
     * Routed through `recordDeferral` rather than registering directly, because that is where the
     * durable streak anchor is computed: `registerWaiterSync` refuses an unmeasured wait, so a
     * call-time timestamp would restart the streak on every poll and a multi-hour starvation would
     * read as permanently fresh.
     *
     * Registration only — it does not acquire the lease or change what is scheduled. Making the
     * wait VISIBLE and making it ADMITTED are separable, and only the first is in scope here.
     * @param {Object} options
     * @param {String} options.reasonText Human-readable scheduling reason.
     * @param {String|null} [options.blockingTaskName] The competing task, when one is known.
     * @returns {void}
     * @protected
     */
    recordProviderResidencyDeferral({reasonText, blockingTaskName = null}) {
        try {
            this.maintenanceBackpressureService.recordDeferral({
                taskName  : PROVIDER_RESIDENCY_TASK_NAME,
                // A contention class, so `recordDeferral` promotes it to a registered waiter; the
                // policy classes (shed windows, dependency gates) deliberately do not register.
                reasonCode: 'heavy-maintenance-backpressure',
                reasonText,
                blockingTaskName
            })
        } catch (error) {
            // Observability must never take down the actuator it observes.
            this.writeLog('ERROR', `[Orchestrator] Provider-residency deferral record failed: ${error.message}`)
        }
    }

    /**
     * @param {Neo.ai.daemons.services.RecoveryActuatorService|Object|null} value
     * @returns {Neo.ai.daemons.services.RecoveryActuatorService}
     */
    beforeSetRecoveryActuatorService(value) {
        return ClassSystemUtil.beforeSetInstance(value, RecoveryActuatorService, {
            dataDir                       : this.dataDir,
            deploymentRuntimeAccessService: this.deploymentRuntimeAccessService,
            healthService                 : this.healthService,
            processSupervisorService      : this.processSupervisorService,
            writeLog                      : this.processSupervisorWriteLog,
            actuatorConfig                : AiConfig.orchestrator.recoveryActuator
        });
    }

    /**
     * @summary Composes recovery with qualified live graph fencing and the current cache/election owners.
     * @param {Neo.ai.daemons.services.DataRecoveryActuatorService|Object|null} value
     * @returns {Neo.ai.daemons.services.DataRecoveryActuatorService}
     */
    beforeSetDataRecoveryActuatorService(value) {
        const reEmbedMissing = createReEmbedMissingHeal({
            embedFn          : documents => TextEmbeddingService.embedTexts(documents, AiConfig.embeddingProvider),
            auditCoverage    : ({evidence}) => ({missingVectorIds: Array.isArray(evidence?.missingVectorIds) ? evidence.missingVectorIds : []}),
            expectedDimension: AiConfig.vectorDimension
        });

        const healLedgerDir      = this.getHealLedgerDir();
        const freezeRecordsDir   = path.join(this.dataDir, 'data-freeze-records');
        const restoreLedgerDir   = path.join(this.dataDir, 'restore-empty-target-ledger');
        const restoreStagingRoot = path.join(this.dataDir, 'restore-empty-target-staging');

        // Imported at first use: only a defrag heal needs the maintenance script.
        const loadDefragScript    = () => import('../../scripts/maintenance/defragChromaDB.mjs');
        const invalidateKbCache   = () => KB_ChromaManager.invalidateKnowledgeBaseCollectionCache();
        const runWithDefragScript = async (fn, {ready = false} = {}) => {
            if (ready) await KB_LifecycleService.ready();
            return fn(await loadDefragScript(), this.kbDefragHealStatePath);
        };

        let restoreStoragePromise = null;

        const getRestoreStorage = () => (restoreStoragePromise ??= (async () => {
            await Promise.all([StorageRouter.ready(), ChromaManager.ready(), GraphService.ready()]);

            const graphDb = GraphService.db?.storage?.db;
            if (!graphDb) {
                throw new Error('restore-empty-target requires the live Memory Core graph database');
            }

            return createRestoreTargetSetStorage({
                chromaClient          : ChromaManager.client,
                dummyEmbeddingFunction: AiConfig.dummyEmbeddingFunction,
                graphDb,
                beforeGraphMutation   : () => {},
                expectedDestinations  : {
                    memories : memoryCoreConfig.collections.memory,
                    summaries: memoryCoreConfig.collections.session,
                    graph    : memoryCoreConfig.storagePaths.graph
                },
                stagingRoot              : restoreStagingRoot,
                electionDir              : resolveVectorGenerationElectionDir({planeDataRoot: memoryCoreConfig.plane.dataRoot}),
                invalidateCollectionCache: type => ChromaManager.invalidateCollectionCache(type),
                syncGraphCache           : () => GraphService.db?.syncCache?.()
            });
        })());

        const restoreEmptyTarget = createRestoreEmptyTargetOperation({
            withWriterFence: (identity, task) => this.withDeferredWriterFence(task, {
                owner   : 'restore-empty-target',
                reason  : 'target-set-recovery',
                metadata: identity
            }),
            ...Object.fromEntries(
                RESTORE_STORAGE_METHODS.map(method => [method, async context => (await getRestoreStorage())[method](context)])
            ),
            readTransitions : ({attemptFingerprint}) => readRestoreTargetSetTransitions({dir: restoreLedgerDir, attemptFingerprint}),
            appendTransition: transition => appendRestoreTargetSetTransition(transition, {dir: restoreLedgerDir})
        });

        return ClassSystemUtil.beforeSetInstance(value, DataRecoveryActuatorService, {
            healOperations: {
                // The wal-stall heal terminal: the runtime<->op adapter (cross-store guard + re-audit-for-ids
                // + handle resolution) lives in createReEmbedMissingHealOperation so its branch logic is
                // unit-tested against mocked collaborators rather than only the live stack.
                're-embed-missing': createReEmbedMissingHealOperation({
                    reEmbedMissing,
                    ready                  : () => StorageRouter.ready(),
                    getMemoryCollection    : () => StorageRouter.getMemoryCollection(),
                    resolveMissingVectorIds: async collectionName => {
                        const coverage = await auditChromaVectorCoverage({
                                  persistDir     : AiConfig.engines.chroma.dataDir,
                                  collectionNames: [collectionName],
                                  includeFullIds : true
                              }),
                              drift = coverage.collections?.find(entry => entry.name === collectionName);

                        return Array.isArray(drift?.missingVectorIds) ? drift.missingVectorIds : [];
                    }
                }),
                // Quarantine-from-serving: the safe-default terminal for non-losslessly-recoverable corruption.
                // Reuses the store-level fence factory (memory + session from memoryCoreConfig.collections)
                // so quarantine and freeze fence the exact same served set.
                quarantine: async ({collection, evidence, now} = {}) => ({
                    status: 'quarantined',
                    detail: {
                        collection,
                        fenced: await this.getStoreFenceOperations().fence({
                            collection,
                            reason: evidence?.reasonCode ?? evidence?.mode ?? collection,
                            now
                        })
                    }
                }),
                // Freeze-from-serving: the safe terminal for a systemic / dimension-systemic fault. Fences the
                // served collections (mirrors quarantine) AND persists a freeze-record so the autonomous re-probe
                // cycle can auto-unfreeze when the fault clears — in cloud there is no operator (the top weeks-bar risk).
                freeze: createFreezeHealOperation({
                    freezeRecordsDir,
                    fence              : this.getStoreFenceOperations().fence,
                    healLedgerDir,
                    healLedgerRetention: this.getHealLedgerRetention()
                }),
                // Throttle-shed: the resource-contention / exhaustion heal — open a bounded shed-window so the
                // orchestrator defers ALL heavy-maintenance until the contended resource recovers, then auto-expires
                // (no operator). The lazy closure resolves the live `maintenanceBackpressureService` at heal-time,
                // so it is independent of reactive-config set ordering.
                'throttle-shed': createThrottleShedHealOperation({
                    setShedWindow: (durationMs, now) => this.maintenanceBackpressureService.setShedWindow(durationMs, now)
                }),
                'restore-empty-target': restoreEmptyTarget,
                defrag                : createDefragHealOperation({
                    getExpectedCollection: () => kbConfig.collectionName,
                    readDeadElements     : () => readLiveKbDeadElements(this.getKbObservationDeps()),
                    withWriterFence      : task => this.withDeferredWriterFence(
                        acquisition => task({lease: acquisition.lease}),
                        {owner: 'defrag-heal', reason: 'kb-store-bloat-defrag', kbWriteExclusive: true}
                    ),
                    probeKbWriteGate: async () => {
                        const bridgeConfig = AiConfig.orchestrator.deploymentStateBridge;
                        const url          = bridgeConfig.directProbeUrls.find(candidate => URL.parse(candidate)?.hostname === 'kb-server');

                        if (!url) return null;

                        let bearerToken = null;
                        if (bridgeConfig.bearerTokenFile) {
                            try {
                                bearerToken = (await fs.readFile(bridgeConfig.bearerTokenFile, 'utf8')).trim() || null;
                            } catch (error) {
                                this.writeLog?.('WARN', `[Orchestrator] bearer-token file '${bridgeConfig.bearerTokenFile}' unusable for kb-server drain probe: ${error.message}`);
                            }
                        }

                        const {runHealthcheck} = await import('../../scripts/diagnostics/mcpHealthcheck.mjs');
                        const probeResult      = await runHealthcheck({
                            url,
                            clientName     : 'neo-defrag-heal-drain-probe',
                            identity       : 'neo-defrag-heal-drain-probe',
                            expectedStatus : bridgeConfig.directProbeExpectedStatus,
                            timeoutMs      : bridgeConfig.directProbeTimeoutMs,
                            bearerToken,
                            reportWriteGate: true
                        });

                        return probeResult.writeGate ?? null;
                    },
                    writeBackupBundle: async () => {
                        await KB_LifecycleService.ready();
                        const {runBackup} = await import('../../scripts/maintenance/backup.mjs');
                        return runBackup();
                    },
                    checkFreeDisk: metrics => measureChromaDiskHeadroom({dataDir: AiConfig.engines.chroma.dataDir, ...metrics}),
                    promoteShadow: ({collectionName, bundleRoot, kbDir, sourceIds, bundleSha, expectedDimension, now}) =>
                        runWithDefragScript(async ({assertNoIncompleteDefragState, rewriteCollectionViaShadowPromotion}, statePath) => {
                            await assertNoIncompleteDefragState({statePath});

                            const result = await rewriteCollectionViaShadowPromotion({
                                client      : KB_ChromaManager.client,
                                collectionName,
                                sourceIds,
                                loadShadowFn: ({collection}) => streamKbBundleIntoCollection({
                                    kbDir,
                                    collection,
                                    expectedDimension: AiConfig.vectorDimension
                                }),
                                embeddingFunction: kbConfig.dummyEmbeddingFunction,
                                statePath,
                                stateBase        : {
                                    targetName       : 'knowledge-base',
                                    bundleSha,
                                    bundleRoot,
                                    expectedDimension: expectedDimension ?? AiConfig.vectorDimension,
                                    startedAt        : new Date(now).toISOString()
                                },
                                timestamp        : now
                            });

                            invalidateKbCache();
                            return result;
                        }, {ready: true}),
                    readAttemptState    : () => this.readKbDefragHealState(),
                    writeAttemptState   : state => runWithDefragScript((mod, statePath) => mod.writeDefragState({statePath, state})),
                    clearAttemptState   : () => runWithDefragScript((mod, statePath) => mod.clearDefragState({statePath})),
                    discardAbortedShadow: () => runWithDefragScript((mod, statePath) => mod.discardAbortedShadow({client: KB_ChromaManager.client, statePath}), {ready: true}),
                    restartService      : serviceKey => this.deploymentRuntimeAccessService.applyLifecycle({serviceKey, operation: 'restart'}),
                    waitForChromaReady  : async () => {
                        invalidateKbCache();
                        await waitForChromaHeartbeat({heartbeatFn: () => KB_ChromaManager.client.heartbeat()});
                    },
                    revalidateCanonical: ({collectionName, expectedIds, sampleRow}) => runWithDefragScript(async ({listCollectionIds}) => {
                        invalidateKbCache();
                        let collection = null;

                        try {
                            collection = await KB_ChromaManager.client.getCollection({
                                name             : collectionName,
                                embeddingFunction: kbConfig.dummyEmbeddingFunction
                            });
                        } catch (error) {
                            if (!KB_ChromaManager.isCollectionNotFoundError(error)) throw error;
                        }

                        return validateCanonicalCollectionAgainstBundle({collection, expectedIds, sampleRow, listIdsFn: listCollectionIds});
                    }),
                    restoreFromBundle: async ({kbDir, extraIds}) => {
                        invalidateKbCache();
                        const collection = await KB_ChromaManager.getKnowledgeBaseCollection();

                        if (Array.isArray(extraIds) && extraIds.length > 0) {
                            await collection.delete({ids: extraIds});
                        }

                        await KB_DatabaseService.manageDatabaseBackup({action: 'import', file: kbDir, mode: 'merge'});
                        invalidateKbCache();
                    }
                })
            },
            // The ledger is observability, never a gate: readHealLedger now THROWS on an unreadable FILE, so an
            // unreadable ledger must not block a heal — degrade the anti-thrash projection to "no recent runs".
            recentRunsReader: async targetKey => {
                let events = [];
                try {
                    events = await readHealLedger({dir: healLedgerDir});
                } catch (error) {
                    this.writeLog?.('WARN', `[Orchestrator] heal-ledger read failed for recentRuns; proceeding with none: ${error.message}`);
                }
                return healEventsToRecentRuns(queryHealLedger(events, {collections: [targetKey]}));
            },
            recordRun: ({action, collection, recoveryUnitKey, at}) =>
                this.appendHealLedgerEvent({type: action, collection: collection ?? recoveryUnitKey, status: 'attempt'}, at, healLedgerDir),
            recordHealOutcome: ({action, collection, recoveryUnitKey, status, detail, healedAt}) =>
                this.appendHealLedgerEvent({type: action, collection: collection ?? recoveryUnitKey, status, detail}, healedAt, healLedgerDir)
        });
    }

    /**
     * @summary Health probe for the freeze re-probe cycle: has the systemic fault that tripped the freeze
     * cleared? A canary embed (the same `TextEmbeddingService` the heal path uses) checks BOTH signals at once —
     * a successful embed proves the embedder is healthy, and a correct-dimension vector proves dimension
     * consistency. Any error → an inconclusive reading, so `decideFreezeReprobe` fails closed to stay-frozen. The
     * embedder fault is systemic, so the canary is collection-agnostic (the parameter satisfies the cycle contract).
     * @param {String} [collectionName] The frozen collection (unused — the embedder health is systemic).
     * @param {Object} [options={}] Test-isolation seams; production callers omit this object.
     * @param {Function} [options.embedTexts] Embedding transport seam.
     * @param {Number} [options.timeoutMs] Deadline override for deterministic tests.
     * @probeDisposition intervention (abort-in-flight, occupy-slot, advance-state)
     * @returns {Promise<{embedderHealthy: Boolean, dimensionConsistent: Boolean}>}
     */
    async probeFrozenCollectionHealth(collectionName, options = {}) {
        const
            embedTexts     = options.embedTexts || ((texts, provider, embedOptions) => TextEmbeddingService.embedTexts(texts, provider, embedOptions)),
            operationLabel = 'Orchestrator freeze re-probe',
            timeoutMs      = options.timeoutMs ?? AiConfig.orchestrator.recoveryActuator.freezeReprobeTimeoutMs;

        let timeoutId;

        try {
            const controller    = new AbortController(),
                  timeoutError  = createEmbeddingProbeTimeoutError(operationLabel, timeoutMs),
                  deadline      = new Promise((_, reject) => {
                      timeoutId = setTimeout(() => {
                          reject(timeoutError);
                          controller.abort(timeoutError);
                      }, timeoutMs);
                  });

            const [vector] = await Promise.race([
                      embedTexts(
                          ['__freeze-reprobe-health-canary__'],
                          AiConfig.embeddingProvider,
                          {signal: controller.signal, operationLabel}
                      ),
                      deadline
                  ]),
                  ok       = Array.isArray(vector) && vector.length === AiConfig.vectorDimension;

            return {embedderHealthy: ok, dimensionConsistent: ok};
        } catch (error) {
            return {embedderHealthy: false, dimensionConsistent: false}; // inconclusive → stay frozen (fail closed)
        } finally {
            clearTimeout(timeoutId);
        }
    }

    /**
     * @summary The symmetric store-level fence/unfence pair used by BOTH the `freeze` heal-op and the re-probe
     * auto-unfreeze — built from one factory (`createStoreFenceOperations`) so they cannot diverge: a store-level
     * freeze fences the served collections (memory + session) and the auto-unfreeze lifts exactly that same set.
     * @returns {{fence: Function, unfence: Function, expandTargets: Function}}
     */
    getStoreFenceOperations() {
        return createStoreFenceOperations({
            quarantine  : quarantineCollection,
            unquarantine: unquarantineCollection,
            expand      : storeFenceTargets,
            // Served collection NAMES come from the Memory Core config SSOT (memoryCoreConfig.collections — the same
            // source the quarantine op + the store consumers read), NOT top-level AiConfig (no `collections` key).
            servedCollections: [memoryCoreConfig.collections.memory, memoryCoreConfig.collections.session],
            quarantineOptions: {dir: AiConfig.engines.chroma.dataDir}
        });
    }

    /**
     * @summary Routes one snapshot's container-health diagnoses to the recovery actuator.
     *
     * Consumed from the bridge's RESULT rather than from inside its collection loop, and the ordering
     * is the safety property. `writeSnapshotIfDue` evaluates its `shouldWrite` fence AFTER the async
     * collect, so an authority-lease loss that lands mid-collection voids the write — actuating inside
     * the loop would have already restarted a sibling by then. Only a `written` result carries a
     * snapshot this instance was still entitled to publish, so only that result is routed; `disabled`,
     * `skipped`, `in-flight` and `fenced` all correctly do nothing.
     *
     * The lease is re-read at this effect boundary too, because the write and the heal are separate
     * effects and the second one can be reached after the first has completed.
     *
     * **Gated on deployment runtime access being granted, and that gate is load-bearing.** This is the
     * container-LIFECYCLE controller: without a runtime handle its primary action is impossible —
     * `applyLifecycle` refuses with `runtime-access-disabled` — and every container fact degrades to
     * `runtime-read-failed`, so the plane this controller was designed for does not exist. Consuming
     * anyway would spend real recovery attempts, and write real ledger entries, on a deployment that
     * is structurally unable to be healed by it. Access is off by default, which is also why merely
     * running the orchestrator on a developer machine does not start actuating.
     *
     * Read from the injected service's own config rather than re-derived from `AiConfig`, so the gate
     * and the refusal it anticipates are reading one value.
     *
     * Never throws into the poll — a controller failure degrades healing, and must not take the
     * snapshot's own error path with it.
     *
     * @param {Object|null} result The `writeSnapshotIfDue` result.
     * @returns {Promise<Object[]>} Per-service control outcomes, or `[]` when nothing was routed.
     */
    async consumeContainerHealthDecisions(result) {
        if (result?.status !== 'written' || this.authorityLeaseLost) {
            return [];
        }

        let outcomes = null;

        if (this.containerHealthControllerService && this.deploymentRuntimeAccessService?.runtimeAccessConfig?.enabled === true) {
            // LIVE re-pulse, not another read of the latch, and the distinction is the whole point.
            // `authorityLeaseLost` is set by `pulseAuthorityLease` once at poll start, so it reports what
            // was true when the sweep began. A predecessor paused past the lease TTL — a long GC pause, a
            // suspended VM — resumes with that latch still `false` after a successor has already reclaimed
            // the lease, and would then restart a container on a plane it no longer owns. Every other
            // deferred-write fence in this class re-reads the latch, which is adequate when the effect is a
            // stale fact file and is NOT adequate for a privileged lifecycle write: two orchestrators
            // restarting the same containers is the failure this lease exists to prevent.
            //
            // `pulse()` touches the lease itself, so `held` is an answer about the present rather than
            // about the start of the sweep. Anything else — `lost` or `contended` — declines to act;
            // unverified is not held, and the next cadence re-observes an unhealthy service anyway.
            if (this.pulseAuthorityLease() !== 'held') {
                return [];
            }

            try {
                outcomes = await this.containerHealthControllerService.consumeSnapshot({snapshot: result.snapshot});
            } catch (error) {
                this.writeLog('ERROR', `[Orchestrator] Container-health control cycle failed: ${error.message}`);
            }
        }

        await reconcileSnapshotDefects({orchestrator: this, snapshot: result.snapshot, outcomes});

        return outcomes ?? [];
    }

    /**
     * @summary Produces the full-band embedding authorization proof the tenant-repo sweep requested,
     * off the sweep's awaited path. The sweep only consumes the proof.
     *
     * Runs under the heavy-maintenance lease, so the full-band embed never overlaps the sweep or other
     * embedding-heavy work, the contention the lane dies of; a held lease defers to the next poll. The
     * provider deadline is that lease's fairness budget, not one derived from the input size. One flight
     * at a time, and a cheap no-op unless a proof is needed.
     * @returns {Promise<Object|null>} The lease outcome, or `null` when nothing was due.
     */
    async runEmbeddingAuthorizationProofIfNeeded() {
        const service = this.tenantRepoSyncService;

        if (this.embeddingAuthorizationFlight || !service.needsEmbeddingAuthorizationProof()) {
            return null
        }

        this.embeddingAuthorizationFlight = this.withPlaneHeavyMaintenanceLease(
            () => service.proveEmbeddingRecoveryAuthorization({
                timeoutMs: AiConfig.orchestrator.heavyMaintenanceLease.fairnessYieldAfterMs
            }),
            {owner: 'tenant-repo-sync:embedding-authorization', reason: 'embedding-recovery-authorization'}
        );

        try {
            return await this.embeddingAuthorizationFlight
        } finally {
            this.embeddingAuthorizationFlight = null
        }
    }

    /**
     * @summary Runs one autonomous freeze re-probe tick (the recovery counterpart to the `freeze` actuator op):
     * for every frozen collection it re-probes health and auto-unfreezes + re-heals a cleared fault, stays frozen
     * while it persists, or contains it past the thrash cap — all under `decideFreezeReprobe`'s back-off, never an
     * operator. In cloud a transient embedder fault must not permanently kill a collection (the top weeks-bar risk).
     * No-op (a cheap read only) when nothing is frozen; never throws into the poll (the caller swallows).
     * @param {Number} [now] Injected clock (epoch ms).
     * @returns {Promise<Object[]>} Per-collection re-probe outcomes, or `[]` when nothing is frozen.
     */
    async runFreezeReprobeCycleIfActive(now = Date.now()) {
        return runFreezeReprobe({
            freezeRecordsDir   : path.join(this.dataDir, 'data-freeze-records'),
            healLedgerDir      : this.getHealLedgerDir(),
            healLedgerRetention: this.getHealLedgerRetention(),
            now,
            probe              : collectionName => this.probeFrozenCollectionHealth(collectionName),
            // Effect-boundary lease fence: an unfence mutates the served plane, so a loss detected
            // while the re-probe was in flight must ABORT the success pipeline — a silent skip would
            // still ledger the unfreeze, tombstone the record, and report `unfrozen` over a store
            // that was never unfenced. The throw routes to the cycle's `failed` outcome.
            unfence            : async (...args) => {
                if (this.authorityLeaseLost) {
                    throw new FileLeaseLostError({
                        lockPath: authorityLeaseFilename(this.authorityProfile),
                        pid     : process.pid,
                        reason  : 'unfence fenced — the authority lease was lost mid-reprobe'
                    });
                }

                return this.getStoreFenceOperations().unfence(...args);
            }
        });
    }

    /**
     * @param {Neo.ai.daemons.services.DataIntegrityDiagnosisService|Object|null} value
     * @returns {Neo.ai.daemons.services.DataIntegrityDiagnosisService}
     */
    beforeSetDataIntegrityDiagnosisService(value) {
        return ClassSystemUtil.beforeSetInstance(value, DataIntegrityDiagnosisService, {
            serviceId       : this.dataIntegrityServiceId,
            recoveryActuator: this.dataRecoveryActuatorService,
            evidenceGatherer: this.dataIntegrityEvidenceGatherer,
            // Reversibility: a clean re-audit (terminalAction `none`) lifts the serving fence. The store-level
            // fence is per-served-collection, so each lifts as it re-audits clean.
            liftQuarantine  : async collection => unquarantineCollection(collection, {dir: AiConfig.engines.chroma.dataDir}),
            // Systemic circuit-breaker: fold the heal-ledger → decide whether a cross-collection embedder outage
            // should suppress this cycle's heals (bounds read FRESH from the AiConfig recovery-actuator leaf).
            systemicCircuitGate: async ({now}) => {
                const bounds                            = AiConfig.orchestrator.recoveryActuator.systemicCircuit,
                      {recentFailures, circuitOpenedAt} = foldSystemicCircuitState(
                          await readHealLedger({dir: this.getHealLedgerDir()}),
                          {now, windowMs: bounds.windowMs}
                      );
                return decideSystemicCircuit({recentFailures, circuitOpenedAt, now, bounds});
            },
            recordCircuitEvent: ({type, at, detail}) =>
                this.appendHealLedgerEvent({type, collection: '*', status: type === 'circuit-open' ? 'open' : 'close', detail}, at),
            // Chronic unsafe-input mis-wire detector (observability): fold the heal-ledger for sustained
            // unsafe-input per (action, collection); bounds read FRESH from the AiConfig recovery-actuator leaf.
            chronicUnsafeInputDetector: async ({now}) => {
                const bounds = AiConfig.orchestrator.recoveryActuator.chronicUnsafeInput;
                return detectChronicUnsafeInput(
                    await readHealLedger({dir: this.getHealLedgerDir()}),
                    {threshold: bounds.threshold, windowMs: bounds.windowMs, now}
                );
            }
        });
    }

    /**
     * @summary Propagates an updated dependency value onto a child service when instantiated.
     * @param {Object|null} target Child service instance.
     * @param {String} prop Target property name.
     * @param {*} value Value to assign.
     * @returns {void}
     */
    propagateToService(target, prop, value) {
        if (target) target[prop] = value;
    }

    afterSetDataDir(value, oldValue) {
        if (oldValue === undefined) return;
        super.afterSetDataDir(value, oldValue);
        const healLedgerDir = this.getHealLedgerDir(value);
        this.propagateToService(this.recoveryActuatorService, 'dataDir', value);
        this.propagateToService(this.deploymentStateBridgeService, 'healLedgerDir', healLedgerDir);
        this.propagateToService(this.containerHealthControllerService, 'healLedgerDir', healLedgerDir);
        this.propagateToService(this.diskPressureDefectService, 'stateDir', value);
    }
    afterSetRecoveryActuatorService(value, oldValue) {
        super.afterSetRecoveryActuatorService(value, oldValue);
        this.propagateToService(this.containerHealthControllerService, 'recoveryActuator', value);
    }
    afterSetTaskStateService(value, oldValue) {
        if (oldValue === undefined) return;
        super.afterSetTaskStateService(value, oldValue);
        this.propagateToService(this.deploymentStateBridgeService, 'taskStateService', value);
    }
    afterSetDeploymentRuntimeAccessService(value, oldValue) {
        this.propagateToService(this.recoveryActuatorService, 'deploymentRuntimeAccessService', value);
        this.propagateToService(this.deploymentStateBridgeService, 'runtimeAccessService', value);
    }
    afterSetContainerHealthDiagnosisService(value, oldValue) {
        this.propagateToService(this.deploymentStateBridgeService, 'diagnosisService', value);
    }

    get swarmHeartbeatExplicitTargets() {
        const raw = AiConfig.orchestrator.swarmHeartbeat.targets;
        if (!raw) return null;
        const list = String(raw).split(',').map(s => s.trim()).filter(Boolean);
        return list.length > 0 ? list : null;
    }

    get kbSyncEnabled()                  { return resolveCloudOnlyEnabled('kbSyncEnabled');                   }
    get corpusProjectionEnabled()        { return AiConfig.orchestrator.corpusProjection.enabled;             }
    get tenantRepoSyncEnabled()          { return resolveCloudOnlyEnabled('tenantRepoSyncEnabled');           }
    get composeServiceRecoveryEnabled()  { return resolveCloudOnlyEnabled('composeServiceRecoveryEnabled');   }
    get embedDrainLivenessWatchdogWalDir()      { return memoryCoreConfig.memoryWal.dir; }
    get embedDrainLivenessWatchdogThresholdMs() { return memoryCoreConfig.memoryWal.embedDrainStallThresholdMs; }
    get remConsolidationWatchdogRunStateDir()   { return memoryCoreConfig.remRunStateDir; }
    get remConsolidationWatchdogThresholdMs()   { return memoryCoreConfig.remConsolidationStallThresholdMs; }
    get datedItemsSourcePath()                  { return memoryCoreConfig.datedItemsSourcePath; }
    /** @summary The Memory Core compose-service id targeted by data-integrity diagnoses. */
    get dataIntegrityServiceId() { return 'mc-server'; }
    /**
     * @summary Builds the read-only Chroma vector-coverage gatherer for the data-integrity sweep, bound
     * to the unified Chroma persist dir (AiConfig SSOT leaf, read here at the use-site per the config-SSOT
     * discipline) over the Memory Core collections.
     * @returns {Function} `() => Promise<{collections:Object[]}>`
     */
    get dataIntegrityCoverageGatherer() {
        const dataDir = AiConfig.engines.chroma.dataDir;
        return () => auditChromaVectorCoverage({
            snapshotPath   : path.join(dataDir, 'chroma.sqlite3'),
            persistDir     : dataDir,
            collectionNames: ['neo-agent-memory', 'neo-agent-sessions']
        });
    }
    /** @summary Durable state file tracking in-flight autonomous KB `defrag` heal attempts. */
    get kbDefragHealStatePath() {
        return path.join(this.dataDir, 'defrag-state', 'knowledge-base-heal.json');
    }
    /** @summary Reads persisted autonomous KB `defrag` heal attempt state when present on disk. */
    async readKbDefragHealState() {
        const statePath = this.kbDefragHealStatePath;
        if (!await fs.pathExists(statePath)) {
            return null;
        }
        return fs.readJson(statePath);
    }
    /**
     * @summary Builds the read-only KB dead-element gatherer bound to the read-only store-observation scope.
     * @see learn/agentos/decisions/0026-recovery-actuator.md
     * @returns {Function} `async (observedAt) => Promise<Object>`
     */
    get dataIntegrityKbDeadElementGatherer() {
        return createLiveKbDeadElementGatherer({
            serviceId               : this.dataIntegrityServiceId,
            ...this.getKbObservationDeps(),
            readPendingDefragAttempt: () => this.readKbDefragHealState()
        });
    }
    /**
     * @summary Builds the data-integrity EVIDENCE gatherer: isolates coverage from dimension and KB dead-element
     * gatherers so a failed coverage probe (`sqlite3` unavailable) yields `probe-unavailable` for coverage alone
     * (running zero coverage heals) while KB dead-element diagnoses still reach the classifier.
     * @returns {Function} `async () => Promise<{rows: Object[], probes: Object}>`
     */
    get dataIntegrityEvidenceGatherer() {
        const serviceId         = this.dataIntegrityServiceId,
              dimensionGatherer = createLiveDimensionConsistencyGatherer({
                  storageRouter    : StorageRouter,
                  expectedDimension: AiConfig.vectorDimension,
                  serviceId
              });
        return async () => {
            const observedAt        = Date.now();
            let   coverageDiagnosis = null,
                  coverageProbe     = {status: 'ok'};

            try {
                const coverageResult = await this.dataIntegrityCoverageGatherer();
                coverageDiagnosis    = buildDataIntegrityCoverageDiagnosis({coverageResult, observedAt, serviceId});
            } catch (error) {
                coverageProbe = {status: 'probe-unavailable', probeError: error?.message ?? String(error)};
            }

            const [dimensionDiagnosis, kbOutcome] = await Promise.all([
                dimensionGatherer(observedAt),
                this.dataIntegrityKbDeadElementGatherer(observedAt)
            ]);

            const {diagnosis: kbDiagnosis = null, ...kbProbeSummary} = kbOutcome || {},
                  kbProbe = kbOutcome
                      ? kbProbeSummary
                      : {status: 'probe-unavailable', probeError: 'kb dead-element gatherer returned no outcome'};

            if (coverageProbe.status === 'probe-unavailable' && kbProbe.status === 'probe-unavailable' && !dimensionDiagnosis) {
                throw new Error(`${coverageProbe.probeError}; kbDeadElements: ${kbProbe.probeError}`);
            }

            return {
                rows  : assembleDataIntegrityEvidence({
                    diagnoses: [coverageDiagnosis, dimensionDiagnosis, kbDiagnosis].filter(Boolean),
                    serviceId
                }),
                probes: {coverage: coverageProbe, kbDeadElements: kbProbe}
            };
        };
    }
    get graphLogCompactionEnabled()      { return AiConfig.orchestrator.graphLogCompaction.enabled;      }
    // local-only lane: the aggregation reads checkout-bound sources (resources/content, git log origin/dev,
    // learn/agentos/decisions), so it is disabled in a cloud profile. Runs only when the deployment allows it
    // AND the opt-in is set — both resolved leaves read at the use site.
    get temporalSummaryEnabled()         { return resolveCloudOnlyEnabled('temporalSummaryEnabled') && AiConfig.temporalSummary.aggregationEnabled; }

    /**
     * @summary Opens the graph database only for roles that own graph-backed plane work.
     *
     * `data-integrity-sweep` is a canonical container-plane lane. Using its authority
     * classification keeps the storage gate coupled to the exhaustive task map instead
     * of duplicating role-name conditionals. Host-edge therefore never opens the retired
     * checkout graph or a Docker SQLite file.
     *
     * @returns {Promise<Object|null>} Database handle for plane roles; otherwise `null`.
     */
    async initializeGraphDatabaseIfOwned() {
        if (!this.isTaskAuthorityOwned('data-integrity-sweep')) {
            return null;
        }

        return this.initializeDatabaseFn(this.dbPath);
    }

    /**
     * @summary Wires container-plane services ahead of child PID recovery during `start()`.
     * @returns {void}
     * @protected
     */
    initPlaneServices() {
        this._chromaDefragPending  = false;
        this._chromaDefragInFlight = false;

        // The session-rotation lane signs and sends from this process, so the sender takes the same
        // attempt bound the Memory Core entrypoint gives it (by reference: see Memory Core's `boot`).
        WebhookDeliveryService.configure(AiConfig.orchestrator.wakeDispatch);

        this.initBootIdentitySource();

        for (const slot of PLANE_SERVICE_SLOTS) {
            this[slot] = {};
        }
    }

    /**
     * @summary Opens container-plane storage and runs boot-time warmups before the first poll.
     * @returns {Promise<void>}
     * @protected
     */
    async initPlaneRuntime() {
        this.db = await this.initializeGraphDatabaseIfOwned();

        if (this.isTaskAuthorityOwned('swarm-heartbeat') && this.swarmHeartbeatEnabled) {
            try {
                this.swarmHeartbeatService.identity        = this.swarmHeartbeatIdentity;
                this.swarmHeartbeatService.pollIntervalMs  = AiConfig.orchestrator.intervals.swarmHeartbeatMs;
                this.swarmHeartbeatService.targetSource    = AiConfig.orchestrator.swarmHeartbeat.targetSource;
                this.swarmHeartbeatService.explicitTargets = this.swarmHeartbeatExplicitTargets;
                this.swarmHeartbeatService.wakeDaemonDir   = memoryCoreConfig.wakeDaemon.dataDir;
                await this.swarmHeartbeatService.ready();
            } catch (e) {
                this.writeLog('ERROR', `[Orchestrator] Swarm heartbeat init failed; lane disabled this run: ${e.message}`);
                this.swarmHeartbeatService.initFailed = true;
            }
        }

        await this.prewarmConfiguredTenantRepoCoverage();
        await this.observeProviderLaneShapeBeforeFirstPoll();
    }

    /**
     * @summary Takes the one-shot provider-lane shape reading before the first scheduling dispatch.
     *
     * Sibling of {@link prewarmConfiguredTenantRepoCoverage} in placement and in reason: both resolve
     * a bounded fact the first cycle would otherwise run without. Here the stake is sharper, because
     * the reading is MEMOIZED — `runSchedulingPipeline` admits tenant-repo-sync and other heavy work,
     * and a `/slots` read issued after that admission is taken under exactly the grind that starves
     * the endpoint. Cached, it would freeze a load-contaminated `unobservable` for the process
     * lifetime and report it as an ordinary unreachable lane. Boot is only "before the grind" if
     * something puts it there; this is that something.
     *
     * Fail-soft by construction: an unreadable lane is already an explicit unobservable verdict, and
     * the catch covers an injected probe that throws. Observation never gates the boot it precedes.
     *
     * **Deadline-bounded, for the reason the sibling prewarm is** — a never-settling probe must not
     * stop the daemon polling at all. The shipped reader is already bounded by its own
     * `AbortSignal.timeout`, so this is a backstop against an injected or misbehaving probe rather
     * than the primary bound. The trade it makes is deliberate and worth stating: on deadline the
     * boot proceeds while the read is still in flight, so a very slow lane can still memoize a
     * post-admission reading. That is strictly better than today — the request is *issued* before
     * any dispatch, so the engine handles it ahead of the load — and strictly better than a boot
     * that never completes.
     *
     * @param {Number} [deadlineMs] Bound on the boot-path wait. Defaults to the provider-readiness timeout.
     * @returns {Promise<void>}
     */
    async observeProviderLaneShapeBeforeFirstPoll(deadlineMs = AiConfig.orchestrator.providerReadiness.timeoutMs) {
        if (!this.isTaskAuthorityOwned('deployment-state-bridge') || this.authorityLeaseLost) {
            return;
        }

        try {
            // A rejection here is caught below; the receipt itself is memoized inside the bridge,
            // so a read that lands after the deadline is still published on the next snapshot.
            await raceWithDeadline(this.deploymentStateBridgeService?.collectProviderLaneShape(), deadlineMs);
        } catch (error) {
            this.writeLog('ERROR', `[Orchestrator] Provider-lane shape observation failed: ${error.message}`);
        }
    }

    /**
     * @summary Resolves configured tenant-repo coverage before the first scheduling sweep, gated to
     * the owning profile and bounded by a deadline.
     *
     * The bootstrap-critical rank is evaluated synchronously inside the picker, so a fire-and-forget
     * refresh would leave the very first scheduling decision running on unresolved coverage — on a
     * first deployment that ranks the bootstrap lane ordinary and hands the heavy lease to a
     * more-stale REM cycle for its full duration.
     *
     * Two boundaries make that prewarm safe to put on the boot path:
     *
     * **Authority.** `tenant-repo-sync` is container-plane-owned. The canonical resolver reaches
     * `listConfiguredTenantRepos()`, which awaits `graphService.ready()`, so running it
     * unconditionally would pull a host-edge or graphless profile into container-plane
     * configuration authority it does not hold. The prewarm therefore runs only for the profile
     * that owns the lane and only while it is enabled — the same shape as the swarm-heartbeat init
     * above. No optional chaining inside that branch: on the owned seam the method must exist, and
     * a silently-absent invariant is worse than a crash.
     *
     * **Deadline.** `ensureConfiguredTenantRepoLabels()` contains rejection but is not a timeout: a
     * resolver that never settles would leave `start()` pending forever and the daemon would never
     * poll. Boot proceeds on the deadline and the already-implemented unresolved fail-safe posture
     * covers the gap — an unresolved snapshot with no manifest ranks bootstrap rather than ordinary,
     * so a slow resolver costs precision, never the decision.
     *
     * @param {Number} [timeoutMs=CONFIGURED_TENANT_REPO_PREWARM_TIMEOUT_MS] Deadline seam for tests.
     * @returns {Promise<void>} Always resolves; never rejects and never hangs.
     */
    async prewarmConfiguredTenantRepoCoverage(timeoutMs = CONFIGURED_TENANT_REPO_PREWARM_TIMEOUT_MS) {
        if (!this.isTaskAuthorityOwned('tenant-repo-sync') || !this.tenantRepoSyncEnabled) {
            return;
        }

        const settled = await raceWithDeadline(this.maintenanceBackpressureService.ensureConfiguredTenantRepoLabels(), timeoutMs);

        if (!settled) {
            this.writeLog('WARN', `[Orchestrator] Configured tenant-repo coverage did not resolve within ${timeoutMs}ms; starting the scheduler on the unresolved fail-safe posture.`);
        }
    }

    /**
     * @summary Composes this process's boot-identity source (once, at start): a `BootIdentityHealthService`
     * over the live REM-run-state fact-gatherer, with the genuine process-boot time and the REM-consolidation
     * stall threshold as the freshness cadence (the same threshold the consolidation-liveness watchdog uses,
     * so the classifier yields a real designed-deferral / restart-explains verdict rather than a perpetual
     * `unknown`). Extracted from `start()` so the caller composition is exercisable through a real Orchestrator
     * method — `start()` itself is a side-effecting daemon boot the unit suite does not run. Fail-soft: a null
     * source simply makes each poll write nothing (the fleet reader keeps its honest advisory-`unknown`).
     * @returns {void}
     */
    initBootIdentitySource() {
        this.bootIdentitySource = buildBootIdentitySource({
            remRunStateDir : this.remConsolidationWatchdogRunStateDir,
            freshnessConfig: {designedCadenceMs: this.remConsolidationWatchdogThresholdMs, marginMs: 0},
            bootAt         : Date.now() - Math.round(process.uptime() * 1000)
        });
    }

    /**
     * @summary Effect-boundary lease fence for deferred plane writes: the latch is re-checked at
     * WRITE time, not at invocation — a loss detected while an effect was still being produced
     * must void the write, or a displaced orchestrator keeps mutating the plane another holder
     * now owns.
     * @param {Object} fact The produced boot-identity fact.
     * @param {Object} opts Writer options (dir).
     * @returns {Promise<Object|null>}
     */
    async writeBootIdentityFactIfHeld(fact, opts) {
        if (this.authorityLeaseLost) {
            return null;
        }

        return writeBootIdentityFact(fact, opts);
    }

    /** @summary Returns true when the Chroma supervised process exceeds max runtime. */
    isChromaRecycleDue(state, now) {
        const maxRuntimeMs = AiConfig.orchestrator.chroma.maxRuntimeMs;
        const lastRunAt    = state?.lastRunAt || 0;
        return Boolean(state?.running) && maxRuntimeMs > 0 && lastRunAt > 0 && (now - lastRunAt) > maxRuntimeMs;
    }

    /** @summary Resolves true when Chroma's TCP port accepts a connection. */
    probeChromaReady({timeoutMs = 2000} = {}) {
        return new Promise(resolve => {
            const socket = net.connect({host: 'localhost', port: AiConfig.engines.chroma.port});
            const finish = result => { socket.destroy(); resolve(result); };
            socket.setTimeout(timeoutMs);
            socket.once('connect', () => finish(true));
            socket.once('timeout', () => finish(false));
            socket.once('error',   () => finish(false));
        });
    }

    /**
     * @summary Intercepts continuous Chroma lifecycle when max-runtime recycling is due.
     * @param {String} taskName
     * @param {Object} state
     * @param {Number} now
     * @param {Number} restartCooldownMs
     * @returns {Boolean} `true` when Chroma recycle handled supervision for this tick.
     * @protected
     */
    handleContinuousTaskLifecycle(taskName, state, now, restartCooldownMs) {
        if (taskName !== 'chroma' || !this.isChromaRecycleDue(state, now)) {
            return false;
        }

        if (this.isHeavyMaintenanceLeaseActive(now)) {
            this.processSupervisorService.superviseTask(taskName, now, restartCooldownMs);
            return true;
        }

        this.processSupervisorService.killTask('chroma', `max-runtime:${now - (state.lastRunAt || 0)}ms>${AiConfig.orchestrator.chroma.maxRuntimeMs}ms`);
        this._chromaDefragPending = true;
        return true;
    }

    /**
     * @summary Triggers post-recycle Chroma defrag once the supervised Chroma instance accepts TCP connections.
     * @param {String} taskName
     * @param {Object} state
     * @param {Number} now
     * @param {Function} executeTask
     * @returns {void}
     * @protected
     */
    afterSuperviseContinuousTask(taskName, state, now, executeTask) {
        if (
            taskName !== 'chroma' || !state?.running || !this._chromaDefragPending ||
            this._chromaDefragInFlight || this.isHeavyMaintenanceLeaseActive(now)
        ) {
            return;
        }

        this._chromaDefragInFlight = true;
        this.probeChromaReady()
            .then(ready => {
                // Deferred continuations re-fence on arrival: a lease lost after this
                // poll scheduled us must not produce a mutating effect. Latched flag —
                // prototypes without a lease wired are unaffected.
                if (this.authorityLeaseLost) return;

                if (ready && this._chromaDefragPending) {
                    this._chromaDefragPending = false;
                    executeTask('chromaDefrag', 'chroma-recycle-defrag');
                }
            })
            .catch(() => {})
            .finally(() => { this._chromaDefragInFlight = false; });
    }

    /**
     * @summary Attaches standard ERROR logging to a fire-and-forget container-plane poll effect.
     * @param {String} label Human-readable effect failure prefix.
     * @param {Promise<*>|undefined} promise In-flight effect promise.
     * @returns {void}
     */
    runPollEffect(label, promise) {
        promise?.catch(error => this.writeLog('ERROR', `[Orchestrator] ${label}: ${error.message}`));
    }

    /**
     * @summary Executes container-plane internal poll effects (boot identity, deployment state bridge,
     * freeze re-probe, and tenant-repo embedding proof).
     * @param {Number} now Current epoch milliseconds.
     * @returns {void}
     * @protected
     */
    pollPlaneCapabilities(now) {
        if (this.isTaskAuthorityOwned('boot-identity-fact') && !this.authorityLeaseLost) {
            this.runPollEffect('Boot-identity fact write rejected', this.recordBootIdentityFactFn({
                source   : this.bootIdentitySource,
                dir      : this.dataDir,
                writeImpl: (fact, opts) => this.writeBootIdentityFactIfHeld(fact, opts),
                onError  : error => this.writeLog('ERROR', `[Orchestrator] Boot-identity fact write failed: ${error.message}`)
            }));
        }

        if (this.isTaskAuthorityOwned('deployment-state-bridge') && !this.authorityLeaseLost) {
            this.runPollEffect(
                'Deployment state bridge failed',
                this.deploymentStateBridgeService?.writeSnapshotIfDue({shouldWrite: () => !this.authorityLeaseLost})
                    .then(result => this.consumeContainerHealthDecisions(result))
            );
        }

        if (this.isTaskAuthorityOwned('freeze-reprobe')) {
            this.runPollEffect('Freeze re-probe cycle failed', this.runFreezeReprobeCycleIfActive(now));
        }

        if (this.isTaskAuthorityOwned('tenant-repo-sync') && this.tenantRepoSyncEnabled && !this.authorityLeaseLost) {
            this.runPollEffect('Embedding authorization proof failed', this.runEmbeddingAuthorizationProofIfNeeded());
        }
    }
}

export default Neo.setupClass(Orchestrator);
