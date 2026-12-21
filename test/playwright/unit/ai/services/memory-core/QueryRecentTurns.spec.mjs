import {setup} from '../../../../setup.mjs';

const appName = 'QueryRecentTurnsTest';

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

import {test, expect}                                                                                 from '@playwright/test';
import Neo                                                                                            from 'neo.mjs/src/Neo.mjs';
import * as core                                                                                      from 'neo.mjs/src/core/_export.mjs';
import {execFile}                                                                                     from 'node:child_process';
import {promisify}                                                                                    from 'node:util';
import {mkdtemp, rm}                                                                                  from 'node:fs/promises';
import os                                                                                             from 'node:os';
import path                                                                                           from 'node:path';
import {appendWalMemory, appendWalEmbedMarker, appendWalGraphProjectionMarker, readPendingWalRecords} from '../../../../../../ai/services/memory-core/helpers/memoryWalStore.mjs';
import RequestContextService                                                                          from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import {getDueTask, getStillPendingMemorySummaryBackfillJobs}                                         from '../../../../../../ai/daemons/orchestrator/scheduling/memorySummaryBackfill.mjs';
import {acquireHeavyMaintenanceLease, inspectHeavyMaintenanceLease, releaseHeavyMaintenanceLease,
        withHeavyMaintenanceLease}                                                                    from '../../../../../../ai/daemons/orchestrator/services/HeavyMaintenanceLeaseService.mjs';


/**
 * @summary Materialize one deployment sharing policy before canonical config construction in a
 * separate process. Its graph is in memory and its WAL is an exclusively owned temporary fixture.
 * @param {String} policy private or legacy
 * @param {Function} probe Self-contained child control, with no model or plane calls.
 * @returns {Promise<Object>} The child's last-line evidence.
 */
async function runIsolatedRecencySharingProbe(policy, probe) {
    const dir    = await mkdtemp(path.join(os.tmpdir(), 'neo-recency-sharing-741-'));
    const source = [
        "const {setup} = await import('./test/playwright/setup.mjs');",
        "await import('neo.mjs/src/Neo.mjs');",
        "await import('neo.mjs/src/core/_export.mjs');",
        "await import('neo.mjs/src/manager/Instance.mjs');",
        "setup({neoConfig: {unitTestMode: true}, appConfig: {name: 'QueryRecentSharingIsolatedProbe', isMounted: () => true, vnodeInitialising: false}});",
        "await import('./ai/config.template.mjs');",
        "const config = (await import('./ai/mcp/server/memory-core/config.template.mjs')).default;",
        "if (config.storagePaths.graph !== ':memory:' || config.memoryWal.dir !== process.env.NEO_MEMORY_WAL_DIR_TEST) throw new Error('recency probe storage was not isolated');",
        "await (" + probe.toString() + ")();",
        "process.exit(0);"
    ].join('\n');
    try {
        const {stdout} = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source], {
            cwd: process.cwd(),
            env: {...process.env, UNIT_TEST_MODE: 'true', NEO_TEST_CONFIG_TEMPLATES: 'false',
                NEO_MEMORY_SHARING_DEFAULT_POLICY: policy, NEO_MEMORY_WAL_DIR_TEST: dir},
            killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, timeout: 20_000
        });
        return JSON.parse(stdout.trim().split(/\r?\n/).filter(Boolean).at(-1));
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
}

/**
 * query_recent_turns recency-recall primitive — falsifier coverage for the graduated design.
 *
 * Test isolation by construction: under UNIT_TEST_MODE the config resolves storagePaths.graph
 * (→ ':memory:') + collections.{memory,session} (→ test-*) to test values — never mutate the
 * shared singleton.
 *
 *   AC6  freshness  — add_memory → immediately query_recent_turns → visible (NO REM cycle).
 *   AC7a isolation  — tenant A writes → tenant B query → A's turns NOT visible (cross-tenant fail-closed).
 *   AC7b no-scope   — no resolvable userId → EMPTY, never a deployment-wide read (the test that
 *                     mechanically prevents the fail-open default — AC7a alone passes even if this path is broken).
 */
test.describe('Neo.ai.services.memory-core.queryRecentTurns', () => {
    test.describe.configure({mode: 'serial'});

    let MemoryService, GraphService, LifecycleService, TextEmbeddingService, StorageRouter, originalGetMemoryCollection, originalEmbedText, memStore, withTimeoutCode, withTimeout, testWalDir, testPlaneId, attemptBudget;

    test.beforeAll(async () => {
        const memoryServiceModule = await import('../../../../../../ai/services/memory-core/MemoryService.mjs');
        const config              = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        testWalDir    = config.memoryWal.dir;
        testPlaneId   = config.plane.id;
        attemptBudget = config.memoryService.miniSummaryMaxAttempts;

        // Read the code off the module rather than repeating the literal: a rename must break this spec
        // instead of leaving it green while the production classifier matches nothing.
        withTimeoutCode      = memoryServiceModule.WITH_TIMEOUT_CODE;
        withTimeout          = memoryServiceModule.withTimeout;
        GraphService         = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        MemoryService        = memoryServiceModule.default;
        LifecycleService     = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
        TextEmbeddingService = (await import('../../../../../../ai/services/memory-core/TextEmbeddingService.mjs')).default;
        StorageRouter        = (await import('../../../../../../ai/services/memory-core/managers/StorageRouter.mjs')).default;

        // CI unit has no ChromaDB server. The Chroma embed is DEFERRED after the durable WAL append,
        // so a missing Chroma no longer fails addMemory — but the deferred embed and the detail:'full'
        // join still hit the content store. Back it with an in-memory fake so the spec exercises the
        // real addMemory→queryRecentTurns flow without a live Chroma. The recency query reads graph-
        // projected rows plus WAL-pending rows whose graph projection has not caught up yet; content
        // comes from the fake store or, for not-yet-embedded turns, the WAL pending-overlay.
        memStore = new Map();
        originalGetMemoryCollection = StorageRouter.getMemoryCollection;
        StorageRouter.getMemoryCollection = async () => ({
            add: async ({ids = [], metadatas = []} = {}) => { ids.forEach((id, i) => memStore.set(id, metadatas[i] || {})); },
            get: async ({ids = []} = {}) => {
                const found = ids.filter(id => memStore.has(id));
                return {ids: found, metadatas: found.map(id => memStore.get(id))};
            }
        });

        if (!LifecycleService._initPromise) {
            await LifecycleService.initAsync();
        } else {
            await LifecycleService.ready();
        }

        // Offline tests cannot hit a real embedder. Save the original first so afterAll can restore
        // it: an unrestored embedText mock leaks a 4096-length vector into sibling specs sharing the
        // worker (e.g. the retry spec asserting a [0.1, 0.2, 0.3] return), reddening their unit run.
        originalEmbedText              = TextEmbeddingService.embedText;
        TextEmbeddingService.embedText = async () => new Array(4096).fill(0.1);

        // Seed the AgentIdentity nodes the AUTHORED_BY edge + '@me' resolution depend on.
        GraphService.upsertNode({id: '@agent-a', type: 'AgentIdentity', name: 'AgentA', properties: {}});
        GraphService.upsertNode({id: '@agent-b', type: 'AgentIdentity', name: 'AgentB', properties: {}});
    });

    test.afterAll(async () => {
        if (originalGetMemoryCollection) StorageRouter.getMemoryCollection = originalGetMemoryCollection;
        if (originalEmbedText)           TextEmbeddingService.embedText     = originalEmbedText;
        const {cleanupChromaManager} = await import('./util.mjs');
        await cleanupChromaManager();
    });

    test('AC6 freshness: a just-written memory is visible immediately, without a REM cycle', async () => {
        const result = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'}, async () => {
            await MemoryService.addMemory({prompt: 'fresh prompt', response: 'fresh response', decisionContext: 'fresh thought'});
            return MemoryService.queryRecentTurns({agentIdentity: '@me', limit: 1});
        });

        expect(result.count).toBe(1);
        expect(result.turns[0].sessionId).toBeTruthy();
        // No live summarizer in unit → summary falls back to truncated raw (never content-empty).
        expect(result.turns[0].summary).toBeTruthy();
        expect(result.turns[0].summaryFallback).toBe(true);
        // summary projection does not surface raw prompt/decisionContext directly
        expect(result.turns[0].prompt).toBeUndefined();
        expect(result.turns[0].decisionContext).toBeUndefined();
        expect(result.turns[0].thought).toBeUndefined();
    });

    test('AC7a isolation: under the private policy tenant B cannot see tenant A\'s recent turns; the default follows the deployment', async () => {
        await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'}, async () => {
            await MemoryService.addMemory({prompt: 'A-only prompt', response: 'A-only response', decisionContext: 'A-only thought'});
        });
        const readA = options => RequestContextService.run({userId: 'tenant-b', agentIdentityNodeId: '@agent-b'}, async () =>
            MemoryService.queryRecentTurns({agentIdentity: '@agent-a', limit: 50, ...options}));

        // Tenant B's userId scope fail-closes under private, even when B explicitly asks for @agent-a's turns.
        const isolated = await readA({memorySharing: 'private'});
        expect(isolated.count).toBe(0);

        // Without a policy, a public-summary read of another identity follows the deployment default (team
        // here): A's public summaries only, as with an explicit team read.
        const shared = await readA({});
        expect(shared.count).toBeGreaterThan(0);
        expect(shared.memorySharing).toEqual({policy: 'team', clamped: false});
        expect(JSON.stringify(shared)).not.toContain('A-only thought');
        expect(shared.turns.every(turn => turn.prompt === undefined && turn.response === undefined && turn.decisionContext === undefined && turn.thought === undefined)).toBe(true);
    });

    test('AC7b no-scope fail-closed: no resolvable userId returns EMPTY, not all', async () => {
        // Seed real tenant data so there IS something a fail-open bug could leak.
        await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'}, async () => {
            await MemoryService.addMemory({prompt: 'tenant data', response: 'r', decisionContext: 't'});
        });

        // Query with NO request context (no resolvable userId) — must be empty, never deployment-wide.
        const result = await MemoryService.queryRecentTurns({agentIdentity: '@agent-a', limit: 50});

        expect(result.count).toBe(0);
        expect(result.turns).toEqual([]);
    });

    test('detail:full joins Chroma content and the public projection excludes decisionContext', async () => {
        const result = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'}, async () => {
            await MemoryService.addMemory({prompt: 'full prompt', response: 'full response', decisionContext: 'secret thought'});
            return MemoryService.queryRecentTurns({agentIdentity: '@me', limit: 1, detail: 'full', projection: 'public'});
        });

        expect(result.count).toBe(1);
        expect(result.turns[0].prompt).toBe('full prompt');
        expect(result.turns[0].response).toBe('full response');
        // AC5 — public projection must NOT surface the private decisionContext field (or legacy thought).
        expect('decisionContext' in result.turns[0]).toBe(false);
        expect('thought' in result.turns[0]).toBe(false);
    });

    test('AC8 fail-soft: add_memory succeeds and the turn is recallable (raw fallback) when summarization is unavailable', async () => {
        // Unit tests reach no chat-model provider (gemini has no API key) → buildMiniSummary returns
        // null. The write MUST still succeed; the turn MUST still be recallable; and the summary
        // projection falls back to truncated raw so the feed is never content-empty.
        const result = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'}, async () => {
            const write = await MemoryService.addMemory({prompt: 'no-summarizer prompt', response: 'r', decisionContext: 't'});
            expect(write.error).toBeUndefined();
            return MemoryService.queryRecentTurns({agentIdentity: '@me', limit: 1});
        });

        expect(result.count).toBe(1);
        expect(result.turns[0].summary).toBeTruthy();
        expect(result.turns[0].summaryFallback).toBe(true);
    });

    test('RA1 privacy: own-agent private projection includes decisionContext without thought', async () => {
        const result = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'}, async () => {
            await MemoryService.addMemory({prompt: 'own prompt', response: 'own response', decisionContext: 'own secret'});
            return MemoryService.queryRecentTurns({agentIdentity: '@me', limit: 1, detail: 'full', projection: 'private'});
        });

        expect(result.count).toBe(1);
        expect(result.turns[0].decisionContext).toBe('own secret');   // own-agent → private grants decisionContext
        expect('thought' in result.turns[0]).toBe(false);
    });

    test('RA1 privacy: a peer cannot read another agent\'s decisionContext via private (downgraded to public)', async () => {
        // agent-b writes in tenant-a.
        await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-b'}, async () => {
            await MemoryService.addMemory({prompt: 'b prompt', response: 'b response', decisionContext: 'b secret'});
        });
        // agent-a (same tenant) requests agent-b's turns with private → must be forced to public.
        const result = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'}, async () =>
            MemoryService.queryRecentTurns({agentIdentity: '@agent-b', limit: 1, detail: 'full', projection: 'private'})
        );

        expect(result.count).toBe(1);
        expect(result.turns[0].response).toBe('b response');   // same-tenant content is visible
        expect('decisionContext' in result.turns[0]).toBe(false);
        expect('thought' in result.turns[0]).toBe(false);        // private field NEVER crosses to a non-owner
    });

    test('RA2 cursor: (timestamp,id) pagination disambiguates equal timestamps (no dup, no skip)', async () => {
        // Two AGENT_MEMORY nodes, SAME timestamp, distinct ids, under an isolated identity so other
        // tests' memories can't interfere. miniSummary set → summary projection stays graph-only.
        const ts   = '2026-01-01T00:00:00.000Z';
        const seed = id => GraphService.upsertNode({
            id, type: 'AGENT_MEMORY', name: `Memory: ${ts}`, description: 'cursor test', semanticVectorId: id,
            properties: {agentIdentity: '@agent-cursor', userId: 'tenant-cursor', sessionId: 'cur-sess', timestamp: ts, miniSummary: id}
        });
        seed('mem-cursor-2');   // lexically-greater id → first under ORDER BY (timestamp DESC, id DESC)
        seed('mem-cursor-1');

        const ctx   = {userId: 'tenant-cursor', agentIdentityNodeId: '@agent-cursor'};
        const page1 = await RequestContextService.run(ctx, async () => MemoryService.queryRecentTurns({agentIdentity: '@me', limit: 1}));
        expect(page1.count).toBe(1);
        expect(page1.turns[0].id).toBe('mem-cursor-2');
        expect(page1.nextCursor).toEqual({timestamp: ts, id: 'mem-cursor-2'});

        const page2 = await RequestContextService.run(ctx, async () => MemoryService.queryRecentTurns({agentIdentity: '@me', limit: 1, before: page1.nextCursor}));
        expect(page2.count).toBe(1);
        expect(page2.turns[0].id).toBe('mem-cursor-1');   // the OTHER equal-timestamp turn — no dup, no skip
    });

    test('backfillMiniSummaries summarizes pending rows most-recent-first and preserves tenant metadata', async () => {
        const oldTs = '2099-01-01T00:00:00.000Z';
        const newTs = '2099-01-02T00:00:00.000Z';

        memStore.set('backfill-old', {prompt: 'old prompt', response: 'old response'});
        memStore.set('backfill-new', {prompt: 'new prompt', response: 'new response'});

        GraphService.upsertNode({
            id              : 'backfill-old', type: 'AGENT_MEMORY', name: 'Memory: old', description: 'old',
            semanticVectorId: 'backfill-old',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'backfill', timestamp: oldTs}
        });
        GraphService.upsertNode({
            id              : 'backfill-new', type: 'AGENT_MEMORY', name: 'Memory: new', description: 'new',
            semanticVectorId: 'backfill-new',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'backfill', timestamp: newTs}
        });

        const calls  = [];
        const result = await MemoryService.backfillMiniSummaries({
            limit           : 1,
            buildMiniSummary: async ({prompt}) => {
                calls.push(prompt);
                return `summary:${prompt}`;
            }
        });
        expect(calls).toEqual(['new prompt']);
        expect(result).toEqual({processed: 1, updated: 1, deferred: 0, missingContent: 0, exhausted: 0, restored: 0, runBudgetHit: false, failedInner: 0, failedOuter: 0, failureCauses: {}});

        const row  = GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get('backfill-new');
        const data = JSON.parse(row.data);
        expect(data.properties.miniSummary).toBe('summary:new prompt');
        expect(data.properties.userId).toBe('tenant-a');
        expect(data.properties.agentIdentity).toBe('@agent-a');

        const oldRow  = GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get('backfill-old');
        const oldData = JSON.parse(oldRow.data);
        expect(oldData.properties.miniSummary).toBeUndefined();
    });

    for (const crossing of [false, true]) test(`backfill preserves WAL content ${crossing ? 'when the embed marker advances during the read' : 'before embedding'}`, async () => {
        const id         = `backfill-wal-${crossing ? 'crossing' : 'pending'}`,
              properties = {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: id, timestamp: '2101-01-01T00:00:00.000Z'},
              metadata   = {...properties, timestamp: Date.parse(properties.timestamp), prompt: 'pending durable prompt',
                  response: 'pending durable response', thought: 'private fixture thought'},
              originalCollection = StorageRouter.getMemoryCollection;
        const {segmentKey} = await appendWalMemory({id, timestamp: metadata.timestamp, metadata,
            document       : 'pending durable prompt and response', graphProjectionVersion: 1,
            graphProjection: {requestIdentity: '@agent-a', memoryProperties: properties}}, {dir: testWalDir, planeId: testPlaneId});
        await appendWalGraphProjectionMarker({id, segmentKey}, {dir: testWalDir});
        GraphService.upsertNode({id, type: 'AGENT_MEMORY', name: id, properties});

        try {
            const before = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'},
                () => MemoryService.queryRecentTurns({limit: 1}));
            expect(before.turns[0]).toMatchObject({id, summaryFallback: true});
            expect(memStore.has(id)).toBe(false);
            if (crossing) StorageRouter.getMemoryCollection = async () => ({get: async options => {
                const snapshot = await (await originalCollection()).get(options);
                memStore.set(id, metadata);
                await appendWalEmbedMarker({id, segmentKey}, {dir: testWalDir});
                expect(await readPendingWalRecords({dir: testWalDir, ids: [id]})).toEqual([]);
                return snapshot
            }});

            const calls = [], result = await MemoryService.backfillMiniSummaries({limit: 1,
                buildMiniSummary: async input => {calls.push(input); return 'summary from durable content'}});
            expect(calls).toEqual([{prompt: metadata.prompt, response: metadata.response}]);
            expect(result).toMatchObject({processed: 1, updated: 1, missingContent: 0, exhausted: 0});
            const node = JSON.parse(GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(id).data);
            expect(node.properties.archivedAt).toBeUndefined();
            expect(node.properties.userId).toBe(properties.userId);

            memStore.set(id, metadata);
            await appendWalEmbedMarker({id, segmentKey}, {dir: testWalDir});
            const after = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'},
                () => MemoryService.queryRecentTurns({limit: 1}));
            expect(after.turns[0]).toMatchObject({id, summary: 'summary from durable content', summaryFallback: false});
        } finally {
            StorageRouter.getMemoryCollection = originalCollection;
            await appendWalEmbedMarker({id, segmentKey}, {dir: testWalDir});
            GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(id);
            GraphService.db.nodes.remove(id);
            memStore.delete(id);
        }
    });

    test('backfill defers without archiving when its WAL evidence cannot be read', async () => {
        const id = 'backfill-wal-unreadable', originalRead = MemoryService._readWalMetadataByIds;
        GraphService.upsertNode({id, type: 'AGENT_MEMORY', name: id, properties: {
            agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: id, timestamp: '2101-01-01T00:00:00.000Z'
        }});
        try {
            MemoryService._readWalMetadataByIds = async (ids, options) => {
                expect(ids).toContain(id);
                expect(options.strict).toBe(true);
                throw new Error('fixture WAL unavailable')
            };
            let   generated = false;
            const result    = await MemoryService.backfillMiniSummaries({limit: 1,
                buildMiniSummary: async () => {generated = true; return 'unexpected'}});
            expect(generated).toBe(false);
            expect(result).toMatchObject({updated: 0, deferred: 1, missingContent: 0, exhausted: 0});
            const node = JSON.parse(GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(id).data);
            expect(node.properties.archivedAt).toBeUndefined();
            expect(node.properties.miniSummaryAttempts).toBeUndefined();
        } finally {
            MemoryService._readWalMetadataByIds = originalRead;
            GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(id);
            GraphService.db.nodes.remove(id);
        }
    });

    test('no-content reconciliation restores only positively witnessed own rows and is idempotent', async () => {
        const ctx = {userId: 'repair-tenant', agentIdentityNodeId: '@repair-agent'},
              ids = ['repair-chroma', 'repair-wal', 'repair-missing', 'repair-wrong-content-owner',
                  'repair-content-archived', 'repair-generation-budget', 'repair-other-tenant', 'repair-other-agent'],
              timestamp = '2102-01-01T00:00:00.000Z',
              properties = {userId: ctx.userId, agentIdentity: ctx.agentIdentityNodeId, sessionId: 'repair-session', timestamp,
                  archivedAt: '2102-01-02T00:00:00.000Z', archivedReason: 'no-content', miniSummaryAttempts: 2},
              content = {...properties, timestamp: Date.parse(timestamp), prompt: 'retained repair prompt', response: 'retained repair response'};
        delete content.archivedAt;
        delete content.archivedReason;
        for (const id of ids) GraphService.upsertNode({id, type: 'AGENT_MEMORY', name: id, properties: {
            ...properties,
            ...(id === 'repair-generation-budget' ? {archivedReason: 'generation-timeout'} : {}),
            ...(id === 'repair-other-tenant' ? {userId: 'other-tenant'} : {}),
            ...(id === 'repair-other-agent' ? {agentIdentity: '@other-agent'} : {})
        }});
        memStore.set('repair-chroma', {...content});
        memStore.set('repair-wrong-content-owner', {...content, userId: 'other-tenant'});
        memStore.set('repair-content-archived', {...content, archivedAt: properties.archivedAt});
        const {segmentKey} = await appendWalMemory({id: 'repair-wal', timestamp: content.timestamp, metadata: content,
            document: 'retained repair content'}, {dir: testWalDir, planeId: testPlaneId});
        const read      = id => JSON.parse(GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(id).data).properties;
        const snapshots = new Map(ids.map(id => [id, read(id)]));
        const invoke    = apply => RequestContextService.run(ctx, () => MemoryService.reconcileNoContentArchives({ids, apply}));
        try {
            await expect(MemoryService.reconcileNoContentArchives({ids})).rejects.toThrow(/bound tenant/);
            await expect(RequestContextService.run(ctx, () => MemoryService.reconcileNoContentArchives({ids: []})))
                .rejects.toThrow(/exact memory ids/);
            const dry = await invoke(false), statuses = Object.fromEntries(dry.results.map(row => [row.id, row.status]));
            expect(dry.restored).toBe(0);
            expect(statuses).toEqual({
                'repair-chroma'             : 'eligible', 'repair-wal': 'eligible', 'repair-missing': 'no-positive-content',
                'repair-wrong-content-owner': 'content-owner-mismatch', 'repair-content-archived': 'content-archived',
                'repair-generation-budget'  : 'not-no-content-archive', 'repair-other-tenant': 'not-owned-or-missing',
                'repair-other-agent'        : 'not-owned-or-missing'
            });
            for (const id of ids) expect(read(id).archivedAt).toBe(properties.archivedAt);
            const applied = await invoke(true);
            expect(applied.restored).toBe(2);
            for (const id of ['repair-chroma', 'repair-wal']) {
                const {archivedAt, archivedReason, ...retained} = snapshots.get(id);
                expect(read(id)).toEqual(retained);
            }
            expect(memStore.get('repair-chroma')).toEqual(content);
            for (const id of ids.slice(2)) expect(read(id).archivedAt).toBe(properties.archivedAt);
            expect((await invoke(true)).restored).toBe(0);
            const recent = await RequestContextService.run(ctx, () => MemoryService.queryRecentTurns({limit: 20}));
            expect(recent.turns.map(row => row.id).sort()).toEqual(['repair-chroma', 'repair-wal']);
        } finally {
            await appendWalEmbedMarker({id: 'repair-wal', segmentKey}, {dir: testWalDir});
            for (const id of ids) {
                GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(id);
                GraphService.db.nodes.remove(id);
                memStore.delete(id);
            }
        }
    });

    test('reconciliation observes late durable identity archives and changed rows, and accepts a positive source when another is unavailable', async () => {
        const ctx                = {userId: 'repair-race-tenant', agentIdentityNodeId: '@repair-race-agent'},
              id                 = 'repair-race', markerId = `ARCHIVED_AGENT_IDENTITY:${ctx.agentIdentityNodeId}`,
              originalRead       = MemoryService._readWalMetadataByIds,
              originalCollection = StorageRouter.getMemoryCollection,
              properties         = {userId: ctx.userId, agentIdentity: ctx.agentIdentityNodeId, sessionId: 'repair-race-session',
                  timestamp: '2102-01-01T00:00:00.000Z', archivedAt: '2102-01-02T00:00:00.000Z', archivedReason: 'no-content'},
              payload = {userId: ctx.userId, agentIdentity: ctx.agentIdentityNodeId, prompt: 'positive raw content', response: 'kept'},
              seed = () => GraphService.upsertNode({id, type: 'AGENT_MEMORY', name: id, properties: {...properties}}),
              run = () => RequestContextService.run(ctx, () => MemoryService.reconcileNoContentArchives({ids: [id], apply: true}));
        try {
            seed();
            StorageRouter.getMemoryCollection = async () => ({get: async () => {
                GraphService.db.storage.db.prepare('INSERT INTO Nodes (id, data) VALUES (?, ?)').run(markerId,
                    JSON.stringify({id: markerId, label: 'ARCHIVED_AGENT_IDENTITY', properties: {archivedAt: properties.archivedAt}}));
                return {ids: [id], metadatas: [payload]}
            }});
            expect((await run()).results).toEqual([{id, status: 'identity-archived'}]);
            GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(markerId);

            StorageRouter.getMemoryCollection = async () => ({get: async () => {
                GraphService.db.storage.db.prepare("UPDATE Nodes SET data = json_set(data, '$.properties.archivedReason', 'operator') WHERE id = ?").run(id);
                return {ids: [id], metadatas: [payload]}
            }});
            expect((await run()).results).toEqual([{id, status: 'changed'}]);

            GraphService.db.storage.db.prepare("UPDATE Nodes SET data = json_set(data, '$.properties.archivedReason', 'no-content') WHERE id = ?").run(id);
            StorageRouter.getMemoryCollection = async () => ({get: async () => ({ids: [id], metadatas: [payload]})});
            MemoryService._readWalMetadataByIds = async () => {throw new Error('WAL unavailable')};
            const positive = await run();
            expect(positive.unavailableSources).toEqual(['wal']);
            expect(positive.restored).toBe(1);
        } finally {
            StorageRouter.getMemoryCollection = originalCollection;
            MemoryService._readWalMetadataByIds = originalRead;
            for (const nodeId of [id, markerId]) {
                GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(nodeId);
                GraphService.db.nodes.remove(nodeId);
            }
        }
    });

    test('the maintenance entry requires an explicit owner and defaults reconciliation to dry-run', async () => {
        const {parseReconciliationArgs, runMemorySummaryTask} = await import('../../../../../../ai/scripts/lifecycle/backfill-memory-summaries.mjs'),
              originalRepair                                  = MemoryService.reconcileNoContentArchives,
              originalBackfill                                = MemoryService.backfillMiniSummaries;
        expect(parseReconciliationArgs([])).toBeNull();
        expect(() => parseReconciliationArgs(['--apply'])).toThrow(/requires/);
        const options = parseReconciliationArgs(['--reconcile-no-content', 'one,two', '--user-id', 'tenant-cli', '--agent-identity', '@agent-cli']);
        expect(options.apply).toBe(false);
        try {
            MemoryService.reconcileNoContentArchives = async input => ({...input, userId: RequestContextService.getUserId(),
                agentIdentity: RequestContextService.getAgentIdentityNodeId()});
            expect(await runMemorySummaryTask(options)).toEqual({ids: ['one', 'two'], apply: false,
                userId: 'tenant-cli', agentIdentity: '@agent-cli'});
            MemoryService.backfillMiniSummaries = async () => ({normal: true});
            expect(await runMemorySummaryTask(null)).toEqual({normal: true});
            MemoryService.backfillMiniSummaries = async ({shouldYield}) => ({yielded: shouldYield()});
            const inherited = {status: 'inherited', acquired: false, lease: {acquiredAt: '2000-01-01T00:00:00.000Z'}};
            expect(await runMemorySummaryTask(null, inherited)).toEqual({yielded: true});
            MemoryService.reconcileNoContentArchives = async ({shouldYield}) => ({yielded: shouldYield()});
            expect(await runMemorySummaryTask(options, inherited)).toEqual({yielded: true});
        } finally {
            MemoryService.reconcileNoContentArchives = originalRepair;
            MemoryService.backfillMiniSummaries = originalBackfill;
        }
    });

    test('backfillMiniSummaries leaves provider failures retryable without aborting the batch', async () => {
        const ts = '2099-01-03T00:00:00.000Z';

        memStore.set('backfill-failure', {prompt: 'failure prompt', response: 'failure response'});
        GraphService.upsertNode({
            id              : 'backfill-failure', type: 'AGENT_MEMORY', name: 'Memory: failure', description: 'failure',
            semanticVectorId: 'backfill-failure',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'backfill', timestamp: ts}
        });

        const result = await MemoryService.backfillMiniSummaries({
            limit           : 1,
            buildMiniSummary: async () => {
                throw new Error('provider unavailable');
            }
        });
        // failedOuter, not failedInner: this fixture THROWS, so it escapes to the sweep's catch — the
        // same branch the real outer `miniSummaryTimeoutMs` rejection takes. A falsy-returning summarizer
        // would count as failedInner instead, which is the distinction the split exists to make.
        expect(result).toEqual({processed: 1, updated: 0, deferred: 1, missingContent: 0, exhausted: 0, restored: 0, runBudgetHit: false, failedInner: 0, failedOuter: 1, failureCauses: {'provider-error': 1}});

        const row  = GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get('backfill-failure');
        const data = JSON.parse(row.data);
        expect(data.properties.miniSummary).toBeUndefined();
    });

    test('failure causes are tallied by what the summarizer reported, never inferred from a branch (#16388)', async () => {
        const ts = Date.now();

        // Three rows, three distinct causes. The point is that all three land on the SAME branch
        // (`failedInner`) and are still told apart — which is exactly what a branch counter cannot do.
        for (const id of ['cause-timeout', 'cause-no-model', 'cause-empty']) {
            memStore.set(id, {prompt: `${id} prompt`, response: `${id} response`});
            GraphService.upsertNode({
                id, type: 'AGENT_MEMORY', name: `Memory: ${id}`, description: id,
                semanticVectorId: id,
                properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'causes', timestamp: ts}
            });
        }

        const result = await MemoryService.backfillMiniSummaries({
            limit           : 50,
            buildMiniSummary: async ({prompt}) => {
                if (prompt.startsWith('cause-timeout')) {
                    return {summary: null, cause: 'timeout-inner'};
                }
                if (prompt.startsWith('cause-no-model')) {
                    return {summary: null, cause: 'no-model'};
                }
                if (prompt.startsWith('cause-empty')) {
                    return {summary: null, cause: 'empty-output'};
                }
                return {summary: null, cause: 'provider-error'};
            }
        });

        expect(result.failureCauses['timeout-inner']).toBe(1);
        expect(result.failureCauses['no-model']).toBe(1);
        expect(result.failureCauses['empty-output']).toBe(1);

        // All three arrived on the falsy branch. A consumer reading `failedInner` as "the inner window
        // is binding" would be wrong for two of the three — which is why the branch cannot carry a
        // timeout verdict and the cause must.
        expect(result.failedInner).toBeGreaterThanOrEqual(3);
        expect(result.failedOuter).toBe(0);
    });

    test('the real buildMiniSummary names each cause at the frame that creates it (#16388)', async () => {
        // The gap this closes: every other cause spec INJECTS a summarizer returning the expected cause
        // string, which proves the sweep's tally and nothing about the producer's vocabulary. These drive
        // the real method — its own `no-model` branch, its own normalization, its own catch — through the
        // `buildModel` seam, so the cause strings come from production code rather than from the fixture.
        const {PROVIDER_TIMEOUT_CODE,
               createTimeoutError} = await import('../../../../../../ai/provider/createTimeoutError.mjs');

        const noModel = await MemoryService.buildMiniSummary({
            prompt: 'p', response: 'r', buildModel: () => null
        });

        expect(noModel).toEqual({summary: null, cause: 'no-model'});

        // The defect Emmy found: whitespace is TRUTHY, so a raw check passed it as usable and it
        // normalized to '' — returned as a success with an empty summary, then tallied `unspecified`.
        const whitespace = await MemoryService.buildMiniSummary({
            prompt    : 'p', response: 'r',
            buildModel: () => ({generateContent: async () => ({response: {text: () => '   \n\t  '}})})
        });

        expect(whitespace).toEqual({summary: null, cause: 'empty-output'});

        const emptyString = await MemoryService.buildMiniSummary({
            prompt    : 'p', response: 'r',
            buildModel: () => ({generateContent: async () => ({response: {text: () => ''}})})
        });

        expect(emptyString.cause).toBe('empty-output');

        // A genuine one-line answer must still succeed, or the three assertions above would also pass
        // against a producer that had stopped summarizing at all.
        let usableOptions;
        const usable = await MemoryService.buildMiniSummary({
            prompt    : 'p', response: 'r',
            buildModel: () => ({generateContent: async (prompt, options) => {
                usableOptions = options;
                return {response: {text: () => '  a real   summary  '}};
            }})
        });

        expect(usable).toEqual({summary: 'a real summary', cause: null});
        expect(usableOptions).toMatchObject({
            operationStage: 'mc-mini-summary',
            priority      : 'batch'
        });

        const providerError = await MemoryService.buildMiniSummary({
            prompt    : 'p', response: 'r',
            buildModel: () => ({generateContent: async () => { throw new Error('upstream exploded') }})
        });

        expect(providerError.cause).toBe('provider-error');

        // timeout-inner reached through a REAL provider timeout object, not a hand-set `.code`: the
        // rejection is built by `createTimeoutError`, one of the three producers the classifier names.
        const providerTimeout = await MemoryService.buildMiniSummary({
            prompt    : 'p', response: 'r',
            buildModel: () => ({
                generateContent: async () => {
                    // `createTimeoutError` sets the code itself, so nothing here is forged.
                    throw createTimeoutError({
                        provider: 'openAiCompatible', operationLabel: 'miniSummary generation', timeoutMs: 1
                    })
                }
            })
        });

        expect(providerTimeout.cause).toBe('timeout-inner');
        expect(providerTimeout.timeoutCode).toBe(PROVIDER_TIMEOUT_CODE);
    });

    test('timeout-outer is reached by a real withTimeout rejection, not a forged code (#16388)', async () => {
        const ts = Date.now();

        memStore.set('cause-real-outer', {prompt: 'real outer prompt', response: 'real outer response'});
        GraphService.upsertNode({
            id              : 'cause-real-outer', type: 'AGENT_MEMORY', name: 'Memory: real outer', description: 'real outer',
            semanticVectorId: 'cause-real-outer',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'real-outer', timestamp: ts}
        });

        // @neo-gpt-emmy falsified my first attempt at this: returning `withTimeout(never, 5, 'spec outer
        // window')` FROM the summarizer times a wrapper the SPEC created, which rejects long before the
        // real outer window — and the classifier then labelled it `timeout-outer` on the code family
        // alone. It passed while proving nothing. The real witness makes backfill's OWN wrapper reject,
        // by bounding its window instead of substituting one.
        const result = await MemoryService.backfillMiniSummaries({
            limit           : 50,
            outerTimeoutMs  : 10,
            buildMiniSummary: () => new Promise(() => {})
        });

        expect(result.failureCauses['timeout-outer']).toBeGreaterThanOrEqual(1);
        expect(result.failureCauses['provider-error']).toBeUndefined();
    });

    test('a nested wrapper timeout that escapes the summarizer is a provider-error, not the outer window (#16388)', async () => {
        const ts = Date.now();

        memStore.set('cause-nested', {prompt: 'nested prompt', response: 'nested response'});
        GraphService.upsertNode({
            id              : 'cause-nested', type: 'AGENT_MEMORY', name: 'Memory: nested', description: 'nested',
            semanticVectorId: 'cause-nested',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'nested', timestamp: ts}
        });

        // The counterexample for the code-family confusion. This rejection is genuinely produced by a real
        // `withTimeout` and genuinely carries WITH_TIMEOUT_CODE — but it is a DIFFERENT wrapper instance,
        // so it escaped the summarizer's guard rather than exhausting this window. Calling it
        // `timeout-outer` would tell a widening consumer to widen a window that was never binding.
        const result = await MemoryService.backfillMiniSummaries({
            limit           : 50,
            outerTimeoutMs  : 5000,
            buildMiniSummary: () => withTimeout(new Promise(() => {}), 5, 'some unrelated nested wrapper')
        });

        expect(result.failureCauses['provider-error']).toBeGreaterThanOrEqual(1);
        expect(result.failureCauses['timeout-outer']).toBeUndefined();
    });

    test('the completion log carries the cause tally on a failing run and omits it when clean (#16388)', async () => {
        const ts       = Date.now(),
              captured = [],
              original = console.error;

        console.error = (...args) => captured.push(args.join(' '));

        try {
            memStore.set('log-clean', {prompt: 'clean prompt', response: 'clean response'});
            GraphService.upsertNode({
                id              : 'log-clean', type: 'AGENT_MEMORY', name: 'Memory: clean', description: 'clean',
                semanticVectorId: 'log-clean',
                properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'log-clean', timestamp: ts}
            });

            await MemoryService.backfillMiniSummaries({
                limit: 50, buildMiniSummary: async () => ({summary: 'ok', cause: null})
            });

            const cleanLine = captured.filter(line => line.includes('backfill complete')).at(-1);

            expect(cleanLine).toBeTruthy();
            expect(cleanLine).not.toContain('causes:');

            memStore.set('log-failed', {prompt: 'failed prompt', response: 'failed response'});
            GraphService.upsertNode({
                id              : 'log-failed', type: 'AGENT_MEMORY', name: 'Memory: failed', description: 'failed',
                semanticVectorId: 'log-failed',
                properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'log-failed', timestamp: ts}
            });

            await MemoryService.backfillMiniSummaries({
                limit: 50, buildMiniSummary: async () => ({summary: null, cause: 'timeout-inner'})
            });

            // The operator-facing half of the contract: on a live plane the starvation is read out of captured
            // stderr, so a cause that only reaches the return value is invisible where it is needed.
            expect(captured.filter(line => line.includes('backfill complete')).at(-1))
                .toContain('[causes: timeout-inner=');
        } finally {
            console.error = original;
        }
    });

    test('a summarizer that reports no cause is recorded as unspecified, never as a plausible one (#16388)', async () => {
        const ts = Date.now();

        memStore.set('cause-legacy', {prompt: 'legacy prompt', response: 'legacy response'});
        GraphService.upsertNode({
            id              : 'cause-legacy', type: 'AGENT_MEMORY', name: 'Memory: legacy', description: 'legacy',
            semanticVectorId: 'cause-legacy',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'legacy', timestamp: ts}
        });

        // The pre-contract shape: a bare null with no cause attached. Guessing `timeout-inner` here
        // would recreate the defect this contract closes — a cause nothing observed — so it must be
        // `unspecified`, which correctly denies any downstream timeout verdict.
        const result = await MemoryService.backfillMiniSummaries({
            limit: 50, buildMiniSummary: async () => null
        });

        expect(result.failureCauses.unspecified).toBeGreaterThanOrEqual(1);
        expect(result.failureCauses['timeout-inner']).toBeUndefined();
    });

    test('an escaped throw is only a timeout when it carries the wrapper code (#16388)', async () => {
        const ts = Date.now();

        memStore.set('cause-thrown', {prompt: 'thrown prompt', response: 'thrown response'});
        GraphService.upsertNode({
            id              : 'cause-thrown', type: 'AGENT_MEMORY', name: 'Memory: thrown', description: 'thrown',
            semanticVectorId: 'cause-thrown',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'thrown', timestamp: ts}
        });

        // A plain throw is a provider error, NOT a timeout — even though it reaches the same catch the
        // outer window's rejection would. Classifying by code rather than by arrival point is what keeps
        // these apart; a message-matching guard would call both timeouts on the wrong day.
        const plain = await MemoryService.backfillMiniSummaries({
            limit: 50, buildMiniSummary: async () => { throw new Error('provider exploded') }
        });

        expect(plain.failureCauses['provider-error']).toBeGreaterThanOrEqual(1);
        expect(plain.failureCauses['timeout-outer']).toBeUndefined();

        // The positive control the negative case above cannot supply: without this, the classifier's true
        // branch is never exercised, so a wrong constant would keep the whole suite green while
        // `timeout-outer` became unreachable — the one cause a window-widening consumer can act on.
        //
        // What the SECOND half asserts changed after review: a forged code alone is deliberately NOT
        // enough any more. Classification requires this window's label too, so a rejection carrying the
        // code family without the label is a provider-error. The real outer witness lives in its own
        // test, where backfill's own wrapper does the rejecting.
        memStore.set('cause-timed-out', {prompt: 'timed out prompt', response: 'timed out response'});
        GraphService.upsertNode({
            id              : 'cause-timed-out', type: 'AGENT_MEMORY', name: 'Memory: timed out', description: 'timed out',
            semanticVectorId: 'cause-timed-out',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'thrown', timestamp: ts}
        });

        const timedOut = await MemoryService.backfillMiniSummaries({
            limit           : 50,
            buildMiniSummary: async () => {
                const error = new Error('miniSummary summarize timed out after 30000ms');

                error.code = withTimeoutCode;
                throw error
            }
        });

        // Same code family, no label from this window: an error, not a window problem.
        expect(timedOut.failureCauses['provider-error']).toBeGreaterThanOrEqual(1);
        expect(timedOut.failureCauses['timeout-outer']).toBeUndefined();
    });

    test('the two failure branches are counted separately, so a branch flip is visible (#16223)', async () => {
        const ts = Date.now();

        // Two rows, one per branch: a falsy return (what the INNER generateMiniSummaryTimeoutMs produces,
        // because buildMiniSummary catches its own timeout) and a throw (what the OUTER miniSummaryTimeoutMs
        // produces, because it wraps summarize() from outside and its rejection escapes).
        for (const id of ['branch-falsy', 'branch-thrown']) {
            memStore.set(id, {prompt: `${id} prompt`, response: `${id} response`});
            GraphService.upsertNode({
                id, type: 'AGENT_MEMORY', name: `Memory: ${id}`, description: id,
                semanticVectorId: id,
                properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'branch-split', timestamp: ts}
            });
        }

        // Deliberately order-independent: earlier tests leave their own pending rows in the shared store,
        // so this cannot assume which rows the sweep selects. Exactly ONE row throws (mine); everything
        // else returns falsy. That pins the split without pinning the population.
        const result = await MemoryService.backfillMiniSummaries({
            limit           : 50,
            buildMiniSummary: async ({prompt}) => {
                if (prompt.startsWith('branch-thrown')) {
                    throw new Error('escaped the inner guard');
                }
                return null;
            }
        });

        // The totals CANNOT tell these apart — both land in `deferred` — which is exactly why the split
        // exists. Widening the inner leaf past the outer one moves every failure from one branch to the
        // other while `deferred` stays put, so a consumer reading only totals sees no change at the moment
        // the failure mode actually changed.
        expect(result.updated).toBe(0);
        expect(result.failedOuter).toBe(1);
        expect(result.failedInner).toBeGreaterThanOrEqual(1);
        expect(result.failedInner + result.failedOuter).toBe(result.deferred + result.exhausted);
    });

    /**
     * @summary Seeds an unsummarized turn that sorts before every other fixture of this file.
     * @param {String} id
     * @param {Object} [properties]
     * @returns {void}
     */
    const seedTurn = (id, properties) => {
        memStore.set(id, {prompt: id, response: 'r'});
        GraphService.upsertNode({id, type: 'AGENT_MEMORY', name: id, description: id, semanticVectorId: id, properties: {
            agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'budget', timestamp: '2103-01-01T00:00:00.000Z', ...properties
        }});
    };

    /**
     * @summary Reads a node's persisted properties.
     * @param {String} id
     * @returns {Object}
     */
    const readTurn = id => JSON.parse(GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(id).data).properties;

    /**
     * @summary Removes fixtures: a pending turn left behind would take a later test's limited batch.
     * @param {String[]} ids
     * @returns {void}
     */
    const dropTurns = ids => {
        for (const id of ids) {
            GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(id);
            GraphService.db.nodes.remove(id);
            memStore.delete(id);
        }
    };

    test('a turn whose attempts are spent leaves the backlog and stays in recent turns (#16313)', async () => {
        const id    = 'budget-exhausted',
              asked = [],
              sweep = () => MemoryService.backfillMiniSummaries({limit: 1, buildMiniSummary: async ({prompt}) => {
                  asked.push(prompt);
                  return {summary: null, cause: 'timeout-inner'};
              }});
        let last;

        seedTurn(id);

        try {
            // Sweep repeatedly, as the scheduler does. Each pass records ONE attempt, and consecutive passes
            // cannot see each other, so a single-pass assertion could not catch an endless retry.
            for (let pass = 0; pass < attemptBudget; pass++) {
                last = await sweep();
            }

            expect(last).toMatchObject({exhausted: 1, deferred: 0});
            expect(readTurn(id)).toMatchObject({miniSummaryAttempts: attemptBudget, miniSummaryExhaustedAt: expect.any(String)});
            expect(readTurn(id).archivedAt).toBeUndefined();

            // Out of the backlog, for the sweep and for the scheduler that starts it.
            await sweep();
            expect(asked.filter(prompt => prompt === id)).toHaveLength(attemptBudget);
            expect(getStillPendingMemorySummaryBackfillJobs(GraphService.db.storage.db, [id])).toEqual([]);

            const recent = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'},
                () => MemoryService.queryRecentTurns({limit: 1}));
            expect(recent.turns[0]).toMatchObject({id, summaryFallback: true, summary: expect.stringContaining(id)});
        } finally {
            dropTurns([id]);
        }
    });

    for (const [name, fails] of Object.entries({
        'throws'                  : async () => { throw new Error('provider unavailable') },
        'reports a provider error': async () => ({summary: null, cause: 'provider-error'}),
        'has no model'            : async () => ({summary: null, cause: 'no-model'})
    })) test(`a provider that ${name} for every turn costs none an attempt, and the scheduler pauses`, async () => {
        const ids   = ['provider-down-a', 'provider-down-b'],
              state = {'memory-summary-backfill': {}},
              due   = () => getDueTask({db: GraphService.db.storage.db, state}),
              sweep = buildMiniSummary => MemoryService.backfillMiniSummaries({limit: 2, freshReserve: 2, buildMiniSummary});

        ids.forEach(id => seedTurn(id));

        try {
            const task = due();

            // One pass more than the budget: the pass that used to hide the turns, and the one after it.
            for (let pass = 0; pass <= attemptBudget; pass++) {
                expect(await sweep(fails)).toMatchObject({updated: 0, deferred: 2, exhausted: 0});
            }

            ids.forEach(id => expect(readTurn(id).miniSummaryAttempts).toBeUndefined());

            task.onSuccess();
            expect(due()).toBeNull();

            // The provider is back.
            expect(await sweep(async () => 'summary')).toMatchObject({updated: 2});
            ids.forEach(id => expect(readTurn(id).miniSummary).toBe('summary'));
        } finally {
            dropTurns(ids);
        }
    });

    test('a turn the provider refuses beside turns it summarizes still spends its budget (#16313)', async () => {
        const refused = 'provider-refuses',
              ids     = [refused];
        let last;

        seedTurn(refused);

        try {
            for (let pass = 0; pass < attemptBudget; pass++) {
                ids.push(`provider-answers-${pass}`);
                seedTurn(ids.at(-1));

                // The refused turn sorts first, so the sweep fails before it knows that the provider answers.
                last = await MemoryService.backfillMiniSummaries({limit: 2, freshReserve: 2, buildMiniSummary: async ({prompt}) => {
                    if (prompt === refused) {
                        throw new Error('context length exceeded');
                    }
                    return 'summary';
                }});
            }

            expect(last).toMatchObject({updated: 1, deferred: 0, exhausted: 1});
            expect(readTurn(refused)).toMatchObject({miniSummaryAttempts: attemptBudget, miniSummaryExhaustedAt: expect.any(String)});
            expect(readTurn(refused).archivedAt).toBeUndefined();
        } finally {
            dropTurns(ids);
        }
    });

    test('a sweep restores the turns archived for a spent budget, and no other archive', async () => {
        const archive    = {archivedAt: '2026-12-20T00:00:00.000Z', archivedReason: 'generation-timeout', miniSummaryAttempts: 5},
              hidden     = 'archived-for-budget',
              noContent  = 'archived-no-content',
              tombstoned = 'archived-with-identity',
              marker     = 'ARCHIVED_AGENT_IDENTITY:@agent-tombstoned',
              // The vote stops the sweep right after the restore, so it touches no other turn.
              sweep      = () => MemoryService.backfillMiniSummaries({limit: 1, shouldYield: () => true});

        seedTurn(hidden, archive);
        seedTurn(noContent, {...archive, archivedReason: 'no-content'});
        seedTurn(tombstoned, {...archive, agentIdentity: '@agent-tombstoned'});
        GraphService.upsertNode({id: marker, type: 'ARCHIVED_AGENT_IDENTITY', name: marker, properties: {archivedAt: archive.archivedAt}});

        const {archivedAt, archivedReason, miniSummaryAttempts, ...visible} = readTurn(hidden),
              kept                                                          = [noContent, tombstoned].map(id => [id, readTurn(id)]);

        try {
            expect(await sweep()).toMatchObject({restored: 1, processed: 0, yielded: true});
            expect(readTurn(hidden)).toEqual(visible);
            kept.forEach(([id, properties]) => expect(readTurn(id)).toEqual(properties));

            const recent = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'},
                () => MemoryService.queryRecentTurns({limit: 1}));
            expect(recent.turns[0]).toMatchObject({id: hidden, summaryFallback: true});

            expect((await sweep()).restored).toBe(0);
        } finally {
            dropTurns([hidden, noContent, tombstoned, marker]);
        }
    });

    test('a timeout that escapes the summarizer counts toward the budget as well (#16313)', async () => {
        // NOT the dominant path — buildMiniSummary catches its own 20s timeout and returns no summary, so
        // the observed production timeout lands on the falsy branch. This covers what escapes that
        // catch, so neither path can loop; both are pinned rather than assumed equivalent.
        const id = 'budget-escaped-timeout';

        seedTurn(id);

        try {
            await MemoryService.backfillMiniSummaries({limit: 1, outerTimeoutMs: 5, buildMiniSummary: () => new Promise(() => {})});
            expect(readTurn(id).miniSummaryAttempts).toBe(1);
        } finally {
            dropTurns([id]);
        }
    });

    test('a falsy return counts toward the budget too (#16313)', async () => {
        const ts = '2099-12-31T23:59:56.000Z';

        memStore.set('budget-falsy', {prompt: 'p', response: 'r'});
        GraphService.upsertNode({
            id              : 'budget-falsy', type: 'AGENT_MEMORY', name: 'Memory: falsy', description: 'falsy',
            semanticVectorId: 'budget-falsy',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'budget', timestamp: ts}
        });

        await MemoryService.backfillMiniSummaries({limit: 1, buildMiniSummary: async () => null});

        const data = JSON.parse(GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get('budget-falsy').data);

        expect(data.properties.miniSummaryAttempts).toBe(1);

        GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run('budget-falsy');
    });

    test('a successful pass leaves no attempt marker — only failures count (#16313)', async () => {
        const ts = '2099-12-31T23:59:57.000Z';

        memStore.set('budget-ok', {prompt: 'p', response: 'r'});
        GraphService.upsertNode({
            id              : 'budget-ok', type: 'AGENT_MEMORY', name: 'Memory: ok', description: 'ok',
            semanticVectorId: 'budget-ok',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'budget', timestamp: ts}
        });

        await MemoryService.backfillMiniSummaries({limit: 1, buildMiniSummary: async () => 'summary'});

        const data = JSON.parse(GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get('budget-ok').data);

        expect(data.properties.miniSummaryAttempts).toBeUndefined();
        expect(data.properties.archivedAt).toBeFalsy();
    });

    test('every exit carries exhausted and restored — including the zero-row and no-SQLite early returns (#16313)', async () => {
        // The Contract Ledger claims both counters are on EVERY exit so no caller sees a shape that
        // sometimes lacks it. Both early returns bypass the tally entirely, so they are the two places
        // that claim could be false — and it WAS false when first published. Pinned as exact objects:
        // `toMatchObject` would pass on a missing key and re-open exactly this gap.
        // Drain first: the pending set is shared fixture state, so an empty one must be CONSTRUCTED,
        // not assumed. Asserting straight away picked up a leftover row from an earlier spec and
        // measured the normal path while claiming to measure the zero-row exit.
        const drain = await MemoryService.backfillMiniSummaries({
            limit           : 500,
            buildMiniSummary: async () => 'drained'
        });

        const zeroRow = await MemoryService.backfillMiniSummaries({
            limit           : 1,
            buildMiniSummary: async () => 'unused'
        });

        // Positive control: the drain did real work, so the zero below is an emptied set rather than a
        // sweep that never ran.
        expect(drain.processed).toBeGreaterThan(0);
        expect(zeroRow).toEqual({processed: 0, updated: 0, deferred: 0, missingContent: 0, exhausted: 0, restored: 0, runBudgetHit: false, failedInner: 0, failedOuter: 0, failureCauses: {}});

        // No-SQLite: the sweep reads `GraphService.db?.storage?.db` once at entry. Swapped rather than
        // mocked so the real guard runs, and restored in a finally so a failure here cannot cascade
        // into every later spec in the file.
        const realDb = GraphService.db;

        try {
            GraphService.db = null;

            const noSqlite = await MemoryService.backfillMiniSummaries({
                limit           : 1,
                buildMiniSummary: async () => 'unused'
            });

            expect(noSqlite).toEqual({processed: 0, updated: 0, deferred: 0, missingContent: 0, exhausted: 0, restored: 0, runBudgetHit: false, failedInner: 0, failedOuter: 0, failureCauses: {}});
        } finally {
            GraphService.db = realDb;
        }

        // Positive control: the restore worked and the suite is not silently running against a dead
        // handle for every subsequent test.
        expect(GraphService.db?.storage?.db).toBeTruthy();
    });

    test('#12671 AC5: private thought never reaches the summarizer, and no public read echoes it (#16313)', async () => {
        // Deterministic echo falsifier. The summarizer returns its ENTIRE input verbatim, so any field
        // the sweep hands it becomes the stored `miniSummary` — which both public shapes return ungated
        // (`_hydrateRecentTurnSummaries` takes no projection, and the full projection emits miniSummary
        // before the `projection === 'private'` gate). If `thought` is ever re-added to the summarizer
        // input, the secret lands in a default/public read and these assertions go red.
        //
        // Asserted at BOTH ends deliberately: the input assertion names the cause, the read assertions
        // name the consequence. Only checking the input would pass if a future path fed `thought` in by
        // another route; only checking the read would not say which field leaked.
        const ts     = '2099-12-31T23:59:58.000Z',
              secret = 'CANARY-THOUGHT-b7f3e1';
        let seen;

        memStore.set('budget-thought', {prompt: 'p', thought: secret, response: 'r'});
        GraphService.upsertNode({
            id              : 'budget-thought', type: 'AGENT_MEMORY', name: 'Memory: thought', description: 'thought',
            semanticVectorId: 'budget-thought',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'budget', timestamp: ts}
        });

        await MemoryService.backfillMiniSummaries({
            limit           : 1,
            buildMiniSummary: async options => { seen = options; return JSON.stringify(options); }
        });

        // Cause: the private field never crosses into the summarizer's input at all.
        expect(seen.thought).toBeUndefined();
        expect(JSON.stringify(seen)).not.toContain(secret);

        // Consequence: a same-tenant PEER reading @agent-a's turns receives the row and it is
        // secret-free. Read as @agent-b inside a bound request context on purpose:
        //   - Without `RequestContextService.run`, `queryRecentTurns` takes its fail-closed no-tenant
        //     exit (an empty result), and `not.toContain` would pass on nothing at all. That is how
        //     the first version of this spec was vacuous — green, and proving only that the reader
        //     returned no rows.
        //   - Reading as a PEER rather than the owner exercises the branch that forces
        //     `projection: 'public'`, which is the boundary the canary is testing.
        const peerCtx     = {userId: 'tenant-a', agentIdentityNodeId: '@agent-b'},
              summaryRead = await RequestContextService.run(peerCtx, async () =>
                  MemoryService.queryRecentTurns({agentIdentity: '@agent-a', detail: 'summary', limit: 50})),
              fullRead    = await RequestContextService.run(peerCtx, async () =>
                  MemoryService.queryRecentTurns({agentIdentity: '@agent-a', detail: 'full', limit: 50}));

        // POSITIVE CONTROL on the read itself — a negative privacy assertion is worthless until the
        // protected row is proven observed. Both reads must actually return `budget-thought`, and its
        // summary must be non-empty, or the `not.toContain` assertions below cannot fail.
        expect(summaryRead.turns.some(turn => turn.id === 'budget-thought')).toBe(true);
        expect(fullRead.turns.some(turn => turn.id === 'budget-thought')).toBe(true);
        expect(summaryRead.turns.find(turn => turn.id === 'budget-thought').summary).toBeTruthy();

        // The peer sees the row, and the row carries no private reasoning.
        expect(JSON.stringify(summaryRead)).not.toContain(secret);
        expect(JSON.stringify(fullRead)).not.toContain(secret);
        expect('decisionContext' in fullRead.turns.find(turn => turn.id === 'budget-thought')).toBe(false);
        expect('thought' in fullRead.turns.find(turn => turn.id === 'budget-thought')).toBe(false);

        // And the fixture genuinely carried a secret, so green means the boundary held rather than the
        // canary never having been written.
        expect(memStore.get('budget-thought').thought).toBe(secret);
    });

    test('lease yield preserves completed backfill rows and resumes the rest', async () => {
        const ids = ['yield-backfill-a', 'yield-backfill-b', 'yield-backfill-c'];
        for (const [i, id] of ids.entries()) {
            memStore.set(id, {prompt: id, response: id});
            GraphService.upsertNode({id, type: 'AGENT_MEMORY', name: id, properties: {
                userId: 'tenant-a', agentIdentity: '@agent-a', timestamp: `9999-01-0${3-i}T00:00:00.000Z`
            }});
        }
        try {
            let   stop      = true;
            const summarize = async ({prompt}) => { stop = true; return `summary:${prompt}` };
            const expired   = await MemoryService.backfillMiniSummaries({limit: 3, freshReserve: 3, shouldYield: () => stop, buildMiniSummary: summarize});
            expect(expired).toMatchObject({yielded: true, processed: 0, unprocessed: 3});
            stop = false;
            const partial = await MemoryService.backfillMiniSummaries({limit: 3, freshReserve: 3, shouldYield: () => stop, buildMiniSummary: summarize});
            expect(partial).toMatchObject({yielded: true, processed: 1, updated: 1, unprocessed: 2});
            const resumed = await MemoryService.backfillMiniSummaries({limit: 3, freshReserve: 3, buildMiniSummary: async () => 'resumed'});
            expect(resumed.updated).toBe(2);
        } finally {
            for (const id of ids) {
                GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(id);
                GraphService.db.nodes.remove(id);
                memStore.delete(id);
            }
        }
    });

    test('a yielded backfill hands the temporary lease to a waiting peer; an inherited child keeps the parent lease', async () => {
        const dir                    = await mkdtemp(path.join(os.tmpdir(), 'neo-backfill-lease-')),
              leasePath              = path.join(dir, 'lease.json'), ids = ['lease-backfill-a', 'lease-backfill-b'],
              originalToken          = process.env.NEO_HEAVY_MAINTENANCE_LEASE_INHERITED_TOKEN,
              RealDate               = Date, start = RealDate.now(), originalBackfill = MemoryService.backfillMiniSummaries,
              config                 = (await import('../../../../../../ai/config.template.mjs')).default,
              bound                  = config.orchestrator.heavyMaintenance.maxActiveHoldMs,
              {runMemorySummaryTask} = await import('../../../../../../ai/scripts/lifecycle/backfill-memory-summaries.mjs');
        let clock = start, parent;
        delete process.env.NEO_HEAVY_MAINTENANCE_LEASE_INHERITED_TOKEN;
        for (const [i, id] of ids.entries()) {
            memStore.set(id, {prompt: id, response: id});
            GraphService.upsertNode({id, type: 'AGENT_MEMORY', name: id, properties: {
                userId: 'tenant-a', agentIdentity: '@agent-a', timestamp: `9999-01-0${2-i}T00:00:00.000Z`
            }});
        }
        const options   = {leasePath, staleAfterMs: bound * 4, now: new RealDate(start)},
              contender = async () => withHeavyMaintenanceLease(() => 'peer-ran', {...options, owner: 'peer'});
        try {
            globalThis.Date = class extends RealDate {
                constructor(...args) { super(...(args.length ? args : [clock])) }
                static now() { return clock }
            };
            MemoryService.backfillMiniSummaries = controls => originalBackfill.call(MemoryService, {...controls, limit: 2, freshReserve: 2, maxRunMs: bound * 2,
                buildMiniSummary: async () => {
                    expect((await contender()).status).toBe('held');
                    clock = start + bound + 1;
                    return 'committed';
                }});
            const outcome = await withHeavyMaintenanceLease(async acquisition => {
                return runMemorySummaryTask(null, acquisition);
            }, {...options, owner: 'backfill'});
            expect(outcome.result).toMatchObject({yielded: true, processed: 1, updated: 1, unprocessed: 1});
            expect((await contender()).result).toBe('peer-ran');

            parent = await acquireHeavyMaintenanceLease({...options, owner: 'parent', token: 'parent-token'});
            process.env.NEO_HEAVY_MAINTENANCE_LEASE_INHERITED_TOKEN = 'parent-token';
            const child = await withHeavyMaintenanceLease(acquisition => runMemorySummaryTask(null, acquisition), {...options, owner: 'child'});
            expect(child).toMatchObject({status: 'inherited', result: {yielded: true, processed: 0, unprocessed: 1}});
            delete process.env.NEO_HEAVY_MAINTENANCE_LEASE_INHERITED_TOKEN;
            expect((await contender()).status).toBe('held');
            expect((await inspectHeavyMaintenanceLease(options)).lease.token).toBe('parent-token');
            await releaseHeavyMaintenanceLease({...options, token: parent.lease.token});
            parent = null;
            expect((await contender()).result).toBe('peer-ran');
            globalThis.Date = RealDate;
            MemoryService.backfillMiniSummaries = originalBackfill;
            expect((await MemoryService.backfillMiniSummaries({limit: 2, freshReserve: 2, buildMiniSummary: async () => 'resumed'})).updated).toBe(1);
        } finally {
            globalThis.Date = RealDate;
            MemoryService.backfillMiniSummaries = originalBackfill;
            if (parent) await releaseHeavyMaintenanceLease({...options, token: parent.lease.token});
            if (originalToken === undefined) delete process.env.NEO_HEAVY_MAINTENANCE_LEASE_INHERITED_TOKEN;
            else process.env.NEO_HEAVY_MAINTENANCE_LEASE_INHERITED_TOKEN = originalToken;
            for (const id of ids) {
                GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(id);
                GraphService.db.nodes.remove(id);
                memStore.delete(id);
            }
            await rm(dir, {recursive: true, force: true});
        }
    });

    test('reconciliation lease yield reports unprocessed candidates and resumes', async () => {
        const ctx = {userId: 'yield-tenant', agentIdentityNodeId: '@yield-agent'}, ids = ['yield-repair-a', 'yield-repair-b'];
        for (const id of ids) {
            GraphService.upsertNode({id, type: 'AGENT_MEMORY', name: id, properties: {
                userId: ctx.userId, agentIdentity: ctx.agentIdentityNodeId, archivedAt: '2026-01-01', archivedReason: 'no-content'
            }});
            memStore.set(id, {userId: ctx.userId, agentIdentity: ctx.agentIdentityNodeId, prompt: id});
        }
        try {
            const invoke  = shouldYield => RequestContextService.run(ctx, () => MemoryService.reconcileNoContentArchives({ids, apply: true, shouldYield}));
            const expired = await invoke(() => true);
            expect(expired).toMatchObject({yielded: true, restored: 0, unprocessed: 2});
            let   votes   = 0;
            const partial = await invoke(() => ++votes > 2);
            expect(partial).toMatchObject({yielded: true, restored: 1, unprocessed: 1});
            expect((await invoke(() => false)).restored).toBe(1);
        } finally {
            for (const id of ids) {
                GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(id);
                GraphService.db.nodes.remove(id);
                memStore.delete(id);
            }
        }
    });

    test('backfillMiniSummaries bounds a run by maxRunMs and defers the remainder to the next sweep', async () => {
        // Seed 3 pending rows with the highest timestamps so they sort first under the
        // (timestamp DESC, id DESC) scan and are exactly the rows this limited fetch returns.
        const ids = ['budget-row-a', 'budget-row-b', 'budget-row-c'];
        ids.forEach((id, i) => {
            memStore.set(id, {prompt: `p-${id}`, response: `r-${id}`});
            GraphService.upsertNode({
                id, type: 'AGENT_MEMORY', name: `Memory: ${id}`, description: id, semanticVectorId: id,
                properties: {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'budget', timestamp: `2099-12-31T23:59:5${2 - i}.000Z`}
            });
        });

        // Clock seam advanced by each summarize call: the first row runs while elapsed (0) is under the
        // 100ms budget; that one call pushes elapsed to 1000ms, so the next iteration exits the loop.
        let   fakeNow = 0;
        const calls   = [];
        const result  = await MemoryService.backfillMiniSummaries({
            limit           : 3,
            maxRunMs        : 100,
            now             : () => fakeNow,
            buildMiniSummary: async ({prompt}) => {
                calls.push(prompt);
                fakeNow += 1000;
                return `summary:${prompt}`;
            }
        });

        // Exactly one row processed before the budget bounded the run; the rest deferred to a later sweep.
        expect(result.runBudgetHit).toBe(true);
        expect(result.processed).toBe(1);
        expect(result.updated).toBe(1);
        expect(calls.length).toBe(1);

        // The two unprocessed rows retain no miniSummary, so a subsequent sweep drains them.
        const summarized = ids.filter(id => {
            const seeded = GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(id);
            return JSON.parse(seeded.data).properties.miniSummary !== undefined;
        });
        expect(summarized.length).toBe(1);
    });

    test('#13638: backfillMiniSummaries splits the batch across fresh + aged ends so the tail converges', async () => {
        // A newest-only (LIFO) fetch starves the aged tail forever. The split takes BOTH ends:
        // freshReserve newest + the remainder oldest. Extreme timestamps make the picks unambiguous
        // against rows left pending by sibling serial tests; the MIDDLE row proves the window is the
        // two ENDS, not a contiguous newest slice.
        const seedRow = (id, ts) => {
            memStore.set(id, {prompt: `p-${id}`, response: `r-${id}`});
            GraphService.upsertNode({
                id, type: 'AGENT_MEMORY', name: id, description: id, semanticVectorId: id,
                properties: {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'split', timestamp: ts}
            });
        };
        seedRow('split-aged',   '2000-01-01T00:00:00.000Z');  // oldest globally → the aged-drain pick
        seedRow('split-middle', '2050-01-01T00:00:00.000Z');  // neither end → left for a later sweep
        seedRow('split-fresh',  '2100-01-01T00:00:00.000Z');  // newest globally → the fresh-reserve pick

        const calls  = [];
        const result = await MemoryService.backfillMiniSummaries({
            limit           : 2, freshReserve: 1,
            buildMiniSummary: async ({prompt}) => { calls.push(prompt); return `summary:${prompt}`; }
        });

        // Both ends summarized in one run; the middle row deliberately untouched.
        expect(result.updated).toBe(2);
        expect(calls.sort()).toEqual(['p-split-aged', 'p-split-fresh']);

        const mid = JSON.parse(GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get('split-middle').data);
        expect(mid.properties.miniSummary).toBeUndefined();
    });

    test('#13566/#13638: backfillMiniSummaries skips rows already archived as un-summarizable', async () => {
        // An archived row keeps miniSummary:NULL; the fetch must exclude it (the scheduler + count
        // already do) so the aged drain does not burn budget re-archiving. Seed it as the NEWEST row,
        // so a green test proves the filter rather than ordering luck.
        memStore.set('arch-live', {prompt: 'live prompt', response: 'live response'});
        GraphService.upsertNode({
            id              : 'arch-archived', type: 'AGENT_MEMORY', name: 'arch-archived', description: 'archived',
            semanticVectorId: 'arch-archived',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'arch',
                         timestamp: '2103-01-01T00:00:00.000Z', archivedAt: '2103-01-02T00:00:00.000Z'}
        });
        GraphService.upsertNode({
            id              : 'arch-live', type: 'AGENT_MEMORY', name: 'arch-live', description: 'live',
            semanticVectorId: 'arch-live',
            properties      : {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'arch',
                         timestamp: '2102-01-01T00:00:00.000Z'}
        });

        const calls = [];
        await MemoryService.backfillMiniSummaries({
            limit           : 1, freshReserve: 1,
            buildMiniSummary: async ({prompt}) => { calls.push(prompt); return `summary:${prompt}`; }
        });

        // The archived row is the newest, yet excluded by the fetch filter; only the live row runs.
        expect(calls).toEqual(['live prompt']);
    });
    test('explicit public sharing admits peer and same-identity foreign-tenant rows (summary and team full) without changing recovery', async () => {
        const identity = '@sharing-recovery-741', peerIdentity = '@sharing-peer-741';
        const secret   = 'FOREIGN-THOUGHT-741', peerSameTenantSecret = 'PEER-SAME-TENANT-THOUGHT-741';
        const seed     = (id, agentIdentity, userId, timestamp, thought) => {
            memStore.set(id, {prompt: `public prompt ${id}`, response: `public response ${id}`, thought});
            GraphService.upsertNode({id, type: 'AGENT_MEMORY', name: id, description: id, semanticVectorId: id,
                properties: {agentIdentity, userId, sessionId: 'sharing-recovery-741', timestamp, miniSummary: id}});
        };
        seed('sharing-own-741', identity, 'sharing-caller', '2031-01-01T00:00:00.000Z', 'OWN-THOUGHT-741');
        seed('sharing-foreign-741', identity, 'sharing-other', '2031-01-02T00:00:00.000Z', secret);
        seed('sharing-peer-same-tenant-741', peerIdentity, 'sharing-caller', '2031-01-01T00:00:00.000Z', peerSameTenantSecret);
        seed('sharing-peer-foreign-741', peerIdentity, 'sharing-other', '2031-01-02T00:00:00.000Z', secret);
        const read = options => RequestContextService.run({userId: 'sharing-caller', agentIdentityNodeId: identity}, () =>
            MemoryService.queryRecentTurns({agentIdentity: identity, limit: 10, ...options}));
        const recovery = await read({});
        expect(recovery.turns.map(turn => turn.id)).toEqual(['sharing-own-741']);
        const ownFullPublic = await read({detail: 'full'});
        expect(ownFullPublic.turns.map(turn => turn.id)).toEqual(['sharing-own-741']);
        expect(ownFullPublic.memorySharing).toBeUndefined();
        expect(ownFullPublic.turns[0]).toMatchObject({
            id      : 'sharing-own-741',
            prompt  : 'public prompt sharing-own-741',
            response: 'public response sharing-own-741'
        });
        expect('decisionContext' in ownFullPublic.turns[0]).toBe(false);
        expect('thought' in ownFullPublic.turns[0]).toBe(false);
        const ownPrivate = await read({detail: 'full', projection: 'private'});
        expect(ownPrivate.turns.map(turn => turn.id)).toEqual(['sharing-own-741']);
        expect(ownPrivate.turns[0].decisionContext).toBe('OWN-THOUGHT-741');
        expect('thought' in ownPrivate.turns[0]).toBe(false);
        expect(JSON.stringify(ownPrivate)).not.toContain(secret);
        const shared = await read({memorySharing: 'team'});
        expect(shared.turns.map(turn => turn.id)).toEqual(['sharing-foreign-741', 'sharing-own-741']);
        expect(shared.memorySharing).toEqual({policy: 'team', clamped: false});
        expect(JSON.stringify(shared)).not.toContain(secret);
        expect(shared.turns.every(turn => turn.prompt === undefined && turn.response === undefined && turn.decisionContext === undefined && turn.thought === undefined)).toBe(true);
        // Explicit team + detail:'full' uses the public projection default, hydrating distinct prompt and response
        // across foreign-tenant rows (including same-identity foreign row sharing-foreign-741) while omitting decisionContext.
        const sharedFull = await read({memorySharing: 'team', detail: 'full'});
        expect(sharedFull.turns.map(turn => turn.id)).toEqual(['sharing-foreign-741', 'sharing-own-741']);
        expect(sharedFull.memorySharing).toEqual({policy: 'team', clamped: false});
        expect(sharedFull.turns[0]).toMatchObject({
            id      : 'sharing-foreign-741',
            prompt  : 'public prompt sharing-foreign-741',
            response: 'public response sharing-foreign-741'
        });
        expect(sharedFull.turns[1]).toMatchObject({
            id      : 'sharing-own-741',
            prompt  : 'public prompt sharing-own-741',
            response: 'public response sharing-own-741'
        });
        expect(sharedFull.turns.every(turn => !('decisionContext' in turn) && !('thought' in turn))).toBe(true);
        expect(JSON.stringify(sharedFull)).not.toContain(secret);
        expect(JSON.stringify(sharedFull)).not.toContain('OWN-THOUGHT-741');
        // Peer cross-tenant + same-tenant Chroma hydration under explicit team + detail:'full'.
        const peerSharedFull = await read({agentIdentity: peerIdentity, memorySharing: 'team', detail: 'full'});
        expect(peerSharedFull.turns.map(turn => turn.id)).toEqual(['sharing-peer-foreign-741', 'sharing-peer-same-tenant-741']);
        expect(peerSharedFull.memorySharing).toEqual({policy: 'team', clamped: false});
        expect(peerSharedFull.turns[0]).toMatchObject({
            id      : 'sharing-peer-foreign-741',
            prompt  : 'public prompt sharing-peer-foreign-741',
            response: 'public response sharing-peer-foreign-741'
        });
        expect(peerSharedFull.turns[1]).toMatchObject({
            id      : 'sharing-peer-same-tenant-741',
            prompt  : 'public prompt sharing-peer-same-tenant-741',
            response: 'public response sharing-peer-same-tenant-741'
        });
        expect(peerSharedFull.turns.every(turn => !('decisionContext' in turn) && !('thought' in turn))).toBe(true);
        expect(JSON.stringify(peerSharedFull)).not.toContain(secret);
        expect(JSON.stringify(peerSharedFull)).not.toContain(peerSameTenantSecret);
        // Omitted sharing with detail:'full' on a peer does NOT trigger implicitTeam (retains private tenant scope),
        // and projection:'private' on a same-tenant peer row clamps effectiveProjection to 'public' rather than throwing.
        const peerOmittedFull = await read({agentIdentity: peerIdentity, detail: 'full', projection: 'private'});
        expect(peerOmittedFull.turns.map(turn => turn.id)).toEqual(['sharing-peer-same-tenant-741']);
        expect(peerOmittedFull.memorySharing).toBeUndefined();
        expect(peerOmittedFull.turns[0]).toMatchObject({
            id      : 'sharing-peer-same-tenant-741',
            prompt  : 'public prompt sharing-peer-same-tenant-741',
            response: 'public response sharing-peer-same-tenant-741'
        });
        expect('decisionContext' in peerOmittedFull.turns[0]).toBe(false);
        expect('thought' in peerOmittedFull.turns[0]).toBe(false);
        expect(JSON.stringify(peerOmittedFull)).not.toContain(peerSameTenantSecret);
    });

    test('another identity\'s summaries follow the deployment default; an empty owner-scoped page carries a hint, never a scope refusal (#1019)', async () => {
        const id   = 'hint-peer-1019', sharedId = 'hint-tenant-mate-1019', identity = '@hint-peer-1019';
        const seed = (nodeId, agentIdentity, userId) => GraphService.upsertNode({id: nodeId, type: 'AGENT_MEMORY', name: nodeId, description: nodeId,
            semanticVectorId: nodeId, properties: {agentIdentity, userId, sessionId: 'hint-1019', timestamp: '2032-01-01T00:00:00.000Z', miniSummary: nodeId}});
        seed(id, identity, 'hint-peer-tenant');
        seed(sharedId, '@hint-tenant-mate-1019', 'hint-caller-tenant');
        const read = options => RequestContextService.run({userId: 'hint-caller-tenant', agentIdentityNodeId: '@hint-caller-1019'}, () =>
            MemoryService.queryRecentTurns({limit: 5, ...options}));
        try {
            // No policy given: the public-summary read follows the deployment's default (team in this suite).
            const foreignDefault = await read({agentIdentity: identity});
            expect(foreignDefault.turns.map(turn => turn.id)).toEqual([id]);
            expect(foreignDefault.memorySharing).toEqual({policy: 'team', clamped: false});
            expect(foreignDefault.hint).toBeUndefined();

            // Implicit team stays summary-only: omitted sharing with detail:'full' retains private tenant scope.
            const foreignImplicitFull = await read({agentIdentity: identity, detail: 'full'});
            expect(foreignImplicitFull.count).toBe(0);
            expect(foreignImplicitFull.memorySharing).toBeUndefined();
            expect(foreignImplicitFull.hint).toContain('private reads only rows owned by this caller;');
            expect(foreignImplicitFull.hint).toContain("memorySharing 'team'");

            const foreignPrivate = await read({agentIdentity: identity, memorySharing: 'private'});
            expect(foreignPrivate.count).toBe(0);
            expect(foreignPrivate.scope).toBeUndefined();
            expect(foreignPrivate.hint).toContain('private reads only rows owned by this caller;');
            expect(foreignPrivate.hint).toContain("memorySharing 'team'");

            const foreignLegacy = await read({agentIdentity: identity, memorySharing: 'legacy'});
            expect(foreignLegacy.count).toBe(0);
            expect(foreignLegacy.hint).toContain('legacy reads only rows owned by this caller, shared or untagged;');

            const foreignTeam = await read({agentIdentity: identity, memorySharing: 'team'});
            expect(foreignTeam.turns.map(turn => turn.id)).toEqual([id]);
            expect(foreignTeam.hint).toBeUndefined();

            // A tenant-mate's rows share the caller's userId, so the private page is real and needs no hint.
            const tenantMate = await read({agentIdentity: '@hint-tenant-mate-1019', memorySharing: 'private'});
            expect(tenantMate.turns.map(turn => turn.id)).toEqual([sharedId]);
            expect(tenantMate.hint).toBeUndefined();

            const own = await read({});
            expect(own.count).toBe(0);
            expect(own.hint).toBeUndefined();
        } finally {
            for (const nodeId of [id, sharedId]) GraphService.db.storage.db.prepare('DELETE FROM Nodes WHERE id = ?').run(nodeId);
        }
    });

    test('a widened private projection or legacy full-detail request refuses before SQL, WAL or content reads', async () => {
        const sqlite      = GraphService.db.storage.db, prepare = sqlite.prepare;
        const pending     = MemoryService._readPendingWalRecencyRows, hydrate = MemoryService._hydrateRecentTurnSummaries;
        const hydrateFull = MemoryService._hydrateRecentTurnContent;
        const calls       = {sql: 0, wal: 0, content: 0};
        sqlite.prepare = function(...args) { calls.sql++; return prepare.apply(this, args) };
        MemoryService._readPendingWalRecencyRows  = async () => { calls.wal++; return [] };
        MemoryService._hydrateRecentTurnSummaries = async () => { calls.content++; return [] };
        MemoryService._hydrateRecentTurnContent   = async () => { calls.content++; return [] };
        try {
            const refusedRequests = [
                {agentIdentity: '@sharing-peer',   memorySharing: 'team',   projection: 'private'},
                {agentIdentity: '@sharing-peer',   memorySharing: 'team',   detail: 'full', projection: 'private'},
                {agentIdentity: '@sharing-caller', memorySharing: 'team',   projection: 'private'},
                {agentIdentity: '@sharing-caller', memorySharing: 'team',   detail: 'full', projection: 'private'},
                {agentIdentity: '@sharing-peer',   memorySharing: 'legacy', detail: 'full'},
                {agentIdentity: '@sharing-peer',   memorySharing: 'legacy', projection: 'private'},
                {agentIdentity: '@sharing-peer',   memorySharing: 'legacy', detail: 'full', projection: 'private'}
            ];
            for (const options of refusedRequests) {
                const result = await RequestContextService.run({userId: 'sharing-caller', agentIdentityNodeId: '@sharing-caller'}, () =>
                    MemoryService.queryRecentTurns(options));
                expect(result).toMatchObject({code: 'RECENT_TURNS_ERROR'});
                expect(result.message).toContain('public summaries');
            }
            expect(calls).toEqual({sql: 0, wal: 0, content: 0});
        } finally {
            sqlite.prepare = prepare;
            MemoryService._readPendingWalRecencyRows  = pending;
            MemoryService._hydrateRecentTurnSummaries = hydrate;
            MemoryService._hydrateRecentTurnContent   = hydrateFull;
        }
    });

    test('legacy ownership is filtered before graph pagination, including shared and untagged rows', async () => {
        const {SHARED_USER_ID} = await import('../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs');
        const identity         = '@sharing-legacy-741';
        const seed             = (id, userId, day) => GraphService.upsertNode({
            id, type: 'AGENT_MEMORY', name: id, description: id, semanticVectorId: id,
            properties: {agentIdentity: identity, ...(userId === undefined ? {} : {userId}), sessionId: 'sharing-legacy-741',
                timestamp: '2032-01-0'+day+'T00:00:00.000Z', miniSummary: id}
        });
        seed('legacy-denied-741', 'other', 4);
        seed('legacy-shared-741', SHARED_USER_ID, 3);
        seed('legacy-own-741', 'sharing-caller', 2);
        seed('legacy-untagged-741', undefined, 1);
        const read = before => RequestContextService.run({userId: 'sharing-caller', agentIdentityNodeId: '@sharing-caller'}, () =>
            MemoryService.queryRecentTurns({agentIdentity: identity, memorySharing: 'legacy', limit: 1, before}));
        const first = await read();
        expect(first.turns.map(turn => turn.id)).toEqual(['legacy-shared-741']);
        const second = await read(first.nextCursor);
        expect(second.turns.map(turn => turn.id)).toEqual(['legacy-own-741']);
        const third = await read(second.nextCursor);
        expect(third.turns.map(turn => turn.id)).toEqual(['legacy-untagged-741']);
        expect((await read(third.nextCursor)).count).toBe(0);
    });

    test('the registered schema admits explicit sharing while omitted input retains the recovery default', async () => {
        const {fileURLToPath}          = await import('node:url');
        const {makeSafe, safeLoadYaml} = await import('../../../../../../ai/services/shared/serviceProxy.mjs');
        const spec                     = safeLoadYaml(fileURLToPath(new URL('../../../../../../ai/mcp/server/memory-core/openapi.yaml', import.meta.url)));
        const parameter                = spec.paths['/memories/recent'].get.parameters.find(entry => entry.name === 'memorySharing');
        expect(parameter.schema.enum).toEqual(['private', 'team', 'legacy']);
        expect(parameter.schema.default).toBeUndefined();
        GraphService.upsertNode({id: 'operation-foreign-741', type: 'AGENT_MEMORY', name: 'operation', description: 'operation',
            semanticVectorId: 'operation-foreign-741', properties: {agentIdentity: '@operation-peer-741', userId: 'operation-other',
                sessionId: 'operation-741', timestamp: '2037-01-01T00:00:00.000Z', miniSummary: 'operation public summary'}});
        const operation = makeSafe(MemoryService, spec);
        const result    = await RequestContextService.run({userId: 'sharing-caller', agentIdentityNodeId: '@sharing-caller'}, () =>
            operation.queryRecentTurns({agentIdentity: '@operation-peer-741', memorySharing: 'team'}));
        expect(result.turns.some(turn => turn.id === 'operation-foreign-741')).toBe(true);
        expect(result.memorySharing).toEqual({policy: 'team', clamped: false});
    });

    test('configured private and legacy policies clamp explicit sharing across graph and real pending WAL before the page bound', async () => {
        test.setTimeout(60_000);
        const probe = async () => {
            const config                                   = (await import('./ai/mcp/server/memory-core/config.template.mjs')).default;
            const {default: Context, SHARED_USER_ID}       = await import('./ai/mcp/server/shared/services/RequestContextService.mjs');
            const Graph                                    = (await import('./ai/services/memory-core/GraphService.mjs')).default;
            const Memory                                   = (await import('./ai/services/memory-core/MemoryService.mjs')).default;
            const Storage                                  = (await import('./ai/services/memory-core/managers/StorageRouter.mjs')).default;
            const Lifecycle                                = (await import('./ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
            const {appendWalMemory, readPendingWalRecords} = await import('./ai/services/memory-core/helpers/memoryWalStore.mjs');
            Storage.getMemoryCollection = async () => ({get: async () => ({ids: [], metadatas: []})});
            await Lifecycle.initAsync();
            const identity  = '@policy-subject-741', caller = 'policy-caller-741';
            const graphRows = [
                ['graph-own', caller, 1], ['graph-shared', SHARED_USER_ID, 2],
                ['graph-untagged', undefined, 3], ['graph-blank', '', 4],
                ['graph-false', false, 5], ['graph-zero', 0, 6],
                ['graph-foreign', 'foreign-741', 14], ['graph-alias', '@' + SHARED_USER_ID, 15]
            ];
            for (const [id, userId, second] of graphRows) Graph.upsertNode({
                id, type: 'AGENT_MEMORY', name: id, description: id, semanticVectorId: id,
                properties: {agentIdentity: identity, ...(userId === undefined ? {} : {userId}),
                    sessionId: 'policy-741', timestamp: new Date(Date.UTC(2034, 0, 1, 0, 0, second)).toISOString(), miniSummary: id}
            });
            const walRows = [
                ['wal-own', caller, 7], ['wal-shared', SHARED_USER_ID, 8],
                ['wal-untagged', undefined, 9], ['wal-blank', '', 10],
                ['wal-false', false, 11], ['wal-zero', 0, 12],
                ['wal-foreign', 'foreign-741', 16], ['wal-alias', '@' + SHARED_USER_ID, 17]
            ];
            for (const [id, userId, second] of walRows) {
                const timestamp = Date.UTC(2034, 0, 1, 0, 0, second);
                await appendWalMemory({id, timestamp, graphProjectionVersion: 1, document: id,
                    metadata: {agentIdentity: identity, ...(userId === undefined ? {} : {userId}),
                        sessionId: 'policy-741', timestamp, miniSummary: id, prompt: 'public', response: 'public',
                        thought  : 'POLICY-PRIVATE-CANARY-741'}}, {dir: config.memoryWal.dir, planeId: config.plane.id});
            }
            const read = options => Context.run({userId: caller, agentIdentityNodeId: '@policy-caller-741'}, () =>
                Memory.queryRecentTurns({agentIdentity: identity, limit: 30, ...options}));
            const recovery    = await read({});
            const clamped     = await read({memorySharing: 'team'});
            const clampedFull = await read({memorySharing: 'team', detail: 'full'});
            const first       = await read({memorySharing: 'team', limit: 1});
            const narrowed    = await read({memorySharing: 'private'});
            const pending     = await readPendingWalRecords({dir: config.memoryWal.dir, markerType: 'graph'});
            console.log(JSON.stringify({configuredPolicy: config.memorySharing.defaultPolicy, graph: config.storagePaths.graph,
                walCount: pending.length, aliasStored: pending.find(row => row.id === 'wal-alias').metadata.userId,
                recovery, clamped, clampedFull, first, narrowed}));
        };
        const own    = ['wal-own', 'graph-own'];
        const legacy = ['wal-zero', 'wal-false', 'wal-blank', 'wal-untagged', 'wal-shared', 'wal-own',
            'graph-zero', 'graph-false', 'graph-blank', 'graph-untagged', 'graph-shared', 'graph-own'];
        for (const policy of ['private', 'legacy']) {
            const result   = await runIsolatedRecencySharingProbe(policy, probe);
            const expected = policy === 'private' ? own : legacy;
            expect(result).toMatchObject({configuredPolicy: policy, graph: ':memory:', walCount: 8});
            const {SHARED_USER_ID} = await import('../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs');
            expect(result.aliasStored).toBe('@' + SHARED_USER_ID);
            expect(result.recovery.turns.map(turn => turn.id)).toEqual(own);
            expect(result.recovery.memorySharing).toBeUndefined();
            expect(result.clamped.memorySharing).toEqual({policy, clamped: true});
            expect(result.clamped.turns.map(turn => turn.id)).toEqual(expected);
            expect(result.clamped.turns.filter(turn => turn.projectionPending).map(turn => turn.id))
                .toEqual(expected.filter(id => id.startsWith('wal-')));
            if (policy === 'legacy') {
                // A requested team read clamped to legacy must remain summary-only and refuse detail:'full'.
                expect(result.clampedFull).toMatchObject({code: 'RECENT_TURNS_ERROR'});
                expect(result.clampedFull.message).toContain('public summaries');
            } else {
                expect(result.clampedFull.memorySharing).toEqual({policy: 'private', clamped: true});
                expect(result.clampedFull.turns.map(turn => turn.id)).toEqual(own);
                expect(result.clampedFull.turns.every(turn => !('decisionContext' in turn) && !('thought' in turn))).toBe(true);
            }
            expect(result.first.turns.map(turn => turn.id)).toEqual([expected[0]]);
            expect(result.narrowed.turns.map(turn => turn.id)).toEqual(own);
            expect(result.narrowed.memorySharing).toEqual({policy: 'private', clamped: false});
            expect(JSON.stringify(result)).not.toContain('POLICY-PRIVATE-CANARY-741');
        }
    });

    test('explicit shared recency takes the newest real pending WAL before bounding, serves public summary/full WAL content, and fails closed without a tenant', async () => {
        const identity = '@sharing-wal-741', secret = 'WAL-PRIVATE-CANARY-741';
        expect(path.isAbsolute(testWalDir)).toBe(true);
        expect(testWalDir.startsWith(os.tmpdir())).toBe(true);
        GraphService.upsertNode({id: 'sharing-wal-graph', type: 'AGENT_MEMORY', name: 'graph', description: 'graph',
            semanticVectorId: 'sharing-wal-graph', properties: {agentIdentity: identity, userId: 'wal-foreign-741',
                sessionId: 'sharing-wal-741', timestamp: '2035-01-01T00:00:00.000Z', miniSummary: 'older graph summary'}});
        for (const index of [1, 2, 3]) {
            const timestamp = Date.UTC(2035, 0, 1, 0, 0, index);
            await appendWalMemory({id: 'sharing-wal-' + index, timestamp, graphProjectionVersion: 1,
                document: 'stored document includes ' + secret,
                metadata: {agentIdentity: identity, userId: 'wal-foreign-741', sessionId: 'sharing-wal-741', timestamp,
                    prompt: 'public wal prompt ' + index, response: 'public wal response ' + index, thought: secret}},
            {dir: testWalDir, planeId: testPlaneId});
        }
        const pending = await readPendingWalRecords({dir: testWalDir, markerType: 'graph'});
        expect(pending.filter(row => row.metadata.agentIdentity === identity).map(row => row.id))
            .toEqual(['sharing-wal-1', 'sharing-wal-2', 'sharing-wal-3']);
        expect(pending.find(row => row.id === 'sharing-wal-3').metadata.thought).toBe(secret);
        const result = await RequestContextService.run({userId: 'wal-caller-741', agentIdentityNodeId: '@wal-caller-741'}, () =>
            MemoryService.queryRecentTurns({agentIdentity: identity, memorySharing: 'team', limit: 2}));
        expect(result.turns.map(turn => turn.id)).toEqual(['sharing-wal-3', 'sharing-wal-2']);
        expect(result.turns.every(turn => turn.projectionPending && turn.summaryFallback)).toBe(true);
        expect(result.turns[0].summary).toContain('public wal prompt 3');
        expect(result.turns[0].summary).toContain('public wal response 3');
        expect(result.turns[0]).not.toHaveProperty('prompt');
        expect(result.turns[0]).not.toHaveProperty('response');
        expect(result.turns[0]).not.toHaveProperty('decisionContext');
        expect(result.turns[0]).not.toHaveProperty('thought');
        expect(JSON.stringify(result)).not.toContain(secret);
        const second = await RequestContextService.run({userId: 'wal-caller-741', agentIdentityNodeId: '@wal-caller-741'}, () =>
            MemoryService.queryRecentTurns({agentIdentity: identity, memorySharing: 'team', limit: 2, before: result.nextCursor}));
        expect(second.turns.map(turn => turn.id)).toEqual(['sharing-wal-1', 'sharing-wal-graph']);
        // Full public hydration under effective team sharing reads distinct prompt + response from the pending WAL
        // overlay while omitting private decisionContext, and reports null prompt/response when a graph row has no Chroma/WAL record.
        const fullFirst = await RequestContextService.run({userId: 'wal-caller-741', agentIdentityNodeId: '@wal-caller-741'}, () =>
            MemoryService.queryRecentTurns({agentIdentity: identity, memorySharing: 'team', detail: 'full', limit: 2}));
        expect(fullFirst.turns.map(turn => turn.id)).toEqual(['sharing-wal-3', 'sharing-wal-2']);
        expect(fullFirst.memorySharing).toEqual({policy: 'team', clamped: false});
        expect(fullFirst.turns[0]).toMatchObject({
            id               : 'sharing-wal-3',
            projectionPending: true,
            prompt           : 'public wal prompt 3',
            response         : 'public wal response 3'
        });
        expect(fullFirst.turns[1]).toMatchObject({
            id               : 'sharing-wal-2',
            projectionPending: true,
            prompt           : 'public wal prompt 2',
            response         : 'public wal response 2'
        });
        expect(fullFirst.turns.every(turn => !('decisionContext' in turn) && !('thought' in turn))).toBe(true);
        expect(JSON.stringify(fullFirst)).not.toContain(secret);
        const fullSecond = await RequestContextService.run({userId: 'wal-caller-741', agentIdentityNodeId: '@wal-caller-741'}, () =>
            MemoryService.queryRecentTurns({agentIdentity: identity, memorySharing: 'team', detail: 'full', limit: 2, before: fullFirst.nextCursor}));
        expect(fullSecond.turns.map(turn => turn.id)).toEqual(['sharing-wal-1', 'sharing-wal-graph']);
        expect(fullSecond.turns[0]).toMatchObject({
            id               : 'sharing-wal-1',
            projectionPending: true,
            prompt           : 'public wal prompt 1',
            response         : 'public wal response 1'
        });
        expect(fullSecond.turns[1]).toMatchObject({
            id               : 'sharing-wal-graph',
            projectionPending: false,
            miniSummary      : 'older graph summary',
            prompt           : null,
            response         : null
        });
        expect(fullSecond.turns.every(turn => !('decisionContext' in turn) && !('thought' in turn))).toBe(true);
        expect(JSON.stringify(fullSecond)).not.toContain(secret);
        const unbound = await MemoryService.queryRecentTurns({agentIdentity: identity, memorySharing: 'team', limit: 2});
        expect(unbound).toMatchObject({count: 0, turns: [], nextCursor: null, scope: 'fail-closed: no resolvable tenant'});
    });

    test('archived graph and real pending WAL rows and a pending identity tombstone stay outside explicit sharing', async () => {
        const identity = '@sharing-archive-741', archivedAt = '2036-01-04T00:00:00.000Z';
        const read     = agentIdentity => RequestContextService.run({userId: 'archive-caller-741', agentIdentityNodeId: '@archive-caller-741'}, () =>
            MemoryService.queryRecentTurns({agentIdentity, memorySharing: 'team', limit: 10}));
        for (const [id, timestamp, archived] of [
            ['sharing-archive-live', '2036-01-01T00:00:00.000Z', false],
            ['sharing-archive-graph', '2036-01-03T00:00:00.000Z', true]
        ]) GraphService.upsertNode({id, type: 'AGENT_MEMORY', name: id, description: id, semanticVectorId: id,
            properties: {agentIdentity: identity, userId: 'archive-foreign-741', sessionId: 'archive-741',
                timestamp, miniSummary: id, ...(archived ? {archivedAt} : {})}});
        const timestamp = Date.UTC(2036, 0, 4);
        await appendWalMemory({id: 'sharing-archive-wal', timestamp, graphProjectionVersion: 1, document: 'archived',
            metadata: {agentIdentity: identity, userId: 'archive-foreign-741', sessionId: 'archive-741', timestamp,
                miniSummary: 'archived WAL', archivedAt}}, {dir: testWalDir, planeId: testPlaneId});
        const pending = await readPendingWalRecords({dir: testWalDir, markerType: 'graph'});
        expect(pending.some(row => row.id === 'sharing-archive-wal')).toBe(true);
        expect((await read(identity)).turns.map(turn => turn.id)).toEqual(['sharing-archive-live']);
        const tombstoned = '@sharing-tombstone-741';
        await appendWalMemory({id: 'sharing-tombstone-wal', timestamp, graphProjectionVersion: 1, document: 'pending',
            metadata: {agentIdentity: tombstoned, userId: 'archive-foreign-741', sessionId: 'archive-741',
                timestamp, miniSummary: 'pending identity'}}, {dir: testWalDir, planeId: testPlaneId});
        expect((await read(tombstoned)).turns.map(turn => turn.id)).toEqual(['sharing-tombstone-wal']);
        GraphService.upsertGlobalNode({id: 'ARCHIVED_AGENT_IDENTITY:' + tombstoned, type: 'ARCHIVED_AGENT_IDENTITY',
            name: 'Archived identity', description: 'pending archive fixture', properties: {agentIdentity: tombstoned, archivedAt}});
        expect((await read(tombstoned)).turns).toEqual([]);
    });

    test('graph unavailability fails a shared read, explicit or implicit, while default recovery keeps its empty fallback', async () => {
        const db = GraphService.db;
        try {
            GraphService.db = null;
            const read = options => RequestContextService.run({userId: 'sharing-caller', agentIdentityNodeId: '@sharing-caller'}, () =>
                MemoryService.queryRecentTurns(options));
            expect(await read({})).toMatchObject({count: 0, turns: [], nextCursor: null});
            // Another identity's summaries are a shared read on this team deployment, with or without the parameter.
            for (const options of [{agentIdentity: '@sharing-peer', memorySharing: 'team'}, {agentIdentity: '@sharing-peer'}]) {
                const shared = await read(options);
                expect(shared).toMatchObject({code: 'RECENT_TURNS_ERROR'});
                expect(shared.message).toContain('unavailable');
            }
        } finally {
            GraphService.db = db;
        }
    });

    test('an unreadable WAL fails an explicit read instead of claiming an empty shared stream', async () => {
        const fs     = (await import('node:fs/promises')).default;
        const config = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        const dir    = config.memoryWal.dir, readdir = fs.readdir;
        GraphService.upsertNode({id: 'availability-own-741', type: 'AGENT_MEMORY', name: 'availability', description: 'availability',
            semanticVectorId: 'availability-own-741', properties: {agentIdentity: '@availability-wal-741', userId: 'sharing-caller',
                sessionId: 'availability-741', timestamp: '2038-01-01T00:00:00.000Z', miniSummary: 'available graph row'}});
        fs.readdir = async (...args) => {
            if (args[0] === dir) throw Object.assign(new Error('fixture WAL unreadable'), {code: 'EACCES'});
            return readdir.apply(fs, args);
        };
        try {
            const read = (agentIdentityNodeId, options) => RequestContextService.run({userId: 'sharing-caller', agentIdentityNodeId}, () =>
                MemoryService.queryRecentTurns({agentIdentity: '@availability-wal-741', ...options}));
            // Recovery (the caller's own identity) keeps its graph rows when the WAL is unreadable.
            const recovery = await read('@availability-wal-741', {});
            expect(recovery.turns.some(turn => turn.id === 'availability-own-741')).toBe(true);
            // A shared read, explicit or (for another identity on a team deployment) implicit, fails instead.
            for (const options of [{memorySharing: 'team'}, {}]) {
                const shared = await read('@sharing-caller', options);
                expect(shared).toMatchObject({code: 'RECENT_TURNS_ERROR'});
                expect(shared.message).toContain('WAL unreadable');
                expect(shared.turns).toBeUndefined();
            }
        } finally {
            fs.readdir = readdir;
        }
    });

    test('the Fleet recent-turns source keeps this method\'s returned outcomes apart: a tenant refusal, an empty team page and a failed read', async () => {
        const {createFleetRecentTurnsSource} = await import('../../../../../../ai/services/fleet/fleetRecentTurnsSource.mjs');

        const source = createFleetRecentTurnsSource({
            queryRecentTurns     : options => MemoryService.queryRecentTurns(options),
            resolveViewerIdentity: () => '@fleet-viewer'
        });
        const read  = () => source.readRecentTurns({agentIdentity: '@fleet-silent-seat'});
        const bound = () => RequestContextService.run({userId: 'fleet-viewer', agentIdentityNodeId: '@fleet-viewer'}, read);
        const db    = GraphService.db, warn = console.warn;
        console.warn = () => {};
        try {
            expect(await read()).toMatchObject({capability: {state: 'unavailable', reason: 'recent-turns-scope-refused',
                detail: 'fail-closed: no resolvable tenant'}, turns: [], memorySharing: null});
            expect(await bound()).toMatchObject({capability: {state: 'wired'}, turns: [], count: 0,
                memorySharing: {policy: 'team', clamped: false}});
            GraphService.db = null;
            const failed = await bound();
            expect(failed).toMatchObject({capability: {state: 'unavailable', reason: 'recent-turns-read-failed'}, turns: [], memorySharing: null});
            expect(failed.capability.detail).toContain('unavailable');
        } finally {
            GraphService.db = db;
            console.warn    = warn;
        }
    });

});
