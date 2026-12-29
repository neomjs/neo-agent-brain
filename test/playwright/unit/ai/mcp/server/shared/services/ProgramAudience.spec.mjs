import {setup} from '../../../../../../setup.mjs';

setup({neoConfig: {unitTestMode: true}, appConfig: {name: 'ProgramAudienceTest'}});

import {test, expect}                  from '@playwright/test';
import {Client}                        from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {CallToolResultSchema}          from '@modelcontextprotocol/sdk/types.js';
import path                            from 'node:path';
import Neo                             from 'neo.mjs/src/Neo.mjs';
import * as core                       from 'neo.mjs/src/core/_export.mjs';
import {startLoopbackPlaneIngress}     from '../../../../../../../../ai/services/fleet/loopbackPlaneIngress.mjs';
import ToolService                     from '../../../../../../../../ai/mcp/ToolService.mjs';
import BaseServer                      from '../../../../../../../../ai/mcp/server/BaseServer.mjs';
import RequestContextService           from '../../../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import TransportService                from '../../../../../../../../ai/mcp/server/shared/services/TransportService.mjs';

/** @summary Run the actual SDK handlers with no production boot, database or credentials. */
class AudienceServer extends BaseServer {
    static config = {className: 'Neo.test.mcp.server.AudienceServer'};

    async initAsync() {}
    getServerMetadata() { return {name: 'audience-fixture', version: '1.0.0'} }
    getToolService() { return this.tools }
    async buildRequestContext(auth) { return {userId: auth.userId} }
}

const Fixture = Neo.setupClass(AudienceServer);

test('both HTTP routes bind the same viewer, retain their session and respect the server ceiling', async () => {
    const server = Neo.create(Fixture),
          calls  = [],
          tools  = Neo.create(ToolService, {
              openApiFilePath: path.resolve('ai/mcp/server/memory-core/openapi.yaml'),
              serviceMapping : {
                  get_computed_route: () => ({viewer: RequestContextService.getUserId()}),
                  healthcheck       : () => {
                      const {door, userId} = RequestContextService.get();
                      calls.push(door);
                      return {rows: [userId]};
                  },
                  get_mcp_tool_handbook: id => tools.getToolHandbook(id)
              }
          }),
          clients = [];

    const audience = 'https://plane.example.test/mc/mcp',
          auth     = {Authorization: 'Bearer fixture-viewer'},
          fetchUrl = globalThis.fetch;

    const saved = Object.fromEntries(['app', 'httpServer', 'mcpServerUrl', 'transports', 'mcpServers']
        .map(key => [key, TransportService[key]]));
    let ingress;

    Object.assign(TransportService, {httpServer: null, transports: new Map(), mcpServers: new Map()});
    server.tools = tools;
    try {
        globalThis.fetch = async (url, init) => {
            if (!String(url).startsWith('https://issuer.example.test/')) return fetchUrl(url, init);

            expect(new URLSearchParams(init.body).get('token')).toBe('fixture-viewer');
            return Response.json({
                active: true, aud: audience, sub: 'fixture-viewer', client_id: 'fixture', exp: Math.floor(Date.now() / 1000) + 3600
            });
        };
        await TransportService.setup({
            server,
            logger      : {info() {}, warn() {}, error() {}},
            resourceName: 'audience-fixture',
            aiConfig    : {
                mcpHttpHost  : '127.0.0.1',
                mcpListenHost: '127.0.0.1',
                mcpHttpPort  : 0,
                publicUrl    : audience,
                fleet        : {cockpitOrigins: []},
                auth         : {mode: 'oidc', host: 'https://issuer.example.test', realm: 'fixture', clientId: 'fixture'}
            }
        });
        ingress = await startLoopbackPlaneIngress({mcPort: TransportService.httpServer.address().port});
        const base = ingress.baseUrl + '/mc',
              open = async route => {
                  const transport = new StreamableHTTPClientTransport(new URL(base + route), {requestInit: {headers: auth}}),
                        client    = new Client({name: 'audience-test', version: '1.0.0'});
                  clients.push({client, transport});
                  await client.connect(transport);
                  return {client, transport};
              },
              read = (client, name, args = {}) => client.request({
                  method: 'tools/call', params: {name, arguments: args}
              }, CallToolResultSchema);

        for (const [mode, count] of [[null, 62], ['harness-embedded', 36]]) {
            server.toolProjectionMode = mode;
            const expected = tools.listTools({toolProjection: mode}).tools.map(tool => tool.name);

            expect(expected).toHaveLength(count);
            for (const [route, other] of [['/mcp', '/service'], ['/service', '/mcp']]) {
                const {client, transport} = await open(route),
                      sessionId           = transport.sessionId;
                expect(sessionId).toBeTruthy();
                expect(client.getInstructions()).toContain('get_mcp_tool_handbook');

                for (const method of ['GET', 'POST', 'DELETE']) {
                    const response = await fetch(base + other, {
                        method,
                        headers: {...auth, 'mcp-session-id': sessionId, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream'},
                        body   : method === 'POST' ? JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'}) : undefined,
                        signal : AbortSignal.timeout(2000)
                    });
                    expect(response.status).toBe(404);
                    await response.body?.cancel();
                }

                const {tools: listed} = await client.listTools(),
                      result          = await read(client, 'healthcheck'),
                      surface         = result.structuredContent.advertisedSurface;

                expect(listed.map(tool => tool.name)).toEqual(expected);
                expect(result.structuredContent.rows).toEqual(['fixture-viewer']);
                expect(surface.toolCount).toBe(count);
                expect((await read(client, 'get_computed_route')).structuredContent.viewer).toBe('fixture-viewer');
                expect(listed.find(tool => tool.name === 'healthcheck').description).toContain(surface.digest);
                const handbook = await read(client, 'get_mcp_tool_handbook', {toolId: 'get_graph_scene'});
                expect(handbook.structuredContent.found).toBe(true);
                if (mode) {
                    const hidden = await read(client, 'get_mcp_tool_handbook', {toolId: 'save_nl_transaction'});
                    expect(hidden.isError).toBe(true);
                }
                await transport.terminateSession();
                await client.close();
                expect(TransportService.transports.has(sessionId)).toBe(false);
            }
        }
        expect(calls).toEqual(['agent', 'service', 'agent', 'service']);
    } finally {
        for (const {client, transport} of clients) {
            if (transport.sessionId) await transport.terminateSession().catch(() => {});
            await client.close().catch(() => {});
        }
        globalThis.fetch = fetchUrl;
        await ingress?.close();
        const listener = TransportService.httpServer;
        if (listener?.listening) await new Promise(resolve => {
            listener.close(resolve);
            listener.closeAllConnections();
        });
        Object.assign(TransportService, saved);
        server.destroy();
        tools.destroy();
    }
});
