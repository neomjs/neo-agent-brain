import {setup} from '../../../../setup.mjs';

setup({
    appConfig: {
        name: 'AiCompactGraphLogTest'
    }
});

import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {spawnSync}    from 'node:child_process';
import Database       from 'better-sqlite3';
import fs             from 'fs-extra';
import os             from 'node:os';
import path           from 'path';

import {runGraphLogCompaction} from '../../../../../../ai/scripts/maintenance/compactGraphLog.mjs';

/**
 * @summary Regression guard for the GraphLog tail: the newest rows stay, whoever reads them, and a long deletion
 * leaves the write lock free between its transactions.
 */
test.describe('compactGraphLog', () => {
    let tmpRoot, dbPath, db;

    test.beforeEach(async () => {
        tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'compact-graphlog-'));
        dbPath  = path.join(tmpRoot, 'memory-core-graph.sqlite');
        db      = new Database(dbPath);

        db.exec(`
            CREATE TABLE GraphLog (
                log_id INTEGER PRIMARY KEY AUTOINCREMENT,
                entity_id TEXT NOT NULL,
                entity_type TEXT NOT NULL
            );
            CREATE TABLE Nodes (
                id TEXT PRIMARY KEY,
                data TEXT NOT NULL
            );
        `);

        for (let i = 1; i <= 10; i++) {
            log(`entity-${i}`)
        }
    });

    test.afterEach(async () => {
        db.close();
        await fs.remove(tmpRoot)
    });

    const
        log    = id => db.prepare("INSERT INTO GraphLog(entity_id, entity_type) VALUES (?, 'nodes')").run(id),
        logIds = () => db.prepare('SELECT log_id FROM GraphLog ORDER BY log_id').pluck().all();

    test('keeps the newest rows whatever wake subscriptions are active (#2342)', async () => {
        for (const harnessTarget of ['a2a-webhook', 'mcp-notifications', 'bridge-daemon', 'none']) {
            db.prepare('INSERT INTO Nodes(id, data) VALUES (?, ?)').run(`WAKE_SUB:${harnessTarget}`, JSON.stringify({
                label     : 'WAKE_SUBSCRIPTION',
                properties: {agentIdentity: '@alice', harnessTarget, status: 'active', trigger: 'SENT_TO_ME'}
            }))
        }

        const dryRun = await runGraphLogCompaction({dbPath, keepRows: 3});

        expect(dryRun).toMatchObject({status: 'dry-run', cutoffLogId: 7, eligibleRows: 7, deletedRows: 0});
        expect(logIds()).toHaveLength(10);

        const applied = await runGraphLogCompaction({dbPath, keepRows: 3, apply: true});

        expect(applied).toMatchObject({status: 'applied', cutoffLogId: 7, eligibleRows: 7, deletedRows: 7});
        expect(logIds()).toEqual([8, 9, 10]);

        // The ids go on from 10, so a second run finds nothing older than the tail.
        expect(await runGraphLogCompaction({dbPath, keepRows: 3, apply: true})).toMatchObject({status: 'up-to-date', deletedRows: 0})
    });

    test('leaves a log that is shorter than the tail, or empty, alone', async () => {
        expect(await runGraphLogCompaction({dbPath, keepRows: 10, apply: true})).toMatchObject({status: 'up-to-date', eligibleRows: 0, deletedRows: 0});
        expect(logIds()).toHaveLength(10);

        db.exec('DELETE FROM GraphLog');

        expect(await runGraphLogCompaction({dbPath, keepRows: 10, apply: true})).toMatchObject({status: 'up-to-date', eligibleRows: 0, deletedRows: 0})
    });

    test('another connection writes while a long deletion is running (#2342)', async () => {
        const run = runGraphLogCompaction({dbPath, keepRows: 1, batchRows: 4, apply: true});

        // The first transaction is committed and five older rows are left. A writer that does not wait gets the lock.
        db.pragma('busy_timeout = 0');
        expect(logIds()).toEqual([5, 6, 7, 8, 9, 10]);
        log('peer-write');

        expect(await run).toMatchObject({status: 'applied', deletedRows: 9});
        expect(logIds()).toEqual([10, 11])
    });

    test('the CLI reports a dry run, applies with --json and refuses to keep nothing', () => {
        const run = (...flags) => spawnSync('node', ['ai/scripts/maintenance/compactGraphLog.mjs', '--db', dbPath, ...flags], {
            cwd     : process.cwd(),
            encoding: 'utf8',
            env     : {...process.env, UNIT_TEST_MODE: 'true'}
        });

        expect(run('--keep-rows', '4').stdout).toContain('GraphLog compaction: dry-run');
        expect(logIds()).toHaveLength(10);

        expect(run('--keep-rows', '0', '--apply').status).not.toBe(0);
        expect(logIds()).toHaveLength(10);

        expect(JSON.parse(run('--keep-rows', '4', '--apply', '--json').stdout)).toEqual({
            success: true, status: 'applied', keepRows: 4, cutoffLogId: 6, eligibleRows: 6, deletedRows: 6
        });
        expect(logIds()).toEqual([7, 8, 9, 10])
    });
});
