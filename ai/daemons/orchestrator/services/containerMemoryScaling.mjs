import {randomUUID} from 'node:crypto';
import path         from 'node:path';

import {
    appendDeploymentPrescription,
    readDeploymentPrescriptions
} from '../../../services/memory-core/helpers/deploymentPrescriptionStore.mjs';
import {
    ceilingContextKeysForService,
    computeCeilingWorkingSetFloorBytes,
    findContainerMemoryCeilingKnob,
    knobLeafPaths,
    RECOVERY_KNOBS,
    selectAutomaticKnobTransaction,
    validateKnobTransaction
} from '../../../services/memory-core/helpers/recoveryKnobRegistry.mjs';
import {writeKnobOverride} from '../../../services/memory-core/helpers/recoveryOverrideStore.mjs';
import {
    CONTAINER_HEALTH_ACTION_CLASSES,
    CONTAINER_HEALTH_FACT_TYPES
} from './containerHealthFactTypes.mjs';

/**
 * @module ai/daemons/orchestrator/services/containerMemoryScaling
 * @summary Shared pure/injectable primitives for working-set-safe bidirectional container memory
 * ceiling scaling (ADR-0025 [not-ticket-ref: decision-record authority] §2.4,
 * ADR-0026 [not-ticket-ref: decision-record authority] §2.8).
 *
 * Centralizes Node command/heap-ceiling parsing, non-reclaimable working-set calculation (excluding
 * `inactive_file`), peak-preserving long-window working-set bucketing, over-provisioning diagnosis,
 * L0 `update-memory-limit` boundary enforcement, persisted raise↔lower cooldown checks, and
 * actuator ceiling execution + prescription ledger persistence.
 */

export const DEPLOYMENT_PRESCRIPTIONS_FILENAME = 'deployment-prescriptions.jsonl';

export const DEFAULT_MEMORY_DOWNSCALE_CONFIG = Object.freeze({
    lowWatermarkPercent               : 40,
    hysteresisWindowMs                : 6 * 60 * 60 * 1000,
    minSamples                        : 2,
    workingSetBucketMs                : 5 * 60 * 1000,
    maxWorkingSetBuckets              : 256,
    ceilingDownscaleCooldownMs        : 6 * 60 * 60 * 1000,
    ceilingUpscaleAfterLowerCooldownMs: 15 * 60 * 1000
});

/**
 * @summary Flattens `Config.Cmd` to searchable text, tolerating Docker's array and string forms.
 * @param {String[]|String} cmd
 * @returns {String}
 */
function commandText(cmd) {
    return Array.isArray(cmd) ? cmd.join(' ') : typeof cmd === 'string' ? cmd : ''
}

/**
 * @summary Extracts the agreed `--max-old-space-size=<mb>` declaration from a container command.
 *
 * Returns a positive number when all invocations agree, `'unknown'` when branches diverge, and
 * `null` when no heap ceiling is declared.
 *
 * @param {String[]|String} cmd `Config.Cmd`, as Docker returns it.
 * @returns {Number|String|null}
 */
export function parseDeclaredHeapCeilingMb(cmd) {
    const
        text     = commandText(cmd),
        declared = [...text.matchAll(/--max-old-space-size=(\d+)/g)].map(match => Number(match[1]));

    if (declared.length === 0)      return null;
    if (new Set(declared).size > 1) return 'unknown';

    return declared[0]
}

/**
 * @summary Whether a container's command launches Node.
 * @param {String[]|String} cmd `Config.Cmd`, as Docker returns it.
 * @returns {Boolean}
 */
export function isNodeCommand(cmd) {
    return /(^|[\s;&|"'`(])node(\s|$)/.test(commandText(cmd))
}

/**
 * @summary Names the Node services that were started with no declared heap ceiling.
 * @param {Object[]} services Per-service snapshots carrying `summarizeInspect()` output.
 * @returns {String[]} Service keys, in input order.
 */
export function selectUndeclaredHeapCeilingServices(services) {
    return (Array.isArray(services) ? services : [])
        .filter(service => service?.inspect?.nodeCommand === true &&
                           service?.inspect?.declaredHeapCeilingMb === null)
        .map(service => service.serviceKey)
}

/**
 * @summary Computes non-reclaimable cgroup working-set memory in bytes (excluding `inactive_file`).
 *
 * Accepts either a pre-computed working-set bucket (`peakWorkingSetBytes` / `workingSetBytes`) or
 * a raw Docker stats payload (`memory_stats.usage - memory_stats.stats.inactive_file`).
 *
 * @param {Object|null} sample Docker stats object or compact working-set bucket.
 * @returns {Number|null} Non-negative byte count, or `null` when unreadable.
 */
export function calculateWorkingSetBytes(sample) {
    if (!sample || typeof sample !== 'object') return null;

    if (Number.isFinite(sample.peakWorkingSetBytes) && sample.peakWorkingSetBytes >= 0) {
        return sample.peakWorkingSetBytes
    }

    if (Number.isFinite(sample.workingSetBytes) && sample.workingSetBytes >= 0) {
        return sample.workingSetBytes
    }

    return calculateDockerMemoryInUseBytes(sample)
}

/**
 * @summary The memory a container holds that the kernel will not reclaim first: `usage` minus
 * `inactive_file`, as `docker stats` reports it. A sample without `inactive_file` keeps raw `usage`.
 * @param {Object} stats Docker stats sample.
 * @returns {Number|null}
 */
export function calculateDockerMemoryInUseBytes(stats) {
    const
        usage    = Number(stats?.memory_stats?.usage),
        inactive = Number(stats?.memory_stats?.stats?.inactive_file);

    if (!Number.isFinite(usage) || usage < 0) return null;

    return Number.isFinite(inactive) && inactive >= 0 && inactive < usage ? usage - inactive : usage
}

/**
 * @summary A container's non-reclaimable working-set memory against its limit, in percent.
 * @param {Object} stats Docker stats sample.
 * @returns {Number|null}
 */
export function calculateDockerMemoryPercent(stats) {
    const
        inUse = calculateDockerMemoryInUseBytes(stats),
        limit = Number(stats?.memory_stats?.limit);

    if (inUse === null || !Number.isFinite(limit) || limit <= 0) {
        return null
    }

    return (inUse / limit) * 100
}

/**
 * @summary Resolves a container's proved cgroup memory limit in bytes from `inspect.HostConfig.Memory`
 * (`null` when `inspect` is absent, incarnation is unproved, or `Memory` is `0` / unlimited).
 * @param {Object} [options]
 * @param {Object|null} [options.inspect=null]
 * @param {Boolean} [options.proved=false]
 * @returns {Number|null}
 */
export function resolveContainerMemoryLimitBytes({inspect = null, proved = false} = {}) {
    const declared = Number(inspect?.HostConfig?.Memory);

    return proved && Number.isFinite(declared) && declared > 0 ? declared : null
}

/**
 * @summary Returns the declared registry ceiling max in bytes for a service, or `null` if none exists.
 * @param {String} serviceKey
 * @returns {Number|null}
 */
export function resolveStoreMemoryCeilingMaxBytes(serviceKey) {
    const max = findContainerMemoryCeilingKnob(serviceKey)?.leaf?.max;

    return Number.isFinite(max) ? max : null
}

/**
 * @summary Updates a service's peak-preserving working-set bucket list in place on a `Map`.
 * @param {Map<String, Object[]>} bucketsByService
 * @param {Object} options
 * @returns {Object[]}
 */
export function recordServiceWorkingSetBucket(bucketsByService, {serviceKey, stats, observedAt, containerId, inspect, windowMs}) {
    const updated = recordWorkingSetObservation({
        buckets         : bucketsByService.get(serviceKey),
        stats,
        observedAt,
        containerId,
        memoryLimitBytes: Number(inspect?.HostConfig?.Memory),
        windowMs
    });

    bucketsByService.set(serviceKey, updated);

    return updated
}

/**
 * @summary Appends one observation into a peak-preserving working-set bucket ring for one container
 * incarnation and unchanged live memory limit.
 *
 * Resets automatically whenever `containerId` or `memoryLimitBytes` changes so pre-raise or
 * prior-incarnation observations can never satisfy a post-change low-watermark hysteresis window.
 *
 * @param {Object} options
 * @param {Object[]} [options.buckets=[]] Existing retained buckets.
 * @param {Object|null} options.stats Docker stats sample.
 * @param {Number} options.observedAt Epoch milliseconds for this sample.
 * @param {String|null} options.containerId Proved container id shared by inspect/stats.
 * @param {Number|null} options.memoryLimitBytes Proved live cgroup ceiling (`HostConfig.Memory`).
 * @param {Number} [options.windowMs] Hysteresis window length in milliseconds.
 * @param {Number} [options.bucketMs] Bucket width in milliseconds.
 * @param {Number} [options.maxBuckets] Hard ceiling on retained buckets.
 * @returns {Object[]} Updated bucket array.
 */
export function recordWorkingSetObservation({
    buckets = [],
    stats,
    observedAt,
    containerId,
    memoryLimitBytes,
    windowMs = DEFAULT_MEMORY_DOWNSCALE_CONFIG.hysteresisWindowMs,
    bucketMs = DEFAULT_MEMORY_DOWNSCALE_CONFIG.workingSetBucketMs,
    maxBuckets = DEFAULT_MEMORY_DOWNSCALE_CONFIG.maxWorkingSetBuckets
} = {}) {
    const workingSetBytes = calculateWorkingSetBytes(stats);

    if (
        typeof containerId !== 'string' || containerId.length === 0 ||
        !Number.isFinite(memoryLimitBytes) || memoryLimitBytes <= 0 ||
        !Number.isFinite(observedAt) || workingSetBytes === null
    ) {
        return Array.isArray(buckets) ? buckets : []
    }

    let next = Array.isArray(buckets) ? [...buckets] : [];

    if (next.some(entry => entry.containerId !== containerId || entry.memoryLimitBytes !== memoryLimitBytes)) {
        next = []
    }

    const
        effectiveBucketMs = Number.isFinite(bucketMs) && bucketMs > 0
            ? bucketMs
            : DEFAULT_MEMORY_DOWNSCALE_CONFIG.workingSetBucketMs,
        bucketIndex       = Math.floor(observedAt / effectiveBucketMs),
        last              = next.at(-1);

    if (last && last.bucketIndex === bucketIndex) {
        next[next.length - 1] = {
            ...last,
            firstObservedAtMs  : Math.min(last.firstObservedAtMs, observedAt),
            observedAtMs       : Math.max(last.observedAtMs, observedAt),
            peakWorkingSetBytes: Math.max(last.peakWorkingSetBytes, workingSetBytes),
            sampleCount        : last.sampleCount + 1
        }
    } else {
        next.push({
            bucketIndex,
            containerId,
            memoryLimitBytes,
            firstObservedAtMs  : observedAt,
            observedAtMs       : observedAt,
            peakWorkingSetBytes: workingSetBytes,
            sampleCount        : 1
        })
    }

    const
        retentionSpanMs = (Number.isFinite(windowMs) && windowMs > 0
            ? windowMs
            : DEFAULT_MEMORY_DOWNSCALE_CONFIG.hysteresisWindowMs) + effectiveBucketMs * 2,
        cutoffMs        = observedAt - retentionSpanMs;

    return next
        .filter(entry => entry.observedAtMs >= cutoffMs)
        .slice(-Math.max(2, maxBuckets))
}

/**
 * @summary Evaluates whether a container is sustained over-provisioned and whether a working-set-safe
 * downscale (`lower-ceiling`) is admitted.
 *
 * Enforces all four conditions of the bidirectional ceiling contract:
 * (a) proved live ceiling strictly above declared band floor;
 * (b) non-reclaimable working set (excluding `inactive_file`) strictly below `lowWatermarkPercent`
 *     across a measured multi-hour hysteresis window with full timestamp coverage on one incarnation
 *     and one unchanged live ceiling;
 * (c) discrete lower step strictly above `observedPeakWorkingSet * safetyMargin` and (for Node
 *     services) strictly above `declaredV8Heap + nativeHeadroom`;
 * (d) zero active or unreadable heavy-maintenance lease or active ingestion/backfill.
 *
 * @param {Object} options
 * @returns {Object|null} Fact details payload when sustained over-provisioning holds, else `null`.
 */
export function evaluateMemoryOverprovisioning({
    serviceKey,
    inspect = null,
    stats = null,
    statsSamples = null,
    memoryWorkingSetSamples = null,
    runtimeContainerId = null,
    declaredHeapCeilingMb = null,
    heavyMaintenanceActive = false,
    config = {},
    serviceClassification = {serviceClass: 'transient', declared: false}
} = {}) {
    const ceilingEntry = findContainerMemoryCeilingKnob(serviceKey);

    if (!ceilingEntry) return null;

    const
        rawSamples = Array.isArray(memoryWorkingSetSamples) && memoryWorkingSetSamples.length > 0
            ? memoryWorkingSetSamples
            : (Array.isArray(statsSamples) ? statsSamples : (stats ? [stats] : [])),
        samples    = rawSamples.filter(sample => sample && typeof sample === 'object'),
        minSamples = Number.isInteger(config.minOverprovisioningSamples) && config.minOverprovisioningSamples >= 2
            ? config.minOverprovisioningSamples
            : DEFAULT_MEMORY_DOWNSCALE_CONFIG.minSamples;

    if (samples.length < minSamples) return null;

    const
        proved         = typeof runtimeContainerId === 'string' &&
            samples.every(sample => sample.containerId === runtimeContainerId),
        declaredLimit  = Number(inspect?.HostConfig?.Memory),
        liveLimitBytes = proved && Number.isFinite(declaredLimit) && declaredLimit > 0 ? declaredLimit : null;

    if (liveLimitBytes === null || liveLimitBytes <= ceilingEntry.leaf.min) {
        return null
    }

    const
        lowWatermarkPercent = Number.isFinite(config.memoryDownscaleLowWatermarkPercent)
            ? config.memoryDownscaleLowWatermarkPercent
            : DEFAULT_MEMORY_DOWNSCALE_CONFIG.lowWatermarkPercent,
        requiredWindowMs    = Number.isFinite(config.memoryDownscaleHysteresisWindowMs)
            ? config.memoryDownscaleHysteresisWindowMs
            : DEFAULT_MEMORY_DOWNSCALE_CONFIG.hysteresisWindowMs;

    if (lowWatermarkPercent <= 0 || lowWatermarkPercent >= 100 || requiredWindowMs <= 0) {
        return null
    }

    const
        workingSets = [],
        startStamps = [],
        endStamps   = [];

    for (const sample of samples) {
        const
            sampleLimit = Number(sample.memoryLimitBytes ?? sample.memory_stats?.limit),
            endStamp    = sample.observedAtMs,
            startStamp  = Number.isFinite(sample.firstObservedAtMs) ? sample.firstObservedAtMs : endStamp,
            workingSet  = calculateWorkingSetBytes(sample);

        if (Number.isFinite(sampleLimit) && sampleLimit > 0 && sampleLimit !== liveLimitBytes) {
            return null
        }
        if (!Number.isFinite(startStamp) || !Number.isFinite(endStamp) || workingSet === null) {
            return null
        }

        const ratioPercent = (workingSet / liveLimitBytes) * 100;

        if (!(ratioPercent < lowWatermarkPercent)) {
            return null
        }

        workingSets.push(workingSet);
        startStamps.push(startStamp);
        endStamps.push(endStamp)
    }

    const observedWindowMs = Math.max(...endStamps) - Math.min(...startStamps);

    if (observedWindowMs < requiredWindowMs) {
        return null
    }

    const
        observedPeakWorkingSetBytes  = Math.max(...workingSets),
        peakWorkingSetPercent        = Math.round(((observedPeakWorkingSetBytes / liveLimitBytes) * 100) * 100) / 100,
        {knobName, descriptor, leaf} = ceilingEntry,
        ctxKeys                      = ceilingContextKeysForService(serviceKey);

    let resolvedHeapMb = null;

    if (descriptor.nodeHeadroom) {
        const candidate = Number.isFinite(declaredHeapCeilingMb) && declaredHeapCeilingMb > 0
            ? declaredHeapCeilingMb
            : parseDeclaredHeapCeilingMb(inspect?.Config?.Cmd);

        resolvedHeapMb = Number.isFinite(candidate) && candidate > 0 ? candidate : null
    }

    const
        heavyMaintenanceBlocked = heavyMaintenanceActive === true || Boolean(
            heavyMaintenanceActive &&
            typeof heavyMaintenanceActive === 'object' &&
            (heavyMaintenanceActive.active === true || heavyMaintenanceActive.unreadable === true)
        ),
        heavyMaintenanceReason  = heavyMaintenanceBlocked
            ? (typeof heavyMaintenanceActive?.reason === 'string' && heavyMaintenanceActive.reason.length > 0
                ? heavyMaintenanceActive.reason
                : 'heavy-maintenance-active')
            : null,
        context                 = {
            [ctxKeys.liveLimit]             : liveLimitBytes,
            [ctxKeys.observedPeakWorkingSet]: observedPeakWorkingSetBytes,
            [ctxKeys.direction]             : 'lower',
            ...(descriptor.nodeHeadroom ? {[ctxKeys.declaredHeapMb]: resolvedHeapMb} : {})
        },
        floor     = computeCeilingWorkingSetFloorBytes({
            knob                 : knobName,
            observedPeakWorkingSetBytes,
            declaredHeapCeilingMb: resolvedHeapMb
        }),
        selection = selectAutomaticKnobTransaction({
            knob     : knobName,
            context,
            direction: 'lower'
        }),
        proposedMemoryLimitBytes = selection.values?.[leaf.path] ?? null,
        downscaleAdmitted        = selection.valid === true && !heavyMaintenanceBlocked,
        downscaleRefusalReason   = downscaleAdmitted
            ? null
            : heavyMaintenanceBlocked
                ? 'heavy-maintenance-active'
                : (!floor.valid ? floor.reason : 'insufficient-headroom-margin');

    return {
        metric                : 'memory',
        knob                  : knobName,
        serviceClass          : serviceClassification.serviceClass,
        serviceClassDeclared  : serviceClassification.declared,
        memoryLimitBytes      : liveLimitBytes,
        ceilingMinBytes       : leaf.min,
        ceilingMaxBytes       : leaf.max,
        proposedMemoryLimitBytes,
        observedPeakWorkingSetBytes,
        peakWorkingSetPercent,
        lowWatermarkPercent,
        observedWindowMs,
        requiredWindowMs,
        sampleCount           : samples.length,
        safetyMargin          : descriptor.safetyMargin,
        workingSetFloorBytes  : floor.workingSetFloorBytes ?? null,
        declaredHeapCeilingMb : resolvedHeapMb,
        nativeHeadroomBytes   : floor.nativeHeadroomBytes ?? 0,
        nodeHeadroomFloorBytes: floor.nodeHeadroomFloorBytes ?? 0,
        effectiveFloorBytes   : floor.effectiveFloorBytes ?? null,
        heavyMaintenanceBlocked,
        heavyMaintenanceReason,
        downscaleAdmitted,
        downscaleRefusalReason,
        safetyViolations      : selection.valid ? [] : selection.violations
    }
}

/**
 * @summary Classifies collected `memory-overprovisioned` facts into either `lower-ceiling` or
 * `record` (unsafe margin / unreadable Node heap / active heavy-maintenance lease).
 *
 * @param {Object} options
 * @param {Object[]} options.facts All collected diagnosis facts.
 * @param {Function} options.selectEvidenceFacts Bounded evidence selector from diagnosis service.
 * @returns {Object|null}
 */
export function classifyMemoryOverprovisioningFacts({facts, selectEvidenceFacts}) {
    const overprovisionedFacts = facts.filter(fact =>
        fact.type === CONTAINER_HEALTH_FACT_TYPES.memoryOverprovisioned
    );

    if (overprovisionedFacts.length === 0) return null;

    const admittedFact = overprovisionedFacts.find(fact =>
        fact.authoritative === true && fact.details?.downscaleAdmitted === true
    );

    if (admittedFact) {
        return {
            recoveryClass: 'config-drift',
            actionClass  : CONTAINER_HEALTH_ACTION_CLASSES.lowerCeiling,
            confidence   : 0.85,
            evidenceFacts: selectEvidenceFacts(facts, [admittedFact]),
            reason       : 'memory-ceiling-overprovisioned'
        }
    }

    const first = overprovisionedFacts[0];

    return {
        recoveryClass: 'config-drift',
        actionClass  : CONTAINER_HEALTH_ACTION_CLASSES.record,
        confidence   : 0.8,
        evidenceFacts: selectEvidenceFacts(facts, overprovisionedFacts),
        reason       : first.details?.heavyMaintenanceBlocked === true
            ? 'memory-ceiling-downscale-deferred-heavy-maintenance'
            : 'memory-ceiling-downscale-unsafe-margin'
    }
}

/**
 * @summary Evaluates persisted cross-direction raise↔lower hysteresis in `heal-attempts.json` so
 * container ceilings cannot oscillate across polls or orchestrator restarts.
 *
 * @param {Object} options
 * @param {Object} options.attempts Persisted attempt state map.
 * @param {String} options.serviceKey Target service key.
 * @param {String} options.action Candidate action (`'raise-ceiling'` or `'lower-ceiling'`).
 * @param {Number} options.now Epoch milliseconds.
 * @param {Function} options.getAttemptKey Key builder `({serviceKey, action}) => String`.
 * @param {Number} [options.downscaleCooldownMs] Cooldown after an applied raise before lowering.
 * @param {Number} [options.upscaleAfterLowerCooldownMs] Cooldown after an applied lower before raising.
 * @returns {{blocked: Boolean, backoffUntil: Number|null, reasonCode: String|null}}
 */
export function evaluateCeilingDirectionCooldown({
    attempts,
    serviceKey,
    action,
    now,
    getAttemptKey,
    downscaleCooldownMs = DEFAULT_MEMORY_DOWNSCALE_CONFIG.ceilingDownscaleCooldownMs,
    upscaleAfterLowerCooldownMs = DEFAULT_MEMORY_DOWNSCALE_CONFIG.ceilingUpscaleAfterLowerCooldownMs
} = {}) {
    if (action !== 'raise-ceiling' && action !== 'lower-ceiling') {
        return {blocked: false, backoffUntil: null, reasonCode: null}
    }

    const
        oppositeAction = action === 'raise-ceiling' ? 'lower-ceiling' : 'raise-ceiling',
        cooldownMs     = action === 'lower-ceiling' ? downscaleCooldownMs : upscaleAfterLowerCooldownMs;

    if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) {
        return {blocked: false, backoffUntil: null, reasonCode: null}
    }

    const
        oppositeState = attempts?.[getAttemptKey({serviceKey, action: oppositeAction})],
        lastMovedAt   = Number.isFinite(oppositeState?.lastActionedAt)
            ? oppositeState.lastActionedAt
            : (oppositeState?.lastStatus === 'actioned' && Number.isFinite(oppositeState?.lastAttemptAt)
                ? oppositeState.lastAttemptAt
                : null);

    if (lastMovedAt === null) {
        return {blocked: false, backoffUntil: null, reasonCode: null}
    }

    const backoffUntil = lastMovedAt + cooldownMs;

    if (now < backoffUntil) {
        return {
            blocked   : true,
            backoffUntil,
            reasonCode: 'ceiling-direction-cooldown-active'
        }
    }

    return {blocked: false, backoffUntil: null, reasonCode: null}
}

/**
 * @summary Enforces the full L0 `update-memory-limit` contract directly at the Docker-socket
 * boundary: closed registry target, finite band, explicit direction, per-target serialization,
 * optional live-limit CAS, live working-set + Node V8/native headroom floor on lowers, last-boundary
 * authority/admission rechecks, and `MemorySwap === Memory`.
 *
 * Refusal guarantees zero Docker mutation.
 *
 * @param {Object} options
 * @param {Object} options.service `DeploymentRuntimeAccessService` instance.
 * @param {Object} options.target Resolved Docker target.
 * @param {Number} options.memoryLimitBytes Requested cgroup memory limit in bytes.
 * @param {'raise'|'lower'} [options.direction='raise'] Explicit scaling direction.
 * @param {Number|null} [options.expectedLiveLimitBytes=null] Optional CAS expectation on live limit.
 * @param {Number|null} [options.observedPeakWorkingSetBytes=null] Optional caller peak working set.
 * @param {String} [options.reason='manual'] Audit reason.
 * @param {Function|null} [options.isAuthorityHeld=null] Live authority oracle.
 * @param {Function|null} [options.isEffectStillAdmitted=null] Live heavy-maintenance admission oracle.
 * @param {Function} options.createError Structured runtime-access error factory.
 * @returns {Promise<Object>}
 */
export async function executeL0MemoryLimitUpdate({
    service,
    target,
    memoryLimitBytes,
    direction = 'raise',
    expectedLiveLimitBytes = null,
    observedPeakWorkingSetBytes = null,
    reason = 'manual',
    isAuthorityHeld = null,
    isEffectStillAdmitted = null,
    createError
}) {
    if (!Number.isFinite(memoryLimitBytes) || memoryLimitBytes <= 0) {
        throw createError({
            Type   : TypeError,
            reason : 'runtime-memory-limit-invalid',
            message: `update-memory-limit requires a positive finite memoryLimitBytes, received ${JSON.stringify(memoryLimitBytes)}`,
            details: {
                ...service.createEffectiveConfigSummary(),
                serviceKey: target.serviceKey
            }
        })
    }

    const resolvedDirection = direction ?? 'raise';

    if (resolvedDirection !== 'raise' && resolvedDirection !== 'lower') {
        throw createError({
            Type   : TypeError,
            reason : 'runtime-memory-limit-invalid-direction',
            message: `update-memory-limit direction must be 'raise' or 'lower', received ${JSON.stringify(resolvedDirection)}`,
            details: {
                ...service.createEffectiveConfigSummary(),
                serviceKey: target.serviceKey,
                direction : resolvedDirection
            }
        })
    }

    if (expectedLiveLimitBytes !== null && expectedLiveLimitBytes !== undefined &&
        (!Number.isFinite(expectedLiveLimitBytes) || expectedLiveLimitBytes <= 0)
    ) {
        throw createError({
            Type   : TypeError,
            reason : 'runtime-memory-limit-invalid',
            message: `update-memory-limit expectedLiveLimitBytes must be positive finite when supplied, received ${JSON.stringify(expectedLiveLimitBytes)}`,
            details: {
                ...service.createEffectiveConfigSummary(),
                serviceKey: target.serviceKey
            }
        })
    }

    if (observedPeakWorkingSetBytes !== null && observedPeakWorkingSetBytes !== undefined &&
        (!Number.isFinite(observedPeakWorkingSetBytes) || observedPeakWorkingSetBytes < 0)
    ) {
        throw createError({
            Type   : TypeError,
            reason : 'runtime-memory-limit-invalid-working-set',
            message: `update-memory-limit observedPeakWorkingSetBytes must be finite non-negative when supplied, received ${JSON.stringify(observedPeakWorkingSetBytes)}`,
            details: {
                ...service.createEffectiveConfigSummary(),
                serviceKey: target.serviceKey
            }
        })
    }

    const ceilingEntry = findContainerMemoryCeilingKnob(target.serviceKey);

    if (!ceilingEntry) {
        throw createError({
            reason : 'runtime-memory-limit-unsanctioned-target',
            message: `update-memory-limit refuses '${target.serviceKey}': no container-memory ceiling knob in the closed registry declares this service`,
            details: {
                ...service.createEffectiveConfigSummary(),
                serviceKey: target.serviceKey
            }
        })
    }

    const {knobName, descriptor, leaf: ceilingLeaf} = ceilingEntry;

    if (!Number.isFinite(ceilingLeaf.min) || !Number.isFinite(ceilingLeaf.max)) {
        throw createError({
            reason : 'runtime-memory-limit-unbanded-knob',
            message: `update-memory-limit refuses '${target.serviceKey}': its container-memory ceiling knob declares no finite band, so it sanctions no value`,
            details: {
                ...service.createEffectiveConfigSummary(),
                serviceKey: target.serviceKey
            }
        })
    }

    if (memoryLimitBytes < ceilingLeaf.min || memoryLimitBytes > ceilingLeaf.max) {
        throw createError({
            reason : 'runtime-memory-limit-out-of-band',
            message: `update-memory-limit refuses ${memoryLimitBytes} for '${target.serviceKey}': outside the registry band ${ceilingLeaf.min}..${ceilingLeaf.max}`,
            details: {
                ...service.createEffectiveConfigSummary(),
                serviceKey: target.serviceKey
            }
        })
    }

    return service.withMemoryLimitExclusion(target.serviceKey, async () => {
        const
            inspection     = await service.inspectTarget(target),
            liveLimitBytes = Number(inspection.data?.HostConfig?.Memory);

        if (!Number.isFinite(liveLimitBytes) || liveLimitBytes <= 0) {
            throw createError({
                reason : resolvedDirection === 'lower'
                    ? 'runtime-memory-limit-not-a-lower'
                    : 'runtime-memory-limit-not-a-raise',
                message: !Number.isFinite(liveLimitBytes)
                    ? `update-memory-limit refuses '${target.serviceKey}': the live memory limit is unreadable from inspect`
                    : `update-memory-limit refuses '${target.serviceKey}': the container reports an unlimited ceiling, which cannot be ${resolvedDirection === 'lower' ? 'lowered' : 'raised'}`,
                details: {
                    ...service.createEffectiveConfigSummary(),
                    serviceKey: target.serviceKey,
                    direction : resolvedDirection
                }
            })
        }

        if (expectedLiveLimitBytes !== null && expectedLiveLimitBytes !== undefined &&
            liveLimitBytes !== expectedLiveLimitBytes
        ) {
            throw createError({
                reason : 'runtime-memory-limit-changed',
                message: `update-memory-limit refuses '${target.serviceKey}': live limit moved from ${expectedLiveLimitBytes} to ${liveLimitBytes} before update`,
                details: {
                    ...service.createEffectiveConfigSummary(),
                    serviceKey: target.serviceKey,
                    direction : resolvedDirection,
                    expectedLiveLimitBytes,
                    liveLimitBytes
                }
            })
        }

        if (resolvedDirection === 'raise' && memoryLimitBytes <= liveLimitBytes) {
            throw createError({
                reason : 'runtime-memory-limit-not-a-raise',
                message: `update-memory-limit refuses ${memoryLimitBytes} for '${target.serviceKey}': at or below the live limit ${liveLimitBytes}`,
                details: {
                    ...service.createEffectiveConfigSummary(),
                    serviceKey: target.serviceKey,
                    liveLimitBytes
                }
            })
        }

        let workingSetFloor = null;

        if (resolvedDirection === 'lower') {
            if (memoryLimitBytes >= liveLimitBytes) {
                throw createError({
                    reason : 'runtime-memory-limit-not-a-lower',
                    message: `update-memory-limit refuses ${memoryLimitBytes} for '${target.serviceKey}': at or above the live limit ${liveLimitBytes}`,
                    details: {
                        ...service.createEffectiveConfigSummary(),
                        serviceKey: target.serviceKey,
                        liveLimitBytes
                    }
                })
            }

            const
                statsResponse       = await service.readTargetStats(target),
                liveWorkingSetBytes = calculateWorkingSetBytes(statsResponse?.data);

            if (liveWorkingSetBytes === null) {
                throw createError({
                    reason : 'runtime-memory-limit-working-set-unreadable',
                    message: `update-memory-limit refuses lowering '${target.serviceKey}': live working-set memory is unreadable from stats`,
                    details: {
                        ...service.createEffectiveConfigSummary(),
                        serviceKey: target.serviceKey,
                        liveLimitBytes
                    }
                })
            }

            const effectivePeakWorkingSetBytes = Math.max(
                liveWorkingSetBytes,
                Number.isFinite(observedPeakWorkingSetBytes) ? observedPeakWorkingSetBytes : 0
            );

            let declaredHeapCeilingMb = null;

            if (descriptor.nodeHeadroom) {
                const parsed = parseDeclaredHeapCeilingMb(inspection.data?.Config?.Cmd);

                if (!Number.isFinite(parsed) || parsed <= 0) {
                    throw createError({
                        reason : 'runtime-memory-limit-node-heap-unreadable',
                        message: `update-memory-limit refuses lowering Node service '${target.serviceKey}': declared V8 --max-old-space-size is unreadable from inspect`,
                        details: {
                            ...service.createEffectiveConfigSummary(),
                            serviceKey: target.serviceKey,
                            liveLimitBytes
                        }
                    })
                }

                declaredHeapCeilingMb = parsed
            }

            const floor = computeCeilingWorkingSetFloorBytes({
                knob                       : knobName,
                observedPeakWorkingSetBytes: effectivePeakWorkingSetBytes,
                declaredHeapCeilingMb
            });

            if (!floor.valid || memoryLimitBytes <= floor.effectiveFloorBytes) {
                throw createError({
                    reason : 'runtime-memory-limit-below-working-set-floor',
                    message: `update-memory-limit refuses lowering '${target.serviceKey}' to ${memoryLimitBytes}: at or below working-set safety floor ${floor.effectiveFloorBytes}`,
                    details: {
                        ...service.createEffectiveConfigSummary(),
                        serviceKey                 : target.serviceKey,
                        direction                  : 'lower',
                        memoryLimitBytes,
                        liveLimitBytes,
                        liveWorkingSetBytes,
                        observedPeakWorkingSetBytes: observedPeakWorkingSetBytes ?? null,
                        effectivePeakWorkingSetBytes,
                        safetyMargin               : floor.safetyMargin,
                        workingSetFloorBytes       : floor.workingSetFloorBytes,
                        declaredHeapCeilingMb,
                        nativeHeadroomBytes        : floor.nativeHeadroomBytes,
                        nodeHeadroomFloorBytes     : floor.nodeHeadroomFloorBytes,
                        effectiveFloorBytes        : floor.effectiveFloorBytes
                    }
                })
            }

            workingSetFloor = {
                liveWorkingSetBytes,
                effectivePeakWorkingSetBytes,
                safetyMargin          : floor.safetyMargin,
                workingSetFloorBytes  : floor.workingSetFloorBytes,
                declaredHeapCeilingMb,
                nativeHeadroomBytes   : floor.nativeHeadroomBytes,
                nodeHeadroomFloorBytes: floor.nodeHeadroomFloorBytes,
                effectiveFloorBytes   : floor.effectiveFloorBytes
            }
        }

        if (typeof isAuthorityHeld === 'function' && isAuthorityHeld() !== true) {
            throw createError({
                reason : 'runtime-authority-lost',
                message: `Authority moved while validating memory limit for '${target.serviceKey}'; refusing update-memory-limit.`,
                details: {serviceKey: target.serviceKey, operation: 'update-memory-limit', direction: resolvedDirection}
            })
        }

        if (typeof isEffectStillAdmitted === 'function' && isEffectStillAdmitted() !== true) {
            throw createError({
                reason : 'runtime-effect-not-admitted',
                message: `Memory ceiling update for '${target.serviceKey}' is no longer admitted by live evidence.`,
                details: {serviceKey: target.serviceKey, operation: 'update-memory-limit', direction: resolvedDirection}
            })
        }

        const response = await service.dockerRequest({
            method : 'POST',
            path   : `/containers/${encodeURIComponent(target.containerId)}/update`,
            headers: {'Content-Type': 'application/json'},
            body   : JSON.stringify({Memory: memoryLimitBytes, MemorySwap: memoryLimitBytes})
        });

        const data = resolvedDirection === 'lower'
            ? {
                updated           : true,
                direction         : 'lower',
                previousLimitBytes: liveLimitBytes,
                memoryLimitBytes,
                reason,
                workingSetFloor
            }
            : {updated: true, memoryLimitBytes, reason};

        return {
            ok   : true,
            data,
            proof: service.createProofMetadata({
                envelope : 'lifecycle-write',
                operation: 'update-memory-limit',
                target,
                reason
            }),
            statusCode: response.statusCode
        }
    })
}

/**
 * @summary Appends a CAS-chained deployment prescription for an applied ceiling move so
 * `materializeDeploymentPrescriptions.mjs` converges on subsequent redeploys without unlogged reversion.
 *
 * @param {Object} options
 * @returns {Promise<Object|null>} Appended prescription record, or `null` when authority moved.
 */
async function persistAppliedCeilingPrescription({
    ledgerPath,
    target,
    action,
    knob,
    values,
    context,
    liveLimitBytes,
    memoryLimitBytes,
    diagnosis,
    recoveryRunId,
    now,
    isAuthorityHeld,
    writeLog
}) {
    if (!ledgerPath) return null;

    if (typeof isAuthorityHeld === 'function' && isAuthorityHeld() !== true) {
        writeLog?.('WARN', `[RecoveryActuator] Authority moved before persisting ${target.id} ${action} prescription; skipping.`);
        return null
    }

    const
        existing = await readDeploymentPrescriptions(ledgerPath),
        active   = [...existing].reverse().find(record =>
            record.knob === knob &&
            record.targetIdentity?.kind === target.kind &&
            record.targetIdentity?.id === target.id
        ),
        observedAt = Math.max(
            Number.isFinite(now) ? now : Date.now(),
            Number.isFinite(active?.validatedAgainst?.observedAt) ? active.validatedAgainst.observedAt : 0
        ),
        result = await appendDeploymentPrescription({
            ledgerPath,
            producerPrincipal: 'recovery-actuator',
            now              : observedAt,
            prescription     : {
                prescriptionId          : `recovery-actuator:${target.id}:${action}:${randomUUID()}`,
                supersedesPrescriptionId: active?.prescriptionId ?? null,
                diagnosisId             : diagnosis?.diagnosisId ?? `recovery-actuator:${target.id}:${action}:${observedAt}`,
                recoveryRunId           : recoveryRunId ?? `recovery-actuator:${target.id}:${action}:${observedAt}`,
                targetIdentity          : {kind: target.kind, id: target.id},
                knob,
                values,
                validatedAgainst        : {
                    context,
                    observationFingerprint: `${target.id}:${action}:${liveLimitBytes}->${memoryLimitBytes}`,
                    observedAt
                }
            }
        });

    if (!result.appended && !result.replayed) {
        throw new Error(`Deployment prescription append refused for '${knob}': ${result.reason}`)
    }

    return result.record
}

/**
 * @summary Executes either `raise-ceiling` or `lower-ceiling` for a declared compose service with
 * NO restart: validates against live runtime state + closed registry, moves the live cgroup ceiling
 * through L0 `update-memory-limit`, and persists both the durable overlay and CAS-chained
 * deployment prescription.
 *
 * @param {Object} options
 * @returns {Promise<Object>}
 */
export async function executeBidirectionalCeilingAction({
    actuator,
    target,
    action,
    knob = null,
    knobValues = null,
    reason = null,
    now = Date.now(),
    diagnosis = null,
    recoveryRunId = null,
    isAuthorityHeld = null,
    isEffectStillAdmitted = null,
    observedPeakWorkingSetBytes = null
}) {
    const
        direction    = action === 'lower-ceiling' ? 'lower' : 'raise',
        defaultEntry = findContainerMemoryCeilingKnob(target.id),
        resolvedKnob = knob ?? defaultEntry?.knobName ?? null,
        descriptor   = resolvedKnob ? RECOVERY_KNOBS[resolvedKnob] : null;

    if (descriptor?.serviceKey !== target.id) {
        throw new Error(
            `Knob '${resolvedKnob}' addresses service '${descriptor?.serviceKey ?? 'none'}', not '${target.id}' — a ceiling intent cannot be re-aimed`
        )
    }

    if (!actuator.deploymentRuntimeAccessService?.readObserve || !actuator.deploymentRuntimeAccessService?.applyLifecycle) {
        throw new Error('Deployment runtime access service is unavailable')
    }

    const leafPaths = knobLeafPaths(resolvedKnob);

    if (leafPaths.length !== 1) {
        throw new Error(`Knob '${resolvedKnob}' declares ${leafPaths.length} leaves; a ceiling knob carries exactly one`)
    }

    if (direction === 'lower' && typeof isEffectStillAdmitted === 'function' && isEffectStillAdmitted() !== true) {
        const error = new Error(`Memory ceiling downscale is not admitted for '${target.id}'; refusing.`);

        error.reason = 'runtime-effect-not-admitted';
        throw error
    }

    const
        inspection     = await actuator.deploymentRuntimeAccessService.readObserve({serviceKey: target.id, operation: 'inspect'}),
        liveLimitBytes = Number(inspection.data?.HostConfig?.Memory),
        ctxKeys        = ceilingContextKeysForService(target.id);

    if (!Number.isFinite(liveLimitBytes)) {
        throw new Error(`Live memory limit for '${target.id}' is unreadable from inspect — refusing to ${direction} against an unknown bound`)
    }

    const context = {[ctxKeys.liveLimit]: liveLimitBytes};

    let effectivePeakWorkingSetBytes = null,
        effectiveFloorBytes          = null;

    if (direction === 'lower') {
        const
            statsResponse       = await actuator.deploymentRuntimeAccessService.readObserve({serviceKey: target.id, operation: 'stats'}),
            liveWorkingSetBytes = calculateWorkingSetBytes(statsResponse?.data);

        if (liveWorkingSetBytes === null) {
            throw new Error(`Live working-set memory for '${target.id}' is unreadable from stats — refusing to lower ceiling`)
        }

        const
            diagnosisFactPeak = diagnosis?.evidenceFacts?.find(
                fact => fact?.type === CONTAINER_HEALTH_FACT_TYPES.memoryOverprovisioned
            )?.details?.observedPeakWorkingSetBytes,
            callerPeak        = Number.isFinite(observedPeakWorkingSetBytes)
                ? observedPeakWorkingSetBytes
                : (Number.isFinite(diagnosisFactPeak) ? diagnosisFactPeak : 0);

        effectivePeakWorkingSetBytes          = Math.max(liveWorkingSetBytes, callerPeak);
        context[ctxKeys.observedPeakWorkingSet] = effectivePeakWorkingSetBytes;
        context[ctxKeys.direction]              = 'lower';

        let declaredHeapCeilingMb = null;

        if (descriptor.nodeHeadroom) {
            const parsed = parseDeclaredHeapCeilingMb(inspection.data?.Config?.Cmd);

            if (!Number.isFinite(parsed) || parsed <= 0) {
                throw new Error(`Declared V8 heap ceiling for Node service '${target.id}' is unreadable from inspect — refusing to lower ceiling`)
            }

            declaredHeapCeilingMb        = parsed;
            context[ctxKeys.declaredHeapMb] = declaredHeapCeilingMb
        }

        effectiveFloorBytes = computeCeilingWorkingSetFloorBytes({
            knob                       : resolvedKnob,
            observedPeakWorkingSetBytes: effectivePeakWorkingSetBytes,
            declaredHeapCeilingMb
        }).effectiveFloorBytes
    }

    actuator.assertAuthorityHeld({isAuthorityHeld, action, target});

    if (direction === 'lower' && typeof isEffectStillAdmitted === 'function' && isEffectStillAdmitted() !== true) {
        const error = new Error(`Memory ceiling downscale is no longer admitted for '${target.id}'; refusing.`);

        error.reason = 'runtime-effect-not-admitted';
        throw error
    }

    let selectedKnobValues = knobValues;

    if (selectedKnobValues === null || selectedKnobValues === undefined) {
        const selection = selectAutomaticKnobTransaction({knob: resolvedKnob, context, direction});

        if (!selection.valid) {
            throw new Error(`Automatic knob transaction refused for '${resolvedKnob}': ${selection.violations.join('; ')}`)
        }

        selectedKnobValues = selection.values
    } else {
        const validation = validateKnobTransaction({knob: resolvedKnob, values: selectedKnobValues, context});

        if (!validation.valid) {
            throw new Error(`Knob transaction refused for '${resolvedKnob}': ${validation.violations.join('; ')}`)
        }
    }

    const
        memoryLimitBytes = selectedKnobValues[leafPaths[0]],
        ledgerPath       = actuator.deploymentPrescriptionLedgerPath
            ?? path.join(actuator.recoveryOverrideDir, DEPLOYMENT_PRESCRIPTIONS_FILENAME);

    let overridePath = null;

    if (direction === 'raise') {
        const writeResult = await writeKnobOverride({
            context,
            knob       : resolvedKnob,
            overrideDir: actuator.recoveryOverrideDir,
            values     : selectedKnobValues,
            isAuthorityHeld
        });

        if (!writeResult.applied) {
            throw new Error(`Knob transaction refused for '${resolvedKnob}': ${writeResult.violations.join('; ')}`)
        }

        overridePath = writeResult.path
    }

    const update = await actuator.deploymentRuntimeAccessService.applyLifecycle({
        serviceKey: target.id,
        operation : 'update-memory-limit',
        memoryLimitBytes,
        reason    : reason || `recovery-actuator:${target.serviceKey}`,
        isAuthorityHeld,
        ...(direction === 'lower' ? {
            direction                  : 'lower',
            expectedLiveLimitBytes     : liveLimitBytes,
            observedPeakWorkingSetBytes: effectivePeakWorkingSetBytes,
            ...(typeof isEffectStillAdmitted === 'function' ? {isEffectStillAdmitted} : {})
        } : {})
    });

    if (direction === 'lower' && (typeof isAuthorityHeld !== 'function' || isAuthorityHeld() === true)) {
        const writeResult = await writeKnobOverride({
            context,
            knob       : resolvedKnob,
            overrideDir: actuator.recoveryOverrideDir,
            values     : selectedKnobValues,
            isAuthorityHeld
        });

        if (!writeResult.applied) {
            throw new Error(`Knob transaction refused for '${resolvedKnob}': ${writeResult.violations.join('; ')}`)
        }

        overridePath = writeResult.path
    }

    const prescription = await persistAppliedCeilingPrescription({
        ledgerPath,
        target,
        action,
        knob    : resolvedKnob,
        values  : selectedKnobValues,
        context,
        liveLimitBytes,
        memoryLimitBytes,
        diagnosis,
        recoveryRunId,
        now,
        isAuthorityHeld,
        writeLog: actuator.writeLog
    });

    const summary = direction === 'lower'
        ? {
            ceilingLower: {
                previousLimitBytes         : liveLimitBytes,
                memoryLimitBytes,
                observedPeakWorkingSetBytes: effectivePeakWorkingSetBytes,
                effectiveFloorBytes
            }
        }
        : {
            ceilingRaise: {
                previousLimitBytes: liveLimitBytes,
                memoryLimitBytes
            }
        };

    return {
        runtimeAccess: update.proof || null,
        knob         : resolvedKnob,
        overridePath,
        prescription,
        ...summary
    }
}

/**
 * @summary Inspects whether a heavy-maintenance lease or active ingestion/backfill blocks
 * memory ceiling downscaling. Fails closed on any inspection error.
 *
 * @param {Object} options
 * @param {Object|null} options.maintenanceBackpressureService
 * @param {Function|null} options.isHeavyMaintenanceLeaseActive
 * @param {Number} [options.now=Date.now()]
 * @param {Function|null} [options.writeLog=null]
 * @returns {{admitted: Boolean, active: Boolean, unreadable: Boolean, reason: String|null}}
 */
export function inspectHeavyMaintenanceDownscaleGate({
    maintenanceBackpressureService = null,
    isHeavyMaintenanceLeaseActive = null,
    now = Date.now(),
    writeLog = null
} = {}) {
    if (maintenanceBackpressureService?.getActiveHeavyMaintenanceTask) {
        let activeTask;

        try {
            activeTask = maintenanceBackpressureService.getActiveHeavyMaintenanceTask()
        } catch (error) {
            writeLog?.('ERROR', `[Orchestrator] Heavy-maintenance task inspection failed; blocking memory ceiling downscale: ${error.message}`);
            return {admitted: false, active: true, unreadable: true, reason: 'heavy-maintenance-task-inspection-failed'}
        }

        if (activeTask) {
            return {admitted: false, active: true, unreadable: false, reason: `heavy-maintenance-task-active:${activeTask}`}
        }
    }

    if (typeof isHeavyMaintenanceLeaseActive === 'function') {
        let leaseActive;

        try {
            leaseActive = isHeavyMaintenanceLeaseActive(now)
        } catch (error) {
            writeLog?.('ERROR', `[Orchestrator] Heavy-maintenance lease inspection failed; blocking memory ceiling downscale: ${error.message}`);
            return {admitted: false, active: true, unreadable: true, reason: 'heavy-maintenance-lease-inspection-failed'}
        }

        if (leaseActive) {
            return {admitted: false, active: true, unreadable: false, reason: 'heavy-maintenance-lease-active'}
        }
    }

    return {admitted: true, active: false, unreadable: false, reason: null}
}

/**
 * @summary Builds the `ContainerHealthDiagnosisService` `diagnosisConfig` payload from the
 * orchestrator's AiConfig leaves.
 * @param {Object} orchestratorConfig Resolved `AiConfig.orchestrator` subtree.
 * @returns {Object}
 */
export function buildContainerHealthDiagnosisConfig({diskPressure, memoryDownscale, memorySaturation, restartChurn}) {
    return {
        diskPressurePercent               : diskPressure.percent,
        diskPressureWindowMs              : diskPressure.windowMs,
        minReclaimableBuildCacheBytes     : diskPressure.minReclaimableBuildCacheBytes,
        memorySaturationPercent           : memorySaturation.percent,
        memorySaturationWindowMs          : memorySaturation.windowMs,
        memoryDownscaleLowWatermarkPercent: memoryDownscale.lowWatermarkPercent,
        memoryDownscaleHysteresisWindowMs : memoryDownscale.hysteresisWindowMs,
        restartChurnSeverity              : restartChurn.severity,
        restartChurnThreshold             : restartChurn.threshold,
        restartChurnWindowMs              : restartChurn.windowMs,
        storeMemorySaturationPercent      : memorySaturation.storePercent
    }
}

/**
 * @summary Builds a reusable heavy-maintenance downscale admission probe bound to an orchestrator.
 * @param {Object} orchestrator Orchestrator instance.
 * @returns {Function} `({now}) => {admitted, active, unreadable, reason}`
 */
export function createOrchestratorDownscaleProbe(orchestrator) {
    return ({now = Date.now()} = {}) => inspectHeavyMaintenanceDownscaleGate({
        maintenanceBackpressureService: orchestrator.maintenanceBackpressureService,
        isHeavyMaintenanceLeaseActive : ts => orchestrator.isHeavyMaintenanceLeaseActive(ts),
        now,
        writeLog                      : (level, msg) => orchestrator.writeLog(level, msg)
    })
}

/**
 * @summary Wraps `evaluateMemoryOverprovisioning` into a single-element fact array (or `[]`) via
 * the diagnosis service's `createFact`.
 * @param {Object} options
 * @returns {Object[]}
 */
export function buildMemoryOverprovisioningFacts({createFact, observedAt, ...params}) {
    const details = evaluateMemoryOverprovisioning(params);

    if (!details) return [];

    return [createFact({
        type         : CONTAINER_HEALTH_FACT_TYPES.memoryOverprovisioned,
        serviceKey   : params.serviceKey,
        observedAt,
        severity     : 'warning',
        authoritative: details.downscaleAdmitted === true,
        details
    })]
}
