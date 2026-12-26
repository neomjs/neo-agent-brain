import Base     from 'neo.mjs/src/core/Base.mjs';
import AiConfig from '../../../config.mjs';

import {CONTAINER_HEALTH_ACTION_CLASSES, CONTAINER_HEALTH_FACT_TYPES} from './containerHealthFactTypes.mjs';

import {
    createRecoveryDiagnosisEvent,
    createRecoveryTargetIdentity
} from '../../../services/memory-core/helpers/recoveryRunStateStore.mjs';

import {
    DEFAULT_CONTAINER_HEALTH_DIAGNOSIS_CONFIG, buildSustainedWindowDetails, calculateDockerCpuPercent,
    calculateDockerMemoryPercent, calculateHeapSaturationPercent, calculateStampCoverage, classifyHeapExhaustion,
    classifyServiceKey, evaluateOllamaResidualLoad, evaluateRestartChurn, firstSafeString,
    hasProvedContainerIncarnation, isObjectRecord, isStoreBackedService, measureTimestampSpan,
    normalizeDiskBucket, normalizeStatsSamples, resolveConsumedProbeAuthority, resolveContainerMemoryLimitBytes,
    resolveCpuQuota, resolveMemorySaturationThreshold, resolveStoreMemoryCeilingMaxBytes, sanitizeId,
    summarizeCpuThrottling, summarizeSustainedWindow, toSafeArray, toSafeBoolean, toSafeNumber,
    toSafeObject, toSafeScalar, toSafeString
} from './containerHealthEvaluators.mjs';

// Re-exported from Neo-free modules so PURE consumers can import vocabularies and stateless
// evaluators without bootstrapping this class. One definition, unchanged import paths.
export {CONTAINER_HEALTH_ACTION_CLASSES, CONTAINER_HEALTH_FACT_TYPES} from './containerHealthFactTypes.mjs';
export {
    DEFAULT_CONTAINER_HEALTH_DIAGNOSIS_CONFIG, HEAP_FATAL_LINE, PROBE_DISPOSITIONS, PROBE_INTERVENTION_EFFECTS,
    SERVICE_CLASSES, SERVICE_CLASS_BY_KEY, calculateDockerCpuPercent, calculateDockerMemoryInUseBytes,
    calculateDockerMemoryPercent, calculateHeapSaturationPercent, classifyHeapExhaustion, classifyServiceKey,
    evaluateRestartChurn, isStoreBackedService, resolveConsumedProbeAuthority, resolveContainerMemoryLimitBytes,
    resolveCpuQuota, resolveStoreMemoryCeilingMaxBytes, summarizeCpuThrottling
} from './containerHealthEvaluators.mjs';

const RUNNING_STATES = new Set(['created', 'restarting', 'running', 'paused']);

const PROVIDER_RESIDENCY_REASON_RULES = Object.freeze([
    ['resident-not-serving',   r => r.residentButNotServing === true],
    ['heal-exhausted',         r => [r.reasonCode, r.status, r.observationStatus].includes('heal-exhausted')],
    ['wrong-resident',         r => r.reasonCode === 'wrong-resident' || [r.status, r.observationStatus].includes('replacement-required') || toSafeArray(r.insufficientLoadedModels).length > 0],
    ['missing-required-model', r => toSafeArray(r.missingModels).length > 0],
    ['insufficient-context',   r => toSafeArray(r.insufficientContextModels).length > 0],
    ['provider-warmup-failed', r => toSafeArray(r.failedModels).length > 0],
    ['unsupported-provider',   r => r.supported === false],
    ['provider-probe-failed',  r => r.probeFailed === true],
    ['provider-not-ready',     r => r.ready === false],
    ['extra-residents',        r => toSafeArray(r.extraModels).length > 0]
]);

const PROVIDER_CONFIG_DRIFT_REASONS       = Object.freeze(['insufficient-context', 'provider-not-ready', 'provider-warmup-failed', 'unsupported-provider']),
      PROVIDER_ROLE_RECOVERABLE_REASONS   = Object.freeze(['missing-required-model', 'wrong-resident']),
      NON_AUTHORITATIVE_RESIDENCY_REASONS = Object.freeze(['extra-residents', 'provider-probe-failed', 'heal-exhausted']),
      WARNING_RESIDENCY_REASONS           = Object.freeze(['extra-residents', 'provider-probe-failed']);

/**
 * @summary Produces container-health diagnoses consumable by the recovery controller.
 *
 * The producer is deliberately internal to the orchestrator services layer. It converts bounded
 * read-observe facts (Docker inspect/stats, direct probes, config checks, Ollama eval attribution)
 * into the shared `recovery-diagnosis` event shape without adding an MCP endpoint, socket grant, or
 * lifecycle action. Probe-only failures stay advisory; action classes require direct runtime/config
 * facts or the configured multi-fact threshold.
 *
 * @class Neo.ai.daemons.services.ContainerHealthDiagnosisService
 * @extends Neo.core.Base
 * @see learn/agentos/decisions/0025-orchestrator-container-health-self-healing.md
 * @see learn/agentos/decisions/0026-recovery-actuator.md
 */
export class ContainerHealthDiagnosisService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.daemons.services.ContainerHealthDiagnosisService'
         * @protected
         */
        className: 'Neo.ai.daemons.services.ContainerHealthDiagnosisService',
        /**
         * @member {Object|null} diagnosisConfig_=null
         * @protected
         * @reactive
         */
        diagnosisConfig_: null,
        /**
         * Reads the resolved native-Ollama endpoint at the diagnosis use site. The reader keeps
         * AiConfig ownership in the Orchestrator entrypoint while allowing reactive overrides to
         * remain visible after this service is constructed.
         * @member {Function|null} ollamaHostReader_=null
         * @protected
         * @reactive
         */
        ollamaHostReader_: null,
        /**
         * @member {Function|null} nowFn_=null
         * @protected
         * @reactive
         */
        nowFn_: null
    }

    /**
     * Resolves the active diagnosis thresholds.
     * @returns {Object}
     */
    get configValues() {
        return {
            ...DEFAULT_CONTAINER_HEALTH_DIAGNOSIS_CONFIG,
            ...(this.diagnosisConfig || {})
        };
    }

    /**
     * @summary Projects the classification a heal decision WOULD reason from, independent of load.
     *
     * Every field here previously existed only inside the memory-saturation fact — which is emitted
     * only when a sustained window trips. A healthy store therefore exposed neither its class, nor
     * the threshold that applies to it, nor the window state building toward that threshold, so any
     * load-independent claim about the classification machinery was unverifiable from the outside.
     * Three successive post-merge verification formulations failed on exactly that gap before this
     * projection existed: the evidence they asked for could not exist on a healthy plane.
     *
     * Pure read: no fact is emitted, no window verdict is taken, no threshold is compared. The span
     * arithmetic mirrors `summarizeSustainedWindow`'s measured-span rule (two-plus finite stamps make
     * a span; anything less is zero, never an assumed window) without invoking it, because this
     * projection has no threshold to evaluate — reporting a verdict-shaped field from a
     * verdict-free read would recreate the conflation this method exists to remove.
     *
     * @param {Object} options
     * @param {String} options.serviceKey Allowlisted deployment service key.
     * @param {Object[]} [options.statsSamples=[]] Docker stats samples, stamped with `observedAtMs`.
     * @param {String|null} [options.nodeCommand=null] Container entrypoint, deciding heap-vs-container scope.
     * @returns {Object} `{serviceKey, serviceClass, serviceClassDeclared, appliedMemoryThreshold,
     *     observedWindowMs, requiredWindowMs, sampleCount, stampCoverage, memoryScope,
     *     memoryObservedWindowMs, memoryStampCoverage}`
     */
    describeClassification({serviceKey, statsSamples = [], nodeCommand = null} = {}) {
        this.validateServiceKey(serviceKey);

        const
            {serviceClass, declared} = classifyServiceKey(serviceKey),
            config                   = this.configValues,
            samples                  = Array.isArray(statsSamples) ? statsSamples : [],
            timestamps               = samples.map(sample => sample?.observedAtMs).filter(Number.isFinite),
            // Memory is evaluated on the SUBJECT's clock, not the observer's: for a heap-scoped
            // service the sustained window is measured from the reporter's own stamps, which advance
            // only when the reporter is alive, while the Docker poll advances on every collection.
            // Reporting only `observedWindowMs` here would let a consumer certify a memory verdict
            // with a span memory was never measured against — the exact conflation the fact path
            // documents beside `memoryTimestamps`, one method over.
            heapScope         = resolveMemorySaturationScope({samples, nodeCommand}),
            isHeapScope       = heapScope.scope === MEMORY_SATURATION_SCOPES.heap,
            memoryTimestamps  = isHeapScope ? heapScope.timestamps.filter(Number.isFinite) : timestamps,
            memorySampleCount = isHeapScope ? heapScope.percents.length : samples.length;

        return {
            serviceKey,
            serviceClass,
            serviceClassDeclared  : declared,
            appliedMemoryThreshold: resolveMemorySaturationThreshold(serviceClass, config),
            observedWindowMs      : measureTimestampSpan(timestamps),
            // The MEMORY window, matching `appliedMemoryThreshold` above: this projection describes
            // the memory classification, so reporting the shared diagnosis clock would pair a memory
            // threshold with a floor memory is not evaluated against.
            requiredWindowMs: config.memorySaturationWindowMs,
            sampleCount     : samples.length,
            // Distinguishes an under-length span from an under-stamped one: the two read identically
            // in `observedWindowMs`, and collapsing them is how a dead window hides behind a short one.
            stampCoverage: calculateStampCoverage(timestamps.length, samples.length),
            // WHICH memory this projection describes, published for the same reason the saturation
            // fact publishes it: `heap` and `container` are different denominators that both read as
            // a memory percent, and `unavailable` is neither — it is the state in which no memory
            // verdict, including a reassuring one, may be derived at all.
            memoryScope           : heapScope.scope,
            // The span on memory's own clock, and the coverage backing it. A consumer proving that a
            // service is BELOW its ceiling needs both: an unspanned or partially stamped memory
            // window means the question was not answered, which is not the same as answering "fine".
            memoryObservedWindowMs: measureTimestampSpan(memoryTimestamps),
            memoryStampCoverage   : calculateStampCoverage(memoryTimestamps.length, memorySampleCount)
        };
    }

    /**
     * Emits one diagnosis decision from bounded service observations.
     *
     * @param {Object} options
     * @param {String} options.serviceKey Allowlisted deployment service key.
     * @param {Object|null} [options.inspect=null] Docker inspect payload.
     * @param {Object|null} [options.stats=null] Docker stats payload.
     * @param {Object[]|null} [options.statsSamples=null] Docker stats samples spanning the window.
     * @param {Object|null} [options.endpointProbe=null] Direct service probe result.
     * @param {Object|null} [options.configCheck=null] Config correctness result.
     * @param {Object|null} [options.ollamaEvalAttribution=null] Native Ollama eval attribution.
     * @param {Object|null} [options.providerResidency=null] Active-provider residency observation.
     * @param {Object|null} [options.providerActivity=null] Bounded provider-work projection.
     * @param {Boolean} [options.providerResidencyEligible=false] Whether the bridge's configured
     *     provider-service roster selected this Compose service for observation.
     * @param {String|null} [options.runtimeContainerId=null] Inspect/stats proof identity.
     * @param {Number} [options.observedAt] Epoch milliseconds for the observation.
     * @returns {Object} Diagnosis decision with advisory facts and optional diagnosis event.
     */
    diagnose({
        serviceKey,
        inspect = null,
        stats = null,
        statsSamples = null,
        endpointProbe = null,
        configCheck = null,
        ollamaEvalAttribution = null,
        providerResidency = null,
        providerActivity = null,
        providerLaneShape = null,
        providerModelIdentity = null,
        providerResidencyEligible = false,
        runtimeContainerId = null,
        churnBaseline = null,
        inspectReadFailed = false,
        plannedRestarts = 0,
        // Summarized ONCE by the bridge from the same `Config.Cmd` and the same allowlisted log
        // read it already performs — passed in rather than re-derived here, so there is exactly one
        // place that decides what "a Node service" and "the log tail" mean.
        logs = null,
        nodeCommand = null,
        declaredHeapCeilingMb = null,
        observedAt = this.now()
    } = {}) {
        this.validateServiceKey(serviceKey);

        const config = this.configValues,
              common = {serviceKey, observedAt},
              churn  = evaluateRestartChurn({
                  inspect,
                  baseline : churnBaseline,
                  observedAt,
                  plannedRestarts,
                  threshold: config.restartChurnThreshold,
                  windowMs : config.restartChurnWindowMs
              }),
              facts  = [
                  // A caller that could not READ the runtime says so explicitly. Without this, an absent
                  // inspect produces no facts and the decision reads `healthy` — the failure reported as
                  // health.
                  ...(inspectReadFailed ? [this.createAdvisoryFact({
                      ...common,
                      type   : CONTAINER_HEALTH_FACT_TYPES.runtimeReadFailed,
                      details: {operation: 'inspect'}
                  })] : []),
                  ...this.collectRestartChurnFacts({...common, churn}),
                  ...this.collectLifecycleFacts({...common, inspect, logs, nodeCommand, declaredHeapCeilingMb}),
                  ...this.collectStatsFacts({...common, stats, statsSamples, nodeCommand, inspect, runtimeContainerId}),
                  ...this.collectEndpointProbeFacts({...common, endpointProbe}),
                  ...this.collectConfigFacts({...common, configCheck}),
                  ...this.collectEvalAttributionFacts({...common, ollamaEvalAttribution}),
                  ...this.collectProviderResidencyFacts({...common, providerResidency}),
                  ...this.collectProviderModelIdentityFacts({...common, providerModelIdentity, providerResidency}),
                  ...this.collectProviderLaneShapeFacts({...common, providerLaneShape})
              ];

        facts.push(...this.collectOllamaResidualLoadFacts({
            ...common,
            inspect,
            statsSamples,
            providerActivity,
            providerResidency,
            providerResidencyEligible,
            runtimeContainerId,
            facts
        }));

        // A SUCCESSFUL probe produces no fact — `collectEndpointProbeFacts` only emits on `ok === false`
        // — so the one observation that directly contradicts a restart would otherwise never reach the
        // classifier. Passed alongside the facts rather than as a fact, because emitting one would make
        // every healthy probed service report `advisory` instead of `healthy`.
        const classification = this.classifyFacts({facts, serviceAnswering: endpointProbe?.ok === true}),
              decision       = classification
                  ? this.createDiagnosedDecision({
                      ...common,
                      facts,
                      ...classification,
                      targetIdentity      : this.resolveDiagnosisTargetIdentity({serviceKey, classification}),
                      classificationReason: classification.reason,
                      sampleWindowMs      : config.sampleWindowMs,
                      details             : {minAuthoritativeFacts: config.minAuthoritativeFacts}
                  })
                  : this.createUndiagnosedDecision({...common, facts});

        return {...decision, churnBaseline: churn.nextBaseline};
    }

    /**
     * @summary Diagnoses plane-wide Docker / data-mount disk pressure and partitions reclaimable
     * build cache from non-reclaimable images and volumes (ADR-0025 [not-ticket-ref: decision-record authority] §2.4,
     * ADR-0026 [not-ticket-ref: decision-record authority] §2.4/§2.9).
     *
     * Evaluated over a sustained window of `{statfs, df}` samples so a brief burst cannot trigger a
     * prune. When `statfs.usedPercent >= diskPressurePercent` holds across the measured window:
     * - Reclaimable build cache exceeding `buildCacheWarmFloorBytes` by at least
     *   `minReclaimableBuildCacheBytes` emits `prune-build-cache`.
     * - Pressure whose reclaimable build cache the warm floor keeps (or within the dead band above it)
     *   emits `record` naming `images` and `volumes` without acting on them — images and volumes are
     *   never pruned or deleted automatically.
     *
     * @param {Object} [options]
     * @param {String} [options.targetId='docker-engine'] Engine target identity id.
     * @param {Object|null} [options.diskSample=null] Latest `{statfs, df, observedAtMs}` sample.
     * @param {Object[]|null} [options.diskSamples=null] Window of `{statfs, df, observedAtMs}` samples.
     * @param {Boolean} [options.readFailed=false] Whether the runtime `system-df` read failed.
     * @param {Number} [options.observedAt=this.now()] Epoch milliseconds.
     * @returns {Object} Diagnosis decision envelope keyed to `{kind: 'engine', id: targetId}`.
     */
    diagnoseEngineDisk({
        targetId = 'docker-engine',
        diskSample = null,
        diskSamples = null,
        readFailed = false,
        observedAt = this.now()
    } = {}) {
        this.validateServiceKey(targetId);

        const
            targetIdentity = createRecoveryTargetIdentity({kind: 'engine', id: targetId}),
            config         = this.configValues,
            samples        = normalizeStatsSamples({stats: diskSample, statsSamples: diskSamples}),
            latestSample   = samples.at(-1) || (isObjectRecord(diskSample) ? diskSample : null),
            facts          = readFailed ? [this.createAdvisoryFact({
                type      : CONTAINER_HEALTH_FACT_TYPES.runtimeReadFailed,
                serviceKey: targetId,
                observedAt,
                details   : {operation: 'system-df'}
            })] : [],
            timestamps     = samples
                .map(sample => Number.isFinite(sample?.observedAtMs) ? sample.observedAtMs : sample?.observedAt)
                .filter(Number.isFinite),
            diskWindow     = summarizeSustainedWindow({
                values       : samples.map(sample => Number(sample?.statfs?.usedPercent)).filter(Number.isFinite),
                threshold    : config.diskPressurePercent,
                expectedCount: Math.max(config.minResourceSamples, samples.length),
                timestamps,
                minWindowMs  : config.diskPressureWindowMs
            });

        if (!diskWindow.sustained) {
            return this.createUndiagnosedDecision({serviceKey: targetId, targetIdentity, observedAt, facts});
        }

        const buildCacheWarmFloorBytes = AiConfig.orchestrator.diskPressure.buildCacheWarmFloorBytes;
        if (!Number.isFinite(buildCacheWarmFloorBytes) || buildCacheWarmFloorBytes < 0) {
            throw new TypeError(
                `ContainerHealthDiagnosisService: buildCacheWarmFloorBytes must be a finite non-negative number, received ${JSON.stringify(buildCacheWarmFloorBytes)}`
            );
        }

        const
            df            = isObjectRecord(latestSample?.df) ? latestSample.df : null,
            diskInventory = {
                statfs    : isObjectRecord(latestSample?.statfs) ? latestSample.statfs : null,
                images    : normalizeDiskBucket(df?.images),
                volumes   : normalizeDiskBucket(df?.volumes),
                buildCache: normalizeDiskBucket(df?.buildCache, true)
            },
            rawReclaimable                      = Number(diskInventory.buildCache.reclaimableBytes),
            reclaimableBuildCacheBytes          = Number.isFinite(rawReclaimable) ? Math.max(0, Math.trunc(rawReclaimable)) : 0,
            reclaimableAboveWarmFloorBytes      = Math.max(0, reclaimableBuildCacheBytes - buildCacheWarmFloorBytes),
            reclaimableBuildCacheAboveFloor     = reclaimableAboveWarmFloorBytes >= config.minReclaimableBuildCacheBytes,
            [actionClass, classificationReason] = reclaimableBuildCacheAboveFloor
                ? [CONTAINER_HEALTH_ACTION_CLASSES.pruneBuildCache, 'engine-disk-pressure-build-cache-reclaimable']
                : [CONTAINER_HEALTH_ACTION_CLASSES.record, 'engine-disk-pressure-no-reclaimable-build-cache'],
            diskBudget                      = {
                reclaimableBuildCacheBytes,
                buildCacheWarmFloorBytes,
                reclaimableAboveWarmFloorBytes,
                minReclaimableBuildCacheBytes: config.minReclaimableBuildCacheBytes
            },
            diskFact                        = this.createCriticalFact({
                type      : CONTAINER_HEALTH_FACT_TYPES.diskPressure,
                serviceKey: targetId,
                observedAt,
                details   : {
                    ...buildSustainedWindowDetails({
                        metric          : 'disk',
                        threshold       : config.diskPressurePercent,
                        sampleCount     : samples.length,
                        window          : diskWindow,
                        requiredWindowMs: config.diskPressureWindowMs
                    }),
                    targetIdentity,
                    ...diskBudget,
                    reclaimableBuildCacheAboveFloor,
                    ...diskInventory
                }
            });

        facts.push(diskFact);

        return this.createDiagnosedDecision({
            serviceKey    : targetId,
            targetIdentity,
            observedAt,
            facts,
            recoveryClass : 'exhaustion',
            confidence    : 0.9,
            evidenceFacts : [diskFact],
            actionClass,
            classificationReason,
            sampleWindowMs: config.diskPressureWindowMs,
            details       : {minResourceSamples: config.minResourceSamples, ...diskBudget, ...diskInventory}
        });
    }

    /**
     * Collects the restart-churn fact.
     *
     * @summary Deliberately **non-authoritative**, following the precedent
     * ADR-0025 [not-ticket-ref: decision-record authority] §2.4 sets for the data-integrity
     * coverage-drift fact: *"a record is non-authoritative: the multi-fact requirement gates
     * authoritative actions, not records."*
     *
     * Non-authoritative is load-bearing here rather than merely conventional. `countAuthoritativeFacts`
     * counts every authoritative fact regardless of type, and `hasAuthoritativeEvidence` admits a
     * lifecycle-crash classification at `minAuthoritativeFacts`. An authoritative churn fact could
     * therefore combine with one `container-unhealthy` fact to reach that threshold and classify a
     * *churning* container as a crash needing a **restart** — which is the one action already proven
     * ineffective on it.
     *
     * @param {Object} options
     * @param {String} options.serviceKey
     * @param {Object} options.churn From {@link evaluateRestartChurn}.
     * @param {Number} options.observedAt
     * @returns {Object[]}
     */
    collectRestartChurnFacts({serviceKey, churn, observedAt}) {
        if (!churn?.churning) return [];

        return [this.createFact({
            type         : CONTAINER_HEALTH_FACT_TYPES.restartChurn,
            serviceKey,
            observedAt,
            severity     : this.configValues.restartChurnSeverity,
            authoritative: false,
            details      : {
                unplannedRestarts: churn.unplannedRestarts,
                elapsedMs        : churn.elapsedMs,
                windowMs         : this.configValues.restartChurnWindowMs,
                threshold        : this.configValues.restartChurnThreshold
            }
        })];
    }

    /**
     * Collects runtime observations through the existing read-observe envelope, then diagnoses.
     *
     * @param {Object} options
     * @param {String} options.serviceKey Allowlisted deployment service key.
     * @param {Object} options.runtimeAccessService DeploymentRuntimeAccessService-like reader.
     * @param {Function|null} [options.endpointProbeFn=null] Optional direct probe callback.
     * @param {Function|null} [options.configCheckFn=null] Optional config-check callback.
     * @param {Object|null} [options.ollamaEvalAttribution=null] Optional eval attribution payload.
     * @param {Object|null} [options.providerResidency=null] Optional active-provider residency observation.
     * @param {Object[]|null} [options.statsSamples=null] Optional stats samples spanning the window.
     * @param {Number} [options.observedAt] Epoch milliseconds for the observation.
     * @returns {Promise<Object>} Diagnosis decision.
     */
    async collectAndDiagnose({
        serviceKey,
        runtimeAccessService,
        endpointProbeFn = null,
        configCheckFn = null,
        ollamaEvalAttribution = null,
        providerResidency = null,
        providerModelIdentity = null,
        statsSamples = null,
        observedAt = this.now()
    } = {}) {
        this.validateServiceKey(serviceKey);

        const runtimeFacts = [];
        let   inspect      = null,
            stats   = null;

        try {
            inspect = (await runtimeAccessService.readObserve({serviceKey, operation: 'inspect'})).data;
            stats   = (await runtimeAccessService.readObserve({serviceKey, operation: 'stats'})).data;
        } catch (error) {
            runtimeFacts.push(this.createAdvisoryFact({
                type   : CONTAINER_HEALTH_FACT_TYPES.runtimeReadFailed,
                serviceKey,
                observedAt,
                details: {message: error.message}
            }));
        }

        const endpointProbe = typeof endpointProbeFn === 'function' ? await endpointProbeFn({serviceKey, observedAt}) : null,
              configCheck   = typeof configCheckFn === 'function' ? await configCheckFn({serviceKey, observedAt}) : null,
              decision      = this.diagnose({
                  serviceKey,
                  inspect,
                  stats,
                  statsSamples,
                  endpointProbe,
                  configCheck,
                  ollamaEvalAttribution,
                  providerResidency,
                  providerModelIdentity,
                  observedAt
              });

        decision.facts.unshift(...runtimeFacts);
        if (!decision.diagnosis && runtimeFacts.length > 0) {
            decision.status = 'advisory';
        }

        return decision;
    }

    /**
     * Collects container lifecycle facts from Docker inspect data.
     * @param {Object} options
     * @param {Object|null} [options.logs=null] Bounded log summary, for heap attribution.
     * @param {Boolean|null} [options.nodeCommand=null] Whether `Config.Cmd` invoked Node.
     * @param {Number|null} [options.declaredHeapCeilingMb=null] Declared ceiling, when observable.
 * @param {Boolean|null} [options.oomKilled=null] Whether the kernel reclaimed the container.
     * @returns {Object[]}
     */
    collectLifecycleFacts({serviceKey, inspect, observedAt, logs = null, nodeCommand = null, declaredHeapCeilingMb = null}) {
        if (!isObjectRecord(inspect)) return [];

        const
            state       = inspect.State || {},
            status      = toSafeString(state.Status),
            healthState = toSafeString(state.Health?.Status),
            facts       = [];

        if (status && !RUNNING_STATES.has(status)) {
            const oomKilled = toSafeBoolean(state.OOMKilled),
                  heap      = classifyHeapExhaustion({logs, nodeCommand, declaredHeapCeilingMb, oomKilled});

            facts.push(this.createCriticalFact({
                type   : CONTAINER_HEALTH_FACT_TYPES.containerDown,
                serviceKey,
                observedAt,
                details: {
                    status,
                    exitCode: toSafeNumber(state.ExitCode),
                    error   : toSafeString(state.Error),
                    // RAW EVIDENCE, not attribution inputs. Both are worth recording — a cgroup kill
                    // and a self-abort are different failures — but neither says *heap*, and the
                    // exit code's value is not even stable across base images.
                    oomKilled,
                    // The attribution, with its own limits attached. `unavailableReason` is what
                    // keeps a disabled log channel distinguishable from a non-heap death.
                    ...heap
                }
            }));
        }

        if (healthState && healthState !== 'healthy') {
            facts.push(this.createFact({
                type         : CONTAINER_HEALTH_FACT_TYPES.containerUnhealthy,
                serviceKey,
                observedAt,
                severity     : healthState === 'unhealthy' ? 'critical' : 'warning',
                authoritative: healthState === 'unhealthy',
                details      : {healthState}
            }));
        }

        return facts;
    }

    /**
     * @summary Collects CPU and memory saturation facts from Docker stats and proved `inspect` bounds,
     * attaching proved cgroup `memoryLimitBytes` and store `ceilingMaxBytes` on container-scoped facts.
     *
     * CPU is read against the container's quota (`HostConfig.NanoCpus`), and the quota's own throttling
     * counters become a fact of their own. Inspect and stats are separate reads, and a recreate between
     * them lands them on different containers, so both `cpuQuota` and `memoryLimitBytes` require the
     * proved identity every sample shares (`runtimeContainerId`).
     * @param {Object} options
     * @param {Object|null} [options.inspect=null] Docker inspect payload, for CPU quota and cgroup memory limit.
     * @param {String|null} [options.runtimeContainerId=null] Inspect/stats proof identity.
     * @returns {Object[]}
     */
    collectStatsFacts({serviceKey, stats, statsSamples, observedAt, nodeCommand = null, inspect = null, runtimeContainerId = null}) {
        const config  = this.configValues,
              samples = normalizeStatsSamples({stats, statsSamples});

        if (samples.length < config.minResourceSamples) return [];

        const
            proved = hasProvedContainerIncarnation(samples, runtimeContainerId),
            facts  = [],
            // A store crosses its ceiling by growing, so it needs the earlier threshold: see
            // `storeMemorySaturationPercent`. CPU keeps the single threshold — compute pressure is
            // not monotonic in stored data, so a store has no special claim on it.
            serviceClassification = classifyServiceKey(serviceKey),
            memoryThreshold       = resolveMemorySaturationThreshold(serviceClassification.serviceClass, config),
            // Against the quota where one is set: a percent counts cores, so without it one busy core of
            // a four-CPU container reads as saturated and a one-CPU container at its cap reads as 100.
            cpuQuota        = proved ? resolveCpuQuota(inspect) : null,
            cpuPercents     = samples.map(calculateDockerCpuPercent).filter(Number.isFinite).map(percent => cpuQuota ? percent / cpuQuota : percent),
            // A Node service's memory saturation is measured against its own heap, never against the
            // container. `heapScope` decides which numerator is legitimate for this service and
            // whether one is available at all; see `resolveMemorySaturationScope`.
            heapScope       = resolveMemorySaturationScope({samples, nodeCommand}),
            isHeapScope     = heapScope.scope === MEMORY_SATURATION_SCOPES.heap,
            memoryPercents  = isHeapScope
                ? heapScope.percents
                : samples.map(calculateDockerMemoryPercent).filter(Number.isFinite),
            // Per-sample observation times, stamped by `rememberStatsSample` when each sample was
            // taken. The window is now MEASURED from these rather than asserted from config, so
            // back-to-back samples cannot satisfy a sustained-window claim.
            timestamps      = samples.map(sample => sample?.observedAtMs).filter(Number.isFinite),
            // The heap window is measured from the SUBJECT's own observation times, never from the
            // Docker polls that read them. Those two clocks tick independently: the poll advances
            // every collection, while a stopped reporter's stamp does not move at all. Measuring the
            // span from the observer's clock let one stale record, re-read twice, assert a sustained
            // window nothing had sustained. CPU keeps the Docker stamps, which are its true subject.
            memoryTimestamps = isHeapScope ? heapScope.timestamps : timestamps,
            // TWO windows, deliberately. CPU keeps the shared diagnosis clock; memory reads its own.
            // They were briefly one value, which meant configuring a longer memory window also
            // retimed CPU saturation, the cold-start gate and three provider-activity freshness
            // bounds — a metric-named leaf mutating clocks belonging to other metrics.
            minWindowMs      = config.sampleWindowMs,
            memWindowMs      = config.memorySaturationWindowMs,
            cpuWindow        = summarizeSustainedWindow({values: cpuPercents, threshold: config.cpuSaturationPercent, expectedCount: samples.length, timestamps, minWindowMs}),
            memoryWindow     = summarizeSustainedWindow({values: memoryPercents, threshold: memoryThreshold, expectedCount: samples.length, timestamps: memoryTimestamps, minWindowMs: memWindowMs});

        if (cpuWindow.sustained) {
            // Whether this container's ratio may speak for THIS service. See the shared subject rule
            // beside `MEMORY_SATURATION_SCOPES`: a cgroup total aggregates PID 1 plus every fork, so
            // a Node service running a scheduled child presents as the service saturating. The number
            // stays reported; only its AUTHORITY is withdrawn, because `authoritative: false` cannot
            // reach `minAuthoritativeFacts` and therefore licenses no action.
            const cpuScope = resolveCpuSaturationScope({nodeCommand});

            facts.push(this.createFact({
                type         : CONTAINER_HEALTH_FACT_TYPES.resourceSaturation,
                serviceKey,
                observedAt,
                severity     : 'critical',
                authoritative: cpuScope.authoritative,
                details      : {
                    ...buildSustainedWindowDetails({
                        metric          : 'cpu',
                        threshold       : config.cpuSaturationPercent,
                        sampleCount     : samples.length,
                        window          : cpuWindow,
                        requiredWindowMs: minWindowMs
                    }),
                    // The subject the percent describes, published for the same reason the memory
                    // fact publishes its scope: two different quantities both read as "cpu 98%", and
                    // a consumer cannot re-derive which one it was handed.
                    scope                   : cpuScope.scope,
                    subjectUnavailableReason: cpuScope.reason,
                    quotaCpus               : cpuQuota
                }
            }));
        }

        // The quota's own verdict. A throttled period is one in which the service wanted CPU and the
        // scheduler refused it, so the ratio needs no threshold on a percent and no cgroup read: Docker
        // reports the counters in every sample. Non-authoritative, like restart churn: it records what
        // the service is being denied and licenses no action (the classifier's last branch). Only a
        // proved quota makes it "starved at its quota".
        const throttling = summarizeCpuThrottling(samples);

        if (cpuQuota && throttling.measured && throttling.observedWindowMs >= minWindowMs && throttling.ratio >= config.cpuThrottledRatio) {
            facts.push(this.createAdvisoryFact({
                type   : CONTAINER_HEALTH_FACT_TYPES.cpuThrottling,
                serviceKey,
                observedAt,
                details: {
                    metric          : 'cpu',
                    quotaCpus       : cpuQuota,
                    throttledRatio  : throttling.ratio,
                    throttledPeriods: throttling.throttledPeriods,
                    periods         : throttling.periods,
                    throttledTimeMs : throttling.throttledTimeMs,
                    threshold       : config.cpuThrottledRatio,
                    observedWindowMs: throttling.observedWindowMs,
                    requiredWindowMs: minWindowMs
                }
            }));
        }

        // Fail closed rather than fall back. A Node service whose heap the channel cannot report gets
        // NO memory-saturation fact, because the only remaining numerator is the cross-scope one this
        // slice exists to remove — and an inverted signal is worse than a missing one: it protects a
        // service with a large native footprint and stays silent for the lean service that is
        // actually about to exhaust its old space. The death itself remains attributable at n=1 from
        // the heap-limit log line, which needs no ratio.
        //
        // **The silence is announced, and that half is not optional.** `diagnose()` publishes
        // `status: facts.length > 0 ? 'advisory' : 'healthy'`, so a Node service with no heap reading
        // and no other facts would otherwise report **`healthy`** — green on precisely the axis that
        // just stopped being measured. Failing closed on the numerator would have become failing OPEN
        // on the envelope, which is the more dangerous of the two and is easy to miss because the
        // numerator decision is so obviously right. (@neo-opus-grace caught this on review of the
        // surface-overlap ping; the fix is hers.)
        //
        // The shape is lifted from `runtimeReadFailed` above rather than invented: `warning` +
        // `authoritative: false` cannot reach `minAuthoritativeFacts`, licenses no action, and cannot
        // be computed from a cross-scope pair — so AC-1 stands untouched — while a single fact is
        // enough to flip the envelope from `healthy` to `advisory`. It reports an absent measurement,
        // never a state of the heap.
        if (heapScope.scope === MEMORY_SATURATION_SCOPES.unavailable) {
            facts.push(this.createAdvisoryFact({
                type   : CONTAINER_HEALTH_FACT_TYPES.heapObservationUnavailable,
                serviceKey,
                observedAt,
                details: {
                    metric           : 'memory',
                    // WHY the axis is unmeasured. `not-deployed` is the live case today and reads very
                    // differently from `stale` or `identity-mismatch`, so collapsing them would hide
                    // which repair is owed.
                    unavailableReason: heapScope.unavailableReason,
                    sampleCount      : samples.length
                }
            }));

            return facts;
        }

        if (memoryWindow.sustained) {
            const containerMemoryLimitBytes = isHeapScope ? null : resolveContainerMemoryLimitBytes({inspect, proved}),
                  ceilingMaxBytes           = isHeapScope ? null : resolveStoreMemoryCeilingMaxBytes(serviceKey);

            facts.push(this.createCriticalFact({
                type   : CONTAINER_HEALTH_FACT_TYPES.memorySaturation,
                serviceKey,
                observedAt,
                details: {
                    ...buildSustainedWindowDetails({
                        metric          : 'memory',
                        // The threshold ACTUALLY applied, not the transient default — a store trips at
                        // `storeMemorySaturationPercent`, and reporting the other number would put a
                        // falsehood inside the evidence a heal decision is made from.
                        threshold  : memoryThreshold,
                        sampleCount: samples.length,
                        window     : memoryWindow,
                        // Memory's own window — the one actually enforced above. Stamping the shared
                        // clock here would report a floor this fact was never tested against, which is
                        // the defect the neighbouring `observedWindowMs` comment exists to prevent, one
                        // field over.
                        requiredWindowMs: memWindowMs
                    }),
                    // The class the threshold came from, and whether it was DECLARED. An unrostered
                    // key still defaults to transient, but recording the guess keeps it out of the
                    // silent path: "unlisted" used to be indistinguishable from "classified".
                    serviceClass        : serviceClassification.serviceClass,
                    serviceClassDeclared: serviceClassification.declared,
                    // WHICH memory this percent describes. Without it the fact is ambiguous between
                    // two different denominators, and a consumer comparing facts across services —
                    // or across this change — would be comparing unlike quantities while both read
                    // as "memory 91%".
                    memoryScope         : heapScope.scope,
                    ...(containerMemoryLimitBytes !== null ? {memoryLimitBytes: containerMemoryLimitBytes} : {}),
                    ...(ceilingMaxBytes !== null ? {ceilingMaxBytes} : {})
                }
            }));
        }

        return facts;
    }

    /**
     * Collects advisory direct-probe facts.
     *
     * When `endpointProbe` declares `probeDisposition: 'intervention'`, its failure cannot
     * silently corroborate `hasAuthoritativeEvidence` unless `acknowledgeIntervention: true` is
     * supplied, and `details` records the disposition and effect at the consuming seam.
     * @param {Object} options
     * @returns {Object[]}
     */
    collectEndpointProbeFacts({serviceKey, endpointProbe, observedAt}) {
        if (!isObjectRecord(endpointProbe) || endpointProbe.ok !== false) return [];

        const probeAuthority = resolveConsumedProbeAuthority({
            probe               : endpointProbe,
            defaultAuthoritative: false
        });

        return [this.createAdvisoryFact({
            type   : CONTAINER_HEALTH_FACT_TYPES.endpointProbeFailed,
            serviceKey,
            observedAt,
            details: {
                name   : toSafeString(endpointProbe.name, 'endpoint-probe'),
                message: toSafeString(endpointProbe.message),
                ...probeAuthority.details
            }
        })];
    }

    /**
     * Collects config-correctness facts.
     * @param {Object} options
     * @returns {Object[]}
     */
    collectConfigFacts({serviceKey, configCheck, observedAt}) {
        if (!isObjectRecord(configCheck) || configCheck.ok !== false) return [];

        return [this.createCriticalFact({
            type   : CONTAINER_HEALTH_FACT_TYPES.configDrift,
            serviceKey,
            observedAt,
            details: {
                key     : toSafeString(configCheck.key),
                expected: toSafeScalar(configCheck.expected),
                actual  : toSafeScalar(configCheck.actual),
                message : toSafeString(configCheck.message)
            }
        })];
    }

    /**
     * Collects Ollama contention facts from provider readiness attribution.
     * @param {Object} options
     * @returns {Object[]}
     */
    collectEvalAttributionFacts({serviceKey, ollamaEvalAttribution, observedAt}) {
        if (!isObjectRecord(ollamaEvalAttribution)) return [];

        const stuckModels = Array.isArray(ollamaEvalAttribution.stuckModels)
            ? ollamaEvalAttribution.stuckModels
            : [];
        if (stuckModels.length === 0) return [];

        return [this.createAdvisoryFact({
            type   : CONTAINER_HEALTH_FACT_TYPES.evalContention,
            serviceKey,
            observedAt,
            details: {
                primaryRole : ollamaEvalAttribution.primaryRole?.role || null,
                primaryModel: ollamaEvalAttribution.primaryLoad?.model || null,
                stuckModels : stuckModels.map(model => ({
                    model          : model.model || null,
                    role           : model.role || null,
                    tokensPerSecond: toSafeNumber(model.tokensPerSecond)
                }))
            }
        })];
    }

    /**
     * @summary Turns the one-shot provider-lane shape receipt into a health fact.
     *
     * Emits ONLY on a degraded verdict. The two silent cases are deliberate and are not the same
     * thing as healthy:
     *
     * - **not observable** — the engine could not be read. Nothing was measured, so a fact here would
     *   assert a divergence nobody witnessed. The receipt still reaches the snapshot carrying its
     *   `unobservable` reason, which is where "we could not tell" belongs.
     * - **not declared** — the deployment stated no intent for the declared arm to check. The
     *   safe-band floor has already run inside the classifier and would have set `degraded` on its
     *   own, so silence here means the lane cleared the floor, never that the check was skipped.
     *
     * `authoritative: false` because this is a boot reading republished on every snapshot: it is
     * evidence about how the lane was shaped at start, not a live statement about this instant, and
     * an actuator must not restart a container on its age.
     *
     * @param {Object} options
     * @param {String} options.serviceKey Compose service key.
     * @param {Object|null} options.providerLaneShape Receipt from the deployment-state bridge.
     * @param {Number} options.observedAt Epoch ms.
     * @returns {Object[]}
     */
    collectProviderLaneShapeFacts({serviceKey, providerLaneShape, observedAt}) {
        if (!providerLaneShape || providerLaneShape.degraded !== true) return [];

        return [this.createAdvisoryFact({
            type   : CONTAINER_HEALTH_FACT_TYPES.providerLaneShape,
            serviceKey,
            observedAt,
            // Both numbers on every reason, because the actionable surface is whichever one is wrong:
            // an undersized engine and a stale declaration produce the same verdict and need opposite
            // fixes.
            details: {
                reasons                     : toSafeArray(providerLaneShape.reasons),
                declaration                 : providerLaneShape.declaration ?? null,
                observedParallelism         : toSafeNumber(providerLaneShape.observed?.parallelism),
                observedContextTokensPerSlot: toSafeNumber(providerLaneShape.observed?.contextTokensPerSlot),
                declaredParallelSlots       : toSafeNumber(providerLaneShape.declared?.parallelSlots),
                declaredContextTokensPerSlot: toSafeNumber(providerLaneShape.declared?.contextTokensPerSlot),
                safeProcessingLimitTokens   : toSafeNumber(providerLaneShape.safeProcessingLimitTokens),
                host                        : toSafeString(providerLaneShape.host)
            }
        })];
    }

    /**
     * @summary Collects active-provider residency facts and enforces probe-disposition authority gating.
     *
     * Diagnostics own normalization only: callers supply LMS, Ollama, or future-provider facts;
     * recovery later routes by the typed target identity.
     *
     * A `providerResidency` input declared `probeDisposition: 'intervention'` cannot silently back
     * an `authoritative: true` fact (or license `warm-provider` / `restart`) unless
     * `acknowledgeIntervention: true` is supplied, and its disposition/effect is always visible on
     * `fact.details`.
     *
     * @param {Object} options
     * @returns {Object[]}
     */
    collectProviderResidencyFacts({serviceKey, providerResidency, observedAt}) {
        if (!isObjectRecord(providerResidency)) return [];

        const reasonCode = this.getProviderResidencyReasonCode(providerResidency);
        if (!reasonCode) return [];

        const probeAuthority = resolveConsumedProbeAuthority({
                  probe               : providerResidency,
                  defaultAuthoritative: !NON_AUTHORITATIVE_RESIDENCY_REASONS.includes(reasonCode)
              }),
              rawInsufficient          = Array.isArray(providerResidency.insufficientLoadedModels)
                  ? providerResidency.insufficientLoadedModels.filter(isObjectRecord)
                  : [],
              firstInsufficient        = rawInsufficient[0] || null,
              insufficientLoadedModels = rawInsufficient.map(item => ({
                  model                : toSafeString(item.model),
                  contextLength        : toSafeNumber(item.contextLength),
                  requiredContextLength: toSafeNumber(item.requiredContextLength),
                  parallel             : toSafeNumber(item.parallel),
                  requiredParallel     : toSafeNumber(item.requiredParallel)
              })),
              wrongResidentDetails     = reasonCode === 'wrong-resident' ? {
                  configuredModel: firstSafeString(
                      providerResidency.configuredModel,
                      firstInsufficient?.model,
                      providerResidency.embeddingModel,
                      providerResidency.model
                  ),
                  observedModel: firstSafeString(
                      providerResidency.observedModel,
                      firstInsufficient?.observed?.id,
                      firstInsufficient?.model
                  ) ?? (toSafeArray(providerResidency.availableModels)[0] ?? null),
                  source: toSafeString(providerResidency.source, 'readiness-shape'),
                  insufficientLoadedModels
              } : {};

        return [this.createFact({
            type         : CONTAINER_HEALTH_FACT_TYPES.providerResidency,
            serviceKey,
            observedAt,
            severity     : WARNING_RESIDENCY_REASONS.includes(reasonCode) ? 'warning' : 'critical',
            authoritative: probeAuthority.authoritative,
            details      : {
                provider                 : toSafeString(providerResidency.provider),
                host                     : toSafeString(providerResidency.host),
                model                    : toSafeString(providerResidency.model),
                embeddingModel           : toSafeString(providerResidency.embeddingModel),
                message                  : firstSafeString(providerResidency.message, providerResidency.operatorDiagnostic?.summary),
                reasonCode,
                ready                    : toSafeBoolean(providerResidency.ready),
                degraded                 : toSafeBoolean(providerResidency.degraded),
                targetIdentity           : this.readProviderTargetIdentity(providerResidency.targetIdentity),
                requiredModels           : toSafeArray(providerResidency.requiredModels),
                availableModels          : toSafeArray(providerResidency.availableModels),
                missingModels            : toSafeArray(providerResidency.missingModels),
                insufficientContextModels: toSafeArray(providerResidency.insufficientContextModels),
                extraModels              : toSafeArray(providerResidency.extraModels),
                failedModels             : toSafeArray(providerResidency.failedModels),
                loadedContexts           : toSafeObject(providerResidency.loadedContexts),
                observedRequiredCount    : toSafeNumber(providerResidency.observedRequiredCount),
                requiredResidentModels   : toSafeNumber(providerResidency.requiredResidentModels),
                residentButNotServing    : providerResidency.residentButNotServing === true,
                ...wrongResidentDetails,
                ...probeAuthority.details
            }
        })];
    }

    /**
     * @summary Emits a recoverable `wrong-resident` residency fact when the OpenAI-compatible
     * model-identity probe observes a served model list that omits the configured model.
     *
     * @param {Object} options
     * @param {String} options.serviceKey Deployment service key.
     * @param {Object|null} options.providerModelIdentity Bridge model-identity observation.
     * @param {Object|null} [options.providerResidency=null] Adjacent residency observation, if any.
     * @param {Number} options.observedAt Observation timestamp.
     * @returns {Object[]}
     */
    collectProviderModelIdentityFacts({serviceKey, providerModelIdentity, providerResidency = null, observedAt}) {
        if (!isObjectRecord(providerModelIdentity) || providerModelIdentity.state !== 'mismatch') {
            return [];
        }

        const servedModelIds = toSafeArray(providerModelIdentity.servedModelIds);

        return [this.createCriticalFact({
            type    : CONTAINER_HEALTH_FACT_TYPES.providerResidency,
            idSuffix: 'identity-probe',
            serviceKey,
            observedAt,
            details : {
                provider       : toSafeString(providerModelIdentity.provider, 'openAiCompatible'),
                host           : toSafeString(providerModelIdentity.host),
                configuredModel: toSafeString(providerModelIdentity.configuredModel),
                observedModel  : toSafeString(providerModelIdentity.observedModel) ?? (servedModelIds[0] ?? null),
                servedModelIds,
                availableModels: servedModelIds,
                source         : 'identity-probe',
                reasonCode     : 'wrong-resident',
                ready          : false,
                degraded       : true,
                message        : toSafeString(providerModelIdentity.reason),
                targetIdentity : this.readProviderTargetIdentity(
                    providerModelIdentity.targetIdentity || providerResidency?.targetIdentity
                )
            }
        })];
    }

    /**
     * @summary Wraps {@link evaluateOllamaResidualLoad} as a container-health fact using this service's
     * active config clock and reactive `ollamaHostReader_` seam.
     * @param {Object} options Passive CPU, inspect, residency, and provider-activity inputs.
     * @returns {Object[]}
     */
    collectOllamaResidualLoadFacts(options) {
        const {serviceKey, providerResidency, observedAt, facts} = options,
              cpuFact                                            = facts.find(fact =>
                  fact.type === CONTAINER_HEALTH_FACT_TYPES.resourceSaturation &&
                  fact.details?.metric === 'cpu'
              );

        if (!cpuFact) return [];

        const verdict = evaluateOllamaResidualLoad({
            ...options,
            cpuFactId     : cpuFact.id,
            sampleWindowMs: this.configValues.sampleWindowMs,
            configuredHost: this.ollamaHostReader?.(),
            targetIdentity: this.readProviderTargetIdentity(providerResidency?.targetIdentity)
        });

        return verdict ? [this.createFact({
            type         : CONTAINER_HEALTH_FACT_TYPES.ollamaResidualLoad,
            serviceKey,
            observedAt,
            severity     : verdict.severity,
            authoritative: verdict.authoritative,
            details      : verdict.details
        })] : [];
    }

    /**
     * @summary Classifies collected facts into the recovery diagnosis contract, routing store memory
     * saturation below the registry cap (or with unknown cgroup limit) to `raise-ceiling`
     * (`store-ceiling-exhaustion`) and proved at-cap stores (`memoryLimitBytes >= ceilingMaxBytes`)
     * to `record` (`store-ceiling-at-cap`).
     * @param {Object} options
     * @returns {Object|null}
     */
    classifyFacts({facts, serviceAnswering = false}) {
        const
            FACT       = CONTAINER_HEALTH_FACT_TYPES,
            ACTION     = CONTAINER_HEALTH_ACTION_CLASSES,
            classifyIf = (predicate, recoveryClass, actionClass, confidence, reason, optionsFn) => {
                const matched = facts.filter(predicate);
                return matched.length > 0
                    ? this.buildClassification(facts, matched, recoveryClass, actionClass, confidence, reason, optionsFn?.(matched))
                    : null;
            };

        const preLifecycle =
            classifyIf(
                fact => fact.type === FACT.ollamaResidualLoad && fact.authoritative === true && fact.details?.reasonCode === 'sustained-unexplained-ollama-load',
                'exhaustion', ACTION.restart, 0.95, 'ollama-residual-load-restart',
                matched => ({targetIdentity: matched[0].details.targetIdentity})
            ) ||
            classifyIf(
                fact => this.isProviderRoleResidencyRecoverable(fact),
                'provider-role-residency', ACTION.warmProvider, 0.85, 'provider-role-residency-warm',
                matched => ({includeContext: false, targetIdentity: this.resolveProviderFactTargetIdentity(matched[0])})
            ) ||
            classifyIf(
                fact => fact.type === FACT.configDrift || this.isProviderResidencyConfigDrift(fact),
                'config-drift', ACTION.warmProvider, 0.95, 'config-drift-reconfigure',
                matched => ({includeContext: false, targetIdentity: this.resolveProviderFactTargetIdentity(matched.find(fact => fact.type === FACT.providerResidency))})
            ) ||
            classifyIf(
                fact => this.isProviderResidentButNotServing(fact),
                'crash', ACTION.restart, 0.85, 'provider-resident-not-serving',
                matched => ({targetIdentity: this.resolveProviderFactTargetIdentity(matched[0])})
            );

        if (preLifecycle) return preLifecycle;

        const
            lifecycleFacts = facts.filter(fact => fact.type === FACT.containerDown || fact.type === FACT.containerUnhealthy),
            downFacts      = lifecycleFacts.filter(fact => fact.type === FACT.containerDown);

        // DELIBERATELY unchanged, and the reason is worth stating because an earlier revision of this
        // change got it wrong. A container the runtime marks `unhealthy` looks like a debounced verdict
        // — the runtime only sets it after `retries` consecutive failures — and it is tempting to treat
        // that as sufficient on its own. It is not. Debouncing answers NOISE; it cannot answer
        // CONTRADICTION, because repeated evaluations of one probe are still one evidence channel, and
        // the channel itself can be measuring the wrong thing.
        // ADR-0025 [not-ticket-ref: decision-record authority] §2.1 names the live instance: a
        // provider-dependent canary false-fails while the service still answers and persists, so
        // restarting it is a self-inflicted outage. §2.4 therefore requires the PAIR — a
        // `container-unhealthy` state plus a failed DIRECT endpoint probe — and
        // `hasAuthoritativeEvidence` already admits exactly that pair.
        //
        // The pair was unreachable in production for one reason only: nothing supplied `endpointProbe`.
        // That was a missing PRODUCER, never a floor that was too strict, and the repair belongs
        // upstream at the producer rather than here.
        // `serviceAnswering` VETOES the unhealthy-based restart, and it must veto the corroborated
        // branch too — not only the single-fact one. `hasAuthoritativeEvidence`'s first arm admits ANY
        // two authoritative facts, so `container-unhealthy` + a sustained `memory-saturation` reaches
        // restart on a service that is demonstrably serving.
        // ADR-0025 [not-ticket-ref: decision-record authority] §2.4's resource alternative is
        // narrower than that arm: it requires resource exhaustion AND *a sustained failed service
        // operation*. A direct answer is the negation of that second half, so it outranks the count.
        //
        // `downFacts` is deliberately NOT vetoed. A container the runtime reports as not running cannot
        // simultaneously be answering; if both appear, the exit is the newer and more decisive fact.
        if (downFacts.length || (!serviceAnswering && this.hasAuthoritativeEvidence(lifecycleFacts, facts))) {
            // The ACTION is unchanged and was never wrong — a stopped container is restarted either
            // way. What was missing is the CAUSE: a service that exhausted its declared V8 ceiling
            // recorded as a generic crash, so the ceiling was never implicated and the same abort
            // recurred indefinitely. That is why nothing looked broken from the outside.
            //
            // The reason narrows only on evidence that NAMES a heap — the strict fatal line on a
            // Node command. It is an attribution, not a candidate: when the log channel is open the
            // evidence is conclusive, and when it is not the reason simply stays generic rather
            // than asserting a weaker version of a claim nothing supports.
            // Only a numeric declared ceiling licenses the wording that implicates one. An
            // undeclared Node service still attributes the heap death — that population is
            // precisely where this class was first observed.
            const heapFact = downFacts.find(fact => fact.details?.heapExhaustion === true),
                  reason   = heapFact
                      ? (Number.isFinite(heapFact.details.declaredHeapCeilingMb)
                          ? 'lifecycle-crash-heap-exhaustion-declared-ceiling'
                          : 'lifecycle-crash-heap-exhaustion')
                      : 'lifecycle-crash';

            return this.buildClassification(facts, lifecycleFacts, 'crash', ACTION.restart, downFacts.length ? 0.9 : 0.8, reason);
        }

        const resourceFacts = facts.filter(fact => fact.type === FACT.resourceSaturation || fact.type === FACT.memorySaturation);
        // A store at its MEMORY ceiling is the one exhaustion case `throttle-shed` cannot serve: its
        // footprint tracks rows already persisted, so there is no arrival rate to reduce and a restart
        // frees nothing durable. Raising the ceiling is the only coherent heal, and the condition is
        // derived from the evidence's own `serviceKey` rather than a caller-supplied hint, so a
        // diagnosis cannot claim a class its facts do not support.
        //
        // Evaluated BEFORE `hasAuthoritativeEvidence` deliberately, and this is the half that made the
        // condition undiagnosable rather than merely mis-healed. That gate needs
        // `minAuthoritativeFacts` (2) corroborating facts, but a store crossing its ceiling saturates
        // memory while its CPU sits idle — measured live at `mem=81.40% cpu=0.00%` — so it produces
        // exactly ONE authoritative fact, forever. The floor suppressed the diagnosis entirely, which
        // is why a store at its ceiling never surfaced at all.
        //
        // Single-fact sufficiency is safe HERE and nowhere else: the floor exists to stop action on one
        // noisy signal, and a sustained-window ratio against a hard limit is not noisy. The window is
        // already the corroboration the second fact was standing in for, so requiring a second one asks
        // for a coincidence rather than evidence.
        //
        // Scoped to memory on purpose. CPU saturation on a store still routes through the normal
        // exhaustion path — more room for resident data does not relieve compute pressure.
        const storeMemoryFacts = resourceFacts.filter(fact =>
            fact.type === FACT.memorySaturation && fact.authoritative && isStoreBackedService(fact.serviceKey)
        );

        if (storeMemoryFacts.length > 0) {
            const atCapFact = storeMemoryFacts.find(fact =>
                Number.isFinite(fact.details?.ceilingMaxBytes) &&
                Number.isFinite(fact.details?.memoryLimitBytes) &&
                fact.details.memoryLimitBytes >= fact.details.ceilingMaxBytes
            );

            return atCapFact
                ? this.buildClassification(facts, [atCapFact], 'exhaustion', ACTION.record, 0.8, 'store-ceiling-at-cap')
                : this.buildClassification(facts, storeMemoryFacts, 'exhaustion', ACTION.raiseCeiling, 0.8, 'store-ceiling-exhaustion');
        }

        if (this.hasAuthoritativeEvidence(resourceFacts, facts)) {
            return this.buildClassification(facts, resourceFacts, 'exhaustion', ACTION.throttleShed, 0.8, 'resource-exhaustion');
        }

        return (this.countAuthoritativeFacts(facts) >= 1 &&
            classifyIf(fact => fact.type === FACT.evalContention, 'contention', ACTION.throttleShed, 0.75, 'contention-with-runtime-evidence')) ||
            // LAST on purpose. The gap this closes is that a churning container produced NO diagnosis at
            // all — a plane at 977 restarts reported `healthy` with zero facts. It is not that some other
            // class was diagnosed wrongly, so this branch only ever speaks where nothing else did, and no
            // existing classification changes shape.
            //
            // The action class is `record`, never `restart`.
            // ADR-0026 [not-ticket-ref: decision-record authority] §2.5 already hard-transitions a
            // rate-exhausted service to alarm-only; churn is that same situation occurring OUTSIDE our
            // envelope, driven by the runtime's own restart policy. Restarting a container that has
            // already restarted past the threshold is the one action its own history proves ineffective,
            // and AC-6's record-with-diagnosis is the correct terminal for a class we cannot heal.
            //
            // `ambiguous`, not a new class. `RECOVERY_CLASSES` is a frozen shared enum read by
            // seven consumers and persisted into heal-event records, and `taskOutcomeDiagnosis`
            // already established `ambiguous` as the record-never-auto-restart class for exactly
            // this reasoning: "blindly restarting a failed backup neither knows nor fixes the
            // cause." Restarting a container that has already restarted past the threshold is the
            // same move against the same logic. `crash` would be actively wrong:
            // ADR-0026 [not-ticket-ref: decision-record authority] §2.4's reactive controller maps
            // transient-crash to restart.
            classifyIf(fact => fact.type === FACT.restartChurn, 'ambiguous', ACTION.record, 0.9, 'restart-churn-recorded') ||
            // After churn, for the same reason: a service starved at its CPU quota produced no diagnosis
            // at all. `ambiguous` + `record` for churn's reasoning too — a restart adds no CPU, and the
            // lifecycle actuator admits no shed or ceiling raise for CPU, so recording is the only honest
            // terminal until one exists.
            classifyIf(fact => fact.type === FACT.cpuThrottling, 'ambiguous', ACTION.record, 0.8, 'cpu-throttling-recorded') ||
            classifyIf(
                fact => fact.type === FACT.providerResidency && fact.details?.reasonCode === 'heal-exhausted',
                'ambiguous', ACTION.record, 0.9, 'provider-heal-exhausted-recorded',
                matched => ({targetIdentity: this.resolveProviderFactTargetIdentity(matched[0])})
            );
    }

    /**
     * @summary Assembles a classification verdict with bounded evidence selection and optional target identity.
     * @param {Object[]} allFacts All collected facts.
     * @param {Object[]} primaryFacts Primary matching facts.
     * @param {String} recoveryClass Recovery classification class.
     * @param {String} actionClass Recommended action class.
     * @param {Number} confidence Confidence score.
     * @param {String} reason Machine-readable classification reason.
     * @param {Object} [options={}]
     * @param {Boolean} [options.includeContext=true] Whether to expand evidence via `selectEvidenceFacts`.
     * @param {Object|null} [options.targetIdentity] Optional typed target identity.
     * @returns {Object}
     * @protected
     */
    buildClassification(allFacts, primaryFacts, recoveryClass, actionClass, confidence, reason, options = {}) {
        const verdict = {
            recoveryClass,
            actionClass,
            confidence,
            evidenceFacts: options.includeContext === false
                ? primaryFacts
                : this.selectEvidenceFacts(allFacts, primaryFacts),
            reason
        };

        if (Object.hasOwn(options, 'targetIdentity')) {
            verdict.targetIdentity = options.targetIdentity;
        }

        return verdict;
    }

    /**
     * Checks whether an authoritative primary fact crosses a configured corroboration path.
     * @param {Object[]} primaryFacts Primary candidate facts.
     * @param {Object[]} allFacts All collected facts.
     * @returns {Boolean}
     */
    hasAuthoritativeEvidence(primaryFacts, allFacts) {
        if (!primaryFacts.some(fact => fact.authoritative)) return false;

        return this.countAuthoritativeFacts(allFacts) >= this.configValues.minAuthoritativeFacts ||
            allFacts.some(fact =>
                fact.type === CONTAINER_HEALTH_FACT_TYPES.endpointProbeFailed &&
                fact.details?.authorityWithdrawnReason === undefined
            );
    }

    /**
     * Counts authoritative non-probe facts.
     * @param {Object[]} facts Fact list.
     * @returns {Number}
     */
    countAuthoritativeFacts(facts) {
        return facts.filter(fact => fact.authoritative).length;
    }

    /**
     * Selects bounded evidence facts for a diagnosis.
     * @param {Object[]} allFacts All facts.
     * @param {Object[]} primaryFacts Primary facts.
     * @returns {Object[]}
     */
    selectEvidenceFacts(allFacts, primaryFacts) {
        const selected = new Map();

        for (const fact of [...primaryFacts, ...allFacts]) {
            selected.set(fact.id, fact);
        }

        return [...selected.values()].slice(0, 8);
    }

    /**
     * @summary Creates a non-authoritative warning fact envelope.
     * @param {Object} options
     * @returns {Object}
     * @protected
     */
    createAdvisoryFact({type, serviceKey, observedAt, details = {}}) {
        return this.createFact({type, serviceKey, observedAt, severity: 'warning', authoritative: false, details});
    }

    /**
     * @summary Creates an authoritative critical fact envelope.
     * @param {Object} options
     * @returns {Object}
     * @protected
     */
    createCriticalFact({type, idSuffix = null, serviceKey, observedAt, details = {}}) {
        return this.createFact({type, idSuffix, serviceKey, observedAt, severity: 'critical', authoritative: true, details});
    }

    /**
     * Creates a bounded fact envelope.
     * @param {Object} options
     * @returns {Object}
     */
    createFact({type, idSuffix = null, serviceKey, observedAt, severity, authoritative, details = {}}) {
        return {
            schemaVersion: 1,
            id           : `container-health-fact:${sanitizeId(serviceKey)}:${type}${idSuffix ? `:${sanitizeId(idSuffix)}` : ''}:${observedAt}`,
            type,
            serviceKey,
            observedAt,
            severity,
            authoritative,
            details
        };
    }

    /**
     * @summary Creates an undiagnosed decision envelope (`advisory` when facts exist, else `healthy`).
     * @param {Object} options
     * @returns {Object}
     * @protected
     */
    createUndiagnosedDecision({serviceKey, targetIdentity = null, observedAt, facts}) {
        return this.createDecision({
            serviceKey,
            targetIdentity,
            observedAt,
            facts,
            status: facts.length > 0 ? 'advisory' : 'healthy'
        });
    }

    /**
     * @summary Creates a diagnosed recovery event and wraps it in a decision envelope.
     * @param {Object} options
     * @returns {Object}
     * @protected
     */
    createDiagnosedDecision({
        serviceKey,
        targetIdentity = null,
        observedAt,
        facts,
        recoveryClass,
        confidence,
        evidenceFacts,
        actionClass,
        classificationReason,
        sampleWindowMs,
        details = {}
    }) {
        const diagnosis = createRecoveryDiagnosisEvent({
            diagnosisId: this.createDiagnosisId({serviceKey, observedAt, recoveryClass}),
            recoveryClass,
            confidence,
            targetIdentity,
            evidenceFacts,
            observedAt,
            source     : 'container-health-diagnostics',
            details    : {
                actionClass,
                classificationReason,
                sampleWindowMs,
                factCount             : facts.length,
                authoritativeFactCount: this.countAuthoritativeFacts(facts),
                ...details
            }
        });

        return this.createDecision({
            serviceKey,
            targetIdentity,
            observedAt,
            facts,
            status: 'diagnosed',
            diagnosis,
            actionClass
        });
    }

    /**
     * Creates the top-level decision envelope.
     * @param {Object} options
     * @returns {Object}
     */
    createDecision({serviceKey, targetIdentity = null, observedAt, facts, status, diagnosis = null, actionClass = null}) {
        return {
            schemaVersion : 1,
            recordType    : 'container-health-diagnosis-decision',
            serviceKey,
            targetIdentity: diagnosis?.targetIdentity || targetIdentity || {kind: 'compose-service', id: serviceKey},
            observedAt,
            status,
            actionClass,
            diagnosis,
            facts
        };
    }

    /**
     * Creates a stable diagnosis id from service/time/class.
     * @param {Object} options
     * @returns {String}
     */
    createDiagnosisId({serviceKey, observedAt, recoveryClass}) {
        return `container-health:${sanitizeId(serviceKey)}:${recoveryClass}:${observedAt}`;
    }

    /**
     * Returns the current clock value.
     * @returns {Number}
     */
    now() {
        return this.nowFn ? this.nowFn() : Date.now();
    }

    /**
     * Validates an allowlist-resolved service key.
     * @param {String} serviceKey Deployment service key.
     * @returns {void}
     */
    validateServiceKey(serviceKey) {
        if (typeof serviceKey !== 'string' || serviceKey.length === 0) {
            throw new TypeError('Container health diagnosis serviceKey is required');
        }
        if (!/^[a-zA-Z0-9_.-]+$/.test(serviceKey)) {
            throw new TypeError(`Container health diagnosis serviceKey '${serviceKey}' contains unsupported characters`);
        }
    }

    /**
     * Resolves the diagnosis target without letting raw probe data bypass the target enum.
     * @param {Object} options
     * @returns {Object}
     */
    resolveDiagnosisTargetIdentity({serviceKey, classification}) {
        return classification?.targetIdentity || createRecoveryTargetIdentity({kind: 'compose-service', id: serviceKey});
    }

    /**
     * Determines the provider-residency reason code that diagnostics can classify.
     * @param {Object} providerResidency Active-provider residency observation.
     * @returns {String|null}
     */
    getProviderResidencyReasonCode(providerResidency) {
        return PROVIDER_RESIDENCY_REASON_RULES.find(([, match]) => match(providerResidency))?.[0] ?? null;
    }

    /**
     * @summary Checks whether a fact is an authoritative provider-residency fact with a matching reason code.
     * @param {Object} fact Diagnosis fact.
     * @param {String[]} reasons Allowed reason codes.
     * @returns {Boolean}
     * @protected
     */
    hasAuthoritativeProviderResidencyReason(fact, reasons) {
        return fact.type === CONTAINER_HEALTH_FACT_TYPES.providerResidency &&
            fact.authoritative === true &&
            reasons.includes(fact.details?.reasonCode);
    }

    /**
     * Checks whether a provider-residency fact should page instead of looping recovery.
     * @param {Object} fact Diagnosis fact.
     * @returns {Boolean}
     */
    isProviderResidencyConfigDrift(fact) {
        return this.hasAuthoritativeProviderResidencyReason(fact, PROVIDER_CONFIG_DRIFT_REASONS);
    }

    /**
     * Checks whether a provider-residency fact should first restore the active role set.
     * @param {Object} fact Diagnosis fact.
     * @returns {Boolean}
     */
    isProviderRoleResidencyRecoverable(fact) {
        return this.hasAuthoritativeProviderResidencyReason(fact, PROVIDER_ROLE_RECOVERABLE_REASONS);
    }

    /**
     * Checks whether a provider-residency fact proves a resident-but-not-serving fault.
     * @param {Object} fact Diagnosis fact.
     * @returns {Boolean}
     */
    isProviderResidentButNotServing(fact) {
        return this.hasAuthoritativeProviderResidencyReason(fact, ['resident-not-serving']);
    }

    /**
     * Reads and validates a provider fact target identity.
     * @param {Object|null} targetIdentity Target identity candidate.
     * @returns {Object|null}
     */
    readProviderTargetIdentity(targetIdentity) {
        if (!isObjectRecord(targetIdentity)) return null;

        try {
            return createRecoveryTargetIdentity(targetIdentity);
        } catch {
            return null;
        }
    }

    /**
     * Resolves the first typed provider fact target identity.
     * @param {Object} fact Diagnosis fact.
     * @returns {Object|null}
     */
    resolveProviderFactTargetIdentity(fact) {
        return fact ? this.readProviderTargetIdentity(fact.details?.targetIdentity) : null;
    }
}

/**
 * @summary The saturation-SUBJECT rule, stated once for both metrics because they disagreed silently.
 *
 * A container ratio answers *"how busy is this container?"*. A fact keyed to a `serviceKey` asserts
 * *"this service is saturated."* Those are different subjects whenever a container runs work that is
 * not the service's own — and a Node service that forks a scheduled job is exactly that.
 *
 * **The rule, identical for both metrics:** the container ratio is a legitimate numerator for a claim
 * about the service **only when every process in the container belongs to the service's own
 * workload**. For anything else the number is real and its subject is wrong.
 *
 * **`nodeCommand === false` is the gate, and it is a PROXY for that rule rather than proof of it.**
 * `isNodeCommand` is a regex over `Config.Cmd`, so it establishes that the command carries no `node`
 * token and nothing whatsoever about how many processes run. Its own docblock says as much — the
 * command is *"a proxy for runtime … and then it holds silently and wrongly"*. **An earlier revision
 * of this block claimed `nodeCommand === false` establishes that the container "has no other processes
 * to aggregate"; that is false and is retired here.** Three observations, ordered by what they cost —
 * the first falsifies the premise, the third shows it losing money:
 *
 * - **A non-Node container can be multi-process at rest.** `chroma` runs `["run", "/config.yaml"]` and
 *   hosts `dumb-init` **plus** `chroma`. The shim sits at 0.0 %, so it falsifies the premise without
 *   demonstrating misattribution — the cheap proof, not the costly case.
 * - **The proxy holds only where it is irrelevant.** The containerized model service is single-process
 *   while idle and spawns a CPU-dominating runner under load — four cores' worth, sustained, with no
 *   client sockets left open. It satisfies the premise exactly when no CPU fact can fire, and violates
 *   it exactly when one can.
 * - **And an unaccounted CPU claim is real on this arm, not merely possible.** A CPU-only deployment
 *   was measured holding `cpuPercent: 399.4` on that container while its access log over the sampled
 *   window carried **only** health polling — `/api/ps`, `/api/tags`, `HEAD /` — and no inference
 *   endpoint at all. **`authoritative: true` was granted throughout.** The scheduled-job case that
 *   motivated the CPU slice was a *foreign* workload sharing a container; this is the service's own
 *   process doing work no client awaits. **The non-Node arm carries this gap unrepaired**, because
 *   closing it needs a per-process CPU reading that no producer in the tree emits, and inventing a
 *   second proxy to fix the first is how this defect was built.
 *
 * **THREE AXES, and collapsing any two of them is how the previous revision of this block went wrong.**
 * The receipt above answers the third question and was read as answering the first:
 *
 * 1. **Observation subject — always exact.** The Docker ratio describes the resolved container, and
 *    `DeploymentRuntimeAccessService` verifies its `com.docker.compose.service` label before acting.
 *    There is no ambiguity here and never was.
 * 2. **Work ownership — who the running process belongs to.** A runner spawned by the model server is
 *    that Compose service's **own** process. It does not become foreign because nobody is waiting for
 *    it. A forked scheduled job in a Node service is the genuinely foreign case, and it is a different
 *    thing entirely.
 * 3. **Demand disposition — whether current work is accounted for.** Accounted, residual after a client
 *    disconnect, stale, or unknown.
 *
 * *"No inference arrived in the sampled window"* answers **3** only. An earlier revision concluded from
 * it that the container-wide figure *"spoke for neither"* the service nor the runner — collapsing 3
 * into 1. It does not follow, and it is retired here: the subject was correct throughout. What the
 * receipt establishes is **unexplained residual provider demand owned by that service**, which is a
 * disposition problem, not an attribution one. That distinction decides the repair: a residual-demand
 * problem is answered by accounting, and only an ownership problem would need process cardinality.
 *
 * **One residual-demand specimen has been observed, and its bounds are the point.** Two facts, kept
 * separate because merging them is how this paragraph previously overstated itself:
 *
 * - **Source, at tag `v0.23.1`:** the log line `"aborting embedding request due to client closing the
 *   connection"` is emitted only where the admission semaphore acquire is cancelled — it is a
 *   **pre-admission** signal. So that line's presence says nothing about admitted work either way.
 * - **Observation, once:** an admitted request completed after 1h6m and then failed to write its reply
 *   (`broken pipe`), meaning the reply socket was closed by then. **The disconnect point was not
 *   observed** — only that the request ran to completion and had no reader at the end.
 *
 * Together those establish that **a service-owned process can burn cores with no arriving traffic** —
 * axis 2 owned, axis 3 residual, the shape this block describes. They do **not** establish a universal
 * rule that admitted work always survives a disconnect, and an earlier revision of this paragraph
 * asserted exactly that from the source read alone; it is retired here. Nor does any of it establish
 * the origin of the historical 399.4% specimen above, which was a different plane on a different day
 * and stays bounded as recorded.
 *
 * **Latent, with no live instance:** `commandText` reads `Config.Cmd` and never `Config.Entrypoint`, so
 * a Node service whose `node` token sits in the entrypoint would read `false` — gaining container
 * authority and losing heap observation in one step. Every service on the canonical plane was checked;
 * all four Node services carry the token in `Config.Cmd`. Recorded because the layout invites one.
 *
 * **Retirement trigger, corrected.** An earlier revision promised that the residual-load lane would
 * supply runner/process-cardinality evidence and retire this proxy. It did not, and could not: what
 * shipped is exact-container CPU bound to one incarnation, expected-model residency, recorder-owned
 * provider activity, and a last-boundary demand veto — all of which sharpen **disposition** (axis 3)
 * and none of which attribute CPU to a process. **This proxy is therefore retired only by a
 * process-scoped CPU producer** — a per-process reading beside the existing `processHeapObservation`
 * channel, which today publishes `rssBytes` and V8 fields and nothing about CPU time. Until such a
 * producer exists, the gate stays a proxy and this paragraph stays with it.
 * @see https://github.com/neomjs/neo/issues/16830 — the residual-demand lane; sharpens disposition, not attribution
 * @see https://github.com/neomjs/neo/issues/16877 — the proxy fold
 * @see https://github.com/neomjs/neo/issues/16886 — the three-axis separation
 *
 * **Where they deliberately differ, and why — this is the part that must stay written down together:**
 *
 * - **Memory** has somewhere else to go. The heap-observation channel publishes a subject-scoped
 *   reading, so `resolveMemorySaturationScope` can *change numerator*, and when it cannot it emits
 *   **nothing** — a fallback would re-create the cross-scope pair the slice removed, on precisely the
 *   path where the channel is broken.
 * - **CPU has no equivalent.** `processHeapObservation` publishes `rssBytes` and V8 heap fields and
 *   nothing about CPU time; no producer in the tree emits a process-scoped CPU reading. So CPU cannot
 *   change numerator, and its choice is a *disposition*: emit the container number **non-authoritatively**.
 *   Container pressure is worth an operator seeing, there is no competing subject-scoped CPU fact for
 *   it to be confused with, and removing the **authority** removes the defect while removing the
 *   **signal** would cost real observability for nothing.
 *
 * These two paragraphs are co-located on purpose. The divergence above was previously implicit — the
 * memory path grew a subject check and CPU kept the container ratio four lines away, with nothing
 * between them saying so, and it took an unrelated observation on a live plane to surface it. A
 * layout that needs an accident to reveal a contradiction is the defect; consistency achieved in two
 * places that never reference each other is not consistency.
 */

/**
 * Which memory a `memory-saturation` percent describes. Published on the fact because the two are
 * different quantities that both read as "memory 91%".
 * @type {Object}
 */
export const MEMORY_SATURATION_SCOPES = Object.freeze({
    container  : 'container',
    heap       : 'heap',
    unavailable: 'unavailable'
});

/**
 * Which CPU a `resource-saturation` percent describes — the sibling of {@link MEMORY_SATURATION_SCOPES}.
 *
 * - **`container`** — the container is the subject. Its ratio describes the service, and the fact is
 *   authoritative.
 * - **`unattributable`** — the container may aggregate processes beyond the service (a Node service
 *   that forks, or a service whose identity could not be read). The number is still reported, and it
 *   is **not** authoritative.
 * @type {Object}
 */
export const CPU_SATURATION_SCOPES = Object.freeze({
    container     : 'container',
    unattributable: 'unattributable'
});

/**
 * @summary Decides whether a container CPU ratio may speak for the service it is keyed to.
 *
 * Mirrors `resolveMemorySaturationScope`'s gate deliberately: **`nodeCommand === false` is the ONLY
 * thing that licenses the container ratio.** An absent or unreadable identity resolves to
 * `unattributable` rather than to `container` — an unknown service must not be able to manufacture an
 * authoritative fact, which is the failure the memory path already paid for once.
 *
 * @param {Object} options
 * @param {Boolean|null} [options.nodeCommand] Whether the container's `Config.Cmd` is Node.
 * @returns {{scope: String, authoritative: Boolean, reason: String|null}}
 */
export function resolveCpuSaturationScope({nodeCommand} = {}) {
    const container = nodeCommand === false;

    return {
        scope        : container ? CPU_SATURATION_SCOPES.container : CPU_SATURATION_SCOPES.unattributable,
        authoritative: container,
        reason       : container ? null : (nodeCommand === true ? 'node-service-may-fork' : 'service-identity-unknown')
    };
}

/**
 * @summary Decides which numerator this service's memory saturation may legitimately use.
 *
 * **Identity and measurement are separate axes, and only one of them is the envelope's.**
 *
 * - **Identity** — whether this service may use the container ratio at all — comes from the live
 *   `nodeCommand` read, never from the envelope. An envelope's `not-node` was a *refusal* gate, not a
 *   positive classification, so consuming it as identity let an unreadable inspect manufacture an
 *   authoritative container-scoped fact. Detail and both falsifiers in the `container` bullet below.
 * - **Measurement** — the V8 numbers themselves — comes from the envelope on each stats sample,
 *   captured at the same instant as the container reading it is paired with.
 *
 * An earlier revision of this docblock said scope was *"read from the observation envelope, not from
 * a roster"*, on the reasoning that re-deriving Node-ness here would create a second definition that
 * could drift. That premise was retired when identity moved to the live read: there is no second definition, because
 * identity has exactly one source — `nodeCommand` — and the envelope never carried it.
 *
 * Three outcomes, and the third is the point of the slice:
 *
 * - **`container`** — licensed by **`nodeCommand === false` and nothing else**. Container usage over
 *   the container limit is the honest measure of container pressure for a genuinely non-Node service,
 *   and nothing about this slice changes them. `chroma` is the live example.
 *
 *   **The envelope deliberately does not count here, even when every envelope in the window says
 *   `not-node`.** Two independent reasons, both found by falsifier rather than by reading:
 *
 *   1. The producer's `not-node` was never the positive classification it looked like — its gate was
 *      `nodeCommand !== true`, so an UNREADABLE inspect refused with the same word as a genuine
 *      non-Node service. Consuming that as authority let an unknown identity manufacture an
 *      authoritative container-scoped fact, and with a CPU fact alongside it reached
 *      `diagnosed → throttle-shed` while inspect itself was unreadable. The producer now distinguishes
 *      `identity-unknown`, and this consumer deliberately does **not** depend on that distinction being
 *      right — which is the more durable half of the repair.
 *   2. Envelopes ride on **retained** samples; `nodeCommand` is read live per collection. A window held
 *      from earlier collections can therefore carry an all-`not-node` set while the current
 *      `nodeCommand` reads `true`, letting a stale classification silently outvote a live one.
 * - **`heap`** — a Node service with a usable V8 reading on **every** sample in the window
 *   (`usable.length === samples.length`). Old-generation usage over the declared ceiling.
 *
 *   **Full coverage or nothing**, and the partial case is the reason: a window with one usable
 *   reading and one hole is not a weaker heap signal, it is a *different* window than the one the
 *   count floor was calibrated against. Admitting it would let a single sample clear a floor meant
 *   for the full set.
 * - **`unavailable`** — a Node service **without** full coverage: no usable reading at all, or some
 *   but not all — channel disabled, stale, skewed, identity-mismatched, an undeclared ceiling, or
 *   simply not deployed yet. **No fact is emitted.**
 *   Falling back to the container ratio here would reinstate exactly the cross-scope pair this slice
 *   removes, and would do it silently on the path where the heap channel is broken — which is the
 *   moment the number is least trustworthy and most likely to be believed.
 *
 * @param {Object}         options
 * @param {Object[]}       options.samples Stats samples, each optionally carrying `heapObservation`.
 * @param {Boolean|null}   options.nodeCommand Live per-collection identity read. **The sole authority
 *     for the `container` scope**: only an explicit `false` licenses the container ratio. `true` and
 *     `null` both route to `heap`/`unavailable`, because "not Node" and "could not tell" must not
 *     collapse into one answer — that collapse is the defect this parameter exists to prevent.
 * @returns {Object} `{scope, percents, timestamps, unavailableReason}` — all four keys on every
 *     branch, never a scope-dependent shape, so a consumer reads `scope` to know which fields carry
 *     meaning instead of testing for a key's presence. `percents` and `timestamps` are populated only
 *     for `heap`; `unavailableReason` only for `unavailable`.
 *
 *     **`timestamps` is not a convenience copy of the sample times**, and that is why it has to be
 *     returned rather than re-derived. These are the SUBJECT's own `observedAt` stamps; the caller
 *     measures the heap window from them precisely because the poll clock and the reporter's clock
 *     tick independently. Substituting `samples[].observedAtMs` here looks equivalent and is the
 *     observer's-clock defect described above. `unavailableReason` is consumer-visible output, not an
 *     internal diagnostic: it is published verbatim in the `heap-observation-unavailable` fact, where
 *     it is the field that names which repair is owed.
 */
function resolveMemorySaturationScope({samples, nodeCommand}) {
    const
        scopeResult = (scope, {percents = [], timestamps = [], unavailableReason = null} = {}) => ({
            scope, percents, timestamps, unavailableReason
        }),
        envelopes   = samples.map(sample => sample?.heapObservation).filter(Boolean),
        // **`nodeCommand === false` is the ONLY thing that licenses the container ratio**, and the
        // envelope deliberately does not count — even when every envelope in the window says
        // `not-node`.
        //
        // Two reasons, both found by falsifier rather than by reading:
        //
        // 1. The producer's `not-node` was not the positive classification it looked like. Its gate
        //    is `nodeCommand !== true`, so an UNKNOWN identity — an unreadable inspect — refused with
        //    the same word as a genuine non-Node service. Consuming it as authority let an unknown
        //    service manufacture an authoritative container-scoped `memory-saturation`, and with a
        //    CPU fact alongside it reached `diagnosed → throttle-shed` while inspect was unreadable.
        //    The producer now distinguishes `identity-unknown`; this consumer no longer depends on
        //    that distinction being right, which is the more durable half of the fix.
        // 2. Envelopes ride on RETAINED samples. A window held from earlier collections could carry
        //    an all-`not-node` set while the current `nodeCommand` reads `true` — a stale classification
        //    silently outvoting a live one.
        //
        // An ABSENT envelope is evidence of nothing, and so is a refusal: neither can establish that
        // a service has no heap. Only the direct `Config.Cmd` reading can.
        explicitlyNotNode = nodeCommand === false;

    if (explicitlyNotNode) return scopeResult(MEMORY_SATURATION_SCOPES.container);

    // Node, or unclassifiable. Both require a heap window; an unclassifiable service must not get a
    // cross-scope ratio, because that would be a guess with a number attached.
    const
        // Per sample, not per envelope: a sample with no envelope is a HOLE in the window, and the
        // distinction is lost if absent envelopes are filtered away before counting.
        readings = samples.map(sample => {
            const envelope = sample?.heapObservation;

            // `status: 'available'` means the read was recent enough to describe the service;
            // `pairable` means it is close enough to the container sample to enter arithmetic. The
            // bridge publishes them separately because they answer different questions, and consuming
            // only the first promotes a reading into stronger evidence than its source licensed.
            if (!envelope || envelope.status !== 'available' || envelope.pairable !== true) {
                return null;
            }

            const
                percent = calculateHeapSaturationPercent(envelope.observation),
                // The SUBJECT's own measurement time, never this collection's. Stamping a self-report
                // with the observer's clock let one dead process's single record, re-read at two
                // polls 45 s apart, claim a 45-second sustained window — a critical fact synthesised
                // from the observer's clock while the subject stood still. That is the exact failure
                // this channel exists to make impossible: a sick process does not report a bad
                // number, it stops reporting.
                stamp   = envelope.observation?.observedAt;

            return Number.isFinite(percent) && Number.isFinite(stamp) ? {percent, stamp} : null;
        }),
        usable = readings.filter(Boolean);

    // FULL coverage or nothing. A window with one usable reading and one hole is not a weaker
    // measurement of the same thing — it is an unmeasured span, and it previously selected `heap`
    // scope, failed the count floor, and emitted no fact at all, which published `healthy`.
    if (usable.length === 0 || usable.length !== samples.length) {
        // Names which repair is owed. A partially covered window is its own case: the channel is
        // working and something interrupted it, which reads very differently from never having
        // heard from the service at all.
        return scopeResult(MEMORY_SATURATION_SCOPES.unavailable, {
            unavailableReason: usable.length > 0
                ? 'partial-window'
                : envelopes.map(envelope => envelope.unavailableReason).filter(Boolean).pop() ||
                  (envelopes.length > 0 ? 'unpairable' : 'not-deployed')
        });
    }

    return scopeResult(MEMORY_SATURATION_SCOPES.heap, {
        percents  : usable.map(reading => reading.percent),
        timestamps: usable.map(reading => reading.stamp)
    });
}

export default Neo.setupClass(ContainerHealthDiagnosisService);
