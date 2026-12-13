import {setup} from '../../../../../setup.mjs';

const appName = 'ServerTest';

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

import {test, expect}          from '@playwright/test';
import {CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {spawnSync}             from 'node:child_process';
import os                      from 'node:os';
import path                    from 'path';
import fs                      from 'fs-extra';
import Neo                     from 'neo.mjs/src/Neo.mjs';
import * as core               from 'neo.mjs/src/core/_export.mjs';
import {
    SUBJECT_BINDING_ACTIVATION_TABLE,
    SUBJECT_BINDING_TABLE,
    activateSubjectBinding,
    bindAtFirstAdmission,
    readSubjectBinding
} from '../../../../../../../ai/services/memory-core/helpers/subjectBinding.mjs';
import 'neo.mjs/src/manager/Instance.mjs';


test.describe('Neo.ai.mcp.server.memory-core.Server', () => {
    let Server;
    let GraphService;
    let baselineNodeIds;
    const fixtureNodeIds = new Set([
        '@neo-opus-4-7',
        '@identity-collision-15027',
        '@identity-topology-15027',
        '@gitlab-agent-14388',
        '@github-pinned-15990',
        '@github-outsider-15990',
        '@existing-gitlab-agent-14388',
        '@colliding-gitlab-agent-14388',
        '@concurrent-gitlab-agent-14388',
        '@xprovider-shared-login',
        '@benched-gitlab-agent-883',
        '@stamped-gitlab-agent-1204',
        '@renamed-gitlab-agent-1204',
        '@unthrottled-gitlab-agent-1204',
        '@private-gitlab-agent-1204'
    ]);

    const silentLogger = {info: () => {}, warn: () => {}, error: () => {}};

    class FakeInvalidTokenError extends Error {}

    async function createServerWithoutBoot({autoProvisionIdentitySources, identityStampIntervalMs} = {}) {
        const originalBoot = Server.prototype.boot;

        Server.prototype.boot = async () => {};

        const serverInstance = Neo.create('Neo.ai.mcp.server.memory-core.Server');

        try {
            await serverInstance.ready();

            if (autoProvisionIdentitySources) {
                serverInstance.aiConfig = {auth: {autoProvisionIdentitySources, identityStampIntervalMs}}
            }
        } finally {
            Server.prototype.boot = originalBoot;
        }

        return serverInstance;
    }

    function rawGraphNode(id) {
        const row = GraphService.db.storage.db.prepare('SELECT data FROM Nodes WHERE id = ?').get(id);
        return row ? JSON.parse(row.data) : null;
    }

    // Each identity write is one upsert, and on SQLite one GraphLog row through the update trigger
    async function countIdentityWrites(run) {
        const original = GraphService.upsertGlobalNode;
        let   writes   = 0;

        GraphService.upsertGlobalNode = function(...args) {
            writes++;
            return original.apply(this, args)
        };

        try {
            await run()
        } finally {
            GraphService.upsertGlobalNode = original
        }

        return writes
    }

    test.beforeAll(async () => {
        Server = (await import('../../../../../../../ai/mcp/server/memory-core/Server.mjs')).default;
        GraphService = (await import('../../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        await GraphService.ready();
        baselineNodeIds = new Set(GraphService.db.nodes.items.map(node => node.id));
    });

    test.afterAll(() => {
        GraphService.removeNodes([...fixtureNodeIds].filter(id => !baselineNodeIds.has(id)));
    });

    test('bindAgentIdentity should correctly retrieve identity without cache manipulation', async () => {

        await GraphService.initAsync();

        GraphService.upsertNode({id: '@neo-opus-4-7', type: 'AgentIdentity', name: 'Identity Node'});

        await new Promise(resolve => setTimeout(resolve, 50));

        // Let the identity node stay in the natural cache (which is the case right after init/upsert)
        const serverInstance = await createServerWithoutBoot();

        for (const input of ['neo-opus-4-7', '@neo-opus-4-7', '@@neo-opus-4-7']) {
            const boundId = await serverInstance.bindAgentIdentity(input);
            expect(boundId).toBe('@neo-opus-4-7');
        }

        serverInstance.destroy();
    });

    test('#15027: bindAgentIdentity refuses mailbox namespaces and non-AgentIdentity collisions', async () => {
        await GraphService.initAsync();

        GraphService.upsertNode({id: 'AGENT:*', type: 'BroadcastSentinel', name: 'Broadcast'});
        GraphService.upsertNode({id: '@identity-collision-15027', type: 'Concept', name: 'Not an identity'});

        const serverInstance = await createServerWithoutBoot();

        try {
            await expect(serverInstance.bindAgentIdentity('AGENT:*')).resolves.toBeNull();
            await expect(serverInstance.bindAgentIdentity('identity-collision-15027')).resolves.toBeNull();
        } finally {
            serverInstance.destroy();
        }
    });

    test('#15027: stdio and Streamable HTTP identity paths bind through the same provider-agnostic canonicalizer', async () => {
        await GraphService.initAsync();

        GraphService.upsertNode({id: '@identity-topology-15027', type: 'AgentIdentity', name: 'Identity Topology'});

        const serverInstance        = await createServerWithoutBoot();
        const StdioIdentityResolver = (await import('../../../../../../../ai/mcp/server/shared/services/StdioIdentityResolver.mjs')).default;
        const originalResolve       = StdioIdentityResolver.resolve;

        try {
            const streamableHttpContext = await serverInstance.buildRequestContext({
                userId  : 'identity-topology-15027',
                username: 'Identity Topology',
                source  : 'oidc'
            });

            expect(streamableHttpContext).toMatchObject({
                userId             : 'identity-topology-15027',
                agentIdentityNodeId: '@identity-topology-15027',
                source             : 'oidc'
            });

            StdioIdentityResolver.resolve = async () => ({
                githubLogin: 'identity-topology-15027',
                username   : 'Identity Topology',
                source     : 'gh-cli'
            });

            const stdioContext = await serverInstance.resolveStdioIdentity();
            expect(stdioContext).toMatchObject({
                userId             : 'identity-topology-15027',
                agentIdentityNodeId: '@identity-topology-15027',
                source             : 'gh-cli'
            });

            const [{default: RequestContextService}, {default: MailboxService}] = await Promise.all([
                import('../../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs'),
                import('../../../../../../../ai/services/memory-core/MailboxService.mjs')
            ]);

            for (const context of [streamableHttpContext, stdioContext]) {
                const sent = await RequestContextService.run(context, () => MailboxService.addMessage({
                    to     : '@me',
                    subject: `topology round-trip ${context.source}`,
                    body   : 'Both transports must reach the same canonical recipient.'
                }));
                fixtureNodeIds.add(sent.messageId);
                const read = await RequestContextService.run(context, () =>
                    MailboxService.markRead({messageId: sent.messageId})
                );

                expect(read).toMatchObject({messageId: sent.messageId, status: 'read'});
            }
        } finally {
            StdioIdentityResolver.resolve = originalResolve;
            serverInstance.destroy();
        }
    });

    test('bindAgentIdentity must await the Promise-returning getNode (regression pin for #10249)', async () => {

        // Regression guard: in production, `GraphService.getNode` returns a Promise (Neo
        // singleton method wrapping). If `bindAgentIdentity` drops the `await`, `node.id`
        // on the Promise object is `undefined`. `unitTestMode` may resolve the method
        // synchronously, so the other test in this suite does not reproduce the failure
        // mode; this test forces the Promise path explicitly by stubbing `getNode` to
        // return a Promise regardless of the framework's runtime decision.

        await GraphService.initAsync();

        const serverInstance = await createServerWithoutBoot();

        const originalGetNode = GraphService.getNode.bind(GraphService);
        GraphService.getNode = function({id}) {
            // Force the production Promise-wrapped shape regardless of test mode.
            return Promise.resolve({
                id,
                type       : 'AgentIdentity',
                name       : 'Regression Pin',
                description: '#10249 — proves bindAgentIdentity awaits GraphService.getNode'
            });
        };

        try {
            const boundId = await serverInstance.bindAgentIdentity('regression-pin-agent');

            // The load-bearing assertions: boundId must be the resolved string, not the
            // Promise object, not `undefined`, not `'[object Promise]'`.
            expect(typeof boundId).toBe('string');
            expect(boundId).toBe('@regression-pin-agent');
            expect(boundId).not.toBeUndefined();
        } finally {
            GraphService.getNode = originalGetNode;
            serverInstance.destroy();
        }
    });

    test('bindAgentIdentity should recover from stuck vicinityLoadedNodes cache miss', async () => {

        await GraphService.initAsync();

        GraphService.upsertNode({id: '@neo-opus-4-7', type: 'AgentIdentity', name: 'Identity Node'});

        await new Promise(resolve => setTimeout(resolve, 50));

        let wasAutoSave = GraphService.db.autoSave;
        GraphService.db.autoSave = false;

        try {
            GraphService.db.nodes.remove('@neo-opus-4-7');
            GraphService.db.vicinityLoadedNodes.add('@neo-opus-4-7');
        } finally {
            GraphService.db.autoSave = wasAutoSave;
        }

        const serverInstance = await createServerWithoutBoot();

        const boundId = await serverInstance.bindAgentIdentity('neo-opus-4-7');

        expect(boundId).toBe('@neo-opus-4-7');

        serverInstance.destroy();
    });

    /**
     * @summary Produces a real AuthInfo from a real PAT verifier — no hand-written literal.
     *
     * The point is continuity: the envelope handed to `buildRequestContext()` must be the one the
     * verifier actually builds. A constructed literal keeps two tests green while the producer and
     * the persistence path drift apart on field naming, value type, or omission.
     * @param {Object}  options
     * @param {String}  options.provider `'gitlab'` or `'github'`
     * @param {String}  options.login Handle the provider API returns
     * @param {Number}  options.providerId Immutable provider id
     * @param {String}  options.baseUrl Configured API base URL
     * @param {String}  options.token Unique per call — the verifier caches by token hash
     * @returns {Promise<Object>} The produced AuthInfo
     */
    async function produceRealAuthInfo({provider, login, providerId, baseUrl, token}) {
        const
            AuthService   = (await import('../../../../../../../ai/mcp/server/shared/services/AuthService.mjs')).default,
            originalFetch = globalThis.fetch,
            isGitlab      = provider === 'gitlab';

        globalThis.fetch = async () => ({
            ok     : true,
            status : 200,
            headers: {get: () => 'repo, read:user'},
            json   : async () => isGitlab
                ? {id: providerId, username: login, name: login}
                : {id: providerId, login, name: login}
        });

        try {
            const auth = isGitlab
                ? {gitlabApiBaseUrl: baseUrl, patCacheTtlSeconds: 300, patValidationTimeoutMs: 5000, allowedUsers: [], patDiskCachePath: ''}
                : {githubApiBaseUrl: baseUrl, patCacheTtlSeconds: 300, patValidationTimeoutMs: 5000, allowedUsers: [], patDiskCachePath: ''};

            const verifier = isGitlab
                ? AuthService.createGitlabPatVerifier({aiConfig: {auth}, logger: silentLogger, InvalidTokenError: FakeInvalidTokenError})
                : AuthService.createGithubPatVerifier({aiConfig: {auth}, logger: silentLogger, InvalidTokenError: FakeInvalidTokenError});

            return await verifier.verifyAccessToken(token)
        } finally {
            globalThis.fetch = originalFetch
        }
    }

    test('a second provider sharing one login overwrites the first identity on ONE persisted node', async () => {
        // The durable half of the owner-principal question, executed rather than read from source.
        // The graph node id derives from the authenticated login, so two accounts that share a
        // handle across DIFFERENT providers do not merely resolve alike — the later first-write
        // lands on the same row and REWRITES the stored provider coordinates, because an existing
        // auto-provisioned node is refreshed with the full property set.
        await GraphService.initAsync();

        const serverInstance = await createServerWithoutBoot({
            autoProvisionIdentitySources: ['gitlab-pat', 'github-pat']
        });

        try {
            // PRODUCED, not constructed. Both envelopes come out of the real verifiers, so the
            // chain producer → request → persist is continuous: a drift in verifier field naming
            // or value type breaks this test instead of leaving two disconnected greens.
            const gitlabAuth = await produceRealAuthInfo({
                provider: 'gitlab', login: 'xprovider-shared-login', providerId: 4242,
                baseUrl : 'https://gitlab.example.com', token: 'glpat-xprovider'
            });

            await serverInstance.buildRequestContext(gitlabAuth);

            const afterFirst = rawGraphNode('@xprovider-shared-login');

            // All three stable coordinates are captured BEFORE the second write, so "overwritten"
            // below is a measured transition rather than inferred from a final value. Asserting
            // only the end state would let a coordinate that never changed read as if it had.
            expect(afterFirst.properties.authProvider,    'the first write owns the row').toBe('gitlab');
            expect(afterFirst.properties.providerUserId,  '…with its own immutable id').toBe('4242');
            expect(afterFirst.properties.providerBaseUrl, '…and its own instance coordinate').toBe('https://gitlab.example.com');

            // A different human, on a different provider, who happens to hold the same handle.
            const githubAuth = await produceRealAuthInfo({
                provider: 'github', login: 'xprovider-shared-login', providerId: 777001,
                baseUrl : 'https://api.github.com', token: 'ghp-xprovider'
            });

            // The produced envelopes disagree on every stable coordinate before either is persisted.
            expect(gitlabAuth.authProvider,    'produced provider differs').not.toBe(githubAuth.authProvider);
            expect(gitlabAuth.providerUserId,  'produced immutable id differs').not.toBe(githubAuth.providerUserId);
            expect(gitlabAuth.userId,          'and yet the login they key on is identical').toBe(githubAuth.userId);

            await serverInstance.buildRequestContext(githubAuth);

            const afterSecond = rawGraphNode('@xprovider-shared-login');

            // Same row — not a second identity.
            expect(afterSecond.properties.createdAt, 'no second node was created').toBe(afterFirst.properties.createdAt);

            // …and the first principal's coordinates are gone. This is the concrete damage behind
            // the login-keyed identity: not just a shared key, but silent takeover of a stored
            // identity record by whoever authenticates next under the same handle.
            expect(afterSecond.properties.authProvider,   'the second provider overwrote the first').toBe('github');
            expect(afterSecond.properties.providerBaseUrl, 'the instance coordinate was overwritten').toBe('https://api.github.com');
            expect(afterSecond.properties.providerUserId,  'the immutable id was overwritten').toBe('777001')
        } finally {
            serverInstance.destroy();
        }
    });

    test('#14388: GitLab-PAT request context auto-provisions a missing AgentIdentity', async () => {
        await GraphService.initAsync();

        const serverInstance = await createServerWithoutBoot({
            autoProvisionIdentitySources: ['gitlab-pat']
        });

        try {
            const context = await serverInstance.buildRequestContext({
                token              : 'glpat-secret-never-store',
                userId             : 'gitlab-agent-14388',
                username           : 'GitLab Agent 14388',
                source             : 'gitlab-pat',
                authProvider       : 'gitlab',
                authSource         : 'gitlab-pat',
                providerBaseUrl    : 'https://gitlab.example.com',
                providerUserId     : 42001,
                providerUsername   : 'gitlab-agent-14388',
                providerDisplayName: 'GitLab Agent 14388'
            });

            expect(context).toMatchObject({
                userId             : 'gitlab-agent-14388',
                username           : 'GitLab Agent 14388',
                agentIdentityNodeId: '@gitlab-agent-14388',
                source             : 'gitlab-pat'
            });

            const [{default: RequestContextService}, {default: PermissionService}] = await Promise.all([
                import('../../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs'),
                import('../../../../../../../ai/services/memory-core/PermissionService.mjs')
            ]);
            const permissions = await RequestContextService.run(context, () => PermissionService.listPermissions());

            expect(permissions.identity).toBe('@gitlab-agent-14388');

            const node = rawGraphNode('@gitlab-agent-14388');

            expect(node.label).toBe('AgentIdentity');
            expect(node.properties.userId).toBeNull();
            expect(node.properties.accountType).toBe('agent');
            expect(node.properties.participationStatus).toBe('active');
            expect(node.properties.trustTier).toBe('internal-authored');
            expect(node.properties.authProvider).toBe('gitlab');
            expect(node.properties.authSource).toBe('gitlab-pat');
            expect(node.properties.providerBaseUrl).toBe('https://gitlab.example.com');
            expect(node.properties.providerUserId).toBe('42001');
            expect(node.properties.providerUsername).toBe('gitlab-agent-14388');
            expect(node.properties.providerDisplayName).toBe('GitLab Agent 14388');
            expect(node.properties.autoProvisioned).toBe(true);
            expect(node.properties.createdAt).toBeTruthy();
            expect(node.properties.lastAuthenticatedAt).toBeTruthy();
            expect(JSON.stringify(node)).not.toContain('glpat-secret-never-store');
        } finally {
            serverInstance.destroy();
        }
    });

    test('#15992: the same GitHub identity is admitted or excluded by profile before provisioning', async () => {
        await GraphService.initAsync();

        const
            admittedUser                               = 'github-profile-15992',
            serverInstance                             = await createServerWithoutBoot(),
            [{default: TransportService}, {McpServer}] = await Promise.all([
                import('../../../../../../../ai/mcp/server/shared/services/TransportService.mjs'),
                import('@modelcontextprotocol/sdk/server/mcp.js')
            ]),
            originalFetch = globalThis.fetch,
            contextCalls  = [];

        serverInstance.aiConfig = {
            auth: {
                autoProvisionIdentitySources: ['github-pat']
            }
        };

        TransportService.app        = null;
        TransportService.httpServer = null;
        TransportService.transports = new Map();
        TransportService.mcpServers = new Map();

        globalThis.fetch = async (url, options={}) => {
            if (!String(url).startsWith('https://api.github.test/')) {
                return originalFetch(url, options)
            }

            return {
                ok     : true,
                headers: {get: () => ''},
                json   : async () => ({
                    id   : 15992,
                    login: admittedUser,
                    name : admittedUser
                })
            }
        };

        const profileConfig = allowedUsers => ({
            mcpHttpHost  : '127.0.0.1',
            mcpListenHost: '127.0.0.1',
            mcpHttpPort  : 0,
            fleet        : {cockpitOrigins: ['http://localhost:8080', 'http://127.0.0.1:8080']},
            auth         : {
                mode                        : 'github-pat',
                host                        : null,
                issuerUrl                   : null,
                trustProxyIdentity          : false,
                githubApiBaseUrl            : 'https://api.github.test',
                patCacheTtlSeconds          : 300,
                patValidationTimeoutMs      : 5000,
                patDiskCachePath            : '',
                allowedUsers,
                allowedClientIds            : [],
                pinFirstProviderSubject     : false,
                providerBootstrapPat        : '',
                providerBootstrapPatFile    : '',
                autoProvisionIdentitySources: ['github-pat']
            }
        });

        const sendInitialize = () => originalFetch(
            `http://127.0.0.1:${TransportService.httpServer.address().port}/mcp`,
            {
                method : 'POST',
                headers: {
                    Accept        : 'application/json, text/event-stream',
                    Authorization : 'Bearer same-provider-identity',
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id     : 1,
                    method : 'initialize',
                    params : {
                        protocolVersion: '2024-11-05',
                        capabilities   : {},
                        clientInfo     : {name: 'github-provisioning-15990', version: '1.0.0'}
                    }
                })
            }
        );

        const closeTransport = async () => {
            if (TransportService.httpServer?.listening) {
                await new Promise((resolve, reject) => {
                    TransportService.httpServer.close(error => error ? reject(error) : resolve())
                })
            }

            TransportService.app        = null;
            TransportService.httpServer = null;
            TransportService.transports.clear();
            TransportService.mcpServers.clear()
        };

        const startProfile = allowedUsers => TransportService.setup({
            server: {
                createMcpServer: () => new McpServer({
                    name   : 'github-profile-admission-15992',
                    version: '1.0.0'
                }),
                buildRequestContext: async reqAuth => {
                    contextCalls.push(reqAuth.userId);
                    return serverInstance.buildRequestContext(reqAuth)
                },
                onSessionClosed: () => {}
            },
            aiConfig    : profileConfig(allowedUsers),
            logger      : {info: () => {}, warn: () => {}, error: () => {}},
            resourceName: 'GithubProfileAdmission15992'
        });

        try {
            await startProfile([admittedUser]);

            const admitted = await sendInitialize();

            expect(admitted.status).toBe(200);
            expect(admitted.headers.get('mcp-session-id')).toBeTruthy();

            const admittedNode = rawGraphNode(`@${admittedUser}`);

            expect(admittedNode).toMatchObject({
                label     : 'AgentIdentity',
                properties: {
                    authProvider    : 'github',
                    authSource      : 'github-pat',
                    providerUsername: admittedUser,
                    autoProvisioned : true
                }
            });
            expect(admittedNode.properties.description)
                .toBe('Auto-provisioned Agent OS identity for an authenticated Memory Core principal.');

            await closeTransport();
            await startProfile(['another-profile-member']);

            const denied = await sendInitialize();

            expect(denied.status).toBe(401);
            expect(denied.headers.get('mcp-session-id')).toBeNull();
            expect(contextCalls).toEqual([admittedUser]);
        } finally {
            globalThis.fetch = originalFetch;
            await closeTransport();
            serverInstance.destroy()
        }
    });

    test('#14388: existing AgentIdentity is reused without provider metadata overwrite', async () => {
        await GraphService.initAsync();

        GraphService.upsertGlobalNode({
            id        : '@existing-gitlab-agent-14388',
            type      : 'AgentIdentity',
            name      : 'Existing Agent',
            properties: {
                githubLogin: '@existing-gitlab-agent-14388',
                accountType: 'agent',
                trustTier  : 'peer-trusted',
                customField: 'preserve-me',
                createdAt  : '2026-01-01T00:00:00.000Z'
            }
        });

        const serverInstance = await createServerWithoutBoot({
            autoProvisionIdentitySources: ['gitlab-pat']
        });

        try {
            const context = await serverInstance.buildRequestContext({
                userId             : 'existing-gitlab-agent-14388',
                username           : 'Provider Display',
                source             : 'gitlab-pat',
                providerBaseUrl    : 'https://gitlab.example.com',
                providerUsername   : 'existing-gitlab-agent-14388',
                providerDisplayName: 'Provider Display'
            });

            expect(context.agentIdentityNodeId).toBe('@existing-gitlab-agent-14388');

            const node = rawGraphNode('@existing-gitlab-agent-14388');

            expect(node.properties.githubLogin).toBe('@existing-gitlab-agent-14388');
            expect(node.properties.trustTier).toBe('peer-trusted');
            expect(node.properties.customField).toBe('preserve-me');
            expect(node.properties.createdAt).toBe('2026-01-01T00:00:00.000Z');
            expect(node.properties.lastAuthenticatedAt).toBeTruthy();
            expect(node.properties.autoProvisioned).toBeUndefined();
            expect(node.properties.providerBaseUrl).toBeUndefined();
        } finally {
            serverInstance.destroy();
        }
    });

    test('#883: a sign-in refresh of an auto-provisioned node keeps the operator\'s recorded bench', async () => {
        await GraphService.initAsync();

        GraphService.upsertGlobalNode({
            id        : '@benched-gitlab-agent-883',
            type      : 'AgentIdentity',
            name      : 'Benched Agent',
            properties: {
                accountType           : 'agent',
                autoProvisioned       : true,
                participationStatus   : 'operator_benched',
                statusReason          : 'the flatrate ended',
                since                 : '2026-10-01T00:00:00.000Z',
                participationDecidedBy: 'os-user:operator',
                createdAt             : '2026-01-01T00:00:00.000Z'
            }
        });

        const serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: ['gitlab-pat']});

        try {
            await serverInstance.buildRequestContext({
                userId          : 'benched-gitlab-agent-883',
                username        : 'Benched Agent',
                source          : 'gitlab-pat',
                providerUsername: 'benched-gitlab-agent-883'
            });

            // providerUsername shows the refresh ran; the decision fields show it left participation alone
            expect(rawGraphNode('@benched-gitlab-agent-883').properties).toMatchObject({
                providerUsername      : 'benched-gitlab-agent-883',
                participationStatus   : 'operator_benched',
                statusReason          : 'the flatrate ended',
                since                 : '2026-10-01T00:00:00.000Z',
                participationDecidedBy: 'os-user:operator'
            });
        } finally {
            serverInstance.destroy();
        }
    });

    test('#1204: an existing identity is stamped at most once per interval, and a stale stamp writes again', async () => {
        await GraphService.initAsync();

        GraphService.upsertGlobalNode({
            id        : '@stamped-gitlab-agent-1204',
            type      : 'AgentIdentity',
            name      : 'Stamped Agent',
            properties: {accountType: 'agent', createdAt: '2026-01-01T00:00:00.000Z'}
        });

        const
            request        = {userId: 'stamped-gitlab-agent-1204', source: 'gitlab-pat', providerUsername: 'stamped-gitlab-agent-1204'},
            serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: ['gitlab-pat'], identityStampIntervalMs: 60000});

        try {
            const writes = await countIdentityWrites(async () => {
                expect((await serverInstance.buildRequestContext(request)).agentIdentityNodeId).toBe('@stamped-gitlab-agent-1204');
                expect((await serverInstance.buildRequestContext(request)).agentIdentityNodeId).toBe('@stamped-gitlab-agent-1204')
            });

            expect(writes).toBe(1);

            GraphService.upsertGlobalNode({id: '@stamped-gitlab-agent-1204', type: 'AgentIdentity', properties: {lastAuthenticatedAt: '2026-01-01T00:00:00.000Z'}});

            expect(await countIdentityWrites(() => serverInstance.buildRequestContext(request))).toBe(1);
            expect(rawGraphNode('@stamped-gitlab-agent-1204').properties.lastAuthenticatedAt > '2026-01-01T00:00:00.000Z').toBe(true)
        } finally {
            serverInstance.destroy();
        }
    });

    test('#1204: first sight provisions at once, and a changed provider fact writes inside the interval', async () => {
        await GraphService.initAsync();

        const
            request        = {userId: 'renamed-gitlab-agent-1204', source: 'gitlab-pat', providerUsername: 'renamed-gitlab-agent-1204', providerDisplayName: 'Old Name'},
            serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: ['gitlab-pat'], identityStampIntervalMs: 60000});

        try {
            expect(await countIdentityWrites(() => serverInstance.buildRequestContext(request))).toBe(1);
            expect(rawGraphNode('@renamed-gitlab-agent-1204').properties.providerDisplayName).toBe('Old Name');

            const renamed = {...request, providerDisplayName: 'New Name'};

            expect(await countIdentityWrites(() => serverInstance.buildRequestContext(renamed))).toBe(1);
            expect(rawGraphNode('@renamed-gitlab-agent-1204').properties.providerDisplayName).toBe('New Name');
            expect(await countIdentityWrites(() => serverInstance.buildRequestContext(renamed))).toBe(0)
        } finally {
            serverInstance.destroy();
        }
    });

    test('#1204: a fresh stamp on a private identity row still writes, so the row turns global at once', async () => {
        await GraphService.initAsync();

        GraphService.upsertNode({
            id        : '@private-gitlab-agent-1204',
            type      : 'AgentIdentity',
            name      : 'Private Agent',
            properties: {lastAuthenticatedAt: new Date().toISOString(), userId: 'legacy-private-owner'}
        });

        expect(rawGraphNode('@private-gitlab-agent-1204').properties.userId).toBe('legacy-private-owner');

        const
            request        = {userId: 'private-gitlab-agent-1204', source: 'gitlab-pat', providerUsername: 'private-gitlab-agent-1204'},
            serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: ['gitlab-pat'], identityStampIntervalMs: 60000});

        try {
            expect(await countIdentityWrites(() => serverInstance.buildRequestContext(request))).toBe(1);
            expect(rawGraphNode('@private-gitlab-agent-1204').properties.userId).toBeNull();
            expect(await countIdentityWrites(() => serverInstance.buildRequestContext(request))).toBe(0)
        } finally {
            serverInstance.destroy();
        }
    });

    test('#1204: an interval of 0 stamps every request, as before the throttle', async () => {
        await GraphService.initAsync();

        GraphService.upsertGlobalNode({
            id        : '@unthrottled-gitlab-agent-1204',
            type      : 'AgentIdentity',
            name      : 'Unthrottled Agent',
            properties: {accountType: 'agent', createdAt: '2026-01-01T00:00:00.000Z'}
        });

        const
            request        = {userId: 'unthrottled-gitlab-agent-1204', source: 'gitlab-pat', providerUsername: 'unthrottled-gitlab-agent-1204'},
            serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: ['gitlab-pat'], identityStampIntervalMs: 0});

        try {
            expect(await countIdentityWrites(async () => {
                await serverInstance.buildRequestContext(request);
                await serverInstance.buildRequestContext(request)
            })).toBe(2)
        } finally {
            serverInstance.destroy();
        }
    });

    test('#1204: the stamp interval is a declared auth leaf the server reads, 60 s by default', async () => {
        const serverInstance = await createServerWithoutBoot();

        try {
            expect(serverInstance.aiConfig.auth.identityStampIntervalMs).toBe(60000)
        } finally {
            serverInstance.destroy();
        }
    });

    test('#14388: malformed GitLab-PAT user ids and node-type collisions fail closed', async () => {
        await GraphService.initAsync();

        GraphService.upsertGlobalNode({
            id        : '@colliding-gitlab-agent-14388',
            type      : 'ISSUE',
            name      : 'Colliding Issue',
            properties: {createdAt: '2026-01-01T00:00:00.000Z'}
        });

        const serverInstance = await createServerWithoutBoot({
            autoProvisionIdentitySources: ['gitlab-pat']
        });

        try {
            await expect(serverInstance.buildRequestContext({
                userId: 'bad/path',
                source: 'gitlab-pat'
            })).rejects.toThrow('not a valid provider username');

            await expect(serverInstance.buildRequestContext({
                userId: 'colliding-gitlab-agent-14388',
                source: 'gitlab-pat'
            })).rejects.toThrow('collides with existing ISSUE node');
        } finally {
            serverInstance.destroy();
        }
    });

    test('#14388: auto-provisioning is gated to validated GitLab-PAT auth context', async () => {
        await GraphService.initAsync();

        const serverInstance = await createServerWithoutBoot();

        try {
            await expect(serverInstance.buildRequestContext()).resolves.toEqual({});

            const context = await serverInstance.buildRequestContext({
                userId  : 'oidc-agent-14388',
                username: 'OIDC Agent',
                source  : 'oidc'
            });

            expect(context).toMatchObject({
                userId             : 'oidc-agent-14388',
                username           : 'OIDC Agent',
                agentIdentityNodeId: null,
                source             : 'oidc'
            });
            expect(rawGraphNode('@oidc-agent-14388')).toBeNull();
        } finally {
            serverInstance.destroy();
        }
    });

    test('#14388: concurrent first GitLab-PAT logins converge on one durable identity', async () => {
        await GraphService.initAsync();

        const serverInstance = await createServerWithoutBoot({
            autoProvisionIdentitySources: ['gitlab-pat']
        });

        try {
            const reqAuth = {
                userId             : 'concurrent-gitlab-agent-14388',
                username           : 'Concurrent Agent',
                source             : 'gitlab-pat',
                providerBaseUrl    : 'https://gitlab.example.com',
                providerUserId     : 1438801,
                providerUsername   : 'concurrent-gitlab-agent-14388',
                providerDisplayName: 'Concurrent Agent'
            };

            const [first, second] = await Promise.all([
                serverInstance.buildRequestContext(reqAuth),
                serverInstance.buildRequestContext(reqAuth)
            ]);

            expect(first.agentIdentityNodeId).toBe('@concurrent-gitlab-agent-14388');
            expect(second.agentIdentityNodeId).toBe('@concurrent-gitlab-agent-14388');

            const count = GraphService.db.storage.db
                .prepare('SELECT COUNT(*) as count FROM Nodes WHERE id = ?')
                .get('@concurrent-gitlab-agent-14388')
                .count;

            expect(count).toBe(1);
        } finally {
            serverInstance.destroy();
        }
    });

    test('#14388: a separate graph process can observe the provisioned SQLite identity', async () => {
        const tmpDir     = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-server-14388-'));
        const testDbPath = path.join(tmpDir, 'memory-core-graph.sqlite');
        const script     = String.raw`
            const Neo = (await import('neo.mjs/src/Neo.mjs')).default;
            await import('neo.mjs/src/core/_export.mjs');
            await import('neo.mjs/src/manager/Instance.mjs');
            await import('./ai/mcp/server/memory-core/config.template.mjs');

            const Server       = (await import('./ai/mcp/server/memory-core/Server.mjs')).default;
            const GraphService = (await import('./ai/services/memory-core/GraphService.mjs')).default;

            await GraphService.ready();

            const originalBoot = Server.prototype.boot;
            Server.prototype.boot = async () => {};

            const serverInstance = Neo.create('Neo.ai.mcp.server.memory-core.Server');

        try {
            await serverInstance.ready();
            await serverInstance.buildRequestContext({
                userId             : 'orchestrator-visible-agent-14388',
                username           : 'Orchestrator Visible Agent',
                source             : 'gitlab-pat',
                providerBaseUrl    : 'https://gitlab.example.com',
                providerUsername   : 'orchestrator-visible-agent-14388',
                providerDisplayName: 'Orchestrator Visible Agent'
            });

            console.log('SERVER_14388_RESULT:' + JSON.stringify({
                graphPath: GraphService.db.storage.db.name
            }));
        } finally {
            Server.prototype.boot = originalBoot;
            serverInstance.destroy();
        }
        `;

        try {
            const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
                cwd     : process.cwd(),
                encoding: 'utf8',
                env     : {
                    ...process.env,
                    NEO_AUTH_MODE          : 'gitlab-pat',
                    NEO_MEMORY_DB_PATH_TEST: testDbPath,
                    UNIT_TEST_MODE         : 'true'
                },
                timeout: 30_000
            });

            expect(result.error, `${result.stderr}\n${result.stdout}`).toBeUndefined();
            expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);

            const output = result.stdout.match(/^SERVER_14388_RESULT:(.+)$/m);

            expect(output, result.stdout).toBeTruthy();
            expect(JSON.parse(output[1]).graphPath).toBe(testDbPath);

            const {default: Database} = await import('better-sqlite3');
            const peerDb              = new Database(testDbPath, {readonly: true});

            try {
                const row = peerDb
                    .prepare('SELECT data FROM Nodes WHERE id = ?')
                    .get('@orchestrator-visible-agent-14388');
                const log = peerDb
                    .prepare('SELECT entity_id, entity_type FROM GraphLog WHERE entity_id = ? ORDER BY log_id DESC LIMIT 1')
                    .get('@orchestrator-visible-agent-14388');
                const node = row ? JSON.parse(row.data) : null;

                expect(node).toBeTruthy();
                expect(node.label).toBe('AgentIdentity');
                expect(node.properties.providerUsername).toBe('orchestrator-visible-agent-14388');
                expect(log).toEqual({
                    entity_id  : '@orchestrator-visible-agent-14388',
                    entity_type: 'nodes'
                });
            } finally {
                peerDb.close();
            }
        } finally {
            fs.removeSync(tmpDir);
        }
    });

    test('#12199: onSessionClosed writes a pending summarization marker without summarizing inline', async () => {
        const SDK               = await import('../../../../../../../ai/services.mjs');
        const serverInstance    = await createServerWithoutBoot();
        const mcpServerInstance = {id: 'mcp-session-server'};
        const calls             = [];
        const removed           = [];

        const originalQueue  = SDK.Memory_SessionService.queueSummarizationJob;
        const originalRemove = SDK.Memory_CoalescingEngineService.removeMcpServer;

        SDK.Memory_SessionService.queueSummarizationJob = (sessionId) => {
            calls.push(sessionId);
            return true;
        };
        SDK.Memory_CoalescingEngineService.removeMcpServer = (instance) => {
            removed.push(instance);
        };

        try {
            SDK.Memory_SessionService.noteSessionWrite('closed-session-1');
            serverInstance.onSessionClosed('closed-session-1', mcpServerInstance);

            expect(removed).toEqual([mcpServerInstance]);
            expect(calls).toEqual(['closed-session-1']);
        } finally {
            SDK.Memory_SessionService.queueSummarizationJob = originalQueue;
            SDK.Memory_CoalescingEngineService.removeMcpServer = originalRemove;
            serverInstance.destroy();
        }
    });

    test('#1349: a transport session that wrote no memory closes without a summarization marker', async () => {
        const SDK               = await import('../../../../../../../ai/services.mjs');
        const serverInstance    = await createServerWithoutBoot();
        const mcpServerInstance = {id: 'mcp-session-server-1349'};
        const calls             = [];
        const removed           = [];

        const originalQueue  = SDK.Memory_SessionService.queueSummarizationJob;
        const originalRemove = SDK.Memory_CoalescingEngineService.removeMcpServer;

        SDK.Memory_SessionService.queueSummarizationJob = (sessionId) => {
            calls.push(sessionId);
            return true;
        };
        SDK.Memory_CoalescingEngineService.removeMcpServer = (instance) => {
            removed.push(instance);
        };

        try {
            serverInstance.onSessionClosed('transport-without-writes', mcpServerInstance);

            // The broadcast registration is still released; only the marker depends on a write.
            expect(removed).toEqual([mcpServerInstance]);
            expect(calls).toEqual([]);

            SDK.Memory_SessionService.noteSessionWrite('transport-with-a-write');
            serverInstance.onSessionClosed('transport-with-a-write', mcpServerInstance);
            serverInstance.onSessionClosed('transport-with-a-write', mcpServerInstance);

            // One marker per recorded write: the close consumes the record.
            expect(calls).toEqual(['transport-with-a-write']);
        } finally {
            SDK.Memory_SessionService.queueSummarizationJob = originalQueue;
            SDK.Memory_CoalescingEngineService.removeMcpServer = originalRemove;
            serverInstance.destroy();
        }
    });

    test('#12838: mailbox + add_memory bypass the summary-degraded health gate (never-fail WAL); embed-dependent reads do not', async () => {
        const serverInstance = await createServerWithoutBoot();
        const handlers       = new Map();
        const healthCalls    = [];
        const toolCalls      = [];
        const degradedError  = new Error([
            'Memory Core is not fully operational:',
            "  - Summary provider 'gemini' requires GEMINI_API_KEY - summarization features unavailable"
        ].join('\n'));

        const mcpServer = {
            server: {
                setRequestHandler(schema, handler) {
                    handlers.set(schema, handler);
                }
            }
        };
        const originalGetToolService   = serverInstance.getToolService;
        const originalGetHealthService = serverInstance.getHealthService;

        serverInstance.getToolService = () => ({
            listTools: () => ({tools: [], nextCursor: undefined}),
            callTool : (name, args) => {
                toolCalls.push({name, args});
                return {ok: true, name};
            }
        });
        serverInstance.getHealthService = () => ({
            ensureHealthy: async () => {
                healthCalls.push('ensureHealthy');
                throw degradedError;
            }
        });

        serverInstance.setupRequestHandlers(mcpServer);

        try {
            const callTool = handlers.get(CallToolRequestSchema);

            const mailboxResult = await callTool({
                params: {
                    name     : 'list_messages',
                    arguments: {status: 'unread'}
                }
            });

            expect(mailboxResult.isError).toBe(false);
            expect(mailboxResult.structuredContent).toEqual({
                ok  : true,
                name: 'list_messages'
            });
            expect(healthCalls).toEqual([]);
            expect(toolCalls).toEqual([{
                name: 'list_messages',
                args: {status: 'unread'}
            }]);

            // add_memory — exempt since the WAL decouple: its never-fail local-disk write must run
            // during a vector/summary outage (the embed is deferred to the drain), so it bypasses
            // the gate exactly like the mailbox surface.
            const memoryResult = await callTool({
                params: {
                    name     : 'add_memory',
                    arguments: {prompt: 'p', decisionContext: 't', response: 'r'}
                }
            });

            expect(memoryResult.isError).toBe(false);
            expect(memoryResult.structuredContent).toEqual({ok: true, name: 'add_memory'});

            // record_turn_presence — exempt: this writes a SQLite graph interval only, no embedder
            // or summary provider. It must stay callable when provider canaries are degraded.
            const turnPresenceResult = await callTool({
                params: {
                    name     : 'record_turn_presence',
                    arguments: {action: 'start', turnId: 'turn-1'}
                }
            });

            expect(turnPresenceResult.isError).toBe(false);
            expect(turnPresenceResult.structuredContent).toEqual({ok: true, name: 'record_turn_presence'});

            // All exempt → none consulted the health service; all reached the tool service.
            expect(healthCalls).toEqual([]);
            expect(toolCalls).toEqual([
                {name: 'list_messages',         args: {status: 'unread'}},
                {name: 'add_memory',            args: {prompt: 'p', decisionContext: 't', response: 'r'}},
                {name: 'record_turn_presence',  args: {action: 'start', turnId: 'turn-1'}}
            ]);

            // query_raw_memories — NOT exempt: it embeds the query, so it genuinely cannot serve a
            // result while the embedder is down. The gate must still fire for it.
            const queryResult = await callTool({
                params: {
                    name     : 'query_raw_memories',
                    arguments: {query: 'q'}
                }
            });

            expect(queryResult.isError).toBe(true);
            expect(queryResult.content[0].text).toContain('Cannot execute query_raw_memories: Memory Core is not fully operational');
            expect(queryResult.content[0].text).toContain("Summary provider 'gemini' requires GEMINI_API_KEY - summarization features unavailable");
            expect(healthCalls).toEqual(['ensureHealthy']);
            expect(toolCalls).toHaveLength(3);
        } finally {
            serverInstance.getToolService   = originalGetToolService;
            serverInstance.getHealthService = originalGetHealthService;
            serverInstance.destroy();
        }
    });

    test('#12978: non-embedding reads (get_session_memories, query_recent_turns) bypass the embedder-degraded health gate; embed-dependent reads do not', async () => {
        const serverInstance = await createServerWithoutBoot();
        const handlers       = new Map();
        const healthCalls    = [];
        const toolCalls      = [];
        const degradedError  = new Error([
            'Memory Core is not fully operational:',
            "  - Summary provider 'gemini' requires GEMINI_API_KEY - summarization features unavailable"
        ].join('\n'));

        const mcpServer = {
            server: {
                setRequestHandler(schema, handler) {
                    handlers.set(schema, handler);
                }
            }
        };
        const originalGetToolService   = serverInstance.getToolService;
        const originalGetHealthService = serverInstance.getHealthService;

        serverInstance.getToolService = () => ({
            listTools: () => ({tools: [], nextCursor: undefined}),
            callTool : (name, args) => {
                toolCalls.push({name, args});
                return {ok: true, name};
            }
        });
        serverInstance.getHealthService = () => ({
            ensureHealthy: async () => {
                healthCalls.push('ensureHealthy');
                throw degradedError;
            }
        });

        serverInstance.setupRequestHandlers(mcpServer);

        try {
            const callTool = handlers.get(CallToolRequestSchema);

            // get_session_memories — exempt: a Chroma metadata .get() by sessionId, no embedder call,
            // so it serves while the embedder canary is down.
            const sessionResult = await callTool({
                params: {
                    name     : 'get_session_memories',
                    arguments: {sessionId: 's'}
                }
            });

            expect(sessionResult.isError).toBe(false);
            expect(sessionResult.structuredContent).toEqual({ok: true, name: 'get_session_memories'});

            // query_recent_turns — exempt: a SQLite recency read over the AGENT_MEMORY graph, no
            // embedder call (its optional Chroma content join degrades to the WAL overlay).
            const recentResult = await callTool({
                params: {
                    name     : 'query_recent_turns',
                    arguments: {limit: 5}
                }
            });

            expect(recentResult.isError).toBe(false);
            expect(recentResult.structuredContent).toEqual({ok: true, name: 'query_recent_turns'});

            // Both exempt → neither consulted the health service; both reached the tool service.
            expect(healthCalls).toEqual([]);
            expect(toolCalls).toEqual([
                {name: 'get_session_memories', args: {sessionId: 's'}},
                {name: 'query_recent_turns',   args: {limit: 5}}
            ]);

            // query_summaries — NOT exempt: it embeds the query, so the gate must still fire (the
            // embedder outage genuinely prevents it serving a semantic result).
            const summariesResult = await callTool({
                params: {
                    name     : 'query_summaries',
                    arguments: {query: 'q'}
                }
            });

            expect(summariesResult.isError).toBe(true);
            expect(summariesResult.content[0].text).toContain('Cannot execute query_summaries: Memory Core is not fully operational');
            expect(healthCalls).toEqual(['ensureHealthy']);
            expect(toolCalls).toHaveLength(2);
        } finally {
            serverInstance.getToolService   = originalGetToolService;
            serverInstance.getHealthService = originalGetHealthService;
            serverInstance.destroy();
        }
    });

    test('#14124: read-only diagnostics (get_rem_pipeline_state) bypass the embedder-degraded health gate; embedding queries still gate', async () => {
        const serverInstance = await createServerWithoutBoot();
        const handlers       = new Map();
        const healthCalls    = [];
        const toolCalls      = [];
        const degradedError  = new Error([
            'Memory Core is not fully operational:',
            '  - Embedding write canary timed out after 5000ms'
        ].join('\n'));

        const mcpServer = {
            server: {
                setRequestHandler(schema, handler) {
                    handlers.set(schema, handler);
                }
            }
        };
        const originalGetToolService   = serverInstance.getToolService;
        const originalGetHealthService = serverInstance.getHealthService;

        serverInstance.getToolService = () => ({
            listTools: () => ({tools: [], nextCursor: undefined}),
            callTool : (name, args) => {
                toolCalls.push({name, args});
                return {ok: true, name};
            }
        });
        serverInstance.getHealthService = () => ({
            ensureHealthy: async () => {
                healthCalls.push('ensureHealthy');
                throw degradedError;
            }
        });

        serverInstance.setupRequestHandlers(mcpServer);

        try {
            const callTool = handlers.get(CallToolRequestSchema);

            // The catch-22 fix: a read-only diagnostic an agent needs to SEE the embedder outage must
            // still serve despite the embed-canary failure (it reads pipeline state, never embeds).
            const remResult = await callTool({
                params: {name: 'get_rem_pipeline_state', arguments: {}}
            });

            expect(remResult.isError).toBe(false);
            expect(remResult.structuredContent).toEqual({ok: true, name: 'get_rem_pipeline_state'});
            expect(healthCalls).toEqual([]); // exempt → never consulted the (failing) health gate

            // query_raw_memories — NOT exempt: it embeds the query, so the gate must still fire.
            const queryResult = await callTool({
                params: {name: 'query_raw_memories', arguments: {query: 'q'}}
            });

            expect(queryResult.isError).toBe(true);
            expect(queryResult.content[0].text).toContain('Cannot execute query_raw_memories: Memory Core is not fully operational');
            expect(healthCalls).toEqual(['ensureHealthy']);
            expect(toolCalls).toEqual([{name: 'get_rem_pipeline_state', args: {}}]);
        } finally {
            serverInstance.getToolService   = originalGetToolService;
            serverInstance.getHealthService = originalGetHealthService;
            serverInstance.destroy();
        }
    });

    test('#12978: logStartupStatus tolerates a null health result (BaseServer passes null when the health service has no healthcheck)', async () => {
        const serverInstance = await createServerWithoutBoot();

        try {
            // Regression pin: BaseServer.runHealthcheckAndLogStatus calls logStartupStatus(null)
            // when the health service exposes no healthcheck method (e.g. a degraded/serviceless
            // boot). The MC override must not dereference null — otherwise initAsync crashes.
            expect(() => serverInstance.logStartupStatus(null)).not.toThrow();
        } finally {
            serverInstance.destroy();
        }
    });

    test('#12752: health exemptions do not expose retired database lifecycle tools', async () => {
        const serverInstance = await createServerWithoutBoot();

        try {
            const exemptTools = serverInstance.getHealthExemptTools();

            expect(exemptTools).not.toContain('start_database');
            expect(exemptTools).not.toContain('stop_database');
        } finally {
            serverInstance.destroy();
        }
    });

    test('#13694: who_is_online is health-exempt (graph-backed liveness read survives an embed-drain)', async () => {
        const serverInstance = await createServerWithoutBoot();

        try {
            const exemptTools = serverInstance.getHealthExemptTools();

            // who_is_online → WakeSubscriptionService.whoIsOnline is a SQLite AgentIdentity-roster
            // recency read (no embedder), so it must serve while the embed-canary is down — gating it
            // only denied a read the outage never touched.
            expect(exemptTools).toContain('who_is_online');
            // ...and its writers: operator away and voluntary seat sleep during an embedder outage must still be heard.
            expect(exemptTools).toContain('set_operator_presence');
            expect(exemptTools).toContain('set_seat_sleep');
            // The must-embed reads stay NON-exempt (exempting them trades a clean reject for a timeout).
            expect(exemptTools).not.toContain('query_raw_memories');
            expect(exemptTools).not.toContain('query_summaries');
        } finally {
            serverInstance.destroy();
        }
    });

    test('#1607: admit_open_work_wake is health-exempt, like the add_message write it ends in', async () => {
        const serverInstance = await createServerWithoutBoot();

        try {
            // The intake reads the graph and writes the mailbox WAL, no embedder: an embed-canary outage must
            // not refuse a wake the Fleet round has already admitted, since the round never replays a send.
            expect(serverInstance.getHealthExemptTools()).toEqual(expect.arrayContaining(['add_message', 'admit_open_work_wake']));
        } finally {
            serverInstance.destroy();
        }
    });

    test('#2122: publish_host_axes is health-exempt and admitted through CallTool while the health service is unhealthy', async () => {
        const serverInstance = await createServerWithoutBoot();

        try {
            expect(serverInstance.getHealthExemptTools()).toEqual(
                expect.arrayContaining(['publish_open_work_copy', 'publish_host_axes', 'who_is_online'])
            );

            let   callToolHandler = null;
            const dispatched      = [];
            const mockMcp         = {
                server: {
                    setRequestHandler(schema, handler) {
                        if (schema === CallToolRequestSchema) {
                            callToolHandler = handler;
                        }
                    }
                }
            };

            serverInstance.logger           = silentLogger;
            serverInstance.getHealthService = () => ({
                ensureHealthy: async () => { throw new Error('Embedder down'); }
            });
            serverInstance.getToolService = () => ({
                listTools: () => ({tools: []}),
                callTool : async (name, args) => {
                    dispatched.push({name, args});
                    return {receivedAt: '2026-12-06T06:00:00.000Z', publishedAt: args.publishedAt, seatCount: args.seats.length, identityCount: 1};
                }
            });

            serverInstance.setupRequestHandlers(mockMcp);

            const payload = {
                publishedAt: '2026-12-06T06:00:00.000Z',
                seats      : [{identity: '@neo-gemini-julia', seatId: 'julia-1', harnessType: 'antigravity'}]
            };
            const admitted = await callToolHandler({
                params: {name: 'publish_host_axes', arguments: payload}
            });

            expect(admitted.isError).toBe(false);
            expect(dispatched).toEqual([{name: 'publish_host_axes', args: payload}]);

            // Control arm: a non-exempt embedding tool is still refused while unhealthy.
            const blocked = await callToolHandler({
                params: {name: 'query_raw_memories', arguments: {query: 'outage'}}
            });

            expect(blocked.isError).toBe(true);
            expect(blocked.content[0].text).toContain('Embedder down');
            expect(dispatched).toHaveLength(1);
        } finally {
            serverInstance.destroy();
        }
    });

    test('#13312: boot keeps MCP handlers available when graph startup tiers degrade', async () => {
        const SDK                   = await import('../../../../../../../ai/services.mjs');
        const HealthService         = (await import('../../../../../../../ai/services/memory-core/HealthService.mjs')).default;
        const serverInstance        = Neo.create('Neo.ai.mcp.server.memory-core.Server');
        const calls                 = [];
        const startupStates         = [];
        const wakeFailure           = new Error('attempt to write a readonly database');
        const originalServerMethods = new Map([
            'loadCustomConfig',
            'createMcpServer',
            'runHealthcheckAndLogStatus',
            'connectTransport',
            'resolveStdioIdentity',
            'logIdentityStatus',
            'logSiblingConcurrency'
        ].map(name => [name, serverInstance[name]]));

        serverInstance.loadCustomConfig = async () => calls.push('loadCustomConfig');
        serverInstance.createMcpServer = () => {
            calls.push('createMcpServer');
            return {server: {setRequestHandler() {}}};
        };
        serverInstance.runHealthcheckAndLogStatus = async () => {
            calls.push('runHealthcheckAndLogStatus');
            return {status: 'degraded'};
        };
        serverInstance.connectTransport = async () => calls.push('connectTransport');
        serverInstance.resolveStdioIdentity = async () => calls.push('resolveStdioIdentity');
        serverInstance.logIdentityStatus = () => calls.push('logIdentityStatus');
        serverInstance.logSiblingConcurrency = () => calls.push('logSiblingConcurrency');

        const originalWakeInit                = SDK.Memory_WakeSubscriptionService.init;
        const originalInferenceReady          = SDK.Memory_InferenceLifecycleService.ready;
        const originalSessionReady            = SDK.Memory_SessionService.ready;
        const originalRecorderReady           = SDK.Memory_RecorderService.ready;
        const originalRecordStartupDependency = HealthService.recordStartupDependency;
        const originalSetStdioIdentityState   = HealthService.setStdioIdentityState;

        SDK.Memory_WakeSubscriptionService.init = async () => {
            calls.push('wakeInit');
            throw wakeFailure;
        };
        SDK.Memory_InferenceLifecycleService.ready = async () => calls.push('inferenceReady');
        SDK.Memory_SessionService.ready = async () => calls.push('sessionReady');
        SDK.Memory_RecorderService.ready = async () => calls.push('toolTelemetryReady');
        HealthService.recordStartupDependency = (name, status, details) => {
            startupStates.push({name, status, error: details?.error});
        };
        HealthService.setStdioIdentityState = (identity) => {
            calls.push(['setStdioIdentityState', identity]);
        };

        try {
            await expect(serverInstance.ready()).resolves.toBeUndefined();

            expect(calls).toEqual([
                'loadCustomConfig',
                'createMcpServer',
                'wakeInit',
                'inferenceReady',
                'sessionReady',
                'toolTelemetryReady',
                'runHealthcheckAndLogStatus',
                'logSiblingConcurrency',
                'connectTransport'
            ]);
            expect(startupStates).toEqual([
                {name: 'wake-subscription', status: 'degraded', error: 'attempt to write a readonly database'},
                {name: 'inference-lifecycle', status: 'ready', error: undefined},
                {name: 'session-service', status: 'ready', error: undefined},
                {name: 'tool-telemetry', status: 'ready', error: undefined}
            ]);
        } finally {
            SDK.Memory_WakeSubscriptionService.init = originalWakeInit;
            SDK.Memory_InferenceLifecycleService.ready = originalInferenceReady;
            SDK.Memory_SessionService.ready = originalSessionReady;
            SDK.Memory_RecorderService.ready = originalRecorderReady;
            HealthService.recordStartupDependency = originalRecordStartupDependency;
            HealthService.setStdioIdentityState = originalSetStdioIdentityState;
            HealthService.clearStartupDependencyState();
            HealthService.setStdioIdentityState(null);
            HealthService.clearCache();
            for (const [name, method] of originalServerMethods) {
                serverInstance[name] = method;
            }
            serverInstance.destroy();
        }
    });

    test('#15188: Streamable HTTP boot skips process-level stdio identity work', async () => {
        const serverInstance = await createServerWithoutBoot();
        const calls          = [];

        serverInstance.aiConfig = {transport: 'streamable-http'};
        serverInstance.loadCustomConfig = async () => calls.push('loadCustomConfig');
        serverInstance.createMcpServer = () => {
            calls.push('createMcpServer');
            return {server: {setRequestHandler() {}}};
        };
        serverInstance.prepareStartupDependency = async () => {};
        serverInstance.resolveStdioIdentity = async () => calls.push('resolveStdioIdentity');
        serverInstance.runHealthcheckAndLogStatus = async () => calls.push('runHealthcheckAndLogStatus');
        serverInstance.logSiblingConcurrency = () => calls.push('logSiblingConcurrency');
        serverInstance.connectTransport = async () => calls.push('connectTransport');
        serverInstance.logIdentityStatus = () => calls.push('logIdentityStatus');

        try {
            await serverInstance.boot();

            expect(calls).toEqual([
                'loadCustomConfig',
                'createMcpServer',
                'runHealthcheckAndLogStatus',
                'logSiblingConcurrency',
                'connectTransport'
            ]);
        } finally {
            serverInstance.destroy();
        }
    });

    test('getSupportedTransports returns streamable-http only and boot rejects custom-overlay stdio before identity publication, coalescing, or resolveStdioIdentity', async () => {
        const SDK                         = await import('../../../../../../../ai/services.mjs');
        const IdentityPublicationService  = (await import('../../../../../../../ai/services/memory-core/IdentityPublicationService.mjs')).default;
        const originalConfigureBoot       = IdentityPublicationService.configureBoot;
        const originalCoalescingConfigure = SDK.Memory_CoalescingEngineService.configure;
        const serverInstance              = await createServerWithoutBoot();
        const calls                       = [];

        expect(serverInstance.getSupportedTransports()).toEqual(['streamable-http']);

        serverInstance.aiConfig = {transport: 'stdio'};
        serverInstance.loadCustomConfig = async () => calls.push('loadCustomConfig');
        serverInstance.createMcpServer = () => {
            calls.push('createMcpServer-SHOULD-NOT-FIRE');
            return {server: {setRequestHandler() {}}};
        };
        serverInstance.resolveStdioIdentity = async () => calls.push('resolveStdioIdentity-SHOULD-NOT-FIRE');
        IdentityPublicationService.configureBoot = () => {
            calls.push('configureBoot-SHOULD-NOT-FIRE');
            return null;
        };
        SDK.Memory_CoalescingEngineService.configure = () => calls.push('coalescingConfigure-SHOULD-NOT-FIRE');

        try {
            await expect(serverInstance.boot()).rejects.toMatchObject({
                code   : 'UNSUPPORTED_TRANSPORT',
                message: expect.stringMatching(/retired.*npx neo-memory-core/i)
            });
            expect(calls).toEqual(['loadCustomConfig']);
        } finally {
            IdentityPublicationService.configureBoot = originalConfigureBoot;
            SDK.Memory_CoalescingEngineService.configure = originalCoalescingConfigure;
            serverInstance.destroy();
        }
    });

    test('the unhealthy-boot tip names the RESOLVED chroma target, never invented fallbacks (#16003)', async () => {
        const aiConfig              = (await import('../../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default,
              logger                = (await import('../../../../../../../ai/mcp/server/memory-core/logger.mjs')).default,
              {dataDir, host, port} = aiConfig.engines.chroma,
              serverInstance        = await createServerWithoutBoot(),
              originalWarn          = logger.warn,
              lines                 = [];

        logger.warn = message => lines.push(String(message));

        try {
            // The branch the tip guards: server up, chroma process not owned/running.
            serverInstance.logStartupStatus({
                status  : 'unhealthy',
                details : ['Embedding write canary failed'],
                database: {process: {running: false}}
            });
        } finally {
            logger.warn = originalWarn;
            serverInstance.destroy();
        }

        const tip = lines.join('\n');

        // Resolved truth, not guesses: the operator is told where THIS server dials.
        expect(tip).toContain(`${host}:${port}`);
        expect(tip).toContain(dataDir);
        expect(tip).toContain(`--path ${dataDir}`);
        expect(tip).toContain(`--port ${port}`);

        // The invented fallbacks the predecessor printed — a path this plane never uses.
        expect(tip).not.toContain('./data/chroma');

        // The bind-family hint covers the one failure mode where the service is UP and the client
        // still cannot reach it: a `[::1]`-only listener refuses an IPv4 client. It is an independent
        // diagnostic for a "service looks down" misread — a refused connection returns in ~1ms, so it
        // never explains a hang or a timeout, and it is not the mechanism behind any slow-boot outage.
        expect(tip).toMatch(/IPv6-only|bind family/i);
        expect(tip).toContain(`lsof -nP -iTCP:${port} -sTCP:LISTEN`);
    });

    test.describe('#16025: the unhealthy-boot tip reports the OBSERVED loopback family', () => {
        /**
         * Drives `logStartupStatus` with a health payload carrying a classified probe result and
         * returns the captured warn output.
         *
         * The probe result is attached under the SHARED key exported by the helper, not a literal, so
         * this spec breaks if `HealthService` and the `Server` ever disagree about the path — the one
         * failure mode neither file's own spec can see.
         */
        const renderTip = async loopbackProbe => {
            const {LOOPBACK_PROBE_HEALTH_KEY} = await import('../../../../../../../ai/services/memory-core/helpers/loopbackFamilyProbe.mjs'),
                  logger                      = (await import('../../../../../../../ai/mcp/server/memory-core/logger.mjs')).default,
                  serverInstance              = await createServerWithoutBoot(),
                  originalWarn                = logger.warn,
                  lines                       = [];

            logger.warn = message => lines.push(String(message));

            let returned;

            try {
                returned = serverInstance.logStartupStatus({
                    status  : 'unhealthy',
                    details : ['Database engine not accessible'],
                    database: {
                        process   : {running: false},
                        connection: {[LOOPBACK_PROBE_HEALTH_KEY]: loopbackProbe}
                    }
                });
            } finally {
                logger.warn = originalWarn;
                serverInstance.destroy();
            }

            return {tip: lines.join('\n'), returned};
        };

        test('a MISMATCH is stated as an observation, and it REPLACES the lsof fallback', async () => {
            const {tip} = await renderTip({
                verdict: 'mismatch', conclusive: true, dialed: '127.0.0.1', answering: ['[::1]'], empty: ['127.0.0.1'], unknown: []
            });

            // The requirement is readability from the output alone: the operator is told the answer,
            // not handed a command that would find it.
            expect(tip).toMatch(/Bind-family mismatch OBSERVED/);
            expect(tip).toContain('127.0.0.1');
            expect(tip).toContain('[::1]');

            // OBSERVATIONAL, and the discrimination is the point: a successful TCP connect proves a
            // listener accepted, NOT that the listener is ChromaDB — nothing here speaks Chroma's
            // protocol. The earlier wording asserted the answering process's identity, which is the
            // same overclaim this diagnostic exists to retire.
            expect(tip).toMatch(/TCP listener answered/);
            expect(tip).toMatch(/unidentified/);
            expect(tip).toMatch(/If that listener is ChromaDB/);   // inference offered, not asserted
            expect(tip).not.toMatch(/ChromaDB is running/);

            // The fallback is now redundant, so it must be GONE — leaving it would mean the tip still
            // costs the operator the command the AC exists to remove.
            expect(tip).not.toContain('lsof');
        });

        test('⭐ NO-LISTENER names the OBSERVED addresses, not a hardcoded 127.0.0.1', async () => {
            // The rendering half carried the same substitution defect the probe half had fixed: a literal
            // `127.0.0.1` in the wording reported an address a 127.0.0.5-configured server never dials.
            const {tip} = await renderTip({
                verdict: 'no-listener', conclusive: true, dialed: '127.0.0.5', answering: [], empty: ['127.0.0.5', '[::1]'], unknown: []
            });

            // Scoped to the no-listener SENTENCE, not the whole tip: the first line legitimately prints
            // the resolved config endpoint, so a whole-tip matcher would be answering about the wrong
            // subject — the exact mistake this PR's diagnostic exists to avoid.
            const probedLine = tip.split('\n').find(line => line.includes('nothing answered on port'));

            expect(probedLine).toBeDefined();
            expect(tip).toContain('127.0.0.5 or [::1]');
            // The observed-address line must not name an address the server does not dial.
            expect(tip.split('\n').filter(line => line.includes(' or [::1]')).join('\n')).not.toContain('127.0.0.1');
        })

        test('NO-LISTENER rules the mismatch OUT and also replaces the fallback', async () => {
            const {tip} = await renderTip({
                verdict: 'no-listener', conclusive: true, dialed: '127.0.0.1', answering: [], empty: ['127.0.0.1', '[::1]'], unknown: []
            });

            // Just as useful as the positive verdict: it stops the operator hunting a bind-family
            // problem that provably is not there.
            expect(tip).toMatch(/nothing answered/i);
            expect(tip).toMatch(/not a bind-family mismatch/i);
            // Observational: it no longer asserts WHICH process is absent, only that nothing answered.
            expect(tip).not.toMatch(/ChromaDB is\s+genuinely/);
            expect(tip).not.toContain('lsof');
        });

        test('LISTENER-REACHABLE points above TCP instead of at the bind family', async () => {
            const {tip} = await renderTip({
                verdict: 'listener-reachable', conclusive: true, dialed: '127.0.0.1', answering: ['127.0.0.1'], empty: ['[::1]'], unknown: []
            });

            expect(tip).toMatch(/above TCP/);
            expect(tip).not.toContain('lsof');
        });

        test('AMBIGUOUS-HOST reports which families answered WITHOUT claiming a mismatch', async () => {
            const {tip} = await renderTip({
                verdict: 'ambiguous-host', conclusive: true, dialed: 'localhost', answering: ['[::1]'], empty: ['127.0.0.1'], unknown: []
            });

            expect(tip).toContain('[::1]');
            expect(tip).toMatch(/chosen by the resolver/);
            // The claim is explicitly hedged, because which family `localhost` resolves to is not
            // observable from here. Asserting a mismatch would be the unverified assertion the whole
            // helper is built to avoid.
            expect(tip).toMatch(/not\s+proven/);
            expect(tip).not.toMatch(/mismatch OBSERVED/);
        });

        test('an INCONCLUSIVE probe KEEPS the lsof fallback — the operator still needs it', async () => {
            const {tip} = await renderTip({
                verdict: 'inconclusive', conclusive: false, dialed: '127.0.0.1', answering: ['[::1]'], empty: [], unknown: ['127.0.0.1'], reason: 'no result for 127.0.0.1'
            });

            // The AC is conditional in both directions: the fallback goes away ONLY when the printed
            // result genuinely replaces it. An unknown family replaces nothing.
            expect(tip).toContain('lsof -nP -iTCP:');
            expect(tip).not.toMatch(/mismatch OBSERVED/);
        });

        test('a SKIPPED probe (non-loopback host, e.g. a compose service name) keeps the fallback', async () => {
            const {tip} = await renderTip({verdict: 'skipped', conclusive: false, reason: 'configured host chroma is not a loopback address'});

            expect(tip).toContain('lsof -nP -iTCP:');
        });

        test('an ABSENT probe keeps the pre-#16025 wording verbatim (older/cached payloads)', async () => {
            const {tip} = await renderTip(undefined);

            expect(tip).toContain('lsof -nP -iTCP:');
            expect(tip).toMatch(/IPv6-only|bind family/i);
        });

        test('logStartupStatus stays SYNCHRONOUS — it renders, it never probes', async () => {
            // The hook is overridden by six servers. Returning a promise here would leave every one of
            // them silently sync-in-async-context, so "returns nothing" is a contract worth pinning.
            const {returned} = await renderTip({verdict: 'mismatch', conclusive: true, dialed: '127.0.0.1', answering: ['[::1]']});

            expect(returned).toBeUndefined();
        });
    });

    test.describe('the verified subject selects the acting identity', () => {
        // Activation is plane-wide state, so these steps run in order and remove their own records.
        test.describe.configure({mode: 'serial'});

        const
            GITHUB  = 'https://api.github.com',
            sqlite  = () => GraphService.db.storage.db,
            subject = providerUserId => ({authProvider: 'github', providerBaseUrl: GITHUB, providerUserId}),
            pat     = (login, providerUserId) => ({
                token              : 'ghp-never-stored',
                userId             : login,
                username           : login,
                source             : 'github-pat',
                authProvider       : 'github',
                authSource         : 'github-pat',
                providerBaseUrl    : GITHUB,
                providerUserId,
                providerUsername   : login,
                providerDisplayName: login
            });

        /** @summary Drops this block's bindings and the activation record, so no later test inherits them. */
        function cleanUp(ids, nodeIds) {
            sqlite().exec(`DROP TABLE IF EXISTS ${SUBJECT_BINDING_ACTIVATION_TABLE}`);
            if (sqlite().prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(SUBJECT_BINDING_TABLE)) {
                const remove = sqlite().prepare(`DELETE FROM ${SUBJECT_BINDING_TABLE} WHERE providerUserId = ?`);
                ids.forEach(id => remove.run(id));
            }
            nodeIds.forEach(id => fixtureNodeIds.add(id));
        }

        test('a refused bind rolls the new identity back: neither the store nor the cache keeps it', async () => {
            await GraphService.initAsync();
            const claimed = subject('18120021');

            try {
                sqlite().transaction(() => bindAtFirstAdmission(sqlite(), {subject: claimed, identityId: '@subject-1812-owner', at: 1}))();
                const cursor = GraphService.db.lastSyncId;

                expect(() => GraphService.createBoundIdentity(
                    {id: '@subject-1812-intruder', type: 'AgentIdentity', name: 'intruder', properties: {accountType: 'agent'}},
                    {subject: claimed}
                )).toThrow(expect.objectContaining({code: 'SUBJECT_BINDING_SUBJECT_CLAIMED'}));

                expect(rawGraphNode('@subject-1812-intruder')).toBeNull();
                expect(GraphService.db.nodes.get('@subject-1812-intruder')).toBeFalsy();
                expect(GraphService.db.lastSyncId).toBe(cursor);
            } finally {
                cleanUp(['18120021'], ['@subject-1812-intruder']);
            }
        });

        test('a first admission decides inside its own transaction: an identity another writer created meanwhile is refused and kept', async () => {
            await GraphService.initAsync();
            const
                raced = JSON.stringify({id: '@subject-1812-raced', label: 'AgentIdentity', properties: {accountType: 'agent', userId: null}}),
                spec  = id => ({id, type: 'AgentIdentity', name: id, properties: {accountType: 'agent'}});

            try {
                // another writer commits the identity after the caller's read found none: a row on the physical
                // connection that never passed through this service or its cache
                sqlite().prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)').run('@subject-1812-raced', raced);

                expect(() => GraphService.createBoundIdentity(spec('@subject-1812-raced'), {subject: subject('18120051')}))
                    .toThrow(expect.objectContaining({code: 'SUBJECT_BINDING_IDENTITY_EXISTS'}));
                expect(sqlite().prepare('SELECT data FROM Nodes WHERE id = ?').get('@subject-1812-raced').data, 'kept byte for byte').toBe(raced);
                expect(readSubjectBinding(sqlite(), subject('18120051'))).toBeNull();

                // an eligibility check that refuses inside the transaction writes nothing
                expect(() => GraphService.createBoundIdentity(spec('@subject-1812-ineligible'), {subject: subject('18120052'), admit: () => { throw new Error('founding-mapped') }}))
                    .toThrow('founding-mapped');
                expect(rawGraphNode('@subject-1812-ineligible')).toBeNull();

                expect(GraphService.createBoundIdentity(spec('@subject-1812-genuine'), {subject: subject('18120053')}).state, 'a new identity binds').toBe('bound');
                expect(readSubjectBinding(sqlite(), subject('18120053')).identityId).toBe('@subject-1812-genuine');
            } finally {
                cleanUp(['18120051', '18120052', '18120053'], ['@subject-1812-raced', '@subject-1812-ineligible', '@subject-1812-genuine']);
            }
        });

        test('the request boundary keeps an unbound identity another writer created between its read and its write', async () => {
            await GraphService.initAsync();
            const
                serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: ['github-pat']}),
                read           = serverInstance.readRawGraphNode.bind(serverInstance),
                raced          = JSON.stringify({id: '@subject-1812-racer', label: 'AgentIdentity', properties: {accountType: 'agent', userId: null}});

            // the request's own read runs before the other writer commits
            let stale = 0;
            serverInstance.readRawGraphNode = id => id === '@subject-1812-racer' && stale-- > 0 ? null : read(id);

            try {
                sqlite().prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)').run('@subject-1812-racer', raced);

                // dormant: the login selects the existing node, and nothing binds it
                stale = 1;
                expect((await serverInstance.buildRequestContext(pat('subject-1812-racer', '18120054'))).agentIdentityNodeId).toBe('@subject-1812-racer');
                expect(readSubjectBinding(sqlite(), subject('18120054'))).toBeNull();

                // active: a subject conflict by name
                sqlite().transaction(() => activateSubjectBinding(sqlite(), {cutoverRevision: 'cutover-fixture', at: 1}))();
                stale = 1;
                await expect(serverInstance.buildRequestContext(pat('subject-1812-racer', '18120054')))
                    .rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_CONFLICT'});

                expect(sqlite().prepare('SELECT data FROM Nodes WHERE id = ?').get('@subject-1812-racer').data, 'kept byte for byte').toBe(raced);
                expect(readSubjectBinding(sqlite(), subject('18120054'))).toBeNull();
            } finally {
                cleanUp(['18120054'], ['@subject-1812-racer']);
                serverInstance.destroy();
            }
        });

        test('before activation, a first admission binds only the identity it creates', async () => {
            await GraphService.initAsync();
            const serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: ['github-pat']});

            try {
                const created = await serverInstance.buildRequestContext(pat('subject-1812-new', '18120001'));

                expect(created.agentIdentityNodeId).toBe('@subject-1812-new');
                expect(readSubjectBinding(sqlite(), subject('18120001'))).toMatchObject({
                    identityId: '@subject-1812-new', writer: 'first-admission', foundingRevision: null
                });

                // A legacy identity keeps today's login selection and gains no binding before the cutover
                GraphService.upsertGlobalNode({id: '@subject-1812-legacy', type: 'AgentIdentity', name: 'legacy', properties: {accountType: 'agent'}});
                const legacy = await serverInstance.buildRequestContext(pat('subject-1812-legacy', '18120002'));

                expect(legacy.agentIdentityNodeId).toBe('@subject-1812-legacy');
                expect(readSubjectBinding(sqlite(), subject('18120002'))).toBeNull();
            } finally {
                cleanUp(['18120001', '18120002'], ['@subject-1812-new', '@subject-1812-legacy']);
                serverInstance.destroy();
            }
        });

        test('after activation, the subject selects the identity and every conflict fails closed', async () => {
            await GraphService.initAsync();
            const serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: ['github-pat']});
            const nodeIds        = ['@subject-1812-old', '@subject-1812-renamed', '@subject-1812-legacy2', '@subject-1812-fresh'];

            try {
                await serverInstance.buildRequestContext(pat('subject-1812-old', '18120011'));
                GraphService.upsertGlobalNode({id: '@subject-1812-legacy2', type: 'AgentIdentity', name: 'legacy', properties: {accountType: 'agent'}});
                sqlite().transaction(() => activateSubjectBinding(sqlite(), {cutoverRevision: 'cutover-fixture', at: 1}))();

                // A rename keeps the identity: the subject decides, not the new login
                const renamed = await serverInstance.buildRequestContext(pat('subject-1812-renamed', '18120011'));
                expect(renamed.agentIdentityNodeId).toBe('@subject-1812-old');
                expect(rawGraphNode('@subject-1812-renamed')).toBeNull();

                // A re-registered login gets nothing: its login names an identity bound to another subject
                await expect(serverInstance.buildRequestContext(pat('subject-1812-old', '18120012')))
                    .rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_CONFLICT'});
                expect(readSubjectBinding(sqlite(), subject('18120012'))).toBeNull();

                // An unbound legacy identity binds only through the administrative path
                await expect(serverInstance.buildRequestContext(pat('subject-1812-legacy2', '18120013')))
                    .rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_CONFLICT', message: expect.stringContaining('administrative')});

                // A request without a complete subject is nonqualifying, with no fallback to the login
                await expect(serverInstance.buildRequestContext({...pat('subject-1812-old', '18120011'), providerUserId: undefined}))
                    .rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_REQUIRED'});

                // A new subject whose login names no identity yet creates and binds one
                const fresh = await serverInstance.buildRequestContext(pat('subject-1812-fresh', '18120014'));
                expect(fresh.agentIdentityNodeId).toBe('@subject-1812-fresh');
                expect(readSubjectBinding(sqlite(), subject('18120014')).identityId).toBe('@subject-1812-fresh');
            } finally {
                cleanUp(['18120011', '18120012', '18120013', '18120014'], nodeIds);
                serverInstance.destroy();
            }
        });

        test('after activation, an unbound subject the founding record maps creates nothing, and an unreadable record fails closed', async () => {
            await GraphService.initAsync();
            const
                IdentityPublicationService = (await import('../../../../../../../ai/services/memory-core/IdentityPublicationService.mjs')).default,
                serverInstance             = await createServerWithoutBoot({autoProvisionIdentitySources: ['github-pat']}),
                original                   = IdentityPublicationService.getFoundingIdentities,
                founding                   = new Map([['18120031', ['@subject-1812-grace', '@subject-1812-vega']], ['18120032', ['@subject-1812-clio']]]),
                reads                      = [];

            // The seam stands in for a provisioned plane's record; the record's own read is the helper's spec
            IdentityPublicationService.getFoundingIdentities = ({providerUserId}) => {
                reads.push(providerUserId);
                if (providerUserId === '18120033') throw Object.assign(new Error('publication-boot-unavailable'), {code: 'publication-boot-unavailable'});
                return founding.get(providerUserId) ?? [];
            };

            try {
                await serverInstance.buildRequestContext(pat('subject-1812-bound', '18120034'));
                sqlite().transaction(() => activateSubjectBinding(sqlite(), {cutoverRevision: 'cutover-fixture', at: 1}))();
                reads.length = 0;

                // Several founding identities: refused by name, never a first-match choice
                await expect(serverInstance.buildRequestContext(pat('subject-1812-grace', '18120031'))).rejects.toMatchObject({
                    code: 'NEO_AGENT_IDENTITY_SUBJECT_FOUNDING_MAPPED', message: expect.stringContaining('@subject-1812-grace, @subject-1812-vega')
                });

                // One founding identity, and a login that names none yet: a first admission would lock it out
                await expect(serverInstance.buildRequestContext(pat('subject-1812-newcomer', '18120032'))).rejects.toMatchObject({
                    code: 'NEO_AGENT_IDENTITY_SUBJECT_FOUNDING_MAPPED', message: expect.stringContaining('@subject-1812-clio')
                });

                await expect(serverInstance.buildRequestContext(pat('subject-1812-unread', '18120033')))
                    .rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_UNAVAILABLE'});

                ['@subject-1812-newcomer', '@subject-1812-unread'].forEach(id => expect(rawGraphNode(id)).toBeNull());
                ['18120031', '18120032', '18120033'].forEach(id => expect(readSubjectBinding(sqlite(), subject(id))).toBeNull());

                // A bound subject never reads the record, whatever its login spells now
                expect((await serverInstance.buildRequestContext(pat('subject-1812-bound-renamed', '18120034'))).agentIdentityNodeId)
                    .toBe('@subject-1812-bound');
                expect(reads).toEqual(['18120031', '18120032', '18120033']);
            } finally {
                IdentityPublicationService.getFoundingIdentities = original;
                cleanUp(['18120031', '18120032', '18120033', '18120034'],
                    ['@subject-1812-bound', '@subject-1812-newcomer', '@subject-1812-unread', '@subject-1812-bound-renamed']);
                serverInstance.destroy();
            }
        });

        test('an activation the graph cannot answer refuses by name instead of selecting by login', async () => {
            await GraphService.initAsync();
            const
                serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: ['github-pat']}),
                ready          = GraphService.ready,
                request        = login => serverInstance.buildRequestContext(pat(login, '18120041'));

            try {
                expect((await request('subject-1812-dormant')).agentIdentityNodeId, 'known dormant: the login selects').toBe('@subject-1812-dormant');

                // a malformed record is unreadable: neither the login nor a first admission decides
                sqlite().exec(`CREATE TABLE ${SUBJECT_BINDING_ACTIVATION_TABLE} (gate TEXT PRIMARY KEY, cutoverRevision TEXT, activatedAt INTEGER)`);
                sqlite().prepare(`INSERT INTO ${SUBJECT_BINDING_ACTIVATION_TABLE} VALUES ('acting-identity', '', 1)`).run();
                await expect(request('subject-1812-dormant')).rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_UNAVAILABLE'});
                await expect(request('subject-1812-unseen')).rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_UNAVAILABLE'});
                expect(rawGraphNode('@subject-1812-unseen')).toBeNull();
                sqlite().exec(`DROP TABLE ${SUBJECT_BINDING_ACTIVATION_TABLE}`);

                // a graph that is not ready cannot answer either
                GraphService.ready = () => Promise.reject(new Error('graph startup degraded'));
                await expect(request('subject-1812-dormant')).rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_UNAVAILABLE'});
                GraphService.ready = ready;

                sqlite().transaction(() => activateSubjectBinding(sqlite(), {cutoverRevision: 'cutover-fixture', at: 1}))();
                expect((await request('subject-1812-dormant-renamed')).agentIdentityNodeId, 'healthy active: the subject selects').toBe('@subject-1812-dormant');
            } finally {
                GraphService.ready = ready;
                cleanUp(['18120041'], ['@subject-1812-dormant', '@subject-1812-unseen', '@subject-1812-dormant-renamed']);
                serverInstance.destroy();
            }
        });

        test('once active, a lookup-only plane selects by subject too: a bound subject acts as its identity, an unbound one is refused by name', async () => {
            await GraphService.initAsync();
            const serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: []});

            try {
                GraphService.createBoundIdentity({id: '@subject-1812-lookup', type: 'AgentIdentity', name: 'lookup', properties: {accountType: 'agent'}},
                    {subject: subject('18120061')});

                // dormant: the login selects, so a renamed login finds no identity
                expect(await serverInstance.buildRequestContext(pat('subject-1812-lookup-renamed', '18120061')))
                    .toMatchObject({userId: 'subject-1812-lookup-renamed', agentIdentityNodeId: null});

                sqlite().transaction(() => activateSubjectBinding(sqlite(), {cutoverRevision: 'cutover-fixture', at: 1}))();

                expect(await serverInstance.buildRequestContext(pat('subject-1812-lookup-renamed', '18120061')), 'the subject decides, not the login')
                    .toMatchObject({userId: 'subject-1812-lookup', agentIdentityNodeId: '@subject-1812-lookup'});

                // a re-registered login and a newcomer both reach nothing, and nothing is created
                for (const [login, providerUserId] of [['subject-1812-lookup', '18120062'], ['subject-1812-lookup-new', '18120063']]) {
                    await expect(serverInstance.buildRequestContext(pat(login, providerUserId)))
                        .rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_UNBOUND'});
                    expect(readSubjectBinding(sqlite(), subject(providerUserId))).toBeNull();
                }
                expect(rawGraphNode('@subject-1812-lookup-new')).toBeNull();

                await expect(serverInstance.buildRequestContext({...pat('subject-1812-lookup', '18120061'), providerUserId: undefined}))
                    .rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_REQUIRED'});
            } finally {
                cleanUp(['18120061', '18120062', '18120063'], ['@subject-1812-lookup', '@subject-1812-lookup-renamed', '@subject-1812-lookup-new']);
                serverInstance.destroy();
            }
        });

        test('once active, the bound identity keys the request: a renamed login reads its own rows, never the new login\'s', async () => {
            await GraphService.initAsync();
            const
                [{default: RequestContextService}, {default: MemoryService}, {default: StorageRouter}] = await Promise.all([
                    import('../../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs'),
                    import('../../../../../../../ai/services/memory-core/MemoryService.mjs'),
                    import('../../../../../../../ai/services/memory-core/managers/StorageRouter.mjs')
                ]),
                serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: ['github-pat']}),
                collection     = StorageRouter.getMemoryCollection,
                // one private row of the identity, and one an earlier holder of the login it renames to wrote
                rows           = [['own', 'subject-1812-keyed'], ['earlier holder', 'subject-1812-keyed-renamed']].map(([prompt, userId], index) => ({
                    id: `memory-1812-${index}`, metadata: {sessionId: 'session-1812', prompt, response: prompt, userId, timestamp: new Date(1000 + index).toISOString()}
                })),
                read = async context => {
                    const view = await RequestContextService.run(context, () =>
                        MemoryService.listMemories({sessionId: 'session-1812', limit: 10, memorySharing: 'private'}));
                    return view.memories?.map(memory => memory.prompt) ?? view;
                };

            // the read's where clause, applied the way Chroma applies it
            StorageRouter.getMemoryCollection = async () => ({get: async ({where}) => {
                const found = rows.filter(({metadata}) => (where.$and ?? [where]).every(clause =>
                    Object.entries(clause).every(([key, value]) => metadata[key] === value)));
                return {ids: found.map(row => row.id), metadatas: found.map(row => row.metadata)};
            }});

            try {
                expect(await read(await serverInstance.buildRequestContext(pat('subject-1812-keyed', '18120071')))).toEqual(['own']);

                sqlite().transaction(() => activateSubjectBinding(sqlite(), {cutoverRevision: 'cutover-fixture', at: 1}))();

                const renamed = await serverInstance.buildRequestContext(pat('subject-1812-keyed-renamed', '18120071'));
                expect(renamed).toMatchObject({userId: 'subject-1812-keyed', agentIdentityNodeId: '@subject-1812-keyed'});
                expect(await read(renamed)).toEqual(['own']);

                // another account registering the released login is refused, so it holds no key at all
                await expect(serverInstance.buildRequestContext(pat('subject-1812-keyed', '18120072')))
                    .rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_CONFLICT'});
            } finally {
                StorageRouter.getMemoryCollection = collection;
                cleanUp(['18120071', '18120072'], ['@subject-1812-keyed', '@subject-1812-keyed-renamed']);
                serverInstance.destroy();
            }
        });

        test('once active, a provider-stamped request without a login still decides by its subject', async () => {
            await GraphService.initAsync();
            const
                lookup  = await createServerWithoutBoot({autoProvisionIdentitySources: []}),
                create  = await createServerWithoutBoot({autoProvisionIdentitySources: ['github-pat']}),
                noLogin = providerUserId => ({...pat('unused', providerUserId), userId: undefined, username: undefined, providerUsername: undefined});

            try {
                GraphService.createBoundIdentity({id: '@subject-1812-nologin', type: 'AgentIdentity', name: 'nologin', properties: {accountType: 'agent'}},
                    {subject: subject('18120081')});

                // dormant: a request without a login keeps the single-tenant fallthrough
                expect(await lookup.buildRequestContext(noLogin('18120081'))).toEqual({});

                sqlite().transaction(() => activateSubjectBinding(sqlite(), {cutoverRevision: 'cutover-fixture', at: 1}))();

                for (const server of [lookup, create]) {
                    expect(await server.buildRequestContext(noLogin('18120081')), 'the bound identity keys it')
                        .toMatchObject({userId: 'subject-1812-nologin', agentIdentityNodeId: '@subject-1812-nologin'});
                }

                // unbound: refused by name, never the fallthrough
                await expect(lookup.buildRequestContext(noLogin('18120082'))).rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_UNBOUND'});
                await expect(create.buildRequestContext(noLogin('18120082'))).rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_INVALID'});
                expect(readSubjectBinding(sqlite(), subject('18120082'))).toBeNull();
            } finally {
                cleanUp(['18120081', '18120082'], ['@subject-1812-nologin']);
                lookup.destroy();
                create.destroy();
            }
        });

        test('once active, a stdio gh-cli boot acts as its subject\'s identity, and a subject that selects none fails by name', async () => {
            await GraphService.initAsync();
            const
                serverInstance        = await createServerWithoutBoot(),
                StdioIdentityResolver = (await import('../../../../../../../ai/mcp/server/shared/services/StdioIdentityResolver.mjs')).default,
                originalResolve       = StdioIdentityResolver.resolve,
                ghCli                 = (login, fields) => {
                    StdioIdentityResolver.resolve = async () => ({githubLogin: login, username: login, source: 'gh-cli', ...fields})
                };

            try {
                GraphService.createBoundIdentity({id: '@subject-1813-stdio', type: 'AgentIdentity', name: 'stdio', properties: {accountType: 'agent'}},
                    {subject: subject('18130011')});

                // dormant: the login binds, so a renamed login finds no identity
                ghCli('subject-1813-stdio-renamed', subject('18130011'));
                expect(await serverInstance.resolveStdioIdentity()).toMatchObject({userId: 'subject-1813-stdio-renamed', agentIdentityNodeId: null});

                sqlite().transaction(() => activateSubjectBinding(sqlite(), {cutoverRevision: 'cutover-fixture', at: 1}))();

                expect(await serverInstance.resolveStdioIdentity(), 'the subject decides, keyed by the identity')
                    .toMatchObject({userId: 'subject-1813-stdio', agentIdentityNodeId: '@subject-1813-stdio', source: 'gh-cli'});

                // a re-registered login and an incomplete subject both fail, and stdio creates nothing
                ghCli('subject-1813-stdio', subject('18130012'));
                await expect(serverInstance.resolveStdioIdentity()).rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_UNBOUND'});
                expect(readSubjectBinding(sqlite(), subject('18130012'))).toBeNull();

                ghCli('subject-1813-stdio-new', {...subject('18130013'), providerUserId: undefined});
                await expect(serverInstance.resolveStdioIdentity()).rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_REQUIRED'});
                expect(rawGraphNode('@subject-1813-stdio-new')).toBeNull();
            } finally {
                StdioIdentityResolver.resolve = originalResolve;
                cleanUp(['18130011', '18130012', '18130013'], ['@subject-1813-stdio', '@subject-1813-stdio-renamed', '@subject-1813-stdio-new']);
                serverInstance.destroy();
            }
        });

        test('once active, an OIDC request acts as its (issuer, sub) identity: no other issuer and no login stands in, and a proxy keeps its host-trusted login', async () => {
            await GraphService.initAsync();
            const
                serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: []}),
                ISSUER         = 'https://idp.example/realms/neo',
                oidcSubjectOf  = (iss, sub) => ({authProvider: 'oidc', providerBaseUrl: iss, providerUserId: sub}),
                oidc           = (login, iss, sub) => ({userId: login, username: login, source: 'oidc', ...oidcSubjectOf(iss, sub)});

            try {
                GraphService.createBoundIdentity({id: '@subject-1813-oidc', type: 'AgentIdentity', name: 'oidc', properties: {accountType: 'agent'}},
                    {subject: oidcSubjectOf(ISSUER, '18130021')});
                GraphService.upsertNode({id: '@subject-1813-oidc-legacy', type: 'AgentIdentity', name: 'bound by preferred_username'});
                GraphService.upsertNode({id: '@subject-1813-proxied', type: 'AgentIdentity', name: 'proxied'});

                // dormant: preferred_username selects as before, and nothing is bound ahead of the gate
                expect(await serverInstance.buildRequestContext(oidc('subject-1813-oidc-legacy', ISSUER, '18130022')))
                    .toMatchObject({userId: 'subject-1813-oidc-legacy', agentIdentityNodeId: '@subject-1813-oidc-legacy'});
                expect(readSubjectBinding(sqlite(), oidcSubjectOf(ISSUER, '18130022'))).toBeNull();

                sqlite().transaction(() => activateSubjectBinding(sqlite(), {cutoverRevision: 'cutover-fixture', at: 1}))();

                expect(await serverInstance.buildRequestContext(oidc('renamed', ISSUER, '18130021')))
                    .toMatchObject({userId: 'subject-1813-oidc', agentIdentityNodeId: '@subject-1813-oidc'});

                // the same sub under another issuer is another subject; the legacy identity waits for its cutover bind
                for (const request of [oidc('subject-1813-oidc', 'https://other.example/realms/neo', '18130021'), oidc('subject-1813-oidc-legacy', ISSUER, '18130022')]) {
                    await expect(serverInstance.buildRequestContext(request)).rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_UNBOUND'});
                }

                // an issuer the verifier could not confirm leaves the subject incomplete
                await expect(serverInstance.buildRequestContext({...oidc('subject-1813-oidc', ISSUER, '18130021'), providerBaseUrl: undefined}))
                    .rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_REQUIRED'});

                expect(await serverInstance.buildRequestContext({userId: 'subject-1813-proxied', username: 'subject-1813-proxied', source: 'proxy-header'}))
                    .toMatchObject({userId: 'subject-1813-proxied', agentIdentityNodeId: '@subject-1813-proxied'});
            } finally {
                cleanUp(['18130021', '18130022'], ['@subject-1813-oidc', '@subject-1813-oidc-legacy', '@subject-1813-proxied']);
                serverInstance.destroy();
            }
        });

        test('while dormant, an OIDC source allowed to create keeps the legacy node and binds nothing; once active it binds in the same transaction', async () => {
            await GraphService.initAsync();
            const
                serverInstance = await createServerWithoutBoot({autoProvisionIdentitySources: ['oidc']}),
                oidcSubjectOf  = sub => ({authProvider: 'oidc', providerBaseUrl: 'https://idp.example/realms/neo', providerUserId: sub}),
                oidc           = (login, sub) => ({userId: login, username: login, source: 'oidc', ...oidcSubjectOf(sub)});

            try {
                expect(await serverInstance.buildRequestContext(oidc('subject-1813-oidc-created', '18130031')))
                    .toMatchObject({userId: 'subject-1813-oidc-created', agentIdentityNodeId: '@subject-1813-oidc-created'});
                expect(rawGraphNode('@subject-1813-oidc-created')?.label).toBe('AgentIdentity');
                expect(readSubjectBinding(sqlite(), oidcSubjectOf('18130031')), 'no protected binding ahead of the gate').toBeNull();

                sqlite().transaction(() => activateSubjectBinding(sqlite(), {cutoverRevision: 'cutover-fixture', at: 1}))();

                expect(await serverInstance.buildRequestContext(oidc('subject-1813-oidc-new', '18130032')))
                    .toMatchObject({agentIdentityNodeId: '@subject-1813-oidc-new'});
                expect(readSubjectBinding(sqlite(), oidcSubjectOf('18130032'))).toMatchObject({identityId: '@subject-1813-oidc-new'});
            } finally {
                cleanUp(['18130031', '18130032'], ['@subject-1813-oidc-created', '@subject-1813-oidc-new']);
                serverInstance.destroy();
            }
        });

        test('a provider-stamped stdio result without a login stays single-tenant while dormant, and decides by its subject once active', async () => {
            await GraphService.initAsync();
            const
                serverInstance        = await createServerWithoutBoot(),
                StdioIdentityResolver = (await import('../../../../../../../ai/mcp/server/shared/services/StdioIdentityResolver.mjs')).default,
                originalResolve       = StdioIdentityResolver.resolve,
                loginless             = fields => {
                    StdioIdentityResolver.resolve = async () => ({githubLogin: undefined, username: undefined, source: 'gh-cli', ...fields})
                };

            try {
                GraphService.createBoundIdentity({id: '@subject-1813-loginless', type: 'AgentIdentity', name: 'loginless', properties: {accountType: 'agent'}},
                    {subject: subject('18130041')});

                loginless(subject('18130041'));
                expect(await serverInstance.resolveStdioIdentity(), 'dormant: unchanged').toBeNull();

                sqlite().transaction(() => activateSubjectBinding(sqlite(), {cutoverRevision: 'cutover-fixture', at: 1}))();

                expect(await serverInstance.resolveStdioIdentity())
                    .toMatchObject({userId: 'subject-1813-loginless', agentIdentityNodeId: '@subject-1813-loginless', source: 'gh-cli'});

                loginless({...subject('18130042'), providerBaseUrl: undefined});
                await expect(serverInstance.resolveStdioIdentity()).rejects.toMatchObject({code: 'NEO_AGENT_IDENTITY_SUBJECT_REQUIRED'});
            } finally {
                StdioIdentityResolver.resolve = originalResolve;
                cleanUp(['18130041', '18130042'], ['@subject-1813-loginless']);
                serverInstance.destroy();
            }
        });

        test('once active, NEO_AGENT_IDENTITY keeps the login binding and never reads the activation', async () => {
            await GraphService.initAsync();
            const
                serverInstance        = await createServerWithoutBoot(),
                StdioIdentityResolver = (await import('../../../../../../../ai/mcp/server/shared/services/StdioIdentityResolver.mjs')).default,
                originalResolve       = StdioIdentityResolver.resolve;

            StdioIdentityResolver.resolve = async () => ({githubLogin: 'subject-1813-pinned', username: 'subject-1813-pinned', source: 'env-var'});

            try {
                GraphService.upsertNode({id: '@subject-1813-pinned', type: 'AgentIdentity', name: 'pinned'});
                sqlite().transaction(() => activateSubjectBinding(sqlite(), {cutoverRevision: 'cutover-fixture', at: 1}))();

                expect(await serverInstance.resolveStdioIdentity())
                    .toEqual({userId: 'subject-1813-pinned', username: 'subject-1813-pinned', agentIdentityNodeId: '@subject-1813-pinned', source: 'env-var'});

                // an env-pinned harness boots even where the activation cannot be read
                serverInstance.readSubjectSelection = async () => { throw Object.assign(new Error('unreadable'), {code: 'NEO_AGENT_IDENTITY_SUBJECT_UNAVAILABLE'}) };
                await expect(serverInstance.resolveStdioIdentity()).resolves.toMatchObject({agentIdentityNodeId: '@subject-1813-pinned'});
            } finally {
                StdioIdentityResolver.resolve = originalResolve;
                cleanUp([], ['@subject-1813-pinned']);
                serverInstance.destroy();
            }
        });
    });
});
