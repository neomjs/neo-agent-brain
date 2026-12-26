import Base                                                          from 'neo.mjs/src/core/Base.mjs';
import CommunityBatchAdmissionService                                from '../memory-core/CommunityBatchAdmissionService.mjs';
import GraphqlService                                                from './GraphqlService.mjs';
import SourceRegistryService                                         from '../memory-core/SourceRegistryService.mjs';
import {reconcilePullRequestActivity}                                from './community/githubPullRequestReconciliation.mjs';
import {fetchVerifiedEntityNodes, reconcileRegisteredSource}         from './community/reconciliationPrimitives.mjs';
import {exhaustGraphqlConversation, exhaustRepositoryReviewComments} from './PullRequestHistoryService.mjs';
import {
    FETCH_RECONCILE_PULL_REQUEST_CENSUS, FETCH_RECONCILE_PULL_REQUEST_CHILDREN,
    FETCH_RECONCILE_PULL_REQUEST_CONTENT_REVISIONS, FETCH_RECONCILE_PULL_REQUEST_TIMELINE,
    FETCH_RECONCILE_PULL_REQUESTS, FETCH_RECONCILE_USER_CONTENT_EDIT_HEADS,
    FETCH_RECONCILE_USER_CONTENT_EDITS
} from './queries/pullRequestReconciliationQueries.mjs';

const CONTENT_EDIT_TYPENAMES = new Set([
    'PullRequest', 'IssueComment', 'PullRequestReview', 'PullRequestReviewComment'
]);

/**
 * @class Neo.ai.services.github-workflow.PullRequestReconciliationService
 * @extends Neo.core.Base
 * @summary Orchestrates durable, exhaustive PR/review occurrence reconciliation. Every pass
 * re-enumerates OPEN/CLOSED/MERGED roots, reuses PullRequestHistoryService's independently
 * progress-checked comment/review pagination and two-pass inline-comment verification, exhausts
 * provider timeline events, verifies the root census, assembles one metadata-only neutral batch,
 * and advances its checkpoint only through durable admission.
 *
 * Deletion evidence remains fail-closed: a vanished root becomes `pull_request.deleted` only when
 * the injected provider seam supplies a tombstone; otherwise it is an inventory-access gap. GitHub
 * review and inline-review-comment deletion histories that have no exhaustive tombstone surface are
 * named by runner coverage rather than fabricated.
 */
class PullRequestReconciliationService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.github-workflow.PullRequestReconciliationService'
         * @protected
         */
        className: 'Neo.ai.services.github-workflow.PullRequestReconciliationService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Runs one PR-family reconciliation and submits its neutral batch for admission.
     * @param {Object} spec
     * @param {String} spec.sourceInstanceId
     * @param {String} [spec.resourceFamily='pulls']
     * @param {String} spec.owner
     * @param {String} spec.repo
     * @param {String} spec.batchId
     * @param {String} [spec.observedAt]
     * @param {Object} [spec.pageSizes] `{rootPage, childPage, timelinePage, editPage}`.
     * @param {Object} [spec.caps] `{maxRootPages, maxTimelinePagesPerPullRequest, maxEditPagesPerEntity}`.
     * @param {Function} [spec.acquireDeletionEvidence] async vanished root ids → provider evidence map.
     * @param {Object} [spec.admissionService]
     * @param {Object} [spec.graphqlService]
     * @param {Object} [spec.registryService]
     * @returns {Promise<Object>} Admission receipt.
     */
    async reconcile({
        sourceInstanceId, resourceFamily = 'pulls', owner, repo, batchId, observedAt,
        pageSizes = {}, caps = {},
        acquireDeletionEvidence = async () => ({}),
        admissionService        = CommunityBatchAdmissionService,
        graphqlService          = GraphqlService,
        registryService         = SourceRegistryService
    }) {
        const {rootPage = 50, childPage = 100, timelinePage = 100, editPage = 100} = pageSizes;

        return reconcileRegisteredSource({
            sourceInstanceId, resourceFamily, batchId, observedAt,
            registryService, admissionService, acquireDeletionEvidence,
            inactiveSourceError       : 'PULL_REQUEST_RECONCILIATION_SOURCE_NOT_ACTIVE',
            rootOccurrenceKind        : 'pull_request.opened',
            adapterSchemaVersion      : 'github-pull-request.v1',
            providerStateSchemaVersion: 'github-pull-request-state.v1',
            deletionOccurrenceKind    : 'pull_request.deleted',
            run                       : () => reconcilePullRequestActivity(
                this.buildSeams({graphqlService, owner, repo, rootPage, childPage, timelinePage, editPage}),
                caps
            )
        })
    }

    /**
     * @summary Builds the live acquisition seams consumed by reconcilePullRequestActivity.
     * @param {Object} deps
     * @returns {Object}
     * @protected
     */
    buildSeams({graphqlService, owner, repo, rootPage, childPage, timelinePage, editPage}) {
        const query = (queryString, variables) => graphqlService.query(queryString, variables),
              rest  = (method, path) => graphqlService.rest(method, path);

        const fetchPullRequestsConnection = async (document, variables) => {
            const connection = (await query(document, variables))?.repository?.pullRequests;

            return {
                pullRequests: (connection?.nodes ?? []).map(node => ({...node, timeline: node.timelineItems})),
                pageInfo    : connection?.pageInfo,
                totalCount  : connection?.totalCount
            }
        };

        // Stable node ids bridge REST-enumerated inline comments while keeping high-multiplicity
        // edit connections out of root/comment/review census queries; isolateNodeErrors keeps one
        // missing or duplicated node scoped to its owning PR.
        const verifyNodes = options => fetchVerifiedEntityNodes({
            query,
            allowedTypenames  : CONTENT_EDIT_TYPENAMES,
            mutatedErrorPrefix: 'PULL_REQUEST_RECONCILIATION_CONTENT_MUTATED',
            isolateNodeErrors : true,
            ...options
        });

        return {
            fetchPullRequestsPage: ({cursor}) => fetchPullRequestsConnection(FETCH_RECONCILE_PULL_REQUESTS, {
                owner, repo, after: cursor, rootPage, childPage, timelinePage
            }),
            exhaustConversation: ({pullRequest}) => exhaustGraphqlConversation({
                pullRequest, query, owner, repo, childrenQuery: FETCH_RECONCILE_PULL_REQUEST_CHILDREN
            }),
            fetchTimelinePage: async ({pullRequestId, cursor}) => {
                const data = await query(FETCH_RECONCILE_PULL_REQUEST_TIMELINE, {
                          pullRequestId, after: cursor, timelinePage
                      }),
                      pullRequest = data?.node,
                      connection  = pullRequest?.timelineItems;

                return {
                    events             : connection?.nodes,
                    pageInfo           : connection?.pageInfo,
                    filteredCount      : connection?.filteredCount,
                    connectionUpdatedAt: connection?.updatedAt,
                    rootUpdatedAt      : pullRequest?.updatedAt
                }
            },
            fetchReviewCommentSnapshot: () => exhaustRepositoryReviewComments({rest, owner, repo, includeActorMetadata: true}),
            fetchContentEditHeads     : ({entities}) => verifyNodes({
                entities,
                document         : FETCH_RECONCILE_USER_CONTENT_EDIT_HEADS,
                extraVariables   : {editPage},
                missingIdError   : 'PULL_REQUEST_RECONCILIATION_CONTENT_NODE_ID_MISSING',
                batchInvalidError: 'PULL_REQUEST_RECONCILIATION_CONTENT_EDIT_HEADS_INVALID',
                verifyCreatedAt  : true,
                projectValue     : (entity, node) => ({
                    ...entity,
                    includesCreatedEdit: node.includesCreatedEdit,
                    userContentEdits   : node.userContentEdits
                })
            }),
            fetchContentEditsPage: async ({entityNodeId, cursor}) => (await query(
                FETCH_RECONCILE_USER_CONTENT_EDITS,
                {entityId: entityNodeId, after: cursor, editPage}
            ))?.node,
            verifyContentEntities: ({entities}) => verifyNodes({
                entities,
                document         : FETCH_RECONCILE_PULL_REQUEST_CONTENT_REVISIONS,
                getNodeId        : entity => entity?.id,
                missingIdError   : 'PULL_REQUEST_RECONCILIATION_CONTENT_VERIFICATION_ID_INVALID',
                batchInvalidError: 'PULL_REQUEST_RECONCILIATION_CONTENT_VERIFICATION_INVALID'
            }),
            fetchCensusPage: ({cursor}) => fetchPullRequestsConnection(FETCH_RECONCILE_PULL_REQUEST_CENSUS, {
                owner, repo, after: cursor, rootPage
            })
        }
    }
}

export default Neo.setupClass(PullRequestReconciliationService);
