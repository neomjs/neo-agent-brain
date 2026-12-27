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
 * | `wait` | runs until it is cancelled |
 * | `ask-wait` | asks for permission, and reports the answer after it was cancelled |
 * | `read` | asks for a file, which no seat offers, and says the error's code |
 * | `env` | says its environment |
 * | `child` | leaves a process behind that holds its output, and says its number |
 * | `log <text>` | writes to its error output |
 * | `die` | ends in the middle of a message, with code 3 |
 * | `escape` | leaves a process behind in a group of its own that holds its output, and ends with code 7 |
 * | `last` | ends the turn once its input closes, and lives on for a moment |
 *
 * Flags: `--exit` ends before the hello, `--login` wants a login until a file `login` exists, `--no-load` can't
 * continue a conversation, `--protocol <n>` speaks another version, `--resume` continues without repeating,
 * `--stubborn` ends only when it is killed.
 */

import {spawn}  from 'node:child_process';
import fs       from 'node:fs';
import path     from 'node:path';
import readline from 'node:readline';

const
    flags   = process.argv.slice(2),
    has     = flag => flags.includes(flag),
    open    = new Map(),
    cancels = new Map(),
    fileOf  = id => path.join(process.cwd(), `${id}.session.json`),
    read    = id => JSON.parse(fs.readFileSync(fileOf(id), 'utf8')),
    write   = (id, session) => fs.writeFileSync(fileOf(id), JSON.stringify(session)),
    send    = message => process.stdout.write(`${JSON.stringify({jsonrpc: '2.0', ...message})}\n`),
    text    = value => ({type: 'text', text: value}),
    update  = (sessionId, data) => send({method: 'session/update', params: {sessionId, update: data}}),
    say     = (sessionId, value) => update(sessionId, {content: text(value), sessionUpdate: 'agent_message_chunk'}),
    ask     = (method, params) => new Promise(resolve => {
        const id = `agent-${open.size + 1}`;

        open.set(id, resolve);
        send({id, method, params})
    }),
    permission = sessionId => ask('session/request_permission', {
        options : [
            {kind: 'allow_once',  name: 'Allow',  optionId: 'yes'},
            {kind: 'reject_once', name: 'Refuse', optionId: 'no'}
        ],
        sessionId,
        toolCall: {title: 'Write notes.txt', toolCallId: 'call-1'}
    });

const turns = {
    async ask(id) {
        const {result} = await permission(id);
        say(id, result.outcome.optionId ?? result.outcome.outcome)
    },
    async 'ask-wait'(id) {
        const {result} = await permission(id);
        say(id, result.outcome.outcome);
        return 'cancelled'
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
    escape(id) {
        const left = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {detached: true, stdio: ['ignore', 'inherit', 'ignore']});

        fs.writeFileSync('escaped', String(left.pid));
        process.exit(7)
    },
    async last() {
        await new Promise(resolve => process.stdin.once('end', resolve));
        setTimeout(() => {}, 300)
    },
    log(id, value) {
        fs.writeSync(2, value)
    },
    async read(id) {
        const {error} = await ask('fs/read_text_file', {path: '/etc/hosts', sessionId: id});
        say(id, String(error.code))
    },
    recall(id) {
        say(id, read(id).word)
    },
    remember(id, word) {
        write(id, {...read(id), word})
    },
    say(id, value) {
        const half = Math.ceil(value.length / 2);

        say(id, value.slice(0, half));
        say(id, value.slice(half))
    },
    tool(id) {
        update(id, {kind: 'read', sessionUpdate: 'tool_call', status: 'pending', title: 'Read notes.txt', toolCallId: 'call-1'});
        update(id, {sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 'call-1'})
    },
    async wait(id) {
        say(id, 'waiting');
        await new Promise(resolve => cancels.set(id, resolve));
        return 'cancelled'
    }
};

const methods = {
    initialize: () => ({
        agentCapabilities: {loadSession: !has('--no-load'), ...(has('--resume') && {sessionCapabilities: {resume: {}}})},
        agentInfo        : {name: 'acp-agent', title: 'Test agent', version: '1.0.0'},
        authMethods      : has('--login') ? [{id: 'file', name: 'A file named login'}] : [],
        protocolVersion  : has('--protocol') ? Number(flags[flags.indexOf('--protocol') + 1]) : 1
    }),
    'session/load'({sessionId}) {
        for (const {role, value} of read(sessionId).said) {
            update(sessionId, {content: text(value), sessionUpdate: `${role}_message_chunk`})
        }

        return {}
    },
    'session/new'({mcpServers}) {
        if (has('--login') && !fs.existsSync('login')) throw {code: -32000, message: 'Authentication required'};

        const sessionId = `session-${fs.readdirSync('.').filter(name => name.endsWith('.session.json')).length + 1}`;

        write(sessionId, {mcpServers, said: []});

        return {sessionId}
    },
    async 'session/prompt'({prompt: [{text: value}], sessionId}) {
        const
            session        = read(sessionId),
            [, word, rest] = value.match(/^(\S+)\s?(.*)$/s);

        session.said.push({role: 'user', value});
        write(sessionId, session);

        return {stopReason: await turns[word](sessionId, rest) ?? 'end_turn'}
    },
    'session/resume'({sessionId}) {
        read(sessionId);
        return {}
    }
};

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
        cancels.get(params.sessionId)?.()
    } else {
        try {
            const result = await methods[method](params);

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
