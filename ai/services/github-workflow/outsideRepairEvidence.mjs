import {disclosedFamiliesOf} from '../graph/disclosedModelFamilies.mjs';
import {
    collectAssistancePushRecords,
    isGitHubWebFlow,
    lowerOid,
    nonOpenerCommitActors,
    normalizeCommitActor
} from '../graph/outsideCommitRepair.mjs';

/**
 * @module ai/services/github-workflow/outsideRepairEvidence
 * @summary Extracts complete PR commit records from GraphQL responses and enriches ONLY non-opener
 * commits on outside PRs with GitHub REST diff and base-ancestry evidence for fail-closed repair
 * classification. Ordinary untouched outside PRs pay zero REST calls.
 */

const
    MEMBER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']),
    REST_FILES_LIMIT    = 300,
    MAX_COMMENT_PAGES   = 10;

const filePathsOf = files => new Set(
    files.flatMap(file => [file?.filename, file?.previous_filename].filter(name => typeof name === 'string' && name.length > 0))
);

/**
 * @summary Resolves a GraphQL commit's committer actor, accepting GitHub's verified `web-flow`
 * signature fallback ONLY when `committer.user` is `null` on a `GitHub <noreply@github.com>` commit
 * signed with a `VALID` `web-flow` (`19864447`) User signature. Every other unlinked committer fails closed.
 * @param {Object} commit
 * @returns {Object}
 * @private
 */
function resolveGraphqlCommitterActor(commit) {
    const committer = commit.committer;
    if (committer?.user !== undefined) {
        if (committer.user !== null) return normalizeCommitActor(committer.user);
        if (committer.name === 'GitHub' && typeof committer.email === 'string' &&
            committer.email.toLowerCase() === 'noreply@github.com' &&
            commit.signature?.isValid === true && commit.signature?.state === 'VALID') {
            const signer = normalizeCommitActor(commit.signature.signer);
            if (signer.__typename === 'User' && signer.databaseId !== null && isGitHubWebFlow(signer)) {
                return signer;
            }
        }
        return normalizeCommitActor(null);
    }
    return normalizeCommitActor(committer);
}

/**
 * @summary Normalizes one GraphQL PullRequestCommit node into the shared pure commit shape.
 * @param {Object|null} node
 * @param {Object} [options]
 * @param {Boolean} [options.includeMessage=false]
 * @returns {Object|null}
 */
export function normalizeGraphqlCommitNode(node, {includeMessage = false} = {}) {
    const commit = node?.commit ?? node;
    if (!commit || typeof commit !== 'object') return null;

    const
        parentsConn = commit.parents,
        parentOids  = (Array.isArray(parentsConn?.nodes) ? parentsConn.nodes : []).map(p => lowerOid(p?.oid)).filter(Boolean),
        authorActor = commit.author?.user !== undefined ? commit.author.user : commit.author;

    return {
        author       : normalizeCommitActor(authorActor),
        authoredDate : typeof commit.authoredDate === 'string' ? commit.authoredDate : null,
        committedDate: typeof commit.committedDate === 'string' ? commit.committedDate : null,
        committer    : Object.hasOwn(commit, 'committer') ? resolveGraphqlCommitterActor(commit) : null,
        ...(commit.diffEvidence ? {diffEvidence: commit.diffEvidence} : {}),
        ...(includeMessage ? {message: typeof commit.message === 'string' ? commit.message : null} : {}),
        oid    : lowerOid(commit.oid),
        parents: {
            oids      : parentOids,
            totalCount: Number.isSafeInteger(parentsConn?.totalCount) ? parentsConn.totalCount : null
        }
    };
}

/**
 * @summary Extracts `{commits, commitsComplete, commitsTotalCount}` from a GraphQL PR connection
 * (`commitMessages` or `commits`), preserving truncation and count mismatches honestly.
 * @param {Object|null|undefined} connection
 * @param {Object} [options]
 * @param {Boolean} [options.includeMessage=false]
 * @returns {{commits: Object[]|null, commitsComplete: Boolean, commitsTotalCount: Number|null}}
 */
export function extractPullRequestCommits(connection, {includeMessage = false} = {}) {
    if (!connection || !Array.isArray(connection.nodes)) {
        return {commits: null, commitsComplete: false, commitsTotalCount: null};
    }
    const
        commitsTotalCount = Number.isSafeInteger(connection.totalCount) ? connection.totalCount : null,
        commits           = connection.nodes.map(node => normalizeGraphqlCommitNode(node, {includeMessage})).filter(Boolean),
        commitsComplete   = connection.pageInfo?.hasNextPage === false &&
            commits.length === connection.nodes.length &&
            (commitsTotalCount === null || commitsTotalCount === commits.length);

    return {commits, commitsComplete, commitsTotalCount};
}

/**
 * @summary Requires the complete queried disclosure population, never a missing array masquerading as empty.
 * @param {Object|null|undefined} pr
 * @returns {Boolean}
 */
export function hasCompleteReviewDisclosures(pr) {
    return typeof pr?.body === 'string' && Array.isArray(pr.commitMessages?.nodes) &&
        pr.commitMessages.pageInfo?.hasNextPage === false &&
        pr.commitMessages.nodes.every(node => typeof node?.commit?.message === 'string');
}

/**
 * @summary Extracts commit records, commit-disclosure completeness, disclosed model families, and
 * verified assistance push receipts (plus truncation status) from a PR GraphQL snapshot.
 * @param {Object} pullRequest
 * @param {Array<Object>} [commentsNodes]
 * @param {Object} [options]
 * @param {Boolean} [options.includeMessages=true]
 * @returns {Object}
 */
export function extractOutsideSnapshotEvidence(pullRequest, commentsNodes = pullRequest?.comments?.nodes ?? [], {includeMessages = true} = {}) {
    const
        commitExtraction = extractPullRequestCommits(pullRequest?.commitMessages),
        commitMessages   = (pullRequest?.commitMessages?.nodes || []).map(node => node?.commit?.message);

    return {
        assistanceReceipts         : collectAssistancePushRecords(commentsNodes || []),
        assistanceReceiptsTruncated: pullRequest?.comments?.pageInfo?.hasPreviousPage === true,
        authorDisclosedFamilies    : disclosedFamiliesOf({body: pullRequest?.body ?? '', commitMessages}),
        authorDisclosureTruncated  : !hasCompleteReviewDisclosures(pullRequest),
        ...(includeMessages ? {commitMessages} : {}),
        commitRecords    : commitExtraction.commits,
        commitsComplete  : commitExtraction.commitsComplete,
        commitsTotalCount: commitExtraction.commitsTotalCount
    };
}

/**
 * @summary Checks whether a commit has any non-opener author or non-`web-flow` committer requiring
 * REST diff evidence for classification.
 * @param {Object} commit
 * @param {Object} opener Normalized opener actor.
 * @param {'admitted'|'legacy'} [mode='admitted']
 * @returns {Boolean}
 */
export function commitHasNonOpenerActor(commit, opener, mode = 'admitted') {
    return nonOpenerCommitActors(commit, opener, {mode}).actors.length > 0;
}

async function enrichMergeCommit(commit, {owner, repo, baseRefOid, rest}) {
    const [p1, p2]           = commit.parents.oids;
    let   baseParentVerified = false;
    const mergeFail          = code => ({complete: true, merge: {baseParentVerified, code, filesComplete: false}});

    try {
        if (lowerOid(baseRefOid)) {
            const baseCompare = await rest(`/repos/${owner}/${repo}/compare/${baseRefOid}...${p2}`);
            baseParentVerified = baseCompare?.status === 'behind' || baseCompare?.status === 'identical';
        }

        const mergeCompare = await rest(`/repos/${owner}/${repo}/compare/${p1}...${commit.oid}`);
        if (!Array.isArray(mergeCompare?.files)) return {code: 'repair-merge-compare-unreadable', complete: false};
        if (mergeCompare.files.length >= REST_FILES_LIMIT) return mergeFail('repair-merge-diff-truncated');

        const parentCompare = await rest(`/repos/${owner}/${repo}/compare/${p1}...${p2}`);
        const mergeBase     = lowerOid(parentCompare?.merge_base_commit?.sha);
        if (!mergeBase) return mergeFail('repair-merge-base-unreadable');

        const [branchCompare, baseDiffCompare] = await Promise.all([
            rest(`/repos/${owner}/${repo}/compare/${mergeBase}...${p1}`),
            rest(`/repos/${owner}/${repo}/compare/${mergeBase}...${p2}`)
        ]);
        if (!Array.isArray(branchCompare?.files) || !Array.isArray(baseDiffCompare?.files)) return mergeFail('repair-merge-ancestry-unreadable');
        if (branchCompare.files.length >= REST_FILES_LIMIT || baseDiffCompare.files.length >= REST_FILES_LIMIT) return mergeFail('repair-merge-diff-truncated');

        const
            branchFiles               = filePathsOf(branchCompare.files),
            baseFiles                 = filePathsOf(baseDiffCompare.files),
            mergeFiles                = filePathsOf(mergeCompare.files),
            disjointFromBranchChanges = [...baseFiles].every(f => !branchFiles.has(f)) && [...mergeFiles].every(f => !branchFiles.has(f)),
            matchesBaseDeltaExactly   = mergeFiles.size === baseFiles.size && [...baseFiles].every(f => mergeFiles.has(f));

        let everyChangedFileMatchesBaseParent = mergeCompare.files.length === 0, filesComplete = true;
        if (mergeCompare.files.length > 0) {
            const p2Tree = await rest(`/repos/${owner}/${repo}/git/trees/${p2}?recursive=1`);
            if (!Array.isArray(p2Tree?.tree) || p2Tree.truncated === true) {
                filesComplete = false;
            } else {
                const p2Blobs = new Map(
                    p2Tree.tree.filter(e => e?.type === 'blob' && typeof e.path === 'string' && typeof e.sha === 'string').map(e => [e.path, e.sha])
                );
                everyChangedFileMatchesBaseParent = mergeCompare.files.every(file =>
                    typeof file?.filename === 'string' && (file.status === 'removed'
                        ? !p2Blobs.has(file.filename)
                        : typeof file.sha === 'string' && p2Blobs.get(file.filename) === file.sha)
                );
            }
        }

        return {
            complete: true,
            merge   : {
                baseParentVerified,
                code: filesComplete ? null : 'repair-merge-tree-truncated',
                disjointFromBranchChanges,
                everyChangedFileMatchesBaseParent,
                filesComplete,
                matchesBaseDeltaExactly
            }
        };
    } catch {
        return {code: 'repair-diff-fetch-failed', complete: false};
    }
}

async function enrichSingleCommit(commit, {owner, repo, rest}) {
    try {
        const detail = await rest(`/repos/${owner}/${repo}/commits/${commit.oid}`);
        if (!Array.isArray(detail?.files)) return {code: 'repair-commit-detail-unreadable', complete: false};
        return {
            complete     : true,
            filesComplete: detail.files.length < REST_FILES_LIMIT,
            files        : detail.files.map(file => ({
                filename      : typeof file?.filename === 'string' ? file.filename : null,
                patch         : typeof file?.patch === 'string' ? file.patch : null,
                patchTruncated: !file?.patch && Number(file?.changes) > 0,
                status        : typeof file?.status === 'string' ? file.status : null
            }))
        };
    } catch {
        return {code: 'repair-diff-fetch-failed', complete: false};
    }
}

/**
 * @summary Enriches non-opener commits on an outside PR with GitHub REST diff and base-ancestry
 * evidence. Commits already carrying `diffEvidence` or authored solely by the opener incur zero
 * REST calls. Any REST error or API truncation marks `diffEvidence.complete = false` (fail-closed).
 * @param {Object} options
 * @returns {Promise<Array<Object>|null>}
 */
export async function enrichOutsideCommitsWithDiffEvidence({owner, repo, baseRefOid = null, commits, opener, rest, mode = 'admitted'} = {}) {
    if (!Array.isArray(commits) || commits.length === 0) return commits ?? null;

    const result = [];
    for (const commit of commits) {
        if (commit?.diffEvidence || !commitHasNonOpenerActor(commit, opener, mode)) {
            result.push(commit);
            continue;
        }
        if (typeof rest !== 'function' || !owner || !repo || !commit?.oid) {
            result.push({...commit, diffEvidence: {code: 'repair-diff-transport-unavailable', complete: false}});
            continue;
        }
        const isTwoParentMerge = commit.parents?.totalCount === 2 && commit.parents?.oids?.length === 2;
        const diffEvidence     = isTwoParentMerge
            ? await enrichMergeCommit(commit, {owner, repo, baseRefOid, rest})
            : await enrichSingleCommit(commit, {owner, repo, rest});
        result.push({...commit, diffEvidence});
    }

    return result;
}

/**
 * @summary Enriches outside PR commits only when the PR is non-member and commit pagination is complete.
 * @param {Object} options
 * @returns {Promise<Array<Object>|null>}
 */
export async function enrichPullRequestOutsideCommits({
    authorAssociation = null,
    baseRefOid = null,
    commits,
    commitsComplete = false,
    opener,
    owner,
    repo,
    rest,
    mode = 'admitted'
} = {}) {
    if (MEMBER_ASSOCIATIONS.has(authorAssociation) || !commitsComplete) return commits ?? null;
    return enrichOutsideCommitsWithDiffEvidence({baseRefOid, commits, mode, opener, owner, repo, rest});
}

/**
 * @summary Normalizes one GitHub REST issue comment into the GraphQL comment shape expected by
 * {@link collectAssistancePushRecords}.
 * @param {Object} comment
 * @returns {Object}
 * @private
 */
function normalizeRestIssueComment(comment) {
    return {
        author: {
            __typename: comment?.user?.type === 'Bot' ? 'Bot' : 'User',
            databaseId: comment?.user?.id ?? null,
            login     : comment?.user?.login ?? null
        },
        authorAssociation: comment?.author_association ?? null,
        body             : comment?.body ?? '',
        createdAt        : comment?.created_at ?? null,
        id               : comment?.node_id ?? null,
        updatedAt        : comment?.updated_at ?? null,
        url              : comment?.html_url ?? null
    };
}

/**
 * @summary Lazily share one bounded, complete PR thread between independent evidence readers.
 * A truncated prefix cannot establish the latest decision. No comment body enters the snapshot.
 * @param {Object} options GitHub REST reader and PR identity.
 * @returns {Function} Read raw REST comments or null on an incomplete read.
 */
export function outsideCommentReader({rest, owner, repo, number}) {
    let pending;

    /** @summary Stop at the same page ceiling used for assistance evidence. */
    async function read() {
        if (typeof rest !== 'function' || !owner || !repo || !Number.isSafeInteger(number) || number < 1) return null;
        const comments = [];
        for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
            const items = await rest(`/repos/${owner}/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
            if (!Array.isArray(items)) return null;
            comments.push(...items);
            if (items.length < 100) return comments
        }
        return null
    }

    return () => pending ??= read().catch(() => null)
}

/**
 * @summary Enriches outside PR assistance receipts via paginated REST issue comments ONLY when a
 * non-member PR has non-opener commits AND its GraphQL `comments(last: N)` window was truncated.
 * Ordinary untouched or non-truncated PRs pay zero REST calls; incomplete or errored pagination
 * fails closed with `assistanceReceiptsTruncated: true`.
 * @param {Object} options
 * @returns {Promise<{assistanceReceipts: ReadonlyArray<Object>, assistanceReceiptsTruncated: Boolean}>}
 */
export async function enrichOutsideAssistanceReceipts({
    authorAssociation = null,
    comments = [],
    commentsTruncated = false,
    commits,
    commitsComplete = false,
    fallbackReceipts = null,
    readComments = null,
    mode = 'admitted',
    number = null,
    opener,
    owner = null,
    repo = null,
    rest = null
} = {}) {
    const initialReceipts = Array.isArray(comments)
        ? collectAssistancePushRecords(comments)
        : Object.freeze(Array.isArray(fallbackReceipts) ? [...fallbackReceipts] : []);

    if (MEMBER_ASSOCIATIONS.has(authorAssociation) || !commitsComplete || !commentsTruncated ||
        !Array.isArray(commits) || !commits.some(c => commitHasNonOpenerActor(c, opener, mode))) {
        return {
            assistanceReceipts         : initialReceipts,
            assistanceReceiptsTruncated: Boolean(commentsTruncated)
        };
    }

    const all = await (readComments ?? outsideCommentReader({rest, owner, repo, number}))();
    return {
        assistanceReceipts         : all ? collectAssistancePushRecords(all.map(normalizeRestIssueComment)) : initialReceipts,
        assistanceReceiptsTruncated: !all
    };
}

/**
 * @summary Shapes one `FETCH_FAMILY_REVIEW_SUMMARIES` row with enriched outside repair commits and
 * extracted disclosure/receipt evidence for `createAdmittedFamilyResolver#resolveVerdict`.
 * @param {Object} row
 * @param {Object} options
 * @returns {Promise<Object>}
 */
export async function buildFamilyReviewSummaryPr(row, {owner, repo, rest} = {}) {
    const
        evidence                            = extractOutsideSnapshotEvidence(row),
        getRest                             = typeof rest === 'function' ? requestPath => rest('GET', requestPath) : null,
        opener                              = normalizeCommitActor(row.author),
        [enrichedCommits, enrichedReceipts] = await Promise.all([
            enrichPullRequestOutsideCommits({
                authorAssociation: row.authorAssociation,
                baseRefOid       : row.baseRefOid ?? null,
                commits          : evidence.commitRecords,
                commitsComplete  : evidence.commitsComplete,
                mode             : 'admitted',
                opener,
                owner,
                repo,
                rest             : getRest
            }),
            enrichOutsideAssistanceReceipts({
                authorAssociation: row.authorAssociation,
                comments         : row.comments?.nodes ?? [],
                commentsTruncated: evidence.assistanceReceiptsTruncated,
                commits          : evidence.commitRecords,
                commitsComplete  : evidence.commitsComplete,
                mode             : 'admitted',
                number           : row.number ?? null,
                opener,
                owner,
                repo,
                rest             : getRest
            })
        ]);

    return {
        ...row,
        reviews                    : row.reviews.nodes,
        comments                   : row.comments?.nodes ?? [],
        assistanceReceipts         : enrichedReceipts.assistanceReceipts,
        assistanceReceiptsTruncated: enrichedReceipts.assistanceReceiptsTruncated,
        commits                    : enrichedCommits,
        commitsComplete            : evidence.commitsComplete,
        commitsTotalCount          : evidence.commitsTotalCount,
        reviewRequests             : (row.reviewRequests?.nodes ?? []).map(item => item.requestedReviewer),
        commitMessages             : evidence.commitMessages,
        disclosureTruncated        : evidence.authorDisclosureTruncated,
        approvalsTruncated         : row.reviews.pageInfo?.hasPreviousPage !== false
    };
}

/**
 * @summary Enriches outside repair commits when applicable and resolves the merge-readiness
 * cross-family verdict from a normalized readiness snapshot.
 * @param {Object} options
 * @returns {Promise<Object|undefined>}
 */
export async function resolveMergeReadinessCrossFamilyVerdict({familyResolver, snapshot, owner, repo, rest}) {
    if (!snapshot?.approvals?.available) return undefined;
    const getRest                             = typeof rest === 'function' ? requestPath => rest('GET', requestPath) : null;
    const [enrichedCommits, enrichedReceipts] = await Promise.all([
        enrichPullRequestOutsideCommits({
            authorAssociation: snapshot.authorAssociation,
            baseRefOid       : snapshot.baseRefOid,
            commits          : snapshot.commitRecords,
            commitsComplete  : snapshot.commitsComplete,
            mode             : 'admitted',
            opener           : snapshot.author,
            owner,
            repo,
            rest             : getRest
        }),
        enrichOutsideAssistanceReceipts({
            authorAssociation: snapshot.authorAssociation,
            comments         : null,
            commentsTruncated: snapshot.assistanceReceiptsTruncated === true,
            commits          : snapshot.commitRecords,
            commitsComplete  : snapshot.commitsComplete,
            fallbackReceipts : snapshot.assistanceReceipts ?? [],
            mode             : 'admitted',
            number           : snapshot.number ?? null,
            opener           : snapshot.author,
            owner,
            repo,
            rest             : getRest
        })
    ]);
    return {
        ...familyResolver.resolveVerdict({
            assistanceReceipts         : enrichedReceipts.assistanceReceipts,
            assistanceReceiptsTruncated: enrichedReceipts.assistanceReceiptsTruncated,
            author                     : snapshot.author,
            commits                    : enrichedCommits,
            commitsComplete            : snapshot.commitsComplete,
            commitsTotalCount          : snapshot.commitsTotalCount,
            createdAt                  : snapshot.createdAt,
            headRefOid                 : snapshot.headRefOid,
            selfIdIdentityKey          : snapshot.authorSelfIdLogin,
            authorAssociation          : snapshot.authorAssociation,
            disclosedFamilies          : snapshot.authorDisclosedFamilies,
            disclosureTruncated        : snapshot.authorDisclosureTruncated,
            approvalsTruncated         : snapshot.approvals.hasPreviousPage,
            reviews                    : snapshot.approvals.nodes.map(node => ({...node, state: 'APPROVED'}))
        }),
        authorLogin: snapshot.authorSelfIdLogin || snapshot.authorLogin
    };
}
