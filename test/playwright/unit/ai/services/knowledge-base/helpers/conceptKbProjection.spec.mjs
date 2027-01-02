import {setup} from '../../../../../setup.mjs';

const appName = 'KBConceptKbProjectionTest';

setup({
    neoConfig: {
        allowVdomUpdatesInTests: false,
        unitTestMode           : true,
        useDomApiRenderer      : false
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect} from '@playwright/test';
import fs             from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    CONCEPT_PROJECTION_REPO_SLUG,
    CONCEPT_PROJECTION_ROOT_KIND,
    buildConceptProjectionChunk,
    buildConceptProjectionContent,
    buildConceptProjectionSource,
    collectConceptProjectionReceipt,
    hasValidConceptIdentity,
    inspectConceptStoreReadiness,
    isAdmittedConceptNode,
    isConceptProjectionRow,
    isReservedInternalRepoSlug,
    projectConceptsToKnowledgeBase
} from '../../../../../../../ai/services/knowledge-base/helpers/conceptKbProjection.mjs';
import {
    KB_MAINTENANCE_IN_PROGRESS,
    createKbWriteGate
} from '../../../../../../../ai/services/knowledge-base/helpers/kbWriteGate.mjs';
import {buildLeasePayload} from '../../../../../../../ai/daemons/orchestrator/services/heavyMaintenanceLeasePrimitives.mjs';
import {
    diffTenantChunks,
    diffTenantExtractionIdentity,
    diffTenantManifest
} from '../../../../../../../ai/services/knowledge-base/helpers/kbReconciliationEngine.mjs';
import {normalizeRepoSlug} from '../../../../../../../ai/services/knowledge-base/helpers/tenantRepoAccessContract.mjs';
import RemDigestion        from '../../../../../../../src/evolution/RemDigestion.mjs';

test.describe.configure({mode: 'serial'});

/**
 * @summary Evaluates Chroma-style `where` metadata filters against an in-memory row.
 * @param {Object} metadata
 * @param {Object|undefined} where
 * @returns {Boolean}
 */
function matchesChromaWhere(metadata, where) {
    if (!where) return true;
    if (Array.isArray(where.$and)) return where.$and.every(clause => matchesChromaWhere(metadata, clause));
    if (Array.isArray(where.$or))  return where.$or.some(clause => matchesChromaWhere(metadata, clause));

    return Object.entries(where).every(([key, condition]) => {
        const value = metadata?.[key];
        if (condition && typeof condition === 'object' && !Array.isArray(condition)) {
            if (Object.hasOwn(condition, '$eq'))  return value === condition.$eq;
            if (Object.hasOwn(condition, '$ne'))  return value !== condition.$ne;
            if (Object.hasOwn(condition, '$in'))  return Array.isArray(condition.$in) && condition.$in.includes(value);
            if (Object.hasOwn(condition, '$lt'))  return typeof value === 'number' && value < condition.$lt;
            if (Object.hasOwn(condition, '$gte')) return typeof value === 'number' && value >= condition.$gte;
        }
        return value === condition;
    });
}

/**
 * @summary Creates an in-memory Chroma collection stub honoring `$and`/`$eq`/`$in` filters, paging, upsert, and delete.
 * @param {Array<{id: String, metadata: Object, embedding?: Number[]}>} [initialRows=[]]
 * @returns {Object}
 */
function createInMemoryCollection(initialRows = []) {
    const rows = new Map();

    for (const row of initialRows) {
        rows.set(row.id, {
            id       : row.id,
            embedding: row.embedding || [0.1, 0.2, 0.3],
            metadata : {...row.metadata}
        });
    }

    return {
        name: 'in-memory-concept-projection-test',
        rows,
        async count() {
            return rows.size;
        },
        async get({ids, where, include = ['metadatas'], limit = 2000, offset = 0} = {}) {
            let matched = [...rows.values()];

            if (Array.isArray(ids)) {
                const idSet = new Set(ids);
                matched = matched.filter(row => idSet.has(row.id));
            }
            if (where) {
                matched = matched.filter(row => matchesChromaWhere(row.metadata, where));
            }

            const page = matched.slice(offset, offset + limit);

            return {
                ids      : page.map(row => row.id),
                metadatas: include.includes('metadatas') ? page.map(row => ({...row.metadata})) : undefined,
                documents: include.includes('documents') ? page.map(() => '') : undefined
            };
        },
        async query({where, nResults = 25} = {}) {
            const matched = [...rows.values()]
                .filter(row => matchesChromaWhere(row.metadata, where))
                .slice(0, nResults);

            return {
                ids      : [matched.map(row => row.id)],
                metadatas: [matched.map(row => ({...row.metadata}))]
            };
        },
        async upsert({ids = [], embeddings = [], metadatas = []} = {}) {
            for (let i = 0; i < ids.length; i++) {
                rows.set(ids[i], {
                    id       : ids[i],
                    embedding: embeddings[i] || [0.1, 0.2, 0.3],
                    metadata : {...metadatas[i]}
                });
            }
        },
        async update({ids = [], metadatas = []} = {}) {
            for (let i = 0; i < ids.length; i++) {
                const existing = rows.get(ids[i]);
                if (existing) {
                    existing.metadata = {...existing.metadata, ...metadatas[i]};
                }
            }
        },
        async delete({ids = []} = {}) {
            for (const id of ids) {
                rows.delete(id);
            }
        }
    };
}

/**
 * @summary Writes `nodes.jsonl` and `edges.jsonl` into a temporary concept-store directory.
 * @param {String} dir
 * @param {Object} options
 */
async function writeConceptStore(dir, {nodes = [], edges = [], rawNodes = null, rawEdges = null} = {}) {
    await fs.mkdir(dir, {recursive: true});

    if (rawNodes !== false) {
        const text = rawNodes !== null ? rawNodes : nodes.map(n => JSON.stringify(n)).join('\n');
        await fs.writeFile(path.join(dir, 'nodes.jsonl'), text, 'utf8');
    }

    if (rawEdges !== false) {
        const text = rawEdges !== null ? rawEdges : edges.map(e => JSON.stringify(e)).join('\n');
        await fs.writeFile(path.join(dir, 'edges.jsonl'), text, 'utf8');
    }
}

test.describe('conceptKbProjection — pure contract & predicates (#3017)', () => {
    test('identifies reserved internal repo slugs and concept projection rows', () => {
        expect(CONCEPT_PROJECTION_REPO_SLUG).toBe('plane:concepts');
        expect(CONCEPT_PROJECTION_ROOT_KIND).toBe('plane-concept-store');

        expect(isReservedInternalRepoSlug('plane:concepts')).toBe(true);
        expect(isReservedInternalRepoSlug('PLANE:custom')).toBe(true);
        expect(isReservedInternalRepoSlug('plane-concepts')).toBe(false);
        expect(isReservedInternalRepoSlug('neo')).toBe(false);
        expect(isReservedInternalRepoSlug(null)).toBe(false);

        expect(isConceptProjectionRow({rootKind: 'plane-concept-store', repoSlug: 'other'})).toBe(true);
        expect(isConceptProjectionRow({rootKind: 'external-source', repoSlug: 'plane:concepts'})).toBe(true);
        expect(isConceptProjectionRow({rootKind: 'external-source', repoSlug: 'plane-concepts'})).toBe(false);
        expect(isConceptProjectionRow({repoSlug: 'neo', type: 'concept'})).toBe(false);
        expect(isConceptProjectionRow(null)).toBe(false);
    });

    test('admits seeded concepts with omitted validated and excludes validated:false candidates', () => {
        expect(hasValidConceptIdentity({id: 'concept:neo-shared::omt'})).toBe(true);
        expect(hasValidConceptIdentity({id: 17})).toBe(false);
        expect(hasValidConceptIdentity({id: '   '})).toBe(false);
        expect(hasValidConceptIdentity({id: ''})).toBe(false);
        expect(hasValidConceptIdentity(null)).toBe(false);
        expect(hasValidConceptIdentity(['concept:neo-shared::omt'])).toBe(false);

        expect(isAdmittedConceptNode({id: 'concept:neo-shared::omt', name: 'OMT'})).toBe(true);
        expect(isAdmittedConceptNode({id: 'concept:neo-shared::omt', validated: true})).toBe(true);
        expect(isAdmittedConceptNode({id: 'concept:neo-shared::cand', validated: false})).toBe(false);
        expect(isAdmittedConceptNode({id: 'concept:neo-shared::cand', validated: 'false'})).toBe(false);
        expect(isAdmittedConceptNode({id: '', validated: true})).toBe(false);
        expect(isAdmittedConceptNode({id: 17, validated: true})).toBe(false);
        expect(isAdmittedConceptNode({id: '   ', validated: true})).toBe(false);
        expect(isAdmittedConceptNode(null)).toBe(false);
    });

    test('materializes qualified source, non-empty content/description, and Chroma-safe scalar metadata', () => {
        const chunk = buildConceptProjectionChunk({
            id           : 'concept:tenant-a::order-pipeline',
            name         : 'Order Pipeline',
            tenant       : 'tenant-a',
            description  : 'Handles asynchronous checkout workflows.',
            aliases      : ['Checkout Flow', 'Orders'],
            tags         : ['commerce', 'async'],
            ontologyLayer: 'domain',
            tier         : 1
        });

        expect(chunk.type).toBe('concept');
        expect(chunk.conceptId).toBe('concept:tenant-a::order-pipeline');
        expect(chunk.source).toBe('plane-concepts/tenant-a/concept:tenant-a::order-pipeline');
        expect(chunk.sourcePath).toBe(chunk.source);
        expect(chunk.content).toContain('# Order Pipeline');
        expect(chunk.content).toContain('Handles asynchronous checkout workflows.');
        expect(chunk.content).toContain('Aliases: Checkout Flow, Orders');
        expect(chunk.content).toContain('Tags: commerce, async');
        expect(chunk.content).toContain('Layer: domain');
        expect(chunk.content).toContain('Tier: 1');
        expect(chunk.description).toBe(chunk.content);
        expect(chunk.validated).toBe(true);
        expect(chunk.tenantId).toBe('tenant-a');
        expect(chunk.repoSlug).toBe('plane:concepts');
        expect(chunk.rootKind).toBe('plane-concept-store');
        expect(chunk.hash).toMatch(/^[a-f0-9]{64}$/u);

        // Every metadata value must be a Chroma-safe scalar (no arrays or nested objects).
        for (const value of Object.values(chunk)) {
            expect(['string', 'number', 'boolean']).toContain(typeof value);
        }

        // Empty-description fallback still produces non-empty content.
        expect(buildConceptProjectionContent({id: 'concept:neo-shared::bare'})).toBe('# concept:neo-shared::bare');
        expect(buildConceptProjectionSource('neo-shared', 'concept:neo-shared::bare'))
            .toBe('plane-concepts/neo-shared/concept:neo-shared::bare');
    });
});

test.describe('conceptKbProjection — end-to-end projection, readback, withdrawal & isolation (#3017)', () => {
    let ChromaManager;
    let ConceptService;
    let IngestionService;
    let QueryService;
    let RequestContextService;
    let SearchService;
    let TextEmbeddingService;
    let VectorService;
    let originalGetCollection;
    let originalEmbedText;
    let originalEmbedTexts;
    let originalWriteGate;
    let tmpRoot;

    test.beforeAll(async () => {
        ChromaManager         = (await import('../../../../../../../ai/services/knowledge-base/ChromaManager.mjs')).default;
        ConceptService        = (await import('../../../../../../../ai/services/ConceptService.mjs')).default;
        IngestionService      = (await import('../../../../../../../ai/services/knowledge-base/IngestionService.mjs')).default;
        QueryService          = (await import('../../../../../../../ai/services/knowledge-base/QueryService.mjs')).default;
        RequestContextService = (await import('../../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs')).default;
        SearchService         = (await import('../../../../../../../ai/services/knowledge-base/SearchService.mjs')).default;
        TextEmbeddingService  = (await import('../../../../../../../ai/services/memory-core/TextEmbeddingService.mjs')).default;
        VectorService         = (await import('../../../../../../../ai/services/knowledge-base/VectorService.mjs')).default;

        originalGetCollection = ChromaManager.getKnowledgeBaseCollection;
        originalEmbedText     = TextEmbeddingService.embedText;
        originalEmbedTexts    = TextEmbeddingService.embedTexts;
        originalWriteGate     = VectorService.writeGate;

        tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-concept-projection-spec-'));
    });

    test.afterAll(async () => {
        ChromaManager.getKnowledgeBaseCollection = originalGetCollection;
        TextEmbeddingService.embedText           = originalEmbedText;
        TextEmbeddingService.embedTexts          = originalEmbedTexts;
        VectorService.writeGate                  = originalWriteGate;
        VectorService.resumeStateDir             = undefined;

        if (tmpRoot) {
            await fs.rm(tmpRoot, {recursive: true, force: true});
        }
    });

    test.beforeEach(() => {
        TextEmbeddingService.embedText  = async () => [0.1, 0.2, 0.3];
        TextEmbeddingService.embedTexts = async texts => texts.map(() => [0.1, 0.2, 0.3]);
        VectorService.writeGate         = {
            assertOpen: async () => {},
            runWrite  : async (_op, fn) => fn()
        };
        VectorService.resumeStateDir = path.join(tmpRoot, 'resume-state');
    });

    test('AC-1 & AC-5: two-arm projection admits seeded concepts, excludes validated:false candidates, and emits clean receipt excluding legacy neo rows', async () => {
        const storeDir   = path.join(tmpRoot, 'ac1-store');
        const collection = createInMemoryCollection([{
            id      : 'legacy-neo-concept-1',
            metadata: {
                type       : 'concept',
                name       : 'Off-Main-Thread Architecture',
                source     : 'learn/concepts/off-main-thread.md',
                content    : 'Legacy #419 core concept row.',
                description: 'Legacy #419 core concept row.',
                tenantId   : 'neo-shared',
                repoSlug   : 'neo'
            }
        }, {
            id      : 'tenant-a-guide-1',
            metadata: {
                type      : 'guide',
                name      : 'Orders Guide',
                source    : 'docs/orders.md',
                sourcePath: 'docs/orders.md',
                content   : 'Tenant A orders guide.',
                tenantId  : 'tenant-a',
                repoSlug  : 'acme/orders',
                rootKind  : 'external-source'
            }
        }]);

        ChromaManager.getKnowledgeBaseCollection = async () => collection;

        await writeConceptStore(storeDir, {
            nodes: [
                {
                    id         : 'concept:neo-shared::off-main-thread',
                    name       : 'Off-Main-Thread Architecture',
                    description: 'App and VDom workers keep main thread free.',
                    tenant     : 'neo-shared',
                    tier       : 1
                },
                {
                    id         : 'concept:tenant-a::order-pipeline',
                    name       : 'Order Pipeline',
                    description: 'Tenant-A checkout workflow.',
                    tenant     : 'tenant-a',
                    tier       : 1,
                    validated  : true
                },
                {
                    id         : 'concept:tenant-a::unvalidated-candidate',
                    name       : 'Unvalidated Candidate',
                    description: 'Should never be projected to KB.',
                    tenant     : 'tenant-a',
                    tier       : 2,
                    validated  : false
                }
            ],
            edges: []
        });

        const result = await projectConceptsToKnowledgeBase({
            conceptsDir    : storeDir,
            defaultTenantId: 'neo-shared',
            conceptService : ConceptService,
            vectorService  : VectorService,
            collection,
            tmpDir         : tmpRoot
        });

        expect(result.status).toBe('readable');
        expect(result.skipped).toBe(false);
        expect(result.errors).toEqual([]);
        expect(result.projectedTenants).toBe(2);
        expect(result.chunksProjected).toBe(2);
        expect(result.perTenant['neo-shared']).toMatchObject({admittedCount: 1, embedded: 1, deleted: 0});
        expect(result.perTenant['tenant-a']).toMatchObject({admittedCount: 1, embedded: 1, deleted: 0});

        const projectedRows = [...collection.rows.values()].filter(r => isConceptProjectionRow(r.metadata));
        expect(projectedRows).toHaveLength(2);
        expect(projectedRows.map(r => r.metadata.source).sort()).toEqual([
            'plane-concepts/neo-shared/concept:neo-shared::off-main-thread',
            'plane-concepts/tenant-a/concept:tenant-a::order-pipeline'
        ]);
        for (const row of projectedRows) {
            expect(row.metadata.type).toBe('concept');
            expect(row.metadata.validated).toBe(true);
            expect(row.metadata.repoSlug).toBe('plane:concepts');
            expect(row.metadata.rootKind).toBe('plane-concept-store');
            expect(row.metadata.content.length).toBeGreaterThan(0);
            expect(row.metadata.description).toBe(row.metadata.content);
        }

        // Legacy core concept row and ordinary tenant guide row stay completely untouched.
        expect(collection.rows.has('legacy-neo-concept-1')).toBe(true);
        expect(collection.rows.has('tenant-a-guide-1')).toBe(true);

        // AC-5 receipt counts strictly projected plane concept vectors and excludes legacy repoSlug: 'neo'.
        const receipt = await collectConceptProjectionReceipt({collection});
        expect(receipt).toEqual({
            repoSlug         : 'plane:concepts',
            rootKind         : 'plane-concept-store',
            totalVectors     : 2,
            perTenant        : {'neo-shared': 1, 'tenant-a': 1},
            legacyNeoExcluded: true
        });
    });

    test('AC-2: readback keeps legacy seed, shared replacement, and tenant replacement distinct in both orders, blocks validated:false, enforces tenant scope, and hydrates non-local content', async () => {
        const legacySeed = {
            id      : 'legacy-seed',
            metadata: {
                type            : 'concept',
                name            : 'Off-Main-Thread Architecture',
                source          : 'learn/concepts/off-main-thread.md',
                content         : 'Legacy seed explanation.',
                description     : 'Legacy seed explanation.',
                tenantId        : 'neo-shared',
                repoSlug        : 'neo',
                inheritanceChain: '[]'
            }
        };
        const sharedReplacement = {
            id      : 'shared-replacement',
            metadata: buildConceptProjectionChunk({
                id         : 'concept:neo-shared::off-main-thread',
                name       : 'Off-Main-Thread Architecture',
                description: 'Shared plane replacement explanation.',
                tenant     : 'neo-shared',
                tier       : 1
            })
        };
        const tenantReplacement = {
            id      : 'tenant-replacement',
            metadata: buildConceptProjectionChunk({
                id         : 'concept:tenant-a::off-main-thread',
                name       : 'Off-Main-Thread Architecture',
                description: 'Tenant-A specific replacement explanation.',
                tenant     : 'tenant-a',
                tier       : 1
            })
        };
        const foreignTenantRow = {
            id      : 'tenant-b-concept',
            metadata: buildConceptProjectionChunk({
                id         : 'concept:tenant-b::off-main-thread',
                name       : 'Off-Main-Thread Architecture',
                description: 'Tenant-B private explanation.',
                tenant     : 'tenant-b',
                tier       : 1
            })
        };
        const injectedUnvalidated = {
            id      : 'injected-unvalidated',
            metadata: {
                ...buildConceptProjectionChunk({
                    id         : 'concept:tenant-a::secret-candidate',
                    name       : 'Secret Candidate',
                    description: 'Should be blocked by QueryService.',
                    tenant     : 'tenant-a',
                    tier       : 2
                }),
                validated: false
            }
        };

        for (const rows of [
            [legacySeed, sharedReplacement, tenantReplacement, foreignTenantRow, injectedUnvalidated],
            [injectedUnvalidated, foreignTenantRow, tenantReplacement, sharedReplacement, legacySeed]
        ]) {
            const collection = createInMemoryCollection(rows);
            ChromaManager.getKnowledgeBaseCollection = async () => collection;

            const result = await RequestContextService.run({userId: 'tenant-a'}, () =>
                QueryService.queryDocuments({
                    query          : 'off main thread architecture',
                    type           : 'concept',
                    limit          : 10,
                    includeMetadata: true
                })
            );

            const sources = result.results.map(item => item.source).sort();
            expect(sources).toEqual([
                'learn/concepts/off-main-thread.md',
                'plane-concepts/neo-shared/concept:neo-shared::off-main-thread',
                'plane-concepts/tenant-a/concept:tenant-a::off-main-thread'
            ]);

            // Each distinct source preserves its own content regardless of input ordering.
            const bySource = Object.fromEntries(result.results.map(item => [item.source, item]));
            expect(bySource['learn/concepts/off-main-thread.md'].metadata.content).toBe('Legacy seed explanation.');
            expect(bySource['plane-concepts/neo-shared/concept:neo-shared::off-main-thread'].metadata.content)
                .toContain('Shared plane replacement explanation.');
            expect(bySource['plane-concepts/tenant-a/concept:tenant-a::off-main-thread'].metadata.content)
                .toContain('Tenant-A specific replacement explanation.');

            // Non-local projected rows hydrate cleanly via SearchService.hydrateReferenceDocument.
            const hydratedShared = await SearchService.hydrateReferenceDocument(
                bySource['plane-concepts/neo-shared/concept:neo-shared::off-main-thread'],
                {query: 'off main thread'}
            );
            expect(hydratedShared.content).toContain('Shared plane replacement explanation.');
            expect(hydratedShared.content).not.toBe('No Content (File missing or empty)');

            const hydratedTenant = await SearchService.hydrateReferenceDocument(
                bySource['plane-concepts/tenant-a/concept:tenant-a::off-main-thread'],
                {query: 'off main thread'}
            );
            expect(hydratedTenant.content).toContain('Tenant-A specific replacement explanation.');
            expect(hydratedTenant.content).not.toBe('No Content (File missing or empty)');

            // findDocBySource blocks injected validated:false concept rows while keeping legacy omitted-validated rows.
            const blockedLookup = await RequestContextService.run({userId: 'tenant-a'}, () =>
                QueryService.findDocBySource(injectedUnvalidated.metadata.source, 'concept')
            );
            expect(blockedLookup).toBeNull();

            const legacyLookup = await RequestContextService.run({userId: 'tenant-a'}, () =>
                QueryService.findDocBySource(legacySeed.metadata.source, 'concept')
            );
            expect(legacyLookup?.source).toBe(legacySeed.metadata.source);
        }

        // Control: a non-local row carrying only description (empty content) fails hydration — proving why content is required.
        const emptyContentHydration = await SearchService.hydrateReferenceDocument({
            source  : 'plane-concepts/tenant-a/concept:tenant-a::missing-content',
            metadata: {
                type       : 'concept',
                tenantId   : 'tenant-a',
                repoSlug   : 'plane:concepts',
                rootKind   : 'plane-concept-store',
                description: 'Only description set',
                content    : ''
            }
        });
        expect(emptyContentHydration.content).toBe('No Content (File missing or empty)');
    });

    test('AC-3: demotion withdrawal cleans stale rows down to zero, while missing/partial/unreadable/corrupt stores fail closed with zero deletes', async () => {
        const storeDir   = path.join(tmpRoot, 'ac3-store');
        const collection = createInMemoryCollection([{
            id      : 'tenant-a-guide-keep',
            metadata: {
                type      : 'guide',
                source    : 'docs/guide.md',
                sourcePath: 'docs/guide.md',
                tenantId  : 'tenant-a',
                repoSlug  : 'plane-concepts',
                rootKind  : 'external-source',
                content   : 'Ordinary repo named plane-concepts'
            }
        }]);
        ChromaManager.getKnowledgeBaseCollection = async () => collection;

        // 1. Project one admitted concept for tenant-a and one for neo-shared.
        await writeConceptStore(storeDir, {
            nodes: [
                {id: 'concept:neo-shared::omt', name: 'OMT', description: 'Shared.', tenant: 'neo-shared', tier: 1},
                {id: 'concept:tenant-a::orders', name: 'Orders', description: 'Tenant A.', tenant: 'tenant-a', tier: 1}
            ],
            edges: []
        });

        const first = await projectConceptsToKnowledgeBase({
            conceptsDir    : storeDir,
            defaultTenantId: 'neo-shared',
            conceptService : ConceptService,
            vectorService  : VectorService,
            collection,
            tmpDir         : tmpRoot
        });
        expect(first.chunksProjected).toBe(2);
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(2);

        // 2. Fail-closed checks: missing, partial, unreadable, corrupt -> ZERO deletions!
        const missingDir = path.join(tmpRoot, 'ac3-missing');
        await fs.mkdir(missingDir, {recursive: true});
        const missingRes = await projectConceptsToKnowledgeBase({
            conceptsDir: missingDir, conceptService: ConceptService, vectorService: VectorService, collection
        });
        expect(missingRes).toMatchObject({status: 'missing', skipped: true, deletedStaleRows: 0});
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(2);

        const partialDir = path.join(tmpRoot, 'ac3-partial');
        await writeConceptStore(partialDir, {nodes: [], rawEdges: false});
        const partialRes = await projectConceptsToKnowledgeBase({
            conceptsDir: partialDir, conceptService: ConceptService, vectorService: VectorService, collection
        });
        expect(partialRes).toMatchObject({status: 'partial', skipped: true, deletedStaleRows: 0});
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(2);

        const unreadableDir = path.join(tmpRoot, 'ac3-unreadable');
        await fs.mkdir(path.join(unreadableDir, 'nodes.jsonl'), {recursive: true});
        await fs.writeFile(path.join(unreadableDir, 'edges.jsonl'), '', 'utf8');
        const unreadableRes = await projectConceptsToKnowledgeBase({
            conceptsDir: unreadableDir, conceptService: ConceptService, vectorService: VectorService, collection
        });
        expect(unreadableRes).toMatchObject({status: 'unreadable', skipped: true, deletedStaleRows: 0});
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(2);

        const corruptDir = path.join(tmpRoot, 'ac3-corrupt');
        await writeConceptStore(corruptDir, {
            rawNodes: '{"id":"concept:neo-shared::omt","name":"OMT","tier":1}\n{not-valid-json',
            rawEdges: ''
        });
        const corruptReadiness = await inspectConceptStoreReadiness({conceptsDir: corruptDir, conceptService: ConceptService});
        expect(corruptReadiness.status).toBe('corrupt');
        const corruptRes = await projectConceptsToKnowledgeBase({
            conceptsDir: corruptDir, conceptService: ConceptService, vectorService: VectorService, collection
        });
        expect(corruptRes).toMatchObject({status: 'corrupt', skipped: true, deletedStaleRows: 0});
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(2);

        // 3. Demote tenant-a's last approved concept to validated:false -> withdraws tenant-a only, keeps neo-shared and guide.
        await writeConceptStore(storeDir, {
            nodes: [
                {id: 'concept:neo-shared::omt', name: 'OMT', description: 'Shared.', tenant: 'neo-shared', tier: 1},
                {id: 'concept:tenant-a::orders', name: 'Orders', description: 'Tenant A.', tenant: 'tenant-a', tier: 1, validated: false}
            ],
            edges: []
        });

        const demoteRes = await projectConceptsToKnowledgeBase({
            conceptsDir    : storeDir,
            defaultTenantId: 'neo-shared',
            conceptService : ConceptService,
            vectorService  : VectorService,
            collection,
            tmpDir         : tmpRoot
        });
        expect(demoteRes.status).toBe('readable');
        expect(demoteRes.deletedStaleRows).toBe(1);
        expect(demoteRes.deletedStaleTenants).toBe(1);
        expect((await collectConceptProjectionReceipt({collection})).perTenant).toEqual({'neo-shared': 1});
        expect(collection.rows.has('tenant-a-guide-keep')).toBe(true);

        // 4. Legitimate empty store (0 lines in nodes.jsonl & edges.jsonl) withdraws remaining neo-shared row cleanly.
        await writeConceptStore(storeDir, {rawNodes: '', rawEdges: ''});
        const emptyRes = await projectConceptsToKnowledgeBase({
            conceptsDir    : storeDir,
            defaultTenantId: 'neo-shared',
            conceptService : ConceptService,
            vectorService  : VectorService,
            collection,
            tmpDir         : tmpRoot
        });
        expect(emptyRes.status).toBe('readable');
        expect(emptyRes.deletedStaleRows).toBe(1);
        expect(emptyRes.deletedStaleTenants).toBe(1);
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(0);
        expect(collection.rows.has('tenant-a-guide-keep')).toBe(true);
    });

    test('AC-4: bidirectional write boundary blocks reserved repoSlug in IngestionService and protects projected rows in applyDeletionSignals & kbReconciliationEngine', async () => {
        // normalizeRepoSlug accepts plane-concepts.git but rejects plane:concepts.
        expect(normalizeRepoSlug('plane-concepts.git')).toBe('plane-concepts');
        expect(() => normalizeRepoSlug('plane:concepts')).toThrow(/clean repository identity/u);

        const conceptRow = {
            id      : 'projected-concept-row',
            metadata: {
                ...buildConceptProjectionChunk({
                    id         : 'concept:tenant-a::orders',
                    name       : 'Orders',
                    description: 'Order pipeline.',
                    tenant     : 'tenant-a',
                    tier       : 1
                }),
                tenantConfigVersion: 0,
                ingestedAt         : 1000
            }
        };
        const ordinaryGuideRow = {
            id      : 'ordinary-guide-row',
            metadata: {
                type               : 'guide',
                tenantId           : 'tenant-a',
                repoSlug           : 'plane-concepts',
                rootKind           : 'external-source',
                source             : 'docs/old.md',
                sourcePath         : 'docs/old.md',
                tenantConfigVersion: 0,
                ingestedAt         : 1000
            }
        };
        const collection              = createInMemoryCollection([conceptRow, ordinaryGuideRow]);
        const originalIngestionChroma = IngestionService.chromaManager;
        const originalIngestionGate   = IngestionService.writeGate;

        IngestionService.chromaManager = {getKnowledgeBaseCollection: async () => collection};
        IngestionService.writeGate     = {runWrite: async (_op, fn) => fn()};

        try {
            // resolveTenantContext rejects reserved repoSlug.
            expect(() => IngestionService.resolveTenantContext({
                tenantId: 'tenant-a',
                repoSlug: 'plane:concepts'
            })).toThrow(/reserved/i);

            // setTenantManifest rejects reserved repoSlug with KB_RESERVED_REPO_SLUG_FORBIDDEN.
            const manifestWrite = await IngestionService.setTenantManifest({
                tenantId      : 'tenant-a',
                repoSlug      : 'plane:concepts',
                pathsAfterPush: ['docs/guide.md']
            });
            expect(manifestWrite).toMatchObject({code: 'KB_RESERVED_REPO_SLUG_FORBIDDEN'});

            // normalizeManifestSnapshot rejects reserved repoSlug.
            const summaryA = {errors: []};
            expect(IngestionService.normalizeManifestSnapshot({
                manifestSnapshot: {repoSlug: 'plane:concepts', pathsAfterPush: []},
                tenantContext   : {tenantId: 'tenant-a', repoSlug: 'acme/app'},
                summary         : summaryA
            })).toBeNull();
            expect(summaryA.errors.map(e => e.code)).toContain('KB_RESERVED_REPO_SLUG_FORBIDDEN');

            // collectParsedChunks rejects files carrying reserved repoSlug.
            const summaryB  = {errors: []};
            const collected = await IngestionService.collectParsedChunks({
                files        : [{sourcePath: 'a.md', content: 'hi', repoSlug: 'plane:concepts'}],
                tenantContext: {tenantId: 'tenant-a', repoSlug: 'acme/app'},
                summary      : summaryB
            });
            expect(collected).toEqual([]);
            expect(summaryB.errors.map(e => e.code)).toContain('KB_RESERVED_REPO_SLUG_FORBIDDEN');

            // applyDeletionSignals deletes ordinary guide stale path while preserving projected concept row.
            const summaryC = {errors: []};
            const deleted  = await IngestionService.applyDeletionSignals({
                deleted         : [{sourcePath: conceptRow.metadata.sourcePath, repoSlug: 'plane:concepts'}],
                manifestSnapshot: {repoSlug: 'plane-concepts', pathsAfterPush: ['docs/live.md']},
                tenantContext   : {tenantId: 'tenant-a', repoSlug: 'plane-concepts'},
                summary         : summaryC
            });
            expect(deleted).toBe(1);
            expect(collection.rows.has('ordinary-guide-row')).toBe(false);
            expect(collection.rows.has('projected-concept-row')).toBe(true);
            expect(summaryC.errors.map(e => e.code)).toContain('KB_RESERVED_REPO_SLUG_FORBIDDEN');
        } finally {
            IngestionService.chromaManager = originalIngestionChroma;
            IngestionService.writeGate     = originalIngestionGate;
        }

        // kbReconciliationEngine skips concept projection rows in all diff functions.
        const rows = [conceptRow, ordinaryGuideRow];
        expect(diffTenantChunks({rows, currentVersion: 5, orphanVersionGap: 2}).actionableIds)
            .toEqual(['ordinary-guide-row']);
        expect(diffTenantManifest({
            rows,
            manifestsByRepo: {
                'plane:concepts': {pathsAfterPush: [], updatedAt: 2000},
                'plane-concepts': {pathsAfterPush: [], updatedAt: 2000}
            }
        }).actionableIds).toEqual(['ordinary-guide-row']);
        expect(diffTenantExtractionIdentity({
            rows,
            tenantId                 : 'tenant-a',
            declaredByRepo           : {'plane:concepts': {extractionIdentity: 'b'.repeat(64)}},
            extractionSnapshotsByRepo: {'plane:concepts': {extractionIdentity: 'b'.repeat(64), updatedAt: 2000, yieldedSourcePaths: []}}
        }).actionableIds).toEqual([]);
    });

    test('AC-5: RemDigestion invokes optional conceptKbProjector_ best-effort after Phase 0b without aborting REM on error', async () => {
        const events            = [];
        const baseCollaborators = {
            storageRouter: {
                ready               : async () => {},
                getSummaryCollection: async () => ({
                    get   : async () => ({ids: [], metadatas: [], documents: []}),
                    count : async () => 0,
                    update: async () => {}
                }),
                getMemoryCollection: async () => null
            },
            lifecycleService  : {ready: async () => {}},
            graphService      : {db: null},
            logger            : {debug() {}, error() {}, info() {}, warn() {}},
            adrIngestor       : {syncAdrsToGraph: async () => events.push('adrIngest')},
            conceptIngestor   : {syncConceptsToGraph: async () => events.push('conceptIngest')},
            fileSystemIngestor: {syncWorkspaceToGraph: async () => events.push('workspaceIngest')},
            gapInferenceEngine: {
                inferTestGapsFromSession: async () => {},
                inferNlActionDigest     : async () => ({status: 'skipped'}),
                inferConceptGraphGaps   : async () => {}
            },
            graphMaintenanceService: {
                runGarbageCollection: async () => {}
            },
            memorySessionIngestor  : {
                syncSessionToGraph: async () => ({memoriesUpserted: 0, memoriesSkipped: 0, errors: []})
            },
            semanticGraphExtractor : {
                executeTriVectorExtraction: async () => ({ok: true})
            },
            topologyInferenceEngine: {
                extractTopology         : async () => ({}),
                getTopologyConflictCount: async () => 0
            },
            providerReadiness            : {fetchOpenAiCompatibleModelIds: async () => []},
            appendRemRunStateFn          : async () => {},
            readCorpusProjectionReceiptFn: async () => null,
            nowFn                        : () => 1000
        };

        const rem = Neo.create(RemDigestion, {
            ...baseCollaborators,
            conceptKbProjector: async () => {
                events.push('conceptKbProjection');
                throw new Error('simulated KB offline');
            }
        });

        await rem.ready();

        rem.findUndigestedSessions = async () => [{
            id      : 'sum-1',
            document: 'session summary',
            meta    : {sessionId: 'sess-1', title: 'Test'}
        }];

        const outcome = await rem.processUndigestedSessions();

        // Phase 0c ran strictly after conceptIngest and before workspaceIngest, and its failure did NOT abort REM.
        expect(events).toEqual(['adrIngest', 'conceptIngest', 'conceptKbProjection', 'workspaceIngest']);
        expect(outcome.perPhaseStates.find(p => p.phase === 'conceptKbProjection')).toMatchObject({
            phase : 'conceptKbProjection',
            status: 'failed'
        });
        expect(outcome.sessionsProcessed).toBe(1);
    });

    test('rejects numeric, whitespace-only, and duplicate concept identities as corrupt with zero withdrawals while retaining genuine empty-store and demotion controls', async () => {
        const storeDir   = path.join(tmpRoot, 'malformed-identity-store');
        const collection = createInMemoryCollection([{
            id      : 'legacy-neo-control',
            metadata: {
                type            : 'concept',
                name            : 'Off-Main-Thread Architecture',
                source          : 'learn/concepts/off-main-thread.md',
                content         : 'Legacy core concept control.',
                description     : 'Legacy core concept control.',
                tenantId        : 'neo-shared',
                repoSlug        : 'neo',
                inheritanceChain: '[]'
            }
        }]);
        ChromaManager.getKnowledgeBaseCollection = async () => collection;

        // 1. Seed a visible admitted tenant-a concept and verify both it and the legacy control are searchable.
        await writeConceptStore(storeDir, {
            nodes: [{
                id         : 'concept:tenant-a::order-pipeline',
                name       : 'Order Pipeline',
                description: 'Tenant-A checkout workflow.',
                tenant     : 'tenant-a',
                tier       : 1
            }],
            edges: []
        });

        const initial = await projectConceptsToKnowledgeBase({
            conceptsDir    : storeDir,
            defaultTenantId: 'neo-shared',
            conceptService : ConceptService,
            vectorService  : VectorService,
            collection,
            tmpDir         : tmpRoot
        });
        expect(initial).toMatchObject({status: 'readable', skipped: false, projectedTenants: 1, chunksProjected: 1, errors: []});

        const assertBothSearchable = async () => {
            const tenantQuery = await RequestContextService.run({userId: 'tenant-a'}, () =>
                QueryService.queryDocuments({query: 'order pipeline', type: 'concept', limit: 10})
            );
            expect(tenantQuery.results.map(item => item.source)).toContain(
                'plane-concepts/tenant-a/concept:tenant-a::order-pipeline'
            );

            const legacyQuery = await RequestContextService.run({userId: 'tenant-a'}, () =>
                QueryService.queryDocuments({query: 'off main thread', type: 'concept', limit: 10})
            );
            expect(legacyQuery.results.map(item => item.source)).toContain('learn/concepts/off-main-thread.md');
        };
        await assertBothSearchable();

        // 2. Replace nodes.jsonl with a numeric id -> corrupt, skipped, zero embed calls, zero withdrawals.
        let embedCalls = 0;
        const countingVectorService = {
            embed: async (...args) => {
                embedCalls++;
                return VectorService.embed(...args);
            }
        };

        await writeConceptStore(storeDir, {
            rawNodes: JSON.stringify({id: 17, name: 'Numeric Id', tenant: 'tenant-a', tier: 1}),
            rawEdges: ''
        });
        const numericReadiness = await inspectConceptStoreReadiness({conceptsDir: storeDir, conceptService: ConceptService});
        expect(numericReadiness.status).toBe('corrupt');

        const numericRes = await projectConceptsToKnowledgeBase({
            conceptsDir    : storeDir,
            defaultTenantId: 'neo-shared',
            conceptService : ConceptService,
            vectorService  : countingVectorService,
            collection,
            tmpDir         : tmpRoot
        });
        expect(numericRes).toMatchObject({
            status             : 'corrupt',
            skipped            : true,
            projectedTenants   : 0,
            failedTenants      : 0,
            incompleteTenants  : 0,
            deletedStaleRows   : 0,
            deletedStaleTenants: 0,
            errors             : []
        });
        expect(embedCalls).toBe(0);
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(1);
        await assertBothSearchable();

        // 3. Replace nodes.jsonl with a whitespace-only id -> corrupt, skipped, zero embed calls, zero withdrawals.
        await writeConceptStore(storeDir, {
            rawNodes: JSON.stringify({id: '   ', name: 'Whitespace Id', tenant: 'tenant-a', tier: 1}),
            rawEdges: ''
        });
        const blankReadiness = await inspectConceptStoreReadiness({conceptsDir: storeDir, conceptService: ConceptService});
        expect(blankReadiness.status).toBe('corrupt');

        const blankRes = await projectConceptsToKnowledgeBase({
            conceptsDir    : storeDir,
            defaultTenantId: 'neo-shared',
            conceptService : ConceptService,
            vectorService  : countingVectorService,
            collection,
            tmpDir         : tmpRoot
        });
        expect(blankRes).toMatchObject({
            status             : 'corrupt',
            skipped            : true,
            projectedTenants   : 0,
            deletedStaleRows   : 0,
            deletedStaleTenants: 0
        });
        expect(embedCalls).toBe(0);
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(1);
        await assertBothSearchable();

        // 4. Duplicate trimmed ids also fail closed as corrupt with zero withdrawals.
        await writeConceptStore(storeDir, {
            rawNodes: [
                JSON.stringify({id: 'concept:tenant-a::order-pipeline', name: 'A', tenant: 'tenant-a', tier: 1}),
                JSON.stringify({id: '  concept:tenant-a::order-pipeline  ', name: 'B', tenant: 'tenant-a', tier: 1})
            ].join('\n'),
            rawEdges: ''
        });
        const dupRes = await projectConceptsToKnowledgeBase({
            conceptsDir    : storeDir,
            defaultTenantId: 'neo-shared',
            conceptService : ConceptService,
            vectorService  : countingVectorService,
            collection,
            tmpDir         : tmpRoot
        });
        expect(dupRes).toMatchObject({status: 'corrupt', skipped: true, deletedStaleRows: 0});
        expect(embedCalls).toBe(0);

        // 5. Genuine last-demotion control (valid string id + validated: false) withdraws tenant-a cleanly while preserving legacy control.
        await writeConceptStore(storeDir, {
            nodes: [{
                id         : 'concept:tenant-a::order-pipeline',
                name       : 'Order Pipeline',
                description: 'Tenant-A checkout workflow.',
                tenant     : 'tenant-a',
                tier       : 1,
                validated  : false
            }],
            edges: []
        });
        const demoteRes = await projectConceptsToKnowledgeBase({
            conceptsDir    : storeDir,
            defaultTenantId: 'neo-shared',
            conceptService : ConceptService,
            vectorService  : VectorService,
            collection,
            tmpDir         : tmpRoot
        });
        expect(demoteRes).toMatchObject({
            status             : 'readable',
            skipped            : false,
            projectedTenants   : 1,
            chunksProjected    : 0,
            deletedStaleRows   : 1,
            deletedStaleTenants: 1,
            errors             : []
        });
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(0);
        expect(collection.rows.has('legacy-neo-control')).toBe(true);

        // 6. Re-project, then verify genuine empty-store control (0 lines) withdraws cleanly too.
        await writeConceptStore(storeDir, {
            nodes: [{
                id         : 'concept:tenant-a::order-pipeline',
                name       : 'Order Pipeline',
                description: 'Tenant-A checkout workflow.',
                tenant     : 'tenant-a',
                tier       : 1
            }],
            edges: []
        });
        await projectConceptsToKnowledgeBase({
            conceptsDir    : storeDir,
            defaultTenantId: 'neo-shared',
            conceptService : ConceptService,
            vectorService  : VectorService,
            collection,
            tmpDir         : tmpRoot
        });
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(1);

        await writeConceptStore(storeDir, {rawNodes: '', rawEdges: ''});
        const emptyRes = await projectConceptsToKnowledgeBase({
            conceptsDir    : storeDir,
            defaultTenantId: 'neo-shared',
            conceptService : ConceptService,
            vectorService  : VectorService,
            collection,
            tmpDir         : tmpRoot
        });
        expect(emptyRes).toMatchObject({
            status             : 'readable',
            skipped            : false,
            projectedTenants   : 1,
            chunksProjected    : 0,
            deletedStaleRows   : 1,
            deletedStaleTenants: 1,
            errors             : []
        });
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(0);
        expect(collection.rows.has('legacy-neo-control')).toBe(true);
    });

    test('surfaces refused deletions, unsettled embeds, and skipped readiness through RemDigestion with bounded audit while keeping later phases running', async () => {
        const storeDir   = path.join(tmpRoot, 'rem-outcomes-store');
        const leasePath  = path.join(tmpRoot, 'heavy-maintenance-lease.json');
        const collection = createInMemoryCollection([]);
        ChromaManager.getKnowledgeBaseCollection = async () => collection;

        const runRemWithProjector = async projector => {
            const events   = [];
            const warnings = [];
            const rem      = Neo.create(RemDigestion, {
                storageRouter: {
                    ready               : async () => {},
                    getSummaryCollection: async () => ({
                        get   : async () => ({ids: [], metadatas: [], documents: []}),
                        count : async () => 0,
                        update: async () => {}
                    }),
                    getMemoryCollection: async () => null
                },
                lifecycleService  : {ready: async () => {}},
                graphService      : {db: null},
                logger            : {debug() {}, error() {}, info() {}, warn: msg => warnings.push(String(msg))},
                adrIngestor       : {syncAdrsToGraph: async () => { events.push('adrIngest'); return {adrsProcessed: 1, adrsUpserted: 1, adrsSkipped: 0, refused: [], errors: [], perRepository: {}}; }},
                conceptIngestor   : {syncConceptsToGraph: async () => events.push('conceptIngest')},
                fileSystemIngestor: {syncWorkspaceToGraph: async () => events.push('workspaceIngest')},
                gapInferenceEngine: {
                    inferTestGapsFromSession: async () => {},
                    inferNlActionDigest     : async () => ({status: 'skipped'}),
                    inferConceptGraphGaps   : async () => {}
                },
                graphMaintenanceService: {runGarbageCollection: async () => {}},
                memorySessionIngestor  : {syncSessionToGraph: async () => ({memoriesUpserted: 0, memoriesSkipped: 0, errors: []})},
                semanticGraphExtractor : {executeTriVectorExtraction: async () => ({ok: true})},
                topologyInferenceEngine: {extractTopology: async () => ({}), getTopologyConflictCount: async () => 0},
                providerReadiness            : {fetchOpenAiCompatibleModelIds: async () => []},
                appendRemRunStateFn          : async () => {},
                readCorpusProjectionReceiptFn: async () => null,
                nowFn                        : () => 1000,
                conceptKbProjector           : projector
            });

            await rem.ready();
            rem.findUndigestedSessions = async () => [{
                id      : 'sum-1',
                document: 'session summary',
                meta    : {sessionId: 'sess-1', title: 'Test'}
            }];

            const outcome = await rem.processUndigestedSessions();
            return {events, warnings, outcome};
        };

        // 1. Seed tenant-a projection, then demote its last concept.
        await writeConceptStore(storeDir, {
            nodes: [{
                id         : 'concept:tenant-a::order-pipeline',
                name       : 'Order Pipeline',
                description: 'Tenant-A checkout workflow.',
                tenant     : 'tenant-a',
                tier       : 1
            }],
            edges: []
        });
        await projectConceptsToKnowledgeBase({
            conceptsDir    : storeDir,
            defaultTenantId: 'neo-shared',
            conceptService : ConceptService,
            vectorService  : VectorService,
            collection,
            tmpDir         : tmpRoot
        });
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(1);

        await writeConceptStore(storeDir, {
            nodes: [{
                id         : 'concept:tenant-a::order-pipeline',
                name       : 'Order Pipeline',
                description: 'Tenant-A checkout workflow.',
                tenant     : 'tenant-a',
                tier       : 1,
                validated  : false
            }],
            edges: []
        });

        // 2. Active kbWriteExclusive lease refuses stale deletion -> failed phase, zero deletions, REM continues.
        await fs.writeFile(leasePath, JSON.stringify(buildLeasePayload({
            owner           : 'defrag-maintenance-test',
            reason          : 'unit-test-exclusive-gate',
            kbWriteExclusive: true,
            staleAfterMs    : 60_000
        })), 'utf8');
        VectorService.writeGate = createKbWriteGate({leasePath});

        let refusedProjectionResult = null;
        const refusedRun = await runRemWithProjector(async () => {
            refusedProjectionResult = await projectConceptsToKnowledgeBase({
                conceptsDir    : storeDir,
                defaultTenantId: 'neo-shared',
                conceptService : ConceptService,
                vectorService  : VectorService,
                collection,
                tmpDir         : tmpRoot
            });
            return refusedProjectionResult;
        });

        expect(refusedProjectionResult).toMatchObject({
            status             : 'failed',
            readinessStatus    : 'readable',
            skipped            : false,
            projectedTenants   : 0,
            failedTenants      : 1,
            incompleteTenants  : 0,
            chunksProjected    : 0,
            deletedStaleRows   : 0,
            deletedStaleTenants: 0
        });
        expect(refusedProjectionResult.errors).toHaveLength(1);
        expect(refusedProjectionResult.errors[0]).toMatchObject({
            tenantId: 'tenant-a',
            code    : KB_MAINTENANCE_IN_PROGRESS
        });
        expect(refusedProjectionResult.perTenant['tenant-a'].status).toBe('failed');
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(1);

        const stillSearchable = await RequestContextService.run({userId: 'tenant-a'}, () =>
            QueryService.queryDocuments({query: 'order pipeline', type: 'concept', limit: 5})
        );
        expect(stillSearchable.results.map(item => item.source)).toContain(
            'plane-concepts/tenant-a/concept:tenant-a::order-pipeline'
        );

        const refusedPhase = refusedRun.outcome.perPhaseStates.find(p => p.phase === 'conceptKbProjection');
        expect(refusedPhase).toMatchObject({
            phase  : 'conceptKbProjection',
            status : 'failed',
            details: {
                outcome            : 'failed',
                projectedTenants   : 0,
                failedTenants      : 1,
                incompleteTenants  : 0,
                deletedStaleRows   : 0,
                deletedStaleTenants: 0,
                errorCount         : 1
            }
        });
        expect(refusedPhase.details.errors[0].code).toBe(KB_MAINTENANCE_IN_PROGRESS);
        expect(refusedRun.warnings.length).toBeGreaterThan(0);
        expect(refusedRun.events).toEqual(['adrIngest', 'conceptIngest', 'workspaceIngest']);
        expect(refusedRun.outcome.sessionsProcessed).toBe(1);

        // 3. Unsettled/incomplete embed result (remaining > 0, yielded, failedBatches) -> incomplete result + failed REM phase, REM continues.
        let incompleteProjectionResult = null;
        const unsettledVectorService = {
            embed: async () => ({
                embedded     : 0,
                accepted     : 2,
                settled      : 1,
                remaining    : 1,
                deleted      : 0,
                yielded      : true,
                failedBatches: [{batchIndex: 0, chunkIds: ['c1'], reason: 'timeout'}]
            })
        };
        const incompleteRun = await runRemWithProjector(async () => {
            incompleteProjectionResult = await projectConceptsToKnowledgeBase({
                conceptsDir    : storeDir,
                defaultTenantId: 'neo-shared',
                conceptService : ConceptService,
                vectorService  : unsettledVectorService,
                collection,
                tmpDir         : tmpRoot
            });
            return incompleteProjectionResult;
        });

        expect(incompleteProjectionResult).toMatchObject({
            status           : 'incomplete',
            readinessStatus  : 'readable',
            skipped          : false,
            projectedTenants : 0,
            failedTenants    : 0,
            incompleteTenants: 1,
            chunksProjected  : 0,
            deletedStaleRows : 0
        });
        expect(incompleteProjectionResult.errors).toHaveLength(1);
        expect(incompleteProjectionResult.errors[0].code).toBe('KB_CONCEPT_PROJECTION_UNSETTLED');
        expect(incompleteProjectionResult.perTenant['tenant-a']).toMatchObject({
            status            : 'incomplete',
            remaining         : 1,
            yielded           : true,
            failedBatchesCount: 1
        });
        expect(incompleteRun.outcome.perPhaseStates.find(p => p.phase === 'conceptKbProjection')).toMatchObject({
            phase  : 'conceptKbProjection',
            status : 'failed',
            details: {
                outcome          : 'incomplete',
                projectedTenants : 0,
                incompleteTenants: 1,
                errorCount       : 1
            }
        });
        expect(incompleteRun.warnings.length).toBeGreaterThan(0);
        expect(incompleteRun.events).toEqual(['adrIngest', 'conceptIngest', 'workspaceIngest']);
        expect(incompleteRun.outcome.sessionsProcessed).toBe(1);

        // 4. Skipped readiness (missing vs corrupt) -> skipped REM phase, bounded diagnostics, later phases keep running.
        const missingDir = path.join(tmpRoot, 'rem-missing-store');
        await fs.mkdir(missingDir, {recursive: true});
        const missingRun = await runRemWithProjector(() => projectConceptsToKnowledgeBase({
            conceptsDir: missingDir, conceptService: ConceptService, vectorService: VectorService, collection
        }));
        expect(missingRun.outcome.perPhaseStates.find(p => p.phase === 'conceptKbProjection')).toMatchObject({
            phase  : 'conceptKbProjection',
            status : 'skipped',
            details: {readinessStatus: 'missing', projectedTenants: 0, chunksProjected: 0}
        });
        expect(missingRun.warnings).toHaveLength(0);
        expect(missingRun.events).toEqual(['adrIngest', 'conceptIngest', 'workspaceIngest']);

        const corruptDir = path.join(tmpRoot, 'rem-corrupt-store');
        await writeConceptStore(corruptDir, {
            rawNodes: JSON.stringify({id: 42, name: 'Bad Id'}),
            rawEdges: ''
        });
        const corruptRun = await runRemWithProjector(() => projectConceptsToKnowledgeBase({
            conceptsDir: corruptDir, conceptService: ConceptService, vectorService: VectorService, collection
        }));
        expect(corruptRun.outcome.perPhaseStates.find(p => p.phase === 'conceptKbProjection')).toMatchObject({
            phase  : 'conceptKbProjection',
            status : 'skipped',
            details: {readinessStatus: 'corrupt', projectedTenants: 0, chunksProjected: 0}
        });
        expect(corruptRun.warnings.length).toBeGreaterThan(0);
        expect(corruptRun.events).toEqual(['adrIngest', 'conceptIngest', 'workspaceIngest']);

        // 5. Bounded error audit when >5 tenant failures occur.
        const boundedRun = await runRemWithProjector(async () => ({
            status             : 'failed',
            readinessStatus    : 'readable',
            skipped            : false,
            reason             : '7 tenants failed',
            projectedTenants   : 0,
            failedTenants      : 7,
            incompleteTenants  : 0,
            chunksProjected    : 0,
            deletedStaleRows   : 0,
            deletedStaleTenants: 0,
            errors             : Array.from({length: 7}, (_, i) => ({
                tenantId: `tenant-${i}`,
                code    : 'ERR_TEST',
                message : `failure-${i}-` + 'x'.repeat(300)
            }))
        }));
        const boundedPhase = boundedRun.outcome.perPhaseStates.find(p => p.phase === 'conceptKbProjection');
        expect(boundedPhase.status).toBe('failed');
        expect(boundedPhase.details.errorCount).toBe(7);
        expect(boundedPhase.details.errors).toHaveLength(5);
        for (const err of boundedPhase.details.errors) {
            expect(err.message.length).toBeLessThanOrEqual(240);
        }
        expect(boundedRun.events).toEqual(['adrIngest', 'conceptIngest', 'workspaceIngest']);

        // 6. Release exclusive lease -> open write gate completes withdrawal cleanly, visibly distinct from refusal.
        await fs.rm(leasePath, {force: true});
        let withdrawnProjectionResult = null;
        const withdrawnRun = await runRemWithProjector(async () => {
            withdrawnProjectionResult = await projectConceptsToKnowledgeBase({
                conceptsDir    : storeDir,
                defaultTenantId: 'neo-shared',
                conceptService : ConceptService,
                vectorService  : VectorService,
                collection,
                tmpDir         : tmpRoot
            });
            return withdrawnProjectionResult;
        });

        expect(withdrawnProjectionResult).toMatchObject({
            status             : 'readable',
            readinessStatus    : 'readable',
            skipped            : false,
            projectedTenants   : 1,
            failedTenants      : 0,
            incompleteTenants  : 0,
            chunksProjected    : 0,
            deletedStaleRows   : 1,
            deletedStaleTenants: 1,
            errors             : []
        });
        expect(withdrawnProjectionResult.perTenant['tenant-a'].status).toBe('completed');
        expect((await collectConceptProjectionReceipt({collection})).totalVectors).toBe(0);
        expect(withdrawnRun.outcome.perPhaseStates.find(p => p.phase === 'conceptKbProjection')).toMatchObject({
            phase  : 'conceptKbProjection',
            status : 'completed',
            details: {
                status             : 'readable',
                projectedTenants   : 1,
                chunksProjected    : 0,
                deletedStaleRows   : 1,
                deletedStaleTenants: 1
            }
        });
        expect(withdrawnRun.events).toEqual(['adrIngest', 'conceptIngest', 'workspaceIngest']);
        expect(withdrawnRun.outcome.sessionsProcessed).toBe(1);
    });

    test('applies concept admission before deduplication and before one-row source lookup in both row orders while retaining denied-only and tenant controls', async () => {
        const sharedMetadata = {
            type            : 'concept',
            name            : 'Order Pipeline',
            source          : 'plane-concepts/tenant-a/concept:tenant-a::order-pipeline',
            content         : 'Shared content across duplicate row ids.',
            description     : 'Shared content across duplicate row ids.',
            tenantId        : 'tenant-a',
            repoSlug        : 'plane:concepts',
            rootKind        : 'plane-concept-store',
            inheritanceChain: '[]'
        };
        const deniedRow   = {id: 'row-denied',   metadata: {...sharedMetadata, validated: false}};
        const admittedRow = {id: 'row-admitted', metadata: {...sharedMetadata}};
        const foreignRow  = {
            id      : 'row-tenant-b',
            metadata: {
                ...sharedMetadata,
                source  : 'plane-concepts/tenant-b/concept:tenant-b::order-pipeline',
                tenantId: 'tenant-b',
                validated: true
            }
        };

        for (const rows of [
            [deniedRow, admittedRow, foreignRow],
            [admittedRow, deniedRow, foreignRow]
        ]) {
            const collection = createInMemoryCollection(rows);
            ChromaManager.getKnowledgeBaseCollection = async () => collection;

            const queryResult = await RequestContextService.run({userId: 'tenant-a'}, () =>
                QueryService.queryDocuments({
                    query          : 'order pipeline',
                    type           : 'concept',
                    limit          : 10,
                    includeMetadata: true
                })
            );
            expect(queryResult.results.map(item => item.source)).toEqual([sharedMetadata.source]);
            expect(queryResult.results[0].metadata.validated).not.toBe(false);

            const lookupResult = await RequestContextService.run({userId: 'tenant-a'}, () =>
                QueryService.findDocBySource(sharedMetadata.source, 'concept')
            );
            expect(lookupResult?.source).toBe(sharedMetadata.source);
            expect(lookupResult?.metadata?.validated).not.toBe(false);

            // Cross-tenant isolation control: tenant-b's admitted row stays inaccessible to tenant-a.
            const foreignLookup = await RequestContextService.run({userId: 'tenant-a'}, () =>
                QueryService.findDocBySource(foreignRow.metadata.source, 'concept')
            );
            expect(foreignLookup).toBeNull();
        }

        // Denied-only control: returns no results and null from findDocBySource.
        const deniedOnlyCollection = createInMemoryCollection([deniedRow]);
        ChromaManager.getKnowledgeBaseCollection = async () => deniedOnlyCollection;

        const deniedQuery = await RequestContextService.run({userId: 'tenant-a'}, () =>
            QueryService.queryDocuments({query: 'order pipeline', type: 'concept', limit: 10})
        );
        expect(deniedQuery.results).toBeUndefined();
        expect(deniedQuery.message).toMatch(/No results found/u);

        const deniedLookup = await RequestContextService.run({userId: 'tenant-a'}, () =>
            QueryService.findDocBySource(sharedMetadata.source, 'concept')
        );
        expect(deniedLookup).toBeNull();
    });
});
