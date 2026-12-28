import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'PromoteStandaloneWalUnitSpec',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}  from '@playwright/test';
import {spawnSync}     from 'node:child_process';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import {DatabaseSync}  from 'node:sqlite';
import BetterSqlite    from 'better-sqlite3';
import {fileURLToPath} from 'node:url';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';
import {
    DEFAULT_STANDALONE_PLANE_ID,
    parseStandaloneArgs,
    runPromoteCli
}                             from '../../../../../../../ai/mcp/server/memory-core/standalone.mjs';
import {
    appendWalMemory,
    getWalRecordsFileName,
    readPendingWalRecords
}                             from '../../../../../../../ai/services/memory-core/helpers/memoryWalStore.mjs';
import {
    promoteStandaloneWal,
    resolveRosteredPromotionOwner,
    stampPromotedWalRecord
}                                   from '../../../../../../../ai/services/memory-core/helpers/promoteStandaloneWal.mjs';
import {createStandaloneToolService} from '../../../../../../../ai/mcp/server/memory-core/standaloneToolService.mjs';
import {StandaloneSqliteIndex}       from '../../../../../../../ai/services/memory-core/helpers/standaloneSqliteIndex.mjs';
import {drainWalOnce}                from '../../../../../../../ai/daemons/embed/drainCycle.mjs';
import {composeTurnDocumentText}     from '../../../../../../../ai/services/memory-core/helpers/turnDocumentText.mjs';

void Neo;
void core;
void InstanceManager;

const STANDALONE_BIN = fileURLToPath(
    new URL('../../../../../../../ai/mcp/server/memory-core/standalone.mjs', import.meta.url)
);
const REPO_ROOT = path.resolve(path.dirname(STANDALONE_BIN), '../../../..');

/**
 * @summary Creates a disposable temporary directory for isolated WAL and SQLite test fixtures.
 * @param {String} prefix Directory name prefix.
 * @returns {String}
 */
function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * @summary Builds a standalone-shaped WAL turn record matching `standaloneToolService#add_memory`.
 * @param {Object} options
 * @param {String} options.id Memory UUID.
 * @param {Number} options.timestamp Epoch-ms timestamp.
 * @param {String} options.workspace Canonical workspace key.
 * @param {String} [options.sessionId='session-standalone-1'] Session ID.
 * @param {String} [options.agent='codex-cli'] Display agent string.
 * @returns {Object}
 */
function buildStandaloneRecord({
    id,
    timestamp,
    workspace,
    sessionId = 'session-standalone-1',
    agent     = 'codex-cli'
}) {
    const prompt   = `Prompt for ${id}`;
    const thought  = `Decision context for ${id}`;
    const response = `Response for ${id}`;

    return {
        id,
        timestamp,
        workspace,
        workspaceSource: 'git-remote',
        metadata       : {
            prompt,
            response,
            thought,
            sessionId,
            timestamp,
            type           : 'agent-interaction',
            workspace,
            workspaceSource: 'git-remote',
            agent
        },
        document              : composeTurnDocumentText({prompt, thought, response}),
        graphProjectionVersion: 1,
        graphProjection       : {
            requestIdentity : null,
            memoryProperties: {
                sessionId,
                timestamp: new Date(timestamp).toISOString(),
                workspace
            }
        }
    };
}

/**
 * @summary Creates a real `node:sqlite` graph DB matching `ai/graph/storage/SQLite.mjs`'s `Nodes` schema.
 * @param {String} dbPath Target SQLite file path.
 * @param {Array<{id: String, label: String, properties?: Object}>} nodes Seeded graph nodes.
 */
function createCustomGraphDb(dbPath, nodes) {
    const db = new DatabaseSync(dbPath);
    try {
        db.exec(`
            CREATE TABLE Nodes (
                id TEXT PRIMARY KEY,
                user_id TEXT,
                data TEXT NOT NULL
            );
            CREATE INDEX idx_nodes_label ON Nodes(json_extract(data, '$.label'));
        `);

        const insert = db.prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, ?, ?)');
        for (const entry of nodes) {
            const payload = {
                id        : entry.id,
                label     : entry.label,
                properties: entry.properties || {}
            };
            insert.run(entry.id, payload.properties.userId ?? null, JSON.stringify(payload));
        }
    } finally {
        db.close();
    }
}

/**
 * @summary Couples a warm RLS cache facade to real SQLite records and physical transactions.
 * @param {{value: (String|null)}} requester Active requester holder.
 * @returns {Object}
 */
function makeTopologyDb(requester) {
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
            db                   : sqliteDb,
            dbPath               : ':memory:',
            RequestContextService: {getAgentIdentityNodeId: () => requester.value}
        }
    };
}

test.describe('Neo.ai.services.memory-core.helpers.promoteStandaloneWal (#1717)', () => {
    const DAY_UTC = Date.UTC(2026, 10, 15, 12, 0, 0);

    test('AC-1: fails closed on missing --target-graph-db or missing, sentinel, or unrostered --owner before touching targetWalDir', async () => {
        const sandbox      = makeTempDir('mc-promote-ac1-');
        const sourceWalDir = path.join(sandbox, 'source-wal');
        const targetWalDir = path.join(sandbox, 'untouched-target-wal');
        const customDbPath = path.join(sandbox, 'custom-graph.sqlite');

        try {
            await appendWalMemory(
                buildStandaloneRecord({
                    id       : 'mem-ac1-1',
                    timestamp: DAY_UTC,
                    workspace: 'github.com/neomjs/neo-agent-brain'
                }),
                {dir: sourceWalDir, planeId: DEFAULT_STANDALONE_PLANE_ID}
            );

            expect(fs.existsSync(targetWalDir)).toBe(false);

            // Seed a real SQLite graph DB with a custom team seat (plus @system / AGENT:* sentinels).
            createCustomGraphDb(customDbPath, [
                {id: '@system', label: 'System'},
                {id: 'AGENT:*', label: 'BroadcastSentinel'},
                {id: '@custom-team-seat', label: 'AgentIdentity', properties: {displayName: 'Custom Seat'}}
            ]);

            // Missing or blank `--target-graph-db` rejects naming `--target-graph-db` before touching targetWalDir.
            for (const missingGraphDb of [undefined, null, '', '   ']) {
                expect(() => resolveRosteredPromotionOwner({
                    owner        : '@custom-team-seat',
                    targetGraphDb: missingGraphDb
                })).toThrow(/--target-graph-db/);

                await expect(
                    promoteStandaloneWal({
                        sourceWalDir,
                        targetWalDir,
                        owner        : '@custom-team-seat',
                        targetGraphDb: missingGraphDb
                    })
                ).rejects.toThrow(/--target-graph-db/);
                expect(fs.existsSync(targetWalDir)).toBe(false);
            }

            // Invalid, sentinel, or unrostered `--owner` (including `@neo-gemini-julia`, proving `identityRoots.mjs` is never read) rejects before touching targetWalDir.
            for (const invalidOwner of [
                undefined,
                '',
                '   ',
                '@',
                '@system',
                'system',
                'AGENT:*',
                'role:maintainer',
                'human:outsider',
                '@random-outsider',
                '@neo-gemini-julia'
            ]) {
                await expect(
                    promoteStandaloneWal({
                        sourceWalDir,
                        targetWalDir,
                        owner        : invalidOwner,
                        targetGraphDb: customDbPath
                    })
                ).rejects.toThrow(/--owner/);
                expect(fs.existsSync(targetWalDir)).toBe(false);
            }

            await expect(
                promoteStandaloneWal({
                    sourceWalDir,
                    targetWalDir,
                    owner        : '@neo-gemini-julia',
                    targetGraphDb: customDbPath
                })
            ).rejects.toThrow(/not a rostered AgentIdentity in target graph/);
            expect(fs.existsSync(targetWalDir)).toBe(false);

            // Sentinels remain refused even when present in Nodes.
            expect(() => resolveRosteredPromotionOwner({
                owner        : '@system',
                targetGraphDb: customDbPath
            })).toThrow(/invalid or sentinel --owner/);

            // Empty `--user-id`, non-existent `--target-graph-db`, and directory `--target-graph-db` also reject before touching targetWalDir.
            await expect(
                promoteStandaloneWal({
                    sourceWalDir,
                    targetWalDir,
                    owner        : '@custom-team-seat',
                    targetGraphDb: customDbPath,
                    userId       : '   '
                })
            ).rejects.toThrow(/--user-id/);
            expect(fs.existsSync(targetWalDir)).toBe(false);

            await expect(
                promoteStandaloneWal({
                    sourceWalDir,
                    targetWalDir,
                    owner        : '@custom-team-seat',
                    targetGraphDb: path.join(sandbox, 'does-not-exist.sqlite')
                })
            ).rejects.toThrow(/--target-graph-db/);
            expect(fs.existsSync(targetWalDir)).toBe(false);

            await expect(
                promoteStandaloneWal({
                    sourceWalDir,
                    targetWalDir,
                    owner        : '@custom-team-seat',
                    targetGraphDb: sandbox
                })
            ).rejects.toThrow(/--target-graph-db/);
            expect(fs.existsSync(targetWalDir)).toBe(false);

            // Rostered AgentIdentity present in `--target-graph-db` succeeds and normalizes bare handle.
            const customTargetWalDir = path.join(sandbox, 'custom-target-wal');
            const customReceipt      = await promoteStandaloneWal({
                sourceWalDir,
                targetWalDir : customTargetWalDir,
                owner        : 'custom-team-seat',
                targetGraphDb: customDbPath
            });

            expect(customReceipt).toEqual({
                promotedCount        : 1,
                skippedDuplicateCount: 0,
                segmentsTouched      : ['2026-11-15'],
                owner                : '@custom-team-seat',
                userId               : 'custom-team-seat'
            });
        } finally {
            fs.rmSync(sandbox, {recursive: true, force: true});
        }
    });

    test('AC-2: merges same-day UTC segments without clobbering existing plane records, filters --workspace, preserves standalone planeId, writes zero markers, and is idempotent on re-run', async () => {
        const sandbox            = makeTempDir('mc-promote-ac2-');
        const fakeHome           = path.join(sandbox, 'home');
        const defaultWalDir      = path.join(fakeHome, '.neo-ai', 'memory-core', 'wal');
        const targetWalDir       = path.join(sandbox, 'plane-wal');
        const fixtureGraphDbPath = path.join(sandbox, 'plane-graph.sqlite');
        const workspaceRepoDir   = path.join(sandbox, 'checkout-brain');
        fs.mkdirSync(workspaceRepoDir, {recursive: true});

        try {
            createCustomGraphDb(fixtureGraphDbPath, [
                {id: '@neo-gemini-julia', label: 'AgentIdentity'},
                {id: '@neo-opus-grace', label: 'AgentIdentity'}
            ]);

            // Seed standalone WAL in default `<homedir>/.neo-ai/memory-core/wal` across two workspaces.
            await appendWalMemory(
                buildStandaloneRecord({
                    id       : 'mem-brain-1',
                    timestamp: DAY_UTC + 1000,
                    workspace: 'github.com/neomjs/neo-agent-brain',
                    sessionId: 'sess-brain-a'
                }),
                {dir: defaultWalDir, planeId: DEFAULT_STANDALONE_PLANE_ID}
            );
            await appendWalMemory(
                buildStandaloneRecord({
                    id       : 'mem-other-ws',
                    timestamp: DAY_UTC + 2000,
                    workspace: 'github.com/neomjs/neo',
                    sessionId: 'sess-neo-b'
                }),
                {dir: defaultWalDir, planeId: DEFAULT_STANDALONE_PLANE_ID}
            );
            await appendWalMemory(
                buildStandaloneRecord({
                    id       : 'mem-brain-2',
                    timestamp: DAY_UTC + 3000,
                    workspace: 'github.com/neomjs/neo-agent-brain',
                    sessionId: 'sess-brain-a'
                }),
                {dir: defaultWalDir, planeId: DEFAULT_STANDALONE_PLANE_ID}
            );

            // Pre-populate target plane WAL in the SAME `wal-2026-11-15.jsonl` segment.
            await appendWalMemory(
                {
                    id       : 'existing-plane-turn-0',
                    timestamp: DAY_UTC,
                    metadata : {
                        prompt       : 'Existing full-plane memory',
                        thought      : 'Written directly by full Agent OS plane',
                        response     : 'Must stay byte-identical on promotion merge',
                        sessionId    : 'sess-plane-0',
                        timestamp    : DAY_UTC,
                        type         : 'agent-interaction',
                        agentIdentity: '@neo-opus-grace',
                        userId       : 'neo-opus-grace'
                    },
                    document              : 'User Prompt: Existing full-plane memory\nAgent Thought: Written directly by full Agent OS plane\nAgent Response: Must stay byte-identical on promotion merge',
                    graphProjectionVersion: 1,
                    graphProjection       : {
                        requestIdentity : '@neo-opus-grace',
                        memoryProperties: {
                            agentIdentity: '@neo-opus-grace',
                            userId       : 'neo-opus-grace',
                            sessionId    : 'sess-plane-0',
                            timestamp    : new Date(DAY_UTC).toISOString()
                        }
                    }
                },
                {dir: targetWalDir, planeId: 'neo-local-canonical'}
            );

            const targetSegmentPath = path.join(targetWalDir, getWalRecordsFileName('2026-11-15'));
            const originalFirstLine = fs.readFileSync(targetSegmentPath, 'utf8').trimEnd();

            // Promote using default sourceWalDir (`homedir`) and filesystem-path `--workspace` resolved via git remote.
            const firstRun = await promoteStandaloneWal({
                homedir      : fakeHome,
                targetWalDir,
                targetGraphDb: fixtureGraphDbPath,
                owner        : 'neo-gemini-julia',
                workspace    : workspaceRepoDir,
                execGit      : args => args.includes('get-url') ? 'git@github.com:NeoMJS/Neo-Agent-Brain.git' : null
            });

            expect(firstRun).toEqual({
                promotedCount        : 2,
                skippedDuplicateCount: 0,
                segmentsTouched      : ['2026-11-15'],
                owner                : '@neo-gemini-julia',
                userId               : 'neo-gemini-julia',
                workspace            : 'github.com/neomjs/neo-agent-brain'
            });

            // Marker files MUST NOT be created or touched by promotion.
            const targetFiles = fs.readdirSync(targetWalDir);
            expect(targetFiles).toEqual(['wal-2026-11-15.jsonl']);
            expect(targetFiles.some(name => name.endsWith('.embedded.jsonl'))).toBe(false);
            expect(targetFiles.some(name => name.endsWith('.graph.jsonl'))).toBe(false);

            const mergedLines = fs.readFileSync(targetSegmentPath, 'utf8').trimEnd().split('\n');
            expect(mergedLines).toHaveLength(3);
            // Existing plane record preserved byte-for-byte!
            expect(mergedLines[0]).toBe(originalFirstLine);

            const promotedRecords = mergedLines.slice(1).map(line => JSON.parse(line));
            expect(promotedRecords.map(rec => rec.id)).toEqual(['mem-brain-1', 'mem-brain-2']);

            for (const rec of promotedRecords) {
                expect(rec.planeId).toBe(DEFAULT_STANDALONE_PLANE_ID);
                expect(rec.agentIdentity).toBe('@neo-gemini-julia');
                expect(rec.userId).toBe('neo-gemini-julia');
                expect(rec.workspace).toBe('github.com/neomjs/neo-agent-brain');
                expect(rec.metadata.agentIdentity).toBe('@neo-gemini-julia');
                expect(rec.metadata.userId).toBe('neo-gemini-julia');
                expect(rec.metadata.planeId).toBe(DEFAULT_STANDALONE_PLANE_ID);
                expect(rec.metadata.agent).toBe('codex-cli');
                expect(rec.graphProjectionVersion).toBe(1);
                expect(rec.graphProjection).toMatchObject({
                    requestIdentity : '@neo-gemini-julia',
                    memoryProperties: {
                        agentIdentity: '@neo-gemini-julia',
                        userId       : 'neo-gemini-julia',
                        planeId      : DEFAULT_STANDALONE_PLANE_ID,
                        sessionId    : 'sess-brain-a',
                        workspace    : 'github.com/neomjs/neo-agent-brain'
                    }
                });
            }

            const snapshotAfterFirstRun = fs.readFileSync(targetSegmentPath, 'utf8');

            // Re-run with identical inputs: 100% idempotent, 0 writes, 0 touched segments.
            const secondRun = await promoteStandaloneWal({
                homedir      : fakeHome,
                targetWalDir,
                targetGraphDb: fixtureGraphDbPath,
                owner        : '@neo-gemini-julia',
                workspace    : 'github.com/neomjs/neo-agent-brain'
            });

            expect(secondRun).toEqual({
                promotedCount        : 0,
                skippedDuplicateCount: 2,
                segmentsTouched      : [],
                owner                : '@neo-gemini-julia',
                userId               : 'neo-gemini-julia',
                workspace            : 'github.com/neomjs/neo-agent-brain'
            });
            expect(fs.readFileSync(targetSegmentPath, 'utf8')).toBe(snapshotAfterFirstRun);
        } finally {
            fs.rmSync(sandbox, {recursive: true, force: true});
        }
    });

    test('AC-3: runs `neo-memory-core promote` CLI end-to-end and enforces `@me` owner visibility vs cross-tenant RLS isolation on projected AGENT_MEMORY nodes', async () => {
        const GraphService  = (await import('../../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        const MemoryService = (await import('../../../../../../../ai/services/memory-core/MemoryService.mjs')).default;

        const originalDb = GraphService.db;
        const requester  = {value: null};
        const sandbox    = makeTempDir('mc-promote-ac3-');
        let topologyDb;

        try {
            const sourceWalDir    = path.join(sandbox, 'standalone-wal');
            const targetWalDir    = path.join(sandbox, 'plane-wal');
            const badTargetWalDir = path.join(sandbox, 'bad-plane-wal');
            const cliGraphDbPath  = path.join(sandbox, 'cli-plane-graph.sqlite');
            const promotedId      = 'mem-cli-promoted-1717';

            createCustomGraphDb(cliGraphDbPath, [
                {id: '@neo-gemini-julia', label: 'AgentIdentity'},
                {id: '@neo-opus-ada', label: 'AgentIdentity'}
            ]);

            // Verify CLI argument parser supports both `--flag value` and `--flag=value` forms for promote.
            expect(parseStandaloneArgs([
                'promote',
                '--target-wal-dir=/tmp/target',
                '--source-wal-dir', '/tmp/source',
                '--owner=neo-gemini-julia',
                '--target-graph-db', '/tmp/graph.sqlite',
                '--user-id=neo-gemini-julia',
                '--workspace=github.com/neomjs/neo-agent-brain'
            ])).toMatchObject({
                mode         : 'promote',
                targetWalDir : '/tmp/target',
                sourceWalDir : '/tmp/source',
                owner        : 'neo-gemini-julia',
                targetGraphDb: '/tmp/graph.sqlite',
                userId       : 'neo-gemini-julia',
                workspace    : 'github.com/neomjs/neo-agent-brain'
            });

            // Verify `neo-memory-core promote --help` exits 0 and documents required promote flags.
            const helpRun = spawnSync(process.execPath, [STANDALONE_BIN, 'promote', '--help'], {
                cwd     : REPO_ROOT,
                encoding: 'utf8'
            });
            expect(helpRun.status).toBe(0);
            expect(helpRun.stdout).toContain('neo-memory-core promote --target-wal-dir <dir> --target-graph-db <path> --owner <agentIdentity> [options]');
            expect(helpRun.stdout).toContain('--target-graph-db <path>');
            expect(helpRun.stdout).toContain('(required)');

            await appendWalMemory(
                buildStandaloneRecord({
                    id       : promotedId,
                    timestamp: DAY_UTC + 5000,
                    workspace: 'github.com/neomjs/neo-agent-brain',
                    sessionId: 'sess-cli-promote'
                }),
                {dir: sourceWalDir, planeId: DEFAULT_STANDALONE_PLANE_ID}
            );

            // Missing `--target-graph-db` via CLI exits 1 naming `--target-graph-db` and writes nothing to `badTargetWalDir`.
            const missingGraphCli = spawnSync(
                process.execPath,
                [
                    STANDALONE_BIN,
                    'promote',
                    '--source-wal-dir', sourceWalDir,
                    '--target-wal-dir', badTargetWalDir,
                    '--owner', 'neo-gemini-julia'
                ],
                {cwd: REPO_ROOT, encoding: 'utf8'}
            );
            expect(missingGraphCli.status).toBe(1);
            expect(missingGraphCli.stderr).toContain('--target-graph-db');
            expect(fs.existsSync(badTargetWalDir)).toBe(false);

            // Unrostered `--owner` via CLI exits 1 naming `not a rostered AgentIdentity` and writes nothing to `badTargetWalDir`.
            const rejectedCli = spawnSync(
                process.execPath,
                [
                    STANDALONE_BIN,
                    'promote',
                    '--source-wal-dir', sourceWalDir,
                    '--target-wal-dir', badTargetWalDir,
                    '--target-graph-db', cliGraphDbPath,
                    '--owner', '@unrostered-outsider'
                ],
                {cwd: REPO_ROOT, encoding: 'utf8'}
            );
            expect(rejectedCli.status).toBe(1);
            expect(rejectedCli.stderr).toContain('not a rostered AgentIdentity');
            expect(fs.existsSync(badTargetWalDir)).toBe(false);

            // Rostered `--owner` with `--target-graph-db` via CLI exits 0 and emits JSON receipt on stdout.
            const okCli = spawnSync(
                process.execPath,
                [
                    STANDALONE_BIN,
                    'promote',
                    '--source-wal-dir', sourceWalDir,
                    '--target-wal-dir', targetWalDir,
                    '--target-graph-db', cliGraphDbPath,
                    '--owner', 'neo-gemini-julia'
                ],
                {cwd: REPO_ROOT, encoding: 'utf8'}
            );
            expect(okCli.status).toBe(0);
            const cliReceipt = JSON.parse(okCli.stdout.trim());
            expect(cliReceipt).toEqual({
                promotedCount        : 1,
                skippedDuplicateCount: 0,
                segmentsTouched      : ['2026-11-15'],
                owner                : '@neo-gemini-julia',
                userId               : 'neo-gemini-julia'
            });

            // Also verify in-process `runPromoteCli` idempotent re-run emits JSON receipt cleanly.
            let capturedStdout = '';
            await runPromoteCli(
                parseStandaloneArgs([
                    'promote',
                    `--source-wal-dir=${sourceWalDir}`,
                    `--target-wal-dir=${targetWalDir}`,
                    `--target-graph-db=${cliGraphDbPath}`,
                    '--owner=@neo-gemini-julia'
                ]),
                {stdout: {write: chunk => { capturedStdout += chunk; }}}
            );
            expect(JSON.parse(capturedStdout.trim())).toMatchObject({
                promotedCount        : 0,
                skippedDuplicateCount: 1,
                segmentsTouched      : []
            });

            // Prior to graph projection marker append, both graph and embed pending WAL readers surface the promoted record!
            const graphPendingBefore = await readPendingWalRecords({dir: targetWalDir, markerType: 'graph'});
            const embedPendingBefore = await readPendingWalRecords({dir: targetWalDir, markerType: 'embed'});
            expect(graphPendingBefore).toHaveLength(1);
            expect(embedPendingBefore).toHaveLength(1);

            const promotedRecord = graphPendingBefore[0];
            expect(promotedRecord.id).toBe(promotedId);
            expect(promotedRecord.planeId).toBe(DEFAULT_STANDALONE_PLANE_ID);
            expect(promotedRecord.graphProjectionVersion).toBe(1);

            // Project through the real WAL helpers with the fixture's synchronized SQLite and cache.
            GraphService.db = topologyDb = makeTopologyDb(requester);
            GraphService.upsertGlobalNode({id: 'frontier', type: 'SYSTEM_ANCHOR', name: 'Frontier'});
            GraphService.upsertGlobalNode({id: '@neo-gemini-julia', type: 'AgentIdentity', name: 'Julia'});
            GraphService.upsertGlobalNode({id: '@neo-opus-ada', type: 'AgentIdentity', name: 'Ada'});

            const projectionOpts = MemoryService.constructor.prototype._graphProjectionOptionsFromWalRecord.call(
                MemoryService,
                promotedRecord
            );
            await MemoryService._projectMemoryToGraph({
                ...projectionOpts,
                walDir: targetWalDir
            });

            // Graph marker is now written; embed marker remains untouched awaiting embed drain.
            expect(await readPendingWalRecords({dir: targetWalDir, markerType: 'graph'})).toEqual([]);
            expect((await readPendingWalRecords({dir: targetWalDir, markerType: 'embed'})).map(r => r.id)).toEqual([promotedId]);

            // 1. `@me` owner (`@neo-gemini-julia`) sees the projected AGENT_MEMORY node, its properties, and its AUTHORED_BY edge!
            requester.value = '@neo-gemini-julia';

            const ownerNode = GraphService.getNode({id: promotedId});
            expect(ownerNode).not.toBeNull();
            expect(ownerNode.id).toBe(promotedId);
            expect(ownerNode.type).toBe('AGENT_MEMORY');

            const ownerRecord = GraphService.getNodeRecord({id: promotedId});
            expect(ownerRecord).not.toBeNull();
            expect(ownerRecord.properties).toMatchObject({
                agentIdentity: '@neo-gemini-julia',
                userId       : 'neo-gemini-julia',
                planeId      : DEFAULT_STANDALONE_PLANE_ID,
                sessionId    : 'sess-cli-promote',
                workspace    : 'github.com/neomjs/neo-agent-brain'
            });

            const outboundNeighbors = GraphService.getNeighbors({id: promotedId, direction: 'outbound'}).neighbors;
            expect(outboundNeighbors.some(n => n.id === '@neo-gemini-julia' && n.relationship === 'AUTHORED_BY')).toBe(true);

            // 2. Second rostered identity (`@neo-opus-ada`) is denied by `GraphService#isRlsVisible`!
            requester.value = '@neo-opus-ada';
            expect(GraphService.getNode({id: promotedId})).toBeNull();
            expect(GraphService.getNodeRecord({id: promotedId})).toBeNull();

            // 3. Unauthenticated null requester is also denied!
            requester.value = null;
            expect(GraphService.getNode({id: promotedId})).toBeNull();
            expect(GraphService.getNodeRecord({id: promotedId})).toBeNull();
        } finally {
            GraphService.db = originalDb;
            topologyDb?.close();
            requester.value = null;
            fs.rmSync(sandbox, {recursive: true, force: true});
        }
    });

    test('preserves structured facets and client harness provenance across full write -> restart -> promote -> replay -> query while separating unverified client agent from roster-validated owner', async () => {
        const GraphService          = (await import('../../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        const MemoryService         = (await import('../../../../../../../ai/services/memory-core/MemoryService.mjs')).default;
        const StorageRouter         = (await import('../../../../../../../ai/services/memory-core/managers/StorageRouter.mjs')).default;
        const RequestContextService = (await import('../../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs')).default;

        /**
         * @summary Evaluates Chroma scalar equality and logical `$and`/`$or`/`$in`/`$ne` `where` filters against row metadata.
         * @param {Object} metadata Stored Chroma metadata row.
         * @param {Object|null|undefined} where Chroma `where` filter clause.
         * @returns {Boolean}
         */
        const matchesChromaWhere = (metadata, where) => {
            if (!where) return true;
            if (Array.isArray(where.$and)) return where.$and.every(clause => matchesChromaWhere(metadata, clause));
            if (Array.isArray(where.$or))  return where.$or.some(clause => matchesChromaWhere(metadata, clause));

            return Object.entries(where).every(([key, expected]) => {
                const actual = metadata?.[key];
                if (expected && typeof expected === 'object' && Array.isArray(expected.$in)) {
                    return expected.$in.includes(actual);
                }
                if (expected && typeof expected === 'object' && '$ne' in expected) {
                    return actual !== undefined && actual !== expected.$ne;
                }
                return actual === expected;
            });
        };

        /**
         * @summary Strict Chroma-compatible in-memory collection rejecting non-scalar metadata values on `add`.
         * @returns {{rows: Map, embed: Function, add: Function, get: Function, query: Function, delete: Function}}
         */
        const createStrictScalarChromaCollection = () => {
            const rows = new Map();

            return {
                rows,
                async embed(texts) {
                    return texts.map(() => [0.25, 0.5, 0.75, 1.0]);
                },
                async add({ids, embeddings, metadatas, documents}) {
                    ids.forEach((id, index) => {
                        const metadata = metadatas[index] || {};
                        for (const [key, value] of Object.entries(metadata)) {
                            const valueType = typeof value;
                            if (value === null || (valueType !== 'string' && valueType !== 'number' && valueType !== 'boolean')) {
                                throw new Error(`Chroma metadata rejects non-scalar value for "${key}": ${JSON.stringify(value)}`);
                            }
                        }
                        rows.set(id, {
                            id,
                            embedding: embeddings[index],
                            metadata : {...metadata},
                            document : documents ? documents[index] : null
                        });
                    });
                },
                async get({ids, where} = {}) {
                    const selected = ids
                        ? ids.map(id => rows.get(id)).filter(Boolean)
                        : [...rows.values()].filter(row => matchesChromaWhere(row.metadata, where));

                    return {
                        ids       : selected.map(row => row.id),
                        embeddings: selected.map(row => row.embedding),
                        metadatas : selected.map(row => row.metadata),
                        documents : selected.map(row => row.document)
                    };
                },
                async query({nResults = 10, where} = {}) {
                    const matched = [...rows.values()]
                        .filter(row => matchesChromaWhere(row.metadata, where))
                        .slice(0, nResults);

                    return {
                        ids      : [matched.map(row => row.id)],
                        distances: [matched.map((_, idx) => Number((0.05 * (idx + 1)).toFixed(4)))],
                        metadatas: [matched.map(row => row.metadata)]
                    };
                },
                async delete({ids = []} = {}) {
                    ids.forEach(id => rows.delete(id));
                }
            };
        };

        const originalDb                  = GraphService.db;
        const originalGetMemoryCollection = StorageRouter.getMemoryCollection;
        const requester                   = {value: null};
        const sandbox                     = makeTempDir('mc-promote-facets-chain-');
        let   topologyDb;
        let   firstIndex;
        let   restartedIndex;
        let   toolService;

        try {
            const standaloneDataRoot = path.join(sandbox, 'standalone-data');
            const standaloneWalDir   = path.join(standaloneDataRoot, 'wal');
            const standaloneDbPath   = path.join(standaloneDataRoot, 'memory.sqlite');
            const planeWalDir        = path.join(sandbox, 'plane-wal');
            const graphDbPath        = path.join(sandbox, 'plane-graph.sqlite');
            const workspaceKey       = 'github.com/neomjs/neo-agent-brain';
            const sharedSessionId    = 'session-alpha-1';

            createCustomGraphDb(graphDbPath, [
                {id: '@neo-gemini-julia', label: 'AgentIdentity'},
                {id: '@neo-opus-ada',     label: 'AgentIdentity'}
            ]);

            // 1. Standalone write via real `createStandaloneToolService` + `StandaloneSqliteIndex`.
            let activeClientInfo = {name: 'codex-mcp-client', version: '1.0.0'};

            firstIndex = new StandaloneSqliteIndex({indexPath: standaloneDbPath, walDir: standaloneWalDir});

            toolService = createStandaloneToolService({
                getConfig       : () => ({
                    plane    : {id: DEFAULT_STANDALONE_PLANE_ID},
                    memoryWal: {dirProd: standaloneWalDir}
                }),
                getSqliteIndex  : () => firstIndex,
                getWorkspaceInfo: () => ({workspace: workspaceKey, workspaceSource: 'git-remote'}),
                runHealthcheck  : () => ({status: 'healthy'}),
                getClientInfo   : () => activeClientInfo
            });

            const turn1 = await toolService.callTool('add_memory', {
                sessionId      : sharedSessionId,
                prompt         : 'Preserve structured facets across standalone promotion',
                decisionContext: 'Serialize standalone array facets into Chroma-safe scalar fields during promotion',
                response       : 'Promoted records carry decisionsJson and hasDecisions flags',
                decisions      : ['Keep standalone WAL append-only', 'Convert array facets to scalar metadata on promote'],
                failures       : ['Chroma rejected raw array metadata'],
                artifacts      : ['ai/services/memory-core/helpers/promoteStandaloneWal.mjs']
            });

            // Switch MCP client handshake to claude-code and pass a spoofed rostered handle as unverified client `agent`.
            activeClientInfo = {name: 'claude-code', version: '2.0.0'};

            const turn2 = await toolService.callTool('add_memory', {
                sessionId      : sharedSessionId,
                agent          : '@neo-opus-ada',
                prompt         : 'Attempt to supply another maintainer handle as unverified standalone agent',
                decisionContext: 'Promotion must keep unverified client agent separate from roster-validated owner',
                response       : 'Client agent stays intact without overwriting canonicalOwner',
                decisions      : ['Keep client agent separate from roster-validated agentIdentity']
            });

            // Append a legacy standalone WAL entry lacking facets and harness fields.
            const legacyId = 'mem-legacy-no-facets';
            await appendWalMemory(
                buildStandaloneRecord({
                    id       : legacyId,
                    timestamp: Date.now() + 1000,
                    workspace: workspaceKey,
                    sessionId: sharedSessionId,
                    agent    : 'legacy-cli'
                }),
                {dir: standaloneWalDir, planeId: DEFAULT_STANDALONE_PLANE_ID}
            );

            toolService.destroy();
            toolService = null;
            firstIndex.close();
            firstIndex = null;

            // 2. Cold restart: drop SQLite index and rebuild from standalone WAL alone.
            fs.rmSync(standaloneDbPath, {force: true});
            restartedIndex = new StandaloneSqliteIndex({indexPath: standaloneDbPath, walDir: standaloneWalDir});

            const restartedFaceted = restartedIndex.queryRawMemories({
                query    : 'promotion',
                workspace: workspaceKey,
                facets   : ['decisions']
            });
            expect(restartedFaceted.results.map(r => r.id).sort()).toEqual([turn1.id, turn2.id].sort());

            const restartedSession = restartedIndex.getSessionMemories({
                sessionId: sharedSessionId,
                workspace: workspaceKey
            });
            expect(restartedSession.memories).toHaveLength(3);
            expect(restartedSession.memories.find(m => m.id === turn1.id)).toMatchObject({
                agent    : 'codex',
                decisions: ['Keep standalone WAL append-only', 'Convert array facets to scalar metadata on promote'],
                failures : ['Chroma rejected raw array metadata'],
                artifacts: ['ai/services/memory-core/helpers/promoteStandaloneWal.mjs']
            });

            restartedIndex.close();
            restartedIndex = null;

            // 3. Promote into target plane WAL as rostered `@neo-gemini-julia` and verify idempotency.
            const promoteFirst = await promoteStandaloneWal({
                sourceWalDir : standaloneWalDir,
                targetWalDir : planeWalDir,
                targetGraphDb: graphDbPath,
                owner        : '@neo-gemini-julia',
                workspace    : workspaceKey
            });
            expect(promoteFirst).toMatchObject({
                promotedCount        : 3,
                skippedDuplicateCount: 0,
                owner                : '@neo-gemini-julia',
                userId               : 'neo-gemini-julia',
                workspace            : workspaceKey
            });

            const promoteRepeat = await promoteStandaloneWal({
                sourceWalDir : standaloneWalDir,
                targetWalDir : planeWalDir,
                targetGraphDb: graphDbPath,
                owner        : '@neo-gemini-julia',
                workspace    : workspaceKey
            });
            expect(promoteRepeat).toMatchObject({
                promotedCount        : 0,
                skippedDuplicateCount: 3,
                segmentsTouched      : []
            });

            const pendingPromoted = await readPendingWalRecords({dir: planeWalDir, markerType: 'embed'});
            expect(pendingPromoted).toHaveLength(3);

            // Every promoted WAL metadata value must be a Chroma-safe scalar (no raw arrays).
            for (const rec of pendingPromoted) {
                for (const value of Object.values(rec.metadata)) {
                    expect(['string', 'number', 'boolean']).toContain(typeof value);
                }
                expect('decisions' in rec.metadata).toBe(false);
                expect('failures' in rec.metadata).toBe(false);
                expect('artifacts' in rec.metadata).toBe(false);
            }

            const promotedLegacy = pendingPromoted.find(r => r.id === legacyId);
            expect('decisionsJson' in promotedLegacy.metadata).toBe(false);
            expect('hasDecisions' in promotedLegacy.metadata).toBe(false);
            expect('harness' in promotedLegacy.metadata).toBe(false);
            expect(promotedLegacy.metadata.agent).toBe('legacy-cli');
            expect(promotedLegacy.metadata.agentIdentity).toBe('@neo-gemini-julia');

            // 4. Plane WAL replay: embed drain into strict scalar Chroma collection + graph projection.
            const strictCollection = createStrictScalarChromaCollection();
            StorageRouter.getMemoryCollection = async () => strictCollection;

            const drainSummary = await drainWalOnce({
                dir              : planeWalDir,
                collection       : strictCollection,
                shouldPrune      : false,
                batchSize        : 10,
                maxRetries       : 1,
                backoffBaseMs    : 1,
                expectedDimension: 4
            });
            expect(drainSummary).toMatchObject({pending: 3, embedded: 3, failed: 0});
            expect(strictCollection.rows.size).toBe(3);

            GraphService.db = topologyDb = makeTopologyDb(requester);
            GraphService.upsertGlobalNode({id: 'frontier', type: 'SYSTEM_ANCHOR', name: 'Frontier'});
            GraphService.upsertGlobalNode({id: '@neo-gemini-julia', type: 'AgentIdentity', name: 'Julia'});
            GraphService.upsertGlobalNode({id: '@neo-opus-ada',     type: 'AgentIdentity', name: 'Ada'});

            for (const rec of pendingPromoted) {
                const projectionOpts = MemoryService.constructor.prototype._graphProjectionOptionsFromWalRecord.call(
                    MemoryService,
                    rec
                );
                await MemoryService._projectMemoryToGraph({...projectionOpts, walDir: planeWalDir});
            }

            // Graph node for turn2 proves client `agent: '@neo-opus-ada'` never usurped roster-validated `AUTHORED_BY` / `agentIdentity`.
            requester.value = '@neo-gemini-julia';
            const turn2GraphRecord = GraphService.getNodeRecord({id: turn2.id});
            expect(turn2GraphRecord.properties).toMatchObject({
                agentIdentity: '@neo-gemini-julia',
                userId       : 'neo-gemini-julia',
                agent        : '@neo-opus-ada',
                harness      : 'claude-code'
            });
            const turn2Edges = GraphService.getNeighbors({id: turn2.id, direction: 'outbound'}).neighbors;
            expect(turn2Edges.some(n => n.id === '@neo-gemini-julia' && n.relationship === 'AUTHORED_BY')).toBe(true);
            expect(turn2Edges.some(n => n.id === '@neo-opus-ada' && n.relationship === 'AUTHORED_BY')).toBe(false);

            // 5. Plane queries: `query_raw_memories` (full + summary + facet filter + author filter) and `listMemories`.
            await RequestContextService.run({agentIdentity: '@neo-gemini-julia', userId: 'neo-gemini-julia'}, async () => {
                const fullDecisions = await MemoryService.queryMemories({
                    query   : 'promotion',
                    nResults: 10,
                    facets  : ['decisions'],
                    detail  : 'full'
                });
                expect(fullDecisions.count).toBe(2);
                expect(fullDecisions.results.map(r => r.id).sort()).toEqual([turn1.id, turn2.id].sort());

                const fullTurn1 = fullDecisions.results.find(r => r.id === turn1.id);
                expect(fullTurn1).toMatchObject({
                    agentIdentity: '@neo-gemini-julia',
                    agent        : 'codex',
                    harness      : 'codex',
                    decisions    : ['Keep standalone WAL append-only', 'Convert array facets to scalar metadata on promote'],
                    failures     : ['Chroma rejected raw array metadata'],
                    artifacts    : ['ai/services/memory-core/helpers/promoteStandaloneWal.mjs']
                });

                const fullTurn2 = fullDecisions.results.find(r => r.id === turn2.id);
                expect(fullTurn2).toMatchObject({
                    agentIdentity: '@neo-gemini-julia',
                    agent        : '@neo-opus-ada',
                    harness      : 'claude-code',
                    decisions    : ['Keep client agent separate from roster-validated agentIdentity'],
                    failures     : [],
                    artifacts    : []
                });

                const summaryFailures = await MemoryService.queryMemories({
                    query   : 'promotion',
                    nResults: 10,
                    facets  : ['failures'],
                    detail  : 'summary'
                });
                expect(summaryFailures.count).toBe(1);
                expect(summaryFailures.results[0]).toMatchObject({
                    id           : turn1.id,
                    agentIdentity: '@neo-gemini-julia',
                    agent        : 'codex',
                    harness      : 'codex',
                    decisions    : ['Keep standalone WAL append-only', 'Convert array facets to scalar metadata on promote'],
                    failures     : ['Chroma rejected raw array metadata'],
                    artifacts    : ['ai/services/memory-core/helpers/promoteStandaloneWal.mjs']
                });

                // Querying by the spoofed client `agent` handle returns zero hits because `agentIdentity` stays roster-validated.
                const spoofedAuthorQuery = await MemoryService.queryMemories({
                    query        : 'promotion',
                    nResults     : 10,
                    agentIdentity: '@neo-opus-ada',
                    memorySharing: 'team'
                });
                expect(spoofedAuthorQuery.count).toBe(0);

                const listed = await MemoryService.listMemories({sessionId: sharedSessionId, limit: 10});
                expect(listed.count).toBe(3);
                expect(listed.memories.find(m => m.id === turn1.id)).toMatchObject({
                    agent    : 'codex',
                    harness  : 'codex',
                    decisions: ['Keep standalone WAL append-only', 'Convert array facets to scalar metadata on promote'],
                    failures : ['Chroma rejected raw array metadata'],
                    artifacts: ['ai/services/memory-core/helpers/promoteStandaloneWal.mjs']
                });
                expect(listed.memories.find(m => m.id === turn2.id)).toMatchObject({
                    agent    : '@neo-opus-ada',
                    harness  : 'claude-code',
                    decisions: ['Keep client agent separate from roster-validated agentIdentity']
                });
                const listedLegacy = listed.memories.find(m => m.id === legacyId);
                expect(listedLegacy).toMatchObject({
                    agent    : 'legacy-cli',
                    decisions: [],
                    failures : [],
                    artifacts: []
                });
                expect('harness' in listedLegacy).toBe(false);
            });
        } finally {
            toolService?.destroy();
            firstIndex?.close();
            restartedIndex?.close();
            StorageRouter.getMemoryCollection = originalGetMemoryCollection;
            GraphService.db                   = originalDb;
            topologyDb?.close();
            requester.value                   = null;
            fs.rmSync(sandbox, {recursive: true, force: true});
        }
    });

    test('stampPromotedWalRecord overwrites spoofed identity fields while preserving client provenance and workspace-scoped shared sessionIds', async () => {
        const spoofedRecord = {
            ...buildStandaloneRecord({
                id       : 'mem-spoof-check',
                timestamp: DAY_UTC + 100,
                workspace: 'github.com/neomjs/neo-agent-brain',
                sessionId: 'session-alpha-1',
                agent    : '@neo-opus-ada'
            }),
            agentIdentity: '@neo-opus-ada',
            userId       : 'neo-opus-ada',
            metadata     : {
                ...buildStandaloneRecord({
                    id       : 'mem-spoof-check',
                    timestamp: DAY_UTC + 100,
                    workspace: 'github.com/neomjs/neo-agent-brain',
                    sessionId: 'session-alpha-1',
                    agent    : '@neo-opus-ada'
                }).metadata,
                harness      : 'antigravity',
                agentIdentity: '@neo-opus-ada',
                userId       : 'neo-opus-ada',
                decisions    : ['Ship clean boundary'],
                failures     : [],
                artifacts    : ['ai/services/memory-core/helpers/promoteStandaloneWal.mjs']
            },
            graphProjection: {
                requestIdentity : '@neo-opus-ada',
                memoryProperties: {
                    sessionId    : 'session-alpha-1',
                    timestamp    : new Date(DAY_UTC + 100).toISOString(),
                    workspace    : 'github.com/neomjs/neo-agent-brain',
                    agentIdentity: '@neo-opus-ada',
                    userId       : 'neo-opus-ada'
                }
            }
        };

        const stamped = stampPromotedWalRecord(spoofedRecord, {
            canonicalOwner: '@neo-gemini-julia',
            resolvedUserId: 'neo-gemini-julia',
            segmentKey    : '2026-11-15'
        });

        expect(stamped.agentIdentity).toBe('@neo-gemini-julia');
        expect(stamped.userId).toBe('neo-gemini-julia');
        expect(stamped.metadata.agentIdentity).toBe('@neo-gemini-julia');
        expect(stamped.metadata.userId).toBe('neo-gemini-julia');
        expect(stamped.metadata.agent).toBe('@neo-opus-ada');
        expect(stamped.metadata.harness).toBe('antigravity');
        expect(stamped.metadata.decisionsJson).toBe(JSON.stringify(['Ship clean boundary']));
        expect(stamped.metadata.hasDecisions).toBe(true);
        expect(stamped.metadata.artifactsJson).toBe(JSON.stringify(['ai/services/memory-core/helpers/promoteStandaloneWal.mjs']));
        expect(stamped.metadata.hasArtifacts).toBe(true);
        expect('failuresJson' in stamped.metadata).toBe(false);
        expect('hasFailures' in stamped.metadata).toBe(false);
        expect('decisions' in stamped.metadata).toBe(false);
        expect(stamped.graphProjection.requestIdentity).toBe('@neo-gemini-julia');
        expect(stamped.graphProjection.memoryProperties).toMatchObject({
            agentIdentity: '@neo-gemini-julia',
            userId       : 'neo-gemini-julia',
            agent        : '@neo-opus-ada',
            harness      : 'antigravity'
        });

        // Workspace-scoped promotion when two projects reuse the same non-UUID and UUID session IDs.
        const sandbox       = makeTempDir('mc-promote-shared-sid-');
        const sourceWalDir  = path.join(sandbox, 'source-wal');
        const targetWalDir  = path.join(sandbox, 'target-wal');
        const graphDbPath   = path.join(sandbox, 'graph.sqlite');
        const uuidSessionId = '11111111-2222-4333-8444-555555555555';

        try {
            createCustomGraphDb(graphDbPath, [{id: '@neo-gemini-julia', label: 'AgentIdentity'}]);

            for (const sessionId of ['session-alpha-1', uuidSessionId]) {
                await appendWalMemory({
                    ...buildStandaloneRecord({id: `${sessionId}-a1`, timestamp: DAY_UTC + 1000, workspace: 'github.com/neomjs/project-a', sessionId, agent: 'codex'}),
                    metadata: {
                        ...buildStandaloneRecord({id: `${sessionId}-a1`, timestamp: DAY_UTC + 1000, workspace: 'github.com/neomjs/project-a', sessionId, agent: 'codex'}).metadata,
                        harness  : 'codex',
                        decisions: ['A1 decision']
                    }
                }, {dir: sourceWalDir, planeId: DEFAULT_STANDALONE_PLANE_ID});

                await appendWalMemory(
                    buildStandaloneRecord({id: `${sessionId}-b1`, timestamp: DAY_UTC + 2000, workspace: 'github.com/neomjs/project-b', sessionId, agent: 'claude-code'}),
                    {dir: sourceWalDir, planeId: DEFAULT_STANDALONE_PLANE_ID}
                );

                await appendWalMemory({
                    ...buildStandaloneRecord({id: `${sessionId}-a2`, timestamp: DAY_UTC + 3000, workspace: 'github.com/neomjs/project-a', sessionId, agent: 'codex'}),
                    metadata: {
                        ...buildStandaloneRecord({id: `${sessionId}-a2`, timestamp: DAY_UTC + 3000, workspace: 'github.com/neomjs/project-a', sessionId, agent: 'codex'}).metadata,
                        harness  : 'codex',
                        artifacts: ['src/a2.mjs']
                    }
                }, {dir: sourceWalDir, planeId: DEFAULT_STANDALONE_PLANE_ID});
            }

            const firstPromote = await promoteStandaloneWal({
                sourceWalDir,
                targetWalDir,
                targetGraphDb: graphDbPath,
                owner        : '@neo-gemini-julia',
                workspace    : 'github.com/neomjs/project-a'
            });
            expect(firstPromote).toMatchObject({promotedCount: 4, skippedDuplicateCount: 0, workspace: 'github.com/neomjs/project-a'});

            const promotedA = await readPendingWalRecords({dir: targetWalDir, markerType: 'embed'});
            expect(promotedA.map(r => r.id)).toEqual([
                'session-alpha-1-a1',
                'session-alpha-1-a2',
                `${uuidSessionId}-a1`,
                `${uuidSessionId}-a2`
            ]);
            expect(promotedA.every(r => r.workspace === 'github.com/neomjs/project-a')).toBe(true);
            expect(promotedA.every(r => r.metadata.workspace === 'github.com/neomjs/project-a')).toBe(true);
            expect(promotedA.every(r => r.metadata.harness === 'codex')).toBe(true);

            const retryPromote = await promoteStandaloneWal({
                sourceWalDir,
                targetWalDir,
                targetGraphDb: graphDbPath,
                owner        : '@neo-gemini-julia',
                workspace    : 'github.com/neomjs/project-a'
            });
            expect(retryPromote).toMatchObject({promotedCount: 0, skippedDuplicateCount: 4, segmentsTouched: []});
        } finally {
            fs.rmSync(sandbox, {recursive: true, force: true});
        }
    });
});
