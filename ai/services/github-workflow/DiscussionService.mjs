import aiConfig                   from '../../mcp/server/github-workflow/config.mjs';
import Base                       from 'neo.mjs/src/core/Base.mjs';
import GraphqlService             from './GraphqlService.mjs';
import logger                     from '../../mcp/server/github-workflow/logger.mjs';
import {applyCommentSelector}     from './shared/commentSelector.mjs';
import {classifyGraduationScope}  from './shared/discussionRoutingDisposition.mjs';
import {projectConversationTrust} from './shared/conversationTrust.mjs';
import {resolveRepositoryTarget}  from './shared/repositoryTarget.mjs';
import {
    GET_DISCUSSION_CLOSE_TARGET,
    GET_DISCUSSION_CONVERSATION,
    GET_REPO_AND_DISCUSSION_CATEGORIES,
    GET_DISCUSSION_ID
} from './queries/discussionQueries.mjs';
import {
    CLOSE_DISCUSSION,
    CREATE_DISCUSSION,
    ADD_DISCUSSION_COMMENT,
    UPDATE_DISCUSSION,
    UPDATE_DISCUSSION_COMMENT,
    GET_DISCUSSION_COMMENT_TARGET
} from './queries/mutations.mjs';

import nullIfNotFound from './shared/nullIfNotFound.mjs';

/**
 * The reasons GitHub's `closeDiscussion` accepts (`DiscussionCloseReason`).
 * @type {String[]}
 */
const CLOSE_REASONS = ['RESOLVED', 'OUTDATED', 'DUPLICATE'];

/**
 * @summary Service for interacting with GitHub Discussions via the GraphQL API.
 *
 * This service provides a high-level abstraction for managing GitHub discussions.
 * Capabilities include:
 * - Creating discussions inside specific categories (default 'Ideas')
 * - Reading discussion conversations
 * - Managing discussion comments
 * - Updating discussion bodies
 * - Closing discussions with a reason, by their author unless a foreign close is acknowledged
 *
 * @class Neo.ai.services.github-workflow.DiscussionService
 * @extends Neo.core.Base
 * @singleton
 */
class DiscussionService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.github-workflow.DiscussionService'
         * @protected
         */
        className: 'Neo.ai.services.github-workflow.DiscussionService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * @member {String[]} writePermissions=['ADMIN', 'MAINTAIN', 'WRITE', 'READ']
         * @protected
         */
        writePermissions: ['ADMIN', 'MAINTAIN', 'WRITE', 'READ'] // Discussions are typically accessible across more roles, but keeping standard
    }

    /**
     * @summary Fetches a Discussion conversation with optional comment-selector narrowing.
     *
     * Discussion-side peer of the Issue/PR `get_conversation` selector contract.
     * Selectors are applied to top-level Discussion comments after the bounded GraphQL fetch:
     * `comment_id` > `since_comment_id` > `last_n` > full conversation.
     *
     * @param {Object} options
     * @param {Number} options.discussion_number    The Discussion number (required).
     * @param {String} [options.comment_id]         Return only the matching top-level comment. Accepts a node ID, numeric
     *     database id, `discussioncomment-N` anchor, or full comment URL; an unrecognised shape returns a
     *     `MALFORMED_COMMENT_ID` error, a well-formed but absent id returns empty comments.
     * @param {String} [options.since_comment_id]   Return top-level comments strictly after the matching comment. Same
     *     accepted spellings and same malformed-vs-absent distinction as `comment_id`.
     * @param {Number} [options.last_n]             Return only the last N top-level comments.
     * @param {String} [options.repo]               Optional bare name or owner/name repository target.
     * @returns {Promise<Object>} Discussion conversation data, optionally filtered, or a structured error. A SCOPED
     *          request (any selector) omits the parent body and sets `bodyOmitted: true`; an unscoped request is
     *          unchanged. Scoping asked for part of a thread and used to be charged for all of it.
     *          Payloads are trust-projected: authored nodes (incl. nested replies) carry `authorTrust`,
     *          untrusted-author bodies arrive defanged, and the root carries a `contentTrust` summary
     *          (see `shared/conversationTrust.mjs`).
     */
    async getConversation(options, dependencies = {}) {
        const {discussion_number, comment_id, since_comment_id, last_n, repo} = options || {},
              target                                                          = resolveRepositoryTarget(repo, {owner: aiConfig.owner, repo: aiConfig.repo});

        if (target.error) return target;

        if (!discussion_number) {
            return {
                error  : 'Bad Request',
                message: "Missing required argument: 'discussion_number' is required.",
                code   : 'MISSING_ARGUMENTS'
            };
        }

        const variables = {
            owner           : target.owner,
            repo            : target.repo,
            discussionNumber: discussion_number,
            maxComments     : aiConfig.pullRequest.maxCommentsPerPullRequest,
            maxReplies      : aiConfig.pullRequest.maxCommentsPerPullRequest
        };

        try {
            const data = await GraphqlService.query(GET_DISCUSSION_CONVERSATION, variables).catch(nullIfNotFound);
            // Trust-project at the read boundary (root body + comments + nested replies gain
            // `authorTrust`; untrusted-author bodies are defanged; root carries `contentTrust`).
            // A null resource passes through the projection untouched, preserving the
            // not-found contract below.
            const discussion = projectConversationTrust(data?.repository?.discussion, {trustByLogin: await dependencies?.readTrustByLogin?.() ?? dependencies?.trustByLogin});

            if (!discussion) {
                return {
                    error  : 'Not Found',
                    message: `Could not find discussion #${discussion_number}.`,
                    code   : 'NOT_FOUND'
                };
            }

            return applyCommentSelector(discussion, {comment_id, since_comment_id, last_n});
        } catch (error) {
            logger.error(`Error getting conversation for ${target.fullName} discussion #${discussion_number} via GraphQL:`, error);
            return {
                error  : 'GraphQL API request failed',
                message: error.message,
                code   : 'GRAPHQL_API_ERROR'
            };
        }
    }

    /**
     * Creates a new GitHub Discussion.
     * @param {object} options          The options for creating the discussion.
     * @param {string} options.title    The title of the discussion.
     * @param {string} options.body     The Markdown body of the discussion.
     * @param {string} options.category The name of the category (e.g., 'Ideas', 'Q&A'). Defaults to 'Ideas'.
     * @param {String} [options.repo]    Optional bare name or owner/name repository target.
     * @returns {Promise<object>} A promise that resolves to the new discussion data.
     */
    async createDiscussion({title, body, category = 'Ideas', repo}) {
        const target = resolveRepositoryTarget(repo, {owner: aiConfig.owner, repo: aiConfig.repo});

        if (target.error) return target;

        logger.info(`Attempting to create GitHub Discussion in ${target.fullName}: "${title}" in category "${category}"`);

        try {
            // First, get the repository ID and discussion categories
            const repoData = await GraphqlService.query(GET_REPO_AND_DISCUSSION_CATEGORIES, {
                owner: target.owner,
                repo : target.repo
            });

            const repositoryId = repoData.repository.id;
            const categories   = repoData.repository.discussionCategories.nodes;

            // Find the ID for the requested category name
            const categoryNode = categories.find(cat => cat.name.toLowerCase() === category.toLowerCase());

            if (!categoryNode) {
                const available = categories.map(cat => cat.name).join(', ');
                return {
                    error  : 'Category Not Found',
                    message: `Discussion category '${category}' does not exist. Available categories: ${available}`,
                    code   : 'INVALID_CATEGORY'
                };
            }

            const categoryId = categoryNode.id;

            // Create the discussion
            const result = await GraphqlService.query(CREATE_DISCUSSION, {
                repositoryId,
                categoryId,
                title,
                body
            });

            const discussion = result.createDiscussion.discussion;

            logger.info(`Successfully created GitHub Discussion ${target.fullName}#${discussion.number}: ${discussion.url}`);

            return {
                discussionNumber: discussion.number,
                url             : discussion.url,
                id              : discussion.id
            };

        } catch (error) {
            logger.error(`Error creating GitHub Discussion in ${target.fullName}:`, error);
            return {
                error  : 'GraphQL API request failed',
                message: error.message,
                code   : 'GRAPHQL_API_ERROR'
            };
        }
    }

    /**
     * @summary Builds a read-only graduation-time advisory warning when a Discussion body or
     * comment records an authoritative graduation marker while the Discussion remains open.
     *
     * Reuses {@link classifyGraduationScope} so graduation-time detection and the lifecycle audit
     * share one marker grammar. Strictly read-only: never closes, edits, or comments on the Discussion.
     *
     * @param {Object} options
     * @param {String} options.body Written Discussion body or comment body.
     * @param {Boolean|undefined} options.closed Discussion open/closed state from GitHub.
     * @param {Number|null} [options.discussionNumber=null] Discussion number for guidance context.
     * @returns {Object|null}
     * @private
     */
    #buildGraduationLifecycleWarning({body, closed, discussionNumber = null}) {
        if (closed !== false) {
            return null;
        }

        const scopeInfo = classifyGraduationScope(body);

        if (!scopeInfo.hasGraduationMarker) {
            return null;
        }

        const ref       = discussionNumber ? `Discussion #${discussionNumber}` : 'This Discussion';
        const isPartial = scopeInfo.graduationScope === 'partial';

        return {
            code           : 'GRADUATED_DISCUSSION_STILL_OPEN',
            graduationScope: scopeInfo.graduationScope,
            reasons        : scopeInfo.reasons,
            message        : isPartial
                ? `${ref} recorded a graduation marker while remaining open (partial-scope cues detected).`
                : `${ref} recorded a graduation marker while still open on GitHub.`,
            recommendedAction: isPartial
                ? `Partial graduation detected; keep ${ref} open only while remaining tracks stay active, and close it via manage_discussion({action: 'close', reason: 'RESOLVED'}) once all scope finishes.`
                : `Whole-Discussion graduation recorded while ${ref} is still open. Confirm no remaining scope exists and close it via manage_discussion({action: 'close', reason: 'RESOLVED'}).`
        };
    }

    /**
     * Creates a comment on a specific discussion.
     * @param {object} options                      The options object
     * @param {number} options.discussion_number    The number of the discussion.
     * @param {string} options.body                 The raw content of the comment.
     * @param {Object} [options.repositoryTarget]   Resolved repository target supplied by the public operation.
     * @returns {Promise<object>} A promise that resolves to a success message.
     */
    async createComment({discussion_number, body, repositoryTarget}) {
        const target = repositoryTarget || resolveRepositoryTarget(undefined, {owner: aiConfig.owner, repo: aiConfig.repo});

        try {
            // Get Discussion subjectId
            const idData = await GraphqlService.query(GET_DISCUSSION_ID, {
                owner : target.owner,
                repo  : target.repo,
                number: discussion_number
            }).catch(nullIfNotFound);

            if (!idData?.repository?.discussion) {
                 return {
                    error  : 'Not Found',
                    message: `Could not find discussion #${discussion_number}.`,
                    code   : 'NOT_FOUND'
                };
            }

            const maxComments  = aiConfig.pullRequest.maxCommentsPerPullRequest;
            const commentCount = idData.repository.discussion.comments?.totalCount ?? 0;

            if (commentCount >= maxComments) {
                return {
                    error  : 'Comment Cap Exceeded',
                    code   : 'COMMENT_CAP_EXCEEDED',
                    commentCount,
                    maxComments,
                    message: `Discussion #${discussion_number} already has ${commentCount} top-level comments (hard ceiling: ${maxComments}). Update your existing comment in place via action: 'update' + comment_id, or graduate the converged outcome into an issue/epic.`
                };
            }

            const discussionId     = idData.repository.discussion.id;
            const discussionClosed = idData.repository.discussion.closed;

            // Use ADD_DISCUSSION_COMMENT mutation
            const result           = await GraphqlService.query(ADD_DISCUSSION_COMMENT, { discussionId, body });
            const comment          = result.addDiscussionComment.comment;
            const lifecycleWarning = this.#buildGraduationLifecycleWarning({
                body,
                closed          : discussionClosed,
                discussionNumber: discussion_number
            });

            return {
                message  : `Successfully created comment on discussion #${discussion_number}`,
                commentId: comment.id,
                url      : comment.url,
                createdAt: comment.createdAt,
                ...(lifecycleWarning ? {lifecycleWarning} : {})
            };

        } catch (error) {
            logger.error(`Error creating comment on ${target.fullName} discussion #${discussion_number} via GraphQL:`, error);
            return {
                error  : 'GraphQL API request failed',
                message: error.message,
                code   : 'GRAPHQL_API_ERROR'
            };
        }
    }

    /**
     * Updates an existing comment on a discussion.
     * @param {string} comment_id The global node ID of the comment to update
     * @param {string} body       The new body content for the comment
     * @param {Object} [context]  Optional pre-resolved parent discussion context
     * @param {Boolean} [context.discussionClosed] Parent discussion closed state
     * @param {Number|null} [context.discussionNumber] Parent discussion number
     * @returns {Promise<object>} A promise that resolves to a success message or a structured error.
     */
    async updateComment(comment_id, body, {discussionClosed, discussionNumber = null} = {}) {
        try {
            const result = await GraphqlService.query(UPDATE_DISCUSSION_COMMENT, {
                commentId: comment_id,
                body
            });
            const comment          = result.updateDiscussionComment.comment;
            const closed           = comment.discussion?.closed ?? discussionClosed;
            const resolvedNumber   = comment.discussion?.number ?? discussionNumber;
            const lifecycleWarning = this.#buildGraduationLifecycleWarning({
                body,
                closed,
                discussionNumber: resolvedNumber
            });

            return {
                message  : `Successfully updated discussion comment ${comment_id}`,
                commentId: comment.id,
                url      : comment.url,
                updatedAt: comment.updatedAt,
                ...(lifecycleWarning ? {lifecycleWarning} : {})
            };
        } catch (error) {
            logger.error(`Error updating discussion comment ${comment_id} via GraphQL:`, error);
            return {
                error  : 'GraphQL API request failed',
                message: error.message,
                code   : 'GRAPHQL_API_ERROR'
            };
        }
    }

    /**
     * @summary Verifies a global DiscussionComment belongs to the selected repository and parent,
     * returning parent metadata when valid so update paths can inspect open/closed state without
     * issuing a second lookup.
     * @param {String} commentId Global DiscussionComment node ID.
     * @param {Object} repositoryTarget Resolved per-request repository.
     * @param {Number} [discussionNumber] Optional parent number asserted by the caller.
     * @returns {Promise<{error: Object|null, discussion: Object|null}>}
     * @private
     */
    async #resolveDiscussionCommentTarget(commentId, repositoryTarget, discussionNumber) {
        try {
            const data       = await GraphqlService.query(GET_DISCUSSION_COMMENT_TARGET, {commentId}).catch(nullIfNotFound),
                  comment    = data?.node,
                  discussion = comment?.discussion,
                  actual     = discussion?.repository?.nameWithOwner;

            if (!comment?.id || !discussion || !actual) {
                return {
                    error: {
                        error  : 'Not Found',
                        message: `Discussion comment ${commentId} was not found or carried no repository parent.`,
                        code   : 'COMMENT_NOT_FOUND'
                    },
                    discussion: null
                }
            }

            if (actual.toLowerCase() !== repositoryTarget.fullName.toLowerCase()) {
                return {
                    error: {
                        error       : 'Repository Target Mismatch',
                        message     : `Discussion comment ${commentId} belongs to ${actual}, not selected repository ${repositoryTarget.fullName}; no update was sent.`,
                        code        : 'REPOSITORY_TARGET_MISMATCH',
                        actualRepo  : actual,
                        selectedRepo: repositoryTarget.fullName
                    },
                    discussion: null
                }
            }

            if (discussionNumber && discussion.number !== discussionNumber) {
                return {
                    error: {
                        error  : 'Comment Target Mismatch',
                        message: `Discussion comment ${commentId} does not belong to supplied Discussion #${discussionNumber}; no update was sent.`,
                        code   : 'COMMENT_TARGET_MISMATCH'
                    },
                    discussion: null
                }
            }

            return {error: null, discussion}
        } catch (error) {
            return {
                error: {
                    error  : 'GraphQL API request failed',
                    message: error.message,
                    code   : 'GRAPHQL_API_ERROR'
                },
                discussion: null
            }
        }
    }

    /**
     * Consolidates comment management into a single method.
     * @param {object} options                        The options object
     * @param {number} [options.discussion_number]    The number of the discussion (required for create).
     * @param {string} [options.comment_id]           The global node ID of the comment (required for update).
     * @param {string} options.body                   The content of the comment.
     * @param {string} options.action                 The action to perform: 'create' or 'update'.
     * @param {String} [options.repo]                 Optional bare name or owner/name repository target.
     * @returns {Promise<object>}
     */
    async manageDiscussionComment({discussion_number, comment_id, body, action, repo}) {
        const target = resolveRepositoryTarget(repo, {owner: aiConfig.owner, repo: aiConfig.repo});

        if (target.error) return target;

        if (!['create', 'update'].includes(action)) {
            return {
                error  : 'Bad Request',
                message: "Invalid action. Must be 'create' or 'update'.",
                code   : 'INVALID_ARGUMENTS'
            };
        }

        if (action === 'create') {
            if (!discussion_number) {
                return {
                    error  : 'Bad Request',
                    message: "Missing required argument: 'discussion_number' is required for creating comments.",
                    code   : 'MISSING_ARGUMENTS'
                };
            }
            return this.createComment({discussion_number, body, repositoryTarget: target});
        } else {
            if (!comment_id) {
                return {
                    error  : 'Bad Request',
                    message: "Missing required argument: 'comment_id' is required for updating comments.",
                    code   : 'MISSING_ARGUMENTS'
                };
            }
            const targetResult = await this.#resolveDiscussionCommentTarget(comment_id, target, discussion_number);

            if (targetResult.error) {
                return targetResult.error;
            }

            return this.updateComment(comment_id, body, {
                discussionClosed: targetResult.discussion?.closed,
                discussionNumber: targetResult.discussion?.number ?? discussion_number ?? null
            });
        }
    }

    /**
     * Manages discussion-level operations:
     * - `update_body` replaces the body in place, enabling post-publication corrections without
     *   accumulating correction comments;
     * - `close` closes the discussion with a reason, see {@link #closeDiscussion}.
     * @param {object} options                              The options object
     * @param {string} options.action                       The action to perform: 'update_body' or 'close'.
     * @param {number} options.discussion_number            The number of the discussion to update or close.
     * @param {string} [options.body]                       'update_body': the new Markdown body for the discussion.
     * @param {string} [options.reason]                     'close': RESOLVED, OUTDATED or DUPLICATE.
     * @param {string} [options.acknowledgedForeignClose]   'close': why a non-author closes the discussion.
     * @param {String} [options.repo]                       Optional bare name or owner/name repository target.
     * @returns {Promise<object>} 'update_body' resolves to {discussionId, url, updatedAt}, 'close' to the
     * shape {@link #closeDiscussion} returns, or a structured error.
     */
    async manageDiscussion({action, discussion_number, body, reason, acknowledgedForeignClose, repo}) {
        const target = resolveRepositoryTarget(repo, {owner: aiConfig.owner, repo: aiConfig.repo});

        if (target.error) return target;

        if (action === 'close') {
            return this.closeDiscussion({discussion_number, reason, acknowledgedForeignClose, target})
        }

        if (action !== 'update_body') {
            return {
                error  : 'Bad Request',
                message: "Invalid action. Must be 'update_body' or 'close'.",
                code   : 'INVALID_ARGUMENTS'
            };
        }

        if (!discussion_number || !body) {
            return {
                error  : 'Bad Request',
                message: "Missing required argument: 'discussion_number' and 'body' are required for updating a discussion body.",
                code   : 'MISSING_ARGUMENTS'
            };
        }

        try {
            // Resolve the discussion number to its global node ID
            const idData = await GraphqlService.query(GET_DISCUSSION_ID, {
                owner : target.owner,
                repo  : target.repo,
                number: discussion_number
            }).catch(nullIfNotFound);

            if (!idData?.repository?.discussion) {
                return {
                    error  : 'Not Found',
                    message: `Could not find discussion #${discussion_number}.`,
                    code   : 'NOT_FOUND'
                };
            }

            const discussionId     = idData.repository.discussion.id;
            const result           = await GraphqlService.query(UPDATE_DISCUSSION, {discussionId, body});
            const discussion       = result.updateDiscussion.discussion;
            const discussionClosed = discussion.closed ?? idData.repository.discussion.closed;
            const lifecycleWarning = this.#buildGraduationLifecycleWarning({
                body,
                closed          : discussionClosed,
                discussionNumber: discussion_number
            });

            logger.info(`Successfully updated body of GitHub Discussion ${target.fullName}#${discussion_number}: ${discussion.url}`);

            return {
                discussionId: discussion.id,
                url         : discussion.url,
                updatedAt   : discussion.updatedAt,
                ...(lifecycleWarning ? {lifecycleWarning} : {})
            };
        } catch (error) {
            logger.error(`Error updating ${target.fullName} discussion #${discussion_number} body via GraphQL:`, error);
            return {
                error  : 'GraphQL API request failed',
                message: error.message,
                code   : 'GRAPHQL_API_ERROR'
            };
        }
    }

    /**
     * @summary Closes a discussion with a reason, honouring the rule that its author closes it.
     *
     * One read resolves the discussion and the authenticated viewer before anything mutates:
     * 1. An already-closed discussion returns its current state with `alreadyClosed: true` and no mutation.
     * 2. A caller who is not the author is refused with `FOREIGN_CLOSE_FORBIDDEN`, unless a non-empty
     *    `acknowledgedForeignClose` states why. The same shape as `IssueService#updateIssueBody`'s
     *    `acknowledgedForeignBody`: the default protects authorship, the override is explicit and echoed.
     * 3. Otherwise `closeDiscussion` runs with the given reason.
     *
     * @param {Object} options
     * @param {Number} options.discussion_number          The number of the discussion to close.
     * @param {String} options.reason                     RESOLVED, OUTDATED or DUPLICATE.
     * @param {String} [options.acknowledgedForeignClose] Explicit reason required when the caller is not the author.
     * @param {Object} options.target                     The resolved repository target.
     * @returns {Promise<Object>} {discussionId, url, closed, stateReason} plus `alreadyClosed` or the echoed
     * `acknowledgedForeignClose` where they apply, or a structured error.
     * @protected
     */
    async closeDiscussion({discussion_number, reason, acknowledgedForeignClose, target}) {
        if (!discussion_number || !reason) {
            return {
                error  : 'Bad Request',
                message: "Missing required argument: 'discussion_number' and 'reason' are required for closing a discussion.",
                code   : 'MISSING_ARGUMENTS'
            };
        }

        if (!CLOSE_REASONS.includes(reason)) {
            return {
                error  : 'Bad Request',
                message: `Invalid reason '${reason}'. Must be one of ${CLOSE_REASONS.join(', ')}.`,
                code   : 'INVALID_ARGUMENTS'
            };
        }

        try {
            const lookupData = await GraphqlService.query(GET_DISCUSSION_CLOSE_TARGET, {
                      owner : target.owner,
                      repo  : target.repo,
                      number: discussion_number
                  }).catch(nullIfNotFound),
                  discussion  = lookupData?.repository?.discussion,
                  viewerLogin = lookupData?.viewer?.login || null;

            if (!discussion?.id) {
                return {
                    error  : 'Not Found',
                    message: `Could not find discussion #${discussion_number} in ${target.fullName}.`,
                    code   : 'NOT_FOUND'
                };
            }

            if (discussion.closed) {
                return {
                    discussionId : discussion.id,
                    url          : discussion.url,
                    closed       : true,
                    stateReason  : discussion.stateReason,
                    alreadyClosed: true
                };
            }

            const authorLogin = discussion.author?.login || null,
                  isAuthor    = Boolean(viewerLogin && authorLogin && authorLogin.toLowerCase() === viewerLogin.toLowerCase()),
                  trimmedAck  = typeof acknowledgedForeignClose === 'string' ? acknowledgedForeignClose.trim() : '';

            if (!isAuthor && !trimmedAck) {
                return {
                    error  : 'Foreign Close Refused',
                    code   : 'FOREIGN_CLOSE_FORBIDDEN',
                    message: [
                        `Discussion #${discussion_number} in ${target.fullName} is authored by ${authorLogin ? `@${authorLogin}` : 'an unknown author'}; `,
                        `caller ${viewerLogin ? `@${viewerLogin}` : '(unresolved viewer)'} is not its author. `,
                        `Under the authorship rule, the author closes their own discussion: post the verdict as a comment. `,
                        `For an intentional foreign close (such as the author asking you to close it), `,
                        `pass \`acknowledgedForeignClose: '<reason>'\`.`
                    ].join(''),
                    number: discussion_number,
                    author: authorLogin,
                    viewerLogin
                };
            }

            const result = await GraphqlService.query(CLOSE_DISCUSSION, {discussionId: discussion.id, reason}),
                  closed = result.closeDiscussion.discussion;

            logger.info(`Closed GitHub Discussion ${target.fullName}#${discussion_number} as ${reason}: ${closed.url}`);

            return {
                discussionId: closed.id,
                url         : closed.url,
                closed      : closed.closed,
                stateReason : closed.stateReason,
                ...(isAuthor ? {} : {acknowledgedForeignClose: trimmedAck})
            };
        } catch (error) {
            logger.error(`Error closing ${target.fullName} discussion #${discussion_number} via GraphQL:`, error);
            return {
                error  : 'GraphQL API request failed',
                message: error.message,
                code   : 'GRAPHQL_API_ERROR'
            };
        }
    }
}

export default Neo.setupClass(DiscussionService);
