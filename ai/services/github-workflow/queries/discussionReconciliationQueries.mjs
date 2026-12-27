import {
    ACTOR_SELECTION,
    buildContentEditsQuery,
    buildContentRevisionsQuery,
    buildNodeSelectionQuery,
    buildRepositoryConnectionQuery,
    connectionSelection
} from '../community/reconciliationPrimitives.mjs';

/**
 * @summary Metadata-only GraphQL selections for exhaustive GitHub Discussion reconciliation.
 *
 * Roots, comments, replies, revisions, and verification remain independent axes. The selections
 * deliberately exclude titles, bodies, excerpts, and diffs: this adapter emits provider identity,
 * revision, actor, and coverage facts for neutral admission, never automatic prose.
 * @module ai/services/github-workflow/queries/discussionReconciliationQueries
 */

const CONTENT_ENTITY_TYPES = ['Discussion', 'DiscussionComment'],
      ROOT_ARGS            = 'first: $rootPage, after: $after, orderBy: {field: CREATED_AT, direction: ASC}',
      COMMENT_SELECTION    = `
  id createdAt updatedAt lastEditedAt deletedAt authorAssociation
  author { ${ACTOR_SELECTION} }
  discussion { id }
  replyTo { id }
  replies(first: 1) { totalCount }`;

/** @summary Enumerates every visible Discussion root in stable creation order. */
export const FETCH_RECONCILE_DISCUSSIONS = buildRepositoryConnectionQuery({
    signature    : 'ReconcileDiscussions($owner: String!, $repo: String!, $after: String, $rootPage: Int!)',
    field        : 'discussions',
    args         : ROOT_ARGS,
    nodeSelection: `id number closed closedAt createdAt updatedAt lastEditedAt authorAssociation
        author { ${ACTOR_SELECTION} }
        comments(first: 1) { totalCount }`
});

/** @summary Continues one Discussion's top-level comment connection. */
export const FETCH_RECONCILE_DISCUSSION_COMMENTS = buildNodeSelectionQuery({
    signature : 'ReconcileDiscussionComments($discussionId: ID!, $after: String, $childPage: Int!)',
    idVariable: 'discussionId',
    typeName  : 'Discussion',
    selection : `id updatedAt\n      ${connectionSelection('comments', 'first: $childPage, after: $after', COMMENT_SELECTION)}`
});

/** @summary Continues one Discussion comment's nested reply connection. */
export const FETCH_RECONCILE_DISCUSSION_REPLIES = buildNodeSelectionQuery({
    signature : 'ReconcileDiscussionReplies($commentId: ID!, $after: String, $childPage: Int!)',
    idVariable: 'commentId',
    typeName  : 'DiscussionComment',
    selection : `id updatedAt\n      ${connectionSelection('replies', 'first: $childPage, after: $after', COMMENT_SELECTION)}`
});

/** @summary Re-reads root membership and mutable root/child-count evidence after traversal. */
export const FETCH_RECONCILE_DISCUSSION_CENSUS = buildRepositoryConnectionQuery({
    signature    : 'ReconcileDiscussionCensus($owner: String!, $repo: String!, $after: String, $rootPage: Int!)',
    field        : 'discussions',
    args         : ROOT_ARGS,
    nodeSelection: 'id updatedAt comments(first: 1) { totalCount }'
});

/** @summary Hydrates first revision pages for Discussion and DiscussionComment nodes in one batch. */
export const FETCH_RECONCILE_DISCUSSION_CONTENT_EDIT_HEADS = buildContentEditsQuery({
    operationName: 'ReconcileDiscussionContentEditHeads',
    typeNames    : CONTENT_ENTITY_TYPES,
    extraFields  : 'lastEditedAt ',
    batched      : true
});

/** @summary Continues one Discussion or DiscussionComment revision connection by stable node id. */
export const FETCH_RECONCILE_DISCUSSION_CONTENT_EDITS = buildContentEditsQuery({
    operationName: 'ReconcileDiscussionContentEdits',
    typeNames    : CONTENT_ENTITY_TYPES,
    extraFields  : 'lastEditedAt '
});

/** @summary Verifies root comment counts and comment reply counts with their revision tokens. */
export const FETCH_RECONCILE_DISCUSSION_CONTENT_REVISIONS = buildContentRevisionsQuery(
    'ReconcileDiscussionContentRevisions',
    `    ... on Discussion { updatedAt comments(first: 1) { totalCount } }
    ... on DiscussionComment { updatedAt replies(first: 1) { totalCount } }`
);
