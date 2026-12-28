import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'BoilerplateRankingUnitTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                from '@playwright/test';
import fs                            from 'node:fs';
import os                            from 'node:os';
import path                          from 'node:path';
import {fileURLToPath}               from 'node:url';
import Neo                           from 'neo.mjs/src/Neo.mjs';
import * as core                     from 'neo.mjs/src/core/_export.mjs';
import InstanceManager               from 'neo.mjs/src/manager/Instance.mjs';
import ToolService                   from '../../../../../../../ai/mcp/ToolService.mjs';
import {createStandaloneConfig}      from '../../../../../../../ai/mcp/server/memory-core/standaloneConfigBase.mjs';
import {standalonePlacement}         from '../../../../../../../ai/mcp/server/memory-core/standalone.mjs';
import {createStandaloneToolService} from '../../../../../../../ai/mcp/server/memory-core/standaloneToolService.mjs';
import StandaloneSqliteIndex         from '../../../../../../../ai/services/memory-core/helpers/standaloneSqliteIndex.mjs';
import {appendWalMemory}             from '../../../../../../../ai/services/memory-core/helpers/memoryWalStore.mjs';
import {
    PROPOSED_PLANE_CANDIDATE_MULTIPLIER,
    SHIPPED_PLANE_CANDIDATE_MULTIPLIER,
    isBoilerplateMemoryTurn,
    rankPlaneCandidates
}                                    from '../../../../../../../ai/services/memory-core/helpers/boilerplateClassifier.mjs';
import GraphService                  from '../../../../../../../ai/services/memory-core/GraphService.mjs';
import MemoryService                 from '../../../../../../../ai/services/memory-core/MemoryService.mjs';
import StorageRouter                 from '../../../../../../../ai/services/memory-core/managers/StorageRouter.mjs';
import {
    runArchiveOnlyControl,
    runDiaryRecallBenchmark
}                                    from '../../../../../../../ai/scripts/diagnostics/benchmarkDiaryRecall.mjs';

void core;
void InstanceManager;

const __filename   = fileURLToPath(import.meta.url);
const __dirname    = path.dirname(__filename);
const REPO_ROOT    = path.resolve(__dirname, '../../../../../../..');
const OPENAPI_PATH = path.join(REPO_ROOT, 'ai/mcp/server/memory-core/openapi.yaml');

/**
 * @summary Creates an isolated temp directory for unit fixtures.
 * @param {String} prefix Prefix for mkdtemp.
 * @returns {String}
 */
function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test.describe('Memory Core Boilerplate De-Ranking & Calibration Controls (#2839)', () => {
    test('AC-1: pure classifier separates pure init/ack boilerplate from identical-excerpt substantive turns and faceted turns', () => {
        expect(isBoilerplateMemoryTurn({
            prompt         : 'Session Initialization',
            decisionContext: 'Session initialized and ready.',
            response       : 'Session initialized'
        })).toBe(true);

        expect(isBoilerplateMemoryTurn({
            prompt         : 'Initialize session',
            decisionContext: 'I have performed all required reading and checks. I am now saving the state to mark the end of the initialization turn.',
            response       : 'I have completed the session initialization. I am ready to assist you.'
        })).toBe(true);

        expect(isBoilerplateMemoryTurn({
            prompt         : 'please follow the instructions inside @AGENTS.md first.',
            decisionContext: 'The user wants me to follow the instructions in AGENTS.md. I have read the file and the other files mentioned in it. The memory server is running, so I have summarized previous sessions and generated a new session ID. I will now inform the user that I am ready.',
            response       : 'I have finished the session initialization. The memory core is active. I am ready for your instructions.'
        })).toBe(true);

        expect(isBoilerplateMemoryTurn({
            prompt         : '[NEO_WAKE_V1:11111111-1111-4111-8111-111111111111] [WAKE]',
            decisionContext: 'Wake acknowledged; no action needed.',
            response       : '[NEO_WAKE_RECEIVED:11111111-1111-4111-8111-111111111111]'
        })).toBe(true);

        // Identical visible prompt/response excerpt, substantive decisionContext -> MUST stay non-boilerplate.
        expect(isBoilerplateMemoryTurn({
            prompt         : 'Session Initialization',
            decisionContext: 'Decided to retain the prior SQLite index pending validation before rebuilding.',
            response       : 'Session initialized'
        })).toBe(false);

        expect(isBoilerplateMemoryTurn({
            prompt         : 'Session Initialization',
            decisionContext: 'Verified recovery outcome after unclean restart with zero dropped records.',
            response       : 'Session initialized'
        })).toBe(false);

        // Structured facets always protect a turn from boilerplate classification.
        expect(isBoilerplateMemoryTurn({
            prompt         : 'Session Initialization',
            decisionContext: 'Session initialized.',
            response       : 'Session initialized',
            decisions      : ['Keep append-only WAL intact']
        })).toBe(false);

        // Unhydrated / empty records stay conservative (non-boilerplate).
        expect(isBoilerplateMemoryTurn({})).toBe(false);
        expect(isBoilerplateMemoryTurn(null)).toBe(false);
    });

    test('AC-1 & AC-3 (Sophie identical-excerpt SQLite control): preserves both substantive answers sharing Session Initialization excerpt across open, reopen, and WAL rebuild while keeping fallback order and all 14 rows', async () => {
        const tmpDir    = makeTempDir('neo-boilerplate-excerpt-');
        const walDir    = path.join(tmpDir, 'wal');
        const indexPath = path.join(tmpDir, 'index.sqlite');
        const fixedTs   = Date.parse('2026-12-27T22:00:00.000Z');
        const sessions  = [
            {sessionId: 'named-recovery-session', prefix: 'named'},
            {sessionId: '32567b50-2f3a-41b7-a925-6aaff0f0e009', prefix: 'uuid'}
        ];

        try {
            for (const {sessionId, prefix} of sessions) {
                for (let i = 1; i <= 5; i++) {
                    await appendWalMemory({
                        id             : `${prefix}-ack-0${i}`,
                        timestamp      : fixedTs,
                        workspace      : 'ws-excerpt',
                        workspaceSource: 'test',
                        metadata       : {
                            sessionId,
                            prompt         : 'Session Initialization',
                            thought        : 'Acknowledged session startup; ready.',
                            decisionContext: 'Acknowledged session startup; ready.',
                            response       : 'Session initialized'
                        }
                    }, {dir: walDir, planeId: 'test'});
                }

                await appendWalMemory({
                    id             : `${prefix}-decision-06`,
                    timestamp      : fixedTs,
                    workspace      : 'ws-excerpt',
                    workspaceSource: 'test',
                    metadata       : {
                        sessionId,
                        prompt         : 'Session Initialization',
                        thought        : 'Decided to retain the prior index pending validation before re-indexing.',
                        decisionContext: 'Decided to retain the prior index pending validation before re-indexing.',
                        response       : 'Session initialized'
                    }
                }, {dir: walDir, planeId: 'test'});

                await appendWalMemory({
                    id             : `${prefix}-outcome-07`,
                    timestamp      : fixedTs,
                    workspace      : 'ws-excerpt',
                    workspaceSource: 'test',
                    metadata       : {
                        sessionId,
                        prompt         : 'Session Initialization',
                        thought        : 'Confirmed recovery outcome after abrupt restart; all WAL rows verified.',
                        decisionContext: 'Confirmed recovery outcome after abrupt restart; all WAL rows verified.',
                        response       : 'Session initialized'
                    }
                }, {dir: walDir, planeId: 'test'});
            }

            const verifyLifecycleStep = (label, sqlite) => {
                // All 14 IDs survive untouched in SQLite (zero deletion).
                const total = sqlite.db.prepare('SELECT COUNT(*) AS cnt FROM memories').get().cnt;
                expect(total, `${label}: all 14 WAL rows survive`).toBe(14);

                for (const {sessionId, prefix} of sessions) {
                    const expectedAnswers = [`${prefix}-decision-06`, `${prefix}-outcome-07`];
                    const unpenalized     = sqlite.queryRawMemories({
                        query             : 'session initialization',
                        workspace         : 'ws-excerpt',
                        sessionId,
                        nResults          : 5,
                        includeBoilerplate: true
                    });
                    const unpenalizedAll  = sqlite.queryRawMemories({
                        query             : 'session initialization',
                        workspace         : 'ws-excerpt',
                        sessionId,
                        nResults          : 10,
                        includeBoilerplate: true
                    });
                    const penalized       = sqlite.queryRawMemories({
                        query             : 'session initialization',
                        workspace         : 'ws-excerpt',
                        sessionId,
                        nResults          : 5,
                        includeBoilerplate: false
                    });

                    // Confirm all 7 rows share the identical visible excerpt.
                    const uniqueExcerpts = new Set(unpenalizedAll.results.map(r => r.miniSummary));
                    expect(uniqueExcerpts.size, `${label}/${prefix}: all 7 rows share identical visible excerpt`).toBe(1);

                    // Unpenalized order puts the 5 acks in slots 1..5, losing both expected answers.
                    const unpenalizedIds = unpenalized.results.map(r => r.id);
                    expect(unpenalizedIds.every(id => id.includes('-ack-')), `${label}/${prefix}: unpenalized top-5 crowded by acks`).toBe(true);

                    // Penalized order retains FULL expected answer set (0 lost IDs) at ranks 1..2
                    // AND preserves exact original order of equally ranked fallback ack rows at ranks 3..5.
                    const penalizedIds = penalized.results.map(r => r.id);
                    expect(penalizedIds, `${label}/${prefix}: no under-fill`).toHaveLength(5);
                    expect(penalizedIds.slice(0, 2).sort(), `${label}/${prefix}: both substantive IDs ranked first`).toEqual([...expectedAnswers].sort());
                    expect(penalizedIds.slice(2), `${label}/${prefix}: fallback ack rows keep original tie order`).toEqual(unpenalizedIds.slice(0, 3));
                }
            };

            // Step 1: initial open
            let sqlite = new StandaloneSqliteIndex({indexPath, walDir});
            verifyLifecycleStep('initial-open', sqlite);
            sqlite.close();

            // Step 2: reopen existing SQLite index
            sqlite = new StandaloneSqliteIndex({indexPath, walDir});
            verifyLifecycleStep('reopen', sqlite);
            sqlite.close();

            // Step 3: fresh rebuild from WAL after deleting derived index.sqlite
            fs.rmSync(indexPath, {force: true});
            sqlite = new StandaloneSqliteIndex({indexPath, walDir});
            verifyLifecycleStep('fresh-rebuild', sqlite);
            sqlite.close();
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true});
        }
    });

    test('AC-2: includeBoilerplate is declared on both OpenAPI query_raw_memories validators, reaches both handlers unstripped, and restores exact ordered unpenalized results', async () => {
        const captured = [];
        const ts       = Neo.create(ToolService, {
            compactToolDescriptions     : true,
            compactToolSchemas          : true,
            openApiFilePath             : OPENAPI_PATH,
            toolListDescriptionMaxLength: 120,
            serviceMapping              : {
                query_raw_memories: async args => { captured.push(args); return {ok: true}; }
            }
        });

        try {
            ts.initializeToolMapping();

            for (const mode of [null, {mode: 'standalone'}]) {
                captured.length = 0;

                await ts.callTool('query_raw_memories', {
                    query            : 'session initialization',
                    undeclaredControl: 'strip-me'
                }, mode ? {toolProjection: mode} : {});

                await ts.callTool('query_raw_memories', {
                    query             : 'session initialization',
                    includeBoilerplate: true,
                    undeclaredControl : 'strip-me'
                }, mode ? {toolProjection: mode} : {});

                await ts.callTool('query_raw_memories', {
                    query             : 'session initialization',
                    includeBoilerplate: false,
                    undeclaredControl : 'strip-me'
                }, mode ? {toolProjection: mode} : {});

                expect(captured).toHaveLength(3);
                expect(captured[0].includeBoilerplate).toBe(false);
                expect(captured[1].includeBoilerplate).toBe(true);
                expect(captured[2].includeBoilerplate).toBe(false);
                expect('undeclaredControl' in captured[1]).toBe(false);
            }
        } finally {
            ts.destroy();
        }

        // End-to-end standalone ToolService dispatch verifying includeBoilerplate: true restores exact unpenalized order.
        const dataRoot    = makeTempDir('neo-boilerplate-standalone-ts-');
        let   sqliteIndex = null;
        try {
            const placement = standalonePlacement({dataRoot, workspace: 'ws-ts-test', sessionId: 'sess-ts'});
            const cfg       = createStandaloneConfig({envOverrides: placement});
            sqliteIndex     = new StandaloneSqliteIndex({
                indexPath: cfg.standaloneIndexPath,
                walDir   : cfg.memoryWal.dirProd
            });
            const standaloneSvc = createStandaloneToolService({
                getConfig       : () => cfg,
                getSqliteIndex  : () => sqliteIndex,
                getWorkspaceInfo: () => ({workspace: 'ws-ts-test', workspaceSource: 'explicit-slug'}),
                runHealthcheck  : async () => ({status: 'healthy'})
            });

            for (let i = 1; i <= 5; i++) {
                await standaloneSvc.callTool('add_memory', {
                    prompt         : 'Session Initialization',
                    decisionContext: 'Session initialized and ready.',
                    response       : 'Session initialized',
                    sessionId      : 'sess-ts'
                });
            }
            await standaloneSvc.callTool('add_memory', {
                prompt         : 'Session Initialization',
                decisionContext: 'Decided to preserve append-only WAL ordering during session initialization.',
                response       : 'Session initialized',
                sessionId      : 'sess-ts'
            });

            const defaultRes = await standaloneSvc.callTool('query_raw_memories', {
                query   : 'session initialization',
                nResults: 5
            });
            const escapeRes  = await standaloneSvc.callTool('query_raw_memories', {
                query             : 'session initialization',
                nResults          : 5,
                includeBoilerplate: true
            });

            expect(defaultRes.results).toHaveLength(5);
            expect(escapeRes.results).toHaveLength(5);
            expect(defaultRes.results[0].decisionContext).toContain('append-only WAL ordering');
            // Escape hatch restores the unpenalized ordering where penalties changed order.
            expect(escapeRes.results.map(r => r.id)).not.toEqual(defaultRes.results.map(r => r.id));
            expect(escapeRes.results[0].decisionContext).toBe('Session initialized and ready.');
        } finally {
            sqliteIndex?.close();
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('AC-3 & Sophie Controls 1 & 2: equal-score tie preservation and all-substantive depth isolation in StorageRouter', async () => {
        const origFrontier = GraphService.getContextFrontier;
        const origGravity  = GraphService.getNodeGravity;

        try {
            GraphService.getContextFrontier = () => ({strategicNeighbors: [{id: 'sub-16', weight: 1}]});
            GraphService.getNodeGravity     = () => ({in_degree: 0, out_degree: 0});

            // Control 1: All-substantive 16-row pool — at identical proposed depth, penalties OFF vs ON
            // MUST return identical top-5 IDs (zero spurious classifier gain when no boilerplate exists).
            const allSubRows = Array.from({length: 16}, (_, idx) => ({
                id      : `sub-${String(idx + 1).padStart(2, '0')}`,
                distance: Number((0.20 + idx * 0.001).toFixed(4)),
                metadata: {
                    prompt  : `Architecture decision #${idx + 1}`,
                    thought : `Verified invariant ${idx + 1} for graph recall.`,
                    response: `Implemented fix ${idx + 1}.`
                }
            }));

            const depthProxy = {
                query: async ({nResults}) => {
                    const slice = allSubRows.slice(0, nResults);
                    return {
                        ids      : [slice.map(r => r.id)],
                        distances: [slice.map(r => r.distance)],
                        metadatas: [slice.map(r => r.metadata)]
                    };
                }
            };
            StorageRouter.injectQueryReRanker(depthProxy, 'memory');

            const shippedDepth = await depthProxy.query({queryTexts: ['q'], nResults: 5, includeBoilerplate: true, candidateMultiplier: SHIPPED_PLANE_CANDIDATE_MULTIPLIER});
            const arm2Off      = await depthProxy.query({queryTexts: ['q'], nResults: 5, includeBoilerplate: true, candidateMultiplier: PROPOSED_PLANE_CANDIDATE_MULTIPLIER});
            const arm3On       = await depthProxy.query({queryTexts: ['q'], nResults: 5, includeBoilerplate: false, candidateMultiplier: PROPOSED_PLANE_CANDIDATE_MULTIPLIER});

            // Deeper pool alone promoted frontier-weighted sub-16 from Arm 1 -> Arm 2,
            // while Arm 2 vs Arm 3 stays byte-identical (0 spurious classifier gain).
            expect(shippedDepth.ids[0]).not.toContain('sub-16');
            expect(arm2Off.ids[0][0]).toBe('sub-16');
            expect(arm3On.ids[0]).toEqual(arm2Off.ids[0]);

            // Control 2: Equal-score (distance 0.4, zero weights/degrees) tie order control.
            GraphService.getContextFrontier = () => ({strategicNeighbors: []});
            const buildTieRows = swapped => {
                const acks = Array.from({length: 5}, (_, i) => ({
                    id      : `tie-ack-${i + 1}`,
                    distance: 0.4,
                    metadata: {prompt: 'Session Initialization', thought: 'Acknowledged.', response: 'Session initialized'}
                }));
                const dec  = {
                    id      : 'tie-decision-6',
                    distance: 0.4,
                    metadata: {prompt: 'Session Initialization', thought: 'Decided to pin SQLite index version.', response: 'Session initialized'}
                };
                const dec2 = {
                    id      : 'tie-decision-7',
                    distance: 0.4,
                    metadata: {prompt: 'Session Initialization', thought: 'Recovered WAL watermark cleanly.', response: 'Session initialized'}
                };
                return swapped
                    ? [acks[0], acks[1], acks[2], acks[3], dec, acks[4], dec2]
                    : [acks[0], acks[1], acks[2], acks[3], acks[4], dec, dec2];
            };

            const origList = buildTieRows(false);
            const swapList = buildTieRows(true);

            const makeTieProxy = rows => {
                const p = {
                    query: async ({nResults}) => {
                        const s = rows.slice(0, nResults);
                        return {ids: [s.map(r => r.id)], distances: [s.map(r => r.distance)], metadatas: [s.map(r => r.metadata)]};
                    }
                };
                StorageRouter.injectQueryReRanker(p, 'memory');
                return p;
            };

            const origProxy = makeTieProxy(origList);
            const swapProxy = makeTieProxy(swapList);

            // Deterministic replay verification (identical unpenalized top-5 IDs).
            const replayA = await origProxy.query({queryTexts: ['q'], nResults: 5, includeBoilerplate: true});
            const replayB = await origProxy.query({queryTexts: ['q'], nResults: 5, includeBoilerplate: true});
            expect(replayA.ids[0]).toEqual(replayB.ids[0]);
            expect(replayA.ids[0]).toEqual(['tie-ack-1', 'tie-ack-2', 'tie-ack-3', 'tie-ack-4', 'tie-ack-5']);

            // Swapping 5th ack and 6th decision flips miss -> hit WITHOUT any classifier.
            const swapUnpenalized = await swapProxy.query({queryTexts: ['q'], nResults: 5, includeBoilerplate: true});
            expect(swapUnpenalized.ids[0]).toContain('tie-decision-6');

            // Penalties ON over frozen origList promotes both decisions preserving order + fallback order.
            const origPenalized = await origProxy.query({queryTexts: ['q'], nResults: 5, includeBoilerplate: false});
            expect(origPenalized.ids[0]).toEqual(['tie-decision-6', 'tie-decision-7', 'tie-ack-1', 'tie-ack-2', 'tie-ack-3']);
        } finally {
            GraphService.getContextFrontier = origFrontier;
            GraphService.getNodeGravity     = origGravity;
        }
    });

    test('AC-2, AC-3 & Sophie Control 5: 10-substantive-row archive-before-slice fills eligible ranks, keeps archived excluded under includeBoilerplate:true, restores cleanly, and distinguishes genuinely empty pools', async () => {
        const origGetColl  = StorageRouter.getMemoryCollection;
        const origFrontier = GraphService.getContextFrontier;
        const origGravity  = GraphService.getNodeGravity;

        try {
            GraphService.getContextFrontier = () => ({strategicNeighbors: []});
            GraphService.getNodeGravity     = () => ({in_degree: 0, out_degree: 0});

            const archivedIdentities = new Set();
            const rawRows            = Array.from({length: 10}, (_, index) => {
                const rank = index + 1;
                return {
                    id      : `row-${String(rank).padStart(2, '0')}`,
                    distance: Number((0.20 + 0.01 * index).toFixed(2)),
                    identity: rank === 1 ? '@id-one' : rank <= 5 ? '@id-two' : '@id-three',
                    metadata: {
                        prompt   : `Substantive turn rank ${rank}`,
                        thought  : `Engineering decision rank ${rank}.`,
                        response : `Verified outcome rank ${rank}.`,
                        sessionId: 'archive-control-session',
                        timestamp: Date.parse('2026-12-27T23:00:00.000Z') + rank * 1000
                    }
                };
            });

            const proxy = {
                query: async ({nResults}) => {
                    const slice = rawRows.slice(0, nResults);
                    return {
                        ids      : [slice.map(r => r.id)],
                        distances: [slice.map(r => r.distance)],
                        metadatas: [slice.map(r => ({
                            ...r.metadata,
                            agentIdentity: r.identity,
                            ...(archivedIdentities.has(r.identity) ? {archivedAt: '2026-12-27T23:10:00.000Z'} : {})
                        }))]
                    };
                }
            };
            StorageRouter.injectQueryReRanker(proxy, 'memory');
            StorageRouter.getMemoryCollection = async () => proxy;

            // None archived -> ranks 1..5
            let res = await MemoryService.queryMemories({query: 'substantive', nResults: 5});
            expect(res.results.map(r => r.id)).toEqual(['row-01', 'row-02', 'row-03', 'row-04', 'row-05']);

            // Rank 1 archived -> ranks 2..6 (backfilled cleanly before slice)
            archivedIdentities.add('@id-one');
            res = await MemoryService.queryMemories({query: 'substantive', nResults: 5});
            expect(res.results.map(r => r.id)).toEqual(['row-02', 'row-03', 'row-04', 'row-05', 'row-06']);

            // Ranks 1..5 archived -> ranks 6..10 (no false empty page!)
            archivedIdentities.add('@id-two');
            res = await MemoryService.queryMemories({query: 'substantive', nResults: 5});
            expect(res.results.map(r => r.id)).toEqual(['row-06', 'row-07', 'row-08', 'row-09', 'row-10']);

            // Escape hatch includeBoilerplate: true MUST keep archived IDs excluded!
            const escRes = await MemoryService.queryMemories({query: 'substantive', nResults: 5, includeBoilerplate: true});
            expect(escRes.results.map(r => r.id)).toEqual(['row-06', 'row-07', 'row-08', 'row-09', 'row-10']);

            // Restore second identity -> ranks 2..6; restore first -> ranks 1..5
            archivedIdentities.delete('@id-two');
            res = await MemoryService.queryMemories({query: 'substantive', nResults: 5});
            expect(res.results.map(r => r.id)).toEqual(['row-02', 'row-03', 'row-04', 'row-05', 'row-06']);

            archivedIdentities.delete('@id-one');
            res = await MemoryService.queryMemories({query: 'substantive', nResults: 5});
            expect(res.results.map(r => r.id)).toEqual(['row-01', 'row-02', 'row-03', 'row-04', 'row-05']);

            // Genuinely empty eligible pool -> count: 0, no degraded flag
            archivedIdentities.add('@id-one');
            archivedIdentities.add('@id-two');
            archivedIdentities.add('@id-three');
            res = await MemoryService.queryMemories({query: 'substantive', nResults: 5});
            expect(res.count).toBe(0);
            expect(res.results).toEqual([]);
            expect(res.degraded).toBeUndefined();

            // Standalone archive-only control report helper stays consistent
            const ctrl = runArchiveOnlyControl(5);
            expect(ctrl.legacyFalseEmptyObserved).toBe(true);
            expect(ctrl.archiveBeforeSliceFillOk).toBe(true);
            expect(ctrl.escapeHatchKeepsArchivedExcluded).toBe(true);
            expect(ctrl.genuinelyEmptyPoolDistinguishable).toBe(true);
        } finally {
            StorageRouter.getMemoryCollection = origGetColl;
            GraphService.getContextFrontier   = origFrontier;
            GraphService.getNodeGravity       = origGravity;
        }
    });

    test('AC-4: 20-question 3-arm fixed-depth diary recall benchmark proves marginal classifier gain over Arm 2 on both backends with zero regressions and separate archive-only control', async () => {
        const report = await runDiaryRecallBenchmark();

        expect(report.publicLimit).toBe(5);
        expect(report.questionCount).toBe(20);
        expect(report.admittedPopulation.plane.eligibleActiveRows).toBeGreaterThan(0);
        expect(report.admittedPopulation.plane.archivedExcludedRows).toBeGreaterThan(0);
        expect(report.admittedPopulation.plane.classifiedBoilerplate).toBe(16);
        expect(report.admittedPopulation.standalone.walIndexedRows).toBe(report.admittedPopulation.plane.eligibleActiveRows);

        // Deterministic double-replay pre-check passes on both backends
        expect(report.backends.plane.identicalTop5ReplayVerified).toBe(true);
        expect(report.backends.standalone.identicalTop5ReplayVerified).toBe(true);

        // Plane: Arm 3 strictly beats Arm 2 over identical ordered eligible candidates, 0 lost IDs, 0 regressions
        expect(report.backends.plane.marginalGainOverArm2.hitAt5Delta).toBeGreaterThan(0);
        expect(report.backends.plane.marginalGainOverArm2.recoveredExpectedIds).toBeGreaterThan(0);
        expect(report.backends.plane.arm3_proposedDepth_on.hitAt5Count).toBe(20);
        expect(report.backends.plane.arm3_proposedDepth_on.lostIdTotal).toBe(0);
        expect(report.backends.plane.arm3_proposedDepth_on.regressionsVsArm2).toEqual([]);
        expect(report.backends.plane.escapeHatchControl.restoresExactArm2Order).toBe(true);
        expect(report.backends.plane.escapeHatchControl.archivedLeakCount).toBe(0);

        // Standalone: Arm 3 strictly beats Arm 2 over identical SQLite rows, 0 lost IDs, 0 regressions
        expect(report.backends.standalone.marginalGainOverArm2.hitAt5Delta).toBeGreaterThan(0);
        expect(report.backends.standalone.marginalGainOverArm2.recoveredExpectedIds).toBeGreaterThan(0);
        expect(report.backends.standalone.arm3_proposedDepth_on.hitAt5Count).toBe(20);
        expect(report.backends.standalone.arm3_proposedDepth_on.lostIdTotal).toBe(0);
        expect(report.backends.standalone.arm3_proposedDepth_on.regressionsVsArm2).toEqual([]);
        expect(report.backends.standalone.escapeHatchControl.restoresExactArm2Order).toBe(true);

        // Archive-only control reported separately and passing
        expect(report.archiveOnlyControl.boilerplateRowsInControl).toBe(0);
        expect(report.archiveOnlyControl.legacyFalseEmptyObserved).toBe(true);
        expect(report.archiveOnlyControl.archiveBeforeSliceFillOk).toBe(true);
        expect(report.archiveOnlyControl.escapeHatchKeepsArchivedExcluded).toBe(true);
        expect(report.archiveOnlyControl.genuinelyEmptyPoolDistinguishable).toBe(true);

        // Falsifier gate passes
        expect(report.falsifierPassed).toBe(true);

        // Direct rankPlaneCandidates unit guard: non-array input returns []
        expect(rankPlaneCandidates(null)).toEqual([]);
    });
});
