import crypto                                                                  from 'crypto';
import {existsSync}                                                            from 'fs';
import fs                                                                      from 'fs/promises';
import path                                                                    from 'path';
import semver                                                                  from 'semver';
import aiConfig                                                                from '../../../mcp/server/github-workflow/config.mjs';
import logger                                                                  from '../../../mcp/server/github-workflow/logger.mjs';
import {createContentIndexEntryFromPath, readContentIndex, updateContentIndex} from '../shared/contentIndex.mjs';
import {buildContentInventory}                                                 from '../shared/contentInventory.mjs';
import contentPath                                                             from '../shared/contentPath.mjs';
import {projectAuthoredNodeTrust}                                              from '../shared/conversationTrust.mjs';
import pruneEmptyDirs                                                          from '../shared/pruneEmptyDirs.mjs';

/**
 * @module ai/services/github-workflow/sync/syncCorpusHelpers
 * @summary Shared corpus-sync helpers (pure, AiConfig-reading, and filesystem-backed) for GitHub
 * content syncers (`IssueSyncer`, `PullRequestSyncer`, `DiscussionSyncer`, `ReleaseNotesSyncer`).
 *
 * Centralizes content hashing, metadata-relative path resolution, content-trust projection,
 * containment denylist checks, release/milestone archive-bucket derivation, bucket planning,
 * `UPDATED_AT`-descending delta pagination, authored comment-block rendering, delta Markdown
 * writes, stale-copy cleanup, single-item recovery refetches, archive move/finish steps, and
 * corpus-to-`_index.json` reconciliation. Every config read resolves directly from `aiConfig` at
 * invocation time so the reactive Provider SSOT stays live across snapshot overrides and config
 * reloads (see `learn/agentos/decisions/0019-aiconfig-reactive-provider-ssot.md`).
 */

/**
 * @summary Calculates a SHA-256 hex digest of rendered Markdown content for change detection.
 * @param {String} content The content to hash.
 * @returns {String} The hex-encoded SHA-256 digest.
 */
export function calculateContentHash(content) {
    return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * @summary Resolves a metadata-relative or absolute path against `issueSync.metadataBaseRoot`.
 * @param {String|null|undefined} filePath The path to resolve.
 * @returns {String|null} The absolute path, or `null` when `filePath` is empty.
 */
export function resolveSyncPath(filePath) {
    if (!filePath) return null;
    if (path.isAbsolute(filePath)) return filePath;
    return path.resolve(aiConfig.issueSync.metadataBaseRoot, filePath);
}

/**
 * @summary Converts an absolute path to a path relative to `issueSync.metadataBaseRoot`.
 * @param {String|null|undefined} filePath The absolute path.
 * @returns {String|null} The relative path, or `null` when `filePath` is empty.
 */
export function relativeSyncPath(filePath) {
    if (!filePath) return null;
    return path.relative(aiConfig.issueSync.metadataBaseRoot, filePath);
}

/**
 * @summary Projects one GitHub-authored sync node through the shared content-trust policy.
 * @param {Object} node GitHub authored node carrying optional `author.login` and `body`.
 * @param {Object} summary Machine-readable content-trust summary accumulator.
 * @param {String} signalPath Stable path label for sanitizer signal metadata.
 * @param {Map|Object|null} [trustByLogin=null] Optional graph-backed login -> trustTier map.
 * @returns {Object} Projected node with sanitized body for untrusted authors.
 */
export function projectSyncAuthoredNode(node, summary, signalPath, trustByLogin = null) {
    return projectAuthoredNodeTrust(node, {
        trustByLogin,
        summary,
        path               : signalPath,
        productNameDenylist: aiConfig.issueSync.productNameDenylist
    }).node;
}

/**
 * @summary Checks whether a GitHub item is on the configured containment denylist by number or author.
 *
 * `issueDenylist` and `discussionDenylist` are AiConfig leaves with object defaults, so reads
 * omit defensive fallbacks and let a broken config tree fail loud (no defensive `?.` / `|| {}`).
 * @param {Object} item GitHub item node or partial `{number}` object from a reconciliation path.
 * @param {'issueDenylist'|'discussionDenylist'} denylistKey Leaf key under `aiConfig.issueSync`.
 * @returns {Boolean}
 */
export function isDenylistedItem(item, denylistKey) {
    if (denylistKey !== 'discussionDenylist' && denylistKey !== 'issueDenylist') {
        throw new TypeError(`Unsupported denylistKey: ${denylistKey}`);
    }

    const denylist = denylistKey === 'discussionDenylist'
        ? aiConfig.issueSync.discussionDenylist
        : aiConfig.issueSync.issueDenylist;

    return denylist.numbers.includes(item.number) ||
        denylist.authors.includes(item.author?.login);
}

/**
 * @summary Returns the configured pull-request filename prefix, defaulting to `'pr-'`.
 *
 * `pullFilenamePrefix` is not yet a declared `configBase.mjs` leaf, so this single helper
 * centralizes the legacy `'pr-'` fallback across all pull-syncer call sites.
 * @returns {String} Filename prefix for pull-request Markdown artifacts.
 */
export function getPullFilenamePrefix() {
    return aiConfig.issueSync.pullFilenamePrefix || 'pr-';
}

/**
 * @summary Resolves the configured filename prefix for one corpus content type.
 * @param {'issues'|'pulls'|'discussions'} type Content type segment.
 * @returns {String} Configured filename prefix.
 */
function getFilenamePrefixForType(type) {
    if (type === 'issues')      return aiConfig.issueSync.issueFilenamePrefix;
    if (type === 'discussions') return aiConfig.issueSync.discussionFilenamePrefix;
    if (type === 'pulls')       return getPullFilenamePrefix();

    throw new TypeError(`Unsupported corpus sync type: ${type}`);
}

/**
 * @summary Resolves a closed or merged item's release-date archive bucket.
 * @param {String|null|undefined} closedAt Close or merge ISO timestamp (e.g. `pr.mergedAt || pr.closedAt`).
 * @param {Array<{tagName: String, publishedAt: String}>|null|undefined} releases Sorted historical releases.
 * @returns {String|null} Version bucket, or `null` when no cut release follows `closedAt`.
 */
export function deriveClosedAtVersion(closedAt, releases) {
    if (!closedAt) return null;

    const closed  = new Date(closedAt);
    const release = (releases || []).find(r => new Date(r.publishedAt) > closed);

    if (!release) return null;

    const versionPrefix = aiConfig.issueSync.versionDirectoryPrefix;

    return release.tagName.startsWith(versionPrefix)
        ? release.tagName
        : versionPrefix + release.tagName;
}

/**
 * @summary Resolves an opt-in semver milestone archive bucket without pre-staging uncut releases.
 * @param {Object} item GitHub node or cached metadata entry carrying an optional `milestone.title`.
 * @param {'issues'|'pulls'} corpusSubdir Archive corpus subdirectory checked on disk.
 * @returns {String|null} Existing milestone bucket, or `null` when disabled, invalid, or uncut.
 */
export function deriveMilestoneVersion(item, corpusSubdir) {
    const issueSyncConfig = aiConfig.issueSync;
    const title           = item.milestone?.title;

    if (!issueSyncConfig.routeByMilestone || !title || !semver.valid(semver.clean(title))) {
        return null;
    }

    const candidate = title.startsWith(issueSyncConfig.versionDirectoryPrefix)
        ? title
        : issueSyncConfig.versionDirectoryPrefix + title;
    const archiveDir = path.join(issueSyncConfig.archiveRoot, corpusSubdir, candidate);

    return existsSync(archiveDir) ? candidate : null;
}

/**
 * @summary Computes the `UPDATED_AT`-descending delta-fetch cutoff from persisted cache entries.
 * @param {Object} metadata Sync metadata carrying optional `lastSync`.
 * @param {Object|null|undefined} cachedEntries Cached entry map (`metadata.pulls` or `metadata.discussions`).
 * @returns {Number} High-water timestamp in ms, or `0` for clean-slate / empty-cache runs.
 */
export function computeDeltaSinceCutoff(metadata, cachedEntries) {
    if (metadata.lastSync == null) return 0;

    const dates = Object.values(cachedEntries || {})
        .map(entry => Date.parse(entry.updatedAt))
        .filter(timestamp => !isNaN(timestamp));

    return dates.length === 0 ? 0 : dates.reduce((max, t) => t > max ? t : max, 0);
}

/**
 * @summary Builds the complete on-disk corpus inventory for one content type.
 * @param {'issues'|'pulls'|'discussions'} type Content type segment.
 * @param {String|null} [filePrefix=null] Optional filename prefix override.
 * @returns {Promise<Map<Number, Array<Object>>>} Inventory keyed by GitHub item number.
 */
export function buildSyncInventory(type, filePrefix = null) {
    return buildContentInventory(aiConfig.issueSync, {
        repoSlug  : aiConfig.repo,
        type,
        filePrefix: filePrefix || getFilenamePrefixForType(type)
    });
}

/**
 * @summary Creates a normalized `_index.json` entry derived from an item's written file path.
 * @param {'issues'|'pulls'|'discussions'} type Content type segment.
 * @param {Number} id GitHub item number.
 * @param {String} filePath Absolute file path on disk.
 * @returns {Object} Normalized content index entry.
 */
export function createSyncIndexEntry(type, id, filePath) {
    return createContentIndexEntryFromPath({
        issueSyncConfig: aiConfig.issueSync,
        repoSlug       : aiConfig.repo,
        type,
        id,
        filePath
    });
}

/**
 * @summary Seeds marooned on-disk membership, sorts ordinals numerically, and assembles bucket plans.
 *
 * Seeded from disk AFTER classification and never for an id this run already classified: an open item
 * with a stray archived artifact is corruption, and seeding it would seal a live item away. Both
 * tiers (active and archived) are seeded so every ordinal is computed over complete corpus membership
 * rather than a delta-only fraction. Sets prevent duplicate ids from shifting later chunk ordinals.
 * @param {Iterable<Number>} activeIds Classified active-tier item numbers.
 * @param {Map<String, Iterable<Number>>} buckets Classified archive-tier buckets keyed by version.
 * @param {Map<Number, Array<Object>>|null} [inventory=null] Complete active + archive on-disk inventory.
 * @returns {Map<Number, {version: String|null, itemCount: Number, itemIndex: Number}>}
 */
export function finalizeBucketPlans(activeIds, buckets, inventory = null) {
    const activeSet  = new Set(activeIds);
    const bucketSets = new Map();
    const classified = new Set(activeSet);

    for (const [version, ids] of buckets.entries()) {
        const idSet = new Set(ids);

        bucketSets.set(version, idSet);
        idSet.forEach(id => classified.add(id));
    }

    if (inventory) {
        for (const [id, copies] of inventory) {
            if (classified.has(id)) continue;

            const archived = copies.find(copy => copy.version);

            if (archived) {
                if (!bucketSets.has(archived.version)) bucketSets.set(archived.version, new Set());
                bucketSets.get(archived.version).add(id);
            } else {
                activeSet.add(id);
            }
        }
    }

    const plans       = new Map();
    const assignGroup = (idSet, version) => {
        const sorted = [...idSet].sort((a, b) => a - b);

        sorted.forEach((id, itemIndex) => {
            plans.set(id, {version, itemCount: sorted.length, itemIndex});
        });
    };

    assignGroup(activeSet, null);

    for (const [version, idSet] of bucketSets.entries()) {
        assignGroup(idSet, version);
    }

    return plans;
}

/**
 * @summary Builds the canonical active-tier or chunked archive-tier Markdown path for one synced item.
 * @param {'issues'|'pulls'|'discussions'} type Content type segment.
 * @param {Number} number GitHub item number.
 * @param {Object|null} [plan=null] Precomputed bucket plan (`{version, itemIndex}`).
 * @returns {String} Resolved absolute file path.
 */
export function buildSyncContentPath(type, number, plan = null) {
    const issueSyncConfig = aiConfig.issueSync;
    const pathConfig      = {
        contentRoot  : issueSyncConfig.contentRoot,
        repoSlug     : aiConfig.repo,
        originRoot   : issueSyncConfig.originRoot,
        type,
        filename     : `${getFilenamePrefixForType(type)}${number}.md`,
        itemIndex    : plan?.itemIndex || 0,
        itemsPerChunk: issueSyncConfig.archiveChunkThreshold,
        chunkPrefix  : issueSyncConfig.archiveChunkPrefix
    };

    if (plan?.version) {
        pathConfig.version = plan.version;
    }

    return contentPath(pathConfig);
}

/**
 * @summary Compares an existing `_index.json` row against a freshly derived on-disk entry.
 * @param {Object|undefined} previous Existing index row.
 * @param {Object} entry Recomputed entry from disk.
 * @param {Boolean} compareBucket Whether `bucket` equality is part of the unchanged check.
 * @returns {Boolean}
 */
function indexEntriesMatch(previous, entry, compareBucket) {
    if (!previous) return false;

    const coreMatches =
        previous.path              === entry.path &&
        previous.chunkNumber       === entry.chunkNumber &&
        (previous.version ?? null) === (entry.version ?? null);

    return coreMatches && (!compareBucket || (previous.bucket ?? null) === (entry.bucket ?? null));
}

/**
 * @summary Reads `_index.json` entries belonging to the active repository and one corpus type.
 * @param {'issues'|'pulls'|'discussions'} type Content type segment.
 * @returns {Promise<Array<Object>>}
 */
export async function readRepoTypeIndexEntries(type) {
    return (await readContentIndex(aiConfig.issueSync))
        .filter(entry => entry.repoSlug === aiConfig.repo && entry.type === type);
}

/**
 * @summary Realigns one corpus slice of `_index.json` with the on-disk artifacts.
 *
 * Parameterizes the two verified syncer divergences:
 * - `ambiguousPolicy`: `'preserve-matching'` retains/updates a multi-copy id whose existing row
 *   still matches one of the on-disk copies (`IssueSyncer`), while `'remove-all'` evicts any row
 *   for an ambiguous id pending duplicate repair (`PullRequestSyncer`).
 * - `compareBucket`: includes `bucket` equality in the unchanged check for `IssueSyncer` (`true`)
 *   and compares only `path`/`chunkNumber`/`version` for `PullRequestSyncer` (`false`).
 * @param {Object} options
 * @param {'issues'|'pulls'|'discussions'} options.type Content type segment.
 * @param {String|null} [options.filePrefix=null] Optional filename prefix override.
 * @param {Map<Number, Array<Object>>|null} [options.inventory=null] Pre-built corpus inventory.
 * @param {'preserve-matching'|'remove-all'} [options.ambiguousPolicy='remove-all'] Duplicate-copy policy.
 * @param {Boolean} [options.compareBucket=false] Whether to compare `bucket` coordinates.
 * @param {String} [options.indexLabel] Human-readable singular label for the realignment log line.
 * @param {Function|null} [options.warnAmbiguous=null] Optional callback `(skippedAmbiguous: Number[]) => void`.
 * @returns {Promise<{reindexed: Number, unchanged: Number, removed: Number, skippedAmbiguous: Number[]}>}
 */
export async function reconcileCorpusIndex({
    type,
    filePrefix      = null,
    inventory       = null,
    ambiguousPolicy = 'remove-all',
    compareBucket   = false,
    indexLabel      = type,
    warnAmbiguous   = null
}) {
    if (ambiguousPolicy !== 'preserve-matching' && ambiguousPolicy !== 'remove-all') {
        throw new TypeError(`Unsupported ambiguousPolicy: ${ambiguousPolicy}`);
    }

    const issueSyncConfig = aiConfig.issueSync;
    const contentRoot     = path.resolve(issueSyncConfig.contentRoot);
    const corpus          = inventory || await buildSyncInventory(type, filePrefix);
    const existing        = new Map((await readRepoTypeIndexEntries(type)).map(entry => [Number(entry.id), entry]));

    const upsert           = [],
          remove           = [],
          skippedAmbiguous = [];

    let unchanged = 0;

    for (const [id, copies] of corpus) {
        const previous   = existing.get(id);
        let   targetCopy = copies[0];

        if (copies.length > 1) {
            skippedAmbiguous.push(id);
            targetCopy = ambiguousPolicy === 'preserve-matching' && previous
                ? copies.find(copy => path.relative(contentRoot, copy.absPath) === previous.path)
                : null;

            if (!targetCopy) {
                if (previous) remove.push({repoSlug: aiConfig.repo, type, id});
                continue;
            }
        }

        const entry = createSyncIndexEntry(type, id, targetCopy.absPath);

        if (indexEntriesMatch(previous, entry, compareBucket)) {
            unchanged++;
            continue;
        }

        upsert.push(entry);
    }

    for (const id of existing.keys()) {
        if (!corpus.has(id)) {
            remove.push({repoSlug: aiConfig.repo, type, id});
        }
    }

    if (upsert.length > 0 || remove.length > 0) {
        await updateContentIndex(issueSyncConfig, {upsert, remove});
        logger.info(`🧭 Realigned the ${indexLabel} index with the corpus: ${upsert.length} written, ${remove.length} removed, ${unchanged} already correct.`);
    }

    if (skippedAmbiguous.length > 0 && warnAmbiguous) {
        warnAmbiguous(skippedAmbiguous);
    }

    return {reindexed: upsert.length, unchanged, removed: remove.length, skippedAmbiguous};
}

const SYNC_TYPE_META = Object.freeze({
    issues: Object.freeze({
        label          : 'issue',
        short          : 'Issue',
        archiveLabel   : 'issue',
        errorIdKey     : 'issueNumber',
        reconcileKey   : 'issues',
        denylistKey    : null,
        collisionSuffix: 'leaving both in place rather than renaming over it.'
    }),
    pulls: Object.freeze({
        label          : 'pull request',
        short          : 'PR',
        archiveLabel   : 'PR',
        errorIdKey     : 'prNumber',
        reconcileKey   : 'pullRequests',
        denylistKey    : null,
        collisionSuffix: 'leaving both in place for duplicate repair rather than renaming over it.'
    }),
    discussions: Object.freeze({
        label      : 'discussion',
        short      : 'Discussion',
        errorIdKey : 'discussionNumber',
        denylistKey: 'discussionDenylist'
    })
});

/**
 * @summary Merges cached metadata and fetched GitHub items, assigns buckets, and computes ordinals.
 * @param {Object} options
 * @param {Object|null|undefined} options.cachedEntries Metadata map keyed by numeric item id string.
 * @param {Array<Object>} options.fetchedItems Newly fetched GitHub nodes carrying `number`.
 * @param {Function} options.mapCached `(id: Number, entry: Object) => Object` projecting one cached entry.
 * @param {Function} options.mapFetched `(item: Object, existing: Object|undefined) => Object|null` projecting one fetched node (`null` drops the item).
 * @param {Function} options.resolveVersion `(entry: Object) => String|null` returning the archive bucket or `null` for active tier.
 * @param {Map<Number, Array<Object>>|null} [options.inventory=null] Complete active + archive on-disk inventory.
 * @returns {Map<Number, {version: String|null, itemCount: Number, itemIndex: Number}>}
 */
export function buildBucketPlans({
    cachedEntries,
    fetchedItems,
    mapCached,
    mapFetched,
    resolveVersion,
    inventory = null
}) {
    const combined = new Map();

    for (const [idStr, entry] of Object.entries(cachedEntries || {})) {
        const id = parseInt(idStr, 10);
        combined.set(id, mapCached(id, entry));
    }

    for (const item of fetchedItems) {
        const mapped = mapFetched(item, combined.get(item.number));
        if (mapped === null) combined.delete(item.number);
        else combined.set(item.number, mapped);
    }

    const buckets     = new Map();
    const activeItems = [];

    for (const entry of combined.values()) {
        const version = resolveVersion(entry);

        if (!version) {
            activeItems.push(entry.number);
        } else {
            if (!buckets.has(version)) buckets.set(version, []);
            buckets.get(version).push(entry.number);
        }
    }

    return finalizeBucketPlans(activeItems, buckets, inventory);
}

/**
 * @summary Paginates an `UPDATED_AT`-descending GraphQL connection until exhaustion or delta cutoff.
 * @param {Object} options
 * @param {Number} options.sinceCutoff Epoch ms high-water mark (`0` traverses full history).
 * @param {Function} options.fetchPage `({cursor: String|null, pageSize: Number|null}) => Promise<{nodes: Array<Object>, pageInfo: Object}>`.
 * @param {Number|null} [options.initialPageSize=null] Optional starting page size forwarded to `fetchPage`.
 * @param {Function|null} [options.onPageError=null] `({error: Error, cursor: String|null, pageSize: Number|null}) => Number|null` returning a reduced retry page size or `null` to rethrow.
 * @returns {Promise<Array<Object>>}
 */
export async function paginateDeltaConnection({
    sinceCutoff,
    fetchPage,
    initialPageSize = null,
    onPageError     = null
}) {
    const items       = [];
    let   hasNextPage = true;
    let   cursor      = null;
    let   pageSize    = initialPageSize;

    while (hasNextPage) {
        let connection;

        try {
            connection = await fetchPage({cursor, pageSize});
        } catch (error) {
            const nextPageSize = onPageError?.({error, cursor, pageSize});
            if (nextPageSize == null) throw error;
            pageSize = nextPageSize;
            continue;
        }

        if (connection.nodes.length === 0) break;
        items.push(...connection.nodes);

        if (Date.parse(connection.nodes[connection.nodes.length - 1].updatedAt) < sinceCutoff) break;
        hasNextPage = connection.pageInfo.hasNextPage;
        cursor      = connection.pageInfo.endCursor;
    }

    return items;
}

/**
 * @summary Formats a Markdown `## Comments` section from GitHub comment nodes with content-trust projection.
 * @param {Object} options
 * @param {Array<Object>|null|undefined} options.comments GraphQL comment nodes.
 * @param {Object} options.contentTrust Content-trust summary accumulator mutated in place.
 * @param {Map|Object|null} [options.trustByLogin=null] Optional graph-backed login -> trustTier map.
 * @param {Boolean} [options.includeReplies=false] Whether to render nested depth-1 discussion replies.
 * @param {Boolean} [options.includeAnswerCallout=false] Whether to emit `> [!ANSWER]` for accepted answers.
 * @returns {String} Rendered Markdown section, or `''` when `comments` is empty.
 */
export function formatAuthoredCommentBlocks({
    comments,
    contentTrust,
    trustByLogin         = null,
    includeReplies       = false,
    includeAnswerCallout = false
}) {
    if (!comments?.length) return '';

    let section = '\n\n## Comments\n\n';

    for (const comment of comments) {
        const signal    = `comment:${comment.id || comment.createdAt || 'unknown'}`;
        const projected = projectSyncAuthoredNode(comment, contentTrust, signal, trustByLogin);

        section += `### \`@${comment.author?.login || 'unknown'}\` commented on ${comment.createdAt}\n\n`;
        if (includeAnswerCallout && comment.isAnswer) section += '> [!ANSWER]\n\n';
        section += `${projected.body}\n\n`;

        if (includeReplies && comment.replies?.nodes?.length) {
            for (const reply of comment.replies.nodes) {
                const replyProjected = projectSyncAuthoredNode(
                    reply,
                    contentTrust,
                    `${signal}/reply:${reply.id || reply.createdAt || 'unknown'}`,
                    trustByLogin
                );

                section += `#### Reply depth=1 by \`@${reply.author?.login || 'unknown'}\` on ${reply.createdAt}\n\n`;
                if (includeAnswerCallout && reply.isAnswer) section += '> [!ANSWER]\n\n';
                section += `${replyProjected.body}\n\n`;
            }
        }

        section += '---\n\n';
    }

    return section;
}

/**
 * @summary Writes fetched items when their rendering changed or the destination is missing.
 * Skips unchanged hashes only at existing paths, removes moved old copies and prunes empty directories.
 * @param {Object} options
 * @param {'pulls'|'discussions'} options.type Content type segment.
 * @param {Array<Object>} options.items Fetched GitHub nodes to write (mutated with `contentHash` and `relativeOutputPath`).
 * @param {Object} options.cachedMap Cached metadata entries keyed by item number.
 * @param {Object} options.stats Mutable sync stats carrying `{count: Number, synced: Number[]}`.
 * @param {Function} options.resolveTargetPath `(item: Object) => String|null` returning the destination path or `null` to skip.
 * @param {Function} options.renderItem `(item: Object) => String` rendering the item's Markdown content.
 * @param {Boolean} [options.checkUpdatedAt=false] Whether a cached `updatedAt` mismatch forces a rewrite.
 * @param {Function|null} [options.isOwnedOldPath=null] `(absPath: String, itemNumber: Number) => Boolean` guarding old-copy unlinks.
 * @param {Boolean} [options.shouldPruneArchive=false] Whether archive directories already require pruning.
 * @returns {Promise<void>}
 */
export async function syncDeltaMarkdownItems({
    type,
    items,
    cachedMap,
    stats,
    resolveTargetPath,
    renderItem,
    checkUpdatedAt     = false,
    isOwnedOldPath     = null,
    shouldPruneArchive = false
}) {
    const issueSyncConfig = aiConfig.issueSync;
    const meta            = SYNC_TYPE_META[type];
    let   pruneArchive    = shouldPruneArchive;

    for (const item of items) {
        try {
            const targetPath = resolveTargetPath(item);
            if (!targetPath) continue;

            const content         = renderItem(item);
            const currentHash     = calculateContentHash(content);
            const cached          = cachedMap[item.number];
            const oldPathRelative = cached?.path;
            const oldAbsolutePath = oldPathRelative ? resolveSyncPath(oldPathRelative) : null;
            const needsUpdate     = !cached ||
                (checkUpdatedAt && cached.updatedAt !== item.updatedAt) ||
                oldAbsolutePath !== targetPath;

            if (!needsUpdate && cached.contentHash === currentHash && existsSync(targetPath)) {
                logger.debug(`Skipping ${meta.label} #${item.number}, content unchanged.`);
                item.contentHash        = currentHash;
                item.relativeOutputPath = oldPathRelative;
                continue;
            }

            await fs.mkdir(path.dirname(targetPath), {recursive: true});
            await fs.writeFile(targetPath, content, 'utf-8');

            if (oldAbsolutePath && oldAbsolutePath !== targetPath && (!isOwnedOldPath || isOwnedOldPath(oldAbsolutePath, item.number))) {
                try {
                    await fs.unlink(oldAbsolutePath);
                    pruneArchive = true;
                    logger.debug(`📦 Moved ${meta.short} #${item.number}: ${oldAbsolutePath} → ${targetPath}`);
                } catch (e) { /* File might not exist */ }
            }

            logger.debug(`✅ Synced ${meta.label} #${item.number}`);
            item.contentHash        = currentHash;
            item.relativeOutputPath = relativeSyncPath(targetPath);
            stats.count++;
            stats.synced.push(item.number);
        } catch (e) {
            logger.warn(`⚠️ Could not sync ${meta.label} #${item.number}: ${e.message}`);
        }
    }

    await pruneEmptyDirs(issueSyncConfig[`${type}Dir`]);
    if (pruneArchive) await pruneEmptyDirs(path.join(issueSyncConfig.archiveRoot, type));
}

/**
 * @summary Removes every stale on-disk copy of a corpus item except `targetPath`.
 *
 * Preserves the verified syncer error-polarity split: `strict: true` propagates non-`ENOENT`
 * unlink errors and scrubs unlinked paths from `inventory` in `finally` (`DiscussionSyncer`),
 * while `strict: false` logs a warning and continues (`IssueSyncer`).
 * @param {Object} options
 * @param {Number} options.itemNumber GitHub item number.
 * @param {String|null} options.targetPath Fresh rendering path to retain (`null` evicts all copies).
 * @param {Map<Number, Array<{absPath: String}>>} options.inventory Complete on-disk corpus inventory.
 * @param {String|null} options.oldAbsolutePath Prior metadata path.
 * @param {Function|null} [options.isOwnedPath=null] `(absPath: String) => Boolean` guarding candidate unlinks.
 * @param {Boolean} [options.strict=false] Whether non-`ENOENT` unlink failures throw instead of warning.
 * @param {Boolean} [options.scrubInventory=false] Whether unlinked paths are pruned from `inventory` in `finally`.
 * @param {String} [options.itemLabel='item'] Human-readable singular item label for diagnostics.
 * @returns {Promise<Number>} Count of removed files.
 */
export async function removeOtherCorpusCopies({
    itemNumber,
    targetPath,
    inventory,
    oldAbsolutePath,
    isOwnedPath    = null,
    strict         = false,
    scrubInventory = false,
    itemLabel      = 'item'
}) {
    const candidates = new Set();
    const addPath    = (rawPath, source) => {
        const resolved = path.resolve(rawPath);
        if (!isOwnedPath || isOwnedPath(resolved)) candidates.add(resolved);
        else logger.warn(`⚠️ Skipping non-owned ${source} path ${resolved} for ${itemLabel} #${itemNumber}.`);
    };

    for (const copy of inventory.get(itemNumber) || []) addPath(copy.absPath, 'inventory');
    if (oldAbsolutePath) addPath(oldAbsolutePath, 'stale metadata');
    if (targetPath) candidates.delete(path.resolve(targetPath));

    const unlinked = new Set();
    let   removed  = 0;

    try {
        for (const absPath of candidates) {
            try {
                await fs.unlink(absPath);
                unlinked.add(absPath);
                removed++;
            } catch (e) {
                if (e.code === 'ENOENT') {
                    unlinked.add(absPath);
                    continue;
                }
                if (strict) {
                    throw new Error(
                        `Could not remove cached copy of ${itemLabel} #${itemNumber} at ${absPath}: ${e.message}`,
                        {cause: e}
                    );
                }
                logger.warn(`Could not remove a stale copy of #${itemNumber} at ${absPath}: ${e.message}`);
            }
        }
    } finally {
        if (scrubInventory && unlinked.size > 0 && inventory.has(itemNumber)) {
            const remaining = inventory.get(itemNumber).filter(copy => !unlinked.has(path.resolve(copy.absPath)));
            if (remaining.length > 0) inventory.set(itemNumber, remaining);
            else inventory.delete(itemNumber);
        }
    }

    return removed;
}

/**
 * @summary Verifies that every required named item was refetched by a force-refetch pass.
 * @param {Object} options
 * @param {'issues'|'pulls'|'discussions'} options.type Content type segment.
 * @param {Number[]} options.requiredNumbers Item numbers that must all appear in `refetchedIds`.
 * @param {Number[]} options.refetchedIds Numbers returned as refetched.
 * @throws {Error} When any required item failed to refetch.
 */
export function assertNamedRefetched({type, requiredNumbers, refetchedIds}) {
    const missing = requiredNumbers.filter(number => !refetchedIds.includes(number));
    if (missing.length > 0) {
        throw new Error(`Named ${SYNC_TYPE_META[type].label}s were not refetched: #${missing.join(', #')}`);
    }
}

/**
 * @summary Force-refetches specific GitHub items by number, re-renders them, and records metadata/index updates.
 * @param {Object} options
 * @param {'issues'|'pulls'|'discussions'} options.type Content type segment.
 * @param {Iterable<Number>} options.numbers Item numbers to refetch.
 * @param {Object|null} [options.indexMutations=null] Optional `_index.json` mutation accumulator `{upsert, remove}`.
 * @param {Function} options.fetchItem `(number: Number) => Promise<Object|null>` fetching one item from GitHub.
 * @param {Function|null} [options.hydrateItem=null] `(item: Object) => Promise<void>` exhausting nested connections before render.
 * @param {Function} options.resolveTarget `(item: Object, inventory: Map) => {targetPath: String|null, plan?: Object}` resolving destination path.
 * @param {Function} options.renderItem `(item: Object) => String` rendering the item's Markdown content.
 * @param {Function|null} [options.afterWrite=null] `(number: Number, targetPath: String, inventory: Map) => Promise<void>` post-write cleanup hook.
 * @param {Function} options.recordItem `({item, number, contentHash, targetPath, plan, indexMutations}) => void` persisting metadata and index rows.
 * @returns {Promise<{refetched: Object, errors: Array<Object>}>}
 */
export async function refetchCorpusItemsByNumber({
    type,
    numbers,
    indexMutations = null,
    fetchItem,
    hydrateItem    = null,
    resolveTarget,
    renderItem,
    afterWrite     = null,
    recordItem
}) {
    const meta      = SYNC_TYPE_META[type];
    const cap       = meta.label[0].toUpperCase() + meta.label.slice(1);
    const stats     = {refetched: {count: 0, [type]: []}, errors: []};
    const inventory = await buildSyncInventory(type);

    for (const number of [...numbers]) {
        try {
            const item = await fetchItem(number);

            if (!item) {
                logger.warn(`${cap} #${number} not found on GitHub, skipping refetch`);
                continue;
            }

            if (meta.denylistKey && isDenylistedItem(item, meta.denylistKey)) {
                logger.warn(`🛡️ ${cap} #${number} is denylisted (containment); not refetched.`);
                indexMutations?.remove.push({repoSlug: aiConfig.repo, type, id: number});
                continue;
            }

            if (hydrateItem) await hydrateItem(item);

            const {targetPath, plan} = resolveTarget(item, inventory);

            if (!targetPath) {
                indexMutations?.remove.push({repoSlug: aiConfig.repo, type, id: number});
                continue;
            }

            const content     = renderItem(item);
            const contentHash = calculateContentHash(content);

            await fs.mkdir(path.dirname(targetPath), {recursive: true});
            await fs.writeFile(targetPath, content, 'utf-8');
            if (afterWrite) await afterWrite(number, targetPath, inventory);

            stats.refetched.count++;
            stats.refetched[type].push(number);
            logger.debug(`✅ Refetched ${meta.label} #${number}`);

            recordItem({item, number, contentHash, targetPath, plan, indexMutations});
        } catch (e) {
            logger.error(`Failed to refetch ${meta.label} #${number}: ${e.message}`);
            stats.errors.push({[meta.errorIdKey]: number, error: e.message});
        }
    }

    return stats;
}

/**
 * @summary Moves one closed/merged corpus artifact from active into its archive destination, preserving occupied targets.
 * @param {Object} options
 * @param {'issues'|'pulls'} options.type Content type segment.
 * @param {Number} options.id GitHub item number.
 * @param {String} options.currentPath Current active-directory absolute file path.
 * @param {String} options.correctPath Target archive absolute file path.
 * @param {Object} options.stats Mutable archive stats carrying `{count, collisions, [reconcileKey]}`.
 * @param {Array<Object>} options.indexUpserts Mutable `_index.json` upsert accumulator.
 * @returns {Promise<Boolean>} `true` when the file was moved and queued for re-indexing, `false` on collision or error.
 */
export async function archiveCorpusItem({
    type,
    id,
    currentPath,
    correctPath,
    stats,
    indexUpserts
}) {
    const meta = SYNC_TYPE_META[type];

    // `fs.rename` silently overwrites its destination; leave both files in place on collision.
    if (existsSync(correctPath)) {
        logger.warn(`⚠️ ${meta.short} #${id} already has an artifact at ${correctPath} — ${meta.collisionSuffix}`);
        stats.collisions.push(id);
        return false;
    }

    logger.debug(`📦 Archiving closed ${meta.archiveLabel} #${id}: ${currentPath} → ${correctPath}`);

    try {
        await fs.mkdir(path.dirname(correctPath), {recursive: true});
        await fs.rename(currentPath, correctPath);
        indexUpserts.push(createSyncIndexEntry(type, id, correctPath));
    } catch (e) {
        logger.error(`❌ Failed to archive ${type === 'pulls' ? 'PR ' : ''}#${id}: ${e.message}`);
        return false;
    }

    stats.count++;
    stats[meta.reconcileKey].push(id);

    return true;
}

/**
 * @summary Finalizes an active-to-archive reconciliation pass: flushes `_index.json` upserts loudly, prunes empty active dirs, and logs the summary.
 * @param {Object} options
 * @param {'issues'|'pulls'} options.type Content type segment.
 * @param {String} options.activeDir Active corpus directory to prune after archiving.
 * @param {Object} options.stats Mutable archive stats updated with `indexed`.
 * @param {Array<Object>} options.indexUpserts Batched `_index.json` upserts queued by {@link archiveCorpusItem}.
 * @returns {Promise<Object>} Completed `stats` object.
 */
export async function finishArchivePass({
    type,
    activeDir,
    stats,
    indexUpserts
}) {
    const issueSyncConfig = aiConfig.issueSync;
    const meta            = SYNC_TYPE_META[type];

    // A failed `_index.json` write after files moved must be loud so corpus index drift never goes silent.
    if (indexUpserts.length > 0) {
        try {
            await updateContentIndex(issueSyncConfig, {upsert: indexUpserts});
            stats.indexed = indexUpserts.length;
        } catch (e) {
            logger.error(`❌ Archived ${indexUpserts.length} ${meta.label}(s) but could not update _index.json: ${e.message}`);
            throw e;
        }
    }

    await pruneEmptyDirs(activeDir);
    logger.info(stats.count > 0
        ? `📦 Archived ${stats.count} closed ${meta.label}(s) (${stats.indexed} index entr${stats.indexed === 1 ? 'y' : 'ies'} realigned)`
        : `✓ No closed ${meta.label}s need archiving`);

    return stats;
}
