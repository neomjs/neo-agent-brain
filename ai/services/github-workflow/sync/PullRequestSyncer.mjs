import aiConfig                                                   from '../../../mcp/server/github-workflow/config.mjs';
import Base                                                       from 'neo.mjs/src/core/Base.mjs';
import {writeFileAtomic}                                          from '../../shared/atomicFileWrite.mjs';
import {existsSync}                                               from 'fs';
import fs                                                         from 'fs/promises';
import logger                                                     from '../../../mcp/server/github-workflow/logger.mjs';
import matter                                                     from 'gray-matter';
import path                                                       from 'path';
import GraphqlService                                             from '../GraphqlService.mjs';
import ReleaseNotesSyncer                                         from './ReleaseNotesSyncer.mjs';
import {FETCH_PULL_REQUESTS_FOR_SYNC, FETCH_SINGLE_PULL_FOR_SYNC} from '../queries/pullRequestQueries.mjs';
import {parseContentPath, pathSegmentOptionsFor}                  from '../shared/contentPath.mjs';
import {resolveArchivedLocation, validateContentIntegrity}        from '../shared/contentInventory.mjs';
import {updateContentIndex}                                       from '../shared/contentIndex.mjs';
import {createContentTrustSummary}                                from '../shared/conversationTrust.mjs';
import {declaredIssueNumbers}                                     from '../shared/pullRequestDeclarations.mjs';
import pruneEmptyDirs                                             from '../shared/pruneEmptyDirs.mjs';
import {
    archiveCorpusItem,
    assertNamedRefetched,
    buildBucketPlans,
    buildSyncContentPath,
    buildSyncInventory,
    calculateContentHash,
    computeDeltaSinceCutoff,
    createSyncIndexEntry,
    deriveClosedAtVersion,
    deriveMilestoneVersion,
    finishArchivePass,
    formatAuthoredCommentBlocks,
    getPullFilenamePrefix,
    paginateDeltaConnection,
    projectSyncAuthoredNode,
    reconcileCorpusIndex,
    refetchCorpusItemsByNumber,
    relativeSyncPath,
    resolveSyncPath,
    syncDeltaMarkdownItems
} from './syncCorpusHelpers.mjs';

/**
 * @summary Fetches a single pull request from GitHub GraphQL for recovery refetch or duplicate repair.
 * @param {Number} prNumber GitHub pull request number.
 * @returns {Promise<Object|null>}
 */
async function fetchSinglePull(prNumber) {
    return (await GraphqlService.query(FETCH_SINGLE_PULL_FOR_SYNC, {
        owner      : aiConfig.owner,
        repo       : aiConfig.repo,
        prNumber,
        maxComments: aiConfig.pullRequest.syncMaxComments,
        maxReviews : 20
    }, true)).repository.pullRequest;
}

/**
 * @summary Builds a persisted metadata row for one synced pull request.
 * @param {Object} pr GitHub pull request node.
 * @param {String} contentHash Rendered Markdown SHA-256 digest.
 * @param {String} relativePath Metadata-relative output path.
 * @returns {Object}
 */
function buildPullMetadata(pr, contentHash, relativePath) {
    return {
        number   : pr.number,
        contentHash,
        state    : pr.state,
        updatedAt: pr.updatedAt,
        closedAt : pr.closedAt || null,
        mergedAt : pr.mergedAt || null,
        milestone: pr.milestone?.title || null,
        path     : relativePath
    };
}

/**
 * @summary Handles the fetching and local synchronization of GitHub Pull Requests.
 *
 * This service is responsible for:
 * - Fetching pull requests from GitHub via GraphQL.
 * - Generating and updating local Markdown files for each pull request.
 * - Supporting offline context mapping.
 *
 * @class Neo.ai.services.github-workflow.sync.PullRequestSyncer
 * @extends Neo.core.Base
 * @singleton
 */
class PullRequestSyncer extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.github-workflow.sync.PullRequestSyncer'
         * @protected
         */
        className: 'Neo.ai.services.github-workflow.sync.PullRequestSyncer',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Pre-computes bucket distribution for all pull requests based on historical milestones/releases.
     *
     * The ordinal is defined against COMPLETE bucket membership, and neither input carries it:
     * `metadata.pulls` is rebuilt from each run's delta fetch and `fetchedPullRequests` is that delta.
     * Ranking a PR against the handful of its bucket a delta happens to include does not produce a
     * roughly-right chunk, it produces a confidently wrong one — and the sync then writes there.
     * Passing `inventory` seeds each bucket with the ids already on disk in it, which is the only
     * complete membership that exists, because the files outlive every cache describing them.
     *
     * @param {object} metadata Current sync metadata
     * @param {Array<object>} fetchedPullRequests PRs fetched in the current sync run
     * @param {Map<number, Array<object>>} [inventory] Complete corpus inventory. Omitted, buckets are
     *     ranked against the delta alone — correct only when the delta IS the corpus.
     * @returns {Map<number, {version: string|null, itemCount: number, itemIndex: number}>}
     * @private
     */
    #planBuckets(metadata, fetchedPullRequests = [], inventory = null) {
        return buildBucketPlans({
            cachedEntries: metadata.pulls,
            fetchedItems : fetchedPullRequests,
            inventory,
            mapCached    : (number, pr) => ({
                number,
                state    : pr.state,
                milestone: pr.milestone ? {title: pr.milestone} : null,
                closedAt : pr.closedAt,
                mergedAt : pr.mergedAt
            }),
            mapFetched   : pr => ({
                number   : pr.number,
                state    : pr.state,
                milestone: pr.milestone,
                closedAt : pr.closedAt,
                mergedAt : pr.mergedAt
            }),
            resolveVersion: pr => (pr.state === 'CLOSED' || pr.state === 'MERGED')
                ? (deriveClosedAtVersion(pr.mergedAt || pr.closedAt, ReleaseNotesSyncer.sortedReleases) || deriveMilestoneVersion(pr, 'pulls'))
                : null
        });
    }

    /**
     * Determines the correct local file path for a given pull request based on its state.
     *
     * An already-archived PR keeps the artifact it owns. Archive ordinals are fixed when a bucket is
     * cut, so recomputing one at refresh time answers a different question than the one that placed
     * the file: the planner ranks the PR against the PRs it can currently see, and a delta-sized view
     * of a sealed bucket yields a different chunk. The write then lands beside the existing copy
     * rather than on it, and the two renderings diverge from that moment on. Reusing the occupied
     * location makes a refresh overwrite the file that exists — a second copy becomes unreachable by
     * construction rather than merely unlikely.
     *
     * @param {object} pr The GitHub pull request object.
     * @param {Map<number, object>} planBuckets Precomputed bucket distribution.
     * @param {Map<number, Array<object>>} [inventory] Complete corpus inventory; enables the
     *     preserve-existing rule. Omitted, placement falls back to the plan alone.
     * @returns {string} The absolute file path for the PR's Markdown file.
     * @throws {Error} When the PR already owns more than one archived artifact.
     * @private
     */
    #getPullRequestPath(pr, planBuckets = new Map(), inventory = null) {
        // Terminal only. An OPEN pull request belongs in active regardless of what sits in the
        // archive — an open PR with an archived artifact is itself corruption, and preserving that
        // location would keep a live PR sealed away where the next refresh can never surface it.
        // Mirrors the reconcile's archive-candidate rule.
        const isTerminal = pr.state === 'CLOSED' || pr.state === 'MERGED';

        if (inventory && isTerminal) {
            const archived = resolveArchivedLocation(inventory, pr.number);

            // Two artifacts for one id: the corpus is already corrupt here and nothing on disk says
            // which copy is current. Refuse this PR rather than pick — writing to either would
            // canonicalise a guess and destroy the evidence of the divergence. The per-PR catch in
            // the sync loop turns this into a skip, so one corrupt id cannot wedge the run, and the
            // integrity pass reports it for repair from source.
            if (archived.status === 'ambiguous') {
                throw new Error(
                    `pull request #${pr.number} owns ${archived.copies.length} archived artifacts ` +
                    `(${archived.copies.map(copy => copy.absPath).join(', ')}) — refusing to guess which is current`
                );
            }

            if (archived.status === 'unique') {
                return archived.entry.absPath;
            }
        }

        return buildSyncContentPath('pulls', pr.number, planBuckets.get(pr.number));
    }

    /**
     * @summary Reconcile closed/merged pull-request locations — archive any terminal PR still sitting in
     * the active `pulls/` directory. The sibling of `IssueSyncer.reconcileClosedIssueLocations` that was
     * missing: `SyncService` ran the issue reconcile every sync but had no pull equivalent, so
     * closed/merged PRs accumulated in active `resources/content/pulls/` — the marooning this reconciles.
     * Run every sync, it both archives the existing backlog and keeps pulls archived going
     * forward; it mirrors the issue reconcile's relocate-only, archive-only, never-fetch contract.
     *
     * It scans the active **corpus** (the `pr-*.md` files on disk), NOT the sync metadata: the delta-sync
     * rebuilds `metadata.pulls` from each run's delta fetch, so it is not a full index — the marooned
     * backlog exists only as files. For each terminal (`CLOSED`/`MERGED`) PR file it reads the frontmatter
     * bucketing inputs (`state` / `closedAt` / `mergedAt`), buckets via the same `#planBuckets` the live
     * sync uses, and `fs.rename`s a mis-located file to its archive path (updating the metadata path when
     * an entry exists). It NEVER moves a file back to active (sealed-chunk semantics), NEVER deletes, and
     * NEVER re-fetches from GitHub.
     *
     * A move and its `_index.json` upsert are ONE mutation set. The index is the id→path lookup every
     * reader resolves through, so a rename that does not carry its entry does not relocate a file —
     * it hides it: the artifact is fine, the lookup points at nothing, and no pass complains. Relying
     * on "the next sync rebuilds the index" does not save it either, because that rebuild only covers
     * the PRs in its own delta fetch, and a marooned backlog is precisely the set the delta never
     * names. Entries are derived from the path the file NOW occupies rather than from the plan that
     * chose it — a plan records intent, and intent is what goes stale.
     *
     * @param {object} metadata Sync metadata; a moved PR's `path` is updated in place when cached.
     * @returns {Promise<{count: number, pullRequests: number[], indexed: number, collisions: number[]}>}
     *     Archived count, the PR numbers moved, the number of index entries realigned with them, and
     *     the ids left in place because an artifact already occupied their destination.
     */
    async reconcileClosedPullRequestLocations(metadata) {
        const pullsDir = aiConfig.issueSync.pullsDir;
        const stats    = {count: 0, pullRequests: [], indexed: 0, collisions: []};

        logger.info('🔄 Reconciling closed pull request locations...');

        if (!ReleaseNotesSyncer.sortedReleases?.length) {
            logger.warn('No releases available for pull-request reconciliation, skipping.');
            return stats;
        }

        if (!existsSync(pullsDir)) return stats;

        const inventory = await buildSyncInventory('pulls');
        const relFiles  = (await fs.readdir(pullsDir, {recursive: true}))
            .filter(rel => /(?:^|[\\/])pr-\d+\.md$/.test(rel));
        const scanned = [];

        for (const rel of relFiles) {
            const absPath = path.join(pullsDir, rel);

            try {
                const {data} = matter(await fs.readFile(absPath, 'utf-8'));

                if (data?.number == null) continue;
                scanned.push({
                    absPath,
                    number   : data.number,
                    state    : data.state,
                    closedAt : data.closedAt,
                    mergedAt : data.mergedAt,
                    milestone: data.milestone ? {title: data.milestone} : null
                });
            } catch (e) {
                logger.warn(`Skipping unreadable pull file ${rel}: ${e.message}`);
            }
        }

        const planBuckets  = this.#planBuckets(metadata, scanned, inventory);
        const indexUpserts = [];

        for (const pr of scanned) {
            if (pr.state !== 'CLOSED' && pr.state !== 'MERGED') continue;

            const correctPath = this.#getPullRequestPath({number: pr.number}, planBuckets);

            if (!correctPath || pr.absPath === correctPath || correctPath.startsWith(pullsDir)) continue;

            if (await archiveCorpusItem({
                type       : 'pulls',
                id         : pr.number,
                currentPath: pr.absPath,
                correctPath,
                stats,
                indexUpserts
            })) {
                if (metadata.pulls?.[pr.number]) {
                    metadata.pulls[pr.number].path = relativeSyncPath(correctPath);
                }
            }
        }

        return finishArchivePass({
            type     : 'pulls',
            activeDir: pullsDir,
            stats,
            indexUpserts
        });
    }

    /**
     * @summary Renders a fetched PR node to its synced Markdown (frontmatter + body + comments + reviews),
     * applying the content-trust sanitizer to each authored node. Extracted from {@link #syncPullRequests}
     * so the single-PR force-refetch path renders identically (no drift between bulk-sync and refetch).
     * @param {Object} pr The PR node (with `comments.nodes` / `reviews.nodes`).
     * @returns {String} The gray-matter-serialized Markdown content.
     */
    #renderPullRequestMarkdown(pr, {trustByLogin = null} = {}) {
        const contentTrust = createContentTrustSummary();
        const projectedPr  = projectSyncAuthoredNode(pr, contentTrust, 'body', trustByLogin);

        const frontmatter = {
            number              : pr.number,
            title               : pr.title,
            author              : pr.author?.login || 'unknown',
            state               : pr.state,
            createdAt           : pr.createdAt,
            updatedAt           : pr.updatedAt,
            closedAt            : pr.closedAt,
            mergedAt            : pr.mergedAt,
            head                : pr.headRefName,
            base                : pr.baseRefName,
            url                 : pr.url,
            contentTrust,
            declaredIssueNumbers: declaredIssueNumbers(projectedPr.body || '', {owner: aiConfig.owner, repo: aiConfig.repo})
        };

        let body = (projectedPr.body || '') + formatAuthoredCommentBlocks({
            comments: pr.comments?.nodes,
            contentTrust,
            trustByLogin
        });

        // Build reviews structure
        if (pr.reviews && pr.reviews.nodes && pr.reviews.nodes.length > 0) {
            body += '\n\n## Reviews\n\n';
            for (const review of pr.reviews.nodes) {
                const reviewState = review.state ? ` (${review.state})` : '';
                body += `### \`@${review.author?.login || 'unknown'}\`${reviewState} reviewed on ${review.createdAt}\n\n`;
                if (review.body && review.body.trim().length > 0) {
                    const projectedReview = projectSyncAuthoredNode(
                        review,
                        contentTrust,
                        `review:${review.id || review.createdAt || 'unknown'}`,
                        trustByLogin
                    );

                    body += `${projectedReview.body}\n\n`;
                } else {
                    body += `*No review body provided.*\n\n`;
                }
                body += `---\n\n`;
            }
        }

        // Gray-matter serialization
        return matter.stringify(body, frontmatter);
    }

    /**
     * Fetches pull requests from GitHub and syncs them to local markdown.
     * @param {object} metadata The sync metadata containing cached records.
     * @param {object} [options]
     * @param {number[]} [options.refetchPulls=[]] Pull requests to force-refetch in this sync, for local files
     * that drifted from GitHub without an `updatedAt` change. Each one must come back refetched, or the sync throws.
     * @returns {Promise<object>} Statistics about the operation.
     */
    async syncPullRequests(metadata, {refetchPulls = [], trustByLogin = null} = {}) {
        const issueSyncConfig   = aiConfig.issueSync;
        const pullRequestConfig = aiConfig.pullRequest;

        logger.info('🔄 Fetching pull requests from GitHub via GraphQL...');

        // Delta cutoff. The `pullRequests` connection (unlike `issues`) has no server-side `since`
        // filter, so the query orders UPDATED_AT DESC and we stop paginating once a batch's oldest PR
        // predates the cached high-water mark. A clean-slate run (lastSync === null) or an empty cache
        // traverses the full history. Mirrors the issue delta semantics — the dominant rate-limit win.
        const sinceCutoff = computeDeltaSinceCutoff(metadata, metadata.pulls);

        // Ensure directory exists
        await fs.mkdir(issueSyncConfig.pullsDir, { recursive: true });

        const allPullRequests = await paginateDeltaConnection({
            sinceCutoff,
            fetchPage: async ({cursor}) => (await GraphqlService.query(FETCH_PULL_REQUESTS_FOR_SYNC, {
                owner      : aiConfig.owner,
                repo       : aiConfig.repo,
                limit      : pullRequestConfig.defaults.limit,
                cursor,
                states     : ['OPEN', 'CLOSED', 'MERGED'],
                maxComments: pullRequestConfig.syncMaxComments,
                maxReviews : 20
            })).repository.pullRequests
        });

        const stats       = {count: 0, synced: []};
        const cachedPulls = metadata.pulls || {};
        // The corpus, not the cache: `metadata.pulls` is delta-only, so inventory answers where PR N lives.
        const inventory   = await buildSyncInventory('pulls');
        const planBuckets = this.#planBuckets(metadata, allPullRequests, inventory);

        await syncDeltaMarkdownItems({
            type             : 'pulls',
            items            : allPullRequests,
            cachedMap        : cachedPulls,
            stats,
            resolveTargetPath: pr => this.#getPullRequestPath(pr, planBuckets, inventory),
            renderItem       : pr => this.#renderPullRequestMarkdown(pr, {trustByLogin}),
            checkUpdatedAt   : true
        });

        // Cache for the main orchestrator to merge
        metadata.pulls = {};
        const indexEntries = [];

        allPullRequests.forEach(p => {
            // A PR the loop above refused or failed on has no resolved path. It must drop out of the
            // cache entirely rather than be recorded with an undefined one: absent, the next run
            // re-fetches it; recorded-as-null, the entry claims a location that does not exist and we
            // have written the same class of lie this lane exists to remove. Skipping also keeps one
            // bad id from throwing out here — outside the per-PR catch — and taking the whole run's
            // metadata and index write down with it.
            if (!p.relativeOutputPath) {
                logger.warn(`⚠️ Pull request #${p.number} produced no path — omitted from metadata and index this run.`);
                return;
            }

            metadata.pulls[p.number] = buildPullMetadata(p, p.contentHash, p.relativeOutputPath);

            // From the written path, NOT from the plan. These can now legitimately disagree: an
            // already-archived PR keeps its occupied location while the plan proposes a freshly
            // ranked one, so an entry built from `plan.itemIndex` would carry a chunkNumber that
            // contradicts its own path — an index internally inconsistent with the file it names.
            indexEntries.push(
                createSyncIndexEntry('pulls', p.number, resolveSyncPath(p.relativeOutputPath))
            );
        });

        const indexMutations = {upsert: indexEntries, remove: []};

        // Named pulls are refetched even when the delta returned them: the delta writes on an `updatedAt`
        // change, and a named pull is one whose file drifted without one. They run after the cache rebuild
        // above, which would otherwise drop the rows they write.
        if (refetchPulls.length > 0) {
            const refetchStats = await this.refetchPullsByNumber(refetchPulls, metadata, indexMutations, {trustByLogin});

            stats.count += refetchStats.refetched.count;
            stats.synced.push(...refetchStats.refetched.pulls);
            assertNamedRefetched({
                type           : 'pulls',
                requiredNumbers: refetchPulls,
                refetchedIds   : refetchStats.refetched.pulls
            });
        }

        await updateContentIndex(issueSyncConfig, indexMutations);

        if (stats.count > 0) {
            logger.info(`✨ Synced ${stats.count} modified pull requests to disk.`);
        } else {
            logger.info(`✅ Synced 0 pull requests (all up to date).`);
        }

        return stats;
    }

    /**
     * @summary Restores pull requests owning more than one artifact from canonical GitHub state.
     *
     * A divergent pair cannot be resolved locally. Both files are real renderings of one PR, and when
     * their `updatedAt` stamps agree nothing on disk records which is current: `reconcileActiveChunks`
     * would keep whichever copy sorted first, and the delta sync never rewrites an unchanged item.
     * So neither copy is trusted: GitHub is the source of truth for this corpus, and the artifact is
     * re-derived from it.
     *
     * **Fetch before unlink.** The copies are the only local record of that PR, so deleting first and
     * writing second would turn any network failure into a corpus that is simply missing the PR — a
     * repair that can lose data on a bad connection is not a repair. Nothing is removed until the
     * canonical rendering is in hand.
     *
     * Placement re-plans against a corpus with the removed copies excluded, so the artifact lands on
     * the ordinal the complete ordering chooses rather than beside the wreckage of the old pair.
     *
     * @param {Object} metadata Sync metadata; refreshed for each repaired PR.
     * @param {Object} [indexMutations=null] Optional accumulator for `_index.json` updates. When
     *     omitted, the index realigns on the next {@link reconcilePullRequestIndex} pass.
     * @returns {Promise<{repaired: Number[], removed: Number, failed: Array<{id: Number, reason: String}>}>}
     */
    async repairDuplicateArtifacts(metadata, indexMutations = null, {trustByLogin = null} = {}) {
        const issueSyncConfig = aiConfig.issueSync;
        const inventory       = await buildSyncInventory('pulls');

        const ambiguous = [...inventory.entries()].filter(([, copies]) => copies.length > 1),
              stats     = {repaired: [], removed: 0, failed: []};

        if (ambiguous.length === 0) return stats;

        logger.info(`🔧 Restoring ${ambiguous.length} pull request(s) with duplicate artifacts from GitHub...`);

        for (const [id, copies] of ambiguous) {
            try {
                const pr = await fetchSinglePull(id);

                if (!pr) {
                    // Refuse rather than clean up: a PR absent from GitHub means the duplicate is not
                    // the only thing we misunderstand here, and deleting both copies would destroy
                    // the sole remaining record of it.
                    stats.failed.push({id, reason: 'not found on GitHub — copies left untouched'});
                    continue;
                }

                const content = this.#renderPullRequestMarkdown(pr, {trustByLogin});

                // Plan against membership with THIS id's duplicates excluded — they are about to stop
                // existing, and `#getPullRequestPath` refuses an ambiguous id by design.
                //
                // On a CLONE, because the shared inventory must only ever describe DURABLE state.
                // Deleting from it here would mean a post-fetch failure — mkdir, write, rename, or a
                // crash — leaves the loop holding membership that no longer matches disk: the files
                // survive (that is what the write-failure witness proves) while the map has silently
                // lost a member, so every LATER id in this pass plans its ordinal against a corpus
                // short one PR. A failure must cost this id's repair and nothing else. The blast
                // radius of a soft-failed restore is the id it failed on.
                const planningInventory = new Map(inventory);

                planningInventory.delete(id);

                const planBuckets = this.#planBuckets(metadata, [pr], planningInventory),
                      targetPath  = this.#getPullRequestPath(pr, planBuckets, planningInventory);

                // DURABLE FIRST, then delete. Holding the canonical rendering in memory protects
                // against a failed fetch and nothing else: every step between an unlink and the
                // write can throw — planning, path resolution, mkdir, the write itself — and a crash
                // needs no exception at all. Any of them, with the copies already gone, leaves the
                // corpus missing the PR entirely and the failure logged as a soft skip. "Fetched"
                // is not "durable"; only a file on disk is.
                //
                // Temp + atomic rename so a torn write cannot masquerade as the canonical artifact.
                await writeFileAtomic(targetPath, content);

                // Only now remove the stale copies — and never the one just written, which may BE
                // one of them when the canonical location is a copy's own address.
                for (const copy of copies) {
                    if (path.resolve(copy.absPath) === path.resolve(targetPath)) continue;

                    await fs.unlink(copy.absPath);
                    stats.removed++;
                }

                // Durable now: the artifact is on disk and the rivals are gone, so the shared
                // inventory may finally be told. Replacing the id's entry outright — the copies it
                // listed no longer exist — makes the map match disk exactly at this point, which is
                // the invariant every later id in the loop plans against.
                inventory.set(id, [{
                    absPath    : targetPath,
                    ...parseContentPath({repoSlug: aiConfig.repo, contentRoot: issueSyncConfig.contentRoot, filePath: targetPath, ...pathSegmentOptionsFor(issueSyncConfig)})
                }]);

                metadata.pulls ??= {};
                metadata.pulls[id] = buildPullMetadata(pr, calculateContentHash(content), relativeSyncPath(targetPath));

                if (indexMutations) {
                    indexMutations.upsert.push(createSyncIndexEntry('pulls', id, targetPath));
                }

                stats.repaired.push(id);
            } catch (e) {
                logger.error(`❌ Could not restore duplicate artifacts for PR #${id}: ${e.message}`);
                stats.failed.push({id, reason: e.message});
            }
        }

        await pruneEmptyDirs(path.join(issueSyncConfig.archiveRoot, 'pulls'));

        logger.info(`🔧 Restored ${stats.repaired.length} pull request(s) from GitHub; removed ${stats.removed} duplicate artifact(s).`);

        if (stats.failed.length > 0) {
            logger.warn(`⚠️ ${stats.failed.length} duplicate repair(s) failed and remain divergent: ${stats.failed.map(f => `#${f.id} (${f.reason})`).join(', ')}`);
        }

        return stats;
    }

    /**
     * @summary The terminal integrity verdict over the pull corpus.
     *
     * A thin owner-side wrapper, and deliberately a method rather than a call the orchestrator makes
     * itself. Two reasons, both structural: the orchestrator would otherwise have to know
     * pull-specific facts (the type segment, the filename prefix) that belong to this syncer, and a
     * bare module call is unstubbable — the Stage-2 sequencing specs stub every pull pass, and a
     * verdict they cannot stub reads the real `resources/content` from a unit run.
     *
     * @returns {Promise<Object>} The structured result from `validateContentIntegrity`.
     */
    async verifyCorpusIntegrity() {
        const issueSyncConfig = aiConfig.issueSync;

        return validateContentIntegrity(issueSyncConfig, {
            repoSlug  : aiConfig.repo,
            type      : 'pulls',
            filePrefix: getPullFilenamePrefix()
        });
    }

    /**
     * @summary Realigns `_index.json` with the pull corpus on disk. The repair half of this lane.
     *
     * The index is a PROJECTION of the corpus, so it can always be recomputed from it — and once a
     * pass exists that does, drift is not a state anyone has to migrate out of. Every id owning
     * exactly one artifact gets an entry naming that artifact's actual location.
     *
     * This exists because preventing new drift does not remove old drift, and nothing else would ever
     * have: the thousands of entries already naming pre-move locations point at files that are
     * ALREADY archived, so the relocate pass never touches them again and never re-indexes them.
     * They are unreachable by every mechanism that was expected to heal them. A migration script
     * would clear them once and leave the class alive; the drift was produced by the normal path, so
     * the normal path is what has to be able to remove it. Run every sync, idempotent, cheap when
     * clean — it upserts only entries that actually disagree with disk, so a healthy corpus writes
     * nothing and the generated-content diff stays empty.
     *
     * A projection REMOVES as well as writes. Skipping an ambiguous id is not enough when a row for
     * it already exists: that row names one of two divergent artifacts and thereby blesses it as
     * canonical — the arbitrary choice this lane refuses — and it does so silently, because the path
     * it names is real and resolves. The same holds for an id whose artifact is gone entirely: the
     * row survives as a lookup into nothing. "Exactly one artifact, or no row" is the contract; an
     * index that only ever grows is a cache, not a projection.
     *
     * @param {Map<number, Array<object>>} [inventory] Pre-built corpus inventory; scanned when omitted.
     * @returns {Promise<{reindexed: Number, unchanged: Number, removed: Number, skippedAmbiguous: Number[]}>}
     */
    async reconcilePullRequestIndex(inventory = null) {
        return reconcileCorpusIndex({
            type           : 'pulls',
            inventory,
            ambiguousPolicy: 'remove-all',
            compareBucket  : false,
            indexLabel     : 'pull',
            warnAmbiguous  : skippedAmbiguous => {
                logger.warn(`⚠️ ${skippedAmbiguous.length} pull request(s) own more than one artifact and are unindexed pending repair: ${skippedAmbiguous.join(', ')}`);
            }
        });
    }

    /**
     * @summary Force-refetches specific pull requests from GitHub, bypassing the delta-by-`updatedAt`
     * gate, and re-renders their local Markdown mirrors from current GitHub state.
     *
     * The bulk {@link #syncPullRequests} path is delta-gated (it stops paginating past the cached
     * high-water mark) and PR mirrors are pull-only, so a mirror that drifted for a reason that does
     * NOT bump `updatedAt` (e.g. an upstream body edit on an already-synced closed PR) is never
     * re-pulled. This is the single recovery primitive: it fetches each PR via
     * {@link FETCH_SINGLE_PULL_FOR_SYNC}, re-renders via {@link #renderPullRequestMarkdown}, writes the
     * file, and mutates the passed `metadata` in place. The caller persists metadata afterwards.
     * Mirrors `IssueSyncer#refetchIssuesByNumber`.
     *
     * Placement is resolved against the complete corpus, not against the refetch list. This path is
     * the narrowest view in the syncer — one PR — so ranking a bucket from it produced the most
     * confidently wrong ordinal available, and the write landed beside the artifact it was sent to
     * repair. A recovery primitive that manufactures the drift it exists to remove is worse than no
     * recovery primitive, because it is invoked precisely when the corpus is already suspect.
     *
     * @param {Array<Number>|Set<Number>} numbers The pull-request numbers to refetch.
     * @param {Object} metadata The sync metadata object (mutated in place).
     * @param {Object} [indexMutations=null] Optional accumulator for `_index.json` updates.
     * @returns {Promise<{refetched: {count: Number, pulls: Number[]}, errors: Array<{prNumber: Number, error: String}>}>}
     */
    async refetchPullsByNumber(numbers, metadata, indexMutations = null, {trustByLogin = null} = {}) {
        return refetchCorpusItemsByNumber({
            type         : 'pulls',
            numbers,
            indexMutations,
            fetchItem    : fetchSinglePull,
            resolveTarget: (pr, inventory) => ({
                targetPath: this.#getPullRequestPath(pr, this.#planBuckets(metadata, [pr], inventory), inventory)
            }),
            renderItem: pr => this.#renderPullRequestMarkdown(pr, {trustByLogin}),
            recordItem: ({item, number, contentHash, targetPath, indexMutations: mutations}) => {
                metadata.pulls[number] = buildPullMetadata(item, contentHash, relativeSyncPath(targetPath));
                mutations?.upsert.push(createSyncIndexEntry('pulls', number, resolveSyncPath(relativeSyncPath(targetPath))));
            }
        });
    }
}

export default Neo.setupClass(PullRequestSyncer);
