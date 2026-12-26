/**
 * @summary GitLab GraphQL query constants and shared fragments for issue read and lookup operations.
 */

/**
 * Core issuable scalar fields shared across issue and merge-request read queries.
 * @type {String}
 */
export const BASE_ISSUABLE_FIELDS = `
    iid
    title
    state
    webUrl
    createdAt
    updatedAt
`;

/**
 * Forward cursor pagination block shared across GitLab issue and merge-request connection queries.
 * @type {String}
 */
export const FORWARD_PAGE_INFO = 'pageInfo { hasNextPage endCursor }';

/**
 * @summary Builds a GitLab connection block with optional forward pagination cursors.
 * @param {String}  field         GraphQL connection field name.
 * @param {String}  args          Field argument list.
 * @param {String}  fields        Selected node fields.
 * @param {Boolean} [paged=false] Whether to select `FORWARD_PAGE_INFO`.
 * @returns {String}
 */
export const buildPagedConnection = (field, args, fields, paged=false) => `
    ${field}(${args}) {
        ${paged ? `${FORWARD_PAGE_INFO}\n        ` : ''}nodes {${fields}}
    }
`;

/**
 * @summary Builds a project-scoped global-id lookup query for an issue or merge request by `iid`.
 * @param {String} operationName GraphQL operation name.
 * @param {String} resourceField Project field (`'issue'` | `'mergeRequest'`).
 * @returns {String}
 */
export const buildProjectGidQuery = (operationName, resourceField) => `
    query ${operationName}($fullPath: ID!, $iid: String!) {
        project(fullPath: $fullPath) {
            ${resourceField}(iid: $iid) { id }
        }
    }
`;

/**
 * @summary Builds a project-scoped list query wrapping a single connection field.
 * @param {String}  operationName    GraphQL operation name.
 * @param {String}  varDecls         Query variable declarations after `$fullPath: ID!`.
 * @param {String}  field            Connection field name (`'issues'` | `'mergeRequests'`).
 * @param {String}  args             Connection argument list.
 * @param {String}  fields           Selected node fields.
 * @param {Object}  [options={}]
 * @param {Boolean} [options.paged=false]           Whether to select `FORWARD_PAGE_INFO`.
 * @param {Boolean} [options.includeFullPath=false] Whether to select `project.fullPath`.
 * @returns {String}
 */
export const buildProjectListQuery = (operationName, varDecls, field, args, fields, {paged=false, includeFullPath=false}={}) => `
    query ${operationName}($fullPath: ID!, ${varDecls}) {
        project(fullPath: $fullPath) {${includeFullPath ? '\n            fullPath' : ''}
            ${buildPagedConnection(field, args, fields, paged)}
        }
    }
`;

/**
 * Lists a project's issues with optional state / label / assignee filters.
 * @type {String}
 */
export const LIST_ISSUES = buildProjectListQuery(
    'ListIssues',
    '$state: IssuableState, $first: Int, $labelName: [String!], $assigneeUsernames: [String!]',
    'issues',
    'state: $state, first: $first, labelName: $labelName, assigneeUsernames: $assigneeUsernames',
    `${BASE_ISSUABLE_FIELDS}
                    labels    { nodes { title } }
                    assignees { nodes { username } }`
);

/**
 * Resolves an issue `iid` to its opaque global id (`gid://gitlab/Issue/...`) for `createNote`.
 * @type {String}
 */
export const GET_ISSUE_GID = buildProjectGidQuery('GetIssueGid', 'issue');

/**
 * Resolves a project's label names to their opaque global ids for label mutations.
 * @type {String}
 */
export const GET_PROJECT_LABEL_IDS = `
    query GetProjectLabelIds($fullPath: ID!) {
        project(fullPath: $fullPath) {
            labels { nodes { id title } }
        }
    }
`;

/**
 * @summary Builds the backward-paginated non-system comments connection used by Fleet lane reads.
 * @param {String} args Connection arguments (e.g. `'last: $notesLimit'`).
 * @returns {String}
 */
const buildLaneNotes = args => `
    notes(filter: ONLY_COMMENTS, ${args}) {
        pageInfo { hasPreviousPage startCursor }
        nodes {
            id
            body
            createdAt
            system
            author { username }
        }
    }
`;

const LANE_ISSUE_FIELDS = `
    ${BASE_ISSUABLE_FIELDS}
    reference(full: true)
    assignees { nodes { username } }
    ${buildLaneNotes('last: $notesLimit')}
`;

const ACTIVITY_ISSUE_FIELDS = `
    ${BASE_ISSUABLE_FIELDS}
    description
    reference(full: true)
    closedAt
    author { username }
    assignees { nodes { username } }
    labels { nodes { title } }
`;

/**
 * Lists a project's open issues with assignees, recent non-system comments, and page coverage
 * cursors for Fleet lane reads.
 * @type {String}
 */
export const LIST_PROJECT_LANE_ISSUES = buildProjectListQuery(
    'ListProjectLaneIssues',
    '$first: Int = 50, $after: String, $notesLimit: Int = 50',
    'issues',
    'state: opened, first: $first, after: $after, sort: UPDATED_DESC',
    LANE_ISSUE_FIELDS,
    {paged: true, includeFullPath: true}
);

/**
 * Lists open issues assigned to the given usernames across the GitLab instance when no project is
 * bound, carrying issue and note page coverage cursors.
 * @type {String}
 */
export const LIST_ASSIGNED_LANE_ISSUES = `
    query ListAssignedLaneIssues($assigneeUsernames: [String!], $first: Int = 50, $after: String, $notesLimit: Int = 50) {
        ${buildPagedConnection('issues', 'state: opened, assigneeUsernames: $assigneeUsernames, first: $first, after: $after, sort: UPDATED_DESC', LANE_ISSUE_FIELDS, true)}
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
            issue(iid: $iid) {${buildLaneNotes('last: $last, before: $before')}}
        }
    }
`;

/**
 * Lists recent issues (all states, newest updated first) in a GitLab project for the Fleet
 * activity stream.
 * @type {String}
 */
export const LIST_PROJECT_ACTIVITY_ISSUES = buildProjectListQuery(
    'ListProjectActivityIssues',
    '$first: Int',
    'issues',
    'state: all, sort: UPDATED_DESC, first: $first',
    ACTIVITY_ISSUE_FIELDS,
    {includeFullPath: true}
);

/**
 * Lists recent issues assigned to the given GitLab usernames when no project is bound on a seat's
 * `forgeHost`.
 * @type {String}
 */
export const LIST_ASSIGNED_ACTIVITY_ISSUES = `
    query ListAssignedActivityIssues($assigneeUsernames: [String!], $first: Int) {
        ${buildPagedConnection('issues', 'state: all, assigneeUsernames: $assigneeUsernames, sort: UPDATED_DESC, first: $first', ACTIVITY_ISSUE_FIELDS)}
    }
`;
