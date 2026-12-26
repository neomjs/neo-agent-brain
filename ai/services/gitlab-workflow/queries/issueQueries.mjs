/**
 * @summary GitLab GraphQL query constants for issue read + lookup operations.
 *
 * GitLab's GraphQL surface differs from GitHub's: issues live under `project(fullPath)`, the
 * user-facing id is `iid`, and labels/assignees are connection nodes (`labels.nodes`,
 * `assignees.nodes`). These query strings are best-knowledge against GitLab's GraphQL schema
 * and are not yet integration-validated against a live instance; the unit tests validate the
 * `IssueService` response-parsing against mocked `GitLabClient` responses (the query strings
 * themselves are not exercised by unit mocks).
 *
 * Lookup queries (`GET_ISSUE_GID`, `GET_PROJECT_LABEL_IDS`) resolve the opaque global ids
 * (`gid://gitlab/Issue/...`, `gid://gitlab/ProjectLabel/...`) that GitLab mutations require but
 * the MCP tool contract only carries as `iid` / label-name — the GitLab twin of the
 * github-workflow `GET_ISSUE_ID` / `GET_ISSUE_LABEL_IDS` two-step pattern.
 */

/**
 * Lists a project's issues with optional state / label / assignee filters.
 * @type {String}
 */
export const LIST_ISSUES = `
    query ListIssues($fullPath: ID!, $state: IssuableState, $first: Int, $labelName: [String!], $assigneeUsernames: [String!]) {
        project(fullPath: $fullPath) {
            issues(state: $state, first: $first, labelName: $labelName, assigneeUsernames: $assigneeUsernames) {
                nodes {
                    iid
                    title
                    state
                    webUrl
                    createdAt
                    updatedAt
                    labels    { nodes { title } }
                    assignees { nodes { username } }
                }
            }
        }
    }
`;

/**
 * Resolves an issue `iid` to its opaque global id (`gid://gitlab/Issue/...`) — required as the
 * `noteableId` for the `createNote` comment mutation.
 * @type {String}
 */
export const GET_ISSUE_GID = `
    query GetIssueGid($fullPath: ID!, $iid: String!) {
        project(fullPath: $fullPath) {
            issue(iid: $iid) {
                id
            }
        }
    }
`;

/**
 * Resolves a project's label names to their opaque global ids — required for the
 * `addLabelIds` / `removeLabelIds` arguments of the `updateIssue` label mutation (GitLab's
 * `updateIssue` mutates labels by id, not name).
 * @type {String}
 */
export const GET_PROJECT_LABEL_IDS = `
    query GetProjectLabelIds($fullPath: ID!) {
        project(fullPath: $fullPath) {
            labels {
                nodes {
                    id
                    title
                }
            }
        }
    }
`;

const LANE_NOTE_FIELDS = `
    id
    body
    createdAt
    system
    author { username }
`;

const LANE_ISSUE_FIELDS = `
    iid
    title
    state
    webUrl
    reference(full: true)
    createdAt
    updatedAt
    assignees { nodes { username } }
    notes(filter: ONLY_COMMENTS, last: $notesLimit) {
        pageInfo {
            hasPreviousPage
            startCursor
        }
        nodes {${LANE_NOTE_FIELDS}}
    }
`;

/**
 * Lists a project's open issues with assignees, recent non-system comments, and page coverage
 * cursors for Fleet lane reads.
 * @type {String}
 */
export const LIST_PROJECT_LANE_ISSUES = `
    query ListProjectLaneIssues($fullPath: ID!, $first: Int = 50, $after: String, $notesLimit: Int = 50) {
        project(fullPath: $fullPath) {
            fullPath
            issues(state: opened, first: $first, after: $after, sort: UPDATED_DESC) {
                pageInfo {
                    hasNextPage
                    endCursor
                }
                nodes {${LANE_ISSUE_FIELDS}}
            }
        }
    }
`;

/**
 * Lists open issues assigned to the given usernames across the GitLab instance when no project is
 * bound, carrying issue and note page coverage cursors.
 * @type {String}
 */
export const LIST_ASSIGNED_LANE_ISSUES = `
    query ListAssignedLaneIssues($assigneeUsernames: [String!], $first: Int = 50, $after: String, $notesLimit: Int = 50) {
        issues(state: opened, assigneeUsernames: $assigneeUsernames, first: $first, after: $after, sort: UPDATED_DESC) {
            pageInfo {
                hasNextPage
                endCursor
            }
            nodes {${LANE_ISSUE_FIELDS}}
        }
    }
`;

/**
 * Lists an earlier page of non-system comments on a single GitLab issue via backward cursor
 * pagination when the inline `notes(last: ...)` connection advertises `hasPreviousPage: true`.
 * @type {String}
 */
export const LIST_PROJECT_ISSUE_NOTES = `
    query ListProjectIssueNotes($fullPath: ID!, $iid: String!, $last: Int = 50, $before: String) {
        project(fullPath: $fullPath) {
            issue(iid: $iid) {
                notes(filter: ONLY_COMMENTS, last: $last, before: $before) {
                    pageInfo {
                        hasPreviousPage
                        startCursor
                    }
                    nodes {${LANE_NOTE_FIELDS}}
                }
            }
        }
    }
`;

/**
 * Issue fields shared by project-scoped and assignee-scoped Fleet activity reads.
 * @type {String}
 */
const ACTIVITY_ISSUE_FIELDS = `
    iid
    title
    description
    state
    webUrl
    reference(full: true)
    createdAt
    updatedAt
    closedAt
    author { username }
    assignees { nodes { username } }
    labels { nodes { title } }
`;

/**
 * Lists recent issues (all states, newest updated first) in a GitLab project for the Fleet
 * activity stream.
 * @type {String}
 */
export const LIST_PROJECT_ACTIVITY_ISSUES = `
    query ListProjectActivityIssues($fullPath: ID!, $first: Int) {
        project(fullPath: $fullPath) {
            fullPath
            issues(state: all, sort: UPDATED_DESC, first: $first) {
                nodes {${ACTIVITY_ISSUE_FIELDS}}
            }
        }
    }
`;

/**
 * Lists recent issues assigned to the given GitLab usernames when no project is bound on a seat's
 * `forgeHost`.
 * @type {String}
 */
export const LIST_ASSIGNED_ACTIVITY_ISSUES = `
    query ListAssignedActivityIssues($assigneeUsernames: [String!], $first: Int) {
        issues(state: all, assigneeUsernames: $assigneeUsernames, sort: UPDATED_DESC, first: $first) {
            nodes {${ACTIVITY_ISSUE_FIELDS}}
        }
    }
`;
