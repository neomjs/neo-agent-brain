import {setup} from '../../../setup.mjs';

const appName = 'AiResolveProviderClassTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}           from '@playwright/test';
import fs                       from 'node:fs';
import os                       from 'node:os';
import path                     from 'node:path';
import Neo                      from 'neo.mjs/src/Neo.mjs';
import * as core                from 'neo.mjs/src/core/_export.mjs';
import AiConfig                 from '../../../../../ai/config.template.mjs';
import BaseProvider             from '../../../../../ai/provider/Base.mjs';
import GeminiProvider           from '../../../../../ai/provider/Gemini.mjs';
import OllamaProvider           from '../../../../../ai/provider/Ollama.mjs';
import OpenAiCompatibleProvider from '../../../../../ai/provider/OpenAiCompatible.mjs';
import {buildChatModel}         from '../../../../../ai/provider/buildChatModel.mjs';
import {resolveProviderClass, resolveProviderConfig}
    from '../../../../../ai/provider/resolveProviderClass.mjs';
import {assertProviderAlias, formatSupportedAliases, isProviderAlias, PROVIDER_ALIASES}
    from '../../../../../ai/provider/providerAliases.mjs';

/**
 * @summary One alias vocabulary, consumed by both production surfaces.
 *
 * `Neo.ai.Agent` resolved aliases inline with `alias.toLowerCase() === 'ollama' ? OllamaProvider :
 * GeminiProvider` — a two-way test over a three-value set. The RED CONTROL reproduces that expression
 * so this file demonstrates a behaviour change rather than restating the new code, and the parity
 * block asserts the two surfaces share one accepted set instead of two copies that happen to agree.
 */
test.describe('provider alias vocabulary', () => {
    test('RED CONTROL: the replaced inline resolution routed openAiCompatible to Gemini', () => {
        const previous = alias => alias.toLowerCase() === 'ollama' ? OllamaProvider : GeminiProvider;

        expect(previous('ollama')).toBe(OllamaProvider);
        expect(previous('gemini')).toBe(GeminiProvider);
        expect(previous('openAiCompatible')).toBe(GeminiProvider);   // the defect

        expect(resolveProviderClass('openAiCompatible')).toBe(OpenAiCompatibleProvider);
    });

    test('resolves every supported alias to its own class', () => {
        expect(resolveProviderClass('gemini')).toBe(GeminiProvider);
        expect(resolveProviderClass('ollama')).toBe(OllamaProvider);
        expect(resolveProviderClass('openAiCompatible')).toBe(OpenAiCompatibleProvider);
    });

    test('every advertised alias maps to a distinct class, so the set cannot advertise what it cannot serve', () => {
        const classes = PROVIDER_ALIASES.map(alias => resolveProviderClass(alias));

        expect(PROVIDER_ALIASES.length).toBeGreaterThan(0);
        classes.forEach(cls => expect(typeof cls).toBe('function'));

        // Distinctness matters: the original defect was two aliases resolving to ONE class.
        expect(new Set(classes).size).toBe(PROVIDER_ALIASES.length);
    });

    /* ------------------------------------------------------------------ *
     * Cross-surface parity. Mutating EITHER consumer's accepted set
     * must redden here, which is what makes the vocabulary shared rather
     * than merely matching.
     * ------------------------------------------------------------------ */

    test('PARITY: both production surfaces accept exactly the canonical set', () => {
        for (const alias of PROVIDER_ALIASES) {
            expect(isProviderAlias(alias), `${alias} is canonical`).toBe(true);

            // `resolveProviderClass` accepts it...
            expect(() => resolveProviderClass(alias)).not.toThrow();

            // ...and `buildChatModel` gets past its alias gate for the same value. It is allowed to
            // fail LATER for provider-specific reasons (gemini without a key returns null); what must
            // not happen is a refusal naming an unsupported alias.
            let message = '';
            try {
                buildChatModel({modelProvider: alias})
            } catch (error) {
                message = error.message
            }
            expect(message, `${alias} must not be refused as unsupported`).not.toMatch(/unsupported modelProvider/);
        }
    });

    test('PARITY: both surfaces refuse the same unknown alias with the same set', () => {
        const bogus = 'anthropic';

        expect(() => resolveProviderClass(bogus)).toThrow(/unsupported modelProvider/);
        expect(() => buildChatModel({modelProvider: bogus})).toThrow(/unsupported modelProvider/);

        // Derived from one ordered set, so the two diagnostics quote the same list in the same order.
        const supported = formatSupportedAliases();

        for (const surface of [() => resolveProviderClass(bogus), () => buildChatModel({modelProvider: bogus})]) {
            let message = '';
            try { surface() } catch (error) { message = error.message }
            expect(message).toContain(supported);
        }
    });

    test('PARITY: the case boundary is the same on both surfaces', () => {
        // Canonical-only. `buildChatModel` always compared exactly; the Agent expression lower-cased.
        // One contract had to win and the wider consumer's did.
        expect(() => resolveProviderClass('Ollama')).toThrow(/unsupported modelProvider/);
        expect(() => buildChatModel({modelProvider: 'Ollama'})).toThrow(/unsupported modelProvider/);
        expect(isProviderAlias('Ollama')).toBe(false);
    });

    /* ------------------------------------------------------------------ *
     * Direct-class path validation (validated, not trusted).
     * ------------------------------------------------------------------ */

    test('a provider CLASS passes through, since Agent declares one as its default', () => {
        expect(resolveProviderClass(GeminiProvider)).toBe(GeminiProvider);
        expect(resolveProviderClass(OllamaProvider)).toBe(OllamaProvider);
        expect(resolveProviderClass(OpenAiCompatibleProvider)).toBe(OpenAiCompatibleProvider);
    });

    test('NEGATIVE CONTROLS: non-class values are refused here, not deferred into Neo.create', () => {
        // Each of these was previously returned unchanged, so the failure surfaced as a confusing
        // class-construction error instead of naming the argument the caller got wrong.
        for (const value of [42, true, {}, [], (x) => x, Symbol('nope')]) {
            expect(() => resolveProviderClass(value), String(typeof value))
                .toThrow(/expected a canonical alias|received/);
        }
    });

    test('a missing provider throws rather than passing undefined to Neo.create', () => {
        expect(() => resolveProviderClass(undefined)).toThrow(/expected a canonical alias/);
        expect(() => resolveProviderClass(null)).toThrow(/expected a canonical alias/);
    });

    test('a plain Neo-free subclass is refused, so isClass alone is not the test', () => {
        class NotAProvider {}

        expect(() => resolveProviderClass(NotAProvider)).toThrow(/received/);
    });

    /* ------------------------------------------------------------------ *
     * Observable freeze control. An earlier mutation arm modified
     * `GeminiProvider` rather than the map, leaked that property into the
     * shared unit worker, and stayed green with the freeze removed.
     * ------------------------------------------------------------------ */

    test('CONTROL: the shared alias set is frozen, observably and without teardown', () => {
        expect(Object.isFrozen(PROVIDER_ALIASES)).toBe(true);

        // Strict-mode ESM: mutating a frozen array THROWS. Removing `Object.freeze` makes these
        // silently succeed, which is what reddens the arm — nothing is mutated either way, so this
        // leaves no state behind for the next spec in the worker.
        expect(() => PROVIDER_ALIASES.push('bogus')).toThrow(TypeError);
        expect(() => { PROVIDER_ALIASES[0] = 'bogus' }).toThrow(TypeError);

        expect(PROVIDER_ALIASES).toEqual(['gemini', 'openAiCompatible', 'ollama']);
    });

    test('assertProviderAlias names the refusing surface, so a shared message stays attributable', () => {
        expect(() => assertProviderAlias('nope', 'buildChatModel')).toThrow(/^buildChatModel:/);
        expect(() => assertProviderAlias('nope', 'resolveProviderClass')).toThrow(/^resolveProviderClass:/);
    });
});

test.describe('resolveProviderConfig', () => {
    const createFixture = (options = {}) => ({
        modelName: 'gemini-fixture-model',
        ollama   : {
            embeddingModel: 'nomic-embed-fixture',
            host          : 'http://127.0.0.1:21434',
            keep_alive    : 'keepAlive' in options ? options.keepAlive : -1,
            model         : 'gemma4:26b-fixture'
        },
        openAiCompatible: {
            apiKey    : 'apiKey' in options ? options.apiKey : 'sk-inline-key',
            apiKeyFile: 'apiKeyFile' in options ? options.apiKeyFile : '',
            host      : 'http://127.0.0.1:28080',
            keep_alive: 'openAiKeep' in options ? options.openAiKeep : null,
            model     : 'google/gemma-4-26b-a4b-fixture'
        }
    });

    test('maps every canonical alias and provider class to its matching constructor config', () => {
        const fixture = createFixture();

        const expectedGemini = {modelName: 'gemini-fixture-model'};
        expect(resolveProviderConfig('gemini', fixture)).toEqual(expectedGemini);
        expect(resolveProviderConfig(GeminiProvider, fixture)).toEqual(expectedGemini);

        const expectedOllama = {
            embeddingModel: 'nomic-embed-fixture',
            host          : 'http://127.0.0.1:21434',
            keepAlive     : -1,
            modelName     : 'gemma4:26b-fixture'
        };
        expect(resolveProviderConfig('ollama', fixture)).toEqual(expectedOllama);
        expect(resolveProviderConfig(OllamaProvider, fixture)).toEqual(expectedOllama);

        const expectedOpenAi = {
            apiKey   : 'sk-inline-key',
            host     : 'http://127.0.0.1:28080',
            keepAlive: null,
            modelName: 'google/gemma-4-26b-a4b-fixture'
        };
        expect(resolveProviderConfig('openAiCompatible', fixture)).toEqual(expectedOpenAi);
        expect(resolveProviderConfig(OpenAiCompatibleProvider, fixture)).toEqual(expectedOpenAi);
    });

    test('resolves openAiCompatible apiKeyFile via readSecretCarrier and rejects conflicting carriers', () => {
        const tempDir    = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-provider-secret-')),
              secretPath = path.join(tempDir, 'api.key');

        try {
            fs.writeFileSync(secretPath, '  sk-from-file  \n', 'utf8');

            const fileFixture = createFixture({apiKey: '', apiKeyFile: secretPath});
            expect(resolveProviderConfig('openAiCompatible', fileFixture)).toEqual({
                apiKey   : 'sk-from-file',
                host     : 'http://127.0.0.1:28080',
                keepAlive: null,
                modelName: 'google/gemma-4-26b-a4b-fixture'
            });

            const conflictFixture = createFixture({apiKey: 'sk-inline', apiKeyFile: secretPath});
            expect(() => resolveProviderConfig('openAiCompatible', conflictFixture))
                .toThrow(/openAiCompatible\.apiKey.*openAiCompatible\.apiKeyFile/);
        } finally {
            fs.rmSync(tempDir, {force: true, recursive: true});
        }
    });

    test('omits keepAlive only when keep_alive is undefined', () => {
        const fixture = createFixture({keepAlive: undefined, openAiKeep: undefined});

        expect(resolveProviderConfig('ollama', fixture)).toEqual({
            embeddingModel: 'nomic-embed-fixture',
            host          : 'http://127.0.0.1:21434',
            modelName     : 'gemma4:26b-fixture'
        });
        expect(resolveProviderConfig('openAiCompatible', fixture)).toEqual({
            apiKey   : 'sk-inline-key',
            host     : 'http://127.0.0.1:28080',
            modelName: 'google/gemma-4-26b-a4b-fixture'
        });
    });

    test('reads live resolved leaves from canonical AiConfig when config argument is omitted', () => {
        expect(resolveProviderConfig('gemini')).toEqual({
            modelName: AiConfig.modelName
        });

        expect(resolveProviderConfig('ollama')).toEqual({
            embeddingModel: AiConfig.ollama.embeddingModel,
            host          : AiConfig.ollama.host,
            keepAlive     : AiConfig.ollama.keep_alive,
            modelName     : AiConfig.ollama.model
        });

        expect(resolveProviderConfig('openAiCompatible')).toMatchObject({
            host     : AiConfig.openAiCompatible.host,
            keepAlive: AiConfig.openAiCompatible.keep_alive,
            modelName: AiConfig.openAiCompatible.model
        });
    });

    test('supports provider subclasses and returns empty config for custom BaseProvider subclasses', () => {
        class CustomOllama extends OllamaProvider {
            static config = {className: 'Test.ai.provider.CustomOllama'}
        }
        Neo.setupClass(CustomOllama);

        class CustomBase extends BaseProvider {
            static config = {className: 'Test.ai.provider.CustomBase'}
        }
        Neo.setupClass(CustomBase);

        const fixture = createFixture();
        expect(resolveProviderConfig(CustomOllama, fixture)).toEqual(resolveProviderConfig('ollama', fixture));
        expect(resolveProviderConfig(CustomBase, fixture)).toEqual({});
    });

    test('rejects unknown, mis-cased, and non-provider selectors identically to resolveProviderClass', () => {
        for (const invalid of ['anthropic', 'Ollama', null, undefined, 42, {}]) {
            expect(() => resolveProviderConfig(invalid)).toThrow(/unsupported modelProvider|expected a canonical alias/);
        }
    });
});
