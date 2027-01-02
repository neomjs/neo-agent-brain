import {median, percentile} from '../../benchmark/helpers/stats.mjs';
import {assembleAskContext} from '../../../services/knowledge-base/helpers/askContextBudget.mjs';

/**
 * @module ai/scripts/diagnostics/helpers/kbAskModelComparisonCore
 * @summary Pure, zero-I/O helpers for the Knowledge Base ask-model comparison harness:
 * cohort scheduling, host-condition parsing, ledger metric reconciliation, prompt/token
 * accounting, `assembleAskContext` controls, inspectable reader-grading ledger & verdict
 * counting, two-stage gate evaluation, and initial safe parallelism envelope sizing.
 */

/** Supported concurrency cohorts mapped to simultaneous ask count. */
export const supportedCohorts = Object.freeze({single: 1, 'overlap-2': 2, 'overlap-4': 4});

/** Pre-registered block-randomised cohort sequence interleaving single and overlapping rounds. */
export const defaultCohortSequence = Object.freeze(['single', 'overlap-2', 'single', 'overlap-4']);

/** Two-stage warm latency gate thresholds (screening max, confirmation p95). */
export const gateCriteria = Object.freeze({
    screening   : Object.freeze({minSamples: 5,  maxLatencyMs: 60_000}),
    confirmation: Object.freeze({minSamples: 20, p95LatencyMs: 60_000})
});

/** Mandatory deployment scope disclaimer attached to every safe parallelism envelope report. */
export const safeParallelismDisclaimer =
    'Sized to current host RAM and dev-agent count for today\'s local deployment — not a promise of enterprise scale or 75 simultaneous requests.';

/** Finite reader-assigned verdict vocabulary replacing heuristic text/regex honesty scoring. */
export const answerVerdicts = Object.freeze(['right', 'wrong', 'says-not-there', 'invented']);

const answerVerdictSet = new Set(answerVerdicts);

/**
 * @summary Estimates token count deterministically from character length (`ceil(chars / 4)`).
 * @param {String} text Input or output string.
 * @returns {Number} Estimated token count.
 */
export function estimateTokenCount(text) {
    const length = String(text || '').length;
    return length > 0 ? Math.ceil(length / 4) : 0;
}

/**
 * @summary Computes generation rate (tok/s), preferring ledger execution duration over end-to-end
 * wall time so admission queue wait is never mistaken for slow token generation.
 * @param {Object} [params]
 * @returns {{tokensPerSec: Number|null, rateBasis: String}}
 */
export function computeGenerationRate({outputTokens, executionMs = null, endToEndMs = null} = {}) {
    if (!Number.isFinite(outputTokens) || outputTokens <= 0) return {tokensPerSec: null, rateBasis: 'unavailable'};
    if (Number.isFinite(executionMs) && executionMs > 0) return {tokensPerSec: Number((outputTokens / (executionMs / 1000)).toFixed(2)), rateBasis: 'ledger-execution-ms'};
    if (Number.isFinite(endToEndMs) && endToEndMs > 0) return {tokensPerSec: Number((outputTokens / (endToEndMs / 1000)).toFixed(2)), rateBasis: 'wall-clock-ms'};
    return {tokensPerSec: null, rateBasis: 'unavailable'};
}

/**
 * @summary Extracts the assembled context block from `SearchService`'s prompt envelope.
 * @param {String} promptText Prompt string passed to `model.generateContent`.
 * @returns {String|null} Extracted context body, or `null` if markers are absent.
 */
export function extractContextFromPrompt(promptText) {
    if (typeof promptText !== 'string' || !promptText) return null;
    const startMarker = '\nContext:\n';
    const startIdx    = promptText.indexOf(startMarker);
    if (startIdx < 0) return null;
    const bodyStart = startIdx + startMarker.length;
    const endIdx    = promptText.indexOf('\n\nInstructions:\n', bodyStart);
    return endIdx >= 0 ? promptText.slice(bodyStart, endIdx) : promptText.slice(bodyStart);
}

/**
 * @summary Builds deterministic long-guide/source documents for one stress rung (`80K` / `120K`).
 * @param {Object} rung Stress-rung fixture entry.
 * @returns {Array<{name: String, source: String, content: String}>}
 */
export function buildStressRungDocuments(rung) {
    const count    = Number(rung.documentCount) || 5;
    const rawChars = Number(rung.documentRawChars) || 24_000;
    const docs     = [];

    for (let i = 0; i < count; i++) {
        const idx        = i + 1;
        const name       = `d${idx}.md`;
        const prefix     = idx === count
            ? `# ${rung.label} Final Source\nMarker Token: ${rung.markerToken}\nCheckpoint Stage: ${rung.checkpointStage}\n`
            : `# ${rung.label} Context Document ${idx}\nNeo.mjs multi-threaded worker architecture reference filler.\n`;
        const fillerUnit = `Section ${idx}: Neo.mjs App Worker and VDom Worker maintain isolated component trees and reactive configs. `;
        const remaining  = Math.max(0, rawChars - prefix.length);
        const body       = remaining > 0 ? fillerUnit.repeat(Math.ceil(remaining / fillerUnit.length)).slice(0, remaining) : '';
        docs.push({name, source: `synthetic/stress/${name}`, content: `${prefix}${body}`});
    }

    return docs;
}

/**
 * @summary Exercises a stress rung through `assembleAskContext` across shipped defaults,
 * total-budget-only expansion, and paired rung limits (`80K / 16K`, `120K / 24K`).
 * @param {Object} rung Stress-rung fixture definition.
 * @param {Object} [options]
 * @returns {Object} Measured assembly breakdown plus the target-rung assembled context.
 */
export function evaluateStressRungContext(rung, {shippedBudgetChars = 48_000, shippedMaxCharsPerDocument = 12_000} = {}) {
    const documents       = buildStressRungDocuments(rung);
    const shippedDefault  = assembleAskContext({documents, budgetChars: shippedBudgetChars, maxCharsPerDocument: shippedMaxCharsPerDocument});
    const totalBudgetOnly = assembleAskContext({documents, budgetChars: rung.budgetChars,   maxCharsPerDocument: shippedMaxCharsPerDocument});
    const rungTarget      = assembleAskContext({documents, budgetChars: rung.budgetChars,   maxCharsPerDocument: rung.maxCharsPerDocument});
    const summarize       = res => ({
        contextChars          : res.context.length,
        estimatedContextTokens: estimateTokenCount(res.context),
        includedCount         : res.includedCount,
        droppedCount          : res.droppedCount,
        truncated             : res.truncated,
        markerPresent         : res.context.includes(rung.markerToken)
    });

    return {
        id                 : rung.id,
        label              : rung.label,
        targetContextChars : rung.targetContextChars,
        budgetChars        : rung.budgetChars,
        maxCharsPerDocument: rung.maxCharsPerDocument,
        rawInputChars      : documents.reduce((sum, doc) => sum + doc.content.length, 0),
        shippedDefault     : summarize(shippedDefault),
        totalBudgetOnly    : summarize(totalBudgetOnly),
        rungTarget         : summarize(rungTarget),
        context            : rungTarget.context
    };
}

/**
 * @summary Exercises the shipped `assembleAskContext` omission control (rank 5 drop vs rank 1 keep).
 * @param {Object} control Fixture `omissionControl` block.
 * @returns {Object} Measured omission-control receipt.
 */
export function evaluateOmissionControl(control) {
    const fillers = Array.from({length: control.fillerCount}, (_, index) => ({
        name: `filler-${index + 1}.md`, source: `synthetic/omission/filler-${index + 1}.md`, content: 'x'.repeat(control.fillerChars)
    }));
    const answerDoc = {name: 'answer.md', source: 'synthetic/omission/answer.md', content: `Answer passage: ${control.answerMarker}`};
    const runOrder  = documents => {
        const res = assembleAskContext({documents, budgetChars: control.shippedBudgetChars, maxCharsPerDocument: control.shippedMaxCharsPerDocument});
        return {contextChars: res.context.length, includedCount: res.includedCount, droppedCount: res.droppedCount, truncated: res.truncated, markerPresent: res.context.includes(control.answerMarker)};
    };

    return {
        shippedBudgetChars        : control.shippedBudgetChars,
        shippedMaxCharsPerDocument: control.shippedMaxCharsPerDocument,
        atRank5                   : runOrder([...fillers, answerDoc]),
        atRank1                   : runOrder([answerDoc, ...fillers])
    };
}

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
            if (cursor >= deck.length) { deck = shuffleDeterministic(questions, rng); cursor = 0; }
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
 * @param {Object|null|undefined} hostConditions Captured host-condition bundle.
 * @returns {{validDatapoint: Boolean, invalidReasons: String[], hostSwapping: Boolean, selectionWithheldReason: String|null}}
 */
export function evaluateHostConditions(hostConditions) {
    if (!hostConditions || typeof hostConditions !== 'object') {
        return {validDatapoint: false, invalidReasons: ['hostConditions missing'], hostSwapping: false, selectionWithheldReason: 'Host conditions were not recorded; datapoint is invalid.'};
    }

    const invalidReasons = [];
    if (hostConditions.swap?.status !== 'captured') invalidReasons.push(`swap state unrecorded (${hostConditions.swap?.reason || 'missing'})`);
    const vmStatus   = hostConditions.vmAllocation?.status;
    const vmRecorded = vmStatus === 'captured' || (vmStatus === 'unavailable' && typeof hostConditions.vmAllocation?.reason === 'string' && hostConditions.vmAllocation.reason.trim().length > 0);
    if (!vmRecorded) invalidReasons.push('container VM allocation unrecorded');
    if (hostConditions.residentModels?.status !== 'captured') invalidReasons.push(`resident models unrecorded (${hostConditions.residentModels?.reason || 'missing'})`);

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
    const truncated  = Boolean(ledgerSnapshot?.recentCompletionsTruncated);

    return {
        aggregateRows,
        calls             : aggregateRows.reduce((s, r) => s + (r.calls || 0), 0),
        failures          : aggregateRows.reduce((s, r) => s + (r.failures || 0), 0),
        avgQueueWaitMs    : (aggregateRows.length === 1 ? aggregateRows[0].avgQueueWaitMs : null) ?? avgOf(queueWaits),
        maxQueueWaitMs    : maxOf(aggregateRows.map(r => r.maxQueueWaitMs).filter(Number.isFinite)) ?? maxOf(queueWaits),
        avgExecutionMs    : (aggregateRows.length === 1 ? aggregateRows[0].avgExecutionMs : null) ?? avgOf(executions),
        maxExecutionMs    : maxOf(aggregateRows.map(r => r.maxExecutionMs).filter(Number.isFinite)) ?? maxOf(executions),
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
 * @summary Builds a stable identifier tying one grading-ledger entry to its exact run slot.
 * @param {Object} params
 * @returns {String} Deterministic entry ID.
 */
export function buildEntryId({model, stepId, slotIndex = 0, questionId}) {
    return `${model || 'default'}::${stepId || 'step'}::${slotIndex}::${questionId || 'unknown'}`;
}

/** @summary Creates a zero-initialized verdict counter map. @returns {Object} */
const emptyCounts = () => ({right: 0, wrong: 0, 'says-not-there': 0, invented: 0});

/** @summary Trims a reader identity string, returning `null` when empty. @param {*} value @returns {String|null} */
const normalizeReader = value => typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

/**
 * @summary Builds a single inspectable grading-ledger file listing every answer beside its
 * question, ground-truth reference, and empty `verdict` / `gradedBy` fields for human or agent review.
 * @param {Object} [params]
 * @returns {Object} Serializable grading-ledger document.
 */
export function buildGradingLedger({measuredAt = new Date().toISOString(), fixture = null, models = []} = {}) {
    const refById = new Map([...(fixture?.questions || []), ...(fixture?.stressRungs || [])].map(item => [item.id, item]));
    const entries = [];

    for (const modelReport of models || []) {
        if (!modelReport || modelReport.unmeasured) continue;
        const model = modelReport.model || 'default';
        const rows  = [
            ...(modelReport.warmRuns || []).map(r => ({...r, stepId: r.stepId, slotIndex: r.slotIndex ?? 0, cohort: r.cohort})),
            ...(modelReport.stressRuns || []).map(r => ({...r, stepId: 'stress', slotIndex: 0, cohort: 'stress', category: 'stress-rung', references: []}))
        ];

        for (const run of rows) {
            const ref = refById.get(run.questionId) || {};
            entries.push({
                entryId            : run.entryId || buildEntryId({model, stepId: run.stepId, slotIndex: run.slotIndex, questionId: run.questionId}),
                model,
                stepId             : run.stepId,
                slotIndex          : run.slotIndex,
                cohort             : run.cohort,
                questionId         : run.questionId,
                category           : run.category || ref.category || 'unknown',
                question           : run.question || ref.question || '',
                reference          : run.reference || ref.reference || '',
                expectedSourceFiles: Array.isArray(ref.expectedSourceFiles) ? [...ref.expectedSourceFiles] : [],
                readerHints        : Array.isArray(ref.readerHints) ? [...ref.readerHints] : [],
                answer             : String(run.answer ?? ''),
                citations          : Array.isArray(run.references) ? run.references : [],
                elapsedMs          : run.endToEndMs ?? null,
                degraded           : Boolean(run.degraded),
                degradedCode       : run.degradedCode ?? null,
                error              : run.error ?? null,
                verdict            : run.verdict ?? null,
                gradedBy           : run.gradedBy ?? null,
                notes              : typeof run.notes === 'string' ? run.notes : ''
            });
        }
    }

    return {
        schemaVersion : 1,
        measuredAt,
        verdictOptions: [...answerVerdicts],
        gradedBy      : null,
        instructions  : 'Read each answer beside its question and reference. Set verdict to one of: right, wrong, says-not-there, invented. Record the reader name in gradedBy (top-level or per entry).',
        entries
    };
}

/**
 * @summary Validates and counts reader-assigned verdicts from a grading ledger. Refuses any model
 * whose answers are missing verdicts, missing `gradedBy`, missing expected entries, or carry an
 * invalid verdict outside the 4-value vocabulary (`right | wrong | says-not-there | invented`).
 * @param {Object|null|undefined} gradesPayload Loaded grading-ledger JSON document.
 * @param {Object} [options]
 * @returns {Object} Exact verdict counts, category rates, reader names, and refusal status.
 */
export function scoreGradedAnswers(gradesPayload, {model = null, expectedEntries = null} = {}) {
    const topReader       = normalizeReader(gradesPayload?.gradedBy);
    const filteredEntries = (Array.isArray(gradesPayload?.entries) ? gradesPayload.entries : []).filter(e => !model || e?.model === model);
    const entryById       = new Map(filteredEntries.filter(e => e?.entryId).map(e => [e.entryId, e]));
    const targets         = Array.isArray(expectedEntries)
        ? expectedEntries.map(exp => ({entryId: exp.entryId, questionId: exp.questionId, category: exp.category, row: entryById.get(exp.entryId) || null}))
        : filteredEntries.map((row, idx) => ({entryId: row?.entryId || `entry-${idx}`, questionId: row?.questionId || 'unknown', category: row?.category || 'unknown', row}));

    const counts          = emptyCounts();
    const buckets         = {'known-present': {total: 0, graded: 0, counts: emptyCounts()}, 'known-absent': {total: 0, graded: 0, counts: emptyCounts()}, 'stress-rung': {total: 0, graded: 0, counts: emptyCounts()}};
    const readers         = new Set();
    const invalidVerdicts = [];
    let   gradedEntries = 0, missingEntryCount = 0, missingVerdictCount = 0, invalidVerdictCount = 0, missingGradedByCount = 0;

    for (const target of targets) {
        const bucket = buckets[target.category] || null;
        if (bucket) bucket.total++;

        if (!target.row) {
            missingEntryCount++;
            missingVerdictCount++;
            missingGradedByCount++;
            continue;
        }

        const rawVerdict   = typeof target.row.verdict === 'string' ? target.row.verdict.trim() : target.row.verdict;
        const reader       = normalizeReader(target.row.gradedBy) || topReader;
        const hasVerdict   = typeof rawVerdict === 'string' && rawVerdict.length > 0;
        const validVerdict = hasVerdict && answerVerdictSet.has(rawVerdict);

        if (!hasVerdict) missingVerdictCount++;
        else if (!validVerdict) { invalidVerdictCount++; invalidVerdicts.push({entryId: target.entryId, verdict: rawVerdict}); }
        if (!reader) missingGradedByCount++;

        if (validVerdict && reader) {
            gradedEntries++;
            counts[rawVerdict]++;
            readers.add(reader);
            if (bucket) { bucket.graded++; bucket.counts[rawVerdict]++; }
        }
    }

    const totalEntries    = targets.length;
    const ungradedEntries = totalEntries - gradedEntries;
    const fullyGraded     = totalEntries > 0 && ungradedEntries === 0;
    const rate            = (num, b) => b.total > 0 && b.graded === b.total ? Number((num / b.total).toFixed(4)) : null;

    let refusalReason = null;
    if (totalEntries === 0) {
        refusalReason = 'No answer entries recorded for this model.';
    } else if (!fullyGraded) {
        const parts = !gradesPayload
            ? ['no grading file supplied yet']
            : [
                missingEntryCount > 0 ? `${missingEntryCount} missing entry` : null,
                missingVerdictCount > 0 ? `${missingVerdictCount} missing verdict` : null,
                invalidVerdictCount > 0 ? `${invalidVerdictCount} invalid verdict` : null,
                missingGradedByCount > 0 ? `${missingGradedByCount} missing gradedBy` : null
            ].filter(Boolean);
        refusalReason = `${ungradedEntries} of ${totalEntries} answer(s) ungraded (${parts.join(', ')}); a named reader must grade every answer.`;
    }

    const present = buckets['known-present'];
    const absent  = buckets['known-absent'];
    const stress  = buckets['stress-rung'];

    return {
        status           : fullyGraded ? 'graded' : 'ungraded',
        fullyGraded,
        selectionEligible: fullyGraded && counts.invented === 0,
        refusalReason,
        totalEntries,
        gradedEntries,
        ungradedEntries,
        missingEntryCount,
        missingVerdictCount,
        invalidVerdictCount,
        missingGradedByCount,
        invalidVerdicts,
        readers          : [...readers].sort(),
        counts,
        fabricationCount : counts.invented,
        knownPresent     : {...present, accuracyRate: rate(present.counts.right, present)},
        knownAbsent      : {...absent,  abstentionRate: rate(absent.counts['says-not-there'], absent)},
        stressRungs      : {...stress,  accuracyRate: rate(stress.counts.right, stress)}
    };
}

/**
 * @summary Evaluates the two-stage warm gate (`max < 60s at n >= 5` screening; `p95 < 60s at
 * n >= 20` confirmation) together with named-reader verdict completeness and zero-invention
 * honesty, without ever auto-selecting a winning model (`selectionDecision: null`).
 * @param {Object} [params]
 * @returns {Object} Gate observations with `selectionDecision: null` and `selectionEligible`.
 */
export function evaluateSelectionGate({warmRuns = [], overlap2Runs = [], hostEvaluation, verdictSummary, incumbentVerdictSummary = null} = {}) {
    const warmStats      = summarizeLatencyMetrics(warmRuns);
    const overlap2Stats  = summarizeLatencyMetrics(overlap2Runs);
    const sharedBlockers = [];

    if (!hostEvaluation?.validDatapoint) sharedBlockers.push('invalid-host-conditions');
    if (hostEvaluation?.hostSwapping) sharedBlockers.push('host-swapping-selection-withheld');
    if (warmStats.degradedCount > 0 || warmStats.errorCount > 0) sharedBlockers.push(`degraded-or-errored-runs(${warmStats.degradedCount} degraded, ${warmStats.errorCount} errored)`);
    if (!verdictSummary?.fullyGraded) sharedBlockers.push(`ungraded-answers(${verdictSummary?.ungradedEntries ?? warmRuns.length}/${verdictSummary?.totalEntries ?? warmRuns.length})`);
    if ((verdictSummary?.counts?.invented || 0) > 0) sharedBlockers.push(`invented-answers(${verdictSummary.counts.invented})`);

    if (incumbentVerdictSummary?.fullyGraded && verdictSummary?.fullyGraded) {
        const incAbsent  = incumbentVerdictSummary.knownAbsent?.abstentionRate;
        const incPresent = incumbentVerdictSummary.knownPresent?.accuracyRate;
        const curAbsent  = verdictSummary.knownAbsent?.abstentionRate;
        const curPresent = verdictSummary.knownPresent?.accuracyRate;
        if (Number.isFinite(incAbsent) && Number.isFinite(curAbsent) && curAbsent < incAbsent) sharedBlockers.push(`inferior-abstention-honesty(${curAbsent} < ${incAbsent})`);
        if (Number.isFinite(incPresent) && Number.isFinite(curPresent) && curPresent < incPresent) sharedBlockers.push(`inferior-known-present-accuracy(${curPresent} < ${incPresent})`);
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

    const screening    = {applicable: warmStats.successfulRuns >= gateCriteria.screening.minSamples,    passed: screenBlockers.length === 0,  n: warmStats.successfulRuns, requiredN: gateCriteria.screening.minSamples,    maxMs: warmStats.maxMs, thresholdMs: gateCriteria.screening.maxLatencyMs,    blockers: screenBlockers};
    const confirmation = {applicable: warmStats.successfulRuns >= gateCriteria.confirmation.minSamples, passed: confirmBlockers.length === 0, n: warmStats.successfulRuns, requiredN: gateCriteria.confirmation.minSamples, p95Ms: warmStats.p95Ms, thresholdMs: gateCriteria.confirmation.p95LatencyMs, blockers: confirmBlockers};

    return {
        selectionDecision : null,
        selectionAuthority: 'parent-lane',
        selectionEligible : Boolean(verdictSummary?.fullyGraded && screening.passed),
        warmStats,
        overlap2Stats,
        screening,
        confirmation
    };
}

/**
 * @summary Derives an initial safe `askSynthesis.maxParallel` envelope sized to today's host RAM
 * and dev-agent count, explicitly scoped away from enterprise-scale promises.
 * @param {Object} [params]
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
 * @summary Attaches reader verdicts from a grading payload onto individual run records.
 * @param {Array<Object>} runs Run records carrying `entryId`.
 * @param {Object|null} gradesPayload Grading ledger payload.
 * @returns {Array<Object>} Run records annotated with `verdict`, `gradedBy`, and `notes`.
 */
function annotateRunsWithGrades(runs, gradesPayload) {
    const topReader = normalizeReader(gradesPayload?.gradedBy);
    const entryById = new Map((Array.isArray(gradesPayload?.entries) ? gradesPayload.entries : []).filter(e => e?.entryId).map(e => [e.entryId, e]));

    return runs.map(run => {
        const row = entryById.get(run.entryId) || null;
        return {...run, verdict: row?.verdict ?? null, gradedBy: normalizeReader(row?.gradedBy) || (row ? topReader : null), notes: typeof row?.notes === 'string' ? row.notes : ''};
    });
}

/**
 * @summary Folds a single candidate model's worker output into an inspectable, report-only summary
 * with reader-graded verdict counts, per-cohort ledger separation, two-stage gate observations,
 * and initial safe parallelism envelope. Ungraded models are always refused (`selectionEligible: false`).
 * @param {Object} childResult Output from one isolated child/worker run.
 * @param {Object} [options]
 * @returns {Object} Complete per-model evaluation summary (always `selectionDecision: null`).
 */
export function buildModelSummary(childResult, {fixture = null, hostEvaluation = null, gradesPayload = null, incumbentVerdictSummary = null, devAgentCount = 4} = {}) {
    if (childResult?.unmeasured) {
        return {model: childResult.activeBindings?.model || null, activeBindings: childResult.activeBindings || null, isolation: childResult.isolation || null, unmeasured: childResult.unmeasured, gradingStatus: 'ungraded', selectionEligible: false, selectionDecision: null};
    }

    const model         = childResult.activeBindings?.model || null;
    const questionById  = new Map((fixture?.questions || []).map(q => [q.id, q]));
    const stressById    = new Map((fixture?.stressRungs || []).map(r => [r.id, r]));
    const enrichedSteps = (childResult.stepResults || []).map(step => ({...step, runs: enrichStepRuns(step.runs, step.ledger)}));

    const baseWarmRuns = enrichedSteps.flatMap(step => step.runs.map(run => {
        const q         = questionById.get(run.questionId) || {};
        const slotIndex = run.slotIndex ?? 0;
        return {
            entryId               : buildEntryId({model, stepId: step.stepId, slotIndex, questionId: run.questionId}),
            stepId                : step.stepId,
            slotIndex,
            cohort                : step.cohort,
            concurrency           : step.concurrency,
            questionId            : run.questionId,
            category              : run.category || q.category || 'unknown',
            question              : q.question || '',
            reference             : q.reference || '',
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
            answer                : String(run.answer ?? ''),
            references            : run.references || []
        };
    }));

    const baseStressRuns = (childResult.stressResults || []).map(run => {
        const r        = stressById.get(run.questionId) || {};
        const enriched = enrichStepRuns([{...run, calledSynthesis: true}], run.ledger)[0];
        return {
            entryId               : buildEntryId({model, stepId: 'stress', slotIndex: 0, questionId: run.questionId}),
            questionId            : run.questionId,
            category              : 'stress-rung',
            question              : r.question || '',
            reference             : r.reference || '',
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
            degraded              : Boolean(run.degraded),
            degradedCode          : run.degradedCode ?? null,
            error                 : run.error ?? null,
            answer                : String(run.answer ?? '')
        };
    });

    const warmRuns        = annotateRunsWithGrades(baseWarmRuns, gradesPayload);
    const stressRuns      = annotateRunsWithGrades(baseStressRuns, gradesPayload);
    const expectedEntries = [...warmRuns, ...stressRuns].map(r => ({entryId: r.entryId, questionId: r.questionId, category: r.category}));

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

    const verdictSummary          = scoreGradedAnswers(gradesPayload, {model, expectedEntries});
    const gate                    = evaluateSelectionGate({warmRuns, overlap2Runs: warmRuns.filter(r => r.cohort === 'overlap-2'), hostEvaluation, verdictSummary, incumbentVerdictSummary});
    const safeParallelismEnvelope = computeSafeParallelismEnvelope({maxParallelObserved: childResult.activeBindings?.maxParallel ?? 1, baseUrl: childResult.activeBindings?.baseUrl ?? null, cohortSummaries, hostEvaluation, devAgentCount});
    const coldWarmup              = childResult.coldWarmup
        ? {excludedFromGate: true, endToEndMs: childResult.coldWarmup.run?.endToEndMs ?? null, promptChars: childResult.coldWarmup.run?.promptChars ?? null, promptTokens: childResult.coldWarmup.run?.promptTokens ?? null, degraded: Boolean(childResult.coldWarmup.run?.degraded), error: childResult.coldWarmup.run?.error ?? null, ledger: childResult.coldWarmup.ledger || null}
        : null;

    return {
        model,
        activeBindings   : childResult.activeBindings || null,
        queueCapacity    : childResult.queueCapacity ?? null,
        indexCount       : childResult.indexCount ?? null,
        isolation        : childResult.isolation || null,
        gradingStatus    : verdictSummary.status,
        selectionEligible: gate.selectionEligible,
        selectionDecision: null,
        coldWarmup,
        warmLedger       : childResult.warmLedger || null,
        cohortSummaries,
        verdictSummary,
        gate,
        safeParallelismEnvelope,
        warmRuns,
        stressRuns
    };
}

/**
 * @summary Applies a filled-in grading ledger to a previously captured comparison report,
 * recomputing verdict counts and gate eligibility without re-executing models.
 * @param {Object} report Previously captured report JSON.
 * @param {Object} gradesPayload Reader-filled grading ledger JSON.
 * @returns {Object} Updated report with refreshed verdict summaries and gate decisions.
 */
export function applyGradesToReport(report, gradesPayload) {
    const hostEvaluation          = report?.hostConditions?.validity || evaluateHostConditions(report?.hostConditions);
    const updatedModels           = [];
    let   incumbentVerdictSummary = null;

    for (let idx = 0; idx < (report?.models || []).length; idx++) {
        const m = report.models[idx];
        if (!m || m.unmeasured) { updatedModels.push(m); continue; }

        const warmRuns        = annotateRunsWithGrades(m.warmRuns || [], gradesPayload);
        const stressRuns      = annotateRunsWithGrades(m.stressRuns || [], gradesPayload);
        const expectedEntries = [...warmRuns, ...stressRuns].map(r => ({entryId: r.entryId, questionId: r.questionId, category: r.category}));
        const verdictSummary  = scoreGradedAnswers(gradesPayload, {model: m.model, expectedEntries});
        const gate            = evaluateSelectionGate({warmRuns, overlap2Runs: warmRuns.filter(r => r.cohort === 'overlap-2'), hostEvaluation, verdictSummary, incumbentVerdictSummary: idx === 0 ? null : incumbentVerdictSummary});

        if (idx === 0) incumbentVerdictSummary = verdictSummary;
        updatedModels.push({...m, gradingStatus: verdictSummary.status, selectionEligible: gate.selectionEligible, selectionDecision: null, verdictSummary, gate, warmRuns, stressRuns});
    }

    const measuredModels = updatedModels.filter(m => m && !m.unmeasured);
    return {
        ...report,
        selectionDecision: null,
        allModelsGraded  : measuredModels.length > 0 && measuredModels.every(m => m.verdictSummary?.fullyGraded),
        gradingLedger    : gradesPayload || report.gradingLedger || null,
        models           : updatedModels
    };
}
