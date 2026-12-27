/**
 * @module ai/daemons/orchestrator/services/containerHealthEvaluators
 * @summary Stateless, Neo-free pure evaluators, vocabularies, and coercion helpers for container health diagnosis.
 *
 * `ContainerHealthDiagnosisService` re-exports every public symbol so existing import paths remain unchanged.
 */
import {RECOVERY_KNOBS} from '../../../services/memory-core/helpers/recoveryKnobRegistry.mjs';

/**
 * @summary Proves that the configured native-Ollama endpoint is the Compose service this diagnosis
 * may restart. The endpoint and eligible service roster remain AiConfig-owned; this helper only
 * compares their injected/read-observed values. Ports are deliberately not pinned because
 * `NEO_OLLAMA_HOST` owns that deployment choice.
 * @param {String|null} configuredHost AiConfig-owned provider endpoint.
 * @param {String|null} observedHost Provider endpoint carried by the residency observation.
 * @param {String} serviceKey Candidate Compose service key.
 * @returns {Boolean}
 */
function isConfiguredComposeOllamaHost({configuredHost, observedHost, serviceKey}) {
    try {
        const configuredEndpoint = new URL(configuredHost),
              observedEndpoint   = new URL(observedHost),
              hasNoCredentials   = endpoint => endpoint.username === '' && endpoint.password === '';

        return ['http:', 'https:'].includes(observedEndpoint.protocol) &&
            configuredEndpoint.origin === observedEndpoint.origin &&
            observedEndpoint.hostname === serviceKey &&
            hasNoCredentials(configuredEndpoint) && hasNoCredentials(observedEndpoint);
    } catch {
        return false;
    }
}

/**
 * @summary The two service classes a heal decision can be reasoned about.
 *
 * Keyed by service key rather than by image, so a deployment that swaps the store implementation
 * keeps its classification.
 */
export const SERVICE_CLASSES = Object.freeze({store: 'store', transient: 'transient'});

/**
 * @summary Closed probe-mutation disposition vocabulary.
 *
 * A probe is either a read-only `observation` of its subject or an `intervention` that can mutate
 * what it observes (`abort-in-flight`, `occupy-slot`, `warm-or-evict`, `advance-state`).
 */
export const PROBE_DISPOSITIONS = Object.freeze({
    observation : 'observation',
    intervention: 'intervention'
});

/**
 * @summary Named side-effect classes for probes declared `intervention`.
 */
export const PROBE_INTERVENTION_EFFECTS = Object.freeze([
    'abort-in-flight',
    'occupy-slot',
    'warm-or-evict',
    'advance-state'
]);

const PROBE_METADATA_VALUE_KEYS = Object.freeze([
    'acknowledgeIntervention',
    'interventionAcknowledged',
    'interventionEffect',
    'probeEffects',
    'effects'
]);

/** @summary Normalizes an array or comma-delimited probe-effect list into trimmed non-empty strings. */
function normalizeEffectList(rawEffect) {
    const items = Array.isArray(rawEffect)
        ? toSafeArray(rawEffect)
        : typeof rawEffect === 'string' ? rawEffect.split(',') : [];

    return items.map(item => String(item).trim()).filter(Boolean);
}

/**
 * @summary Evaluates whether a probe envelope may back or corroborate an authoritative diagnosis fact.
 *
 * A probe declared `intervention` is a write disguised as a read: its result cannot
 * silently back an `authoritative: true` fact or corroborate an unhealthy restart unless the
 * consuming seam explicitly acknowledges the intervention (`acknowledgeIntervention: true` or
 * `interventionAcknowledged: true`) and records the disposition and named effect on `fact.details`.
 *
 * @param {Object} [options={}]
 * @param {Object|null} [options.probe] Probe result envelope (`endpointProbe`, `providerResidency`).
 * @param {Boolean} [options.defaultAuthoritative=true] Baseline authority before disposition gating.
 * @returns {{authoritative: Boolean, corroborationAdmitted: Boolean, details: Object}}
 */
export function resolveConsumedProbeAuthority({probe, defaultAuthoritative = true} = {}) {
    const rawDisposition   = firstSafeString(probe?.probeDisposition, probe?.disposition)?.trim() ?? null,
          effectList       = normalizeEffectList(probe?.interventionEffect ?? probe?.probeEffects ?? probe?.effects ?? null),
          normalizedEffect = effectList.length > 0 ? effectList.join(', ') : null,
          baselineAuth     = Boolean(defaultAuthoritative),
          admit            = (details = {}) => ({authoritative: baselineAuth, corroborationAdmitted: true, details}),
          withDisposition  = (probeDisposition, admitted, authorityWithdrawnReason = null) => ({
              authoritative        : baselineAuth && admitted,
              corroborationAdmitted: admitted,
              details              : {
                  probeDisposition,
                  interventionEffect      : normalizedEffect,
                  interventionAcknowledged: admitted,
                  ...(authorityWithdrawnReason ? {authorityWithdrawnReason} : {})
              }
          });

    if (!rawDisposition) {
        const metadataDropped = isObjectRecord(probe) && (
            Object.hasOwn(probe, 'probeDisposition') ||
            Object.hasOwn(probe, 'disposition') ||
            probe.declaredProbeDisposition === PROBE_DISPOSITIONS.intervention ||
            probe.name === 'direct-endpoint-probe' ||
            PROBE_METADATA_VALUE_KEYS.some(key => probe[key] !== undefined)
        );

        return metadataDropped ? withDisposition(null, false, 'missing-probe-disposition') : admit();
    }

    if (rawDisposition === PROBE_DISPOSITIONS.observation) {
        return effectList.length > 0
            ? withDisposition(PROBE_DISPOSITIONS.observation, false, 'observation-declares-effects')
            : admit({probeDisposition: PROBE_DISPOSITIONS.observation});
    }

    if (rawDisposition === PROBE_DISPOSITIONS.intervention) {
        const acknowledged             = probe?.acknowledgeIntervention === true || probe?.interventionAcknowledged === true,
              invalidEffect            = effectList.find(effect => !PROBE_INTERVENTION_EFFECTS.includes(effect)),
              authorityWithdrawnReason = !effectList.length
                  ? 'missing-intervention-effect'
                  : invalidEffect
                      ? `invalid-intervention-effect:${invalidEffect}`
                      : !acknowledged ? 'unacknowledged-intervention-probe' : null;

        return withDisposition(PROBE_DISPOSITIONS.intervention, !authorityWithdrawnReason, authorityWithdrawnReason);
    }

    return withDisposition(toSafeScalar(rawDisposition), false, 'invalid-probe-disposition');
}

/**
 * @summary The V8 fatal line that NAMES a heap exhaustion, on one line, strictly.
 *
 * Both shapes V8 emits — `Reached heap limit` and `Ineffective mark-compacts near heap limit` —
 * carry `JavaScript heap out of memory` on the same `FATAL ERROR:` line, so requiring the pair is
 * strict without enumerating V8's wording variants.
 *
 * **This replaced an exit-code discriminator, and the reason generalises.** No abort code carries
 * heap semantics: it names the manner of death, never its cause, and its value is not even stable
 * across base images — the canonical `mc-server` image exits `139` where a host Node exits `134`,
 * and it exits `139` whether or not a ceiling was declared. The log line is the only observation
 * that says *heap*.
 * @member {RegExp} HEAP_FATAL_LINE
 */
export const HEAP_FATAL_LINE = /FATAL ERROR:[^\n]*JavaScript heap out of memory/;

/**
 * @summary EXHAUSTIVE service classification, declared per key rather than inferred from absence.
 *
 * Covers every key in `orchestrator.deploymentRuntimeAccess.allowedServices`, which is the roster
 * the bridge actually iterates (`DeploymentStateBridgeService.getServiceKeys()` falls back to it).
 * A spec asserts that coverage, so adding a service to the roster without classifying it fails a
 * test instead of silently inheriting a policy.
 *
 * The previous shape was a `Set` of store keys, and absence meant transient. Two defects followed.
 * **It was not total:** only `chroma` and a non-existent `'model'` were ever exercised, while
 * `kb-server` and `mc-server` were unclassified, so a future store-backed service would silently
 * receive the 90% transient threshold it cannot survive. **And it was not immutable:**
 * `Object.freeze` on a `Set` locks own properties while `add`/`delete` mutate an internal slot, so
 * `Object.isFrozen` returned `true` on a set whose membership was still writable — a
 * false-assurance guarantee, which is worse than none. A frozen plain object genuinely resists
 * writes, and the spec proves it by attempting them rather than by asserting the predicate.
 */
export const SERVICE_CLASS_BY_KEY = Object.freeze({
    // The corpus IS the workload: resident memory tracks rows already persisted, so nothing can be
    // shed and a restart frees nothing durable.
    'chroma'         : SERVICE_CLASSES.store,
    'chat-model'     : SERVICE_CLASSES.transient,
    'embedding-model': SERVICE_CLASSES.transient,
    'kb-server'      : SERVICE_CLASSES.transient,
    'mc-server'      : SERVICE_CLASSES.transient,
    'local-model'    : SERVICE_CLASSES.transient
});

/**
 * @summary Classifies a service key, reporting whether the classification was DECLARED.
 *
 * `validateServiceKey` accepts any safe string rather than a roster member, so the key space is
 * unbounded and an unknown key must not silently acquire transient policy. It still defaults to
 * transient — that preserves existing behaviour and refusing would make the diagnosis path fail on
 * an unrecognised deployment — but `declared: false` travels with it so the guess is recorded in
 * the emitted evidence instead of disappearing.
 *
 * @param {String} serviceKey
 * @returns {Object} `{serviceClass, declared}`
 */
export function classifyServiceKey(serviceKey) {
    const declaredClass = Object.hasOwn(SERVICE_CLASS_BY_KEY, serviceKey)
        ? SERVICE_CLASS_BY_KEY[serviceKey]
        : null;

    return {
        serviceClass: declaredClass ?? SERVICE_CLASSES.transient,
        declared    : declaredClass !== null
    };
}

/**
 * @summary True when the service's memory footprint is a function of STORED data.
 *
 * The distinction decides which heal is coherent. For transient work, pressure comes from arrival
 * rate, so shedding relieves it. For a store, prescribing `throttle-shed` is not merely
 * ineffective — it is the one class of service for which no available action could have worked.
 *
 * @param {String} serviceKey
 * @returns {Boolean}
 */
export function isStoreBackedService(serviceKey) {
    return classifyServiceKey(serviceKey).serviceClass === SERVICE_CLASSES.store;
}

export const DEFAULT_CONTAINER_HEALTH_DIAGNOSIS_CONFIG = Object.freeze({
    cpuSaturationPercent   : 90,
    // The share of CPU scheduling periods in which the container exhausted its quota. A service that
    // hits its cap in bursts averages below `cpuSaturationPercent` while waiting on the scheduler in a
    // quarter of all periods, which a sampled percent cannot show and throttling counters state directly.
    cpuThrottledRatio      : 0.25,
    memorySaturationPercent: 90,
    // Stores cross their ceiling by GROWING, monotonically and predictably, so the transient
    // threshold is late for them: at sustained 90% the remaining headroom is smaller than one
    // ingestion batch, and the store exits cleanly rather than being OOM-killed — no crash
    // signature, no second chance. 80% leaves room to raise the ceiling before the next batch
    // rather than after the corpus has already stopped being able to complete.
    storeMemorySaturationPercent: 80,
    minAuthoritativeFacts       : 2,
    minResourceSamples          : 2,
    // Restarts within the window, on one container generation, before churn is reported. Three is
    // chosen to sit above ordinary transients (one restart is noise; two can be a slow dependency
    // coming up) and far below a real loop, which reached 977. The window bounds it to RECENT churn:
    // a container that restarted repeatedly last month and has been stable since is not sick now.
    restartChurnSeverity : 'critical',
    restartChurnThreshold: 3,
    restartChurnWindowMs : 900000,
    // The SHARED diagnosis clock: the CPU sustained window, the container cold-start gate, and every
    // provider-activity freshness bound read this one value. It is deliberately NOT the memory
    // window — see `memorySaturationWindowMs`, which was briefly folded into this leaf and silently
    // retimed five unrelated gates from 30s to 120s while the PR that did it claimed to touch only
    // memory. A metric-specific window belongs to its metric.
    sampleWindowMs            : 30000,
    // Memory's OWN sustained window. Separate from `sampleWindowMs` because it is the value that
    // licenses a single memory fact to degrade a service on its own, and because widening it must
    // not move a CPU or provider clock. Its default matches the span the shipped sample retention
    // can actually produce — a window nothing can span is a detector that never fires; see
    // `describeMemoryWindowReachability`.
    memorySaturationWindowMs     : 30000,
    // Plane-wide Docker / data-mount disk-pressure thresholds and build-cache hygiene bounds.
    diskPressurePercent          : 90,
    diskPressureWindowMs         : 30000,
    minReclaimableBuildCacheBytes: 1024 * 1024 * 1024
});

/**
 * @summary Evaluates passive container CPU, Ollama residency, and bounded provider demand into a
 * residual-load verdict (`{severity, authoritative, details}`) or `null` when excluded and silent.
 *
 * The CPU observation is container-scoped; `/api/ps` contributes only resident model identity.
 * Consequently any accounted native-Ollama activity vetoes recovery — this layer cannot prove
 * which resident runner owns the container CPU. Missing, stale, truncated, contradictory, or
 * cold-start evidence yields an advisory verdict and can never license a restart.
 *
 * @param {Object} options
 * @returns {{severity: String, authoritative: Boolean, details: Object}|null}
 */
export function evaluateOllamaResidualLoad({
    serviceKey,
    inspect,
    statsSamples,
    providerActivity,
    providerResidency,
    providerResidencyEligible,
    runtimeContainerId,
    observedAt,
    cpuFactId,
    sampleWindowMs,
    configuredHost,
    targetIdentity
}) {
    const availableModels = toSafeArray(providerResidency?.availableModels),
          residentRoles   = [
              {role: 'chat',      model: toSafeString(providerResidency?.model)},
              {role: 'embedding', model: toSafeString(providerResidency?.embeddingModel)}
          ]
              .filter(role => role.model)
              .map(role => ({...role, resident: availableModels.includes(role.model)})),
          startedAt       = parseTimestampMs(inspect?.State?.StartedAt),
          containerAgeMs  = startedAt !== null ? observedAt - startedAt : null,
          baseDetails     = {
              observationSource         : 'deployment-runtime+provider-activity-ledger+ollama-api-ps',
              subjectIdentity           : {kind: 'compose-service', id: serviceKey},
              targetIdentity,
              runtimeContainerId        : toSafeString(runtimeContainerId),
              provider                  : toSafeString(providerResidency?.provider),
              roles                     : residentRoles,
              availableModels,
              providerActivityObservedAt: toSafeNumber(providerActivity?.observedAt),
              providerActivitySinceMs   : toSafeNumber(providerActivity?.sinceMs),
              containerAgeMs,
              cpuFactId
          },
          verdict         = (severity, authoritative, details) => ({severity, authoritative, details: {...baseDetails, ...details}}),
          advisory        = (reasonCode, details = {}) => verdict('warning', false, {...details, reasonCode});

    if (providerResidencyEligible !== true) {
        // Generic CPU saturation must not manufacture an Ollama advisory. A declined residual
        // path becomes visible when upstream actually supplied provider evidence for a service
        // the configured roster excludes.
        return (!providerResidency && !providerActivity) ? null : advisory('provider-residency-service-not-configured');
    }
    if (!providerResidency) return advisory('provider-residency-unavailable');

    const residencyAuthority = resolveConsumedProbeAuthority({probe: providerResidency, defaultAuthoritative: true});
    if (!residencyAuthority.corroborationAdmitted) {
        return advisory(
            residencyAuthority.details.authorityWithdrawnReason || 'unacknowledged-intervention-probe',
            residencyAuthority.details
        );
    }
    if (providerResidency?.provider !== 'ollama') return advisory('provider-not-ollama');
    if (!isConfiguredComposeOllamaHost({configuredHost, observedHost: providerResidency.host, serviceKey})) {
        return advisory('provider-endpoint-target-mismatch');
    }
    if (targetIdentity?.kind !== 'compose-service' || targetIdentity.id !== serviceKey) {
        return advisory('subject-identity-mismatch');
    }
    if (!hasProvedContainerIncarnation(normalizeStatsSamples({stats: null, statsSamples}), runtimeContainerId)) {
        return advisory('stats-incarnation-unbounded');
    }
    if (containerAgeMs === null || containerAgeMs < sampleWindowMs) {
        return advisory(containerAgeMs === null ? 'container-age-unknown' : 'container-cold-start');
    }
    if (providerResidency?.ready !== true || residentRoles.length === 0 || !residentRoles.some(role => role.resident)) {
        return advisory('resident-model-evidence-unavailable');
    }
    if (providerActivity?.status !== 'ok') return advisory('provider-activity-unavailable');

    const projectionAgeMs = Number.isFinite(providerActivity.observedAt)
        ? observedAt - providerActivity.observedAt
        : null;

    if (projectionAgeMs === null || projectionAgeMs < 0 || projectionAgeMs > sampleWindowMs) {
        return advisory('provider-activity-stale', {projectionAgeMs});
    }
    if (!Number.isFinite(providerActivity.sinceMs) || providerActivity.sinceMs < sampleWindowMs) {
        return advisory('provider-activity-lookback-too-short');
    }
    if (!isActivitySliceBounded(
        providerActivity.inFlight,
        providerActivity.totalInFlight,
        providerActivity.inFlightTruncated
    )) {
        return advisory('provider-activity-in-flight-unbounded');
    }

    const liveOllama = providerActivity.inFlight.filter(activity => activity?.provider === 'ollama');
    if (liveOllama.length > 0) {
        return advisory('provider-demand-in-flight', {
            inFlight: liveOllama.map(activity => ({
                activityId    : toSafeString(activity.activityId),
                service       : toSafeString(activity.service),
                operationStage: toSafeString(activity.operationStage),
                role          : toSafeString(activity.role),
                model         : toSafeString(activity.model),
                elapsedMs     : toSafeNumber(activity.elapsedMs)
            }))
        });
    }

    if (!isActivitySliceBounded(
        providerActivity.recentCompletions,
        providerActivity.totalRecentCompletions,
        providerActivity.recentCompletionsTruncated,
        {allowTruncatedBefore: observedAt - sampleWindowMs}
    )) {
        return advisory('provider-activity-recent-unbounded');
    }

    const recentOllama = providerActivity.recentCompletions.filter(activity => {
        if (activity?.provider !== 'ollama') return false;
        const completedAt = parseTimestampMs(activity.completedAt);

        return completedAt !== null && observedAt - completedAt >= 0 &&
            observedAt - completedAt <= sampleWindowMs;
    });

    if (recentOllama.length > 0) {
        return advisory('provider-demand-recently-settled', {
            recentCompletions: recentOllama.map(activity => ({
                activityId : toSafeString(activity.activityId),
                role       : toSafeString(activity.role),
                model      : toSafeString(activity.model),
                completedAt: activity.completedAt
            }))
        });
    }

    return verdict('critical', residencyAuthority.authoritative, {
        reasonCode   : 'sustained-unexplained-ollama-load',
        projectionAgeMs,
        totalInFlight: providerActivity.totalInFlight,
        ...residencyAuthority.details
    });
}

/**
 * @summary Evaluates recent restart churn for one container generation.
 *
 * **Why this is not a healthcheck.** A Docker healthcheck evaluates the *current incarnation*, and
 * during a restart loop every incarnation is genuinely alive — a plane observed at 977 restarts was
 * reporting `running` and `healthy` with a 28-second-old process. No point-in-time probe of any kind
 * can express churn, because churn is a property *across* incarnations. That is why this reads a
 * counter against a persisted baseline instead.
 *
 * **Generation semantics.** `RestartCount` is per container and resets when a container is recreated,
 * so the baseline is keyed to the container id. A recreate starts a new generation and reports no
 * churn — which is correct, and is also what stops a deploy from looking like a fault. The inverse
 * matters just as much: without the id key, a stale baseline from a previous container would make a
 * healthy new one look like it had churned the moment it started.
 *
 * **Planned restarts are subtracted, not detected.** A lifecycle `restart` action increments the same
 * container's count legitimately. This function cannot tell an actuator-initiated restart from a
 * crash, so the caller passes how many it caused. Guessing here would produce exactly the false
 * positive that retires a signal: an alarm that fires on every deploy is disabled within a week, and
 * then the blind spot is back with an alarm on top of it.
 *
 * @param {Object} options
 * @param {Object} [options.inspect] Docker inspect payload.
 * @param {Object} [options.baseline] Prior `{containerId, restartCount, observedAt}`, or null on first look.
 * @param {Number} [options.plannedRestarts] Restarts the caller itself initiated since the baseline.
 * @param {Number} [options.threshold] Restarts within the window before churn is reported.
 * @param {Number} [options.windowMs] Window length.
 * @param {Number} [options.observedAt] Observation timestamp.
 * @returns {Object} `{churning, unplannedRestarts, elapsedMs, generationReset, readable, nextBaseline}`
 */
export function evaluateRestartChurn({
    inspect,
    baseline = null,
    plannedRestarts = 0,
    threshold = DEFAULT_CONTAINER_HEALTH_DIAGNOSIS_CONFIG.restartChurnThreshold,
    windowMs = DEFAULT_CONTAINER_HEALTH_DIAGNOSIS_CONFIG.restartChurnWindowMs,
    observedAt = Date.now()
} = {}) {
    const containerId  = toSafeString(inspect?.Id),
          restartCount = toSafeNumber(inspect?.RestartCount),
          churnVerdict = ({churning = false, elapsedMs = 0, generationReset = false, nextBaseline = baseline, readable = true, unplannedRestarts = 0} = {}) => ({
              churning, elapsedMs, generationReset, nextBaseline, readable, unplannedRestarts
          });

    // An unreadable inspect is unknown, never "no churn" — the caller routes it to the existing
    // runtime-read-failed path rather than letting absence read as health.
    if (!containerId || restartCount === null) return churnVerdict({readable: false});

    const nextBaseline = {containerId, observedAt, restartCount};

    // A new generation: adopt it as the baseline and report nothing. There is no history to compare
    // against yet, and the recreate that produced it is the most common reason to be here.
    if (!baseline || baseline.containerId !== containerId) {
        return churnVerdict({generationReset: true, nextBaseline});
    }

    const elapsedMs = observedAt - baseline.observedAt;

    // Past the window, re-anchor. Churn is a rate, so an old baseline would let long-ago restarts
    // accumulate into a verdict about today.
    if (elapsedMs > windowMs) return churnVerdict({elapsedMs, nextBaseline});

    const observed          = Math.max(0, restartCount - baseline.restartCount),
          unplannedRestarts = Math.max(0, observed - Math.max(0, plannedRestarts));

    // Hold the baseline inside the window so restarts accumulate against a fixed anchor.
    // Re-anchoring on every observation would reset the count faster than it could ever reach
    // the threshold, and the check would be green forever.
    return churnVerdict({churning: unplannedRestarts >= threshold, elapsedMs, unplannedRestarts});
}

/** @summary Calculates container CPU utilization percentage from a Docker stats sample. */
export function calculateDockerCpuPercent(stats) {
    const
        cpuStats    = stats.cpu_stats || {},
        preCpuStats = stats.precpu_stats || {},
        cpuDelta    = Number(cpuStats.cpu_usage?.total_usage) - Number(preCpuStats.cpu_usage?.total_usage),
        systemDelta = Number(cpuStats.system_cpu_usage) - Number(preCpuStats.system_cpu_usage);

    if (!Number.isFinite(cpuDelta) || !Number.isFinite(systemDelta) || cpuDelta <= 0 || systemDelta <= 0) {
        return null;
    }

    const onlineCpus = Number(cpuStats.online_cpus) ||
        (Array.isArray(cpuStats.cpu_usage?.percpu_usage) ? cpuStats.cpu_usage.percpu_usage.length : 1);

    return (cpuDelta / systemDelta) * onlineCpus * 100;
}

/**
 * @summary The container's CPU quota in whole-CPU units (`HostConfig.NanoCpus` / 1e9), or `null`
 * when none is set. Docker's percent counts cores, so a container capped at one CPU tops out near
 * 100 and one capped at four near 400; the quota is what makes a percent comparable to a threshold.
 * @param {Object|null} inspect Docker inspect payload.
 * @returns {Number|null}
 */
export function resolveCpuQuota(inspect) {
    const nanoCpus = Number(inspect?.HostConfig?.NanoCpus);

    return Number.isFinite(nanoCpus) && nanoCpus > 0 ? nanoCpus / 1e9 : null;
}

/**
 * @summary The share of CPU scheduling periods in which the container exhausted its quota, across the
 * sampled window, from the cumulative `cpu_stats.throttling_data` counters every Docker stats sample
 * carries. The counters reset with the container, so a window that crosses a restart is unmeasured
 * rather than negative, and a container with no quota accrues no periods and is unmeasured too.
 * @param {Object[]} samples Docker stats samples in observation order, stamped with `observedAtMs`.
 * @returns {{measured: Boolean, ratio: (Number|null), periods: (Number|null), throttledPeriods: (Number|null), throttledTimeMs: (Number|null), observedWindowMs: (Number|null)}}
 */
export function summarizeCpuThrottling(samples) {
    const firstData        = samples[0]?.cpu_stats?.throttling_data,
          lastData         = samples.at(-1)?.cpu_stats?.throttling_data,
          periods          = Number(lastData?.periods) - Number(firstData?.periods),
          throttledPeriods = Number(lastData?.throttled_periods) - Number(firstData?.throttled_periods),
          throttledTimeNs  = Number(lastData?.throttled_time) - Number(firstData?.throttled_time),
          observedWindowMs = Number(samples.at(-1)?.observedAtMs) - Number(samples[0]?.observedAtMs);

    if (samples.length < 2 || !Number.isFinite(periods) || !Number.isFinite(throttledPeriods) || periods <= 0 || throttledPeriods < 0) {
        return {measured: false, ratio: null, periods: null, throttledPeriods: null, throttledTimeMs: null, observedWindowMs: null};
    }

    return {
        measured        : true,
        ratio           : throttledPeriods / periods,
        periods,
        throttledPeriods,
        throttledTimeMs : Number.isFinite(throttledTimeNs) && throttledTimeNs >= 0 ? throttledTimeNs / 1e6 : null,
        observedWindowMs: Number.isFinite(observedWindowMs) ? observedWindowMs : null
    };
}

/**
 * @summary Attributes a container death to V8 heap exhaustion from evidence that NAMES a heap.
 *
 * Two observations, both already produced by `DeploymentStateBridgeService` from the same
 * `Config.Cmd` and the same allowlisted log read — this re-derives neither:
 *
 * - **the strict fatal line** (`HEAP_FATAL_LINE`) — the only evidence that says *heap*;
 * - **`nodeCommand`** — whether the process had a V8 heap to exhaust at all.
 *
 * Both are required. The line alone would attribute a tail that captured another container's
 * output, or a service that merely logs the phrase; `nodeCommand` alone says nothing about how the
 * process died.
 *
 * **`declaredHeapCeilingMb` is deliberately NOT part of the discriminator.** A missing
 * `--max-old-space-size` proves the ceiling is UNDECLARED, never that the process is non-Node — and
 * undeclared-Node is exactly the population the originating incident came from, so scoping to the
 * ceiling would blind this to the case it exists for. The ceiling is a supporting fact that
 * licenses stronger *wording*, never the attribution itself.
 *
 * Tri-state, and `null` is load-bearing: logs disabled, an unreadable command, or a divergent
 * command means the question was never asked, which must read as absence of signal rather than as a
 * negative. `unavailableReason` travels with it so a reader can tell a disabled channel from a
 * non-heap death — the two are opposite facts that a bare `false` would merge.
 * @param {Object} options
 * @param {Object|null} options.logs Bounded log summary (`{text, truncated, incarnationBounded, …}`) from the bridge. `incarnationBounded` must be `true` before a match may attribute.
 * @param {Boolean|null} options.nodeCommand Whether `Config.Cmd` invoked Node.
 * @param {Number|null} [options.declaredHeapCeilingMb=null] Declared ceiling, when observable.
 * @param {Boolean|null} [options.oomKilled=null] Whether the kernel reclaimed the container.
 * @returns {Object} `{heapExhaustion, unavailableReason, declaredHeapCeilingMb}`
 */
export function classifyHeapExhaustion({logs, nodeCommand, declaredHeapCeilingMb = null, oomKilled = null}) {
    const result = (heapExhaustion, unavailableReason = null, ceiling = null) => ({
        declaredHeapCeilingMb: ceiling,
        heapExhaustion,
        unavailableReason
    });

    // The command decides whether the question is even meaningful, so an unreadable one cannot
    // produce a negative — a non-Node VERDICT and an unread command are different facts.
    if (nodeCommand === null || nodeCommand === undefined) return result(null, 'command-unreadable');

    // A positive negative: the process had no V8 heap, so it cannot have exhausted one.
    if (nodeCommand === false) return result(false);

    if (!logs || typeof logs.text !== 'string') return result(null, 'logs-unavailable');

    const matched = HEAP_FATAL_LINE.test(logs.text);

    // The kernel and V8 are making CONTRADICTORY claims about the same death, and this payload
    // cannot adjudicate: either V8 exhausted its heap and the container was reaped afterwards, or
    // the cgroup killed a container whose log slice still carries an older fatal line. Recording
    // `oomKilled` beside a confident heap verdict would publish the contradiction as agreement, so
    // an unresolvable conflict is absence of signal — never the weaker of the two answers.
    if (matched && oomKilled === true) return result(null, 'evidence-conflict');

    // A truncated tail that does NOT match cannot distinguish "no heap death" from "the line fell
    // outside the window", so it must not answer. A truncated tail that DOES match is conclusive —
    // truncation cannot manufacture the line.
    if (!matched && logs.truncated === true) return result(null, 'log-tail-truncated');

    // The Docker log stream spans RESTARTS. An unbounded slice can therefore carry a fatal line from
    // an earlier incarnation above a healthy boot above an unrelated current crash, and a match
    // anywhere in it would name the wrong cause with full confidence — the same
    // wider-than-the-thing-it-names defect this diagnosis path exists to remove, one layer down.
    //
    // So a match only attributes when the producer states the slice belongs to the stopped run.
    // Until it does, this refuses rather than guesses: a matching line that cannot be proven to
    // belong to this incarnation is unavailable evidence, never a weaker heap verdict.
    if (matched && logs.incarnationBounded !== true) return result(null, 'log-incarnation-unbounded');

    // Only a numeric ceiling licenses wording that implicates a DECLARED ceiling; an undeclared
    // Node service still attributes, without claiming a bound it never had.
    return result(matched, null, matched && Number.isFinite(declaredHeapCeilingMb) ? declaredHeapCeilingMb : null);
}

/**
 * @summary The memory a container holds that the kernel will not reclaim first: `usage` minus the inactive
 * file cache, as `docker stats` counts it. The kernel drops inactive file pages before it OOM-kills a cgroup,
 * so a store that reads its files through the page cache would otherwise show that cache as exhaustion.
 * A sample without the counter keeps its raw usage.
 * @param {Object} stats Docker stats sample.
 * @returns {Number|null} Bytes, or null when the usage is unreadable.
 */
export function calculateDockerMemoryInUseBytes(stats) {
    const
        usage    = Number(stats?.memory_stats?.usage),
        inactive = Number(stats?.memory_stats?.stats?.inactive_file);

    if (!Number.isFinite(usage) || usage < 0) return null;

    return Number.isFinite(inactive) && inactive >= 0 && inactive < usage ? usage - inactive : usage;
}

/**
 * @summary A container's memory in use against its limit, in percent. See {@link calculateDockerMemoryInUseBytes}.
 * @param {Object} stats Docker stats sample.
 * @returns {Number|null}
 */
export function calculateDockerMemoryPercent(stats) {
    const
        inUse = calculateDockerMemoryInUseBytes(stats),
        limit = Number(stats?.memory_stats?.limit);

    if (inUse === null || !Number.isFinite(limit) || limit <= 0) {
        return null;
    }

    return (inUse / limit) * 100;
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

    return proved && Number.isFinite(declared) && declared > 0 ? declared : null;
}

/**
 * @summary Returns the declared registry ceiling max in bytes for a store service, or `null` if none exists.
 * @param {String} serviceKey
 * @returns {Number|null}
 */
export function resolveStoreMemoryCeilingMaxBytes(serviceKey) {
    for (const descriptor of Object.values(RECOVERY_KNOBS)) {
        if (descriptor?.serviceKey !== serviceKey || descriptor.leaves?.length !== 1) continue;

        const leaf = descriptor.leaves[0];

        if (leaf.role === 'ceiling' && leaf.resource === 'container-memory' && Number.isFinite(leaf.max)) {
            return leaf.max;
        }
    }

    return null;
}

/**
 * @summary Old-generation usage against the ceiling the process was DECLARED with — the ratio a Node
 * service actually dies on.
 *
 * **Both terms are moved, not just made more precise.** `calculateDockerMemoryPercent` above pairs
 * container usage with the container limit; that pair is honest about container pressure and says
 * nothing about a heap. Using it to anticipate a heap death is a cross-scope ratio: the process aborts
 * when V8 old space reaches `--max-old-space-size`, while container usage at that instant is the
 * ceiling *plus* young generation, native allocations, the binary and off-heap `Buffer`s. Measured on
 * this deployment, a 768 MiB ceiling under a 1 GiB limit at a 90% threshold means the container fact
 * can only fire first if that non-heap remainder reaches **153.6 MiB and sustains** — so the detector's
 * sensitivity to a heap death is a function of NON-heap memory. It protects a bloated service and
 * misses a lean one. That inversion is why the numerator had to change scope rather than the threshold
 * change value.
 *
 * **The denominator is the DECLARED ceiling and never `heapSizeLimitBytes`.** The reported limit is the
 * obvious V8-scoped candidate and it is a trap that would reproduce this defect one layer in, wearing a
 * V8-scoped name: it sits **above** the declaration by exactly `3 × max-semi-space-size`, and V8 sizes
 * the semi-space from the memory limit it detects at startup — `+3 / +48 / +96 / +192` MiB at a
 * 512m / 1g / 2g / 4g cgroup, saturating. At the shipped configuration that is 816 against a declared
 * 768: a 6.25% overstatement of headroom the process does not have. The offset cannot be corrected for,
 * because it is a stepped function of a limit this code neither sets nor reads.
 *
 * **Fail-closed on anything but a declared ceiling.** `undeclared` and `ambiguous` both yield `null`
 * rather than a substituted bound: a process with no observable declaration has no denominator, and
 * inventing one would put a number nobody measured inside the evidence a heal decision reads. `null`
 * means "not computable here", never "healthy" — the caller must not coerce it.
 *
 * @param {Object|null} observation A `process-heap-observation` record's `observation` payload.
 * @returns {Number|null} Percent of the declared old-generation ceiling in use, or `null`.
 */
export function calculateHeapSaturationPercent(observation) {
    if (!observation || observation.state !== 'observed' || observation.ceilingState !== 'declared') {
        return null;
    }

    const
        // Old generation ONLY. `usedHeapBytes` folds in the young generation, which is collected on a
        // different cadence and bounded by a different flag, so it would move the numerator for
        // reasons unrelated to the exhaustion this ratio exists to anticipate.
        usedBytes    = Number(observation.oldGenerationUsedBytes),
        ceilingBytes = Number(observation.declaredCeilingBytes);

    if (!Number.isFinite(usedBytes) || !Number.isFinite(ceilingBytes) || usedBytes < 0 || ceilingBytes <= 0) {
        return null;
    }

    return (usedBytes / ceilingBytes) * 100;
}

/** @summary Normalizes single-sample or windowed stats inputs into a filtered record array. */
export function normalizeStatsSamples({stats, statsSamples}) {
    if (Array.isArray(statsSamples)) {
        return statsSamples.filter(isObjectRecord);
    }

    return isObjectRecord(stats) ? [stats] : [];
}

/** @summary Parses an ISO timestamp string to finite epoch milliseconds, or `null` when invalid. */
function parseTimestampMs(iso) {
    const parsed = Date.parse(iso ?? '');
    return Number.isFinite(parsed) ? parsed : null;
}

/** @summary Verifies that a bounded provider-activity slice accounts for every row in its window. */
function isActivitySliceBounded(list, totalCount, truncated, {allowTruncatedBefore = null} = {}) {
    if (!isNonNegativeInteger(totalCount) || !Array.isArray(list) || typeof truncated !== 'boolean') return false;
    if (!truncated) return totalCount === list.length;

    const oldestReturnedAt           = list.length > 0 ? parseTimestampMs(list.at(-1)?.completedAt) : null,
          hiddenRowsPredateCpuWindow = Number.isFinite(allowTruncatedBefore) &&
              totalCount > list.length &&
              oldestReturnedAt !== null &&
              oldestReturnedAt < allowTruncatedBefore;

    return hiddenRowsPredateCpuWindow;
}

/**
 * @summary Resolves the active memory-saturation threshold for a service class.
 * @param {String} serviceClass Service classification (`store` or `transient`).
 * @param {Object} config Resolved diagnosis configuration values.
 * @returns {Number}
 */
export function resolveMemorySaturationThreshold(serviceClass, config) {
    return serviceClass === SERVICE_CLASSES.store
        ? config.storeMemorySaturationPercent
        : config.memorySaturationPercent;
}

/**
 * @summary Measures elapsed span in milliseconds across finite timestamps (0 when fewer than two exist).
 * @param {Number[]} finiteStamps Finite epoch millisecond stamps.
 * @returns {Number}
 */
export function measureTimestampSpan(finiteStamps) {
    return finiteStamps.length > 1 ? Math.max(...finiteStamps) - Math.min(...finiteStamps) : 0;
}

/**
 * @summary Computes rounded timestamp coverage ratio, or `null` when no samples exist.
 * @param {Number} stampedCount Count of finite timestamps.
 * @param {Number} totalCount Total sample count.
 * @returns {Number|null}
 */
export function calculateStampCoverage(stampedCount, totalCount) {
    return totalCount > 0 ? roundMetric(stampedCount / totalCount) : null;
}

/**
 * @summary Checks whether every sample carries the proved runtime container id.
 * @param {Object[]} samples Normalized Docker stats samples.
 * @param {String|null} runtimeContainerId Proved container id.
 * @returns {Boolean}
 */
export function hasProvedContainerIncarnation(samples, runtimeContainerId) {
    return typeof runtimeContainerId === 'string' &&
        samples.length > 0 &&
        samples.every(sample => sample.containerId === runtimeContainerId);
}

/**
 * @summary Builds the shared sustained-window metric fields for CPU, memory, and disk facts.
 * @param {Object} options
 * @param {String} options.metric Metric identifier (`cpu`, `memory`, or `disk`).
 * @param {Number} options.threshold Applied percentage threshold.
 * @param {Number} options.sampleCount Sample count in the window.
 * @param {Object} options.window Result from `summarizeSustainedWindow`.
 * @param {Number} options.requiredWindowMs Enforced window floor in milliseconds.
 * @returns {Object}
 */
export function buildSustainedWindowDetails({metric, threshold, sampleCount, window, requiredWindowMs}) {
    return {
        metric,
        threshold,
        sampleCount,
        observedWindowMs: window.observedWindowMs,
        requiredWindowMs,
        minPercent      : window.min,
        maxPercent      : window.max,
        meanPercent     : window.mean
    };
}

/**
 * @summary Normalizes an optional Docker `system df` inventory bucket to a zeroed default record.
 * @param {Object|null} bucket Raw `df` category bucket.
 * @param {Boolean} [withInUseCount=false] Whether to include `inUseCount` on the fallback record.
 * @returns {Object}
 */
export function normalizeDiskBucket(bucket, withInUseCount = false) {
    return isObjectRecord(bucket)
        ? bucket
        : {activeCount: 0, totalCount: 0, ...(withInUseCount ? {inUseCount: 0} : {}), totalSizeBytes: 0, reclaimableBytes: 0};
}

/**
 * @summary Summarizes a sample window, requiring a MEASURED elapsed span rather than a sample count.
 *
 * This previously took no timestamps: `sustained` was `every(value >= threshold)` gated only on how
 * MANY samples arrived, while the emitted evidence stamped `sampleWindowMs` from config as though it
 * had been observed. Two samples collected milliseconds apart therefore satisfied a "sustained
 * 30-second window" and the fact said so.
 *
 * That matters beyond tidiness because single-fact sufficiency for a store's memory saturation is
 * justified by the window doing the corroboration a second fact would otherwise provide. An
 * unenforced window cannot discharge that argument — the reasoning was sound and the implementation
 * had not earned it.
 *
 * @param {Object}   options
 * @param {Number[]} options.values Metric percentages, one per sample.
 * @param {Number}   options.threshold Percentage every sample must meet.
 * @param {Number}   options.expectedCount Sample count floor.
 * @param {Number[]} [options.timestamps=[]] Per-sample observation times in epoch ms. Absent or
 *     single-valued yields a zero span, which cannot satisfy a positive `minWindowMs` — unstamped
 *     samples fail closed rather than inheriting a window they never demonstrated.
 * @param {Number}   [options.minWindowMs=0] Minimum measured span. `0` preserves count-only
 *     behaviour for callers that have no temporal claim to make.
 * @returns {Object} `{sustained, min, max, mean, observedWindowMs}` — the span is returned so the
 *     caller reports what was measured instead of what was configured.
 */
export function summarizeSustainedWindow({values, threshold, expectedCount, timestamps = [], minWindowMs = 0}) {
    if (values.length < expectedCount || values.length === 0) {
        return {sustained: false, min: null, max: null, mean: null, observedWindowMs: null};
    }

    const
        finiteStamps     = timestamps.filter(Number.isFinite),
        // A span needs two distinct observations. One stamp (or none) is zero elapsed time, not an
        // unknown one, so it must not pass a positive floor.
        observedWindowMs = measureTimestampSpan(finiteStamps),
        // FULL coverage, not merely two stamps. Filtering non-finite entries out silently narrowed the
        // claim: three values carrying two stamps 30s apart produced `observedWindowMs = 30000` and
        // passed a 30s floor, while the third sample was never timed at all. The span was then asserted
        // over samples no clock had witnessed — the same defect this window was added to close, one
        // level in. A partial-coverage span is UNKNOWN, and an unknown span cannot satisfy a floor.
        stampCoverage    = finiteStamps.length / values.length,
        // `minWindowMs <= 0` keeps the count-only semantics unstamped callers rely on, so the coverage
        // requirement binds exactly where a temporal claim is actually being made.
        windowSatisfied  = minWindowMs <= 0 ? true : stampCoverage === 1 && observedWindowMs >= minWindowMs,
        min              = Math.min(...values),
        max              = Math.max(...values),
        mean             = values.reduce((sum, value) => sum + value, 0) / values.length;

    return {
        sustained: values.every(value => value >= threshold) && windowSatisfied,
        min      : roundMetric(min),
        max      : roundMetric(max),
        mean     : roundMetric(mean),
        observedWindowMs,
        // Reported so a fact can say WHY a window failed: an under-length span and a partially
        // stamped one are different conditions, and collapsing them would make the next diagnosis
        // of this exact bug start from scratch.
        stampCoverage: roundMetric(stampCoverage)
    };
}

/** @summary Rounds a numeric metric to two decimal places. */
function roundMetric(value) {
    return Math.round(value * 100) / 100;
}

/** @summary Replaces characters unsafe for diagnosis/fact identifiers with underscores. */
export function sanitizeId(value) {
    return String(value).replace(/[^a-zA-Z0-9_.-]/g, '_');
}

/** @summary Checks whether a value is a non-null object. */
export function isObjectRecord(value) {
    return Boolean(value && typeof value === 'object');
}

/** @summary Returns a string value or a fallback when not a string. */
export function toSafeString(value, fallback = null) {
    return typeof value === 'string' ? value : fallback;
}

/** @summary Returns the first string argument, or `null` when none is a string. */
export function firstSafeString(...values) {
    return values.find(value => typeof value === 'string') ?? null;
}

/** @summary Returns a boolean value or `null` when not a boolean. */
export function toSafeBoolean(value) {
    return typeof value === 'boolean' ? value : null;
}

/** @summary Checks whether a value is a non-negative integer. */
function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

/** @summary Coerces an arbitrary value to a safe scalar primitive or truncated JSON string. */
export function toSafeScalar(value) {
    if (value === null || value === undefined) return null;
    if (['string', 'number', 'boolean'].includes(typeof value)) return value;

    return JSON.stringify(value).slice(0, 256);
}

/** @summary Coerces an array into a list of non-null safe scalars. */
export function toSafeArray(value) {
    return Array.isArray(value) ? value.map(toSafeScalar).filter(item => item !== null) : [];
}

/** @summary Coerces a plain object's values into safe scalars. */
export function toSafeObject(value) {
    if (!isObjectRecord(value) || Array.isArray(value)) return {};

    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toSafeScalar(item)]));
}

/** @summary Returns a finite number or `null`. */
export function toSafeNumber(value) {
    return Number.isFinite(value) ? value : null;
}

/**
 * @summary Flattens `Config.Cmd` to searchable text, tolerating the array and string forms Docker uses.
 * @param {String[]|String} cmd `Config.Cmd`, as Docker returns it.
 * @returns {String}
 */
function commandText(cmd) {
    return Array.isArray(cmd) ? cmd.join(' ') : typeof cmd === 'string' ? cmd : '';
}

/**
 * @summary Reads the V8 old-space ceiling a container was STARTED with, from its command.
 *
 * Three states, and the third is the point. `Config.Cmd` records the argument the container was
 * launched with; when a command has several `node` invocations (the overlay/no-overlay branches the
 * MCP servers carry) it does NOT say which branch is executing. So a divergent pair is not a
 * value to choose between — reporting either one would be a guess with a number attached. It
 * reports `'unknown'` instead, and the caller treats that as "not observable", never as a reading.
 *
 * This is what the container was TOLD, never what V8 enforces. No V8-scoped metric exists for a
 * sibling container anywhere in `ai/`, so the field name says `declared` and means it.
 *
 * @param {String[]|String} cmd `Config.Cmd`, as Docker returns it.
 * @returns {Number|String|null} the agreed ceiling in MB · `'unknown'` when declarations diverge ·
 * `null` when none is declared.
 */
export function parseDeclaredHeapCeilingMb(cmd) {
    const
        text     = commandText(cmd),
        declared = [...text.matchAll(/--max-old-space-size=(\d+)/g)].map(match => Number(match[1]));

    if (declared.length === 0)      return null;
    if (new Set(declared).size > 1) return 'unknown';

    return declared[0];
}

/**
 * @summary Whether a container's command launches Node at all.
 *
 * A missing heap ceiling only means something for a **Node** service — `chroma` runs
 * `["run", "/config.yaml"]` and has no V8 to bound, so an undeclared-ceiling finding against it
 * would be noise the reader has to learn to ignore.
 *
 * Derived from the command rather than inferred from the image name. The image is a **proxy** for
 * runtime — it holds until someone adds a Node service on a different base or a non-Node entrypoint
 * to the shared image, and then it holds silently and wrongly. The command is the direct
 * observation.
 *
 * @param {String[]|String} cmd `Config.Cmd`, as Docker returns it.
 * @returns {Boolean}
 */
export function isNodeCommand(cmd) {
    return /(^|[\s;&|"'`(])node(\s|$)/.test(commandText(cmd));
}

/**
 * @summary Names the Node services that were started with no declared heap ceiling.
 *
 * Pure on purpose — the enclosing `collectBridgeDiagnostics` reads `AiConfig` and runtime-holder
 * state, so folding this inline would make the rule testable only through a live service. The rule
 * is the part worth guarding.
 *
 * Three populations are deliberately NOT findings:
 * - **non-Node** services — nothing with a V8 heap to bound.
 * - **`'unknown'`** — divergent declarations mean the ceiling could not be OBSERVED. Listing it
 *   would publish *observed an absence* where the truth is *could not observe*.
 * - an **unreadable `inspect`** — a failed read is already reported as a degraded service.
 *
 * @param {Object[]} services Per-service snapshots carrying `summarizeInspect()` output.
 * @returns {String[]} service keys, in input order.
 */
export function selectUndeclaredHeapCeilingServices(services) {
    return (Array.isArray(services) ? services : [])
        .filter(service => service?.inspect?.nodeCommand === true &&
                           service?.inspect?.declaredHeapCeilingMb === null)
        .map(service => service.serviceKey);
}
