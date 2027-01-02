import {test, expect}                 from '@playwright/test';
import {execFileSync, spawn}          from 'node:child_process';
import crypto                         from 'node:crypto';
import fs                             from 'node:fs';
import http                           from 'node:http';
import net                            from 'node:net';
import os                             from 'node:os';
import path                           from 'node:path';
import {fileURLToPath}                from 'node:url';
import {generateLocalBearerToken}     from '../../../../../../ai/mcp/server/shared/helpers/localBearer.mjs';
import {MAX_FLEET_BEARER_FRAME_BYTES} from '../../../../../../ai/services/fleet/fleetLaunchContract.mjs';

/**
 * @summary End-to-end child-process tests for `devFleetServer.mjs` receiving its process bearer on
 * an inherited one-shot pipe (`NEO_FLEET_BEARER_FD`) instead of `NEO_FLEET_BEARER`.
 */
const
    BRAIN_ROOT   = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..'),
    VIEWER       = '@neo-bearer-pipe-viewer',
    PLANE_BEARER = 'ghp_bearer_pipe_plane_fixture';

/**
 * @summary Minimal loopback plane admitting known bearers and returning their bound identity.
 * @param {Object} identities Map of bearer token to viewer identity node id.
 * @returns {Promise<{base: String, close: Function}>}
 */
async function startPlane(identities) {
    let sessions = 0;

    const server = http.createServer((req, res) => {
        let body = '';

        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            const
                bearer     = (req.headers.authorization ?? '').replace(/^Bearer /, ''),
                rpc        = body ? JSON.parse(body) : null,
                {pathname} = new URL(req.url, 'http://plane');

            if (!identities[bearer]) return res.writeHead(401).end();

            if (pathname === '/fleet/events') {
                res.writeHead(200, {'content-type': 'text/event-stream'});
                return res.write(`event: state\ndata: ${JSON.stringify({armedForViewer: true})}\n\n`)
            }

            if (req.method !== 'POST') return res.writeHead(req.method === 'DELETE' ? 200 : 405).end();
            if (rpc.id === undefined)  return res.writeHead(202).end();

            const
                headers = {'content-type': 'application/json'},
                result  = rpc.method === 'initialize'
                    ? {protocolVersion: rpc.params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: 'neo-memory-core', version: '0.0.0'}}
                    : rpc.method === 'tools/call'
                        ? {content: [{type: 'text', text: rpc.params.name === 'list_permissions' ? JSON.stringify({identity: identities[bearer]}) : '{}'}]}
                        : {};

            if (rpc.method === 'initialize') headers['mcp-session-id'] = `session-${++sessions}`;

            res.writeHead(200, headers).end(JSON.stringify({jsonrpc: '2.0', id: rpc.id, result}))
        })
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    return {
        base : `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
    }
}

/**
 * @summary Allocates an ephemeral loopback TCP port for tests whose child binds `NEO_FLEET_PORT`.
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
 * @summary Holds an exclusive loopback TCP listener on an OS-assigned port for the lifetime of a
 * fail-closed boot test. Keeping the socket bound eliminates the released-ephemeral-port TOCTOU
 * race across parallel workers, forces any child attempt to bind `NEO_FLEET_PORT` into an immediate
 * `EADDRINUSE` refusal, and counts any probe connections made against the occupied port.
 * @returns {Promise<{port: Number, connections: Function, close: Function}>}
 */
async function startPortSentinel() {
    let connections = 0;

    const server = net.createServer(socket => {
        connections++;
        socket.destroy()
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({host: '127.0.0.1', port: 0, exclusive: true}, resolve)
    });

    return {
        port       : server.address().port,
        connections: () => connections,
        close      : () => new Promise(resolve => server.close(() => resolve()))
    }
}

/**
 * @summary Reads the live command line and environment visible for `pid` to another local user tool.
 * Uses `ps eww -o command= -p <pid>` on macOS and `/proc/<pid>/{cmdline,environ}` on Linux.
 * @param {Number} pid
 * @returns {String}
 */
function readLiveProcessSurface(pid) {
    if (process.platform === 'linux') {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' '),
              environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').replaceAll('\0', ' ');

        return `${cmdline} ${environ}`
    }

    return execFileSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], {encoding: 'utf8'})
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

test.describe('devFleetServer receives its process bearer on the launcher pipe (#3110)', () => {
    test.setTimeout(180_000);

    let root, plane, bridge, nlPort, privateKey, children = [];

    /**
     * @summary Builds an isolated environment for spawning `devFleetServer.mjs`.
     * Omits `NEO_FLEET_BEARER` and `NEO_FLEET_BEARER_FD` unless explicitly supplied in `overrides`.
     * @param {Object} [overrides]
     * @returns {Promise<Object>}
     */
    async function fleetEnv(overrides = {}) {
        const dir = fs.mkdtempSync(path.join(root, 'fleet-'));

        return {
            PATH                    : process.env.PATH,
            HOME                    : process.env.HOME,
            TMPDIR                  : os.tmpdir(),
            LANG                    : 'C.UTF-8',
            UNIT_TEST_MODE          : '1',
            NEO_AI_DEPLOYMENT_MODE  : 'local',
            NEO_PLANE_DATA_ROOT     : path.join(dir, 'plane'),
            NEO_AI_DB_PATH          : path.join(dir, 'sqlite', 'memory-core-graph.sqlite'),
            NEO_MEMORY_DB_PATH_TEST : path.join(dir, 'sqlite', 'memory-core-graph.sqlite'),
            NEO_AI_ORCHESTRATOR_DIR : path.join(dir, 'orchestrator'),
            NEO_BACKUP_PATH         : path.join(dir, 'backups'),
            NEO_CHROMA_DATA_DIR_TEST: path.join(dir, 'chroma'),
            NEO_REM_RUN_STATE_DIR   : path.join(dir, 'rem-runs'),
            NEO_FLEET_DATA_DIR      : path.join(dir, 'fleet'),
            NEO_FLEET_AGENTS_ROOT   : path.join(dir, 'fleet', 'agents'),
            NEO_FLEET_PORT          : overrides.NEO_FLEET_PORT !== undefined
                ? String(overrides.NEO_FLEET_PORT)
                : String(await allocatePort()),
            NEO_FLEET_SIGNING_KEY : privateKey.export({type: 'pkcs8', format: 'pem'}),
            NEO_FLEET_PLANE_BASE  : plane.base,
            NEO_FLEET_PLANE_BEARER: PLANE_BEARER,
            NEO_AGENT_IDENTITY    : VIEWER,
            NEO_NL_PORT           : String(nlPort),
            ...overrides
        }
    }

    /**
     * @summary Spawns `devFleetServer.mjs` with `extraPipes` extra inherited stdio pipes (`fd 3+`).
     * @param {Object} env
     * @param {Number} [extraPipes=0]
     * @returns {{child: import('node:child_process').ChildProcess, log: Function}}
     */
    function startFleet(env, extraPipes = 0) {
        const
            output = [],
            stdio  = ['ignore', 'pipe', 'pipe', ...Array.from({length: extraPipes}, () => 'pipe')],
            child  = spawn(process.execPath, [path.join(BRAIN_ROOT, 'ai/services/fleet/devFleetServer.mjs')], {
                cwd: BRAIN_ROOT,
                env,
                stdio
            });

        child.stdout.on('data', chunk => output.push(String(chunk)));
        child.stderr.on('data', chunk => output.push(String(chunk)));
        for (let fd = 3; fd < 3 + extraPipes; fd++) {
            child.stdio[fd]?.on('error', () => {})
        }

        children.push(child);
        return {child, log: () => output.join('')}
    }

    test.beforeAll(async () => {
        root   = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-bearer-pipe-')));
        plane  = await startPlane({[PLANE_BEARER]: VIEWER});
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
        await Promise.allSettled(children.map(stopChild));
        children = []
    });

    test.afterAll(async () => {
        await stopChild(bridge);
        await plane.close();
        fs.rmSync(root, {recursive: true, force: true})
    });

    test('piped bearer boots cleanly, stays absent from ps/env and logs, and authenticates /fleet/probe', async () => {
        const
            secret = generateLocalBearerToken(),
            wrong  = generateLocalBearerToken(),
            env    = await fleetEnv({NEO_FLEET_BEARER_FD: '3'}),
            fleet  = startFleet(env, 1);

        expect(env).not.toHaveProperty('NEO_FLEET_BEARER');
        fleet.child.stdio[3].end(`${JSON.stringify({bearer: secret})}\n`);

        await expect.poll(() => fleet.log(), {timeout: 60_000, message: () => fleet.log().slice(-3000)})
            .toContain('[fleet] authenticated app<->fleet transport listening');

        expect(fleet.log()).toContain('bearer: piped');
        expect(fleet.log()).not.toContain(secret);

        const processSurface = readLiveProcessSurface(fleet.child.pid);
        expect(processSurface, 'positive control: live env surface must be observable').toContain('NEO_FLEET_BEARER_FD=3');
        expect(processSurface).not.toContain(secret);
        expect(processSurface).not.toMatch(/\bNEO_FLEET_BEARER=/);

        const probeUrl = `http://127.0.0.1:${env.NEO_FLEET_PORT}/fleet/probe`;

        const okRes = await fetch(probeUrl, {headers: {Authorization: `Bearer ${secret}`}});
        expect(okRes.status).toBe(200);
        const okBody = await okRes.json();
        expect(okBody).toMatchObject({
            ok    : true,
            result: {agentIdentityNodeId: VIEWER, pid: fleet.child.pid}
        });

        const wrongRes = await fetch(probeUrl, {headers: {Authorization: `Bearer ${wrong}`}});
        expect(wrongRes.status).toBe(401)
    });

    test('coexists with NEO_FLEET_PLANE_CREDENTIAL_FD on a separate inherited fd', async () => {
        const
            secret = generateLocalBearerToken(),
            env    = await fleetEnv({
                NEO_FLEET_PLANE_BEARER       : '',
                NEO_FLEET_PLANE_CREDENTIAL_FD: '3',
                NEO_FLEET_BEARER_FD          : '4'
            }),
            fleet   = startFleet(env, 2),
            answers = [];

        let buffered = '';
        fleet.child.stdio[3].on('data', chunk => {
            const lines = (buffered + chunk).split('\n');
            buffered = lines.pop();
            lines.forEach(line => answers.push(JSON.parse(line)))
        });

        fleet.child.stdio[4].end(JSON.stringify({bearer: secret}));
        fleet.child.stdio[3].write(`${JSON.stringify({bearer: PLANE_BEARER, bearerClass: 'github-pat'})}\n`);

        await expect.poll(() => answers.length, {timeout: 60_000, message: () => fleet.log().slice(-3000)}).toBe(1);
        expect(answers[0]).toEqual({state: 'adopted', identity: VIEWER});

        await expect.poll(() => fleet.log(), {timeout: 60_000}).toContain('bearer: piped');

        const processSurface = readLiveProcessSurface(fleet.child.pid);
        expect(processSurface).toContain('NEO_FLEET_BEARER_FD=4');
        expect(processSurface).not.toContain(secret);
        expect(processSurface).not.toContain(PLANE_BEARER);
        expect(processSurface).not.toMatch(/\bNEO_FLEET_BEARER=/);

        const res = await fetch(`http://127.0.0.1:${env.NEO_FLEET_PORT}/fleet/probe`, {
            headers: {Authorization: `Bearer ${secret}`}
        });
        expect(res.status).toBe(200);
        expect(fleet.log()).not.toContain(secret);
        expect(fleet.log()).not.toContain(PLANE_BEARER)
    });

    for (const {name, envOverrides, extraPipes, writeFrame, expectedReason, secretToForbid} of [
        {
            name          : 'empty/closed pipe (EOF)',
            envOverrides  : {NEO_FLEET_BEARER_FD: '3'},
            extraPipes    : 1,
            writeFrame    : pipe => pipe.end(),
            expectedReason: /did not deliver one canonical bearer/
        },
        {
            name          : 'malformed JSON containing secret bytes',
            envOverrides  : {NEO_FLEET_BEARER_FD: '3'},
            extraPipes    : 1,
            secretToForbid: 'malformed_secret_do_not_leak_9911',
            writeFrame    : pipe => pipe.end('{"bearer":"malformed_secret_do_not_leak_9911"'),
            expectedReason: /did not deliver one canonical bearer/
        },
        {
            name          : 'non-object JSON containing secret bytes',
            envOverrides  : {NEO_FLEET_BEARER_FD: '3'},
            extraPipes    : 1,
            secretToForbid: 'array_secret_do_not_leak_9922',
            writeFrame    : pipe => pipe.end(JSON.stringify(['array_secret_do_not_leak_9922'])),
            expectedReason: /did not deliver one canonical bearer/
        },
        {
            name          : 'non-canonical bearer',
            envOverrides  : {NEO_FLEET_BEARER_FD: '3'},
            extraPipes    : 1,
            secretToForbid: 'not_canonical_secret_do_not_leak_9933',
            writeFrame    : pipe => pipe.end(JSON.stringify({bearer: 'not_canonical_secret_do_not_leak_9933'})),
            expectedReason: /did not deliver one canonical bearer/
        },
        {
            name          : 'oversized frame (> 16 KiB)',
            envOverrides  : {NEO_FLEET_BEARER_FD: '3'},
            extraPipes    : 1,
            secretToForbid: 'oversized_secret_do_not_leak_9944',
            writeFrame    : pipe => pipe.end(JSON.stringify({
                bearer: 'oversized_secret_do_not_leak_9944',
                pad   : 'x'.repeat(MAX_FLEET_BEARER_FRAME_BYTES)
            })),
            expectedReason: /did not deliver one canonical bearer/
        },
        {
            name          : 'simultaneous NEO_FLEET_BEARER and NEO_FLEET_BEARER_FD',
            envOverrides  : {NEO_FLEET_BEARER_FD: '3', NEO_FLEET_BEARER: generateLocalBearerToken()},
            extraPipes    : 1,
            writeFrame    : pipe => pipe.end(JSON.stringify({bearer: generateLocalBearerToken()})),
            expectedReason: /both fleet\.bearerFd.*and fleet\.bearer.*sole home/
        },
        {
            name          : 'unreadable fd (EBADF)',
            envOverrides  : {NEO_FLEET_BEARER_FD: '99'},
            extraPipes    : 0,
            writeFrame    : null,
            expectedReason: /did not deliver one canonical bearer/
        },
        {
            name          : 'invalid fd < 3',
            envOverrides  : {NEO_FLEET_BEARER_FD: '0'},
            extraPipes    : 0,
            writeFrame    : null,
            expectedReason: /file descriptor >= 3/
        }
    ]) {
        test(`refuses boot fail-closed without listening on ${name}`, async () => {
            const sentinel = await startPortSentinel();

            try {
                const
                    env   = await fleetEnv({...envOverrides, NEO_FLEET_PORT: String(sentinel.port)}),
                    fleet = startFleet(env, extraPipes);

                writeFrame?.(fleet.child.stdio[3]);

                await expect.poll(() => fleet.child.exitCode, {timeout: 60_000, message: () => fleet.log().slice(-3000)})
                    .toBe(1);

                expect(fleet.log()).toMatch(expectedReason);
                expect(sentinel.connections()).toBe(0);
                expect(fleet.log()).not.toContain('[fleet] authenticated app<->fleet transport listening');
                expect(fleet.log()).not.toContain('[fleet] boot phase transport');
                expect(fleet.log()).not.toContain('EADDRINUSE');
                expect(fleet.log()).not.toContain('is occupied and NOT reusable');
                if (secretToForbid) {
                    expect(fleet.log()).not.toContain(secretToForbid)
                }
                if (envOverrides.NEO_FLEET_BEARER) {
                    expect(fleet.log()).not.toContain(envOverrides.NEO_FLEET_BEARER)
                }
            } finally {
                await sentinel.close()
            }
        })
    }

    test('manual boot without NEO_FLEET_BEARER_FD preserves NEO_FLEET_BEARER and ephemeral generation', async () => {
        // 1. Supplied env bearer
        const
            supplied = generateLocalBearerToken(),
            env1     = await fleetEnv({NEO_FLEET_BEARER: supplied}),
            fleet1   = startFleet(env1);

        await expect.poll(() => fleet1.log(), {timeout: 60_000}).toContain('bearer: supplied');
        expect(fleet1.log()).not.toContain(supplied);

        const res1 = await fetch(`http://127.0.0.1:${env1.NEO_FLEET_PORT}/fleet/probe`, {
            headers: {Authorization: `Bearer ${supplied}`}
        });
        expect(res1.status).toBe(200);
        const bad1 = await fetch(`http://127.0.0.1:${env1.NEO_FLEET_PORT}/fleet/probe`, {
            headers: {Authorization: `Bearer ${generateLocalBearerToken()}`}
        });
        expect(bad1.status).toBe(401);

        // 2. Auto-generated ephemeral bearer when neither NEO_FLEET_BEARER nor NEO_FLEET_BEARER_FD is set
        const
            env2   = await fleetEnv(),
            fleet2 = startFleet(env2);

        await expect.poll(() => fleet2.log(), {timeout: 60_000}).toContain('bearer: generated');
        const unauth2 = await fetch(`http://127.0.0.1:${env2.NEO_FLEET_PORT}/fleet/probe`, {
            headers: {Authorization: `Bearer ${generateLocalBearerToken()}`}
        });
        expect(unauth2.status).toBe(401)
    })
});
