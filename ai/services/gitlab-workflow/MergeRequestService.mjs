import Base                                                from 'neo.mjs/src/core/Base.mjs';
import GitLabClient                                        from './GitLabClient.mjs';
import aiConfig                                            from '../../mcp/server/gitlab-workflow/config.mjs';
import {LIST_MERGE_REQUESTS, GET_MERGE_REQUEST}            from './queries/mrQueries.mjs';
import {MR_SET_LABELS, MR_SET_ASSIGNEES, MR_SET_REVIEWERS} from './queries/mrMutations.mjs';

/**
 * @summary Merge-request-tool service for the GitLab Workflow MCP server.
 *
 * Implements GitLab GraphQL behavior for `listMergeRequests`, `getMergeRequest`,
 * `manageMergeRequestComment`, `manageMergeRequestLabels`, `manageMergeRequestAssignees`, and
 * `manageMergeRequestReviewers` via shared `GitLabClient` transport and workflow helpers.
 * Read methods wrap transport failures in `GitLabClient.apiErrorResponse` so the MR surface
 * returns a uniform structured `{error, code}`.
 *
 * @class Neo.ai.services.gitlab-workflow.MergeRequestService
 * @extends Neo.core.Base
 * @singleton
 */
class MergeRequestService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.gitlab-workflow.MergeRequestService'
         * @protected
         */
        className: 'Neo.ai.services.gitlab-workflow.MergeRequestService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Maps a GitLab `mergeRequest` GraphQL node to the flat MCP-contract item shape.
     * @param {Object} node
     * @returns {Object}
     * @protected
     */
    mapMergeRequest(node) {
        return {
            ...GitLabClient.mapIssuable(node),
            sourceBranch: node.sourceBranch,
            targetBranch: node.targetBranch,
            reviewers   : (node.reviewers?.nodes || []).map(user => user.username)
        };
    }

    /**
     * @summary Lists the configured GitLab project's merge requests via the GitLab GraphQL API.
     * @param {Object} [options={}]
     * @param {Number} [options.limit=30]
     * @param {String} [options.state='opened'] One of `opened` / `closed` / `merged` / `all`.
     * @param {String} [options.author] A single GitLab username to filter by (author).
     * @returns {Promise<Object>} `{items, count}`, or a structured error.
     */
    async listMergeRequests({limit=30, state='opened', author=null} = {}) {
        try {
            const data = await GitLabClient.query(LIST_MERGE_REQUESTS, {
                fullPath      : aiConfig.gitlab.projectPath,
                state,
                first         : limit,
                authorUsername: author
            });

            const nodes = data?.project?.mergeRequests?.nodes || [];

            return {items: nodes.map(node => this.mapMergeRequest(node)), count: nodes.length};
        } catch (error) {
            return GitLabClient.apiErrorResponse(error, 'listing merge requests');
        }
    }

    /**
     * @summary Reads a single GitLab merge request by `iid`.
     * @param {Object}        options
     * @param {Number|String} options.merge_request_iid The MR `iid`.
     * @returns {Promise<Object>} The merge-request item shape, or a structured error.
     */
    async getMergeRequest({merge_request_iid}) {
        try {
            const data = await GitLabClient.query(GET_MERGE_REQUEST, {
                fullPath: aiConfig.gitlab.projectPath,
                iid     : String(merge_request_iid)
            });
            const node = data?.project?.mergeRequest;

            if (!node) {
                return {error: 'Not Found', message: `Merge request !${merge_request_iid} not found in project '${aiConfig.gitlab.projectPath}'.`, code: 'MERGE_REQUEST_NOT_FOUND'};
            }

            return this.mapMergeRequest(node);
        } catch (error) {
            return GitLabClient.apiErrorResponse(error, `reading merge request !${merge_request_iid}`);
        }
    }

    /**
     * @summary Creates or updates a comment (GitLab "note") on a merge request.
     * @param {Object} options
     * @param {String} options.action              `create` | `update`.
     * @param {Number} [options.merge_request_iid] MR `iid` (required for `create`).
     * @param {Number} [options.note_id]           Note id (required for `update`).
     * @param {String} options.body                Comment body.
     * @returns {Promise<Object>} `{message, noteId}` or a structured error.
     */
    async manageMergeRequestComment({action, merge_request_iid, note_id, body}) {
        return GitLabClient.manageNote('mergeRequest', {action, iid: merge_request_iid, noteId: note_id, body});
    }

    /**
     * @summary Adds or removes labels on a merge request via `mergeRequestSetLabels`.
     * @param {Object}        options
     * @param {Number|String} options.merge_request_iid MR `iid`.
     * @param {String}        options.action            `add` | `remove`.
     * @param {String[]}      options.labels            Label names to add or remove.
     * @returns {Promise<Object>} `{message, labels}` or a structured error.
     */
    async manageMergeRequestLabels({merge_request_iid, action, labels}) {
        return GitLabClient.manageLabels('mergeRequest', {
            iid           : merge_request_iid,
            action,
            labels,
            mutation      : MR_SET_LABELS,
            mutationField : 'mergeRequestSetLabels',
            buildVariables: (labelIds, mode) => ({
                labelIds,
                operationMode: mode === 'add' ? 'APPEND' : 'REMOVE'
            })
        });
    }

    /**
     * @summary Adds or removes assignees on a merge request (username-native via `mergeRequestSetAssignees`).
     * @param {Object}        options
     * @param {Number|String} options.merge_request_iid MR `iid`.
     * @param {String}        options.action            `add` (APPEND) | `remove` (REMOVE).
     * @param {String[]}      options.assignees         GitLab usernames.
     * @returns {Promise<Object>} `{message, assignees}` or a structured error.
     */
    async manageMergeRequestAssignees({merge_request_iid, action, assignees}) {
        return GitLabClient.manageParticipants('mergeRequest', 'assignees', {
            action,
            mutation : MR_SET_ASSIGNEES,
            iid      : merge_request_iid,
            usernames: assignees
        });
    }

    /**
     * @summary Adds or removes reviewers on a merge request (username-native via `mergeRequestSetReviewers`).
     * @param {Object}        options
     * @param {Number|String} options.merge_request_iid MR `iid`.
     * @param {String}        options.action            `add` (APPEND) | `remove` (REMOVE).
     * @param {String[]}      options.reviewers         GitLab usernames.
     * @returns {Promise<Object>} `{message, reviewers}` or a structured error.
     */
    async manageMergeRequestReviewers({merge_request_iid, action, reviewers}) {
        return GitLabClient.manageParticipants('mergeRequest', 'reviewers', {
            action,
            mutation : MR_SET_REVIEWERS,
            iid      : merge_request_iid,
            usernames: reviewers
        });
    }
}

export default Neo.setupClass(MergeRequestService);
