import {setup} from '../../../../setup.mjs';

const appName = 'MemoryServicePreBriefSessionTest';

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
import Neo           from 'neo.mjs/src/Neo.mjs';
import * as core     from 'neo.mjs/src/core/_export.mjs';
import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';

import {appendWalEmbedMarker, appendWalMemory, appendWalGraphProjectionMarker} from '../../../../../../ai/services/memory-core/helpers/memoryWalStore.mjs';

void core;
void InstanceManager;

test.describe('Neo.ai.services.memory-core.MemoryService.preBriefSession selectors (#2840)', () => {
    test.describe.configure({mode: 'serial'});

    let MemoryService, GraphService, StorageRouter, RequestContextService, SystemLifecycleService, TextEmbeddingService;
    let originalGetSummaryCollection, originalGetMemoryCollection, originalEmbedText;
    let originalQueryRecentTurns, originalFetchMetadata;
    let testWalDir, testPlaneId;
    const memStore = new Map();
    // Fake summary documents keyed by vector id. The getSummaryCollection stub below HONORS the
    // service's actual tenant lookup filter (where.$or userId clauses), so owned/shared/foreign
    // summary visibility is provable through the real read path instead of always returning null.
    const summaryDocs = new Map();

    test.beforeAll(async () => {
        MemoryService         = (await import('../../../../../../ai/services/memory-core/MemoryService.mjs')).default;
        GraphService          = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        StorageRouter         = (await import('../../../../../../ai/services/memory-core/managers/StorageRouter.mjs')).default;
        RequestContextService = (await import('../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs')).default;
        SystemLifecycleService = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
        TextEmbeddingService  = (await import('../../../../../../ai/services/memory-core/TextEmbeddingService.mjs')).default;

        const config = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
        testWalDir  = config.memoryWal.dir;
        testPlaneId = config.plane.id;

        // Tenant-scoped summary hydration stays mocked: the plane brief must never need a live Chroma.
        // The fake honors the caller-supplied where filter exactly like the real collection, so a
        // service regression that drops the tenant clause leaks foreign documents and fails the
        // summary control test below.
        originalGetSummaryCollection = StorageRouter.getSummaryCollection;
        StorageRouter.getSummaryCollection = async () => ({
            get: async ({ids = [], where} = {}) => {
                const clauses = where?.$or ?? null;
                const admitted = id => {
                    const entry = summaryDocs.get(id);
                    if (!entry) return false;
                    if (!clauses) return true;
                    return clauses.some(clause => entry.metadata?.userId === clause.userId);
                };
                const found = ids.filter(admitted);
                return {
                    documents: found.map(id => summaryDocs.get(id).document),
                    metadatas: found.map(id => summaryDocs.get(id).metadata)
                };
            }
        });

        // Full-fidelity addMemory flow: fake content store + offline embedder (QueryRecentTurns.spec pattern).
        originalGetMemoryCollection = StorageRouter.getMemoryCollection;
        StorageRouter.getMemoryCollection = async () => ({
            add: async ({ids = [], metadatas = []} = {}) => { ids.forEach((id, i) => memStore.set(id, metadatas[i] || {})); },
            get: async ({ids = []} = {}) => {
                const found = ids.filter(id => memStore.has(id));
                return {ids: found, metadatas: found.map(id => memStore.get(id))};
            }
        });

        originalEmbedText             = TextEmbeddingService.embedText;
        TextEmbeddingService.embedText = async () => new Array(4096).fill(0.1);

        if (!SystemLifecycleService._initPromise) {
            await SystemLifecycleService.initAsync();
        } else {
            await SystemLifecycleService.ready();
        }

        if (!GraphService.db) {
            GraphService._initPromise = null;
            await GraphService.initAsync();
        }

        GraphService.upsertNode({id: '@agent-a', type: 'AgentIdentity', name: 'AgentA', properties: {}});
        GraphService.upsertNode({id: '@agent-b', type: 'AgentIdentity', name: 'AgentB', properties: {}});
    });

    test.afterAll(async () => {
        if (originalGetSummaryCollection) StorageRouter.getSummaryCollection = originalGetSummaryCollection;
        if (originalGetMemoryCollection)  StorageRouter.getMemoryCollection  = originalGetMemoryCollection;
        if (originalEmbedText)            TextEmbeddingService.embedText     = originalEmbedText;
        const {cleanupChromaManager} = await import('./util.mjs');
        await cleanupChromaManager();
    });

    /**
     * @summary Installs a synthetic tenant-scoped recency pool + facet metadata for selector-matrix tests.
     * @param {Object[]} turns Synthetic recency turns ({id, sessionId, timestamp, prompt, response, decisionContext}).
     * @param {Object} facetsById Map of id => metadata facet payload.
     * @param {Object} [options={}] Stub options.
     * @param {Boolean} [options.honorLimit=false] When true, the stub mimics the real queryRecentTurns
     * clamp (1..100) and newest-first page order instead of returning the whole pool.
     * @returns {Function} Restore function.
     */
    function stubRecencyPool(turns, facetsById = {}, {honorLimit = false} = {}) {
        originalQueryRecentTurns = MemoryService.queryRecentTurns;
        originalFetchMetadata    = MemoryService._fetchMemoryMetadataWithWalFallback;

        MemoryService.queryRecentTurns = async ({limit} = {}) => {
            let page = turns;

            if (honorLimit) {
                const clamped = Math.max(1, Math.min(Number(limit) || 20, 100));
                page = [...turns]
                    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)) || String(b.id).localeCompare(String(a.id)))
                    .slice(0, clamped);
            }

            return {
                _channelSeparation: 'stub',
                count             : page.length,
                turns             : page,
                nextCursor        : null
            };
        };
        MemoryService._fetchMemoryMetadataWithWalFallback = async ids => new Map(
            ids.map(id => [id, {
                prompt  : turns.find(turn => turn.id === id)?.prompt ?? null,
                response: turns.find(turn => turn.id === id)?.response ?? null,
                thought : turns.find(turn => turn.id === id)?.decisionContext ?? null,
                ...(facetsById[id] || {})
            }])
        );

        return () => {
            MemoryService.queryRecentTurns               = originalQueryRecentTurns;
            MemoryService._fetchMemoryMetadataWithWalFallback = originalFetchMetadata;
        };
    }

    test('legacy targetId calls keep the exact pre-existing result shape (target + context)', async () => {
        const targetId   = `brief-target-${process.pid}`;
        const neighborId = `brief-mem-${process.pid}`;

        GraphService.upsertNode({id: targetId, type: 'EPIC', name: 'Target Epic'});
        GraphService.upsertNode({id: neighborId, type: 'AGENT_MEMORY', name: 'Neighbor Mem', semanticVectorId: neighborId});
        GraphService.linkNodes(targetId, neighborId, 'RELATES_TO', 0.9);

        try {
            const brief = await MemoryService.preBriefSession({targetId, limit: 5});

            // 100% shape preservation: no new keys on legacy targetId-only calls.
            expect(Object.keys(brief).sort()).toEqual(['_channelSeparation', 'context', 'target']);
            expect(brief.target.id).toBe(targetId);
            expect(Array.isArray(brief.context)).toBe(true);
            expect(brief.context[0].id).toBe(neighborId);
        } finally {
            GraphService.db?.removeNode(neighborId);
            GraphService.db?.removeNode(targetId);
        }
    });

    test('an unknown targetId returns NODE_NOT_FOUND with or without selectors (selectors never mask it)', async () => {
        const plain = await MemoryService.preBriefSession({targetId: 'missing-node', limit: 5});
        expect(plain.code).toBe('NODE_NOT_FOUND');
        expect(plain.error).toContain('missing-node');

        const restore = stubRecencyPool([
            {id: 'pA', sessionId: 's1', timestamp: '2026-01-01T00:00:00.000Z', prompt: 'Orchid sync: touched src/model.mjs for #42', response: 'done', decisionContext: 'ctx'}
        ]);
        try {
            const mixed = await MemoryService.preBriefSession({targetId: 'missing-node', query: 'orchid', files: ['src/model.mjs'], ticket: '#42'});
            expect(mixed.code).toBe('NODE_NOT_FOUND');
            expect(mixed.turns).toBeUndefined();
        } finally {
            restore();
        }
    });

    test('targetId resolves before selector validation: an unknown target masks malformed selectors with NODE_NOT_FOUND', async () => {
        // Documented mixing rule: the graph lookup wins over selector validation, so a malformed
        // ticket can never mask an unknown target (round-1 code validated selectors first).
        const malformedTicket = await MemoryService.preBriefSession({targetId: 'missing-node', ticket: 'bad-ticket'});
        expect(malformedTicket.code).toBe('NODE_NOT_FOUND');
        expect(malformedTicket.error).toContain('missing-node');

        const malformedMixed = await MemoryService.preBriefSession({targetId: 'missing-node', query: 'orchid', ticket: 'junk'});
        expect(malformedMixed.code).toBe('NODE_NOT_FOUND');
    });

    test('a known targetId with a malformed ticket fails closed with INVALID_PARAMETERS after the target resolves', async () => {
        const targetId = `brief-b1-target-${process.pid}`;
        GraphService.upsertNode({id: targetId, type: 'EPIC', name: 'B1 Target'});

        try {
            // Documented decision: known target + malformed selector fails closed AFTER the graph
            // lookup succeeds — distinct from the unknown-target NODE_NOT_FOUND above.
            const brief = await MemoryService.preBriefSession({targetId, ticket: 'bad-ticket'});
            expect(brief.code).toBe('INVALID_PARAMETERS');

            const unknown = await MemoryService.preBriefSession({targetId: 'missing-node', ticket: 'bad-ticket'});
            expect(unknown.code).toBe('NODE_NOT_FOUND');
        } finally {
            GraphService.db?.removeNode(targetId);
        }
    });

    test('selector-only calls pin the project-local ticket + normalized file matrix against the corpus origin', async () => {
        // Plane project identity derives from the corpus graph origin (neomjs/neo).
        const pool = [
            {id: 'pA', sessionId: 's1', timestamp: '2026-01-01T00:00:01.000Z', prompt: 'Orchid sync: touched src/model.mjs for #42', response: 'rA', decisionContext: 'cA'},
            {id: 'pC', sessionId: 's1', timestamp: '2026-01-01T00:00:02.000Z', prompt: 'Orchid sync: touched src/model.mjs for other/repo#42', response: 'rC', decisionContext: 'cC'},
            {id: 'pD', sessionId: 's1', timestamp: '2026-01-01T00:00:03.000Z', prompt: 'Orchid sync: touched src/model.mjs for neomjs/neo#42', response: 'rD', decisionContext: 'cD'},
            {id: 'pE', sessionId: 's1', timestamp: '2026-01-01T00:00:04.000Z', prompt: 'Orchid sync: touched src/model.mjs for #420', response: 'rE', decisionContext: 'cE'},
            {id: 'pF', sessionId: 's1', timestamp: '2026-01-01T00:00:05.000Z', prompt: 'Orchid sync: touched src/other.mjs for #42', response: 'rF', decisionContext: 'cF'},
            {id: 'pH', sessionId: 's1', timestamp: '2026-01-01T00:00:06.000Z', prompt: 'Orchid sync: shipped the model refactor for #42', response: 'rH', decisionContext: 'cH'}
        ];
        const facetsById = {
            pA: {decisions: ['use the model layer'], artifacts: []},
            pH: {artifacts: ['src/model.mjs'], failures: ['flaky embed']}
        };
        const restore = stubRecencyPool(pool, facetsById);

        try {
            const ids = brief => brief.turns.map(turn => turn.id).sort();

            // Headline conjunctive call: query AND files AND ticket.
            let brief = await MemoryService.preBriefSession({query: 'orchid', files: ['src/model.mjs'], ticket: '#42', limit: 50});
            expect(brief.error).toBeUndefined();
            expect(brief.mode).toBe('plane');
            expect(ids(brief)).toEqual(['pA', 'pD', 'pH']);
            expect(brief.count).toBe(3);
            expect(brief.retrievalMode).toBe('plane-recency');
            expect(brief.summaryFallback).toBe(true);
            // Aggregated structured facets from the matched turns.
            expect(brief.decisions).toContain('use the model layer');
            expect(brief.failures).toContain('flaky embed');
            expect(brief.artifacts).toContain('src/model.mjs');

            // files axis alone (structured artifact pH included; decoy pF excluded).
            expect(ids(await MemoryService.preBriefSession({files: ['src/model.mjs'], limit: 50}))).toEqual(['pA', 'pC', 'pD', 'pE', 'pH']);

            // ticket axis alone: bare local + local qualified admitted; foreign pC and #420 [not-ticket-ref: fixture example] pE excluded.
            expect(ids(await MemoryService.preBriefSession({ticket: '#42', limit: 50}))).toEqual(['pA', 'pD', 'pF', 'pH']);
            // Local qualified selector equals the bare local selector.
            expect(ids(await MemoryService.preBriefSession({ticket: 'neomjs/neo#42', limit: 50}))).toEqual(['pA', 'pD', 'pF', 'pH']);
            // Foreign qualified selector strictly matches nothing.
            brief = await MemoryService.preBriefSession({ticket: 'other/repo#42', limit: 50});
            expect(brief.count).toBe(0);
            expect(brief.turns).toEqual([]);
            // Exact number boundary.
            expect(ids(await MemoryService.preBriefSession({ticket: '#420', limit: 50}))).toEqual(['pE']);

            // query axis alone narrows to orchid turns.
            expect(ids(await MemoryService.preBriefSession({query: 'orchid', limit: 50}))).toEqual(['pA', 'pC', 'pD', 'pE', 'pF', 'pH']);
        } finally {
            restore();
        }
    });

    test('mixed targetId + selector calls preserve the legacy brief and enrich it with briefing fields', async () => {
        const targetId   = `brief-mixed-target-${process.pid}`;
        const neighborId = `brief-mixed-mem-${process.pid}`;

        GraphService.upsertNode({id: targetId, type: 'EPIC', name: 'Mixed Target'});
        GraphService.upsertNode({id: neighborId, type: 'AGENT_MEMORY', name: 'Mixed Neighbor', semanticVectorId: neighborId});
        GraphService.linkNodes(targetId, neighborId, 'RELATES_TO', 0.9);

        const restore = stubRecencyPool([
            {id: 'pA', sessionId: 's1', timestamp: '2026-01-01T00:00:01.000Z', prompt: 'Orchid sync: touched src/model.mjs for #42', response: 'rA', decisionContext: 'cA'}
        ]);

        try {
            const brief = await MemoryService.preBriefSession({
                targetId,
                query : 'orchid',
                files : ['src/model.mjs'],
                ticket: '#42',
                limit : 5
            });

            // Legacy fields preserved verbatim...
            expect(brief.target.id).toBe(targetId);
            expect(Array.isArray(brief.context)).toBe(true);
            expect(brief.context[0].id).toBe(neighborId);
            expect(brief._channelSeparation).toBeTruthy();
            // ...plus the selector-matched briefing fields (documented mixing rule).
            expect(brief.mode).toBe('plane');
            expect(brief.count).toBe(1);
            expect(brief.turns.map(turn => turn.id)).toEqual(['pA']);
            expect(brief.selectors.ticket).toBe('#42');
        } finally {
            restore();
            GraphService.db?.removeNode(neighborId);
            GraphService.db?.removeNode(targetId);
        }
    });

    test('a valid empty selector search is distinct from NODE_NOT_FOUND, including tenant-scoped fail-closed reads', async () => {
        // 1) Stubbed empty pool: valid empty briefing envelope, no error code.
        let restore = stubRecencyPool([]);
        try {
            const brief = await MemoryService.preBriefSession({query: 'orchid'});
            expect(brief.error).toBeUndefined();
            expect(brief.code).toBeUndefined();
            expect(brief.count).toBe(0);
            expect(brief.turns).toEqual([]);
            expect(brief.decisions).toEqual([]);
            expect(brief.mode).toBe('plane');
        } finally {
            restore();
        }

        // 2) Real fail-closed recency read without any request context (no resolvable tenant):
        //    the plane answers a valid empty briefing, never an error and never NODE_NOT_FOUND.
        const realEmpty = await MemoryService.preBriefSession({query: 'orchid'});
        expect(realEmpty.error).toBeUndefined();
        expect(realEmpty.code).toBeUndefined();
        expect(realEmpty.count).toBe(0);
        expect(realEmpty.turns).toEqual([]);

        // 3) The unknown-target contrast shape stays NODE_NOT_FOUND.
        const unknown = await MemoryService.preBriefSession({targetId: 'missing-node'});
        expect(unknown.code).toBe('NODE_NOT_FOUND');

        // 4) Neither targetId nor any selector fails closed with INVALID_PARAMETERS.
        const nothing = await MemoryService.preBriefSession({});
        expect(nothing.code).toBe('INVALID_PARAMETERS');
    });

    test('ticket locality follows each candidate turn workspace provenance, with corpus-origin fallback for legacy rows', async () => {
        const pool = [
            {id: 'wA', sessionId: 's1', timestamp: '2026-01-01T00:00:01.000Z', prompt: 'Orchid sync: touched src/model.mjs for team/alpha#42', response: 'rA', decisionContext: 'cA', workspace: 'example.invalid/team/alpha'},
            {id: 'wB', sessionId: 's1', timestamp: '2026-01-01T00:00:02.000Z', prompt: 'Orchid sync: touched src/model.mjs for team/beta#42', response: 'rB', decisionContext: 'cB', workspace: 'example.invalid/team/alpha'},
            {id: 'wC', sessionId: 's1', timestamp: '2026-01-01T00:00:03.000Z', prompt: 'Orchid sync: touched src/model.mjs for neomjs/neo#42', response: 'rC', decisionContext: 'cC'},
            {id: 'wD', sessionId: 's1', timestamp: '2026-01-01T00:00:04.000Z', prompt: 'Orchid sync: touched src/model.mjs for #42', response: 'rD', decisionContext: 'cD', workspace: 'example.invalid/team/beta'},
            {id: 'wE', sessionId: 's1', timestamp: '2026-01-01T00:00:05.000Z', prompt: 'Orchid sync: touched src/model.mjs for team/alpha#42', response: 'rE', decisionContext: 'cE'}
        ];
        // wE carries its workspace provenance on the metadata side only; wC is a legacy row with none.
        const restore = stubRecencyPool(pool, {wE: {workspace: 'example.invalid/team/alpha'}});

        try {
            const ids = brief => brief.turns.map(turn => turn.id).sort();

            // Cross-workspace recall is explicit opt-in: '*' admits every workspace, and ticket
            // locality still judges each turn against its OWN workspace key.
            // Bare '#42' [not-ticket-ref: fixture example]: wA (turn provenance) and wE (metadata provenance) match under their own
            // workspace; wC matches via the corpus-origin legacy fallback; wD's bare ref matches in
            // any workspace; wB's foreign team/beta#42 [not-ticket-ref: fixture example] never bleeds into the bare selector.
            expect(ids(await MemoryService.preBriefSession({ticket: '#42', workspace: '*', limit: 50}))).toEqual(['wA', 'wC', 'wD', 'wE']);

            // A foreign qualified selector matches only inside its own workspace, never across.
            expect(ids(await MemoryService.preBriefSession({ticket: 'team/beta#42', workspace: '*', limit: 50}))).toEqual(['wD']);

            // The alpha-qualified selector matches the alpha-provenance turns only.
            expect(ids(await MemoryService.preBriefSession({ticket: 'team/alpha#42', workspace: '*', limit: 50}))).toEqual(['wA', 'wE']);

            // Scoping to one workspace narrows the pool before matching: inside the alpha scope
            // only the alpha-provenance turns are candidates at all.
            expect(ids(await MemoryService.preBriefSession({ticket: '#42', workspace: 'example.invalid/team/alpha', limit: 50}))).toEqual(['wA', 'wE']);

            // The default scope is the plane corpus origin: only the legacy row (no stored
            // workspace anywhere) resolves into it without an explicit opt-in.
            const defaultScoped = await MemoryService.preBriefSession({ticket: '#42', limit: 50});
            expect(defaultScoped.workspace).toBe('neomjs/neo');
            expect(ids(defaultScoped)).toEqual(['wC']);
        } finally {
            restore();
        }
    });

    test('selector matching is independent of the output limit across the fixed 100-turn recency window', async () => {
        // 105 turns, oldest first; the only selector matches sit at newest-position 21 (index 84)
        // and newest-position 101 (index 4, outside the fixed window).
        const pool = Array.from({length: 105}, (_, i) => ({
            id: `t${String(i).padStart(3, '0')}`,
            sessionId: 's1',
            timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
            prompt: (i === 84 || i === 4) ? 'Orchid sync: touched src/model.mjs for #42' : `filler turn ${i} about nothing`,
            response: 'r',
            decisionContext: 'c'
        }));
        const restore = stubRecencyPool(pool, {}, {honorLimit: true});

        try {
            // limit 1 must still see the position-21 match (round-1 code narrowed the pool to 20 here).
            const brief1 = await MemoryService.preBriefSession({query: 'orchid', limit: 1});
            expect(brief1.count).toBe(1);
            expect(brief1.turns[0].id).toBe('t084');

            // limit 3 sees the same match — which turns can match does not depend on the output limit.
            const brief3 = await MemoryService.preBriefSession({query: 'orchid', limit: 3});
            expect(brief3.count).toBe(1);
            expect(brief3.turns[0].id).toBe('t084');

            // Window edge pinned: the position-101 match (index 4) sits outside the fixed 100-turn window.
            const brief50 = await MemoryService.preBriefSession({query: 'orchid', limit: 50});
            expect(brief50.count).toBe(1);
            expect(brief50.turns[0].id).toBe('t084');
        } finally {
            restore();
        }
    });

    test('selector-surface limits below 1 fail closed with INVALID_PARAMETERS after target resolution; an absent limit keeps the default', async () => {
        const restore = stubRecencyPool([
            {id: 'pA', sessionId: 's1', timestamp: '2026-01-01T00:00:01.000Z', prompt: 'Orchid sync: touched src/model.mjs for #42', response: 'rA', decisionContext: 'cA'}
        ]);
        const targetId = `brief-nit-target-${process.pid}`;
        GraphService.upsertNode({id: targetId, type: 'EPIC', name: 'NIT Target'});

        try {
            // Zero is rejected on the selector surface instead of silently becoming the default limit.
            const zero = await MemoryService.preBriefSession({query: 'orchid', limit: 0});
            expect(zero.code).toBe('INVALID_PARAMETERS');

            // Negative values fail closed the same way instead of silently clamping to one.
            const negative = await MemoryService.preBriefSession({query: 'orchid', limit: -3});
            expect(negative.code).toBe('INVALID_PARAMETERS');

            // Target resolution still precedes limit validation (documented mixing rule).
            const unknownTarget = await MemoryService.preBriefSession({targetId: 'missing-node', limit: 0});
            expect(unknownTarget.code).toBe('NODE_NOT_FOUND');

            // A known target combined with selector axes keeps the fail-closed rule for zero.
            const knownTargetMixed = await MemoryService.preBriefSession({targetId, query: 'orchid', limit: 0});
            expect(knownTargetMixed.code).toBe('INVALID_PARAMETERS');

            // An absent limit keeps the documented default and searches normally.
            const absent = await MemoryService.preBriefSession({query: 'orchid'});
            expect(absent.code).toBeUndefined();
            expect(absent.count).toBe(1);

            // Legacy neighbor default compatibility: null and junk limits keep the default 5
            // (judgment call: five neighbors for null/junk is the documented legacy behavior).
            const nullLimit = await MemoryService.preBriefSession({targetId, limit: null});
            expect(nullLimit.code).toBeUndefined();
            expect(nullLimit.target.id).toBe(targetId);

            const junkLimit = await MemoryService.preBriefSession({targetId, limit: 'junk'});
            expect(junkLimit.code).toBeUndefined();
            expect(junkLimit.target.id).toBe(targetId);
        } finally {
            restore();
            GraphService.db?.removeNode(targetId);
        }
    });

    test('full-fidelity plane flow: addMemory turns brief through selectors under tenant scope, and another tenant reads a valid empty briefing', async () => {
        const memoryId = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'}, async () => {
            const receipt = await MemoryService.addMemory({
                prompt         : 'Orchid sync: touched src/model.mjs for #42',
                decisionContext: 'Chose the model layer for the orchid refactor.',
                response       : 'Shipped src/model.mjs changes for #42.',
                sessionId      : `prebrief-full-${process.pid}`,
                artifacts      : ['docs/quartzflux.md'],
                decisions      : ['use the model layer']
            });
            expect(receipt.id).toBeTruthy();
            return receipt.id;
        });

        // Same tenant: selector search finds the just-written turn (read-after-write via the WAL overlay).
        const ownBrief = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'}, async () =>
            MemoryService.preBriefSession({query: 'orchid', files: ['src/model.mjs'], ticket: '#42'})
        );
        expect(ownBrief.error).toBeUndefined();
        expect(ownBrief.turns.map(turn => turn.id)).toContain(memoryId);
        expect(ownBrief.artifacts).toContain('docs/quartzflux.md');
        expect(ownBrief.decisions).toContain('use the model layer');

        // Structured-only artifact selector finds the same turn.
        const artifactBrief = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'}, async () =>
            MemoryService.preBriefSession({files: ['docs/quartzflux.md']})
        );
        expect(artifactBrief.turns.map(turn => turn.id)).toContain(memoryId);

        // Another tenant: tenant-scoped fail-closed read answers a valid EMPTY briefing (not an error, not NODE_NOT_FOUND).
        const foreignBrief = await RequestContextService.run({userId: 'tenant-b', agentIdentityNodeId: '@agent-b'}, async () =>
            MemoryService.preBriefSession({query: 'orchid', files: ['src/model.mjs'], ticket: '#42'})
        );
        expect(foreignBrief.error).toBeUndefined();
        expect(foreignBrief.code).toBeUndefined();
        expect(foreignBrief.count).toBe(0);
        expect(foreignBrief.turns).toEqual([]);

        // Foreign tenant with the SAME agent identity: tenant isolation alone must pin the empty
        // read — the agent predicate alone would not exclude this read, so this guards the owner
        // (tenant) predicate on both the graph and pending-WAL recency paths.
        const foreignSameAgent = await RequestContextService.run({userId: 'tenant-b', agentIdentityNodeId: '@agent-a'}, async () =>
            MemoryService.preBriefSession({query: 'orchid', files: ['src/model.mjs'], ticket: '#42'})
        );
        expect(foreignSameAgent.error).toBeUndefined();
        expect(foreignSameAgent.code).toBeUndefined();
        expect(foreignSameAgent.count).toBe(0);
        expect(foreignSameAgent.turns).toEqual([]);
    });

    /**
     * @summary Seeds a graph-backed AGENT_MEMORY turn (projected row + fake Chroma content).
     * @param {String} id Turn id.
     * @param {Object} properties Graph node properties (agentIdentity/userId/timestamp/...).
     * @param {Object} content Fake Chroma metadata (prompt/response/thought — no workspace here).
     * @returns {void}
     */
    const seedGraphTurn = (id, properties, content) => {
        memStore.set(id, content);
        GraphService.upsertNode({id, type: 'AGENT_MEMORY', name: id, semanticVectorId: id, properties});
    };

    /**
     * @summary Seeds a graph-PENDING WAL turn (no graph marker, no graph node).
     * @param {String} id Turn id.
     * @param {Object} record Extra top-level WAL record fields (e.g. workspace).
     * @param {Object} metadata WAL metadata payload (agentIdentity/userId/prompt/...).
     * @returns {Promise<String>} The segment key the record was written under.
     */
    const seedWalPendingTurn = async (id, record, metadata) => {
        const {segmentKey} = await appendWalMemory({
            id,
            timestamp             : metadata.timestamp,
            document              : `${metadata.prompt} ${metadata.response}`,
            graphProjectionVersion: 1,
            ...record,
            metadata
        }, {dir: testWalDir, planeId: testPlaneId});
        return segmentKey;
    };

    /**
     * @summary Removes seeded fixtures so later tests in this file never see them.
     * @param {String[]} graphIds Graph node ids to delete.
     * @param {Array<{id: String, segmentKey: String}>} walPendings WAL records to reconcile. Both
     * marker streams are settled: the graph-projection marker hides the row from graph-marker
     * reads, and the embed marker hides it from the default embed-marker drain, so a seeded row
     * with an old timestamp no longer makes the shared per-worker drain report `stalled`.
     * @returns {Promise<void>}
     */
    const dropFixtures = async (graphIds, walPendings) => {
        for (const id of graphIds) {
            GraphService.db?.storage?.db?.prepare('DELETE FROM Nodes WHERE id = ?').run(id);
            GraphService.db?.nodes?.remove(id);
            memStore.delete(id);
        }
        for (const {id, segmentKey} of walPendings) {
            await appendWalGraphProjectionMarker({id, segmentKey}, {dir: testWalDir});
            await appendWalEmbedMarker({id, segmentKey}, {dir: testWalDir});
        }
    };

    test('B1: a graph-backed row carries its stored workspace provenance into ticket matching (properties.workspace)', async () => {
        const graphId  = `b1-graph-${process.pid}`;
        const legacyId = `b1-legacy-${process.pid}`;
        const ts       = '2026-01-01T00:00:01.000Z';

        // The workspace lives ONLY on the graph node properties — the Chroma content carries none,
        // so the recency graph query must project it for the matcher to see it.
        seedGraphTurn(graphId, {
            agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'b1', timestamp: ts, workspace: 'team/alpha'
        }, {
            prompt  : 'Orchid sync: touched src/model.mjs for team/alpha#42',
            response: 'shipped',
            thought : 'ctx'
        });
        // Legacy contrast row: no stored workspace anywhere — keeps the corpus-origin fallback green.
        seedGraphTurn(legacyId, {
            agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'b1', timestamp: '2026-01-01T00:00:02.000Z'
        }, {
            prompt  : 'Orchid sync: touched src/model.mjs for neomjs/neo#42',
            response: 'shipped',
            thought : 'ctx'
        });

        try {
            const run = (userId, agentIdentityNodeId, args) =>
                RequestContextService.run({userId, agentIdentityNodeId}, () => MemoryService.preBriefSession(args));
            const ids = brief => brief.turns.map(turn => turn.id);

            // The stored-workspace row matches its own qualified ticket inside its own workspace scope...
            const own = await run('tenant-a', '@agent-a', {ticket: 'team/alpha#42', workspace: 'team/alpha', limit: 50});
            expect(own.error).toBeUndefined();
            expect(ids(own)).toContain(graphId);

            // ...and the bare local selector resolves against the STORED workspace, not the corpus origin.
            const bare = await run('tenant-a', '@agent-a', {ticket: '#42', workspace: 'team/alpha', limit: 50});
            expect(ids(bare)).toContain(graphId);

            // A foreign qualified selector still matches nothing inside this row's project.
            const foreign = await run('tenant-a', '@agent-a', {ticket: 'team/beta#42', workspace: 'team/alpha', limit: 50});
            expect(ids(foreign)).not.toContain(graphId);

            // Corpus-origin fallback: the legacy row (no stored workspace) resolves via neomjs/neo in the
            // DEFAULT scope — the plane's active workspace — while the team/alpha row stays out of it.
            const legacy = await run('tenant-a', '@agent-a', {ticket: 'neomjs/neo#42', limit: 50});
            expect(legacy.workspace).toBe('neomjs/neo');
            expect(ids(legacy)).toContain(legacyId);
            expect(ids(legacy)).not.toContain(graphId);
        } finally {
            await dropFixtures([graphId, legacyId], []);
        }
    });

    test('B1: a graph-pending WAL record carries its record-level workspace into ticket matching', async () => {
        const walId = `b1-wal-${process.pid}`;
        const ts    = Date.parse('2026-01-01T00:00:03.000Z');

        // The workspace lives ONLY on the WAL record (top level) — the metadata carries none, so the
        // pending-WAL recency projection must carry it for the matcher to see it.
        const segmentKey = await seedWalPendingTurn(walId, {workspace: 'team/alpha'}, {
            prompt       : 'Orchid sync: touched src/model.mjs for team/alpha#42',
            response     : 'shipped',
            thought      : 'ctx',
            sessionId    : 'b1-wal',
            timestamp    : ts,
            type         : 'agent-interaction',
            agentIdentity: '@agent-a',
            userId       : 'tenant-a'
        });

        try {
            const run = (userId, agentIdentityNodeId, args) =>
                RequestContextService.run({userId, agentIdentityNodeId}, () => MemoryService.preBriefSession(args));

            // Proof the candidate is served by the pending-WAL overlay (projectionPending), not the graph.
            const recency = await RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-a'},
                () => MemoryService.queryRecentTurns({agentIdentity: '@me', limit: 100, detail: 'full', projection: 'private'}));
            const pendingTurn = recency.turns.find(turn => turn.id === walId);
            expect(pendingTurn).toBeTruthy();
            expect(pendingTurn.projectionPending).toBe(true);

            const own = await run('tenant-a', '@agent-a', {ticket: 'team/alpha#42', workspace: 'team/alpha', limit: 50});
            expect(own.error).toBeUndefined();
            expect(own.turns.map(turn => turn.id)).toContain(walId);

            const foreign = await run('tenant-a', '@agent-a', {ticket: 'team/beta#42', workspace: 'team/alpha', limit: 50});
            expect(foreign.turns.map(turn => turn.id)).not.toContain(walId);
        } finally {
            await dropFixtures([], [{id: walId, segmentKey}]);
        }
    });

    test('SF1: malformed supplied axes fail closed with INVALID_PARAMETERS for a known target (target-first preserved)', async () => {
        const targetId = `sf1-target-${process.pid}`;
        GraphService.upsertNode({id: targetId, type: 'EPIC', name: 'SF1 Target'});

        const restore = stubRecencyPool([
            {id: 'pA', sessionId: 's1', timestamp: '2026-01-01T00:00:01.000Z', prompt: 'Orchid sync: touched src/model.mjs for #42', response: 'rA', decisionContext: 'cA'}
        ]);

        try {
            // Non-string query / files entries / ticket are malformed supply — never a silent legacy brief.
            for (const args of [{query: 17}, {files: [17]}, {files: 'src/model.mjs'}, {ticket: 42}]) {
                const brief = await MemoryService.preBriefSession({targetId, ...args});
                expect(brief.code, JSON.stringify(args)).toBe('INVALID_PARAMETERS');
            }

            // A malformed axis never hides behind a valid one.
            const mixed = await MemoryService.preBriefSession({targetId, query: 'orchid', files: [17]});
            expect(mixed.code).toBe('INVALID_PARAMETERS');

            // Target-first: an unknown target still wins with NODE_NOT_FOUND over malformed axes.
            for (const args of [{query: 17}, {files: [17]}, {ticket: 42}]) {
                const brief = await MemoryService.preBriefSession({targetId: 'missing-node', ...args});
                expect(brief.code, JSON.stringify(args)).toBe('NODE_NOT_FOUND');
            }

            // No target + malformed axes still fails closed.
            const noTarget = await MemoryService.preBriefSession({query: 17});
            expect(noTarget.code).toBe('INVALID_PARAMETERS');

            // Well-formed selectors keep working against the known target (legacy brief + enrichment).
            const valid = await MemoryService.preBriefSession({targetId, query: 'orchid', files: ['src/model.mjs'], ticket: '#42'});
            expect(valid.code).toBeUndefined();
            expect(valid.target.id).toBe(targetId);
            expect(valid.turns.map(turn => turn.id)).toEqual(['pA']);
        } finally {
            restore();
            GraphService.db?.removeNode(targetId);
        }
    });

    test('SF3: the fixed recency window admits position 100 and excludes position 101 at every output limit', async () => {
        // 105 turns, oldest first. The only selector matches sit at newest-position 100 (index 5 —
        // INSIDE the fixed 100-turn window) and newest-position 101 (index 4 — outside it). A window
        // smaller than 100 would drop the position-100 match; a larger one would admit position 101.
        const pool = Array.from({length: 105}, (_, i) => ({
            id         : `w${String(i).padStart(3, '0')}`,
            sessionId  : 's1',
            timestamp  : new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
            prompt     : (i === 5 || i === 4) ? 'Orchid sync: touched src/model.mjs for #42' : `filler turn ${i} about nothing`,
            response   : 'r',
            decisionContext: 'c'
        }));
        const restore = stubRecencyPool(pool, {}, {honorLimit: true});

        try {
            for (const limit of [1, 150]) {
                const brief = await MemoryService.preBriefSession({query: 'orchid', limit});
                expect(brief.error).toBeUndefined();
                expect(brief.count, `limit ${limit}`).toBe(1);
                expect(brief.turns[0].id, `limit ${limit}`).toBe('w005');
                expect(brief.turns.map(turn => turn.id)).not.toContain('w004');
            }
        } finally {
            restore();
        }
    });

    test('SF3: tenant isolation is conclusive for BOTH the graph-backed and the WAL-pending candidate (foreign tenant, same agent)', async () => {
        const graphId = `sf3-graph-${process.pid}`;
        const walId   = `sf3-wal-${process.pid}`;
        const ts      = Date.parse('2026-01-01T00:00:04.000Z');
        const content = {
            prompt  : 'Orchid sync: touched src/model.mjs for #42',
            response: 'shipped',
            thought : 'ctx'
        };

        // Graph-backed candidate: projected AGENT_MEMORY node + fake Chroma content.
        seedGraphTurn(graphId, {
            agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'sf3', timestamp: '2026-01-01T00:00:04.000Z'
        }, content);
        // WAL-pending candidate: graph ProjectionVersion 1, no graph marker, no graph node.
        const segmentKey = await seedWalPendingTurn(walId, {}, {
            ...content,
            sessionId    : 'sf3-wal',
            timestamp    : ts,
            type         : 'agent-interaction',
            agentIdentity: '@agent-a',
            userId       : 'tenant-a'
        });

        try {
            const run = (userId, agentIdentityNodeId, fn) =>
                RequestContextService.run({userId, agentIdentityNodeId}, fn);
            const selectors = {query: 'orchid', files: ['src/model.mjs'], ticket: '#42', limit: 50};

            // Own tenant sees BOTH candidates, each via its own path (proven by projectionPending).
            const ownRecency = await run('tenant-a', '@agent-a',
                () => MemoryService.queryRecentTurns({agentIdentity: '@me', limit: 100, detail: 'full', projection: 'private'}));
            expect(ownRecency.turns.find(turn => turn.id === graphId)?.projectionPending).toBe(false);
            expect(ownRecency.turns.find(turn => turn.id === walId)?.projectionPending).toBe(true);

            const ownBrief = await run('tenant-a', '@agent-a', () => MemoryService.preBriefSession(selectors));
            expect(ownBrief.turns.map(turn => turn.id)).toContain(graphId);
            expect(ownBrief.turns.map(turn => turn.id)).toContain(walId);

            // Foreign tenant with the SAME agent identity: the tenant (owner) predicate alone must
            // exclude both candidates — the agent predicate alone would not.
            const foreignRecency = await run('tenant-b', '@agent-a',
                () => MemoryService.queryRecentTurns({agentIdentity: '@me', limit: 100, detail: 'full', projection: 'private'}));
            expect(foreignRecency.turns.map(turn => turn.id)).not.toContain(graphId);
            expect(foreignRecency.turns.map(turn => turn.id)).not.toContain(walId);

            const foreignBrief = await run('tenant-b', '@agent-a', () => MemoryService.preBriefSession(selectors));
            expect(foreignBrief.error).toBeUndefined();
            expect(foreignBrief.code).toBeUndefined();
            expect(foreignBrief.count).toBe(0);
            expect(foreignBrief.turns).toEqual([]);
        } finally {
            await dropFixtures([graphId], [{id: walId, segmentKey}]);
        }
    });

    test('B1 (r4): workspace provenance survives the WAL→graph drain transition identically on both sides', async () => {
        // The reviewer's transition repro: a pending turn with workspace at the RECORD level (no
        // workspace in metadata) is found by ticket search BEFORE drainPendingGraphProjections and
        // returned ZERO after — the round-3 drain dropped record-level workspace instead of
        // carrying it into the graph node properties.
        const id = `b1-r4-transition-${process.pid}`;
        const timestamp = Date.parse('2026-01-01T00:00:06.000Z');
        const segmentKey = await seedWalPendingTurn(id, {workspace: 'team/alpha'}, {
            timestamp, sessionId: 'b1-r4', agentIdentity: '@agent-a', userId: 'tenant-a',
            prompt: 'review team/alpha#42', thought: 'context', response: 'done'
        });
        const run = (userId, fn) => RequestContextService.run({userId, agentIdentityNodeId: '@agent-a'}, fn);
        const check = () => MemoryService.preBriefSession({ticket: 'team/alpha#42', workspace: 'team/alpha'});
        try {
            // BEFORE drain: the pending overlay carries the record-level workspace.
            expect((await run('tenant-a', check)).turns.map(x => x.id)).toContain(id);
            // Foreign tenant with the same agent identity sees zero on BOTH sides of the transition.
            expect((await run('tenant-b', check)).count).toBe(0);

            expect(await MemoryService.drainPendingGraphProjections({ids: [id]})).toEqual({pending: 1, projected: 1, failed: 0});

            // Proof the candidate is now graph-backed, not pending.
            const recency = await run('tenant-a', () => MemoryService.queryRecentTurns({detail: 'full', projection: 'private'}));
            const row = recency.turns.find(x => x.id === id);
            expect(row?.projectionPending).toBe(false);
            expect(row?.prompt).toBe('review team/alpha#42');

            // AFTER drain: the graph node carries the same workspace — the ticket search matches identically.
            expect((await run('tenant-a', check)).turns.map(x => x.id)).toContain(id);
            // Tenant isolation is absolute: the foreign tenant still sees zero.
            expect((await run('tenant-b', check)).count).toBe(0);
        } finally {
            await dropFixtures([id], [{id, segmentKey}]);
        }
    });

    test('SF1 (r4): workspace resolution picks the first NONBLANK candidate — empty/whitespace never masks or qualifies', async () => {
        // Round-3 used ?? chains: an empty record-level workspace masked a valid metadata.workspaceKey,
        // and a whitespace-only value blocked the corpus fallback while '' did not. The resolution
        // must pick the first nonblank string across all supported locations, then fall back.
        const targetId = `sf1-r4-target-${process.pid}`;
        GraphService.upsertNode({id: targetId, type: 'EPIC', name: 'SF1-r4 Target'});
        const graphProps = {agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'sf1-r4', timestamp: '2026-01-01T00:00:06.000Z'};
        const content = {prompt: 'review #42', thought: 'ctx', response: 'done'};
        const pending = [];
        const ids = {
            // Empty record-level workspace + valid metadata.workspaceKey → metadata value wins.
            emptyRecordValidMeta: `sf1-r4-empty-recv-${process.pid}`,
            // Whitespace-only everywhere → corpus fallback (neomjs/neo).
            blankEverywhere: `sf1-r4-blank-${process.pid}`,
            // Whitespace record-level + valid metadata.workspace → metadata wins (whitespace does not mask).
            blankRecordValidMeta: `sf1-r4-blank-recv-${process.pid}`,
        };
        try {
            // Graph-backed: empty string property + valid metadata workspaceKey.
            seedGraphTurn(ids.emptyRecordValidMeta, {...graphProps, workspace: ''}, {...content, workspaceKey: 'team/alpha'});
            // Graph-backed: whitespace-only property, no metadata workspace → corpus fallback.
            seedGraphTurn(ids.blankEverywhere, {...graphProps, workspace: '   '}, content);
            // WAL-pending: whitespace record-level + valid metadata.workspace.
            pending.push({id: ids.blankRecordValidMeta, segmentKey: await seedWalPendingTurn(ids.blankRecordValidMeta, {workspace: ' '}, {
                ...content, timestamp: Date.parse('2026-01-01T00:00:07.000Z'), sessionId: 'sf1-r4',
                agentIdentity: '@agent-a', userId: 'tenant-a', workspace: 'team/alpha'
            })});

            const run = (userId, args) => RequestContextService.run({userId, agentIdentityNodeId: '@agent-a'}, () => MemoryService.preBriefSession(args));
            const turnIds = brief => brief.turns.map(t => t.id);

            // team/alpha#42 [not-ticket-ref: fixture example]: the empty-record row resolves via metadata.workspaceKey; the
            // whitespace-record WAL row resolves via metadata.workspace. The blank-everywhere row
            // falls back to the corpus origin and does NOT match team/alpha.
            const alpha = await run('tenant-a', {ticket: 'team/alpha#42', workspace: 'team/alpha', limit: 50});
            expect(turnIds(alpha)).toContain(ids.emptyRecordValidMeta);
            expect(turnIds(alpha)).toContain(ids.blankRecordValidMeta);
            expect(turnIds(alpha)).not.toContain(ids.blankEverywhere);

            // neomjs/neo#42 [not-ticket-ref: fixture example] (corpus origin, the default scope): the blank-everywhere row
            // matches via the fallback; the team/alpha rows do not.
            const corpus = await run('tenant-a', {ticket: 'neomjs/neo#42', limit: 50});
            expect(turnIds(corpus)).toContain(ids.blankEverywhere);
            expect(turnIds(corpus)).not.toContain(ids.emptyRecordValidMeta);
            expect(turnIds(corpus)).not.toContain(ids.blankRecordValidMeta);

            // Tenant isolation holds throughout.
            expect((await run('tenant-b', {ticket: 'team/alpha#42', workspace: 'team/alpha'})).count).toBe(0);
            expect((await run('tenant-b', {ticket: 'neomjs/neo#42'})).count).toBe(0);
        } finally {
            await dropFixtures([targetId, ...Object.values(ids)], pending);
        }
    });

    test('SF2 (r4): blank ticket is an absent axis on the plane backend — dropped, not malformed', async () => {
        const targetId = `sf2-r4-target-${process.pid}`;
        GraphService.upsertNode({id: targetId, type: 'EPIC', name: 'SF2-r4 Target'});

        const restore = stubRecencyPool([
            {id: 'sf2-pA', sessionId: 's1', timestamp: '2026-01-01T00:00:01.000Z', prompt: 'Orchid sync notes', response: 'rA', decisionContext: 'cA'}
        ]);

        try {
            // Known target + ticket:'' → legacy brief verbatim (blank ticket dropped, mixing rule).
            const knownTarget = await MemoryService.preBriefSession({targetId, ticket: ''});
            expect(knownTarget.code).toBeUndefined();
            expect(knownTarget.target.id).toBe(targetId);
            expect(knownTarget.turns).toBeUndefined();

            // {query, ticket:''} without target → query-only search.
            const queryOnly = await MemoryService.preBriefSession({query: 'orchid', ticket: ''});
            expect(queryOnly.code).toBeUndefined();
            expect(queryOnly.count).toBe(1);
            expect(queryOnly.turns[0].id).toBe('sf2-pA');

            // Blank ticket alone (no target, no other axis) → INVALID_PARAMETERS.
            const blankAlone = await MemoryService.preBriefSession({ticket: ''});
            expect(blankAlone.code).toBe('INVALID_PARAMETERS');

            const wsAlone = await MemoryService.preBriefSession({ticket: '   '});
            expect(wsAlone.code).toBe('INVALID_PARAMETERS');

            // Wrong-typed ticket stays INVALID_PARAMETERS.
            expect((await MemoryService.preBriefSession({ticket: 42})).code).toBe('INVALID_PARAMETERS');

            // Unknown target + blank ticket → NODE_NOT_FOUND first (target-first preserved).
            expect((await MemoryService.preBriefSession({targetId: 'missing-node', ticket: ''})).code).toBe('NODE_NOT_FOUND');
        } finally {
            restore();
            GraphService.db?.removeNode(targetId);
        }
    });

    test('JC6 (r4): legacy neighbor default for null/junk limit is pinned as an intentional documented behavior', async () => {
        // Judgment call: the round-3 resolvePreBriefLimit defaults null/junk limits to 5 neighbors.
        // The BASE implementation passed null/'junk' to .slice(0, limit) which returned ZERO
        // neighbors. The new default-5 is intentional (saner than zero) and pinned here as a
        // deliberate, documented behavior change.
        const targetId = `jc6-r4-target-${process.pid}`;
        GraphService.upsertNode({id: targetId, type: 'EPIC', name: 'JC6-r4 Target'});
        const neighborIds = [];
        for (let i = 0; i < 7; i++) {
            const nid = `jc6-r4-neighbor-${process.pid}-${i}`;
            neighborIds.push(nid);
            GraphService.upsertNode({id: nid, type: 'AGENT_MEMORY', name: `N${i}`, semanticVectorId: nid});
            GraphService.linkNodes(targetId, nid, 'RELATES_TO', 0.9);
        }

        try {
            // null limit → default 5 neighbors (NOT zero — deliberate behavior change, documented).
            const nullLimit = await MemoryService.preBriefSession({targetId, limit: null});
            expect(nullLimit.code).toBeUndefined();
            expect(nullLimit.context).toHaveLength(5);

            // 'junk' limit → same default 5.
            const junkLimit = await MemoryService.preBriefSession({targetId, limit: 'junk'});
            expect(junkLimit.code).toBeUndefined();
            expect(junkLimit.context).toHaveLength(5);

            // An explicit limit still controls the neighbor count.
            const explicit = await MemoryService.preBriefSession({targetId, limit: 3});
            expect(explicit.context).toHaveLength(3);
        } finally {
            for (const nid of neighborIds) {
                GraphService.db?.removeNode(nid);
            }
            GraphService.db?.removeNode(targetId);
        }
    });

    test('B4 (r5): conflicting record vs stored-projection workspace survives the drain identically on both sides', async () => {
        // Reviewer repro A: WAL record workspace team/alpha with stored graphProjection
        // memoryProperties.workspace team/beta. Round-4 kept the stored value on drain, so the
        // alpha ticket matched before the drain and disappeared after (beta then matched).
        const id = `b4-r5-conflict-${process.pid}`;
        const timestamp = Date.parse('2026-01-01T00:00:06.000Z');
        const segmentKey = await seedWalPendingTurn(id, {
            workspace: 'team/alpha',
            graphProjection: {memoryProperties: {workspace: 'team/beta', agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'b4-r5', timestamp: new Date(timestamp).toISOString()}}
        }, {
            timestamp, sessionId: 'b4-r5', agentIdentity: '@agent-a', userId: 'tenant-a',
            prompt: 'review team/alpha#42 team/beta#42', thought: 'context', response: 'done'
        });
        const run   = (userId, fn) => RequestContextService.run({userId, agentIdentityNodeId: '@agent-a'}, fn);
        const alpha = () => MemoryService.preBriefSession({ticket: 'team/alpha#42', workspace: 'team/alpha'});
        const beta  = () => MemoryService.preBriefSession({ticket: 'team/beta#42', workspace: 'team/beta'});
        try {
            // BEFORE drain: the pending overlay resolves record-first — alpha matches, beta does not.
            expect((await run('tenant-a', alpha)).turns.map(x => x.id)).toContain(id);
            expect((await run('tenant-a', beta)).turns.map(x => x.id)).not.toContain(id);
            expect((await run('tenant-b', alpha)).count).toBe(0);

            expect(await MemoryService.drainPendingGraphProjections({ids: [id]})).toEqual({pending: 1, projected: 1, failed: 0});

            const recency = await run('tenant-a', () => MemoryService.queryRecentTurns({detail: 'full', projection: 'private'}));
            expect(recency.turns.find(x => x.id === id)?.projectionPending).toBe(false);

            // AFTER drain: the record's resolved workspace updated the node — identical results.
            expect((await run('tenant-a', alpha)).turns.map(x => x.id)).toContain(id);
            expect((await run('tenant-a', beta)).turns.map(x => x.id)).not.toContain(id);
            expect((await run('tenant-b', alpha)).count).toBe(0);
        } finally {
            await dropFixtures([id], [{id, segmentKey}]);
        }
    });

    test('B4 (r5): an already-visible graph node yields to its pending WAL record workspace on both sides of the drain', async () => {
        // Reviewer repro B: a visible beta graph node plus a pending alpha WAL record for the same
        // id. One resolver, record-first: the pending record's resolved workspace overrides the
        // stale node before the drain, and the drain writes the same record-first value into the
        // node — no flip in either direction.
        const id = `b4-r5-existing-${process.pid}`;
        const timestamp = Date.parse('2026-01-01T00:00:06.000Z');
        const segmentKey = await seedWalPendingTurn(id, {workspace: 'team/alpha'}, {
            timestamp, sessionId: 'b4-r5', agentIdentity: '@agent-a', userId: 'tenant-a',
            prompt: 'review team/alpha#42 team/beta#42', thought: 'context', response: 'done'
        });
        seedGraphTurn(id, {workspace: 'team/beta', agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'b4-r5', timestamp: new Date(timestamp).toISOString()},
            {prompt: 'review team/alpha#42 team/beta#42', response: 'done'});
        const run   = (userId, fn) => RequestContextService.run({userId, agentIdentityNodeId: '@agent-a'}, fn);
        const alpha = () => MemoryService.preBriefSession({ticket: 'team/alpha#42', workspace: 'team/alpha'});
        const beta  = () => MemoryService.preBriefSession({ticket: 'team/beta#42', workspace: 'team/beta'});
        try {
            // BEFORE drain: record-first — the pending record's alpha overrides the stale beta node.
            expect((await run('tenant-a', alpha)).turns.map(x => x.id)).toContain(id);
            expect((await run('tenant-a', beta)).turns.map(x => x.id)).not.toContain(id);
            expect((await run('tenant-b', alpha)).count).toBe(0);

            expect(await MemoryService.drainPendingGraphProjections({ids: [id]})).toEqual({pending: 1, projected: 1, failed: 0});

            // AFTER drain: the node carries the same record-first workspace — identical results.
            expect((await run('tenant-a', alpha)).turns.map(x => x.id)).toContain(id);
            expect((await run('tenant-a', beta)).turns.map(x => x.id)).not.toContain(id);
            expect((await run('tenant-b', alpha)).count).toBe(0);
        } finally {
            await dropFixtures([id], [{id, segmentKey}]);
        }
    });

    test('B2 (r6): a stored-projection-only workspace resolves identically on both sides of the drain', async () => {
        // Reviewer repro: WAL record workspace ' ' (blank), NO metadata workspace, stored
        // graphProjection.memoryProperties.workspace 'team/alpha'. Round-5 omitted the stored
        // projection fallback in the pending resolver, so the owner saw zero matches before the
        // drain and one after. The resolution order is record -> metadata -> stored projection
        // -> blank, so the pending view must agree with the post-drain view (the drain already
        // preserved the stored projection when the resolved value was blank).
        const id = `b2-r6-projection-only-${process.pid}`;
        const timestamp = Date.parse('2026-01-01T00:00:06.000Z');
        const properties = {workspace: 'team/alpha', agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'b2-r6', timestamp: new Date(timestamp).toISOString()};
        const segmentKey = await seedWalPendingTurn(id, {
            workspace: ' ', graphProjection: {memoryProperties: properties}
        }, {
            timestamp, sessionId: 'b2-r6', agentIdentity: '@agent-a', userId: 'tenant-a',
            prompt: 'audit team/alpha#42', thought: 'context', response: 'done'
        });
        const run   = (userId, fn) => RequestContextService.run({userId, agentIdentityNodeId: '@agent-a'}, fn);
        const check = () => MemoryService.preBriefSession({ticket: 'team/alpha#42', workspace: 'team/alpha'});
        try {
            // BEFORE drain: the pending overlay falls back to the stored projection workspace.
            const before = (await run('tenant-a', check)).turns.map(x => x.id);
            expect(before).toContain(id);
            expect((await run('tenant-b', check)).count).toBe(0);

            expect(await MemoryService.drainPendingGraphProjections({ids: [id]})).toEqual({pending: 1, projected: 1, failed: 0});

            // AFTER drain: identical results — no flip across the transition, foreign tenant zero throughout.
            const after = (await run('tenant-a', check)).turns.map(x => x.id);
            expect(after).toContain(id);
            expect(after).toEqual(before);
            expect((await run('tenant-b', check)).count).toBe(0);
        } finally {
            await dropFixtures([id], [{id, segmentKey}]);
        }
    });

    test('SF1 (r7): metadata.workspaceKey beats a conflicting stored projection on both sides of the plane drain', async () => {
        // Reviewer should-fix (round-6 independent audit, mut-ordering-adversarial.log): the
        // permanent B2 (r6) fixture has no conflicting metadata, so it survived moving the stored
        // projection AHEAD of the metadata candidates in resolveWalWorkspaceProvenance. This pin
        // carries the conflict end-to-end: blank record workspace ' ' and non-string
        // metadata.workspace 42 fall through, metadata.workspaceKey 'team/gamma' must beat the
        // stored projection 'team/alpha' — in the pending overlay BEFORE the drain and in the
        // projected node AFTER it. Under the ordering mutation the record resolves 'team/alpha'
        // and the team/gamma#42 [not-ticket-ref: fixture example] ticket misses on both sides.
        const id = `sf1-r7-conflict-${process.pid}`;
        const timestamp = Date.parse('2026-01-01T00:00:06.000Z');
        const properties = {workspace: 'team/alpha', agentIdentity: '@agent-a', userId: 'tenant-a', sessionId: 'sf1-r7', timestamp: new Date(timestamp).toISOString()};
        const segmentKey = await seedWalPendingTurn(id, {
            workspace: ' ', graphProjection: {memoryProperties: properties}
        }, {
            timestamp, sessionId: 'sf1-r7', agentIdentity: '@agent-a', userId: 'tenant-a',
            workspace: 42, workspaceKey: 'team/gamma',
            prompt: 'audit team/gamma#42', thought: 'context', response: 'done'
        });
        const run   = (userId, fn) => RequestContextService.run({userId, agentIdentityNodeId: '@agent-a'}, fn);
        const check = () => MemoryService.preBriefSession({ticket: 'team/gamma#42', workspace: 'team/gamma'});
        try {
            // BEFORE drain: the pending overlay resolves record -> metadata -> workspaceKey ->
            // stored projection, so the workspaceKey value judges ticket locality.
            const before = (await run('tenant-a', check)).turns.map(x => x.id);
            expect(before).toContain(id);
            expect((await run('tenant-b', check)).count).toBe(0);

            expect(await MemoryService.drainPendingGraphProjections({ids: [id]})).toEqual({pending: 1, projected: 1, failed: 0});

            // AFTER drain: the node carries the same workspaceKey-first value — no flip.
            const after = (await run('tenant-a', check)).turns.map(x => x.id);
            expect(after).toContain(id);
            expect(after).toEqual(before);
            expect((await run('tenant-b', check)).count).toBe(0);
        } finally {
            await dropFixtures([id], [{id, segmentKey}]);
        }
    });

    test('root-level file selectors match bare and ./-prefixed root names on the plane and never subdirectory or suffix decoys', async () => {
        const pool = [
            {id: 'rf-bare', sessionId: 's1', timestamp: '2026-01-01T00:00:01.000Z', prompt: 'Changed README.md', response: 'r', decisionContext: 'c'},
            {id: 'rf-dot', sessionId: 's1', timestamp: '2026-01-01T00:00:02.000Z', prompt: 'Changed ./README.md', response: 'r', decisionContext: 'c'},
            {id: 'rf-sub', sessionId: 's1', timestamp: '2026-01-01T00:00:03.000Z', prompt: 'Changed docs/README.md', response: 'r', decisionContext: 'c'},
            {id: 'rf-suffix', sessionId: 's1', timestamp: '2026-01-01T00:00:04.000Z', prompt: 'Changed X-README.md', response: 'r', decisionContext: 'c'},
            {id: 'rf-longer', sessionId: 's1', timestamp: '2026-01-01T00:00:05.000Z', prompt: 'Changed docs/README.md-but-longer', response: 'r', decisionContext: 'c'},
            {id: 'rf-pathed', sessionId: 's1', timestamp: '2026-01-01T00:00:06.000Z', prompt: 'Changed src/model.mjs', response: 'r', decisionContext: 'c'}
        ];
        const restore = stubRecencyPool(pool);

        try {
            const ids = brief => brief.turns.map(turn => turn.id).sort();

            // Both root spellings match a root-level selector; the decoys never do.
            expect(ids(await MemoryService.preBriefSession({files: ['README.md'], limit: 50}))).toEqual(['rf-bare', 'rf-dot']);
            expect(ids(await MemoryService.preBriefSession({files: ['./README.md'], limit: 50}))).toEqual(['rf-bare', 'rf-dot']);
            // Controls: pathed names keep matching in both spellings.
            expect(ids(await MemoryService.preBriefSession({files: ['src/model.mjs'], limit: 50}))).toEqual(['rf-pathed']);
            expect(ids(await MemoryService.preBriefSession({files: ['./src/model.mjs'], limit: 50}))).toEqual(['rf-pathed']);
        } finally {
            restore();
        }
    });

    test('a failed recency read surfaces its error envelope for pure and mixed selector calls — never a zero-count success', async () => {
        const targetId = `brief-err-target-${process.pid}`;
        GraphService.upsertNode({id: targetId, type: 'EPIC', name: 'Err Target'});

        const original = MemoryService.queryRecentTurns;
        MemoryService.queryRecentTurns = async () => ({error: 'Failed to query recent turns', message: 'failed', code: 'RECENT_TURNS_ERROR'});

        try {
            // Pure selector call: the read failure surfaces verbatim, not a successful count: 0 briefing.
            const pure = await MemoryService.preBriefSession({query: 'orchid'});
            expect(pure.code).toBe('RECENT_TURNS_ERROR');
            expect(pure.turns).toBeUndefined();
            expect(pure.count).toBeUndefined();

            // Mixed call (known target + selectors): the failure surfaces instead of being merged
            // into a successful legacy brief.
            const mixed = await MemoryService.preBriefSession({targetId, query: 'orchid'});
            expect(mixed.code).toBe('RECENT_TURNS_ERROR');
            expect(mixed.target).toBeUndefined();
            expect(mixed.turns).toBeUndefined();

            // Unknown target still wins with NODE_NOT_FOUND — the target resolves before the recency read.
            const unknown = await MemoryService.preBriefSession({targetId: 'missing-node', query: 'orchid'});
            expect(unknown.code).toBe('NODE_NOT_FOUND');
        } finally {
            MemoryService.queryRecentTurns = original;
            GraphService.db?.removeNode(targetId);
        }
    });

    test('a genuine empty recency page still returns a valid empty briefing — a read failure stays distinct from empty', async () => {
        const original = MemoryService.queryRecentTurns;
        MemoryService.queryRecentTurns = async () => ({_channelSeparation: 'stub', count: 0, turns: [], nextCursor: null});

        try {
            const brief = await MemoryService.preBriefSession({query: 'orchid'});
            expect(brief.error).toBeUndefined();
            expect(brief.code).toBeUndefined();
            expect(brief.count).toBe(0);
            expect(brief.turns).toEqual([]);
            expect(brief.mode).toBe('plane');
        } finally {
            MemoryService.queryRecentTurns = original;
        }
    });

    test('query influence ranks within the matched set: a stronger older hit outranks a weaker newer one', async () => {
        const pool = [
            {id: 'rank-weak-new', sessionId: 's1', timestamp: '2026-01-01T00:00:09.000Z', prompt: 'orchid lilac notes src/model.mjs', response: 'r', decisionContext: 'c'},
            {id: 'rank-mid', sessionId: 's1', timestamp: '2026-01-01T00:00:05.000Z', prompt: 'orchid lilac orchid src/model.mjs', response: 'r', decisionContext: 'c'},
            {id: 'rank-strong-old', sessionId: 's1', timestamp: '2026-01-01T00:00:01.000Z', prompt: 'orchid orchid orchid lilac lilac src/model.mjs', response: 'r', decisionContext: 'c'}
        ];
        const restore = stubRecencyPool(pool);

        try {
            // All three turns match every query token; the axis ranks by match strength within the
            // narrowed pool, so the stronger OLDER hit outranks the weaker NEWER one.
            const ranked = await MemoryService.preBriefSession({query: 'orchid lilac', limit: 50});
            expect(ranked.turns.map(turn => turn.id)).toEqual(['rank-strong-old', 'rank-mid', 'rank-weak-new']);

            // Without a query axis the same pool keeps pure recency order.
            const recency = await MemoryService.preBriefSession({files: ['src/model.mjs'], limit: 50});
            expect(recency.turns.map(turn => turn.id)).toEqual(['rank-weak-new', 'rank-mid', 'rank-strong-old']);
        } finally {
            restore();
        }
    });

    test('the default workspace scope is the plane corpus origin: workspace-less turns resolve into it and foreign workspaces stay out without opt-in', async () => {
        const pool = [
            {id: 'ws-legacy', sessionId: 's1', timestamp: '2026-01-01T00:00:01.000Z', prompt: 'orchid notes', response: 'r', decisionContext: 'c'},
            {id: 'ws-foreign', sessionId: 's1', timestamp: '2026-01-01T00:00:02.000Z', prompt: 'orchid notes', response: 'r', decisionContext: 'c', workspace: 'example.invalid/team/beta'}
        ];
        const restore = stubRecencyPool(pool);

        try {
            const ids = brief => brief.turns.map(turn => turn.id).sort();

            const defaultScoped = await MemoryService.preBriefSession({query: 'orchid', limit: 50});
            expect(defaultScoped.workspace).toBe('neomjs/neo');
            expect(ids(defaultScoped)).toEqual(['ws-legacy']);

            // Cross-workspace recall is explicit opt-in.
            expect(ids(await MemoryService.preBriefSession({query: 'orchid', workspace: '*', limit: 50}))).toEqual(['ws-foreign', 'ws-legacy']);

            // An explicit key scopes to exactly that workspace.
            expect(ids(await MemoryService.preBriefSession({query: 'orchid', workspace: 'example.invalid/team/beta', limit: 50}))).toEqual(['ws-foreign']);
        } finally {
            restore();
        }
    });

    test('workspace scope binds the briefing to one workspace: explicit keys stay distinct, recall is opt-in, and harness provenance survives promotion', async () => {
        const WS_ALPHA = 'example.invalid/team/alpha';
        const WS_BETA  = 'example.invalid/team/beta';
        const WS_SLUG  = 'team/alpha';
        const base     = Date.parse('2026-01-01T00:00:00.000Z');
        const pending  = [];

        const seed = async (id, workspace, offsetSec, prompt, harness, artifacts) => {
            const segmentKey = await seedWalPendingTurn(id, {workspace}, {
                prompt,
                response     : `response for ${id}`,
                thought      : `thought for ${id}`,
                sessionId    : `session-${id}`,
                timestamp    : base + offsetSec * 1000,
                type         : 'agent-interaction',
                agentIdentity: '@agent-b',
                userId       : 'tenant-a',
                workspace,
                harness,
                ...(artifacts ? {artifacts} : {})
            });
            pending.push({id, segmentKey});
        };

        await seed('A', WS_ALPHA, 1, 'Orchid sync: touched src/model.mjs for #42', 'claude-code');
        await seed('B', WS_BETA, 2, 'Orchid sync: touched src/model.mjs for #42', 'codex');
        await seed('C', WS_ALPHA, 3, 'Orchid sync: touched src/model.mjs for team/beta#42', 'codex');
        await seed('D', WS_ALPHA, 4, 'Orchid sync: touched src/model.mjs for team/alpha#42', 'antigravity');
        await seed('E', WS_ALPHA, 5, 'Orchid sync: touched src/model.mjs for #420', 'claude-code');
        await seed('F', WS_ALPHA, 6, 'Orchid sync: touched src/other.mjs for #42', 'codex');
        await seed('G', WS_SLUG, 7, 'Orchid sync: touched src/model.mjs for #42', 'claude-code');
        await seed('H', WS_ALPHA, 8, 'Orchid sync: shipped the model refactor for #42', 'claude-code', ['src/model.mjs']);

        // Reads run under @agent-b so turns other tests leave in the shared WAL under @agent-a
        // can never pollute the exact-id assertions below.
        const run = args => RequestContextService.run({userId: 'tenant-a', agentIdentityNodeId: '@agent-b'}, () => MemoryService.preBriefSession(args));
        const ids = brief => brief.turns.map(turn => turn.id);
        const headline = {query: 'orchid', files: ['src/model.mjs'], ticket: '#42'};
        const drainIds = pending.map(entry => entry.id);

        try {
            // Explicit workspace key: only Alpha turns are candidates — B (beta) and G (the
            // distinct explicit slug) stay out even though their text matches every axis.
            let brief = await run({...headline, workspace: WS_ALPHA, limit: 50});
            expect(brief.error).toBeUndefined();
            expect(ids(brief).sort()).toEqual(['A', 'D', 'H']);
            expect(brief.workspace).toBe(WS_ALPHA);

            // Returned turns carry their workspace and harness provenance.
            const byId = Object.fromEntries(brief.turns.map(turn => [turn.id, turn]));
            expect(byId.A.workspace).toBe(WS_ALPHA);
            expect(byId.A.harness).toBe('claude-code');
            expect(byId.D.harness).toBe('antigravity');
            expect(byId.A.projectionPending).toBe(true);
            expect(brief.harnesses).toEqual([...brief.harnesses].sort());
            expect(brief.harnesses).toContain('claude-code');
            expect(brief.harnesses).toContain('antigravity');

            // The limit caps only the returned turns, after scoping and ranking (newest first here).
            brief = await run({...headline, workspace: WS_ALPHA, limit: 2});
            expect(ids(brief)).toEqual(['H', 'D']);

            // The explicit slug is a DISTINCT scope — it never aliases the git-derived key.
            brief = await run({...headline, workspace: WS_SLUG, limit: 50});
            expect(ids(brief)).toEqual(['G']);

            // Cross-workspace recall is explicit opt-in.
            brief = await run({...headline, workspace: '*', limit: 50});
            expect(ids(brief).sort()).toEqual(['A', 'B', 'D', 'G', 'H']);

            // The default scope is the plane corpus origin: every seeded turn lives in a foreign
            // workspace, so the unscoped call matches nothing.
            brief = await run({...headline, limit: 50});
            expect(brief.workspace).toBe('neomjs/neo');
            expect(ids(brief)).toEqual([]);

            // Promotion (graph drain): the same turns match identically and the ACTUAL harness
            // tags come back on the graph-backed rows.
            expect(await MemoryService.drainPendingGraphProjections({ids: drainIds})).toEqual({pending: 8, projected: 8, failed: 0});

            brief = await run({...headline, workspace: WS_ALPHA, limit: 50});
            expect(ids(brief).sort()).toEqual(['A', 'D', 'H']);
            const promoted = Object.fromEntries(brief.turns.map(turn => [turn.id, turn]));
            expect(promoted.A.harness).toBe('claude-code');
            expect(promoted.D.harness).toBe('antigravity');
            expect(promoted.H.harness).toBe('claude-code');
            expect(promoted.A.workspace).toBe(WS_ALPHA);
            expect(promoted.A.projectionPending).toBe(false);

            brief = await run({...headline, workspace: WS_ALPHA, limit: 2});
            expect(ids(brief)).toEqual(['H', 'D']);
        } finally {
            await dropFixtures(drainIds, pending);
        }
    });

    test('legacy contract: a targetId-only call with limit 0 keeps the dev behavior — the target with an empty context', async () => {
        const targetId   = `brief-zero-target-${process.pid}`;
        const neighborId = `brief-zero-neighbor-${process.pid}`;
        GraphService.upsertNode({id: targetId, type: 'EPIC', name: 'Zero Target'});
        GraphService.upsertNode({id: neighborId, type: 'AGENT_MEMORY', name: 'Zero Neighbor', semanticVectorId: neighborId});
        GraphService.linkNodes(targetId, neighborId, 'RELATES_TO', 0.9);

        try {
            const brief = await MemoryService.preBriefSession({targetId, limit: 0});
            expect(brief.code).toBeUndefined();
            expect(brief.error).toBeUndefined();
            // The exact legacy shape: target + empty context, no selector fields.
            expect(Object.keys(brief).sort()).toEqual(['_channelSeparation', 'context', 'target']);
            expect(brief.target.id).toBe(targetId);
            expect(brief.context).toEqual([]);

            // Negative values stay fail-closed on every call shape.
            expect((await MemoryService.preBriefSession({targetId, limit: -3})).code).toBe('INVALID_PARAMETERS');
            // Unknown target still resolves first.
            expect((await MemoryService.preBriefSession({targetId: 'missing-node', limit: 0})).code).toBe('NODE_NOT_FOUND');
        } finally {
            GraphService.db?.removeNode(neighborId);
            GraphService.db?.removeNode(targetId);
        }
    });

    test('legacy contract: the pre_brief_session wire schema lets limit 0 reach the plane handler', async () => {
        // The plane's OpenAPI limit is an unrestricted number (as on dev), so the MCP input parse —
        // the same parse the tool service runs before every handler — passes the legacy zero through
        // to the handler, whose targetId-only exception keeps the dev behavior. A schema-level minimum
        // would reject the legacy zero before the handler could distinguish it from a selector-surface
        // zero. The standalone tool keeps its own 1..50 integer schema.
        const
            {buildZodSchema} = await import('../../../../../../ai/mcp/validation/openApiValidator.mjs'),
            fs               = await import('node:fs'),
            path             = await import('node:path'),
            {fileURLToPath}  = await import('node:url'),
            yamlModule       = await import('js-yaml'),
            load             = yamlModule.load || yamlModule.default.load,
            repoRoot         = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..'),
            spec             = load(fs.readFileSync(path.join(repoRoot, 'ai/mcp/server/memory-core/openapi.yaml'), 'utf8')),
            operation        = Object.values(spec.paths || {}).flatMap(item => Object.values(item))
                .find(method => method?.operationId === 'pre_brief_session');

        expect(operation, 'pre_brief_session').toBeTruthy();

        const schema = buildZodSchema(spec, operation);

        // The legacy targetId-only zero parses and reaches the handler intact.
        expect(schema.parse({targetId: 'known', limit: 0}).limit).toBe(0);
        // One and the omitted default are untouched, matching the dev wire.
        expect(schema.parse({targetId: 'known', limit: 1}).limit).toBe(1);
        expect(schema.parse({}).limit).toBe(5);
    });

    test('summary control: owned and shared summaries pass the actual tenant lookup filter while foreign summaries stay out, on legacy and mixed calls', async () => {
        const targetId  = `brief-sum-target-${process.pid}`;
        const ownedId   = `brief-sum-owned-${process.pid}`;
        const sharedId  = `brief-sum-shared-${process.pid}`;
        const foreignId = `brief-sum-foreign-${process.pid}`;

        GraphService.upsertNode({id: targetId, type: 'EPIC', name: 'Summary Target'});
        for (const [id, label] of [[ownedId, 'owned'], [sharedId, 'shared'], [foreignId, 'foreign']]) {
            GraphService.upsertNode({id, type: 'AGENT_MEMORY', name: `${label} neighbor`, semanticVectorId: id});
            GraphService.linkNodes(targetId, id, 'RELATES_TO', 0.9);
        }
        summaryDocs.set(ownedId, {document: 'owned summary body', metadata: {userId: 'tenant-a', type: 'session-summary'}});
        summaryDocs.set(sharedId, {document: 'shared summary body', metadata: {userId: 'shared', type: 'session-summary'}});
        summaryDocs.set(foreignId, {document: 'foreign summary body', metadata: {userId: 'tenant-b', type: 'session-summary'}});

        const restore = stubRecencyPool([
            {id: 'sum-pA', sessionId: 's1', timestamp: '2026-01-01T00:00:01.000Z', prompt: 'Orchid sync notes', response: 'rA', decisionContext: 'cA'}
        ]);

        try {
            const run = (userId, args) => RequestContextService.run({userId, agentIdentityNodeId: '@agent-a'}, () => MemoryService.preBriefSession(args));
            const contextById = brief => Object.fromEntries(brief.context.map(entry => [entry.id, entry.episodicContext]));

            // Legacy targetId-only call under tenant-a: owned + shared visible, foreign filtered out.
            let brief = await run('tenant-a', {targetId, limit: 5});
            let contexts = contextById(brief);
            expect(contexts[ownedId]).toContain('owned summary body');
            expect(contexts[sharedId]).toContain('shared summary body');
            expect(contexts[foreignId]).toBeNull();

            // Mixed call (target + selectors): the same lookup filter governs the legacy context fields.
            brief = await run('tenant-a', {targetId, query: 'orchid', limit: 5});
            contexts = contextById(brief);
            expect(contexts[ownedId]).toContain('owned summary body');
            expect(contexts[sharedId]).toContain('shared summary body');
            expect(contexts[foreignId]).toBeNull();
            expect(brief.turns.map(turn => turn.id)).toEqual(['sum-pA']);

            // The mirror tenant sees its own row and the shared row — never tenant-a's.
            brief = await run('tenant-b', {targetId, limit: 5});
            contexts = contextById(brief);
            expect(contexts[foreignId]).toContain('foreign summary body');
            expect(contexts[sharedId]).toContain('shared summary body');
            expect(contexts[ownedId]).toBeNull();
        } finally {
            restore();
            summaryDocs.clear();
            for (const id of [ownedId, sharedId, foreignId, targetId]) {
                GraphService.db?.removeNode(id);
            }
        }
    });
});
