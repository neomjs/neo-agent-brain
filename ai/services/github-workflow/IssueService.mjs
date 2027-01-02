import {createHash}                                                                                                                                                                                                                from 'node:crypto';
import aiConfig                                                                                                                                                                                                                    from '../../mcp/server/github-workflow/config.mjs';
import Base                                                                                                                                                                                                                        from 'neo.mjs/src/core/Base.mjs';
import GraphqlService                                                                                                                                                                                                              from './GraphqlService.mjs';
import RepositoryService                                                                                                                                                                                                           from './RepositoryService.mjs';
import logger                                                                                                                                                                                                                      from '../../mcp/server/github-workflow/logger.mjs';
import {applyCommentSelector}                                                                                                                                                                                                      from './shared/commentSelector.mjs';
import {projectConversationTrust}                                                                                                                                                                                                  from './shared/conversationTrust.mjs';
import {resolveRepositoryTarget}                                                                                                                                                                                                   from './shared/repositoryTarget.mjs';
import {checkRepoIssueStockAdmission, evaluateIssueStockAdmission, resolveIssueStockCeiling, validateAdmissionException}                                                                                                           from './shared/issueStockAdmission.mjs';
import {checkLookBackAdmission, resolveLookBackRegister}                                                                                                                                                                           from './shared/lookBackAdmission.mjs';
import {appendSelfClaimReasonFooter, evaluatePublicSelfClaimWithRoster, persistSelfClaimAuditComment, validateSelfClaimReason}                                                                                                     from './shared/selfClaimGuard.mjs';
import {GET_ISSUE_LABEL_IDS, GET_PULL_REQUEST_LABEL_IDS, GET_ISSUE_PARENT, GET_BLOCKED_BY, GET_ISSUE_ASSIGNEES, GET_ISSUE_CONVERSATION, GET_REPO_OPEN_STOCK, FETCH_ISSUES_LIST, FETCH_ISSUES_LIST_NO_FILTER, buildIssuesListQuery} from './queries/issueQueries.mjs';
import {GET_PULL_REQUEST_ID}                                                                                                                                                                                                       from './queries/pullRequestQueries.mjs';
import {GET_FILE_TEXT}                                                                                                                                                                                                             from './queries/repositoryQueries.mjs';
import {
    ADD_LABELS, REMOVE_LABELS, ADD_SUB_ISSUE, REMOVE_SUB_ISSUE, ADD_BLOCKED_BY, REMOVE_BLOCKED_BY,
    GET_ISSUE_ID, GET_ISSUE_BODY_TARGET, GET_PULL_REQUEST_BODY_TARGET, UPDATE_ISSUE_BODY, UPDATE_PULL_REQUEST_BODY,
    GET_ISSUE_CLOSE_TARGET, CLOSE_ISSUE, ADD_COMMENT, UPDATE_COMMENT, GET_ISSUE_COMMENT_TARGET,
    GET_PROJECT_V2_METADATA, ADD_PROJECT_V2_ITEM, DELETE_PROJECT_V2_ITEM, FIND_PROJECT_V2_ITEM_BY_CONTENT,
    UPDATE_PROJECT_V2_ITEM_SINGLE_SELECT
} from './queries/mutations.mjs';

import nullIfNotFound from './shared/nullIfNotFound.mjs';

/**
 * The reasons GitHub's `closeIssue` accepts (`IssueClosedStateReason`).
 * @type {String[]}
 */
const CLOSE_REASONS = ['COMPLETED', 'NOT_PLANNED', 'DUPLICATE'];

/**
 * Whether a value can be an issue number: GitHub numbers issues from 1.
 * @param {*} value
 * @returns {Boolean}
 */
const isIssueNumber = value => Number.isInteger(value) && value > 0;


/**
 * @summary Service for interacting with GitHub issues via the GraphQL API.
 *
 * This service provides a high-level abstraction for managing GitHub issues.
 * Capabilities include:
 * - Listing issues with advanced filtering (state, labels, assignees)
 * - Creating, updating, and assigning issues
 * - Managing issue labels
 * - Handling issue relationships (parent-child, blocked-by) via custom GraphQL mutations
 * - Commenting on issues
 *
 * @class Neo.ai.services.github-workflow.IssueService
 * @extends Neo.core.Base
 * @singleton
 */
class IssueService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.github-workflow.IssueService'
         * @protected
         */
        className: 'Neo.ai.services.github-workflow.IssueService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * @member {String[]} writePermissions=['ADMIN', 'MAINTAIN', 'WRITE']
         * @protected
         */
        writePermissions: ['ADMIN', 'MAINTAIN', 'WRITE']
    }

    /**
     * @summary Builds a structured service error response payload.
     * @param {String}      error   Short error category label.
     * @param {String}      code    Machine-readable error code.
     * @param {String}      message Human-readable error message.
     * @param {Object|null} [extra] Optional extra metadata fields merged into the payload.
     * @returns {Object}
     * @protected
     */
    buildErrorResult(error, code, message, extra) {
        return extra ? {error, message, code, ...extra} : {error, message, code};
    }

    /**
     * @summary Logs a GraphQL failure and returns the standard `GRAPHQL_API_ERROR` response.
     * @param {String} logContext Context message passed to `logger.error`.
     * @param {Error}  error      Caught error instance.
     * @param {String} [message]  Optional override for the returned error message.
     * @returns {Object}
     * @protected
     */
    handleGraphqlError(logContext, error, message = error.message) {
        logger.error(logContext, error);
        return this.buildErrorResult('GraphQL API request failed', 'GRAPHQL_API_ERROR', message);
    }

    /**
     * @summary Logs a GitHub REST API failure and returns the standard `GITHUB_API_ERROR` response.
     * @param {String} logContext Context message passed to `logger.error`.
     * @param {Error}  error      Caught error instance.
     * @returns {Object}
     * @protected
     */
    handleGithubApiError(logContext, error) {
        logger.error(logContext, error);
        return this.buildErrorResult('GitHub API request failed', 'GITHUB_API_ERROR', error.message);
    }

    /**
     * @summary Resolves a repository target from an explicit target or repo string, falling back to config defaults.
     * @param {String} [repo]             Optional bare name or `owner/name` repository target.
     * @param {Object} [repositoryTarget] Already-resolved repository target.
     * @returns {Object} Resolved repository target or structured error.
     * @protected
     */
    resolveTarget(repo, repositoryTarget) {
        return repositoryTarget || resolveRepositoryTarget(repo, {owner: aiConfig.owner, repo: aiConfig.repo});
    }

    /**
     * @summary Validates a dispatcher `action` against an allow-list.
     * @param {String}   action         Caller-supplied action.
     * @param {String[]} allowedActions Permitted action names.
     * @returns {Object|null} Structured `INVALID_ARGUMENTS` error, or `null` when valid.
     * @protected
     */
    validateAction(action, allowedActions) {
        if (allowedActions.includes(action)) return null;

        const quoted  = allowedActions.map(item => `'${item}'`),
              listing = quoted.length === 1
                  ? quoted[0]
                  : quoted.length === 2
                      ? `${quoted[0]} or ${quoted[1]}`
                      : `${quoted.slice(0, -1).join(', ')}, or ${quoted[quoted.length - 1]}`;

        return this.buildErrorResult('Bad Request', 'INVALID_ARGUMENTS', `Invalid action. Must be ${listing}.`);
    }

    /**
     * @summary Validates that exactly one of `issue_number` or `pr_number` was supplied.
     * @param {Number} [issue_number] Issue number.
     * @param {Number} [pr_number]    Pull request number.
     * @returns {Object|null} Structured validation error, or `null` when valid.
     * @protected
     */
    validateTargetNumber(issue_number, pr_number) {
        if (issue_number && pr_number) {
            return this.buildErrorResult('Bad Request', 'INVALID_ARGUMENTS', "Please provide either 'pr_number' or 'issue_number', not both.");
        }
        if (!issue_number && !pr_number) {
            return this.buildErrorResult('Bad Request', 'MISSING_ARGUMENTS', "Missing required argument: Please provide 'pr_number' or 'issue_number'.");
        }
        return null;
    }

    /**
     * @summary Verifies the authenticated viewer holds write permission on the target repository.
     * @param {Object} target Resolved repository target.
     * @param {String} verb   Action verb for the refusal message (e.g. `'assign'`, `'unassign'`).
     * @returns {Promise<Object|null>} Structured error if denied or lookup failed, otherwise `null`.
     * @protected
     */
    async requireWritePermission(target, verb) {
        const permission = await this.getWritePermission(target);
        if (permission.error) return permission;
        if (permission.allowed) return null;

        const message = `Permission denied for ${target.fullName}. Viewer has '${permission.permission}' permission, `
            + `but one of [${this.writePermissions.join(', ')}] is required to ${verb} issues.`;
        logger.warn(message);
        return this.buildErrorResult('Permission Denied', 'FORBIDDEN', message);
    }

    /**
     * @summary Evaluates authorship/assignee ownership and builds a foreign-action refusal when unacknowledged.
     * @param {Object} options
     * @param {Object} options.node          GraphQL issue or pull request node (`author`, `assignees`).
     * @param {String|null} options.viewerLogin Authenticated viewer login.
     * @param {String} [options.acknowledged] Caller-supplied foreign-action acknowledgement reason.
     * @param {String} options.kindLabel     Human-readable target kind (`'Issue'` or `'Pull request'`).
     * @param {Number} options.number        Issue or pull request number.
     * @param {Object} options.target        Resolved repository target.
     * @param {String} options.error         Refusal error title.
     * @param {String} options.code          Refusal error code.
     * @param {String} options.guidance      Action-specific rule + override guidance sentence(s).
     * @param {Object} [options.extra]       Optional additional fields included on refusal (e.g. `{kind}`).
     * @returns {{isOwn: Boolean, authorLogin: String|null, assigneeLogins: String[], trimmedAck: String, refusal: Object|null}}
     * @protected
     */
    checkForeignAuthorship({node, viewerLogin, acknowledged, kindLabel, number, target, error, code, guidance, extra}) {
        const authorLogin      = node.author?.login || null,
              assigneeLogins   = (node.assignees?.nodes || []).map(item => item?.login).filter(Boolean),
              normalizedViewer = viewerLogin ? viewerLogin.toLowerCase() : null,
              isOwn            = Boolean(normalizedViewer) && [authorLogin, ...assigneeLogins]
                  .some(login => login?.toLowerCase() === normalizedViewer),
              trimmedAck       = typeof acknowledged === 'string' ? acknowledged.trim() : '';

        if (isOwn || trimmedAck) return {isOwn, authorLogin, assigneeLogins, trimmedAck, refusal: null};

        const assigneesText = assigneeLogins.length > 0 ? assigneeLogins.map(u => `@${u}`).join(', ') : 'unassigned',
              message       = `${kindLabel} #${number} in ${target.fullName} is authored by ${authorLogin ? `@${authorLogin}` : 'an unknown author'} `
                  + `and assigned to [${assigneesText}]; caller ${viewerLogin ? `@${viewerLogin}` : '(unresolved viewer)'} `
                  + `is neither the author nor a current assignee. ${guidance}`;

        return {
            isOwn, authorLogin, assigneeLogins, trimmedAck,
            refusal: this.buildErrorResult(error, code, message, {number, ...extra, author: authorLogin, assignees: assigneeLogins, viewerLogin})
        };
    }

    /**
     * @summary Shared implementation for adding or removing labels on an issue or pull request.
     * @param {Number}         issueNumber        The number of the issue or PR.
     * @param {String[]}       labels             An array of label names.
     * @param {Object}         [repositoryTarget] Resolved repository target.
     * @param {'add'|'remove'} action             Whether to add or remove the labels.
     * @returns {Promise<Object>}
     * @protected
     */
    async mutateLabels(issueNumber, labels, repositoryTarget, action) {
        const target = this.resolveTarget(undefined, repositoryTarget),
              isAdd  = action === 'add';

        try {
            const {labelableId, labelIds} = await this.#getIds(issueNumber, labels, target);
            await GraphqlService.query(isAdd ? ADD_LABELS : REMOVE_LABELS, {labelableId, labelIds});
            return {message: `Successfully ${isAdd ? 'added labels to' : 'removed labels from'} issue #${issueNumber}`};
        } catch (error) {
            return this.handleGraphqlError(
                `Error ${isAdd ? 'adding labels to' : 'removing labels from'} ${target.fullName} issue #${issueNumber} via GraphQL:`,
                error
            );
        }
    }

    /**
     * @summary Queries an issue's GraphQL node ID without swallowing API errors.
     * @param {Number} issueNumber Issue number.
     * @param {Object} target      Resolved repository target.
     * @returns {Promise<String>} The issue's GraphQL node ID.
     * @protected
     */
    async fetchIssueId(issueNumber, target) {
        const data = await GraphqlService.query(GET_ISSUE_ID, {owner: target.owner, repo: target.repo, number: issueNumber});
        return data.repository.issue.id;
    }

    /**
     * @summary Runs a per-project callback across ProjectV2 numbers, collecting metadata/mutation warnings.
     * @param {Number}   issueNumber    Issue number being mutated.
     * @param {Number[]} projectNumbers Org-level project numbers.
     * @param {Object}   target         Resolved repository target.
     * @param {String}   errorPrefix    Log prefix describing the operation (e.g. `'attaching'`, `'removing'`).
     * @param {String}   preposition    Log preposition (`'to'` or `'from'`).
     * @param {Function} callback       Async `(projectNumber, metadata) => result` handler.
     * @returns {Promise<{results: Object[], warnings: Object[]}>}
     * @protected
     */
    async forEachProjectV2(issueNumber, projectNumbers, target, errorPrefix, preposition, callback) {
        const results  = [],
              warnings = [];

        for (const projectNumber of projectNumbers) {
            const metadata = await this.getProjectV2Metadata(projectNumber, target);
            if (metadata.error) {
                warnings.push({projectNumber, error: metadata.message});
                continue;
            }
            try {
                const outcome = await callback(projectNumber, metadata);
                if (outcome?.warning) warnings.push({projectNumber, error: outcome.warning});
                else if (outcome)     results.push(outcome);
            } catch (error) {
                logger.error(`Error ${errorPrefix} ${target.fullName} issue #${issueNumber} ${preposition} ${target.owner} ProjectV2 #${projectNumber}:`, error);
                warnings.push({projectNumber, error: error.message});
            }
        }

        return {results, warnings};
    }

    /**
     * Fetches the conversation (title, body, author, comments) for an issue.
     *
     * Issue-side twin of `PullRequestService.getConversation`. `get_conversation`
     * is a single dual-purpose tool; `toolService` routes here when the caller supplies
     * `issue_number`. The selector contract (`comment_id` > `since_comment_id` > `last_n` >
     * full) is identical to the PR path; only the GraphQL resource type differs.
     *
     * @param {Object} options
     * @param {Number} options.issue_number       The issue number (required).
     * @param {String} [options.comment_id]       Return only the matching comment. Accepts a node ID, numeric database
     *     id, `issuecomment-N` anchor, or full comment URL; an unrecognised shape returns a `MALFORMED_COMMENT_ID`
     *     error, a well-formed but absent id returns empty comments.
     * @param {String} [options.since_comment_id] Return comments strictly after the matching comment (by createdAt
     *     order). Same accepted spellings and same malformed-vs-absent distinction as `comment_id`.
     * @param {Number} [options.last_n]           Return only the last N comments (by createdAt order).
     * @param {String} [options.repo]             Optional bare name or owner/name repository target.
     * @returns {Promise<Object>} Conversation data or a structured error. A SCOPED request (any selector) omits the
     *          parent body and sets `bodyOmitted: true`; an unscoped request is unchanged. Payloads
     *          are trust-projected: authored nodes carry `authorTrust`, untrusted-author bodies arrive
     *          defanged, and the root carries a `contentTrust` summary (see `shared/conversationTrust.mjs`).
     */
    async getConversation(options, dependencies = {}) {
        const {issue_number, comment_id, since_comment_id, last_n, repo} = options || {},
              target                                                     = this.resolveTarget(repo);

        if (target.error) return target;
        if (!issue_number) {
            return this.buildErrorResult('Bad Request', 'MISSING_ARGUMENTS', "Missing required argument: 'issue_number' is required.");
        }

        const variables = {
            owner      : target.owner,
            repo       : target.repo,
            issueNumber: issue_number,
            // get_conversation is one dual-purpose tool; the issue path shares the PR
            // conversation comment cap rather than adding a separate config key.
            maxComments: aiConfig.pullRequest.maxCommentsPerPullRequest
        };

        try {
            const data = await GraphqlService.query(GET_ISSUE_CONVERSATION, variables);
            // Trust-project at the read boundary: every authored node gains `authorTrust`,
            // untrusted-author bodies are defanged, the root carries a `contentTrust` summary.
            // Applied before selector filtering so all return paths inherit projected nodes.
            const issue = projectConversationTrust(data.repository.issue, {trustByLogin: await dependencies?.readTrustByLogin?.() ?? dependencies?.trustByLogin});

            return applyCommentSelector(issue, {comment_id, since_comment_id, last_n});
        } catch (error) {
            return this.handleGraphqlError(`Error getting conversation for ${target.fullName} issue #${issue_number} via GraphQL:`, error);
        }
    }

    /**
     * Adds labels to an issue or pull request.
     * @param {number}   issueNumber The number of the issue or PR.
     * @param {string[]} labels      An array of labels to add.
     * @param {Object} [repositoryTarget] Resolved repository target supplied by the public operation.
     * @returns {Promise<object>} A promise that resolves to a success message.
     */
    async addLabels(issueNumber, labels, repositoryTarget) {
        return this.mutateLabels(issueNumber, labels, repositoryTarget, 'add');
    }

    /**
     * @summary Assigns one or more users to a GitHub issue, or clears all assignees.
     *
     * Implements the precondition + post-verify gate for assignment changes. The
     * "single guarded MCP operation" semantics — one MCP call performs
     * fetch-current → enforce gate → mutate → re-fetch (post-verify) → return the verified
     * state. Internally chains multiple GitHub API calls; consumers see one response with
     * honest race-window semantics (NOT strict CAS across concurrent MCP server instances).
     *
     * **Gate behavior (add mode, non-empty assignees):**
     * - `requireUnassigned: true` (default) — if issue already has assignees, return
     *   `ASSIGNEE_CONFLICT` unless `acknowledgedReassign: '<reason>'` is provided.
     * - `acknowledgedReassign: '<reason>'` — strict-replacement override. Clears existing
     *   assignees, assigns the new set, posts an audit-trail comment on the issue
     *   capturing the reason in a GitHub-visible artifact.
     * - `requireUnassigned: false` — compatibility blind-add (no precondition gate). Provided
     *   for backward-compat; new callers should not rely on this.
     *
     * **Co-owner-add deferral:** V1 supports only
     * strict-replacement override; co-owner-add (`acknowledgedCoOwner`) deferred to V2.
     * Rationale: simultaneous co-authorship is virtually nonexistent in our swarm topology
     * due to git-conflict chaos; cross-family corrective-authorship is always a handoff,
     * never simultaneous co-ownership.
     *
     * **Clear mode (empty assignees):** unchanged — clearing is always safe (no
     * precondition needed); proceeds via a REST `PATCH` with an empty `assignees` array.
     *
     * @param {object}   options                       The options object
     * @param {number}   options.issue_number          The number of the issue to modify.
     * @param {string[]} options.assignees             Array of GitHub logins to assign, or empty array to clear all.
     * @param {boolean}  [options.requireUnassigned=true] Precondition gate — reject add if non-empty without `acknowledgedReassign`.
     * @param {string}   [options.acknowledgedReassign] Reason-bearing override for strict replacement; required when assignees are non-empty and `requireUnassigned: true`.
     * @param {Object}   [options.selfClaimReason] Structured maintainer self-claim reason `{category, detail}` for public-repo non-epic seat assignments.
     * @param {Object}   [options.repositoryTarget] Resolved repository target supplied by `manageIssueAssignees`.
     * @param {Object}   [dependencies]             Internal dependencies (`readMaintainerLogins`, `maintainerLogins`).
     * @returns {Promise<object>} Success message + `verifiedAssignees` + `selfClaimReason` (when persisted) or `selfClaimAuditWarning` (when comment persistence failed), or structured error.
     */
    async assignIssue({issue_number, assignees, requireUnassigned = true, acknowledgedReassign, selfClaimReason, repositoryTarget}, dependencies = {}) {
        const target = this.resolveTarget(undefined, repositoryTarget),
              denied = await this.requireWritePermission(target, 'assign');

        if (denied) return denied;

        try {
            // CLEAR MODE: empty assignees — no precondition needed; proceeds directly.
            if (!assignees || assignees.length === 0) {
                logger.info(`Attempting to unassign all users from ${target.fullName} issue #${issue_number}`);
                // REST PATCH with an empty assignees array clears the full set atomically — the
                // equivalent of the prior `gh issue edit --remove-assignee ""`, with no fetch and no
                // intermediate state. (PATCH sends only `assignees`, so other issue fields are untouched.)
                await GraphqlService.rest('PATCH', `/repos/${target.owner}/${target.repo}/issues/${issue_number}`, {assignees: []});
                const message = `Successfully unassigned all users from issue #${issue_number}`;
                logger.info(message);
                return {message};
            }

            const selfClaimValidation = validateSelfClaimReason(selfClaimReason);
            if (!selfClaimValidation.valid) return this.buildErrorResult('Invalid Self-Claim Reason', selfClaimValidation.code, selfClaimValidation.message);

            // ADD MODE: precondition + E.1 self-claim + post-verify gate (single GraphQL read).
            const issueState       = await this.#fetchIssueAssigneeState(issue_number, target),
                  currentAssignees = issueState.assignees;

            // Step 2 — conflict gate: reject blind-add to occupied issue unless explicit override.
            if (currentAssignees.length > 0 && requireUnassigned && !acknowledgedReassign) {
                const conflictMessage = `Issue #${issue_number} is already assigned to [${currentAssignees.join(', ')}]. `
                    + `Default precondition (\`requireUnassigned: true\`) rejects blind-add. `
                    + `To override with strict replacement: pass \`acknowledgedReassign: '<reason>'\` (the reason will be persisted as an audit-trail comment on the issue per #11537 AC8). `
                    + `Co-owner-add (preserving existing assignees) is deferred to V2 per Discussion #11536 OQ3 resolution.`;
                logger.warn(`ASSIGNEE_CONFLICT on ${target.fullName}#${issue_number}: current=[${currentAssignees.join(',')}], attempted=[${assignees.join(',')}]`);
                return this.buildErrorResult('Assignee Conflict', 'ASSIGNEE_CONFLICT', conflictMessage, {currentAssignees, attemptedAssignees: assignees});
            }

            const isOverride        = currentAssignees.length > 0 && acknowledgedReassign,
                  resolvedAssignees = await this.#resolveAssigneeAliases(assignees),
                  isPrivate         = typeof issueState.isPrivate === 'boolean' ? issueState.isPrivate : RepositoryService.getCachedRepositoryVisibility(target.fullName),
                  selfClaimVerdict  = await evaluatePublicSelfClaimWithRoster({assignees: resolvedAssignees, existingAssignees: currentAssignees, labels: issueState.labels, isPrivate, selfClaimReason: selfClaimValidation.normalized, repo: target.fullName}, dependencies);

            if (!selfClaimVerdict.allowed) return this.buildErrorResult(selfClaimVerdict.error, selfClaimVerdict.code, selfClaimVerdict.message, selfClaimVerdict.details);

            logger.info(isOverride
                ? `Strict-replacement override on ${target.fullName}#${issue_number} (reason: "${acknowledgedReassign}"): replacing [${currentAssignees.join(',')}] with [${assignees.join(',')}]`
                : `Attempting to assign ${target.fullName} issue #${issue_number} to: ${assignees.join(', ')}`);

            await GraphqlService.rest('PATCH', `/repos/${target.owner}/${target.repo}/issues/${issue_number}`, {assignees: resolvedAssignees});

            // Step 5 — post-verify: re-fetch and confirm the resulting assignee state.
            const verifiedAssignees = await this.#fetchCurrentAssignees(issue_number, target);

            // Step 6 — audit-trail comments (override and/or persisted selfClaimReason).
            if (isOverride) await this.#createReassignAuditComment(issue_number, currentAssignees, assignees, acknowledgedReassign, target);
            const selfClaimAudit = selfClaimVerdict.persist ? await persistSelfClaimAuditComment({
                postComment       : (subjectId, body) => GraphqlService.query(ADD_COMMENT, {subjectId, body}),
                getIssueNodeId    : () => this.getIssueNodeId(issue_number, target),
                issueNumber       : issue_number,
                matchedMaintainers: selfClaimVerdict.matchedMaintainers,
                selfClaimReason   : selfClaimVerdict.selfClaimReason,
                repoFullName      : target.fullName,
                issueNodeId       : issueState.issueNodeId,
                logger
            }) : null;

            const successMessage = isOverride
                ? `Successfully reassigned issue #${issue_number} to ${assignees.join(', ')} (strict-replacement override; previous: [${currentAssignees.join(', ')}])`
                : `Successfully assigned issue #${issue_number} to ${assignees.join(', ')}`;
            logger.info(successMessage);

            return {
                message: successMessage,
                verifiedAssignees,
                ...(isOverride ? {acknowledgedReassign, previousAssignees: currentAssignees} : {}),
                ...(selfClaimAudit?.persisted ? {selfClaimReason: selfClaimVerdict.selfClaimReason} : {}),
                ...(selfClaimAudit?.warning ? {selfClaimAuditWarning: selfClaimAudit.warning} : {})
            };
        } catch (error) {
            return this.handleGithubApiError(`Error updating assignees for ${target.fullName} issue #${issue_number}:`, error);
        }
    }

    /**
     * @summary Fetches current assignees, labels, node ID, and repository visibility in one query.
     * @param {number} issueNumber
     * @param {Object} repositoryTarget Resolved repository target.
     * @returns {Promise<{assignees: string[], labels: string[], issueNodeId: string|null, isPrivate: boolean|null}>}
     * @private
     */
    async #fetchIssueAssigneeState(issueNumber, repositoryTarget) {
        const data  = await GraphqlService.query(GET_ISSUE_ASSIGNEES, {owner: repositoryTarget.owner, repo: repositoryTarget.repo, number: issueNumber, maxAssignees: aiConfig.issueSync.maxAssigneesPerIssue}),
              repo  = data?.repository,
              issue = repo?.issue;
        return {assignees: (issue?.assignees?.nodes || []).map(n => n.login), labels: (issue?.labels?.nodes || []).map(n => n.name), issueNodeId: issue?.id ?? null, isPrivate: typeof repo?.isPrivate === 'boolean' ? repo.isPrivate : null};
    }

    /**
     * @summary Fetches current assignee logins for the precondition + post-verify gate.
     * Narrow GraphQL query (vs `FETCH_SINGLE_ISSUE`'s heavy nested fetch).
     * @param {number} issueNumber
     * @param {Object} repositoryTarget Resolved repository target.
     * @returns {Promise<string[]>} Array of assignee logins (empty array if no assignees or issue missing).
     * @private
     */
    async #fetchCurrentAssignees(issueNumber, repositoryTarget) {
        return (await this.#fetchIssueAssigneeState(issueNumber, repositoryTarget)).assignees;
    }

    /**
     * @summary Persists an `acknowledgedReassign` reason as a GitHub-visible audit-trail comment.
     *
     * The reason must be persisted in a GitHub-visible artifact (issue comment),
     * not only transient event metadata. The comment becomes
     * graph-readable provenance via the Native Edge Graph + Retrospective daemon's
     * comment-ingestion path.
     *
     * Posts the comment via raw `ADD_COMMENT` because the audit comment is system-
     * generated provenance rather than caller-authored feedback.
     *
     * Comment failure does NOT roll back the assignee mutation — graceful degradation,
     * mirroring `createIssue`'s projectAttach partial-failure pattern. Audit-trail tests
     * verify both happy path + degradation path.
     *
     * @param {number}   issueNumber
     * @param {string[]} previousAssignees
     * @param {string[]} newAssignees
     * @param {string}   reason
     * @param {Object}   repositoryTarget Resolved repository target.
     * @private
     */
    async #createReassignAuditComment(issueNumber, previousAssignees, newAssignees, reason, repositoryTarget) {
        const body = [
            `**\`[lane-override]\` reassignment audit-trail** (#11537 §AC8)`,
            ``,
            `**Previous assignees:** ${previousAssignees.map(u => `\`@${u}\``).join(', ')}`,
            `**New assignees:** ${newAssignees.map(u => `\`${u}\``).join(', ')}`,
            `**Reason:** ${reason}`,
            ``,
            `*Audit-trail per AGENTS.md §6.5 — \`acknowledgedReassign\` reason persistence. Graph-ingested via Retrospective daemon comment-scan path.*`
        ].join('\n');

        try {
            const issueNodeId = await this.getIssueNodeId(issueNumber, repositoryTarget);
            if (!issueNodeId) {
                logger.warn(`Could not resolve node ID for ${repositoryTarget.fullName}#${issueNumber}; audit-trail comment skipped.`);
                return;
            }
            await GraphqlService.query(ADD_COMMENT, {subjectId: issueNodeId, body});
            logger.info(`Posted reassign audit-trail comment on ${repositoryTarget.fullName}#${issueNumber}`);
        } catch (error) {
            logger.error(`Error posting reassign audit-trail comment on ${repositoryTarget.fullName}#${issueNumber} — assignee mutation already succeeded:`, error);
            // Graceful degradation: do not roll back the assignee mutation.
        }
    }

    /**
     * Creates a comment on a specific issue or pull request.
     * @param {object} options                The options object
     * @param {number} [options.issue_number] The number of the issue.
     * @param {number} [options.pr_number]    The number of the pull request.
     * @param {string} options.body           The raw content of the comment.
     * @param {Object} [options.repositoryTarget] Resolved repository target supplied by the public operation.
     * @returns {Promise<object>} A promise that resolves to a success message.
     */
    async createComment({issue_number, pr_number, body, repositoryTarget}) {
        const target      = this.resolveTarget(undefined, repositoryTarget),
              targetError = this.validateTargetNumber(issue_number, pr_number);

        if (targetError) return targetError;

        const isPR   = !!pr_number,
              number = isPR ? pr_number : issue_number,
              // The PR query uses 'prNumber', the Issue query uses 'number'
              idVariables = {owner: target.owner, repo: target.repo, [isPR ? 'prNumber' : 'number']: number};

        try {
            // Divergent ID Lookup
            const idData       = await GraphqlService.query(isPR ? GET_PULL_REQUEST_ID : GET_ISSUE_ID, idVariables),
                  targetNode   = isPR ? idData.repository.pullRequest : idData.repository.issue,
                  maxComments  = aiConfig.pullRequest.maxCommentsPerPullRequest,
                  commentCount = targetNode.comments?.totalCount ?? 0;

            if (commentCount >= maxComments) {
                return this.buildErrorResult(
                    'Comment Cap Exceeded',
                    'COMMENT_CAP_EXCEEDED',
                    `${isPR ? 'Pull request' : 'Issue'} #${number} already has ${commentCount} comments (hard ceiling: ${maxComments}). Update an existing comment in place via action: 'update' + comment_id, fold state into the ticket/PR body, or open a narrowly scoped follow-up ticket.`,
                    {commentCount, maxComments}
                );
            }

            // Shared Mutation — capture response so we can surface the canonical comment
            // identifier. Enables the A2A propagation pattern: posting
            // a review comment returns the commentId, which the reviewer can then relay
            // via mailbox DM to the author; the author fetches just-this-comment via
            // `get_conversation({comment_id: ...})` instead of re-walking the whole thread.
            // Symmetric with `updateComment`'s existing `{commentId, url, updatedAt}` shape.
            const result = await GraphqlService.query(ADD_COMMENT, {subjectId: targetNode.id, body}),
                  node   = result.addComment.commentEdge.node;

            return {
                message  : `Successfully created comment on ${isPR ? 'PR' : 'issue'} #${number}`,
                commentId: node.id,
                url      : node.url,
                createdAt: node.createdAt
            };
        } catch (error) {
            return this.handleGraphqlError(`Error creating comment on ${target.fullName} ${isPR ? 'PR' : 'issue'} #${number} via GraphQL:`, error);
        }
    }

    /**
     * Creates a new GitHub issue after checking queue-stock admission for governed repositories,
     * then optionally attaches it to ProjectV2 boards.
     *
     * **Queue-stock admission (governed repositories only):** Resolves the target repository against
     * `GOVERNED_ISSUE_STOCK_CEILINGS` (initially `neomjs/neo`: `<=25` open pull requests including
     * drafts, with no open-issue cap). Ungoverned repositories skip `admissionException`
     * validation and `GET_REPO_OPEN_STOCK` completely and proceed directly to the REST `POST` flow.
     * Governed repositories enforce `validate admissionException -> permission check -> GraphQL
     * GET_REPO_OPEN_STOCK -> evaluate ceiling -> REST POST`, failing closed on unknown telemetry
     * unless a valid structured `admissionException` is provided and leaving zero partially-created
     * issues on refusal.
     *
     * **Look back:** in a repository whose look back is overdue in its owner's dated register the ticket
     * is refused before the `POST`, see `shared/lookBackAdmission.mjs`.
     *
     * **ProjectV2 membership atomicity:** When `projects` is non-empty, ProjectV2 attach chains
     * after creation via `addProjectV2ItemById`. Partial-attach warnings are surfaced in
     * `projectAttachWarnings` without rolling back the created issue.
     *
     * @param {object}   options                       The options for creating the issue.
     * @param {string}   options.title                 The title of the issue.
     * @param {string}   [options.body='']             The Markdown body of the issue.
     * @param {string[]} [options.labels=[]]           An array of labels to add to the issue.
     * @param {string[]} [options.assignees=[]]        An array of user logins to assign. Use `@me`
     *     to assign the authenticated GitHub user.
     * @param {Array<{projectNumber: number}>} [options.projects=[]] An array of ProjectV2 memberships
     *     to attach atomically after issue creation. Each entry specifies the org-level project number.
     * @param {String} [options.repo] Optional bare name or owner/name repository target.
     * @param {Object} [options.admissionException] Optional structured critical exception `{category, reason, owner}` for governed repositories and overdue look backs.
     * @param {Object} [options.selfClaimReason] Optional structured `E.1` maintainer self-claim reason `{category, detail}` for public-repo non-epic seat assignments.
     * @param {Object} [dependencies] Optional internal/test seam overrides (`ceilings`, `now`, `registers`, `readMaintainerLogins`, `maintainerLogins`).
     * @returns {Promise<object>} A promise that resolves to the new issue's data or a structured error.
     *     On success: `{ issueNumber, url, admission?, lookBack?, selfClaimReason?, projectAttachments?: Array<{projectNumber, projectId, itemId}>, projectAttachWarnings?: Array<{projectNumber, error}> }`.
     */
    async createIssue({title, body='', labels=[], assignees=[], projects=[], repo, admissionException, selfClaimReason}, dependencies = {}) {
        const target = this.resolveTarget(repo);

        if (target.error) return target;

        logger.info(`Attempting to create GitHub issue in ${target.fullName}: "${title}"`);

        const ceiling             = resolveIssueStockCeiling(target.owner, target.repo, dependencies?.ceilings),
              register            = resolveLookBackRegister(target.owner, dependencies?.registers),
              selfClaimValidation = validateSelfClaimReason(selfClaimReason);
        let   admission, lookBack, persistedSelfClaimReason, stockRepoIsPrivate = null;

        if (ceiling && !validateAdmissionException(admissionException).valid) {
            const {error, message, code, admission: record} = evaluateIssueStockAdmission({admissionException, repo: target.fullName, ceiling});
            logger.warn(message);
            return this.buildErrorResult(error, code, message, {admission: record});
        }

        if (!selfClaimValidation.valid) return this.buildErrorResult('Invalid Self-Claim Reason', selfClaimValidation.code, selfClaimValidation.message);

        // Permission check is only required if we are trying to assign users.
        if (assignees?.length) {
            const denied = await this.requireWritePermission(target, 'assign');
            if (denied) return denied;
        }

        if (ceiling) {
            const evaluation = await checkRepoIssueStockAdmission({
                queryRepoStock: async () => {
                    const data = await GraphqlService.query(GET_REPO_OPEN_STOCK, {owner: target.owner, repo: target.repo});
                    if (typeof data?.repository?.isPrivate === 'boolean') stockRepoIsPrivate = data.repository.isPrivate;
                    return data;
                },
                repo: target.fullName, ceiling, admissionException
            });

            if (!evaluation.admitted) {
                logger.warn(evaluation.message);
                return this.buildErrorResult(evaluation.error, evaluation.code, evaluation.message, {admission: evaluation.admission});
            }

            admission = evaluation.admission;
        }

        if (register) {
            const verdict = await checkLookBackAdmission({
                admissionException, now: dependencies?.now, owner: target.owner, register, repo: target.repo,
                readText: async ({path, repo}) => (await GraphqlService.query(GET_FILE_TEXT, {owner: target.owner, repo, expression: `HEAD:${path}`})).repository.object.text
            });

            if (!verdict.admitted) {
                logger.warn(verdict.message);
                return this.buildErrorResult(verdict.error, verdict.code, verdict.message, {lookBack: verdict.lookBack});
            }

            lookBack = verdict.lookBack;
        }

        const payload = {title, body: body || 'No additional details provided.', ...(labels?.length ? {labels} : {})};
        let   created;

        try {
            if (assignees?.length) {
                // `@me` is a gh-CLI alias the create_issue contract advertises; normalize before REST & E.1 checks.
                payload.assignees = await this.#resolveAssigneeAliases(assignees);

                const isPrivate        = typeof stockRepoIsPrivate === 'boolean' ? stockRepoIsPrivate : RepositoryService.getCachedRepositoryVisibility(target.fullName),
                      selfClaimVerdict = await evaluatePublicSelfClaimWithRoster({assignees: payload.assignees, labels, isPrivate, selfClaimReason: selfClaimValidation.normalized, repo: target.fullName}, dependencies);

                if (!selfClaimVerdict.allowed) return this.buildErrorResult(selfClaimVerdict.error, selfClaimVerdict.code, selfClaimVerdict.message, selfClaimVerdict.details);

                if (selfClaimVerdict.persist) {
                    payload.body             = appendSelfClaimReasonFooter(payload.body, selfClaimVerdict.selfClaimReason, selfClaimVerdict.matchedMaintainers);
                    persistedSelfClaimReason = selfClaimVerdict.selfClaimReason;
                }
            }

            const issue       = await GraphqlService.rest('POST', `/repos/${target.owner}/${target.repo}/issues`, payload),
                  issueNumber = issue?.number,
                  issueUrl    = issue?.html_url;

            if (!issueNumber) throw new Error('Could not resolve the new issue number from the GitHub REST response.');

            logger.info(`Successfully created GitHub issue ${target.fullName}#${issueNumber}: ${issueUrl}`);
            created = {issueNumber, url: issueUrl, ...(admission ? {admission} : {}), ...(lookBack ? {lookBack} : {}), ...(persistedSelfClaimReason ? {selfClaimReason: persistedSelfClaimReason} : {})};
        } catch (error) {
            return this.handleGithubApiError(`Error creating GitHub issue in ${target.fullName}:`, error);
        }

        if (!projects?.length) return created;

        const attachResult = await this.attachIssueToProjects(created.issueNumber, projects, target);
        if (attachResult.attachments.length) created.projectAttachments    = attachResult.attachments;
        if (attachResult.warnings.length)    created.projectAttachWarnings = attachResult.warnings;
        return created;
    }

    /**
     * @summary Resolves the `@me` assignee alias to the authenticated user's login.
     *
     * `create_issue` advertises `@me` (the gh-CLI convenience the prior `gh issue create` path relied
     * on) as a valid assignee; GitHub's REST issues endpoint expects concrete user logins, so `@me`
     * must be normalized before the REST call. Resolution uses the cached-token `GET /user` — a single
     * round-trip, made only when the alias is actually present. Non-alias logins pass through unchanged.
     * @param {String[]} assignees
     * @returns {Promise<String[]>}
     * @private
     */
    async #resolveAssigneeAliases(assignees) {
        if (!assignees.includes('@me')) {
            return assignees;
        }

        const viewer = await GraphqlService.rest('GET', '/user'),
              login  = viewer?.login;

        if (!login) {
            throw new Error('Could not resolve the `@me` assignee alias: GitHub REST /user returned no login.');
        }

        return assignees.map(assignee => assignee === '@me' ? login : assignee);
    }

    /**
     * Resolves a project number to its GraphQL node ID + field metadata.
     *
     * GitHub Projects v2 mutations require opaque node IDs (`PVT_*`); the user-facing project
     * number is only valid for lookup queries. This helper caches per-call (no cross-call
     * caching — each invocation is one round-trip; if calling repeatedly for the same project
     * within a single high-level operation, prefer batching at the caller level).
     *
     * @param {number} projectNumber The org-level project number.
     * @param {Object} [repositoryTarget] Resolved repository target; its owner owns the ProjectV2.
     * @returns {Promise<{projectId: string, title: string, fields: object[]}|{error, message, code}>}
     */
    async getProjectV2Metadata(projectNumber, repositoryTarget) {
        const target = this.resolveTarget(undefined, repositoryTarget);

        try {
            const result  = await GraphqlService.query(GET_PROJECT_V2_METADATA, {owner: target.owner, number: projectNumber}).catch(nullIfNotFound),
                  project = result?.organization?.projectV2;

            if (!project) {
                return this.buildErrorResult('Not Found', 'PROJECT_NOT_FOUND', `ProjectV2 #${projectNumber} not found under selected repository owner '${target.owner}'.`);
            }

            return {projectId: project.id, title: project.title, fields: project.fields?.nodes || []};
        } catch (error) {
            return this.handleGraphqlError(`Error fetching ProjectV2 #${projectNumber} under selected owner ${target.owner}:`, error);
        }
    }

    /**
     * Resolves an issue number to its GraphQL node ID.
     *
     * Used as a precursor to mutations requiring the global node ID (ProjectV2 attach,
     * sub-issue relationships, etc.). Mirrors the GET_ISSUE_ID two-step pattern used
     * elsewhere in this service.
     *
     * @param {number} issueNumber The issue number.
     * @param {Object} [repositoryTarget] Resolved repository target.
     * @returns {Promise<string|null>} The issue's GraphQL node ID, or `null` if not found.
     */
    async getIssueNodeId(issueNumber, repositoryTarget) {
        const target = this.resolveTarget(undefined, repositoryTarget);

        try {
            const result = await GraphqlService.query(GET_ISSUE_ID, {owner: target.owner, repo: target.repo, number: issueNumber});
            return result.repository?.issue?.id || null;
        } catch (error) {
            logger.error(`Error fetching ${target.fullName} issue #${issueNumber} node ID:`, error);
            return null;
        }
    }

    /**
     * Attaches an issue to one or more ProjectV2 boards.
     *
     * Best-effort: each project attach is independent; failures are collected as warnings
     * rather than aborting the whole batch. This matches the createIssue contract that
     * partial-attach is acceptable (the issue exists; orphan-rollback is worse than
     * partial-attach for agent workflows).
     *
     * @param {number} issueNumber The issue to attach.
     * @param {Array<{projectNumber: number}>} projects The projects to attach to.
     * @param {Object} [repositoryTarget] Resolved repository target.
     * @returns {Promise<{attachments: Array<object>, warnings: Array<object>}>}
     */
    async attachIssueToProjects(issueNumber, projects, repositoryTarget) {
        const target    = this.resolveTarget(undefined, repositoryTarget),
              contentId = await this.getIssueNodeId(issueNumber, target);

        if (!contentId) {
            return {
                attachments: [],
                warnings   : [{projectNumber: null, error: `Could not resolve GraphQL node ID for issue #${issueNumber}; skipping project attach.`}]
            };
        }

        const {results, warnings} = await this.forEachProjectV2(
            issueNumber,
            projects.map(project => project.projectNumber),
            target,
            'attaching',
            'to',
            async (projectNumber, metadata) => {
                const result = await GraphqlService.query(ADD_PROJECT_V2_ITEM, {projectId: metadata.projectId, contentId});
                return {projectNumber, projectId: metadata.projectId, itemId: result.addProjectV2ItemById.item.id};
            }
        );

        return {attachments: results, warnings};
    }

    /**
     * Unified entry point for adding/removing/updating an issue's ProjectV2 memberships.
     *
     * Mirror-shape of `manageIssueLabels` for the project-membership substrate. The substrate-correct
     * replacement for the deprecated `release:v*` label-as-project-membership-proxy pattern.
     *
     * **Action: 'add'** — Attaches the issue to one or more ProjectV2 boards.
     *   Requires `projectNumbers: number[]`.
     *
     * **Action: 'remove'** — Removes the issue from one or more ProjectV2 boards.
     *   Requires `projectNumbers: number[]`.
     *
     * **Action: 'update_field'** — Updates a single-select field value on the issue's project item.
     *   Requires `projectNumber: number`, `fieldName: string`, `value: string` (the option name).
     *
     * @param {object}   options                   The options object.
     * @param {number}   options.issue_number      The issue number to manage.
     * @param {string}   options.action            The action: 'add' | 'remove' | 'update_field'.
     * @param {number[]} [options.projectNumbers]  Required for 'add'/'remove'.
     * @param {number}   [options.projectNumber]   Required for 'update_field'.
     * @param {string}   [options.fieldName]       Required for 'update_field' (the field name, e.g., 'Status').
     * @param {string}   [options.value]           Required for 'update_field' (the single-select option name).
     * @param {String}   [options.repo]            Optional bare name or owner/name repository target.
     * @returns {Promise<object>} Success message + per-project details, or structured error.
     */
    async manageIssueProjects({issue_number, action, projectNumbers, projectNumber, fieldName, value, repo}) {
        const target = this.resolveTarget(repo);
        if (target.error) return target;

        const actionError = this.validateAction(action, ['add', 'remove', 'update_field']);
        if (actionError) return actionError;

        if (action === 'add' || action === 'remove') {
            if (!Array.isArray(projectNumbers) || projectNumbers.length === 0) {
                return this.buildErrorResult('Bad Request', 'INVALID_ARGUMENTS', `Action '${action}' requires non-empty \`projectNumbers\` array.`);
            }
            if (action === 'remove') return this.detachIssueFromProjects(issue_number, projectNumbers, target);

            const projects = projectNumbers.map(n => ({projectNumber: n})),
                  result   = await this.attachIssueToProjects(issue_number, projects, target);
            return {
                message    : `Attempted to attach issue #${issue_number} to ${projects.length} project(s).`,
                attachments: result.attachments,
                warnings   : result.warnings
            };
        }

        // action === 'update_field'
        if (typeof projectNumber !== 'number' || !fieldName || !value) {
            return this.buildErrorResult('Bad Request', 'INVALID_ARGUMENTS', "Action 'update_field' requires `projectNumber` (integer), `fieldName` (string), and `value` (string).");
        }

        return this.updateProjectV2ItemSingleSelect(issue_number, projectNumber, fieldName, value, target);
    }

    /**
     * Detaches an issue from one or more ProjectV2 boards.
     *
     * For each project, resolves projectId + itemId (the project-item ID, distinct from the
     * issue node ID), then calls `deleteProjectV2Item`. Per-project failures are collected as
     * warnings; the function returns the aggregate result.
     *
     * @param {number}   issueNumber    The issue to detach.
     * @param {number[]} projectNumbers The project numbers to detach from.
     * @param {Object} [repositoryTarget] Resolved repository target.
     * @returns {Promise<object>} Aggregate result with `removed` + `warnings` arrays.
     */
    async detachIssueFromProjects(issueNumber, projectNumbers, repositoryTarget) {
        const target    = this.resolveTarget(undefined, repositoryTarget),
              contentId = await this.getIssueNodeId(issueNumber, target);

        if (!contentId) {
            return this.buildErrorResult('Not Found', 'ISSUE_NOT_FOUND', `Could not resolve GraphQL node ID for issue #${issueNumber}.`);
        }

        const {results, warnings} = await this.forEachProjectV2(
            issueNumber,
            projectNumbers,
            target,
            'removing',
            'from',
            async (projectNumber, metadata) => {
                const itemId = await this.findProjectV2ItemId(metadata.projectId, contentId);
                if (!itemId) return {warning: `Issue #${issueNumber} is not currently a member of ProjectV2 #${projectNumber}.`};

                await GraphqlService.query(DELETE_PROJECT_V2_ITEM, {projectId: metadata.projectId, itemId});
                return {projectNumber, itemId};
            }
        );

        return {
            message: `Attempted to remove issue #${issueNumber} from ${projectNumbers.length} project(s).`,
            removed: results,
            warnings
        };
    }

    /**
     * Updates a single-select field on the issue's ProjectV2 item.
     *
     * Resolves field/option IDs from the project's field schema (already fetched via metadata),
     * then calls `updateProjectV2ItemFieldValue` with the single-select option ID.
     *
     * @param {number} issueNumber   The issue.
     * @param {number} projectNumber The project number containing the item.
     * @param {string} fieldName     The single-select field name (e.g., 'Status').
     * @param {string} value         The option name (e.g., 'In Progress').
     * @param {Object} [repositoryTarget] Resolved repository target.
     * @returns {Promise<object>} Success or structured error.
     */
    async updateProjectV2ItemSingleSelect(issueNumber, projectNumber, fieldName, value, repositoryTarget) {
        const target    = this.resolveTarget(undefined, repositoryTarget),
              contentId = await this.getIssueNodeId(issueNumber, target);

        if (!contentId) {
            return this.buildErrorResult('Not Found', 'ISSUE_NOT_FOUND', `Could not resolve GraphQL node ID for issue #${issueNumber}.`);
        }

        const metadata = await this.getProjectV2Metadata(projectNumber, target);
        if (metadata.error) return metadata;

        const field = metadata.fields.find(f => f?.name === fieldName);
        if (!field) {
            return this.buildErrorResult('Not Found', 'FIELD_NOT_FOUND', `Field '${fieldName}' not found on ProjectV2 #${projectNumber}.`);
        }
        if (!Array.isArray(field.options)) {
            return this.buildErrorResult('Bad Request', 'UNSUPPORTED_FIELD_TYPE', `Field '${fieldName}' on ProjectV2 #${projectNumber} is not a single-select field; update_field only supports single-select fields in this revision.`);
        }

        const option = field.options.find(o => o.name === value);
        if (!option) {
            return this.buildErrorResult('Not Found', 'OPTION_NOT_FOUND', `Option '${value}' not found on field '${fieldName}' of ProjectV2 #${projectNumber}. Available: [${field.options.map(o => o.name).join(', ')}].`);
        }

        const itemId = await this.findProjectV2ItemId(metadata.projectId, contentId);
        if (!itemId) {
            return this.buildErrorResult('Not Found', 'ITEM_NOT_FOUND', `Issue #${issueNumber} is not currently a member of ProjectV2 #${projectNumber}; add it first via action:'add'.`);
        }

        try {
            await GraphqlService.query(UPDATE_PROJECT_V2_ITEM_SINGLE_SELECT, {
                projectId: metadata.projectId, itemId, fieldId: field.id, optionId: option.id
            });
            return {
                message  : `Set field '${fieldName}' to '${value}' for issue #${issueNumber} on ProjectV2 #${projectNumber}.`,
                projectId: metadata.projectId, itemId, fieldId: field.id, optionId: option.id
            };
        } catch (error) {
            return this.handleGraphqlError(`Error updating field on ${target.owner} ProjectV2 #${projectNumber} item for ${target.fullName}#${issueNumber}:`, error);
        }
    }

    /**
     * Finds the project-item ID (PVTI_*) for an issue's membership in a ProjectV2 board.
     *
     * Paginated forward-search through project items, matching by content node ID. The cost
     * is bounded by the project's item count and is amortized in practice because most agents
     * resolve a small number of memberships per turn.
     *
     * @param {string} projectId The project node ID (PVT_*).
     * @param {string} contentId The issue/PR node ID (`getIssueNodeId` result).
     * @returns {Promise<string|null>} The project-item ID, or `null` if not a member.
     */
    async findProjectV2ItemId(projectId, contentId) {
        let after = null;
        do {
            try {
                const result = await GraphqlService.query(FIND_PROJECT_V2_ITEM_BY_CONTENT, {projectId, after}),
                      page   = result.node?.items;
                if (!page) return null;

                const hit = page.nodes.find(n => n.content?.id === contentId);
                if (hit) return hit.id;
                if (!page.pageInfo.hasNextPage) return null;
                after = page.pageInfo.endCursor;
            } catch (error) {
                logger.error(`Error scanning ProjectV2 items for content match:`, error);
                return null;
            }
        } while (after);
        return null;
    }

    /**
     * @summary Resolves the selected repository's viewer permission and classifies write access.
     * @param {Object} repositoryTarget Resolved repository target.
     * @returns {Promise<{allowed: Boolean, permission: String}|Object>}
     */
    async getWritePermission(repositoryTarget) {
        const result = await RepositoryService.getViewerPermission({repo: repositoryTarget.fullName});

        return result.error ? result : {
            allowed   : this.writePermissions.includes(result.permission),
            permission: result.permission
        }
    }

    /**
     * @summary Consolidates assignee management into a single method.
     *
     * For `action: 'add'`, delegates to `assignIssue` which enforces the precondition
     * + post-verify gate: `requireUnassigned: true` default + reason-bearing
     * `acknowledgedReassign` override + audit-trail comment persistence.
     *
     * @param {object}   options                       The options object
     * @param {number}   options.issue_number          The number of the issue to modify.
     * @param {string[]} options.assignees             An array of GitHub user logins to assign/unassign.
     * @param {string}   options.action                The action to perform: 'add' or 'remove'.
     * @param {boolean}  [options.requireUnassigned=true] Precondition gate for `action: 'add'` — reject if non-empty without `acknowledgedReassign`.
     * @param {string}   [options.acknowledgedReassign] Reason-bearing override for `action: 'add'`; strict-replacement.
     * @param {Object}   [options.selfClaimReason]      Structured `E.1` reason `{category, detail}` for public-repo non-epic maintainer seat claims.
     * @param {String}   [options.repo]                 Optional bare name or owner/name repository target.
     * @param {Object}   [dependencies]                 Internal dependencies (`readMaintainerLogins`, `maintainerLogins`).
     * @returns {Promise<object>}
     */
    async manageIssueAssignees({issue_number, assignees, action, requireUnassigned, acknowledgedReassign, selfClaimReason, repo}, dependencies = {}) {
        const target = this.resolveTarget(repo);
        if (target.error) return target;

        const actionError = this.validateAction(action, ['add', 'remove']);
        if (actionError) return actionError;

        return action === 'add'
            ? this.assignIssue({issue_number, assignees, requireUnassigned, acknowledgedReassign, selfClaimReason, repositoryTarget: target}, dependencies)
            : this.unassignIssue({issue_number, assignees, repositoryTarget: target});
    }

    /**
     * Consolidates comment management into a single method.
     * @param {object} options                The options object
     * @param {number} [options.issue_number] The number of the issue (required for create).
     * @param {number} [options.pr_number]    The number of the pull request (required for create if issue_number omitted).
     * @param {string} [options.comment_id]   The global node ID of the comment (required for update).
     * @param {string} options.body           The content of the comment.
     * @param {string} options.action         The action to perform: 'create' or 'update'.
     * @param {String} [options.repo]         Optional bare name or owner/name repository target.
     * @returns {Promise<object>}
     */
    async manageIssueComment({issue_number, pr_number, comment_id, body, action, repo}) {
        const target = this.resolveTarget(repo);
        if (target.error) return target;

        const actionError = this.validateAction(action, ['create', 'update']);
        if (actionError) return actionError;

        if (action === 'create') {
            return this.createComment({issue_number, pr_number, body, repositoryTarget: target});
        }
        if (!comment_id) {
            return this.buildErrorResult('Bad Request', 'MISSING_ARGUMENTS', "Missing required argument: 'comment_id' is required for updating comments.");
        }

        const targetFailure = await this.#getIssueCommentTargetFailure(comment_id, target, {issue_number, pr_number});
        return targetFailure || this.updateComment(comment_id, body);
    }

    /**
     * @summary Replaces the Markdown body of a GitHub issue or pull request with authorship/assignment gating.
     *
     * Provides a native MCP write surface (`update_issue_body`) so seats can fold state and corrected
     * acceptance criteria directly into an issue or PR body without shelling out to `gh issue edit` /
     * `gh pr edit`.
     *
     * **Guards:**
     * 1. Requires `issue_number` XOR `pr_number`.
     * 2. Before any GitHub I/O, refuses an empty or whitespace-only `body` (`EMPTY_BODY`) and a supplied
     *    `expectedBodySha256` that is not 64 hex characters, blank included (`INVALID_EXPECTED_BODY_SHA256`).
     * 3. Fetches the target's `id`, current `body`, `author`, `assignees`, and the authenticated
     *    `viewer.login` in one GraphQL round-trip.
     * 4. If the authenticated caller is neither the author nor a current assignee, refuses with
     *    `FOREIGN_BODY_FORBIDDEN` unless a non-empty `acknowledgedForeignBody` reason is supplied.
     * 5. With `expectedBodySha256`, refuses with `BODY_CHANGED` (and `currentBodySha256`) when the live
     *    body no longer hashes to it. A shared body — a tracker several seats tick at once — otherwise
     *    loses every edit made between the caller's read and this write, silently. The check reuses the
     *    read of step 3, so it narrows that window to milliseconds; GitHub's mutation takes no precondition.
     *
     * @param {Object} options
     * @param {Number} [options.issue_number]            The issue number to update (mutually exclusive with `pr_number`).
     * @param {Number} [options.pr_number]               The pull request number to update (mutually exclusive with `issue_number`).
     * @param {String} options.body                      The complete replacement Markdown body (must be non-empty).
     * @param {String} [options.acknowledgedForeignBody] Explicit reason required when the caller is neither author nor assignee.
     * @param {String} [options.expectedBodySha256]      SHA-256 hex of the body the caller read, over the exact string the API returned. Omit it for an unconditional write.
     * @param {String} [options.repo]                    Optional bare name or `owner/name` repository target.
     * @returns {Promise<Object>} Updated metadata (`updatedAt`, `previousBytes`, `updatedBytes`, `byteDelta`, optional
     * `acknowledgedForeignBody`, and `bodySha256` when `expectedBodySha256` was passed) or a structured error.
     */
    async updateIssueBody({issue_number, pr_number, body, acknowledgedForeignBody, expectedBodySha256, repo}) {
        const target = this.resolveTarget(repo);
        if (target.error) return target;

        const targetError = this.validateTargetNumber(issue_number, pr_number);
        if (targetError) return targetError;

        if (typeof body !== 'string' || body.trim().length === 0) {
            return this.buildErrorResult('Bad Request', 'EMPTY_BODY', 'Refusing to replace an issue or pull request body with an empty string.');
        }

        // Only omission keeps the write unconditional: a supplied value opts in, so it must be usable.
        const expectedHash = expectedBodySha256 === undefined
            ? null
            : typeof expectedBodySha256 === 'string' ? expectedBodySha256.trim().toLowerCase() : '';

        if (expectedHash !== null && !/^[0-9a-f]{64}$/.test(expectedHash)) {
            return this.buildErrorResult(
                'Bad Request',
                'INVALID_EXPECTED_BODY_SHA256',
                '`expectedBodySha256` must be the 64-character SHA-256 hex of the body you read. Omit it for an unconditional write.'
            );
        }

        const isPR      = Boolean(pr_number),
              number    = isPR ? pr_number : issue_number,
              kind      = isPR ? 'pull_request' : 'issue',
              kindLabel = isPR ? 'Pull request' : 'Issue',
              query     = isPR ? GET_PULL_REQUEST_BODY_TARGET : GET_ISSUE_BODY_TARGET;

        try {
            const lookupData  = await GraphqlService.query(query, {owner: target.owner, repo: target.repo, number}).catch(nullIfNotFound),
                  viewerLogin = lookupData?.viewer?.login || null,
                  targetNode  = isPR ? lookupData?.repository?.pullRequest : lookupData?.repository?.issue;

            if (!targetNode?.id) {
                return this.buildErrorResult('Not Found', 'NOT_FOUND', `${kindLabel} #${number} was not found in ${target.fullName}.`);
            }

            const authorship = this.checkForeignAuthorship({
                node        : targetNode,
                viewerLogin,
                acknowledged: acknowledgedForeignBody,
                kindLabel,
                number,
                target,
                error       : 'Foreign Body Edit Refused',
                code        : 'FOREIGN_BODY_FORBIDDEN',
                guidance    : "Under the authorship rule, only the author or current assignee may replace a ticket or PR body by default. For an intentional foreign-body edit (such as epic-review prescription recording or maintainer handoff), pass `acknowledgedForeignBody: '<reason>'`.",
                extra       : {kind}
            });

            if (authorship.refusal) return authorship.refusal;

            const previousBody = typeof targetNode.body === 'string' ? targetNode.body : '';

            if (expectedHash) {
                const currentBodySha256 = createHash('sha256').update(previousBody, 'utf8').digest('hex');
                if (currentBodySha256 !== expectedHash) {
                    return this.buildErrorResult(
                        'Stale Body Refused',
                        'BODY_CHANGED',
                        `${kindLabel} #${number} in ${target.fullName} changed since your read (its body now hashes to ${currentBodySha256}). Re-read the body, re-apply your edit, and pass the new hash.`,
                        {number, kind, currentBodySha256}
                    );
                }
            }

            const previousBytes = Buffer.byteLength(previousBody, 'utf8'),
                  updatedBytes  = Buffer.byteLength(body, 'utf8'),
                  mutationData  = await GraphqlService.query(isPR ? UPDATE_PULL_REQUEST_BODY : UPDATE_ISSUE_BODY, {id: targetNode.id, body}),
                  updatedNode   = isPR ? mutationData?.updatePullRequest?.pullRequest : mutationData?.updateIssue?.issue;

            if (!updatedNode?.updatedAt) {
                return this.buildErrorResult(
                    'GraphQL API request failed',
                    'GRAPHQL_API_ERROR',
                    `${isPR ? 'updatePullRequest' : 'updateIssue'} returned no updated node for ${target.fullName}#${number}.`
                );
            }

            return {
                message  : `Successfully updated body of ${isPR ? 'PR' : 'issue'} #${number}`,
                id       : updatedNode.id,
                number,
                kind,
                url      : updatedNode.url,
                updatedAt: updatedNode.updatedAt,
                previousBytes,
                updatedBytes,
                byteDelta: updatedBytes - previousBytes,
                ...(authorship.trimmedAck ? {acknowledgedForeignBody: authorship.trimmedAck} : {}),
                // The next guarded write of this body can pass this hash without re-reading.
                ...(expectedHash ? {bodySha256: createHash('sha256').update(body, 'utf8').digest('hex')} : {}),
                ...(authorship.isOwn ? {} : {author: authorship.authorLogin, assignees: authorship.assigneeLogins})
            };
        } catch (error) {
            return this.handleGraphqlError(`Error updating body on ${target.fullName} ${isPR ? 'PR' : 'issue'} #${number} via GraphQL:`, error);
        }
    }

    /**
     * @summary Dispatches the issue state actions of `manage_issue_state`; `close` is the only one.
     * @param {Object} options
     * @param {String} options.action                     The action to perform: 'close'.
     * @param {Number} options.issue_number               The number of the issue.
     * @param {String} options.reason                     COMPLETED, NOT_PLANNED or DUPLICATE.
     * @param {Number} [options.duplicate_of]             DUPLICATE only: the number of the surviving issue.
     * @param {String} [options.acknowledgedForeignClose] Why a caller who is neither author nor assignee closes it.
     * @param {String} [options.repo]                     Optional bare name or owner/name repository target.
     * @returns {Promise<Object>}
     */
    async manageIssueState({action, issue_number, reason, duplicate_of, acknowledgedForeignClose, repo} = {}) {
        const target = this.resolveTarget(repo);
        if (target.error) return target;

        const actionError = this.validateAction(action, ['close']);
        if (actionError) return actionError;

        return this.closeIssue({issue_number, reason, duplicate_of, acknowledgedForeignClose, target});
    }

    /**
     * @summary Closes an issue with a reason, honouring the rule that its author or an assignee closes it.
     *
     * A seat needs this write on the server: a harness that classifies actions refuses `gh issue close`
     * for any issue the session did not create, while this server's tools run unclassified.
     *
     * One read resolves the issue and the authenticated viewer before anything mutates:
     * 1. An already-closed issue returns its current state with `alreadyClosed: true` and no mutation.
     * 2. A caller who is neither the author nor a current assignee is refused with
     *    `FOREIGN_CLOSE_FORBIDDEN`, unless a non-empty `acknowledgedForeignClose` states why. The same
     *    shape as {@link #updateIssueBody}'s `acknowledgedForeignBody`: the override is explicit and echoed.
     * 3. `DUPLICATE` resolves the surviving issue first; an unknown one closes nothing.
     *
     * @param {Object} options
     * @param {Number} options.issue_number               The number of the issue to close.
     * @param {String} options.reason                     COMPLETED, NOT_PLANNED or DUPLICATE.
     * @param {Number} [options.duplicate_of]             DUPLICATE only: the number of the surviving issue.
     * @param {String} [options.acknowledgedForeignClose] Explicit reason required when the caller is neither author nor assignee.
     * @param {Object} options.target                     The resolved repository target.
     * @returns {Promise<Object>} {issueId, number, url, closed, stateReason} plus `alreadyClosed`, `duplicateOf` or
     * the echoed `acknowledgedForeignClose` where they apply, or a structured error.
     * @protected
     */
    async closeIssue({issue_number, reason, duplicate_of, acknowledgedForeignClose, target}) {
        if (issue_number == null || !reason) {
            return this.buildErrorResult('Bad Request', 'MISSING_ARGUMENTS', "Missing required argument: 'issue_number' and 'reason' are required for closing an issue.");
        }
        if (!isIssueNumber(issue_number) || duplicate_of != null && !isIssueNumber(duplicate_of)) {
            return this.buildErrorResult('Bad Request', 'INVALID_ARGUMENTS', "'issue_number' and 'duplicate_of' must be positive integers.");
        }
        if (!CLOSE_REASONS.includes(reason)) {
            return this.buildErrorResult('Bad Request', 'INVALID_ARGUMENTS', `Invalid reason '${reason}'. Must be one of ${CLOSE_REASONS.join(', ')}.`);
        }

        const isDuplicate = reason === 'DUPLICATE';
        if (isDuplicate ? duplicate_of == null || duplicate_of === issue_number : duplicate_of != null) {
            return this.buildErrorResult('Bad Request', 'INVALID_ARGUMENTS', "'duplicate_of' names the surviving issue: required for reason DUPLICATE, different from 'issue_number', and refused with any other reason.");
        }

        try {
            const lookupData  = await GraphqlService.query(GET_ISSUE_CLOSE_TARGET, {owner: target.owner, repo: target.repo, number: issue_number}).catch(nullIfNotFound),
                  issue       = lookupData?.repository?.issue,
                  viewerLogin = lookupData?.viewer?.login || null;

            if (!issue?.id) {
                return this.buildErrorResult('Not Found', 'NOT_FOUND', `Issue #${issue_number} was not found in ${target.fullName}.`);
            }
            if (issue.closed) {
                return {issueId: issue.id, number: issue_number, url: issue.url, closed: true, stateReason: issue.stateReason, alreadyClosed: true};
            }

            const authorship = this.checkForeignAuthorship({
                node        : issue,
                viewerLogin,
                acknowledged: acknowledgedForeignClose,
                kindLabel   : 'Issue',
                number      : issue_number,
                target,
                error       : 'Foreign Close Refused',
                code        : 'FOREIGN_CLOSE_FORBIDDEN',
                guidance    : "Under the authorship rule, the author or a current assignee closes an issue: post the verdict as a comment. For an intentional foreign close (such as two agreeing peers on an unreachable author's ticket), pass `acknowledgedForeignClose: '<reason>'`."
            });

            if (authorship.refusal) return authorship.refusal;

            const variables = {issueId: issue.id, stateReason: reason};

            if (isDuplicate) {
                const duplicateData = await GraphqlService.query(GET_ISSUE_ID, {owner: target.owner, repo: target.repo, number: duplicate_of}).catch(nullIfNotFound);
                variables.duplicateIssueId = duplicateData?.repository?.issue?.id;

                if (!variables.duplicateIssueId) {
                    return this.buildErrorResult('Not Found', 'NOT_FOUND', `The surviving issue #${duplicate_of} was not found in ${target.fullName}; #${issue_number} stays open.`);
                }
            }

            const result = await GraphqlService.query(CLOSE_ISSUE, variables),
                  closed = result?.closeIssue?.issue;

            if (!closed?.closed) {
                return this.buildErrorResult('GraphQL API request failed', 'GRAPHQL_API_ERROR', `closeIssue returned no closed issue for ${target.fullName}#${issue_number}.`);
            }

            logger.info(`Closed GitHub issue ${target.fullName}#${issue_number} as ${reason}: ${closed.url}`);

            return {
                issueId    : closed.id,
                number     : issue_number,
                url        : closed.url,
                closed     : true,
                stateReason: closed.stateReason,
                ...(isDuplicate ? {duplicateOf: duplicate_of} : {}),
                ...(authorship.isOwn ? {} : {acknowledgedForeignClose: authorship.trimmedAck})
            };
        } catch (error) {
            return this.handleGraphqlError(`Error closing ${target.fullName} issue #${issue_number} via GraphQL:`, error);
        }
    }

    /**
     * Consolidates label management into a single method.
     * @param {object}   options              The options object
     * @param {number}   options.issue_number The number of the issue or PR.
     * @param {string[]} options.labels       An array of labels to add or remove.
     * @param {string}   options.action       The action to perform: 'add' or 'remove'.
     * @param {String}   [options.repo]       Optional bare name or owner/name repository target.
     * @returns {Promise<object>}
     */
    async manageIssueLabels({issue_number, labels, action, repo}) {
        const target = this.resolveTarget(repo);
        if (target.error) return target;

        const actionError = this.validateAction(action, ['add', 'remove']);
        if (actionError) return actionError;

        return action === 'add'
            ? this.addLabels(issue_number, labels, target)
            : this.removeLabels(issue_number, labels, target);
    }

    /**
     * @summary Removes one or more specified assignees from a GitHub issue with `@me` resolution and post-verify.
     *
     * Verifies write permission (`WRITE`, `MAINTAIN`, or `ADMIN`), resolves any `@me` alias via
     * `GET /user`, removes concrete logins via REST `DELETE /issues/{n}/assignees` (preserving
     * other assignees), and re-fetches the assignee set to confirm removal; fails closed with
     * `UNASSIGN_VERIFICATION_FAILED` if any resolved login remains assigned.
     *
     * @param {object}   options                    The options object
     * @param {number}   options.issue_number       The number of the issue to modify.
     * @param {string[]} options.assignees          An array of GitHub user logins (or `@me`) to unassign.
     * @param {Object}   [options.repositoryTarget] Resolved repository target supplied by the public operation.
     * @returns {Promise<object>} `{message, verifiedAssignees}` on verified removal, or a structured error.
     */
    async unassignIssue({issue_number, assignees, repositoryTarget}) {
        const target = this.resolveTarget(undefined, repositoryTarget),
              denied = await this.requireWritePermission(target, 'unassign');

        if (denied) return denied;

        if (!assignees || assignees.length === 0) {
            return this.buildErrorResult('Bad Request', 'BAD_REQUEST', 'The `assignees` array cannot be empty for an unassign operation.');
        }

        try {
            const resolvedAssignees = await this.#resolveAssigneeAliases(assignees);

            logger.info(`Attempting to unassign ${target.fullName} issue #${issue_number} from: ${resolvedAssignees.join(', ')}`);

            // DELETE removes the specified logins from the issue's assignee set (incremental remove,
            // the equivalent of `gh issue edit --remove-assignee`); other assignees are preserved.
            await GraphqlService.rest('DELETE', `/repos/${target.owner}/${target.repo}/issues/${issue_number}/assignees`, {assignees: resolvedAssignees});

            const verifiedAssignees  = await this.#fetchCurrentAssignees(issue_number, target),
                  remainingSet       = new Set(verifiedAssignees.map(login => login.toLowerCase())),
                  remainingAssignees = resolvedAssignees.filter(login => remainingSet.has(login.toLowerCase()));

            if (remainingAssignees.length > 0) {
                const message = `Failed to verify removal of [${remainingAssignees.join(', ')}] from ${target.fullName}#${issue_number}; current assignees: [${verifiedAssignees.join(', ')}].`;
                logger.warn(`UNASSIGN_VERIFICATION_FAILED on ${target.fullName}#${issue_number}: requested=[${assignees.join(',')}], resolved=[${resolvedAssignees.join(',')}], remaining=[${remainingAssignees.join(',')}], verified=[${verifiedAssignees.join(',')}]`);
                return this.buildErrorResult('Unassign Verification Failed', 'UNASSIGN_VERIFICATION_FAILED', message, {
                    requestedAssignees: assignees,
                    resolvedAssignees,
                    remainingAssignees,
                    verifiedAssignees
                });
            }

            const message = `Successfully unassigned ${resolvedAssignees.join(', ')} from issue #${issue_number}`;
            logger.info(message);
            return {message, verifiedAssignees};
        } catch (error) {
            return this.handleGithubApiError(`Error unassigning from ${target.fullName} issue #${issue_number}:`, error);
        }
    }

    /**
     * @summary Verifies a global IssueComment node belongs to the selected repository and supplied parent.
     * @param {String} commentId Global IssueComment node ID.
     * @param {Object} repositoryTarget Resolved per-request repository.
     * @param {Object} parent Optional issue/PR number asserted by the caller.
     * @returns {Promise<Object|null>} Typed refusal, or null when the target matches.
     * @private
     */
    async #getIssueCommentTargetFailure(commentId, repositoryTarget, {issue_number, pr_number}) {
        try {
            const data    = await GraphqlService.query(GET_ISSUE_COMMENT_TARGET, {commentId}).catch(nullIfNotFound),
                  comment = data?.node,
                  subject = comment?.pullRequest || comment?.issue,
                  actual  = subject?.repository?.nameWithOwner;

            if (!comment?.id || !subject || !actual) {
                return this.buildErrorResult('Not Found', 'COMMENT_NOT_FOUND', `Issue comment ${commentId} was not found or carried no repository parent.`);
            }

            if (actual.toLowerCase() !== repositoryTarget.fullName.toLowerCase()) {
                return this.buildErrorResult(
                    'Repository Target Mismatch',
                    'REPOSITORY_TARGET_MISMATCH',
                    `Issue comment ${commentId} belongs to ${actual}, not selected repository ${repositoryTarget.fullName}; no update was sent.`,
                    {actualRepo: actual, selectedRepo: repositoryTarget.fullName}
                );
            }

            const expectedNumber = pr_number || issue_number;
            if (expectedNumber && (subject.number !== expectedNumber || Boolean(pr_number) !== Boolean(comment.pullRequest))) {
                return this.buildErrorResult(
                    'Comment Target Mismatch',
                    'COMMENT_TARGET_MISMATCH',
                    `Issue comment ${commentId} does not belong to the supplied ${pr_number ? 'PR' : 'issue'} #${expectedNumber}; no update was sent.`
                );
            }

            return null;
        } catch (error) {
            return this.buildErrorResult('GraphQL API request failed', 'GRAPHQL_API_ERROR', error.message);
        }
    }

    /**
     * Updates an existing comment on a pull request or issue.
     * @param {string} comment_id The global node ID of the comment to update
     * @param {string} body       The new body content for the comment
     * @returns {Promise<object>} A promise that resolves to a success message or a structured error.
     */
    async updateComment(comment_id, body) {
        try {
            const result = await GraphqlService.query(UPDATE_COMMENT, {commentId: comment_id, body}),
                  node   = result.updateIssueComment.issueComment;

            return {
                message  : `Successfully updated comment ${comment_id}`,
                commentId: node.id,
                url      : node.url,
                updatedAt: node.updatedAt
            };
        } catch (error) {
            return this.handleGraphqlError(`Error updating comment ${comment_id} via GraphQL:`, error);
        }
    }

    /**
     * @summary Detects GitHub's missing-number GraphQL error for one labelable branch.
     * @param {Error}  error       GraphQL failure.
     * @param {String} type        GitHub type name (`Issue` or `PullRequest`).
     * @param {Object} repositoryTarget Resolved repository target.
     * @param {Number} issueNumber Repository issue/PR number.
     * @returns {Boolean}
     * @private
     */
    #isMissingLabelableError(error, type, issueNumber) {
        return new RegExp(`Could not resolve to an? ${type} with the number of ${issueNumber}`).test(error?.message || '');
    }

    /**
     * @summary Fetches one labelable branch while converting "missing target" to null.
     * @param {String} query       GraphQL query to execute.
     * @param {Number} issueNumber Repository issue/PR number.
     * @param {String} type        GitHub type name (`Issue` or `PullRequest`).
     * @returns {Promise<Object|null>}
     * @private
     */
    async #queryLabelableIds(query, issueNumber, type, repositoryTarget) {
        const variables = {
            owner    : repositoryTarget.owner,
            repo     : repositoryTarget.repo,
            issueNumber,
            maxLabels: aiConfig.issueSync.maxRepoLabels
        };

        try {
            return await GraphqlService.query(query, variables);
        } catch (error) {
            if (this.#isMissingLabelableError(error, type, issueNumber)) {
                return null;
            }
            throw error;
        }
    }

    /**
     * @summary Resolves repository label names into GraphQL IDs.
     * @param {Object}   data        GraphQL repository payload.
     * @param {String[]} labelNames  Requested labels.
     * @param {Number}   issueNumber Repository issue/PR number.
     * @returns {String[]}
     * @private
     */
    #resolveLabelIds(data, labelNames, issueNumber) {
        const
            repoLabels = data?.repository?.labels?.nodes || [],
            labelIds   = labelNames.map(name => {
                const label = repoLabels.find(l => l.name === name);
                return label ? label.id : null;
            }).filter(Boolean);

        if (labelIds.length !== labelNames.length) {
            throw new Error(`Could not find issue or pull request #${issueNumber} or one of the labels: ${labelNames.join(', ')}`);
        }

        return labelIds;
    }

    /**
     * Fetches the GraphQL node IDs for an issue or pull request and a set of labels.
     * @param {number}   issueNumber The number of the issue or PR.
     * @param {string[]} labelNames  An array of label names.
     * @param {Object} repositoryTarget Resolved repository target.
     * @returns {Promise<{labelableId: string, labelIds: string[]}>} The node IDs.
     * @private
     */
    async #getIds(issueNumber, labelNames, repositoryTarget) {
        let
            data        = await this.#queryLabelableIds(GET_ISSUE_LABEL_IDS, issueNumber, 'Issue', repositoryTarget),
            labelableId = data?.repository?.issue?.id;

        if (!labelableId) {
            data        = await this.#queryLabelableIds(GET_PULL_REQUEST_LABEL_IDS, issueNumber, 'PullRequest', repositoryTarget);
            labelableId = data?.repository?.pullRequest?.id;
        }

        if (!labelableId) {
            throw new Error(`Could not find issue or pull request #${issueNumber} or one of the labels: ${labelNames.join(', ')}`);
        }

        const labelIds = this.#resolveLabelIds(data, labelNames, issueNumber);

        return { labelableId, labelIds };
    }

    /**
     * Handles "blocked by" relationships between issues.
     * @param {number}      blockedIssue   The issue number being blocked
     * @param {string}      blockedIssueId The GraphQL ID of the blocked issue
     * @param {number|null} blockingIssue  The issue number doing the blocking (null to remove)
     * @param {Object}      repositoryTarget Resolved repository target.
     * @returns {Promise<object>} Result with updated relationship information
     * @private
     */
    async #handleBlockedByRelationship(blockedIssue, blockedIssueId, blockingIssue, repositoryTarget) {
        // If blockingIssue is null, we're removing a blocked-by relationship
        if (!blockingIssue) {
            // Fetch current blockedBy relationships (enable sub-issues feature for blocked-by access)
            const blockedData     = await GraphqlService.query(GET_BLOCKED_BY, {owner: repositoryTarget.owner, repo: repositoryTarget.repo, number: blockedIssue}, true),
                  currentBlockers = blockedData.repository.issue.blockedBy.nodes;

            if (currentBlockers.length === 0) {
                logger.info(`Issue #${blockedIssue} has no blocking relationships to remove`);
                return {message: `Issue #${blockedIssue} has no blocked-by relationships to remove`, blockedIssue, blockingIssue: null};
            }

            // Remove all blockedBy relationships
            const removals = [];
            for (const blocker of currentBlockers) {
                await GraphqlService.query(REMOVE_BLOCKED_BY, {issueId: blockedIssueId, blockingIssueId: blocker.id}, true);
                removals.push(blocker.number);
            }

            logger.info(`Successfully removed blocked-by relationships from #${blockedIssue}: ${removals.join(', ')}`);
            return {
                message        : `Successfully removed all blocked-by relationships from issue #${blockedIssue}`,
                blockedIssue,
                blockingIssue  : null,
                removedBlockers: removals
            };
        }

        // Adding a blocked-by relationship
        const blockingIssueId = await this.fetchIssueId(blockingIssue, repositoryTarget);

        // Add the blocked-by relationship (enable sub-issues feature)
        await GraphqlService.query(ADD_BLOCKED_BY, {issueId: blockedIssueId, blockingIssueId}, true);
        logger.info(`Successfully added blocked-by relationship: #${blockedIssue} is now blocked by #${blockingIssue}`);

        return {message: `Successfully set #${blockingIssue} as blocking #${blockedIssue}`, blockedIssue, blockingIssue};
    }

    /**
     * @summary Lists issues from live GitHub via the GraphQL API.
     *
     * `assignee` and `state` filter SERVER-side, so `limit` bounds the matches returned rather than the
     * rows searched. `labels` cannot: GitHub's `IssueFilters.labels` is OR, not ALL, so pushing it
     * server-side would silently widen this surface's documented ALL-label contract into ANY-label and
     * return more issues than the caller asked for.
     *
     * That split is what `totalCount` reports around. It is a fact about the SERVER-filtered
     * connection, so with a client-side label filter active it counts a broader query than the caller
     * asked and is reported as `null` — an admitted unknown rather than a plausible wrong number the
     * caller has no way to detect. `truncated` stays meaningful in both modes.
     *
     * @param {object}          options                     The options object
     * @param {number}          [options.limit=30]          The maximum number of issues to return
     * @param {string}          [options.state='open']      Filter issues by state (open, closed)
     * @param {string[]|string} [options.labels]            Labels to filter by; an issue must carry ALL of them. Applied to this page's rows, so `totalCount` is null when set
     * @param {string}          [options.assignee]          Filter issues by a single assignee login; `@me` resolves to the authenticated viewer (same contract as `manage_issue_assignees`)
     * @param {'full'|'summary'|'title'|'title_only'} [options.projection='full'] Response shape projection
     * @param {string}          [options.cursor]            Cursor for pagination; pass a prior `endCursor`
     * @param {'updated'|'created'} [options.sort='updated'] Order field: `updated` (default) or `created` — creation order is the freshness-sweep evidence (updated-desc buries untouched fresh filings below recently-updated older issues)
     * @param {String}          [options.repo]               Optional bare name or owner/name repository target.
     * @returns {Promise<object>} `{count, totalCount, truncated, endCursor, issues}`
     */
    async listIssues({limit=30, state='open', labels=null, assignee=null, projection='full', cursor=null, sort='updated', repo} = {}) {
        const target = this.resolveTarget(repo);
        if (target.error) return target;

        const normalizedProjection = this.normalizeIssueListProjection(projection);
        if (!normalizedProjection) {
            return this.buildErrorResult('Bad Request', 'INVALID_PROJECTION', `Invalid projection '${projection}'. Expected one of: full, summary, title, title_only.`);
        }
        if (sort !== 'updated' && sort !== 'created') {
            return this.buildErrorResult('Bad Request', 'INVALID_SORT', `Invalid sort '${sort}'. Expected one of: updated, created.`);
        }

        // normalize state to uppercase array (GraphQL expects IssueState enum values)
        const states = state ? (Array.isArray(state) ? state.map(s => s.toUpperCase()) : [state.toUpperCase()]) : undefined;

        // `assignee` is filtered SERVER-side. Filtering it client-side searched only the page this call
        // happened to fetch: `limit` bounded the ROWS READ, not the MATCHES RETURNED, so an assignee
        // query was answered from the 30 most-recently-updated issues and silently dropped the rest.
        // Ownership truth is what lane-claims and intake assignee checks stand on, so a filter that
        // quietly searches one page is a collision generator. `null` is a no-op, never a zero-filter.
        //
        // `labels` stays CLIENT-side, and that is a deliberate correctness choice rather than an
        // oversight. GitHub's `IssueFilters.labels` is OR, not ALL — measured live against this repo:
        // ["ai"] → 198, ["architecture"] → 111, ["ai","architecture"] → 201. A combined count that
        // EXCEEDS both operands is a union. Moving this filter server-side would silently widen the
        // documented ALL-label contract into ANY-label and return more issues than the caller asked
        // for, which is a worse failure than a bounded answer. The `.every()` below is the ALL the
        // surface promises.
        const labelList = labels
            ? (Array.isArray(labels) ? labels : String(labels).split(',').map(part => part.trim())).filter(Boolean)
            : null;

        // The `@me` alias resolves to the authenticated viewer login — the same contract the write
        // path honors (`create_issue`, `manage_issue_assignees`; `#resolveAssigneeAliases`). Concrete
        // logins pass through untouched, and a failed resolution maps to the same structured error a
        // failed mutation returns — never a raw GraphQL rejection for a login that does not exist.
        if (assignee === '@me') {
            try {
                [assignee] = await this.#resolveAssigneeAliases([assignee]);
            } catch (error) {
                return this.buildErrorResult('GitHub API request failed', 'GITHUB_API_ERROR', error.message);
            }
        }

        // `filterBy: {assignee: null}` routes GitHub's issues connection to a stale, hours-lagged
        // read path (measured live 2026-07-22): a controlled assignment stayed invisible on
        // the unfiltered first page 10+ minutes — 1.5h+ in the original incident — while the same
        // connection without `filterBy` returned the live page). An unfiltered list must omit the
        // argument AND the variable entirely, so the query constant is selected by assignee
        // presence rather than passing null through.
        const hasAssigneeFilter = Boolean(assignee),
              orderField        = sort === 'created' ? 'CREATED_AT' : 'UPDATED_AT',
              // Freshness sweeps (duplicate detection) need creation order: an updated-descending page
              // buries an untouched fresh filing below older issues that merely received recent activity
              // (measured live 2026-07-22: 4 of the latest-20 filings displaced). `sort: 'created'`
              // builds the CREATED_AT variant per call; the default path keeps the shared constants.
              listQuery         = orderField === 'UPDATED_AT'
                  ? (hasAssigneeFilter ? FETCH_ISSUES_LIST : FETCH_ISSUES_LIST_NO_FILTER)
                  : buildIssuesListQuery({withAssigneeFilter: hasAssigneeFilter, orderField}),
              variables         = {
                  owner: target.owner,
                  repo : target.repo,
                  limit,
                  cursor,
                  states,
                  ...(hasAssigneeFilter ? {assignee} : {}),
                  maxLabels   : aiConfig.issueSync.maxLabelsPerIssue,
                  maxAssignees: aiConfig.issueSync.maxAssigneesPerIssue
              };

        try {
            const data   = await GraphqlService.query(listQuery, variables);
            let   issues = data.repository.issues.nodes || [];

            // ALL-label semantics, applied to the rows this page returned. See `variables` above for
            // why this cannot move server-side without turning ALL into ANY.
            if (labelList?.length) {
                issues = issues.filter(issue => {
                    const issueLabels = (issue.labels?.nodes || []).map(label => label.name);
                    return labelList.every(name => issueLabels.includes(name));
                });
            }

            // NOTE: assignee is filtered server-side (see `variables.assignee`). The client-side pass
            // that used to live here is gone: it could only ever see the rows this page happened to
            // fetch, so it under-reported ownership without saying so.

            // Transform in-place to match OpenAPI schema
            for (const issue of issues) {
                issue.labels    = issue.labels?.nodes    || [];
                issue.assignees = issue.assignees?.nodes || [];
            }
            issues = issues.map(issue => this.projectListedIssue(issue, normalizedProjection));

            const connection  = data.repository.issues,
                  hasNextPage = connection.pageInfo?.hasNextPage === true;

            // `count` is what this page returned; `totalCount` is what MATCHES. A bounded answer that
            // cannot say it was bounded is how this surface misled in the first place — a caller reading
            // `count: 1` had no way to learn there were 9. `hasNextPage` was already selected here and
            // then discarded, so the truncation was knowable and simply never reported.
            //
            // `totalCount` is a fact about the SERVER-filtered connection. With a client-side label
            // filter active it counts a broader query than the caller asked, so reporting the number
            // would answer a question nobody posed — and nothing in the response could reveal the
            // substitution. Null means "not knowable here", which is the truth; a plausible wrong
            // number is worse than an admitted unknown. `truncated` stays reportable either way: more
            // server-filtered pages genuinely may hold more label matches, so a bounded answer still
            // says it is bounded.
            return {
                count     : issues.length,
                totalCount: labelList?.length ? null : connection.totalCount,
                truncated : hasNextPage,
                endCursor : hasNextPage ? connection.pageInfo.endCursor : null,
                issues
            };
        } catch (error) {
            return this.handleGraphqlError(`Error fetching issues from ${target.fullName} via GraphQL:`, error);
        }
    }

    /**
     * @summary Normalizes the issue-list response projection.
     *
     * `title_only` is accepted as an alias for `title` because it is the phrase agents naturally
     * use when asking for backlog scans, while the canonical enum value stays compact.
     *
     * @param {String} projection Requested projection.
     * @returns {'full'|'summary'|'title'|null} Normalized projection or null when invalid.
     */
    normalizeIssueListProjection(projection = 'full') {
        const normalized = String(projection || 'full').toLowerCase();

        if (normalized === 'title_only') {
            return 'title';
        }

        return ['full', 'summary', 'title'].includes(normalized) ? normalized : null;
    }

    /**
     * @summary Applies the requested payload projection to a listed issue.
     *
     * Projection happens after GraphQL retrieval and client-side filters, preserving the existing
     * query/filter path while letting queue scans omit heavy bodies.
     *
     * @param {Object} issue Flattened issue record.
     * @param {'full'|'summary'|'title'} projection Normalized projection.
     * @returns {Object} Projected issue record.
     */
    projectListedIssue(issue, projection) {
        if (projection === 'full') {
            return issue;
        }

        const base = {
            number   : issue.number,
            title    : issue.title,
            state    : issue.state,
            url      : issue.url,
            labels   : issue.labels,
            assignees: issue.assignees
        };

        if (projection === 'title') {
            return base;
        }

        return {
            ...base,
            author   : issue.author,
            createdAt: issue.createdAt,
            updatedAt: issue.updatedAt
        };
    }

    /**
     * Removes labels from an issue or pull request.
     * @param {number}   issueNumber The number of the issue or PR.
     * @param {string[]} labels      An array of labels to remove.
     * @param {Object} [repositoryTarget] Resolved repository target supplied by the public operation.
     * @returns {Promise<object>} A promise that resolves to a success message.
     */
    async removeLabels(issueNumber, labels, repositoryTarget) {
        return this.mutateLabels(issueNumber, labels, repositoryTarget, 'remove');
    }

    /**
     * Manages relationships between GitHub issues including parent-child and blocked-by relationships.
     * This method allows setting or unsetting relationships between issues on GitHub.
     * @param {object}  options                                    The options object
     * @param {string}  [options.relationship_type='parent_child'] Type of relationship: 'parent_child' or 'blocked_by'
     * @param {number}  options.child_issue                        The issue number of the child/blocked issue
     * @param {number}  [options.parent_issue]                     The issue number of the parent/blocking issue (omit to unset relationship)
     * @param {boolean} [options.replace_parent=false]             If true, replaces existing parent relationship (parent_child only)
     * @param {String}  [options.repo]                             Optional bare name or owner/name repository target; both issue numbers stay inside it.
     * @returns {Promise<object>} Result with updated relationship information or error
     */
    async updateIssueRelationship({relationship_type='parent_child', child_issue, parent_issue=null, replace_parent=false, repo}) {
        const target = this.resolveTarget(repo);
        if (target.error) return target;

        const relationshipNumbers = [child_issue, ...(parent_issue == null ? [] : [parent_issue])];
        if (relationshipNumbers.some(value => !Number.isInteger(value))) {
            const crossRepository = relationshipNumbers.find(value => typeof value === 'string' && (value.includes('/') || value.includes('#')));
            return crossRepository
                ? this.buildErrorResult(
                    'Cross-Repository Relationship Unsupported',
                    'CROSS_REPOSITORY_RELATIONSHIP_UNSUPPORTED',
                    `Issue relationship input '${crossRepository}' carries repository identity, but this operation interprets both numeric issue IDs inside selected repository ${target.fullName}. Cross-repository relationships require two repo-qualified graph identities and are not supported.`
                )
                : this.buildErrorResult('Bad Request', 'INVALID_ARGUMENTS', '`child_issue` and supplied `parent_issue` must be integer issue numbers inside the selected repository.');
        }

        try {
            // Validate relationship type
            const validTypes = ['parent_child', 'blocked_by'];
            if (!validTypes.includes(relationship_type)) {
                return this.buildErrorResult('Invalid relationship_type', 'INVALID_RELATIONSHIP_TYPE', `relationship_type must be one of: ${validTypes.join(', ')}`);
            }

            // Get GraphQL IDs for both issues
            const childIssueId = await this.fetchIssueId(child_issue, target);

            // Handle blocked_by relationship type
            if (relationship_type === 'blocked_by') {
                return await this.#handleBlockedByRelationship(child_issue, childIssueId, parent_issue, target);
            }

            // Handle parent_child relationship type (original logic)
            // If parent_issue is null or undefined, we're removing the relationship
            if (!parent_issue) {
                // To remove a parent, we need the current parent's ID
                // First, fetch the child issue's current parent
                const childData     = await GraphqlService.query(GET_ISSUE_PARENT, {owner: target.owner, repo: target.repo, number: child_issue}),
                      currentParent = childData.repository.issue.parent;

                if (!currentParent) {
                    logger.info(`Issue #${child_issue} has no parent to remove`);
                    return {message: `Issue #${child_issue} has no parent relationship to remove`, childIssue: child_issue, parentIssue: null};
                }

                // Remove the sub-issue relationship (enable sub-issues feature)
                await GraphqlService.query(REMOVE_SUB_ISSUE, {issueId: currentParent.id, subIssueId: childIssueId}, true);
                logger.info(`Successfully removed parent relationship: #${child_issue} is no longer a sub-issue of #${currentParent.number}`);

                return {
                    message    : `Successfully removed parent relationship from issue #${child_issue}`,
                    childIssue : child_issue,
                    parentIssue: null,
                    oldParent  : currentParent.number
                };
            }

            // Adding or replacing a parent relationship
            const parentIssueId = await this.fetchIssueId(parent_issue, target);

            // Add the sub-issue relationship (enable sub-issues feature)
            await GraphqlService.query(ADD_SUB_ISSUE, {issueId: parentIssueId, subIssueId: childIssueId, replaceParent: replace_parent}, true);
            logger.info(`Successfully set parent relationship: #${child_issue} is now a sub-issue of #${parent_issue}`);

            return {
                message             : `Successfully set #${parent_issue} as parent of #${child_issue}`,
                childIssue          : child_issue,
                parentIssue         : parent_issue,
                replaceParentApplied: replace_parent
            };
        } catch (error) {
            // Provide helpful error messages for common scenarios
            let errorMessage = error.message;
            if (error.message?.includes('already has a parent')) {
                errorMessage = `Issue #${child_issue} already has a parent. Use replace_parent=true to replace the existing relationship.`;
            } else if (error.message?.includes('not found')) {
                errorMessage = `One or both issues not found. Verify issue numbers are correct.`;
            }

            return this.handleGraphqlError(`Error updating issue relationship for ${target.fullName}#${child_issue}:`, error, errorMessage);
        }
    }
}

export default Neo.setupClass(IssueService);
