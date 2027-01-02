/**
 * @module ai/services/shared/embeddingProbe
 * @summary Consumer-agnostic embedding probe with a caller-owned deadline, bounded public
 * failure receipts, and a lifecycle-owned retry-gated producer. Service-specific health
 * surfaces own config resolution and outward payload formatting.
 */

import {createBoundedRetryGate} from './boundedRetryGate.mjs';

const EMBEDDING_PROBE_PUBLIC_REASON_MAX_LENGTH = 96;

/**
 * @summary Closed provider-code vocabulary admitted onto public embedding-health receipts.
 *
 * This is deliberately distinct from Knowledge Base's durable `KB_*` failure-code translator:
 * this attempt boundary preserves only bounded operational meaning for a health response, while the
 * durable translator mints provenance-safe codes for tenant-repo checkpoints. Keeping the two
 * vocabularies separate prevents a health helper from importing a Knowledge Base persistence policy;
 * listing every admitted provider code here prevents a third, implicit classifier from emerging.
 * @type {Object}
 */
const EMBEDDING_PROBE_FAILURE_CLASSIFICATIONS = Object.freeze({
    ABORT_ERR                        : 'upstream-abort',
    ECONNREFUSED                     : 'provider-unreachable',
    EMBEDDING_MODEL_NOT_RESIDENT     : 'model-not-resident',
    EMBEDDING_PROBE_TIMEOUT          : 'consumer-probe-timeout',
    OPENAI_COMPATIBLE_REQUEST_TIMEOUT: 'provider-timeout',
    PROVIDER_TIMEOUT                 : 'provider-timeout',
    // Provider DEATH, not provider failure, and the difference decides what a consumer may conclude.
    // `provider-unreachable` above means the connection never came up — ambient, and the lane may be
    // fine once it does. These four mean the connection came up, the request was accepted, and the
    // process went away mid-answer: an OOM kill leaves exactly this trace. That is direct evidence
    // the lane cannot serve THIS input, which is the one conclusion a recovery probe exists to draw.
    ECONNRESET                : 'provider-died',
    EPIPE                     : 'provider-died',
    ERR_STREAM_PREMATURE_CLOSE: 'provider-died',
    UND_ERR_SOCKET            : 'provider-died'
});

/**
 * @summary Bytes per token for the estimate-space heuristic every admission site already uses.
 * @type {Number}
 */
const BYTES_PER_TOKEN_HEURISTIC = 3;

/**
 * @summary Default share of the admitted band a cadence probe exercises.
 *
 * Not a preference — a cost/discrimination trade priced from the incident that produced this
 * helper. Peak memory for one non-causal embedding request scales with the SQUARE of its token
 * count: measured on the offending image, idle 7.69 GiB and a single 13,980-token embed peaking at
 * 24.14 GiB, so ~16.45 GiB marginal at that size. At fraction `f` of a 28,672-token band the
 * marginal cost is `16.45 × (28672f / 13980)²` GiB — roughly 4.3 GiB at 0.25, and 17.3 GiB at 0.50,
 * which is the size that was doing the killing.
 *
 * 0.25 buys ~354× the discrimination of the constant it replaces (5,309 estimate-tokens against a
 * 44-byte canary) at roughly a quarter of the killing request's marginal footprint.
 *
 * It is a DEFAULT this module owns and every caller may override, not a config leaf: the arithmetic
 * above is deployment-specific, but no deployment has asked to tune it yet, and a leaf nobody sets
 * is a knob to maintain rather than a value to read. What makes that safe is the reporting — the
 * probe carries whichever fraction it used onto its verdict, so `healthy` is never readable as
 * healthy-at-full-size regardless of who chose the number.
 * @type {Number}
 */
export const EMBEDDING_PROBE_BAND_FRACTION = 0.25;

/**
 * @summary Builds a probe input sized from the lane's admitted band, and describes what it built.
 *
 * Pure. The band arrives resolved from the caller's entrypoint — this helper never reads config.
 *
 * A fixed short string is the one input guaranteed not to discriminate: the failure mode is
 * size-dependent, so a probe three orders of magnitude below the workload certifies a property
 * nobody asked about. The generated text is deliberately varied rather than one character repeated,
 * because a run-length-trivial input is exactly what a tokenizer collapses.
 *
 * **`sized: false` is a reading, not a fallback.** When the band cannot be resolved the probe still
 * runs — refusing to probe would remove a signal — but it says it ran unsized, so a consumer can
 * see that `healthy` means "the plane answered" rather than "the lane can serve admitted work".
 * @param {Object} [options]
 * @param {Number|null} [options.estimateBandTokens=null] Estimate-space band from
 *     `resolveEmbeddingAdmissionBand`, or `null` when the deployment declares no resolvable ceiling.
 * @param {Number} [options.fraction=EMBEDDING_PROBE_BAND_FRACTION] Share of the band to exercise.
 * @param {String} [options.marker='neo-embedding-probe'] Leading identifier, so the input is
 *     recognisable in a provider log.
 * @returns {{estimateTokens: Number, fraction: Number|null, input: String, sized: Boolean}}
 */
export function buildEmbeddingProbeInput({
    estimateBandTokens = null,
    fraction           = EMBEDDING_PROBE_BAND_FRACTION,
    marker             = 'neo-embedding-probe'
} = {}) {
    const
        bandResolved     = Number.isFinite(estimateBandTokens) && estimateBandTokens > 0,
        fractionResolved = Number.isFinite(fraction) && fraction > 0 && fraction <= 1;

    if (!bandResolved || !fractionResolved) {
        return {estimateTokens: Math.ceil(marker.length / BYTES_PER_TOKEN_HEURISTIC), fraction: null, input: marker, sized: false}
    }

    const
        estimateTokens = Math.max(1, Math.floor(estimateBandTokens * fraction)),
        targetBytes    = estimateTokens * BYTES_PER_TOKEN_HEURISTIC,
        // Varied by construction: a repeated character compresses in the tokenizer, which would put
        // the real token count far below the estimate the caller thinks it asked for.
        filler         = ' lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor';

    let input = marker;

    while (input.length < targetBytes) {
        input += `${filler} ${input.length}`
    }

    return {estimateTokens, fraction, input: input.slice(0, targetBytes), sized: true}
}

/**
 * @summary Creates the structural caller-owned deadline error shared by embedding-probe consumers.
 * @param {String} operationLabel Bounded diagnostic label.
 * @param {Number} timeoutMs Consumer-owned deadline in milliseconds.
 * @returns {Error}
 */
export function createEmbeddingProbeTimeoutError(operationLabel, timeoutMs) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new TypeError(`Embedding probe timeoutMs must be a positive number, got ${timeoutMs}`);
    }

    const error = new Error(`${operationLabel} timed out after ${timeoutMs}ms`);
    error.code           = 'EMBEDDING_PROBE_TIMEOUT';
    error.operationLabel = operationLabel;
    error.timeoutMs      = timeoutMs;

    return error;
}

/**
 * @summary Maps provider failures to a bounded public receipt without exposing provider payloads.
 * @param {Error} error Embedding failure observed by the health consumer.
 * @returns {{error: String, errorClassification: String, errorCode: String}}
 */
export function describeEmbeddingProbeFailure(error) {
    const candidateCode = error?.name === 'AbortError' ? 'ABORT_ERR' : error?.code,
          knownCode     = Object.hasOwn(EMBEDDING_PROBE_FAILURE_CLASSIFICATIONS, candidateCode)
              ? candidateCode
              : 'EMBEDDING_PROVIDER_ERROR',
          errorClassification = EMBEDDING_PROBE_FAILURE_CLASSIFICATIONS[knownCode] || 'provider-failure';

    return {
        error    : `${errorClassification}:${knownCode}`.substring(0, EMBEDDING_PROBE_PUBLIC_REASON_MAX_LENGTH),
        errorClassification,
        errorCode: knownCode
    };
}

/**
 * @summary Projects a probe result's coverage fields, or their honest absence.
 *
 * Exported so the producer, the process-owned snapshot and the bridge all read the SAME three keys
 * from one place. They were previously written twice and dropped in between, which is how the public
 * surface ended up declaring coverage it never carried.
 * @param {Object|null} result A `buildEmbeddingProbeBlock` result, or null when none is being reported.
 * @returns {{probeBandFraction: Number|null, probeEstimateTokens: Number|null, probeSized: Boolean}}
 */
export function projectProbeCoverage(result) {
    return {
        probeBandFraction  : Number.isFinite(result?.probeBandFraction) ? result.probeBandFraction : null,
        probeEstimateTokens: Number.isSafeInteger(result?.probeEstimateTokens) ? result.probeEstimateTokens : null,
        probeSized         : result?.probeSized === true
    }
}

/**
 * @summary Probes one explicitly supplied embedding path and returns a health-safe result block.
 * @probeDisposition intervention (abort-in-flight, occupy-slot, advance-state)
 *
 * This module owns only the attempt boundary: deadline, abort propagation, dimension validation,
 * and bounded failure classification. Consumers own provider/config selection, scheduling,
 * backoff, and the policy that maps observations into their public health envelope. The numeric
 * deadline travels beside the signal so provider clients cannot substitute a shorter aggregate
 * retry horizon; the signal remains the whole-call cancellation authority.
 *
 * @param {Object} options
 * @param {Object} options.cfg Provider config carrying `embeddingProvider` and `vectorDimension`.
 * @param {Function} options.embedText Explicit embedding call seam.
 * @param {String} options.input Probe text.
 * @param {String} options.operationLabel Bounded diagnostic label.
 * @param {String} [options.operationStage] Optional provider-activity operation stage forwarded to `embedText`.
 * @param {Function} [options.now=Date.now] Time source for deterministic tests.
 * @param {Object|null} [options.probeSize=null] Optional `buildEmbeddingProbeInput` coverage descriptor.
 * @param {Object} [options.providerActivityRecorder] Optional service-specific activity recorder forwarded to `embedText`.
 * @param {String} [options.service] Optional owning service identifier forwarded to `embedText`.
 * @param {Number} options.timeoutMs Max time to wait for the provider.
 * @returns {Promise<{status: String, provider: String, dimensions: Number|null,
 *     expectedDimensions: Number|null, durationMs: Number, error: String|undefined,
 *     errorClassification: String|undefined, errorCode: String|undefined}>}
 */
export async function buildEmbeddingProbeBlock({
    cfg,
    embedText,
    input,
    operationLabel,
    operationStage,
    now = Date.now,
    probeSize = null,
    providerActivityRecorder,
    service,
    timeoutMs
} = {}) {
    if (!cfg || typeof cfg !== 'object') {
        throw new TypeError('buildEmbeddingProbeBlock: cfg is required');
    }
    if (typeof embedText !== 'function') {
        throw new TypeError('buildEmbeddingProbeBlock: embedText is required');
    }
    if (typeof input !== 'string' || input.length === 0) {
        throw new TypeError('buildEmbeddingProbeBlock: input is required');
    }
    if (typeof operationLabel !== 'string' || operationLabel.length === 0) {
        throw new TypeError('buildEmbeddingProbeBlock: operationLabel is required');
    }

    const readNow            = typeof now === 'function' ? now : () => (typeof now === 'number' ? now : now.getTime()),
          startedAt          = readNow(),
          provider           = cfg.embeddingProvider || 'openAiCompatible',
          expectedDimensions = cfg.vectorDimension ?? null,
          // Echoed on EVERY return path, success included. A verdict that does not carry the size it
          // exercised is the defect this parameter exists to close: `healthy` then reads as an
          // unqualified pass over whatever the caller happened to send.
          //
          // Absent when the caller supplies no `probeSize`, rather than emitted as nulls. The other
          // consumers of this helper are healthcheck WRITE CANARIES — deliberately liveness-only,
          // deliberately tiny, and not consumed as readiness for real work. Widening their public
          // payload would be a change to two other services' health contracts to describe a size
          // they never claimed to exercise. The surface that IS read as readiness — the tenant
          // recovery probe's bridge projection — declares the fields explicitly instead, so absence
          // is a reading exactly where a reading is owed.
          sizeBlock          = probeSize
              ? {probeEstimateTokens: probeSize.estimateTokens ?? null, probeBandFraction: probeSize.fraction ?? null, probeSized: probeSize.sized === true}
              : {};

    let timeoutId;

    try {
        const controller    = new AbortController(),
              timeoutError  = createEmbeddingProbeTimeoutError(operationLabel, timeoutMs),
              deadline      = new Promise((_, reject) => {
                  timeoutId = setTimeout(() => {
                      reject(timeoutError);
                      controller.abort(timeoutError);
                  }, timeoutMs);
              }),
              embedOptions = {
                  deadlineMs: timeoutMs,
                  signal    : controller.signal,
                  operationLabel,
                  ...(operationStage !== undefined ? {operationStage} : {}),
                  ...(providerActivityRecorder !== undefined ? {providerActivityRecorder} : {}),
                  ...(service !== undefined ? {service} : {})
              },
              embedding    = await Promise.race([
                  Promise.resolve(embedText(input, provider, embedOptions)),
                  deadline
              ]),
              dimensions = Array.isArray(embedding) ? embedding.length : null,
              durationMs = Math.max(0, readNow() - startedAt);

        if (!Array.isArray(embedding) || embedding.length === 0) {
            return {
                status: 'failed',
                provider,
                dimensions,
                expectedDimensions,
                durationMs,
                ...sizeBlock,
                error : `${operationLabel} returned no vector.`
            };
        }

        if (expectedDimensions && dimensions !== expectedDimensions) {
            return {
                status: 'failed',
                provider,
                dimensions,
                expectedDimensions,
                durationMs,
                ...sizeBlock,
                error : `${operationLabel} returned ${dimensions} dimensions; expected ${expectedDimensions}.`
            };
        }

        return {
            status: 'healthy',
            provider,
            dimensions,
            expectedDimensions,
            durationMs,
            ...sizeBlock
        };
    } catch (error) {
        const failure = describeEmbeddingProbeFailure(error);

        return {
            status    : 'failed',
            provider,
            dimensions: null,
            expectedDimensions,
            durationMs: Math.max(0, readNow() - startedAt),
            ...sizeBlock,
            ...failure
        };
    } finally {
        clearTimeout(timeoutId);
    }
}

/**
 * @summary Runs an embedding probe with standard `embedding-canary` provider-activity attribution.
 * @param {Object} options
 * @param {Object} options.cfg Provider config carrying `embeddingProvider` and `vectorDimension`.
 * @param {Function} options.embedText Explicit embedding call seam.
 * @param {String} options.input Probe text.
 * @param {Function} [options.now=Date.now] Time source for deterministic tests.
 * @param {Number} options.timeoutMs Max time to wait for the provider.
 * @param {String} options.operationLabel Bounded diagnostic label.
 * @param {Object|null} [options.probeSize=null] Optional `buildEmbeddingProbeInput` coverage descriptor.
 * @param {Object} options.providerActivityRecorder Service-specific activity recorder.
 * @param {String} options.service Owning service identifier.
 * @returns {Promise<Object>} Health-safe embedding observation.
 */
export function runAttributedEmbeddingProbe({
    cfg, embedText, input, now = Date.now, timeoutMs, operationLabel, probeSize = null, providerActivityRecorder, service
} = {}) {
    return buildEmbeddingProbeBlock({
        cfg, embedText, input, now, operationLabel, probeSize, timeoutMs,
        operationStage: 'embedding-canary',
        providerActivityRecorder,
        service
    });
}

/**
 * @summary Formats a failed or terminal embedding-probe detail line with optional deadline context.
 * @param {String} prefix Service-specific detail prefix.
 * @param {Object} probe Failed or terminal probe state.
 * @param {Object} [options]
 * @param {Boolean} [options.includeDeadline=false] Include the configured `timeoutMs` deadline suffix.
 * @returns {String}
 */
export function formatEmbeddingProbeFailureDetail(prefix, probe, {includeDeadline = false} = {}) {
    if (probe.stopReason) {
        return `${prefix} failed: ${probe.error} (${probe.stopReason}${includeDeadline ? `; deadline ${probe.timeoutMs}ms` : ''})`;
    }

    if (probe.nextAttemptAt) {
        return `${prefix} failed: ${probe.error} — backing off ${probe.backoffMs}ms (streak ${probe.failureStreak}${includeDeadline ? `, deadline ${probe.timeoutMs}ms` : ''})`;
    }

    return `${prefix} failed: ${probe.error}${includeDeadline ? ` (deadline ${probe.timeoutMs}ms)` : ''}`;
}

/**
 * @summary Clears a scheduled producer timer handle using its paired `clearSchedule` callback.
 * @param {Object|null} producer
 */
function clearProducerTimer(producer) {
    if (producer?.timer !== null && producer?.timer !== undefined) {
        producer.clearSchedule(producer.timer);
        producer.timer = null;
    }
}

/**
 * @summary Creates a lifecycle-owned, epoch-fenced embedding-probe producer backed by a bounded retry gate.
 * @param {Object} [options]
 * @param {Function} [options.wrapRun] Optional wrapper `(fn, ctx) => Promise<Object>` around each attempt.
 * @returns {{start: Function, stop: Function, clear: Function, runNow: Function, readState: Function}}
 */
export function createEmbeddingProbeProducer({wrapRun = (fn, ctx) => fn(ctx)} = {}) {
    let producer = null;

    function stop() {
        if (producer) {
            producer.epoch++;
            producer.stopped = true;
            clearProducerTimer(producer);
        }
    }

    function clear() {
        stop();
        producer = null;
    }

    function start({
        cadenceMs, timeoutMs, healthyTtlMs, failureTtlMs, failureTtlMaxMs,
        runAttempt, defaultRunAttempt, keyFor, defaultKeyFor, scheduler, clearSchedule, clock
    } = {}) {
        if (!(cadenceMs > 0)) {
            if (producer) {
                producer.disabled = true;
                stop();
            }

            return null;
        }

        const schedule   = scheduler     ?? producer?.schedule      ?? ((fn, ms) => setInterval(fn, ms)),
              unschedule = clearSchedule ?? producer?.clearSchedule ?? (handle => clearInterval(handle));

        clearProducerTimer(producer);

        let current = producer;

        if (!current) {
            const created = {
                epoch: 0,
                gate : createBoundedRetryGate({
                    run: async ctx => {
                        created.activeAttempt = {startedAt: created.clock(), timeoutMs: created.timeoutMs};

                        try {
                            return await wrapRun(created.runAttempt, ctx);
                        } finally {
                            created.activeAttempt = null;
                        }
                    },
                    failureTtlMs,
                    failureTtlMaxMs,
                    now: () => created.clock()
                }),
                schedule,
                clearSchedule: unschedule,
                clock        : clock ?? Date.now,
                keyFor       : keyFor ?? defaultKeyFor,
                runAttempt   : runAttempt ?? (ctx => defaultRunAttempt({timeoutMs: created.timeoutMs, ...ctx})),
                activeAttempt: null,
                disabled     : false,
                stopped      : false,
                timer        : null
            };

            current = producer = created;
        } else {
            if (clock) {
                if (current.activeAttempt) {
                    const elapsedMs = Math.max(0, current.clock() - current.activeAttempt.startedAt);
                    current.activeAttempt.startedAt = clock() - elapsedMs;
                }

                current.clock = clock;
            }

            if (keyFor)     current.keyFor     = keyFor;
            if (runAttempt) current.runAttempt = runAttempt;

            current.schedule      = schedule;
            current.clearSchedule = unschedule;
        }

        Object.assign(current, {cadenceMs, disabled: false, healthyTtlMs, stopped: false, timeoutMs});

        const epoch = ++current.epoch;

        current.timer = current.schedule(() => {
            if (current.epoch === epoch && !current.stopped) {
                return current.gate.tick({key: current.keyFor()});
            }
        }, cadenceMs);

        const firstTick = current.gate.tick({key: current.keyFor()});

        return {producer: current, firstTick};
    }

    function runNow(fallbackRun) {
        if (producer) {
            return producer.gate.runNow({key: producer.keyFor()});
        }

        return fallbackRun();
    }

    function readState() {
        if (!producer) {
            return {status: 'unavailable'};
        }

        if (producer.disabled) {
            return {status: 'disabled', timeoutMs: producer.timeoutMs};
        }

        const snapshot = producer.gate.snapshot();

        if (snapshot.status === 'healthy') {
            const staleAfter = 3 * Math.max(producer.cadenceMs, producer.healthyTtlMs),
                  now        = producer.clock(),
                  ageMs      = now - snapshot.cached.checkedAt;

            if (ageMs > staleAfter) {
                const attempt    = producer.activeAttempt,
                      inFlightMs = attempt ? Math.max(0, now - attempt.startedAt) : null;

                if (snapshot.inFlight && attempt && inFlightMs <= attempt.timeoutMs) {
                    return {
                        status         : 'healthy',
                        slow           : true,
                        ageMs,
                        inFlightMs,
                        issuedTimeoutMs: attempt.timeoutMs
                    };
                }

                if (snapshot.inFlight) {
                    return attempt
                        ? {status: 'stale', stuck: 'budget-exceeded', ageMs, inFlightMs, issuedTimeoutMs: attempt.timeoutMs}
                        : {status: 'stale', stuck: 'unobservable', ageMs};
                }

                return {
                    status   : 'stale',
                    stuck    : null,
                    ageMs,
                    cadenceMs: producer.cadenceMs,
                    timeoutMs: producer.timeoutMs
                };
            }

            return {status: 'healthy', slow: false};
        }

        if (snapshot.cached) {
            return {
                status       : snapshot.terminal ? 'terminal' : 'failed',
                error        : snapshot.cached.result?.error || null,
                failureStreak: snapshot.failureStreak,
                backoffMs    : snapshot.backoffMs,
                nextAttemptAt: snapshot.nextAttemptAt,
                stopReason   : snapshot.stopReason,
                timeoutMs    : producer.timeoutMs
            };
        }

        return {
            status   : 'pending',
            inFlight : snapshot.inFlight,
            timeoutMs: producer.timeoutMs
        };
    }

    return {start, stop, clear, runNow, readState};
}

/**
 * @summary Overlays a lifecycle producer's latest embedding-probe state onto a health payload
 * without mutating the input payload.
 *
 * Unifies the shared projection across Memory Core (`Embedding write canary`) and Knowledge Base
 * (`Knowledge Base embedding probe`). When `featureKey` is omitted and the probe is `healthy`,
 * non-slow, and no prior prefix detail is present, returns `payload` unchanged (zero-clone fast
 * path preserving cached payload identity).
 *
 * @param {Object} payload Health payload under construction or from cache.
 * @param {Object} probe Snapshot from `producer.readState()`.
 * @param {Object} options Consumer-owned wording and policy knobs.
 * @param {String} options.prefix Detail-line prefix (e.g. `'Embedding write canary'`).
 * @param {Function} options.formatUnavailableReason Lazy `() => String` returning the `unavailable`
 *     reason so callers read their own `aiConfig` leaves inline at the use site.
 * @param {Boolean} [options.degradeOnUnobserved=false] Whether `unavailable`/`disabled`/`pending`
 *     degrade `status` and strip `'All features are operational'`.
 * @param {String|null} [options.featureKey=null] Optional `payload.features[featureKey]` flag to
 *     project (`true` on healthy, `false` on fault, `null` on unobserved).
 * @param {String} [options.healthyArtifactLabel='result'] Noun for the last healthy observation.
 * @param {Boolean} [options.includeDeadline=false] Include configured deadline in failure/stale/unobserved details.
 * @param {String} [options.unknownError='unknown error'] Fallback error text when `probe.error` is absent.
 * @returns {Object} The original payload (zero-clone fast path) or a non-mutating projected copy.
 */
export function applyEmbeddingProbeOverlay(payload, probe, {
    prefix,
    formatUnavailableReason,
    degradeOnUnobserved  = false,
    featureKey           = null,
    healthyArtifactLabel = 'result',
    includeDeadline      = false,
    unknownError         = 'unknown error'
}) {
    const hadPrefix   = Boolean(payload.details?.some(detail => detail.startsWith(prefix))),
          baseDetails = () => (payload.details || []).filter(detail => !detail.startsWith(prefix)),
          withFeature = (next, value) => featureKey ? {...next, features: {...payload.features, [featureKey]: value}} : next;

    if (probe.status === 'healthy') {
        if (!featureKey && !probe.slow && !hadPrefix) return payload;

        const details = baseDetails();

        if (probe.slow) {
            details.push(`${prefix} slow: an attempt has been in flight ${Math.round(probe.inFlightMs / 1000)}s (issued budget ${probe.issuedTimeoutMs}ms, last healthy ${healthyArtifactLabel} ${Math.round(probe.ageMs / 1000)}s old) — the loop is running SLOWLY, not stopped`);
        }

        return withFeature({...payload, details}, true);
    }

    const isFault = probe.status === 'failed' || probe.status === 'terminal' || probe.status === 'stale';

    let details = baseDetails(),
        status  = payload.status;

    if (isFault || degradeOnUnobserved) {
        status  = status === 'unhealthy' ? 'unhealthy' : 'degraded';
        details = details.filter(detail => detail !== 'All features are operational');
    }

    if (probe.status === 'failed' || probe.status === 'terminal') {
        details.push(formatEmbeddingProbeFailureDetail(prefix, {...probe, error: probe.error || unknownError}, {includeDeadline}));
    } else if (probe.status === 'stale') {
        const ageSec   = Math.round(probe.ageMs / 1000),
              deadline = includeDeadline ? `, deadline ${probe.timeoutMs}ms` : '',
              detail   = probe.stuck === 'budget-exceeded'
                  ? `attempt STUCK in flight ${Math.round(probe.inFlightMs / 1000)}s, past the ${probe.issuedTimeoutMs}ms budget it was ISSUED under — the deadline did not fire`
                  : probe.stuck === 'unobservable'
                      ? 'a flight is active but its issued basis is unobservable — treating as stuck'
                      : `loop not running — result is stale (last healthy result ${ageSec}s old, cadence ${probe.cadenceMs}ms${deadline}, no attempt in flight)`;

        details.push(`${prefix} ${detail}`);
    } else {
        const deadline = includeDeadline ? ` (deadline ${probe.timeoutMs}ms)` : '',
              reason   = probe.status === 'unavailable'
                  ? formatUnavailableReason()
                  : probe.status === 'disabled'
                      ? `producer intentionally disabled (cadence <= 0) — scheduling is off until a positive cadence re-arms it${deadline}`
                      : `${probe.inFlight ? 'run in flight' : 'no result yet'}${deadline}`;

        details.push(`${prefix} ${probe.status}: ${reason}`);
    }

    return withFeature({...payload, status, details}, isFault ? false : null);
}
