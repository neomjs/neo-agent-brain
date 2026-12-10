// Class bootstrap belongs to the daemon entrypoint; this consumed class relies on global Neo.
import fs                                                                        from 'fs-extra';
import {spawn}                                                                   from 'child_process';
import path                                                                      from 'path';
import Base                                                                      from 'neo.mjs/src/core/Base.mjs';
import ClassSystemUtil                                                           from 'neo.mjs/src/util/ClassSystem.mjs';
import AiConfig                                                                  from '../../config.mjs';
import memoryCoreConfig                                                          from '../../mcp/server/memory-core/config.mjs';
import {createIdentityPublicationClient}                                         from '../../services/shared/identityPublicationClient.mjs';
import {normalizeSeatPlaneTarget, normalizeSecureMcpEndpoint, planeMcpResources} from '../../services/fleet/mcpWireParsing.mjs';
import MaintenanceBackpressureService, {
    DEFAULT_HEAVY_MAINTENANCE_TASK_NAMES,
    DEFAULT_GOLDEN_PATH_DEPENDENCY_TASK_NAMES
} from './services/MaintenanceBackpressureService.mjs';
import {buildConfiguredTaskDefinitions as buildConfiguredTaskDefinitionsImport} from './services/ConfiguredTaskDefinitionsService.mjs';
import PrimaryRepoSyncService                                                   from './services/PrimaryRepoSyncService.mjs';
import {getDueTask as primaryDevSyncGetDueTaskImport}                           from './scheduling/primaryDevSync.mjs';
import TaskStateService                                                         from './services/TaskStateService.mjs';
import ProcessSupervisorService                                                 from './services/ProcessSupervisorService.mjs';
import {
    collectFocusV1Projection,
    writeFocusV1Projection
} from '../../services/graph/focusV1Section.mjs';
import {TASK_REGISTRY} from './scheduling/registry.mjs';
import {
    buildOrchestratorSchedulingOptions,
    runSchedulingPipeline
} from './scheduling/pipeline.mjs';
import {DEFAULT_SCRIPT_DIR} from './taskDefinitions.mjs';
import {
    AUXILIARY_TASK_REGISTRY,
    buildAuthorityReceipt as buildTaskAuthorityReceipt,
    CONTINUOUS_TASK_REGISTRY,
    INTERNAL_TASK_REGISTRY,
    isTaskOwnedByProfile,
    partitionRegistryByAuthority,
    resolveAuthorityClassOwner
} from './taskAuthority.mjs';
import {acquireAuthorityLease}            from './authorityLease.mjs';
import {inspectHeavyMaintenanceLeaseSync} from './services/heavyMaintenanceLeasePrimitives.mjs';

/**
 * Resolves a deployment-aware boolean toggle from `AiConfig.orchestrator.localOnly[key]`.
 * `null` or missing keys mean "use the deployment-profile default" (local = enabled,
 * cloud = disabled); explicit `true`/`false` overrides. Missing-key fallback keeps
 * gitignored operator configs safe when a newly tracked template key is introduced.
 *
 * @param {Boolean|null|undefined} cfg
 * @returns {Boolean}
 */
function resolveLocalDeploymentDefault(cfg) {
    if (cfg != null) return cfg;
    return AiConfig.orchestrator.deploymentMode !== 'cloud';
}

/**
 * @summary Reads a local-only deployment boolean gate from `AiConfig.orchestrator.localOnly`.
 * @param {String} key
 * @returns {Boolean}
 */
function resolveDeploymentEnabled(key) {
    return resolveLocalDeploymentDefault(AiConfig.orchestrator.localOnly[key]);
}

const LOG_RETENTION_DAYS = 30;

/**
 * @summary Rotates a daemon log file when its mtime falls on a prior calendar day.
 *
 * Renames the previous-day file to `<logFile>.YYYY-MM-DD` so the active file only ever holds the
 * current day's lines — bounding the otherwise-unbounded growth (the orchestrator polls every few
 * seconds, so its `writeLog` reliably triggers this once per day). Best-effort: failures are
 * swallowed — log integrity must never gate daemon liveness (mirrors the embed/message/wake daemons).
 * @param {String} logFile Active log file path.
 * @returns {void}
 */
export function rotateLogFileIfNewDay(logFile) {
    if (!logFile || !fs.existsSync(logFile)) return;

    try {
        const fileDay  = fs.statSync(logFile).mtime.toISOString().split('T')[0],
              todayDay = new Date().toISOString().split('T')[0];

        if (fileDay !== todayDay) {
            fs.renameSync(logFile, `${logFile}.${fileDay}`);
        }
    } catch (e) {
        // Best-effort; the daemon stays alive even if rotation fails.
    }
}

/**
 * @summary Prunes archived daemon log files older than the retention window.
 *
 * Deletes `<baseName>.*` archives (e.g. `orchestrator.log.2026-05-01`) whose mtime is older than
 * `retentionDays`, leaving the active `<baseName>` untouched. Best-effort; runs once at startup.
 * @param {Object} options
 * @param {String} options.dir Daemon data directory.
 * @param {String} options.baseName Active log file name (archives are `<baseName>.*`).
 * @param {Number} [options.retentionDays=LOG_RETENTION_DAYS] Days of archives to keep.
 * @returns {void}
 */
export function pruneOldDailyLogs({dir, baseName, retentionDays = LOG_RETENTION_DAYS}) {
    if (!dir || !baseName) return;

    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

    try {
        for (const entry of fs.readdirSync(dir)) {
            if (!entry.startsWith(`${baseName}.`) || entry === baseName) continue;

            const fullPath = path.join(dir, entry);

            try {
                if (fs.statSync(fullPath).mtime.getTime() < cutoff) {
                    fs.unlinkSync(fullPath);
                }
            } catch (e) {
                // Per-entry failure is non-fatal.
            }
        }
    } catch (e) {
        // Directory-listing failure is non-fatal.
    }
}

/**
 * @summary Graphless base class for Agent OS maintenance orchestration.
 *
 * Holds the role-agnostic boot, authority lease/receipt, continuous child supervision,
 * scheduling pipeline dispatch, local repository sync, and host-edge Focus (v1) projection
 * without importing container-plane stores (`ai/services.mjs`, `GraphService`, `SQLite`,
 * `better-sqlite3`, `chromadb`, or MCP server loggers).
 *
 * `host-edge` processes instantiate this class directly; `container-plane` and `legacy-mixed`
 * processes load the {@link Neo.ai.daemons.Orchestrator} subclass, which extends this class
 * with durable graph, Chroma, recovery, and REM collaborators.
 *
 * @class Neo.ai.daemons.OrchestratorBase
 * @extends Neo.core.Base
 * @see ./Orchestrator.mjs
 */
export class OrchestratorBase extends Base {
    static config = {
        className                      : 'Neo.ai.daemons.OrchestratorBase',
        processSupervisorService_      : null,
        maintenanceBackpressureService_: MaintenanceBackpressureService,
        // null = "resolve from the owning config leaf on read" (see beforeGetDataDir): a leaf
        // value in this static block would freeze at module load, not at the use site.
        dataDir_                      : null,
        // Same contract as dataDir_: subclasses may be singletons constructed during module import,
        // so a class-field leaf read would still be a module-load capture.
        dbPath_                   : null,
        taskDefinitions_          : null,
        taskStateService_         : TaskStateService,
        healthService_            : null,
        recoveryActuatorService_  : null,
        spawnFn_                  : spawn,
        heavyMaintenanceLeasePath_: null
    }

    primaryRepoSyncService                = PrimaryRepoSyncService
    swarmHeartbeatService                 = null
    primaryDevSyncGetDueTask              = primaryDevSyncGetDueTaskImport
    buildConfiguredTaskDefinitionsService = buildConfiguredTaskDefinitionsImport
    inspectHeavyMaintenanceLeaseFn        = inspectHeavyMaintenanceLeaseSync

    isPolling                     = false
    pollHandle                    = null
    db                            = null
    logFile                       = null
    stateFile                     = null
    authorityProfile              = null
    authorityReceipt              = null
    authorityReceiptFile          = null
    primaryDevSyncRootsConfig     = null
    maintenanceDeferralLogKeys    = null
    focusV1ProjectionCollector    = null
    focusV1ProjectionFlight       = null
    lastFocusV1ProjectionAt       = 0
    heavyMaintenanceTaskNames     = DEFAULT_HEAVY_MAINTENANCE_TASK_NAMES
    goldenPathDependencyTaskNames = DEFAULT_GOLDEN_PATH_DEPENDENCY_TASK_NAMES

    processSupervisorWriteLog       = (level, msg) => this.writeLog(level, msg)
    maintenanceBackpressureWriteLog = (level, msg) => this.writeLog(level, msg)

    /**
     * @summary Resolves the runtime-state directory from the owning config leaf when no explicit
     * value was set — a per-read use-site resolution, never a module-load capture.
     * @param {String|null} value
     * @returns {String}
     */
    beforeGetDataDir(value) {
        return value ?? AiConfig.orchestrator.dataDir
    }

    /**
     * @summary Resolves the graph database path from the owning config leaf when no explicit value
     * was set, preserving Provider refreshes before orchestrator start.
     * @param {String|null} value
     * @returns {String}
     */
    beforeGetDbPath(value) {
        return value ?? AiConfig.orchestrator.dbPath
    }

    /**
     * @param {Neo.ai.daemons.services.ProcessSupervisorService|Object|null} value
     * @returns {Neo.ai.daemons.services.ProcessSupervisorService}
     */
    beforeSetProcessSupervisorService(value) {
        return ClassSystemUtil.beforeSetInstance(value, ProcessSupervisorService, {
            // Resolved at the use site and injected across the narrow construction seam
            // (ADR-0019 [not-ticket-ref: decision-record authority] §5.1/§5.5). The supervisor never reads the env var itself.
            supervisedTaskHeapMb   : AiConfig.orchestrator.supervisedTaskHeapMb,
            dataDir                : this.dataDir,
            taskDefinitions        : this.getAuthorityScopedTaskDefinitions(),
            taskStateService       : this.taskStateService,
            healthService          : this.healthService,
            recoveryActuatorService: this.recoveryActuatorService,
            writeLog               : this.processSupervisorWriteLog,
            spawnFn                : this.spawnFn
        });
    }

    /**
     * @param {Neo.ai.daemons.services.MaintenanceBackpressureService|Object|null} value
     * @returns {Neo.ai.daemons.services.MaintenanceBackpressureService}
     */
    beforeSetMaintenanceBackpressureService(value) {
        return ClassSystemUtil.beforeSetInstance(value, MaintenanceBackpressureService, {
            heavyMaintenanceTaskNames    : this.heavyMaintenanceTaskNames,
            goldenPathDependencyTaskNames: this.goldenPathDependencyTaskNames,
            heavyMaintenanceLeasePath    : this.heavyMaintenanceLeasePath,
            dataDir                      : this.dataDir,
            taskStateService             : this.taskStateService,
            healthService                : this.healthService,
            taskDefinitions              : this.taskDefinitions,
            writeLog                     : this.maintenanceBackpressureWriteLog
        });
    }

    afterSetDataDir(value, oldValue) {
        if (oldValue === undefined) return;
        if (this.processSupervisorService) this.processSupervisorService.dataDir = value;
        if (this.maintenanceBackpressureService) this.maintenanceBackpressureService.dataDir = value;
    }

    afterSetTaskDefinitions(value, oldValue) {
        if (oldValue === undefined) return;
        if (this.processSupervisorService) {
            this.processSupervisorService.taskDefinitions = this.getAuthorityScopedTaskDefinitions(value);
        }
        if (this.maintenanceBackpressureService) {
            this.maintenanceBackpressureService.taskDefinitions = value;
        }
    }

    // Service-graph reconciliation, not arbitrary circular wiring: the supervisor needs the actuator to
    // route its escalate-only diagnoses (a failed maintenance task), and the actuator needs the supervisor
    // to execute restart/recover actions. Each setter back-links the other so either arrival order
    // converges to the same bidirectional pair.
    afterSetProcessSupervisorService(value, oldValue) {
        if (this.recoveryActuatorService) {
            this.recoveryActuatorService.processSupervisorService = value;
            if (value) {
                value.recoveryActuatorService = this.recoveryActuatorService;
            }
        }
    }

    afterSetRecoveryActuatorService(value, oldValue) {
        if (this.processSupervisorService) {
            this.processSupervisorService.recoveryActuatorService = value;
        }
    }

    afterSetTaskStateService(value, oldValue) {
        if (oldValue === undefined) return;
        if (this.processSupervisorService) this.processSupervisorService.taskStateService = value;
        if (this.maintenanceBackpressureService) this.maintenanceBackpressureService.taskStateService = value;
    }

    afterSetHealthService(value, oldValue) {
        if (oldValue === undefined) return;
        if (this.processSupervisorService) this.processSupervisorService.healthService = value;
        if (this.recoveryActuatorService) this.recoveryActuatorService.healthService = value;
        if (this.maintenanceBackpressureService) this.maintenanceBackpressureService.healthService = value;
    }

    afterSetSpawnFn(value, oldValue) {
        if (oldValue === undefined) return;
        if (this.processSupervisorService) this.processSupervisorService.spawnFn = value;
    }

    afterSetHeavyMaintenanceLeasePath(value, oldValue) {
        if (oldValue === undefined) return;
        if (this.maintenanceBackpressureService) this.maintenanceBackpressureService.heavyMaintenanceLeasePath = value;
    }

    get swarmHeartbeatIdentity()                   { return process.env.NEO_AGENT_IDENTITY?.trim() || undefined; }
    get primaryDevSyncEnabled()                    { return resolveDeploymentEnabled('primaryDevSyncEnabled'); }
    get chromaDaemonEnabled()                      { return resolveDeploymentEnabled('chromaDaemonEnabled'); }
    get bridgeDaemonEnabled()                      { return resolveDeploymentEnabled('bridgeDaemonEnabled'); }
    get neuralLinkBridgeEnabled()                  { return resolveDeploymentEnabled('neuralLinkBridgeEnabled'); }
    get embedDaemonEnabled()                       { return resolveDeploymentEnabled('embedDaemonEnabled'); }
    get messageDaemonEnabled()                     { return resolveDeploymentEnabled('messageDaemonEnabled'); }
    get swarmHeartbeatEnabled()                    { return resolveDeploymentEnabled('swarmHeartbeatEnabled'); }
    get goldenPathRepoEnrichmentEnabled()          { return resolveDeploymentEnabled('goldenPathRepoEnrichmentEnabled'); }
    get heavyMaintenanceStarvationDegradeAfterMs() { return AiConfig.orchestrator.heavyMaintenanceLease.starvationDegradeAfterMs; }
    get neuralLinkBridgeLivenessTimeoutMs()        { return AiConfig.orchestrator.neuralLinkBridge.livenessProbeTimeoutMs; }

    /**
     * @summary Returns the entrypoint-resolved authority profile. Before `start()` captures
     * the leaf, construction-time service wiring reads the same Tier-1 value directly.
     * @returns {String}
     */
    getResolvedAuthorityProfile() {
        return this.authorityProfile ?? AiConfig.orchestrator.authorityProfile
    }

    /**
     * @summary Resolves whether this orchestrator role owns one task's canonical class.
     * Profile routing is strict; per-lane enable flags cannot transfer ownership.
     * @param {String} taskName Stable orchestrator task name.
     * @returns {Boolean}
     */
    isTaskAuthorityOwned(taskName) {
        return isTaskOwnedByProfile({
            profile: this.getResolvedAuthorityProfile(),
            taskName
        });
    }

    /**
     * @summary Returns the enabled continuous children owned by this role.
     *
     * Registry presence supplies identity/classification; the existing AiConfig getter
     * supplies enablement. Both must pass, preventing an authority profile from reviving
     * a lane whose deployment-mode toggle disabled it.
     *
     * @param {Object} [taskDefinitions=this.taskDefinitions] Built task table.
     * @returns {String[]}
     */
    getEnabledContinuousTaskNames(taskDefinitions = this.taskDefinitions) {
        return CONTINUOUS_TASK_REGISTRY
            .filter(descriptor => taskDefinitions?.[descriptor.taskName])
            .filter(descriptor => !descriptor.enabledBy || Boolean(this[descriptor.enabledBy]))
            .filter(descriptor => this.isTaskAuthorityOwned(descriptor.taskName))
            .map(descriptor => descriptor.taskName);
    }

    /**
     * @summary Projects the full task-definition map to the subset this role may
     * supervise or recover.
     *
     * Scheduled definitions follow authority directly. Continuous children additionally
     * honor their enable gate; the auxiliary Chroma-defrag child follows Chroma's actual
     * supervision eligibility. This keeps PID recovery from crossing the authority split
     * before the first poll.
     *
     * @param {Object} [taskDefinitions=this.taskDefinitions] Full task table.
     * @returns {Object}
     */
    getAuthorityScopedTaskDefinitions(taskDefinitions = this.taskDefinitions) {
        if (!taskDefinitions) {
            return {};
        }

        const continuousNames        = new Set(CONTINUOUS_TASK_REGISTRY.map(({taskName}) => taskName));
        const enabledContinuousNames = new Set(this.getEnabledContinuousTaskNames(taskDefinitions));

        return Object.fromEntries(Object.entries(taskDefinitions).filter(([taskName]) => {
            if (!this.isTaskAuthorityOwned(taskName)) {
                return false;
            }
            if (continuousNames.has(taskName)) {
                return enabledContinuousNames.has(taskName);
            }
            if (taskName === 'chromaDefrag') {
                return enabledContinuousNames.has('chroma');
            }
            return true;
        }));
    }

    /**
     * @summary Splits the scheduled registry into the lanes this role runs and the lanes it
     * deliberately does not, in ONE pass.
     *
     * Both halves matter and only one was ever produced. The complement — the capabilities this
     * role is dropping — existed solely as an `active` flag inside the authority receipt, which is
     * written to disk and never read back, so a dropped lane with no running replacement announced
     * itself nowhere.
     *
     * @returns {{scheduled: Object[], disabled: Object[]}}
     */
    getAuthorityRegistryPartition() {
        return partitionRegistryByAuthority({
            profile : this.getResolvedAuthorityProfile(),
            registry: TASK_REGISTRY
        });
    }

    /**
     * @summary Returns the scheduled descriptor registry owned by this role.
     *
     * Delegates to {@link getAuthorityRegistryPartition} rather than filtering separately: a
     * complement computed by a second traversal is one edit away from disagreeing with this one,
     * and a lane that fell out of both would be neither run nor announced.
     * @returns {Object[]}
     */
    getAuthorityScheduledRegistry() {
        return this.getAuthorityRegistryPartition().scheduled;
    }

    /**
     * @summary Builds the one-line startup statement of which lanes this role is NOT running.
     *
     * A capability this process drops is currently invisible: the authority receipt records it and
     * nothing reads the receipt, so a machine can run for hours with its scheduler correctly
     * declining graph work while nothing elsewhere picks that work up. There is no signal at the
     * moment the gap opens, which is when it is cheap to notice.
     *
     * **Deliberately bounded to what this process can honestly assert.** The line names the lanes
     * and the role that owns each, and stops there — it does NOT claim the owning role is running.
     * A graphless host edge cannot probe the container plane it is forbidden to open, so a
     * "replacement is live" check from here would either be a guess or a boundary violation. The
     * honest form is "I am not running X; container-plane owns it", which is enough for an operator
     * to ask the next question, and is true regardless of what else is up.
     *
     * @returns {String|null} The message, or null when this role owns every lane (`legacy-mixed`).
     */
    buildDisabledLaneAnnouncement() {
        const {disabled} = this.getAuthorityRegistryPartition();

        if (disabled.length === 0) {
            return null;
        }

        const byOwner = new Map();

        for (const {authorityClass, taskName} of disabled) {
            // Derived, never a literal. A `shared-primitive → container-plane` constant here would
            // be correct only while the topology has exactly two roles, and it would encode that
            // assumption in presentation logic where nobody would look for it — still producing a
            // confident answer after a third role made it wrong.
            const owner = resolveAuthorityClassOwner({authorityClass});

            byOwner.set(owner, [...(byOwner.get(owner) || []), taskName]);
        }

        const groups = [...byOwner.entries()]
            .map(([owner, tasks]) => `${owner} owns ${tasks.sort().join(', ')}`)
            .join('; ');

        return `[Orchestrator] Not running ${disabled.length} lane(s) this role does not own — ${groups}. ` +
            'This process does not verify that the owning role is live.';
    }

    /**
     * @summary Emits {@link buildDisabledLaneAnnouncement} once, at startup.
     * WARN rather than INFO: a dropped capability with no confirmed owner is the condition an
     * operator needs to see, and it is emitted exactly once per boot so it cannot become the next
     * drumbeat this ticket exists to remove.
     * @returns {void}
     */
    announceDisabledLanes() {
        const message = this.buildDisabledLaneAnnouncement();

        message && this.writeLog('WARN', message);
    }

    /**
     * @summary Projects persisted task state to this role's owned task set.
     *
     * A host-edge cutover reuses the former mixed supervisor's data directory. Filtering
     * prevents stale plane-task `running` flags from backpressuring host-only work after
     * PID recovery has correctly stopped adopting those plane children.
     *
     * @returns {Object}
     */
    getAuthorityTaskState() {
        const state      = this.taskStateService.getState();
        const ownedNames = new Set([
            ...this.getAuthorityScheduledRegistry().map(({taskName}) => taskName),
            ...Object.keys(this.getAuthorityScopedTaskDefinitions())
        ]);

        return Object.fromEntries(
            Object.entries(state).filter(([taskName]) => ownedNames.has(taskName))
        );
    }

    /**
     * @summary Audits the canonical topology and builds this role's machine-readable
     * ownership receipt. Unknown profiles, unclassified lanes, gaps, and duplicates throw.
     * @returns {Object}
     */
    createAuthorityReceipt() {
        return buildTaskAuthorityReceipt({
            profile           : this.getResolvedAuthorityProfile(),
            auxiliaryRegistry : AUXILIARY_TASK_REGISTRY,
            continuousRegistry: CONTINUOUS_TASK_REGISTRY,
            scheduledRegistry : TASK_REGISTRY,
            internalRegistry  : INTERNAL_TASK_REGISTRY
        });
    }

    /**
     * @summary Persists the already-audited, secret-free authority receipt before any
     * child recovery, database initialization, or polling begins.
     * @returns {void}
     */
    writeAuthorityReceipt() {
        this.authorityReceipt = {
            ...this.authorityReceipt,
            generatedAt: new Date().toISOString()
        };
        fs.writeJsonSync(this.authorityReceiptFile, this.authorityReceipt, {spaces: 2});
    }

    /**
     * @summary Delegates config-backed task-table construction to the orchestrator task builder.
     * @param {Object} options
     * @param {String} options.scriptDir Script directory.
     * @param {String} options.nodeBin Node executable.
     * @returns {Object}
     */
    buildConfiguredTaskDefinitions({scriptDir, nodeBin}) {
        return this.buildConfiguredTaskDefinitionsService({
            scriptDir,
            nodeBin,
            neuralLinkBridgeLivenessTimeoutMs: this.neuralLinkBridgeLivenessTimeoutMs,
            writeLog                         : this.writeLog.bind(this)
        });
    }

    /**
     * @summary Subclass hook for synchronous container-plane service wiring ahead of child PID recovery.
     * @returns {void}
     * @protected
     */
    initPlaneServices() {}

    /**
     * @summary Subclass hook for async container-plane initialization after child PID recovery.
     * @returns {Promise<void>}
     * @protected
     */
    async initPlaneRuntime() {}

    /**
     * @summary Subclass hook for container-plane internal poll effects (boot identity, bridge, freeze reprobe).
     * @param {Number} now Current epoch milliseconds.
     * @returns {void}
     * @protected
     */
    pollPlaneCapabilities(now) {}

    /** @summary Starts the orchestrator timer loop after the wrapper selects this process. */
    async start(options = {}) {
        if (this.isPolling) {
            this.writeLog('INFO', '[Orchestrator] Already polling; start() is a no-op.');
            return;
        }

        this.authorityProfile = AiConfig.orchestrator.authorityProfile;
        this.authorityReceipt = this.createAuthorityReceipt();

        const scriptDir = options.scriptDir || DEFAULT_SCRIPT_DIR;
        const dataDir   = options.dataDir   || AiConfig.orchestrator.dataDir;

        this.dataDir                    = dataDir;
        this.taskDefinitions            = options.taskDefinitions || this.buildConfiguredTaskDefinitions({
            scriptDir,
            nodeBin: options.nodeBin || process.argv[0]
        });

        this.dbPath                     = options.dbPath   || AiConfig.orchestrator.dbPath;
        this.logFile                    = options.logFile  || path.join(dataDir, 'orchestrator.log');
        this.stateFile                  = options.stateFile || path.join(dataDir, 'orchestrator-state.json');
        this.authorityReceiptFile       = options.authorityReceiptFile || path.join(dataDir, 'orchestrator-authority.json');
        this.heavyMaintenanceLeasePath  = options.heavyMaintenanceLeasePath ?? this.heavyMaintenanceLeasePath;
        this.primaryDevSyncRootsConfig  = options.primaryDevSyncRootsConfig !== undefined
            ? options.primaryDevSyncRootsConfig
            : AiConfig.orchestrator.devSyncRoots;
        this.maintenanceDeferralLogKeys = new Set();

        fs.ensureDirSync(this.dataDir);

        // The CLI boot claims the lease ahead of the legacy PID singleton and passes it in; the
        // standalone seam acquires here. Either way the lease precedes the receipt write: a
        // refused boot leaves the plane exactly as it found it.
        this.authorityLease = options.authorityLease
            ?? this.acquireRoleLease({dataDir: this.dataDir, factory: options.authorityLeaseFactory});
        process.once('exit', () => this.authorityLease?.release());

        this.writeAuthorityReceipt();

        // Prune stale daily-rotated archives so the data dir doesn't accrue them unboundedly.
        pruneOldDailyLogs({dir: path.dirname(this.logFile), baseName: path.basename(this.logFile)});

        this.taskStateService.configure({
            stateFile      : this.stateFile,
            taskDefinitions: this.taskDefinitions,
            writeLogFn     : this.writeLog.bind(this)
        });

        this.initFocusV1ProjectionCollector();
        this.processSupervisorService = {};
        this.initPlaneServices();
        this.processSupervisorService.recoverTasks();

        await this.initPlaneRuntime();

        this.isPolling = true;
        this.writeLog('INFO', `[Orchestrator] Started. authorityProfile=${this.authorityProfile} authorityReceipt=${this.authorityReceiptFile} summaryInterval=${AiConfig.orchestrator.intervals.summarySweepMs}ms kbSyncInterval=${AiConfig.orchestrator.intervals.kbSyncMs}ms poll=${AiConfig.orchestrator.intervals.pollMs}ms.`);
        this.announceDisabledLanes();
        this.poll();
    }

    /**
     * @summary Initializes the host-edge Focus (v1) projection collector once at daemon start when
     * this role owns host-edge work (`primary-dev-sync` authority class). Kept null until `start()`
     * so un-started prototype or test instances never spawn `gh` during generic `poll()` probes.
     * @returns {void}
     */
    initFocusV1ProjectionCollector() {
        if (!this.isTaskAuthorityOwned('primary-dev-sync')) {
            return;
        }
        this.focusV1ProjectionCollector = collectFocusV1Projection;
    }

    /**
     * @summary Reads family history through explicit remote-plane inputs, never the daemon's local graph or forge token.
     * The transient client proves the captured forge viewer against its separate MC credential and
     * independently declared target, then closes before returning. Missing inputs leave the report unavailable.
     * @param {Object} viewer Original authenticated forge viewer for this acquisition.
     * @param {Object} dependencies Internal client-construction test seam.
     * @returns {Promise<Object>} Qualified source observation or named unavailability.
     */
    async readFamilySource(viewer, {createClient = createIdentityPublicationClient} = {}) {
        if (this.isDestroying || this.isDestroyed) return {state: 'unavailable', code: 'family-source-closed'};
        const endpoint = normalizeSecureMcpEndpoint(AiConfig.seat.planeBase);
        let   client;
        try {
            const target = normalizeSeatPlaneTarget(AiConfig.seat.planeTarget);
            if (AiConfig.seat.planeBearer === '') {
                return {state: 'unavailable', code: 'family-source-configuration-unavailable'};
            }
            if (!endpoint || !target || !viewer?.login) {
                return {state: 'unavailable', code: 'family-source-configuration-unavailable'};
            }
            client = createClient({baseUrl: planeMcpResources(endpoint)['memory-core'].url, credential: AiConfig.seat.planeBearer,
                expectedIdentity: '@' + viewer.login, expectedTarget: target});
            await client.ready();
            const result = await client.readSnapshot();
            return this.isDestroying || this.isDestroyed ? {state: 'unavailable', code: 'family-source-closed'} : result;
        } catch {
            return {state: 'unavailable', code: 'family-source-unavailable'};
        } finally {
            if (client) {try {await client.close();} finally {client.destroy();}}
        }
    }

    /**
     * @summary Collects the GitHub-sourced Focus (v1) blocks on the host edge and writes the
     * admitted `focus-v1-projection.v1` JSON artifact for the container plane to consume without
     * holding GitHub credentials.
     *
     * Gated to the host-edge role (`isTaskAuthorityOwned('primary-dev-sync')`), single-flight,
     * cadence-bounded by `goldenPathMs`, and write-fenced by `!this.authorityLeaseLost`.
     * @param {Number} [now=Date.now()] Current epoch milliseconds.
     * @param {Object} [options={}]
     * @param {String} [options.projectionPath=memoryCoreConfig.focusV1ProjectionPath] Destination projection file path.
     * @param {String} [options.outboundLedgerPath=memoryCoreConfig.outboundLedgerSourcePath] Optional outbound-ledger.v1 file path.
     * @returns {Promise<Object|null>}
     */
    async refreshFocusV1ProjectionIfDue(now = Date.now(), {
        projectionPath     = memoryCoreConfig.focusV1ProjectionPath,
        outboundLedgerPath = memoryCoreConfig.outboundLedgerSourcePath
    } = {}) {
        if (
            !this.isTaskAuthorityOwned('primary-dev-sync') ||
            !this.goldenPathRepoEnrichmentEnabled ||
            this.authorityLeaseLost ||
            this.focusV1ProjectionFlight ||
            typeof this.focusV1ProjectionCollector !== 'function'
        ) {
            return null;
        }

        const intervalMs = AiConfig.orchestrator.intervals.goldenPathMs;
        if (!(intervalMs > 0)) {
            return null;
        }

        if (this.lastFocusV1ProjectionAt > 0 && (now - this.lastFocusV1ProjectionAt) < intervalMs) {
            return null;
        }

        if (typeof projectionPath !== 'string' || !projectionPath.trim()) {
            return null;
        }

        this.focusV1ProjectionFlight = (async () => {
            const projection = await this.focusV1ProjectionCollector({
                now                : new Date(now),
                outboundLedgerPath,
                readReviewReadiness: async coordinates => {
                    const {default: PullRequestService} = await import('../../services/github-workflow/PullRequestService.mjs');
                    return PullRequestService.observeReviewReadiness(coordinates, {
                        now: () => new Date(now), readFamilySource: viewer => this.readFamilySource(viewer)
                    });
                }
            });
            if (this.authorityLeaseLost) {
                return null;
            }
            const written = writeFocusV1Projection({projectionPath, projection});
            this.lastFocusV1ProjectionAt = now;
            return written;
        })();

        try {
            return await this.focusV1ProjectionFlight;
        } finally {
            this.focusV1ProjectionFlight = null;
        }
    }

    /**
     * @summary Claims the single-owner authority lease for this role — BEFORE the receipt write.
     * The receipt is a last-writer-wins artifact, so writing it is itself the
     * collision the lease closes: a refused boot (a fresh same-role holder, in ANY pid
     * namespace) must leave the plane exactly as it found it — no receipt, no PID file, no state.
     *
     * Extracted from `start()` so the seam is exercisable on a prototype-only instance: the
     * class's reactive configs (`this.set`) make a full `start()` un-runnable without
     * constructing the singleton.
     *
     * @param {Object} options
     * @param {String} options.dataDir Orchestrator data dir — the lease lives beside the receipt.
     * @param {Function} [options.factory] Lease factory (test seam). Defaults to {@link acquireAuthorityLease}.
     * @returns {Object} The lease handle.
     */
    acquireRoleLease({dataDir, factory}) {
        this.authorityLease = (factory ?? acquireAuthorityLease)({
            dir    : dataDir,
            profile: this.authorityProfile,
            log    : this.writeLog.bind(this)
        });

        return this.authorityLease;
    }

    /**
     * @summary Stops the polling loop and releases the role authority lease.
     * @returns {void}
     */
    stop() {
        if (this.pollHandle) {
            clearTimeout(this.pollHandle);
            this.pollHandle = null;
        }

        this.isPolling = false;

        if (this.authorityLease) {
            this.authorityLease.release();
            this.authorityLease = null;
        }
    }

    /**
     * @summary The authority-lease heartbeat: refreshes `lastPulse` and re-verifies ownership
     * before this poll's mutating actions.
     *
     * A lost lease — reclaimed by a successor while this process was paused, or deleted
     * externally — routes to the refusal path: ERROR, stop, non-zero exit code. Never silent
     * continuation: an orchestrator that lost its role lease must not keep running lanes
     * against the plane another holder now owns.
     * @returns {'held'|'contended'|'lost'}
     */
    pulseAuthorityLease() {
        if (!this.authorityLease) {
            return 'held'; // no lease wired (prototype/test seams) — nothing to fence
        }

        let result;

        try {
            result = this.authorityLease.pulse();
        } catch (err) {
            if (err.code === 'FILE_LEASE_LOST') {
                this.writeLog('ERROR', `[Orchestrator] Authority lease lost: ${err.message} Stopping — a displaced orchestrator must not keep running lanes.`);
                this.authorityLeaseLost = true;
                this.stop();
                process.exitCode = 1;
                return 'lost';
            }
            throw err;
        }

        if (result?.contended) {
            // Unverified is not held: someone else is mid-transition on the lease. Defer THIS
            // sweep's mutations — but never the cadence: contention is transient by
            // construction, and the next pulse IS the revalidation.
            this.writeLog('INFO', '[Orchestrator] Authority lease contended (another transition in flight); deferring this sweep, cadence preserved.');
            return 'contended';
        }

        return 'held';
    }

    /**
     * @summary Appends a daemon log line to disk and mirrors it to stdout/stderr.
     * @param {String} level Log level.
     * @param {String} message Log message.
     * @returns {void}
     */
    writeLog(level, message) {
        rotateLogFileIfNewDay(this.logFile);

        const timestamp = new Date().toISOString();
        const line      = `[${timestamp}] [PID:${process.pid}] [${level}] ${message}`;

        try {
            if (this.logFile) {
                fs.appendFileSync(this.logFile, line + '\n', 'utf8');
            }
        } catch (e) {}

        if (level === 'ERROR') {
            console.error(line);
        } else {
            console.log(line);
        }
    }

    /** @summary Returns true while an active or uninspectable heavy-maintenance lease blocks shared heavy-resource work. */
    isHeavyMaintenanceLeaseActive(now) {
        try {
            const inspection = this.inspectHeavyMaintenanceLeaseFn({
                leasePath: this.maintenanceBackpressureService.resolveHeavyMaintenanceLeasePath(),
                now
            });

            if (inspection.status === 'unreadable' || inspection.status === 'malformed') {
                this.writeLog('ERROR', `[Orchestrator] Heavy-maintenance lease is ${inspection.status}; deferring heavy-resource work.`);
                return true;
            }

            return Boolean(inspection.active);
        } catch (e) {
            this.writeLog('ERROR', `[Orchestrator] Heavy-maintenance lease inspection failed; deferring heavy-resource work: ${e.message}`);
            return true;
        }
    }

    /**
     * @summary Executes a sweep and schedules the next poll when the daemon remains active.
     * @returns {void}
     */
    poll() {
        const leaseState = this.pulseAuthorityLease();

        if (leaseState === 'lost') {
            return; // stop() owns the shutdown — no sweep, no cadence
        }

        if (leaseState === 'contended') {
            // Defer every mutating action in THIS sweep — but arm the next cadence, or one
            // contended poll silently disables every future sweep.
            if (this.isPolling) {
                this.pollHandle = setTimeout(() => this.poll(), AiConfig.orchestrator.intervals.pollMs);
            }
            return;
        }

        const now         = Date.now();
        const executeTask = this.processSupervisorService.runTask.bind(this.processSupervisorService);

        const continuousTasks     = this.getEnabledContinuousTaskNames();
        const RESTART_COOLDOWN_MS = 15000;
        for (const taskName of continuousTasks) {
            this.processSupervisorService.reconcileSingletonPort(taskName);

            const state = this.taskStateService.getTaskState(taskName);
            if (this.handleContinuousTaskLifecycle?.(taskName, state, now, RESTART_COOLDOWN_MS, executeTask) === true) {
                continue;
            }

            this.processSupervisorService.superviseTask(taskName, now, RESTART_COOLDOWN_MS);
            this.afterSuperviseContinuousTask?.(taskName, state, now, executeTask);
        }

        runSchedulingPipeline({
            ...buildOrchestratorSchedulingOptions({
                orchestrator: this,
                config      : AiConfig,
                now,
                registry    : this.getAuthorityScheduledRegistry()
            })
        });

        this.pollPlaneCapabilities(now);

        if (this.isTaskAuthorityOwned('primary-dev-sync') && this.goldenPathRepoEnrichmentEnabled && !this.authorityLeaseLost) {
            this.refreshFocusV1ProjectionIfDue(now)
                .catch(error => this.writeLog('ERROR', `[Orchestrator] Focus (v1) host-edge projection failed: ${error.message}`));
        }

        if (this.isPolling) {
            this.pollHandle = setTimeout(() => this.poll(), AiConfig.orchestrator.intervals.pollMs);
        }
    }
}

export default Neo.setupClass(OrchestratorBase);
