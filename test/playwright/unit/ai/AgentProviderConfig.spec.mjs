import {test, expect}           from '@playwright/test';
import Neo                      from 'neo.mjs/src/Neo.mjs';
import * as core                from 'neo.mjs/src/core/_export.mjs';
import Agent                    from '../../../../ai/Agent.mjs';
import AiConfig                 from '../../../../ai/config.template.mjs';
import BrowserProfile           from '../../../../ai/agent/profile/Browser.mjs';
import ContextAssembler         from '../../../../ai/context/Assembler.mjs';
import GeminiProvider           from '../../../../ai/provider/Gemini.mjs';
import LibrarianProfile         from '../../../../ai/agent/profile/Librarian.mjs';
import Loop                     from '../../../../ai/agent/Loop.mjs';
import OllamaProvider           from '../../../../ai/provider/Ollama.mjs';
import OpenAiCompatibleProvider from '../../../../ai/provider/OpenAiCompatible.mjs';
import QAProfile                from '../../../../ai/agent/profile/QA.mjs';
import {resolveProviderConfig}  from '../../../../ai/provider/resolveProviderClass.mjs';

/**
 * @summary Offline profile subclasses inherit each real profile's `modelProvider` and `providerConfig`
 * defaults while clearing `servers` so unit runs exercise real provider construction without spawning
 * MCP server subprocesses.
 */
class OfflineQAProfile extends QAProfile {
    static config = {
        className: 'Test.ai.AgentProviderConfig.OfflineQA',
        servers  : []
    }
}
Neo.setupClass(OfflineQAProfile);

class OfflineBrowserProfile extends BrowserProfile {
    static config = {
        className: 'Test.ai.AgentProviderConfig.OfflineBrowser',
        servers  : []
    }
}
Neo.setupClass(OfflineBrowserProfile);

class OfflineLibrarianProfile extends LibrarianProfile {
    static config = {
        className: 'Test.ai.AgentProviderConfig.OfflineLibrarian',
        servers  : []
    }
}
Neo.setupClass(OfflineLibrarianProfile);

class OfflineOpenAiProfile extends Agent {
    static config = {
        className    : 'Test.ai.AgentProviderConfig.OfflineOpenAi',
        modelProvider: 'openAiCompatible',
        servers      : [],
        systemPrompt : 'OpenAI-compatible test profile'
    }
}
Neo.setupClass(OfflineOpenAiProfile);

class ExplicitOverrideProfile extends QAProfile {
    static config = {
        className     : 'Test.ai.AgentProviderConfig.ExplicitOverride',
        providerConfig: {
            host     : 'http://127.0.0.1:24444',
            modelName: 'profile-override:7b'
        },
        servers: []
    }
}
Neo.setupClass(ExplicitOverrideProfile);

/**
 * @summary Runs `fn` with a temporary `GEMINI_API_KEY` when unset, restoring the exact original env state.
 * @param {Function} fn Async callback.
 * @returns {Promise<*>}
 */
async function withGeminiApiKey(fn) {
    const hadKey      = Object.prototype.hasOwnProperty.call(process.env, 'GEMINI_API_KEY'),
          originalKey = process.env.GEMINI_API_KEY;

    if (!originalKey) {
        process.env.GEMINI_API_KEY = 'test-gemini-key';
    }

    try {
        return await fn();
    } finally {
        if (hadKey) {
            process.env.GEMINI_API_KEY = originalKey;
        } else {
            delete process.env.GEMINI_API_KEY;
        }
    }
}

test.describe('Neo.ai.Agent providerConfig resolution and delegation', () => {
    let originalAssemblerInit,
        originalProcessEvent;

    test.beforeEach(() => {
        originalAssemblerInit = ContextAssembler.prototype.initAsync;
        originalProcessEvent  = Loop.prototype.processEvent;

        ContextAssembler.prototype.initAsync = async function() {
            await Neo.core.Base.prototype.initAsync.call(this);
        };

        Loop.prototype.processEvent = async function() {
            return 'stubbed-delegation-result';
        };
    });

    test.afterEach(() => {
        ContextAssembler.prototype.initAsync = originalAssemblerInit;
        Loop.prototype.processEvent          = originalProcessEvent;
    });

    test('initAsync resolves matching providerConfig for ollama when providerConfig is null', async () => {
        const agent = Neo.create(Agent, {
            modelProvider: 'ollama',
            servers      : []
        });

        try {
            await agent.ready();

            const {provider} = agent.loop;

            expect(provider instanceof OllamaProvider).toBe(true);
            expect(provider.host).toBe(AiConfig.ollama.host);
            expect(provider.modelName).toBe(AiConfig.ollama.model);
            expect(provider.embeddingModel).toBe(AiConfig.ollama.embeddingModel);
            expect(provider.keepAlive).toBe(AiConfig.ollama.keep_alive);
            expect(provider.preparePayload('ping', {}, false).model).toBe(AiConfig.ollama.model);
        } finally {
            await agent.disconnect();
            agent.destroy();
        }
    });

    test('initAsync resolves matching providerConfig for openAiCompatible when providerConfig is null', async () => {
        const agent = Neo.create(Agent, {
            modelProvider: 'openAiCompatible',
            servers      : []
        });

        try {
            await agent.ready();

            const {provider} = agent.loop;

            expect(provider instanceof OpenAiCompatibleProvider).toBe(true);
            expect(provider.host).toBe(AiConfig.openAiCompatible.host);
            expect(provider.modelName).toBe(AiConfig.openAiCompatible.model);
            expect(provider.keepAlive).toBe(AiConfig.openAiCompatible.keep_alive);
            expect(provider.preparePayload('ping', {}, false).model).toBe(AiConfig.openAiCompatible.model);
        } finally {
            await agent.disconnect();
            agent.destroy();
        }
    });

    test('initAsync resolves matching providerConfig for gemini when providerConfig is null', async () => {
        await withGeminiApiKey(async () => {
            const agent = Neo.create(Agent, {
                modelProvider: 'gemini',
                servers      : []
            });

            try {
                await agent.ready();

                const {provider} = agent.loop;

                expect(provider instanceof GeminiProvider).toBe(true);
                expect(provider.modelName).toBe(AiConfig.modelName);
            } finally {
                await agent.disconnect();
                agent.destroy();
            }
        });
    });

    test('initAsync preserves an explicit caller-passed providerConfig override', async () => {
        const customOverride = {
            embeddingModel: 'custom-embed',
            host          : 'http://127.0.0.1:25555',
            keepAlive     : '10m',
            modelName     : 'custom-ollama:14b'
        };

        const agent = Neo.create(Agent, {
            modelProvider : 'ollama',
            providerConfig: customOverride,
            servers       : []
        });

        try {
            await agent.ready();

            const {provider} = agent.loop;

            expect(provider instanceof OllamaProvider).toBe(true);
            expect(provider.host).toBe('http://127.0.0.1:25555');
            expect(provider.modelName).toBe('custom-ollama:14b');
            expect(provider.embeddingModel).toBe('custom-embed');
            expect(provider.keepAlive).toBe('10m');
            expect(agent.providerConfig).toEqual(customOverride);
            expect(customOverride.modelName).toBe('custom-ollama:14b');
        } finally {
            await agent.disconnect();
            agent.destroy();
        }
    });

    test('delegate() boots QA profile with OllamaProvider populated from AiConfig instead of empty config', async () => {
        const parent = Neo.create(Agent, {
            modelProvider: 'openAiCompatible',
            servers      : [],
            subAgents    : {
                qa: async () => OfflineQAProfile
            }
        });

        try {
            await parent.ready();

            const result  = await parent.delegate('qa', 'Write unit tests'),
                  qaAgent = parent.activeSubAgents.qa;

            expect(result).toBe('stubbed-delegation-result');
            expect(qaAgent instanceof QAProfile).toBe(true);
            expect(qaAgent.providerConfig).toEqual(resolveProviderConfig('ollama'));
            expect(qaAgent.loop.provider instanceof OllamaProvider).toBe(true);
            expect(qaAgent.loop.provider.host).toBe(AiConfig.ollama.host);
            expect(qaAgent.loop.provider.modelName).toBe(AiConfig.ollama.model);
            expect(qaAgent.loop.provider.embeddingModel).toBe(AiConfig.ollama.embeddingModel);
            expect(qaAgent.loop.provider.keepAlive).toBe(AiConfig.ollama.keep_alive);
            expect(qaAgent.loop.provider.preparePayload('ping', {}, false).model).toBe(AiConfig.ollama.model);
        } finally {
            await parent.activeSubAgents.qa?.disconnect();
            await parent.disconnect();
            parent.destroy();
        }
    });

    test('delegate() injects matching providerConfig for gemini and openAiCompatible profiles', async () => {
        await withGeminiApiKey(async () => {
            const parent = Neo.create(Agent, {
                modelProvider: 'openAiCompatible',
                servers      : [],
                subAgents    : {
                    browser  : async () => OfflineBrowserProfile,
                    librarian: async () => OfflineLibrarianProfile,
                    local    : async () => OfflineOpenAiProfile
                }
            });

            try {
                await parent.ready();

                await parent.delegate('browser', 'Inspect tree');
                await parent.delegate('librarian', 'Query graph');
                await parent.delegate('local', 'Run local inference');

                const {browser, librarian, local} = parent.activeSubAgents;

                expect(browser.providerConfig).toEqual(resolveProviderConfig('gemini'));
                expect(browser.loop.provider instanceof GeminiProvider).toBe(true);
                expect(browser.loop.provider.modelName).toBe(AiConfig.modelName);

                expect(librarian.providerConfig).toEqual(resolveProviderConfig('gemini'));
                expect(librarian.loop.provider instanceof GeminiProvider).toBe(true);
                expect(librarian.loop.provider.modelName).toBe(AiConfig.modelName);

                expect(local.providerConfig).toEqual(resolveProviderConfig('openAiCompatible'));
                expect(local.loop.provider instanceof OpenAiCompatibleProvider).toBe(true);
                expect(local.loop.provider.host).toBe(AiConfig.openAiCompatible.host);
                expect(local.loop.provider.modelName).toBe(AiConfig.openAiCompatible.model);
            } finally {
                for (const sub of Object.values(parent.activeSubAgents)) {
                    await sub.disconnect();
                }
                await parent.disconnect();
                parent.destroy();
            }
        });
    });

    test('delegate() preserves an explicit profile-declared providerConfig override', async () => {
        const parent = Neo.create(Agent, {
            modelProvider: 'openAiCompatible',
            servers      : [],
            subAgents    : {
                override: async () => ExplicitOverrideProfile
            }
        });

        try {
            await parent.ready();

            await parent.delegate('override', 'Run override check');

            const subAgent = parent.activeSubAgents.override;

            expect(subAgent.loop.provider instanceof OllamaProvider).toBe(true);
            expect(subAgent.loop.provider.host).toBe('http://127.0.0.1:24444');
            expect(subAgent.loop.provider.modelName).toBe('profile-override:7b');
        } finally {
            await parent.activeSubAgents.override?.disconnect();
            await parent.disconnect();
            parent.destroy();
        }
    });
});
