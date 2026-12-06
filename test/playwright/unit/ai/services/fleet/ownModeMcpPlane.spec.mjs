import {setup} from '../../../../setup.mjs';

const appName = 'OwnModeMcpPlaneTest';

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

import {test, expect}                  from '@playwright/test';
import crypto                          from 'node:crypto';
import fs                              from 'node:fs';
import os                              from 'node:os';
import path                            from 'node:path';
import {fileURLToPath}                 from 'node:url';
import {z}                             from 'zod';
import {McpServer}                     from '@modelcontextprotocol/sdk/server/mcp.js';
import {createMcpExpressApp}           from '@modelcontextprotocol/sdk/server/express.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {requireBearerAuth}             from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import {InvalidTokenError}             from '@modelcontextprotocol/sdk/server/auth/errors.js';
import {Client}                        from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport}          from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import Neo                             from 'neo.mjs/src/Neo.mjs';
import * as core                       from 'neo.mjs/src/core/_export.mjs';
import {
    hashSeatToken,
    readSeatTokenRegistry
}                                        from '../../../../../../ai/mcp/server/shared/helpers/seatToken.mjs';
import AuthService                 from '../../../../../../ai/mcp/server/shared/services/AuthService.mjs';
import FleetLifecycleService       from '../../../../../../ai/services/fleet/FleetLifecycleService.mjs';
import FleetManager                from '../../../../../../ai/services/fleet/FleetManager.mjs';
import FleetTenantService          from '../../../../../../ai/services/fleet/FleetTenantService.mjs';
import {startLoopbackPlaneIngress} from '../../../../../../ai/services/fleet/loopbackPlaneIngress.mjs';
import {
    createOwnModeSeatTokenProvisioner,
    ensureOwnModeSeatTokenRegistry
}                                        from '../../../../../../ai/services/fleet/ownModeSeatTokenProvisioner.mjs';
import {resolveSeatPlaneTarget}          from '../../../../../../ai/services/fleet/resolveSeatPlaneTarget.mjs';
import {createManagedAgentWorkspacePlan} from '../../../../../../ai/services/fleet/managedAgentWorkspacePlan.mjs';
import {startAgentProvisioned}           from '../../../../../../ai/services/fleet/startAgentProvisioned.mjs';

const
    BRIDGE_ENTRYPOINT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../ai/mcp/client/stdioToStreamableHttp.mjs'),
    QUIET_LOGGER      = {info: () => {}, warn: () => {}, error: () => {}};

/**
 * @summary Starts a real Streamable HTTP Express+MCP server protected by `AuthService.createSeatTokenVerifier`.
 * @param {Object} options
 * @param {String} options.name Server identifier.
 * @param {String} options.registryPath Path to shared seat-token registry JSON.
 * @param {String} options.planeId Canonical plane id.
 * @param {String} options.dataRoot Canonical plane data root reported by `healthcheck`.
 * @param {Array<{name: String, description: String}>} options.extraTools Additional server-specific tools.
 * @returns {Promise<{port: Number, close: Function}>}
 */
async function startSeatTokenMcpServer({name, registryPath, planeId, dataRoot, extraTools}) {
    const
        app      = createMcpExpressApp({allowedHosts: ['127.0.0.1', 'localhost', '[::1]']}),
        verifier = AuthService.createSeatTokenVerifier({
            aiConfig: {auth: {seatTokenRegistryPath: registryPath}, plane: {id: planeId}},
            logger  : QUIET_LOGGER,
            InvalidTokenError
        }),
        transports = new Map(),
        mcpServers = new Map();

    app.use(requireBearerAuth({verifier, requiredScopes: []}));

    const buildMcpServer = currentAuth => {
        const mcpServer = new McpServer({name, version: '1.0.0'});

        mcpServer.registerTool('healthcheck', {
            description: 'Plane identity healthcheck',
            inputSchema: {scope: z.string().optional()}
        }, async () => ({
            content: [{type: 'text', text: JSON.stringify({plane: {id: planeId, dataRoot}})}]
        }));

        mcpServer.registerTool('list_permissions', {
            description: 'Return caller identity bound from seat token'
        }, async () => ({
            content: [{type: 'text', text: JSON.stringify({identity: `@${currentAuth().userId}`})}]
        }));

        for (const tool of extraTools) {
            mcpServer.registerTool(tool.name, {description: tool.description}, async () => ({
                content: [{type: 'text', text: JSON.stringify({ok: true, tool: tool.name})}]
            }))
        }

        return mcpServer
    };

    app.all('/mcp', async (req, res) => {
        const sessionId = req.headers['mcp-session-id'];
        let transport;

        if (sessionId) {
            transport = transports.get(sessionId);
            if (!transport) {
                res.status(404).json({error: 'Session not found'});
                return
            }
        } else {
            let currentAuth = req.auth;

            transport = new StreamableHTTPServerTransport({
                sessionIdGenerator  : () => crypto.randomUUID(),
                onsessioninitialized: id => {
                    transports.set(id, transport)
                },
                onsessionclosed: id => {
                    transports.delete(id);
                    const serverInstance = mcpServers.get(id);
                    mcpServers.delete(id);
                    serverInstance?.close?.().catch(() => {})
                }
            });

            const mcpServer = buildMcpServer(() => currentAuth);

            await mcpServer.connect(transport);

            const originalHandle = transport.handleRequest.bind(transport);

            transport.handleRequest = async (r, w, body) => {
                currentAuth = r.auth;
                return originalHandle(r, w, body)
            };

            if (transport.sessionId) mcpServers.set(transport.sessionId, mcpServer)
        }

        await transport.handleRequest(req, res, req.body)
    });

    const httpServer = await new Promise((resolve, reject) => {
        const server = app.listen(0, '127.0.0.1', () => resolve(server));
        server.on('error', reject)
    });

    return {
        port : httpServer.address().port,
        close: async () => {
            for (const serverInstance of mcpServers.values()) {
                await serverInstance.close().catch(() => {})
            }
            for (const transport of transports.values()) {
                await transport.close().catch(() => {})
            }
            transports.clear();
            mcpServers.clear();
            await new Promise((resolve, reject) => {
                httpServer.close(err => err ? reject(err) : resolve());
                httpServer.closeAllConnections?.()
            })
        }
    }
}

test.describe.serial('own-mode local HTTP MCP plane end-to-end', () => {
    const tempDirs = [];
    const closers  = [];

    function makeTempDir(prefix) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir
    }

    test.afterEach(async () => {
        FleetManager.managedRoot              = null;
        FleetManager.lifecycleService         = null;
        FleetManager.provisionAndStartFn      = null;
        FleetManager.planeBase                = null;
        FleetManager.provisionPlaneCredential = null;
        FleetTenantService.dataDir            = null;
        FleetTenantService.probeFn            = null;

        while (closers.length > 0) {
            await closers.pop()()
        }
        while (tempDirs.length > 0) {
            fs.rmSync(tempDirs.pop(), {recursive: true, force: true})
        }
    });

    test('connects real MCP clients to both /mc/mcp and /kb/mcp through loopback ingress, proves seat token via FleetTenantService, and rejects unauthenticated/wrong tokens', async () => {
        const
            planeId      = 'own-mode-e2e-plane',
            dataDir      = makeTempDir('neo-own-plane-data-'),
            dataRoot     = makeTempDir('neo-own-plane-root-'),
            registryPath = path.join(dataDir, 'seat-tokens', 'registry.json');

        FleetTenantService.dataDir = dataDir;
        FleetTenantService.probeFn = null;

        await ensureOwnModeSeatTokenRegistry({registryPath, planeId});

        const mcServer = await startSeatTokenMcpServer({
            name      : 'neo-mjs-memory-core',
            registryPath,
            planeId,
            dataRoot,
            extraTools: [{name: 'add_memory', description: 'Persist memory'}]
        });
        closers.push(mcServer.close);

        const kbServer = await startSeatTokenMcpServer({
            name      : 'neo-mjs-knowledge-base',
            registryPath,
            planeId,
            dataRoot,
            extraTools: [{name: 'query_documents', description: 'Query KB documents'}]
        });
        closers.push(kbServer.close);

        const ingress = await startLoopbackPlaneIngress({mcPort: mcServer.port, kbPort: kbServer.port});
        closers.push(ingress.close);

        // 1. Placement + logical plan routes MC and KB to streamable-http while NL/GH stay stdio.
        const placement = resolveSeatPlaneTarget({
            target     : null,
            harnessType: 'codex',
            planeBase  : ingress.baseUrl
        });

        expect(placement).toEqual({
            kind     : 'plane',
            endpoint : ingress.baseUrl,
            resources: {
                'memory-core'   : {url: `${ingress.baseUrl}/mc/mcp`},
                'knowledge-base': {url: `${ingress.baseUrl}/kb/mcp`}
            }
        });

        const plan = createManagedAgentWorkspacePlan({
            agent    : {id: 'neo-gemini-julia', harnessType: 'codex'},
            mcpMatrix: {
                'memory-core'    : true,
                'knowledge-base' : true,
                'neural-link'    : true,
                'github-workflow': true,
                'gitlab-workflow': false
            },
            mcpTarget: {
                kind            : 'tenant',
                credentialEnvVar: 'NEO_MCP_REMOTE_TOKEN',
                resources       : placement.resources
            }
        });

        const byKey = Object.fromEntries(plan.mcpServers.map(row => [row.key, row]));

        expect(byKey['memory-core'].transport).toBe('streamable-http');
        expect(byKey['memory-core'].url).toBe(`${ingress.baseUrl}/mc/mcp`);
        expect(byKey['knowledge-base'].transport).toBe('streamable-http');
        expect(byKey['knowledge-base'].url).toBe(`${ingress.baseUrl}/kb/mcp`);
        expect(byKey['neural-link'].transport).toBe('stdio');
        expect(byKey['github-workflow'].transport).toBe('stdio');

        // 2. Provision a seat token and prove it via real FleetTenantService against the real ingress.
        const provision = createOwnModeSeatTokenProvisioner({registryPath, planeId});
        const seatToken = await provision({agentIdentityNodeId: 'AGENT_IDENTITY:@neo-gemini-julia'});

        const stored = await FleetTenantService.storeSeatPlaneCredential({
            planeBase : ingress.baseUrl,
            agentId   : 'neo-gemini-julia',
            identity  : '@neo-gemini-julia',
            credential: seatToken,
            ifAbsent  : true
        });

        expect(stored).toEqual({status: 'stored', endpoint: ingress.baseUrl, agentId: 'neo-gemini-julia'});

        const resolved = FleetTenantService.resolveSeatPlaneCredential({
            planeBase: ingress.baseUrl,
            agentId  : 'neo-gemini-julia'
        });

        expect(resolved).toEqual({credential: seatToken, plane: {id: planeId, dataRoot}});

        const probed = await FleetTenantService.probeSeatPlaneCredential({
            planeBase       : ingress.baseUrl,
            credential      : resolved.credential,
            expectedIdentity: '@neo-gemini-julia',
            expectedPlane   : resolved.plane
        });

        expect(probed).toEqual({ok: true, verdict: 'proved'});

        // 3. Connect real MCP Clients to both /mc/mcp and /kb/mcp through the loopback ingress.
        const mcClient = new Client({name: 'own-mode-mc-client', version: '1.0.0'}, {capabilities: {}});
        await mcClient.connect(new StreamableHTTPClientTransport(new URL(`${ingress.baseUrl}/mc/mcp`), {
            requestInit: {headers: {Authorization: `Bearer ${seatToken}`}}
        }));
        closers.push(() => mcClient.close().catch(() => {}));

        const mcTools = await mcClient.listTools();
        expect(mcTools.tools.map(t => t.name)).toEqual(expect.arrayContaining(['healthcheck', 'list_permissions', 'add_memory']));

        const mcWho = await mcClient.callTool({name: 'list_permissions', arguments: {}});
        expect(JSON.parse(mcWho.content[0].text)).toEqual({identity: '@neo-gemini-julia'});

        const kbClient = new Client({name: 'own-mode-kb-client', version: '1.0.0'}, {capabilities: {}});
        await kbClient.connect(new StreamableHTTPClientTransport(new URL(`${ingress.baseUrl}/kb/mcp`), {
            requestInit: {headers: {Authorization: `Bearer ${seatToken}`}}
        }));
        closers.push(() => kbClient.close().catch(() => {}));

        const kbTools = await kbClient.listTools();
        expect(kbTools.tools.map(t => t.name)).toEqual(expect.arrayContaining(['healthcheck', 'list_permissions', 'query_documents']));

        // 4. Verify unauthenticated and wrong-token requests are rejected (401).
        for (const headers of [{}, {Authorization: 'Bearer invalid-wrong-token'}]) {
            for (const route of ['/mc/mcp', '/kb/mcp']) {
                const resp = await fetch(`${ingress.baseUrl}${route}`, {
                    method : 'POST',
                    headers: {
                        Accept        : 'application/json, text/event-stream',
                        'Content-Type': 'application/json',
                        ...headers
                    },
                    body: JSON.stringify({
                        jsonrpc: '2.0',
                        id     : 1,
                        method : 'initialize',
                        params : {
                            protocolVersion: '2024-11-05',
                            capabilities   : {},
                            clientInfo     : {name: 'unauth-probe', version: '1.0.0'}
                        }
                    })
                });
                expect(resp.status, `${route} auth rejection`).toBe(401)
            }
        }
    });

    test('startAgentProvisioned uses provisionPlaneCredential in own mode when !stored and preserves Forge PAT in plane-attach mode', async () => {
        const
            planeId      = 'own-mode-start-plane',
            dataDir      = makeTempDir('neo-own-start-data-'),
            dataRoot     = makeTempDir('neo-own-start-root-'),
            registryPath = path.join(dataDir, 'seat-tokens', 'registry.json');

        FleetTenantService.dataDir = dataDir;
        FleetTenantService.probeFn = null;

        await ensureOwnModeSeatTokenRegistry({registryPath, planeId});

        const mcServer = await startSeatTokenMcpServer({
            name      : 'neo-mjs-memory-core',
            registryPath,
            planeId,
            dataRoot,
            extraTools: [{name: 'add_memory', description: 'Persist memory'}]
        });
        closers.push(mcServer.close);

        const kbServer = await startSeatTokenMcpServer({
            name      : 'neo-mjs-knowledge-base',
            registryPath,
            planeId,
            dataRoot,
            extraTools: [{name: 'query_documents', description: 'Query KB documents'}]
        });
        closers.push(kbServer.close);

        const ingress = await startLoopbackPlaneIngress({mcPort: mcServer.port, kbPort: kbServer.port});
        closers.push(ingress.close);

        const buildLifecycle = agentId => {
            const
                controller = new AbortController(),
                startCalls = [],
                agent      = {
                    id            : agentId,
                    githubUsername: agentId,
                    harnessType   : 'codex',
                    launchOwner   : 'fleet',
                    seatHome      : `/managed/${agentId}`,
                    mcpTarget     : null,
                    metadata      : {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}
                };

            return {
                startCalls,
                isRunning                      : () => false,
                status                         : id => ({id, running: false, state: 'stopped'}),
                beginStart                     : () => controller.signal,
                finishStart                    : () => {},
                canceledStart                  : id => ({id, state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'}),
                getInstanceRoot                : () => '/instances',
                resolveHarnessGeneration       : async () => null,
                dependencySkipSignal           : (_id, signal) => signal,
                resolveResidentMcpEnvironment  : () => ({}),
                assertRemoteMcpCapability      : async () => ({harnessType: 'codex', binaryPath: '/bin/codex', launchBinaryPath: '/bin/codex'}),
                inspectPreparedRemoteMcpAdapter: async args => ({harnessType: args.agent.harnessType, inspected: true}),
                setPendingDependencies         : () => true,
                setGitIdentity                 : () => true,
                setRepoOutcomes                : () => true,
                getRegistry                    : () => ({
                    getDataDir       : () => dataDir,
                    getAgent         : id => id === agentId ? agent : null,
                    getDefinition    : id => id === agentId ? agent : null,
                    resolveCredential: () => 'ghp_seat_forge_pat'
                }),
                start: async (id, opts) => {
                    startCalls.push({id, opts});
                    return {id, running: true, state: 'running', pid: 101, startedAt: '2026-12-04T10:00:00.000Z'}
                }
            }
        };

        // Case A: own-mode provisionPlaneCredential supplied -> mints seat token distinct from Forge PAT.
        const
            ownLifecycle     = buildLifecycle('neo-gemini-julia'),
            provisionerCalls = [],
            realProvisioner  = createOwnModeSeatTokenProvisioner({registryPath, planeId});

        await startAgentProvisioned({
            lifecycleService        : ownLifecycle,
            tenantService           : FleetTenantService,
            agentId                 : 'neo-gemini-julia',
            managedRoot             : '/managed',
            planeBase               : ingress.baseUrl,
            provisionPlaneCredential: async args => {
                provisionerCalls.push(args);
                return realProvisioner(args)
            },
            resolveGitIdentity   : async () => ({state: 'derived', source: 'verified-primary', name: 'Julia', email: 'julia@example.test'}),
            convergeGitIdentity  : async () => ({state: 'converged', scope: 'local', action: 'kept'}),
            ensureRepo           : async () => `/managed/neo-gemini-julia/neomjs-neo`,
            fastForwardRepo      : async () => null,
            installDependencies  : async ({checkouts}) => checkouts.map(({repoSlug}) => ({repoSlug, state: 'present'})),
            importMemory         : async () => ({state: 'none'}),
            excludeWorkspaceFiles: ({targetRepoRoot}) => ({repoRoot: targetRepoRoot, paths: [], verified: true}),
            prepareWorkspace     : async ({targetRepoRoot, agentosRuntimeRoot}) => ({targetRepoRoot, agentosRuntimeRoot, mcpPlan: []}),
            readModelCatalog     : async () => ({state: 'unsupported'})
        });

        expect(provisionerCalls).toEqual([{
            agentId            : 'neo-gemini-julia',
            expectedIdentity   : '@neo-gemini-julia',
            agentIdentityNodeId: 'AGENT_IDENTITY:@neo-gemini-julia',
            planeBase          : ingress.baseUrl
        }]);
        expect(ownLifecycle.startCalls).toHaveLength(1);
        expect(ownLifecycle.startCalls[0].opts.resolvedCredential).toBe('ghp_seat_forge_pat');
        expect(ownLifecycle.startCalls[0].opts.resolvedMcpCredential).not.toBe('ghp_seat_forge_pat');
        expect(ownLifecycle.startCalls[0].opts.resolvedMcpEndpoint).toBe(ingress.baseUrl);

        // Case B: provisionPlaneCredential omitted -> plane-attach preserves existing Forge PAT fallback.
        const
            attachLifecycle = buildLifecycle('neo-opus-ada'),
            storedCreds     = [],
            attachTenant    = {
                resolveSeatPlaneCredential: () => storedCreds.at(-1) ?? null,
                storeSeatPlaneCredential  : async args => {
                    storedCreds.push({credential: args.credential, plane: {id: planeId, dataRoot}});
                    return {status: 'stored', endpoint: args.planeBase, agentId: args.agentId}
                },
                probeSeatPlaneCredential: async () => ({ok: true, verdict: 'proved'})
            };

        await startAgentProvisioned({
            lifecycleService     : attachLifecycle,
            tenantService        : attachTenant,
            agentId              : 'neo-opus-ada',
            managedRoot          : '/managed',
            planeBase            : ingress.baseUrl,
            resolveGitIdentity   : async () => ({state: 'derived', source: 'verified-primary', name: 'Ada', email: 'ada@example.test'}),
            convergeGitIdentity  : async () => ({state: 'converged', scope: 'local', action: 'kept'}),
            ensureRepo           : async () => `/managed/neo-opus-ada/neomjs-neo`,
            fastForwardRepo      : async () => null,
            installDependencies  : async ({checkouts}) => checkouts.map(({repoSlug}) => ({repoSlug, state: 'present'})),
            importMemory         : async () => ({state: 'none'}),
            excludeWorkspaceFiles: ({targetRepoRoot}) => ({repoRoot: targetRepoRoot, paths: [], verified: true}),
            prepareWorkspace     : async ({targetRepoRoot, agentosRuntimeRoot}) => ({targetRepoRoot, agentosRuntimeRoot, mcpPlan: []}),
            readModelCatalog     : async () => ({state: 'unsupported'})
        });

        expect(attachLifecycle.startCalls[0].opts.resolvedCredential).toBe('ghp_seat_forge_pat');
        expect(attachLifecycle.startCalls[0].opts.resolvedMcpCredential).toBe('ghp_seat_forge_pat');

        // Case C: rejected binding preserves exact diagnostic split between provisioned credential and existing PAT.
        const failingTenant = {
            resolveSeatPlaneCredential: () => null,
            storeSeatPlaneCredential  : async () => ({status: 'rejected', reason: 'registry rejected'}),
            probeSeatPlaneCredential  : async () => ({ok: false})
        };

        await expect(startAgentProvisioned({
            lifecycleService        : buildLifecycle('neo-gemini-julia'),
            tenantService           : failingTenant,
            agentId                 : 'neo-gemini-julia',
            managedRoot             : '/managed',
            planeBase               : ingress.baseUrl,
            provisionPlaneCredential: async () => 'minted-seat-token',
            resolveGitIdentity      : async () => ({state: 'derived', source: 'verified-primary', name: 'Julia', email: 'julia@example.test'}),
            convergeGitIdentity     : async () => ({state: 'converged', scope: 'local', action: 'kept'}),
            readModelCatalog        : async () => ({state: 'unsupported'})
        })).rejects.toThrow(/could not bind its provisioned plane credential to the Fleet plane/);

        await expect(startAgentProvisioned({
            lifecycleService   : buildLifecycle('neo-opus-ada'),
            tenantService      : failingTenant,
            agentId            : 'neo-opus-ada',
            managedRoot        : '/managed',
            planeBase          : ingress.baseUrl,
            resolveGitIdentity : async () => ({state: 'derived', source: 'verified-primary', name: 'Ada', email: 'ada@example.test'}),
            convergeGitIdentity: async () => ({state: 'converged', scope: 'local', action: 'kept'}),
            readModelCatalog   : async () => ({state: 'unsupported'})
        })).rejects.toThrow(/could not bind its existing PAT to the Fleet plane/)
    });

    test('FleetManager forwards provisionPlaneCredential to provisionAndStartFn', async () => {
        const
            calls       = [],
            provisioner = async () => 'own-mode-seat-token',
            lifecycle   = Object.assign(Object.create(FleetLifecycleService), {
                pendingStarts       : new Map(),
                processes           : new Map(),
                leasesAdopted       : true,
                getLaunchAdmission  : () => ({revocationMark: () => null, revoke: () => null}),
                adoptLeasedSeats    : () => {},
                refreshAdoptedSeat  : () => {},
                isRunning           : () => false,
                dependencySkipSignal: (_id, signal) => signal,
                getRegistry         : () => ({
                    getAgent: id => id === 'neo-gemini-julia' ? {id: 'neo-gemini-julia', harnessType: 'codex', launchOwner: 'fleet'} : null
                })
            });

        FleetManager.managedRoot              = '/managed';
        FleetManager.lifecycleService         = lifecycle;
        FleetManager.planeBase                = 'http://127.0.0.1:4100';
        FleetManager.provisionPlaneCredential = provisioner;
        FleetManager.provisionAndStartFn      = async args => {
            calls.push(args);
            return {id: args.agentId, state: 'running', pid: 202}
        };

        await FleetManager.startAgent('neo-gemini-julia');

        expect(calls).toHaveLength(1);
        expect(calls[0].planeBase).toBe('http://127.0.0.1:4100');
        expect(calls[0].provisionPlaneCredential).toBe(provisioner)
    });

    /**
     * @summary Starts real seat-token-protected MC and KB Streamable HTTP servers fronted by
     * `startLoopbackPlaneIngress` and wires `FleetTenantService` to a fresh temporary data dir.
     * @param {String} planeId Canonical plane identifier.
     * @returns {Promise<Object>}
     */
    async function startOwnModePlaneFixture(planeId) {
        const
            dataDir      = makeTempDir('neo-own-fixture-data-'),
            dataRoot     = makeTempDir('neo-own-fixture-root-'),
            registryPath = path.join(dataDir, 'seat-tokens', 'registry.json');

        FleetTenantService.dataDir = dataDir;
        FleetTenantService.probeFn = null;

        await ensureOwnModeSeatTokenRegistry({registryPath, planeId});

        const mcServer = await startSeatTokenMcpServer({
            name      : 'neo-mjs-memory-core',
            registryPath,
            planeId,
            dataRoot,
            extraTools: [{name: 'add_memory', description: 'Persist memory'}]
        });
        closers.push(mcServer.close);

        const kbServer = await startSeatTokenMcpServer({
            name      : 'neo-mjs-knowledge-base',
            registryPath,
            planeId,
            dataRoot,
            extraTools: [{name: 'query_documents', description: 'Query KB documents'}]
        });
        closers.push(kbServer.close);

        const ingress = await startLoopbackPlaneIngress({mcPort: mcServer.port, kbPort: kbServer.port});
        closers.push(ingress.close);

        return {planeId, dataDir, dataRoot, registryPath, ingress}
    }

    /**
     * @summary Builds a recording lifecycle stub for `startAgentProvisioned` concurrency tests.
     * @param {String} agentId Seat identifier.
     * @param {String} dataDir Registry data directory.
     * @param {Object} [options]
     * @param {String} [options.githubUsername] Provider login for shared-identity seats.
     * @returns {Object}
     */
    function buildSeatLifecycle(agentId, dataDir, {githubUsername = agentId} = {}) {
        const
            controller = new AbortController(),
            startCalls = [],
            agent      = {
                id         : agentId,
                githubUsername,
                harnessType: 'codex',
                launchOwner: 'fleet',
                seatHome   : `/managed/${agentId}`,
                mcpTarget  : null,
                metadata   : {repo: {repoSlug: 'neomjs/neo', cloneUrl: 'https://github.com/neomjs/neo.git'}}
            };

        return {
            startCalls,
            isRunning                      : () => false,
            status                         : id => ({id, running: false, state: 'stopped'}),
            beginStart                     : () => controller.signal,
            finishStart                    : () => {},
            canceledStart                  : id => ({id, state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'}),
            getInstanceRoot                : () => '/instances',
            resolveHarnessGeneration       : async () => null,
            dependencySkipSignal           : (_id, signal) => signal,
            resolveResidentMcpEnvironment  : () => ({}),
            assertRemoteMcpCapability      : async () => ({harnessType: 'codex', binaryPath: '/bin/codex', launchBinaryPath: '/bin/codex'}),
            inspectPreparedRemoteMcpAdapter: async args => ({harnessType: args.agent.harnessType, inspected: true}),
            setPendingDependencies         : () => true,
            setGitIdentity                 : () => true,
            setRepoOutcomes                : () => true,
            getRegistry                    : () => ({
                getDataDir       : () => dataDir,
                getAgent         : id => id === agentId ? agent : null,
                getDefinition    : id => id === agentId ? agent : null,
                resolveCredential: () => 'ghp_seat_forge_pat'
            }),
            start: async (id, opts) => {
                startCalls.push({id, opts});
                return {id, running: true, state: 'running', pid: 101, startedAt: '2026-12-04T10:00:00.000Z'}
            }
        }
    }

    /**
     * @summary Builds isolated workspace/git options for `startAgentProvisioned`.
     * @param {Object} params
     * @returns {Object}
     */
    function buildStartOptions({lifecycleService, tenantService = FleetTenantService, agentId, planeBase, provisionPlaneCredential = null}) {
        return {
            lifecycleService,
            tenantService,
            agentId,
            managedRoot          : '/managed',
            planeBase,
            provisionPlaneCredential,
            resolveGitIdentity   : async () => ({state: 'derived', source: 'verified-primary', name: agentId, email: `${agentId}@example.test`}),
            convergeGitIdentity  : async () => ({state: 'converged', scope: 'local', action: 'kept'}),
            ensureRepo           : async () => `/managed/${agentId}/neomjs-neo`,
            fastForwardRepo      : async () => null,
            installDependencies  : async ({checkouts}) => checkouts.map(({repoSlug}) => ({repoSlug, state: 'present'})),
            importMemory         : async () => ({state: 'none'}),
            excludeWorkspaceFiles: ({targetRepoRoot}) => ({repoRoot: targetRepoRoot, paths: [], verified: true}),
            prepareWorkspace     : async ({targetRepoRoot, agentosRuntimeRoot}) => ({targetRepoRoot, agentosRuntimeRoot, mcpPlan: []}),
            readModelCatalog     : async () => ({state: 'unsupported'})
        }
    }

    /**
     * @summary Verifies real MCP `tools/list` on both `/mc/mcp` and `/kb/mcp` and caller identity on MC.
     * @param {Object} params
     * @returns {Promise<void>}
     */
    async function verifyLiveMcpEndpoints({baseUrl, token, expectedIdentity}) {
        const mcClient = new Client({name: 'verify-mc', version: '1.0.0'}, {capabilities: {}});
        await mcClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mc/mcp`), {
            requestInit: {headers: {Authorization: `Bearer ${token}`}}
        }));
        closers.push(() => mcClient.close().catch(() => {}));

        const mcTools = await mcClient.listTools();
        expect(mcTools.tools.map(t => t.name)).toEqual(expect.arrayContaining(['healthcheck', 'list_permissions', 'add_memory']));

        const mcWho = await mcClient.callTool({name: 'list_permissions', arguments: {}});
        expect(JSON.parse(mcWho.content[0].text)).toEqual({identity: expectedIdentity});

        const kbClient = new Client({name: 'verify-kb', version: '1.0.0'}, {capabilities: {}});
        await kbClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/kb/mcp`), {
            requestInit: {headers: {Authorization: `Bearer ${token}`}}
        }));
        closers.push(() => kbClient.close().catch(() => {}));

        const kbTools = await kbClient.listTools();
        expect(kbTools.tools.map(t => t.name)).toEqual(expect.arrayContaining(['healthcheck', 'list_permissions', 'query_documents']))
    }

    test('concurrent overlapping first Starts for the same seat converge on one binding without evicting the active token', async () => {
        const
            {planeId, dataDir, registryPath, ingress} = await startOwnModePlaneFixture('own-mode-concurrent-same-seat'),
            realProvisioner                           = createOwnModeSeatTokenProvisioner({registryPath, planeId}),
            provisionerCalls                          = [],
            provisioner                               = async args => {
                provisionerCalls.push(args);
                return realProvisioner(args)
            },
            firstLifecycle   = buildSeatLifecycle('neo-gemini-julia', dataDir),
            secondLifecycle  = buildSeatLifecycle('neo-gemini-julia', dataDir);

        await Promise.all([
            startAgentProvisioned(buildStartOptions({
                lifecycleService        : firstLifecycle,
                agentId                 : 'neo-gemini-julia',
                planeBase               : ingress.baseUrl,
                provisionPlaneCredential: provisioner
            })),
            startAgentProvisioned(buildStartOptions({
                lifecycleService        : secondLifecycle,
                agentId                 : 'neo-gemini-julia',
                planeBase               : ingress.baseUrl,
                provisionPlaneCredential: provisioner
            }))
        ]);

        expect(provisionerCalls).toHaveLength(1);
        expect(firstLifecycle.startCalls).toHaveLength(1);
        expect(secondLifecycle.startCalls).toHaveLength(1);

        const boundToken = firstLifecycle.startCalls[0].opts.resolvedMcpCredential;

        expect(secondLifecycle.startCalls[0].opts.resolvedMcpCredential).toBe(boundToken);
        expect(FleetTenantService.resolveSeatPlaneCredential({
            planeBase: ingress.baseUrl,
            agentId  : 'neo-gemini-julia'
        })?.credential).toBe(boundToken);

        const registry = readSeatTokenRegistry(registryPath);
        expect(registry.generation).toBe(2);
        expect(registry.rows).toHaveLength(1);

        await verifyLiveMcpEndpoints({
            baseUrl         : ingress.baseUrl,
            token           : boundToken,
            expectedIdentity: '@neo-gemini-julia'
        })
    });

    test('concurrent first Starts for two different seats preserve both seats in registry and authenticate both over HTTP MCP', async () => {
        const
            {planeId, dataDir, registryPath, ingress} = await startOwnModePlaneFixture('own-mode-concurrent-two-seats'),
            provisioner                               = createOwnModeSeatTokenProvisioner({registryPath, planeId}),
            juliaLifecycle                            = buildSeatLifecycle('neo-gemini-julia', dataDir),
            adaLifecycle                              = buildSeatLifecycle('neo-opus-ada', dataDir);

        await Promise.all([
            startAgentProvisioned(buildStartOptions({
                lifecycleService        : juliaLifecycle,
                agentId                 : 'neo-gemini-julia',
                planeBase               : ingress.baseUrl,
                provisionPlaneCredential: provisioner
            })),
            startAgentProvisioned(buildStartOptions({
                lifecycleService        : adaLifecycle,
                agentId                 : 'neo-opus-ada',
                planeBase               : ingress.baseUrl,
                provisionPlaneCredential: provisioner
            }))
        ]);

        const
            juliaToken = juliaLifecycle.startCalls[0].opts.resolvedMcpCredential,
            adaToken   = adaLifecycle.startCalls[0].opts.resolvedMcpCredential;

        expect(juliaToken).not.toBe(adaToken);

        const registry = readSeatTokenRegistry(registryPath);
        expect(registry.generation).toBe(3);
        expect(registry.rows.map(row => row.agentIdentityNodeId).sort()).toEqual([
            'AGENT_IDENTITY:@neo-gemini-julia',
            'AGENT_IDENTITY:@neo-opus-ada'
        ]);

        await verifyLiveMcpEndpoints({
            baseUrl         : ingress.baseUrl,
            token           : juliaToken,
            expectedIdentity: '@neo-gemini-julia'
        });
        await verifyLiveMcpEndpoints({
            baseUrl         : ingress.baseUrl,
            token           : adaToken,
            expectedIdentity: '@neo-opus-ada'
        })
    });

    test('retry recovery after registry write with no encrypted binding rotates the orphaned token and binds cleanly', async () => {
        const
            {planeId, dataDir, registryPath, ingress} = await startOwnModePlaneFixture('own-mode-retry-recovery'),
            realProvisioner                           = createOwnModeSeatTokenProvisioner({registryPath, planeId}),
            mintedTokens                              = [],
            provisioner                               = async args => {
                const token = await realProvisioner(args);
                mintedTokens.push(token);
                return token
            },
            failingBindTenant = {
                resolveSeatPlaneCredential: args => FleetTenantService.resolveSeatPlaneCredential(args),
                storeSeatPlaneCredential  : async () => ({status: 'rejected', reason: 'simulated encrypted-store failure'}),
                probeSeatPlaneCredential  : args => FleetTenantService.probeSeatPlaneCredential(args)
            };

        await expect(startAgentProvisioned(buildStartOptions({
            lifecycleService        : buildSeatLifecycle('neo-gemini-julia', dataDir),
            tenantService           : failingBindTenant,
            agentId                 : 'neo-gemini-julia',
            planeBase               : ingress.baseUrl,
            provisionPlaneCredential: provisioner
        }))).rejects.toThrow(/could not bind its provisioned plane credential/);

        expect(mintedTokens).toHaveLength(1);
        expect(FleetTenantService.resolveSeatPlaneCredential({
            planeBase: ingress.baseUrl,
            agentId  : 'neo-gemini-julia'
        })).toBeNull();
        expect(readSeatTokenRegistry(registryPath).generation).toBe(2);

        const retryLifecycle = buildSeatLifecycle('neo-gemini-julia', dataDir);

        await startAgentProvisioned(buildStartOptions({
            lifecycleService        : retryLifecycle,
            tenantService           : FleetTenantService,
            agentId                 : 'neo-gemini-julia',
            planeBase               : ingress.baseUrl,
            provisionPlaneCredential: provisioner
        }));

        expect(mintedTokens).toHaveLength(2);
        const [orphanedToken, recoveredToken] = mintedTokens;

        expect(recoveredToken).not.toBe(orphanedToken);
        expect(retryLifecycle.startCalls[0].opts.resolvedMcpCredential).toBe(recoveredToken);

        const registry = readSeatTokenRegistry(registryPath);
        expect(registry.generation).toBe(3);
        expect(registry.rows).toHaveLength(1);
        expect(registry.rows[0].tokenHash).toBe(hashSeatToken(recoveredToken));
        expect(registry.previousGenerationHashes).toContain(hashSeatToken(orphanedToken));

        for (const route of ['/mc/mcp', '/kb/mcp']) {
            const resp = await fetch(`${ingress.baseUrl}${route}`, {
                method : 'POST',
                headers: {
                    Accept        : 'application/json, text/event-stream',
                    Authorization : `Bearer ${orphanedToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id     : 1,
                    method : 'initialize',
                    params : {
                        protocolVersion: '2024-11-05',
                        capabilities   : {},
                        clientInfo     : {name: 'stale-token-probe', version: '1.0.0'}
                    }
                })
            });
            expect(resp.status, `${route} orphaned token rejection`).toBe(401)
        }

        await verifyLiveMcpEndpoints({
            baseUrl         : ingress.baseUrl,
            token           : recoveredToken,
            expectedIdentity: '@neo-gemini-julia'
        })
    });

    test('two distinct seat IDs sharing one GitHub login bind distinct tokens and both stay valid against /mc/mcp and /kb/mcp', async () => {
        const
            {planeId, dataDir, registryPath, ingress} = await startOwnModePlaneFixture('own-mode-shared-identity'),
            provisioner                               = createOwnModeSeatTokenProvisioner({registryPath, planeId}),
            seatALifecycle                            = buildSeatLifecycle('neo-gemini-julia-a', dataDir, {githubUsername: 'neo-gemini-julia'}),
            seatBLifecycle                            = buildSeatLifecycle('neo-gemini-julia-b', dataDir, {githubUsername: 'neo-gemini-julia'});

        await startAgentProvisioned(buildStartOptions({
            lifecycleService        : seatALifecycle,
            agentId                 : 'neo-gemini-julia-a',
            planeBase               : ingress.baseUrl,
            provisionPlaneCredential: provisioner
        }));

        await startAgentProvisioned(buildStartOptions({
            lifecycleService        : seatBLifecycle,
            agentId                 : 'neo-gemini-julia-b',
            planeBase               : ingress.baseUrl,
            provisionPlaneCredential: provisioner
        }));

        expect(seatALifecycle.startCalls).toHaveLength(1);
        expect(seatBLifecycle.startCalls).toHaveLength(1);

        const
            tokenA = seatALifecycle.startCalls[0].opts.resolvedMcpCredential,
            tokenB = seatBLifecycle.startCalls[0].opts.resolvedMcpCredential;

        expect(tokenA).not.toBe('ghp_seat_forge_pat');
        expect(tokenB).not.toBe('ghp_seat_forge_pat');
        expect(tokenA).not.toBe(tokenB);

        expect(FleetTenantService.resolveSeatPlaneCredential({
            planeBase: ingress.baseUrl,
            agentId  : 'neo-gemini-julia-a'
        })?.credential).toBe(tokenA);
        expect(FleetTenantService.resolveSeatPlaneCredential({
            planeBase: ingress.baseUrl,
            agentId  : 'neo-gemini-julia-b'
        })?.credential).toBe(tokenB);

        const registry = readSeatTokenRegistry(registryPath);

        expect(registry.generation).toBe(3);
        expect(registry.rows).toHaveLength(2);
        expect(registry.rows.map(row => row.seatId).sort()).toEqual([
            'neo-gemini-julia-a',
            'neo-gemini-julia-b'
        ]);
        expect(registry.rows.every(row => row.agentIdentityNodeId === 'AGENT_IDENTITY:@neo-gemini-julia')).toBe(true);

        await verifyLiveMcpEndpoints({
            baseUrl         : ingress.baseUrl,
            token           : tokenA,
            expectedIdentity: '@neo-gemini-julia'
        });
        await verifyLiveMcpEndpoints({
            baseUrl         : ingress.baseUrl,
            token           : tokenB,
            expectedIdentity: '@neo-gemini-julia'
        })
    });

    test('AC-4 real-process reopen witness: stdioToStreamableHttp bridges and direct HTTP clients survive quit/reopen with rotated backend ports on stable ingress', async () => {
        const
            planeId      = 'own-mode-reopen-plane',
            dataDir      = makeTempDir('neo-own-reopen-data-'),
            dataRoot     = makeTempDir('neo-own-reopen-root-'),
            registryPath = path.join(dataDir, 'seat-tokens', 'registry.json');

        FleetTenantService.dataDir = dataDir;
        FleetTenantService.probeFn = null;

        await ensureOwnModeSeatTokenRegistry({registryPath, planeId});

        const provision = createOwnModeSeatTokenProvisioner({registryPath, planeId});
        const seatToken = await provision({agentIdentityNodeId: 'AGENT_IDENTITY:@neo-gemini-julia'});

        let
            mcServer1     = await startSeatTokenMcpServer({
                name      : 'neo-mjs-memory-core',
                registryPath,
                planeId,
                dataRoot,
                extraTools: [{name: 'add_memory', description: 'Persist memory'}]
            }),
            kbServer1     = await startSeatTokenMcpServer({
                name      : 'neo-mjs-knowledge-base',
                registryPath,
                planeId,
                dataRoot,
                extraTools: [{name: 'query_documents', description: 'Query KB documents'}]
            }),
            ingress1      = await startLoopbackPlaneIngress({host: '127.0.0.1', port: 0, mcPort: mcServer1.port, kbPort: kbServer1.port});

        const
            stablePort    = ingress1.port,
            stableBaseUrl = ingress1.baseUrl;

        closers.push(async () => { await ingress1?.close().catch(() => {}) });
        closers.push(async () => { await mcServer1?.close().catch(() => {}) });
        closers.push(async () => { await kbServer1?.close().catch(() => {}) });

        const
            unexpectedCloses = [],
            transportErrors  = [],
            bridgeStderr     = {mc: '', kb: ''};
        let closingBridges   = false;

        const createBridgedClient = async (label, routePath) => {
            const transport = new StdioClientTransport({
                command: process.execPath,
                args   : [BRIDGE_ENTRYPOINT, '--url', `${stableBaseUrl}${routePath}`, '--token-env', 'NEO_MCP_REMOTE_TOKEN'],
                env    : {...process.env, NEO_MCP_REMOTE_TOKEN: seatToken},
                stderr : 'pipe'
            });

            transport.stderr?.on('data', chunk => {
                bridgeStderr[label] += chunk.toString('utf8')
            });
            transport.onclose = () => {
                if (!closingBridges) unexpectedCloses.push(label)
            };
            transport.onerror = error => {
                if (!closingBridges) transportErrors.push({label, message: error?.message ?? String(error)})
            };

            const client = new Client({name: `reopen-bridge-${label}`, version: '1.0.0'}, {capabilities: {}});

            await client.connect(transport);
            closers.push(async () => {
                closingBridges = true;
                await client.close().catch(() => {})
            });

            return {client, transport}
        };

        const
            mcBridge = await createBridgedClient('mc', '/mc/mcp'),
            kbBridge = await createBridgedClient('kb', '/kb/mcp');

        const
            mcDirectTransport1 = new StreamableHTTPClientTransport(new URL(`${stableBaseUrl}/mc/mcp`), {
                requestInit: {headers: {Authorization: `Bearer ${seatToken}`}}
            }),
            mcDirectClient1    = new Client({name: 'reopen-direct-mc-1', version: '1.0.0'}, {capabilities: {}});

        await mcDirectClient1.connect(mcDirectTransport1);
        closers.push(() => mcDirectClient1.close().catch(() => {}));

        const
            kbDirectTransport1 = new StreamableHTTPClientTransport(new URL(`${stableBaseUrl}/kb/mcp`), {
                requestInit: {headers: {Authorization: `Bearer ${seatToken}`}}
            }),
            kbDirectClient1    = new Client({name: 'reopen-direct-kb-1', version: '1.0.0'}, {capabilities: {}});

        await kbDirectClient1.connect(kbDirectTransport1);
        closers.push(() => kbDirectClient1.close().catch(() => {}));

        const
            mcBoot1SessionId = mcDirectTransport1.sessionId,
            kbBoot1SessionId = kbDirectTransport1.sessionId;

        expect(typeof mcBoot1SessionId).toBe('string');
        expect(mcBoot1SessionId.length).toBeGreaterThan(0);
        expect(typeof kbBoot1SessionId).toBe('string');
        expect(kbBoot1SessionId.length).toBeGreaterThan(0);

        // Boot 1: verify all 4 clients execute real tool calls cleanly.
        for (const [label, client] of [['mc-bridge', mcBridge.client], ['mc-direct', mcDirectClient1]]) {
            const who = await client.callTool({name: 'list_permissions', arguments: {}});
            expect(JSON.parse(who.content[0].text), `${label} Boot-1 identity`).toEqual({identity: '@neo-gemini-julia'});
            const added = await client.callTool({name: 'add_memory', arguments: {}});
            expect(JSON.parse(added.content[0].text), `${label} Boot-1 add_memory`).toEqual({ok: true, tool: 'add_memory'})
        }
        for (const [label, client] of [['kb-bridge', kbBridge.client], ['kb-direct', kbDirectClient1]]) {
            const who = await client.callTool({name: 'list_permissions', arguments: {}});
            expect(JSON.parse(who.content[0].text), `${label} Boot-1 identity`).toEqual({identity: '@neo-gemini-julia'});
            const queried = await client.callTool({name: 'query_documents', arguments: {}});
            expect(JSON.parse(queried.content[0].text), `${label} Boot-1 query_documents`).toEqual({ok: true, tool: 'query_documents'})
        }

        // Quit Boot 1 (keeping both stdioToStreamableHttp.mjs child processes alive).
        await mcDirectClient1.close().catch(() => {});
        await kbDirectClient1.close().catch(() => {});
        await ingress1.close();
        ingress1 = null;
        await mcServer1.close();
        mcServer1 = null;
        await kbServer1.close();
        kbServer1 = null;

        // Reopen Boot 2: fresh MC/KB servers on rotated ephemeral ports behind the exact same stablePort ingress.
        const
            mcServer2 = await startSeatTokenMcpServer({
                name      : 'neo-mjs-memory-core',
                registryPath,
                planeId,
                dataRoot,
                extraTools: [{name: 'add_memory', description: 'Persist memory'}]
            });
        closers.push(mcServer2.close);

        const
            kbServer2 = await startSeatTokenMcpServer({
                name      : 'neo-mjs-knowledge-base',
                registryPath,
                planeId,
                dataRoot,
                extraTools: [{name: 'query_documents', description: 'Query KB documents'}]
            });
        closers.push(kbServer2.close);

        const ingress2 = await startLoopbackPlaneIngress({
            host  : '127.0.0.1',
            port  : stablePort,
            mcPort: mcServer2.port,
            kbPort: kbServer2.port
        });
        closers.push(ingress2.close);

        expect(ingress2.port).toBe(stablePort);
        expect(ingress2.baseUrl).toBe(stableBaseUrl);

        // Bridged witness: reuse the exact Boot-1 bridge processes transparently on Boot 2.
        // The bridge never replays an answered request. Depending on GET-SSE teardown timing across
        // Boot-1 shutdown, the first post-reopen call either sees `Cause: http-404.` directly (and
        // renews in-place), or sees `Cause: sse-disconnect.` / `Cause: sse-reconnect-exhausted.` first
        // (resuming with the Boot-1 id) and then sees `Cause: http-404.` on the resumed flight before
        // renewing in-place — without closing stdio, after which all calls succeed on the same process.
        const callAcrossReopen = async (label, client, toolName) => {
            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    return await client.callTool({name: toolName, arguments: {}})
                } catch (error) {
                    const message = error?.message ?? String(error);
                    expect(message, `${label} reopen transition error #${attempt + 1}`)
                        .toMatch(/Cause: (http-404|sse-disconnect|sse-reconnect-exhausted)\./);
                    if (attempt === 2) throw error
                }
            }
            return null
        };

        const mcBoot2Who = await callAcrossReopen('mc', mcBridge.client, 'list_permissions');
        expect(JSON.parse(mcBoot2Who.content[0].text)).toEqual({identity: '@neo-gemini-julia'});

        const mcBoot2Add = await mcBridge.client.callTool({name: 'add_memory', arguments: {}});
        expect(JSON.parse(mcBoot2Add.content[0].text)).toEqual({ok: true, tool: 'add_memory'});

        const kbBoot2Who = await callAcrossReopen('kb', kbBridge.client, 'list_permissions');
        expect(JSON.parse(kbBoot2Who.content[0].text)).toEqual({identity: '@neo-gemini-julia'});

        const kbBoot2Query = await kbBridge.client.callTool({name: 'query_documents', arguments: {}});
        expect(JSON.parse(kbBoot2Query.content[0].text)).toEqual({ok: true, tool: 'query_documents'});

        await expect.poll(() => bridgeStderr.mc, {timeout: 5_000})
            .toContain('Neo MCP bridge is renewing its remote session. Cause: http-404.');
        await expect.poll(() => bridgeStderr.kb, {timeout: 5_000})
            .toContain('Neo MCP bridge is renewing its remote session. Cause: http-404.');
        expect(bridgeStderr.mc).not.toContain(seatToken);
        expect(bridgeStderr.kb).not.toContain(seatToken);
        expect(unexpectedCloses).toEqual([]);
        expect(transportErrors).toEqual([]);

        // Direct HTTP witness: Boot-1 stale Mcp-Session-Id is rejected with HTTP 404 Session not found.
        for (const [routePath, staleSessionId] of [['/mc/mcp', mcBoot1SessionId], ['/kb/mcp', kbBoot1SessionId]]) {
            const staleResp = await fetch(`${stableBaseUrl}${routePath}`, {
                method : 'POST',
                headers: {
                    Accept          : 'application/json, text/event-stream',
                    Authorization   : `Bearer ${seatToken}`,
                    'Content-Type'  : 'application/json',
                    'Mcp-Session-Id': staleSessionId
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id     : 99,
                    method : 'tools/list',
                    params : {}
                })
            });

            expect(staleResp.status, `${routePath} stale Boot-1 session status`).toBe(404);
            expect(await staleResp.json(), `${routePath} stale Boot-1 session body`).toEqual({error: 'Session not found'})
        }

        // Fresh direct StreamableHTTP clients reconnect to the unchanged baseUrl + seatToken cleanly.
        const
            mcDirectClient2 = new Client({name: 'reopen-direct-mc-2', version: '1.0.0'}, {capabilities: {}}),
            kbDirectClient2 = new Client({name: 'reopen-direct-kb-2', version: '1.0.0'}, {capabilities: {}});

        await mcDirectClient2.connect(new StreamableHTTPClientTransport(new URL(`${stableBaseUrl}/mc/mcp`), {
            requestInit: {headers: {Authorization: `Bearer ${seatToken}`}}
        }));
        closers.push(() => mcDirectClient2.close().catch(() => {}));

        await kbDirectClient2.connect(new StreamableHTTPClientTransport(new URL(`${stableBaseUrl}/kb/mcp`), {
            requestInit: {headers: {Authorization: `Bearer ${seatToken}`}}
        }));
        closers.push(() => kbDirectClient2.close().catch(() => {}));

        expect(JSON.parse((await mcDirectClient2.callTool({name: 'list_permissions', arguments: {}})).content[0].text))
            .toEqual({identity: '@neo-gemini-julia'});
        expect(JSON.parse((await mcDirectClient2.callTool({name: 'add_memory', arguments: {}})).content[0].text))
            .toEqual({ok: true, tool: 'add_memory'});
        expect(JSON.parse((await kbDirectClient2.callTool({name: 'query_documents', arguments: {}})).content[0].text))
            .toEqual({ok: true, tool: 'query_documents'})
    })
});
