/**
 * GraphQL query definitions for GitHub Pull Requests.
 * @module Neo.ai.mcp.server.github-workflow.queries.pullRequestQueries
 * @ignoreDocs
 */

/**
 * @summary Shared cursor-pagination `pageInfo` selection for pull-request connections.
 * @type {String}
 */
const PAGE_INFO_FIELDS = `
  pageInfo {
    hasNextPage
    endCursor
  }
`;

/**
 * @summary Shared actor login selection reused across PR, comment, review, and history nodes.
 * @type {String}
 */
const AUTHOR_LOGIN_SELECTION = `
  author {
    login
  }
`;

/**
 * @summary Shared author login + `authorAssociation` trust-boundary fields.
 * @type {String}
 */
const AUTHOR_WITH_ASSOCIATION = `
  ${AUTHOR_LOGIN_SELECTION}
  authorAssociation
`;

/**
 * @summary Shared lifecycle status and timestamp fields for pull-request sync and history nodes.
 * @type {String}
 */
const PR_LIFECYCLE_FIELDS = `
  state
  createdAt
  updatedAt
  closedAt
  mergedAt
`;

/**
 * @summary Shared actor identity fields reused across outside-PR commit author, committer, and signer nodes.
 * Preserves the exact 6-space indentation required to keep {@link OUTSIDE_COMMIT_FIELDS} byte-identical.
 * @type {String}
 */
const COMMIT_ACTOR_FIELDS = `__typename
      login
      databaseId`;

/**
 * @summary Shared `author` selection carrying GraphQL type, login, and numeric User database ID.
 * @type {String}
 */
const AUTHOR_USER_SELECTION = `
  author {
    __typename
    login
    ... on User { databaseId }
  }
`;

/**
 * @summary Shared `reviewRequests.nodes` selection for User and Team requested reviewers.
 * Preserves the exact 12-space indentation required to keep {@link FETCH_PULL_REQUESTS} byte-identical.
 * @type {String}
 */
const REVIEW_REQUEST_NODES = `nodes {
              requestedReviewer {
                __typename
                ... on User {
                  login
                }
                ... on Team {
                  slug
                  organization {
                    login
                  }
                }
              }
            }`;

/**
 * @summary Shared node fields common to pull-request history comments and reviews.
 * @type {String}
 */
const HISTORY_ENTRY_FIELDS = `
  id
  ${AUTHOR_LOGIN_SELECTION}
  body
  createdAt
  updatedAt
`;

/**
 * @summary Shared authored entry fields common to pull-request sync comments and reviews.
 * @type {String}
 */
const PR_SYNC_ENTRY_FIELDS = `
  createdAt
  ${AUTHOR_WITH_ASSOCIATION}
  body
`;

/**
 * @summary Shared pull-request node selection for bulk and single-PR synchronization queries.
 * @type {String}
 */
const PR_SYNC_NODE_FIELDS = `
  number
  title
  body
  ${PR_LIFECYCLE_FIELDS}
  url
  headRefName
  baseRefName
  ${AUTHOR_WITH_ASSOCIATION}
  comments(first: $maxComments) {
    nodes {
      ${PR_SYNC_ENTRY_FIELDS}
    }
  }
  reviews(first: $maxReviews) {
    nodes {
      ${PR_SYNC_ENTRY_FIELDS}
      state
    }
  }
`;

/**
 * @summary Wraps a repository-scoped selection in a standard `$owner`/`$repo` GraphQL query document.
 * @param {String} operationName GraphQL operation name.
 * @param {String} extraVars Additional variable declarations appended after `$owner` and `$repo`.
 * @param {String} selection Fields selected inside `repository(owner: $owner, name: $repo)`.
 * @param {Object} [options]
 * @param {Boolean} [options.includeViewer=false] Include `viewer { __typename login databaseId }` before `repository`.
 * @returns {String}
 */
function buildRepositoryQuery(operationName, extraVars, selection, {includeViewer = false} = {}) {
    const vars   = extraVars ? `$owner: String!, $repo: String!, ${extraVars}` : '$owner: String!, $repo: String!';
    const viewer = includeViewer ? '\n    viewer { __typename login databaseId }' : '';

    return `
  query ${operationName}(${vars}) {${viewer}
    repository(owner: $owner, name: $repo) {
      ${selection}
    }
  }
`;
}

/**
 * @summary Wraps a single `pullRequest(number: $prNumber)` selection in a repository-scoped GraphQL query.
 * @param {String} operationName GraphQL operation name.
 * @param {String} extraVars Additional variable declarations appended after `$prNumber: Int!`.
 * @param {String} selection Fields selected inside `pullRequest(number: $prNumber)`.
 * @param {Object} [options] Forwarded to {@link buildRepositoryQuery}.
 * @returns {String}
 */
function buildPullRequestQuery(operationName, extraVars, selection, options) {
    const vars = extraVars ? `$prNumber: Int!, ${extraVars}` : '$prNumber: Int!';

    return buildRepositoryQuery(operationName, vars, `
      pullRequest(number: $prNumber) {
        ${selection}
      }
    `, options);
}

/**
 * @summary Builds a bounded `last: 100` connection carrying `pageInfo { hasPreviousPage }` and its `nodes` selection.
 * @param {String} field GraphQL connection field name (`reviews` or `comments`).
 * @param {String} nodeFields Fields selected inside `nodes`.
 * @returns {String}
 */
function buildBoundedLastConnection(field, nodeFields) {
    return `
      ${field}(last: 100) {
        pageInfo {
          hasPreviousPage
        }
        nodes {
          ${nodeFields}
        }
      }
    `;
}

/**
 * @summary Builds one pull-request history child connection (`comments` or `reviews`), with optional cursor pagination.
 * @param {String} field GraphQL connection field name (`comments` or `reviews`).
 * @param {String|null} cursorVar Cursor variable name without `$`, or `null` for the initial search page.
 * @param {String} [extraFields=''] Additional fields appended after {@link HISTORY_ENTRY_FIELDS}.
 * @returns {String}
 */
function buildHistoryConnection(field, cursorVar, extraFields = '') {
    const args = cursorVar ? `first: $childLimit, after: $${cursorVar}` : 'first: $childLimit';

    return `
      ${field}(${args}) {
        totalCount
        ${PAGE_INFO_FIELDS}
        nodes {
          ${HISTORY_ENTRY_FIELDS}
          ${extraFields}
        }
      }
    `;
}

/**
 * @summary Wraps a `PullRequest` inline-fragment selection in a paginated resolved-PR history `search` query.
 * @param {String} operationName GraphQL operation name.
 * @param {String} extraVars Additional variable declarations appended after `$cursor: String`.
 * @param {String} pullRequestFields Fields selected inside `... on PullRequest`.
 * @returns {String}
 */
function buildHistorySearchQuery(operationName, extraVars, pullRequestFields) {
    const vars = extraVars ? `$query: String!, $limit: Int!, $cursor: String, ${extraVars}` : '$query: String!, $limit: Int!, $cursor: String';

    return `
  query ${operationName}(${vars}) {
    search(query: $query, type: ISSUE, first: $limit, after: $cursor) {
      issueCount
      ${PAGE_INFO_FIELDS}
      nodes {
        ... on PullRequest {
          ${pullRequestFields}
        }
      }
    }
  }
`;
}

/**
 * Query to fetch the full conversation for a pull request.
 *
 * Variables required:
 * - $owner: String! - Repository owner
 * - $repo: String! - Repository name
 * - $prNumber: Int! - The pull request number
 * - $maxComments: Int! - Max comments to fetch
 */
export const GET_CONVERSATION = buildPullRequestQuery('GetConversation', '$maxComments: Int!', `
  title
  body
  ${AUTHOR_WITH_ASSOCIATION}
  comments(last: $maxComments) {
    totalCount
    nodes {
      id
      databaseId
      ${AUTHOR_WITH_ASSOCIATION}
      body
      createdAt
    }
  }
  reviews(last: 5) {
    totalCount
    nodes {
      id
      databaseId
      authorAssociation
      url
      state
      submittedAt
      body
      author {
        login
        ... on User { databaseId }
      }
      commit {
        oid
      }
    }
  }
`);

/**
 * @summary Fetches every source-owned PR field needed for a merge-readiness observation.
 *
 * The caller executes this query twice around the branch-rules read and compares the normalized
 * payloads. `pageInfo` is part of the contract: either bounded connection truncating at 100 makes
 * the observation fail closed instead of silently treating the partial collection as complete.
 *
 * `reviews` is fetched with `last` rather than `first`, and that is the whole point of the field:
 * it feeds the approval ANCHOR — which commit earned `reviewDecision: APPROVED` — and only the most
 * recent approval can answer that. Fetching the oldest 100 would truncate away exactly the reviews
 * the question is about. `hasPreviousPage` is fetched to bound the connection and **deliberately
 * neither gates nor surfaces the APPROVAL ANCHOR**: an approval found inside the most-recent window
 * IS the latest one however many older reviews exist, so truncation cannot change the anchor.
 *
 * It DOES gate the cross-family mandate, and that is a later addition rather than an exception. The
 * mandate asks whether ANY approval came from a differing family, which is a question about the
 * whole population rather than the most recent member: a qualifying older approval can sit outside
 * the retained suffix. So a positive witness inside the window is decisive, while a negative over a
 * truncated connection is missing evidence rather than evidence of absence, and degrades to an
 * unresolved verdict the consumer fails closed on.
 *
 * The distinction is worth holding: the same flag is inert for one consumer and load-bearing for
 * another, because "the latest approval" and "any approval" are different questions over the same
 * bounded list. This paragraph used to say truncation could change no decision this query feeds —
 * true until the mandate became one of them.
 *
 * `comments` is fetched `last` for the same reason and gates the same way: a reviewer HOLD is the
 * latest state of that reviewer's position, and a hold found inside the window is decisive while a
 * negative over a truncated one is unresolved. Bodies are read only to classify a hold token and are
 * NOT carried onto the snapshot — the snapshot is drift-compared, so raw comment text would make any
 * peer's unrelated comment invalidate the observation.
 *
 * `authorAssociation`, the body and every commit's message name an outside author's model family: an
 * outside pull request needs an approval from a family it does not name. A trailer may sit on any
 * commit, so up to 100 are read, with whether more exist. Only the derived families reach the
 * snapshot, for the same drift reason as the comments.
 *
 * Variables required:
 * - $owner: String! - Repository owner
 * - $repo: String! - Repository name
 * - $prNumber: Int! - Pull request number
 */

/**
 * Shared GraphQL commit-history fields required for outside-PR repair-author classification.
 */
export const OUTSIDE_COMMIT_FIELDS = `
  oid
  message
  committedDate
  authoredDate
  parents(first: 3) {
    totalCount
    nodes {
      oid
    }
  }
  author {
    user {
      ${COMMIT_ACTOR_FIELDS}
    }
  }
  committer {
    name
    email
    user {
      ${COMMIT_ACTOR_FIELDS}
    }
  }
  signature {
    isValid
    state
    signer {
      ${COMMIT_ACTOR_FIELDS}
    }
  }
`;

/**
 * Shared GraphQL `commitMessages: commits(first: 100)` connection fragment for outside-PR repair evaluation.
 */
export const OUTSIDE_COMMITS_CONNECTION = `
  commitMessages: commits(first: 100) {
    totalCount
    pageInfo {
      hasNextPage
    }
    nodes {
      commit {
        ${OUTSIDE_COMMIT_FIELDS}
      }
    }
  }
`;

export const GET_MERGE_READINESS = buildPullRequestQuery('GetMergeReadiness', '', `
  number
  createdAt
  state
  mergedAt
  baseRefName
  baseRefOid
  headRefOid
  mergeStateStatus
  reviewDecision
  body
  bodyHTML
  authorAssociation
  changedFiles
  baseRepository {
    defaultBranchRef {
      name
    }
  }
  timelineItems(last: 1, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
    nodes {
      ... on HeadRefForcePushedEvent {
        createdAt
      }
    }
  }
  ${AUTHOR_USER_SELECTION}
  ${OUTSIDE_COMMITS_CONNECTION}
  reviewRequests(first: 100) {
    ${PAGE_INFO_FIELDS}
    ${REVIEW_REQUEST_NODES}
  }
  ${buildBoundedLastConnection('reviews', `
    state
    submittedAt
    bodyHTML
    ${AUTHOR_USER_SELECTION}
    commit {
      oid
    }
  `)}
  ${buildBoundedLastConnection('comments', `
    databaseId
    createdAt
    authorAssociation
    ${AUTHOR_USER_SELECTION}
    body
    bodyHTML
  `)}
  commits(last: 1) {
    nodes {
      commit {
        oid
        checkSuites(first: 1) {
          totalCount
        }
        statusCheckRollup {
          contexts(first: 100) {
            totalCount
            ${PAGE_INFO_FIELDS}
            nodes {
              __typename
              ... on CheckRun {
                name
                status
                conclusion
                detailsUrl
                checkSuite {
                  app {
                    databaseId
                    slug
                  }
                  workflowRun {
                    databaseId
                    runNumber
                    runAttempt
                    workflow {
                      databaseId
                      name
                      resourcePath
                    }
                  }
                }
              }
              ... on StatusContext {
                context
                state
                targetUrl
              }
            }
          }
        }
      }
    }
  }
`, {includeViewer: true});

/**
 * Query to fetch open pull requests that close one target issue, so merge readiness can surface
 * earlier or sibling open pull requests sharing the same close target without blocking mergeability.
 *
 * Variables required:
 * - $owner: String! - Repository owner
 * - $repo: String! - Repository name
 * - $issueNumber: Int! - Close-target issue number
 */
export const GET_ISSUE_COMPETING_PULL_REQUESTS = buildRepositoryQuery('GetIssueCompetingPullRequests', '$issueNumber: Int!', `
  issue(number: $issueNumber) {
    closedByPullRequestsReferences(first: 20, includeClosedPrs: false) {
      pageInfo {
        hasNextPage
      }
      nodes {
        number
        state
        isDraft
        createdAt
        ${AUTHOR_LOGIN_SELECTION}
      }
    }
  }
`);

/**
 * @summary Acquires original actors, chronology and disclosure completeness for one open-PR handoff batch.
 * The source owner binds this query and its viewer to one qualified family observation.
 */
export const FETCH_FAMILY_REVIEW_SUMMARIES = buildRepositoryQuery('FamilyReviewSummaries', '$limit: Int!', `
  pullRequests(first: $limit, states: OPEN, orderBy: {field: CREATED_AT, direction: DESC}) {
    nodes {
      number
      title
      url
      body
      createdAt
      updatedAt
      isDraft
      baseRefOid
      headRefOid
      authorAssociation
      ${AUTHOR_USER_SELECTION}
      ${OUTSIDE_COMMITS_CONNECTION}
      reviewRequests(first: 100) {
        nodes {
          requestedReviewer {
            __typename
            ... on User { login }
            ... on Team { name slug }
          }
        }
      }
      ${buildBoundedLastConnection('reviews', `
        state
        submittedAt
        body
        commit { oid }
        ${AUTHOR_USER_SELECTION}
      `)}
      ${buildBoundedLastConnection('comments', `
        body
        createdAt
        authorAssociation
        ${AUTHOR_USER_SELECTION}
      `)}
    }
  }
`, {includeViewer: true});

/**
 * Query to fetch a list of pull requests.
 *
 * Variables required:
 * - $owner: String! - Repository owner
 * - $repo: String! - Repository name
 * - $limit: Int! - Number of PRs per page
 * - $states: [PullRequestState!] - Filter by state (e.g., [OPEN])
 */
export const FETCH_PULL_REQUESTS = `
  query ListPullRequests($owner: String!, $repo: String!, $limit: Int!, $states: [PullRequestState!]) {
    repository(owner: $owner, name: $repo) {
      pullRequests(first: $limit, states: $states, orderBy: {field: CREATED_AT, direction: DESC}) {
        nodes {
          number
          title
          url
          createdAt
          mergedAt
          baseRefName
          headRefOid
          mergeStateStatus
          reviewDecision
          author {
            login
          }
          state
          reviewRequests(first: 100) {
            pageInfo {
              hasNextPage
            }
            ${REVIEW_REQUEST_NODES}
          }
        }
      }
    }
  }
`;

/**
 * @summary Builds one PR-board query with direct lookups for a validated believed-open coordinate.
 *
 * The default {@link FETCH_PULL_REQUESTS} string remains the source of the board selection. Each
 * believed number receives a deterministic GraphQL alias at the repository level, so the caller
 * can classify exact current state without inferring from the bounded board connection.
 *
 * @param {Number[]} believedOpen Prevalidated unique positive pull-request numbers.
 * @returns {{query: String, lookups: Array<{alias: String, number: Number}>}}
 */
export function buildPullRequestsWithBeliefQuery(believedOpen) {
    const lookups = believedOpen.map((number, index) => ({
        alias: `believedOpen${index}`,
        number
    }));

    if (lookups.length === 0) {
        return {
            query: FETCH_PULL_REQUESTS,
            lookups
        }
    }

    const selections = lookups.map(({alias, number}) => `
      ${alias}: pullRequest(number: ${number}) {
        number
        state
        mergedAt
      }`
    ).join('');

    return {
        query: FETCH_PULL_REQUESTS.replace(
            /\n    }\n  }\n\s*$/,
            `${selections}\n    }\n  }\n`
        ),
        lookups
    }
}

/**
 * @summary Search resolved pull requests for runtime history exploration.
 *
 * The search connection provides the outer resolved-PR census while each pull request includes
 * bounded first pages of issue comments and review bodies. `totalCount` + `pageInfo` make truncation explicit;
 * callers must continue incomplete child connections with {@link FETCH_PULL_REQUEST_HISTORY_CHILDREN}
 * before treating those legs as complete. Inline review comments are a distinct GitHub collection and are
 * exhausted by `PullRequestHistoryService` through the paginated REST review-comment endpoint.
 *
 * Variables required:
 * - $query: String! - GitHub search query containing the repository, resolution, and time window
 * - $limit: Int! - Number of resolved pull requests per search page
 * - $cursor: String - Search-page cursor
 * - $childLimit: Int! - Number of comments and reviews included with each pull request
 */
export const FETCH_RESOLVED_PULL_REQUESTS_FOR_HISTORY = buildHistorySearchQuery('FetchResolvedPullRequestsForHistory', '$childLimit: Int!', `
  number
  title
  body
  url
  ${PR_LIFECYCLE_FIELDS}
  ${AUTHOR_LOGIN_SELECTION}
  ${buildHistoryConnection('comments', null)}
  ${buildHistoryConnection('reviews', null, 'submittedAt\nstate')}
`);

/**
 * @summary Revalidate a resolved-PR census without re-fetching conversation bodies.
 *
 * The history service performs a second, independent pass after exhausting the evidence-bearing search.
 * Comparing these terminal revision fields detects result-set or resolution mutation while keeping the
 * verification pass substantially cheaper than repeating every comment and review connection.
 *
 * Variables required:
 * - $query: String! - GitHub search query containing the repository and time window
 * - $limit: Int! - Number of resolved pull requests per search page
 * - $cursor: String - Search-page cursor
 */
export const FETCH_RESOLVED_PULL_REQUEST_CENSUS_REVISION = buildHistorySearchQuery('FetchResolvedPullRequestCensusRevision', '', `
  number
  updatedAt
  closedAt
  mergedAt
`);

/**
 * @summary Continue the comment and review connections for one pull request.
 *
 * The two child cursors are independent so callers can exhaust either connection without assuming
 * that comments and reviews have equal depth. The pull request's `updatedAt` value lets the caller
 * detect conversation mutation while paginating and restart rather than synthesize mixed snapshots.
 *
 * Variables required:
 * - $owner: String! - Repository owner
 * - $repo: String! - Repository name
 * - $prNumber: Int! - Pull request number
 * - $childLimit: Int! - Number of comments and reviews per child page
 * - $commentsCursor: String - Comment-page cursor
 * - $reviewsCursor: String - Review-page cursor
 */
export const FETCH_PULL_REQUEST_HISTORY_CHILDREN = buildPullRequestQuery('FetchPullRequestHistoryChildren', '$childLimit: Int!, $commentsCursor: String, $reviewsCursor: String', `
  updatedAt
  ${buildHistoryConnection('comments', 'commentsCursor')}
  ${buildHistoryConnection('reviews', 'reviewsCursor', 'submittedAt\nstate')}
`);

/**
 * @summary Fetch release cuts used to resolve release-relative history windows.
 *
 * Variables required:
 * - $owner: String! - Repository owner
 * - $repo: String! - Repository name
 * - $limit: Int! - Number of releases per page
 * - $cursor: String - Release-page cursor
 */
export const FETCH_RELEASES_FOR_HISTORY = buildRepositoryQuery('FetchReleasesForHistory', '$limit: Int!, $cursor: String', `
  releases(first: $limit, after: $cursor, orderBy: {field: CREATED_AT, direction: DESC}) {
    totalCount
    ${PAGE_INFO_FIELDS}
    nodes {
      tagName
      publishedAt
      createdAt
      isDraft
      isPrerelease
    }
  }
`);

/**
 * Query to fetch pull requests for synchronization, including reviews and comments.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $limit: Int!
 * - $cursor: String
 * - $states: [PullRequestState!]
 * - $maxComments: Int!
 * - $maxReviews: Int!
 */
export const FETCH_PULL_REQUESTS_FOR_SYNC = buildRepositoryQuery('FetchPullRequestsForSync', '$limit: Int!, $cursor: String, $states: [PullRequestState!], $maxComments: Int!, $maxReviews: Int!', `
  pullRequests(first: $limit, after: $cursor, states: $states, orderBy: {field: UPDATED_AT, direction: DESC}) {
    ${PAGE_INFO_FIELDS}
    nodes {
      ${PR_SYNC_NODE_FIELDS}
    }
  }
`);

/**
 * @summary Single-PR variant of {@link FETCH_PULL_REQUESTS_FOR_SYNC} for the force-refetch path.
 *
 * Returns the identical sync node shape (body + comments + reviews + frontmatter fields) for ONE
 * pull request by number, bypassing the bulk delta-by-`updatedAt` gating so a known-stale local
 * mirror can be force-re-rendered from current GitHub state.
 *
 * Variables required:
 * - $owner: String!
 * - $repo: String!
 * - $prNumber: Int!
 * - $maxComments: Int!
 * - $maxReviews: Int!
 */
export const FETCH_SINGLE_PULL_FOR_SYNC = buildPullRequestQuery('FetchSinglePullForSync', '$maxComments: Int!, $maxReviews: Int!', PR_SYNC_NODE_FIELDS);

/**
 * @summary Fetches the authenticated GitHub User viewer for bound identity and approver checks.
 */
export const GET_AUTHENTICATED_VIEWER = `
  query GetAuthenticatedViewer {
    viewer {
      __typename
      login
      databaseId
    }
  }
`;

/**
 * Query to get the global ID of a pull request.
 *
 * Variables required:
 * - $owner: String! - Repository owner
 * - $repo: String! - Repository name
 * - $prNumber: Int! - The pull request number
 */
export const GET_PULL_REQUEST_ID = buildPullRequestQuery('GetPullRequestId', '', `
  id
  comments {
    totalCount
  }
`);
