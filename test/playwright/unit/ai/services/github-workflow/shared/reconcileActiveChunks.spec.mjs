import {test, expect}    from '@playwright/test';
import fs                from 'fs/promises';
import os                from 'os';
import path              from 'path';
import reconcileActiveChunks from '../../../../../../../ai/services/github-workflow/shared/reconcileActiveChunks.mjs';

/**
 * @summary Falsifier coverage for the active-tier ordinal re-chunk.
 *
 * Builds a drifted active tier (items scattered across wrong chunk folders), runs the re-chunk with
 * a small itemsPerChunk, and proves: items land in ascending-id ordinal chunks, empty drift folders
 * are pruned, `_index.json` reflects the new chunk numbers, and the pass is idempotent.
 */
test.describe('Neo.ai.services.github-workflow.shared.reconcileActiveChunks', () => {
    let tmpDir, contentRoot;
    const repoSlug = 'neo';

    test.beforeEach(async () => {
        tmpDir      = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-rechunk-'));
        contentRoot = path.join(tmpDir, 'content');
        await fs.mkdir(contentRoot, {recursive: true})
    });

    test.afterEach(async () => {
        await fs.rm(tmpDir, {recursive: true, force: true})
    });

    const writePr = async (chunk, id) => {
        const dir = path.join(contentRoot, repoSlug, 'pulls', `chunk-${chunk}`);
        await fs.mkdir(dir, {recursive: true});
        await fs.writeFile(path.join(dir, `pr-${id}.md`), `# pr ${id}\n`, 'utf8')
    };

    const idsInChunk = async chunk => {
        try {
            return (await fs.readdir(path.join(contentRoot, repoSlug, 'pulls', `chunk-${chunk}`)))
                .map(f => parseInt(f.match(/(\d+)/)[1], 10)).sort((a, b) => a - b)
        } catch {
            return []
        }
    };

    const writeOrdinaryPr = async (chunk, id) => {
        const dir = path.join(contentRoot, 'pulls', `chunk-${chunk}`);
        await fs.mkdir(dir, {recursive: true});
        await fs.writeFile(path.join(dir, `pr-${id}.md`), `# pr ${id}\n`, 'utf8')
    };

    test('re-ranks a drifted active tier into ascending-id ordinal chunks, idempotently', async () => {
        // 7 items scattered across wrong chunk folders (the drift shape): pr-10..pr-70 in chunk-1/5/9.
        await writePr(1, 50); await writePr(1, 10); await writePr(5, 70); await writePr(9, 20);
        await writePr(1, 40); await writePr(5, 30); await writePr(9, 60);

        const config = {contentRoot};
        const first  = await reconcileActiveChunks(config, {repoSlug, type: 'pulls', filePrefix: 'pr-', itemsPerChunk: 3});

        expect(first.total).toBe(7);
        expect(first.moved).toBeGreaterThan(0);

        // Ascending id → ordinal-3: chunk-1 = [10,20,30], chunk-2 = [40,50,60], chunk-3 = [70].
        expect(await idsInChunk(1)).toEqual([10, 20, 30]);
        expect(await idsInChunk(2)).toEqual([40, 50, 60]);
        expect(await idsInChunk(3)).toEqual([70]);
        // Emptied drift folders are pruned.
        expect(await idsInChunk(5)).toEqual([]);
        expect(await idsInChunk(9)).toEqual([]);

        // _index.json deep-link entries realign to the new chunk numbers.
        const index = JSON.parse(await fs.readFile(path.join(contentRoot, '_index.json'), 'utf8'));
        const entry = id => index.find(e => e.repoSlug === repoSlug && e.type === 'pulls' && String(e.id) === String(id));
        expect(entry(10).chunkNumber).toBe(1);
        expect(entry(40).chunkNumber).toBe(2);
        expect(entry(70).chunkNumber).toBe(3);

        // Idempotent: a second run relocates nothing, yet still reports every final active placement
        // so callers can heal previously displaced metadata rows.
        const second = await reconcileActiveChunks(config, {repoSlug, type: 'pulls', filePrefix: 'pr-', itemsPerChunk: 3});
        expect(second.moved).toBe(0);
        expect(second.placements).toEqual([
            {id: 10, filePath: path.join(contentRoot, repoSlug, 'pulls', 'chunk-1', 'pr-10.md')},
            {id: 20, filePath: path.join(contentRoot, repoSlug, 'pulls', 'chunk-1', 'pr-20.md')},
            {id: 30, filePath: path.join(contentRoot, repoSlug, 'pulls', 'chunk-1', 'pr-30.md')},
            {id: 40, filePath: path.join(contentRoot, repoSlug, 'pulls', 'chunk-2', 'pr-40.md')},
            {id: 50, filePath: path.join(contentRoot, repoSlug, 'pulls', 'chunk-2', 'pr-50.md')},
            {id: 60, filePath: path.join(contentRoot, repoSlug, 'pulls', 'chunk-2', 'pr-60.md')},
            {id: 70, filePath: path.join(contentRoot, repoSlug, 'pulls', 'chunk-3', 'pr-70.md')}
        ]);
        expect(await idsInChunk(1)).toEqual([10, 20, 30])
    });

    test('returns an empty placements array when the active directory does not exist', async () => {
        const result = await reconcileActiveChunks({contentRoot}, {repoSlug, type: 'discussions', filePrefix: 'discussion-'});

        expect(result).toEqual({type: 'discussions', total: 0, moved: 0, deduped: 0, placements: []});
    });

    test('dedups an id present in two chunks, keeping one, so ranking stays exact', async () => {
        await writePr(1, 10); await writePr(1, 20); await writePr(1, 30);
        await writePr(5, 30); // duplicate of pr-30 in another chunk — the drift shape this fixes
        await writePr(9, 40);

        const result = await reconcileActiveChunks({contentRoot}, {repoSlug, type: 'pulls', filePrefix: 'pr-', itemsPerChunk: 3});

        expect(result.deduped).toBe(1);
        expect(result.total).toBe(4); // 4 unique ids, NOT 5 — the duplicate must not consume an ordinal slot.

        // 4 unique sorted [10,20,30,40] -> ordinal-3: chunk-1 = [10,20,30], chunk-2 = [40].
        expect(await idsInChunk(1)).toEqual([10, 20, 30]);
        expect(await idsInChunk(2)).toEqual([40]);

        // Exactly one pr-30 survives across the whole tier.
        const survivors = (await fs.readdir(path.join(contentRoot, repoSlug, 'pulls'), {recursive: true})).filter(f => /pr-30\.md$/.test(f));
        expect(survivors).toHaveLength(1)
    })

    test('keeps the newest rendering of a duplicated id, whichever copy sorts first (#1038)', async () => {
        for (const [type, filePrefix] of [['issues', 'issue-'], ['pulls', 'pr-'], ['discussions', 'discussion-']]) {
            const typeDir = path.join(contentRoot, repoSlug, type),
                  write   = async (chunk, updatedAt, body) => {
                      await fs.mkdir(path.join(typeDir, `chunk-${chunk}`), {recursive: true});
                      await fs.writeFile(path.join(typeDir, `chunk-${chunk}`, `${filePrefix}30.md`), `---\nupdatedAt: '${updatedAt}'\n---\n${body}\n`, 'utf8')
                  };

            // `chunk-12` sorts before `chunk-3`, so path order alone would keep the stale copy.
            await write(12, '2026-10-12T14:10:00Z', 'stale');
            await write(3,  '2026-10-13T02:53:00Z', 'fresh');

            const result    = await reconcileActiveChunks({contentRoot}, {repoSlug, type, filePrefix, itemsPerChunk: 3}),
                  survivors = (await fs.readdir(typeDir, {recursive: true})).filter(f => path.basename(f) === `${filePrefix}30.md`);

            expect(result.deduped).toBe(1);
            expect(survivors).toHaveLength(1);
            expect(await fs.readFile(path.join(typeDir, survivors[0]), 'utf8')).toContain('fresh')
        }
    });

    test('re-chunks an explicit ordinary origin root without dropping the row provenance', async () => {
        await writeOrdinaryPr(5, 20);
        await writeOrdinaryPr(9, 10);

        await reconcileActiveChunks(
            {contentRoot, originRoot: contentRoot},
            {repoSlug, type: 'pulls', filePrefix: 'pr-', itemsPerChunk: 3}
        );

        await expect(fs.readFile(path.join(contentRoot, 'pulls', 'chunk-1', 'pr-10.md'), 'utf8')).resolves.toBe('# pr 10\n');
        const index = JSON.parse(await fs.readFile(path.join(contentRoot, '_index.json'), 'utf8'));

        expect(index).toContainEqual(expect.objectContaining({
            repoSlug,
            type: 'pulls',
            id  : 10,
            path: path.join('pulls', 'chunk-1', 'pr-10.md')
        }));
    })
});
