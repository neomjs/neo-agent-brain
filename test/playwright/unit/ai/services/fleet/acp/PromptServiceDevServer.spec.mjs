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

        // Also confirm persisted readTranscript over the real HTTP wire carries the exact same entry.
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
        }])
    })
});
