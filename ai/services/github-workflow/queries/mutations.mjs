/**
 * GraphQL mutation definitions for GitHub issues.
 *
 * This module contains all mutations for modifying GitHub issues via the GraphQL API.
 *
 * @module Neo.ai.mcp.server.github-workflow.queries.mutations
 * @ignoreDocs
 */

/**
 * @summary Shared return fields for body/comment/discussion update mutations.
 * @type {String}
 */
const UPDATED_NODE_FIELDS = `
  id
  url
  updatedAt
`;

/**
 * @summary Shared return fields for comment creation mutations.
 * @type {String}
 */
const CREATED_NODE_FIELDS = `
  id
  url
  createdAt
`;

/**
 * @summary Shared return fields for pull-request review create and update mutations.
 * @type {String}
 */
const REVIEW_MUTATION_FIELDS = `
  id
  url
  state
  submittedAt
`;

/**
 * @summary Shared ownership fields read before body-replace or issue-close authorization checks.
 * @type {String}
 */
const TARGET_OWNERSHIP_FIELDS = `
  author {
    login
  }
  assignees(first: 20) {
    nodes {
      login
    }
  }
`;

/**
 * @summary Shared target fields read before replacing an issue or pull-request Markdown body.
 * @type {String}
 */
const BODY_TARGET_FIELDS = `
  id
  number
  body
  url
`;

/**
 * @summary Shared issue close-state fields reused by {@link GET_ISSUE_CLOSE_TARGET} and {@link CLOSE_ISSUE}.
 * @type {String}
 */
const CLOSE_ISSUE_STATE_FIELDS = `
  id
  url
  closed
  stateReason(enableDuplicate: true)
`;

/**
 * @summary Shared parent-item identity fields resolved from global comment or review node IDs.
 * @type {String}
 */
const PARENT_REPO_FIELDS = `
  number
  repository { nameWithOwner }
`;

/**
 * @summary Shared payload selection returned by add/remove sub-issue mutations.
 * @type {String}
 */
const SUB_ISSUE_RESULT_FIELDS = `
  issue {
    number
    title
  }
  subIssue {
    number
    title
    parent {
      number
      title
    }
  }
`;

/**
 * @summary Builds an `addBlockedBy` or `removeBlockedBy` relationship mutation document.
 * @param {String} operationName GraphQL operation name.
 * @param {String} mutationName GraphQL mutation field name.
 * @returns {String}
 */
function buildBlockedByMutation(operationName, mutationName) {
    return `
    mutation ${operationName}($issueId: ID!, $blockingIssueId: ID!) {
        ${mutationName}(input: {issueId: $issueId, blockingIssueId: $blockingIssueId}) {
            issue {
                number
                title
            }
            blockingIssue {
                number
                title
            }
        }
    }
`;
}

/**
 * @summary Builds an `addLabelsToLabelable` or `removeLabelsFromLabelable` mutation document.
 * @param {String} operationName GraphQL operation name.
 * @param {String} mutationName GraphQL mutation field name.
 * @returns {String}
 */
function buildLabelMutation(operationName, mutationName) {
    return `
    mutation ${operationName}($labelableId: ID!, $labelIds: [ID!]!) {
        ${mutationName}(input: {labelableId: $labelableId, labelIds: $labelIds}) {
            clientMutationId
        }
    }
`;
}

/**
 * @summary Builds an `addSubIssue` or `removeSubIssue` relationship mutation document.
 * @param {String} operationName GraphQL operation name.
 * @param {String} mutationName GraphQL mutation field name.
 * @param {Boolean} [includeOptionalInputs=false] Include nullable `$subIssueId`, `$subIssueUrl`, and `$replaceParent`.
 * @returns {String}
 */
function buildSubIssueMutation(operationName, mutationName, includeOptionalInputs = false) {
    const vars = includeOptionalInputs
        ? '$issueId: ID!, $subIssueId: ID, $subIssueUrl: String, $replaceParent: Boolean'
        : '$issueId: ID!, $subIssueId: ID!';
    const input = includeOptionalInputs
        ? 'issueId: $issueId, subIssueId: $subIssueId, subIssueUrl: $subIssueUrl, replaceParent: $replaceParent'
        : 'issueId: $issueId, subIssueId: $subIssueId';

    return `
    mutation ${operationName}(${vars}) {
        ${mutationName}(input: {${input}}) {
            ${SUB_ISSUE_RESULT_FIELDS}
        }
    }
`;
}

/**
 * @summary Builds a viewer + repository target-read query used before authorized issue/PR mutations.
 * @param {String} operationName GraphQL operation name.
 * @param {String} targetField Repository field name (`issue` or `pullRequest`).
 * @param {String} fields Leading target fields selected before {@link TARGET_OWNERSHIP_FIELDS}.
 * @returns {String}
 */
function buildTargetReadQuery(operationName, targetField, fields) {
    return `
  query ${operationName}($owner: String!, $repo: String!, $number: Int!) {
    viewer {
      login
    }
    repository(owner: $owner, name: $repo) {
      ${targetField}(number: $number) {
        ${fields}
        ${TARGET_OWNERSHIP_FIELDS}
      }
    }
  }
`;
}

/**
 * @summary Builds a global `node(id: ...)` inline-fragment lookup query.
 * @param {String} operationName GraphQL operation name.
 * @param {String} idVar Variable name holding the global node ID without `$`.
 * @param {String} typeName Concrete GraphQL type name for `... on <typeName>`.
 * @param {String} selection Fields selected inside the inline fragment.
 * @param {String} [extraVars=''] Additional variable declarations appended after `$<idVar>: ID!`.
 * @returns {String}
 */
function buildNodeQuery(operationName, idVar, typeName, selection, extraVars = '') {
    const vars = extraVars ? `$${idVar}: ID!, ${extraVars}` : `$${idVar}: ID!`;

    return `
  query ${operationName}(${vars}) {
    node(id: $${idVar}) {
      ... on ${typeName} {
        ${selection}
      }
    }
  }
`;
}

/**
 * @summary Builds a single-target `(id, body)` GraphQL mutation document.
 * @param {String} operationName GraphQL operation name.
 * @param {String} idVar Target node ID variable name without `$`.
 * @param {String} mutationName GraphQL mutation field name.
 * @param {String} returnField Returned payload object field name.
 * @param {Object} [options]
 * @param {String} [options.inputIdKey=idVar] Input object key receiving `$<idVar>`.
 * @param {String} [options.returnFields=UPDATED_NODE_FIELDS] Selection returned inside `returnField`.
 * @returns {String}
 */
function buildBodyMutation(operationName, idVar, mutationName, returnField, {
    inputIdKey   = idVar,
    returnFields = UPDATED_NODE_FIELDS
} = {}) {
    return `
  mutation ${operationName}($${idVar}: ID!, $body: String!) {
    ${mutationName}(input: {${inputIdKey}: $${idVar}, body: $body}) {
      ${returnField} {
        ${returnFields}
      }
    }
  }
`;
}

/**
 * Mutation to add a "blocked by" relationship to an issue.
 *
 * Variables required:
 * - $issueId: ID! - The global GraphQL ID of the issue being blocked
 * - $blockingIssueId: ID! - The global GraphQL ID of the issue that blocks it
 */
export const ADD_BLOCKED_BY = buildBlockedByMutation('AddBlockedBy', 'addBlockedBy');

/**
 * Mutation to add a comment to a subject (issue or PR).
 *
 * Returns the new comment's `id`, `url`, and `createdAt` so the caller can surface
 * the canonical identifier for A2A propagation patterns. Comment-ID hand-off via
 * mailbox DMs lets the recipient fetch just that comment through `get_conversation`
 * with the `comment_id` param instead of re-fetching the whole thread.
 *
 * Variables required:
 * - $subjectId: ID! - The global ID of the issue or PR
 * - $body: String! - The comment body
 */
export const ADD_COMMENT = `
  mutation AddComment($subjectId: ID!, $body: String!) {
    addComment(input: {subjectId: $subjectId, body: $body}) {
      commentEdge {
        node {
          ${CREATED_NODE_FIELDS}
        }
      }
    }
  }
`;

/**
 * Mutation to add labels to a "labelable" item (issue or PR).
 *
 * Variables required:
 * - $labelableId: ID! - The global GraphQL ID of the issue or PR
 * - $labelIds: [ID!]! - An array of global GraphQL IDs for the labels to add
 */
export const ADD_LABELS = buildLabelMutation('AddLabels', 'addLabelsToLabelable');

/**
 * Mutation to create a new discussion.
 *
 * Variables required:
 * - $repositoryId: ID! - The global GraphQL ID of the repository
 * - $categoryId: ID! - The global GraphQL ID of the discussion category
 * - $title: String! - The discussion title
 * - $body: String! - The discussion body
 */
export const CREATE_DISCUSSION = `
  mutation CreateDiscussion($repositoryId: ID!, $categoryId: ID!, $title: String!, $body: String!) {
    createDiscussion(input: {repositoryId: $repositoryId, categoryId: $categoryId, title: $title, body: $body}) {
      discussion {
        id
        number
        url
      }
    }
  }
`;

/**
 * Mutation to add a sub-issue to a parent issue.
 *
 * Variables required:
 * - $issueId: ID! - The global GraphQL ID of the parent issue
 * - $subIssueId: ID - The global GraphQL ID of the sub-issue (use this OR subIssueUrl)
 * - $subIssueUrl: String - The URL of the sub-issue (use this OR subIssueId)
 * - $replaceParent: Boolean - If true, replaces the sub-issue's existing parent (default: false)
 */
export const ADD_SUB_ISSUE = buildSubIssueMutation('AddSubIssue', 'addSubIssue', true);

/**
 * Two-step mutation pattern for updating an issue.
 *
 * Step 1: Get the issue's GraphQL ID (required for mutations)
 * Step 2: Use updateIssue mutation with the ID
 *
 * This is necessary because GitHub's GraphQL API requires the global node ID,
 * not just the issue number.
 */

/**
 * Query to fetch an issue's GraphQL ID.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $number: Int!
 */
export const GET_ISSUE_ID = `
  query GetIssueId($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        id
        comments {
          totalCount
        }
      }
    }
  }
`;

/**
 * Query to fetch an issue's body, author, assignees, and authenticated viewer login before
 * replacing the issue body via `update_issue_body`.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $number: Int!
 */
export const GET_ISSUE_BODY_TARGET = buildTargetReadQuery('GetIssueBodyTarget', 'issue', BODY_TARGET_FIELDS);

/**
 * Query to fetch a pull request's body, author, assignees, and authenticated viewer login
 * before replacing the pull request body via `update_issue_body`.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $number: Int!
 */
export const GET_PULL_REQUEST_BODY_TARGET = buildTargetReadQuery('GetPullRequestBodyTarget', 'pullRequest', BODY_TARGET_FIELDS);

/**
 * Mutation to replace an existing issue's Markdown body.
 *
 * Variables required:
 * - $id: ID! - The global node ID of the issue to update
 * - $body: String! - The replacement Markdown body
 */
export const UPDATE_ISSUE_BODY = buildBodyMutation('UpdateIssueBody', 'id', 'updateIssue', 'issue');

/**
 * Mutation to replace an existing pull request's Markdown body.
 *
 * Variables required:
 * - $id: ID! - The global node ID of the pull request to update
 * - $body: String! - The replacement Markdown body
 */
export const UPDATE_PULL_REQUEST_BODY = buildBodyMutation('UpdatePullRequestBody', 'id', 'updatePullRequest', 'pullRequest', {inputIdKey: 'pullRequestId'});

/**
 * Query to fetch an issue's closed state, author, assignees, and the authenticated viewer login
 * before closing it via `manage_issue_state`. The author-or-assignee rule compares the logins; an
 * already-closed issue is answered from this read alone.
 *
 * `enableDuplicate` makes GitHub report a duplicate as `DUPLICATE`; without it the same issue
 * reads as `NOT_PLANNED`.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $number: Int!
 */
export const GET_ISSUE_CLOSE_TARGET = buildTargetReadQuery('GetIssueCloseTarget', 'issue', CLOSE_ISSUE_STATE_FIELDS);

/**
 * Mutation to close an issue with a reason.
 *
 * Variables required:
 * - $issueId: ID! - The global node ID of the issue to close
 * - $stateReason: IssueClosedStateReason! - COMPLETED, NOT_PLANNED or DUPLICATE
 * - $duplicateIssueId: ID - DUPLICATE only: the global node ID of the surviving issue
 */
export const CLOSE_ISSUE = `
  mutation CloseIssue($issueId: ID!, $stateReason: IssueClosedStateReason!, $duplicateIssueId: ID) {
    closeIssue(input: {issueId: $issueId, stateReason: $stateReason, duplicateIssueId: $duplicateIssueId}) {
      issue {
        ${CLOSE_ISSUE_STATE_FIELDS}
      }
    }
  }
`;

/**
 * Builds a query that resolves several issues' open/closed state in ONE round trip.
 *
 * Aliased per number rather than issued per issue, because the cost objection to checking A+FU
 * follow-up ownership at admission was N lookups per approval. One batched request answers any
 * number of them, and the caller only issues it when an approval actually carries follow-up items —
 * so a plain APPROVE, the default merge-safe terminal, pays nothing.
 *
 * A number GitHub does not know returns `null` for its alias, which is the signal for "no such issue"
 * rather than an error the caller has to distinguish.
 *
 * @param {Number[]} numbers Issue numbers to resolve.
 * @returns {String} A GraphQL document with one aliased `issue` field per number.
 */
export const buildIssueStatesQuery = numbers => `
  query IssueStates($owner: String!, $repo: String!) {
    repository(owner: $owner, name: $repo) {
${numbers.map(number => `      issue${number}: issue(number: ${number}) { number state }`).join('\n')}
    }
  }
`;

/**
 * Builds one bounded GraphQL query resolving a pull request's closing issue references and each
 * explicitly routed architecture-debt target via `issueOrPullRequest` so issues, pull requests,
 * and absent targets remain distinguishable in a single read.
 *
 * @param {Number[]} numbers Validated positive integer issue numbers from `architectureDebtRoutes`.
 * @returns {String} GraphQL query expecting `$owner`, `$repo`, and `$prNumber`.
 */
export const buildArchitectureDebtRoutesQuery = numbers => `
  query ArchitectureDebtRoutes($owner: String!, $repo: String!, $prNumber: Int!) {
    repository(owner: $owner, name: $repo) {
      nameWithOwner
      pullRequest(number: $prNumber) {
        number
        closingIssuesReferences(first: 100) {
          pageInfo {
            hasNextPage
          }
          nodes {
            number
            repository {
              nameWithOwner
            }
          }
        }
      }
${numbers.map(number => `      t${number}: issueOrPullRequest(number: ${number}) { __typename ... on Issue { number state } ... on PullRequest { number } }`).join('\n')}
    }
  }
`;

/**
 * Mutation to remove a "blocked by" relationship from an issue.
 *
 * Variables required:
 * - $issueId: ID! - The global GraphQL ID of the blocked issue
 * - $blockingIssueId: ID! - The global GraphQL ID of the blocking issue to remove
 */
export const REMOVE_BLOCKED_BY = buildBlockedByMutation('RemoveBlockedBy', 'removeBlockedBy');

/**
 * Mutation to remove labels from a "labelable" item (issue or PR).
 *
 * Variables required:
 * - $labelableId: ID! - The global GraphQL ID of the issue or PR
 * - $labelIds: [ID!]! - An array of global GraphQL IDs for the labels to remove
 */
export const REMOVE_LABELS = buildLabelMutation('RemoveLabels', 'removeLabelsFromLabelable');

/**
 * Mutation to remove a sub-issue from a parent issue.
 *
 * Variables required:
 * - $issueId: ID! - The global GraphQL ID of the parent issue
 * - $subIssueId: ID! - The global GraphQL ID of the sub-issue to remove
 */
export const REMOVE_SUB_ISSUE = buildSubIssueMutation('RemoveSubIssue', 'removeSubIssue');

/**
 * Mutation to update an existing comment.
 *
 * Variables required:
 * - $commentId: ID! - The global ID of the comment to update
 * - $body: String! - The new comment body
 */
export const UPDATE_COMMENT = buildBodyMutation('UpdateComment', 'commentId', 'updateIssueComment', 'issueComment', {inputIdKey: 'id'});

/**
 * Resolves the repository + parent number behind one global IssueComment node before update.
 * A global node ID is not repository authority: the caller's selected repo must match the node's
 * actual parent before the mutation is allowed to run.
 *
 * Variables required:
 * - $commentId: ID! - The global ID of the comment to inspect
 */
export const GET_ISSUE_COMMENT_TARGET = buildNodeQuery('GetIssueCommentTarget', 'commentId', 'IssueComment', `
  id
  issue {
    ${PARENT_REPO_FIELDS}
  }
  pullRequest {
    ${PARENT_REPO_FIELDS}
  }
`);

/**
 * Mutation to add a new comment to a discussion.
 *
 * Variables required:
 * - $discussionId: ID! - The global ID of the discussion
 * - $body: String! - The comment body
 */
export const ADD_DISCUSSION_COMMENT = buildBodyMutation('AddDiscussionComment', 'discussionId', 'addDiscussionComment', 'comment', {returnFields: CREATED_NODE_FIELDS});

/**
 * Mutation to update an existing comment on a discussion.
 *
 * Variables required:
 * - $commentId: ID! - The global ID of the discussion comment to update
 * - $body: String! - The new comment body
 */
export const UPDATE_DISCUSSION_COMMENT = buildBodyMutation('UpdateDiscussionComment', 'commentId', 'updateDiscussionComment', 'comment', {
    returnFields: `${UPDATED_NODE_FIELDS}  discussion {\n    number\n    closed\n  }\n`
});

/**
 * Resolves the repository + Discussion number and closed state behind one global DiscussionComment node.
 * The selected repository is checked before a comment update can use the global node ID.
 *
 * Variables required:
 * - $commentId: ID! - The global ID of the Discussion comment to inspect
 */
export const GET_DISCUSSION_COMMENT_TARGET = buildNodeQuery('GetDiscussionCommentTarget', 'commentId', 'DiscussionComment', `
  id
  discussion {
    ${PARENT_REPO_FIELDS}
    closed
  }
`);

/**
 * Mutation to update an existing discussion's body.
 *
 * Variables required:
 * - $discussionId: ID! - The global node ID of the discussion to update
 * - $body: String! - The new discussion body
 */
export const UPDATE_DISCUSSION = buildBodyMutation('UpdateDiscussion', 'discussionId', 'updateDiscussion', 'discussion', {
    returnFields: `${UPDATED_NODE_FIELDS}  closed\n`
});

/**
 * Mutation to close a discussion with a reason.
 *
 * Variables required:
 * - $discussionId: ID! - The global node ID of the discussion to close
 * - $reason: DiscussionCloseReason! - RESOLVED, OUTDATED or DUPLICATE
 */
export const CLOSE_DISCUSSION = `
  mutation CloseDiscussion($discussionId: ID!, $reason: DiscussionCloseReason!) {
    closeDiscussion(input: {discussionId: $discussionId, reason: $reason}) {
      discussion {
        id
        url
        closed
        stateReason
      }
    }
  }
`;

/**
 * Query to fetch an org-level ProjectV2's GraphQL node ID and its field schema.
 *
 * GitHub Projects v2 uses opaque node IDs (PVT_*) that the GraphQL mutations require —
 * project numbers are user-facing only. This query maps project number → node ID and
 * also surfaces field metadata (single-select fields + their option IDs) so callers
 * can resolve `fieldName + value` strings to the IDs needed by `updateProjectV2ItemFieldValue`.
 *
 * Variables required:
 * - $owner: String! - The org/user login that owns the project
 * - $number: Int!   - The user-facing project number (e.g., 12 for "v13 Release")
 */
export const GET_PROJECT_V2_METADATA = `
    query GetProjectV2Metadata($owner: String!, $number: Int!) {
        organization(login: $owner) {
            projectV2(number: $number) {
                id
                title
                fields(first: 50) {
                    nodes {
                        ... on ProjectV2SingleSelectField {
                            id
                            name
                            options {
                                id
                                name
                            }
                        }
                        ... on ProjectV2Field {
                            id
                            name
                        }
                    }
                }
            }
        }
    }
`;

/**
 * Mutation to add an existing issue (or PR) to a ProjectV2 board.
 *
 * Substrate-correct replacement for the `release:v*` label-as-project-proxy pattern.
 * Labels are categorization primitives; projects are first-class membership primitives — they
 * are independent GitHub concepts that cannot be reduced to one another without structural drift.
 *
 * Variables required:
 * - $projectId: ID! - The global GraphQL ID of the project (PVT_*)
 * - $contentId: ID! - The global GraphQL ID of the issue or PR to add
 *
 * Returns the new project item's `id` (PVTI_*) so callers can chain field-value updates.
 */
export const ADD_PROJECT_V2_ITEM = `
    mutation AddProjectV2Item($projectId: ID!, $contentId: ID!) {
        addProjectV2ItemById(input: {projectId: $projectId, contentId: $contentId}) {
            item {
                id
            }
        }
    }
`;

/**
 * Mutation to remove an item from a ProjectV2 board.
 *
 * Variables required:
 * - $projectId: ID! - The global GraphQL ID of the project (PVT_*)
 * - $itemId: ID!    - The global GraphQL ID of the project item to remove (PVTI_*)
 */
export const DELETE_PROJECT_V2_ITEM = `
    mutation DeleteProjectV2Item($projectId: ID!, $itemId: ID!) {
        deleteProjectV2Item(input: {projectId: $projectId, itemId: $itemId}) {
            deletedItemId
        }
    }
`;

/**
 * Query to find a ProjectV2 item by its content (issue/PR) within a project.
 *
 * Used to translate `(projectId, contentId)` → `itemId` for remove + update_field actions
 * when the caller has the issue number but not the project-item ID.
 *
 * Variables required:
 * - $projectId: ID! - The project node ID (PVT_*)
 * - $contentId: ID! - The issue/PR node ID
 * - $after: String  - Pagination cursor (optional)
 */
export const FIND_PROJECT_V2_ITEM_BY_CONTENT = buildNodeQuery('FindProjectV2ItemByContent', 'projectId', 'ProjectV2', `
  items(first: 100, after: $after) {
    pageInfo {
      endCursor
      hasNextPage
    }
    nodes {
      id
      content {
        ... on Issue { id number }
        ... on PullRequest { id number }
      }
    }
  }
`, '$after: String');

/**
 * Mutation to update a single-select field value on a ProjectV2 item.
 *
 * Used by `manage_issue_projects` action:'update_field' to set things like Status,
 * Priority, etc. The field and option IDs are resolved upstream via GET_PROJECT_V2_METADATA.
 *
 * Variables required:
 * - $projectId: ID! - The project node ID (PVT_*)
 * - $itemId: ID!    - The project item node ID (PVTI_*)
 * - $fieldId: ID!   - The field node ID (PVTF_*)
 * - $optionId: String! - The single-select option ID
 */
export const UPDATE_PROJECT_V2_ITEM_SINGLE_SELECT = `
    mutation UpdateProjectV2ItemSingleSelect(
        $projectId: ID!
        $itemId: ID!
        $fieldId: ID!
        $optionId: String!
    ) {
        updateProjectV2ItemFieldValue(input: {
            projectId: $projectId
            itemId: $itemId
            fieldId: $fieldId
            value: {singleSelectOptionId: $optionId}
        }) {
            projectV2Item {
                id
            }
        }
    }
`;

/**
 * Query to fetch a pull request's GraphQL node ID.
 *
 * The `addPullRequestReview` mutation requires the global node ID (PR_*), not the
 * user-facing PR number. This query maps `(owner, repo, number)` → `pullRequest.id`
 * so callers can submit the formal-state review in a single round-trip after
 * resolving the id once.
 *
 * Variables required:
 * - $activationIssueNumber: Int!
 * - $homeOwner:             String!
 * - $homeRepo:              String!
 * - $owner:                 String!
 * - $repo:                  String!
 * - $prNumber:              Int!
 */
export const GET_PULL_REQUEST_ID = `
  query GetPullRequestId(
    $activationIssueNumber: Int!
    $homeOwner: String!
    $homeRepo: String!
    $owner: String!
    $repo: String!
    $prNumber: Int!
  ) {
    viewer { __typename login databaseId }
    homeRepository: repository(owner: $homeOwner, name: $homeRepo) {
      activationIssue: issue(number: $activationIssueNumber) {
        id
        closedByPullRequestsReferences(first: 100, includeClosedPrs: true) {
          totalCount
          nodes {
            id
            number
            state
            mergedAt
            baseRefName
          }
          pageInfo {
            hasNextPage
          }
        }
      }
    }
    targetRepository: repository(owner: $owner, name: $repo) {
      pullRequest(number: $prNumber) {
        authorAssociation
        author { __typename }
        body
        createdAt
        id
        headRefOid
        reviewDecision
        reviews(last: 100) {
          nodes {
            body
            id
            state
            submittedAt
            url
            databaseId
            author {
              __typename
              login
              ... on User { databaseId }
            }
            commit {
              oid
            }
          }
          pageInfo {
            hasPreviousPage
          }
        }
      }
    }
  }
`;

/**
 * Query one submitted review before a body-only update.
 *
 * The managed review-budget audit lives in the review body because GitHub exposes no
 * custom immutable metadata field on a review. Reading the current body before update
 * lets the managed path refuse edits that would erase terminal or budget provenance. The
 * pull request's reviews come along because a Round-2 body must cite one of them, as on create.
 *
 * Variables required:
 * - $reviewId: ID! - GraphQL node ID of the submitted pull-request review.
 */
export const GET_PULL_REQUEST_REVIEW = buildNodeQuery('GetPullRequestReview', 'reviewId', 'PullRequestReview', `
  body
  id
  state
  pullRequest {
    ${PARENT_REPO_FIELDS}
    reviews(last: 100) {
      nodes {
        body
        id
        state
        url
        databaseId
      }
    }
  }
`);

/**
 * Mutation to create a formal pull request review with a GitHub review-state transition.
 *
 * Atomic alternative to the historical two-step `manage_issue_comment` → `gh pr review`
 * chain. Single call posts the substantive review body AND flips GitHub's
 * `reviewDecision` surface. This keeps review prose and formal review state bound
 * to one API operation, preventing comments that look like reviews while leaving
 * GitHub's merge-gate state unchanged.
 *
 * `event` is GitHub's `PullRequestReviewEvent` enum: APPROVE, REQUEST_CHANGES, COMMENT.
 * (PENDING and DISMISS are deliberately out of scope; PENDING creates a draft,
 *  DISMISS is a follow-up operation on an existing review.)
 *
 * Variables required:
 * - $pullRequestId: ID!                       — The GraphQL node ID of the PR (resolve via GET_PULL_REQUEST_ID)
 * - $body:          String!                   — The review body
 * - $event:         PullRequestReviewEvent!   — APPROVE | REQUEST_CHANGES | COMMENT
 * - $commitOID:     GitObjectID               — Optional commit OID binding the review to a verified head
 */
export const ADD_PULL_REQUEST_REVIEW = `
  mutation AddPullRequestReview(
    $pullRequestId: ID!
    $body: String!
    $event: PullRequestReviewEvent!
    $commitOID: GitObjectID
  ) {
    addPullRequestReview(input: {
      pullRequestId: $pullRequestId
      body: $body
      event: $event
      commitOID: $commitOID
    }) {
      pullRequestReview {
        ${REVIEW_MUTATION_FIELDS}
        databaseId
      }
    }
  }
`;

/**
 * Mutation to update an existing pull request review's body.
 *
 * Companion to `ADD_PULL_REQUEST_REVIEW` for the `update` action — the GitHub API
 * allows updating a review's body after submission but does NOT allow changing
 * its state (APPROVED/CHANGES_REQUESTED/COMMENTED). State transitions require
 * dismissing + re-submitting; that's a separate operation deliberately out of
 * scope for the v1 `manage_pr_review` surface.
 *
 * Variables required:
 * - $pullRequestReviewId: ID!     — The GraphQL node ID of the existing review (PRR_*)
 * - $body:                String! — The updated review body
 */
export const UPDATE_PULL_REQUEST_REVIEW = buildBodyMutation('UpdatePullRequestReview', 'pullRequestReviewId', 'updatePullRequestReview', 'pullRequestReview', {returnFields: REVIEW_MUTATION_FIELDS});
