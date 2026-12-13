import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {expect, test}                  from '@playwright/test';
import {spawn, spawnSync}              from 'node:child_process';
import {once}                          from 'node:events';
import {createServer}                  from 'node:http';
import {createInterface}               from 'node:readline';
import {fileURLToPath}                 from 'node:url';
import {
    bridgeTransports,
    createProgram,
    getBridgeErrorCause,
    getStartupFailureMessage,
    parseArgs,
    startBridge
} from '../../../../../../ai/mcp/client/stdioToStreamableHttp.mjs';

const BRIDGE_ENTRYPOINT = fileURLToPath(
    new URL('../../../../../../ai/mcp/client/stdioToStreamableHttp.mjs', import.meta.url)
);

class FakeTransport {
    closed = 0
    messages = []
    protocolVersion = null
    sessionId = undefined
    started = 0
    streams = 0
    terminated = 0

    async close() {
        this.closed++;
        this.onclose?.()
    }

    async resumeStream() {
        this.streams++
    }

    async send(message) {
        this.messages.push(message)
    }

    setProtocolVersion(value) {
        this.protocolVersion = value
    }

    async start() {
        this.started++
    }

    async terminateSession() {
        this.terminated++
    }
}

/** @summary Let every queued bridge promise chain and deferred survival report settle. */
const flush = () => new Promise(resolve => setTimeout(resolve, 5));

/** @summary An error shaped like the SDK's `StreamableHTTPError`: an HTTP status on `code`. */
const httpError = (code, text) => Object.assign(new Error(`Streamable HTTP error: ${text}`), {code});

/** @summary Run one bridge with recording reporters and complete its handshake. */
async function startInitializedBridge({capabilities={}, ...options}={}) {
    const
        errors    = [],
        recovered = [],
        local     = new FakeTransport(),
        remote    = new FakeTransport(),
        bridge    = await bridgeTransports({
            localTransport : local,
            remoteTransport: remote,
            onError        : error => errors.push(error.message),
            onRecovered    : error => recovered.push(error.message),
            ...options
        });

    local.onmessage({jsonrpc: '2.0', id: 'init', method: 'initialize', params: {}});
    remote.onmessage({jsonrpc: '2.0', id: 'init', result: {protocolVersion: '2025-11-25', capabilities, serverInfo: {name: 'fixture', version: '1'}}});
    await flush();

    return {bridge, errors, local, recovered, remote}
}

/** @summary Read one bridge protocol response while surfacing premature child exit and bounding hangs. */
async function readBridgeMessage(lines, child) {
    let timeout;

    try {
        return await Promise.race([
            lines.next().then(({done, value}) => {
                if (done) throw new Error('Bridge closed stdout before the expected response.');

                return JSON.parse(value)
            }),
            once(child, 'close').then(([code]) => {
                throw new Error(`Bridge exited (${code}) before the expected response.`)
            }),
            new Promise((_, reject) => {
                timeout = setTimeout(() => reject(new Error('Timed out waiting for a bridge response.')), 3000)
            })
        ])
    } finally {
        clearTimeout(timeout)
    }
}

test.describe('stdioToStreamableHttp', () => {
    test('parses only an HTTP endpoint plus an environment-slot name', () => {
        const result = parseArgs([
            '--url',
            'https://mcp.example.test/mc/mcp',
            '--token-env',
            'NEO_MCP_REMOTE_TOKEN'
        ]);

        expect(result.endpoint.href).toBe('https://mcp.example.test/mc/mcp');
        expect(result.tokenEnv).toBe('NEO_MCP_REMOTE_TOKEN')
    });

    test('rejects unknown options, missing values, invalid protocols, and invalid env names', () => {
        expect(() => parseArgs([
            '--url',
            'https://mcp.example.test/mc/mcp',
            '--token-env',
            'NEO_MCP_REMOTE_TOKEN',
            '--token',
            'secret'
        ])).toThrow(/unknown option/i);
        expect(() => parseArgs([
            '--url',
            'https://mcp.example.test/mc/mcp',
            '--token-env'
        ])).toThrow(/argument missing/i);
        expect(() => parseArgs([
            '--url',
            'file:///tmp/mcp',
            '--token-env',
            'NEO_MCP_REMOTE_TOKEN'
        ])).toThrow(/endpoint protocol/);
        expect(() => parseArgs([
            '--url',
            'https://mcp.example.test/mc/mcp',
            '--token-env',
            'not valid'
        ])).toThrow(/environment variable name/)
    });

    test('exposes deterministic help without starting a bridge', () => {
        const
            output  = [],
            program = createProgram()
                .configureOutput({writeOut: value => output.push(value)})
                .exitOverride();
        let error;

        try {
            program.parse(['--help'], {from: 'user'})
        } catch (caught) {
            error = caught
        }

        expect(error?.code).toBe('commander.helpDisplayed');
        expect(output.join('')).toContain('--token-env <name>')
    });

    test('only closed local configuration errors cross the startup diagnostic boundary', () => {
        const
            reflectedBearer = 'remote body echoed Bearer must-not-print',
            getParseError   = argv => {
                try {
                    parseArgs(argv)
                } catch (error) {
                    return error
                }
            },
            localError = getParseError([
                '--url',
                'not a url',
                '--token-env',
                'NEO_MCP_REMOTE_TOKEN'
            ]);

        expect(getStartupFailureMessage(localError)).toBe('Bridge endpoint must be a valid URL.');
        expect(getStartupFailureMessage(new Error(reflectedBearer))).toBe('Neo MCP bridge failed to start.');
        expect(getStartupFailureMessage({message: reflectedBearer})).toBe('Neo MCP bridge failed to start.');
        expect(getStartupFailureMessage(null)).toBe('Neo MCP bridge failed to start.')
    });

    test('forwards both directions, binds the negotiated protocol, and closes once', async () => {
        const
            errors = [],
            local  = new FakeTransport(),
            remote = new FakeTransport(),
            bridge = await bridgeTransports({
                localTransport : local,
                remoteTransport: remote,
                onError        : error => errors.push(error)
            }),
            initialize = {
                jsonrpc: '2.0',
                id     : 7,
                method : 'initialize',
                params : {}
            },
            response = {
                jsonrpc: '2.0',
                id     : 7,
                result : {protocolVersion: '2025-11-25'}
            },
            reusedId = {
                jsonrpc: '2.0',
                id     : 7,
                result : {protocolVersion: 'poisoned-reused-id'}
            };

        local.onmessage(initialize);
        remote.onmessage(response);
        remote.onmessage(reusedId);
        await Promise.resolve();

        expect(remote.started).toBe(1);
        expect(local.started).toBe(1);
        expect(remote.messages).toEqual([initialize]);
        expect(local.messages).toEqual([response]);
        expect(remote.protocolVersion).toBe('2025-11-25');
        expect(errors).toEqual([]);

        await bridge.close();
        await bridge.close();

        expect(remote.terminated).toBe(1);
        expect(local.closed).toBe(1);
        expect(remote.closed).toBe(1)
    });

    test('answers discovery locally before initialize and forwards it after a successful initialize', async () => {
        const
            errors                   = [],
            local                    = new FakeTransport(),
            remote                   = new FakeTransport(),
            bridge                   = await bridgeTransports({localTransport: local, remoteTransport: remote, onError: error => errors.push(error)}),
            discoverBeforeInitialize = {jsonrpc: '2.0', id: 0, method: 'server/discover', params: {}},
            initialize               = {jsonrpc: '2.0', id: 1, method: 'initialize', params: {}},
            discoverAfterInitialize  = {jsonrpc: '2.0', id: 2, method: 'server/discover', params: {}};

        local.onmessage(discoverBeforeInitialize);
        await Promise.resolve();

        expect(local.messages).toEqual([{jsonrpc: '2.0', id: 0, error: {code: -32601, message: 'Method not found'}}]);
        expect(remote.messages).toEqual([]);
        expect([local.closed, remote.closed]).toEqual([0, 0]);

        local.onmessage(initialize);
        await Promise.resolve();
        remote.onmessage({jsonrpc: '2.0', id: 1, result: {protocolVersion: '2025-11-25'}});
        await Promise.resolve();
        local.onmessage(discoverAfterInitialize);
        await Promise.resolve();

        expect(remote.messages).toEqual([initialize, discoverAfterInitialize]);
        expect(remote.protocolVersion).toBe('2025-11-25');
        expect(errors).toEqual([]);
        expect([local.closed, remote.closed]).toEqual([0, 0]);

        await bridge.close()
    });

    test('an initialize error consumes the marker before a reused response id', async () => {
        const
            local  = new FakeTransport(),
            remote = new FakeTransport();

        await bridgeTransports({
            localTransport : local,
            remoteTransport: remote
        });

        local.onmessage({
            jsonrpc: '2.0',
            id     : 'initialize-1',
            method : 'initialize',
            params : {}
        });
        remote.onmessage({
            jsonrpc: '2.0',
            id     : 'initialize-1',
            error  : {code: -32603, message: 'initialization failed'}
        });
        remote.onmessage({
            jsonrpc: '2.0',
            id     : 'initialize-1',
            result : {protocolVersion: 'poisoned-reused-id'}
        });
        await Promise.resolve();

        expect(remote.protocolVersion).toBeNull()
    });

    test('a graceful close absorbs a termination failure and still closes both transports once', async () => {
        const
            errors = [],
            local  = new FakeTransport(),
            remote = new FakeTransport();

        remote.terminateSession = async () => {
            remote.terminated++;
            remote.onerror(new Error('remote response containing a secret'));
            throw new Error('remote response containing a secret')
        };

        const bridge = await bridgeTransports({
            localTransport : local,
            remoteTransport: remote,
            onError        : error => errors.push(error)
        });

        await bridge.close();

        expect(remote.terminated).toBe(1);
        expect(local.closed).toBe(1);
        expect(remote.closed).toBe(1);
        expect(errors).toEqual([])
    });

    test('names causes from a fixed vocabulary, never from error text', () => {
        const abort = new Error('This operation was aborted, Bearer must-not-print');

        abort.name = 'AbortError';

        expect(getBridgeErrorCause(new Error('SSE stream disconnected: TypeError: terminated'))).toBe('sse-disconnect');
        expect(getBridgeErrorCause(new Error('Failed to reconnect SSE stream: Bad Gateway'))).toBe('sse-reconnect-failed');
        expect(getBridgeErrorCause(new Error('Maximum reconnection attempts (2) exceeded.'))).toBe('sse-reconnect-exhausted');
        expect(getBridgeErrorCause(Object.assign(new Error('Error POSTing to endpoint: Bearer must-not-print'), {code: 503}))).toBe('http-503');
        expect(getBridgeErrorCause(Object.assign(new Error('Unexpected content type'), {code: -1}))).toBe('unexpected-content-type');
        expect(getBridgeErrorCause(new TypeError('fetch failed'))).toBe('network');
        expect(getBridgeErrorCause(abort)).toBe('timeout');
        expect(getBridgeErrorCause(new Error('Bearer must-not-print'))).toBe('unknown');
        expect(getBridgeErrorCause(undefined)).toBe('unknown')
    });

    test('survives a dropped stream with nothing pending and keeps forwarding', async () => {
        const
            {bridge, errors, local, recovered, remote} = await startInitializedBridge(),
            later                                      = {jsonrpc: '2.0', method: 'notifications/tools/list_changed'};

        remote.onerror(new Error('SSE stream disconnected: TypeError: terminated'));
        local.onmessage({jsonrpc: '2.0', id: 3, method: 'tools/list', params: {}});
        remote.onerror(new Error('Failed to reconnect SSE stream: Bad Gateway'));
        remote.onmessage(later);
        await flush();

        expect(errors).toEqual([]);
        expect(recovered).toEqual([
            'Neo MCP bridge kept its session after a transport error. Cause: sse-disconnect.',
            'Neo MCP bridge kept its session after a transport error. Cause: sse-reconnect-failed.'
        ]);
        expect(remote.messages.at(-1).id).toBe(3);
        expect(local.messages.at(-1)).toEqual(later);
        expect(local.closed).toBe(0);

        await bridge.close()
    });

    test('a dropped stream answers the lost request without closing local stdio or replaying it', async () => {
        const {errors, local, recovered, remote} = await startInitializedBridge();

        local.onmessage({jsonrpc: '2.0', id: 9, method: 'tools/call', params: {name: 'add_memory'}});
        await flush();
        remote.onerror(new Error('SSE stream disconnected: TypeError: terminated'));
        await flush();

        expect(errors).toEqual([]);
        expect(local.closed).toBe(0);
        expect(remote.closed).toBe(1);
        expect(local.messages.filter(message => message.id === 9)).toEqual([{
            jsonrpc: '2.0', id: 9,
            error  : {code: -32603, message: 'Neo MCP bridge could not deliver the request. Cause: sse-disconnect.', data: {outcome: 'unknown'}}
        }]);
        expect(remote.messages.filter(message => message.method === 'tools/call')).toHaveLength(1)
    });

    test('exhausted reconnection and a refused session retire only the remote transport', async () => {
        const exhausted = await startInitializedBridge();

        exhausted.remote.onerror(new Error('Maximum reconnection attempts (2) exceeded.'));
        await flush();

        expect(exhausted.errors).toEqual([]);
        expect(exhausted.recovered).toEqual(['Neo MCP bridge is renewing its remote session. Cause: sse-reconnect-exhausted.']);
        expect(exhausted.local.closed).toBe(0);
        await exhausted.bridge.close();

        const refused = await startInitializedBridge();

        refused.remote.send = async () => {
            const error = httpError(404, 'Error POSTing to endpoint: Session not found');

            refused.remote.onerror(error);
            throw error
        };
        refused.local.onmessage({jsonrpc: '2.0', id: 4, method: 'tools/call', params: {}});
        await flush();

        expect(refused.errors).toEqual([]);
        expect(refused.local.closed).toBe(0);
        expect(refused.local.messages.at(-1)).toMatchObject({id: 4, error: {data: {outcome: 'unknown'}}});
        await refused.bridge.close()
    });

    test('a lost notification keeps the session and renews nothing', async () => {
        let   factories                                  = 0;
        const {bridge, errors, local, recovered, remote} = await startInitializedBridge({
            createRemoteTransport: () => { factories++; return new FakeTransport() }
        });

        remote.sessionId = 'session-1';
        remote.send      = async message => {
            if (message.method === 'notifications/cancelled') throw httpError(502, 'Error POSTing to endpoint: Bad Gateway');
            remote.messages.push(message)
        };
        local.onmessage({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 1}});
        local.onmessage({jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}});
        await flush();

        expect(errors).toEqual([]);
        expect(recovered).toEqual(['Neo MCP bridge kept its session after a transport error. Cause: http-502.']);
        expect(factories).toBe(0);
        expect(remote.messages.at(-1)).toMatchObject({id: 2, method: 'tools/list'});
        expect(local.closed).toBe(0);
        await bridge.close()
    });

    test('a dropped stream with a request pending resumes the same session without a handshake', async () => {
        const
            sessions                                   = [],
            replacement                                = new FakeTransport(),
            {bridge, errors, local, recovered, remote} = await startInitializedBridge({
                createRemoteTransport: sessionId => { sessions.push(sessionId); return replacement }
            });

        remote.sessionId = 'session-1';
        local.onmessage({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'inert-write'}});
        await flush();
        remote.onerror(new Error('SSE stream disconnected: body'));
        local.onmessage({jsonrpc: '2.0', id: 4, method: 'tools/list', params: {}});
        await flush();

        expect(errors).toEqual([]);
        expect(recovered).toEqual(['Neo MCP bridge is resuming its remote session. Cause: sse-disconnect.']);
        expect(local.messages.find(message => message.id === 3)).toMatchObject({error: {data: {outcome: 'unknown'}}});
        expect(sessions).toEqual(['session-1']);
        expect(replacement.started).toBe(1);
        expect(replacement.streams).toBe(1);
        expect(replacement.protocolVersion).toBe('2025-11-25');
        expect(replacement.messages.map(message => message.method)).toEqual(['tools/list']);
        replacement.onmessage({jsonrpc: '2.0', id: 4, result: {tools: []}});
        await flush();
        expect(local.messages.at(-1)).toEqual({jsonrpc: '2.0', id: 4, result: {tools: []}});
        expect(local.closed).toBe(0);
        await bridge.close()
    });

    test('a refused resume renews with a fresh handshake', async () => {
        const
            sessions                                   = [],
            resumed                                    = new FakeTransport(),
            fresh                                      = new FakeTransport(),
            {bridge, errors, local, recovered, remote} = await startInitializedBridge({
                createRemoteTransport: sessionId => { sessions.push(sessionId); return sessionId ? resumed : fresh }
            });

        remote.sessionId  = 'session-1';
        resumed.sessionId = 'session-1';
        resumed.send      = async () => { throw httpError(404, 'Error POSTing to endpoint: Session not found') };
        remote.onerror(new Error('Maximum reconnection attempts (2) exceeded.'));
        local.onmessage({jsonrpc: '2.0', id: 5, method: 'tools/list', params: {}});
        await flush();
        local.onmessage({jsonrpc: '2.0', id: 6, method: 'tools/list', params: {}});
        await flush();

        expect(errors).toEqual([]);
        expect(recovered).toEqual([
            'Neo MCP bridge is resuming its remote session. Cause: sse-reconnect-exhausted.',
            'Neo MCP bridge is renewing its remote session. Cause: http-404.'
        ]);
        expect(local.messages.find(message => message.id === 5)).toMatchObject({error: {data: {outcome: 'unknown'}}});
        expect(sessions).toEqual(['session-1', undefined]);
        expect(fresh.messages[0]).toMatchObject({method: 'initialize'});
        fresh.onmessage({jsonrpc: '2.0', id: fresh.messages[0].id, result: {
            protocolVersion: '2025-11-25', capabilities: {}, serverInfo: {name: 'fixture', version: '1'}
        }});
        await flush();
        expect(fresh.messages.map(message => message.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
        expect(local.closed).toBe(0);
        await bridge.close()
    });

    test('a resume survives a replacement without resumeStream and one whose stream open rejects', async () => {
        for (const shape of ['absent', 'rejects']) {
            const
                replacement                                = new FakeTransport(),
                {bridge, errors, local, recovered, remote} = await startInitializedBridge({
                    createRemoteTransport: () => replacement
                });

            replacement.resumeStream = shape === 'absent' ? undefined :
                async () => { throw httpError(502, 'Error GETting endpoint: Bad Gateway') };
            remote.sessionId = 'session-1';
            remote.onerror(new Error('Maximum reconnection attempts (2) exceeded.'));
            local.onmessage({jsonrpc: '2.0', id: 7, method: 'tools/list', params: {}});
            await flush();

            expect(errors).toEqual([]);
            expect(recovered).toEqual(['Neo MCP bridge is resuming its remote session. Cause: sse-reconnect-exhausted.']);
            expect(replacement.messages.map(message => message.method)).toEqual(['tools/list']);
            expect(local.closed).toBe(0);
            await bridge.close()
        }
    });

    test('a response received before 404 retirement still settles once, while retirement fences late callbacks and local close (#1392)', async () => {
        const
            fresh                                      = new FakeTransport(),
            {bridge, errors, local, recovered, remote} = await startInitializedBridge({
                createRemoteTransport: () => fresh
            });

        // 1. Response -> 404 retirement before deferred delivery (plus a sibling still-pending write and a queued notification).
        local.onmessage({jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}});
        local.onmessage({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'inert-write'}});
        await flush();

        const retiredOnMessage = remote.onmessage;

        remote.onmessage({jsonrpc: '2.0', id: 2, result: {tools: []}});
        remote.onmessage({jsonrpc: '2.0', method: 'notifications/tools/list_changed'});
        remote.onerror(Object.assign(new Error('inert404'), {code: 404}));
        // 2. Retirement -> late response on the captured callback stays ignored and never duplicates replies.
        retiredOnMessage({jsonrpc: '2.0', id: 2, result: {tools: ['late-duplicate']}});
        retiredOnMessage({jsonrpc: '2.0', id: 3, result: {ok: true}});
        await flush();

        expect(errors).toEqual([]);
        expect(local.closed).toBe(0);
        expect(recovered).toEqual(['Neo MCP bridge is renewing its remote session. Cause: http-404.']);
        expect(local.messages.filter(message => message.id === 2)).toEqual([
            {jsonrpc: '2.0', id: 2, result: {tools: []}}
        ]);
        expect(local.messages.filter(message => message.id === 3)).toEqual([
            {
                jsonrpc: '2.0',
                id     : 3,
                error  : {
                    code   : -32603,
                    message: 'Neo MCP bridge could not deliver the request. Cause: http-404.',
                    data   : {outcome: 'unknown'}
                }
            }
        ]);
        expect(local.messages.some(message => message.method === 'notifications/tools/list_changed')).toBe(false);
        expect(remote.messages.filter(message => message.id === 2 || message.id === 3)).toHaveLength(2);

        // 3. Later requests retain recovery behaviour on the renewed transport without replaying 2 or 3.
        local.onmessage({jsonrpc: '2.0', id: 4, method: 'tools/list', params: {}});
        await flush();
        expect(fresh.messages[0]).toMatchObject({method: 'initialize'});
        fresh.onmessage({jsonrpc: '2.0', id: fresh.messages[0].id, result: {
            protocolVersion: '2025-11-25', capabilities: {}, serverInfo: {name: 'fixture', version: '1'}
        }});
        await flush();
        expect(fresh.messages.map(message => message.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
        expect(fresh.messages.at(-1).id).toBe(4);

        // 4. Response -> local close before deferred delivery stays terminal.
        fresh.onmessage({jsonrpc: '2.0', id: 4, result: {tools: ['after-close']}});
        await bridge.close();
        await flush();

        expect(local.messages.filter(message => message.id === 4)).toEqual([]);
        expect(local.closed).toBe(1)
    });

    test('a request whose delivery fails is answered locally while the session stays open', async () => {
        const {bridge, errors, local, recovered, remote} = await startInitializedBridge();

        remote.send = async message => {
            if (message.id === 11) {
                const error = httpError(502, 'Error POSTing to endpoint: Bearer must-not-print');

                // the SDK's order: onerror first, then the rejection
                remote.onerror(error);
                throw error
            }

            remote.messages.push(message)
        };
        local.onmessage({jsonrpc: '2.0', id: 11, method: 'tools/call', params: {}});
        local.onmessage({jsonrpc: '2.0', id: 12, method: 'tools/call', params: {}});
        await flush();

        expect(local.messages.at(-1)).toEqual({
            jsonrpc: '2.0',
            id     : 11,
            error  : {code: -32603, message: 'Neo MCP bridge could not deliver the request. Cause: http-502.', data: {outcome: 'unknown'}}
        });
        expect(remote.messages.at(-1).id).toBe(12);
        expect(recovered).toEqual(['Neo MCP bridge kept its session after a transport error. Cause: http-502.']);
        expect(errors).toEqual([]);
        expect(JSON.stringify(local.messages)).not.toContain('must-not-print');
        expect(local.closed).toBe(0);

        await bridge.close()
    });

    test('a retried reconnect survives in the SDK order, and exhaustion retires the remote', async () => {
        for (const [raw, cause] of [
            [httpError(502, 'Failed to open SSE stream: Bad Gateway'), 'http-502'],
            [new TypeError('fetch failed'),                            'network']
        ]) {
            const {errors, local, recovered, remote} = await startInitializedBridge();

            // one failed reconnect attempt as the SDK reports it: the raw error, then its wrapper, then a retry
            remote.onerror(raw);
            remote.onerror(new Error(`Failed to reconnect SSE stream: ${raw.message}`));
            await flush();

            expect(errors).toEqual([]);
            expect(recovered).toEqual([
                `Neo MCP bridge kept its session after a transport error. Cause: ${cause}.`,
                'Neo MCP bridge kept its session after a transport error. Cause: sse-reconnect-failed.'
            ]);
            expect(local.closed).toBe(0);

            remote.onerror(new Error('Maximum reconnection attempts (2) exceeded.'));
            await flush();

            expect(errors).toEqual([]);
            expect(local.closed).toBe(0);
            expect(remote.closed).toBe(1)
        }
    });

    test('an auth refusal on the stream GET closes, with no survival report', async () => {
        for (const code of [401, 403]) {
            const {errors, local, recovered, remote} = await startInitializedBridge();

            remote.onerror(httpError(code, 'Failed to open SSE stream: refused'));
            await flush();

            expect(errors).toEqual([`Neo MCP bridge transport failed. Cause: http-${code}.`]);
            expect(recovered).toEqual([]);
            expect(local.closed).toBe(1)
        }
    });

    test('a pending send aborted by the close reports nothing after it', async () => {
        const {errors, local, recovered, remote} = await startInitializedBridge();
        let abortPending;

        remote.send = message => message.id === 8
            ? new Promise((resolve, reject) => {
                abortPending = () => reject(Object.assign(new Error('This operation was aborted'), {name: 'AbortError'}))
            })
            : Promise.resolve().then(() => {
                const error = httpError(403, 'Error POSTing to endpoint: Session not found');

                remote.onerror(error);
                throw error
            });
        local.onmessage({jsonrpc: '2.0', id: 8, method: 'tools/call', params: {}});
        local.onmessage({jsonrpc: '2.0', id: 9, method: 'tools/call', params: {}});
        await flush();
        abortPending();
        await flush();

        expect(errors).toEqual(['Neo MCP bridge transport failed. Cause: http-403.']);
        expect(recovered).toEqual([]);
        expect(local.messages.some(message => message.id === 8)).toBe(false);
        expect(local.closed).toBe(1)
    });

    test('a session, auth or protocol refusal on a request stays terminal in the SDK order', async () => {
        for (const [code, cause] of [[401, 'http-401'], [403, 'http-403'], [-1, 'unexpected-content-type']]) {
            const {errors, local, recovered, remote} = await startInitializedBridge();

            remote.send = async () => {
                const error = httpError(code, 'refused');

                remote.onerror(error);
                throw error
            };
            local.onmessage({jsonrpc: '2.0', id: 7, method: 'tools/call', params: {}});
            await flush();

            expect(errors).toEqual([`Neo MCP bridge transport failed. Cause: ${cause}.`]);
            expect(recovered).toEqual([]);
            expect(local.closed).toBe(1)
        }
    });

    test('a delivered cancellation retires its request, while a live request is answered on a drop', async () => {
        const
            drop      = () => new Error('SSE stream disconnected: TypeError: terminated'),
            cancelled = await startInitializedBridge(),
            live      = await startInitializedBridge();

        for (const {local} of [cancelled, live]) {
            local.onmessage({jsonrpc: '2.0', id: 5, method: 'tools/call', params: {}});
            local.onmessage({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 5}})
        }

        live.local.onmessage({jsonrpc: '2.0', id: 6, method: 'tools/call', params: {}});
        await flush();
        cancelled.remote.onerror(drop());
        live.remote.onerror(drop());
        await flush();

        expect(cancelled.errors).toEqual([]);
        expect(cancelled.local.closed).toBe(0);
        expect(live.errors).toEqual([]);
        expect(live.local.closed).toBe(0);
        expect(live.local.messages.filter(message => message.id === 5)).toEqual([]);
        expect(live.local.messages.find(message => message.id === 6).error.data).toEqual({outcome: 'unknown'});
        await live.bridge.close();

        await cancelled.bridge.close()
    });

    test('with the real SDK client, a 502 keeps the session and a 404 retires only the remote', async () => {
        const server = createServer(async (request, response) => {
            if (request.method === 'GET') {
                response.writeHead(502).end();
                return
            }

            let body = '';

            for await (const chunk of request) body += chunk;

            const message = JSON.parse(body);

            if (message.method === 'initialize') {
                response.writeHead(200, {'content-type': 'application/json', 'mcp-session-id': 'session-1'}).end(JSON.stringify({
                    jsonrpc: '2.0', id: message.id,
                    result : {protocolVersion: '2025-06-18', capabilities: {}, serverInfo: {name: 'fixture', version: '1.0.0'}}
                }))
            } else if (!Object.hasOwn(message, 'id')) {
                response.writeHead(202).end()
            } else if (message.id === 2) {
                response.writeHead(502).end('Bad Gateway')
            } else if (message.id === 3) {
                response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({jsonrpc: '2.0', id: 3, result: {tools: []}}))
            } else {
                response.writeHead(404).end('Session not found')
            }
        });

        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

        const
            errors    = [],
            recovered = [],
            local     = new FakeTransport(),
            remote    = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`)),
            answer    = id => local.messages.find(message => message.id === id);

        try {
            await bridgeTransports({
                localTransport : local,
                remoteTransport: remote,
                onError        : error => errors.push(error.message),
                onRecovered    : error => recovered.push(error.message)
            });

            local.onmessage({jsonrpc: '2.0', id: 1, method: 'initialize', params: {
                protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'fixture', version: '1.0.0'}
            }});
            await expect.poll(() => answer(1)).toBeTruthy();
            local.onmessage({jsonrpc: '2.0', method: 'notifications/initialized'});
            await expect.poll(() => recovered.length).toBe(1);

            local.onmessage({jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}});
            await expect.poll(() => answer(2)).toBeTruthy();
            local.onmessage({jsonrpc: '2.0', id: 3, method: 'tools/list', params: {}});
            await expect.poll(() => answer(3)).toBeTruthy();

            expect(errors).toEqual([]);
            expect(local.closed).toBe(0);
            expect(answer(2).error.message).toBe('Neo MCP bridge could not deliver the request. Cause: http-502.');
            expect(answer(3).result).toEqual({tools: []});
            // the GET's 502 reaches onerror twice as one object and is reported once; the request's 502 once, by its send
            expect(recovered).toEqual([
                'Neo MCP bridge kept its session after a transport error. Cause: http-502.',
                'Neo MCP bridge kept its session after a transport error. Cause: http-502.'
            ]);

            local.onmessage({jsonrpc: '2.0', id: 4, method: 'tools/list', params: {}});
            await expect.poll(() => answer(4)).toBeTruthy();
            expect(errors).toEqual([]);
            expect(local.closed).toBe(0);
            expect(answer(4).error.data).toEqual({outcome: 'unknown'});
            expect(recovered).toHaveLength(3)
        } finally {
            await remote.close().catch(() => {});
            await new Promise(resolve => server.close(resolve))
        }
    });


    test('with the real SDK client, a lost notification keeps the session id and costs no handshake', async () => {
        const
            requests = [],
            server   = createServer(async (request, response) => {
                if (request.method !== 'POST') {
                    response.writeHead(405).end();
                    return
                }

                let body = '';

                for await (const chunk of request) body += chunk;

                const message = JSON.parse(body);

                requests.push({method: message.method, session: request.headers['mcp-session-id']});

                if (message.method === 'initialize') {
                    response.writeHead(200, {'content-type': 'application/json', 'mcp-session-id': 'session-1'}).end(JSON.stringify({
                        jsonrpc: '2.0', id: message.id,
                        result : {protocolVersion: '2025-06-18', capabilities: {}, serverInfo: {name: 'fixture', version: '1.0.0'}}
                    }))
                } else if (message.method === 'notifications/cancelled') {
                    response.writeHead(502).end('Bad Gateway')
                } else if (!Object.hasOwn(message, 'id')) {
                    response.writeHead(202).end()
                } else {
                    response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({jsonrpc: '2.0', id: message.id, result: {tools: []}}))
                }
            });

        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

        const
            errors    = [],
            recovered = [],
            local     = new FakeTransport(),
            endpoint  = new URL(`http://127.0.0.1:${server.address().port}/mcp`),
            remote    = new StreamableHTTPClientTransport(endpoint),
            answer    = id => local.messages.find(message => message.id === id);

        try {
            await bridgeTransports({
                localTransport       : local,
                remoteTransport      : remote,
                createRemoteTransport: sessionId => new StreamableHTTPClientTransport(endpoint, {sessionId}),
                onError              : error => errors.push(error.message),
                onRecovered          : error => recovered.push(error.message)
            });

            local.onmessage({jsonrpc: '2.0', id: 1, method: 'initialize', params: {
                protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'fixture', version: '1.0.0'}
            }});
            await expect.poll(() => answer(1)).toBeTruthy();
            local.onmessage({jsonrpc: '2.0', method: 'notifications/initialized'});
            local.onmessage({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 1}});
            await expect.poll(() => recovered.length).toBe(1);
            local.onmessage({jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}});
            await expect.poll(() => answer(2)).toBeTruthy();

            expect(errors).toEqual([]);
            expect(recovered).toEqual(['Neo MCP bridge kept its session after a transport error. Cause: http-502.']);
            expect(answer(2).result).toEqual({tools: []});
            expect(requests.filter(({method}) => method === 'initialize')).toHaveLength(1);
            expect(requests.at(-1)).toEqual({method: 'tools/list', session: 'session-1'});
            expect(local.closed).toBe(0)
        } finally {
            await remote.close().catch(() => {});
            await new Promise(resolve => server.close(resolve))
        }
    });

    test('concurrent future calls share a hidden handshake and ignore every retired callback', async () => {
        const replacement                     = new FakeTransport();
        let   factories                       = 0;
        const {bridge, errors, local, remote} = await startInitializedBridge({
            createRemoteTransport: () => { factories++; return replacement }
        });
        try {
            local.onmessage({jsonrpc: '2.0', id: 9, method: 'tools/call', params: {name: 'inert-write'}});
            await flush();
            const lateMessage = remote.onmessage, lateError = remote.onerror, lateClose = remote.onclose;
            lateError(new Error('SSE stream disconnected: secret-shaped-body'));
            lateError(new Error('SSE stream disconnected: duplicate'));
            local.onmessage({jsonrpc: '2.0', id: 9, method: 'tools/list', params: {}});
            local.onmessage({jsonrpc: '2.0', id: 10, method: 'tools/list', params: {}});
            await flush();

            expect(factories).toBe(1);
            expect(replacement.messages).toHaveLength(1);
            expect(replacement.messages[0]).toMatchObject({method: 'initialize', params: {}});
            const initId = replacement.messages[0].id;
            lateMessage({jsonrpc: '2.0', id: 9, result: {poison: true}});
            lateClose();
            replacement.onmessage({jsonrpc: '2.0', id: initId, result: {
                protocolVersion: '2025-11-25', capabilities: {}, serverInfo: {name: 'fixture', version: '1'}
            }});
            await flush();

            expect(replacement.messages.map(message => message.method)).toEqual([
                'initialize', 'notifications/initialized', 'tools/list', 'tools/list'
            ]);
            expect(replacement.protocolVersion).toBe('2025-11-25');
            expect(remote.messages.filter(message => message.method === 'tools/call')).toHaveLength(1);
            expect(replacement.messages.some(message => message.method === 'tools/call')).toBe(false);
            replacement.onmessage({jsonrpc: '2.0', id: 9, result: {tools: []}});
            replacement.onmessage({jsonrpc: '2.0', id: 10, result: {tools: []}});
            await flush();
            expect(local.messages.filter(message => message.id === 9)).toHaveLength(2);
            expect(local.messages.filter(message => message.id === initId)).toEqual([]);
            expect(local.messages.some(message => message.result?.poison)).toBe(false);
            expect(local.closed).toBe(0);
            expect(errors).toEqual([])
        } finally {
            await bridge.close()
        }
    });

    test('replacement handshake timeouts settle waiting calls and allow a later attempt', async () => {
        const replacements            = [];
        const {bridge, local, remote} = await startInitializedBridge({
            createRemoteTransport: () => {
                const transport = new FakeTransport();
                replacements.push(transport);
                return transport
            },
            reinitializeTimeoutMs: 20
        });
        try {
            remote.onerror(httpError(404, 'Session not found'));
            local.onmessage({jsonrpc: '2.0', id: 21, method: 'tools/list', params: {}});
            local.onmessage({jsonrpc: '2.0', id: 22, method: 'tools/list', params: {}});
            await expect.poll(() => local.messages.filter(message => [21,22].includes(message.id)).length).toBe(2);
            expect(local.messages.filter(message => [21,22].includes(message.id)).every(
                message => message.error?.message.endsWith('Cause: timeout.')
            )).toBe(true);
            expect(replacements[0].closed).toBe(1);
            expect(local.closed).toBe(0);

            local.onmessage({jsonrpc: '2.0', id: 23, method: 'tools/list', params: {}});
            await flush();
            expect(replacements).toHaveLength(2);
            await bridge.close();
            replacements[1].onmessage?.({jsonrpc: '2.0', id: replacements[1].messages[0].id, result: {
                protocolVersion: '2025-11-25', capabilities: {}, serverInfo: {name: 'fixture', version: '1'}
            }});
            await flush();
            expect(replacements[1].messages.some(message => message.method === 'tools/list')).toBe(false)
        } finally {
            await bridge.close()
        }
    });

    test('a replacement cannot change the negotiated protocol or capabilities', async () => {
        for (const delta of [{protocolVersion: '2025-06-18'}, {capabilities: {tools: {}}}, {protocolVersion: null}]) {
            const replacement                     = new FakeTransport();
            const {bridge, errors, local, remote} = await startInitializedBridge({
                createRemoteTransport: () => replacement
            });
            remote.onerror(httpError(404, 'Session not found'));
            local.onmessage({jsonrpc: '2.0', id: 31, method: 'tools/list', params: {}});
            await flush();
            replacement.onmessage({jsonrpc: '2.0', id: replacement.messages[0].id, result: {
                protocolVersion: '2025-11-25', capabilities: {}, serverInfo: {name: 'fixture', version: '1'}, ...delta
            }});
            await flush();
            expect(local.closed).toBe(1);
            expect(errors).toEqual(['Neo MCP bridge transport failed. Cause: protocol-mismatch.']);
            expect(replacement.messages.some(message => message.method === 'tools/list')).toBe(false);
            await bridge.close()
        }
    });


    test('projects tools.listChanged on initialize and emits tools/list_changed once after replacement, never on resume', async () => {
        const
            remoteCaps                      = {tools: {listChanged: false}, experimental: {'neo-wake-substrate': {version: '1.0'}}},
            replacements                    = [],
            resumed                         = [],
            {bridge, errors, local, remote} = await startInitializedBridge({
                capabilities         : remoteCaps,
                createRemoteTransport: sessionId => {
                    const transport = new FakeTransport();
                    if (sessionId) {
                        transport.sessionId = sessionId;
                        resumed.push(transport)
                    } else {
                        replacements.push(transport)
                    }
                    return transport
                }
            });

        try {
            // Initial initialize projects tools.listChanged: true without mutating the remote payload or dropping siblings.
            expect(local.messages[0].result.capabilities).toEqual({
                tools       : {listChanged: true},
                experimental: {'neo-wake-substrate': {version: '1.0'}}
            });
            expect(remoteCaps.tools.listChanged).toBe(false);
            expect(local.messages.filter(message => message.method === 'notifications/tools/list_changed')).toEqual([]);

            // Same-session resume via resumeSessionId must NOT emit notifications/tools/list_changed.
            remote.sessionId = 'sess-1';
            local.onmessage({jsonrpc: '2.0', id: 10, method: 'tools/call', params: {name: 'inert'}});
            await flush();
            remote.onerror(new Error('SSE stream disconnected: transient'));
            local.onmessage({jsonrpc: '2.0', id: 11, method: 'tools/list', params: {}});
            await flush();
            expect(resumed).toHaveLength(1);
            expect(local.messages.filter(message => message.method === 'notifications/tools/list_changed')).toEqual([]);

            // 404 refuses the session; concurrent queued calls share one fresh handshake and emit exactly one notification
            // strictly before queued calls are forwarded to the replacement transport.
            resumed[0].onerror(httpError(404, 'Session not found'));
            local.onmessage({jsonrpc: '2.0', id: 12, method: 'tools/list', params: {}});
            local.onmessage({jsonrpc: '2.0', id: 13, method: 'tools/list', params: {}});
            await flush();

            const
                replacement = replacements[0],
                order       = [],
                origLocal   = local.send.bind(local),
                origRemote  = replacement.send.bind(replacement);

            local.send = async message => {
                if (message.method === 'notifications/tools/list_changed') order.push('local:tools/list_changed');
                return origLocal(message)
            };
            replacement.send = async message => {
                if (message.method === 'tools/list') order.push(`remote:tools/list:${message.id}`);
                return origRemote(message)
            };

            // Replacement returns raw remote capabilities (listChanged: false); bridge must accept it against raw initializeResult.
            replacement.onmessage({jsonrpc: '2.0', id: replacement.messages[0].id, result: {
                protocolVersion: '2025-11-25',
                capabilities   : structuredClone(remoteCaps),
                serverInfo     : {name: 'fixture', version: '2'}
            }});
            await flush();

            expect(errors).toEqual([]);
            expect(local.closed).toBe(0);
            expect(local.messages.filter(message => message.method === 'notifications/tools/list_changed')).toEqual([
                {jsonrpc: '2.0', method: 'notifications/tools/list_changed'}
            ]);
            expect(order).toEqual(['local:tools/list_changed', 'remote:tools/list:12', 'remote:tools/list:13'])
        } finally {
            await bridge.close()
        }

        // Servers omitting capabilities.tools are forwarded unchanged and emit zero tools/list_changed notifications.
        const
            nonToolsReplacement = new FakeTransport(),
            nonTools            = await startInitializedBridge({
                capabilities         : {},
                createRemoteTransport: () => nonToolsReplacement
            });

        try {
            expect(nonTools.local.messages[0].result.capabilities).toEqual({});
            nonTools.remote.onerror(httpError(404, 'Session not found'));
            nonTools.local.onmessage({jsonrpc: '2.0', id: 14, method: 'ping', params: {}});
            await flush();
            nonToolsReplacement.onmessage({jsonrpc: '2.0', id: nonToolsReplacement.messages[0].id, result: {
                protocolVersion: '2025-11-25', capabilities: {}, serverInfo: {name: 'fixture', version: '2'}
            }});
            await flush();
            expect(nonTools.local.messages.filter(message => message.method === 'notifications/tools/list_changed')).toEqual([]);
            expect(nonTools.errors).toEqual([])
        } finally {
            await nonTools.bridge.close()
        }
    });

    test('fails terminally if emitting tools/list_changed fails on local transport', async () => {
        const
            replacement                                = new FakeTransport(),
            {bridge, errors, local, recovered, remote} = await startInitializedBridge({
                capabilities         : {tools: {listChanged: false}},
                createRemoteTransport: () => replacement
            });

        try {
            const origSend = local.send.bind(local);
            local.send = async message => {
                if (message.method === 'notifications/tools/list_changed') {
                    throw new Error('local stdio broken pipe')
                }
                return origSend(message)
            };

            remote.onerror(httpError(404, 'Session not found'));
            local.onmessage({jsonrpc: '2.0', id: 21, method: 'tools/list', params: {}});
            await flush();
            replacement.onmessage({jsonrpc: '2.0', id: replacement.messages[0].id, result: {
                protocolVersion: '2025-11-25', capabilities: {tools: {listChanged: false}}, serverInfo: {name: 'fixture', version: '2'}
            }});
            await flush();

            expect(errors).toEqual(['Neo MCP bridge transport failed. Cause: unknown.']);
            expect(local.closed).toBe(1);
            expect(recovered).toEqual(['Neo MCP bridge is renewing its remote session. Cause: http-404.']);
            expect(replacement.messages.some(message => message.method === 'tools/list')).toBe(false)
        } finally {
            await bridge.close()
        }
    });


    test('server requests during recovery bypass the handshake flight and late responses cannot change generation', async () => {
        const replacements            = [];
        const {bridge, local, remote} = await startInitializedBridge({
            createRemoteTransport: () => {
                const transport = new FakeTransport();
                replacements.push(transport);
                return transport
            }
        });
        try {
            remote.onmessage({jsonrpc: '2.0', id: 1, method: 'ping'});
            await flush();
            const oldPingId = local.messages.at(-1).id;
            remote.onerror(httpError(404, 'Session not found'));
            local.onmessage({jsonrpc: '2.0', id: oldPingId, result: {}});
            await flush();
            expect(replacements).toHaveLength(0);

            local.onmessage({jsonrpc: '2.0', id: 41, method: 'tools/list'});
            await flush();
            const replacement = replacements[0], initId = replacement.messages[0].id;
            replacement.onmessage({jsonrpc: '2.0', id: 1, method: 'ping'});
            await flush();
            const newPingId = local.messages.at(-1).id;
            expect(newPingId).not.toBe(oldPingId);
            local.onmessage({jsonrpc: '2.0', id: oldPingId, result: {poison: true}});
            replacement.onmessage({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 1}});
            await flush();
            expect(local.messages.at(-1)).toMatchObject({method: 'notifications/cancelled', params: {requestId: newPingId}});
            local.onmessage({jsonrpc: '2.0', id: newPingId, result: {}});
            await flush();
            expect(replacement.messages.at(-1)).toEqual({jsonrpc: '2.0', id: 1, result: {}});
            expect(replacement.messages.some(message => message.result?.poison)).toBe(false);
            expect(replacement.messages.some(message => message.method === 'tools/list')).toBe(false);
            replacement.onmessage({jsonrpc: '2.0', id: initId, result: {
                protocolVersion: '2025-11-25', capabilities: {}, serverInfo: {name: 'fixture', version: '1'}
            }});
            await flush();
            expect(replacement.messages.at(-1).method).toBe('tools/list')
        } finally {
            await bridge.close()
        }
    });

    test('closes both sides when partial startup fails', async () => {
        const
            local  = new FakeTransport(),
            remote = new FakeTransport();

        local.start = async () => {
            local.started++;
            throw new Error('stdio unavailable')
        };

        await expect(bridgeTransports({
            localTransport : local,
            remoteTransport: remote
        })).rejects.toThrow(/stdio unavailable/);

        expect(remote.started).toBe(1);
        expect(local.started).toBe(1);
        expect(local.closed).toBe(1);
        expect(remote.closed).toBe(1)
    });

    test('rejects an absent bearer before either transport starts', async () => {
        const
            local  = new FakeTransport(),
            remote = new FakeTransport();

        await expect(startBridge({
            endpoint       : new URL('https://mcp.example.test/mc/mcp'),
            token          : '',
            localTransport : local,
            remoteTransport: remote
        })).rejects.toThrow(/missing or empty/);

        expect(local.started).toBe(0);
        expect(remote.started).toBe(0)
    });

    test('reports bounded local CLI configuration failures without echoing secret-shaped input', () => {
        const
            secretShapedUrl   = 'not-a-url-with-secret-shaped-input',
            tokenShapedSlot   = 'ghp_SENTINEL_TOKEN_ENV_VALUE',
            unknownTokenValue = 'SENTINEL_ARGV_TOKEN_VALUE',
            subprocessEnv     = Object.fromEntries(
                Object.entries(process.env).filter(([key]) => !['FORCE_COLOR', 'NO_COLOR'].includes(key))
            ),
            cases             = [{
                args: [
                    '--url',
                    'https://mcp.example.test/mc/mcp',
                    '--token-env',
                    tokenShapedSlot
                ],
                expected: 'Bridge bearer environment slot is missing or empty.',
                env     : Object.fromEntries(
                    Object.entries(subprocessEnv).filter(([key]) => key !== tokenShapedSlot)
                )
            }, {
                args: [
                    '--url',
                    secretShapedUrl,
                    '--token-env',
                    'NEO_MCP_REMOTE_TOKEN'
                ],
                expected: 'Bridge endpoint must be a valid URL.'
            }, {
                args: [
                    '--url',
                    'file:///private/secret-shaped-path',
                    '--token-env',
                    'NEO_MCP_REMOTE_TOKEN'
                ],
                expected: "Bridge endpoint protocol must be 'http:' or 'https:'."
            }, {
                args: [
                    '--url',
                    'https://mcp.example.test/mc/mcp',
                    '--token-env',
                    'invalid secret-shaped slot'
                ],
                expected: 'Bridge token environment slot must be a valid environment variable name.'
            }, {
                args: [
                    '--url',
                    'https://mcp.example.test/mc/mcp',
                    '--token-env',
                    'NEO_MCP_REMOTE_TOKEN',
                    `--token=${unknownTokenValue}`
                ],
                expected: 'Neo MCP bridge failed to start.'
            }, {
                args: [
                    '--url',
                    'https://mcp.example.test/mc/mcp'
                ],
                expected: 'Neo MCP bridge failed to start.'
            }, {
                args: [
                    '--url',
                    'https://mcp.example.test/mc/mcp',
                    '--token-env'
                ],
                expected: 'Neo MCP bridge failed to start.'
            }];

        for (const fixture of cases) {
            const result = spawnSync(process.execPath, [BRIDGE_ENTRYPOINT, ...fixture.args], {
                encoding: 'utf8',
                env     : fixture.env || {...subprocessEnv, NEO_MCP_REMOTE_TOKEN: 'must-not-print'}
            });

            expect(result.status).toBe(1);
            expect(result.stderr).toBe(`${fixture.expected}\n`);
            expect(result.stderr).not.toContain(secretShapedUrl);
            expect(result.stderr).not.toContain('/private/secret-shaped-path');
            expect(result.stderr).not.toContain('invalid secret-shaped slot');
            expect(result.stderr).not.toContain(tokenShapedSlot);
            expect(result.stderr).not.toContain(unknownTokenValue);
            expect(result.stderr).not.toContain('must-not-print')
        }
    })

    test('a reflected bearer response produces one sanitized error and exits nonzero', async () => {
        const
            token  = 'reflected-bearer-must-not-leak',
            server = createServer((request, response) => {
                response.statusCode = 500;
                response.end(`remote body echoed ${request.headers.authorization}`)
            });

        await new Promise((resolve, reject) => {
            server.listen(0, '127.0.0.1', resolve);
            server.once('error', reject)
        });

        const
            endpoint = `http://127.0.0.1:${server.address().port}/mcp`,
            child    = spawn(process.execPath, [
                BRIDGE_ENTRYPOINT,
                '--url',
                endpoint,
                '--token-env',
                'NEO_REFLECTED_BEARER'
            ], {
                env  : {...process.env, NEO_REFLECTED_BEARER: token},
                stdio: ['pipe', 'pipe', 'pipe']
            });
        let stderr = '';

        child.stderr.on('data', chunk => {
            stderr += chunk
        });
        child.stdin.on('error', () => {});
        child.stdin.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id     : 1,
            method : 'initialize',
            params : {
                capabilities : {},
                clientInfo   : {name: 'negative-fixture', version: '1.0.0'},
                protocolVersion: '2025-11-25'
            }
        })}\n`);

        try {
            const [code] = await once(child, 'close');

            expect(code).toBe(1);
            expect(stderr).not.toContain(token);
            expect(stderr).not.toContain('remote body echoed');
            expect(stderr.match(/Neo MCP bridge transport failed\./g)).toHaveLength(1);
            expect(stderr).toContain('Neo MCP bridge transport failed. Cause: http-500.')
        } finally {
            await new Promise(resolve => server.close(resolve))
        }
    })

    test('the executable resumes after committed-write SSE loss and renews after a 404, without replay or stdio EOF', async () => {
        let writes = 0, sessionNumber = 0;
        const
            token    = 'inert-loopback-fixture-token',
            requests = [],
            streams  = [],
            server   = createServer(async (request, response) => {
                if (request.method === 'GET') {
                    streams.push(request.headers['mcp-session-id']);
                    response.writeHead(405);
                    response.end();
                    return
                }
                if (request.method === 'DELETE') {
                    response.writeHead(200);
                    response.end();
                    return
                }
                if (request.method !== 'POST') {
                    response.writeHead(405);
                    response.end();
                    return
                }

                const chunks = [];

                for await (const chunk of request) chunks.push(chunk);

                const message = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null,
                      method  = message?.method,
                      session = request.headers['mcp-session-id'];

                requests.push({method, id: message?.id, session});

                const sendJson = (status, body, headers = {}) => {
                    response.writeHead(status, {'content-type': 'application/json', ...headers});
                    response.end(JSON.stringify(body))
                };

                if (request.headers.authorization !== `Bearer ${token}`) {
                    sendJson(401, {jsonrpc: '2.0', id: message?.id ?? null, error: {code: -32000, message: 'Unauthorized'}});
                    return
                }

                if (method === 'initialize') {
                    sessionNumber++;
                    sendJson(200, {
                        jsonrpc: '2.0', id: message.id,
                        result : {protocolVersion: '2025-11-25', capabilities: {tools: {}}, serverInfo: {name: 'loopback-fixture', version: '1.0.0'}}
                    }, {'mcp-session-id': `inert-session-${sessionNumber}`});
                    return
                }

                if (session !== `inert-session-${sessionNumber}` || message.id === 6) {
                    sendJson(404, {jsonrpc: '2.0', id: message?.id ?? null, error: {code: -32000, message: 'Session required'}});
                    return
                }

                if (method === 'notifications/initialized') {
                    response.writeHead(202);
                    response.end();
                    return
                }

                if (method === 'tools/call') {
                    writes++;
                    response.writeHead(200, {'content-type': 'text/event-stream'});
                    response.write(': committed; response intentionally lost\n\n');
                    setTimeout(() => response.destroy(), 10);
                    return
                }

                if (method === 'tools/list') {
                    sendJson(200, {jsonrpc: '2.0', id: message.id, result: {tools: [{name: 'fixture_tool', description: 'Inert loopback tool', inputSchema: {type: 'object', properties: {}}}]}});
                    return
                }

                // Model a real Streamable HTTP server that refuses discovery without initialization.
                sendJson(400, {jsonrpc: '2.0', id: message?.id ?? null, error: {code: -32601, message: 'Method not found'}})
            });

        await new Promise((resolve, reject) => {
            server.listen(0, '127.0.0.1', resolve);
            server.once('error', reject)
        });

        const
            endpoint = `http://127.0.0.1:${server.address().port}/mcp`,
            child    = spawn(process.execPath, [BRIDGE_ENTRYPOINT, '--url', endpoint, '--token-env', 'NEO_LOOPBACK_FIXTURE_TOKEN'], {
                env: {
                    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !['FORCE_COLOR', 'NO_COLOR'].includes(key))),
                    NEO_LOOPBACK_FIXTURE_TOKEN: token
                },
                stdio: ['pipe', 'pipe', 'pipe']
            }),
            stdout = createInterface({input: child.stdout}),
            lines = stdout[Symbol.asyncIterator]();
        let stderr = '';

        child.stderr.on('data', chunk => { stderr += chunk });

        try {
            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 1, method: 'server/discover', params: {}})}\n`);
            expect(await readBridgeMessage(lines, child)).toEqual({jsonrpc: '2.0', id: 1, error: {code: -32601, message: 'Method not found'}});

            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 2, method: 'initialize', params: {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'fixture-client', version: '1.0.0'}}})}\n`);
            expect(await readBridgeMessage(lines, child)).toMatchObject({jsonrpc: '2.0', id: 2, result: {protocolVersion: '2025-11-25', capabilities: {tools: {listChanged: true}}}});

            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})}\n`);
            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 3, method: 'tools/list', params: {}})}\n`);
            expect(await readBridgeMessage(lines, child)).toEqual({jsonrpc: '2.0', id: 3, result: {tools: [{name: 'fixture_tool', description: 'Inert loopback tool', inputSchema: {type: 'object', properties: {}}}]}});

            expect(requests.map(({method}) => method)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
            expect(requests[0].session).toBeUndefined();
            expect(requests.slice(1).every(({session}) => session === 'inert-session-1')).toBe(true);
            expect(stderr).toBe('');

            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 4, method: 'tools/call', params: {name: 'inert-write'}})}\n`);
            expect(await readBridgeMessage(lines, child)).toMatchObject({id: 4, error: {
                code: -32603, data: {outcome: 'unknown'}
            }});
            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 5, method: 'tools/list', params: {}})}\n`);
            expect(await readBridgeMessage(lines, child)).toMatchObject({id: 5, result: {tools: [{name: 'fixture_tool'}]}});
            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 6, method: 'tools/list', params: {}})}\n`);
            expect(await readBridgeMessage(lines, child)).toMatchObject({id: 6, error: {
                code: -32603, data: {outcome: 'unknown'}
            }});
            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 7, method: 'tools/list', params: {}})}\n`);
            expect(await readBridgeMessage(lines, child)).toEqual({jsonrpc: '2.0', method: 'notifications/tools/list_changed'});
            expect(await readBridgeMessage(lines, child)).toMatchObject({id: 7, result: {tools: [{name: 'fixture_tool'}]}});
            expect(writes).toBe(1);
            // The lost write retired the first generation while the server still held inert-session-1, so the
            // next request resumed it with no handshake; only the 404 on id 6 renewed with a fresh initialize.
            expect(requests.filter(({method}) => method === 'initialize')).toHaveLength(2);
            expect(requests.filter(({method}) => method === 'initialize').every(({session}) => session === undefined)).toBe(true);
            expect(requests.find(({id}) => id === 5).session).toBe('inert-session-1');
            // One standalone GET per generation: the first after its initialized notification, the resumed
            // one on purpose under the same session, the fresh one after the 404.
            await expect.poll(() => streams.length).toBe(3);
            expect([...streams].sort()).toEqual(['inert-session-1', 'inert-session-1', 'inert-session-2']);
            expect(requests.filter(({method}) => method === 'notifications/initialized').map(({session}) => session)).toEqual([
                'inert-session-1', 'inert-session-2'
            ]);
            expect(stderr).toContain('is resuming its remote session. Cause: sse-disconnect.');
            expect(stderr).toContain('is renewing its remote session. Cause: http-404.');
            expect(stderr).not.toContain(token);

            child.stdin.end();
            const [exitCode] = await once(child, 'close');
            expect(exitCode).toBe(0)
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                child.stdin.end();
                let   childClosed = false, killTimer;
                const closed      = once(child, 'close').then(() => { childClosed = true });

                await Promise.race([
                    closed,
                    new Promise(resolve => {
                        killTimer = setTimeout(resolve, 1000)
                    })
                ]);
                clearTimeout(killTimer);

                if (!childClosed) {
                    child.kill('SIGTERM');
                    await closed
                }
            }

            stdout.close();
            await new Promise(resolve => server.close(resolve))
        }
    });

    test('the executable emits tools/list_changed on remote upgrade so clients refresh schemas without restarting', async () => {
        let sessionNumber = 0, upgraded = false;
        const
            token  = 'upgrade-loopback-fixture-token',
            server = createServer(async (request, response) => {
                if (request.method === 'GET' || request.method !== 'POST') {
                    response.writeHead(request.method === 'DELETE' ? 200 : 405).end();
                    return
                }

                const chunks = [];
                for await (const chunk of request) chunks.push(chunk);

                const
                    message  = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null,
                    method   = message?.method,
                    session  = request.headers['mcp-session-id'],
                    sendJson = (status, body, headers = {}) => {
                        response.writeHead(status, {'content-type': 'application/json', ...headers});
                        response.end(JSON.stringify(body))
                    };

                if (method === 'initialize') {
                    sessionNumber++;
                    sendJson(200, {
                        jsonrpc: '2.0', id: message.id,
                        result : {
                            protocolVersion: '2025-11-25',
                            capabilities   : {tools: {listChanged: false}},
                            serverInfo     : {name: 'upgrade-fixture', version: upgraded ? '2.0.0' : '1.0.0'}
                        }
                    }, {'mcp-session-id': `upgrade-session-${sessionNumber}`});
                    return
                }

                if (session !== `upgrade-session-${sessionNumber}` || (upgraded && session === 'upgrade-session-1')) {
                    sendJson(404, {jsonrpc: '2.0', id: message?.id ?? null, error: {code: -32000, message: 'Session not found'}});
                    return
                }

                if (method === 'notifications/initialized') {
                    response.writeHead(202).end();
                    return
                }

                if (method === 'tools/list') {
                    const properties = upgraded
                        ? {to: {type: 'string'}, wakeAt: {type: 'string'}}
                        : {to: {type: 'string'}};
                    sendJson(200, {
                        jsonrpc: '2.0', id: message.id,
                        result : {tools: [{name: 'add_message', inputSchema: {type: 'object', properties}}]}
                    });
                    return
                }

                sendJson(200, {jsonrpc: '2.0', id: message.id, result: {ok: true}})
            });

        await new Promise((resolve, reject) => {
            server.listen(0, '127.0.0.1', resolve);
            server.once('error', reject)
        });

        const
            endpoint = `http://127.0.0.1:${server.address().port}/mcp`,
            child    = spawn(process.execPath, [BRIDGE_ENTRYPOINT, '--url', endpoint, '--token-env', 'NEO_UPGRADE_TOKEN'], {
                env: {
                    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !['FORCE_COLOR', 'NO_COLOR'].includes(key))),
                    NEO_UPGRADE_TOKEN: token
                },
                stdio: ['pipe', 'pipe', 'pipe']
            }),
            stdout   = createInterface({input: child.stdout}),
            lines    = stdout[Symbol.asyncIterator]();

        try {
            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'upgrade-client', version: '1.0.0'}}})}\n`);
            expect(await readBridgeMessage(lines, child)).toMatchObject({
                jsonrpc: '2.0', id: 1,
                result : {protocolVersion: '2025-11-25', capabilities: {tools: {listChanged: true}}}
            });

            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})}\n`);
            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}})}\n`);
            const beforeUpgrade = await readBridgeMessage(lines, child);
            expect(Object.keys(beforeUpgrade.result.tools[0].inputSchema.properties)).toEqual(['to']);

            // Simulate remote server upgrade & restart invalidating upgrade-session-1.
            upgraded = true;
            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 3, method: 'ping', params: {}})}\n`);
            expect(await readBridgeMessage(lines, child)).toMatchObject({id: 3, error: {code: -32603, data: {outcome: 'unknown'}}});

            // Next traffic renews the remote session and emits notifications/tools/list_changed before replying.
            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 4, method: 'ping', params: {}})}\n`);
            expect(await readBridgeMessage(lines, child)).toEqual({jsonrpc: '2.0', method: 'notifications/tools/list_changed'});
            expect(await readBridgeMessage(lines, child)).toEqual({jsonrpc: '2.0', id: 4, result: {ok: true}});

            // Client refreshes tools/list in response and sees wakeAt without restarting the bridge.
            child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 5, method: 'tools/list', params: {}})}\n`);
            const afterUpgrade = await readBridgeMessage(lines, child);
            expect(Object.keys(afterUpgrade.result.tools[0].inputSchema.properties)).toEqual(['to', 'wakeAt']);

            child.stdin.end();
            const [exitCode] = await once(child, 'close');
            expect(exitCode).toBe(0)
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                child.stdin.end();
                child.kill('SIGTERM');
                await once(child, 'close').catch(() => {})
            }
            stdout.close();
            await new Promise(resolve => server.close(resolve))
        }
    })
});
