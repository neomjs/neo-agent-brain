import aiConfig                               from '../../mcp/server/gitlab-workflow/config.mjs';
import Base                                   from 'neo.mjs/src/core/Base.mjs';
import logger                                 from '../../mcp/server/gitlab-workflow/logger.mjs';
import {executeGraphqlRequest}                from '../shared/forgeGraphqlTransport.mjs';
import {GET_ISSUE_GID, GET_PROJECT_LABEL_IDS} from './queries/issueQueries.mjs';
import {GET_MERGE_REQUEST_GID}                from './queries/mrQueries.mjs';
import {CREATE_NOTE, UPDATE_NOTE}             from './queries/mutations.mjs';

const RESOURCES = {
    issue: {
        gidQuery      : GET_ISSUE_GID,
        label         : 'issue',
        notFoundCode  : 'ISSUE_NOT_FOUND',
        notFoundPrefix: 'Issue',
        sigil         : '#'
    },
    mergeRequest: {
        gidQuery      : GET_MERGE_REQUEST_GID,
        label         : 'merge request',
        notFoundCode  : 'MERGE_REQUEST_NOT_FOUND',
        notFoundPrefix: 'Merge request',
        sigil         : '!'
    }
};

/**
 * @summary Centralized singleton client and shared workflow helpers for the GitLab GraphQL API.
 *
 * Issues authenticated GitLab GraphQL queries/mutations through the shared forge transport retry
 * loop (resolving `aiConfig.gitlab.hostUrl` and `aiConfig.gitlab.token` inline per call) and owns
 * the shared issue/MR workflow primitives (error envelopes, node mapping, label-id resolution,
 * notes, labels, and `MutationOperationMode` participant updates) routed through `this.query(...)`.
 *
 * @class Neo.ai.services.gitlab-workflow.GitLabClient
 * @extends Neo.core.Base
 * @singleton
 */
class GitLabClient extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.gitlab-workflow.GitLabClient'
         * @protected
         */
        className: 'Neo.ai.services.gitlab-workflow.GitLabClient',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * Optional explicit token override for tests or controlled embedded callers.
         * Normal runtime auth uses `aiConfig.gitlab.token` (`NEO_GITLAB_PAT`).
         * @member {String|null} authTokenOverride=null
         * @protected
         */
        authTokenOverride: null,
        /**
         * Maximum retry attempts for transient GitLab transport/gateway failures.
         * @member {Number} maxRetryAttempts=3
         * @protected
         */
        maxRetryAttempts: 3,
        /**
         * Initial retry delay in milliseconds.
         * @member {Number} retryBaseDelayMs=1000
         * @protected
         */
        retryBaseDelayMs: 1000,
        /**
         * Maximum retry delay in milliseconds.
         * @member {Number} retryMaxDelayMs=10000
         * @protected
         */
        retryMaxDelayMs: 10000,
        /**
         * Jitter ratio applied to exponential retry delays.
         * @member {Number} retryJitterRatio=0.2
         * @protected
         */
        retryJitterRatio: 0.2,
        /**
         * HTTP statuses that represent transient GitLab/proxy failures.
         * @member {Number[]} retryableHttpStatuses=[429,502,503,504]
         * @protected
         */
        retryableHttpStatuses: [429, 502, 503, 504]
    }

    /**
     * @summary Resolves the GitLab GraphQL endpoint from config (`${hostUrl}/api/graphql`).
     * @returns {String}
     * @throws {Error} If no host URL is configured.
     * @protected
     */
    getApiUrl() {
        const hostUrl = aiConfig.gitlab.hostUrl;

        if (!hostUrl) {
            throw new Error('Missing GitLab host URL. Set NEO_GITLAB_HOST (or config.gitlab.hostUrl).');
        }

        return `${String(hostUrl).replace(/\/+$/, '')}/api/graphql`;
    }

    /**
     * @summary Resolves the GitLab Personal Access Token from override or config.
     * @returns {String}
     * @throws {Error} If no token is configured.
     * @protected
     */
    getAuthToken() {
        if (this.authTokenOverride) {
            return String(this.authTokenOverride).trim();
        }

        const token = aiConfig.gitlab.token;

        if (!token) {
            logger.error('Missing GitLab PAT; cannot authenticate.');
            throw new Error('Could not authenticate with GitLab. Set NEO_GITLAB_PAT (or config.gitlab.token).');
        }

        return String(token).trim();
    }

    /**
     * @summary Executes a GraphQL query or mutation against the GitLab API.
     * @param {String}  query                 The GraphQL query/mutation string.
     * @param {Object}  [variables={}]        Optional variables for the query.
     * @param {Object}  [options={}]          Behavior options.
     * @param {Boolean} [options.strict=true] Whether any GraphQL `errors` entry is a hard failure.
     * @returns {Promise<Object>} The `data` object, or `{data, errors}` for non-strict partial-data responses.
     * @throws {Error} If the request fails, config is missing, or strict GraphQL error handling rejects the response.
     */
    async query(query, variables={}, options={}) {
        const strict = options?.strict !== false;
        const apiUrl = this.getApiUrl();
        const token  = this.getAuthToken();

        return executeGraphqlRequest({
            url                : apiUrl,
            headers            : {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
            query,
            variables,
            strict,
            attachGraphqlErrors: false,
            bound              : false,
            forgeName          : 'GitLab',
            logPrefix          : 'GitLabClient',
            logger,
            retryConfig        : this
        });
    }

    /**
     * @summary Builds the structured error response for a GitLab API/transport failure.
     * @param {Error}  error
     * @param {String} context Human-readable description of the attempted operation.
     * @returns {Object}
     * @protected
     */
    apiErrorResponse(error, context) {
        logger.error(`Error ${context} via GitLab GraphQL:`, error);
        return {error: 'GitLab API request failed', message: error.message, code: 'GITLAB_API_ERROR'};
    }

    /**
     * @summary Builds the structured error response for a GitLab mutation that returned
     * user-facing validation errors in its `errors` payload.
     * @param {String[]} errors
     * @param {String}   context Human-readable description of the attempted operation.
     * @returns {Object}
     * @protected
     */
    mutationErrorResponse(errors, context) {
        const message = `GitLab rejected ${context}: ${errors.join('; ')}`;
        logger.warn(message);
        return {error: 'GitLab API error', message, code: 'GITLAB_MUTATION_ERROR'};
    }

    /**
     * @summary Returns a GitLab mutation payload's user-facing `errors` array if non-empty.
     * @param {Object} payload The named mutation payload.
     * @returns {String[]|null}
     * @protected
     */
    userErrors(payload) {
        const errors = payload?.errors;
        return Array.isArray(errors) && errors.length > 0 ? errors : null;
    }

    /**
     * @summary Maps shared GitLab issue/merge-request node fields to the flat MCP item shape.
     * @param {Object} node GraphQL issue or merge-request node.
     * @returns {Object}
     * @protected
     */
    mapIssuable(node) {
        return {
            iid      : node.iid,
            title    : node.title,
            state    : node.state,
            webUrl   : node.webUrl,
            createdAt: node.createdAt,
            updatedAt: node.updatedAt,
            labels   : (node.labels?.nodes    || []).map(label => label.title),
            assignees: (node.assignees?.nodes || []).map(user  => user.username)
        };
    }

    /**
     * @summary Resolves project label names to their opaque global ids (drops unknown names).
     * @param {String[]} labelNames
     * @returns {Promise<String[]>}
     * @protected
     */
    async resolveLabelIds(labelNames) {
        if (!labelNames?.length) return [];

        const data          = await this.query(GET_PROJECT_LABEL_IDS, {fullPath: aiConfig.gitlab.projectPath}),
              projectLabels = data?.project?.labels?.nodes || [];

        return labelNames.map(name => projectLabels.find(label => label.title === name)?.id).filter(Boolean);
    }

    /**
     * @summary Creates or updates a comment (GitLab "note") on an issue or merge request.
     * @param {String}        resource        Resource key (`'issue'` | `'mergeRequest'`).
     * @param {Object}        options
     * @param {String}        options.action  `create` | `update`.
     * @param {Number|String} [options.iid]   Resource `iid` (required for `create`).
     * @param {Number|String} [options.noteId] Numeric note id (required for `update`).
     * @param {String}        options.body    Comment body.
     * @returns {Promise<Object>} `{message, noteId}` or a structured error.
     * @protected
     */
    async manageNote(resource, {action, iid, noteId, body}) {
        if (!['create', 'update'].includes(action)) {
            return {error: 'Bad Request', message: "Invalid action. Must be 'create' or 'update'.", code: 'INVALID_ARGUMENTS'};
        }

        const meta        = RESOURCES[resource],
              targetLabel = `${meta.label} ${meta.sigil}${iid}`;

        try {
            if (action === 'create') {
                const gidData    = await this.query(meta.gidQuery, {fullPath: aiConfig.gitlab.projectPath, iid: String(iid)}),
                      noteableId = gidData?.project?.[resource]?.id || null;

                if (!noteableId) {
                    return {error: 'Not Found', message: `${meta.notFoundPrefix} ${meta.sigil}${iid} not found in project '${aiConfig.gitlab.projectPath}'.`, code: meta.notFoundCode};
                }

                const data    = await this.query(CREATE_NOTE, {noteableId, body}),
                      payload = data?.createNote,
                      errors  = this.userErrors(payload);

                if (errors) return this.mutationErrorResponse(errors, `commenting on ${targetLabel}`);

                return {message: `Successfully created comment on ${targetLabel}`, noteId: payload?.note?.id};
            }

            if (!noteId) {
                return {error: 'Bad Request', message: "Missing required argument: 'note_id' is required for updating comments.", code: 'MISSING_ARGUMENTS'};
            }

            const data    = await this.query(UPDATE_NOTE, {id: `gid://gitlab/Note/${noteId}`, body}),
                  payload = data?.updateNote,
                  errors  = this.userErrors(payload);

            if (errors) return this.mutationErrorResponse(errors, `updating comment ${noteId}`);

            return {message: `Successfully updated comment ${noteId}`, noteId: payload?.note?.id};
        } catch (error) {
            return this.apiErrorResponse(error, `managing comment on ${targetLabel}`);
        }
    }

    /**
     * @summary Adds or removes labels on an issue or merge request after resolving names to global ids.
     * @param {String}        resource               Resource key (`'issue'` | `'mergeRequest'`).
     * @param {Object}        options
     * @param {Number|String} options.iid            Resource `iid`.
     * @param {String}        options.action         `add` | `remove`.
     * @param {String[]}      options.labels         Label names to add or remove.
     * @param {String}        options.mutation       GraphQL mutation document.
     * @param {String}        options.mutationField  Mutation payload key on `data`.
     * @param {Function}      options.buildVariables `(labelIds, action) => Object` mutation-specific variables.
     * @returns {Promise<Object>} `{message, labels}` or a structured error.
     * @protected
     */
    async manageLabels(resource, {iid, action, labels, mutation, mutationField, buildVariables}) {
        if (!['add', 'remove'].includes(action)) {
            return {error: 'Bad Request', message: "Invalid action. Must be 'add' or 'remove'.", code: 'INVALID_ARGUMENTS'};
        }

        const meta        = RESOURCES[resource],
              targetLabel = `${meta.label} ${meta.sigil}${iid}`;

        try {
            const labelIds = await this.resolveLabelIds(labels);

            if (labelIds.length !== (labels?.length || 0)) {
                return {error: 'Not Found', message: `One or more labels not found in project '${aiConfig.gitlab.projectPath}': ${labels.join(', ')}`, code: 'LABEL_NOT_FOUND'};
            }

            const data = await this.query(mutation, {
                projectPath: aiConfig.gitlab.projectPath,
                iid        : String(iid),
                ...buildVariables(labelIds, action)
            });
            const payload = data?.[mutationField],
                  errors  = this.userErrors(payload);

            if (errors) return this.mutationErrorResponse(errors, `${action === 'add' ? 'adding labels to' : 'removing labels from'} ${targetLabel}`);

            return {
                message: `Successfully ${action === 'add' ? 'added labels to' : 'removed labels from'} ${targetLabel}`,
                labels : (payload?.[resource]?.labels?.nodes || []).map(label => label.title)
            };
        } catch (error) {
            return this.apiErrorResponse(error, `managing labels on ${targetLabel}`);
        }
    }

    /**
     * @summary Runs a username-native `MutationOperationMode` participant mutation (`assignees` / `reviewers`).
     * @param {String}        resource              Resource key (`'issue'` | `'mergeRequest'`).
     * @param {String}        participantField      Connection/result key (`'assignees'` | `'reviewers'`).
     * @param {Object}        options
     * @param {String}        options.mutation      GraphQL mutation document.
     * @param {Number|String} options.iid           Resource `iid`.
     * @param {String[]}      options.usernames     GitLab usernames.
     * @param {String}        options.operationMode `APPEND` | `REMOVE` | `REPLACE`.
     * @returns {Promise<Object>} `{message, [participantField]}` on success, or a structured error.
     * @protected
     */
    async setParticipants(resource, participantField, {mutation, iid, usernames, operationMode}) {
        const meta          = RESOURCES[resource],
              targetLabel   = `${meta.label} ${meta.sigil}${iid}`,
              context       = `setting ${participantField} on ${targetLabel}`,
              mutationField = `${resource}Set${participantField[0].toUpperCase()}${participantField.slice(1)}`,
              inputField    = `${participantField.slice(0, -1)}Usernames`;

        try {
            const data = await this.query(mutation, {
                projectPath : aiConfig.gitlab.projectPath,
                iid         : String(iid),
                [inputField]: usernames,
                operationMode
            });
            const payload = data?.[mutationField],
                  errors  = this.userErrors(payload);

            if (errors) return this.mutationErrorResponse(errors, context);

            return {
                message           : `Successfully updated ${participantField} on ${targetLabel}`,
                [participantField]: (payload?.[resource]?.[participantField]?.nodes || []).map(user => user.username)
            };
        } catch (error) {
            return this.apiErrorResponse(error, context);
        }
    }

    /**
     * @summary Validates an `add` | `remove` action and delegates to {@link #setParticipants}.
     * @param {String} resource         Resource key (`'issue'` | `'mergeRequest'`).
     * @param {String} participantField Connection/result key (`'assignees'` | `'reviewers'`).
     * @param {Object} options          Parameters forwarded to {@link #setParticipants}, plus `action`.
     * @returns {Promise<Object>}
     * @protected
     */
    async manageParticipants(resource, participantField, {action, ...rest}) {
        if (!['add', 'remove'].includes(action)) {
            return {error: 'Bad Request', message: "Invalid action. Must be 'add' or 'remove'.", code: 'INVALID_ARGUMENTS'};
        }

        return this.setParticipants(resource, participantField, {...rest, operationMode: action === 'add' ? 'APPEND' : 'REMOVE'});
    }
}

export default Neo.setupClass(GitLabClient);
