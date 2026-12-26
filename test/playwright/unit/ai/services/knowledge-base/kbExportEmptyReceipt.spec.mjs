import {test, expect} from '@playwright/test';

import fs   from 'fs-extra';
import os   from 'os';
import path from 'path';

import 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/Base.mjs';

/**
 * @summary An export that captured nothing must not report the same shape as one that captured
 * everything.
 *
 * Six of ten retained bundles carried zero KB rows and every one of them recorded a completion
 * message, so the failure mode is the steady state rather than an edge case. A zero-row export
 * against a POPULATED collection already throws `PARTIAL_COLLECTION_EXPORT`; what these specs pin is
 * the other half — a genuinely empty corpus is a real state, and saying "Export complete" about it is
 * what let four consecutive backups present as recovery sources while holding nothing.
 */
test.describe('KB export receipt on an empty collection', () => {
    let root, DatabaseService, ChromaManager, originalResolve;

    test.beforeAll(async () => {
        ({default: DatabaseService} = await import('../../../../../../ai/services/knowledge-base/DatabaseService.mjs'));
        ({default: ChromaManager}   = await import('../../../../../../ai/services/knowledge-base/ChromaManager.mjs'));
        originalResolve = ChromaManager.getKnowledgeBaseCollection;
    });

    test.afterAll(() => { ChromaManager.getKnowledgeBaseCollection = originalResolve });

    test.beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-kb-export-'));
        // `ChromaManager` is a singleton shared by every spec in this worker, and
        // `knowledgeBaseCollectionBootstrapped` describes whichever resolution ran last — including
        // one performed by a different spec file. Pinned per test so these assertions read the state
        // they declare rather than the residue of whatever ran before them.
        ChromaManager.knowledgeBaseCollectionBootstrapped = null;
    });
    test.afterEach (async () => { await fs.remove(root) });

    /**
     * @param {Object}    options
     * @param {String[]}  options.ids      Rows the collection holds when the export starts.
     * @param {String[]} [options.held]    Rows it holds by the time their contents are read.
     * @param {String}   [options.broken]  A row whose contents can't be read.
     * @returns {Promise<Object>} The export receipt.
     */
    function exportRows({ids, held = ids, broken}) {
        // Stub only the collection SOURCE — no chroma, no network. The export path itself runs for
        // real, so the receipt under assertion is the one production builds.
        ChromaManager.getKnowledgeBaseCollection = async () => ({
            id  : 'ab75f86b-1651-4865-96f4-0287acd42ea7',
            name: 'neo-knowledge-base',
            async get({ids: wanted, include}) {
                if (!wanted) return {ids};

                const found = held.filter(id => wanted.includes(id));

                if (include.length > 0 && found.includes(broken)) throw new Error('Error finding id');

                return {
                    ids       : found,
                    documents : found.map(id => `text of ${id}`),
                    embeddings: found.map(() => [0.1]),
                    metadatas : found.map(() => ({}))
                }
            }
        });

        return DatabaseService.exportDatabase({backupPath: root})
    }

    test('an empty collection is degraded WITH a reason, never complete', async () => {
        const receipt = await exportRows({ids: []});

        // The branchable field. Without it a consumer must parse prose to learn the bundle is empty,
        // which is what every one of the six zero-row bundles required.
        expect(receipt.status).toBe('degraded');
        expect(receipt.status).not.toBe('complete');
        expect(receipt.reason).toBe('source-collection-empty');

        expect(receipt.message).not.toContain('Export complete');
        expect(receipt.count).toBe(0);
        expect(receipt.expected).toBe(0);
    });

    test('rows that a sync writes or deletes during the export neither degrade nor fail it', async () => {
        const receipt = await exportRows({ids: ['a', 'b', 'c'], held: ['a', 'c', 'd', 'e']}),
              lines   = (await fs.readFile(path.join(root, (await fs.readdir(root))[0]), 'utf8')).trim().split('\n');

        expect(lines.map(line => JSON.parse(line).id)).toEqual(['a', 'c']);
        expect(receipt).toMatchObject({status: 'complete', reason: null, count: 2, expected: 2});
    });

    test('a row that is there but unreadable fails the export', async () => {
        await expect(exportRows({ids: ['a', 'b'], broken: 'b'}))
            .rejects.toThrow(/PARTIAL_COLLECTION_EXPORT: neo-knowledge-base exported 1\/2/);
    });

    test.describe('a BOOTSTRAPPED collection is unresolved, not empty (#270)', () => {
        // Both states hand the exporter a valid collection handle whose `count()` is `0`, so no
        // number on the receipt can separate them — `expected` and `count` are both zero either way,
        // and `expected` is read through the same resolution that produced the zero, so it agrees
        // with it rather than checking it. The discriminator has to come from the resolver, which
        // knows whether it FOUND the canonical collection or CREATED one after failing to.
        //
        // Left unsplit, one code answered "this corpus is empty" and "I could not find this corpus",
        // states with opposite operational meanings — the first is routine, the second is the
        // 2026-08-30T19:18 bundle that exported zero rows against a live 68,207 and published.
        test.afterEach(() => { ChromaManager.knowledgeBaseCollectionBootstrapped = null });

        test('a collection the resolver CREATED reports source-collection-unresolved', async () => {
            ChromaManager.knowledgeBaseCollectionBootstrapped = true;

            const receipt = await exportRows({ids: []});

            expect(receipt.status).toBe('degraded');
            expect(receipt.reason).toBe('source-collection-unresolved');
            expect(receipt.reason).not.toBe('source-collection-empty');
        });

        test('a collection the resolver FOUND still reports source-collection-empty', async () => {
            // The control that keeps the split honest. Identical counts, identical status, identical
            // everything the receipt can measure — only the resolution path differs. If this returned
            // the new code too, the split would be renaming the state rather than dividing it.
            ChromaManager.knowledgeBaseCollectionBootstrapped = false;

            const receipt = await exportRows({ids: []});

            expect(receipt.status).toBe('degraded');
            expect(receipt.reason).toBe('source-collection-empty');
        });

        test('an unreported resolution keeps the existing code, so older callers are unaffected', async () => {
            // `null` is "no resolution has been recorded" — every consumer that never reads the flag,
            // and every bundle written before it existed, keeps the meaning it already had.
            ChromaManager.knowledgeBaseCollectionBootstrapped = null;

            expect((await exportRows({ids: []})).reason).toBe('source-collection-empty');
        });

        test('bootstrapping does not degrade a capture that actually wrote rows', async () => {
            // The flag qualifies a ZERO. A bootstrapped collection holding rows is a first-run
            // deployment that then ingested, and its capture is clean — reading the flag earlier than
            // the zero would fail it for its own history.
            ChromaManager.knowledgeBaseCollectionBootstrapped = true;

            const receipt = await exportRows({ids: ['a']});

            expect(receipt.count).toBe(1);
            expect(receipt.status).toBe('complete');
            expect(receipt.reason).toBeNull();
        });
    });

    test('the receipt carries `expected`, so a zero has something to be zero against', async () => {
        const receipt = await exportRows({ids: []});

        // `mc` and `graph` already report expected/exported. The KB's omission is why a zero-row
        // export could not fail its own contract — it had none.
        expect(Object.keys(receipt)).toContain('expected');
        expect(receipt.collectionId).toBe('ab75f86b-1651-4865-96f4-0287acd42ea7');
    });
});
