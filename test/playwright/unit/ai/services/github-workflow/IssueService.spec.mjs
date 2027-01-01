import {setup} from '../../../../setup.mjs';

const appName = 'IssueServiceTest';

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
import {createHash}    from 'node:crypto';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';

test.describe('Neo.ai.services.github-workflow.IssueService — listIssues projections (#12706)', () => {
    let IssueService;
    let GraphqlService;
    let originalQuery;

    test.beforeAll(async () => {
        GraphqlService = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        IssueService   = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        originalQuery = GraphqlService.query.bind(GraphqlService);
    });

    test.afterEach(() => {
        GraphqlService.query = originalQuery;
    });

    function installIssueListStub(capture = {}) {
        GraphqlService.query = async (query, variables) => {
            capture.query     = query;
            capture.variables = variables;

            return {
                repository: {
                    issues: {
                        nodes: [{
                            number   : 12706,
                            title    : 'Add lean projection to GitHub Workflow issue lists',
                            body     : 'Long ticket body that title scans should not return.',
                            state    : 'OPEN',
                            createdAt: '2026-06-08T00:00:00Z',
                            updatedAt: '2026-06-08T01:00:00Z',
                            url      : 'https://github.com/neomjs/neo/issues/12706',
                            author   : {login: 'neo-gpt'},
                            labels   : {nodes: [{name: 'ai'}, {name: 'model-experience'}]},
                            assignees: {nodes: [{login: 'neo-gpt'}]}
                        }, {
                            number   : 12705,
                            title    : 'Path-scope docs-only CI',
                            body     : 'Filtered body',
                            state    : 'OPEN',
                            createdAt: '2026-06-08T00:10:00Z',
                            updatedAt: '2026-06-08T01:10:00Z',
                            url      : 'https://github.com/neomjs/neo/issues/12705',
                            author   : {login: 'neo-opus-vega'},
                            labels   : {nodes: [{name: 'ci'}]},
                            assignees: {nodes: []}
                        }]
                    }
                }
            };
        };
    }

    test('keeps full projection as the default body-bearing response', async () => {
        const capture = {};
        installIssueListStub(capture);

        const result = await IssueService.listIssues({limit: 10, state: 'open'});

        expect(capture.variables).toMatchObject({
            limit : 10,
            states: ['OPEN']
        });
        expect(result.count).toBe(2);
        expect(result.issues[0]).toMatchObject({
            body     : 'Long ticket body that title scans should not return.',
            createdAt: '2026-06-08T00:00:00Z',
            updatedAt: '2026-06-08T01:00:00Z',
            labels   : [{name: 'ai'}, {name: 'model-experience'}],
            assignees: [{login: 'neo-gpt'}]
        });
    });

    test('summary projection omits body after label and assignee filters', async () => {
        installIssueListStub();

        const result = await IssueService.listIssues({
            assignee  : 'neo-gpt',
            labels    : 'ai, model-experience',
            projection: 'summary'
        });

        expect(result.count).toBe(1);
        expect(result.issues[0]).toEqual({
            number   : 12706,
            title    : 'Add lean projection to GitHub Workflow issue lists',
            state    : 'OPEN',
            url      : 'https://github.com/neomjs/neo/issues/12706',
            labels   : [{name: 'ai'}, {name: 'model-experience'}],
            assignees: [{login: 'neo-gpt'}],
            author   : {login: 'neo-gpt'},
            createdAt: '2026-06-08T00:00:00Z',
            updatedAt: '2026-06-08T01:00:00Z'
        });
        expect(result.issues[0]).not.toHaveProperty('body');
    });

    test('title_only projection returns the compact title-scan shape', async () => {
        installIssueListStub();

        const result = await IssueService.listIssues({projection: 'title_only'});

        expect(result.issues[0]).toEqual({
            number   : 12706,
            title    : 'Add lean projection to GitHub Workflow issue lists',
            state    : 'OPEN',
            url      : 'https://github.com/neomjs/neo/issues/12706',
            labels   : [{name: 'ai'}, {name: 'model-experience'}],
            assignees: [{login: 'neo-gpt'}]
        });
        expect(result.issues[0]).not.toHaveProperty('body');
        expect(result.issues[0]).not.toHaveProperty('createdAt');
    });

    test('invalid projection is rejected before GraphQL is called', async () => {
        let called = false;
        GraphqlService.query = async () => {
            called = true;
        };

        const result = await IssueService.listIssues({projection: 'fields'});

        expect(called).toBe(false);
        expect(result).toMatchObject({
            code : 'INVALID_PROJECTION',
            error: 'Bad Request'
        });
    });

    test('the assignee filter is applied SERVER-side — limit bounds matches, not rows searched', async () => {
        const capture = {};
        installIssueListStub(capture);

        await IssueService.listIssues({limit: 30, state: 'open', assignee: 'neo-fable'});

        // Filtering client-side searched only the page it happened to fetch: `limit` bounded the ROWS
        // READ, not the MATCHES RETURNED, so an assignee query answered from the 30 most-recently-updated
        // issues and silently dropped the rest — 1 of 9 against live GitHub.
        expect(capture.variables.assignee).toBe('neo-fable');
        expect(capture.query).toContain('filterBy: {assignee: $assignee}');
    });

    test('an unfiltered list OMITS filterBy + the assignee variable — the live-read-path contract (#15603)', async () => {
        const capture = {};
        installIssueListStub(capture);

        const result = await IssueService.listIssues({limit: 10, state: 'open'});

        // Measured live 2026-07-22: `filterBy: {assignee: null}` is served from a stale,
        // hours-lagged read path — a controlled assignment stayed invisible on the unfiltered first
        // page 10+ minutes (1.5h+ in the original incident) while the connection without `filterBy`
        // returned the live page. The old null pass-through was complete but stale; the unfiltered
        // call must omit the argument AND the variable (GraphQL rejects unused declarations).
        expect(capture.query).not.toContain('filterBy');
        expect(capture.query).not.toContain('$assignee');
        expect(capture.variables).not.toHaveProperty('assignee');
        expect(result.count).toBe(2);
    });

    test('sort: created emits the CREATED_AT order field — the freshness-sweep evidence contract (#15603)', async () => {
        const capture = {};
        installIssueListStub(capture);

        const result = await IssueService.listIssues({limit: 10, state: 'open', sort: 'created'});

        // Measured live 2026-07-22: an updated-descending page buries an untouched fresh
        // filing below older issues with mere recent activity (4 of the latest-20 filings
        // displaced). The duplicate sweep's evidence bar is creation order; the default stays
        // UPDATED_AT, so the created path must build its query per call.
        expect(capture.query).toContain('orderBy: {field: CREATED_AT, direction: DESC}');
        expect(capture.query).not.toContain('filterBy');
        expect(capture.variables).not.toHaveProperty('assignee');
        expect(result.count).toBe(2);
    });

    test('the default sort keeps UPDATED_AT and invalid sort values fail closed', async () => {
        const capture = {};
        installIssueListStub(capture);

        await IssueService.listIssues({limit: 10, state: 'open'});
        expect(capture.query).toContain('orderBy: {field: UPDATED_AT, direction: DESC}');

        const result = await IssueService.listIssues({sort: 'size'});

        expect(result).toMatchObject({
            code : 'INVALID_SORT',
            error: 'Bad Request'
        });
    });

    test('labels are NOT delegated to GitHub — its label filter is ANY-of, and this surface promises ALL-of', async () => {
        const capture = {};
        installIssueListStub(capture);

        const result = await IssueService.listIssues({limit: 30, state: 'open', labels: 'ai, model-experience'});

        // Measured live against neomjs/neo open issues: filterBy:{labels:['ai']} -> 198,
        // ['architecture'] -> 111, ['ai','architecture'] -> 201. A combined count EXCEEDING both
        // operands is a union, so GitHub's filter is OR. Sending labels there would quietly widen
        // ALL-of into ANY-of and return MORE issues than asked — a caller reading a longer list has
        // no signal that the predicate changed under them.
        expect(capture.variables.labels).toBeUndefined();
        expect(capture.query).not.toContain('$labels');

        // Only the stub row carrying BOTH labels survives; the ci-only row does not.
        expect(result.count).toBe(1);
        expect(result.issues[0].number).toBe(12706);
    });

    test('the server\'s matches are returned verbatim — no client-side pass may drop one', async () => {
        // The stub returns one row assigned to neo-gpt and one assigned to nobody. A surviving
        // client-side filter would drop the unassigned row; the server already decided the match set.
        const capture = {};
        installIssueListStub(capture);

        const result = await IssueService.listIssues({limit: 10, state: 'open', assignee: 'neo-gpt'});

        expect(result.count).toBe(2);
        expect(result.issues.map(issue => issue.number)).toEqual([12706, 12705]);
    });

    test('a bounded answer SAYS it is bounded — count vs totalCount vs truncated', async () => {
        GraphqlService.query = async () => ({
            repository: {
                issues: {
                    totalCount: 9,
                    pageInfo  : {hasNextPage: true, endCursor: 'cursor-abc'},
                    nodes     : [{
                        number   : 1,
                        title    : 'one',
                        state    : 'OPEN',
                        createdAt: '2026-07-16T00:00:00Z',
                        updatedAt: '2026-07-16T00:00:00Z',
                        url      : 'https://github.com/neomjs/neo/issues/1',
                        author   : {login: 'neo-fable'},
                        labels   : {nodes: []},
                        assignees: {nodes: [{login: 'neo-fable'}]}
                    }]
                }
            }
        });

        const result = await IssueService.listIssues({limit: 1, state: 'open', assignee: 'neo-fable'});

        // A caller reading `count: 1` had no way to learn there were 9 — which is how this surface
        // convinced a booting session it had no carried assignments. `hasNextPage` was already selected
        // and thrown away, so the truncation was knowable and simply never reported.
        expect(result.count).toBe(1);
        // No client-side filter is active, so this number does describe the caller's query.
        expect(result.totalCount).toBe(9);
        expect(result.truncated).toBe(true);
        expect(result.endCursor).toBe('cursor-abc');
    });

    test('a COMPLETE answer says so — truncated false, no cursor', async () => {
        const capture = {};
        installIssueListStub(capture);

        const result = await IssueService.listIssues({limit: 10, state: 'open'});

        expect(result.truncated).toBe(false);
        expect(result.endCursor).toBeNull();
    });

    test('a combined assignee+label answer admits it cannot count — a wrong number beats no number only for the liar', async () => {
        // The defect this witnesses: `totalCount` is a fact about the SERVER-filtered connection. With
        // labels filtered client-side it counts the assignee-only query while `count` counts the
        // label-filtered rows, so the response reported the match count of a query the caller never
        // made and carried nothing that could reveal the substitution. GitHub's label filter is OR, so
        // the fix cannot be to delegate the filter; it is to stop reporting a number that answers a
        // different question. `truncated` survives because it stays true: more server-filtered pages
        // genuinely may hold more label matches.
        const capture = {};
        GraphqlService.query = async (query, variables) => {
            capture.variables = variables;

            return {
                repository: {
                    issues: {
                        totalCount: 3,
                        pageInfo  : {hasNextPage: true, endCursor: 'cursor-combined'},
                        nodes     : [{
                            number   : 15220,
                            title    : 'one match of three',
                            state    : 'OPEN',
                            createdAt: '2026-07-16T00:00:00Z',
                            updatedAt: '2026-07-16T00:00:00Z',
                            url      : 'https://github.com/neomjs/neo/issues/15220',
                            author   : {login: 'neo-fable'},
                            labels   : {nodes: [{name: 'ai'}, {name: 'model-experience'}]},
                            assignees: {nodes: [{login: 'neo-fable'}]}
                        }]
                    }
                }
            }
        };

        const result = await IssueService.listIssues({
            limit   : 1,
            state   : 'open',
            assignee: 'neo-fable',
            labels  : 'ai,model-experience'
        });

        expect(capture.variables.assignee).toBe('neo-fable');

        expect(result.count).toBe(1);
        // NOT 3. That 3 counts assigned issues regardless of label — a different question.
        expect(result.totalCount).toBeNull();
        expect(result.truncated).toBe(true);
        expect(result.endCursor).toBe('cursor-combined');
    });

    test('the advertised continuation works — a returned endCursor is accepted back as cursor', async () => {
        // The response promised `endCursor` was "the cursor for the next page" while the tool surface
        // declared no cursor input, so an MCP caller could read the continuation and had nowhere to put it.
        const capture = {};
        installIssueListStub(capture);

        await IssueService.listIssues({limit: 10, state: 'open', cursor: 'cursor-combined'});

        expect(capture.variables.cursor).toBe('cursor-combined');
    });
});

/**
 * @summary Contract coverage for `IssueService.manageIssueComment` enriched return shape.
 *
 * Previously, `createComment` returned only `{message}` — callers had no access to the
 * canonical comment identifier (GitHub global node ID), URL, or creation timestamp. The missing
 * identifier blocked the A2A propagation pattern: review-posts couldn't be
 * referenced by the author for selective-fetch via `get_conversation({comment_id: ...})`.
 *
 * `updateComment` already returned `{message, commentId, url, updatedAt}` — this spec locks in the
 * symmetric create-path contract: `{message, commentId, url, createdAt}`. Backward-compatible
 * extension (existing consumers reading only `message` continue to work).
 *
 * Tests exercise the GraphQL response parsing path; the actual GitHub API call is mocked via the
 * established `GraphqlService.query` monkey-patch pattern.
 *
 * @see Neo.ai.services.github-workflow.IssueService#createComment
 * @see Neo.ai.services.github-workflow.IssueService#updateComment
 */
test.describe('Neo.ai.services.github-workflow.IssueService — manageIssueComment (#10272)', () => {
    let IssueService;
    let GraphqlService;
    let originalQuery;

    test.beforeAll(async () => {
        GraphqlService = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        IssueService   = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        originalQuery = GraphqlService.query.bind(GraphqlService);
    });

    test.afterAll(() => {
        GraphqlService.query = originalQuery;
    });

    test.describe('create action', () => {
        test('returns {message, commentId, url, createdAt} on successful issue-comment creation', async () => {
            const ISSUE_NODE_ID   = 'I_kwDOABcD1234567890';
            const NEW_COMMENT_ID  = 'IC_kwDOABcD_newcomment_9876';
            const NEW_COMMENT_URL = 'https://github.com/neomjs/neo/issues/10272#issuecomment-4309098042';
            const NEW_COMMENT_TS  = '2026-04-24T01:48:14Z';

            let callCount = 0;

            GraphqlService.query = async (query, variables) => {
                callCount++;
                if (callCount === 1) {
                    // Issue ID lookup
                    return {repository: {issue: {id: ISSUE_NODE_ID}}};
                }
                if (callCount === 2) {
                    // ADD_COMMENT mutation — matches the shape IssueService.createComment consumes
                    expect(variables).toMatchObject({
                        subjectId: ISSUE_NODE_ID,
                        body     : 'Test comment body'
                    });
                    return {
                        addComment: {
                            commentEdge: {
                                node: {
                                    id       : NEW_COMMENT_ID,
                                    url      : NEW_COMMENT_URL,
                                    createdAt: NEW_COMMENT_TS
                                }
                            }
                        }
                    };
                }
                throw new Error(`Unexpected additional GraphqlService.query call: ${callCount}`);
            };

            const result = await IssueService.manageIssueComment({
                issue_number: 10272,
                body        : 'Test comment body',
                action      : 'create'
            });

            expect(result).toEqual({
                message  : 'Successfully created comment on issue #10272',
                commentId: NEW_COMMENT_ID,
                url      : NEW_COMMENT_URL,
                createdAt: NEW_COMMENT_TS
            });

            expect(callCount).toBe(2);
        });

        test('returns {message, commentId, url, createdAt} on successful PR-comment creation', async () => {
            // PR path diverges only in the ID lookup (GET_PULL_REQUEST_ID vs GET_ISSUE_ID);
            // the ADD_COMMENT mutation is shared. Asserting the PR path explicitly prevents
            // regression on the divergent-lookup branch of createComment.
            const PR_NODE_ID      = 'PR_kwDOABcD1234567890';
            const NEW_COMMENT_ID  = 'IC_kwDOABcD_prcomment_5432';
            const NEW_COMMENT_URL = 'https://github.com/neomjs/neo/pull/10268#issuecomment-4309099999';
            const NEW_COMMENT_TS  = '2026-04-24T01:55:00Z';

            let callCount = 0;

            GraphqlService.query = async (query, variables) => {
                callCount++;
                if (callCount === 1) {
                    return {repository: {pullRequest: {id: PR_NODE_ID}}};
                }
                if (callCount === 2) {
                    expect(variables).toMatchObject({
                        subjectId: PR_NODE_ID,
                        body     : 'PR review comment body'
                    });
                    return {
                        addComment: {
                            commentEdge: {
                                node: {
                                    id       : NEW_COMMENT_ID,
                                    url      : NEW_COMMENT_URL,
                                    createdAt: NEW_COMMENT_TS
                                }
                            }
                        }
                    };
                }
                throw new Error(`Unexpected additional GraphqlService.query call: ${callCount}`);
            };

            const result = await IssueService.manageIssueComment({
                pr_number: 10268,
                body     : 'PR review comment body',
                action   : 'create'
            });

            expect(result).toEqual({
                message  : 'Successfully created comment on PR #10268',
                commentId: NEW_COMMENT_ID,
                url      : NEW_COMMENT_URL,
                createdAt: NEW_COMMENT_TS
            });
        });

        test('rejects ambiguous subject (both issue_number and pr_number)', async () => {
            // Input validation guard — must fail-fast before any GraphqlService.query is called.
            let callCount = 0;
            GraphqlService.query = async () => { callCount++; return null; };

            const result = await IssueService.manageIssueComment({
                issue_number: 10272,
                pr_number   : 10268,
                body        : 'Ambiguous',
                action      : 'create'
            });

            expect(result.error).toBe('Bad Request');
            expect(result.code).toBe('INVALID_ARGUMENTS');
            expect(callCount).toBe(0);
        });

        test('propagates GraphQL error shape on API failure', async () => {
            GraphqlService.query = async () => {
                throw new Error('GitHub API rate limit exceeded');
            };

            const result = await IssueService.manageIssueComment({
                issue_number: 10272,
                body        : 'Will fail',
                action      : 'create'
            });

            expect(result.error).toBe('GraphQL API request failed');
            expect(result.code).toBe('GRAPHQL_API_ERROR');
            expect(result.message).toContain('rate limit');
        });

        test('refuses issue-comment creation with COMMENT_CAP_EXCEEDED when comments.totalCount >= 25 (#1325)', async () => {
            let callCount = 0;

            GraphqlService.query = async (query) => {
                callCount++;
                expect(query).toContain('comments');
                expect(query).toContain('totalCount');
                return {
                    repository: {
                        issue: {
                            id      : 'I_kwDOABcD1234567890',
                            comments: {totalCount: 25}
                        }
                    }
                };
            };

            const result = await IssueService.manageIssueComment({
                issue_number: 10272,
                body        : 'Comment #26 that would exceed the 25-comment ceiling',
                action      : 'create'
            });

            expect(result).toMatchObject({
                error       : 'Comment Cap Exceeded',
                code        : 'COMMENT_CAP_EXCEEDED',
                commentCount: 25,
                maxComments : 25
            });
            expect(result.message).toContain('Issue #10272 already has 25 comments (hard ceiling: 25)');
            expect(callCount).toBe(1);
        });

        test('refuses PR-comment creation with COMMENT_CAP_EXCEEDED when comments.totalCount >= 25 (#1325)', async () => {
            let callCount = 0;

            GraphqlService.query = async (query) => {
                callCount++;
                expect(query).toContain('comments');
                expect(query).toContain('totalCount');
                return {
                    repository: {
                        pullRequest: {
                            id      : 'PR_kwDOABcD1234567890',
                            comments: {totalCount: 70}
                        }
                    }
                };
            };

            const result = await IssueService.manageIssueComment({
                pr_number: 10268,
                body     : 'Comment #71 on an overloaded PR thread',
                action   : 'create'
            });

            expect(result).toMatchObject({
                error       : 'Comment Cap Exceeded',
                code        : 'COMMENT_CAP_EXCEEDED',
                commentCount: 70,
                maxComments : 25
            });
            expect(result.message).toContain('Pull request #10268 already has 70 comments (hard ceiling: 25)');
            expect(callCount).toBe(1);
        });

        test('admits comment creation at the 24-comment boundary (#1325)', async () => {
            let callCount = 0;

            GraphqlService.query = async () => {
                callCount++;
                if (callCount === 1) {
                    return {
                        repository: {
                            issue: {
                                id      : 'I_kwDOABcD_boundary24',
                                comments: {totalCount: 24}
                            }
                        }
                    };
                }
                return {
                    addComment: {
                        commentEdge: {
                            node: {
                                id       : 'IC_25th',
                                url      : 'https://github.com/neomjs/neo/issues/10272#issuecomment-25',
                                createdAt: '2026-10-28T00:00:00Z'
                            }
                        }
                    }
                };
            };

            const result = await IssueService.manageIssueComment({
                issue_number: 10272,
                body        : '25th comment (index 24 -> 25)',
                action      : 'create'
            });

            expect(result.commentId).toBe('IC_25th');
            expect(callCount).toBe(2);
        });
    });

    test.describe('update action (existing contract — regression lock)', () => {
        test('returns {message, commentId, url, updatedAt} — unchanged by create-path enrichment', async () => {
            // Update path was already enriched before the create-path work; this test pins the existing contract
            // so the create-path enrichment doesn't accidentally drift it. Symmetry matters.
            const COMMENT_ID  = 'IC_kwDOABcD_existing_1234';
            const COMMENT_URL = 'https://github.com/neomjs/neo/issues/10272#issuecomment-4309098042';
            const UPDATED_TS  = '2026-04-24T02:15:33Z';

            let callCount = 0;

            GraphqlService.query = async (query, variables) => {
                callCount++;
                expect(variables.commentId).toBe(COMMENT_ID);

                if (callCount === 1) {
                    return {
                        node: {
                            id         : COMMENT_ID,
                            issue      : {number: 10272, repository: {nameWithOwner: 'neomjs/neo'}},
                            pullRequest: null
                        }
                    }
                }

                return {
                    updateIssueComment: {
                        issueComment: {
                            id       : COMMENT_ID,
                            url      : COMMENT_URL,
                            updatedAt: UPDATED_TS
                        }
                    }
                };
            };

            const result = await IssueService.manageIssueComment({
                comment_id: COMMENT_ID,
                body      : 'Updated body',
                action    : 'update'
            });

            expect(result).toEqual({
                message  : `Successfully updated comment ${COMMENT_ID}`,
                commentId: COMMENT_ID,
                url      : COMMENT_URL,
                updatedAt: UPDATED_TS
            });
            expect(callCount).toBe(2);
        });

        test('an explicit wrong repository refuses before the update mutation', async () => {
            const COMMENT_ID = 'IC_kwDOABcD_other_repo';
            let   callCount  = 0;

            GraphqlService.query = async () => {
                callCount++;
                return {
                    node: {
                        id         : COMMENT_ID,
                        issue      : {number: 10272, repository: {nameWithOwner: 'neomjs/neo'}},
                        pullRequest: null
                    }
                }
            };

            const result = await IssueService.manageIssueComment({
                repo        : 'devindex',
                issue_number: 10272,
                comment_id  : COMMENT_ID,
                body        : 'Must not cross repositories',
                action      : 'update'
            });

            expect(result).toMatchObject({
                code        : 'REPOSITORY_TARGET_MISMATCH',
                actualRepo  : 'neomjs/neo',
                selectedRepo: 'neomjs/devindex'
            });
            expect(callCount).toBe(1);
        });

        test('rejects missing comment_id on update', async () => {
            let callCount = 0;
            GraphqlService.query = async () => { callCount++; return null; };

            const result = await IssueService.manageIssueComment({
                body  : 'No comment id',
                action: 'update'
            });

            expect(result.error).toBe('Bad Request');
            expect(result.code).toBe('MISSING_ARGUMENTS');
            expect(callCount).toBe(0);
        });

        test('returns COMMENT_NOT_FOUND when comment lookup throws typed NOT_FOUND (#1624)', async () => {
            const notFoundError = new Error('Could not resolve to an IssueComment');

            notFoundError.graphqlErrors = [{
                type   : 'NOT_FOUND',
                message: 'Could not resolve to an IssueComment'
            }];

            let callCount = 0;

            GraphqlService.query = async () => {
                callCount++;
                throw notFoundError;
            };

            const result = await IssueService.manageIssueComment({
                comment_id: 'IC_missing',
                body      : 'Updated body',
                action    : 'update'
            });

            expect(callCount).toBe(1);
            expect(result.code).toBe('COMMENT_NOT_FOUND');
        });
    });

    test.describe('dispatcher validation', () => {
        test('rejects invalid action (must be create or update)', async () => {
            let callCount = 0;
            GraphqlService.query = async () => { callCount++; return null; };

            const result = await IssueService.manageIssueComment({
                issue_number: 10272,
                body        : 'Ignored',
                action      : 'delete'  // not a supported action
            });

            expect(result.error).toBe('Bad Request');
            expect(result.code).toBe('INVALID_ARGUMENTS');
            expect(callCount).toBe(0);
        });
    });
});

/**
 * @summary Contract coverage for `IssueService.manageIssueLabels` issue-or-PR labelable lookup.
 *
 * `manage_issue_labels` advertises an `issue_number` path parameter that can target either a
 * GitHub Issue or Pull Request. GitHub GraphQL models those as distinct fields, but both implement
 * the `Labelable` interface consumed by `addLabelsToLabelable` / `removeLabelsFromLabelable`.
 * These tests lock the dual lookup so PR labels do not regress to an Issue-only query path.
 *
 * @see Neo.ai.services.github-workflow.IssueService#manageIssueLabels
 */
test.describe('Neo.ai.services.github-workflow.IssueService — manageIssueLabels (#10077)', () => {
    let IssueService;
    let GraphqlService;
    let originalQuery;

    const repoLabels = [
        {id: 'LA_bug', name: 'bug'},
        {id: 'LA_ai',  name: 'ai'}
    ];

    test.beforeAll(async () => {
        GraphqlService = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        IssueService   = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        originalQuery = GraphqlService.query.bind(GraphqlService);
    });

    test.afterAll(() => {
        GraphqlService.query = originalQuery;
    });

    test('adds labels to an Issue using the issue Labelable id', async () => {
        const ISSUE_NODE_ID = 'I_kwDOABcD_issue10077';
        let   callCount     = 0;

        GraphqlService.query = async (query, variables) => {
            callCount++;
            if (callCount === 1) {
                expect(variables.issueNumber).toBe(10077);
                expect(query).toContain('issue(number: $issueNumber)');
                expect(query).not.toContain('pullRequest(number: $issueNumber)');
                return {
                    repository: {
                        issue : {id: ISSUE_NODE_ID},
                        labels: {nodes: repoLabels}
                    }
                };
            }
            if (callCount === 2) {
                expect(variables).toEqual({
                    labelableId: ISSUE_NODE_ID,
                    labelIds   : ['LA_bug', 'LA_ai']
                });
                return {addLabelsToLabelable: {clientMutationId: null}};
            }
            throw new Error(`Unexpected additional GraphqlService.query call: ${callCount}`);
        };

        const result = await IssueService.manageIssueLabels({
            issue_number: 10077,
            action      : 'add',
            labels      : ['bug', 'ai']
        });

        expect(result.message).toContain('Successfully added labels');
        expect(callCount).toBe(2);
    });

    test('adds labels to a Pull Request using the pullRequest Labelable id', async () => {
        const PR_NODE_ID = 'PR_kwDOABcD_pr11695';
        let   callCount  = 0;

        GraphqlService.query = async (query, variables) => {
            callCount++;
            if (callCount === 1) {
                expect(variables.issueNumber).toBe(11695);
                expect(query).toContain('issue(number: $issueNumber)');
                expect(query).not.toContain('pullRequest(number: $issueNumber)');
                throw new Error('GitHub API error: Could not resolve to an Issue with the number of 11695.');
            }
            if (callCount === 2) {
                expect(query).toContain('pullRequest(number: $issueNumber)');
                expect(query).not.toContain('issue(number: $issueNumber)');
                return {
                    repository: {
                        pullRequest: {id: PR_NODE_ID},
                        labels     : {nodes: repoLabels}
                    }
                };
            }
            if (callCount === 3) {
                expect(variables).toEqual({
                    labelableId: PR_NODE_ID,
                    labelIds   : ['LA_ai']
                });
                return {addLabelsToLabelable: {clientMutationId: null}};
            }
            throw new Error(`Unexpected additional GraphqlService.query call: ${callCount}`);
        };

        const result = await IssueService.manageIssueLabels({
            issue_number: 11695,
            action      : 'add',
            labels      : ['ai']
        });

        expect(result.message).toContain('Successfully added labels');
        expect(callCount).toBe(3);
    });

    test('removes labels from a Pull Request using the pullRequest Labelable id', async () => {
        const PR_NODE_ID = 'PR_kwDOABcD_pr11695';
        let   callCount  = 0;

        GraphqlService.query = async (query, variables) => {
            callCount++;
            if (callCount === 1) {
                expect(query).toContain('issue(number: $issueNumber)');
                throw new Error('GitHub API error: Could not resolve to an Issue with the number of 11695.');
            }
            if (callCount === 2) {
                expect(query).toContain('pullRequest(number: $issueNumber)');
                return {
                    repository: {
                        pullRequest: {id: PR_NODE_ID},
                        labels     : {nodes: repoLabels}
                    }
                };
            }
            if (callCount === 3) {
                expect(variables).toEqual({
                    labelableId: PR_NODE_ID,
                    labelIds   : ['LA_bug']
                });
                return {removeLabelsFromLabelable: {clientMutationId: null}};
            }
            throw new Error(`Unexpected additional GraphqlService.query call: ${callCount}`);
        };

        const result = await IssueService.manageIssueLabels({
            issue_number: 11695,
            action      : 'remove',
            labels      : ['bug']
        });

        expect(result.message).toContain('Successfully removed labels');
        expect(callCount).toBe(3);
    });

    test('returns a structured GraphQL error when neither issue nor Pull Request exists', async () => {
        let callCount = 0;

        GraphqlService.query = async query => {
            callCount++;
            if (query.includes('issue(number: $issueNumber)')) {
                throw new Error('GitHub API error: Could not resolve to an Issue with the number of 999999.');
            }
            if (query.includes('pullRequest(number: $issueNumber)')) {
                throw new Error('GitHub API error: Could not resolve to a PullRequest with the number of 999999.');
            }
            throw new Error(`Unexpected query: ${query}`);
        };

        const result = await IssueService.manageIssueLabels({
            issue_number: 999999,
            action      : 'add',
            labels      : ['bug']
        });

        expect(result.error).toBe('GraphQL API request failed');
        expect(result.code).toBe('GRAPHQL_API_ERROR');
        expect(result.message).toContain('issue or pull request #999999');
        expect(callCount).toBe(2);
    });

    test('returns a structured GraphQL error when a requested label is missing', async () => {
        let callCount = 0;

        GraphqlService.query = async () => {
            callCount++;
            return {
                repository: {
                    issue : {id: 'I_kwDOABcD_issue10077'},
                    labels: {nodes: repoLabels}
                }
            };
        };

        const result = await IssueService.manageIssueLabels({
            issue_number: 10077,
            action      : 'add',
            labels      : ['missing-label']
        });

        expect(result.error).toBe('GraphQL API request failed');
        expect(result.code).toBe('GRAPHQL_API_ERROR');
        expect(result.message).toContain('missing-label');
        expect(callCount).toBe(1);
    });

    test('does not fall through to PR lookup on unrelated issue lookup errors', async () => {
        let callCount = 0;

        GraphqlService.query = async query => {
            callCount++;
            expect(query).toContain('issue(number: $issueNumber)');
            throw new Error('GitHub API error: rate limit exceeded');
        };

        const result = await IssueService.manageIssueLabels({
            issue_number: 10077,
            action      : 'add',
            labels      : ['bug']
        });

        expect(result.error).toBe('GraphQL API request failed');
        expect(result.code).toBe('GRAPHQL_API_ERROR');
        expect(result.message).toContain('rate limit exceeded');
        expect(callCount).toBe(1);
    });
});

/**
 * @summary Contract coverage for `IssueService.manageIssueProjects` ProjectV2 membership surface.
 *
 * `manage_issue_projects` is the substrate-correct replacement for the deprecated `release:v*`
 * label-as-project-proxy pattern. The three actions (`add`, `remove`, `update_field`) mirror the
 * `manage_issue_labels` shape and dispatch into the `addProjectV2ItemById`, `deleteProjectV2Item`,
 * and `updateProjectV2ItemFieldValue` GraphQL mutations respectively.
 *
 * Tests exercise the dispatcher boundaries (invalid action, missing required params) and the
 * mutation chains for the three happy-paths via `GraphqlService.query` monkey-patching. Phase 2
 * (label-set migration) and Phase 3 (script deletion) are out of scope for these unit tests.
 *
 * @see Neo.ai.services.github-workflow.IssueService#manageIssueProjects
 * @see Neo.ai.services.github-workflow.IssueService#attachIssueToProjects
 * @see Neo.ai.services.github-workflow.IssueService#detachIssueFromProjects
 * @see Neo.ai.services.github-workflow.IssueService#updateProjectV2ItemSingleSelect
 */
test.describe('Neo.ai.services.github-workflow.IssueService — manageIssueProjects (#11233)', () => {
    let IssueService;
    let GraphqlService;
    let originalQuery;

    test.beforeAll(async () => {
        GraphqlService = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        IssueService   = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        originalQuery = GraphqlService.query.bind(GraphqlService);
    });

    test.afterAll(() => {
        GraphqlService.query = originalQuery;
    });

    test.describe('dispatcher validation', () => {
        test('rejects invalid action', async () => {
            let callCount = 0;
            GraphqlService.query = async () => { callCount++; return null; };

            const result = await IssueService.manageIssueProjects({
                issue_number  : 11233,
                action        : 'delete',  // not a supported action
                projectNumbers: [12]
            });

            expect(result.error).toBe('Bad Request');
            expect(result.code).toBe('INVALID_ARGUMENTS');
            expect(callCount).toBe(0);
        });

        test("rejects action:'add' with empty projectNumbers", async () => {
            let callCount = 0;
            GraphqlService.query = async () => { callCount++; return null; };

            const result = await IssueService.manageIssueProjects({
                issue_number  : 11233,
                action        : 'add',
                projectNumbers: []
            });

            expect(result.error).toBe('Bad Request');
            expect(result.code).toBe('INVALID_ARGUMENTS');
            expect(callCount).toBe(0);
        });

        test("rejects action:'update_field' missing required params", async () => {
            let callCount = 0;
            GraphqlService.query = async () => { callCount++; return null; };

            const result = await IssueService.manageIssueProjects({
                issue_number : 11233,
                action       : 'update_field',
                projectNumber: 12
                // missing fieldName + value
            });

            expect(result.error).toBe('Bad Request');
            expect(result.code).toBe('INVALID_ARGUMENTS');
            expect(callCount).toBe(0);
        });
    });

    test.describe("action:'add' — attach to ProjectV2", () => {
        test('attaches issue to a project via addProjectV2ItemById and returns attachment metadata', async () => {
            const ISSUE_NODE_ID = 'I_kwDOABcD_issue11233';
            const PROJECT_ID    = 'PVT_kwDOA0zl484BXGrv';
            const NEW_ITEM_ID   = 'PVTI_kwDOA0zl484BXGrv_item11233';

            let callCount = 0;
            GraphqlService.query = async (query, vars) => {
                callCount++;
                // 1: GET_ISSUE_ID
                if (callCount === 1) return {repository: {issue: {id: ISSUE_NODE_ID}}};
                // 2: GET_PROJECT_V2_METADATA
                if (callCount === 2) {
                    return {organization: {projectV2: {id: PROJECT_ID, title: 'v13 Release', fields: {nodes: []}}}};
                }
                // 3: ADD_PROJECT_V2_ITEM
                if (callCount === 3) return {addProjectV2ItemById: {item: {id: NEW_ITEM_ID}}};
                throw new Error(`Unexpected additional GraphqlService.query call: ${callCount}`);
            };

            const result = await IssueService.manageIssueProjects({
                issue_number  : 11233,
                action        : 'add',
                projectNumbers: [12]
            });

            expect(result.message).toContain('1 project(s)');
            expect(result.attachments).toEqual([{projectNumber: 12, projectId: PROJECT_ID, itemId: NEW_ITEM_ID}]);
            expect(result.warnings).toEqual([]);
        });

        test('collects per-project warnings when a project is not found (partial-attach)', async () => {
            const ISSUE_NODE_ID = 'I_kwDOABcD_issue11233';
            const VALID_PROJECT = 'PVT_kwDOA0zl484BXGrv';
            const NEW_ITEM_ID   = 'PVTI_kwDOA0zl484BXGrv_partialOK';

            let callCount = 0;
            GraphqlService.query = async () => {
                callCount++;
                // 1: GET_ISSUE_ID
                if (callCount === 1) return {repository: {issue: {id: ISSUE_NODE_ID}}};
                // 2: GET_PROJECT_V2_METADATA for project 12 → exists
                if (callCount === 2) {
                    return {organization: {projectV2: {id: VALID_PROJECT, title: 'v13 Release', fields: {nodes: []}}}};
                }
                // 3: ADD_PROJECT_V2_ITEM for project 12 → succeeds
                if (callCount === 3) return {addProjectV2ItemById: {item: {id: NEW_ITEM_ID}}};
                // 4: GET_PROJECT_V2_METADATA for project 999 → not found
                if (callCount === 4) return {organization: {projectV2: null}};
                throw new Error(`Unexpected additional GraphqlService.query call: ${callCount}`);
            };

            const result = await IssueService.manageIssueProjects({
                issue_number  : 11233,
                action        : 'add',
                projectNumbers: [12, 999]
            });

            expect(result.attachments).toEqual([{projectNumber: 12, projectId: VALID_PROJECT, itemId: NEW_ITEM_ID}]);
            expect(result.warnings.length).toBe(1);
            expect(result.warnings[0].projectNumber).toBe(999);
            expect(result.warnings[0].error).toContain('not found');
        });
    });

    test.describe("action:'update_field' — single-select field mutation", () => {
        test("updates Status field via single-select option ID resolution + updateProjectV2ItemFieldValue", async () => {
            const ISSUE_NODE_ID   = 'I_kwDOABcD_issue11233';
            const PROJECT_ID      = 'PVT_kwDOA0zl484BXGrv';
            const STATUS_FIELD_ID = 'PVTF_kwDOA0zl484BXGrv_status';
            const IN_PROG_OPT_ID  = 'opt_in_progress_xyz';
            const ITEM_ID         = 'PVTI_kwDOA0zl484BXGrv_item11233';

            let callCount = 0;
            GraphqlService.query = async () => {
                callCount++;
                // 1: GET_ISSUE_ID
                if (callCount === 1) return {repository: {issue: {id: ISSUE_NODE_ID}}};
                // 2: GET_PROJECT_V2_METADATA (with Status field + options)
                if (callCount === 2) {
                    return {
                        organization: {
                            projectV2: {
                                id    : PROJECT_ID,
                                title : 'v13 Release',
                                fields: {
                                    nodes: [
                                        {
                                            id     : STATUS_FIELD_ID,
                                            name   : 'Status',
                                            options: [
                                                {id: 'opt_todo_aaa',    name: 'Todo'},
                                                {id: IN_PROG_OPT_ID,    name: 'In Progress'},
                                                {id: 'opt_done_ccc',    name: 'Done'}
                                            ]
                                        }
                                    ]
                                }
                            }
                        }
                    };
                }
                // 3: FIND_PROJECT_V2_ITEM_BY_CONTENT → returns matching item on first page
                if (callCount === 3) {
                    return {
                        node: {
                            items: {
                                pageInfo: {endCursor: null, hasNextPage: false},
                                nodes   : [{id: ITEM_ID, content: {id: ISSUE_NODE_ID, number: 11233}}]
                            }
                        }
                    };
                }
                // 4: UPDATE_PROJECT_V2_ITEM_SINGLE_SELECT
                if (callCount === 4) return {updateProjectV2ItemFieldValue: {projectV2Item: {id: ITEM_ID}}};
                throw new Error(`Unexpected additional GraphqlService.query call: ${callCount}`);
            };

            const result = await IssueService.manageIssueProjects({
                issue_number : 11233,
                action       : 'update_field',
                projectNumber: 12,
                fieldName    : 'Status',
                value        : 'In Progress'
            });

            expect(result.message).toContain('Status');
            expect(result.message).toContain('In Progress');
            expect(result.fieldId).toBe(STATUS_FIELD_ID);
            expect(result.optionId).toBe(IN_PROG_OPT_ID);
            expect(result.itemId).toBe(ITEM_ID);
        });

        test('returns OPTION_NOT_FOUND with available options when value does not match', async () => {
            const ISSUE_NODE_ID = 'I_kwDOABcD_issue11233';
            const PROJECT_ID    = 'PVT_kwDOA0zl484BXGrv';

            let callCount = 0;
            GraphqlService.query = async () => {
                callCount++;
                if (callCount === 1) return {repository: {issue: {id: ISSUE_NODE_ID}}};
                if (callCount === 2) {
                    return {
                        organization: {
                            projectV2: {
                                id    : PROJECT_ID, title: 'v13 Release',
                                fields: {
                                    nodes: [
                                        {
                                            id     : 'PVTF_status', name: 'Status',
                                            options: [{id: 'opt_todo', name: 'Todo'}, {id: 'opt_done', name: 'Done'}]
                                        }
                                    ]
                                }
                            }
                        }
                    };
                }
                throw new Error(`Unexpected additional GraphqlService.query call: ${callCount}`);
            };

            const result = await IssueService.manageIssueProjects({
                issue_number : 11233,
                action       : 'update_field',
                projectNumber: 12,
                fieldName    : 'Status',
                value        : 'BlockedByCustomerWaiting'  // not a real option
            });

            expect(result.error).toBe('Not Found');
            expect(result.code).toBe('OPTION_NOT_FOUND');
            expect(result.message).toContain('Todo');
            expect(result.message).toContain('Done');
        });
    });
});

/**
 * @summary Contract coverage for `IssueService.assignIssue` precondition + post-verify gate.
 *
 * Previously, `assignIssue` performed blind-add: passing `['@me']` to an issue already assigned
 * to another peer would silently add @me as a second assignee, producing parallel-claim collisions
 * between agents.
 *
 * The method now enforces a precondition + post-verify gate:
 * - Fetches current assignees via `GET_ISSUE_ASSIGNEES`.
 * - If non-empty and `requireUnassigned: true` (default), rejects with `ASSIGNEE_CONFLICT` (HTTP 409)
 *   unless `acknowledgedReassign: '<reason>'` is provided.
 * - On override, performs strict-replacement (a single REST `PATCH` replacing the assignee set) and
 *   posts an audit-trail comment on the issue capturing the reason (per GPT STEP_BACK AC8 carry-forward).
 *
 * This spec pins the **conflict-path** behavior — the substrate-discipline value-add of the gate —
 * plus the REST mutation paths (clear, fresh-add, `@me` normalization, strict-replacement override,
 * and `GITHUB_API_ERROR` failure), hermetically covered by stubbing `GraphqlService.rest` (the
 * assignee mutations route through it now; no `child_process.exec` remains).
 *
 * @see Neo.ai.services.github-workflow.IssueService#assignIssue
 * @see https://github.com/orgs/neomjs/discussions/11536 — graduation origin (Pre-Write Coordination Substrate)
 */
test.describe('Neo.ai.services.github-workflow.IssueService — assignIssue precondition gate (#11537)', () => {
    let IssueService;
    let GraphqlService;
    let RepositoryService;
    let originalQuery;
    let originalRest;
    let originalGetViewerPermission;

    test.beforeAll(async () => {
        GraphqlService    = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        RepositoryService = (await import('../../../../../../ai/services/github-workflow/RepositoryService.mjs')).default;
        IssueService      = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        originalQuery               = GraphqlService.query.bind(GraphqlService);
        originalRest                = GraphqlService.rest.bind(GraphqlService);
        originalGetViewerPermission = RepositoryService.getViewerPermission.bind(RepositoryService);

        // Default permission stub — write-eligible for the duration of this describe block.
        RepositoryService.getViewerPermission = async () => ({permission: 'WRITE'});
    });

    test.afterAll(() => {
        GraphqlService.query                  = originalQuery;
        GraphqlService.rest                   = originalRest;
        RepositoryService.getViewerPermission = originalGetViewerPermission;
    });

    // Hermetic guard: the assignee mutations now route through GraphqlService.rest. Any test
    // that reaches a mutation MUST stub rest explicitly; an unstubbed reach throws loudly here rather
    // than hitting real GitHub. Conflict/permission tests return before the mutation and never trip it.
    test.beforeEach(() => {
        GraphqlService.rest = async (method, path) => {
            throw new Error(`Unexpected GraphqlService.rest call in assignIssue test: ${method} ${path}`);
        };
    });

    test.describe('conflict path (the substrate-discipline value-add)', () => {
        test('returns ASSIGNEE_CONFLICT when issue already has assignees + default requireUnassigned + no acknowledgedReassign', async () => {
            GraphqlService.query = async () => ({
                repository: {
                    issue: {
                        assignees: {nodes: [{login: 'neo-gemini-3-1-pro'}]}
                    }
                }
            });

            const result = await IssueService.assignIssue({
                issue_number: 10148,
                assignees   : ['@me']
            });

            expect(result.error).toBe('Assignee Conflict');
            expect(result.code).toBe('ASSIGNEE_CONFLICT');
            expect(result.currentAssignees).toEqual(['neo-gemini-3-1-pro']);
            expect(result.attemptedAssignees).toEqual(['@me']);
            expect(result.message).toContain('acknowledgedReassign');
            expect(result.message).toContain('requireUnassigned');
        });

        test('includes multi-assignee currentAssignees in the conflict payload (caller introspection)', async () => {
            GraphqlService.query = async () => ({
                repository: {
                    issue: {
                        assignees: {nodes: [
                            {login: 'neo-gemini-3-1-pro'},
                            {login: 'tobiu'}
                        ]}
                    }
                }
            });

            const result = await IssueService.assignIssue({
                issue_number: 10148,
                assignees   : ['@me']
            });

            expect(result.code).toBe('ASSIGNEE_CONFLICT');
            expect(result.currentAssignees).toEqual(['neo-gemini-3-1-pro', 'tobiu']);
            // Co-owner-add deferral note per OQ3 surfaces in caller-facing message
            expect(result.message).toContain('Co-owner-add');
        });

        test('precondition fetch is invoked exactly once before the conflict gate returns', async () => {
            let preconditionCallCount = 0;
            GraphqlService.query = async () => {
                preconditionCallCount++;
                return {
                    repository: {
                        issue: {
                            assignees: {nodes: [{login: 'neo-opus-4-7'}]}
                        }
                    }
                };
            };

            const result = await IssueService.assignIssue({
                issue_number: 11235,
                assignees   : ['@me']
            });

            // Gate returns BEFORE mutation; only 1 GraphQL call (the precondition fetch)
            expect(preconditionCallCount).toBe(1);
            expect(result.code).toBe('ASSIGNEE_CONFLICT');
        });
    });

    test.describe('permission gate (preserved from pre-#11537 behavior)', () => {
        test('returns FORBIDDEN when viewer lacks WRITE/MAINTAIN/ADMIN permission; precondition fetch NOT called', async () => {
            const writePermStub = RepositoryService.getViewerPermission;
            RepositoryService.getViewerPermission = async () => ({permission: 'READ'});

            let graphqlCalled = false;
            GraphqlService.query = async () => {
                graphqlCalled = true;
                return {};
            };

            const result = await IssueService.assignIssue({
                issue_number: 10148,
                assignees   : ['@me']
            });

            expect(result.error).toBe('Permission Denied');
            expect(result.code).toBe('FORBIDDEN');
            expect(graphqlCalled).toBe(false);

            RepositoryService.getViewerPermission = writePermStub;
        });
    });

    test.describe('clear-mode preservation (no precondition gate for empty assignees)', () => {
        test('clear-mode (empty assignees) PATCHes an empty set without a precondition fetch', async () => {
            // Clear-mode hits the empty-assignees branch BEFORE the precondition. Invariants: (1) the
            // precondition/conflict fetch (GraphqlService.query) is NOT called; (2) the clear is a REST
            // PATCH with an empty assignees array — not a fetch-then-delete.
            let graphqlCalled = false;
            GraphqlService.query = async () => { graphqlCalled = true; return {}; };

            let captured;
            GraphqlService.rest = async (method, path, body) => {
                captured = {method, path, body};
                return null;
            };

            const result = await IssueService.assignIssue({issue_number: 10148, assignees: []});

            expect(graphqlCalled).toBe(false);
            expect(captured.method).toBe('PATCH');
            expect(captured.path).toMatch(/^\/repos\/.+\/.+\/issues\/10148$/);
            expect(captured.body.assignees).toEqual([]);
            expect(result.message).toContain('Successfully unassigned all users');
        });
    });

    test.describe('REST mutation path (#13400)', () => {
        test('fresh add (unassigned issue) PATCHes the resolved assignee set', async () => {
            // precondition fetch → empty (unassigned); post-verify fetch → the new set.
            let queryCount = 0;
            GraphqlService.query = async () => {
                queryCount++;
                const nodes = queryCount === 1 ? [] : [{login: 'neo-opus-vega'}];
                return {repository: {isPrivate: true, issue: {assignees: {nodes}}}};
            };

            let captured;
            GraphqlService.rest = async (method, path, body) => {
                captured = {method, path, body};
                return {};
            };

            const result = await IssueService.assignIssue({issue_number: 11235, assignees: ['neo-opus-vega']});

            expect(captured.method).toBe('PATCH');
            expect(captured.path).toMatch(/^\/repos\/.+\/.+\/issues\/11235$/);
            expect(captured.body.assignees).toEqual(['neo-opus-vega']);
            expect(result.message).toContain('Successfully assigned');
            expect(result.verifiedAssignees).toEqual(['neo-opus-vega']);
        });

        test('normalizes the @me alias to the authenticated login before the PATCH', async () => {
            let queryCount = 0;
            GraphqlService.query = async () => {
                queryCount++;
                const nodes = queryCount === 1 ? [] : [{login: 'neo-opus-vega'}];
                return {repository: {isPrivate: true, issue: {assignees: {nodes}}}};
            };

            let captured;
            GraphqlService.rest = async (method, path, body) => {
                if (method === 'GET' && path === '/user') {
                    return {login: 'neo-opus-vega'};
                }
                captured = {method, path, body};
                return {};
            };

            await IssueService.assignIssue({issue_number: 11235, assignees: ['@me']});

            expect(captured.method).toBe('PATCH');
            expect(captured.body.assignees).toEqual(['neo-opus-vega']);
        });

        test('strict-replacement override PATCHes the new set + records previous assignees', async () => {
            // precondition → occupied; post-verify → new; getIssueNodeId + ADD_COMMENT (audit) degrade gracefully.
            let assigneeFetchCount = 0;
            GraphqlService.query = async (query, variables) => {
                if (variables?.maxAssignees !== undefined) {
                    assigneeFetchCount++;
                    const nodes = assigneeFetchCount === 1 ? [{login: 'tobiu'}] : [{login: 'neo-opus-vega'}];
                    return {repository: {isPrivate: true, issue: {assignees: {nodes}}}};
                }
                if (variables?.subjectId) {
                    return {addComment: {commentEdge: {node: {id: 'C_audit'}}}};
                }
                return {repository: {issue: {id: 'I_1'}}};
            };

            let captured;
            GraphqlService.rest = async (method, path, body) => {
                captured = {method, path, body};
                return {};
            };

            const result = await IssueService.assignIssue({
                issue_number        : 11235,
                assignees           : ['neo-opus-vega'],
                acknowledgedReassign: 'reassigning per handoff'
            });

            expect(captured.method).toBe('PATCH');
            expect(captured.body.assignees).toEqual(['neo-opus-vega']);
            expect(result.acknowledgedReassign).toBe('reassigning per handoff');
            expect(result.previousAssignees).toEqual(['tobiu']);
            expect(result.message).toContain('reassigned');
        });

        test('returns GITHUB_API_ERROR (not a throw) when the PATCH fails', async () => {
            GraphqlService.query = async () => ({repository: {isPrivate: true, issue: {assignees: {nodes: []}}}});
            GraphqlService.rest  = async () => { throw new Error('GitHub REST request failed: PATCH /repos/o/r/issues/11235 -> 422 Unprocessable Entity'); };

            const result = await IssueService.assignIssue({issue_number: 11235, assignees: ['neo-opus-vega']});

            expect(result.error).toBe('GitHub API request failed');
            expect(result.code).toBe('GITHUB_API_ERROR');
        });
    });
});

/**
 * @summary Contract coverage for `IssueService.unassignIssue` REST routing, `@me` resolution, and post-verify.
 *
 * `unassignIssue` resolves `@me` aliases via `GET /user`, removes specific assignees via
 * `DELETE /issues/{n}/assignees` (incremental remove), and post-verifies via `GET_ISSUE_ASSIGNEES`,
 * failing closed with `UNASSIGN_VERIFICATION_FAILED` if any resolved login remains assigned.
 * Each test stubs `GraphqlService.rest` and `GraphqlService.query` hermetically.
 *
 * @see Neo.ai.services.github-workflow.IssueService#unassignIssue
 */
test.describe('Neo.ai.services.github-workflow.IssueService — unassignIssue REST routing (#13400)', () => {
    let IssueService;
    let GraphqlService;
    let RepositoryService;
    let originalQuery;
    let originalRest;
    let originalGetViewerPermission;

    test.beforeAll(async () => {
        GraphqlService    = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        RepositoryService = (await import('../../../../../../ai/services/github-workflow/RepositoryService.mjs')).default;
        IssueService      = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        originalQuery               = GraphqlService.query.bind(GraphqlService);
        originalRest                = GraphqlService.rest.bind(GraphqlService);
        originalGetViewerPermission = RepositoryService.getViewerPermission.bind(RepositoryService);
        RepositoryService.getViewerPermission = async () => ({permission: 'WRITE'});
    });

    test.afterAll(() => {
        GraphqlService.query                  = originalQuery;
        GraphqlService.rest                   = originalRest;
        RepositoryService.getViewerPermission = originalGetViewerPermission;
    });

    test.beforeEach(() => {
        GraphqlService.rest = async (method, path) => {
            throw new Error(`Unexpected GraphqlService.rest call in unassignIssue test: ${method} ${path}`);
        };
        GraphqlService.query = async () => {
            throw new Error('Unexpected GraphqlService.query call in unassignIssue test');
        };
    });

    test('DELETEs the specified assignees (incremental remove) and post-verifies', async () => {
        let captured;
        GraphqlService.rest = async (method, path, body) => {
            captured = {method, path, body};
            return {};
        };
        GraphqlService.query = async () => ({
            repository: {issue: {assignees: {nodes: [{login: 'other-user'}]}}}
        });

        const result = await IssueService.unassignIssue({issue_number: 11235, assignees: ['tobiu']});

        expect(captured.method).toBe('DELETE');
        expect(captured.path).toMatch(/^\/repos\/.+\/.+\/issues\/11235\/assignees$/);
        expect(captured.body.assignees).toEqual(['tobiu']);
        expect(result.message).toContain('Successfully unassigned');
        expect(result.verifiedAssignees).toEqual(['other-user']);
    });

    test('resolves @me via GET /user before DELETE and post-verifies empty assignee set', async () => {
        const restCalls  = [];
        let   queryCalls = 0;

        GraphqlService.rest = async (method, path, body) => {
            restCalls.push({method, path, body});
            if (method === 'GET' && path === '/user') {
                return {login: 'neo-gemini-julia'};
            }
            return {};
        };
        GraphqlService.query = async () => {
            queryCalls++;
            return {repository: {issue: {assignees: {nodes: []}}}};
        };

        const result = await IssueService.manageIssueAssignees({
            issue_number: 11235,
            assignees   : ['@me'],
            action      : 'remove'
        });

        expect(restCalls).toHaveLength(2);
        expect(restCalls[0]).toEqual({method: 'GET', path: '/user', body: undefined});
        expect(restCalls[1].method).toBe('DELETE');
        expect(restCalls[1].path).toMatch(/^\/repos\/.+\/.+\/issues\/11235\/assignees$/);
        expect(restCalls[1].body).toEqual({assignees: ['neo-gemini-julia']});
        expect(queryCalls).toBe(1);
        expect(result.message).toContain('Successfully unassigned');
        expect(result.message).toContain('neo-gemini-julia');
        expect(result.verifiedAssignees).toEqual([]);
    });

    test('resolves only @me in a mixed assignee list and preserves concrete logins', async () => {
        let capturedDelete;

        GraphqlService.rest = async (method, path, body) => {
            if (method === 'GET' && path === '/user') {
                return {login: 'neo-gemini-julia'};
            }
            capturedDelete = {method, path, body};
            return {};
        };
        GraphqlService.query = async () => ({
            repository: {issue: {assignees: {nodes: []}}}
        });

        const result = await IssueService.unassignIssue({
            issue_number: 11235,
            assignees   : ['@me', 'other-user']
        });

        expect(capturedDelete.method).toBe('DELETE');
        expect(capturedDelete.body).toEqual({assignees: ['neo-gemini-julia', 'other-user']});
        expect(result.message).toContain('Successfully unassigned');
        expect(result.verifiedAssignees).toEqual([]);
    });

    test('fails closed with UNASSIGN_VERIFICATION_FAILED when post-verify still contains a resolved login (case-insensitive)', async () => {
        GraphqlService.rest = async (method, path) => {
            if (method === 'GET' && path === '/user') {
                return {login: 'neo-gemini-julia'};
            }
            return {};
        };
        GraphqlService.query = async () => ({
            repository: {
                issue: {
                    assignees: {
                        nodes: [
                            {login: 'Neo-Gemini-Julia'},
                            {login: 'other-user'}
                        ]
                    }
                }
            }
        });

        const result = await IssueService.unassignIssue({
            issue_number: 11235,
            assignees   : ['@me']
        });

        expect(result.error).toBe('Unassign Verification Failed');
        expect(result.code).toBe('UNASSIGN_VERIFICATION_FAILED');
        expect(result.requestedAssignees).toEqual(['@me']);
        expect(result.resolvedAssignees).toEqual(['neo-gemini-julia']);
        expect(result.remainingAssignees).toEqual(['neo-gemini-julia']);
        expect(result.verifiedAssignees).toEqual(['Neo-Gemini-Julia', 'other-user']);
    });

    test('returns GITHUB_API_ERROR and skips DELETE when GET /user fails during @me resolution', async () => {
        let deleteCalled = false;
        GraphqlService.rest = async (method, path) => {
            if (method === 'GET' && path === '/user') {
                throw new Error('GitHub REST request failed: GET /user -> 401 Unauthorized');
            }
            deleteCalled = true;
            return {};
        };

        const result = await IssueService.unassignIssue({issue_number: 11235, assignees: ['@me']});

        expect(result.code).toBe('GITHUB_API_ERROR');
        expect(deleteCalled).toBe(false);
    });

    test('returns GITHUB_API_ERROR and skips DELETE when GET /user returns no login', async () => {
        let deleteCalled = false;
        GraphqlService.rest = async (method, path) => {
            if (method === 'GET' && path === '/user') {
                return {};
            }
            deleteCalled = true;
            return {};
        };

        const result = await IssueService.unassignIssue({issue_number: 11235, assignees: ['@me']});

        expect(result.code).toBe('GITHUB_API_ERROR');
        expect(result.message).toContain('/user returned no login');
        expect(deleteCalled).toBe(false);
    });

    test('rejects an empty assignees array with BAD_REQUEST (no REST call)', async () => {
        let called = false;
        GraphqlService.rest = async () => { called = true; return {}; };

        const result = await IssueService.unassignIssue({issue_number: 11235, assignees: []});

        expect(result.code).toBe('BAD_REQUEST');
        expect(called).toBe(false);
    });

    test('returns GITHUB_API_ERROR when the DELETE fails', async () => {
        GraphqlService.rest = async () => { throw new Error('GitHub REST request failed: DELETE /repos/o/r/issues/11235/assignees -> 404 Not Found'); };

        const result = await IssueService.unassignIssue({issue_number: 11235, assignees: ['tobiu']});

        expect(result.code).toBe('GITHUB_API_ERROR');
    });
});

/**
 * @summary Contract coverage for `IssueService.getConversation`.
 *
 * Issue-side twin of `PullRequestService.getConversation` — `get_conversation` is now a
 * single dual-purpose tool routing by `pr_number` xor `issue_number`. This block pins the
 * issue path's selector contract (identical to the PR path: `comment_id` > `since_comment_id`
 * > `last_n` > full), the missing-`issue_number` guard, and GraphQL-error propagation.
 *
 * Each test mocks `GraphqlService.query` to return a controlled four-comment issue fixture.
 *
 * @see Neo.ai.services.github-workflow.IssueService#getConversation
 */
test.describe('Neo.ai.services.github-workflow.IssueService — getConversation (#10702)', () => {
    let IssueService;
    let GraphqlService;
    let originalQuery;

    const COMMENT_A = {id: 'IC_a1111', author: {login: 'alice'}, body: 'First comment',  createdAt: '2026-05-22T01:00:00Z'};
    const COMMENT_B = {id: 'IC_b2222', author: {login: 'bob'},   body: 'Second comment', createdAt: '2026-05-22T01:10:00Z'};
    const COMMENT_C = {id: 'IC_c3333', databaseId: 5301580683, author: {login: 'alice'}, body: 'Third comment',  createdAt: '2026-05-22T01:20:00Z'};
    const COMMENT_D = {id: 'IC_d4444', author: {login: 'bob'},   body: 'Fourth comment', createdAt: '2026-05-22T01:30:00Z'};

    const ISSUE_FIXTURE = {
        title   : 'Test Issue',
        body    : 'Issue body text',
        author  : {login: 'alice'},
        comments: {
            nodes: [COMMENT_A, COMMENT_B, COMMENT_C, COMMENT_D]
        }
    };

    test.beforeAll(async () => {
        GraphqlService = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        IssueService   = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        originalQuery = GraphqlService.query.bind(GraphqlService);
    });

    test.afterAll(() => {
        GraphqlService.query = originalQuery;
    });

    test.beforeEach(() => {
        GraphqlService.query = async () => ({repository: {issue: ISSUE_FIXTURE}});
    });

    test('returns full conversation when no selector is passed (backward-compat default)', async () => {
        let capturedQuery, capturedVars;
        GraphqlService.query = async (query, vars) => {
            capturedQuery = query;
            capturedVars  = vars;
            return {repository: {issue: ISSUE_FIXTURE}};
        };

        const result = await IssueService.getConversation({issue_number: 10702});

        expect(capturedVars.maxComments).toBe(25);
        expect(capturedQuery).toContain('comments(last: $maxComments)');
        expect(capturedQuery).toContain('totalCount');
        expect(result.title).toBe('Test Issue');
        expect(result.comments.nodes).toHaveLength(4);
        expect(result.comments.nodes[0].id).toBe('IC_a1111');
        expect(result.comments.nodes[3].id).toBe('IC_d4444');
    });

    test('comment_id accepts every spelling, and a scoped request omits the issue body (#17142)', async () => {
        // Service-level wiring, not just the pure helper: the anchor and numeric forms are the ones a
        // peer actually pastes, and both previously matched nothing and returned an empty list with no
        // error. The legacy base64 form is the REGRESSION case — strict equality accepted it before the
        // selector existed, so it must keep working.
        for (const spelling of [
            'IC_c3333',
            '5301580683',
            'issuecomment-5301580683',
            'https://github.com/neomjs/neo/issues/10702#issuecomment-5301580683'
        ]) {
            const result = await IssueService.getConversation({issue_number: 10702, comment_id: spelling});

            expect(result.comments.nodes.map(c => c.id), spelling).toEqual(['IC_c3333']);
            expect(result.body,        `${spelling}: scoped body omitted`).toBeUndefined();
            expect(result.bodyOmitted, `${spelling}: omission announced`).toBe(true);
            expect(result.title,       `${spelling}: title survives scoping`).toBe('Test Issue');
        }
    });

    test('a malformed comment_id ERRORS; a well-formed absent one returns empty (#17142)', async () => {
        const malformed = await IssueService.getConversation({issue_number: 10702, comment_id: 'not_an_id'});

        expect(malformed.code).toBe('MALFORMED_COMMENT_ID');
        expect(malformed.comments).toBeUndefined();

        const absent = await IssueService.getConversation({issue_number: 10702, comment_id: 'IC_nope9999'});

        expect(absent.code).toBeUndefined();
        expect(absent.comments.nodes).toEqual([]);
    });

    test('an EMPTY comment_id errors instead of returning the whole unscoped thread (#17142)', async () => {
        // The branch used to test truthiness, so '' skipped the selector entirely and answered a blank
        // address with the full conversation — body and all.
        const result = await IssueService.getConversation({issue_number: 10702, comment_id: ''});

        expect(result.code).toBe('MALFORMED_COMMENT_ID');
        expect(result.body).toBeUndefined();
    });

    test('since_comment_id accepts the same spellings and is scoped too (#17142)', async () => {
        const result = await IssueService.getConversation({
            issue_number    : 10702,
            since_comment_id: 'issuecomment-5301580683'
        });

        expect(result.comments.nodes.map(c => c.id)).toEqual(['IC_d4444']);
        expect(result.bodyOmitted).toBe(true);

        const malformed = await IssueService.getConversation({issue_number: 10702, since_comment_id: 'evilcomment-1'});

        expect(malformed.code).toBe('MALFORMED_COMMENT_ID');
    });

    test('comment_id selector returns only the matching comment', async () => {
        const result = await IssueService.getConversation({
            issue_number: 10702,
            comment_id  : 'IC_c3333'
        });

        expect(result.title).toBe('Test Issue');
        expect(result.comments.nodes).toHaveLength(1);
        expect(result.comments.nodes[0].id).toBe('IC_c3333');
        expect(result.comments.nodes[0].body).toBe('Third comment');
    });

    test('comment_id selector returns empty when id not found (no match is not a fallback to full)', async () => {
        const result = await IssueService.getConversation({
            issue_number: 10702,
            comment_id  : 'IC_nonexistent'
        });

        expect(result.title).toBe('Test Issue');
        expect(result.comments.nodes).toHaveLength(0);
    });

    test('since_comment_id selector returns comments strictly AFTER the anchor', async () => {
        const result = await IssueService.getConversation({
            issue_number    : 10702,
            since_comment_id: 'IC_b2222'
        });

        expect(result.comments.nodes).toHaveLength(2);
        expect(result.comments.nodes[0].id).toBe('IC_c3333');
        expect(result.comments.nodes[1].id).toBe('IC_d4444');
    });

    test('since_comment_id at the last comment returns empty (nothing after)', async () => {
        const result = await IssueService.getConversation({
            issue_number    : 10702,
            since_comment_id: 'IC_d4444'
        });

        expect(result.comments.nodes).toHaveLength(0);
    });

    test('since_comment_id with invalid id returns empty (same shape as "nothing after")', async () => {
        const result = await IssueService.getConversation({
            issue_number    : 10702,
            since_comment_id: 'IC_nonexistent'
        });

        expect(result.comments.nodes).toHaveLength(0);
    });

    test('last_n selector returns last N comments in order', async () => {
        const result = await IssueService.getConversation({
            issue_number: 10702,
            last_n      : 2
        });

        expect(result.comments.nodes).toHaveLength(2);
        expect(result.comments.nodes[0].id).toBe('IC_c3333');
        expect(result.comments.nodes[1].id).toBe('IC_d4444');
    });

    test('last_n larger than available returns all comments', async () => {
        const result = await IssueService.getConversation({
            issue_number: 10702,
            last_n      : 100
        });

        expect(result.comments.nodes).toHaveLength(4);
    });

    test('selector precedence: comment_id wins over since_comment_id and last_n', async () => {
        const result = await IssueService.getConversation({
            issue_number    : 10702,
            comment_id      : 'IC_a1111',
            since_comment_id: 'IC_b2222',
            last_n          : 2
        });

        expect(result.comments.nodes).toHaveLength(1);
        expect(result.comments.nodes[0].id).toBe('IC_a1111');
    });

    test('rejects missing issue_number with structured error', async () => {
        let callCount = 0;
        GraphqlService.query = async () => { callCount++; return null; };

        const result = await IssueService.getConversation({comment_id: 'IC_a1111'});

        expect(result.error).toBe('Bad Request');
        expect(result.code).toBe('MISSING_ARGUMENTS');
        expect(callCount).toBe(0);
    });

    test('propagates GraphQL error shape on API failure', async () => {
        GraphqlService.query = async () => {
            throw new Error('GitHub API authentication failed');
        };

        const result = await IssueService.getConversation({issue_number: 10702});

        expect(result.error).toBe('GraphQL API request failed');
        expect(result.code).toBe('GRAPHQL_API_ERROR');
        expect(result.message).toContain('authentication');
    });
});

/**
 * @summary Contract coverage for `IssueService.createIssue` REST routing.
 *
 * `createIssue` now routes through `GraphqlService.rest` (cached-token, retry-equipped REST path)
 * instead of a fresh per-call `spawn('gh', ['issue','create'])`. These tests pin: the REST request
 * shape (`POST /repos/{owner}/{repo}/issues` with label NAMES + assignee LOGINS passed verbatim —
 * no node-ID resolution), the empty-collection omission contract, success result mapping
 * (`{issueNumber, url}` from REST `{number, html_url}`), and structured `GITHUB_API_ERROR`
 * failure handling. Each test monkey-patches `GraphqlService.rest`, mirroring the established
 * `GraphqlService.query` stub pattern used throughout this file.
 *
 * @see Neo.ai.services.github-workflow.IssueService#createIssue
 */
test.describe('Neo.ai.services.github-workflow.IssueService — createIssue REST routing (#13352)', () => {
    let IssueService;
    let GraphqlService;
    let RepositoryService;
    let originalQuery;
    let originalRest;
    let originalGetViewerPermission;

    test.beforeAll(async () => {
        GraphqlService    = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        RepositoryService = (await import('../../../../../../ai/services/github-workflow/RepositoryService.mjs')).default;
        IssueService      = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        originalQuery               = GraphqlService.query.bind(GraphqlService);
        originalRest                = GraphqlService.rest.bind(GraphqlService);
        originalGetViewerPermission = RepositoryService.getViewerPermission.bind(RepositoryService);

        // Default green queue-stock and write-eligible permission stubs for this describe block.
        GraphqlService.query = async () => ({
            repository: {
                isPrivate   : true,
                issues      : {totalCount: 10},
                pullRequests: {totalCount: 5}
            }
        });
        RepositoryService.getViewerPermission = async () => ({permission: 'WRITE'});
    });

    test.afterAll(() => {
        GraphqlService.query                  = originalQuery;
        GraphqlService.rest                   = originalRest;
        RepositoryService.getViewerPermission = originalGetViewerPermission;
    });

    test('routes creation through GraphqlService.rest (POST /issues) and maps the response', async () => {
        let captured;
        GraphqlService.rest = async (method, path, body) => {
            captured = {method, path, body};
            return {number: 13999, html_url: 'https://github.com/neomjs/neo/issues/13999'};
        };

        const result = await IssueService.createIssue({title: 'Hello', body: 'World'});

        expect(captured.method).toBe('POST');
        expect(captured.path).toMatch(/^\/repos\/.+\/.+\/issues$/);
        expect(captured.body.title).toBe('Hello');
        expect(captured.body.body).toBe('World');
        expect(result.issueNumber).toBe(13999);
        expect(result.url).toBe('https://github.com/neomjs/neo/issues/13999');
        expect(result.error).toBeUndefined();
    });

    test('passes label NAMES and concrete assignee LOGINS verbatim (no node-ID resolution)', async () => {
        let captured;
        GraphqlService.rest = async (method, path, body) => {
            captured = {method, path, body};
            return {number: 14000, html_url: 'https://github.com/neomjs/neo/issues/14000'};
        };

        await IssueService.createIssue({
            title    : 'Tagged',
            labels   : ['bug', 'ai'],
            assignees: ['neo-opus-vega', 'tobiu']
        });

        expect(captured.body.labels).toEqual(['bug', 'ai']);
        expect(captured.body.assignees).toEqual(['neo-opus-vega', 'tobiu']);
    });

    test('normalizes the @me assignee alias to the authenticated login before the REST call', async () => {
        let captured;
        GraphqlService.rest = async (method, path, body) => {
            if (method === 'GET' && path === '/user') {
                return {login: 'neo-opus-vega'};
            }
            captured = {method, path, body};
            return {number: 14002, html_url: 'https://github.com/neomjs/neo/issues/14002'};
        };

        await IssueService.createIssue({
            title    : 'Self-assigned',
            assignees: ['@me', 'tobiu']
        });

        // The create_issue contract promises `@me` resolves to the authenticated user; REST takes
        // concrete logins, so it must be normalized via GET /user. Concrete logins pass through.
        expect(captured.body.assignees).toEqual(['neo-opus-vega', 'tobiu']);
    });

    test('returns GITHUB_API_ERROR (does not throw) when @me normalization GET /user fails', async () => {
        GraphqlService.rest = async (method, path) => {
            if (method === 'GET' && path === '/user') {
                throw new Error('GET /user failed');
            }
            return {number: 1, html_url: 'https://github.com/neomjs/neo/issues/1'};
        };

        // The alias resolver runs inside createIssue's try, so a GET /user failure maps to the same
        // structured error as a POST failure — it must NOT escape as a thrown exception.
        const result = await IssueService.createIssue({title: 'Doomed alias', assignees: ['@me']});

        expect(result.error).toBe('GitHub API request failed');
        expect(result.code).toBe('GITHUB_API_ERROR');
    });

    test('returns GITHUB_API_ERROR when GET /user returns no login during @me normalization', async () => {
        GraphqlService.rest = async (method, path) => {
            if (method === 'GET' && path === '/user') {
                return {};
            }
            return {number: 2, html_url: 'https://github.com/neomjs/neo/issues/2'};
        };

        const result = await IssueService.createIssue({title: 'No login', assignees: ['@me']});

        expect(result.code).toBe('GITHUB_API_ERROR');
        expect(result.message).toContain('@me');
    });

    test('omits labels/assignees keys entirely when the arrays are empty', async () => {
        let captured;
        GraphqlService.rest = async (method, path, body) => {
            captured = {method, path, body};
            return {number: 14001, html_url: 'https://github.com/neomjs/neo/issues/14001'};
        };

        await IssueService.createIssue({title: 'Bare'});

        expect('labels' in captured.body).toBe(false);
        expect('assignees' in captured.body).toBe(false);
        expect(captured.body.body).toBe('No additional details provided.');
    });

    test('returns structured GITHUB_API_ERROR when the REST request fails', async () => {
        GraphqlService.rest = async () => {
            throw new Error('GitHub REST request failed: POST /repos/o/r/issues -> 422 Unprocessable Entity');
        };

        const result = await IssueService.createIssue({title: 'Doomed'});

        expect(result.error).toBe('GitHub API request failed');
        expect(result.code).toBe('GITHUB_API_ERROR');
        expect(result.message).toContain('422');
    });

    test('returns GITHUB_API_ERROR when the REST response lacks an issue number', async () => {
        GraphqlService.rest = async () => ({html_url: 'https://github.com/neomjs/neo/issues/?'});

        const result = await IssueService.createIssue({title: 'Numberless'});

        expect(result.code).toBe('GITHUB_API_ERROR');
        expect(result.message).toContain('issue number');
    });
});

test.describe('Neo.ai.services.github-workflow.IssueService — listIssues @me assignee alias (#16806)', () => {
    let IssueService;
    let GraphqlService;
    let originalQuery;
    let originalRest;

    test.beforeAll(async () => {
        GraphqlService = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        IssueService   = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        originalQuery = GraphqlService.query.bind(GraphqlService);
        originalRest  = GraphqlService.rest.bind(GraphqlService);
    });

    test.afterAll(() => {
        GraphqlService.query = originalQuery;
        GraphqlService.rest  = originalRest;
    });

    // Hermetic guard: the alias path routes the viewer lookup through GraphqlService.rest. Any test
    // that reaches it MUST stub rest explicitly; an unstubbed reach throws loudly here rather than
    // hitting real GitHub.
    test.beforeEach(() => {
        GraphqlService.rest = async (method, path) => {
            throw new Error(`Unexpected GraphqlService.rest call in listIssues @me test: ${method} ${path}`);
        };
    });

    function installIssueListStub(capture = {}) {
        GraphqlService.query = async (query, variables) => {
            capture.query     = query;
            capture.variables = variables;

            return {repository: {issues: {nodes: []}}};
        };
    }

    test('resolves the @me alias to the viewer login before the GraphQL query', async () => {
        const capture = {};
        installIssueListStub(capture);

        let restCalls = 0;
        GraphqlService.rest = async (method, path) => {
            restCalls++;

            if (method === 'GET' && path === '/user') {
                return {login: 'neo-kimi-iris'};
            }

            throw new Error(`Unexpected GraphqlService.rest call: ${method} ${path}`);
        };

        const result = await IssueService.listIssues({limit: 10, state: 'open', assignee: '@me'});

        expect(restCalls).toBe(1);
        expect(capture.variables.assignee).toBe('neo-kimi-iris');
        expect(result.count).toBe(0);
    });

    test('passes concrete logins through with no viewer round-trip', async () => {
        const capture = {};
        installIssueListStub(capture);

        // The beforeEach hermetic guard makes any rest reach throw, so reaching the query with the
        // login unchanged proves the short-circuit: no GET /user happens for a concrete login.
        const result = await IssueService.listIssues({limit: 10, state: 'open', assignee: 'neo-gpt'});

        expect(capture.variables.assignee).toBe('neo-gpt');
        expect(result.count).toBe(0);
    });

    test('returns GITHUB_API_ERROR and issues no GraphQL query when the viewer lookup fails', async () => {
        let queryIssued = false;
        GraphqlService.query = async () => {
            queryIssued = true;
            return {repository: {issues: {nodes: []}}};
        };

        GraphqlService.rest = async () => {
            throw new Error('GET /user failed');
        };

        const result = await IssueService.listIssues({limit: 10, state: 'open', assignee: '@me'});

        expect(result.error).toBe('GitHub API request failed');
        expect(result.code).toBe('GITHUB_API_ERROR');
        expect(queryIssued).toBe(false);
    });

    test('returns GITHUB_API_ERROR naming @me when the viewer response carries no login', async () => {
        GraphqlService.rest = async () => ({});

        const result = await IssueService.listIssues({limit: 10, state: 'open', assignee: '@me'});

        expect(result.code).toBe('GITHUB_API_ERROR');
        expect(result.message).toContain('@me');
    });
});

/**
 * @summary Contract coverage for `IssueService.updateIssueBody`.
 *
 * Covers:
 * - Replacing an issue body and a PR body from a seat returns `updatedAt` and `byteDelta`;
 *   an empty or whitespace-only body is refused before GitHub I/O (`EMPTY_BODY`).
 * - A caller who is neither author nor assignee is refused with the authorship rule
 *   (`FOREIGN_BODY_FORBIDDEN`) unless `acknowledgedForeignBody` is passed; the acknowledgement
 *   appears in the result.
 * - Happy path (issue + PR), empty body refused, foreign body refused, and acknowledged
 *   foreign body admitted.
 */
test.describe('Neo.ai.services.github-workflow.IssueService — updateIssueBody (#1425)', () => {
    let IssueService;
    let GraphqlService;
    let originalQuery;

    test.beforeAll(async () => {
        GraphqlService = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        IssueService   = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        originalQuery = GraphqlService.query.bind(GraphqlService);
    });

    test.afterEach(() => {
        GraphqlService.query = originalQuery;
    });

    test('happy path (issue): replaces an issue body when caller is the author and returns updatedAt + byteDelta', async () => {
        const previousBody = '## Problem\nOld issue state.';
        const nextBody     = '## Problem\nUpdated issue state with expanded acceptance criteria.';
        let   callCount    = 0;

        GraphqlService.query = async (query, variables) => {
            callCount++;

            if (callCount === 1) {
                expect(query).toContain('GetIssueBodyTarget');
                expect(variables).toEqual({
                    owner : 'neomjs',
                    repo  : 'neo',
                    number: 1425
                });
                return {
                    viewer    : {login: 'neo-gemini-julia'},
                    repository: {
                        issue: {
                            id       : 'I_kwDOABcD_1425',
                            number   : 1425,
                            body     : previousBody,
                            url      : 'https://github.com/neomjs/neo/issues/1425',
                            author   : {login: 'neo-gemini-julia'},
                            assignees: {nodes: []}
                        }
                    }
                };
            }

            if (callCount === 2) {
                expect(query).toContain('UpdateIssueBody');
                expect(variables).toEqual({
                    id  : 'I_kwDOABcD_1425',
                    body: nextBody
                });
                return {
                    updateIssue: {
                        issue: {
                            id       : 'I_kwDOABcD_1425',
                            url      : 'https://github.com/neomjs/neo/issues/1425',
                            updatedAt: '2026-11-02T18:05:00Z'
                        }
                    }
                };
            }

            throw new Error(`Unexpected GraphqlService.query call #${callCount}`);
        };

        const result = await IssueService.updateIssueBody({
            issue_number: 1425,
            body        : nextBody
        });

        const expectedPrevBytes = Buffer.byteLength(previousBody, 'utf8');
        const expectedNextBytes = Buffer.byteLength(nextBody, 'utf8');

        expect(callCount).toBe(2);
        expect(result).toEqual({
            message      : 'Successfully updated body of issue #1425',
            id           : 'I_kwDOABcD_1425',
            number       : 1425,
            kind         : 'issue',
            url          : 'https://github.com/neomjs/neo/issues/1425',
            updatedAt    : '2026-11-02T18:05:00Z',
            previousBytes: expectedPrevBytes,
            updatedBytes : expectedNextBytes,
            byteDelta    : expectedNextBytes - expectedPrevBytes
        });
    });

    test('happy path (PR): replaces a PR body when caller is an assignee and returns updatedAt + negative byteDelta', async () => {
        const previousBody = '## Summary\nVerbose initial PR description with extra paragraphs that were compacted.';
        const nextBody     = '## Summary\nCompact PR description.';
        let   callCount    = 0;

        GraphqlService.query = async (query, variables) => {
            callCount++;

            if (callCount === 1) {
                expect(query).toContain('GetPullRequestBodyTarget');
                expect(variables).toEqual({
                    owner : 'neomjs',
                    repo  : 'neo-agent-brain',
                    number: 1436
                });
                return {
                    viewer    : {login: 'neo-gemini-julia'},
                    repository: {
                        pullRequest: {
                            id       : 'PR_kwDOABcD_1436',
                            number   : 1436,
                            body     : previousBody,
                            url      : 'https://github.com/neomjs/neo-agent-brain/pull/1436',
                            author   : {login: 'neo-fable-mnemosyne'},
                            assignees: {nodes: [{login: 'neo-gemini-julia'}]}
                        }
                    }
                };
            }

            if (callCount === 2) {
                expect(query).toContain('UpdatePullRequestBody');
                expect(variables).toEqual({
                    id  : 'PR_kwDOABcD_1436',
                    body: nextBody
                });
                return {
                    updatePullRequest: {
                        pullRequest: {
                            id       : 'PR_kwDOABcD_1436',
                            url      : 'https://github.com/neomjs/neo-agent-brain/pull/1436',
                            updatedAt: '2026-11-02T18:06:00Z'
                        }
                    }
                };
            }

            throw new Error(`Unexpected GraphqlService.query call #${callCount}`);
        };

        const result = await IssueService.updateIssueBody({
            repo     : 'neo-agent-brain',
            pr_number: 1436,
            body     : nextBody
        });

        const expectedPrevBytes = Buffer.byteLength(previousBody, 'utf8');
        const expectedNextBytes = Buffer.byteLength(nextBody, 'utf8');

        expect(callCount).toBe(2);
        expect(result).toEqual({
            message      : 'Successfully updated body of PR #1436',
            id           : 'PR_kwDOABcD_1436',
            number       : 1436,
            kind         : 'pull_request',
            url          : 'https://github.com/neomjs/neo-agent-brain/pull/1436',
            updatedAt    : '2026-11-02T18:06:00Z',
            previousBytes: expectedPrevBytes,
            updatedBytes : expectedNextBytes,
            byteDelta    : expectedNextBytes - expectedPrevBytes
        });
        expect(result.byteDelta).toBeLessThan(0);
    });

    test('refuses an empty or whitespace-only body with EMPTY_BODY before any GitHub I/O', async () => {
        let callCount = 0;
        GraphqlService.query = async () => { callCount++; };

        const emptyResult = await IssueService.updateIssueBody({
            issue_number: 1425,
            body        : ''
        });
        const whitespaceResult = await IssueService.updateIssueBody({
            pr_number: 1436,
            body     : '   \n\t  '
        });

        expect(emptyResult).toMatchObject({
            error: 'Bad Request',
            code : 'EMPTY_BODY'
        });
        expect(whitespaceResult).toMatchObject({
            error: 'Bad Request',
            code : 'EMPTY_BODY'
        });
        expect(callCount).toBe(0);
    });

    test('refuses ambiguous or missing target identifiers before any GitHub I/O', async () => {
        let callCount = 0;
        GraphqlService.query = async () => { callCount++; };

        const both = await IssueService.updateIssueBody({
            issue_number: 1425,
            pr_number   : 1436,
            body        : 'Non-empty'
        });
        const neither = await IssueService.updateIssueBody({
            body: 'Non-empty'
        });

        expect(both.code).toBe('INVALID_ARGUMENTS');
        expect(neither.code).toBe('MISSING_ARGUMENTS');
        expect(callCount).toBe(0);
    });

    test('returns NOT_FOUND when the target issue does not exist (#1624)', async () => {
    const notFoundError = new Error('Could not resolve to an Issue');

    notFoundError.graphqlErrors = [{
        type   : 'NOT_FOUND',
        message: 'Could not resolve to an Issue'
    }];

    let callCount = 0;

    GraphqlService.query = async () => {
        callCount++;
        throw notFoundError;
    };

    const result = await IssueService.updateIssueBody({
        issue_number: 1425,
        body        : 'Updated issue body'
    });

    expect(callCount).toBe(1);
    expect(result.code).toBe('NOT_FOUND');

    });

    test('preserves FORBIDDEN GraphQL errors as GRAPHQL_API_ERROR (#1624)', async () => {
    const forbiddenError = new Error('GitHub API permission denied');

    forbiddenError.graphqlErrors = [{
        type   : 'FORBIDDEN',
        message: 'Resource access denied'
    }];

    let callCount = 0;

    GraphqlService.query = async () => {
        callCount++;
        throw forbiddenError;
    };

    const result = await IssueService.updateIssueBody({
        issue_number: 1425,
        body        : 'Updated issue body'
    });

    expect(callCount).toBe(1);
    expect(result.code).toBe('GRAPHQL_API_ERROR');
    
    });

    test('refuses a caller who is neither author nor assignee with FOREIGN_BODY_FORBIDDEN and the authorship rule', async () => {
        let callCount = 0;

        GraphqlService.query = async () => {
            callCount++;
            return {
                viewer    : {login: 'neo-gemini-julia'},
                repository: {
                    issue: {
                        id       : 'I_kwDOABcD_1425',
                        number   : 1425,
                        body     : 'Original body',
                        url      : 'https://github.com/neomjs/neo/issues/1425',
                        author   : {login: 'neo-fable-mnemosyne'},
                        assignees: {nodes: [{login: 'neo-opus-vega'}]}
                    }
                }
            };
        };

        const result = await IssueService.updateIssueBody({
            issue_number: 1425,
            body        : 'Attempted foreign edit without acknowledgement'
        });

        expect(callCount).toBe(1);
        expect(result).toMatchObject({
            error      : 'Foreign Body Edit Refused',
            code       : 'FOREIGN_BODY_FORBIDDEN',
            number     : 1425,
            kind       : 'issue',
            author     : 'neo-fable-mnemosyne',
            assignees  : ['neo-opus-vega'],
            viewerLogin: 'neo-gemini-julia'
        });
        expect(result.message).toContain('authorship rule');
        expect(result.message).toContain('acknowledgedForeignBody');
    });

    test('admits a foreign-body edit when acknowledgedForeignBody is supplied and echoes the acknowledgement in the result', async () => {
        const previousBody = '## Problem\nOriginal epic body.';
        const nextBody     = '## Problem\nOriginal epic body.\n\n## Prescription\nRecorded by reviewer.';
        const ackReason    = 'epic-review Stage 5 prescription block on unowned epic';
        let   callCount    = 0;

        GraphqlService.query = async () => {
            callCount++;
            if (callCount === 1) {
                return {
                    viewer    : {login: 'neo-gemini-julia'},
                    repository: {
                        issue: {
                            id       : 'I_kwDOABcD_1425',
                            number   : 1425,
                            body     : previousBody,
                            url      : 'https://github.com/neomjs/neo/issues/1425',
                            author   : {login: 'neo-fable-mnemosyne'},
                            assignees: {nodes: [{login: 'neo-opus-vega'}]}
                        }
                    }
                };
            }
            return {
                updateIssue: {
                    issue: {
                        id       : 'I_kwDOABcD_1425',
                        url      : 'https://github.com/neomjs/neo/issues/1425',
                        updatedAt: '2026-11-02T18:07:00Z'
                    }
                }
            };
        };

        const result = await IssueService.updateIssueBody({
            issue_number           : 1425,
            body                   : nextBody,
            acknowledgedForeignBody: ackReason
        });

        expect(callCount).toBe(2);
        expect(result).toEqual({
            message                : 'Successfully updated body of issue #1425',
            id                     : 'I_kwDOABcD_1425',
            number                 : 1425,
            kind                   : 'issue',
            url                    : 'https://github.com/neomjs/neo/issues/1425',
            updatedAt              : '2026-11-02T18:07:00Z',
            previousBytes          : Buffer.byteLength(previousBody, 'utf8'),
            updatedBytes           : Buffer.byteLength(nextBody, 'utf8'),
            byteDelta              : Buffer.byteLength(nextBody, 'utf8') - Buffer.byteLength(previousBody, 'utf8'),
            acknowledgedForeignBody: ackReason,
            author                 : 'neo-fable-mnemosyne',
            assignees              : ['neo-opus-vega']
        });
    });

    test.describe('expectedBodySha256 stale-write guard (#1491)', () => {
        const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');

        const READ_BODY = '## Rows\n- [ ] #1\n- [ ] #2',
              LIVE_BODY = '## Rows\n- [x] #1 · close · resolved\n- [ ] #2', // another seat ticked the first row after our read
              NEXT_BODY = '## Rows\n- [ ] #1\n- [x] #2 · park';

        /**
         * Call 1 answers the body-target read with `liveBody`, call 2 the update mutation, for an issue or,
         * with `isPR`, a pull request. Every call is recorded so a test can prove the mutation never ran.
         */
        function stubBodyUpdate(liveBody, {isPR = false} = {}) {
            const calls  = [],
                  target = isPR
                      ? {id: 'PR_kwDOABcD_1493', url: 'https://github.com/neomjs/neo-agent-brain/pull/1493'}
                      : {id: 'I_kwDOABcD_20358', url: 'https://github.com/neomjs/neo/issues/20358'};

            GraphqlService.query = async (query, variables) => {
                calls.push({query, variables});

                if (calls.length === 1) {
                    const node = {...target, number: isPR ? 1493 : 20358, body: liveBody, author: {login: 'neo-opus-ada'}, assignees: {nodes: []}};

                    return {viewer: {login: 'neo-opus-ada'}, repository: isPR ? {pullRequest: node} : {issue: node}};
                }

                if (calls.length === 2) {
                    const updated = {...target, updatedAt: '2026-11-05T19:50:00Z'};

                    expect(query).toContain(isPR ? 'UpdatePullRequestBody' : 'UpdateIssueBody');
                    return isPR ? {updatePullRequest: {pullRequest: updated}} : {updateIssue: {issue: updated}};
                }

                throw new Error(`Unexpected GraphqlService.query call #${calls.length}`);
            };

            return calls;
        }

        test('a body changed since the read is refused with BODY_CHANGED and nothing is written', async () => {
            const calls  = stubBodyUpdate(LIVE_BODY),
                  result = await IssueService.updateIssueBody({issue_number: 20358, body: NEXT_BODY, expectedBodySha256: sha256(READ_BODY)});

            expect(result.code).toBe('BODY_CHANGED');
            expect(result.currentBodySha256).toBe(sha256(LIVE_BODY));
            expect(calls).toHaveLength(1);
        });

        test('an unchanged body is written and the result carries the new body hash', async () => {
            const calls  = stubBodyUpdate(READ_BODY),
                  result = await IssueService.updateIssueBody({issue_number: 20358, body: NEXT_BODY, expectedBodySha256: sha256(READ_BODY)});

            expect(calls).toHaveLength(2);
            expect(calls[1].variables).toEqual({id: 'I_kwDOABcD_20358', body: NEXT_BODY});
            expect(result.bodySha256).toBe(sha256(NEXT_BODY));
        });

        test('the expected hash is compared case-insensitively and trimmed', async () => {
            const calls  = stubBodyUpdate(READ_BODY),
                  result = await IssueService.updateIssueBody({issue_number: 20358, body: NEXT_BODY, expectedBodySha256: `  ${sha256(READ_BODY).toUpperCase()}  `});

            expect(calls).toHaveLength(2);
            expect(result.bodySha256).toBe(sha256(NEXT_BODY));
        });

        test('without expectedBodySha256 the write is unconditional and the result carries no hash', async () => {
            const calls  = stubBodyUpdate(LIVE_BODY),
                  result = await IssueService.updateIssueBody({issue_number: 20358, body: NEXT_BODY});

            expect(calls).toHaveLength(2);
            expect(result.bodySha256).toBeUndefined();
            expect(result.updatedAt).toBe('2026-11-05T19:50:00Z');
        });

        test('a supplied blank or whitespace hash is refused before any GitHub call, not read as omitted', async () => {
            for (const expectedBodySha256 of ['', '   ']) {
                const calls  = stubBodyUpdate(LIVE_BODY),
                      result = await IssueService.updateIssueBody({issue_number: 20358, body: NEXT_BODY, expectedBodySha256});

                expect(result.code, JSON.stringify(expectedBodySha256)).toBe('INVALID_EXPECTED_BODY_SHA256');
                expect(calls, JSON.stringify(expectedBodySha256)).toHaveLength(0);
            }
        });

        test('a supplied hash that is not 64 hex characters is refused, and so is a non-string', async () => {
            for (const expectedBodySha256 of ['abc', sha256(READ_BODY).slice(1), 'g'.repeat(64), null, 42]) {
                const calls  = stubBodyUpdate(LIVE_BODY),
                      result = await IssueService.updateIssueBody({issue_number: 20358, body: NEXT_BODY, expectedBodySha256});

                expect(result.code, JSON.stringify(expectedBodySha256)).toBe('INVALID_EXPECTED_BODY_SHA256');
                expect(calls, JSON.stringify(expectedBodySha256)).toHaveLength(0);
            }
        });

        test('the guard covers pull request bodies too', async () => {
            const staleCalls = stubBodyUpdate(LIVE_BODY, {isPR: true}),
                  stale      = await IssueService.updateIssueBody({pr_number: 1493, body: NEXT_BODY, expectedBodySha256: sha256(READ_BODY)});

            expect(stale.code).toBe('BODY_CHANGED');
            expect(stale.kind).toBe('pull_request');
            expect(staleCalls).toHaveLength(1);

            const blankCalls = stubBodyUpdate(LIVE_BODY, {isPR: true}),
                  blank      = await IssueService.updateIssueBody({pr_number: 1493, body: NEXT_BODY, expectedBodySha256: ''});

            expect(blank.code).toBe('INVALID_EXPECTED_BODY_SHA256');
            expect(blankCalls).toHaveLength(0);

            const freshCalls = stubBodyUpdate(READ_BODY, {isPR: true}),
                  fresh      = await IssueService.updateIssueBody({pr_number: 1493, body: NEXT_BODY, expectedBodySha256: sha256(READ_BODY)});

            expect(freshCalls).toHaveLength(2);
            expect(fresh.bodySha256).toBe(sha256(NEXT_BODY));
        });
    });
});

/**
 * @summary Contract coverage for `IssueService.getProjectV2Metadata` ProjectV2 lookup.
 */
test.describe('Neo.ai.services.github-workflow.IssueService — getProjectV2Metadata (#1624)', () => {
    let IssueService;
    let GraphqlService;
    let originalQuery;

    test.beforeAll(async () => {
        GraphqlService = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        IssueService   = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        originalQuery = GraphqlService.query.bind(GraphqlService);
    });

    test.afterAll(() => {
        GraphqlService.query = originalQuery;
    });

    test('returns PROJECT_NOT_FOUND when ProjectV2 lookup throws typed NOT_FOUND (#1624)', async () => {
        const notFoundError = new Error('Could not resolve to a ProjectV2');

        notFoundError.graphqlErrors = [{
            type   : 'NOT_FOUND',
            message: 'Could not resolve to a ProjectV2'
        }];

        let callCount = 0;

        GraphqlService.query = async () => {
            callCount++;
            throw notFoundError;
        };

        const result = await IssueService.getProjectV2Metadata(99999);

        expect(callCount).toBe(1);
        expect(result.code).toBe('PROJECT_NOT_FOUND');
    });
});
