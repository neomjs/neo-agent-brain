/**
 * @module ai/services/graph/providerDispatch
 * @summary Graph-generation provider dispatch plus pure model-identity, role-config,
 * discovery-cache, CLI/HTTP validation, retry/admission, LMS store, and diagnostic helpers.
 */
import {execFile}                        from 'child_process';
import fs                                from 'node:fs';
import os                                from 'os';
import path                              from 'path';
import aiConfig                          from '../../mcp/server/memory-core/config.mjs';
import {createLazyLogger}                from '../../mcp/server/shared/logger.mjs';
import Ollama                            from '../../provider/Ollama.mjs';
import OpenAiCompatible                  from '../../provider/OpenAiCompatible.mjs';
import {writeFileAtomicSync}             from '../shared/atomicFileWrite.mjs';
import {observeUnqueuedProviderActivity} from '../shared/providerActivityLedger.mjs';

const logger = createLazyLogger(() => import('../../mcp/server/memory-core/logger.mjs').then(mod => mod.default));

export const GRAPH_MODEL_PROVIDERS = Object.freeze(['ollama', 'openAiCompatible']);

/**
 * @summary Returns unique truthy values while preserving first-seen order.
 * @param {Iterable<*>} values Candidate values.
 * @returns {Array<*>}
 */
export function uniqueDefined(values) {
    return [...new Set([...values].filter(Boolean))];
}

/**
 * @summary True when an OBSERVED model id satisfies a REQUIRED one. Directional, and Ollama-only.
 *
 * Ollama canonicalises stored models to `name:tag` and reports an untagged pull as `name:latest`.
 * Our config carries the untagged name — `NEO_OLLAMA_EMBEDDING_MODEL=qwen3-embedding` is valid Ollama
 * and what every deployment uses — so an exact comparison reports a **resident** model as missing,
 * permanently: warming it produces the same `:latest` id that already failed to match.
 *
 * That false negative is not cosmetic. It reaches an actuator — `missingModels` becomes
 * `missing-required-model`, which `ContainerHealthDiagnosisService` classes as recoverable and answers
 * with `warmProvider`. The requirement can never be satisfied, so the warm has no exit.
 *
 * **Three bounds, each of which a laxer rule would break:**
 *
 * 1. **Directional.** Only an UNTAGGED requirement accepts a `:latest` observation. A requirement
 *    written `x:latest` is a pin and stays exact — equivalence must not erase which side owns the
 *    requirement, or a config pin silently becomes a suggestion.
 * 2. **Ollama-only.** LM Studio ids carry no implicit tag (`google/gemma-4-26b-a4b` is the whole id),
 *    so folding tags there would accept a model the deployment does not serve.
 * 3. **`:latest` only.** `qwen3-embedding:8b` and `qwen3-embedding:4b` are different models with
 *    different vector dimensions. Collapsing arbitrary tags would let a plane embed against the wrong
 *    model and corrupt a corpus — far worse than the loop this fixes.
 *
 * @param {*} required Configured model id (owns the requirement).
 * @param {*} observed Model id reported by the provider.
 * @param {String} provider Provider key; only `'ollama'` carries the implicit-tag semantics.
 * @returns {Boolean}
 */
export function satisfiesRequiredModelId(required, observed, provider) {
    if (typeof required !== 'string' || typeof observed !== 'string' || !required) {
        return false;
    }

    if (required === observed) {
        return true;
    }

    return provider === 'ollama' && !required.includes(':') && observed === `${required}:latest`;
}

/**
 * @summary The `openAiCompatible` lane's form of {@link satisfiesRequiredModelId}: it tolerates
 * Ollama's implicit `:latest`, because on this lane Ollama cannot be ruled out.
 *
 * The lane is defined by a wire protocol rather than by a runtime, so a call site here never learns
 * which provider answered. It does not have to: `aiConfig.openAiCompatible.host` defaults to
 * `http://127.0.0.1:11434` — byte-identical to `aiConfig.ollama.host` — and the lane's own config
 * JSDoc names "Ollama's OpenAI-compatible surface" among what it covers. So the shipped default IS
 * Ollama, and an exact compare refuses a model that is loaded and serving: Ollama reports an
 * untagged pull as `name:latest`, `/v1/models` returns ids verbatim, and `qwen3-embedding` therefore
 * never equals the `qwen3-embedding:latest` it is looking at. The same mechanism was measured on a
 * real plane once already, on the ollama lane; this is it arriving on a second one.
 *
 * **The `'ollama'` argument selects the RULE, and is not a claim about who answered.** The rule is
 * the right one regardless: it is directional and tag-only, so it accepts a more specific observed
 * id for an untagged requirement and never the reverse — a requirement that names a tag still gets
 * an exact compare.
 *
 * Delegating rather than restating the predicate is deliberate. The sibling `redactCredentials`
 * module exists because five private copies of one rule drifted; a second copy of the implicit-tag
 * rule would start that story here, and the copy that drifts is always the one nobody is looking at.
 *
 * @param {*} required Configured model id (owns the requirement).
 * @param {*} observed Model id reported by the endpoint.
 * @returns {Boolean}
 */
export function satisfiesRequiredModelIdOnOpenAiCompatibleLane(required, observed) {
    return satisfiesRequiredModelId(required, observed, 'ollama');
}

/**
 * @summary Resolves which REQUIRED id (if any) an observed id satisfies — the keyed-lookup form of
 * `satisfiesRequiredModelId`, for maps whose keys are configured ids.
 *
 * Needed wherever a requirement is looked up BY the observed id: a `Map` keyed on the configured
 * `qwen3-embedding` misses an observed `qwen3-embedding:latest`, and a missed context requirement is
 * a requirement not enforced — a low-context alias would pass the very check meant to reject it.
 *
 * @param {*} observed Model id reported by the provider.
 * @param {Iterable<String>} requiredIds Configured ids.
 * @param {String} provider
 * @returns {String|null} The satisfied required id, or null.
 */
export function resolveRequiredModelId(observed, requiredIds, provider) {
    for (const required of requiredIds) {
        if (satisfiesRequiredModelId(required, observed, provider)) {
            return required;
        }
    }

    return null;
}

/**
 * @summary Resolves the OpenAI-compatible host used by one REM graph-provider option.
 * @param {Object} [config=aiConfig]
 * @returns {String|undefined}
 */
export function getOpenAiCompatibleHost(config = aiConfig) {
    return config.openAiCompatible?.host;
}

/**
 * @summary Summarizes observed vs required model residency under one provider's model-id matching rule.
 *
 * Keeps required-available, extra, and missing derived from the same predicate so a payload can
 * never contradict itself (e.g. reporting an Ollama `:latest` alias as both extra and missing).
 *
 * THE production seam (`probeProviderParallelModelCapacity` feeds `DeploymentStateBridgeService`,
 * whose residency verdict licenses `warmProvider`): comparing exact ids here — while provider
 * helpers canonicalise — would leave the actuator driven by a permanent false negative with green
 * helper tests over it.
 *
 * @param {Object} options
 * @param {String[]} options.requiredModels Unique configured model ids.
 * @param {String[]} options.availableModelIds Unique observed model ids.
 * @param {String} options.provider Provider key (`'ollama'` or `'openAiCompatible'`).
 * @param {Number} options.requireParallelModels Configured parallel-model threshold.
 * @returns {{missingModels: String[], extraModels: String[], observedCount: Number, observedRequiredCount: Number, requiredResidentModels: Number}}
 */
export function summarizeModelResidency({requiredModels, availableModelIds, provider, requireParallelModels}) {
    const satisfiedBy = id => resolveRequiredModelId(id, requiredModels, provider);

    return {
        missingModels         : requiredModels.filter(required =>
            !availableModelIds.some(observed => satisfiesRequiredModelId(required, observed, provider))),
        extraModels           : availableModelIds.filter(id => !satisfiedBy(id)),
        observedCount         : availableModelIds.length,
        observedRequiredCount : availableModelIds.filter(satisfiedBy).length,
        requiredResidentModels: Math.min(requireParallelModels, requiredModels.length)
    };
}

/**
 * @summary Builds a `{[modelId]: maxFiniteNumber}` map from `[modelId, value]` pairs.
 *
 * Same-model chat+embedding edge: when both roles share a model id (operator points chat +
 * embedding at the same identifier), keeps the LARGER cap so the role with the bigger envelope or
 * slot demand is not silently reduced by the smaller role's threshold.
 *
 * @param {Array<[String|undefined, *]>} entries Candidate `[modelId, value]` pairs.
 * @returns {Object}
 */
export function buildRoleMaxMap(entries) {
    const map = {};

    for (const [modelId, value] of entries) {
        if (!modelId || !Neo.isNumber(value)) {
            continue;
        }
        if (map[modelId] === undefined || value > map[modelId]) {
            map[modelId] = value;
        }
    }

    return map;
}

/**
 * @summary Identifies provider selectors that route through an OpenAI-compatible HTTP surface.
 * @param {String} provider
 * @returns {Boolean}
 */
export function isOpenAiCompatibleProvider(provider) {
    return provider === 'openAiCompatible'
}

/**
 * @summary Resolves the provider selector used by Dream/Sandman graph-generation lanes.
 *
 * Graph extraction is not the same provider axis as generic Memory Core summarization:
 * summary/chat paths may still use Gemini, while graph-generation dispatch deliberately
 * supports only native Ollama or an OpenAI-compatible local/provider endpoint.
 * Configuration is the single source of truth; this helper returns the configured
 * graph provider verbatim instead of synthesizing hidden defaults from other axes.
 *
 * @param {Object} config aiConfig-shaped object.
 * @returns {String|undefined} Configured `graphProvider`; explicit invalid values are
 *     returned so {@link buildGraphProvider} can fail loudly.
 */
export function resolveGraphModelProvider(config = {}) {
    return config.graphProvider;
}

/**
 * @summary Returns true when `provider` is supported by graph-generation dispatch.
 * @param {String} provider
 * @returns {Boolean}
 */
export function isGraphModelProviderSupported(provider) {
    return GRAPH_MODEL_PROVIDERS.includes(provider);
}

/**
 * @summary Resolves a chat-capable provider for graph-generation callsites
 * based on the graph-generation provider selector.
 *
 * Graph-generation services (`SemanticGraphExtractor`, `GoldenPathSynthesizer`,
 * `TopologyInferenceEngine`) all need a `provider.generate(prompt)`-shaped
 * client. This helper is the single dispatch seam so a deployment configured
 * for native Ollama actually routes graph work through native Ollama, not
 * the OpenAI-compatible substitute.
 *
 * Pure function with injectable provider factories; tests verify selector
 * behavior without touching real endpoints. Mirrors `SessionService.buildChatModel`
 * in shape and contract.
 *
 * @param {Object} options
 * @param {String} options.modelProvider One of `'ollama'`, `'openAiCompatible'`.
 *     Unknown values throw explicitly (no silent fallback to a different family).
 * @param {Object} [options.ollamaConfig] `{host, model, embeddingModel, keep_alive}` config block.
 * @param {Object} [options.openAiCompatibleConfig] `{host, model, apiKey, keep_alive, ...}` config block.
 * @param {Function} [options.ollamaProviderFactory] Test seam — defaults to `Neo.create(Ollama, cfg)`.
 * @param {Function} [options.openAiCompatibleProviderFactory] Test seam — defaults to `Neo.create(OpenAiCompatible, cfg)`.
 * @param {Object} [options.providerActivityRecorder] Best-effort bounded provider telemetry sink.
 * @param {String} [options.providerActivityService='unknown'] Stable service owner.
 * @returns {{generate: Function}} Provider instance with `generate(prompt, options)` method.
 *     Both native Ollama and OpenAI-compatible providers expose this shape.
 * @throws {Error} For unsupported `modelProvider` values.
 */
export function buildGraphProvider({
    modelProvider,
    ollamaConfig,
    openAiCompatibleConfig,
    ollamaProviderFactory          = (cfg) => Neo.create(Ollama, cfg),
    openAiCompatibleProviderFactory = (cfg) => Neo.create(OpenAiCompatible, cfg),
    providerActivityRecorder,
    providerActivityService = 'unknown'
}) {
    let provider, model;

    switch (modelProvider) {
        case 'ollama': {
            const ollamaProviderConfig = {
                modelName     : ollamaConfig?.model,
                host          : ollamaConfig?.host,
                embeddingModel: ollamaConfig?.embeddingModel || null
            };
            if (ollamaConfig?.keep_alive !== undefined) {
                ollamaProviderConfig.keepAlive = ollamaConfig.keep_alive;
            }
            provider = ollamaProviderFactory(ollamaProviderConfig);
            model    = ollamaConfig?.model;
            break;
        }

        case 'openAiCompatible': {
            const openAiCompatibleProviderConfig = {
                modelName: openAiCompatibleConfig?.model,
                host     : openAiCompatibleConfig?.host,
                apiKey   : openAiCompatibleConfig?.apiKey || ''
            };
            if (openAiCompatibleConfig?.keep_alive !== undefined) {
                openAiCompatibleProviderConfig.keepAlive = openAiCompatibleConfig.keep_alive;
            }
            provider = openAiCompatibleProviderFactory(openAiCompatibleProviderConfig);
            model    = openAiCompatibleConfig?.model;
            break;
        }

        default:
            throw new Error(
                `buildGraphProvider: unsupported modelProvider '${modelProvider}'. ` +
                `Expected one of: 'ollama', 'openAiCompatible'.`
            );
    }

    if (!providerActivityRecorder) return provider;

    return {
        generate(prompt, options = {}) {
            const {
                operationStage = 'unknown',
                priority       = 'batch',
                ...providerOptions
            } = options;

            return observeUnqueuedProviderActivity({
                recorder: providerActivityRecorder,
                activity: {
                    model,
                    operationStage,
                    priority,
                    provider: modelProvider,
                    role    : 'chat',
                    service : providerActivityService
                },
                task: () => provider.generate(prompt, providerOptions)
            });
        }
    };
}

/**
 * @summary Selects active configured provider roles matching one provider family.
 * @param {Object} options
 * @param {Object} options.config aiConfig-shaped provider config.
 * @param {Function} options.matchesProvider Predicate over a configured provider key.
 * @param {String} [options.chatModel] Chat-role model identifier.
 * @param {String} [options.embeddingModel] Embedding-role model identifier.
 * @param {Boolean} [options.includeLimits=false] Attach `localModels` context limits (and parallel caps when `includeParallel` is true).
 * @param {Boolean} [options.includeParallel=false] Include `localModels.{chat,embedding}.parallel`.
 * @param {Boolean} [options.includeEmptyChat=false] Retain matched chat roles when `chatModel` is unset.
 * @param {String[]} [options.roleOrder=['modelProvider', 'graphProvider', 'embeddingProvider']] Output role order.
 * @param {Boolean} [options.compact=false] Return `{providerRole, role, model}` entries only.
 * @returns {Object[]}
 */
function selectProviderRoles({
    config,
    matchesProvider,
    chatModel,
    embeddingModel,
    includeLimits    = false,
    includeParallel  = false,
    includeEmptyChat = false,
    roleOrder        = ['modelProvider', 'graphProvider', 'embeddingProvider'],
    compact          = false
}) {
    const byRole = includeLimits ? {
        chat     : {contextLength: config.localModels.chat.contextLimitTokens, parallel: config.localModels.chat.parallel},
        embedding: {contextLength: config.localModels.embedding.contextLimitTokens, parallel: config.localModels.embedding.parallel}
    } : null;

    return roleOrder.flatMap(providerRole => {
        const provider = config[providerRole];

        if (!matchesProvider(provider)) return [];

        const role  = providerRole === 'embeddingProvider' ? 'embedding' : 'chat',
              model = role === 'embedding' ? embeddingModel : chatModel;

        if (!model && !(includeEmptyChat && role === 'chat')) return [];

        const limits = byRole?.[role];

        return [compact ? {providerRole, role, model} : {
            provider,
            providerRole,
            role,
            model,
            contextLength: limits?.contextLength,
            ...(includeParallel && limits?.parallel !== undefined ? {parallel: limits.parallel} : {})
        }];
    });
}

/**
 * @summary Selects active OpenAI-compatible provider roles with optional local-model limit metadata.
 * @param {Object} config aiConfig-shaped provider config.
 * @param {Boolean} [includeLimits=false] Include `localModels` context and parallel caps.
 * @returns {Object[]}
 * @private
 */
function selectOpenAiCompatibleRoles(config, includeLimits = false) {
    return selectProviderRoles({
        config,
        matchesProvider: isOpenAiCompatibleProvider,
        chatModel      : config.openAiCompatible.model,
        embeddingModel : config.openAiCompatible.embeddingModel,
        includeLimits,
        includeParallel: includeLimits
    });
}

/**
 * @summary Builds the per-model `--context-length` override map for `ensureLmsModelsLoaded`.
 *
 * Composes the resolved chat + embedding model identifiers with their respective
 * role-keyed context-length thresholds into the `{[modelId]: tokens}` shape the
 * helper's `contextLengths` parameter consumes. Callers (Orchestrator boot path)
 * resolve the four inputs from their own config substrate and pass them in —
 * keeps this helper module decoupled from any specific config-shape source.
 *
 * Skips entries when the model id is missing OR the context-length is not a
 * finite number, so partially-configured deployments produce a partial map
 * rather than corrupted entries.
 *
 * @param {Object} options
 * @param {String} [options.chatModel] Chat model identifier (e.g. `aiConfig.openAiCompatible.model`).
 * @param {String} [options.embeddingModel] Embedding model identifier.
 * @param {Number} [options.chatContextLength] Chat-role context window in tokens.
 * @param {Number} [options.embeddingContextLength] Embedding-role context window in tokens.
 * @returns {Object} Map keyed by model id with finite-number context-length values.
 */
export function buildLmsContextLengthsMap({chatModel, embeddingModel, chatContextLength, embeddingContextLength} = {}) {
    return buildRoleMaxMap([
        [chatModel, chatContextLength],
        [embeddingModel, embeddingContextLength]
    ]);
}

/**
 * @summary Builds the LM Studio preload set from configured provider-role selectors.
 *
 * The state-provider config chooses which provider serves each role. The OpenAI-compatible
 * model defaults remain populated even when a role is routed to Gemini or native Ollama, so
 * this helper must never infer activity from non-null model leaves. It only includes roles
 * whose selector explicitly targets the OpenAI-compatible surface that LM Studio serves.
 *
 * Role ownership:
 * - `modelProvider`: session-summary chat role.
 * - `graphProvider`: REM graph-generation chat role.
 * - `embeddingProvider`: vector embedding role.
 *
 * @param {Object} [config=aiConfig] aiConfig-shaped provider config.
 * @returns {{models: String[], contextLengths: Object, parallels: Object}} Role-aware LMS preload config.
 */
export function buildLmsPreloadConfig(config = aiConfig) {
    const roles = selectOpenAiCompatibleRoles(config, true);

    // `--parallel` is a per-model request-slot count (each slot = an independent KV cache = a RAM
    // multiplier), distinct from `requireParallelModels` (how many DISTINCT models stay co-resident).
    // Keyed by model id so each selected role carries one additive-load option and shape expectation.
    // When an operator points chat + embedding at one LM Studio id, keep the larger requested slot count.
    return {
        models        : uniqueDefined(roles.map(role => role.model)),
        contextLengths: buildRoleMaxMap(roles.map(role => [role.model, role.contextLength])),
        parallels     : buildRoleMaxMap(roles.map(role => [role.model, role.parallel]))
    };
}

/**
 * @summary Maps active OpenAI-compatible LM Studio model ids to their owning logical role key.
 *
 * Used by the wrong-resident self-heal (`ensureLmsModelsLoaded`) so per-role replacement failure
 * counters track the role (`'chat'`, `'embedding'`, or `'chat+embedding'` when shared) across
 * model-id reconfigurations and daemon restarts.
 *
 * @param {Object} [config=aiConfig] aiConfig-shaped provider config.
 * @returns {Object} Map of `{[modelId]: 'chat'|'embedding'|'chat+embedding'}`.
 */
export function buildLmsRoleByModelMap(config = aiConfig) {
    const roleByModel = {};

    for (const {model, role} of selectOpenAiCompatibleRoles(config)) {
        roleByModel[model] = !roleByModel[model] || roleByModel[model] === role ? role : 'chat+embedding';
    }

    return roleByModel;
}

/**
 * @summary Builds the native Ollama readiness set from provider-role selectors.
 *
 * Non-null Ollama model leaves are deployment configuration, not proof that the
 * native Ollama provider owns a role. This mirrors {@link buildLmsPreloadConfig}:
 * only explicit provider selectors participate, preserving operator choice when
 * chat, graph, or embedding is routed to another provider family.
 *
 * @param {Object} [config=aiConfig] aiConfig-shaped provider config.
 * @returns {{provider: String, host: String, keepAlive: *, requireParallelModels: Number, model: String, embeddingModel: String, roles: Object[], models: String[], contextLengths: Object}}
 */
export function buildOllamaReadinessConfig(config = aiConfig) {
    const ollamaConfig   = config.ollama,
          chatModel      = ollamaConfig.model,
          embeddingModel = ollamaConfig.embeddingModel,
          roles          = selectProviderRoles({
              config,
              matchesProvider: provider => provider === 'ollama',
              chatModel,
              embeddingModel,
              includeLimits  : true
          }),
          dedupedRoles   = roles.filter((role, index, all) =>
              all.findIndex(item => item.role === role.role && item.model === role.model) === index
          );

    return {
        provider             : 'ollama',
        host                 : ollamaConfig.host,
        keepAlive            : ollamaConfig.keep_alive,
        requireParallelModels: ollamaConfig.requireParallelModels,
        model                : chatModel,
        embeddingModel,
        roles                : dedupedRoles,
        models               : uniqueDefined(dedupedRoles.map(role => role.model)),
        contextLengths       : buildRoleMaxMap(dedupedRoles.map(role => [role.model, role.contextLength]))
    };
}

/**
 * @summary Builds the provider readiness target for the resolved REM graph provider.
 * @param {Object} [config=aiConfig]
 * @returns {Object}
 */
export function getGraphProviderReadinessTarget(config = aiConfig) {
    const provider  = resolveGraphModelProvider(config),
          supported = isGraphModelProviderSupported(provider);

    if (!supported) {
        return {provider, supported, endpoint: null, host: null, model: null, embeddingModel: null, roles: [], url: null};
    }

    const isOllama       = provider === 'ollama',
          providerConfig = isOllama ? config.ollama : config.openAiCompatible,
          host           = isOllama ? config.ollama?.host : getOpenAiCompatibleHost(config),
          endpoint       = isOllama ? '/api/tags' : '/v1/models',
          model          = providerConfig?.model,
          embeddingModel = config.embeddingProvider === provider ? providerConfig?.embeddingModel : null,
          roles          = selectProviderRoles({
              config,
              matchesProvider : value => value === provider,
              chatModel       : model,
              embeddingModel,
              includeEmptyChat: true,
              roleOrder       : ['graphProvider', 'modelProvider', 'embeddingProvider'],
              compact         : true
          }),
          url            = host ? `${host.replace(/\/+$/, '')}${endpoint}` : null;

    return {provider, supported, endpoint, host, model, embeddingModel, roles, url};
}

/**
 * @summary Builds the configured chat / embedding model set for capacity probes.
 * @param {Object} target Provider readiness target.
 * @returns {String[]}
 */
export function getRequiredProviderModels(target) {
    return uniqueDefined(Array.isArray(target?.roles)
        ? target.roles.map(role => role?.model)
        : [target?.model, target?.embeddingModel]);
}

/**
 * @summary Creates the operator-facing warning for insufficient parallel model residency.
 * @param {Object} options
 * @returns {String}
 */
export function createParallelModelCapacityWarning({
    provider,
    model,
    embeddingModel,
    requiredModels,
    availableModels,
    missingModels,
    extraModels = [],
    observedCount,
    observedRequiredCount,
    requireParallelModels
}) {
    const formatList       = items => items.length ? items.join(', ') : 'none',
          requiredObserved = Neo.isNumber(observedRequiredCount) ? observedRequiredCount : observedCount,
          base             = `[provider/${provider}] expected ${requireParallelModels}+ required models loaded ` +
              `(chat=${model || 'unset'}, embedding=${embeddingModel || 'unset'}); observed ${requiredObserved} required / ${observedCount} total loaded ` +
              `(available=${formatList(availableModels)}, required=${formatList(requiredModels)}, missing=${formatList(missingModels)}, extra=${formatList(extraModels)}); ` +
              'model swap penalty likely;';

    if (provider === 'ollama' && missingModels.length) {
        return `${base} pull missing configured model(s): ${missingModels.map(item => `ollama pull ${item}`).join(' && ')}.`;
    }

    return provider === 'ollama'
        ? `${base} set OLLAMA_MAX_LOADED_MODELS=${requireParallelModels} in the Ollama server environment.`
        : `${base} raise the OpenAI-compatible server loaded-model cap to ${requireParallelModels} and pre-load the required model set.`;
}

/**
 * @summary Adapts a residency summary envelope into {@link createParallelModelCapacityWarning}.
 * @param {Object} options
 * @param {Object} options.target Provider target fields (`{provider, model, embeddingModel}`).
 * @param {String[]} options.requiredModels Unique configured model identifiers.
 * @param {String[]} options.availableModels Unique observed model identifiers.
 * @param {Object} options.residency Output from {@link summarizeModelResidency}.
 * @returns {String}
 */
export function buildResidencyCapacityWarning({target, requiredModels, availableModels, residency}) {
    return createParallelModelCapacityWarning({
        ...target,
        requiredModels,
        availableModels,
        ...residency,
        requireParallelModels: residency.requiredResidentModels
    });
}

const PROVIDER_FAILURE_DIAGNOSTIC_TEMPLATES = Object.freeze({
    UNSUPPORTED_GRAPH_PROVIDER: Object.freeze({
        event  : 'runSandman.unsupported_graph_provider',
        message: d => `\n❌ Unsupported Sandman graph provider '${d.graphProvider}'. Expected one of: 'ollama', 'openAiCompatible'.`,
        logTag : () => '[runSandman] unsupported graph provider'
    }),
    PROVIDER_MODEL_RESIDENCY_DEGRADED: Object.freeze({
        event  : 'runSandman.provider_model_residency_degraded',
        message: d => `\n❌ ${d.provider} provider model residency degraded on ${d.host}. ${d.nextAction}`,
        logTag : d => `[runSandman] ${d.provider} provider model residency degraded`
    }),
    PROVIDER_READINESS_TIMEOUT: Object.freeze({
        event  : 'runSandman.provider_readiness_timeout',
        message: d => `\n❌ ${d.provider} provider is not running on ${d.host}${d.endpoint || ''}. Please start the configured provider manually.`,
        logTag : d => `[runSandman] ${d.provider} provider readiness timeout`
    })
});

/**
 * @summary Resolves the failure-diagnostic template for one readiness reason, defaulting to timeout.
 * @param {String} reason Failure diagnostic reason key.
 * @returns {Object}
 * @private
 */
function getProviderFailureTemplate(reason) {
    return PROVIDER_FAILURE_DIAGNOSTIC_TEMPLATES[reason] || PROVIDER_FAILURE_DIAGNOSTIC_TEMPLATES.PROVIDER_READINESS_TIMEOUT;
}

/**
 * @summary Builds the durable provider-timeout breadcrumb for REM-cycle callers.
 *
 * Field values flow from `config` and `waitResult` verbatim. Missing inputs
 * surface as `undefined` on the returned envelope (fail-loud); consumers MUST
 * tolerate undefined rather than relying on substitution.
 *
 * @param {Object} options
 * @param {Object} [options.config=aiConfig] Provider-source config (aiConfig-shaped).
 * @param {Object} [options.waitResult] Result envelope from `waitForProvider`; omit when emitting on the unsupported-provider path.
 * @param {Object} [options.lifecycleStatus] Consumer-sourced lifecycle snapshot; surfaces verbatim on the envelope.
 * @param {String} [options.reason='PROVIDER_READINESS_TIMEOUT'] One of `'PROVIDER_READINESS_TIMEOUT'`, `'UNSUPPORTED_GRAPH_PROVIDER'`, `'PROVIDER_MODEL_RESIDENCY_DEGRADED'`.
 * @param {Object} [options.capacity] Optional parallel-model capacity probe envelope.
 * @returns {Object}
 */
export function createProviderFailureDiagnostic({
    config = aiConfig,
    waitResult,
    lifecycleStatus,
    reason = 'PROVIDER_READINESS_TIMEOUT',
    capacity
} = {}) {
    const {roles: _roles, ...target} = getGraphProviderReadinessTarget(config),
          template                   = getProviderFailureTemplate(reason),
          providerLabel              = target.provider === 'openAiCompatible' ? 'OpenAI-compatible / MLX' : target.provider;

    return {
        event          : template.event,
        reason,
        ...target,
        graphProvider: target.provider,
        modelProvider: config.modelProvider,
        attempts     : waitResult?.attempts,
        elapsedMs    : waitResult?.elapsedMs,
        timeoutMs    : waitResult?.timeoutMs,
        capacity,
        lifecycleStatus,
        nextAction   : reason === 'PROVIDER_MODEL_RESIDENCY_DEGRADED' && capacity?.warning
            ? capacity.warning
            : target.supported
                ? `Start the configured ${providerLabel} provider, then rerun npm run ai:run-sandman.`
                : "Set NEO_GRAPH_PROVIDER to 'openAiCompatible' or 'ollama', then rerun npm run ai:run-sandman."
    };
}

/**
 * @summary Records provider-readiness failure through terminal output and durable MC logging.
 * @param {Object} diagnostic
 * @param {Object} [sinks]
 * @param {Object} [sinks.log=logger]
 * @param {Function} [sinks.stderr=console.error]
 * @returns {Promise<Object>}
 */
export async function recordProviderReadinessFailure(diagnostic, {log = logger, stderr = console.error} = {}) {
    const template = getProviderFailureTemplate(diagnostic.reason),
          message  = template.message(diagnostic);

    stderr(message);
    log.error(template.logTag(diagnostic), diagnostic);

    if (typeof log.flush === 'function') {
        await log.flush();
    }

    return {message, diagnostic};
}

export const
    PROVIDER_DISCOVERY_FORCE   = 'force',
    PROVIDER_DISCOVERY_ROUTINE = 'routine';

const
    providerDiscoveryCache             = new Map(),
    providerDiscoveryForceInflight     = new Map(),
    LMS_LOAD_FAILURE_MESSAGE_MAX_CHARS = 1000,
    LMS_CONTEXT_LENGTH_KEYS            = ['contextLength', 'context_length', 'context', 'contextWindow', 'context_window', 'n_ctx', 'num_ctx'],
    LMS_PARALLEL_KEYS                  = ['parallel', 'parallelism', 'slots', 'numParallel', 'num_parallel'],
    LMS_PASSTHROUGH_KEYS               = ['type', 'modelKey', 'format', 'displayName', 'publisher', 'path', 'indexedModelIdentifier', 'architecture', 'ttlMs', 'status', 'queued', 'lastUsedTime', 'sizeBytes'],
    /**
     * Default LM Studio CLI bin directory. `lms bootstrap` installs the CLI here; an interactive shell
     * has it on PATH, but a daemon / MCP-server launch env often does not — so a bare `execFile('lms', …)`
     * ENOENTs and false-negatives the provider as unavailable while it is actually healthy (blocking
     * KB + Memory Core embedding ops).
     * @type {String}
     */
    LMS_DEFAULT_BIN_DIR                = path.join(os.homedir(), '.lmstudio', 'bin');

/**
 * @summary Resolves after the specified millisecond delay.
 * @param {Number} ms Delay duration in milliseconds.
 * @returns {Promise<void>}
 */
export function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * @summary Extracts a human-readable error message from an Error or arbitrary thrown value.
 * @param {*} error Error or thrown value.
 * @returns {String}
 */
export function formatErrorMessage(error) {
    return error?.message || String(error);
}

/**
 * @summary Throws a TypeError when a required precondition does not hold.
 * @param {*} condition Truthy precondition.
 * @param {String} message Fail-loud TypeError message.
 * @returns {void}
 */
export function assertRequired(condition, message) {
    if (!condition) throw new TypeError(message);
}

/**
 * @summary Throws a TypeError when `value` is not a finite positive number.
 * @param {*} value Candidate numeric value.
 * @param {String} message Fail-loud TypeError message.
 * @returns {void}
 */
export function assertPositiveNumber(value, message) {
    assertRequired(Number.isFinite(value) && value > 0, message);
}

/**
 * @summary Validates required config/endpoint/model and timeout or retry-timing preconditions.
 * @param {String} caller Exported function name for fail-loud TypeError messages.
 * @param {Object} checks Present keys opt into validation (`config`, `host`, `model`, `attempts`/`delayMs`/`timeoutMs`, `positiveTimeout`, `suffix`).
 * @returns {void}
 */
export function assertCallTiming(caller, checks) {
    const suffix = checks.suffix || '';

    if (Object.hasOwn(checks, 'config')) assertRequired(checks.config && typeof checks.config === 'object', `${caller}: config is required`);
    if (Object.hasOwn(checks, 'host'))   assertRequired(checks.host, `${caller}: host is required`);
    if (Object.hasOwn(checks, 'model'))  assertRequired(checks.model, `${caller}: model is required`);

    if (Object.hasOwn(checks, 'attempts')) {
        assertRequired(
            typeof checks.attempts === 'number' && typeof checks.delayMs === 'number' && typeof checks.timeoutMs === 'number',
            `${caller}: attempts, delayMs, and timeoutMs are required${suffix}`
        );
    } else if (checks.positiveTimeout) {
        assertPositiveNumber(checks.timeoutMs, `${caller}: timeoutMs must be a positive number`);
    } else {
        assertRequired(typeof checks.timeoutMs === 'number', `${caller}: timeoutMs is required${suffix}`);
    }
}

/**
 * @summary Builds freshness/TTL discovery options, omitting `cacheTtlMs` unless freshness is `routine`.
 * @param {String} freshness Discovery freshness mode (`'force'` or `'routine'`).
 * @param {Number} [cacheTtlMs] Routine cache TTL in milliseconds.
 * @returns {{freshness: String, cacheTtlMs: Number|undefined}}
 */
export function buildDiscoveryFreshnessOptions(freshness, cacheTtlMs) {
    return {
        freshness,
        cacheTtlMs: freshness === PROVIDER_DISCOVERY_ROUTINE ? cacheTtlMs : undefined
    };
}

/**
 * @summary Builds execFile options for the `lms` CLI with its bin dir guaranteed on PATH.
 *
 * Augmenting PATH here makes the `lms` readiness probe (`fetchLmsLoadedModels`) robust to the launch
 * env, fixing `spawn lms ENOENT` false-negatives. Idempotent — never duplicates an already-present bin
 * dir. The caller's extra options are preserved, INCLUDING a caller-supplied `extra.env` (merged, not
 * clobbered). Probe and additive-load children share this one PATH policy so readiness cannot discover
 * the CLI successfully and then fail to resolve it for the subsequent load.
 *
 * @param {Object} [extra={}] Extra execFile options (e.g. `{timeout}`, `{env}`) merged into the result.
 * @returns {Object} execFile options carrying an augmented `PATH` env (caller `extra.env` preserved).
 */
export function lmsExecOptions(extra = {}) {
    // Merge the caller's env (if any) over process.env, then derive + augment PATH from THAT merged env,
    // so a caller-supplied `extra.env` (and its own PATH) is preserved rather than clobbered.
    const baseEnv = {...process.env, ...(extra.env || {})},
          sep     = process.platform === 'win32' ? ';' : ':',
          curr    = baseEnv.PATH || '',
          PATH    = curr.split(sep).includes(LMS_DEFAULT_BIN_DIR)
              ? curr
              : (curr ? `${curr}${sep}${LMS_DEFAULT_BIN_DIR}` : LMS_DEFAULT_BIN_DIR);

    return {...extra, env: {...baseEnv, PATH}};
}

/**
 * @summary Clears provider-discovery caches for deterministic tests and explicit diagnostics.
 * @returns {void}
 */
export function clearProviderDiscoveryProbeCache() {
    providerDiscoveryCache.clear();
    providerDiscoveryForceInflight.clear();
}

/**
 * @summary Validates the requested provider-discovery freshness contract.
 * @param {Object} options
 * @param {String} options.freshness Either `force` or `routine`.
 * @param {Number} [options.cacheTtlMs] Routine-cache freshness window.
 * @param {String} options.caller Caller name for fail-loud errors.
 * @returns {void}
 */
export function assertProviderDiscoveryFreshness({freshness, cacheTtlMs, caller}) {
    if (![PROVIDER_DISCOVERY_FORCE, PROVIDER_DISCOVERY_ROUTINE].includes(freshness)) {
        throw new TypeError(`${caller}: freshness must be '${PROVIDER_DISCOVERY_FORCE}' or '${PROVIDER_DISCOVERY_ROUTINE}'`);
    }
    if (freshness === PROVIDER_DISCOVERY_ROUTINE && (!Neo.isNumber(cacheTtlMs) || cacheTtlMs < 0)) {
        throw new TypeError(`${caller}: cacheTtlMs must be a non-negative number for routine provider discovery`);
    }
}

/**
 * @summary Runs one provider-discovery probe with routine TTL caching or force-fresh coalescing.
 * @param {Object} options
 * @param {String} options.key Stable probe identity.
 * @param {String} options.freshness Either `force` or `routine`.
 * @param {Number} [options.cacheTtlMs] Routine-cache freshness window.
 * @param {String} options.caller Caller name for fail-loud errors.
 * @param {Function} options.runProbe Probe executor.
 * @returns {Promise<*>}
 */
export async function runProviderDiscoveryProbe({
    key,
    freshness = PROVIDER_DISCOVERY_FORCE,
    cacheTtlMs,
    caller,
    runProbe
}) {
    assertProviderDiscoveryFreshness({freshness, cacheTtlMs, caller});

    if (freshness === PROVIDER_DISCOVERY_ROUTINE) {
        const cached = providerDiscoveryCache.get(key);

        if (cached?.promise) return cached.promise;
        if (cached && Date.now() <= cached.expiresAt) return cached.value;

        const promise = Promise.resolve()
            .then(runProbe)
            .then(value => {
                providerDiscoveryCache.set(key, {value, expiresAt: Date.now() + cacheTtlMs});
                return value;
            })
            .catch(error => {
                if (providerDiscoveryCache.get(key)?.promise === promise) providerDiscoveryCache.delete(key);
                throw error;
            });

        providerDiscoveryCache.set(key, {promise});
        return promise;
    }

    const forceKey = `${PROVIDER_DISCOVERY_FORCE}:${key}`;
    if (providerDiscoveryForceInflight.has(forceKey)) return providerDiscoveryForceInflight.get(forceKey);

    const promise = Promise.resolve()
        .then(runProbe)
        .finally(() => providerDiscoveryForceInflight.delete(forceKey));

    providerDiscoveryForceInflight.set(forceKey, promise);
    return promise;
}

/**
 * @summary Extracts model identifiers from an OpenAI-compatible `/v1/models` payload.
 *
 * LM Studio, MLX, vLLM, and llama.cpp-compatible servers all expose the OpenAI
 * `data: [{id}]` shape for this endpoint. The extra `model` / `name` fallbacks
 * keep the readiness probe tolerant of local-server variants without changing the
 * public contract.
 *
 * @param {Object} payload Parsed `/v1/models` response.
 * @returns {String[]}
 */
export function getOpenAiCompatibleModelIds(payload) {
    return Array.isArray(payload?.data)
        ? payload.data.map(item => item?.id || item?.model || item?.name).filter(Boolean)
        : [];
}

/**
 * @summary Formats a non-OK fetch response's status and optional truncated body text.
 * @param {Response} response Fetch response object.
 * @param {Number} [maxBodyChars] Optional maximum body characters to include.
 * @returns {Promise<String>}
 */
export async function formatHttpErrorStatus(response, maxBodyChars) {
    const text = typeof response.text === 'function' ? await response.text() : '',
          body = maxBodyChars ? text.slice(0, maxBodyChars) : text;

    return `HTTP ${response.status}${body ? ` - ${body}` : ''}`;
}

/**
 * @summary Validates a fetch Response's HTTP status and parses its JSON body.
 * @param {Response} response Fetch response object.
 * @param {Object} options
 * @param {String} options.failureLabel Error message prefix when `!response.ok`.
 * @param {Boolean} [options.attachStatus=false] Attach HTTP `status` onto the thrown Error.
 * @param {Boolean} [options.optionalJson=false] Return `null` on empty/invalid JSON while propagating `text()` rejections.
 * @returns {Promise<*>}
 */
export async function readValidatedHttpJson(response, {failureLabel, attachStatus = false, optionalJson = false}) {
    if (!response.ok) {
        const error = new Error(`${failureLabel}: ${await formatHttpErrorStatus(response)}`);

        if (attachStatus) error.status = response.status;
        throw error;
    }

    if (!optionalJson) return response.json();

    const hasText = typeof response.text === 'function',
          text    = hasText ? await response.text() : null;

    try {
        if (hasText) return text.trim() ? JSON.parse(text) : null;
        return typeof response.json === 'function' ? await response.json() : null;
    } catch {
        return null;
    }
}

/**
 * @summary Clones a map of named residency tracking arrays, optionally projecting each item.
 * @param {Object<String, Array>} lists Named tracking arrays.
 * @param {Function} [mapItem=item => item] Per-element projection function.
 * @returns {Object<String, Array>}
 */
export function cloneResidencyLists(lists, mapItem = item => item) {
    return Object.fromEntries(Object.entries(lists).map(([key, items]) => [key, items.map(mapItem)]));
}

/**
 * @summary Extracts optional child-process settlement metadata (`code`, `signal`, `killed`) from an error.
 * @param {*} error Error or failure value.
 * @returns {Object}
 */
export function extractCliErrorMetadata(error) {
    if (!error || typeof error !== 'object') return {};

    return {
        ...(error.code === undefined ? {} : {code: error.code}),
        ...(error.signal === undefined ? {} : {signal: error.signal}),
        ...(error.killed === undefined ? {} : {killed: error.killed === true})
    };
}

/**
 * @summary Normalizes an LMS CLI error or message into a bounded, home-redacted diagnostic string.
 * @param {*} error Error or message value.
 * @param {Object} [options]
 * @param {String} [options.fallback='unknown LM Studio load failure'] Fallback text when empty.
 * @param {Boolean} [options.redactImperatives=false] Scrub `lms load`/`lms unload`/`operator action` phrasing.
 * @returns {String}
 */
export function sanitizeLmsFailureMessage(error, {
    fallback          = 'unknown LM Studio load failure',
    redactImperatives = false
} = {}) {
    let text = String(error?.message || error || fallback).replaceAll(os.homedir(), '~');

    if (redactImperatives) {
        text = text
            .replace(/\blms\s+(unload|load)\b/gi, 'LM Studio $1')
            .replace(/\boperator action\b/gi, 'automated heal');
    }

    return text.replace(/\s+/g, ' ').trim().slice(0, LMS_LOAD_FAILURE_MESSAGE_MAX_CHARS);
}

/**
 * @summary Wraps an LMS CLI child failure without discarding settlement metadata.
 * @param {String} operation Human-readable CLI operation.
 * @param {Error} cause Raw execFile error.
 * @param {String} [stderr] Captured standard error.
 * @returns {Error}
 */
export function createLmsCliError(operation, cause, stderr = '') {
    const details = [
        formatErrorMessage(cause),
        ...(cause?.killed !== undefined ? [`killed=${cause.killed === true}`] : []),
        ...(cause?.signal ? [`signal=${cause.signal}`] : []),
        ...(stderr ? [`stderr=${stderr.trim()}`] : [])
    ];

    return Object.assign(new Error(`${operation} failed: ${details.join('; ')}`, {cause}), {
        code  : cause?.code,
        killed: cause?.killed === true,
        signal: cause?.signal
    });
}

/**
 * @summary Executes an `lms` CLI subcommand with bounded timeout, SIGKILL settlement, and optional abort support.
 * @param {Object} options
 * @param {String[]} options.args CLI arguments passed to `lms`.
 * @param {String} options.operation Diagnostic label for failure wrapping.
 * @param {Number} options.timeoutMs Bounded child lifetime in milliseconds.
 * @param {Function} [options.execFileFn=execFile] Child-process seam for tests.
 * @param {AbortSignal} [options.signal] Optional caller-owned abort signal.
 * @param {String} [options.abortMessage] Optional fallback error message when aborted without an Error reason.
 * @returns {Promise<{stdout: String, stderr: String}>}
 */
export function execLmsCli({args, operation, timeoutMs, execFileFn = execFile, signal, abortMessage}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            return reject(signal.reason instanceof Error ? signal.reason : Object.assign(
                new Error(abortMessage || `${operation} aborted`),
                {name: 'AbortError', code: 'ABORT_ERR'}
            ));
        }

        execFileFn('lms', args, lmsExecOptions({
            timeout   : timeoutMs,
            killSignal: 'SIGKILL',
            ...(signal ? {signal} : {})
        }), (error, stdout = '', stderr = '') => {
            if (!error) return resolve({stdout, stderr});

            const isCallerAbort = signal?.aborted && (
                error === signal.reason ||
                error?.cause === signal.reason ||
                error?.name === 'AbortError' ||
                error?.code === 'ABORT_ERR'
            );

            reject(isCallerAbort
                ? (signal.reason instanceof Error ? signal.reason : error)
                : createLmsCliError(operation, error, stderr));
        });
    });
}

/**
 * @summary Runs a bounded 1-based verification poll until `step(attempt)` returns `{done: true, value}`.
 * @param {Object} options
 * @param {Number} options.attempts Maximum poll attempts.
 * @param {Number} options.delayMs Delay in milliseconds between attempts.
 * @param {Function} options.step Async verification step.
 * @returns {Promise<Object>}
 */
export async function pollUntilReady({attempts, delayMs, step}) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
        const outcome = await step(attempt);

        if (outcome?.done) return outcome;
        if (attempt < attempts) await sleep(delayMs);
    }

    return {done: false};
}

/**
 * @summary Retries an async probe up to `attempts` times with a fixed `delayMs` pause between failures.
 * @param {Object} options
 * @param {Number} options.attempts Maximum attempt count.
 * @param {Number} options.delayMs Delay in milliseconds between failed attempts.
 * @param {String} options.failurePrefix Error prefix when all attempts fail.
 * @param {Function} options.run Async probe body.
 * @returns {Promise<{attempt: Number, value: *}>}
 */
export async function retryProbe({attempts, delayMs, failurePrefix, run}) {
    let lastError;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            return {attempt, value: await run(attempt)};
        } catch (error) {
            lastError = error;
            if (attempt < attempts) await sleep(delayMs);
        }
    }

    throw new Error(`${failurePrefix}: ${formatErrorMessage(lastError)}`);
}

/**
 * @summary Refuses a privileged provider mutation when the live recovery-authority oracle is no longer held.
 * @param {Function|null} isAuthorityHeld Optional authority oracle; non-functions pass without refusal.
 * @param {String} message Fail-loud error message.
 * @returns {void}
 */
export function assertRuntimeAuthorityHeld(isAuthorityHeld, message) {
    if (typeof isAuthorityHeld === 'function' && isAuthorityHeld() !== true) {
        throw Object.assign(new Error(message), {reason: 'runtime-authority-lost'});
    }
}

/**
 * @summary Refuses a provider mutation when live demand admission has closed, attaching partial/uncertain disposition evidence.
 * @param {Object} options
 * @param {Function|null} options.isAuthorityHeld Optional live recovery-authority oracle.
 * @param {Function|null} options.isEffectStillAdmitted Optional demand-admission oracle.
 * @param {String} options.actionLabel Human-readable action description for refusal messages.
 * @param {String} options.provider Provider key (`'openAiCompatible'` or `'ollama'`).
 * @param {Number} options.priorEffectCount Confirmed provider effects already applied in this pass.
 * @param {Number} options.priorFailureCount Failed attempts already recorded in this pass.
 * @param {*} options.refusedModel Refused model id or role envelope.
 * @param {Function} options.buildResidencyFields Lazy factory for provider-specific residency lists.
 * @returns {void}
 */
export function assertRuntimeEffectAdmitted({
    isAuthorityHeld,
    isEffectStillAdmitted,
    actionLabel,
    provider,
    priorEffectCount,
    priorFailureCount,
    refusedModel,
    buildResidencyFields
}) {
    assertRuntimeAuthorityHeld(isAuthorityHeld, `Authority moved before ${actionLabel}; refusing.`);
    if (typeof isEffectStillAdmitted !== 'function' || isEffectStillAdmitted() === true) return;

    const priorProviderEffect   = priorEffectCount > 0,
          priorAttemptUncertain = !priorProviderEffect && priorFailureCount > 0,
          error                 = new Error(`Provider demand changed before ${actionLabel}; refusing.`);

    error.reason = priorProviderEffect
        ? 'runtime-effect-partially-applied'
        : priorAttemptUncertain
            ? 'runtime-effect-disposition-uncertain'
            : 'runtime-effect-not-admitted';

    if (priorProviderEffect || priorAttemptUncertain) {
        error.effectDisposition = priorProviderEffect ? 'partial' : 'uncertain';
        error.providerResidency = {
            action   : 'warm-provider',
            provider,
            ready    : false,
            admission: priorProviderEffect ? 'refused-after-partial' : 'refused-after-uncertain-attempt',
            refusedModel,
            ...buildResidencyFields()
        };
    }

    throw error;
}

/**
 * @summary Returns true when an error represents a runtime authority or effect-admission refusal.
 * @param {*} error Thrown error.
 * @param {Object} [options]
 * @param {Boolean} [options.includeAuthority=true] Whether `runtime-authority-*` reasons count as admission terminals.
 * @returns {Boolean}
 */
export function isRuntimeAdmissionError(error, {includeAuthority = true} = {}) {
    const reason = error?.reason;

    return typeof reason === 'string' &&
        (reason.startsWith('runtime-effect-') || (includeAuthority && reason.startsWith('runtime-authority-')));
}

/**
 * @summary Converts CLI/API numeric fields into finite numbers when possible.
 * @param {*} value Candidate numeric value.
 * @returns {Number|undefined}
 * @private
 */
function toFiniteNumber(value) {
    if (Neo.isNumber(value)) return value;
    if (typeof value !== 'string' || value.trim() === '') return undefined;

    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * @summary Recognizes LM Studio's identifier-collision refusal.
 *
 * `lms load` refuses with `A model with identifier <id> already exists.` when an instance under
 * that identifier is already resident. `loadLmsModel()` rejects every CLI failure uniformly, so
 * without this predicate the collision is indistinguishable from a real load failure — the ensure
 * verify stays unsatisfied and the supervisor retries forever (once measured: twelve cycles in six minutes).
 *
 * **A collision is not a failure.** It reports that the desired end state may already hold, which
 * is a question about the resident instance's *shape*, not about the load. Callers answer it by
 * re-probing and classifying rather than by retrying the load.
 *
 * Matched case-insensitively against the composed message because `createLmsCliError()` folds
 * stderr into it; matching the identifier is deliberately avoided, since the id is caller-supplied
 * and a substring match on it would admit unrelated failures that happen to quote the model name.
 *
 * @param {Error|Object} error Rejection from `loadLmsModel()` or an injected loader.
 * @returns {Boolean}
 */
export function isLmsIdentifierCollision(error) {
    return /model with identifier .* already exists/i.test(String(error?.message || ''));
}

/**
 * @summary Reads the first finite numeric value from a row using tolerant field aliases.
 * @param {Object} row Parsed LM Studio `lms ps --json` row.
 * @param {String[]} keys Candidate field names.
 * @param {Object} [options]
 * @param {Boolean} [options.strict=false] Reject invalid, non-positive, or conflicting alias values.
 * @param {String} [options.fieldName='numeric metadata'] Diagnostic field label.
 * @returns {Number|undefined}
 * @private
 */
function readNumericField(row, keys, {strict = false, fieldName = 'numeric metadata'} = {}) {
    const observed = [];

    for (const key of keys) {
        if (!Object.hasOwn(row || {}, key) || row[key] == null || row[key] === '') continue;

        const value = toFiniteNumber(row[key]);

        if (value === undefined || (strict && (!Number.isInteger(value) || value <= 0))) {
            assertRequired(!strict, `lms ps --json returned invalid ${fieldName}`);
            continue;
        }

        observed.push(value);
    }

    assertRequired(!(strict && new Set(observed).size > 1), `lms ps --json returned conflicting ${fieldName}`);
    return observed[0];
}

/**
 * @summary Classifies one configured model from a trustworthy `lms ps` snapshot.
 *
 * `missing` is positive non-residency evidence and permits an additive load. `unknown` is never
 * mutation authority. LM Studio legitimately reports `parallel:null` for embedding residents, so
 * an unobservable parallel remains readiness-compatible while numeric mismatches stay report-only.
 * A resident of the right shape that hangs in its prompt is a mismatch too, and says for how long in `stalledMs`.
 *
 * @param {Object} options
 * @param {Object[]} options.loadedModels Normalized loaded-model rows.
 * @param {String} options.model Exact configured LM Studio identifier.
 * @param {Object} [options.contextLengths] Required context map.
 * @param {Object} [options.parallels] Required parallel map.
 * @param {Object|null} [options.stallClock=null] See {@link createLmsStallClock}.
 * @returns {Object} Classified observation.
 */
export function classifyLmsLoadedModelObservation({
    loadedModels,
    model,
    contextLengths = {},
    parallels      = {},
    stallClock     = null
}) {
    const exactRows = (Array.isArray(loadedModels) ? loadedModels : []).filter(item => item?.id === model);

    if (exactRows.length === 0) {
        stallClock?.forget(model);
        return {status: 'missing', model}
    }
    if (exactRows.length !== 1) return {status: 'unknown', model, reason: 'conflicting-exact-rows'};

    const observed         = exactRows[0],
          requiredContext  = contextLengths?.[model],
          requiredParallel = parallels?.[model],
          hasContextGate   = Neo.isNumber(requiredContext),
          hasParallelGate  = Neo.isNumber(requiredParallel);

    if (hasContextGate && !Neo.isNumber(observed.contextLength)) {
        return {status: 'unknown', model, observed, reason: 'context-metadata-unknown'};
    }

    const contextGap  = hasContextGate && observed.contextLength < requiredContext,
          parallelGap = hasParallelGate && Neo.isNumber(observed.parallel) && observed.parallel !== requiredParallel,
          stalledMs   = stallClock?.observe(observed) || undefined;

    if (contextGap || parallelGap || stalledMs) {
        return {
            status               : 'mismatch',
            model,
            observed,
            contextLength        : observed.contextLength,
            requiredContextLength: hasContextGate ? requiredContext : undefined,
            parallel             : observed.parallel,
            requiredParallel     : hasParallelGate ? requiredParallel : undefined,
            stalledMs
        };
    }

    return {status: 'sufficient', model, observed};
}

/**
 * @summary Extracts loaded LM Studio model metadata from `lms ps --json`.
 *
 * LM Studio CLI output has evolved across versions, so this normalizer accepts
 * common array/object envelopes and field aliases while preserving only the
 * readiness facts Neo needs: model id, loaded context length, parallel slots and what the model does right now.
 *
 * @param {Object[]|Object} payload Parsed JSON payload from `lms ps --json`.
 * @param {Object} [options]
 * @param {Boolean} [options.strict=false] Reject invalid envelopes, rows, and duplicate exact ids.
 * @returns {Object[]}
 */
export function getLmsLoadedModels(payload, {strict = false} = {}) {
    const rows = [payload, payload?.models, payload?.data, payload?.loadedModels].find(Array.isArray) ?? null;

    if (!rows) {
        assertRequired(!strict, 'lms ps --json returned an invalid loaded-model envelope');
        return [];
    }

    const models = [],
          seen   = new Set();

    for (const row of rows) {
        const identifiers = ['id', 'identifier', 'model', 'name']
                  .filter(key => Object.hasOwn(row || {}, key) && row[key] != null && row[key] !== '')
                  .map(key => row[key]),
              id          = identifiers[0] || (!strict ? row?.path || row?.modelKey : undefined);

        assertRequired(
            !strict || (identifiers.every(value => typeof value === 'string' && value.trim() !== '') && new Set(identifiers).size <= 1),
            'lms ps --json returned conflicting or invalid loaded-model identifiers'
        );
        if (!id || (strict && (typeof id !== 'string' || id.trim() === ''))) {
            assertRequired(!strict, 'lms ps --json returned a loaded-model row without an identifier');
            continue;
        }
        if (seen.has(id)) {
            assertRequired(!strict, `lms ps --json returned conflicting rows for '${id}'`);
            continue;
        }

        seen.add(id);
        const model = {
            id,
            contextLength: readNumericField(row, LMS_CONTEXT_LENGTH_KEYS, {strict, fieldName: `context metadata for '${id}'`}),
            parallel     : readNumericField(row, LMS_PARALLEL_KEYS, {strict, fieldName: `parallel metadata for '${id}'`})
        };

        for (const key of LMS_PASSTHROUGH_KEYS) {
            if (row?.[key] !== undefined) model[key] = row[key];
        }

        models.push(model);
    }

    return models;
}

/**
 * @summary Normalizes Ollama running-model entries (strings or `/api/ps` objects) into deduplicated `{id, contextLength}` rows.
 * @param {Array<String|Object>} items Raw model ids or `/api/ps` model entries.
 * @param {Object} [options]
 * @param {Boolean} [options.preferId=false] Prefer `.id` over `.name`/`.model` and accept bare strings.
 * @returns {Object[]}
 */
export function normalizeOllamaModelRows(items, {preferId = false} = {}) {
    if (!Array.isArray(items)) return [];

    const map = new Map();

    for (const item of items) {
        if (preferId && typeof item === 'string') {
            if (item) map.set(item, {id: item, contextLength: undefined});
            continue;
        }

        const id = preferId ? (item?.id || item?.name || item?.model) : (item?.name || item?.model || item?.id);
        if (!id || (!preferId && map.has(id))) continue;

        const contextLength = preferId && Neo.isNumber(item.contextLength)
            ? item.contextLength
            : (Neo.isNumber(item?.context_length) ? item.context_length : undefined);

        map.set(id, {id, contextLength});
    }

    return [...map.values()];
}

/**
 * @summary Extracts currently loaded model identifiers from an Ollama `/api/ps` payload.
 *
 * Native Ollama exposes currently resident models as `models: [{name, model}]`.
 * `id` is accepted as a tolerance seam for compatible local-server variants, but
 * the returned list still represents observed residency, not a config default.
 *
 * @param {Object} payload Parsed `/api/ps` response.
 * @returns {String[]}
 */
export function getOllamaRunningModelIds(payload) {
    return getOllamaRunningModels(payload).map(item => item.id);
}

/**
 * @summary Extracts resident native Ollama model metadata from `/api/ps`.
 *
 * Ollama reports the loaded context as `context_length` per running model. The
 * readiness layer preserves it so a model that is merely resident at the default
 * 4K-ish context window cannot satisfy Neo's configured local-model context cap.
 *
 * @param {Object} payload Parsed `/api/ps` response.
 * @returns {Object[]}
 */
export function getOllamaRunningModels(payload) {
    return normalizeOllamaModelRows(payload?.models);
}

/**
 * @summary Extracts the selected LM Studio runtime rows from `lms runtime ls` output.
 *
 * The CLI exposes no JSON mode, so these rows are deliberately opaque evidence rather than a parsed
 * runtime schema. Whitespace is normalized to keep the fingerprint stable while the full selected
 * row remains operator-readable. An empty array means the vendor surface was readable but did not
 * expose a selected runtime.
 *
 * @param {String} output Human-readable `lms runtime ls` output.
 * @returns {String[]} Selected runtime rows, sorted for stable fingerprinting.
 */
export function getLmsSelectedRuntimeRows(output) {
    assertRequired(Neo.isString(output), 'getLmsSelectedRuntimeRows: output must be a string');

    return output
        .split(/\r?\n/)
        .map(line => line.trim().replace(/\s+/g, ' '))
        .filter(line => line.includes('✓'))
        .sort()
}

/**
 * @summary Creates a lazy singleton accessor that rebuilds its instance whenever resolved policy arguments change.
 */
export function createKeyedSingleton(resolveArgs, factory) {
    let instance = null,
        lastKey  = null;

    return (...args) => {
        const resolved = resolveArgs(...args),
              key      = JSON.stringify(resolved);

        if (!instance || lastKey !== key) {
            instance = factory(resolved);
            lastKey  = key;
        }

        return instance;
    };
}

/**
 * @summary Creates a process-wide FIFO promise serializer so concurrent operations never overlap.
 * @returns {Function}
 */
export function createSerialQueue() {
    let tail = Promise.resolve();

    return task => {
        const next = tail.catch(() => {}).then(task);

        tail = next.catch(() => {});
        return next;
    };
}

/**
 * @summary Builds a canonical JSON key over model/context/parallel shape fields plus optional coordinates.
 * @param {Object} [shape={}] Shape fields (`host`, `model`, `identifier`, `contextLength`, `parallel`).
 * @returns {String}
 */
export function buildLmsShapeKey({host, model, identifier, contextLength, parallel} = {}) {
    return JSON.stringify({
        ...(host === undefined ? {} : {host}),
        model        : model || null,
        ...(identifier === undefined ? {} : {identifier}),
        contextLength: Neo.isNumber(contextLength) ? contextLength : null,
        parallel     : Neo.isNumber(parallel) ? parallel : null
    });
}

/**
 * @summary Sanitizes CLI failure text so replacement diagnostics never emit `lms load` or `lms unload`
 * imperatives addressed to an operator.
 * @param {*} message Raw failure message or Error.
 * @returns {String}
 */
export function sanitizeLmsReplacementMessage(message) {
    return sanitizeLmsFailureMessage(message, {
        fallback         : 'unknown LM Studio replacement failure',
        redactImperatives: true
    });
}

/**
 * What one observation can add to a stall. A host that slept between two passes adds this much, and not the night.
 * @type {Number}
 */
const LMS_STALL_STEP_MS = 60_000;

/**
 * @summary Tells a resident that hangs from a busy one, by what `lms ps` says about it on every readiness pass.
 *
 * Two facts have to hold on every pass: the model reads a prompt (`processingPrompt`), and it has finished nothing since
 * the pass before (`lastUsedTime`). The first alone isn't enough, because a pass every few seconds misses a short answer
 * between two long prompts. A hung engine keeps its name, its shape and its slot, so nothing else sets it apart without
 * a request of our own. With one slot, that request would fail on a busy model just the same, and cutting it off would
 * leave work behind.
 *
 * @param {Object} options
 * @param {Boolean} options.enabled False never calls a resident stalled.
 * @param {Number} options.stalledPromptMs Observed time in one prompt after which a resident counts as hung.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @returns {{forget: Function, observe: Function}} `observe(row)` answers the observed time once it has reached the
 *     limit, else 0. `forget(id)` starts a resident's count again.
 */
export function createLmsStallClock({enabled, stalledPromptMs, now = Date.now}) {
    const prompts = new Map();

    return {
        forget(id) {
            prompts.delete(id)
        },

        observe({id, lastUsedTime, status}) {
            if (!enabled || status !== 'processingPrompt') {
                prompts.delete(id);
                return 0
            }

            const at    = now(),
                  prior = prompts.get(id),
                  same  = prior && prior.lastUsedTime === lastUsedTime,
                  ms    = same ? prior.ms + Math.min(at - prior.at, LMS_STALL_STEP_MS) : 0;

            prompts.set(id, {at, lastUsedTime, ms});

            return ms >= stalledPromptMs ? ms : 0
        }
    }
}

/**
 * @summary Persists per-role consecutive replacement-failure counts so anti-thrash survives restarts.
 *
 * Missing state files resolve to `0` failures. Each failed replacement increments the role counter;
 * once `count >= maxFailures`, further `unload` / `load` mutations for that role and target shape are
 * suppressed (`heal-exhausted`) until a successful `replaced` resets the counter to `0`.
 *
 * @param {Object} [options]
 * @param {String|null} [options.statePath=null] Optional JSON persistence path; `null` keeps state in memory.
 * @param {Number} [options.maxFailures=3] Consecutive failed-replacement ceiling per role.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @returns {{getEntry: Function, getCount: Function, isExhausted: Function, recordFailure: Function, recordReplaced: Function, snapshot: Function}}
 */
export function createLmsReplacementFailureStore({
    statePath = null,
    maxFailures = 3,
    now = Date.now
} = {}) {
    assertPositiveNumber(maxFailures, 'createLmsReplacementFailureStore: maxFailures must be a positive number');

    let   memoryRoles = {};
    const strOrNull   = value => typeof value === 'string' ? value : null,
          readRoles   = () => {
              if (!statePath) return memoryRoles;

              try {
                  const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));

                  return parsed?.roles && typeof parsed.roles === 'object' ? {...parsed.roles} : {};
              } catch {
                  return {};
              }
          },
          writeRoles  = roles => {
              if (!statePath) {
                  memoryRoles = {...roles};
                  return;
              }
              writeFileAtomicSync(statePath, JSON.stringify({schemaVersion: 1, roles}, null, 2), {mode: 0o644});
          },
          normalizeEntry = (roleKey, raw) => {
              const count = Number.isInteger(raw?.count) && raw.count > 0 ? raw.count : 0;

              return {
                  role          : roleKey,
                  count,
                  maxFailures,
                  exhausted     : count >= maxFailures,
                  targetShapeKey: strOrNull(raw?.targetShapeKey),
                  model         : strOrNull(raw?.model),
                  unloadedModel : strOrNull(raw?.unloadedModel),
                  lastError     : strOrNull(raw?.lastError),
                  updatedAt     : Number.isFinite(raw?.updatedAt) ? raw.updatedAt : null
              };
          };

    return {
        getEntry(roleKey) {
            return normalizeEntry(roleKey, readRoles()[roleKey]);
        },

        getCount(roleKey) {
            return this.getEntry(roleKey).count;
        },

        isExhausted(roleKey, targetShape = null) {
            const entry = this.getEntry(roleKey);

            return entry.count >= maxFailures &&
                !(targetShape && entry.targetShapeKey && buildLmsShapeKey(targetShape) !== entry.targetShapeKey);
        },

        recordFailure(roleKey, {model = null, unloadedModel = null, targetShape = null, error = null} = {}) {
            const roles          = readRoles(),
                  prior          = normalizeEntry(roleKey, roles[roleKey]),
                  nextShapeKey   = targetShape ? buildLmsShapeKey(targetShape) : prior.targetShapeKey,
                  sameGeneration = !prior.targetShapeKey || !nextShapeKey || prior.targetShapeKey === nextShapeKey,
                  nextRaw        = {
                      role          : roleKey,
                      count         : (sameGeneration ? prior.count : 0) + 1,
                      targetShapeKey: nextShapeKey,
                      model         : model || prior.model,
                      unloadedModel : unloadedModel || prior.unloadedModel,
                      lastError     : sanitizeLmsReplacementMessage(error),
                      updatedAt     : now()
                  };

            roles[roleKey] = nextRaw;
            writeRoles(roles);

            return normalizeEntry(roleKey, nextRaw);
        },

        recordReplaced(roleKey) {
            const roles = readRoles();

            if (Object.hasOwn(roles, roleKey)) {
                delete roles[roleKey];
                writeRoles(roles);
            }

            return normalizeEntry(roleKey, null);
        },

        snapshot() {
            return Object.fromEntries(
                Object.entries(readRoles()).map(([roleKey, raw]) => [roleKey, normalizeEntry(roleKey, raw)])
            );
        }
    };
}

/**
 * @summary Normalizes diagnosed wrong-resident observations to `{configuredModel -> observedModel}` for
 * foreign-resident eviction.
 *
 * Same-identifier shape mismatches (`observedModel === configuredModel`) are assessed directly from
 * `lms ps --json`, so this map retains only diagnosed foreign identifiers proven to answer a configured
 * role's requests.
 *
 * @param {Array<Object>|Object|null} [diagnosedWrongResidents=null]
 * @returns {Map<String, String>}
 */
export function normalizeDiagnosedForeignByModel(diagnosedWrongResidents = null) {
    const map = new Map();

    if (!diagnosedWrongResidents || typeof diagnosedWrongResidents !== 'object') return map;

    const pairs = Array.isArray(diagnosedWrongResidents)
        ? diagnosedWrongResidents.map(entry => [entry?.configuredModel, entry?.observedModel])
        : Object.entries(diagnosedWrongResidents);

    for (const [configuredModel, observedModel] of pairs) {
        const cleanConfigured = typeof configuredModel === 'string' ? configuredModel.trim() : '',
              cleanObserved   = typeof observedModel === 'string' ? observedModel.trim() : '';

        if (cleanConfigured && cleanObserved && cleanObserved !== cleanConfigured && !map.has(cleanConfigured)) {
            map.set(cleanConfigured, cleanObserved);
        }
    }

    return map;
}

/**
 * @summary Formats LM Studio context/parallel shape descriptors with optional fallback labels.
 * @param {Number|undefined} contextLength Context window in tokens.
 * @param {Number|undefined} parallel Parallel slot count.
 * @param {Object} [options]
 * @param {String} [options.contextFallback] Fallback text when `contextLength` is absent.
 * @param {Boolean} [options.includeParallel] Whether to include the parallel clause.
 * @param {String} [options.parallelFallback] Fallback text when `parallel` is absent.
 * @returns {String}
 */
export function formatLmsShape(contextLength, parallel, {
    contextFallback,
    includeParallel = Neo.isNumber(parallel),
    parallelFallback
} = {}) {
    return [
        ...(Neo.isNumber(contextLength) || contextFallback !== undefined ? [`context ${contextLength ?? contextFallback}`] : []),
        ...(includeParallel ? [`parallel ${parallel ?? parallelFallback}`] : [])
    ].join(', ');
}

/**
 * @summary Formats non-imperative LM Studio replacement, failure, or heal-exhausted receipts.
 * @param {'exhausted'|'failed'|'replaced'} kind Summary kind.
 * @param {Object[]} [entries=[]] Replacement outcome entries.
 * @returns {String}
 */
export function formatLmsReplacementSummary(kind, entries = []) {
    return entries.map(entry => {
        const roleTag = `role '${entry.role}'${entry.model ? ` ('${entry.model}')` : ''}`;

        if (kind === 'exhausted') {
            return `LM Studio resident heal exhausted for ${roleTag} ` +
                `after ${entry.count}/${entry.maxFailures} failed replacement(s); ` +
                `further unloads suppressed until a replacement succeeds` +
                `${entry.lastError ? `. Last failure: ${entry.lastError}` : ''}`;
        }
        if (kind === 'failed') {
            return `LM Studio resident replacement failed for ${roleTag} ` +
                `(attempt ${entry.count}/${entry.maxFailures})${entry.lastError ? `: ${entry.lastError}` : ''}`;
        }

        const shape = formatLmsShape(entry.contextLength, entry.parallel),
              was   = entry.stalledMs
                  ? ` (${Math.round(entry.stalledMs / 60_000)} min in one prompt)`
                  : Neo.isNumber(entry.observedContextLength) || Neo.isNumber(entry.observedParallel)
                      ? ` (was ${formatLmsShape(entry.observedContextLength, entry.observedParallel, {contextFallback: 'unknown'})})`
                      : '';

        return `LM Studio healed role '${entry.role}': unloaded '${entry.unloadedModel}'${was} and loaded '${entry.loadedModel}'${shape ? ` (${shape})` : ''}`;
    }).join('; ');
}

/**
 * @summary Builds the prioritized LM Studio operator diagnostic code and combined summary.
 * @param {Object} options
 * @param {Object|undefined} options.terminalCircuit Active terminal load-failure circuit state.
 * @param {Object[]} options.exhaustedRoles Roles at or above the replacement failure cap.
 * @param {Object[]} options.failedReplacements Failed replacement entries from this pass.
 * @param {Object[]} options.replacedModels Completed replacement entries from this pass.
 * @returns {{code: String, summary: String}|null}
 */
export function buildLmsOperatorDiagnostic({terminalCircuit, exhaustedRoles, failedReplacements, replacedModels}) {
    const circuit = terminalCircuit
              ? `LM Studio load circuit open for '${terminalCircuit.model}' after ${terminalCircuit.failureStreak} identical failures; ` +
                  `selected runtimes=${terminalCircuit.runtime.selectedRows.join(', ') || 'unknown'}; ` +
                  `resume via ${terminalCircuit.resumeVia}. Last failure: ${sanitizeLmsReplacementMessage(terminalCircuit.failure.message)}`
              : '',
          exhausted = exhaustedRoles.length ? formatLmsReplacementSummary('exhausted', exhaustedRoles) : '',
          failed    = !exhausted && failedReplacements.length ? formatLmsReplacementSummary('failed', failedReplacements) : '',
          replaced  = replacedModels.length ? formatLmsReplacementSummary('replaced', replacedModels) : '',
          code      = [
              [exhausted, 'LMS_HEAL_EXHAUSTED'],
              [terminalCircuit, 'LMS_LOAD_FAILURE_CIRCUIT_OPEN'],
              [failed, 'LMS_REPLACEMENT_FAILED'],
              [replaced, 'LMS_RESIDENT_REPLACED']
          ].find(([active]) => active)?.[1],
          summary   = [circuit, exhausted, failed, replaced].filter(Boolean).join(' · ').slice(0, 1600);

    return code && summary ? {code, summary} : null;
}

/**
 * @summary Validates the required provider-readiness config shape without substituting defaults.
 * @param {Object} readinessConfig `AiConfig.orchestrator.providerReadiness`.
 * @returns {Object}
 */
export function assertProviderReadinessConfig(readinessConfig) {
    assertRequired(
        readinessConfig && typeof readinessConfig === 'object',
        'AiConfig.orchestrator.providerReadiness is required; copy the providerReadiness block from ai/config.template.mjs or set its env-backed values in ai/config.mjs'
    );

    const missing = ['attempts', 'delayMs', 'timeoutMs', 'routineCacheTtlMs'].filter(key => typeof readinessConfig[key] !== 'number');
    assertRequired(
        missing.length === 0,
        `AiConfig.orchestrator.providerReadiness.${missing.join('|')} must be configured as number(s); no code-level fallback is applied`
    );

    return readinessConfig;
}
