import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'RoleResidencyProbeTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    classifyLmStudioRoleResidency,
    classifyOllamaRoleResidency,
    fetchLmStudioHttpLoadedModels,
    fetchOllamaRoleResidencyModels,
    isLocalProviderHost,
    observeConfiguredRoleResidency,
    resolveConfiguredModelRoles
} from '../../../../../../ai/services/graph/roleResidencyProbe.mjs';

const OBSERVED_AT = 1_710_000_000_000;

/**
 * Pure AiConfig-shaped fixture builder — isolates tests by construction without mutating AiConfig.
 */
function makeConfig({
    modelProvider     = 'openAiCompatible',
    graphProvider     = modelProvider,
    embeddingProvider = 'openAiCompatible',
    openAiCompatible  = {},
    ollama            = {},
    localModels       = {},
    modelName         = 'gemini-2.5-flash',
    embeddingModel    = 'gemini-embedding-001'
} = {}) {
    return {
        modelProvider,
        graphProvider,
        embeddingProvider,
        modelName,
        embeddingModel,
        openAiCompatible: {
            host          : 'http://127.0.0.1:1234',
            model         : 'google/gemma-4-26b-a4b',
            embeddingModel: 'text-embedding-qwen3-embedding-8b',
            apiKey        : '',
            apiKeyFile    : '',
            ...openAiCompatible
        },
        ollama: {
            host          : 'http://127.0.0.1:11434',
            model         : 'gemma4:26b',
            embeddingModel: 'qwen3-embedding',
            keep_alive    : -1,
            ...ollama
        },
        localModels: {
            chat     : {contextLimitTokens: 131072, parallel: 1, ...(localModels.chat || {})},
            embedding: {contextLimitTokens: 32768,  parallel: 1, ...(localModels.embedding || {})}
        }
    };
}

test.describe('roleResidencyProbe (#461 AC-1)', () => {
    test.describe('LM Studio adapter', () => {
        test('classifies pinned matching model as resident', async () => {
            const config = makeConfig();
            const result = await observeConfiguredRoleResidency({
                config,
                observedAt    : OBSERVED_AT,
                timeoutMs     : 500,
                fetchLmsModels: async () => [
                    {id: 'google/gemma-4-26b-a4b',            contextLength: 131072, ttlMs: null},
                    {id: 'text-embedding-qwen3-embedding-8b', contextLength: 32768}
                ]
            });

            expect(result).toEqual({
                chat: {
                    role                 : 'chat',
                    provider             : 'openAiCompatible',
                    model                : 'google/gemma-4-26b-a4b',
                    state                : 'resident',
                    contextLength        : 131072,
                    requiredContextLength: 131072,
                    observedAt           : OBSERVED_AT
                },
                embedding: {
                    role                 : 'embedding',
                    provider             : 'openAiCompatible',
                    model                : 'text-embedding-qwen3-embedding-8b',
                    state                : 'resident',
                    contextLength        : 32768,
                    requiredContextLength: 32768,
                    observedAt           : OBSERVED_AT
                }
            });
        });

        test('classifies loaded model with active TTL as transient', async () => {
            const result = await observeConfiguredRoleResidency({
                config        : makeConfig(),
                observedAt    : OBSERVED_AT,
                timeoutMs     : 500,
                fetchLmsModels: async () => [
                    {id: 'google/gemma-4-26b-a4b',            contextLength: 131072, ttlMs: 3600000},
                    {id: 'text-embedding-qwen3-embedding-8b', contextLength: 32768,  ttlMs: null}
                ]
            });

            expect(result.chat).toMatchObject({
                role                 : 'chat',
                provider             : 'openAiCompatible',
                model                : 'google/gemma-4-26b-a4b',
                state                : 'transient',
                contextLength        : 131072,
                requiredContextLength: 131072,
                observedAt           : OBSERVED_AT
            });
            expect(result.chat.detail).toContain('ttlMs=3600000');
            expect(result.embedding.state).toBe('resident');
        });

        test('classifies unloaded or absent model as missing', async () => {
            const result = await observeConfiguredRoleResidency({
                config        : makeConfig(),
                observedAt    : OBSERVED_AT,
                timeoutMs     : 500,
                fetchLmsModels: async () => ({
                    data: [
                        {id: 'google/gemma-4-26b-a4b',            state: 'loaded',     loaded_context_length: 131072},
                        {id: 'text-embedding-qwen3-embedding-8b', state: 'not-loaded', max_context_length: 32768}
                    ]
                })
            });

            expect(result.chat.state).toBe('resident');
            expect(result.embedding).toMatchObject({
                role                 : 'embedding',
                provider             : 'openAiCompatible',
                model                : 'text-embedding-qwen3-embedding-8b',
                state                : 'missing',
                contextLength        : null,
                requiredContextLength: 32768,
                observedAt           : OBSERVED_AT
            });
            expect(result.embedding.detail).toContain('not loaded');
        });

        test('classifies undersized context shape as mis-shaped even when TTL is also set', async () => {
            const result = await observeConfiguredRoleResidency({
                config        : makeConfig(),
                observedAt    : OBSERVED_AT,
                timeoutMs     : 500,
                fetchLmsModels: async () => [
                    {id: 'google/gemma-4-26b-a4b',            contextLength: 4096,  ttlMs: 3600000},
                    {id: 'text-embedding-qwen3-embedding-8b', contextLength: 8192,  ttlMs: null}
                ]
            });

            expect(result.chat).toMatchObject({
                role                 : 'chat',
                state                : 'mis-shaped',
                contextLength        : 4096,
                requiredContextLength: 131072,
                observedAt           : OBSERVED_AT
            });
            expect(result.chat.detail).toContain('4096');
            expect(result.chat.detail).toContain('131072');

            expect(result.embedding).toMatchObject({
                role                 : 'embedding',
                state                : 'mis-shaped',
                contextLength        : 8192,
                requiredContextLength: 32768,
                observedAt           : OBSERVED_AT
            });
        });

        test('classifies loaded row omitting contextLength metadata as unknown (never resident)', () => {
            const record = classifyLmStudioRoleResidency({
                role                 : 'chat',
                model                : 'google/gemma-4-26b-a4b',
                loadedModels         : [{id: 'google/gemma-4-26b-a4b'}],
                requiredContextLength: 131072,
                observedAt           : OBSERVED_AT
            });

            expect(record.state).toBe('unknown');
            expect(record.error).toContain('omitted contextLength');
        });

        test('queries native /api/v0/models over HTTP for non-loopback in-plane LM Studio host and never touches /v1/models', async () => {
            const requestedUrls = [];
            const rows          = await fetchLmStudioHttpLoadedModels({
                host     : 'http://host.docker.internal:1234',
                timeoutMs: 500,
                fetchFn  : async url => {
                    requestedUrls.push(url);
                    return {
                        ok  : true,
                        json: async () => ({
                            data: [
                                {id: 'google/gemma-4-26b-a4b', state: 'loaded', loaded_context_length: 131072},
                                {id: 'unused-on-disk',         state: 'not-loaded', max_context_length: 8192}
                            ]
                        })
                    };
                }
            });

            expect(requestedUrls).toEqual(['http://host.docker.internal:1234/api/v0/models']);
            expect(requestedUrls.some(u => u.includes('/v1/models'))).toBe(false);
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({id: 'google/gemma-4-26b-a4b', contextLength: 131072});
        });

        test('deduplicates co-located roles into a single LM Studio probe per sweep', async () => {
            let probeCalls = 0;

            await observeConfiguredRoleResidency({
                config        : makeConfig(),
                observedAt    : OBSERVED_AT,
                timeoutMs     : 500,
                fetchLmsModels: async () => {
                    probeCalls++;
                    return [
                        {id: 'google/gemma-4-26b-a4b',            contextLength: 131072, ttlMs: null},
                        {id: 'text-embedding-qwen3-embedding-8b', contextLength: 32768,  ttlMs: null}
                    ];
                }
            });

            expect(probeCalls).toBe(1);
        });
    });

    test.describe('Ollama adapter', () => {
        test('classifies pinned /api/ps models as resident (zero-time and far-future sentinels, plus :latest normalization)', async () => {
            const requestedUrls = [];
            const config        = makeConfig({
                modelProvider    : 'ollama',
                embeddingProvider: 'ollama'
            });

            const result = await observeConfiguredRoleResidency({
                config,
                observedAt: OBSERVED_AT,
                timeoutMs : 500,
                fetchFn   : async url => {
                    requestedUrls.push(url);
                    return {
                        ok  : true,
                        json: async () => ({
                            models: [
                                {name: 'gemma4:26b',             context_length: 131072, expires_at: '0001-01-01T00:00:00Z'},
                                {name: 'qwen3-embedding:latest', context_length: 32768,  expires_at: '2262-04-11T23:47:16.854775807Z'}
                            ]
                        })
                    };
                }
            });

            expect(requestedUrls).toEqual(['http://127.0.0.1:11434/api/ps']);
            expect(requestedUrls.some(u => u.includes('/v1/models'))).toBe(false);
            expect(result.chat).toEqual({
                role                 : 'chat',
                provider             : 'ollama',
                model                : 'gemma4:26b',
                state                : 'resident',
                contextLength        : 131072,
                requiredContextLength: 131072,
                observedAt           : OBSERVED_AT
            });
            expect(result.embedding).toEqual({
                role                 : 'embedding',
                provider             : 'ollama',
                model                : 'qwen3-embedding',
                state                : 'resident',
                contextLength        : 32768,
                requiredContextLength: 32768,
                observedAt           : OBSERVED_AT
            });
        });

        test('classifies finite expiring and expired /api/ps entries as transient', async () => {
            const config = makeConfig({
                modelProvider    : 'ollama',
                embeddingProvider: 'ollama'
            });

            const result = await observeConfiguredRoleResidency({
                config,
                observedAt       : OBSERVED_AT,
                timeoutMs        : 500,
                fetchOllamaModels: async () => ({
                    models: [
                        {name: 'gemma4:26b',             context_length: 131072, expires_at: new Date(OBSERVED_AT + 300_000).toISOString()},
                        {name: 'qwen3-embedding:latest', context_length: 32768,  expires_at: new Date(OBSERVED_AT - 5_000).toISOString()}
                    ]
                })
            });

            expect(result.chat.state).toBe('transient');
            expect(result.chat.detail).toContain('transient');
            expect(result.embedding.state).toBe('transient');
            expect(result.embedding.detail).toContain('expired');
        });

        test('classifies absent model from /api/ps as missing and undersized context as mis-shaped', async () => {
            const config = makeConfig({
                modelProvider    : 'ollama',
                embeddingProvider: 'ollama'
            });

            const result = await observeConfiguredRoleResidency({
                config,
                observedAt       : OBSERVED_AT,
                timeoutMs        : 500,
                fetchOllamaModels: async () => ({
                    models: [
                        {name: 'gemma4:26b', context_length: 4096, expires_at: '0001-01-01T00:00:00Z'}
                    ]
                })
            });

            expect(result.chat).toMatchObject({
                role                 : 'chat',
                state                : 'mis-shaped',
                contextLength        : 4096,
                requiredContextLength: 131072
            });
            expect(result.embedding).toMatchObject({
                role                 : 'embedding',
                state                : 'missing',
                contextLength        : null,
                requiredContextLength: 32768
            });
        });

        test('rejects invalid /api/ps payload shape without fabricating missing', async () => {
            await expect(fetchOllamaRoleResidencyModels({
                host     : 'http://127.0.0.1:11434',
                timeoutMs: 500,
                fetchFn  : async () => ({ok: true, json: async () => ({unexpected: true})})
            })).rejects.toThrow(/models array/);

            const unparseable = classifyOllamaRoleResidency({
                role                 : 'chat',
                model                : 'gemma4:26b',
                runningModels        : [{id: 'gemma4:26b', contextLength: 131072, expiresAt: 'not-a-timestamp'}],
                requiredContextLength: 131072,
                observedAt           : OBSERVED_AT
            });

            expect(unparseable.state).toBe('unknown');
            expect(unparseable.error).toContain('unparseable expires_at');
        });
    });

    test.describe('Remote / hosted endpoints and separate graph role', () => {
        test('classifies remote OpenAI-compatible host and Gemini as external without probing', async () => {
            let lmsCalled    = false;
            let ollamaCalled = false;

            const config = makeConfig({
                modelProvider    : 'openAiCompatible',
                embeddingProvider: 'gemini',
                openAiCompatible : {
                    host : 'https://api.openai.com',
                    model: 'gpt-4o-mini'
                }
            });

            const result = await observeConfiguredRoleResidency({
                config,
                observedAt       : OBSERVED_AT,
                timeoutMs        : 500,
                fetchLmsModels   : async () => { lmsCalled = true; return []; },
                fetchOllamaModels: async () => { ollamaCalled = true; return []; }
            });

            expect(lmsCalled).toBe(false);
            expect(ollamaCalled).toBe(false);
            expect(isLocalProviderHost('https://api.openai.com')).toBe(false);
            expect(isLocalProviderHost('http://127.0.0.1:1234')).toBe(true);
            expect(isLocalProviderHost('http://host.docker.internal:1234')).toBe(true);
            expect(isLocalProviderHost('http://embedding-model:8080')).toBe(true);

            expect(result).toEqual({
                chat: {
                    role                 : 'chat',
                    provider             : 'openAiCompatible',
                    model                : 'gpt-4o-mini',
                    state                : 'external',
                    contextLength        : null,
                    requiredContextLength: null,
                    observedAt           : OBSERVED_AT
                },
                embedding: {
                    role                 : 'embedding',
                    provider             : 'gemini',
                    model                : 'gemini-embedding-001',
                    state                : 'external',
                    contextLength        : null,
                    requiredContextLength: null,
                    observedAt           : OBSERVED_AT
                }
            });
        });

        test('includes graph role when graphProvider is separately configured from modelProvider', async () => {
            const config = makeConfig({
                modelProvider    : 'gemini',
                graphProvider    : 'ollama',
                embeddingProvider: 'openAiCompatible',
                openAiCompatible : {host: 'http://127.0.0.1:1234'}
            });

            expect(resolveConfiguredModelRoles(config).map(r => r.role)).toEqual(['chat', 'embedding', 'graph']);

            const result = await observeConfiguredRoleResidency({
                config,
                observedAt       : OBSERVED_AT,
                timeoutMs        : 500,
                fetchLmsModels   : async () => [{id: 'text-embedding-qwen3-embedding-8b', contextLength: 32768, ttlMs: null}],
                fetchOllamaModels: async () => ({models: [{name: 'gemma4:26b', context_length: 131072, expires_at: '0001-01-01T00:00:00Z'}]})
            });

            expect(Object.keys(result).sort()).toEqual(['chat', 'embedding', 'graph']);
            expect(result.chat.state).toBe('external');
            expect(result.embedding.state).toBe('resident');
            expect(result.graph).toMatchObject({
                role                 : 'graph',
                provider             : 'ollama',
                model                : 'gemma4:26b',
                state                : 'resident',
                contextLength        : 131072,
                requiredContextLength: 131072
            });
        });
    });

    test.describe('Probe failure / unreachable endpoint', () => {
        test('renders unknown with probe error and never resident when LM Studio or Ollama probe fails', async () => {
            const config = makeConfig({
                modelProvider    : 'ollama',
                graphProvider    : 'ollama',
                embeddingProvider: 'openAiCompatible'
            });

            const result = await observeConfiguredRoleResidency({
                config,
                observedAt       : OBSERVED_AT,
                timeoutMs        : 500,
                fetchLmsModels   : async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:1234'); },
                fetchOllamaModels: async () => { throw new Error('Ollama /api/ps probe failed: HTTP 503'); }
            });

            expect(result.chat).toMatchObject({
                role                 : 'chat',
                provider             : 'ollama',
                model                : 'gemma4:26b',
                state                : 'unknown',
                contextLength        : null,
                requiredContextLength: 131072,
                observedAt           : OBSERVED_AT,
                error                : 'Ollama /api/ps probe failed: HTTP 503'
            });
            expect(result.embedding).toMatchObject({
                role                 : 'embedding',
                provider             : 'openAiCompatible',
                model                : 'text-embedding-qwen3-embedding-8b',
                state                : 'unknown',
                contextLength        : null,
                requiredContextLength: 32768,
                observedAt           : OBSERVED_AT,
                error                : 'connect ECONNREFUSED 127.0.0.1:1234'
            });
        });
    });
});
