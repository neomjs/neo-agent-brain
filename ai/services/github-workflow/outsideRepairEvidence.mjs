import {disclosedFamiliesOf} from '../graph/disclosedModelFamilies.mjs';
import {
    collectAssistancePushRecords,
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
    REST_FILES_LIMIT    = 300;

const filePathsOf = files => new Set(
    files.flatMap(file => [file?.filename, file?.previous_filename].filter(name => typeof name === 'string' && name.length > 0))
);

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
        parentsConn   = commit.parents,
        parentOids    = (Array.isArray(parentsConn?.nodes) ? parentsConn.nodes : []).map(p => lowerOid(p?.oid)).filter(Boolean),
        authorActor   = commit.author?.user !== undefined ? commit.author.user : commit.author,
        committerUser = commit.committer?.user !== undefined ? commit.committer.user : commit.committer;

    return {
        author       : normalizeCommitActor(authorActor),
        authoredDate : typeof commit.authoredDate === 'string' ? commit.authoredDate : null,
        committedDate: typeof commit.committedDate === 'string' ? commit.committedDate : null,
        committer    : Object.hasOwn(commit, 'committer') ? normalizeCommitActor(committerUser) : null,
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
 * verified assistance push receipts from a PR GraphQL snapshot.
 * @param {Object} pullRequest
 * @param {Array<Object>} [commentsNodes]
 * @returns {Object}
 */
export function extractOutsideSnapshotEvidence(pullRequest, commentsNodes = pullRequest?.comments?.nodes ?? []) {
    const
        commitExtraction = extractPullRequestCommits(pullRequest?.commitMessages),
        commitMessages   = (pullRequest?.commitMessages?.nodes || []).map(node => node?.commit?.message);

    return {
        assistanceReceipts       : collectAssistancePushRecords(commentsNodes || []),
        authorDisclosedFamilies  : disclosedFamiliesOf({body: pullRequest?.body ?? '', commitMessages}),
        authorDisclosureTruncated: !hasCompleteReviewDisclosures(pullRequest),
        commitMessages,
        commitRecords            : commitExtraction.commits,
        commitsComplete          : commitExtraction.commitsComplete,
        commitsTotalCount        : commitExtraction.commitsTotalCount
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
 * @summary Shapes one `FETCH_FAMILY_REVIEW_SUMMARIES` row with enriched outside repair commits and
 * extracted disclosure/receipt evidence for `createAdmittedFamilyResolver#resolveVerdict`.
 * @param {Object} row
 * @param {Object} options
 * @returns {Promise<Object>}
 */
export async function buildFamilyReviewSummaryPr(row, {owner, repo, rest} = {}) {
    const
        evidence        = extractOutsideSnapshotEvidence(row),
        enrichedCommits = await enrichPullRequestOutsideCommits({
            authorAssociation: row.authorAssociation,
            baseRefOid       : row.baseRefOid ?? null,
            commits          : evidence.commitRecords,
            commitsComplete  : evidence.commitsComplete,
            mode             : 'admitted',
            opener           : normalizeCommitActor(row.author),
            owner,
            repo,
            rest             : typeof rest === 'function' ? requestPath => rest('GET', requestPath) : null
        });

    return {
        ...row,
        reviews            : row.reviews.nodes,
        comments           : row.comments?.nodes ?? [],
        assistanceReceipts : evidence.assistanceReceipts,
        commits            : enrichedCommits,
        commitsComplete    : evidence.commitsComplete,
        commitsTotalCount  : evidence.commitsTotalCount,
        reviewRequests     : (row.reviewRequests?.nodes ?? []).map(item => item.requestedReviewer),
        commitMessages     : evidence.commitMessages,
        disclosureTruncated: evidence.authorDisclosureTruncated,
        approvalsTruncated : row.reviews.pageInfo?.hasPreviousPage !== false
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
    const enrichedCommits = await enrichPullRequestOutsideCommits({
        authorAssociation: snapshot.authorAssociation,
        baseRefOid       : snapshot.baseRefOid,
        commits          : snapshot.commitRecords,
        commitsComplete  : snapshot.commitsComplete,
        mode             : 'admitted',
        opener           : snapshot.author,
        owner,
        repo,
        rest             : typeof rest === 'function' ? requestPath => rest('GET', requestPath) : null
    });
    return {
        ...familyResolver.resolveVerdict({
            assistanceReceipts : snapshot.assistanceReceipts,
            author             : snapshot.author,
            commits            : enrichedCommits,
            commitsComplete    : snapshot.commitsComplete,
            commitsTotalCount  : snapshot.commitsTotalCount,
            createdAt          : snapshot.createdAt,
            headRefOid         : snapshot.headRefOid,
            selfIdIdentityKey  : snapshot.authorSelfIdLogin,
            authorAssociation  : snapshot.authorAssociation,
            disclosedFamilies  : snapshot.authorDisclosedFamilies,
            disclosureTruncated: snapshot.authorDisclosureTruncated,
            approvalsTruncated : snapshot.approvals.hasPreviousPage,
            reviews            : snapshot.approvals.nodes.map(node => ({...node, state: 'APPROVED'}))
        }),
        authorLogin: snapshot.authorSelfIdLogin || snapshot.authorLogin
    };
}
