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
 * Centralizes non-reclaimable working-set calculation (excluding `inactive_file`), peak-preserving
 * full-day working-set bucketing with dynamic retention sizing, contiguous watched-window
 * over-provisioning evaluation (zero silent holes), L0 `update-memory-limit` boundary enforcement,
 * persisted raise→lower downscale cooldown checks (with immediate raise-after-lower), and actuator
 * ceiling execution + prescription ledger persistence.
 *
 * All tunable policy thresholds (`memoryDownscale.lowWatermarkPercent`,
 * `memoryDownscale.hysteresisWindowMs`, `recoveryActuator.ceilingDownscaleCooldownMs`) remain owned
 * exclusively by `AiConfig` (ADR-0019) and are passed explicitly by callers — this module carries
 * zero hidden copies of config leaves and fails loudly when required settings are missing.
 */

/**
 * Canonical filename shared with `materializeDeploymentPrescriptions.mjs` and `deploy-pipeline.sh`.
 * @type {String}
 */
export const DEPLOYMENT_PRESCRIPTIONS_FILENAME = 'prescriptions.jsonl';

/**
 * Fixed wall-clock resolution (5 minutes) for peak-preserving working-set buckets. Not a tunable
 * AiConfig leaf — every bucket summarizes one 5-minute observation slot and contiguous bucket
 * indices across the hysteresis window prove the window was continuously watched without holes.
 * @type {Number}
 */
export const WORKING_SET_BUCKET_MS = 5 * 60 * 1000;

/**
 * @summary Derives the retained working-set bucket cap dynamically from the configured hysteresis
 * window and bucket width so multi-day windows are never truncated by a fixed ring cap.
 *
 * Adds 4 buckets of headroom beyond `Math.ceil(windowMs / bucketMs)` to accommodate boundary
 * alignment and in-progress slots while keeping memory bounded.
 *
 * @param {Number} windowMs Configured downscale hysteresis window in milliseconds.
 * @param {Number} [bucketMs=WORKING_SET_BUCKET_MS] Bucket width in milliseconds.
 * @returns {Number} Positive integer bucket retention cap (`>= 2`).
 */
export function deriveWorkingSetBucketRetentionCap(windowMs, bucketMs = WORKING_SET_BUCKET_MS) {
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
        throw new TypeError(`deriveWorkingSetBucketRetentionCap: windowMs must be a positive finite number, received ${JSON.stringify(windowMs)}`)
    }
    if (!Number.isFinite(bucketMs) || bucketMs <= 0) {
        throw new TypeError(`deriveWorkingSetBucketRetentionCap: bucketMs must be a positive finite number, received ${JSON.stringify(bucketMs)}`)
    }

    return Math.max(2, Math.ceil(windowMs / bucketMs) + 4)
}

/**
 * @summary Reports whether the configured memory-downscale hysteresis window and watermark are
 * valid and continuously watchable at the configured bridge poll cadence.
 *
 * Because contiguous bucket coverage requires at least one observation in every `bucketMs` slot
 * across `windowMs`, a bridge `writeIntervalMs` wider than `bucketMs` would skip buckets on every
 * poll and silently disable downscaling. Likewise a `lowWatermarkPercent` outside `(0, 100)` or a
 * `windowMs < bucketMs` cannot produce a valid watched window.
 *
 * @param {Object} options
 * @param {Number} options.windowMs Configured `orchestrator.memoryDownscale.hysteresisWindowMs`.
 * @param {Number} options.lowWatermarkPercent Configured `orchestrator.memoryDownscale.lowWatermarkPercent`.
 * @param {Number} options.writeIntervalMs Configured `orchestrator.deploymentStateBridge.writeIntervalMs`.
 * @param {Number} [options.bucketMs=WORKING_SET_BUCKET_MS] Working-set bucket width in milliseconds.
 * @param {Number|null} [options.maxBuckets=null] Optional explicit retention cap to validate; defaults to dynamic cap.
 * @returns {Object} Reachability verdict `{reachable, reason, windowMs, lowWatermarkPercent, writeIntervalMs, bucketMs, maxBuckets, maxSpannableMs}`.
 */
export function describeMemoryDownscaleWindowReachability({
    windowMs,
    lowWatermarkPercent,
    writeIntervalMs,
    bucketMs = WORKING_SET_BUCKET_MS,
    maxBuckets = null
} = {}) {
    if (!Number.isFinite(lowWatermarkPercent) || lowWatermarkPercent <= 0 || lowWatermarkPercent >= 100) {
        return {
            reachable     : false,
            reason        : 'invalid-low-watermark',
            windowMs,
            lowWatermarkPercent,
            writeIntervalMs,
            bucketMs,
            maxBuckets    : 0,
            maxSpannableMs: 0
        }
    }

    if (!Number.isFinite(bucketMs) || bucketMs <= 0 || !Number.isFinite(windowMs) || windowMs < bucketMs) {
        return {
            reachable     : false,
            reason        : 'invalid-hysteresis-window',
            windowMs,
            lowWatermarkPercent,
            writeIntervalMs,
            bucketMs,
            maxBuckets    : 0,
            maxSpannableMs: 0
        }
    }

    if (!Number.isFinite(writeIntervalMs) || writeIntervalMs <= 0 || writeIntervalMs > bucketMs) {
        return {
            reachable     : false,
            reason        : 'cadence-exceeds-bucket-width',
            windowMs,
            lowWatermarkPercent,
            writeIntervalMs,
            bucketMs,
            maxBuckets    : 0,
            maxSpannableMs: 0
        }
    }

    const resolvedMaxBuckets = maxBuckets === null || maxBuckets === undefined
        ? deriveWorkingSetBucketRetentionCap(windowMs, bucketMs)
        : maxBuckets;

    if (!Number.isInteger(resolvedMaxBuckets) || resolvedMaxBuckets < 2) {
        return {
            reachable     : false,
            reason        : 'invalid-bucket-retention-cap',
            windowMs,
            lowWatermarkPercent,
            writeIntervalMs,
            bucketMs,
            maxBuckets    : resolvedMaxBuckets,
            maxSpannableMs: 0
        }
    }

    const maxSpannableMs = (resolvedMaxBuckets - 1) * bucketMs,
          reachable      = windowMs <= maxSpannableMs;

    return {
        reachable,
        reason    : reachable ? null : 'retention-cap-shorter-than-window',
        windowMs,
        lowWatermarkPercent,
        writeIntervalMs,
        bucketMs,
        maxBuckets: resolvedMaxBuckets,
        maxSpannableMs
    }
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
 * Retained bucket count scales dynamically with `windowMs` via
 * {@link deriveWorkingSetBucketRetentionCap} rather than a fixed bucket ceiling.
 *
 * @param {Object} options
 * @param {Object[]} [options.buckets=[]] Existing retained buckets.
 * @param {Object|null} options.stats Docker stats sample.
 * @param {Number} options.observedAt Epoch milliseconds for this sample.
 * @param {String|null} options.containerId Proved container id shared by inspect/stats.
 * @param {Number|null} options.memoryLimitBytes Proved live cgroup ceiling (`HostConfig.Memory`).
 * @param {Number} options.windowMs Required hysteresis window length in milliseconds (from `AiConfig`).
 * @param {Number} [options.bucketMs=WORKING_SET_BUCKET_MS] Bucket width in milliseconds.
 * @param {Number|null} [options.maxBuckets=null] Optional explicit retention cap; defaults to dynamic cap from `windowMs`.
 * @returns {Object[]} Updated bucket array.
 */
export function recordWorkingSetObservation({
    buckets = [],
    stats,
    observedAt,
    containerId,
    memoryLimitBytes,
    windowMs,
    bucketMs = WORKING_SET_BUCKET_MS,
    maxBuckets = null
} = {}) {
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
        throw new TypeError(`recordWorkingSetObservation: windowMs must be a positive finite number, received ${JSON.stringify(windowMs)}`)
    }
    if (!Number.isFinite(bucketMs) || bucketMs <= 0) {
        throw new TypeError(`recordWorkingSetObservation: bucketMs must be a positive finite number, received ${JSON.stringify(bucketMs)}`)
    }

    const effectiveMaxBuckets = maxBuckets === null || maxBuckets === undefined
        ? deriveWorkingSetBucketRetentionCap(windowMs, bucketMs)
        : maxBuckets;

    if (!Number.isInteger(effectiveMaxBuckets) || effectiveMaxBuckets < 2) {
        throw new TypeError(`recordWorkingSetObservation: maxBuckets must be an integer >= 2, received ${JSON.stringify(effectiveMaxBuckets)}`)
    }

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
        bucketIndex = Math.floor(observedAt / bucketMs),
        last        = next.at(-1);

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
        retentionSpanMs = windowMs + bucketMs * 2,
        cutoffMs        = observedAt - retentionSpanMs;

    return next
        .filter(entry => entry.observedAtMs >= cutoffMs)
        .slice(-effectiveMaxBuckets)
}

/**
 * @summary Evaluates whether a ceiling-managed container (`chroma`) is sustained over-provisioned
 * and whether a working-set-safe downscale (`lower-ceiling`) is admitted.
 *
 * Enforces all four conditions of the bidirectional ceiling contract:
 * (a) proved live ceiling strictly above declared band floor;
 * (b) non-reclaimable working set (excluding `inactive_file`) strictly below `lowWatermarkPercent`
 *     across the trailing `hysteresisWindowMs` on one proved container incarnation and one unchanged
 *     live ceiling, with **contiguous `bucketMs` bucket coverage** across every bucket from
 *     `Math.floor((windowEndMs - hysteresisWindowMs) / bucketMs)` through
 *     `Math.floor(windowEndMs / bucketMs)` (zero silent holes — sparse endpoints or missing middle
 *     buckets return `null`);
 * (c) discrete lower step strictly above `observedPeakWorkingSet * safetyMargin`;
 * (d) zero active or unreadable heavy-maintenance lease or active ingestion/backfill.
 *
 * Required policy thresholds (`lowWatermarkPercent`, `hysteresisWindowMs`) carry no hidden fallback
 * defaults and throw `TypeError` when missing or out of domain (ADR-0019).
 *
 * @param {Object} options
 * @param {String} options.serviceKey Allowlisted Compose service key.
 * @param {Object|null} [options.inspect=null] Docker inspect payload.
 * @param {Object|null} [options.stats=null] Latest Docker stats sample.
 * @param {Object[]|null} [options.statsSamples=null] Raw stamped Docker stats samples.
 * @param {Object[]|null} [options.memoryWorkingSetSamples=null] Peak-preserving working-set buckets.
 * @param {String|null} [options.runtimeContainerId=null] Proved container incarnation id.
 * @param {Boolean|Object} [options.heavyMaintenanceActive=false] Active heavy-maintenance gate verdict.
 * @param {Number} options.lowWatermarkPercent Required low-watermark threshold in `(0, 100)`.
 * @param {Number} options.hysteresisWindowMs Required watched hysteresis window in milliseconds (`> 0`).
 * @param {Number} [options.bucketMs=WORKING_SET_BUCKET_MS] Bucket width in milliseconds.
 * @param {Object} [options.serviceClassification] Declared `{serviceClass, declared}` classification.
 * @returns {Object|null} Fact details payload when sustained over-provisioning holds, else `null`.
 */
export function evaluateMemoryOverprovisioning({
    serviceKey,
    inspect = null,
    stats = null,
    statsSamples = null,
    memoryWorkingSetSamples = null,
    runtimeContainerId = null,
    heavyMaintenanceActive = false,
    lowWatermarkPercent,
    hysteresisWindowMs,
    bucketMs = WORKING_SET_BUCKET_MS,
    serviceClassification = {serviceClass: 'transient', declared: false}
} = {}) {
    if (!Number.isFinite(lowWatermarkPercent) || lowWatermarkPercent <= 0 || lowWatermarkPercent >= 100) {
        throw new TypeError(
            `evaluateMemoryOverprovisioning: lowWatermarkPercent must be a finite number in (0, 100), received ${JSON.stringify(lowWatermarkPercent)}`
        )
    }

    if (!Number.isFinite(hysteresisWindowMs) || hysteresisWindowMs <= 0) {
        throw new TypeError(
            `evaluateMemoryOverprovisioning: hysteresisWindowMs must be a positive finite number, received ${JSON.stringify(hysteresisWindowMs)}`
        )
    }

    if (!Number.isFinite(bucketMs) || bucketMs <= 0) {
        throw new TypeError(
            `evaluateMemoryOverprovisioning: bucketMs must be a positive finite number, received ${JSON.stringify(bucketMs)}`
        )
    }

    const ceilingEntry = findContainerMemoryCeilingKnob(serviceKey);

    if (!ceilingEntry) return null;

    const
        rawSamples = Array.isArray(memoryWorkingSetSamples) && memoryWorkingSetSamples.length > 0
            ? memoryWorkingSetSamples
            : (Array.isArray(statsSamples) ? statsSamples : (stats ? [stats] : [])),
        samples    = rawSamples.filter(sample => sample && typeof sample === 'object');

    if (samples.length < 2) return null;

    const
        proved         = typeof runtimeContainerId === 'string' &&
            samples.every(sample => sample.containerId === runtimeContainerId),
        declaredLimit  = Number(inspect?.HostConfig?.Memory),
        liveLimitBytes = proved && Number.isFinite(declaredLimit) && declaredLimit > 0 ? declaredLimit : null;

    if (liveLimitBytes === null || liveLimitBytes <= ceilingEntry.leaf.min) {
        return null
    }

    const parsed = [];

    for (const sample of samples) {
        const
            sampleLimit = Number(sample.memoryLimitBytes ?? sample.memory_stats?.limit),
            endStamp    = sample.observedAtMs,
            startStamp  = Number.isFinite(sample.firstObservedAtMs) ? sample.firstObservedAtMs : endStamp,
            workingSet  = calculateWorkingSetBytes(sample);

        if (Number.isFinite(sampleLimit) && sampleLimit > 0 && sampleLimit !== liveLimitBytes) {
            return null
        }
        if (!Number.isFinite(startStamp) || !Number.isFinite(endStamp) || startStamp > endStamp || workingSet === null) {
            return null
        }

        const
            startBucket = Math.floor(startStamp / bucketMs),
            endBucket   = Math.floor(endStamp / bucketMs);

        // One sample/bucket may cover at most one `bucketMs` slot; a synthetic entry spanning
        // multiple buckets or carrying a mismatched `bucketIndex` cannot fabricate coverage.
        if (startBucket !== endBucket) {
            return null
        }
        if (sample.bucketIndex !== undefined && (!Number.isInteger(sample.bucketIndex) || sample.bucketIndex !== endBucket)) {
            return null
        }

        parsed.push({
            bucketIndex: endBucket,
            startStamp,
            endStamp,
            workingSet
        })
    }

    const
        windowEndMs         = Math.max(...parsed.map(entry => entry.endStamp)),
        windowStartMs       = windowEndMs - hysteresisWindowMs,
        firstRequiredBucket = Math.floor(windowStartMs / bucketMs),
        lastRequiredBucket  = Math.floor(windowEndMs / bucketMs),
        windowSamples       = parsed.filter(
            entry => entry.bucketIndex >= firstRequiredBucket && entry.bucketIndex <= lastRequiredBucket
        );

    if (windowSamples.length < 2) return null;

    const observedWindowMs = windowEndMs - Math.min(...windowSamples.map(entry => entry.startStamp));

    if (observedWindowMs < hysteresisWindowMs) {
        return null
    }

    const coveredBuckets = new Set();

    let observedPeakWorkingSetBytes = 0;

    for (const entry of windowSamples) {
        const ratioPercent = (entry.workingSet / liveLimitBytes) * 100;

        if (!(ratioPercent < lowWatermarkPercent)) {
            return null
        }

        coveredBuckets.add(entry.bucketIndex);
        if (entry.workingSet > observedPeakWorkingSetBytes) {
            observedPeakWorkingSetBytes = entry.workingSet
        }
    }

    // Refuse any silent hole: every `bucketMs` slot across `[firstRequiredBucket, lastRequiredBucket]`
    // must carry at least one verified low-watermark observation.
    for (let bucket = firstRequiredBucket; bucket <= lastRequiredBucket; bucket++) {
        if (!coveredBuckets.has(bucket)) {
            return null
        }
    }

    const
        peakWorkingSetPercent        = Math.round(((observedPeakWorkingSetBytes / liveLimitBytes) * 100) * 100) / 100,
        {knobName, descriptor, leaf} = ceilingEntry,
        ctxKeys                      = ceilingContextKeysForService(serviceKey),
        heavyMaintenanceBlocked      = heavyMaintenanceActive === true || Boolean(
            heavyMaintenanceActive &&
            typeof heavyMaintenanceActive === 'object' &&
            (heavyMaintenanceActive.active === true || heavyMaintenanceActive.unreadable === true)
        ),
        heavyMaintenanceReason       = heavyMaintenanceBlocked
            ? (typeof heavyMaintenanceActive?.reason === 'string' && heavyMaintenanceActive.reason.length > 0
                ? heavyMaintenanceActive.reason
                : 'heavy-maintenance-active')
            : null,
        context                      = {
            [ctxKeys.liveLimit]             : liveLimitBytes,
            [ctxKeys.observedPeakWorkingSet]: observedPeakWorkingSetBytes,
            [ctxKeys.direction]             : 'lower'
        },
        floor                        = computeCeilingWorkingSetFloorBytes({
            knob: knobName,
            observedPeakWorkingSetBytes
        }),
        selection                    = selectAutomaticKnobTransaction({
            knob     : knobName,
            context,
            direction: 'lower'
        }),
        proposedMemoryLimitBytes     = selection.values?.[leaf.path] ?? null,
        downscaleAdmitted            = selection.valid === true && !heavyMaintenanceBlocked,
        downscaleRefusalReason       = downscaleAdmitted
            ? null
            : heavyMaintenanceBlocked
                ? 'heavy-maintenance-active'
                : (!floor.valid ? floor.reason : 'insufficient-headroom-margin');

    return {
        metric               : 'memory',
        knob                 : knobName,
        serviceClass         : serviceClassification.serviceClass,
        serviceClassDeclared : serviceClassification.declared,
        memoryLimitBytes     : liveLimitBytes,
        ceilingMinBytes      : leaf.min,
        ceilingMaxBytes      : leaf.max,
        proposedMemoryLimitBytes,
        observedPeakWorkingSetBytes,
        peakWorkingSetPercent,
        lowWatermarkPercent,
        observedWindowMs,
        requiredWindowMs     : hysteresisWindowMs,
        bucketMs,
        observedBucketCount  : coveredBuckets.size,
        requiredBucketCount  : lastRequiredBucket - firstRequiredBucket + 1,
        sampleCount          : windowSamples.length,
        safetyMargin         : descriptor.safetyMargin,
        workingSetFloorBytes : floor.workingSetFloorBytes ?? null,
        effectiveFloorBytes  : floor.effectiveFloorBytes ?? null,
        heavyMaintenanceBlocked,
        heavyMaintenanceReason,
        downscaleAdmitted,
        downscaleRefusalReason,
        safetyViolations     : selection.valid ? [] : selection.violations
    }
}

/**
 * @summary Classifies collected `memory-overprovisioned` facts into either `lower-ceiling` or
 * `record` (unsafe margin or active heavy-maintenance lease).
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
 * @summary Evaluates persisted post-raise downscale cooldown in `heal-attempts.json` so a recent
 * emergency `raise-ceiling` cannot be immediately reversed by `lower-ceiling` across polls or
 * orchestrator restarts.
 *
 * Deliberately one-way: `raise-ceiling` after a `lower-ceiling` is **never** delayed, because
 * postponing an emergency headroom restoration risks clean-exit / OOM at saturation.
 *
 * `downscaleCooldownMs` carries no hidden default and throws `TypeError` when missing or negative
 * on a `lower-ceiling` evaluation (ADR-0019).
 *
 * @param {Object} options
 * @param {Object} options.attempts Persisted attempt state map.
 * @param {String} options.serviceKey Target service key.
 * @param {String} options.action Candidate action.
 * @param {Number} options.now Epoch milliseconds.
 * @param {Function} options.getAttemptKey Key builder `({serviceKey, action}) => String`.
 * @param {Number} options.downscaleCooldownMs Required cooldown (ms) after an applied raise before lowering.
 * @returns {{blocked: Boolean, backoffUntil: Number|null, reasonCode: String|null}}
 */
export function evaluateCeilingDirectionCooldown({
    attempts,
    serviceKey,
    action,
    now,
    getAttemptKey,
    downscaleCooldownMs
} = {}) {
    // Only `lower-ceiling` waits behind a prior `raise-ceiling`; `raise-ceiling` always proceeds
    // immediately so headroom restoration is never delayed after a shrink.
    if (action !== 'lower-ceiling') {
        return {blocked: false, backoffUntil: null, reasonCode: null}
    }

    if (!Number.isFinite(downscaleCooldownMs) || downscaleCooldownMs < 0) {
        throw new TypeError(
            `evaluateCeilingDirectionCooldown: downscaleCooldownMs must be a finite non-negative number for lower-ceiling, received ${JSON.stringify(downscaleCooldownMs)}`
        )
    }

    if (downscaleCooldownMs === 0) {
        return {blocked: false, backoffUntil: null, reasonCode: null}
    }

    const
        raiseState  = attempts?.[getAttemptKey({serviceKey, action: 'raise-ceiling'})],
        lastMovedAt = Number.isFinite(raiseState?.lastActionedAt)
            ? raiseState.lastActionedAt
            : (raiseState?.lastStatus === 'actioned' && Number.isFinite(raiseState?.lastAttemptAt)
                ? raiseState.lastAttemptAt
                : null);

    if (lastMovedAt === null) {
        return {blocked: false, backoffUntil: null, reasonCode: null}
    }

    const backoffUntil = lastMovedAt + downscaleCooldownMs;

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
 * boundary: closed registry target (`chroma`), finite band, explicit direction, per-target
 * serialization, optional live-limit CAS, live working-set floor on lowers, last-boundary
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

    const {knobName, leaf: ceilingLeaf} = ceilingEntry;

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

            const
                effectivePeakWorkingSetBytes = Math.max(
                    liveWorkingSetBytes,
                    Number.isFinite(observedPeakWorkingSetBytes) ? observedPeakWorkingSetBytes : 0
                ),
                floor                        = computeCeilingWorkingSetFloorBytes({
                    knob                       : knobName,
                    observedPeakWorkingSetBytes: effectivePeakWorkingSetBytes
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
                        effectiveFloorBytes        : floor.effectiveFloorBytes
                    }
                })
            }

            workingSetFloor = {
                liveWorkingSetBytes,
                effectivePeakWorkingSetBytes,
                safetyMargin        : floor.safetyMargin,
                workingSetFloorBytes: floor.workingSetFloorBytes,
                effectiveFloorBytes : floor.effectiveFloorBytes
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
 * @summary Appends a CAS-chained deployment prescription for an applied ceiling move using the
 * canonical `deploymentPrescriptionStore` schema consumed by `materializeDeploymentPrescriptions.mjs`.
 *
 * Note on container-vs-host boundary: on containerized planes this writes to the orchestrator's
 * container-owned `deployment-state` volume (`prescriptions.jsonl`), which is deliberately isolated
 * from the host-held `NEO_HOST_DEPLOYMENT_PRESCRIPTION_ROOT` (`active.env` / `deploy.lock`).
 * Bridging container-emitted prescriptions to the host materialization root is a separate host step.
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
        existing   = await readDeploymentPrescriptions(ledgerPath),
        active     = [...existing].reverse().find(record =>
            record.knob === knob &&
            record.targetIdentity?.kind === target.kind &&
            record.targetIdentity?.id === target.id
        ),
        observedAt = Math.max(
            Number.isFinite(now) ? now : Date.now(),
            Number.isFinite(active?.validatedAgainst?.observedAt) ? active.validatedAgainst.observedAt : 0
        ),
        result     = await appendDeploymentPrescription({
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
 * @summary Executes either `raise-ceiling` or `lower-ceiling` for a declared ceiling-managed
 * compose service (`chroma`) with NO restart: validates against live runtime state + closed
 * registry, moves the live cgroup ceiling through L0 `update-memory-limit`, and persists both the
 * durable overlay and CAS-chained `prescriptions.jsonl` record.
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

        effectivePeakWorkingSetBytes            = Math.max(liveWorkingSetBytes, callerPeak);
        context[ctxKeys.observedPeakWorkingSet] = effectivePeakWorkingSetBytes;
        context[ctxKeys.direction]              = 'lower';

        effectiveFloorBytes = computeCeilingWorkingSetFloorBytes({
            knob                       : resolvedKnob,
            observedPeakWorkingSetBytes: effectivePeakWorkingSetBytes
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
