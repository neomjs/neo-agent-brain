import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'IssueServiceSelfClaimTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect}                             from '@playwright/test';
import Neo                                        from 'neo.mjs/src/Neo.mjs';
import * as core                                  from 'neo.mjs/src/core/_export.mjs';
import {GET_ISSUE_ASSIGNEES, GET_REPO_OPEN_STOCK} from '../../../../../../ai/services/github-workflow/queries/issueQueries.mjs';
import {GET_VIEWER_PERMISSION}                    from '../../../../../../ai/services/github-workflow/queries/repositoryQueries.mjs';

test.describe('Neo.ai.services.github-workflow.IssueService — E.1 public-repo selfClaimReason guard (#3089)', () => {
    let IssueService, GraphqlService, RepositoryService;
    let origQuery, origRest, origGetViewerPermission, origPermissions, origVisibilities, origPermission, origLogin;

    test.beforeAll(async () => {
        GraphqlService    = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        RepositoryService = (await import('../../../../../../ai/services/github-workflow/RepositoryService.mjs')).default;
        IssueService      = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        origQuery               = GraphqlService.query.bind(GraphqlService);
        origRest                = GraphqlService.rest.bind(GraphqlService);
        origGetViewerPermission = RepositoryService.getViewerPermission.bind(RepositoryService);
        origPermission          = RepositoryService.viewerPermission;
        origPermissions         = new Map(RepositoryService.viewerPermissions);
        origVisibilities        = new Map(RepositoryService.repoVisibilities);
        origLogin               = RepositoryService.viewerLogin;
    });

    test.beforeEach(() => {
        RepositoryService.viewerPermission = null;
        RepositoryService.viewerPermissions.clear();
        RepositoryService.repoVisibilities.clear();
        RepositoryService.viewerLogin = null;
        RepositoryService.getViewerPermission = origGetViewerPermission;
    });

    test.afterAll(() => {
        GraphqlService.query                  = origQuery;
        GraphqlService.rest                   = origRest;
        RepositoryService.getViewerPermission = origGetViewerPermission;
        RepositoryService.viewerPermission    = origPermission;
        RepositoryService.viewerPermissions.clear();
        origPermissions.forEach((v, k) => RepositoryService.viewerPermissions.set(k, v));
        RepositoryService.repoVisibilities.clear();
        origVisibilities.forEach((v, k) => RepositoryService.repoVisibilities.set(k, v));
        RepositoryService.viewerLogin         = origLogin;
    });

    test('GraphQL queries carry isPrivate (and labels/id on GET_ISSUE_ASSIGNEES) with zero extra queries', () => {
        expect(GET_ISSUE_ASSIGNEES).toContain('isPrivate');
        expect(GET_ISSUE_ASSIGNEES).toContain('labels(first: 50)');
        expect(GET_ISSUE_ASSIGNEES).toContain('\n                id\n');
        expect(GET_REPO_OPEN_STOCK).toContain('isPrivate');
        expect(GET_VIEWER_PERMISSION).toContain('isPrivate');
    });

    test('createIssue on governed public repo rejects unreasoned maintainer seat, admits and persists footer with valid reason', async () => {
        let restPosts = 0;
        let lastPayload;

        RepositoryService.getViewerPermission = async () => ({permission: 'WRITE'});
        GraphqlService.query = async () => ({
            repository: {
                isPrivate   : false,
                issues      : {totalCount: 10},
                pullRequests: {totalCount: 5}
            }
        });
        GraphqlService.rest = async (method, path, body) => {
            if (method === 'GET' && path === '/user') return {login: 'neo-gemini-julia'};
            restPosts++;
            lastPayload = body;
            return {number: 25999, html_url: 'https://github.com/neomjs/neo/issues/25999'};
        };

        const refused = await IssueService.createIssue({
            repo     : 'neomjs/neo',
            title    : 'Unreasoned claim',
            body     : 'Details.',
            labels   : ['bug'],
            assignees: ['@me']
        });
        expect(refused.code).toBe('SELF_CLAIM_REASON_REQUIRED');
        expect(restPosts).toBe(0);

        const admitted = await IssueService.createIssue({
            repo           : 'neomjs/neo',
            title          : 'Reasoned claim',
            body           : 'Details.',
            labels         : ['bug'],
            assignees      : ['@me'],
            selfClaimReason: {category: 'live-blocker', detail: 'dev CI broken for all seats'}
        });
        expect(admitted.error).toBeUndefined();
        expect(admitted.issueNumber).toBe(25999);
        expect(admitted.selfClaimReason).toEqual({category: 'live-blocker', detail: 'dev CI broken for all seats'});
        expect(restPosts).toBe(1);
        expect(lastPayload.body).toContain('Self-claim reason: `live-blocker` — dev CI broken for all seats (assignees: `@neo-gemini-julia`)');
    });

    test('createIssue exempts epic carve-out, outside contributors, human operator, and unassigned default on public repos', async () => {
        const bodies = [];
        RepositoryService.getViewerPermission = async () => ({permission: 'WRITE'});
        GraphqlService.query = async () => ({
            repository: {isPrivate: false, issues: {totalCount: 10}, pullRequests: {totalCount: 5}}
        });
        GraphqlService.rest = async (method, path, body) => {
            if (method === 'GET' && path === '/user') return {login: 'neo-gemini-julia'};
            bodies.push(body);
            return {number: 26000 + bodies.length, html_url: 'https://github.com/neomjs/neo/issues/26001'};
        };

        const epic       = await IssueService.createIssue({repo: 'neomjs/neo', title: 'Epic', labels: ['epic'], assignees: ['@me']});
        const outsider   = await IssueService.createIssue({repo: 'neomjs/neo', title: 'Outsider', assignees: ['rodrigoDearo']});
        const operator   = await IssueService.createIssue({repo: 'neomjs/neo', title: 'Operator', assignees: ['tobiu']});
        const unassigned = await IssueService.createIssue({repo: 'neomjs/neo', title: 'Unassigned'});

        for (const r of [epic, outsider, operator, unassigned]) {
            expect(r.error).toBeUndefined();
            expect(r.selfClaimReason).toBeUndefined();
        }
        expect(bodies).toHaveLength(4);
        for (const b of bodies) expect(b.body).not.toContain('Self-claim reason:');
    });

    test('createIssue on ungoverned repos reads cached isPrivate from GET_VIEWER_PERMISSION with zero extra GraphQL calls', async () => {
        const queries = [];
        let   posts   = 0;

        GraphqlService.query = async (query, vars) => {
            queries.push({query, vars});
            return {
                viewer    : {login: 'neo-gemini-julia'},
                repository: {viewerPermission: 'WRITE', isPrivate: vars.repo === 'neo-stage'}
            };
        };
        GraphqlService.rest = async (method, path) => {
            if (method === 'GET' && path === '/user') return {login: 'neo-gemini-julia'};
            posts++;
            return {number: 3099, html_url: 'https://github.com/neomjs/neo-agent-brain/issues/3099'};
        };

        const publicRefused = await IssueService.createIssue({
            repo     : 'neomjs/neo-agent-brain',
            title    : 'Public ungoverned claim',
            assignees: ['@me']
        }, {registers: {}});
        expect(publicRefused.code).toBe('SELF_CLAIM_REASON_REQUIRED');
        expect(posts).toBe(0);
        expect(queries).toHaveLength(1);
        expect(queries[0].query).toBe(GET_VIEWER_PERMISSION);

        const privateAllowed = await IssueService.createIssue({
            repo     : 'neomjs/neo-stage',
            title    : 'Private repo work',
            assignees: ['@me']
        }, {registers: {}});
        expect(privateAllowed.error).toBeUndefined();
        expect(posts).toBe(1);
        expect(queries).toHaveLength(2);
    });

    test('createIssue fails closed when repository visibility is unreadable', async () => {
        let posts = 0;
        RepositoryService.getViewerPermission = async () => ({permission: 'WRITE'});
        GraphqlService.query = async () => ({repository: {issues: {totalCount: 10}, pullRequests: {totalCount: 5}}});
        GraphqlService.rest  = async (method, path) => {
            if (method === 'GET' && path === '/user') return {login: 'neo-gemini-julia'};
            posts++;
            return {number: 1, html_url: 'https://github.com/neomjs/neo/issues/1'};
        };

        const res = await IssueService.createIssue({repo: 'neomjs/neo', title: 'Unknown vis', assignees: ['@me']});
        expect(res.code).toBe('REPO_VISIBILITY_UNKNOWN');
        expect(posts).toBe(0);
    });

    test('manageIssueAssignees enforces E.1, persists audit comment reusing node ID, and honors epic/private/outsider/prospective carve-outs', async () => {
        let   patchCalls    = 0;
        const comments      = [];
        let   nodeIdLookups = 0;

        RepositoryService.getViewerPermission = async () => ({permission: 'WRITE'});
        GraphqlService.rest = async (method, path) => {
            if (method === 'GET' && path === '/user') return {login: 'neo-gemini-julia'};
            patchCalls++;
            return {};
        };

        // 1. Public non-epic leaf: refuses without selfClaimReason (zero PATCH)
        GraphqlService.query = async () => ({
            repository: {
                isPrivate: false,
                issue    : {id: 'I_pub_1', labels: {nodes: [{name: 'bug'}]}, assignees: {nodes: []}}
            }
        });
        const refused = await IssueService.manageIssueAssignees({
            repo        : 'neomjs/neo',
            issue_number: 25618,
            action      : 'add',
            assignees   : ['@me']
        });
        expect(refused.code).toBe('SELF_CLAIM_REASON_REQUIRED');
        expect(patchCalls).toBe(0);

        // 2. Public non-epic leaf with valid selfClaimReason: PATCH + audit comment reusing issue.id (0 GetIssueId calls)
        let fetchCount = 0;
        GraphqlService.query = async (query, vars) => {
            if (query === GET_ISSUE_ASSIGNEES) {
                fetchCount++;
                return {
                    repository: {
                        isPrivate: false,
                        issue    : {
                            id       : 'I_pub_1',
                            labels   : {nodes: [{name: 'enhancement'}]},
                            assignees: {nodes: fetchCount === 1 ? [] : [{login: 'neo-gemini-julia'}]}
                        }
                    }
                };
            }
            if (query.includes('GetIssueId')) { nodeIdLookups++; return {repository: {issue: {id: 'I_pub_1'}}}; }
            if (vars?.subjectId) { comments.push(vars); return {addComment: {commentEdge: {node: {id: 'IC_1'}}}}; }
            throw new Error('Unexpected query');
        };
        const admitted = await IssueService.manageIssueAssignees({
            repo           : 'neomjs/neo',
            issue_number   : 25618,
            action         : 'add',
            assignees      : ['@me'],
            selfClaimReason: {category: 'blocks-wave', detail: 'Engine Target 1a deploys first'}
        });
        expect(admitted.error).toBeUndefined();
        expect(admitted.selfClaimReason).toEqual({category: 'blocks-wave', detail: 'Engine Target 1a deploys first'});
        expect(patchCalls).toBe(1);
        expect(nodeIdLookups).toBe(0);
        expect(comments).toHaveLength(1);
        expect(comments[0].subjectId).toBe('I_pub_1');
        expect(comments[0].body).toContain('`[self-claim-reason]`');
        expect(comments[0].body).toContain('`blocks-wave`');
        expect(comments[0].body).toContain('Engine Target 1a deploys first');

        // 3. Public epic issue: exempt without selfClaimReason (zero audit comments)
        fetchCount = 0;
        GraphqlService.query = async () => {
            fetchCount++;
            return {
                repository: {
                    isPrivate: false,
                    issue    : {
                        id       : 'I_epic_1',
                        labels   : {nodes: [{name: 'epic'}]},
                        assignees: {nodes: fetchCount === 1 ? [] : [{login: 'neo-gemini-julia'}]}
                    }
                }
            };
        };
        const epicClaim = await IssueService.manageIssueAssignees({
            repo        : 'neomjs/neo',
            issue_number: 25617,
            action      : 'add',
            assignees   : ['@me']
        });
        expect(epicClaim.error).toBeUndefined();
        expect(epicClaim.selfClaimReason).toBeUndefined();
        expect(comments).toHaveLength(1);

        // 4. Prospective cutover: pre-existing seat + adding outside contributor needs no selfClaimReason
        fetchCount = 0;
        GraphqlService.query = async () => {
            fetchCount++;
            return {
                repository: {
                    isPrivate: false,
                    issue    : {
                        id       : 'I_legacy_1',
                        labels   : {nodes: [{name: 'bug'}]},
                        assignees: {nodes: fetchCount === 1 ? [{login: 'neo-gemini-julia'}] : [{login: 'neo-gemini-julia'}, {login: 'rodrigoDearo'}]}
                    }
                }
            };
        };
        const prospective = await IssueService.manageIssueAssignees({
            repo             : 'neomjs/neo',
            issue_number     : 25000,
            action           : 'add',
            requireUnassigned: false,
            assignees        : ['neo-gemini-julia', 'rodrigoDearo']
        });
        expect(prospective.error).toBeUndefined();
        expect(prospective.selfClaimReason).toBeUndefined();

        // 5. Audit comment write failure (e.g. secondary rate limit): assignment still succeeds,
        // selfClaimReason is omitted, and selfClaimAuditWarning surfaces exact manual comment text.
        fetchCount = 0;
        GraphqlService.query = async (query, vars) => {
            if (query === GET_ISSUE_ASSIGNEES) {
                fetchCount++;
                return {
                    repository: {
                        isPrivate: false,
                        issue    : {
                            id       : 'I_pub_rl',
                            labels   : {nodes: [{name: 'enhancement'}]},
                            assignees: {nodes: fetchCount === 1 ? [] : [{login: 'neo-gemini-julia'}]}
                        }
                    }
                };
            }
            if (vars?.subjectId) throw new Error('You have exceeded a secondary rate limit');
            throw new Error('Unexpected query');
        };
        const degraded = await IssueService.manageIssueAssignees({
            repo           : 'neomjs/neo',
            issue_number   : 25619,
            action         : 'add',
            assignees      : ['@me'],
            selfClaimReason: {category: 'blocks-wave', detail: 'why'}
        });
        expect(degraded.error).toBeUndefined();
        expect(degraded.verifiedAssignees).toEqual(['neo-gemini-julia']);
        expect(degraded.selfClaimReason).toBeUndefined();
        expect(degraded.selfClaimAuditWarning).toBeDefined();
        expect(degraded.selfClaimAuditWarning.error).toContain('secondary rate limit');
        expect(degraded.selfClaimAuditWarning.message).toContain('Post it manually');
        expect(degraded.selfClaimAuditWarning.commentBody).toContain('`[self-claim-reason]`');
        expect(degraded.selfClaimAuditWarning.commentBody).toContain('`blocks-wave`');
        expect(degraded.selfClaimAuditWarning.commentBody).toContain('why');

        // 6. Unreadable visibility fails closed
        GraphqlService.query = async () => ({
            repository: {issue: {id: 'I_unk', labels: {nodes: []}, assignees: {nodes: []}}}
        });
        const unknownVis = await IssueService.manageIssueAssignees({
            repo        : 'neomjs/neo',
            issue_number: 25618,
            action      : 'add',
            assignees   : ['neo-opus-grace']
        });
        expect(unknownVis.code).toBe('REPO_VISIBILITY_UNKNOWN');
    });

    test('OpenAPI exposes selfClaimReason separately from admissionException within <=1024 char tool descriptions', async () => {
        const {listTools} = await import('../../../../../../ai/mcp/server/github-workflow/toolService.mjs');
        const tools       = new Map(listTools().tools.map(t => [t.name, t]));

        for (const name of ['create_issue', 'manage_issue_assignees']) {
            const tool = tools.get(name);
            expect(tool, name).toBeTruthy();
            expect(tool.description.length, `${name} description length`).toBeLessThanOrEqual(1024);

            const schema = tool.inputSchema.properties.selfClaimReason;
            expect(schema, `${name}.selfClaimReason`).toBeTruthy();
            expect(schema.type).toBe('object');
            expect(schema.required).toEqual(['category', 'detail']);
            expect(schema.properties.category.enum).toEqual([
                'live-blocker',
                'blocks-wave',
                'maintainer-only-surface',
                'operator-directed'
            ]);
        }

        // Separate parameter from admissionException on create_issue
        expect(tools.get('create_issue').inputSchema.properties.admissionException).toBeTruthy();
    });
});
