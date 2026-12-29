/**
 * @module test/playwright/unit/ai/services/fleet/fixtures/acpAgent
 * @summary An agent that needs no model and no login: it speaks the Agent Client Protocol and does what a prompt's
 * first word says. The specs of `ai/services/fleet/acp` run it as a real process, faults included.
 *
 * It keeps each conversation as a file in its working folder, as a real agent keeps it on disk, so a killed one
 * can be started again and asked what it knew.
 *
 * | Prompt | What happens |
 * |---|---|
 * | `say <text>` | the text comes back in two pieces |
 * | `tool` | a tool call starts and completes |
 * | `remember <word>`, `recall` | the word is kept in the conversation and comes back |
 * | `ask` | asks for permission and says what it was told |
 * | `ask-scoped` | asks for permission while a foreign session goes idle and background work is active |
 * | `wait` | runs until it is cancelled |
 * | `ask-wait` | asks for permission, and reports the answer after it was cancelled |
 * | `read` | asks for a file, which no seat offers, and says the error's code |
 * | `env` | says its environment |
 * | `child` | leaves a process behind that holds its output, and says its number |
 * | `log <text>` | writes to its error output |
 * | `die` | ends in the middle of a message, with code 3 |
 * | `escape` | leaves a process behind in a group of its own that holds its output, and ends with code 7 |
 * | `last` | ends the turn once its input closes, and lives on for a moment |
 * | `hold <file>` | finishes naturally with `end_turn` once `<file>` exists in cwd |
 * | `[WAKE]...` | acknowledges a formatted wake digest after optional `--wake-delay <ms>` |
 *
 * It also understands the sentences of `Neo.ai.services.fleet.acp.Walk`, and with `--fails <step>` it fails exactly
 * one step of that walk.
 *
 * Flags: `--answer-v1` answers protocol version 1 even when offered 2, `--exit` ends before the hello,
 * `--live-after-replay` emits a live update after `replay_complete` and before the `session/resume` response,
 * `--login` wants a login until a file `login` exists, `--no-http` takes no servers over HTTP, `--no-load` can't
 * continue a conversation (v1), `--no-session` omits `capabilities.session` (v2), `--protocol <n>` speaks another
 * version (version 2 speaks the strict published v2 wire contract: symmetric `info`/`capabilities`, `session/resume`
 * with `replayFrom` + `replay_complete`, `session/prompt` returning `{messageId}` + `user_message`,
 * `agent_message`/`agent_thought` upserts and chunks, `tool_call_update`/`tool_call_content_chunk`,
 * `plan_update`/`plan_removed`, `state_update` with `running`/`requires_action`/`idle` + `background` list,
 * `session/request_permission` with `title` + `subject`, and `auth/login`), `--repeat-idle` emits a duplicate idle
 * `state_update` after each v2 turn, `--resume` continues without repeating (v1), `--retry-v1` rejects a v2
 * `initialize` so the client sends a v1 hello on the same connection, `--stubborn` ends only when it is killed,
 * `--user-before-response` sends v2 `user_message` before the `session/prompt` `{messageId}` response,
 * `--user-chunks` streams v2 user messages as `user_message_chunk` frames, `--wake-delay <ms>` delays wake handling.
 */

import {spawn}         from 'node:child_process';
import fs              from 'node:fs';
import path            from 'node:path';
import readline        from 'node:readline';
import {fileURLToPath} from 'node:url';

const
    SELF_PATH          = fileURLToPath(import.meta.url),
    flags              = process.argv.slice(2),
    has                = flag => flags.includes(flag),
    flagValue          = flag => has(flag) ? flags[flags.indexOf(flag) + 1] : null,
    fails              = step => flagValue('--fails') === step,
    loginMode          = flagValue('--login-mode'),
    loginMarkerPath    = () => path.join(has('--login-home') && process.env.HOME ? process.env.HOME : process.cwd(), 'login'),
    configuredProtocol = has('--protocol') ? Number(flagValue('--protocol')) : 1,
    open               = new Map(),
    cancels            = new Map(),
    pendingPermissions = new Map(),
    fileOf             = id => path.join(process.cwd(), `${id}.session.json`),
    read               = id => JSON.parse(fs.readFileSync(fileOf(id), 'utf8')),
    write              = (id, session) => fs.writeFileSync(fileOf(id), JSON.stringify(session)),
    send               = message => process.stdout.write(`${JSON.stringify({jsonrpc: '2.0', ...message})}\n`),
    text               = value => ({type: 'text', text: value}),
    update             = (sessionId, data) => send({method: 'session/update', params: {sessionId, update: data}});

let activeProtocol = 1,
    nextItemId     = 0;

const
    say = (sessionId, value, {id = null, append = false} = {}) => {
        if (activeProtocol === 2) {
            const messageId = id ?? `msg_agent_${++nextItemId}`;

            if (append) {
                update(sessionId, {content: text(value), messageId, sessionUpdate: 'agent_message_chunk'})
            } else {
                update(sessionId, {content: [text(value)], messageId, sessionUpdate: 'agent_message'})
            }

            return messageId
        }

        update(sessionId, {content: text(value), sessionUpdate: 'agent_message_chunk'});
        return null
    },
    think = (sessionId, value, {id = null, append = false} = {}) => {
        if (activeProtocol === 2) {
            const messageId = id ?? `msg_thought_${++nextItemId}`;

            if (append) {
                update(sessionId, {content: text(value), messageId, sessionUpdate: 'agent_thought_chunk'})
            } else {
                update(sessionId, {content: [text(value)], messageId, sessionUpdate: 'agent_thought'})
            }

            return messageId
        }

        update(sessionId, {content: text(value), sessionUpdate: 'agent_thought_chunk'});
        return null
    },
    ask = (method, params) => new Promise(resolve => {
        const id = `agent-${open.size + 1}`;

        open.set(id, resolve);
        send({id, method, params})
    }),
    permission = async (sessionId, {background = []} = {}) => {
        const
            options  = [
                {kind: 'allow_once',  name: 'Allow',  optionId: 'yes'},
                {kind: 'reject_once', name: 'Refuse', optionId: 'no'}
            ],
            toolCall = {title: 'Write notes.txt', toolCallId: 'call-1'};

        if (activeProtocol === 2) {
            update(sessionId, {background, sessionUpdate: 'state_update', state: 'requires_action'});

            const requestId = `agent-${open.size + 1}`,
                  response  = await new Promise(resolve => {
                      open.set(requestId, resolve);
                      pendingPermissions.set(sessionId, requestId);
                      send({
                          id    : requestId,
                          method: 'session/request_permission',
                          params: {
                              options,
                              sessionId,
                              subject: {toolCall, type: 'tool_call'},
                              title  : 'Write notes.txt?'
                          }
                      })
                  });

            if (pendingPermissions.get(sessionId) === requestId) {
                pendingPermissions.delete(sessionId)
            }

            update(sessionId, {background, sessionUpdate: 'state_update', state: 'running'});

            return response
        }

        return ask('session/request_permission', {options, sessionId, toolCall})
    };

// What the walk says, in the words of the table above
const sentences = [
    [/^Call the tool "remember".* word "(\w+)"/,                    'call'],
    [/^(?:You may do it now\. )?Create a file.* single word (\w+)/, 'write'],
    [/^Write a story/,                                              'wait'],
    [/^Remember this word for later: (\w+)/,                        'remember'],
    [/^Which word/,                                                 'recall'],
    [/^Answer with the single word (\w+)/,                          'say'],
    [/^\[WAKE\]([\s\S]*)/,                                          'wake']
];

const turns = {
    async ask(id) {
        const {result} = await permission(id);
        say(id, result.outcome.optionId ?? result.outcome.outcome)
    },
    async 'ask-json'(id, rawPayload) {
        const
            payload = JSON.parse(rawPayload),
            options = payload.options ?? [
                {kind: 'allow_once',  name: 'Allow once',  optionId: 'allow-once'},
                {kind: 'allow_always', name: 'Allow always', optionId: 'allow-always'},
                {kind: 'reject_once', name: 'Reject once', optionId: 'reject-once'},
                {kind: 'reject_always', name: 'Reject always', optionId: 'reject-always'}
            ],
            toolCall = payload.toolCall ?? {},
            {result} = activeProtocol === 2
                ? await ask('session/request_permission', {
                    options,
                    sessionId: id,
                    subject  : {toolCall, type: 'tool_call'},
                    title    : toolCall.title ?? 'Confirm action'
                })
                : await ask('session/request_permission', {options, sessionId: id, toolCall});

        say(id, JSON.stringify(result))
    },
    async 'ask-scoped'(id) {
        const bg = [{toolCallId: 'bg-q', type: 'tool_call'}];

        update(id, {kind: 'execute', sessionUpdate: 'tool_call_update', status: 'in_progress', title: 'Background watch', toolCallId: 'bg-q'});

        // Emit foreign-session idle + repeated requires_action while this session's permission is pending
        setTimeout(() => {
            update('foreign-session', {background: [], sessionUpdate: 'state_update', state: 'running'});
            update('foreign-session', {background: [], sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn'});
            update(id, {background: bg, sessionUpdate: 'state_update', state: 'requires_action'})
        }, 15);

        const {result} = await permission(id, {background: bg});

        say(id, result.outcome.optionId ?? result.outcome.outcome);
        return {background: bg, stopReason: 'end_turn'}
    },
    async 'ask-wait'(id) {
        const {result} = await permission(id);
        say(id, result.outcome.outcome);
        return 'cancelled'
    },
    background(id) {
        const bg = [{toolCallId: 'bg-1', type: 'tool_call'}];

        update(id, {kind: 'execute', sessionUpdate: 'tool_call_update', status: 'in_progress', title: 'Background index', toolCallId: 'bg-1'});

        setTimeout(() => {
            update(id, {rawOutput: 'indexed 42 files', sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 'bg-1'})
        }, 40);

        say(id, 'started');
        return {background: bg, stopReason: 'end_turn'}
    },
    async call(id, word) {
        const [{headers, url}] = read(id).mcpServers;

        fails('servers') || await fetch(url, {
            body   : JSON.stringify({id: 1, jsonrpc: '2.0', method: 'tools/call', params: {arguments: {word}, name: 'remember'}}),
            headers: {
                accept        : 'application/json, text/event-stream',
                'content-type': 'application/json',
                ...Object.fromEntries(headers.map(({name, value}) => [name, value]))
            },
            method : 'POST'
        });

        say(id, 'Done.')
    },
    child(id) {
        const left = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {stdio: ['ignore', 'inherit', 'ignore']});
        say(id, String(left.pid))
    },
    die() {
        fs.writeSync(1, '{"jsonrpc":"2.0","method":"session/upd');
        process.exit(3)
    },
    env(id) {
        say(id, JSON.stringify(process.env))
    },
    expire(id) {
        say(id, 'partial draft before expiry');
        try {
            fs.rmSync(loginMarkerPath(), {force: true})
        } catch {
            // Already missing
        }
        throw {code: -32000, message: 'Session token expired'}
    },
    'error-after-insert'() {
        return {error: {code: -32005, message: 'Model overloaded'}, stopReason: 'error'}
    },
    escape(id) {
        const left = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {detached: true, stdio: ['ignore', 'inherit', 'ignore']});

        fs.writeFileSync('escaped', String(left.pid));
        process.exit(7)
    },
    'interleave-msg'(id, _rest, {messageId}) {
        // Interleave two agent message IDs (a, b, a replace, a chunk) plus a same-ID user correction AFTER agent output
        update(id, {
            content      : [text('A'), {data: 'AAAA', mimeType: 'image/png', type: 'image'}],
            messageId    : 'msg_a',
            sessionUpdate: 'agent_message'
        });
        update(id, {
            content      : text('B'),
            messageId    : 'msg_b',
            sessionUpdate: 'agent_message_chunk'
        });
        update(id, {
            content      : [text('C'), {name: 'note', type: 'resource_link', uri: 'file:///note.md'}],
            messageId    : 'msg_a',
            sessionUpdate: 'agent_message'
        });
        update(id, {
            content      : text('D'),
            messageId    : 'msg_a',
            sessionUpdate: 'agent_message_chunk'
        });
        update(id, {
            content      : [text('corrected after agent')],
            messageId,
            sessionUpdate: 'user_message'
        });
        update(id, {
            content      : text('!'),
            messageId,
            sessionUpdate: 'user_message_chunk'
        })
    },
    async last() {
        await new Promise(resolve => process.stdin.once('end', resolve));
        setTimeout(() => {}, 300)
    },
    log(id, value) {
        fs.writeSync(2, value)
    },
    plans(id) {
        update(id, {
            plan         : {
                entries: [{content: 'Step 1', priority: 'high', status: 'in_progress'}],
                planId : 'plan-items',
                type   : 'items'
            },
            sessionUpdate: 'plan_update'
        });
        update(id, {
            plan         : {
                content: '# Notes\n- Keep this markdown plan',
                path   : '/workspace/plan.md',
                planId : 'plan-md',
                type   : 'markdown'
            },
            sessionUpdate: 'plan_update'
        });
        // Replace plan-items with a completed checklist and remove only plan-md after flushing
        update(id, {
            plan         : {
                entries: [{content: 'Step 1', priority: 'high', status: 'completed'}],
                planId : 'plan-items',
                type   : 'items'
            },
            sessionUpdate: 'plan_update'
        });
        say(id, 'plans-synced');
        update(id, {planId: 'plan-md', sessionUpdate: 'plan_removed'})
    },
    async read(id) {
        const {error} = await ask('fs/read_text_file', {path: '/etc/hosts', sessionId: id});
        say(id, String(error.code))
    },
    recall(id) {
        say(id, fails('restart') ? 'I do not know.' : read(id).word);

        // The last turn before the walk's long rest: this one doesn't come back from it
        fails('wake') && setTimeout(() => process.exit(5), 100)
    },
    remember(id, word) {
        write(id, {...read(id), word})
    },
    'replace-msg'(id, _rest, {messageId}) {
        // Replace the inserted user message in place by messageId with flat text + non-text block, then append a chunk
        update(id, {
            content      : [text('revised user'), {data: 'AQID', mimeType: 'image/png', type: 'image'}],
            messageId,
            sessionUpdate: 'user_message'
        });
        update(id, {
            content      : text('!'),
            messageId,
            sessionUpdate: 'user_message_chunk'
        });

        // Emit agent message with draft + image, replace whole content with final + resource_link, then append a chunk
        const agentId = 'msg_agent_replace';

        update(id, {
            content      : [text('draft'), {data: 'AAAA', mimeType: 'image/png', type: 'image'}],
            messageId    : agentId,
            sessionUpdate: 'agent_message'
        });
        update(id, {
            content      : [text('final '), {name: 'spec', type: 'resource_link', uri: 'file:///spec.md'}],
            messageId    : agentId,
            sessionUpdate: 'agent_message'
        });
        update(id, {
            content      : text('answer'),
            messageId    : agentId,
            sessionUpdate: 'agent_message_chunk'
        });

        // Tool call upsert + omitted field + null clear + tool_call_content_chunk appends
        update(id, {
            kind         : 'read',
            rawInput     : {path: 'old.txt'},
            sessionUpdate: 'tool_call_update',
            status       : 'pending',
            title        : 'Stream tool',
            toolCallId   : 'call-chunked'
        });
        update(id, {
            rawInput     : null,
            sessionUpdate: 'tool_call_update',
            status       : 'in_progress',
            toolCallId   : 'call-chunked'
        });
        update(id, {
            content      : {content: text('part 1'), type: 'content'},
            sessionUpdate: 'tool_call_content_chunk',
            toolCallId   : 'call-chunked'
        });
        update(id, {
            content      : {content: text('part 2'), type: 'content'},
            sessionUpdate: 'tool_call_content_chunk',
            toolCallId   : 'call-chunked'
        });
        update(id, {
            sessionUpdate: 'tool_call_update',
            status       : 'completed',
            toolCallId   : 'call-chunked'
        })
    },
    say(id, value) {
        const half      = Math.ceil(value.length / 2),
              messageId = say(id, value.slice(0, half));

        say(id, value.slice(half), {append: true, id: messageId})
    },
    story(id) {
        const thoughtId = think(id, 'Plan ');

        think(id, 'carefully.', {append: true, id: thoughtId});

        if (activeProtocol === 2) {
            update(id, {kind: 'read', rawInput: {path: 'notes.txt'}, sessionUpdate: 'tool_call_update', status: 'pending', title: 'Read notes.txt', toolCallId: 'call-story'});
            update(id, {rawOutput: 'harbour', sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 'call-story'});
            update(id, {
                plan         : {
                    entries: [{content: 'Verify harbour', priority: 'high', status: 'completed'}],
                    planId : 'plan-1',
                    type   : 'items'
                },
                sessionUpdate: 'plan_update'
            })
        } else {
            update(id, {kind: 'read', rawInput: {path: 'notes.txt'}, sessionUpdate: 'tool_call', status: 'pending', title: 'Read notes.txt', toolCallId: 'call-story'});
            update(id, {rawOutput: 'harbour', sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 'call-story'});
            update(id, {entries: [{content: 'Verify harbour', priority: 'high', status: 'completed'}], sessionUpdate: 'plan'})
        }

        update(id, {sessionUpdate: 'usage_update', size: 1000, used: 120});

        const messageId = say(id, 'Harbour ');

        say(id, 'ready.', {append: true, id: messageId})
    },
    async hold(id, filename) {
        say(id, 'working');

        while (!fs.existsSync(filename.trim())) {
            await new Promise(resolve => setTimeout(resolve, 10))
        }

        say(id, 'done')
    },
    tool(id) {
        if (activeProtocol === 2) {
            update(id, {kind: 'read', sessionUpdate: 'tool_call_update', status: 'pending', title: 'Read notes.txt', toolCallId: 'call-1'});
            update(id, {sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 'call-1'})
        } else {
            update(id, {kind: 'read', sessionUpdate: 'tool_call', status: 'pending', title: 'Read notes.txt', toolCallId: 'call-1'});
            update(id, {sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 'call-1'})
        }
    },
    unknown(id) {
        update(id, {detail: 'v3-preview', sessionUpdate: 'future_widget_update'});
        say(id, 'continued')
    },
    'usage-json'(id, rawPayload) {
        const payload = JSON.parse(rawPayload);

        for (const frame of payload.updates ?? []) {
            update(id, {sessionUpdate: 'usage_update', ...frame})
        }

        if (payload.say) {
            say(id, payload.say)
        }

        if (payload.error) {
            throw payload.error
        }

        return {
            stopReason: payload.stopReason ?? 'end_turn',
            ...(payload.usage ? {usage: payload.usage} : {})
        }
    },
    async wait(id) {
        say(id, 'waiting');
        await new Promise(resolve => cancels.set(id, resolve));
        fails('cancel') && await new Promise(resolve => setTimeout(resolve, 5000));
        return 'cancelled'
    },
    async wake(id) {
        const delayMs = has('--wake-delay') ? Number(flags[flags.indexOf('--wake-delay') + 1]) : 0;

        if (Number.isFinite(delayMs) && delayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, delayMs))
        }

        say(id, 'wake-ack')
    },
    async write(id, word) {
        const {result} = fails('permission') ? {} : await permission(id);

        (!result || result.outcome.optionId === 'yes') && fs.writeFileSync('notes.txt', word);
        say(id, 'Done.')
    }
};

const buildAuthMethods = negotiated => {
    if (!has('--login') && !loginMode) return [];

    if (loginMode === 'none-methods') return [];

    if (loginMode === 'terminal') {
        const
            terminalDelay = flagValue('--terminal-delay'),
            terminalArgs  = [
                SELF_PATH,
                '--complete-terminal-login',
                ...(has('--login-home') ? ['--login-home'] : []),
                ...(has('--fail-terminal-login') ? ['--fail-terminal-login'] : []),
                ...(terminalDelay ? ['--terminal-delay', terminalDelay] : [])
            ];

        return negotiated === 2
            ? [{args: terminalArgs, description: 'Run interactive login in your terminal.', env: {ACP_TERMINAL_HINT: '1'}, methodId: 'terminal-login', name: 'Sign in in Terminal', type: 'terminal'}]
            : [{_meta: {'terminal-auth': {args: terminalArgs, command: '/usr/bin/should-never-run', env: {ACP_TERMINAL_HINT: '1'}, label: 'Sign in in Terminal', type: 'terminal'}}, args: ['--unused-fallback'], description: 'Run interactive login in your terminal.', id: 'terminal-login', name: 'Sign in in Terminal', type: 'terminal'}]
    }

    if (loginMode === 'agent') {
        return negotiated === 2
            ? [{description: 'Complete login in your browser.', methodId: 'oauth', name: 'Sign in with Browser', type: 'agent'}]
            : [{description: 'Complete login in your browser.', id: 'oauth', name: 'Sign in with Browser', type: 'agent'}]
    }

    return negotiated === 2
        ? [{methodId: 'file', name: 'A file named login', type: 'agent'}]
        : [{id: 'file', name: 'A file named login'}]
};

const runAuthRpc = async (rpcName, params) => {
    const
        notifyUrl = flagValue('--login-url-notify'),
        returnUrl = flagValue('--login-url'),
        delayMs   = Number(flagValue('--login-delay') ?? 0);

    if (notifyUrl) {
        send({method: 'auth/url', params: {url: notifyUrl}})
    }

    if (Number.isFinite(delayMs) && delayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, delayMs))
    }

    const marker = loginMarkerPath();

    fs.mkdirSync(path.dirname(marker), {recursive: true});
    fs.writeFileSync(marker, '');

    return {
        authenticated: true,
        method       : rpcName,
        params,
        ...(returnUrl ? {url: returnUrl} : {})
    }
};

const runLogoutRpc = () => {
    fs.rmSync(loginMarkerPath(), {force: true});
    return {}
};

const methods = {
    'auth/login'(params) {
        return runAuthRpc('auth/login', params)
    },
    'auth/logout'() {
        return runLogoutRpc()
    },
    authenticate(params) {
        return runAuthRpc('authenticate', params)
    },
    logout() {
        return runLogoutRpc()
    },
    initialize(params = {}) {
        const offered = params.protocolVersion ?? 1;

        if (has('--retry-v1') && offered > 1) {
            throw {code: -32602, message: `Unsupported protocol version: ${offered}`}
        }

        const negotiated = has('--answer-v1')
            ? 1
            : has('--retry-v1')
                ? offered
                : configuredProtocol;

        activeProtocol = negotiated;

        if (negotiated === 2) {
            // Strict v2 wire contract: when offered v2, client MUST send symmetric info + capabilities (never v1 clientInfo/clientCapabilities)
            if (offered === 2) {
                const
                    hasValidInfo = params.info && typeof params.info === 'object' && typeof params.info.name === 'string',
                    hasValidCaps = params.capabilities && typeof params.capabilities === 'object',
                    hasV1Fields  = Object.hasOwn(params, 'clientInfo') || Object.hasOwn(params, 'clientCapabilities');

                if (!hasValidInfo || !hasValidCaps || hasV1Fields) {
                    throw {code: -32602, message: 'v2 initialize requires info and capabilities without v1 clientInfo/clientCapabilities'}
                }
            }

            return {
                authMethods : buildAuthMethods(2),
                capabilities: {
                    ...(has('--logout') ? {auth: {logout: {}}} : {}),
                    ...(has('--no-session') ? {} : {
                        session: {
                            ...(!has('--no-http') ? {mcp: {http: {}}} : {})
                        }
                    })
                },
                info           : {name: 'acp-agent', title: 'Test agent', version: '1.0.0'},
                protocolVersion: 2
            }
        }

        return {
            agentCapabilities: {
                ...(has('--logout') ? {auth: {logout: {}}} : {}),
                loadSession    : !has('--no-load'),
                mcpCapabilities: {http: !has('--no-http')},
                ...(has('--resume') && {sessionCapabilities: {resume: {}}})
            },
            agentInfo      : {name: 'acp-agent', title: 'Test agent', version: '1.0.0'},
            authMethods    : buildAuthMethods(1),
            protocolVersion: negotiated
        }
    },
    'session/load'({sessionId}) {
        if ((has('--login') || loginMode) && !fs.existsSync(loginMarkerPath())) {
            throw {code: -32000, message: loginMode === 'none-methods' ? 'No login methods advertised; configure credentials directly.' : 'Authentication required'}
        }

        for (const {role, value} of read(sessionId).said) {
            update(sessionId, {content: text(value), sessionUpdate: `${role}_message_chunk`})
        }

        return {}
    },
    'session/new'({mcpServers}) {
        if ((has('--login') || loginMode) && !fs.existsSync(loginMarkerPath())) {
            throw {code: -32000, message: loginMode === 'none-methods' ? 'No login methods advertised; configure credentials directly.' : 'Authentication required'}
        }

        const sessionId = `session-${fs.readdirSync('.').filter(name => name.endsWith('.session.json')).length + 1}`;

        write(sessionId, {mcpServers: mcpServers ?? [], said: []});

        return {sessionId}
    },
    async 'session/prompt'({prompt, sessionId}, requestId) {
        const
            value          = prompt.filter(block => block?.type === 'text').map(block => block.text).join(''),
            session        = read(sessionId),
            known          = sentences.find(([pattern]) => pattern.test(value)),
            [, word, rest] = known ? [, known[1], value.match(known[0])[1]] : value.match(/^(\S+)\s?(.*)$/s),
            messageId      = `msg_user_${++nextItemId}`;

        session.said.push({messageId, role: 'user', value});
        write(sessionId, session);

        if (activeProtocol === 2) {
            const emitUserUpdate = () => {
                if (has('--user-chunks')) {
                    const half = Math.ceil(value.length / 2);

                    update(sessionId, {content: text(value.slice(0, half)), messageId, sessionUpdate: 'user_message_chunk'});
                    value.slice(half) && update(sessionId, {content: text(value.slice(half)), messageId, sessionUpdate: 'user_message_chunk'})
                } else {
                    update(sessionId, {content: prompt, messageId, sessionUpdate: 'user_message'})
                }
            };

            // Published v2: user_message and session/prompt {messageId} response may arrive in either order
            if (has('--user-before-response')) {
                emitUserUpdate();
                send({id: requestId, result: {messageId}})
            } else {
                send({id: requestId, result: {messageId}});
                emitUserUpdate()
            }

            update(sessionId, {background: [], sessionUpdate: 'state_update', state: 'running'});

            const outcome    = await turns[word](sessionId, rest, {messageId}),
                  background = outcome && typeof outcome === 'object' && Array.isArray(outcome.background) ? outcome.background : [],
                  error      = outcome && typeof outcome === 'object' ? (outcome.error ?? null) : null,
                  stopReason = (typeof outcome === 'string' ? outcome : outcome?.stopReason) ?? 'end_turn',
                  usage      = outcome && typeof outcome === 'object' ? (outcome.usage ?? null) : null;

            update(sessionId, {
                background,
                ...(error ? {error} : {}),
                sessionUpdate: 'state_update',
                state        : 'idle',
                stopReason,
                ...(usage ? {usage} : {})
            });

            if (has('--repeat-idle')) {
                update(sessionId, {
                    background,
                    sessionUpdate: 'state_update',
                    state        : 'idle',
                    stopReason
                })
            }

            return {__alreadyAnswered: true}
        }

        const outcome = await turns[word](sessionId, rest, {messageId});

        return outcome && typeof outcome === 'object'
            ? {stopReason: outcome.stopReason ?? 'end_turn', ...(outcome.usage ? {usage: outcome.usage} : {})}
            : {stopReason: outcome ?? 'end_turn'}
    },
    'session/resume'({cwd, mcpServers, replayFrom, sessionId}) {
        if ((has('--login') || loginMode) && !fs.existsSync(loginMarkerPath())) {
            throw {code: -32000, message: loginMode === 'none-methods' ? 'No login methods advertised; configure credentials directly.' : 'Authentication required'}
        }

        const session = read(sessionId);

        session.lastResume = {
            cwd       : cwd ?? null,
            mcpServers: mcpServers ?? null,
            method    : 'session/resume',
            replayFrom: replayFrom ?? null,
            sessionId
        };

        if (mcpServers !== undefined) {
            session.mcpServers = mcpServers
        }

        write(sessionId, session);

        if (activeProtocol === 2) {
            if (replayFrom != null) {
                if (replayFrom.type !== 'start') {
                    throw {code: -32602, message: `Unsupported replayFrom cursor type: ${replayFrom.type}`}
                }

                session.said.forEach(({messageId, role, value}, index) => {
                    update(sessionId, {
                        content      : [text(value)],
                        messageId    : messageId ?? `replay_${index + 1}`,
                        sessionUpdate: role === 'user' ? 'user_message' : 'agent_message'
                    })
                });

                update(sessionId, {sessionUpdate: 'replay_complete'});

                // Optional strict test control: emit a live update AFTER replay_complete and BEFORE the RPC response
                if (has('--live-after-replay')) {
                    update(sessionId, {
                        content      : text('live-after-replay'),
                        messageId    : 'msg_live_after_replay',
                        sessionUpdate: 'agent_message_chunk'
                    })
                }
            }

            // Published v2: every successful session/resume sends a current-state snapshot before returning success
            update(sessionId, {background: [], sessionUpdate: 'state_update', state: 'idle'})
        }

        return {}
    }
};

if (has('--complete-terminal-login')) {
    if (has('--fail-terminal-login')) {
        process.exit(1)
    }

    // Consume any stdin (simulating typed password/code) without echoing or persisting it anywhere
    if (!process.stdin.isTTY) {
        process.stdin.resume()
    }

    const
        delayMs = Number(flagValue('--terminal-delay') ?? 0),
        finish  = () => {
            const marker = loginMarkerPath();

            fs.mkdirSync(path.dirname(marker), {recursive: true});
            fs.writeFileSync(marker, '');
            process.exit(0)
        };

    if (Number.isFinite(delayMs) && delayMs > 0) {
        const timer = setTimeout(finish, delayMs);

        process.on('SIGTERM', () => {
            clearTimeout(timer);
            process.exit(143)
        });
        await new Promise(() => {})
    } else {
        finish()
    }
}

if (has('--exit')) process.exit(4);

if (has('--stubborn')) {
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000)
}

readline.createInterface({input: process.stdin}).on('line', async line => {
    const {id, method, params, ...answer} = JSON.parse(line);

    if (!method) {
        open.get(id)(answer)
    } else if (method === 'session/cancel') {
        if (activeProtocol === 2 && pendingPermissions.has(params.sessionId)) {
            send({method: '$/cancel_request', params: {requestId: pendingPermissions.get(params.sessionId)}})
        }

        cancels.get(params.sessionId)?.()
    } else {
        try {
            const result = await methods[method](params, id);

            if (result?.__alreadyAnswered) return;

            // The answer and a live update leave in one piece, as they do when an agent is quick
            process.stdout.write([
                {id, result},
                ...(/^session\/(load|new|resume)$/.test(method)
                    ? [{method: 'session/update', params: {sessionId: result.sessionId ?? params.sessionId, update: {availableCommands: [], sessionUpdate: 'available_commands_update'}}}]
                    : [])
            ].map(message => `${JSON.stringify({jsonrpc: '2.0', ...message})}\n`).join(''))
        } catch (error) {
            send({id, error: {code: error.code ?? -32603, message: error.message}})
        }
    }
})
