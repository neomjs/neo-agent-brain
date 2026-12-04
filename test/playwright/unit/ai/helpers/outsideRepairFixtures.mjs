/**
 * @module test/playwright/unit/ai/helpers/outsideRepairFixtures
 * @summary Shared pure test builders for outside-PR commit repair tests (`completeOutsideRepair`,
 * `outsideCommitMessages`, and `mockMergeRest`) reused across Graph, GitHub Workflow, and Fleet specs.
 */

/**
 * @summary Builds a complete `outsideRepair` row stub for outside-PR unit tests.
 * @param {String|Object} [head='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']
 * @param {Object} [overrides={}]
 * @returns {Object}
 */
export function completeOutsideRepair(head = 'a'.repeat(40), overrides = {}) {
    if (head && typeof head === 'object') {
        return {
            state               : 'complete',
            head                : 'a'.repeat(40),
            repairSeats         : [],
            repairAuthorIds     : [],
            repairAuthorFamilies: [],
            code                : null,
            ...head
        };
    }

    return {
        state               : 'complete',
        head,
        repairSeats         : [],
        repairAuthorIds     : [],
        repairAuthorFamilies: [],
        code                : null,
        ...overrides
    };
}

/**
 * @summary Builds a GraphQL `commitMessages: commits(first: 100)` connection payload for PR specs.
 * @param {Object} [options]
 * @returns {Object}
 */
export function outsideCommitMessages({
    head = 'a'.repeat(40),
    parentOid = '0'.repeat(40),
    author = {__typename: 'User', login: 'contributor'},
    committer = author,
    messages = ['feat: outside contribution'],
    hasNextPage = false,
    date = '2026-11-16T07:50:00Z'
} = {}) {
    const list = Array.isArray(messages) ? messages : [messages];
    return {
        totalCount: list.length,
        pageInfo  : {hasNextPage},
        nodes     : list.map((entry, index) => {
            if (entry && typeof entry === 'object' && entry.commit) return entry;
            const
                isObj   = entry && typeof entry === 'object',
                message = isObj ? entry.message ?? '' : entry,
                cAuthor = isObj && Object.hasOwn(entry, 'author') ? entry.author : author,
                cCommit = isObj && Object.hasOwn(entry, 'committer') ? entry.committer : committer,
                parents = isObj && Array.isArray(entry.parents) ? entry.parents : [parentOid],
                oid     = isObj && entry.oid ? entry.oid
                    : index === list.length - 1 ? head : String(index + 1).padStart(40, '0');

            return {
                commit: {
                    oid,
                    message,
                    committedDate: (isObj && entry.date) || date,
                    authoredDate : (isObj && entry.date) || date,
                    parents      : {totalCount: parents.length, nodes: parents.map(p => ({oid: p}))},
                    author       : {user: cAuthor},
                    committer    : {user: cCommit}
                }
            };
        })
    };
}

/**
 * @summary Builds a deterministic GitHub REST compare/tree stub for 2-parent merge-commit repair specs.
 * Supports both `(path)` and `(method, path)` call signatures.
 * @param {Object} options
 * @returns {Function}
 */
export function mockMergeRest({
    owner = 'neomjs',
    repo = 'neo',
    base,
    head,
    branchHead,
    mergeBase,
    branchFile,
    baseFile,
    calls = null,
    assertMethod = null
}) {
    const prefix = `/repos/${owner}/${repo}`;
    const handle = path => {
        calls?.push(path);
        if (path === `${prefix}/compare/${base}...${base}`) return {status: 'identical'};
        if (path === `${prefix}/compare/${branchHead}...${head}`) return {files: [{filename: baseFile, status: 'modified', sha: 'sha-base'}]};
        if (path === `${prefix}/compare/${branchHead}...${base}`) return {merge_base_commit: {sha: mergeBase}};
        if (path === `${prefix}/compare/${mergeBase}...${branchHead}`) return {files: [{filename: branchFile, status: 'modified', sha: 'sha-branch'}]};
        if (path === `${prefix}/compare/${mergeBase}...${base}`) return {files: [{filename: baseFile, status: 'modified', sha: 'sha-base'}]};
        if (path === `${prefix}/git/trees/${base}?recursive=1`) return {truncated: false, tree: [{type: 'blob', path: baseFile, sha: 'sha-base'}]};
        throw new Error('unexpected REST path ' + path);
    };

    return async (arg1, arg2) => {
        if (arg2 !== undefined) {
            assertMethod?.(arg1);
            return handle(arg2);
        }
        return handle(arg1);
    };
}
