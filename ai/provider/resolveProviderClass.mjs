import AiConfig                 from '../config.mjs';
import Base                     from './Base.mjs';
import GeminiProvider           from './Gemini.mjs';
import OllamaProvider           from './Ollama.mjs';
import OpenAiCompatibleProvider from './OpenAiCompatible.mjs';
import {assertProviderAlias, formatSupportedAliases, PROVIDER_ALIASES}
    from './providerAliases.mjs';
import {readSecretCarrier}      from '../services/shared/secretCarrier.mjs';

/**
 * @summary Alias → provider CLASS and matching `AiConfig` constructor configuration, for callers
 * that instantiate providers directly rather than building a chat-model shim.
 *
 * {@link module:ai/provider/buildChatModel} owns alias → *built chat model* for consumers that want a
 * `{generateContent}` surface. `Neo.ai.Agent` cannot use it: it hands a provider INSTANCE to
 * `Neo.ai.agent.Loop`, which calls the provider's own methods.
 *
 * The alias *vocabulary* deliberately does not live here — {@link module:ai/provider/providerAliases}
 * owns it, import-free, so `buildChatModel` can share it without losing its lazy provider imports.
 * This module owns both the alias → class map and the alias → config builder map, derived from that
 * shared set so class selection and constructor configuration cannot drift apart.
 *
 * @module ai/provider/resolveProviderClass
 */

/**
 * @summary Alias → provider class, keyed by the shared canonical set.
 * @type {Object}
 */
const PROVIDER_CLASSES = Object.freeze({
    gemini          : GeminiProvider,
    ollama          : OllamaProvider,
    openAiCompatible: OpenAiCompatibleProvider
});

/**
 * @summary Alias → provider constructor config builder, keyed by the shared canonical set.
 * Reads live leaves from the provided `AiConfig` at call time without mutating or caching them.
 * @type {Object<String, Function>}
 */
const PROVIDER_CONFIG_BUILDERS = Object.freeze({
    gemini: config => ({
        modelName: config.modelName
    }),
    ollama: config => {
        const {embeddingModel, host, keep_alive, model} = config.ollama;

        return {
            embeddingModel,
            host,
            modelName: model,
            ...(keep_alive !== undefined ? {keepAlive: keep_alive} : {})
        }
    },
    openAiCompatible: config => {
        const {apiKey, apiKeyFile, host, keep_alive, model} = config.openAiCompatible;

        return {
            apiKey: readSecretCarrier({
                file     : apiKeyFile,
                fileName : 'openAiCompatible.apiKeyFile',
                value    : apiKey,
                valueName: 'openAiCompatible.apiKey'
            }),
            host,
            modelName: model,
            ...(keep_alive !== undefined ? {keepAlive: keep_alive} : {})
        }
    }
});

const unmappedClasses  = PROVIDER_ALIASES.filter(alias => !PROVIDER_CLASSES[alias]),
      unmappedBuilders = PROVIDER_ALIASES.filter(alias => !PROVIDER_CONFIG_BUILDERS[alias]);

if (unmappedClasses.length > 0 || unmappedBuilders.length > 0) {
    throw new Error(
        `resolveProviderClass: aliases advertised by providerAliases lack mappings ` +
        `(classes: ${unmappedClasses.join(', ') || 'none'}; configs: ${unmappedBuilders.join(', ') || 'none'}).`
    )
}

/**
 * @summary True for a Neo provider class — a `Neo.setupClass` result on {@link Neo.ai.provider.Base}'s
 *     constructor chain.
 *
 * Both halves are load-bearing. `isClass` alone admits any Neo class; the chain check alone admits a
 * plain subclass that never went through `setupClass` and therefore has no resolved config.
 *
 * **The chain is walked on the CONSTRUCTOR, not the prototype.** `value.prototype instanceof Base` is
 * the reflex and it is wrong here: measured, `GeminiProvider.prototype instanceof Base` is `false`
 * while `Object.getPrototypeOf(GeminiProvider) === Base` is `true`, because `Neo.setupClass` replaces
 * the prototype. Using the reflex form rejects every real provider — which is exactly what it did on
 * the first run of this guard.
 *
 * @param {*} value
 * @returns {Boolean}
 */
function isProviderClass(value) {
    return typeof value === 'function' && value.isClass === true && (value === Base || Base.isPrototypeOf(value))
}

/**
 * @summary Resolves a canonical alias to its provider class, or passes a provider class through.
 *
 * A class is accepted because `Neo.ai.Agent`'s `modelProvider` default is `GeminiProvider` itself
 * rather than `'gemini'`, so callers need no branch of their own. **The class path is validated, not
 * trusted**: it previously returned any truthy value unchanged, so a number, a boolean, a plain object
 * or a bare arrow function reached `Neo.create` and failed there instead of here — a diagnostic about
 * class construction rather than about the argument the caller actually got wrong.
 *
 * Aliases are matched **exactly**; see {@link module:ai/provider/providerAliases} for why the two
 * surfaces converged on case-sensitivity rather than the other way round.
 *
 * @param {String|Function} provider Canonical alias or a `Neo.ai.provider.Base` subclass.
 * @returns {Function} The provider class.
 * @throws {Error} When the alias is unsupported, or the non-string value is not a provider class —
 *     never a default, because selecting the wrong provider is not observable at the call site: a
 *     keyless Gemini returns `null` from its chat path rather than failing.
 */
export function resolveProviderClass(provider) {
    if (typeof provider !== 'string') {
        if (isProviderClass(provider)) {
            return provider
        }

        throw new Error(
            `resolveProviderClass: expected a canonical alias (${formatSupportedAliases()}) ` +
            `or a Neo.ai.provider.Base subclass, received ${describe(provider)}.`
        )
    }

    return PROVIDER_CLASSES[assertProviderAlias(provider, 'resolveProviderClass')]
}

/**
 * @summary Resolves the canonical alias for a validated provider selector, or `null` for custom
 * `Neo.ai.provider.Base` subclasses outside the canonical set.
 * @param {String|Function} provider Canonical alias or provider class.
 * @param {Function} providerClass Validated class returned by {@link resolveProviderClass}.
 * @returns {String|null}
 */
function resolveCanonicalAlias(provider, providerClass) {
    if (typeof provider === 'string') {
        return provider
    }

    return PROVIDER_ALIASES.find(alias => {
        const cls = PROVIDER_CLASSES[alias];
        return cls === providerClass || cls.isPrototypeOf(providerClass)
    }) || null
}

/**
 * @summary Resolves the constructor configuration matching `provider` from `AiConfig`.
 *
 * Pairs every canonical alias or built-in `Neo.ai.provider.Base` subclass with its exact
 * constructor options sourced from the live `AiConfig` leaves, so callers never pair a chosen
 * provider class with `{}` or a mismatched config block. Custom `Base` subclasses outside the
 * canonical set resolve to `{}`.
 *
 * @param {String|Function} provider Canonical alias or a `Neo.ai.provider.Base` subclass.
 * @param {Object} [config=AiConfig] Resolved Tier-1 `AiConfig` (injectable for pure unit tests).
 * @returns {Object} Provider constructor configuration.
 * @throws {Error} When `provider` is neither a canonical alias nor a `Neo.ai.provider.Base` subclass.
 */
export function resolveProviderConfig(provider, config = AiConfig) {
    const providerClass = resolveProviderClass(provider),
          alias         = resolveCanonicalAlias(provider, providerClass);

    if (!alias) {
        return {}
    }

    return PROVIDER_CONFIG_BUILDERS[alias](config)
}

/**
 * @summary Names a rejected value for the diagnostic without leaking its contents into a log.
 * @param {*} value
 * @returns {String}
 */
function describe(value) {
    if (value === null)              return 'null';
    if (typeof value === 'function') return 'a function that is not a Neo provider class';
    return typeof value
}
