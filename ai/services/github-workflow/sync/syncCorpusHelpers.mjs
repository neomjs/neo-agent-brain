import crypto                                                                  from 'crypto';
import {existsSync}                                                            from 'fs';
import path                                                                    from 'path';
import semver                                                                  from 'semver';
import aiConfig                                                                from '../../../mcp/server/github-workflow/config.mjs';
import logger                                                                  from '../../../mcp/server/github-workflow/logger.mjs';
import {createContentIndexEntryFromPath, readContentIndex, updateContentIndex} from '../shared/contentIndex.mjs';
import {buildContentInventory}                                                 from '../shared/contentInventory.mjs';
import contentPath                                                             from '../shared/contentPath.mjs';
import {projectAuthoredNodeTrust}                                              from '../shared/conversationTrust.mjs';

/**
 * @module ai/services/github-workflow/sync/syncCorpusHelpers
 * @summary Shared pure and AiConfig-reading helpers for GitHub content corpus syncers
 * (`IssueSyncer`, `PullRequestSyncer`, `DiscussionSyncer`).
 *
 * Centralizes content hashing, metadata-relative path resolution, content-trust projection,
 * containment denylist checks, release/milestone archive-bucket derivation, complete-membership
 * bucket-plan finalization, canonical content-path construction, and corpus-to-`_index.json`
 * reconciliation. Every config read resolves directly from `aiConfig` at invocation time so the
 * reactive Provider SSOT stays live across snapshot overrides and config reloads
 * (see `learn/agentos/decisions/0019-aiconfig-reactive-provider-ssot.md`).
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
 * @param {Function|null} [options.warnAmbiguous=null] Optional callback invoked with `skippedAmbiguous`.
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
    const existing        = new Map(
        (await readContentIndex(issueSyncConfig))
            .filter(entry => entry.repoSlug === aiConfig.repo && entry.type === type)
            .map(entry => [Number(entry.id), entry])
    );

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
