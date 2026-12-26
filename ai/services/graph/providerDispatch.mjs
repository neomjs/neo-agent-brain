/**
 * @module ai/services/graph/providerDispatch
 * @summary Graph-generation provider dispatch plus pure model-identity, role-config,
 * readiness-target, capacity-warning, and failure-diagnostic helpers.
 */
import aiConfig                          from '../../mcp/server/memory-core/config.mjs';
import {createLazyLogger}                from '../../mcp/server/shared/logger.mjs';
import Ollama                            from '../../provider/Ollama.mjs';
import OpenAiCompatible                  from '../../provider/OpenAiCompatible.mjs';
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
