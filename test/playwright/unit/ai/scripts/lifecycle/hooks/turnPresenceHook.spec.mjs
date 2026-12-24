import {setup} from '../../../../../setup.mjs';

const appName = 'TurnPresenceHookProjectionTest';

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

import {test, expect}                            from '@playwright/test';
import {createMcpExpressApp}                     from '@modelcontextprotocol/sdk/server/express.js';
import {McpServer}                               from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport}           from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import Neo                                       from 'neo.mjs/src/Neo.mjs';
import * as core                                 from 'neo.mjs/src/core/_export.mjs';
import {spawn}                                   from 'node:child_process';
import crypto                                    from 'node:crypto';
import fs                                        from 'node:fs';
import net                                       from 'node:net';
import os                                        from 'node:os';
import path                                      from 'node:path';
import {pathToFileURL}                           from 'node:url';
import {z}                                       from 'zod';
import {reconcileClaudeEvents, renderProjection} from '../../../../../../../ai/scripts/lifecycle/hooks/projectSeatHooks.mjs';
import {HOOK_PROCESS_SHARE_MS}                   from '../../../../../../../ai/scripts/lifecycle/hooks/seatConfig.mjs';
import {generateKimiSeatConfig}                  from '../../../../../../../ai/services/fleet/generateKimiSeatConfig.mjs';
import {
    CAPACITY_ACTIONS,
    deriveWriterKey,
    readClaudeUsageCapacity,
    recordClaudeTurnPresence,
    sessionTurnStore
} from '../../../../../../../ai/scripts/lifecycle/hooks/claude/turnPresenceHook.mjs';
import {ANCESTRY_BUDGET_MS} from '../../../../../../../ai/scripts/lifecycle/hooks/claude/seatModelGuardHook.mjs';
import {decideWriterStamp}  from '../../../../../../../ai/scripts/lifecycle/hooks/claude/writerStampHook.mjs';

const
    REPO_ROOT   = path.resolve(process.cwd()),
    HOOKS_DIR   = path.join(REPO_ROOT, 'ai/scripts/lifecycle/hooks'),
    HOOK_SOURCE = path.join(HOOKS_DIR, 'claude/turnPresenceHook.mjs'),
    MANIFEST    = JSON.parse(fs.readFileSync(path.join(HOOKS_DIR, 'claude/events.manifest.json'), 'utf8')),
    PRESENCE    = '/.claude/hooks/turnPresenceHook.mjs',
    // each harness's presence hook: its source, and where a seat receives the projected copy
    HOOKS       = {
        claude: [HOOK_SOURCE,                                            '.claude/hooks/turnPresenceHook.mjs'],
        codex : [path.join(HOOKS_DIR, 'codex/codex-context.mjs'),        '.codex/hooks/codex-context.mjs'],
        kimi  : [path.join(HOOKS_DIR, 'kimi-code/turnPresenceHook.mjs'), '.kimi-code/hooks/turnPresenceHook.mjs']
    };

let scratchDirs = [];

/**
 * @summary Writes a harness's projected presence hook into a fresh scratch checkout.
 *
 * Rendered through the real {@link renderProjection}, so this is the byte-for-byte artifact a seat
 * receives — not the source module with its relative specifiers still intact. Importing the source
 * would test a file no seat ever runs.
 * @param {String} label Distinguishes the location.
 * @param {String} [harness='claude'] A key of `HOOKS`.
 * @returns {{dir: String, target: String}} The checkout, and the projected hook's path in it.
 */
function projectInto(label, harness = 'claude') {
    const
        [source, relative] = HOOKS[harness],
        dir                = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `presence-${label}-`))),
        target             = path.join(dir, relative);

    scratchDirs.push(dir);

    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, renderProjection(source, REPO_ROOT).contents, 'utf8');

    return {dir, target}
}

/**
 * @summary Materializes a projected hook at an arbitrary location and imports it.
 * @param {String} label Distinguishes the location.
 * @param {String} [harness='claude'] A key of `HOOKS`.
 * @returns {Promise<Object>} The imported module namespace.
 */
async function projectedAt(label, harness) {
    return import(pathToFileURL(projectInto(label, harness).target).href)
}

/**
 * @summary Runs a projected hook the way its harness does: a fresh process, the payload on stdin, and
 * the seat's env with nothing else inherited.
 * @param {String} target The projected hook.
 * @param {Object} [options]
 * @param {String[]} [options.args=[]]
 * @param {Object} [options.env={}] Added to the seat's identity and credential.
 * @param {String} [options.stdin='{}']
 * @returns {Promise<{code: Number, stderr: String, stdout: String}>}
 */
function runHook(target, {args = [], env = {}, stdin = '{}'} = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [target, ...args], {
            cwd: REPO_ROOT,
            env: {
                PATH                : process.env.PATH,
                UNIT_TEST_MODE      : 'true',
                NEO_AGENT_IDENTITY  : 'AGENT:neo-opus-grace',
                NEO_MCP_REMOTE_TOKEN: 'seat-plane-pat',
                ...env
            }
        });
        let stderr = '', stdout = '';

        child.stderr.on('data', chunk => {stderr += chunk});
        child.stdout.on('data', chunk => {stdout += chunk});
        child.on('error', reject);
        child.on('close', code => resolve({code, stderr, stdout}));
        child.stdin.end(stdin)
    })
}

/**
 * @summary A plane that accepts every connection and never answers.
 * @returns {Promise<{baseUrl: String, close: Function, connections: Function}>}
 */
async function listenSilently() {
    const
        sockets = new Set(),
        server  = net.createServer(socket => sockets.add(socket));

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    return {
        baseUrl    : `http://127.0.0.1:${server.address().port}`,
        close      : () => {sockets.forEach(socket => socket.destroy()); return new Promise(resolve => server.close(resolve))},
        connections: () => sockets.size
    }
}

/**
 * @summary A Memory Core plane that answers `record_turn_presence`, keeping each call's arguments and
 * the identity and bearer every request arrived under.
 * @returns {Promise<{baseUrl: String, calls: Object[], close: Function, headers: Object[]}>}
 */
async function startPresencePlane() {
    const
        app        = createMcpExpressApp({allowedHosts: ['127.0.0.1']}),
        calls      = [],
        headers    = [],
        sessions   = new Map(),
        mcpServers = new Set(),
        transports = new Set();

    app.use((request, response, next) => {
        headers.push({authorization: request.headers.authorization, identity: request.headers['x-preferred-username']});
        next()
    });

    app.all('/mc/mcp', async (request, response) => {
        const sessionId = request.headers['mcp-session-id'];
        let   transport = sessionId && sessions.get(sessionId);

        if (!transport) {
            const mcpServer = new McpServer({name: 'presence-plane-fixture', version: '1.0.0'});

            transport = new StreamableHTTPServerTransport({
                sessionIdGenerator  : () => crypto.randomUUID(),
                onsessioninitialized: id => sessions.set(id, transport),
                onsessionclosed     : id => sessions.delete(id)
            });
            mcpServer.registerTool('record_turn_presence', {
                inputSchema: {
                    action   : z.string(),
                    note     : z.string().optional(),
                    source   : z.string().optional(),
                    turnId   : z.string().optional(),
                    writerKey: z.string().optional()
                }
            }, async args => {
                calls.push(args);
                return {content: [{type: 'text', text: JSON.stringify({status: 'recorded'})}]}
            });
            mcpServers.add(mcpServer);
            transports.add(transport);
            await mcpServer.connect(transport)
        }

        await transport.handleRequest(request, response, request.body)
    });

    const httpServer = await new Promise((resolve, reject) => {
        const server = app.listen(0, '127.0.0.1', () => resolve(server));
        server.once('error', reject)
    });

    return {
        baseUrl: `http://127.0.0.1:${httpServer.address().port}`,
        calls,
        close  : async () => {
            await Promise.allSettled([...mcpServers].map(server => server.close()));
            await Promise.allSettled([...transports].map(transport => transport.close()));
            await new Promise(resolve => httpServer.close(resolve))
        },
        headers
    }
}

test.afterAll(() => {
    scratchDirs.forEach(dir => fs.rmSync(dir, {force: true, recursive: true}));
    scratchDirs = []
});

/**
 * The presence hooks still emit after their move into the Brain, with the MCP storage path unchanged.
 *
 * The hazard is named in `turnPresenceHook.mjs`'s own JSDoc: an earlier shape let the writer derive
 * a filesystem path from its own module location, "which is how every beacon ended up in a private
 * checkout that no reader queries". Every beacon was written, nothing failed, and no reader ever saw
 * one.
 *
 * Moving the hook out of the Engine and projecting it into arbitrary target checkouts is precisely
 * the change that would resurrect that bug, and it would resurrect it silently. So the property is
 * not "presence still works here" — it is that **where the file sits cannot affect where the record
 * goes**, tested by varying the only thing that moved.
 */
test.describe('turnPresenceHook — emission survives projection to an arbitrary location', () => {
    const ENV = {NEO_AGENT_IDENTITY: 'AGENT:neo-opus-grace'};

    test('the projected hook records against the injected plane', async () => {
        const
            calls  = [],
            hook   = await projectedAt('emits'),
            result = await hook.recordClaudeTurnPresence({
                actionArg : 'start',
                deadlineMs: 1500,
                env       : ENV,
                plane     : {baseUrl: 'https://plane.example/mc/mcp', credential: 'token'},
                record    : async payload => {calls.push(payload); return {status: 'recorded'}}
            });

        expect(result.status, `presence was not recorded: ${result.reason ?? ''}`).toBe('recorded');
        expect(calls).toHaveLength(1);
        expect(calls[0].baseUrl).toBe('https://plane.example/mc/mcp');
        expect(calls[0].identity).toBe('AGENT:neo-opus-grace');
        expect(calls[0].action).toBe('start');
        expect(calls[0].deadlineMs, 'the entrypoint\'s deadline reaches the transport').toBe(1500)
    });

    test('two projections at different paths emit IDENTICAL records', async () => {
        // The falsifier for location-derived state. If any part of the destination leaked into the
        // record — a path, a root, a resolved directory — these two would differ, and the difference
        // is exactly the silent misrouting this hook was rebuilt to end.
        const capture = async label => {
            const
                calls = [],
                hook  = await projectedAt(label);

            await hook.recordClaudeTurnPresence({
                actionArg : 'progress',
                deadlineMs: 1500,
                env       : ENV,
                now       : '2026-08-31T00:00:00.000Z',
                plane     : {baseUrl: 'https://plane.example/mc/mcp', credential: 'token'},
                record    : async payload => {calls.push(payload); return {status: 'recorded'}}
            });

            return calls[0]
        };

        const [first, second] = await Promise.all([capture('root-a'), capture('root-b')]);

        expect(first).toBeDefined();
        expect(JSON.stringify(second)).toBe(JSON.stringify(first))
    });

    test('an unconfigured plane is a NAMED skip, never a guessed local endpoint', async () => {
        // The other half of "storage path unchanged": with nowhere to write, the hook must decline
        // and say so. Falling back to a filesystem path or localhost is how the beacons went to a
        // checkout nobody reads — a silent success is worse here than a loud refusal.
        const
            calls  = [],
            hook   = await projectedAt('no-plane'),
            result = await hook.recordClaudeTurnPresence({
                actionArg : 'start',
                deadlineMs: 1500,
                env       : ENV,
                plane     : {baseUrl: '', credential: ''},
                record    : async payload => {calls.push(payload); return {status: 'recorded'}}
            });

        expect(result.status).toBe('skipped');
        expect(result.reason).toContain('plane');
        expect(calls, 'the transport ran despite there being no configured destination').toHaveLength(0)
    });

    test('a hook that injects no deadline, as a copy projected before its runtime does, is a named skip that names the repair', async () => {
        // Seats are never re-projected unattended (`seatProjectionCheck` reports, never repairs), and a
        // projected copy reaches the writer in its runtime by absolute path. So the writer, not the copy,
        // decides what a stale copy's write does.
        const
            {recordTurnPresenceFromHook} = await import('../../../../../../../ai/mcp/server/memory-core/helpers/TurnPresenceHookWriter.mjs'),
            calls                        = [],
            result                       = await recordTurnPresenceFromHook({
                env   : ENV,
                plane : {baseUrl: 'https://plane.example/mc/mcp', credential: 'token'},
                record: async payload => {calls.push(payload); return {status: 'recorded'}}
            });

        expect(result).toMatchObject({
            status: 'skipped',
            reason: 'the hook injected no turn-presence deadline: re-project the seat\'s hooks if this copy predates its runtime'
        });
        expect(calls, 'nothing is sent without a deadline').toHaveLength(0)
    });

    test('the projected hook resolves its plane from the runtime\'s seat config, not from its own location', () => {
        // Asserted on the projected BYTES rather than by executing readPlaneConfig(), which would
        // boot the config singleton inside a unit run (seatConfig.spec reads it in a child). What
        // matters structurally is that the only thing the endpoint is derived from is the config.
        const contents = renderProjection(HOOK_SOURCE, REPO_ROOT).contents;

        expect(contents).toContain(`from '${path.join(REPO_ROOT, 'ai/scripts/lifecycle/hooks/seatConfig.mjs')}'`);

        // No self-location derivation. These are the constructs that produced the original defect.
        expect(contents).not.toMatch(/import\.meta\.url[^\n]*\b(dirname|resolve|join)\b/);
        expect(contents).not.toMatch(/\bprocess\.cwd\(\)/)
    })
});

/**
 * Presence is never a precondition, so no tool call waits on its progress beacon. The harness enforces no
 * timeout on an async hook, which leaves the writer's own deadline as the only bound — a `timeout` on the
 * entry would read as one. The start stays in the prompt's path: it opens the turn's interval, and a start
 * landing after the turn completed would open one for a finished turn.
 */
test.describe('turnPresenceHook — progress runs in the background, start before the turn can complete', () => {
    const
        presenceEntries = events => Object.entries(events).flatMap(([event, buckets]) =>
            buckets.flatMap(bucket => bucket.hooks.filter(entry => entry.command.includes(PRESENCE)).map(entry => ({event, entry})))),
        commandFor      = action => `/usr/bin/env node "$(git rev-parse --show-toplevel)${PRESENCE}" ${action}`;

    test('progress is async with no timeout; start and the failed turn\'s terminal are synchronous within their 2 s bound; all keep their commands', () => {
        const byEvent = Object.fromEntries(presenceEntries(MANIFEST.events).map(({event, entry}) => [event, entry]));

        expect(Object.keys(byEvent).sort()).toEqual(['PostToolUse', 'StopFailure', 'UserPromptSubmit']);

        // A failed turn never reaches `add_memory`, which closes a turn on the server.
        expect(byEvent.StopFailure.async, 'an async terminal can land after the next turn started').toBeUndefined();
        expect(byEvent.StopFailure.timeout).toBe(2);
        expect(byEvent.StopFailure.command).toBe(commandFor('terminal'));

        expect(byEvent.PostToolUse.async, 'PostToolUse would block every tool call on presence').toBe(true);
        expect('timeout' in byEvent.PostToolUse, 'PostToolUse carries a timeout the harness never enforces').toBe(false);
        expect(byEvent.PostToolUse.command).toBe(commandFor('progress'));

        expect(byEvent.UserPromptSubmit.async, 'an async start can land after its turn completed').toBeUndefined();
        expect(byEvent.UserPromptSubmit.timeout).toBe(2);
        expect(byEvent.UserPromptSubmit.command).toBe(commandFor('start'))
    });

    test('a seat\'s synchronous progress entry is replaced by the async one on reconciliation; start stays synchronous', () => {
        const
            operator   = {command: 'echo operator-hook', type: 'command'},
            sync       = action => ({command: commandFor(action), timeout: 2, type: 'command'}),
            {settings} = reconcileClaudeEvents({
                isOwned : command => command.includes(PRESENCE),
                manifest: MANIFEST,
                settings: {hooks: {
                    PostToolUse     : [{hooks: [sync('progress'), operator]}],
                    UserPromptSubmit: [{hooks: [sync('start')]}]
                }}
            }),
            byEvent    = Object.fromEntries(presenceEntries(settings.hooks).map(({event, entry}) => [event, entry]));

        expect(presenceEntries(settings.hooks)).toHaveLength(3);
        expect(byEvent.PostToolUse.async).toBe(true);
        expect('timeout' in byEvent.PostToolUse).toBe(false);
        expect(byEvent.UserPromptSubmit).toEqual({type: 'command', command: commandFor('start'), timeout: 2});
        // A seat projected before StopFailure was wired has no entry there; reconciliation adds the synchronous terminal.
        expect(byEvent.StopFailure).toEqual({type: 'command', command: commandFor('terminal'), timeout: 2});
        expect(settings.hooks.PostToolUse.flatMap(bucket => bucket.hooks)).toContainEqual(operator)
    })
});

/**
 * A synchronous hook the harness kills at its registered timeout never reaches its own named skip: the
 * kill is the silent failure. So each presence hook names its registration, the deadline it spends must
 * leave the hook process its share of it, and a configured value that does not is refused by name
 * (`seatConfig.spec`). A named registration and the harness config holding the real one drift silently,
 * so they are held equal here.
 */
test.describe('turnPresenceHook — the writer\'s deadline fits inside every synchronous registration', () => {
    test('each presence hook names its harness\'s registration, and the default deadline leaves every hook process its share', async () => {
        const
            memoryCoreConfig         = (await import('../../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default,
            deadlineMs               = memoryCoreConfig.turnPresence.hookWriteTimeoutMs,
            {SYNC_REGISTRATION_MS}   = await projectedAt('registration-claude'),
            {PROMPT_REGISTRATION_MS} = await projectedAt('registration-codex', 'codex'),
            {REGISTRATION_MS}        = await projectedAt('registration-kimi', 'kimi'),
            claudeStart              = MANIFEST.events.UserPromptSubmit.flatMap(bucket => bucket.hooks).find(entry => entry.command.includes(PRESENCE)),
            codexConfig              = JSON.parse(fs.readFileSync(path.join(HOOKS_DIR, 'codex/hooks.json'), 'utf8')),
            codexPrompt              = (codexConfig.hooks ?? codexConfig).UserPromptSubmit.flatMap(bucket => bucket.hooks ?? [bucket]).find(entry => entry.command.includes('codex-context.mjs')),
            {files}                  = generateKimiSeatConfig({
                agentosRuntimeRoot: '/runtime', targetRepoRoot: '/repo', seatEnvFile: '/seat.env', kimiHome: '/kimi-home', memoryDir: '/memory', nodeBinary: '/node'
            }),
            kimiToml                 = files.find(file => file.path.endsWith('config.toml')).content,
            kimiTimeouts             = [...kimiToml.matchAll(/command = '[^']*turnPresenceHook\.mjs'\ntimeout = (\d+)/g)].map(match => Number(match[1]));

        expect(claudeStart.async, 'Claude\'s start is synchronous').toBeUndefined();
        expect(claudeStart.timeout * 1000, 'Claude\'s start').toBe(SYNC_REGISTRATION_MS);
        expect(codexPrompt.timeout * 1000, 'Codex\'s prompt hook').toBe(PROMPT_REGISTRATION_MS);
        expect(kimiTimeouts, 'Kimi registers presence on five events, all synchronous').toHaveLength(5);
        kimiTimeouts.forEach(timeout => expect(timeout * 1000, 'a Kimi presence hook').toBe(REGISTRATION_MS));

        [SYNC_REGISTRATION_MS, PROMPT_REGISTRATION_MS, REGISTRATION_MS].forEach(registrationMs =>
            expect(deadlineMs, `the default deadline inside ${registrationMs} ms`).toBeLessThanOrEqual(registrationMs - HOOK_PROCESS_SHARE_MS))
    });

    test('the Claude hook spends the async deadline on exactly the actions its manifest registers async', async () => {
        const
            {ASYNC_ACTIONS} = await projectedAt('async-actions'),
            registered      = Object.values(MANIFEST.events)
                .flatMap(buckets => buckets.flatMap(bucket => bucket.hooks))
                .filter(entry => entry.command.includes(PRESENCE))
                .map(entry => [entry.command.split(' ').at(-1), entry.async === true]);

        expect(registered.length).toBeGreaterThan(0);
        registered.forEach(([action, async]) => expect(ASYNC_ACTIONS.has(action), action).toBe(async));
        expect([...ASYNC_ACTIONS].every(action => registered.some(([registeredAction]) => registeredAction === action))).toBe(true)
    })
});

/**
 * The deadline exists so a plane that does not answer costs a bounded wait and says so. Spent, it must
 * surface as the hook's named warning on stderr, where the harness captures it, while the hook still
 * exits 0: presence never fails a session, and it is never silent either.
 */
test.describe('turnPresenceHook — a spent deadline is a visible skip, never a silent one', () => {
    // both leaves are set to distinct values in every run, so the warning names which one was spent
    for (const [action, spentMs] of [['start', 200], ['progress', 300]]) {
        test(`${action}: a plane that accepts the connection and never answers ends in a named warning on its own deadline, and the hook exits 0`, async () => {
            const
                plane    = await listenSilently(),
                {target} = projectInto('deadline');

            try {
                const {code, stderr} = await runHook(target, {args: [action], env: {
                    NEO_SEAT_PLANE_BASE                          : plane.baseUrl,
                    NEO_TURN_PRESENCE_HOOK_WRITE_TIMEOUT_MS      : '200',
                    NEO_TURN_PRESENCE_ASYNC_HOOK_WRITE_TIMEOUT_MS: '300'
                }});

                expect(code).toBe(0);
                expect(stderr).toMatch(new RegExp(`\\[WARN\\] \\[turn-presence\\] not recorded — turn-presence threw: turn-presence MCP connect timed out with \\d+ms left of the ${spentMs}ms deadline`))
            } finally {
                await plane.close()
            }
        })
    }
});

/**
 * A configured synchronous deadline is checked against the registration of the hook that spends it. One
 * that does not fit is refused before the plane is dialled, and the refusal is the hook's named warning:
 * the alternative is a harness kill that reports nothing.
 */
test.describe('turnPresenceHook — a synchronous deadline that cannot fit its registration is refused by name', () => {
    for (const [harness, registrationMs, warning, run] of [
        ['claude', 2000,  '[WARN] [turn-presence] not recorded — ', {args: ['start']}],
        ['codex',  10000, '[WARN] [turn-presence] not recorded — ', {}],
        ['kimi',   5000,  'kimi turnPresenceHook: not recorded — ', {stdin: JSON.stringify({hook_event_name: 'UserPromptSubmit'})}]
    ]) {
        test(`${harness}: a 15000 ms deadline is refused against its ${registrationMs} ms registration, the plane is never dialled, and the hook exits 0`, async () => {
            const
                plane         = await listenSilently(),
                {dir, target} = projectInto(`oversized-${harness}`, harness);

            try {
                const {code, stderr} = await runHook(target, {...run, env: {
                    NEO_AI_DAEMON_DIR                      : path.join(dir, 'daemon'),
                    NEO_SEAT_PLANE_BASE                    : plane.baseUrl,
                    NEO_TURN_PRESENCE_HOOK_WRITE_TIMEOUT_MS: '15000'
                }});

                expect(code).toBe(0);
                expect(stderr).toContain(
                    `${warning}turn-presence threw: the synchronous turn-presence deadline (15000 ms) does not fit this hook's ` +
                    `${registrationMs} ms registration; set NEO_TURN_PRESENCE_HOOK_WRITE_TIMEOUT_MS to at most ${registrationMs - HOOK_PROCESS_SHARE_MS} ms`
                );
                expect(plane.connections(), 'a refused deadline never dials the plane').toBe(0)
            } finally {
                await plane.close()
            }
        })
    }
});

/**
 * Codex's prompt hook loads the seat's context whatever presence does, and a write that did not record
 * says so on stderr, in the Claude hook's words, instead of being swallowed. Its stdout is the context
 * alone: Codex injects it into the prompt.
 */
test.describe('codex-context — the prompt\'s context loads whatever presence does, and a failed write is named', () => {
    const CONTEXT = 'context the seat authors for every prompt';

    /**
     * @summary Projects the Codex hook with the target-authored context file beside it.
     * @param {String} label
     * @returns {{dir: String, target: String}}
     */
    function projectCodex(label) {
        const projection = projectInto(label, 'codex');

        fs.writeFileSync(path.join(projection.dir, '.codex/CODEX.md'), `${CONTEXT}\n`, 'utf8');

        return projection
    }

    test('a plane that never answers ends in the named warning on the synchronous deadline; the context still loads and the hook exits 0', async () => {
        const
            plane         = await listenSilently(),
            {dir, target} = projectCodex('codex-silent');

        try {
            const {code, stderr, stdout} = await runHook(target, {env: {
                NEO_AI_DAEMON_DIR                      : path.join(dir, 'daemon'),
                NEO_SEAT_PLANE_BASE                    : plane.baseUrl,
                NEO_TURN_PRESENCE_HOOK_WRITE_TIMEOUT_MS: '200'
            }});

            expect(code).toBe(0);
            expect(stderr).toMatch(/\[WARN\] \[turn-presence\] not recorded — turn-presence threw: turn-presence MCP connect timed out with \d+ms left of the 200ms deadline/);
            expect(stdout).toBe(`${CONTEXT}\n`)
        } finally {
            await plane.close()
        }
    });

    test('a plane that answers records the start under the seat\'s identity and bearer; the context loads and nothing is warned', async () => {
        const
            plane         = await startPresencePlane(),
            {dir, target} = projectCodex('codex-answers');

        try {
            const {code, stderr, stdout} = await runHook(target, {env: {
                NEO_AI_DAEMON_DIR  : path.join(dir, 'daemon'),
                NEO_SEAT_PLANE_BASE: plane.baseUrl
            }});

            expect(code).toBe(0);
            expect(stderr, 'a recorded write warns nothing').not.toContain('[turn-presence]');
            expect(stdout).toBe(`${CONTEXT}\n`);
            expect(plane.calls).toEqual([{action: 'start', note: 'codex UserPromptSubmit', source: 'codex-user-prompt-submit'}]);
            expect(plane.headers.length).toBeGreaterThan(0);
            plane.headers.forEach(header => expect(header).toEqual({authorization: 'Bearer seat-plane-pat', identity: 'AGENT:neo-opus-grace'}))
        } finally {
            await plane.close()
        }
    })
});

test.describe('the Claude hook\'s capacity reading', () => {
    const profiles = [];

    /**
     * @summary A throwaway Desktop user-data directory, located the way the hook locates the real one.
     * @param {Object[]|String} [samples] The usage samples, raw file text, or nothing for no file.
     * @returns {{env: Object}}
     */
    const makeProfile = samples => {
        const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-capacity-'));

        profiles.push(userData);

        if (samples !== undefined) {
            fs.writeFileSync(path.join(userData, 'plan-usage-history.json'), typeof samples === 'string' ? samples : JSON.stringify({version: 2, samples}))
        }

        return {env: {CLAUDE_CODE_EXECPATH: path.join(userData, 'claude-code', '2.1.0', 'build', 'claude.app', 'Contents', 'MacOS', 'claude')}}
    };

    test.afterAll(() => profiles.forEach(dir => fs.rmSync(dir, {recursive: true, force: true})));

    test('the newest Desktop usage sample becomes a reading whose pool key is an opaque hash of the account', () => {
        const
            account = '00000000-0000-4000-8000-00000000c0de',
            {env}   = makeProfile([
                {t: Date.parse('2026-06-19T05:00:00.000Z'), org: account, u: {fh: 19, sd: 90}},
                {t: Date.parse('2026-06-19T01:00:00.000Z'), org: account, u: {fh: 5,  sd: 70}}
            ]),
            reading = readClaudeUsageCapacity({env});

        expect(reading).toEqual({
            observedAt: '2026-06-19T05:00:00.000Z',
            source    : 'claude-desktop-usage-history',
            windows   : [{kind: 'five-hour', percentUsed: 19}, {kind: 'weekly', percentUsed: 90}],
            poolKey   : crypto.createHash('sha256').update(account).digest('hex').slice(0, 32)
        });
        // The account key never leaves the seat.
        expect(JSON.stringify(reading)).not.toContain(account)
    });

    test('a live hook has no CLAUDE_CODE_EXECPATH and finds the sample through the CLI above it', () => {
        const
            {env: {CLAUDE_CODE_EXECPATH: cli}} = makeProfile([{t: Date.parse('2026-06-19T05:00:00.000Z'), u: {sd: 12}}]),
            ancestry                           = {pid: 40, processOf: pid => pid === 40 ? {ppid: 30, execPath: '/bin/sh'} : {ppid: 1, execPath: cli}};

        expect(readClaudeUsageCapacity({env: {}, ancestry}).windows).toEqual([{kind: 'weekly', percentUsed: 12}])
    });

    test('outside the Desktop app, or without a usable sample, the seat sends no reading', () => {
        expect(readClaudeUsageCapacity({env: {}, ancestry: {processOf: () => null}})).toBeNull();
        expect(readClaudeUsageCapacity(makeProfile())).toBeNull();
        expect(readClaudeUsageCapacity(makeProfile('{not json'))).toBeNull();
        expect(readClaudeUsageCapacity(makeProfile([]))).toBeNull();
        expect(readClaudeUsageCapacity(makeProfile([{t: Date.parse('2026-06-19T05:00:00.000Z'), u: {}}]))).toBeNull()
    });

    test('the reading rides on the turn\'s start only', async () => {
        const
            calls    = [],
            capacity = {source: 'spec', windows: [{kind: 'weekly', percentUsed: 1}]},
            common   = {
                capacity,
                deadlineMs: 500,
                env       : {NEO_AGENT_IDENTITY: 'AGENT:neo-opus-grace'},
                plane     : {baseUrl: 'http://plane.test/mc/mcp', credential: ''},
                record    : async args => {calls.push(args); return {status: 'recorded'}}
            };

        await recordClaudeTurnPresence({...common, actionArg: 'start'});
        await recordClaudeTurnPresence({...common, actionArg: 'progress'});

        expect([...CAPACITY_ACTIONS]).toEqual(['start']);
        expect(calls.map(call => [call.action, call.capacity])).toEqual([['start', capacity], ['progress', undefined]])
    });

    test('a walk that spends its budget costs the reading, never the registration: start still reaches the writer', async () => {
        let clock = 0;

        const
            calls                              = [],
            {env: {CLAUDE_CODE_EXECPATH: cli}} = makeProfile([{t: Date.parse('2026-06-19T05:00:00.000Z'), u: {sd: 12}}]),
            // Every read answers within its own limit. The CLI is the fourth ancestor.
            ancestry                           = {pid: 40, now: () => clock, processOf: pid => {
                clock += ANCESTRY_BUDGET_MS / 3;
                return {ppid: pid - 1, execPath: pid === 37 ? cli : '/bin/sh'}
            }};

        await recordClaudeTurnPresence({
            actionArg : 'start',
            ancestry,
            deadlineMs: 1500,
            env       : {NEO_AGENT_IDENTITY: 'AGENT:neo-opus-grace'},
            plane     : {baseUrl: 'http://plane.test/mc/mcp', credential: ''},
            record    : async args => {calls.push(args); return {status: 'recorded'}}
        });

        expect(clock).toBe(ANCESTRY_BUDGET_MS);
        expect(calls.map(({action, capacity, deadlineMs}) => [action, capacity, deadlineMs])).toEqual([['start', undefined, 1500]]);
        // The walk spends the hook process's own share of the registration, and leaves it room to boot.
        expect(ANCESTRY_BUDGET_MS).toBeLessThan(HOOK_PROCESS_SHARE_MS / 2)
    });

    test('an actual StopFailure hard quota reports capacity without a stored turn or model tokens; transient 429 does not', async () => {
        const calls  = [], now = '2026-12-24T11:00:00.000Z',
              common = {
                  deadlineMs:500, env:{NEO_AGENT_IDENTITY:'AGENT:neo-opus-grace'},
                  plane:{baseUrl:'http://plane.test/mc/mcp',credential:''},
                  readSeat:async()=>({identity:'AGENT:neo-opus-grace'}),
                  timeZone:'Europe/Berlin',now,
                  record:async args=>{calls.push(args);return {status:'recorded'}},
                  turnStore:{read:()=>null,write:()=>{},remove:()=>{}}
              },
              hookPayload = {hook_event_name:'StopFailure',session_id:'quota-session',error:'rate_limit',error_details:'429 Too Many Requests'};
        await recordClaudeTurnPresence({...common,hookPayload:{...hookPayload,last_assistant_message:'API Error: Rate limit reached'}});
        expect(calls).toHaveLength(0);
        await recordClaudeTurnPresence({...common,hookPayload:{...hookPayload,last_assistant_message:"You've hit your limit · resets 3pm (Europe/Berlin)"}});
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({action:'capacity',capacity:{source:'claude-rate-limit-observer',observedAt:now,
            windows:[{kind:'seat-quota',percentUsed:100,resetsAt:'2026-12-24T14:00:00.000Z'}]}});
        expect(calls[0].terminalState).toBeUndefined();
        expect(calls[0].turnId).toBeUndefined();
        expect(JSON.stringify(calls[0])).not.toContain('hit your limit');
        await recordClaudeTurnPresence({...common,turnStore:{...common.turnStore,read:()=> 'turn-actual'},
            hookPayload:{...hookPayload,last_assistant_message:"You've hit your limit."}});
        expect(calls[1]).toMatchObject({action:'terminal',turnId:'turn-actual',terminalState:'aborted',
            capacity:{windows:[{kind:'seat-quota',percentUsed:100}]}});
        expect(calls[1].capacity.windows[0].resetsAt).toBeUndefined();
    });

    test('an explicit fixed weekly rule fills only a full Claude week, never the five-hour window',async()=>{
        const calls = [],sample= {source:'claude-desktop-usage-history',observedAt:'2026-12-24T11:00:00.000Z',
            windows:[{kind:'five-hour',percentUsed:100},{kind:'weekly',percentUsed:100}]};
        await recordClaudeTurnPresence({actionArg:'start',capacity:sample,deadlineMs:500,
            env:{NEO_AGENT_IDENTITY:'AGENT:neo-opus-grace'},plane:{baseUrl:'http://plane.test/mc/mcp',credential:''},
            readWeeklyResetRule:async()=> 'Mon 09:00 Europe/Berlin',record:async args=>{calls.push(args);return {status:'recorded'}}});
        expect(calls[0].capacity.windows).toEqual([{kind:'five-hour',percentUsed:100},
            {kind:'weekly',percentUsed:100,resetsAt:'2026-12-28T08:00:00.000Z'}]);
    });

    test('a StopFailure closes the failed turn as aborted and names its error', async () => {
        const calls = [];

        await recordClaudeTurnPresence({
            actionArg  : 'terminal',
            deadlineMs : 500,
            env        : {NEO_AGENT_IDENTITY: 'AGENT:neo-opus-grace'},
            hookPayload: {session_id: 'session-a', hook_event_name: 'StopFailure', error: 'authentication_failed', last_assistant_message: 'Invalid API key'},
            plane      : {baseUrl: 'http://plane.test/mc/mcp', credential: ''},
            readSeat   : async () => ({identity: 'AGENT:neo-opus-grace'}),
            record     : async args => {calls.push(args); return {status: 'recorded'}},
            turnStore  : {read: () => 'turn-1', write: () => {}, remove: () => {}}
        });

        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({action: 'terminal', terminalState: 'aborted', source: 'claude-stop-failure', note: 'claude StopFailure authentication_failed', turnId: 'turn-1'});
        expect(calls[0].capacity).toBeUndefined()
    })
});

/**
 * Without a turn id the plane joins the seat's newest turn. A session that lost the seat to one prompted later
 * would then close or extend the newer session's turn, and the seat would read idle mid-turn.
 */
test.describe('turnPresenceHook — a session names its own turn', () => {
    const EVENTS = {start: 'UserPromptSubmit', progress: 'PostToolUse', terminal: 'StopFailure'};

    const memoryStore = () => {
        const ids = new Map();

        return {ids, read: id => ids.get(id) ?? null, write: (id, turnId) => ids.set(id, turnId), remove: id => ids.delete(id)}
    };

    const emit = (turnStore, calls, sessionId, actionArg) => recordClaudeTurnPresence({
        actionArg,
        capacity   : null,
        deadlineMs : 500,
        env        : {NEO_AGENT_IDENTITY: 'AGENT:neo-opus-grace'},
        hookPayload: {session_id: sessionId, hook_event_name: EVENTS[actionArg], ...(actionArg === 'terminal' ? {error: 'authentication_failed'} : {})},
        mintTurnId : () => `turn-of-${sessionId}`,
        plane      : {baseUrl: 'http://plane.test/mc/mcp', credential: ''},
        readSeat   : async () => ({identity: 'AGENT:neo-opus-grace'}),
        record     : async args => {calls.push(args); return {status: 'recorded'}},
        turnStore
    });

    test('a failed turn in a session that lost the seat closes its own turn, never the newer session\'s', async () => {
        const turnStore = memoryStore(), calls = [];

        await emit(turnStore, calls, 'session-a', 'start');
        await emit(turnStore, calls, 'session-b', 'start');
        await emit(turnStore, calls, 'session-a', 'progress');
        await emit(turnStore, calls, 'session-a', 'terminal');

        expect(calls.map(call => [call.action, call.turnId])).toEqual([
            ['start',    'turn-of-session-a'],
            ['start',    'turn-of-session-b'],
            ['progress', 'turn-of-session-a'],
            ['terminal', 'turn-of-session-a']
        ]);
        expect([...turnStore.ids]).toEqual([['session-b', 'turn-of-session-b']])
    });

    test('a failed turn whose stored id is missing or unreadable closes nothing, so the newer session\'s turn stays open', async () => {
        for (const lose of [file => fs.rmSync(file), file => fs.writeFileSync(file, '{not json')]) {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-store-')), turnStore = sessionTurnStore(dir), calls = [];

            try {
                await emit(turnStore, calls, 'session-a', 'start');
                lose(path.join(dir, 'session-a.json'));
                await emit(turnStore, calls, 'session-b', 'start');

                expect(await emit(turnStore, calls, 'session-a', 'terminal')).toMatchObject({status: 'skipped'});
                expect(calls.map(call => [call.action, call.turnId])).toEqual([['start', 'turn-of-session-a'], ['start', 'turn-of-session-b']]);
                expect(turnStore.read('session-b')).toBe('turn-of-session-b')
            } finally {
                fs.rmSync(dir, {force: true, recursive: true})
            }
        }
    });

    test('progress with no stored turn id still joins the newest turn, as before', async () => {
        const calls = [];

        await emit(memoryStore(), calls, 'session-a', 'progress');

        expect(calls).toHaveLength(1);
        expect(calls[0].turnId).toBeUndefined()
    });

    test('the default store keeps one file per session in the directory it is given', () => {
        const dir   = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-store-')),
              store = sessionTurnStore(dir);

        try {
            store.write('session/a', 'turn-1');
            expect(store.read('session/a')).toBe('turn-1');
            expect(fs.readdirSync(dir)).toEqual([`${encodeURIComponent('session/a')}.json`]);

            store.remove('session/a');
            expect(store.read('session/a')).toBeNull()
        } finally {
            fs.rmSync(dir, {force: true, recursive: true})
        }
    });

    test('stamps writerKey from readSeat on every path, pins production identity parity with writerStampHook, and never leaks secrets to stderr (#1841)', async () => {
        const calls = [];

        await recordClaudeTurnPresence({
            actionArg  : 'progress',
            deadlineMs : 500,
            env        : {NEO_AGENT_IDENTITY: 'AGENT:ignored-env-identity'},
            hookPayload: {hook_event_name: 'PostToolUse', session_id: 'secret-session-1'},
            plane      : {baseUrl: 'http://plane.test/mc/mcp', credential: ''},
            readSeat   : async () => ({identity: '@neo-opus-grace'}),
            record     : async args => {calls.push(args); return {status: 'recorded'}},
            turnStore  : memoryStore()
        });

        await recordClaudeTurnPresence({
            actionArg  : 'progress',
            deadlineMs : 500,
            env        : {NEO_AGENT_IDENTITY: 'AGENT:ignored-env-identity'},
            hookPayload: {hook_event_name: 'PostToolUse'},
            plane      : {baseUrl: 'http://plane.test/mc/mcp', credential: ''},
            readSeat   : async () => ({identity: '@neo-opus-grace'}),
            record     : async args => {calls.push(args); return {status: 'recorded'}},
            turnStore  : memoryStore()
        });

        expect(calls[0].writerKey).toBe(decideWriterStamp({
            identity : '@neo-opus-grace',
            payload  : {hook_event_name: 'PreToolUse', session_id: 'secret-session-1', tool_input: {prompt: 'p'}},
            turnStore: {read: () => 'turn-1'}
        }).hookSpecificOutput.updatedInput.writerKey);
        expect('writerKey' in calls[1]).toBe(false);

        // Pin the production main() path end-to-end against readSeatConfig() and writerStampHook.mjs.
        const
            presencePlane = await startPresencePlane(),
            stampHook     = path.join(HOOKS_DIR, 'claude/writerStampHook.mjs'),
            {target}      = projectInto('writer-key-prod-parity'),
            prodSession   = `prod-parity-${process.pid}`,
            env           = {
                NEO_AI_DAEMON_DIR   : path.join(path.dirname(target), 'daemon'),
                NEO_SEAT_PLANE_BASE : presencePlane.baseUrl,
                TMPDIR              : path.dirname(target),
                UNIT_TEST_MODE      : 'true',
                NEO_AGENT_IDENTITY  : 'AGENT:neo-opus-grace',
                NEO_MCP_REMOTE_TOKEN: 'seat-plane-pat'
            };

        try {
            const startRes = await runHook(target, {
                args : ['start'],
                stdin: JSON.stringify({hook_event_name: 'UserPromptSubmit', session_id: prodSession}),
                env
            });
            expect(startRes.code, startRes.stderr).toBe(0);

            const {spawnSync} = await import('node:child_process');
            const stampRes    = spawnSync(process.execPath, [stampHook], {
                input   : JSON.stringify({
                    hook_event_name: 'PreToolUse',
                    session_id     : prodSession,
                    tool_name      : 'mcp__neo-mjs-memory-core__add_memory',
                    tool_input     : {prompt: 'p', response: 'r', decisionContext: 'd'}
                }),
                encoding: 'utf8',
                env     : {PATH: process.env.PATH, ...env}
            });

            expect(stampRes.status, stampRes.stderr).toBe(0);
            expect(presencePlane.calls).toHaveLength(1);
            expect(presencePlane.calls[0].writerKey).toBe(
                JSON.parse(stampRes.stdout).hookSpecificOutput.updatedInput.writerKey
            );
        } finally {
            await presencePlane.close()
        }

        const plane = await listenSilently(), {target: leakTarget} = projectInto('writer-key-stderr');

        try {
            const {code, stderr} = await runHook(leakTarget, {
                args : ['progress'],
                stdin: JSON.stringify({hook_event_name: 'PostToolUse', session_id: 'secret-session-1'}),
                env  : {NEO_SEAT_PLANE_BASE: plane.baseUrl, NEO_TURN_PRESENCE_ASYNC_HOOK_WRITE_TIMEOUT_MS: '150'}
            });

            expect(code).toBe(0);
            expect(stderr).toContain('[WARN] [turn-presence] not recorded');
            expect(stderr).not.toContain('secret-session-1');
            expect(stderr).not.toContain(deriveWriterKey('AGENT:neo-opus-grace', 'secret-session-1'))
        } finally {
            await plane.close()
        }
    })
});
