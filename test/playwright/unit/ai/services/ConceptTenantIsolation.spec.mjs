import {setup} from '../../../setup.mjs';

const appName = 'ConceptTenantIsolationTest';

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

import {test, expect}        from '@playwright/test';
import Neo                   from 'neo.mjs/src/Neo.mjs';
import * as core             from 'neo.mjs/src/core/_export.mjs';
import fs                    from 'node:fs';
import os                    from 'node:os';
import path                  from 'node:path';
import {spawnSync}           from 'node:child_process';
import {fileURLToPath}       from 'node:url';
import RequestContextService from '../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import AiConfig              from '../../../../../ai/config.template.mjs';
import {
    CONCEPT_ORIGINS,
    DEFAULT_CONCEPT_TENANT_ID,
    buildConceptId,
    buildTenantFileNodeId,
    parseConceptId,
    parseTenantFileNodeId,
    resolveConceptProvenance
} from '../../../../../ai/services/shared/conceptIdentity.mjs';
import {rekeyConceptStore}    from '../../../../../ai/scripts/migrations/rekeyConceptStore.mjs';
import {
    CONCEPT_EXPANSION_EDGE_TYPES,
    KB_TERMINAL_EDGE_TYPES,
    enrichWithConceptWalk,
    resolveConcepts
} from '../../../../../ai/services/graph/conceptAnchoredRetrieval.mjs';
import {buildConceptSlice} from '../../../../../ai/services/graph/conceptSliceBuilder.mjs';
import {runRestore}        from '../../../../../ai/scripts/maintenance/restore.mjs';

const __dirname   = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT   = path.resolve(__dirname, '../../../../..');
const FIXTURE_DIR = path.resolve(__dirname, 'fixtures/concepts');

test.describe.configure({mode: 'serial'});

/**
 * @summary Builds an in-memory ChromaDB stand-in supporting tenant `$in` + `repoSlug` `$and` filters,
 * with an optional `emptyQuery` toggle to force concept-walk rescue paths cleanly.
 * @returns {Object}
 */
function createSpyCollection() {
    const rows       = new Map();
    let   emptyQuery = false;

    const matchesWhere = (metadata, where) => {
        if (!where) return true;
        if (Array.isArray(where.$and)) {
            return where.$and.every(clause => matchesWhere(metadata, clause));
        }
        return Object.entries(where).every(([key, cond]) => {
            if (cond && typeof cond === 'object' && Array.isArray(cond.$in)) {
                return cond.$in.includes(metadata?.[key]);
            }
            return metadata?.[key] === cond;
        });
    };

    return {
        rows,
        name: 'spy-tenant-concepts-kb',

        setEmptyQuery(flag) {
            emptyQuery = Boolean(flag);
        },

        seed(id, metadata, document = '') {
            rows.set(id, {id, metadata: {inheritanceChain: '[]', ...metadata}, document});
            return this;
        },

        async count() {
            return rows.size;
        },

        async query({nResults = 10, where} = {}) {
            if (emptyQuery) {
                return {ids: [[]], distances: [[]], metadatas: [[]], documents: [[]]};
            }

            const matched = Array.from(rows.values())
                .filter(row => matchesWhere(row.metadata, where))
                .slice(0, nResults);

            return {
                ids      : [matched.map(row => row.id)],
                distances: [matched.map(() => 0.05)],
                metadatas: [matched.map(row => row.metadata)],
                documents: [matched.map(row => row.document)]
            };
        },

        async get({ids, where, limit = 100, offset = 0} = {}) {
            let entries = ids
                ? ids.map(id => rows.get(id)).filter(Boolean)
                : Array.from(rows.values());

            entries = entries.filter(row => matchesWhere(row.metadata, where));

            if (!ids) {
                entries = entries.slice(offset, offset + limit);
            }

            return {
                ids      : entries.map(row => row.id),
                metadatas: entries.map(row => row.metadata),
                documents: entries.map(row => row.document)
            };
        }
    };
}

/**
 * @summary Writes JSONL nodes and edges into a temporary concepts store directory.
 * @param {String} dir
 * @param {Object[]} nodes
 * @param {Object[]} edges
 */
function writeConceptStore(dir, nodes, edges) {
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'nodes.jsonl'), nodes.map(n => JSON.stringify(n)).join('\n') + (nodes.length ? '\n' : ''), 'utf8');
    fs.writeFileSync(path.join(dir, 'edges.jsonl'), edges.map(e => JSON.stringify(e)).join('\n') + (edges.length ? '\n' : ''), 'utf8');
}

/**
 * @summary Builds the canonical two-tenant isolation fixture where tenants A and B share identical
 * concept name ("Order Pipeline"), alias ("pipeline"), and relative file path ("src/orders/Pipeline.mjs"),
 * plus tenant-private intermediate concepts ("Alpha Router" vs "Beta Vault").
 * @returns {{nodes: Object[], edges: Object[]}}
 */
function buildTwoTenantFixture() {
    const
        tenantAPipeline = buildConceptId({tenantId: 'tenant-a', name: 'Order Pipeline'}),
        tenantARouter   = buildConceptId({tenantId: 'tenant-a', name: 'Alpha Router'}),
        tenantBPipeline = buildConceptId({tenantId: 'tenant-b', name: 'Order Pipeline'}),
        tenantBVault    = buildConceptId({tenantId: 'tenant-b', name: 'Beta Vault'});

    const nodes = [
        {
            id         : tenantAPipeline,
            name       : 'Order Pipeline',
            tier       : 1,
            description: 'Tenant A order execution pipeline.',
            uniqueToNeo: false,
            tags       : ['orders'],
            aliases    : ['pipeline'],
            validated  : true,
            verifiedAt : '2026-12-01T00:00:00.000Z',
            tenant     : 'tenant-a',
            origin     : 'seed'
        },
        {
            id         : tenantARouter,
            name       : 'Alpha Router',
            tier       : 2,
            description: 'Tenant A private routing coordinator.',
            uniqueToNeo: false,
            tags       : ['routing'],
            aliases    : ['router'],
            validated  : true,
            verifiedAt : '2026-12-01T00:00:00.000Z',
            tenant     : 'tenant-a',
            origin     : 'seed'
        },
        {
            id         : tenantBPipeline,
            name       : 'Order Pipeline',
            tier       : 1,
            description: 'Tenant B confidential order pipeline.',
            uniqueToNeo: false,
            tags       : ['orders'],
            aliases    : ['pipeline'],
            validated  : true,
            verifiedAt : '2026-12-01T00:00:00.000Z',
            tenant     : 'tenant-b',
            origin     : 'seed'
        },
        {
            id         : tenantBVault,
            name       : 'Beta Vault',
            tier       : 2,
            description: 'Tenant B private secret vault coordinator.',
            uniqueToNeo: false,
            tags       : ['vault'],
            aliases    : ['vault'],
            validated  : true,
            verifiedAt : '2026-12-01T00:00:00.000Z',
            tenant     : 'tenant-b',
            origin     : 'seed'
        }
    ];

    const edges = [
        {source: tenantARouter,   target: tenantAPipeline,            type: 'REQUIRES',       tenant: 'tenant-a'},
        {source: tenantAPipeline, target: 'file:src/orders/Pipeline.mjs', type: 'IMPLEMENTED_BY', tenant: 'tenant-a', repoSlug: 'acme/orders'},
        {source: tenantBVault,    target: tenantBPipeline,            type: 'REQUIRES',       tenant: 'tenant-b'},
        {source: tenantBPipeline, target: 'file:src/orders/Pipeline.mjs', type: 'IMPLEMENTED_BY', tenant: 'tenant-b', repoSlug: 'beta/orders'},
        {source: tenantBVault,    target: 'file:src/orders/BetaSecret.mjs', type: 'IMPLEMENTED_BY', tenant: 'tenant-b', repoSlug: 'beta/orders'}
    ];

    return {
        nodes,
        edges,
        ids: {tenantAPipeline, tenantARouter, tenantBPipeline, tenantBVault}
    };
}

test.describe('Tenant-keyed concepts and tenant-gated concept walk (#473)', () => {
    let ConceptService, ConceptIngestor, ConceptDiscoveryService;
    let GraphService, GapInferenceEngine, SystemLifecycleService;
    let ChromaManager, QueryService, SearchService, TextEmbeddingService, OpenAiCompatible;

    let originalGetCollection, originalEmbedText, originalModel, originalGenerate;
    let originalIssuesDir, originalPullsDir;
    let tmpDirs = [];
    let spy;
    let capturedPrompts = [];

    function trackTmp(prefix) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tmpDirs.push(dir);
        return dir;
    }

    function resetGraphAndConcepts() {
        ConceptService.defaultConceptsDir = null;
        ConceptService.nodes.clear();
        ConceptService.edgesBySource.clear();
        ConceptService.edgesByTarget.clear();
        ConceptService.aliasIndex.clear();
        ConceptService.loaded = false;

        if (GraphService.db) {
            GraphService.db.nodes.clear();
            GraphService.db.edges.clear();
            GraphService.db.vicinityLoadedNodes.clear();
            if (GraphService.db.storage?.db) {
                GraphService.db.storage.clear();
                GraphService.db.storage.db.exec('DELETE FROM GraphLog');
                GraphService.db.lastSyncId = 0;
            }
        }
    }

    test.beforeAll(async () => {
        ConceptService          = (await import('../../../../../ai/services/ConceptService.mjs')).default;
        ConceptIngestor         = (await import('../../../../../ai/services/ingestion/ConceptIngestor.mjs')).default;
        ConceptDiscoveryService = (await import('../../../../../ai/services/ingestion/ConceptDiscoveryService.mjs')).default;
        GraphService            = (await import('../../../../../ai/services/memory-core/GraphService.mjs')).default;
        GapInferenceEngine      = (await import('../../../../../ai/services/graph/GapInferenceEngine.mjs')).default;
        SystemLifecycleService  = (await import('../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
        ChromaManager           = (await import('../../../../../ai/services/knowledge-base/ChromaManager.mjs')).default;
        QueryService            = (await import('../../../../../ai/services/knowledge-base/QueryService.mjs')).default;
        SearchService           = (await import('../../../../../ai/services/knowledge-base/SearchService.mjs')).default;
        TextEmbeddingService    = (await import('../../../../../ai/services/memory-core/TextEmbeddingService.mjs')).default;
        OpenAiCompatible        = (await import('../../../../../ai/provider/OpenAiCompatible.mjs')).default;

        if (!SystemLifecycleService._initPromise) {
            await SystemLifecycleService.initAsync();
        } else {
            await SystemLifecycleService.ready();
        }
    });

    test.beforeEach(() => {
        tmpDirs         = [];
        capturedPrompts = [];
        resetGraphAndConcepts();

        spy                   = createSpyCollection();
        originalGetCollection = ChromaManager.getKnowledgeBaseCollection;
        originalEmbedText     = TextEmbeddingService.embedText;
        originalModel         = SearchService.model;
        originalGenerate      = OpenAiCompatible.prototype.generate;
        originalIssuesDir     = ConceptDiscoveryService.issuesDir;
        originalPullsDir      = ConceptDiscoveryService.pullsDir;

        ChromaManager.getKnowledgeBaseCollection = async () => spy;
        TextEmbeddingService.embedText           = async () => [0.1, 0.2, 0.3];
        SearchService.model                      = {
            generateContent: async prompt => {
                capturedPrompts.push(String(prompt));
                return {response: {text: () => `SYNTHESIZED:${capturedPrompts.length}`}};
            }
        };
    });

    test.afterEach(() => {
        ChromaManager.getKnowledgeBaseCollection = originalGetCollection;
        TextEmbeddingService.embedText           = originalEmbedText;
        SearchService.model                      = originalModel;
        if (originalGenerate) OpenAiCompatible.prototype.generate = originalGenerate;
        if (originalIssuesDir === undefined) delete ConceptDiscoveryService.issuesDir; else ConceptDiscoveryService.issuesDir = originalIssuesDir;
        if (originalPullsDir  === undefined) delete ConceptDiscoveryService.pullsDir;  else ConceptDiscoveryService.pullsDir  = originalPullsDir;

        resetGraphAndConcepts();

        for (const dir of tmpDirs) {
            try { fs.rmSync(dir, {recursive: true, force: true}); } catch {}
        }
    });

    // ── AC-1: Tenant-qualified ID scheme, provenance, re-key migration, and readers ──

    test('AC-1: buildConceptId / parseConceptId encode tenant, optional repoSlug, and slug bijectively with provenance', () => {
        const tenantWide = buildConceptId({tenantId: 'tenant-a', name: 'Order Pipeline'});
        expect(tenantWide).toBe('concept:tenant-a::order-pipeline');
        expect(parseConceptId(tenantWide)).toEqual({
            tenant   : 'tenant-a',
            repoSlug : null,
            slug     : 'order-pipeline',
            qualified: true
        });

        const repoScoped = buildConceptId({tenantId: 'tenant-a', repoSlug: 'acme/orders', name: 'Order Pipeline'});
        expect(repoScoped).toBe('concept:tenant-a:acme/orders::order-pipeline');
        expect(parseConceptId(repoScoped)).toEqual({
            tenant   : 'tenant-a',
            repoSlug : 'acme/orders',
            slug     : 'order-pipeline',
            qualified: true
        });

        const specialTenant = buildConceptId({tenantId: 'org:1%alpha', repoSlug: 'org:repo/svc', name: 'Cache Layer'});
        expect(parseConceptId(specialTenant)).toEqual({
            tenant   : 'org:1%alpha',
            repoSlug : 'org:repo/svc',
            slug     : 'cache-layer',
            qualified: true
        });

        const fileNodeId = buildTenantFileNodeId({tenantId: 'tenant-a', repoSlug: 'acme/orders', relativePath: 'src/orders/Pipeline.mjs'});
        expect(fileNodeId).toBe('file:tenant-a:acme/orders::src/orders/Pipeline.mjs');
        expect(parseTenantFileNodeId(fileNodeId)).toEqual({
            tenant      : 'tenant-a',
            repoSlug    : 'acme/orders',
            relativePath: 'src/orders/Pipeline.mjs',
            qualified   : true
        });

        expect(resolveConceptProvenance({id: tenantWide, validated: true})).toEqual({
            tenant        : 'tenant-a',
            repoSlug      : null,
            origin        : CONCEPT_ORIGINS.SEED,
            discoveredFrom: null,
            discoveredAt  : null
        });

        const discovered = resolveConceptProvenance({
            id          : tenantWide,
            validated   : false,
            source      : 'epic-473',
            discoveredAt: '2026-12-26T00:00:00.000Z'
        });
        expect(discovered).toEqual({
            tenant        : 'tenant-a',
            repoSlug      : null,
            origin        : CONCEPT_ORIGINS.DISCOVERY,
            discoveredFrom: 'epic-473',
            discoveredAt  : '2026-12-26T00:00:00.000Z'
        });
    });

    test('AC-1: a concept spanning multiple repositories keeps one tenant-scoped node ID and carries edges to several repoSlugs', async () => {
        const tmpDir  = trackTmp('neo-473-multirepo-');
        const concept = buildConceptId({tenantId: 'tenant-a', name: 'Event Bus'});

        writeConceptStore(tmpDir, [{
            id         : concept,
            name       : 'Event Bus',
            tier       : 1,
            description: 'Cross-repository event bus.',
            uniqueToNeo: false,
            tags       : [],
            validated  : true,
            verifiedAt : '2026-12-01T00:00:00.000Z',
            tenant     : 'tenant-a',
            origin     : 'seed'
        }], [
            {source: concept, target: 'file:src/bus/Publisher.mjs', type: 'IMPLEMENTED_BY', tenant: 'tenant-a', repoSlug: 'acme/api'},
            {source: concept, target: 'file:src/bus/Consumer.mjs',  type: 'IMPLEMENTED_BY', tenant: 'tenant-a', repoSlug: 'acme/web'}
        ]);

        ConceptService.defaultConceptsDir = tmpDir;
        const loadStats = ConceptService.loadGraph();
        expect(loadStats.errors).toEqual([]);
        expect(loadStats.nodeCount).toBe(1);
        expect(loadStats.edgeCount).toBe(2);

        const syncStats = await ConceptIngestor.syncConceptsToGraph();
        expect(syncStats.conceptsUpserted).toBe(1);
        expect(syncStats.edgesAdded).toBe(2);

        const outbound = GraphService.db.edges.getByIndex('source', concept);
        expect(outbound).toHaveLength(2);
        expect(outbound.map(e => e.target).sort()).toEqual([
            'file:tenant-a:acme/api::src/bus/Publisher.mjs',
            'file:tenant-a:acme/web::src/bus/Consumer.mjs'
        ]);
        expect(outbound.map(e => e.properties?.repoSlug).sort()).toEqual(['acme/api', 'acme/web']);
    });

    test('AC-1: rekeyConceptStore migrates nodes.jsonl + edges.jsonl cleanly with 0 dangling references, is idempotent, fails closed on dangling edges, and all readers consume the migrated store', async () => {
        const migratedDir = trackTmp('neo-473-rekey-');
        fs.copyFileSync(path.join(FIXTURE_DIR, 'nodes.jsonl'), path.join(migratedDir, 'nodes.jsonl'));
        fs.copyFileSync(path.join(FIXTURE_DIR, 'edges.jsonl'), path.join(migratedDir, 'edges.jsonl'));

        // Run via CLI subprocess to exercise the one-shot migration entrypoint and printed counts
        const proc = spawnSync(
            process.execPath,
            ['./ai/scripts/migrations/rekeyConceptStore.mjs', '--concepts-dir', migratedDir, '--tenant', DEFAULT_CONCEPT_TENANT_ID],
            {cwd: REPO_ROOT, encoding: 'utf8'}
        );
        expect(proc.status, proc.stderr).toBe(0);

        const report = JSON.parse(proc.stdout);
        expect(report.ok).toBe(true);
        expect(report.written).toBe(true);
        expect(report.nodesBefore).toBe(65);
        expect(report.nodesAfter).toBe(65);
        expect(report.edgesBefore).toBe(182);
        expect(report.edgesAfter).toBe(182);
        expect(report.rekeyedNodes).toBe(65);
        expect(report.danglingReferences).toBe(0);

        // Verify idempotency on second run
        const secondRun = rekeyConceptStore({conceptsDir: migratedDir, defaultTenant: DEFAULT_CONCEPT_TENANT_ID});
        expect(secondRun.ok).toBe(true);
        expect(secondRun.rekeyedNodes).toBe(0);
        expect(secondRun.rekeyedEdges).toBe(0);
        expect(secondRun.danglingReferences).toBe(0);

        // Fail-closed check: dangling concept edge refuses write and reports non-zero danglingReferences
        const brokenDir = trackTmp('neo-473-broken-rekey-');
        writeConceptStore(
            brokenDir,
            [{id: 'only-node', name: 'Only Node', tier: 1, description: 'ok', uniqueToNeo: false, tags: []}],
            [{source: 'only-node', target: 'missing-concept', type: 'DEPENDS_ON'}]
        );
        const beforeBroken = fs.readFileSync(path.join(brokenDir, 'nodes.jsonl'), 'utf8');
        const brokenReport = rekeyConceptStore({conceptsDir: brokenDir, defaultTenant: DEFAULT_CONCEPT_TENANT_ID});
        expect(brokenReport.ok).toBe(false);
        expect(brokenReport.written).toBe(false);
        expect(brokenReport.danglingReferences).toBe(1);
        expect(fs.readFileSync(path.join(brokenDir, 'nodes.jsonl'), 'utf8')).toBe(beforeBroken);

        // Reader 1: ConceptService loads all 65 re-keyed nodes and 182 edges with 0 errors + provenance
        ConceptService.defaultConceptsDir = migratedDir;
        const loadStats = ConceptService.loadGraph();
        expect(loadStats.nodeCount).toBe(65);
        expect(loadStats.edgeCount).toBe(182);
        expect(loadStats.errors).toEqual([]);
        const firstNode = ConceptService.nodes.values().next().value;
        expect(firstNode.id.startsWith('concept:neo-shared::')).toBe(true);
        expect(firstNode.tenant).toBe('neo-shared');
        expect(['seed', 'discovery']).toContain(firstNode.origin);

        // Reader 2: ConceptIngestor projects all 65 tenant-qualified nodes into SQLite GraphService
        const syncStats = await ConceptIngestor.syncConceptsToGraph();
        expect(syncStats.conceptsUpserted).toBe(65);
        expect(GraphService.getNodeRecord({id: firstNode.id})?.properties?.tenantId).toBe('neo-shared');

        // Reader 3: GapInferenceEngine runs cleanly over tenant-qualified CONCEPT nodes
        await expect(GapInferenceEngine.inferConceptGraphGaps()).resolves.toBeUndefined();

        // Reader 4: conceptAnchoredRetrieval resolves re-keyed concept IDs by normalized cluster key
        const resolved = resolveConcepts({graphService: GraphService, query: 'golden path'});
        expect(resolved.length).toBeGreaterThan(0);
        expect(resolved[0].members.some(id => id.startsWith('concept:neo-shared::'))).toBe(true);

        // Reader 5: conceptSliceBuilder recognizes tenant-qualified IDs and filters by tenantId
        const slice = buildConceptSlice({
            graphService: GraphService,
            tenantId    : 'neo-shared'
        });
        expect(slice.edgeDeltas.length).toBeGreaterThan(0);
        expect(slice.edgeDeltas.some(d => String(d.source).startsWith('concept:neo-shared::'))).toBe(true);
        const isolatedSlice = buildConceptSlice({
            graphService : GraphService,
            tenantId     : 'tenant-foreign',
            includeShared: false
        });
        expect(isolatedSlice.edgeDeltas).toEqual([]);

        // Reader 6: backup/restore flat concepts substrate round-trips the migrated store cleanly
        const bundleDir  = trackTmp('neo-473-bundle-');
        const restoreDir = trackTmp('neo-473-restored-');
        for (const subdir of ['kb', 'mc', 'graph', 'concepts', 'trajectories']) {
            fs.mkdirSync(path.join(bundleDir, subdir), {recursive: true});
        }
        fs.writeFileSync(path.join(bundleDir, 'kb', 'knowledge-base-backup-2026.jsonl'), '{"id":"kb-1","embedding":[0.1],"metadata":{"k":"class"},"document":"kb-doc"}\n');
        fs.writeFileSync(path.join(bundleDir, 'mc', 'memory-backup-2026.jsonl'), '{"id":"m-1","embedding":[0.2],"metadata":{"t":"prompt"},"document":"mem-doc"}\n');
        fs.writeFileSync(path.join(bundleDir, 'mc', 'summaries-backup-2026.jsonl'), '{"id":"s-1","embedding":[0.3],"metadata":{"cat":"feat"},"document":"sum-doc"}\n');
        fs.writeFileSync(path.join(bundleDir, 'graph', 'graph-backup-2026.jsonl'), '{"type":"node","data":{"id":"n-1"}}\n');
        fs.writeFileSync(path.join(bundleDir, 'trajectories', 'trajectories.jsonl'), '{"turn":1}\n');
        fs.copyFileSync(path.join(migratedDir, 'nodes.jsonl'), path.join(bundleDir, 'concepts', 'nodes.jsonl'));
        fs.copyFileSync(path.join(migratedDir, 'edges.jsonl'), path.join(bundleDir, 'concepts', 'edges.jsonl'));
        fs.writeFileSync(path.join(bundleDir, 'bundle-meta.json'), JSON.stringify({
            bundleVersion: 1,
            timestamp    : '2026-12-26T00-00-00.000Z',
            completedAt  : '2026-12-26T00:00:01.000Z',
            subsystems   : {kb: 1, mc: 2, graph: 1, concepts: {copied: 2}, trajectories: {copied: 1}},
            integrity    : [{subsystem: 'kb', status: 'pass'}],
            topology     : {
                shared_topology: true,
                kbChromaCoords : {host: 'localhost', port: 8000, path: '/tmp/kb'},
                mcChromaCoords : {host: 'localhost', port: 8000, dataDir: '/tmp/mc'}
            }
        }), 'utf8');

        const restoreRes = await runRestore({
            bundleRoot           : bundleDir,
            mode                 : 'merge',
            onlySubstrate        : ['concepts'],
            conceptsTargetDir    : restoreDir,
            expectedDimension    : 1,
            forceTopologyMismatch: true,
            logger               : {log: () => {}, warn: () => {}, error: () => {}}
        });
        expect(restoreRes.subsystems.concepts.copied).toBe(2);

        ConceptService.defaultConceptsDir = restoreDir;
        const restoredStats = ConceptService.loadGraph();
        expect(restoredStats.nodeCount).toBe(65);
        expect(restoredStats.edgeCount).toBe(182);
        expect(restoredStats.errors).toEqual([]);
    });

    // ── AC-2: Two-tenant isolation fixture ──

    test('AC-2: two tenants declaring identical concept name, alias, and relative file path stay completely isolated across discovery, query_documents, ask/conceptWalk, and deletion', async () => {
        const tmpDir  = trackTmp('neo-473-two-tenant-');
        const fixture = buildTwoTenantFixture();

        writeConceptStore(tmpDir, fixture.nodes, fixture.edges);
        ConceptService.defaultConceptsDir = tmpDir;

        const loadStats = ConceptService.loadGraph();
        expect(loadStats.errors).toEqual([]);
        expect(loadStats.nodeCount).toBe(4);
        expect(loadStats.edgeCount).toBe(5);

        // Distinct tenant-keyed IDs and isolated alias lookup
        expect(fixture.ids.tenantAPipeline).not.toBe(fixture.ids.tenantBPipeline);
        expect(ConceptService.resolveAlias('pipeline', {tenant: 'tenant-a'})?.id).toBe(fixture.ids.tenantAPipeline);
        expect(ConceptService.resolveAlias('pipeline', {tenant: 'tenant-b'})?.id).toBe(fixture.ids.tenantBPipeline);
        expect(ConceptService.resolveAlias('vault',    {tenant: 'tenant-a'})).toBeNull();
        expect(ConceptService.resolveAlias('router',   {tenant: 'tenant-b'})).toBeNull();

        // Sync both tenants into the shared SQLite graph
        await ConceptIngestor.syncConceptsToGraph();

        // Seed Chroma spy collection with same relative file path under both tenants
        spy.seed('doc-a-pipeline', {
            tenantId: 'tenant-a',
            repoSlug: 'acme/orders',
            source  : 'src/orders/Pipeline.mjs',
            name    : 'Pipeline',
            type    : 'src',
            content : 'TENANT_A_PIPELINE_IMPL'
        }, 'TENANT_A_PIPELINE_IMPL');
        spy.seed('doc-b-pipeline', {
            tenantId: 'tenant-b',
            repoSlug: 'beta/orders',
            source  : 'src/orders/Pipeline.mjs',
            name    : 'Pipeline',
            type    : 'src',
            content : 'TENANT_B_PIPELINE_IMPL'
        }, 'TENANT_B_PIPELINE_IMPL');
        spy.seed('doc-b-secret', {
            tenantId: 'tenant-b',
            repoSlug: 'beta/orders',
            source  : 'src/orders/BetaSecret.mjs',
            name    : 'BetaSecret',
            type    : 'src',
            content : 'TENANT_B_VAULT_SECRET'
        }, 'TENANT_B_VAULT_SECRET');

        // 1. Discovery dedupe stays tenant-isolated: Tenant A having "Alpha Router" does NOT block Tenant B from discovering "Alpha Router"
        OpenAiCompatible.prototype.generate = async () => ({
            content: JSON.stringify({
                candidates: [
                    {id: 'alpha-router', name: 'Alpha Router', description: 'Tenant B own router', reasoning: 'domain concept', aliases: ['router']},
                    {id: 'beta-vault',   name: 'Beta Vault',   description: 'dup inside tenant B', reasoning: 'dup',            aliases: []}
                ]
            })
        });
        const longBody       = 'Architectural discussion about Alpha Router and Beta Vault in multi-tenant ordering. '.repeat(10);
        const discoveredForB = await ConceptDiscoveryService.extractConceptsFromSource('epic-900', longBody, {tenant: 'tenant-b'});
        expect(discoveredForB).toHaveLength(1);
        expect(discoveredForB[0]).toMatchObject({
            id            : 'concept:tenant-b::alpha-router',
            tenant        : 'tenant-b',
            origin        : 'discovery',
            discoveredFrom: 'epic-900'
        });
        expect(typeof discoveredForB[0].discoveredAt).toBe('string');

        // 2. query_documents under Tenant A vs Tenant B isolates same relative source path
        const qA = await RequestContextService.run({userId: 'user-a', tenantId: 'tenant-a'}, () =>
            QueryService.queryDocuments({query: 'order pipeline', includeMetadata: true})
        );
        expect(qA.results.map(r => r.metadata?.content)).toEqual(['TENANT_A_PIPELINE_IMPL']);

        const qB = await RequestContextService.run({userId: 'user-b', tenantId: 'tenant-b'}, () =>
            QueryService.queryDocuments({query: 'order pipeline', includeMetadata: true})
        );
        expect(qB.results.map(r => r.metadata?.content).sort()).toEqual(['TENANT_B_PIPELINE_IMPL', 'TENANT_B_VAULT_SECRET']);

        // 3. Force conceptWalk rescue (empty flat query) and verify ask() + conceptWalk isolation in both directions
        spy.setEmptyQuery(true);
        capturedPrompts = [];

        const askA = await RequestContextService.run({userId: 'user-a', tenantId: 'tenant-a'}, () =>
            SearchService.ask({query: 'alpha router beta vault', conceptWalk: true})
        );
        expect(askA.conceptWalk.resolvedConcepts).toContain('alpha-router');
        expect(askA.conceptWalk.resolvedConcepts).not.toContain('beta-vault');
        expect(askA.references.map(r => r.source)).toEqual(['src/orders/Pipeline.mjs']);
        expect(JSON.stringify(askA.references)).not.toContain('beta-vault');
        expect(JSON.stringify(askA.references)).not.toContain('tenant-b');
        expect(capturedPrompts[0]).toContain('TENANT_A_PIPELINE_IMPL');
        expect(capturedPrompts[0]).not.toContain('TENANT_B_PIPELINE_IMPL');
        expect(capturedPrompts[0]).not.toContain('TENANT_B_VAULT_SECRET');

        capturedPrompts = [];
        const askB = await RequestContextService.run({userId: 'user-b', tenantId: 'tenant-b'}, () =>
            SearchService.ask({query: 'alpha router beta vault', conceptWalk: true})
        );
        expect(askB.conceptWalk.resolvedConcepts).toContain('beta-vault');
        expect(askB.conceptWalk.resolvedConcepts).not.toContain('alpha-router');
        expect(askB.references.map(r => r.source).sort()).toEqual(['src/orders/BetaSecret.mjs', 'src/orders/Pipeline.mjs']);
        expect(JSON.stringify(askB.references)).not.toContain('alpha-router');
        expect(JSON.stringify(askB.references)).not.toContain('tenant-a');
        expect(capturedPrompts[0]).toContain('TENANT_B_PIPELINE_IMPL');
        expect(capturedPrompts[0]).toContain('TENANT_B_VAULT_SECRET');
        expect(capturedPrompts[0]).not.toContain('TENANT_A_PIPELINE_IMPL');

        // 4. Delete Tenant A and prove Tenant B remains completely intact across JSONL, aliases, graph, and ask
        const delReport = ConceptService.deleteTenantConcepts({tenant: 'tenant-a', graphService: GraphService});
        expect(delReport.ok).toBe(true);
        expect(delReport.written).toBe(true);
        expect(delReport.deletedNodes).toBe(2);
        expect(delReport.deletedEdges).toBe(2);
        expect(delReport.remainingNodes).toBe(2);
        expect(delReport.remainingEdges).toBe(3);
        expect(delReport.graph.deletedNodes).toBeGreaterThanOrEqual(2);

        expect(ConceptService.resolveAlias('pipeline', {tenant: 'tenant-a'})).toBeNull();
        expect(ConceptService.resolveAlias('pipeline', {tenant: 'tenant-b'})?.id).toBe(fixture.ids.tenantBPipeline);
        expect(ConceptService.getSummary({tenant: 'tenant-a'}).totalConcepts).toBe(0);
        expect(ConceptService.getSummary({tenant: 'tenant-b'}).totalConcepts).toBe(2);

        capturedPrompts = [];
        const askBAfterDeleteA = await RequestContextService.run({userId: 'user-b', tenantId: 'tenant-b'}, () =>
            SearchService.ask({query: 'beta vault', conceptWalk: true})
        );
        expect(askBAfterDeleteA.conceptWalk.resolvedConcepts).toContain('beta-vault');
        expect(askBAfterDeleteA.references.map(r => r.source).sort()).toEqual(['src/orders/BetaSecret.mjs', 'src/orders/Pipeline.mjs']);
        expect(capturedPrompts[0]).toContain('TENANT_B_PIPELINE_IMPL');
    });

    // ── AC-3: Same-principal dual-membership tenant gate ──

    test('AC-3: one principal holding memberships in BOTH tenant-a and tenant-b is strictly gated by tenantId (not only userId) across reads, walk, ask, and delete', async () => {
        const tmpDir  = trackTmp('neo-473-dual-principal-');
        const fixture = buildTwoTenantFixture();

        writeConceptStore(tmpDir, fixture.nodes, fixture.edges);
        ConceptService.defaultConceptsDir = tmpDir;
        ConceptService.loadGraph();

        // Sync ALL concepts while owned by ONE principal (`principal-dual`), including a team-visible
        // marker on Tenant B's private intermediate node to prove neither matching `userId` nor
        // `visibility: 'team'` can cross the tenantId gate.
        await RequestContextService.run({userId: 'principal-dual'}, async () => {
            await ConceptIngestor.syncConceptsToGraph();
        });

        GraphService.upsertNode({
            id        : fixture.ids.tenantBVault,
            type      : 'CONCEPT',
            name      : 'Beta Vault',
            properties: {
                userId    : 'principal-dual',
                visibility: 'team',
                tenantId  : 'tenant-b',
                tenant    : 'tenant-b'
            }
        });

        // Both Chroma chunks carry the same source path and same principal author, differing only in tenantId
        spy.seed('dual-a-pipeline', {
            tenantId: 'tenant-a',
            userId  : 'principal-dual',
            repoSlug: 'acme/orders',
            source  : 'src/orders/Pipeline.mjs',
            name    : 'Pipeline',
            type    : 'src',
            content : 'DUAL_PRINCIPAL_TENANT_A_DATA'
        }, 'DUAL_PRINCIPAL_TENANT_A_DATA');
        spy.seed('dual-b-pipeline', {
            tenantId: 'tenant-b',
            userId  : 'principal-dual',
            repoSlug: 'beta/orders',
            source  : 'src/orders/Pipeline.mjs',
            name    : 'Pipeline',
            type    : 'src',
            content : 'DUAL_PRINCIPAL_TENANT_B_DATA'
        }, 'DUAL_PRINCIPAL_TENANT_B_DATA');
        spy.seed('dual-b-secret', {
            tenantId: 'tenant-b',
            userId  : 'principal-dual',
            repoSlug: 'beta/orders',
            source  : 'src/orders/BetaSecret.mjs',
            name    : 'BetaSecret',
            type    : 'src',
            content : 'DUAL_PRINCIPAL_TENANT_B_SECRET'
        }, 'DUAL_PRINCIPAL_TENANT_B_SECRET');

        // Same principal querying Tenant A excludes ALL of Tenant B
        spy.setEmptyQuery(true);
        const aCheck = await RequestContextService.run({userId: 'principal-dual', tenantId: 'tenant-a'}, async () => {
            const listed   = GraphService.listNodeRecordsByType({type: 'CONCEPT'}).records.map(r => r.id);
            const resolved = resolveConcepts({graphService: GraphService, query: 'alpha router beta vault order pipeline'});
            const walked   = await enrichWithConceptWalk({
                graphService         : GraphService,
                query                : 'alpha router beta vault',
                candidates           : [],
                conceptWalk          : true,
                getCandidateId       : ref => ref.source,
                traversableNodeLabels: ['FILE'],
                traversableLabels    : ['CONCEPT'],
                traversableEdgeTypes : CONCEPT_EXPANSION_EDGE_TYPES,
                terminalEdgeTypes    : KB_TERMINAL_EDGE_TYPES,
                resolveCandidate     : ({nodeId}) => ({source: nodeId})
            });
            const askRes = await SearchService.ask({query: 'alpha router beta vault', conceptWalk: true});
            return {listed, resolved, walked, askRes};
        });

        expect(aCheck.listed.sort()).toEqual([fixture.ids.tenantARouter, fixture.ids.tenantAPipeline].sort());
        expect(aCheck.resolved.map(c => c.clusterKey)).not.toContain('beta-vault');
        expect(aCheck.walked.event.resolvedConcepts).toContain('alpha-router');
        expect(aCheck.walked.event.resolvedConcepts).not.toContain('beta-vault');
        expect(JSON.stringify(aCheck.walked.candidates)).not.toContain('tenant-b');
        expect(aCheck.askRes.conceptWalk.resolvedConcepts).toContain('alpha-router');
        expect(aCheck.askRes.conceptWalk.resolvedConcepts).not.toContain('beta-vault');
        expect(JSON.stringify(aCheck.askRes.references)).not.toContain('beta-vault');
        expect(JSON.stringify(aCheck.askRes.references)).not.toContain('tenant-b');
        expect(capturedPrompts.at(-1)).toContain('DUAL_PRINCIPAL_TENANT_A_DATA');
        expect(capturedPrompts.at(-1)).not.toContain('DUAL_PRINCIPAL_TENANT_B_DATA');
        expect(capturedPrompts.at(-1)).not.toContain('DUAL_PRINCIPAL_TENANT_B_SECRET');

        // Same principal querying Tenant B excludes ALL of Tenant A (exact mirror)
        const bCheck = await RequestContextService.run({userId: 'principal-dual', tenantId: 'tenant-b'}, async () => {
            const listed   = GraphService.listNodeRecordsByType({type: 'CONCEPT'}).records.map(r => r.id);
            const resolved = resolveConcepts({graphService: GraphService, query: 'alpha router beta vault order pipeline'});
            const askRes   = await SearchService.ask({query: 'alpha router beta vault', conceptWalk: true});
            return {listed, resolved, askRes};
        });

        expect(bCheck.listed.sort()).toEqual([fixture.ids.tenantBVault, fixture.ids.tenantBPipeline].sort());
        expect(bCheck.resolved.map(c => c.clusterKey)).not.toContain('alpha-router');
        expect(bCheck.askRes.conceptWalk.resolvedConcepts).toContain('beta-vault');
        expect(bCheck.askRes.conceptWalk.resolvedConcepts).not.toContain('alpha-router');
        expect(JSON.stringify(bCheck.askRes.references)).not.toContain('alpha-router');
        expect(JSON.stringify(bCheck.askRes.references)).not.toContain('tenant-a');
        expect(capturedPrompts.at(-1)).toContain('DUAL_PRINCIPAL_TENANT_B_DATA');
        expect(capturedPrompts.at(-1)).toContain('DUAL_PRINCIPAL_TENANT_B_SECRET');
        expect(capturedPrompts.at(-1)).not.toContain('DUAL_PRINCIPAL_TENANT_A_DATA');

        // Same principal deleting Tenant A removes ONLY Tenant A and leaves principal-dual's Tenant B intact
        const delA = await RequestContextService.run({userId: 'principal-dual', tenantId: 'tenant-a'}, () =>
            ConceptService.deleteTenantConcepts({tenant: 'tenant-a', graphService: GraphService})
        );
        expect(delA.ok).toBe(true);
        expect(delA.deletedNodes).toBe(2);
        expect(delA.remainingNodes).toBe(2);

        const bAfterDeleteA = await RequestContextService.run({userId: 'principal-dual', tenantId: 'tenant-b'}, () =>
            GraphService.listNodeRecordsByType({type: 'CONCEPT'}).records.map(r => r.id)
        );
        expect(bAfterDeleteA.sort()).toEqual([fixture.ids.tenantBVault, fixture.ids.tenantBPipeline].sort());
    });

    // ── AC-4 & AC-5: Declared plane-member leaf + discovery sink safety ──

    test('AC-4 & AC-5: ConceptDiscoveryService sink resolves strictly under AiConfig.conceptsDir, refuses repository paths, and orchestrator/importConceptEdges no longer assign defaultConceptsDir', async () => {
        const disposablePlane    = trackTmp('neo-473-plane-');
        const disposableConcepts = path.join(disposablePlane, 'concepts');
        fs.mkdirSync(disposableConcepts, {recursive: true});

        // Clean subprocess proves both ConceptService and ConceptDiscoveryService read AiConfig.conceptsDir
        // at the use site with defaultConceptsDir left null.
        const probeCode = `
            import Neo from 'neo.mjs/src/Neo.mjs';
            import * as core from 'neo.mjs/src/core/_export.mjs';
            import ConceptService from './ai/services/ConceptService.mjs';
            import ConceptDiscoveryService from './ai/services/ingestion/ConceptDiscoveryService.mjs';
            const result = {
                defaultConceptsDir: ConceptService.defaultConceptsDir,
                serviceDir        : ConceptService.getConceptsDir(),
                sink              : ConceptDiscoveryService.resolveConceptsSink()
            };
            process.stdout.write(JSON.stringify(result));
        `;
        const proc = spawnSync(process.execPath, ['--input-type=module', '--eval', probeCode], {
            cwd     : REPO_ROOT,
            encoding: 'utf8',
            env     : {
                ...process.env,
                NEO_PLANE_DATA_ROOT: disposablePlane,
                NEO_CONCEPTS_DIR   : disposableConcepts
            }
        });
        expect(proc.status, proc.stderr).toBe(0);
        const probed = JSON.parse(proc.stdout);
        expect(probed.defaultConceptsDir).toBeNull();
        expect(probed.serviceDir).toBe(disposableConcepts);
        expect(probed.sink.conceptsDir).toBe(disposableConcepts);
        expect(probed.sink.nodesPath).toBe(path.join(disposableConcepts, 'nodes.jsonl'));

        // Discovery sink MUST refuse repository paths and never write into repo checkout directories
        const repoRoot             = path.resolve(AiConfig.neoRootDir);
        const forbiddenRepoTargets = [
            repoRoot,
            path.join(repoRoot, 'resources', 'content', 'concepts'),
            path.join(repoRoot, 'src', 'concepts'),
            path.join(repoRoot, 'ai', 'concepts'),
            path.join(repoRoot, 'learn', 'concepts')
        ];

        for (const forbidden of forbiddenRepoTargets) {
            ConceptService.defaultConceptsDir = forbidden;
            expect(() => ConceptDiscoveryService.resolveConceptsSink(), forbidden).toThrow(/Refusing concept write targeting repository/);
            await expect(
                ConceptDiscoveryService.appendCandidates([{id: 'must-not-land-in-repo', name: 'Bad'}])
            ).rejects.toThrow(/Refusing concept write targeting repository/);
            expect(fs.existsSync(path.join(forbidden, 'nodes.jsonl'))).toBe(false);
        }

        // Valid discovery write lands strictly inside `<conceptsDir>/nodes.jsonl` with provenance
        writeConceptStore(disposableConcepts, [], []);
        ConceptService.defaultConceptsDir = disposableConcepts;
        ConceptService.loadGraph();
        OpenAiCompatible.prototype.generate = async () => ({
            content: JSON.stringify({
                candidates: [{
                    id         : 'safe-plane-sink',
                    name       : 'Safe Plane Sink',
                    description: 'Lands strictly under the declared concepts plane-member leaf.',
                    reasoning  : 'Verifies plane-bound discovery sink.',
                    aliases    : []
                }]
            })
        });
        const extracted = await ConceptDiscoveryService.extractConceptsFromSource(
            'sink-safety-test',
            'Architectural discussion about Safe Plane Sink placement under the plane data root. '.repeat(10),
            {tenant: 'tenant-a'}
        );
        expect(extracted).toHaveLength(1);
        await ConceptDiscoveryService.appendCandidates(extracted);
        const writtenLines = fs.readFileSync(path.join(disposableConcepts, 'nodes.jsonl'), 'utf8').trim().split('\n');
        expect(writtenLines).toHaveLength(1);
        expect(JSON.parse(writtenLines[0])).toMatchObject({
            id            : 'concept:tenant-a::safe-plane-sink',
            tenant        : 'tenant-a',
            origin        : 'discovery',
            discoveredFrom: 'sink-safety-test'
        });

        // AC-4 static guard: neither orchestrator daemon nor importConceptEdges assigns defaultConceptsDir
        const daemonSource = fs.readFileSync(path.join(REPO_ROOT, 'ai/daemons/orchestrator/daemon.mjs'), 'utf8');
        const importSource = fs.readFileSync(path.join(REPO_ROOT, 'ai/scripts/maintenance/importConceptEdges.mjs'), 'utf8');
        expect(daemonSource).not.toMatch(/ConceptService\.defaultConceptsDir\s*=/);
        expect(importSource).not.toMatch(/ConceptService\.defaultConceptsDir\s*=/);
    });

    // ── What a re-key and a second tenant leave behind ──

    /** @summary Runs `run` as one tenant's user, with the concept store of `dir`. */
    const asTenant = (tenantId, run) => RequestContextService.run({userId: `user-${tenantId}`, tenantId}, run),
        useStore   = dir => { ConceptService.defaultConceptsDir = dir; const load = ConceptService.loadGraph; ConceptService.loadGraph = () => load.call(ConceptService, path.join(dir, 'nodes.jsonl'), path.join(dir, 'edges.jsonl')); return () => { ConceptService.loadGraph = load } },
        count      = (table, where = '1 = 1') => GraphService.db.storage.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;

    test('after the re-key the graph holds every concept once, with the links it had', async () => {
        const dir = trackTmp('rekey-graph-'), done = useStore(dir);
        for (const name of ['nodes.jsonl', 'edges.jsonl']) fs.copyFileSync(path.join(FIXTURE_DIR, name), path.join(dir, name));

        try {
            await ConceptIngestor.syncConceptsToGraph();
            const before = count('Nodes', "json_extract(data, '$.label') = 'CONCEPT'");
            GraphService.upsertGlobalNode({id: 'MESSAGE:one', type: 'MESSAGE', name: 'one'});
            GraphService.linkNodes('MESSAGE:one', 'multi-threading', 'TAGGED_CONCEPT');

            expect(rekeyConceptStore({conceptsDir: dir, defaultTenant: DEFAULT_CONCEPT_TENANT_ID}).ok).toBe(true);
            await ConceptIngestor.syncConceptsToGraph();

            expect(count('Nodes', "json_extract(data, '$.label') = 'CONCEPT'")).toBe(before);
            expect(JSON.stringify(GraphService.getNeighbors({id: buildConceptId({tenantId: DEFAULT_CONCEPT_TENANT_ID, name: 'multi-threading'})}))).toContain('MESSAGE:one')
        } finally { done() }
    });

    test('a tag and an id made up in a session land at the core or at the session\'s own tenant', async () => {
        const {canonicalizeSemanticGraphNodeId, canonicalizeTaggedConceptIds} = await import('../../../../../ai/services/graph/conceptSpineCanonicalization.mjs');

        expect(parseConceptId(canonicalizeTaggedConceptIds(['Golden Path'])[0]).qualified).toBe(true);
        expect(await asTenant('tenant-a', () => canonicalizeSemanticGraphNodeId({id: 'concept:tenant-b::planted', type: 'CONCEPT', name: 'planted'}))).not.toContain('tenant-b::')
    });

    test('a tenant that strengthens a link of the core does not take it away from the others', async () => {
        const [one, two] = ['Core One', 'Core Two'].map(name => { const id = buildConceptId({tenantId: DEFAULT_CONCEPT_TENANT_ID, name}); GraphService.upsertGlobalNode({id, type: 'CONCEPT', name}); return id }),
            sees         = () => asTenant('tenant-b', () => JSON.stringify(GraphService.getNeighbors({id: one})).includes(two));

        GraphService.linkNodes(one, two, 'RELATES_TO');
        expect(await sees()).toBe(true);
        await asTenant('tenant-a', () => GraphService.linkNodes(one, two, 'RELATES_TO'));
        expect(await sees()).toBe(true);
        ConceptService.deleteTenantConcepts({tenant: 'tenant-a', graphService: GraphService});
        expect(await sees()).toBe(true)
    });

    test('neither another tenant nor a request without a login learns what a tenant keeps private', async () => {
        const dir = trackTmp('private-'), done = useStore(dir), vault = buildConceptId({tenantId: 'tenant-b', name: 'Beta Vault'});
        writeConceptStore(dir, [{id: vault, name: 'Beta Vault', tier: 2, description: 'private', tenant: 'tenant-b', origin: 'seed'}], [{source: vault, target: 'ext:acme-takeover-target', type: 'ANALOGOUS_TO', tenant: 'tenant-b'}]);

        try {
            await ConceptIngestor.syncConceptsToGraph();
            expect((await asTenant('tenant-a', () => GraphService.searchNodes({query: 'takeover'}))).nodes).toEqual([]);
            expect((await RequestContextService.run({}, () => GraphService.searchNodes({query: 'Beta Vault'}))).nodes).toEqual([])
        } finally { done() }
    });

    test('daemon context reads across tenants while unauthenticated requests see core only, and tenant deletion cleans ext stubs', async () => {
        const
            dir   = trackTmp('daemon-scope-'),
            done  = useStore(dir),
            core  = buildConceptId({tenantId: DEFAULT_CONCEPT_TENANT_ID, name: 'Core Signal'}),
            vault = buildConceptId({tenantId: 'tenant-b', name: 'Beta Vault'});

        writeConceptStore(dir, [
            {id: core,  name: 'Core Signal', tier: 1, description: 'shared core', tenant: DEFAULT_CONCEPT_TENANT_ID, origin: 'seed'},
            {id: vault, name: 'Beta Vault',  tier: 2, description: 'private b',   tenant: 'tenant-b',                origin: 'seed'}
        ], [
            {source: vault, target: 'ext:acme-takeover-target', type: 'ANALOGOUS_TO', tenant: 'tenant-b'}
        ]);

        try {
            await ConceptIngestor.syncConceptsToGraph();

            // Unauthenticated request without login sees core only, never tenant-b.
            expect(RequestContextService.run({}, () => GraphService.searchNodes({query: 'Core Signal'})).nodes.map(n => n.id)).toEqual([core]);
            expect(RequestContextService.run({}, () => GraphService.searchNodes({query: 'Beta Vault'})).nodes).toEqual([]);
            expect(RequestContextService.run({}, () => GraphService.searchNodes({query: 'takeover'})).nodes).toEqual([]);

            // Explicit daemon context declares itself a daemon and can inspect across tenants.
            expect(RequestContextService.runAsDaemon(() => GraphService.searchNodes({query: 'Beta Vault'})).nodes.map(n => n.id)).toEqual([vault]);
            expect(RequestContextService.runAsDaemon(() => GraphService.searchNodes({query: 'takeover'})).nodes.map(n => n.id)).toEqual(['ext:tenant-b::acme-takeover-target']);

            // Deleting tenant-b also removes its tenant-scoped EXT stub while preserving core.
            ConceptService.deleteTenantConcepts({tenant: 'tenant-b', graphService: GraphService});
            expect(RequestContextService.runAsDaemon(() => GraphService.searchNodes({query: 'takeover'})).nodes).toEqual([]);
            expect(RequestContextService.run({}, () => GraphService.searchNodes({query: 'Core Signal'})).nodes.map(n => n.id)).toEqual([core]);
        } finally { done() }
    });

    test('Depth Floor guards: gap handoff, KB FAQ concept lookup, and KB walk file gate never mix core and tenant scopes', async () => {
        const
            KBRecorderService = (await import('../../../../../ai/services/knowledge-base/KBRecorderService.mjs')).default,
            dir               = trackTmp('depth-floor-'),
            done              = useStore(dir),
            coreConcept       = buildConceptId({tenantId: DEFAULT_CONCEPT_TENANT_ID, name: 'Shared Core Concept'}),
            tenantAConcept    = buildConceptId({tenantId: 'tenant-a', name: 'Alpha Custom Base'}),
            tenantBConcept    = buildConceptId({tenantId: 'tenant-b', name: 'Beta Secret Vault'});

        writeConceptStore(dir, [
            {id: coreConcept,    name: 'Shared Core Concept', tier: 1, description: 'shared core',    tenant: DEFAULT_CONCEPT_TENANT_ID, origin: 'seed', validated: true},
            {id: tenantAConcept, name: 'Alpha Custom Base',   tier: 1, description: 'tenant a base',  tenant: 'tenant-a',                origin: 'seed', validated: true},
            {id: tenantBConcept, name: 'Beta Secret Vault',   tier: 1, description: 'tenant b vault', tenant: 'tenant-b',                origin: 'seed', validated: true}
        ], [
            // Tenant A references src/core/Base.mjs without repoSlug; only core (neo-shared) has a KB doc at that path.
            {source: tenantAConcept, target: 'file:src/core/Base.mjs', type: 'IMPLEMENTED_BY', tenant: 'tenant-a'}
        ]);

        try {
            await ConceptIngestor.syncConceptsToGraph();

            // 1. GapInferenceEngine defaults to core-only so private tenant concept names never land in sandman_handoff.md.
            await GapInferenceEngine.inferConceptGraphGaps();
            expect(GraphService.db.nodes.get(coreConcept)?.properties?.capabilityGap).toBeTruthy();
            expect(GraphService.db.nodes.get(tenantBConcept)?.properties?.capabilityGap).toBeUndefined();

            // 2. KBRecorderService FAQ concept lookup defaults to core tenant, excluding private tenant concept IDs.
            expect(KBRecorderService.resolveRelatedConceptIds('Beta Secret Vault')).toEqual([]);
            expect(KBRecorderService.resolveRelatedConceptIds('Shared Core Concept')).toEqual([coreConcept]);

            // 3. KB concept walk preserves tenant on `file:tenant-a::src/core/Base.mjs` so core's doc cannot stand in for A's missing file.
            spy.seed('core-base-doc', {
                tenantId: DEFAULT_CONCEPT_TENANT_ID,
                repoSlug: 'neo',
                source  : 'src/core/Base.mjs',
                name    : 'Base',
                type    : 'src',
                content : 'CORE_NEO_SHARED_BASE_DOC'
            }, 'CORE_NEO_SHARED_BASE_DOC');
            spy.setEmptyQuery(true);
            capturedPrompts = [];

            const askA = await asTenant('tenant-a', () => SearchService.ask({query: 'alpha custom base', conceptWalk: true}));
            expect(askA.references).toEqual([]);
            expect(capturedPrompts).toEqual([]);

            // Once tenant-a actually indexes its own copy of src/core/Base.mjs, the walk resolves ONLY tenant-a's doc.
            spy.seed('tenant-a-base-doc', {
                tenantId: 'tenant-a',
                source  : 'src/core/Base.mjs',
                name    : 'Base',
                type    : 'src',
                content : 'TENANT_A_OWN_BASE_DOC'
            }, 'TENANT_A_OWN_BASE_DOC');

            const askAWithOwn = await asTenant('tenant-a', () => SearchService.ask({query: 'alpha custom base', conceptWalk: true}));
            expect(askAWithOwn.references.map(r => r.source)).toEqual(['src/core/Base.mjs']);
            expect(capturedPrompts[0]).toContain('TENANT_A_OWN_BASE_DOC');
            expect(capturedPrompts[0]).not.toContain('CORE_NEO_SHARED_BASE_DOC');
        } finally { done() }
    });
});
