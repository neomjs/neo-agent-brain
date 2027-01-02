import {setup} from '../../../../setup.mjs';

const appName = 'DiscussionServiceTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}  from '@playwright/test';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';

/**
 * @summary Contract coverage for `DiscussionService.manageDiscussionComment` enriched return shape.
 */
test.describe('Neo.ai.services.github-workflow.DiscussionService — manageDiscussionComment (#10841)', () => {
    let DiscussionService;
    let GraphqlService;
    let originalQuery;

    test.beforeAll(async () => {
        GraphqlService    = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        DiscussionService = (await import('../../../../../../ai/services/github-workflow/DiscussionService.mjs')).default;

        originalQuery = GraphqlService.query.bind(GraphqlService);
    });

    test.afterAll(() => {
        GraphqlService.query = originalQuery;
    });

    test.describe('create action', () => {
        test('returns {message, commentId, url, createdAt} on successful discussion-comment creation', async () => {
            const DISCUSSION_NODE_ID = 'D_kwDOABcD1234567890';
            const NEW_COMMENT_ID     = 'DC_kwDOABcD_newcomment_9876';
            const NEW_COMMENT_URL    = 'https://github.com/neomjs/neo/discussions/10841#discussioncomment-4309098042';
            const NEW_COMMENT_TS     = '2026-05-07T01:48:14Z';

            let callCount = 0;

            GraphqlService.query = async (query, variables) => {
                callCount++;
                if (callCount === 1) {
                    // Discussion ID lookup
                    return {repository: {discussion: {id: DISCUSSION_NODE_ID}}};
                }
                if (callCount === 2) {
                    // ADD_DISCUSSION_COMMENT mutation
                    expect(variables).toMatchObject({
                        discussionId: DISCUSSION_NODE_ID,
                        body        : 'Test comment body'
                    });
                    return {
                        addDiscussionComment: {
                            comment: {
                                id       : NEW_COMMENT_ID,
                                url      : NEW_COMMENT_URL,
                                createdAt: NEW_COMMENT_TS
                            }
                        }
                    };
                }
                throw new Error(`Unexpected additional GraphqlService.query call: ${callCount}`);
            };

            const result = await DiscussionService.manageDiscussionComment({
                discussion_number: 10841,
                body             : 'Test comment body',
                action           : 'create'
            });

            expect(result).toEqual({
                message  : 'Successfully created comment on discussion #10841',
                commentId: NEW_COMMENT_ID,
                url      : NEW_COMMENT_URL,
                createdAt: NEW_COMMENT_TS
            });

            expect(callCount).toBe(2);
        });

        test('returns NOT_FOUND when the discussion lookup throws typed NOT_FOUND (#1624)', async () => {
            const notFoundError = new Error('Could not resolve to a Discussion');

            notFoundError.graphqlErrors = [{
                type   : 'NOT_FOUND',
                message: 'Could not resolve to a Discussion'
            }];

            let callCount = 0;

            GraphqlService.query = async () => {
                callCount++;
                throw notFoundError;
            };

            const result = await DiscussionService.manageDiscussionComment({
                discussion_number: 999999,
                body             : 'Test comment',
                action           : 'create'
            });

            expect(result.code).toBe('NOT_FOUND');
            expect(callCount).toBe(1);
        });

        test('propagates GraphQL error shape on API failure', async () => {
            GraphqlService.query = async () => {
                throw new Error('GitHub API rate limit exceeded');
            };

            const result = await DiscussionService.manageDiscussionComment({
                discussion_number: 10841,
                body             : 'Will fail',
                action           : 'create'
            });

            expect(result.error).toBe('GraphQL API request failed');
            expect(result.code).toBe('GRAPHQL_API_ERROR');
            expect(result.message).toContain('rate limit');
        });

        test('refuses discussion-comment creation with COMMENT_CAP_EXCEEDED when comments.totalCount >= 25 (#1325)', async () => {
            let callCount = 0;

            GraphqlService.query = async (query) => {
                callCount++;
                expect(query).toContain('comments');
                expect(query).toContain('totalCount');
                return {
                    repository: {
                        discussion: {
                            id      : 'D_kwDOABcD1234567890',
                            comments: {totalCount: 25}
                        }
                    }
                };
            };

            const result = await DiscussionService.manageDiscussionComment({
                discussion_number: 10841,
                body             : 'Comment #26 that would exceed the 25-comment ceiling',
                action           : 'create'
            });

            expect(result).toMatchObject({
                error       : 'Comment Cap Exceeded',
                code        : 'COMMENT_CAP_EXCEEDED',
                commentCount: 25,
                maxComments : 25
            });
            expect(result.message).toContain('Discussion #10841 already has 25 top-level comments (hard ceiling: 25)');
            expect(callCount).toBe(1);
        });

        test('admits discussion-comment creation at the 24-comment boundary (#1325)', async () => {
            let callCount = 0;

            GraphqlService.query = async () => {
                callCount++;
                if (callCount === 1) {
                    return {
                        repository: {
                            discussion: {
                                id      : 'D_kwDOABcD_boundary24',
                                comments: {totalCount: 24}
                            }
                        }
                    };
                }
                return {
                    addDiscussionComment: {
                        comment: {
                            id       : 'DC_25th',
                            url      : 'https://github.com/orgs/neomjs/discussions/10841#discussioncomment-25',
                            createdAt: '2026-10-28T00:00:00Z'
                        }
                    }
                };
            };

            const result = await DiscussionService.manageDiscussionComment({
                discussion_number: 10841,
                body             : '25th comment (index 24 -> 25)',
                action           : 'create'
            });

            expect(result.commentId).toBe('DC_25th');
            expect(callCount).toBe(2);
        });
    });

    test.describe('update action', () => {
        test('returns {message, commentId, url, updatedAt}', async () => {
            const COMMENT_ID  = 'DC_kwDOABcD_existing_1234';
            const COMMENT_URL = 'https://github.com/neomjs/neo/discussions/10841#discussioncomment-4309098042';
            const UPDATED_TS  = '2026-05-07T02:15:33Z';

            let callCount = 0;

            GraphqlService.query = async (query, variables) => {
                callCount++;
                expect(variables.commentId).toBe(COMMENT_ID);

                if (callCount === 1) {
                    return {
                        node: {
                            id        : COMMENT_ID,
                            discussion: {number: 10841, repository: {nameWithOwner: 'neomjs/neo'}}
                        }
                    }
                }

                return {
                    updateDiscussionComment: {
                        comment: {
                            id       : COMMENT_ID,
                            url      : COMMENT_URL,
                            updatedAt: UPDATED_TS
                        }
                    }
                };
            };

            const result = await DiscussionService.manageDiscussionComment({
                comment_id: COMMENT_ID,
                body      : 'Updated body',
                action    : 'update'
            });

            expect(result).toEqual({
                message  : `Successfully updated discussion comment ${COMMENT_ID}`,
                commentId: COMMENT_ID,
                url      : COMMENT_URL,
                updatedAt: UPDATED_TS
            });
            expect(callCount).toBe(2);
        });

        test('an explicit wrong repository refuses before the update mutation', async () => {
            const COMMENT_ID = 'DC_kwDOABcD_other_repo';
            let   callCount  = 0;

            GraphqlService.query = async () => {
                callCount++;
                return {
                    node: {
                        id        : COMMENT_ID,
                        discussion: {number: 10841, repository: {nameWithOwner: 'neomjs/neo'}}
                    }
                }
            };

            const result = await DiscussionService.manageDiscussionComment({
                repo             : 'devindex',
                discussion_number: 10841,
                comment_id       : COMMENT_ID,
                body             : 'Must not cross repositories',
                action           : 'update'
            });

            expect(result).toMatchObject({
                code        : 'REPOSITORY_TARGET_MISMATCH',
                actualRepo  : 'neomjs/neo',
                selectedRepo: 'neomjs/devindex'
            });
            expect(callCount).toBe(1);
        });

        test('returns COMMENT_NOT_FOUND when the comment lookup throws typed NOT_FOUND (#1624)', async () => {
            const notFoundError = new Error('Could not resolve to a DiscussionComment');

            notFoundError.graphqlErrors = [{
                type   : 'NOT_FOUND',
                message: 'Could not resolve to a DiscussionComment'
            }];

            let callCount = 0;

            GraphqlService.query = async () => {
                callCount++;
                throw notFoundError;
            };

            const result = await DiscussionService.manageDiscussionComment({
                comment_id: 'DC_missing',
                body      : 'Updated body',
                action    : 'update'
            });

            expect(result.code).toBe('COMMENT_NOT_FOUND');
            expect(callCount).toBe(1);
        });

        test('rejects missing comment_id on update', async () => {
            let callCount = 0;
            GraphqlService.query = async () => { callCount++; return null; };

            const result = await DiscussionService.manageDiscussionComment({
                body  : 'No comment id',
                action: 'update'
            });

            expect(result.error).toBe('Bad Request');
            expect(result.code).toBe('MISSING_ARGUMENTS');
            expect(callCount).toBe(0);
        });
    });

    test.describe('dispatcher validation', () => {
        test('rejects invalid action (must be create or update)', async () => {
            let callCount = 0;
            GraphqlService.query = async () => { callCount++; return null; };

            const result = await DiscussionService.manageDiscussionComment({
                discussion_number: 10841,
                body             : 'Ignored',
                action           : 'delete'  // not a supported action
            });

            expect(result.error).toBe('Bad Request');
            expect(result.code).toBe('INVALID_ARGUMENTS');
            expect(callCount).toBe(0);
        });
    });
});

/**
 * @summary Contract coverage for `DiscussionService.getConversation` selector narrowing.
 */
test.describe('Neo.ai.services.github-workflow.DiscussionService — getConversation (#10304)', () => {
    let DiscussionService;
    let GraphqlService;
    let originalQuery;

    const buildDiscussion = () => ({
        id       : 'D_kwDODSospM4AmbhL',
        number   : 10137,
        title    : 'MX Model Experience',
        body     : 'Discussion body',
        url      : 'https://github.com/orgs/neomjs/discussions/10137',
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-02T00:00:00Z',
        author   : {login: 'neo-opus-4-7'},
        category : {name: 'Ideas'},
        comments : {
            nodes: [
                {
                    id       : 'DC_first',
                    author   : {login: 'neo-gpt'},
                    body     : 'First comment',
                    createdAt: '2026-05-02T00:01:00Z',
                    updatedAt: '2026-05-02T00:01:00Z',
                    url      : 'https://github.com/orgs/neomjs/discussions/10137#discussioncomment-1',
                    isAnswer : false,
                    replies  : {nodes: []}
                },
                {
                    id        : 'DC_second',
                    databaseId: 18022679,
                    author    : {login: 'neo-opus-grace'},
                    body      : 'Second comment',
                    createdAt : '2026-05-02T00:02:00Z',
                    updatedAt : '2026-05-02T00:02:00Z',
                    url       : 'https://github.com/orgs/neomjs/discussions/10137#discussioncomment-2',
                    isAnswer  : false,
                    replies   : {
                        nodes: [{
                            id       : 'DCR_reply',
                            author   : {login: 'neo-gpt'},
                            body     : 'Nested reply',
                            createdAt: '2026-05-02T00:03:00Z',
                            updatedAt: '2026-05-02T00:03:00Z',
                            url      : 'https://github.com/orgs/neomjs/discussions/10137#discussioncomment-3',
                            isAnswer : false
                        }]
                    }
                },
                {
                    id       : 'DC_third',
                    author   : {login: 'neo-opus-vega'},
                    body     : 'Third comment',
                    createdAt: '2026-05-02T00:04:00Z',
                    updatedAt: '2026-05-02T00:04:00Z',
                    url      : 'https://github.com/orgs/neomjs/discussions/10137#discussioncomment-4',
                    isAnswer : true,
                    replies  : {nodes: []}
                }
            ]
        }
    });

    const installFixture = () => {
        let callCount = 0;

        GraphqlService.query = async (query, variables) => {
            callCount++;
            expect(variables.discussionNumber).toBe(10137);
            expect(variables.maxComments).toBe(25);
            expect(variables.maxReplies).toBe(25);
            expect(query).toContain('comments(last: $maxComments)');
            expect(query).toContain('replies(last: $maxReplies)');
            expect(query).toContain('totalCount');

            return {repository: {discussion: buildDiscussion()}};
        };

        return () => callCount;
    };

    test.beforeAll(async () => {
        GraphqlService    = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        DiscussionService = (await import('../../../../../../ai/services/github-workflow/DiscussionService.mjs')).default;

        originalQuery = GraphqlService.query.bind(GraphqlService);
    });

    test.afterAll(() => {
        GraphqlService.query = originalQuery;
    });

    test('rejects missing discussion_number without GraphQL call', async () => {
        let callCount = 0;
        GraphqlService.query = async () => { callCount++; return null; };

        const result = await DiscussionService.getConversation({comment_id: 'DC_first'});

        expect(result.error).toBe('Bad Request');
        expect(result.code).toBe('MISSING_ARGUMENTS');
        expect(callCount).toBe(0);
    });

    test('no selectors returns the full bounded discussion conversation', async () => {
        const getCallCount = installFixture();

        const result = await DiscussionService.getConversation({discussion_number: 10137});

        expect(result.title).toBe('MX Model Experience');
        expect(result.comments.nodes.map(c => c.id)).toEqual(['DC_first', 'DC_second', 'DC_third']);
        expect(result.comments.nodes[1].replies.nodes[0].id).toBe('DCR_reply');
        expect(getCallCount()).toBe(1);
    });

    test('comment_id returns only the matching top-level discussion comment', async () => {
        installFixture();

        const result = await DiscussionService.getConversation({
            discussion_number: 10137,
            comment_id       : 'DC_second'
        });

        // The scoped payload no longer carries the parent body. This assertion previously read
        // `toBe('Discussion body')`, which encoded the defect: a request for one 2KB comment was
        // charged the whole 26KB head, so the cheapest correct usage paid the most expensive payload.
        expect(result.body).toBeUndefined();
        expect(result.bodyOmitted).toBe(true);
        expect(result.comments.nodes.map(c => c.id)).toEqual(['DC_second']);
        expect(result.comments.nodes[0].replies.nodes[0].id).toBe('DCR_reply');
    });

    test('comment_id accepts the anchor and numeric spellings a peer actually holds (#17142)', async () => {
        installFixture();

        // `DC_second` carries databaseId 18022679 in the fixture. Both spellings below previously
        // matched nothing and returned an empty list with NO error — the caller's only recourse was
        // re-reading the whole thread, which is the cost the parameter exists to avoid.
        for (const spelling of ['18022679', 'discussioncomment-18022679',
            'https://github.com/neomjs/neo/discussions/10137#discussioncomment-18022679']) {
            const result = await DiscussionService.getConversation({discussion_number: 10137, comment_id: spelling});

            expect(result.comments.nodes.map(c => c.id), spelling).toEqual(['DC_second']);
        }
    });

    test('an unrecognised comment_id ERRORS instead of returning an empty list (#17142)', async () => {
        installFixture();

        const result = await DiscussionService.getConversation({discussion_number: 10137, comment_id: 'not-an-id'});

        // The whole point: malformed is distinguishable from absent. An empty comment list reads as
        // "this comment has nothing"; an error reads as "you addressed it wrong".
        expect(result.code).toBe('MALFORMED_COMMENT_ID');
        expect(result.message).toContain('not-an-id');
        expect(result.comments).toBeUndefined();
    });

    test('a well-formed but ABSENT comment_id yields an empty list, not an error (#17142)', async () => {
        installFixture();

        const result = await DiscussionService.getConversation({discussion_number: 10137, comment_id: 'DC_nope'});

        expect(result.code).toBeUndefined();
        expect(result.comments.nodes).toEqual([]);
    });

    test('unknown comment_id returns empty comments while preserving discussion metadata', async () => {
        installFixture();

        const result = await DiscussionService.getConversation({
            discussion_number: 10137,
            comment_id       : 'DC_missing'
        });

        expect(result.number).toBe(10137);
        expect(result.comments.nodes).toEqual([]);
    });

    test('since_comment_id returns comments strictly after the anchor', async () => {
        installFixture();

        const result = await DiscussionService.getConversation({
            discussion_number: 10137,
            since_comment_id : 'DC_first'
        });

        expect(result.comments.nodes.map(c => c.id)).toEqual(['DC_second', 'DC_third']);
    });

    test('unknown since_comment_id returns empty comments', async () => {
        installFixture();

        const result = await DiscussionService.getConversation({
            discussion_number: 10137,
            since_comment_id : 'DC_missing'
        });

        expect(result.comments.nodes).toEqual([]);
    });

    test('last_n returns the tail comments', async () => {
        installFixture();

        const result = await DiscussionService.getConversation({
            discussion_number: 10137,
            last_n           : 2
        });

        expect(result.comments.nodes.map(c => c.id)).toEqual(['DC_second', 'DC_third']);
    });

    test('selector precedence prefers comment_id over since_comment_id and last_n', async () => {
        installFixture();

        const result = await DiscussionService.getConversation({
            discussion_number: 10137,
            comment_id       : 'DC_first',
            since_comment_id : 'DC_second',
            last_n           : 1
        });

        expect(result.comments.nodes.map(c => c.id)).toEqual(['DC_first']);
    });
    
    test('returns NOT_FOUND when the discussion does not exist', async () => {
        let callCount = 0;
        GraphqlService.query = async () => {
            callCount++;
            return {repository: {discussion: null}};
        };

        const result = await DiscussionService.getConversation({discussion_number: 999999});

        expect(result.error).toBe('Not Found');
        expect(result.code).toBe('NOT_FOUND');
        expect(callCount).toBe(1);
    });

    test('maps typed GraphQL NOT_FOUND to NOT_FOUND (#1624)', async () => {
        const notFoundError = new Error('Could not resolve to a Discussion');

        notFoundError.graphqlErrors = [{
            type   : 'NOT_FOUND',
            message: 'Could not resolve to a Discussion'
        }];

        let callCount = 0;

        GraphqlService.query = async () => {
            callCount++;
            throw notFoundError;
        };

        const result = await DiscussionService.getConversation({
            discussion_number: 999999
        });

        expect(result.code).toBe('NOT_FOUND');
        expect(callCount).toBe(1);
    });

    test('preserves typed FORBIDDEN GraphQL errors as GRAPHQL_API_ERROR (#1624)', async () => {
        const forbiddenError = new Error('Resource not accessible by integration');

        forbiddenError.graphqlErrors = [{
            type   : 'FORBIDDEN',
            message: 'Resource not accessible by integration'
        }];

        GraphqlService.query = async () => {
            throw forbiddenError;
        };

        const result = await DiscussionService.getConversation({discussion_number: 10137});

        expect(result.error).toBe('GraphQL API request failed');
        expect(result.code).toBe('GRAPHQL_API_ERROR');
        expect(result.message).toContain('not accessible');
    });
});

/**
 * @summary Contract coverage for `DiscussionService.manageDiscussion` discussion-body update.
 *
 * `manageDiscussion` is a method on `DiscussionService` (mirroring `manageDiscussionComment`),
 * so its spec lives alongside the existing service spec rather than under the `ai/mcp/server/`
 * test tree originally named by the AC — that AC assumed a standalone tool file that does not exist.
 */
test.describe('Neo.ai.services.github-workflow.DiscussionService — manageDiscussion (#10138)', () => {
    let DiscussionService;
    let GraphqlService;
    let originalQuery;

    test.beforeAll(async () => {
        GraphqlService    = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        DiscussionService = (await import('../../../../../../ai/services/github-workflow/DiscussionService.mjs')).default;

        originalQuery = GraphqlService.query.bind(GraphqlService);
    });

    test.afterAll(() => {
        GraphqlService.query = originalQuery;
    });

    test('update_body returns {discussionId, url, updatedAt} on success', async () => {
        const DISCUSSION_NODE_ID = 'D_kwDODSospM4AmbhL';
        const DISCUSSION_URL     = 'https://github.com/orgs/neomjs/discussions/10137';
        const UPDATED_TS         = '2026-05-16T02:49:38Z';
        const NEW_BODY           = 'Corrected discussion body';

        let callCount = 0;

        GraphqlService.query = async (query, variables) => {
            callCount++;
            if (callCount === 1) {
                // GET_DISCUSSION_ID lookup
                expect(variables.number).toBe(10137);
                return {repository: {discussion: {id: DISCUSSION_NODE_ID}}};
            }
            if (callCount === 2) {
                // UPDATE_DISCUSSION mutation
                expect(variables.discussionId).toBe(DISCUSSION_NODE_ID);
                expect(variables.body).toBe(NEW_BODY);
                return {
                    updateDiscussion: {
                        discussion: {
                            id       : DISCUSSION_NODE_ID,
                            url      : DISCUSSION_URL,
                            updatedAt: UPDATED_TS
                        }
                    }
                };
            }
            throw new Error(`Unexpected additional GraphqlService.query call: ${callCount}`);
        };

        const result = await DiscussionService.manageDiscussion({
            action           : 'update_body',
            discussion_number: 10137,
            body             : NEW_BODY
        });

        expect(result).toEqual({
            discussionId: DISCUSSION_NODE_ID,
            url         : DISCUSSION_URL,
            updatedAt   : UPDATED_TS
        });

        expect(callCount).toBe(2);
    });

    test('rejects invalid action (must be update_body or close)', async () => {
        let callCount = 0;
        GraphqlService.query = async () => { callCount++; return null; };

        const result = await DiscussionService.manageDiscussion({
            action           : 'update',
            discussion_number: 10137,
            body             : 'Ignored'
        });

        expect(result.error).toBe('Bad Request');
        expect(result.code).toBe('INVALID_ARGUMENTS');
        expect(callCount).toBe(0);
    });

    test('rejects missing discussion_number', async () => {
        let callCount = 0;
        GraphqlService.query = async () => { callCount++; return null; };

        const result = await DiscussionService.manageDiscussion({
            action: 'update_body',
            body  : 'No discussion number'
        });

        expect(result.error).toBe('Bad Request');
        expect(result.code).toBe('MISSING_ARGUMENTS');
        expect(callCount).toBe(0);
    });

    test('rejects missing body', async () => {
        let callCount = 0;
        GraphqlService.query = async () => { callCount++; return null; };

        const result = await DiscussionService.manageDiscussion({
            action           : 'update_body',
            discussion_number: 10137
        });

        expect(result.error).toBe('Bad Request');
        expect(result.code).toBe('MISSING_ARGUMENTS');
        expect(callCount).toBe(0);
    });

    test('returns NOT_FOUND when the discussion does not exist', async () => {
        let callCount = 0;
        GraphqlService.query = async () => {
            callCount++;
            return {repository: {discussion: null}};
        };

        const result = await DiscussionService.manageDiscussion({
            action           : 'update_body',
            discussion_number: 999999,
            body             : 'Body for a missing discussion'
        });

        expect(result.error).toBe('Not Found');
        expect(result.code).toBe('NOT_FOUND');
        expect(callCount).toBe(1);
    });

    test('maps typed GraphQL NOT_FOUND to NOT_FOUND for update_body (#1624)', async () => {
        const notFoundError = new Error('Could not resolve to a Discussion');

        notFoundError.graphqlErrors = [{
            type   : 'NOT_FOUND',
            message: 'Could not resolve to a Discussion'
        }];

        let callCount = 0;

        GraphqlService.query = async () => {
            callCount++;
            throw notFoundError;
        };

        const result = await DiscussionService.manageDiscussion({
            action           : 'update_body',
            discussion_number: 999999,
            body             : 'Updated body'
        });

        expect(result.code).toBe('NOT_FOUND');
        expect(callCount).toBe(1);
    });

    test('propagates GraphQL error shape on auth/API failure', async () => {
        let callCount = 0;
        GraphqlService.query = async () => {
            callCount++;
            if (callCount === 1) {
                return {repository: {discussion: {id: 'D_kwDODSospM4AmbhL'}}};
            }
            // updateDiscussion on a non-owned discussion → GitHub permission error
            throw new Error('Resource not accessible by integration');
        };

        const result = await DiscussionService.manageDiscussion({
            action           : 'update_body',
            discussion_number: 10137,
            body             : 'Will fail on the mutation'
        });

        expect(result.error).toBe('GraphQL API request failed');
        expect(result.code).toBe('GRAPHQL_API_ERROR');
        expect(result.message).toContain('not accessible');
    });

    test.describe('close action', () => {
        const DISCUSSION_NODE_ID = 'D_kwDODSospM4AmXzO';
        const DISCUSSION_URL     = 'https://github.com/neomjs/neo/discussions/11314';

        /**
         * Builds a GraphqlService.query stub: call 1 answers the close-target lookup, call 2 the
         * closeDiscussion mutation. Every call is recorded so a test can prove a mutation never ran.
         */
        function stubClose({author = 'neo-opus-ada', viewer = 'neo-opus-ada', closed = false, stateReason = null} = {}) {
            const calls = [];

            GraphqlService.query = async (query, variables) => {
                calls.push({query, variables});

                if (calls.length === 1) {
                    expect(query).toContain('GetDiscussionCloseTarget');
                    expect(variables.number).toBe(11314);
                    return {
                        viewer    : {login: viewer},
                        repository: {discussion: {id: DISCUSSION_NODE_ID, url: DISCUSSION_URL, closed, stateReason, author: {login: author}}}
                    };
                }

                if (calls.length === 2) {
                    expect(query).toContain('CloseDiscussion');
                    return {
                        closeDiscussion: {
                            discussion: {id: DISCUSSION_NODE_ID, url: DISCUSSION_URL, closed: true, stateReason: variables.reason}
                        }
                    };
                }

                throw new Error(`Unexpected additional GraphqlService.query call: ${calls.length}`);
            };

            return calls;
        }

        test('the author closes with the given reason', async () => {
            const calls  = stubClose(),
                  result = await DiscussionService.manageDiscussion({action: 'close', discussion_number: 11314, reason: 'RESOLVED'});

            expect(result).toEqual({discussionId: DISCUSSION_NODE_ID, url: DISCUSSION_URL, closed: true, stateReason: 'RESOLVED'});
            expect(calls).toHaveLength(2);
            expect(calls[1].variables).toEqual({discussionId: DISCUSSION_NODE_ID, reason: 'RESOLVED'});
        });

        test('the author check ignores login case', async () => {
            const calls  = stubClose({author: 'Neo-Opus-Ada'}),
                  result = await DiscussionService.manageDiscussion({action: 'close', discussion_number: 11314, reason: 'OUTDATED'});

            expect(result.stateReason).toBe('OUTDATED');
            expect(calls).toHaveLength(2);
        });

        test('a non-author is refused with FOREIGN_CLOSE_FORBIDDEN and nothing is closed', async () => {
            const calls  = stubClose({author: 'neo-opus-vega'}),
                  result = await DiscussionService.manageDiscussion({action: 'close', discussion_number: 11314, reason: 'RESOLVED'});

            expect(result.code).toBe('FOREIGN_CLOSE_FORBIDDEN');
            expect(result.author).toBe('neo-opus-vega');
            expect(result.viewerLogin).toBe('neo-opus-ada');
            expect(calls).toHaveLength(1);
        });

        test('a blank acknowledgedForeignClose does not lift the refusal', async () => {
            const calls  = stubClose({author: 'neo-opus-vega'}),
                  result = await DiscussionService.manageDiscussion({
                      action                  : 'close',
                      discussion_number       : 11314,
                      reason                  : 'RESOLVED',
                      acknowledgedForeignClose: '   '
                  });

            expect(result.code).toBe('FOREIGN_CLOSE_FORBIDDEN');
            expect(calls).toHaveLength(1);
        });

        test('a stated acknowledgedForeignClose closes a foreign discussion and echoes the reason', async () => {
            const calls  = stubClose({author: 'neo-opus-vega'}),
                  result = await DiscussionService.manageDiscussion({
                      action                  : 'close',
                      discussion_number       : 11314,
                      reason                  : 'RESOLVED',
                      acknowledgedForeignClose: '  author asked on the thread  '
                  });

            expect(result).toEqual({
                discussionId            : DISCUSSION_NODE_ID,
                url                     : DISCUSSION_URL,
                closed                  : true,
                stateReason             : 'RESOLVED',
                acknowledgedForeignClose: 'author asked on the thread'
            });
            expect(calls).toHaveLength(2);
        });

        test('an already-closed discussion returns its state without mutating', async () => {
            const calls  = stubClose({author: 'neo-opus-vega', closed: true, stateReason: 'OUTDATED'}),
                  result = await DiscussionService.manageDiscussion({action: 'close', discussion_number: 11314, reason: 'RESOLVED'});

            expect(result).toEqual({
                discussionId : DISCUSSION_NODE_ID,
                url          : DISCUSSION_URL,
                closed       : true,
                stateReason  : 'OUTDATED',
                alreadyClosed: true
            });
            expect(calls).toHaveLength(1);
        });

        test('a missing reason is refused before any GraphQL call', async () => {
            const calls  = stubClose(),
                  result = await DiscussionService.manageDiscussion({action: 'close', discussion_number: 11314});

            expect(result.code).toBe('MISSING_ARGUMENTS');
            expect(calls).toHaveLength(0);
        });

        test('an unknown reason is refused before any GraphQL call', async () => {
            const calls  = stubClose(),
                  result = await DiscussionService.manageDiscussion({action: 'close', discussion_number: 11314, reason: 'resolved'});

            expect(result.code).toBe('INVALID_ARGUMENTS');
            expect(calls).toHaveLength(0);
        });

        test('a missing discussion returns NOT_FOUND', async () => {
            GraphqlService.query = async () => ({viewer: {login: 'neo-opus-ada'}, repository: {discussion: null}});

            const result = await DiscussionService.manageDiscussion({action: 'close', discussion_number: 999999, reason: 'RESOLVED'});

            expect(result.code).toBe('NOT_FOUND');
        });

        test('maps typed GraphQL NOT_FOUND to NOT_FOUND when closing (#1624)', async () => {
            const notFoundError = new Error('Could not resolve to a Discussion');

            notFoundError.graphqlErrors = [{
                type   : 'NOT_FOUND',
                message: 'Could not resolve to a Discussion'
            }];

            let callCount = 0;

            GraphqlService.query = async () => {
                callCount++;
                throw notFoundError;
            };

            const result = await DiscussionService.manageDiscussion({
                action           : 'close',
                discussion_number: 999999,
                reason           : 'RESOLVED'
            });

            expect(result.code).toBe('NOT_FOUND');
            expect(callCount).toBe(1);
        });
    });

    test.describe('graduation-time read-only lifecycle check', () => {
        const DISCUSSION_NODE_ID = 'D_kwDODSospM4Grad01';
        const DISCUSSION_URL     = 'https://github.com/neomjs/neo/discussions/19010';
        const COMMENT_ID         = 'DC_kwDODSospM4GradC1';

        test('manageDiscussion update_body emits read-only lifecycleWarning when recording graduation on an open Discussion', async () => {
            const queries = [];

            GraphqlService.query = async (query) => {
                queries.push(query);
                if (queries.length === 1) {
                    expect(query).toContain('closed');
                    return {repository: {discussion: {id: DISCUSSION_NODE_ID, closed: false}}};
                }
                if (queries.length === 2) {
                    return {
                        updateDiscussion: {
                            discussion: {
                                id       : DISCUSSION_NODE_ID,
                                url      : DISCUSSION_URL,
                                updatedAt: '2027-01-02T12:00:00Z',
                                closed   : false
                            }
                        }
                    };
                }
                throw new Error('Unexpected extra GraphQL mutation');
            };

            const result = await DiscussionService.manageDiscussion({
                action           : 'update_body',
                discussion_number: 19010,
                body             : '[GRADUATED_TO_TICKET: #500]\nAll scope graduated.'
            });

            expect(queries).toHaveLength(2);
            expect(result.lifecycleWarning).toMatchObject({
                code           : 'GRADUATED_DISCUSSION_STILL_OPEN',
                graduationScope: 'whole',
                reasons        : []
            });
            expect(result.lifecycleWarning.recommendedAction).toContain("action: 'close'");
        });

        test('manageDiscussion update_body distinguishes partial graduation cues in lifecycleWarning', async () => {
            let callCount = 0;

            GraphqlService.query = async () => {
                callCount++;
                if (callCount === 1) {
                    return {repository: {discussion: {id: DISCUSSION_NODE_ID, closed: false}}};
                }
                return {
                    updateDiscussion: {
                        discussion: {
                            id       : DISCUSSION_NODE_ID,
                            url      : DISCUSSION_URL,
                            updatedAt: '2027-01-02T12:00:00Z',
                            closed   : false
                        }
                    }
                };
            };

            const result = await DiscussionService.manageDiscussion({
                action           : 'update_body',
                discussion_number: 19010,
                body             : '`[GRADUATED_TO_TICKET: #1562]` for track 1. Tracks 2 and 3 keep this Discussion open.'
            });

            expect(result.lifecycleWarning).toMatchObject({
                code           : 'GRADUATED_DISCUSSION_STILL_OPEN',
                graduationScope: 'partial'
            });
            expect(result.lifecycleWarning.reasons).toEqual(expect.arrayContaining([
                'graduation-line:partial-qualifier',
                'body:remaining-scope-statement'
            ]));
        });

        test('manageDiscussion update_body omits lifecycleWarning when Discussion is closed or marker is prose-only', async () => {
            for (const scenario of [
                {closed: true,  body: '[GRADUATED_TO_TICKET: #500]'},
                {closed: false, body: 'This Discussion graduates once it emits `[GRADUATED_TO_TICKET]`.'}
            ]) {
                let callCount = 0;
                GraphqlService.query = async () => {
                    callCount++;
                    if (callCount === 1) {
                        return {repository: {discussion: {id: DISCUSSION_NODE_ID, closed: scenario.closed}}};
                    }
                    return {
                        updateDiscussion: {
                            discussion: {
                                id       : DISCUSSION_NODE_ID,
                                url      : DISCUSSION_URL,
                                updatedAt: '2027-01-02T12:00:00Z',
                                closed   : scenario.closed
                            }
                        }
                    };
                };

                const result = await DiscussionService.manageDiscussion({
                    action           : 'update_body',
                    discussion_number: 19010,
                    body             : scenario.body
                });

                expect(result.lifecycleWarning).toBeUndefined();
            }
        });

        test('manageDiscussionComment create and update emit read-only lifecycleWarning when recording graduation on an open Discussion', async () => {
            let createCalls = 0;
            GraphqlService.query = async (query) => {
                createCalls++;
                if (createCalls === 1) {
                    expect(query).toContain('closed');
                    return {repository: {discussion: {id: DISCUSSION_NODE_ID, closed: false, comments: {totalCount: 2}}}};
                }
                return {
                    addDiscussionComment: {
                        comment: {
                            id       : COMMENT_ID,
                            url      : `${DISCUSSION_URL}#discussioncomment-1`,
                            createdAt: '2027-01-02T12:01:00Z'
                        }
                    }
                };
            };

            const created = await DiscussionService.manageDiscussionComment({
                action           : 'create',
                discussion_number: 19010,
                body             : '[GRADUATED_TO_TICKET: #500]'
            });

            expect(createCalls).toBe(2);
            expect(created.lifecycleWarning).toMatchObject({
                code           : 'GRADUATED_DISCUSSION_STILL_OPEN',
                graduationScope: 'whole'
            });

            let updateCalls = 0;
            GraphqlService.query = async (query) => {
                updateCalls++;
                if (updateCalls === 1) {
                    expect(query).toContain('closed');
                    return {
                        node: {
                            id        : COMMENT_ID,
                            discussion: {number: 19010, closed: false, repository: {nameWithOwner: 'neomjs/neo'}}
                        }
                    };
                }
                return {
                    updateDiscussionComment: {
                        comment: {
                            id        : COMMENT_ID,
                            url       : `${DISCUSSION_URL}#discussioncomment-1`,
                            updatedAt : '2027-01-02T12:02:00Z',
                            discussion: {number: 19010, closed: false}
                        }
                    }
                };
            };

            const updated = await DiscussionService.manageDiscussionComment({
                action    : 'update',
                comment_id: COMMENT_ID,
                body      : '[GRADUATED_TO_TICKET: #500]'
            });

            expect(updateCalls).toBe(2);
            expect(updated.lifecycleWarning).toMatchObject({
                code           : 'GRADUATED_DISCUSSION_STILL_OPEN',
                graduationScope: 'whole'
            });
        });
    });
});
