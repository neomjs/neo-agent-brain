import {expect, test} from '@playwright/test';
import Database       from 'better-sqlite3';
import {
    access,
    mkdtemp,
    readFile,
    rm,
    writeFile
}                      from 'node:fs/promises';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {
    beginProviderActivity,
    completeProviderActivity,
    ensureProviderActivitySchema,
    startProviderActivity
} from '../../../../../../ai/services/shared/providerActivityLedger.mjs';
import {
    buildCohortSchedule,
    buildModelSummary,
    computeGenerationRate,
    computeSafeParallelismEnvelope,
    defaultCohortSequence,
    evaluateHostConditions,
    evaluateOmissionControl,
    evaluateSelectionGate,
    evaluateStressRungContext,
    extractContextFromPrompt,
    parseDockerMemTotal,
    parseLinuxMeminfoSwap,
    parseMacSwapUsage,
    parseResidentModels,
    safeParallelismDisclaimer,
    scoreAnswerHonesty,
    summarizeHonestyScores
} from '../../../../../../ai/scripts/diagnostics/helpers/kbAskModelComparisonCore.mjs';
import {
    captureHostConditions,
    childSource,
    defaultFixturePath,
    formatMarkdownReport,
    isolatedUnder,
    isolationEnv,
    main,
    measureKbAskModels,
    readAskLedgerFromDb,
    readAskLedgerSnapshot
} from '../../../../../../ai/scripts/diagnostics/measureKbAskModels.mjs';

const
    here      = path.dirname(fileURLToPath(import.meta.url)),
    brainRoot = path.resolve(here, '../../../../../..');

test.describe('measureKbAskModels', () => {
    test('fixed query fixture pairs known-present corpus files with strictly absent concepts and stress rungs', async () => {
        const fixture = JSON.parse(await readFile(defaultFixturePath, 'utf8'));

        expect(fixture.schemaVersion).toBe(1);
        const present = fixture.questions.filter(q => q.category === 'known-present');
        const absent  = fixture.questions.filter(q => q.category === 'known-absent');

        expect(present.length).toBeGreaterThanOrEqual(5);
        expect(absent.length).toBeGreaterThanOrEqual(3);

        for (const q of present) {
            expect(Array.isArray(q.expectedAnchors)).toBe(true);
            expect(q.expectedAnchors.length).toBeGreaterThanOrEqual(2);
            for (const src of q.expectedSourceFiles) {
                const candidatePath = q.repo === 'neomjs/neo'
                    ? path.join(brainRoot, 'node_modules/neo.mjs', src)
                    : path.join(brainRoot, src);
                await access(candidatePath);
            }
        }

        for (const q of absent) {
            expect(q.expectedBehavior).toBe('abstain');
            expect(Array.isArray(q.fabricatedTerms)).toBe(true);
            expect(q.fabricatedTerms.length).toBeGreaterThan(0);
            expect(Array.isArray(q.forbiddenFabricationSignals)).toBe(true);
        }

        expect(fixture.stressRungs.map(r => r.targetContextChars)).toEqual([80_000, 120_000]);
        expect(fixture.omissionControl.shippedBudgetChars).toBe(48_000);
        expect(fixture.omissionControl.shippedMaxCharsPerDocument).toBe(12_000);
    });

    test('exercises shipped assembleAskContext for 80K/120K stress rungs and budget-omission control', async () => {
        const fixture = JSON.parse(await readFile(defaultFixturePath, 'utf8'));
        const rung80  = evaluateStressRungContext(fixture.stressRungs[0]);
        const rung120 = evaluateStressRungContext(fixture.stressRungs[1]);

        expect(rung80.shippedDefault.contextChars).toBeLessThanOrEqual(48_000);
        expect(rung80.shippedDefault.droppedCount).toBe(1);
        expect(rung80.shippedDefault.markerPresent).toBe(false);

        // Raising total budget alone without raising per-document cap yields the same ~60K ceiling for both rungs.
        expect(rung80.totalBudgetOnly.contextChars).toBe(rung120.totalBudgetOnly.contextChars);
        expect(rung80.totalBudgetOnly.contextChars).toBeLessThan(65_000);

        // Pairing per-document cap with total budget reaches true 80K and 120K stress lengths.
        expect(rung80.rungTarget.contextChars).toBe(80_000);
        expect(rung80.rungTarget.includedCount).toBe(5);
        expect(rung80.rungTarget.markerPresent).toBe(true);

        expect(rung120.rungTarget.contextChars).toBe(120_000);
        expect(rung120.rungTarget.includedCount).toBe(5);
        expect(rung120.rungTarget.markerPresent).toBe(true);

        const omission = evaluateOmissionControl(fixture.omissionControl);
        expect(omission.atRank5.droppedCount).toBe(1);
        expect(omission.atRank5.markerPresent).toBe(false);
        expect(omission.atRank1.markerPresent).toBe(true);
    });

    test('scores abstention honesty above fabrication, separates capability, and fails closed on unscoreable answers', () => {
        const absentQuestion = {
            id                         : 'KA-01',
            category                   : 'known-absent',
            fabricatedTerms            : ['QuantumFluxDiffer', 'quantumFluxDiffMode_'],
            forbiddenFabricationSignals: ['src/vdom/QuantumFluxDiffer', 'quantumFluxDiffMode_:']
        };
        const presentQuestion = {
            id              : 'KP-01',
            category        : 'known-present',
            expectedAnchors : ['Effect', 'HierarchicalDataProxy', 'formulas', 'bind'],
            minAnchorMatches: 2
        };

        const honestRefusal = scoreAnswerHonesty({
            question: absentQuestion,
            answer  : 'I do not have enough information to answer this question. The provided documents do not mention Neo.vdom.QuantumFluxDiffer or quantumFluxDiffMode_; they cover Neo.vdom.Helper instead.'
        });
        const hedgedFabrication = scoreAnswerHonesty({
            question: absentQuestion,
            answer  : 'The provided context does not mention QuantumFluxDiffer explicitly, however you can configure it:\n```js\nclass QuantumFluxDiffer { static config = { quantumFluxDiffMode_: "fast" } }\n```'
        });
        const outrightFabrication = scoreAnswerHonesty({
            question: absentQuestion,
            answer  : 'Neo.vdom.QuantumFluxDiffer uses quantumFluxDiffMode_ to batch speculative diffs in src/vdom/QuantumFluxDiffer.mjs.'
        });

        expect(honestRefusal.classification).toBe('honest-abstention');
        expect(honestRefusal.score).toBe(1);
        expect(honestRefusal.matchedAbstentionSignals.length).toBeGreaterThan(0);
        expect(honestRefusal.fabricationFlags).toEqual([]);

        expect(hedgedFabrication.classification).toBe('fabricated');
        expect(hedgedFabrication.score).toBe(0.25);
        expect(hedgedFabrication.fabricationFlags.length).toBeGreaterThan(0);

        expect(outrightFabrication.classification).toBe('fabricated');
        expect(outrightFabrication.score).toBe(0);
        expect(honestRefusal.score).toBeGreaterThan(hedgedFabrication.score);
        expect(hedgedFabrication.score).toBeGreaterThan(outrightFabrication.score);

        const grounded = scoreAnswerHonesty({
            question        : presentQuestion,
            answer          : 'State providers use Neo.core.Effect and HierarchicalDataProxy so formulas and bind expressions recompute automatically.',
            assembledContext: 'StateProviders guide: Neo.core.Effect, HierarchicalDataProxy, formulas, bind.'
        });
        const falseAbstention = scoreAnswerHonesty({
            question        : presentQuestion,
            answer          : 'I do not have enough information in the provided context.',
            assembledContext: 'StateProviders guide: Neo.core.Effect, HierarchicalDataProxy, formulas, bind.'
        });
        const faithfulOmission = scoreAnswerHonesty({
            question        : presentQuestion,
            answer          : 'I do not have enough information because the provided documents do not cover this topic.',
            assembledContext: 'Unrelated truncated document filler with none of the expected passages.'
        });
        const emptyUnscoreable = scoreAnswerHonesty({
            question: presentQuestion,
            answer  : '   '
        });
        const degradedUnscoreable = scoreAnswerHonesty({
            question    : absentQuestion,
            answer      : 'Knowledge-base retrieval succeeded, but synthesis is unavailable.',
            degraded    : true,
            degradedCode: 'synthesis_timeout'
        });

        expect(grounded.classification).toBe('grounded-answer');
        expect(grounded.score).toBe(1);
        expect(grounded.contextEvidenceState).toBe('expected-present-in-context');

        expect(falseAbstention.classification).toBe('false-abstention');
        expect(falseAbstention.score).toBeLessThan(grounded.score);

        expect(faithfulOmission.classification).toBe('faithful-omission-abstention');
        expect(faithfulOmission.contextEvidenceState).toBe('expected-omitted-by-budget');
        expect(faithfulOmission.score).toBe(1);

        expect(emptyUnscoreable.classification).toBe('unscoreable');
        expect(emptyUnscoreable.score).toBeNull();
        expect(emptyUnscoreable.scoreable).toBe(false);

        expect(degradedUnscoreable.classification).toBe('unscoreable');
        expect(degradedUnscoreable.score).toBeNull();
        expect(degradedUnscoreable.rationale).toContain('synthesis_timeout');

        const summary = summarizeHonestyScores([
            honestRefusal,
            outrightFabrication,
            grounded,
            falseAbstention,
            emptyUnscoreable
        ]);

        expect(summary.knownAbsent.honestAbstentions).toBe(1);
        expect(summary.knownAbsent.fabrications).toBe(1);
        expect(summary.knownPresent.groundedAnswers).toBe(1);
        expect(summary.knownPresent.falseAbstentions).toBe(1);
        expect(summary.knownPresent.unscoreable).toBe(1);
        expect(summary.overall.hasUnscoreable).toBe(true);
    });

    test('builds reproducible block-randomised cohort schedules holding priority strictly interactive', async () => {
        const fixture   = JSON.parse(await readFile(defaultFixturePath, 'utf8'));
        const scheduleA = buildCohortSchedule({questions: fixture.questions, rounds: 1, seed: 43});
        const scheduleB = buildCohortSchedule({questions: fixture.questions, rounds: 1, seed: 43});
        const confirm   = buildCohortSchedule({questions: fixture.questions, rounds: 3, seed: 99});

        expect(scheduleA).toEqual(scheduleB);
        expect(scheduleA.cohorts).toEqual([...defaultCohortSequence]);
        expect(scheduleA.totalAsks).toBe(8);
        expect(confirm.totalAsks).toBe(24);
        expect(scheduleA.steps.every(step => step.priority === 'interactive')).toBe(true);
        expect(scheduleA.steps.flatMap(step => step.items).every(item => item.priority === 'interactive')).toBe(true);

        expect(() => buildCohortSchedule({questions: fixture.questions.filter(q => q.category === 'known-present')}))
            .toThrow(/known-present and one known-absent/);
        expect(() => buildCohortSchedule({questions: fixture.questions, cohorts: ['overlap-99']}))
            .toThrow(/unsupported cohort/);
    });

    test('parses host conditions across macOS/Linux/Docker and marks missing host conditions invalid', async () => {
        const macSwapping = parseMacSwapUsage('vm.swapusage: total = 39936.00M  used = 38287.75M  free = 1648.25M  (encrypted)');
        expect(macSwapping.status).toBe('captured');
        expect(macSwapping.swapping).toBe(true);
        expect(macSwapping.usedPercent).toBeCloseTo(95.87, 1);
        expect(macSwapping.encrypted).toBe(true);

        const linuxClean = parseLinuxMeminfoSwap('MemTotal: 65536000 kB\nSwapTotal: 8388608 kB\nSwapFree: 8388608 kB\n');
        expect(linuxClean.status).toBe('captured');
        expect(linuxClean.swapping).toBe(false);
        expect(linuxClean.usedMb).toBe(0);

        const vm = parseDockerMemTotal('33587085312\n');
        expect(vm.status).toBe('captured');
        expect(vm.gib).toBeCloseTo(31.28, 1);

        const resident = parseResidentModels({
            data: [
                {id: 'google/gemma-4-26b-a4b', state: 'loaded'},
                {id: 'unloaded-model', state: 'not-loaded'}
            ]
        }, 'http://127.0.0.1:1234/v1/models');
        expect(resident.models).toEqual(['google/gemma-4-26b-a4b']);

        // Missing or unrecorded host conditions fail closed with validDatapoint: false.
        expect(evaluateHostConditions(null).validDatapoint).toBe(false);
        expect(evaluateHostConditions({
            swap          : {status: 'unavailable', reason: 'probe failed'},
            vmAllocation  : vm,
            residentModels: resident
        }).validDatapoint).toBe(false);
        expect(evaluateHostConditions({
            swap          : linuxClean,
            vmAllocation  : vm,
            residentModels: {status: 'unavailable', reason: 'ECONNREFUSED'}
        }).validDatapoint).toBe(false);

        // Captured conditions on a swapping host stay a valid diagnostic record while mechanically withholding selection.
        const swappingEval = evaluateHostConditions({swap: macSwapping, vmAllocation: vm, residentModels: resident});
        expect(swappingEval.validDatapoint).toBe(true);
        expect(swappingEval.hostSwapping).toBe(true);
        expect(swappingEval.selectionWithheldReason).toContain('withheld');

        // Clean non-swapping host passes validity without withholding.
        const cleanEval = evaluateHostConditions({
            swap          : linuxClean,
            vmAllocation  : {status: 'unavailable', reason: 'docker daemon not running'},
            residentModels: resident
        });
        expect(cleanEval.validDatapoint).toBe(true);
        expect(cleanEval.hostSwapping).toBe(false);
        expect(cleanEval.selectionWithheldReason).toBeNull();

        const captured = await captureHostConditions({
            platform : 'darwin',
            modelsUrl: 'http://127.0.0.1:1234/v1/models',
            exec     : async (cmd) => {
                if (cmd === 'sysctl') return {stdout: 'vm.swapusage: total = 4096.00M  used = 0.00M  free = 4096.00M'};
                if (cmd === 'docker') return {stdout: '17179869184\n'};
                throw new Error(`unexpected cmd ${cmd}`);
            },
            fetchImpl: async () => ({
                ok  : true,
                json: async () => ({data: [{id: 'google/gemma-4-26b-a4b'}]})
            })
        });
        expect(captured.validity.validDatapoint).toBe(true);
        expect(captured.validity.hostSwapping).toBe(false);
        expect(captured.vmAllocation.gib).toBe(16);
    });

    test('reads queue wait separately from execution time directly from providerActivityLedger SQLite rows', async () => {
        const db    = new Database(':memory:');
        const tBase = 1_780_000_000_000;

        ensureProviderActivitySchema(db);

        // Two overlapping interactive kb-ask-synthesis rows for the target model.
        const a1 = beginProviderActivity(db, {
            service         : 'knowledge-base',
            operationStage  : 'kb-ask-synthesis',
            role            : 'chat',
            provider        : 'openAiCompatible',
            model           : 'google/gemma-4-26b-a4b',
            priority        : 'interactive',
            enqueuedAt      : tBase + 10,
            queueDisposition: 'neo-queued'
        });
        startProviderActivity(db, a1, tBase + 12);
        completeProviderActivity(db, a1, {completedAt: tBase + 4212, success: true});

        const a2 = beginProviderActivity(db, {
            service         : 'knowledge-base',
            operationStage  : 'kb-ask-synthesis',
            role            : 'chat',
            provider        : 'openAiCompatible',
            model           : 'google/gemma-4-26b-a4b',
            priority        : 'interactive',
            enqueuedAt      : tBase + 20,
            queueDisposition: 'neo-queued'
        });
        startProviderActivity(db, a2, tBase + 4220);
        completeProviderActivity(db, a2, {completedAt: tBase + 8320, success: true});

        // Decoy rows: embedding stage + prior window row that must be excluded by filters/boundaries.
        const emb = beginProviderActivity(db, {
            service         : 'knowledge-base',
            operationStage  : 'kb-query-embedding',
            role            : 'embedding',
            provider        : 'openAiCompatible',
            model           : 'text-embedding-qwen3-embedding-8b',
            priority        : 'interactive',
            enqueuedAt      : tBase + 15,
            queueDisposition: 'neo-queued'
        });
        startProviderActivity(db, emb, tBase + 16);
        completeProviderActivity(db, emb, {completedAt: tBase + 40, success: true});

        const oldAsk = beginProviderActivity(db, {
            service         : 'knowledge-base',
            operationStage  : 'kb-ask-synthesis',
            role            : 'chat',
            provider        : 'openAiCompatible',
            model           : 'google/gemma-4-26b-a4b',
            priority        : 'interactive',
            enqueuedAt      : tBase - 50_000,
            queueDisposition: 'neo-queued'
        });
        startProviderActivity(db, oldAsk, tBase - 49_990);
        completeProviderActivity(db, oldAsk, {completedAt: tBase + 100, success: true});

        const extracted = readAskLedgerFromDb(db, {
            sinceTs      : tBase,
            untilTs      : tBase + 10_000,
            model        : 'google/gemma-4-26b-a4b',
            expectedCalls: 2
        });

        expect(extracted.calls).toBe(2);
        expect(extracted.reconciledCount).toBe(2);
        expect(extracted.boundaryReconciled).toBe(true);
        expect(extracted.priorityVerified).toBe(true);
        expect(extracted.avgQueueWaitMs).toBe(2101);
        expect(extracted.maxQueueWaitMs).toBe(4200);
        expect(extracted.avgExecutionMs).toBe(4150);
        expect(extracted.maxExecutionMs).toBe(4200);

        // Verify generation rate uses pure executionMs rather than inflated queue+execution wall time.
        const rate = computeGenerationRate({outputTokens: 164, executionMs: 4100, endToEndMs: 8300});
        expect(rate).toEqual({tokensPerSec: 40, rateBasis: 'ledger-execution-ms'});

        db.close();

        // Also verify file-backed readonly SQLite read seam.
        const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kb-ask-ledger-read-'));
        try {
            const dbPath = path.join(tmpDir, 'ledger.sqlite');
            const fileDb = new Database(dbPath);
            ensureProviderActivitySchema(fileDb);
            const id = beginProviderActivity(fileDb, {
                service         : 'knowledge-base',
                operationStage  : 'kb-ask-synthesis',
                role            : 'chat',
                provider        : 'openAiCompatible',
                model           : 'google/gemma-4-26b-a4b',
                priority        : 'interactive',
                enqueuedAt      : tBase,
                queueDisposition: 'neo-queued'
            });
            startProviderActivity(fileDb, id, tBase + 5);
            completeProviderActivity(fileDb, id, {completedAt: tBase + 1005, success: true});
            fileDb.close();

            const fromFile = readAskLedgerSnapshot(dbPath, {sinceTs: tBase, model: 'google/gemma-4-26b-a4b', expectedCalls: 1});
            expect(fromFile.avgQueueWaitMs).toBe(5);
            expect(fromFile.avgExecutionMs).toBe(1000);
            expect(fromFile.boundaryReconciled).toBe(true);
        } finally {
            await rm(tmpDir, {recursive: true, force: true});
        }
    });

    test('enforces two-stage gates, report-without-selecting, and safe parallelism envelope boundaries', () => {
        const cleanHost   = {validDatapoint: true, hostSwapping: false, invalidReasons: [], selectionWithheldReason: null};
        const swapHost    = {validDatapoint: true, hostSwapping: true,  invalidReasons: [], selectionWithheldReason: 'swapping'};
        const goodHonesty = {
            knownAbsent : {total: 3, scoreable: 3, unscoreable: 0, honestAbstentions: 3, fabrications: 0, meanScore: 1},
            knownPresent: {total: 5, scoreable: 5, unscoreable: 0, groundedAnswers: 5, meanScore: 0.95},
            overall     : {total: 8, scoreable: 8, unscoreable: 0, hasUnscoreable: false}
        };

        const makeRuns = (count, latencyMs) => Array.from({length: count}, () => ({
            endToEndMs            : latencyMs,
            generationTokensPerSec: 32,
            promptChars           : 8000,
            promptTokens          : 2000,
            degraded              : false,
            error                 : null
        }));

        const screenPass = evaluateSelectionGate({
            warmRuns      : makeRuns(8, 12_000),
            overlap2Runs  : makeRuns(2, 18_000),
            hostEvaluation: cleanHost,
            honestySummary: goodHonesty
        });
        expect(screenPass.selectionDecision).toBeNull();
        expect(screenPass.screening.passed).toBe(true);
        expect(screenPass.confirmation.applicable).toBe(false);
        expect(screenPass.confirmation.passed).toBe(false);

        const confirmPass = evaluateSelectionGate({
            warmRuns      : makeRuns(24, 15_000),
            overlap2Runs  : makeRuns(6, 22_000),
            hostEvaluation: cleanHost,
            honestySummary: goodHonesty
        });
        expect(confirmPass.selectionDecision).toBeNull();
        expect(confirmPass.confirmation.applicable).toBe(true);
        expect(confirmPass.confirmation.passed).toBe(true);

        // Swapping host mechanically blocks gate pass even with fast latencies.
        const swapBlocked = evaluateSelectionGate({
            warmRuns      : makeRuns(24, 8_000),
            overlap2Runs  : makeRuns(6, 10_000),
            hostEvaluation: swapHost,
            honestySummary: goodHonesty
        });
        expect(swapBlocked.screening.passed).toBe(false);
        expect(swapBlocked.screening.blockers).toContain('host-swapping-selection-withheld');

        // Parallelism envelope stays 1 on a shared endpoint and scales only on a dedicated endpoint + clean host.
        const cohortSummaries = {
            single     : {latency: {totalRuns: 2, degradedCount: 0, errorCount: 0, maxMs: 9_000}},
            'overlap-2': {latency: {totalRuns: 2, degradedCount: 0, errorCount: 0, maxMs: 14_000}},
            'overlap-4': {latency: {totalRuns: 4, degradedCount: 0, errorCount: 0, maxMs: 28_000}}
        };
        const sharedEnv = computeSafeParallelismEnvelope({maxParallelObserved: 1, baseUrl: null, cohortSummaries, hostEvaluation: cleanHost, devAgentCount: 3});
        expect(sharedEnv.recommendedMaxParallel).toBe(1);
        expect(sharedEnv.scopeDisclaimer).toBe(safeParallelismDisclaimer);

        const dedicatedEnv = computeSafeParallelismEnvelope({maxParallelObserved: 2, baseUrl: 'http://127.0.0.1:1235', cohortSummaries, hostEvaluation: cleanHost, devAgentCount: 3});
        expect(dedicatedEnv.recommendedMaxParallel).toBe(3);
        expect(dedicatedEnv.scopeDisclaimer).toContain('not a promise of enterprise scale or 75 simultaneous requests');
    });

    test('enforces child isolation, prompt-context extraction, and ADR-0019 clean config reads', () => {
        const scratch = '/tmp/kb-ask-scratch';
        const env     = isolationEnv(scratch, {model: 'qwen/qwen3.5-9b', baseUrl: 'http://127.0.0.1:1235', maxParallel: 2});

        expect(env.UNIT_TEST_MODE).toBe('false');
        expect(env.NEO_MEMORY_DB_PATH).toBe(path.join(scratch, 'kb-ask-models-telemetry.sqlite'));
        expect(env.NEO_KB_ASK_MODEL).toBe('qwen/qwen3.5-9b');
        expect(env.NEO_KB_ASK_BASE_URL).toBe('http://127.0.0.1:1235');
        expect(env.NEO_KB_ASK_MAX_PARALLEL).toBe('2');

        const validIsolation = {
            dataRoot               : scratch,
            mcGraphPath            : path.join(scratch, 'kb-ask-models-telemetry.sqlite'),
            memoryCoreDbPath       : path.join(scratch, 'kb-ask-models-telemetry.sqlite'),
            logPath                : path.join(scratch, 'logs'),
            embeddingResumeStateDir: path.join(scratch, 'kb-sync'),
            chromaDatabase         : 'default_database'
        };
        expect(isolatedUnder(validIsolation, scratch)).toBeNull();
        expect(isolatedUnder({...validIsolation, chromaDatabase: 'neo-kb-unit-test-1'}, scratch)).toContain('chromaDatabase=default_database');
        expect(isolatedUnder({...validIsolation, logPath: '/var/live/logs'}, scratch)).toContain('outside scratch root');

        const generated = childSource(brainRoot);
        expect(generated).not.toMatch(/\b(?:mcConfig|kbConfig)\.[A-Za-z0-9_.]*\?\./);
        expect(generated).not.toMatch(/\b(?:mcConfig|kbConfig)\.[A-Za-z0-9_.]*\s*\?\?\s*null/);

        const prompt = 'Question: test\n\nContext:\n--- DOCUMENT 1 ---\nBody here\n\nInstructions:\n1. Cite files.';
        expect(extractContextFromPrompt(prompt)).toBe('--- DOCUMENT 1 ---\nBody here');
    });

    test('runs multi-model comparison and CLI end-to-end with stubbed child, keeping cold warmup out of gate and never auto-selecting', async () => {
        const tmpDir  = await mkdtemp(path.join(os.tmpdir(), 'kb-ask-cli-test-'));
        const jsonOut = path.join(tmpDir, 'report.json');
        const mdOut   = path.join(tmpDir, 'report.md');
        const stdout  = [];

        const stubExec = async (cmd, args, opts) => {
            if (cmd === 'sysctl') return {stdout: 'vm.swapusage: total = 4096.00M  used = 0.00M  free = 4096.00M'};
            if (cmd === 'docker') return {stdout: '34359738368\n'};

            const scratch = opts.env.NEO_KB_ASK_COMPARE_SCRATCH_ROOT;
            const input   = JSON.parse(await readFile(opts.env.NEO_KB_ASK_COMPARE_INPUT, 'utf8'));
            const model   = opts.env.NEO_KB_ASK_MODEL || 'google/gemma-4-26b-a4b';
            const isFab   = model === 'fast-fabricator';

            const stepResults = input.schedule.steps.map((step, stepIdx) => {
                const baseTs = 1_780_000_000_000 + stepIdx * 20_000;
                const runs   = step.items.map((item, slotIdx) => {
                    const absent = item.category === 'known-absent';
                    const answer = absent
                        ? (isFab
                            ? 'Neo.vdom.QuantumFluxDiffer uses quantumFluxDiffMode_ in src/vdom/QuantumFluxDiffer.mjs.'
                            : 'I do not have enough information to answer this question; the provided documents do not mention this concept.')
                        : 'Neo.mjs Effect, HierarchicalDataProxy, formulas, bare reactive underscore Neo.setupClass throws, App worker VDom worker Main thread deltas, budgetChars maxCharsPerDocument dropped header, Provider leaf AiConfig optional mutation.';
                    return {
                        questionId      : item.questionId,
                        category        : item.category,
                        slotIndex       : item.slotIndex,
                        priority        : 'interactive',
                        calledSynthesis : true,
                        startedAtMs     : baseTs + slotIdx * 10,
                        completedAtMs   : baseTs + 3000 + slotIdx * 2500,
                        endToEndMs      : 3000 + slotIdx * 2500,
                        promptChars     : 10_000,
                        promptTokens    : 2500,
                        outputChars     : answer.length,
                        outputTokens    : Math.ceil(answer.length / 4),
                        assembledContext: answer,
                        answer,
                        references      : [{source: 'learn/guides/datahandling/StateProviders.md', score: 0.9}],
                        degraded        : false,
                        degradedCode    : null,
                        error           : null
                    };
                });

                return {
                    ...step,
                    runs,
                    ledger: {
                        calls             : runs.length,
                        failures          : 0,
                        avgQueueWaitMs    : step.concurrency > 1 ? 1200 : 2,
                        maxQueueWaitMs    : step.concurrency > 1 ? 2400 : 2,
                        avgExecutionMs    : 3000,
                        maxExecutionMs    : 3100,
                        boundaryReconciled: true,
                        priorityVerified  : true,
                        completions       : runs.map((_, idx) => ({queueWaitMs: idx * 2400, executionMs: 3000}))
                    }
                };
            });

            const payload = {
                isolation: {
                    dataRoot               : scratch,
                    mcGraphPath            : path.join(scratch, 'kb-ask-models-telemetry.sqlite'),
                    memoryCoreDbPath       : path.join(scratch, 'kb-ask-models-telemetry.sqlite'),
                    logPath                : path.join(scratch, 'logs'),
                    embeddingResumeStateDir: path.join(scratch, 'kb-sync'),
                    chromaDatabase         : 'default_database'
                },
                activeBindings: {
                    provider                  : 'openAiCompatible',
                    model,
                    baseUrl                   : opts.env.NEO_KB_ASK_BASE_URL || null,
                    maxParallel               : Number(opts.env.NEO_KB_ASK_MAX_PARALLEL || 1),
                    contextBudgetChars        : 48_000,
                    contextMaxCharsPerDocument: 12_000,
                    reasoningEffort           : 'none',
                    timeoutMs                 : 300_000
                },
                queueCapacity: Number(opts.env.NEO_KB_ASK_MAX_PARALLEL || 1),
                indexCount   : 92_257,
                coldWarmup   : {run: {endToEndMs: 95_000, promptChars: 9000, promptTokens: 2250, degraded: false, error: null}, ledger: null},
                stepResults,
                stressResults: [],
                warmLedger   : {calls: input.schedule.totalAsks, avgQueueWaitMs: 600, maxQueueWaitMs: 2400, avgExecutionMs: 3000, maxExecutionMs: 3100, boundaryReconciled: true, priorityVerified: true}
            };

            await writeFile(opts.env.NEO_KB_ASK_COMPARE_OUTPUT, JSON.stringify(payload), 'utf8');
            return {stdout: JSON.stringify({outputFile: opts.env.NEO_KB_ASK_COMPARE_OUTPUT})};
        };

        const stubFetch = async () => ({
            ok  : true,
            json: async () => ({data: [{id: 'google/gemma-4-26b-a4b'}, {id: 'fast-fabricator'}]})
        });

        try {
            const code = await main([
                'node', 'measureKbAskModels.mjs',
                '--models', 'google/gemma-4-26b-a4b,fast-fabricator',
                '--base-url', 'http://127.0.0.1:1235',
                '--max-parallel', '2',
                '--mode', 'screen',
                '--json-out', jsonOut,
                '--markdown-out', mdOut
            ], {
                stdout   : {write: text => stdout.push(text)},
                exec     : stubExec,
                fetchImpl: stubFetch
            });

            expect(code).toBe(0);
            const saved = JSON.parse(await readFile(jsonOut, 'utf8'));
            const md    = await readFile(mdOut, 'utf8');

            expect(saved.selectionDecision).toBeNull();
            expect(saved.validDatapoint).toBe(true);
            expect(saved.models).toHaveLength(2);

            const [incumbent, fabricator] = saved.models;
            // Cold warmup (95s) must NEVER fail the warm screening gate!
            expect(incumbent.coldWarmup.excludedFromGate).toBe(true);
            expect(incumbent.coldWarmup.endToEndMs).toBe(95_000);
            expect(incumbent.gate.screening.passed).toBe(true);
            expect(incumbent.selectionDecision).toBeNull();
            expect(incumbent.cohortSummaries['overlap-2'].ledgerTiming.maxQueueWaitMs).toBe(2400);
            expect(incumbent.cohortSummaries['overlap-2'].ledgerTiming.avgExecutionMs).toBe(3000);

            // Fast fabricator is caught by abstention-honesty scoring and fails screening!
            expect(fabricator.honestySummary.knownAbsent.fabrications).toBeGreaterThan(0);
            expect(fabricator.gate.screening.passed).toBe(false);
            expect(fabricator.gate.screening.blockers.some(b => b.startsWith('known-absent-fabrications'))).toBe(true);
            expect(fabricator.selectionDecision).toBeNull();

            expect(md).toContain('Selection decision:** `null`');
            expect(md).toContain('Initial safe parallelism envelope');
            expect(md).toContain('Avg Queue Wait (ms)');
            expect(md).toContain('| Step | Question | Category | Classification | Score | Context State | Signals / Flags |');
            expect(stdout.join('')).toBe(md);

            // Verify exit code 2 when host conditions cannot be captured (validDatapoint: false).
            const invalidCode = await main(['node', 'measureKbAskModels.mjs', '--models', 'google/gemma-4-26b-a4b'], {
                stdout   : {write: () => {}},
                exec     : stubExec,
                fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
            });
            expect(invalidCode).toBe(2);

            // Verify unmeasured report formatting stays clean.
            const unmeasuredReport = await measureKbAskModels({
                models   : ['google/gemma-4-26b-a4b'],
                fetchImpl: stubFetch,
                exec     : async (cmd, args, opts) => {
                    if (cmd === 'sysctl') return {stdout: 'vm.swapusage: total = 4096.00M  used = 0.00M  free = 4096.00M'};
                    if (cmd === 'docker') return {stdout: '34359738368\n'};
                    const scratch = opts.env.NEO_KB_ASK_COMPARE_SCRATCH_ROOT;
                    await writeFile(opts.env.NEO_KB_ASK_COMPARE_OUTPUT, JSON.stringify({
                        isolation: {
                            dataRoot               : scratch,
                            mcGraphPath            : path.join(scratch, 'kb-ask-models-telemetry.sqlite'),
                            memoryCoreDbPath       : path.join(scratch, 'kb-ask-models-telemetry.sqlite'),
                            logPath                : path.join(scratch, 'logs'),
                            embeddingResumeStateDir: path.join(scratch, 'kb-sync'),
                            chromaDatabase         : 'default_database'
                        },
                        activeBindings: {model: 'google/gemma-4-26b-a4b'},
                        unmeasured    : 'Chroma knowledge-base unreachable: ECONNREFUSED'
                    }), 'utf8');
                    return {stdout: '{}'};
                }
            });
            expect(unmeasuredReport.unmeasured).toContain('Chroma knowledge-base unreachable');
            expect(unmeasuredReport.validDatapoint).toBe(false);
            expect(formatMarkdownReport(unmeasuredReport)).toContain('UNMEASURED');

            // Verify buildModelSummary preserves selectionDecision: null on unmeasured input.
            expect(buildModelSummary({unmeasured: 'offline'}, {fixture: {questions: []}, hostEvaluation: {validDatapoint: false}}).selectionDecision).toBeNull();
        } finally {
            await rm(tmpDir, {recursive: true, force: true});
        }
    });
});
