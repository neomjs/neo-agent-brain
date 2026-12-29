import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'BridgeHandshakeAuthTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}        from '@playwright/test';
import crypto                from 'crypto';
import {WebSocketServer}     from 'ws';
import {once}                from 'node:events';
import {probeBridgeVerifier} from '../../../../../../../ai/services/fleet/probeBridgeVerifier.mjs';

import Neo       from 'neo.mjs/src/Neo.mjs';
import * as core from 'neo.mjs/src/core/_export.mjs';
import Bridge    from '../../../../../../../ai/mcp/server/neural-link/Bridge.mjs';
import logger    from '../../../../../../../ai/mcp/server/neural-link/logger.mjs';
import {
    BRIDGE_INFO_TYPE,
    BRIDGE_PROTOCOL_FEATURES,
    BRIDGE_PROTOCOL_VERSION,
    createBridgeInfoPayload,
    createBridgeVerifierPayload,
    isBridgeVerifierPayloadFresh,
    isBridgeInfoPayloadFresh
} from '../../../../../../../ai/mcp/server/neural-link/BridgeProtocol.mjs';

const {privateKey, publicKey} = crypto.generateKeyPairSync('ed25519');

// Sign a token the way FleetRegistryService.mintBridgeToken does (Ed25519 over the payload bytes).
const sign = (agentId, expiresAt = Date.now() + 3_600_000) => {
    const p = Buffer.from(JSON.stringify({agentId, expiresAt}));
    return `${p.toString('base64url')}.${crypto.sign(null, p, privateKey).toString('base64url')}`;
};

// A minimal WebSocket stand-in — handleConnection / registerAgent only touch close / on / send / readyState.
// `on` records each handler under `this.handlers` so a test can synthetically fire e.g. the 'close' handler.
const makeWs = () => ({
    readyState: 1,
    closed    : null,
    sent      : [],
    handlers  : {},
    on(event, handler) {
        this.handlers[event] = event === 'close'
            ? (code, reason) => { this.readyState = 3; return handler(code, reason) }
            : handler
    },
    send(d) { this.sent.push(d) },
    close(code, reason) { this.readyState = 3; this.closed = {code, reason} },
    terminate() { this.readyState = 3 }
});
const makeReq = query => ({url: `/?${query}`, headers: {host: '127.0.0.1:8081'}});

test.describe('Bridge listener boundary (#15187)', () => {
    test('rejects wildcard and non-loopback bind hosts before opening a listener', async () => {
        await expect(Bridge.startServer({host: '0.0.0.0', port: 8081}))
            .rejects.toThrow('literal loopback host');
        await expect(Bridge.startServer({host: '192.0.2.1', port: 8081}))
            .rejects.toThrow('literal loopback host')
    })
});

test.describe('Bridge.handleConnection — agent handshake auth (#13172)', () => {
    test.beforeEach(() => {
        // isolate the singleton's connection maps + configure fleet mode (a verify key is present)
        Bridge.agents          = new Map();
        Bridge.agentSockets    = new Map();
        Bridge.apps            = new Map();
        Bridge.bridgePublicKey = publicKey;
    });

    test('SECURITY: a valid token binds the SIGNED agentId, ignoring a spoofed ?id=', () => {
        const ws = makeWs();
        Bridge.handleConnection(ws, makeReq(`role=agent&id=agent-b&token=${sign('agent-a')}`));

        expect(Bridge.agents.has('agent-a')).toBe(true);  // the signature decides identity
        expect(Bridge.agents.has('agent-b')).toBe(false); // the spoofed ?id= claim is ignored
        expect(ws.closed).toBe(null);
    });

    test('SECURITY: a missing / malformed / expired token closes 1008 and registers nothing', () => {
        const bad = [
            'role=agent&id=agent-a',                                          // missing token
            'role=agent&id=agent-a&token=not-a-token',                        // malformed
            `role=agent&id=agent-a&token=${sign('agent-a', Date.now() - 1)}`, // expired
            `role=agent&id=agent-a&token=${sign('agent-a').slice(0, -4)}AAAA` // tampered signature
        ];
        for (const q of bad) {
            Bridge.agents       = new Map();
            Bridge.agentSockets = new Map();
            const ws = makeWs();
            Bridge.handleConnection(ws, makeReq(q));
            expect(ws.closed?.code).toBe(1008);
            expect(Bridge.agents.size).toBe(0);
        }
    });

    test('the app / default connection path is unaffected by agent auth', () => {
        const ws = makeWs();
        Bridge.handleConnection(ws, makeReq('id=app-1&appName=Colors')); // no role → app
        expect(Bridge.apps.has('app-1')).toBe(true);
        expect(ws.closed).toBe(null);
    });

    test('test-role connections cannot replace an authenticated agent without a valid token', () => {
        const existing = makeWs(), app = makeWs();
        Bridge.agents.set('agent-a', existing);
        Bridge.agentSockets.set('agent-a', new Set([existing]));
        Bridge.apps.set('app-1', app);
        for (const token of [null, 'malformed', sign('agent-a', Date.now() - 1), sign('agent-a').slice(0, -4) + 'AAAA']) {
            const ws = makeWs();
            Bridge.handleConnection(ws, makeReq(`role=test&id=agent-a${token === null ? '' : `&token=${token}`}`));
            expect(ws.closed?.code).toBe(1008);
            expect(Bridge.agents.get('agent-a')).toBe(existing);
            expect(Bridge.agents.size).toBe(1);
            expect(Bridge.apps.get('app-1')).toBe(app);
            expect(app.sent).toEqual([]);
            expect(ws.handlers).toEqual({});
            expect(ws.sessionId).toBeUndefined();
        }
    });

    test('a valid test-role token binds the signed identity instead of the query claim', () => {
        const ws = makeWs();
        Bridge.handleConnection(ws, makeReq(`role=test&id=impostor&token=${sign('agent-a')}`));
        expect(Bridge.agents.get('agent-a')).toBe(ws);
        expect(Bridge.agents.has('impostor')).toBe(false);
        expect(ws.closed).toBeNull();
    });

    test('no configured key → legacy unauthenticated path registers the ?id= claim (no-FM dev)', () => {
        Bridge.bridgePublicKey = null;
        for (const role of ['agent', 'test']) {
            const ws = makeWs();
            Bridge.handleConnection(ws, makeReq(`role=${role}&id=legacy-agent`));
            expect(Bridge.agents.get('legacy-agent')).toBe(ws);
            expect(ws.closed).toBe(null);
        }
    });

    test('the bridge_info frame names the signed id with a verify key, and the ?id= claim without one', () => {
        const signed = makeWs(), claimed = makeWs();

        Bridge.handleConnection(signed, makeReq(`role=agent&id=agent-b&token=${sign('agent-a')}`));
        Bridge.bridgePublicKey = null;
        Bridge.handleConnection(claimed, makeReq('role=agent&id=agent-b'));

        expect(JSON.parse(signed.sent[0])).toMatchObject({type: BRIDGE_INFO_TYPE, agentId: 'agent-a'});
        expect(JSON.parse(claimed.sent[0])).toMatchObject({type: BRIDGE_INFO_TYPE, agentId: 'agent-b'})
    });
});

test.describe('Bridge protocol freshness stamp (#13299)', () => {
    test.beforeEach(() => {
        Bridge.agents       = new Map();
        Bridge.agentSockets = new Map();
        Bridge.apps         = new Map();
    });

    test('createBridgeInfoPayload exposes the current Bridge protocol contract', () => {
        const payload = createBridgeInfoPayload();

        expect(payload).toEqual({
            type           : BRIDGE_INFO_TYPE,
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            features       : [...BRIDGE_PROTOCOL_FEATURES]
        });
        expect(isBridgeInfoPayloadFresh(payload)).toBe(true);
        expect(isBridgeInfoPayloadFresh({...payload, protocolVersion: 0})).toBe(false);
        expect(isBridgeInfoPayloadFresh({...payload, features: []})).toBe(false);
        expect(isBridgeInfoPayloadFresh({...payload, features: ['agent-message-sidecar']})).toBe(false);
        expect(createBridgeInfoPayload({agentId: 'agent-a'})).toEqual({...payload, agentId: 'agent-a'});
        expect(createBridgeInfoPayload({agentId: ''})).toEqual(payload);
    });

    test('registerAgent sends bridge_info before ordinary agent notifications', () => {
        const ws = makeWs();
        Bridge.registerAgent('agent-a', ws);

        const firstFrame = JSON.parse(ws.sent[0]);

        expect(isBridgeInfoPayloadFresh(firstFrame)).toBe(true);
        expect(JSON.parse(ws.sent[1]).type).toBe('agent_connected');
    });
});

test.describe('Bridge read-only verifier (#980)', () => {
    test('the actual handler and probe agree over a disposable socket without touching active maps', async () => {
        Bridge.bridgePublicKey = publicKey;
        const existing = makeWs();
        Bridge.agents       = new Map([['existing', existing]]);
        Bridge.agentSockets = new Map([['existing', new Set([existing])]]);
        Bridge.apps         = new Map();
        const server = new WebSocketServer({host: '127.0.0.1', port: 0});
        server.on('connection', (socket, request) => Bridge.handleConnection(socket, request));
        await once(server, 'listening');
        try {
            const publicKeySha256 = crypto.createHash('sha256').update(publicKey.export({format: 'der', type: 'spki'})).digest('hex');
            expect(await probeBridgeVerifier({port: server.address().port, publicKeySha256, timeoutMs: 1000}))
                .toEqual({verdict: 'proved'});
            expect(Bridge.agents).toEqual(new Map([['existing', existing]]));
            expect(Bridge.apps.size).toBe(0);
            expect(existing.sent).toEqual([]);
        } finally {
            server.clients.forEach(socket => socket.terminate());
            await new Promise(resolve => server.close(resolve));
        }
    });

    test('reports the cached token gate without registration, replay or session creation', () => {
        const existing = makeWs(), app = makeWs(), probe = makeWs();
        Bridge.agents       = new Map([['agent-a', existing]]);
        Bridge.agentSockets = new Map([['agent-a', new Set([existing])]]);
        Bridge.apps         = new Map([['app-a', app]]);
        Bridge.bridgePublicKey = publicKey;
        const fingerprint = crypto.createHash('sha256').update(publicKey.export({format: 'der', type: 'spki'})).digest('hex');
        Bridge.handleConnection(probe, makeReq('role=verifier'));
        expect(probe.sent.map(JSON.parse)).toEqual([createBridgeVerifierPayload(fingerprint)]);
        expect(isBridgeVerifierPayloadFresh(JSON.parse(probe.sent[0]), fingerprint)).toBe(true);
        expect(Bridge.verifyAgentToken(sign('agent-a'))).toBe('agent-a');
        expect(probe.closed.code).toBe(1000);
        expect(probe.sessionId).toBeUndefined();
        expect(probe.handlers).toEqual({});
        expect(Bridge.agents).toEqual(new Map([['agent-a', existing]]));
        expect(Bridge.apps).toEqual(new Map([['app-a', app]]));
        expect(existing.sent).toEqual([]);
        expect(app.sent).toEqual([]);
    });

    test('the verifier response names no agent: its keys are exactly the proof fields', () => {
        for (const fingerprint of [null, 'a'.repeat(64)]) {
            expect(Object.keys(createBridgeVerifierPayload(fingerprint)).sort())
                .toEqual(['authMode', 'features', 'protocolVersion', 'publicKeySha256', 'type'])
        }
    });

    test('legacy mode is explicit and extra request parameters cannot enter a registration path', () => {
        Bridge.bridgePublicKey = null;
        Bridge.agents       = new Map();
        Bridge.agentSockets = new Map();
        Bridge.apps         = new Map();
        const legacy = makeWs();
        Bridge.handleConnection(legacy, makeReq('role=verifier'));
        expect(legacy.sent.map(JSON.parse)).toEqual([createBridgeVerifierPayload(null)]);
        for (const extra of ['id=seat', 'token=secret', 'role=agent', 'appWorkerId=app']) {
            const probe = makeWs();
            Bridge.handleConnection(probe, makeReq(`role=verifier&${extra}`));
            expect(probe.closed.code).toBe(1008);
            expect(probe.sent).toEqual([]);
        }
        expect(Bridge.agents.size).toBe(0);
        expect(Bridge.apps.size).toBe(0);
    });
});

test.describe('Bridge.handleAgentMessage — agent-message sidecar emit', () => {
    test.beforeEach(() => {
        Bridge.agents       = new Map();
        Bridge.agentSockets = new Map();
        Bridge.apps         = new Map();
    });

    test('registerAgent stamps a non-empty string sessionId on the agent socket', () => {
        const ws = makeWs();
        Bridge.registerAgent('agent-a', ws);

        expect(typeof ws.sessionId).toBe('string');
        expect(ws.sessionId.length).toBeGreaterThan(0);
    });

    test('handleAgentMessage forwards the message wrapped in the Bridge-stamped sidecar', () => {
        const appWs   = makeWs();
        const agentWs = makeWs();

        Bridge.apps.set('app-1', appWs);
        Bridge.registerAgent('agent-a', agentWs); // stamps agentWs.sessionId

        Bridge.handleAgentMessage('agent-a', Buffer.from(JSON.stringify({
            target : 'app-1',
            message: {id: 1, method: 'x'}
        })));

        const frame = JSON.parse(appWs.sent.at(-1));

        expect(frame.type).toBe('agent_message');
        expect(frame.agentId).toBe('agent-a');
        expect(frame.sessionId).toBe(agentWs.sessionId);
        expect(frame.message).toEqual({id: 1, method: 'x'});
    });

    test('agent disconnect broadcasts an agent_disconnected frame (with sessionId) to apps', () => {
        const appWs   = makeWs();
        const agentWs = makeWs();

        Bridge.apps.set('app-1', appWs);
        Bridge.registerAgent('agent-a', agentWs);

        const sessionId = agentWs.sessionId;

        agentWs.handlers.close(); // synthetically fire the recorded 'close' handler

        const frame = appWs.sent.map(JSON.parse).find(f => f.type === 'agent_disconnected');

        expect(frame).toBeTruthy();
        expect(frame.agentId).toBe('agent-a');
        expect(frame.sessionId).toBe(sessionId);
    });
});

// A seat running two sessions holds two sockets under one id, and a reconnect can race its predecessor's close
test.describe('Bridge — two agent sockets under one id', () => {
    const framesOf = (ws, type) => ws.sent.map(JSON.parse).filter(frame => frame.type === type);

    test.beforeEach(() => {
        Bridge.agents       = new Map();
        Bridge.agentSockets = new Map();
        Bridge.apps         = new Map();
    });

    test('the replaced socket\'s close leaves the newer one routable and tells no agent it left; apps release its session', () => {
        const older = makeWs(), newer = makeWs(), peer = makeWs(), appWs = makeWs();

        Bridge.apps.set('app-1', appWs);
        Bridge.registerAgent('agent-peer', peer);
        Bridge.registerAgent('agent-a', older);
        Bridge.registerAgent('agent-a', newer);

        older.handlers.close();

        expect(Bridge.agents.get('agent-a')).toBe(newer);
        expect(framesOf(peer, 'agent_disconnected')).toEqual([]);
        expect(framesOf(appWs, 'agent_disconnected')).toEqual([{type: 'agent_disconnected', agentId: 'agent-a', sessionId: older.sessionId}]);

        Bridge.handleAppMessage('app-1', Buffer.from(JSON.stringify({jsonrpc: '2.0', method: 'window_connected', params: {windowId: 'w-1'}})));
        expect(framesOf(newer, 'app_message').at(-1), 'the newer socket still receives the App').toMatchObject({appWorkerId: 'app-1'});

        // the registered socket's own close still evicts and announces
        newer.handlers.close();
        expect(Bridge.agents.has('agent-a')).toBe(false);
        expect(framesOf(peer, 'agent_disconnected')).toEqual([{type: 'agent_disconnected', agentId: 'agent-a'}]);
        expect(framesOf(appWs, 'agent_disconnected').map(frame => frame.sessionId)).toEqual([older.sessionId, newer.sessionId]);
    });

    test('a sole socket\'s close evicts its id and tells every agent and app, as before', () => {
        const only = makeWs(), peer = makeWs(), appWs = makeWs();

        Bridge.apps.set('app-1', appWs);
        Bridge.registerAgent('agent-peer', peer);
        Bridge.registerAgent('agent-a', only);

        only.handlers.close();

        expect(Bridge.agents.has('agent-a')).toBe(false);
        expect(framesOf(peer, 'agent_disconnected')).toEqual([{type: 'agent_disconnected', agentId: 'agent-a'}]);
        expect(framesOf(appWs, 'agent_disconnected')).toEqual([{type: 'agent_disconnected', agentId: 'agent-a', sessionId: only.sessionId}]);
    });

    test('the newer socket closing promotes the still-open older socket back to active and delivers app messages to both while open', () => {
        const older = makeWs(), newer = makeWs(), peer = makeWs(), appWs = makeWs();

        Bridge.apps.set('app-1', appWs);
        Bridge.registerAgent('agent-peer', peer);
        Bridge.registerAgent('agent-a', older);
        Bridge.registerAgent('agent-a', newer);

        Bridge.handleAppMessage('app-1', Buffer.from(JSON.stringify({jsonrpc: '2.0', method: 'window_connected', params: {windowId: 'w-both'}})));
        expect(framesOf(older, 'app_message').at(-1)).toMatchObject({appWorkerId: 'app-1', message: {params: {windowId: 'w-both'}}});
        expect(framesOf(newer, 'app_message').at(-1)).toMatchObject({appWorkerId: 'app-1', message: {params: {windowId: 'w-both'}}});

        newer.handlers.close(1000, Buffer.from('done'));

        expect(Bridge.agents.get('agent-a')).toBe(older);
        expect(framesOf(peer, 'agent_disconnected')).toEqual([]);
        expect(framesOf(appWs, 'agent_disconnected')).toEqual([{type: 'agent_disconnected', agentId: 'agent-a', sessionId: newer.sessionId}]);

        Bridge.handleAppMessage('app-1', Buffer.from(JSON.stringify({jsonrpc: '2.0', method: 'window_connected', params: {windowId: 'w-after-newer-close'}})));
        expect(framesOf(older, 'app_message').at(-1)).toMatchObject({appWorkerId: 'app-1', message: {params: {windowId: 'w-after-newer-close'}}});

        older.handlers.message(Buffer.from(JSON.stringify({target: 'app-1', message: {id: 7, method: 'ping'}})));
        expect(framesOf(appWs, 'agent_message').at(-1)).toMatchObject({
            agentId  : 'agent-a',
            sessionId: older.sessionId,
            message  : {id: 7, method: 'ping'}
        });

        older.handlers.close(1000, Buffer.from('bye'));
        expect(Bridge.agents.has('agent-a')).toBe(false);
        expect(framesOf(peer, 'agent_disconnected')).toEqual([{type: 'agent_disconnected', agentId: 'agent-a'}]);
        expect(framesOf(appWs, 'agent_disconnected').map(frame => frame.sessionId)).toEqual([newer.sessionId, older.sessionId]);
    });

    test('agent and app socket close handlers log the close code and reason via logger.info', () => {
        const logged       = [],
              originalInfo = logger.info,
              agentWs      = makeWs(),
              appWs        = makeWs();

        logger.info = (...args) => logged.push(args.join(' '));

        try {
            Bridge.registerAgent('agent-a', agentWs);
            Bridge.registerApp('app-1', appWs, 'portal');

            agentWs.handlers.close(1006, Buffer.from('abnormal closure'));
            appWs.handlers.close(1001, Buffer.from('going away'));

            expect(logged.some(line => /Bridge: Agent disconnected \[agent-a\].*code=1006.*reason=abnormal closure/.test(line))).toBe(true);
            expect(logged.some(line => /Bridge: App disconnected \[app-1\] \(portal\).*code=1001.*reason=going away/.test(line))).toBe(true);
        } finally {
            logger.info = originalInfo;
        }
    });
});

test.describe('Bridge — an Agent that joins later learns what connected Apps announced (#953)', () => {
    // An App announces itself once per socket open; every frame below arrives before the late Agent joins
    const fromApp  = (id, method, params) => Bridge.handleAppMessage(id, Buffer.from(JSON.stringify({jsonrpc: '2.0', method, params})));
    const replayOf = (agentWs, appWorkerId) => agentWs.sent.map(JSON.parse)
        .filter(frame => frame.type === 'app_message' && frame.appWorkerId === appWorkerId)
        .map(frame => frame.message);

    test.beforeEach(() => {
        Bridge.agents       = new Map();
        Bridge.agentSockets = new Map();
        Bridge.apps         = new Map();
        Bridge.appState     = new Map();
    });

    test('app_connected is followed by the registration and each open window, never by history', () => {
        Bridge.registerApp('app-1', makeWs(), 'agentos');
        fromApp('app-1', 'register',         {appWorkerId: 'app-1', environment: 'development', isSharedWorker: true});
        fromApp('app-1', 'window_connected', {windowId: 'w1', appName: 'AgentOS'});
        fromApp('app-1', 'console_log',      {message: 'history'});
        fromApp('app-1', 'window_connected', {windowId: 'w2', appName: 'AgentOS'});

        const agentWs = makeWs();
        Bridge.registerAgent('agent-late', agentWs);

        const types  = agentWs.sent.map(JSON.parse).map(frame => frame.type),
              replay = replayOf(agentWs, 'app-1');

        expect(types.indexOf('app_connected')).toBeLessThan(types.indexOf('app_message'));
        expect(replay.map(message => message.method)).toEqual(['register', 'window_connected', 'window_connected']);
        expect(replay[0].params.environment).toBe('development');
        expect(replay.slice(1).map(message => message.params.windowId)).toEqual(['w1', 'w2'])
    });

    test('a window closed before the join is not replayed', () => {
        Bridge.registerApp('app-1', makeWs(), 'agentos');
        fromApp('app-1', 'window_connected',    {windowId: 'w1'});
        fromApp('app-1', 'window_connected',    {windowId: 'w2'});
        fromApp('app-1', 'window_disconnected', {windowId: 'w1'});

        const agentWs = makeWs();
        Bridge.registerAgent('agent-late', agentWs);

        expect(replayOf(agentWs, 'app-1').map(message => message.params.windowId)).toEqual(['w2'])
    });

    test('a reconnect under the same id starts afresh, and the replaced socket closing evicts nothing', () => {
        const replaced = makeWs(), successor = makeWs(), earlyAgent = makeWs();

        Bridge.registerAgent('agent-early', earlyAgent);
        Bridge.registerApp('app-1', replaced, 'agentos');
        fromApp('app-1', 'register',         {environment: 'before'});
        fromApp('app-1', 'window_connected', {windowId: 'w-before'});

        Bridge.registerApp('app-1', successor, 'agentos');
        replaced.handlers.close(); // the replaced socket's close lands after its successor registered
        fromApp('app-1', 'register',         {environment: 'after'});
        fromApp('app-1', 'window_connected', {windowId: 'w-after'});

        const lateAgent = makeWs();
        Bridge.registerAgent('agent-late', lateAgent);

        expect(Bridge.apps.get('app-1')).toBe(successor);
        expect(earlyAgent.sent.map(JSON.parse).some(frame => frame.type === 'app_disconnected')).toBe(false);
        expect(replayOf(lateAgent, 'app-1').map(message => message.params.environment ?? message.params.windowId))
            .toEqual(['after', 'w-after'])
    });

    test('a replaced socket\'s late messages reach neither the replay nor the Agents; the successor\'s still do', () => {
        const
            replaced   = makeWs(),
            successor  = makeWs(),
            earlyAgent = makeWs(),
            // through the handler each socket installed, the path a late frame takes
            say        = (ws, method, params) => ws.handlers.message(Buffer.from(JSON.stringify({jsonrpc: '2.0', method, params})));

        Bridge.registerAgent('agent-early', earlyAgent);
        Bridge.registerApp('app-1', replaced, 'agentos');
        Bridge.registerApp('app-1', successor, 'agentos');
        say(successor, 'register',         {environment: 'after'});
        say(successor, 'window_connected', {windowId: 'w-after'});

        const relayed = earlyAgent.sent.length;

        say(replaced, 'register',            {environment: 'stale'});
        say(replaced, 'window_connected',    {windowId: 'w-stale'});
        say(replaced, 'window_disconnected', {windowId: 'w-after'});

        expect(earlyAgent.sent.length, 'nothing the replaced socket said was relayed').toBe(relayed);

        say(successor, 'window_connected', {windowId: 'w-after-2'}); // the positive control: the successor still speaks

        const lateAgent = makeWs();
        Bridge.registerAgent('agent-late', lateAgent);

        expect(replayOf(lateAgent, 'app-1').map(message => message.params.environment ?? message.params.windowId))
            .toEqual(['after', 'w-after', 'w-after-2'])
    });

    test('the App leaving drops what it announced', () => {
        const appWs = makeWs();

        Bridge.registerApp('app-1', appWs, 'agentos');
        fromApp('app-1', 'window_connected', {windowId: 'w1'});
        appWs.handlers.close();

        const agentWs = makeWs();
        Bridge.registerAgent('agent-late', agentWs);

        expect(Bridge.appState.has('app-1')).toBe(false);
        expect(agentWs.sent.map(JSON.parse).some(frame => frame.appWorkerId === 'app-1')).toBe(false)
    });

    test('the late Agent\'s ConnectionService folds the replay into a reachable session', async () => {
        const {default: ConnectionService} = await import('../../../../../../../ai/services/neural-link/ConnectionService.mjs');

        Bridge.registerApp('app-953', makeWs(), 'agentos');
        fromApp('app-953', 'register',         {appWorkerId: 'app-953', environment: 'development', isSharedWorker: true});
        fromApp('app-953', 'window_connected', {windowId: 'w1', appName: 'AgentOS'});
        fromApp('app-953', 'window_connected', {windowId: 'w2', appName: 'AgentOS'});

        const agentWs = makeWs();
        Bridge.registerAgent('agent-late', agentWs);

        try {
            agentWs.sent.forEach(frame => ConnectionService.handleBridgeMessage(Buffer.from(frame)));

            const session = ConnectionService.sessionData.get('app-953');

            expect(session.environment).toBe('development');
            expect([...session.windows.keys()]).toEqual(['w1', 'w2'])
        } finally {
            ConnectionService.sessionData.delete('app-953')
        }
    });
});

// Access to an App stays shared by design; what peers need is to know who is in it
test.describe('Bridge — who addressed an App, for the peers who share it', () => {
    const framesOf = (ws, type) => ws.sent.map(JSON.parse).filter(frame => frame.type === type);
    const address  = (agentId, target, id) => Bridge.handleAgentMessage(agentId, Buffer.from(JSON.stringify({target, message: {id, method: 'describeScene'}})));

    test.beforeEach(() => {
        Bridge.agents       = new Map();
        Bridge.agentSockets = new Map();
        Bridge.apps         = new Map();
        Bridge.appState     = new Map();
    });

    test('records the first and the last addresser with counts, and tells every Agent each time', () => {
        const agentA = makeWs(), agentB = makeWs();

        Bridge.registerApp('app-1', makeWs(), 'avatarLab');
        Bridge.registerAgent('agent-a', agentA);
        Bridge.registerAgent('agent-b', agentB);

        address('agent-a', 'app-1', 1);
        address('agent-b', 'app-1', 2);
        address('agent-b', 'app-1', 3);

        const snapshot = Bridge.addressedOf('app-1');

        expect(snapshot.first.agentId).toBe('agent-a');
        expect(snapshot.last.agentId).toBe('agent-b');
        expect(snapshot.agents).toEqual([
            expect.objectContaining({agentId: 'agent-a', count: 1}),
            expect.objectContaining({agentId: 'agent-b', count: 2})
        ]);

        const seenByA = framesOf(agentA, 'app_addressed');

        expect(seenByA.map(frame => [frame.appWorkerId, frame.agentId, frame.first]))
            .toEqual([['app-1', 'agent-a', true], ['app-1', 'agent-b', false], ['app-1', 'agent-b', false]]);
        expect(framesOf(agentB, 'app_addressed')).toHaveLength(3)
    });

    test('an Agent joining later learns the addressers from app_connected; an untouched App says null', () => {
        Bridge.registerApp('app-1', makeWs(), 'avatarLab');
        Bridge.registerApp('app-2', makeWs(), 'agentos');
        Bridge.registerAgent('agent-a', makeWs());
        address('agent-a', 'app-1', 1);

        const late = makeWs();
        Bridge.registerAgent('agent-late', late);

        const connected = Object.fromEntries(framesOf(late, 'app_connected').map(frame => [frame.appWorkerId, frame.addressed]));

        expect(connected['app-1'].first.agentId).toBe('agent-a');
        expect(connected['app-1'].agents).toEqual([expect.objectContaining({agentId: 'agent-a', count: 1})]);
        expect(connected['app-2']).toBeNull()
    });

    test('an App the Bridge holds no state for records nothing and announces nothing', () => {
        const agent = makeWs();

        Bridge.apps.set('loose', makeWs()); // registered by hand, no appState: the sidecar still forwards
        Bridge.registerAgent('agent-a', agent);
        address('agent-a', 'loose', 1);

        expect(Bridge.addressedOf('loose')).toBeNull();
        expect(framesOf(agent, 'app_addressed')).toHaveLength(0)
    });
});
