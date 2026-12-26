import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'HealthServiceRoleResidencyTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import AiConfig       from '../../../../../../ai/config.template.mjs';
import HealthService, {
    foldProviderRoleResidency
} from '../../../../../../ai/services/memory-core/HealthService.mjs';
import ChromaManager                  from '../../../../../../ai/services/memory-core/managers/ChromaManager.mjs';
import StorageRouter                  from '../../../../../../ai/services/memory-core/managers/StorageRouter.mjs';
import ChromaLifecycleService         from '../../../../../../ai/services/memory-core/lifecycle/ChromaLifecycleService.mjs';
import {composeMemoryCoreHealthcheck} from '../../../../../../ai/mcp/server/memory-core/toolService.mjs';

const NOW            = 1_710_000_000_000;
const STALE_AFTER_MS = 2 * 60 * 1000;

function makeCfg({
    modelProvider     = 'openAiCompatible',
    graphProvider     = modelProvider,
    embeddingProvider = 'openAiCompatible',
    openAiCompatible  = {},
    ollama            = {}
} = {}) {
    return {
        modelProvider,
        graphProvider,
        embeddingProvider,
        modelName       : 'gemini-2.5-flash',
        embeddingModel  : 'gemini-embedding-001',
        vectorDimension : 4096,
        openAiCompatible: {
            host          : 'http://127.0.0.1:1234',
            model         : 'google/gemma-4-26b-a4b',
            embeddingModel: 'text-embedding-qwen3-embedding-8b',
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
            chat     : {contextLimitTokens: 131072, parallel: 1},
            embedding: {contextLimitTokens: 32768,  parallel: 1}
        }
    };
}

function makePayload(status = 'healthy') {
    return {
        status,
        details  : status === 'healthy' ? ['All features are operational'] : ['Existing failure'],
        providers: {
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
        }
    };
}

function makeInspection({status = 'available', roleResidency, reason = null} = {}) {
    return {
        ok      : status === 'available',
        status,
        reason,
        snapshot: roleResidency === undefined
            ? {generatedAt: NOW, services: []}
            : {generatedAt: NOW, services: [], roleResidency}
    };
}

test.describe('HealthService #461 AC-2 — providers.<role>.residency', () => {
    test('resident arm: exposes per-role residency and keeps status healthy', () => {
        const cfg        = makeCfg();
        const payload    = makePayload('healthy');
        const inspection = makeInspection({
            roleResidency: {
                chat: {
                    role                 : 'chat',
                    provider             : 'openAiCompatible',
                    model                : 'google/gemma-4-26b-a4b',
                    state                : 'resident',
                    contextLength        : 131072,
                    requiredContextLength: 131072,
                    observedAt           : NOW - 1000
                },
                embedding: {
                    role                 : 'embedding',
                    provider             : 'openAiCompatible',
                    model                : 'text-embedding-qwen3-embedding-8b',
                    state                : 'resident',
                    contextLength        : 32768,
                    requiredContextLength: 32768,
                    observedAt           : NOW - 1000
                }
            }
        });

        const verdict = foldProviderRoleResidency({payload, inspection, cfg, now: NOW, staleAfterMs: STALE_AFTER_MS});

        expect(verdict.status).toBe('clear');
        expect(verdict.degradedRoles).toEqual([]);
        expect(payload.status).toBe('healthy');
        expect(payload.details).toContain('All features are operational');
        expect(payload.providers.chat.residency).toMatchObject({
            role                 : 'chat',
            provider             : 'openAiCompatible',
            model                : 'google/gemma-4-26b-a4b',
            state                : 'resident',
            contextLength        : 131072,
            requiredContextLength: 131072
        });
        expect(payload.providers.summary.residency).toEqual(payload.providers.chat.residency);
        expect(payload.providers.embedding.residency).toMatchObject({
            role                 : 'embedding',
            provider             : 'openAiCompatible',
            model                : 'text-embedding-qwen3-embedding-8b',
            state                : 'resident',
            contextLength        : 32768,
            requiredContextLength: 32768
        });
        expect(payload.providers.embedding.dimensions).toBe(4096);
    });

    test('degraded missing arm: degrades status and explicitly names the missing role', () => {
        const cfg        = makeCfg();
        const payload    = makePayload('healthy');
        const inspection = makeInspection({
            roleResidency: {
                chat: {
                    role                 : 'chat',
                    provider             : 'openAiCompatible',
                    model                : 'google/gemma-4-26b-a4b',
                    state                : 'resident',
                    contextLength        : 131072,
                    requiredContextLength: 131072,
                    observedAt           : NOW - 1000
                },
                embedding: {
                    role                 : 'embedding',
                    provider             : 'openAiCompatible',
                    model                : 'text-embedding-qwen3-embedding-8b',
                    state                : 'missing',
                    contextLength        : null,
                    requiredContextLength: 32768,
                    observedAt           : NOW - 1000,
                    detail               : "Model 'text-embedding-qwen3-embedding-8b' is not loaded in LM Studio."
                }
            }
        });

        const verdict = foldProviderRoleResidency({payload, inspection, cfg, now: NOW, staleAfterMs: STALE_AFTER_MS});

        expect(verdict.status).toBe('degraded');
        expect(verdict.degradedRoles).toEqual(['embedding']);
        expect(payload.status).toBe('degraded');
        expect(payload.providers.embedding.residency.state).toBe('missing');
        expect(payload.providers.chat.residency.state).toBe('resident');
        expect(payload.details).not.toContain('All features are operational');
        expect(payload.details.some(line => line.includes("Model role 'embedding'") && line.includes('missing'))).toBe(true);
    });

    test('degraded mis-shaped arm: degrades status and explicitly names the mis-shaped role (including distinct graph role)', () => {
        const cfg        = makeCfg({modelProvider: 'gemini', graphProvider: 'ollama', embeddingProvider: 'openAiCompatible'});
        const payload    = makePayload('healthy');
        const inspection = makeInspection({
            roleResidency: {
                chat: {
                    role                 : 'chat',
                    provider             : 'gemini',
                    model                : 'gemini-2.5-flash',
                    state                : 'external',
                    contextLength        : null,
                    requiredContextLength: null,
                    observedAt           : NOW - 1000
                },
                embedding: {
                    role                 : 'embedding',
                    provider             : 'openAiCompatible',
                    model                : 'text-embedding-qwen3-embedding-8b',
                    state                : 'resident',
                    contextLength        : 32768,
                    requiredContextLength: 32768,
                    observedAt           : NOW - 1000
                },
                graph: {
                    role                 : 'graph',
                    provider             : 'ollama',
                    model                : 'gemma4:26b',
                    state                : 'mis-shaped',
                    contextLength        : 4096,
                    requiredContextLength: 131072,
                    observedAt           : NOW - 1000
                }
            }
        });

        const verdict = foldProviderRoleResidency({payload, inspection, cfg, now: NOW, staleAfterMs: STALE_AFTER_MS});

        expect(verdict.status).toBe('degraded');
        expect(verdict.degradedRoles).toEqual(['graph']);
        expect(payload.status).toBe('degraded');
        expect(payload.providers.graph.residency.state).toBe('mis-shaped');
        expect(payload.providers.chat.residency.state).toBe('external');
        expect(payload.details.some(line =>
            line.includes("Model role 'graph'") && line.includes('mis-shaped') && line.includes('4096') && line.includes('131072')
        )).toBe(true);
    });

    test('absent-record unknown arm: absent, unavailable, stale, or mismatched records render unknown (NEVER resident) without degrading', () => {
        const cfg = makeCfg();

        for (const [label, inspection] of [
            ['null inspection',          null],
            ['unavailable snapshot',     makeInspection({status: 'unavailable', reason: 'snapshot-missing'})],
            ['stale snapshot',           makeInspection({status: 'stale', reason: 'snapshot-stale', roleResidency: {
                chat     : {role: 'chat', provider: 'openAiCompatible', model: 'google/gemma-4-26b-a4b', state: 'resident', contextLength: 131072, requiredContextLength: 131072, observedAt: NOW},
                embedding: {role: 'embedding', provider: 'openAiCompatible', model: 'text-embedding-qwen3-embedding-8b', state: 'resident', contextLength: 32768, requiredContextLength: 32768, observedAt: NOW}
            }})],
            ['snapshot without section', makeInspection({})],
            ['stale role record',        makeInspection({roleResidency: {
                chat     : {role: 'chat', provider: 'openAiCompatible', model: 'google/gemma-4-26b-a4b', state: 'resident', contextLength: 131072, requiredContextLength: 131072, observedAt: NOW - STALE_AFTER_MS - 1},
                embedding: {role: 'embedding', provider: 'openAiCompatible', model: 'text-embedding-qwen3-embedding-8b', state: 'resident', contextLength: 32768, requiredContextLength: 32768, observedAt: NOW - STALE_AFTER_MS - 1}
            }})],
            ['config model mismatch',    makeInspection({roleResidency: {
                chat     : {role: 'chat', provider: 'openAiCompatible', model: 'different-chat-model', state: 'resident', contextLength: 131072, requiredContextLength: 131072, observedAt: NOW},
                embedding: {role: 'embedding', provider: 'openAiCompatible', model: 'different-embed-model', state: 'resident', contextLength: 32768, requiredContextLength: 32768, observedAt: NOW}
            }})]
        ]) {
            const payload = makePayload('healthy');
            const verdict = foldProviderRoleResidency({payload, inspection, cfg, now: NOW, staleAfterMs: STALE_AFTER_MS});

            expect(verdict.status, label).toBe('clear');
            expect(payload.status, label).toBe('healthy');
            expect(payload.providers.chat.residency.state, label).toBe('unknown');
            expect(payload.providers.summary.residency.state, label).toBe('unknown');
            expect(payload.providers.embedding.residency.state, label).toBe('unknown');
            expect(payload.providers.chat.residency.state, label).not.toBe('resident');
            expect(payload.providers.embedding.residency.state, label).not.toBe('resident');
        }
    });

    test('unhealthy status is preserved when a role is missing', () => {
        const cfg        = makeCfg();
        const payload    = makePayload('unhealthy');
        const inspection = makeInspection({
            roleResidency: {
                chat     : {role: 'chat', provider: 'openAiCompatible', model: 'google/gemma-4-26b-a4b', state: 'missing', contextLength: null, requiredContextLength: 131072, observedAt: NOW},
                embedding: {role: 'embedding', provider: 'openAiCompatible', model: 'text-embedding-qwen3-embedding-8b', state: 'resident', contextLength: 32768, requiredContextLength: 32768, observedAt: NOW}
            }
        });

        foldProviderRoleResidency({payload, inspection, cfg, now: NOW, staleAfterMs: STALE_AFTER_MS});

        expect(payload.status).toBe('unhealthy');
        expect(payload.details.some(line => line.includes("Model role 'chat'"))).toBe(true);
    });

    test('end-to-end wiring: composeMemoryCoreHealthcheck and HealthService.healthcheck expose providers.<role>.residency and degrade on missing/mis-shaped', async () => {
        const
            origGetDbStatus       = ChromaLifecycleService.getDatabaseStatus,
            origCheckConnectivity = ChromaManager.checkConnectivity,
            origGetMemCol         = StorageRouter.getMemoryCollection,
            origGetSumCol         = StorageRouter.getSummaryCollection,
            origGetTmpCol         = StorageRouter.getTemporalSummaryCollection;

        try {
            ChromaLifecycleService.getDatabaseStatus = () => ({running: true, pid: 1234, managed: false});
            ChromaManager.checkConnectivity          = async () => true;
            StorageRouter.getMemoryCollection        = async () => ({count: async () => 5});
            StorageRouter.getSummaryCollection       = async () => ({count: async () => 3});
            StorageRouter.getTemporalSummaryCollection = async () => ({count: async () => 1});
            HealthService.clearCache();
            HealthService.clearEmbeddingWriteCanaryProducer();

            // 1. Direct HealthService.healthcheck() without snapshot renders unknown (never resident).
            const baseHealth = await HealthService.healthcheck();
            expect(baseHealth.status).toBe('healthy');
            expect(baseHealth.providers.chat.residency.state).toBe('unknown');
            expect(baseHealth.providers.summary.residency.state).toBe('unknown');
            expect(baseHealth.providers.embedding.residency.state).toBe('unknown');

            // 2. Composed MC healthcheck with resident roles stays healthy.
            const liveChatModel  = AiConfig.modelProvider === 'ollama' ? AiConfig.ollama.model : AiConfig.openAiCompatible.model,
                  liveEmbedModel = AiConfig.embeddingProvider === 'ollama' ? AiConfig.ollama.embeddingModel : AiConfig.openAiCompatible.embeddingModel,
                  freshNow       = Date.now();

            const residentInspection = {
                ok          : true,
                status      : 'available',
                staleAfterMs: STALE_AFTER_MS,
                snapshot    : {
                    generatedAt  : freshNow,
                    services     : [],
                    roleResidency: {
                        chat: {
                            role                 : 'chat',
                            provider             : AiConfig.modelProvider,
                            model                : liveChatModel,
                            state                : 'resident',
                            contextLength        : AiConfig.localModels.chat.contextLimitTokens,
                            requiredContextLength: AiConfig.localModels.chat.contextLimitTokens,
                            observedAt           : freshNow
                        },
                        embedding: {
                            role                 : 'embedding',
                            provider             : AiConfig.embeddingProvider,
                            model                : liveEmbedModel,
                            state                : 'resident',
                            contextLength        : AiConfig.localModels.embedding.contextLimitTokens,
                            requiredContextLength: AiConfig.localModels.embedding.contextLimitTokens,
                            observedAt           : freshNow
                        }
                    }
                }
            };

            const healthyComposed = composeMemoryCoreHealthcheck({
                health              : baseHealth,
                memoryWalDrain      : {state: 'caught-up', pendingDrainDepth: 0, oldestPendingAgeMs: null, stallThresholdMs: 1},
                plane               : {id: 'test-plane', dataRoot: '/tmp/test-plane'},
                deploymentInspection: residentInspection,
                starvationNow       : freshNow
            });

            expect(healthyComposed.status).toBe('healthy');
            expect(healthyComposed.providers.chat.residency.state).toBe('resident');
            expect(healthyComposed.providers.embedding.residency.state).toBe('resident');

            // 3. Direct HealthService.healthcheck with mis-shaped role degrades caller copy without mutating cache.
            const misShapedInspection = {
                ...residentInspection,
                snapshot: {
                    ...residentInspection.snapshot,
                    roleResidency: {
                        ...residentInspection.snapshot.roleResidency,
                        embedding: {
                            role                 : 'embedding',
                            provider             : AiConfig.embeddingProvider,
                            model                : liveEmbedModel,
                            state                : 'mis-shaped',
                            contextLength        : 2048,
                            requiredContextLength: AiConfig.localModels.embedding.contextLimitTokens,
                            observedAt           : freshNow
                        }
                    }
                }
            };

            const degradedDirect = await HealthService.healthcheck({}, {deploymentInspection: misShapedInspection});
            expect(degradedDirect.status).toBe('degraded');
            expect(degradedDirect.providers.embedding.residency.state).toBe('mis-shaped');
            expect(degradedDirect.details.some(line => line.includes("Model role 'embedding'") && line.includes('mis-shaped'))).toBe(true);

            // Cache remains unmutated: a subsequent call without inspection returns healthy/unknown.
            const untouchedCached = await HealthService.healthcheck({freshObservability: false});
            expect(untouchedCached.status).toBe('healthy');
            expect(untouchedCached.providers.embedding.residency.state).toBe('unknown');

            // 4. Composed MC healthcheck with missing chat role degrades status and names chat.
            const missingChatInspection = {
                ...residentInspection,
                snapshot: {
                    ...residentInspection.snapshot,
                    roleResidency: {
                        ...residentInspection.snapshot.roleResidency,
                        chat: {
                            role                 : 'chat',
                            provider             : AiConfig.modelProvider,
                            model                : liveChatModel,
                            state                : 'missing',
                            contextLength        : null,
                            requiredContextLength: AiConfig.localModels.chat.contextLimitTokens,
                            observedAt           : freshNow
                        }
                    }
                }
            };

            const degradedComposed = composeMemoryCoreHealthcheck({
                health              : baseHealth,
                memoryWalDrain      : {state: 'caught-up', pendingDrainDepth: 0, oldestPendingAgeMs: null, stallThresholdMs: 1},
                plane               : {id: 'test-plane', dataRoot: '/tmp/test-plane'},
                deploymentInspection: missingChatInspection,
                starvationNow       : freshNow
            });

            expect(degradedComposed.status).toBe('degraded');
            expect(degradedComposed.providers.chat.residency.state).toBe('missing');
            expect(degradedComposed.providers.summary.residency.state).toBe('missing');
            expect(degradedComposed.details.some(line => line.includes("Model role 'chat'") && line.includes('missing'))).toBe(true);
        } finally {
            ChromaLifecycleService.getDatabaseStatus   = origGetDbStatus;
            ChromaManager.checkConnectivity            = origCheckConnectivity;
            StorageRouter.getMemoryCollection          = origGetMemCol;
            StorageRouter.getSummaryCollection         = origGetSumCol;
            StorageRouter.getTemporalSummaryCollection = origGetTmpCol;
            HealthService.clearCache();
        }
    });
});
