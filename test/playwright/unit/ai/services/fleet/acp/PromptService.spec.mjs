import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpPromptServiceTest'}
});

import {test, expect}             from '@playwright/test';
import fs                         from 'node:fs';
import http                       from 'node:http';
import os                         from 'node:os';
import path                       from 'node:path';
import {fileURLToPath}            from 'node:url';
import Neo                        from 'neo.mjs/src/Neo.mjs';
import * as core                  from 'neo.mjs/src/core/_export.mjs';
import FleetControlBridge         from '../../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import {startFleetBridgeServer}   from '../../../../../../../ai/services/fleet/fleetBridgeServer.mjs';
import {generateLocalBearerToken} from '../../../../../../../ai/mcp/server/shared/helpers/localBearer.mjs';
import PermissionService          from '../../../../../../../ai/services/fleet/acp/PermissionService.mjs';
import PromptService, {
    MAX_PROMPT_BYTES
}                                 from '../../../../../../../ai/services/fleet/acp/PromptService.mjs';
import Seat             from '../../../../../../../ai/services/fleet/acp/Seat.mjs';
import SeatStreamHub    from '../../../../../../../ai/services/fleet/acp/SeatStreamHub.mjs';
import {readTranscript} from '../../../../../../../ai/services/fleet/acp/transcriptStore.mjs';
import {
    ADMISSION_BEARING_METHODS,
    dispatchFleetRequest
}                                 from '../../../../../../../ai/services/fleet/dispatchFleetRequest.mjs';
import {
    dispatchFleetS1Request,
    FLEET_METHOD_SCOPE_CLASSES,
    FLEET_S1_METHOD_POLICY
}                                 from '../../../../../../../ai/services/fleet/fleetServerPolicy.mjs';
import {
    createFleetWireRequest,
    FLEET_WIRE_METHODS,
    FLEET_WIRE_RESPONSE_STATES
}                                 from '../../../../../../../src/fleet/contract/wire.mjs';

const AGENT = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url));

class IsolatedPromptService extends PromptService.constructor {
    static config = {
        className: 'Test.Unit.Acp.IsolatedPromptService',
        singleton: false
    }
}

Neo.setupClass(IsolatedPromptService);

class IsolatedPermissionService extends PermissionService.constructor {
    static config = {
        className: 'Test.Unit.Acp.IsolatedPromptPermissionService',
        singleton: false
    }
}

Neo.setupClass(IsolatedPermissionService);

/**
 * @summary Incremental SSE parser returning complete parsed frames and trailing partial buffer.
 * @param {String} buffer
 * @returns {{frames: Array<{data: String|null, event: String, id: String|null}>, rest: String}}
 */
function parseSseBuffer(buffer) {
    const
        normalized = buffer.replace(/\r\n/g, '\n'),
        blocks     = normalized.split('\n\n'),
        rest       = blocks.pop() ?? '',
        frames     = [];

    for (const block of blocks) {
        if (!block) continue;

        let
            dataLines = [],
            event     = 'message',
            id        = null;

        for (const line of block.split('\n')) {
            if (!line || line.startsWith(':')) continue;

            const
                colon = line.indexOf(':'),
                field = colon === -1 ? line : line.slice(0, colon),
                value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');

            if (field === 'event') event = value || 'message';
            else if (field === 'data') dataLines.push(value);
            else if (field === 'id') id = value
        }

        if (dataLines.length > 0) {
            frames.push({data: dataLines.join('\n'), event, id})
        }
    }

    return {frames, rest}
}

/**
 * @summary Opens a live loopback SSE stream and records parsed JSON payloads for `entries` and `chunk` frames.
 * @param {String} url
 * @param {Object} [headers={}]
 * @returns {Promise<{chunks: Object[], close: Function, entries: Object[], status: Number}>}
 */
function openSseClient(url, headers={}) {
    return new Promise((resolve, reject) => {
        const req = http.request(url, {headers, method: 'GET'}, res => {
            const
                chunks  = [],
                entries = [];

            let buffer = '';

            res.setEncoding('utf8');
            res.on('data', piece => {
                buffer += piece;
                const parsed = parseSseBuffer(buffer);

                buffer = parsed.rest;

                for (const frame of parsed.frames) {
                    const payload = JSON.parse(frame.data);

                    if (frame.event === 'entries' && Array.isArray(payload.entries)) {
                        entries.push(...payload.entries)
                    } else if (frame.event === 'chunk') {
                        chunks.push(payload)
                    }
                }
            });

            resolve({
                chunks,
                close() {
                    req.destroy();
                    res.destroy()
                },
                entries,
                status: res.statusCode
            })
        });

        req.on('error', reject);
        req.end()
    })
}

/**
 * @summary Offline unit and HTTP-wire suite for `promptSeat` and `cancelSeatTurn`:
 * covers wire/policy ledgers, non-blocking HTTP prompts + live SSE delivery (AC-1), queueing behind a running
 * turn with `ahead` count and priority over older wakes (AC-2), explicit state refusal for stopped/login/ending
 * seats plus empty/too-long validation and detached rejection handling (AC-3), fast cancellation settling
 * waiting permissions and running the next queued prompt plus idle refusal (AC-4), operator/custody admission
 * and anti-spoofing guards (AC-5), and durable/streamed transcript authorship across v1 and v2 (AC-6).
 */
test.describe('Neo.ai.services.fleet.acp.PromptService', () => {
    const
        OWNER_A = 'owner:conn-1:1001',
        OWNER_B = 'owner:conn-1:2002',
        ADMIT_A = Object.freeze({ownerPrincipal: OWNER_A}),
        ADMIT_B = Object.freeze({ownerPrincipal: OWNER_B});

    let rootDir, hubs, seats, servers, services, sseClients;

    const
        mkDir = name => {
            const dir = path.join(rootDir, name);

            fs.mkdirSync(dir, {recursive: true});
            return dir
        },
        createRegistry = (ownership={'seat-a': OWNER_A, 'seat-b': OWNER_B}) => ({
            operatesSeat(principal, seatId) {
                if (!principal) return {operates: false, reason: 'no-principal'};
                if (!Object.hasOwn(ownership, seatId)) return {operates: false, reason: 'unknown-seat'};

                return ownership[seatId] === principal
                    ? {operates: true}
                    : {operates: false, reason: 'other-operator'}
            }
        }),
        createPromptService = (ownership={'seat-a': OWNER_A, 'seat-b': OWNER_B}, config={}) => {
            const service = Neo.create(IsolatedPromptService, {
                registry: createRegistry(ownership),
                ...config
            });

            services.push(service);
            return service
        },
        createPermissionService = (ownership={'seat-a': OWNER_A, 'seat-b': OWNER_B}) => {
            const service = Neo.create(IsolatedPermissionService, {
                dataDir : mkDir(`perm-${services.length + 1}`),
                registry: createRegistry(ownership)
            });

            services.push(service);
            return service
        },
        createSeat = (extraArgs=[], config={}) => {
            const seat = Neo.create(Seat, {
                agentId: 'seat-a',
                args   : [AGENT, ...extraArgs],
                command: process.execPath,
                cwd    : rootDir,
                ...config
            });

            seats.push(seat);
            return seat
        },
        until = (predicate, timeout=5000) => expect.poll(predicate, {timeout}).toBeTruthy();

    test.beforeEach(() => {
        rootDir    = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-prompt-svc-')));
        hubs       = [];
        seats      = [];
        servers    = [];
        services   = [];
        sseClients = [];
    });

    test.afterEach(async () => {
        for (const client of sseClients) {
            try { client.close() } catch {}
        }

        for (const server of servers) {
            await server.drainFleetRequests(5000).catch(() => {})
        }

        for (const hub of hubs) {
            if (!hub.isDestroyed) hub.destroy()
        }

        for (const seat of seats) {
            if (!seat.isDestroyed) {
                await seat.stop().catch(() => {});
                seat.destroy()
            }
        }

        for (const service of services) {
            if (!service.isDestroyed) service.destroy()
        }

        fs.rmSync(rootDir, {force: true, recursive: true})
    });

    test('wire contract, policy ledgers, ADMISSION_BEARING_METHODS, and S1 subject refusal', async () => {
        expect(FLEET_WIRE_METHODS).toContain('promptSeat');
        expect(FLEET_WIRE_METHODS).toContain('cancelSeatTurn');
        expect(ADMISSION_BEARING_METHODS).toContain('promptSeat');
        expect(ADMISSION_BEARING_METHODS).toContain('cancelSeatTurn');
        expect(FLEET_S1_METHOD_POLICY.promptSeat).toBe('ready');
        expect(FLEET_S1_METHOD_POLICY.cancelSeatTurn).toBe('ready');
        expect(FLEET_METHOD_SCOPE_CLASSES.promptSeat).toBe('lifecycle-write');
        expect(FLEET_METHOD_SCOPE_CLASSES.cancelSeatTurn).toBe('lifecycle-write');

        const
            service = createPromptService(),
            bridge  = Neo.create(FleetControlBridge.constructor, {
                promptService: service,
                registry     : service.registry,
                singleton    : false
            });

        try {
            const
                noPromptSubject = await dispatchFleetS1Request(
                    createFleetWireRequest('promptSeat', {agentId: 'seat-a', text: 'say hi'}),
                    bridge,
                    null
                ),
                noCancelSubject = await dispatchFleetS1Request(
                    createFleetWireRequest('cancelSeatTurn', {agentId: 'seat-a'}),
                    bridge,
                    null
                );

            expect(noPromptSubject.ok).toBe(false);
            expect(noPromptSubject.state).toBe(FLEET_WIRE_RESPONSE_STATES.refused);
            expect(noCancelSubject.ok).toBe(false);
            expect(noCancelSubject.state).toBe(FLEET_WIRE_RESPONSE_STATES.refused)
        } finally {
            bridge.destroy()
        }
    });

    test('AC-1 & AC-6: HTTP promptSeat answers before turn ends and SSE + transcript emit the person message with author and reply', async () => {
        const
            bearerToken   = generateLocalBearerToken(),
            transcriptDir = mkDir('ac1-transcripts'),
            workDir       = mkDir('ac1-work'),
            gateFile      = path.join(workDir, 'done.flag'),
            service       = createPromptService({}),
            seat          = createSeat([], {agentId: 'seat-a', cwd: workDir, transcriptDir}),
            hub           = Neo.create(SeatStreamHub, {coalesceMs: 10}),
            prevBridge    = {promptService: FleetControlBridge.promptService, registry: FleetControlBridge.registry};

        hubs.push(hub);
        service.registerSeat('seat-a', seat);
        expect(await seat.start()).toBe('idle');
        hub.attachSeat('seat-a', {seat, transcript: seat.transcript, transcriptDir});

        FleetControlBridge.promptService = service;
        FleetControlBridge.registry      = service.registry;

        try {
            const server = await startFleetBridgeServer({
                bearerToken,
                port         : 0,
                runInContext : (context, fn) => fn(),
                runsHere     : seatId => seatId === 'seat-a' && Boolean(seat.child),
                seatStreamHub: hub,
                viewerContext: {agentIdentityNodeId: '@operator-view', userId: 'operator-view'}
            });

            servers.push(server);

            const
                baseUrl = `http://127.0.0.1:${server.address().port}`,
                sse     = await openSseClient(`${baseUrl}/fleet/seats/seat-a/stream`, {
                    Authorization: `Bearer ${bearerToken}`
                }),
                send    = async (method, params) => (await fetch(`${baseUrl}/fleet`, {
                    body   : JSON.stringify(createFleetWireRequest(method, params)),
                    headers: {Authorization: `Bearer ${bearerToken}`, 'Content-Type': 'application/json'},
                    method : 'POST'
                })).json();

            sseClients.push(sse);
            expect(sse.status).toBe(200);

            // Hold turn open until done.flag is written so we prove the HTTP response arrives before turn end.
            const firstWire = await send('promptSeat', {agentId: 'seat-a', text: `hold ${gateFile}`});

            expect(firstWire).toMatchObject({
                ok    : true,
                result: {agentId: 'seat-a', ok: true, status: 'started'},
                state : FLEET_WIRE_RESPONSE_STATES.ok
            });
            expect(fs.existsSync(gateFile)).toBe(false);
            expect(seat.state).toBe('busy');

            // Person's message and initial streaming output arrive while turn 1 is still active.
            await until(() => sse.entries.some(e => e.kind === 'message' && e.role === 'user' && e.text === `hold ${gateFile}`));
            await until(() => sse.chunks.some(c => c.role === 'agent' && c.text.includes('working')));
            expect(seat.state).toBe('busy');

            // Release the held turn and verify the reply and turn_end stream cleanly.
            fs.writeFileSync(gateFile, 'release');
            await until(() => sse.entries.some(e => e.kind === 'turn_end' && e.turn === 1));
            await until(() => seat.state === 'idle');

            expect(sse.entries.find(e => e.kind === 'message' && e.role === 'user' && e.turn === 1)).toMatchObject({
                author: 'local:@operator-view',
                kind  : 'message',
                role  : 'user',
                source: 'operator',
                text  : `hold ${gateFile}`
            });
            expect(sse.entries.find(e => e.kind === 'message' && e.role === 'agent' && e.turn === 1)).toMatchObject({
                kind: 'message',
                role: 'agent',
                text: 'workingdone'
            });

            // Second short turn over HTTP.
            const secondWire = await send('promptSeat', {agentId: 'seat-a', text: 'say hello cockpit'});

            expect(secondWire.result).toEqual({agentId: 'seat-a', ok: true, status: 'started'});
            await until(() => sse.entries.some(e => e.kind === 'turn_end' && e.turn === 2));

            const
                recorded = readTranscript({agentId: 'seat-a', dir: transcriptDir, sessionId: seat.sessionId}),
                users    = recorded.entries.filter(e => e.kind === 'message' && e.role === 'user'),
                agents   = recorded.entries.filter(e => e.kind === 'message' && e.role === 'agent');

            expect(users.map(e => ({author: e.author, source: e.source, text: e.text}))).toEqual([
                {author: 'local:@operator-view', source: 'operator', text: `hold ${gateFile}`},
                {author: 'local:@operator-view', source: 'operator', text: 'say hello cockpit'}
            ]);
            expect(agents.map(e => e.text)).toEqual(['workingdone', 'hello cockpit'])
        } finally {
            FleetControlBridge.promptService = prevBridge.promptService;
            FleetControlBridge.registry      = prevBridge.registry
        }
    });

    test('AC-2 & AC-6: queued prompts report ahead count and run ahead of an older queued wake, with distinct transcript origin', async () => {
        const
            transcriptDir = mkDir('ac2-transcripts'),
            workDir       = mkDir('ac2-work'),
            gateFile      = path.join(workDir, 'step1.flag'),
            service       = createPromptService({'seat-a': OWNER_A}),
            seat          = createSeat([], {agentId: 'seat-a', cwd: workDir, transcriptDir}),
            bridge        = Neo.create(FleetControlBridge.constructor, {
                promptService: service,
                registry     : service.registry,
                singleton    : false
            });

        service.registerSeat('seat-a', seat);
        expect(await seat.start()).toBe('idle');

        try {
            const turn1 = await dispatchFleetS1Request(
                createFleetWireRequest('promptSeat', {agentId: 'seat-a', text: `hold ${gateFile}`}),
                bridge,
                ADMIT_A
            );

            expect(turn1.result).toEqual({agentId: 'seat-a', ok: true, status: 'started'});
            expect(seat.state).toBe('busy');

            // A wake arrives first while turn 1 is active and waits longer than the operator texts.
            const wakeOutcome = await seat.deliverWake({
                deliveryId: 'wake-older',
                digest    : '[WAKE] mail arrived earlier'
            });

            expect(wakeOutcome).toMatchObject({accepted: false, status: 'deferred'});
            expect(seat.pendingWakes).toBe(1);

            await new Promise(resolve => setTimeout(resolve, 25));

            // Second and third person texts queue with exact `ahead` counts (not counting the queued wake).
            const
                turn2 = await dispatchFleetS1Request(
                    createFleetWireRequest('promptSeat', {agentId: 'seat-a', text: 'say second-person-text'}),
                    bridge,
                    ADMIT_A
                ),
                turn3 = await dispatchFleetS1Request(
                    createFleetWireRequest('promptSeat', {agentId: 'seat-a', text: 'say third-person-text'}),
                    bridge,
                    ADMIT_A
                );

            expect(turn2.result).toEqual({agentId: 'seat-a', ahead: 1, ok: true, status: 'queued'});
            expect(turn3.result).toEqual({agentId: 'seat-a', ahead: 2, ok: true, status: 'queued'});

            // Release turn 1; both queued person texts must run BEFORE the older wake.
            fs.writeFileSync(gateFile, 'go');
            await until(() =>
                seat.state === 'idle' &&
                seat.queue.length === 0 &&
                seat.pendingWakes === 0 &&
                seat.deliveredWakes.has('wake-older')
            );

            const
                recorded = readTranscript({agentId: 'seat-a', dir: transcriptDir, sessionId: seat.sessionId}),
                users    = recorded.entries.filter(e => e.kind === 'message' && e.role === 'user'),
                agents   = recorded.entries.filter(e => e.kind === 'message' && e.role === 'agent');

            expect(users.map(e => ({author: e.author ?? null, source: e.source ?? null, text: e.text}))).toEqual([
                {author: OWNER_A, source: 'operator', text: `hold ${gateFile}`},
                {author: OWNER_A, source: 'operator', text: 'say second-person-text'},
                {author: OWNER_A, source: 'operator', text: 'say third-person-text'},
                {author: null,    source: 'wake',     text: '[WAKE] mail arrived earlier'}
            ]);
            expect(agents.map(e => e.text)).toEqual([
                'workingdone',
                'second-person-text',
                'third-person-text',
                'wake-ack'
            ])
        } finally {
            bridge.destroy()
        }
    });

    test('AC-3: stopped, login-waiting, and ending seats refuse and queue nothing; empty/too-long rejected; detached crash causes no unhandledRejection', async () => {
        const service = createPromptService({'seat-a': OWNER_A, 'seat-login': OWNER_A, 'seat-ending': OWNER_A});

        // 1. Unregistered (stopped) seat refuses with 'stopped'.
        expect(service.promptSeat({agentId: 'seat-a', text: 'say hi'}, ADMIT_A)).toEqual({
            agentId  : 'seat-a',
            ok       : false,
            reason   : 'stopped',
            seatState: 'stopped',
            status   : 'refused'
        });

        // 2. Registered seat that has not started refuses with 'stopped' and queues nothing.
        const stoppedSeat = createSeat([], {agentId: 'seat-a'});

        service.registerSeat('seat-a', stoppedSeat);
        expect(service.promptSeat({agentId: 'seat-a', text: 'say hi'}, ADMIT_A)).toEqual({
            agentId  : 'seat-a',
            ok       : false,
            reason   : 'stopped',
            seatState: 'stopped',
            status   : 'refused'
        });
        expect(stoppedSeat.queue).toHaveLength(0);

        // 3. Login-waiting seat refuses with 'login' and queues nothing (Seat#prompt itself would have queued!).
        const loginSeat = createSeat(['--login-mode', 'agent'], {agentId: 'seat-login', cwd: mkDir('login-seat')});

        service.registerSeat('seat-login', loginSeat);
        expect(await loginSeat.start()).toBe('login');
        expect(service.promptSeat({agentId: 'seat-login', text: 'say hi'}, ADMIT_A)).toEqual({
            agentId  : 'seat-login',
            ok       : false,
            reason   : 'login',
            seatState: 'login',
            status   : 'refused'
        });
        expect(loginSeat.queue).toHaveLength(0);

        // 4. Ending seat refuses with 'ending' while stop() is in flight, then 'stopped' after exit; queues nothing.
        const endingSeat = createSeat(['--stubborn'], {agentId: 'seat-ending', cwd: mkDir('ending-seat')});

        service.registerSeat('seat-ending', endingSeat);
        expect(await endingSeat.start()).toBe('idle');

        const stopPromise = endingSeat.stop();

        expect(service.promptSeat({agentId: 'seat-ending', text: 'say during-stop'}, ADMIT_A)).toEqual({
            agentId  : 'seat-ending',
            ok       : false,
            reason   : 'ending',
            seatState: 'idle',
            status   : 'refused'
        });
        expect(endingSeat.queue).toHaveLength(0);

        await stopPromise;
        expect(service.promptSeat({agentId: 'seat-ending', text: 'say after-stop'}, ADMIT_A)).toEqual({
            agentId  : 'seat-ending',
            ok       : false,
            reason   : 'stopped',
            seatState: 'stopped',
            status   : 'refused'
        });
        expect(endingSeat.queue).toHaveLength(0);

        // 5. Empty/whitespace/non-string and too-long boundaries (including multi-byte UTF-8 and default 64 KB ceiling).
        expect(await stoppedSeat.start()).toBe('idle');

        for (const badText of ['', '   \n\t  ', null, undefined, 42]) {
            expect(service.promptSeat({agentId: 'seat-a', text: badText}, ADMIT_A)).toEqual({
                agentId: 'seat-a',
                ok     : false,
                reason : 'empty',
                status : 'rejected'
            })
        }

        // Over default MAX_PROMPT_BYTES ceiling.
        expect(service.promptSeat({agentId: 'seat-a', text: 'x'.repeat(MAX_PROMPT_BYTES + 1)}, ADMIT_A)).toEqual({
            agentId: 'seat-a',
            ok     : false,
            reason : 'too-long',
            status : 'rejected'
        });

        // Multi-byte UTF-8 boundary check (each emoji is 4 UTF-8 bytes, 2 UTF-16 code units).
        const tightService = createPromptService({'seat-a': OWNER_A}, {maxPromptBytes: 12});

        tightService.registerSeat('seat-a', stoppedSeat);
        expect(tightService.promptSeat({agentId: 'seat-a', text: '😀😀😀😀'}, ADMIT_A)).toEqual({
            agentId: 'seat-a',
            ok     : false,
            reason : 'too-long',
            status : 'rejected'
        });
        expect(stoppedSeat.queue).toHaveLength(0);

        // Exact default MAX_PROMPT_BYTES accepted.
        const maxOkText = `say ${'a'.repeat(MAX_PROMPT_BYTES - 4)}`;

        expect(Buffer.byteLength(maxOkText, 'utf8')).toBe(MAX_PROMPT_BYTES);
        expect(service.promptSeat({agentId: 'seat-a', text: maxOkText}, ADMIT_A)).toEqual({
            agentId: 'seat-a',
            ok     : true,
            status : 'started'
        });
        await until(() => stoppedSeat.state === 'idle');

        // 6. Detached turn promise must never raise an unhandledRejection when the child crashes mid-turn.
        const unhandled   = [];
        const onUnhandled = reason => unhandled.push(reason);

        process.on('unhandledRejection', onUnhandled);

        try {
            expect(service.promptSeat({agentId: 'seat-a', text: 'die'}, ADMIT_A)).toEqual({
                agentId: 'seat-a',
                ok     : true,
                status : 'started'
            });
            await until(() => stoppedSeat.state === 'failed');
            await new Promise(resolve => setTimeout(resolve, 40));
            expect(unhandled).toEqual([])
        } finally {
            process.off('unhandledRejection', onUnhandled)
        }
    });

    test('AC-4: cancelSeatTurn ends a running turn within 2s, settles waiting permission as cancelled, runs next queued text, and returns idle when idle', async () => {
        const
            bearerToken   = generateLocalBearerToken(),
            transcriptDir = mkDir('ac4-transcripts'),
            workDir       = mkDir('ac4-work'),
            promptSvc     = createPromptService({}),
            permSvc       = createPermissionService({}),
            seat          = createSeat([], {agentId: 'seat-a', cwd: workDir, transcriptDir}),
            hub           = Neo.create(SeatStreamHub, {coalesceMs: 10}),
            closedPerms   = [],
            prevBridge    = {
                permissionService: FleetControlBridge.permissionService,
                promptService    : FleetControlBridge.promptService,
                registry         : FleetControlBridge.registry
            };

        hubs.push(hub);
        seat.permissionFn = permSvc.createPermissionHandler({seat, seatId: 'seat-a'});
        permSvc.on('requestClosed', event => closedPerms.push(event));
        promptSvc.registerSeat('seat-a', seat);
        expect(await seat.start()).toBe('idle');
        hub.attachSeat('seat-a', {seat, transcript: seat.transcript, transcriptDir});

        FleetControlBridge.permissionService = permSvc;
        FleetControlBridge.promptService     = promptSvc;
        FleetControlBridge.registry          = promptSvc.registry;

        try {
            const server = await startFleetBridgeServer({
                bearerToken,
                port         : 0,
                runInContext : (context, fn) => fn(),
                runsHere     : seatId => seatId === 'seat-a' && Boolean(seat.child),
                seatStreamHub: hub,
                viewerContext: {agentIdentityNodeId: '@operator-cancel', userId: 'operator-cancel'}
            });

            servers.push(server);

            const
                baseUrl = `http://127.0.0.1:${server.address().port}`,
                sse     = await openSseClient(`${baseUrl}/fleet/seats/seat-a/stream`, {
                    Authorization: `Bearer ${bearerToken}`
                }),
                send    = async (method, params) => (await (await fetch(`${baseUrl}/fleet`, {
                    body   : JSON.stringify(createFleetWireRequest(method, params)),
                    headers: {Authorization: `Bearer ${bearerToken}`, 'Content-Type': 'application/json'},
                    method : 'POST'
                })).json()).result;

            sseClients.push(sse);

            // 1. Idle seat refuses cancelSeatTurn with reason 'idle'.
            expect(await send('cancelSeatTurn', {agentId: 'seat-a'})).toMatchObject({
                agentId  : 'seat-a',
                ok       : false,
                reason   : 'idle',
                seatState: 'idle'
            });

            // 2. Start a turn that asks for permission and waits (`ask-wait`).
            expect(await send('promptSeat', {agentId: 'seat-a', text: 'ask-wait'})).toEqual({
                agentId: 'seat-a',
                ok     : true,
                status : 'started'
            });

            await until(() => seat.state === 'asks' && permSvc.getWaitingCount('seat-a') === 1);

            const waitingList = await send('listPermissionRequests', {seatId: 'seat-a'});

            expect(waitingList.requests).toHaveLength(1);
            const waitingRequestId = waitingList.requests[0].requestId;

            // 3. Queue a follow-up text while the seat waits on permission.
            expect(await send('promptSeat', {agentId: 'seat-a', text: 'say after-cancel'})).toEqual({
                agentId: 'seat-a',
                ahead  : 1,
                ok     : true,
                status : 'queued'
            });

            // 4. Cancel the running turn; verify < 2s end, permission settled as cancelled, and next queued text runs.
            const cancelStartedAt = Date.now();

            expect(await send('cancelSeatTurn', {agentId: 'seat-a'})).toEqual({
                agentId: 'seat-a',
                ok     : true,
                status : 'cancelling'
            });

            await until(() => sse.entries.some(e => e.kind === 'turn_end' && e.turn === 1));
            expect(Date.now() - cancelStartedAt).toBeLessThan(2000);

            expect(sse.entries.find(e => e.kind === 'turn_end' && e.turn === 1)).toMatchObject({
                kind      : 'turn_end',
                stopReason: 'cancelled'
            });
            expect(closedPerms).toMatchObject([{
                decidedBy: 'system:cancelled',
                outcome  : 'cancelled',
                reason   : 'turn-cancelled',
                requestId: waitingRequestId,
                status   : 'cancelled'
            }]);
            expect(permSvc.getWaitingCount('seat-a')).toBe(0);
            expect(await send('answerPermission', {optionId: 'yes', requestId: waitingRequestId})).toMatchObject({
                decidedBy: 'system:cancelled',
                ok       : false,
                status   : 'cancelled'
            });

            // Queued text must run automatically after cancellation and leave the seat alive & idle.
            await until(() => sse.entries.some(e => e.kind === 'turn_end' && e.turn === 2) && seat.state === 'idle');
            expect(sse.entries.find(e => e.kind === 'message' && e.role === 'user' && e.turn === 2)).toMatchObject({
                author: 'local:@operator-cancel',
                role  : 'user',
                source: 'operator',
                text  : 'say after-cancel'
            });
            expect(sse.entries.find(e => e.kind === 'message' && e.role === 'agent' && e.turn === 2)).toMatchObject({
                role: 'agent',
                text: 'after-cancel'
            });
            expect(sse.entries.find(e => e.kind === 'turn_end' && e.turn === 2)).toMatchObject({
                stopReason: 'end_turn'
            });

            // 5. Also verify cancelling a plain busy turn (`wait`) completes within 2 seconds.
            expect(await send('promptSeat', {agentId: 'seat-a', text: 'wait'})).toEqual({
                agentId: 'seat-a',
                ok     : true,
                status : 'started'
            });
            await until(() => sse.chunks.some(c => c.turn === 3 && c.text.includes('waiting')));

            const busyCancelAt = Date.now();

            expect(await send('cancelSeatTurn', {agentId: 'seat-a'})).toEqual({
                agentId: 'seat-a',
                ok     : true,
                status : 'cancelling'
            });
            await until(() => sse.entries.some(e => e.kind === 'turn_end' && e.turn === 3) && seat.state === 'idle');
            expect(Date.now() - busyCancelAt).toBeLessThan(2000);
            expect(sse.entries.find(e => e.kind === 'turn_end' && e.turn === 3)).toMatchObject({
                stopReason: 'cancelled'
            })
        } finally {
            FleetControlBridge.permissionService = prevBridge.permissionService;
            FleetControlBridge.promptService     = prevBridge.promptService;
            FleetControlBridge.registry          = prevBridge.registry
        }
    });

    test('AC-5: non-operator viewers are refused on both verbs, forged params cannot spoof viewer or author, and local custody gates by runsHere', async () => {
        const
            transcriptDir = mkDir('ac5-transcripts'),
            workDir       = mkDir('ac5-work'),
            gateFile      = path.join(workDir, 'auth.flag'),
            service       = createPromptService({'seat-a': OWNER_A, 'seat-b': OWNER_B}),
            seatA         = createSeat([], {agentId: 'seat-a', cwd: workDir, transcriptDir}),
            bridge        = Neo.create(FleetControlBridge.constructor, {
                promptService: service,
                registry     : service.registry,
                singleton    : false
            });

        service.registerSeat('seat-a', seatA);
        expect(await seatA.start()).toBe('idle');

        try {
            // 1. Unauthorized viewer B refused on promptSeat.
            const bPrompt = await dispatchFleetS1Request(
                createFleetWireRequest('promptSeat', {agentId: 'seat-a', text: 'say intruder'}),
                bridge,
                ADMIT_B
            );

            expect(bPrompt.result).toEqual({
                agentId: 'seat-a',
                ok     : false,
                reason : 'other-operator',
                status : 'refused'
            });
            expect(seatA.state).toBe('idle');

            // 2. Spoofed identity/provenance params rejected for BOTH unauthorized and authorized callers.
            const spoofPayloads = [
                {agentId: 'seat-a', text: 'say spoof', viewer: OWNER_A},
                {agentId: 'seat-a', operator: OWNER_A, text: 'say spoof'},
                {agentId: 'seat-a', ownerPrincipal: OWNER_A, text: 'say spoof'},
                {agentId: 'seat-a', author: OWNER_A, text: 'say spoof'},
                {actor: OWNER_A, agentId: 'seat-a', text: 'say spoof'},
                {agentId: 'seat-a', local: true, runsHere: true, text: 'say spoof'},
                {agentId: 'seat-a', source: 'wake', text: 'say spoof'}
            ];

            for (const params of spoofPayloads) {
                const byB = await dispatchFleetRequest(createFleetWireRequest('promptSeat', params), bridge, ADMIT_B);
                const byA = await dispatchFleetRequest(createFleetWireRequest('promptSeat', params), bridge, ADMIT_A);

                expect(byB.result).toEqual({ok: false, reason: 'invalid-params', status: 'rejected'});
                expect(byA.result).toEqual({ok: false, reason: 'invalid-params', status: 'rejected'})
            }

            expect(seatA.state).toBe('idle');

            // 3. Missing or non-principal admission refused with 'no-principal'.
            for (const badAdmit of [null, {}, {ownerPrincipal: '@not-a-principal'}]) {
                expect((await dispatchFleetRequest(
                    createFleetWireRequest('promptSeat', {agentId: 'seat-a', text: 'say nope'}),
                    bridge,
                    badAdmit
                )).result).toMatchObject({ok: false, reason: 'no-principal', status: 'refused'});

                expect((await dispatchFleetRequest(
                    createFleetWireRequest('cancelSeatTurn', {agentId: 'seat-a'}),
                    bridge,
                    badAdmit
                )).result).toMatchObject({ok: false, reason: 'no-principal', status: 'refused'})
            }

            // 4. Start a held turn as authorized Owner A; verify Viewer B cannot cancel it (with or without forged params).
            const started = await dispatchFleetS1Request(
                createFleetWireRequest('promptSeat', {agentId: 'seat-a', text: `hold ${gateFile}`}),
                bridge,
                ADMIT_A
            );

            expect(started.result).toEqual({agentId: 'seat-a', ok: true, status: 'started'});
            expect(seatA.state).toBe('busy');

            const bCancel = await dispatchFleetS1Request(
                createFleetWireRequest('cancelSeatTurn', {agentId: 'seat-a'}),
                bridge,
                ADMIT_B
            );

            expect(bCancel.result).toEqual({
                agentId: 'seat-a',
                ok     : false,
                reason : 'other-operator',
                status : 'refused'
            });

            for (const spoofCancel of [
                {agentId: 'seat-a', viewer: OWNER_A},
                {agentId: 'seat-a', operator: OWNER_A},
                {agentId: 'seat-a', ownerPrincipal: OWNER_A},
                {agentId: 'seat-a', local: true, runsHere: true}
            ]) {
                const res = await dispatchFleetRequest(createFleetWireRequest('cancelSeatTurn', spoofCancel), bridge, ADMIT_B);

                expect(res.result).toEqual({ok: false, reason: 'invalid-params', status: 'rejected'})
            }

            // Turn is still running — Viewer B's attempts had zero effect.
            expect(seatA.state).toBe('busy');

            // 5. Local custody admission admits only seats running here and refuses seats elsewhere.
            const localAdmit = Object.freeze({
                local   : true,
                runsHere: seatId => seatId === 'seat-a' && Boolean(seatA.child),
                viewer  : '@clio-local'
            });

            expect((await dispatchFleetRequest(
                createFleetWireRequest('promptSeat', {agentId: 'seat-b', text: 'say elsewhere'}),
                bridge,
                localAdmit
            )).result).toEqual({agentId: 'seat-b', ok: false, reason: 'not-running-here', status: 'refused'});

            expect((await dispatchFleetRequest(
                createFleetWireRequest('cancelSeatTurn', {agentId: 'seat-b'}),
                bridge,
                localAdmit
            )).result).toEqual({agentId: 'seat-b', ok: false, reason: 'not-running-here', status: 'refused'});

            // Release Owner A's turn and verify transcript author remained OWNER_A (unforged).
            fs.writeFileSync(gateFile, 'done');
            await until(() => seatA.state === 'idle');

            const recorded = readTranscript({agentId: 'seat-a', dir: transcriptDir, sessionId: seatA.sessionId});

            expect(recorded.entries.filter(e => e.kind === 'message' && e.role === 'user')).toMatchObject([
                {author: OWNER_A, role: 'user', source: 'operator', text: `hold ${gateFile}`}
            ])
        } finally {
            bridge.destroy()
        }
    });

    test('AC-6 (protocol v2 + oversized spill): preserves author and source across v2 user_message adoption and large-prompt spilling', async () => {
        const
            transcriptDir = mkDir('ac6-v2-transcripts'),
            workDir       = mkDir('ac6-v2-work'),
            service       = createPromptService({'seat-a': OWNER_A}),
            seat          = createSeat(['--protocol', '2'], {
                agentId        : 'seat-a',
                allowProtocolV2: true,
                cwd            : workDir,
                transcriptDir
            });

        // Lower spill threshold to prove author/source stay intact even when prompt text spills beside the JSONL.
        seat.transcript.resultMaxBytes = 128;
        service.registerSeat('seat-a', seat);
        expect(await seat.start()).toBe('idle');
        expect(seat.protocolVersion).toBe(2);

        const largePrompt = `say ${'p'.repeat(300)}`;

        expect(service.promptSeat({agentId: 'seat-a', text: largePrompt}, ADMIT_A)).toEqual({
            agentId: 'seat-a',
            ok     : true,
            status : 'started'
        });
        await until(() => seat.state === 'idle');

        // Deliver a wake turn too so we verify operator vs wake separation under v2.
        await seat.deliverWake({deliveryId: 'v2-wake', digest: '[WAKE] v2 mail'});
        await until(() => seat.state === 'idle' && seat.deliveredWakes.has('v2-wake'));

        const
            recorded = readTranscript({agentId: 'seat-a', dir: transcriptDir, sessionId: seat.sessionId}),
            users    = recorded.entries.filter(e => e.kind === 'message' && e.role === 'user');

        expect(users).toHaveLength(2);
        expect(users[0]).toMatchObject({
            author: OWNER_A,
            kind  : 'message',
            role  : 'user',
            source: 'operator',
            text  : {truncated: true}
        });
        expect(users[1]).toMatchObject({
            kind  : 'message',
            role  : 'user',
            source: 'wake',
            text  : '[WAKE] v2 mail'
        });
        expect(users[1].author).toBeUndefined()
    })
});
