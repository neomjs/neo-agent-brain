import {setup} from '../../../../setup.mjs';

const appName = 'KBTenantStampingTest';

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
import {EMBEDDING_INPUT_FORMAT_ID, EMBEDDING_INPUT_FORMAT_METADATA_KEY}
                       from '../../../../../../ai/services/knowledge-base/helpers/embeddingInputFormat.mjs';
import fs                          from 'fs';
import path                        from 'path';
import os                          from 'os';
import {fileURLToPath}             from 'url';
import {findSharedConfigMutations} from '../../../../../../ai/scripts/lint/check-aiconfig-test-mutation.mjs';
import {snapshotAiConfig}          from '../memory-core/util.mjs';

const __filename = fileURLToPath(import.meta.url);

// Real, run-owned Chroma for metadata and ownership filters. The provider is a deterministic stub.
test.describe.configure({mode: 'serial'});

const chunk = {hash: 'raw-hash', type: 'guide', name: 'Guide', className: '', description: 'fixture', content: 'body'};

function writeFixtureJsonl(filePath, chunks) {
    fs.writeFileSync(filePath, chunks.map(chunk => JSON.stringify(chunk)).join('\n'), 'utf8');
}

test.describe('VectorService.embed — tenant stamping (#11631)', () => {
    let SDK, KB_VectorService, KB_DatabaseService, KB_ChromaManager, KB_Config, Logger;
    let resolveTenantIsolationConfig;
    let TextEmbeddingService;
    let originalGetCollection;
    let originalEmbedTexts;
    let originalWarn;
    let kbSnapshot;
    let tmpDir, fixturePath;
    let warnCalls;
    let embeddingCalls, client, store, calls, spy;

    async function getOnlyRow() {
        const {ids, metadatas} = await store.get({include: ['metadatas']});

        expect(ids).toHaveLength(1);
        return {id: ids[0], metadata: metadatas[0]};
    }

    test.beforeAll(async () => {
        const {ChromaClient} = await import('chromadb');
        expect(process.env.NEO_CHROMA_PORT_TEST).toBeTruthy();
        client = new ChromaClient({host: '127.0.0.1', port: Number(process.env.NEO_CHROMA_PORT_TEST), ssl: false});
        SDK                  = await import('../../../../../../ai/services.mjs');
        KB_ChromaManager     = SDK.KB_ChromaManager;
        KB_Config            = SDK.KB_Config;
        TextEmbeddingService = SDK.Memory_TextEmbeddingService;

        const VectorServiceModule   = await import('../../../../../../ai/services/knowledge-base/VectorService.mjs');
        const DatabaseServiceModule = await import('../../../../../../ai/services/knowledge-base/DatabaseService.mjs');
        const LoggerModule          = await import('../../../../../../ai/mcp/server/knowledge-base/logger.mjs');

        KB_VectorService             = VectorServiceModule.default;
        resolveTenantIsolationConfig = VectorServiceModule.resolveTenantIsolationConfig;
        KB_DatabaseService           = DatabaseServiceModule.default;
        Logger                       = LoggerModule.default;

        originalGetCollection = KB_ChromaManager.getKnowledgeBaseCollection.bind(KB_ChromaManager);
        originalEmbedTexts    = TextEmbeddingService.embedTexts.bind(TextEmbeddingService);
        originalWarn          = Logger.warn.bind(Logger);

        TextEmbeddingService.embedTexts = async (...args) => {
            embeddingCalls.push(args);
            return args[0].map(() => new Array(384).fill(0));
        };

        tmpDir      = path.resolve(os.tmpdir(), `kb-tenant-stamping-test-${process.pid}-${Date.now()}`);
        fs.mkdirSync(tmpDir, {recursive: true});
        fixturePath = path.join(tmpDir, 'fixture.jsonl');
    });

    test.afterAll(async () => {
        KB_ChromaManager.getKnowledgeBaseCollection = originalGetCollection;
        TextEmbeddingService.embedTexts             = originalEmbedTexts;
        Logger.warn                                 = originalWarn;
        kbSnapshot?.();

        if (tmpDir && fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, {recursive: true, force: true});
        }
    });

    test.beforeEach(async () => {
        store = await client.createCollection({name: 'stamp-' + process.pid + '-' + Date.now(), embeddingFunction: null});
        calls = {get: 0, upsert: 0, update: 0};
        spy   = {name: store.name, count: () => store.count(), delete: opts => store.delete(opts)};
        for (const op of Object.keys(calls)) {
            spy[op] = opts => {
                calls[op]++;
                return store[op](opts);
            };
        }
        KB_ChromaManager.getKnowledgeBaseCollection = async () => spy;
        writeFixtureJsonl(fixturePath, [chunk]);

        kbSnapshot?.();
        kbSnapshot = snapshotAiConfig(KB_Config, {
            batchSize         : 50,
            batchDelay        : 0,
            maxRetries        : 1,
            defaultTenantId   : 'neo-shared',
            defaultRepoSlug   : 'neo',
            defaultVisibility : 'team',
            spoofRejectionMode: 'overwrite',
            mcpSyncMaxChunks  : 50
        });

        warnCalls      = [];
        embeddingCalls = [];
        Logger.warn    = (...args) => warnCalls.push(args);
    });

    test.afterEach(async () => {
        await client.deleteCollection({name: store.name});
        kbSnapshot?.();
        kbSnapshot = null;
    });

    test('stamps Neo default tenant metadata before upsert', async () => {
        const result = await KB_VectorService.embed(fixturePath);
        const row    = await getOnlyRow();

        expect(result.message).toContain('Embedding complete');
        expect(row.id).toHaveLength(64);
        expect(row.metadata.id).toBe(row.id);
        expect(row.metadata.hash).toBe(row.id);
        expect(row.metadata.tenantId).toBe('neo-shared');
        expect(row.metadata.repoSlug).toBe('neo');
        expect(row.metadata.visibility).toBe('team');
        expect('originAgentIdentity' in row.metadata).toBe(false);
        expect(row.metadata.tenantConfigVersion).toBe(0);
        expect(embeddingCalls[0][2]).toMatchObject({
            operationStage: 'kb-tenant-ingestion-embedding',
            service       : 'knowledge-base'
        });
        expect(warnCalls).toHaveLength(0);
    });

    test('stamps the active tenant-config version onto chunk metadata (#11637)', async () => {
        await KB_VectorService.embed(fixturePath, {
            tenantContext: {tenantId: 'tenant-a', repoSlug: 'repo-a', visibility: 'team', configVersion: 7}
        });

        expect((await getOnlyRow()).metadata.tenantConfigVersion).toBe(7);
    });

    test('overwrites conflicting client-supplied tenant metadata and logs diagnostics', async () => {
        writeFixtureJsonl(fixturePath, [{
            ...chunk,
            tenantId           : 'client-tenant',
            repoSlug           : 'client-repo',
            visibility         : 'public',
            originAgentIdentity: '@client-claim'
        }]);

        await KB_VectorService.embed(fixturePath, {
            tenantContext: {
                tenantId           : 'server-tenant',
                repoSlug           : 'server-repo',
                visibility         : 'private',
                originAgentIdentity: '@neo-gpt'
            }
        });

        const row          = await getOnlyRow();
        const warnedFields = warnCalls.map(([, details]) => details.field).sort();

        expect(row.metadata.tenantId).toBe('server-tenant');
        expect(row.metadata.repoSlug).toBe('server-repo');
        expect(row.metadata.visibility).toBe('private');
        expect(row.metadata.originAgentIdentity).toBe('@neo-gpt');
        expect(warnedFields).toEqual(['originAgentIdentity', 'repoSlug', 'tenantId', 'visibility']);
        expect(warnCalls[0][0]).toContain('Overwriting client-supplied tenant metadata field');
        expect(warnCalls[0][1].originAgentIdentity).toBe('@neo-gpt');
    });

    test('derives distinct Chroma IDs for identical chunks in different tenants', async () => {
        for (const tenantId of ['tenant-a', 'tenant-b']) {
            await KB_VectorService.embed(fixturePath, {tenantContext: {tenantId, repoSlug: 'repo-a'}});
        }
        const {ids: [idA, idB]} = await store.get({include: []});

        expect(idA).toHaveLength(64);
        expect(idB).toHaveLength(64);
        expect(idA).not.toBe(idB);
    });

    test('reject mode fails before Chroma writes when client metadata conflicts', async () => {
        snapshotAiConfig(KB_Config, {spoofRejectionMode: 'reject'});

        writeFixtureJsonl(fixturePath, [{
            ...chunk,
            tenantId   : 'client-tenant'
        }]);

        await expect(KB_VectorService.embed(fixturePath, {
            tenantContext: {tenantId: 'server-tenant', repoSlug: 'server-repo', visibility: 'team'}
        })).rejects.toMatchObject({
            code: 'KB_TENANT_SPOOF_REJECTED'
        });

        expect(calls.get).toBe(0);
        expect(calls.upsert).toBe(0);
        expect(warnCalls).toHaveLength(0);
    });

    test('honors nested knowledgeBase isolation config shape', () => {
        // Pass a plain config object directly to the pure `resolveTenantIsolationConfig(config)`
        // helper instead of adding non-existing nested keys onto the shared `KB_Config` Provider singleton.
        const nestedConfig = {
            defaultTenantId   : 'flat-tenant',
            defaultRepoSlug   : 'flat-repo',
            defaultVisibility : 'team',
            spoofRejectionMode: 'overwrite',
            knowledgeBase     : {
                defaultTenantId   : 'nested-tenant',
                defaultRepoSlug   : 'nested-repo',
                defaultVisibility : 'private',
                spoofRejectionMode: 'reject'
            }
        };

        expect(resolveTenantIsolationConfig(nestedConfig)).toEqual({
            defaultTenantId   : 'nested-tenant',
            defaultRepoSlug   : 'nested-repo',
            defaultVisibility : 'private',
            spoofRejectionMode: 'reject'
        });

        // Tier-1 OPS `knowledgeBase` shape (alerting / reconciliation / GC without tenant fields)
        // must fall back to the top-level flat config rather than shadowing it with undefineds.
        const opsNestedConfig = {
            defaultTenantId   : 'flat-tenant',
            defaultRepoSlug   : 'flat-repo',
            defaultVisibility : 'team',
            spoofRejectionMode: 'overwrite',
            knowledgeBase     : {
                reconciliationIntervalMs: 60_000
            }
        };

        expect(resolveTenantIsolationConfig(opsNestedConfig)).toBe(opsNestedConfig);
    });

    test('content hashes include tenant and repository identity', () => {
        const baseChunk = {
            type       : 'guide',
            name       : 'HashDoc',
            description: 'same',
            content    : 'same'
        };

        const tenantAHash = KB_DatabaseService.createContentHash({
            ...baseChunk,
            tenantId: 'tenant-a',
            repoSlug: 'repo'
        });
        const tenantBHash = KB_DatabaseService.createContentHash({
            ...baseChunk,
            tenantId: 'tenant-b',
            repoSlug: 'repo'
        });
        const defaultHash         = KB_DatabaseService.createContentHash(baseChunk);
        const explicitDefaultHash = KB_DatabaseService.createContentHash({
            ...baseChunk,
            tenantId: 'neo-shared',
            repoSlug: 'neo'
        });

        expect(tenantAHash).not.toBe(tenantBHash);
        expect(defaultHash).toBe(explicitDefaultHash);
    });

    test('stamps a server-derived ingestedAt timestamp onto chunk metadata (#11712)', async () => {
        const before = Date.now();
        await KB_VectorService.embed(fixturePath);
        const after = Date.now();

        const {ingestedAt} = (await getOnlyRow()).metadata;

        expect(typeof ingestedAt).toBe('number');
        expect(Number.isFinite(ingestedAt)).toBe(true);
        expect(ingestedAt).toBeGreaterThanOrEqual(before);
        expect(ingestedAt).toBeLessThanOrEqual(after);
        expect(warnCalls).toHaveLength(0);
    });

    test('stamps the provider-input format id onto chunk metadata through the real upsert path', async () => {
        // INTEGRATION arm, and the reason it lives here rather than beside the helper's unit arms:
        // those call the writer directly, so replacing every VectorService call site with a plain
        // field copy leaves them green. This asserts the marker on metadata the SERVICE actually
        // upserted, which is the only assertion that fails when the service stops calling the writer.
        await KB_VectorService.embed(fixturePath);

        const {metadata} = await getOnlyRow();

        expect(
            metadata[EMBEDDING_INPUT_FORMAT_METADATA_KEY],
            'the upserted row must carry the current provider-input format id; without this arm the ' +
            'service could stop stamping and only the helper-level arms would notice — and they cannot'
        ).toBe(EMBEDDING_INPUT_FORMAT_ID);

        // Non-vacuity: the fixture chunk never carried the key, so the value came from the write path.
        expect(Object.hasOwn(chunk, EMBEDDING_INPUT_FORMAT_METADATA_KEY)).toBe(false);
        expect(warnCalls).toHaveLength(0);
    });

    test('overwrites a client-supplied ingestedAt and logs diagnostics (#11712)', async () => {
        writeFixtureJsonl(fixturePath, [{
            ...chunk,
            ingestedAt : 111
        }]);

        const before = Date.now();
        await KB_VectorService.embed(fixturePath);

        const row = await getOnlyRow();

        // The server stamp (Date.now()) wins over the client-supplied stale value.
        expect(row.metadata.ingestedAt).not.toBe(111);
        expect(row.metadata.ingestedAt).toBeGreaterThanOrEqual(before);
        expect(warnCalls.map(([, details]) => details.field)).toContain('ingestedAt');
    });

    test('reject mode rejects a client-supplied ingestedAt before Chroma writes (#11712)', async () => {
        snapshotAiConfig(KB_Config, {spoofRejectionMode: 'reject'});

        writeFixtureJsonl(fixturePath, [{
            ...chunk,
            ingestedAt : 111
        }]);

        await expect(KB_VectorService.embed(fixturePath)).rejects.toMatchObject({
            code: 'KB_TENANT_SPOOF_REJECTED'
        });

        expect(calls.get).toBe(0);
        expect(calls.upsert).toBe(0);
        expect(warnCalls).toHaveLength(0);
    });

    test('a same-content re-push retains the prior ingestedAt — zero-change fast path (#11712)', async () => {
        await KB_VectorService.embed(fixturePath);

        const firstIngestedAt = (await getOnlyRow()).metadata.ingestedAt;

        expect(typeof firstIngestedAt).toBe('number');
        expect(calls.upsert).toBe(1);

        // Re-push byte-identical content: embed()'s zero-change fast path skips the
        // already-known content-hash ID — no re-upsert, so ingestedAt is NOT refreshed.
        // ingestedAt marks the actual embed/upsert, not the push attempt.
        writeFixtureJsonl(fixturePath, [chunk]);
        await KB_VectorService.embed(fixturePath);

        expect(calls.upsert).toBe(1); // still 1 — the re-push upserted nothing
        expect((await getOnlyRow()).metadata.ingestedAt).toBe(firstIngestedAt);
    });

    const profile = {repoSlug: 'repo-a', extractionIdentity: 'a'.repeat(64)};
    const push = (configVersion, activeProfile = profile, viaMcp = false) => KB_VectorService.embed(fixturePath, {
        tenantContext: {tenantId: 'tenant-a', repoSlug: profile.repoSlug, configVersion, activeProfile},
        replaceSourceRevisions: true, deleteStale: false, viaMcp
    });

    test('a trusted replay refreshes only matching, older IDs without touching the embedding', async () => {
        const input = ['replay', 'other'].map(name => ({
                  ...chunk, name, ...profile, source: name + '.md', sourcePath: name + '.md'
              })),
              read = () => store.get({include: ['embeddings', 'documents', 'metadatas']});

        writeFixtureJsonl(fixturePath, input);
        expect((await push(1)).embedded).toBe(2);
        const first = await read();

        writeFixtureJsonl(fixturePath, [input[0], input[0]]);
        await push(2, {...profile, repoSlug: 'repo-b'});
        await push(2, {...profile, extractionIdentity: 'b'.repeat(64)});
        await push(0);
        expect(calls.update).toBe(0);

        for (const version of [2, 3, 3, 2]) {
            expect(await push(version)).toMatchObject({embedded: 0, deleted: 0, settled: 1});
        }

        const after = await read();
        expect(calls.update).toBe(2);
        expect(embeddingCalls).toHaveLength(1);
        expect(calls.upsert).toBe(1);
        expect(after).toEqual({...first, metadatas: first.metadatas.map(meta => ({
            ...meta, tenantConfigVersion: meta.name === 'replay' ? 3 : 1
        }))});
    });

    test('the volume and maintenance gates protect replay and prior rows until a confirmed retry', async () => {
        const input = Array.from({length: 52}, (_, i) => ({...chunk, ...profile, name: 'part-' + i, sourcePath: 'same.md'}));
        writeFixtureJsonl(fixturePath, input);
        expect((await push(1)).embedded).toBe(52);
        writeFixtureJsonl(fixturePath, input.slice(1));
        expect(await push(2, profile, true)).toMatchObject({code: 'KB_SYNC_VOLUME_EXCEEDED', chunksToProcess: 51});

        const {writeGate, embedChunks} = KB_VectorService, update = spy.update;
        try {
            KB_VectorService.writeGate = {runWrite(operation) { throw new Error('closed ' + operation); }};
            await expect(push(2)).rejects.toThrow('closed refresh-config-version');
            expect(calls.update).toBe(0);
            KB_VectorService.writeGate = writeGate;

            spy.update = async () => {}; // Chroma can silently skip a missing row.
            await expect(push(2)).rejects.toThrow(/version/i);
            expect(await store.count()).toBe(52);
            spy.update = update;

            // Durable fences can advance the sync checkpoint but never authorize replacement.
            KB_VectorService.embedChunks = async () => ({embedded: 0, remaining: 0, poisonedChunks: [{chunkId: 'fenced'}]});
            expect((await push(2)).deleted).toBe(0);
            expect((await store.get({where: {tenantConfigVersion: 2}, include: [], limit: 52})).ids).toHaveLength(51);
        } finally {
            Object.assign(KB_VectorService, {writeGate, embedChunks});
        }
        expect(await push(2)).toMatchObject({embedded: 0, deleted: 1});
        expect(calls.update).toBe(1);
    });

    test('scopes ownedRootKind in buildOwnedScopeFilter, stamps rootKind authoritatively, and isolates empty-JSONL deleteStale (#3017)', async () => {
        expect(KB_VectorService.buildOwnedScopeFilter({tenantId: 'tenant-a', repoSlug: 'repo-a'})).toEqual({
            $and: [
                {tenantId: {$eq: 'tenant-a'}},
                {repoSlug: {$eq: 'repo-a'}}
            ]
        });
        expect(KB_VectorService.buildOwnedScopeFilter({
            tenantId: 'tenant-a',
            repoSlug: 'plane:concepts',
            rootKind: 'plane-concept-store'
        })).toEqual({
            $and: [
                {tenantId: {$eq: 'tenant-a'}},
                {repoSlug: {$eq: 'plane:concepts'}},
                {rootKind: {$eq: 'plane-concept-store'}}
            ]
        });

        // Upsert an ordinary guide row alongside a concept-projection row under the same tenant.
        writeFixtureJsonl(fixturePath, [{...chunk, name: 'GuideRow', source: 'docs/guide.md', rootKind: 'external-source'}]);
        await KB_VectorService.embed(fixturePath, {
            deleteStale  : false,
            tenantContext: {tenantId: 'tenant-a', repoSlug: 'plane:concepts'}
        });

        writeFixtureJsonl(fixturePath, [{
            ...chunk,
            type    : 'concept',
            name    : 'ProjectedConcept',
            source  : 'plane-concepts/tenant-a/concept:tenant-a::c1',
            rootKind: 'spoofed-root'
        }]);
        await KB_VectorService.embed(fixturePath, {
            deleteStale  : true,
            tenantContext: {tenantId: 'tenant-a', repoSlug: 'plane:concepts', ownedRootKind: 'plane-concept-store'}
        });

        const afterEmbed = await store.get({include: ['metadatas']});
        expect(afterEmbed.ids).toHaveLength(2);
        const conceptMeta = afterEmbed.metadatas.find(m => m.type === 'concept');
        expect(conceptMeta.rootKind).toBe('plane-concept-store');
        expect(warnCalls.map(([, details]) => details.field)).toContain('rootKind');

        // Empty JSONL with deleteStale:true deletes ONLY the ownedRootKind concept row and preserves the guide row.
        fs.writeFileSync(fixturePath, '', 'utf8');
        const emptyResult = await KB_VectorService.embed(fixturePath, {
            deleteStale  : true,
            tenantContext: {tenantId: 'tenant-a', repoSlug: 'plane:concepts', ownedRootKind: 'plane-concept-store'}
        });
        expect(emptyResult.deleted).toBe(1);
        expect(emptyResult.embedded).toBe(0);

        const afterWithdrawal = await store.get({include: ['metadatas']});
        expect(afterWithdrawal.ids).toHaveLength(1);
        expect(afterWithdrawal.metadatas[0].name).toBe('GuideRow');
    });

    test('zero shared-config mutations (#1091)', () => {
        expect(findSharedConfigMutations(fs.readFileSync(__filename, 'utf8'))).toEqual([]);
    });
});
