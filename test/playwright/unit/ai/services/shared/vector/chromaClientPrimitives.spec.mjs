import { setup } from '../../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'ChromaEmbeddingFunctionTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                       from '@playwright/test';
import Database                             from 'better-sqlite3';
import Neo                                  from 'neo.mjs/src/Neo.mjs';
import * as core                            from 'neo.mjs/src/core/_export.mjs';
import {
    chromaReadRows,
    createDynamicTextEmbeddingFunction
} from '../../../../../../../ai/services/shared/vector/chromaClientPrimitives.mjs';
import OllamaProvider                       from '../../../../../../../ai/provider/Ollama.mjs';
import MemoryCoreRecorderService            from '../../../../../../../ai/services/memory-core/MemoryCoreRecorderService.mjs';
import MemoryService                        from '../../../../../../../ai/services/memory-core/MemoryService.mjs';
import StorageRouter                        from '../../../../../../../ai/services/memory-core/managers/StorageRouter.mjs';
import TextEmbeddingService                 from '../../../../../../../ai/services/memory-core/TextEmbeddingService.mjs';
import {recoverSessionSummaryReceipts, stageSessionSummaryReceipt}
                                            from '../../../../../../../ai/services/memory-core/helpers/sessionSummaryReceiptStore.mjs';
import {ensureEmbeddingIdentitySchema}      from '../../../../../../../ai/services/shared/embeddingIdentityLedger.mjs';
import {
    ensureProviderActivitySchema,
    runWithProviderActivityContext
} from '../../../../../../../ai/services/shared/providerActivityLedger.mjs';
import {snapshotAiConfig}                   from '../../memory-core/util.mjs';

test.describe('Neo.ai.services.shared.vector.chromaClientPrimitives — dynamic embedding function (#13692)', () => {
    test('generate() routes a batch through embedTexts (1h batch path), not per-text embedText (interactive 15s path)', async () => {
        // Regression guard: Chroma's generate(texts) used to be
        // `Promise.all(texts.map(t => embedText(t)))` — fanning every batch out as parallel
        // INTERACTIVE embeds. That applied the 15s contentionTimeoutMs to bulk work AND stormed
        // the single local embedder into self-contention. It must instead make ONE embedTexts
        // batch call (the path with the 1h timeout + sequential chunks).
        const calls     = {embedTexts: [], embedText: []},
              origTexts = TextEmbeddingService.embedTexts,
              origText  = TextEmbeddingService.embedText;

        TextEmbeddingService.embedTexts = async (texts, provider, options) => {
            calls.embedTexts.push({texts, provider, options});
            return texts.map((_, i) => [i]); // ordered number[][], Chroma's generate contract
        };
        TextEmbeddingService.embedText = async (text, provider) => {
            calls.embedText.push({text, provider});
            return [0];
        };

        try {
            const fn = createDynamicTextEmbeddingFunction({
                      providerResolver: () => 'openAiCompatible',
                      service         : 'memory-core'
                  }),
                  unknownResult = await fn.generate(['a']),
                  walResult     = await runWithProviderActivityContext({
                      operationStage: 'mc-wal-drain-embedding',
                      service       : 'memory-core'
                  }, () => fn.generate(['b', 'c']));

            expect(calls.embedText.length).toBe(0);              // never fan out to the interactive path
            expect(calls.embedTexts.length).toBe(2);             // exactly one batch call per generate
            expect(calls.embedTexts[0].texts).toEqual(['a']);
            expect(calls.embedTexts[0].provider).toBe('openAiCompatible');
            expect(calls.embedTexts[0].options).toEqual({
                operationLabel: 'Chroma dynamic text embedding',
                operationStage: 'unknown',
                service       : 'memory-core'
            });
            expect(calls.embedTexts[1].options).toEqual({
                operationLabel: 'Chroma dynamic text embedding',
                operationStage: 'mc-wal-drain-embedding',
                service       : 'memory-core'
            });
            expect(fn.getConfig()).toEqual({});
            expect(unknownResult).toEqual([[0]]);
            expect(walResult).toEqual([[0], [1]]);               // ordered embeddings flow back through
        } finally {
            TextEmbeddingService.embedTexts = origTexts;
            TextEmbeddingService.embedText  = origText;
        }
    });

    test('generateForQueries embeds questions behind the query instruction, generate embeds the bare text (#2337)', async () => {
        // Chroma calls generateForQueries for `queryTexts` and generate for stored documents, so the
        // instruction lands on questions only; both share one batch path and one activity context.
        const {default: aiConfig} = await import('../../../../../../../ai/mcp/server/memory-core/config.template.mjs'),
              calls               = [],
              origTexts           = TextEmbeddingService.embedTexts,
              restoreConfig       = snapshotAiConfig(aiConfig, {'openAiCompatible.embeddingQueryInstruction': 'Find the passage'});

        TextEmbeddingService.embedTexts = async (texts, provider, options) => {
            calls.push({texts, provider, options});
            return texts.map((_, i) => [i]);
        };

        try {
            const fn             = createDynamicTextEmbeddingFunction({
                      providerResolver: () => 'openAiCompatible',
                      service         : 'memory-core'
                  }),
                  questionResult = await runWithProviderActivityContext({
                      operationStage: 'mc-wal-drain-embedding',
                      service       : 'memory-core'
                  }, () => fn.generateForQueries(['how does defrag heal', 'why is it gated'])),
                  documentResult = await fn.generate(['how does defrag heal']);

            expect(calls.length).toBe(2);
            expect(calls[0].texts).toEqual([
                'Instruct: Find the passage\nQuery:how does defrag heal',
                'Instruct: Find the passage\nQuery:why is it gated'
            ]);
            expect(calls[0].provider).toBe('openAiCompatible');
            expect(calls[0].options).toEqual({
                operationLabel: 'Chroma dynamic text embedding',
                operationStage: 'mc-wal-drain-embedding',
                service       : 'memory-core'
            });
            expect(calls[1].texts).toEqual(['how does defrag heal']);
            expect(questionResult).toEqual([[0], [1]]);
            expect(documentResult).toEqual([[0]]);
        } finally {
            TextEmbeddingService.embedTexts = origTexts;
            restoreConfig();
        }
    });

    test('omitted or unknown activity service/stage never clobbers factory defaults, while explicit service wins (#2283)', async () => {
        const calls     = [],
              origTexts = TextEmbeddingService.embedTexts;

        TextEmbeddingService.embedTexts = async (texts, provider, options) => {
            calls.push({texts, provider, options});
            return texts.map(() => [0.5]);
        };

        try {
            const fn = createDynamicTextEmbeddingFunction({
                providerResolver: () => 'openAiCompatible',
                operationStage  : 'mc-query-embedding',
                service         : 'memory-core'
            });

            // Omitting service in runWithProviderActivityContext stores 'unknown' in ALS; factory service must survive.
            await runWithProviderActivityContext({operationStage: 'mc-summary-embedding'}, () => fn.generate(['doc']));
            // Explicit non-unknown service overrides the factory default.
            await runWithProviderActivityContext({operationStage: 'graph-ingestion-embedding', service: 'dream-pipeline'}, () => fn.generate(['adr']));
            // Explicit 'unknown' in ALS falls back to factory defaults for both fields.
            await runWithProviderActivityContext({operationStage: 'unknown', service: 'unknown'}, () => fn.generate(['fallback']));

            expect(calls.map(c => c.options)).toEqual([
                {operationLabel: 'Chroma dynamic text embedding', operationStage: 'mc-summary-embedding', service: 'memory-core'},
                {operationLabel: 'Chroma dynamic text embedding', operationStage: 'graph-ingestion-embedding', service: 'dream-pipeline'},
                {operationLabel: 'Chroma dynamic text embedding', operationStage: 'mc-query-embedding', service: 'memory-core'}
            ]);
        } finally {
            TextEmbeddingService.embedTexts = origTexts;
        }
    });

    test('AC-2: Memory Core query and upsert persist stage and service in SQLite provider_activity_log without leaking context (#2283)', async () => {
        const db                = new Database(':memory:'),
              origRecorderDb    = MemoryCoreRecorderService.db,
              origHeartbeat     = MemoryCoreRecorderService.providerActivityHeartbeat,
              origProducerEpoch = MemoryCoreRecorderService.producerEpoch,
              origStatusWriter  = MemoryCoreRecorderService.providerActivityStatusWriter,
              origOllamaEmbed   = OllamaProvider.prototype.embed,
              origGetMemoryColl = StorageRouter.getMemoryCollection;

        ensureProviderActivitySchema(db);
        ensureEmbeddingIdentitySchema(db);
        db.exec(`
            CREATE TABLE SummarizationJobs (
                session_id             TEXT PRIMARY KEY,
                status                 TEXT NOT NULL CHECK(status IN ('pending', 'in_progress', 'completed', 'failed')),
                lease_token            TEXT,
                expires_at             INTEGER,
                retry_count            INTEGER DEFAULT 0,
                result_envelope        BLOB,
                result_encoding        TEXT,
                result_staged_at       INTEGER,
                result_acknowledged_at INTEGER,
                result_last_replayed_at INTEGER
            );
        `);

        MemoryCoreRecorderService.db                         = db;
        MemoryCoreRecorderService.providerActivityHeartbeat  = null;
        MemoryCoreRecorderService.producerEpoch              = null;
        MemoryCoreRecorderService.providerActivityStatusWriter = null;
        OllamaProvider.prototype.embed                       = async inputs => ({
            embeddings: (Array.isArray(inputs) ? inputs : [inputs]).map(() => [0.1, 0.2, 0.3])
        });

        try {
            const dynamicEf = createDynamicTextEmbeddingFunction({
                providerResolver: () => 'ollama',
                service         : 'memory-core'
            });

            // 1. Memory Core query path (MemoryService.queryMemories -> collection.query({queryTexts}) -> dynamicEf).
            StorageRouter.getMemoryCollection = async () => ({
                async query(args) {
                    await dynamicEf.generateForQueries(args.queryTexts);
                    return {ids: [[]], distances: [[]], metadatas: [[]]};
                }
            });

            await MemoryService.queryMemories({query: 'attribution proof query', nResults: 2});

            // 2. Memory Core upsert path (recoverSessionSummaryReceipts -> collection.upsert({documents}) -> dynamicEf).
            const sessionId = 'session_ac2_proof',
                  summaryId = `summary_${sessionId}`,
                  metadata  = {
                      sessionId,
                      timestamp              : 1_700_000_000_000,
                      memoryCount            : 1,
                      dreamInputRevision     : 'rev-1',
                      title                  : 'AC-2 Proof',
                      category               : 'feature',
                      quality                : 5,
                      productivity           : 5,
                      impact                 : 5,
                      complexity             : 2,
                      technologies           : 'neo',
                      participatingAgents    : '@neo-gemini-julia',
                      models                 : 'gemini',
                      totalToolCalls         : 1,
                      toolsUsed              : 'query_raw_memories',
                      sourceAgentIdentities  : '@neo-gemini-julia',
                      sourceTrustTier        : 'trusted',
                      provenancePolicy       : 'most-restrictive-source',
                      sourceTier             : 'canonical',
                      degraded               : false,
                      rawCanonical           : true,
                      unclassifiedSourceCount: 0
                  };

            stageSessionSummaryReceipt({db, sessionId, summaryId, document: 'Summary body for AC-2', metadata, now: 100});

            const stored = new Map();
            await recoverSessionSummaryReceipts({
                db,
                collection: {
                    async get({ids, include}) {
                        const found = ids.filter(id => stored.has(id));
                        return {
                            ids       : found,
                            documents : include.includes('documents') ? found.map(id => stored.get(id).document) : undefined,
                            metadatas : include.includes('metadatas') ? found.map(id => stored.get(id).metadata) : undefined,
                            embeddings: include.includes('embeddings') ? found.map(id => stored.get(id).embedding) : undefined
                        };
                    },
                    async upsert({ids, documents, metadatas}) {
                        const vectors = await dynamicEf.generate(documents);
                        ids.forEach((id, idx) => stored.set(id, {document: documents[idx], metadata: metadatas[idx], embedding: vectors[idx]}));
                    }
                },
                expectedDimension: 3,
                now              : 200
            });

            // 3. Subsequent call OUTSIDE any runWithProviderActivityContext must not leak prior stages.
            await dynamicEf.generate(['outside context check']);

            const rows = db.prepare(`
                SELECT service, operation_stage, role, success
                FROM provider_activity_log
                ORDER BY rowid ASC
            `).all();

            expect(rows).toEqual([
                {service: 'memory-core', operation_stage: 'mc-query-embedding',   role: 'embedding', success: 1},
                {service: 'memory-core', operation_stage: 'mc-summary-embedding', role: 'embedding', success: 1},
                {service: 'memory-core', operation_stage: 'unknown',              role: 'embedding', success: 1}
            ]);
        } finally {
            MemoryCoreRecorderService.stopProviderActivityHeartbeat?.();
            MemoryCoreRecorderService.db                           = origRecorderDb;
            MemoryCoreRecorderService.providerActivityHeartbeat    = origHeartbeat;
            MemoryCoreRecorderService.producerEpoch                = origProducerEpoch;
            MemoryCoreRecorderService.providerActivityStatusWriter = origStatusWriter;
            OllamaProvider.prototype.embed                         = origOllamaEmbed;
            StorageRouter.getMemoryCollection                      = origGetMemoryColl;
            db.close();
        }
    });
});

test.describe('Neo.ai.services.shared.vector.chromaClientPrimitives — chromaReadRows (#2666)', () => {
    const rowsOf = (...ids) => ids.map(id => ({id, embedding: [0.1], metadata: {name: id}, document: `text of ${id}`}));

    /**
     * @summary A collection over an array that a test may change between two reads.
     * @param {Object[]}  rows
     * @param {Object}   [options]
     * @param {String}   [options.broken] The id of a row whose content no read can return.
     * @param {Function} [options.onRead] Runs before contents are returned.
     * @returns {Object}
     */
    function liveCollection(rows, {broken, onRead} = {}) {
        return {
            async get({ids, include}) {
                const contents = include.length > 0;

                contents && onRead?.(ids);

                const found = rows.filter(row => ids.includes(row.id));

                if (contents && found.some(row => row.id === broken)) {
                    throw new Error('Error finding id')
                }

                return {
                    ids: found.map(row => row.id),
                    ...(contents ? {
                        documents : found.map(row => row.document),
                        embeddings: found.map(row => row.embedding),
                        metadatas : found.map(row => row.metadata)
                    } : {})
                }
            }
        }
    }

    async function readAll(collection, ids) {
        const all = {gone: 0, rows: [], unreadable: []};

        for await (const {rows, gone, unreadable} of chromaReadRows({collection, ids, pageSize: 2})) {
            all.gone += gone;
            all.rows.push(...rows);
            all.unreadable.push(...unreadable);
        }

        return all
    }

    test('rows written between two pages stay out, and all others come once', async () => {
        const rows       = rowsOf('a', 'b', 'c', 'd'),
              ids        = rows.map(row => row.id),
              collection = liveCollection(rows, {onRead: () => {
                  rows.unshift(...rowsOf(`before-${rows.length}`));
                  rows.push(...rowsOf(`behind-${rows.length}`))
              }});

        expect(await readAll(collection, ids)).toEqual({gone: 0, rows: rowsOf('a', 'b', 'c', 'd'), unreadable: []});
        expect(rows.length).toBe(8);
    });

    test('a row deleted from a page already read hides no other, and one deleted before its turn is gone', async () => {
        const rows       = rowsOf('a', 'b', 'c', 'd'),
              ids        = rows.map(row => row.id),
              collection = liveCollection(rows, {onRead: wanted => {
                  wanted.includes('c') && rows.splice(0, rows.length, ...rowsOf('b', 'd'))
              }});

        expect(await readAll(collection, ids)).toEqual({gone: 1, rows: rowsOf('a', 'b', 'd'), unreadable: []});
    });

    test('a broken row costs its page nothing but itself', async () => {
        const rows = rowsOf('a', 'b', 'c', 'd');

        expect(await readAll(liveCollection(rows, {broken: 'b'}), rows.map(row => row.id)))
            .toEqual({gone: 0, rows: rowsOf('a', 'c', 'd'), unreadable: ['b']});
    });

    test('without a connection it throws before it would ask for each row', async () => {
        let   calls      = 0;
        const collection = {async get() { calls++; throw new Error('ECONNREFUSED') }};

        await expect(readAll(collection, ['a', 'b'])).rejects.toThrow('ECONNREFUSED');
        expect(calls).toBe(2);
    });
});
