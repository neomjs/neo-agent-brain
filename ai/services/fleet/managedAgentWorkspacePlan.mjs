import path                                           from 'node:path';
import {isDeepStrictEqual}                            from 'node:util';
import {MCP_SERVERS}                                  from '../../../src/fleet/contract/mcpServers.mjs';
import {REMOTE_MCP_CREDENTIAL_ENV_VAR}                from './mcpServers.mjs';
import {supportsTenantMcpTarget}                      from '../../../src/fleet/contract/harnessTypes.mjs';
import {AGENT_IDENTITY_ENV_VAR, LAUNCHABLE_HARNESS_TYPES} from './deriveHarnessLaunchSpec.mjs';
import {LAUNCH_GRANT_ENV_VAR, LAUNCH_ISSUER_ENV_VAR}  from './mcpLaunchAdmission.mjs';
import {REPO_FORGES}                                  from './deriveAgentRepoPath.mjs';

const NEO_MCP_NAME_PREFIX = 'neo-mjs-';

// MC/KB consume these production endpoint/collection coordinates. Test-mode switches belong
// to a disposable test process, not a production seat's inherited capability envelope.
const PLANE_CLIENT_RUNTIME_ENV = Object.freeze([
    'NEO_CHROMA_HOST', 'NEO_CHROMA_PORT', 'NEO_CHROMA_DATABASE', 'NEO_VECTOR_DIMENSION'
]);
const PROVIDER_CREDENTIAL_ENV = Object.freeze({
    gemini: 'GEMINI_API_KEY', openAiCompatible: 'NEO_OPENAI_COMPATIBLE_API_KEY'
});
const MEMORY_RUNTIME_ENV_BEFORE_PLACEMENT = Object.freeze([
    'NEO_AGENT_IDENTITY', 'NEO_CHROMA_EMBEDDING_PROVIDER', 'NEO_CHROMA_UNIFIED',
    'NEO_EMBEDDING_PROVIDER', 'NEO_MEM_AUTO_START_DATABASE', 'NEO_MEM_AUTO_START_INFERENCE',
    'NEO_MODEL_PROVIDER', 'NEO_OPENAI_COMPATIBLE_API_KEY', 'NEO_OPENAI_COMPATIBLE_EMBEDDING_MODEL',
    'NEO_OPENAI_COMPATIBLE_HOST', 'NEO_OPENAI_COMPATIBLE_MODEL'
]);
const KNOWLEDGE_RUNTIME_ENV_BEFORE_PLACEMENT = Object.freeze([
    'NEO_AGENT_IDENTITY', 'NEO_CHROMA_EMBEDDING_PROVIDER', 'NEO_CHROMA_UNIFIED',
    'NEO_EMBEDDING_PROVIDER', 'NEO_KB_ASK_API_KEY', 'NEO_KB_AUTO_START_DATABASE',
    'NEO_OPENAI_COMPATIBLE_API_KEY', 'NEO_OPENAI_COMPATIBLE_EMBEDDING_MODEL',
    'NEO_OPENAI_COMPATIBLE_HOST', 'NEO_OPENAI_COMPATIBLE_MODEL'
]);

/**
 * @summary Curated, installed-checkout-relative MCP execution vocabulary. The Body-safe catalog remains the
 * durable key/default authority; this pure sibling adds no host binding, environment read, command,
 * or credential value. The host apply edge consumes the relative entrypoint only after validating a
 * logical plan produced here. `seatEnv` names the values the Fleet injects per seat at spawn: they never
 * come from the host's own config, so the resident envelope excludes them. `legacyRuntimeEnv` (before plane
 * placement) and `previousRuntimeEnv` (before a server's latest addition) are history: read only to recognise
 * rows Fleet rendered earlier, never to export or spawn.
 * @type {Readonly<Object<String, Object>>}
 */
export const MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS = Object.freeze({
    'memory-core': Object.freeze({
        entrypoint           : 'ai/mcp/server/memory-core/mcp-server.mjs',
        runtimeEnv           : Object.freeze([...MEMORY_RUNTIME_ENV_BEFORE_PLACEMENT, ...PLANE_CLIENT_RUNTIME_ENV, 'GEMINI_API_KEY']),
        legacyRuntimeEnv     : MEMORY_RUNTIME_ENV_BEFORE_PLACEMENT,
        providerCredentialEnv: PROVIDER_CREDENTIAL_ENV,
        requiredRuntimeEnv   : Object.freeze(['NEO_AGENT_IDENTITY'])
    }),
    'knowledge-base': Object.freeze({
        entrypoint           : 'ai/mcp/server/knowledge-base/mcp-server.mjs',
        runtimeEnv           : Object.freeze([...KNOWLEDGE_RUNTIME_ENV_BEFORE_PLACEMENT, ...PLANE_CLIENT_RUNTIME_ENV, 'GEMINI_API_KEY']),
        legacyRuntimeEnv     : KNOWLEDGE_RUNTIME_ENV_BEFORE_PLACEMENT,
        providerCredentialEnv: PROVIDER_CREDENTIAL_ENV,
        requiredRuntimeEnv   : Object.freeze(['NEO_AGENT_IDENTITY'])
    }),
    'neural-link': Object.freeze({
        entrypoint: 'ai/mcp/server/neural-link/mcp-server.mjs',
        runtimeEnv: Object.freeze([
            'NEO_AGENT_IDENTITY',
            'NEO_NL_PORT',
            'NEO_FLEET_BRIDGE_TOKEN'
        ]),
        // the vocabulary before NEO_NL_PORT joined; retire once no seat carries a row rendered before it
        previousRuntimeEnv: Object.freeze(['NEO_AGENT_IDENTITY', 'NEO_FLEET_BRIDGE_TOKEN']),
        requiredRuntimeEnv: Object.freeze(['NEO_AGENT_IDENTITY']),
        secretEnv         : Object.freeze(['NEO_FLEET_BRIDGE_TOKEN']),
        seatEnv           : Object.freeze(['NEO_FLEET_BRIDGE_TOKEN'])
    }),
    'github-workflow': Object.freeze({
        entrypoint: 'ai/mcp/server/github-workflow/mcp-server.mjs',
        runtimeEnv: Object.freeze(['GH_TOKEN', 'GITHUB_TOKEN', 'NEO_AGENT_IDENTITY',
            REMOTE_MCP_CREDENTIAL_ENV_VAR, 'NEO_SEAT_PLANE_BASE', 'NEO_SEAT_PLANE_TARGET']),
        previousRuntimeEnv: Object.freeze(['GH_TOKEN', 'GITHUB_TOKEN', 'NEO_AGENT_IDENTITY']),
        requiredRuntimeEnv: Object.freeze(['GH_TOKEN', 'NEO_AGENT_IDENTITY']),
        secretEnv         : Object.freeze(['GH_TOKEN']),
        seatEnv           : Object.freeze(['GH_TOKEN', 'GITHUB_TOKEN',
            REMOTE_MCP_CREDENTIAL_ENV_VAR, 'NEO_SEAT_PLANE_BASE', 'NEO_SEAT_PLANE_TARGET'])
    }),
    'gitlab-workflow': Object.freeze({
        entrypoint        : 'ai/mcp/server/gitlab-workflow/mcp-server.mjs',
        runtimeEnv        : Object.freeze(['NEO_AGENT_IDENTITY', 'NEO_GITLAB_HOST', 'NEO_GITLAB_PAT', 'NEO_GITLAB_PROJECT']),
        requiredRuntimeEnv: Object.freeze(['NEO_AGENT_IDENTITY', 'NEO_GITLAB_PAT']),
        secretEnv         : Object.freeze(['NEO_GITLAB_PAT']),
        seatEnv           : Object.freeze(['NEO_GITLAB_HOST', 'NEO_GITLAB_PAT', 'NEO_GITLAB_PROJECT'])
    })
});

/**
 * Harnesses whose seat configuration renders a fixed server list without the GitLab workflow server.
 * @type {ReadonlyArray<String>}
 * @private
 */
const HARNESSES_WITHOUT_GITLAB_WORKFLOW = Object.freeze(['kimi-code', 'opencode', 'opencode-desktop']);

{
    const catalogKeys = new Set(MCP_SERVERS.map(entry => entry.key));

    for (const key of catalogKeys) {
        if (!MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[key]) {
            throw new Error(`managedAgentWorkspacePlan: MCP catalog key '${key}' has no executable descriptor.`)
        }
    }
    for (const key of Object.keys(MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS)) {
        if (!catalogKeys.has(key)) {
            throw new Error(`managedAgentWorkspacePlan: executable descriptor '${key}' is absent from the shared MCP catalog.`)
        }
    }
}

/**
 * @typedef {Object} ManagedAgentWorkspacePlanInput
 * @property {{id: String, harnessType: String, forge?: String, model?: String, reasoningEffort?: String}} agent Closed
 *     opaque seat + harness intent; `forge` only for a seat bound to GitLab, `model` and `reasoningEffort` only
 *     where the seat declares them.
 * @property {Object<String, Boolean>} mcpMatrix Complete canonical MCP enablement matrix.
 * @property {Object|null} [mcpTarget=null] Closed non-secret tenant resource intent.
 */

/**
 * @typedef {Object} ManagedAgentWorkspaceMcpPlan
 * @property {String} key Canonical MCP catalog key.
 * @property {String} name Curated harness-facing server name.
 * @property {Boolean} enabled Whether the server is enabled for this seat.
 * @property {'resident'|'tenant'} target Resource ownership intent.
 * @property {'stdio'|'streamable-http'} transport Curated transport intent.
 * @property {String|null} entrypoint Repository-relative curated entrypoint.
 * @property {String|null} url Public remote resource URL.
 * @property {String|null} credentialEnvVar Credential slot name, never its value.
 * @property {String[]} runtimeEnv Child-runtime environment slot names.
 * @property {String[]} requiredRuntimeEnv Required child-runtime environment slot names.
 * @property {String[]} secretEnv Secret-bearing child-runtime environment slot names.
 */

/**
 * @typedef {Object} ManagedAgentWorkspacePlan
 * @property {{id: String, harnessType: String, forge?: String, model?: String, reasoningEffort?: String}} agent Closed
 *     opaque seat + harness intent; `forge` only for a seat bound to GitLab, `model` and `reasoningEffort` only
 *     where the seat declares them.
 * @property {String} artifactProfile Curated harness artifact profile.
 * @property {Object<String, Boolean>} mcpMatrix Complete canonical MCP enablement matrix.
 * @property {ManagedAgentWorkspaceMcpPlan[]} mcpServers Closed logical MCP plan.
 */

const
    LOGICAL_INPUT_KEYS  = Object.freeze(['agent', 'mcpMatrix', 'mcpTarget']),
    LOGICAL_AGENT_KEYS  = Object.freeze(['id', 'harnessType', 'forge', 'model', 'reasoningEffort']),
    LOGICAL_PLAN_KEYS   = Object.freeze(['agent', 'artifactProfile', 'mcpMatrix', 'mcpServers']),
    LOGICAL_SERVER_KEYS = Object.freeze([
        'key',
        'name',
        'enabled',
        'target',
        'transport',
        'entrypoint',
        'url',
        'credentialEnvVar',
        'runtimeEnv',
        'requiredRuntimeEnv',
        'secretEnv'
    ]),
    MCP_TARGET_KEYS          = Object.freeze(['kind', 'credentialEnvVar', 'resources']),
    MCP_TARGET_RESOURCE_KEYS = Object.freeze(['memory-core', 'knowledge-base']),
    MCP_RESOURCE_KEYS        = Object.freeze(['url']),
    FORBIDDEN_LOGICAL_FIELDS = new Set([
        'args',
        'auth',
        'authorization',
        'bearer',
        'command',
        'credential',
        'cwd',
        'grant',
        'grants',
        'agentosRuntimeRoot',
        'instanceRoot',
        'mainCheckout',
        'nodePath',
        'owner',
        'ownerPrincipal',
        'repoPath',
        'targetRepoRoot',
        'secret',
        'token'
    ].map(key => key.toLowerCase()));

/**
 * @summary Throw a `TypeError` with `message` when `condition` is falsy.
 * @param {*}      condition Guard condition.
 * @param {String} message   Exact `TypeError` message.
 * @private
 */
function assertType(condition, message) {
    if (!condition) throw new TypeError(message)
}

const
    assertPlan  = (condition, message) => assertType(condition, `createManagedAgentWorkspacePlan: ${message}`),
    assertApply = (condition, message) => assertType(condition, `applyManagedAgentWorkspacePlan: ${message}`);

/**
 * @summary Report whether `value` is an array with sequential own index keys.
 * @param {*} value Candidate value.
 * @returns {Boolean}
 * @private
 */
function isDenseArray(value) {
    return Array.isArray(value) && !Object.keys(value).some((key, index) => key !== String(index))
}

/**
 * @summary Create the deterministic, host-path-free workspace intent consumed by the Fleet host
 * apply edge. Input and output are closed schemas: this module imports no filesystem, environment,
 * process, or global configuration and the function emits no owner/grant, command, absolute path,
 * or credential value. Every returned array and object is recursively frozen.
 *
 * Full-plane `memory-core` and `knowledge-base` rows require a `streamable-http` `mcpTarget` when
 * enabled (resident `stdio` fallback is retired); `neural-link`, `github-workflow`, and
 * `gitlab-workflow` remain resident `stdio` servers.
 * @param {ManagedAgentWorkspacePlanInput} [input]
 * @returns {ManagedAgentWorkspacePlan}
 * @throws {TypeError} For missing, unknown, malformed, accessor, forbidden, or absolute-path input.
 * @throws {RangeError} For unsupported harness, MCP, or transport combinations (including enabled
 *     `memory-core` or `knowledge-base` without a `streamable-http` `mcpTarget`).
 */
export function createManagedAgentWorkspacePlan(input={}) {
    assertSafeLogicalTree(input, 'input');
    assertExactRecord(input, 'input', LOGICAL_INPUT_KEYS, ['agent', 'mcpMatrix']);

    const
        agent     = normalizeLogicalAgent(input.agent),
        mcpMatrix = normalizeLogicalMcpMatrix(input.mcpMatrix),
        mcpTarget = normalizeLogicalMcpTarget(Object.hasOwn(input, 'mcpTarget') ? input.mcpTarget : null);

    assertLogicalHarnessSupported({agent, mcpMatrix, tenant: mcpTarget !== null});

    const enabledPlaneServers = MCP_TARGET_RESOURCE_KEYS.filter(key => mcpMatrix[key]);
    if (mcpTarget === null && enabledPlaneServers.length > 0) {
        throw new RangeError(
            `createManagedAgentWorkspacePlan: MCP server ${enabledPlaneServers.map(key => `'${key}'`).join(' and ')} requires a streamable-http plane target (mcpTarget); resident stdio fallback is retired.`
        )
    }

    const mcpServers = MCP_SERVERS.map(entry => {
        const
            descriptor    = MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[entry.key],
            resource      = mcpTarget?.resources[entry.key],
            isPlaneServer = MCP_TARGET_RESOURCE_KEYS.includes(entry.key);

        return {
            key               : entry.key,
            name              : `${NEO_MCP_NAME_PREFIX}${entry.key}`,
            enabled           : mcpMatrix[entry.key],
            target            : resource ? 'tenant' : 'resident',
            transport         : resource || isPlaneServer ? 'streamable-http' : 'stdio',
            entrypoint        : descriptor.entrypoint ?? null,
            url               : resource?.url ?? null,
            credentialEnvVar  : resource ? mcpTarget.credentialEnvVar : null,
            runtimeEnv        : [...descriptor.runtimeEnv],
            requiredRuntimeEnv: [...descriptor.requiredRuntimeEnv],
            secretEnv         : [...(descriptor.secretEnv || [])]
        }
    });

    return freezeRecursively({
        agent,
        artifactProfile: agent.harnessType,
        mcpMatrix,
        mcpServers
    })
}

/** @private */
function normalizeLogicalAgent(agent) {
    assertExactRecord(agent, 'agent', LOGICAL_AGENT_KEYS, ['id', 'harnessType']);
    assertLogicalString(agent.id, 'agent.id');
    assertLogicalString(agent.harnessType, 'agent.harnessType');

    assertPlan(!Object.hasOwn(agent, 'forge') || REPO_FORGES.includes(agent.forge), `'agent.forge' must be one of ${REPO_FORGES.join(', ')}.`);

    for (const field of ['model', 'reasoningEffort']) {
        Object.hasOwn(agent, field) && assertLogicalString(agent[field], `agent.${field}`)
    }

    // GitHub stays implicit, as on the registry row, and so does an undeclared model: a seat that
    // declares neither keeps the plan it had
    return {
        id         : agent.id,
        harnessType: agent.harnessType,
        ...(agent.forge === 'gitlab' ? {forge: 'gitlab'} : {}),
        ...(agent.model           ? {model          : agent.model}           : {}),
        ...(agent.reasoningEffort ? {reasoningEffort: agent.reasoningEffort} : {})
    }
}

/** @private */
function normalizeLogicalMcpMatrix(matrix) {
    const keys = MCP_SERVERS.map(entry => entry.key);

    assertExactRecord(matrix, 'mcpMatrix', keys);

    const result = {};
    for (const key of keys) {
        assertPlan(typeof matrix[key] === 'boolean', `'mcpMatrix.${key}' must be boolean.`);
        result[key] = matrix[key]
    }

    return result
}

/** @private */
function normalizeLogicalMcpTarget(target) {
    if (target === null) return null;

    assertExactRecord(target, 'mcpTarget', MCP_TARGET_KEYS);
    assertPlan(target.kind === 'tenant', "'mcpTarget.kind' must be 'tenant'.");
    assertPlan(target.credentialEnvVar === REMOTE_MCP_CREDENTIAL_ENV_VAR, `'mcpTarget.credentialEnvVar' must name '${REMOTE_MCP_CREDENTIAL_ENV_VAR}'.`);
    assertExactRecord(target.resources, 'mcpTarget.resources', MCP_TARGET_RESOURCE_KEYS);

    const
        suffixes = {
            'memory-core'   : '/mc/mcp',
            'knowledge-base': '/kb/mcp'
        },
        resources = {};
    let deploymentBase = null;

    for (const key of MCP_TARGET_RESOURCE_KEYS) {
        const resource = target.resources[key];
        let   url;

        assertExactRecord(resource, `mcpTarget.resources.${key}`, MCP_RESOURCE_KEYS);
        assertLogicalString(resource.url, `mcpTarget.resources.${key}.url`);

        try {
            url = new URL(resource.url)
        } catch {
            assertPlan(false, `remote MCP resource '${key}' has a malformed URL.`)
        }

        const suffix = suffixes[key];
        assertPlan(
            ['http:', 'https:'].includes(url.protocol) &&
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash &&
            url.pathname.endsWith(suffix),
            `remote MCP resource '${key}' has a malformed URL.`
        );

        const candidateBase = `${url.origin}${url.pathname.slice(0, -suffix.length)}`;
        assertPlan(deploymentBase === null || deploymentBase === candidateBase, 'remote MCP resources must share one canonical deployment base.');

        deploymentBase = candidateBase;
        resources[key] = {url: resource.url}
    }

    return {
        kind            : 'tenant',
        credentialEnvVar: target.credentialEnvVar,
        resources
    }
}

/**
 * @summary Why a harness cannot carry this MCP declaration, or `null` when it can.
 * {@link createManagedAgentWorkspacePlan} refuses for these reasons and for two about the harness
 * alone (no launch adapter, Antigravity). None needs a tenant URL, so the registry asks before it
 * stores a declaration, and one that the next Start would refuse is rejected when it is made.
 * @param {Object} declaration
 * @param {String} declaration.harnessType Durable harness key.
 * @param {Object<String, Boolean>} declaration.mcpMatrix Complete canonical MCP enablement matrix.
 * @param {Boolean} [declaration.tenant=false] Memory Core and Knowledge Base target a tenant plane.
 * @param {String} [declaration.forge='github'] The forge the seat's PAT is bound to.
 * @returns {String|null} The refusal reason.
 */
export function mcpDeclarationRefusal({harnessType, mcpMatrix, tenant=false, forge='github'}) {
    if (tenant && !supportsTenantMcpTarget(harnessType)) {
        return `harness '${harnessType}' has no proven secret-safe tenant MCP grammar.`
    }

    const
        enabled     = MCP_SERVERS.map(entry => entry.key).filter(key => mcpMatrix[key]),
        unsupported = enabled.find(key => MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[key].unsupportedReason);

    if (unsupported) {
        return `MCP server '${unsupported}' is enabled but unsupported: ${MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[unsupported].unsupportedReason}`
    }

    if (mcpMatrix['gitlab-workflow']) {
        if (forge !== 'gitlab') {
            return "MCP server 'gitlab-workflow' needs a seat bound to a GitLab instance: define the seat with forge 'gitlab' and its host."
        }

        if (HARNESSES_WITHOUT_GITLAB_WORKFLOW.includes(harnessType)) {
            return `MCP server 'gitlab-workflow' cannot run on harness '${harnessType}': its seat configuration renders a fixed server list without it.`
        }
    }

    return null
}

/**
 * @summary What a launched profile row runs, and what a tenant row's launcher hands to: Fleet's launcher,
 * relative to the bound runtime's source root. The renderer writes it and the prepared-adapter inspection reads it.
 * @type {String}
 */
export const LAUNCHER_ENTRYPOINT = 'ai/mcp/client/fleetMcpLauncher.mjs';

/**
 * @summary How one bound plan row's environment splits between a Claude Desktop profile row and native
 * launch admission. The row carries the identity, the Node runtime env and, for a
 * resident server, its plane placement: the names Start resolved beyond the descriptor's own runtime
 * slots. Every other name the server declares is redeemed through the launcher. A tenant row redeems only
 * its credential slot. The profile renderer and the issuer both split with this function, so a name is
 * either literal or redeemed, never both.
 * @param {Object} server A bound plan row, as preparation returns it.
 * @returns {{placement: String[], redeemed: String[], required: String[]}} `required` is the part of
 *     `redeemed` the server cannot start without.
 */
export function launchRowEnvNames(server) {
    if (server.target === 'tenant') {
        return {placement: [], redeemed: [server.credentialEnvVar], required: [server.credentialEnvVar]}
    }

    const
        declared  = MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[server.key].runtimeEnv,
        literal   = new Set(['NEO_AGENT_IDENTITY', ...Object.keys(server.environment || {})]),
        placement = server.runtimeEnv.filter(name => !declared.includes(name) && !literal.has(name)),
        excluded  = new Set([...literal, ...placement]),
        keep      = names => [...new Set(names)].filter(name => !excluded.has(name));

    return {
        placement,
        redeemed: keep([...server.runtimeEnv, ...server.requiredRuntimeEnv, ...server.secretEnv]),
        required: keep([...server.requiredRuntimeEnv, ...server.secretEnv])
    }
}

/**
 * @summary True when an installed Codex row is the launcher table Fleet renders for a server it starts through
 * the issuer: the bound runtime runs the launcher for that server, nothing is forwarded from the host, and the env
 * holds the plan's Node runtime env, the seat's login, the plane placement, the issuer and a grant, nothing else.
 * The grant is minted per Start, so only its presence is compared.
 * @param {Object} transport The installed row's `transport`.
 * @param {Object} planRow The bound plan row of that server.
 * @param {String} identity The seat's forge login.
 * @returns {Boolean}
 */
export function isLaunchedRow(transport, planRow, identity) {
    const
        env     = transport.env && typeof transport.env === 'object' ? transport.env : {},
        runtime = planRow.environment || {},
        allowed = new Set([...Object.keys(runtime), AGENT_IDENTITY_ENV_VAR, LAUNCH_ISSUER_ENV_VAR, LAUNCH_GRANT_ENV_VAR,
            ...launchRowEnvNames(planRow).placement]);

    return transport.command === planRow.command &&
        isDeepStrictEqual(transport.args, [path.join(planRow.sourceRoot, LAUNCHER_ENTRYPOINT), '--server', planRow.key]) &&
        !(transport.env_vars?.length) &&
        Object.entries(runtime).every(([name, value]) => env[name] === value) &&
        env[AGENT_IDENTITY_ENV_VAR] === identity &&
        [LAUNCH_ISSUER_ENV_VAR, LAUNCH_GRANT_ENV_VAR].every(name => typeof env[name] === 'string' && env[name] !== '') &&
        Object.keys(env).every(name => allowed.has(name))
}

/** @private */
function assertLogicalHarnessSupported({agent, mcpMatrix, tenant}) {
    if (!LAUNCHABLE_HARNESS_TYPES.includes(agent.harnessType)) {
        throw new RangeError(`createManagedAgentWorkspacePlan: harness '${agent.harnessType}' has no launch/workspace adapter.`)
    }

    const refusal = mcpDeclarationRefusal({harnessType: agent.harnessType, mcpMatrix, tenant, forge: agent.forge});

    if (refusal) {
        throw new RangeError(`createManagedAgentWorkspacePlan: ${refusal}`)
    }

}

/** @private */
function assertSafeLogicalTree(value, label, ancestors=new WeakSet()) {
    if (typeof value === 'string') {
        assertPlan(!isPortableAbsolutePath(value), `'${label}' must not contain an absolute host path.`);
        return
    }

    if (value === null || value === undefined || typeof value !== 'object') return;

    const prototype = Object.getPrototypeOf(value);
    assertPlan(Array.isArray(value) || prototype === Object.prototype || prototype === null, `'${label}' must contain plain data only.`);
    assertPlan(!Object.getOwnPropertySymbols(value).length, `'${label}' must not contain symbol fields.`);
    assertPlan(!ancestors.has(value), `'${label}' must not contain a reference cycle.`);

    ancestors.add(value);

    try {
        for (const key of Object.keys(value)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);

            assertPlan(descriptor && !descriptor.get && !descriptor.set, `'${label}.${key}' must be a data field, not an accessor.`);
            assertPlan(!FORBIDDEN_LOGICAL_FIELDS.has(key.toLowerCase()), `forbidden logical field '${key}'.`);
            assertSafeLogicalTree(descriptor.value, `${label}.${key}`, ancestors)
        }
    } finally {
        ancestors.delete(value)
    }
}

/** @private */
function assertExactRecord(value, label, allowedKeys, requiredKeys=allowedKeys) {
    assertPlan(Boolean(value) && typeof value === 'object' && !Array.isArray(value), `'${label}' must be an object.`);

    const
        unknown = Object.keys(value).find(key => !allowedKeys.includes(key)),
        missing = requiredKeys.find(key => !Object.hasOwn(value, key));

    assertPlan(!unknown, `unknown field '${label}.${unknown}'.`);
    assertPlan(!missing, `missing field '${label}.${missing}'.`)
}

/** @private */
function assertLogicalString(value, label) {
    assertPlan(typeof value === 'string' && value.length > 0, `'${label}' must be a non-empty string.`)
}

/** @private */
function isPortableAbsolutePath(value) {
    return path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value)
}

/** @private */
function freezeRecursively(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;

    Object.values(value).forEach(freezeRecursively);
    return Object.freeze(value)
}

/**
 * @summary Prove that one closed logical plan is internally coherent by re-deriving its canonical
 * projection from the plan's own agent, MCP-matrix, and tenant-resource inputs. This is a coherence
 * gate, not a provenance gate: it does not prove that a registry authorized those logical inputs.
 * A future cross-process plan/apply seam must authenticate that origin independently.
 * @param {ManagedAgentWorkspacePlan} plan Candidate logical plan.
 * @returns {ManagedAgentWorkspacePlan} The recursively frozen canonical projection.
 */
export function validateManagedAgentWorkspacePlan(plan) {
    assertSafeLogicalTree(plan, 'plan');
    assertExactRecord(plan, 'plan', LOGICAL_PLAN_KEYS);
    assertLogicalString(plan.artifactProfile, 'plan.artifactProfile');
    assertApply(isDenseArray(plan.mcpServers) && plan.mcpServers.length === MCP_SERVERS.length, 'plan.mcpServers must be a dense canonical array.');

    for (const [index, server] of plan.mcpServers.entries()) {
        const label = `plan.mcpServers[${index}]`;

        assertExactRecord(server, label, LOGICAL_SERVER_KEYS);
        for (const field of ['key', 'name']) assertLogicalString(server[field], `${label}.${field}`);
        assertApply(typeof server.enabled === 'boolean', `'${label}.enabled' must be boolean.`);
        assertApply(['resident', 'tenant'].includes(server.target), `'${label}.target' is malformed.`);
        assertApply(['stdio', 'streamable-http'].includes(server.transport), `'${label}.transport' is malformed.`);
        for (const field of ['entrypoint', 'url', 'credentialEnvVar']) {
            if (server[field] !== null) assertLogicalString(server[field], `${label}.${field}`)
        }
        for (const field of ['runtimeEnv', 'requiredRuntimeEnv', 'secretEnv']) {
            assertApply(
                isDenseArray(server[field]) && server[field].every(item => typeof item === 'string' && item.length > 0),
                `'${label}.${field}' must be a dense string array.`
            )
        }
    }

    const tenantRows = plan.mcpServers.filter(server => server.target === 'tenant');
    let   mcpTarget  = null;

    if (tenantRows.length) {
        const
            memoryCore    = tenantRows.find(server => server.key === 'memory-core'),
            knowledgeBase = tenantRows.find(server => server.key === 'knowledge-base');

        assertApply(
            memoryCore && knowledgeBase && memoryCore.credentialEnvVar === knowledgeBase.credentialEnvVar,
            'tenant plan must bind both canonical resources through one credential slot.'
        );

        mcpTarget = {
            kind            : 'tenant',
            credentialEnvVar: memoryCore.credentialEnvVar,
            resources       : {
                'memory-core'   : {url: memoryCore.url},
                'knowledge-base': {url: knowledgeBase.url}
            }
        }
    }

    const expected = createManagedAgentWorkspacePlan({
        agent    : plan.agent,
        mcpMatrix: plan.mcpMatrix,
        mcpTarget
    });

    assertApply(isDeepStrictEqual(plan, expected), 'plan does not match the canonical logical projection.');

    return expected
}

/**
 * @summary Recognize the former exact invocation without widening any other managed setting.
 * Retirement trigger: delete once every active seat has recorded `PROJECT_MCP_RECEIPT_FILE` past the pre-receipt rollback horizon.
 * @param {Object[]} plan Bound current plan.
 * @returns {Object[]|null}
 */
export function previousNodeRuntimePlan(plan) {
    return plan.some(server => server.environment)
        ? plan.map(({environment, ...server}) => server)
        : null
}

/**
 * @summary Exact pre-placement slot vocabulary for upgrading only an untouched Fleet projection.
 * Descriptor history is bounded here; unrelated operator edits remain a divergence.
 * Retirement trigger: delete once every active seat has recorded `PROJECT_MCP_RECEIPT_FILE` past the pre-receipt rollback horizon.
 * @param {Object[]} plan Bound current plan.
 * @returns {Object[]} Prior generated plan.
 */
export function previousPlacementPlan(plan) {
    return plan.map(server => ({
        ...server,
        runtimeEnv        : [...(MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[server.key].legacyRuntimeEnv || MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[server.key].runtimeEnv)],
        requiredRuntimeEnv: [...MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[server.key].requiredRuntimeEnv]
    }))
}

/**
 * @summary Enumerate independent prior vocabularies declared by the fixed server catalog. Each server
 * keeps its current row or drops only its latest added names, preserving resident placement and all
 * other bytes. This recognizes mixed generations without accepting an arbitrary edited row.
 * Retirement trigger: delete once every active seat has recorded `PROJECT_MCP_RECEIPT_FILE` past the pre-receipt rollback horizon.
 * @param {Object[]} plan Bound current plan.
 * @returns {Object[][]} Prior generated plans; empty when no server declares an applicable addition.
 */
export function previousVocabularyPlans(plan) {
    const variants = [plan];

    for (const server of plan) {
        const {previousRuntimeEnv, runtimeEnv} = MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[server.key];
        const dropped                          = previousRuntimeEnv ? runtimeEnv.filter(name => !previousRuntimeEnv.includes(name)) : [];

        if (!dropped.some(name => server.runtimeEnv.includes(name))) continue;

        variants.push(...variants.map(candidate => candidate.map(row => row.key === server.key ? {
            ...row,
            runtimeEnv        : row.runtimeEnv.filter(name => !dropped.includes(name)),
            requiredRuntimeEnv: row.requiredRuntimeEnv.filter(name => !dropped.includes(name))
        } : row)))
    }

    return variants.slice(1)
}

/**
 * @summary Project a bound plan back to its markerless legacy resident `stdio` transport shape.
 * @param {Object[]} plan Bound current plan.
 * @returns {Object[]}
 */
export function localizePlan(plan) {
    return plan.map(server => server.target === 'tenant' || server.transport === 'streamable-http'
        ? {...server, target: 'resident', transport: 'stdio', url: null, credentialEnvVar: null}
        : {...server})
}

/**
 * @summary Build the remote-server map `{[name]: {url, credentialEnvVar}}` for tenant-targeted rows in a workspace plan.
 * @param {Object[]} plan Resolved MCP server plan rows.
 * @returns {Object}
 */
export function createRemoteServerMap(plan) {
    return Object.fromEntries(plan
        .filter(server => server.target === 'tenant')
        .map(server => [server.name, {
            url             : server.url,
            credentialEnvVar: server.credentialEnvVar
        }]))
}

/**
 * @summary Filter a fixed seat-server catalog by the enabled entries in a workspace plan.
 * @param {Object[]} catalog Fixed harness server catalog (`KIMI_SEAT_SERVERS` / `OPENCODE_SEAT_SERVERS`).
 * @param {Object[]} plan    Resolved MCP server plan rows.
 * @param {String}   prefix  Managed server name prefix (`neo-mjs-`).
 * @returns {Object[]}
 */
export function selectEnabledSeatServers(catalog, plan, prefix) {
    const enabledKeys = new Set(plan.filter(server => server.enabled).map(server => server.key));
    return catalog.filter(server => enabledKeys.has(server.name.slice(prefix.length)))
}

export default createManagedAgentWorkspacePlan;
