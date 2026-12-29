import {setup} from '../../../../setup.mjs';

setup({neoConfig: {unitTestMode: true}, appConfig: {name: 'ProgramClientsTest'}});

import {test, expect}                              from '@playwright/test';
import {spawnSync}                                 from 'node:child_process';
import Neo                                         from 'neo.mjs/src/Neo.mjs';
import * as core                                   from 'neo.mjs/src/core/_export.mjs';
import Client                                      from '../../../../../../ai/mcp/client/Client.mjs';
import ClientConfig                                from '../../../../../../ai/mcp/client/config.mjs';
import {recordTurnPresenceOverMcp}                 from '../../../../../../ai/mcp/server/memory-core/helpers/recordTurnPresenceOverMcp.mjs';
import {buildServerConfig}                         from '../../../../../../ai/scripts/maintenance/communityBatchPushClient.mjs';
import {createPlaneMailboxClient}                  from '../../../../../../ai/services/fleet/planeMailboxClient.mjs';
import {planeMcpResources}                         from '../../../../../../ai/services/fleet/mcpWireParsing.mjs';
import {getTransactionArchive, resetArchiveClient} from '../../../../../../ai/services/neural-link/memoryCoreArchiveClient.mjs';

const prefix   = 'https://plane.example.test/install',
      baseUrl  = prefix + '/mc/mcp',
      service  = prefix + '/mc/service',
      identity = '@program-fixture';

/**
 * @summary Exercise the SDK through a local fetch double. No connection leaves the test.
 * @param {Object} options Faults keyed by request and session.
 * @returns {Object} Recorded requests and the fetch implementation.
 */
function plane({legacy = false, fault} = {}) {
    const calls    = [];
    let   sessions = 0;

    async function fetch(url, init) {
        const rpc     = init.body && JSON.parse(init.body),
              session = new Headers(init.headers).get('mcp-session-id'),
              name    = rpc?.method === 'tools/call' ? rpc.params.name : rpc?.method ?? init.method,
              call    = {url: String(url), name, session},
              reply   = (result, headers) => Response.json({jsonrpc: '2.0', id: rpc.id, result}, {headers});

        calls.push(call);
        if (legacy && call.url === service) return new Response(null, {status: 404});
        const failure = fault?.(call, sessions);
        if (failure) return failure;

        switch (name) {
        case 'GET': return new Response(null, {status: 405});
        case 'DELETE': return new Response(null, {status: 204});
        case 'notifications/initialized': return new Response(null, {status: 202});
        case 'initialize':
            return reply({
                protocolVersion: rpc.params.protocolVersion,
                capabilities   : {tools: {}},
                serverInfo     : {name: 'test-plane', version: '1'}
            }, {'mcp-session-id': 'session-' + ++sessions});
        case 'tools/list':
            return reply({tools: ['admit_community_batch', 'get_nl_transaction'].map(name => ({
                name, inputSchema: {type: 'object'}
            }))});
        default: {
            const payload = {
                list_permissions     : {identity},
                get_graph_scene      : {rows: [identity]},
                record_turn_presence : {agentIdentity: identity, status: 'recorded'},
                get_nl_transaction   : {status: 'found'},
                admit_community_batch: {status: 'accepted'}
            }[name];
            if (!payload) throw new Error('Unexpected request ' + name);
            return reply({content: [{type: 'text', text: JSON.stringify(payload)}]});
        }
        }
    }

    return {calls, fetch};
}

const expired     = () => new Response(null, {status: 404}),
      expireFirst = ({name, session}) => session === 'session-1' &&
          ['get_graph_scene', 'record_turn_presence', 'admit_community_batch', 'get_nl_transaction'].includes(name) && expired();

for (const legacy of [false, true]) {
    const route = legacy ? baseUrl : service;

    test('Fleet re-proves its viewer and tears down on the selected route ' + route, async () => {
        const fixture = plane({legacy, fault: expireFirst}),
              client  = createPlaneMailboxClient({baseUrl, fetchImpl: fixture.fetch});

        try {
            expect(await client.init({expectedIdentity: identity})).toMatchObject({ok: true});
            expect(await client.callTool('get_graph_scene')).toEqual({rows: [identity]});
        } finally {
            await client.close();
        }

        const {calls} = fixture;
        expect(calls[0]).toEqual({name: 'initialize', url: service, session: null});
        const selected = calls.slice(legacy ? 1 : 0);
        expect(selected.every(call => call.url === route)).toBe(true);
        expect(selected.filter(call => call.name === 'GET')).toHaveLength(2);
        expect(selected.filter(call => call.session && call.name !== 'GET' && call.name !== 'notifications/initialized')
            .map(call => [call.name, call.session])).toEqual(['session-1', 'session-2'].flatMap(session =>
            ['list_permissions', 'get_graph_scene', 'DELETE'].map(name => [name, session])
        ));
    });

    test('turn hook stays on ' + route + ' after expiry', async () => {
        const fixture = plane({legacy, fault: expireFirst}),
              saved   = globalThis.fetch;

        try {
            globalThis.fetch = fixture.fetch;
            await expect(recordTurnPresenceOverMcp({baseUrl, identity})).resolves.toMatchObject({status: 'recorded'});
        } finally {
            globalThis.fetch = saved;
        }
        expect(fixture.calls.filter(c => c.name === 'initialize').map(c => c.url)).toEqual(
            legacy ? [service, baseUrl, baseUrl] : [service, service]);
        expect(fixture.calls.filter(c => c.name === 'record_turn_presence').map(c => c.url)).toEqual([route, route]);
    });

    test('community batch uses ' + route + ' through one reconnect', async () => {
        const fixture          = plane({legacy, fault: expireFirst}),
              connectionConfig = buildServerConfig({url: baseUrl, transport: 'streamable-http'});
        connectionConfig.transportOptions.fetch = fixture.fetch;
        const client = Neo.create(Client, {connectionConfig, serverName: 'community-fixture'});
        try {
            await client.ready();
            await client.callTool('admit_community_batch', {});
            expect(fixture.calls.filter(c => c.name === 'admit_community_batch').map(c => c.url)).toEqual([route, route]);
            expect(fixture.calls.slice(legacy ? 1 : 0).every(c => c.url === route)).toBe(true);
        } finally {
            await client.close();
            client.destroy();
        }
    });
}

test('Neural Link shares one archive reconnect while the named client and seat keep the agent address', async () => {
    const fixture = plane({fault: expireFirst}),
          servers = ClientConfig.data.mcpServers,
          saved   = servers['memory-core'];
    const named = [];

    await resetArchiveClient();
    try {
        servers['memory-core'] = {url: baseUrl, transportType: 'streamable-http', transportOptions: {fetch: fixture.fetch}};
        const read = () => getTransactionArchive({archiveId: 'fixture'});
        expect(await Promise.all([read(), read()])).toEqual([{status: 'found'}, {status: 'found'}]);
        expect(fixture.calls.every(c => c.url === service)).toBe(true);
        expect(fixture.calls.filter(c => c.name === 'initialize')).toHaveLength(2);
        expect(fixture.calls.filter(c => c.name === 'get_nl_transaction')).toHaveLength(4);

        for (const clientName of ['Neo.ai.Agent', 'Neo.ai.MCP.CLI']) {
            const client = Neo.create(Client, {clientName, serverName: 'memory-core'});
            named.push(client);
            await client.ready();
            expect(fixture.calls.filter(c => c.name === 'initialize').at(-1).url).toBe(baseUrl);
        }
        expect(servers['memory-core'].url).toBe(baseUrl);
        expect(planeMcpResources(prefix)['memory-core'].url).toBe(baseUrl);
    } finally {
        servers['memory-core'] = saved;
        await resetArchiveClient();
        for (const client of named) client.destroy();
    }
});

test('the CLI entrypoint lists the named Memory Core resource on the agent route', () => {
    const probe = `
        const identity = '@program-fixture', service = 'https://plane.example.test/install/mc/service';
        const fixture = (${plane.toString()})();
        globalThis.fetch = fixture.fetch;
        process.argv = [process.execPath, 'mcp-cli.mjs', '--server', 'memory-core', '--list-tools'];
        process.on('exit', () => console.log('requests', JSON.stringify(fixture.calls.map(c => [c.name, c.url]))));
        await import('./ai/mcp/client/mcp-cli.mjs');
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', probe], {
        encoding: 'utf8',
        env     : {NEO_MCP_REMOTE_TOKEN: 'cli-fixture', UNIT_TEST_MODE: 'true'},
        timeout : 10000
    });

    expect(result.status, result.stderr).toBe(0);
    const calls = JSON.parse(result.stdout.split('requests ').at(-1));
    expect(calls.some(([name]) => name === 'tools/list')).toBe(true);
    expect(calls.every(([, url]) => url.endsWith('/mc/mcp'))).toBe(true);
});

test('closing a program client during a reconnect prevents the retry', async () => {
    let client, closing;
    const fixture = plane({fault(call, sessions) {
        if (call.name === 'initialize' && sessions === 1) closing = client.close();
        return expireFirst(call);
    }});
    const connectionConfig = buildServerConfig({url: baseUrl, transport: 'streamable-http'});
    connectionConfig.transportOptions.fetch = fixture.fetch;
    client = Neo.create(Client, {connectionConfig, serverName: 'closing-fixture'});

    try {
        await client.ready();
        await expect(client.callTool('admit_community_batch', {})).rejects.toThrow('closed during reconnect');
        await closing;
        expect(client.connected).toBe(false);
        expect(fixture.calls.filter(c => c.name === 'admit_community_batch')).toHaveLength(1);
    } finally {
        client.destroy();
    }
});

test('a 5xx mentioning HTTP 404 cannot authorize Fleet replay', async () => {
    const fixture = plane({fault: ({name}) => name === 'get_graph_scene' && new Response('HTTP 404 upstream', {status: 502})}),
          client  = createPlaneMailboxClient({baseUrl, fetchImpl: fixture.fetch});
    try {
        expect(await client.init({expectedIdentity: identity})).toMatchObject({ok: true});
        await expect(client.callTool('get_graph_scene')).rejects.toThrow('ambiguous');
        expect(fixture.calls.filter(c => c.name === 'get_graph_scene')).toHaveLength(1);
    } finally {
        await client.close();
    }
});

for (const [label, fault, attempts] of [
    ['unavailable', c => c.name === 'initialize' && new Response(null, {status: 503}), 1],
    ['session header on refusal', c => c.name === 'initialize' && new Response(null, {status: 404, headers: {'mcp-session-id': 'existing'}}), 1],
    ['repeated expiry', c => c.name === 'record_turn_presence' && expired(), 2],
    ['missing route on reconnect', (c, sessions) => expireFirst(c) || c.name === 'initialize' && sessions > 0 && expired(), 2]
]) {
    test('turn hook refuses fallback on ' + label, async () => {
        const fixture = plane({fault}),
              saved   = globalThis.fetch;
        try {
            globalThis.fetch = fixture.fetch;
            await expect(recordTurnPresenceOverMcp({baseUrl, identity})).rejects.toThrow();
        } finally {
            globalThis.fetch = saved;
        }
        expect(fixture.calls.filter(c => c.name === 'initialize')).toHaveLength(attempts);
        expect(fixture.calls.every(c => c.url === service)).toBe(true);
    });
}
