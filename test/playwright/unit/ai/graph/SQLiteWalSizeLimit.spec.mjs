import {setup} from '../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'AiSQLiteWalSizeLimitTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                                            from '@playwright/test';
import Neo                                                       from 'neo.mjs/src/Neo.mjs';
import * as core                                                 from 'neo.mjs/src/core/_export.mjs';
import SQLite, {GRAPH_INDEXES, isCompositeMessageSentAtIndexSql} from '../../../../../ai/graph/storage/SQLite.mjs';
import {ensureIndexes}                                           from '../../../../../ai/graph/storage/ensureIndexes.mjs';
import BetterSqlite                                              from 'better-sqlite3';
import fs                                                        from 'fs-extra';
import os                                                        from 'node:os';
import path                                                      from 'path';

const WAL_LIMIT = 64 * 1024 * 1024;

/**
 * SQLite reuses a WAL file after a checkpoint instead of shrinking it, so without `journal_size_limit`
 * one burst leaves the file at its high-water size for good. The plane's graph WAL stood at 9.7 GB
 * around 3.3 MB of live frames.
 */
test.describe('Neo.ai.graph.storage.SQLite — WAL size limit', () => {
    const tmpDir = os.tmpdir(),
          dbPath = path.join(tmpDir, `graph-wal-limit-test-${process.pid}.sqlite`),
          remove = () => ['', '-wal', '-shm'].forEach(suffix => fs.rmSync(dbPath + suffix, {force: true}));

    let storage;

    test.beforeEach(async () => {
        await fs.ensureDir(tmpDir);
        remove();
        storage = Neo.create(SQLite, {dbPath});
        await storage.initAsync();
    });

    test.afterEach(() => {
        storage?.db?.close();
        storage?.destroy?.();
        storage = null;
        remove();
    });

    test('every graph connection limits the WAL to 64 MiB', () => {
        expect(storage.db.pragma('journal_size_limit', {simple: true})).toBe(WAL_LIMIT);
    });

    test('a checkpoint that resets the WAL truncates the file to the limit', () => {
        // A second connection holds a read snapshot, so the writes below grow the WAL past the limit
        // instead of letting the automatic checkpoint recycle it.
        const reader = new BetterSqlite(dbPath);

        reader.exec('BEGIN');
        reader.prepare('SELECT count(*) FROM Nodes').get();

        storage.db.exec('CREATE TABLE WalProbe (v BLOB)');

        const insert = storage.db.prepare('INSERT INTO WalProbe (v) VALUES (?)'),
              blob   = Buffer.alloc(64 * 1024),
              write  = storage.db.transaction(count => {for (let i = 0; i < count; i++) insert.run(blob)});

        for (let batch = 0; batch < 30; batch++) write(40);

        expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(WAL_LIMIT);

        reader.exec('COMMIT');
        reader.close();
        storage.db.pragma('wal_checkpoint(PASSIVE)');
        insert.run(Buffer.alloc(16)); // the first write after a complete checkpoint resets the log

        expect(fs.statSync(`${dbPath}-wal`).size).toBeLessThanOrEqual(WAL_LIMIT);
    });
});

test.describe('Neo.ai.graph.storage.SQLite — expression indexes and schema migration', () => {
    const tmpDir = os.tmpdir(),
          dbPath = path.join(tmpDir, `graph-index-migration-test-${process.pid}.sqlite`),
          remove = () => ['', '-wal', '-shm'].forEach(suffix => fs.rmSync(dbPath + suffix, {force: true}));

    let storage;

    test.beforeEach(async () => {
        await fs.ensureDir(tmpDir);
        remove();
    });

    test.afterEach(() => {
        storage?.db?.close();
        storage?.destroy?.();
        storage = null;
        remove();
    });

    test('migrates legacy single-column idx_nodes_message_sent_at and creates idx_nodes_session_user_id idempotently', async () => {
        const seedDb = new BetterSqlite(dbPath);

        seedDb.exec(`
            CREATE TABLE Nodes (
                id TEXT PRIMARY KEY,
                user_id TEXT DEFAULT NULL,
                data TEXT NOT NULL
            );
            CREATE INDEX idx_nodes_message_sent_at
                ON Nodes(json_extract(data, '$.properties.sentAt')) WHERE id LIKE 'MESSAGE:%';
        `);
        seedDb.prepare('INSERT INTO Nodes (id, data) VALUES (?, ?)').run(
            'MESSAGE:legacy',
            JSON.stringify({id: 'MESSAGE:legacy', label: 'MESSAGE', properties: {sentAt: '2026-11-11T00:00:00.000Z'}})
        );
        seedDb.close();

        storage = Neo.create(SQLite, {dbPath});
        await storage.initAsync();

        const readIndexEntry = name => storage.db.prepare(`
            SELECT sql, rootpage FROM sqlite_master
            WHERE type = 'index' AND name = ?
        `).get(name);

        const migratedMessageIndex = readIndexEntry('idx_nodes_message_sent_at'),
              sessionUserIndex     = readIndexEntry('idx_nodes_session_user_id');

        expect(isCompositeMessageSentAtIndexSql(migratedMessageIndex?.sql)).toBe(true);
        expect(isCompositeMessageSentAtIndexSql("CREATE INDEX idx_nodes_message_sent_at ON Nodes(json_extract(data, '$.properties.sentAt')) WHERE id LIKE 'MESSAGE:%'")).toBe(false);
        expect(migratedMessageIndex.sql).toContain("json_extract(data, '$.properties.sentAt') DESC, id DESC");
        expect(migratedMessageIndex.sql).toContain("WHERE id LIKE 'MESSAGE:%'");
        expect(sessionUserIndex.sql).toContain("COALESCE(json_extract(data, '$.properties.userId'), '')");
        expect(sessionUserIndex.sql).toContain("WHERE json_extract(data, '$.label') = 'SESSION'");

        storage.initSchema();
        expect(readIndexEntry('idx_nodes_message_sent_at')).toEqual(migratedMessageIndex);
        expect(readIndexEntry('idx_nodes_session_user_id')).toEqual(sessionUserIndex);
    });

    test('rebuilds an older idx_edges_source, so one exact edge is found without walking its target (#2355)', async () => {
        const seedDb = new BetterSqlite(dbPath);

        seedDb.exec(`
            CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
            CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT NOT NULL, target TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
            CREATE INDEX idx_edges_source ON Edges(source);
            CREATE INDEX idx_edges_target ON Edges(target);
        `);
        seedDb.close();

        storage = Neo.create(SQLite, {dbPath});
        await storage.initAsync();

        const readIndex     = name => storage.db.prepare(`SELECT sql, rootpage FROM sqlite_master WHERE type = 'index' AND name = ?`).get(name),
              plan          = (sql, ...args) => storage.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail).join(' | '),
              rebuilt       = readIndex('idx_edges_source'),
              rebuiltTarget = readIndex('idx_edges_target'),
              presence      = readIndex('idx_nodes_turn_presence_expiry');

        expect(rebuilt.sql).toBe('CREATE INDEX idx_edges_source ON Edges(source, type, target)');
        expect(rebuiltTarget.sql).toBe('CREATE INDEX idx_edges_target ON Edges(target, type, source)');
        expect(plan('SELECT count(*) AS count FROM Edges WHERE source = ? AND type = ?', 'a', 'b'))
            .toBe('SEARCH Edges USING COVERING INDEX idx_edges_source (source=? AND type=?)');
        expect(plan('SELECT count(*) AS count FROM Edges WHERE target = ? AND type = ?', 'a', 'b'))
            .toBe('SEARCH Edges USING COVERING INDEX idx_edges_target (target=? AND type=?)');
        expect(plan('SELECT count(*) AS count FROM Edges WHERE source = ? AND target = ? AND type = ?', 'a', 'b', 'c'))
            .toMatch(/^SEARCH Edges USING COVERING INDEX idx_edges_(?:source \(source=\? AND type=\? AND target=\?\)|target \(target=\? AND type=\? AND source=\?\))$/);

        storage.initSchema();
        expect(readIndex('idx_edges_source'), 'an up-to-date index is left alone').toEqual(rebuilt);
        expect(readIndex('idx_edges_target'), 'an up-to-date target index is left alone').toEqual(rebuiltTarget);
        expect(readIndex('idx_nodes_turn_presence_expiry')).toEqual(presence)
    });

    test('creates 3-column idx_edges_target on fresh in-memory SQLite and upgrades legacy 1-column idx_edges_target idempotently', async () => {
        const expectedTargetSql = 'CREATE INDEX idx_edges_target ON Edges(target, type, source)';

        // 1. Fresh in-memory SQLite creation builds the 3-column covering target index and stays idempotent.
        const freshStorage = Neo.create(SQLite, {dbPath: ':memory:'});

        try {
            await freshStorage.ready();

            const readFreshIndex = () => freshStorage.db.prepare(
                "SELECT sql, rootpage FROM sqlite_master WHERE type = 'index' AND name = 'idx_edges_target'"
            ).get();

            const created = readFreshIndex();

            expect(created?.sql).toBe(expectedTargetSql);
            expect(
                freshStorage.db.prepare('EXPLAIN QUERY PLAN SELECT source FROM Edges WHERE target = ? AND type = ?')
                    .all('node-a', 'SENT_BY')
                    .map(row => row.detail)
                    .join(' | ')
            ).toBe('SEARCH Edges USING COVERING INDEX idx_edges_target (target=? AND type=?)');

            expect(ensureIndexes(freshStorage.db, GRAPH_INDEXES)).toEqual({rebuilt: []});
            freshStorage.initSchema();
            expect(readFreshIndex()).toEqual(created);
        } finally {
            freshStorage.db?.close();
            freshStorage.destroy?.()
        }

        // 2. Direct in-memory legacy 1-column index upgrades once via ensureIndexes and rebuilds nothing on re-run.
        const legacyMemoryDb = new BetterSqlite(':memory:');

        try {
            legacyMemoryDb.exec(`
                CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
                CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT NOT NULL, target TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
                CREATE INDEX idx_edges_target ON Edges(target);
            `);

            const firstPass = ensureIndexes(legacyMemoryDb, GRAPH_INDEXES);

            expect(firstPass.rebuilt).toContain('idx_edges_target');

            const upgraded = legacyMemoryDb.prepare(
                "SELECT sql, rootpage FROM sqlite_master WHERE type = 'index' AND name = 'idx_edges_target'"
            ).get();

            expect(upgraded?.sql).toBe(expectedTargetSql);
            expect(ensureIndexes(legacyMemoryDb, GRAPH_INDEXES)).toEqual({rebuilt: []});
            expect(legacyMemoryDb.prepare(
                "SELECT sql, rootpage FROM sqlite_master WHERE type = 'index' AND name = 'idx_edges_target'"
            ).get()).toEqual(upgraded);
        } finally {
            legacyMemoryDb.close()
        }

        // 3. Full SQLite.initSchema() upgrades an existing legacy 1-column idx_edges_target cleanly once.
        const legacyStorage = Neo.create(SQLite, {dbPath: ':memory:'});

        try {
            await legacyStorage.ready();
            legacyStorage.db.exec('DROP INDEX idx_edges_target; CREATE INDEX idx_edges_target ON Edges(target);');
            expect(legacyStorage.db.prepare(
                "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_edges_target'"
            ).get()?.sql).toBe('CREATE INDEX idx_edges_target ON Edges(target)');

            legacyStorage.initSchema();

            const afterFirstInit = legacyStorage.db.prepare(
                "SELECT sql, rootpage FROM sqlite_master WHERE type = 'index' AND name = 'idx_edges_target'"
            ).get();

            expect(afterFirstInit?.sql).toBe(expectedTargetSql);

            legacyStorage.initSchema();
            expect(legacyStorage.db.prepare(
                "SELECT sql, rootpage FROM sqlite_master WHERE type = 'index' AND name = 'idx_edges_target'"
            ).get()).toEqual(afterFirstInit);
        } finally {
            legacyStorage.db?.close();
            legacyStorage.destroy?.()
        }
    });

    test('tolerates concurrent two-opener migration and missing-index drop races without throwing', async () => {
        const seedDb = new BetterSqlite(dbPath);

        seedDb.exec(`
            CREATE TABLE Nodes (
                id TEXT PRIMARY KEY,
                user_id TEXT DEFAULT NULL,
                data TEXT NOT NULL
            );
            CREATE INDEX idx_nodes_message_sent_at
                ON Nodes(json_extract(data, '$.properties.sentAt')) WHERE id LIKE 'MESSAGE:%';
        `);
        seedDb.close();

        const openerB = Neo.create(SQLite, {dbPath});

        try {
            storage = Neo.create(SQLite, {dbPath});
            await Promise.all([storage.initAsync(), openerB.initAsync()]);

            const entryA = storage.db.prepare("SELECT sql, rootpage FROM sqlite_master WHERE type = 'index' AND name = 'idx_nodes_message_sent_at'").get(),
                  entryB = openerB.db.prepare("SELECT sql, rootpage FROM sqlite_master WHERE type = 'index' AND name = 'idx_nodes_message_sent_at'").get();

            expect(isCompositeMessageSentAtIndexSql(entryA?.sql)).toBe(true);
            expect(entryB).toEqual(entryA);

            // Simulate a stale sqlite_master observation where another opener dropped the legacy index right before DROP runs.
            storage.db.exec('DROP INDEX idx_nodes_message_sent_at');
            const realPrepare          = openerB.db.prepare.bind(openerB.db);
            let   simulatedStaleLookup = false;

            openerB.db.prepare = sql => {
                if (!simulatedStaleLookup && sql.includes('FROM sqlite_master') && sql.includes('type = \'index\'')) {
                    simulatedStaleLookup = true;
                    return {
                        get: () => ({
                            sql: "CREATE INDEX idx_nodes_message_sent_at ON Nodes(json_extract(data, '$.properties.sentAt')) WHERE id LIKE 'MESSAGE:%'"
                        })
                    }
                }

                return realPrepare(sql)
            };

            try {
                expect(() => openerB.initSchema()).not.toThrow();
            } finally {
                openerB.db.prepare = realPrepare
            }

            expect(simulatedStaleLookup).toBe(true);
            const rebuilt = openerB.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_nodes_message_sent_at'").get();
            expect(isCompositeMessageSentAtIndexSql(rebuilt?.sql)).toBe(true);
        } finally {
            openerB.db?.close();
            openerB.destroy?.()
        }
    });
});
