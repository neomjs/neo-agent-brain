import {existsSync}                                from 'fs';
import fs                                          from 'fs/promises';
import matter                                      from 'gray-matter';
import path                                        from 'path';
import contentPath                                 from './contentPath.mjs';
import pruneEmptyDirs                              from './pruneEmptyDirs.mjs';
import {createContentIndexEntry, updateContentIndex} from './contentIndex.mjs';

/**
 * @module ai/services/github-workflow/shared/reconcileActiveChunks
 * @summary Re-chunks an active content tier into the universal ordinal-100 layout.
 *
 * The active-tier sibling of the syncers' `reconcileClosed*Locations` (which only relocate
 * **terminal** items to the sealed archive). Ordinal-100 chunking is **position-dependent**: each
 * item's chunk is `Math.floor(rank / itemsPerChunk) + 1`, where `rank` is its position among ALL
 * active items sorted ascending by GitHub id (the universal ordinal-100 rule). So whenever items are added or
 * archived, the surviving items' ranks shift and their correct chunk changes. The delta-driven
 * syncers only re-place the items they touch in a given run, leaving the rest in stale folders —
 * the drift that lets `chunk-N/` folders fall off the exact-100 invariant (overlapping ranges,
 * 1-item folders, etc.).
 *
 * This pass re-ranks the FULL active corpus on disk and `fs.rename`s any mis-located file to its
 * ordinal target, then realigns the `_index.json` deep-link entries for the moved items. It is
 * **idempotent** — a no-op when the tier is already ordinal-correct — so it is safe to run on every
 * sync/rebuild. Archive tiers are sealed (immutable once a release is cut) and are never touched.
 *
 * @param {Object} issueSyncConfig The github-workflow `issueSync` config block. Only `contentRoot`
 *     (absolute `resources/content`) is required; passing the full block is fine.
 * @param {Object} options
 * @param {'issues'|'pulls'|'discussions'} options.type Content type segment.
 * @param {String} options.filePrefix File-leaf prefix (e.g. `'pr-'`, `'issue-'`, `'discussion-'`).
 * @param {Number} [options.itemsPerChunk=100] Items per chunk (ADR-mandated 100).
 * @returns {Promise<{type: String, total: Number, moved: Number, deduped: Number, placements: Array<{id: Number, filePath: String}>}>}
 *     Unique item count, relocations made, duplicate copies removed, and every final active placement
 *     (including unchanged items) so callers can align persisted metadata paths.
 * @see ai/services/github-workflow/shared/contentPath.mjs
 * @see learn/agentos/decisions/0004-github-content-architecture.md
 */
export default async function reconcileActiveChunks(issueSyncConfig = {}, {repoSlug, type, filePrefix, itemsPerChunk = 100} = {}) {
    const
        contentRoot = issueSyncConfig.contentRoot,
        originRoot  = issueSyncConfig.originRoot || path.join(contentRoot, repoSlug),
        activeDir   = path.join(originRoot, type);

    if (!existsSync(activeDir)) {
        return {type, total: 0, moved: 0, deduped: 0, placements: []};
    }

    // Match `{prefix}<id>.md` leaves anywhere under the active tier (current chunk-* folders).
    const idPattern = new RegExp(`(?:^|[\\\\/])${filePrefix}(\\d+)\\.md$`);

    // Full active corpus, ranked ascending by id — the ordinal the chunk math is defined against.
    const items = (await fs.readdir(activeDir, {recursive: true}))
        .map(rel => {
            const match = rel.match(idPattern);
            return match ? {id: parseInt(match[1], 10), absPath: path.join(activeDir, rel)} : null
        })
        .filter(Boolean)
        .sort((a, b) => a.id - b.id || a.absPath.localeCompare(b.absPath));

    // Dedup by id: a drifted tier can hold the same id in more than one chunk, and a duplicate would
    // consume an ordinal slot and shift every later item's chunk by one. The newest rendering
    // survives: a delta sync never rewrites an unchanged item, so a stale survivor is permanent.
    const copiesById = new Map(),
          unique     = [];
    let   deduped    = 0;

    for (const item of items) {
        if (!copiesById.has(item.id)) copiesById.set(item.id, []);
        copiesById.get(item.id).push(item)
    }

    for (const copies of copiesById.values()) {
        const keep = copies.length > 1 ? await newestCopy(copies) : copies[0];

        for (const copy of copies) {
            if (copy !== keep) {
                await fs.unlink(copy.absPath);
                deduped++;
                // `[WARN]` prefix so the orchestrator's ProcessSupervisor classifies this child-stderr
                // line as WARN, not its unprefixed-default ERROR (routine dedup ≠ error).
                console.warn(`[WARN] [reconcileActiveChunks] removed duplicate ${filePrefix}${copy.id}.md at ${copy.absPath}`)
            }
        }

        unique.push(keep)
    }

    const upsert     = [],
          placements = [];
    let   moved      = 0;

    for (let itemIndex = 0; itemIndex < unique.length; itemIndex++) {
        const
            {id, absPath} = unique[itemIndex],
            filename      = `${filePrefix}${id}.md`,
            targetPath    = contentPath({contentRoot, repoSlug, originRoot, type, filename, itemIndex, itemsPerChunk});

        if (absPath !== targetPath) {
            await fs.mkdir(path.dirname(targetPath), {recursive: true});
            await fs.rename(absPath, targetPath);
            moved++
        }

        placements.push({id, filePath: targetPath});

        // Realign the deep-link index entry to the (possibly new) chunk so `getIssueById` / KB
        // ingestion never resolve a stale path after a relocation.
        upsert.push(createContentIndexEntry({
            issueSyncConfig, repoSlug, type, id, filePath: targetPath, itemIndex, version: null, bucket: null, itemsPerChunk
        }))
    }

    if (upsert.length > 0) {
        await updateContentIndex(issueSyncConfig, {upsert})
    }

    // Drop folders emptied by relocation (e.g. the 1-item chunk-12/14/18 drift buckets).
    await pruneEmptyDirs(activeDir);

    return {type, total: unique.length, moved, deduped, placements}
}

/**
 * @summary Picks the copy whose frontmatter `updatedAt` is newest; equal or missing stamps keep the first.
 *
 * GitHub's `updatedAt` never decreases, so a stale rendering cannot outrank a fresh one.
 * @param {Array<{absPath: String}>} copies Copies of one id, in path order
 * @returns {Promise<{absPath: String}>}
 */
async function newestCopy(copies) {
    let keep  = copies[0],
        stamp = await readUpdatedAt(keep.absPath);

    for (const copy of copies.slice(1)) {
        const copyStamp = await readUpdatedAt(copy.absPath);

        if (copyStamp > stamp) {
            keep  = copy;
            stamp = copyStamp
        }
    }

    return keep
}

/**
 * @param {String} absPath
 * @returns {Promise<Number>} The frontmatter `updatedAt` in ms, or `-Infinity` when it is absent or unparseable
 */
async function readUpdatedAt(absPath) {
    const time = new Date(matter(await fs.readFile(absPath, 'utf8')).data.updatedAt).getTime();

    return Number.isNaN(time) ? -Infinity : time
}
