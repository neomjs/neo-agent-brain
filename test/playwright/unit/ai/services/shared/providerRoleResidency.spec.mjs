import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'ProviderRoleResidencyTest', isMounted: () => true, vnodeInitialising: false}
});

import {expect, test} from '@playwright/test';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    classifyExternalRoleResidency,
    classifyLmStudioRoleResidency,
    classifyOllamaRoleResidency,
    foldProviderRoleResidency,
    observeProviderRoleResidency,
    parseLmStudioV0Models,
    parseLmStudioV1Models,
    parseOllamaPsModels,
    PROVIDER_ROLE_RESIDENCY_STATES,
    resolveConfiguredRoleSpecs
} from '../../../../../../ai/services/shared/providerRoleResidency.mjs';
import {DeploymentStateBridgeService} from '../../../../../../ai/daemons/orchestrator/services/DeploymentStateBridgeService.mjs';
import {composeMemoryCoreHealthcheck} from '../../../../../../ai/mcp/server/memory-core/toolService.mjs';

const
    NOW_ISO = '2026-12-07T00:00:00.000Z',
    NOW_MS  = Date.parse(NOW_ISO);

function makeResponse({ok = true, status = 200, body = {}}) {
    return {
        ok,
        status,
        json: async () => body
    }
}

function makeBaseHealth(overrides = {}) {
    return {
        status    : 'healthy',
        posture   : 'clear',
        advisories: [],
        details   : ['ChromaDB is running and all collections are accessible', 'All features are operational'],
        backup    : {observationStatus: 'observed', lastSuccessful: '2026-12-06T00:00:00.000Z'},
        providers : {
            embedding: {
                active    : 'openAiCompatible',
                host      : 'http://127.0.0.1:1234',
                model     : 'text-embedding-qwen3-embedding-8b',
                dimensions: 4096
            },
            summary: {
                active: 'openAiCompatible',
                host  : 'http://127.0.0.1:1234',
                model : 'google/gemma-4-26b-a4b',
                local : true
            }
        },
        ...overrides
    }
}

test.describe('providerRoleResidency (#461)', () => {
    test('exports the closed state vocabulary', () => {
        expect(PROVIDER_ROLE_RESIDENCY_STATES).toEqual([
            'resident',
            'transient',
            'missing',
            'mis-shaped',
            'external',
            'unknown'
        ]);
    });

    test('resolveConfiguredRoleSpecs resolves openAiCompatible, ollama, gemini, and unknown providers', () => {
        const tmpDir     = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-role-residency-'));
        const secretPath = path.join(tmpDir, 'api-key.txt');
        fs.writeFileSync(secretPath, 'secret-from-file\n', 'utf8');

        try {
            const mixed = resolveConfiguredRoleSpecs({
                modelProvider    : 'openAiCompatible',
                embeddingProvider: 'ollama',
                openAiCompatible : {
                    host          : 'http://127.0.0.1:1234',
                    model         : 'google/gemma-4-26b-a4b',
                    embeddingModel: 'text-embedding-qwen3-embedding-8b',
                    apiKey        : '',
                    apiKeyFile    : secretPath
                },
                ollama: {
                    host          : 'http://127.0.0.1:11434',
                    model         : 'gemma4:26b',
                    embeddingModel: 'qwen3-embedding'
                },
                localModels: {
                    chat     : {contextLimitTokens: 131072},
                    embedding: {contextLimitTokens: 32768}
                }
            });

            expect(mixed.chat).toEqual({
                role                 : 'chat',
                provider             : 'openAiCompatible',
                host                 : 'http://127.0.0.1:1234',
                model                : 'google/gemma-4-26b-a4b',
                requiredContextLength: 131072,
                apiKey               : 'secret-from-file',
                apiKeyError          : null
            });
            expect(mixed.embedding).toEqual({
                role                 : 'embedding',
                provider             : 'ollama',
                host                 : 'http://127.0.0.1:11434',
                model                : 'qwen3-embedding',
                requiredContextLength: 32768,
                apiKey               : null,
                apiKeyError          : null
            });

            const geminiSpecs = resolveConfiguredRoleSpecs({
                modelProvider    : 'gemini',
                embeddingProvider: 'gemini',
                modelName        : 'gemini-3.8-flash',
                embeddingModel   : 'gemini-embedding-001'
            });

            expect(geminiSpecs.chat).toEqual({
                role                 : 'chat',
                provider             : 'gemini',
                host                 : null,
                model                : 'gemini-3.8-flash',
                requiredContextLength: null,
                apiKey               : null,
                apiKeyError          : null
            });
            expect(geminiSpecs.embedding).toEqual({
                role                 : 'embedding',
                provider             : 'gemini',
                host                 : null,
                model                : 'gemini-embedding-001',
                requiredContextLength: null,
                apiKey               : null,
                apiKeyError          : null
            });

            const unknownSpecs = resolveConfiguredRoleSpecs({
                modelProvider    : 'custom-unknown',
                embeddingProvider: 'custom-unknown'
            });
            expect(unknownSpecs.chat.host).toBeNull();
            expect(unknownSpecs.chat.model).toBeNull();
            expect(unknownSpecs.chat.requiredContextLength).toBeNull();

            // Secret carrier error (both apiKey and apiKeyFile set) is captured cleanly without throwing
            const conflicted = resolveConfiguredRoleSpecs({
                modelProvider   : 'openAiCompatible',
                openAiCompatible: {
                    host      : 'http://127.0.0.1:1234',
                    model     : 'chat-a',
                    apiKey    : 'inline-secret',
                    apiKeyFile: secretPath
                }
            });
            expect(conflicted.chat.apiKey).toBeNull();
            expect(conflicted.chat.apiKeyError).toContain('openAiCompatible.apiKey');
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true});
        }
    });

    test('parsers normalize LM Studio v1, LM Studio v0 (rejecting generic OpenAI /v1/models), and Ollama /api/ps', () => {
        expect(parseLmStudioV1Models({
            models: [
                {
                    key             : 'google/gemma-4-26b-a4b',
                    loaded_instances: [{
                        id    : 'google/gemma-4-26b-a4b',
                        config: {context_length: 131072, parallel: 1},
                        ttl_ms: 0
                    }]
                },
                {
                    key             : 'text-embedding-qwen3-embedding-8b',
                    loaded_instances: [{
                        id    : 'text-embedding-qwen3-embedding-8b',
                        config: {context_length: 32768, parallel: 1},
                        ttl_ms: 300000
                    }]
                }
            ]
        })).toEqual([
            {id: 'google/gemma-4-26b-a4b', modelKey: 'google/gemma-4-26b-a4b', contextLength: 131072, ttlMs: 0},
            {id: 'text-embedding-qwen3-embedding-8b', modelKey: 'text-embedding-qwen3-embedding-8b', contextLength: 32768, ttlMs: 300000}
        ]);

        // Ollama /api/ps shape must not parse as LM Studio v1
        expect(parseLmStudioV1Models({models: [{name: 'gemma4:26b', context_length: 131072}]})).toBeNull();

        // Generic OpenAI /v1/models lacks LM Studio `state` fields -> must return null
        expect(parseLmStudioV0Models({
            object: 'list',
            data  : [{id: 'gpt-4o', object: 'model', owned_by: 'openai'}]
        })).toBeNull();
        expect(parseLmStudioV0Models({data: []})).toBeNull();

        expect(parseLmStudioV0Models({
            data: [
                {id: 'loaded-a', state: 'loaded', loaded_context_length: 32768},
                {id: 'unloaded-b', state: 'not-loaded', loaded_context_length: 8192}
            ]
        })).toEqual([
            {id: 'loaded-a', contextLength: 32768}
        ]);

        expect(parseOllamaPsModels({
            models: [{
                name          : 'gemma4:26b',
                model         : 'gemma4:26b',
                context_length: 131072,
                expires_at    : '0001-01-01T00:00:00Z'
            }]
        })).toEqual([
            {id: 'gemma4:26b', contextLength: 131072, expiresAt: '0001-01-01T00:00:00Z'}
        ]);
        expect(parseOllamaPsModels({})).toBeNull();
    });

    test('classifyLmStudioRoleResidency handles resident, transient, missing, mis-shaped, and conflicting rows', () => {
        const pinned = classifyLmStudioRoleResidency({
            role                 : 'chat',
            model                : 'google/gemma-4-26b-a4b',
            loadedModels         : [{id: 'google/gemma-4-26b-a4b', contextLength: 131072, ttlMs: null}],
            requiredContextLength: 131072,
            observedAt           : NOW_ISO
        });
        expect(pinned).toMatchObject({
            role: 'chat', state: 'resident', pinned: true, ttlMs: null, contextLength: 131072, adapter: 'lm-studio', reason: null
        });

        const transient = classifyLmStudioRoleResidency({
            role                 : 'embedding',
            model                : 'text-embedding-qwen3-embedding-8b',
            loadedModels         : [{id: 'text-embedding-qwen3-embedding-8b', contextLength: 32768, ttlMs: 300000}],
            requiredContextLength: 32768,
            observedAt           : NOW_ISO
        });
        expect(transient).toMatchObject({
            role: 'embedding', state: 'transient', pinned: false, ttlMs: 300000, contextLength: 32768, adapter: 'lm-studio'
        });

        const missing = classifyLmStudioRoleResidency({
            role                 : 'chat',
            model                : 'google/gemma-4-26b-a4b',
            loadedModels         : [{id: 'other-model', contextLength: 131072, ttlMs: null}],
            requiredContextLength: 131072,
            observedAt           : NOW_ISO
        });
        expect(missing).toMatchObject({
            role: 'chat', state: 'missing', contextLength: null, pinned: null, ttlMs: null
        });
        expect(missing.reason).toContain('google/gemma-4-26b-a4b');

        const misShaped = classifyLmStudioRoleResidency({
            role                 : 'embedding',
            model                : 'text-embedding-qwen3-embedding-8b',
            loadedModels         : [{id: 'text-embedding-qwen3-embedding-8b', contextLength: 8192, ttlMs: null}],
            requiredContextLength: 32768,
            observedAt           : NOW_ISO
        });
        expect(misShaped).toMatchObject({
            role: 'embedding', state: 'mis-shaped', contextLength: 8192, requiredContextLength: 32768
        });
        expect(misShaped.reason).toContain('8192');
        expect(misShaped.reason).toContain('32768');

        const conflicting = classifyLmStudioRoleResidency({
            role        : 'chat',
            model       : 'google/gemma-4-26b-a4b',
            loadedModels: [
                {id: 'google/gemma-4-26b-a4b', contextLength: 131072, ttlMs: null},
                {id: 'google/gemma-4-26b-a4b', contextLength: 65536, ttlMs: null}
            ],
            observedAt: NOW_ISO
        });
        expect(conflicting.state).toBe('unknown');
        expect(conflicting.reason).toBe('conflicting-loaded-rows');
    });

    test('classifyOllamaRoleResidency handles pinned, transient, expired, missing, mis-shaped, and :latest', () => {
        const pinned = classifyOllamaRoleResidency({
            role                 : 'chat',
            model                : 'gemma4:26b',
            runningModels        : [{id: 'gemma4:26b', contextLength: 131072, expiresAt: '0001-01-01T00:00:00Z'}],
            requiredContextLength: 131072,
            observedAt           : NOW_ISO,
            nowMs                : NOW_MS
        });
        expect(pinned).toMatchObject({state: 'resident', pinned: true, adapter: 'ollama', contextLength: 131072, reason: null});

        const implicitLatest = classifyOllamaRoleResidency({
            role                 : 'embedding',
            model                : 'qwen3-embedding',
            runningModels        : [{id: 'qwen3-embedding:latest', contextLength: 32768, expiresAt: '2099-01-01T00:00:00.000Z'}],
            requiredContextLength: 32768,
            observedAt           : NOW_ISO,
            nowMs                : NOW_MS
        });
        expect(implicitLatest).toMatchObject({state: 'resident', pinned: true, adapter: 'ollama'});

        const transient = classifyOllamaRoleResidency({
            role                 : 'chat',
            model                : 'gemma4:26b',
            runningModels        : [{id: 'gemma4:26b', contextLength: 131072, expiresAt: '2026-12-07T00:05:00.000Z'}],
            requiredContextLength: 131072,
            observedAt           : NOW_ISO,
            nowMs                : NOW_MS
        });
        expect(transient).toMatchObject({state: 'transient', pinned: false, expiresAt: '2026-12-07T00:05:00.000Z'});

        const expired = classifyOllamaRoleResidency({
            role                 : 'chat',
            model                : 'gemma4:26b',
            runningModels        : [{id: 'gemma4:26b', contextLength: 131072, expiresAt: '2026-12-06T23:59:00.000Z'}],
            requiredContextLength: 131072,
            observedAt           : NOW_ISO,
            nowMs                : NOW_MS
        });
        expect(expired).toMatchObject({state: 'missing', contextLength: null, pinned: false, reason: 'ollama-keep-alive-expired'});

        const empty = classifyOllamaRoleResidency({
            role                 : 'embedding',
            model                : 'qwen3-embedding',
            runningModels        : [],
            requiredContextLength: 32768,
            observedAt           : NOW_ISO,
            nowMs                : NOW_MS
        });
        expect(empty).toMatchObject({state: 'missing', contextLength: null, expiresAt: null, pinned: null});

        const misShaped = classifyOllamaRoleResidency({
            role                 : 'embedding',
            model                : 'qwen3-embedding',
            runningModels        : [{id: 'qwen3-embedding:latest', contextLength: 4096, expiresAt: '0001-01-01T00:00:00Z'}],
            requiredContextLength: 32768,
            observedAt           : NOW_ISO,
            nowMs                : NOW_MS
        });
        expect(misShaped).toMatchObject({state: 'mis-shaped', contextLength: 4096, requiredContextLength: 32768});
    });

    test('observeProviderRoleResidency probes LM Studio /api/v1/models once per shared host and falls back to /api/v0/models', async () => {
        const calls = [];
        const roles = resolveConfiguredRoleSpecs({
            modelProvider    : 'openAiCompatible',
            embeddingProvider: 'openAiCompatible',
            openAiCompatible : {
                host          : 'http://127.0.0.1:1234',
                model         : 'google/gemma-4-26b-a4b',
                embeddingModel: 'text-embedding-qwen3-embedding-8b'
            },
            localModels: {
                chat     : {contextLimitTokens: 131072},
                embedding: {contextLimitTokens: 32768}
            }
        });

        const v1Result = await observeProviderRoleResidency({
            roles,
            timeoutMs: 2000,
            now      : () => NOW_MS,
            fetchFn  : async url => {
                calls.push(url);
                return makeResponse({
                    body: {
                        models: [{
                            key             : 'google/gemma-4-26b-a4b',
                            loaded_instances: [{
                                id    : 'google/gemma-4-26b-a4b',
                                config: {context_length: 131072, parallel: 1}
                            }]
                        }]
                    }
                })
            }
        });

        // Deduplicated: ONE probe for both chat + embedding sharing openAiCompatible host.
        // HTTP /api/v1/models does not report TTL, so pinned stays null rather than claiming verified pinned.
        expect(calls).toEqual(['http://127.0.0.1:1234/api/v1/models']);
        expect(v1Result.roles.chat).toMatchObject({state: 'resident', pinned: null, ttlMs: null, contextLength: 131072});
        expect(v1Result.roles.embedding.state).toBe('missing');

        // Loopback LM Studio enriched by `lms ps --json` reports verified pinned (ttlMs: null) vs transient (ttlMs > 0).
        const enriched = await observeProviderRoleResidency({
            roles,
            timeoutMs             : 2000,
            now                   : () => NOW_MS,
            fetchLmsLoadedModelsFn: async () => [
                {id: 'google/gemma-4-26b-a4b', contextLength: 131072, ttlMs: null},
                {id: 'text-embedding-qwen3-embedding-8b', contextLength: 32768, ttlMs: 300000}
            ],
            fetchFn: async () => makeResponse({
                body: {
                    models: [
                        {
                            key             : 'google/gemma-4-26b-a4b',
                            loaded_instances: [{id: 'google/gemma-4-26b-a4b', config: {context_length: 131072}}]
                        },
                        {
                            key             : 'text-embedding-qwen3-embedding-8b',
                            loaded_instances: [{id: 'text-embedding-qwen3-embedding-8b', config: {context_length: 32768}}]
                        }
                    ]
                }
            })
        });
        expect(enriched.roles.chat).toMatchObject({state: 'resident', pinned: true, ttlMs: null});
        expect(enriched.roles.embedding).toMatchObject({state: 'transient', pinned: false, ttlMs: 300000});

        // Fallback from /api/v1/models 404 -> /api/v0/models 200 (also tests ENOENT from lms CLI)
        const v0Calls  = [];
        const v0Result = await observeProviderRoleResidency({
            roles,
            timeoutMs             : 2000,
            now                   : () => NOW_MS,
            fetchLmsLoadedModelsFn: async () => {
                const err = new Error('spawn lms ENOENT');
                err.code = 'ENOENT';
                throw err
            },
            fetchFn: async url => {
                v0Calls.push(url);
                if (url.endsWith('/api/v1/models')) {
                    return makeResponse({ok: false, status: 404})
                }
                return makeResponse({
                    body: {
                        data: [
                            {id: 'google/gemma-4-26b-a4b', state: 'loaded', loaded_context_length: 131072},
                            {id: 'text-embedding-qwen3-embedding-8b', state: 'loaded', loaded_context_length: 8192}
                        ]
                    }
                })
            }
        });

        expect(v0Calls).toEqual([
            'http://127.0.0.1:1234/api/v1/models',
            'http://127.0.0.1:1234/api/v0/models'
        ]);
        expect(v0Result.roles.chat.state).toBe('resident');
        expect(v0Result.roles.embedding.state).toBe('mis-shaped');
    });

    test('observeProviderRoleResidency classifies Ollama, remote OpenAI-compatible hosts (external, NEVER resident), and Gemini', async () => {
        // 1. Ollama unreachable -> unknown with probe error
        const ollamaRoles = resolveConfiguredRoleSpecs({
            modelProvider    : 'ollama',
            embeddingProvider: 'ollama',
            ollama           : {host: 'http://127.0.0.1:11434', model: 'gemma4:26b', embeddingModel: 'qwen3-embedding'},
            localModels      : {chat: {contextLimitTokens: 131072}, embedding: {contextLimitTokens: 32768}}
        });

        const ollamaDown = await observeProviderRoleResidency({
            roles    : ollamaRoles,
            timeoutMs: 2000,
            now      : () => NOW_MS,
            fetchFn  : async () => {
                throw new Error('connect ECONNREFUSED 127.0.0.1:11434')
            }
        });
        expect(ollamaDown.roles.chat.state).toBe('unknown');
        expect(ollamaDown.roles.chat.reason).toContain('ECONNREFUSED');
        expect(ollamaDown.roles.embedding.state).toBe('unknown');

        // 2. Pathed remote OpenAI-compatible host goes straight to `${host}/v1/models` (never sprays Bearer
        //    tokens to unrelated root `/api/v1/models` paths) and classifies as `external`, NEVER `resident`.
        const remoteCalls = [];
        let   lmsCalled   = false;
        const remoteRoles = resolveConfiguredRoleSpecs({
            modelProvider    : 'openAiCompatible',
            embeddingProvider: 'gemini',
            modelName        : 'gemini-3.8-flash',
            embeddingModel   : 'gemini-embedding-001',
            openAiCompatible : {
                host  : 'https://generativelanguage.googleapis.com/v1beta/openai',
                model : 'gemini-3.8-flash',
                apiKey: 'remote-test-token'
            }
        });

        const remoteOk = await observeProviderRoleResidency({
            roles                 : remoteRoles,
            timeoutMs             : 2000,
            now                   : () => NOW_MS,
            fetchLmsLoadedModelsFn: async () => { lmsCalled = true; return [] },
            fetchFn               : async (url, init) => {
                remoteCalls.push({url, auth: init?.headers?.authorization ?? null});
                return makeResponse({body: {object: 'list', data: [{id: 'gemini-3.8-flash', object: 'model'}]}})
            }
        });

        expect(lmsCalled).toBe(false);
        expect(remoteCalls).toEqual([
            {url: 'https://generativelanguage.googleapis.com/v1beta/openai/v1/models', auth: 'Bearer remote-test-token'}
        ]);
        expect(remoteOk.roles.chat.state).toBe('external');
        expect(remoteOk.roles.chat.adapter).toBe('external');
        expect(remoteOk.roles.embedding.state).toBe('external');
        // Never leak bearer token in output
        expect(JSON.stringify(remoteOk)).not.toContain('remote-test-token');

        // 2b. Root-path remote OpenAI-compatible host: /api/v1/models & /api/v0/models 404 -> /v1/models 200 -> external
        const rootRemoteCalls = [];
        const rootRemoteOk    = await observeProviderRoleResidency({
            roles: resolveConfiguredRoleSpecs({
                modelProvider    : 'openAiCompatible',
                embeddingProvider: 'gemini',
                embeddingModel   : 'gemini-embedding-001',
                openAiCompatible : {host: 'https://remote.example.com', model: 'gpt-4o'}
            }),
            timeoutMs: 2000,
            now      : () => NOW_MS,
            fetchFn  : async url => {
                rootRemoteCalls.push(url);
                if (url.endsWith('/api/v1/models') || url.endsWith('/api/v0/models')) {
                    return makeResponse({ok: false, status: 404})
                }
                return makeResponse({body: {object: 'list', data: [{id: 'gpt-4o', object: 'model'}]}})
            }
        });
        expect(rootRemoteCalls).toEqual([
            'https://remote.example.com/api/v1/models',
            'https://remote.example.com/api/v0/models',
            'https://remote.example.com/v1/models'
        ]);
        expect(rootRemoteOk.roles.chat.state).toBe('external');

        // 3. Remote /v1/models returns 500 -> unknown with probe error
        const remoteErr = await observeProviderRoleResidency({
            roles    : remoteRoles,
            timeoutMs: 2000,
            now      : () => NOW_MS,
            fetchFn  : async () => makeResponse({ok: false, status: 500})
        });
        expect(remoteErr.roles.chat.state).toBe('unknown');
        expect(remoteErr.roles.chat.reason).toContain('HTTP 500');

        // 4. Direct classifyExternalRoleResidency sanity
        expect(classifyExternalRoleResidency({
            role: 'chat', provider: 'gemini', model: 'gemini-3.8-flash', available: true, observedAt: NOW_ISO
        }).state).toBe('external');
    });

    test('DeploymentStateBridgeService.collectSnapshot publishes providerRoleResidency even when no compose service matches providerResidencyServiceKeys', async () => {
        const expectedResidency = {
            schemaVersion: 1,
            recordType   : 'provider-role-residency',
            observedAt   : NOW_ISO,
            roles        : {
                chat     : {role: 'chat', provider: 'openAiCompatible', model: 'google/gemma-4-26b-a4b', state: 'resident', contextLength: 131072, requiredContextLength: 131072, observedAt: NOW_ISO, adapter: 'lm-studio', pinned: true, ttlMs: null, expiresAt: null, reason: null},
                embedding: {role: 'embedding', provider: 'openAiCompatible', model: 'text-embedding-qwen3-embedding-8b', state: 'missing', contextLength: null, requiredContextLength: 32768, observedAt: NOW_ISO, adapter: 'lm-studio', pinned: null, ttlMs: null, expiresAt: null, reason: 'not loaded'}
            }
        };

        const bridge = Neo.create(DeploymentStateBridgeService, {
            nowFn                     : () => NOW_MS,
            providerResidencyProbe    : async () => null,
            providerRoleResidencyProbe: async () => expectedResidency
        });

        const snapshot = await bridge.collectSnapshot({generatedAt: NOW_MS});

        expect(snapshot.providerRoleResidency).toEqual(expectedResidency);
        expect(snapshot.producer.sections).toContain('providerRoleResidency');
    });

    test('foldProviderRoleResidency & composeMemoryCoreHealthcheck cover resident, missing, mis-shaped, unhealthy, absent, and stale arms', () => {
        const residentSnapshot = {
            ok      : true,
            status  : 'available',
            snapshot: {
                providerRoleResidency: {
                    schemaVersion: 1,
                    recordType   : 'provider-role-residency',
                    observedAt   : NOW_ISO,
                    roles        : {
                        chat: {
                            role      : 'chat', provider: 'openAiCompatible', model: 'google/gemma-4-26b-a4b',
                            state     : 'resident', contextLength: 131072, requiredContextLength: 131072,
                            observedAt: NOW_ISO, adapter: 'lm-studio', pinned: true, ttlMs: null, expiresAt: null, reason: null
                        },
                        embedding: {
                            role      : 'embedding', provider: 'openAiCompatible', model: 'text-embedding-qwen3-embedding-8b',
                            state     : 'resident', contextLength: 32768, requiredContextLength: 32768,
                            observedAt: NOW_ISO, adapter: 'lm-studio', pinned: true, ttlMs: null, expiresAt: null, reason: null
                        }
                    }
                }
            }
        };

        // 1. Resident arm
        const residentHc = composeMemoryCoreHealthcheck({
            health                : makeBaseHealth(),
            memoryWalDrain        : {state: 'caught-up', pendingDrainDepth: 0, oldestPendingAgeMs: null, stallThresholdMs: 1},
            plane                 : {id: 'test-plane', dataRoot: '/tmp/test-plane'},
            deploymentInspection  : residentSnapshot,
            starvationNow         : NOW_MS,
            starvationStaleAfterMs: 120000,
            residencyStaleAfterMs : 120000,
            deathChannelEnabled   : false
        });

        expect(residentHc.status).toBe('healthy');
        expect(residentHc.details).toContain('All features are operational');
        expect(residentHc.providers.chat.residency.state).toBe('resident');
        expect(residentHc.providers.summary.residency.state).toBe('resident');
        expect(residentHc.providers.embedding.residency.state).toBe('resident');

        // 2. Chat missing -> degraded, detail names chat & missing, advisory carries providerResidency
        const chatMissingInspection = structuredClone(residentSnapshot);
        chatMissingInspection.snapshot.providerRoleResidency.roles.chat = {
            role      : 'chat', provider: 'openAiCompatible', model: 'google/gemma-4-26b-a4b',
            state     : 'missing', contextLength: null, requiredContextLength: 131072,
            observedAt: NOW_ISO, adapter: 'lm-studio', pinned: null, ttlMs: null, expiresAt: null,
            reason    : "chat model 'google/gemma-4-26b-a4b' is not loaded in LM Studio"
        };

        const chatMissingHc = composeMemoryCoreHealthcheck({
            health                : makeBaseHealth(),
            memoryWalDrain        : {state: 'caught-up', pendingDrainDepth: 0, oldestPendingAgeMs: null, stallThresholdMs: 1},
            plane                 : {id: 'test-plane', dataRoot: '/tmp/test-plane'},
            deploymentInspection  : chatMissingInspection,
            starvationNow         : NOW_MS,
            starvationStaleAfterMs: 120000,
            residencyStaleAfterMs : 120000,
            deathChannelEnabled   : false
        });

        expect(chatMissingHc.status).toBe('degraded');
        expect(chatMissingHc.posture).toBe('attention');
        expect(chatMissingHc.details).not.toContain('All features are operational');
        expect(chatMissingHc.details.join('\n')).toContain('chat');
        expect(chatMissingHc.details.join('\n')).toContain('missing');
        expect(chatMissingHc.advisories.some(a => a.axis === 'providerResidency' && a.state === 'degraded')).toBe(true);

        // 3. Embedding mis-shaped -> degraded, detail names embedding & mis-shaped; unhealthy stays unhealthy
        const embedMisShapedInspection = structuredClone(residentSnapshot);
        embedMisShapedInspection.snapshot.providerRoleResidency.roles.embedding = {
            role      : 'embedding', provider: 'openAiCompatible', model: 'text-embedding-qwen3-embedding-8b',
            state     : 'mis-shaped', contextLength: 8192, requiredContextLength: 32768,
            observedAt: NOW_ISO, adapter: 'lm-studio', pinned: true, ttlMs: null, expiresAt: null,
            reason    : "embedding model 'text-embedding-qwen3-embedding-8b' loaded contextLength 8192 < required 32768"
        };

        const embedMisShapedHc = composeMemoryCoreHealthcheck({
            health                : makeBaseHealth(),
            memoryWalDrain        : {state: 'caught-up', pendingDrainDepth: 0, oldestPendingAgeMs: null, stallThresholdMs: 1},
            plane                 : {id: 'test-plane', dataRoot: '/tmp/test-plane'},
            deploymentInspection  : embedMisShapedInspection,
            starvationNow         : NOW_MS,
            starvationStaleAfterMs: 120000,
            residencyStaleAfterMs : 120000,
            deathChannelEnabled   : false
        });
        expect(embedMisShapedHc.status).toBe('degraded');
        expect(embedMisShapedHc.details.join('\n')).toContain('embedding');
        expect(embedMisShapedHc.details.join('\n')).toContain('mis-shaped');

        const baseUnhealthyHc = composeMemoryCoreHealthcheck({
            health                : makeBaseHealth({status: 'unhealthy'}),
            memoryWalDrain        : {state: 'caught-up', pendingDrainDepth: 0, oldestPendingAgeMs: null, stallThresholdMs: 1},
            plane                 : {id: 'test-plane', dataRoot: '/tmp/test-plane'},
            deploymentInspection  : embedMisShapedInspection,
            starvationNow         : NOW_MS,
            starvationStaleAfterMs: 120000,
            residencyStaleAfterMs : 120000,
            deathChannelEnabled   : false
        });
        expect(baseUnhealthyHc.status).toBe('unhealthy');

        // 4. Absent, unavailable, and stale snapshot arms -> state === 'unknown' (NEVER resident), no false degradation
        for (const inspection of [
            null,
            {ok: false, status: 'unavailable', reason: 'snapshot-missing'},
            {ok: true, status: 'available', snapshot: {}},
            {
                ok      : true,
                status  : 'available',
                snapshot: {
                    providerRoleResidency: {
                        roles: {
                            chat     : {...residentSnapshot.snapshot.providerRoleResidency.roles.chat, observedAt: '2026-12-06T00:00:00.000Z'},
                            embedding: {...residentSnapshot.snapshot.providerRoleResidency.roles.embedding, observedAt: '2026-12-06T00:00:00.000Z'}
                        }
                    }
                }
            }
        ]) {
            const payload = makeBaseHealth();
            const obs     = foldProviderRoleResidency({
                payload,
                inspection,
                now         : NOW_MS,
                staleAfterMs: 120000
            });

            expect(obs.roles).toEqual({chat: 'unknown', embedding: 'unknown'});
            expect(payload.providers.chat.residency.state).toBe('unknown');
            expect(payload.providers.summary.residency.state).toBe('unknown');
            expect(payload.providers.embedding.residency.state).toBe('unknown');
            expect(payload.status).toBe('healthy');
            expect(payload.posture).toBe('clear');
            expect(payload.advisories).toEqual([]);
        }
    });

    test('Cycle-1 RA-1: conflicting or unrelated loopback CLI inventory never alters HTTP endpoint membership or shape', async () => {
        const makeRoles = model => ({
            chat: {
                role: 'chat', provider: 'openAiCompatible', host: 'http://127.0.0.1:1234',
                model, requiredContextLength: 32768, apiKey: null, apiKeyError: null
            },
            embedding: {
                role: 'embedding', provider: 'gemini', host: null,
                model: 'gemini-embedding-001', requiredContextLength: null, apiKey: null, apiKeyError: null
            }
        });

        const httpWithModelA = async url => {
            if (url === 'http://127.0.0.1:1234/api/v1/models') {
                return {
                    ok    : true,
                    status: 200,
                    json  : async () => ({
                        models: [{
                            key             : 'model-a',
                            loaded_instances: [{id: 'model-a', config: {context_length: 32768}}]
                        }]
                    })
                }
            }
            return {ok: false, status: 404, json: async () => ({})}
        };

        // Disagreeing CLI returning only model-b must NOT mark HTTP-resident model-a missing
        const conflictObs = await observeProviderRoleResidency({
            roles                 : makeRoles('model-a'),
            timeoutMs             : 2000,
            fetchFn               : httpWithModelA,
            fetchLmsLoadedModelsFn: async () => [{id: 'model-b', modelKey: 'model-b', contextLength: 32768, ttlMs: null}],
            now                   : () => NOW_MS
        });
        expect(conflictObs.roles.chat).toMatchObject({
            state        : 'resident',
            contextLength: 32768,
            pinned       : null,
            adapter      : 'lm-studio'
        });

        // Empty HTTP endpoint + non-empty CLI must NOT fabricate residency for model-b
        const emptyHttpObs = await observeProviderRoleResidency({
            roles    : makeRoles('model-b'),
            timeoutMs: 2000,
            fetchFn  : async url => url === 'http://127.0.0.1:1234/api/v1/models'
                ? {ok: true, status: 200, json: async () => ({models: []})}
                : {ok: false, status: 404, json: async () => ({})},
            fetchLmsLoadedModelsFn: async () => [{id: 'model-b', modelKey: 'model-b', contextLength: 32768, ttlMs: null}],
            now                   : () => NOW_MS
        });
        expect(emptyHttpObs.roles.chat.state).toBe('missing');

        // Shape-disagreeing CLI must NOT override HTTP contextLength or attribute pinned
        const shapeConflictObs = await observeProviderRoleResidency({
            roles                 : makeRoles('model-a'),
            timeoutMs             : 2000,
            fetchFn               : httpWithModelA,
            fetchLmsLoadedModelsFn: async () => [{id: 'model-a', modelKey: 'model-a', contextLength: 4096, ttlMs: null}],
            now                   : () => NOW_MS
        });
        expect(shapeConflictObs.roles.chat).toMatchObject({
            state        : 'resident',
            contextLength: 32768,
            pinned       : null
        });

        // 1:1 matching CLI inventory attributes pin metadata while keeping HTTP shape
        const matchedCliObs = await observeProviderRoleResidency({
            roles                 : makeRoles('model-a'),
            timeoutMs             : 2000,
            fetchFn               : httpWithModelA,
            fetchLmsLoadedModelsFn: async () => [{id: 'model-a', modelKey: 'model-a', contextLength: 32768, ttlMs: null}],
            now                   : () => NOW_MS
        });
        expect(matchedCliObs.roles.chat).toMatchObject({
            state        : 'resident',
            contextLength: 32768,
            pinned       : true,
            ttlMs        : null
        });
    });

    test('Cycle-1 RA-2: LM Studio HTTP null vs omitted vs malformed TTL and Ollama omitted/malformed expiry', () => {
        // LM Studio v1 HTTP -> classifier: explicit null => pinned: true; omitted / malformed / negative => pinned: null
        const v1Null = parseLmStudioV1Models({
            models: [{key: 'm1', loaded_instances: [{id: 'm1', config: {context_length: 32768}, ttl_ms: null}]}]
        });
        expect(classifyLmStudioRoleResidency({
            role: 'chat', model: 'm1', loadedModels: v1Null, requiredContextLength: 32768, observedAt: NOW_ISO
        })).toMatchObject({state: 'resident', pinned: true, ttlMs: null});

        const v1Omitted = parseLmStudioV1Models({
            models: [{key: 'm1', loaded_instances: [{id: 'm1', config: {context_length: 32768}}]}]
        });
        expect(classifyLmStudioRoleResidency({
            role: 'chat', model: 'm1', loadedModels: v1Omitted, requiredContextLength: 32768, observedAt: NOW_ISO
        })).toMatchObject({state: 'resident', pinned: null, ttlMs: null});

        const v1Malformed = parseLmStudioV1Models({
            models: [{key: 'm1', loaded_instances: [{id: 'm1', config: {context_length: 32768}, ttl_ms: 'bad'}]}]
        });
        expect(classifyLmStudioRoleResidency({
            role: 'chat', model: 'm1', loadedModels: v1Malformed, requiredContextLength: 32768, observedAt: NOW_ISO
        })).toMatchObject({state: 'resident', pinned: null, ttlMs: null});

        const v1Negative = parseLmStudioV1Models({
            models: [{key: 'm1', loaded_instances: [{id: 'm1', config: {context_length: 32768}, ttl_ms: -5}]}]
        });
        expect(classifyLmStudioRoleResidency({
            role: 'chat', model: 'm1', loadedModels: v1Negative, requiredContextLength: 32768, observedAt: NOW_ISO
        })).toMatchObject({state: 'resident', pinned: null, ttlMs: null});

        // LM Studio v0 HTTP -> classifier: explicit null => pinned: true; omitted / malformed => pinned: null
        const v0Null = parseLmStudioV0Models({
            data: [{id: 'm1', state: 'loaded', loaded_context_length: 32768, ttl_ms: null}]
        });
        expect(classifyLmStudioRoleResidency({
            role: 'chat', model: 'm1', loadedModels: v0Null, requiredContextLength: 32768, observedAt: NOW_ISO
        })).toMatchObject({state: 'resident', pinned: true, ttlMs: null});

        const v0Omitted = parseLmStudioV0Models({
            data: [{id: 'm1', state: 'loaded', loaded_context_length: 32768}]
        });
        expect(classifyLmStudioRoleResidency({
            role: 'chat', model: 'm1', loadedModels: v0Omitted, requiredContextLength: 32768, observedAt: NOW_ISO
        })).toMatchObject({state: 'resident', pinned: null, ttlMs: null});

        const v0Malformed = parseLmStudioV0Models({
            data: [{id: 'm1', state: 'loaded', loaded_context_length: 32768, ttl_ms: 'forever'}]
        });
        expect(classifyLmStudioRoleResidency({
            role: 'chat', model: 'm1', loadedModels: v0Malformed, requiredContextLength: 32768, observedAt: NOW_ISO
        })).toMatchObject({state: 'resident', pinned: null, ttlMs: null});

        // Ollama /api/ps -> classifier: omitted or unparsable expires_at MUST NOT claim pinned: true
        const ollamaOmitted = parseOllamaPsModels({
            models: [{name: 'qwen3:8b', context_length: 32768}]
        });
        expect(classifyOllamaRoleResidency({
            role: 'chat', model: 'qwen3:8b', runningModels: ollamaOmitted, requiredContextLength: 32768, observedAt: NOW_ISO, nowMs: NOW_MS
        })).toMatchObject({state: 'resident', pinned: null, expiresAt: null});

        const ollamaMalformed = parseOllamaPsModels({
            models: [{name: 'qwen3:8b', context_length: 32768, expires_at: 'not-a-timestamp'}]
        });
        expect(classifyOllamaRoleResidency({
            role: 'chat', model: 'qwen3:8b', runningModels: ollamaMalformed, requiredContextLength: 32768, observedAt: NOW_ISO, nowMs: NOW_MS
        })).toMatchObject({state: 'resident', pinned: null, expiresAt: 'not-a-timestamp'});

        // Recognized Ollama pin sentinel still yields pinned: true
        const ollamaPinned = parseOllamaPsModels({
            models: [{name: 'qwen3:8b', context_length: 32768, expires_at: '0001-01-01T00:00:00Z'}]
        });
        expect(classifyOllamaRoleResidency({
            role: 'chat', model: 'qwen3:8b', runningModels: ollamaPinned, requiredContextLength: 32768, observedAt: NOW_ISO, nowMs: NOW_MS
        })).toMatchObject({state: 'resident', pinned: true});
    });

    test('Cycle-1 RA-3: foldProviderRoleResidency matches live provider/model before labeling or degrading health', () => {
        const freshMissingOllamaSnapshot = {
            ok      : true,
            status  : 'available',
            snapshot: {
                providerRoleResidency: {
                    schemaVersion: 1,
                    recordType   : 'provider-role-residency',
                    observedAt   : NOW_ISO,
                    roles        : {
                        chat: {
                            role: 'chat', provider: 'ollama', model: 'old-model',
                            state: 'missing', contextLength: null, requiredContextLength: 32768,
                            observedAt: NOW_ISO, adapter: 'ollama', pinned: null, ttlMs: null, expiresAt: null,
                            reason: "chat model 'old-model' is not running in Ollama"
                        },
                        embedding: {
                            role: 'embedding', provider: 'openAiCompatible', model: 'embed-active',
                            state: 'resident', contextLength: 32768, requiredContextLength: 32768,
                            observedAt: NOW_ISO, adapter: 'lm-studio', pinned: true, ttlMs: null, expiresAt: null,
                            reason: null
                        }
                    }
                }
            }
        };

        // 1. Live provider changed from ollama/old-model -> gemini/new-model within freshness window -> unknown, healthy
        const providerChangedPayload = {
            status   : 'healthy',
            details  : ['All features are operational'],
            posture  : 'clear',
            advisories: [],
            providers: {
                summary  : {active: 'gemini', host: null, model: 'new-model', local: false},
                embedding: {active: 'openAiCompatible', host: 'http://127.0.0.1:1234', model: 'embed-active', dimensions: 4096}
            }
        };

        const providerChangedObs = foldProviderRoleResidency({
            payload     : providerChangedPayload,
            inspection  : freshMissingOllamaSnapshot,
            now         : NOW_MS,
            staleAfterMs: 120000
        });
        expect(providerChangedObs.roles).toEqual({chat: 'unknown', embedding: 'resident'});
        expect(providerChangedPayload.providers.summary.residency).toMatchObject({
            provider: 'gemini',
            model   : 'new-model',
            state   : 'unknown',
            reason  : 'provider-role-residency-provider-mismatch'
        });
        expect(providerChangedPayload.status).toBe('healthy');
        expect(providerChangedPayload.advisories).toEqual([]);

        // 2. Same provider (ollama), live model changed from old-model -> new-model -> unknown, healthy
        const modelChangedPayload = {
            status   : 'healthy',
            details  : ['All features are operational'],
            posture  : 'clear',
            advisories: [],
            providers: {
                summary  : {active: 'ollama', host: 'http://127.0.0.1:11434', model: 'new-model', local: true},
                embedding: {active: 'openAiCompatible', host: 'http://127.0.0.1:1234', model: 'embed-active', dimensions: 4096}
            }
        };

        const modelChangedObs = foldProviderRoleResidency({
            payload     : modelChangedPayload,
            inspection  : freshMissingOllamaSnapshot,
            now         : NOW_MS,
            staleAfterMs: 120000
        });
        expect(modelChangedObs.roles).toEqual({chat: 'unknown', embedding: 'resident'});
        expect(modelChangedPayload.providers.summary.residency).toMatchObject({
            provider: 'ollama',
            model   : 'new-model',
            state   : 'unknown',
            reason  : 'provider-role-residency-model-mismatch'
        });
        expect(modelChangedPayload.status).toBe('healthy');

        // 3. Matching live provider + model with missing record still degrades health
        const matchingMissingPayload = {
            status   : 'healthy',
            details  : ['All features are operational'],
            posture  : 'clear',
            advisories: [],
            providers: {
                summary  : {active: 'ollama', host: 'http://127.0.0.1:11434', model: 'old-model', local: true},
                embedding: {active: 'openAiCompatible', host: 'http://127.0.0.1:1234', model: 'embed-active', dimensions: 4096}
            }
        };

        const matchingMissingObs = foldProviderRoleResidency({
            payload     : matchingMissingPayload,
            inspection  : freshMissingOllamaSnapshot,
            now         : NOW_MS,
            staleAfterMs: 120000
        });
        expect(matchingMissingObs.roles).toEqual({chat: 'missing', embedding: 'resident'});
        expect(matchingMissingPayload.status).toBe('degraded');
        expect(matchingMissingPayload.details.join('\n')).toContain('old-model');
    });
});
