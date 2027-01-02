import {test, expect}             from '@playwright/test';
import {spawn, spawnSync}         from 'node:child_process';
import crypto                     from 'node:crypto';
import fs                         from 'node:fs';
import http                       from 'node:http';
import net                        from 'node:net';
import os                         from 'node:os';
import path                       from 'node:path';
import {fileURLToPath}            from 'node:url';
import {generateLocalBearerToken} from '../../../../../../../ai/mcp/server/shared/helpers/localBearer.mjs';
import {seedSeatCheckout}         from '../../../../../../../ai/services/fleet/seatJourney.mjs';
import {createFleetWireRequest}   from '../../../../../../../src/fleet/contract/wire.mjs';

const
    BRAIN_ROOT    = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../..'),
    AGENT_FIXTURE = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url)),
    VIEWER        = '@neo-acp-devserver-viewer';

/**
 * @summary Allocates an ephemeral loopback TCP port.
 * @returns {Promise<Number>}
 */
function allocatePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
            const {port} = server.address();
            server.close(() => resolve(port))
        })
    })
}

/**
 * @summary Terminates a child process and awaits exit.
 * @param {import('node:child_process').ChildProcess} child
 * @returns {Promise<void>}
 */
function stopChild(child) {
    return child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise(resolve => {
            child.once('exit', () => resolve());
            child.kill('SIGKILL')
        })
}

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
 * @summary Opens a live loopback SSE stream and records parsed `entries` and `chunk` payloads.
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
 * @summary Installs an offline executable wrapper around `fixtures/acpAgent.mjs` under `installRoot`.
 * @param {String}   installRoot
 * @param {String}   id
 * @param {String}   version
 * @param {String[]} [extraFlags=[]]
 */
function installFakeAcpAgent(installRoot, id, version, extraFlags=[]) {
    const
        versionDir = path.join(installRoot, id, version),
        binPath    = path.join(versionDir, 'run-agent.mjs'),
        script     = [
            `#!${process.execPath}`,
            `import {spawn} from 'node:child_process';`,
            `const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(AGENT_FIXTURE)}, ...${JSON.stringify(extraFlags)}, ...process.argv.slice(2)], {stdio: 'inherit'});`,
            `child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 0); });`,
            `process.on('SIGTERM', () => child.kill('SIGTERM'));`,
            ''
        ].join('\n');

    fs.mkdirSync(versionDir, {recursive: true});
    fs.writeFileSync(binPath, script, {mode: 0o755});
    fs.writeFileSync(path.join(versionDir, 'install.json'), JSON.stringify({
        args            : [],
        checksumAgreed  : false,
        checksumProvided: false,
        cmdRelative     : 'run-agent.mjs',
        env             : {},
        id,
        installedAt     : '2026-12-28T00:00:00.000Z',
        method          : 'binary',
        schemaVersion   : 1,
        scriptsAllowed  : false,
        sha256          : null,
        skippedScripts  : [],
        source          : `https://example.test/${id}-${version}.tar.gz`,
        target          : null,
        version
    }, null, 2))
}

/**
 * @summary End-to-end integration test driving `defineAgent`, `startAgent`, `promptSeat`,
 * `cancelSeatTurn`, live SSE streaming, and `stopAgent` undelivered-prompt recovery through
 * the real `devFleetServer.mjs` process.
 */
test.describe('devFleetServer real-server ACP promptSeat + cancelSeatTurn + SSE wiring', () => {
    test.setTimeout(120_000);

    let root, bridge, nlPort, privateKey, children = [], sseClients = [];

    test.beforeAll(async () => {
        root   = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-acp-devserver-')));
        nlPort = await allocatePort();

        const keys = crypto.generateKeyPairSync('ed25519');

        privateKey = keys.privateKey;
        bridge     = spawn(process.execPath, [path.join(BRAIN_ROOT, 'ai/mcp/server/neural-link/run-bridge.mjs')], {
            cwd  : BRAIN_ROOT,
            stdio: ['ignore', 'ignore', 'ignore'],
            env  : {
                PATH                       : process.env.PATH,
                HOME                       : process.env.HOME,
                UNIT_TEST_MODE             : '1',
                NEO_NL_PORT                : String(nlPort),
                NEO_FLEET_BRIDGE_PUBLIC_KEY: keys.publicKey.export({type: 'spki', format: 'pem'})
            }
        })
    });

    test.afterEach(async () => {
        for (const client of sseClients) {
            try { client.close() } catch {}
        }
        sseClients = [];
        await Promise.allSettled(children.map(stopChild));
        children = []
    });

    test.afterAll(async () => {
        await stopChild(bridge);
        fs.rmSync(root, {force: true, recursive: true})
    });

    test('real devFleetServer wires defineAgent -> startAgent -> promptSeat -> cancelSeatTurn (cancelledBy) -> stopAgent (undelivered on live SSE)', async () => {
        const
            dir         = fs.mkdtempSync(path.join(root, 'run-')),
            fleetDir    = path.join(dir, 'fleet'),
            agentsRoot  = path.join(fleetDir, 'agents'),
            installRoot = path.join(dir, 'acp-agents'),
            port        = await allocatePort(),
            bearer      = generateLocalBearerToken(),
            seatId      = 'seat-dev-acp',
            env         = {
                PATH                      : process.env.PATH,
                HOME                      : process.env.HOME,
                TMPDIR                    : os.tmpdir(),
                LANG                      : 'C.UTF-8',
                UNIT_TEST_MODE            : '1',
                NEO_AI_DEPLOYMENT_MODE    : 'local',
                NEO_PLANE_DATA_ROOT       : path.join(dir, 'plane'),
                NEO_AI_DB_PATH            : path.join(dir, 'sqlite', 'memory-core-graph.sqlite'),
                NEO_MEMORY_DB_PATH_TEST   : path.join(dir, 'sqlite', 'memory-core-graph.sqlite'),
                NEO_AI_ORCHESTRATOR_DIR   : path.join(dir, 'orchestrator'),
                NEO_BACKUP_PATH           : path.join(dir, 'backups'),
                NEO_CHROMA_DATA_DIR_TEST  : path.join(dir, 'chroma'),
                NEO_REM_RUN_STATE_DIR     : path.join(dir, 'rem-runs'),
                NEO_FLEET_DATA_DIR        : fleetDir,
                NEO_FLEET_AGENTS_ROOT     : agentsRoot,
                NEO_FLEET_ACP_INSTALL_ROOT: installRoot,
                NEO_FLEET_PORT            : String(port),
                NEO_FLEET_BEARER          : bearer,
                NEO_FLEET_SIGNING_KEY     : privateKey.export({type: 'pkcs8', format: 'pem'}),
                NEO_AGENT_IDENTITY        : VIEWER,
                NEO_NL_PORT               : String(nlPort)
            };

        fs.mkdirSync(fleetDir,   {recursive: true});
        fs.mkdirSync(agentsRoot, {recursive: true});
        installFakeAcpAgent(installRoot, 'amp-acp', '0.14.0');
        const repoPath = seedSeatCheckout({agentId: seatId, managedRoot: agentsRoot, repoSlug: 'dev/seat'});
        const holdStop = path.join(repoPath, 'hold-stop.flag');

        // Seed the host-mode viewer identity into this isolated run's SQLite graph.
        const seeded = spawnSync(process.execPath, ['--input-type=module', '-e', [
            "import Neo from 'neo.mjs/src/Neo.mjs';",
            "import * as core from 'neo.mjs/src/core/_export.mjs';",
            "import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';",
            "import {seedAgentIdentities} from './ai/scripts/setup/seedAgentIdentities.mjs';",
            `await seedAgentIdentities({identities: [{id: ${JSON.stringify(VIEWER)}, name: 'ACP dev viewer', type: 'AgentIdentity', description: 'ACP dev server test viewer', properties: {accountType: 'agent', displayName: 'ACP dev viewer', githubLogin: ${JSON.stringify(VIEWER)}}}], log: () => {}});`,
            'process.exit(0);'
        ].join('\n')], {cwd: BRAIN_ROOT, env, encoding: 'utf8', timeout: 60_000});

        expect(seeded.status, seeded.stderr).toBe(0);

        const
            output = [],
            child  = spawn(process.execPath, [path.join(BRAIN_ROOT, 'ai/services/fleet/devFleetServer.mjs')], {
                cwd  : BRAIN_ROOT,
                env,
                stdio: ['ignore', 'pipe', 'pipe']
            });

        child.stdout.on('data', chunk => output.push(String(chunk)));
        child.stderr.on('data', chunk => output.push(String(chunk)));
        children.push(child);

        await expect.poll(() => output.join(''), {timeout: 60_000, message: () => output.join('').slice(-3000)})
            .toContain('[fleet] authenticated app<->fleet transport listening');

        const
            baseUrl = `http://127.0.0.1:${port}`,
            call    = async (method, params) => (await fetch(`${baseUrl}/fleet`, {
                body   : JSON.stringify(createFleetWireRequest(method, params)),
                headers: {Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json'},
                method : 'POST'
            })).json();

        // 1. Define, attach repo, and start the ACP seat through real devFleetServer.
        const defined = await call('defineAgent', {
            acpAgent      : 'amp-acp',
            acpVersion    : '0.14.0',
            credential    : 'ghp_fixture_only',
            gitEmail      : 'dev-acp@example.invalid',
            gitName       : 'Dev ACP',
            githubUsername: seatId,
            harnessType   : 'acp',
            id            : seatId,
            launchOwner   : 'fleet',
            mcpServers    : {'github-workflow': false, 'knowledge-base': false, 'memory-core': false, 'neural-link': false}
        });

        expect(defined.ok, JSON.stringify(defined)).toBe(true);
        expect(defined.result, JSON.stringify(defined)).toMatchObject({id: seatId});

        const repoBound = await call('setRepo', {
            cloneUrl: 'https://example.invalid/dev/seat.git',
            id      : seatId,
            repoSlug: 'dev/seat'
        });

        expect(repoBound.ok, JSON.stringify(repoBound)).toBe(true);

        const started = await call('startAgent', seatId);

        expect(started.ok, JSON.stringify(started)).toBe(true);
        expect(started.result, JSON.stringify(started)).toMatchObject({id: seatId, running: true, state: 'running'});

        // 2. Attach live SSE stream to the real server's SeatStreamHub.
        const sse = await openSseClient(`${baseUrl}/fleet/seats/${seatId}/stream`, {
            Authorization: `Bearer ${bearer}`
        });

        sseClients.push(sse);
        expect(sse.status).toBe(200);

        // 3. Run `wait`, queue a follow-up text, cancel Turn 1 -> verify `cancelledBy` and Turn 2 runs.
        expect((await call('promptSeat', {agentId: seatId, text: 'wait'})).result).toEqual({
            agentId: seatId,
            ok     : true,
            status : 'started'
        });
        await expect.poll(() => sse.chunks.some(c => c.role === 'agent' && c.text.includes('waiting')), {timeout: 5000}).toBe(true);

        expect((await call('promptSeat', {agentId: seatId, text: 'say real-server-next'})).result).toEqual({
            agentId: seatId,
            ahead  : 1,
            ok     : true,
            status : 'queued'
        });

        expect((await call('cancelSeatTurn', {agentId: seatId})).result).toEqual({
            agentId: seatId,
            ok     : true,
            status : 'cancelling'
        });

        await expect.poll(() => sse.entries.some(e => e.kind === 'turn_end' && e.turn === 2), {timeout: 5000}).toBe(true);

        expect(sse.entries.find(e => e.kind === 'turn_end' && e.turn === 1)).toMatchObject({
            cancelledBy: `local:${VIEWER}`,
            kind       : 'turn_end',
            stopReason : 'cancelled'
        });
        expect(sse.entries.find(e => e.kind === 'message' && e.role === 'user' && e.turn === 2)).toMatchObject({
            author: `local:${VIEWER}`,
            role  : 'user',
            source: 'cockpit',
            text  : 'say real-server-next'
        });
        expect(sse.entries.find(e => e.kind === 'message' && e.role === 'agent' && e.turn === 2)).toMatchObject({
            role: 'agent',
            text: 'real-server-next'
        });

        // 4. Start a held turn, queue a follow-up text, then `stopAgent` -> live SSE MUST receive
        //    the `undelivered` entry BEFORE seatLifecycle detaches SeatStreamHub!
        expect((await call('promptSeat', {agentId: seatId, text: `hold ${holdStop}`})).result).toEqual({
            agentId: seatId,
            ok     : true,
            status : 'started'
        });
        await expect.poll(() => sse.chunks.some(c => c.role === 'agent' && c.turn === 3 && c.text.includes('working')), {timeout: 5000}).toBe(true);

        expect((await call('promptSeat', {agentId: seatId, text: 'say returned-on-stop'})).result).toEqual({
            agentId: seatId,
            ahead  : 1,
            ok     : true,
            status : 'queued'
        });

        const stopped = await call('stopAgent', seatId);

        expect(stopped.ok, JSON.stringify(stopped)).toBe(true);
        expect(stopped.result, JSON.stringify(stopped)).toMatchObject({id: seatId, state: 'stopped'});

        await expect.poll(() => sse.entries.some(e => e.kind === 'undelivered'), {timeout: 5000}).toBe(true);

        expect(sse.entries.filter(e => e.kind === 'undelivered')).toMatchObject([{
            author: `local:${VIEWER}`,
            kind  : 'undelivered',
            reason: 'stopped',
            role  : 'user',
            source: 'cockpit',
            text  : 'say returned-on-stop'
        }]);

        // Also confirm persisted readTranscript over the real HTTP wire carries the exact same entries
        // and strictly one turn_end per turn (cancelled on turn 1, end_turn on turn 2, interrupted without error on turn 3).
        const sessionId = sse.entries.find(e => e.sessionId)?.sessionId;
        const readBack  = await call('readTranscript', {agentId: seatId, sessionId});

        expect(readBack.ok, JSON.stringify(readBack)).toBe(true);
        expect(readBack.result.entries.filter(e => e.kind === 'undelivered')).toMatchObject([{
            author: `local:${VIEWER}`,
            kind  : 'undelivered',
            reason: 'stopped',
            role  : 'user',
            source: 'cockpit',
            text  : 'say returned-on-stop'
        }]);

        const turn3Ends = readBack.result.entries.filter(e => e.kind === 'turn_end' && e.turn === 3);

        expect(turn3Ends).toHaveLength(1);
        expect(turn3Ends[0]).toMatchObject({
            interrupted: true,
            kind       : 'turn_end',
            stopReason : 'interrupted',
            turn       : 3
        });
        expect(turn3Ends[0].error).toBeUndefined();
        expect(sse.entries).toEqual(readBack.result.entries);

        // 5. Restart the seat and crash mid-turn (`die`) -> live SSE and persisted transcript deliver
        //    the exact same single error turn_end carrying the crash reason.
        const restarted = await call('startAgent', seatId);

        expect(restarted.ok, JSON.stringify(restarted)).toBe(true);
        expect(restarted.result, JSON.stringify(restarted)).toMatchObject({id: seatId, running: true, state: 'running'});

        const crashSse = await openSseClient(`${baseUrl}/fleet/seats/${seatId}/stream`, {
            Authorization: `Bearer ${bearer}`
        });

        sseClients.push(crashSse);
        expect(crashSse.status).toBe(200);
        await expect.poll(() => crashSse.entries.length, {timeout: 5000}).toBe(readBack.result.entries.length);

        expect((await call('promptSeat', {agentId: seatId, text: 'die'})).result).toEqual({
            agentId: seatId,
            ok     : true,
            status : 'started'
        });

        await expect.poll(() => crashSse.entries.some(e => e.kind === 'turn_end' && e.turn === 4), {timeout: 5000}).toBe(true);
        await expect.poll(async () => {
            const runtime = await call('fleetRuntimeStatus');

            return runtime.result?.find?.(row => row.agentId === seatId)?.state
        }, {timeout: 5000}).toBe('failed');

        const afterCrashRead = await call('readTranscript', {agentId: seatId, sessionId});

        expect(afterCrashRead.ok, JSON.stringify(afterCrashRead)).toBe(true);

        const turn4Ends = afterCrashRead.result.entries.filter(e => e.kind === 'turn_end' && e.turn === 4);

        expect(turn4Ends).toHaveLength(1);
        expect(turn4Ends[0]).toMatchObject({
            interrupted: true,
            kind       : 'turn_end',
            stopReason : 'error',
            turn       : 4
        });
        expect(turn4Ends[0].error).toContain('code 3');
        expect(crashSse.entries).toEqual(afterCrashRead.result.entries)
    });

    test('real devFleetServer keeps a 20,018-character streamed agent answer and 20,018-character prompt whole across live SSE, readTranscript, and the JSONL file', async () => {
        const
            dir         = fs.mkdtempSync(path.join(root, 'run-long-answer-')),
            fleetDir    = path.join(dir, 'fleet'),
            agentsRoot  = path.join(fleetDir, 'agents'),
            installRoot = path.join(dir, 'acp-agents'),
            port        = await allocatePort(),
            bearer      = generateLocalBearerToken(),
            seatId      = 'seat-dev-long-answer',
            env         = {
                PATH                      : process.env.PATH,
                HOME                      : process.env.HOME,
                TMPDIR                    : os.tmpdir(),
                LANG                      : 'C.UTF-8',
                UNIT_TEST_MODE            : '1',
                NEO_AI_DEPLOYMENT_MODE    : 'local',
                NEO_PLANE_DATA_ROOT       : path.join(dir, 'plane'),
                NEO_AI_DB_PATH            : path.join(dir, 'sqlite', 'memory-core-graph.sqlite'),
                NEO_MEMORY_DB_PATH_TEST   : path.join(dir, 'sqlite', 'memory-core-graph.sqlite'),
                NEO_AI_ORCHESTRATOR_DIR   : path.join(dir, 'orchestrator'),
                NEO_BACKUP_PATH           : path.join(dir, 'backups'),
                NEO_CHROMA_DATA_DIR_TEST  : path.join(dir, 'chroma'),
                NEO_REM_RUN_STATE_DIR     : path.join(dir, 'rem-runs'),
                NEO_FLEET_DATA_DIR        : fleetDir,
                NEO_FLEET_AGENTS_ROOT     : agentsRoot,
                NEO_FLEET_ACP_INSTALL_ROOT: installRoot,
                NEO_FLEET_PORT            : String(port),
                NEO_FLEET_BEARER          : bearer,
                NEO_FLEET_SIGNING_KEY     : privateKey.export({type: 'pkcs8', format: 'pem'}),
                NEO_AGENT_IDENTITY        : VIEWER,
                NEO_NL_PORT               : String(nlPort)
            };

        fs.mkdirSync(fleetDir,   {recursive: true});
        fs.mkdirSync(agentsRoot, {recursive: true});
        installFakeAcpAgent(installRoot, 'amp-acp', '0.14.0');
        seedSeatCheckout({agentId: seatId, managedRoot: agentsRoot, repoSlug: 'dev/seat'});

        const seeded = spawnSync(process.execPath, ['--input-type=module', '-e', [
            "import Neo from 'neo.mjs/src/Neo.mjs';",
            "import * as core from 'neo.mjs/src/core/_export.mjs';",
            "import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';",
            "import {seedAgentIdentities} from './ai/scripts/setup/seedAgentIdentities.mjs';",
            `await seedAgentIdentities({identities: [{id: ${JSON.stringify(VIEWER)}, name: 'ACP dev viewer', type: 'AgentIdentity', description: 'ACP dev server test viewer', properties: {accountType: 'agent', displayName: 'ACP dev viewer', githubLogin: ${JSON.stringify(VIEWER)}}}], log: () => {}});`,
            'process.exit(0);'
        ].join('\n')], {cwd: BRAIN_ROOT, env, encoding: 'utf8', timeout: 60_000});

        expect(seeded.status, seeded.stderr).toBe(0);

        const
            output = [],
            child  = spawn(process.execPath, [path.join(BRAIN_ROOT, 'ai/services/fleet/devFleetServer.mjs')], {
                cwd  : BRAIN_ROOT,
                env,
                stdio: ['ignore', 'pipe', 'pipe']
            });

        child.stdout.on('data', chunk => output.push(String(chunk)));
        child.stderr.on('data', chunk => output.push(String(chunk)));
        children.push(child);

        await expect.poll(() => output.join(''), {timeout: 60_000, message: () => output.join('').slice(-3000)})
            .toContain('[fleet] authenticated app<->fleet transport listening');

        const
            baseUrl = `http://127.0.0.1:${port}`,
            call    = async (method, params) => (await fetch(`${baseUrl}/fleet`, {
                body   : JSON.stringify(createFleetWireRequest(method, params)),
                headers: {Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json'},
                method : 'POST'
            })).json();

        expect((await call('defineAgent', {
            acpAgent      : 'amp-acp',
            acpVersion    : '0.14.0',
            credential    : 'ghp_fixture_only',
            gitEmail      : 'dev-acp@example.invalid',
            gitName       : 'Dev ACP',
            githubUsername: seatId,
            harnessType   : 'acp',
            id            : seatId,
            launchOwner   : 'fleet',
            mcpServers    : {'github-workflow': false, 'knowledge-base': false, 'memory-core': false, 'neural-link': false}
        })).ok).toBe(true);

        expect((await call('setRepo', {
            cloneUrl: 'https://example.invalid/dev/seat.git',
            id      : seatId,
            repoSlug: 'dev/seat'
        })).ok).toBe(true);

        expect((await call('startAgent', seatId)).result).toMatchObject({id: seatId, running: true, state: 'running'});

        const
            sse  = await openSseClient(`${baseUrl}/fleet/seats/${seatId}/stream`, {Authorization: `Bearer ${bearer}`}),
            sse2 = await openSseClient(`${baseUrl}/fleet/seats/${seatId}/stream`, {Authorization: `Bearer ${bearer}`});

        sseClients.push(sse, sse2);
        expect([sse.status, sse2.status]).toEqual([200, 200]);

        const
            lineChunk   = 'Real devFleetServer long answer line with markdown `code` and unicode — ok.\n',
            longAnswer  = (lineChunk.repeat(Math.ceil(20018 / lineChunk.length))).slice(0, 20018),
            promptBody  = ('Long operator prompt paragraph with detail.\n'.repeat(500)).slice(0, 20014),
            longPrompt  = `say ${promptBody}`;

        expect(longAnswer.length).toBe(20018);
        expect(longPrompt.length).toBe(20018);

        // Turn 1: both concurrent SSE streams for the same viewer receive live chunks and entries.
        expect((await call('promptSeat', {agentId: seatId, text: `say ${longAnswer}`})).result).toEqual({
            agentId: seatId,
            ok     : true,
            status : 'started'
        });

        await expect.poll(() => sse.entries.some(e => e.kind === 'turn_end' && e.turn === 1),  {timeout: 10_000}).toBe(true);
        await expect.poll(() => sse2.entries.some(e => e.kind === 'turn_end' && e.turn === 1), {timeout: 10_000}).toBe(true);
        expect(sse.chunks.length).toBeGreaterThan(0);
        expect(sse2.chunks.length).toBeGreaterThan(0);

        // Closing the first stream leaves the second stream open and live for Turn 2.
        sse.close();

        // Turn 2: exact 20,018-character user prompt observed live on the surviving second stream.
        expect((await call('promptSeat', {agentId: seatId, text: longPrompt})).result).toEqual({
            agentId: seatId,
            ok     : true,
            status : 'started'
        });

        await expect.poll(() => sse2.entries.some(e => e.kind === 'turn_end' && e.turn === 2), {timeout: 10_000}).toBe(true);
        expect(sse.entries.some(e => e.turn === 2)).toBe(false);

        const
            sessionId     = sse2.entries.find(e => e.sessionId)?.sessionId,
            readBack      = await call('readTranscript', {agentId: seatId, sessionId}),
            transcriptDir = path.join(agentsRoot, seatId, 'transcripts'),
            fileEntries   = fs.readFileSync(path.join(transcriptDir, `${sessionId}.jsonl`), 'utf8')
                .trim()
                .split('\n')
                .map(line => JSON.parse(line));

        expect(readBack.ok, JSON.stringify(readBack)).toBe(true);

        for (const [label, list] of [['live SSE #1 (turn 1)', sse.entries], ['live SSE #2', sse2.entries], ['readTranscript', readBack.result.entries], ['jsonl file', fileEntries]]) {
            const turn1Agent = list.find(e => e.kind === 'message' && e.role === 'agent' && e.turn === 1);

            expect(typeof turn1Agent.text, `${label} turn 1 agent text`).toBe('string');
            expect(turn1Agent.text.length, `${label} turn 1 agent length`).toBe(20018);
            expect(turn1Agent.text, `${label} turn 1 agent content`).toBe(longAnswer);

            if (label === 'live SSE #1 (turn 1)') continue;

            const turn2User = list.find(e => e.kind === 'message' && e.role === 'user' && e.turn === 2);

            expect(typeof turn2User.text, `${label} turn 2 user text`).toBe('string');
            expect(turn2User.text.length, `${label} turn 2 user length`).toBe(20018);
            expect(turn2User.text, `${label} turn 2 user content`).toBe(longPrompt)
        }

        expect(fs.readdirSync(transcriptDir).some(name => name.includes('.text.'))).toBe(false)
    })
});
