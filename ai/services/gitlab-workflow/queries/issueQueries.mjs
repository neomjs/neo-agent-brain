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

const LANE_ISSUE_FIELDS = `
    iid
    title
    state
    webUrl
    reference(full: true)
    createdAt
    updatedAt
    assignees { nodes { username } }
    notes(filter: ONLY_COMMENTS, last: 50) {
        nodes {
            id
            body
            createdAt
            system
            author { username }
        }
    }
`;

/**
 * Lists a project's open issues with assignees and recent non-system comments for Fleet lane reads.
 * @type {String}
 */
export const LIST_PROJECT_LANE_ISSUES = `
    query ListProjectLaneIssues($fullPath: ID!, $first: Int) {
        project(fullPath: $fullPath) {
            fullPath
            issues(state: opened, first: $first, sort: UPDATED_DESC) {
                nodes {${LANE_ISSUE_FIELDS}}
            }
        }
    }
`;

/**
 * Lists open issues assigned to the given usernames across the GitLab instance when no project is bound.
 * @type {String}
 */
export const LIST_ASSIGNED_LANE_ISSUES = `
    query ListAssignedLaneIssues($assigneeUsernames: [String!], $first: Int) {
        issues(state: opened, assigneeUsernames: $assigneeUsernames, first: $first, sort: UPDATED_DESC) {
            nodes {${LANE_ISSUE_FIELDS}}
        }
    }
`;
