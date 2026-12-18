/**
 * @module ai/services/graph/providerServerResidency
 * @summary Per-server grouping and residency math for provider readiness.
 *
 * Readiness judges each role against the server that serves it: the chat roles on the provider's host, an
 * OpenAI-compatible embedding role on its own `embeddingHost` when that differs. This module owns the pure parts of
 * that judgment: model-id matching, which roles share a server, and the verdict over one server or over all of them.
 * It imports no configuration singleton and performs no I/O; callers pass the config block they hold, or the model
 * lists their probes fetched.
 */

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
 * @summary Drops trailing slashes from a provider host, as the readiness probes do when composing their URLs.
 */
function stripTrailingSlashes(host) {
    return host ? host.replace(/\/+$/, '') : host;
}

/**
 * @summary True when the OpenAI-compatible embedding role runs on the same server as the chat roles.
 * @param {Object} openAiCompatible The `openAiCompatible` config block. Its resolved `embeddingHost` is compared with
 * `host` and never defaulted: the config's formula already falls back to the chat host.
 * @returns {Boolean}
 */
export function isEmbeddingServedOnChatHost({host, embeddingHost}) {
    return stripTrailingSlashes(embeddingHost) === stripTrailingSlashes(host);
}

/**
 * @summary Groups provider roles into the servers that answer them, chat server first; hosts compare without trailing slashes.
 * @param {Object[]} roles Readiness roles, each stamped with its `host`, chat roles first.
 * @param {String} endpoint Model-listing path every server of the provider answers.
 * @returns {{host: String|undefined, endpoint: String, url: String|null, roles: Object[]}[]}
 */
export function groupProviderRolesByServer(roles, endpoint) {
    return [...Map.groupBy(roles, role => stripTrailingSlashes(role.host))].map(([key, serverRoles]) => ({
        host : serverRoles[0].host,
        endpoint,
        url  : serverRoles[0].host ? `${key}${endpoint}` : null,
        roles: serverRoles
    }));
}

/**
 * @summary Judges one server's resident models against the models its own roles require; the caller supplies what the server reported.
 * @param {Object} options
 * @param {String} options.provider Provider key.
 * @param {String[]} options.requiredModels Models the roles on this server need.
 * @param {String[]} options.availableModels Models the server reported; duplicates are folded.
 * @param {Number} options.requireParallelModels Configured co-residency requirement for the provider.
 * @returns {{ready: Boolean, requiredModels: String[], availableModels: String[], extraModels: String[], missingModels: String[], observedCount: Number, observedRequiredCount: Number, requiredResidentModels: Number}}
 */
export function evaluateServerResidency({provider, requiredModels, availableModels, requireParallelModels}) {
    const uniqueAvailable = [...new Set(availableModels)];
    // THE production seam: this result feeds `DeploymentStateBridgeService`, whose residency verdict
    // licenses `warmProvider`. Comparing exactly here — while the helpers above canonicalise — would
    // leave the actuator driven by the very false negative this fixes, with green helper tests over it.
    const satisfiedBy   = model => resolveRequiredModelId(model, requiredModels, provider);
    const missingModels = requiredModels.filter(required =>
        !uniqueAvailable.some(observed => satisfiesRequiredModelId(required, observed, provider)));
    const extraModels            = uniqueAvailable.filter(model => !satisfiedBy(model));
    const observedCount          = uniqueAvailable.length;
    const observedRequiredCount  = uniqueAvailable.filter(satisfiedBy).length;
    const requiredResidentModels = Math.min(requireParallelModels, requiredModels.length);

    return {
        ready          : observedRequiredCount >= requiredResidentModels && missingModels.length === 0,
        requiredModels,
        availableModels: uniqueAvailable,
        extraModels,
        missingModels,
        observedCount,
        observedRequiredCount,
        requiredResidentModels
    };
}

/**
 * @summary Folds per-server verdicts into one: lists union in server order, counts sum, every server must be ready.
 * @param {Object[]} servers Verdicts from {@link evaluateServerResidency}.
 * @returns {{ready: Boolean, requiredModels: String[], availableModels: String[], extraModels: String[], missingModels: String[], observedCount: Number, observedRequiredCount: Number, requiredResidentModels: Number}}
 */
export function mergeServerResidencies(servers) {
    const union = key => [...new Set(servers.flatMap(server => server[key]))],
          sum   = key => servers.reduce((total, server) => total + server[key], 0);

    return {
        ready                 : servers.every(server => server.ready),
        requiredModels        : union('requiredModels'),
        availableModels       : union('availableModels'),
        extraModels           : union('extraModels'),
        missingModels         : union('missingModels'),
        observedCount         : sum('observedCount'),
        observedRequiredCount : sum('observedRequiredCount'),
        requiredResidentModels: sum('requiredResidentModels')
    };
}
