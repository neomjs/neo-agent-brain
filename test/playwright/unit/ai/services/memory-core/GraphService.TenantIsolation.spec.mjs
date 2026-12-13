import { setup } from '../../../../setup.mjs';

const appName = 'GraphServiceTenantIsolationTest';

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

import {test, expect} from '@playwright/test';
import BetterSqlite   from 'better-sqlite3';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import Database       from '../../../../../../ai/graph/Database.mjs';
import SQLite         from '../../../../../../ai/graph/storage/SQLite.mjs';
import fs             from 'fs-extra';
import os             from 'node:os';
import path           from 'path';

/**
 * Graph RLS read-side return boundary.
 *
 * `getNode` / `getNeighbors` / `queryNodeTopology` / `getContextFrontier` return graph nodes
 * AND edges read from `GraphService.db` — process-wide in-memory Stores. The SQL RLS clause in
 * `searchNodes` / `SQLite.loadNodeVicinitySync` filters only the lazy-load path (and applies to
 * BOTH the Nodes and Edges tables); a node or edge warmed into the Store by one requester's
 * load is otherwise readable by any other requester straight from the cache. These specs stub
 * `GraphService.db` with a pre-warmed fake Store (the cache-warmed case) and assert the
 * `isRlsVisible` return-boundary predicate filters cross-tenant nodes and edges.
 *
 * RLS-visible to requester R iff: owner is null  OR  normalizeUserId(owner) === canonical(R)  OR
 * sharedEntity  OR  visibility === 'team'. The canonical comparison tolerates both stored user_id
 * forms (`@`-prefixed identity vs normalized userId) — mirroring the SQL clause.
 */

// Mutable holder so one fake db can switch the "active requester" between calls.
const requester = {value: null};

function node(id, properties = {}) {
    return {id, label: properties.type || 'TestNode', properties};
}

function edge(id, source, target, weight = 1.0, props = {}, type = 'REL') {
    return {id, source, target, type, properties: {weight, ...props}};
}

/**
 * Builds a fake `GraphService.db`: a pre-warmed in-memory node/edge Store plus a stubbed
 * `storage.RequestContextService` whose `getAgentIdentityNodeId()` returns `requester.value`.
 * `getAdjacentNodes` is a no-op and `getNode` reads the map — every node under test is pre-warmed,
 * simulating the process-wide cache already holding a cross-tenant node.
 */
function makeFakeDb(nodes, edges = []) {
    const nodeMap = new Map(nodes.map(n => [n.id, n]));
    return {
        getAdjacentNodes() {},
        getNode: id => nodeMap.get(id) ?? null,
        nodes  : nodeMap,
        edges  : {
            getByIndex(field, id) {
                return edges.filter(e => e[field] === id);
            }
        },
        storage: {
            RequestContextService: {
                getAgentIdentityNodeId: () => requester.value
            }
        }
    };
}

test.describe('GraphService — RLS read-side return boundary (#10011)', () => {
    let GraphService, originalDb;

    test.beforeAll(async () => {
        GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
    });

    test.beforeEach(() => {
        originalDb      = GraphService.db;
        requester.value = null;
    });

    test.afterEach(() => {
        GraphService.db = originalDb;
        requester.value = null;
    });

    test('getNode hides a cache-warmed node owned by a different tenant', () => {
        GraphService.db = makeFakeDb([
            node('n-private-a', {userId: '@tenant-a', name: 'A private'}),
            node('n-own-b',     {userId: '@tenant-b', name: 'B own'}),
            node('n-team',      {visibility: 'team',  name: 'Team node'}),
            node('n-shared',    {sharedEntity: 1,     name: 'Shared node'}),
            node('n-system')  // no userId — null-owned, broadly visible
        ]);

        requester.value = '@tenant-b';

        // The leak case: A's private node is warmed in the Store; B must not receive it.
        expect(GraphService.getNode({id: 'n-private-a'})).toBeNull();

        // RLS must NOT over-deny: B's own + team + shared + null-owned all resolve.
        expect(GraphService.getNode({id: 'n-own-b'})?.id).toBe('n-own-b');
        expect(GraphService.getNode({id: 'n-team'})?.id).toBe('n-team');
        expect(GraphService.getNode({id: 'n-shared'})?.id).toBe('n-shared');
        expect(GraphService.getNode({id: 'n-system'})?.id).toBe('n-system');
    });

    test('getNode returns the owner\'s own private node to the owner', () => {
        GraphService.db = makeFakeDb([
            node('n-private-a', {userId: '@tenant-a', name: 'A private'})
        ]);
        requester.value = '@tenant-a';

        expect(GraphService.getNode({id: 'n-private-a'})?.id).toBe('n-private-a');
    });

    test('getNode returns the owner\'s own node regardless of stored user_id form (#13571)', () => {
        // The user_id column was historically written in both `@`-prefixed (getAgentIdentityNodeId)
        // and normalized (normalizeUserId(getUserId)) forms; the read key is resolved canonically, so
        // an owner's own node resolves whichever form it was stored in — without widening across tenants.
        GraphService.db = makeFakeDb([
            node('n-own-atform',     {userId: '@tenant-b', name: 'own @-form'}),
            node('n-own-normalized', {userId: 'tenant-b',  name: 'own normalized'}),
            node('n-foreign-norm',   {userId: 'tenant-a',  name: 'foreign normalized'})
        ]);
        requester.value = '@tenant-b';

        expect(GraphService.getNode({id: 'n-own-atform'})?.id).toBe('n-own-atform');
        expect(GraphService.getNode({id: 'n-own-normalized'})?.id).toBe('n-own-normalized');
        // No widening: a foreign tenant's normalized node stays hidden.
        expect(GraphService.getNode({id: 'n-foreign-norm'})).toBeNull();
    });

    test('getNeighbors filters cross-tenant neighbor nodes', () => {
        GraphService.db = makeFakeDb([
            node('root-b',      {userId: '@tenant-b'}),
            node('n-private-a', {userId: '@tenant-a', name: 'A private'}),
            node('n-team',      {visibility: 'team',  name: 'Team node'})
        ], [
            edge('e1', 'root-b', 'n-private-a'),
            edge('e2', 'root-b', 'n-team')
        ]);

        requester.value = '@tenant-b';

        const ids = GraphService.getNeighbors({id: 'root-b'}).neighbors.map(n => n.id);

        expect(ids).toContain('n-team');
        expect(ids).not.toContain('n-private-a');
    });

    test('getNeighbors returns no neighbors when the root node is not visible', () => {
        GraphService.db = makeFakeDb([
            node('root-a', {userId: '@tenant-a'}),
            node('n-team', {visibility: 'team'})
        ], [
            edge('e1', 'root-a', 'n-team')
        ]);

        requester.value = '@tenant-b';

        // B cannot see root-a, so it must not receive root-a's vicinity at all.
        expect(GraphService.getNeighbors({id: 'root-a'})).toEqual({
            neighbors : [],
            totalCount: 0,
            truncated : false,
            nextOffset: null,
            limit     : 50,
            offset    : 0
        });
    });

    test('queryNodeTopology rejects an invisible root and prunes invisible far nodes', () => {
        GraphService.db = makeFakeDb([
            node('root-b',      {userId: '@tenant-b'}),
            node('n-private-a', {userId: '@tenant-a'}),
            node('n-team',      {visibility: 'team'})
        ], [
            edge('e1', 'root-b', 'n-private-a'),
            edge('e2', 'root-b', 'n-team')
        ]);

        requester.value = '@tenant-b';

        const topology = GraphService.queryNodeTopology({nodeId: 'root-b', maxDepth: 2}),
              ids      = topology.nodes.map(n => n.id);

        expect(ids).toContain('root-b');
        expect(ids).toContain('n-team');
        expect(ids).not.toContain('n-private-a');
        // The edge to the pruned node is dropped — every surfaced edge connects visible nodes.
        expect(topology.edges.some(e => e.source === 'n-private-a' || e.target === 'n-private-a')).toBe(false);

        // Invisible root → null; no topology is leaked.
        expect(GraphService.queryNodeTopology({nodeId: 'n-private-a', maxDepth: 2})).toBeNull();
    });

    test('getContextFrontier filters cross-tenant strategic neighbors', () => {
        GraphService.db = makeFakeDb([
            node('frontier'),  // SYSTEM_ANCHOR — null-owned, visible to all
            node('n-private-a', {userId: '@tenant-a'}),
            node('n-team',      {visibility: 'team'})
        ], [
            edge('e1', 'frontier', 'n-private-a', 1.0),
            edge('e2', 'frontier', 'n-team',      1.0)
        ]);

        requester.value = '@tenant-b';

        const ids = GraphService.getContextFrontier({depth: 2}).strategicNeighbors.map(n => n.id);

        expect(ids).toContain('n-team');
        expect(ids).not.toContain('n-private-a');
    });

    test('a null requester sees only null-owned / shared / team nodes', () => {
        GraphService.db = makeFakeDb([
            node('n-private-a', {userId: '@tenant-a'}),
            node('n-team',      {visibility: 'team'}),
            node('n-system')
        ]);

        requester.value = null;  // no authenticated request context

        expect(GraphService.getNode({id: 'n-private-a'})).toBeNull();
        expect(GraphService.getNode({id: 'n-team'})?.id).toBe('n-team');
        expect(GraphService.getNode({id: 'n-system'})?.id).toBe('n-system');
    });

    test('getNeighbors hides a neighbor reached only by a cross-tenant private edge', () => {
        GraphService.db = makeFakeDb([
            node('root-b', {userId: '@tenant-b'}),
            node('n-team', {visibility: 'team'})
        ], [
            // n-team is team-visible, but the only edge to it is tenant A's private edge.
            edge('e-private', 'root-b', 'n-team', 1.0, {userId: '@tenant-a'})
        ]);

        requester.value = '@tenant-b';

        expect(GraphService.getNeighbors({id: 'root-b'}).neighbors).toEqual([]);
    });

    test('getInboundStructuralSupport requires visible root, inbound source node, and edge', () => {
        const privateSourceEdge = edge('e-private-source', 'source-a', 'root-b', 2),
              privateEdge       = edge('e-private-edge', 'source-team', 'root-b', 3, {userId: '@tenant-a'}),
              teamEdge          = edge('e-team', 'source-team', 'root-b', 4, {visibility: 'team'});

        GraphService.db = makeFakeDb([
            node('root-b',      {userId: '@tenant-b'}),
            node('root-a',      {userId: '@tenant-a'}),
            node('source-a',    {userId: '@tenant-a'}),
            node('source-team', {visibility: 'team'})
        ], [privateSourceEdge, privateEdge, teamEdge]);
        requester.value = '@tenant-b';

        expect(GraphService.getInboundStructuralSupport({id: 'root-a'})).toBeNull();
        expect(GraphService.getInboundStructuralSupport({id: 'root-b'})).toEqual({
            totalWeight      : 4,
            decayingWeight   : 4,
            totalEdgeCount   : 1,
            decayingEdgeCount: 1,
            hasOpenBlocker   : false,
            parentId         : null
        })
    });

    test('getInboundStructuralSupport ignores private blockers and parents in a warm cross-tenant cache', () => {
        GraphService.db = makeFakeDb([
            node('root-b',         {userId: '@tenant-b'}),
            node('blocker-a',      {userId: '@tenant-a', state: 'OPEN'}),
            node('blocker-team',   {visibility: 'team', state: 'OPEN'}),
            node('parent-a',       {userId: '@tenant-a'}),
            node('parent-team',    {visibility: 'team'})
        ], [
            edge('block-private-source', 'blocker-a',    'root-b', 1, {}, 'BLOCKS'),
            edge('block-private-edge',   'blocker-team', 'root-b', 1, {userId: '@tenant-a'}, 'BLOCKS'),
            edge('parent-private',       'parent-a',     'root-b', 1, {}, 'PARENT_OF'),
            edge('parent-visible',       'parent-team',  'root-b', 1, {visibility: 'team'}, 'PARENT_OF')
        ]);
        requester.value = '@tenant-b';

        expect(GraphService.getInboundStructuralSupport({id: 'root-b'})).toEqual({
            totalWeight      : 1,
            decayingWeight   : 0,
            totalEdgeCount   : 1,
            decayingEdgeCount: 0,
            hasOpenBlocker   : false,
            parentId         : 'parent-team'
        })
    });

    test('getInboundStructuralSupport lazy-loads the same SQLite vicinity once per requester scope', async () => {
        const
            dbPath = path.join(
                os.tmpdir(),
                `graph-inbound-support-tenant-cache-${globalThis.crypto.randomUUID()}.sqlite`
            ),
            storage = Neo.create(SQLite, {dbPath});

        let database,
            activeRequester = '@tenant-a',
            loadedScopes    = [];

        try {
            await storage.initAsync();

            storage.RequestContextService = {
                getUserId: () => activeRequester
            };

            const loadNodeVicinitySync = storage.loadNodeVicinitySync.bind(storage);
            storage.loadNodeVicinitySync = nodeIds => {
                loadedScopes.push(activeRequester);
                return loadNodeVicinitySync(nodeIds)
            };

            storage.addNodes([
                node('shared-root'),
                node('support-a', {userId: 'tenant-a'}),
                node('blocker-a', {userId: 'tenant-a', state: 'OPEN'}),
                node('parent-a',  {userId: 'tenant-a'}),
                node('support-b', {userId: 'tenant-b'}),
                node('blocker-b', {userId: 'tenant-b', state: 'CLOSED'}),
                node('parent-b',  {userId: 'tenant-b'})
            ]);
            storage.addEdges([
                edge('support-edge-a', 'support-a', 'shared-root', 2, {userId: 'tenant-a'}, 'ADVANCES'),
                edge('blocker-edge-a', 'blocker-a', 'shared-root', 1, {userId: 'tenant-a'}, 'BLOCKS'),
                edge('parent-edge-a',  'parent-a',  'shared-root', 1, {userId: 'tenant-a'}, 'PARENT_OF'),
                edge('support-edge-b', 'support-b', 'shared-root', 5, {userId: 'tenant-b'}, 'ADVANCES'),
                edge('blocker-edge-b', 'blocker-b', 'shared-root', 1, {userId: 'tenant-b'}, 'BLOCKS'),
                edge('parent-edge-b',  'parent-b',  'shared-root', 1, {userId: 'tenant-b'}, 'PARENT_OF')
            ]);

            database = Neo.create(Database, {
                id: `graph-inbound-support-tenant-cache-${globalThis.crypto.randomUUID()}`,
                storage
            });
            await storage.load();
            GraphService.db = database;

            const supportA = {
                totalWeight      : 3,
                decayingWeight   : 2,
                totalEdgeCount   : 2,
                decayingEdgeCount: 1,
                hasOpenBlocker   : true,
                parentId         : 'parent-a'
            };

            expect(GraphService.getInboundStructuralSupport({id: 'shared-root'})).toEqual(supportA);
            expect(GraphService.getInboundStructuralSupport({id: 'shared-root'})).toEqual(supportA);

            activeRequester = '@tenant-b';

            const supportB = {
                totalWeight      : 6,
                decayingWeight   : 5,
                totalEdgeCount   : 2,
                decayingEdgeCount: 1,
                hasOpenBlocker   : false,
                parentId         : 'parent-b'
            };

            expect(GraphService.getInboundStructuralSupport({id: 'shared-root'})).toEqual(supportB);
            expect(GraphService.getInboundStructuralSupport({id: 'shared-root'})).toEqual(supportB);
            expect(loadedScopes).toEqual(['@tenant-a', '@tenant-b'])
        } finally {
            database?.destroy();

            if (storage.db?.open) {
                storage.db.close()
            }

            for (const suffix of ['', '-wal', '-shm']) {
                fs.removeSync(dbPath + suffix)
            }
        }
    });

    test('queryNodeTopology omits a cross-tenant private edge between visible nodes', () => {
        GraphService.db = makeFakeDb([
            node('root-b', {userId: '@tenant-b'}),
            node('n-team', {visibility: 'team'})
        ], [
            edge('e-private', 'root-b', 'n-team', 1.0, {userId: '@tenant-a'})
        ]);

        requester.value = '@tenant-b';

        const topology = GraphService.queryNodeTopology({nodeId: 'root-b', maxDepth: 2});

        // The private edge is not surfaced, and n-team is not reached through it.
        expect(topology.edges).toEqual([]);
        expect(topology.nodes.map(n => n.id)).not.toContain('n-team');
    });

    test('getContextFrontier hides a strategic neighbor reached by a private edge', () => {
        GraphService.db = makeFakeDb([
            node('frontier'),
            node('n-team', {visibility: 'team'})
        ], [
            edge('e-private', 'frontier', 'n-team', 1.0, {userId: '@tenant-a'})
        ]);

        requester.value = '@tenant-b';

        expect(GraphService.getContextFrontier({depth: 2}).strategicNeighbors).toEqual([]);
    });
});

/**
 * Write-side complement to the read-side RLS boundary above.
 *
 * The read side correctly treats a null-owned node as visible to every tenant. The bug was
 * purely on the write side: `GraphService` provisions shared sentinels (`frontier`, the
 * `Neo-Master-Architecture` primer, `_SYSTEM_STATE`, identity roots) via plain `upsertNode`,
 * which stamps `properties.userId` with the *first boot harness's* bound identity. Under strict
 * RLS that isolates these operational nodes to a single tenant — they vanish from the graph for
 * everyone else. `upsertGlobalNode` forces `userId: null` so they stay globally reachable.
 */
function makeWritableDb() {
    const nodeMap = new Map();
    return {
        getAdjacentNodes() {},
        getNode: id => nodeMap.get(id) ?? null,
        nodes  : nodeMap,
        edges  : {getByIndex() { return []; }},
        addNode(spec) { nodeMap.set(spec.id, {id: spec.id, label: spec.label, properties: spec.properties}); },
        autoSave: false,
        storage : {RequestContextService: {getAgentIdentityNodeId: () => requester.value}}
    };
}

/**
 * @summary Couples a warm cache facade to real SQLite for protected reads and edge transactions.
 * Node and edge writes update both representations so RLS topology reads share the persisted facts.
 */
function makeTopologyDb() {
    const nodeMap  = new Map(),
          edges    = [],
          sqliteDb = new BetterSqlite(':memory:');
    sqliteDb.exec(`PRAGMA foreign_keys = ON;
        CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
        CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT,
            source TEXT NOT NULL REFERENCES Nodes(id) ON DELETE CASCADE,
            target TEXT NOT NULL REFERENCES Nodes(id) ON DELETE CASCADE, type TEXT NOT NULL, data TEXT NOT NULL);`);

    return {
        getAdjacentNodes() {},
        getNode: id => nodeMap.get(id) ?? null,
        nodes  : nodeMap,
        edges  : {
            get(id) { return edges.find(value => value.id === id); },
            getByIndex(field, id) { return edges.filter(value => value[field] === id); }
        },
        addNode(spec) {
            const record = {id: spec.id, label: spec.label, properties: spec.properties};
            sqliteDb.prepare(`INSERT INTO Nodes (id, user_id, data) VALUES (?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id, data=excluded.data`)
                .run(record.id, record.properties?.userId ?? null, JSON.stringify(record));
            nodeMap.set(record.id, record);
        },
        addEdge(spec) {
            const record = {id: spec.id, source: spec.source, target: spec.target, type: spec.type, properties: spec.properties};
            sqliteDb.prepare(`INSERT INTO Edges (id, user_id, source, target, type, data) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id, source=excluded.source,
                    target=excluded.target, type=excluded.type, data=excluded.data`)
                .run(record.id, record.properties?.userId ?? null, record.source, record.target, record.type, JSON.stringify(record));
            const index = edges.findIndex(value => value.id === record.id);
            if (index < 0) edges.push(record);
            else edges[index] = record;
        },
        transaction(fn) { return fn(); },
        withStorageWriter(fn) { return fn(); },
        close() { sqliteDb.close(); },
        autoSave: false,
        storage : {
            db                   : sqliteDb, dbPath: ':memory:',
            RequestContextService: {getAgentIdentityNodeId: () => requester.value}
        }
    };
}

test.describe('GraphService — global system-node provisioning (write-side null-owner) (#10271)', () => {
    let GraphService, originalDb;

    test.beforeAll(async () => {
        GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
    });

    test.beforeEach(() => {
        originalDb      = GraphService.db;
        requester.value = null;
    });

    test.afterEach(() => {
        const fixtureDb = GraphService.db;
        GraphService.db = originalDb;
        if (fixtureDb !== originalDb) fixtureDb?.close?.();
        requester.value = null;
    });

    test('upsertGlobalNode forces userId:null even under an active request context', () => {
        GraphService.db = makeWritableDb();
        requester.value = '@tenant-a';

        GraphService.upsertGlobalNode({id: 'sys-x', type: 'System', name: 'Sys X'});

        // Null-owned, NOT stamped with the booting tenant — so RLS keeps it visible to all.
        expect(GraphService.db.nodes.get('sys-x').properties.userId).toBeNull();
    });

    test('a global node provisioned under tenant-A stays visible to tenant-B', () => {
        GraphService.db = makeWritableDb();

        requester.value = '@tenant-a';  // the first boot harness
        GraphService.upsertGlobalNode({id: 'Neo-Master-Architecture', type: 'System', name: 'Primer'});

        requester.value = '@tenant-b';  // a different tenant must still see the global primer
        expect(GraphService.getNode({id: 'Neo-Master-Architecture'})?.id).toBe('Neo-Master-Architecture');
    });

    test('plain upsertNode stamps the active tenant — the isolation the helper prevents', () => {
        GraphService.db = makeWritableDb();

        requester.value = '@tenant-a';
        GraphService.upsertNode({id: 'leaky', type: 'System', name: 'Leaky'});

        // Baseline: without the helper the node is bound to tenant-a (normalized) and hidden from @tenant-b.
        expect(GraphService.db.nodes.get('leaky').properties.userId).toBe('tenant-a');

        requester.value = '@tenant-b';
        expect(GraphService.getNode({id: 'leaky'})).toBeNull();
    });

    // Edge ownership: a global node reached only through a tenant-stamped edge still vanishes from
    // topology traversal (getContextFrontier RLS-filters edges AND nodes). linkGlobalNodes closes that.
    test('a global sentinel linked under tenant-A is reachable via getContextFrontier for tenant-B', () => {
        GraphService.db = makeTopologyDb();

        requester.value = '@tenant-a';  // the booting harness
        GraphService.upsertGlobalNode({id: 'frontier', type: 'SYSTEM_ANCHOR', name: 'Frontier'});
        GraphService.upsertGlobalNode({id: 'Neo-Master-Architecture', type: 'System', name: 'Primer'});
        GraphService.linkGlobalNodes('frontier', 'Neo-Master-Architecture', 'SYSTEM_TENET', 1.0);

        // The SYSTEM_TENET edge must itself be null-owned, not just the node.
        expect(GraphService.db.edges.getByIndex('source', 'frontier')[0].properties.userId).toBeNull();

        // A non-booting tenant reaches the primer through topology, not only a direct getNode.
        requester.value = '@tenant-b';
        const ids = GraphService.getContextFrontier({depth: 2}).strategicNeighbors.map(n => n.id);
        expect(ids).toContain('Neo-Master-Architecture');
    });

    test('plain linkNodes tenant-stamps the edge — the topology gap the global-edge helper closes', () => {
        GraphService.db = makeTopologyDb();

        requester.value = '@tenant-a';
        GraphService.upsertGlobalNode({id: 'frontier', type: 'SYSTEM_ANCHOR', name: 'Frontier'});
        GraphService.upsertGlobalNode({id: 'Neo-Master-Architecture', type: 'System', name: 'Primer'});
        GraphService.linkNodes('frontier', 'Neo-Master-Architecture', 'SYSTEM_TENET', 1.0);  // plain → edge stamped tenant-a (normalized)

        // Baseline: the node is global, but the tenant-stamped edge hides the primer from topology.
        expect(GraphService.db.edges.getByIndex('source', 'frontier')[0].properties.userId).toBe('tenant-a');

        requester.value = '@tenant-b';
        const ids = GraphService.getContextFrontier({depth: 2}).strategicNeighbors.map(n => n.id);
        expect(ids).not.toContain('Neo-Master-Architecture');
    });
});

/**
 * `listEdgeRecordsByType` is the RLS-safe enumeration companion to `listNodeRecordsByType`, and the
 * seam the current-state lane landscape reads relations through. A consumer holding the raw SQLite
 * handle would see every tenant's edges; these pin that the seam does not, and that a bounded read
 * reports its bound rather than passing a clipped relation set off as the whole structure.
 */
test.describe('GraphService.listEdgeRecordsByType — RLS-safe relation enumeration', () => {
    let GraphService, originalDb;

    // No `storage.db` handle, so the enumeration takes its in-memory branch — the cache-warmed case,
    // where a foreign edge is present in the process-wide Store and only the predicate can exclude it.
    const makeEdgeDb = edges => ({
        edges  : {items: edges},
        storage: {RequestContextService: {getAgentIdentityNodeId: () => requester.value}}
    });

    test.beforeAll(async () => {
        GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
    });

    test.beforeEach(() => {
        originalDb      = GraphService.db;
        requester.value = null;
    });

    test.afterEach(() => {
        GraphService.db = originalDb;
        requester.value = null;
    });

    test('two requesters, one cache: each sees only its own edges plus the shared ones', () => {
        GraphService.db = makeEdgeDb([
            edge('e1', 'issue-1', 'issue-2', 1.0, {userId: 'tenant-a'}, 'BLOCKS'),
            edge('e2', 'issue-3', 'issue-4', 1.0, {userId: 'tenant-b'}, 'BLOCKS'),
            edge('e3', 'issue-5', 'issue-6', 1.0, {userId: null},       'PARENT_OF')
        ]);

        requester.value = '@tenant-a';
        const seenByA = GraphService.listEdgeRecordsByType({types: ['PARENT_OF', 'BLOCKS']}).records;

        requester.value = '@tenant-b';
        const seenByB = GraphService.listEdgeRecordsByType({types: ['PARENT_OF', 'BLOCKS']}).records;

        // the same warmed Store yields a different, correctly-scoped answer per requester
        expect(seenByA.map(e => e.source).sort()).toEqual(['issue-1', 'issue-5']);
        expect(seenByB.map(e => e.source).sort()).toEqual(['issue-3', 'issue-5']);
        // the decisive one: neither tenant's private relation leaks into the other's landscape
        expect(seenByA.some(e => e.source === 'issue-3')).toBe(false);
        expect(seenByB.some(e => e.source === 'issue-1')).toBe(false);
    });

    test('only the requested relation types come back — enumeration is not a whole-graph read', () => {
        GraphService.db = makeEdgeDb([
            edge('e1', 'issue-1', 'issue-2', 1.0, {userId: null}, 'BLOCKS'),
            edge('e2', 'issue-1', 'issue-9', 1.0, {userId: null}, 'MENTIONS')
        ]);

        const {records} = GraphService.listEdgeRecordsByType({types: ['BLOCKS']});

        expect(records).toEqual([{source: 'issue-1', target: 'issue-2', type: 'BLOCKS'}]);
    });

    test('a bounded read REPORTS its bound — silent truncation would fake a complete topology', () => {
        GraphService.db = makeEdgeDb([
            edge('e1', 'issue-1', 'issue-2', 1.0, {userId: null}, 'BLOCKS'),
            edge('e2', 'issue-3', 'issue-4', 1.0, {userId: null}, 'BLOCKS')
        ]);

        const clipped = GraphService.listEdgeRecordsByType({types: ['BLOCKS'], limit: 1});
        expect(clipped.records).toHaveLength(1);
        expect(clipped.truncated).toBe(true);

        const whole = GraphService.listEdgeRecordsByType({types: ['BLOCKS'], limit: 10});
        expect(whole.records).toHaveLength(2);
        expect(whole.truncated).toBe(false);
    });

    test('fails loud on a malformed type list; an empty list reads nothing rather than everything', () => {
        GraphService.db = makeEdgeDb([edge('e1', 'issue-1', 'issue-2', 1.0, {userId: null}, 'BLOCKS')]);

        expect(() => GraphService.listEdgeRecordsByType({types: 'BLOCKS'})).toThrow(/non-empty strings/);
        expect(() => GraphService.listEdgeRecordsByType({types: ['']})).toThrow(/non-empty strings/);
        expect(GraphService.listEdgeRecordsByType({types: []})).toEqual({records: [], truncated: false});
    });
});

test.describe('GraphService — bounded getNeighbors & AGENT_MEMORY description normalization (#1580)', () => {
    let GraphService, originalDb;

    test.beforeAll(async () => {
        GraphService = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
    });

    test.beforeEach(() => {
        originalDb      = GraphService.db;
        requester.value = null;
    });

    test.afterEach(() => {
        GraphService.db = originalDb;
        requester.value = null;
    });

    test('bounds hub-node getNeighbors to default limit=50, clamps 1..200, and paginates deterministically', () => {
        const nodes = [node('hub-root', {type: 'AgentIdentity', name: 'Hub'})],
              edges = [];

        for (let i = 0; i < 210; i++) {
            const id     = `mem-${String(i).padStart(3, '0')}`,
                  weight = Number((1 - (i % 5) * 0.1).toFixed(2));
            nodes.push(node(id, {type: 'AGENT_MEMORY', name: id, description: `Agent thought flow inside session s-${i}.`}));
            edges.push(edge(`e-${i}`, id, 'hub-root', weight, {}, 'AUTHORED_BY'));
        }

        GraphService.db = makeFakeDb(nodes, edges);

        const defaultPage = GraphService.getNeighbors({id: 'hub-root'});
        expect(defaultPage.limit).toBe(50);
        expect(defaultPage.offset).toBe(0);
        expect(defaultPage.neighbors).toHaveLength(50);
        expect(defaultPage.totalCount).toBe(210);
        expect(defaultPage.truncated).toBe(true);
        expect(defaultPage.nextOffset).toBe(50);
        expect(defaultPage.neighbors[0].description).toMatch(/^Turn diary entry inside session /);

        const maxClamped = GraphService.getNeighbors({id: 'hub-root', limit: 500, offset: -10});
        expect(maxClamped.limit).toBe(200);
        expect(maxClamped.offset).toBe(0);
        expect(maxClamped.neighbors).toHaveLength(200);
        expect(maxClamped.truncated).toBe(true);
        expect(maxClamped.nextOffset).toBe(200);

        const tailPage = GraphService.getNeighbors({id: 'hub-root', limit: 200, offset: 200});
        expect(tailPage.neighbors).toHaveLength(10);
        expect(tailPage.totalCount).toBe(210);
        expect(tailPage.truncated).toBe(false);
        expect(tailPage.nextOffset).toBeNull();

        const minClamped = GraphService.getNeighbors({id: 'hub-root', limit: 0});
        expect(minClamped.limit).toBe(1);
        expect(minClamped.neighbors).toHaveLength(1);
    });

    test('filters by direction, types, and relationships, deduplicates self-loops on both, and breaks ties deterministically', () => {
        GraphService.db = makeFakeDb([
            node('root',  {type: 'EPIC', name: 'Root'}),
            node('n-b',   {type: 'ISSUE', name: 'Issue B'}),
            node('n-a',   {type: 'ISSUE', name: 'Issue A'}),
            node('n-pr',  {type: 'PULL_REQUEST', name: 'PR 1'})
        ], [
            edge('e-self', 'root', 'root', 1.0, {}, 'SELF_REF'),
            edge('e-b',    'root', 'n-b',  0.8, {}, 'PARENT_OF'),
            edge('e-a-z',  'root', 'n-a',  0.8, {}, 'Z_LINK'),
            edge('e-a-a',  'root', 'n-a',  0.8, {}, 'A_LINK'),
            edge('e-in',   'n-pr', 'root', 0.9, {}, 'IMPLEMENTS')
        ]);

        const both = GraphService.getNeighbors({id: 'root', direction: 'both'});
        expect(both.neighbors.map(n => `${n.id}:${n.relationship}`)).toEqual([
            'root:SELF_REF',
            'n-pr:IMPLEMENTS',
            'n-a:A_LINK',
            'n-a:Z_LINK',
            'n-b:PARENT_OF'
        ]);

        const inbound = GraphService.getNeighbors({id: 'root', direction: 'inbound'});
        expect(inbound.neighbors.map(n => n.id)).toEqual(['root', 'n-pr']);

        const outboundIssues = GraphService.getNeighbors({
            id           : 'root',
            direction    : 'outbound',
            types        : ['ISSUE'],
            relationships: ['PARENT_OF']
        });
        expect(outboundIssues.neighbors.map(n => n.id)).toEqual(['n-b']);
        expect(outboundIssues.totalCount).toBe(1);
        expect(outboundIssues.truncated).toBe(false);
        expect(outboundIssues.nextOffset).toBeNull();
    });

    test('normalizes legacy AGENT_MEMORY descriptions across getNode, getNeighbors, searchNodes, getContextFrontier, and queryNodeTopology', () => {
        const legacyDesc = 'Agent thought flow inside session sess-1580.',
              diaryDesc  = 'Turn diary entry inside session sess-1580.';

        const frontierNode = node('frontier', {type: 'AGENT_MEMORY', name: 'Frontier Mem', description: legacyDesc}),
              memNode      = node('mem-1580', {type: 'AGENT_MEMORY', name: 'Memory 1580', description: legacyDesc}),
              customNode   = node('mem-custom', {type: 'AGENT_MEMORY', name: 'Custom Mem', description: 'Explicit custom description'}),
              issueNode    = node('issue-1580', {type: 'ISSUE', name: 'Issue 1580', description: legacyDesc});

        const fakeDb = makeFakeDb(
            [frontierNode, memNode, customNode, issueNode],
            [
                edge('e-f-m', 'frontier', 'mem-1580',   1.0, {}, 'SPAWNED_MEMORY'),
                edge('e-f-c', 'frontier', 'mem-custom', 0.9, {}, 'SPAWNED_MEMORY'),
                edge('e-f-i', 'frontier', 'issue-1580', 0.9, {}, 'GUIDES')
            ]
        );
        fakeDb.storage.db = {
            prepare: () => ({
                all: () => [memNode, customNode, issueNode].map(n => ({data: JSON.stringify(n)}))
            })
        };
        GraphService.db = fakeDb;

        expect(GraphService.getNode({id: 'mem-1580'}).description).toBe(diaryDesc);
        expect(GraphService.getNode({id: 'mem-custom'}).description).toBe('Explicit custom description');
        expect(GraphService.getNode({id: 'issue-1580'}).description).toBe(legacyDesc);

        const byIdNeighbor = new Map(GraphService.getNeighbors({id: 'frontier'}).neighbors.map(n => [n.id, n.description]));
        expect(byIdNeighbor.get('mem-1580')).toBe(diaryDesc);
        expect(byIdNeighbor.get('mem-custom')).toBe('Explicit custom description');
        expect(byIdNeighbor.get('issue-1580')).toBe(legacyDesc);

        const byIdSearch = new Map(GraphService.searchNodes({query: '1580'}).nodes.map(n => [n.id, n.description]));
        expect(byIdSearch.get('mem-1580')).toBe(diaryDesc);
        expect(byIdSearch.get('mem-custom')).toBe('Explicit custom description');
        expect(byIdSearch.get('issue-1580')).toBe(legacyDesc);

        const frontierView = GraphService.getContextFrontier();
        expect(frontierView.frontier.description).toBe(diaryDesc);
        const byIdFrontier = new Map(frontierView.strategicNeighbors.map(n => [n.id, n.description]));
        expect(byIdFrontier.get('mem-1580')).toBe(diaryDesc);
        expect(byIdFrontier.get('issue-1580')).toBe(legacyDesc);

        const topoView = GraphService.queryNodeTopology({nodeId: 'mem-1580', maxDepth: 2});
        expect(topoView.root.description).toBe(diaryDesc);
        const byIdTopo = new Map(topoView.nodes.map(n => [n.id, n.description]));
        expect(byIdTopo.get('mem-1580')).toBe(diaryDesc);
        expect(byIdTopo.get('issue-1580')).toBe(legacyDesc);
    });

    test('computes totalCount strictly after RLS visibility filtering and preserves real zero edge weights (#1580)', () => {
        requester.value = '@seat-a';

        GraphService.db = makeFakeDb(
            [
                node('hub', {type: 'AgentIdentity', sharedEntity: true}),
                node('vis-default', {type: 'ISSUE', sharedEntity: true}),
                node('vis-zero',    {type: 'MESSAGE', sharedEntity: true}),
                node('hidden-node', {type: 'AGENT_MEMORY', userId: 'seat-b'}),
                node('hidden-edge-target', {type: 'ISSUE', sharedEntity: true})
            ],
            [
                edge('e-default',     'hub', 'vis-default',        undefined, {},                  'GUIDES'),
                edge('e-zero',        'hub', 'vis-zero',           0,         {},                  'SENT_TO'),
                edge('e-hidden-node', 'hub', 'hidden-node',        0.95,      {},                  'AUTHORED_BY'),
                edge('e-hidden-edge', 'hub', 'hidden-edge-target', 0.90,      {userId: 'seat-b'},  'MENTIONS')
            ]
        );

        const page = GraphService.getNeighbors({id: 'hub', limit: 1});
        expect(page.totalCount).toBe(2);
        expect(page.truncated).toBe(true);
        expect(page.nextOffset).toBe(1);
        expect(page.neighbors).toHaveLength(1);
        expect(page.neighbors[0]).toMatchObject({id: 'vis-default', weight: 1.0});

        const page2 = GraphService.getNeighbors({id: 'hub', limit: 5, offset: 1});
        expect(page2.totalCount).toBe(2);
        expect(page2.truncated).toBe(false);
        expect(page2.nextOffset).toBeNull();
        expect(page2.neighbors).toHaveLength(1);
        expect(page2.neighbors[0]).toMatchObject({id: 'vis-zero', weight: 0});
    });
});
