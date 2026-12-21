import {setup} from '../../../setup.mjs';

setup({
    neoConfig: {
        allowVdomUpdatesInTests: false,
        unitTestMode           : true,
        useDomApiRenderer      : false
    },
    appConfig: {
        name             : 'SQLitePreCutCompatibilityTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import Database       from 'better-sqlite3';
import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import CoreDatabase          from '../../../../../ai/graph/Database.mjs';
import SQLite                from '../../../../../ai/graph/storage/SQLite.mjs';
import RequestContextService from '../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import {importGraphJsonl}    from '../../../../../ai/services/memory-core/helpers/graphJsonlImport.mjs';

/**
 * @summary Builds a realistic populated pre-cut Memory Core SQLite database containing ordinary
 * graph data (AgentIdentity, ISSUE, MESSAGE, AGENT_MEMORY nodes + edges) alongside leftover
 * pre-cut Class-9 tables, partial indexes, and legacy publication rows.
 * @param {String} dbPath
 * @returns {Promise<void>}
 */
async function seedPreCutDatabase(dbPath) {
    // Initialize the exact production SQLite schema first, then populate ordinary records
    // plus leftover pre-cut Class-9 tables, partial census indexes, and legacy rows.
    const bootstrap = Neo.create(SQLite, {dbPath});
    await bootstrap.ready();
    bootstrap.db.close();
    bootstrap.destroy();

    const db = new Database(dbPath);

    try {
        db.pragma('journal_mode = WAL');
        db.pragma('foreign_keys = ON');

        db.exec(`
            -- Legacy pre-cut Class-9 tables and partial census indexes
            CREATE TABLE IdentityPublicationFence (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                data TEXT NOT NULL
            );
            INSERT INTO IdentityPublicationFence (id, data) VALUES (
                1,
                '{"version":1,"planeId":"legacy-plane","dataRoot":"/legacy/root","state":"clear","cause":null}'
            );

            CREATE TABLE SubjectBinding (
                authProvider TEXT NOT NULL,
                providerBaseUrl TEXT NOT NULL,
                providerUserId TEXT NOT NULL,
                identityId TEXT NOT NULL UNIQUE,
                writer TEXT NOT NULL,
                foundingRevision INTEGER,
                formerBaseUrls TEXT NOT NULL,
                boundAt INTEGER NOT NULL,
                PRIMARY KEY (authProvider, providerBaseUrl, providerUserId)
            );
            INSERT INTO SubjectBinding VALUES (
                'github', 'https://api.github.com', '4242', '@neo-gemini-julia',
                'first-admission', NULL, '[]', 1700000001
            );

            CREATE TABLE SubjectBindingActivation (
                gate TEXT PRIMARY KEY CHECK (gate = 'acting-identity'),
                cutoverRevision TEXT NOT NULL,
                activatedAt INTEGER NOT NULL
            );
            INSERT INTO SubjectBindingActivation VALUES ('acting-identity', 'cutover-legacy', 1700000002);

            CREATE INDEX idx_nodes_publication_census
                ON Nodes(id)
                WHERE id LIKE 'family-publication:%';
            CREATE INDEX idx_edges_publication_census
                ON Edges(id)
                WHERE type LIKE 'IDENTITY_PUBLICATION_%';
        `);

        const insertNode = db.prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, ?, ?)');
        const insertEdge = db.prepare('INSERT INTO Edges (id, user_id, source, target, type, data) VALUES (?, ?, ?, ?, ?, ?)');

        const ordinaryNodes = [
            {id: '@neo-gemini-julia', userId: null, data: {id: '@neo-gemini-julia', label: 'AgentIdentity', properties: {accountType: 'agent', githubLogin: '@neo-gemini-julia'}}},
            {id: '@tobiu', userId: null, data: {id: '@tobiu', label: 'AgentIdentity', properties: {accountType: 'human', githubLogin: '@tobiu'}}},
            {id: 'ISSUE:2423', userId: null, data: {id: 'ISSUE:2423', label: 'ISSUE', properties: {title: 'Pre-cut issue record', state: 'OPEN'}}},
            {id: 'MESSAGE:pre-cut-1', userId: null, data: {id: 'MESSAGE:pre-cut-1', label: 'MESSAGE', properties: {subject: 'Pre-cut message', body: 'Preserved across cut'}}},
            {id: 'MEMORY:pre-cut-1', userId: 'neo-gemini-julia', data: {id: 'MEMORY:pre-cut-1', label: 'AGENT_MEMORY', properties: {sessionId: 'sess-pre-cut', summary: 'Preserved memory'}}}
        ];

        for (const node of ordinaryNodes) {
            insertNode.run(node.id, node.userId, JSON.stringify(node.data));
        }

        // Legacy Class-9 graph nodes & edge that may reside in pre-cut databases
        insertNode.run('family-publication:lineage', null, JSON.stringify({
            id        : 'family-publication:lineage',
            label     : 'IDENTITY_PUBLICATION_LINEAGE',
            properties: {head: 'legacy-head'}
        }));
        insertNode.run('family-publication:op:1', null, JSON.stringify({
            id        : 'family-publication:op:1',
            label     : 'IDENTITY_PUBLICATION_OPERATION',
            properties: {revision: 1}
        }));

        insertEdge.run('edge:authored:1', 'neo-gemini-julia', 'MEMORY:pre-cut-1', '@neo-gemini-julia', 'AUTHORED_BY', JSON.stringify({
            id        : 'edge:authored:1',
            source    : 'MEMORY:pre-cut-1',
            target    : '@neo-gemini-julia',
            type      : 'AUTHORED_BY',
            properties: {weight: 1}
        }));
        insertEdge.run('edge:delivered:1', null, 'MESSAGE:pre-cut-1', '@neo-gemini-julia', 'DELIVERED_TO', JSON.stringify({
            id        : 'edge:delivered:1',
            source    : 'MESSAGE:pre-cut-1',
            target    : '@neo-gemini-julia',
            type      : 'DELIVERED_TO',
            properties: {readAt: '2026-12-20T00:00:00.000Z'}
        }));
        insertEdge.run('edge:mentions:1', null, 'MESSAGE:pre-cut-1', 'ISSUE:2423', 'MENTIONS', JSON.stringify({
            id        : 'edge:mentions:1',
            source    : 'MESSAGE:pre-cut-1',
            target    : 'ISSUE:2423',
            type      : 'MENTIONS',
            properties: {weight: 1}
        }));
        insertEdge.run('edge:pub:1', null, 'family-publication:lineage', 'family-publication:op:1', 'IDENTITY_PUBLICATION_CHAIN', JSON.stringify({
            id        : 'edge:pub:1',
            source    : 'family-publication:lineage',
            target    : 'family-publication:op:1',
            type      : 'IDENTITY_PUBLICATION_CHAIN',
            properties: {weight: 1}
        }));

        db.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
        db.close();
    }
}

test.describe('SQLite pre-cut Memory Core database compatibility (#2423)', () => {
    let tmpDir;

    test.beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-precut-sqlite-compat-'));
    });

    test.afterEach(() => {
        fs.rmSync(tmpDir, {recursive: true, force: true});
    });

    test('opens a copy of a populated pre-cut DB for reads, writes, and JSONL restore without wipe or schema reset', async () => {
        const sourcePath = path.join(tmpDir, 'pre-cut-source.sqlite');
        const copyPath   = path.join(tmpDir, 'pre-cut-copy.sqlite');

        await seedPreCutDatabase(sourcePath);
        fs.copyFileSync(sourcePath, copyPath);

        const storage = Neo.create(SQLite, {dbPath: copyPath, RequestContextService});
        const graph   = Neo.create(CoreDatabase, {storage, autoSave: true});

        try {
            await storage.ready();

            // 1. Opening a pre-cut DB does NOT reset SchemaVersion or wipe existing ordinary records
            const versionRow = storage.db.prepare("SELECT id, version FROM SchemaVersion WHERE id = 'graph'").get();
            expect(versionRow).toEqual({id: 'graph', version: 1});

            await storage.load();

            await RequestContextService.run({userId: 'neo-gemini-julia'}, async () => {
                const vicinity = storage.loadNodeVicinitySync(['@neo-gemini-julia', '@tobiu', 'MESSAGE:pre-cut-1', 'MEMORY:pre-cut-1']);
                const nodeIds  = new Set(vicinity.nodes.map(n => n.id));
                const edgeIds  = new Set(vicinity.edges.map(e => e.id));

                expect(nodeIds.has('@neo-gemini-julia')).toBe(true);
                expect(nodeIds.has('@tobiu')).toBe(true);
                expect(nodeIds.has('ISSUE:2423')).toBe(true);
                expect(nodeIds.has('MESSAGE:pre-cut-1')).toBe(true);
                expect(nodeIds.has('MEMORY:pre-cut-1')).toBe(true);
                expect(edgeIds.has('edge:authored:1')).toBe(true);
                expect(edgeIds.has('edge:delivered:1')).toBe(true);
                expect(edgeIds.has('edge:mentions:1')).toBe(true);

                // 2. Normal reads through CoreDatabase return ordinary nodes and incident edges intact
                const msgAdj = graph.getAdjacentNodes('MESSAGE:pre-cut-1', 'outbound');
                expect(msgAdj.map(n => n.id).sort()).toEqual(['@neo-gemini-julia', 'ISSUE:2423']);
                expect(graph.nodes.get('MEMORY:pre-cut-1') ?? storage.loadNodeSync('MEMORY:pre-cut-1')).toMatchObject({
                    id   : 'MEMORY:pre-cut-1',
                    label: 'AGENT_MEMORY'
                });

                // 3. Normal writes and logical transactions succeed and preserve pre-existing ordinary data
                graph.transaction(() => {
                    graph.addNode({
                        id        : 'MEMORY:post-cut-1',
                        label     : 'AGENT_MEMORY',
                        properties: {sessionId: 'sess-post-cut', summary: 'Written after cut', userId: 'neo-gemini-julia'}
                    });
                    graph.addEdge({
                        id        : 'edge:authored:2',
                        source    : 'MEMORY:post-cut-1',
                        target    : '@neo-gemini-julia',
                        type      : 'AUTHORED_BY',
                        properties: {weight: 1}
                    });
                });

                expect(storage.loadNodeSync('MEMORY:post-cut-1')).toMatchObject({
                    id        : 'MEMORY:post-cut-1',
                    label     : 'AGENT_MEMORY',
                    properties: expect.objectContaining({summary: 'Written after cut'})
                });
                expect(storage.loadNodeSync('MEMORY:pre-cut-1')).toMatchObject({
                    id        : 'MEMORY:pre-cut-1',
                    properties: expect.objectContaining({summary: 'Preserved memory'})
                });

                // 4. JSONL merge restore carrying ordinary records alongside legacy subject-binding lines
                //    imports new ordinary records and preserves pre-existing rows without failing or wiping
                const backupPath = path.join(tmpDir, 'graph-backup-precut.jsonl');
                fs.writeFileSync(backupPath, [
                    JSON.stringify({type: 'node', data: {id: 'ISSUE:2423', label: 'ISSUE', properties: {title: 'Should be skipped by merge'}}}),
                    JSON.stringify({type: 'node', data: {id: 'MEMORY:restored-1', label: 'AGENT_MEMORY', properties: {summary: 'Restored from bundle', userId: 'neo-gemini-julia'}}}),
                    JSON.stringify({type: 'edge', data: {id: 'edge:authored:3', source: 'MEMORY:restored-1', target: '@neo-gemini-julia', type: 'AUTHORED_BY', properties: {weight: 1}}}),
                    JSON.stringify({type: 'subject-binding', data: {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '9999', identityId: '@legacy'}}),
                    JSON.stringify({type: 'subject-binding-activation', data: {cutoverRevision: 'cut-legacy', activatedAt: 10}})
                ].join('\n') + '\n');

                const importResult = await importGraphJsonl({
                    db      : storage.db,
                    filePath: backupPath,
                    mode    : 'merge'
                });

                expect(importResult.counts.nodes).toEqual({inserted: 1, skippedExisting: 1, failed: 0});
                expect(importResult.counts.edges).toEqual({inserted: 1, skippedExisting: 0, failed: 0});
                expect(storage.loadNodeSync('ISSUE:2423').properties.title).toBe('Pre-cut issue record');
                expect(storage.loadNodeSync('MEMORY:pre-cut-1').properties.summary).toBe('Preserved memory');
                expect(storage.loadNodeSync('MEMORY:post-cut-1').properties.summary).toBe('Written after cut');
                expect(storage.loadNodeSync('MEMORY:restored-1').properties.summary).toBe('Restored from bundle');
            });

            // 5. Clearing a copy containing legacy Class-9 rows succeeds without protected-write refusal
            await storage.clear();
            expect(storage.db.prepare('SELECT COUNT(*) AS c FROM Nodes').get().c).toBe(0);
            expect(storage.db.prepare('SELECT COUNT(*) AS c FROM Edges').get().c).toBe(0);
        } finally {
            storage.db?.close();
            graph.destroy();
            storage.destroy();
        }
    });
});
