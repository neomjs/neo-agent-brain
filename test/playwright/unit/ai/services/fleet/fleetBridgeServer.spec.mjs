import {setup} from '../../../../setup.mjs';

const appName = 'FleetBridgeServerTest';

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

import {test, expect}           from '@playwright/test';
import http                     from 'node:http';
import net                      from 'node:net';
import {AsyncLocalStorage}      from 'node:async_hooks';
import Neo                      from 'neo.mjs/src/Neo.mjs';
import * as core                from 'neo.mjs/src/core/_export.mjs';
import {startFleetBridgeServer} from '../../../../../../ai/services/fleet/fleetBridgeServer.mjs';
import {createFleetWakeFanout}  from '../../../../../../ai/services/fleet/fleetWakeFanout.mjs';
import {
    createFleetWireResponse,
    FLEET_WIRE_RESPONSE_STATES
} from '../../../../../../src/fleet/contract/wire.mjs';
import {generateLocalBearerToken} from '../../../../../../ai/mcp/server/shared/helpers/localBearer.mjs';

/**
 * @summary The Fleet ingress trust boundary, witnessed at the transport layer.
 *
 * Loopback reachability is not authentication, bearer possession is not viewer identity, and a
 * browser-supplied viewer id is not authority. Every test below aims at one of those three claims:
 * the refusal battery proves nothing executes without the process bearer (before a body byte is
 * read), the CORS battery proves the wildcard grant is gone, and the context battery proves the
 * viewer identity is the SERVER's boot-resolved fact — never anything the request carried.
 */
test.describe('fleetBridgeServer — the authenticated Fleet ingress', () => {
    const viewer = Object.freeze({userId: 'clio-test', username: 'Clio (test)', agentIdentityNodeId: '@clio-test'});

    let bearer, server, url, seen, contexts;

    const startServer = async overrides => {
        bearer   = generateLocalBearerToken();
        seen     = [];
        contexts = [];
        server   = await startFleetBridgeServer({
            port         : 0,
            bearerToken  : bearer,
            viewerContext: viewer,
            runInContext : (context, fn) => { contexts.push(context); return fn() },
            dispatch     : async req => {
                seen.push(req);
                return createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.ok, {result: {echoed: req}})
            },
            ...overrides
        });
        url = `http://127.0.0.1:${server.address().port}`
    };

    const authHeaders = extra => ({'Content-Type': 'application/json', Authorization: `Bearer ${bearer}`, ...extra});

    /** Raw client so refusal paths (spoofed Host, torn-down sockets) stay observable. */
    const rawRequest = ({method = 'POST', path = '/fleet', headers = {}, body = null}) => new Promise((resolve, reject) => {
        const req = http.request(`${url}${path}`, {method, headers}, res => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: data}))
        });
        req.on('error', reject);
        body && req.write(body);
        req.end()
    });

    test.afterEach(async () => {
        server && await new Promise(resolve => server.close(resolve));
        server = null
    });

    test('shutdown drain waits for dispatched work even after its client disconnects', async () => {
        let enter, finish;
        const entered = new Promise(resolve => enter = resolve);
        const waiting = new Promise(resolve => finish = resolve);
        await startServer({dispatch: () => { enter(); return waiting; }});
        const req = http.request(`${url}/fleet`, {method: 'POST', headers: authHeaders()});
        req.on('error', () => {});
        req.end('{}');
        await entered;
        req.destroy();
        let   done  = false;
        const drain = server.drainFleetRequests(1000).then(() => { done = true; });
        await new Promise(resolve => setImmediate(resolve));
        expect(done).toBe(false);
        finish(createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.ok, {result: true}));
        await drain;
        expect(server.listening).toBe(false);
    });

    /** A request or a probe the plane answers only when the test says so, and the moment it was asked. */
    const heldAnswer = () => {
        let ask, answer;
        const asked = new Promise(resolve => ask = resolve), held = new Promise(resolve => answer = resolve);
        return {answer, asked, hold: () => { ask(); return held; }}
    };

    test('a quit answers a read under way instead of waiting for the plane', async () => {
        const {answer, asked, hold} = heldAnswer();
        await startServer({dispatch: hold});

        const roster = rawRequest({headers: authHeaders(), body: '{"method":"fleetRoster"}'});
        await asked;
        await server.drainFleetRequests(1000);

        expect(server.listening).toBe(false);
        expect((await roster).status).toBe(503);
        expect(JSON.parse((await roster).body).error).toBe('fleet: shutting down');

        // The plane's late answer finds its request closed: writing to it again would reject unhandled and fail this test
        answer(createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.ok, {result: {rows: []}}));
        await new Promise(resolve => setImmediate(resolve));
    });

    test('a quit answers a probe under way instead of waiting for the plane', async () => {
        const {asked, hold} = heldAnswer();
        await startServer({readPlaneAdmission: hold});

        const probe = rawRequest({method: 'GET', path: '/fleet/probe', headers: authHeaders()});
        await asked;
        await server.drainFleetRequests(1000);

        expect(server.listening).toBe(false);
        expect((await probe).status).toBe(503);
    });

    for (const method of ['stopAgent', ['fleetRoster']]) {
        test(`a quit waits for a started ${JSON.stringify(method)} beside a read that never answers, and delivers its result`, async () => {
            const read = heldAnswer(), write = heldAnswer();
            await startServer({dispatch: request => (request.method === 'fleetRoster' ? read : write).hold()});

            const stop   = rawRequest({headers: authHeaders(), body: JSON.stringify({method})}),
                  roster = rawRequest({headers: authHeaders(), body: '{"method":"fleetRoster"}'});
            await Promise.all([read.asked, write.asked]);

            let   done  = false;
            const drain = server.drainFleetRequests(1000).then(() => { done = true; });
            expect((await roster).status).toBe(503);
            expect(done).toBe(false);

            write.answer(createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.ok, {result: {state: 'stopped'}}));
            await drain;
            expect((await stop).status).toBe(200);
            expect(JSON.parse((await stop).body).result).toEqual({state: 'stopped'});
        });
    }

    /** Sends every request at once on one connection, and resolves with the answers' status codes when the server closes it. */
    const pipeline = methods => new Promise((resolve, reject) => {
        const socket = net.connect(server.address().port, '127.0.0.1');
        let   text   = '';
        socket.on('error', reject);
        socket.on('data', chunk => text += chunk);
        socket.on('end', () => resolve(Array.from(text.matchAll(/HTTP\/1\.1 (\d+)/g), ([, status]) => Number(status))));

        methods.forEach(method => {
            const body = JSON.stringify({method});
            socket.write([
                'POST /fleet HTTP/1.1', `Host: ${new URL(url).host}`, `Authorization: Bearer ${bearer}`,
                'Content-Type: application/json', `Content-Length: ${body.length}`, '', body
            ].join('\r\n'))
        })
    });

    for (const {methods, early = [], statuses} of [
        {methods: ['stopAgent',   'startAgent'],  statuses: [200, 200]},
        {methods: ['fleetRoster', 'startAgent'],  statuses: [503, 200]},
        {methods: ['startAgent',  'fleetRoster'], statuses: [200, 503]},
        {methods: ['startAgent',  'fleetRoster'], statuses: [200, 200], early: ['fleetRoster']}
    ]) {
        test(`a quit sends both answers of a connection that asked ${methods.join(' and ')}${early.length ? ', the second one ready before' : ''}`, async () => {
            const held = Object.fromEntries(methods.map(method => [method, heldAnswer()])),
                  ok   = createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.ok, {result: true});
            await startServer({dispatch: ({method}) => held[method].hold()});

            const answers = pipeline(methods);
            await Promise.all(methods.map(method => held[method].asked));
            early.forEach(method => held[method].answer(ok));
            await new Promise(resolve => setTimeout(resolve, 20));

            // The deadline is far below the seconds Node keeps an idle connection open
            const drain = server.drainFleetRequests(1000);
            for (const method of methods) {
                held[method].answer(ok);
                await new Promise(resolve => setTimeout(resolve, 60))
            }

            await drain;
            expect(await answers).toEqual(statuses);
        });
    }

    test('a body completed after the drain starts never reaches dispatch', async () => {
        await startServer();
        const accepted = new Promise(resolve => server.once('request', resolve));
        const answer   = new Promise((resolve, reject) => {
            const req = http.request(`${url}/fleet`, {method: 'POST', headers: authHeaders()}, res => {
                res.resume(); res.on('end', () => resolve(res.statusCode));
            });
            req.on('error', reject);
            req.write('{"method":');
            accepted.then(() => {
                server.drainFleetRequests(1000).catch(reject);
                req.end('"listAgents"}');
            });
        });
        expect(await answer).toBe(503);
        await server.drainFleetRequests(1000);
        expect(seen).toEqual([]);
    });

    test('startup fails closed: no bearer, malformed bearer, unbound viewer, or missing context runner never construct', () => {
        // The refusal is a SYNCHRONOUS throw — no server object, no listener, no promise exists
        // for a misconfigured ingress. That is the fail-closed startup contract itself.
        const base = {port: 0, viewerContext: viewer, runInContext: (context, fn) => fn()};

        for (const bad of [undefined, 'short', 'AAAA'.repeat(11), `${generateLocalBearerToken()}=`]) {
            expect(() => startFleetBridgeServer({...base, bearerToken: bad}), `bearer ${String(bad)} must be refused`)
                .toThrow(/bearerToken is required/)
        }

        expect(() => startFleetBridgeServer({...base, bearerToken: generateLocalBearerToken(), viewerContext: null}))
            .toThrow(/viewerContext/);
        expect(() => startFleetBridgeServer({...base, bearerToken: generateLocalBearerToken(), viewerContext: {userId: 'x', agentIdentityNodeId: null}}))
            .toThrow(/viewerContext/);
        expect(() => startFleetBridgeServer({...base, bearerToken: generateLocalBearerToken(), runInContext: null}))
            .toThrow(/runInContext/)
    });

    test('startup refusals never echo the presented credential material', async () => {
        const leaked = `${generateLocalBearerToken()}=`;

        try {
            await startFleetBridgeServer({port: 0, bearerToken: leaked, viewerContext: viewer, runInContext: (c, fn) => fn()});
            expect(true, 'startup must have refused').toBe(false)
        } catch (error) {
            expect(error.message).not.toContain(leaked)
        }
    });

    test('an admitted POST /fleet dispatches inside the server-stamped viewer context', async () => {
        await startServer();

        const res = await fetch(`${url}/fleet`, {method: 'POST', headers: authHeaders(), body: JSON.stringify({method: 'listAgents'})});

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
            ok    : true,
            result: {echoed: {method: 'listAgents'}},
            state : FLEET_WIRE_RESPONSE_STATES.ok
        });
        expect(seen).toEqual([{method: 'listAgents'}]);
        expect(contexts).toEqual([{...viewer, source: 'fleet-ingress'}])
    });

    test('a caller-authored identity claim never becomes the stamped context', async () => {
        await startServer();

        // The request smuggles every identity-shaped field a hostile pane could invent; the stamp
        // must remain the boot-resolved viewer, and dispatch receives the request unmodified — the
        // transport neither honours nor strips it (admission downstream reads only the context).
        const smuggled = {method: 'fleetMailboxMirror', params: {subjectAgentId: '@peer'}, viewerIdentity: '@evil', userId: 'evil', agentIdentityNodeId: '@evil'};

        await fetch(`${url}/fleet`, {method: 'POST', headers: authHeaders(), body: JSON.stringify(smuggled)});

        expect(contexts).toEqual([{...viewer, source: 'fleet-ingress'}]);
        expect(seen).toEqual([smuggled])
    });

    test('missing, malformed, wrong, and length-mismatched bearers 401 before the body is ever parsed', async () => {
        await startServer();

        const wrongs = [
            ['missing',         undefined],
            ['malformed',       'Bearer not-a-token'],
            ['padded',          `Bearer ${bearer}=`],
            ['length-mismatch', `Bearer ${bearer.slice(0, 20)}`],
            ['wrong-value',     `Bearer ${generateLocalBearerToken()}`]
        ];

        for (const [label, authorization] of wrongs) {
            // The body is DELIBERATELY invalid JSON: a 401 (never a 400) proves the guard rejected
            // before parsing — the parse error is unreachable for an unauthenticated caller.
            const res = await rawRequest({headers: {'Content-Type': 'application/json', ...(authorization ? {Authorization: authorization} : {})}, body: 'not json{'});

            expect(res.status, `${label} must 401`).toBe(401);
            expect(JSON.parse(res.body).ok, label).toBe(false)
        }

        expect(seen, 'no refused request may reach dispatch').toEqual([]);
        expect(contexts, 'no refused request may enter the context boundary').toEqual([])
    });

    test('unauthenticated lifecycle / registry / tenant / credential verbs produce zero side effects', async () => {
        await startServer();

        for (const method of ['defineAgent', 'startAgent', 'restartAgent', 'removeAgent', 'connectTenant', 'setRepo']) {
            const res = await rawRequest({headers: {'Content-Type': 'application/json'}, body: JSON.stringify({method, params: {id: 'x'}})});
            expect(res.status, `${method} without a bearer must 401`).toBe(401)
        }

        expect(seen).toEqual([])
    });

    test('a spoofed Host header 403s without reaching dispatch', async () => {
        await startServer();

        const res = await rawRequest({headers: {...authHeaders(), Host: 'evil.example:8083'}, body: JSON.stringify({method: 'listAgents'})});

        expect(res.status).toBe(403);
        expect(seen).toEqual([])
    });

    test('foreign and literal-null Origins 403 with no CORS grant; the exact cockpit origin is echoed with Vary', async () => {
        await startServer();

        for (const origin of ['http://evil.example', 'null']) {
            const res = await rawRequest({headers: {...authHeaders(), Origin: origin}, body: JSON.stringify({method: 'listAgents'})});

            expect(res.status, `origin ${origin} must 403`).toBe(403);
            expect(res.headers['access-control-allow-origin'], `origin ${origin} gets no grant`).toBeUndefined()
        }

        const admitted = await rawRequest({headers: {...authHeaders(), Origin: 'http://localhost:8080'}, body: JSON.stringify({method: 'listAgents'})});

        expect(admitted.status).toBe(200);
        expect(admitted.headers['access-control-allow-origin']).toBe('http://localhost:8080');
        expect(admitted.headers['vary']).toBe('Origin');
        expect(seen).toEqual([{method: 'listAgents'}])
    });

    test('an absent Origin with a valid bearer is admitted without any CORS grant', async () => {
        await startServer();

        const res = await rawRequest({headers: authHeaders(), body: JSON.stringify({method: 'listAgents'})});

        expect(res.status).toBe(200);
        expect(res.headers['access-control-allow-origin']).toBeUndefined()
    });

    test('preflight: admitted on Host + Origin alone, echoes the exact origin (never *), permits Authorization', async () => {
        await startServer();

        const res = await rawRequest({method: 'OPTIONS', headers: {Origin: 'http://127.0.0.1:8080'}});

        expect(res.status).toBe(204);
        expect(res.headers['access-control-allow-origin']).toBe('http://127.0.0.1:8080');
        expect(res.headers['access-control-allow-headers']).toContain('Authorization');
        expect(res.headers['vary']).toBe('Origin');

        const foreign = await rawRequest({method: 'OPTIONS', headers: {Origin: 'http://evil.example'}});
        expect(foreign.status).toBe(403)
    });

    test('GET /fleet/probe answers the boot contract with identity facts and never the credential', async () => {
        await startServer();

        const denied = await rawRequest({method: 'GET', path: '/fleet/probe', headers: {}});
        expect(denied.status).toBe(401);

        const res = await rawRequest({method: 'GET', path: '/fleet/probe', headers: {Authorization: `Bearer ${bearer}`}});

        expect(res.status).toBe(200);

        const {ok, result} = JSON.parse(res.body);

        expect(ok).toBe(true);
        expect(result.agentIdentityNodeId).toBe(viewer.agentIdentityNodeId);
        expect(result.userId).toBe(viewer.userId);
        expect(result.pid).toBe(process.pid);
        expect(res.body, 'the probe must never carry the bearer').not.toContain(bearer)
    });

    test('a non-/fleet path 404s (authenticated) with a fail-closed envelope, never reaching dispatch', async () => {
        await startServer();

        const res = await rawRequest({method: 'GET', path: '/nope', headers: {Authorization: `Bearer ${bearer}`}});

        expect(res.status).toBe(404);
        expect(JSON.parse(res.body).ok).toBe(false);
        expect(seen).toEqual([])
    });

    test('a sibling path (POST /fleetx) fails closed — exact /fleet match only, never reaching dispatch', async () => {
        await startServer();

        const res = await rawRequest({path: '/fleetx', headers: authHeaders(), body: JSON.stringify({method: 'listAgents'})});

        expect(res.status).toBe(404);
        expect(seen).toEqual([])
    });

    test('an invalid JSON body from an AUTHENTICATED caller 400s without touching dispatch', async () => {
        await startServer();

        const res = await rawRequest({headers: authHeaders(), body: 'not json{'});

        expect(res.status).toBe(400);
        expect(seen).toEqual([])
    });

    test('UNARMED (default): GET /fleet/handshake has no special admission — 401 bearer-less, 404 authenticated, bearer never in a body', async () => {
        await startServer();

        // Bearer-less with a perfect cockpit Origin: the unarmed guard has no handshake branch, so
        // the request falls through to the bearer gate exactly like any other GET.
        const bearerless = await rawRequest({method: 'GET', path: '/fleet/handshake', headers: {Origin: 'http://localhost:8080'}});

        expect(bearerless.status).toBe(401);
        expect(bearerless.body).not.toContain(bearer);

        // Authenticated: the path is not a served route on an unarmed server — fail-closed 404.
        const authenticated = await rawRequest({method: 'GET', path: '/fleet/handshake', headers: {Authorization: `Bearer ${bearer}`, Origin: 'http://localhost:8080'}});

        expect(authenticated.status).toBe(404);
        expect(authenticated.body).not.toContain(bearer);
        expect(seen).toEqual([])
    });

    test('ARMED: an exact-allowlisted browser Origin redeems the process bearer — no-store, connection-close, exact-origin echo', async () => {
        await startServer({bearerHandshake: true});

        const res = await rawRequest({method: 'GET', path: '/fleet/handshake', headers: {Origin: 'http://localhost:8080'}});

        expect(res.status).toBe(200);
        expect(JSON.parse(res.body)).toEqual({ok: true, result: {bearerToken: bearer}});
        expect(res.headers['access-control-allow-origin']).toBe('http://localhost:8080');
        expect(res.headers['vary']).toBe('Origin');
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['connection']).toBe('close');
        expect(seen, 'a redemption never reaches dispatch').toEqual([]);
        expect(contexts, 'a redemption never enters the context boundary').toEqual([])
    });

    test('ARMED + viewer mint: the handshake serves the PAIR; unarmed-mint deployments keep the bearer-only shape', async () => {
        await startServer({bearerHandshake: true, mcAuthorization: 'viewer-mc-mint'});

        const res = await rawRequest({method: 'GET', path: '/fleet/handshake', headers: {Origin: 'http://localhost:8080'}});

        expect(res.status).toBe(200);
        expect(JSON.parse(res.body)).toEqual({ok: true, result: {bearerToken: bearer, mcAuthorization: 'viewer-mc-mint'}})
    });

    test('startup refuses a byte-identical bearer/mint pair and a malformed mint — fail-closed, never aliased', () => {
        const identical = generateLocalBearerToken();

        expect(() => startFleetBridgeServer({
            port           : 0,
            bearerToken    : identical,
            mcAuthorization: identical,
            viewerContext  : viewer,
            runInContext   : (context, fn) => fn()
        })).toThrow(/byte-identical to the process bearer/);

        expect(() => startFleetBridgeServer({
            port           : 0,
            bearerToken    : generateLocalBearerToken(),
            mcAuthorization: '   ',
            viewerContext  : viewer,
            runInContext   : (context, fn) => fn()
        })).toThrow(/non-empty viewer MC mint/)
    });

    test('ARMED: redemption stays available while armed — a page reload is a normal cockpit operation, not a lockout', async () => {
        await startServer({bearerHandshake: true});

        for (const attempt of [1, 2]) {
            const res = await rawRequest({method: 'GET', path: '/fleet/handshake', headers: {Origin: 'http://127.0.0.1:8080'}});

            expect(res.status, `redemption ${attempt}`).toBe(200);
            expect(JSON.parse(res.body).result.bearerToken, `redemption ${attempt}`).toBe(bearer)
        }
    });

    test('ARMED: an ABSENT Origin is refused — stricter than preflight, because only a browser page has business here', async () => {
        await startServer({bearerHandshake: true});

        const res = await rawRequest({method: 'GET', path: '/fleet/handshake', headers: {}});

        expect(res.status).toBe(403);
        expect(res.body).toContain('allowlisted browser origin');
        expect(res.body).not.toContain(bearer)
    });

    test('ARMED: foreign and literal-null Origins are refused with no CORS grant and no bearer', async () => {
        await startServer({bearerHandshake: true});

        for (const origin of ['http://evil.example', 'null']) {
            const res = await rawRequest({method: 'GET', path: '/fleet/handshake', headers: {Origin: origin}});

            expect(res.status, `origin ${origin}`).toBe(403);
            expect(res.headers['access-control-allow-origin'], `origin ${origin} gets no grant`).toBeUndefined();
            expect(res.body, `origin ${origin} never sees the bearer`).not.toContain(bearer)
        }
    });

    test('ARMED: a spoofed Host is refused before the handshake branch — the Host gate outranks arming', async () => {
        await startServer({bearerHandshake: true});

        const res = await rawRequest({method: 'GET', path: '/fleet/handshake', headers: {Host: 'evil.example:8083', Origin: 'http://localhost:8080'}});

        expect(res.status).toBe(403);
        expect(res.body).not.toContain(bearer)
    });

    test('ARMED: only the exact GET /fleet/handshake redeems — sibling paths and POST fall through to the bearer gate', async () => {
        await startServer({bearerHandshake: true});

        const sibling = await rawRequest({method: 'GET', path: '/fleet/handshakex', headers: {Origin: 'http://localhost:8080'}});
        expect(sibling.status).toBe(401);
        expect(sibling.body).not.toContain(bearer);

        const post = await rawRequest({method: 'POST', path: '/fleet/handshake', headers: {Origin: 'http://localhost:8080'}, body: '{}'});
        expect(post.status).toBe(401);
        expect(post.body).not.toContain(bearer)
    });

    test('delayed concurrent A/B: request contexts never leak or swap across in-flight requests', async () => {
        // Two servers with DISTINCT viewers share one real AsyncLocalStorage. The slow request
        // resolves after the fast one has entered and left the store; each dispatch reads the store
        // at resolve-time. Any leak/swap across the async boundary surfaces as a crossed viewer.
        const storage = new AsyncLocalStorage();
        const run     = (context, fn) => storage.run(context, fn);
        const results = {};

        const mkDispatch = (tag, delayMs) => async () => {
            await new Promise(resolve => setTimeout(resolve, delayMs));
            results[tag] = storage.getStore()?.agentIdentityNodeId;
            return createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.ok, {result: tag})
        };

        const bearerA = generateLocalBearerToken(),
              bearerB = generateLocalBearerToken();

        const serverA = await startFleetBridgeServer({port: 0, bearerToken: bearerA, runInContext: run, dispatch: mkDispatch('A', 60), viewerContext: {userId: 'a', agentIdentityNodeId: '@viewer-a'}}),
              serverB = await startFleetBridgeServer({port: 0, bearerToken: bearerB, runInContext: run, dispatch: mkDispatch('B', 5),  viewerContext: {userId: 'b', agentIdentityNodeId: '@viewer-b'}});

        try {
            await Promise.all([
                fetch(`http://127.0.0.1:${serverA.address().port}/fleet`, {method: 'POST', headers: {'Content-Type': 'application/json', Authorization: `Bearer ${bearerA}`}, body: JSON.stringify({method: 'fleetStatus'})}),
                fetch(`http://127.0.0.1:${serverB.address().port}/fleet`, {method: 'POST', headers: {'Content-Type': 'application/json', Authorization: `Bearer ${bearerB}`}, body: JSON.stringify({method: 'fleetStatus'})})
            ]);

            expect(results).toEqual({A: '@viewer-a', B: '@viewer-b'})
        } finally {
            await new Promise(resolve => serverA.close(resolve));
            await new Promise(resolve => serverB.close(resolve))
        }
    });

    test('GET /fleet/events: 404 when unwired, fail-closed on missing bearer / bad Host / bad Origin, streams state + fleet-topic with exact CORS echo when wired, and closes immediately on drainFleetRequests (#1865)', async () => {
        // 1. Malformed eventFanout fails closed synchronously at construction.
        expect(() => startFleetBridgeServer({
            port         : 0,
            bearerToken  : generateLocalBearerToken(),
            viewerContext: viewer,
            runInContext : (c, fn) => fn(),
            eventFanout  : {registerStream: 'not-a-fn'}
        })).toThrow(/eventFanout/);

        // 2. Unwired default: authenticated GET /fleet/events returns 404.
        await startServer();
        const unwired = await rawRequest({method: 'GET', path: '/fleet/events', headers: {Authorization: `Bearer ${bearer}`}});
        expect(unwired.status).toBe(404);
        await new Promise(resolve => server.close(resolve));
        server = null;

        // 3. Wired eventFanout: full ingress guard + live SSE push + immediate drain teardown.
        const fanout = createFleetWakeFanout({logger: {error: () => {}}, heartbeatMs: 0, maxStreamsPerIdentity: 1});
        await startServer({eventFanout: fanout});

        const noBearer = await rawRequest({method: 'GET', path: '/fleet/events', headers: {Origin: 'http://localhost:8080'}});
        expect(noBearer.status).toBe(401);

        const badHost = await rawRequest({method: 'GET', path: '/fleet/events', headers: {Authorization: `Bearer ${bearer}`, Host: 'evil.example:8083'}});
        expect(badHost.status).toBe(403);

        const badOrigin = await rawRequest({method: 'GET', path: '/fleet/events', headers: {Authorization: `Bearer ${bearer}`, Origin: 'http://evil.example'}});
        expect(badOrigin.status).toBe(403);

        const chunks     = [];
        let   sseEnded   = false;
        const sseHeaders = await new Promise((resolve, reject) => {
            const req = http.request(`${url}/fleet/events`, {
                method : 'GET',
                headers: {
                    Accept       : 'text/event-stream',
                    Authorization: `Bearer ${bearer}`,
                    Origin       : 'http://localhost:8080'
                }
            }, res => {
                res.setEncoding('utf8');
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => { sseEnded = true; });
                res.on('close', () => { sseEnded = true; });
                resolve({status: res.statusCode, headers: res.headers});
            });
            req.on('error', reject);
            req.end();
        });

        expect(sseHeaders.status).toBe(200);
        expect(sseHeaders.headers['content-type']).toContain('text/event-stream');
        expect(sseHeaders.headers['access-control-allow-origin']).toBe('http://localhost:8080');
        expect(sseHeaders.headers['vary']).toBe('Origin');

        // Second stream for the same viewer hits maxStreamsPerIdentity=1 and answers 429 cleanly.
        const capped = await rawRequest({
            method : 'GET',
            path   : '/fleet/events',
            headers: {Authorization: `Bearer ${bearer}`, Origin: 'http://localhost:8080'}
        });
        expect(capped.status).toBe(429);
        expect(JSON.parse(capped.body).ok).toBe(false);

        fanout.publishTopic(viewer.agentIdentityNodeId, {
            topic      : 'open-work',
            observedAt : '2026-11-19T21:35:00.000Z',
            bearerToken: bearer
        });
        await new Promise(resolve => setTimeout(resolve, 20));

        const joined = chunks.join('');
        expect(joined).toContain('event: state');
        expect(joined).toContain('event: fleet-topic');
        expect(joined).toContain('"topic":"open-work"');
        expect(joined).toContain('"revision":1');
        expect(joined).not.toContain(bearer);

        // 4. drainFleetRequests closes the active SSE stream immediately without waiting out the 5 s timeout.
        const drainStartedAt = Date.now();
        await server.drainFleetRequests(5000);
        expect(Date.now() - drainStartedAt).toBeLessThan(500);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(sseEnded).toBe(true);
        server = null
    });

    test('GET /fleet/probe forwards attached plane admission identity/fleetDataDir while preserving 200 OK launch receipt on absence or failure (#2156)', async () => {
        expect(() => startFleetBridgeServer({
            port              : 0,
            bearerToken       : generateLocalBearerToken(),
            viewerContext     : viewer,
            runInContext      : (c, fn) => fn(),
            readPlaneAdmission: 'not-a-fn'
        })).toThrow(/readPlaneAdmission/);

        let planeAnswer = null;
        await startServer({
            mcAuthorization   : 'distinct-viewer-mc-mint',
            readPlaneAdmission: async () => {
                if (planeAnswer instanceof Error) throw planeAnswer;
                return planeAnswer
            }
        });

        // 1. Admitted plane identity forwarded alongside local launch receipt.
        planeAnswer = {
            ok      : true,
            identity: {
                authProvider   : 'github',
                providerBaseUrl: 'https://api.github.com',
                ownerPrincipal : 'owner:conn-1:1001'
            },
            fleetDataDir: '/app/.neo-ai-data/fleet'
        };
        const admitted = await rawRequest({method: 'GET', path: '/fleet/probe', headers: {Authorization: `Bearer ${bearer}`}});
        expect(admitted.status).toBe(200);
        expect(JSON.parse(admitted.body)).toEqual({
            ok    : true,
            result: {
                agentIdentityNodeId: viewer.agentIdentityNodeId,
                userId             : viewer.userId,
                pid                : process.pid,
                startedAt          : expect.any(String),
                identity           : planeAnswer.identity,
                fleetDataDir       : '/app/.neo-ai-data/fleet'
            }
        });

        // 2. Unresolved plane identity forwarded with exact ownerResolution reason and fleetDataDir.
        planeAnswer = {
            ok      : true,
            identity: {
                authProvider   : 'github',
                providerBaseUrl: 'https://api.github.com',
                ownerResolution: {state: 'uninitialized', reason: 'register-forge required'}
            },
            fleetDataDir: '/app/.neo-ai-data/fleet'
        };
        const unresolved = await rawRequest({method: 'GET', path: '/fleet/probe', headers: {Authorization: `Bearer ${bearer}`}});
        expect(unresolved.status).toBe(200);
        expect(JSON.parse(unresolved.body).result).toMatchObject({
            agentIdentityNodeId: viewer.agentIdentityNodeId,
            identity           : planeAnswer.identity,
            fleetDataDir       : '/app/.neo-ai-data/fleet'
        });

        // 3. Throwing, failing, absent, or secret-bearing upstream answers still return 200 OK local receipt without identity.
        for (const bad of [
            null,
            {ok: false, reason: 'plane unreachable'},
            new Error('ECONNREFUSED'),
            {ok: true, identity: {ownerPrincipal: `leaked-${bearer}`}},
            {ok: true, identity: {ownerResolution: {state: 'refused', reason: 'distinct-viewer-mc-mint'}}}
        ]) {
            planeAnswer = bad;
            const res  = await rawRequest({method: 'GET', path: '/fleet/probe', headers: {Authorization: `Bearer ${bearer}`}});
            const body = JSON.parse(res.body);
            expect(res.status).toBe(200);
            expect(res.body).not.toContain(bearer);
            expect(res.body).not.toContain('distinct-viewer-mc-mint');
            expect(body.result).toEqual({
                agentIdentityNodeId: viewer.agentIdentityNodeId,
                userId             : viewer.userId,
                pid                : process.pid,
                startedAt          : expect.any(String)
            })
        }
    });

    test('GET /fleet/acp/registry/icons/:id.svg enforces bearer ingress and serves 400 / 404 / 200 with sandboxed SVG headers', async () => {
        const cleanSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M1 1h14v14H1z"/></svg>';

        expect(() => startFleetBridgeServer({
            port          : 0,
            bearerToken   : generateLocalBearerToken(),
            viewerContext : viewer,
            runInContext  : (c, fn) => fn(),
            galleryService: 'not-a-service'
        })).toThrow(/galleryService/);

        await startServer({
            galleryService: {
                getCleanedIcon: async agentId => agentId === 'amp-acp'
                    ? {available: true, agentId, cached: false, contentType: 'image/svg+xml', svg: cleanSvg}
                    : {available: false, agentId, reason: 'no-icon'}
            }
        });

        // 1. Missing bearer refused at ingress (401)
        const unauth = await rawRequest({method: 'GET', path: '/fleet/acp/registry/icons/amp-acp.svg'});
        expect(unauth.status).toBe(401);

        // 2. Invalid agent IDs -> 400
        for (const badPath of [
            '/fleet/acp/registry/icons/..%2Fsecret.svg',
            '/fleet/acp/registry/icons/bad..id.svg',
            '/fleet/acp/registry/icons/bad%20id.svg'
        ]) {
            const bad = await rawRequest({
                method : 'GET',
                path   : badPath,
                headers: {Authorization: `Bearer ${bearer}`}
            });
            expect(bad.status, `expected 400 for ${badPath}`).toBe(400)
        }

        // 3. Unavailable/rejected icon -> 404
        const missing = await rawRequest({
            method : 'GET',
            path   : '/fleet/acp/registry/icons/unknown-agent.svg',
            headers: {Authorization: `Bearer ${bearer}`}
        });
        expect(missing.status).toBe(404);

        // 4. Valid cleaned icon -> 200 with exact security + CORS headers
        const ok = await rawRequest({
            method : 'GET',
            path   : '/fleet/acp/registry/icons/amp-acp.svg',
            headers: {
                Authorization: `Bearer ${bearer}`,
                Origin       : 'http://localhost:8080'
            }
        });
        expect(ok.status).toBe(200);
        expect(ok.headers['content-type']).toBe('image/svg+xml; charset=utf-8');
        expect(ok.headers['x-content-type-options']).toBe('nosniff');
        expect(ok.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
        expect(ok.headers['cache-control']).toBe('private, max-age=3600');
        expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:8080');
        expect(ok.body).toBe(cleanSvg)
    })
});
