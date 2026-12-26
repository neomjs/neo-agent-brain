import {
    actorKindFromTypename,
    appendSnapshotChangeObservation,
    projectActor,
    unattributedEdit
} from './reconciliationPrimitives.mjs';

export {actorKindFromTypename};

/**
 * @summary The GitHub issue-timeline event `__typename` → occurrence-kind whitelist.
 *
 * A whitelist, not a blocklist: an event kind absent from this map produces no observation,
 * so popularity signals and any future event type are refused by construction rather than by
 * an easily-stale deny-list. Every kind here is a lifecycle or metadata fact — never prose.
 *
 * Comments are deliberately NOT here: they are exhausted on their own connection axis and mapped
 * from the issue's `comments`, so a stray `IssueComment` reaching the timeline path is ignored
 * rather than emitted a second time under a different coordinate for the same node.
 * @member {Object<String,String>}
 */
export const TIMELINE_KIND_BY_TYPENAME = {
    ClosedEvent            : 'issue.closed',
    ReopenedEvent          : 'issue.reopened',
    RenamedTitleEvent      : 'issue.renamed',
    LabeledEvent           : 'issue.labeled',
    UnlabeledEvent         : 'issue.unlabeled',
    AssignedEvent          : 'issue.assigned',
    UnassignedEvent        : 'issue.unassigned',
    MilestonedEvent        : 'issue.milestoned',
    DemilestonedEvent      : 'issue.demilestoned',
    ReferencedEvent        : 'issue.referenced',
    CrossReferencedEvent   : 'issue.cross-referenced',
    SubIssueAddedEvent     : 'issue.sub-issue-added',
    SubIssueRemovedEvent   : 'issue.sub-issue-removed',
    ParentIssueAddedEvent  : 'issue.parent-added',
    ParentIssueRemovedEvent: 'issue.parent-removed',
    BlockedByAddedEvent    : 'issue.blocked-by-added',
    BlockingAddedEvent     : 'issue.blocking-added',
    BlockedByRemovedEvent  : 'issue.blocked-by-removed',
    BlockingRemovedEvent   : 'issue.blocking-removed'
};

/**
 * @summary Appends an unattributed body-edit observation when `lastEditedAt` is present.
 * @param {Object[]} observations
 * @param {Object} entity
 * @param {String} occurrenceKind
 * @param {String|null} [parentProviderEntityId=null]
 * @returns {void}
 */
function appendUnattributedEdit(observations, entity, occurrenceKind, parentProviderEntityId = null) {
    if (!entity.lastEditedAt) {
        return
    }

    observations.push({
        providerEntityId    : entity.id,
        ...(parentProviderEntityId ? {parentProviderEntityId} : {}),
        occurrenceKind,
        occurrenceCoordinate: `${entity.id}:edited:${entity.lastEditedAt}`,
        occurredAt          : entity.lastEditedAt,
        ...unattributedEdit()
    })
}

/**
 * @summary Maps one reconciled GitHub issue node into an order-independent set of metadata-only
 * observations for a `community-activity-batch.v1` batch — one per lifecycle fact, never prose.
 *
 * The emitted observation is intentionally free of title/body/label text: it carries the
 * provider entity id, the occurrence kind, a stable revision-distinct coordinate, the moment,
 * and the provider-reported actor identity/kind. Attention eligibility is NOT decided here —
 * the connector reports `occurrenceKind` + `actorKind`, and the server-side classifier alone
 * decides, so this normalizer stays one of several interchangeable producers of the same shape.
 *
 * Identity is stable across runs: the root, each comment, and each timeline event key off the
 * provider's own node id, so re-reconciling the same issue reproduces byte-identical coordinates.
 * Every child occurrence (comment, comment edit, and timeline event) carries
 * `parentProviderEntityId: issue.id` so downstream thread resolution and task bindings can walk
 * from child to issue root. When re-reconciling a source whose issue children were admitted before
 * `parentProviderEntityId` was emitted, `CommunityBatchAdmissionService.admitBatch` verifies the
 * legacy parentless `observationDigest` and upgrades `parent_provider_entity_id` and
 * `occurrence_digest` in place without conflict or duplicate rows.
 * A revision (edit, re-close, re-open) is a distinct coordinate on the same entity, never a
 * silent overwrite of the create.
 * @param {Object}        issue                     A reconciled issue node.
 * @param {String}        issue.id                  The provider node id (stable identity).
 * @param {String}        issue.createdAt           ISO-8601 open moment.
 * @param {String}        [issue.updatedAt]         ISO-8601 last-touched moment; an unexplained advance emits a snapshot-change marker.
 * @param {String}        [issue.lastEditedAt]      ISO-8601 last-edit moment, when the body was edited.
 * @param {Object|null}   [issue.author]            `{login, __typename}`; null for a deleted account.
 * @param {String}        [issue.authorAssociation] Provider association-with-source of the author.
 * @param {Object[]}      [issue.comments]          `[{id, createdAt, lastEditedAt, author, authorAssociation}]`.
 * @param {Object[]}      [issue.timeline]          `[{id, __typename, createdAt, actor}]` normalized events.
 * @returns {Object[]} Observations, each `{providerEntityId, parentProviderEntityId?, occurrenceKind, occurrenceCoordinate, occurredAt, actorId, actorKind, sourceAssociation}`.
 */
export function issueToObservations(issue) {
    if (!issue || typeof issue !== 'object' || !issue.id) {
        throw new Error('ISSUE_OBSERVATIONS_REQUIRE_NODE_ID')
    }

    const observations = [{
        providerEntityId    : issue.id,
        occurrenceKind      : 'issue.opened',
        occurrenceCoordinate: `${issue.id}:opened`,
        occurredAt          : issue.createdAt,
        ...projectActor(issue.author, issue.authorAssociation ?? null)
    }];

    // A body edit is a distinct revision on the same entity, coordinate-separated from the open.
    appendUnattributedEdit(observations, issue, 'issue.edited');

    for (const comment of issue.comments ?? []) {
        if (!comment?.id) {
            throw new Error('ISSUE_OBSERVATIONS_REQUIRE_COMMENT_ID')
        }

        observations.push({
            providerEntityId      : comment.id,
            parentProviderEntityId: issue.id,
            occurrenceKind        : 'issue.comment',
            occurrenceCoordinate  : `${comment.id}:created`,
            occurredAt            : comment.createdAt,
            ...projectActor(comment.author, comment.authorAssociation ?? null)
        });

        appendUnattributedEdit(observations, comment, 'issue.comment-edited', issue.id)
    }

    for (const event of issue.timeline ?? []) {
        const occurrenceKind = TIMELINE_KIND_BY_TYPENAME[event?.__typename];

        // Whitelist gate: an unmapped event kind (incl. any popularity signal) yields nothing.
        if (!occurrenceKind) {
            continue
        }

        if (!event.id) {
            throw new Error('ISSUE_OBSERVATIONS_REQUIRE_EVENT_ID')
        }

        observations.push({
            providerEntityId      : event.id,
            parentProviderEntityId: issue.id,
            occurrenceKind,
            occurrenceCoordinate  : `${event.id}:${occurrenceKind}`,
            occurredAt            : event.createdAt,
            ...projectActor(event.actor)
        })
    }

    // An `updatedAt` strictly newer than every granular occurrence we could see is a change we
    // cannot attribute — a comment/edit behind an access gap, or a provider event we do not fetch.
    // Record it honestly as a snapshot-only change with a null actor and a loss marker, never a
    // fabricated event with a guessed actor.
    appendSnapshotChangeObservation(observations, issue, 'issue.observed-snapshot-change', 'snapshot-without-granular-event');

    return observations
}
