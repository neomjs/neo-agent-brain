import {
    BASE_ISSUABLE_FIELDS,
    buildPagedConnection,
    buildProjectGidQuery,
    buildProjectListQuery
} from './issueQueries.mjs';

/**
 * @summary GitLab GraphQL query constants for merge-request read and lookup operations.
 */

const MERGE_REQUEST_FIELDS = `
    ${BASE_ISSUABLE_FIELDS}
    sourceBranch
    targetBranch
    labels    { nodes { title } }
    assignees { nodes { username } }
    reviewers { nodes { username } }
`;

/**
 * Lists a project's merge requests with optional state / author filters.
 * @type {String}
 */
export const LIST_MERGE_REQUESTS = buildProjectListQuery(
    'ListMergeRequests',
    '$state: MergeRequestState, $first: Int, $authorUsername: String',
    'mergeRequests',
    'state: $state, first: $first, authorUsername: $authorUsername',
    MERGE_REQUEST_FIELDS
);

/**
 * Reads a single merge request by `iid`.
 * @type {String}
 */
export const GET_MERGE_REQUEST = `
    query GetMergeRequest($fullPath: ID!, $iid: String!) {
        project(fullPath: $fullPath) {
            mergeRequest(iid: $iid) {${MERGE_REQUEST_FIELDS}}
        }
    }
`;

/**
 * Resolves a merge-request `iid` to its opaque global id (`gid://gitlab/MergeRequest/...`) for `createNote`.
 * @type {String}
 */
export const GET_MERGE_REQUEST_GID = buildProjectGidQuery('GetMergeRequestGid', 'mergeRequest');

const FLEET_MR_BASE_FIELDS = `
    ${BASE_ISSUABLE_FIELDS}
    description
    draft
    reference(full: true)
    mergedAt
    closedAt
    approved
    detailedMergeStatus
    project { fullPath }
    author { username bot }
`;

/**
 * @summary Builds `approvedBy(first: 20)` and `reviewers(first: 20)` selections for Fleet MR reads.
 * Open-work reads include `pageInfo { hasNextPage }`; activity reads omit `pageInfo`.
 * @param {Boolean} includePageInfo Whether to include `pageInfo { hasNextPage }` on both connections.
 * @returns {String}
 */
const buildMrReviewConnections = includePageInfo => {
    const pageInfo = includePageInfo ? '\n        pageInfo { hasNextPage }' : '';

    return `
        approvedBy(first: 20) {${pageInfo}
            nodes { username bot }
        }
        reviewers(first: 20) {${pageInfo}
            nodes {
                username
                bot
                mergeRequestInteraction {
                    reviewState
                    approved
                }
            }
        }
    `;
};

const OPEN_WORK_MR_FIELDS = `
    ${FLEET_MR_BASE_FIELDS}
    sourceBranch
    targetBranch
    diffHeadSha
    conflicts
    mergeable
    mergeStatusEnum
    ${buildMrReviewConnections(true)}
    headPipeline { id status sha }
`;

const ACTIVITY_MR_FIELDS = `
    ${FLEET_MR_BASE_FIELDS}
    ${buildMrReviewConnections(false)}
`;

const TERMINAL_MR_FIELDS = `
    iid
    state
    diffHeadSha
    mergedAt
    closedAt
    description
    reference(full: true)
    webUrl
    project { fullPath }
    author { username bot }
`;

/**
 * Lists open merge requests of a GitLab project filtered by author or reviewer for Fleet open work.
 * @type {String}
 */
export const LIST_PROJECT_OPEN_WORK_MRS = buildProjectListQuery(
    'ListProjectOpenWorkMergeRequests',
    '$authorUsername: String, $reviewerUsername: String, $first: Int, $after: String',
    'mergeRequests',
    'state: opened, authorUsername: $authorUsername, reviewerUsername: $reviewerUsername, first: $first, after: $after',
    OPEN_WORK_MR_FIELDS,
    {paged: true, includeFullPath: true}
);

/**
 * Lists recently updated merge requests of a GitLab project authored by a seat for terminal catch-up.
 * @type {String}
 */
export const LIST_PROJECT_TERMINAL_MRS = buildProjectListQuery(
    'ListProjectTerminalMergeRequests',
    '$authorUsername: String, $updatedAfter: Time, $first: Int, $after: String',
    'mergeRequests',
    'state: all, authorUsername: $authorUsername, updatedAfter: $updatedAfter, sort: UPDATED_DESC, first: $first, after: $after',
    TERMINAL_MR_FIELDS,
    {paged: true, includeFullPath: true}
);

/**
 * Lists the authenticated GitLab seat's open authored and review-requested merge requests when
 * no project is explicitly bound on its `forgeHost`.
 * @type {String}
 */
export const LIST_USER_OPEN_WORK_MRS = `
    query ListUserOpenWorkMergeRequests($first: Int, $authoredAfter: String, $reviewAfter: String) {
        currentUser {
            username
            ${buildPagedConnection('authoredMergeRequests', 'state: opened, first: $first, after: $authoredAfter', OPEN_WORK_MR_FIELDS, true)}
            ${buildPagedConnection('reviewRequestedMergeRequests', 'state: opened, first: $first, after: $reviewAfter', OPEN_WORK_MR_FIELDS, true)}
        }
    }
`;

/**
 * Lists the authenticated GitLab seat's recently updated authored merge requests for terminal
 * close/merge observation when no project is bound on its `forgeHost`.
 * @type {String}
 */
export const LIST_USER_TERMINAL_MRS = `
    query ListUserTerminalMergeRequests($updatedAfter: Time, $first: Int, $after: String) {
        currentUser {
            username
            ${buildPagedConnection('authoredMergeRequests', 'state: all, updatedAfter: $updatedAfter, sort: UPDATED_DESC, first: $first, after: $after', TERMINAL_MR_FIELDS, true)}
        }
    }
`;

/**
 * Lists recent merge requests (all states, newest updated first) in a GitLab project for the
 * Fleet activity stream.
 * @type {String}
 */
export const LIST_PROJECT_ACTIVITY_MRS = buildProjectListQuery(
    'ListProjectActivityMergeRequests',
    '$first: Int',
    'mergeRequests',
    'state: all, sort: UPDATED_DESC, first: $first',
    ACTIVITY_MR_FIELDS,
    {includeFullPath: true}
);

/**
 * Lists recent authored and review-requested merge requests for the authenticated GitLab seat
 * when no project is bound on its `forgeHost`.
 * @type {String}
 */
export const LIST_USER_ACTIVITY_MRS = `
    query ListUserActivityMergeRequests($first: Int) {
        currentUser {
            ${buildPagedConnection('authoredMergeRequests', 'state: all, sort: UPDATED_DESC, first: $first', ACTIVITY_MR_FIELDS)}
            ${buildPagedConnection('reviewRequestedMergeRequests', 'state: all, sort: UPDATED_DESC, first: $first', ACTIVITY_MR_FIELDS)}
        }
    }
`;
