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
import Neo                                  from 'neo.mjs/src/Neo.mjs';
import * as core                            from 'neo.mjs/src/core/_export.mjs';
import {
    chromaReadRows,
    createDynamicTextEmbeddingFunction
} from '../../../../../../../ai/services/shared/vector/chromaClientPrimitives.mjs';
import TextEmbeddingService                 from '../../../../../../../ai/services/memory-core/TextEmbeddingService.mjs';
import {runWithProviderActivityContext}     from '../../../../../../../ai/services/shared/providerActivityLedger.mjs';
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
