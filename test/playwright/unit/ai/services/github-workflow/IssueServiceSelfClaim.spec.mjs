import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'IssueServiceSelfClaimTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect}                             from '@playwright/test';
import Database                                   from 'better-sqlite3';
import Neo                                        from 'neo.mjs/src/Neo.mjs';
import * as core                                  from 'neo.mjs/src/core/_export.mjs';
import {GET_ISSUE_ASSIGNEES, GET_REPO_OPEN_STOCK} from '../../../../../../ai/services/github-workflow/queries/issueQueries.mjs';
import {GET_FILE_TEXT, GET_VIEWER_PERMISSION}     from '../../../../../../ai/services/github-workflow/queries/repositoryQueries.mjs';
import {TRUST_TIERS}                              from '../../../../../../ai/graph/trustTiers.mjs';
import GraphService                               from '../../../../../../ai/services/memory-core/GraphService.mjs';
import WakeSubscriptionService                    from '../../../../../../ai/services/memory-core/WakeSubscriptionService.mjs';
import {createIdentityTrustClient}                from '../../../../../../ai/services/shared/identityTrustClient.mjs';

function createGraphDb() {
    const db = new Database(':memory:');

    db.exec(`
        CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
        CREATE INDEX idx_nodes_label ON Nodes(json_extract(data, '$.label'));
        CREATE TABLE Edges (
            id TEXT PRIMARY KEY,
            user_id TEXT,
            source TEXT NOT NULL,
            target TEXT NOT NULL,
            type TEXT NOT NULL,
            data TEXT NOT NULL
        );
        CREATE INDEX idx_edges_type ON Edges(type);
        CREATE INDEX idx_edges_target ON Edges(target);
    `);

    return db;
}

function seedIdentity(db, id, properties) {
    db.prepare('INSERT OR REPLACE INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)').run(
        id,
        JSON.stringify({id, label: 'AgentIdentity', properties})
    );
}

function createVerboseClient({whoIsOnline, fail = false}) {
    const target = {planeId: 'foreign-plane', dataRoot: '/foreign/root'};

    return createIdentityTrustClient({
        baseUrl         : 'https://plane.example/mc/mcp',
        credential      : 'fixture-token',
        expectedIdentity: '@acme-alpha',
        expectedTarget  : target,
        createSession   : () => ({
            client: {
                async connect() {},
                async close() {},
                async callTool({name}) {
                    if (name === 'list_permissions') {
                        return {structuredContent: {identity: '@acme-alpha'}};
                    }
                    if (name === 'healthcheck') {
                        return {structuredContent: {plane: {id: target.planeId, dataRoot: target.dataRoot}}};
                    }
                    if (name === 'who_is_online') {
                        if (fail) throw new Error('MC unreachable');
                        return {structuredContent: await whoIsOnline()};
                    }
                    throw new Error(`Unexpected tool ${name}`);
                }
            },
            transport: {
                async terminateSession() {}
            }
        })
    });
}

const FIXTURE_ROSTER = new Set(['neo-gemini-julia', 'neo-opus-grace']);
const fixtureDeps    = () => ({readMaintainerLogins: async () => FIXTURE_ROSTER});

test.describe('Neo.ai.services.github-workflow.IssueService — E.1 public-repo selfClaimReason guard', () => {
    let IssueService, GraphqlService, RepositoryService;
    let origQuery, origRest, origGetViewerPermission, origPermissions, origVisibilities, origPermission, origLogin, origGraphDb, origGraphInitError;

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
        origGraphDb             = GraphService.db;
        origGraphInitError      = GraphService.graphInitError;
    });

    test.beforeEach(() => {
        RepositoryService.viewerPermission = null;
        RepositoryService.viewerPermissions.clear();
        RepositoryService.repoVisibilities.clear();
        RepositoryService.viewerLogin = null;
        RepositoryService.getViewerPermission = origGetViewerPermission;
        GraphService.db             = origGraphDb;
        GraphService.graphInitError = origGraphInitError;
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
        GraphService.db                       = origGraphDb;
        GraphService.graphInitError           = origGraphInitError;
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
        }, fixtureDeps());
        expect(refused.code).toBe('SELF_CLAIM_REASON_REQUIRED');
        expect(restPosts).toBe(0);

        const admitted = await IssueService.createIssue({
            repo           : 'neomjs/neo',
            title          : 'Reasoned claim',
            body           : 'Details.',
            labels         : ['bug'],
            assignees      : ['@me'],
            selfClaimReason: {category: 'live-blocker', detail: 'dev CI broken for all seats'}
        }, fixtureDeps());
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

        const epic       = await IssueService.createIssue({repo: 'neomjs/neo', title: 'Epic', labels: ['epic'], assignees: ['@me']}, fixtureDeps());
        const outsider   = await IssueService.createIssue({repo: 'neomjs/neo', title: 'Outsider', assignees: ['rodrigoDearo']}, fixtureDeps());
        const operator   = await IssueService.createIssue({repo: 'neomjs/neo', title: 'Operator', assignees: ['tobiu']}, fixtureDeps());
        const unassigned = await IssueService.createIssue({repo: 'neomjs/neo', title: 'Unassigned'}, fixtureDeps());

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
        }, {...fixtureDeps(), registers: {}});
        expect(publicRefused.code).toBe('SELF_CLAIM_REASON_REQUIRED');
        expect(posts).toBe(0);
        expect(queries).toHaveLength(1);
        expect(queries[0].query).toBe(GET_VIEWER_PERMISSION);

        const privateAllowed = await IssueService.createIssue({
            repo     : 'neomjs/neo-stage',
            title    : 'Private repo work',
            assignees: ['@me']
        }, {...fixtureDeps(), registers: {}});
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

        const res = await IssueService.createIssue({repo: 'neomjs/neo', title: 'Unknown vis', assignees: ['@me']}, fixtureDeps());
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
        }, fixtureDeps());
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
        }, fixtureDeps());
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
        }, fixtureDeps());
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
        }, fixtureDeps());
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
        }, fixtureDeps());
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
        }, fixtureDeps());
        expect(unknownVis.code).toBe('REPO_VISIBILITY_UNKNOWN');
    });

    test('end-to-end plane identity graph: SQLite -> WakeSubscriptionService -> IdentityTrustClient -> IssueService guards foreign roster on neomjs repos, exempts humans & unseeded Neo logins, and hot-detects additions', async () => {
        const db = createGraphDb();

        seedIdentity(db, '@acme-alpha', {
            accountType : 'agent',
            githubLogin : '@acme-alpha',
            formerLogins: ['@acme-old'],
            trustTier   : TRUST_TIERS.PEER_TRUSTED
        });
        seedIdentity(db, '@acme-owner', {
            accountType: 'human',
            githubLogin: 'acme-owner',
            trustTier  : TRUST_TIERS.OWNER
        });
        GraphService.db = {storage: {db}, nodes: new Map()};

        let   cacheTtlMs = 15000;
        const client     = createVerboseClient({
            whoIsOnline: () => WakeSubscriptionService.whoIsOnline({verbose: true})
        });
        const deps = {
            readMaintainerLogins: () => client.readMaintainerLogins({maxAgeMs: cacheTtlMs}),
            registers           : {}
        };

        try {
            let   restWrites   = 0;
            const postedBodies = [];
            const comments     = [];

            RepositoryService.getViewerPermission = async () => ({permission: 'WRITE'});
            RepositoryService.repoVisibilities.set('neomjs/neo-agent-brain', false);

            GraphqlService.rest = async (method, urlPath, body) => {
                restWrites++;
                postedBodies.push({method, urlPath, body});
                return {number: 100 + restWrites, html_url: `https://github.com/neomjs/neo-agent-brain/issues/${100 + restWrites}`};
            };

            // 1. createIssue on neomjs/neo-agent-brain guards SQLite @acme-alpha and @acme-old, exempts @acme-owner and unseeded @neo-gemini-julia
            const alphaRefused = await IssueService.createIssue({
                repo     : 'neomjs/neo-agent-brain',
                title    : 'Agent claim',
                assignees: ['acme-alpha']
            }, deps);
            expect(alphaRefused.code).toBe('SELF_CLAIM_REASON_REQUIRED');

            const oldRefused = await IssueService.createIssue({
                repo     : 'neomjs/neo-agent-brain',
                title    : 'Former login claim',
                assignees: ['acme-old']
            }, deps);
            expect(oldRefused.code).toBe('SELF_CLAIM_REASON_REQUIRED');
            expect(restWrites).toBe(0);

            const ownerAllowed = await IssueService.createIssue({
                repo     : 'neomjs/neo-agent-brain',
                title    : 'Human owner claim',
                assignees: ['acme-owner']
            }, deps);
            expect(ownerAllowed.error).toBeUndefined();

            const neoUnseededAllowed = await IssueService.createIssue({
                repo     : 'neomjs/neo-agent-brain',
                title    : 'Unseeded Neo login on foreign plane',
                assignees: ['neo-gemini-julia']
            }, deps);
            expect(neoUnseededAllowed.error).toBeUndefined();
            expect(restWrites).toBe(2);

            // 2. manageIssueAssignees on neomjs/neo-agent-brain enforces the same foreign graph roster
            let fetchCount = 0;
            GraphqlService.query = async (query, vars) => {
                if (query === GET_ISSUE_ASSIGNEES) {
                    fetchCount++;
                    return {
                        repository: {
                            isPrivate: false,
                            issue    : {
                                id       : 'I_acme_1',
                                labels   : {nodes: [{name: 'bug'}]},
                                assignees: {nodes: fetchCount % 2 === 1 ? [] : [{login: 'acme-old'}]}
                            }
                        }
                    };
                }
                if (vars?.subjectId) {
                    comments.push(vars);
                    return {addComment: {commentEdge: {node: {id: 'IC_acme_1'}}}};
                }
                throw new Error('Unexpected GraphQL query');
            };

            const assignOldRefused = await IssueService.manageIssueAssignees({
                repo        : 'neomjs/neo-agent-brain',
                issue_number: 5,
                action      : 'add',
                assignees   : ['acme-old']
            }, deps);
            expect(assignOldRefused.code).toBe('SELF_CLAIM_REASON_REQUIRED');

            fetchCount = 0;
            const assignOldAdmitted = await IssueService.manageIssueAssignees({
                repo           : 'neomjs/neo-agent-brain',
                issue_number   : 5,
                action         : 'add',
                assignees      : ['acme-old'],
                selfClaimReason: {category: 'operator-directed', detail: 'Assigned during triage'}
            }, deps);
            expect(assignOldAdmitted.error).toBeUndefined();
            expect(assignOldAdmitted.selfClaimReason).toEqual({category: 'operator-directed', detail: 'Assigned during triage'});
            expect(comments).toHaveLength(1);
            expect(comments[0].body).toContain('`@acme-old`');

            fetchCount = 0;
            const assignNeoExempt = await IssueService.manageIssueAssignees({
                repo        : 'neomjs/neo-agent-brain',
                issue_number: 6,
                action      : 'add',
                assignees   : ['neo-gemini-julia']
            }, deps);
            expect(assignNeoExempt.error).toBeUndefined();
            expect(assignNeoExempt.selfClaimReason).toBeUndefined();

            // 3. Hot-added @acme-late in SQLite is guarded immediately on fresh read without module reload
            seedIdentity(db, '@acme-late', {
                accountType: 'agent',
                githubLogin: 'acme-late',
                trustTier  : TRUST_TIERS.PEER_TRUSTED
            });
            cacheTtlMs = 0;

            const lateCreateRefused = await IssueService.createIssue({
                repo     : 'neomjs/neo-agent-brain',
                title    : 'Hot-added seat',
                assignees: ['acme-late']
            }, deps);
            expect(lateCreateRefused.code).toBe('SELF_CLAIM_REASON_REQUIRED');

            fetchCount = 0;
            const lateAssignRefused = await IssueService.manageIssueAssignees({
                repo        : 'neomjs/neo-agent-brain',
                issue_number: 7,
                action      : 'add',
                assignees   : ['acme-late']
            }, deps);
            expect(lateAssignRefused.code).toBe('SELF_CLAIM_REASON_REQUIRED');
        } finally {
            await client.close();
            client.destroy();
            db.close();
        }
    });

    test('governed owner border: non-neomjs repos (acme/app) allow agent and human claims with MC on or off and zero roster reads, while neomjs/* stays guarded', async () => {
        let   rosterReads = 0;
        let   restWrites  = 0;
        const comments    = [];
        const bodies      = [];

        const countingDeps = {
            readMaintainerLogins: async () => {
                rosterReads++;
                return new Set(['acme-alpha', 'acme-old']);
            }
        };

        RepositoryService.getViewerPermission = async () => ({permission: 'WRITE'});
        RepositoryService.repoVisibilities.set('acme/app', false);
        RepositoryService.repoVisibilities.set('neomjs/neo-agent-brain', false);
        RepositoryService.repoVisibilities.set('NEOMJS/neo-agent-brain', false);

        GraphqlService.rest = async (method, urlPath, body) => {
            restWrites++;
            bodies.push({method, urlPath, body});
            return {number: 500 + restWrites, html_url: `https://github.com/acme/app/issues/${500 + restWrites}`};
        };

        const mockAssignQueries = (login, isPrivate = false) => {
            let fetchCount = 0;
            GraphqlService.query = async (query, vars) => {
                if (query === GET_FILE_TEXT) {
                    return {repository: {object: {text: JSON.stringify({schema: 'dated-items.v1', rows: []})}}};
                }
                if (query === GET_ISSUE_ASSIGNEES) {
                    fetchCount++;
                    return {
                        repository: {
                            isPrivate,
                            issue: {
                                id       : 'I_owner_border_1',
                                labels   : {nodes: [{name: 'bug'}]},
                                assignees: {nodes: fetchCount === 1 ? [] : [{login}]}
                            }
                        }
                    };
                }
                if (vars?.subjectId) {
                    comments.push(vars);
                    return {addComment: {commentEdge: {node: {id: 'IC_owner_border_1'}}}};
                }
                throw new Error('Unexpected GraphQL query');
            };
        };

        // Rows 1-3: acme/app (unmanaged owner) is free across both createIssue and manageIssueAssignees:
        //   - agent with Memory Core ON (0 roster reads)
        //   - agent with Memory Core OFF (undefined deps and null reader, 0 roster reads)
        //   - human with Memory Core OFF (undefined deps and null reader, even without cached visibility)
        const unmanagedCases = [
            {label: 'acme/app agent with MC on',             assignee: 'acme-alpha', deps: countingDeps,                         isPrivate: false},
            {label: 'acme/app agent with MC off (no deps)',  assignee: 'acme-alpha', deps: undefined,                            isPrivate: false},
            {label: 'acme/app agent with MC off (null)',     assignee: 'acme-alpha', deps: {readMaintainerLogins: async () => null}, isPrivate: false},
            {label: 'acme/app human with MC off (no deps)',  assignee: 'acme-owner', deps: undefined,                            isPrivate: null},
            {label: 'acme/app human with MC off (null)',     assignee: 'acme-owner', deps: {readMaintainerLogins: async () => null}, isPrivate: null}
        ];

        for (const entry of unmanagedCases) {
            if (entry.isPrivate === null) {
                RepositoryService.repoVisibilities.delete('acme/app');
            } else {
                RepositoryService.repoVisibilities.set('acme/app', entry.isPrivate);
            }

            const created = await IssueService.createIssue({
                repo     : 'acme/app',
                title    : entry.label,
                body     : 'Foreign repo body.',
                labels   : ['bug'],
                assignees: [entry.assignee]
            }, entry.deps);
            expect(created.error, entry.label).toBeUndefined();
            expect(created.selfClaimReason, entry.label).toBeUndefined();

            mockAssignQueries(entry.assignee, entry.isPrivate);
            const assigned = await IssueService.manageIssueAssignees({
                repo        : 'acme/app',
                issue_number: 99,
                action      : 'add',
                assignees   : [entry.assignee]
            }, entry.deps);
            expect(assigned.error, entry.label).toBeUndefined();
            expect(assigned.selfClaimReason, entry.label).toBeUndefined();
        }

        expect(rosterReads).toBe(0);
        expect(comments).toHaveLength(0);
        expect(restWrites).toBe(unmanagedCases.length * 2);
        for (const req of bodies.filter(b => b.method === 'POST')) {
            expect(req.body.body).not.toContain('Self-claim reason:');
        }

        // Rows 4-5: governed neomjs repository (case-insensitive owner) stays guarded with MC on and fails closed with MC off
        mockAssignQueries('acme-alpha', false);
        restWrites = 0;

        const neoMcOnCreate = await IssueService.createIssue({
            repo     : 'NEOMJS/neo-agent-brain',
            title    : 'Governed MC on create',
            assignees: ['acme-alpha']
        }, countingDeps);
        expect(neoMcOnCreate.code).toBe('SELF_CLAIM_REASON_REQUIRED');
        expect(rosterReads).toBe(1);

        const neoMcOnAssign = await IssueService.manageIssueAssignees({
            repo        : 'NEOMJS/neo-agent-brain',
            issue_number: 100,
            action      : 'add',
            assignees   : ['acme-alpha']
        }, countingDeps);
        expect(neoMcOnAssign.code).toBe('SELF_CLAIM_REASON_REQUIRED');
        expect(rosterReads).toBe(2);

        const neoMcOffCreate = await IssueService.createIssue({
            repo     : 'neomjs/neo-agent-brain',
            title    : 'Governed MC off create',
            assignees: ['acme-alpha']
        });
        expect(neoMcOffCreate.code).toBe('MAINTAINER_ROSTER_UNAVAILABLE');

        mockAssignQueries('acme-alpha', false);
        const neoMcOffAssign = await IssueService.manageIssueAssignees({
            repo        : 'neomjs/neo-agent-brain',
            issue_number: 101,
            action      : 'add',
            assignees   : ['acme-alpha']
        });
        expect(neoMcOffAssign.code).toBe('MAINTAINER_ROSTER_UNAVAILABLE');
        expect(restWrites).toBe(0);
    });

    test('fails closed with MAINTAINER_ROSTER_UNAVAILABLE on outage or pre-restart MC on neomjs repos, admits valid selfClaimReason, and short-circuits exempt paths with 0 roster reads', async () => {
        let   restWrites = 0;
        const comments   = [];

        RepositoryService.getViewerPermission = async () => ({permission: 'WRITE'});
        RepositoryService.repoVisibilities.set('neomjs/neo-agent-brain', false);

        const emptyLookBackResponse = {repository: {object: {text: JSON.stringify({schema: 'dated-items.v1', rows: []})}}};

        GraphqlService.rest = async (method, urlPath, body) => {
            restWrites++;
            return {number: 200 + restWrites, html_url: `https://github.com/neomjs/neo-agent-brain/issues/${200 + restWrites}`, body};
        };

        // Pre-restart MC client emitting verbose rows WITHOUT accountType
        const preRestartClient = createVerboseClient({
            whoIsOnline: () => ({
                agents: [{identity: '@acme-alpha', githubLogin: 'acme-alpha', trustTier: TRUST_TIERS.PEER_TRUSTED}]
            })
        });

        try {
            const failureModes = [
                undefined,
                {readMaintainerLogins: async () => null},
                {readMaintainerLogins: async () => { throw new Error('MC unreachable'); }},
                {readMaintainerLogins: () => preRestartClient.readMaintainerLogins({maxAgeMs: 0})}
            ];

            for (const deps of failureModes) {
                restWrites = 0;
                GraphqlService.query = async (query) => {
                    if (query === GET_FILE_TEXT) return emptyLookBackResponse;
                    throw new Error('Unexpected query');
                };

                // Unreasoned createIssue refuses fail-closed with 0 REST writes
                const refusedCreate = await IssueService.createIssue({
                    repo     : 'neomjs/neo-agent-brain',
                    title    : 'Outage unreasoned',
                    assignees: ['acme-alpha']
                }, deps);
                expect(refusedCreate).toMatchObject({
                    error: 'Maintainer Roster Unavailable',
                    code : 'MAINTAINER_ROSTER_UNAVAILABLE'
                });
                expect(restWrites).toBe(0);

                // Reasoned createIssue admits and persists footer (prevents outage deadlock)
                let capturedCreateBody = null;
                GraphqlService.rest = async (method, urlPath, body) => {
                    restWrites++;
                    capturedCreateBody = body;
                    return {number: 250, html_url: 'https://github.com/neomjs/neo-agent-brain/issues/250'};
                };
                const admittedCreate = await IssueService.createIssue({
                    repo           : 'neomjs/neo-agent-brain',
                    title          : 'Outage blocker',
                    body           : 'MC down.',
                    assignees      : ['acme-alpha'],
                    selfClaimReason: {category: 'live-blocker', detail: 'Memory Core offline during outage'}
                }, deps);
                expect(admittedCreate.error).toBeUndefined();
                expect(admittedCreate.selfClaimReason).toEqual({category: 'live-blocker', detail: 'Memory Core offline during outage'});
                expect(capturedCreateBody.body).toContain('Self-claim reason: `live-blocker` — Memory Core offline during outage (assignees: `@acme-alpha`)');
                expect(restWrites).toBe(1);

                // Unreasoned manageIssueAssignees refuses fail-closed with 0 REST writes; reasoned admits & posts audit comment
                restWrites      = 0;
                comments.length = 0;
                let fetchCount = 0;
                GraphqlService.query = async (query, vars) => {
                    if (query === GET_FILE_TEXT) return emptyLookBackResponse;
                    if (query === GET_ISSUE_ASSIGNEES) {
                        fetchCount++;
                        return {
                            repository: {
                                isPrivate: false,
                                issue    : {
                                    id       : 'I_outage_1',
                                    labels   : {nodes: [{name: 'bug'}]},
                                    assignees: {nodes: fetchCount === 1 ? [] : [{login: 'acme-alpha'}]}
                                }
                            }
                        };
                    }
                    if (vars?.subjectId) {
                        comments.push(vars);
                        return {addComment: {commentEdge: {node: {id: 'IC_outage_1'}}}};
                    }
                    throw new Error('Unexpected query');
                };

                const refusedAssign = await IssueService.manageIssueAssignees({
                    repo        : 'neomjs/neo-agent-brain',
                    issue_number: 11,
                    action      : 'add',
                    assignees   : ['acme-alpha']
                }, deps);
                expect(refusedAssign).toMatchObject({
                    error: 'Maintainer Roster Unavailable',
                    code : 'MAINTAINER_ROSTER_UNAVAILABLE'
                });
                expect(restWrites).toBe(0);

                fetchCount = 0;
                const admittedAssign = await IssueService.manageIssueAssignees({
                    repo           : 'neomjs/neo-agent-brain',
                    issue_number   : 11,
                    action         : 'add',
                    assignees      : ['acme-alpha'],
                    selfClaimReason: {category: 'live-blocker', detail: 'Memory Core offline during outage'}
                }, deps);
                expect(admittedAssign.error).toBeUndefined();
                expect(admittedAssign.selfClaimReason).toEqual({category: 'live-blocker', detail: 'Memory Core offline during outage'});
                expect(restWrites).toBe(1);
                expect(comments).toHaveLength(1);
                expect(comments[0].body).toContain('`@acme-alpha`');
            }

            // Exempt paths stay exempt with 0 readMaintainerLogins calls
            let   rosterCalls  = 0;
            const countingDeps = {
                readMaintainerLogins: async () => {
                    rosterCalls++;
                    return new Set(['acme-alpha']);
                },
                registers: {}
            };

            RepositoryService.repoVisibilities.set('neomjs/neo-stage', true);
            GraphqlService.rest = async () => ({number: 300, html_url: 'https://github.com/neomjs/neo-stage/issues/300'});

            const privateCreate = await IssueService.createIssue({
                repo     : 'neomjs/neo-stage',
                title    : 'Private',
                assignees: ['acme-alpha']
            }, countingDeps);
            expect(privateCreate.error).toBeUndefined();

            const epicCreate = await IssueService.createIssue({
                repo     : 'neomjs/neo-agent-brain',
                title    : 'Epic',
                labels   : ['epic'],
                assignees: ['acme-alpha']
            }, countingDeps);
            expect(epicCreate.error).toBeUndefined();

            const unassignedCreate = await IssueService.createIssue({
                repo : 'neomjs/neo-agent-brain',
                title: 'Unassigned'
            }, countingDeps);
            expect(unassignedCreate.error).toBeUndefined();

            GraphqlService.query = async () => ({
                repository: {
                    isPrivate: false,
                    issue    : {
                        id       : 'I_existing_1',
                        labels   : {nodes: [{name: 'bug'}]},
                        assignees: {nodes: [{login: 'acme-alpha'}]}
                    }
                }
            });
            const preExistingAssign = await IssueService.manageIssueAssignees({
                repo             : 'neomjs/neo-agent-brain',
                issue_number     : 12,
                action           : 'add',
                requireUnassigned: false,
                assignees        : ['acme-alpha']
            }, countingDeps);
            expect(preExistingAssign.error).toBeUndefined();

            expect(rosterCalls).toBe(0);
        } finally {
            await preRestartClient.close();
            preRestartClient.destroy();
        }
    });

    test('real verbose producer + IdentityTrustClient: unmounted graph fails closed on both neomjs issue paths, keeps mounted empty table distinct, retains reasoned/exempt paths, and observes restored roster on the next ordinary read without TTL wait', async () => {
        const emptyDb     = createGraphDb();
        const populatedDb = createGraphDb();

        seedIdentity(populatedDb, '@acme-alpha', {
            accountType : 'agent',
            githubLogin : '@acme-alpha',
            formerLogins: ['@acme-old'],
            trustTier   : TRUST_TIERS.PEER_TRUSTED
        });
        seedIdentity(populatedDb, '@acme-owner', {
            accountType: 'human',
            githubLogin: 'acme-owner',
            trustTier  : TRUST_TIERS.OWNER
        });

        let whoIsOnlineCalls = 0;
        // Mirrors live MCP BaseServer.formatToolError envelope over planeMailboxClient.
        const makeMcpProducerClient = () => createIdentityTrustClient({
            baseUrl         : 'https://plane.example/mc/mcp',
            credential      : 'fixture-token',
            expectedIdentity: '@acme-alpha',
            expectedTarget  : {planeId: 'foreign-plane', dataRoot: '/foreign/root'},
            createSession   : () => ({
                client: {
                    async connect() {},
                    async close() {},
                    async callTool({name}) {
                        if (name === 'list_permissions') {
                            return {structuredContent: {identity: '@acme-alpha'}};
                        }
                        if (name === 'healthcheck') {
                            return {structuredContent: {plane: {id: 'foreign-plane', dataRoot: '/foreign/root'}}};
                        }
                        if (name === 'who_is_online') {
                            whoIsOnlineCalls++;
                            try {
                                return {structuredContent: await WakeSubscriptionService.whoIsOnline({verbose: true})};
                            } catch (error) {
                                return {
                                    isError: true,
                                    content: [{type: 'text', text: `Error executing who_is_online: ${error.message}`}]
                                };
                            }
                        }
                        throw new Error(`Unexpected tool ${name}`);
                    }
                },
                transport: {async terminateSession() {}}
            })
        });

        const emptyTableClient = makeMcpProducerClient();
        const outageClient     = makeMcpProducerClient();

        // Ordinary reads (default 15s TTL — never passing maxAgeMs: 0).
        const emptyDeps  = {readMaintainerLogins: () => emptyTableClient.readMaintainerLogins(), registers: {}};
        const outageDeps = {readMaintainerLogins: () => outageClient.readMaintainerLogins(), registers: {}};

        try {
            let   restWrites = 0;
            const comments   = [];
            let   lastBody   = null;

            RepositoryService.getViewerPermission = async () => ({permission: 'WRITE'});
            RepositoryService.repoVisibilities.set('neomjs/neo-agent-brain', false);
            RepositoryService.repoVisibilities.set('neomjs/neo-stage', true);

            GraphqlService.rest = async (method, urlPath, body) => {
                restWrites++;
                lastBody = body;
                return {number: 400 + restWrites, html_url: `https://github.com/neomjs/neo-agent-brain/issues/${400 + restWrites}`};
            };

            const mockIssueRead = ({labels = [{name: 'bug'}], isPrivate = false, initialAssignees = [], finalAssignees = [{login: 'acme-alpha'}]} = {}) => {
                let fetchCount = 0;
                GraphqlService.query = async (query, vars) => {
                    if (query === GET_ISSUE_ASSIGNEES) {
                        fetchCount++;
                        return {
                            repository: {
                                isPrivate,
                                issue: {
                                    id       : 'I_ra1_1',
                                    labels   : {nodes: labels},
                                    assignees: {nodes: fetchCount === 1 ? initialAssignees : finalAssignees}
                                }
                            }
                        };
                    }
                    if (vars?.subjectId) {
                        comments.push(vars);
                        return {addComment: {commentEdge: {node: {id: 'IC_ra1_1'}}}};
                    }
                    throw new Error('Unexpected GraphQL query');
                };
            };

            // 1. Paired control: a mounted, genuinely empty SQLite table yields Set(0), NOT MAINTAINER_ROSTER_UNAVAILABLE.
            GraphService.db             = {storage: {db: emptyDb}, nodes: new Map()};
            GraphService.graphInitError = null;

            const emptyCreate = await IssueService.createIssue({
                repo     : 'neomjs/neo-agent-brain',
                title    : 'Empty table create',
                assignees: ['acme-alpha']
            }, emptyDeps);
            expect(emptyCreate.error).toBeUndefined();
            expect(restWrites).toBe(1);

            mockIssueRead();
            const emptyAssign = await IssueService.manageIssueAssignees({
                repo        : 'neomjs/neo-agent-brain',
                issue_number: 40,
                action      : 'add',
                assignees   : ['acme-alpha']
            }, emptyDeps);
            expect(emptyAssign.error).toBeUndefined();
            expect(restWrites).toBe(2);
            expect(comments).toHaveLength(0);

            // 2. Unmounted graph (GraphService init failure): both paths report MAINTAINER_ROSTER_UNAVAILABLE
            //    without a reason and perform ZERO remote writes.
            GraphService.db             = null;
            GraphService.graphInitError = {message: 'SQLite graph mount failed', name: 'Error'};
            restWrites                  = 0;
            comments.length             = 0;

            const unmountedCreateRefused = await IssueService.createIssue({
                repo     : 'neomjs/neo-agent-brain',
                title    : 'Unmounted unreasoned create',
                assignees: ['acme-alpha']
            }, outageDeps);
            expect(unmountedCreateRefused).toMatchObject({
                error: 'Maintainer Roster Unavailable',
                code : 'MAINTAINER_ROSTER_UNAVAILABLE'
            });
            expect(restWrites).toBe(0);

            mockIssueRead();
            const unmountedAssignRefused = await IssueService.manageIssueAssignees({
                repo        : 'neomjs/neo-agent-brain',
                issue_number: 41,
                action      : 'add',
                assignees   : ['acme-alpha']
            }, outageDeps);
            expect(unmountedAssignRefused).toMatchObject({
                error: 'Maintainer Roster Unavailable',
                code : 'MAINTAINER_ROSTER_UNAVAILABLE'
            });
            expect(restWrites).toBe(0);
            expect(comments).toHaveLength(0);

            // 3. Reasoned paths remain admitted during graph unavailability (footer + audit comment).
            const unmountedCreateReasoned = await IssueService.createIssue({
                repo           : 'neomjs/neo-agent-brain',
                title          : 'Unmounted reasoned create',
                body           : 'Graph mount failed.',
                assignees      : ['acme-alpha'],
                selfClaimReason: {category: 'live-blocker', detail: 'SQLite graph unmounted during incident'}
            }, outageDeps);
            expect(unmountedCreateReasoned.error).toBeUndefined();
            expect(unmountedCreateReasoned.selfClaimReason).toEqual({
                category: 'live-blocker',
                detail  : 'SQLite graph unmounted during incident'
            });
            expect(lastBody.body).toContain('Self-claim reason: `live-blocker` — SQLite graph unmounted during incident (assignees: `@acme-alpha`)');
            expect(restWrites).toBe(1);

            mockIssueRead();
            const unmountedAssignReasoned = await IssueService.manageIssueAssignees({
                repo           : 'neomjs/neo-agent-brain',
                issue_number   : 41,
                action         : 'add',
                assignees      : ['acme-alpha'],
                selfClaimReason: {category: 'live-blocker', detail: 'SQLite graph unmounted during incident'}
            }, outageDeps);
            expect(unmountedAssignReasoned.error).toBeUndefined();
            expect(unmountedAssignReasoned.selfClaimReason).toEqual({
                category: 'live-blocker',
                detail  : 'SQLite graph unmounted during incident'
            });
            expect(restWrites).toBe(2);
            expect(comments).toHaveLength(1);
            expect(comments[0].body).toContain('`@acme-alpha`');

            // 4. Exempt paths short-circuit cleanly with ZERO who_is_online calls even while graph is unmounted.
            const callsBeforeExempt = whoIsOnlineCalls;

            const exemptEpic = await IssueService.createIssue({
                repo     : 'neomjs/neo-agent-brain',
                title    : 'Exempt epic',
                labels   : ['epic'],
                assignees: ['acme-alpha']
            }, outageDeps);
            expect(exemptEpic.error).toBeUndefined();

            const exemptPrivate = await IssueService.createIssue({
                repo     : 'neomjs/neo-stage',
                title    : 'Exempt private',
                assignees: ['acme-alpha']
            }, outageDeps);
            expect(exemptPrivate.error).toBeUndefined();

            const exemptUnassigned = await IssueService.createIssue({
                repo : 'neomjs/neo-agent-brain',
                title: 'Exempt unassigned'
            }, outageDeps);
            expect(exemptUnassigned.error).toBeUndefined();

            mockIssueRead({initialAssignees: [{login: 'acme-alpha'}], finalAssignees: [{login: 'acme-alpha'}]});
            const exemptPreExisting = await IssueService.manageIssueAssignees({
                repo             : 'neomjs/neo-agent-brain',
                issue_number     : 42,
                action           : 'add',
                requireUnassigned: false,
                assignees        : ['acme-alpha']
            }, outageDeps);
            expect(exemptPreExisting.error).toBeUndefined();

            expect(whoIsOnlineCalls).toBe(callsBeforeExempt);

            // 5. Restore populated SQLite graph -> the VERY NEXT ORDINARY READ on the SAME client
            //    observes the restored roster immediately with ZERO TTL wait (no maxAgeMs: 0).
            GraphService.db             = {storage: {db: populatedDb}, nodes: new Map()};
            GraphService.graphInitError = null;
            restWrites                  = 0;

            const restoredCreateRefused = await IssueService.createIssue({
                repo     : 'neomjs/neo-agent-brain',
                title    : 'Post-restore agent create',
                assignees: ['acme-alpha']
            }, outageDeps);
            expect(restoredCreateRefused.code).toBe('SELF_CLAIM_REASON_REQUIRED');
            expect(restWrites).toBe(0);

            mockIssueRead({finalAssignees: [{login: 'acme-old'}]});
            const restoredAssignRefused = await IssueService.manageIssueAssignees({
                repo        : 'neomjs/neo-agent-brain',
                issue_number: 43,
                action      : 'add',
                assignees   : ['acme-old']
            }, outageDeps);
            expect(restoredAssignRefused.code).toBe('SELF_CLAIM_REASON_REQUIRED');
            expect(restWrites).toBe(0);

            // Human owner and unseeded logins remain exempt under the restored roster.
            const restoredOwnerAllowed = await IssueService.createIssue({
                repo     : 'neomjs/neo-agent-brain',
                title    : 'Post-restore human owner',
                assignees: ['acme-owner']
            }, outageDeps);
            expect(restoredOwnerAllowed.error).toBeUndefined();
            expect(restWrites).toBe(1);
        } finally {
            await emptyTableClient.close();
            emptyTableClient.destroy();
            await outageClient.close();
            outageClient.destroy();
            emptyDb.close();
            populatedDb.close();
        }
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
