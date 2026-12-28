import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'MemoryFacetsUnitTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                from '@playwright/test';
import fs                            from 'node:fs';
import os                            from 'node:os';
import path                          from 'node:path';
import {DatabaseSync}                from 'node:sqlite';
import {fileURLToPath}               from 'node:url';
import Neo                           from 'neo.mjs/src/Neo.mjs';
import * as core                     from 'neo.mjs/src/core/_export.mjs';
import InstanceManager               from 'neo.mjs/src/manager/Instance.mjs';
import ToolService                   from '../../../../../../../ai/mcp/ToolService.mjs';
import {createStandaloneConfig}      from '../../../../../../../ai/mcp/server/memory-core/standaloneConfigBase.mjs';
import {standalonePlacement}         from '../../../../../../../ai/mcp/server/memory-core/standalone.mjs';
import {createStandaloneToolService} from '../../../../../../../ai/mcp/server/memory-core/standaloneToolService.mjs';
import StandaloneSqliteIndex         from '../../../../../../../ai/services/memory-core/helpers/standaloneSqliteIndex.mjs';
import {
    MAX_FACET_ITEMS,
    buildChromaFacetMetadata,
    buildFacetChromaWhere,
    extractMemoryFacets,
    migrateSqliteFacetSchema,
    normalizeFacetFilter
}                                    from '../../../../../../../ai/services/memory-core/helpers/memoryFacets.mjs';
import {appendWalMemory}             from '../../../../../../../ai/services/memory-core/helpers/memoryWalStore.mjs';
import {buildMemoryResolveCandidate} from '../../../../../../../ai/services/memory-core/conceptWalkMemoryGate.mjs';
import MemoryService                 from '../../../../../../../ai/services/memory-core/MemoryService.mjs';
import StorageRouter                 from '../../../../../../../ai/services/memory-core/managers/StorageRouter.mjs';
import aiConfig                      from '../../../../../../../ai/mcp/server/memory-core/config.template.mjs';
import {readPendingWalRecords}       from '../../../../../../../ai/services/memory-core/helpers/memoryWalStore.mjs';

void core;
void InstanceManager;

const __filename   = fileURLToPath(import.meta.url);
const __dirname    = path.dirname(__filename);
const REPO_ROOT    = path.resolve(__dirname, '../../../../../../..');
const OPENAPI_PATH = path.join(REPO_ROOT, 'ai/mcp/server/memory-core/openapi.yaml');

/**
 * @summary Creates an isolated temporary directory cleaned up by each test.
 * @param {String} prefix Directory prefix.
 * @returns {String}
 */
function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test.describe('Memory Core Structured Facets (#2837)', () => {
    test('AC-1 & AC-3: OpenAPI keeps one shared add_memory write schema and declares facets on both plane and standalone query_raw_memories validators, listings, and handbooks', async () => {
        const captured = {add: [], query: []};
        const planeTs  = Neo.create(ToolService, {
            compactToolDescriptions     : true,
            compactToolSchemas          : true,
            openApiFilePath             : OPENAPI_PATH,
            toolListDescriptionMaxLength: 120,
            serviceMapping              : {
                add_memory           : async args => { captured.add.push(args); return {ok: true}; },
                query_raw_memories   : async args => { captured.query.push(args); return {ok: true}; },
                get_mcp_tool_handbook: toolId => planeTs.getToolHandbook(toolId)
            }
        });

        try {
            planeTs.initializeToolMapping();

            // Single shared write schema: standalone keeps add_memory: {} without a duplicate inputSchema override.
            expect(planeTs.getProjectionInputZodSchema('add_memory', {mode: 'standalone'})).toBeNull();
            expect(planeTs.getProjectionInputZodSchema('query_raw_memories', {mode: 'standalone'})).not.toBeNull();

            // Shared add_memory parser preserves decisions/failures/artifacts and strips undeclared control keys.
            await planeTs.callTool('add_memory', {
                prompt           : 'Check shared add_memory parser.',
                decisionContext  : 'Verify facet arrays survive Zod validation.',
                response         : 'Preserved.',
                decisions        : ['Keep single AddMemoryRequest'],
                failures         : ['Duplicate standalone write override drifts'],
                artifacts        : ['ai/mcp/server/memory-core/openapi.yaml'],
                undeclaredControl: 'strip-me'
            });

            expect(captured.add).toHaveLength(1);
            expect(captured.add[0]).toMatchObject({
                decisions: ['Keep single AddMemoryRequest'],
                failures : ['Duplicate standalone write override drifts'],
                artifacts: ['ai/mcp/server/memory-core/openapi.yaml']
            });
            expect('undeclaredControl' in captured.add[0]).toBe(false);

            // Both plane and standalone query_raw_memories validators parse [], ['decisions'], and ['failures','artifacts'] identically.
            const facetCases = [undefined, [], ['decisions'], ['failures', 'artifacts']];

            for (const mode of [null, {mode: 'standalone'}]) {
                captured.query.length = 0;

                for (const facets of facetCases) {
                    const args = {
                        query            : 'shared term',
                        ...(facets !== undefined ? {facets} : {}),
                        undeclaredControl: 'strip-me'
                    };
                    await planeTs.callTool('query_raw_memories', args, mode ? {toolProjection: mode} : {});
                }

                expect(captured.query).toHaveLength(4);
                expect(captured.query[0].facets).toBeUndefined();
                expect(captured.query[1].facets).toEqual([]);
                expect(captured.query[2].facets).toEqual(['decisions']);
                expect(captured.query[3].facets).toEqual(['failures', 'artifacts']);
                expect(captured.query.every(entry => !('undeclaredControl' in entry))).toBe(true);

                // Reject invalid facet names on both validators.
                await expect(
                    planeTs.callTool('query_raw_memories', {query: 'shared term', facets: ['unknown-facet']}, mode ? {toolProjection: mode} : {})
                ).rejects.toThrow();
            }

            // Tool listings and handbooks expose the new fields on both surfaces.
            for (const projection of [undefined, {mode: 'standalone'}]) {
                const listed    = planeTs.listTools(projection ? {toolProjection: projection} : {}).tools;
                const addTool   = listed.find(item => item.name === 'add_memory');
                const queryTool = listed.find(item => item.name === 'query_raw_memories');

                expect(addTool.inputSchema.properties.decisions.type).toBe('array');
                expect(addTool.inputSchema.properties.failures.type).toBe('array');
                expect(addTool.inputSchema.properties.artifacts.type).toBe('array');
                expect(queryTool.inputSchema.properties.facets.type).toBe('array');
                expect(queryTool.inputSchema.properties.facets.items.enum).toEqual(['decisions', 'failures', 'artifacts']);
            }

            const planeHandbook = planeTs.getToolHandbook('query_raw_memories');
            expect(planeHandbook.inputSchema.properties.facets.items.enum).toEqual(['decisions', 'failures', 'artifacts']);
            expect(planeHandbook.inputSchema.properties.facets.description).toContain('OR union');
        } finally {
            planeTs.destroy();
        }
    });

    test('AC-1, AC-2 & AC-3: standalone SQLite/WAL persists facets, enforces strict hard-inclusion filtering over higher-ranked non-matching turns, indexes facet terms in FTS5, and survives reopen and WAL rebuild', async () => {
        const dataRoot = makeTempDir('mc-facets-standalone-');
        const cfg      = createStandaloneConfig({
            envOverrides: standalonePlacement({dataRoot, workspace: 'org/facets-app'})
        });
        let sqliteIndex = new StandaloneSqliteIndex({
            indexPath: cfg.standaloneIndexPath,
            walDir   : cfg.memoryWal.dirProd
        });
        let facade = createStandaloneToolService({
            getConfig       : () => cfg,
            getSqliteIndex  : () => sqliteIndex,
            getWorkspaceInfo: () => ({workspace: 'org/facets-app', workspaceSource: 'explicit-slug'}),
            runHealthcheck  : async () => ({status: 'healthy'})
        });

        try {
            // Standalone handbook exposes facets on query_raw_memories.
            const standaloneHandbook = await facade.callTool('get_mcp_tool_handbook', {toolId: 'query_raw_memories'});
            expect(standaloneHandbook.inputSchema.properties.facets.items.enum).toEqual(['decisions', 'failures', 'artifacts']);

            // Plain non-faceted turn repeats 'zephyr' 5x so it strictly outranks every faceted turn under BM25!
            const plainWrite = await facade.callTool('add_memory', {
                prompt         : 'zephyr zephyr zephyr zephyr zephyr high score plain turn without facets.',
                decisionContext: 'zephyr baseline turn with omitted facet arrays for backward compatibility.',
                response       : 'zephyr plain response recorded without decisions, failures, or artifacts.',
                sessionId      : 'session-facets-1'
            });

            const decisionWrite = await facade.callTool('add_memory', {
                prompt         : 'zephyr architecture choice.',
                decisionContext: 'Recorded structured decision.',
                response       : 'Done.',
                sessionId      : 'session-facets-1',
                decisions      : ['  adopt-quarantine-free-sqlite-fts5  ', '', 'adopt-quarantine-free-sqlite-fts5']
            });

            const failureWrite = await facade.callTool('add_memory', {
                prompt         : 'zephyr regression diagnosis.',
                decisionContext: 'Recorded observed failure.',
                response       : 'Done.',
                sessionId      : 'session-facets-1',
                failures       : ['chroma-non-scalar-metadata-rejection']
            });

            const artifactWrite = await facade.callTool('add_memory', {
                prompt         : 'zephyr artifact publication.',
                decisionContext: 'Recorded artifact reference.',
                response       : 'Done.',
                sessionId      : 'session-facets-1',
                artifacts      : ['ai/services/memory-core/helpers/memoryFacets.mjs']
            });

            const assertRecallParity = async activeFacade => {
                // Omitted facets and empty facets: [] behave identically and rank plain turn first.
                const unfiltered = await activeFacade.callTool('query_raw_memories', {
                    query   : 'zephyr',
                    nResults: 10,
                    detail  : 'full'
                });
                const emptyFilter = await activeFacade.callTool('query_raw_memories', {
                    query   : 'zephyr',
                    nResults: 10,
                    detail  : 'full',
                    facets  : []
                });

                expect(unfiltered.results.map(r => r.id)).toEqual(emptyFilter.results.map(r => r.id));
                expect(unfiltered.count).toBe(4);
                expect(unfiltered.results[0].id).toBe(plainWrite.id);
                expect(unfiltered.results[0].decisions).toEqual([]);
                expect(unfiltered.results[0].failures).toEqual([]);
                expect(unfiltered.results[0].artifacts).toEqual([]);

                // Hard-inclusion single facet strictly excludes higher-ranked plain turn in BOTH full and summary modes.
                for (const detail of ['full', 'summary']) {
                    const decisionsOnly = await activeFacade.callTool('query_raw_memories', {
                        query   : 'zephyr',
                        nResults: 1,
                        detail,
                        facets  : ['decisions']
                    });
                    expect(decisionsOnly.results.map(r => r.id)).toEqual([decisionWrite.id]);
                    expect(decisionsOnly.results[0].decisions).toEqual(['adopt-quarantine-free-sqlite-fts5']);
                    expect(decisionsOnly.results[0].failures).toEqual([]);
                    expect(decisionsOnly.results[0].artifacts).toEqual([]);
                }

                // Multi-facet OR union returns only turns matching failures OR artifacts (never plain or decision-only).
                const unionHits = await activeFacade.callTool('query_raw_memories', {
                    query   : 'zephyr',
                    nResults: 10,
                    detail  : 'full',
                    facets  : ['failures', 'artifacts']
                });
                expect(new Set(unionHits.results.map(r => r.id))).toEqual(new Set([failureWrite.id, artifactWrite.id]));
                const unionById = new Map(unionHits.results.map(r => [r.id, r]));
                expect(unionById.get(failureWrite.id)?.failures).toEqual(['chroma-non-scalar-metadata-rejection']);
                expect(unionById.get(artifactWrite.id)?.artifacts).toEqual(['ai/services/memory-core/helpers/memoryFacets.mjs']);

                // Searching for a facet-only token absent from prompt/thought/response succeeds via FTS5 facets_text.
                const facetTermHit = await activeFacade.callTool('query_raw_memories', {
                    query   : 'chroma-non-scalar-metadata-rejection',
                    nResults: 5,
                    detail  : 'full'
                });
                expect(facetTermHit.results.map(r => r.id)).toEqual([failureWrite.id]);

                // Session and recent-turn readbacks carry persisted facet arrays.
                const sessionRead = await activeFacade.callTool('get_session_memories', {
                    sessionId: 'session-facets-1'
                });
                const sessionById = new Map(sessionRead.memories.map(m => [m.id, m]));
                expect(sessionById.get(decisionWrite.id)?.decisions).toEqual(['adopt-quarantine-free-sqlite-fts5']);
                expect(sessionById.get(plainWrite.id)?.decisions).toEqual([]);

                const recentFull = await activeFacade.callTool('query_recent_turns', {
                    limit : 10,
                    detail: 'full'
                });
                const recentById = new Map(recentFull.turns.map(t => [t.id, t]));
                expect(recentById.get(artifactWrite.id)?.artifacts).toEqual(['ai/services/memory-core/helpers/memoryFacets.mjs']);
            };

            // 1. Live write recall parity
            await assertRecallParity(facade);

            // 2. Reopen existing index.sqlite
            facade.destroy();
            sqliteIndex.close();
            sqliteIndex = new StandaloneSqliteIndex({
                indexPath: cfg.standaloneIndexPath,
                walDir   : cfg.memoryWal.dirProd
            });
            facade = createStandaloneToolService({
                getConfig       : () => cfg,
                getSqliteIndex  : () => sqliteIndex,
                getWorkspaceInfo: () => ({workspace: 'org/facets-app', workspaceSource: 'explicit-slug'}),
                runHealthcheck  : async () => ({status: 'healthy'})
            });
            await assertRecallParity(facade);

            // 3. Delete index.sqlite (+ -wal/-shm) and rebuild losslessly from WAL
            facade.destroy();
            sqliteIndex.close();
            for (const suffix of ['', '-wal', '-shm']) {
                fs.rmSync(`${cfg.standaloneIndexPath}${suffix}`, {force: true});
            }
            expect(fs.existsSync(cfg.standaloneIndexPath)).toBe(false);

            sqliteIndex = new StandaloneSqliteIndex({
                indexPath: cfg.standaloneIndexPath,
                walDir   : cfg.memoryWal.dirProd
            });
            facade = createStandaloneToolService({
                getConfig       : () => cfg,
                getSqliteIndex  : () => sqliteIndex,
                getWorkspaceInfo: () => ({workspace: 'org/facets-app', workspaceSource: 'explicit-slug'}),
                runHealthcheck  : async () => ({status: 'healthy'})
            });
            await assertRecallParity(facade);
        } finally {
            facade.destroy();
            sqliteIndex.close();
            cfg.destroy();
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('AC-2: pre-facet standalone SQLite database upgrades idempotently without data loss and indexes legacy metadata facets in FTS5', () => {
        const dataRoot  = makeTempDir('mc-facets-legacy-db-');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const walDir    = path.join(dataRoot, 'wal');

        fs.mkdirSync(walDir, {recursive: true});

        // Build an authentic pre-facet schema: 17-column memories table + 6-column memories_fts (no facet columns).
        const legacyDb = new DatabaseSync(indexPath);
        try {
            legacyDb.exec(`
                PRAGMA journal_mode = WAL;
                CREATE TABLE memories (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL,
                    timestamp INTEGER NOT NULL,
                    iso_timestamp TEXT NOT NULL,
                    workspace TEXT NOT NULL,
                    workspace_source TEXT NOT NULL,
                    agent TEXT,
                    model TEXT,
                    prompt TEXT NOT NULL,
                    thought TEXT NOT NULL,
                    response TEXT NOT NULL,
                    type TEXT NOT NULL,
                    tools_used_json TEXT,
                    amount_tool_calls INTEGER,
                    segment_key TEXT,
                    plane_id TEXT,
                    metadata_json TEXT NOT NULL
                );
                CREATE VIRTUAL TABLE memories_fts USING fts5(
                    id UNINDEXED,
                    workspace UNINDEXED,
                    session_id UNINDEXED,
                    prompt,
                    thought,
                    response,
                    tokenize = 'unicode61'
                );
                CREATE TABLE index_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT
                );
            `);

            const now = Date.now();
            const iso = new Date(now).toISOString();

            legacyDb.prepare(`
                INSERT INTO memories (
                    id, session_id, timestamp, iso_timestamp, workspace, workspace_source,
                    agent, model, prompt, thought, response, type,
                    tools_used_json, amount_tool_calls, segment_key, plane_id, metadata_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                'legacy-plain-1', 'sess-legacy', now, iso, 'org/legacy', 'explicit-slug',
                'claude-code', null, 'legacy prompt token', 'legacy thought', 'legacy response', 'agent-interaction',
                null, null, '2026-12-27', 'neo-standalone-memory-core', JSON.stringify({prompt: 'legacy prompt token'})
            );

            legacyDb.prepare(`
                INSERT INTO memories (
                    id, session_id, timestamp, iso_timestamp, workspace, workspace_source,
                    agent, model, prompt, thought, response, type,
                    tools_used_json, amount_tool_calls, segment_key, plane_id, metadata_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                'legacy-meta-facet-2', 'sess-legacy', now + 1, iso, 'org/legacy', 'explicit-slug',
                'codex', null, 'legacy prompt token', 'legacy thought', 'legacy response', 'agent-interaction',
                null, null, '2026-12-27', 'neo-standalone-memory-core',
                JSON.stringify({prompt: 'legacy prompt token', decisions: ['legacy-backfilled-decision-token']})
            );

            const insFts = legacyDb.prepare(
                'INSERT INTO memories_fts (id, workspace, session_id, prompt, thought, response) VALUES (?, ?, ?, ?, ?, ?)'
            );
            insFts.run('legacy-plain-1', 'org/legacy', 'sess-legacy', 'legacy prompt token', 'legacy thought', 'legacy response');
            insFts.run('legacy-meta-facet-2', 'org/legacy', 'sess-legacy', 'legacy prompt token', 'legacy thought', 'legacy response');
        } finally {
            legacyDb.close();
        }

        // First open upgrades schema idempotently; second open verifies idempotency.
        for (let pass = 0; pass < 2; pass++) {
            const upgraded = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                expect(upgraded.getStorageStats().memoryCount).toBe(2);

                const allHits = upgraded.queryRawMemories({query: 'legacy prompt token', workspace: 'org/legacy'});
                expect(allHits.count).toBe(2);

                const decisionHits = upgraded.queryRawMemories({
                    query    : 'legacy-backfilled-decision-token',
                    workspace: 'org/legacy',
                    facets   : ['decisions']
                });
                expect(decisionHits.results.map(r => r.id)).toEqual(['legacy-meta-facet-2']);
                expect(decisionHits.results[0].decisions).toEqual(['legacy-backfilled-decision-token']);
            } finally {
                upgraded.close();
            }
        }

        fs.rmSync(dataRoot, {recursive: true, force: true});
    });

    test('AC-2 concurrent upgrade: overlapping legacy writer before BEGIN IMMEDIATE preserves both turns in ordinary FTS5 search after reopen', async () => {
        const dataRoot  = makeTempDir('mc-facets-concurrent-upgrade-');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const walDir    = path.join(dataRoot, 'wal');

        fs.mkdirSync(walDir, {recursive: true});

        const baseTs = Date.UTC(2026, 11, 28, 9, 0, 0);
        const turnA  = {
            id             : 'concurrent-turn-A',
            timestamp      : baseTs,
            workspace      : 'org/overlap',
            workspaceSource: 'explicit-slug',
            metadata       : {
                sessionId: 'sess-overlap',
                agent    : 'claude-code',
                prompt   : 'First nectarine turn committed before upgrade begins.',
                thought  : 'Seeded on legacy connection.',
                response : 'Saved turn A.',
                decisions: ['nectarine-decision-A']
            },
            document              : 'First nectarine turn committed before upgrade begins.',
            graphProjectionVersion: 1
        };
        const turnB = {
            id             : 'concurrent-turn-B',
            timestamp      : baseTs + 1000,
            workspace      : 'org/overlap',
            workspaceSource: 'explicit-slug',
            metadata       : {
                sessionId: 'sess-overlap',
                agent    : 'codex-cli',
                prompt   : 'Second nectarine turn committed right before migration acquires BEGIN IMMEDIATE.',
                thought  : 'Interleaving legacy writer commits while upgrader starts.',
                response : 'Saved turn B.',
                failures : ['nectarine-failure-B']
            },
            document              : 'Second nectarine turn committed right before migration acquires BEGIN IMMEDIATE.',
            graphProjectionVersion: 1
        };

        await appendWalMemory(turnA, {dir: walDir, planeId: 'neo-standalone-memory-core'});
        await appendWalMemory(turnB, {dir: walDir, planeId: 'neo-standalone-memory-core'});

        const walFiles = fs.readdirSync(walDir).filter(name => name.endsWith('.jsonl')).sort();
        const walSizes = Object.fromEntries(
            walFiles.map(name => [name, fs.statSync(path.join(walDir, name)).size])
        );

        const legacyConn  = new DatabaseSync(indexPath);
        const upgradeConn = new DatabaseSync(indexPath);

        try {
            legacyConn.exec(`
                PRAGMA journal_mode = WAL;
                PRAGMA busy_timeout = 5000;
                CREATE TABLE memories (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL,
                    timestamp INTEGER NOT NULL,
                    iso_timestamp TEXT NOT NULL,
                    workspace TEXT NOT NULL,
                    workspace_source TEXT NOT NULL,
                    agent TEXT,
                    model TEXT,
                    prompt TEXT NOT NULL,
                    thought TEXT NOT NULL,
                    response TEXT NOT NULL,
                    type TEXT NOT NULL,
                    tools_used_json TEXT,
                    amount_tool_calls INTEGER,
                    segment_key TEXT,
                    plane_id TEXT,
                    metadata_json TEXT NOT NULL
                );
                CREATE VIRTUAL TABLE memories_fts USING fts5(
                    id UNINDEXED,
                    workspace UNINDEXED,
                    session_id UNINDEXED,
                    prompt,
                    thought,
                    response,
                    tokenize = 'unicode61'
                );
                CREATE TABLE index_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT
                );
            `);
            upgradeConn.exec('PRAGMA busy_timeout = 5000');

            const insertLegacyRow = turn => {
                legacyConn.exec('BEGIN IMMEDIATE');
                try {
                    legacyConn.prepare(`
                        INSERT OR REPLACE INTO memories (
                            id, session_id, timestamp, iso_timestamp, workspace, workspace_source,
                            agent, model, prompt, thought, response, type,
                            tools_used_json, amount_tool_calls, segment_key, plane_id, metadata_json
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `).run(
                        turn.id, turn.metadata.sessionId, turn.timestamp, new Date(turn.timestamp).toISOString(),
                        turn.workspace, turn.workspaceSource, turn.metadata.agent, null,
                        turn.metadata.prompt, turn.metadata.thought, turn.metadata.response, 'agent-interaction',
                        null, null, '2026-12-28', 'neo-standalone-memory-core', JSON.stringify(turn.metadata)
                    );
                    legacyConn.prepare(
                        'INSERT INTO memories_fts (id, workspace, session_id, prompt, thought, response) VALUES (?, ?, ?, ?, ?, ?)'
                    ).run(
                        turn.id, turn.workspace, turn.metadata.sessionId,
                        turn.metadata.prompt, turn.metadata.thought, turn.metadata.response
                    );
                    legacyConn.prepare('INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)').run(
                        'walFileSizesJson', JSON.stringify(walSizes)
                    );
                    legacyConn.exec('COMMIT');
                } catch (err) {
                    legacyConn.exec('ROLLBACK');
                    throw err;
                }
            };

            insertLegacyRow(turnA);

            let   interleaved = false;
            const origExec    = upgradeConn.exec.bind(upgradeConn);
            const hookedDb    = {
                prepare: sql => upgradeConn.prepare(sql),
                exec   : sql => {
                    if (!interleaved && typeof sql === 'string' && sql.trim() === 'BEGIN IMMEDIATE') {
                        interleaved = true;
                        insertLegacyRow(turnB);
                    }
                    return origExec(sql);
                }
            };

            migrateSqliteFacetSchema(hookedDb);
            expect(interleaved).toBe(true);
        } finally {
            legacyConn.close();
            upgradeConn.close();
        }

        try {
            for (let reopenPass = 0; reopenPass < 2; reopenPass++) {
                const reopened = new StandaloneSqliteIndex({indexPath, walDir});
                try {
                    expect(reopened.syncFromWalWatermark().replayedRecords).toBe(0);

                    const recent = reopened.queryRecentTurns({workspace: 'org/overlap', limit: 10, detail: 'full'});
                    expect(new Set(recent.turns.map(t => t.id))).toEqual(new Set(['concurrent-turn-A', 'concurrent-turn-B']));

                    const search = reopened.queryRawMemories({query: 'nectarine', workspace: 'org/overlap', nResults: 10});
                    expect(new Set(search.results.map(r => r.id))).toEqual(new Set(['concurrent-turn-A', 'concurrent-turn-B']));

                    const failureOnly = reopened.queryRawMemories({
                        query    : 'nectarine',
                        workspace: 'org/overlap',
                        nResults : 10,
                        facets   : ['failures']
                    });
                    expect(failureOnly.results.map(r => r.id)).toEqual(['concurrent-turn-B']);
                    expect(failureOnly.results[0].failures).toEqual(['nectarine-failure-B']);
                } finally {
                    reopened.close();
                }
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('AC-1 & AC-3: plane MemoryService stores Chroma-safe scalar facet metadata, enforces hard-inclusion facets on full/summary/concept-walk recall, and preserves non-faceted writes', async () => {
        const walDir          = aiConfig.memoryWal.dir;
        const originalGetColl = StorageRouter.getMemoryCollection;
        const observedQueries = [];

        // Verify scalar-only Chroma metadata serialization and capping helper directly.
        const scalarPatch = buildChromaFacetMetadata({
            decisions: Array.from({length: MAX_FACET_ITEMS + 5}, (_, idx) => `d-${idx}`),
            failures : ['  bad-path  '],
            artifacts: []
        });
        expect(Object.values(scalarPatch).every(val => typeof val === 'string' || typeof val === 'boolean')).toBe(true);
        expect(JSON.parse(scalarPatch.decisionsJson)).toHaveLength(MAX_FACET_ITEMS);
        expect(scalarPatch.hasDecisions).toBe(true);
        expect(scalarPatch.hasFailures).toBe(true);
        expect('hasArtifacts' in scalarPatch).toBe(false);
        expect(buildChromaFacetMetadata({})).toEqual({});
        expect(normalizeFacetFilter([])).toBeNull();
        expect(buildFacetChromaWhere(['decisions'])).toEqual({hasDecisions: true});
        expect(buildFacetChromaWhere(['failures', 'artifacts'])).toEqual({
            $or: [{hasFailures: true}, {hasArtifacts: true}]
        });

        const baseMeta = (extra = {}) => ({
            prompt       : 'shared plane query',
            thought      : 'plane thought',
            response     : 'plane response',
            sessionId    : 'sess-plane-1',
            timestamp    : Date.now(),
            type         : 'agent-interaction',
            agentIdentity: '@neo-gemini-julia',
            ...extra
        });

        const syntheticRows = [
            {id: 'plane-plain-top', distance: 0.05, metadata: baseMeta()},
            {
                id      : 'plane-decision-1',
                distance: 0.20,
                metadata: baseMeta(buildChromaFacetMetadata({decisions: ['plane-dec-alpha']}))
            },
            {
                id      : 'plane-failure-2',
                distance: 0.30,
                metadata: baseMeta(buildChromaFacetMetadata({failures: ['plane-fail-beta']}))
            },
            {
                id      : 'plane-artifact-3',
                distance: 0.40,
                metadata: baseMeta(buildChromaFacetMetadata({artifacts: ['plane-art-gamma.mjs']}))
            },
            {
                id      : 'plane-archived-4',
                distance: 0.01,
                metadata: baseMeta({
                    archivedAt: new Date().toISOString(),
                    ...buildChromaFacetMetadata({decisions: ['archived-should-never-surface']})
                })
            }
        ];

        const collectionDouble = {
            async query(args) {
                observedQueries.push(args);
                // Return ALL synthetic rows regardless of `where` to prove MemoryService's hard-inclusion post-filter
                // strictly excludes higher-ranked non-matching rows AND archived rows even on an unfiltered stub!
                return {
                    ids      : [syntheticRows.map(r => r.id)],
                    distances: [syntheticRows.map(r => r.distance)],
                    metadatas: [syntheticRows.map(r => r.metadata)]
                };
            },
            async get({ids, where}) {
                const matched = Array.isArray(ids)
                    ? ids.map(id => syntheticRows.find(r => r.id === id)).filter(Boolean)
                    : syntheticRows.filter(r => !where?.sessionId || r.metadata.sessionId === where.sessionId);
                return {
                    ids      : matched.map(r => r.id),
                    metadatas: matched.map(r => r.metadata)
                };
            }
        };

        MemoryService._clearGraphProjectionTimers();
        StorageRouter.getMemoryCollection = async () => collectionDouble;

        try {
            // 1. Plane addMemory writes scalar Chroma-safe facet metadata into WAL (and omits facet keys when absent).
            const writePlain = await MemoryService.addMemory({
                prompt         : 'Plain plane write without facets.',
                decisionContext: 'Verify backward compatibility with no facet metadata keys.',
                response       : 'Saved cleanly.',
                sessionId      : 'sess-plane-write'
            });
            expect(writePlain.error).toBeUndefined();

            const writeFaceted = await MemoryService.addMemory({
                prompt         : 'Faceted plane write.',
                decisionContext: 'Verify scalar Chroma facet metadata serialization.',
                response       : 'Saved cleanly.',
                sessionId      : 'sess-plane-write',
                decisions      : ['Serialize Chroma facets as scalar JSON + boolean flags'],
                failures       : ['Raw array metadata fails Chroma validation'],
                artifacts      : ['ai/services/memory-core/MemoryService.mjs']
            });
            expect(writeFaceted.error).toBeUndefined();

            const pendingWal = await readPendingWalRecords({dir: walDir});
            const plainRec   = pendingWal.find(r => r.id === writePlain.id);
            const facetedRec = pendingWal.find(r => r.id === writeFaceted.id);

            expect(plainRec).toBeTruthy();
            expect('decisionsJson' in plainRec.metadata).toBe(false);
            expect('hasDecisions' in plainRec.metadata).toBe(false);

            expect(facetedRec).toBeTruthy();
            expect(facetedRec.metadata.hasDecisions).toBe(true);
            expect(facetedRec.metadata.hasFailures).toBe(true);
            expect(facetedRec.metadata.hasArtifacts).toBe(true);
            expect(typeof facetedRec.metadata.decisionsJson).toBe('string');
            expect(extractMemoryFacets(facetedRec.metadata)).toEqual({
                decisions: ['Serialize Chroma facets as scalar JSON + boolean flags'],
                failures : ['Raw array metadata fails Chroma validation'],
                artifacts: ['ai/services/memory-core/MemoryService.mjs']
            });

            // 2. Plane queryMemories unfiltered vs empty [] agree (non-degraded, non-quarantined).
            const unfiltered = await MemoryService.queryMemories({
                query   : 'shared plane query',
                nResults: 10,
                detail  : 'full'
            });
            const emptyFacets = await MemoryService.queryMemories({
                query   : 'shared plane query',
                nResults: 10,
                detail  : 'full',
                facets  : []
            });

            expect(unfiltered.degraded).toBeUndefined();
            expect(unfiltered.quarantined).toBeUndefined();
            expect(unfiltered.results.map(r => r.id)).toEqual([
                'plane-plain-top',
                'plane-decision-1',
                'plane-failure-2',
                'plane-artifact-3'
            ]);
            expect(emptyFacets.results.map(r => r.id)).toEqual(unfiltered.results.map(r => r.id));
            expect(observedQueries[0].where).toEqual({type: {$ne: 'session-init'}});
            expect(observedQueries[1].where).toEqual({type: {$ne: 'session-init'}});

            // 3. Hard-inclusion single facet on both detail='full' and detail='summary':
            //    excludes higher-ranked 'plane-plain-top' (distance 0.05) and archived row!
            for (const detail of ['full', 'summary']) {
                const decRes = await MemoryService.queryMemories({
                    query   : 'shared plane query',
                    nResults: 5,
                    detail,
                    facets  : ['decisions']
                });

                expect(decRes.degraded).toBeUndefined();
                expect(decRes.quarantined).toBeUndefined();
                expect(decRes.results.map(r => r.id)).toEqual(['plane-decision-1']);
                expect(decRes.results[0].decisions).toEqual(['plane-dec-alpha']);
                expect(decRes.results[0].failures).toEqual([]);
                expect(decRes.results[0].artifacts).toEqual([]);
            }
            expect(observedQueries[2].where).toEqual({
                $and: [{hasDecisions: true}, {type: {$ne: 'session-init'}}]
            });

            // 4. Multi-facet union ['failures', 'artifacts'] returns exact IDs and emits $or Chroma where clause.
            const unionRes = await MemoryService.queryMemories({
                query   : 'shared plane query',
                nResults: 5,
                detail  : 'full',
                facets  : ['failures', 'artifacts']
            });
            expect(unionRes.results.map(r => r.id)).toEqual(['plane-failure-2', 'plane-artifact-3']);
            expect(unionRes.results[0].failures).toEqual(['plane-fail-beta']);
            expect(unionRes.results[1].artifacts).toEqual(['plane-art-gamma.mjs']);
            expect(observedQueries.at(-1).where).toEqual({
                $and: [
                    {$or: [{hasFailures: true}, {hasArtifacts: true}]},
                    {type: {$ne: 'session-init'}}
                ]
            });

            // 5. Concept-walk candidate gate also enforces hard-inclusion facets.
            const resolveCandidate = buildMemoryResolveCandidate({
                collection         : collectionDouble,
                userId             : null,
                policy             : 'team',
                facets             : ['decisions'],
                sharedUserId       : 'shared',
                resolveTrustTier   : () => 'internal-authored',
                matchesMinTrustTier: () => true
            });

            expect(await resolveCandidate('plane-plain-top', {neighborLabel: 'AGENT_MEMORY'})).toBeNull();
            const walkedDec = await resolveCandidate('plane-decision-1', {neighborLabel: 'AGENT_MEMORY'});
            expect(walkedDec?.id).toBe('plane-decision-1');
            expect(walkedDec?.decisions).toEqual(['plane-dec-alpha']);

            // 6. Plane listMemories reconstructs facet arrays from scalar Chroma metadata and excludes archived rows.
            const listed     = await MemoryService.listMemories({sessionId: 'sess-plane-1'});
            const listedById = new Map(listed.memories.map(m => [m.id, m]));
            expect(listedById.has('plane-archived-4')).toBe(false);
            expect(listedById.get('plane-decision-1')?.decisions).toEqual(['plane-dec-alpha']);
            expect(listedById.get('plane-failure-2')?.failures).toEqual(['plane-fail-beta']);
            expect(listedById.get('plane-artifact-3')?.artifacts).toEqual(['plane-art-gamma.mjs']);
            expect(listedById.get('plane-plain-top')?.decisions).toEqual([]);
        } finally {
            MemoryService._clearGraphProjectionTimers();
            StorageRouter.getMemoryCollection = originalGetColl;
        }
    });
});
