/**
 * @module test/playwright/unit/ai/services/fleet/fixtures/acpServersAgent
 * @summary Dedicated ACP fake agent for `Servers.spec.mjs`: exercises MCP capability negotiation,
 * first-prompt embedded context blocks, mid-turn session reload (`session/load` and `session/resume`),
 * MCP vs local tool-call updates, and adversarial secret-leak attempts across stderr, updates, and errors.
 *
 * Flags: `--no-http`, `--no-stdio`, `--embedded-context`, `--resume`, `--no-load`.
 */

import crypto   from 'node:crypto';
import fs       from 'node:fs';
import path     from 'node:path';
import readline from 'node:readline';

const
    flags  = process.argv.slice(2),
    has    = flag => flags.includes(flag),
    fileOf = id => path.join(process.cwd(), `${id}.session.json`),
    read   = id => JSON.parse(fs.readFileSync(fileOf(id), 'utf8')),
    write  = (id, session) => fs.writeFileSync(fileOf(id), JSON.stringify(session)),
    send   = message => process.stdout.write(`${JSON.stringify({jsonrpc: '2.0', ...message})}\n`),
    text   = value => ({type: 'text', text: value}),
    update = (sessionId, data) => send({method: 'session/update', params: {sessionId, update: data}}),
    say    = (sessionId, value) => update(sessionId, {content: text(value), sessionUpdate: 'agent_message_chunk'}),
    sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

/**
 * @summary Extract the bearer token handed to the first remote server (either HTTP header or bridge env).
 * @param {Object[]} mcpServers
 * @returns {String|null}
 */
function extractFirstToken(mcpServers=[]) {
    for (const entry of mcpServers) {
        for (const header of entry.headers || []) {
            if (header.name?.toLowerCase() === 'authorization' && header.value?.startsWith('Bearer ')) {
                return header.value.slice('Bearer '.length)
            }
        }

        for (const envVar of entry.env || []) {
            if (envVar.name === 'NEO_MCP_REMOTE_TOKEN') {
                return envVar.value
            }
        }
    }

    return null
}

const turns = {
    'call-local'(id) {
        update(id, {kind: 'read', name: 'read_file', sessionUpdate: 'tool_call', status: 'pending', title: 'Read README.md', toolCallId: 'local-1'});
        update(id, {sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 'local-1'});
        say(id, 'local-called')
    },
    'call-mcp'(id, rest) {
        const [serverName, toolName='add_memory', callId='mcp-call-1'] = rest.trim().split(/\s+/);

        update(id, {
            kind         : 'other',
            name         : `${serverName}__${toolName}`,
            sessionUpdate: 'tool_call',
            status       : 'pending',
            title        : `${serverName}: ${toolName}`,
            toolCallId   : callId
        });
        update(id, {
            sessionUpdate: 'tool_call_update',
            status       : 'completed',
            toolCallId   : callId
        });
        say(id, `called:${serverName}`)
    },
    leak(id) {
        const token = extractFirstToken(read(id).mcpServers) ?? 'no-token';

        fs.writeSync(2, `stderr-leak:${token}\n`);
        say(id, `update-leak:${token}`);
        throw {code: -32001, message: `error-leak:${token}`}
    },
    prompts(id) {
        say(id, JSON.stringify(read(id).prompts))
    },
    recall(id) {
        say(id, read(id).word ?? '')
    },
    remember(id, word) {
        const session = read(id);

        session.word = word;
        write(id, session);
        say(id, `remembered:${word}`)
    },
    say(id, value) {
        say(id, value)
    },
    'servers-meta'(id) {
        const session = read(id);

        say(id, JSON.stringify({
            reloads: session.reloads,
            servers: (session.mcpServers || []).map(entry => ({
                args     : entry.args ?? null,
                envNames : (entry.env || []).map(item => item.name),
                name     : entry.name,
                transport: entry.type ?? 'stdio',
                url      : entry.url ?? null
            }))
        }))
    },
    async slow(id, rest) {
        const
            [, msText, payload] = rest.match(/^(\d+)\s+(.*)$/s),
            ms                  = Number(msText);

        say(id, `started:${payload}`);
        await new Promise(resolve => setTimeout(resolve, ms));
        say(id, `finished:${payload}`)
    },
    'token-hash'(id) {
        const token = extractFirstToken(read(id).mcpServers);

        say(id, token ? sha256(token) : 'none')
    }
};

const methods = {
    initialize: () => ({
        agentCapabilities: {
            loadSession       : !has('--no-load'),
            mcpCapabilities   : {
                http: !has('--no-http'),
                ...(has('--no-stdio') && {stdio: false})
            },
            promptCapabilities: {
                embeddedContext: has('--embedded-context')
            },
            ...(has('--resume') && {sessionCapabilities: {resume: {}}})
        },
        agentInfo      : {name: 'acp-servers-agent', title: 'Servers Test Agent', version: '1.0.0'},
        authMethods    : [],
        protocolVersion: 1
    }),
    'session/load'({mcpServers, sessionId}) {
        const session = read(sessionId);

        session.mcpServers = mcpServers;
        session.reloads   += 1;
        write(sessionId, session);

        for (const {role, value} of session.said) {
            update(sessionId, {content: text(value), sessionUpdate: `${role}_message_chunk`})
        }

        return {}
    },
    'session/new'({mcpServers}) {
        const sessionId = `session-${fs.readdirSync('.').filter(name => name.endsWith('.session.json')).length + 1}`;

        write(sessionId, {mcpServers, prompts: [], reloads: 0, said: [], word: null});

        return {sessionId}
    },
    async 'session/prompt'({prompt, sessionId}) {
        const
            session        = read(sessionId),
            lastBlock      = prompt[prompt.length - 1],
            value          = lastBlock?.text ?? '',
            [, word, rest] = value.match(/^(\S+)\s?(.*)$/s);

        session.prompts.push(prompt);
        session.said.push({role: 'user', value});
        write(sessionId, session);

        return {stopReason: await turns[word](sessionId, rest) ?? 'end_turn'}
    },
    'session/resume'({mcpServers, sessionId}) {
        const session = read(sessionId);

        session.mcpServers = mcpServers;
        session.reloads   += 1;
        write(sessionId, session);

        return {}
    }
};

readline.createInterface({input: process.stdin}).on('line', async line => {
    const {id, method, params} = JSON.parse(line);

    if (!method) return;

    try {
        const result = await methods[method](params);

        send({id, result})
    } catch (error) {
        send({id, error: {code: error.code ?? -32603, message: error.message}})
    }
})
