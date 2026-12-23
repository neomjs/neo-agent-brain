import aiConfig           from '../../../mcp/server/github-workflow/config.mjs';
import Base               from 'neo.mjs/src/core/Base.mjs';
import crypto             from 'crypto';
import fs                 from 'fs/promises';
import logger             from '../../../mcp/server/github-workflow/logger.mjs';
import matter             from 'gray-matter';
import path               from 'path';
import GraphqlService     from '../GraphqlService.mjs';
import ReleaseNotesSyncer from './ReleaseNotesSyncer.mjs';
import {
    FETCH_DISCUSSION_COMMENTS_PAGE,
    FETCH_DISCUSSION_INVENTORY_FOR_RECONCILE,
    FETCH_DISCUSSION_REPLIES_PAGE,
    FETCH_DISCUSSIONS_FOR_SYNC,
    FETCH_SINGLE_DISCUSSION_FOR_SYNC,
    VERIFY_DISCUSSION_ABSENCE
} from '../queries/discussionQueries.mjs';
import contentPath             from '../shared/contentPath.mjs';
import {buildContentInventory} from '../shared/contentInventory.mjs';
import {
    createContentIndexEntry,
    readContentIndex,
    updateContentIndex
} from '../shared/contentIndex.mjs';
import {createContentTrustSummary, projectAuthoredNodeTrust} from '../shared/conversationTrust.mjs';
import {classifyDiscussionRoutingDisposition}                from '../shared/discussionRoutingDisposition.mjs';
import pruneEmptyDirs                                        from '../shared/pruneEmptyDirs.mjs';
import {verifyDiscussionFrontmatter}                         from './verifyFrontmatterIntegrity.mjs';

const conversationPageSizes = Object.freeze({comments: 50, replies: 20});
const inventoryPageSize     = 100;

/**
 * @summary Handles the fetching and local synchronization of GitHub Discussions.
 *
 * This service is responsible for:
 * - Fetching discussions from GitHub via GraphQL.
 * - Generating and updating local Markdown files for each discussion.
 * - Supporting offline context mapping.
 *
 * @class Neo.ai.services.github-workflow.sync.DiscussionSyncer
 * @extends Neo.core.Base
 * @singleton
 */
class DiscussionSyncer extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.github-workflow.sync.DiscussionSyncer'
         * @protected
         */
        className: 'Neo.ai.services.github-workflow.sync.DiscussionSyncer',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * Calculates a SHA-256 hash of the given content for change detection.
     * @param {string} content The content to hash.
     * @returns {string} The hex-encoded hash.
     * @private
     */
    #calculateContentHash(content) {
        return crypto.createHash('sha256').update(content).digest('hex');
    }

    /**
     * @summary Detects GitHub's typed GraphQL resource-budget failure.
     * @param {Error|*} error The strict GraphQL query failure.
     * @returns {Boolean} Whether GitHub classified the failure as resource-limit exhaustion.
     * @private
     */
    #isResourceLimitError(error) {
        return Array.isArray(error?.graphqlErrors) &&
               error.graphqlErrors.some(item => item.type === 'RESOURCE_LIMITS_EXCEEDED');
    }

    /**
     * Resolves a path to an absolute path against the project root.
     * @param {string} p The path to resolve.
     * @returns {string|null} The absolute path.
     * @private
     */
    #resolvePath(p) {
        if (!p) return null;
        if (path.isAbsolute(p)) return p;
        return path.resolve(aiConfig.issueSync.metadataBaseRoot, p);
    }

    /**
     * @summary Verifies that an absolute file path belongs strictly to this repository's discussion corpus and exact number.
     *
     * Guards every unlink site against stale or corrupted metadata rows that point to another
     * discussion, another content kind (e.g. an issue or pull request), another repository origin,
     * or any path outside the active/archived discussion directories.
     * @param {String|null} absPath Candidate absolute file path.
     * @param {Number} discussionNumber Expected GitHub discussion number.
     * @returns {Boolean}
     * @private
     */
    #isOwnedDiscussionCopy(absPath, discussionNumber) {
        if (!absPath || !Number.isInteger(discussionNumber) || discussionNumber < 1) {
            return false;
        }

        const issueSyncConfig  = aiConfig.issueSync;
        const expectedFilename = `${issueSyncConfig.discussionFilenamePrefix}${discussionNumber}.md`;
        const resolved         = path.resolve(absPath);

        if (path.basename(resolved) !== expectedFilename) {
            return false;
        }

        const allowedRoots = [
            issueSyncConfig.discussionsDir ? path.resolve(issueSyncConfig.discussionsDir) : null,
            issueSyncConfig.archiveRoot    ? path.resolve(issueSyncConfig.archiveRoot, 'discussions') : null
        ].filter(Boolean);

        return allowedRoots.some(root => {
            const relative = path.relative(root, resolved);
            return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
        });
    }

    /**
     * @summary Removes every owned copy of a discussion except the rendering just written to `targetPath`.
     *
     * Mirrors `IssueSyncer#removeOtherCopies`: every owned copy in the inventory goes, active or
     * archived, and so does an owned metadata path's file. Non-owned paths (pointing at a neighbor
     * discussion, another content kind, or another repository) are skipped. Non-`ENOENT` unlink
     * failures propagate so callers never retire metadata or index rows while an on-disk copy survives.
     * @param {Number} discussionNumber
     * @param {String|null} targetPath The fresh rendering (or `null` when evicting all copies).
     * @param {Map<Number, Array<{absPath: String}>>} inventory Output of `buildContentInventory`.
     * @param {String|null} oldAbsolutePath The metadata path.
     * @returns {Promise<Number>} The count of removed files.
     * @throws {Error} On any non-`ENOENT` filesystem removal failure.
     * @private
     */
    async #removeOtherCopies(discussionNumber, targetPath, inventory, oldAbsolutePath) {
        const candidates = new Set();

        for (const copy of inventory.get(discussionNumber) || []) {
            const resolved = path.resolve(copy.absPath);

            if (this.#isOwnedDiscussionCopy(resolved, discussionNumber)) {
                candidates.add(resolved);
            } else {
                logger.warn(`⚠️ Skipping non-owned inventory path ${resolved} for discussion #${discussionNumber}.`);
            }
        }

        if (oldAbsolutePath) {
            const resolvedOld = path.resolve(oldAbsolutePath);

            if (this.#isOwnedDiscussionCopy(resolvedOld, discussionNumber)) {
                candidates.add(resolvedOld);
            } else {
                logger.warn(`⚠️ Skipping non-owned stale metadata path ${resolvedOld} for discussion #${discussionNumber}.`);
            }
        }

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

                    throw new Error(
                        `Could not remove cached copy of discussion #${discussionNumber} at ${absPath}: ${e.message}`,
                        {cause: e}
                    );
                }
            }
        } finally {
            if (unlinked.size > 0 && inventory.has(discussionNumber)) {
                const remaining = inventory.get(discussionNumber).filter(copy => !unlinked.has(path.resolve(copy.absPath)));

                if (remaining.length > 0) {
                    inventory.set(discussionNumber, remaining);
                } else {
                    inventory.delete(discussionNumber);
                }
            }
        }

        return removed;
    }

    /**
     * @summary Removes every owned cached surface for one discussion: on-disk copies, inventory entry, metadata row, and index removal.
     *
     * On-disk unlinks execute first and propagate non-`ENOENT` failures before `inventory`,
     * `metadata.discussions`, or `indexRemovals` are mutated, preserving retry state across runs.
     * @param {Number} discussionNumber
     * @param {Object} metadata The sync metadata object (mutated in place).
     * @param {Map<Number, Array<{absPath: String}>>} inventory Complete on-disk corpus inventory (mutated in place).
     * @param {Array<Object>} indexRemovals Accumulator of `{repoSlug, type, id}` removals for `_index.json`.
     * @returns {Promise<Number>} Count of unlinked files.
     * @throws {Error} When any owned on-disk copy fails to unlink with a non-`ENOENT` error.
     * @private
     */
    async #evictCachedDiscussion(discussionNumber, metadata, inventory, indexRemovals) {
        const oldAbsolutePath = this.#resolvePath(metadata.discussions[discussionNumber]?.path);
        const removedFiles    = await this.#removeOtherCopies(discussionNumber, null, inventory, oldAbsolutePath);

        inventory.delete(discussionNumber);
        delete metadata.discussions[discussionNumber];
        indexRemovals.push({repoSlug: aiConfig.repo, type: 'discussions', id: discussionNumber});

        return removedFiles;
    }

    /**
     * @summary Compares a GraphQL error `path` array against an exact field path.
     * @param {*} actual Candidate error path.
     * @param {String[]} expected Exact field path.
     * @returns {Boolean}
     * @private
     */
    #isPathEqual(actual, expected) {
        return Array.isArray(actual) &&
               actual.length === expected.length &&
               expected.every((segment, index) => actual[index] === segment);
    }

    /**
     * @summary Walks every live discussion number and node ID in the repository for deletion reconciliation.
     * @returns {Promise<{complete: Boolean, repositoryId?: String, liveNumbers?: Set<Number>, liveNodeIds?: Map<Number, String>, reason?: String}>}
     * @private
     */
    async #fetchLiveDiscussionInventory() {
        const liveNumbers = new Set();
        const liveNodeIds = new Map();
        const seenCursors = new Set();

        let cursor             = null;
        let expectedTotalCount = null;
        let hasNextPage        = true;
        let repositoryId       = null;

        try {
            while (hasNextPage) {
                const data = await GraphqlService.query(FETCH_DISCUSSION_INVENTORY_FOR_RECONCILE, {
                    owner: aiConfig.owner,
                    repo : aiConfig.repo,
                    limit: inventoryPageSize,
                    cursor
                });

                const repository = data?.repository;

                if (!repository || typeof repository.id !== 'string' || repository.id.length === 0) {
                    return {complete: false, reason: 'repository-unavailable'};
                }

                if (repositoryId === null) {
                    repositoryId = repository.id;
                } else if (repository.id !== repositoryId) {
                    return {complete: false, reason: 'repository-id-mutated'};
                }

                if (repository.hasDiscussionsEnabled !== true) {
                    return {complete: false, reason: 'discussions-disabled'};
                }

                const conn = repository.discussions;

                if (!Array.isArray(conn?.nodes) ||
                    !Number.isInteger(conn?.totalCount) || conn.totalCount < 0 ||
                    typeof conn?.pageInfo?.hasNextPage !== 'boolean') {
                    return {complete: false, reason: 'incomplete-pagination-metadata'};
                }

                if (expectedTotalCount === null) {
                    expectedTotalCount = conn.totalCount;
                } else if (conn.totalCount !== expectedTotalCount) {
                    return {complete: false, reason: 'total-count-mutated'};
                }

                for (const node of conn.nodes) {
                    if (!Number.isInteger(node?.number) || node.number < 1 || liveNumbers.has(node.number)) {
                        return {complete: false, reason: 'invalid-or-duplicate-node'};
                    }
                    liveNumbers.add(node.number);
                    if (typeof node.id === 'string' && node.id.length > 0) {
                        liveNodeIds.set(node.number, node.id);
                    }
                }

                if (liveNumbers.size > expectedTotalCount) {
                    return {complete: false, reason: 'count-mismatch'};
                }

                hasNextPage = conn.pageInfo.hasNextPage;

                if (hasNextPage) {
                    const nextCursor = conn.pageInfo.endCursor;

                    if (typeof nextCursor !== 'string' || nextCursor.length === 0 ||
                        seenCursors.has(nextCursor) || conn.nodes.length === 0) {
                        return {complete: false, reason: 'cursor-stalled'};
                    }

                    seenCursors.add(nextCursor);
                    cursor = nextCursor;
                }
            }
        } catch (error) {
            return {complete: false, reason: error?.message || String(error)};
        }

        if (liveNumbers.size !== expectedTotalCount) {
            return {complete: false, reason: 'count-mismatch'};
        }

        return {complete: true, repositoryId, liveNumbers, liveNodeIds};
    }

    /**
     * @summary Validates explicit GitHub provider `discussion` deletion receipts for one candidate discussion.
     *
     * Accepts native GitHub `discussion` event receipts (`{action, repository: {node_id, full_name},
     * discussion: {number, node_id}}`) without requiring discussion body text. Receipts unambiguously
     * naming another repository (both `repository.node_id` and `repository.full_name` differ) are
     * ignored. Identical duplicate valid receipts match idempotently; absent, malformed, non-`deleted`,
     * repository-mismatched, `node_id`-mismatched, missing-`nodeId`, or conflicting receipts fail closed.
     * @param {Number} discussionNumber Candidate discussion number.
     * @param {String|null} expectedNodeId Persisted GitHub GraphQL Discussion global node ID.
     * @param {String} expectedRepositoryId Repository node ID observed during the live inventory walk.
     * @param {Array<Object>} deletionReceipts Provider deletion event receipts passed into this sync run.
     * @returns {{matched: Boolean, reason: String}}
     * @private
     */
    #matchDeletionReceipt(discussionNumber, expectedNodeId, expectedRepositoryId, deletionReceipts) {
        if (typeof expectedNodeId !== 'string' || expectedNodeId.length === 0) {
            return {matched: false, reason: 'missing-node-id'};
        }

        if (deletionReceipts === undefined || deletionReceipts === null) {
            return {matched: false, reason: 'missing-deletion-receipt'};
        }

        if (!Array.isArray(deletionReceipts)) {
            return {matched: false, reason: 'invalid-deletion-receipts'};
        }

        const expectedFullName = `${aiConfig.owner}/${aiConfig.repo}`.toLowerCase();
        const relevant         = [];

        for (const receipt of deletionReceipts) {
            if (!receipt || typeof receipt !== 'object' || receipt.discussion?.number !== discussionNumber) {
                continue;
            }

            const repoNodeId   = receipt.repository?.node_id;
            const repoFullName = typeof receipt.repository?.full_name === 'string'
                ? receipt.repository.full_name.toLowerCase()
                : null;

            const foreignNodeId   = typeof repoNodeId === 'string' && repoNodeId.length > 0 && repoNodeId !== expectedRepositoryId;
            const foreignFullName = repoFullName !== null && repoFullName.length > 0 && repoFullName !== expectedFullName;

            if (foreignNodeId && foreignFullName) {
                continue;
            }

            relevant.push(receipt);
        }

        if (relevant.length === 0) {
            return {matched: false, reason: 'missing-deletion-receipt'};
        }

        let validCount        = 0;
        let firstRejectReason = null;

        for (const receipt of relevant) {
            const repoNodeId   = receipt.repository?.node_id;
            const repoFullName = typeof receipt.repository?.full_name === 'string'
                ? receipt.repository.full_name.toLowerCase()
                : null;
            const discNodeId = receipt.discussion?.node_id;

            let rejectReason = null;

            if (typeof receipt.action !== 'string' || receipt.action.length === 0) {
                rejectReason = 'malformed-deletion-receipt';
            } else if (receipt.action !== 'deleted') {
                rejectReason = 'non-deletion-receipt';
            } else if (typeof repoNodeId !== 'string' || repoNodeId.length === 0 || repoFullName === null || repoFullName.length === 0) {
                rejectReason = 'malformed-deletion-receipt';
            } else if (repoNodeId !== expectedRepositoryId || repoFullName !== expectedFullName) {
                rejectReason = 'receipt-repository-mismatch';
            } else if (typeof discNodeId !== 'string' || discNodeId.length === 0) {
                rejectReason = 'malformed-deletion-receipt';
            } else if (discNodeId !== expectedNodeId) {
                rejectReason = 'receipt-node-id-mismatch';
            }

            if (rejectReason) {
                firstRejectReason ??= rejectReason;
            } else {
                validCount++;
            }
        }

        if (validCount > 0 && firstRejectReason !== null) {
            return {matched: false, reason: 'conflicting-deletion-receipts'};
        }

        if (validCount === 0) {
            return {matched: false, reason: firstRejectReason};
        }

        return {matched: true, reason: 'verified-deletion-receipt'};
    }

    /**
     * @summary Confirms live absence of one vanished discussion after a verified provider deletion receipt matches.
     *
     * Runs only after `#matchDeletionReceipt` proves an explicit provider `discussion.deleted` event
     * bound to this repository and persisted `nodeId`. Rejects stale or replayed receipts whenever the
     * discussion is still present, occupied by an Issue/PR, visibly transferred across repositories,
     * disabled, or accompanied by unexpected GraphQL errors.
     * @param {Number} discussionNumber Candidate discussion number.
     * @param {String} expectedRepositoryId Repository node ID observed during the live inventory walk.
     * @param {String|null} nodeId Persisted GitHub GraphQL Discussion global node ID.
     * @returns {Promise<{confirmedDeleted: Boolean, reason: String}>}
     * @private
     */
    async #verifyDiscussionDeletion(discussionNumber, expectedRepositoryId, nodeId) {
        if (typeof nodeId !== 'string' || nodeId.length === 0) {
            return {confirmedDeleted: false, reason: 'missing-node-id'};
        }

        let response;

        try {
            response = await GraphqlService.query(
                VERIFY_DISCUSSION_ABSENCE,
                {
                    owner : aiConfig.owner,
                    repo  : aiConfig.repo,
                    number: discussionNumber,
                    nodeId
                },
                {strict: false}
            );
        } catch (error) {
            return {confirmedDeleted: false, reason: error?.message || String(error)};
        }

        const hasPartialEnvelope = Boolean(
            response &&
            Object.prototype.hasOwnProperty.call(response, 'data') &&
            Array.isArray(response.errors)
        );
        const data       = hasPartialEnvelope ? response.data : response;
        const errors     = hasPartialEnvelope ? response.errors : [];
        const repository = data?.repository;

        if (!repository || repository.id !== expectedRepositoryId) {
            return {confirmedDeleted: false, reason: 'repository-unavailable-or-mismatched'};
        }

        if (repository.hasDiscussionsEnabled !== true) {
            return {confirmedDeleted: false, reason: 'discussions-disabled'};
        }

        if (repository.discussion !== null) {
            return {confirmedDeleted: false, reason: 'still-present'};
        }

        if (repository.issueOrPullRequest !== null) {
            return {confirmedDeleted: false, reason: 'occupied-by-issue-or-pr'};
        }

        if (data.node !== null) {
            if (data.node?.__typename === 'Discussion' && data.node?.repository?.id !== expectedRepositoryId) {
                return {confirmedDeleted: false, reason: 'transferred-discussion'};
            }

            return {confirmedDeleted: false, reason: 'node-still-exists'};
        }

        const hasDiscussionNotFound = errors.some(err =>
            err?.type === 'NOT_FOUND' &&
            this.#isPathEqual(err.path, ['repository', 'discussion'])
        );

        const hasNodeNotFound = errors.some(err =>
            err?.type === 'NOT_FOUND' &&
            this.#isPathEqual(err.path, ['node'])
        );

        const hasUnexpectedError = errors.some(err =>
            err?.type !== 'NOT_FOUND' ||
            !(this.#isPathEqual(err.path, ['repository', 'discussion']) ||
              this.#isPathEqual(err.path, ['repository', 'issueOrPullRequest']) ||
              this.#isPathEqual(err.path, ['node']))
        );

        if (!hasDiscussionNotFound || !hasNodeNotFound || hasUnexpectedError) {
            return {
                confirmedDeleted: false,
                reason          : hasUnexpectedError
                    ? 'ambiguous-graphql-error'
                    : (!hasNodeNotFound ? 'missing-node-not-found-proof' : 'missing-not-found-proof')
            };
        }

        return {confirmedDeleted: true, reason: 'confirmed-deleted'};
    }

    /**
     * @summary Reconciles cached discussions (metadata, on-disk inventory, and origin-qualified `_index.json` rows) backed by verified provider deletion receipts.
     * @param {Object} metadata The sync metadata object (mutated in place).
     * @param {Array<Object>} allDiscussions Discussions fetched in this run's delta pass.
     * @param {Map<Number, Array<{absPath: String}>>} inventory Complete on-disk corpus inventory.
     * @param {Array<Object>} indexRemovals Accumulator of `{repoSlug, type, id}` removals for `_index.json`.
     * @param {Number[]} [refetchDiscussions=[]] Discussion numbers scheduled for explicit force-refetch.
     * @param {Number[]} [indexedNumbers=[]] Origin-qualified cached discussion IDs read from `_index.json`.
     * @param {Array<Object>} [deletionReceipts=[]] Verified GitHub `discussion` deletion event receipts.
     * @returns {Promise<{deleted: Number[], removedFiles: Number}>}
     * @private
     */
    async #reconcileDeletedDiscussions(metadata, allDiscussions, inventory, indexRemovals, refetchDiscussions = [], indexedNumbers = [], deletionReceipts = []) {
        const fetchedNumbers = new Set(allDiscussions.map(discussion => discussion.number));
        const refetchSet     = new Set(refetchDiscussions);
        const cachedNumbers  = new Set([
            ...Object.keys(metadata.discussions || {}).map(Number).filter(number => Number.isInteger(number) && number > 0),
            ...inventory.keys(),
            ...indexedNumbers
        ]);

        const unaccountedNumbers = [...cachedNumbers]
            .filter(number => !fetchedNumbers.has(number) && !refetchSet.has(number))
            .sort((a, b) => a - b);

        if (unaccountedNumbers.length === 0) {
            return {deleted: [], removedFiles: 0};
        }

        const hasMissingNodeId = unaccountedNumbers.some(
            number => metadata.discussions[number] && !metadata.discussions[number].nodeId
        );
        const hasReceipts = Array.isArray(deletionReceipts) && deletionReceipts.length > 0;

        if (!hasMissingNodeId && !hasReceipts) {
            if (deletionReceipts !== undefined && deletionReceipts !== null && !Array.isArray(deletionReceipts)) {
                logger.warn(
                    `⚠️ Ignoring invalid deletionReceipts input; preserving ${unaccountedNumbers.length} cached discussion(s).`
                );
            }
            return {deleted: [], removedFiles: 0};
        }

        const liveInventory = await this.#fetchLiveDiscussionInventory();

        if (!liveInventory.complete) {
            logger.warn(
                `⚠️ Skipping discussion deletion reconciliation (${liveInventory.reason}); ` +
                `preserving ${unaccountedNumbers.length} cached discussion(s).`
            );
            return {deleted: [], removedFiles: 0};
        }

        // Self-hydrate persisted `nodeId` for still-live cached discussions from Stage 1's inventory walk.
        for (const [number, liveNodeId] of liveInventory.liveNodeIds.entries()) {
            if (metadata.discussions[number] && !metadata.discussions[number].nodeId) {
                metadata.discussions[number].nodeId = liveNodeId;
            }
        }

        if (!hasReceipts) {
            return {deleted: [], removedFiles: 0};
        }

        const vanishedCandidates = unaccountedNumbers.filter(number => !liveInventory.liveNumbers.has(number));
        const deleted            = [];
        let   removedFiles       = 0;

        for (const number of vanishedCandidates) {
            const nodeId       = metadata.discussions[number]?.nodeId || null;
            const receiptCheck = this.#matchDeletionReceipt(number, nodeId, liveInventory.repositoryId, deletionReceipts);

            if (!receiptCheck.matched) {
                logger.warn(`⚠️ Preserving cached discussion #${number}; no verified deletion receipt (${receiptCheck.reason}).`);
                continue;
            }

            const verdict = await this.#verifyDiscussionDeletion(number, liveInventory.repositoryId, nodeId);

            if (verdict.confirmedDeleted) {
                removedFiles += await this.#evictCachedDiscussion(number, metadata, inventory, indexRemovals);
                deleted.push(number);
            } else {
                logger.warn(`⚠️ Preserving cached discussion #${number}; deletion not confirmed (${verdict.reason}).`);
            }
        }

        return {deleted, removedFiles};
    }

    /**
     * Converts an absolute path to a path relative to the project root.
     * @param {string} p The absolute path.
     * @returns {string|null} The relative path.
     * @private
     */
    #relativePath(p) {
        if (!p) return null;
        return path.relative(aiConfig.issueSync.metadataBaseRoot, p);
    }

    /**
     * @summary Projects one GitHub-authored discussion sync node through content trust policy.
     * @param {Object} node GitHub authored node carrying optional `author.login` and `body`.
     * @param {Object} summary Machine-readable content-trust summary accumulator.
     * @param {String} signalPath Stable path label for sanitizer signal metadata.
     * @returns {Object} Projected node with sanitized body for untrusted authors.
     * @private
     */
    #projectAuthoredNode(node, summary, signalPath, trustByLogin = null) {
        const issueSyncConfig = aiConfig.issueSync;

        return projectAuthoredNodeTrust(node, {
            trustByLogin,
            summary,
            path               : signalPath,
            productNameDenylist: issueSyncConfig.productNameDenylist || []
        }).node;
    }

    /**
     * @summary Pre-computes bucket counts and indices for all discussions based on historical releases.
     * @param {Object} metadata The sync metadata.
     * @param {Array} fetchedDiscussions The delta discussions fetched from GitHub.
     * @param {Map<number, Array<Object>>} [inventory] Complete active + archive corpus membership.
     * @returns {Map<number, {version: string|null, itemCount: number, itemIndex: number}>}
     * @private
     */
    #planBuckets(metadata, fetchedDiscussions = [], inventory = null) {
        const issueSyncConfig = aiConfig.issueSync;
        const combined        = new Map();

        for (const [idStr, discussion] of Object.entries(metadata.discussions || {})) {
            combined.set(parseInt(idStr, 10), {
                number  : parseInt(idStr, 10),
                closed  : discussion.closed,
                closedAt: discussion.closedAt
            });
        }

        for (const discussion of fetchedDiscussions) {
            combined.set(discussion.number, {
                number  : discussion.number,
                closed  : discussion.closed,
                closedAt: discussion.closedAt
            });
        }

        const buckets     = new Map();
        const activeItems = [];

        for (const discussion of combined.values()) {
            let version = null;
            if (discussion.closedAt) {
                const closed  = new Date(discussion.closedAt);
                const release = (ReleaseNotesSyncer.sortedReleases || []).find(r => new Date(r.publishedAt) > closed);
                if (release) {
                    version = release.tagName.startsWith(issueSyncConfig.versionDirectoryPrefix)
                        ? release.tagName
                        : issueSyncConfig.versionDirectoryPrefix + release.tagName;
                }
            }

            // Closed-post-latest-release: no release-version applies yet. Keep in active because
            // archive folders for vN.M.K are created at release cut by publish.mjs, never pre-staged.
            // `#getDiscussionPath` falls back to the active-flat path when archivePlan returns no entry,
            // matching IssueSyncer and PullRequestSyncer.
            if (!discussion.closed || !version) {
                activeItems.push(discussion.number);
                continue;
            }

            if (!buckets.has(version)) {
                buckets.set(version, []);
            }
            buckets.get(version).push(discussion.number);
        }

        // Seed marooned on-disk ids AFTER classification — membership is inherited from the corpus only
        // for ids this run has no live opinion about (the whole marooned backlog), so `itemIndex` is
        // computed over COMPLETE membership, not the metadata+delta fraction that misplaces them. BOTH
        // tiers: an active file is a member of the active collection exactly as an archived file is a
        // member of its bucket; both ordinals are defined over complete membership.
        if (inventory) {
            const classified = new Set(activeItems);

            for (const items of buckets.values()) {
                for (const id of items) classified.add(id);
            }

            for (const [id, copies] of inventory) {
                if (classified.has(id)) continue;

                const archived = copies.find(copy => copy.version);

                if (archived) {
                    if (!buckets.has(archived.version)) buckets.set(archived.version, []);
                    buckets.get(archived.version).push(id);
                } else {
                    activeItems.push(id)
                }
            }
        }

        const plans = new Map();

        activeItems.sort((a, b) => a - b);
        const activeItemCount = activeItems.length;
        activeItems.forEach((id, index) => {
            plans.set(id, {
                version  : null,
                itemCount: activeItemCount,
                itemIndex: index
            });
        });

        for (const [bucketName, items] of buckets.entries()) {
            items.sort((a, b) => a - b);

            items.forEach((id, index) => {
                plans.set(id, {
                    version  : bucketName,
                    itemCount: items.length,
                    itemIndex: index
                });
            });
        }

        return plans;
    }

    /**
     * Determines the correct local file path for a given discussion.
     * @param {object} discussion The GitHub discussion object.
     * @param {Map} planBuckets The precomputed bucket plan.
     * @returns {string} The absolute file path for the discussion's Markdown file.
     * @private
     */
    #getDiscussionPath(discussion, planBuckets) {
        const issueSyncConfig = aiConfig.issueSync;
        const filename        = `${issueSyncConfig.discussionFilenamePrefix}${discussion.number}.md`;
        const contentRoot     = issueSyncConfig.contentRoot;
        const plan            = planBuckets.get(discussion.number);

        const pathConfig = {
            contentRoot,
            repoSlug     : aiConfig.repo,
            originRoot   : issueSyncConfig.originRoot,
            type         : 'discussions',
            filename,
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
     * Containment gate: is this fetched discussion on the sync denylist (by number or author)?
     * Denylisted fetched discussions are excluded from emission/indexing, by the bulk sync and the
     * force-refetch alike. Quarantine of an already-synced copy is driven separately in
     * `syncDiscussions`: by `number` it removes cached copies (file + content-index entry) even when
     * GitHub no longer lists them (the hidden / spam-hammered case); `author` matching is fetch-time
     * only, since `metadata.discussions` persists `number` but not author login. The empty default
     * denylist makes this a no-op. `discussionDenylist` is an AiConfig leaf with an object default, so
     * it is read without a fallback (ADR 0019 [not-ticket-ref: decision record] §3 B3).
     * @param {Object} discussion
     * @returns {Boolean}
     */
    #isDenylisted(discussion) {
        const denylist = aiConfig.issueSync.discussionDenylist;

        return denylist.numbers.includes(discussion.number) ||
               denylist.authors.includes(discussion.author?.login)
    }

    /**
     * @summary Validates the exhaustion metadata required to paginate one GitHub connection safely.
     * @param {Object} connection GraphQL connection carrying nodes, totalCount, and pageInfo.
     * @param {String} label Human-readable connection identity for failures.
     * @returns {void}
     * @throws {Error} When nodes/count/pageInfo are missing or a continuation lacks a cursor.
     * @private
     */
    #validateConversationConnection(connection, label) {
        const valid = Array.isArray(connection?.nodes) &&
            Number.isInteger(connection?.totalCount) &&
            connection.totalCount >= 0 &&
            typeof connection?.pageInfo?.hasNextPage === 'boolean';

        if (!valid) {
            throw new Error(`${label} returned incomplete pagination metadata.`)
        }

        if (connection.pageInfo.hasNextPage &&
            (typeof connection.pageInfo.endCursor !== 'string' || connection.pageInfo.endCursor.length === 0)) {
            throw new Error(`${label} has another page but no continuation cursor.`)
        }
    }

    /**
     * @summary Appends one validated GraphQL continuation page and advances the connection state.
     * @param {Object} connection Accumulated target connection.
     * @param {Object} page Newly fetched continuation page.
     * @param {String} label Human-readable connection identity for failures.
     * @param {String} requestedCursor Cursor used to request this page.
     * @returns {void}
     * @throws {Error} When a non-terminal page repeats its input cursor.
     * @private
     */
    #appendConversationPage(connection, page, label, requestedCursor) {
        this.#validateConversationConnection(page, label);

        if (page.pageInfo.hasNextPage && page.pageInfo.endCursor === requestedCursor) {
            throw new Error(`${label} returned a non-advancing continuation cursor.`)
        }

        connection.nodes.push(...page.nodes);
        connection.totalCount = page.totalCount;
        connection.pageInfo   = {...page.pageInfo}
    }

    /**
     * @summary Exhausts the reply connection for one Discussion comment.
     * @param {Object} comment Discussion comment carrying `paginationId` and its first reply page.
     * @param {Number} discussionNumber Parent Discussion number for diagnostics.
     * @returns {Promise<void>}
     * @throws {Error} When GitHub omits continuation metadata, the parent ID, or a usable page.
     * @private
     */
    async #hydrateCommentReplies(comment, discussionNumber) {
        const
            label   = `Discussion #${discussionNumber} comment replies`,
            replies = comment.replies;

        this.#validateConversationConnection(replies, label);

        while (replies.pageInfo.hasNextPage) {
            if (!comment.paginationId) {
                throw new Error(`${label} requires the parent comment paginationId.`)
            }

            const cursor = replies.pageInfo.endCursor;
            const data   = await GraphqlService.query(FETCH_DISCUSSION_REPLIES_PAGE, {
                commentId : comment.paginationId,
                cursor,
                maxReplies: conversationPageSizes.replies
            });

            this.#appendConversationPage(replies, data.node?.replies, label, cursor)
        }
    }

    /**
     * @summary Exhausts every top-level comment and nested reply page for one Discussion.
     *
     * The bulk and force-refetch entry points both pass through this primitive before rendering, so
     * neither can persist a capped conversation. A malformed/non-advancing connection fails loud
     * instead of turning `conversationComplete: false` into accepted corpus output.
     *
     * @param {Object} discussion Discussion sync node carrying the first nested connection pages.
     * @returns {Promise<void>}
     * @throws {Error} When pagination cannot prove the full conversation was observed.
     * @private
     */
    async #hydrateDiscussionConversation(discussion) {
        const
            comments = discussion.comments,
            label    = `Discussion #${discussion.number} comments`;

        this.#validateConversationConnection(comments, label);

        while (comments.pageInfo.hasNextPage) {
            const cursor = comments.pageInfo.endCursor;
            const data   = await GraphqlService.query(FETCH_DISCUSSION_COMMENTS_PAGE, {
                owner      : aiConfig.owner,
                repo       : aiConfig.repo,
                number     : discussion.number,
                cursor,
                maxComments: conversationPageSizes.comments,
                maxReplies : conversationPageSizes.replies
            });

            this.#appendConversationPage(
                comments,
                data?.repository?.discussion?.comments,
                label,
                cursor
            )
        }

        for (const comment of comments.nodes) {
            await this.#hydrateCommentReplies(comment, discussion.number)
        }

        const completeness = this.#getConversationCompleteness(discussion);

        if (!completeness.conversationComplete) {
            throw new Error(
                `Discussion #${discussion.number} conversation pagination ended incomplete ` +
                `(${completeness.conversationCommentCountObserved}/${completeness.conversationCommentCountTotal} comments, ` +
                `${completeness.conversationReplyCountObserved}/${completeness.conversationReplyCountTotal} replies).`
            )
        }
    }

    /**
     * @summary Projects exhausted GitHub comment/reply connections into explicit mirror-completeness
     * evidence. Missing connection metadata stays unknown rather than being assumed complete.
     * @param {Object} discussion The fetched Discussion sync node.
     * @returns {Object} Stable flat frontmatter fields for the v1 completeness contract.
     * @private
     */
    #getConversationCompleteness(discussion) {
        const
            comments         = discussion.comments,
            commentNodes     = comments?.nodes || [],
            commentsObserved = commentNodes.length,
            commentsTotal    = Number.isInteger(comments?.totalCount) ? comments.totalCount : null;

        let repliesObserved = 0,
            repliesTotal    = 0,
            repliesKnown    = true,
            repliesComplete = true;

        for (const comment of commentNodes) {
            const
                replies  = comment.replies,
                observed = replies?.nodes?.length || 0,
                total    = Number.isInteger(replies?.totalCount) ? replies.totalCount : null;

            repliesObserved += observed;

            if (total === null || typeof replies?.pageInfo?.hasNextPage !== 'boolean') {
                repliesKnown = false
            } else {
                repliesTotal    += total;
                repliesComplete &&= replies.pageInfo.hasNextPage === false && observed === total
            }
        }

        const
            commentsKnown    = commentsTotal !== null && typeof comments?.pageInfo?.hasNextPage === 'boolean',
            commentsComplete = commentsKnown &&
                comments.pageInfo.hasNextPage === false && commentsObserved === commentsTotal,
            complete      = commentsKnown && repliesKnown &&
                commentsComplete && repliesComplete;

        return {
            conversationCompletenessSchemaVersion: 'discussion-conversation-completeness.v1',
            conversationComplete                 : complete,
            conversationCommentCountObserved     : commentsObserved,
            conversationCommentCountTotal        : commentsTotal,
            conversationReplyCountObserved       : repliesObserved,
            conversationReplyCountTotal          : commentsComplete && repliesKnown ? repliesTotal : null
        }
    }

    /**
     * @summary Renders a fetched discussion node to its synced Markdown (frontmatter + body + comments +
     * nested replies), applying the content-trust sanitizer + the frontmatter integrity gate.
     * Extracted from {@link #syncDiscussions} so the single-discussion force-refetch path renders
     * identically (no bulk-sync-vs-refetch drift).
     * @param {Object} discussion The discussion node (with `comments.nodes[].replies.nodes`).
     * @returns {String} The gray-matter-serialized Markdown content.
     * @throws {Error} When the serialized content is missing required frontmatter keys (a frontmatter-contract violation — likely a stale daemon code path).
     */
    #renderDiscussionMarkdown(discussion, {trustByLogin = null} = {}) {
        const contentTrust        = createContentTrustSummary();
        const projectedDiscussion = this.#projectAuthoredNode(discussion, contentTrust, 'body', trustByLogin);
        const conversation        = this.#getConversationCompleteness(discussion);
        const routingDisposition  = classifyDiscussionRoutingDisposition({
            author     : discussion.author?.login,
            authorTrust: projectedDiscussion.authorTrust,
            trustByLogin,
            body       : projectedDiscussion.body,
            closed     : discussion.closed
        });

        const frontmatter = {
            number                         : discussion.number,
            title                          : discussion.title,
            author                         : discussion.author?.login || 'unknown',
            category                       : discussion.category?.name || 'Uncategorized',
            createdAt                      : discussion.createdAt,
            updatedAt                      : discussion.updatedAt,
            closed                         : discussion.closed,
            closedAt                       : discussion.closedAt,
            routingDispositionSchemaVersion: routingDisposition.schemaVersion,
            routingDisposition             : routingDisposition.disposition,
            routingDispositionReason       : routingDisposition.reasonCode,
            routingDispositionEvidence     : routingDisposition.evidence,
            contentTrust,
            ...conversation
        };

        if (!conversation.conversationComplete) {
            throw new Error(`Discussion #${discussion.number} cannot be rendered from an incomplete conversation.`)
        }

        let body = projectedDiscussion.body || '';

        // Build comments structure
        if (discussion.comments && discussion.comments.nodes && discussion.comments.nodes.length > 0) {
            body += '\n\n## Comments\n\n';
            for (const comment of discussion.comments.nodes) {
                const projectedComment = this.#projectAuthoredNode(
                    comment,
                    contentTrust,
                    `comment:${comment.id || comment.createdAt || 'unknown'}`,
                    trustByLogin
                );

                body += `### \`@${comment.author?.login || 'unknown'}\` commented on ${comment.createdAt}\n\n`;
                if (comment.isAnswer) {
                    body += '> [!ANSWER]\n\n';
                }
                body += `${projectedComment.body}\n\n`;

                // Parse replies if any
                if (comment.replies && comment.replies.nodes && comment.replies.nodes.length > 0) {
                    for (const reply of comment.replies.nodes) {
                        const projectedReply = this.#projectAuthoredNode(
                            reply,
                            contentTrust,
                            `comment:${comment.id || comment.createdAt || 'unknown'}/reply:${reply.id || reply.createdAt || 'unknown'}`,
                            trustByLogin
                        );

                        body += `#### Reply depth=1 by \`@${reply.author?.login || 'unknown'}\` on ${reply.createdAt}\n\n`;
                        if (reply.isAnswer) {
                            body += '> [!ANSWER]\n\n';
                        }
                        body += `${projectedReply.body}\n\n`;
                    }
                }
                body += '---\n\n';
            }
        }

        // Gray-matter serialization
        const content = matter.stringify(body, frontmatter);

        // Integrity gate: catches stale daemon code paths that silently drop frontmatter fields.
        const integrity = verifyDiscussionFrontmatter(content);
        if (!integrity.ok) {
            throw new Error(`Discussion #${discussion.number} serialized content missing required frontmatter keys: ${integrity.missing.join(', ')}. Frontmatter contract violation — likely stale MCP daemon code path.`);
        }

        return content;
    }

    /**
     * @summary Fetches discussions from GitHub, reconciles verified provider deletion receipts, and syncs local markdown.
     * @param {object} metadata The sync metadata containing cached records.
     * @param {object} [options]
     * @param {number[]} [options.refetchDiscussions=[]] Discussions to force-refetch in this sync, for local
     * files that drifted from GitHub without an `updatedAt` change. Each one must come back refetched, or
     * the sync throws.
     * @param {Array<Object>} [options.deletionReceipts=[]] Verified GitHub `discussion` deletion event receipts
     * (`{action: 'deleted', repository: {node_id, full_name}, discussion: {number, node_id}}`). Absent,
     * malformed, non-`deleted`, mismatched, conflicting, or stale receipts preserve cached content intact.
     * @param {Map<String, String>|null} [options.trustByLogin=null] Optional author-trust map for content projection.
     * @returns {Promise<object>} Statistics about the operation.
     */
    async syncDiscussions(metadata, {refetchDiscussions = [], deletionReceipts = [], trustByLogin = null} = {}) {
        const issueSyncConfig = aiConfig.issueSync;

        logger.info('💭 Fetching discussions from GitHub via GraphQL...');

        let allDiscussions = [];
        let hasNextPage    = true;
        let cursor         = null;
        let pageSize       = issueSyncConfig.discussionOuterPageSize;

        if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 30) {
            throw new Error('issueSync.discussionOuterPageSize must be an integer between 1 and 30.');
        }

        // Delta cutoff. Mirror the PR/issue delta: the query orders UPDATED_AT DESC and we stop
        // paginating once a batch's oldest discussion predates the cached high-water mark. A
        // clean-slate run (lastSync === null) or an empty cache traverses the full history.
        const cachedDiscDates = Object.values(metadata.discussions || {})
            .map(d => Date.parse(d.updatedAt)).filter(t => !isNaN(t));
        const sinceCutoff = (metadata.lastSync == null || cachedDiscDates.length === 0)
            ? 0
            : cachedDiscDates.reduce((max, t) => t > max ? t : max, 0);

        // Ensure directory exists
        await fs.mkdir(issueSyncConfig.discussionsDir, { recursive: true });

        while (hasNextPage) {
            let data;

            try {
                data = await GraphqlService.query(FETCH_DISCUSSIONS_FOR_SYNC, {
                    owner      : aiConfig.owner,
                    repo       : aiConfig.repo,
                    limit      : pageSize,
                    cursor,
                    maxComments: conversationPageSizes.comments,
                    maxReplies : conversationPageSizes.replies
                });
            } catch (error) {
                if (!this.#isResourceLimitError(error) || pageSize === 1) {
                    throw error;
                }

                const nextPageSize = Math.max(1, Math.floor(pageSize / 2));

                logger.warn(
                    `[DiscussionSyncer] GitHub GraphQL resource limit exceeded; retrying the same ` +
                    `${cursor === null ? 'initial' : 'continuation'} cursor with outer page size ` +
                    `${nextPageSize} (was ${pageSize}).`
                );

                pageSize = nextPageSize;
                continue;
            }

            const discussions = data.repository.discussions;

            if (discussions.nodes.length === 0) {
                break;
            }

            allDiscussions.push(...discussions.nodes);

            // Stop once the oldest discussion in this UPDATED_AT-DESC batch predates the cutoff —
            // everything beyond is already current (re-processed in-window items no-op via content-hash).
            const oldestDisc = discussions.nodes[discussions.nodes.length - 1];
            if (Date.parse(oldestDisc.updatedAt) < sinceCutoff) break;

            hasNextPage = discussions.pageInfo.hasNextPage;
            cursor      = discussions.pageInfo.endCursor;
        }

        const stats = {
            count  : 0,
            synced : [],
            deleted: []
        };

        metadata.discussions ??= {};

        const cachedDiscussions = metadata.discussions;
        const denylistNumbers   = new Set(issueSyncConfig.discussionDenylist.numbers);

        // Containment: exclude denylisted discussions before conversation hydration so blocked items
        // never trigger continuation pages; cached copies, index rows, and metadata rows are evicted
        // together once the on-disk inventory is built below.
        const deniedFetchedNumbers = new Set(
            allDiscussions.filter(discussion => this.#isDenylisted(discussion)).map(discussion => discussion.number)
        );

        if (deniedFetchedNumbers.size > 0) {
            allDiscussions = allDiscussions.filter(discussion => !deniedFetchedNumbers.has(discussion.number));
        }

        for (const discussion of allDiscussions) {
            await this.#hydrateDiscussionConversation(discussion)
        }

        const inventory      = await buildContentInventory(issueSyncConfig, {repoSlug: aiConfig.repo, type: 'discussions', filePrefix: issueSyncConfig.discussionFilenamePrefix});
        let   indexedNumbers = [];

        try {
            const contentIndex = await readContentIndex(issueSyncConfig);
            indexedNumbers = contentIndex
                .filter(entry => entry.repoSlug === aiConfig.repo && entry.type === 'discussions')
                .map(entry => Number(entry.id))
                .filter(number => Number.isInteger(number) && number > 0);
        } catch (error) {
            // Defer root-index failure propagation to `updateContentIndex` below so fetched writes still
            // materialize before the facet fails loudly on an unreadable/malformed `_index.json`.
            logger.warn(`⚠️ Could not pre-read content index for discussion reconciliation: ${error.message}`);
        }
        const cachedDeniedNumbers = new Set([
            ...Object.keys(cachedDiscussions).map(Number),
            ...inventory.keys(),
            ...indexedNumbers
        ].filter(number => denylistNumbers.has(number)));
        const indexRemovals        = [];
        let   shouldPruneEmptyDirs = false;

        for (const number of new Set([...cachedDeniedNumbers, ...deniedFetchedNumbers])) {
            const removedFiles = await this.#evictCachedDiscussion(number, metadata, inventory, indexRemovals);

            if (removedFiles > 0) shouldPruneEmptyDirs = true;
            logger.warn(`🛡️ Discussion #${number} is denylisted (containment); quarantined + excluded from sync.`);
        }

        const reconciled = await this.#reconcileDeletedDiscussions(
            metadata,
            allDiscussions,
            inventory,
            indexRemovals,
            refetchDiscussions,
            indexedNumbers,
            deletionReceipts
        );

        stats.deleted.push(...reconciled.deleted);
        if (reconciled.removedFiles > 0) shouldPruneEmptyDirs = true;

        const planBuckets = this.#planBuckets(metadata, allDiscussions, inventory);

        for (const discussion of allDiscussions) {
            try {
                const targetPath = this.#getDiscussionPath(discussion, planBuckets);
                if (!targetPath) continue;

                const content     = this.#renderDiscussionMarkdown(discussion, {trustByLogin});
                const currentHash = this.#calculateContentHash(content);

                const cachedDiscussion = cachedDiscussions[discussion.number];
                const oldPathRelative  = cachedDiscussion?.path;
                const oldAbsolutePath  = oldPathRelative ? this.#resolvePath(oldPathRelative) : null;

                const needsUpdate = !cachedDiscussion ||
                    oldAbsolutePath !== targetPath;

                // Diff cache
                if (!needsUpdate && cachedDiscussion && cachedDiscussion.contentHash === currentHash) {
                    logger.debug(`Skipping discussion #${discussion.number}, content unchanged.`);

                    // We must still transfer the hash and path to the new run's metadata to persist it
                    discussion.contentHash = currentHash;
                    discussion.relativeOutputPath = oldPathRelative;
                    continue;
                }

                await fs.mkdir(path.dirname(targetPath), { recursive: true });
                await fs.writeFile(targetPath, content, 'utf-8');

                if (oldAbsolutePath && oldAbsolutePath !== targetPath && this.#isOwnedDiscussionCopy(oldAbsolutePath, discussion.number)) {
                    try {
                        await fs.unlink(oldAbsolutePath);
                        shouldPruneEmptyDirs = true;
                        logger.debug(`📦 Moved Discussion #${discussion.number}: ${oldAbsolutePath} → ${targetPath}`);
                    } catch (e) {
                        // File might not exist
                    }
                }

                logger.debug(`✅ Synced discussion #${discussion.number}`);

                discussion.contentHash = currentHash;
                discussion.relativeOutputPath = this.#relativePath(targetPath);

                stats.count++;
                stats.synced.push(discussion.number);
            } catch (e) {
                logger.warn(`⚠️ Could not sync discussion #${discussion.number}: ${e.message}`);
            }
        }

        await pruneEmptyDirs(issueSyncConfig.discussionsDir);
        if (shouldPruneEmptyDirs) {
            await pruneEmptyDirs(path.join(issueSyncConfig.archiveRoot, 'discussions'));
        }

        // Cache for the main orchestrator to merge
        // MERGED into the existing cache, never replaced. `allDiscussions` is only what THIS run
        // fetched, so replacing dropped every entry the delta skipped. That was harmless while the
        // cutoff was stuck at 0 and the fetch was therefore the whole corpus — and it becomes a
        // corpus-churn bug the moment the cutoff works, because an untouched discussion would lose
        // its `path` and `contentHash`, miss the unchanged-content shortcut, and be rewritten on
        // every subsequent run. The two changes are one change: persisting `updatedAt` below without
        // this merge would trade a loud failure for a permanent non-empty generated diff.
        const indexEntries = [];

        allDiscussions.forEach(d => {
            const persistedNodeId = (typeof d.id === 'string' && d.id.length > 0)
                ? d.id
                : metadata.discussions[d.number]?.nodeId;

            metadata.discussions[d.number] = {
                number     : d.number,
                closed     : d.closed,
                closedAt   : d.closedAt,
                contentHash: d.contentHash,
                path       : d.relativeOutputPath,
                // The delta cutoff reads THIS field and nothing else. It was never written here, so
                // `Date.parse(undefined)` produced NaN for every cached entry, the date list came back
                // empty, `sinceCutoff` resolved to 0, and the `UPDATED_AT`-descending early break could
                // never fire — every run re-paged the entire discussion history and paid full GraphQL
                // cost for a corpus that had not changed. The issue syncer has always persisted it;
                // this is the discussion side catching up.
                updatedAt  : d.updatedAt,
                ...(persistedNodeId ? {nodeId: persistedNodeId} : {})
            };

            const plan = planBuckets.get(d.number);

            indexEntries.push(createContentIndexEntry({
                issueSyncConfig,
                repoSlug : aiConfig.repo,
                type     : 'discussions',
                id       : d.number,
                filePath : path.resolve(issueSyncConfig.metadataBaseRoot, d.relativeOutputPath),
                itemIndex: plan ? plan.itemIndex : 0,
                version  : plan?.version || null,
                bucket   : null
            }));
        });

        const indexMutations = {upsert: indexEntries, remove: indexRemovals};

        // Named discussions are refetched whether or not the delta returned them: a named one drifted
        // without an `updatedAt` change, so the delta's cutoff does not reach it.
        if (refetchDiscussions.length > 0) {
            const refetchStats = await this.refetchDiscussionsByNumber(refetchDiscussions, metadata, indexMutations, {trustByLogin});

            stats.count += refetchStats.refetched.count;
            stats.synced.push(...refetchStats.refetched.discussions);

            const missing = refetchDiscussions.filter(number => !refetchStats.refetched.discussions.includes(number));
            if (missing.length > 0) {
                throw new Error(`Named discussions were not refetched: #${missing.join(', #')}`);
            }
        }

        await updateContentIndex(issueSyncConfig, indexMutations);

        for (const number of stats.deleted) {
            logger.info(`🗑️ Discussion #${number} confirmed deleted at GitHub; removed cached copies, index entry, and metadata.`);
        }

        if (stats.count > 0) {
            logger.info(`✨ Interacted and synced ${stats.count} modified discussions to disk.`);
        } else {
            logger.info(`✅ Synced 0 discussions (all up to date).`);
        }

        return stats;
    }

    /**
     * @summary Force-refetches specific discussions from GitHub, bypassing the delta-by-`updatedAt`
     * gate, and re-renders their local Markdown mirrors from current GitHub state.
     *
     * The bulk {@link #syncDiscussions} path is delta-gated and discussion mirrors are pull-only, so a
     * mirror that drifted for a reason that does NOT bump `updatedAt` is never re-pulled. This is the
     * single recovery primitive: it fetches each discussion via {@link FETCH_SINGLE_DISCUSSION_FOR_SYNC},
     * re-renders via {@link #renderDiscussionMarkdown}, writes the file, and mutates the passed
     * `metadata` in place. The caller persists metadata afterwards. Mirrors
     * `PullRequestSyncer#refetchPullsByNumber` / `IssueSyncer#refetchIssuesByNumber`.
     *
     * A denylisted discussion is never written: like a denylisted issue, it is skipped and its index
     * entry removed, so a recovery run cannot publish what the bulk sync quarantines. Any other written
     * rendering is left as the discussion's only active copy (`#removeOtherCopies`).
     *
     * @param {Array<Number>|Set<Number>} numbers The discussion numbers to refetch.
     * @param {Object} metadata The sync metadata object (mutated in place).
     * @param {Object} [indexMutations=null] Optional accumulator for `_index.json` updates.
     * @returns {Promise<{refetched: {count: Number, discussions: Number[]}, errors: Array<{discussionNumber: Number, error: String}>}>}
     */
    async refetchDiscussionsByNumber(numbers, metadata, indexMutations = null, {trustByLogin = null} = {}) {
        const issueSyncConfig = aiConfig.issueSync;
        const stats           = {refetched: {count: 0, discussions: []}, errors: []};
        const list            = [...numbers];

        // Build the complete-membership inventory ONCE for the whole refetch batch — a full corpus scan
        // per discussion would be pathological; every planned ordinal reads the same complete membership.
        const inventory = await buildContentInventory(issueSyncConfig, {repoSlug: aiConfig.repo, type: 'discussions', filePrefix: issueSyncConfig.discussionFilenamePrefix});

        for (const discussionNumber of list) {
            try {
                const data = await GraphqlService.query(
                    FETCH_SINGLE_DISCUSSION_FOR_SYNC,
                    {
                        owner      : aiConfig.owner,
                        repo       : aiConfig.repo,
                        number     : discussionNumber,
                        maxComments: conversationPageSizes.comments,
                        maxReplies : conversationPageSizes.replies
                    },
                    true
                );

                const discussion = data.repository.discussion;
                if (!discussion) {
                    logger.warn(`Discussion #${discussionNumber} not found on GitHub, skipping refetch`);
                    continue;
                }

                if (this.#isDenylisted(discussion)) {
                    logger.warn(`🛡️ Discussion #${discussionNumber} is denylisted (containment); not refetched.`);
                    if (indexMutations) {
                        indexMutations.remove.push({repoSlug: aiConfig.repo, type: 'discussions', id: discussionNumber});
                    }
                    continue;
                }

                await this.#hydrateDiscussionConversation(discussion);

                const planBuckets = this.#planBuckets(metadata, [discussion], inventory);
                const targetPath  = this.#getDiscussionPath(discussion, planBuckets);
                if (!targetPath) {
                    if (indexMutations) {
                        indexMutations.remove.push({repoSlug: aiConfig.repo, type: 'discussions', id: discussionNumber});
                    }
                    continue;
                }

                const content         = this.#renderDiscussionMarkdown(discussion, {trustByLogin});
                const contentHash     = this.#calculateContentHash(content);
                const oldAbsolutePath = this.#resolvePath(metadata.discussions[discussionNumber]?.path);

                await fs.mkdir(path.dirname(targetPath), {recursive: true});
                await fs.writeFile(targetPath, content, 'utf-8');
                await this.#removeOtherCopies(discussionNumber, targetPath, inventory, oldAbsolutePath);

                stats.refetched.count++;
                stats.refetched.discussions.push(discussionNumber);
                logger.debug(`✅ Refetched discussion #${discussionNumber}`);

                // `updatedAt` belongs here too, because this write OVERWRITES the row rather than
                // patching it. The delta cutoff is computed from this field across cached entries, so a
                // recovery pass that omitted it would silently strip the high-water mark from every
                // discussion it repaired — lowering the cutoff, or zeroing it once enough rows lost the
                // field, and re-paging the whole history again. A recovery path that reintroduces the
                // defect it recovered from is worse than no recovery path.
                const persistedNodeId = (typeof discussion.id === 'string' && discussion.id.length > 0)
                    ? discussion.id
                    : metadata.discussions[discussionNumber]?.nodeId;

                metadata.discussions[discussionNumber] = {
                    number   : discussion.number,
                    closed   : discussion.closed,
                    closedAt : discussion.closedAt,
                    contentHash,
                    path     : this.#relativePath(targetPath),
                    updatedAt: discussion.updatedAt,
                    ...(persistedNodeId ? {nodeId: persistedNodeId} : {})
                };

                if (indexMutations) {
                    const plan = planBuckets.get(discussionNumber);
                    indexMutations.upsert.push(createContentIndexEntry({
                        issueSyncConfig,
                        repoSlug : aiConfig.repo,
                        type     : 'discussions',
                        id       : discussionNumber,
                        filePath : this.#resolvePath(this.#relativePath(targetPath)),
                        itemIndex: plan ? plan.itemIndex : 0,
                        version  : plan?.version || null,
                        bucket   : null
                    }));
                }
            } catch (e) {
                logger.error(`Failed to refetch discussion #${discussionNumber}: ${e.message}`);
                stats.errors.push({discussionNumber, error: e.message});
            }
        }

        return stats;
    }
}

export default Neo.setupClass(DiscussionSyncer);
