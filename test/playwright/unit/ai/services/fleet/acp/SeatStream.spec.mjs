import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {
        name             : 'AcpSeatStreamTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}     from '@playwright/test';
import {spawn, spawnSync} from 'node:child_process';
import crypto             from 'node:crypto';
import {EventEmitter}     from 'node:events';
import fs                 from 'node:fs';
import http               from 'node:http';
import {mkdtemp, rm}      from 'node:fs/promises';
import net                from 'node:net';
import os                 from 'node:os';
import path               from 'node:path';
import {fileURLToPath}    from 'node:url';
import v8                 from 'node:v8';
import vm                 from 'node:vm';
import Neo                from 'neo.mjs/src/Neo.mjs';
import * as core          from 'neo.mjs/src/core/_export.mjs';
import Base               from 'neo.mjs/src/core/Base.mjs';
import Transcript         from '../../../../../../../ai/services/fleet/acp/Transcript.mjs';
import SeatStream         from '../../../../../../../ai/services/fleet/acp/SeatStream.mjs';
import SeatStreamHub, {
    parseSeatStreamAfter,
    SEAT_STREAM_REFUSED_ERROR
}                                     from '../../../../../../../ai/services/fleet/acp/SeatStreamHub.mjs';
import {createFleetServerApp}         from '../../../../../../../ai/services/fleet/fleetServer.mjs';
import {startFleetBridgeServer}       from '../../../../../../../ai/services/fleet/fleetBridgeServer.mjs';
import FleetRegistryService           from '../../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import ForgeConnectionRegistryService from '../../../../../../../ai/services/fleet/ForgeConnectionRegistryService.mjs';
import SeatOperatorRegistryService    from '../../../../../../../ai/services/fleet/SeatOperatorRegistryService.mjs';
import {seedSeatCheckout}             from '../../../../../../../ai/services/fleet/seatJourney.mjs';
import {
    buildWakeReceiverManifest,
    writeValidatedManifest
}                                     from '../../../../../../../ai/daemons/wake/buildReceiverManifest.mjs';
import {dispatchLocalWake}            from '../../../../../../../ai/daemons/wake/localWakeAdapters.mjs';
import {
    loadWakeReceiverManifest,
    signWakePayload
}                                 from '../../../../../../../ai/daemons/wake/receiver.mjs';
import {generateLocalBearerToken} from '../../../../../../../ai/mcp/server/shared/helpers/localBearer.mjs';
import {readTranscript}           from '../../../../../../../ai/services/fleet/acp/transcriptStore.mjs';
import {createFleetWireRequest}   from '../../../../../../../src/fleet/contract/wire.mjs';

const
    BRAIN_ROOT    = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../..'),
    AGENT_FIXTURE = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url));

/**
 * Lightweight observable stand-in for `Seat` so offline specs drive `Transcript` without spawning a child process.
 * @class Test.Unit.Fleet.Acp.SeatStreamMockSeat
 * @extends Neo.core.Base
 */
class SeatStreamMockSeat extends Base {
    static observable = true

    static config = {
        className : 'Test.Unit.Fleet.Acp.SeatStreamMockSeat',
        sessionId_: null,
        state_    : 'idle'
    }
}

SeatStreamMockSeat = Neo.setupClass(SeatStreamMockSeat);

const logger = {error() {}, info() {}, warn() {}};

/**
 * @summary Incremental SSE block parser matching standard `id:` / `event:` / `data:` / comment frames.
 * @param {String} buffer
 * @returns {{frames: Array<{comment: Boolean, data: String|null, event: String, id: String|null, retry: Number|null}>, rest: String}}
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
            comment   = false,
            dataLines = [],
            event     = 'message',
            id        = null,
            retry     = null;

        for (const line of block.split('\n')) {
            if (!line) continue;

            if (line.startsWith(':')) {
                comment = true;
                continue
            }

            const
                colon = line.indexOf(':'),
                field = colon === -1 ? line : line.slice(0, colon),
                value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');

            if (field === 'event') event = value || 'message';
            else if (field === 'data') dataLines.push(value);
            else if (field === 'id') id = value;
            else if (field === 'retry') retry = Number.parseInt(value, 10)
        }

        frames.push({
            comment: comment && dataLines.length === 0,
            data   : dataLines.length > 0 ? dataLines.join('\n') : null,
            event,
            id,
            retry
        })
    }

    return {frames, rest}
}

/**
 * @summary Opens a live SSE connection over loopback HTTP and records parsed frames with arrival timestamps.
 * @param {String} url
 * @param {Object} [headers={}]
 * @returns {Promise<{close: Function, ended: Promise<void>, frames: Array<Object>, headers: Object, req: http.ClientRequest, res: http.IncomingMessage, status: Number}>}
 */
function openSseClient(url, headers={}) {
    return new Promise((resolve, reject) => {
        const req = http.request(url, {headers, method: 'GET'}, res => {
            const frames = [];
            let   buffer = '';
            let   doneResolve;
            const ended = new Promise(r => { doneResolve = r });

            res.setEncoding('utf8');
            res.on('data', chunk => {
                const arrivalMs = performance.now();

                buffer += chunk;

                const parsed = parseSseBuffer(buffer);

                buffer = parsed.rest;

                for (const frame of parsed.frames) {
                    let json = null;

                    if (frame.data) {
                        try {
                            json = JSON.parse(frame.data)
                        } catch {/* non-JSON frame */}
                    }

                    frames.push({...frame, arrivalMs, json})
                }
            });
            res.on('end', () => doneResolve());
            res.on('close', () => doneResolve());

            resolve({
                close() {
                    req.destroy()
                },
                ended,
                frames,
                headers: res.headers,
                req,
                res,
                status : res.statusCode
            })
        });

        req.on('error', error => {
            if (error?.code !== 'ECONNRESET') reject(error)
        });
        req.end()
    })
}

/**
 * @summary Computes the p-th percentile (0..100) from a numeric sample array.
 * @param {Number[]} values
 * @param {Number}   p
 * @returns {Number}
 */
function percentile(values, p) {
    if (!values.length) return 0;

    const
        sorted = [...values].sort((a, b) => a - b),
        index  = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);

    return sorted[Math.max(0, index)]
}

/**
 * @summary Deterministic PRNG (Mulberry32) so randomized disconnect tests stay reproducible in CI.
 * @param {Number} seed
 * @returns {Function}
 */
function createSeededRandom(seed) {
    let state = seed >>> 0;

    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t     = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

function createServerConfig(agentsRoot, authMiddleware) {
    return {
        allowedHosts: null,
        auth        : {
            allowedUsers           : [],
            githubApiBaseUrl       : 'https://api.github.test',
            host                   : null,
            issuerUrl              : null,
            mode                   : 'custom',
            patCacheTtlSeconds     : 60,
            patDiskCachePath       : '',
            patValidationTimeoutMs : 5_000,
            pinFirstProviderSubject: false,
            trustProxyIdentity     : false
        },
        authMiddleware,
        fleet        : {
            agentsRoot,
            cockpitOrigins: ['http://localhost:8080', 'http://127.0.0.1:8080'],
            dataDir       : path.join(agentsRoot, '.fleet-data'),
            port          : 0
        },
        mcpHttpHost  : '127.0.0.1',
        mcpListenHost: '127.0.0.1',
        publicUrl    : 'https://agent-os.example.test/mc/mcp'
    }
}

async function startTestFleetServer({agentsRoot, authorizeSeatStream, authMiddleware, hubOptions={}}) {
    const
        hub = Neo.create(SeatStreamHub, {agentsRoot, ...hubOptions}),
        app = await createFleetServerApp({
            aiConfig: createServerConfig(agentsRoot, authMiddleware),
            authorizeSeatStream,
            logger,
            planeGuard() {},
            seatStreamHub: hub
        }),
        server = await new Promise((resolve, reject) => {
            const candidate = app.listen(0, '127.0.0.1', () => resolve(candidate));
            candidate.once('error', reject)
        });

    return {
        app,
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        hub,
        async close() {
            app.seatStreamHub?.destroy();
            app.fleetWakeFanout?.dispose();
            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        }
    }
}

/**
 * @summary Controllable in-memory ServerResponse double for deterministic backpressure tests.
 */
class BackpressureResponse extends EventEmitter {
    constructor({onWrite=null, pauseOnWrite=true, simulatedWritableLength=0, socket=null}={}) {
        super();
        this.chunks                  = [];
        this.destroyed               = false;
        this.headers                 = null;
        this.onWrite                 = onWrite;
        this.pauseOnWrite            = pauseOnWrite;
        this.socket                  = socket;
        this.statusCode              = null;
        this.writableEnded           = false;
        this.writableLength          = simulatedWritableLength;
        this.writeCount              = 0
    }

    destroy() {
        this.destroyed = true;
        this.emit('close')
    }

    end(chunk) {
        if (chunk !== undefined) this.chunks.push(String(chunk));
        this.writableEnded = true;
        this.emit('close')
    }

    write(chunk, callback) {
        this.writeCount++;
        this.chunks.push(String(chunk));
        if (this.onWrite) {
            return this.onWrite(String(chunk), callback, this)
        }
        return !this.pauseOnWrite
    }

    writeHead(status, headers) {
        this.statusCode = status;
        this.headers    = headers
    }
}

/**
 * @summary Allocates an ephemeral loopback TCP port for real-process server tests.
 * @returns {Promise<Number>}
 */
function allocateEphemeralPort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
            const {port} = server.address();
            server.close(() => resolve(port))
        })
    })
}

/**
 * @summary Terminates a spawned child process and awaits exit.
 * @param {import('node:child_process').ChildProcess|null} child
 * @returns {Promise<void>}
 */
function stopSpawnedChild(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve()
    }

    return new Promise(resolve => {
        child.once('exit', () => resolve());
        child.kill('SIGKILL')
    })
}

test.describe.configure({mode: 'serial'});

test.describe('ACP SeatStream & GET /fleet/seats/:id/stream', () => {
    let tempDir;

    test.beforeEach(async () => {
        tempDir = await mkdtemp(path.join(os.tmpdir(), 'neo-acp-seat-stream-'))
    });

    test.afterEach(async () => {
        if (tempDir) {
            await rm(tempDir, {force: true, recursive: true});
            tempDir = null
        }
    });

    test('parseSeatStreamAfter parses query cursors, Last-Event-ID precedence, session-qualified cursors, and refuses malformed values', () => {
        expect(parseSeatStreamAfter({})).toEqual({after: 0, cursorSessionId: null, ok: true});
        expect(parseSeatStreamAfter({queryAfter: '42'})).toEqual({after: 42, cursorSessionId: null, ok: true});
        expect(parseSeatStreamAfter({lastEventId: '17'})).toEqual({after: 17, cursorSessionId: null, ok: true});
        expect(parseSeatStreamAfter({lastEventId: '17', queryAfter: '0'})).toEqual({after: 17, cursorSessionId: null, ok: true});
        expect(parseSeatStreamAfter({lastEventId: 'sess-b:23', queryAfter: '0'})).toEqual({after: 23, cursorSessionId: 'sess-b', ok: true});
        expect(parseSeatStreamAfter({lastEventId: 'ns:sess-b:7'})).toEqual({after: 7, cursorSessionId: 'ns:sess-b', ok: true});
        expect(parseSeatStreamAfter({queryAfter: 'sess-a:4'})).toEqual({after: 4, cursorSessionId: 'sess-a', ok: true});
        expect(parseSeatStreamAfter({queryAfter: '-1'})).toMatchObject({ok: false});
        expect(parseSeatStreamAfter({queryAfter: 'abc'})).toMatchObject({ok: false});
        expect(parseSeatStreamAfter({queryAfter: '3.14'})).toMatchObject({ok: false});
        expect(parseSeatStreamAfter({lastEventId: 'bad-id'})).toMatchObject({ok: false});
        expect(SeatStreamHub.config.heartbeatMs).toBe(20_000);
        expect(SeatStreamHub.config.coalesceMs).toBe(50);
        expect(SeatStreamHub.config.stallEvictMs).toBe(5_000);
        expect(SeatStreamHub.config.maxStreamsPerViewer).toBe(24);
        expect(SeatStreamHub.config.maxStreamsPerSeat).toBe(4);
        expect(SeatStreamHub.config.heartbeatMs + SeatStreamHub.config.stallEvictMs).toBeLessThanOrEqual(30_000)
    });

    test('AC-1: 200 updates/s coalesce within 50 ms (~20 SSE messages/s), stay in order, and hold p95 delay < 150 ms', async () => {
        const soakSeconds = Math.max(1, Number(process.env.SEAT_STREAM_SOAK_SECONDS || 2));

        test.setTimeout((soakSeconds + 25) * 1000);

        const
            seat       = Neo.create(SeatStreamMockSeat, {sessionId: 'sess-ac1'}),
            transcript = Neo.create(Transcript, {
                agentId: 'seat-ac1',
                dir    : path.join(tempDir, 'seat-ac1', 'transcripts'),
                seat
            }),
            fleet       = await startTestFleetServer({
                agentsRoot         : tempDir,
                authorizeSeatStream: (_ctx, id) => id === 'seat-ac1',
                authMiddleware(req, _res, next) {
                    req.auth = {authProvider: 'github', providerUserId: '101', providerUsername: 'alice', source: 'github-pat', userId: 'alice'};
                    next()
                }
            });

        try {
            fleet.hub.attachSeat('seat-ac1', {seat, transcript});

            const client = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-ac1/stream?after=0`);

            try {
                await expect.poll(() => client.frames.some(f => f.event === 'ready')).toBe(true);

                const
                    ratePerSec    = 200,
                    totalUpdates  = Math.round(soakSeconds * ratePerSec),
                    sentAtByIdx   = new Array(totalUpdates),
                    expectedParts = [];

                let   receivedText = '';
                const latencies    = [];

                seat.fire('turnStart', {content: 'stream fast', sessionId: 'sess-ac1'});

                const startMs = performance.now();

                for (let i = 0; i < totalUpdates; i++) {
                    const targetMs = startMs + (i * 1000) / ratePerSec;
                    const waitMs   = targetMs - performance.now();

                    if (waitMs > 1) {
                        await new Promise(resolve => setTimeout(resolve, waitMs))
                    }

                    const token = `[${i}]`;

                    expectedParts.push(token);
                    sentAtByIdx[i] = performance.now();

                    seat.fire('update', {
                        replay   : false,
                        seat,
                        seq      : i + 1,
                        sessionId: 'sess-ac1',
                        update   : {
                            content      : {text: token, type: 'text'},
                            sessionUpdate: 'agent_message_chunk'
                        }
                    })
                }

                const expectedText = expectedParts.join('');

                await expect.poll(() => {
                    const text = client.frames
                        .filter(frame => frame.event === 'chunk')
                        .map(frame => frame.json?.text ?? '')
                        .join('');

                    return text.length
                }, {timeout: 10_000}).toBe(expectedText.length);

                const chunkFrames = client.frames.filter(frame => frame.event === 'chunk');

                for (const frame of chunkFrames) {
                    const text = frame.json?.text ?? '';

                    receivedText += text;

                    for (const match of text.matchAll(/\[(\d+)\]/g)) {
                        const idx = Number(match[1]);

                        latencies.push(frame.arrivalMs - sentAtByIdx[idx])
                    }
                }

                const
                    elapsedSec  = (performance.now() - startMs) / 1000,
                    messagesSec = chunkFrames.length / Math.max(elapsedSec, 0.5),
                    p95Ms       = percentile(latencies, 95);

                if (process.env.SEAT_STREAM_SOAK_SECONDS) {
                    console.log(`[SeatStream AC-1 soak] ${totalUpdates} updates in ${elapsedSec.toFixed(2)}s -> ${chunkFrames.length} SSE frames (${messagesSec.toFixed(1)} msg/s), p95=${p95Ms.toFixed(1)}ms`)
                }

                expect(receivedText).toBe(expectedText);
                expect(latencies.length).toBe(totalUpdates);
                expect(messagesSec, `200/s coalesced over 50ms must compress well below raw rate (got ${messagesSec.toFixed(1)} msg/s)`).toBeLessThanOrEqual(30);
                expect(p95Ms, `p95 latency must stay under 150 ms (measured ${p95Ms.toFixed(1)} ms across ${totalUpdates} updates)`).toBeLessThan(150);

                seat.fire('turnEnd', {sessionId: 'sess-ac1', stopReason: 'end_turn'});

                await expect.poll(() =>
                    client.frames
                        .filter(frame => frame.event === 'entries')
                        .flatMap(frame => frame.json?.entries ?? [])
                        .some(entry => entry.kind === 'turn_end')
                ).toBe(true)
            } finally {
                client.close();
                await client.ended
            }
        } finally {
            await fleet.close();
            transcript.destroy();
            seat.destroy()
        }
    });

    test('AC-2: cutting the connection at 20 random places and reconnecting with ?after=<n> produces zero gaps and zero duplicates', async () => {
        test.setTimeout(30_000);

        const
            seat       = Neo.create(SeatStreamMockSeat, {sessionId: 'sess-ac2'}),
            transcript = Neo.create(Transcript, {
                agentId: 'seat-ac2',
                dir    : path.join(tempDir, 'seat-ac2', 'transcripts'),
                seat
            }),
            fleet      = await startTestFleetServer({
                agentsRoot         : tempDir,
                authorizeSeatStream: (_ctx, id) => id === 'seat-ac2',
                authMiddleware(req, _res, next) {
                    req.auth = {authProvider: 'github', providerUserId: '101', providerUsername: 'alice', source: 'github-pat', userId: 'alice'};
                    next()
                },
                hubOptions: {coalesceMs: 10}
            });

        try {
            fleet.hub.attachSeat('seat-ac2', {seat, transcript});

            const
                totalEntries = 240,
                rng          = createSeededRandom(2851),
                cutPoints    = new Set();

            while (cutPoints.size < 20) {
                cutPoints.add(1 + Math.floor(rng() * (totalEntries - 5)))
            }

            const sortedCuts = [...cutPoints].sort((a, b) => a - b);

            let produced = 0;

            const writeNextBatch = count => {
                for (let k = 0; k < count && produced < totalEntries; k++) {
                    produced++;
                    transcript.writeEntry({kind: 'message', role: 'agent', text: `entry-${produced}`})
                }
            };

            const
                receivedSeqs = [],
                seenSeqs     = new Set();

            let lastSeq = 0;

            // Seed some entries before the very first connection to exercise disk catch-up right away.
            writeNextBatch(12);

            for (let cutIdx = 0; cutIdx <= sortedCuts.length; cutIdx++) {
                const
                    targetSeq     = cutIdx < sortedCuts.length ? sortedCuts[cutIdx] : totalEntries,
                    useHeaderOnly = cutIdx > 0 && cutIdx % 2 === 0,
                    url           = useHeaderOnly
                        ? `${fleet.baseUrl}/fleet/seats/seat-ac2/stream`
                        : `${fleet.baseUrl}/fleet/seats/seat-ac2/stream?after=${lastSeq}`,
                    headers       = useHeaderOnly ? {'Last-Event-ID': String(lastSeq)} : {};

                // Wait for previous connection's server-side close cleanup before reconnecting on the same 1-per-seat slot.
                await expect.poll(() => fleet.hub.getStats().activeStreams, {timeout: 3000}).toBe(0);

                const client = await openSseClient(url, headers);

                expect(client.status).toBe(200);
                await expect.poll(() => client.frames.some(f => f.event === 'ready')).toBe(true);

                // Emit more entries concurrently while this connection is open.
                const produceUntil = Math.min(totalEntries, targetSeq + Math.floor(rng() * 8) + 2);

                if (produced < produceUntil) {
                    writeNextBatch(produceUntil - produced)
                }

                await expect.poll(() => {
                    const entries = client.frames
                        .filter(frame => frame.event === 'entries')
                        .flatMap(frame => frame.json?.entries ?? []);

                    return entries.length ? entries.at(-1).seq : lastSeq
                }, {timeout: 5000}).toBeGreaterThanOrEqual(targetSeq);

                for (const frame of client.frames) {
                    if (frame.event !== 'entries') continue;

                    for (const entry of frame.json?.entries ?? []) {
                        expect(seenSeqs.has(entry.seq), `duplicate seq ${entry.seq} after cut #${cutIdx}`).toBe(false);
                        seenSeqs.add(entry.seq);
                        receivedSeqs.push(entry.seq);
                        lastSeq = entry.seq
                    }
                }

                client.close();
                await client.ended;

                // Emit additional entries while the client is offline so the next reconnect catches up from disk.
                if (cutIdx < sortedCuts.length && produced < totalEntries) {
                    writeNextBatch(Math.min(3, totalEntries - produced))
                }
            }

            expect(receivedSeqs.length).toBe(totalEntries);
            expect(seenSeqs.size).toBe(totalEntries);
            for (let i = 0; i < totalEntries; i++) {
                expect(receivedSeqs[i]).toBe(i + 1)
            }
        } finally {
            await fleet.close();
            transcript.destroy();
            seat.destroy()
        }
    });

    test('AC-3: a slow or stopped reader receives {"gap": true, "from": n}, stays < 1 MB, recovers from transcript, and never slows a healthy reader', async () => {
        test.setTimeout(30_000);

        const
            slowSeat       = Neo.create(SeatStreamMockSeat, {sessionId: 'sess-slow'}),
            slowTranscript = Neo.create(Transcript, {
                agentId: 'seat-slow',
                dir    : path.join(tempDir, 'seat-slow', 'transcripts'),
                seat   : slowSeat
            }),
            fastSeat       = Neo.create(SeatStreamMockSeat, {sessionId: 'sess-fast'}),
            fastTranscript = Neo.create(Transcript, {
                agentId: 'seat-fast',
                dir    : path.join(tempDir, 'seat-fast', 'transcripts'),
                seat   : fastSeat
            }),
            hub            = Neo.create(SeatStreamHub, {
                agentsRoot    : tempDir,
                coalesceMs    : 10,
                maxBufferBytes: 32 * 1024,
                stallEvictMs  : 200
            });

        try {
            hub.attachSeat('seat-slow', {seat: slowSeat, transcript: slowTranscript});
            hub.attachSeat('seat-fast', {seat: fastSeat, transcript: fastTranscript});

            const
                slowRes = new BackpressureResponse({pauseOnWrite: true}),
                fastRes = new BackpressureResponse({pauseOnWrite: false}),
                opened1 = hub.openStream({after: 0, res: slowRes, seatId: 'seat-slow', viewerKey: '@alice'}),
                opened2 = hub.openStream({after: 0, res: fastRes, seatId: 'seat-fast', viewerKey: '@alice'});

            expect(opened1.accepted).toBe(true);
            expect(opened2.accepted).toBe(true);

            // Allow catch-up microtask to settle into live mode.
            await new Promise(resolve => setImmediate(resolve));

            const
                payload       = 'x'.repeat(2048),
                fastLatencies = [];

            let maxPendingBytesObserved = 0;

            for (let i = 1; i <= 80; i++) {
                const t0 = performance.now();

                slowTranscript.writeEntry({kind: 'message', role: 'agent', text: `slow-${i}-${payload}`});
                fastTranscript.writeEntry({kind: 'message', role: 'agent', text: `fast-${i}`});

                maxPendingBytesObserved = Math.max(maxPendingBytesObserved, opened1.stream.pendingBytes ?? 0);

                if (i % 4 === 0) {
                    opened1.stream.flushCoalesced();
                    opened2.stream.flushCoalesced();
                    fastLatencies.push(performance.now() - t0)
                }
            }

            opened1.stream.flushCoalesced();
            opened2.stream.flushCoalesced();

            expect(opened1.stream.isDestroyed || opened1.stream.overflowed).toBe(true);
            expect(maxPendingBytesObserved, 'slow reader buffer must stay strictly under 1 MB').toBeLessThan(1024 * 1024);
            expect(slowRes.writableEnded).toBe(true);

            const
                parsedSlow = parseSseBuffer(slowRes.chunks.join('')).frames,
                gapFrame   = parsedSlow.find(frame => frame.event === 'gap'),
                gapData    = gapFrame ? JSON.parse(gapFrame.data) : null;

            expect(gapData).toMatchObject({gap: true});
            expect(Number.isInteger(gapData.from) && gapData.from >= 1 && gapData.from <= 80).toBe(true);

            // Recover the missed tail from the durable transcript using `from - 1`.
            const
                beforeGapSeqs = parsedSlow
                    .filter(frame => frame.event === 'entries')
                    .flatMap(frame => JSON.parse(frame.data).entries.map(e => e.seq)),
                recovered     = readTranscript({
                    after    : gapData.from - 1,
                    agentId  : 'seat-slow',
                    dir      : slowTranscript.getDir(),
                    sessionId: 'sess-slow'
                });

            expect(recovered.entries.length).toBeGreaterThan(0);
            expect(recovered.entries[0].seq).toBe(gapData.from);
            expect(recovered.entries.at(-1).seq).toBe(80);

            const combinedSeqs = [...new Set([...beforeGapSeqs, ...recovered.entries.map(e => e.seq)])].sort((a, b) => a - b);

            expect(combinedSeqs.length).toBe(80);
            expect(combinedSeqs[0]).toBe(1);
            expect(combinedSeqs.at(-1)).toBe(80);

            // Healthy reader received all 80 entries without being slowed down.
            const fastEntries = parseSseBuffer(fastRes.chunks.join('')).frames
                .filter(frame => frame.event === 'entries')
                .flatMap(frame => JSON.parse(frame.data).entries);

            expect(fastEntries.map(e => e.seq)).toEqual(Array.from({length: 80}, (_, i) => i + 1));
            expect(percentile(fastLatencies, 95)).toBeLessThan(50);

            // Detached slow reader freed its slot immediately while healthy stream stayed active.
            expect(hub.getStats().activeStreams).toBe(1)
        } finally {
            hub.destroy();
            slowTranscript.destroy();
            fastTranscript.destroy();
            slowSeat.destroy();
            fastSeat.destroy()
        }
    });

    test('AC-3 (live HTTP): a paused TCP reader is evicted cleanly under < 1 MB growth without slowing a sibling stream', async () => {
        test.setTimeout(30_000);

        const
            stalledSeat       = Neo.create(SeatStreamMockSeat, {sessionId: 'sess-tcp-slow'}),
            stalledTranscript = Neo.create(Transcript, {
                agentId: 'seat-tcp-slow',
                dir    : path.join(tempDir, 'seat-tcp-slow', 'transcripts'),
                seat   : stalledSeat
            }),
            healthySeat       = Neo.create(SeatStreamMockSeat, {sessionId: 'sess-tcp-fast'}),
            healthyTranscript = Neo.create(Transcript, {
                agentId: 'seat-tcp-fast',
                dir    : path.join(tempDir, 'seat-tcp-fast', 'transcripts'),
                seat   : healthySeat
            }),
            fleet             = await startTestFleetServer({
                agentsRoot         : tempDir,
                authorizeSeatStream: () => true,
                authMiddleware(req, _res, next) {
                    req.auth = {authProvider: 'github', providerUserId: '101', providerUsername: 'alice', source: 'github-pat', userId: 'alice'};
                    next()
                },
                hubOptions: {coalesceMs: 10, maxBufferBytes: 64 * 1024, stallEvictMs: 250}
            });

        try {
            fleet.hub.attachSeat('seat-tcp-slow', {seat: stalledSeat, transcript: stalledTranscript});
            fleet.hub.attachSeat('seat-tcp-fast', {seat: healthySeat, transcript: healthyTranscript});

            // Open stalled TCP client and immediately pause its socket so it stops reading.
            const stalledClient = await new Promise((resolve, reject) => {
                const req = http.request(`${fleet.baseUrl}/fleet/seats/seat-tcp-slow/stream?after=0`, res => {
                    res.pause();
                    resolve({req, res})
                });

                req.on('error', () => {});
                req.end()
            });

            const healthyClient = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-tcp-fast/stream?after=0`);

            try {
                await expect.poll(() => healthyClient.frames.some(f => f.event === 'ready')).toBe(true);

                const
                    bigText = 'A'.repeat(8192),
                    sentAt  = new Map();

                // Pump ~3 MB into the stalled stream and 40 small updates into the healthy stream.
                for (let i = 1; i <= 360; i++) {
                    stalledTranscript.writeEntry({kind: 'message', role: 'agent', text: `${i}:${bigText}`});

                    if (i % 9 === 0) {
                        const healthySeq = i / 9;

                        sentAt.set(healthySeq, performance.now());
                        healthyTranscript.writeEntry({kind: 'message', role: 'agent', text: `ok-${healthySeq}`});
                        await new Promise(resolve => setTimeout(resolve, 12))
                    }
                }

                // Stalled stream must have overflowed and detached while healthy stream remains active.
                await expect.poll(() => fleet.hub.getStats().activeStreams, {timeout: 5000}).toBe(1);

                await expect.poll(() =>
                    healthyClient.frames
                        .filter(frame => frame.event === 'entries')
                        .flatMap(frame => frame.json?.entries ?? []).length
                , {timeout: 5000}).toBe(40);

                const latencies = [];

                for (const frame of healthyClient.frames) {
                    if (frame.event !== 'entries') continue;

                    for (const entry of frame.json?.entries ?? []) {
                        const start = sentAt.get(entry.seq);

                        if (start !== undefined) latencies.push(frame.arrivalMs - start)
                    }
                }

                expect(percentile(latencies, 95)).toBeLessThan(150)
            } finally {
                stalledClient.req.destroy();
                healthyClient.close();
                await healthyClient.ended
            }
        } finally {
            await fleet.close();
            stalledTranscript.destroy();
            healthyTranscript.destroy();
            stalledSeat.destroy();
            healthySeat.destroy()
        }
    });

    test('AC-4: unauthorized viewer gets byte-identical 403 refusal whether seat exists, is active, is unowned, or does not exist', async () => {
        const
            dataDir          = path.join(tempDir, 'fleet-authz'),
            prevForgeDataDir = ForgeConnectionRegistryService.dataDir,
            prevOpDataDir    = SeatOperatorRegistryService.dataDir,
            prevRegDataDir   = FleetRegistryService.dataDir,
            prevRegLoaded    = FleetRegistryService.loaded;

        ForgeConnectionRegistryService.dataDir = dataDir;
        SeatOperatorRegistryService.dataDir    = dataDir;
        FleetRegistryService.dataDir           = dataDir;
        FleetRegistryService.loaded            = false;
        FleetRegistryService.agents            = new Map();

        ForgeConnectionRegistryService.initialize({actor: 'spec', apply: true});
        const {connectionId} = ForgeConnectionRegistryService.register({
            actor       : 'spec',
            apply       : true,
            authProvider: 'github',
            endpoint    : 'https://api.github.test'
        });

        const alicePrincipal = `owner:${connectionId}:101`;

        // Register two real seats in FleetRegistryService: one operated by Alice, one unowned.
        FleetRegistryService.defineAgent({credential: 'test-pat-alice', githubUsername: 'alice-seat', harnessType: 'codex', id: 'alice-seat'}, {ownerPrincipal: alicePrincipal});
        FleetRegistryService.defineAgent({credential: 'test-pat-unowned', githubUsername: 'unowned-seat', harnessType: 'codex', id: 'unowned-seat'});

        // No custom authorizeSeatStream override: exercises the production default FleetRegistryService.operatesSeat path.
        const fleet = await startTestFleetServer({
            agentsRoot: tempDir,
            authMiddleware(req, _res, next) {
                const who = req.headers['x-test-viewer'];

                if (who === 'alice') {
                    req.auth = {authProvider: 'github', providerBaseUrl: 'https://api.github.test', providerUserId: '101', providerUsername: 'alice', source: 'github-pat', userId: 'alice'}
                } else if (who === 'bob') {
                    req.auth = {authProvider: 'github', providerBaseUrl: 'https://api.github.test', providerUserId: '202', providerUsername: 'bob', source: 'github-pat', userId: 'bob'}
                } else {
                    req.auth = null
                }
                next()
            }
        });

        try {
            // Alice opens her own seat so `alice-seat` is BOTH existing AND actively holding its 1-per-seat slot.
            const aliceStream = await openSseClient(`${fleet.baseUrl}/fleet/seats/alice-seat/stream?after=0`, {'x-test-viewer': 'alice'});

            try {
                expect(aliceStream.status).toBe(200);
                await expect.poll(() => aliceStream.frames.some(f => f.event === 'ready')).toBe(true);

                const probeAsBob = async seatPath => {
                    const res = await fetch(`${fleet.baseUrl}/fleet/seats/${seatPath}/stream?after=0`, {
                        headers: {'x-test-viewer': 'bob'}
                    });

                    return {body: await res.text(), status: res.status}
                };

                const
                    otherOwnedActive = await probeAsBob('alice-seat'),
                    nonExistent      = await probeAsBob('ghost-seat-does-not-exist'),
                    unowned          = await probeAsBob('unowned-seat'),
                    invalidId        = await probeAsBob('..invalid!');

                expect(otherOwnedActive.status).toBe(403);
                expect(JSON.parse(otherOwnedActive.body)).toMatchObject({
                    error: SEAT_STREAM_REFUSED_ERROR,
                    ok   : false,
                    state: 'refused'
                });
                expect(nonExistent).toEqual(otherOwnedActive);
                expect(unowned).toEqual(otherOwnedActive);
                expect(invalidId).toEqual(otherOwnedActive);

                // Unauthenticated requests are rejected by the admission chain with 401.
                const anon = await fetch(`${fleet.baseUrl}/fleet/seats/alice-seat/stream?after=0`);

                expect(anon.status).toBe(401)
            } finally {
                aliceStream.close();
                await aliceStream.ended
            }
        } finally {
            await fleet.close();
            ForgeConnectionRegistryService.dataDir = prevForgeDataDir;
            SeatOperatorRegistryService.dataDir    = prevOpDataDir;
            FleetRegistryService.dataDir           = prevRegDataDir;
            FleetRegistryService.loaded            = prevRegLoaded
        }
    });

    test('enforces configured per-viewer and per-seat stream caps, allows two viewers on one seat, emits replaced on eviction, and sends quiet heartbeats', async () => {
        const
            seat1      = Neo.create(SeatStreamMockSeat, {sessionId: 'sess-shared'}),
            transcript = Neo.create(Transcript, {
                agentId: 'seat-1',
                dir    : path.join(tempDir, 'seat-1', 'transcripts'),
                seat   : seat1
            }),
            fleet      = await startTestFleetServer({
                agentsRoot         : tempDir,
                authorizeSeatStream: () => true,
                authMiddleware(req, _res, next) {
                    const who = String(req.headers['x-test-viewer'] || 'alice');
                    req.auth  = {authProvider: 'github', providerUserId: who === 'bob' ? '202' : '101', providerUsername: who, source: 'github-pat', userId: who};
                    next()
                },
                hubOptions: {coalesceMs: 10, heartbeatMs: 50, maxStreamsPerSeat: 1, maxStreamsPerViewer: 3}
            });

        try {
            fleet.hub.attachSeat('seat-1', {seat: seat1, transcript});

            const
                s1 = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-1/stream`),
                s2 = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-2/stream`),
                s3 = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-3/stream`);

            let s1Replaced = null,
                bobStream  = null;

            try {
                expect([s1.status, s2.status, s3.status]).toEqual([200, 200, 200]);
                expect(fleet.hub.getStats()).toEqual({activeStreams: 3, attachedSeats: 1, viewers: 1});

                // 4th distinct seat for the same viewer is refused under the configured 3-per-viewer cap.
                const fourth = await fetch(`${fleet.baseUrl}/fleet/seats/seat-4/stream`);

                expect(fourth.status).toBe(429);

                // A second viewer (bob) can watch the same seat-1 simultaneously alongside alice.
                bobStream = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-1/stream`, {'x-test-viewer': 'bob'});
                expect(bobStream.status).toBe(200);
                expect(fleet.hub.getStats()).toEqual({activeStreams: 4, attachedSeats: 1, viewers: 2});

                transcript.openSession('sess-shared');
                transcript.writeEntry({kind: 'message', role: 'agent', text: 'shared-to-both'});

                await expect.poll(() =>
                    s1.frames.filter(f => f.event === 'entries').flatMap(f => f.json?.entries ?? []).map(e => e.text)
                ).toEqual(['shared-to-both']);
                await expect.poll(() =>
                    bobStream.frames.filter(f => f.event === 'entries').flatMap(f => f.json?.entries ?? []).map(e => e.text)
                ).toEqual(['shared-to-both']);

                // Same viewer (alice) reconnecting to seat-1 replaces her prior stream without hitting 429,
                // even while already at her 3-stream cap, and sends a terminal replaced event before ending.
                s1Replaced = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-1/stream`);
                expect(s1Replaced.status).toBe(200);
                await s1.ended;
                expect(s1.frames.at(-1)).toMatchObject({
                    event: 'replaced',
                    json : {replaced: true, seatId: 'seat-1', sessionId: 'sess-shared'}
                });
                await expect.poll(() => fleet.hub.getStats()).toEqual({activeStreams: 4, attachedSeats: 1, viewers: 2});

                // Closing seat-2 invokes SeatStream#destroy() and frees a viewer slot for alice.
                s2.close();
                await s2.ended;
                await expect.poll(() => fleet.hub.getStats().activeStreams).toBe(3);

                // Quiet stream emits keep-alive `:hb` comments.
                await expect.poll(() => s1Replaced.frames.some(frame => frame.comment), {timeout: 2000}).toBe(true);

                // Now seat-4 succeeds because seat-2 was destroyed.
                const s4 = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-4/stream`);

                expect(s4.status).toBe(200);
                s4.close();
                await s4.ended
            } finally {
                bobStream?.close();
                s1Replaced?.close();
                s1.close();
                s2.close();
                s3.close();
                await Promise.all([
                    bobStream?.ended,
                    s1Replaced?.ended,
                    s1.ended,
                    s2.ended,
                    s3.ended
                ].filter(Boolean))
            }

            await expect.poll(() => fleet.hub.getStats().activeStreams).toBe(0)
        } finally {
            await fleet.close();
            transcript.destroy();
            seat1.destroy()
        }
    });

    test('fleetBridgeServer mounts GET /fleet/seats/:id/stream behind ingress auth and drains cleanly', async () => {
        const
            bearer     = generateLocalBearerToken(),
            seat       = Neo.create(SeatStreamMockSeat, {sessionId: 'sess-bridge'}),
            transcript = Neo.create(Transcript, {
                agentId: 'seat-bridge',
                dir    : path.join(tempDir, 'seat-bridge', 'transcripts'),
                seat
            }),
            hub        = Neo.create(SeatStreamHub, {agentsRoot: tempDir, coalesceMs: 10}),
            server     = await startFleetBridgeServer({
                bearerToken  : bearer,
                port         : 0,
                runInContext : (_ctx, fn) => fn(),
                seatStreamHub: hub,
                viewerContext: {agentIdentityNodeId: '@maryam', userId: 'maryam'}
            });

        try {
            hub.attachSeat('seat-bridge', {seat, transcript});

            const baseUrl = `http://127.0.0.1:${server.address().port}`;

            // Missing bearer refuses 401 before touching hub.
            const unauth = await fetch(`${baseUrl}/fleet/seats/seat-bridge/stream`);

            expect(unauth.status).toBe(401);

            transcript.writeEntry({kind: 'message', role: 'user', text: 'hello bridge'});

            const client = await openSseClient(`${baseUrl}/fleet/seats/seat-bridge/stream?after=0`, {
                Authorization: `Bearer ${bearer}`,
                Origin       : 'http://127.0.0.1:8080'
            });

            expect(client.status).toBe(200);
            expect(client.headers['access-control-allow-origin']).toBe('http://127.0.0.1:8080');

            transcript.writeEntry({kind: 'message', role: 'agent', text: 'live reply'});

            await expect.poll(() =>
                client.frames
                    .filter(frame => frame.event === 'entries')
                    .flatMap(frame => frame.json?.entries ?? [])
                    .map(entry => entry.text)
            ).toEqual(['hello bridge', 'live reply']);

            await server.drainFleetRequests(1000);
            await client.ended;
            expect(hub.isDestroyed).toBe(true)
        } finally {
            hub.isDestroyed || hub.destroy();
            transcript.destroy();
            seat.destroy();
            if (server.listening) {
                await new Promise(resolve => server.close(resolve))
            }
        }
    });

    test('AC-5: 1,000 turns in one session keep service memory growth under 20 MB', async () => {
        test.setTimeout(30_000);

        const
            seat       = Neo.create(SeatStreamMockSeat, {sessionId: 'sess-1000'}),
            transcript = Neo.create(Transcript, {
                agentId: 'seat-1000',
                dir    : path.join(tempDir, 'seat-1000', 'transcripts'),
                seat
            }),
            fleet      = await startTestFleetServer({
                agentsRoot         : tempDir,
                authorizeSeatStream: () => true,
                authMiddleware(req, _res, next) {
                    req.auth = {authProvider: 'github', providerUserId: '101', providerUsername: 'alice', source: 'github-pat', userId: 'alice'};
                    next()
                },
                hubOptions: {coalesceMs: 10}
            });

        try {
            fleet.hub.attachSeat('seat-1000', {seat, transcript});

            // Stream reader that drains frames without accumulating them in test memory so we measure service growth.
            let turnEndsSeen = 0,
                lastSeqSeen  = 0,
                buffer       = '';

            const client = await new Promise((resolve, reject) => {
                const req = http.request(`${fleet.baseUrl}/fleet/seats/seat-1000/stream?after=0`, res => {
                    res.setEncoding('utf8');
                    res.on('data', chunk => {
                        buffer += chunk;
                        const parsed = parseSseBuffer(buffer);
                        buffer = parsed.rest;

                        for (const frame of parsed.frames) {
                            if (frame.event !== 'entries' || !frame.data) continue;
                            const payload = JSON.parse(frame.data);

                            for (const entry of payload.entries ?? []) {
                                lastSeqSeen = entry.seq;
                                if (entry.kind === 'turn_end') turnEndsSeen++
                            }
                        }
                    });
                    resolve({req, res})
                });

                req.on('error', reject);
                req.end()
            });

            // Warm up 20 turns so JIT and steady-state structures settle before sampling baseline heap.
            for (let t = 1; t <= 20; t++) {
                seat.fire('turnStart', {content: `warm-${t}`, sessionId: 'sess-1000'});
                seat.fire('update', {replay: false, seat, seq: t, sessionId: 'sess-1000', update: {content: {text: `reply-${t}`, type: 'text'}, sessionUpdate: 'agent_message_chunk'}});
                seat.fire('turnEnd', {sessionId: 'sess-1000', stopReason: 'end_turn'})
            }

            await expect.poll(() => turnEndsSeen, {timeout: 5000}).toBe(20);

            // Trigger full V8 GC so heapUsed reflects retained service memory rather than uncollected nursery garbage
            // when Playwright runs without CLI --expose-gc (as in hosted Linux CI).
            const collectGarbage = (() => {
                if (typeof globalThis.gc === 'function') return globalThis.gc;
                v8.setFlagsFromString('--expose_gc');
                return vm.runInNewContext('gc')
            })();

            collectGarbage();
            collectGarbage();
            const baselineHeap = process.memoryUsage().heapUsed;

            for (let t = 1; t <= 1000; t++) {
                seat.fire('turnStart', {content: `prompt-${t}`, sessionId: 'sess-1000'});
                seat.fire('update', {
                    replay   : false,
                    seat,
                    seq      : t * 2,
                    sessionId: 'sess-1000',
                    update   : {content: {text: `part-a-${t} `, type: 'text'}, sessionUpdate: 'agent_message_chunk'}
                });
                seat.fire('update', {
                    replay   : false,
                    seat,
                    seq      : t * 2 + 1,
                    sessionId: 'sess-1000',
                    update   : {content: {text: `part-b-${t}`, type: 'text'}, sessionUpdate: 'agent_message_chunk'}
                });
                seat.fire('turnEnd', {sessionId: 'sess-1000', stopReason: 'end_turn'});

                if (t % 20 === 0) {
                    // Yield to the I/O poll phase so the in-process loopback reader drains its TCP socket.
                    await new Promise(resolve => setTimeout(resolve, 0))
                }
            }

            await expect.poll(() => turnEndsSeen, {timeout: 15_000}).toBe(1020);

            collectGarbage();
            collectGarbage();
            const
                afterHeap   = process.memoryUsage().heapUsed,
                growthBytes = Math.max(0, afterHeap - baselineHeap);

            expect(lastSeqSeen).toBe(3060);
            expect(fleet.hub.getStats()).toEqual({activeStreams: 1, attachedSeats: 1, viewers: 1});
            expect(growthBytes, `1,000-turn memory growth was ${(growthBytes / (1024 * 1024)).toFixed(2)} MB (limit 20 MB)`).toBeLessThan(20 * 1024 * 1024);

            client.req.destroy()
        } finally {
            await fleet.close();
            transcript.destroy();
            seat.destroy()
        }
    });

    test('session rotation preserves session-scoped sequences in one coalescing window, during catch-up, and on reconnect with Last-Event-ID over unchanged ?after=0', async () => {
        const
            dir        = path.join(tempDir, 'seat-rot', 'transcripts'),
            seat       = Neo.create(SeatStreamMockSeat, {sessionId: 'session-a'}),
            transcript = Neo.create(Transcript, {agentId: 'seat-rot', dir, seat}),
            fleet      = await startTestFleetServer({
                agentsRoot         : tempDir,
                authorizeSeatStream: () => true,
                authMiddleware(req, _res, next) {
                    req.auth = {authProvider: 'github', providerUserId: '101', providerUsername: 'alice', source: 'github-pat', userId: 'alice'};
                    next()
                },
                hubOptions: {coalesceMs: 50}
            });

        try {
            fleet.hub.attachSeat('seat-rot', {seat, transcript});

            // 1. Live rotation inside one coalescing window: A1, A2 -> open B -> B1, B2, B3 delivers all five
            const liveClient = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-rot/stream?after=0`);

            await expect.poll(() => liveClient.frames.some(frame => frame.event === 'ready')).toBe(true);

            transcript.openSession('session-a');
            transcript.writeEntry({kind: 'message', role: 'agent', text: 'A1'});
            transcript.writeEntry({kind: 'message', role: 'agent', text: 'A2'});
            transcript.openSession('session-b');
            transcript.writeEntry({kind: 'message', role: 'agent', text: 'B1'});
            transcript.writeEntry({kind: 'message', role: 'agent', text: 'B2'});
            transcript.writeEntry({kind: 'message', role: 'agent', text: 'B3'});

            await expect.poll(() =>
                liveClient.frames
                    .filter(frame => frame.event === 'entries')
                    .flatMap(frame => frame.json?.entries ?? [])
                    .map(entry => `${entry.sessionId}:${entry.seq}:${entry.text}`)
            ).toEqual([
                'session-a:1:A1',
                'session-a:2:A2',
                'session-b:1:B1',
                'session-b:2:B2',
                'session-b:3:B3'
            ]);

            const lastDeliveredId = liveClient.frames.filter(frame => frame.event === 'entries').at(-1)?.id;

            expect(lastDeliveredId).toBe('session-b:3');
            liveClient.close();
            await expect.poll(() => fleet.hub.getStats().activeStreams).toBe(0);

            // 2. Reconnect on unchanged ?after=0 URL with Last-Event-ID resumes strictly once without duplicating B1..B3
            transcript.writeEntry({kind: 'message', role: 'agent', text: 'B4'});

            const resumeClient = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-rot/stream?after=0`, {
                'Last-Event-ID': lastDeliveredId
            });

            await expect.poll(() =>
                resumeClient.frames
                    .filter(frame => frame.event === 'entries')
                    .flatMap(frame => frame.json?.entries ?? [])
                    .map(entry => `${entry.sessionId}:${entry.seq}:${entry.text}`)
            ).toEqual(['session-b:4:B4']);
            resumeClient.close();
            await expect.poll(() => fleet.hub.getStats().activeStreams).toBe(0);

            // 3. Reconnect with an older session cursor (session-a:1) after A2 committed and seat rotated to session-b
            const oldCursorClient = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-rot/stream?after=0`, {
                'Last-Event-ID': 'session-a:1'
            });

            await expect.poll(() =>
                oldCursorClient.frames
                    .filter(frame => frame.event === 'entries')
                    .flatMap(frame => frame.json?.entries ?? [])
                    .map(entry => `${entry.sessionId}:${entry.seq}:${entry.text}`)
            ).toEqual([
                'session-a:2:A2',
                'session-b:1:B1',
                'session-b:2:B2',
                'session-b:3:B3',
                'session-b:4:B4'
            ]);
            oldCursorClient.close();
            await expect.poll(() => fleet.hub.getStats().activeStreams).toBe(0);

            // 4. Rotation during async catch-up: rotate to session-c immediately after openStream handshake
            const catchupRotClient = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-rot/stream?after=0`);

            transcript.openSession('session-c');
            transcript.writeEntry({kind: 'message', role: 'agent', text: 'C1'});
            transcript.writeEntry({kind: 'message', role: 'agent', text: 'C2'});

            await expect.poll(() =>
                catchupRotClient.frames
                    .filter(frame => frame.event === 'entries')
                    .flatMap(frame => frame.json?.entries ?? [])
                    .map(entry => `${entry.sessionId}:${entry.seq}:${entry.text}`)
            ).toEqual([
                'session-b:1:B1',
                'session-b:2:B2',
                'session-b:3:B3',
                'session-b:4:B4',
                'session-c:1:C1',
                'session-c:2:C2'
            ]);
            catchupRotClient.close()
        } finally {
            await fleet.close();
            transcript.destroy();
            seat.destroy()
        }
    });

    test('catch-up splits large storage pages by encoded wire size so healthy readers deliver from zero without false gaps', async () => {
        const
            dir        = path.join(tempDir, 'example', 'transcripts'),
            seat       = Neo.create(SeatStreamMockSeat, {sessionId: 'c'}),
            transcript = Neo.create(Transcript, {
                agentId       : 'example',
                dir,
                maxEntryBytes : 64 * 1024,
                resultMaxBytes: 64 * 1024,
                seat
            }),
            fleet      = await startTestFleetServer({
                agentsRoot         : tempDir,
                authorizeSeatStream: () => true,
                authMiddleware(req, _res, next) {
                    req.auth = {authProvider: 'github', providerUserId: '101', providerUsername: 'alice', source: 'github-pat', userId: 'alice'};
                    next()
                },
                hubOptions: {coalesceMs: 10, maxBufferBytes: 256 * 1024}
            });

        try {
            transcript.openSession('c');
            for (let i = 1; i <= 5; i++) {
                transcript.writeEntry({kind: 'message', role: 'agent', text: `row-${i}-` + 'x'.repeat(52_000)})
            }
            transcript.writeEntry({kind: 'message', role: 'agent', text: 'row-6-' + 'y'.repeat(1_300)});

            fleet.hub.attachSeat('example', {seat, transcript});

            const client = await openSseClient(`${fleet.baseUrl}/fleet/seats/example/stream?after=0`);

            await expect.poll(() =>
                client.frames
                    .filter(frame => frame.event === 'entries')
                    .flatMap(frame => frame.json?.entries ?? [])
                    .map(entry => entry.seq)
            ).toEqual([1, 2, 3, 4, 5, 6]);

            expect(client.frames.filter(frame => frame.event === 'gap')).toEqual([]);
            // Large 262 KB storage page was split into multiple wire-bounded frames
            const entryFrames = client.frames.filter(frame => frame.event === 'entries');

            expect(entryFrames.length).toBeGreaterThanOrEqual(2);
            client.close()
        } finally {
            await fleet.close();
            transcript.destroy();
            seat.destroy()
        }
    });

    test('mid-turn join reconciles pending openTools and openPlan from getOpenSnapshot with later updates and durable commits winning', async () => {
        const
            dir        = path.join(tempDir, 'seat-join', 'transcripts'),
            seat       = Neo.create(SeatStreamMockSeat, {sessionId: 'sess-join'}),
            transcript = Neo.create(Transcript, {agentId: 'seat-join', dir, seat}),
            fleet      = await startTestFleetServer({
                agentsRoot         : tempDir,
                authorizeSeatStream: () => true,
                authMiddleware(req, _res, next) {
                    req.auth = {authProvider: 'github', providerUserId: '101', providerUsername: 'alice', source: 'github-pat', userId: 'alice'};
                    next()
                },
                hubOptions: {coalesceMs: 20}
            });

        try {
            fleet.hub.attachSeat('seat-join', {seat, transcript});

            seat.fire('turnStart', {content: 'run tool and plan', sessionId: 'sess-join'});
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 1,
                sessionId: 'sess-join',
                update   : {
                    kind         : 'execute',
                    sessionUpdate: 'tool_call',
                    status       : 'in_progress',
                    title        : 'Run unit tests',
                    toolCallId   : 'tc-1'
                }
            });
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 2,
                sessionId: 'sess-join',
                update   : {
                    entries      : [{content: 'Step 1', priority: 'high', status: 'in_progress'}],
                    sessionUpdate: 'plan'
                }
            });

            // Verify both are open in snapshot before the reader connects
            const snap = transcript.getOpenSnapshot();

            expect(snap.openTools.map(t => t.toolCallId)).toEqual(['tc-1']);
            expect(snap.openPlan?.entries).toHaveLength(1);

            const client = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-join/stream?after=0`);

            await expect.poll(() => ({
                plan: client.frames.filter(frame => frame.event === 'plan').map(frame => frame.json?.entries?.[0]?.status),
                tool: client.frames.filter(frame => frame.event === 'tool').map(frame => frame.json?.tool?.status)
            })).toEqual({
                plan: ['in_progress'],
                tool: ['in_progress']
            });

            // Later live progress update and durable commit win cleanly
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 3,
                sessionId: 'sess-join',
                update   : {
                    entries      : [{content: 'Step 1', priority: 'high', status: 'completed'}],
                    sessionUpdate: 'plan'
                }
            });
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 4,
                sessionId: 'sess-join',
                update   : {
                    sessionUpdate: 'tool_call_update',
                    status       : 'completed',
                    toolCallId   : 'tc-1'
                }
            });
            seat.fire('turnEnd', {sessionId: 'sess-join', stopReason: 'end_turn'});

            await expect.poll(() =>
                client.frames
                    .filter(frame => frame.event === 'entries')
                    .flatMap(frame => frame.json?.entries ?? [])
                    .map(entry => entry.kind)
            ).toEqual(['message', 'plan', 'tool_call', 'turn_end']);

            const committedEntries = client.frames
                .filter(frame => frame.event === 'entries')
                .flatMap(frame => frame.json?.entries ?? []);

            expect(committedEntries.find(entry => entry.kind === 'tool_call')?.status).toBe('completed');
            expect(committedEntries.find(entry => entry.kind === 'plan')?.entries?.[0]?.status).toBe('completed');

            // Verify race-suppression: if a tool/plan updates or commits while disk catch-up is still
            // in flight, runCatchup skips the stale openSnapshot item so the newer update/commit wins.
            seat.fire('turnStart', {content: 'race turn', sessionId: 'sess-join'});
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 5,
                sessionId: 'sess-join',
                update   : {
                    kind         : 'execute',
                    sessionUpdate: 'tool_call',
                    status       : 'in_progress',
                    title        : 'Build',
                    toolCallId   : 'tc-race'
                }
            });
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 6,
                sessionId: 'sess-join',
                update   : {
                    entries      : [{content: 'Build step', priority: 'high', status: 'in_progress'}],
                    sessionUpdate: 'plan'
                }
            });

            const raceRes  = new BackpressureResponse({pauseOnWrite: false});
            const raceOpen = fleet.hub.openStream({
                after    : 0,
                res      : raceRes,
                seatId   : 'seat-join',
                viewerKey: 'viewer-race'
            });

            expect(raceOpen.accepted).toBe(true);

            // Commit progress + completion + turnEnd synchronously before runCatchup's microtask executes:
            // disk catch-up delivers the durable completion & turn_end, and queued earlier progress MUST NOT
            // emit afterward to undo completion.
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 7,
                sessionId: 'sess-join',
                update   : {
                    sessionUpdate: 'tool_call_update',
                    status       : 'in_progress',
                    title        : 'half',
                    toolCallId   : 'tc-race'
                }
            });
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 8,
                sessionId: 'sess-join',
                update   : {
                    sessionUpdate: 'tool_call_update',
                    status       : 'completed',
                    toolCallId   : 'tc-race'
                }
            });
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 9,
                sessionId: 'sess-join',
                update   : {
                    entries      : [{content: 'Build step', priority: 'high', status: 'completed'}],
                    sessionUpdate: 'plan'
                }
            });
            seat.fire('turnEnd', {sessionId: 'sess-join', stopReason: 'end_turn'});

            await new Promise(resolve => setTimeout(resolve, 60));
            raceOpen.stream.flushCoalesced();

            const raceFrames = parseSseBuffer(raceRes.chunks.join('')).frames;

            // Both the stale snapshot AND the queued in_progress(title='half') update were suppressed
            // because tc-race and the plan committed durably during disk catch-up.
            expect(raceFrames.filter(f => f.event === 'tool')).toEqual([]);
            expect(raceFrames.filter(f => f.event === 'plan')).toEqual([]);

            const raceCommitted = raceFrames
                .filter(f => f.event === 'entries')
                .flatMap(f => JSON.parse(f.data).entries);

            expect(raceCommitted.find(e => e.kind === 'tool_call' && e.toolCallId === 'tc-race')?.status).toBe('completed');
            expect(raceCommitted.at(-1)?.kind).toBe('turn_end');

            // Control: when a tool stays in_progress (not committed during catch-up), its newer queued
            // progress update DOES supersede the initial snapshot and emit.
            seat.fire('turnStart', {content: 'still running turn', sessionId: 'sess-join'});
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 10,
                sessionId: 'sess-join',
                update   : {
                    kind         : 'execute',
                    sessionUpdate: 'tool_call',
                    status       : 'in_progress',
                    title        : 'Start',
                    toolCallId   : 'tc-live'
                }
            });

            const liveRes  = new BackpressureResponse({pauseOnWrite: false}),
                  liveOpen = fleet.hub.openStream({
                      after    : 0,
                      res      : liveRes,
                      seatId   : 'seat-join',
                      viewerKey: 'viewer-live'
                  });

            expect(liveOpen.accepted).toBe(true);

            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 11,
                sessionId: 'sess-join',
                update   : {
                    sessionUpdate: 'tool_call_update',
                    status       : 'in_progress',
                    title        : 'Halfway',
                    toolCallId   : 'tc-live'
                }
            });

            await new Promise(resolve => setTimeout(resolve, 60));
            liveOpen.stream.flushCoalesced();

            const liveToolFrames = parseSseBuffer(liveRes.chunks.join('')).frames.filter(f => f.event === 'tool');

            expect(liveToolFrames.map(f => JSON.parse(f.data).tool?.title)).toEqual(['Halfway']);

            liveOpen.stream.destroy();
            raceOpen.stream.destroy();
            client.close()
        } finally {
            await fleet.close();
            transcript.destroy();
            seat.destroy()
        }
    });

    test('one viewer follows eight agents concurrently with strict per-seat isolation and a 24-stream default viewer cap', async () => {
        const
            seatCount   = 8,
            seats       = [],
            transcripts = [],
            clients     = [],
            fleet       = await startTestFleetServer({
                agentsRoot         : tempDir,
                authorizeSeatStream: () => true,
                authMiddleware(req, _res, next) {
                    req.auth = {authProvider: 'github', providerUserId: '101', providerUsername: 'alice', source: 'github-pat', userId: 'alice'};
                    next()
                },
                hubOptions: {coalesceMs: 10}
            });

        try {
            for (let i = 1; i <= seatCount; i++) {
                const
                    seatId     = `seat-multi-${i}`,
                    sessionId  = `sess-multi-${i}`,
                    seat       = Neo.create(SeatStreamMockSeat, {sessionId}),
                    transcript = Neo.create(Transcript, {
                        agentId: seatId,
                        dir    : path.join(tempDir, seatId, 'transcripts'),
                        seat
                    });

                seats.push(seat);
                transcripts.push(transcript);
                fleet.hub.attachSeat(seatId, {seat, transcript})
            }

            for (let i = 1; i <= seatCount; i++) {
                const client = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-multi-${i}/stream?after=0`);

                expect(client.status).toBe(200);
                clients.push(client)
            }

            await Promise.all(clients.map(client =>
                expect.poll(() => client.frames.some(frame => frame.event === 'ready')).toBe(true)
            ));

            expect(fleet.hub.getStats()).toEqual({
                activeStreams: seatCount,
                attachedSeats: seatCount,
                viewers      : 1
            });

            for (let i = 1; i <= seatCount; i++) {
                const
                    seat      = seats[i - 1],
                    sessionId = `sess-multi-${i}`;

                seat.fire('turnStart', {content: `prompt-seat-${i}`, sessionId});
                seat.fire('update', {
                    replay: false,
                    seat,
                    seq   : 1,
                    sessionId,
                    update: {
                        content      : {text: `chunk-seat-${i}`, type: 'text'},
                        sessionUpdate: 'agent_message_chunk'
                    }
                });
                seat.fire('turnEnd', {sessionId, stopReason: 'end_turn'})
            }

            for (let i = 1; i <= seatCount; i++) {
                const
                    client         = clients[i - 1],
                    expectedSeatId = `seat-multi-${i}`,
                    expectedChunk  = `chunk-seat-${i}`;

                await expect.poll(() =>
                    client.frames
                        .filter(frame => frame.event === 'entries')
                        .flatMap(frame => frame.json?.entries ?? [])
                        .some(entry => entry.kind === 'turn_end')
                , {timeout: 5000}).toBe(true);

                const
                    chunkFrames = client.frames.filter(frame => frame.event === 'chunk'),
                    entryFrames = client.frames.filter(frame => frame.event === 'entries'),
                    chunkText   = chunkFrames.map(frame => frame.json?.text ?? '').join(''),
                    entries     = entryFrames.flatMap(frame => frame.json?.entries ?? []);

                expect(chunkText).toBe(expectedChunk);
                expect(chunkFrames.every(frame => frame.json?.seatId === expectedSeatId)).toBe(true);
                expect(entryFrames.every(frame => frame.json?.seatId === expectedSeatId)).toBe(true);
                expect(entries.filter(entry => entry.kind === 'message').map(entry => entry.text)).toEqual([
                    `prompt-seat-${i}`,
                    expectedChunk
                ])
            }

            // Default viewer cap allows 24 concurrent streams and refuses the 25th with 429.
            const capHub = Neo.create(SeatStreamHub, {agentsRoot: tempDir, coalesceMs: 10});

            try {
                for (let i = 1; i <= 24; i++) {
                    const opened = capHub.openStream({
                        after    : 0,
                        res      : new BackpressureResponse({pauseOnWrite: false}),
                        seatId   : `cap-seat-${i}`,
                        viewerKey: '@alice'
                    });

                    expect(opened.accepted).toBe(true)
                }

                expect(capHub.getStats().activeStreams).toBe(24);

                const overCap = capHub.openStream({
                    after    : 0,
                    res      : new BackpressureResponse({pauseOnWrite: false}),
                    seatId   : 'cap-seat-25',
                    viewerKey: '@alice'
                });

                expect(overCap).toMatchObject({accepted: false, code: 'viewer-cap', status: 429})
            } finally {
                capHub.destroy()
            }
        } finally {
            for (const client of clients) {
                client.close()
            }
            await Promise.all(clients.map(client => client.ended));
            await expect.poll(() => fleet.hub.getStats().activeStreams).toBe(0);
            await fleet.close();
            for (const transcript of transcripts) transcript.destroy();
            for (const seat of seats) seat.destroy()
        }
    });

    test('two concurrent streams of one viewer on one agent both receive every chunk and entry, and closing one keeps the other live', async () => {
        const
            seat       = Neo.create(SeatStreamMockSeat, {sessionId: 'sess-dual'}),
            transcript = Neo.create(Transcript, {
                agentId: 'seat-dual',
                dir    : path.join(tempDir, 'seat-dual', 'transcripts'),
                seat
            }),
            fleet      = await startTestFleetServer({
                agentsRoot         : tempDir,
                authorizeSeatStream: () => true,
                authMiddleware(req, _res, next) {
                    req.auth = {authProvider: 'github', providerUserId: '101', providerUsername: 'alice', source: 'github-pat', userId: 'alice'};
                    next()
                },
                hubOptions: {coalesceMs: 10}
            });

        let first  = null,
            second = null;

        try {
            fleet.hub.attachSeat('seat-dual', {seat, transcript});

            first  = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-dual/stream?after=0`);
            second = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-dual/stream?after=0`);

            expect([first.status, second.status]).toEqual([200, 200]);
            await expect.poll(() => first.frames.some(frame => frame.event === 'ready')).toBe(true);
            await expect.poll(() => second.frames.some(frame => frame.event === 'ready')).toBe(true);
            expect(fleet.hub.getStats()).toEqual({activeStreams: 2, attachedSeats: 1, viewers: 1});

            // Turn 1: both windows receive every chunk and every committed entry.
            seat.fire('turnStart', {content: 'first question', sessionId: 'sess-dual'});
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 1,
                sessionId: 'sess-dual',
                update   : {content: {text: 'hello ', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
            });
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 2,
                sessionId: 'sess-dual',
                update   : {content: {text: 'world', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
            });
            seat.fire('turnEnd', {sessionId: 'sess-dual', stopReason: 'end_turn'});

            const readEntries = client => client.frames
                .filter(frame => frame.event === 'entries')
                .flatMap(frame => frame.json?.entries ?? []);
            const readChunks = client => client.frames
                .filter(frame => frame.event === 'chunk')
                .map(frame => frame.json?.text ?? '')
                .join('');

            await expect.poll(() => readEntries(first).filter(e => e.kind === 'turn_end').length).toBe(1);
            await expect.poll(() => readEntries(second).filter(e => e.kind === 'turn_end').length).toBe(1);

            expect(readChunks(first)).toBe('hello world');
            expect(readChunks(second)).toBe('hello world');
            expect(readEntries(first).map(e => `${e.seq}:${e.kind}:${e.text ?? ''}`)).toEqual(
                readEntries(second).map(e => `${e.seq}:${e.kind}:${e.text ?? ''}`)
            );

            // Closing stream 1 frees its slot while stream 2 stays open and continues receiving live events.
            const firstCountAtClose = first.frames.length;

            first.close();
            await first.ended;
            await expect.poll(() => fleet.hub.getStats()).toEqual({activeStreams: 1, attachedSeats: 1, viewers: 1});

            seat.fire('turnStart', {content: 'second question', sessionId: 'sess-dual'});
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 3,
                sessionId: 'sess-dual',
                update   : {content: {text: 'still ', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
            });
            seat.fire('update', {
                replay   : false,
                seat,
                seq      : 4,
                sessionId: 'sess-dual',
                update   : {content: {text: 'live', type: 'text'}, sessionUpdate: 'agent_message_chunk'}
            });
            seat.fire('turnEnd', {sessionId: 'sess-dual', stopReason: 'end_turn'});

            await expect.poll(() => readEntries(second).filter(e => e.kind === 'turn_end').length).toBe(2);
            expect(readChunks(second)).toBe('hello worldstill live');
            expect(readEntries(second).filter(e => e.kind === 'message').map(e => e.text)).toEqual([
                'first question',
                'hello world',
                'second question',
                'still live'
            ]);
            expect(first.frames.length).toBe(firstCountAtClose);
            expect(second.frames.some(frame => frame.event === 'replaced')).toBe(false)
        } finally {
            first?.close();
            second?.close();
            await Promise.all([first?.ended, second?.ended].filter(Boolean));
            await expect.poll(() => fleet.hub.getStats().activeStreams).toBe(0);
            await fleet.close();
            transcript.destroy();
            seat.destroy()
        }
    });

    test('opening a fifth stream of the same viewer on one agent evicts the oldest stream with a terminal replaced event', async () => {
        const
            seat       = Neo.create(SeatStreamMockSeat, {sessionId: 'sess-cap'}),
            transcript = Neo.create(Transcript, {
                agentId: 'seat-cap',
                dir    : path.join(tempDir, 'seat-cap', 'transcripts'),
                seat
            }),
            fleet      = await startTestFleetServer({
                agentsRoot         : tempDir,
                authorizeSeatStream: () => true,
                authMiddleware(req, _res, next) {
                    req.auth = {authProvider: 'github', providerUserId: '101', providerUsername: 'alice', source: 'github-pat', userId: 'alice'};
                    next()
                },
                hubOptions: {coalesceMs: 10}
            });

        const opened = [];

        try {
            fleet.hub.attachSeat('seat-cap', {seat, transcript});
            transcript.openSession('sess-cap');

            for (let i = 0; i < 4; i++) {
                const client = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-cap/stream?after=0`);

                expect(client.status).toBe(200);
                opened.push(client)
            }

            await Promise.all(opened.map(client =>
                expect.poll(() => client.frames.some(frame => frame.event === 'ready')).toBe(true)
            ));
            expect(fleet.hub.getStats()).toEqual({activeStreams: 4, attachedSeats: 1, viewers: 1});

            transcript.writeEntry({kind: 'message', role: 'agent', text: 'before-fifth'});

            await Promise.all(opened.map(client =>
                expect.poll(() =>
                    client.frames
                        .filter(frame => frame.event === 'entries')
                        .flatMap(frame => frame.json?.entries ?? [])
                        .map(entry => entry.text)
                ).toEqual(['before-fifth'])
            ));

            // 5th stream evicts the oldest (index 0) after delivering `event: replaced`.
            const fifth = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-cap/stream?after=0`);

            expect(fifth.status).toBe(200);
            opened.push(fifth);

            await opened[0].ended;
            await expect.poll(() => fifth.frames.some(frame => frame.event === 'ready')).toBe(true);
            expect(fleet.hub.getStats()).toEqual({activeStreams: 4, attachedSeats: 1, viewers: 1});

            const oldestLastFrame = opened[0].frames.at(-1);

            expect(oldestLastFrame).toMatchObject({
                event: 'replaced',
                json : {replaced: true, seatId: 'seat-cap', sessionId: 'sess-cap'}
            });

            const evictedFrameCount = opened[0].frames.length;

            // Live activity reaches streams 2..5 only; evicted stream 1 receives nothing after `replaced`.
            transcript.writeEntry({kind: 'message', role: 'agent', text: 'after-fifth'});

            for (const survivor of opened.slice(1)) {
                await expect.poll(() =>
                    survivor.frames
                        .filter(frame => frame.event === 'entries')
                        .flatMap(frame => frame.json?.entries ?? [])
                        .map(entry => entry.text)
                ).toContain('after-fifth');
                expect(survivor.frames.some(frame => frame.event === 'replaced')).toBe(false)
            }

            expect(opened[0].frames.length).toBe(evictedFrameCount);

            // Opening a 6th stream evicts the new oldest (index 1) with `event: replaced`.
            const sixth = await openSseClient(`${fleet.baseUrl}/fleet/seats/seat-cap/stream?after=0`);

            expect(sixth.status).toBe(200);
            opened.push(sixth);

            await opened[1].ended;
            expect(opened[1].frames.at(-1)).toMatchObject({
                event: 'replaced',
                json : {replaced: true, seatId: 'seat-cap', sessionId: 'sess-cap'}
            });
            expect(fleet.hub.getStats()).toEqual({activeStreams: 4, attachedSeats: 1, viewers: 1})
        } finally {
            for (const client of opened) {
                client.close()
            }
            await Promise.all(opened.map(client => client.ended));
            await expect.poll(() => fleet.hub.getStats().activeStreams).toBe(0);
            await fleet.close();
            transcript.destroy();
            seat.destroy()
        }
    });

    test('dead or stalled connections that never close cleanly free their hub slots within the bounded heartbeat and stall window', async () => {
        expect(SeatStreamHub.config.heartbeatMs).toBe(20_000);
        expect(SeatStreamHub.config.stallEvictMs).toBe(5_000);
        expect(SeatStreamHub.config.heartbeatMs + SeatStreamHub.config.stallEvictMs).toBeLessThanOrEqual(30_000);

        const hub = Neo.create(SeatStreamHub, {
            agentsRoot  : tempDir,
            coalesceMs  : 10,
            heartbeatMs : 40,
            stallEvictMs: 80
        });

        try {
            // 1. Underlying socket destroyed silently without emitting `close`: heartbeat tick frees slot.
            const
                silentSocket = Object.assign(new EventEmitter(), {destroyed: false, writableLength: 0}),
                silentRes    = new BackpressureResponse({pauseOnWrite: false, socket: silentSocket}),
                silentOpen   = hub.openStream({after: 0, res: silentRes, seatId: 'seat-silent', viewerKey: '@alice'});

            expect(silentOpen.accepted).toBe(true);
            expect(hub.getStats().activeStreams).toBe(1);

            await new Promise(resolve => setImmediate(resolve));
            silentSocket.destroyed = true;

            await expect.poll(() => hub.getStats().activeStreams, {timeout: 2000}).toBe(0);
            expect(silentOpen.stream.isDestroyed).toBe(true);

            // 2. Async EPIPE error on heartbeat write without prior `close`: error callback frees slot.
            let writeCalls = 0;

            const
                epipeRes  = new BackpressureResponse({
                    onWrite(_chunk, callback) {
                        writeCalls++;
                        if (writeCalls > 2) {
                            setImmediate(() => callback?.(Object.assign(new Error('write EPIPE'), {code: 'EPIPE'})))
                        }
                        return true
                    },
                    pauseOnWrite: false
                }),
                epipeOpen = hub.openStream({after: 0, res: epipeRes, seatId: 'seat-epipe', viewerKey: '@alice'});

            expect(epipeOpen.accepted).toBe(true);
            expect(hub.getStats().activeStreams).toBe(1);

            await expect.poll(() => hub.getStats().activeStreams, {timeout: 2000}).toBe(0);
            expect(epipeOpen.stream.isDestroyed).toBe(true);

            // 3. Quiet paused/stalled reader that never drains (far below maxBufferBytes): drain watchdog frees slot.
            let stallWrites = 0;

            const
                stalledRes  = new BackpressureResponse({
                    onWrite() {
                        stallWrites++;
                        // Accept handshake (`retry` + `ready`), then pause on the quiet heartbeat without ever emitting `drain`.
                        return stallWrites <= 2
                    },
                    pauseOnWrite: false
                }),
                stalledOpen = hub.openStream({after: 0, res: stalledRes, seatId: 'seat-stalled', viewerKey: '@alice'});

            expect(stalledOpen.accepted).toBe(true);
            expect(hub.getStats().activeStreams).toBe(1);

            await expect.poll(() => hub.getStats().activeStreams, {timeout: 2000}).toBe(0);
            expect(stalledOpen.stream.isDestroyed || stalledOpen.stream.overflowed).toBe(true);
            expect(stalledRes.writableEnded).toBe(true);
            expect(parseSseBuffer(stalledRes.chunks.join('')).frames.some(frame => frame.event === 'gap')).toBe(true)
        } finally {
            hub.destroy()
        }

        // 4. Live HTTP server + raw TCP socket abrupt reset (no graceful close) releases hub slot promptly.
        const fleet = await startTestFleetServer({
            agentsRoot         : tempDir,
            authorizeSeatStream: () => true,
            authMiddleware(req, _res, next) {
                req.auth = {authProvider: 'github', providerUserId: '101', providerUsername: 'alice', source: 'github-pat', userId: 'alice'};
                next()
            },
            hubOptions: {coalesceMs: 10, heartbeatMs: 100, stallEvictMs: 100}
        });

        try {
            const
                target    = new URL(fleet.baseUrl),
                rawSocket = net.createConnection({host: target.hostname, port: Number(target.port)});

            let rawBuf = '';

            rawSocket.on('error', () => {});
            rawSocket.setEncoding('utf8');
            rawSocket.on('data', chunk => { rawBuf += chunk });

            await new Promise((resolve, reject) => {
                rawSocket.once('connect', resolve);
                rawSocket.once('error', reject)
            });

            rawSocket.write(
                `GET /fleet/seats/seat-dead-tcp/stream?after=0 HTTP/1.1\r\nHost: ${target.host}\r\nConnection: keep-alive\r\n\r\n`
            );

            await expect.poll(() => rawBuf.includes('event: ready'), {timeout: 5000}).toBe(true);
            expect(fleet.hub.getStats().activeStreams).toBe(1);

            rawSocket.resetAndDestroy();

            await expect.poll(() => fleet.hub.getStats().activeStreams, {timeout: 5000}).toBe(0)
        } finally {
            await fleet.close()
        }
    });

    test('real devFleetServer serves two concurrent streams for one viewer on one ACP seat and keeps the second live when the first closes', async () => {
        test.setTimeout(120_000);

        const
            viewer                  = '@neo-dev-stream-viewer',
            seatId                  = 'dev-acp-stream',
            agentIdentity           = '@neo-dev-acp-stream',
            subscriptionId          = 'WAKE_SUB:dev-acp-stream',
            signingKey              = 'c'.repeat(64),
            root                    = fs.realpathSync(tempDir),
            fleetDataDir            = path.join(root, 'fleet'),
            agentsRoot              = path.join(fleetDataDir, 'agents'),
            installRoot             = path.join(root, 'acp-agents'),
            manifestPath            = path.join(root, 'wake-manifest.json'),
            [fleetPort, nlPort]     = await Promise.all([allocateEphemeralPort(), allocateEphemeralPort()]),
            bearerToken             = generateLocalBearerToken(),
            {privateKey, publicKey} = crypto.generateKeyPairSync('ed25519'),
            fleetBaseUrl            = `http://127.0.0.1:${fleetPort}`;

        fs.mkdirSync(fleetDataDir, {recursive: true});
        fs.mkdirSync(agentsRoot,   {recursive: true});
        fs.mkdirSync(installRoot,  {recursive: true});

        // Register a private ACP catalog entry and pre-install the offline fake ACP agent fixture.
        fs.writeFileSync(path.join(fleetDataDir, 'acp-registry-private.json'), JSON.stringify({
            agents: [{
                authors     : ['Local Fixture'],
                description : 'Offline ACP agent fixture for live stream tests',
                distribution: {
                    npx: {package: '@local/fake-acp@1.0.0'}
                },
                id     : 'fake-acp',
                license: 'MIT',
                name   : 'Fake ACP Agent',
                version: '1.0.0'
            }]
        }, null, 2));

        const
            versionDir = path.join(installRoot, 'fake-acp', '1.0.0'),
            binPath    = path.join(versionDir, 'run-agent.mjs');

        fs.mkdirSync(versionDir, {recursive: true});
        fs.writeFileSync(binPath, [
            `#!${process.execPath}`,
            `import {spawn} from 'node:child_process';`,
            `const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(AGENT_FIXTURE)}, ...process.argv.slice(2)], {stdio: 'inherit'});`,
            `child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 0); });`,
            `process.on('SIGTERM', () => child.kill('SIGTERM'));`,
            ''
        ].join('\n'), {mode: 0o755});
        fs.writeFileSync(path.join(versionDir, 'install.json'), JSON.stringify({
            args            : [],
            checksumAgreed  : false,
            checksumProvided: false,
            cmdRelative     : 'run-agent.mjs',
            env             : {},
            id              : 'fake-acp',
            installedAt     : '2026-12-28T00:00:00.000Z',
            method          : 'binary',
            schemaVersion   : 1,
            scriptsAllowed  : false,
            sha256          : null,
            skippedScripts  : [],
            source          : 'https://example.test/fake-acp-1.0.0.tar.gz',
            target          : null,
            version         : '1.0.0'
        }, null, 2));

        const builtManifest = buildWakeReceiverManifest({
            callerIdentity: agentIdentity,
            subscriptions : [{
                id                   : subscriptionId,
                status               : 'active',
                agentIdentity,
                trigger              : 'SENT_TO_ME',
                harnessTarget        : 'a2a-webhook',
                harnessTargetMetadata: {
                    adapter: 'acp-session',
                    hostUrl: `${fleetBaseUrl}/wake/acp`,
                    seatId,
                    signingKey,
                    url    : 'http://127.0.0.1:18790/wake'
                }
            }]
        });

        await writeValidatedManifest({manifest: builtManifest.manifest, targetPath: manifestPath});
        const loadedManifest = await loadWakeReceiverManifest(manifestPath, {logger});
        const wakeRoute      = loadedManifest.routes[subscriptionId];

        seedSeatCheckout({managedRoot: agentsRoot, agentId: seatId, repoSlug: 'stream/seat'});

        const
            baseEnv = {PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), LANG: 'C.UTF-8'},
            env     = {
                ...baseEnv,
                UNIT_TEST_MODE            : '1',
                NEO_AI_DEPLOYMENT_MODE    : 'local',
                NEO_PLANE_DATA_ROOT       : path.join(root, 'plane'),
                NEO_AI_DB_PATH            : path.join(root, 'sqlite', 'memory-core-graph.sqlite'),
                NEO_MEMORY_DB_PATH_TEST   : path.join(root, 'sqlite', 'memory-core-graph.sqlite'),
                NEO_AI_ORCHESTRATOR_DIR   : path.join(root, 'orchestrator'),
                NEO_BACKUP_PATH           : path.join(root, 'backups'),
                NEO_CHROMA_DATA_DIR_TEST  : path.join(root, 'chroma'),
                NEO_REM_RUN_STATE_DIR     : path.join(root, 'rem-runs'),
                NEO_FLEET_DATA_DIR        : fleetDataDir,
                NEO_FLEET_AGENTS_ROOT     : agentsRoot,
                NEO_FLEET_ACP_INSTALL_ROOT: installRoot,
                NEO_WAKE_RECEIVER_MANIFEST: manifestPath,
                NEO_FLEET_PORT            : String(fleetPort),
                NEO_FLEET_BEARER          : bearerToken,
                NEO_FLEET_PLANE_BASE      : '',
                NEO_FLEET_PLANE_BEARER    : '',
                NEO_FLEET_SIGNING_KEY     : privateKey.export({type: 'pkcs8', format: 'pem'}),
                NEO_AGENT_IDENTITY        : viewer,
                NEO_NL_PORT               : String(nlPort),
                ...(process.env.NEO_CHROMA_PORT_TEST ? {NEO_CHROMA_PORT_TEST: process.env.NEO_CHROMA_PORT_TEST} : {})
            };

        const seeded = spawnSync(process.execPath, ['--input-type=module', '-e', [
            "import Neo from 'neo.mjs/src/Neo.mjs';",
            "import * as core from 'neo.mjs/src/core/_export.mjs';",
            "import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';",
            "import {seedAgentIdentities} from './ai/scripts/setup/seedAgentIdentities.mjs';",
            `const seeded = await seedAgentIdentities({identities: [{id: ${JSON.stringify(viewer)}, name: 'Stream Viewer', type: 'AgentIdentity', description: 'Dev fleet stream viewer', properties: {accountType: 'agent', displayName: 'Stream Viewer', githubLogin: ${JSON.stringify(viewer)}}}], log: () => {}});`,
            "process.stdout.write(JSON.stringify({seeded}), () => process.exit(0));"
        ].join('\n')], {cwd: BRAIN_ROOT, env, encoding: 'utf8', timeout: 60_000});

        expect(seeded.status, seeded.stderr).toBe(0);

        const
            bridge   = spawn(process.execPath, [path.join(BRAIN_ROOT, 'ai/mcp/server/neural-link/run-bridge.mjs')], {
                cwd  : BRAIN_ROOT,
                stdio: ['ignore', 'ignore', 'ignore'],
                env  : {
                    ...baseEnv,
                    UNIT_TEST_MODE             : '1',
                    NEO_NL_PORT                : String(nlPort),
                    NEO_FLEET_BRIDGE_PUBLIC_KEY: publicKey.export({type: 'spki', format: 'pem'})
                }
            }),
            fleetLog = [],
            fleetProc = spawn(process.execPath, [path.join(BRAIN_ROOT, 'ai/services/fleet/devFleetServer.mjs')], {
                cwd  : BRAIN_ROOT,
                env,
                stdio: ['ignore', 'pipe', 'pipe']
            });

        fleetProc.stdout.on('data', chunk => fleetLog.push(String(chunk)));
        fleetProc.stderr.on('data', chunk => fleetLog.push(String(chunk)));

        const authHeaders = {Authorization: `Bearer ${bearerToken}`};
        const callFleet   = async (method, params) => {
            const res = await fetch(`${fleetBaseUrl}/fleet`, {
                body   : JSON.stringify(createFleetWireRequest(method, params)),
                headers: {...authHeaders, 'content-type': 'application/json'},
                method : 'POST'
            });

            expect(res.status, fleetLog.join('').slice(-3000)).toBe(200);
            return res.json()
        };

        const sendSignedPrompt = async (index, digest) => {
            const record = {
                digest,
                envelope: {
                    agentIdentity,
                    emittedAt    : new Date().toISOString(),
                    eventId      : `dev-stream-event-${index}`,
                    eventType    : 'wake/digest',
                    payload      : {sourceEventIds: [`MESSAGE:dev-${index}`], totalEvents: 1},
                    schemaVersion: '1.0',
                    subscriptionId
                },
                recordKey     : `dev-delivery-${index}`,
                route         : wakeRoute,
                sourceEventIds: [`MESSAGE:dev-${index}`],
                subscriptionId
            };
            const deps = {
                log        : {error() {}, log() {}, warn() {}},
                signPayload: rawBody => signWakePayload(rawBody, wakeRoute.signingKey)
            };

            let outcome = await dispatchLocalWake(record, deps);

            if (outcome?.outcome === 'deferred') {
                await expect.poll(async () => {
                    outcome = await dispatchLocalWake(record, deps);
                    return outcome
                }, {timeout: 10_000}).toBe('delivered')
            }

            expect(outcome).toBe('delivered')
        };

        let stream1 = null,
            stream2 = null;

        try {
            await expect.poll(() => fleetLog.join(''), {
                message: () => fleetLog.join('').slice(-4000),
                timeout: 60_000
            }).toContain('[fleet] authenticated app<->fleet transport listening');

            const defined = await callFleet('defineAgent', {
                acpAgent      : 'fake-acp',
                acpVersion    : '1.0.0',
                credential    : 'ghp_dev_stream_fixture',
                gitEmail      : 'dev-acp-stream@example.invalid',
                gitName       : 'Dev ACP Stream',
                githubUsername: 'neo-dev-acp-stream',
                harnessType   : 'acp',
                id            : seatId,
                launchOwner   : 'fleet',
                mcpServers    : {'github-workflow': false, 'knowledge-base': false, 'memory-core': false, 'neural-link': false}
            });

            expect(defined.state, JSON.stringify(defined)).toBe('ok');

            const repoSet = await callFleet('setRepo', {
                cloneUrl: 'https://example.invalid/stream/seat.git',
                id      : seatId,
                repoSlug: 'stream/seat'
            });

            expect(repoSet.state, JSON.stringify(repoSet)).toBe('ok');

            const started = await callFleet('startAgent', seatId);

            expect(started.state, JSON.stringify(started)).toBe('ok');
            expect(started.result?.running, JSON.stringify(started)).toBe(true);

            stream1 = await openSseClient(`${fleetBaseUrl}/fleet/seats/${seatId}/stream?after=0`, authHeaders);
            stream2 = await openSseClient(`${fleetBaseUrl}/fleet/seats/${seatId}/stream?after=0`, authHeaders);

            expect([stream1.status, stream2.status]).toEqual([200, 200]);
            await expect.poll(() => stream1.frames.some(frame => frame.event === 'ready')).toBe(true);
            await expect.poll(() => stream2.frames.some(frame => frame.event === 'ready')).toBe(true);

            const entriesOf = client => client.frames
                .filter(frame => frame.event === 'entries')
                .flatMap(frame => frame.json?.entries ?? []);
            const chunksOf = client => client.frames
                .filter(frame => frame.event === 'chunk')
                .map(frame => frame.json?.text ?? '')
                .join('');

            // First live turn: both concurrent streams receive every live chunk and every committed entry.
            await sendSignedPrompt(1, 'say alpha-beta');

            await expect.poll(() => entriesOf(stream1).filter(e => e.kind === 'turn_end').length, {timeout: 10_000}).toBe(1);
            await expect.poll(() => entriesOf(stream2).filter(e => e.kind === 'turn_end').length, {timeout: 10_000}).toBe(1);

            expect(chunksOf(stream1)).toBe('alpha-beta');
            expect(chunksOf(stream2)).toBe('alpha-beta');
            expect(entriesOf(stream1).map(e => `${e.seq}:${e.kind}:${e.text ?? ''}`)).toEqual(
                entriesOf(stream2).map(e => `${e.seq}:${e.kind}:${e.text ?? ''}`)
            );
            expect(entriesOf(stream1).some(e => e.kind === 'message' && e.role === 'agent' && e.text === 'alpha-beta')).toBe(true);

            // Closing stream 1 keeps stream 2 open and receiving live chunks and entries from turn 2.
            const stream1CountAtClose = stream1.frames.length;

            stream1.close();
            await stream1.ended;

            await sendSignedPrompt(2, 'say gamma-delta');

            await expect.poll(() => entriesOf(stream2).filter(e => e.kind === 'turn_end').length, {timeout: 10_000}).toBe(2);

            expect(chunksOf(stream2)).toBe('alpha-betagamma-delta');
            expect(entriesOf(stream2).some(e => e.kind === 'message' && e.role === 'agent' && e.text === 'gamma-delta')).toBe(true);
            expect(stream1.frames.length).toBe(stream1CountAtClose);
            expect(stream2.frames.some(frame => frame.event === 'replaced')).toBe(false);

            await callFleet('stopAgent', seatId)
        } finally {
            stream1?.close();
            stream2?.close();
            await Promise.all([stream1?.ended, stream2?.ended].filter(Boolean));
            await stopSpawnedChild(fleetProc);
            await stopSpawnedChild(bridge)
        }
    })
});
