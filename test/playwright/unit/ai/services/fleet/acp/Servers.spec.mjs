import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpSeatServersTest'}
});

import {test, expect}        from '@playwright/test';
import {execFileSync, spawn} from 'node:child_process';
import crypto                from 'node:crypto';
import fs                    from 'node:fs';
import os                    from 'node:os';
import path                  from 'node:path';
import {fileURLToPath}       from 'node:url';
import Neo                   from 'neo.mjs/src/Neo.mjs';
import * as core             from 'neo.mjs/src/core/_export.mjs';
import Seat                  from '../../../../../../../ai/services/fleet/acp/Seat.mjs';
import {
    BRIDGE_ENTRYPOINT,
    SERVER_USAGE_STATES,
    WORKING_RULES_URI,
    buildWorkingRulesBlocks,
    createSecretStreamRedactor,
    matchCalledMcpServer,
    planToAcpMcpServers,
    redactSecrets,
    summarizeServerUsage
}                                           from '../../../../../../../ai/services/fleet/acp/servers.mjs';
import {readTranscript}                  from '../../../../../../../ai/services/fleet/acp/transcriptStore.mjs';
import {createManagedAgentWorkspacePlan} from '../../../../../../../ai/services/fleet/managedAgentWorkspacePlan.mjs';
import {REMOTE_MCP_CREDENTIAL_ENV_VAR}   from '../../../../../../../ai/services/fleet/mcpServers.mjs';

const
    AGENT        = fileURLToPath(new URL('../fixtures/acpServersAgent.mjs', import.meta.url)),
    REPO_ROOT    = fileURLToPath(new URL('../../../../../../../', import.meta.url)),
    FOUR_SERVERS = ['memory-core', 'knowledge-base', 'neural-link', 'github-workflow'],
    RESOURCES    = {
        'memory-core'   : {url: 'http://127.0.0.1:3102/mc/mcp'},
        'knowledge-base': {url: 'http://127.0.0.1:3102/kb/mcp'}
    },
    sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

/**
 * @summary Snapshot every file and directory beneath `root` excluding `skipDir`, so tests can prove
 * zero writes outside the seat's own folder.
 * @param {String} root
 * @param {String} skipDir
 * @returns {Object[]}
 */
function snapshotOutside(root, skipDir) {
    const
        entries = [],
        skipAbs = path.resolve(skipDir),
        walk    = current => {
            for (const name of fs.readdirSync(current).sort()) {
                const full = path.join(current, name);

                if (path.resolve(full) === skipAbs) continue;

                const stat = fs.lstatSync(full);

                if (stat.isDirectory()) {
                    entries.push({kind: 'dir', path: path.relative(root, full)});
                    walk(full)
                } else {
                    entries.push({
                        kind  : 'file',
                        mtime : stat.mtimeMs,
                        path  : path.relative(root, full),
                        sha256: sha256(fs.readFileSync(full))
                    })
                }
            }
        };

    walk(root);

    return entries
}

/**
 * @summary Pure unit coverage for `ai/services/fleet/acp/servers.mjs` (AC-1 combinations, bridge env isolation,
 * working rules formatting, server usage matching, and redaction).
 */
test.describe('ai/services/fleet/acp/servers (pure)', () => {
    const
        token       = 'neo_seat_tok_secret_alpha_999',
        ghToken     = 'ghp_seat_secret_github_777',
        bridgeToken = 'nl_bridge_secret_555';

    test('AC-1: translates all 16 combinations of the four servers for HTTP-capable, stdio-only, and neither-capable agents', () => {
        for (let mask = 0; mask < 16; mask++) {
            const mcpMatrix = {
                'memory-core'    : Boolean(mask & 1),
                'knowledge-base' : Boolean(mask & 2),
                'neural-link'    : Boolean(mask & 4),
                'github-workflow': Boolean(mask & 8),
                'gitlab-workflow': false
            };

            const
                enabledKeys = FOUR_SERVERS.filter(key => mcpMatrix[key]),
                plan        = {
                    agentId    : '@neo-gemini-maryam',
                    envByServer: {
                        'github-workflow': {GH_TOKEN: ghToken, UNLISTED_SECRET: 'must-drop'},
                        'neural-link'    : {NEO_FLEET_BRIDGE_TOKEN: bridgeToken, NEO_NL_PORT: '8081'}
                    },
                    mcpMatrix,
                    resources  : RESOURCES
                };

            // 1. Agent supports HTTP + stdio
            const httpEntries = planToAcpMcpServers({
                agentosRuntimeRoot: REPO_ROOT,
                capabilities      : {mcpCapabilities: {http: true}},
                plan,
                token
            });

            expect(httpEntries.map(entry => entry.name)).toEqual(enabledKeys.map(key => `neo-mjs-${key}`));

            for (const entry of httpEntries) {
                if (entry.name === 'neo-mjs-memory-core' || entry.name === 'neo-mjs-knowledge-base') {
                    expect(entry.type).toBe('http');
                    expect(entry.url).toBe(RESOURCES[entry.name.replace('neo-mjs-', '')].url);
                    expect(entry.headers).toEqual([{name: 'Authorization', value: `Bearer ${token}`}])
                } else {
                    expect(entry.type).toBeUndefined();
                    expect(entry.command).toBe(process.execPath);
                    expect(entry.args.join(' ')).not.toContain(token);
                    expect(entry.env.some(v => v.name === REMOTE_MCP_CREDENTIAL_ENV_VAR || v.value === token)).toBe(false);
                    expect(entry.env.some(v => v.name === 'UNLISTED_SECRET')).toBe(false);
                    expect(entry.env).toContainEqual({name: 'NEO_AGENT_IDENTITY', value: '@neo-gemini-maryam'});

                    if (entry.name === 'neo-mjs-neural-link') {
                        expect(entry.args).toEqual([
                            path.join(REPO_ROOT, 'ai/mcp/server/neural-link/mcp-server.mjs'),
                            '--cwd',
                            REPO_ROOT
                        ]);
                        expect(entry.env).toContainEqual({name: 'NEO_NL_PORT', value: '8081'});
                        expect(entry.env).toContainEqual({name: 'NEO_FLEET_BRIDGE_TOKEN', value: bridgeToken});
                        expect(entry.env.some(v => v.name === 'GH_TOKEN')).toBe(false)
                    } else if (entry.name === 'neo-mjs-github-workflow') {
                        expect(entry.args).toEqual([
                            path.join(REPO_ROOT, 'ai/mcp/server/github-workflow/mcp-server.mjs')
                        ]);
                        expect(entry.env).toContainEqual({name: 'GH_TOKEN', value: ghToken});
                        expect(entry.env.some(v => v.name === 'NEO_FLEET_BRIDGE_TOKEN')).toBe(false)
                    }
                }
            }

            // 2. Agent supports stdio ONLY (no HTTP) -> remote servers ride stdioToStreamableHttp bridge
            const stdioOnlyEntries = planToAcpMcpServers({
                agentosRuntimeRoot: REPO_ROOT,
                capabilities      : {mcpCapabilities: {http: false}},
                plan,
                token
            });

            expect(stdioOnlyEntries.map(entry => entry.name)).toEqual(enabledKeys.map(key => `neo-mjs-${key}`));

            for (const entry of stdioOnlyEntries) {
                expect(entry.type).toBeUndefined();
                expect(entry.command).toBe(process.execPath);
                // Token NEVER crosses argv
                expect(entry.args.join(' ')).not.toContain(token);

                if (entry.name === 'neo-mjs-memory-core' || entry.name === 'neo-mjs-knowledge-base') {
                    const key = entry.name.replace('neo-mjs-', '');

                    expect(entry.args).toEqual([
                        path.join(REPO_ROOT, BRIDGE_ENTRYPOINT),
                        '--url',
                        RESOURCES[key].url,
                        '--token-env',
                        REMOTE_MCP_CREDENTIAL_ENV_VAR
                    ]);
                    expect(entry.env).toEqual([{name: REMOTE_MCP_CREDENTIAL_ENV_VAR, value: token}])
                } else {
                    expect(entry.env.some(v => v.value === token)).toBe(false)
                }
            }

            // 3. Agent supports NEITHER HTTP nor stdio -> refused with a sentence (except empty matrix)
            if (enabledKeys.length === 0) {
                expect(planToAcpMcpServers({
                    agentosRuntimeRoot: REPO_ROOT,
                    capabilities      : {mcpCapabilities: {http: false, stdio: false}},
                    plan,
                    token
                })).toEqual([])
            } else {
                let thrown = null;

                try {
                    planToAcpMcpServers({
                        agentosRuntimeRoot: REPO_ROOT,
                        capabilities      : {mcpCapabilities: {http: false, stdio: false}},
                        plan,
                        token
                    })
                } catch (error) {
                    thrown = error
                }

                expect(thrown).toBeInstanceOf(RangeError);
                expect(thrown.message).toMatch(/^The agent supports neither HTTP nor stdio MCP servers, so the seat cannot hand over .+\.$/);
                expect(thrown.message).not.toContain(token)
            }
        }
    });

    test('accepts a canonical ManagedAgentWorkspacePlan from createManagedAgentWorkspacePlan and GitLab forge plans', () => {
        const
            workspacePlan = createManagedAgentWorkspacePlan({
                agent    : {harnessType: 'codex', id: '@neo-gemini-maryam'},
                mcpMatrix: {
                    'memory-core'    : true,
                    'knowledge-base' : true,
                    'neural-link'    : true,
                    'github-workflow': true,
                    'gitlab-workflow': false
                },
                mcpTarget: {
                    credentialEnvVar: REMOTE_MCP_CREDENTIAL_ENV_VAR,
                    kind            : 'tenant',
                    resources       : RESOURCES
                }
            }),
            entries = planToAcpMcpServers({
                agentosRuntimeRoot: REPO_ROOT,
                capabilities      : {mcpCapabilities: {http: true}},
                plan              : workspacePlan,
                token
            });

        expect(entries.map(item => item.name)).toEqual([
            'neo-mjs-memory-core',
            'neo-mjs-knowledge-base',
            'neo-mjs-neural-link',
            'neo-mjs-github-workflow'
        ]);

        const gitlabEntries = planToAcpMcpServers({
            agentosRuntimeRoot: REPO_ROOT,
            capabilities      : {mcpCapabilities: {http: true}},
            envByServer       : {'gitlab-workflow': {NEO_GITLAB_PAT: 'glpat_secret_123'}},
            plan              : {
                agentId  : '@neo-gemini-maryam',
                forge    : 'gitlab',
                mcpMatrix: {'gitlab-workflow': true, 'memory-core': false, 'knowledge-base': false, 'neural-link': false},
                resources: RESOURCES
            }
        });

        expect(gitlabEntries).toEqual([{
            args   : [path.join(REPO_ROOT, 'ai/mcp/server/gitlab-workflow/mcp-server.mjs')],
            command: process.execPath,
            env    : [
                {name: 'NEO_AGENT_IDENTITY', value: '@neo-gemini-maryam'},
                {name: 'NEO_GITLAB_PAT',     value: 'glpat_secret_123'}
            ],
            name: 'neo-mjs-gitlab-workflow'
        }])
    });

    test('refuses stdio-only local servers when agent supports HTTP only (no stdio), with a sentence and no token', () => {
        expect(() => planToAcpMcpServers({
            agentosRuntimeRoot: REPO_ROOT,
            capabilities      : {mcpCapabilities: {http: true, stdio: false}},
            plan              : {
                mcpMatrix: {'github-workflow': false, 'knowledge-base': false, 'memory-core': true, 'neural-link': true},
                resources: RESOURCES
            },
            token
        })).toThrow(/The agent does not support stdio MCP servers, so the seat cannot hand over neo-mjs-neural-link\./);

        // Remote-only succeeds when HTTP is supported even without stdio
        const remoteOnly = planToAcpMcpServers({
            capabilities: {mcpCapabilities: {http: true, stdio: false}},
            plan        : {
                mcpMatrix: {'memory-core': true, 'knowledge-base': false, 'neural-link': false, 'github-workflow': false},
                resources: RESOURCES
            },
            token
        });

        expect(remoteOnly).toHaveLength(1);
        expect(remoteOnly[0].type).toBe('http')
    });

    test('formats working rules as embedded resource when advertised and text block otherwise', () => {
        expect(buildWorkingRulesBlocks('Follow AGENTS.md', {promptCapabilities: {embeddedContext: true}})).toEqual([{
            resource: {mimeType: 'text/markdown', text: 'Follow AGENTS.md', uri: WORKING_RULES_URI},
            type    : 'resource'
        }]);

        expect(buildWorkingRulesBlocks('Follow AGENTS.md', {})).toEqual([{
            text: 'Follow AGENTS.md',
            type: 'text'
        }]);

        expect(buildWorkingRulesBlocks('   ', {promptCapabilities: {embeddedContext: true}})).toEqual([])
    });

    test('matches MCP server tool calls at clean boundaries and reports usage states accurately', () => {
        const handedOver = [
            {key: 'memory-core', name: 'neo-mjs-memory-core', transport: 'http'},
            {key: 'neural-link', name: 'neo-mjs-neural-link', transport: 'stdio'}
        ];

        expect(matchCalledMcpServer({name: 'mcp__neo_mjs_memory_core__add_memory', sessionUpdate: 'tool_call'}, handedOver))
            .toBe('neo-mjs-memory-core');
        expect(matchCalledMcpServer({name: 'neo-mjs-neural-link/get_vdom', sessionUpdate: 'tool_call'}, handedOver))
            .toBe('neo-mjs-neural-link');
        expect(matchCalledMcpServer({name: 'read_file', sessionUpdate: 'tool_call', title: 'Read file'}, handedOver))
            .toBeNull();

        expect(summarizeServerUsage(handedOver, new Map()).state).toBe(SERVER_USAGE_STATES.HANDED_OVER_NOT_USED);
        expect(summarizeServerUsage(handedOver, new Map([['neo-mjs-memory-core', 1]])).state).toBe(SERVER_USAGE_STATES.PARTIALLY_USED);
        expect(summarizeServerUsage(handedOver, new Map([['neo-mjs-memory-core', 1], ['neo-mjs-neural-link', 2]])).state).toBe(SERVER_USAGE_STATES.USED);

        const scrubbed = redactSecrets({a: `Bearer ${token}`, b: [encodeURIComponent(token)]}, [token]);

        expect(JSON.stringify(scrubbed)).not.toContain(token);
        expect(scrubbed).toEqual({a: 'Bearer [REDACTED]', b: ['[REDACTED]']});

        // Streaming redactor scrubs secrets split across two or many chunks and flushes harmless prefixes intact
        const
            stream  = createSecretStreamRedactor(() => new Set([token])),
            half    = Math.floor(token.length / 2),
            emitted = [
                stream.push(`my header is ${token.slice(0, half)}`),
                stream.push(`${token.slice(half)} then `),
                ...[...token].map(ch => stream.push(ch)),
                stream.push(` and ${token.slice(0, 6)}`),
                stream.flush()
            ];

        expect(emitted.join('')).toBe(`my header is [REDACTED] then [REDACTED] and ${token.slice(0, 6)}`);
        expect(emitted.join('')).not.toContain(token);

        // Zero secrets -> zero holdback
        const plain = createSecretStreamRedactor(() => new Set());

        expect(plain.push('Hello')).toBe('Hello');
        expect(plain.hasPending()).toBe(false)
    })
});

/**
 * @summary End-to-end real-process `Seat` coverage for MCP server handoff: folder purity, zero secret leaks
 * including OS process list, server usage reporting, mid-turn token rotation, working rules delivery,
 * and use-site `AiConfig` resolution.
 */
test.describe('Neo.ai.services.fleet.acp.Seat servers integration', () => {
    let sandbox, seatDir, seats, logs, updates;

    const
        createSeat = (flags=[], config={}) => {
            const seat = Neo.create(Seat, {
                agentosRuntimeRoot: REPO_ROOT,
                args              : [AGENT, ...flags],
                command           : process.execPath,
                cwd               : seatDir,
                listeners         : {
                    log   : data => {logs.push(data.text)},
                    update: data => {updates.push(data)}
                },
                ...config
            });

            seats.push(seat);

            return seat
        },
        said = () => updates
            .filter(({replay, update}) => !replay && update.sessionUpdate === 'agent_message_chunk')
            .map(({update}) => update.content.text);

    test.beforeEach(() => {
        sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-servers-')));
        seatDir = path.join(sandbox, 'seat');
        fs.mkdirSync(seatDir, {recursive: true});
        fs.mkdirSync(path.join(sandbox, 'home', '.codex'), {recursive: true});
        fs.mkdirSync(path.join(sandbox, 'repo'), {recursive: true});
        fs.writeFileSync(path.join(sandbox, 'home', '.codex', 'config.toml'), '# untouched operator file\n');
        fs.writeFileSync(path.join(sandbox, 'repo', 'AGENTS.md'), '# repo rules\n');

        seats   = [];
        logs    = [];
        updates = []
    });

    test.afterEach(() => {
        seats.forEach(seat => seat.isDestroyed || seat.destroy());
        fs.rmSync(sandbox, {force: true, recursive: true})
    });

    test('AC-2 & AC-4: hands over servers without writing outside seat folder and reports "handed over, not used" until called', async () => {
        const
            before = snapshotOutside(sandbox, seatDir),
            plan   = {
                agentId  : '@neo-gemini-maryam',
                mcpMatrix: {
                    'memory-core'    : true,
                    'knowledge-base' : true,
                    'neural-link'    : true,
                    'github-workflow': true
                },
                resources: RESOURCES
            },
            seat = createSeat([], {
                env        : {HOME: path.join(sandbox, 'home')},
                serverPlan : plan,
                serverToken: 'seat_tok_initial_111'
            });

        await seat.start();

        // Agent has not called any MCP server yet
        expect(seat.serverState.state).toBe('handed over, not used');
        expect(seat.serverState.handedOver).toEqual([
            'neo-mjs-memory-core',
            'neo-mjs-knowledge-base',
            'neo-mjs-neural-link',
            'neo-mjs-github-workflow'
        ]);
        expect(seat.serverState.called).toEqual([]);
        expect(seat.serverState.servers.every(s => s.state === 'handed over, not used')).toBe(true);

        // Local non-MCP tool call must NOT mark MCP servers as used
        await seat.prompt('call-local');
        expect(seat.serverState.state).toBe('handed over, not used');
        expect(seat.serverState.called).toEqual([]);

        // Calling one MCP server (tool_call + tool_call_update with same id) counts once
        await seat.prompt('call-mcp neo-mjs-memory-core add_memory call-mc-1');
        expect(seat.serverState.state).toBe('partially used');
        expect(seat.serverState.called).toEqual(['neo-mjs-memory-core']);
        expect(seat.serverState.unused).toEqual([
            'neo-mjs-knowledge-base',
            'neo-mjs-neural-link',
            'neo-mjs-github-workflow'
        ]);
        expect(seat.serverState.servers.find(s => s.name === 'neo-mjs-memory-core').callCount).toBe(1);

        await seat.stop();

        // AC-2: compare every folder/file outside seatDir before and after
        const after = snapshotOutside(sandbox, seatDir);

        expect(after).toEqual(before)
    });

    test('Fix #2: delivers institutional working rules once on the first prompt (embedded resource vs text fallback)', async () => {
        const
            rules = 'Institutional rule: always verify before assert.',
            seatA = createSeat(['--embedded-context'], {
                serverPlan  : {mcpMatrix: {'memory-core': false, 'knowledge-base': false, 'neural-link': false, 'github-workflow': false}},
                workingRules: rules
            });

        await seatA.start();
        await seatA.prompt('say first');
        await seatA.prompt('say second');
        await seatA.prompt('prompts');

        const promptsA = JSON.parse(said().at(-1));

        expect(promptsA[0]).toEqual([
            {resource: {mimeType: 'text/markdown', text: rules, uri: WORKING_RULES_URI}, type: 'resource'},
            {text: 'say first', type: 'text'}
        ]);
        expect(promptsA[1]).toEqual([{text: 'say second', type: 'text'}]);
        await seatA.stop();

        // Without embeddedContext capability: falls back to a universal text block on Turn 1 only
        updates = [];

        const seatB = createSeat([], {
            serverPlan  : {mcpMatrix: {'memory-core': false, 'knowledge-base': false, 'neural-link': false, 'github-workflow': false}},
            workingRules: rules
        });

        await seatB.start();
        await seatB.prompt('say hello');
        await seatB.prompt('prompts');

        const promptsB = JSON.parse(said().at(-1));

        expect(promptsB[0]).toEqual([
            {text: rules, type: 'text'},
            {text: 'say hello', type: 'text'}
        ]);
        expect(promptsB[1]).toEqual([{text: 'prompts', type: 'text'}]);
        await seatB.stop()
    });

    test('AC-3: redacts the seat token from logs, updates (transcript), errors, exitReason, and OS process list for bridge', async () => {
        const
            secret = 'neo_secret_token_do_not_leak_8842',
            seat   = createSeat(['--no-http'], {
                serverPlan : {
                    mcpMatrix: {'memory-core': true, 'knowledge-base': false, 'neural-link': false, 'github-workflow': false},
                    resources: RESOURCES
                },
                serverToken: secret
            });

        await seat.start();

        // Confirm bridge args never carry the token
        await seat.prompt('servers-meta');

        const meta = JSON.parse(said().at(-1));

        expect(meta.servers).toHaveLength(1);
        expect(meta.servers[0].transport).toBe('stdio');
        expect(meta.servers[0].args.join(' ')).not.toContain(secret);
        expect(meta.servers[0].envNames).toEqual([REMOTE_MCP_CREDENTIAL_ENV_VAR]);

        // Adversarial agent tries to echo the token on stderr, session/update, and JSON-RPC error
        let thrown = null;

        try {
            await seat.prompt('leak')
        } catch (error) {
            thrown = error
        }

        expect(thrown).not.toBeNull();
        expect(thrown.message).not.toContain(secret);
        expect(thrown.message).toContain('[REDACTED]');

        await expect.poll(() => logs.join('')).toContain('stderr-leak:[REDACTED]');
        expect(logs.join('')).not.toContain(secret);
        expect(JSON.stringify(updates)).not.toContain(secret);
        expect(JSON.stringify(updates)).toContain('update-leak:[REDACTED]');
        expect(JSON.stringify(seat.serverState)).not.toContain(secret);

        // Spawn the exact generated bridge command and inspect the OS process list (ps)
        const [bridgeEntry] = planToAcpMcpServers({
            agentosRuntimeRoot: REPO_ROOT,
            capabilities      : {mcpCapabilities: {http: false}},
            plan              : seat.serverPlan,
            token             : secret
        });

        const bridgeChild = spawn(bridgeEntry.command, bridgeEntry.args, {
            env  : {...process.env, ...Object.fromEntries(bridgeEntry.env.map(v => [v.name, v.value]))},
            stdio: ['pipe', 'pipe', 'pipe']
        });

        try {
            const psLine = execFileSync('ps', ['-p', String(bridgeChild.pid), '-o', 'command='], {encoding: 'utf8'});

            expect(psLine).toContain('stdioToStreamableHttp.mjs');
            expect(psLine).toContain(REMOTE_MCP_CREDENTIAL_ENV_VAR);
            expect(psLine).not.toContain(secret)
        } finally {
            bridgeChild.kill('SIGKILL')
        }

        await seat.stop()
    });

    test('AC-3 (split chunks): redacts tokens split across consecutive update and stderr chunks before events and transcript disk writes', async () => {
        const
            secret        = 'neo_secret_token_do_not_leak_8842',
            rotatedSecret = 'neo_secret_token_rotated_split_9911',
            transcriptDir = path.join(seatDir, 'transcripts'),
            seat          = createSeat([], {
                agentId   : 'seat-split-leak',
                serverPlan: {
                    mcpMatrix: {'memory-core': true, 'knowledge-base': false, 'neural-link': false, 'github-workflow': false},
                    resources: RESOURCES
                },
                serverToken  : secret,
                transcriptDir
            });

        await seat.start();

        const sessionId = seat.sessionId;

        await seat.prompt('split-leak');

        // Rotate token and verify an adversarial split leak of the PREVIOUS token is still scrubbed
        await seat.updateServers({serverToken: rotatedSecret});
        await seat.prompt(`split-leak ${secret}`);
        await seat.prompt('split-leak');
        await seat.stop();

        const
            joinedLogs    = logs.join(''),
            joinedUpdates = said().join(''),
            jsonlPath     = path.join(transcriptDir, `${sessionId}.jsonl`),
            rawJsonl      = fs.readFileSync(jsonlPath, 'utf8'),
            transcript    = readTranscript({agentId: 'seat-split-leak', dir: transcriptDir, sessionId});

        for (const forbidden of [secret, rotatedSecret]) {
            expect(joinedLogs).not.toContain(forbidden);
            expect(joinedUpdates).not.toContain(forbidden);
            expect(JSON.stringify(updates)).not.toContain(forbidden);
            expect(rawJsonl).not.toContain(forbidden)
        }

        expect(joinedLogs).toContain('stderr-split:[REDACTED]');
        expect(joinedUpdates).toContain('my header is [REDACTED]');
        expect(joinedUpdates).toContain(`safe-prefix:${secret.slice(0, 6)}ary`);
        expect(transcript.entries.some(entry => entry.kind === 'message' && entry.role === 'agent' && entry.text.includes('my header is [REDACTED]'))).toBe(true)
    });

    test('AC-3 (permission requests): redacts tokens from asked, option names, permissionFn inputs, lastPermissionOutcome, events, and transcript', async () => {
        const
            secret           = 'neo_secret_perm_token_7731',
            transcriptDir    = path.join(seatDir, 'transcripts'),
            seenByDecider    = [],
            permissionEvents = [],
            seat             = createSeat([], {
                agentId  : 'seat-perm-leak',
                listeners: {
                    log       : data => {logs.push(data.text)},
                    permission: data => {permissionEvents.push(data)},
                    update    : data => {updates.push(data)}
                },
                permissionFn: params => {
                    seenByDecider.push(params);

                    return 'yes'
                },
                serverPlan: {
                    mcpMatrix: {'memory-core': true, 'knowledge-base': false, 'neural-link': false, 'github-workflow': false},
                    resources: RESOURCES
                },
                serverToken: secret,
                transcriptDir
            });

        await seat.start();

        const sessionId = seat.sessionId;

        await seat.prompt('ask-leak');
        await seat.stop();

        const
            wireReply  = JSON.parse(said().at(-1)),
            jsonlPath  = path.join(transcriptDir, `${sessionId}.jsonl`),
            rawJsonl   = fs.readFileSync(jsonlPath, 'utf8'),
            transcript = readTranscript({agentId: 'seat-perm-leak', dir: transcriptDir, sessionId}),
            permEntry  = transcript.entries.find(entry => entry.kind === 'permission');

        expect(wireReply).toEqual({outcome: {optionId: 'yes', outcome: 'selected'}});
        expect(seenByDecider).toHaveLength(1);
        expect(JSON.stringify(seenByDecider)).not.toContain(secret);
        expect(JSON.stringify(seat.lastPermissionOutcome)).not.toContain(secret);
        expect(seat.lastPermissionOutcome.asked.summary).toContain('[REDACTED]');
        expect(seat.lastPermissionOutcome.option.name).toBe('Allow with [REDACTED]');

        expect(permissionEvents).toHaveLength(1);
        expect(JSON.stringify(permissionEvents[0].asked)).not.toContain(secret);
        expect(JSON.stringify(permissionEvents[0].options)).not.toContain(secret);
        expect(JSON.stringify(permissionEvents[0].option)).not.toContain(secret);
        expect(JSON.stringify(permissionEvents[0].toolCall)).not.toContain(secret);
        expect(permissionEvents[0].options.map(option => option.name)).toEqual([
            'Allow with [REDACTED]',
            'Reject with [REDACTED]'
        ]);

        expect(rawJsonl).not.toContain(secret);
        expect(permEntry).toBeTruthy();
        expect(permEntry.asked.summary).toContain('[REDACTED]');
        expect(permEntry.option.name).toBe('Allow with [REDACTED]')
    });

    test('AC-5 (non-continuable agent): updateServers keeps the live session intact and reports pendingForNextSession until a new session opens', async () => {
        const
            token1 = 'neo_tok_nocont_1_aaa',
            token2 = 'neo_tok_nocont_2_bbb',
            seat   = createSeat(['--no-load'], {
                serverPlan : {
                    mcpMatrix: {'memory-core': true, 'knowledge-base': false, 'neural-link': false, 'github-workflow': false},
                    resources: RESOURCES
                },
                serverToken: token1
            });

        await seat.start();

        const originalSessionId = seat.sessionId;

        expect(seat.serverState.pendingForNextSession).toBe(false);
        expect(seat.serverState.pendingServers).toEqual([]);

        await seat.prompt('remember harbour');
        await seat.prompt('token-hash');
        expect(said().at(-1)).toBe(sha256(token1));

        // Rotate token mid-turn: active turn finishes, live session is NOT replaced, conversation survives
        const slowTurn = seat.prompt('slow 80 harbour-turn');

        await expect.poll(() => seat.state).toBe('busy');

        const
            updatePromise = seat.updateServers({serverToken: token2}),
            recallTurn    = seat.prompt('recall'),
            hashTurn      = seat.prompt('token-hash'),
            metaTurn      = seat.prompt('servers-meta');

        const [slowResult, updateState] = await Promise.all([slowTurn, updatePromise, recallTurn, hashTurn, metaTurn]);

        expect(slowResult.stopReason).toBe('end_turn');
        expect(updateState).toBe('idle');
        expect(seat.sessionId).toBe(originalSessionId);
        expect(seat.serverState.pendingForNextSession).toBe(true);
        expect(seat.serverState.pendingServers).toEqual(['neo-mjs-memory-core']);
        expect(JSON.stringify(seat.serverState)).not.toContain(token1);
        expect(JSON.stringify(seat.serverState)).not.toContain(token2);

        const
            lines  = said(),
            joined = lines.join('');

        expect(joined).toContain('started:harbour-turn');
        expect(joined).toContain('finished:harbour-turn');
        expect(lines.at(-3)).toBe('harbour');
        expect(lines.at(-2)).toBe(sha256(token1));
        expect(JSON.parse(lines.at(-1)).reloads).toBe(0);

        // Recording a server call during the retained session preserves pendingForNextSession
        await seat.prompt('call-mcp neo-mjs-memory-core add_memory call-nocont-1');
        expect(seat.serverState.called).toEqual(['neo-mjs-memory-core']);
        expect(seat.serverState.pendingForNextSession).toBe(true);

        // Starting a fresh session applies the waiting token and clears pendingForNextSession
        await seat.stop();
        seat.sessionId = null;
        await seat.start();

        expect(seat.sessionId).not.toBe(originalSessionId);
        expect(seat.serverState.pendingForNextSession).toBe(false);
        expect(seat.serverState.pendingServers).toEqual([]);

        await seat.prompt('token-hash');
        expect(said().at(-1)).toBe(sha256(token2));

        await seat.stop()
    });

    test('AC-5: rotating the token during an active turn finishes the turn, reloads the same session, and updates subsequent turns', async () => {
        for (const modeFlags of [[], ['--resume'], ['--no-http']]) {
            updates = [];

            const
                token1 = 'neo_tok_round_1_aaa',
                token2 = 'neo_tok_round_2_bbb',
                token3 = 'neo_tok_round_3_ccc',
                seat   = createSeat(modeFlags, {
                    serverPlan  : {
                        mcpMatrix: {'memory-core': true, 'knowledge-base': false, 'neural-link': false, 'github-workflow': false},
                        resources: RESOURCES
                    },
                    serverToken : token1,
                    workingRules: 'Rules stay once per session.'
                });

            await seat.start();

            const originalSessionId = seat.sessionId;

            await seat.prompt('remember starlight');
            await seat.prompt('token-hash');
            expect(said().at(-1)).toBe(sha256(token1));

            // Start a slow turn and rotate token twice mid-turn (coalesced to token3) while queueing follow-ups
            const slowTurn = seat.prompt('slow 120 mid-flight');

            await expect.poll(() => seat.state).toBe('busy');

            const
                reloadA    = seat.updateServers({serverToken: token2}),
                reloadB    = seat.updateServers({serverToken: token3}),
                hashTurn   = seat.prompt('token-hash'),
                recallTurn = seat.prompt('recall');

            const [slowResult, stateA, stateB] = await Promise.all([slowTurn, reloadA, reloadB, hashTurn, recallTurn]);

            expect(slowResult.stopReason).toBe('end_turn');
            expect(stateA).toBe('idle');
            expect(stateB).toBe('idle');
            expect(seat.sessionId).toBe(originalSessionId);

            // Output proves slow turn finished cleanly, token3 took effect, and conversation memory survived
            const lines = said();

            expect(lines).toContain('started:mid-flight');
            expect(lines).toContain('finished:mid-flight');
            expect(lines).toContain(sha256(token3));
            expect(lines.at(-1)).toBe('starlight');

            // Confirm only ONE coalesced reload happened and rules were NOT duplicated after reload
            await seat.prompt('servers-meta');
            expect(JSON.parse(said().at(-1)).reloads).toBe(1);

            await seat.prompt('prompts');
            const recordedPrompts = JSON.parse(said().at(-1));

            expect(recordedPrompts[0][0].text).toBe('Rules stay once per session.');
            expect(recordedPrompts.slice(1).every(blocks => blocks.length === 1)).toBe(true);

            // Neither old nor new tokens appear in any recorded output
            const allText = JSON.stringify({logs, state: seat.serverState, updates});

            expect(allText).not.toContain(token1);
            expect(allText).not.toContain(token2);
            expect(allText).not.toContain(token3);

            await seat.stop()
        }
    });

    test('ADR 0019 use-site resolution: Seat reads AiConfig.fleet.localPlaneBase directly when plan omits explicit URLs', () => {
        const script = `
            import Neo from 'neo.mjs/src/Neo.mjs';
            import * as core from 'neo.mjs/src/core/_export.mjs';
            import Seat from './ai/services/fleet/acp/Seat.mjs';
            const seat = Neo.create(Seat, {
                agentosRuntimeRoot: process.cwd(),
                serverPlan: {mcpMatrix: {'memory-core': true, 'knowledge-base': true, 'neural-link': false, 'github-workflow': false}},
                serverToken: 'tok_aiconfig_probe_123'
            });
            seat.agent = {authMethods: [], capabilities: {mcpCapabilities: {http: true}}, info: null};
            const resolved = seat.resolveSessionServers();
            process.stdout.write(JSON.stringify(resolved.map(({name, type, url, headers}) => ({
                hasBearer: headers.some(h => h.name === 'Authorization' && h.value.startsWith('Bearer ')),
                name,
                type,
                url
            }))));
            seat.destroy();
        `;

        const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
            cwd     : REPO_ROOT,
            encoding: 'utf8',
            env     : {
                ...process.env,
                NEO_FLEET_LOCAL_PLANE_BASE: 'http://127.0.0.1:8084',
                NEO_FLEET_PLANE_BASE      : ''
            }
        });

        expect(JSON.parse(output)).toEqual([
            {hasBearer: true, name: 'neo-mjs-memory-core',    type: 'http', url: 'http://127.0.0.1:8084/mc/mcp'},
            {hasBearer: true, name: 'neo-mjs-knowledge-base', type: 'http', url: 'http://127.0.0.1:8084/kb/mcp'}
        ])
    });

    test('refuses start with a clear sentence when an agent supports neither HTTP nor stdio MCP servers', async () => {
        const seat = createSeat(['--no-http', '--no-stdio'], {
            serverPlan : {
                mcpMatrix: {'memory-core': true, 'knowledge-base': false, 'neural-link': false, 'github-workflow': false},
                resources: RESOURCES
            },
            serverToken: 'tok_refused_999'
        });

        let thrown = null;

        try {
            await seat.start()
        } catch (error) {
            thrown = error
        }

        expect(thrown).toBeInstanceOf(RangeError);
        expect(thrown.message).toMatch(/neither HTTP nor stdio MCP servers/);
        expect(thrown.message).not.toContain('tok_refused_999');
        expect(seat.state).toBe('failed');
        expect(seat.exitReason).toMatch(/neither HTTP nor stdio MCP servers/);
        expect(seat.exitReason).not.toContain('tok_refused_999')
    })
});
