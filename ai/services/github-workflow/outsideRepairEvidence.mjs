import {isGitHubWebFlow, normalizeCommitActor} from '../graph/outsideCommitRepair.mjs';

/**
 * @module ai/services/github-workflow/outsideRepairEvidence
 * @summary Extracts complete PR commit records from GraphQL responses and enriches ONLY non-opener
 * commits on outside PRs with GitHub REST diff and base-ancestry evidence for fail-closed repair
 * classification. Ordinary untouched outside PRs pay zero REST calls.
 */

const
    COMMIT_OID_RE    = /^[a-f0-9]{40}$/i,
    REST_FILES_LIMIT = 300;

/**
 * @summary Normalizes one GraphQL PullRequestCommit node into the shared pure commit shape.
 * @param {Object|null} node
 * @returns {Object|null}
 */
export function normalizeGraphqlCommitNode(node) {
    const commit = node?.commit ?? node;
    if (!commit || typeof commit !== 'object') return null;

    const
        oid           = typeof commit.oid === 'string' && COMMIT_OID_RE.test(commit.oid) ? commit.oid.toLowerCase() : null,
        parentsConn   = commit.parents,
        parentNodes   = Array.isArray(parentsConn?.nodes) ? parentsConn.nodes : [],
        parentOids    = parentNodes
            .map(parent => typeof parent?.oid === 'string' && COMMIT_OID_RE.test(parent.oid) ? parent.oid.toLowerCase() : null)
            .filter(Boolean),
        parentCount   = Number.isSafeInteger(parentsConn?.totalCount) ? parentsConn.totalCount : null,
        authorActor   = commit.author?.user !== undefined ? commit.author.user : commit.author,
        committerUser = commit.committer?.user !== undefined ? commit.committer.user : commit.committer;

    return {
        author       : normalizeCommitActor(authorActor),
        authoredDate : typeof commit.authoredDate === 'string' ? commit.authoredDate : null,
        committedDate: typeof commit.committedDate === 'string' ? commit.committedDate : null,
        committer    : Object.hasOwn(commit, 'committer') ? normalizeCommitActor(committerUser) : null,
        ...(commit.diffEvidence ? {diffEvidence: commit.diffEvidence} : {}),
        message      : typeof commit.message === 'string' ? commit.message : null,
        oid,
        parents      : {
            oids      : parentOids,
            totalCount: parentCount
        }
    };
}

/**
 * @summary Extracts `{commits, commitsComplete, commitsTotalCount}` from a GraphQL PR connection
 * (`commitMessages` or `commits`), preserving truncation and count mismatches honestly.
 * @param {Object|null|undefined} connection
 * @returns {{commits: Object[]|null, commitsComplete: Boolean, commitsTotalCount: Number|null}}
 */
export function extractPullRequestCommits(connection) {
    if (!connection || !Array.isArray(connection.nodes)) {
        return {commits: null, commitsComplete: false, commitsTotalCount: null};
    }
    const
        hasNextPage       = connection.pageInfo?.hasNextPage,
        commitsTotalCount = Number.isSafeInteger(connection.totalCount) ? connection.totalCount : null,
        commits           = connection.nodes.map(normalizeGraphqlCommitNode).filter(Boolean),
        allNodesValid     = commits.length === connection.nodes.length,
        countMatches      = commitsTotalCount === null || commitsTotalCount === commits.length,
        commitsComplete   = hasNextPage === false && allNodesValid && countMatches;

    return {commits, commitsComplete, commitsTotalCount};
}

/**
 * @summary Checks whether a commit has any non-opener author or non-`web-flow` committer that
 * requires REST diff evidence for classification.
 * @param {Object} commit
 * @param {Object} opener Normalized opener actor.
 * @param {'admitted'|'legacy'} [mode='admitted']
 * @returns {Boolean}
 */
export function commitHasNonOpenerActor(commit, opener, mode = 'admitted') {
    const
        normOpener  = normalizeCommitActor(opener),
        author      = normalizeCommitActor(commit?.author),
        committer   = commit?.committer ? normalizeCommitActor(commit.committer) : null,
        same        = (a, b) => mode === 'admitted'
            ? Boolean(a?.databaseId && b?.databaseId && a.databaseId === b.databaseId)
            : Boolean(a?.login && b?.login && a.login.toLowerCase() === b.login.toLowerCase()),
        hasAuthorId = mode === 'admitted' ? Boolean(author.databaseId) : Boolean(author.login);

    if (!hasAuthorId) return false;
    if (!same(author, normOpener)) return true;

    if (committer && !isGitHubWebFlow(committer)) {
        const hasCommitterId = mode === 'admitted' ? Boolean(committer.databaseId) : Boolean(committer.login);
        if (hasCommitterId && !same(committer, normOpener)) return true;
    }

    return false;
}

/**
 * @summary Enriches non-opener commits on an outside PR with GitHub REST diff and base-ancestry
 * evidence. Commits already carrying `diffEvidence` or authored solely by the opener incur zero
 * REST calls. Any REST error or API truncation marks `diffEvidence.complete = false` (fail-closed).
 * @param {Object} options
 * @param {String} options.owner Repository owner.
 * @param {String} options.repo Repository name.
 * @param {String|null} options.baseRefOid PR base commit OID for merge-parent ancestry checks.
 * @param {Array<Object>|null} options.commits Normalized commits from {@link extractPullRequestCommits}.
 * @param {Object} options.opener Normalized PR opener actor.
 * @param {Function|null} options.rest Authenticated GitHub REST reader `(path) => Promise<Object>`.
 * @param {'admitted'|'legacy'} [options.mode='admitted']
 * @returns {Promise<Array<Object>|null>}
 */
export async function enrichOutsideCommitsWithDiffEvidence({
    owner,
    repo,
    baseRefOid = null,
    commits,
    opener,
    rest,
    mode = 'admitted'
} = {}) {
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

        const
            parentCount = commit.parents?.totalCount,
            parentOids  = Array.isArray(commit.parents?.oids) ? commit.parents.oids : [];

        if (parentCount === 2 && parentOids.length === 2) {
            const [p1, p2] = parentOids;
            try {
                let baseParentVerified = false;
                if (typeof baseRefOid === 'string' && COMMIT_OID_RE.test(baseRefOid)) {
                    const baseCompare = await rest(`/repos/${owner}/${repo}/compare/${baseRefOid}...${p2}`);
                    baseParentVerified = baseCompare?.status === 'behind' || baseCompare?.status === 'identical';
                }

                const mergeCompare = await rest(`/repos/${owner}/${repo}/compare/${p1}...${commit.oid}`);
                if (!mergeCompare || !Array.isArray(mergeCompare.files)) {
                    result.push({...commit, diffEvidence: {code: 'repair-merge-compare-unreadable', complete: false}});
                    continue;
                }
                if (mergeCompare.files.length >= REST_FILES_LIMIT) {
                    result.push({
                        ...commit,
                        diffEvidence: {
                            complete: true,
                            merge   : {
                                baseParentVerified,
                                code         : 'repair-merge-diff-truncated',
                                filesComplete: false
                            }
                        }
                    });
                    continue;
                }

                const parentCompare = await rest(`/repos/${owner}/${repo}/compare/${p1}...${p2}`);
                const mergeBase     = typeof parentCompare?.merge_base_commit?.sha === 'string' &&
                    COMMIT_OID_RE.test(parentCompare.merge_base_commit.sha)
                    ? parentCompare.merge_base_commit.sha.toLowerCase()
                    : null;

                if (!mergeBase) {
                    result.push({
                        ...commit,
                        diffEvidence: {
                            complete: true,
                            merge   : {
                                baseParentVerified,
                                code         : 'repair-merge-base-unreadable',
                                filesComplete: false
                            }
                        }
                    });
                    continue;
                }

                const [branchCompare, baseDiffCompare] = await Promise.all([
                    rest(`/repos/${owner}/${repo}/compare/${mergeBase}...${p1}`),
                    rest(`/repos/${owner}/${repo}/compare/${mergeBase}...${p2}`)
                ]);

                if (!branchCompare || !Array.isArray(branchCompare.files) ||
                    !baseDiffCompare || !Array.isArray(baseDiffCompare.files)) {
                    result.push({
                        ...commit,
                        diffEvidence: {
                            complete: true,
                            merge   : {
                                baseParentVerified,
                                code         : 'repair-merge-ancestry-unreadable',
                                filesComplete: false
                            }
                        }
                    });
                    continue;
                }

                if (branchCompare.files.length >= REST_FILES_LIMIT || baseDiffCompare.files.length >= REST_FILES_LIMIT) {
                    result.push({
                        ...commit,
                        diffEvidence: {
                            complete: true,
                            merge   : {
                                baseParentVerified,
                                code         : 'repair-merge-diff-truncated',
                                filesComplete: false
                            }
                        }
                    });
                    continue;
                }

                const filePathsOf = files => new Set(
                    files.flatMap(file => [file?.filename, file?.previous_filename].filter(name => typeof name === 'string' && name.length > 0))
                );
                const
                    branchFiles               = filePathsOf(branchCompare.files),
                    baseFiles                 = filePathsOf(baseDiffCompare.files),
                    mergeFiles                = filePathsOf(mergeCompare.files),
                    disjointFromBranchChanges = [...baseFiles].every(file => !branchFiles.has(file)) &&
                        [...mergeFiles].every(file => !branchFiles.has(file)),
                    matchesBaseDeltaExactly   = mergeFiles.size === baseFiles.size &&
                        [...baseFiles].every(file => mergeFiles.has(file));

                let everyChangedFileMatchesBaseParent = false;
                let filesComplete                     = true;

                if (mergeCompare.files.length === 0) {
                    everyChangedFileMatchesBaseParent = true;
                } else {
                    const p2Tree = await rest(`/repos/${owner}/${repo}/git/trees/${p2}?recursive=1`);
                    if (!p2Tree || !Array.isArray(p2Tree.tree) || p2Tree.truncated === true) {
                        filesComplete = false;
                    } else {
                        const p2Blobs = new Map(
                            p2Tree.tree
                                .filter(entry => entry?.type === 'blob' && typeof entry.path === 'string' && typeof entry.sha === 'string')
                                .map(entry => [entry.path, entry.sha])
                        );
                        everyChangedFileMatchesBaseParent = mergeCompare.files.every(file => {
                            if (!file || typeof file.filename !== 'string') return false;
                            if (file.status === 'removed') return !p2Blobs.has(file.filename);
                            return typeof file.sha === 'string' && p2Blobs.get(file.filename) === file.sha;
                        });
                    }
                }

                result.push({
                    ...commit,
                    diffEvidence: {
                        complete: true,
                        merge   : {
                            baseParentVerified,
                            code: filesComplete ? null : 'repair-merge-tree-truncated',
                            disjointFromBranchChanges,
                            everyChangedFileMatchesBaseParent,
                            filesComplete,
                            matchesBaseDeltaExactly
                        }
                    }
                });
            } catch {
                result.push({...commit, diffEvidence: {code: 'repair-diff-fetch-failed', complete: false}});
            }
            continue;
        }

        try {
            const detail = await rest(`/repos/${owner}/${repo}/commits/${commit.oid}`);
            if (!detail || !Array.isArray(detail.files)) {
                result.push({...commit, diffEvidence: {code: 'repair-commit-detail-unreadable', complete: false}});
                continue;
            }
            const
                filesComplete = detail.files.length < REST_FILES_LIMIT,
                files         = detail.files.map(file => ({
                    filename      : typeof file?.filename === 'string' ? file.filename : null,
                    patch         : typeof file?.patch === 'string' ? file.patch : null,
                    patchTruncated: !file?.patch && Number(file?.changes) > 0,
                    status        : typeof file?.status === 'string' ? file.status : null
                }));

            result.push({
                ...commit,
                diffEvidence: {
                    complete: true,
                    files,
                    filesComplete
                }
            });
        } catch {
            result.push({...commit, diffEvidence: {code: 'repair-diff-fetch-failed', complete: false}});
        }
    }

    return result;
}
