/**
 * @summary GitLab GraphQL query constants for merge-request read + lookup operations.
 *
 * The merge-request twin of `issueQueries.mjs`: merge requests live under `project(fullPath)`,
 * the user-facing id is `iid`, and labels/assignees/reviewers are connection nodes
 * (`labels.nodes`, `assignees.nodes`, `reviewers.nodes`). MRs additionally expose
 * `sourceBranch` / `targetBranch`, which the issue surface has no analog for. These query
 * strings are best-knowledge against GitLab's GraphQL schema and are **not yet
 * integration-validated against a live instance**; the unit tests validate the
 * `MergeRequestService` response-parsing against mocked `GitLabClient` responses (the query
 * strings themselves are not exercised by unit mocks).
 *
 * The merge-request global-id lookup (`GET_MERGE_REQUEST_GID`) resolves the opaque
 * `gid://gitlab/MergeRequest/...` id that the shared `createNote` comment mutation requires as
 * its `noteableId` — the MR analog of `GET_ISSUE_GID`. Project-label resolution is shared with
 * the issue surface via `GET_PROJECT_LABEL_IDS` (project-scoped, re-used from `issueQueries.mjs`).
 */

/**
 * The merge-request fields shared by the list and single-MR reads. Factored out so the two
 * queries cannot drift apart.
 * @type {String}
 */
const MERGE_REQUEST_FIELDS = `
    iid
    title
    state
    webUrl
    sourceBranch
    targetBranch
    createdAt
    updatedAt
    labels    { nodes { title } }
    assignees { nodes { username } }
    reviewers { nodes { username } }
`;

/**
 * Lists a project's merge requests with optional state / author filters.
 * @type {String}
 */
export const LIST_MERGE_REQUESTS = `
    query ListMergeRequests($fullPath: ID!, $state: MergeRequestState, $first: Int, $authorUsername: String) {
        project(fullPath: $fullPath) {
            mergeRequests(state: $state, first: $first, authorUsername: $authorUsername) {
                nodes {${MERGE_REQUEST_FIELDS}}
            }
        }
    }
`;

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
 * Resolves a merge-request `iid` to its opaque global id (`gid://gitlab/MergeRequest/...`) —
 * required as the `noteableId` for the shared `createNote` comment mutation.
 * @type {String}
 */
export const GET_MERGE_REQUEST_GID = `
    query GetMergeRequestGid($fullPath: ID!, $iid: String!) {
        project(fullPath: $fullPath) {
            mergeRequest(iid: $iid) {
                id
            }
        }
    }
`;

/**
 * Open-work merge-request fields shared by project-scoped and user-scoped Fleet reads: pipeline
 * status, mergeability/conflicts, draft state, approvals, and per-reviewer interaction state.
 * @type {String}
 */
const OPEN_WORK_MR_FIELDS = `
    iid
    title
    description
    state
    draft
    webUrl
    reference(full: true)
    sourceBranch
    targetBranch
    diffHeadSha
    conflicts
    mergeable
    mergeStatusEnum
    detailedMergeStatus
    approved
    createdAt
    updatedAt
    mergedAt
    closedAt
    project { fullPath }
    author { username bot }
    approvedBy(first: 20) {
        pageInfo { hasNextPage }
        nodes { username bot }
    }
    reviewers(first: 20) {
        pageInfo { hasNextPage }
        nodes {
            username
            bot
            mergeRequestInteraction {
                reviewState
                approved
            }
        }
    }
    headPipeline {
        id
        status
        sha
    }
`;

/**
 * Activity-stream merge-request fields shared by project-scoped and user-scoped Fleet reads.
 * @type {String}
 */
const ACTIVITY_MR_FIELDS = `
    iid
    title
    description
    state
    draft
    webUrl
    reference(full: true)
    createdAt
    updatedAt
    mergedAt
    closedAt
    approved
    detailedMergeStatus
    project { fullPath }
    author { username bot }
    approvedBy(first: 20) {
        nodes { username bot }
    }
    reviewers(first: 20) {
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

/**
 * Lists open merge requests of a GitLab project filtered by author or reviewer for Fleet open work.
 * @type {String}
 */
export const LIST_PROJECT_OPEN_WORK_MRS = `
    query ListProjectOpenWorkMergeRequests($fullPath: ID!, $authorUsername: String, $reviewerUsername: String, $first: Int, $after: String) {
        project(fullPath: $fullPath) {
            fullPath
            mergeRequests(state: opened, authorUsername: $authorUsername, reviewerUsername: $reviewerUsername, first: $first, after: $after) {
                pageInfo {
                    hasNextPage
                    endCursor
                }
                nodes {${OPEN_WORK_MR_FIELDS}}
            }
        }
    }
`;

/**
 * Lists recently updated merge requests of a GitLab project authored by a seat so merged/closed
 * merge requests settle cleanly in the open-work reducer catch-up window.
 * @type {String}
 */
export const LIST_PROJECT_TERMINAL_MRS = `
    query ListProjectTerminalMergeRequests($fullPath: ID!, $authorUsername: String, $updatedAfter: Time, $first: Int, $after: String) {
        project(fullPath: $fullPath) {
            fullPath
            mergeRequests(state: all, authorUsername: $authorUsername, updatedAfter: $updatedAfter, sort: UPDATED_DESC, first: $first, after: $after) {
                pageInfo {
                    hasNextPage
                    endCursor
                }
                nodes {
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
                }
            }
        }
    }
`;

/**
 * Lists the authenticated GitLab seat's open authored and review-requested merge requests when
 * no project is explicitly bound on its `forgeHost`.
 * @type {String}
 */
export const LIST_USER_OPEN_WORK_MRS = `
    query ListUserOpenWorkMergeRequests($first: Int, $authoredAfter: String, $reviewAfter: String) {
        currentUser {
            username
            authoredMergeRequests(state: opened, first: $first, after: $authoredAfter) {
                pageInfo {
                    hasNextPage
                    endCursor
                }
                nodes {${OPEN_WORK_MR_FIELDS}}
            }
            reviewRequestedMergeRequests(state: opened, first: $first, after: $reviewAfter) {
                pageInfo {
                    hasNextPage
                    endCursor
                }
                nodes {${OPEN_WORK_MR_FIELDS}}
            }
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
            authoredMergeRequests(state: all, updatedAfter: $updatedAfter, sort: UPDATED_DESC, first: $first, after: $after) {
                pageInfo {
                    hasNextPage
                    endCursor
                }
                nodes {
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
                }
            }
        }
    }
`;

/**
 * Lists recent merge requests (all states, newest updated first) in a GitLab project for the
 * Fleet activity stream.
 * @type {String}
 */
export const LIST_PROJECT_ACTIVITY_MRS = `
    query ListProjectActivityMergeRequests($fullPath: ID!, $first: Int) {
        project(fullPath: $fullPath) {
            fullPath
            mergeRequests(state: all, sort: UPDATED_DESC, first: $first) {
                nodes {${ACTIVITY_MR_FIELDS}}
            }
        }
    }
`;

/**
 * Lists recent authored and review-requested merge requests for the authenticated GitLab seat
 * when no project is bound on its `forgeHost`.
 * @type {String}
 */
export const LIST_USER_ACTIVITY_MRS = `
    query ListUserActivityMergeRequests($first: Int) {
        currentUser {
            authoredMergeRequests(state: all, sort: UPDATED_DESC, first: $first) {
                nodes {${ACTIVITY_MR_FIELDS}}
            }
            reviewRequestedMergeRequests(state: all, sort: UPDATED_DESC, first: $first) {
                nodes {${ACTIVITY_MR_FIELDS}}
            }
        }
    }
`;
