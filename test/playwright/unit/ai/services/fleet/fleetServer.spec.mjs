import {setup}                     from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {
        name             : 'FleetServerTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                  from '@playwright/test';
import Neo                             from 'neo.mjs/src/Neo.mjs';
import * as core                       from 'neo.mjs/src/core/_export.mjs';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {request as httpRequest}        from 'node:http';
import os                              from 'node:os';
import path                            from 'node:path';
import RequestContextService           from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import ConfigBase                      from '../../../../../../ai/configBase.mjs';
import FleetControlBridge              from '../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import FleetManager                    from '../../../../../../ai/services/fleet/FleetManager.mjs';
import FleetRegistryService            from '../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import ForgeConnectionRegistryService  from '../../../../../../ai/services/fleet/ForgeConnectionRegistryService.mjs';
import SeatOperatorRegistryService     from '../../../../../../ai/services/fleet/SeatOperatorRegistryService.mjs';
import {
    createDeploymentStateSnapshot,
    writeDeploymentStateSnapshot
}                                  from '../../../../../../ai/services/memory-core/helpers/deploymentStateBridgeStore.mjs';
import {
    assertFleetPlaneReady,
    createFleetRequestContext,
    createFleetServerApp,
    resolveFleetResourceUrl,
    startFleetServer
}                                  from '../../../../../../ai/services/fleet/fleetServer.mjs';
import {
    dispatchFleetS1Request,
    FLEET_METHOD_SCOPE_CLASSES,
    FLEET_S1_METHOD_POLICY,
    FLEET_S1_READY_METHODS
}                                  from '../../../../../../ai/services/fleet/fleetServerPolicy.mjs';
import {
    createFleetWireResponse,
    createFleetWireRequest,
    FLEET_WIRE_METHODS,
    FLEET_WIRE_RESPONSE_STATES
}                                  from '../../../../../../src/fleet/contract/wire.mjs';

const
    nativeFetch = globalThis.fetch,
    logger      = {info() {}, warn() {}, error() {}};

/**
 * @summary A temp forge-connection registry with the test forge registered, so admission resolves
 * against it and never against the plane's own root.
 * @returns {Promise<{connectionId: String, dir: String, restore: Function}>}
 */
async function useForgeConnections() {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-forge-'));

    ForgeConnectionRegistryService.dataDir = dir;
    ForgeConnectionRegistryService.initialize({actor: 'spec', apply: true});

    const {connectionId} = ForgeConnectionRegistryService.register({actor: 'spec', apply: true, authProvider: 'github', endpoint: 'https://api.github.test'});

    return {
        connectionId,
        dir,
        async restore() {
            ForgeConnectionRegistryService.dataDir = null;
            await rm(dir, {recursive: true, force: true})
        }
    }
}

const wireBody = (method, params) => JSON.stringify(createFleetWireRequest(method, params));

function createConfig({authMiddleware=null, auth={}}={}) {
    return {
        publicUrl    : 'https://agent-os.example.test/mc/mcp',
        allowedHosts : null,
        mcpHttpHost  : '127.0.0.1',
        mcpListenHost: '127.0.0.1',
        authMiddleware,
        auth         : {
            mode                   : authMiddleware ? 'custom' : 'github-pat',
            host                   : null,
            issuerUrl              : null,
            trustProxyIdentity     : false,
            pinFirstProviderSubject: false,
            githubApiBaseUrl       : 'https://api.github.test',
            patCacheTtlSeconds     : 60,
            patValidationTimeoutMs : 5_000,
            patDiskCachePath       : '',
            allowedUsers           : [],
            ...auth
        },
        fleet: {
            port          : 8083,
            dataDir       : '/app/.neo-ai-data/fleet',
            cockpitOrigins: ['http://localhost:8080', 'http://127.0.0.1:8080']
        }
    }
}

async function startApp(options={}) {
    const app = await createFleetServerApp({
        aiConfig : createConfig(options),
        logger,
        planeGuard() {},
        ...options.serverOptions
    });
    const server = await new Promise((resolve, reject) => {
        const candidate = app.listen(0, '127.0.0.1', () => resolve(candidate));
        candidate.once('error', reject)
    });

    return {
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close  : () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
}

async function rawHttpRequest(baseUrl, {body='', headers={}, method='GET', pathname='/fleet'}={}) {
    const url = new URL(baseUrl);

    return new Promise((resolve, reject) => {
        const request = httpRequest({
            headers,
            host: url.hostname,
            method,
            path: pathname,
            port: url.port
        }, response => {
            let responseBody = '';

            response.setEncoding('utf8');
            response.on('data', chunk => { responseBody += chunk });
            response.on('end', () => resolve({
                body   : JSON.parse(responseBody),
                headers: response.headers,
                status : response.statusCode
            }))
        });

        request.once('error', reject);
        request.end(body)
    })
}

test.describe.configure({mode: 'serial'});

test.describe('composed Fleet S1 server', () => {
    test.afterEach(() => {
        globalThis.fetch = nativeFetch
    });

    test('AuthService validates a GitHub PAT and probe exposes only frozen provider identity facts', async () => {
        const token = 'provider-secret-never-crosses-fleet';

        globalThis.fetch = async (input, init) => {
            if (String(input) === 'https://api.github.test/user') {
                expect(init.headers.Authorization).toBe(`Bearer ${token}`);

                return new Response(JSON.stringify({
                    id   : 280105177,
                    login: 'neo-gpt',
                    name : 'Euclid'
                }), {
                    status : 200,
                    headers: {
                        'content-type'  : 'application/json',
                        'x-oauth-scopes': 'repo, read:org'
                    }
                })
            }

            return nativeFetch(input, init)
        };

        const forge  = await useForgeConnections(),
              server = await startApp();

        try {
            const response = await nativeFetch(`${server.baseUrl}/fleet/probe`, {
                headers: {Authorization: `Bearer ${token}`}
            });
            const payload = await response.json();

            expect(response.status).toBe(200);
            expect(payload).toEqual({
                ok    : true,
                result: {
                    identity: {
                        userId             : 'neo-gpt',
                        username           : 'Euclid',
                        source             : 'github-pat',
                        authProvider       : 'github',
                        authSource         : 'github-pat',
                        providerBaseUrl    : 'https://api.github.test',
                        providerUserId     : '280105177',
                        providerUsername   : 'neo-gpt',
                        providerDisplayName: 'Euclid',
                        // The launch receipt carries the caller's own RESOLVED admission subject:
                        // the registered connection and the provider user id, never the login.
                        ownerPrincipal     : `owner:${forge.connectionId}:280105177`
                    },
                    fleetDataDir: '/app/.neo-ai-data/fleet',
                    pid         : expect.any(Number),
                    startedAt   : expect.any(String)
                }
            });
            expect(JSON.stringify(payload)).not.toContain(token);
            expect(JSON.stringify(payload)).not.toContain('scopes')
        } finally {
            await server.close();
            await forge.restore()
        }
    });

    test('the exact Fleet route adapts the SDK Host refusal without admitting auth or dispatch', async () => {
        const calls  = {auth: 0, dispatch: 0};
        const server = await startApp({
            authMiddleware(req, res, next) {
                calls.auth++;
                req.auth = {userId: 'alice', source: 'test-provider'};
                next()
            },
            serverOptions: {
                dispatch() {
                    calls.dispatch++;
                    return createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.ok, {result: []})
                }
            }
        });

        try {
            const response = await rawHttpRequest(server.baseUrl, {
                body   : wireBody('listAgents'),
                headers: {
                    'Content-Type': 'application/json',
                    Host          : 'evil.example'
                },
                method: 'POST'
            });

            expect(response.status).toBe(403);
            expect(response.body).toEqual(createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.refused, {
                error: 'fleet: request not admitted'
            }));
            expect(response.body).not.toHaveProperty('jsonrpc');
            expect(JSON.stringify(response.body)).not.toContain('evil.example');
            expect(calls).toEqual({auth: 0, dispatch: 0})
        } finally {
            await server.close()
        }
    });

    test('built-in bearer refusals retain HTTP auth semantics but expose only the Fleet envelope', async () => {
        const invalidToken = 'invalid-provider-secret';

        globalThis.fetch = async (input, init) => {
            if (String(input) === 'https://api.github.test/user') {
                expect(init.headers.Authorization).toBe(`Bearer ${invalidToken}`);

                return new Response(JSON.stringify({message: 'provider denied the secret'}), {
                    status : 401,
                    headers: {'content-type': 'application/json'}
                })
            }

            return nativeFetch(input, init)
        };

        const server = await startApp();

        try {
            for (const headers of [
                {'Content-Type': 'application/json'},
                {Authorization: `Bearer ${invalidToken}`, 'Content-Type': 'application/json'}
            ]) {
                const response = await nativeFetch(`${server.baseUrl}/fleet`, {
                    body  : wireBody('listAgents'),
                    headers,
                    method: 'POST'
                });
                const payload = await response.json();

                expect(response.status).toBe(401);
                expect(response.headers.get('www-authenticate')).toContain('Bearer error="invalid_token"');
                expect(payload).toEqual(createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.refused, {
                    error: 'fleet: request not admitted'
                }));
                expect(payload).not.toHaveProperty('error_description');
                expect(JSON.stringify(payload)).not.toContain(invalidToken);
                expect(JSON.stringify(payload)).not.toContain('provider denied')
            }
        } finally {
            await server.close()
        }
    });

    test('custom auth send and end terminals are normalized onto the same finite refusal', async () => {
        const terminals = [
            ['string send', res => res.status(401).send('Unauthorized private detail')],
            ['object send', res => res.status(401).send({error: 'private auth detail'})],
            ['direct end',  res => { res.status(401); res.end('Unauthorized private detail') }],
            ['success envelope', res => res.status(401).json(createFleetWireResponse(
                FLEET_WIRE_RESPONSE_STATES.ok,
                {result: ['must-not-cross']}
            ))]
        ];

        for (const [name, terminate] of terminals) {
            let   dispatchCalls = 0;
            const server        = await startApp({
                authMiddleware(req, res) {
                    terminate(res)
                },
                serverOptions: {
                    dispatch() {
                        dispatchCalls++;
                        return createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.ok, {result: []})
                    }
                }
            });

            try {
                const response = await nativeFetch(`${server.baseUrl}/fleet`, {
                    body   : wireBody('listAgents'),
                    headers: {'Content-Type': 'application/json'},
                    method : 'POST'
                });

                expect(response.status, name).toBe(401);
                expect(response.headers.get('content-type'), name).toContain('application/json');
                expect(await response.json(), name).toEqual(createFleetWireResponse(
                    FLEET_WIRE_RESPONSE_STATES.refused,
                    {error: 'fleet: request not admitted'}
                ));
                expect(dispatchCalls, name).toBe(0)
            } finally {
                await server.close()
            }
        }
    });

    test('custom auth end overload callbacks survive finite-envelope normalization', async () => {
        for (const withChunk of [false, true]) {
            let   callbackCalls = 0;
            const server        = await startApp({
                authMiddleware(req, res) {
                    res.status(401);

                    if (withChunk) {
                        res.end('private auth detail', () => { callbackCalls++ })
                    } else {
                        res.end(() => { callbackCalls++ })
                    }
                }
            });

            try {
                const response = await nativeFetch(`${server.baseUrl}/fleet`, {
                    body   : wireBody('listAgents'),
                    headers: {'Content-Type': 'application/json'},
                    method : 'POST'
                });

                expect(response.status, String(withChunk)).toBe(401);
                expect(await response.json(), String(withChunk)).toEqual(createFleetWireResponse(
                    FLEET_WIRE_RESPONSE_STATES.refused,
                    {error: 'fleet: request not admitted'}
                ));
                expect(callbackCalls, String(withChunk)).toBe(1)
            } finally {
                await server.close()
            }
        }
    });

    test('the plural-local posture authenticates two provider subjects but exposes no roster or tenant data', async () => {
        const subjects = new Map([
            ['alice-provider-token', {id: 7, login: 'alice', name: 'Alice'}],
            ['bob-provider-token', {id: 8, login: 'bob', name: 'Bob'}]
        ]);

        globalThis.fetch = async (input, init) => {
            if (String(input) === 'https://api.github.test/user') {
                const token   = init.headers.Authorization?.replace(/^Bearer /, '');
                const subject = subjects.get(token);

                return new Response(JSON.stringify(subject ?? {}), {
                    status : subject ? 200 : 401,
                    headers: {'content-type': 'application/json'}
                })
            }

            return nativeFetch(input, init)
        };

        const server = await startApp({auth: {pinFirstProviderSubject: false}});

        try {
            for (const [token, subject] of subjects) {
                const headers = {
                    Authorization : `Bearer ${token}`,
                    'Content-Type': 'application/json'
                };
                const probe = await nativeFetch(`${server.baseUrl}/fleet/probe`, {headers});

                expect(probe.status, subject.login).toBe(200);
                expect((await probe.json()).result.identity.userId, subject.login).toBe(subject.login);

                for (const [method, degraded] of [
                    ['listAgents', 'awaiting-s3'],
                    ['getAgent', 'awaiting-s3'],
                    ['listTenants', 'awaiting-s4']
                ]) {
                    const response = await nativeFetch(`${server.baseUrl}/fleet`, {
                        method: 'POST',
                        headers,
                        body  : wireBody(method, method === 'getAgent' ? subject.login : undefined)
                    });

                    expect(response.status, `${subject.login}:${method}`).toBe(200);
                    expect(await response.json(), `${subject.login}:${method}`).toMatchObject({
                        ok: false,
                        degraded
                    })
                }
            }
        } finally {
            await server.close()
        }
    });

    test('the downloadable profile bootstrap pins one provider subject before listen', async () => {
        const
            tempDir = await mkdtemp(path.join(os.tmpdir(), 'neo-fleet-bootstrap-')),
            file    = path.join(tempDir, 'mcp-auth-token'),
            token   = 'bootstrap-provider-token';

        await writeFile(file, `${token}\n`, {mode: 0o600});

        let providerCalls = 0;

        globalThis.fetch = async (input, init) => {
            if (String(input) === 'https://api.github.test/user') {
                providerCalls++;

                const admitted = init.headers.Authorization === `Bearer ${token}`;

                return new Response(JSON.stringify(admitted
                    ? {id: 7, login: 'alice', name: 'Alice'}
                    : {id: 8, login: 'bob', name: 'Bob'}), {
                    status : 200,
                    headers: {'content-type': 'application/json'}
                })
            }

            return nativeFetch(input, init)
        };

        let server;

        try {
            server = await startApp({
                auth: {
                    pinFirstProviderSubject : true,
                    providerBootstrapPat    : '',
                    providerBootstrapPatFile: file
                }
            });

            // Establishing the provider subject is a pre-listen operation; the request reuses the
            // verifier cache rather than establishing a second authority.
            expect(providerCalls).toBe(1);

            const admitted = await nativeFetch(`${server.baseUrl}/fleet/probe`, {
                headers: {Authorization: `Bearer ${token}`}
            });
            expect(admitted.status).toBe(200);
            expect((await admitted.json()).result.identity.userId).toBe('alice');
            expect(providerCalls).toBe(1);

            const wrongSubject = await nativeFetch(`${server.baseUrl}/fleet/probe`, {
                headers: {Authorization: 'Bearer another-valid-provider-token'}
            });
            expect(wrongSubject.status).toBe(401);
            expect(providerCalls).toBe(2)
        } finally {
            if (server) {
                await server.close()
            }
            await rm(tempDir, {recursive: true, force: true})
        }
    });

    test('anonymous malformed JSON is refused before parsing; authenticated malformed JSON is 400', async () => {
        const token = 'valid-provider-token';

        globalThis.fetch = async (input, init) => {
            if (String(input) === 'https://api.github.test/user') {
                if (init.headers.Authorization !== `Bearer ${token}`) {
                    return new Response('{}', {status: 401})
                }

                return new Response(JSON.stringify({id: 7, login: 'alice', name: 'Alice'}), {
                    status : 200,
                    headers: {'content-type': 'application/json'}
                })
            }

            return nativeFetch(input, init)
        };

        const server = await startApp();

        try {
            const anonymous = await nativeFetch(`${server.baseUrl}/fleet`, {
                method : 'POST',
                headers: {'Content-Type': 'application/json'},
                body   : '{'
            });
            expect(anonymous.status).toBe(401);

            const admitted = await nativeFetch(`${server.baseUrl}/fleet`, {
                method : 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Content-Type' : 'application/json'
                },
                body: '{'
            });
            expect(admitted.status).toBe(400);
            expect(await admitted.json()).toMatchObject({
                error: 'fleet: invalid JSON body',
                ok   : false,
                state: FLEET_WIRE_RESPONSE_STATES.refused
            })
        } finally {
            await server.close()
        }
    });

    test('CORS grants only exact configured or public origins and never emits a wildcard', async () => {
        const server = await startApp({
            authMiddleware(req, res, next) {
                req.auth = {userId: 'alice', source: 'test-provider'};
                next()
            }
        });

        try {
            for (const origin of ['http://localhost:8080', 'https://agent-os.example.test']) {
                const response = await nativeFetch(`${server.baseUrl}/fleet/probe`, {
                    headers: {Origin: origin}
                });

                expect(response.status, origin).toBe(200);
                expect(response.headers.get('access-control-allow-origin'), origin).toBe(origin);
                expect(response.headers.get('access-control-allow-origin')).not.toBe('*');
                expect(response.headers.get('vary')).toContain('Origin')
            }

            for (const origin of ['https://foreign.example.test', 'null']) {
                const response = await nativeFetch(`${server.baseUrl}/fleet/probe`, {
                    headers: {Origin: origin}
                });

                expect(response.status, origin).toBe(403);
                expect(response.headers.get('access-control-allow-origin'), origin).toBeNull();
                expect(await response.json()).toMatchObject({
                    error: 'fleet: origin not admitted',
                    ok   : false,
                    state: FLEET_WIRE_RESPONSE_STATES.refused
                })
            }

            const preflight = await nativeFetch(`${server.baseUrl}/fleet`, {
                method : 'OPTIONS',
                headers: {
                    'Origin'                        : 'http://127.0.0.1:8080',
                    'Access-Control-Request-Method' : 'POST',
                    'Access-Control-Request-Headers': 'Authorization, Content-Type'
                }
            });

            expect(preflight.status).toBe(204);
            expect(preflight.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:8080');
            expect(preflight.headers.get('access-control-allow-headers')).toContain('Authorization');
            expect(preflight.headers.get('vary')).toContain('Origin');

            const originless = await nativeFetch(`${server.baseUrl}/fleet/probe`);

            expect(originless.status).toBe(200);
            expect(originless.headers.get('access-control-allow-origin')).toBeNull()
        } finally {
            await server.close()
        }
    });

    test('authenticated oversized JSON fails with the bounded 413 envelope', async () => {
        const server = await startApp({
            authMiddleware(req, res, next) {
                req.auth = {userId: 'alice', source: 'test-provider'};
                next()
            },
            serverOptions: {maxBodyBytes: 16}
        });

        try {
            const response = await nativeFetch(`${server.baseUrl}/fleet`, {
                method : 'POST',
                headers: {'Content-Type': 'application/json'},
                body   : JSON.stringify({method: 'listAgents'})
            });

            expect(response.status).toBe(413);
            expect(await response.json()).toMatchObject({
                error: 'fleet: request body too large',
                ok   : false,
                state: FLEET_WIRE_RESPONSE_STATES.refused
            })
        } finally {
            await server.close()
        }
    });

    test('dispatch exceptions are collapsed in both the response and logs', async () => {
        const
            secret = 'provider-secret-must-not-reach-logs',
            logs   = [],
            server = await startApp({
                authMiddleware(req, res, next) {
                    req.auth = {userId: 'alice', source: 'test-provider'};
                    next()
                },
                serverOptions: {
                    dispatch() {
                        throw new Error(secret)
                    },
                    logger: {info() {}, warn() {}, error(message) { logs.push(message) }}
                }
            });

        try {
            const response = await nativeFetch(`${server.baseUrl}/fleet`, {
                method : 'POST',
                headers: {'Content-Type': 'application/json'},
                body   : JSON.stringify({method: 'listAgents'})
            });
            const payload = await response.json();

            expect(response.status).toBe(200);
            expect(payload).toMatchObject({
                error: 'fleet: request failed',
                ok   : false,
                state: FLEET_WIRE_RESPONSE_STATES.operationFailed
            });
            expect(logs).toEqual(['[FleetServer] dispatch failed']);
            expect(JSON.stringify({payload, logs})).not.toContain(secret)
        } finally {
            await server.close()
        }
    });

    test('the request projection is immutable, copy-isolated, and excludes credential/future-subject fields', async () => {
        const forge    = await useForgeConnections();
        const authInfo = {
            userId             : 'neo-gpt',
            username           : 'Euclid',
            source             : 'github-pat',
            authProvider       : 'github',
            authSource         : 'github-pat',
            providerBaseUrl    : 'https://api.github.test',
            providerUserId     : '280105177',
            providerUsername   : 'neo-gpt',
            providerDisplayName: 'Euclid',
            token              : 'secret',
            clientId           : 'neo-gpt',
            scopes             : ['repo'],
            expiresAt          : 123,
            extra              : {arbitrary: true},
            agentIdentityNodeId: 'AGENT_IDENTITY:@neo-gpt',
            ownerPrincipal     : 'github:https://api.github.test:280105177',
            ownerResolution    : {state: 'admitted'}
        };

        try {
            const context = createFleetRequestContext(authInfo);

            authInfo.userId = 'mutated-after-copy';

            expect(Object.isFrozen(context)).toBe(true);
            expect(context.userId).toBe('neo-gpt');
            expect(context).not.toHaveProperty('token');
            expect(context).not.toHaveProperty('clientId');
            expect(context).not.toHaveProperty('scopes');
            expect(context).not.toHaveProperty('expiresAt');
            expect(context).not.toHaveProperty('extra');
            expect(context).not.toHaveProperty('agentIdentityNodeId');

            // The subject cannot be INJECTED: the fixture's poisoned `ownerPrincipal` and
            // `ownerResolution` are discarded by the allowlist, and the context carries only this
            // boundary's OWN resolution over the provider-validated facts.
            expect(context.ownerPrincipal).toBe(`owner:${forge.connectionId}:280105177`);
            expect(context).not.toHaveProperty('ownerResolution');
            expect(createFleetRequestContext({source: 'local-bearer'})).toBeNull()
        } finally {
            await forge.restore()
        }
    });

    test('admission resolves the owner through the forge-connection registry, and says why when it cannot', async () => {
        const
            forge = await useForgeConnections(),
            facts = {userId: 'neo-gpt', authProvider: 'github', providerBaseUrl: 'https://API.github.test/', providerUserId: '280105177'},
            owner = facts => createFleetRequestContext(facts);

        try {
            const principal = `owner:${forge.connectionId}:280105177`;

            // the v1 endpoint floor: host case and the trailing slash are not identity, and the
            // login never participates
            expect(owner(facts).ownerPrincipal).toBe(principal);
            expect(owner({...facts, providerUsername: 'renamed-login', username: 'New Display'}).ownerPrincipal).toBe(principal);

            // an endpoint no connection binds, another forge at the bound endpoint, no provider user id
            expect(owner({...facts, providerBaseUrl: 'https://git.example.org'}).ownerResolution.state).toBe('unregistered');
            expect(owner({...facts, authProvider: 'gitlab'}).ownerResolution.state).toBe('unregistered');
            expect(owner({...facts, providerUserId: undefined}).ownerResolution).toEqual({state: 'refused', reason: 'the forge answered no provider user id'});
            expect(owner({...facts, providerBaseUrl: 'https://git.example.org'})).not.toHaveProperty('ownerPrincipal');

            // a possession-only admission names no forge: no subject, and nothing to resolve
            const possession = owner({userId: 'local', source: 'local-bearer'});

            expect(possession).not.toHaveProperty('ownerPrincipal');
            expect(possession).not.toHaveProperty('ownerResolution');

            // a corrupt store is unavailable and stays as it is; an absent one is uninitialized
            await writeFile(path.join(forge.dir, 'forge-connections.json'), '{"schema":1');
            expect(owner(facts).ownerResolution.state).toBe('unavailable');

            await rm(path.join(forge.dir, 'forge-connections.json'));
            expect(owner(facts).ownerResolution.state).toBe('uninitialized')
        } finally {
            await forge.restore()
        }
    });

    test('an OIDC subject names no forge, so its admission resolves no owner', async () => {
        const forge = await useForgeConnections();

        try {
            const context = createFleetRequestContext({
                userId: 'oidc-user', source: 'oidc', authProvider: 'oidc', providerBaseUrl: 'https://idp.example/realms/neo', providerUserId: 'f3b2c1'
            });

            expect(context).toMatchObject({authProvider: 'oidc', providerUserId: 'f3b2c1'});
            expect(context).not.toHaveProperty('ownerPrincipal');
            expect(context, 'no forge registration can own it, so nothing to explain').not.toHaveProperty('ownerResolution')
        } finally {
            await forge.restore()
        }
    });

    test('a lifecycle write whose owner does not resolve is refused with the reason, and the Fleet service logs it', async () => {
        const
            dir    = await mkdtemp(path.join(os.tmpdir(), 'fleet-forge-')),
            warns  = [],
            server = await startApp({
                authMiddleware(req, res, next) {
                    req.auth = {userId: 'neo-gpt', source: 'github-pat', authProvider: 'github', providerBaseUrl: 'https://api.github.test', providerUserId: '280105177'};
                    next()
                },
                serverOptions: {
                    // the real policy over a stand-in bridge: no registry of the plane's is touched
                    dispatch: (request, context) => dispatchFleetS1Request(request, {listAgents: async () => []}, context),
                    logger  : {info() {}, warn(message) { warns.push(message) }, error() {}}
                }
            });

        // no store in this root: the owner is uninitialized
        ForgeConnectionRegistryService.dataDir = dir;

        try {
            const post = method => nativeFetch(`${server.baseUrl}/fleet`, {
                method : 'POST',
                headers: {'Content-Type': 'application/json'},
                body   : wireBody(method, 'neo-gpt')
            }).then(response => response.json());

            const refused = await post('stopAgent');

            expect(refused.state).toBe(FLEET_WIRE_RESPONSE_STATES.refused);
            expect(refused.error).toContain('the owner is uninitialized: the plane\'s connection registry is not initialized');
            expect(warns).toEqual([`[FleetServer] 'stopAgent' refused: the owner is uninitialized: ${ForgeConnectionRegistryService.resolveOwner({}).reason}`]);

            // a read is still served to the same caller, and logs nothing
            await post('listAgents');
            expect(warns).toHaveLength(1)
        } finally {
            ForgeConnectionRegistryService.dataDir = null;
            await server.close();
            await rm(dir, {recursive: true, force: true})
        }
    });

    test('a forge-authenticated defineAgent writes the seat in the service root and records its owner as the operator (#856)', async () => {
        globalThis.fetch = async (input, init) => String(input) === 'https://api.github.test/user'
            ? new Response(JSON.stringify({id: 280105177, login: 'neo-gpt', name: 'Euclid'}), {
                status : 200,
                headers: {'content-type': 'application/json', 'x-oauth-scopes': 'repo, read:org'}
            })
            : nativeFetch(input, init);

        const
            forge  = await useForgeConnections(),
            root   = await mkdtemp(path.join(os.tmpdir(), 'fleet-define-')),
            server = await startApp();

        FleetRegistryService.dataDir        = root;
        SeatOperatorRegistryService.dataDir = root;

        try {
            const PAT      = `ghp_${'x'.repeat(36)}`;
            const response = await nativeFetch(`${server.baseUrl}/fleet`, {
                method : 'POST',
                headers: {Authorization: 'Bearer forge-pat', 'Content-Type': 'application/json'},
                body   : wireBody('defineAgent', {githubUsername: 'seat-one', harnessType: 'codex', credential: PAT})
            }).then(response => response.json());

            expect(response).toMatchObject({ok: true, state: FLEET_WIRE_RESPONSE_STATES.ok, result: {id: 'seat-one'}});
            expect(JSON.stringify(response), 'the PAT never comes back').not.toContain(PAT);
            expect(FleetRegistryService.getAgent('seat-one')).toMatchObject({id: 'seat-one', harnessType: 'codex'});
            expect(FleetRegistryService.operatesSeat(`owner:${forge.connectionId}:280105177`, 'seat-one')).toEqual({operates: true})
        } finally {
            FleetRegistryService.dataDir        = null;
            SeatOperatorRegistryService.dataDir = null;
            await server.close();
            await forge.restore();
            await rm(root, {recursive: true, force: true})
        }
    });

    test('identityless admitted middleware refuses with zero dispatch', async () => {
        let   dispatchCount = 0;
        const server        = await startApp({
            authMiddleware(req, res, next) {
                req.auth = {source: 'custom'};
                next()
            },
            serverOptions: {
                dispatch() {
                    dispatchCount++;
                    return {ok: true}
                }
            }
        });

        try {
            const response = await nativeFetch(`${server.baseUrl}/fleet`, {
                method : 'POST',
                headers: {'Content-Type': 'application/json'},
                body   : JSON.stringify({method: 'listAgents'})
            });

            expect(response.status).toBe(401);
            expect(dispatchCount).toBe(0)
        } finally {
            await server.close()
        }
    });

    test('concurrent requests retain separate frozen AsyncLocalStorage contexts', async () => {
        const server = await startApp({
            authMiddleware(req, res, next) {
                const userId = req.headers['x-test-user'];
                req.auth = {userId, username: userId, source: 'test-provider'};
                next()
            },
            serverOptions: {
                dispatch: async request => {
                    await new Promise(resolve => setTimeout(resolve, request.params.delay));
                    const context = RequestContextService.get();
                    return createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.ok, {
                        protocol: {
                            version     : request.protocol.versions[0],
                            capabilities: request.protocol.capabilities
                        },
                        result: {userId: context.userId, frozen: Object.isFrozen(context)}
                    })
                }
            }
        });

        try {
            const call = (userId, delay) => nativeFetch(`${server.baseUrl}/fleet`, {
                method : 'POST',
                headers: {'Content-Type': 'application/json', 'X-Test-User': userId},
                body   : wireBody('listAgents', {delay})
            }).then(response => response.json());

            const [alice, bob] = await Promise.all([call('alice', 25), call('bob', 1)]);

            expect(alice.result).toEqual({userId: 'alice', frozen: true});
            expect(bob.result).toEqual({userId: 'bob', frozen: true})
        } finally {
            await server.close()
        }
    });

    test('strict route battery rejects suffixes, trailing slashes, and wrong methods', async () => {
        const server = await startApp({
            authMiddleware(req, res, next) {
                req.auth = {userId: 'alice', source: 'test-provider'};
                next()
            }
        });

        try {
            for (const [route, method] of [
                ['/fleet/', 'POST'],
                ['/fleetx', 'POST'],
                ['/fleet/probex', 'GET'],
                ['/fleet/probe/', 'GET'],
                ['/fleet', 'GET'],
                ['/fleet/probe', 'POST']
            ]) {
                const response = await nativeFetch(`${server.baseUrl}${route}`, {method});
                expect(response.status, `${method} ${route}`).toBe(404)
            }

            const withQuery = await nativeFetch(`${server.baseUrl}/fleet/probe?readiness=1`);
            expect(withQuery.status).toBe(200)
        } finally {
            await server.close()
        }
    });

    test('Fleet resource URL replaces an accidental MCP path with its own audience', () => {
        expect(String(resolveFleetResourceUrl(createConfig())))
            .toBe('https://agent-os.example.test/fleet')
    });

    test('the composed entrypoint refuses an unplaced listener host before app construction', async () => {
        await expect(startFleetServer({
            aiConfig: {mcpListenHost: null, fleet: {port: 8083}}
        })).rejects.toThrow('Fleet listener host is required')
    });

    test('the boot gate requires the mounted root and rejects absent, relative, or split placement', async () => {
        const
            root     = await mkdtemp(path.join(os.tmpdir(), 'neo-fleet-plane-')),
            dataRoot = path.join(root, '.neo-ai-data'),
            member   = suffix => path.join(dataRoot, suffix),
            aiConfig = {
                plane                       : {id: 'neo-local-canonical', dataRoot},
                auth                        : {seatTokenRegistryPath: member('seat-tokens/registry.json'), tenantFamilyRosterPath: member('tenant-family-roster.json')},
                wakeDaemonHeartbeatAlivePath: member('wake-daemon/heartbeat.alive'),
                conceptsDir                 : member('concepts'),
                remRunStateDir              : member('rem-runs'),
                heartbeatConcurrencyLockPath: member('heartbeat-concurrency.lock'),
                fleet                       : {
                    dataDir     : member('fleet'),
                    instanceRoot: member('fleet/instances')
                },
                engines        : {chroma: {dataDirProd: member('chroma/unified')}},
                heapObservation: {dir: member('heap-observation')},
                orchestrator   : {
                    dataDir              : member('orchestrator-daemon'),
                    dbPath               : member('orchestrator-daemon/orchestrator.sqlite'),
                    deploymentStateBridge: {snapshotPath: member('deployment-state/snapshot.json')},
                    recoveryActuator     : {
                        healAttemptsPath          : member('orchestrator-daemon/heal-attempts.json'),
                        lmsReplacementFailuresPath: member('orchestrator-daemon/lms-replacement-failures.json'),
                        recoveryRunStateDir       : member('orchestrator-daemon/recovery-runs')
                    }
                }
            };

        try {
            await mkdir(member('fleet'), {recursive: true, mode: 0o700});

            expect(assertFleetPlaneReady({aiConfig, rootDir: root})).toEqual({
                planeId     : 'neo-local-canonical',
                dataRoot,
                fleetDataDir: member('fleet')
            });

            // The Fleet passes the resolved standalone declaration: a declared standalone plane
            // boots its own id on the image-derived root, and refuses the borrowed canonical one.
            const standalone = {...aiConfig, plane: {...aiConfig.plane, standalone: true}};

            expect(assertFleetPlaneReady({
                aiConfig: {...standalone, plane: {...standalone.plane, id: 'tenant-durable-plane'}},
                rootDir : root
            }).planeId).toBe('tenant-durable-plane');
            expect(() => assertFleetPlaneReady({aiConfig: standalone, rootDir: root}))
                .toThrow(/must declare its own NEO_PLANE_ID/);

            const absentRoot = {
                ...aiConfig,
                fleet: {...aiConfig.fleet, dataDir: member('missing-fleet-volume')}
            };

            expect(() => assertFleetPlaneReady({aiConfig: absentRoot, rootDir: root}))
                .toThrow(/must exist and be readable\/writable/);

            const partiallyMoved = {
                ...aiConfig,
                plane: {...aiConfig.plane, dataRoot: member('relocated')},
                fleet: {
                    ...aiConfig.fleet,
                    dataDir: ConfigBase.config.data.fleet.dataDir.default
                }
            };

            expect(() => assertFleetPlaneReady({aiConfig: partiallyMoved, rootDir: root}))
                .toThrow(/fleet\.dataDir/);

            const relativeRoot = {
                ...aiConfig,
                fleet: {...aiConfig.fleet, dataDir: 'relative/fleet'}
            };

            expect(() => assertFleetPlaneReady({aiConfig: relativeRoot, rootDir: root}))
                .toThrow(/absolute path/)
        } finally {
            await rm(root, {recursive: true, force: true})
        }
    })
});

test.describe('Fleet S1 wire policy', () => {
    const PRINCIPAL_CONTEXT = Object.freeze({ownerPrincipal: 'principal:github:https%3A%2F%2Fapi.github.com:9'});

    test('classifies every wire verb in BOTH ledgers — slice ownership and scope class — with defineAgent, getBootIdentity and fleetDeploymentState as the served verbs', () => {
        expect(Object.keys(FLEET_S1_METHOD_POLICY).sort()).toEqual([...FLEET_WIRE_METHODS].sort());
        expect(Object.keys(FLEET_METHOD_SCOPE_CLASSES).sort()).toEqual([...FLEET_WIRE_METHODS].sort());
        expect(FLEET_S1_READY_METHODS).toEqual([
            'defineAgent', 'getBootIdentity', 'fleetDeploymentState',
            'confirmSeatFamily', 'correctSeatFamily', 'fleetSeatFamilyDetail',
            'listPermissionRequests', 'answerPermission',
            'startSeatLogin', 'setSeatOption',
            'promptSeat', 'cancelSeatTurn',
            'listAcpRegistryAgents', 'inspectAcpRegistryAgent', 'getAcpRegistryIcon',
            'getModelLaneState', 'setModelLaneState'
        ]);

        for (const scopeClass of Object.values(FLEET_METHOD_SCOPE_CLASSES)) {
            expect(['read-observe', 'lifecycle-write']).toContain(scopeClass)
        }
    });

    test('serves ready verbs, refuses lifecycle-write without a subject BEFORE naming slices, and degrades the rest with their owning slice', async () => {
        const calls  = [];
        const bridge = Object.fromEntries(FLEET_WIRE_METHODS.map(method => [method, params => {
            calls.push([method, params]);
            return method
        }]));

        for (const method of FLEET_S1_READY_METHODS) {
            // a served write still needs its subject: the authority boundary is the same for ready verbs
            const context = FLEET_METHOD_SCOPE_CLASSES[method] === 'lifecycle-write' ? PRINCIPAL_CONTEXT : null;

            expect(await dispatchFleetS1Request(createFleetWireRequest(method, 'x'), bridge, context))
                .toMatchObject({ok: true, result: method, state: FLEET_WIRE_RESPONSE_STATES.ok})
        }

        const expectedSlices = {
            listAgents            : 'awaiting-s3',
            getAgent              : 'awaiting-s3',
            fleetStatus           : 'awaiting-s3',
            fleetRuntimeStatus    : 'awaiting-s3',
            fleetActivity         : 'awaiting-s3',
            fleetHistory          : 'awaiting-s3',
            fleetRoster           : 'awaiting-s3',
            fleetWakeRoutes       : 'awaiting-s3',
            fleetTasks            : 'awaiting-s3',
            fleetGoldenPath       : 'awaiting-s3',
            fleetGraphScene       : 'awaiting-s3',
            fleetOpenWork         : 'awaiting-s3',
            fleetSeatGitIdentity  : 'awaiting-s3',
            getSeatWindowState    : 'awaiting-s3',
            fleetSeatModelCatalog : 'awaiting-s4',
            setSeatWindowTarget   : 'awaiting-s4',
            configureAgent        : 'awaiting-s4',
            adoptAgent            : 'awaiting-s4',
            releaseAgent          : 'awaiting-s4',
            setRepo               : 'awaiting-s4',
            setRepos              : 'awaiting-s4',
            prepareRepos          : 'awaiting-s4',
            removeRepoCheckout    : 'awaiting-s4',
            setAvatar             : 'awaiting-s4',
            markFleetCaughtUp     : 'awaiting-s4',
            resolveViewerIdentity : 'awaiting-s4',
            composeOperatorMessage: 'awaiting-s4',
            fleetOwnMessage       : 'awaiting-s4',
            fleetOwnQuestions     : 'awaiting-s4',
            markOwnMessageRead    : 'awaiting-s4',
            transitionOwnTask     : 'awaiting-s4',
            setOperatorPresence   : 'awaiting-s4',
            setSeatSleep          : 'awaiting-s4',
            publish               : 'awaiting-s4',
            readMetrics           : 'awaiting-s4',
            reply                 : 'awaiting-s4',
            approvePublishRevision: 'awaiting-s4',
            editPublishRequest    : 'awaiting-s4',
            readPublishSwitches   : 'awaiting-s4',
            setPublishSwitch      : 'awaiting-s4',
            listTenants           : 'awaiting-s4',
            startAgent            : 'awaiting-s5',
            stopAgent             : 'awaiting-s5',
            adoptSeatWindowTarget : 'awaiting-s5',
            applySeatWindowTarget : 'awaiting-s5',
            skipAgentDependencies : 'awaiting-s5',
            restartAgent          : 'awaiting-s5',
            removeAgent           : 'awaiting-s5',
            fleetMemories         : 'awaiting-s5',
            fleetSessionMemories  : 'awaiting-s5',
            fleetRecentTurns      : 'awaiting-s5',
            fleetMemoryCandidates : 'awaiting-s5',
            fleetMailboxMirror    : 'awaiting-s5',
            readSeatUsage         : 'awaiting-s5',
            readTranscript        : 'awaiting-s5',
            listTranscripts       : 'awaiting-s5',
            connectTenant         : 'awaiting-c1',
            setPlaneCredential    : 'awaiting-c1',
            replaceSeatCredential : 'awaiting-c1'
        };

        for (const [method, degraded] of Object.entries(expectedSlices)) {
            const withSubject = await dispatchFleetS1Request(createFleetWireRequest(method, 'x'), bridge, PRINCIPAL_CONTEXT);

            // WITH a forge-resolved subject, every awaiting verb names its owning slice.
            expect(withSubject).toMatchObject({
                ok   : false,
                state: FLEET_WIRE_RESPONSE_STATES.degraded,
                degraded
            });

            const withoutSubject = await dispatchFleetS1Request(createFleetWireRequest(method, 'x'), bridge);

            if (FLEET_METHOD_SCOPE_CLASSES[method] === 'lifecycle-write') {
                // WITHOUT one, a lifecycle-write verb refuses at the authority boundary and the
                // slice name never leaks — authority shape precedes feature topology.
                expect(withoutSubject.state).toBe(FLEET_WIRE_RESPONSE_STATES.refused);
                expect(withoutSubject.error).toContain('forge-resolved admission subject');
                expect(withoutSubject.error).not.toContain('awaits')
            } else {
                expect(withoutSubject).toMatchObject({
                    ok   : false,
                    state: FLEET_WIRE_RESPONSE_STATES.degraded,
                    degraded
                })
            }
        }

        expect(Object.keys(expectedSlices).sort())
            .toEqual(FLEET_WIRE_METHODS.filter(method => !FLEET_S1_READY_METHODS.includes(method)).sort());
        expect(calls.map(([method]) => method)).toEqual(FLEET_S1_READY_METHODS)
    });

    test('defineAgent refuses with the owner resolution, or as possession only, and reaches the bridge only with its subject (#856)', async () => {
        const
            calls  = [],
            bridge = {defineAgent: (...args) => { calls.push(args); return {id: 'seat'} }},
            define = context => dispatchFleetS1Request(createFleetWireRequest('defineAgent', {githubUsername: 'seat'}), bridge, context);

        for (const state of ['uninitialized', 'unregistered', 'refused', 'unavailable']) {
            const refused = await define({ownerResolution: {state, reason: `the ${state} reason`}});

            expect(refused.state).toBe(FLEET_WIRE_RESPONSE_STATES.refused);
            expect(refused.error).toContain(`the owner is ${state}: the ${state} reason`)
        }

        // a possession-only admission names no forge: neither a subject nor a resolution
        expect((await define(null)).error).toContain('possession admits the transport, identity owns the records');
        expect(calls, 'no refused call reaches the bridge').toEqual([]);

        expect(await define(PRINCIPAL_CONTEXT)).toMatchObject({ok: true, state: FLEET_WIRE_RESPONSE_STATES.ok});
        expect(calls).toEqual([[{githubUsername: 'seat'}, {ownerPrincipal: PRINCIPAL_CONTEXT.ownerPrincipal}]])
    });

    test('unknown methods retain the canonical fail-closed wire envelope', async () => {
        for (const method of ['futureUnclassifiedVerb', 'constructor', 'toString', '__proto__']) {
            expect(await dispatchFleetS1Request({
                method,
                protocol: createFleetWireRequest('listAgents').protocol
            }, {})).toMatchObject({
                error: `fleet: method '${method}' is not on the control surface`,
                ok   : false,
                state: FLEET_WIRE_RESPONSE_STATES.unsupportedMethod
            })
        }
    })
});

test.describe('composed deployment-state path', () => {
    const token = 'provider-secret-never-crosses-fleet';

    const stubProviderIdentity = () => {
        globalThis.fetch = async (input, init) => String(input) === 'https://api.github.test/user'
            ? new Response(JSON.stringify({id: 280105177, login: 'neo-gpt', name: 'Euclid'}), {
                status : 200,
                headers: {'content-type': 'application/json', 'x-oauth-scopes': 'repo, read:org'}
            })
            : nativeFetch(input, init)
    };

    // The composed entrypoint's own config surface: no wake lane declared, and the three
    // deployment-state leaves resolved the way the deployment resolves them.
    const composedConfig = snapshotPath => {
        const config = createConfig();

        return {
            ...config,
            fleet       : {
                ...config.fleet,
                wakeSelfBase      : '',
                planeBase         : '',
                planeInternalHosts: []
            },
            orchestrator: {deploymentStateBridge: {snapshotPath, staleAfterMs: 120_000, maxSnapshotBytes: 256 * 1024}}
        }
    };

    const bootComposed = async snapshotPath => {
        const server = await startFleetServer({aiConfig: composedConfig(snapshotPath), logger, planeGuard() {}, host: '127.0.0.1', port: 0});

        return {
            call : () => nativeFetch(`http://127.0.0.1:${server.address().port}/fleet`, {
                method : 'POST',
                headers: {Authorization: `Bearer ${token}`, 'content-type': 'application/json'},
                body   : wireBody('fleetDeploymentState', {})
            }).then(response => response.json()),
            close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        }
    };

    test.afterEach(() => {
        globalThis.fetch = nativeFetch;
        FleetControlBridge.deploymentStateSource = null
    });

    test('the composed entrypoint hands Fleet the resolved agents root, never a join under its data dir', async () => {
        stubProviderIdentity();

        const
            root   = await mkdtemp(path.join(os.tmpdir(), 'neo-fleet-agents-root-')),
            prior  = FleetManager.managedRoot,
            config = composedConfig(path.join(root, 'absent-snapshot.json'));

        config.fleet = {...config.fleet, agentsRoot: path.join(root, 'agents')};

        try {
            const server = await startFleetServer({aiConfig: config, logger, planeGuard() {}, host: '127.0.0.1', port: 0});

            expect(FleetManager.managedRoot).toBe(path.join(root, 'agents'));

            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        } finally {
            FleetManager.managedRoot = prior;
            await rm(root, {recursive: true, force: true})
        }
    });

    test('the composed entrypoint serves a producer-derived projection from the resolved snapshot leaves, and answers unwired without them', async () => {
        stubProviderIdentity();

        const root = await mkdtemp(path.join(os.tmpdir(), 'neo-fleet-deployment-state-'));

        try {
            // control: no path resolves at boot → the seam stays unwired and the verb says so
            const unwired = await bootComposed('');

            try {
                expect(await unwired.call()).toMatchObject({
                    ok    : true,
                    result: {state: 'unavailable', reason: 'deployment-state-source-unwired', services: []}
                })
            } finally {
                await unwired.close()
            }

            // the orchestrator's own writer produces the file the composed service mounts read-only;
            // nothing pre-populates the bridge — the boot wiring is what serves it
            const snapshotPath = path.join(root, 'deployment-state', 'snapshot.json');

            await mkdir(path.dirname(snapshotPath), {recursive: true});
            await writeDeploymentStateSnapshot({
                filePath: snapshotPath,
                snapshot: createDeploymentStateSnapshot({
                    services: [{
                        schemaVersion : 1,
                        recordType    : 'deployment-service-state',
                        serviceKey    : 'mc-server',
                        observedAt    : Date.now(),
                        status        : {status: 'available', disposition: 'below'},
                        memoryPressure: {disposition: 'below', reason: null, receipt: null},
                        resolvedConfig: {dataDir: '/app/.neo-ai-data/private'},
                        inspect       : {containerId: 'abc123'},
                        restartChurn  : {baseline: 'available', detecting: true},
                        classification: null,
                        diagnosis     : null
                    }]
                })
            });

            const wired = await bootComposed(snapshotPath);

            try {
                const payload = await wired.call();

                expect(payload.ok).toBe(true);
                expect(payload.result.state).toBe('ok');
                expect(payload.result.services.map(service => service.serviceKey)).toEqual(['mc-server']);
                expect(JSON.stringify(payload)).not.toContain('/app/.neo-ai-data/private');
                expect(JSON.stringify(payload)).not.toContain('abc123')
            } finally {
                await wired.close()
            }
        } finally {
            await rm(root, {recursive: true, force: true})
        }
    });

    test('GET /fleet/acp/registry/icons/:id.svg enforces ingress auth and returns 400 / 404 / 200 with sandboxed SVG headers', async () => {
        const cleanSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
        const started  = await startApp({
            authMiddleware: (req, res, next) => {
                if (req.headers.authorization === 'Bearer valid-viewer-token') {
                    req.auth = {userId: 'u-1', username: 'viewer', source: 'custom'};
                    next();
                    return
                }
                res.status(401).json({error: 'unauthorized'})
            },
            serverOptions: {
                galleryService: {
                    getCleanedIcon: async agentId => agentId === 'amp-acp'
                        ? {available: true, agentId, cached: true, contentType: 'image/svg+xml', svg: cleanSvg}
                        : {available: false, agentId, reason: 'unknown-agent'}
                }
            }
        });

        try {
            // 1. Unauthenticated request refused at ingress (401)
            const anon = await nativeFetch(`${started.baseUrl}/fleet/acp/registry/icons/amp-acp.svg`);
            expect(anon.status).toBe(401);

            // 2. Invalid agent ID (path traversal / bad characters) -> 400
            for (const badPath of [
                '/fleet/acp/registry/icons/..%2Fsecret.svg',
                '/fleet/acp/registry/icons/bad..id.svg',
                '/fleet/acp/registry/icons/bad%20id.svg'
            ]) {
                const bad = await nativeFetch(`${started.baseUrl}${badPath}`, {
                    headers: {Authorization: 'Bearer valid-viewer-token'}
                });
                expect(bad.status, `expected 400 for ${badPath}`).toBe(400)
            }

            // 3. Absent/rejected icon -> 404
            const missing = await nativeFetch(`${started.baseUrl}/fleet/acp/registry/icons/missing-agent.svg`, {
                headers: {Authorization: 'Bearer valid-viewer-token'}
            });
            expect(missing.status).toBe(404);

            // 4. Valid cleaned icon -> 200 with exact security headers
            const ok = await nativeFetch(`${started.baseUrl}/fleet/acp/registry/icons/amp-acp.svg`, {
                headers: {Authorization: 'Bearer valid-viewer-token'}
            });
            expect(ok.status).toBe(200);
            expect(ok.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8');
            expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
            expect(ok.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
            expect(ok.headers.get('cache-control')).toBe('private, max-age=3600');
            expect(await ok.text()).toBe(cleanSvg)
        } finally {
            await started.close()
        }
    });

    test('admits and executes listAcpRegistryAgents, inspectAcpRegistryAgent, and getAcpRegistryIcon as read-observe wire verbs', async () => {
        const cleanSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';
        const started  = await startApp({
            authMiddleware: (req, res, next) => {
                req.auth = {userId: 'u-1', username: 'viewer', source: 'custom'};
                next()
            }
        });

        const prevGallery = FleetControlBridge.galleryService;

        FleetControlBridge.galleryService = {
            listGalleryAgents  : async params => ({agents: [{id: 'amp-acp', group: 'free', hasIcon: true, iconPath: '/fleet/acp/registry/icons/amp-acp.svg'}], source: 'bundled', stale: false, version: '1.0.0', fetchedAt: '2026-12-29T00:00:00.000Z', lastError: null, rejected: [], echo: params}),
            inspectGalleryAgent: async params => ({found: true, agentId: params.agentId, license: 'Apache-2.0', sizeKnown: false, sizeBytes: null}),
            getCleanedIcon     : async params => ({available: true, agentId: params.agentId, contentType: 'image/svg+xml', svg: cleanSvg, cached: true})
        };

        try {
            const call = async (method, params) => {
                const res = await nativeFetch(`${started.baseUrl}/fleet`, {
                    method : 'POST',
                    headers: {'content-type': 'application/json'},
                    body   : wireBody(method, params)
                });
                expect(res.status).toBe(200);
                return res.json()
            };

            const listed = await call('listAcpRegistryAgents', {arch: 'arm64', platform: 'darwin'});
            expect(listed.ok).toBe(true);
            expect(listed.result.agents[0].id).toBe('amp-acp');

            const inspected = await call('inspectAcpRegistryAgent', {agentId: 'amp-acp'});
            expect(inspected.ok).toBe(true);
            expect(inspected.result).toMatchObject({found: true, agentId: 'amp-acp', license: 'Apache-2.0'});

            const icon = await call('getAcpRegistryIcon', {agentId: 'amp-acp'});
            expect(icon.ok).toBe(true);
            expect(icon.result).toMatchObject({available: true, agentId: 'amp-acp', svg: cleanSvg})
        } finally {
            FleetControlBridge.galleryService = prevGallery;
            await started.close()
        }
    })
});
