/**
 * GraphQL queries for GitHub Discussions.
 *
 * @module Neo.ai.mcp.server.github-workflow.queries.discussionQueries
 */

/**
 * @summary Shared cursor-pagination `pageInfo` selection for discussion connections.
 * @type {String}
 */
const PAGE_INFO_FIELDS = `
  pageInfo {
    hasNextPage
    endCursor
  }
`;

/**
 * @summary Shared authored-content fields reused across discussion comments and replies.
 * @type {String}
 */
const AUTHORED_CONTENT_FIELDS = `
  author {
    login
  }
  authorAssociation
  body
  createdAt
`;

/**
 * @summary Shared comment and reply entry fields for {@link GET_DISCUSSION_CONVERSATION}.
 * @type {String}
 */
const CONVERSATION_ENTRY_FIELDS = `
  ${AUTHORED_CONTENT_FIELDS}
  updatedAt
  url
  isAnswer
`;

/**
 * @summary Shared comment and reply entry fields for discussion synchronization and pagination queries.
 * @type {String}
 */
const SYNC_ENTRY_FIELDS = `
  ${AUTHORED_CONTENT_FIELDS}
  isAnswer
`;

/**
 * @summary Shared discussion author, trust-association, and category metadata fields.
 * @type {String}
 */
const DISCUSSION_METADATA_FIELDS = `
  author {
    login
  }
  authorAssociation
  category {
    name
  }
`;

/**
 * @summary Wraps a repository-scoped selection in a standard `$owner`/`$repo` GraphQL query document.
 * @param {String} operationName GraphQL operation name.
 * @param {String} extraVars Additional variable declarations appended after `$owner` and `$repo`.
 * @param {String} selection Fields selected inside `repository(owner: $owner, name: $repo)`.
 * @param {Object} [options]
 * @param {Boolean} [options.includeViewerLogin=false] Include `viewer { login }` before `repository`.
 * @returns {String}
 */
function buildRepositoryQuery(operationName, extraVars, selection, {includeViewerLogin = false} = {}) {
    const vars   = extraVars ? `$owner: String!, $repo: String!, ${extraVars}` : '$owner: String!, $repo: String!';
    const viewer = includeViewerLogin ? '\n    viewer {\n      login\n    }' : '';

    return `
  query ${operationName}(${vars}) {${viewer}
    repository(owner: $owner, name: $repo) {
      ${selection}
    }
  }
`;
}

/**
 * @summary Wraps a single `discussion(number: ...)` selection in a repository-scoped GraphQL query.
 * @param {String} operationName GraphQL operation name.
 * @param {String} extraVars Additional variable declarations appended after the discussion number variable.
 * @param {String} selection Fields selected inside `discussion(number: ...)`.
 * @param {Object} [options]
 * @param {String} [options.numberVar='$number'] Variable name holding the discussion number.
 * @param {Boolean} [options.includeViewerLogin=false] Forwarded to {@link buildRepositoryQuery}.
 * @returns {String}
 */
function buildDiscussionQuery(operationName, extraVars, selection, {numberVar = '$number', includeViewerLogin = false} = {}) {
    const vars = extraVars ? `${numberVar}: Int!, ${extraVars}` : `${numberVar}: Int!`;

    return buildRepositoryQuery(operationName, vars, `
      discussion(number: ${numberVar}) {
        ${selection}
      }
    `, {includeViewerLogin});
}

/**
 * @summary Builds the nested or continuation `replies` connection selection for discussion sync.
 * @param {Boolean} [paginated=false] Include `after: $cursor` for continuation pagination.
 * @returns {String}
 */
function buildSyncRepliesConnection(paginated = false) {
    const args = paginated ? 'first: $maxReplies, after: $cursor' : 'first: $maxReplies';

    return `
      replies(${args}) {
        totalCount
        ${PAGE_INFO_FIELDS}
        nodes {
          ${SYNC_ENTRY_FIELDS}
        }
      }
    `;
}

/**
 * @summary Builds the nested or continuation `comments` connection selection for discussion sync.
 * @param {Boolean} [paginated=false] Include `after: $cursor` for continuation pagination.
 * @returns {String}
 */
function buildSyncCommentsConnection(paginated = false) {
    const args = paginated ? 'first: $maxComments, after: $cursor' : 'first: $maxComments';

    return `
      comments(${args}) {
        totalCount
        ${PAGE_INFO_FIELDS}
        nodes {
          paginationId: id
          ${SYNC_ENTRY_FIELDS}
          ${buildSyncRepliesConnection()}
        }
      }
    `;
}

/**
 * @summary Shared discussion node selection for bulk and single-discussion sync queries.
 * @type {String}
 */
const DISCUSSION_SYNC_NODE_FIELDS = `
  id
  number
  title
  body
  closed
  closedAt
  createdAt
  updatedAt
  ${DISCUSSION_METADATA_FIELDS}
  ${buildSyncCommentsConnection()}
`;

/**
 * Query to fetch a repository's discussion categories.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 */
export const GET_REPO_AND_DISCUSSION_CATEGORIES = buildRepositoryQuery('GetCategories', '', `
  id
  discussionCategories(first: 10) {
    nodes {
      id
      name
    }
  }
`);

/**
 * Query to fetch a discussion's GraphQL ID (used for mutations like Comments).
 * Note: Discussions are identified by 'number', just like issues/PRs.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $number: Int!
 */
export const GET_DISCUSSION_ID = buildDiscussionQuery('GetDiscussionId', '', `
  id
  closed
  comments {
    totalCount
  }
`);

/**
 * Query to resolve what a close needs before it mutates anything: the discussion's node ID, URL,
 * author and current closed state, plus the authenticated viewer's login. The author-closes rule
 * compares the two logins; an already-closed discussion is answered from this read alone.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $number: Int!
 */
export const GET_DISCUSSION_CLOSE_TARGET = buildDiscussionQuery('GetDiscussionCloseTarget', '', `
  id
  url
  closed
  stateReason
  author {
    login
  }
`, {includeViewerLogin: true});

/**
 * Query to fetch a discussion conversation, including top-level comments and replies.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $discussionNumber: Int!
 * - $maxComments: Int!
 * - $maxReplies: Int!
 */
export const GET_DISCUSSION_CONVERSATION = buildDiscussionQuery('GetDiscussionConversation', '$maxComments: Int!, $maxReplies: Int!', `
  id
  number
  title
  body
  url
  createdAt
  updatedAt
  ${DISCUSSION_METADATA_FIELDS}
  comments(last: $maxComments) {
    totalCount
    nodes {
      id
      databaseId
      ${CONVERSATION_ENTRY_FIELDS}
      replies(last: $maxReplies) {
        totalCount
        nodes {
          id
          ${CONVERSATION_ENTRY_FIELDS}
        }
      }
    }
  }
`, {numberVar: '$discussionNumber'});

/**
 * @summary Fetches Discussions for local synchronization, including the first nested comment/reply
 * pages plus each connection's `totalCount` / `pageInfo`. The syncer drives those exhaustion facts
 * through the continuation queries below before rendering, so the 50/20 page sizes never become
 * corpus caps.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $limit: Int!
 * - $cursor: String
 * - $maxComments: Int!
 * - $maxReplies: Int!
 */
export const FETCH_DISCUSSIONS_FOR_SYNC = buildRepositoryQuery('FetchDiscussionsForSync', '$limit: Int!, $cursor: String, $maxComments: Int!, $maxReplies: Int!', `
  discussions(first: $limit, after: $cursor, orderBy: {field: UPDATED_AT, direction: DESC}) {
    ${PAGE_INFO_FIELDS}
    nodes {
      ${DISCUSSION_SYNC_NODE_FIELDS}
    }
  }
`);

/**
 * @summary Single-discussion variant of {@link FETCH_DISCUSSIONS_FOR_SYNC} for the force-refetch path.
 *
 * Returns the identical sync node shape (body + comments + nested replies + exhaustion facts) for
 * ONE discussion by number, bypassing the bulk delta-by-`updatedAt` gating so a known-stale local
 * mirror can be force-re-rendered from current GitHub state without weakening completeness evidence.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $number: Int!
 * - $maxComments: Int!
 * - $maxReplies: Int!
 */
export const FETCH_SINGLE_DISCUSSION_FOR_SYNC = buildDiscussionQuery('FetchSingleDiscussionForSync', '$maxComments: Int!, $maxReplies: Int!', DISCUSSION_SYNC_NODE_FIELDS);

/**
 * @summary Continues the top-level comment connection for one Discussion.
 *
 * Every returned comment includes the first reply page plus its exhaustion facts, matching the
 * nested shape of the bulk and force-refetch queries. `paginationId` is an internal alias used only
 * to continue a comment's reply connection; the renderer deliberately ignores it so persisted
 * Markdown and content-trust signal paths keep their existing shape.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $number: Int!
 * - $cursor: String
 * - $maxComments: Int!
 * - $maxReplies: Int!
 */
export const FETCH_DISCUSSION_COMMENTS_PAGE = buildDiscussionQuery('FetchDiscussionCommentsPage', '$cursor: String, $maxComments: Int!, $maxReplies: Int!', buildSyncCommentsConnection(true));

/**
 * @summary Continues the reply connection for one Discussion comment.
 *
 * The parent comment is addressed by the internal `paginationId` selected by the initial/comment
 * page queries. Replies retain the exact renderer-facing fields of the first page.
 *
 * Variables required:
 * - $commentId: ID!
 * - $cursor: String
 * - $maxReplies: Int!
 */
export const FETCH_DISCUSSION_REPLIES_PAGE = `
  query FetchDiscussionRepliesPage($commentId: ID!, $cursor: String, $maxReplies: Int!) {
    node(id: $commentId) {
      ... on DiscussionComment {
        ${buildSyncRepliesConnection(true)}
      }
    }
  }
`;

/**
 * @summary Lists every live discussion number and global node ID in a repository for deletion reconciliation.
 *
 * Returns repository identity and `hasDiscussionsEnabled` beside paginated discussion node IDs and
 * numbers so the syncer can self-hydrate persisted `nodeId`s for live cached rows, bind verified
 * provider `discussion.deleted` receipts to the observed `repository.id`, and distinguish a complete
 * live inventory from disabled Discussions or truncated pagination without fetching bodies or comments.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $limit: Int!
 * - $cursor: String
 */
export const FETCH_DISCUSSION_INVENTORY_FOR_RECONCILE = buildRepositoryQuery('FetchDiscussionInventoryForReconcile', '$limit: Int!, $cursor: String', `
  id
  hasDiscussionsEnabled
  discussions(first: $limit, after: $cursor, orderBy: {field: CREATED_AT, direction: ASC}) {
    totalCount
    ${PAGE_INFO_FIELDS}
    nodes {
      id
      number
    }
  }
`);

/**
 * @summary Confirms live absence of one vanished discussion after a verified provider deletion receipt matches.
 *
 * Queried with `{strict: false}` so the caller inspects `data.repository` and `data.node` alongside
 * typed GraphQL errors. Paired lookup misses alone never authorize deletion; this Stage-2 check runs
 * only after an explicit GitHub `discussion` `action: "deleted"` receipt matches `(repository.node_id,
 * repository.full_name, discussion.number, metadata.discussions[number].nodeId)`, rejecting stale or
 * replayed receipts when the discussion is still live, occupied by an Issue/PR, visibly transferred
 * across repositories, or unreadable due to unexpected GraphQL errors.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $number: Int!
 * - $nodeId: ID!
 */
export const VERIFY_DISCUSSION_ABSENCE = `
  query VerifyDiscussionAbsence($owner: String!, $repo: String!, $number: Int!, $nodeId: ID!) {
    repository(owner: $owner, name: $repo) {
      id
      hasDiscussionsEnabled
      discussion(number: $number) {
        id
        number
      }
      issueOrPullRequest(number: $number) {
        __typename
      }
    }
    node(id: $nodeId) {
      __typename
      ... on Discussion {
        id
        number
        repository {
          id
          nameWithOwner
        }
      }
    }
  }
`;
