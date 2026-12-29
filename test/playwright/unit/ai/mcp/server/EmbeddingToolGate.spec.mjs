import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'EmbeddingToolGateTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect}          from '@playwright/test';
import {CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {readFileSync}          from 'node:fs';
import Neo                     from 'neo.mjs/src/Neo.mjs';
import * as core               from 'neo.mjs/src/core/_export.mjs';
import 'neo.mjs/src/manager/Instance.mjs';

const root = new URL('../../../../../../', import.meta.url);

const servers = [{
    name          : 'knowledge-base',
    embeddingTools: ['ask_knowledge_base', 'ingest_source_files', 'query_documents'],
    prefix        : 'Knowledge Base embedding probe',
    arm           : (service, run) => service.startEmbeddingProbe({runProbe: run, ...idle()}),
    disarm        : service => service.clearEmbeddingProbeProducer()
}, {
    name          : 'memory-core',
    embeddingTools: ['query_messages', 'query_raw_memories', 'query_summaries'],
    prefix        : 'Embedding write canary',
    arm           : (service, run) => service.startEmbeddingWriteCanary({runCanary: run, ...idle()}),
    disarm        : service => service.stopEmbeddingWriteCanary()
}];

let armed = 0;

// one attempt on start and no timer; a new key per start, because a known one keeps its last result
const idle = () => {
    const key = `embedding-tool-gate-${++armed}`;

    return {scheduler: () => 0, clearSchedule: () => {}, keyFor: () => key}
};

const storage = {
    healthy : {status: 'healthy', features: {}, details: ['Connected to ChromaDB', 'All features are operational']},
    degraded: {status: 'degraded', features: {}, details: ['Startup dependency \'graph\' is degraded']},
    down    : {status: 'unhealthy', features: {}, details: ['ChromaDB is not accessible']}
};

for (const {name, arm, disarm, embeddingTools, prefix} of servers) {
    test.describe(`${name}: only the tools that embed depend on the embedding model (#3060)`, () => {
        const tools = [...readFileSync(new URL(`ai/mcp/server/${name}/openapi.yaml`, root), 'utf8').matchAll(/operationId:\s*(\w+)/g)].map(match => match[1]);

        let HealthService, server, storageReads;

        /**
         * @summary Calls every tool through the real `CallTool` handler and names those that were refused.
         * @returns {Promise<String[]>}
         */
        async function refusedTools() {
            const handlers = new Map(), refused = [];

            server.setupRequestHandlers({server: {setRequestHandler: (schema, handler) => handlers.set(schema, handler)}});

            for (const tool of tools) {
                const {content, isError} = await handlers.get(CallToolRequestSchema)({params: {name: tool, arguments: {}}});

                if (isError) {
                    expect(content[0].text).toMatch(new RegExp(`^Cannot execute ${tool}: .* is not (fully operational|available)`));
                    refused.push(tool)
                }
            }

            return refused.sort()
        }

        /** @summary Runs one attempt of the embedding test with this result and lets it settle. */
        async function setModel(result) {
            arm(HealthService, async () => result);
            await new Promise(resolve => setTimeout(resolve, 0))
        }

        /** @summary Sets what the storage check answers and drops the cached answer. */
        function setStorage(answer) {
            storageReads                     = 0;
            HealthService.performHealthCheck = async () => { storageReads++; return structuredClone(answer) };
            HealthService.clearCache()
        }

        test.beforeAll(async () => {
            const {default: Server} = await import(new URL(`ai/mcp/server/${name}/Server.mjs`, root)),
                  {boot}            = Server.prototype;

            ({default: HealthService} = await import(new URL(`ai/services/${name}/HealthService.mjs`, root)));

            Server.prototype.boot = async () => {};
            server = Neo.create(Server);
            try { await server.ready() } finally { Server.prototype.boot = boot }

            server.getToolService      = () => ({callTool: async tool => ({tool}), listTools: () => ({tools: []})});
            server.onHealthGateFailure = async () => {}
        });

        test.beforeEach(() => setModel({status: 'failed', error: 'model busy', durationMs: 30000}));

        test.afterEach(() => {
            disarm(HealthService);
            delete HealthService.performHealthCheck;
            HealthService.clearCache()
        });

        test.afterAll(() => server.destroy());

        test('a failed embedding test refuses exactly those tools, on one storage read', async () => {
            setStorage(storage.healthy);

            expect(await refusedTools()).toEqual(embeddingTools);
            expect(storageReads).toBe(1);

            const {details, status} = await HealthService.healthcheck();

            expect(status).toBe('degraded');
            expect(details.join('\n')).toContain(`${prefix} failed: model busy`);
            expect(details).not.toContain('All features are operational')
        });

        test('a working model refuses nothing', async () => {
            await setModel({status: 'healthy', durationMs: 1});
            setStorage(storage.healthy);

            expect(await refusedTools()).toEqual([])
        });

        for (const state of ['degraded', 'down']) {
            test(`storage ${state}: only the exempt tools are served, whatever the model does`, async () => {
                const gated = tools.filter(tool => tool !== 'get_mcp_tool_handbook' && !server.getHealthExemptTools().includes(tool)).sort();

                setStorage(storage[state]);

                expect(await refusedTools()).toEqual(gated);
                await setModel({status: 'healthy', durationMs: 1});
                expect(await refusedTools()).toEqual(gated)
            })
        }

        test('an unexpected error in the check still names the failed embedding test', async () => {
            setStorage(storage.healthy);
            HealthService.performHealthCheck = async () => { throw new Error('boom') };

            if (HealthService.onHealthCheckError) {
                const {details, status} = await HealthService.healthcheck();

                expect(status).toBe('unhealthy');
                expect(details.join('\n')).toMatch(new RegExp(`boom[\\s\\S]*${prefix} failed: model busy`))
            } else {
                await expect(HealthService.healthcheck()).rejects.toThrow('boom')
            }
        })
    })
}
