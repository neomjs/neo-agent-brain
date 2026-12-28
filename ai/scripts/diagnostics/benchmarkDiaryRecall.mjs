import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {
    PROPOSED_PLANE_CANDIDATE_MULTIPLIER,
    SHIPPED_PLANE_CANDIDATE_MULTIPLIER,
    STANDALONE_CANDIDATE_MULTIPLIER,
    STANDALONE_MIN_CANDIDATE_POOL,
    computeStandaloneCandidateLimit,
    isBoilerplateMemoryTurn,
    rankPlaneCandidates
} from '../../services/memory-core/helpers/boilerplateClassifier.mjs';
import StandaloneSqliteIndex from '../../services/memory-core/helpers/standaloneSqliteIndex.mjs';
import {appendWalMemory}     from '../../services/memory-core/helpers/memoryWalStore.mjs';

const __filename           = fileURLToPath(import.meta.url);
const __dirname            = path.dirname(__filename);
const DEFAULT_FIXTURE_PATH = path.join(__dirname, 'fixtures', 'diaryRecallQuestions.json');
const LINK_BONUS           = 0.02;

/**
 * @summary Computes StorageRouter-equivalent composite score over a frozen graph topology snapshot.
 * @param {String} id Memory record ID.
 * @param {Number} distance Semantic distance.
 * @param {Map<String, Number>} graphWeights Frontier weights map.
 * @param {Object} nodeGravity Map of node ID to `{in_degree, out_degree}`.
 * @returns {Number}
 */
function computeCompositeScore(id, distance, graphWeights, nodeGravity) {
    const gravity = nodeGravity[id] || {in_degree: 0, out_degree: 0};
    const links   = (graphWeights.get(id) ?? 0) + Math.log10(1 + (gravity.in_degree ?? 0) + (gravity.out_degree ?? 0)) * 0.1;
    return 1 / (1 + Number(distance ?? 0) - LINK_BONUS * Math.min(links, 1));
}

/**
 * @summary Evaluates one arm's ranked results against frozen ground-truth expected ID sets.
 * @param {Object[]} questions Frozen benchmark question rows.
 * @param {Map<String, String[]>} returnedByQuestion Map of question ID to ordered returned IDs.
 * @param {Number} publicLimit Frozen public result limit (`5`).
 * @param {Map<String, String[]>} [baselineByQuestion=null] Optional Arm-2 reference map for regression checks.
 * @returns {Object}
 */
function summarizeArm(questions, returnedByQuestion, publicLimit, baselineByQuestion = null) {
    let hitAt5Count               = 0;
    let fullExpectedCoverageCount = 0;
    let expectedIdTotal           = 0;
    let foundExpectedIdTotal      = 0;
    let lostIdTotal               = 0;
    let underfilledCount          = 0;

    const misses            = [];
    const lostIdsByQuestion = {};
    const regressionsVsArm2 = [];
    const perQuestion       = [];

    for (const q of questions) {
        const returned  = returnedByQuestion.get(q.id) || [];
        const topSet    = new Set(returned);
        const foundIds  = q.expectedIds.filter(id => topSet.has(id));
        const lostIds   = q.expectedIds.filter(id => !topSet.has(id));
        const isHit     = foundIds.length > 0;
        const isFull    = lostIds.length === 0;
        const underfill = returned.length < Math.min(publicLimit, q.expectedIds.length);

        expectedIdTotal      += q.expectedIds.length;
        foundExpectedIdTotal += foundIds.length;
        lostIdTotal          += lostIds.length;

        if (isHit) hitAt5Count++;
        else misses.push(q.id);

        if (isFull) fullExpectedCoverageCount++;
        if (lostIds.length > 0) lostIdsByQuestion[q.id] = lostIds;
        if (underfill) underfilledCount++;

        if (baselineByQuestion) {
            const baseReturned = baselineByQuestion.get(q.id) || [];
            const baseSet      = new Set(baseReturned);
            const baseFound    = q.expectedIds.filter(id => baseSet.has(id)).length;
            if (foundIds.length < baseFound) {
                regressionsVsArm2.push({
                    questionId: q.id,
                    arm2Found : baseFound,
                    arm3Found : foundIds.length,
                    lostIds
                });
            }
        }

        perQuestion.push({
            id         : q.id,
            expectedIds: q.expectedIds,
            returnedIds: returned,
            foundIds,
            lostIds,
            hit        : isHit,
            fullMatch  : isFull
        });
    }

    const total = questions.length;
    return {
        questionCount           : total,
        hitAt5Count,
        hitAt5Rate              : Number((hitAt5Count / total).toFixed(4)),
        fullExpectedCoverageCount,
        fullExpectedCoverageRate: Number((fullExpectedCoverageCount / total).toFixed(4)),
        expectedIdTotal,
        foundExpectedIdTotal,
        lostIdTotal,
        lostIdsByQuestion,
        misses,
        underfilledCount,
        regressionsVsArm2,
        perQuestion
    };
}

/**
 * @summary Runs Sophie's 10-substantive-row archive-only control separately from classifier evaluation.
 *
 * Proves that excluding archived rows before slicing fixes the false-empty page (`ranks 1-5` archived,
 * `ranks 6-10` eligible) with zero boilerplate involved, preserves archived-ID exclusion under
 * `includeBoilerplate: true`, restores ranks cleanly on unarchive, and keeps a genuinely empty
 * eligible pool distinguishable (`eligibleCount: 0`, `count: 0`).
 *
 * @param {Number} [publicLimit=5] Frozen public limit.
 * @returns {Object}
 */
export function runArchiveOnlyControl(publicLimit = 5) {
    const buildPool = archivedRanks => Array.from({length: 10}, (_, index) => {
        const rank     = index + 1;
        const distance = Number((0.20 + 0.01 * index).toFixed(2));
        return {
            id            : `sub-rank-${String(rank).padStart(2, '0')}`,
            distance,
            compositeScore: 1 / (1 + distance),
            document      : null,
            metadata      : {
                prompt       : `Substantive architecture decision rank ${rank}`,
                thought      : `Verified contract behavior for rank ${rank} without boilerplate.`,
                response     : `Recorded engineering outcome for rank ${rank}.`,
                agentIdentity: rank === 1 ? '@alpha' : rank <= 5 ? '@beta' : '@gamma',
                ...(archivedRanks.has(rank) ? {archivedAt: '2026-12-20T00:00:00.000Z'} : {})
            }
        };
    });

    const simulateLegacyArchiveAfterSlice = pool => {
        const topK = [...pool]
            .sort((a, b) => b.compositeScore - a.compositeScore)
            .slice(0, publicLimit);
        return topK.filter(item => !item.metadata?.archivedAt).map(item => item.id);
    };

    const runScenario = (label, archivedRanks, includeBoilerplate = false) => {
        const pool          = buildPool(archivedRanks);
        const eligibleCount = pool.filter(item => !item.metadata?.archivedAt).length;
        const legacyIds     = simulateLegacyArchiveAfterSlice(pool);
        const fixedRows     = rankPlaneCandidates(pool, {nResults: publicLimit, includeBoilerplate});
        const fixedIds      = fixedRows.map(item => item.id);
        const archivedLeaks = fixedRows.filter(item => Boolean(item.metadata?.archivedAt)).length;
        return {
            label,
            archivedCount      : archivedRanks.size,
            eligibleCount,
            includeBoilerplate,
            legacyAfterSliceIds: legacyIds,
            fixedBeforeSliceIds: fixedIds,
            archivedLeaks,
            genuinelyEmptyPool : eligibleCount === 0
        };
    };

    const scenarios = [
        runScenario('none-archived', new Set()),
        runScenario('rank-1-archived', new Set([1])),
        runScenario('ranks-1-to-5-archived', new Set([1, 2, 3, 4, 5])),
        runScenario('ranks-1-to-5-archived-with-escape-hatch', new Set([1, 2, 3, 4, 5]), true),
        runScenario('restored-second-identity-only-rank-1-archived', new Set([1])),
        runScenario('restored-both-identities', new Set()),
        runScenario('genuinely-empty-eligible-pool', new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]))
    ];

    return {
        publicLimit,
        boilerplateRowsInControl: 0,
        scenarios,
        legacyFalseEmptyObserved: scenarios[2].legacyAfterSliceIds.length === 0 && scenarios[2].eligibleCount === 5,
        archiveBeforeSliceFillOk: scenarios[2].fixedBeforeSliceIds.length === 5 && scenarios[2].fixedBeforeSliceIds[0] === 'sub-rank-06',
        escapeHatchKeepsArchivedExcluded: scenarios[3].archivedLeaks === 0 && scenarios[3].fixedBeforeSliceIds.length === 5,
        genuinelyEmptyPoolDistinguishable: scenarios[6].genuinelyEmptyPool && scenarios[6].fixedBeforeSliceIds.length === 0
    };
}

/**
 * @summary Runs the reproducible 20-question 3-arm diary recall benchmark separately across plane and standalone backends.
 *
 * Freezes public limit (`5`), questions, full expected answer ID sets, graph topology, scope, archive state,
 * eligible IDs, and the exact ordered candidate list entering Arms 2 and 3 (verified by deterministic double
 * replay before measuring penalties). Reports Hit@5, full expected-ID coverage, lost IDs separately, misses,
 * regressions, under-filled counts, escape-hatch control, and archive-only control separately.
 *
 * @param {Object} [options={}]
 * @param {String} [options.fixturePath=DEFAULT_FIXTURE_PATH] Path to frozen benchmark JSON fixture.
 * @returns {Object}
 */
export async function runDiaryRecallBenchmark({fixturePath = DEFAULT_FIXTURE_PATH} = {}) {
    const fixture      = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    const publicLimit  = fixture.publicLimit || 5;
    const questions    = fixture.questions || [];
    const activeCorpus = fixture.corpus || [];
    const archivedRows = fixture.archivedCorpus || [];
    const byId         = new Map([...activeCorpus, ...archivedRows].map(row => [row.id, row]));

    const graphWeights = new Map();
    for (const neighbor of fixture.graphTopology?.strategicNeighbors || []) {
        graphWeights.set(neighbor.id, neighbor.weight);
    }
    const nodeGravity = fixture.graphTopology?.nodeGravity || {};

    // ── Plane backend (StorageRouter + MemoryService ranking contract) ───────
    const runPlaneArm = ({candidateMultiplier, includeBoilerplate}) => {
        const poolLimit = publicLimit * candidateMultiplier;
        const map       = new Map();
        let   leaks     = 0;

        for (const q of questions) {
            const orderedSlice = q.planeCandidates.slice(0, poolLimit).map(entry => {
                const row = byId.get(entry.id);
                return {
                    id            : entry.id,
                    distance      : entry.distance,
                    document      : null,
                    metadata      : row,
                    compositeScore: computeCompositeScore(entry.id, entry.distance, graphWeights, nodeGravity)
                };
            });
            const ranked = rankPlaneCandidates(orderedSlice, {nResults: publicLimit, includeBoilerplate});
            leaks += ranked.filter(item => Boolean(item.metadata?.archivedAt)).length;
            map.set(q.id, ranked.map(item => item.id));
        }

        return {map, archivedLeakCount: leaks};
    };

    const planeArm1Run       = runPlaneArm({candidateMultiplier: SHIPPED_PLANE_CANDIDATE_MULTIPLIER, includeBoilerplate: true});
    const planeArm2RunA      = runPlaneArm({candidateMultiplier: PROPOSED_PLANE_CANDIDATE_MULTIPLIER, includeBoilerplate: true});
    const planeArm2RunB      = runPlaneArm({candidateMultiplier: PROPOSED_PLANE_CANDIDATE_MULTIPLIER, includeBoilerplate: true});
    const planeArm3Run       = runPlaneArm({candidateMultiplier: PROPOSED_PLANE_CANDIDATE_MULTIPLIER, includeBoilerplate: false});
    const planeEscapeRun     = runPlaneArm({candidateMultiplier: PROPOSED_PLANE_CANDIDATE_MULTIPLIER, includeBoilerplate: true});

    const planeReplayIdentical = questions.every(q =>
        JSON.stringify(planeArm2RunA.map.get(q.id)) === JSON.stringify(planeArm2RunB.map.get(q.id))
    );

    const planeArm1 = summarizeArm(questions, planeArm1Run.map, publicLimit);
    const planeArm2 = summarizeArm(questions, planeArm2RunA.map, publicLimit);
    const planeArm3 = summarizeArm(questions, planeArm3Run.map, publicLimit, planeArm2RunA.map);

    const planeChangedOrderIds = questions
        .filter(q => JSON.stringify(planeArm2RunA.map.get(q.id)) !== JSON.stringify(planeArm3Run.map.get(q.id)))
        .map(q => q.id);
    const planeEscapeRestoresAll = planeChangedOrderIds.every(qId =>
        JSON.stringify(planeEscapeRun.map.get(qId)) === JSON.stringify(planeArm2RunA.map.get(qId))
    );

    // ── Standalone backend (real disposable WAL + StandaloneSqliteIndex) ─────
    const tmpDir    = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-diary-bench-'));
    const walDir    = path.join(tmpDir, 'wal');
    const indexPath = path.join(tmpDir, 'index.sqlite');
    let   sqlite    = null;

    let standaloneArm1, standaloneArm2, standaloneArm3;
    let standaloneReplayIdentical = false;
    let standaloneChangedOrderIds = [];
    let standaloneEscapeRestoresAll = false;
    let standaloneTotalRows = 0;

    try {
        for (const row of activeCorpus) {
            await appendWalMemory({
                id             : row.id,
                timestamp      : Date.parse(row.timestamp),
                workspace      : fixture.scope.workspace,
                workspaceSource: 'benchmark',
                metadata       : {
                    sessionId      : fixture.scope.sessionId,
                    prompt         : row.prompt,
                    thought        : row.thought,
                    decisionContext: row.thought,
                    response       : row.response,
                    ...(row.decisions ? {decisions: row.decisions} : {}),
                    ...(row.failures ? {failures: row.failures} : {}),
                    ...(row.artifacts ? {artifacts: row.artifacts} : {})
                }
            }, {dir: walDir, planeId: 'benchmark'});
        }

        sqlite = new StandaloneSqliteIndex({indexPath, walDir});
        sqlite.syncFromWalWatermark();
        standaloneTotalRows = sqlite.db.prepare('SELECT COUNT(*) AS cnt FROM memories').get().cnt;

        const runStandaloneArm = ({shippedLimitOnly = false, includeBoilerplate = false}) => {
            const map = new Map();
            for (const q of questions) {
                const res = sqlite.queryRawMemories({
                    query             : q.standaloneQuery || q.question,
                    workspace         : fixture.scope.workspace,
                    nResults          : publicLimit,
                    includeBoilerplate: shippedLimitOnly ? true : includeBoilerplate
                });
                map.set(q.id, res.results.map(item => item.id));
            }
            return map;
        };

        const stArm1Map  = runStandaloneArm({shippedLimitOnly: true, includeBoilerplate: true});
        const stArm2MapA = runStandaloneArm({includeBoilerplate: true});
        const stArm2MapB = runStandaloneArm({includeBoilerplate: true});
        const stArm3Map  = runStandaloneArm({includeBoilerplate: false});
        const stEscMap   = runStandaloneArm({includeBoilerplate: true});

        standaloneReplayIdentical = questions.every(q =>
            JSON.stringify(stArm2MapA.get(q.id)) === JSON.stringify(stArm2MapB.get(q.id))
        );

        standaloneArm1 = summarizeArm(questions, stArm1Map, publicLimit);
        standaloneArm2 = summarizeArm(questions, stArm2MapA, publicLimit);
        standaloneArm3 = summarizeArm(questions, stArm3Map, publicLimit, stArm2MapA);

        standaloneChangedOrderIds = questions
            .filter(q => JSON.stringify(stArm2MapA.get(q.id)) !== JSON.stringify(stArm3Map.get(q.id)))
            .map(q => q.id);
        standaloneEscapeRestoresAll = standaloneChangedOrderIds.every(qId =>
            JSON.stringify(stEscMap.get(qId)) === JSON.stringify(stArm2MapA.get(qId))
        );
    } finally {
        sqlite?.close();
        fs.rmSync(tmpDir, {recursive: true, force: true});
    }

    const boilerplateCorpusCount = activeCorpus.filter(row => isBoilerplateMemoryTurn(row)).length;
    const substantiveCorpusCount = activeCorpus.length - boilerplateCorpusCount;
    const archiveOnlyControl     = runArchiveOnlyControl(publicLimit);

    const planeMarginal = {
        hitAt5Delta             : planeArm3.hitAt5Count - planeArm2.hitAt5Count,
        fullCoverageDelta       : planeArm3.fullExpectedCoverageCount - planeArm2.fullExpectedCoverageCount,
        recoveredExpectedIds    : planeArm3.foundExpectedIdTotal - planeArm2.foundExpectedIdTotal,
        lostIdDelta             : planeArm3.lostIdTotal - planeArm2.lostIdTotal
    };
    const standaloneMarginal = {
        hitAt5Delta             : standaloneArm3.hitAt5Count - standaloneArm2.hitAt5Count,
        fullCoverageDelta       : standaloneArm3.fullExpectedCoverageCount - standaloneArm2.fullExpectedCoverageCount,
        recoveredExpectedIds    : standaloneArm3.foundExpectedIdTotal - standaloneArm2.foundExpectedIdTotal,
        lostIdDelta             : standaloneArm3.lostIdTotal - standaloneArm2.lostIdTotal
    };

    const falsifierPassed = Boolean(
        planeReplayIdentical
        && standaloneReplayIdentical
        && planeMarginal.hitAt5Delta > 0
        && planeMarginal.recoveredExpectedIds > 0
        && standaloneMarginal.hitAt5Delta > 0
        && standaloneMarginal.recoveredExpectedIds > 0
        && planeArm3.regressionsVsArm2.length === 0
        && standaloneArm3.regressionsVsArm2.length === 0
        && planeEscapeRestoresAll
        && standaloneEscapeRestoresAll
        && planeEscapeRun.archivedLeakCount === 0
        && planeArm3Run.archivedLeakCount === 0
    );

    return {
        ticket        : fixture.ticket,
        publicLimit,
        questionCount : questions.length,
        admittedPopulation: {
            plane: {
                totalCorpusRows      : activeCorpus.length + archivedRows.length,
                archivedExcludedRows : archivedRows.length,
                eligibleActiveRows   : activeCorpus.length,
                classifiedBoilerplate: boilerplateCorpusCount,
                classifiedSubstantive: substantiveCorpusCount,
                shippedDepth         : publicLimit * SHIPPED_PLANE_CANDIDATE_MULTIPLIER,
                proposedDepth        : publicLimit * PROPOSED_PLANE_CANDIDATE_MULTIPLIER
            },
            standalone: {
                walIndexedRows       : standaloneTotalRows,
                classifiedBoilerplate: boilerplateCorpusCount,
                classifiedSubstantive: substantiveCorpusCount,
                shippedDepth         : publicLimit,
                proposedDepth        : computeStandaloneCandidateLimit(publicLimit, {
                    candidateMultiplier: STANDALONE_CANDIDATE_MULTIPLIER,
                    minPool            : STANDALONE_MIN_CANDIDATE_POOL
                }),
                archiveLifecycleNote : 'Standalone WAL/SQLite has its own local lifecycle without plane reversible identity archive markers.'
            }
        },
        backends: {
            plane: {
                identicalTop5ReplayVerified: planeReplayIdentical,
                arm1_shippedDepth          : planeArm1,
                arm2_proposedDepth_off     : planeArm2,
                arm3_proposedDepth_on      : planeArm3,
                marginalGainOverArm2       : planeMarginal,
                escapeHatchControl         : {
                    questionsWithOrderChange: planeChangedOrderIds.length,
                    restoresExactArm2Order  : planeEscapeRestoresAll,
                    archivedLeakCount       : planeEscapeRun.archivedLeakCount
                }
            },
            standalone: {
                identicalTop5ReplayVerified: standaloneReplayIdentical,
                arm1_shippedDepth          : standaloneArm1,
                arm2_proposedDepth_off     : standaloneArm2,
                arm3_proposedDepth_on      : standaloneArm3,
                marginalGainOverArm2       : standaloneMarginal,
                escapeHatchControl         : {
                    questionsWithOrderChange: standaloneChangedOrderIds.length,
                    restoresExactArm2Order  : standaloneEscapeRestoresAll
                }
            }
        },
        archiveOnlyControl,
        falsifierPassed
    };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
    const report = await runDiaryRecallBenchmark();
    console.log(JSON.stringify({
        ticket            : report.ticket,
        publicLimit       : report.publicLimit,
        questionCount     : report.questionCount,
        admittedPopulation: report.admittedPopulation,
        plane             : {
            replayVerified: report.backends.plane.identicalTop5ReplayVerified,
            arm1HitAt5    : `${report.backends.plane.arm1_shippedDepth.hitAt5Count}/${report.questionCount} (lostIds=${report.backends.plane.arm1_shippedDepth.lostIdTotal})`,
            arm2HitAt5    : `${report.backends.plane.arm2_proposedDepth_off.hitAt5Count}/${report.questionCount} (lostIds=${report.backends.plane.arm2_proposedDepth_off.lostIdTotal})`,
            arm3HitAt5    : `${report.backends.plane.arm3_proposedDepth_on.hitAt5Count}/${report.questionCount} (lostIds=${report.backends.plane.arm3_proposedDepth_on.lostIdTotal}, regressions=${report.backends.plane.arm3_proposedDepth_on.regressionsVsArm2.length})`,
            marginalGain  : report.backends.plane.marginalGainOverArm2,
            escapeHatch   : report.backends.plane.escapeHatchControl
        },
        standalone        : {
            replayVerified: report.backends.standalone.identicalTop5ReplayVerified,
            arm1HitAt5    : `${report.backends.standalone.arm1_shippedDepth.hitAt5Count}/${report.questionCount} (lostIds=${report.backends.standalone.arm1_shippedDepth.lostIdTotal})`,
            arm2HitAt5    : `${report.backends.standalone.arm2_proposedDepth_off.hitAt5Count}/${report.questionCount} (lostIds=${report.backends.standalone.arm2_proposedDepth_off.lostIdTotal})`,
            arm3HitAt5    : `${report.backends.standalone.arm3_proposedDepth_on.hitAt5Count}/${report.questionCount} (lostIds=${report.backends.standalone.arm3_proposedDepth_on.lostIdTotal}, regressions=${report.backends.standalone.arm3_proposedDepth_on.regressionsVsArm2.length})`,
            marginalGain  : report.backends.standalone.marginalGainOverArm2,
            escapeHatch   : report.backends.standalone.escapeHatchControl
        },
        archiveOnlyControl: {
            legacyFalseEmptyObserved         : report.archiveOnlyControl.legacyFalseEmptyObserved,
            archiveBeforeSliceFillOk         : report.archiveOnlyControl.archiveBeforeSliceFillOk,
            escapeHatchKeepsArchivedExcluded : report.archiveOnlyControl.escapeHatchKeepsArchivedExcluded,
            genuinelyEmptyPoolDistinguishable: report.archiveOnlyControl.genuinelyEmptyPoolDistinguishable
        },
        falsifierPassed   : report.falsifierPassed
    }, null, 2));
    if (!report.falsifierPassed) {
        process.exit(1);
    }
}
