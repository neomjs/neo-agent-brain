import {setup} from '../../../setup.mjs';

const appName = 'AiGraphTest';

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
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import Database       from '../../../../../ai/graph/Database.mjs';
import SQLite         from '../../../../../ai/graph/storage/SQLite.mjs';
import BetterSqlite   from 'better-sqlite3';
import fs             from 'fs-extra';
import os             from 'node:os';
import path           from 'path';

test.describe('Neo.ai.graph.Database', () => {
    let db;
    let testRun = 0;

    // Build an isolated tmp path for the database file tests
    const tmpDir = os.tmpdir();
    if (!fs.existsSync(tmpDir)) {
        fs.mkdirSync(tmpDir, { recursive: true });
    }
    let dbPath;

    test.beforeEach(async () => {
        testRun++;
        dbPath = path.join(tmpDir, `neo-graph-test-${Date.now()}-${Math.random().toString(36).substring(7)}.db`);
        db = Neo.create(Database, {
            id: 'my-graph-db-' + testRun
        });
    });

    function seedLegacyGraphFile({schemaVersion} = {}) {
        const legacyDb = new BetterSqlite(dbPath);

        try {
            legacyDb.exec(`
                CREATE TABLE Nodes (
                    id TEXT PRIMARY KEY,
                    data TEXT NOT NULL
                );
                CREATE TABLE Edges (
                    id TEXT PRIMARY KEY,
                    source TEXT NOT NULL,
                    target TEXT NOT NULL,
                    type TEXT NOT NULL,
                    data TEXT NOT NULL
                );
            `);

            legacyDb.prepare('INSERT INTO Nodes (id, data) VALUES (?, ?)').run(
                'legacy-source',
                JSON.stringify({id: 'legacy-source', label: 'Legacy', properties: {name: 'Source'}})
            );
            legacyDb.prepare('INSERT INTO Nodes (id, data) VALUES (?, ?)').run(
                'legacy-target',
                JSON.stringify({id: 'legacy-target', label: 'Legacy', properties: {name: 'Target'}})
            );
            legacyDb.prepare('INSERT INTO Edges (id, source, target, type, data) VALUES (?, ?, ?, ?, ?)').run(
                'legacy-edge',
                'legacy-source',
                'legacy-target',
                'LEGACY',
                JSON.stringify({id: 'legacy-edge', source: 'legacy-source', target: 'legacy-target', type: 'LEGACY'})
            );

            if (schemaVersion !== undefined) {
                legacyDb.exec(`
                    CREATE TABLE SchemaVersion (
                        id TEXT PRIMARY KEY,
                        version INTEGER NOT NULL,
                        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                    );
                `);
                legacyDb.prepare('INSERT INTO SchemaVersion (id, version) VALUES (?, ?)').run('graph', schemaVersion);
            }
        } finally {
            legacyDb.close();
        }
    }

    function createSchemaProbe() {
        const storage = Object.create(SQLite.prototype);

        Object.defineProperties(storage, {
            db: {
                configurable: true,
                value       : new BetterSqlite(dbPath),
                writable    : true
            },
            dbPath: {
                configurable: true,
                value       : dbPath,
                writable    : true
            }
        });

        return storage
    }

    test.afterEach(() => {
        db?.destroy();
        db = null;
        if (fs.existsSync(dbPath)) {
            try { fs.unlinkSync(dbPath); } catch (e) {}
            try { fs.unlinkSync(dbPath + '-wal'); } catch (e) {}
            try { fs.unlinkSync(dbPath + '-shm'); } catch (e) {}
        }
    });

    test('should own requester-scoped vicinity markers through the Neo class lifecycle', () => {
        const markers = db.vicinityLoadedNodes;

        expect(markers).toBeInstanceOf(Neo.core.Base);
        expect(markers.className).toBe('Neo.ai.graph.RequestScopedVicinitySet');
        expect(markers.scopeResolver).toBeInstanceOf(Function);

        db.destroy();
        db = null;

        expect(markers.isDestroyed).toBe(true)
    });

    test('should add and retrieve a node correctly', async () => {
        db.addNode({ id: 'node1', label: 'Person', properties: { name: 'Alice' } });

        expect(db.nodes.getCount()).toBe(1);
        expect(db.nodes.get('node1').label).toBe('Person');
        expect(db.nodes.get('node1').properties.name).toBe('Alice');
    });

    test('should add an edge correctly', async () => {
        db.addNode({ id: 'node1' });
        db.addNode({ id: 'node2' });

        db.addEdge({ id: 'edge1', source: 'node1', target: 'node2', type: 'KNOWS' });

        expect(db.edges.getCount()).toBe(1);
        expect(db.edges.get('edge1').type).toBe('KNOWS');
    });

    test('should traverse adjacent nodes (outbound)', async () => {
        db.addNode({ id: 'node1' });
        db.addNode({ id: 'node2' });
        db.addNode({ id: 'node3' });

        db.addEdge({ source: 'node1', target: 'node2', type: 'KNOWS' });
        db.addEdge({ source: 'node1', target: 'node3', type: 'LIKES' });

        let adjacent = db.getAdjacentNodes('node1', 'outbound', 'KNOWS');
        expect(adjacent.length).toBe(1);
        expect(adjacent[0].id).toBe('node2');

        let allOutbound = db.getAdjacentNodes('node1', 'outbound');
        expect(allOutbound.length).toBe(2);
    });

    test('should cascade delete edges when a node is removed', async () => {
        db.addNode({ id: 'node1' });
        db.addNode({ id: 'node2' });

        db.addEdge({ id: 'edge1', source: 'node1', target: 'node2', type: 'KNOWS' });
        expect(db.edges.getCount()).toBe(1);

        db.removeNode('node1');

        expect(db.nodes.getCount()).toBe(1);
        expect(db.edges.getCount()).toBe(0); // Edge should be deleted because its source node is gone
    });

    test('should reject invalid node ids before Store.remove sees null (#11698)', async () => {
        expect(() => db.removeNode(null)).toThrow(/non-empty string node id/);
        expect(() => db.removeNode(undefined)).toThrow(/non-empty string node id/);
        expect(() => db.removeNode('')).toThrow(/non-empty string node id/);
    });

    test('should enforce the dotted marker-path contract without storage', () => {
        db.addNode({
            id        : 'cleanup-candidate',
            properties: {cleanup: {marker: null}}
        });

        expect(() => db.removeNodeIfUnreferenced('cleanup-candidate', {
            requiredPropertyPath : '$.properties.items[0].marker',
            requiredPropertyValue: null
        })).toThrow(/rooted dotted identifier syntax/);
        expect(() => db.removeNodeIfUnreferenced('cleanup-candidate', {
            requiredPropertyPath : '$.properties..marker',
            requiredPropertyValue: null
        })).toThrow(/rooted dotted identifier syntax/);
        expect(db.removeNodeIfUnreferenced('cleanup-candidate', {
            requiredPropertyPath : '$.properties.cleanup.marker',
            requiredPropertyValue: null
        })).toBe(true);
    });

    test('should persist nodes and edges properly using SQLite storage adapter', async () => {
        // Clean out previous runs
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

        let storage = Neo.create(SQLite, { dbPath });
        await storage.initAsync();

        let persistentDb = Neo.create(Database, {
            id     : 'sqlite-graph-test',
            storage: storage
        });

        persistentDb.addNode({ id: 'node1', label: 'Person', properties: { name: 'Alice' } });
        persistentDb.addNode({ id: 'node2', label: 'Person', properties: { name: 'Bob' } });
        persistentDb.addEdge({ id: 'e1', source: 'node1', target: 'node2', type: 'KNOWS', weight: 1.0 });

        expect(persistentDb.nodes.getCount()).toBe(2);
        expect(persistentDb.edges.getCount()).toBe(1);

        // Discard DB and ensure disk mapping survives via new instance
        persistentDb.destroy();

        let storageReload = Neo.create(SQLite, { dbPath });
        await storageReload.initAsync();

        let reloadDb = Neo.create(Database, {
            id     : 'sqlite-graph-reload',
            storage: storageReload
        });

        await storageReload.load();

        // Since Graph uses Distributed Lazy Loading, memory limits are 0 until accessed intelligently natively!
        expect(reloadDb.nodes.getCount()).toBe(0);
        expect(reloadDb.edges.getCount()).toBe(0);

        // Fetch Vicinity synchronously simulating standalone engine Traversal perfectly.
        reloadDb.getAdjacentNodes('node1');

        expect(reloadDb.nodes.getCount()).toBe(2);
        expect(reloadDb.edges.getCount()).toBe(1);
        expect(reloadDb.nodes.get('node1').properties.name).toBe('Alice');
        expect(reloadDb.edges.get('e1').type).toBe('KNOWS');

        reloadDb.destroy();
    });

    const nextMacrotask = () => new Promise(resolve => setImmediate(resolve));

    // A hub with eight leaves on disk (leaf1 labelled `Pinned`), read leaf by leaf
    // through a cache bounded at four nodes. Eviction runs on the macrotask after the reads.
    const readHubLeavesThroughBoundedCache = async ({pins = null, collect = true} = {}) => {
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

        const writerStorage = Neo.create(SQLite, {dbPath});
        await writerStorage.initAsync();

        const writer = Neo.create(Database, {id: 'bounded-cache-writer-' + testRun, storage: writerStorage});

        writer.addNode({id: 'hub', label: 'Hub', properties: {name: 'hub'}});

        for (let i = 1; i <= 8; i++) {
            writer.addNode({id: `leaf${i}`, label: i === 1 ? 'Pinned' : 'Leaf', properties: {n: i}});
            writer.addEdge({id: `e${i}`, source: 'hub', target: `leaf${i}`, type: 'HAS'})
        }

        writer.destroy();

        const readerStorage = Neo.create(SQLite, {dbPath});
        await readerStorage.initAsync();

        const reader = Neo.create(Database, {id: 'bounded-cache-reader-' + testRun, storage: readerStorage, maxGraphNodes: 4});
        await readerStorage.load();

        if (pins) reader.pin(pins);

        for (let i = 1; i <= 8; i++) reader.getAdjacentNodes(`leaf${i}`, 'both');

        if (collect) await nextMacrotask();

        return reader
    };

    test('eviction waits for the synchronous flow that loaded the vicinities to end (#1959)', async () => {
        const reader = await readHubLeavesThroughBoundedCache({collect: false});

        // A caller iterating the cache after its loads sees all of them
        expect(reader.nodes.getCount()).toBe(9);

        await nextMacrotask();

        expect(reader.nodes.getCount()).toBeLessThanOrEqual(4);

        reader.destroy()
    });

    test('nodes with a pinned label survive eviction (#1959)', async () => {
        const reader = await readHubLeavesThroughBoundedCache({pins: {labels: ['Pinned']}});

        expect(reader.nodes.get('leaf1')?.label).toBe('Pinned');
        expect(reader.nodes.get('leaf2')).toBeFalsy();

        reader.destroy()
    });

    test('a bounded cache evicts its least recent nodes with their edges, and an evicted node reloads unchanged (#1959)', async () => {
        const reader = await readHubLeavesThroughBoundedCache();

        expect(reader.nodes.getCount()).toBeLessThanOrEqual(4);
        // A cached edge never outlives either end, so no adjacency answer comes from a partial vicinity
        reader.edges.items.forEach(edge => {
            expect(reader.nodes.get(edge.source), `edge ${edge.id} kept its source`).toBeTruthy();
            expect(reader.nodes.get(edge.target), `edge ${edge.id} kept its target`).toBeTruthy()
        });

        expect(reader.nodes.get('leaf1')).toBeFalsy();
        expect(reader.edges.get('e1')).toBeFalsy();
        expect(reader.vicinityLoadedNodes.has('leaf1')).toBe(false);

        expect(reader.getAdjacentNodes('leaf1', 'both').map(node => node.id)).toEqual(['hub']);
        expect(reader.nodes.get('leaf1').properties).toEqual({n: 1});
        expect(reader.edges.get('e1').type).toBe('HAS');

        reader.destroy()
    });

    test('getNode reads one node without its edges, and leaves its neighbourhood to be loaded (#2355)', async () => {
        const reader = await readHubLeavesThroughBoundedCache(),
              load   = reader.storage.loadNodeVicinitySync;
        let loads = 0;

        reader.storage.loadNodeVicinitySync = (...args) => {loads++; return load.apply(reader.storage, args)};
        reader.autoSave = false;
        reader.edges.remove(reader.edges.items.map(edge => edge.id));
        reader.nodes.remove(reader.nodes.items.map(node => node.id));
        reader.vicinityLoadedNodes.clear();
        reader.autoSave = true;

        expect(reader.getNode('hub').properties).toEqual({name: 'hub'});
        expect(reader.getNode('hub'), 'the second read is the cached record').toBe(reader.nodes.get('hub'));
        expect(reader.getNode('nobody')).toBeNull();
        expect([loads, reader.nodes.getCount(), reader.edges.getCount()]).toEqual([0, 1, 0]);

        expect(reader.getAdjacentNodes('hub', 'both')).toHaveLength(8);
        expect(loads).toBe(1);

        reader.destroy()
    });

    test('getNode answers a peer\'s later write, and writes nothing itself (#2355)', async () => {
        const reader = await readHubLeavesThroughBoundedCache(),
              peer   = new BetterSqlite(dbPath),
              logs   = () => peer.prepare('SELECT count(*) AS count FROM GraphLog').get().count;

        expect(reader.getNode('leaf3').properties).toEqual({n: 3});

        peer.prepare('UPDATE Nodes SET data = ? WHERE id = ?').run(JSON.stringify({id: 'leaf3', label: 'Leaf', properties: {n: 33}}), 'leaf3');

        const before = logs();

        expect(reader.getNode('leaf3').properties).toEqual({n: 33});
        expect(logs(), 'a read leaves no trace in the log').toBe(before);

        peer.close();
        reader.destroy()
    });

    test('eviction deletes no storage row (#1959)', async () => {
        const rowCount = () => {
            const raw   = new BetterSqlite(dbPath, {readonly: true}),
                  count = raw.prepare('SELECT (SELECT COUNT(*) FROM Nodes) AS nodes, (SELECT COUNT(*) FROM Edges) AS edges').get();

            raw.close();
            return count
        };

        const reader = await readHubLeavesThroughBoundedCache();

        expect(reader.nodes.getCount()).toBeLessThanOrEqual(4);
        expect(rowCount()).toEqual({nodes: 9, edges: 8});

        reader.destroy()
    });

    test('an unbounded cache keeps every node it loaded', async () => {
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

        const storage = Neo.create(SQLite, {dbPath});
        await storage.initAsync();

        const graph = Neo.create(Database, {id: 'unbounded-cache-' + testRun, storage});

        for (let i = 1; i <= 8; i++) graph.addNode({id: `n${i}`, label: 'Leaf'});

        expect(graph.maxGraphNodes).toBeNull();
        expect(graph.nodes.getCount()).toBe(8);

        graph.destroy()
    });

    test('SQLite storage rejects invalid node ids before persistence (#11698)', async () => {
        let storage = Neo.create(SQLite, { dbPath });
        await storage.initAsync();

        try {
            expect(() => storage.addNodes([{ id: null, label: 'Broken', properties: {} }])).toThrow(/non-empty string id/);
            expect(() => storage.addNodes([{ label: 'Broken', properties: {} }])).toThrow(/non-empty string id/);
        } finally {
            storage.destroy();
        }
    });

    test('SQLite conditional deletion rejects non-dotted marker paths', async () => {
        let storage = Neo.create(SQLite, {dbPath});
        await storage.initAsync();

        try {
            expect(() => storage.removeNodeIfUnreferenced('cleanup-candidate', {
                requiredPropertyPath : '$.properties.items[0].marker',
                requiredPropertyValue: null
            })).toThrow(/rooted dotted identifier syntax/);
            expect(() => storage.removeNodeIfUnreferenced('cleanup-candidate', {
                requiredPropertyPath : '$.properties..marker',
                requiredPropertyValue: null
            })).toThrow(/rooted dotted identifier syntax/);
        } finally {
            storage.destroy();
        }
    });

    test('SQLite initSchema preserves legacy graph rows when GraphLog is missing (#10233)', async () => {
        seedLegacyGraphFile();

        let storage = Neo.create(SQLite, { dbPath });
        await storage.initAsync();

        try {
            expect(storage.db.prepare('SELECT COUNT(*) as c FROM Nodes').get().c).toBe(2);
            expect(storage.db.prepare('SELECT COUNT(*) as c FROM Edges').get().c).toBe(1);
            expect(storage.db.prepare('SELECT version FROM SchemaVersion WHERE id = ?').get('graph').version).toBe(1);
            expect(storage.db.prepare('PRAGMA table_info(Nodes)').all().map(column => column.name)).toContain('user_id');
            expect(storage.db.prepare('PRAGMA table_info(Edges)').all().map(column => column.name)).toContain('user_id');
            expect(storage.db.prepare('PRAGMA table_info(GraphLog)').all().map(column => column.name))
                .toEqual(expect.arrayContaining(['event_id', 'event_payload']));
            expect(storage.db.prepare('SELECT COUNT(*) as c FROM GraphLog').get().c).toBe(0);
        } finally {
            if (storage.db?.open) storage.db.close();
            storage.destroy();
        }
    });

    test('SQLite migrates legacy GraphLog rows and exposes typed events without losing invalidation history (#15114)', async () => {
        seedLegacyGraphFile();

        const legacyDb = new BetterSqlite(dbPath);

        try {
            legacyDb.exec(`
                CREATE TABLE GraphLog (
                    log_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    entity_id TEXT NOT NULL,
                    entity_type TEXT NOT NULL
                );
            `);
            legacyDb.prepare('INSERT INTO GraphLog(entity_id, entity_type) VALUES (?, ?)')
                .run('legacy-source', 'nodes');
        } finally {
            legacyDb.close();
        }

        const storage = Neo.create(SQLite, {dbPath});
        await storage.initAsync();

        try {
            const columns = storage.db.prepare('PRAGMA table_info(GraphLog)').all().map(column => column.name);
            expect(columns).toEqual(expect.arrayContaining(['event_id', 'event_payload']));
            expect(storage.db.prepare('SELECT entity_id, entity_type FROM GraphLog WHERE log_id = 1').get())
                .toEqual({entity_id: 'legacy-source', entity_type: 'nodes'});

            const appended = storage.appendGraphLogEvent({
                entityId : 'MESSAGE:task-1',
                eventId  : 'task-event-1',
                eventType: 'task_state_changed',
                payload  : {schemaVersion: 'task-state-change.v1', taskId: 'MESSAGE:task-1'}
            });
            const row = storage.db.prepare(`
                SELECT log_id, entity_id, entity_type, event_id, event_payload
                FROM GraphLog
                WHERE event_id = ?
            `).get('task-event-1');

            expect(appended).toEqual({eventId: 'task-event-1', logId: row.log_id});
            expect(row).toMatchObject({
                entity_id  : 'MESSAGE:task-1',
                entity_type: 'task_state_changed',
                event_id   : 'task-event-1'
            });
            expect(JSON.parse(row.event_payload)).toEqual({
                schemaVersion: 'task-state-change.v1',
                taskId       : 'MESSAGE:task-1'
            });

            const delta = storage.getDeltaLog(0);
            expect(delta.invalidNodes).toContain('legacy-source');
            expect(delta.events).toEqual([row]);
        } finally {
            if (storage.db?.open) storage.db.close();
            storage.destroy();
        }
    });

    test('SQLite pages GraphLog before materialization and carries per-entity log ids (#16677)', async () => {
        const storage = Neo.create(SQLite, {dbPath});
        await storage.initAsync();

        try {
            const insert = storage.db.prepare('INSERT INTO GraphLog(entity_id, entity_type) VALUES (?, ?)');
            insert.run('page-node-1', 'nodes');
            insert.run('page-node-2', 'nodes');
            insert.run('page-node-3', 'nodes');

            const first = storage.getDeltaLog(0, {limit: 2});

            expect(first.invalidNodes).toEqual(['page-node-1', 'page-node-2']);
            expect(first.entityLogIds.get('page-node-1')).toBe(1);
            expect(first.entityLogIds.get('page-node-2')).toBe(2);
            expect(first.lastLogId).toBe(2);
            expect(first.hasMore).toBe(true);

            const second = storage.getDeltaLog(first.lastLogId, {limit: 2});

            expect(second.invalidNodes).toEqual(['page-node-3']);
            expect(second.entityLogIds.get('page-node-3')).toBe(3);
            expect(second.lastLogId).toBe(3);
            expect(second.hasMore).toBe(false);

            insert.run('page-node-4', 'nodes');

            const frozen = storage.getDeltaLog(first.lastLogId, {limit: 2, untilId: second.lastLogId});
            expect(frozen.invalidNodes).toEqual(['page-node-3']);
            expect(frozen.lastLogId).toBe(3);
            expect(frozen.hasMore).toBe(false);

            const tail = storage.getDeltaLog(frozen.lastLogId, {limit: 2});
            expect(tail.invalidNodes).toEqual(['page-node-4']);
            expect(tail.lastLogId).toBe(4);

            expect(() => storage.getDeltaLog(0, {limit: 0})).toThrow(/positive integer/);
            expect(() => storage.getDeltaLog(0, {limit: 1.5})).toThrow(/positive integer/);
            expect(() => storage.getDeltaLog(0, {untilId: -1})).toThrow(/non-negative integer/);
        } finally {
            if (storage.db?.open) storage.db.close();
            storage.destroy();
        }
    });

    test('SQLite migrates legacy SummarizationJobs rows with nullable durable receipt columns (#16105)', async () => {
        seedLegacyGraphFile();

        const legacyDb = new BetterSqlite(dbPath);

        try {
            legacyDb.exec(`
                CREATE TABLE SummarizationJobs (
                    session_id TEXT PRIMARY KEY,
                    status TEXT NOT NULL CHECK(status IN ('pending', 'in_progress', 'completed', 'failed')),
                    lease_token TEXT,
                    expires_at INTEGER,
                    retry_count INTEGER DEFAULT 0
                )
            `);
            legacyDb.prepare(`
                INSERT INTO SummarizationJobs (
                    session_id, status, lease_token, expires_at, retry_count
                )
                VALUES ('legacy-summary', 'completed', NULL, NULL, 7)
            `).run();
        } finally {
            legacyDb.close();
        }

        const storage = Neo.create(SQLite, {dbPath});
        await storage.initAsync();

        try {
            const columns = storage.db.prepare('PRAGMA table_info(SummarizationJobs)')
                .all()
                .map(column => column.name);

            expect(columns).toEqual(expect.arrayContaining([
                'result_envelope',
                'result_encoding',
                'result_staged_at',
                'result_acknowledged_at',
                'result_last_replayed_at'
            ]));
            expect(storage.db.prepare(`
                SELECT session_id, status, retry_count, result_envelope
                FROM SummarizationJobs
                WHERE session_id = 'legacy-summary'
            `).get()).toEqual({
                session_id     : 'legacy-summary',
                status         : 'completed',
                retry_count    : 7,
                result_envelope: null
            });
        } finally {
            if (storage.db?.open) storage.db.close();
            storage.destroy();
        }
    });

    test('SQLite initSchema refuses unsupported graph schema versions without wipe opt-in (#10233)', async () => {
        seedLegacyGraphFile({schemaVersion: 999});

        const storage = createSchemaProbe();

        try {
            expect(() => storage.initSchema()).toThrow(/Unsupported SQLite graph schema version 999/);
        } finally {
            if (storage.db?.open) storage.db.close();
        }

        const verifyDb = new BetterSqlite(dbPath);

        try {
            expect(verifyDb.prepare('SELECT COUNT(*) as c FROM Nodes').get().c).toBe(2);
            expect(verifyDb.prepare('SELECT COUNT(*) as c FROM Edges').get().c).toBe(1);
            expect(verifyDb.prepare('SELECT version FROM SchemaVersion WHERE id = ?').get('graph').version).toBe(999);
        } finally {
            verifyDb.close();
        }
    });

    test('SQLite initSchema resets unsupported graph schema only with explicit wipe opt-in (#10233)', async () => {
        seedLegacyGraphFile({schemaVersion: 999});

        const previousWipeOptIn = process.env.NEO_ALLOW_SCHEMA_WIPE;
        const originalWarn      = console.warn;
        const warnings          = [];
        const storage           = createSchemaProbe();

        try {
            process.env.NEO_ALLOW_SCHEMA_WIPE = 'true';
            console.warn = message => warnings.push(String(message));

            storage.initSchema();

            expect(storage.db.prepare('SELECT COUNT(*) as c FROM Nodes').get().c).toBe(0);
            expect(storage.db.prepare('SELECT COUNT(*) as c FROM Edges').get().c).toBe(0);
            expect(storage.db.prepare('SELECT version FROM SchemaVersion WHERE id = ?').get('graph').version).toBe(1);
            expect(warnings.join('\n')).toContain('NEO_ALLOW_SCHEMA_WIPE=true');
            expect(warnings.join('\n')).toContain('Unsupported SQLite graph schema version 999');
        } finally {
            console.warn = originalWarn;
            if (previousWipeOptIn === undefined) {
                delete process.env.NEO_ALLOW_SCHEMA_WIPE;
            } else {
                process.env.NEO_ALLOW_SCHEMA_WIPE = previousWipeOptIn;
            }
            if (storage.db?.open) storage.db.close();
        }
    });

    test('SQLite storage enables foreign_keys pragma — source-side Edges cascade-delete (#10856)', async () => {
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

        let storage = Neo.create(SQLite, { dbPath });
        await storage.initAsync();

        // The pragma must be ON for the schema-declared `Edges` ON DELETE CASCADE to fire.
        // SQLite default is OFF; explicit init pragma is the only enable path per-connection.
        const pragmaState = storage.db.pragma('foreign_keys', { simple: true });
        expect(pragmaState).toBe(1);

        // Direct-SQL fixture (bypasses application-layer edge cleanup so we test FK cascade specifically).
        storage.db.prepare('INSERT INTO Nodes (id, data) VALUES (?, ?)').run('cascade-source', '{}');
        storage.db.prepare('INSERT INTO Nodes (id, data) VALUES (?, ?)').run('cascade-target', '{}');
        storage.db.prepare('INSERT INTO Edges (id, source, target, type, data) VALUES (?, ?, ?, ?, ?)')
            .run('cascade-edge', 'cascade-source', 'cascade-target', 'KNOWS', '{}');

        expect(storage.db.prepare('SELECT COUNT(*) as c FROM Edges').get().c).toBe(1);

        // Direct-SQL delete of the source Node — only the FK ON DELETE CASCADE can remove the edge here.
        storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run('cascade-source');

        expect(storage.db.prepare('SELECT COUNT(*) as c FROM Edges').get().c).toBe(0);
        expect(storage.db.prepare('SELECT COUNT(*) as c FROM Nodes').get().c).toBe(1);

        storage.destroy();
    });

    test('SQLite storage enables foreign_keys pragma — target-side Edges cascade-delete (#10856)', async () => {
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

        let storage = Neo.create(SQLite, { dbPath });
        await storage.initAsync();

        // Mirror of the source-side test. The schema declares both source AND target FKs with
        // ON DELETE CASCADE; this test asserts the target-side cascade fires equivalently.
        const pragmaState = storage.db.pragma('foreign_keys', { simple: true });
        expect(pragmaState).toBe(1);

        storage.db.prepare('INSERT INTO Nodes (id, data) VALUES (?, ?)').run('cascade-source', '{}');
        storage.db.prepare('INSERT INTO Nodes (id, data) VALUES (?, ?)').run('cascade-target', '{}');
        storage.db.prepare('INSERT INTO Edges (id, source, target, type, data) VALUES (?, ?, ?, ?, ?)')
            .run('cascade-edge', 'cascade-source', 'cascade-target', 'KNOWS', '{}');

        expect(storage.db.prepare('SELECT COUNT(*) as c FROM Edges').get().c).toBe(1);

        // Direct-SQL delete of the TARGET Node — target-side FK ON DELETE CASCADE.
        storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run('cascade-target');

        expect(storage.db.prepare('SELECT COUNT(*) as c FROM Edges').get().c).toBe(0);
        expect(storage.db.prepare('SELECT COUNT(*) as c FROM Nodes').get().c).toBe(1);

        storage.destroy();
    });

    test('should execute graph mutations synchronously within an atomic transaction', async () => {
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

        let storage = Neo.create(SQLite, { dbPath });
        await storage.initAsync();

        let dbTransaction = Neo.create(Database, {
            id     : 'sqlite-graph-transcation',
            storage: storage
        });

        dbTransaction.transaction(() => {
            dbTransaction.addNode({ id: 'X' });
            dbTransaction.addNode({ id: 'Y' });
            dbTransaction.addEdge({ id: 'E1', source: 'X', target: 'Y', type: 'TEST' });

            // Nested checks should "see" data instantly in isolated synchronous thread natively
            expect(dbTransaction.nodes.getCount()).toBe(2);
            expect(dbTransaction.edges.getCount()).toBe(1);
        });

        // After transaction executes SQLite synchronously, verifying data survived cleanly natively
        expect(dbTransaction.nodes.getCount()).toBe(2);

        // Ensure disk mappings captured transaction cleanly
        dbTransaction.destroy();

        let storageReload = Neo.create(SQLite, { dbPath });
        await storageReload.initAsync();

        let reloadDb = Neo.create(Database, {
            id     : 'sqlite-graph-txn-reload',
            storage: storageReload
        });
        await storageReload.load();

        // Distributed Vicinity Load mapping Lazy Memory internally perfectly
        reloadDb.getAdjacentNodes('X');

        expect(reloadDb.edges.getCount()).toBe(1);
        reloadDb.destroy();
    });

    test('should instantly rollback Memory Collections if transaction boundary throws', async () => {
        let dbRollback = Neo.create(Database, { id: 'graph-rollback-test' });

        dbRollback.addNode({ id: 'Base' });
        expect(dbRollback.nodes.getCount()).toBe(1);

        try {
            dbRollback.transaction(() => {
                dbRollback.addNode({ id: 'Poison' });
                dbRollback.addEdge({ id: 'badEdge', source: 'Base', target: 'Poison' });

                // Assert it works momentarily
                expect(dbRollback.nodes.getCount()).toBe(2);

                throw new Error("Triggered Exception!");
            });
        } catch(e) {
            // Error intentionally caught gracefully natively
        }

        // Memory rollback sequence has automatically fired instantly deleting uncommitted nodes cleanly!
        expect(dbRollback.nodes.getCount()).toBe(1);
        expect(dbRollback.edges.getCount()).toBe(0);
        expect(!dbRollback.nodes.has('Poison')).toBe(true);

        dbRollback.destroy();
    });

    test('should rollback remove-by-key node removal without TypeError on string.Symbol assignment (#11595)', async () => {
        // Regression: GraphMaintenanceService apoptosis pass called
        // GraphService.removeNodes(['CONCEPT:foo', ...]) inside a transaction; on rollback, the
        // mutate event payload's removedItems contained STRING IDs (not actual node objects)
        // because Collection.Base.splice() emitted `toRemoveArray || removedItems` — the INPUT
        // key array, not the locally-computed actual-removed-objects array. Rollback then called
        // store.add(stringIds) which triggered Store.assignInternalId() to attempt setting
        // Symbol(Neo.internalId) on a primitive string → TypeError.
        //
        // Fix at src/collection/Base.mjs:1611: emit `removedItems` (local objects), not
        // `toRemoveArray || removedItems`. This test exercises the exact failure path: remove
        // node by key inside transaction → throw → rollback must restore the node-as-object
        // without TypeError.
        let dbRollbackByKey = Neo.create(Database, { id: 'graph-rollback-by-key-test' });

        dbRollbackByKey.addNode({ id: 'CONCEPT:sunset-restart-cycle', type: 'CONCEPT', label: 'pre-remove-state' });
        expect(dbRollbackByKey.nodes.getCount()).toBe(1);

        try {
            dbRollbackByKey.transaction(() => {
                dbRollbackByKey.removeNode('CONCEPT:sunset-restart-cycle'); // remove by STRING key
                expect(dbRollbackByKey.nodes.getCount()).toBe(0);
                throw new Error('Simulated apoptosis pass failure (post-removal)');
            });
        } catch(e) {
            expect(e.message).toBe('Simulated apoptosis pass failure (post-removal)');
        }

        // Rollback must restore the original node WITHOUT throwing TypeError on string-as-object.
        expect(dbRollbackByKey.nodes.getCount()).toBe(1);
        expect(dbRollbackByKey.nodes.has('CONCEPT:sunset-restart-cycle')).toBe(true);
        // Verify the restored node is the original OBJECT (not a string wrapper).
        const restored = dbRollbackByKey.nodes.get('CONCEPT:sunset-restart-cycle');
        expect(typeof restored).toBe('object');
        expect(restored.label).toBe('pre-remove-state');

        dbRollbackByKey.destroy();
    });

    test('should rollback remove-by-key edge removal without TypeError (#11595)', async () => {
        // Sibling regression: same shape-mismatch class on the edge-removal path.
        // `Database.removeEdge(edgeId)` flows STRING IDs through the mutate event. Rollback must
        // restore the edge as an OBJECT without TypeError on string.Symbol assignment. The paired
        // edge rollback path must remain covered; removing edges by string ID must not regress.
        let dbEdgeRollback = Neo.create(Database, { id: 'graph-edge-rollback-test' });

        dbEdgeRollback.addNode({ id: 'A', label: 'src' });
        dbEdgeRollback.addNode({ id: 'B', label: 'dst' });
        dbEdgeRollback.addEdge({ id: 'AB', source: 'A', target: 'B', type: 'TEST' });
        expect(dbEdgeRollback.edges.getCount()).toBe(1);
        expect(dbEdgeRollback.edges.get('AB').type).toBe('TEST');

        try {
            dbEdgeRollback.transaction(() => {
                dbEdgeRollback.removeEdge('AB'); // remove by STRING key
                expect(dbEdgeRollback.edges.getCount()).toBe(0);
                throw new Error('Simulated post-edge-removal failure');
            });
        } catch(e) {
            expect(e.message).toBe('Simulated post-edge-removal failure');
        }

        // Rollback must restore the original edge OBJECT (not a string wrapper).
        expect(dbEdgeRollback.edges.getCount()).toBe(1);
        expect(dbEdgeRollback.edges.has('AB')).toBe(true);
        const restoredEdge = dbEdgeRollback.edges.get('AB');
        expect(typeof restoredEdge).toBe('object');
        expect(restoredEdge.source).toBe('A');
        expect(restoredEdge.target).toBe('B');
        expect(restoredEdge.type).toBe('TEST');

        dbEdgeRollback.destroy();
    });

    for (const hydrated of [false, true]) {
        test(`failed edge removals preserve ${hydrated ? 'hydrated' : 'raw'} indexes and SQLite state`, async () => {
            const storage = Neo.create(SQLite, {dbPath: ':memory:'});
            await storage.initAsync();

            const graph = Neo.create(Database, {storage});

            try {
                graph.transaction(() => {
                    graph.addNode({id: 'source', label: 'ORDINARY'});
                    graph.addNode({id: 'target', label: 'ORDINARY'});
                    graph.addEdge({id: 'edge', source: 'source', target: 'target', type: 'RELATED_TO'});
                });
                graph.syncCache();

                if (hydrated) {
                    graph.edges.get('edge');
                }

                expect(Neo.isRecord(graph.edges.map.get('edge'))).toBe(hydrated);

                const snapshot = () => ({
                    nodes : storage.db.prepare('SELECT * FROM Nodes ORDER BY id').all(),
                    edges : storage.db.prepare('SELECT * FROM Edges ORDER BY id').all(),
                    log   : storage.db.prepare('SELECT * FROM GraphLog ORDER BY log_id').all(),
                    cursor: graph.lastSyncId
                });
                const before = snapshot();

                for (let attempt = 0; attempt < 3; attempt++) {
                    expect(() => graph.transaction(() => {
                        graph.removeEdge('edge');
                        throw new Error('abort edge removal');
                    })).toThrow('abort edge removal');

                    expect(snapshot()).toEqual(before);
                    expect(graph.edges.getCount()).toBe(1);
                    expect(graph.edges.getByIndex('source', 'source').map(edge => edge.id)).toEqual(['edge']);
                    expect(graph.edges.getByIndex('target', 'target').map(edge => edge.id)).toEqual(['edge']);
                    expect(graph.getAdjacentNodes('source').map(node => node.id)).toEqual(['target']);
                    expect(graph.getAdjacentNodes('target', 'inbound').map(node => node.id)).toEqual(['source']);
                }

                storage.addNodes([{id: 'unrelated-writer', label: 'ORDINARY'}]);
                const afterOtherWriter = snapshot();

                expect(afterOtherWriter.log.at(-1).log_id).toBeGreaterThan(before.cursor);
                expect(() => graph.transaction(() => {
                    graph.removeEdge('edge');
                    throw new Error('abort with an unread writer');
                })).toThrow('abort with an unread writer');
                expect(snapshot()).toEqual(afterOtherWriter);
                expect(graph.lastSyncId).toBe(before.cursor);

                graph.transaction(() => graph.removeEdge('edge'));

                expect(graph.edges.getByIndex('source', 'source')).toEqual([]);
                expect(graph.edges.getByIndex('target', 'target')).toEqual([]);
                expect(storage.db.prepare('SELECT COUNT(*) AS count FROM Edges').get().count).toBe(0);
                // Commit stamps its own GraphLog row without max-acking past the unread external writer.
                expect(graph.lastSyncId).toBe(before.cursor);
                graph.syncCache();
                expect(graph.lastSyncId).toBeGreaterThan(before.cursor);
            } finally {
                graph.destroy();
            }
        });
    }

    test('Collection.splice mutate-event removedItems is always object-shaped, regardless of remove-by-key vs remove-by-object input (#11595)', async () => {
        // Direct contract test: the mutate event payload's removedItems must be the locally-built
        // actual-removed-objects array, not the input keys. V-B-A on consumer impact across the
        // five mutate-event listeners in the codebase:
        // 2 require object-shape (Database.onEdgesMutate + onNodesMutate); 3 are payload-neutral
        // or shape-flexible (Collection.Base.onMutate forwards via splice which handles both,
        // Data.Store.onCollectionMutate uses only addedItems, Grid.Container.onColumnsMutate
        // ignores mutation payload). Fix at Collection.Base.splice() is consumer-safe.
        let dbContract       = Neo.create(Database, { id: 'graph-mutate-contract-test' });
        let capturedPayloads = [];

        dbContract.addNode({ id: 'node-a', type: 'TEST' });
        dbContract.nodes.on('mutate', mutation => {
            if (mutation.removedItems?.length > 0) {
                capturedPayloads.push(mutation.removedItems);
            }
        });

        // Path 1: remove by STRING key
        dbContract.nodes.remove('node-a');
        expect(capturedPayloads.length).toBe(1);
        expect(typeof capturedPayloads[0][0]).toBe('object');
        expect(capturedPayloads[0][0].id).toBe('node-a');

        // Path 2: remove by OBJECT
        dbContract.addNode({ id: 'node-b', type: 'TEST' });
        const nodeB = dbContract.nodes.get('node-b');
        dbContract.nodes.remove(nodeB);
        expect(capturedPayloads.length).toBe(2);
        expect(typeof capturedPayloads[1][0]).toBe('object');
        expect(capturedPayloads[1][0].id).toBe('node-b');

        dbContract.destroy();
    });

    test('should enforce Cache Coherence flushing stale footprints dynamically directly mapping SQLite hardware triggers seamlessly', async () => {
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

        let storagePrimary = Neo.create(SQLite, { dbPath });
        await storagePrimary.initAsync();
        await storagePrimary.load();
        let dbPrimary = Neo.create(Database, { id: 'cache-p', storage: storagePrimary });

        dbPrimary.addNode({ id: 'core' });
        dbPrimary.addNode({ id: 'branch' });
        dbPrimary.addEdge({ id: 'route1', source: 'core', target: 'branch', type: 'LINKS' });

        // Spin up second standalone Neo Database instance mimicking another Node.js App Worker process securely!
        let storageSecondary = Neo.create(SQLite, { dbPath });
        await storageSecondary.initAsync();
        let dbSecondary = Neo.create(Database, { id: 'cache-s', storage: storageSecondary });
        await storageSecondary.load();

        // Load Vicinity inside Secondary instance pulling it directly into Memory correctly
        dbSecondary.getAdjacentNodes('core');
        expect(dbSecondary.nodes.getCount()).toBe(2);

        // Emulate Primary Server completely bypassing Secondary Process Memory internally modifying disk bounds directly!
        dbPrimary.removeNode('branch');

        // Automatically hardware Trigger executed locally recording branch deletion on GraphLog internally.
        // If Secondary Process hits an adjacent lookup, it automatically sweeps Garbage Logs!
        dbSecondary.getAdjacentNodes('core');

        // Verify Secondary correctly invalidated Memory autonomously flawlessly natively!
        expect(dbSecondary.nodes.has('branch')).toBe(false);
        expect(dbSecondary.nodes.getCount()).toBe(1);

        // Verify Secondary sees additions by Primary
        dbPrimary.addNode({ id: 'new-branch' });
        // The node insertion will trigger a delta log for 'new-branch', which invalidates 'new-branch'.
        // Let's verify B sees the new node if it tries to load its vicinity.
        dbSecondary.getAdjacentNodes('new-branch');
        expect(dbSecondary.nodes.has('new-branch')).toBe(true);

        dbPrimary.destroy();
        dbSecondary.destroy();
    });

    test('a change to every edge of one node reads that node once, and no older copy of an edge stays in the index', async () => {
        const count   = 200,
              reads   = [],
              storage = Neo.create(SQLite, {dbPath});

        await storage.initAsync();

        const graph = Neo.create(Database, {id: 'hub-reader', storage});

        graph.addNode({id: 'hub'});

        for (let i = 0; i < count; i++) {
            graph.addNode({id: `leaf-${i}`});
            graph.addEdge({id: `edge-${i}`, source: `leaf-${i}`, target: 'hub', type: 'AUTHORED_BY', properties: {weight: 1}})
        }

        const {edges}      = graph,
              {getByIndex} = edges;

        // What a refresh can leave behind: an older object in the index that the map no longer holds
        edges.updateIndexMaps([{id: 'edge-0', source: 'leaf-0', target: 'hub', type: 'AUTHORED_BY'}], null);
        expect(edges.getByIndex('target', 'hub')).toHaveLength(count + 1);

        // Another process ages the graph, as the daily decay does
        const other = new BetterSqlite(dbPath);
        other.exec("UPDATE Edges SET data = json_set(data, '$.properties.weight', 0.98)");
        other.close();

        edges.getByIndex = (property, value) => {
            reads.push(`${property} ${value}`);
            return getByIndex.call(edges, property, value)
        };

        graph.syncCache();
        edges.getByIndex = getByIndex;

        expect(reads.filter(read => read === 'target hub')).toHaveLength(1);
        expect(reads).toHaveLength(count + 1);
        expect(edges.count).toBe(0);
        expect(edges.getByIndex('target', 'hub')).toEqual([]);
        expect(edges.getByIndex('source', 'leaf-0')).toEqual([]);

        graph.getAdjacentNodes('hub');
        expect(edges.getByIndex('target', 'hub')).toHaveLength(count);
        expect(edges.get('edge-0').properties.weight).toBe(0.98);

        graph.destroy()
    });

    test('should replay GraphLog mutations even on fresh boot when lastSyncId is 0 (Bug A)', async () => {
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

        let storageFresh = Neo.create(SQLite, { dbPath });
        await storageFresh.initAsync();
        let dbFresh = Neo.create(Database, { id: 'cache-fresh', storage: storageFresh });
        await storageFresh.load(); // DB empty -> lastSyncId = 0

        expect(dbFresh.lastSyncId).toBe(0);

        let storageOther = Neo.create(SQLite, { dbPath });
        await storageOther.initAsync();
        let dbOther = Neo.create(Database, { id: 'cache-other', storage: storageOther });
        await storageOther.load();

        dbOther.addNode({ id: 'race-node' });

        // With Bug A fix, syncCache() processes the delta and lastSyncId advances
        dbFresh.syncCache();
        expect(dbFresh.lastSyncId).toBeGreaterThan(0);

        dbFresh.destroy();
        dbOther.destroy();
    });

    test('should not mark vicinityLoadedNodes if lazy load returns empty (Bug B)', async () => {
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

        let storage = Neo.create(SQLite, { dbPath });
        await storage.initAsync();
        let db = Neo.create(Database, { id: 'bug-b', storage });
        await storage.load();

        db.getAdjacentNodes('ghost-node');

        // Should NOT be marked loaded since vicinity was empty
        expect(db.vicinityLoadedNodes.has('ghost-node')).toBe(false);

        db.destroy();
    });

    test('should invalidate vicinity of both endpoints when syncCache invalidates edges (#10260)', async () => {
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

        // Setup Primary instance (Agent A)
        let storageA = Neo.create(SQLite, { dbPath });
        await storageA.initAsync();
        let dbA = Neo.create(Database, { id: 'cache-a', storage: storageA });
        await storageA.load();

        // Setup Secondary instance (Agent B)
        let storageB = Neo.create(SQLite, { dbPath });
        await storageB.initAsync();
        let dbB = Neo.create(Database, { id: 'cache-b', storage: storageB });
        await storageB.load();

        // Instance A creates two nodes
        dbA.addNode({ id: 'node-x' });
        dbA.addNode({ id: 'node-y' });

        // Instance B syncs and then accesses both nodes, warming its vicinity cache
        dbB.syncCache();
        dbB.getAdjacentNodes('node-x');
        dbB.getAdjacentNodes('node-y');

        expect(dbB.vicinityLoadedNodes.has('node-x')).toBe(true);
        expect(dbB.vicinityLoadedNodes.has('node-y')).toBe(true);
        expect(dbB.edges.getCount()).toBe(0);

        // Instance A adds a new edge between the nodes
        dbA.addEdge({ id: 'edge-xy', source: 'node-x', target: 'node-y', type: 'LINKS' });

        // Without endpoint invalidation, dbB.syncCache() would remove the edge ID from delta,
        // but it wouldn't clear 'node-x' or 'node-y' from vicinityLoadedNodes.
        dbB.syncCache();

        // With endpoint invalidation, they should no longer be marked as loaded
        expect(dbB.vicinityLoadedNodes.has('node-x')).toBe(false);
        expect(dbB.vicinityLoadedNodes.has('node-y')).toBe(false);

        // A subsequent call to getAdjacentNodes triggers a SQLite fetch and hydrates the new edge
        let adjacentToX = dbB.getAdjacentNodes('node-x');
        expect(adjacentToX.length).toBe(1);
        expect(adjacentToX[0].id).toBe('node-y');
        expect(dbB.edges.getCount()).toBe(1);
        expect(dbB.edges.get('edge-xy')).toBeTruthy();

        dbA.destroy();
        dbB.destroy();
    });

    test('removes uncached nodes and cascaded edges from SQLite inside and outside transactions, and rolls back without stub injection (#517)', async () => {
        const storage = Neo.create(SQLite, {dbPath: ':memory:'});
        await storage.initAsync();
        const graph = Neo.create(Database, {id: 'uncached-remove-test', storage});

        try {
            const nodeRow = id => storage.db.prepare('SELECT id FROM Nodes WHERE id = ?').get(id);
            const edgeRow = id => storage.db.prepare('SELECT id FROM Edges WHERE id = ?').get(id);
            const evict   = id => {
                const prev = graph.autoSave;
                graph.autoSave = false;
                graph.nodes.remove(id);
                graph.autoSave = prev;
            };

            // Seed three nodes with incident edges; evict two from the lazy LRU cache.
            graph.addNode({id: 'keep-anchor', label: 'CONCEPT', properties: {}});
            graph.addNode({id: 'uncached-tx', label: 'CONCEPT', properties: {}});
            graph.addNode({id: 'uncached-direct', label: 'CONCEPT', properties: {}});
            graph.addNode({id: 'cached-tx', label: 'CONCEPT', properties: {}});
            graph.addEdge({id: 'e-tx', source: 'uncached-tx', target: 'keep-anchor', type: 'LINKS'});
            graph.addEdge({id: 'e-direct', source: 'uncached-direct', target: 'keep-anchor', type: 'LINKS'});
            graph.addEdge({id: 'e-cached', source: 'cached-tx', target: 'keep-anchor', type: 'LINKS'});

            evict('uncached-tx');
            evict('uncached-direct');
            expect(graph.nodes.has('uncached-tx')).toBe(false);
            expect(graph.nodes.has('uncached-direct')).toBe(false);

            // 1. Inside transaction: removes both uncached and cached nodes + cascaded edges, returns exact storage count.
            const txStats = graph.transaction(() => {
                graph.removeNode('uncached-tx');
                graph.removeNode('cached-tx');
                graph.removeNode('already-absent');
            });

            expect(nodeRow('uncached-tx')).toBeUndefined();
            expect(edgeRow('e-tx')).toBeUndefined();
            expect(nodeRow('cached-tx')).toBeUndefined();
            expect(edgeRow('e-cached')).toBeUndefined();
            expect(txStats).toEqual({removedNodes: 2});

            // 2. Outside transaction (autoSave): removes uncached node + cascaded edge from SQLite.
            graph.removeNode('uncached-direct');
            expect(nodeRow('uncached-direct')).toBeUndefined();
            expect(edgeRow('e-direct')).toBeUndefined();

            // 3. Rollback of an uncached removeNode inside transaction must NOT inject a stub into graph.nodes
            //    and must leave SQLite untouched.
            graph.addNode({id: 'uncached-rollback', label: 'CONCEPT', properties: {}});
            evict('uncached-rollback');
            expect(() => graph.transaction(() => {
                graph.removeNode('uncached-rollback');
                throw new Error('forced rollback');
            })).toThrow('forced rollback');
            expect(graph.nodes.has('uncached-rollback')).toBe(false);
            expect(nodeRow('uncached-rollback')).toBeDefined();
        } finally {
            graph.destroy();
            storage.destroy();
        }
    });

    test('GraphLog writer_id stamps A / unregistered raw B / C / A cleanly and legacy NULL rows fail closed', async () => {
        const filePath = path.join(tmpDir, `writer-id-aba-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
        const rawSeed  = new BetterSqlite(filePath);
        let storageA, storageC, rawB, dbA, dbC;

        try {
            // Seed a legacy pre-writer_id GraphLog table with one pre-existing row.
            rawSeed.exec(`
                CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
                CREATE TABLE GraphLog (
                    log_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    entity_id TEXT NOT NULL,
                    entity_type TEXT NOT NULL,
                    event_id TEXT,
                    event_payload TEXT
                );
                INSERT INTO GraphLog (entity_id, entity_type) VALUES ('legacy-node', 'nodes');
            `);
            rawSeed.close();

            storageA = Neo.create(SQLite, {dbPath: filePath});
            storageC = Neo.create(SQLite, {dbPath: filePath});
            await storageA.initAsync();
            await storageC.initAsync();
            expect(storageA.writerId).toBeTruthy();
            expect(storageC.writerId).toBeTruthy();
            expect(storageA.writerId).not.toBe(storageC.writerId);

            dbA = Neo.create(Database, {storage: storageA});
            dbC = Neo.create(Database, {storage: storageC});
            expect(typeof dbA.acknowledgeLocalMutations).toBe('undefined');

            // Unregistered raw better-sqlite3 handle must succeed without throwing and stamp NULL.
            rawB = new BetterSqlite(filePath);

            dbA.addNode({id: 'n-a1', label: 'TEST', properties: {}});
            rawB.prepare('INSERT INTO Nodes (id, data) VALUES (?, ?)').run('n-raw', JSON.stringify({id: 'n-raw', label: 'TEST', properties: {}}));
            dbC.addNode({id: 'n-c1', label: 'TEST', properties: {}});
            dbA.addNode({id: 'n-a2', label: 'TEST', properties: {}});

            // Same-connection raw SQL outside withWriterIdentity (e.g. bulk SQL decay/publication) also stamps NULL.
            storageA.db.prepare('UPDATE Nodes SET data = ? WHERE id = ?').run(
                JSON.stringify({id: 'n-a1', label: 'TEST', properties: {rawBypass: true}}),
                'n-a1'
            );

            // A connection whose writerId is cleared to null fails closed by stamping NULL.
            const savedWriterId = storageC.writerId;
            storageC.writerId   = null;
            dbC.addNode({id: 'n-c-null', label: 'TEST', properties: {}});
            storageC.writerId   = savedWriterId;

            const rows = storageA.db.prepare('SELECT entity_id, writer_id FROM GraphLog ORDER BY log_id').all();
            expect(rows).toEqual([
                {entity_id: 'legacy-node', writer_id: null},
                {entity_id: 'n-a1',        writer_id: storageA.writerId},
                {entity_id: 'n-raw',       writer_id: null},
                {entity_id: 'n-c1',        writer_id: storageC.writerId},
                {entity_id: 'n-a2',        writer_id: storageA.writerId},
                {entity_id: 'n-a1',        writer_id: null},
                {entity_id: 'n-c-null',    writer_id: null}
            ]);

            // Unfiltered getDeltaLog sees every row; excludeWriterId skips only matching writer_id invalidations
            // while still advancing lastLogId, preserving paging (hasMore), and never filtering NULL or typed events.
            const typed = storageA.withWriterIdentity(() => storageA.appendGraphLogEvent({
                entityId : 'MESSAGE:ev-1',
                eventId  : 'ev-1',
                eventType: 'task_state_changed',
                payload  : {taskId: 'MESSAGE:ev-1', newState: 'Working'}
            }));
            expect(typed.logId).toBeGreaterThan(0);

            const unfiltered = storageA.getDeltaLog(0);
            expect(unfiltered.invalidNodes).toEqual(expect.arrayContaining(['legacy-node', 'n-a1', 'n-raw', 'n-c1', 'n-a2', 'n-c-null']));
            expect(unfiltered.events).toHaveLength(1);

            const filteredPage1 = storageA.getDeltaLog(0, {excludeWriterId: storageA.writerId, limit: 3});
            expect(filteredPage1.lastLogId).toBe(3);
            expect(filteredPage1.hasMore).toBe(true);
            expect(filteredPage1.invalidNodes).toEqual(['legacy-node', 'n-raw']);

            const filteredRest = storageA.getDeltaLog(filteredPage1.lastLogId, {excludeWriterId: storageA.writerId});
            expect(filteredRest.lastLogId).toBe(typed.logId);
            expect(filteredRest.hasMore).toBe(false);
            // n-a2 (only written by storageA) is excluded; n-a1 re-appears because its raw-SQL update stamped NULL.
            expect(filteredRest.invalidNodes).not.toContain('n-a2');
            expect(filteredRest.invalidNodes).toEqual(expect.arrayContaining(['n-c1', 'n-a1', 'n-c-null']));
            expect(filteredRest.events).toHaveLength(1);

            expect(() => storageA.getDeltaLog(0, {excludeWriterId: ''})).toThrow(/non-empty string/);
            expect(() => storageA.getDeltaLog(0, {excludeWriterId: 42})).toThrow(/non-empty string/);
        } finally {
            if (rawB?.open) rawB.close();
            dbA?.destroy();
            dbC?.destroy();
            storageA?.destroy();
            storageC?.destroy();
            await fs.remove(filePath);
        }
    });

    test('concurrent peer narrow writes on MESSAGE node and DELIVERED_TO edge replay cleanly while self writes keep cache identity', async () => {
        const filePath = path.join(tmpDir, `writer-id-replay-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
        let storageA, storageB, dbA, dbB;

        try {
            storageA = Neo.create(SQLite, {dbPath: filePath});
            storageB = Neo.create(SQLite, {dbPath: filePath});
            await storageA.initAsync();
            await storageB.initAsync();

            dbA = Neo.create(Database, {storage: storageA});
            dbB = Neo.create(Database, {storage: storageB});

            const msgId  = 'MESSAGE:concurrent-carrier',
                  userId = '@peer-recipient',
                  edgeId = 'DELIVERED_TO:concurrent-carrier';

            dbA.transaction(() => {
                dbA.addNode({id: userId, label: 'AgentIdentity', properties: {name: 'recipient'}});
                dbA.addNode({id: msgId, label: 'MESSAGE', properties: {subject: 'carrier', readAt: null, seenAt: null}});
                dbA.addEdge({id: edgeId, source: msgId, target: userId, type: 'DELIVERED_TO', properties: {readAt: null, seenAt: null}});
            });
            dbA.syncCache();
            dbB.syncCache();

            // 1. Self-authored narrow writes with no peer interference preserve exact cached object identity across syncCache().
            const cachedMsgBefore  = dbA.nodes.get(msgId),
                  cachedEdgeBefore = dbA.edges.get(edgeId);

            expect(dbA.withStorageWriter(() => storageA.setRecordProperty('Nodes', msgId, 'readAt', '2026-12-12T10:00:00Z'))).toBe(true);
            cachedMsgBefore.properties.readAt = '2026-12-12T10:00:00Z';

            expect(dbA.withStorageWriter(() => storageA.setRecordProperty('Edges', edgeId, 'readAt', '2026-12-12T10:00:00Z'))).toBe(true);
            cachedEdgeBefore.properties.readAt = '2026-12-12T10:00:00Z';

            dbA.syncCache();
            expect(dbA.nodes.get(msgId)).toBe(cachedMsgBefore);
            expect(dbA.edges.get(edgeId)).toBe(cachedEdgeBefore);
            expect(dbA.lastSyncId).toBe(storageA.getLatestLogId());

            // 2. Interposed peer narrow writes from connection B on BOTH carriers (MESSAGE node + DELIVERED_TO edge)
            //    must NOT be swallowed when connection A performs its own narrow writes before syncCache().
            expect(dbA.withStorageWriter(() => storageA.setRecordProperty('Nodes', msgId, 'archivedAt', '2026-12-12T10:05:00Z'))).toBe(true);
            cachedMsgBefore.properties.archivedAt = '2026-12-12T10:05:00Z';

            expect(dbB.withStorageWriter(() => storageB.setRecordPropertyIfAbsent('Nodes', msgId, 'seenAt', '2026-12-12T10:06:00Z'))).toBe(true);

            expect(dbA.withStorageWriter(() => storageA.setRecordProperty('Edges', edgeId, 'archivedAt', '2026-12-12T10:05:00Z'))).toBe(true);
            cachedEdgeBefore.properties.archivedAt = '2026-12-12T10:05:00Z';

            expect(dbB.withStorageWriter(() => storageB.setRecordPropertyIfAbsent('Edges', edgeId, 'seenAt', '2026-12-12T10:06:00Z'))).toBe(true);

            // Sync + lazy-reload vicinity on connection A: both carriers must invalidate stale RAM and reload merged truth.
            dbA.getAdjacentNodes(msgId, 'outbound');

            const reloadedMsg  = dbA.nodes.get(msgId),
                  reloadedEdge = dbA.edges.get(edgeId);

            expect(reloadedMsg.properties).toMatchObject({
                readAt    : '2026-12-12T10:00:00Z',
                archivedAt: '2026-12-12T10:05:00Z',
                seenAt    : '2026-12-12T10:06:00Z'
            });
            expect(reloadedEdge.properties).toMatchObject({
                readAt    : '2026-12-12T10:00:00Z',
                archivedAt: '2026-12-12T10:05:00Z',
                seenAt    : '2026-12-12T10:06:00Z'
            });
            expect(dbA.lastSyncId).toBe(storageA.getLatestLogId());
        } finally {
            dbA?.destroy();
            dbB?.destroy();
            storageA?.destroy();
            storageB?.destroy();
            await fs.remove(filePath);
        }
    });
});
