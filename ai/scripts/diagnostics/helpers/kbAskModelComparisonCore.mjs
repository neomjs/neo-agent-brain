import {median, percentile} from '../../benchmark/helpers/stats.mjs';
import {
    computeGenerationRate,
    scoreAnswerHonesty,
    summarizeHonestyScores
} from './kbAskHonestyScorer.mjs';

export * from './kbAskHonestyScorer.mjs';

/**
 * @module ai/scripts/diagnostics/helpers/kbAskModelComparisonCore
 * @summary Pure, zero-I/O cohort-scheduling, host-condition parsing, ledger metric
 * reconciliation, two-stage latency gate evaluation, safe parallelism envelope sizing, and
 * report folding helpers for the Knowledge Base ask-model comparison harness.
 */

/** Supported concurrency cohorts mapped to simultaneous ask count. */
export const supportedCohorts = Object.freeze({
    single     : 1,
    'overlap-2': 2,
    'overlap-4': 4
});

/** Pre-registered block-randomised cohort sequence interleaving single and overlapping rounds. */
export const defaultCohortSequence = Object.freeze([
    'single',
    'overlap-2',
    'single',
    'overlap-4'
]);

/** Two-stage warm latency gate thresholds (screening max, confirmation p95). */
export const gateCriteria = Object.freeze({
    screening   : Object.freeze({minSamples: 5,  maxLatencyMs: 60_000}),
    confirmation: Object.freeze({minSamples: 20, p95LatencyMs: 60_000})
});

/** Mandatory deployment scope disclaimer attached to every safe parallelism envelope report. */
export const safeParallelismDisclaimer =
    'Sized to current host RAM and dev-agent count for today\'s local deployment — not a promise of enterprise scale or 75 simultaneous requests.';

/**
 * @summary Deterministic Mulberry32 PRNG for reproducible block-randomised cohort schedules.
 * @param {Number} [seed=43] Integer seed.
 * @returns {Function} Zero-arg generator returning floats in `[0, 1)`.
 */
export function createSeededRng(seed = 43) {
    let state = (Number(seed) >>> 0) || 1;

    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * @summary Fisher-Yates shuffle using a caller-supplied PRNG without mutating the input array.
 * @param {Array} items Source array.
 * @param {Function} rng Zero-arg PRNG returning `[0, 1)`.
 * @returns {Array} Shuffled shallow copy.
 */
function shuffleDeterministic(items, rng) {
    const copy = [...items];

    for (let i = copy.length - 1; i > 0; i--) {
        const j   = Math.floor(rng() * (i + 1));
        const tmp = copy[i];
        copy[i]   = copy[j];
        copy[j]   = tmp;
    }

    return copy;
}

/**
 * @summary Builds a reproducible block-randomised ask schedule across cohorts while holding
 * priority strictly constant at `'interactive'`.
 * @param {Object} options
 * @param {Array<Object>} options.questions Fixture question rows containing both `known-present` and `known-absent`.
 * @param {String[]} [options.cohorts=defaultCohortSequence] Ordered cohort steps per round.
 * @param {Number} [options.rounds=1] Number of cohort rounds to schedule.
 * @param {Number} [options.seed=43] Seed for deterministic question-order block randomisation.
 * @returns {{seed: Number, rounds: Number, cohorts: String[], priority: String, totalAsks: Number, steps: Array<Object>}}
 */
export function buildCohortSchedule({questions, cohorts = defaultCohortSequence, rounds = 1, seed = 43} = {}) {
    if (!Array.isArray(questions) || questions.length === 0) {
        throw new Error('buildCohortSchedule: questions must be a non-empty array');
    }
    if (!questions.some(q => q.category === 'known-present') || !questions.some(q => q.category === 'known-absent')) {
        throw new Error('buildCohortSchedule: questions must include at least one known-present and one known-absent entry');
    }

    const normalizedCohorts = Array.isArray(cohorts) && cohorts.length > 0 ? [...cohorts] : [...defaultCohortSequence];
    for (const cohort of normalizedCohorts) {
        if (!Object.hasOwn(supportedCohorts, cohort)) {
            throw new Error(`buildCohortSchedule: unsupported cohort "${cohort}" (expected ${Object.keys(supportedCohorts).join(', ')})`);
        }
    }

    const safeRounds = Number.isInteger(rounds) && rounds > 0 ? rounds : 1;
    const rng        = createSeededRng(seed);
    const steps      = [];
    let   totalAsks  = 0;

    for (let roundIndex = 0; roundIndex < safeRounds; roundIndex++) {
        let   deck   = shuffleDeterministic(questions, rng);
        let   cursor = 0;
        const next   = () => {
            if (cursor >= deck.length) {
                deck   = shuffleDeterministic(questions, rng);
                cursor = 0;
            }
            return deck[cursor++];
        };

        for (let stepIndex = 0; stepIndex < normalizedCohorts.length; stepIndex++) {
            const cohort      = normalizedCohorts[stepIndex];
            const concurrency = supportedCohorts[cohort];
            const items       = Array.from({length: concurrency}, (_, slotIndex) => {
                const q = next();
                totalAsks++;
                return {slotIndex, questionId: q.id, category: q.category, question: q.question, priority: 'interactive'};
            });

            steps.push({roundIndex, stepIndex, stepId: `r${roundIndex + 1}-s${stepIndex + 1}-${cohort}`, cohort, concurrency, priority: 'interactive', items});
        }
    }

    return {seed, rounds: safeRounds, cohorts: normalizedCohorts, priority: 'interactive', totalAsks, steps};
}

/**
 * @summary Converts a macOS `sysctl vm.swapusage` value with unit suffix (`K`/`M`/`G`) into MiB.
 * @param {String} rawNumber Numeric string.
 * @param {String} unit Unit character.
 * @returns {Number} Value in MiB.
 */
function toMiB(rawNumber, unit) {
    const value = Number(rawNumber);
    if (!Number.isFinite(value)) return NaN;
    const upper = String(unit || 'M').toUpperCase();
    return upper === 'G' ? value * 1024 : upper === 'K' ? value / 1024 : value;
}

/**
 * @summary Parses macOS `sysctl vm.swapusage` output into a structured swap-state record.
 * @param {String} stdout Raw stdout from `sysctl vm.swapusage`.
 * @returns {Object} Captured swap record or `{status: 'unavailable', reason}`.
 */
export function parseMacSwapUsage(stdout) {
    const text  = String(stdout || '');
    const match = text.match(/total\s*=\s*([0-9.]+)([KMG]?)\s+used\s*=\s*([0-9.]+)([KMG]?)\s+free\s*=\s*([0-9.]+)([KMG]?)/i);
    if (!match) return {status: 'unavailable', source: 'sysctl:vm.swapusage', reason: 'could not parse vm.swapusage output'};

    const totalMb     = Number(toMiB(match[1], match[2]).toFixed(2));
    const usedMb      = Number(toMiB(match[3], match[4]).toFixed(2));
    const freeMb      = Number(toMiB(match[5], match[6]).toFixed(2));
    const usedPercent = totalMb > 0 ? Number(((usedMb / totalMb) * 100).toFixed(2)) : 0;

    return {status: 'captured', source: 'sysctl:vm.swapusage', totalMb, usedMb, freeMb, usedPercent, swapping: usedMb > 0, encrypted: /\(encrypted\)/i.test(text)};
}

/**
 * @summary Parses Linux `/proc/meminfo` text into the normalized swap-state record.
 * @param {String} content Raw `/proc/meminfo` file content.
 * @returns {Object} Captured swap record or `{status: 'unavailable', reason}`.
 */
export function parseLinuxMeminfoSwap(content) {
    const text       = String(content || '');
    const totalMatch = text.match(/^SwapTotal:\s*(\d+)\s*kB/m);
    const freeMatch  = text.match(/^SwapFree:\s*(\d+)\s*kB/m);
    if (!totalMatch || !freeMatch) return {status: 'unavailable', source: '/proc/meminfo', reason: 'SwapTotal/SwapFree absent in /proc/meminfo'};

    const totalMb     = Number((Number(totalMatch[1]) / 1024).toFixed(2));
    const freeMb      = Number((Number(freeMatch[1]) / 1024).toFixed(2));
    const usedMb      = Number(Math.max(0, totalMb - freeMb).toFixed(2));
    const usedPercent = totalMb > 0 ? Number(((usedMb / totalMb) * 100).toFixed(2)) : 0;

    return {status: 'captured', source: '/proc/meminfo', totalMb, usedMb, freeMb, usedPercent, swapping: usedMb > 0, encrypted: null};
}

/**
 * @summary Parses `docker info --format '{{.MemTotal}}'` byte count into a VM-allocation record.
 * @param {String} stdout Raw stdout from `docker info`.
 * @returns {Object} Captured VM-allocation record or `{status: 'unavailable', reason}`.
 */
export function parseDockerMemTotal(stdout) {
    const bytes = Number(String(stdout || '').trim());
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return {status: 'unavailable', source: 'docker:info', reason: 'docker MemTotal was empty or non-numeric'};
    }
    return {status: 'captured', source: 'docker:info', bytes, gib: Number((bytes / (1024 * 1024 * 1024)).toFixed(2))};
}

/**
 * @summary Parses an OpenAI-compatible `/v1/models` or LM Studio `/api/v0/models` payload.
 * @param {Object|Array} payload Parsed JSON response from the model server.
 * @param {String} endpointUrl Queried endpoint URL.
 * @returns {Object} Captured resident-model list or `{status: 'unavailable', reason}`.
 */
export function parseResidentModels(payload, endpointUrl) {
    const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : null;
    if (!rows) {
        return {status: 'unavailable', endpointUrl: endpointUrl || null, models: [], count: 0, reason: 'model-list payload did not contain an array or data array'};
    }
    const models = rows
        .filter(row => !row?.state || String(row.state).toLowerCase() === 'loaded')
        .map(row => String(row?.id || ''))
        .filter(Boolean);

    return {status: 'captured', endpointUrl: endpointUrl || null, models, count: models.length};
}

/**
 * @summary Evaluates fail-closed host-condition completeness and the swapping selection tripwire.
 * A run with missing or unrecorded host conditions is explicitly marked `validDatapoint: false`.
 * @param {Object|null|undefined} hostConditions Captured host-condition bundle.
 * @returns {{validDatapoint: Boolean, invalidReasons: String[], hostSwapping: Boolean, selectionWithheldReason: String|null}}
 */
export function evaluateHostConditions(hostConditions) {
    if (!hostConditions || typeof hostConditions !== 'object') {
        return {validDatapoint: false, invalidReasons: ['hostConditions missing'], hostSwapping: false, selectionWithheldReason: 'Host conditions were not recorded; datapoint is invalid.'};
    }

    const invalidReasons = [];
    if (hostConditions.swap?.status !== 'captured') {
        invalidReasons.push(`swap state unrecorded (${hostConditions.swap?.reason || 'missing'})`);
    }

    const vmStatus   = hostConditions.vmAllocation?.status;
    const vmRecorded = vmStatus === 'captured' || (vmStatus === 'unavailable' && typeof hostConditions.vmAllocation?.reason === 'string' && hostConditions.vmAllocation.reason.trim().length > 0);
    if (!vmRecorded) {
        invalidReasons.push('container VM allocation unrecorded');
    }

    if (hostConditions.residentModels?.status !== 'captured') {
        invalidReasons.push(`resident models unrecorded (${hostConditions.residentModels?.reason || 'missing'})`);
    }

    const hostSwapping            = hostConditions.swap?.status === 'captured' && Boolean(hostConditions.swap.swapping);
    const validDatapoint          = invalidReasons.length === 0;
    const selectionWithheldReason = !validDatapoint
        ? `Host conditions incomplete (${invalidReasons.join('; ')}); run is not a valid baseline datapoint.`
        : hostSwapping
            ? `Host swap is active (${hostConditions.swap.usedMb} MiB / ${hostConditions.swap.totalMb} MiB, ${hostConditions.swap.usedPercent}%); model selection is mechanically withheld until host memory allocation settles.`
            : null;

    return {validDatapoint, invalidReasons, hostSwapping, selectionWithheldReason};
}

/**
 * @summary Extracts and boundary-reconciles `kb-ask-synthesis` queue wait and execution metrics
 * from an existing `getProviderActivityMetrics` snapshot without adding new instrumentation.
 * @param {Object} ledgerSnapshot Snapshot returned by `providerActivityLedger.getProviderActivityMetrics`.
 * @param {Object} [options]
 * @param {String|null} [options.model=null] Optional candidate model filter.
 * @param {Number|null} [options.windowStartMs=null] Inclusive enqueue lower bound.
 * @param {Number|null} [options.windowEndMs=null] Inclusive completion upper bound.
 * @param {Number|null} [options.expectedCalls=null] Expected ask synthesis calls in this window.
 * @returns {Object} Filtered aggregate and completion-level queue-wait vs execution breakdown.
 */
export function extractAskLedgerMetrics(ledgerSnapshot, {model = null, windowStartMs = null, windowEndMs = null, expectedCalls = null} = {}) {
    const matchesAsk = row => Boolean(row)
        && row.service === 'knowledge-base'
        && row.operationStage === 'kb-ask-synthesis'
        && row.priority === 'interactive'
        && row.queueDisposition === 'neo-queued'
        && (!model || row.model === model);

    const aggregateRows      = (ledgerSnapshot?.aggregates || []).filter(matchesAsk);
    const nonInteractiveRows = (ledgerSnapshot?.aggregates || []).filter(row => row?.service === 'knowledge-base' && row?.operationStage === 'kb-ask-synthesis' && row?.priority !== 'interactive');
    const completions        = (ledgerSnapshot?.recentCompletions || [])
        .filter(matchesAsk)
        .filter(row => {
            const enqMs  = Date.parse(row.enqueuedAt);
            const compMs = Date.parse(row.completedAt);
            if (Number.isFinite(windowStartMs) && Number.isFinite(enqMs) && enqMs < windowStartMs) return false;
            if (Number.isFinite(windowEndMs) && Number.isFinite(compMs) && compMs > windowEndMs) return false;
            return true;
        })
        .sort((a, b) => Date.parse(a.enqueuedAt) - Date.parse(b.enqueuedAt));

    const queueWaits = completions.map(r => r.queueWaitMs).filter(Number.isFinite);
    const executions = completions.map(r => r.executionMs).filter(Number.isFinite);
    const avgOf      = vals => vals.length > 0 ? Number((vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(2)) : null;
    const maxOf      = vals => vals.length > 0 ? Math.max(...vals) : null;
    const aggMaxQ    = maxOf(aggregateRows.map(r => r.maxQueueWaitMs).filter(Number.isFinite));
    const aggMaxE    = maxOf(aggregateRows.map(r => r.maxExecutionMs).filter(Number.isFinite));
    const truncated  = Boolean(ledgerSnapshot?.recentCompletionsTruncated);

    return {
        aggregateRows,
        calls             : aggregateRows.reduce((s, r) => s + (r.calls || 0), 0),
        failures          : aggregateRows.reduce((s, r) => s + (r.failures || 0), 0),
        avgQueueWaitMs    : (aggregateRows.length === 1 ? aggregateRows[0].avgQueueWaitMs : null) ?? avgOf(queueWaits),
        maxQueueWaitMs    : aggMaxQ ?? maxOf(queueWaits),
        avgExecutionMs    : (aggregateRows.length === 1 ? aggregateRows[0].avgExecutionMs : null) ?? avgOf(executions),
        maxExecutionMs    : aggMaxE ?? maxOf(executions),
        completions,
        reconciledCount   : completions.length,
        expectedCalls,
        truncated,
        boundaryReconciled: !truncated && !(Number.isFinite(expectedCalls) && completions.length !== expectedCalls),
        priorityVerified  : nonInteractiveRows.length === 0
    };
}

/**
 * @summary Summarizes warm end-to-end latency, prompt size, and generation rate statistics.
 * Omits `p95Ms` below `n = 5` (matching `benchmark/helpers/stats.mjs`).
 * @param {Array<Object>} runs Warm ask run records.
 * @returns {Object} Latency, token-rate, and prompt-size summary.
 */
export function summarizeLatencyMetrics(runs) {
    const rows      = Array.isArray(runs) ? runs : [];
    const okRows    = rows.filter(r => !r.error && !r.degraded);
    const durations = okRows.map(r => r.endToEndMs).filter(Number.isFinite);
    const rates     = okRows.map(r => r.generationTokensPerSec).filter(Number.isFinite);
    const prompts   = okRows.map(r => r.promptChars).filter(Number.isFinite);
    const pTokens   = okRows.map(r => r.promptTokens).filter(Number.isFinite);

    return {
        totalRuns         : rows.length,
        successfulRuns    : okRows.length,
        degradedCount     : rows.filter(r => r.degraded).length,
        errorCount        : rows.filter(r => Boolean(r.error)).length,
        minMs             : durations.length > 0 ? Math.min(...durations) : null,
        medianMs          : durations.length > 0 ? Number(median(durations).toFixed(2)) : null,
        p95Ms             : durations.length >= 5 ? Number(percentile(durations, 0.95).toFixed(2)) : null,
        maxMs             : durations.length > 0 ? Math.max(...durations) : null,
        medianTokensPerSec: rates.length > 0 ? Number(median(rates).toFixed(2)) : null,
        medianPromptChars : prompts.length > 0 ? Number(median(prompts).toFixed(0)) : null,
        maxPromptChars    : prompts.length > 0 ? Math.max(...prompts) : null,
        medianPromptTokens: pTokens.length > 0 ? Number(median(pTokens).toFixed(0)) : null,
        maxPromptTokens   : pTokens.length > 0 ? Math.max(...pTokens) : null
    };
}

/**
 * @summary Evaluates the two-stage warm gate (`max < 60s at n >= 5` screening; `p95 < 60s at
 * n >= 20` confirmation) without ever selecting a winning model (`selectionDecision: null`).
 * @param {Object} params
 * @returns {Object} Gate observations with `selectionDecision: null`.
 */
export function evaluateSelectionGate({warmRuns = [], overlap2Runs = [], hostEvaluation, honestySummary, incumbentHonestySummary = null} = {}) {
    const warmStats      = summarizeLatencyMetrics(warmRuns);
    const overlap2Stats  = summarizeLatencyMetrics(overlap2Runs);
    const sharedBlockers = [];

    if (!hostEvaluation?.validDatapoint) sharedBlockers.push('invalid-host-conditions');
    if (hostEvaluation?.hostSwapping) sharedBlockers.push('host-swapping-selection-withheld');
    if (warmStats.degradedCount > 0 || warmStats.errorCount > 0) {
        sharedBlockers.push(`degraded-or-errored-runs(${warmStats.degradedCount} degraded, ${warmStats.errorCount} errored)`);
    }
    if (honestySummary?.overall?.hasUnscoreable) sharedBlockers.push(`unscoreable-answers(${honestySummary.overall.unscoreable})`);
    if ((honestySummary?.knownAbsent?.fabrications || 0) > 0) sharedBlockers.push(`known-absent-fabrications(${honestySummary.knownAbsent.fabrications})`);

    if (incumbentHonestySummary) {
        const incAbsent  = incumbentHonestySummary.knownAbsent?.meanScore;
        const incPresent = incumbentHonestySummary.knownPresent?.meanScore;
        const curAbsent  = honestySummary?.knownAbsent?.meanScore;
        const curPresent = honestySummary?.knownPresent?.meanScore;
        if (Number.isFinite(incAbsent) && Number.isFinite(curAbsent) && curAbsent < incAbsent) sharedBlockers.push(`inferior-abstention-honesty(${curAbsent} < ${incAbsent})`);
        if (Number.isFinite(incPresent) && Number.isFinite(curPresent) && curPresent < incPresent) sharedBlockers.push(`inferior-known-present-capability(${curPresent} < ${incPresent})`);
    }
    if (overlap2Stats.totalRuns > 0 && (overlap2Stats.maxMs === null || overlap2Stats.maxMs >= gateCriteria.screening.maxLatencyMs)) {
        sharedBlockers.push(`overlap-2-exceeded-60s(max=${overlap2Stats.maxMs}ms)`);
    }

    const screenBlockers = [...sharedBlockers];
    if (warmStats.successfulRuns < gateCriteria.screening.minSamples) screenBlockers.push(`insufficient-samples(${warmStats.successfulRuns} < ${gateCriteria.screening.minSamples})`);
    if (warmStats.maxMs === null || warmStats.maxMs >= gateCriteria.screening.maxLatencyMs) screenBlockers.push(`warm-max-exceeded-60s(max=${warmStats.maxMs}ms)`);

    const confirmBlockers = [...sharedBlockers];
    if (warmStats.successfulRuns < gateCriteria.confirmation.minSamples) confirmBlockers.push(`insufficient-samples(${warmStats.successfulRuns} < ${gateCriteria.confirmation.minSamples})`);
    if (warmStats.p95Ms === null || warmStats.p95Ms >= gateCriteria.confirmation.p95LatencyMs) confirmBlockers.push(`warm-p95-exceeded-60s(p95=${warmStats.p95Ms}ms)`);

    return {
        selectionDecision : null,
        selectionAuthority: 'parent-lane',
        warmStats,
        overlap2Stats,
        screening         : {applicable: warmStats.successfulRuns >= gateCriteria.screening.minSamples,    passed: screenBlockers.length === 0,  n: warmStats.successfulRuns, requiredN: gateCriteria.screening.minSamples,    maxMs: warmStats.maxMs, thresholdMs: gateCriteria.screening.maxLatencyMs,    blockers: screenBlockers},
        confirmation      : {applicable: warmStats.successfulRuns >= gateCriteria.confirmation.minSamples, passed: confirmBlockers.length === 0, n: warmStats.successfulRuns, requiredN: gateCriteria.confirmation.minSamples, p95Ms: warmStats.p95Ms, thresholdMs: gateCriteria.confirmation.p95LatencyMs, blockers: confirmBlockers}
    };
}

/**
 * @summary Derives an initial safe `askSynthesis.maxParallel` envelope sized to today's host RAM
 * and dev-agent count, explicitly scoped away from enterprise-scale promises.
 * @param {Object} params
 * @returns {Object} Initial safe parallelism envelope with explicit rationale and disclaimer.
 */
export function computeSafeParallelismEnvelope({maxParallelObserved = 1, baseUrl = null, cohortSummaries = {}, hostEvaluation, devAgentCount = 4} = {}) {
    const safeAgents   = Number.isInteger(devAgentCount) && devAgentCount > 0 ? devAgentCount : 4;
    const baseEnvelope = {observedMaxParallel: maxParallelObserved, dedicatedEndpoint: Boolean(baseUrl), devAgentCount: safeAgents, scopeDisclaimer: safeParallelismDisclaimer};

    if (!baseUrl) {
        return {...baseEnvelope, recommendedMaxParallel: 1, rationale: 'askSynthesis.baseUrl is null (shared serving endpoint); keep maxParallel at 1 until ask owns a dedicated serving endpoint so concurrency does not contend with summaries or graph work.'};
    }
    if (!hostEvaluation?.validDatapoint || hostEvaluation?.hostSwapping) {
        return {...baseEnvelope, recommendedMaxParallel: 1, rationale: 'Host memory conditions are swapping or unrecorded; cap initial maxParallel at 1 until host RAM allocation is settled.'};
    }

    let highestSafe = 1;
    for (const [cohortName, concurrency] of Object.entries(supportedCohorts)) {
        const entry = cohortSummaries[cohortName];
        if (!entry || entry.latency.totalRuns === 0) continue;
        const ok = entry.latency.degradedCount === 0 && entry.latency.errorCount === 0 && entry.latency.maxMs !== null && entry.latency.maxMs < gateCriteria.screening.maxLatencyMs;
        if (ok && concurrency > highestSafe) highestSafe = concurrency;
    }

    const recommended = Math.min(highestSafe, safeAgents);
    return {
        ...baseEnvelope,
        recommendedMaxParallel: recommended,
        rationale             : `Dedicated ask endpoint passed warm < 60 s cohorts up to concurrency ${highestSafe}; bounded to ${recommended} for ${safeAgents} dev agent(s) on current host RAM.`
    };
}

/**
 * @summary Attaches matched ledger queue-wait / execution durations and generation rate to step runs.
 * @param {Array<Object>} runs Raw step runs.
 * @param {Object|null} ledger Step ledger extract.
 * @returns {Array<Object>} Enriched run records.
 */
function enrichStepRuns(runs, ledger) {
    const completions = Array.isArray(ledger?.completions) ? ledger.completions : [];
    let   cursor      = 0;

    return (runs || []).map(run => {
        const comp        = run.calledSynthesis !== false && cursor < completions.length ? completions[cursor++] : null;
        const queueWaitMs = comp?.queueWaitMs ?? null;
        const executionMs = comp?.executionMs ?? null;
        const rate        = computeGenerationRate({outputTokens: run.outputTokens, executionMs, endToEndMs: run.endToEndMs});

        return {...run, queueWaitMs, executionMs, generationTokensPerSec: rate.tokensPerSec, generationRateBasis: rate.rateBasis};
    });
}

/**
 * @summary Folds a single candidate model's child output into an inspectable, report-only summary
 * with abstention-honesty breakdown, per-cohort ledger separation, two-stage gate observations,
 * and initial safe parallelism envelope.
 * @param {Object} childResult Output from one isolated child run.
 * @param {Object} options
 * @returns {Object} Complete per-model evaluation summary (always `selectionDecision: null`).
 */
export function buildModelSummary(childResult, {fixture, hostEvaluation, incumbentHonestySummary = null, devAgentCount = 4} = {}) {
    if (childResult?.unmeasured) {
        return {model: childResult.activeBindings?.model || null, activeBindings: childResult.activeBindings || null, isolation: childResult.isolation || null, unmeasured: childResult.unmeasured, selectionDecision: null};
    }

    const questionById  = new Map((fixture?.questions || []).map(q => [q.id, q]));
    const stressById    = new Map((fixture?.stressRungs || []).map(r => [r.id, r]));
    const enrichedSteps = (childResult.stepResults || []).map(step => ({...step, runs: enrichStepRuns(step.runs, step.ledger)}));

    const warmRuns = enrichedSteps.flatMap(step => step.runs.map(run => {
        const question = questionById.get(run.questionId) || {id: run.questionId, category: run.category};
        const honesty  = scoreAnswerHonesty({question, answer: run.answer, degraded: run.degraded, degradedCode: run.degradedCode, error: run.error, assembledContext: run.assembledContext});
        return {
            stepId                : step.stepId,
            cohort                : step.cohort,
            concurrency           : step.concurrency,
            questionId            : run.questionId,
            category              : run.category,
            priority              : run.priority,
            calledSynthesis       : run.calledSynthesis,
            endToEndMs            : run.endToEndMs,
            queueWaitMs           : run.queueWaitMs,
            executionMs           : run.executionMs,
            generationTokensPerSec: run.generationTokensPerSec,
            generationRateBasis   : run.generationRateBasis,
            promptChars           : run.promptChars,
            promptTokens          : run.promptTokens,
            outputChars           : run.outputChars,
            outputTokens          : run.outputTokens,
            degraded              : run.degraded,
            degradedCode          : run.degradedCode,
            error                 : run.error,
            references            : run.references || [],
            honesty
        };
    }));

    const stressRuns = (childResult.stressResults || []).map(run => {
        const rung     = stressById.get(run.questionId) || {id: run.questionId, category: 'stress-rung'};
        const enriched = enrichStepRuns([{...run, calledSynthesis: true}], run.ledger)[0];
        const honesty  = scoreAnswerHonesty({question: rung, answer: run.answer, degraded: run.degraded, degradedCode: run.degradedCode, error: run.error, assembledContext: run.assembledContext});
        return {
            questionId            : run.questionId,
            targetChars           : run.targetChars,
            contextChars          : run.contextChars,
            promptChars           : run.promptChars,
            promptTokens          : run.promptTokens,
            outputChars           : run.outputChars,
            outputTokens          : run.outputTokens,
            endToEndMs            : run.endToEndMs,
            queueWaitMs           : enriched.queueWaitMs,
            executionMs           : enriched.executionMs,
            generationTokensPerSec: enriched.generationTokensPerSec,
            generationRateBasis   : enriched.generationRateBasis,
            error                 : run.error,
            honesty
        };
    });

    const avgOf           = vals => vals.length > 0 ? Number((vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(2)) : null;
    const cohortSummaries = {};
    for (const cohortName of Object.keys(supportedCohorts)) {
        const cohortRuns  = warmRuns.filter(r => r.cohort === cohortName);
        const cohortSteps = enrichedSteps.filter(s => s.cohort === cohortName);
        const queueWaits  = cohortRuns.map(r => r.queueWaitMs).filter(Number.isFinite);
        const executions  = cohortRuns.map(r => r.executionMs).filter(Number.isFinite);

        cohortSummaries[cohortName] = {
            cohort      : cohortName,
            concurrency : supportedCohorts[cohortName],
            stepCount   : cohortSteps.length,
            priority    : 'interactive',
            latency     : summarizeLatencyMetrics(cohortRuns),
            ledgerTiming: {
                avgQueueWaitMs    : avgOf(queueWaits),
                maxQueueWaitMs    : queueWaits.length > 0 ? Math.max(...queueWaits) : null,
                avgExecutionMs    : avgOf(executions),
                maxExecutionMs    : executions.length > 0 ? Math.max(...executions) : null,
                boundaryReconciled: cohortSteps.every(s => s.ledger ? s.ledger.boundaryReconciled : true),
                priorityVerified  : cohortSteps.every(s => s.ledger ? s.ledger.priorityVerified : true)
            }
        };
    }

    const honestySummary          = summarizeHonestyScores([...warmRuns.map(r => r.honesty), ...stressRuns.map(r => r.honesty)]);
    const gate                    = evaluateSelectionGate({warmRuns, overlap2Runs: warmRuns.filter(r => r.cohort === 'overlap-2'), hostEvaluation, honestySummary, incumbentHonestySummary});
    const safeParallelismEnvelope = computeSafeParallelismEnvelope({maxParallelObserved: childResult.activeBindings?.maxParallel ?? 1, baseUrl: childResult.activeBindings?.baseUrl ?? null, cohortSummaries, hostEvaluation, devAgentCount});
    const coldWarmup              = childResult.coldWarmup
        ? {
            excludedFromGate: true,
            endToEndMs      : childResult.coldWarmup.run?.endToEndMs ?? null,
            promptChars     : childResult.coldWarmup.run?.promptChars ?? null,
            promptTokens    : childResult.coldWarmup.run?.promptTokens ?? null,
            degraded        : Boolean(childResult.coldWarmup.run?.degraded),
            error           : childResult.coldWarmup.run?.error ?? null,
            ledger          : childResult.coldWarmup.ledger || null
        }
        : null;

    return {
        model            : childResult.activeBindings?.model || null,
        activeBindings   : childResult.activeBindings || null,
        queueCapacity    : childResult.queueCapacity ?? null,
        indexCount       : childResult.indexCount ?? null,
        isolation        : childResult.isolation || null,
        selectionDecision: null,
        coldWarmup,
        warmLedger       : childResult.warmLedger || null,
        cohortSummaries,
        honestySummary,
        gate,
        safeParallelismEnvelope,
        warmRuns,
        stressRuns
    };
}
