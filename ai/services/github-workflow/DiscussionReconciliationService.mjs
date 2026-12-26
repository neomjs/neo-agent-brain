import Base                                                  from 'neo.mjs/src/core/Base.mjs';
import CommunityBatchAdmissionService                        from '../memory-core/CommunityBatchAdmissionService.mjs';
import GraphqlService                                        from './GraphqlService.mjs';
import SourceRegistryService                                 from '../memory-core/SourceRegistryService.mjs';
import {deletionToObservation}                               from './community/githubIssueAbsence.mjs';
import {reconcileDiscussionActivity}                         from './community/githubDiscussionReconciliation.mjs';
import {fetchVerifiedEntityNodes, reconcileRegisteredSource} from './community/reconciliationPrimitives.mjs';
import {
    FETCH_RECONCILE_DISCUSSIONS, FETCH_RECONCILE_DISCUSSION_COMMENTS,
    FETCH_RECONCILE_DISCUSSION_REPLIES, FETCH_RECONCILE_DISCUSSION_CENSUS,
    FETCH_RECONCILE_DISCUSSION_CONTENT_EDIT_HEADS, FETCH_RECONCILE_DISCUSSION_CONTENT_EDITS,
    FETCH_RECONCILE_DISCUSSION_CONTENT_REVISIONS
} from './queries/discussionReconciliationQueries.mjs';

const DISCUSSION_CONTENT_TYPENAMES = new Set(['Discussion', 'DiscussionComment']),
      DISCUSSION_CREATE_KINDS      = new Set(['discussion.opened', 'discussion.comment', 'discussion.reply']);

/**
 * @summary Reconciles visible Discussion creations and revisions into neutral durable admission.
 * Comments and nested replies have independent pagination; missing deletion/lifecycle history stays
 * explicit in coverage. The local/hosted coordinator owns scheduling and the admission policy, just
 * as for the issue and PR siblings. This family adapter never grants wake or Task authority.
 * @class Neo.ai.services.github-workflow.DiscussionReconciliationService
 * @extends Neo.core.Base
 * @singleton
 */
class DiscussionReconciliationService extends Base {
    static config = {
        /** @member {String} className='Neo.ai.services.github-workflow.DiscussionReconciliationService' */
        className: 'Neo.ai.services.github-workflow.DiscussionReconciliationService',
        /** @member {Boolean} singleton=true */
        singleton: true
    }

    /**
     * @summary Reconciles one ACTIVE source and submits a metadata-only batch for durable admission.
     * The checkpoint is a CAS basis, never a root resume cursor. Provider calls and admission are
     * injected for local/hosted composition; this adapter owns no scheduling or attention policy.
     * @param {Object} spec Source identity, owner/repo, batchId, and optional observedAt.
     * @param {Object} [spec.pageSizes] Root/child/edit provider page sizes.
     * @param {Object} [spec.caps] Optional honest work caps consumed by the runner.
     * @param {Function} [spec.acquireDeletionEvidence] Explicit provider evidence for vanished IDs.
     * @param {Object} [spec.admissionService] Sole checkpoint owner.
     * @param {Object} [spec.graphqlService] Provider acquisition dependency.
     * @param {Object} [spec.registryService] Server-authoritative source registry.
     * @returns {Promise<Object>} The admission receipt, including a conflict when its basis is stale.
     */
    async reconcile({
        sourceInstanceId, resourceFamily = 'discussions', owner, repo, batchId, observedAt,
        pageSizes = {}, caps = {},
        acquireDeletionEvidence = async () => ({}),
        admissionService        = CommunityBatchAdmissionService,
        graphqlService          = GraphqlService,
        registryService         = SourceRegistryService
    }) {
        const {rootPage = 50, childPage = 50, editPage = 100} = pageSizes;
        let creates = new Map();

        return reconcileRegisteredSource({
            sourceInstanceId, resourceFamily, batchId, observedAt,
            registryService, admissionService, acquireDeletionEvidence,
            inactiveSourceError       : 'DISCUSSION_RECONCILIATION_SOURCE_NOT_ACTIVE',
            adapterSchemaVersion      : 'github-discussion.v1',
            providerStateSchemaVersion: 'github-discussion-state.v1',
            run                       : () => reconcileDiscussionActivity(
                this.buildSeams({graphqlService, owner, repo, rootPage, childPage, editPage}), caps
            ),
            selectPriorInventory: prior => {
                creates = new Map(prior
                    .filter(item => DISCUSSION_CREATE_KINDS.has(item.occurrenceKind))
                    .map(item => [item.providerEntityId, item]));
                return [...creates.keys()]
            },
            selectCurrentInventory: result => result.currentInventory,
            selectAbsenceInventory: result => result.currentEntityInventory,
            // The injected provider-proof seam is the only authority for a vanished entity's deletion.
            // Without evidence, disappearance remains an access gap and never erases admitted history.
            projectDeletionObservations: ({absences, observedAt: ts}) => absences.deleted.map(deletion => {
                const priorCreate = creates.get(deletion.providerEntityId),
                      kind        = priorCreate?.occurrenceKind === 'discussion.comment'
                          ? 'discussion.comment-deleted'
                          : priorCreate?.occurrenceKind === 'discussion.reply'
                          ? 'discussion.reply-deleted'
                          : 'discussion.deleted',
                      observation = deletionToObservation(deletion, {occurrenceKind: kind, observedAt: ts});

                return {...observation, parentProviderEntityId: priorCreate?.parentProviderEntityId ?? null}
            })
        })
    }

    /**
     * @summary Adapts independent metadata-only GraphQL connections to the pure runner contract.
     * @param {Object} options Provider dependency, repository coordinates and page sizes.
     * @returns {Object} Acquisition and verification seams.
     * @protected
     */
    buildSeams({graphqlService, owner, repo, rootPage = 50, childPage = 50, editPage = 100}) {
        const query = (document, variables) => graphqlService.query(document, variables);

        const fetchDiscussionsConnection = async (document, cursor) => {
            const c = (await query(document, {owner, repo, after: cursor, rootPage}))?.repository?.discussions;
            return {discussions: c?.nodes ?? [], pageInfo: c?.pageInfo, totalCount: c?.totalCount}
        };

        const fetchNodeConnection = async (document, variables, field) => {
            const node = (await query(document, variables))?.node;
            return {id: node?.id, updatedAt: node?.updatedAt, [field]: node?.[field]}
        };

        const verifyNodes = options => fetchVerifiedEntityNodes({
            query,
            allowedTypenames  : DISCUSSION_CONTENT_TYPENAMES,
            batchInvalidError : 'DISCUSSION_RECONCILIATION_ENTITY_BATCH_INVALID',
            mutatedErrorPrefix: 'DISCUSSION_RECONCILIATION_CONTENT_MUTATED',
            ...options
        });

        return {
            fetchDiscussionsPage: ({cursor}) => fetchDiscussionsConnection(FETCH_RECONCILE_DISCUSSIONS, cursor),
            fetchCommentsPage   : ({discussionId, cursor}) => fetchNodeConnection(
                FETCH_RECONCILE_DISCUSSION_COMMENTS, {discussionId, after: cursor, childPage}, 'comments'
            ),
            fetchRepliesPage: ({commentId, cursor}) => fetchNodeConnection(
                FETCH_RECONCILE_DISCUSSION_REPLIES, {commentId, after: cursor, childPage}, 'replies'
            ),
            fetchContentEditHeads: ({entities}) => verifyNodes({
                entities,
                document       : FETCH_RECONCILE_DISCUSSION_CONTENT_EDIT_HEADS,
                extraVariables : editPage ? {editPage} : undefined,
                verifyCreatedAt: true
            }),
            fetchContentEditsPage: async ({entityNodeId, cursor}) => (await query(
                FETCH_RECONCILE_DISCUSSION_CONTENT_EDITS, {entityId: entityNodeId, after: cursor, editPage}
            ))?.node,
            verifyContentEntities: ({entities}) => verifyNodes({
                entities, document: FETCH_RECONCILE_DISCUSSION_CONTENT_REVISIONS
            }),
            fetchCensusPage: ({cursor}) => fetchDiscussionsConnection(FETCH_RECONCILE_DISCUSSION_CENSUS, cursor)
        }
    }
}

export default Neo.setupClass(DiscussionReconciliationService);
