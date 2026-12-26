import {
    UNATTRIBUTED_ACTOR,
    appendContentEditObservations,
    appendSnapshotChangeObservation,
    projectActor
} from './reconciliationPrimitives.mjs';

/**
 * @summary Appends verified discussion edit revisions with `lastEditedAt` consistency checks.
 * @param {Object[]} observations
 * @param {Object} entity
 * @param {String} occurrenceKind
 * @param {String} revisionOf
 * @param {String|null} [parentProviderEntityId=null]
 * @returns {void}
 */
function appendEdits(observations, entity, occurrenceKind, revisionOf, parentProviderEntityId = null) {
    appendContentEditObservations(observations, entity, {
        occurrenceKind, revisionOf, parentProviderEntityId,
        errorPrefix: 'DISCUSSION_OBSERVATIONS', verifyLastEditedAt: true
    })
}

/**
 * @summary Records an explicitly provider-dated deletion without inventing its actor.
 * @param {Object[]} observations
 * @param {Object} entity
 * @param {String} occurrenceKind
 * @param {String|null} [parentProviderEntityId=null]
 * @returns {void}
 */
function appendDeletion(observations, entity, occurrenceKind, parentProviderEntityId = null) {
    if (!entity.deletedAt) {
        return
    }

    observations.push({
        providerEntityId    : entity.id,
        ...(parentProviderEntityId ? {parentProviderEntityId} : {}),
        occurrenceKind,
        occurrenceCoordinate: `${entity.id}:deleted:${entity.deletedAt}`,
        occurredAt          : entity.deletedAt,
        ...UNATTRIBUTED_ACTOR,
        absence         : 'deleted',
        deletionEvidence: {deletedAt: entity.deletedAt},
        lossMarker      : 'deleter-unattributed'
    })
}

/**
 * @summary Preserves a nested reply's own identity and its direct comment parent.
 * @param {Object[]} observations
 * @param {Object} reply
 * @param {String} commentId
 * @returns {void}
 */
function appendReplyObservations(observations, reply, commentId) {
    if (!reply?.id) {
        throw new Error('DISCUSSION_OBSERVATIONS_REQUIRE_REPLY_ID')
    }

    const revisionOf = `${reply.id}:created`;

    observations.push({
        providerEntityId      : reply.id,
        parentProviderEntityId: commentId,
        occurrenceKind        : 'discussion.reply',
        occurrenceCoordinate  : revisionOf,
        occurredAt            : reply.createdAt,
        ...projectActor(reply.author, reply.authorAssociation ?? null)
    });
    appendEdits(observations, reply, 'discussion.reply-edited', revisionOf, commentId);
    appendDeletion(observations, reply, 'discussion.reply-deleted', commentId)
}

/**
 * @summary Emits `discussion.closed` only from reconciled closure facts (`closed`, `closedAt`); closer stays `'unknown'`.
 * @param {Object[]} observations
 * @param {Object} discussion
 * @returns {void}
 */
function appendClosureState(observations, discussion) {
    if (discussion.closed === true && typeof discussion.closedAt === 'string' && discussion.closedAt) {
        observations.push({
            providerEntityId    : discussion.id,
            occurrenceKind      : 'discussion.closed',
            occurrenceCoordinate: `${discussion.id}:closed:${discussion.closedAt}`,
            occurredAt          : discussion.closedAt,
            ...UNATTRIBUTED_ACTOR
        })
    }
}

/**
 * @summary Maps one fully reconciled Discussion to stable, metadata-only occurrence observations.
 * Root, comment, reply, closure (`discussion.closed` from reconciled `closed`/`closedAt`), and revision
 * identities remain distinct; a root revision that lacks a granular source fact becomes an
 * explicitly unattributed snapshot marker, never invented state history or a reopen inferred from
 * `updatedAt`, and an unnamed closer stays `'unknown'`. Attention remains server policy, not adapter policy.
 * @param {Object} discussion Reconciled root with flat `comments` and flat nested `replies` arrays.
 * @returns {Object[]}
 */
export function discussionToObservations(discussion) {
    if (!discussion?.id) {
        throw new Error('DISCUSSION_OBSERVATIONS_REQUIRE_NODE_ID')
    }

    const observations = [],
          rootRevision = `${discussion.id}:opened`;

    observations.push({
        providerEntityId    : discussion.id,
        occurrenceKind      : 'discussion.opened',
        occurrenceCoordinate: rootRevision,
        occurredAt          : discussion.createdAt,
        ...projectActor(discussion.author, discussion.authorAssociation ?? null)
    });
    appendEdits(observations, discussion, 'discussion.edited', rootRevision);
    appendClosureState(observations, discussion);

    for (const comment of discussion.comments ?? []) {
        if (!comment?.id || !Array.isArray(comment.replies)) {
            throw new Error('DISCUSSION_OBSERVATIONS_REQUIRE_COMMENT_AND_REPLIES')
        }

        const revisionOf = `${comment.id}:created`;

        observations.push({
            providerEntityId      : comment.id,
            parentProviderEntityId: discussion.id,
            occurrenceKind        : 'discussion.comment',
            occurrenceCoordinate  : revisionOf,
            occurredAt            : comment.createdAt,
            ...projectActor(comment.author, comment.authorAssociation ?? null)
        });
        appendEdits(observations, comment, 'discussion.comment-edited', revisionOf, discussion.id);
        appendDeletion(observations, comment, 'discussion.comment-deleted', discussion.id);

        for (const reply of comment.replies) {
            appendReplyObservations(observations, reply, comment.id)
        }
    }

    appendSnapshotChangeObservation(observations, discussion, 'discussion.observed-snapshot-change', 'snapshot-without-granular-event');

    return observations
}
