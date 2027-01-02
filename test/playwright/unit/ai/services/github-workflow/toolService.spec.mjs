import {setup} from '../../../../setup.mjs';

const appName = 'ToolServiceTest';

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

// Bootstrap parity: importing toolService.mjs chains to Neo service
// classes that require Neo.gatekeep (Compare.mjs:166). The setup() call only configures
// Neo; the augmentation happens via these imports — mirrors the existing AI unit-test
// pattern (e.g. IssueService.spec.mjs).
import {test, expect}           from '@playwright/test';
import {readFileSync}           from 'node:fs';
import Neo                      from 'neo.mjs/src/Neo.mjs';
import * as core                from 'neo.mjs/src/core/_export.mjs';
import InstanceManager          from 'neo.mjs/src/manager/Instance.mjs';
import {assertExpectedIdentity} from '../../../../../../ai/graph/assertExpectedIdentity.mjs';

/**
 * `get_conversation` dispatch router. The tool now serves BOTH pull requests and
 * issues; `getConversationRouter` picks the service by which identifier the caller supplied
 * (`pr_number` xor `issue_number`) and rejects ambiguous/empty argument shapes.
 *
 * These tests spy on `IssueService.getConversation` / `PullRequestService.getConversation`
 * to assert routing without GitHub API round-trips — the router itself owns no GraphQL.
 */
test.describe('Neo.ai.services.github-workflow.toolService — getConversationRouter (#10702)', () => {
    let getConversationRouter;
    let IssueService;
    let PullRequestService;
    let originalIssueGetConversation;
    let originalPrGetConversation;

    test.beforeAll(async () => {
        const mod = await import('../../../../../../ai/mcp/server/github-workflow/toolService.mjs');
        getConversationRouter = mod.getConversationRouter;
        IssueService          = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;
        PullRequestService    = (await import('../../../../../../ai/services/github-workflow/PullRequestService.mjs')).default;

        originalIssueGetConversation = IssueService.getConversation.bind(IssueService);
        originalPrGetConversation    = PullRequestService.getConversation.bind(PullRequestService);
    });

    test.afterAll(() => {
        IssueService.getConversation       = originalIssueGetConversation;
        PullRequestService.getConversation = originalPrGetConversation;
    });

    test('issue_number routes to IssueService.getConversation (PR service untouched)', async () => {
        let issueCalls = 0, prCalls = 0, capturedOptions;
        IssueService.getConversation       = async (opts) => { issueCalls++; capturedOptions = opts; return {routed: 'issue'}; };
        PullRequestService.getConversation = async () => { prCalls++; return {routed: 'pr'}; };

        const result = await getConversationRouter({issue_number: 10702, last_n: 3});

        expect(result).toEqual({routed: 'issue'});
        expect(issueCalls).toBe(1);
        expect(prCalls).toBe(0);
        expect(capturedOptions).toEqual({issue_number: 10702, last_n: 3});
    });

    test('pr_number routes to PullRequestService.getConversation (issue service untouched)', async () => {
        let issueCalls = 0, prCalls = 0;
        IssueService.getConversation       = async () => { issueCalls++; return {routed: 'issue'}; };
        PullRequestService.getConversation = async () => { prCalls++; return {routed: 'pr'}; };

        const result = await getConversationRouter({pr_number: 10272});

        expect(result).toEqual({routed: 'pr'});
        expect(prCalls).toBe(1);
        expect(issueCalls).toBe(0);
    });

    test('legacy positional number routes to PullRequestService (backward-compat, pre-#10702)', async () => {
        let issueCalls = 0, prCalls = 0;
        IssueService.getConversation       = async () => { issueCalls++; return {routed: 'issue'}; };
        PullRequestService.getConversation = async () => { prCalls++; return {routed: 'pr'}; };

        const result = await getConversationRouter(10272);

        expect(result).toEqual({routed: 'pr'});
        expect(prCalls).toBe(1);
        expect(issueCalls).toBe(0);
    });

    test('both pr_number and issue_number rejected with AMBIGUOUS_ARGUMENTS (neither service called)', async () => {
        let issueCalls = 0, prCalls = 0;
        IssueService.getConversation       = async () => { issueCalls++; return {routed: 'issue'}; };
        PullRequestService.getConversation = async () => { prCalls++; return {routed: 'pr'}; };

        const result = await getConversationRouter({pr_number: 10272, issue_number: 10702});

        expect(result.error).toBe('Bad Request');
        expect(result.code).toBe('AMBIGUOUS_ARGUMENTS');
        expect(issueCalls).toBe(0);
        expect(prCalls).toBe(0);
    });

    test('neither pr_number nor issue_number rejected with MISSING_ARGUMENTS (neither service called)', async () => {
        let issueCalls = 0, prCalls = 0;
        IssueService.getConversation       = async () => { issueCalls++; return {routed: 'issue'}; };
        PullRequestService.getConversation = async () => { prCalls++; return {routed: 'pr'}; };

        const result = await getConversationRouter({comment_id: 'IC_a1111'});

        expect(result.error).toBe('Bad Request');
        expect(result.code).toBe('MISSING_ARGUMENTS');
        expect(issueCalls).toBe(0);
        expect(prCalls).toBe(0);
    });

    test('#16029: merge-readiness projection is PR-only', async () => {
        let issueCalls = 0, prCalls = 0;
        IssueService.getConversation       = async () => { issueCalls++; };
        PullRequestService.getConversation = async () => { prCalls++; };

        const result = await getConversationRouter({
            issue_number: 16029,
            projection  : 'merge-readiness'
        });

        expect(result.code).toBe('PROJECTION_REQUIRES_PULL_REQUEST');
        expect(issueCalls).toBe(0);
        expect(prCalls).toBe(0);
    });

    test('#16029: identity drift withholds the projection before the PR service runs', async () => {
        let prCalls = 0;
        PullRequestService.getConversation = async () => { prCalls++; };

        const result = await getConversationRouter({
            pr_number : 16029,
            projection: 'merge-readiness'
        }, {
            assertExpectedIdentity: async () => ({
                ok    : false,
                reason: 'identity drift: authed as neo-opus-ada, expected neo-gpt',
                code  : 'LOGIN_MISMATCH'
            })
        });

        expect(result.verdict).toBe('unavailable');
        expect(result.blockers[0].code).toBe('GITHUB_IDENTITY_MISMATCH');
        expect(result.marker).toBeUndefined();
        expect(prCalls).toBe(0);
    });

    test('#16029: positive identity binding overwrites caller-forged assertion data', async () => {
        let captured;
        PullRequestService.getConversation = async options => {
            captured = options;
            return {routed: 'merge-readiness'};
        };

        const principals = {
            agentIdentity     : '@neo-gpt',
            githubLogin       : 'neo-gpt',
            memoryCoreIdentity: '@neo-gpt'
        };
        const result = await getConversationRouter({
            pr_number        : 16029,
            projection       : 'merge-readiness',
            identityAssertion: {ok: false, principals: {githubLogin: 'forged'}}
        }, {
            assertExpectedIdentity: async () => ({
                ok    : true,
                code  : 'OK',
                reason: null,
                principals
            })
        });

        expect(result).toEqual({routed: 'merge-readiness'});
        expect(captured.identityAssertion).toMatchObject({ok: true, principals});
    });
});

/**
 * Public GitHub write-boundary identity guard.
 *
 * Protects agent-authored public GitHub mutations from the GH_TOKEN drift
 * class demonstrated on 2026-06-14: the harness can believe it is one agent while
 * GitHub's effective viewer login is another account. The guard is injected at the
 * GitHub Workflow MCP tool boundary, before service delegates mutate GitHub state.
 */
test.describe('Neo.ai.services.github-workflow.toolService — write identity guard (#13243)', () => {
    let GITHUB_TOOL_ACCESS;
    let REPOSITORY_TARGET_TOOLS;
    let assertCompleteGitHubToolAccessPolicy;
    let buildGitHubWriteIdentityGuard;
    let guardGitHubWriteTools;
    let guardRepositoryTargetTools;
    let isPublicGitHubWriteTool;
    let normalizeGitHubIdentityLogin;

    test.beforeAll(async () => {
        const mod = await import('../../../../../../ai/mcp/server/github-workflow/toolService.mjs');
        GITHUB_TOOL_ACCESS                    = mod.GITHUB_TOOL_ACCESS;
        REPOSITORY_TARGET_TOOLS              = mod.REPOSITORY_TARGET_TOOLS;
        assertCompleteGitHubToolAccessPolicy = mod.assertCompleteGitHubToolAccessPolicy;
        buildGitHubWriteIdentityGuard         = mod.buildGitHubWriteIdentityGuard;
        guardGitHubWriteTools                 = mod.guardGitHubWriteTools;
        guardRepositoryTargetTools            = mod.guardRepositoryTargetTools;
        isPublicGitHubWriteTool               = mod.isPublicGitHubWriteTool;
        normalizeGitHubIdentityLogin          = mod.normalizeGitHubIdentityLogin;
    });

    test('normalizes AgentIdentity node ids to GitHub logins', () => {
        expect(normalizeGitHubIdentityLogin('@neo-gpt')).toBe('neo-gpt');
        expect(normalizeGitHubIdentityLogin('neo-opus-ada')).toBe('neo-opus-ada');
        expect(normalizeGitHubIdentityLogin('')).toBe(null);
        expect(normalizeGitHubIdentityLogin(null)).toBe(null);
    });

    test('delegates a public write when expected agent and viewer login match', async () => {
        let   delegateCalls = 0;
        const guarded       = buildGitHubWriteIdentityGuard(async (...args) => {
            delegateCalls++;
            return {ok: true, args};
        }, {
            assertExpectedIdentity: async () => ({
                ok    : true,
                reason: null,
                code  : 'OK'
            })
        });

        const result = await guarded('payload');

        expect(delegateCalls).toBe(1);
        expect(result).toEqual({ok: true, args: ['payload']});
    });

    test('rejects a public write on identity mismatch before delegate invocation', async () => {
        let   delegateCalls  = 0;
        let   assertionCalls = 0;
        const guarded        = buildGitHubWriteIdentityGuard(async () => {
            delegateCalls++;
            return {ok: true};
        }, {
            assertExpectedIdentity: async () => {
                assertionCalls++;
                return {
                    ok    : false,
                    reason: 'identity drift: authed as neo-opus-ada, expected neo-gpt',
                    code  : 'LOGIN_MISMATCH'
                }
            }
        });

        await expect(guarded()).rejects.toMatchObject({
            code         : 'GITHUB_IDENTITY_MISMATCH',
            identityClass: 'identity-mismatch',
            reason       : 'identity drift: authed as neo-opus-ada, expected neo-gpt'
        });
        expect(delegateCalls).toBe(0);
        expect(assertionCalls).toBe(1);
    });

    test('the real assertion admits an unseeded create_issue and refuses drift (#663)', async () => {
        let   actualLogin = 'outside-team-peer', delegateCalls = 0;
        const guarded     = guardGitHubWriteTools({
            create_issue: async () => { delegateCalls++; return {issueNumber: 663}; }
        }, {
            assertExpectedIdentity: async () => assertExpectedIdentity({expected: '@outside-team-peer', actualLogin})
        }).create_issue;

        expect(await guarded()).toEqual({issueNumber: 663});
        expect(delegateCalls).toBe(1);

        actualLogin = 'another-peer';
        await expect(guarded()).rejects.toMatchObject({code: 'GITHUB_IDENTITY_MISMATCH'});
        expect(delegateCalls).toBe(1);
    });

    test('rejects a public write when expected identity is unresolved', async () => {
        let   delegateCalls = 0;
        const guarded       = buildGitHubWriteIdentityGuard(async () => {
            delegateCalls++;
        }, {
            assertExpectedIdentity: async () => ({
                ok    : false,
                reason: "identity drift: expected identity '' has no account login form",
                code  : 'EXPECTED_UNMAPPABLE'
            })
        });

        await expect(guarded()).rejects.toMatchObject({
            code: 'GITHUB_IDENTITY_UNRESOLVED'
        });
        expect(delegateCalls).toBe(0);
    });

    test('retries transient empty-login resolution before delegating', async () => {
        let   delegateCalls  = 0;
        let   assertionCalls = 0;
        const guarded        = buildGitHubWriteIdentityGuard(async () => {
            delegateCalls++;
            return {ok: true};
        }, {
            assertExpectedIdentity: async () => {
                assertionCalls++;
                return assertionCalls === 1
                    ? {
                        ok    : false,
                        reason: 'identity drift: no authed login resolved, expected neo-gpt',
                        code  : 'NO_AUTHED_LOGIN'
                    }
                    : {
                        ok    : true,
                        reason: null,
                        code  : 'OK'
                    }
            }
        });

        await expect(guarded()).resolves.toEqual({ok: true});
        expect(delegateCalls).toBe(1);
        expect(assertionCalls).toBe(2);
    });

    test('rejects a public write when viewer login probe still fails after bounded retry', async () => {
        let   delegateCalls  = 0;
        let   assertionCalls = 0;
        const guarded        = buildGitHubWriteIdentityGuard(async () => {
            delegateCalls++;
        }, {
            assertExpectedIdentity: async () => {
                assertionCalls++;
                return {
                    ok    : false,
                    reason: 'identity drift: no authed login resolved, expected neo-gpt',
                    code  : 'NO_AUTHED_LOGIN'
                }
            }
        });

        await expect(guarded()).rejects.toMatchObject({
            code         : 'GITHUB_VIEWER_UNRESOLVED',
            identityClass: 'identity-resolution-transient'
        });
        expect(delegateCalls).toBe(0);
        expect(assertionCalls).toBe(2);
    });

    test('guards public GitHub writes but leaves read and health tools untouched', async () => {
        const readHandler  = async () => ({read: true});
        const writeHandler = async () => ({write: true});
        const mapping      = guardGitHubWriteTools({
            get_conversation         : readHandler,
            healthcheck              : readHandler,
            manage_issue_comment     : writeHandler,
            update_issue_relationship: writeHandler
        }, {
            assertExpectedIdentity: async () => ({
                ok    : false,
                reason: 'identity drift: authed as neo-opus-ada, expected neo-gpt',
                code  : 'LOGIN_MISMATCH'
            })
        });

        expect(isPublicGitHubWriteTool('manage_issue_comment')).toBe(true);
        expect(isPublicGitHubWriteTool('update_issue_relationship')).toBe(true);
        expect(isPublicGitHubWriteTool('get_conversation')).toBe(false);
        expect(isPublicGitHubWriteTool('healthcheck')).toBe(false);
        expect(mapping.get_conversation).toBe(readHandler);
        expect(mapping.healthcheck).toBe(readHandler);

        await expect(mapping.get_conversation()).resolves.toEqual({read: true});
        await expect(mapping.healthcheck()).resolves.toEqual({read: true});
        await expect(mapping.manage_issue_comment()).rejects.toMatchObject({
            code: 'GITHUB_IDENTITY_MISMATCH'
        });
        await expect(mapping.update_issue_relationship()).rejects.toMatchObject({
            code: 'GITHUB_IDENTITY_MISMATCH'
        });
    });

    test('#17420: malformed repo refusal runs before identity resolution and the service delegate', async () => {
        let identityCalls = 0,
            delegateCalls = 0;
        const identityGuarded = guardGitHubWriteTools({
            manage_issue_comment: async () => { delegateCalls++; return {ok: true} }
        }, {
            assertExpectedIdentity: async () => {
                identityCalls++;
                return {ok: true, reason: null, code: 'OK'}
            }
        });
        const guarded = guardRepositoryTargetTools(identityGuarded).manage_issue_comment;

        await expect(guarded({repo: '', issue_number: 1, action: 'create', body: 'x'})).resolves.toMatchObject({
            code        : 'REPOSITORY_TARGET_INVALID',
            rejectedRepo: ''
        });
        expect(identityCalls).toBe(0);
        expect(delegateCalls).toBe(0);

        await expect(guarded({repo: 'devindex', issue_number: 1, action: 'create', body: 'x'})).resolves.toEqual({ok: true});
        expect(identityCalls).toBe(1);
        expect(delegateCalls).toBe(1);
    });

    test('rejects service mappings with unclassified future tools (#13252)', () => {
        expect(() => guardGitHubWriteTools({
            get_conversation      : async () => {},
            future_public_mutation: async () => {}
        })).toThrow(/Missing classification: future_public_mutation/);
    });

    test('canonical access policy covers every registered GitHub Workflow tool (#13252)', async () => {
        const {listTools} = await import('../../../../../../ai/mcp/server/github-workflow/toolService.mjs');

        const registeredTools = listTools().tools.map(tool => tool.name).sort();
        const policyTools     = Object.keys(GITHUB_TOOL_ACCESS).sort();

        expect(policyTools).toEqual(registeredTools);
        expect(assertCompleteGitHubToolAccessPolicy(
            Object.fromEntries(registeredTools.map(toolName => [toolName, async () => {}]))
        )).toBe(true);
    });

    test('#17420: exactly the 21 remote-forge operations advertise the shared repository target', async () => {
        const {listTools} = await import('../../../../../../ai/mcp/server/github-workflow/toolService.mjs');
        const tools       = new Map(listTools().tools.map(tool => [tool.name, tool]));
        const targeted    = [
            'list_labels',
            'list_pull_requests',
            'get_pull_request_diff',
            'get_conversation',
            'manage_issue_comment',
            'update_issue_body',
            'manage_issue_state',
            'manage_issue_labels',
            'manage_issue_assignees',
            'manage_pr_review',
            'manage_pr_reviewers',
            'merge_approved_pull_request',
            'list_issues',
            'create_issue',
            'manage_issue_projects',
            'create_discussion',
            'manage_discussion',
            'get_discussion_conversation',
            'manage_discussion_comment',
            'update_issue_relationship',
            'get_viewer_permission',
            'validate_pr_review_body'
        ];
        const excluded = [
            'checkout_pull_request',
            'get_local_issue_by_id',
            'signal_state_transition',
            'healthcheck',
            'get_mcp_tool_handbook'
        ];

        for (const toolName of targeted) {
            expect(tools.get(toolName)?.inputSchema?.properties?.repo, toolName).toMatchObject({
                type: 'string'
            });
        }

        for (const toolName of excluded) {
            expect(tools.get(toolName)?.inputSchema?.properties?.repo, toolName).toBeUndefined();
        }

        expect(targeted).toHaveLength(22);
        expect([...REPOSITORY_TARGET_TOOLS].sort()).toEqual([...targeted].sort());
        const openApiSource = readFileSync('ai/mcp/server/github-workflow/openapi.yaml', 'utf8'),
              sharedRefs    = openApiSource.match(/\$ref: '#\/components\/schemas\/RepositoryTarget'/g) || [];

        expect(sharedRefs).toHaveLength(22);
    });

    test('classifies the public GitHub write boundary explicitly', () => {
        [
            'create_discussion',
            'create_issue',
            'manage_discussion',
            'manage_discussion_comment',
            'manage_issue_assignees',
            'manage_issue_comment',
            'manage_issue_labels',
            'manage_issue_projects',
            'manage_issue_state',
            'manage_pr_review',
            'manage_pr_reviewers',
            'merge_approved_pull_request',
            'signal_state_transition',
            'update_issue_body',
            'update_issue_relationship'
        ].forEach(toolName => {
            expect(isPublicGitHubWriteTool(toolName), `${toolName} is a public write`).toBe(true);
        });

        [
            'checkout_pull_request',
            'get_conversation',
            'get_discussion_conversation',
            'get_local_issue_by_id',
            'get_mcp_tool_handbook',
            'get_pull_request_diff',
            'get_viewer_permission',
            'healthcheck',
            'list_issues',
            'list_labels',
            'list_pull_requests'
        ].forEach(toolName => {
            expect(isPublicGitHubWriteTool(toolName), `${toolName} is not a public write`).toBe(false);
        });
    });
});

/**
 * Discussion conversation selective-fetch tool registration.
 *
 * `get_discussion_conversation` is intentionally a separate tool from the issue/PR
 * `get_conversation` router because GitHub Discussions are a distinct GraphQL resource
 * and use `discussion_number`, not `issue_number` / `pr_number`.
 */
test.describe('Neo.ai.services.github-workflow.toolService — get_discussion_conversation (#10304)', () => {
    test('operationId is advertised and mapped to a handler', async () => {
        const {listTools} = await import('../../../../../../ai/mcp/server/github-workflow/toolService.mjs');

        const tools = listTools().tools,
              tool  = tools.find(item => item.name === 'get_discussion_conversation');

        expect(tool).toBeTruthy();
        expect(tool.annotations.readOnlyHint).toBe(true);
        expect(tool.inputSchema.properties.discussion_number).toBeTruthy();
        expect(tool.inputSchema.properties.comment_id).toBeTruthy();
        expect(tool.inputSchema.properties.since_comment_id).toBeTruthy();
        expect(tool.inputSchema.properties.last_n).toBeTruthy();
    });

    test('createGitHubToolService wires readTrustByLogin through get_conversation and get_discussion_conversation', async () => {
        const {createGitHubToolService} = await import('../../../../../../ai/mcp/server/github-workflow/toolService.mjs');
        const IssueService              = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;
        const PullRequestService        = (await import('../../../../../../ai/services/github-workflow/PullRequestService.mjs')).default;
        const DiscussionService         = (await import('../../../../../../ai/services/github-workflow/DiscussionService.mjs')).default;

        const origIssue      = IssueService.getConversation.bind(IssueService);
        const origPr         = PullRequestService.getConversation.bind(PullRequestService);
        const origDiscussion = DiscussionService.getConversation.bind(DiscussionService);
        const readTrust      = async () => new Map([['acme-alpha', 'peer-trusted']]);
        const captured       = [];

        IssueService.getConversation       = async (opts, deps) => { captured.push({kind: 'issue', deps}); return {ok: true}; };
        PullRequestService.getConversation = async (opts, deps) => { captured.push({kind: 'pr', deps}); return {ok: true}; };
        DiscussionService.getConversation  = async (opts, deps) => { captured.push({kind: 'discussion', deps}); return {ok: true}; };

        const service = createGitHubToolService({readTrustByLogin: readTrust});

        try {
            await service.callTool('get_conversation', {issue_number: 1});
            await service.callTool('get_conversation', {pr_number: 2});
            await service.callTool('get_discussion_conversation', {discussion_number: 3});

            expect(captured).toHaveLength(3);
            expect(captured.every(item => item.deps?.readTrustByLogin === readTrust)).toBe(true);
        } finally {
            IssueService.getConversation       = origIssue;
            PullRequestService.getConversation = origPr;
            DiscussionService.getConversation  = origDiscussion;
            service.destroy();
        }
    });

    test('createGitHubToolService wires readMaintainerLogins through create_issue and manage_issue_assignees while preserving repo-target and write-identity guards', async () => {
        const {createGitHubToolService} = await import('../../../../../../ai/mcp/server/github-workflow/toolService.mjs');
        const IssueService              = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;
        const GitHubServer              = (await import('../../../../../../ai/mcp/server/github-workflow/Server.mjs')).default;

        const origCreate      = IssueService.createIssue.bind(IssueService);
        const origManage      = IssueService.manageIssueAssignees.bind(IssueService);
        const readMaintainers = async () => new Set(['acme-alpha']);
        const captured        = [];
        let   identityChecks  = 0;
        let   identityOk      = true;

        IssueService.createIssue          = async (opts, deps) => { captured.push({kind: 'create', opts, deps}); return {issueNumber: 1, url: 'https://github.com/acme/app/issues/1'}; };
        IssueService.manageIssueAssignees = async (opts, deps) => { captured.push({kind: 'assign', opts, deps}); return {message: 'ok'}; };

        const service = createGitHubToolService({
            readMaintainerLogins: readMaintainers,
            guardOptions        : {
                assertExpectedIdentity: async () => {
                    identityChecks++;
                    return identityOk
                        ? {ok: true, code: 'OK', reason: null}
                        : {ok: false, code: 'LOGIN_MISMATCH', reason: 'identity drift'};
                }
            }
        });

        try {
            // 1. Repository target guard still rejects malformed repo before identity check or service call
            const badRepo = await service.callTool('create_issue', {repo: '', title: 'bad'});
            expect(badRepo.code).toBe('REPOSITORY_TARGET_INVALID');
            expect(identityChecks).toBe(0);
            expect(captured).toHaveLength(0);

            // 2. Write identity guard still rejects drift before service call
            identityOk = false;
            await expect(service.callTool('manage_issue_assignees', {
                issue_number: 1,
                action      : 'add',
                assignees   : ['acme-alpha']
            })).rejects.toMatchObject({code: 'GITHUB_IDENTITY_MISMATCH'});
            expect(identityChecks).toBe(1);
            expect(captured).toHaveLength(0);

            // 3. Valid calls forward readMaintainerLogins via 2nd dependencies arg
            identityOk = true;
            await service.callTool('create_issue', {title: 'scoped', assignees: ['acme-alpha']});
            await service.callTool('manage_issue_assignees', {issue_number: 1, action: 'add', assignees: ['acme-alpha']});

            expect(captured).toHaveLength(2);
            expect(captured.map(item => item.kind)).toEqual(['create', 'assign']);
            expect(captured.every(item => item.deps?.readMaintainerLogins === readMaintainers)).toBe(true);

            // 4. Server#readMaintainerLogins delegates to its owned identityTrustClient and fails closed when absent or destroyed
            const server = Neo.create(GitHubServer);
            try {
                expect(await server.readMaintainerLogins()).toBeNull();
                server.identityTrustClient = {
                    readMaintainerLogins: async () => new Set(['acme-alpha']),
                    close               : async () => {},
                    destroy             : () => {}
                };
                expect([...await server.readMaintainerLogins()]).toEqual(['acme-alpha']);
                const boundService = server.getToolService();
                expect(typeof boundService.callTool).toBe('function');
            } finally {
                server.destroy();
            }
            expect(await server.readMaintainerLogins()).toBeNull();
        } finally {
            IssueService.createIssue          = origCreate;
            IssueService.manageIssueAssignees = origManage;
            service.destroy();
        }
    });
});
