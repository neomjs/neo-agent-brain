import {setup} from '../../../../setup.mjs';

const appName = 'IngestionServiceTest';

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
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import fs             from 'fs-extra';
import os             from 'os';
import path           from 'path';
import aiConfig       from '../../../../../../ai/mcp/server/knowledge-base/config.template.mjs';
import {
    KB_VECTOR_EMBED_UNDELIVERABLE_AT_GEOMETRY,
    classifyEmbedFailureCode
} from '../../../../../../ai/services/knowledge-base/helpers/embedFailureClassification.mjs';
import {createTenantRepoMaterializationDigest}
    from '../../../../../../ai/services/knowledge-base/helpers/tenantRepoIngestEnvelopeBuilder.mjs';
import {diffTenantExtractionIdentity}
    from '../../../../../../ai/services/knowledge-base/helpers/kbReconciliationEngine.mjs';
import {
    closeBundlePayload,
    openBundlePayload
} from '../../../../../../ai/services/shared/bundlePayload.mjs';
import {snapshotAiConfig} from '../memory-core/util.mjs';

const TEST_EXTRACTION_IDENTITY = 'e'.repeat(64);

/**
 * Contract coverage for IngestionService.
 *
 * The suite uses mock VectorService / Chroma / telemetry dependencies so it verifies the
 * Phase 2A orchestration contract without touching the real ChromaDB collection or external
 * embedding provider.
 */
test.describe.configure({mode: 'serial'});

function validParsedChunk(overrides = {}) {
    return {
        schemaVersion: '1.0.0',
        tenantId     : 'tenant-a',
        repoSlug     : 'repo-a',
        rootKind     : 'bare-repo',
        sourcePath   : 'src/index.js',
        content      : 'export const value = 1;',
        hashInputs   : ['kind', 'name', 'content', 'sourcePath', 'parserId', 'parserVersion'],
        parserId     : 'client-parser',
        parserVersion: '1.0.0',
        kind         : 'module-context',
        name         : 'src/index.js - [Module]',
        ...overrides
    };
}

/** @summary Applies the Chroma predicates used by ingestion and source lookup to fixture rows. */
function matchesWhere(metadata, where) {
    if (!where) return true;
    if (where.$and) return where.$and.every(clause => matchesWhere(metadata, clause));
    return Object.entries(where).every(([key, value]) => {
        if (value?.$in) return value.$in.includes(metadata[key]);
        return metadata[key] === (value?.$eq ?? value);
    });
}

function createSpyCollection(rows = []) {
    const state = new Map(rows.map(row => [row.id, row]));

    return {
        state,
        name: 'spy-knowledge-base',

        async get({ids, where, limit = 2000, offset = 0, include = []} = {}) {
            const all = Array.from(state.values())
                .filter(row => (!ids || ids.includes(row.id)) && matchesWhere(row.metadata, where));
            const slice = all.slice(offset, offset + limit);

            return {
                ids      : slice.map(row => row.id),
                metadatas: include.includes('metadatas') ? slice.map(row => row.metadata) : []
            };
        },

        async delete({ids}) {
            ids.forEach(id => state.delete(id));
        },

        async upsert({ids, metadatas}) {
            ids.forEach((id, index) => state.set(id, {id, metadata: metadatas[index]}));
        },

        async count() {
            return state.size;
        }
    };
}

/**
 * Minimal in-memory stub of the GraphService surface consumed by tenant config / manifest APIs.
 * @returns {Object}
 */
function createGraphStub() {
    const store = new Map();

    return {
        store,
        async ready() {},
        getNodeRecord({id}) {
            return store.has(id) ? {...store.get(id)} : null;
        },
        listNodeRecordsByType({type, idPrefix}) {
            const records = [...store.values()]
                .filter(record => record.type === type && (!idPrefix || record.id.startsWith(idPrefix)))
                .map(record => ({...record, properties: {...record.properties}}));

            return {records};
        },
        async upsertNode({id, type, properties}) {
            store.set(id, {id, type, properties: {...properties}});
        }
    };
}

function createEmbeddingGuardrail(overrides = {}) {
    return {
        recognized               : true,
        embeddingProvider        : 'openAiCompatible',
        contextLimitTokens       : 100,
        safeProcessingLimitTokens: 80,
        model                    : 'unit-test-embedding-model',
        ...overrides
    };
}

test.describe('IngestionService.ingestSourceFiles', () => {
    let Service;
    let SafeService;
    let originals;
    let vectorCalls;
    let metrics;
    let collection;

    test.beforeAll(async () => {
        Service = (await import('../../../../../../ai/services/knowledge-base/IngestionService.mjs')).default;
        SafeService = (await import('../../../../../../ai/services.mjs')).KB_IngestionService;
    });

    test.beforeEach(() => {
        vectorCalls = [];
        metrics     = [];
        collection  = createSpyCollection();

        originals = {
            chromaManager                 : Service.chromaManager,
            activeIngestionProgress       : Service.activeIngestionProgress,
            graphService                  : Service.graphService,
            getTenantConfig               : Service.getTenantConfig,
            lastIngestionProgress         : Service.lastIngestionProgress,
            recorderService               : Service.recorderService,
            requestContextService         : Service.requestContextService,
            resolveEmbeddingInputGuardrail: Service.resolveEmbeddingInputGuardrail,
            revisionResolver              : Service.revisionResolver,
            sourceRegistry                : Service.sourceRegistry,
            vectorService                 : Service.vectorService
        };

        Service.chromaManager = {
            getKnowledgeBaseCollection: async () => collection
        };
        Service.graphService = createGraphStub();
        // ingestSourceFiles resolves the tenant-config version for chunk stamping;
        // stubbed here so this suite stays focused on ingestion orchestration.
        Service.getTenantConfig = async () => ({version: 0});
        Service.recorderService = {
            recordIngestionMetric: entry => metrics.push(entry)
        };
        Service.requestContextService = {
            getAgentIdentityNodeId: () => '@neo-gpt',
            getUserId             : () => 'tenant-a'
        };
        Service.revisionResolver = null;
        Service.sourceRegistry = {
            getParserIds: () => [],
            getParsers  : () => []
        };
        Service.vectorService = {
            splitOversizedEmbeddingChunk: originals.vectorService.splitOversizedEmbeddingChunk.bind(originals.vectorService),
            embed                       : async (filePath, options) => {
                const lines = (await fs.readFile(filePath, 'utf8')).trim().split('\n').filter(Boolean);
                vectorCalls.push({filePath, options, records: lines.map(line => JSON.parse(line))});
                return {
                    message  : 'Embedding complete. Collection now contains 1 items.',
                    embedded : lines.length,
                    settled  : lines.length,
                    remaining: 0,
                    deleted  : 0
                };
            }
        };
        Service.activeIngestionProgress = null;
        Service.lastIngestionProgress   = null;
    });

    test.afterEach(() => {
        Object.assign(Service, originals);
    });

    test('replaces successful profile source revisions through ingestion and ordinary source lookup', async () => {
        const
            {default: vector}         = await import('../../../../../../ai/services/knowledge-base/VectorService.mjs'),
            {default: chroma}         = await import('../../../../../../ai/services/knowledge-base/ChromaManager.mjs'),
            {default: embedding}      = await import('../../../../../../ai/services/memory-core/TextEmbeddingService.mjs'),
            {default: query}          = await import('../../../../../../ai/services/knowledge-base/QueryService.mjs'),
            {default: requestContext} = await import('../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs'),
            saved                     = {
                getCollection : chroma.getKnowledgeBaseCollection,
                embedTexts    : embedding.embedTexts,
                embedChunks   : vector.embedChunks,
                resumeStateDir: vector.resumeStateDir,
                getUserId     : requestContext.getUserId
            },
            tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-revision-test-')),
            sourcePath = 'neo/discussions/chunk-3/discussion-19151.md',
            file = (name, content, overrides = {}) => ({
                sourcePath,
                repoSlug          : 'repo-a',
                extractionIdentity: TEST_EXTRACTION_IDENTITY,
                extractorId       : 'ConversationCorpusSource',
                extractorVersion  : '1.0.0',
                parserId          : 'conversation-corpus',
                parserVersion     : '1.0.0',
                profileChunk      : {source: sourcePath, kind: 'discussion', name, content},
                ...overrides
            }),
            ingest = files => Service.ingestSourceFilesForTenantSync({tenantId: 'tenant-a', repoSlug: 'repo-a', files});

        try {
            chroma.getKnowledgeBaseCollection = async () => collection;
            embedding.embedTexts = async texts => texts.map(() => new Array(384).fill(0));
            requestContext.getUserId = () => 'tenant-a';
            vector.resumeStateDir = tempDir;
            Service.vectorService = vector;

            const first = await ingest([
                file('neo/discussion-19151#body', 'revision A'),
                file('neo/discussion-19151#comment-0', 'removed in B'),
                file('neo/discussion-19151#comment-1', 'unchanged')
            ]);
            expect(first.errors).toEqual([]);
            expect((await query.findDocBySource(sourcePath)).metadata.content).toBe('revision A');

            // These are outside this profile-source replacement, even when their paths collide.
            for (const [id, metadata] of [
                ['other-repo', {tenantId: 'tenant-a', repoSlug: 'repo-b', sourcePath}],
                ['other-tenant', {tenantId: 'tenant-b', repoSlug: 'repo-a', sourcePath}],
                ['other-source', {tenantId: 'tenant-a', repoSlug: 'repo-a', sourcePath: 'other.md'}],
                ['legacy', {tenantId: 'tenant-a', repoSlug: 'repo-a', sourcePath, extractionIdentity: undefined}]
            ]) {
                collection.state.set(id, {id, metadata: {extractionIdentity: TEST_EXTRACTION_IDENTITY, ...metadata}});
            }

            const revisionB = [
                file('neo/discussion-19151#body', 'revision B', {extractionIdentity: 'f'.repeat(64)}),
                file('neo/discussion-19151#comment-1', 'unchanged'),
                file('neo/discussion-19151#comment-2', 'new in B')
            ];
            const priorIds = [...collection.state.keys()];
            vector.embedChunks = async () => { throw new Error('provider unavailable'); };
            const failed = await ingest(revisionB);
            expect(failed.errors).not.toEqual([]);
            expect(failed.deleted).toBe(0);
            expect([...collection.state.keys()]).toEqual(priorIds);

            vector.embedChunks = async options => {
                await saved.embedChunks.call(vector, {...options, chunksToProcess: options.chunksToProcess.slice(0, 1)});
                return {embedded: 1, remaining: 1, yielded: true};
            };
            const partial = await ingest(revisionB);
            expect(partial).toMatchObject({yielded: true, deleted: 0, embeddingsGenerated: 1});
            expect(collection.state.size).toBe(priorIds.length + 1);
            for (const id of priorIds) expect(collection.state.has(id)).toBe(true);

            // The reconciliation pulse can see B's body before either comment. It must preserve
            // the same rows the writer just kept until a completed profile covers that path.
            const pathRows = [...collection.state.values()].filter(({metadata: m}) =>
                m.tenantId === 'tenant-a' && m.repoSlug === 'repo-a' && m.sourcePath === sourcePath
            );
            const interrupted = diffTenantExtractionIdentity({
                tenantId      : 'tenant-a',
                rows          : pathRows,
                declaredByRepo: {'repo-a': {extractionIdentity: 'f'.repeat(64)}}
            });

            expect(interrupted.extractionOrphanCount).toBe(3);
            expect(interrupted.actionableIds).toEqual([]);

            vector.embedChunks = async () => ({
                embedded: 0, remaining: 0, poisonedChunks: [{chunkId: 'blocked', reasonCode: 'KB_VECTOR_EMBED_UNCLASSIFIED'}]
            });
            expect((await ingest(revisionB)).deleted).toBe(0);
            for (const id of priorIds) expect(collection.state.has(id)).toBe(true);

            vector.embedChunks = saved.embedChunks;
            const invalid = await ingest([...revisionB, file('invalid', 'invalid', {parserId: undefined})]);
            expect(invalid.errors).not.toEqual([]);
            expect(invalid.deleted).toBe(0);
            for (const id of priorIds) expect(collection.state.has(id)).toBe(true);

            // All B chunks landed in the incomplete attempts. A clean replay must still retire A.
            const second = await ingest(revisionB);
            expect(second.errors).toEqual([]);
            expect(second.embeddingsGenerated).toBe(0);
            // Source lookup may choose any current element of the file, including an unchanged comment.
            expect(['revision B', 'unchanged', 'new in B']).toContain((await query.findDocBySource(sourcePath)).metadata.content);
            const bodies = [...collection.state.values()].filter(row => row.metadata.name === 'neo/discussion-19151#body');
            expect(bodies.map(row => row.metadata.content)).toEqual(['revision B']);
            expect(second.deleted).toBe(2);
            for (const id of ['other-repo', 'other-tenant', 'other-source', 'legacy']) {
                expect(collection.state.has(id), id).toBe(true);
            }
            const ids    = [...collection.state.keys()];
            const repeat = await ingest(revisionB);
            expect(repeat).toMatchObject({errors: [], embeddingsGenerated: 0, deleted: 0});
            expect([...collection.state.keys()]).toEqual(ids);
        } finally {
            chroma.getKnowledgeBaseCollection = saved.getCollection;
            embedding.embedTexts = saved.embedTexts;
            vector.embedChunks = saved.embedChunks;
            vector.resumeStateDir = saved.resumeStateDir;
            requestContext.getUserId = saved.getUserId;
            await fs.remove(tempDir);
        }
    });

    test('replacement filter excludes missing profile metadata on run-scoped Chroma', async () => {
        const
            {ChromaClient}    = await import('chromadb'),
            {default: vector} = await import('../../../../../../ai/services/knowledge-base/VectorService.mjs');

        expect(process.env.NEO_CHROMA_PORT_TEST).toBeTruthy();
        const client  = new ChromaClient({host: '127.0.0.1', port: Number(process.env.NEO_CHROMA_PORT_TEST), ssl: false});
        const store   = await client.createCollection({name: `revision-scope-${process.pid}-${Date.now()}`, embeddingFunction: null});
        const scope   = {tenantId: 'tenant-a', repoSlug: 'repo-a'};
        const current = {...scope, sourcePath: 'discussion.md', extractionIdentity: TEST_EXTRACTION_IDENTITY};
        const ids     = ['old', 'current', 'legacy', 'empty-profile', 'other-repo', 'other-tenant', 'other-source'];

        try {
            await store.upsert({
                ids,
                embeddings: ids.map(() => [1, 0, 0]),
                metadatas : [
                    {...current, extractionIdentity: 'f'.repeat(64)},
                    current,
                    {...scope, sourcePath: 'discussion.md'},
                    {...current, extractionIdentity: ''},
                    {...current, repoSlug: 'repo-b'},
                    {...current, tenantId: 'tenant-b'},
                    {...current, sourcePath: 'other.md'}
                ]
            });
            expect(await vector.getSupersededSourceIds({
                collection: store,
                chunks    : [current],
                ownedScope: vector.buildOwnedScopeFilter(scope),
                allIds    : new Set(['current'])
            })).toEqual(['old']);
        } finally {
            await client.deleteCollection({name: store.name});
        }
    });

    test('validates parsed-chunk-v1 records, routes them to VectorService, and records telemetry', async () => {
        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk()]}]
        });

        expect(summary.tenantId).toBe('tenant-a');
        expect(summary.ingested).toBe(1);
        expect(summary.embeddingsGenerated).toBe(1);
        expect(summary.deleted).toBe(0);
        expect(summary.errors).toEqual([]);
        expect(vectorCalls).toHaveLength(1);
        expect(vectorCalls[0].options.deleteStale).toBe(false);
        expect(vectorCalls[0].options.replaceSourceRevisions).toBe(false);
        expect(vectorCalls[0].options.tenantContext).toMatchObject({
            tenantId           : 'tenant-a',
            repoSlug           : 'repo-a',
            visibility         : 'team',
            originAgentIdentity: '@neo-gpt'
        });
        expect(vectorCalls[0].records[0]).toMatchObject({
            source    : 'src/index.js',
            sourcePath: 'src/index.js',
            type      : 'module-context'
        });
        expect(vectorCalls[0].records[0].hash).toHaveLength(64);
        expect(metrics[0]).toMatchObject({
            tenantId      : 'tenant-a',
            repoSlug      : 'repo-a',
            eventType     : 'ingest',
            chunksTotal   : 1,
            chunksEmbedded: 1
        });
    });

    test('#17439 aggregates cumulative settlement across repo groups without redefining accepted or newly landed', async () => {
        Service.vectorService.embed = async filePath => {
            const records  = (await fs.readFile(filePath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
                  repoSlug = records[0].repoSlug;

            return repoSlug === 'repo-a'
                ? {message: 'slice stopped', embedded: 1, settled: 1, remaining: 1, deleted: 0, yielded: true}
                : {message: 'already durable', embedded: 0, settled: 1, remaining: 0, deleted: 0, yielded: false}
        };

        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [
                validParsedChunk({sourcePath: 'src/a.js', name: 'a', content: 'a'}),
                validParsedChunk({sourcePath: 'src/b.js', name: 'b', content: 'b'}),
                validParsedChunk({repoSlug: 'repo-b', sourcePath: 'src/c.js', name: 'c', content: 'c'})
            ]}]
        });

        expect(summary).toMatchObject({
            ingested           : 3,
            embeddingsGenerated: 1,
            settled            : 2,
            remaining          : 1,
            yielded            : true
        });
        expect(summary.settled + summary.remaining, 'the partition stays anchored to accepted').toBe(summary.ingested)
    });

    test('yield custody emits only original records with unsettled descendants, once across groups', async () => {
        const a = validParsedChunk({name: 'a', content: 'a'}),
            b   = validParsedChunk({name: 'b', content: 'b'}),
            c   = validParsedChunk({name: 'c', content: 'c', repoSlug: 'repo-b'}), seen = [];
        Service.vectorService.embed = async (file, options) => {
            const records = (await fs.readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
            if (records[0].repoSlug === 'repo-a') {
                await options.onYieldedInputIds([records[1].id]);
                return {embedded: 1, settled: 1, remaining: 1, yielded: true}
            }
            return {embedded: 1, settled: 1, remaining: 0, yielded: false}
        };
        const summary = await Service.ingestSourceFiles({tenantId: 'tenant-a', files: [a, b, c]}, {
            onYieldedRecords: async records => seen.push(records)
        });
        expect(summary.yielded).toBe(true);
        expect(seen).toEqual([[b]]);
        expect(summary).not.toHaveProperty('yieldedRecords');
        await expect(Service.ingestSourceFiles({tenantId: 'tenant-a', files: [a, b]}, {
            onYieldedRecords: async () => { throw new Error('retention failed') }
        })).rejects.toThrow('retention failed')
    });

    test('yield custody counts distinct source entries across wrappers, server parsing and shared IDs', async () => {
        const parts = ['a', 'b', 'c'].map(name => validParsedChunk({name, content: name})),
              raw   = {parserId: 'parts', content: 'abc', sourcePath: 'src/parts.txt'};
        Service.sourceRegistry = {getParserIds: () => ['parts'], getParsers: () => [{parseIngestionFile: () => parts}]};
        Service.vectorService.embed = async (file, options) => {
            const records = (await fs.readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
            await options.onYieldedInputIds([records[1].id, records[2].id]);
            return {embedded: 1, settled: 1, remaining: records.length - 1, yielded: true}
        };
        for (const files of [parts, [{parsedChunks: parts}], [{chunks: parts}], [raw], [raw, {...parts[1]}]]) {
            const seen = [], summary = await Service.ingestSourceFiles({tenantId: 'tenant-a', files}, {
                onYieldedRecords: (records, count) => seen.push({records, count})
            });
            expect(summary.errors).toEqual([]);
            expect(seen).toEqual([{
                records: files.length === 2 ? [parts[1], parts[1], parts[2]] : parts.slice(1),
                count  : files.length === 1 ? 1 : 2
            }])
        }
    });

    test('custody maps an accepted ingestion split back to its original record', async () => {
        const original = validParsedChunk({name: 'split', content: 'whole'}), seen = [],
            previous   = Service.evaluateEmbeddingInputBudget;
        try {
            Service.evaluateEmbeddingInputBudget = chunk => chunk.content === 'whole'
                ? {skip: true, estimateBandTokens: 10} : {skip: false};
            Service.vectorService.splitOversizedEmbeddingChunk = ({chunk, createHash}) =>
                ['part-a', 'part-b'].map(content => {
                    const child = {...chunk, content};
                    child.id = child.hash = createHash(child);
                    return child
                });
            Service.vectorService.embed = async (file, options) => {
                const children = (await fs.readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
                await options.onYieldedInputIds([children[1].id]);
                return {embedded: 1, settled: 1, remaining: 1, yielded: true}
            };
            const summary = await Service.ingestSourceFiles({tenantId: 'tenant-a', files: [original]}, {
                onYieldedRecords: async (records, count) => seen.push({records, count})
            });
            expect(summary.yielded).toBe(true);
            expect(seen).toEqual([{records: [original], count: 1}])
        } finally {
            Service.evaluateEmbeddingInputBudget = previous
        }
    });

    test('vector expansion maps a yielded child to its parent and replay skips the landed sibling', async () => {
        const vector = (await import('../../../../../../ai/services/knowledge-base/VectorService.mjs')).default,
            chroma   = (await import('../../../../../../ai/services/knowledge-base/ChromaManager.mjs')).default,
            saved    = {get: chroma.getKnowledgeBaseCollection, expand: vector.expandOversizedEmbeddingChunks,
                embed: vector.embedChunks, dir: vector.resumeStateDir},
            dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yield-ancestry-')),
            original = validParsedChunk({name: 'parent', content: 'whole'}), seen = [], dispatched = [];
        try {
            chroma.getKnowledgeBaseCollection = async () => collection;
            vector.resumeStateDir = dir;
            Service.vectorService = vector;
            vector.expandOversizedEmbeddingChunks = chunks => chunks.flatMap(chunk => [0, 1].map(index => ({
                ...chunk, hash: `${chunk.hash}-${index}`, name: `${chunk.name}-${index}`
            })));
            vector.embedChunks = async options => {
                dispatched.push(options.chunksToProcess.map(chunk => chunk.id));
                const [first, second] = options.chunksToProcess;
                await options.collection.upsert({ids: [first.id], metadatas: [first]});
                if (second) {
                    await options.onUnsettledIds([second.id]);
                    return {embedded: 1, settled: 1, remaining: 1, yielded: true}
                }
                return {embedded: 1, settled: 1, remaining: 0, yielded: false}
            };
            const first = await Service.ingestSourceFiles({tenantId: 'tenant-a', files: [original]}, {
                onYieldedRecords: async records => seen.push(records)
            });
            expect(first.yielded).toBe(true);
            expect(first.errors).toEqual([]);
            expect(first).toMatchObject({ingested: 1, acceptedEmbeddingChunks: 2, settled: 1, remaining: 1});
            expect(seen).toEqual([[original]]);
            const resumed = await Service.ingestSourceFiles({tenantId: 'tenant-a', files: seen[0]}, {
                onYieldedRecords: async () => { throw new Error('unexpected yield') }
            });
            expect(resumed).toMatchObject({ingested: 1, acceptedEmbeddingChunks: 2, settled: 2, remaining: 0});
            const complete = await Service.ingestSourceFiles({tenantId: 'tenant-a', files: [original]});
            expect(complete).toMatchObject({ingested: 1, acceptedEmbeddingChunks: 2, settled: 2, remaining: 0});
            expect(dispatched).toHaveLength(2);
            expect(dispatched[0]).toHaveLength(2);
            expect(dispatched[1]).toEqual([dispatched[0][1]])
        } finally {
            chroma.getKnowledgeBaseCollection = saved.get;
            vector.expandOversizedEmbeddingChunks = saved.expand;
            vector.embedChunks = saved.embed;
            vector.resumeStateDir = saved.dir;
            await fs.remove(dir)
        }
    });

    test('a present malformed expanded population never falls back to input count', async () => {
        Service.vectorService.embed = async () => ({accepted: -1, settled: 1, remaining: 0});
        const summary = await Service.ingestSourceFiles({tenantId: 'tenant-a', files: [validParsedChunk()]});
        expect(summary).toMatchObject({acceptedEmbeddingChunks: null, settled: null, remaining: null});
        expect(summary.errors.map(error => error.code)).toContain('KB_VECTOR_EMBED_SETTLEMENT_INVALID')
    });

    test('#17439 one missing legacy producer makes the multi-group aggregate unobserved without inventing an error', async () => {
        Service.vectorService.embed = async filePath => {
            const records = (await fs.readFile(filePath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));

            return records[0].repoSlug === 'repo-a'
                ? {message: 'observed', embedded: 1, settled: 1, remaining: 0, deleted: 0}
                : {message: 'legacy producer', embedded: 1, deleted: 0}
        };

        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [
                validParsedChunk({sourcePath: 'src/a.js', name: 'a', content: 'a'}),
                validParsedChunk({repoSlug: 'repo-b', sourcePath: 'src/b.js', name: 'b', content: 'b'})
            ]}]
        });

        expect(summary.embeddingsGenerated).toBe(2);
        expect(summary.settled).toBeNull();
        expect(summary.remaining).toBeNull();
        expect(summary.errors).toEqual([]);
        expect(Service.getIngestionProgress().lastRunSummary.remaining,
            'the diagnostics surface preserves unobserved instead of falling back to accepted minus per-call embedded').toBeNull()
    });

    test('#17439 malformed present settlement fields fail loud and can never project zero remaining', async () => {
        const invalidTuples = [
            {settled: 1},
            {remaining: 0},
            {settled: -1, remaining: 2},
            {settled: 0.5, remaining: 0.5},
            {settled: 2, remaining: 0}
        ];

        for (const tuple of invalidTuples) {
            Service.vectorService.embed = async () => ({message: 'invalid tuple', embedded: 0, deleted: 0, ...tuple});

            const summary = await Service.ingestSourceFiles({
                tenantId: 'tenant-a',
                files   : [{parsedChunks: [validParsedChunk()]}]
            });

            expect(summary.settled, JSON.stringify(tuple)).toBeNull();
            expect(summary.remaining, JSON.stringify(tuple)).toBeNull();
            expect(summary.errors.some(error => error.code === 'KB_VECTOR_EMBED_SETTLEMENT_INVALID'), JSON.stringify(tuple)).toBe(true)
        }
    });

    test('#16995: the unwrapped tenant-sync entry preserves circuit controls outside OpenAPI', async () => {
        const controller        = new AbortController(),
              onProviderTimeout = () => {};
        const payload = {
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk()]}]
        };

        await SafeService.ingestSourceFilesForTenantSync(payload, {
            signal: controller.signal,
            onProviderTimeout
        });

        expect(vectorCalls).toHaveLength(1);
        expect(vectorCalls[0].options.signal, 'the exact run-scoped signal reaches VectorService')
            .toBe(controller.signal);
        expect(vectorCalls[0].options.onProviderTimeout, 'the synchronous hook is not stripped by makeSafe')
            .toBe(onProviderTimeout);
        expect(vectorCalls[0].options.replayEmbeddingPoison).toBe(false);

        vectorCalls.length = 0;
        await Service.ingestSourceFiles(payload);

        expect(vectorCalls[0].options.signal, 'ordinary public ingestion remains circuit-neutral').toBeUndefined();
        expect(vectorCalls[0].options.onProviderTimeout, 'the control is internal, never implicit').toBeUndefined();
    });

    test('#17017 projects a poison as one bounded partial row and threads explicit replay internally', async () => {
        const chunkId = 'a'.repeat(64);

        Service.vectorService.embed = async (filePath, options) => {
            const lines = (await fs.readFile(filePath, 'utf8')).trim().split('\n').filter(Boolean);
            vectorCalls.push({filePath, options, records: lines.map(line => JSON.parse(line))});

            return {
                message       : 'Embedding completed with one poison fenced.',
                embedded      : 0,
                settled       : 1,
                remaining     : 0,
                deleted       : 0,
                poisonedChunks: [{
                    chunkId,
                    reasonCode: 'KB_VECTOR_EMBED_CONNECTION_REFUSED',
                    observedAt: '2026-08-12T12:00:00.000Z'
                }]
            }
        };

        const summary = await SafeService.ingestSourceFilesForTenantSync({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk()]}]
        }, {
            replayEmbeddingPoison: true
        });

        expect(vectorCalls[0].options.replayEmbeddingPoison).toBe(true);
        expect(summary.embeddingsGenerated).toBe(0);
        expect(summary).toMatchObject({ingested: 1, settled: 1, remaining: 0});
        expect(summary.errors).toEqual([{
            code   : 'KB_VECTOR_EMBED_CONNECTION_REFUSED',
            message: 'A proven embedding poison remains fenced pending changed content, generation, or explicit replay.',
            details: {
                chunkId,
                reasonCode : 'KB_VECTOR_EMBED_CONNECTION_REFUSED',
                observedAt : '2026-08-12T12:00:00.000Z',
                disposition: 'proven-content-poison'
            }
        }]);
        expect(Object.keys(summary.errors[0].details).sort()).toEqual([
            'chunkId', 'disposition', 'observedAt', 'reasonCode'
        ]);
    });

    test('distinguishes NEVER-ATTEMPTED from idle, and discloses its process scope (#14028)', () => {
        // `idle` used to cover two different facts: a run finished and nothing is in flight, versus
        // this process has never ingested at all. On a live deployment the second presented as
        // `status: "idle", errorCount: 0` with every timestamp null, which reads as healthy while four
        // tenant repos had failed four times each.
        //
        // The scope disclosure is the other half, and it is why a better status alone is not enough:
        // progress state is IN-MEMORY per process, and the pull-mode tenant-repo lane ingests in the
        // orchestrator — so a Knowledge Base server saying `never-attempted` is not evidence that the
        // deployment never ingested. Without that, the clearer status would license a wrong conclusion
        // more confidently than the vague one did.
        expect(Service.getIngestionProgress()).toMatchObject({
            status        : 'never-attempted',
            active        : false,
            phase         : 'idle',
            observedScope : 'this-process-only',
            stalled       : false,
            totalSources  : 0,
            seenSources   : 0,
            totalChunks   : 0,
            embeddedChunks: 0,
            skippedChunks : 0,
            remaining     : 0,
            lastRunSummary: null
        });

        expect(Service.getIngestionProgress().crossProcessHint).toMatch(/orchestrator/);
    });

    test('a run that FAILED before progress tracking started is not reported as idle with zero errors', () => {
        // The sharp case behind the status split. `resolveTenantContext` can throw upstream of
        // `startIngestionProgress`, and the catch records a SYNTHETIC failed ledger — so the outcome was
        // always reachable, it just was not reported at the level a caller reads. The top level said
        // `idle` / `errorCount: 0` while the nested `lastRunSummary` said `failed` with a real count.
        Service.finishIngestionProgress({
            summary: {
                durationMs         : 12,
                embeddingsGenerated: 0,
                deleted            : 0,
                ingested           : 0,
                skippedOversized   : 0,
                tenantId           : 'neo-shared',
                errors             : [{code: 'KB_INGEST_FAILED', message: 'tenant context could not be resolved'}]
            },
            status: 'failed'
        });

        const progress = Service.getIngestionProgress();

        expect(progress.status).toBe('failed');
        expect(progress.status).not.toBe('idle');
        expect(progress.active).toBe(false);
        // The count must not read zero beside a failed run — that is the same false reassurance the
        // status was giving.
        expect(progress.errorCount).toBe(1);
        expect(progress.lastRunSummary.status).toBe('failed');
        // And the scope disclosure survives on this state too.
        expect(progress.observedScope).toBe('this-process-only');
    });

    test('POSITIVE CONTROL: a CLEAN finished run still reports idle, so `failed` is discriminating', () => {
        // Without this, the assertion above would pass against an implementation that hardcoded
        // `failed` for every finished run, and the status split would be measuring nothing.
        Service.finishIngestionProgress({
            summary: {
                durationMs         : 8,
                embeddingsGenerated: 2,
                deleted            : 0,
                ingested           : 2,
                skippedOversized   : 0,
                tenantId           : 'neo-shared',
                errors             : []
            },
            status: 'completed'
        });

        const progress = Service.getIngestionProgress();

        expect(progress.status).toBe('idle');
        expect(progress.errorCount).toBe(0);
    });

    test('the scope disclosure is carried on the ACTIVE state, not only when idle', () => {
        // A partial disclosure is read as a complete one: a caller that happens to poll mid-run would
        // otherwise get a number with no statement of what it covers.
        Service.startIngestionProgress({startedAt: Date.now(), tenantContext: {tenantId: 'neo-shared'}, totalSources: 3});

        const active = Service.getIngestionProgress();

        expect(active.active).toBe(true);
        expect(active.observedScope).toBe('this-process-only');
        expect(active.crossProcessHint).toMatch(/orchestrator/);

        Service.activeIngestionProgress = null;
    });

    test('the OpenAPI contract declares every status the producer can emit, and both scope fields', () => {
        // The producer and its public schema disagreed at an earlier head: the service emitted
        // `never-attempted` plus two scope fields while the schema still constrained status to
        // active/idle vocabulary and declared neither field. A wire contract that omits what the
        // producer sends is not a laxer contract, it is a wrong one.
        const
            spec   = fs.readFileSync(new URL('../../../../../../ai/mcp/server/knowledge-base/openapi.yaml', import.meta.url), 'utf8'),
            schema = spec.slice(spec.indexOf('IngestionProgressResponse:'));

        for (const status of ['never-attempted', 'failed', 'idle', 'running']) {
            expect(schema.slice(0, 2000)).toContain(status);
        }

        expect(schema.slice(0, 2500)).toContain('observedScope');
        expect(schema.slice(0, 2500)).toContain('crossProcessHint');

        // The caller-visible tier too. `description` is handbook-only; an agent choosing whether to
        // trust a negative answer sees `summary` in `tools/list` and nothing else, so the scope
        // caveat has to live there or no agent ever reads it.
        const summaryLine = spec.split('\n').find(line => line.includes('summary:') && /ngestion progress/i.test(line));

        expect(summaryLine).toBeTruthy();
        expect(summaryLine).toMatch(/THIS PROCESS/);
        expect(summaryLine.split('summary:')[1].trim().length).toBeLessThanOrEqual(120);

        const ingestSchema = spec.slice(
            spec.indexOf('IngestSourceFilesResponse:'),
            spec.indexOf('IngestionProgressResponse:')
        );

        expect(ingestSchema).toMatch(/settled:\n\s+type: integer\n\s+nullable: true/);
        expect(ingestSchema).toMatch(/remaining:\n\s+type: integer\n\s+nullable: true/);
        expect(ingestSchema).toMatch(/ingested:[\s\S]*accepted/);
        expect(schema.slice(0, 5000)).toMatch(/remaining:\n\s+type: integer\n\s+nullable: true/)
    });

    test('reports active ingestion progress and preserves the last-run summary (#14028)', async () => {
        let activeSnapshot;
        let releaseEmbed;
        const embedGate = new Promise(resolve => { releaseEmbed = resolve; });

        Service.vectorService.embed = async (filePath, options) => {
            const lines = (await fs.readFile(filePath, 'utf8')).trim().split('\n').filter(Boolean);
            vectorCalls.push({filePath, options, records: lines.map(line => JSON.parse(line))});
            activeSnapshot = Service.getIngestionProgress({staleAfterMs: 60000});
            await embedGate;
            return {
                message  : 'Embedding complete.',
                embedded : lines.length,
                settled  : lines.length,
                remaining: 0,
                deleted  : 0
            };
        };

        const ingestPromise = Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk()]}]
        });

        while (!activeSnapshot) {
            await new Promise(resolve => setTimeout(resolve, 0));
        }

        expect(activeSnapshot).toMatchObject({
            status        : 'running',
            active        : true,
            phase         : 'embedding',
            stalled       : false,
            totalSources  : 1,
            seenSources   : 1,
            totalChunks   : 1,
            embeddedChunks: 0,
            skippedChunks : 0,
            remaining     : 1
        });

        releaseEmbed();

        const summary = await ingestPromise;
        expect(summary.ingested, 'accepted stays distinct from newly landed').toBe(1);
        expect(summary.embeddingsGenerated).toBe(1);
        expect(summary).toMatchObject({settled: 1, remaining: 0});

        const idle = Service.getIngestionProgress();
        expect(idle).toMatchObject({
            status: 'idle',
            active: false,
            phase : 'idle'
        });
        expect(idle.lastRunSummary).toMatchObject({
            status        : 'completed',
            active        : false,
            totalSources  : 1,
            seenSources   : 1,
            totalChunks   : 1,
            embeddedChunks: 1,
            remaining     : 0
        });
    });

    test('marks active progress stalled when the last progress timestamp exceeds the threshold (#14028)', () => {
        const now = Date.now();

        Service.activeIngestionProgress = {
            status          : 'running',
            phase           : 'embedding',
            startedAt       : now - 1000,
            updatedAt       : now - 1000,
            lastProgressAt  : now - 1000,
            completedAt     : null,
            tenantId        : 'tenant-a',
            repoSlug        : 'repo-a',
            totalSources    : 1,
            seenSources     : 1,
            totalChunks     : 2,
            embeddableChunks: 2,
            embeddedChunks  : 1,
            skippedChunks   : 0,
            deletedRows     : 0,
            errorCount      : 0
        };

        const snapshot = Service.getIngestionProgress({staleAfterMs: 1});

        expect(snapshot).toMatchObject({
            status   : 'running',
            active   : true,
            phase    : 'embedding',
            stalled  : true,
            remaining: 1
        });
    });

    test('rejects parsed-chunk-v1 records carrying embedding and routes caller to restore path', async () => {
        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [{...validParsedChunk(), embedding: [0.1, 0.2]}]}]
        });

        expect(summary.ingested).toBe(0);
        expect(summary.embeddingsGenerated).toBe(0);
        expect(vectorCalls).toHaveLength(0);
        expect(summary.errors[0]).toMatchObject({
            code: 'KB_PARSED_CHUNK_EMBEDDING_REJECTED'
        });
        expect(summary.errors[0].message).toContain('manageDatabaseBackup');
        expect(metrics[0].eventType).toBe('error');
    });

    test('returns a structured tenant-mismatch error instead of throwing', async () => {
        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-b',
            files   : [{parsedChunks: [validParsedChunk({tenantId: 'tenant-b'})]}]
        });

        expect(summary.ingested).toBe(0);
        expect(summary.errors[0]).toMatchObject({
            code: 'KB_INGEST_TENANT_MISMATCH'
        });
        expect(vectorCalls).toHaveLength(0);
    });

    test('returns structured caller errors for invalid file payloads and missing parsers', async () => {
        const invalidFilesSummary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : 'not-an-array'
        });

        expect(invalidFilesSummary.ingested).toBe(0);
        expect(invalidFilesSummary.errors[0]).toMatchObject({
            code: 'KB_INGEST_FILES_INVALID'
        });
        expect(metrics[0].eventType).toBe('error');

        metrics = [];

        const missingParserSummary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{
                content   : '# Missing parser',
                parserId  : 'missing-parser',
                sourcePath: 'docs/missing.md'
            }]
        });

        expect(missingParserSummary.ingested).toBe(0);
        expect(missingParserSummary.errors[0]).toMatchObject({
            code: 'KB_PARSER_NOT_REGISTERED'
        });
        expect(vectorCalls).toHaveLength(0);
        expect(metrics[0].eventType).toBe('error');
    });

    test('treats null baseRevision as first-sync (no boundary, no error)', async () => {
        const summary = await Service.ingestSourceFiles({
            tenantId    : 'tenant-a',
            repoSlug    : 'repo-a',
            files       : [],
            baseRevision: null,
            headRevision: 'head'
        });

        expect(summary.errors.some(e => e.code === 'KB_REVISION_BOUNDARY_INVALID')).toBe(false);
        expect(summary.errors.some(e => e.code === 'KB_REVISION_BOUNDARY_UNAVAILABLE')).toBe(false);
        expect(summary.errors.some(e => e.code === 'KB_REVISION_BOUNDARY_RESOLVER_FAILED')).toBe(false);
        expect(metrics[0]?.eventType).not.toBe('error');
    });

    test('rejects baseRevision-set with null headRevision via the new error message', async () => {
        const summary = await Service.ingestSourceFiles({
            tenantId    : 'tenant-a',
            repoSlug    : 'repo-a',
            files       : [],
            baseRevision: 'base',
            headRevision: null
        });

        expect(summary.errors[0]).toMatchObject({
            code   : 'KB_REVISION_BOUNDARY_INVALID',
            message: '`headRevision` is required when `baseRevision` is provided.'
        });
    });

    test('requesting derivation from an UNWIRED resolver stays fail-closed (#16799)', async () => {
        // Deliberately NOT weakened. A caller that asks this service to derive a deletion set and
        // supplies no tombstones cannot be given one, and completing anyway would let deletions
        // silently stop propagating. The tenant-sync lane was fixed by no longer asking (it proves
        // its own delta via diffRevisions) — not by making the unanswerable request succeed.
        const summary = await Service.ingestSourceFiles({
            tenantId    : 'tenant-a',
            repoSlug    : 'repo-a',
            files       : [],
            baseRevision: 'base',
            headRevision: 'head'
        });

        expect(summary.deleted).toBe(0);
        expect(summary.errors[0]).toMatchObject({
            code: 'KB_REVISION_BOUNDARY_UNAVAILABLE'
        });
        // The message must not defer the operator to a tracking item that has already closed:
        // a stale pointer reads as a roadmap promise and is worse than no pointer at all.
        expect(summary.errors[0].message).not.toContain('11637');
        expect(metrics[0]).toMatchObject({
            eventType    : 'error',
            chunksDeleted: 0
        });
    });

    test('a resolver that is PRESENT and throws still fails the run (#16799)', async () => {
        Service.revisionResolver = {
            resolveDeletedPaths: async () => {
                const error = new Error('upstream refused');
                error.code    = 'ECONNREFUSED';
                throw error;
            }
        };

        const summary = await Service.ingestSourceFiles({
            tenantId    : 'tenant-a',
            repoSlug    : 'repo-a',
            files       : [],
            baseRevision: 'base',
            headRevision: 'head'
        });

        // Absent and failed are DIFFERENT conditions. Demoting absence must never demote failure,
        // or the successor that wires a real resolver inherits a hole it cannot report through.
        expect(summary.errors[0]).toMatchObject({
            code   : 'KB_REVISION_BOUNDARY_RESOLVER_FAILED',
            details: {reason: 'ECONNREFUSED'}
        });
        // Distinguishable from "never wired" — once a real resolver lands, deletion detection must
        // be able to report its own breakage rather than looking like an absent capability.
        expect(summary.errors[0].code).not.toBe('KB_REVISION_BOUNDARY_UNAVAILABLE');
        // The thrown message may carry a clone URL or a provider response; only the bounded code travels.
        expect(JSON.stringify(summary)).not.toContain('upstream refused');
    });

    test('a HOSTILE resolver code never reaches the summary — the boundary is matching, not copying', async () => {
        // The prior control was vacuous for this: it asserted the MESSAGE was absent while the code
        // was the safe literal `ECONNREFUSED`, so it exercised the easy shape and proved nothing
        // about the field that actually travels. `error.code` is upstream-controlled.
        Service.revisionResolver = {
            resolveDeletedPaths: async () => {
                const error = new Error('fatal: could not read Username for https://user:s3cr3t@host/repo.git');
                error.code    = 'https://user:s3cr3t@host/repo.git';
                throw error;
            }
        };

        const summary = await Service.ingestSourceFiles({
            tenantId    : 'tenant-a',
            repoSlug    : 'repo-a',
            files       : [],
            baseRevision: 'base',
            headRevision: 'head'
        });

        expect(summary.errors[0]).toMatchObject({
            code   : 'KB_REVISION_BOUNDARY_RESOLVER_FAILED',
            details: {reason: 'unclassified'}
        });

        const serialized = JSON.stringify(summary);

        expect(serialized).not.toContain('s3cr3t');
        expect(serialized).not.toContain('user:');
        expect(serialized).not.toContain('https://');
        expect(serialized).not.toContain('could not read Username');
    });

    test('a PATTERN-ADMISSIBLE hostile code is still rejected — the gate is membership, not shape', async () => {
        // The control above is not sufficient on its own and @neo-gpt caught why: a URL fails any
        // `KB_*` shape check, so it passes even against a gate that only tests SHAPE. This code is
        // deliberately well-formed — it satisfies `/^KB_[A-Z0-9_]{1,120}$/` exactly — and must still
        // be refused, because the producer chooses the string and a pattern cannot bound a value
        // its own author controls.
        const hostile = 'KB_SECRET_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

        expect(hostile).toMatch(/^KB_[A-Z0-9_]{1,120}$/);

        Service.revisionResolver = {
            resolveDeletedPaths: async () => {
                const error = new Error('resolver failed');
                error.code    = hostile;
                throw error;
            }
        };

        const summary = await Service.ingestSourceFiles({
            tenantId    : 'tenant-a',
            repoSlug    : 'repo-a',
            files       : [],
            baseRevision: 'base',
            headRevision: 'head'
        });

        expect(summary.errors[0]).toMatchObject({
            code   : 'KB_REVISION_BOUNDARY_RESOLVER_FAILED',
            details: {reason: 'unclassified'}
        });
        expect(JSON.stringify(summary)).not.toContain('KB_SECRET');
    });

    test('applies tombstone, manifest, and mock revision-boundary deletion signaling', async () => {
        collection = createSpyCollection([
            {id: 'keep', metadata: {tenantId: 'tenant-a', repoSlug: 'repo-a', sourcePath: 'src/live.js'}},
            {id: 'tombstone', metadata: {tenantId: 'tenant-a', repoSlug: 'repo-a', sourcePath: 'src/delete-me.js'}},
            {id: 'manifest-orphan', metadata: {tenantId: 'tenant-a', repoSlug: 'repo-a', sourcePath: 'src/orphan.js'}},
            {id: 'revision-delete', metadata: {tenantId: 'tenant-a', repoSlug: 'repo-a', sourcePath: 'src/revision.js'}},
            {id: 'other-tenant', metadata: {tenantId: 'tenant-b', repoSlug: 'repo-a', sourcePath: 'src/delete-me.js'}}
        ]);
        Service.chromaManager = {
            getKnowledgeBaseCollection: async () => collection
        };
        Service.revisionResolver = {
            resolveDeletedPaths: async () => [{repoSlug: 'repo-a', sourcePath: 'src/revision.js'}]
        };

        const summary = await Service.ingestSourceFiles({
            tenantId        : 'tenant-a',
            repoSlug        : 'repo-a',
            files           : [],
            deleted         : [{sourcePath: 'src/delete-me.js'}],
            manifestSnapshot: {repoSlug: 'repo-a', pathsAfterPush: ['src/live.js', 'src/revision.js']},
            baseRevision    : 'base',
            headRevision    : 'head'
        });

        expect(summary.deleted).toBe(3);
        expect(Array.from(collection.state.keys()).sort()).toEqual(['keep', 'other-tenant']);
        expect(metrics[0]).toMatchObject({
            eventType    : 'tombstone',
            chunksDeleted: 3
        });
    });

    test('persists and replays an attempt-bound positive full-materialization receipt (#16045)', async () => {
        collection = createSpyCollection([
            {id: 'stale', metadata: {tenantId: 'tenant-a', repoSlug: 'repo-a', sourcePath: 'src/stale.js'}}
        ]);
        Service.chromaManager = {
            getKnowledgeBaseCollection: async () => collection
        };

        const envelope = {
            tenantId          : 'tenant-a',
            repoSlug          : 'repo-a',
            files             : [],
            headRevision      : 'head-delete-only',
            extractionIdentity: TEST_EXTRACTION_IDENTITY,
            manifestSnapshot  : {
                repoSlug          : 'repo-a',
                pathsAfterPush    : [],
                yieldedSourcePaths: [],
                extractionIdentity: TEST_EXTRACTION_IDENTITY
            }
        };
        const first = await Service.ingestSourceFilesForTenantSync({
            ...envelope,
            materializationAttempt: {
                attemptId            : 'a'.repeat(32),
                ingestContractVersion: 2
            }
        });

        expect(first).toMatchObject({
            deleted               : 1,
            errors                : [],
            materializationReceipt: {
                attemptId            : 'a'.repeat(32),
                ingestContractVersion: 2
            }
        });
        expect(first.materializationReceipt.envelopeDigest).toMatch(/^[a-f0-9]{64}$/u);

        const retry = await Service.ingestSourceFilesForTenantSync({
            ...envelope,
            materializationAttempt: {
                attemptId            : 'b'.repeat(32),
                ingestContractVersion: 2
            }
        });

        expect(retry).toMatchObject({
            deleted               : 0,
            errors                : [],
            materializationReceipt: {
                attemptId            : 'a'.repeat(32),
                ingestContractVersion: 2,
                envelopeDigest       : first.materializationReceipt.envelopeDigest
            }
        });

        await Service.setTenantManifest({
            tenantId      : 'tenant-a',
            repoSlug      : 'repo-a',
            pathsAfterPush: []
        });
        const afterPhysicalOnlyWrite = await Service.getTenantManifest({
            tenantId: 'tenant-a',
            repoSlug: 'repo-a'
        });

        expect(afterPhysicalOnlyWrite.materializationReceipt).toEqual(first.materializationReceipt);
        expect(afterPhysicalOnlyWrite.extractionSnapshot).toMatchObject({
            yieldedSourcePaths: [],
            extractionIdentity: TEST_EXTRACTION_IDENTITY,
            proof             : first.materializationReceipt
        });
    });

    test('error-bearing retries preserve older proof-bound extraction authority (#16045)', async () => {
        collection = createSpyCollection([
            {id: 'stale', metadata: {tenantId: 'tenant-a', repoSlug: 'repo-a', sourcePath: 'src/stale.js'}}
        ]);
        Service.chromaManager = {
            getKnowledgeBaseCollection: async () => collection
        };

        const envelope = {
            tenantId          : 'tenant-a',
            repoSlug          : 'repo-a',
            files             : [],
            headRevision      : 'head-error-retry',
            extractionIdentity: TEST_EXTRACTION_IDENTITY,
            manifestSnapshot  : {
                repoSlug          : 'repo-a',
                pathsAfterPush    : [],
                yieldedSourcePaths: [],
                extractionIdentity: TEST_EXTRACTION_IDENTITY
            }
        };
        const first = await Service.ingestSourceFilesForTenantSync({
            ...envelope,
            materializationAttempt: {
                attemptId            : 'e'.repeat(32),
                ingestContractVersion: 2
            }
        });

        expect(first.materializationReceipt).toBeTruthy();

        const errored = await Service.ingestSourceFilesForTenantSync({
            ...envelope,
            baseRevision          : 'base-requiring-unavailable-resolver',
            materializationAttempt: {
                attemptId            : 'f'.repeat(32),
                ingestContractVersion: 2
            }
        });

        expect(errored.errors).toContainEqual(expect.objectContaining({
            code: 'KB_REVISION_BOUNDARY_UNAVAILABLE'
        }));
        expect(errored.materializationReceipt).toBeUndefined();
        const afterError = await Service.getTenantManifest({
            tenantId: 'tenant-a',
            repoSlug: 'repo-a'
        });

        expect(afterError.materializationReceipt).toEqual(first.materializationReceipt);
        expect(afterError.extractionSnapshot).toMatchObject({
            yieldedSourcePaths: [],
            extractionIdentity: TEST_EXTRACTION_IDENTITY,
            proof             : first.materializationReceipt
        });
    });

    test('an authoritative empty manifest earns a current digest-bound receipt (#16577)', async () => {
        const
            attempt = {
                attemptId            : 'c'.repeat(32),
                ingestContractVersion: 2
            },
            envelope = {
                tenantId          : 'tenant-a',
                repoSlug          : 'repo-empty',
                files             : [],
                headRevision      : 'head-empty',
                extractionIdentity: TEST_EXTRACTION_IDENTITY,
                manifestSnapshot  : {
                    repoSlug          : 'repo-empty',
                    pathsAfterPush    : [],
                    yieldedSourcePaths: [],
                    extractionIdentity: TEST_EXTRACTION_IDENTITY
                }
            },
            summary = await Service.ingestSourceFilesForTenantSync({
                ...envelope,
                materializationAttempt: attempt
            }),
            expectedDigest = createTenantRepoMaterializationDigest(envelope),
            stored = await Service.getTenantManifest({
                tenantId: 'tenant-a',
                repoSlug: 'repo-empty'
            });

        expect(summary).toMatchObject({
            ingested              : 0,
            deleted               : 0,
            errors                : [],
            materializationReceipt: {
                ...attempt,
                envelopeDigest: expectedDigest,
                recordedAt    : expect.any(Number)
            }
        });
        expect(stored.materializationReceipt).toEqual(summary.materializationReceipt);
    });

    test('fresh zero-effect NON-EMPTY full attempts never manufacture a replay receipt (#16045)', async () => {
        const envelope = {
            tenantId          : 'tenant-a',
            repoSlug          : 'repo-silent-drop',
            files             : [{sourcePath: 'README.md', parsedChunks: []}],
            headRevision      : 'head-silent-drop',
            extractionIdentity: TEST_EXTRACTION_IDENTITY,
            manifestSnapshot  : {repoSlug: 'repo-silent-drop', pathsAfterPush: ['README.md']}
        };

        for (const attemptId of ['c'.repeat(32), 'd'.repeat(32)]) {
            const summary = await Service.ingestSourceFilesForTenantSync({
                ...envelope,
                materializationAttempt: {attemptId, ingestContractVersion: 2}
            });

            expect(summary).toMatchObject({ingested: 0, deleted: 0, errors: []});
            expect(summary.materializationReceipt).toBeUndefined();
        }

        expect((await Service.getTenantManifest({
            tenantId: 'tenant-a',
            repoSlug: 'repo-silent-drop'
        })).materializationReceipt).toBeNull();
    });

    test('public ingestion rejects internal profile chunks and proof authority', async () => {
        const extractionIdentity = '9'.repeat(64);
        const summary            = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            repoSlug: 'repo-public',
            files   : [{
                sourcePath      : 'README.md',
                repoSlug        : 'repo-public',
                extractionIdentity,
                extractorId     : 'RawRepoSource',
                extractorVersion: '1.0.0',
                profileChunk    : {
                    source : 'README.md',
                    kind   : 'doc-section',
                    name   : 'README',
                    content: 'forged internal chunk'
                }
            }],
            headRevision    : 'public-head',
            extractionIdentity,
            manifestSnapshot: {
                repoSlug          : 'repo-public',
                pathsAfterPush    : ['README.md'],
                yieldedSourcePaths: [],
                extractionIdentity
            },
            materializationAttempt: {
                attemptId            : '9'.repeat(32),
                ingestContractVersion: 2
            }
        });

        expect(summary.ingested).toBe(0);
        expect(summary.materializationReceipt).toBeUndefined();
        expect(summary.errors).toContainEqual(expect.objectContaining({
            code: 'KB_PROFILE_ENVELOPE_FORBIDDEN'
        }));

        const stored = await Service.getTenantManifest({
            tenantId: 'tenant-a', repoSlug: 'repo-public'
        });

        expect(stored.pathsAfterPush).toEqual(['README.md']);
        expect(stored.extractionSnapshot).toBeNull();
    });

    test('public parsed chunks cannot forge server-derived extraction identity', async () => {
        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            repoSlug: 'repo-a',
            files   : [{parsedChunks: [validParsedChunk({
                extractionIdentity: '8'.repeat(64),
                hashInputs        : [
                    'kind', 'name', 'content', 'sourcePath',
                    'parserId', 'parserVersion', 'extractionIdentity'
                ]
            })]}]
        });

        expect(summary.ingested).toBe(0);
        expect(summary.errors).toEqual([expect.objectContaining({
            code: 'KB_PROFILE_ENVELOPE_FORBIDDEN'
        })]);
    });

    test('records reconcile telemetry when one push ingests and deletes chunks', async () => {
        collection = createSpyCollection([
            {id: 'deleted', metadata: {tenantId: 'tenant-a', repoSlug: 'repo-a', sourcePath: 'src/deleted.js'}}
        ]);
        Service.chromaManager = {
            getKnowledgeBaseCollection: async () => collection
        };

        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            repoSlug: 'repo-a',
            files   : [{parsedChunks: [validParsedChunk({sourcePath: 'src/new.js'})]}],
            deleted : [{sourcePath: 'src/deleted.js'}]
        });

        expect(summary.ingested).toBe(1);
        expect(summary.deleted).toBe(1);
        expect(metrics[0]).toMatchObject({
            eventType     : 'reconcile',
            chunksEmbedded: 1,
            chunksDeleted : 1
        });
    });

    test('server-side raw parsing consumes registered parsers and normalizes legacy chunks', async () => {
        const parser = {
            parse: content => [{
                content,
                kind      : 'doc-section',
                line_start: 1,
                line_end  : 1,
                name      : 'docs/readme.md - Intro',
                source    : 'docs/readme.md'
            }]
        };

        Service.sourceRegistry = {
            getParserIds: () => ['mock-parser'],
            getParsers  : () => [parser]
        };

        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            repoSlug: 'repo-a',
            files   : [{
                content      : '# Intro',
                parserId     : 'mock-parser',
                parserVersion: '1.2.3',
                rootKind     : 'external-source',
                sourcePath   : 'docs/readme.md'
            }]
        });

        expect(summary.ingested).toBe(1);
        expect(summary.errors).toEqual([]);
        expect(vectorCalls[0].records[0]).toMatchObject({
            parserId     : 'mock-parser',
            parserVersion: '1.2.3',
            sourcePath   : 'docs/readme.md',
            type         : 'doc-section'
        });
    });

    test('splits over-budget client parsed chunks while embedding safe chunks', async () => {
        Service.resolveEmbeddingInputGuardrail = () => createEmbeddingGuardrail();
        const monsterContent = Array.from({length: 12}, (_, index) => `line-${index} ${'x'.repeat(24)}`).join('\n');

        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [
                validParsedChunk({sourcePath: 'src/safe.js', content: 'short payload'}),
                validParsedChunk({sourcePath: 'src/monster.js', content: monsterContent})
            ]}]
        });

        expect(summary.ingested).toBeGreaterThan(1);
        expect(summary.embeddingsGenerated).toBe(summary.ingested);
        expect(summary.skippedOversized).toBe(0);
        expect(summary.errors).toEqual([]);
        expect(vectorCalls).toHaveLength(1);
        expect(vectorCalls[0].records[0].sourcePath).toBe('src/safe.js');

        const splitRecords = vectorCalls[0].records.filter(record => record.sourcePath === 'src/monster.js');

        expect(splitRecords.length).toBeGreaterThan(1);
        expect(splitRecords.map(record => record.oversizedSplitIndex)).toEqual(splitRecords.map((_, index) => index));
        expect(splitRecords.every(record => record.oversizedSplit === true)).toBe(true);
        expect(splitRecords.every(record => record.oversizedSplitTotal === splitRecords.length)).toBe(true);
        expect(new Set(splitRecords.map(record => record.id)).size).toBe(splitRecords.length);
        expect(metrics[0]).toMatchObject({
            eventType     : 'ingest',
            chunksTotal   : summary.ingested,
            chunksEmbedded: summary.ingested
        });

        const firstIds = splitRecords.map(record => record.id);
        vectorCalls = [];
        metrics     = [];

        await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk({sourcePath: 'src/monster.js', content: monsterContent})]}]
        });

        expect(vectorCalls[0].records.map(record => record.id)).toEqual(firstIds);
    });

    test('splits over-budget raw fallback files before VectorService receives a temp JSONL', async () => {
        Service.resolveEmbeddingInputGuardrail = () => createEmbeddingGuardrail();

        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            repoSlug: 'repo-a',
            files   : [{
                content   : Array.from({length: 12}, (_, index) => `section-${index} ${'y'.repeat(24)}`).join('\n'),
                sourcePath: 'docs/monster.md'
            }]
        });

        expect(summary.ingested).toBeGreaterThan(1);
        expect(summary.embeddingsGenerated).toBe(summary.ingested);
        expect(summary.skippedOversized).toBe(0);
        expect(summary.errors).toEqual([]);
        expect(vectorCalls).toHaveLength(1);
        expect(vectorCalls[0].records.length).toBe(summary.ingested);
        expect(vectorCalls[0].records.every(record => record.sourcePath === 'docs/monster.md')).toBe(true);
        expect(vectorCalls[0].records.every(record => record.parserId === 'raw-text')).toBe(true);
        expect(vectorCalls[0].records.every(record => record.oversizedSplit === true)).toBe(true);
        expect(metrics[0]).toMatchObject({
            eventType     : 'ingest',
            chunksTotal   : summary.ingested,
            chunksEmbedded: summary.ingested
        });
    });

    test('#17013 keeps production-sized single-line ingestion bounded and lossless', async () => {
        const content = 'z'.repeat(105_000);

        Service.resolveEmbeddingInputGuardrail = () => createEmbeddingGuardrail({
            contextLimitTokens       : 40_000,
            safeProcessingLimitTokens: 33_400
        });

        const startedAt = performance.now();
        const summary   = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            repoSlug: 'repo-a',
            files   : [{
                content,
                sourcePath: 'dist/generated.min.js'
            }]
        });
        const durationMs = performance.now() - startedAt;
        const records    = vectorCalls[0].records;

        expect(durationMs).toBeLessThan(1_000);
        expect(summary.ingested).toBeGreaterThan(1);
        expect(summary.embeddingsGenerated).toBe(summary.ingested);
        expect(summary.errors).toEqual([]);
        expect(records.every(record => record.sourcePath === 'dist/generated.min.js')).toBe(true);
        expect(records.every(record => record.oversizedSplit === true)).toBe(true);
        expect(records.map(record => record.content).join('')).toBe(content);
    });

    test('keeps skip diagnostics for over-budget chunks that cannot be split', async () => {
        Service.resolveEmbeddingInputGuardrail = () => createEmbeddingGuardrail({
            contextLimitTokens       : 50,
            safeProcessingLimitTokens: 40
        });

        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk({
                content   : '',
                name      : 'x'.repeat(300),
                sourcePath: 'src/metadata-only.js'
            })]}]
        });

        expect(summary.ingested).toBe(0);
        expect(summary.embeddingsGenerated).toBe(0);
        expect(summary.skippedOversized).toBe(1);
        expect(summary.errors[0]).toMatchObject({
            code   : 'KB_INGEST_INPUT_SIZE_EXCEEDED',
            details: {
                sourcePath       : 'src/metadata-only.js',
                parserId         : 'client-parser',
                embeddingProvider: 'openAiCompatible'
            }
        });
        expect(summary.errors[0].details).not.toHaveProperty('content');
        expect(vectorCalls).toHaveLength(0);

        const idle = Service.getIngestionProgress();

        expect(idle.lastRunSummary).toMatchObject({
            status        : 'completed_with_errors',
            totalChunks   : 1,
            embeddedChunks: 0,
            skippedChunks : 1,
            remaining     : 0
        });
    });

    test('applies the band on a non-local provider too — an over-band input is refused with a receipt, never waved through unmeasured', async () => {
        // The pre-fix shape keyed the guard on a hand-maintained local set: gemini ingestion
        // skipped the measurement entirely and this document sailed past the band. The guard
        // now measures every provider; `recognized: false` is a receipt flag, not an exemption.
        Service.resolveEmbeddingInputGuardrail = () => createEmbeddingGuardrail({
            recognized               : false,
            embeddingProvider        : 'gemini',
            contextLimitTokens       : 50,
            safeProcessingLimitTokens: 1,
            model                    : 'gemini-embedding-001'
        });

        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk({
                content   : '',
                name      : 'x'.repeat(300),
                sourcePath: 'src/remote-large.js'
            })]}]
        });

        expect(summary.ingested).toBe(0);
        expect(summary.embeddingsGenerated).toBe(0);
        expect(summary.skippedOversized).toBe(1);
        expect(summary.errors[0]).toMatchObject({
            code   : 'KB_INGEST_INPUT_SIZE_EXCEEDED',
            details: {
                sourcePath       : 'src/remote-large.js',
                embeddingProvider: 'gemini'
            }
        });
        expect(vectorCalls).toHaveLength(0); // nothing over the band reaches the provider
    });

    test('an under-band document on a non-local provider passes — measured, not exempt', async () => {
        Service.resolveEmbeddingInputGuardrail = () => createEmbeddingGuardrail({
            recognized               : false,
            embeddingProvider        : 'gemini',
            contextLimitTokens       : 50_000,
            safeProcessingLimitTokens: 40_000,
            model                    : 'gemini-embedding-001'
        });

        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk({
                sourcePath: 'src/remote-small.js',
                content   : 'x'.repeat(300)
            })]}]
        });

        expect(summary.ingested).toBe(1);
        expect(summary.embeddingsGenerated).toBe(1);
        expect(summary.skippedOversized).toBe(0);
        expect(summary.errors).toEqual([]);
        expect(vectorCalls).toHaveLength(1);
        expect(vectorCalls[0].records[0].sourcePath).toBe('src/remote-small.js');
    });

    test('captures VectorService refusal as a summary error without losing the summary', async () => {
        Service.vectorService = {
            embed: async () => ({
                error  : 'KB sync work volume exceeds MCP-callable threshold',
                code   : 'KB_SYNC_VOLUME_EXCEEDED',
                message: 'too many chunks'
            })
        };

        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk()]}]
        });

        expect(summary.ingested).toBe(1);
        expect(summary.embeddingsGenerated).toBe(0);
        expect(summary.errors[0]).toMatchObject({
            code   : 'KB_SYNC_VOLUME_EXCEEDED',
            message: 'too many chunks'
        });
        expect(metrics[0].eventType).toBe('error');
    });

    test('threads viaMcp:false to VectorService.embed for the bulk CLI path (#11635)', async () => {
        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk()]}],
            viaMcp  : false
        });

        expect(summary.ingested).toBe(1);
        expect(vectorCalls).toHaveLength(1);
        expect(vectorCalls[0].options.viaMcp).toBe(false);
    });

    test('defaults to the MCP-safe viaMcp:true when the caller omits viaMcp (#11635)', async () => {
        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk()]}]
        });

        expect(summary.ingested).toBe(1);
        expect(vectorCalls[0].options.viaMcp).toBe(true);
    });

    test('preserves an explicit viaMcp:true for the MCP facade path (#11635)', async () => {
        await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk()]}],
            viaMcp  : true
        });

        expect(vectorCalls[0].options.viaMcp).toBe(true);
    });

    test('stamps the resolved tenant-config version onto the ingestion tenant context (#11637)', async () => {
        Service.getTenantConfig = async () => ({version: 7});

        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk()]}]
        });

        expect(summary.ingested).toBe(1);
        expect(vectorCalls[0].options.tenantContext.configVersion).toBe(7);
    });

    test('only trusted replays receive the declared profile for their own repository', async () => {
        const profile = {repoSlug: 'repo-a', extractionIdentity: TEST_EXTRACTION_IDENTITY},
              payload = {tenantId: 'tenant-a', repoSlug: 'repo-a', files: [{parsedChunks: [validParsedChunk()]}]};

        Service.getTenantConfig = async () => ({version: 7, tenantRepos: [profile]});
        await Service.ingestSourceFiles(payload);
        await Service.ingestSourceFilesForTenantSync({...payload, files: [
            ...payload.files, {parsedChunks: [validParsedChunk({repoSlug: 'repo-b'})]}
        ]});

        expect(vectorCalls.map(call => call.options.tenantContext.activeProfile)).toEqual([undefined, profile, undefined]);

        const stale = validParsedChunk({extractionIdentity: 'a'.repeat(64)});
        const result = await Service.ingestSourceFilesForTenantSync({...payload, files: [{parsedChunks: [stale]}]});

        expect(result.errors[0]?.code).toBe('KB_INGEST_ENVELOPE_EXTRACTION_IDENTITY_MISMATCH');
        // Same profile, newer config. A delayed versioned attempt must stop before any writes,
        // including if the second config lookup fails and would otherwise fall back to zero.
        const attempt = {...payload, extractionIdentity: profile.extractionIdentity,
            materializationAttempt: {attemptId: 'a'.repeat(32), ingestContractVersion: 2, tenantConfigVersion: 6}};
        for (const resolve of [Service.getTenantConfig, async () => { throw Error('graph unavailable'); }]) {
            Service.getTenantConfig = resolve;
            const rejected = await Service.ingestSourceFilesForTenantSync(attempt);
            expect(rejected.errors[0]?.code).toBe('KB_INGEST_ENVELOPE_CONFIG_MISMATCH');
        }
        expect(vectorCalls).toHaveLength(3);
    });

    test('degrades tenantConfigVersion to 0 when tenant-config resolution fails — ingest still succeeds (#11637)', async () => {
        Service.getTenantConfig = async () => { throw new Error('graph unavailable'); };

        const summary = await Service.ingestSourceFiles({
            tenantId: 'tenant-a',
            files   : [{parsedChunks: [validParsedChunk()]}]
        });

        expect(summary.ingested).toBe(1);
        expect(summary.errors).toEqual([]);
        expect(vectorCalls[0].options.tenantContext.configVersion).toBe(0);
    });

    test('scopes default-tier tenantRepos validation per tenant so one bad entry fails only its own tenant (#2668)', async () => {
        const originalReadBootstrap = Service.readKbConfigBootstrap,
              restoreAiConfig       = snapshotAiConfig(aiConfig, {
                  tenantRepos: [
                      {
                          tenantId     : 'tenant-a',
                          cloneUrl     : 'https://github.com/neomjs/a.git',
                          credentialRef: 'env:A'
                      },
                      {
                          tenantId: 'tenant-b',
                          cloneUrl: 'https://github.com/neomjs/b.git'
                      }
                  ]
              });

        Service.getTenantConfig       = originals.getTenantConfig;
        Service.readKbConfigBootstrap = () => null;

        try {
            const configA = await Service.getTenantConfig({tenantId: 'tenant-a'});

            expect(configA.source).toBe('default');
            expect(configA.tenantRepos).toHaveLength(1);
            expect(configA.tenantRepos[0]).toMatchObject({
                tenantId     : 'tenant-a',
                cloneUrl     : 'https://github.com/neomjs/a.git',
                credentialRef: 'env:A',
                repoSlug     : 'github.com/neomjs/a'
            });

            await expect(Service.getTenantConfig({tenantId: 'tenant-b'})).rejects.toMatchObject({
                code: 'KB_TENANT_REPO_CREDENTIAL_REF_REQUIRED'
            });

            const configC = await Service.getTenantConfig({tenantId: 'tenant-c'});
            expect(configC.source).toBe('default');
            expect(configC.tenantRepos).toEqual([]);

            // A raw-file push resolves getTenantConfig via resolveTenantParser: the healthy
            // tenant lands cleanly while the tenant owning the invalid default entry fails.
            Service.requestContextService = {
                getAgentIdentityNodeId: () => '@tenant-a',
                getUserId             : () => 'tenant-a'
            };

            const summaryA = await Service.ingestSourceFiles({
                tenantId: 'tenant-a',
                repoSlug: 'github.com/neomjs/a',
                files   : [{sourcePath: 'src/ok.js', content: 'export const ok = 1;'}]
            });

            expect(summaryA.errors).toEqual([]);
            expect(summaryA.ingested).toBe(1);
            expect(summaryA.embeddingsGenerated).toBe(1);
            expect(vectorCalls).toHaveLength(1);

            Service.requestContextService = {
                getAgentIdentityNodeId: () => '@tenant-b',
                getUserId             : () => 'tenant-b'
            };

            const summaryB = await Service.ingestSourceFiles({
                tenantId: 'tenant-b',
                repoSlug: 'github.com/neomjs/b',
                files   : [{sourcePath: 'src/bad.js', content: 'export const bad = 1;'}]
            });

            expect(summaryB.ingested).toBe(0);
            expect(summaryB.embeddingsGenerated).toBe(0);
            expect(summaryB.errors).toHaveLength(1);
            expect(summaryB.errors[0].code).toBe('KB_TENANT_REPO_CREDENTIAL_REF_REQUIRED');
            expect(vectorCalls).toHaveLength(1);
        } finally {
            Service.readKbConfigBootstrap = originalReadBootstrap;
            restoreAiConfig();
        }
    });
});

test.describe('IngestionService.persistManifestSnapshot receipt-absence diagnostic', () => {
    let Service, classifyManifestProofCompatibility, logger, originalGraphService, originalWarn, warnings;

    const chunkId = 'a'.repeat(64);

    const durableFence = (disposition, code=classifyEmbedFailureCode('EMBEDDING_PROBE_TIMEOUT')) => ({
        code,
        details: {chunkId, disposition, reasonCode: code}
    });

    test.beforeAll(async () => {
        const module = await import('../../../../../../ai/services/knowledge-base/IngestionService.mjs');

        Service                            = module.default;
        classifyManifestProofCompatibility = module.classifyManifestProofCompatibility;
        logger                             = (await import('../../../../../../ai/mcp/server/knowledge-base/logger.mjs')).default;
    });

    test.beforeEach(() => {
        warnings             = [];
        originalGraphService = Service.graphService;
        originalWarn         = logger.warn;
        Service.graphService = createGraphStub();
        logger.warn          = (message, details) => warnings.push({message, details});
    });

    test.afterEach(() => {
        Service.graphService = originalGraphService;
        logger.warn          = originalWarn;
    });

    test('names WHY no receipt was produced when the attempt is absent', async () => {
        // Every branch that skips receipt creation did so silently, so a manifest persisted WITHOUT
        // a receipt — the shape that makes a fully successful ingest read as EMPTY_MATERIALIZATION
        // downstream — was unattributable from any log. Observed live with ingested=50,
        // embeddings=50, errors=0 and no receipt on either configured repo.
        const summary = {ingested: 50, deleted: 0, errors: []};

        await Service.persistManifestSnapshot({
            manifestSnapshot: {repoSlug: 'diag-repo', pathsAfterPush: ['a.txt']},
            files           : [{sourcePath: 'a.txt', repoSlug: 'diag-repo', content: 'x'}],
            headRevision    : 'sha-diagnostic',
            // No materializationAttempt: the branch that leaves `receipt` null while touching
            // neither `summary.errors` nor any log.
            tenantContext   : {tenantId: 'diag-tenant', repoSlug: 'diag-repo'},
            summary
        });

        const hit = warnings.find(entry => entry.message.includes('without a materialization receipt'));

        expect(hit).toBeTruthy();
        expect(hit.details).toMatchObject({
            attemptPresentAfterValidation: false,
            attemptAccepted              : false,
            ingested                     : 50,
            errorCount                   : 0
        });

        // Counts and booleans only — no path, filename, or revision in the diagnostic.
        const serialized = JSON.stringify(hit.details);
        expect(serialized).not.toContain('a.txt');
        expect(serialized).not.toContain('sha-diagnostic')
    });

    test('stays silent when a receipt IS produced', async () => {
        // A diagnostic that fires on the healthy path becomes noise, and noise trains the reader to
        // skip the line that matters.
        const summary = {ingested: 3, deleted: 0, errors: []};

        await Service.persistManifestSnapshot({
            manifestSnapshot      : {
                repoSlug          : 'diag-ok',
                pathsAfterPush    : ['b.txt'],
                yieldedSourcePaths: ['b.txt'],
                extractionIdentity: TEST_EXTRACTION_IDENTITY
            },
            files                 : [{sourcePath: 'b.txt', repoSlug: 'diag-ok', content: 'y'}],
            headRevision          : 'sha-ok',
            materializationAttempt: {attemptId: 'a'.repeat(32), ingestContractVersion: 2},
            tenantContext         : {tenantId: 'diag-tenant', repoSlug: 'diag-ok'},
            summary
        });

        expect(warnings.find(entry => entry.message.includes('without a materialization receipt'))).toBeFalsy()
    });

    /*
     * The receipt shortcut a slice budget opens.
     *
     * A materialization receipt asserts the corpus is WHOLE: the next tenant sweep matches it
     * against the envelope digest and, on a hit, skips ingestion entirely. A budgeted slice has
     * positive effect — chunks really landed — so an effect-only mint produces proof of
     * completeness for a corpus with an outstanding remainder, and the following sweep settles a
     * checkpoint over work that never landed.
     *
     * Asserted against the real `persistManifestSnapshot` rather than through the tenant sweep,
     * because the sweep's own `partial-progress` branch returns before the checkpoint advances and
     * would make this pass with the veto removed — a vacuous arm. This drives the rule directly.
     */
    test('REGRESSION: a yielded summary mints NO materialization receipt, however much landed', async () => {
        const persist = yielded => Service.persistManifestSnapshot({
            manifestSnapshot      : {
                repoSlug          : 'slice-repo',
                pathsAfterPush    : ['c.txt'],
                yieldedSourcePaths: ['c.txt'],
                extractionIdentity: TEST_EXTRACTION_IDENTITY
            },
            files                 : [{sourcePath: 'c.txt', repoSlug: 'slice-repo', content: 'z'}],
            headRevision          : 'sha-slice',
            materializationAttempt: {attemptId: 'c'.repeat(32), ingestContractVersion: 2},
            tenantContext         : {tenantId: 'slice-tenant', repoSlug: 'slice-repo'},
            // Substantial positive effect on BOTH runs — the discriminator under test is `yielded`
            // alone, so effect cannot be what separates them.
            summary               : {ingested: 500, deleted: 0, errors: [], yielded}
        });

        await persist(true);

        const afterYield = await Service.getTenantManifest({tenantId: 'slice-tenant', repoSlug: 'slice-repo'});

        expect(
            afterYield?.materializationReceipt ?? null,
            'a bounded slice minted proof that the corpus is complete — the next sweep will match it and skip ingestion'
        ).toBeNull();

        // CONTROL: the identical call with `yielded: false` MUST mint. Without this the arm passes
        // by proving receipts never mint at all, which would break crash-after-complete recovery
        // and look like a fix.
        await persist(false);

        const afterComplete = await Service.getTenantManifest({tenantId: 'slice-tenant', repoSlug: 'slice-repo'});

        expect(
            afterComplete?.materializationReceipt ?? null,
            'a run that exhausted its corpus must still mint — the veto is scoped to yielded runs'
        ).toBeTruthy();
    });

    test('receipt reuse and snapshot advancement differ only for a clean yielded retry', () => {
        const rows = [
            {
                label   : 'clean-complete',
                summary : {errors: [], yielded: false},
                expected: {receiptReuseCompatible: true, snapshotAdvanceCompatible: true}
            },
            {
                label   : 'clean-yielded',
                summary : {errors: [], yielded: true},
                expected: {receiptReuseCompatible: true, snapshotAdvanceCompatible: false}
            },
            {
                label   : 'fence-complete',
                summary : {errors: [durableFence('proven-content-poison')], yielded: false},
                expected: {receiptReuseCompatible: true, snapshotAdvanceCompatible: true}
            },
            {
                label   : 'fence-yielded',
                summary : {errors: [durableFence('proven-content-poison')], yielded: true},
                expected: {receiptReuseCompatible: false, snapshotAdvanceCompatible: false}
            },
            {
                label   : 'ordinary-error',
                summary : {errors: [{code: 'KB_INGEST_FAILED'}], yielded: false},
                expected: {receiptReuseCompatible: false, snapshotAdvanceCompatible: false}
            }
        ];

        for (const {label, summary, expected} of rows) {
            expect(classifyManifestProofCompatibility(summary), label).toMatchObject(expected)
        }
    });

    test('a clean yielded retry reuses matching proof without advancing the extraction snapshot', async () => {
        const
            repoSlug = 'clean-yielded-retry',
            envelope = {
                manifestSnapshot: {
                    repoSlug,
                    pathsAfterPush    : ['pending.txt'],
                    yieldedSourcePaths: ['pending.txt'],
                    extractionIdentity: TEST_EXTRACTION_IDENTITY
                },
                files        : [{sourcePath: 'pending.txt', repoSlug, content: 'pending'}],
                headRevision : 'sha-clean-yielded-retry',
                tenantContext: {tenantId: 'retry-tenant', repoSlug}
            };

        await Service.persistManifestSnapshot({
            ...envelope,
            materializationAttempt: {attemptId: '8'.repeat(32), ingestContractVersion: 2},
            summary               : {ingested: 1, deleted: 0, errors: [], yielded: false}
        });

        const completed = await Service.getTenantManifest({
            tenantId: 'retry-tenant', repoSlug
        });
        const retrySummary = {ingested: 1, deleted: 0, errors: [], yielded: true};

        await Service.persistManifestSnapshot({
            ...envelope,
            materializationAttempt: {attemptId: '9'.repeat(32), ingestContractVersion: 2},
            summary               : retrySummary
        });

        const stored = await Service.getTenantManifest({tenantId: 'retry-tenant', repoSlug});

        expect(retrySummary.materializationReceipt).toEqual(completed.materializationReceipt);
        expect(stored.materializationReceipt).toEqual(completed.materializationReceipt);
        expect(stored.extractionSnapshot).toEqual(completed.extractionSnapshot);
    });

    test('validated fence-only summaries mint positive-effect proof for both fence families (#17440)', async () => {
        const cases = [
            ['content-poison', durableFence('proven-content-poison')],
            ['undeliverable', durableFence(
                'undeliverable-at-geometry',
                KB_VECTOR_EMBED_UNDELIVERABLE_AT_GEOMETRY
            )]
        ];

        for (const [repoSlug, error] of cases) {
            const attempt = {
                attemptId            : (repoSlug === 'content-poison' ? 'd' : 'e').repeat(32),
                ingestContractVersion: 2
            };

            await Service.persistManifestSnapshot({
                manifestSnapshot      : {
                    repoSlug,
                    pathsAfterPush    : ['fenced.txt'],
                    yieldedSourcePaths: ['fenced.txt'],
                    extractionIdentity: TEST_EXTRACTION_IDENTITY
                },
                files                 : [{sourcePath: 'fenced.txt', repoSlug, content: 'fenced'}],
                headRevision          : `sha-${repoSlug}`,
                materializationAttempt: attempt,
                tenantContext         : {tenantId: 'fence-tenant', repoSlug},
                summary               : {ingested: 1, deleted: 0, errors: [error], yielded: false}
            });

            const stored = await Service.getTenantManifest({tenantId: 'fence-tenant', repoSlug});

            expect(stored.materializationReceipt).toMatchObject(attempt);
            expect(stored.materializationReceipt.envelopeDigest).toMatch(/^[a-f0-9]{64}$/u);
        }
    });

    test('a live or malformed row beside durable fences vetoes proof (#17440)', async () => {
        const cases = [
            ['mixed-live', [
                durableFence('proven-content-poison'),
                {code: classifyEmbedFailureCode('EMBEDDING_PROBE_TIMEOUT')}
            ]],
            ['malformed-fence', [{
                ...durableFence('proven-content-poison'),
                details: {
                    ...durableFence('proven-content-poison').details,
                    reasonCode: 'KB_VECTOR_EMBED_PROVIDER_TIMEOUT'
                }
            }]],
            ['unknown-disposition', [{
                ...durableFence('proven-content-poison'),
                details: {...durableFence('proven-content-poison').details, disposition: 'foreign-fence'}
            }]],
            ['invalid-chunk-id', [{
                ...durableFence('proven-content-poison'),
                details: {...durableFence('proven-content-poison').details, chunkId: 'not-a-hash'}
            }]],
            ['missing-details', [{code: classifyEmbedFailureCode('EMBEDDING_PROBE_TIMEOUT')}]]
        ];

        for (const [repoSlug, errors] of cases) {
            await Service.persistManifestSnapshot({
                manifestSnapshot      : {
                    repoSlug,
                    pathsAfterPush    : ['blocked.txt'],
                    yieldedSourcePaths: ['blocked.txt'],
                    extractionIdentity: TEST_EXTRACTION_IDENTITY
                },
                files                 : [{sourcePath: 'blocked.txt', repoSlug, content: 'blocked'}],
                headRevision          : `sha-${repoSlug}`,
                materializationAttempt: {attemptId: 'f'.repeat(32), ingestContractVersion: 2},
                tenantContext         : {tenantId: 'fence-tenant', repoSlug},
                summary               : {ingested: 1, deleted: 0, errors, yielded: false}
            });

            const stored = await Service.getTenantManifest({tenantId: 'fence-tenant', repoSlug});

            expect(stored.materializationReceipt ?? null).toBeNull();
        }
    });

    test('yield remains a hard receipt veto for a validated fence-only summary (#17440)', async () => {
        const
            repoSlug = 'yielded-fence',
            envelope = {
                manifestSnapshot: {
                    repoSlug,
                    pathsAfterPush    : ['pending.txt'],
                    yieldedSourcePaths: ['pending.txt'],
                    extractionIdentity: TEST_EXTRACTION_IDENTITY
                },
                files        : [{sourcePath: 'pending.txt', repoSlug, content: 'pending'}],
                headRevision : 'sha-yielded-fence',
                tenantContext: {tenantId: 'fence-tenant', repoSlug}
            };

        // Seed matching complete proof. Without this setup, the second call can only test fresh
        // mint; deleting the fence-only REUSE veto would stay green.
        await Service.persistManifestSnapshot({
            ...envelope,
            materializationAttempt: {attemptId: '0'.repeat(32), ingestContractVersion: 2},
            summary               : {ingested: 1, deleted: 0, errors: [], yielded: false}
        });

        const completed = await Service.getTenantManifest({
            tenantId: 'fence-tenant', repoSlug
        });

        expect(completed.materializationReceipt).toBeTruthy();

        const yieldedSummary = {
            ingested: 1,
            deleted : 0,
            errors  : [durableFence('proven-content-poison')],
            yielded : true
        };

        await Service.persistManifestSnapshot({
            ...envelope,
            materializationAttempt: {attemptId: '1'.repeat(32), ingestContractVersion: 2},
            summary               : yieldedSummary
        });

        const stored = await Service.getTenantManifest({tenantId: 'fence-tenant', repoSlug});

        expect(yieldedSummary.materializationReceipt).toBeUndefined();
        expect(stored.materializationReceipt).toEqual(completed.materializationReceipt);
        expect(stored.extractionSnapshot).toEqual(completed.extractionSnapshot);
    });

    test('a fence-only retry reuses matching completed proof (#17440)', async () => {
        const
            repoSlug = 'fence-retry',
            envelope = {
                manifestSnapshot: {
                    repoSlug,
                    pathsAfterPush    : ['settled.txt'],
                    yieldedSourcePaths: ['settled.txt'],
                    extractionIdentity: TEST_EXTRACTION_IDENTITY
                },
                files        : [{sourcePath: 'settled.txt', repoSlug, content: 'settled'}],
                headRevision : 'sha-fence-retry',
                tenantContext: {tenantId: 'fence-tenant', repoSlug}
            },
            firstAttempt = {attemptId: '2'.repeat(32), ingestContractVersion: 2};

        await Service.persistManifestSnapshot({
            ...envelope,
            materializationAttempt: firstAttempt,
            summary               : {ingested: 1, deleted: 0, errors: [], yielded: false}
        });

        await Service.persistManifestSnapshot({
            ...envelope,
            materializationAttempt: {attemptId: '3'.repeat(32), ingestContractVersion: 2},
            summary               : {
                ingested: 0,
                deleted : 0,
                errors  : [durableFence('proven-content-poison')],
                yielded : false
            }
        });

        const stored = await Service.getTenantManifest({tenantId: 'fence-tenant', repoSlug});

        expect(stored.materializationReceipt).toMatchObject(firstAttempt);
    });

    test('D7 preserves prior extraction authority while errored or yielded runs advance physical truth', async () => {
        const cases = [
            {
                label  : 'errored',
                summary: {
                    ingested: 0,
                    deleted : 0,
                    errors  : [{code: 'KB_SOURCE_PARSE_FAILED', message: 'coded parse failure'}],
                    yielded : false
                }
            },
            {
                label  : 'yielded',
                summary: {ingested: 1, deleted: 0, errors: [], yielded: true}
            }
        ];

        for (const {label, summary} of cases) {
            const
                repoSlug          = `d7-${label}`,
                priorIdentity     = '1'.repeat(64),
                attemptedIdentity = '2'.repeat(64);

            await Service.persistManifestSnapshot({
                manifestSnapshot: {
                    repoSlug,
                    pathsAfterPush    : ['src/prior.mjs'],
                    yieldedSourcePaths: ['src/prior.mjs'],
                    extractionIdentity: priorIdentity
                },
                files                 : [{sourcePath: 'src/prior.mjs', repoSlug, content: 'prior'}],
                headRevision          : `head-${label}-prior`,
                materializationAttempt: {attemptId: '4'.repeat(32), ingestContractVersion: 2},
                tenantContext         : {tenantId: 'd7-tenant', repoSlug},
                summary               : {ingested: 1, deleted: 0, errors: [], yielded: false}
            });

            const before = await Service.getTenantManifest({tenantId: 'd7-tenant', repoSlug});

            expect(before.extractionSnapshot).toMatchObject({
                yieldedSourcePaths: ['src/prior.mjs'],
                extractionIdentity: priorIdentity,
                proof             : before.materializationReceipt
            });

            await Service.persistManifestSnapshot({
                manifestSnapshot: {
                    repoSlug,
                    pathsAfterPush    : ['src/current.mjs'],
                    yieldedSourcePaths: ['src/current.mjs'],
                    extractionIdentity: attemptedIdentity
                },
                files: label === 'yielded'
                    ? [{sourcePath: 'src/current.mjs', repoSlug, content: 'current'}]
                    : [],
                headRevision          : `head-${label}-current`,
                materializationAttempt: {attemptId: '5'.repeat(32), ingestContractVersion: 2},
                tenantContext         : {tenantId: 'd7-tenant', repoSlug},
                summary
            });

            const after = await Service.getTenantManifest({tenantId: 'd7-tenant', repoSlug});

            expect(after.pathsAfterPush, label).toEqual(['src/current.mjs']);
            expect(after.extractionSnapshot, label).toEqual(before.extractionSnapshot);
            expect(after.materializationReceipt, label).toEqual(before.materializationReceipt);
            expect(summary.materializationReceipt, label).toBeUndefined();
        }
    });

    test('D7 complete zero-yield profile replaces proof-bound authority for a still-tracked path', async () => {
        const
            repoSlug      = 'd7-completed-exclusion',
            priorIdentity = '6'.repeat(64),
            nextIdentity  = '7'.repeat(64);

        await Service.persistManifestSnapshot({
            manifestSnapshot: {
                repoSlug,
                pathsAfterPush    : ['src/still-tracked.mjs'],
                yieldedSourcePaths: ['src/still-tracked.mjs'],
                extractionIdentity: priorIdentity
            },
            files                 : [{sourcePath: 'src/still-tracked.mjs', repoSlug, content: 'prior'}],
            headRevision          : 'same-head',
            materializationAttempt: {attemptId: '6'.repeat(32), ingestContractVersion: 2},
            tenantContext         : {tenantId: 'd7-tenant', repoSlug},
            summary               : {ingested: 1, deleted: 0, errors: [], yielded: false}
        });

        const summary = {ingested: 0, deleted: 0, errors: [], yielded: false};

        await Service.persistManifestSnapshot({
            manifestSnapshot: {
                repoSlug,
                pathsAfterPush    : ['src/still-tracked.mjs'],
                yieldedSourcePaths: [],
                extractionIdentity: nextIdentity
            },
            files                 : [],
            headRevision          : 'same-head',
            materializationAttempt: {attemptId: '7'.repeat(32), ingestContractVersion: 2},
            tenantContext         : {tenantId: 'd7-tenant', repoSlug},
            summary
        });

        const stored = await Service.getTenantManifest({tenantId: 'd7-tenant', repoSlug});

        expect(summary.materializationReceipt).toBeTruthy();
        expect(stored.pathsAfterPush).toEqual(['src/still-tracked.mjs']);
        expect(stored.extractionSnapshot).toMatchObject({
            yieldedSourcePaths: [],
            extractionIdentity: nextIdentity,
            proof             : summary.materializationReceipt,
            updatedAt         : expect.any(Number)
        });
        expect(stored.materializationReceipt).toEqual(summary.materializationReceipt);
    });
});

test.describe('IngestionService.classifyIngestionFailureCode (#16566)', () => {
    let Service;

    test.beforeAll(async () => {
        Service = (await import('../../../../../../ai/services/knowledge-base/IngestionService.mjs')).default;
    });

    test('preserves a bounded code the error already carries', () => {
        const error = new Error('anything at all');
        error.code = 'KB_FILE_PARSE_FAILED';

        expect(Service.classifyIngestionFailureCode(error)).toBe('KB_FILE_PARSE_FAILED')
    });

    test('names the store-unreachable case instead of flattening it', () => {
        // The live shape: the tenant lane reported KB_INGEST_FAILED while the vector
        // store was restarting underneath it. The cause was only ever in the message, which
        // downstream deliberately refuses to copy — so the failure was unnameable.
        const error = new Error('Failed to connect to chromadb');
        error.name = 'ChromaConnectionError';

        expect(Service.classifyIngestionFailureCode(error)).toBe('KB_INGEST_STORE_UNREACHABLE')
    });

    test('falls back unchanged for an unclassified error', () => {
        // The fallback is deliberately preserved. Guessing a cause here would trade one
        // unnameable code for a confidently wrong one.
        expect(Service.classifyIngestionFailureCode(new Error('something else entirely')))
            .toBe('KB_INGEST_FAILED')
    });

    test('a non-KB code is not mistaken for a bounded one', () => {
        // ENOENT and friends must not leak through as if they were KB_* codes — the prefix test
        // is what keeps the bounded vocabulary bounded.
        const error = new Error('no such file');
        error.code = 'ENOENT';

        expect(Service.classifyIngestionFailureCode(error)).toBe('KB_INGEST_FAILED')
    });

    test('classification never projects the message', () => {
        // The whole reason classification happens inside the service: the message may carry a
        // clone URL with a credential. Only the bounded code leaves.
        const error = new Error('https://user:TOKEN-must-not-project@host/x.git refused');
        error.name = 'ChromaConnectionError';

        const code = Service.classifyIngestionFailureCode(error);

        expect(code).toBe('KB_INGEST_STORE_UNREACHABLE');
        expect(code).not.toContain('TOKEN-must-not-project');
        expect(code).toMatch(/^KB_[A-Z0-9_]{1,120}$/)
    });
});

test.describe('IngestionService.readKbConfigBootstrapResult (#15749)', () => {
    let Service;

    test.beforeAll(async () => {
        Service = (await import('../../../../../../ai/services/knowledge-base/IngestionService.mjs')).default;
    });

    test('distinguishes a missing optional bootstrap without degrading it', () => {
        const error = new Error('/srv/private/kb-config.yaml was not found');
        error.code = 'ENOENT';

        const result = Service.readKbConfigBootstrapResult({
            fileSystem: {
                readFileSync() {
                    throw error;
                }
            }
        });

        expect(result).toEqual({
            status      : 'missing',
            document    : null,
            tenantCount : 0,
            errorCode   : null,
            messageClass: null
        });
        expect(JSON.stringify(result)).not.toContain('/srv/private');
    });

    test('returns a bounded read-failed diagnostic without the raw filesystem error', () => {
        const error = new Error('EACCES: token-secret at /srv/private/kb-config.yaml');
        error.code = 'EACCES';

        const result = Service.readKbConfigBootstrapResult({
            fileSystem: {
                readFileSync() {
                    throw error;
                }
            }
        });

        expect(result).toEqual({
            status      : 'read-failed',
            document    : null,
            tenantCount : null,
            errorCode   : 'KB_CONFIG_BOOTSTRAP_READ_FAILED',
            messageClass: 'filesystem-read'
        });

        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain('token-secret');
        expect(serialized).not.toContain('/srv/private');
        expect(serialized).not.toContain('EACCES');
    });

    test('distinguishes malformed YAML without retaining source content or parser messages', () => {
        const result = Service.readKbConfigBootstrapResult({
            fileSystem: {
                readFileSync() {
                    return 'tenants:\n  tenant-a: [token-secret';
                }
            }
        });

        expect(result).toEqual({
            status      : 'parse-failed',
            document    : null,
            tenantCount : null,
            errorCode   : 'KB_CONFIG_BOOTSTRAP_PARSE_FAILED',
            messageClass: 'yaml-parse'
        });
        expect(JSON.stringify(result)).not.toContain('token-secret');
        expect(JSON.stringify(result)).not.toContain('tenant-a');
    });

    test('distinguishes an empty YAML document as a non-error state', () => {
        const result = Service.readKbConfigBootstrapResult({
            fileSystem: {
                readFileSync() {
                    return '# intentionally empty\n';
                }
            }
        });

        expect(result).toEqual({
            status      : 'empty',
            document    : null,
            tenantCount : 0,
            errorCode   : null,
            messageClass: null
        });
    });

    test('rejects invalid top-level and tenants shapes without projecting parsed content', () => {
        for (const source of [
            '- tenant-a',
            '{}',
            'tenants:\n  - tenant-a'
        ]) {
            const result = Service.readKbConfigBootstrapResult({
                fileSystem: {
                    readFileSync() {
                        return source;
                    }
                }
            });

            expect(result).toEqual({
                status      : 'invalid-shape',
                document    : null,
                tenantCount : null,
                errorCode   : 'KB_CONFIG_BOOTSTRAP_INVALID_SHAPE',
                messageClass: 'document-shape'
            });
            expect(JSON.stringify(result)).not.toContain('tenant-a');
        }
    });

    test('loads a valid empty tenants map with an explicit zero count', () => {
        const result = Service.readKbConfigBootstrapResult({
            fileSystem: {
                readFileSync() {
                    return 'tenants: {}';
                }
            }
        });

        expect(result).toEqual({
            status      : 'loaded',
            document    : {tenants: {}},
            tenantCount : 0,
            errorCode   : null,
            messageClass: null
        });
    });

    test('loads valid configured tenants and reports only their count beside the document', () => {
        const result = Service.readKbConfigBootstrapResult({
            fileSystem: {
                readFileSync() {
                    return [
                        'tenants:',
                        '  tenant-a:',
                        '    tenantRepos: []',
                        '  tenant-b:',
                        '    useDefaultSources: false'
                    ].join('\n');
                }
            }
        });

        expect(result.status).toBe('loaded');
        expect(result.tenantCount).toBe(2);
        expect(Object.keys(result.document.tenants)).toEqual(['tenant-a', 'tenant-b']);
        expect(result.errorCode).toBeNull();
        expect(result.messageClass).toBeNull();
    });

    test('keeps readKbConfigBootstrap as the document-only compatibility path', () => {
        const original = Service.readKbConfigBootstrapResult;

        try {
            Service.readKbConfigBootstrapResult = () => ({
                status      : 'loaded',
                document    : {tenants: {}},
                tenantCount : 0,
                errorCode   : null,
                messageClass: null
            });
            expect(Service.readKbConfigBootstrap()).toEqual({tenants: {}});

            Service.readKbConfigBootstrapResult = () => ({
                status      : 'parse-failed',
                document    : null,
                tenantCount : null,
                errorCode   : 'KB_CONFIG_BOOTSTRAP_PARSE_FAILED',
                messageClass: 'yaml-parse'
            });
            expect(Service.readKbConfigBootstrap()).toBeNull();
        } finally {
            Service.readKbConfigBootstrapResult = original;
        }
    });
});

test.describe('IngestionService.tenantConfig (#11637)', () => {
    let Service;
    let originals;
    let graphStub;

    test.beforeAll(async () => {
        Service = (await import('../../../../../../ai/services/knowledge-base/IngestionService.mjs')).default;
    });

    test.beforeEach(() => {
        graphStub = createGraphStub();
        originals = {
            graphService         : Service.graphService,
            readKbConfigBootstrap: Service.readKbConfigBootstrap,
            requestContextService: Service.requestContextService
        };

        Service.graphService          = graphStub;
        Service.readKbConfigBootstrap = () => null;
        Service.requestContextService = {
            getAgentIdentityNodeId: () => '@tenant-a',
            getUserId             : () => 'tenant-a'
        };
    });

    test.afterEach(() => {
        Object.assign(Service, originals);
    });

    test('setTenantConfig persists a versioned KnowledgeBaseTenantConfig node that getTenantConfig reads back', async () => {
        const written = await Service.setTenantConfig({
            tenantId: 'tenant-a',
            config  : {useDefaultSources: false, rawRepoSource: true, customParsers: [{parserId: 'es5'}]}
        });
        expect(written).toEqual({tenantId: 'tenant-a', version: 1});

        const node = graphStub.store.get('kb-config:tenant-a');
        expect(node.type).toBe('KnowledgeBaseTenantConfig');

        const resolved = await Service.getTenantConfig({tenantId: 'tenant-a'});
        expect(resolved).toMatchObject({
            tenantId         : 'tenant-a',
            source           : 'graph',
            version          : 1,
            useDefaultSources: false,
            rawRepoSource    : true,
            customParsers    : [{parserId: 'es5'}]
        });
    });

    test('setTenantConfig increments the config version on each mutation', async () => {
        const first  = await Service.setTenantConfig({tenantId: 'tenant-a', config: {}});
        const second = await Service.setTenantConfig({tenantId: 'tenant-a', config: {useDefaultParsers: false}});

        expect(first.version).toBe(1);
        expect(second.version).toBe(2);
        expect((await Service.getTenantConfig({tenantId: 'tenant-a'})).version).toBe(2);
    });

    test('setTenantConfig rejects a cross-tenant write via the resolveTenantContext RLS gate', async () => {
        // The authenticated context is tenant-a (beforeEach); a write targeting tenant-b must be refused.
        const result = await Service.setTenantConfig({tenantId: 'tenant-b', config: {}});

        expect(result.code).toBe('KB_INGEST_TENANT_MISMATCH');
        expect(result.error).toBe('Tenant config write failed');
        expect(graphStub.store.has('kb-config:tenant-b')).toBe(false);
    });

    test('setTenantConfig stamps visibility:team on the kb-config node for offline daemon reads (#11716)', async () => {
        await Service.setTenantConfig({tenantId: 'tenant-a', config: {}});

        // `GraphService.upsertNode` stamps the request identity onto `properties.userId`; without an
        // explicit `visibility:'team'` marker the node is invisible to the offline reconciliation
        // daemon (which reads `getTenantConfig` with no request context). The marker is the offline-read
        // authorization, parallel to the `kb-manifest` sibling node.
        const node = graphStub.store.get('kb-config:tenant-a');
        expect(node.type).toBe('KnowledgeBaseTenantConfig');
        expect(node.properties.visibility).toBe('team');

        // The marker survives a version-bumping re-write.
        await Service.setTenantConfig({tenantId: 'tenant-a', config: {useDefaultParsers: false}});
        const bumped = graphStub.store.get('kb-config:tenant-a');
        expect(bumped.properties.version).toBe(2);
        expect(bumped.properties.visibility).toBe('team');
    });

    test('setTenantConfig normalizes tenant repo-access entries without persisting credentials (#11787)', async () => {
        const written = await Service.setTenantConfig({
            tenantId: 'tenant-a',
            config  : {
                tenantRepos: [{
                    cloneUrl     : 'https://github.com/neomjs/neo.git',
                    credentialRef: 'env:GITHUB_TOKEN'
                }]
            }
        });

        expect(written).toEqual({tenantId: 'tenant-a', version: 1});

        const node = graphStub.store.get('kb-config:tenant-a');

        expect(node.properties.tenantRepos).toEqual([{
            cloneUrl         : 'https://github.com/neomjs/neo.git',
            credentialRef    : 'env:GITHUB_TOKEN',
            repoSlug         : 'github.com/neomjs/neo',
            extractionProfile: {
                profileSchemaVersion: 1,
                routes              : [{
                    territory: {
                        roots  : [{path: '.', optional: false}],
                        include: ['**/*'],
                        exclude: []
                    },
                    extractorId: 'RawRepoSource',
                    options    : {}
                }],
                fallback: {action: 'exclude'}
            }
        }]);

        const [resolvedRepo] = (await Service.getTenantConfig({tenantId: 'tenant-a'})).tenantRepos;

        expect(resolvedRepo).toMatchObject(node.properties.tenantRepos[0]);
        expect(resolvedRepo.extractionIdentity).toMatch(/^[a-f0-9]{64}$/u);
        expect(node.properties.tenantRepos[0]).not.toHaveProperty('extractionIdentity');
    });

    test('setTenantConfig rejects credential-bearing tenant repo clone URLs (#11787)', async () => {
        const result = await Service.setTenantConfig({
            tenantId: 'tenant-a',
            config  : {
                tenantRepos: [{
                    cloneUrl     : 'https://token:secret@github.com/neomjs/neo.git',
                    credentialRef: 'env:GITHUB_TOKEN'
                }]
            }
        });

        expect(result.code).toBe('KB_TENANT_REPO_CLONE_URL_CREDENTIALS');
        expect(result.error).toBe('Tenant config write failed');
        expect(graphStub.store.has('kb-config:tenant-a')).toBe(false);
    });

    test('setTenantManifest persists repo manifests without bumping KnowledgeBaseTenantConfig.version (#11711)', async () => {
        await Service.setTenantConfig({tenantId: 'tenant-a', config: {customParsers: [{parserId: 'alpha'}]}});

        const written = await Service.setTenantManifest({
            tenantId      : 'tenant-a',
            repoSlug      : 'repo-a',
            pathsAfterPush: ['src/z.js', 'src/a.js', 'src/a.js']
        });

        expect(written).toMatchObject({
            tenantId      : 'tenant-a',
            repoSlug      : 'repo-a',
            pathsAfterPush: ['src/a.js', 'src/z.js']
        });

        const node = graphStub.store.get('kb-manifest:tenant-a');
        expect(node.type).toBe('KnowledgeBaseTenantManifest');
        expect(node.properties.visibility).toBe('team');
        expect(node.properties.manifests['repo-a'].pathsAfterPush).toEqual(['src/a.js', 'src/z.js']);

        const manifest = await Service.getTenantManifest({tenantId: 'tenant-a', repoSlug: 'repo-a'});
        expect(manifest).toMatchObject({
            tenantId      : 'tenant-a',
            repoSlug      : 'repo-a',
            source        : 'graph',
            pathsAfterPush: ['src/a.js', 'src/z.js']
        });

        expect((await Service.getTenantConfig({tenantId: 'tenant-a'})).version).toBe(1);
    });

    test('setTenantManifest rejects malformed path manifests without writing a graph node (#11711)', async () => {
        const result = await Service.setTenantManifest({
            tenantId      : 'tenant-a',
            repoSlug      : 'repo-a',
            pathsAfterPush: 'src/a.js'
        });

        expect(result).toMatchObject({
            error: 'Tenant manifest write failed',
            code : 'KB_TENANT_MANIFEST_INVALID'
        });
        expect(graphStub.store.has('kb-manifest:tenant-a')).toBe(false);
    });

    test('getTenantConfig falls back to the default registry when no graph node exists', async () => {
        const resolved = await Service.getTenantConfig({tenantId: 'tenant-without-config'});

        expect(resolved.source).toBe('default');
        expect(resolved.version).toBe(0);
        expect(typeof resolved.useDefaultSources).toBe('boolean');
    });

    test('getTenantConfig resolves the kb-config.yaml bootstrap tier when no graph node exists', async () => {
        Service.readKbConfigBootstrap = () => ({
            tenants: {
                'tenant-a': {useDefaultSources: false, rawRepoSource: true, customSources: [{sourceName: 'BootstrapSource'}]}
            }
        });

        const resolved = await Service.getTenantConfig({tenantId: 'tenant-a'});
        expect(resolved).toMatchObject({
            tenantId         : 'tenant-a',
            source           : 'yaml',
            version          : 0,
            useDefaultSources: false,
            rawRepoSource    : true,
            customSources    : [{sourceName: 'BootstrapSource'}]
        });

        // A tenant absent from the bootstrap still falls through to the default tier.
        expect((await Service.getTenantConfig({tenantId: 'tenant-z'})).source).toBe('default');
    });
});

test.describe('IngestionService.listConfiguredTenantRepos (#12145)', () => {
    let Service;
    let originals;
    let graphStub;
    let originalAiConfigRepos;

    test.beforeAll(async () => {
        Service = (await import('../../../../../../ai/services/knowledge-base/IngestionService.mjs')).default;
    });

    test.beforeEach(() => {
        graphStub = createGraphStub();
        originals = {
            graphService               : Service.graphService,
            readKbConfigBootstrapResult: Service.readKbConfigBootstrapResult
        };
        originalAiConfigRepos = aiConfig.tenantRepos;

        Service.graphService = graphStub;
        setBootstrapDiagnostic({
            status      : 'missing',
            document    : null,
            tenantCount : 0,
            errorCode   : null,
            messageClass: null
        });
    });

    test.afterEach(() => {
        Object.assign(Service, originals);
        aiConfig.tenantRepos = originalAiConfigRepos;
    });

    function setBootstrapDiagnostic(diagnostic) {
        Service.readKbConfigBootstrapResult = () => diagnostic;
    }

    function setBootstrapDocument(document) {
        setBootstrapDiagnostic({
            status      : 'loaded',
            document,
            tenantCount : Object.keys(document.tenants).length,
            errorCode   : null,
            messageClass: null
        });
    }

    function seedGraphConfig(tenantId, tenantRepos, version = 0) {
        graphStub.store.set(`kb-config:${tenantId}`, {
            id        : `kb-config:${tenantId}`,
            type      : 'KnowledgeBaseTenantConfig',
            properties: {tenantId, tenantRepos, version, visibility: 'team'}
        });
    }

    test('flattens per-tenant yaml-tier tenantRepos across tenants and stamps tenantId', async () => {
        setBootstrapDocument({
            tenants: {
                'tenant-a': {tenantRepos: [{cloneUrl: 'https://github.com/neomjs/a.git', credentialRef: 'env:A', tenantConfigVersion: 99}]},
                'tenant-b': {tenantRepos: [{cloneUrl: 'https://github.com/neomjs/b.git', credentialRef: 'env:B'}]}
            }
        });

        const {tenantRepos, configDiagnostics} = await Service.listConfiguredTenantRepos();

        expect(tenantRepos).toHaveLength(2);
        expect(tenantRepos.find(repo => repo.tenantId === 'tenant-a')).not.toHaveProperty('tenantConfigVersion');
        expect(tenantRepos.find(r => r.tenantId === 'tenant-a')).toMatchObject({
            cloneUrl: 'https://github.com/neomjs/a.git', credentialRef: 'env:A', repoSlug: 'github.com/neomjs/a', configTier: 'yaml'
        });
        expect(tenantRepos.find(r => r.tenantId === 'tenant-b')).toMatchObject({
            cloneUrl: 'https://github.com/neomjs/b.git', credentialRef: 'env:B', configTier: 'yaml'
        });
        expect(configDiagnostics).toEqual({
            bootstrap: {
                status      : 'loaded',
                tenantCount : 2,
                errorCode   : null,
                messageClass: null
            }
        });
        expect(configDiagnostics.bootstrap).not.toHaveProperty('document');
    });

    test('graph-node tier wins WHOLESALE over yaml for the same tenant (no within-tenant merge)', async () => {
        seedGraphConfig('tenant-a', [{cloneUrl: 'https://github.com/neomjs/graph.git', credentialRef: 'env:G', tenantConfigVersion: 99}], 7);
        setBootstrapDocument({
            tenants: {'tenant-a': {tenantRepos: [{cloneUrl: 'https://github.com/neomjs/yaml.git', credentialRef: 'env:Y'}]}}
        });

        const {tenantRepos} = await Service.listConfiguredTenantRepos();

        expect(tenantRepos).toHaveLength(1);
        expect(tenantRepos[0]).toMatchObject({
            tenantId: 'tenant-a', cloneUrl: 'https://github.com/neomjs/graph.git', credentialRef: 'env:G', configTier: 'graph', tenantConfigVersion: 7
        });
    });

    test('includes graph-only tenantRepos discovered through the graph service enumeration surface', async () => {
        seedGraphConfig('graph-only-tenant', [{cloneUrl: 'https://github.com/neomjs/x.git', credentialRef: 'env:X'}]);
        setBootstrapDocument({
            tenants: {'tenant-a': {tenantRepos: [{cloneUrl: 'https://github.com/neomjs/a.git', credentialRef: 'env:A'}]}}
        });

        const {tenantRepos} = await Service.listConfiguredTenantRepos();

        expect(tenantRepos).toHaveLength(2);
        expect(tenantRepos.find(r => r.tenantId === 'tenant-a')).toMatchObject({
            cloneUrl  : 'https://github.com/neomjs/a.git',
            configTier: 'yaml'
        });
        expect(tenantRepos.find(r => r.tenantId === 'graph-only-tenant')).toMatchObject({
            cloneUrl     : 'https://github.com/neomjs/x.git',
            credentialRef: 'env:X',
            repoSlug     : 'github.com/neomjs/x',
            configTier   : 'graph'
        });
    });

    test('propagates the access-contract rejection for a yaml entry missing credentialRef', async () => {
        setBootstrapDocument({
            tenants: {'tenant-a': {tenantRepos: [{cloneUrl: 'https://github.com/neomjs/a.git'}]}}
        });

        await expect(Service.listConfiguredTenantRepos()).rejects.toThrow();
    });

    test('propagates graph-only tenantRepos normalization failures', async () => {
        seedGraphConfig('graph-only-tenant', [{cloneUrl: 'https://github.com/neomjs/x.git'}]);

        await expect(Service.listConfiguredTenantRepos()).rejects.toThrow();
    });

    test('fails loud when graph-tier tenant discovery is unavailable', async () => {
        delete graphStub.listNodeRecordsByType;
        setBootstrapDocument({tenants: {'tenant-a': {tenantRepos: []}}});

        await expect(Service.listConfiguredTenantRepos()).rejects.toThrow('GraphService.listNodeRecordsByType');
    });

    test('returns an empty array when no tenant declares tenantRepos', async () => {
        setBootstrapDocument({tenants: {'tenant-a': {useDefaultSources: false}}});

        const {tenantRepos} = await Service.listConfiguredTenantRepos();
        expect(tenantRepos).toEqual([]);
    });

    test('graph-node tier with empty tenantRepos suppresses yaml + default for that tenant (presence-based winner)', async () => {
        // An existing graph record declaring `tenantRepos: []` intentionally disables pull-mode for
        // the tenant; it must win wholesale even though the array is empty — selecting on length > 0
        // would leak the yaml/default repos back in (the cycle-1 fallback bug).
        seedGraphConfig('tenant-a', []);
        setBootstrapDocument({
            tenants: {'tenant-a': {tenantRepos: [{cloneUrl: 'https://github.com/neomjs/yaml.git', credentialRef: 'env:Y'}]}}
        });

        const {tenantRepos} = await Service.listConfiguredTenantRepos();
        expect(tenantRepos).toEqual([]);
    });

    test('yaml tier with empty tenantRepos suppresses the aiConfig default tier for that tenant (presence-based winner)', async () => {
        aiConfig.tenantRepos = [{tenantId: 'tenant-a', cloneUrl: 'https://github.com/neomjs/default.git', credentialRef: 'env:D'}];
        setBootstrapDocument({
            tenants: {'tenant-a': {tenantRepos: []}}
        });

        const {tenantRepos} = await Service.listConfiguredTenantRepos();
        expect(tenantRepos).toEqual([]);
    });

    test('preserves fallback repos while reporting a bounded bootstrap read failure', async () => {
        aiConfig.tenantRepos = [{
            tenantId     : 'tenant-a',
            cloneUrl     : 'https://github.com/neomjs/default.git',
            credentialRef: 'env:D'
        }];
        setBootstrapDiagnostic({
            status      : 'read-failed',
            document    : null,
            tenantCount : null,
            errorCode   : 'KB_CONFIG_BOOTSTRAP_READ_FAILED',
            messageClass: 'filesystem-read',
            rawMessage  : 'token-secret at /srv/private/kb-config.yaml'
        });

        const {tenantRepos, configDiagnostics} = await Service.listConfiguredTenantRepos();

        expect(tenantRepos).toHaveLength(1);
        expect(tenantRepos[0]).toMatchObject({
            tenantId  : 'tenant-a',
            configTier: 'aiConfig',
            repoSlug  : 'github.com/neomjs/default'
        });
        expect(configDiagnostics).toEqual({
            bootstrap: {
                status      : 'read-failed',
                tenantCount : null,
                errorCode   : 'KB_CONFIG_BOOTSTRAP_READ_FAILED',
                messageClass: 'filesystem-read'
            }
        });
        expect(JSON.stringify(configDiagnostics)).not.toContain('token-secret');
        expect(JSON.stringify(configDiagnostics)).not.toContain('/srv/private');
    });

    test('preserves exact graph -> yaml -> aiConfig tenant enumeration order (#2668)', async () => {
        seedGraphConfig('tenant-z-graph', [{cloneUrl: 'https://github.com/neomjs/g1.git', credentialRef: 'env:G1'}], 2);
        seedGraphConfig('tenant-m-both',  [{cloneUrl: 'https://github.com/neomjs/g2.git', credentialRef: 'env:G2'}], 3);
        setBootstrapDocument({
            tenants: {
                'tenant-a-yaml': {tenantRepos: [{cloneUrl: 'https://github.com/neomjs/y1.git', credentialRef: 'env:Y1'}]},
                'tenant-m-both': {tenantRepos: [{cloneUrl: 'https://github.com/neomjs/y2.git', credentialRef: 'env:Y2'}]},
                'tenant-b-yaml': {tenantRepos: [{cloneUrl: 'https://github.com/neomjs/y3.git', credentialRef: 'env:Y3'}]}
            }
        });

        const restoreAiConfig = snapshotAiConfig(aiConfig, {
            tenantRepos: [
                {tenantId: 'tenant-a-yaml',    cloneUrl: 'https://github.com/neomjs/d0.git', credentialRef: 'env:D0'},
                {tenantId: 'tenant-0-default', cloneUrl: 'https://github.com/neomjs/d1.git', credentialRef: 'env:D1'},
                {tenantId: 'tenant-c-default', cloneUrl: 'https://github.com/neomjs/d2.git', credentialRef: 'env:D2'}
            ]
        });

        try {
            const {tenantRepos} = await Service.listConfiguredTenantRepos();

            expect(tenantRepos.map(({tenantId, configTier, repoSlug}) => ({tenantId, configTier, repoSlug}))).toEqual([
                {tenantId: 'tenant-z-graph',   configTier: 'graph',    repoSlug: 'github.com/neomjs/g1'},
                {tenantId: 'tenant-m-both',    configTier: 'graph',    repoSlug: 'github.com/neomjs/g2'},
                {tenantId: 'tenant-a-yaml',    configTier: 'yaml',     repoSlug: 'github.com/neomjs/y1'},
                {tenantId: 'tenant-b-yaml',    configTier: 'yaml',     repoSlug: 'github.com/neomjs/y3'},
                {tenantId: 'tenant-0-default', configTier: 'aiConfig', repoSlug: 'github.com/neomjs/d1'},
                {tenantId: 'tenant-c-default', configTier: 'aiConfig', repoSlug: 'github.com/neomjs/d2'}
            ]);
        } finally {
            restoreAiConfig();
        }
    });
});

test.describe('IngestionService.writeTempJsonl', () => {
    const tempDir = path.join(os.tmpdir(), 'neo-kb-ingestion');

    let Service;

    /** @summary Names this process's ingestion temp files: `writeTempJsonl` stamps its pid into each name. */
    const ownTempFiles = () => fs.pathExistsSync(tempDir)
        ? fs.readdirSync(tempDir).filter(name => name.startsWith(`ingest-${process.pid}-`))
        : [];

    test.beforeAll(async () => {
        Service = (await import('../../../../../../ai/services/knowledge-base/IngestionService.mjs')).default;
    });

    test('puts each record on disk before it serializes the next', async () => {
        // A batch is one repository's whole accepted population, so it must never exist as one
        // string. Records larger than the stream's buffer make every write wait for its drain: the
        // size on disk while a record is serialized is exactly the bytes of the records before it.
        const
            before = new Set(ownTempFiles()),
            plain  = [
                'a'.repeat(1 << 20),
                `line separator ${'b'.repeat(1 << 20)}`,
                `paragraph separator ${'c'.repeat(1 << 20)}`
            ].map((content, index) => ({id: `chunk-${index}`, content})),
            lines   = plain.map(record => JSON.stringify(record)),
            onDisk  = [],
            records = plain.map(record => ({
                toJSON() {
                    const [name] = ownTempFiles().filter(candidate => !before.has(candidate));

                    onDisk.push(name ? fs.statSync(path.join(tempDir, name)).size : 0);

                    return record
                }
            }));

        const file = await Service.writeTempJsonl(records);

        try {
            expect(onDisk).toEqual([
                0,
                Buffer.byteLength(lines[0]),
                Buffer.byteLength(lines[0]) + 1 + Buffer.byteLength(lines[1])
            ]);
            expect(await fs.readFile(file, 'utf8')).toBe(lines.join('\n'));

            const
                reader = openBundlePayload(file),
                read   = [];

            try {
                for await (const line of reader) {
                    read.push(JSON.parse(line))
                }
            } finally {
                closeBundlePayload(reader)
            }

            expect(read).toEqual(plain)
        } finally {
            await fs.remove(file)
        }
    });

    test('a record that cannot be serialized rejects and leaves no temp file', async () => {
        const before = new Set(ownTempFiles());

        await expect(Service.writeTempJsonl([{content: 'a'}, {content: 1n}])).rejects.toThrow(TypeError);

        expect(ownTempFiles().filter(name => !before.has(name))).toEqual([])
    });
});
