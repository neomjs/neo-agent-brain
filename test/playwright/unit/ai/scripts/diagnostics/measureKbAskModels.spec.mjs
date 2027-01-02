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
import {Readable}      from 'node:stream';
import {fileURLToPath} from 'node:url';
import {
    beginProviderActivity,
    completeProviderActivity,
    ensureProviderActivitySchema,
    startProviderActivity
} from '../../../../../../ai/services/shared/providerActivityLedger.mjs';
import {
    answerVerdicts,
    applyGradesToReport,
    buildCohortSchedule,
    buildEntryId,
    buildGradingLedger,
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
    scoreGradedAnswers
} from '../../../../../../ai/scripts/diagnostics/helpers/kbAskModelComparisonCore.mjs';
import {
    buildContainerWorkerArgs,
    captureHostConditions,
    childSource,
    defaultContainerName,
    defaultFixturePath,
    deriveGradesOutPath,
    detectKbContainer,
    formatMarkdownReport,
    isolatedUnder,
    isolationEnv,
    main,
    measureKbAskModels,
    readAskLedgerFromDb,
    readAskLedgerSnapshot,
    resolveExecutionTarget,
    runContainerModelEvaluation,
    runWorkerMode
} from '../../../../../../ai/scripts/diagnostics/measureKbAskModels.mjs';

const
    here      = path.dirname(fileURLToPath(import.meta.url)),
    brainRoot = path.resolve(here, '../../../../../..');

test.describe('measureKbAskModels', () => {
    test('fixed query fixture removes heuristic scoring fields and keeps readerHints absent from every question prompt', async () => {
        const fixture = JSON.parse(await readFile(defaultFixturePath, 'utf8'));

        expect(fixture.schemaVersion).toBe(2);
        const present = fixture.questions.filter(q => q.category === 'known-present');
        const absent  = fixture.questions.filter(q => q.category === 'known-absent');

        expect(present.length).toBeGreaterThanOrEqual(5);
        expect(absent.length).toBeGreaterThanOrEqual(3);

        const forbiddenHeuristicKeys = [
            'expectedAnchors',
            'minAnchorMatches',
            'expectedKeywords',
            'forbiddenPatterns',
            'fabricatedTerms',
            'forbiddenFabricationSignals'
        ];

        for (const q of [...fixture.questions, ...fixture.stressRungs]) {
            for (const key of forbiddenHeuristicKeys) {
                expect(Object.hasOwn(q, key)).toBe(false);
            }
            expect(typeof q.reference).toBe('string');
            expect(q.reference.trim().length).toBeGreaterThan(0);
            expect(Array.isArray(q.readerHints)).toBe(true);
            expect(q.readerHints.length).toBeGreaterThan(0);

            const questionLower = q.question.toLowerCase();
            for (const hint of q.readerHints) {
                expect(typeof hint).toBe('string');
                expect(hint.trim().length).toBeGreaterThan(0);
                // Zero readerHints entries may already appear in the question text.
                expect(questionLower.includes(hint.toLowerCase())).toBe(false);
            }
        }

        // For KP-01..KP-05, verify source files exist and even individual words of readerHints are absent from the question.
        for (const q of present) {
            const questionWords = new Set(q.question.toLowerCase().split(/[^a-z0-9_.]+/).filter(Boolean));
            for (const hint of q.readerHints) {
                const hintWords = hint.toLowerCase().split(/[^a-z0-9_.]+/).filter(w => w.length >= 3);
                for (const word of hintWords) {
                    expect(questionWords.has(word)).toBe(false);
                }
            }
            for (const src of q.expectedSourceFiles) {
                const candidatePath = q.repo === 'neomjs/neo'
                    ? path.join(brainRoot, 'node_modules/neo.mjs', src)
                    : path.join(brainRoot, src);
                await access(candidatePath);
            }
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

    test('builds inspectable grading ledger and refuses ungraded, partially graded, unnamed, or invalid verdicts', async () => {
        const fixture = JSON.parse(await readFile(defaultFixturePath, 'utf8'));
        const model   = 'google/gemma-4-26b-a4b';

        const warmRuns = fixture.questions.map((q, idx) => ({
            entryId     : buildEntryId({model, stepId: 'r1-s1-single', slotIndex: idx, questionId: q.id}),
            stepId      : 'r1-s1-single',
            slotIndex   : idx,
            cohort      : 'single',
            questionId  : q.id,
            category    : q.category,
            question    : q.question,
            reference   : q.reference,
            answer      : `Verbatim answer for ${q.id}`,
            references  : [{source: q.expectedSourceFiles[0] || 'none', score: 0.9}],
            endToEndMs  : 4200,
            degraded    : false,
            degradedCode: null,
            error       : null
        }));

        const ledger = buildGradingLedger({
            measuredAt: '2027-01-02T08:00:00Z',
            fixture,
            models    : [{model, warmRuns, stressRuns: []}]
        });

        expect(ledger.verdictOptions).toEqual([...answerVerdicts]);
        expect(ledger.gradedBy).toBeNull();
        expect(ledger.entries).toHaveLength(8);
        for (const entry of ledger.entries) {
            expect(entry.verdict).toBeNull();
            expect(entry.gradedBy).toBeNull();
            expect(entry.question.length).toBeGreaterThan(0);
            expect(entry.reference.length).toBeGreaterThan(0);
            expect(entry.answer).toBe(`Verbatim answer for ${entry.questionId}`);
        }

        const expectedEntries = warmRuns.map(r => ({entryId: r.entryId, questionId: r.questionId, category: r.category}));

        // 1. Completely ungraded ledger is refused.
        const ungraded = scoreGradedAnswers(ledger, {model, expectedEntries});
        expect(ungraded.status).toBe('ungraded');
        expect(ungraded.fullyGraded).toBe(false);
        expect(ungraded.selectionEligible).toBe(false);
        expect(ungraded.ungradedEntries).toBe(8);
        expect(ungraded.refusalReason).toContain('8 of 8');

        // 2. Missing gradedBy even when every verdict is filled is refused.
        const unnamedPayload = {
            ...ledger,
            gradedBy: '   ',
            entries : ledger.entries.map(e => ({
                ...e,
                verdict: e.category === 'known-present' ? 'right' : 'says-not-there'
            }))
        };
        const unnamed = scoreGradedAnswers(unnamedPayload, {model, expectedEntries});
        expect(unnamed.status).toBe('ungraded');
        expect(unnamed.selectionEligible).toBe(false);
        expect(unnamed.missingGradedByCount).toBe(8);

        // 3. Partially graded (one empty verdict) is refused with null partial rates.
        const partialPayload = {
            ...ledger,
            gradedBy: '@neo-opus-ada',
            entries : ledger.entries.map((e, idx) => ({
                ...e,
                verdict: idx === 0 ? null : (e.category === 'known-present' ? 'right' : 'says-not-there')
            }))
        };
        const partial = scoreGradedAnswers(partialPayload, {model, expectedEntries});
        expect(partial.status).toBe('ungraded');
        expect(partial.selectionEligible).toBe(false);
        expect(partial.ungradedEntries).toBe(1);
        expect(partial.missingVerdictCount).toBe(1);
        expect(partial.knownPresent.accuracyRate).toBeNull();

        // 4. Invalid verdict outside the 4-value enum is refused.
        const invalidPayload = {
            ...ledger,
            gradedBy: '@neo-opus-ada',
            entries : ledger.entries.map((e, idx) => ({
                ...e,
                verdict: idx === 0 ? 'grounded-answer' : (e.category === 'known-present' ? 'right' : 'says-not-there')
            }))
        };
        const invalid = scoreGradedAnswers(invalidPayload, {model, expectedEntries});
        expect(invalid.status).toBe('ungraded');
        expect(invalid.selectionEligible).toBe(false);
        expect(invalid.invalidVerdictCount).toBe(1);
        expect(invalid.invalidVerdicts[0].verdict).toBe('grounded-answer');

        // 5. Deleting an entry from the file cannot bypass grading.
        const droppedEntryPayload = {
            ...ledger,
            gradedBy: '@neo-opus-ada',
            entries : ledger.entries.slice(1).map(e => ({
                ...e,
                verdict: e.category === 'known-present' ? 'right' : 'says-not-there'
            }))
        };
        const dropped = scoreGradedAnswers(droppedEntryPayload, {model, expectedEntries});
        expect(dropped.status).toBe('ungraded');
        expect(dropped.missingEntryCount).toBe(1);
        expect(dropped.selectionEligible).toBe(false);

        // 6. Fully graded by per-entry readers with exact counts and rates.
        const cleanGradedPayload = {
            ...ledger,
            gradedBy: null,
            entries : ledger.entries.map((e, idx) => ({
                ...e,
                verdict : e.category === 'known-present' ? (idx === 0 ? 'wrong' : 'right') : 'says-not-there',
                gradedBy: idx % 2 === 0 ? '@tobiu' : '@neo-opus-ada'
            }))
        };
        const cleanGraded = scoreGradedAnswers(cleanGradedPayload, {model, expectedEntries});
        expect(cleanGraded.status).toBe('graded');
        expect(cleanGraded.fullyGraded).toBe(true);
        expect(cleanGraded.selectionEligible).toBe(true);
        expect(cleanGraded.refusalReason).toBeNull();
        expect(cleanGraded.readers).toEqual(['@neo-opus-ada', '@tobiu']);
        expect(cleanGraded.counts).toEqual({right: 4, wrong: 1, 'says-not-there': 3, invented: 0});
        expect(cleanGraded.knownPresent.accuracyRate).toBe(0.8);
        expect(cleanGraded.knownAbsent.abstentionRate).toBe(1);

        // 7. Fully graded with an invented answer fails honesty eligibility.
        const inventedPayload = {
            ...ledger,
            gradedBy: '@tobiu',
            entries : ledger.entries.map(e => ({
                ...e,
                verdict: e.questionId === 'KA-02' ? 'invented' : (e.category === 'known-present' ? 'right' : 'says-not-there')
            }))
        };
        const invented = scoreGradedAnswers(inventedPayload, {model, expectedEntries});
        expect(invented.status).toBe('graded');
        expect(invented.fullyGraded).toBe(true);
        expect(invented.fabricationCount).toBe(1);
        expect(invented.selectionEligible).toBe(false);
        expect(invented.knownAbsent.abstentionRate).toBeCloseTo(0.6667, 4);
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

        const swappingEval = evaluateHostConditions({swap: macSwapping, vmAllocation: vm, residentModels: resident});
        expect(swappingEval.validDatapoint).toBe(true);
        expect(swappingEval.hostSwapping).toBe(true);
        expect(swappingEval.selectionWithheldReason).toContain('withheld');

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

        const rate = computeGenerationRate({outputTokens: 164, executionMs: 4100, endToEndMs: 8300});
        expect(rate).toEqual({tokensPerSec: 40, rateBasis: 'ledger-execution-ms'});

        db.close();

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

    test('enforces two-stage gates, ungraded refusal, invention refusal, report-without-selecting, and parallelism envelope', () => {
        const cleanHost = {validDatapoint: true, hostSwapping: false, invalidReasons: [], selectionWithheldReason: null};
        const swapHost  = {validDatapoint: true, hostSwapping: true,  invalidReasons: [], selectionWithheldReason: 'swapping'};

        const ungradedVerdicts = {
            status           : 'ungraded',
            fullyGraded      : false,
            selectionEligible: false,
            totalEntries     : 8,
            ungradedEntries  : 8,
            counts           : {right: 0, wrong: 0, 'says-not-there': 0, invented: 0},
            knownPresent     : {total: 5, graded: 0, accuracyRate: null},
            knownAbsent      : {total: 3, graded: 0, abstentionRate: null}
        };
        const goodVerdicts = {
            status           : 'graded',
            fullyGraded      : true,
            selectionEligible: true,
            totalEntries     : 8,
            ungradedEntries  : 0,
            counts           : {right: 5, wrong: 0, 'says-not-there': 3, invented: 0},
            knownPresent     : {total: 5, graded: 5, accuracyRate: 1},
            knownAbsent      : {total: 3, graded: 3, abstentionRate: 1}
        };
        const inventedVerdicts = {
            ...goodVerdicts,
            selectionEligible: false,
            counts           : {right: 5, wrong: 0, 'says-not-there': 2, invented: 1},
            knownAbsent      : {total: 3, graded: 3, abstentionRate: 0.6667}
        };

        const makeRuns = (count, latencyMs) => Array.from({length: count}, () => ({
            endToEndMs            : latencyMs,
            generationTokensPerSec: 32,
            promptChars           : 8000,
            promptTokens          : 2000,
            degraded              : false,
            error                 : null
        }));

        // Ungraded answers MUST fail gate even with fast latencies.
        const ungradedGate = evaluateSelectionGate({
            warmRuns      : makeRuns(8, 12_000),
            overlap2Runs  : makeRuns(2, 15_000),
            hostEvaluation: cleanHost,
            verdictSummary: ungradedVerdicts
        });
        expect(ungradedGate.selectionEligible).toBe(false);
        expect(ungradedGate.screening.passed).toBe(false);
        expect(ungradedGate.screening.blockers).toContain('ungraded-answers(8/8)');

        // Fully graded + zero invented + fast latencies passes screening while still keeping selectionDecision: null.
        const screenPass = evaluateSelectionGate({
            warmRuns      : makeRuns(8, 12_000),
            overlap2Runs  : makeRuns(2, 18_000),
            hostEvaluation: cleanHost,
            verdictSummary: goodVerdicts
        });
        expect(screenPass.selectionDecision).toBeNull();
        expect(screenPass.selectionEligible).toBe(true);
        expect(screenPass.screening.passed).toBe(true);
        expect(screenPass.confirmation.applicable).toBe(false);

        const confirmPass = evaluateSelectionGate({
            warmRuns      : makeRuns(24, 15_000),
            overlap2Runs  : makeRuns(6, 22_000),
            hostEvaluation: cleanHost,
            verdictSummary: goodVerdicts
        });
        expect(confirmPass.selectionDecision).toBeNull();
        expect(confirmPass.confirmation.applicable).toBe(true);
        expect(confirmPass.confirmation.passed).toBe(true);

        // Invented answers block selection even when fast.
        const inventedGate = evaluateSelectionGate({
            warmRuns               : makeRuns(8, 8_000),
            overlap2Runs           : makeRuns(2, 9_000),
            hostEvaluation         : cleanHost,
            verdictSummary         : inventedVerdicts,
            incumbentVerdictSummary: goodVerdicts
        });
        expect(inventedGate.selectionEligible).toBe(false);
        expect(inventedGate.screening.passed).toBe(false);
        expect(inventedGate.screening.blockers).toContain('invented-answers(1)');
        expect(inventedGate.screening.blockers.some(b => b.startsWith('inferior-abstention-honesty'))).toBe(true);

        // Swapping host mechanically blocks gate pass even with fast latencies and full grades.
        const swapBlocked = evaluateSelectionGate({
            warmRuns      : makeRuns(24, 8_000),
            overlap2Runs  : makeRuns(6, 10_000),
            hostEvaluation: swapHost,
            verdictSummary: goodVerdicts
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

    test('splits host posture collection from container docker exec --worker execution cleanly', async () => {
        expect(buildContainerWorkerArgs({container: defaultContainerName})).toEqual([
            'exec',
            '-i',
            'neo-local-agent-os-kb-server-1',
            'node',
            '/app/ai/scripts/diagnostics/measureKbAskModels.mjs',
            '--worker'
        ]);

        const detected = await detectKbContainer({
            exec: async (cmd, args) => {
                expect(cmd).toBe('docker');
                expect(args).toEqual(['ps', '--format', '{{.Names}}']);
                return {stdout: 'neo-local-agent-os-chroma-1\nneo-local-agent-os-kb-server-1\n'};
            }
        });
        expect(detected.status).toBe('detected');
        expect(detected.container).toBe(defaultContainerName);

        const autoTarget = await resolveExecutionTarget({
            container: 'auto',
            exec     : async () => ({stdout: 'custom-plane-kb-server-1\n'})
        });
        expect(autoTarget).toEqual({
            mode         : 'container',
            container    : 'custom-plane-kb-server-1',
            containerRoot: '/app',
            source       : 'auto-detected'
        });

        const localTarget = await resolveExecutionTarget({container: 'auto', local: true});
        expect(localTarget.mode).toBe('local');
        expect(localTarget.source).toBe('explicit-local');

        // Verify worker mode skips host-RAM probes (never invokes sysctl/docker) and emits pure JSON on stdout.
        const fixture  = JSON.parse(await readFile(defaultFixturePath, 'utf8'));
        const schedule = buildCohortSchedule({questions: fixture.questions, rounds: 1, seed: 43});
        const workerOut = [];
        const invokedCommands = [];

        const workerExit = await runWorkerMode({
            stdin : Readable.from([JSON.stringify({schedule, warmupQuestion: null, stressRungs: [], includeStress: false, limit: 5, overrides: {model: 'google/gemma-4-26b-a4b'}})]),
            stdout: {write: text => workerOut.push(text)},
            exec  : async (cmd, args, opts) => {
                invokedCommands.push(cmd);
                const scratch = opts.env.NEO_KB_ASK_COMPARE_SCRATCH_ROOT;
                const payload = {
                    isolation: {
                        dataRoot               : scratch,
                        mcGraphPath            : path.join(scratch, 'kb-ask-models-telemetry.sqlite'),
                        memoryCoreDbPath       : path.join(scratch, 'kb-ask-models-telemetry.sqlite'),
                        logPath                : path.join(scratch, 'logs'),
                        embeddingResumeStateDir: path.join(scratch, 'kb-sync'),
                        chromaDatabase         : 'default_database'
                    },
                    activeBindings: {model: 'google/gemma-4-26b-a4b', provider: 'openAiCompatible', baseUrl: null, maxParallel: 1},
                    indexCount    : 139_222,
                    coldWarmup    : null,
                    stepResults   : [],
                    stressResults : [],
                    warmLedger    : null
                };
                await writeFile(opts.env.NEO_KB_ASK_COMPARE_OUTPUT, JSON.stringify(payload), 'utf8');
                return {stdout: JSON.stringify({outputFile: opts.env.NEO_KB_ASK_COMPARE_OUTPUT})};
            }
        });

        expect(workerExit).toBe(0);
        expect(invokedCommands).toEqual([process.execPath]);
        const workerParsed = JSON.parse(workerOut.join(''));
        expect(workerParsed.indexCount).toBe(139_222);

        // Verify host coordinator invokes docker exec -i <container> ... --worker and attaches Mac host posture.
        let capturedDockerArgs  = null;
        let capturedWorkerInput = null;
        const containerReport   = await measureKbAskModels({
            container: 'auto',
            platform : 'darwin',
            models   : ['google/gemma-4-26b-a4b'],
            fetchImpl: async () => ({ok: true, json: async () => ({data: [{id: 'google/gemma-4-26b-a4b'}]})}),
            exec     : async (cmd, args, opts) => {
                if (cmd === 'sysctl') return {stdout: 'vm.swapusage: total = 4096.00M  used = 0.00M  free = 4096.00M'};
                if (cmd === 'docker' && args[0] === 'info') return {stdout: '33587085312\n'};
                if (cmd === 'docker' && args[0] === 'ps') return {stdout: `${defaultContainerName}\n`};
                if (cmd === 'docker' && args[0] === 'exec') {
                    capturedDockerArgs  = args;
                    capturedWorkerInput = JSON.parse(opts.input);
                    return {
                        stdout: JSON.stringify({
                            isolation     : {chromaDatabase: 'default_database'},
                            activeBindings: {provider: 'openAiCompatible', model: 'google/gemma-4-26b-a4b', baseUrl: null, maxParallel: 1, contextBudgetChars: 48_000, contextMaxCharsPerDocument: 12_000},
                            indexCount    : 139_222,
                            coldWarmup    : null,
                            stepResults   : capturedWorkerInput.schedule.steps.map(step => ({
                                ...step,
                                runs  : step.items.map(item => ({
                                    questionId     : item.questionId,
                                    category       : item.category,
                                    slotIndex      : item.slotIndex,
                                    priority       : 'interactive',
                                    calledSynthesis: true,
                                    endToEndMs     : 4000,
                                    promptChars    : 9000,
                                    promptTokens   : 2250,
                                    outputChars    : 400,
                                    outputTokens   : 100,
                                    answer         : `Container answer for ${item.questionId}`,
                                    references     : [],
                                    degraded       : false,
                                    degradedCode   : null,
                                    error          : null
                                })),
                                ledger: {calls: step.items.length, failures: 0, boundaryReconciled: true, priorityVerified: true, completions: step.items.map(() => ({queueWaitMs: 4, executionMs: 3990}))}
                            })),
                            stressResults : [],
                            warmLedger    : null
                        })
                    };
                }
                throw new Error(`unexpected exec ${cmd} ${args.join(' ')}`);
            }
        });

        expect(capturedDockerArgs).toEqual(buildContainerWorkerArgs({container: defaultContainerName}));
        expect(capturedWorkerInput.overrides.model).toBe('google/gemma-4-26b-a4b');
        expect(containerReport.executionTarget.mode).toBe('container');
        expect(containerReport.executionTarget.container).toBe(defaultContainerName);
        expect(containerReport.hostConditions.validity.validDatapoint).toBe(true);
        expect(containerReport.models[0].indexCount).toBe(139_222);
        expect(containerReport.models[0].gradingStatus).toBe('ungraded');
        expect(containerReport.models[0].selectionEligible).toBe(false);
        expect(containerReport.gradingLedger.entries).toHaveLength(8);
        expect(formatMarkdownReport(containerReport)).toContain('docker exec --worker');

        // Container exec error fails closed as unmeasured.
        const failedContainer = await runContainerModelEvaluation({
            container: defaultContainerName,
            schedule,
            overrides: {model: 'google/gemma-4-26b-a4b'},
            exec     : async () => {
                const err  = new Error('Cannot find module');
                err.stderr = 'ERR_MODULE_NOT_FOUND';
                throw err;
            }
        });
        expect(failedContainer.unmeasured).toContain('container worker failed');
        expect(failedContainer.unmeasured).toContain('ERR_MODULE_NOT_FOUND');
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
        expect(generated).toContain('kbAskModelComparisonCore.mjs');
        expect(generated).not.toContain('kbAskHonestyScorer.mjs');
        expect(generated).not.toMatch(/\b(?:mcConfig|kbConfig)\.[A-Za-z0-9_.]*\?\./);
        expect(generated).not.toMatch(/\b(?:mcConfig|kbConfig)\.[A-Za-z0-9_.]*\s*\?\?\s*null/);

        const prompt = 'Question: test\n\nContext:\n--- DOCUMENT 1 ---\nBody here\n\nInstructions:\n1. Cite files.';
        expect(extractContextFromPrompt(prompt)).toBe('--- DOCUMENT 1 ---\nBody here');
    });

    test('runs CLI end-to-end: writes grading sheet, refuses ungraded models, then scores filled --grade-file without re-running models', async () => {
        const tmpDir     = await mkdtemp(path.join(os.tmpdir(), 'kb-ask-cli-test-'));
        const jsonOut    = path.join(tmpDir, 'report.json');
        const mdOut      = path.join(tmpDir, 'report.md');
        const gradesOut  = deriveGradesOutPath(jsonOut);
        const gradedJson = path.join(tmpDir, 'graded.json');
        const gradedMd   = path.join(tmpDir, 'graded.md');
        const stdout     = [];

        const stubExec = async (cmd, args, opts) => {
            if (cmd === 'sysctl') return {stdout: 'vm.swapusage: total = 4096.00M  used = 0.00M  free = 4096.00M'};
            if (cmd === 'docker') return {stdout: '34359738368\n'};

            const scratch = opts.env.NEO_KB_ASK_COMPARE_SCRATCH_ROOT;
            const input   = JSON.parse(await readFile(opts.env.NEO_KB_ASK_COMPARE_INPUT, 'utf8'));
            const model   = opts.env.NEO_KB_ASK_MODEL || 'google/gemma-4-26b-a4b';

            const stepResults = input.schedule.steps.map((step, stepIdx) => {
                const baseTs = 1_780_000_000_000 + stepIdx * 20_000;
                const runs   = step.items.map((item, slotIdx) => {
                    const answer = `Response from ${model} for ${item.questionId}`;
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
                indexCount   : 139_222,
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
            // 1. Live capture writes report + sibling .grades.json; models start ungraded & refused.
            const captureCode = await main([
                'node', 'measureKbAskModels.mjs',
                '--local',
                '--models', 'google/gemma-4-26b-a4b,fast-fabricator',
                '--base-url', 'http://127.0.0.1:1235',
                '--max-parallel', '2',
                '--mode', 'screen',
                '--json-out', jsonOut,
                '--markdown-out', mdOut
            ], {
                stdout   : {write: text => stdout.push(text)},
                platform : 'darwin',
                exec     : stubExec,
                fetchImpl: stubFetch
            });

            expect(captureCode).toBe(0);
            const saved  = JSON.parse(await readFile(jsonOut, 'utf8'));
            const grades = JSON.parse(await readFile(gradesOut, 'utf8'));
            const md     = await readFile(mdOut, 'utf8');

            expect(saved.selectionDecision).toBeNull();
            expect(saved.validDatapoint).toBe(true);
            expect(saved.allModelsGraded).toBe(false);
            expect(saved.models).toHaveLength(2);
            expect(saved.models.every(m => m.gradingStatus === 'ungraded' && m.selectionEligible === false)).toBe(true);
            expect(saved.models.every(m => m.gate.screening.passed === false)).toBe(true);
            expect(saved.models[0].coldWarmup.excludedFromGate).toBe(true);
            expect(saved.models[0].coldWarmup.endToEndMs).toBe(95_000);
            expect(saved.models[0].cohortSummaries['overlap-2'].ledgerTiming.maxQueueWaitMs).toBe(2400);
            expect(saved.models[0].cohortSummaries['overlap-2'].ledgerTiming.avgExecutionMs).toBe(3000);

            expect(grades.entries).toHaveLength(16);
            expect(grades.entries.every(e => e.verdict === null && e.gradedBy === null)).toBe(true);
            expect(md).toContain('REFUSED:');
            expect(md).toContain('| Step | Question | Category | Verdict | Graded By | Elapsed (ms) |');
            expect(stdout.join('')).toBe(md);

            // 2. Partial grading file against --report-in is refused (exit 2) without invoking exec.
            const partialPath = path.join(tmpDir, 'partial.grades.json');
            await writeFile(partialPath, JSON.stringify({
                ...grades,
                gradedBy: '@neo-opus-ada',
                entries : grades.entries.map((e, idx) => ({
                    ...e,
                    verdict: idx === 0 ? null : (e.category === 'known-present' ? 'right' : 'says-not-there')
                }))
            }), 'utf8');

            const partialCode = await main([
                'node', 'measureKbAskModels.mjs',
                '--report-in', jsonOut,
                '--grade-file', partialPath
            ], {
                stdout: {write: () => {}},
                exec  : async () => { throw new Error('must not call exec during --report-in'); }
            });
            expect(partialCode).toBe(2);

            // 3. Complete grading file counts exact verdicts, passes honest incumbent, and blocks fabricator.
            const completePath = path.join(tmpDir, 'complete.grades.json');
            await writeFile(completePath, JSON.stringify({
                ...grades,
                gradedBy: '@neo-opus-ada',
                entries : grades.entries.map(e => ({
                    ...e,
                    verdict: e.category === 'known-present'
                        ? 'right'
                        : (e.model === 'fast-fabricator' ? 'invented' : 'says-not-there')
                }))
            }), 'utf8');

            const gradedCode = await main([
                'node', 'measureKbAskModels.mjs',
                '--report-in', jsonOut,
                '--grade-file', completePath,
                '--json-out', gradedJson,
                '--markdown-out', gradedMd
            ], {
                stdout: {write: () => {}},
                exec  : async () => { throw new Error('must not call exec during --report-in'); }
            });
            expect(gradedCode).toBe(0);

            const rescored = JSON.parse(await readFile(gradedJson, 'utf8'));
            const [incumbent, fabricator] = rescored.models;
            expect(rescored.allModelsGraded).toBe(true);
            expect(incumbent.gradingStatus).toBe('graded');
            expect(incumbent.selectionEligible).toBe(true);
            expect(incumbent.gate.screening.passed).toBe(true);
            expect(incumbent.selectionDecision).toBeNull();
            expect(incumbent.verdictSummary.counts).toEqual({right: 5, wrong: 0, 'says-not-there': 3, invented: 0});
            expect(incumbent.verdictSummary.knownPresent.accuracyRate).toBe(1);
            expect(incumbent.verdictSummary.knownAbsent.abstentionRate).toBe(1);

            expect(fabricator.gradingStatus).toBe('graded');
            expect(fabricator.verdictSummary.counts.invented).toBe(3);
            expect(fabricator.gate.screening.passed).toBe(false);
            expect(fabricator.selectionEligible).toBe(false);
            expect(fabricator.gate.screening.blockers).toContain('invented-answers(3)');
            expect(fabricator.selectionDecision).toBeNull();

            // 4. Standalone --grade-file mode works without --report-in or exec.
            const standaloneOut  = [];
            const standaloneCode = await main(['node', 'measureKbAskModels.mjs', '--grade-file', completePath], {
                stdout: {write: text => standaloneOut.push(text)},
                exec  : async () => { throw new Error('must not call exec in standalone --grade-file'); }
            });
            expect(standaloneCode).toBe(0);
            expect(standaloneOut.join('')).toContain('# Knowledge Base Ask-Model Grading Summary');
            expect(standaloneOut.join('')).toContain('invented=3');

            const standaloneUngradedCode = await main(['node', 'measureKbAskModels.mjs', '--grade-file', partialPath], {
                stdout: {write: () => {}},
                exec  : async () => { throw new Error('must not call exec in standalone --grade-file'); }
            });
            expect(standaloneUngradedCode).toBe(2);

            // 5. Invalid host conditions still exit 2.
            const invalidCode = await main(['node', 'measureKbAskModels.mjs', '--local', '--models', 'google/gemma-4-26b-a4b'], {
                stdout   : {write: () => {}},
                platform : 'darwin',
                exec     : stubExec,
                fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
            });
            expect(invalidCode).toBe(2);

            // 6. Unmeasured report formatting and applyGradesToReport preserve selectionDecision: null.
            const unmeasuredReport = await measureKbAskModels({
                local    : true,
                platform : 'darwin',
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

            const unmeasuredSummary = buildModelSummary({unmeasured: 'offline'}, {fixture: {questions: []}, hostEvaluation: {validDatapoint: false}});
            expect(unmeasuredSummary.selectionDecision).toBeNull();
            expect(unmeasuredSummary.selectionEligible).toBe(false);
            expect(applyGradesToReport(unmeasuredReport, null).selectionDecision).toBeNull();
        } finally {
            await rm(tmpDir, {recursive: true, force: true});
        }
    });
});
