import {setup} from '../../../../../setup.mjs';

const appName = 'StorageRouterArchiveExclusionTest';

setup({
    neoConfig: {
        allowVdomUpdatesInTests: false,
        unitTestMode           : true,
        useDomApiRenderer      : false
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect} from '@playwright/test';
import Database       from 'better-sqlite3';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import GraphService   from '../../../../../../../ai/services/memory-core/GraphService.mjs';
import MemoryService  from '../../../../../../../ai/services/memory-core/MemoryService.mjs';
import StorageRouter  from '../../../../../../../ai/services/memory-core/managers/StorageRouter.mjs';

/**
 * @summary In-memory vector collection double supporting Pass-1 candidate retrieval and tombstone metadata updates.
 * @param {Array<{id: String, distance: Number, metadata: Object, document?: String}>} initialRows
 * @returns {Object} Collection double with `get`, `query`, `update`, and recorded `pass1Limits`.
 */
function createOrderedCollectionDouble(initialRows) {
    const rows        = initialRows.map(row => ({...row, metadata: {...row.metadata}}));
    const pass1Limits = [];

    const matchesWhere = (metadata, where) => {
        if (!where) return true;
        if (where.$and) return where.$and.every(cond => matchesWhere(metadata, cond));
        if (where.$or)  return where.$or.some(cond => matchesWhere(metadata, cond));

        return Object.entries(where).every(([key, value]) => {
            if (value && typeof value === 'object' && '$in' in value) {
                return value.$in.includes(metadata?.[key]);
            }
            if (value && typeof value === 'object' && '$ne' in value) {
                return metadata?.[key] !== value.$ne;
            }
            return metadata?.[key] === value;
        });
    };

    return {
        pass1Limits,

        async get({ids, where} = {}) {
            let entries = ids
                ? ids.map(id => rows.find(row => row.id === id)).filter(Boolean)
                : rows;

            entries = entries.filter(entry => matchesWhere(entry.metadata, where));

            return {
                ids      : entries.map(entry => entry.id),
                metadatas: entries.map(entry => ({...entry.metadata})),
                documents: entries.map(entry => entry.document ?? '')
            };
        },

        async query({nResults, where, include} = {}) {
            pass1Limits.push(nResults);

            const entries = rows
                .filter(entry => matchesWhere(entry.metadata, where))
                .slice(0, nResults);

            const includeDocs = !include || include.includes('documents');

            return {
                ids      : [entries.map(entry => entry.id)],
                distances: [entries.map(entry => entry.distance)],
                metadatas: [entries.map(entry => ({...entry.metadata}))],
                documents: includeDocs ? [entries.map(entry => entry.document ?? null)] : undefined
            };
        },

        async update({ids, metadatas}) {
            ids.forEach((id, index) => {
                const row = rows.find(entry => entry.id === id);
                if (row) {
                    row.metadata = {...metadatas[index]};
                }
            });
        }
    };
}

test.describe('StorageRouter.injectQueryReRanker — Pass-2 archive exclusion before top-K slice', () => {
    let origFrontier, origGravity;

    test.beforeEach(() => {
        origFrontier                    = GraphService.getContextFrontier;
        origGravity                     = GraphService.getNodeGravity;
        GraphService.getContextFrontier = () => ({strategicNeighbors: []});
        GraphService.getNodeGravity     = () => null;
    });

    test.afterEach(() => {
        GraphService.getContextFrontier = origFrontier;
        GraphService.getNodeGravity     = origGravity;
    });

    test('excludes archived rows before top-K slicing while preserving order, tie stability, and documents alignment', async () => {
        const proxy = createOrderedCollectionDouble([
            {id: 'row-1', distance: 0.20, metadata: {archivedAt: '2026-12-28T00:00:00.000Z'}, document: 'doc-1'},
            {id: 'row-2', distance: 0.30, metadata: {archivedAt: ''},                         document: 'doc-2'},
            {id: 'row-3', distance: 0.30, metadata: {archivedAt: '2026-12-28T00:00:00.000Z'}, document: 'doc-3'},
            {id: 'row-4', distance: 0.30, metadata: {},                                       document: 'doc-4'},
            {id: 'row-5', distance: 0.30, metadata: {},                                       document: 'doc-5'},
            {id: 'row-6', distance: 0.40, metadata: {},                                       document: 'doc-6'}
        ]);

        StorageRouter.injectQueryReRanker(proxy, 'memory');

        const result = await proxy.query({
            queryTexts: ['ranking order with equal-distance ties'],
            nResults  : 3,
            include   : ['metadatas', 'distances', 'documents']
        });

        expect(proxy.pass1Limits).toEqual([9]);
        expect(result._reRanked).toBe(true);
        expect(result._degraded).toBeUndefined();
        expect(result.ids).toEqual([['row-2', 'row-4', 'row-5']]);
        expect(result.documents).toEqual([['doc-2', 'doc-4', 'doc-5']]);
        expect(result.distances).toEqual([[0.30, 0.30, 0.30]]);
        expect(result.compositeScores[0]).toHaveLength(3);
    });

    test('returns clean empty re-ranked shape without _degraded when all Pass-1 rows are archived', async () => {
        const proxy = createOrderedCollectionDouble([
            {id: 'arch-1', distance: 0.20, metadata: {archivedAt: '2026-12-28T00:00:00.000Z'}},
            {id: 'arch-2', distance: 0.21, metadata: {archivedAt: '2026-12-28T00:00:00.000Z'}}
        ]);

        StorageRouter.injectQueryReRanker(proxy, 'memory');

        const result = await proxy.query({
            queryTexts: ['all archived'],
            nResults  : 5,
            include   : ['metadatas', 'distances']
        });

        expect(result._reRanked).toBe(true);
        expect(result._degraded).toBeUndefined();
        expect(result.ids).toEqual([[]]);
        expect(result.distances).toEqual([[]]);
        expect(result.metadatas).toEqual([[]]);
        expect(result.compositeScores).toEqual([[]]);
        expect(result.documents).toBeUndefined();
    });
});

test.describe('MemoryService.queryMemories paired with StorageRouter re-ranker — archive and restore lifecycle', () => {
    let origGetMemoryCollection, origFrontier, origGravity, origDb, origUpsertGlobalNode, origRemoveNodes, trustDb;

    test.beforeEach(() => {
        origGetMemoryCollection = StorageRouter.getMemoryCollection;
        origFrontier            = GraphService.getContextFrontier;
        origGravity             = GraphService.getNodeGravity;
        origDb                  = GraphService.db;
        origUpsertGlobalNode    = GraphService.upsertGlobalNode;
        origRemoveNodes         = GraphService.removeNodes;

        GraphService.getContextFrontier = () => ({strategicNeighbors: []});
        GraphService.getNodeGravity     = () => null;
        GraphService.upsertGlobalNode   = () => {};
        GraphService.removeNodes        = () => {};

        trustDb = new Database(':memory:');
        trustDb.exec(`
            CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
            CREATE INDEX idx_nodes_label ON Nodes(json_extract(data, '$.label'));
        `);
        GraphService.db = {
            storage    : {db: trustDb},
            nodes      : new Map(),
            removeNode : () => {},
            transaction: fn => fn()
        };
    });

    test.afterEach(() => {
        StorageRouter.getMemoryCollection = origGetMemoryCollection;
        GraphService.getContextFrontier   = origFrontier;
        GraphService.getNodeGravity       = origGravity;
        GraphService.db                   = origDb;
        GraphService.upsertGlobalNode     = origUpsertGlobalNode;
        GraphService.removeNodes          = origRemoveNodes;
        trustDb?.close();
    });

    test('fills top-5 from surviving eligible rows across archive/restore states and keeps genuinely empty pools clean', async () => {
        const sessionId = 'session-archive-before-slice';
        const rows      = Array.from({length: 10}, (_, index) => {
            const rank          = index + 1;
            const agentIdentity = rank === 1
                ? '@identity-rank-1'
                : rank <= 5
                    ? '@identity-ranks-2-5'
                    : '@identity-ranks-6-10';

            return {
                id      : `rank-${rank}`,
                distance: Number((0.20 + 0.01 * index).toFixed(2)),
                metadata: {
                    sessionId,
                    timestamp      : `2026-12-28T10:00:0${index}.000Z`,
                    type           : 'agent-interaction',
                    agentIdentity,
                    prompt         : `Substantive architectural query ${rank}`,
                    decisionContext: `Recorded decision rationale for item ${rank}.`,
                    response       : `Verified implementation outcome ${rank}.`
                }
            };
        });

        const collection = createOrderedCollectionDouble(rows);
        StorageRouter.injectQueryReRanker(collection, 'memory');
        StorageRouter.getMemoryCollection = async () => collection;

        const queryTop5 = () => MemoryService.queryMemories({
            query   : 'substantive architectural query',
            nResults: 5,
            sessionId
        });

        // 1. None archived (10 eligible): ranks 1-5
        let res = await queryTop5();
        expect(collection.pass1Limits.at(-1)).toBe(15);
        expect(res.degraded).toBeUndefined();
        expect(res.count).toBe(5);
        expect(res.results.map(r => r.id)).toEqual(['rank-1', 'rank-2', 'rank-3', 'rank-4', 'rank-5']);

        // 2. Archive rank 1 (9 eligible): ranks 2-6 (no short page)
        await MemoryService.archiveMemoriesByAgentIdentity({agentIdentity: '@identity-rank-1', reason: 'test-rank-1'});
        res = await queryTop5();
        expect(res.degraded).toBeUndefined();
        expect(res.count).toBe(5);
        expect(res.results.map(r => r.id)).toEqual(['rank-2', 'rank-3', 'rank-4', 'rank-5', 'rank-6']);

        // 3. Archive ranks 2-5 as well (ranks 1-5 archived, 5 eligible): ranks 6-10 (no false empty page)
        await MemoryService.archiveMemoriesByAgentIdentity({agentIdentity: '@identity-ranks-2-5', reason: 'test-ranks-2-5'});
        res = await queryTop5();
        expect(res.degraded).toBeUndefined();
        expect(res.count).toBe(5);
        expect(res.results.map(r => r.id)).toEqual(['rank-6', 'rank-7', 'rank-8', 'rank-9', 'rank-10']);

        // 4. Restore ranks 2-5 (rank 1 still archived, 9 eligible): ranks 2-6
        await MemoryService.unarchiveMemoriesByAgentIdentity({agentIdentity: '@identity-ranks-2-5'});
        res = await queryTop5();
        expect(res.degraded).toBeUndefined();
        expect(res.count).toBe(5);
        expect(res.results.map(r => r.id)).toEqual(['rank-2', 'rank-3', 'rank-4', 'rank-5', 'rank-6']);

        // 5. Restore rank 1 (all 10 eligible): ranks 1-5
        await MemoryService.unarchiveMemoriesByAgentIdentity({agentIdentity: '@identity-rank-1'});
        res = await queryTop5();
        expect(res.degraded).toBeUndefined();
        expect(res.count).toBe(5);
        expect(res.results.map(r => r.id)).toEqual(['rank-1', 'rank-2', 'rank-3', 'rank-4', 'rank-5']);

        // 6. Genuinely empty eligible pool (all 10 archived): count 0, no degraded flag
        await MemoryService.archiveMemoriesByAgentIdentity({agentIdentity: '@identity-rank-1',     reason: 'empty-pool'});
        await MemoryService.archiveMemoriesByAgentIdentity({agentIdentity: '@identity-ranks-2-5',  reason: 'empty-pool'});
        await MemoryService.archiveMemoriesByAgentIdentity({agentIdentity: '@identity-ranks-6-10', reason: 'empty-pool'});
        res = await queryTop5();
        expect(res.degraded).toBeUndefined();
        expect(res.count).toBe(0);
        expect(res.results).toEqual([]);
    });

    test('retains downstream archivedAt filtering in MemoryService.queryMemories for un-reranked collections', async () => {
        const rawCollection = createOrderedCollectionDouble([
            {
                id      : 'raw-archived',
                distance: 0.20,
                metadata: {
                    sessionId : 'session-raw',
                    timestamp : '2026-12-28T10:00:00.000Z',
                    archivedAt: '2026-12-28T10:05:00.000Z',
                    prompt    : 'archived prompt',
                    response  : 'archived response'
                }
            },
            {
                id      : 'raw-live',
                distance: 0.25,
                metadata: {
                    sessionId: 'session-raw',
                    timestamp: '2026-12-28T10:00:01.000Z',
                    prompt   : 'live prompt',
                    response : 'live response'
                }
            }
        ]);

        StorageRouter.getMemoryCollection = async () => rawCollection;

        const res = await MemoryService.queryMemories({
            query    : 'raw collection fallback',
            nResults : 5,
            sessionId: 'session-raw'
        });

        expect(res.degraded).toBeUndefined();
        expect(res.count).toBe(1);
        expect(res.results.map(r => r.id)).toEqual(['raw-live']);
    });
});
