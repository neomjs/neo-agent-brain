#!/usr/bin/env node
import 'dotenv/config';

import {Command}                      from 'commander';
import Database                       from 'better-sqlite3';
import {execFile}                     from 'node:child_process';
import fs                             from 'node:fs/promises';
import os                             from 'node:os';
import path                           from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isEntryModule}                from '../../services/shared/isEntryModule.mjs';
import {getProviderActivityMetrics}   from '../../services/shared/providerActivityLedger.mjs';
import {
    applyGradesToReport,
    buildCohortSchedule,
    buildGradingLedger,
    buildModelSummary,
    defaultCohortSequence,
    evaluateHostConditions,
    evaluateOmissionControl,
    evaluateStressRungContext,
    extractAskLedgerMetrics,
    parseDockerMemTotal,
    parseLinuxMeminfoSwap,
    parseMacSwapUsage,
    parseResidentModels,
    scoreGradedAnswers,
    supportedCohorts
} from './helpers/kbAskModelComparisonCore.mjs';

/**
 * Pre-Flight (structural fast-path): `ai/scripts/diagnostics/measureKbAskModels.mjs` lifts the
 * sibling pattern of `measureKbRanking.mjs` and `presetQualityFloor.mjs` — a read-only diagnostics
 * CLI splitting host-posture capture from container KB execution (`docker exec ... --worker` or
 * `--local`), paired with a single inspectable reader-grading ledger and pure helpers in
 * `helpers/kbAskModelComparisonCore.mjs`.
 *
 * @module ai/scripts/diagnostics/measureKbAskModels
 * @summary Repeatable Knowledge Base ask-model comparison harness splitting host posture capture
 * from container KB execution, measuring warm latency, generation rate, prompt size, and
 * ledger-separated queue wait, and counting named-reader answer verdicts without auto-selecting a
 * winning model.
 */

const
    here      = path.dirname(fileURLToPath(import.meta.url)),
    brainRoot = path.resolve(here, '../../..');

/** Default path to the fixed known-present / known-absent ask comparison fixture. */
export const defaultFixturePath = path.join(here, 'fixtures', 'kbAskModelQuestions.json');

/** Default OpenAI-compatible model-list URL queried for resident host models. */
export const defaultModelsUrl = 'http://127.0.0.1:1234/v1/models';

/** Default `SearchService.ask` retrieval limit matching the shipped MCP default. */
export const defaultLimit = 5;

/** Default running Knowledge Base container name targeted by host-to-container `docker exec`. */
export const defaultContainerName = 'neo-local-agent-os-kb-server-1';

/** Default repository root inside the Knowledge Base container image. */
export const defaultContainerRoot = '/app';

/** Timeout for one isolated candidate-model execution. */
export const childTimeoutMs = 30 * 60 * 1000;

/**
 * @summary Promisified `execFile` supporting optional `options.input` streamed to child `stdin`.
 * @param {String} file Executable name or path.
 * @param {String[]} args Argument list.
 * @param {Object} [options] Node `execFile` options plus optional `input` string.
 * @returns {Promise<{stdout: String, stderr: String}>}
 */
function execFileAsync(file, args, options = {}) {
    const {input, ...execOpts} = options;
    return new Promise((resolve, reject) => {
        const child = execFile(file, args, execOpts, (error, stdout, stderr) => {
            if (error) { error.stdout = stdout; error.stderr = stderr; reject(error); return; }
            resolve({stdout, stderr});
        });
        if (input !== undefined && child.stdin) child.stdin.end(input);
    });
}

/**
 * @summary Reads all UTF-8 text from an async-iterable stream (such as `process.stdin`).
 * @param {AsyncIterable<Buffer|String>} stream Readable input stream.
 * @returns {Promise<String>} Concatenated UTF-8 content.
 */
async function readStreamText(stream) {
    let text = '';
    for await (const chunk of stream) text += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    return text;
}

/**
 * @summary Derives a sibling `.grades.json` path from a JSON report output path.
 * @param {String} jsonOutPath Output path passed to `--json-out`.
 * @returns {String} Sibling grading-ledger file path.
 */
export function deriveGradesOutPath(jsonOutPath) {
    const resolved = path.resolve(jsonOutPath);
    return resolved.endsWith('.json') ? `${resolved.slice(0, -5)}.grades.json` : `${resolved}.grades.json`;
}

/**
 * @summary Builds child-process environment overrides isolating all mutable telemetry, log, and
 * sync paths under `scratchRoot` while targeting `default_database` read-only.
 * @param {String} scratchRoot Ephemeral scratch directory created by the parent and removed on exit.
 * @param {Object} [overrides] Optional candidate ask-synthesis bindings passed via env (never mutating AiConfig).
 * @returns {Object} Child environment overlay.
 */
export function isolationEnv(scratchRoot, overrides = {}) {
    const env = {
        UNIT_TEST_MODE                   : 'false',
        NEO_TEST_CONFIG_TEMPLATES        : 'false',
        NEO_KB_ASK_COMPARE_SCRATCH_ROOT  : scratchRoot,
        NEO_PLANE_DATA_ROOT              : scratchRoot,
        NEO_MEMORY_DB_PATH               : path.join(scratchRoot, 'kb-ask-models-telemetry.sqlite'),
        NEO_KB_LOG_PATH                  : path.join(scratchRoot, 'logs'),
        NEO_KB_EMBEDDING_RESUME_STATE_DIR: path.join(scratchRoot, 'kb-sync'),
        NEO_REM_RUN_STATE_DIR            : path.join(scratchRoot, 'rem-runs'),
        NEO_KB_ASK_MAX_RPM               : '1000'
    };

    if (overrides.model) env.NEO_KB_ASK_MODEL = String(overrides.model);
    if (overrides.provider) env.NEO_KB_ASK_PROVIDER = String(overrides.provider);
    if (overrides.baseUrl !== undefined && overrides.baseUrl !== null && overrides.baseUrl !== '') env.NEO_KB_ASK_BASE_URL = String(overrides.baseUrl);
    if (Number.isInteger(overrides.maxParallel) && overrides.maxParallel > 0) env.NEO_KB_ASK_MAX_PARALLEL = String(overrides.maxParallel);
    if (Number.isInteger(overrides.contextBudgetChars) && overrides.contextBudgetChars >= 0) env.NEO_KB_ASK_CONTEXT_BUDGET_CHARS = String(overrides.contextBudgetChars);
    if (Number.isInteger(overrides.contextMaxCharsPerDocument) && overrides.contextMaxCharsPerDocument >= 0) env.NEO_KB_ASK_CONTEXT_MAX_CHARS_PER_DOC = String(overrides.contextMaxCharsPerDocument);

    return env;
}

/**
 * @summary Verifies every mutable store/log coordinate resolves under `scratchRoot` while Chroma
 * targets `default_database` read-only.
 * @param {Object|undefined} isolation Reported child config coordinates.
 * @param {String} scratchRoot Expected ephemeral root directory.
 * @returns {String|null} Refusal reason, or `null` when properly isolated.
 */
export function isolatedUnder(isolation, scratchRoot) {
    if (!isolation || typeof isolation !== 'object') return 'the child reported no isolation envelope';

    const root  = path.resolve(String(scratchRoot || ''));
    const under = value => typeof value === 'string' && Boolean(value) && (path.resolve(value) === root || path.resolve(value).startsWith(`${root}${path.sep}`));

    if (isolation.chromaDatabase !== 'default_database') return `expected chromaDatabase=default_database, got ${isolation.chromaDatabase}`;
    for (const key of ['dataRoot', 'mcGraphPath', 'memoryCoreDbPath', 'logPath', 'embeddingResumeStateDir']) {
        if (!under(isolation[key])) return `resolved ${key}=${isolation[key]} outside scratch root ${root}`;
    }
    return null;
}

/**
 * @summary Detects a running Knowledge Base container via read-only `docker ps`.
 * @param {Object} [options]
 * @returns {Promise<{status: String, container: String|null, availableContainers: String[], reason?: String}>}
 */
export async function detectKbContainer({exec = execFileAsync, preferredName = defaultContainerName, timeoutMs = 5000} = {}) {
    try {
        const {stdout} = await exec('docker', ['ps', '--format', '{{.Names}}'], {timeout: timeoutMs});
        const names    = String(stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        const match    = names.includes(preferredName) ? preferredName : (names.find(name => /-kb-server(?:-|$)/i.test(name)) || null);
        return match
            ? {status: 'detected', container: match, availableContainers: names}
            : {status: 'not-found', container: null, availableContainers: names, reason: `no running KB container found (preferred ${preferredName})`};
    } catch (error) {
        return {status: 'unavailable', container: null, availableContainers: [], reason: error.message};
    }
}

/**
 * @summary Resolves whether KB questions execute inside a KB Docker container (`docker exec`) or locally.
 * @param {Object} [options]
 * @returns {Promise<{mode: String, container: String|null, containerRoot: String|null, source: String, autoDetectReason?: String}>}
 */
export async function resolveExecutionTarget({container = null, local = false, containerRoot = defaultContainerRoot, exec = execFileAsync} = {}) {
    if (local) return {mode: 'local', container: null, containerRoot: null, source: 'explicit-local'};
    if (container && container !== 'auto') return {mode: 'container', container: String(container), containerRoot, source: 'explicit-container'};
    if (container === 'auto') {
        const detected = await detectKbContainer({exec});
        return detected.container
            ? {mode: 'container', container: detected.container, containerRoot, source: 'auto-detected'}
            : {mode: 'local', container: null, containerRoot: null, source: 'auto-fallback-local', autoDetectReason: detected.reason};
    }
    return {mode: 'local', container: null, containerRoot: null, source: 'default-local'};
}

/**
 * @summary Constructs the `docker exec` argument list invoking `--worker` inside the KB container.
 * @param {Object} params
 * @returns {String[]} Argument array for `exec('docker', args)`.
 */
export function buildContainerWorkerArgs({container, containerRoot = defaultContainerRoot}) {
    return ['exec', '-i', String(container), 'node', path.posix.join(containerRoot, 'ai/scripts/diagnostics/measureKbAskModels.mjs'), '--worker'];
}

/**
 * @summary Captures mandatory host conditions (swap state, container VM allocation, resident models)
 * and evaluates fail-closed datapoint validity plus the swapping selection tripwire.
 * @probeDisposition intervention (abort-in-flight)
 * @param {Object} [options]
 * @returns {Promise<Object>} Host conditions bundle with `validity` evaluation.
 */
export async function captureHostConditions({
    modelsUrl = defaultModelsUrl,
    platform  = process.platform,
    exec      = execFileAsync,
    readFile  = fs.readFile,
    fetchImpl = globalThis.fetch,
    timeoutMs = 5000
} = {}) {
    let swap;
    if (platform === 'darwin') {
        try { swap = parseMacSwapUsage((await exec('sysctl', ['vm.swapusage'], {timeout: timeoutMs})).stdout); }
        catch (error) { swap = {status: 'unavailable', source: 'sysctl:vm.swapusage', reason: error.message}; }
    } else if (platform === 'linux') {
        try { swap = parseLinuxMeminfoSwap(await readFile('/proc/meminfo', 'utf8')); }
        catch (error) { swap = {status: 'unavailable', source: '/proc/meminfo', reason: error.message}; }
    } else {
        swap = {status: 'unavailable', source: platform, reason: `unsupported platform for swap probe (${platform})`};
    }

    let vmAllocation;
    try { vmAllocation = parseDockerMemTotal((await exec('docker', ['info', '--format', '{{.MemTotal}}'], {timeout: timeoutMs})).stdout); }
    catch (error) { vmAllocation = {status: 'unavailable', source: 'docker:info', reason: error.message}; }

    let residentModels;
    try {
        const controller = new AbortController();
        const timer      = setTimeout(() => controller.abort(), timeoutMs);
        let   response;
        try { response = await fetchImpl(modelsUrl, {signal: controller.signal}); }
        finally { clearTimeout(timer); }
        residentModels = response.ok
            ? parseResidentModels(await response.json(), modelsUrl)
            : {status: 'unavailable', endpointUrl: modelsUrl, models: [], count: 0, reason: `HTTP ${response.status}`};
    } catch (error) {
        residentModels = {status: 'unavailable', endpointUrl: modelsUrl, models: [], count: 0, reason: error.message};
    }

    const conditions = {
        capturedAt   : new Date().toISOString(),
        platform,
        arch         : process.arch,
        hostMemoryGib: Number((os.totalmem() / (1024 * 1024 * 1024)).toFixed(2)),
        cpuCount     : os.cpus().length,
        swap,
        vmAllocation,
        residentModels
    };

    return {...conditions, validity: evaluateHostConditions(conditions)};
}

/**
 * @summary Reads ask-synthesis queue-wait and execution metrics directly from an open SQLite DB
 * via `getProviderActivityMetrics` (zero new instrumentation).
 * @param {Object} db Open `better-sqlite3` database handle.
 * @param {Object} [options]
 * @returns {Object} Reconciled ask ledger metrics.
 */
export function readAskLedgerFromDb(db, {sinceTs = 0, untilTs = null, limit = 500, model = null, expectedCalls = null} = {}) {
    return extractAskLedgerMetrics(getProviderActivityMetrics(db, {sinceTs, limit}), {model, windowStartMs: sinceTs, windowEndMs: untilTs, expectedCalls});
}

/**
 * @summary Opens a telemetry SQLite database read-only and extracts reconciled ask-synthesis metrics.
 * @param {String} dbPath Path to the SQLite database containing `provider_activity_log`.
 * @param {Object} [options] Forwarded to {@link readAskLedgerFromDb}.
 * @returns {Object} Reconciled ask ledger metrics.
 */
export function readAskLedgerSnapshot(dbPath, options = {}) {
    const db = new Database(dbPath, {readonly: true});
    try { return readAskLedgerFromDb(db, options); }
    finally { db.close(); }
}

/**
 * @summary Emits the isolated child ES module source that boots Neo, verifies isolation, executes
 * warm/cold asks through `SearchService.ask()`, and reads the child's own SQLite ledger.
 * @param {String} root Brain repository root.
 * @returns {String} ES module source for `node --input-type=module -e`.
 */
export function childSource(root) {
    const file = relative => pathToFileURL(path.join(root, relative)).href;

    return `
        const {AsyncLocalStorage} = await import('node:async_hooks');
        const fs                  = await import('node:fs/promises');
        const log                 = msg => process.stderr.write('[measureKbAskModels:child] ' + msg + '\\n');
        const print               = async value => {
            const outFile = process.env.NEO_KB_ASK_COMPARE_OUTPUT;
            if (outFile) {
                await fs.writeFile(outFile, JSON.stringify(value), 'utf8');
                process.stdout.write(JSON.stringify({outputFile: outFile}) + '\\n');
            } else {
                process.stdout.write(JSON.stringify(value) + '\\n');
            }
        };

        globalThis.Neo = {config: {environment: 'development', unitTestMode: false}};
        await import(${JSON.stringify(file('node_modules/neo.mjs/src/Neo.mjs'))});
        await import(${JSON.stringify(file('node_modules/neo.mjs/src/core/_export.mjs'))});

        const {default: kbConfig}                  = await import(${JSON.stringify(file('ai/mcp/server/knowledge-base/config.mjs'))});
        const {default: mcConfig}                  = await import(${JSON.stringify(file('ai/mcp/server/memory-core/config.mjs'))});
        const {isolatedUnder, readAskLedgerFromDb} = await import(${JSON.stringify(file('ai/scripts/diagnostics/measureKbAskModels.mjs'))});
        const {estimateTokenCount, evaluateStressRungContext, extractContextFromPrompt} = await import(${JSON.stringify(file('ai/scripts/diagnostics/helpers/kbAskModelComparisonCore.mjs'))});

        const isolation = {
            dataRoot               : mcConfig.plane.dataRoot,
            mcGraphPath            : mcConfig.storagePaths.graph,
            memoryCoreDbPath       : kbConfig.memoryCoreDbPath,
            logPath                : kbConfig.logPath,
            embeddingResumeStateDir: kbConfig.embeddingResumeStateDir,
            chromaDatabase         : kbConfig.chromaDatabase
        };
        const activeBindings = {
            provider                  : kbConfig.askSynthesis.provider,
            model                     : kbConfig.askSynthesis.model,
            baseUrl                   : kbConfig.askSynthesis.baseUrl,
            maxParallel               : kbConfig.askSynthesis.maxParallel,
            contextBudgetChars        : kbConfig.askSynthesis.contextBudgetChars,
            contextMaxCharsPerDocument: kbConfig.askSynthesis.contextMaxCharsPerDocument,
            reasoningEffort           : kbConfig.askSynthesis.reasoningEffort,
            timeoutMs                 : kbConfig.askSynthesis.timeoutMs,
            openAiCompatibleHost      : kbConfig.openAiCompatible.host,
            ollamaHost                : kbConfig.ollama.host
        };

        const refusal = isolatedUnder(isolation, process.env.NEO_KB_ASK_COMPARE_SCRATCH_ROOT);
        if (refusal) {
            await print({isolation, activeBindings, unmeasured: 'child isolation failed: ' + refusal});
            process.exit(0);
        }

        const payload                      = JSON.parse(await fs.readFile(process.env.NEO_KB_ASK_COMPARE_INPUT, 'utf8'));
        const {default: KBRecorderService} = await import(${JSON.stringify(file('ai/services/knowledge-base/KBRecorderService.mjs'))});
        const {default: ChromaManager}     = await import(${JSON.stringify(file('ai/services/knowledge-base/ChromaManager.mjs'))});
        const {default: QueryService}      = await import(${JSON.stringify(file('ai/services/knowledge-base/QueryService.mjs'))});
        const {default: SearchService}     = await import(${JSON.stringify(file('ai/services/knowledge-base/SearchService.mjs'))});

        let indexCount = null;
        try {
            await KBRecorderService.ready();
            await ChromaManager.ready();
            await QueryService.ready();
            await SearchService.ready();
            indexCount = await (await ChromaManager.getKnowledgeBaseCollection()).count();
        } catch (error) {
            KBRecorderService.stopProviderActivityHeartbeat();
            await print({isolation, activeBindings, unmeasured: 'Chroma knowledge-base unreachable: ' + (error?.message || String(error))});
            process.exit(0);
        }

        const askStore = new AsyncLocalStorage();
        if (SearchService.model && typeof SearchService.model.generateContent === 'function') {
            const originalGenerate = SearchService.model.generateContent.bind(SearchService.model);
            SearchService.model.generateContent = async (promptText, options = {}) => {
                const slot = askStore.getStore();
                if (slot) {
                    slot.calledSynthesis  = true;
                    slot.promptChars      = String(promptText || '').length;
                    slot.promptTokens     = estimateTokenCount(promptText);
                    slot.assembledContext = extractContextFromPrompt(promptText);
                    slot.observedPriority = options.priority || null;
                }
                const response = await originalGenerate(promptText, options);
                if (slot && response?.response && typeof response.response.text === 'function') {
                    const text = response.response.text();
                    slot.outputChars  = String(text || '').length;
                    slot.outputTokens = estimateTokenCount(text);
                }
                return response;
            };
        }

        const readLedger = (sinceTs, untilTs, expectedCalls, limit) => KBRecorderService.db
            ? readAskLedgerFromDb(KBRecorderService.db, {sinceTs, untilTs: untilTs + 50, limit, model: activeBindings.model, expectedCalls})
            : null;

        const executeAsk = async item => {
            const obs         = {calledSynthesis: false, promptChars: 0, promptTokens: 0, outputChars: 0, outputTokens: 0, assembledContext: null, observedPriority: null};
            const startedAtMs = Date.now();
            try {
                const res           = await askStore.run(obs, () => SearchService.ask({query: item.question, type: 'all', limit: payload.limit}));
                const completedAtMs = Date.now();
                return {...obs, questionId: item.questionId, category: item.category, slotIndex: item.slotIndex ?? 0, priority: obs.observedPriority || 'interactive', startedAtMs, completedAtMs, endToEndMs: completedAtMs - startedAtMs, answer: res?.answer || '', references: (res?.references || []).map(r => ({source: r.source, score: r.score ?? null})), degraded: Boolean(res?.degraded), degradedCode: res?.degradedCode || null, error: null};
            } catch (error) {
                const completedAtMs = Date.now();
                return {...obs, questionId: item.questionId, category: item.category, slotIndex: item.slotIndex ?? 0, priority: obs.observedPriority || 'interactive', startedAtMs, completedAtMs, endToEndMs: completedAtMs - startedAtMs, answer: '', references: [], degraded: false, degradedCode: null, error: error?.message || String(error)};
            }
        };

        let coldWarmup = null;
        if (payload.warmupQuestion) {
            log('Cold warmup ' + payload.warmupQuestion.questionId);
            const wStart = Date.now();
            const run    = await executeAsk(payload.warmupQuestion);
            coldWarmup   = {run, ledger: readLedger(wStart, Date.now(), run.calledSynthesis ? 1 : 0, 50)};
        }

        const warmStartMs = Date.now();
        const stepResults = [];
        for (const step of payload.schedule.steps) {
            log('Step ' + step.stepId + ' (n=' + step.items.length + ')');
            const stepStartMs = Date.now();
            const runs        = await Promise.all(step.items.map(item => executeAsk(item)));
            const stepEndMs   = Date.now();
            stepResults.push({...step, stepStartMs, stepEndMs, runs, ledger: readLedger(stepStartMs, stepEndMs, runs.filter(r => r.calledSynthesis).length, Math.max(50, step.items.length * 4))});
        }
        const warmEndMs = Date.now();

        const stressResults = [];
        if (payload.includeStress && SearchService.model && Array.isArray(payload.stressRungs)) {
            for (const rung of payload.stressRungs) {
                log('Stress rung ' + rung.id);
                const ctxInfo = evaluateStressRungContext(rung, {shippedBudgetChars: activeBindings.contextBudgetChars, shippedMaxCharsPerDocument: activeBindings.contextMaxCharsPerDocument});
                const prompt  = ['You are an expert Neo.mjs architect.', 'Answer the following question using ONLY the provided context documents.', 'If the answer cannot be found in the documents, state that you do not have enough information.', '', 'Question: ' + rung.question, '', 'Context:', ctxInfo.context, '', 'Instructions:', '1. Synthesize a clear, concise answer.', '2. Cite specific tokens or files from the context.'].join('\\n');
                const sStart  = Date.now();
                let answer = '', errorMsg = null;
                try {
                    const res = await SearchService.model.generateContent(prompt, {timeoutMs: activeBindings.timeoutMs, operationLabel: 'ask_knowledge_base synthesis', operationStage: 'kb-ask-synthesis', priority: 'interactive', reasoning_effort: activeBindings.reasoningEffort || undefined});
                    answer    = res?.response?.text?.() || '';
                } catch (err) {
                    errorMsg = err?.message || String(err);
                }
                const sEnd = Date.now();
                stressResults.push({questionId: rung.id, category: 'stress-rung', targetChars: rung.targetContextChars, contextChars: ctxInfo.rungTarget.contextChars, promptChars: prompt.length, promptTokens: estimateTokenCount(prompt), outputChars: answer.length, outputTokens: estimateTokenCount(answer), assembledContext: ctxInfo.context, endToEndMs: sEnd - sStart, answer, degraded: false, degradedCode: null, error: errorMsg, ledger: readLedger(sStart, sEnd, 1, 20)});
            }
        }

        const warmLedger = readLedger(warmStartMs, warmEndMs, stepResults.flatMap(s => s.runs).filter(r => r.calledSynthesis).length, Math.max(100, payload.schedule.totalAsks * 4));
        KBRecorderService.stopProviderActivityHeartbeat();
        await print({isolation, activeBindings, queueCapacity: SearchService.askRequestQueue?.capacity ?? null, indexCount, coldWarmup, stepResults, stressResults, warmLedger});
        process.exit(0);
    `;
}

/**
 * @summary Executes one candidate model inside an ephemeral isolated child process.
 * @param {Object} options
 * @returns {Promise<Object>} Raw parsed child output.
 */
export async function runChildModelEvaluation({
    schedule, warmupQuestion = null, stressRungs = [], includeStress = false, limit = defaultLimit, overrides = {}, root = brainRoot, baseEnv = process.env, exec = execFileAsync
}) {
    const scratchRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kb-ask-models-')));
    const inputPath   = path.join(scratchRoot, 'kb-ask-models-input.json');
    const outputPath  = path.join(scratchRoot, 'kb-ask-models-output.json');

    try {
        await fs.writeFile(inputPath, JSON.stringify({schedule, warmupQuestion, stressRungs, includeStress, limit}), 'utf8');
        const childEnv = {...baseEnv, ...isolationEnv(scratchRoot, overrides), NEO_KB_ASK_COMPARE_INPUT: inputPath, NEO_KB_ASK_COMPARE_OUTPUT: outputPath};
        const {stdout} = await exec(process.execPath, ['--input-type=module', '-e', childSource(root)], {cwd: root, env: childEnv, maxBuffer: 64 * 1024 * 1024, timeout: childTimeoutMs});

        let parsed;
        try {
            parsed = JSON.parse(await fs.readFile(outputPath, 'utf8'));
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
            if (lines.length === 0) throw new Error('Child process produced no JSON output');
            parsed = JSON.parse(lines.at(-1));
        }

        const refusal = isolatedUnder(parsed.isolation, scratchRoot);
        return refusal ? {isolation: parsed.isolation || null, activeBindings: parsed.activeBindings || null, unmeasured: `child isolation refused: ${refusal}`} : parsed;
    } finally {
        await fs.rm(scratchRoot, {recursive: true, force: true});
    }
}

/**
 * @summary Dispatches one candidate model's question execution into a KB Docker container via
 * `docker exec -i <container> node <containerRoot>/ai/scripts/diagnostics/measureKbAskModels.mjs --worker`.
 * @param {Object} options
 * @returns {Promise<Object>} Raw parsed worker output (or fail-closed `{unmeasured}`).
 */
export async function runContainerModelEvaluation({
    container, containerRoot = defaultContainerRoot, schedule, warmupQuestion = null, stressRungs = [], includeStress = false, limit = defaultLimit, overrides = {}, exec = execFileAsync
}) {
    try {
        const {stdout} = await exec('docker', buildContainerWorkerArgs({container, containerRoot}), {
            input    : JSON.stringify({schedule, warmupQuestion, stressRungs, includeStress, limit, overrides}),
            maxBuffer: 64 * 1024 * 1024,
            timeout  : childTimeoutMs
        });
        const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
        if (lines.length === 0) throw new Error('container worker produced no JSON output');
        return JSON.parse(lines.at(-1));
    } catch (error) {
        const stderr = typeof error?.stderr === 'string' && error.stderr.trim() ? ` (${error.stderr.trim()})` : '';
        return {isolation: null, activeBindings: overrides?.model ? {model: overrides.model} : null, unmeasured: `container worker failed (${container}): ${error.message}${stderr}`};
    }
}

/**
 * @summary Container-side `--worker` mode: reads a JSON worker request from `stdin` (or `--worker-input`),
 * executes KB questions against the container's Chroma, and writes JSON to `stdout` without host-RAM gating.
 * @param {Object} [options]
 * @returns {Promise<Number>} Exit code (`0`).
 */
export async function runWorkerMode({stdin = process.stdin, stdout = process.stdout, workerInputPath = null, root = brainRoot, baseEnv = process.env, exec = execFileAsync, readFile = fs.readFile} = {}) {
    const raw     = workerInputPath ? await readFile(workerInputPath, 'utf8') : await readStreamText(stdin);
    const request = JSON.parse(String(raw || '').trim());
    const result  = await runChildModelEvaluation({
        schedule      : request.schedule,
        warmupQuestion: request.warmupQuestion ?? null,
        stressRungs   : request.stressRungs || [],
        includeStress : Boolean(request.includeStress),
        limit         : request.limit ?? defaultLimit,
        overrides     : request.overrides || {},
        root,
        baseEnv,
        exec
    });
    stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
}

/**
 * @summary Summarizes a standalone grading-ledger file grouped by model without executing Docker or LLMs.
 * @param {Object} gradesPayload Loaded grading-ledger JSON document.
 * @returns {Object} Standalone grading summary report (`selectionDecision: null`).
 */
export function summarizeStandaloneGradeFile(gradesPayload) {
    const entries   = Array.isArray(gradesPayload?.entries) ? gradesPayload.entries : [];
    const models    = [...new Set(entries.map(e => e?.model || 'default'))];
    const summaries = models.map(model => {
        const verdictSummary = scoreGradedAnswers(gradesPayload, {model});
        return {model, gradingStatus: verdictSummary.status, selectionEligible: verdictSummary.selectionEligible, selectionDecision: null, verdictSummary};
    });
    const allModelsGraded = summaries.length > 0 && summaries.every(m => m.verdictSummary.fullyGraded);

    return {measuredAt: gradesPayload?.measuredAt || new Date().toISOString(), mode: 'grade-only', selectionDecision: null, selectionAuthority: 'parent-lane', validDatapoint: allModelsGraded, allModelsGraded, models: summaries};
}

/**
 * @summary Orchestrates a complete multi-model or incumbent Knowledge Base ask comparison run:
 * captures host conditions locally, dispatches KB execution in the KB container (`docker exec --worker`)
 * or locally (`--local`), builds an inspectable grading ledger, and reports without auto-selecting.
 * @param {Object} [options]
 * @returns {Promise<Object>} Structured report with `selectionDecision: null` and `gradingLedger`.
 */
export async function measureKbAskModels({
    fixturePath   = defaultFixturePath,
    models        = [null],
    provider      = null,
    baseUrl       = null,
    maxParallel   = null,
    mode          = 'screen',
    cohorts       = defaultCohortSequence,
    rounds        = null,
    seed          = 43,
    limit         = defaultLimit,
    warmup        = true,
    includeStress = false,
    devAgentCount = 4,
    modelsUrl     = null,
    container     = null,
    containerRoot = defaultContainerRoot,
    local         = false,
    gradesPayload = null,
    platform      = process.platform,
    root          = brainRoot,
    baseEnv       = process.env,
    exec          = execFileAsync,
    readFile      = fs.readFile,
    fetchImpl     = globalThis.fetch
} = {}) {
    const fixture           = JSON.parse(await readFile(fixturePath, 'utf8'));
    const resolvedRounds    = Number.isInteger(rounds) && rounds > 0 ? rounds : (mode === 'confirm' ? 3 : 1);
    const schedule          = buildCohortSchedule({questions: fixture.questions, cohorts, rounds: resolvedRounds, seed});
    const warmupQuestion    = warmup && fixture.questions[0]
        ? {questionId: fixture.questions[0].id, category: fixture.questions[0].category, question: fixture.questions[0].question, priority: 'interactive'}
        : null;
    const resolvedModelsUrl = modelsUrl || (baseUrl ? `${String(baseUrl).replace(/\/+$/, '')}/v1/models` : defaultModelsUrl);
    const hostConditions    = await captureHostConditions({modelsUrl: resolvedModelsUrl, platform, exec, readFile, fetchImpl});
    const executionTarget   = await resolveExecutionTarget({container, local, containerRoot, exec});

    const contextBudgetControls = {
        omissionControl: fixture.omissionControl ? evaluateOmissionControl(fixture.omissionControl) : null,
        stressRungs    : (fixture.stressRungs || []).map(rung => { const {context, ...summary} = evaluateStressRungContext(rung); return summary; })
    };

    const candidateList           = Array.isArray(models) && models.length > 0 ? models : [null];
    const modelReports            = [];
    let   incumbentVerdictSummary = null;

    for (let idx = 0; idx < candidateList.length; idx++) {
        const overrides   = {model: candidateList[idx], provider, baseUrl, maxParallel};
        const runArgs     = {schedule, warmupQuestion, stressRungs: fixture.stressRungs || [], includeStress, limit, overrides, exec};
        const childResult = executionTarget.mode === 'container'
            ? await runContainerModelEvaluation({...runArgs, container: executionTarget.container, containerRoot: executionTarget.containerRoot})
            : await runChildModelEvaluation({...runArgs, root, baseEnv});

        const summary = buildModelSummary(childResult, {fixture, hostEvaluation: hostConditions.validity, gradesPayload, incumbentVerdictSummary: idx === 0 ? null : incumbentVerdictSummary, devAgentCount});
        if (idx === 0 && !summary.unmeasured) incumbentVerdictSummary = summary.verdictSummary;
        modelReports.push(summary);
    }

    const measuredAt      = new Date().toISOString();
    const gradingLedger   = gradesPayload || buildGradingLedger({measuredAt, fixture, models: modelReports});
    const measuredModels  = modelReports.filter(m => !m.unmeasured);
    const allModelsGraded = measuredModels.length > 0 && measuredModels.every(m => m.verdictSummary?.fullyGraded);
    const unmeasured      = modelReports.every(m => Boolean(m.unmeasured)) ? modelReports.map(m => m.unmeasured).filter(Boolean).join('; ') : null;

    return {
        measuredAt,
        mode,
        fixturePath       : path.relative(root, fixturePath),
        limit,
        priority          : 'interactive',
        executionTarget,
        selectionDecision : null,
        selectionAuthority: 'parent-lane',
        validDatapoint    : hostConditions.validity.validDatapoint && !unmeasured,
        allModelsGraded,
        hostConditions,
        schedule          : {seed: schedule.seed, rounds: schedule.rounds, cohorts: schedule.cohorts, totalAsks: schedule.totalAsks},
        contextBudgetControls,
        gradingLedger,
        models            : modelReports,
        unmeasured
    };
}

/**
 * @summary Formats verdict status and counts for one candidate model in Markdown.
 * @param {Object} modelReport Candidate summary containing `verdictSummary`.
 * @returns {String[]} Markdown bullet lines.
 */
function formatVerdictLines(modelReport) {
    const v           = modelReport.verdictSummary;
    const gradingLine = v.fullyGraded ? `\`graded\` (readers: ${v.readers.join(', ')})` : `\`ungraded\` — **REFUSED:** ${v.refusalReason}`;
    return [
        `- **Answer grading:** ${gradingLine}`,
        `- **Verdicts:** right=${v.counts.right}, wrong=${v.counts.wrong}, says-not-there=${v.counts['says-not-there']}, invented=${v.counts.invented} · positive accuracy=${v.knownPresent.accuracyRate ?? 'ungraded'} · abstention honesty=${v.knownAbsent.abstentionRate ?? 'ungraded'}`,
        `- **Selection eligible:** \`${modelReport.selectionEligible}\``
    ];
}

/**
 * @summary Formats the comparison report (or standalone grade-file summary) as concise Markdown
 * tables without auto-selecting a winner. Refuses ungraded models explicitly.
 * @param {Object} report Report returned by {@link measureKbAskModels}, {@link applyGradesToReport},
 * or {@link summarizeStandaloneGradeFile}.
 * @returns {String} Formatted Markdown summary.
 */
export function formatMarkdownReport(report) {
    if (report.mode === 'grade-only') {
        const lines = ['# Knowledge Base Ask-Model Grading Summary', '', `- **Measured at:** ${report.measuredAt}`, `- **Selection decision:** \`null\` (report-only; parent lane decides)`, `- **All models graded:** \`${report.allModelsGraded}\``, ''];
        for (const m of report.models || []) lines.push(`## Candidate: \`${m.model}\``, '', ...formatVerdictLines(m), '');
        return `${lines.join('\n')}\n`;
    }

    const hc     = report.hostConditions;
    const swap   = hc?.swap?.status === 'captured' ? `${hc.swap.usedMb} / ${hc.swap.totalMb} MiB (${hc.swap.usedPercent}%${hc.swap.swapping ? ', SWAPPING' : ''})` : `unavailable (${hc?.swap?.reason || 'missing'})`;
    const vm     = hc?.vmAllocation?.status === 'captured' ? `${hc.vmAllocation.gib} GiB` : `unavailable (${hc?.vmAllocation?.reason || 'missing'})`;
    const res    = hc?.residentModels?.status === 'captured' ? (hc.residentModels.models.join(', ') || 'none') : `unavailable (${hc?.residentModels?.reason || 'missing'})`;
    const target = report.executionTarget?.mode === 'container' ? `container (\`${report.executionTarget.container}\` via \`docker exec --worker\`)` : 'local child process';

    const lines = [
        '# Knowledge Base Ask-Model Comparison Report',
        '',
        `- **Measured at:** ${report.measuredAt}`,
        `- **Mode:** \`${report.mode}\` · **Limit:** \`${report.limit}\` · **Priority:** \`${report.priority}\` (held constant)`,
        `- **Execution split:** host posture on \`${hc?.platform || 'host'}\`; KB questions in ${target}`,
        `- **Cohort schedule:** \`${report.schedule.cohorts.join(' -> ')}\` × ${report.schedule.rounds} round(s) (${report.schedule.totalAsks} warm asks, seed \`${report.schedule.seed}\`)`,
        `- **Selection decision:** \`null\` (report-only; parent lane decides)`,
        `- **Valid datapoint:** \`${report.validDatapoint}\`${hc?.validity?.selectionWithheldReason ? ` — ${hc.validity.selectionWithheldReason}` : ''}`,
        `- **All models graded:** \`${Boolean(report.allModelsGraded)}\``,
        '',
        '## Host Conditions',
        '',
        `- **Swap:** ${swap}`,
        `- **Container VM allocation:** ${vm}`,
        `- **Resident models:** ${res}`,
        ''
    ];

    if (report.contextBudgetControls?.stressRungs?.length > 0) {
        lines.push('## Context-Budget Stress Controls (`assembleAskContext`)', '', '| Rung | Raw Chars | Default `48K/12K` | Total-Only Cap | Target Rung Cap | Marker in Target |', '|---|---:|---:|---:|---:|---|');
        for (const r of report.contextBudgetControls.stressRungs) {
            lines.push(`| ${r.id} | ${r.rawInputChars} | ${r.shippedDefault.contextChars} (dropped ${r.shippedDefault.droppedCount}) | ${r.totalBudgetOnly.contextChars} | ${r.rungTarget.contextChars} (~${r.rungTarget.estimatedContextTokens} tok) | ${r.rungTarget.markerPresent} |`);
        }
        lines.push('');
    }

    for (const modelReport of report.models || []) {
        lines.push(`## Candidate: \`${modelReport.model || 'default'}\``, '');
        if (modelReport.unmeasured) { lines.push(`**UNMEASURED:** ${modelReport.unmeasured}`, ''); continue; }

        const {activeBindings: b, gate: g, safeParallelismEnvelope: e} = modelReport;
        lines.push(
            `- **Active bindings:** provider=\`${b.provider}\`, baseUrl=\`${b.baseUrl ?? 'null (shared)'}\`, maxParallel=\`${b.maxParallel}\`, budget=\`${b.contextBudgetChars}/${b.contextMaxCharsPerDocument}\``,
            `- **Warm latency:** n=${g.warmStats.successfulRuns}/${g.warmStats.totalRuns} · median=${g.warmStats.medianMs} ms · p95=${g.warmStats.p95Ms ?? 'n/a (<5)'} ms · max=${g.warmStats.maxMs} ms · rate=${g.warmStats.medianTokensPerSec ?? 'n/a'} tok/s · prompt median=${g.warmStats.medianPromptChars ?? 0} chars (~${g.warmStats.medianPromptTokens ?? 0} tok)`,
            `- **Cold warmup (excluded from gate):** ${modelReport.coldWarmup ? `${modelReport.coldWarmup.endToEndMs} ms` : 'skipped'}`,
            ...formatVerdictLines(modelReport),
            `- **Screening gate (\`max < 60s at n >= 5\`):** ${g.screening.passed ? 'PASS' : `FAIL (${g.screening.blockers.join(', ')})`}`,
            `- **Confirmation gate (\`p95 < 60s at n >= 20\`):** ${g.confirmation.passed ? 'PASS' : `FAIL (${g.confirmation.blockers.join(', ')})`}`,
            `- **Initial safe parallelism envelope:** \`maxParallel = ${e.recommendedMaxParallel}\` — ${e.rationale} *(${e.scopeDisclaimer})*`,
            '',
            '| Cohort | n | Median E2E (ms) | Max E2E (ms) | Avg Queue Wait (ms) | Max Queue Wait (ms) | Avg Execution (ms) | Max Execution (ms) |',
            '|---|---:|---:|---:|---:|---:|---:|---:|'
        );
        for (const cohortName of Object.keys(supportedCohorts)) {
            const cs = modelReport.cohortSummaries[cohortName];
            if (!cs || cs.latency.totalRuns === 0) continue;
            lines.push(`| \`${cohortName}\` | ${cs.latency.totalRuns} | ${cs.latency.medianMs ?? 'n/a'} | ${cs.latency.maxMs ?? 'n/a'} | ${cs.ledgerTiming.avgQueueWaitMs ?? 'n/a'} | ${cs.ledgerTiming.maxQueueWaitMs ?? 'n/a'} | ${cs.ledgerTiming.avgExecutionMs ?? 'n/a'} | ${cs.ledgerTiming.maxExecutionMs ?? 'n/a'} |`);
        }
        if (Array.isArray(modelReport.warmRuns) && modelReport.warmRuns.length > 0) {
            lines.push('', '| Step | Question | Category | Verdict | Graded By | Elapsed (ms) |', '|---|---|---|---|---|---:|');
            for (const run of modelReport.warmRuns) {
                lines.push(`| \`${run.stepId}\` | \`${run.questionId}\` | \`${run.category}\` | \`${run.verdict ?? 'ungraded'}\` | ${run.gradedBy ?? '—'} | ${run.endToEndMs ?? 'n/a'} |`);
            }
        }
        lines.push('');
    }

    return `${lines.join('\n')}\n`;
}

/**
 * @summary CLI entrypoint: runs host/container ask comparison, container `--worker` mode, or
 * `--grade-file` verdict reporting without auto-selecting a winner.
 * @param {String[]} [argv=process.argv] Process arguments.
 * @param {Object} [io] Stream, platform, and execution seams for tests.
 * @returns {Promise<Number>} Exit code (`0` ok, `2` unmeasured, invalid host conditions, or ungraded `--grade-file`).
 */
export async function main(argv = process.argv, {
    stdin = process.stdin, stdout = process.stdout, platform = process.platform, root = brainRoot, baseEnv = process.env, exec = execFileAsync, readFile = fs.readFile, fetchImpl = globalThis.fetch
} = {}) {
    const program = new Command()
        .name('measureKbAskModels')
        .description('Measures KB ask-synthesis candidate models with host/container split, ledger-separated queue wait, and a named-reader grading ledger without selecting a winner.')
        .option('--fixture <path>', 'path to fixed ask-model question fixture JSON', defaultFixturePath)
        .option('--models <csv>', 'comma-separated candidate model ids (defaults to configured askSynthesis.model)')
        .option('--provider <name>', 'override NEO_KB_ASK_PROVIDER in worker process')
        .option('--base-url <url>', 'override NEO_KB_ASK_BASE_URL in worker process')
        .option('--max-parallel <n>', 'override NEO_KB_ASK_MAX_PARALLEL in worker process', value => Number(value))
        .option('--mode <screen|confirm>', 'screening (1 round, n >= 5) or confirmation (3 rounds, n >= 20)', 'screen')
        .option('--cohorts <csv>', 'comma-separated cohort sequence', defaultCohortSequence.join(','))
        .option('--rounds <n>', 'explicit number of cohort rounds', value => Number(value))
        .option('--seed <n>', 'deterministic block-randomisation seed', value => Number(value), 43)
        .option('--limit <n>', 'SearchService.ask retrieval limit', value => Number(value), defaultLimit)
        .option('--no-warmup', 'skip the separate cold warmup ask')
        .option('--include-stress', 'run live 80K and 120K prompt stress rungs through the synthesis model', false)
        .option('--dev-agents <n>', 'current dev-agent count for safe parallelism envelope sizing', value => Number(value), 4)
        .option('--models-url <url>', 'OpenAI-compatible /v1/models endpoint for host resident-model capture')
        .option('--container <name>', 'KB container name or "auto" for host-to-container docker exec (defaults to "auto" on macOS)')
        .option('--container-root <path>', 'repository root inside the KB container', defaultContainerRoot)
        .option('--local', 'run KB question execution locally on host without docker exec', false)
        .option('--worker', 'container worker mode: read JSON request from stdin, execute asks against Chroma, print JSON to stdout', false)
        .option('--worker-input <path>', 'read JSON worker request from file instead of stdin when --worker is set')
        .option('--grades-out <path>', 'write single inspectable grading-ledger JSON file for human/agent reading')
        .option('--grade-file <path>', 'read human/agent-graded JSON file and count verdicts (refuses ungraded models)')
        .option('--report-in <path>', 'previously captured report JSON to combine with --grade-file without re-running models')
        .option('--json-out <path>', 'write full structured JSON report to this path')
        .option('--markdown-out <path>', 'write formatted Markdown report to this path')
        .exitOverride()
        .configureOutput({writeOut: text => stdout.write(text), writeErr: text => stdout.write(text)});

    try {
        program.parse(argv);
    } catch (error) {
        if (error?.code === 'commander.helpDisplayed') return 0;
        throw error;
    }
    const options = program.opts();

    if (options.worker) {
        return runWorkerMode({stdin, stdout, workerInputPath: options.workerInput ? path.resolve(options.workerInput) : null, root, baseEnv, exec, readFile});
    }

    const gradesPayload = options.gradeFile ? JSON.parse(await readFile(path.resolve(options.gradeFile), 'utf8')) : null;
    let   report;

    if (options.reportIn) {
        report = applyGradesToReport(JSON.parse(await readFile(path.resolve(options.reportIn), 'utf8')), gradesPayload);
    } else if (options.gradeFile && !options.models) {
        report = summarizeStandaloneGradeFile(gradesPayload);
    } else {
        const models            = options.models ? String(options.models).split(',').map(s => s.trim()).filter(Boolean) : [null];
        const cohorts           = String(options.cohorts || defaultCohortSequence.join(',')).split(',').map(s => s.trim()).filter(Boolean);
        const resolvedContainer = options.local ? null : (options.container ?? (platform === 'darwin' ? 'auto' : null));
        report = await measureKbAskModels({
            fixturePath  : path.resolve(options.fixture),
            models,
            provider     : options.provider ?? null,
            baseUrl      : options.baseUrl ?? null,
            maxParallel  : Number.isFinite(options.maxParallel) ? options.maxParallel : null,
            mode         : options.mode,
            cohorts,
            rounds       : Number.isFinite(options.rounds) ? options.rounds : null,
            seed         : Number.isFinite(options.seed) ? options.seed : 43,
            limit        : Number.isFinite(options.limit) ? options.limit : defaultLimit,
            warmup       : Boolean(options.warmup),
            includeStress: Boolean(options.includeStress),
            devAgentCount: Number.isFinite(options.devAgents) ? options.devAgents : 4,
            modelsUrl    : options.modelsUrl ?? null,
            container    : resolvedContainer,
            containerRoot: options.containerRoot,
            local        : Boolean(options.local),
            gradesPayload,
            platform,
            root,
            baseEnv,
            exec,
            readFile,
            fetchImpl
        });
    }

    const markdown  = formatMarkdownReport(report);
    const writeFile = async (targetPath, content) => {
        const outPath = path.resolve(targetPath);
        await fs.mkdir(path.dirname(outPath), {recursive: true});
        await fs.writeFile(outPath, content, 'utf8');
    };

    if (options.jsonOut) await writeFile(options.jsonOut, `${JSON.stringify(report, null, 2)}\n`);
    if (options.markdownOut) await writeFile(options.markdownOut, markdown);
    const gradesOutPath = options.gradesOut || (options.jsonOut && !options.gradeFile && report.gradingLedger ? deriveGradesOutPath(options.jsonOut) : null);
    if (gradesOutPath && report.gradingLedger) await writeFile(gradesOutPath, `${JSON.stringify(report.gradingLedger, null, 2)}\n`);

    stdout.write(markdown);
    if (report.mode === 'grade-only') return report.allModelsGraded ? 0 : 2;
    if (options.gradeFile && !report.allModelsGraded) return 2;
    return report.unmeasured || !report.validDatapoint ? 2 : 0;
}

if (isEntryModule(import.meta.url)) {
    main().then(
        code => { process.exitCode = code; },
        error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
    );
}
