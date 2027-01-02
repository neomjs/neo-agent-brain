import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'ConceptNeighborhoodProbeTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect} from '@playwright/test';
import Database       from 'better-sqlite3';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import CoreDatabase   from '../../../../../../ai/graph/Database.mjs';
import SQLite         from '../../../../../../ai/graph/storage/SQLite.mjs';

import {
    CONTRACT_AXES,
    applyPrivacyContract,
    buildConceptProbeReport,
    conceptClusterKey,
    detectAxisPresence,
    findAliasCluster,
    readRawNodeEdges,
    renderConceptProbeMarkdown,
    walkConceptNeighborhood
} from '../../../../../../ai/services/graph/conceptNeighborhoodProbe.mjs';

/**
 * Hermetic in-memory SQLite GraphService fixture exposing exactly the seams the probe consumes. `nodes`
 * start in the cache; `stored` nodes are in storage only until `db.getNode` reads one and caches it, as
 * the real Database does. Any write-path access fails the test, enforcing the probe's zero-write contract.
 */
function createGraphServiceFixture({edges = [], nodes = [], stored = [], failOnWrite = null} = {}) {
    const
        nodeMap   = new Map(nodes.map(n => [n.id, n])),
        storedMap = new Map(stored.map(n => [n.id, n])),
        sqlite    = new Database(':memory:');

    sqlite.exec(`
        CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT);
        CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, target TEXT, type TEXT, data TEXT);
    `);

    const
        insertNode = sqlite.prepare('INSERT OR REPLACE INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)'),
        insertEdge = sqlite.prepare('INSERT INTO Edges (id, user_id, source, target, type, data) VALUES (?, NULL, ?, ?, ?, ?)');

    for (const n of [...nodes, ...stored]) {
        insertNode.run(n.id, JSON.stringify({id: n.id, label: n.label, properties: n.properties || {}}))
    }

    for (const e of edges) {
        insertEdge.run(e.id, e.source, e.target, e.type, JSON.stringify({properties: e.properties || {}}))
    }

    return {
        db: {
            storage: {
                db: sqlite
            },
            nodes: {
                get: id => nodeMap.get(id) || null
            },
            getNode(id) {
                if (!nodeMap.has(id) && storedMap.has(id)) nodeMap.set(id, storedMap.get(id));

                return nodeMap.get(id) || null
            },
            addEdge: () => {
                (failOnWrite || (() => { throw new Error('probe wrote an edge') }))()
            }
        },
        upsertNode() {
            (failOnWrite || (() => { throw new Error('probe wrote a node') }))()
        },
        listNodeRecordsByType({type}) {
            return {records: [...nodes, ...stored].filter(n => n.label === type).map(n => ({id: n.id}))}
        }
    }
}

const FIXTURE = () => createGraphServiceFixture({
    nodes: [
        {id: 'golden-path',                    label: 'CONCEPT'},
        {id: 'CONCEPT:GoldenPath',             label: 'CONCEPT'},
        {id: 'CONCEPT:Golden Path Synthesis',  label: 'CONCEPT'},
        {id: 'file:src/a.mjs',                 label: 'FILE'},
        {id: 'mem-1',                          label: 'MEMORY'},
        {id: 'issue-1',                        label: 'ISSUE'}
    ],
    edges: [
        {id: 'e1', source: 'golden-path', target: 'file:src/a.mjs', type: 'IMPLEMENTED_BY',
            properties: {weight: 0.83, sourceTier: 'digest'}},
        {id: 'e2', source: 'mem-1', target: 'golden-path', type: 'TAGGED_CONCEPT',
            properties: {weight: 1.0, userId: 'neo-opus-vega'}},
        {id: 'e3', source: 'CONCEPT:GoldenPath', target: 'issue-1', type: 'RESOLVES',
            properties: {weight: 2.0}}
    ]
});

test.describe('Neo.ai.services.graph.conceptNeighborhoodProbe (#14474)', () => {

    test('conceptClusterKey folds all three minted id-conventions onto one cluster key', () => {
        expect(conceptClusterKey('CONCEPT:GoldenPath')).toBe('golden-path');
        expect(conceptClusterKey('golden-path')).toBe('golden-path');
        expect(conceptClusterKey('CONCEPT:Golden Path')).toBe('golden-path');
        expect(conceptClusterKey('CLASS:DreamPipeline')).toBe('dream-pipeline');
        expect(conceptClusterKey('dream-pipeline')).toBe('dream-pipeline');
    });

    test('readRawNodeEdges surfaces the FULL stored property set the getNeighbors projection drops', () => {
        const rows = readRawNodeEdges({graphService: FIXTURE(), nodeId: 'golden-path'});

        expect(rows).toHaveLength(2);

        const e1 = rows.find(r => r.id === 'e1');

        // The projection exposes only weight; the raw read must surface sourceTier too.
        expect(e1.propertyKeys).toEqual(['sourceTier', 'weight']);
        expect(e1.properties.sourceTier).toBe('digest');
        expect(typeof e1.readAt).toBe('string');
        expect(Date.parse(e1.readAt)).not.toBeNaN();
    });

    test('detectAxisPresence distinguishes absent-in-storage from present, per contract axis', () => {
        const withFidelity = detectAxisPresence({weight: 1, sourceTier: 'digest'});

        expect(withFidelity.fidelity).toEqual({present: true, keys: ['sourceTier']});
        expect(withFidelity.authority.present).toBe(false);
        expect(withFidelity.lifecycle.present).toBe(false);

        const bare = detectAxisPresence({weight: 1});

        for (const axis of Object.keys(CONTRACT_AXES)) {
            expect(bare[axis].present).toBe(false)
        }
    });

    test('walkConceptNeighborhood is bounded, stamped, and performs zero writes', () => {
        let   wrote   = false;
        const fixture = createGraphServiceFixture({
            stored: FIXTURE().listNodeRecordsByType({type: 'CONCEPT'}).records
                .map(r => ({id: r.id, label: 'CONCEPT'}))
                .concat([{id: 'file:src/a.mjs', label: 'FILE'}, {id: 'mem-1', label: 'MEMORY'}]),
            edges: [
                {id: 'e1', source: 'golden-path', target: 'file:src/a.mjs', type: 'IMPLEMENTED_BY', properties: {weight: 1}},
                {id: 'e2', source: 'mem-1', target: 'golden-path', type: 'TAGGED_CONCEPT', properties: {weight: 1}}
            ],
            failOnWrite: () => { wrote = true }
        });

        const walk = walkConceptNeighborhood({graphService: fixture, conceptId: 'golden-path', maxHops: 2, hopBudget: 3});

        expect(wrote).toBe(false);
        expect(walk.hops.length).toBeGreaterThan(0);
        expect(walk.hops.length).toBeLessThanOrEqual(3);
        expect(walk.hops.every(h => typeof h.readAt === 'string')).toBe(true);
        expect(walk.hops.every(h => h.axisPresence)).toBeTruthy();
        expect(walk.hops.every(h => h.neighborLabel !== 'UNKNOWN')).toBe(true); // every label came from storage
    });

    test('walkConceptNeighborhood labels a neighbor that is stored and not cached, and expands through it', () => {
        const fixture = createGraphServiceFixture({
            stored: [
                {id: 'c-root',    label: 'CONCEPT'},
                {id: 'c-sib',     label: 'CONCEPT'},
                {id: 'file-deep', label: 'FILE'}
            ],
            edges: [
                {id: 'r1', source: 'c-root', target: 'c-sib',     type: 'RELATES_TO',     properties: {weight: 1}},
                {id: 'a1', source: 'c-sib',  target: 'file-deep', type: 'IMPLEMENTED_BY', properties: {weight: 1}}
            ]
        });

        // the retrieval path's allow-list: an UNKNOWN neighbor is never expanded through
        const walk = walkConceptNeighborhood({
            graphService: fixture, conceptId: 'c-root', maxHops: 2, traversableLabels: ['CONCEPT']
        });

        // deterministic ORDER BY id orders depth-2 edge 'a1' (file-deep) before 'r1' (back to root)
        expect(walk.hops.map(h => [h.neighborId, h.neighborLabel])).toEqual([
            ['c-sib',     'CONCEPT'],
            ['file-deep', 'FILE'],
            ['c-root',    'CONCEPT']
        ]);
    });

    test('walkConceptNeighborhood rlsPredicate refuses a neighbor whose label came from storage — no hop, no expansion', () => {
        const
            seen    = [],
            fixture = createGraphServiceFixture({
                stored: [
                    {id: 'c-root',    label: 'CONCEPT'},
                    {id: 'c-open',    label: 'CONCEPT'},
                    {id: 'c-private', label: 'CONCEPT'},
                    {id: 'file-deep', label: 'FILE'}
                ],
                edges: [
                    {id: 'r1', source: 'c-root',    target: 'c-open',    type: 'RELATES_TO',     properties: {}},
                    {id: 'r2', source: 'c-root',    target: 'c-private', type: 'RELATES_TO',     properties: {}},
                    {id: 'a1', source: 'c-private', target: 'file-deep', type: 'IMPLEMENTED_BY', properties: {}}
                ]
            }),
            walk = walkConceptNeighborhood({
                graphService: fixture, conceptId: 'c-root', maxHops: 2,
                rlsPredicate: (neighborId, label) => {
                    seen.push(`${neighborId}:${label}`);
                    return neighborId !== 'c-private'
                }
            }),
            hopIds = walk.hops.map(h => h.neighborId);

        expect(seen).toContain('c-private:CONCEPT');
        expect(hopIds).toContain('c-open');
        expect(hopIds).not.toContain('c-private');
        expect(hopIds).not.toContain('file-deep');
    });

    test('walkConceptNeighborhood keeps UNKNOWN for a neighbor that is neither cached nor stored', () => {
        const fixture = createGraphServiceFixture({
            stored: [{id: 'c-root', label: 'CONCEPT'}],
            edges : [
                {id: 'r1', source: 'c-root', target: 'c-gone',    type: 'RELATES_TO',     properties: {}},
                {id: 'a1', source: 'c-gone', target: 'file-deep', type: 'IMPLEMENTED_BY', properties: {}}
            ]
        });

        const walk = walkConceptNeighborhood({
            graphService: fixture, conceptId: 'c-root', maxHops: 2, traversableLabels: ['CONCEPT']
        });

        expect(walk.hops.map(h => [h.neighborId, h.neighborLabel])).toEqual([['c-gone', 'UNKNOWN']]);
    });

    test('walkConceptNeighborhood takes a neighbor from db.getNode alone, never from the cache itself', () => {
        const fixture = createGraphServiceFixture({
            stored: [{id: 'c-sib', label: 'CONCEPT'}],
            edges : [
                {id: 'r1', source: 'c-root', target: 'c-sib',  type: 'RELATES_TO', properties: {}},
                {id: 'r2', source: 'c-root', target: 'c-gone', type: 'RELATES_TO', properties: {}}
            ]
        });

        fixture.db.nodes.get = () => { throw new Error('the walk read the cache itself') };

        const walk = walkConceptNeighborhood({graphService: fixture, conceptId: 'c-root', maxHops: 1});

        expect(walk.hops.map(h => h.neighborLabel)).toEqual(['CONCEPT', 'UNKNOWN']);
    });

    test('walkConceptNeighborhood traversableEdgeTypes gates expansion by edge.type — arbitrary edges do not carry the walk onward', () => {
        const makeFixture = () => createGraphServiceFixture({
            nodes: [
                {id: 'c-root',    label: 'CONCEPT'},
                {id: 'c-sib',     label: 'CONCEPT'},
                {id: 'sess-1',    label: 'SESSION'},
                {id: 'file-deep', label: 'FILE'},
                {id: 'mem-deep',  label: 'MEMORY'}
            ],
            edges: [
                {id: 'r1', source: 'c-root', target: 'c-sib',     type: 'RELATES_TO',     properties: {weight: 1}},
                {id: 'r2', source: 'c-root', target: 'sess-1',    type: 'DISCUSSED_IN',   properties: {weight: 1}},
                {id: 'a1', source: 'c-sib',  target: 'file-deep', type: 'IMPLEMENTED_BY', properties: {weight: 1}},
                {id: 's1', source: 'sess-1', target: 'mem-deep',  type: 'TAGGED_CONCEPT', properties: {weight: 1}}
            ]
        });

        // Allow-list EXCLUDES the arbitrary DISCUSSED_IN edge → sess-1 is recorded as a hop but never expanded,
        // so mem-deep (behind it) is unreachable; the RELATES_TO→IMPLEMENTED_BY retrieval path still reaches file-deep.
        const gated = walkConceptNeighborhood({
            graphService        : makeFixture(), conceptId: 'c-root', maxHops: 2, hopBudget: 20,
            traversableEdgeTypes: ['RELATES_TO', 'IMPLEMENTED_BY', 'TAGGED_CONCEPT']
        });
        const gatedIds = new Set(gated.hops.map(h => h.neighborId));

        expect(gatedIds.has('c-sib')).toBe(true);      // depth-1, retrieval-bearing edge
        expect(gatedIds.has('sess-1')).toBe(true);     // depth-1, recorded as a hop (provenance) even though arbitrary
        expect(gatedIds.has('file-deep')).toBe(true);  // depth-2 via the retrieval-bearing path
        expect(gatedIds.has('mem-deep')).toBe(false);  // behind DISCUSSED_IN — NOT carried onward

        // Default null = no edge-type gate: the arbitrary edge IS traversed → mem-deep reached (byte-identical to pre-mechanism).
        const ungatedIds = new Set(
            walkConceptNeighborhood({graphService: makeFixture(), conceptId: 'c-root', maxHops: 2, hopBudget: 20})
                .hops.map(h => h.neighborId)
        );

        expect(ungatedIds.has('mem-deep')).toBe(true);
    });

    test('walkConceptNeighborhood edgeRlsPredicate skips a foreign edge ENTIRELY — not a hop, never a parent/path, never expanded (#14504 edge-RLS)', () => {
        // c-root --RELATES_TO(own)--> c-visible   ·   c-root --RELATES_TO(other-tenant)--> c-foreign
        const makeFixture = () => createGraphServiceFixture({
            nodes: [
                {id: 'c-root',    label: 'CONCEPT'},
                {id: 'c-visible', label: 'CONCEPT'},
                {id: 'c-foreign', label: 'CONCEPT'}
            ],
            edges: [
                {id: 'e-own',     source: 'c-root', target: 'c-visible', type: 'RELATES_TO', properties: {userId: 'me'}},
                {id: 'e-foreign', source: 'c-root', target: 'c-foreign', type: 'RELATES_TO', properties: {userId: 'other-tenant'}}
            ]
        });

        // edge-RLS rejects the foreign-owned edge (mirrors isEdgeVisibleToRequester: own/null/shared visible)
        const gated = walkConceptNeighborhood({
            graphService    : makeFixture(), conceptId: 'c-root', maxHops: 2, hopBudget: 20,
            edgeRlsPredicate: edge => edge.properties?.userId !== 'other-tenant'
        });
        const gatedNeighbors = new Set(gated.hops.map(h => h.neighborId));

        expect(gatedNeighbors.has('c-visible')).toBe(true);                 // own edge → hop present, traversable
        expect(gatedNeighbors.has('c-foreign')).toBe(false);               // foreign edge → skipped ENTIRELY
        expect(gated.hops.some(h => h.edgeId === 'e-foreign')).toBe(false); // never a hop → never a parent/path/provenance

        // default null → the foreign edge IS read (probe full-graph reachability mode)
        const ungated = walkConceptNeighborhood({graphService: makeFixture(), conceptId: 'c-root', maxHops: 2, hopBudget: 20});
        expect(ungated.hops.some(h => h.edgeId === 'e-foreign')).toBe(true);
    });

    test('applyPrivacyContract aggregates MEMORY neighbors — no private ids in structural output', () => {
        const walk                            = walkConceptNeighborhood({graphService: FIXTURE(), conceptId: 'golden-path'});
        const {structural, privateAggregates} = applyPrivacyContract(walk.hops);

        expect(privateAggregates.MEMORY?.count).toBe(1);
        expect(structural.some(h => h.neighborId === 'mem-1')).toBe(false);
        expect(structural.some(h => h.neighborId === 'file:src/a.mjs')).toBe(true);
    });

    test('findAliasCluster groups the three Golden Path aliases via the cluster key', () => {
        const cluster = findAliasCluster({graphService: FIXTURE(), conceptId: 'golden-path'});

        expect(cluster.clusterKey).toBe('golden-path');
        // 'CONCEPT:Golden Path Synthesis' folds to 'golden-path-synthesis' — a DIFFERENT cluster.
        expect(cluster.members).toEqual(['CONCEPT:GoldenPath', 'golden-path']);
        expect(typeof cluster.readAt).toBe('string');
    });

    test('buildConceptProbeReport + renderConceptProbeMarkdown produce the artifact sections', () => {
        const report = buildConceptProbeReport({graphService: FIXTURE(), sample: ['golden-path'], maxHops: 2});

        expect(report.concepts).toHaveLength(1);
        expect(report.concepts[0].cluster.members).toEqual(['CONCEPT:GoldenPath', 'golden-path']);
        // The queried root is always probed, even when the cluster scan misses it (label-atypical roots).
        expect(report.concepts[0].perMember.map(m => m.memberId)).toContain('golden-path');

        const md = renderConceptProbeMarkdown(report);

        expect(md).toContain('## Reachability matrix');
        expect(md).toContain('## Four-axis presence (storage-level, per member)');
        expect(md).toContain('## Fragmentation (alias clusters in-sample)');
        expect(md).toContain('## OQ5 decision inputs (data only — the epic decides)');
        expect(md).toContain('aggregate-only');
        expect(md).not.toContain('mem-1');
    });

    test('readRawNodeEdges returns empty for a missing store and filters paired (edgeType, neighborLabel) rules in SQLite', () => {
        expect(readRawNodeEdges({graphService: null, nodeId: 'golden-path'})).toEqual([]);
        expect(readRawNodeEdges({graphService: {db: {storage: {}}}, nodeId: 'golden-path'})).toEqual([]);

        const fixture = createGraphServiceFixture({
            nodes: [
                {id: 'c-root',   label: 'CONCEPT'},
                {id: 'c-sib',    label: 'CONCEPT'},
                {id: 'file-ok',  label: 'FILE'},
                {id: 'file-bad', label: 'FILE'},
                {id: 'msg-1',    label: 'MESSAGE'}
            ],
            edges: [
                {id: 'e1', source: 'c-root', target: 'msg-1',    type: 'MENTIONS',       properties: {}},
                {id: 'e2', source: 'c-root', target: 'file-bad', type: 'RELATES_TO',     properties: {}},
                {id: 'e3', source: 'c-root', target: 'c-sib',    type: 'IMPLEMENTED_BY', properties: {}},
                {id: 'e4', source: 'c-root', target: 'file-ok',  type: 'IMPLEMENTED_BY', properties: {}},
                {id: 'e5', source: 'c-sib',  target: 'c-root',   type: 'RELATES_TO',     properties: {}}
            ]
        });

        const pairs = [
            {edgeTypes: ['RELATES_TO'],     nodeLabels: ['CONCEPT']},
            {edgeTypes: ['IMPLEMENTED_BY'], nodeLabels: ['FILE']}
        ];

        // Paired SQLite filter keeps only (RELATES_TO, CONCEPT) and (IMPLEMENTED_BY, FILE), dropping cross-pairs.
        const filtered = readRawNodeEdges({graphService: fixture, nodeId: 'c-root', eligiblePairs: pairs});

        expect(filtered.map(edge => edge.id)).toEqual(['e4', 'e5']);
    });

    test('real SQLite pushes paired UNION eligibility + ORDER BY id and preserves all 4 KB FILE edges among 417 incident edges across index states', async () => {
        const storage = Neo.create(SQLite, {dbPath: ':memory:'});

        await storage.ready();

        const
            db            = Neo.create(CoreDatabase, {storage}),
            graphService  = {db},
            conceptId     = 'CONCEPT:neural-link',
            eligiblePairs = [
                {edgeTypes: ['PARENT_CONCEPT', 'RELATES_TO', 'ANALOGOUS_TO', 'REQUIRES'], nodeLabels: ['CONCEPT']},
                {edgeTypes: ['IMPLEMENTED_BY', 'EXPLAINED_BY', 'EXEMPLIFIED_BY'],         nodeLabels: ['FILE']}
            ];

        try {
            const
                insertNode = storage.db.prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)'),
                insertEdge = storage.db.prepare('INSERT INTO Edges (id, user_id, source, target, type, data) VALUES (?, NULL, ?, ?, ?, ?)');

            const seed = storage.db.transaction(() => {
                insertNode.run(conceptId, JSON.stringify({id: conceptId, label: 'CONCEPT', properties: {}}));

                // 413 ineligible incident edges across outgoing and incoming directions, including cross-pairs
                // (RELATES_TO -> FILE and IMPLEMENTED_BY -> CONCEPT) that a Cartesian union would admit.
                for (let i = 0; i < 400; i++) {
                    const msgId = `MESSAGE:noise-${String(i).padStart(4, '0')}`;

                    insertNode.run(msgId, JSON.stringify({id: msgId, label: 'MESSAGE', properties: {}}));
                    insertEdge.run(
                        `edge-000-msg-${String(i).padStart(4, '0')}`,
                        i % 2 === 0 ? msgId : conceptId,
                        i % 2 === 0 ? conceptId : msgId,
                        'MENTIONS',
                        JSON.stringify({properties: {weight: 1}})
                    );
                }

                for (let i = 0; i < 11; i++) {
                    const memId = `MEMORY:noise-${String(i).padStart(2, '0')}`;

                    insertNode.run(memId, JSON.stringify({id: memId, label: 'AGENT_MEMORY', properties: {}}));
                    insertEdge.run(
                        `edge-001-mem-${String(i).padStart(2, '0')}`,
                        memId,
                        conceptId,
                        'TAGGED_CONCEPT',
                        JSON.stringify({properties: {weight: 1}})
                    );
                }

                insertNode.run('file:cross-relates.mjs', JSON.stringify({id: 'file:cross-relates.mjs', label: 'FILE', properties: {}}));
                insertEdge.run('edge-002-cross-file', conceptId, 'file:cross-relates.mjs', 'RELATES_TO', JSON.stringify({properties: {}}));

                insertNode.run('CONCEPT:cross-impl', JSON.stringify({id: 'CONCEPT:cross-impl', label: 'CONCEPT', properties: {}}));
                insertEdge.run('edge-003-cross-concept', conceptId, 'CONCEPT:cross-impl', 'IMPLEMENTED_BY', JSON.stringify({properties: {}}));

                // 4 eligible KB FILE edges placed with lexicographically late IDs (outgoing + incoming).
                const kbFiles = [
                    {id: 'edge-zzz-01', source: conceptId,                         target: 'file:learn/agentos/NeuralLink.md',       type: 'EXPLAINED_BY'},
                    {id: 'edge-zzz-02', source: conceptId,                         target: 'file:ai/mcp/server/neural-link/Server.mjs', type: 'IMPLEMENTED_BY'},
                    {id: 'edge-zzz-03', source: 'file:ai/services/neural-link/Bridge.mjs', target: conceptId,                          type: 'IMPLEMENTED_BY'},
                    {id: 'edge-zzz-04', source: conceptId,                         target: 'file:examples/neural-link/Demo.mjs',       type: 'EXEMPLIFIED_BY'}
                ];

                for (const entry of kbFiles) {
                    const fileNodeId = entry.source === conceptId ? entry.target : entry.source;

                    insertNode.run(fileNodeId, JSON.stringify({id: fileNodeId, label: 'FILE', properties: {}}));
                    insertEdge.run(entry.id, entry.source, entry.target, entry.type, JSON.stringify({properties: {weight: 1}}));
                }
            });

            seed();

            expect(storage.db.prepare('SELECT COUNT(*) AS c FROM Edges').get().c).toBe(417);

            const runWalk = () => walkConceptNeighborhood({
                graphService,
                conceptId,
                maxHops             : 1,
                hopBudget           : 80,
                traversableLabels   : ['CONCEPT'],
                traversableEdgeTypes: ['PARENT_CONCEPT', 'RELATES_TO', 'ANALOGOUS_TO', 'REQUIRES'],
                eligiblePairs
            });

            const expectedOrder = [
                'file:learn/agentos/NeuralLink.md',
                'file:ai/mcp/server/neural-link/Server.mjs',
                'file:ai/services/neural-link/Bridge.mjs',
                'file:examples/neural-link/Demo.mjs'
            ];

            // State 1: 3-column idx_edges_target (post-upgrade default) — verify SQL pushdown query plan too.
            let   capturedQuery = null;
            const realPrepare   = storage.db.prepare.bind(storage.db);

            storage.db.prepare = sql => {
                const stmt = realPrepare(sql);

                if (sql.includes('UNION')) {
                    const realAll = stmt.all.bind(stmt);

                    return {
                        all: (...params) => {
                            capturedQuery = {sql, params};
                            return realAll(...params)
                        }
                    }
                }

                return stmt
            };

            let withCompositeIndex;

            try {
                withCompositeIndex = runWalk();
            } finally {
                storage.db.prepare = realPrepare
            }

            expect(capturedQuery).toBeTruthy();

            const planDetails = storage.db.prepare(`EXPLAIN QUERY PLAN ${capturedQuery.sql}`)
                .all(...capturedQuery.params)
                .map(row => row.detail);

            expect(planDetails.some(d => d.includes('idx_edges_source (source=? AND type=?)'))).toBe(true);
            expect(planDetails.some(d => d.includes('idx_edges_target (target=? AND type=?)'))).toBe(true);
            expect(withCompositeIndex.hops.map(h => h.neighborId)).toEqual(expectedOrder);
            expect(withCompositeIndex.edgesExamined).toBe(4);
            expect(withCompositeIndex.truncated).toBe(false);

            // State 2: legacy 1-column idx_edges_target — result and order stay deterministic.
            storage.db.exec('DROP INDEX idx_edges_target; CREATE INDEX idx_edges_target ON Edges(target); ANALYZE;');
            const withLegacyIndex = runWalk();

            expect(withLegacyIndex.hops.map(h => h.neighborId)).toEqual(expectedOrder);
            expect(withLegacyIndex.edgesExamined).toBe(4);
            expect(withLegacyIndex.truncated).toBe(false);

            // State 3: rebuilt 3-column idx_edges_target again — identical deterministic output.
            storage.initSchema();
            const afterRebuild = runWalk();

            expect(afterRebuild.hops.map(h => h.neighborId)).toEqual(expectedOrder);
            expect(afterRebuild.edgesExamined).toBe(4);
            expect(afterRebuild.truncated).toBe(false);

            // Node and relation visibility gates run BEFORE consuming hopBudget on real SQLite too.
            const gated = walkConceptNeighborhood({
                graphService,
                conceptId,
                maxHops         : 1,
                hopBudget       : 1,
                eligiblePairs,
                edgeRlsPredicate: edge => edge.id !== 'edge-zzz-01',
                rlsPredicate    : nodeId => nodeId !== 'file:ai/mcp/server/neural-link/Server.mjs'
            });

            expect(gated.hops.map(h => h.neighborId)).toEqual(['file:ai/services/neural-link/Bridge.mjs']);
            expect(gated.truncated).toBe(true);
            expect(gated.edgesExamined).toBe(4);
        } finally {
            db.destroy();
            storage.db?.close();
            storage.destroy?.()
        }
    });
});
