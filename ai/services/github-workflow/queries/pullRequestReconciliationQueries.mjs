import {
    ACTOR_SELECTION,
    buildContentEditsQuery,
    buildContentRevisionsQuery,
    buildNodeSelectionQuery,
    buildRepositoryConnectionQuery,
    connectionSelection,
    inlineFragments
} from '../community/reconciliationPrimitives.mjs';

/**
 * @summary Exhaustive pull-request reconciliation queries. PR roots, issue comments, reviews,
 * their user-content revisions, and timeline events stay separate pagination axes. Inline review
 * comments use GitHub's REST collection for the entity census and GraphQL node ids for revision
 * history, because neither provider surface alone exposes the complete contract.
 *
 * Every selected field is metadata-only. Provider node ids anchor immutable occurrence identity,
 * actor typenames preserve the actor-kind axis, and author associations remain separate from it.
 * Popularity telemetry and prose are absent by construction.
 * @module ai/services/github-workflow/queries/pullRequestReconciliationQueries
 */

/**
 * @summary Supported lifecycle timeline families. Comments and reviews are deliberately absent
 * because their dedicated connections own those entities and prevent duplicate observations.
 * @member {String[]}
 */
export const RECONCILE_PULL_REQUEST_TIMELINE_ITEM_TYPES = [
    'CLOSED_EVENT', 'REOPENED_EVENT', 'MERGED_EVENT',
    'REVIEW_DISMISSED_EVENT', 'COMMENT_DELETED_EVENT'
];

const TIMELINE_ITEM_TYPES_ARG = RECONCILE_PULL_REQUEST_TIMELINE_ITEM_TYPES.join(', '),
      PR_ROOT_ARGS            = `
      first: $rootPage
      after: $after
      states: [OPEN, CLOSED, MERGED]
      orderBy: {field: CREATED_AT, direction: ASC}
    `,
      CONTENT_ENTITY_TYPES    = ['PullRequest', 'IssueComment', 'PullRequestReview', 'PullRequestReviewComment'],
      COMMENT_NODE_SELECTION  = `
      id createdAt updatedAt lastEditedAt authorAssociation
      author { ${ACTOR_SELECTION} }`,
      REVIEW_NODE_SELECTION   = `
      id createdAt updatedAt lastEditedAt submittedAt state authorAssociation
      author { ${ACTOR_SELECTION} }`,
      TIMELINE_NODE_SELECTION = `
      __typename
${inlineFragments(['ClosedEvent', 'ReopenedEvent', 'MergedEvent'], `id createdAt actor { ${ACTOR_SELECTION} }`, '      ')}
      ... on ReviewDismissedEvent {
        id createdAt previousReviewState
        actor { ${ACTOR_SELECTION} }
        review { id }
      }
      ... on CommentDeletedEvent {
        id createdAt
        actor { ${ACTOR_SELECTION} }
        deletedCommentAuthor { ${ACTOR_SELECTION} }
      }`;

/**
 * @summary Enumerates OPEN, CLOSED, and MERGED pull-request roots in stable creation order with
 * the first page of every GraphQL child axis inline.
 * @member {String}
 */
export const FETCH_RECONCILE_PULL_REQUESTS = buildRepositoryConnectionQuery({
    signature: `ReconcilePullRequests(
  $owner: String!
  $repo: String!
  $after: String
  $rootPage: Int!
  $childPage: Int!
  $timelinePage: Int!
)`,
    field        : 'pullRequests',
    args         : PR_ROOT_ARGS,
    nodeSelection: `id number state createdAt updatedAt lastEditedAt authorAssociation
        author { ${ACTOR_SELECTION} }
        ${connectionSelection('comments', 'first: $childPage', COMMENT_NODE_SELECTION)}
        ${connectionSelection('reviews', 'first: $childPage', REVIEW_NODE_SELECTION)}
        ${connectionSelection('timelineItems', `first: $timelinePage, itemTypes: [${TIMELINE_ITEM_TYPES_ARG}]`, TIMELINE_NODE_SELECTION, 'filteredCount\n          updatedAt')}`
});

/**
 * @summary Continues issue comments and reviews with independent cursors while echoing the root
 * revision token used to reject a mixed snapshot.
 * @member {String}
 */
export const FETCH_RECONCILE_PULL_REQUEST_CHILDREN = `
query ReconcilePullRequestChildren(
  $owner: String!
  $repo: String!
  $prNumber: Int!
  $childLimit: Int!
  $commentsCursor: String
  $reviewsCursor: String
) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $prNumber) {
      updatedAt
      ${connectionSelection('comments', 'first: $childLimit, after: $commentsCursor', COMMENT_NODE_SELECTION)}
      ${connectionSelection('reviews', 'first: $childLimit, after: $reviewsCursor', REVIEW_NODE_SELECTION)}
    }
  }
}`;

/**
 * @summary Continues one pull request's lifecycle/dismissal/deletion-event timeline independently.
 * @member {String}
 */
export const FETCH_RECONCILE_PULL_REQUEST_TIMELINE = buildNodeSelectionQuery({
    signature : 'ReconcilePullRequestTimeline($pullRequestId: ID!, $after: String, $timelinePage: Int!)',
    idVariable: 'pullRequestId',
    typeName  : 'PullRequest',
    selection : `updatedAt
      ${connectionSelection('timelineItems', `first: $timelinePage, after: $after, itemTypes: [${TIMELINE_ITEM_TYPES_ARG}]`, TIMELINE_NODE_SELECTION, 'filteredCount\n        updatedAt')}`
});

/**
 * @summary Reads one page of a PR, issue-comment, review, or inline-review-comment revision
 * connection by stable GraphQL node id.
 * @member {String}
 */
export const FETCH_RECONCILE_USER_CONTENT_EDITS = buildContentEditsQuery({
    operationName: 'ReconcilePullRequestContentEdits',
    typeNames    : CONTENT_ENTITY_TYPES
});

/**
 * @summary Hydrates first revision pages for every content entity in bounded GraphQL node batches.
 * @member {String}
 */
export const FETCH_RECONCILE_USER_CONTENT_EDIT_HEADS = buildContentEditsQuery({
    operationName: 'ReconcilePullRequestContentEditHeads',
    typeNames    : CONTENT_ENTITY_TYPES,
    batched      : true
});

/**
 * @summary Re-reads mutable entity revision tokens after all independent child/edit axes finish.
 * @member {String}
 */
export const FETCH_RECONCILE_PULL_REQUEST_CONTENT_REVISIONS = buildContentRevisionsQuery(
    'ReconcilePullRequestContentRevisions',
    inlineFragments(CONTENT_ENTITY_TYPES, 'updatedAt')
);

/**
 * @summary Cheap second-pass root census verifying root membership and timeline revision tokens.
 * @member {String}
 */
export const FETCH_RECONCILE_PULL_REQUEST_CENSUS = buildRepositoryConnectionQuery({
    signature    : 'ReconcilePullRequestCensus($owner: String!, $repo: String!, $after: String, $rootPage: Int!)',
    field        : 'pullRequests',
    args         : PR_ROOT_ARGS,
    nodeSelection: `id updatedAt
        timelineItems(first: 1, itemTypes: [${TIMELINE_ITEM_TYPES_ARG}]) { filteredCount updatedAt }`
});
