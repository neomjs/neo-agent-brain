import Base                                                     from 'neo.mjs/src/core/Base.mjs';
import GitLabClient                                             from './GitLabClient.mjs';
import aiConfig                                                 from '../../mcp/server/gitlab-workflow/config.mjs';
import {LIST_ISSUES}                                            from './queries/issueQueries.mjs';
import {CREATE_ISSUE, UPDATE_ISSUE_LABELS, ISSUE_SET_ASSIGNEES} from './queries/mutations.mjs';

/**
 * @summary Issue-tool service for the GitLab Workflow MCP server.
 *
 * Implements GitLab GraphQL behavior for `listIssues`, `createIssue`, `manageIssueComment`,
 * `manageIssueLabels`, and `manageIssueAssignees` via shared `GitLabClient` transport and
 * workflow helpers.
 *
 * @class Neo.ai.services.gitlab-workflow.IssueService
 * @extends Neo.core.Base
 * @singleton
 */
class IssueService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.gitlab-workflow.IssueService'
         * @protected
         */
        className: 'Neo.ai.services.gitlab-workflow.IssueService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Lists the configured GitLab project's issues via the GitLab GraphQL API.
     * @param {Object} [options={}]
     * @param {Number} [options.limit=30]
     * @param {String} [options.state='opened'] One of `opened` / `closed` / `all`.
     * @param {String} [options.labels] Comma-separated label names to filter by.
     * @param {String} [options.assignee] A single GitLab username to filter by.
     * @returns {Promise<Object>} `{items, count}`.
     */
    async listIssues({limit=30, state='opened', labels=null, assignee=null} = {}) {
        const data = await GitLabClient.query(LIST_ISSUES, {
            fullPath         : aiConfig.gitlab.projectPath,
            state,
            first            : limit,
            labelName        : labels ? labels.split(',').map(label => label.trim()).filter(Boolean) : null,
            assigneeUsernames: assignee ? [assignee] : null
        });

        const nodes = data?.project?.issues?.nodes || [];

        return {items: nodes.map(node => GitLabClient.mapIssuable(node)), count: nodes.length};
    }

    /**
     * @summary Creates a GitLab issue, then optionally applies assignees.
     *
     * Labels are assigned by name during creation. Assignees are applied in a follow-up
     * `issueSetAssignees`; a failed assign does not roll back the created issue and is surfaced
     * as `assigneeWarning`.
     *
     * @param {Object}   options
     * @param {String}   options.title
     * @param {String}   [options.body='']      Markdown issue description.
     * @param {String[]} [options.labels=[]]    Label names to assign on creation.
     * @param {String[]} [options.assignees=[]] GitLab usernames to assign.
     * @returns {Promise<Object>} `{iid, title, webUrl, assignees?|assigneeWarning?}` or a structured error.
     */
    async createIssue({title, body='', labels=[], assignees=[]}) {
        try {
            const data = await GitLabClient.query(CREATE_ISSUE, {
                projectPath: aiConfig.gitlab.projectPath,
                title,
                description: body,
                labels     : labels?.length ? labels : null
            });
            const payload = data?.createIssue,
                  errors  = GitLabClient.userErrors(payload);

            if (errors) return GitLabClient.mutationErrorResponse(errors, `creating issue "${title}"`);

            const issue  = payload?.issue,
                  result = {iid: issue?.iid, title: issue?.title, webUrl: issue?.webUrl};

            if (assignees?.length && issue?.iid) {
                const assignResult = await GitLabClient.setParticipants('issue', 'assignees', {
                    mutation     : ISSUE_SET_ASSIGNEES,
                    iid          : issue.iid,
                    usernames    : assignees,
                    operationMode: 'APPEND'
                });

                if (assignResult.error) {
                    result.assigneeWarning = assignResult.message;
                } else {
                    result.assignees = assignResult.assignees;
                }
            }

            return result;
        } catch (error) {
            return GitLabClient.apiErrorResponse(error, `creating issue "${title}"`);
        }
    }

    /**
     * @summary Creates or updates a comment (GitLab "note") on an issue.
     * @param {Object} options
     * @param {String} options.action         `create` | `update`.
     * @param {Number} [options.issue_number] Issue `iid` (required for `create`).
     * @param {Number} [options.note_id]      Note id (required for `update`).
     * @param {String} options.body           Comment body.
     * @returns {Promise<Object>} `{message, noteId}` or a structured error.
     */
    async manageIssueComment({action, issue_number, note_id, body}) {
        return GitLabClient.manageNote('issue', {action, iid: issue_number, noteId: note_id, body});
    }

    /**
     * @summary Adds or removes labels on an issue via `updateIssue` split `addLabelIds` / `removeLabelIds`.
     * @param {Object}   options
     * @param {Number}   options.issue_number Issue `iid`.
     * @param {String}   options.action       `add` | `remove`.
     * @param {String[]} options.labels       Label names to add or remove.
     * @returns {Promise<Object>} `{message, labels}` or a structured error.
     */
    async manageIssueLabels({issue_number, action, labels}) {
        return GitLabClient.manageLabels('issue', {
            iid           : issue_number,
            action,
            labels,
            mutation      : UPDATE_ISSUE_LABELS,
            mutationField : 'updateIssue',
            buildVariables: (labelIds, mode) => ({
                addLabelIds   : mode === 'add'    ? labelIds : null,
                removeLabelIds: mode === 'remove' ? labelIds : null
            })
        });
    }

    /**
     * @summary Adds or removes assignees on an issue (username-native via `issueSetAssignees`).
     * @param {Object}   options
     * @param {Number}   options.issue_number Issue `iid`.
     * @param {String}   options.action       `add` (APPEND) | `remove` (REMOVE).
     * @param {String[]} options.assignees    GitLab usernames.
     * @returns {Promise<Object>} `{message, assignees}` or a structured error.
     */
    async manageIssueAssignees({issue_number, action, assignees}) {
        return GitLabClient.manageParticipants('issue', 'assignees', {
            action,
            mutation : ISSUE_SET_ASSIGNEES,
            iid      : issue_number,
            usernames: assignees
        });
    }
}

export default Neo.setupClass(IssueService);
