import {setup} from '../../../setup.mjs';

const appName = 'RemDigestionTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                    from '@playwright/test';
import Neo                               from 'neo.mjs/src/Neo.mjs';
import * as core                         from 'neo.mjs/src/core/_export.mjs';
import fs                                from 'fs';
import os                                from 'os';
import path                              from 'path';
import {fileURLToPath}                   from 'url';
import {computeSessionTurnInputRevision} from '../../../../../ai/services/memory-core/helpers/turnDocumentText.mjs';
import {NL_ACTION_TELEMETRY_NODE_TYPE}   from '../../../../../ai/services/memory-core/helpers/nlActionTelemetryStore.mjs';
import {findSharedConfigMutations}       from '../../../../../ai/scripts/lint/check-aiconfig-test-mutation.mjs';
import {snapshotAiConfig}                from '../../ai/services/memory-core/util.mjs';
import {
    beginCorpusProjection,
    commitCorpusProjectionFacet,
    CORPUS_PROJECTION_FACETS,
    createCorpusProjectionReceipt
} from '../../../../../ai/services/graph/corpusProjectionContract.mjs';

const __filename = fileURLToPath(import.meta.url);

test.describe('Neo.brain.evolution.RemDigestion', () => {
    let aiConfig;
    let evolutionConfig;
    let restoreAiConfig;
    let restoreEvolutionConfig;
    let GraphService;
    let SystemLifecycleService;
    let RemDigestion;
    let MemorySessionIngestor;
    let SemanticGraphExtractor;
    let TopologyInferenceEngine;
    let StorageRouter;
    let OpenAiCompatible;
    let KBRecorderService;
    let logger;
    let originalGenerate;
    let originalAppendFile;
    let graphEdgeIdsBeforeTest;
    let graphNodeIdsBeforeTest;
    let   appendedContent = [];
    let   providerPrompt  = '';
    const freshVerifiedAt = new Date().toISOString();

    /**
     * @summary Seeds one Neural Link telemetry row as the graph node the digest now reads.
     *
     * **`args` and `result` are gone from the fixture because they are gone from the wire.** Since the
     * NL data relocation the recorder admits a bounded projection — `targets` — and raw arguments never
     * leave the host, so a fixture that still handed the reader an `args` blob would be testing a parse
     * step that no longer exists. Stating the targets directly is also more honest about what the digest
     * actually consumes.
     *
     * Seeded through `GraphService` rather than `admitNlActions`, deliberately: these arms are about the
     * DIGEST's judgment — which tools may mint evidence, which success rates qualify — and the
     * writer↔reader agreement is proven end to end in `nlRelocationComposition.spec.mjs`. Going through
     * the admission path here would also force UUID sequence ids and cost every arm its readable name.
     * @param {Object} options
     */
    function insertNlActionTelemetryRow({
        id,
        sequenceId,
        timestamp,
        tool = 'create_component',
        targets = {},
        success = 1
    }) {
        GraphService.upsertNode({
            id        : `${NL_ACTION_TELEMETRY_NODE_TYPE}:${id}`,
            type      : NL_ACTION_TELEMETRY_NODE_TYPE,
            name      : tool,
            updatedAt : timestamp,
            properties: {
                sequenceId,
                sessionId : 'nl-action-digest-test',
                timestamp,
                tool,
                success   : Boolean(success),
                durationMs: 12,
                appName   : 'RemDigestionTest',
                targets   : {
                    classNames  : targets.classNames   ?? [],
                    componentIds: targets.componentIds ?? []
                },
                // The same shared disposition `admitNlActions` stamps. `upsertNode` scopes a row to the
                // writing tenant otherwise, and the digest reads only what was deliberately shared — so a
                // fixture missing this declares a PRIVATE row and the digest correctly refuses to see it.
                // Omitting it here made two arms report zero qualifying sequences, which is the isolation
                // boundary working rather than the digest breaking.
                visibility: 'team'
            }
        });
    }

    /**
     * @summary Removes only graph rows created by the current test, preserving process-lifetime system roots.
     * @returns {void}
     */
    function cleanupGraphFixtures() {
        if (!GraphService.db) return;

        const nodeIds = GraphService.db.nodes.items
            .map(node => node.id)
            .filter(id => !graphNodeIdsBeforeTest.has(id));

        GraphService.removeNodes(nodeIds);

        GraphService.db.edges.items
            .map(edge => edge.id)
            .filter(id => id && !graphEdgeIdsBeforeTest.has(id))
            .forEach(id => GraphService.db.removeEdge(id));
    }

    test.beforeAll(async () => {
        aiConfig = (await import('../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        evolutionConfig = (await import('../../../../../src/evolution/config.template.mjs')).default;

        GraphService = (await import('../../../../../ai/services/memory-core/GraphService.mjs')).default;
        RemDigestion = (await import('../../../../../src/evolution/createRemDigestion.mjs')).createRemDigestion();
        MemorySessionIngestor = (await import('../../../../../ai/services/ingestion/MemorySessionIngestor.mjs')).default;
        SemanticGraphExtractor = (await import('../../../../../ai/services/graph/SemanticGraphExtractor.mjs')).default;
        TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;
        StorageRouter = (await import('../../../../../ai/services/memory-core/managers/StorageRouter.mjs')).default;
        OpenAiCompatible       = (await import('../../../../../ai/provider/OpenAiCompatible.mjs')).default;
        SystemLifecycleService = (await import('../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
        KBRecorderService      = (await import('../../../../../ai/services/knowledge-base/KBRecorderService.mjs')).default;
        logger                 = (await import('../../../../../ai/mcp/server/memory-core/logger.mjs')).default;

        if (!SystemLifecycleService._initPromise) { await SystemLifecycleService.initAsync(); } else { await SystemLifecycleService.ready(); }
        await KBRecorderService.ready();

        // Monkey patch OpenAiCompatible
        originalGenerate = OpenAiCompatible.prototype.generate;
        OpenAiCompatible.prototype.generate = async function(prompt) {
            providerPrompt = prompt;
            return {
                content: JSON.stringify({
                    action : "alert",
                    message: "- **[Codebase Gap]** Node `ButtonFeature`: Mock Gap detected."
                })
            };
        };

        // Monkey patch fs.writeFileSync
        originalAppendFile = fs.writeFileSync;
        fs.writeFileSync = function(filePath, data, options) {
            if (filePath === aiConfig.handoffFilePath) {
                appendedContent.push({ filePath, data });
            } else {
                return originalAppendFile(filePath, data, options);
            }
        };
    });

    test.beforeEach(async () => {
        appendedContent        = [];
        providerPrompt         = [];
        restoreAiConfig        = snapshotAiConfig(aiConfig);
        restoreEvolutionConfig = snapshotAiConfig(evolutionConfig);

        if (GraphService.db) {
            graphNodeIdsBeforeTest = new Set(GraphService.db.nodes.items.map(node => node.id));
            graphEdgeIdsBeforeTest = new Set(GraphService.db.edges.items.map(edge => edge.id));

        }

        if (KBRecorderService?.db) {
            KBRecorderService.db.exec('DELETE FROM kb_query_log; DELETE FROM kb_query_faqs;');
        }
    });

    test.afterEach(async () => {
        restoreEvolutionConfig?.();
        restoreAiConfig?.();
        // Telemetry rows are ordinary graph nodes now, so the fixture cleanup that already removes every
        // node this test created removes them too — the bespoke table create/delete/restore dance the
        // old `nl_action_log` fixture needed is simply gone.
        cleanupGraphFixtures();
    });

    test.afterAll(async () => {
        if (KBRecorderService?.db) {
            KBRecorderService.db.exec('DELETE FROM kb_query_log; DELETE FROM kb_query_faqs;');
        }

        if (fs.existsSync(aiConfig.handoffFilePath)) {
            try { fs.unlinkSync(aiConfig.handoffFilePath); } catch (e) {}
        }

        // Restore patches
        if (originalGenerate)   OpenAiCompatible.prototype.generate = originalGenerate;
        if (originalAppendFile) fs.writeFileSync = originalAppendFile;
    });

    test('should extract Graph nodes and flag deterministic capability gaps without mutating physical files', async () => {
        // 1. Manually populate SQLite graph with mocked FileSystem state
        GraphService.upsertNode({
            id         : 'mock-file-1',
            type       : 'FILE',
            name       : 'Button.mjs',
            description: 'Mock button class',
            properties : {path: 'src/button/Button.mjs'}
        });

        const payload = {
            session_artifact: {
                graph: {
                    nodes: [{
                        id              : 'node-feature-1',
                        type            : 'CLASS', // Changed from CONCEPT to bypass filter
                        name            : 'ButtonFeature',
                        description     : 'A newly formulated architectural concept.',
                        confidence      : 0.9,
                        logical_layer   : 'UI Components',
                        stability       : 'EXPERIMENTAL',
                        gravity_well    : true,
                        strategic_weight: 0.85,
                        tags            : ['Frontend', 'button'],
                        _resolvedId     : 'mock-file-1'
                    }],
                    edges: []
                }
            }
        };

        const session = {
            meta: {sessionId: 'playwright-test-session'}
        };

        // Suppress QueryService dynamic import execution during this deterministic test
        const originalImport = global.import;
        // 3. Trigger session-scoped TEST_GAP inference after the cycle-scope split.
        await RemDigestion.inferTestGapsFromSession(payload);

        // Validate gaps are stored on the node correctly
        const updatedNode = GraphService.db.nodes.get('mock-file-1');
        expect(updatedNode.properties.capabilityGap).toBeDefined();
        // It should identify test gaps for structural gaps
        expect(updatedNode.properties.capabilityGap).toContain('[TEST_GAP]');
    });

    test('equal structural evidence yields the same test-gap outcome at any self-confidence', async () => {
        const nodes = [0.1, 0.9, undefined].map((confidence, index) => {
            const node = {id: `confidence-invariant-${index}`, type: 'CLASS', name: 'ConfidenceInvariant',
                ...(confidence === undefined ? {} : {confidence})};
            GraphService.upsertNode({...node, properties: {}});
            return node
        });
        const payload = {session_artifact: {graph: {nodes, edges: []}}};

        await RemDigestion.inferTestGapsFromSession(payload);

        const gaps = nodes.map(node => GraphService.db.nodes.get(node.id).properties.capabilityGap);
        expect(gaps[0]).toContain('[TEST_GAP]');
        expect(gaps).toEqual([gaps[0], gaps[0], gaps[0]]);

        GraphService.upsertNode({id: 'confidence-invariant-test-file', type: 'FILE', name: 'ConfidenceInvariant.spec.mjs',
            properties: {path: 'test/playwright/unit/ConfidenceInvariant.spec.mjs'}});
        await RemDigestion.inferTestGapsFromSession(payload);

        for (const node of nodes) {
            expect(GraphService.db.nodes.get(node.id).properties.capabilityGap).toBeUndefined();
            expect(GraphService.db.edges.items.some(edge =>
                edge.source === 'confidence-invariant-test-file' && edge.target === node.id && edge.type === 'VALIDATES')).toBe(true)
        }
    });

    test('inferTestGapsFromSession links matching test files via VALIDATES edges (#9906)', async () => {
        GraphService.upsertNode({
            id        : 'covered-class',
            type      : 'CLASS',
            name      : 'ButtonFeature',
            properties: {}
        });
        GraphService.upsertNode({
            id        : 'test-file-button-feature',
            type      : 'FILE',
            name      : 'ButtonFeature.spec.mjs',
            properties: {path: 'test/playwright/unit/button/ButtonFeature.spec.mjs'}
        });

        const payload = {
            session_artifact: {
                graph: {
                    nodes: [{
                        id        : 'covered-class',
                        type      : 'CLASS',
                        name      : 'ButtonFeature',
                        confidence: 0.9
                    }],
                    edges: []
                }
            }
        };

        await RemDigestion.inferTestGapsFromSession(payload);

        const coveredNode = GraphService.db.nodes.get('covered-class');
        const edge        = GraphService.db.edges.items.find(e =>
            e.source === 'test-file-button-feature' &&
            e.target === 'covered-class' &&
            e.type === 'VALIDATES'
        );

        expect(coveredNode.properties.capabilityGap).toBeUndefined();
        expect(edge).toBeTruthy();
        expect(edge.properties.evidenceKind).toBe('permanent-test-file');
        expect(edge.properties.evidencePath).toBe('test/playwright/unit/button/ButtonFeature.spec.mjs');
        expect(edge.properties.inferredBy).toBe('GapInferenceEngine.inferTestGapsFromSession');
        expect(edge.properties.validatedNodeName).toBe('ButtonFeature');
        expect(edge.properties.validatedNodeType).toBe('CLASS');
    });

    test('inferTestGapsFromSession does not link sibling token matches via VALIDATES edges (#12639)', async () => {
        GraphService.upsertNode({
            id        : 'button-feature-class',
            type      : 'CLASS',
            name      : 'ButtonFeature',
            properties: {}
        });
        GraphService.upsertNode({
            id        : 'button-store-class',
            type      : 'CLASS',
            name      : 'ButtonStore',
            properties: {}
        });
        GraphService.upsertNode({
            id        : 'test-file-button-store',
            type      : 'FILE',
            name      : 'ButtonStore.spec.mjs',
            properties: {path: 'test/playwright/unit/button/ButtonStore.spec.mjs'}
        });

        const payload = {
            session_artifact: {
                graph: {
                    nodes: [{
                        id        : 'button-feature-class',
                        type      : 'CLASS',
                        name      : 'ButtonFeature',
                        confidence: 0.9
                    }, {
                        id        : 'button-store-class',
                        type      : 'CLASS',
                        name      : 'ButtonStore',
                        confidence: 0.9
                    }],
                    edges: []
                }
            }
        };

        await RemDigestion.inferTestGapsFromSession(payload);

        const
            featureNode = GraphService.db.nodes.get('button-feature-class'),
            storeNode   = GraphService.db.nodes.get('button-store-class'),
            featureEdge = GraphService.db.edges.items.find(e =>
                e.source === 'test-file-button-store' &&
                e.target === 'button-feature-class' &&
                e.type === 'VALIDATES'
            ),
            storeEdge = GraphService.db.edges.items.find(e =>
                e.source === 'test-file-button-store' &&
                e.target === 'button-store-class' &&
                e.type === 'VALIDATES'
            );

        expect(featureNode.properties.capabilityGap).toContain('[TEST_GAP]');
        expect(featureEdge).toBeUndefined();
        expect(storeNode.properties.capabilityGap).toBeUndefined();
        expect(storeEdge).toBeTruthy();
    });

    test('executeNLActionDigest adds weak NL action VALIDATES evidence without erasing TEST_GAP (#9890)', async () => {
        GraphService.upsertNode({
            id        : 'class-neo-button-base',
            type      : 'CLASS',
            name      : 'Neo.button.Base',
            properties: {
                name         : 'Neo.button.Base',
                capabilityGap: JSON.stringify([
                    "[TEST_GAP] Structural node 'Neo.button.Base' lacks permanent Playwright coverage."
                ])
            }
        });

        const baseTimestamp = Date.now() - 5000;
        for (let i = 0; i < 4; i++) {
            insertNlActionTelemetryRow({
                id        : `nl-success-${i}`,
                sequenceId: 'seq-weak-evidence',
                timestamp : baseTimestamp + i,
                targets   : {classNames: ['Neo.button.Base'], componentIds: ['button-instance-1']}
            });
        }
        insertNlActionTelemetryRow({
            id        : 'nl-failure-0',
            sequenceId: 'seq-weak-evidence',
            timestamp : baseTimestamp + 10,
            targets   : {classNames: ['Neo.button.Base'], componentIds: ['button-instance-1']},
            success   : 0
        });

        const result = await RemDigestion.executeNLActionDigest();

        const
            classNode    = GraphService.db.nodes.get('class-neo-button-base'),
            sequenceNode = GraphService.db.nodes.get('nl-action-sequence:seq-weak-evidence'),
            edge         = GraphService.db.edges.items.find(item =>
                item.source === 'nl-action-sequence:seq-weak-evidence' &&
                item.target === 'class-neo-button-base' &&
                item.type === 'VALIDATES'
            );

        expect(result.status).toBe('completed');
        expect(result.sequencesRead).toBe(1);
        expect(result.qualifyingSequences).toBe(1);
        expect(result.linkedEdges).toBe(1);
        expect(result.downgradedGaps).toBe(1);

        expect(sequenceNode).toBeTruthy();
        expect(sequenceNode.label).toBe('NL_ACTION_SEQUENCE');
        expect(sequenceNode.properties.successRate).toBe(0.8);
        expect(sequenceNode.properties.weakEvidence).toBe(true);

        expect(edge).toBeTruthy();
        expect(edge.properties.evidenceKind).toBe('neural-link-action-sequence');
        expect(edge.properties.weakEvidence).toBe(true);
        expect(edge.properties.weight).toBe(0.35);
        expect(edge.properties.successRate).toBe(0.8);
        expect(edge.properties.validationStrength).toBe('weak-runtime-interaction');
        expect(edge.properties.inferredBy).toBe('GapInferenceEngine.inferNlActionDigest');

        expect(classNode.properties.capabilityGap).toContain('[TEST_GAP]');
        expect(classNode.properties.capabilityGap).toContain('[NL_ACTION_WEAK_EVIDENCE]');
        expect(classNode.properties.nlActionEvidence).toEqual(expect.arrayContaining([
            expect.objectContaining({
                sequenceId  : 'seq-weak-evidence',
                successRate : 0.8,
                weakEvidence: true,
                evidenceKind: 'neural-link-action-sequence'
            })
        ]));
    });

    test('executeNLActionDigest ignores sequences below the success threshold (#9890)', async () => {
        GraphService.upsertNode({
            id        : 'class-low-success',
            type      : 'CLASS',
            name      : 'Neo.grid.Container',
            properties: {
                name         : 'Neo.grid.Container',
                capabilityGap: JSON.stringify([
                    "[TEST_GAP] Structural node 'Neo.grid.Container' lacks permanent Playwright coverage."
                ])
            }
        });

        const baseTimestamp = Date.now() - 5000;
        for (let i = 0; i < 3; i++) {
            insertNlActionTelemetryRow({
                id        : `low-success-${i}`,
                sequenceId: 'seq-low-success',
                timestamp : baseTimestamp + i,
                targets   : {classNames: ['Neo.grid.Container']}
            });
        }
        for (let i = 0; i < 2; i++) {
            insertNlActionTelemetryRow({
                id        : `low-failure-${i}`,
                sequenceId: 'seq-low-success',
                timestamp : baseTimestamp + 10 + i,
                targets   : {classNames: ['Neo.grid.Container']},
                success   : 0
            });
        }

        const result = await RemDigestion.executeNLActionDigest();

        const
            classNode = GraphService.db.nodes.get('class-low-success'),
            edge      = GraphService.db.edges.items.find(item =>
                item.source === 'nl-action-sequence:seq-low-success' &&
                item.target === 'class-low-success' &&
                item.type === 'VALIDATES'
            );

        expect(result.status).toBe('completed');
        expect(result.sequencesRead).toBe(1);
        expect(result.qualifyingSequences).toBe(0);
        expect(result.linkedEdges).toBe(0);
        expect(result.downgradedGaps).toBe(0);
        expect(edge).toBeUndefined();
        expect(classNode.properties.capabilityGap).toContain('[TEST_GAP]');
        expect(classNode.properties.capabilityGap).not.toContain('[NL_ACTION_WEAK_EVIDENCE]');
    });

    test('executeNLActionDigest degrades cleanly when no telemetry has been admitted (#9890)', async () => {
        // The old shape of this arm dropped the `nl_action_log` TABLE and asserted a `skipped` verdict.
        // There is no table to drop any more: telemetry is graph nodes, and the graph always exists. The
        // property worth keeping is the one that always mattered — a seat with action logging off must
        // leave the digest quiet rather than erroring — so the clean answer is now a completed pass over
        // nothing, which is what an empty node set legitimately means.
        const result = await RemDigestion.executeNLActionDigest();

        expect(result.status).toBe('completed');
        expect(result.rowsRead).toBe(0);
        expect(result.sequencesRead).toBe(0);
        expect(result.qualifyingSequences).toBe(0);
        expect(result.linkedEdges).toBe(0);
    });

    test('executeNLActionDigest ignores read-tool args and nested result payload targets (#9890)', async () => {
        GraphService.upsertNode({
            id        : 'class-targeted-action',
            type      : 'CLASS',
            name      : 'Neo.button.TargetedAction',
            properties: {
                name         : 'Neo.button.TargetedAction',
                capabilityGap: JSON.stringify([
                    "[TEST_GAP] Structural node 'Neo.button.TargetedAction' lacks permanent Playwright coverage."
                ])
            }
        });
        GraphService.upsertNode({
            id        : 'class-result-only',
            type      : 'CLASS',
            name      : 'Neo.panel.ResultOnly',
            properties: {
                name         : 'Neo.panel.ResultOnly',
                capabilityGap: JSON.stringify([
                    "[TEST_GAP] Structural node 'Neo.panel.ResultOnly' lacks permanent Playwright coverage."
                ])
            }
        });

        // `Neo.panel.ResultOnly` reached this fixture through a tool RESULT, and results no longer cross
        // the wire at all — so the over-harvest it guarded against is now impossible by construction, and
        // the class is seeded here only to prove it still never becomes a target. What remains testable,
        // and what this arm now pins, is the READ-TOOL gate: `get_component_tree` names real targets in
        // its arguments, and a read tool must still mint no evidence from them.
        insertNlActionTelemetryRow({
            id        : 'result-overharvest-regression',
            sequenceId: 'seq-result-overharvest',
            timestamp : Date.now() - 5000,
            tool      : 'get_component_tree',
            targets   : {
                classNames  : ['Neo.button.TargetedAction'],
                componentIds: ['result-only-component']
            }
        });

        const result = await RemDigestion.executeNLActionDigest();

        const
            targetEdge = GraphService.db.edges.items.find(item =>
                item.source === 'nl-action-sequence:seq-result-overharvest' &&
                item.target === 'class-targeted-action' &&
                item.type === 'VALIDATES'
            ),
            resultOnlyEdge = GraphService.db.edges.items.find(item =>
                item.source === 'nl-action-sequence:seq-result-overharvest' &&
                item.target === 'class-result-only' &&
                item.type === 'VALIDATES'
            ),
            targetNode     = GraphService.db.nodes.get('class-targeted-action'),
            resultOnlyNode = GraphService.db.nodes.get('class-result-only');

        expect(result.qualifyingSequences).toBe(0);
        expect(result.targetMatches).toBe(0);
        expect(targetEdge).toBeUndefined();
        expect(resultOnlyEdge).toBeUndefined();
        expect(targetNode.properties.capabilityGap).toContain('[TEST_GAP]');
        expect(targetNode.properties.capabilityGap).not.toContain('[NL_ACTION_WEAK_EVIDENCE]');
        expect(resultOnlyNode.properties.capabilityGap).toContain('[TEST_GAP]');
        expect(resultOnlyNode.properties.capabilityGap).not.toContain('[NL_ACTION_WEAK_EVIDENCE]');
    });

    test('executeNLActionDigest recomputes stale weak-evidence annotations (#9890)', async () => {
        GraphService.upsertNode({
            id        : 'class-stale-nl-evidence',
            type      : 'CLASS',
            name      : 'Neo.panel.StaleEvidence',
            properties: {
                name         : 'Neo.panel.StaleEvidence',
                capabilityGap: JSON.stringify([
                    "[TEST_GAP] Structural node 'Neo.panel.StaleEvidence' lacks permanent Playwright coverage. [NL_ACTION_WEAK_EVIDENCE] Old sequence evidence."
                ]),
                nlActionEvidence: [{sequenceId: 'old-seq'}]
            }
        });

        const result    = await RemDigestion.executeNLActionDigest();
        const classNode = GraphService.db.nodes.get('class-stale-nl-evidence');

        expect(result.resetWeakEvidenceAnnotations).toBe(1);
        expect(result.qualifyingSequences).toBe(0);
        expect(classNode.properties.capabilityGap).toContain('[TEST_GAP]');
        expect(classNode.properties.capabilityGap).not.toContain('[NL_ACTION_WEAK_EVIDENCE]');
        expect(classNode.properties.nlActionEvidence).toEqual([]);
    });

    test('findUndigestedSessions fails loud when remSleepBatchLimit is malformed in the imported config', async () => {
        snapshotAiConfig(evolutionConfig, {
            remSleepBatchLimit: Number.NaN
        });

        await expect(RemDigestion.findUndigestedSessions()).rejects.toThrow(/Required EvolutionConfig leaf "remSleepBatchLimit"/);
    });

    test('findUndigestedSessions mixes a fresh reserve with the aged Chroma tail (#13697)', async () => {
        const original = {
            sessionsCollection: RemDigestion.sessionsCollection
        };

        const rows = [
            {id: 'fresh-5', document: 'fresh 5', meta: {sessionId: 'fresh-5', timestamp: 5000}},
            {id: 'fresh-4', document: 'fresh 4', meta: {sessionId: 'fresh-4', timestamp: 4000}},
            {id: 'fresh-3', document: 'fresh 3', meta: {sessionId: 'fresh-3', timestamp: 3000}},
            {id: 'fresh-2', document: 'fresh 2', meta: {sessionId: 'fresh-2', timestamp: 2000}},
            {id: 'fresh-1', document: 'fresh 1', meta: {sessionId: 'fresh-1', timestamp: 1000}},
            {id: 'digested-old', document: 'digested', meta: {sessionId: 'digested-old', timestamp: 5, graphDigested: 'true'}},
            {id: 'old-3', document: 'old 3', meta: {sessionId: 'old-3', timestamp: 30}},
            {id: 'old-2', document: 'old 2', meta: {sessionId: 'old-2', timestamp: 20}},
            {id: 'old-1', document: 'old 1', meta: {sessionId: 'old-1', timestamp: 10}},
            {id: 'mid', document: 'mid', meta: {sessionId: 'mid', timestamp: 500}}
        ];
        const calls = [];

        snapshotAiConfig(evolutionConfig, {
            sessionScanPageLimit: 6,
            remSleepBatchLimit  : 4
        });
        RemDigestion.sessionsCollection  = {
            async count() {
                return rows.length
            },
            async get({include, limit, offset = 0}) {
                calls.push({include, limit, offset});
                const page = rows.slice(offset, offset + limit);
                return {
                    ids      : page.map(row => row.id),
                    documents: page.map(row => row.document),
                    metadatas: page.map(row => row.meta)
                }
            }
        };

        try {
            const result = await RemDigestion.findUndigestedSessions();

            expect(calls).toEqual([
                {include: ['metadatas', 'documents'], limit: 6, offset: 0},
                {include: ['metadatas', 'documents'], limit: 6, offset: 4}
            ]);
            expect(result.map(row => row.id)).toEqual(['fresh-5', 'fresh-4', 'old-1', 'old-2']);
            expect(result.map(row => row.meta.sessionId)).toEqual(['fresh-5', 'fresh-4', 'old-1', 'old-2']);
        } finally {
            RemDigestion.sessionsCollection = original.sessionsCollection;
        }
    });

    test('should detect GUIDE_GAP via concept-graph edge traversal (no LLM verification)', async () => {
        // Capability-gap rewrite: replaces the pre-refactor regex + LLM Boolean verification path with
        // deterministic outbound-EXPLAINED_BY edge traversal. Two CONCEPT nodes planted in the
        // graph — one with EXPLAINED_BY (covered), one without (gap). Both above the tier-1
        // weight threshold (0.8) so threshold-filtering isn't what drives the asymmetry.

        // Concept 1: tier-1, unique, covered via EXPLAINED_BY — should NOT gap
        GraphService.upsertNode({
            id        : 'concept-covered',
            type      : 'CONCEPT',
            name      : 'Threading',
            properties: {name: 'Threading', tier: 1, uniqueToNeo: true, verifiedAt: freshVerifiedAt, weight: 1.0}
        });

        // Concept 2: tier-1, unique, NO EXPLAINED_BY — should gap
        GraphService.upsertNode({
            id        : 'concept-missing-guide',
            type      : 'CONCEPT',
            name      : 'RogueConcept',
            properties: {name: 'RogueConcept', tier: 1, uniqueToNeo: true, verifiedAt: freshVerifiedAt, weight: 1.3}
        });

        // Seed target stub nodes (SQLite FK constraint on edges.target → nodes.id) then the edges.
        // The "covered" concept needs EXPLAINED_BY (no guide gap), EXEMPLIFIED_BY (no example gap),
        // AND IMPLEMENTED_BY (no orphan gap) — otherwise it'd correctly emit one of
        // those signals instead of being fully covered.
        GraphService.upsertNode({
            id        : 'file:learn/guides/Threading.md',
            type      : 'FILE',
            name      : 'file:learn/guides/Threading.md',
            properties: {isConceptEdgeStub: true}
        });
        GraphService.upsertNode({
            id        : 'file:examples/threading/demo.mjs',
            type      : 'FILE',
            name      : 'file:examples/threading/demo.mjs',
            properties: {isConceptEdgeStub: true}
        });
        GraphService.upsertNode({
            id        : 'file:src/worker/Manager.mjs',
            type      : 'FILE',
            name      : 'file:src/worker/Manager.mjs',
            properties: {isConceptEdgeStub: true}
        });
        GraphService.db.addEdge({
            source: 'concept-covered',
            target: 'file:learn/guides/Threading.md',
            type  : 'EXPLAINED_BY'
        });
        GraphService.db.addEdge({
            source: 'concept-covered',
            target: 'file:examples/threading/demo.mjs',
            type  : 'EXEMPLIFIED_BY'
        });
        GraphService.db.addEdge({
            source: 'concept-covered',
            target: 'file:src/worker/Manager.mjs',
            type  : 'IMPLEMENTED_BY'
        });

        // Concept-graph pass is session-independent and hoisted to cycle-scope.
        await RemDigestion.inferConceptGraphGaps();

        const covered      = GraphService.db.nodes.get('concept-covered');
        const missingGuide = GraphService.db.nodes.get('concept-missing-guide');

        expect(covered.properties.capabilityGap).toBeUndefined();

        expect(missingGuide.properties.capabilityGap).toBeDefined();
        expect(missingGuide.properties.capabilityGap).toContain('[GUIDE_GAP]');
        expect(missingGuide.properties.capabilityGap).toContain('RogueConcept');
        expect(missingGuide.properties.capabilityGap).toContain('EXPLAINED_BY');
        expect(missingGuide.properties.lastGapCheck).toBeGreaterThan(0);
    });

    test('should persist exact CONCEPT_PROJECTION_INTEGRITY evidence for rejected ontology rows (#15125)', async () => {
        const
            reason    = 'target file does not exist: src/missing/ProjectionTarget.mjs',
            sourceRow = '{"source":"concept-projection-integrity","target":"file:src/missing/ProjectionTarget.mjs","type":"IMPLEMENTED_BY"}',
            expected  = [
                `[CONCEPT_PROJECTION_INTEGRITY] The CONCEPT 'Projection Integrity Fixture' has a rejected ontology row (MISSING_FILE): ${reason} Source row: ${sourceRow}`
            ];

        GraphService.upsertNode({
            id        : 'concept-projection-integrity',
            type      : 'CONCEPT',
            name      : 'Projection Integrity Fixture',
            properties: {
                conceptProjectionIntegrityFindings: [{code: 'MISSING_FILE', reason, sourceRow}],
                name                              : 'Projection Integrity Fixture',
                tier                              : 3,
                uniqueToNeo                       : false,
                validated                         : false,
                verifiedAt                        : freshVerifiedAt,
                weight                            : 0.3
            }
        });

        await RemDigestion.inferConceptGraphGaps();

        const
            row        = GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get('concept-projection-integrity'),
            persisted  = JSON.parse(row.data),
            storedGaps = JSON.parse(persisted.properties.capabilityGap);

        expect(storedGaps).toEqual(expected);
        expect(persisted.properties.lastGapCheck).toBeGreaterThan(0);
    });

    test('should emit KB_DEMAND_GAP for repeated uncovered Agent FAQ demand (#10081)', async () => {
        const originalListAgentFaqs = KBRecorderService.listAgentFaqs;

        KBRecorderService.listAgentFaqs = () => ({
            faqs: [{
                clusterId             : 'kb-demand-cluster',
                canonicalQuery        : 'How should agents use ask_knowledge_base?',
                count                 : 3,
                relatedConceptIds     : ['concept-kb-demand'],
                hasStrongGuideCoverage: false
            }]
        });

        try {
            GraphService.upsertNode({
                id        : 'concept-kb-demand',
                type      : 'CONCEPT',
                name      : 'Knowledge Base Demand',
                properties: {
                    name       : 'Knowledge Base Demand',
                    tier       : 3,
                    uniqueToNeo: false,
                    verifiedAt : freshVerifiedAt,
                    weight     : 0.3
                }
            });

            await RemDigestion.inferConceptGraphGaps();

            const node = GraphService.db.nodes.get('concept-kb-demand');

            expect(node.properties.capabilityGap).toContain('[KB_DEMAND_GAP]');
            expect(node.properties.capabilityGap).toContain('How should agents use ask_knowledge_base?');
            expect(node.properties.capabilityGap).not.toContain('[GUIDE_GAP]');
        } finally {
            KBRecorderService.listAgentFaqs = originalListAgentFaqs;
        }
    });

    test('should detect EXAMPLE_GAP for concepts documented but lacking worked examples', async () => {
        // New signal: EXPLAINED_BY edge present, EXEMPLIFIED_BY edge absent.
        // Lower-severity than a missing guide; surfaced in a separate handoff section.
        GraphService.upsertNode({
            id        : 'concept-no-example',
            type      : 'CONCEPT',
            name      : 'Reactivity',
            properties: {name: 'Reactivity', tier: 1, uniqueToNeo: true, verifiedAt: freshVerifiedAt, weight: 1.0}
        });

        GraphService.upsertNode({
            id        : 'file:learn/guides/Reactivity.md',
            type      : 'FILE',
            name      : 'file:learn/guides/Reactivity.md',
            properties: {isConceptEdgeStub: true}
        });
        GraphService.db.addEdge({
            source: 'concept-no-example',
            target: 'file:learn/guides/Reactivity.md',
            type  : 'EXPLAINED_BY'
        });

        await RemDigestion.inferConceptGraphGaps();

        const node = GraphService.db.nodes.get('concept-no-example');

        expect(node.properties.capabilityGap).toBeDefined();
        expect(node.properties.capabilityGap).toContain('[EXAMPLE_GAP]');
        expect(node.properties.capabilityGap).toContain('Reactivity');
        expect(node.properties.capabilityGap).not.toContain('[GUIDE_GAP]');
    });

    test('should skip low-weight concepts even when lacking EXPLAINED_BY', async () => {
        // Weight threshold (0.8) prevents flooding the handoff with tier-3 noise. A tier-3 concept
        // with no uniqueness and no coverage deficit yet scores below 0.8 → no gap emitted.
        GraphService.upsertNode({
            id        : 'concept-low-weight',
            type      : 'CONCEPT',
            name      : 'MinorHelper',
            properties: {name: 'MinorHelper', tier: 3, uniqueToNeo: false, verifiedAt: freshVerifiedAt, weight: 0.3}
        });

        await RemDigestion.inferConceptGraphGaps();

        const node = GraphService.db.nodes.get('concept-low-weight');

        expect(node.properties?.capabilityGap).toBeUndefined();
    });

    test('threshold override via aiConfig.data.guideGapWeightThreshold changes emission behavior (#10086)', async () => {
        // The weight gate lives in config (not a file-local constant). Verifying that
        // GapInferenceEngine reads the live config value means curators can tune the handoff
        // silence level without code changes — the stated goal of the config-lift.

        // Plant a concept whose weight (0.5) is BELOW the default 0.8 — normally no gap emitted.
        GraphService.upsertNode({
            id        : 'concept-mid-weight',
            type      : 'CONCEPT',
            name      : 'MidWeight',
            properties: {name: 'MidWeight', tier: 2, uniqueToNeo: false, verifiedAt: freshVerifiedAt, weight: 0.5}
        });

        // Override the threshold below the concept's weight. The same concept must now pass
        // the gate and emit gaps through the same branch logic — proving the config is
        // actually consulted at gate time, not captured at module load.
        snapshotAiConfig(aiConfig, {
            guideGapWeightThreshold: 0.3
        });

        await RemDigestion.inferConceptGraphGaps();

        const node = GraphService.db.nodes.get('concept-mid-weight');
        expect(node.properties.capabilityGap).toBeDefined();
        expect(node.properties.capabilityGap).toContain('[GUIDE_GAP]');
        expect(node.properties.capabilityGap).toContain('[ORPHAN_CONCEPT]');
    });

    test('should detect ORPHAN_CONCEPT for concepts with no IMPLEMENTED_BY edge (#10087)', async () => {
        // Concepts without source-code anchoring emit `[ORPHAN_CONCEPT]` via the durable
        // `capabilityGap` channel rather than the deprecated per-orphan `logger.warn` in
        // `ConceptIngestor`. Shares the same `GUIDE_GAP_WEIGHT_THRESHOLD` weight gate as
        // `[GUIDE_GAP]` / `[EXAMPLE_GAP]` so low-priority concepts don't flood the handoff.

        // Concept A: fully wired (EXPLAINED_BY + EXEMPLIFIED_BY + IMPLEMENTED_BY) — no gaps
        GraphService.upsertNode({
            id        : 'concept-anchored',
            type      : 'CONCEPT',
            name      : 'Anchored',
            properties: {name: 'Anchored', tier: 1, uniqueToNeo: true, verifiedAt: freshVerifiedAt, weight: 1.0}
        });

        // Concept B: has guide + example but NO implementation — ORPHAN_CONCEPT only
        GraphService.upsertNode({
            id        : 'concept-orphan',
            type      : 'CONCEPT',
            name      : 'OrphanExample',
            properties: {name: 'OrphanExample', tier: 1, uniqueToNeo: true, verifiedAt: freshVerifiedAt, weight: 1.0}
        });

        // Concept C: low weight, no edges — weight gate blocks ORPHAN_CONCEPT emission
        GraphService.upsertNode({
            id        : 'concept-low-orphan',
            type      : 'CONCEPT',
            name      : 'LowWeightOrphan',
            properties: {name: 'LowWeightOrphan', tier: 3, uniqueToNeo: false, verifiedAt: freshVerifiedAt, weight: 0.3}
        });

        // Seed stub nodes for edge targets (SQLite FK on edges.target → nodes.id)
        [
            'file:src/Anchored.mjs',
            'file:learn/guides/Anchored.md',
            'file:examples/anchored.mjs',
            'file:learn/guides/OrphanExample.md',
            'file:examples/orphan-example.mjs'
        ].forEach(id => GraphService.upsertNode({
            id, type: 'FILE', name: id, properties: {isConceptEdgeStub: true}
        }));

        // concept-anchored: all three edges present
        GraphService.db.addEdge({source: 'concept-anchored', target: 'file:src/Anchored.mjs',        type: 'IMPLEMENTED_BY'});
        GraphService.db.addEdge({source: 'concept-anchored', target: 'file:learn/guides/Anchored.md', type: 'EXPLAINED_BY'});
        GraphService.db.addEdge({source: 'concept-anchored', target: 'file:examples/anchored.mjs',    type: 'EXEMPLIFIED_BY'});

        // concept-orphan: guide + example only; missing IMPLEMENTED_BY
        GraphService.db.addEdge({source: 'concept-orphan', target: 'file:learn/guides/OrphanExample.md', type: 'EXPLAINED_BY'});
        GraphService.db.addEdge({source: 'concept-orphan', target: 'file:examples/orphan-example.mjs',   type: 'EXEMPLIFIED_BY'});

        // concept-low-orphan: no edges (weight gate should skip it)

        await RemDigestion.inferConceptGraphGaps();

        const anchored  = GraphService.db.nodes.get('concept-anchored');
        const orphan    = GraphService.db.nodes.get('concept-orphan');
        const lowOrphan = GraphService.db.nodes.get('concept-low-orphan');

        // Fully-wired concept → no capabilityGap writes
        expect(anchored.properties.capabilityGap).toBeUndefined();

        // Missing-implementation concept → ORPHAN_CONCEPT only (guide + example present)
        expect(orphan.properties.capabilityGap).toBeDefined();
        expect(orphan.properties.capabilityGap).toContain('[ORPHAN_CONCEPT]');
        expect(orphan.properties.capabilityGap).toContain('OrphanExample');
        expect(orphan.properties.capabilityGap).toContain('IMPLEMENTED_BY');
        expect(orphan.properties.capabilityGap).not.toContain('[GUIDE_GAP]');
        expect(orphan.properties.capabilityGap).not.toContain('[EXAMPLE_GAP]');

        // Low-weight concept → weight gate blocks all three signals
        expect(lowOrphan.properties?.capabilityGap).toBeUndefined();
    });

    test('unvalidated concepts (validated: false) should be silenced regardless of weight (#10036)', async () => {
        // Mined candidates from ConceptDiscoveryService carry `validated: false` until
        // a curator promotes them via nodes.jsonl edit. Low weight is the primary silencing
        // mechanism (weight gate), but `validated: false` is the explicit override — even if
        // an unvalidated candidate had a high weight, it must stay silent until reviewed.
        GraphService.upsertNode({
            id        : 'concept-unvalidated',
            type      : 'CONCEPT',
            name      : 'UnvalidatedCandidate',
            properties: {
                name       : 'UnvalidatedCandidate',
                tier       : 1,
                uniqueToNeo: true,
                verifiedAt : null,
                weight     : 1.3,
                validated  : false
            }
        });

        await RemDigestion.inferConceptGraphGaps();

        const node = GraphService.db.nodes.get('concept-unvalidated');

        // Weight 1.3 >= 0.8 threshold → would normally emit GUIDE_GAP + ORPHAN_CONCEPT.
        // The `validated: false` flag must suppress all three concept-graph signals.
        expect(node.properties.capabilityGap).toBeUndefined();
    });

    test('process/MX concepts should be excluded from code-doc gap audit (#13840)', async () => {
        GraphService.upsertNode({
            id        : 'concept-process-mx',
            type      : 'CONCEPT',
            name      : 'Coordination Saturation Cycle',
            properties: {
                name           : 'Coordination Saturation Cycle',
                tier           : 1,
                uniqueToNeo    : true,
                verifiedAt     : freshVerifiedAt,
                weight         : 1.3,
                validated      : true,
                ontologyLayer  : 'process-mx',
                codeGapEligible: false
            }
        });

        await RemDigestion.inferConceptGraphGaps();

        const node = GraphService.db.nodes.get('concept-process-mx');

        // Weight 1.3 and no edges would normally emit GUIDE_GAP + ORPHAN_CONCEPT. Process/MX
        // concepts are a separate operational vocabulary layer, not code ontology targets.
        expect(node.properties.capabilityGap).toBeUndefined();
    });

    test('should emit GUIDE_GAP and ORPHAN_CONCEPT together when concept lacks both EXPLAINED_BY and IMPLEMENTED_BY (#10087)', async () => {
        // Locks in the independence of ORPHAN_CONCEPT from the GUIDE_GAP / EXAMPLE_GAP branch.
        // GUIDE_GAP and EXAMPLE_GAP are mutually exclusive (one requires EXPLAINED_BY absent, the
        // other requires it present), but ORPHAN_CONCEPT is orthogonal — a concept can be both
        // undocumented AND unanchored. This compound case exercises the branch orthogonality that
        // the three-case test above doesn't hit directly.
        GraphService.upsertNode({
            id        : 'concept-fully-uncovered',
            type      : 'CONCEPT',
            name      : 'FullyUncovered',
            properties: {name: 'FullyUncovered', tier: 1, uniqueToNeo: true, verifiedAt: freshVerifiedAt, weight: 1.3}
        });

        await RemDigestion.inferConceptGraphGaps();

        const node = GraphService.db.nodes.get('concept-fully-uncovered');

        expect(node.properties.capabilityGap).toBeDefined();
        expect(node.properties.capabilityGap).toContain('[GUIDE_GAP]');
        expect(node.properties.capabilityGap).toContain('[ORPHAN_CONCEPT]');
        expect(node.properties.capabilityGap).toContain('FullyUncovered');
        // EXAMPLE_GAP requires EXPLAINED_BY present; since we have neither edge, only GUIDE_GAP
        // fires from the if/else-if pair, never EXAMPLE_GAP.
        expect(node.properties.capabilityGap).not.toContain('[EXAMPLE_GAP]');
    });

    test('should emit CONCEPT_REVERIFY_DUE without mutating graph weight or edges (#10574)', async () => {
        const
            reviewWindowMs = 90 * 24 * 60 * 60 * 1000,
            staleDate      = new Date(Date.now() - reviewWindowMs - 1000).toISOString();

        [
            {id: 'concept-null-verified',    name: 'Null Verified',    verifiedAt: null},
            {id: 'concept-missing-verified', name: 'Missing Verified'},
            {id: 'concept-stale-verified',   name: 'Stale Verified',   verifiedAt: staleDate},
            {id: 'concept-invalid-verified', name: 'Invalid Verified', verifiedAt: 'not-an-iso-date'},
            {id: 'concept-non-iso-verified', name: 'Non ISO Verified', verifiedAt: 'May 1 2026'},
            {id: 'concept-fresh-verified',   name: 'Fresh Verified',   verifiedAt: freshVerifiedAt}
        ].forEach(record => {
            const properties = {
                name       : record.name,
                tier       : 3,
                uniqueToNeo: false,
                weight     : 0.3
            };

            if (Object.hasOwn(record, 'verifiedAt')) {
                properties.verifiedAt = record.verifiedAt;
            }

            GraphService.upsertNode({
                id  : record.id,
                type: 'CONCEPT',
                name: record.name,
                properties
            });
        });

        const edgeCountBefore = GraphService.db.edges.items.length;

        await RemDigestion.inferConceptGraphGaps();

        ['concept-null-verified', 'concept-missing-verified', 'concept-stale-verified', 'concept-invalid-verified', 'concept-non-iso-verified'].forEach(id => {
            const node = GraphService.db.nodes.get(id);
            expect(node.properties.capabilityGap).toContain('[CONCEPT_REVERIFY_DUE]');
            expect(node.properties.capabilityGap).not.toContain('[GUIDE_GAP]');
            expect(node.properties.capabilityGap).not.toContain('[ORPHAN_CONCEPT]');
            expect(node.properties.weight).toBe(0.3);
        });

        const fresh = GraphService.db.nodes.get('concept-fresh-verified');
        expect(fresh.properties.capabilityGap).toBeUndefined();
        expect(GraphService.db.edges.items.length).toBe(edgeCountBefore);
    });

    test('processUndigestedSessions calls inferTestGapsFromSession per-session and inferConceptGraphGaps once per cycle (hoist contract — #10085)', async () => {
        // Locks in the hoist contract: the concept-graph pass is ontology-scoped, so it
        // must fire exactly once per REM cycle regardless of session count — not N times inside
        // the per-session loop like the pre-refactor `executeCapabilityGapInference` wrapper did.
        // Guards against any future "simplification" that re-inlines the cycle-scope call back
        // into the session loop and silently reintroduces N×M traversal cost at ontology scale.

        const aiConfig                = (await import('../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        const AdrIngestor             = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor      = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        const sessionCount = 3;
        const mockSessions = Array.from({length: sessionCount}, (_, i) => ({
            id      : `sess-${i}`,
            document: 'mock-document',
            meta    : {sessionId: `sess-${i}`, title: `Mock Session ${i}`}
        }));

        let testGapCalls                           = 0;
        let nlActionDigestCalls                    = 0;
        let conceptGapCalls                        = 0;
        let sessionUpdateCount                     = 0;
        let nlDigestCalledAfterLastSessionUpdate   = false;
        let conceptGapCalledAfterLastSessionUpdate = false;
        let conceptGapCalledAfterNlDigest          = false;

        const orig = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            executeNlDigest   : RemDigestion.executeNLActionDigest,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            triVector         : SemanticGraphExtractor.executeTriVectorExtraction,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            isProcessing      : RemDigestion.isProcessing
        };

        try {
            RemDigestion.isProcessing = false;

            RemDigestion.findUndigestedSessions = async () => mockSessions;
            RemDigestion.sessionsCollection     = {
                update: async () => { sessionUpdateCount++; }
            };
            RemDigestion.inferTestGapsFromSession = async () => { testGapCalls++; };
            RemDigestion.executeNLActionDigest     = async () => {
                nlActionDigestCalls++;
                nlDigestCalledAfterLastSessionUpdate = (sessionUpdateCount === sessionCount);
                return {status: 'completed'};
            };
            RemDigestion.inferConceptGraphGaps    = async () => {
                conceptGapCalls++;
                conceptGapCalledAfterLastSessionUpdate = (sessionUpdateCount === sessionCount);
                conceptGapCalledAfterNlDigest          = (nlActionDigestCalls === 1);
            };
            RemDigestion.runGarbageCollection = async () => {};

            SemanticGraphExtractor.executeTriVectorExtraction = async () => ({
                session_artifact: {graph: {nodes: [], edges: []}}
            });
            MemorySessionIngestor.syncSessionToGraph = async () => ({
                errors          : [],
                memoriesSkipped : 0,
                memoriesUpserted: 0
            });
            AdrIngestor.syncAdrsToGraph              = async () => ({});
            ConceptIngestor.syncConceptsToGraph     = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph = async () => {};
            TopologyInferenceEngine.extractTopology = async () => {};

            await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => []
            });

            expect(testGapCalls).toBe(sessionCount);
            expect(nlActionDigestCalls).toBe(1);
            expect(conceptGapCalls).toBe(1);
            expect(nlDigestCalledAfterLastSessionUpdate).toBe(true);
            expect(conceptGapCalledAfterLastSessionUpdate).toBe(true);
            expect(conceptGapCalledAfterNlDigest).toBe(true);
        } finally {
            RemDigestion.findUndigestedSessions               = orig.findUndigested;
            RemDigestion.sessionsCollection                   = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession             = orig.inferTest;
            RemDigestion.executeNLActionDigest                = orig.executeNlDigest;
            RemDigestion.inferConceptGraphGaps                = orig.inferConcept;
            RemDigestion.runGarbageCollection                 = orig.runGarbageCol;
            SemanticGraphExtractor.executeTriVectorExtraction = orig.triVector;
            MemorySessionIngestor.syncSessionToGraph          = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                       = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph               = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph           = orig.syncFs;
            TopologyInferenceEngine.extractTopology           = orig.extractTopo;
            RemDigestion.isProcessing                         = orig.isProcessing;
        }
    });

    test('processUndigestedSessions clips the session loop at the cycle budget with a one-session forward-progress floor (#17046)', async () => {
        // The 2026-08-13 external-plane incident: one REM cycle held the heavy-maintenance lane for
        // 5+ hours on a CPU-only plane. The budget is a cooperative clip at the session boundary —
        // the caller-held lease releases when the method returns, and the saturated outcome
        // re-queues the remainder through the existing backlog catch-up. Two arms on one harness:
        // a mid-loop clip (budget 100ms, 60ms/session → 2 of 3 digested), then the floor (budget
        // 1ms → the first session still digests). The clip is not an abort: cycle-scope ambient
        // phases still run exactly once per cycle.
        const AdrIngestor             = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor      = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        const mockSessions = Array.from({length: 3}, (_, i) => ({
            id      : `sess-${i}`,
            document: 'mock-document',
            meta    : {sessionId: `sess-${i}`, title: `Mock Session ${i}`}
        }));

        let fakeNow             = 0,
            testGapCalls        = 0,
            nlActionDigestCalls = 0,
            conceptGapCalls     = 0;

        const orig = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            executeNlDigest   : RemDigestion.executeNLActionDigest,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            triVector         : SemanticGraphExtractor.executeTriVectorExtraction,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            isProcessing      : RemDigestion.isProcessing
        };

        try {
            RemDigestion.isProcessing = false;

            RemDigestion.findUndigestedSessions   = async () => mockSessions;
            RemDigestion.sessionsCollection       = {update: async () => {}};
            RemDigestion.inferTestGapsFromSession = async () => {
                testGapCalls++;
                fakeNow += 60; // each session costs 60ms on the injected clock
            };
            RemDigestion.executeNLActionDigest = async () => {
                nlActionDigestCalls++;
                return {status: 'completed'};
            };
            RemDigestion.inferConceptGraphGaps = async () => { conceptGapCalls++; };
            RemDigestion.runGarbageCollection  = async () => {};

            SemanticGraphExtractor.executeTriVectorExtraction = async () => ({
                session_artifact: {graph: {nodes: [], edges: []}}
            });
            MemorySessionIngestor.syncSessionToGraph = async () => ({
                errors          : [],
                memoriesSkipped : 0,
                memoriesUpserted: 0
            });
            AdrIngestor.syncAdrsToGraph             = async () => ({});
            ConceptIngestor.syncConceptsToGraph     = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph = async () => {};
            TopologyInferenceEngine.extractTopology = async () => {};

            // Arm 1 — mid-loop clip: session 1 (60ms) and session 2 (120ms) run; the check before
            // session 3 sees 120 >= 100 and defers it.
            const clipped = await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => [],
                cycleBudgetMs        : 100,
                nowFn                : () => fakeNow
            });

            expect(clipped.sessionsProcessed).toBe(2);
            expect(clipped.sessionsDeferred).toBe(1);
            expect(testGapCalls).toBe(2); // the deferred session's work never ran

            expect(clipped.perPhaseStates.find(phase => phase.phase === 'cycleBudget')).toMatchObject({
                status : 'completed',
                details: {reasonCode: 'budget-exhausted', budgetMs: 100, sessionsDeferred: 1}
            });

            expect(nlActionDigestCalls).toBe(1);
            expect(conceptGapCalls).toBe(1);

            // Arm 2 — forward-progress floor: a 1ms budget still digests exactly one session.
            fakeNow = 0; testGapCalls = 0; nlActionDigestCalls = 0; conceptGapCalls = 0;

            const floored = await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => [],
                cycleBudgetMs        : 1,
                nowFn                : () => fakeNow
            });

            expect(floored.sessionsProcessed).toBe(1);
            expect(floored.sessionsDeferred).toBe(2);
            expect(testGapCalls).toBe(1);
            expect(nlActionDigestCalls).toBe(1);
        } finally {
            RemDigestion.findUndigestedSessions               = orig.findUndigested;
            RemDigestion.sessionsCollection                   = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession             = orig.inferTest;
            RemDigestion.executeNLActionDigest                = orig.executeNlDigest;
            RemDigestion.inferConceptGraphGaps                = orig.inferConcept;
            RemDigestion.runGarbageCollection                 = orig.runGarbageCol;
            SemanticGraphExtractor.executeTriVectorExtraction = orig.triVector;
            MemorySessionIngestor.syncSessionToGraph          = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                       = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph               = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph           = orig.syncFs;
            TopologyInferenceEngine.extractTopology           = orig.extractTopo;
            RemDigestion.isProcessing                         = orig.isProcessing;
        }
    });

    test('processUndigestedSessions threads and attests one exact raw-turn snapshot (#12073, #16115)', async () => {
        const aiConfig                = (await import('../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        const AdrIngestor             = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor      = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        const rawTurns     = ['prompt turn body', 'response turn body'];
        const rawIds       = ['raw-turn-1', 'raw-turn-2'];
        const rawMetadatas = rawIds.map((id, index) => ({
            agentIdentity: '@neo-gpt',
            sessionId    : 'agent-session-raw-turns',
            timestamp    : index + 1,
            type         : 'agent-interaction'
        }));
        const inputRevision = computeSessionTurnInputRevision({
            ids      : rawIds,
            documents: rawTurns,
            metadatas: rawMetadatas
        });
        const mockSession = {
            id      : 'chroma-summary-raw-turns',
            document: 'summary fallback should not reach topology',
            meta    : {
                sessionId             : 'agent-session-raw-turns',
                title                 : 'Raw turn session',
                dreamInputRevision    : inputRevision,
                dreamCompletedRevision: `sha256:${'0'.repeat(64)}`,
                dreamStateRevision    : `sha256:${'0'.repeat(64)}`,
                graphDigested         : true,
                digestState           : 'digested'
            }
        };

        let triVectorDocument;
        let corpusCommitOptions;
        let topologyArgs;
        let ingestedSnapshot;
        let sessionUpdate;

        const orig = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            executeNlDigest   : RemDigestion.executeNLActionDigest,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            triVector         : SemanticGraphExtractor.executeTriVectorExtraction,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            conflictCount     : TopologyInferenceEngine.getTopologyConflictCount,
            getMemory         : StorageRouter.getMemoryCollection,
            isProcessing      : RemDigestion.isProcessing
        };

        try {
            RemDigestion.isProcessing = false;

            RemDigestion.findUndigestedSessions = async () => [mockSession];
            RemDigestion.sessionsCollection     = {
                update: async payload => { sessionUpdate = payload; }
            };
            StorageRouter.getMemoryCollection   = async () => ({
                get: async ({offset = 0}) => offset === 0
                    ? {ids: rawIds, documents: rawTurns, metadatas: rawMetadatas}
                    : {ids: [], documents: [], metadatas: []}
            });
            RemDigestion.inferTestGapsFromSession = async () => {};
            RemDigestion.executeNLActionDigest    = async () => ({status: 'completed'});
            RemDigestion.inferConceptGraphGaps    = async () => {};
            RemDigestion.runGarbageCollection     = async () => {};
            MemorySessionIngestor.syncSessionToGraph = async (session, {rawMemories}) => {
                ingestedSnapshot = rawMemories;
                return {errors: [], memoriesSkipped: 0, memoriesUpserted: rawTurns.length}
            };
            AdrIngestor.syncAdrsToGraph              = async () => ({});
            ConceptIngestor.syncConceptsToGraph     = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph = async () => {};
            SemanticGraphExtractor.executeTriVectorExtraction = async (session, {beforeCommit}) => {
                triVectorDocument = session.document;
                corpusCommitOptions = await beforeCommit();
                return {session_artifact: {graph: {nodes: [], edges: []}}};
            };
            TopologyInferenceEngine.extractTopology = async (contextText, sessionId, options) => {
                topologyArgs = {contextText, sessionId, options};
                return {chunked: true, chunks: {total: 2, skipped: 0, processed: 2}, conflictCount: 0};
            };
            TopologyInferenceEngine.getTopologyConflictCount = async () => 0;

            await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => []
            });

            expect(triVectorDocument).toBe(rawTurns.join('\n\n---\n\n'));
            expect(corpusCommitOptions).toEqual({excludedNodeTypes: []});
            expect(topologyArgs).toMatchObject({
                contextText: rawTurns.join('\n\n---\n\n'),
                sessionId  : 'agent-session-raw-turns',
                options    : {turnDocuments: rawTurns}
            });
            expect(ingestedSnapshot).toEqual({
                ids      : rawIds,
                documents: rawTurns,
                metadatas: rawMetadatas
            });
            expect(sessionUpdate).toEqual({
                ids      : ['chroma-summary-raw-turns'],
                metadatas: [{
                    graphDigested         : true,
                    digestState           : 'digested',
                    dreamCompletedRevision: inputRevision,
                    dreamStateRevision    : inputRevision
                }]
            });

            // A selected summary revision that no longer matches the hydrated raw snapshot must
            // stop before ingestion/extraction and cannot emit any completion metadata.
            mockSession.meta.dreamInputRevision = `sha256:${'f'.repeat(64)}`;
            sessionUpdate      = null;
            ingestedSnapshot   = null;
            triVectorDocument  = null;

            const mismatch = await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => []
            });
            const mismatchState = mismatch.perSessionStates.find(item =>
                item.sessionId === 'agent-session-raw-turns'
            );

            expect(mismatchState.failureReasons[0]).toContain('Dream input revision moved before processing');
            expect(ingestedSnapshot).toBeNull();
            expect(triVectorDocument).toBeNull();
            expect(sessionUpdate).toBeNull()
        } finally {
            RemDigestion.findUndigestedSessions               = orig.findUndigested;
            RemDigestion.sessionsCollection                   = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession             = orig.inferTest;
            RemDigestion.executeNLActionDigest                = orig.executeNlDigest;
            RemDigestion.inferConceptGraphGaps                = orig.inferConcept;
            RemDigestion.runGarbageCollection                 = orig.runGarbageCol;
            SemanticGraphExtractor.executeTriVectorExtraction = orig.triVector;
            MemorySessionIngestor.syncSessionToGraph          = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                       = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph               = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph           = orig.syncFs;
            TopologyInferenceEngine.extractTopology           = orig.extractTopo;
            TopologyInferenceEngine.getTopologyConflictCount  = orig.conflictCount;
            StorageRouter.getMemoryCollection                 = orig.getMemory;
            RemDigestion.isProcessing                         = orig.isProcessing;
        }
    });

    test('REM admission maps only the issues facet and fails closed without freezing sibling phases (#17627)', async () => {
        let receipt = createCorpusProjectionReceipt({
            sourceRepository: 'https://github.com/neomjs/neo.git',
            sourceRef       : 'refs/heads/dev',
            freshnessSlaMs  : 4 * 60 * 60 * 1000
        });
        receipt = beginCorpusProjection({receipt, availableRevision: 'a'.repeat(40)});

        for (const facet of CORPUS_PROJECTION_FACETS) {
            receipt = commitCorpusProjectionFacet({receipt, facet})
        }

        receipt = beginCorpusProjection({
            receipt,
            availableRevision: 'b'.repeat(40),
            facets           : ['issues']
        });

        const admission = await RemDigestion.getCorpusProjectionAdmission({
            config: {
                enabled         : true,
                receiptPath     : '/shared/deployment-state/core-corpus-projection.json',
                sourceRepository: 'https://github.com/neomjs/neo.git',
                sourceRef       : 'refs/heads/dev'
            },
            readReceipt: async () => receipt
        });

        expect(admission).toMatchObject({
            admitted      : false,
            reasonCode    : 'required-facet-stale',
            requiredFacets: ['issues'],
            staleFacets   : ['issues']
        })
    });

    test('TopologyInferenceEngine chunks complete memory turns and bounds topology output (#12073)', async () => {
        const aiConfig                = (await import('../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        const turnDocuments = Array.from({length: 15}, (_, index) => `turn-${index}\n${'x'.repeat(1200)}`);
        const providerCalls = [];

        const orig = {
            generate  : OpenAiCompatible.prototype.generate,
            loggerInfo: logger.info
        };
        const infoCalls = [];

        try {
            snapshotAiConfig(aiConfig, {
                graphProvider                               : 'openAiCompatible',
                'openAiCompatible.model'                    : 'topology-test-model',
                'localModels.chat.contextLimitTokens'       : 8192,
                'localModels.chat.graphChunkLimitTokens'    : 4800,
                'localModels.chat.graphOutputLimitTokens'   : 512,
                'localModels.chat.safeProcessingLimitTokens': 5000,
                'localModels.chat.graphReasoningEffort'     : 'none'
            });
            logger.info = (...args) => infoCalls.push(args.join(' '));
            OpenAiCompatible.prototype.generate = async (prompt, providerOptions) => {
                providerCalls.push({prompt, providerOptions});
                return {content: '{"conflicts":[]}', finish_reason: 'stop'};
            };

            const result = await TopologyInferenceEngine.extractTopology(
                turnDocuments.join('\n\n---\n\n'),
                'topology-turns-test',
                {turnDocuments}
            );

            expect(result.chunked).toBe(true);
            expect(providerCalls.length).toBeGreaterThan(1);
            expect(result.chunks.total).toBe(providerCalls.length);
            expect(providerCalls[0].prompt).toContain('source turn indices');
            expect(providerCalls[0].prompt).toContain('turn-0');
            expect(providerCalls[0].prompt).not.toContain('turn-14');
            expect(providerCalls[0].providerOptions).toMatchObject({
                reasoning_effort    : 'none',
                responseSchemaName  : 'topologyConflicts',
                responseSchemaStrict: true,
                maxCompletionTokens : 512
            });
            expect(providerCalls[0].providerOptions.responseSchema.properties.conflicts.maxItems).toBe(5);
            expect(infoCalls.some(line => line.includes('conflicts=0') && line.includes('outputLimitTokens=512'))).toBe(true);
        } finally {
            OpenAiCompatible.prototype.generate = orig.generate;
            logger.info                         = orig.loggerInfo;
        }
    });

    test('TopologyInferenceEngine classifies non-empty invalid topology output as parse failure (#13995)', async () => {
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;
        const {
            clearAggregatedFrictions,
            getAggregatedFrictions
        } = await import('../../../../../ai/services/memory-core/helpers/consumerFrictionHelper.mjs');

        const orig = {
            generate  : OpenAiCompatible.prototype.generate,
            loggerWarn: logger.warn
        };
        const warnCalls = [];

        try {
            clearAggregatedFrictions();

            snapshotAiConfig(aiConfig, {
                graphProvider                               : 'openAiCompatible',
                'openAiCompatible.model'                    : 'topology-parse-test-model',
                'localModels.chat.contextLimitTokens'       : 8192,
                'localModels.chat.graphChunkLimitTokens'    : 4800,
                'localModels.chat.graphOutputLimitTokens'   : 512,
                'localModels.chat.safeProcessingLimitTokens': 5000,
                'localModels.chat.graphReasoningEffort'     : 'none'
            });
            logger.warn = (...args) => warnCalls.push(args.join(' '));
            OpenAiCompatible.prototype.generate = async () => ({
                content      : 'this is not json',
                finish_reason: 'stop'
            });

            for (let i = 0; i < 3; i++) {
                const result = await TopologyInferenceEngine.extractTopology(
                    'turn body',
                    'topology-parse-failure-test',
                    {turnDocuments: ['turn body']}
                );

                expect(result.conflictCount).toBe(0);
                expect(result.chunks.parseFailed).toBe(1);
                expect(result.chunks.processed).toBe(0);
            }

            expect(warnCalls.some(line => line.includes('Failed to parse topology-conflict payload'))).toBe(true);
            expect(getAggregatedFrictions().some(friction =>
                friction.consumer === 'TopologyInferenceEngine' &&
                friction.symptom === 'parse-failure' &&
                friction.model === 'topology-parse-test-model'
            )).toBe(true);
        } finally {
            clearAggregatedFrictions();
            OpenAiCompatible.prototype.generate = orig.generate;
            logger.warn                         = orig.loggerWarn;
        }
    });

    test('processUndigestedSessions does not set graphDigested when memory ingestion reports errors (#10460)', async () => {
        // Regression guard: the Tri-Vector extractor can succeed from
        // `session.document` even when MemorySessionIngestor partially failed to upsert MEMORY
        // nodes. Keep such sessions undigested so the next REM cycle retries the missing graph
        // rows instead of permanently masking them behind `graphDigested: true`.

        const aiConfig                = (await import('../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        const AdrIngestor             = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor      = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        const mockSession = {
            id      : 'chroma-summary-partial',
            document: 'mock-document',
            meta    : {sessionId: 'agent-session-partial', title: 'Partial ingest session'}
        };

        let   testGapCalls          = 0;
        let   conceptGapCalls       = 0;
        let   sessionUpdates        = 0;
        const sessionUpdatePayloads = [];
        const infoMessages          = [];
        const warnMessages          = [];

        const orig = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            triVector         : SemanticGraphExtractor.executeTriVectorExtraction,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            getMemory         : StorageRouter.getMemoryCollection,
            loggerInfo        : RemDigestion.logger.info,
            loggerWarn        : RemDigestion.logger.warn,
            isProcessing      : RemDigestion.isProcessing
        };

        try {
            RemDigestion.isProcessing = false;

            RemDigestion.findUndigestedSessions = async () => [mockSession];
            RemDigestion.sessionsCollection     = {
                update: async (payload) => { sessionUpdates++; sessionUpdatePayloads.push(payload); }
            };
            RemDigestion.inferTestGapsFromSession = async () => { testGapCalls++; };
            RemDigestion.inferConceptGraphGaps    = async () => { conceptGapCalls++; };
            RemDigestion.runGarbageCollection     = async () => {};

            SemanticGraphExtractor.executeTriVectorExtraction = async () => ({
                session_artifact: {graph: {nodes: [], edges: []}}
            });
            MemorySessionIngestor.syncSessionToGraph = async () => ({
                errors          : ['[memory:broken] simulated upsert failure'],
                memoriesSkipped : 1,
                memoriesUpserted: 2
            });
            AdrIngestor.syncAdrsToGraph              = async () => ({});
            ConceptIngestor.syncConceptsToGraph     = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph = async () => {};
            TopologyInferenceEngine.extractTopology = async () => {};
            StorageRouter.getMemoryCollection       = async () => null;

            RemDigestion.logger.info = (...args) => { infoMessages.push(args.join(' ')); };
            RemDigestion.logger.warn = (...args) => { warnMessages.push(args.join(' ')); };

            await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => []
            });

            expect(testGapCalls).toBe(1);
            expect(conceptGapCalls).toBe(1);
            // An ingestion-error no longer no-ops. The session is updated to TRACK the failed attempt
            // (digestState/digestAttempts/deferReason), but graphDigested is still NOT set — so the
            // never-falsely-digested invariant (retried next cycle) holds and is strengthened.
            // Attempt 1 of MAX_DIGEST_ATTEMPTS → stays `undigested` (re-servable), not yet `deferred`.
            expect(sessionUpdates).toBe(1);
            const failedMeta = sessionUpdatePayloads[0].metadatas[0];
            expect(failedMeta.graphDigested).toBeUndefined();
            expect(failedMeta.digestState).toBe('undigested');
            expect(failedMeta.digestAttempts).toBe(1);
            expect(failedMeta.deferReason).toBe('ingestion-failure');
            expect(infoMessages.some(msg => msg.includes('2 upserted, 1 skipped, 1 errors'))).toBe(true);
            expect(warnMessages.some(msg => msg.includes('agent-session-partial') && msg.includes('graphDigested will NOT be set'))).toBe(true);
        } finally {
            RemDigestion.findUndigestedSessions               = orig.findUndigested;
            RemDigestion.sessionsCollection                   = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession             = orig.inferTest;
            RemDigestion.inferConceptGraphGaps                = orig.inferConcept;
            RemDigestion.runGarbageCollection                 = orig.runGarbageCol;
            SemanticGraphExtractor.executeTriVectorExtraction = orig.triVector;
            MemorySessionIngestor.syncSessionToGraph          = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                       = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph               = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph           = orig.syncFs;
            TopologyInferenceEngine.extractTopology           = orig.extractTopo;
            StorageRouter.getMemoryCollection                 = orig.getMemory;
            RemDigestion.logger.info                         = orig.loggerInfo;
            RemDigestion.logger.warn                         = orig.loggerWarn;
            RemDigestion.isProcessing                         = orig.isProcessing;
        }
    });

    test('findUndigestedSessions fences legacy and revision-aware cadence state (#13835, #16115)', async () => {
        const original = {
            sessionsCollection: RemDigestion.sessionsCollection
        };

        // Mix: a fresh undigested row, a legacy `deferred` row, a terminal `undigestible` row,
        // a digested row, and a back-compat row that predates digestState (no flag at all — must still
        // be served). The bounded-out states are excluded from the steady cadence.
        const revisionA = `sha256:${'a'.repeat(64)}`,
              revisionB = `sha256:${'b'.repeat(64)}`;
        const rows = [
            // Interleaving witness: Dream selected/completed A after synthesis published B.
            // Preserved legacy `digested` state cannot hide the B/A mismatch.
            {id: 'revision-mismatch', document: 'm', meta: {sessionId: 'revision-mismatch', timestamp: 7000, dreamInputRevision: revisionB, dreamCompletedRevision: revisionA, dreamStateRevision: revisionA, graphDigested: true, digestState: 'digested'}},
            {id: 'revision-current', document: 'n', meta: {sessionId: 'revision-current', timestamp: 6500, dreamInputRevision: revisionB, dreamCompletedRevision: revisionB, dreamStateRevision: revisionB, graphDigested: true, digestState: 'digested'}},
            {id: 'revision-stale-terminal', document: 'o', meta: {sessionId: 'revision-stale-terminal', timestamp: 6000, dreamInputRevision: revisionB, dreamStateRevision: revisionA, digestState: 'undigestible'}},
            {id: 'revision-current-terminal', document: 'p', meta: {sessionId: 'revision-current-terminal', timestamp: 5500, dreamInputRevision: revisionB, dreamStateRevision: revisionB, digestState: 'undigestible'}},
            {id: 'undigested-new', document: 'a', meta: {sessionId: 'undigested-new', timestamp: 5000}},
            {id: 'deferred-x',     document: 'b', meta: {sessionId: 'deferred-x', timestamp: 4000, digestState: 'deferred', deferReason: 'skip-over-band', digestAttempts: 3}},
            {id: 'undigestible-x', document: 'c', meta: {sessionId: 'undigestible-x', timestamp: 3000, digestState: 'undigestible', deferReason: 'under-band-choke', digestAttempts: 3}},
            {id: 'digested-x',     document: 'd', meta: {sessionId: 'digested-x', timestamp: 2000, graphDigested: true, digestState: 'digested'}},
            {id: 'undigested-old', document: 'e', meta: {sessionId: 'undigested-old', timestamp: 1000}}
        ];

        snapshotAiConfig(evolutionConfig, {
            sessionScanPageLimit: 10,
            remSleepBatchLimit  : 10
        });
        RemDigestion.sessionsCollection  = {
            async count() { return rows.length },
            async get({limit, offset = 0}) {
                const page = rows.slice(offset, offset + limit);
                return {
                    ids      : page.map(row => row.id),
                    documents: page.map(row => row.document),
                    metadatas: page.map(row => row.meta)
                }
            }
        };

        try {
            const ids = (await RemDigestion.findUndigestedSessions()).map(row => row.id);
            // Load-reduction: bounded-out rows are excluded from the steady cadence.
            expect(ids).not.toContain('deferred-x');
            expect(ids).not.toContain('undigestible-x');
            // Digested stays excluded; back-compat undigested rows (no digestState) are still served.
            expect(ids).not.toContain('digested-x');
            expect(ids).not.toContain('revision-current');
            expect(ids).not.toContain('revision-current-terminal');
            expect(ids).toContain('revision-mismatch');
            expect(ids).toContain('revision-stale-terminal');
            expect(ids).toContain('undigested-new');
            expect(ids).toContain('undigested-old');
        } finally {
            RemDigestion.sessionsCollection = original.sessionsCollection;
        }
    });

    test('processUndigestedSessions bounds the re-serve immediately for skip-over-band parser failures (#13984)', async () => {
        const AdrIngestor             = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor      = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        // A provider-size precheck failure has already proven this payload cannot fit the current graph
        // parser budget. It must leave the steady cadence on the first classified failure rather than
        // re-paying the same model-lock cost until MAX attempts.
        const mockSession = {
            id      : 'chroma-summary-overband',
            document: 'x'.repeat(400_000),
            meta    : {sessionId: 'agent-session-overband', title: 'Over-band session'}
        };

        const sessionUpdatePayloads = [];
        const orig                  = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            triVector         : SemanticGraphExtractor.executeTriVectorExtraction,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            getMemory         : StorageRouter.getMemoryCollection,
            isProcessing      : RemDigestion.isProcessing
        };

        try {
            snapshotAiConfig(aiConfig, {
                'localModels.chat.safeProcessingLimitTokens': 100_000
            });
            RemDigestion.isProcessing = false;

            RemDigestion.findUndigestedSessions = async () => [mockSession];
            RemDigestion.sessionsCollection     = {
                update: async (payload) => { sessionUpdatePayloads.push(payload); }
            };
            RemDigestion.inferTestGapsFromSession = async () => {};
            RemDigestion.inferConceptGraphGaps    = async () => {};
            RemDigestion.runGarbageCollection     = async () => {};

            SemanticGraphExtractor.executeTriVectorExtraction = async () => ({
                ok                : false,
                deferReason       : 'skip-over-band',
                frictionSymptom   : 'size-precheck-skip',
                terminalForCadence: true,
                evidence          : {attempts: 1, note: 'unit over-band guardrail'}
            });
            MemorySessionIngestor.syncSessionToGraph = async () => ({errors: [], memoriesSkipped: 0, memoriesUpserted: 1});
            AdrIngestor.syncAdrsToGraph              = async () => ({});
            ConceptIngestor.syncConceptsToGraph     = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph = async () => {};
            TopologyInferenceEngine.extractTopology = async () => {};
            StorageRouter.getMemoryCollection       = async () => null;

            await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => []
            });

            expect(sessionUpdatePayloads.length).toBe(1);
            const meta = sessionUpdatePayloads[0].metadatas[0];
            expect(meta.graphDigested).toBeUndefined();   // never falsely-digested
            expect(meta.digestState).toBe('undigestible'); // first size-classified failure → bounded out
            expect(meta.digestAttempts).toBe(1);
            expect(meta.deferReason).toBe('skip-over-band');
        } finally {
            RemDigestion.findUndigestedSessions               = orig.findUndigested;
            RemDigestion.sessionsCollection                   = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession             = orig.inferTest;
            RemDigestion.inferConceptGraphGaps                = orig.inferConcept;
            RemDigestion.runGarbageCollection                 = orig.runGarbageCol;
            SemanticGraphExtractor.executeTriVectorExtraction = orig.triVector;
            MemorySessionIngestor.syncSessionToGraph          = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                       = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph               = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph           = orig.syncFs;
            TopologyInferenceEngine.extractTopology           = orig.extractTopo;
            StorageRouter.getMemoryCollection                 = orig.getMemory;
            RemDigestion.isProcessing                         = orig.isProcessing;
        }
    });

    test('processUndigestedSessions defers typed under-band-choke once it reaches MAX (#13974)', async () => {
        const aiConfig                = (await import('../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        const AdrIngestor             = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor      = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        // Typed extractor failure semantics remove the payload-size guess: when the extractor reports
        // cadence-terminal under-band choke, RemDigestion may bound it out after maxDigestAttempts.
        const mockSession = {
            id      : 'chroma-summary-underband',
            document: 'tiny',
            meta    : {sessionId: 'agent-session-underband', title: 'Under-band null session', digestAttempts: 5}
        };

        const sessionUpdatePayloads = [];
        const orig                  = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            triVector         : SemanticGraphExtractor.executeTriVectorExtraction,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            getMemory         : StorageRouter.getMemoryCollection,
            isProcessing      : RemDigestion.isProcessing
        };

        try {
            RemDigestion.isProcessing = false;

            RemDigestion.findUndigestedSessions = async () => [mockSession];
            RemDigestion.sessionsCollection     = {
                update: async (payload) => { sessionUpdatePayloads.push(payload); }
            };
            RemDigestion.inferTestGapsFromSession = async () => {};
            RemDigestion.inferConceptGraphGaps    = async () => {};
            RemDigestion.runGarbageCollection     = async () => {};

            SemanticGraphExtractor.executeTriVectorExtraction = async () => ({
                ok                : false,
                deferReason       : 'under-band-choke',
                frictionSymptom   : 'context-overflow',
                terminalForCadence: true,
                evidence          : {attempts: 1, note: 'unit under-band choke'}
            });
            MemorySessionIngestor.syncSessionToGraph = async () => ({errors: [], memoriesSkipped: 0, memoriesUpserted: 1});
            AdrIngestor.syncAdrsToGraph              = async () => ({});
            ConceptIngestor.syncConceptsToGraph     = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph = async () => {};
            TopologyInferenceEngine.extractTopology = async () => {};
            StorageRouter.getMemoryCollection       = async () => null;

            await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => []
            });

            expect(sessionUpdatePayloads.length).toBe(1);
            const meta = sessionUpdatePayloads[0].metadatas[0];
            expect(meta.graphDigested).toBeUndefined();    // never falsely-digested
            expect(meta.deferReason).toBe('under-band-choke');
            expect(meta.digestAttempts).toBe(6);            // 5 prior + this one
            expect(meta.digestState).toBe('undigestible');  // typed terminal descriptor → bounded out
        } finally {
            RemDigestion.findUndigestedSessions               = orig.findUndigested;
            RemDigestion.sessionsCollection                   = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession             = orig.inferTest;
            RemDigestion.inferConceptGraphGaps                = orig.inferConcept;
            RemDigestion.runGarbageCollection                 = orig.runGarbageCol;
            SemanticGraphExtractor.executeTriVectorExtraction = orig.triVector;
            MemorySessionIngestor.syncSessionToGraph          = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                       = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph               = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph           = orig.syncFs;
            TopologyInferenceEngine.extractTopology           = orig.extractTopo;
            StorageRouter.getMemoryCollection                 = orig.getMemory;
            RemDigestion.isProcessing                         = orig.isProcessing;
        }
    });

    test('processUndigestedSessions does NOT defer a transient ingestion-failure — it keeps retrying past MAX so a digestible session is never silently dropped (#13835)', async () => {
        const aiConfig                = (await import('../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        const AdrIngestor             = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor      = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        // The session has already failed 5 times (well past MAX) via TRANSIENT ingestion errors while its
        // extraction SUCCEEDS — it is digestible, only the graph-ingest keeps hitting soft errors (DB-busy
        // / embed-timeout). A transient failure must NOT be bounded out as `deferred`: that would silently
        // drop a digestible session from the graph forever. It stays `undigested` (re-served, retried) —
        // only permanent model-side un-digestibility defers.
        const mockSession = {
            id      : 'chroma-summary-transient',
            document: 'recoverable session payload',
            meta    : {sessionId: 'agent-session-transient', title: 'Transient ingest failure', digestAttempts: 5}
        };

        const sessionUpdatePayloads = [];
        const orig                  = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            triVector         : SemanticGraphExtractor.executeTriVectorExtraction,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            getMemory         : StorageRouter.getMemoryCollection,
            isProcessing      : RemDigestion.isProcessing
        };

        try {
            RemDigestion.isProcessing = false;

            RemDigestion.findUndigestedSessions = async () => [mockSession];
            RemDigestion.sessionsCollection     = {
                update: async (payload) => { sessionUpdatePayloads.push(payload); }
            };
            RemDigestion.inferTestGapsFromSession = async () => {};
            RemDigestion.inferConceptGraphGaps    = async () => {};
            RemDigestion.runGarbageCollection     = async () => {};

            // Extraction SUCCEEDS (digestible) — only the ingest reports soft, transient errors.
            SemanticGraphExtractor.executeTriVectorExtraction = async () => ({status: 'ok'});
            MemorySessionIngestor.syncSessionToGraph = async () => ({errors: ['database is locked, retry'], memoriesSkipped: 0, memoriesUpserted: 0});
            AdrIngestor.syncAdrsToGraph              = async () => ({});
            ConceptIngestor.syncConceptsToGraph     = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph = async () => {};
            TopologyInferenceEngine.extractTopology = async () => {};
            StorageRouter.getMemoryCollection       = async () => null;

            await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => []
            });

            expect(sessionUpdatePayloads.length).toBe(1);
            const meta = sessionUpdatePayloads[0].metadatas[0];
            expect(meta.graphDigested).toBeUndefined();    // ingest failed → never falsely-digested
            expect(meta.deferReason).toBe('ingestion-failure');
            expect(meta.digestAttempts).toBe(6);            // 5 prior + this one
            expect(meta.digestState).toBe('undigested');    // TRANSIENT → keeps retrying, NOT bounded to `deferred`
        } finally {
            RemDigestion.findUndigestedSessions               = orig.findUndigested;
            RemDigestion.sessionsCollection                   = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession             = orig.inferTest;
            RemDigestion.inferConceptGraphGaps                = orig.inferConcept;
            RemDigestion.runGarbageCollection                 = orig.runGarbageCol;
            SemanticGraphExtractor.executeTriVectorExtraction = orig.triVector;
            MemorySessionIngestor.syncSessionToGraph          = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                       = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph               = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph           = orig.syncFs;
            TopologyInferenceEngine.extractTopology           = orig.extractTopo;
            StorageRouter.getMemoryCollection                 = orig.getMemory;
            RemDigestion.isProcessing                         = orig.isProcessing;
        }
    });

    test('processUndigestedSessions fault-isolates thrown per-session failures and digests remaining sessions (#13850)', async () => {
        const aiConfig                = (await import('../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        const AdrIngestor             = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor      = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        const mockSessions = [
            {
                id      : 'chroma-summary-poison',
                document: 'poison session payload',
                meta    : {sessionId: 'agent-session-poison', title: 'Poison Session'}
            },
            {
                id      : 'chroma-summary-good',
                document: 'good session payload',
                meta    : {sessionId: 'agent-session-good', title: 'Good Session'}
            }
        ];

        const sessionUpdatePayloads = [];
        let   conceptGapCalls       = 0;
        let   nlActionDigestCalls   = 0;
        let   garbageCalls          = 0;

        const orig = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            executeNlDigest   : RemDigestion.executeNLActionDigest,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            triVector         : SemanticGraphExtractor.executeTriVectorExtraction,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            conflictCount     : TopologyInferenceEngine.getTopologyConflictCount,
            getMemory         : StorageRouter.getMemoryCollection,
            isProcessing      : RemDigestion.isProcessing
        };

        try {
            RemDigestion.isProcessing = false;

            RemDigestion.findUndigestedSessions = async () => mockSessions;
            RemDigestion.sessionsCollection     = {
                update: async (payload) => { sessionUpdatePayloads.push(payload); }
            };
            StorageRouter.getMemoryCollection       = async () => null;
            RemDigestion.inferTestGapsFromSession   = async () => {};
            RemDigestion.executeNLActionDigest      = async () => { nlActionDigestCalls++; return {status: 'completed'}; };
            RemDigestion.inferConceptGraphGaps      = async () => { conceptGapCalls++; };
            RemDigestion.runGarbageCollection       = async () => { garbageCalls++; };
            MemorySessionIngestor.syncSessionToGraph = async () => ({errors: [], memoriesSkipped: 0, memoriesUpserted: 1});
            AdrIngestor.syncAdrsToGraph              = async () => ({});
            ConceptIngestor.syncConceptsToGraph     = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph = async () => {};
            TopologyInferenceEngine.extractTopology = async () => {};
            TopologyInferenceEngine.getTopologyConflictCount = async () => 0;

            SemanticGraphExtractor.executeTriVectorExtraction = async session => {
                if (session.meta.sessionId === 'agent-session-poison') {
                    throw new Error('simulated extractor crash');
                }

                return {session_artifact: {graph: {nodes: [], edges: []}}};
            };

            const result = await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => []
            });

            const poisonState = result.perSessionStates.find(item => item.sessionId === 'agent-session-poison'),
                  goodState   = result.perSessionStates.find(item => item.sessionId === 'agent-session-good');

            expect(poisonState).toBeDefined();
            expect(poisonState.triVector.status).toBe('failed');
            expect(poisonState.triVector.errorKind).toBe('simulated extractor crash');
            expect(poisonState.failureReasons).toContain('simulated extractor crash');
            expect(poisonState.graphDigestedFlag).toBe(false);

            expect(goodState).toBeDefined();
            expect(goodState.triVector.status).toBe('completed');
            expect(goodState.graphDigestedFlag).toBe(true);

            expect(sessionUpdatePayloads).toHaveLength(1);
            expect(sessionUpdatePayloads[0]).toEqual({
                ids      : ['chroma-summary-good'],
                metadatas: [{graphDigested: true, digestState: 'digested'}]
            });
            expect(nlActionDigestCalls).toBe(1);
            expect(conceptGapCalls).toBe(1);
            expect(garbageCalls).toBe(1);
        } finally {
            RemDigestion.findUndigestedSessions               = orig.findUndigested;
            RemDigestion.sessionsCollection                   = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession             = orig.inferTest;
            RemDigestion.executeNLActionDigest                = orig.executeNlDigest;
            RemDigestion.inferConceptGraphGaps                = orig.inferConcept;
            RemDigestion.runGarbageCollection                 = orig.runGarbageCol;
            SemanticGraphExtractor.executeTriVectorExtraction = orig.triVector;
            MemorySessionIngestor.syncSessionToGraph          = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                       = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph               = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph           = orig.syncFs;
            TopologyInferenceEngine.extractTopology           = orig.extractTopo;
            TopologyInferenceEngine.getTopologyConflictCount  = orig.conflictCount;
            StorageRouter.getMemoryCollection                 = orig.getMemory;
            RemDigestion.isProcessing                         = orig.isProcessing;
        }
    });

    test('Sub 9 hypothesis 9 (PRIMARY): real RemDigestion→SemanticGraphExtractor integration — empty-response overflow keeps the session undigested + surfaces friction, not silently completed (#12075)', async () => {
        // Integration complement to the Phase-A isolated extractor test
        // (SemanticGraphExtractor.spec `Sub 9 hypotheses 9 and 11`). Phase-A stubs the service
        // choreography; this drives the REAL processUndigestedSessions → SemanticGraphExtractor
        // handoff so a genuine empty-response overflow at the provider boundary flows through
        // RemDigestion's typed failure handling. Per the Sub-9 avoided-trap, only the
        // peripheral pipeline phases (ingestors / topology / gap inference / golden-path / GC),
        // the storage backend, and the LLM boundary are neutralized — the RemDigestion↔
        // SemanticGraphExtractor choreography under test runs real. Hypothesis 9 (PRIMARY),
        // Discussion silent-failure enumeration §2.4.
        const aiConfig                = (await import('../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        const AdrIngestor             = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor      = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;
        const {clearAggregatedFrictions, getAggregatedFrictions} =
            await import('../../../../../ai/services/memory-core/helpers/consumerFrictionHelper.mjs');

        const mockSession = {
            id      : 'chroma-summary-empty-overflow',
            document: 'Short episodic payload for the silent empty-response overflow integration guard.',
            meta    : {sessionId: 'agent-session-empty-overflow', title: 'Empty-overflow session'}
        };

        let sessionUpdates = 0;

        const orig = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            conflictCount     : TopologyInferenceEngine.getTopologyConflictCount,
            getMemory         : StorageRouter.getMemoryCollection,
            generate          : OpenAiCompatible.prototype.generate,
            isProcessing      : RemDigestion.isProcessing
        };

        try {
            clearAggregatedFrictions();

            RemDigestion.isProcessing = false;

            // Storage backend (in-memory) — NOT the choreography under test.
            RemDigestion.findUndigestedSessions = async () => [mockSession];
            RemDigestion.sessionsCollection     = {
                update: async () => { sessionUpdates++; }
            };
            StorageRouter.getMemoryCollection   = async () => null;

            // Peripheral pipeline phases neutralized (not the RemDigestion↔SemanticGraphExtractor handoff).
            RemDigestion.inferTestGapsFromSession    = async () => {};
            RemDigestion.inferConceptGraphGaps       = async () => {};
            RemDigestion.runGarbageCollection        = async () => {};
            MemorySessionIngestor.syncSessionToGraph = async () => ({errors: [], memoriesUpserted: 0, memoriesSkipped: 0});
            AdrIngestor.syncAdrsToGraph              = async () => ({});
            ConceptIngestor.syncConceptsToGraph      = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph  = async () => {};
            TopologyInferenceEngine.extractTopology  = async () => {};
            TopologyInferenceEngine.getTopologyConflictCount = async () => 0;

            // THE H9 TRIGGER: the provider boundary streams an empty body (LM Studio silent-overflow
            // signature). SemanticGraphExtractor.executeTriVectorExtraction runs REAL and must classify
            // this as context-overflow + return a typed under-band-choke descriptor (no retry amplification).
            OpenAiCompatible.prototype.generate = async function() { return {content: ''}; };

            const result = await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => []
            });

            // The REAL extractor returned a typed descriptor; assert RemDigestion propagated it.
            const sessionState = result.perSessionStates.find(s => s.sessionId === 'agent-session-empty-overflow');
            expect(sessionState).toBeDefined();
            expect(sessionState.triVector.status).toBe('failed');
            expect(sessionState.triVector.errorKind).toBe('under-band-choke');
            expect(sessionState.triVector.deferReason).toBe('under-band-choke');
            expect(sessionState.triVector.frictionSymptom).toBe('context-overflow');
            expect(sessionState.triVector.terminalForCadence).toBe(true);
            expect(sessionState.failureReasons.some(reason => reason.includes('Silent empty-response from provider'))).toBe(true);

            // graphDigested NOT set → session stays undigested for the next REM cycle, not silently masked.
            expect(sessionState.graphDigestedFlag).toBe(false);
            // The failed attempt is now TRACKED via a metadata update (digestState/digestAttempts/
            // deferReason) — but graphDigested stays unset, so the session is never falsely-digested.
            expect(sessionUpdates).toBe(1);

            // The real SemanticGraphExtractor surfaced the overflow as friction (not a silent drop).
            const friction = getAggregatedFrictions().find(item => item.assetRef === 'agent-session-empty-overflow');
            expect(friction).toBeDefined();
            expect(friction.symptom).toBe('context-overflow');
        } finally {
            RemDigestion.findUndigestedSessions              = orig.findUndigested;
            RemDigestion.sessionsCollection                  = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession            = orig.inferTest;
            RemDigestion.inferConceptGraphGaps               = orig.inferConcept;
            RemDigestion.runGarbageCollection                = orig.runGarbageCol;
            MemorySessionIngestor.syncSessionToGraph         = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                      = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph              = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph          = orig.syncFs;
            TopologyInferenceEngine.extractTopology          = orig.extractTopo;
            TopologyInferenceEngine.getTopologyConflictCount = orig.conflictCount;
            StorageRouter.getMemoryCollection                = orig.getMemory;
            OpenAiCompatible.prototype.generate              = orig.generate;
            RemDigestion.isProcessing                        = orig.isProcessing;
            clearAggregatedFrictions();
        }
    });

    test('Sub 9 hypothesis 11: real RemDigestion→SemanticGraphExtractor integration — JSON-repair exhaustion keeps the session undigested, not silently completed (#12075)', async () => {
        // Integration complement to the isolated JSON-repair retry test (which calls the extractor
        // directly and exercises success-after-retry). Here the provider returns malformed JSON
        // on every attempt, so the REAL extractor exhausts its retry budget through the REAL
        // processUndigestedSessions choreography and returns a typed schema-failure descriptor —
        // and RemDigestion must record the failure + keep the session undigested rather than mask it behind graphDigested.
        // Only peripheral phases + storage + the LLM boundary are neutralized. Hypothesis 11,
        // Discussion silent-failure enumeration §2.4.
        const aiConfig                = (await import('../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        const AdrIngestor             = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor      = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        const mockSession = {
            id      : 'chroma-summary-json-exhaustion',
            document: 'Short episodic payload for the JSON-repair-exhaustion integration guard.',
            meta    : {sessionId: 'agent-session-json-exhaustion', title: 'JSON-exhaustion session'}
        };

        let sessionUpdates  = 0;
        let invocationCount = 0;

        const orig = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            conflictCount     : TopologyInferenceEngine.getTopologyConflictCount,
            getMemory         : StorageRouter.getMemoryCollection,
            generate          : OpenAiCompatible.prototype.generate,
            isProcessing      : RemDigestion.isProcessing
        };

        try {
            RemDigestion.isProcessing = false;

            // Storage backend (in-memory) — NOT the choreography under test.
            RemDigestion.findUndigestedSessions = async () => [mockSession];
            RemDigestion.sessionsCollection     = {
                update: async () => { sessionUpdates++; }
            };
            StorageRouter.getMemoryCollection   = async () => null;

            // Peripheral pipeline phases neutralized (not the RemDigestion↔SemanticGraphExtractor handoff).
            RemDigestion.inferTestGapsFromSession    = async () => {};
            RemDigestion.inferConceptGraphGaps       = async () => {};
            RemDigestion.runGarbageCollection        = async () => {};
            MemorySessionIngestor.syncSessionToGraph = async () => ({errors: [], memoriesUpserted: 0, memoriesSkipped: 0});
            AdrIngestor.syncAdrsToGraph              = async () => ({});
            ConceptIngestor.syncConceptsToGraph      = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph  = async () => {};
            TopologyInferenceEngine.extractTopology  = async () => {};
            TopologyInferenceEngine.getTopologyConflictCount = async () => 0;

            // THE H11 TRIGGER: provider returns unparseable JSON on every attempt. The REAL extractor
            // runs its full retry budget (no valid payload ever) and returns a typed descriptor.
            OpenAiCompatible.prototype.generate = async function() {
                invocationCount++;
                return {content: '```json\n{ "a2a_version": "1.0", "agent_id": "Antigravity" '}; // truncated, never valid
            };

            const result = await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => []
            });

            // The real retry loop ran to exhaustion through the real choreography.
            expect(invocationCount).toBeGreaterThan(1);

            // The REAL extractor returned a typed descriptor; assert RemDigestion propagated it.
            const sessionState = result.perSessionStates.find(s => s.sessionId === 'agent-session-json-exhaustion');
            expect(sessionState).toBeDefined();
            expect(sessionState.triVector.status).toBe('failed');
            expect(sessionState.triVector.errorKind).toBe('schema-failure');
            expect(sessionState.triVector.deferReason).toBe('schema-failure');
            expect(sessionState.triVector.frictionSymptom).toBe('parse-failure');
            expect(sessionState.triVector.terminalForCadence).toBe(true);
            expect(sessionState.failureReasons.some(reason => reason.includes('Tri-Vector schema validation failed'))).toBe(true);

            // graphDigested NOT set → session stays undigested for the next REM cycle, not silently masked.
            expect(sessionState.graphDigestedFlag).toBe(false);
            // The failed attempt is now TRACKED via a metadata update (digestState/digestAttempts/
            // deferReason) — but graphDigested stays unset, so the session is never falsely-digested.
            expect(sessionUpdates).toBe(1);
        } finally {
            RemDigestion.findUndigestedSessions              = orig.findUndigested;
            RemDigestion.sessionsCollection                  = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession            = orig.inferTest;
            RemDigestion.inferConceptGraphGaps               = orig.inferConcept;
            RemDigestion.runGarbageCollection                = orig.runGarbageCol;
            MemorySessionIngestor.syncSessionToGraph         = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                      = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph              = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph          = orig.syncFs;
            TopologyInferenceEngine.extractTopology          = orig.extractTopo;
            TopologyInferenceEngine.getTopologyConflictCount = orig.conflictCount;
            StorageRouter.getMemoryCollection                = orig.getMemory;
            OpenAiCompatible.prototype.generate              = orig.generate;
            RemDigestion.isProcessing                        = orig.isProcessing;
        }
    });

    test('processUndigestedSessions rethrows garbage-collection failures (#11698)', async () => {
        const aiConfig = (await import('../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;

        const orig = {
            findUndigested: RemDigestion.findUndigestedSessions,
            runGarbageCol : RemDigestion.runGarbageCollection,
            loggerError   : RemDigestion.logger.error,
            isProcessing  : RemDigestion.isProcessing
        };

        const errors = [];

        try {
            RemDigestion.isProcessing = false;

            RemDigestion.findUndigestedSessions = async () => [];
            RemDigestion.runGarbageCollection   = async () => {
                throw new Error('simulated apoptosis failure');
            };
            RemDigestion.logger.error = (...args) => { errors.push(args); };

            await expect(RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => []
            })).rejects.toThrow('simulated apoptosis failure');

            expect(RemDigestion.isProcessing).toBe(false);
            expect(errors.some(args => args[0] === '[RemDigestion] Failed to process undigested sessions:')).toBe(true);
        } finally {
            RemDigestion.findUndigestedSessions = orig.findUndigested;
            RemDigestion.runGarbageCollection   = orig.runGarbageCol;
            RemDigestion.logger.error           = orig.loggerError;
            RemDigestion.isProcessing           = orig.isProcessing;
        }
    });

    test('should retry extraction on malformed JSON payload up to 3 times to fix #9913', async () => {
        let   executionCount = 0;
        const baseGenerate   = OpenAiCompatible.prototype.generate;

        // Mock to fail twice with invalid JSON, then succeed on the 3rd attempt
        OpenAiCompatible.prototype.generate = async function(messages) {
            executionCount++;
            providerPrompt = messages; // Save for assertion

            if (executionCount < 3) {
                // Return malformed payload mimicking local hallucination
                return {
                    content: "```json\n{ \"a2a_version\": \"1.0\", \"agent_id\": \"Antigravity\" " // Unfinished, no graph
                };
            }

            // On attempt 3, return valid Tri-Vector
            return {
                content: JSON.stringify({
                    a2a_version     : "1.0",
                    agent_id        : "Antigravity",
                    session_artifact: {
                        graph: {
                            nodes: [],
                            edges: []
                        }
                    }
                })
            };
        };

        snapshotAiConfig(aiConfig, {
            graphProvider: 'openAiCompatible'
        });

        try {
            const session = {
                meta    : { sessionId: 'playwright-retry-test' },
                document: "Mock episodic history"
            };

            const result = await SemanticGraphExtractor.executeTriVectorExtraction(session);

            // Assert that the LLM was called 3 times natively due to the retry loop wrapping
            expect(executionCount).toBe(3);

            // Assert the returned result is strictly not null since attempt 3 passed
            expect(result).not.toBeNull();
            expect(result.session_artifact).toBeDefined();

            // Check if the feedback logic was appended to the provider messages
            const lastMessage = providerPrompt[providerPrompt.length - 1];
            expect(lastMessage.role).toBe('user');
            expect(lastMessage.content).toContain('failed internal schema validation');
        } finally {
            OpenAiCompatible.prototype.generate = baseGenerate;
        }
    });

    test('operator-paused chat lane skips REM extraction and mid-extraction pause never consumes the 3 digestAttempts', async () => {
        const {writeModelLaneDecision} = await import('../../../../../ai/services/graph/lmsModelLaneStore.mjs');
        const AdrIngestor              = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor          = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor       = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine  = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        const laneDir        = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-rem-chat-lane-pause-'));
        const laneRecordPath = path.join(laneDir, 'lms-model-lanes.json');
        const mockSession    = {
            id      : 'chroma-summary-chat-paused',
            document: 'session history',
            meta    : {sessionId: 'agent-session-chat-paused', title: 'Chat pause session', digestAttempts: 2}
        };

        const sessionUpdatePayloads = [];
        let   triVectorCalls        = 0;
        const orig                  = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            triVector         : SemanticGraphExtractor.executeTriVectorExtraction,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            getMemory         : StorageRouter.getMemoryCollection,
            isProcessing      : RemDigestion.isProcessing
        };

        const restoreGraphProvider = snapshotAiConfig(aiConfig, {graphProvider: 'openAiCompatible'});

        try {
            RemDigestion.isProcessing             = false;
            RemDigestion.findUndigestedSessions   = async () => [mockSession];
            RemDigestion.sessionsCollection       = {update: async payload => { sessionUpdatePayloads.push(payload); }};
            RemDigestion.inferTestGapsFromSession = async () => {};
            RemDigestion.inferConceptGraphGaps    = async () => {};
            RemDigestion.runGarbageCollection     = async () => {};

            MemorySessionIngestor.syncSessionToGraph = async () => ({errors: [], memoriesSkipped: 0, memoriesUpserted: 1});
            AdrIngestor.syncAdrsToGraph              = async () => ({});
            ConceptIngestor.syncConceptsToGraph      = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph  = async () => {};
            TopologyInferenceEngine.extractTopology  = async () => {};
            StorageRouter.getMemoryCollection        = async () => null;

            // 1. Pre-paused chat lane: repeated REM passes skip cleanly and burn 0 attempts.
            await writeModelLaneDecision({recordPath: laneRecordPath, lane: 'chat', enabled: false, by: 'owner:github:1'});
            SemanticGraphExtractor.executeTriVectorExtraction = async () => {
                triVectorCalls++;
                return {ok: false, deferReason: 'provider-unavailable', terminalForCadence: true};
            };

            for (let i = 0; i < 4; i++) {
                const res = await RemDigestion.processUndigestedSessions({
                    fetchProviderModelIds: async () => [],
                    laneRecordPath
                });
                expect(res.skipped).toBe(true);
                expect(res.reasonCode).toBe('chat-lane-paused');
            }
            expect(triVectorCalls).toBe(0);
            expect(sessionUpdatePayloads).toHaveLength(0);

            // 2. Chat lane switched OFF mid-extraction: extractor fails during unload, yet digestAttempts stays at 2 (not 3 / undigestible).
            await writeModelLaneDecision({recordPath: laneRecordPath, lane: 'chat', enabled: true, by: 'owner:github:1'});
            SemanticGraphExtractor.executeTriVectorExtraction = async () => {
                triVectorCalls++;
                await writeModelLaneDecision({recordPath: laneRecordPath, lane: 'chat', enabled: false, by: 'owner:github:1'});
                return {ok: false, deferReason: 'under-band-choke', terminalForCadence: true, evidence: {attempts: 1, note: 'model unloaded'}};
            };

            const midPauseRes = await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => [],
                laneRecordPath
            });
            expect(triVectorCalls).toBe(1);
            expect(sessionUpdatePayloads).toHaveLength(0);
            expect(midPauseRes.perSessionStates[0]).toMatchObject({
                digestState   : 'undigested',
                deferReason   : 'chat-lane-paused',
                digestAttempts: 2
            });
        } finally {
            restoreGraphProvider();
            RemDigestion.findUndigestedSessions               = orig.findUndigested;
            RemDigestion.sessionsCollection                   = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession             = orig.inferTest;
            RemDigestion.inferConceptGraphGaps                = orig.inferConcept;
            RemDigestion.runGarbageCollection                 = orig.runGarbageCol;
            SemanticGraphExtractor.executeTriVectorExtraction = orig.triVector;
            MemorySessionIngestor.syncSessionToGraph          = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                       = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph               = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph           = orig.syncFs;
            TopologyInferenceEngine.extractTopology           = orig.extractTopo;
            StorageRouter.getMemoryCollection                 = orig.getMemory;
            RemDigestion.isProcessing                         = orig.isProcessing;
            fs.rmSync(laneDir, {recursive: true, force: true});
        }
    });

    test('processUndigestedSessions passes explicit multi-repo KNOWN_CUT_REPOSITORIES sources to adrIngestor.syncAdrsToGraph (#3161)', async () => {
        const AdrIngestor              = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor          = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor       = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine  = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;
        const {KNOWN_CUT_REPOSITORIES} = await import('../../../../../ai/services/shared/adrIdentityCodec.mjs');

        const capturedCalls = [];
        const mockSession   = {
            id      : 'sess-adr-sources-1',
            document: 'mock-document',
            meta    : {sessionId: 'sess-adr-sources-1', title: 'Mock ADR Sync Session'}
        };

        const orig = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            executeNlDigest   : RemDigestion.executeNLActionDigest,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            triVector         : SemanticGraphExtractor.executeTriVectorExtraction,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            getMemory         : StorageRouter.getMemoryCollection,
            isProcessing      : RemDigestion.isProcessing
        };

        try {
            RemDigestion.isProcessing             = false;
            RemDigestion.findUndigestedSessions   = async () => [mockSession];
            RemDigestion.sessionsCollection       = {update: async () => {}};
            RemDigestion.inferTestGapsFromSession = async () => {};
            RemDigestion.executeNLActionDigest    = async () => ({status: 'completed'});
            RemDigestion.inferConceptGraphGaps    = async () => {};
            RemDigestion.runGarbageCollection     = async () => {};

            SemanticGraphExtractor.executeTriVectorExtraction = async () => ({session_artifact: {graph: {nodes: [], edges: []}}});
            MemorySessionIngestor.syncSessionToGraph          = async () => ({errors: [], memoriesSkipped: 0, memoriesUpserted: 0});
            AdrIngestor.syncAdrsToGraph                       = async opts => {
                capturedCalls.push(opts);
                return {adrsProcessed: 0, adrsUpserted: 0, errors: []};
            };
            ConceptIngestor.syncConceptsToGraph     = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph = async () => {};
            TopologyInferenceEngine.extractTopology = async () => {};
            StorageRouter.getMemoryCollection       = async () => null;

            await RemDigestion.processUndigestedSessions({
                fetchProviderModelIds: async () => []
            });

            expect(capturedCalls).toHaveLength(1);
            const {sources} = capturedCalls[0] || {};
            expect(Array.isArray(sources)).toBe(true);
            expect(sources.length).toBeGreaterThanOrEqual(1);

            const expectedBrain  = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo-agent-brain');
            const expectedEngine = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo');

            expect(sources[0]).toEqual({
                decisionsDir: 'learn/agentos/decisions',
                sourceRoot  : path.resolve(aiConfig.neoRootDir),
                repository  : expectedBrain
            });

            const engineDecisionsDir = path.resolve(aiConfig.neoRootDir, 'node_modules/neo.mjs/learn/agentos/decisions');
            if (fs.existsSync(engineDecisionsDir)) {
                expect(sources).toHaveLength(2);
                expect(sources[1]).toEqual({
                    decisionsDir: 'learn/agentos/decisions',
                    sourceRoot  : path.resolve(aiConfig.neoRootDir, 'node_modules/neo.mjs'),
                    repository  : expectedEngine
                });
            }
        } finally {
            RemDigestion.findUndigestedSessions               = orig.findUndigested;
            RemDigestion.sessionsCollection                   = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession             = orig.inferTest;
            RemDigestion.executeNLActionDigest                = orig.executeNlDigest;
            RemDigestion.inferConceptGraphGaps                = orig.inferConcept;
            RemDigestion.runGarbageCollection                 = orig.runGarbageCol;
            SemanticGraphExtractor.executeTriVectorExtraction = orig.triVector;
            MemorySessionIngestor.syncSessionToGraph          = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                       = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph               = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph           = orig.syncFs;
            TopologyInferenceEngine.extractTopology           = orig.extractTopo;
            StorageRouter.getMemoryCollection                 = orig.getMemory;
            RemDigestion.isProcessing                         = orig.isProcessing;
        }
    });

    test('adrIngest phase reports per-repository admitted/refused/failed counts to finishPhase and marks failed on refusals or errors (#3161 RA-2)', async () => {
        const AdrIngestor             = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor      = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        const warnings    = [];
        const mockSession = {
            id      : 'sess-adr-phase-counts',
            document: 'mock-document',
            meta    : {sessionId: 'sess-adr-phase-counts', title: 'Mock ADR Phase Counts Session'}
        };

        const orig = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            executeNlDigest   : RemDigestion.executeNLActionDigest,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            triVector         : SemanticGraphExtractor.executeTriVectorExtraction,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            getMemory         : StorageRouter.getMemoryCollection,
            loggerWarn        : RemDigestion.logger.warn,
            isProcessing      : RemDigestion.isProcessing
        };

        try {
            RemDigestion.isProcessing             = false;
            RemDigestion.findUndigestedSessions   = async () => [mockSession];
            RemDigestion.sessionsCollection       = {update: async () => {}};
            RemDigestion.inferTestGapsFromSession = async () => {};
            RemDigestion.executeNLActionDigest    = async () => ({status: 'completed'});
            RemDigestion.inferConceptGraphGaps    = async () => {};
            RemDigestion.runGarbageCollection     = async () => {};

            SemanticGraphExtractor.executeTriVectorExtraction = async () => ({session_artifact: {graph: {nodes: [], edges: []}}});
            MemorySessionIngestor.syncSessionToGraph          = async () => ({errors: [], memoriesSkipped: 0, memoriesUpserted: 0});
            ConceptIngestor.syncConceptsToGraph               = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph           = async () => {};
            TopologyInferenceEngine.extractTopology           = async () => {};
            StorageRouter.getMemoryCollection                 = async () => null;
            RemDigestion.logger.warn                          = (...args) => { warnings.push(args.join(' ')); };

            // 1. Sync with refused & failed ADRs across repositories -> phase status is 'failed' (never bare 'completed') with per-repo numbers.
            AdrIngestor.syncAdrsToGraph = async () => ({
                adrsProcessed: 48,
                adrsUpserted : 45,
                adrsSkipped  : 1,
                refused      : [{
                    file     : '0044-bad-alias.md',
                    namespace: 'neomjs/neo',
                    code     : 'ADR_PARSE_ERROR',
                    message  : 'invalid alias'
                }],
                errors       : ['[0044-bad-alias.md] invalid alias', '[0045-write.md] graph write failed'],
                perRepository: {
                    'neomjs/neo-agent-brain': {
                        namespace   : 'neomjs/neo-agent-brain',
                        repositoryId: '1344062228',
                        processed   : 33,
                        admitted    : 32,
                        upserted    : 31,
                        skipped     : 1,
                        refused     : 0,
                        failed      : 1
                    },
                    'neomjs/neo': {
                        namespace   : 'neomjs/neo',
                        repositoryId: '220867748',
                        processed   : 15,
                        admitted    : 14,
                        upserted    : 14,
                        skipped     : 0,
                        refused     : 1,
                        failed      : 0
                    }
                }
            });

            const failedRun   = await RemDigestion.processUndigestedSessions({fetchProviderModelIds: async () => []});
            const failedPhase = failedRun.perPhaseStates.find(phase => phase.phase === 'adrIngest');

            expect(failedPhase).toMatchObject({
                phase  : 'adrIngest',
                status : 'failed',
                details: {
                    processed : 48,
                    admitted  : 46,
                    upserted  : 45,
                    skipped   : 1,
                    refused   : 1,
                    failed    : 1,
                    errorCount: 2,
                    perRepository: {
                        'neomjs/neo-agent-brain': {admitted: 32, refused: 0, failed: 1},
                        'neomjs/neo'            : {admitted: 14, refused: 1, failed: 0}
                    }
                }
            });
            expect(warnings.some(msg => msg.includes('ADR graph sync reported refusals/failures'))).toBe(true);

            // 2. Clean sync -> phase status is 'completed' and still carries per-repository counts.
            warnings.length = 0;
            AdrIngestor.syncAdrsToGraph = async () => ({
                adrsProcessed: 48,
                adrsUpserted : 48,
                adrsSkipped  : 0,
                refused      : [],
                errors       : [],
                perRepository: {
                    'neomjs/neo-agent-brain': {
                        namespace   : 'neomjs/neo-agent-brain',
                        repositoryId: '1344062228',
                        processed   : 33,
                        admitted    : 33,
                        upserted    : 33,
                        skipped     : 0,
                        refused     : 0,
                        failed      : 0
                    },
                    'neomjs/neo': {
                        namespace   : 'neomjs/neo',
                        repositoryId: '220867748',
                        processed   : 15,
                        admitted    : 15,
                        upserted    : 15,
                        skipped     : 0,
                        refused     : 0,
                        failed      : 0
                    }
                }
            });

            const cleanRun   = await RemDigestion.processUndigestedSessions({fetchProviderModelIds: async () => []});
            const cleanPhase = cleanRun.perPhaseStates.find(phase => phase.phase === 'adrIngest');

            expect(cleanPhase).toMatchObject({
                phase  : 'adrIngest',
                status : 'completed',
                details: {
                    processed: 48,
                    admitted : 48,
                    refused  : 0,
                    failed   : 0,
                    perRepository: {
                        'neomjs/neo-agent-brain': {admitted: 33, refused: 0, failed: 0},
                        'neomjs/neo'            : {admitted: 15, refused: 0, failed: 0}
                    }
                }
            });
        } finally {
            RemDigestion.findUndigestedSessions               = orig.findUndigested;
            RemDigestion.sessionsCollection                   = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession             = orig.inferTest;
            RemDigestion.executeNLActionDigest                = orig.executeNlDigest;
            RemDigestion.inferConceptGraphGaps                = orig.inferConcept;
            RemDigestion.runGarbageCollection                 = orig.runGarbageCol;
            SemanticGraphExtractor.executeTriVectorExtraction = orig.triVector;
            MemorySessionIngestor.syncSessionToGraph          = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                       = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph               = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph           = orig.syncFs;
            TopologyInferenceEngine.extractTopology           = orig.extractTopo;
            StorageRouter.getMemoryCollection                 = orig.getMemory;
            RemDigestion.logger.warn                          = orig.loggerWarn;
            RemDigestion.isProcessing                         = orig.isProcessing;
        }
    });

    test('adrIngest phase marks skipped with reason when zero ADR sources exist on disk (#3161 RA-2)', async () => {
        const tier1AiConfig           = (await import('../../../../../ai/config.template.mjs')).default;
        const AdrIngestor             = (await import('../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        const ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        const FileSystemIngestor      = (await import('../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        const TopologyInferenceEngine = (await import('../../../../../ai/services/graph/TopologyInferenceEngine.mjs')).default;

        const emptyBrainRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-rem-no-adrs-'));
        const warnings       = [];
        let   syncCalls      = 0;
        const mockSession    = {
            id      : 'sess-adr-no-sources',
            document: 'mock-document',
            meta    : {sessionId: 'sess-adr-no-sources', title: 'Mock No ADR Sources Session'}
        };

        const orig = {
            findUndigested    : RemDigestion.findUndigestedSessions,
            sessionsCollection: RemDigestion.sessionsCollection,
            inferTest         : RemDigestion.inferTestGapsFromSession,
            executeNlDigest   : RemDigestion.executeNLActionDigest,
            inferConcept      : RemDigestion.inferConceptGraphGaps,
            runGarbageCol     : RemDigestion.runGarbageCollection,
            triVector         : SemanticGraphExtractor.executeTriVectorExtraction,
            syncSession       : MemorySessionIngestor.syncSessionToGraph,
            syncAdrs          : AdrIngestor.syncAdrsToGraph,
            syncConcepts      : ConceptIngestor.syncConceptsToGraph,
            syncFs            : FileSystemIngestor.syncWorkspaceToGraph,
            extractTopo       : TopologyInferenceEngine.extractTopology,
            getMemory         : StorageRouter.getMemoryCollection,
            loggerWarn        : RemDigestion.logger.warn,
            isProcessing      : RemDigestion.isProcessing
        };

        const restoreRoot = snapshotAiConfig(tier1AiConfig, {neoRootDir: emptyBrainRoot});

        try {
            RemDigestion.isProcessing             = false;
            RemDigestion.findUndigestedSessions   = async () => [mockSession];
            RemDigestion.sessionsCollection       = {update: async () => {}};
            RemDigestion.inferTestGapsFromSession = async () => {};
            RemDigestion.executeNLActionDigest    = async () => ({status: 'completed'});
            RemDigestion.inferConceptGraphGaps    = async () => {};
            RemDigestion.runGarbageCollection     = async () => {};

            SemanticGraphExtractor.executeTriVectorExtraction = async () => ({session_artifact: {graph: {nodes: [], edges: []}}});
            MemorySessionIngestor.syncSessionToGraph          = async () => ({errors: [], memoriesSkipped: 0, memoriesUpserted: 0});
            AdrIngestor.syncAdrsToGraph                       = async () => { syncCalls++; return {}; };
            ConceptIngestor.syncConceptsToGraph               = async () => ({});
            FileSystemIngestor.syncWorkspaceToGraph           = async () => {};
            TopologyInferenceEngine.extractTopology           = async () => {};
            StorageRouter.getMemoryCollection                 = async () => null;
            RemDigestion.logger.warn                          = (...args) => { warnings.push(args.join(' ')); };

            const run   = await RemDigestion.processUndigestedSessions({fetchProviderModelIds: async () => []});
            const phase = run.perPhaseStates.find(item => item.phase === 'adrIngest');

            expect(syncCalls).toBe(0);
            expect(phase).toMatchObject({
                phase  : 'adrIngest',
                status : 'skipped',
                details: {
                    reason       : 'no-adr-sources',
                    reasonCode   : 'no-adr-sources',
                    admitted     : 0,
                    refused      : 0,
                    failed       : 0,
                    perRepository: {}
                }
            });
            expect(warnings.some(msg => msg.includes('no-adr-sources'))).toBe(true);
        } finally {
            restoreRoot();
            RemDigestion.findUndigestedSessions               = orig.findUndigested;
            RemDigestion.sessionsCollection                   = orig.sessionsCollection;
            RemDigestion.inferTestGapsFromSession             = orig.inferTest;
            RemDigestion.executeNLActionDigest                = orig.executeNlDigest;
            RemDigestion.inferConceptGraphGaps                = orig.inferConcept;
            RemDigestion.runGarbageCollection                 = orig.runGarbageCol;
            SemanticGraphExtractor.executeTriVectorExtraction = orig.triVector;
            MemorySessionIngestor.syncSessionToGraph          = orig.syncSession;
            AdrIngestor.syncAdrsToGraph                       = orig.syncAdrs;
            ConceptIngestor.syncConceptsToGraph               = orig.syncConcepts;
            FileSystemIngestor.syncWorkspaceToGraph           = orig.syncFs;
            TopologyInferenceEngine.extractTopology           = orig.extractTopo;
            StorageRouter.getMemoryCollection                 = orig.getMemory;
            RemDigestion.logger.warn                          = orig.loggerWarn;
            RemDigestion.isProcessing                         = orig.isProcessing;
            fs.rmSync(emptyBrainRoot, {recursive: true, force: true});
        }
    });

    test('spec has zero shared-config mutations under the B4 lint gate (#1098)', () => {
        const source = fs.readFileSync(__filename, 'utf8');
        expect(findSharedConfigMutations(source)).toEqual([]);
    });
});
