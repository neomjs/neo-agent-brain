import {ChromaClient} from 'chromadb';
import {test, expect} from '@playwright/test';
import 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';

import {listCollectionIds}                              from '../../../../../../ai/scripts/maintenance/defragChromaDB.mjs';
import {CHROMA_TEST_DATABASE, ensureChromaTestDatabase} from '../../../../../../ai/services/shared/vector/chromaTestIsolation.mjs';

/**
 * Runs against the suite's own Chroma (`chroma.setup.mjs`). The specs with a fake collection slice an array, so only
 * this one shows what the client does with `limit` and `offset`.
 */
test('listCollectionIds reads every row of a real collection once, across two full pages and a partial one', async () => {
    const host = process.env.NEO_CHROMA_HOST_TEST,
          port = Number(process.env.NEO_CHROMA_PORT_TEST),
          name = `test-list-collection-ids-${process.pid}-${Date.now()}`,
          ids  = Array.from({length: 250}, (_, index) => `row-${String(index).padStart(3, '0')}`);

    await ensureChromaTestDatabase({host, port, database: CHROMA_TEST_DATABASE});

    const client     = new ChromaClient({host, port, ssl: false, database: CHROMA_TEST_DATABASE}),
          collection = await client.createCollection({name, embeddingFunction: null});

    try {
        await collection.add({ids, embeddings: ids.map(() => [1, 0, 0])});

        const listed = await listCollectionIds({collection, batchSize: 100});

        expect(listed).toHaveLength(250);
        expect(listed.sort()).toEqual(ids)
    } finally {
        await client.deleteCollection({name})
    }
});
