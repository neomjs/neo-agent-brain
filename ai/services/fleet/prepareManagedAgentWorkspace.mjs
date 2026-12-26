import {constants as fsConstants}                     from 'node:fs';
import fs                                             from 'node:fs/promises';
import {writeFileAtomic}                              from '../shared/atomicFileWrite.mjs';
import {verifyAgentRepoTrust}                         from './ensureAgentRepo.mjs';
import path                                           from 'node:path';
import os                                             from 'node:os';
import crypto                                         from 'node:crypto';
import {isDeepStrictEqual}                            from 'node:util';
import {parse as parseToml}                           from 'smol-toml';
import {hydrateCurrentWorktree}                       from '../../scripts/migrations/bootstrapWorktree.mjs';
import {MCP_SERVERS, mcpCatalogFor, resolveMcpMatrix} from '../../../src/fleet/contract/mcpServers.mjs';
import {applyCodexSeatSettings, parseTomlTableHeader} from './codexConfigToml.mjs';
import {deriveNodeRuntimeEnv}                         from './deriveNodeRuntimeEnv.mjs';
import {PACKAGE_RECEIPT_PATH}                         from './runtimeGeneration.mjs';
import {
    DESKTOP_PROFILE_RECEIPT,
    OPENCODE_HOME_CONFIG,
    codexProfileProjection,
    createAntigravityLaunchBinding,
    createCodexLaunchBinding,
    createDesktopLaunchBinding,
    createOpenCodeLaunchBinding,
    desktopProfileProjection as claudeJsonOwnedProjection,
    directJsonProperties,
    editJsonObjectProperties,
    findDirectJsonProperty,
    findJsonObjectRange,
    jsonPropertyRanges,
    normalizeJsonc,
    opencodeProfileProjection,
    recoverLaunchProfileGrants
} from './launchProfileCustody.mjs';
import {
    ManagedWorkspacePreparationError,
    WORKSPACE_ARTIFACT_STATES,
    assertNoSymlinkSegments,
    convergeJsonSetting,
    divergentArtifact,
    publishTextAtomically,
    readOptionalText
} from './residentFile.mjs';
import {KIMI_SEAT_SERVERS, generateKimiSeatConfig}                                            from './generateKimiSeatConfig.mjs';
import {ANTIGRAVITY_MEMORY_FILE, ANTIGRAVITY_MCP_WORKSPACE_FILE, generateAntigravityMcpFiles} from './generateAntigravityMcpFiles.mjs';
import {registerAntigravityProject}                                                           from './antigravityProjectRegistry.mjs';
import {classifyAntigravityRuntimeFingerprint}                                                from './probeAntigravityRuntime.mjs';
import {
    deriveAgentInstanceHome,
    deriveAgentMemoryDir
} from './deriveAgentInstanceHome.mjs';
import {
    LAUNCHER_ENTRYPOINT,
    MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS as MCP_SERVER_DESCRIPTORS,
    createManagedAgentWorkspacePlan,
    createRemoteServerMap,
    launchRowEnvNames,
    selectEnabledSeatServers
} from './managedAgentWorkspacePlan.mjs';
import {LAUNCH_GRANT_ENV_VAR, LAUNCH_ISSUER_ENV_VAR, isLaunchIdentity}                                            from './mcpLaunchAdmission.mjs';
import {
    OPENCODE_SEAT_SERVERS,
    WAKE_ENVELOPE_PLANT_FILE_NAME,
    generateOpenCodeSeatConfig,
    isUnmodifiedGeneration,
    mergeOpenCodeHomeLaunchConfig,
    renderOpenCodeLaunchRow
} from './generateOpenCodeSeatConfig.mjs';
import {SEAT_INSTRUCTION_STATES, projectSeatInstructions} from './projectSeatInstructions.mjs';
import {ensureSeatEnvFile, seatEnvFilePath}               from './seatEnvFile.mjs';
import {
    isAntigravityMemoryLoader,
    renderAboutThisLayerMd,
    renderAntigravityMemoryLoader,
    renderIdentityMd,
    renderMemoryIndexMd
} from './seatMemoryLayerTemplate.mjs';

export {createManagedAgentWorkspacePlan}                             from './managedAgentWorkspacePlan.mjs';
export {ManagedWorkspacePreparationError, WORKSPACE_ARTIFACT_STATES} from './residentFile.mjs';

const
    NEO_MCP_NAME_PREFIX      = 'neo-mjs-',
    CANONICAL_MCP_NAMES      = Object.freeze(MCP_SERVERS.map(({key}) => `${NEO_MCP_NAME_PREFIX}${key}`)),
    ANTIGRAVITY_MCP_NAMES    = new Set(CANONICAL_MCP_NAMES),
    CODEX_TRUST_OWNED_KEY    = 'projects.<managed-repo>.trust_level',
    CODEX_REMOTE_TRUST_BEGIN = '# Fleet-managed remote MCP project trust begin',
    CODEX_REMOTE_TRUST_END   = '# Fleet-managed remote MCP project trust end',
    CODEX_PROJECT_HEADER     = '# Fleet-managed Neo MCP tables: executable paths come from the installed canonical checkout; cwd/project paths stay bound to this prepared resident checkout; `enabled = false` marks a server the Fleet switches off, the others follow the seat\'s own switch.',
    // The header an earlier Fleet wrote, while the tables still carried `enabled`.
    CODEX_PROJECT_HEADER_V1  = '# Fleet-managed Neo MCP tables: executable paths come from the installed canonical checkout; cwd/project paths stay bound to this prepared resident checkout; enabled values are the current Brain projection.',
    CODEX_HOME_CONFIG        = [
        '# Fleet-owned Codex home policy. Authentication material itself is created by Codex login, never by Fleet.',
        'cli_auth_credentials_store = "file"',
        'mcp_oauth_credentials_store = "file"',
        '',
        '[features]',
        'memories = true',
        ''
    ].join('\n'),
    CLAUDE_HARNESS_TYPES     = new Set(['claude-code', 'claude-desktop']),
    CLAUDE_MEMORY_SETTING    = 'autoMemoryDirectory',
    BRIDGE_ENTRYPOINT        = 'ai/mcp/client/stdioToStreamableHttp.mjs',
    SHA256_HEX_PATTERN       = /^[a-f0-9]{64}$/,
    // A packaged runtime's organism root inside its bundle: an app bundle, or a generation's host.runtime.
    PACKAGED_ORGANISM        = path.dirname(PACKAGE_RECEIPT_PATH),
    isNeoMcpName             = name => name.startsWith(NEO_MCP_NAME_PREFIX),
    isAntigravityMcpName     = name => ANTIGRAVITY_MCP_NAMES.has(name);

/**
 * @typedef {Object} ManagedAgentWorkspacePlanInput
 * @property {{id: String, harnessType: String}} agent Closed opaque seat + harness intent.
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
 * @property {{id: String, harnessType: String}} agent Closed opaque seat + harness intent.
 * @property {String} artifactProfile Curated harness artifact profile.
 * @property {Object<String, Boolean>} mcpMatrix Complete canonical MCP enablement matrix.
 * @property {ManagedAgentWorkspaceMcpPlan[]} mcpServers Closed logical MCP plan.
 */

const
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
 * @summary Prove that one closed logical plan is internally coherent by re-deriving its canonical
 * projection from the plan's own agent, MCP-matrix, and tenant-resource inputs. This is a coherence
 * gate, not a provenance gate: it does not prove that a registry authorized those logical inputs.
 * A future cross-process plan/apply seam must authenticate that origin independently.
 * @param {ManagedAgentWorkspacePlan} plan Candidate logical plan.
 * @returns {ManagedAgentWorkspacePlan} The recursively frozen canonical projection.
 * @private
 */
function validateManagedAgentWorkspacePlan(plan) {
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
 * @summary One server's host invocation: the executable, the AgentOS root it runs from, and the entrypoint
 * arguments (Neural Link's package/Bridge cwd included).
 * @param {Object} server Logical or bound server row.
 * @param {String} agentosRuntimeRoot
 * @param {String} nodePath
 * @returns {{command: String, sourceRoot: String, args: String[]}}
 * @private
 */
function runtimeInvocation(server, agentosRuntimeRoot, nodePath) {
    return {
        command   : nodePath,
        sourceRoot: agentosRuntimeRoot,
        args      : [
            path.join(agentosRuntimeRoot, server.entrypoint),
            ...(server.key === 'neural-link' ? ['--cwd', agentosRuntimeRoot] : [])
        ]
    }
}

/**
 * @summary Binds a logical seat plan to the two explicit host roots. Local server entrypoints and
 * Neural Link's package/Bridge cwd are AgentOS-owned; target-repository ownership starts at generated
 * artifacts and harness execution, never at the MCP executable edge.
 * @param {Object} options
 * @param {ManagedAgentWorkspacePlan} options.logicalPlan
 * @param {String} options.agentosRuntimeRoot
 * @param {String} options.nodePath
 * @param {Object} options.runtime Host runtime facts.
 * @param {Object} options.residentMcpEnv Per-server resolved child environment; only slot names are rendered.
 * @returns {Object[]}
 * @private
 */
function bindManagedAgentWorkspacePlan({logicalPlan, agentosRuntimeRoot, nodePath, runtime, residentMcpEnv}) {
    const environment = deriveNodeRuntimeEnv(nodePath, runtime);

    return logicalPlan.mcpServers.map(server => ({
        ...server,
        ...(Object.keys(environment).length ? {environment: {...environment}} : {}),
        ...runtimeInvocation(server, agentosRuntimeRoot, nodePath),
        runtimeEnv        : [...new Set([...server.runtimeEnv, ...Object.keys(residentMcpEnv[server.key] || {})])],
        requiredRuntimeEnv: [...new Set([...server.requiredRuntimeEnv, ...Object.keys(residentMcpEnv[server.key] || {})])],
        secretEnv         : [...server.secretEnv],
        unsupportedReason : MCP_SERVER_DESCRIPTORS[server.key].unsupportedReason || null
    }))
}

/**
 * @summary Bind and apply one validated logical workspace plan at the host-only effect edge. This
 * function alone introduces absolute target-repo/home/AgentOS-runtime/Node paths, then preserves
 * the existing bounded effect census: `stat`/`lstat`/`access`, checkout hydration, bounded reads, `mkdir`,
 * create-only and temporary writes, atomic `rename`, `chmod(0600)`, and receipt `unlink`. It never
 * spawns a process. Completed hydration or atomic/create-only artifacts may remain after a later
 * failure; retry converges that honest partial state without exposing partial file bytes.
 *
 * The sole production caller remains `startAgentProvisioned()` through the plan/apply composer
 * below. Renderers and convergence helpers consume the same host-bound plan shape as before.
 * Canonical re-derivation proves internal coherence with the plan's own logical inputs; it does not
 * prove registry authorization or cross-process provenance. That belongs to the later authenticated
 * plan/apply envelope rather than this host edge.
 * @param {Object} options
 * @param {ManagedAgentWorkspacePlan} options.plan Closed logical plan; structural clones accepted
 *     after schema and canonical-projection coherence validation.
 * @param {String} options.targetRepoRoot Absolute provisioned target checkout path.
 * @param {String|null} [options.repoSlug=null] The checkout's repository, `<owner>/<name>`; it names
 *     the seat's instructions and is a host fact beside `targetRepoRoot`, never part of the logical plan.
 * @param {String} options.instanceRoot Absolute Fleet harness-home root.
 * @param {String|null} [options.previousInstanceRoot=null] The agents root a relocated seat's folder was
 *     copied from. Each Fleet-owned file still exactly as Fleet rendered it there is re-derived for this root.
 * @param {String|null} [options.previousAgentId=null] The id a renamed seat had when Fleet rendered its files
 *     there; `null` for the seat's own id. A rename keeps the root and changes this.
 * @param {String} options.agentosRuntimeRoot Installed AgentOS runtime root.
 * @param {String} [options.nodePath] Node executable used for installed MCP entrypoints.
 * @param {Object} [options.runtime=process] Host runtime facts for child execution mode.
 * @param {String} [options.claudeConfigRoot] Claude Desktop's shared Code-tab config root (host home by default).
 * @param {Object[]} [options.repoTrust=[]] Assignment proofs resolved by the host composer, not by the portable plan.
 * @param {Object} [options.residentMcpEnv] Per-server resolved child environment supplied at Start.
 * @param {Object} [options.remoteMcpCapability] Existing non-secret installed-adapter proof.
 * @param {Object} [options.launchAdmission] `{issuer, identity, grants}`: a Claude Desktop seat's reserved
 *     launch admission ({@link Neo.ai.services.fleet.McpLaunchAdmissionService#reserve}), which its profile
 *     rows carry. Required for that harness only.
 * @param {Object} [options.antigravityStart] Original native capability, benign environment, project registry and Git exclusion proof.
 * @param {Function} [options.hydrateWorkspace] Import-safe checkout hydration seam.
 * @param {Function} [options.deriveInstanceHome] Per-agent home derivation seam.
 * @param {Object} [options.fileSystem] Promise filesystem seam.
 * @param {Function} [options.log] Hydration logger.
 * @returns {Promise<{agentosRuntimeRoot: String, targetRepoRoot: String, instanceHome: String, mcpMatrix: Object, mcpPlan: Object[], hydration: Object, artifacts: Object[], seatInstructions: Object}>}
 *     `seatInstructions` is the decision about the seat's instruction file: `{state, reason, ignored?, homeFile?}`.
 *     Optional `repoTrust` records report file projection outcomes, never native-session acceptance.
 * @throws {ManagedWorkspacePreparationError} For invalid plans/bindings, unsafe paths, unsupported
 *     capabilities, divergent content, or effect failures.
 */
export async function applyManagedAgentWorkspacePlan(options={}) {
    try {
        return await applyManagedAgentWorkspacePlanUnchecked(options)
    } catch (error) {
        if (error instanceof ManagedWorkspacePreparationError) throw error;
        if (error instanceof RangeError) throw unsupported(error.message);

        const wrapped = new ManagedWorkspacePreparationError(
            error instanceof TypeError
                ? `prepareManagedAgentWorkspace: host apply rejected its logical plan (${error.message}).`
                : 'prepareManagedAgentWorkspace: host apply effect failed.'
        );

        wrapped.cause = error;
        throw wrapped
    }
}

/** @summary Apply validated host bindings, preserving only name references in artifacts. @private */
async function applyManagedAgentWorkspacePlanUnchecked({
    plan          : inputPlan,
    targetRepoRoot: rawTargetRepoRoot,
    repoSlug = null,
    instanceRoot: rawInstanceRoot,
    previousInstanceRoot = null,
    previousAgentId = null,
    agentosRuntimeRoot: rawAgentosRuntimeRoot,
    nodePath = process.execPath,
    runtime = process,
    claudeConfigRoot = os.homedir(),
    repoTrust = [],
    residentMcpEnv = {},
    launchAdmission = null,
    antigravityStart = null,
    hydrateWorkspace = hydrateCurrentWorktree,
    deriveInstanceHome = deriveAgentInstanceHome,
    fileSystem = fs,
    log = () => {}
} = {}) {
    const logicalPlan = validateManagedAgentWorkspacePlan(inputPlan);

    assertAbsolutePath(rawTargetRepoRoot, 'targetRepoRoot');
    assertAbsolutePath(rawInstanceRoot, 'instanceRoot');
    assertAbsolutePath(rawAgentosRuntimeRoot, 'agentosRuntimeRoot');
    assertAbsolutePath(nodePath, 'nodePath');

    const
        targetRepoRoot     = path.resolve(rawTargetRepoRoot),
        instanceRoot       = path.resolve(rawInstanceRoot),
        agentosRuntimeRoot = path.resolve(rawAgentosRuntimeRoot),
        {agent}            = logicalPlan,
        instanceHome       = deriveInstanceHome({
            instanceRoot,
            agentId    : agent.id,
            harnessType: agent.harnessType
        }),
        plan               = bindManagedAgentWorkspacePlan({
            logicalPlan,
            agentosRuntimeRoot,
            nodePath,
            runtime,
            residentMcpEnv
        }),
        previous           = previousSeatPlacement({
            previousInstanceRoot,
            previousAgentId,
            instanceRoot,
            targetRepoRoot,
            agent,
            deriveInstanceHome
        }),
        checkResidentHome  = () => assertNoSymlinkSegments({
            rootPath  : instanceRoot,
            targetPath: instanceHome,
            fileSystem,
            label     : 'resident home'
        }),
        context            = {
            agent, targetRepoRoot, instanceRoot, instanceHome, agentosRuntimeRoot, plan, previous,
            claudeConfigRoot, repoTrust, residentMcpEnv, launchAdmission, antigravityStart, fileSystem
        };

    assertAbsolutePath(instanceHome, 'instanceHome');
    if (agent.harnessType === 'antigravity') assertAntigravityStart(antigravityStart);
    if (agent.harnessType === 'claude-desktop') assertAbsolutePath(claudeConfigRoot, 'claudeConfigRoot');
    for (const server of plan.filter(row => row.enabled && row.transport === 'stdio')) {
        if (!path.isAbsolute(residentMcpEnv[server.key]?.NEO_PLANE_DATA_ROOT || '')) {
            throw unsupported(`resident '${server.key}' needs a resolved plane environment before preparation`)
        }
    }
    await checkResidentHome();

    const hydration = await hydrateWorkspace({
        mainCheckout: agentosRuntimeRoot,
        projectRoot : targetRepoRoot,
        log
    });

    await assertRealDirectory(targetRepoRoot, 'targetRepoRoot', fileSystem);
    await assertExecutablePlan({plan, nodePath, fileSystem});
    await checkResidentHome();

    const memoryArtifacts = await convergeSeatMemory(context);
    const {artifacts, antigravityProject, launchAdmissionBinding = null} = await prepareHarnessArtifacts(context);
    const trust = await convergeClaudeRepositoryTrust(context);
    trust.artifact && artifacts.push(trust.artifact);

    // the seat's own .env, in its seat folder beside the clones, where the operator adds keys
    await ensureSeatEnvFile({seatHome: path.join(instanceRoot, agent.id), fileSystem});

    artifacts.push(...memoryArtifacts);

    const seatInstructions = await convergeSeatInstructions({...context, repoSlug, log});

    seatInstructions.artifact && artifacts.push(seatInstructions.artifact);

    if (launchAdmissionBinding) {
        await recoverLaunchProfileGrants({
            managedRoot: instanceRoot, instanceHome, workspaceRoot: targetRepoRoot, binding: launchAdmissionBinding, fileSystem
        });
    }

    return {
        agentosRuntimeRoot,
        targetRepoRoot,
        instanceHome,
        mcpMatrix: {...logicalPlan.mcpMatrix},
        mcpPlan  : structuredClone(plan),
        hydration,
        artifacts,
        ...(antigravityProject ? {antigravityProject} : {}),
        seatInstructions: seatInstructions.observation,
        ...(launchAdmissionBinding ? {launchAdmissionBinding} : {}),
        ...(trust.records.length ? {repoTrust: trust.records} : {})
    }
}

/**
 * @summary Fleet workspace preparation composer: resolve the sparse-at-rest MCP matrix once,
 * project the closed logical input, plan once, then apply once. Runtime and target roots are required
 * under their semantic names; the former `mainCheckout` / `repoPath` aliases are deliberately not
 * accepted because a stale caller must fail during seat re-materialization instead of silently
 * executing AgentOS from the target repository.
 *
 * Executable MCP entrypoints deliberately resolve from `agentosRuntimeRoot`: fresh managed
 * clones have no dependencies, dependency installation/build is outside this composer, and sharing
 * another checkout's writable `node_modules` would collapse the checkout boundary. The prepared
 * `targetRepoRoot` remains the single harness cwd/project truth, while Neural Link's explicit `--cwd`
 * resolves from AgentOS because it starts the AgentOS package/Bridge. Target ignored overlays are
 * hydrated for resident workspace tooling; no resident dependency artifact is created or adopted.
 *
 * Product adapters are evidence-gated. Codex uses project TOML plus an isolated home; Claude Code
 * uses an explicit strict MCP JSON with environment-variable references; Claude Desktop uses its isolated
 * profile, whose rows start each server through Fleet's launcher and native launch admission, and retires
 * the rows earlier Fleets wrote into the Code-tab local scope. Antigravity refuses until a contained
 * per-resident MCP authority is proven.
 *
 * @param {Object}   options
 * @param {Object}   options.agent               Fleet registry agent definition.
 * @param {String}   options.targetRepoRoot      Absolute provisioned target checkout path.
 * @param {String}   options.instanceRoot        Absolute Fleet harness-home root.
 * @param {String}  [options.previousInstanceRoot] The agents root a relocated seat's folder was copied from.
 * @param {String}  [options.previousAgentId]    The id a renamed seat had there; defaults to its own.
 * @param {String}   options.agentosRuntimeRoot  Installed AgentOS runtime root.
 * @param {String}  [options.nodePath]           Node executable used for installed MCP entrypoints.
 * @param {Object}  [options.mcpTarget]          Resolved non-secret tenant target:
 *     `{kind:'tenant', credentialEnvVar, resources:{memory-core:{url},knowledge-base:{url}}}`.
 * @param {Object}  [options.remoteMcpCapability] Exact non-secret installed-adapter proof returned
 *     by `FleetLifecycleService.assertRemoteMcpCapability`.
 * @param {Function}[options.hydrateWorkspace]    Import-safe checkout hydration seam.
 * @param {Function}[options.deriveInstanceHome]  Per-agent home derivation seam.
 * @param {Function}[options.resolveMatrix]       Sparse-at-rest MCP resolver seam.
 * @param {Object}  [options.runtime=process]     Host runtime facts for child execution mode.
 * @param {String}  [options.claudeConfigRoot]    Claude Desktop's shared Code-tab config root.
 * @param {Object}  [options.residentMcpEnv]      Per-server resolved child environment supplied at Start.
 * @param {Object}  [options.launchAdmission]     A Claude Desktop seat's reserved launch admission.
 * @param {Object}  [options.antigravityStart]    Original native capability, benign environment, project registry and Git exclusion proof.
 * @param {Object[]} [options.assignedRepos=[]] Successfully prepared `{repoSlug, cloneUrl, repoPath}` entries;
 *                                              only current assignments with independently verified roots may gain trust.
 * @param {Object}  [options.fileSystem]          Promise filesystem seam.
 * @param {Function}[options.log]                 Hydration logger.
 * @returns {Promise<{agentosRuntimeRoot: String, targetRepoRoot: String, instanceHome: String, mcpMatrix: Object, mcpPlan: Object[], hydration: Object, artifacts: Object[], seatInstructions: Object}>}
 *     `seatInstructions` is the decision about the seat's instruction file: `{state, reason, ignored?, homeFile?}`.
 *     Optional `repoTrust` records report the verified assignment's file projection or refusal.
 * @throws {ManagedWorkspacePreparationError} for unsupported adapters or divergent owned content.
 * @see createManagedAgentWorkspacePlan
 * @see applyManagedAgentWorkspacePlan
 */
export async function prepareManagedAgentWorkspace({
    agent,
    resolveMatrix = resolveMcpMatrix,
    mcpTarget = null,
    assignedRepos = [],
    ...applyOptions
} = {}) {
    if (!agent || typeof agent !== 'object') {
        throw new ManagedWorkspacePreparationError("prepareManagedAgentWorkspace: 'agent' is required.");
    }

    assertNonEmptyString(agent.id, 'agent.id');
    assertNonEmptyString(agent.harnessType, 'agent.harnessType');
    if (agent.metadata?.launch) {
        throw unsupported('raw metadata.launch overrides bypass curated resident-home and MCP preparation');
    }

    let plan;
    try {
        plan = createManagedAgentWorkspacePlan({
            agent    : {
                id         : agent.id,
                harnessType: agent.harnessType,
                ...(agent.forge           ? {forge          : agent.forge}           : {}),
                ...(agent.model           ? {model          : agent.model}           : {}),
                ...(agent.reasoningEffort ? {reasoningEffort: agent.reasoningEffort} : {})
            },
            mcpMatrix: resolveMatrix(agent.mcpServers, mcpCatalogFor(agent.forge)),
            mcpTarget
        })
    } catch (error) {
        if (error instanceof ManagedWorkspacePreparationError) throw error;
        throw unsupported(error.message)
    }

    if (!Array.isArray(assignedRepos)) throw unsupported('assignedRepos must be an array of prepared checkouts');

    const assignments = new Map([agent.metadata?.repo, ...(agent.metadata?.repos || [])]
        .filter(Boolean).map(repo => [repo.repoSlug, repo])),
          repoTrust = [];

    if (CLAUDE_HARNESS_TYPES.has(agent.harnessType)) {
        for (const candidate of assignedRepos) {
            const declared = assignments.get(candidate.repoSlug),
                  proof    = declared && declared.cloneUrl === candidate.cloneUrl
                      ? await verifyAgentRepoTrust(candidate)
                      : {state: 'unverified', reason: 'the checkout is not a current repository assignment'};

            repoTrust.push({repoSlug: candidate.repoSlug, repoPath: candidate.repoPath, ...proof})
        }
    }

    return applyManagedAgentWorkspacePlan({
        ...applyOptions,
        plan,
        repoSlug: agent.metadata?.repo?.repoSlug ?? null,
        repoTrust
    })
}

/**
 * @summary Throw a `TypeError` with `message` when `condition` is falsy.
 * @param {*}      condition Guard condition.
 * @param {String} message   Exact `TypeError` message.
 * @private
 */
function assertType(condition, message) {
    if (!condition) throw new TypeError(message)
}

/**
 * @summary Assert a logical-plan or host-apply type invariant with its canonical prefix.
 * @private
 */
const
    assertPlan  = (condition, message) => assertType(condition, `createManagedAgentWorkspacePlan: ${message}`),
    assertApply = (condition, message) => assertType(condition, `applyManagedAgentWorkspacePlan: ${message}`);

/**
 * @summary Report whether two JSON-serializable values serialize identically.
 * @private
 */
function sameJson(left, right) {
    return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * @summary Report whether any valid candidate projection matches `target` under `slice`.
 * @private
 */
function matchesProjectionCandidate(candidates, slice, target) {
    return candidates.some(candidate => candidate && !candidate.invalid && sameJson(target, candidate[slice]))
}

/**
 * @summary Pick entries from an optional server map whose key satisfies `match`.
 * @private
 */
function pickMcpEntries(bag, match = isNeoMcpName) {
    return Object.fromEntries(Object.entries(bag || {}).filter(([name]) => match(name)))
}

/**
 * @summary Delete matching server keys from `target` in place and optionally merge `replacement` rows.
 * @private
 */
function stripNeoMcpKeys(target, match = isNeoMcpName, replacement = null) {
    for (const name of Object.keys(target)) if (match(name)) delete target[name];
    if (replacement) Object.assign(target, replacement)
}

/**
 * @summary Guard symlink segments under `trustedRoot`, then read UTF-8 text (`null` when absent and optional).
 * @private
 */
async function readTrustedText({filePath, trustedRoot, fileSystem, label, optional = true}) {
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label});
    return optional ? readOptionalText(filePath, fileSystem) : fileSystem.readFile(filePath, 'utf8')
}

/**
 * @summary Guard symlink segments, read optional UTF-8 text, and parse it as a plain JSON object.
 * @private
 */
async function readSafeOptionalJson({filePath, trustedRoot, ownedLabel, invalidReason, select = null, fileSystem}) {
    const source = await readTrustedText({filePath, trustedRoot, fileSystem, label: ownedLabel});
    try {
        return {source, parsed: parseOptionalJsonObject(source, select)}
    } catch {
        throw divergentArtifact(filePath, ownedLabel, invalidReason)
    }
}

/**
 * @summary Build a workspace artifact observation record and map create/update status from `isNew`.
 * @private
 */
function artifactRecord(filePath, status, ownedKeys) {
    return {path: filePath, status, ownedKeys}
}

const writtenStatus = isNew => isNew ? WORKSPACE_ARTIFACT_STATES.CREATED : WORKSPACE_ARTIFACT_STATES.UPDATED;

/**
 * @summary Return `fallback` when `promise` rejects with `ENOENT`, rethrowing all other errors.
 * @private
 */
function ignoreEnoent(promise, fallback) {
    return promise.catch(error => {
        if (error?.code === 'ENOENT') return fallback;
        throw error
    })
}

/**
 * @summary Return `targetPath` relative to `rootPath` when contained inside it, or `null` otherwise.
 * @private
 */
function relativeWithin(rootPath, targetPath) {
    const relative = path.relative(rootPath, targetPath);
    return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? null : relative
}

/**
 * @summary Promote a matched artifact observation to `UPDATED` when a follow-up step mutated it.
 * @private
 */
function markUpdatedIfMatched(artifact, changed = true) {
    if (changed && artifact?.status === WORKSPACE_ARTIFACT_STATES.MATCH) {
        artifact.status = WORKSPACE_ARTIFACT_STATES.UPDATED
    }
}

/**
 * @summary Split a bound plan into home-launched Neural Link rows, project rows, and the alternate launch-mode plan.
 * @private
 */
function partitionLaunchedPlan(plan, launchAdmission) {
    const launched = launchAdmission ? plan.filter(server => server.key === 'neural-link' && server.enabled) : [];
    return {
        launched,
        projectPlan: plan.filter(server => !launched.includes(server)),
        // the project file as the other launch mode renders it: Fleet's own, so a seat may move between the two
        formerPlan : launched.length ? plan : plan.filter(server => server.key !== 'neural-link')
    }
}

/**
 * @summary Verify launcher entrypoints and render canonical launch rows when any server is home-launched.
 * @private
 */
async function prepareLaunchedRows({agent, launched, residentMcpEnv, launchAdmission, fileSystem}) {
    if (!launched.length) return {};
    await assertLaunchEntrypoints({plan: launched, fileSystem});
    return renderDesktopLaunchRows({agent, plan: launched, residentMcpEnv, launchAdmission})
}

/**
 * @summary Build a native home launch-admission binding from the converged home config when rows were launched.
 * @private
 */
async function createHomeLaunchBinding({launched, launchAdmission, homePath, workspaceRoot, createBinding, extra, fileSystem}) {
    if (!launched.length) return null;

    return createBinding({
        identity: launchAdmission.identity, issuer: launchAdmission.issuer, workspaceRoot,
        source  : await fileSystem.readFile(homePath, 'utf8'), ...extra
    })
}

/**
 * @summary Assert that an installed executable or entrypoint exists as a file and optionally satisfies `access(mode)`.
 * @private
 */
async function assertInstalledFile(fileSystem, filePath, missingMessage, {stat = 'lstat', mode = null, accessMessage = missingMessage} = {}) {
    if (!(await fileSystem[stat](filePath).catch(() => null))?.isFile()) throw unsupported(missingMessage);
    if (mode !== null) {
        try { await fileSystem.access(filePath, mode) }
        catch { throw unsupported(accessMessage) }
    }
}

/**
 * @summary Report whether `value` is a non-null, non-array object.
 * @param {*} value Candidate value.
 * @returns {Boolean}
 * @private
 */
function isJsonObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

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
 * @summary Parse optional JSON text as a plain object and validate optional nested object values.
 * @param {String|null} source   JSON text, or `null` to default to `{}`.
 * @param {Function}   [select]  Optional `(parsed) => Array<*>` selecting nested values that must be plain objects when defined.
 * @returns {Object} Parsed plain JSON object.
 * @private
 */
function parseOptionalJsonObject(source, select = null) {
    const parsed = source === null ? {} : JSON.parse(source);

    assertType(isJsonObject(parsed), 'Expected a JSON object.');

    if (select) {
        for (const value of select(parsed)) {
            assertType(value === undefined || isJsonObject(value), 'Expected a JSON object.')
        }
    }

    return parsed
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
    assertPlan(isJsonObject(value), `'${label}' must be an object.`);

    const
        unknown = Object.keys(value).find(key => !allowedKeys.includes(key)),
        missing = requiredKeys.find(key => !Object.hasOwn(value, key));

    assertPlan(!unknown, `unknown field '${label}.${unknown}'.`);
    assertPlan(!missing, `missing field '${label}.${missing}'.`)
}

/** @private */
function assertLogicalString(value, label) {
    assertNonEmptyString(value, label, {prefix: 'createManagedAgentWorkspacePlan', ErrorType: TypeError})
}

/** @private */
function isPortableAbsolutePath(value) {
    return path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value)
}

/** @private */
async function assertRealDirectory(directoryPath, label, fileSystem) {
    const stat = await fileSystem.lstat(directoryPath).catch(() => null);

    if (!stat?.isDirectory() || stat.isSymbolicLink()) {
        throw divergentArtifact(directoryPath, label, 'expected a real resident-owned directory');
    }
}

/** @private */
async function assertExecutablePlan({plan, nodePath, fileSystem}) {
    const localEnabled = plan.filter(server => server.enabled && server.transport === 'stdio');
    if (localEnabled.length === 0) return;

    await assertInstalledFile(fileSystem, nodePath, `Node executable is absent or not a file at '${nodePath}'`, {
        stat: 'stat', mode: fsConstants.X_OK, accessMessage: `Node executable is absent or non-executable at '${nodePath}'`
    });

    for (const server of localEnabled) {
        const entrypoint = server.args[0];
        await assertInstalledFile(fileSystem, entrypoint, `enabled MCP server '${server.key}' has no installed file entrypoint at '${entrypoint}'`, {
            mode: fsConstants.R_OK, accessMessage: `enabled MCP server '${server.key}' has no readable installed entrypoint at '${entrypoint}'`
        })
    }
}

/**
 * @summary Converge the selected harness's owned workspace and MCP carrier.
 * @returns {Promise<{artifacts: Object[], antigravityProject?: Object, launchAdmissionBinding?: Object|null}>} Artifacts and optional native project/launch bindings.
 * @private
 */
async function prepareHarnessArtifacts(params) {
    const {agent, targetRepoRoot, instanceRoot, instanceHome, launchAdmission, antigravityStart, fileSystem} = params;

    switch (agent.harnessType) {
        case 'codex':
        case 'codex-desktop':
            return prepareCodexArtifacts(params);
        case 'kimi-code':
            return {artifacts: await prepareKimiArtifacts(params)};
        case 'opencode':
        case 'opencode-desktop':
            return prepareOpenCodeArtifacts(params);
        case 'claude-code':
            return {artifacts: await prepareClaudeJsonArtifact(params)};
        case 'claude-desktop':
            return prepareClaudeDesktopArtifacts(params);
        case 'antigravity': {
            const generated = await prepareAntigravityArtifacts({...params, processEnvironment: antigravityStart.processEnvironment});
            if (generated.residuals.length) throw unsupported('Antigravity profile contains unowned invokers; resolve them before Start');
            const workspace = await convergeAntigravityWorkspaceMcp({
                targetRepoRoot, instanceHome, mcpServers: generated.mcpServers,
                exclusion: antigravityStart.exclusion, fileSystem
            });
            const loader = {
                      filePath       : path.join(targetRepoRoot, ANTIGRAVITY_MEMORY_FILE),
                      desiredContent : renderAntigravityMemoryLoader({identity: launchAdmission.identity, memoryDir: deriveAgentMemoryDir({instanceRoot, agentId: agent.id})}),
                      ownedProjection: wholeFileOwnedProjection, ownedLabel: 'Antigravity memory loader',
                      trustedRoot    : targetRepoRoot, fileSystem
                  },
                  memoryLoader = await refreshAntigravityMemoryLoader(loader) ?? await convergeTextArtifact(loader);
            const project = await registerAntigravityProject({
                registryDirectory   : antigravityStart.registryDirectory,
                profileDirectory    : instanceHome, projectRoot: targetRepoRoot, name: agent.id,
                projectMcpAllowRules: generated.projectMcpAllowRules, fileSystem,
                writeAtomic         : (file, content, options) => writeFileAtomic(file, content, {...options, fsModule: fileSystem})
            });
            return {
                artifacts             : [...generated.artifacts, ...workspace, memoryLoader],
                launchAdmissionBinding: generated.launchAdmissionBinding,
                antigravityProject    : {id: project.projectId, name: project.projectName, root: project.projectRoot}
            }
        }
        default:
            throw unsupported(`harness '${agent.harnessType}' has no workspace adapter`);
    }
}

/** @summary Require the original Start's measured app identity and explicit host bindings before hydration. @private */
function assertAntigravityStart(context) {
    const capability = context?.capability;
    if (capability?.harnessType !== 'antigravity' || capability.nativeRuntime?.available !== true ||
        !classifyAntigravityRuntimeFingerprint(capability.nativeRuntime.fingerprints).available ||
        !path.isAbsolute(capability.binaryPath || '') || capability.binaryPath !== capability.launchBinaryPath ||
        !path.isAbsolute(context.registryDirectory || '') || !path.isAbsolute(context.processEnvironment?.HOME || '')) {
        throw unsupported('Antigravity requires a measured installed app and the original Start host context')
    }
}

/**
 * @summary The home a harness reads its user-scope files from: Codex Desktop nests its `CODEX_HOME`
 * inside the instance home, every other harness uses the instance home itself.
 * @param {String} harnessType
 * @param {String} instanceHome
 * @returns {String}
 * @private
 */
function harnessHomeRoot(harnessType, instanceHome) {
    return harnessType === 'codex-desktop' ? path.join(instanceHome, 'codex-home') : instanceHome
}

/**
 * @summary Converges the seat's maintainer instructions in its harness home (`projectSeatInstructions`
 * decides the file and its text). The file changes with every Skills release, so it is converged against
 * a receipt of Fleet's last write rather than as create-only content; a person's edit still refuses the
 * start. When the seat stops taking the file, Fleet retires the copy it wrote, so stale rules never load
 * beside the checkout's own. The decision travels in the preparation result as `observation`.
 * @param {Object} options
 * @returns {Promise<{artifact: Object|null, observation: Object}>}
 * @private
 */
async function convergeSeatInstructions({agent, targetRepoRoot, instanceRoot, instanceHome, repoSlug, fileSystem, log}) {
    const
        ownedLabel  = 'seat instructions',
        receiptPath = path.join(instanceHome, '.neo-fleet-seat-instructions.json'),
        projection  = await projectSeatInstructions({
            harnessType: agent.harnessType,
            homeRoot   : harnessHomeRoot(agent.harnessType, instanceHome),
            repoSlug,
            targetRepoRoot,
            memoryDir  : deriveAgentMemoryDir({instanceRoot, agentId: agent.id}),
            fileSystem
        }),
        observation = {
            state : projection.state,
            reason: projection.reason,
            ...(projection.ignored ? {ignored: projection.ignored} : {})
        };

    if (projection.state === SEAT_INSTRUCTION_STATES.PROJECTED) {
        return {
            artifact: await convergeTextArtifact({
                filePath       : projection.filePath,
                desiredContent : projection.content,
                ownedProjection: wholeFileOwnedProjection,
                ownedLabel,
                trustedRoot    : instanceHome,
                fileSystem,
                receiptPath
            }),
            observation
        }
    }

    log(`${ownedLabel} ${projection.state}: ${projection.reason}`);

    if (!projection.filePath) return {artifact: null, observation};

    const retired = await retireReceiptBoundFile({
        filePath    : projection.filePath, receiptPath, trustedRoot: instanceHome, fileSystem, ownedLabel,
        editedReason: 'edited after Fleet wrote it, and the seat no longer takes it'
    });

    return {
        artifact   : retired.artifact,
        observation: retired.unreceipted ? {...observation, homeFile: `kept: ${projection.filePath} was not written by Fleet`} : observation
    }
}

/**
 * @summary Creates the seat-owned memory folder and fills only missing Codex/Antigravity birth files. Claude's
 * `autoMemoryDirectory` pins the same folder; Kimi and OpenCode scaffold through their generators.
 * Imported and bearer-authored files stay untouched. A relocated Claude pin follows the seat.
 * @param {Object}      options
 * @param {Object}      options.agent          Fleet registry agent definition.
 * @param {String}      options.targetRepoRoot Absolute provisioned target checkout path.
 * @param {String}      options.instanceRoot   Absolute Fleet agents root.
 * @param {Object|null} options.previous       The relocated seat's previous placement ({@link previousSeatPlacement}).
 * @param {Object}      options.fileSystem     Promise filesystem seam.
 * @returns {Promise<Object[]>} The directory, birth files or Claude settings artifacts.
 * @private
 */
async function convergeSeatMemory({agent, targetRepoRoot, instanceRoot, previous, fileSystem}) {
    if (agent.harnessType === 'kimi-code' || agent.harnessType === 'opencode' || agent.harnessType === 'opencode-desktop') {
        const legacyDir = path.join(deriveAgentInstanceHome({instanceRoot, agentId: agent.id, harnessType: agent.harnessType}), 'memory');

        await assertNoSymlinkSegments({rootPath: instanceRoot, targetPath: legacyDir, fileSystem, label: 'legacy seat memory'});

        const entries = await ignoreEnoent(fileSystem.readdir(legacyDir), []);

        if (entries.length) {
            throw divergentArtifact(legacyDir, 'seat memory', 'legacy harness memory must be moved into the seat memory folder before preparation')
        }
    }

    const memoryDir = deriveAgentMemoryDir({instanceRoot, agentId: agent.id}),
          artifacts = [await ensureDirectoryArtifact(memoryDir, instanceRoot, fileSystem, {mode: 0o700})];

    if (CLAUDE_HARNESS_TYPES.has(agent.harnessType)) {
        artifacts.push(await convergeJsonSetting({
            filePath     : path.join(targetRepoRoot, '.claude', 'settings.local.json'),
            key          : CLAUDE_MEMORY_SETTING,
            value        : memoryDir,
            previousValue: previous && deriveAgentMemoryDir({instanceRoot: previous.instanceRoot, agentId: previous.agentId}),
            trustedRoot  : targetRepoRoot,
            fileSystem
        }));
    } else if (agent.harnessType === 'codex' || agent.harnessType === 'codex-desktop' || agent.harnessType === 'antigravity') {
        for (const [name, content] of [
            ['MEMORY.md', renderMemoryIndexMd({harness: agent.harnessType})],
            ['identity.md', renderIdentityMd()],
            ['about-this-layer.md', renderAboutThisLayerMd({harness: agent.harnessType})]
        ]) {
            artifacts.push(await convergeTextArtifact({
                filePath       : path.join(memoryDir, name), desiredContent: content,
                ownedProjection: createOnlyOwnedProjection, ownedLabel: 'create-only bearer memory layer',
                trustedRoot    : memoryDir, fileSystem
            }));
        }
    }

    return artifacts
}

/**
 * @summary Converge a Codex seat's project MCP tables and its Codex home. The `enabled` lines are
 * converged first ({@link convergeCodexProjectSwitches}): the Fleet switches servers off in the
 * project layer and leaves the others to the seat's own switch, which writes the home.
 *
 * A seat with a reserved launch admission starts Neural Link through Fleet's launcher, because the Bridge
 * token that server presents expires an hour after it is minted and the launcher redeems a fresh one at
 * every launch. That table carries the grant, so it lives in the seat's home config, outside every checkout,
 * and the project file leaves it out ({@link convergeCodexHomeLaunchTables}).
 * @param {Object} options
 * @param {Object} [options.residentMcpEnv] Resolved resident values, for the launcher row's placement.
 * @param {Object} [options.launchAdmission] `{issuer, identity, grants}` reserved for this Start.
 * @returns {Promise<{artifacts: Object[], launchAdmissionBinding: Object|null}>} The project, home and
 *     memories rows, and the binding of the home's capability-bearing tables when a server is launched.
 * @private
 */
async function prepareCodexArtifacts({agent, targetRepoRoot, instanceHome, plan, previous, residentMcpEnv = {}, launchAdmission = null, fileSystem}) {
    const
        {launched, projectPlan, formerPlan} = partitionLaunchedPlan(plan, launchAdmission),
        projectPath                         = path.join(targetRepoRoot, '.codex', 'config.toml'),
        legacyContent                       = renderCodexProjectConfig(localizePlan(plan)),
        runtimePrevious                     = previousNodeRuntimePlan(plan),
        placementPrevious                   = previousPlacementPlan(plan),
        vocabularyPrevious                  = [projectPlan, formerPlan, placementPrevious].flatMap(previousVocabularyPlans),
        homeRoot                            = harnessHomeRoot(agent.harnessType, instanceHome),
        homePath                            = path.join(homeRoot, 'config.toml'),
        memoriesPath                        = path.join(homeRoot, 'memories'),
        remote                              = plan.some(server => server.target === 'tenant'),
        artifacts                           = [];
    const switched = await convergeCodexProjectSwitches({
        filePath   : projectPath,
        plan,
        instanceHome,
        adapter    : agent.harnessType,
        trustedRoot: targetRepoRoot,
        fileSystem
    });
    const contextSeed = await readCodexContextSeed({targetRepoRoot, projectPath, homePath, instanceHome, fileSystem});

    artifacts.push(...await convergeTransportArtifact({
        filePath              : projectPath,
        desiredContent        : contextSeed + renderCodexProjectConfig(projectPlan),
        legacyContent,
        placementLegacyContent: [placementPrevious, ...vocabularyPrevious, formerPlan]
            .filter(Boolean).map(rows => renderCodexProjectConfig(rows)),
        runtimeLegacyContent     : runtimePrevious && renderCodexProjectConfig(runtimePrevious),
        runtimeLegacyStdioContent: runtimePrevious && renderCodexProjectConfig(localizePlan(runtimePrevious)),
        priorRuntimeContent      : existing => {
            const prior = priorPackagedCodexRuntime(existing, plan);

            // the launched shape too: a seat whose Neural Link runs through the launcher renders `projectPlan`
            return prior ? [projectPlan, plan, ...vocabularyPrevious, formerPlan].filter(Boolean).map(rows => renderCodexProjectConfig(rebindRuntime(rows, prior))) : []
        },
        ownedProjection: projectCodexOwnedProjection,
        mergeTransport : mergeCodexTransport,
        adapter        : agent.harnessType,
        instanceHome,
        remote,
        ownedLabel     : 'mcp_servers.\"neo-mjs-*\"',
        trustedRoot    : targetRepoRoot,
        fileSystem
    }));

    if (contextSeed && artifacts[0].status !== WORKSPACE_ARTIFACT_STATES.CREATED) {
        await publishTextAtomically({
            filePath: projectPath,
            content : contextSeed + await fileSystem.readFile(projectPath, 'utf8'),
            fileSystem
        });
        artifacts[0].status = WORKSPACE_ARTIFACT_STATES.UPDATED
    }

    markUpdatedIfMatched(artifacts[0], switched);

    const homeArtifact = await convergeTextArtifact({
        filePath       : homePath,
        desiredContent : CODEX_HOME_CONFIG,
        ownedProjection: codexHomeOwnedProjection,
        ownedLabel     : 'cli_auth_credentials_store,mcp_oauth_credentials_store,features.memories',
        trustedRoot    : instanceHome,
        fileSystem
    });

    markUpdatedIfMatched(homeArtifact, await convergeCodexRemoteTrust({
        filePath: homePath,
        repoPath: targetRepoRoot,
        // the block names the checkout's real path as it was then, so both spellings are Fleet's
        previousRepoPaths: previous ? [previous.targetRepoRoot, await fileSystem.realpath(previous.targetRepoRoot).catch(() => null)] : [],
        remote,
        trustedRoot      : instanceHome,
        fileSystem
    }));
    markUpdatedIfMatched(homeArtifact, await convergeCodexSeatSettings({filePath: homePath, agent, trustedRoot: instanceHome, fileSystem}));

    const launchRows = await prepareLaunchedRows({agent, launched, residentMcpEnv, launchAdmission, fileSystem});

    markUpdatedIfMatched(homeArtifact, await convergeCodexHomeLaunchTables({
        filePath: homePath,
        tables  : Object.entries(launchRows).map(([name, row]) => renderCodexMcpTable({
            name, enabled: true, command: row.command, args: row.args, environment: row.env, runtimeEnv: []
        })).join('\n\n'),
        trustedRoot: instanceHome,
        fileSystem
    }));

    artifacts.push(homeArtifact, await ensureDirectoryArtifact(memoriesPath, instanceHome, fileSystem));

    return {
        artifacts,
        launchAdmissionBinding: await createHomeLaunchBinding({
            launched, launchAdmission, homePath, workspaceRoot: targetRepoRoot,
            createBinding: createCodexLaunchBinding, extra: {codexHome: homeRoot}, fileSystem
        })
    };
}

/**
 * @summary Converge the `neo-mjs-*` tables of a Codex home config to the launcher tables of this Start; every
 * other line stays the seat's. The tables carry a grant minted per Start, so they change on every Start: a
 * receipt beside the config records the projection Fleet wrote, and only a projection it recorded may be
 * replaced. A seat with nothing launched has its recorded tables retired.
 * @param {Object} options
 * @param {String} options.filePath    The Codex home `config.toml`, converged just before.
 * @param {String} options.tables      The desired launcher tables, empty when nothing is launched.
 * @param {String} options.trustedRoot The root no path segment may leave by a symlink.
 * @param {Object} options.fileSystem  Promise filesystem seam.
 * @returns {Promise<Boolean>} Whether Fleet changed the file.
 * @private
 */
async function convergeCodexHomeLaunchTables({filePath, tables, trustedRoot, fileSystem}) {
    const
        ownedLabel = 'mcp_servers."neo-mjs-*"',
        result     = await convergeReceiptedProjection({
            filePath, receiptPath: path.join(path.dirname(filePath), CODEX_LAUNCH_RECEIPT), receiptLabel: 'launch receipt',
            ownedLabel, trustedRoot, fileSystem, requireExisting: true,
            parseSource    : source => ({actual: codexProfileProjection(source)}),
            resolveDesired : () => ({desired: codexProfileProjection(tables || '')}),
            invalidReason  : 'invalid Codex home config',
            divergentReason: 'Fleet-owned Codex home tables differ from what Fleet last wrote',
            renderContent  : ({source, actual, desired, desiredHash}) => {
                // A table's `enabled` line is the seat's own switch: it moves into the new table, and a table holding only
                // the switch merges into it rather than leaving a second header behind. A table that retires leaves its
                // switch behind on its own, so the opt-out still holds when the table returns.
                const switches = {};
                let   output   = source;

                for (const name of new Set([...Object.keys(actual), ...Object.keys(desired)])) {
                    const table = findTomlMcpTable(output, name);
                    if (!table) continue;
                    const line = table.value.split('\n').slice(1).find(entry => /^\s*enabled\s*=/.test(entry));
                    if (line) switches[name] = line.trim();
                    output = output.slice(0, table.start) + output.slice(table.end)
                }

                const retiredSwitches = Object.keys(switches).filter(name => !(name in desired))
                    .map(name => `[mcp_servers."${name}"]\n${switches[name]}`);

                output = output.replace(/\n{3,}/g, '\n\n').replace(/\s*$/, '\n');
                if (tables) {
                    output += '\n' + tables.replace(/^\[mcp_servers\."([^"]+)"\]$/gm, (header, name) => switches[name] ? `${header}\n${switches[name]}` : header) + '\n'
                }
                if (retiredSwitches.length) output += '\n' + retiredSwitches.join('\n\n') + '\n';

                let written;
                try { written = hashContent(JSON.stringify(codexProfileProjection(output))) } catch { written = null }
                if (written !== desiredHash) {
                    throw divergentArtifact(filePath, ownedLabel, 'the Codex home config would not read back as the tables Fleet writes')
                }

                return output
            }
        });

    return result.status !== WORKSPACE_ARTIFACT_STATES.MATCH
}

/**
 * @summary Writes the seat's declared model and reasoning effort into its Codex home config, replacing whatever
 * value it held, so the next thread starts on them. Every other key and comment stays as it is, and a file that
 * cannot be written that way is refused unchanged ({@link module:ai/services/fleet/codexConfigToml.applyCodexSeatSettings}).
 * @param {Object} options
 * @param {String} options.filePath    The Codex home `config.toml`, converged just before.
 * @param {Object} options.agent       The seat's record, read for `model` and `reasoningEffort`.
 * @param {String} options.trustedRoot The root no path segment may leave by a symlink.
 * @param {Object} options.fileSystem  Promise filesystem seam.
 * @returns {Promise<Boolean>} Whether Fleet changed the file.
 * @private
 */
async function convergeCodexSeatSettings({filePath, agent, trustedRoot, fileSystem}) {
    if (!agent.model && !agent.reasoningEffort) return false;

    const source = await readTrustedText({filePath, trustedRoot, fileSystem, label: 'model,model_reasoning_effort', optional: false});

    let next;

    try {
        next = applyCodexSeatSettings(source, agent)
    } catch (error) {
        // a file Fleet cannot write without changing anything else is refused as it stands, and Start says why
        throw divergentArtifact(filePath, 'model,model_reasoning_effort', error.message)
    }

    if (next === source) return false;

    await publishTextAtomically({filePath, content: next, fileSystem});

    return true
}

/**
 * @summary Bootstrap the selected repository's Codex context policy without owning it thereafter.
 * Either explicit project/home key preserves the resident's whole policy. Only the two documented
 * positive integer defaults are seeded; MCP, provider and permission settings are never copied.
 * @param {Object} options Explicit project/home paths and the bounded promise filesystem seam.
 * @returns {Promise<String>} Root TOML prefix, or an empty string when no seed is applicable.
 * @private
 */
async function readCodexContextSeed({targetRepoRoot, projectPath, homePath, instanceHome, fileSystem}) {
    const keys       = ['model_context_window', 'model_auto_compact_token_limit'];
    const readPolicy = async (filePath, trustedRoot) => {
        const source = await readTrustedText({filePath, trustedRoot, fileSystem, label: 'Codex context policy'});
        if (source === null) return {};

        try {
            return parseToml(source)
        } catch {
            throw divergentArtifact(filePath, 'Codex context policy', 'invalid TOML')
        }
    };

    for (const [filePath, root] of [[projectPath, targetRepoRoot], [homePath, instanceHome]]) {
        const policy = await readPolicy(filePath, root);
        if (keys.some(key => Object.hasOwn(policy, key))) return ''
    }

    const templatePath = path.join(targetRepoRoot, '.codex', 'config.template.toml');
    const template     = await readPolicy(templatePath, targetRepoRoot);
    const entries      = keys.filter(key => Object.hasOwn(template, key)).map(key => [key, template[key]]);

    if (entries.some(([, value]) => !Number.isSafeInteger(value) || value <= 0)) {
        throw divergentArtifact(templatePath, 'Codex context policy', 'context defaults must be positive safe integers')
    }

    return entries.length
        ? '# Initial context defaults from this repository; subsequent settings are resident-owned.\n' +
            entries.map(([key, value]) => `${key} = ${value}`).join('\n') + '\n\n'
        : '';
}

/** @private */
async function prepareClaudeJsonArtifact({agent, instanceHome, plan, fileSystem}) {
    const
        filePath           = path.join(instanceHome, 'mcp-config.json'),
        runtimePrevious    = previousNodeRuntimePlan(plan),
        renderPrevious     = previous => renderClaudeJsonContent({agent, plan: previousPlacementPlan(previous), interpolateEnv: true, placement: false}),
        render             = rows => renderClaudeJsonContent({agent, plan: rows, interpolateEnv: true}),
        vocabularyPrevious = previousVocabularyPlans(plan)
            .flatMap(rows => [rows, previousNodeRuntimePlan(rows)].filter(Boolean));

    return convergeTransportArtifact({
        filePath,
        desiredContent           : render(plan),
        legacyContent            : render(localizePlan(plan)),
        placementLegacyContent   : [renderPrevious(plan), runtimePrevious && render(runtimePrevious), ...vocabularyPrevious.map(render)].filter(Boolean),
        runtimeLegacyContent     : runtimePrevious && renderPrevious(runtimePrevious),
        runtimeLegacyStdioContent: runtimePrevious && renderPrevious(localizePlan(runtimePrevious)),
        ownedProjection          : claudeJsonOwnedProjection,
        mergeTransport           : (existing, desired, names) => mergeJsonTransport(existing, desired, 'mcpServers', names),
        adapter                  : agent.harnessType,
        instanceHome,
        remote                   : plan.some(server => server.target === 'tenant'),
        ownedLabel               : 'mcpServers.neo-mjs-*',
        trustedRoot              : instanceHome,
        fileSystem
    })
}

/**
 * @summary Render Claude Code MCP JSON with native HTTP and stdio env references. The exact prior
 * Desktop shape is retained only to recognize and retire Fleet's old profile rows.
 * @private
 */
function renderClaudeJsonContent({agent, plan, interpolateEnv, legacyDesktop = false, placement = true}) {
    const servers = {};

    for (const server of plan) {
        if (!server.enabled) continue;

        if (server.transport === 'streamable-http') {
            if (legacyDesktop) {
                servers[server.name] = {
                    command: server.command,
                    ...(server.environment ? {env: {...server.environment}} : {}),
                    args   : [
                        path.join(server.sourceRoot, BRIDGE_ENTRYPOINT),
                        '--url',
                        server.url,
                        '--token-env',
                        server.credentialEnvVar
                    ]
                }
            } else {
                servers[server.name] = {
                    type   : 'http',
                    url    : server.url,
                    headers: {Authorization: `Bearer \${${server.credentialEnvVar}}`}
                }
            }
            continue
        }

        const
            env      = {...server.environment},
            envNames = interpolateEnv
                ? new Set(placement ? server.runtimeEnv : [...server.requiredRuntimeEnv, ...server.secretEnv])
                : server.requiredRuntimeEnv;

        for (const name of envNames) {
            if (interpolateEnv) {
                const required = server.requiredRuntimeEnv.includes(name) || server.secretEnv.includes(name);
                env[name] = `\${${name}${placement && !required ? ':-' : ''}}`;
            } else if (name === 'NEO_AGENT_IDENTITY') {
                env[name] = agent.id;
            } else {
                throw unsupported(`Claude Desktop has no secret-free representation for runtime env '${name}'`);
            }
        }

        servers[server.name] = {command: server.command, args: server.args, env};
    }

    return JSON.stringify({mcpServers: servers}, null, 2) + '\n'
}

/**
 * @summary Converge a managed Desktop seat's Neo MCP rows into its own profile, so every Code session of that
 * Desktop has them, whatever folder it opened. Desktop starts a profile row's child with a
 * stripped environment, so each enabled server's row runs Fleet's launcher with that server's reserved grant
 * ({@link renderDesktopLaunchRows}). Then the rows an earlier Fleet wrote into the Code-tab local scope are
 * retired. Start prepares only while the seat's Desktop is stopped, so no Desktop writes the profile meanwhile.
 * @param {Object} options Explicit host roots, the bound plan, the resident values and the reserved admission.
 * @returns {Promise<{artifacts: Object[], launchAdmissionBinding: Object}>} Profile/local-scope observations and launch binding.
 * @private
 */
async function prepareClaudeDesktopArtifacts({agent, targetRepoRoot, instanceHome, plan, claudeConfigRoot, residentMcpEnv, launchAdmission, fileSystem}) {
    if (!launchAdmission?.issuer || !launchAdmission.grants || !launchAdmission.identity) {
        throw unsupported('Claude Desktop profile rows need a reserved native launch admission')
    }

    await assertLaunchEntrypoints({plan, fileSystem});

    const desired = renderDesktopLaunchRows({agent, plan, residentMcpEnv, launchAdmission}),
          profile = await convergeDesktopProfile({agent, instanceHome, plan, desired, fileSystem}),
          retired = await retireClaudeLocalScope({targetRepoRoot: await fileSystem.realpath(targetRepoRoot), instanceHome, claudeConfigRoot, fileSystem});

    return {
        artifacts             : [profile, retired],
        launchAdmissionBinding: createDesktopLaunchBinding({rows: desired, identity: launchAdmission.identity, issuer: launchAdmission.issuer})
    }
}

/**
 * @summary One profile row per enabled server: Fleet's launcher, the server it starts, and literally the
 * validated forge login, the Node runtime env, the resident server's plane placement, the issuer's origin
 * and the server's grant. Every value a row leaves out is redeemed at launch
 * ({@link launchRowEnvNames}), so the profile holds no PAT, plane bearer or signing key.
 * @param {Object} options
 * @returns {Object} Canonical `neo-mjs-*` rows.
 * @private
 */
function renderDesktopLaunchRows({agent, plan, residentMcpEnv, launchAdmission}) {
    // the login the grants were reserved for, never the Fleet id: a custom id may differ from it
    const {identity} = launchAdmission;

    if (!isLaunchIdentity(identity)) {
        throw unsupported(`agent '${agent.id}' has no valid forge login for its profile rows`)
    }

    const rows = {};

    for (const server of plan) {
        if (!server.enabled) continue;

        const
            capability = launchAdmission.grants[server.key],
            resolved   = residentMcpEnv[server.key] || {};

        if (!capability) throw unsupported(`enabled MCP server '${server.key}' has no reserved launch grant`);

        rows[server.name] = {
            command: server.command,
            args   : [path.join(server.sourceRoot, LAUNCHER_ENTRYPOINT), '--server', server.key],
            env    : {
                ...server.environment,
                NEO_AGENT_IDENTITY: identity,
                ...Object.fromEntries(launchRowEnvNames(server).placement
                    .filter(name => typeof resolved[name] === 'string')
                    .map(name => [name, resolved[name]])),
                [LAUNCH_ISSUER_ENV_VAR]: launchAdmission.issuer,
                [LAUNCH_GRANT_ENV_VAR] : capability
            }
        }
    }

    return canonicalize(rows)
}

/**
 * @summary Prepare Antigravity's contained profile invokers without enabling the workspace adapter.
 * The caller must establish a contained workspace-config exclusion/tracked-file proof before writing
 * `.agents/mcp_config.json`; this preparer deliberately has no Git subprocess boundary.
 * @param {Object} options
 * @param {Object} options.agent
 * @param {String} options.instanceHome Antigravity's isolated Electron user-data directory.
 * @param {String} options.targetRepoRoot Canonical original workspace selected for this Start.
 * @param {Object[]} options.plan Bound canonical MCP rows.
 * @param {Object} options.residentMcpEnv Resolved resident child environments.
 * @param {Object} options.launchAdmission Reserved, per-server launch grants.
 * @param {Object} options.processEnvironment Explicit benign Start-selected process environment.
 * @param {Object} options.fileSystem Promise filesystem seam.
 * @returns {Promise<Object>} Profile invokers, complete workspace rows, permission rules, and residual files.
 * @private
 */
export async function prepareAntigravityArtifacts({agent, instanceHome, targetRepoRoot, plan, residentMcpEnv, launchAdmission, fileSystem,
    processEnvironment}) {
    const
        rows                   = renderDesktopLaunchRows({agent, plan, residentMcpEnv, launchAdmission}),
        generated              = generateAntigravityMcpFiles({profileHome: instanceHome, rows, processEnvironment}),
        launchAdmissionBinding = createAntigravityLaunchBinding({instanceHome, workspaceRoot: targetRepoRoot,
            identity: launchAdmission.identity, issuer: launchAdmission.issuer, files: generated.files}),
        artifacts      = [],
        residuals      = [],
        generatedNames = new Set(Object.keys(generated.mcpServers).filter(name => !generated.mcpServers[name].disabled)),
        invokerReceipt = key => path.join(instanceHome, `.neo-fleet-antigravity-${key}.json`);

    await ensureDirectoryArtifact(path.join(instanceHome, '.neo-fleet-mcp'), instanceHome, fileSystem, {mode: 0o700});

    for (const name of ANTIGRAVITY_MCP_NAMES) {
        if (generatedNames.has(name)) continue;

        const key      = name.slice(NEO_MCP_NAME_PREFIX.length),
              filePath = path.join(instanceHome, '.neo-fleet-mcp', `${key}.sh`),
              retired  = await retireReceiptBoundFile({
                  filePath, receiptPath: invokerReceipt(key), trustedRoot: instanceHome, fileSystem,
                  ownedLabel  : 'Antigravity profile invoker',
                  editedReason: 'edited after Fleet wrote it, and server is now disabled'
              });

        retired.artifact && artifacts.push(retired.artifact);
        retired.unreceipted && residuals.push({path: filePath, reason: 'kept: no Fleet receipt'})
    }

    for (const file of generated.files) {
        const key         = path.basename(file.path, '.sh');
        const observation = await convergeTextArtifact({
            filePath       : file.path,
            desiredContent : file.content,
            ownedProjection: wholeFileOwnedProjection,
            ownedLabel     : `Antigravity profile invoker ${key}`,
            trustedRoot    : instanceHome,
            fileSystem,
            receiptPath    : invokerReceipt(key)
        });

        await fileSystem.chmod(file.path, 0o600);
        artifacts.push(observation)
    }

    artifacts.push(await convergeAntigravityAppStorage({instanceHome, fileSystem}));

    return {artifacts, mcpServers: generated.mcpServers, projectMcpAllowRules: generated.projectMcpAllowRules, residuals, launchAdmissionBinding}
}

/**
 * @summary Suppress Antigravity's in-seat electron-updater per profile (`<instanceHome>/app_storage.json`).
 * Antigravity's `StorageManager` reads `app_storage.json` as a flat JSON map of string values alongside
 * runtime UI settings (`hubSurfaceColor`, `wcv-*`) and treats an absent `autoCheckForUpdates` key as
 * enabled (`"true"`). Fleet owns only the `autoCheckForUpdates` key (`"false"`), preserving every other
 * profile key and failing closed on symlinks, non-object JSON, or non-boolean-string `autoCheckForUpdates` values.
 * @param {Object} options
 * @param {String} options.instanceHome Antigravity's isolated user-data directory.
 * @param {Object} [options.fileSystem] Promise filesystem seam.
 * @returns {Promise<Object>} Convergence observation for `<instanceHome>/app_storage.json`.
 */
export async function convergeAntigravityAppStorage({instanceHome, fileSystem = fs}) {
    const
        filePath         = path.join(instanceHome, 'app_storage.json'),
        ownedLabel       = 'Antigravity app_storage.json (autoCheckForUpdates)',
        {source, parsed} = await readSafeOptionalJson({
            filePath, trustedRoot: instanceHome, ownedLabel, invalidReason: 'invalid Antigravity app_storage.json', fileSystem
        }),
        current           = parsed.autoCheckForUpdates;

    if (current !== undefined && current !== 'false' && current !== 'true') {
        throw divergentArtifact(filePath, ownedLabel, 'unexpected autoCheckForUpdates value')
    }

    if (source !== null && current === 'false') {
        return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.MATCH, ownedLabel)
    }

    const desired = JSON.stringify({...parsed, autoCheckForUpdates: 'false'}, null, 2) + '\n';

    await writeManagedFile({
        filePath, content: desired, isNew: source === null, trustedRoot: instanceHome, label: ownedLabel, fileSystem, ensureCreateMode: true
    });
    return artifactRecord(filePath, writtenStatus(source === null), ownedLabel)
}

/**
 * @summary Merge canonical Antigravity MCP rows while retaining every non-Neo workspace setting.
 * Existing Neo rows may be replaced only when they match the requested rows or the supplied last-write
 * receipt projection; malformed configuration and unreceipted divergence fail closed.
 * @param {String|null} source Existing workspace JSON, or null when absent.
 * @param {Object} desiredServers Complete canonical `neo-mjs-*` server map.
 * @param {Object} [recordedServers] Exact Neo server projection from Fleet's last-write receipt.
 * @returns {String} Merged JSON with a trailing newline.
 */
export function mergeAntigravityWorkspaceMcpConfig(source, desiredServers, recordedServers = {}) {
    let parsed;

    try {
        parsed = parseOptionalJsonObject(source, obj => [obj.mcpServers])
    } catch {
        throw new TypeError('Antigravity workspace MCP config is not a JSON object.')
    }

    const
        existing      = parsed.mcpServers || {},
        expectedNames = [...ANTIGRAVITY_MCP_NAMES].sort(),
        desiredNames  = isJsonObject(desiredServers) ? Object.keys(desiredServers).sort() : [],
        owned         = pickMcpEntries(existing, isAntigravityMcpName),
        recordedOwned = pickMcpEntries(recordedServers, isAntigravityMcpName);

    if (!isDeepStrictEqual(desiredNames, expectedNames)) {
        throw new TypeError('Antigravity workspace MCP config requires every canonical Neo server row.')
    }

    if (Object.keys(owned).length && !isDeepStrictEqual(canonicalize(owned), canonicalize(desiredServers)) &&
        !isDeepStrictEqual(canonicalize(owned), canonicalize(recordedOwned))) {
        throw new TypeError('Antigravity workspace MCP config has divergent Neo rows.')
    }

    parsed.mcpServers = {...existing};
    stripNeoMcpKeys(parsed.mcpServers, isAntigravityMcpName, desiredServers);

    return JSON.stringify(parsed, null, 2) + '\n'
}

/**
 * @summary Publish neutral MCP rows only after the host's exact checkout exclusion/tracked-file proof.
 * The receipt owns the canonical row projection, so unrelated workspace customizations remain editable.
 * @param {Object} options Explicit checkout/profile, generated rows, and host exclusion receipt.
 * @returns {Promise<Object[]>} Workspace and optional projection-receipt observations.
 */
export async function convergeAntigravityWorkspaceMcp({targetRepoRoot, instanceHome, mcpServers, exclusion, fileSystem = fs}) {
    const relativePath = ANTIGRAVITY_MCP_WORKSPACE_FILE;
    if (!path.isAbsolute(targetRepoRoot || '') || !path.isAbsolute(instanceHome || '') ||
        exclusion?.verified !== true || exclusion.repoRoot !== path.resolve(targetRepoRoot) ||
        !isDeepStrictEqual(exclusion.paths, [relativePath, ANTIGRAVITY_MEMORY_FILE])) {
        throw unsupported('Antigravity workspace MCP needs an exact host Git exclusion proof before writing')
    }

    const filePath    = path.join(targetRepoRoot, relativePath),
          receiptPath = path.join(instanceHome, '.neo-fleet-antigravity-workspace.json'),
          adapter     = 'antigravity';
    await assertNoSymlinkSegments({rootPath: targetRepoRoot, targetPath: filePath, fileSystem, label: 'Antigravity workspace MCP'});
    await assertNoSymlinkSegments({rootPath: instanceHome, targetPath: receiptPath, fileSystem, label: 'Antigravity workspace receipt'});
    const existing = await readOptionalText(filePath, fileSystem);
    let   owned    = {};
    if (existing !== null) {
        try {
            owned = pickMcpEntries(JSON.parse(existing).mcpServers, isAntigravityMcpName)
        } catch {
            throw transportDivergence(filePath, 'Antigravity workspace MCP', 'invalid JSON')
        }
    }
    const receipt  = await readTransportReceipt({receiptPath, adapter, filePath, fileSystem}),
          recorded = receipt?.projectionSha256 === hashProjection(owned) ? owned : {},
          desired  = mergeAntigravityWorkspaceMcpConfig(existing, mcpServers, recorded),
          status   = existing === null ? WORKSPACE_ARTIFACT_STATES.CREATED
              : isDeepStrictEqual(canonicalize(owned), canonicalize(mcpServers))
                  ? WORKSPACE_ARTIFACT_STATES.MATCH : WORKSPACE_ARTIFACT_STATES.UPDATED,
          artifacts = [artifactRecord(filePath, status, 'canonical Antigravity MCP rows')];

    if (status !== WORKSPACE_ARTIFACT_STATES.MATCH) {
        await writeManagedFile({
            filePath, content: desired, isNew: existing === null, trustedRoot: targetRepoRoot, label: 'Antigravity workspace MCP', fileSystem
        });
        artifacts.push(await convergeTransportReceipt({
            receiptPath, adapter, filePath, projectionSha256: hashProjection(mcpServers), fileSystem, instanceHome
        }))
    }
    return artifacts
}

/**
 * @summary Prove the files the profile rows start: the launcher for every enabled row, and for a tenant row
 * the stdio bridge it hands to.
 * @private
 */
async function assertLaunchEntrypoints({plan, fileSystem}) {
    for (const server of plan.filter(row => row.enabled)) {
        for (const relative of [LAUNCHER_ENTRYPOINT, ...(server.target === 'tenant' ? [BRIDGE_ENTRYPOINT] : [])]) {
            const file = path.join(server.sourceRoot, relative);
            await assertInstalledFile(fileSystem, file, `enabled MCP server '${server.key}' has no installed launch entrypoint at '${file}'`)
        }
    }
}

/**
 * @summary Converge the owned `neo-mjs-*` rows of the Desktop profile; every other key stays the operator's.
 * Rows count as Fleet's when the receipt recorded them, or when they are exactly a projection an earlier
 * Fleet wrote before receipts. Anything else refuses before a byte changes. The receipt names the new rows
 * before the profile does and keeps the old ones admissible, so a preparation interrupted between the two
 * writes converges on its next run.
 * @param {Object} options
 * @returns {Promise<Object>} Profile convergence observation.
 * @private
 */
async function convergeDesktopProfile({agent, instanceHome, plan, desired, fileSystem}) {
    return convergeReceiptedProjection({
        filePath      : path.join(instanceHome, 'claude_desktop_config.json'),
        receiptPath   : path.join(instanceHome, DESKTOP_PROFILE_RECEIPT),
        receiptVersion: 2, receiptLabel: 'profile receipt', ownedLabel: 'mcpServers.neo-mjs-*',
        trustedRoot   : instanceHome, fileSystem, recordEmptyMatch: true,
        parseSource   : source => {
            const parsed = parseOptionalJsonObject(source, obj => [obj.mcpServers]);
            return {actual: claudeJsonOwnedProjection(JSON.stringify(parsed)), context: parsed}
        },
        resolveDesired       : () => ({desired}),
        isFormerProjection   : actual => isFormerDesktopProjection({agent, plan, actual}),
        invalidReason        : 'invalid Claude Desktop profile',
        divergentReason      : 'Fleet-owned profile rows differ from what Fleet last wrote',
        concurrentWriteReason: 'changed during preparation; quit the seat\'s Claude Desktop and start it again',
        renderContent        : ({context: parsed}) => {
            stripNeoMcpKeys(parsed.mcpServers ??= {}, isNeoMcpName, desired);
            return JSON.stringify(parsed, null, 2) + '\n'
        }
    })
}

/**
 * @summary Whether profile rows are exactly a projection Fleet wrote before profile receipts existed, so a
 * seat moved by an earlier Fleet converges instead of refusing.
 * @private
 */
function isFormerDesktopProjection({agent, plan, actual}) {
    const legacyPlan = previousPlacementPlan(plan).map(server => ({...server, enabled: server.enabled &&
        !server.requiredRuntimeEnv.some(name => server.secretEnv.includes(name))}));
    const candidates = [legacyPlan, localizePlan(legacyPlan)];
    const previous   = previousNodeRuntimePlan(legacyPlan);

    if (previous) candidates.push(previous, localizePlan(previous));

    return candidates.some(candidate => isDeepStrictEqual(actual, claudeJsonOwnedProjection(renderClaudeJsonContent({
        agent, plan: candidate, interpolateEnv: false, legacyDesktop: true
    }))))
}

/**
 * @summary Retire the `neo-mjs-*` rows an earlier Fleet wrote into the shared Code-tab config under the managed
 * clone. The profile rows replace them, and a duplicate would mask whichever Desktop prefers. Only rows exactly
 * as the receipt recorded them go; anything else refuses, naming the file, and foreign projects, trust and
 * toggles stay as they are. The changed bytes are backed up first and a concurrent rewrite refuses.
 * @param {Object} options Explicit clone, profile and config root.
 * @returns {Promise<Object>} Local-scope retirement observation.
 * @private
 */
async function retireClaudeLocalScope({targetRepoRoot, instanceHome, claudeConfigRoot, fileSystem}) {
    const
        filePath         = path.join(claudeConfigRoot, '.claude.json'),
        receiptPath      = path.join(instanceHome, '.neo-fleet-claude-project.json'),
        ownedLabel       = 'projects.<managed-clone>.mcpServers.neo-mjs-*',
        retired          = artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.MATCH, `${ownedLabel} retired`),
        {source, parsed} = await readSafeOptionalJson({
            filePath, trustedRoot: claudeConfigRoot, ownedLabel, invalidReason: 'invalid Claude local config', fileSystem,
            select: obj => [obj.projects, obj.projects?.[targetRepoRoot], obj.projects?.[targetRepoRoot]?.mcpServers]
        }),
        actual           = claudeJsonOwnedProjection(JSON.stringify(parsed.projects?.[targetRepoRoot] || {}));

    if (Object.keys(actual).length) {
        const recorded = await readContentReceipt({receiptPath, filePath, trustedRoot: instanceHome, fileSystem});

        if (recorded !== hashContent(JSON.stringify(actual))) {
            throw divergentArtifact(filePath, ownedLabel, 'Code-tab rows differ from what Fleet wrote; remove them from the managed clone\'s project, then start again')
        }

        stripNeoMcpKeys(parsed.projects[targetRepoRoot].mcpServers);

        await backupAndPublishJson({
            filePath, instanceHome, backupName: '.neo-fleet-claude-backup.json', backupLabel: 'Claude config backup',
            ownedLabel, source, parsed,
            conflictReason: 'changed during preparation; retry after the config writer settles',
            fileSystem
        });
        retired.status = WORKSPACE_ARTIFACT_STATES.UPDATED
    }

    await removeReceiptFile({receiptPath, trustedRoot: instanceHome, label: 'content receipt', fileSystem});

    return retired
}

/**
 * @summary Project verified repository assignments into Claude's documented project-trust file.
 * This owns only absent `hasTrustDialogAccepted` values; explicit distrust and all other fields stay
 * resident-owned. A projection is file evidence, never proof that a native session consumed it. Legacy
 * `.config.json` storage is left untouched until its native import contract is established.
 * @param {Object} options
 * @param {Object} options.agent The prepared harness classification.
 * @param {String} options.instanceHome The isolated harness home.
 * @param {String} options.claudeConfigRoot Desktop's host config root.
 * @param {Object[]} options.repoTrust Current assignment proofs, computed before host apply.
 * @param {Object} options.fileSystem Promise filesystem seam.
 * @returns {Promise<{artifact: Object|null, records: Object[]}>} Per-repository projection observations.
 * @private
 */
async function convergeClaudeRepositoryTrust({agent, instanceHome, claudeConfigRoot, repoTrust, fileSystem}) {
    if (!CLAUDE_HARNESS_TYPES.has(agent.harnessType)) return {artifact: null, records: []};

    const records  = repoTrust.map(record => ({...record})),
          verified = records.filter(record => record.state === 'verified');

    if (!verified.length) return {artifact: null, records};

    const cli        = agent.harnessType === 'claude-code',
          configRoot = cli ? instanceHome : claudeConfigRoot,
          filePath   = path.join(configRoot, '.claude.json'),
          legacyPath = path.join(configRoot, ...(cli ? [] : ['.claude']), '.config.json'),
          ownedLabel = 'assigned repository workspace trust';

    if (await ignoreEnoent(fileSystem.lstat(legacyPath), null)) {
        verified.forEach(record => Object.assign(record, {state: 'unverified', reason: 'legacy Claude config storage requires a native trust witness'}));
        return {artifact: null, records}
    }

    const {source, parsed} = await readSafeOptionalJson({
        filePath, trustedRoot: configRoot, ownedLabel, invalidReason: 'invalid Claude project config', fileSystem,
        select: obj => [obj.projects, ...verified.map(({root}) => obj.projects?.[root])]
    });

    let changed = false;

    for (const record of verified) {
        const value = parsed.projects?.[record.root]?.hasTrustDialogAccepted;

        if (value === undefined) {
            const project = (parsed.projects ??= {})[record.root] ??= {};
            project.hasTrustDialogAccepted = true;
            record.state = 'projected';
            changed = true
        } else if (value === true || value === false) {
            record.state = value ? 'trusted' : 'distrusted'
        } else {
            Object.assign(record, {state: 'unverified', reason: 'the existing trust value is not a boolean'})
        }
    }

    if (changed) {
        await backupAndPublishJson({
            filePath, instanceHome, backupName: '.neo-fleet-claude-trust-backup.json', backupLabel: ownedLabel,
            ownedLabel, source, parsed, dirMode: 0o700, targetDir: configRoot,
            conflictReason: 'changed during trust preparation; retry after the config writer settles',
            fileSystem
        })
    }

    return {
        artifact: artifactRecord(filePath, changed ? WORKSPACE_ARTIFACT_STATES.UPDATED : WORKSPACE_ARTIFACT_STATES.MATCH, ownedLabel),
        records
    }
}

/**
 * @summary Render current, legacy-transport, runtime-legacy, prior-env-placement, and rehomed file sets
 * shared by Kimi and OpenCode seat preparation.
 * @private
 */
function renderSeatConfigSets({agent, instanceRoot, targetRepoRoot, instanceHome, agentosRuntimeRoot, plan, allPlan = plan, extraLegacyPlans = [], previous, catalog, generate, extraOptions}) {
    if (selectEnabledSeatServers(catalog, allPlan, NEO_MCP_NAME_PREFIX).length === 0) {
        throw unsupported(`harness '${agent.harnessType}' has no enabled MCP servers to wire`)
    }

    const
        servers       = selectEnabledSeatServers(catalog, plan, NEO_MCP_NAME_PREFIX),
        remoteServers = createRemoteServerMap(plan),
        environment   = allPlan[0].environment,
        optionsAt     = placement => ({
            agentosRuntimeRoot,
            targetRepoRoot: placement.targetRepoRoot,
            seatEnvFile   : seatEnvFilePath(path.join(placement.instanceRoot, placement.agentId ?? agent.id)),
            memoryDir     : deriveAgentMemoryDir({instanceRoot: placement.instanceRoot, agentId: placement.agentId ?? agent.id}),
            nodeBinary    : allPlan[0].command,
            servers,
            ...extraOptions(placement)
        }),
        options       = optionsAt({targetRepoRoot, instanceHome, instanceRoot}),
        legacyEnv     = {seatEnvFile: path.join(targetRepoRoot, '.env')},
        renderFiles   = (overrides = {}, {base = options, remote = true, withEnv = true} = {}) => generate({
            ...base, ...overrides,
            ...(environment ? {environment: withEnv ? environment : {}} : {}),
            ...(remote ? {remoteServers} : {})
        }).files,
        extraLegacy   = extraLegacyPlans.flatMap(legacyPlan => {
            const legacyServers = selectEnabledSeatServers(catalog, legacyPlan, NEO_MCP_NAME_PREFIX),
                  legacyOpts    = {servers: legacyServers, allowEmptyServers: legacyServers.length === 0};
            return [renderFiles(legacyOpts), renderFiles(legacyOpts, {remote: false}), renderFiles({...legacyOpts, ...legacyEnv})]
        });

    return {
        options,
        files                  : renderFiles(),
        legacyFiles            : renderFiles({}, {remote: false}),
        runtimeLegacyFiles     : environment && renderFiles({}, {withEnv: false}),
        runtimeLegacyStdioFiles: environment && renderFiles({}, {remote: false, withEnv: false}),
        placementLegacyFiles   : [
            renderFiles(legacyEnv),
            renderFiles(legacyEnv, {remote: false}),
            ...(environment ? [renderFiles(legacyEnv, {withEnv: false})] : []),
            ...extraLegacy
        ],
        previousFiles          : previous && rehomeFiles(
            renderFiles({}, {base: optionsAt(previous)}),
            previous,
            {targetRepoRoot, instanceHome}
        )
    }
}

async function prepareKimiArtifacts(params) {
    const sets = renderSeatConfigSets({
        ...params,
        catalog     : KIMI_SEAT_SERVERS,
        generate    : generateKimiSeatConfig,
        extraOptions: placement => ({kimiHome: placement.instanceHome})
    });

    return convergeSeatConfigFiles({
        ...sets, repoPath: params.targetRepoRoot, instanceHome: params.instanceHome, memoryDir: sets.options.memoryDir, fileSystem: params.fileSystem,
        policies: [
            {match: /config\.toml$/, ownedProjection: source => scanKimiOwnedToml(source).projection, relocatableLines: source => scanKimiOwnedToml(source).lines, ownedLabel: 'default_permission_mode,default_model,[[permission.rules]],[[hooks]]'},
            {match: /\.kimi-code\/mcp\.json$/, ownedProjection: claudeJsonOwnedProjection, relocatableLines: source => linesStartingWithin(source, jsonPropertyRanges(source, ['mcpServers'], isNeoMcpName)), ownedLabel: 'mcpServers."neo-mjs-*"', transport: {adapter: 'kimi-code', containerName: 'mcpServers'}},
            {match: /hooks\/identityAnchorHook\.mjs$/, ownedProjection: wholeFileOwnedProjection, relocatableLines: everyLine, ownedLabel: 'generated identity-anchor hook'}
        ]
    });
}

/**
 * Birth an OpenCode seat's full artifact set from `generateOpenCodeSeatConfig` — same split as
 * the Kimi branch: generator content, composer convergence, matrix-narrowed servers, create-only
 * bearer memory layer. The wake-envelope boot hook is emitted into the instance home (fully
 * Fleet-owned; divergence fails closed per the generated-artifact posture).
 * @private
 */
async function prepareOpenCodeArtifacts(params) {
    const
        {agent, targetRepoRoot, instanceHome, agentosRuntimeRoot, plan, residentMcpEnv = {}, launchAdmission = null, fileSystem} = params,
        {launched, projectPlan, formerPlan} = partitionLaunchedPlan(plan, launchAdmission),
        sets        = renderSeatConfigSets({
            ...params,
            plan            : projectPlan,
            allPlan         : plan,
            extraLegacyPlans: [formerPlan],
            catalog         : OPENCODE_SEAT_SERVERS,
            generate        : generateOpenCodeSeatConfig,
            extraOptions    : placement => ({
                seatHome         : placement.instanceHome,
                allowEmptyServers: launched.length > 0,
                wakeHookPath     : path.join(placement.instanceHome, 'write-wake-envelope.mjs'),
                // `deriveHarnessLaunchSpec` points `XDG_CONFIG_HOME` at `instanceHome`, so the plant lands
                // where the seat's first OpenCode process loads plugins before the boot hook runs.
                wakePlantPath    : path.join(placement.instanceHome, 'opencode', 'plugins', WAKE_ENVELOPE_PLANT_FILE_NAME)
            })
        });
    const
        plantFile  = sets.files.find(file => file.path === sets.options.wakePlantPath),
        rest       = sets.files.filter(file => file.path !== sets.options.wakePlantPath),
        legacyRest = sets.legacyFiles.filter(file => file.path !== sets.options.wakePlantPath),
        artifacts  = [
            ...await convergeSeatConfigFiles({
                ...sets, files: rest, legacyFiles: legacyRest, repoPath: targetRepoRoot, instanceHome, memoryDir: sets.options.memoryDir, fileSystem,
                policies: [
                    {match: /opencode\.jsonc$/, ownedProjection: opencodeJsoncOwnedProjection, relocatableLines: opencodeJsoncRelocatableLines, ownedLabel: 'mcp."neo-mjs-*",instructions', transport: {adapter: 'opencode', containerName: 'mcp'}},
                    {match: /write-wake-envelope\.mjs$/, ownedProjection: wholeFileOwnedProjection, relocatableLines: everyLine, ownedLabel: 'generated wake-envelope boot hook'}
                ]
            }),
            ...await convergeWakeEnvelopePlant({plantFile, instanceHome, fileSystem})
        ],
        projectPath = path.join(targetRepoRoot, 'opencode.jsonc');

    if (await refreshOpenCodePackagedPermission({filePath: projectPath, runtimeRoot: agentosRuntimeRoot, trustedRoot: targetRepoRoot, fileSystem})) {
        markUpdatedIfMatched(artifacts.find(artifact => artifact.path === projectPath))
    }

    const
        homePath      = path.join(instanceHome, OPENCODE_HOME_CONFIG),
        rawLaunchRows = await prepareLaunchedRows({agent, launched, residentMcpEnv, launchAdmission, fileSystem}),
        launchRows    = Object.fromEntries(Object.entries(rawLaunchRows).map(([name, row]) => [name, renderOpenCodeLaunchRow(row)])),
        homeArtifact  = await convergeOpenCodeHomeLaunch({filePath: homePath, launchRows, trustedRoot: instanceHome, fileSystem});

    homeArtifact && artifacts.push(homeArtifact);

    return {
        artifacts,
        launchAdmissionBinding: await createHomeLaunchBinding({
            launched, launchAdmission, homePath, workspaceRoot: targetRepoRoot,
            createBinding: createOpenCodeLaunchBinding, extra: {opencodeConfigDir: path.dirname(homePath)}, fileSystem
        })
    }
}

/**
 * @summary Converge the `neo-mjs-*` launcher rows of an OpenCode home config (`<instanceHome>/opencode/opencode.jsonc`)
 * under a projection receipt, preserving resident home settings and non-`neo-mjs-*` servers.
 * @private
 */
async function convergeOpenCodeHomeLaunch({filePath, launchRows, trustedRoot, fileSystem}) {
    return convergeReceiptedProjection({
        filePath, receiptPath: path.join(path.dirname(filePath), OPENCODE_LAUNCH_RECEIPT), receiptLabel: 'launch receipt',
        ownedLabel    : 'mcp."neo-mjs-*"', trustedRoot, fileSystem,
        skipWhenAbsent: !Object.keys(launchRows).length, skipEmptyMatch: true, chmodOnMatch: 0o600,
        parseSource   : source => ({actual: source === null || source.trim() === '' ? {} : opencodeProfileProjection(source)}),
        resolveDesired: ({source}) => {
            const content = mergeOpenCodeHomeLaunchConfig(source, launchRows);
            return {desired: opencodeProfileProjection(content), content}
        },
        invalidReason  : 'invalid OpenCode home config',
        divergentReason: 'Fleet-owned OpenCode home rows differ from what Fleet last wrote'
    })
}

/**
 * @summary Refresh stale packaged-runtime organism entries (`.../Contents/Resources/organism/**`) inside
 * `permission.external_directory` of a project `opencode.jsonc` without disturbing comments or operator grants.
 * @private
 */
async function refreshOpenCodePackagedPermission({filePath, runtimeRoot, trustedRoot, fileSystem}) {
    const
        posixOrganism = PACKAGED_ORGANISM.replace(/\\/g, '/'),
        normalized    = path.posix.normalize(runtimeRoot.replace(/\\/g, '/')).replace(/(.)\/+$/, '$1');

    if (!normalized.endsWith('/' + posixOrganism)) return false;

    const source = await readTrustedText({filePath, trustedRoot, fileSystem, label: 'permission.external_directory', optional: false});
    const root   = findJsonObjectRange(source);
    const perm   = root && findDirectJsonProperty(source, root, 'permission');
    const ext    = perm && source[perm.valueStart] === '{'
        ? findDirectJsonProperty(source, {start: perm.valueStart, end: perm.valueEnd}, 'external_directory')
        : null;

    if (!ext || source[ext.valueStart] !== '{') return false;

    const
        suffix     = `/${posixOrganism}/**`,
        desiredKey = `${normalized}/**`,
        extRange   = {start: ext.valueStart, end: ext.valueEnd},
        props      = directJsonProperties(source, extRange),
        stale      = props.filter(entry => entry.key.endsWith(suffix) && entry.key !== desiredKey),
        hasDesired = props.some(entry => entry.key === desiredKey);

    if (!stale.length) return false;

    const
        replaceKey = hasDesired ? null : stale[0],
        removeKeys = new Set((hasDesired ? stale : stale.slice(1)).map(entry => entry.key)),
        output     = editJsonObjectProperties(source, extRange, props, {
            ...(replaceKey ? {rename: new Map([[replaceKey.key, JSON.stringify(desiredKey)]])} : {}),
            remove: removeKeys
        });

    parseJsonLike(output);
    await publishTextAtomically({filePath, content: output, fileSystem});
    return true
}

/**
 * @summary Converge the wake-envelope plant under its OWN rule, because the general text-artifact rule
 * cannot express provenance.
 *
 * `convergeTextArtifact` is create-or-refuse: it replaces nothing. That is right for a config a person
 * edits and wrong for the plant, which the Fleet owns outright and rewrites whenever the Brain's copy
 * changes — so without this, the FIRST plant edit after provisioning is refused on every seat, because
 * the file on disk is an earlier generation and a bare byte-compare cannot tell an earlier generation
 * from a hand edit. Nothing is clobbered here either: a file that is not a pristine generation (see
 * `isUnmodifiedGeneration`) is refused exactly as any other divergent Fleet-owned content is, and the
 * refusal names the file. The two outcomes are distinguishable in the receipt, which is the point —
 * `UPDATED` says "the Fleet moved its own file forward", `DIVERGENT` says "a person did".
 * @private
 */
async function convergeWakeEnvelopePlant({plantFile, instanceHome, fileSystem}) {
    if (!plantFile) return [];

    const label    = 'generated wake-envelope plant',
          existing = await readTrustedText({filePath: plantFile.path, trustedRoot: instanceHome, fileSystem, label});

    if (existing === plantFile.content) return [artifactRecord(plantFile.path, WORKSPACE_ARTIFACT_STATES.MATCH, label)];

    if (existing !== null && !isUnmodifiedGeneration(existing)) {
        throw divergentError(
            `prepareManagedAgentWorkspace: refusing to overwrite a hand-edited wake-envelope plant at '${plantFile.path}'. ` +
            'A plant carrying a generation marker that matches its own body is an earlier Fleet generation and is replaced; ' +
            'one without is a person\'s, and reconciling it is theirs to do.',
            {path: plantFile.path, ownedKeys: label, reason: 'hand-edited plant: no generation marker, or its marker does not match its body'}
        )
    }

    await fileSystem.mkdir(path.dirname(plantFile.path), {recursive: true});
    await publishTextAtomically({filePath: plantFile.path, content: plantFile.content, fileSystem});

    return [artifactRecord(plantFile.path, writtenStatus(existing === null), label)]
}

/**
 * Converge a generator's emission list against the workspace: each file lands under the policy
 * its path matches (Fleet-owned projection, fail-closed on divergence) or falls through to the
 * create-only bearer default — an existing file of ANY content reports MATCH untouched (the
 * seat's own authorship is never a divergence), an absent file is created from the template.
 * A relocated seat's `previousFiles` (the generator's rendering at its previous home) move first.
 * @private
 */
async function convergeSeatConfigFiles({files, legacyFiles, runtimeLegacyFiles, runtimeLegacyStdioFiles, placementLegacyFiles, previousFiles, repoPath, instanceHome, memoryDir, fileSystem, policies}) {
    const artifacts = [];

    for (const file of files) {
        const
            contentAt         = list => list?.find(entry => entry.path === file.path)?.content,
            policy            = policies.find(entry => entry.match.test(file.path)),
            legacyContent     = contentAt(legacyFiles),
            placementContents = (placementLegacyFiles || []).map(contentAt).filter(Boolean),
            common            = {
                filePath       : file.path,
                desiredContent : file.content,
                ownedProjection: policy ? policy.ownedProjection : createOnlyOwnedProjection,
                ownedLabel     : policy ? policy.ownedLabel      : 'create-only bearer memory layer',
                trustedRoot    : file.path.startsWith(memoryDir + path.sep) ? memoryDir
                    : file.path.startsWith(repoPath + path.sep) ? repoPath : instanceHome,
                fileSystem
            },
            relocationCandidates = policy ? [contentAt(previousFiles), ...(!policy.transport ? placementContents : [])].filter(Boolean) : [];
        let moved = false;

        for (const previousContent of relocationCandidates) {
            if (await relocateGeneratedText({...common, previousContent, relocatableLines: policy.relocatableLines})) {
                moved = true;
                break
            }
        }
        const converged = policy?.transport
            ? await convergeTransportArtifact({
                ...common,
                legacyContent,
                runtimeLegacyContent     : contentAt(runtimeLegacyFiles),
                runtimeLegacyStdioContent: contentAt(runtimeLegacyStdioFiles),
                placementLegacyContent   : placementContents,
                mergeTransport           : (existing, desired, names) => mergeJsonTransport(existing, desired, policy.transport.containerName, names),
                adapter                  : policy.transport.adapter,
                instanceHome,
                remote                   : file.content !== legacyContent
            })
            : [await convergeTextArtifact(common)];

        markUpdatedIfMatched(converged[0], moved);

        artifacts.push(...converged)
    }

    return artifacts;
}

/**
 * @summary Moves one generated file with its relocated seat. When the file's Fleet-owned projection is
 * still exactly the generator's rendering at the previous home, each generated line that changed between
 * the two renderings is replaced by its new line, but only inside the ranges the policy owns
 * (`relocatableLines`). The same line anywhere else, in an entry the operator added for instance, stays
 * as it was. Nothing is written unless the result projects to the current rendering; then convergence
 * decides, as on any Start.
 * @param {Object}   options
 * @param {String}   options.filePath         The file at the seat's current home.
 * @param {String}   options.previousContent  The generator's rendering at the previous home.
 * @param {String}   options.desiredContent   Its rendering here.
 * @param {Function} options.ownedProjection  The file's Fleet-owned projection.
 * @param {Function} options.relocatableLines `(source, {previousContent, desiredContent}) => Set<Number>`, the
 *     indexes of the lines the Fleet owns in `source`.
 * @param {String}   options.trustedRoot      The root no path segment may leave by a symlink.
 * @param {Object}   options.fileSystem       Promise filesystem seam.
 * @returns {Promise<Boolean>} Whether the file was rewritten.
 * @private
 */
async function relocateGeneratedText({filePath, previousContent, desiredContent, ownedProjection, relocatableLines, trustedRoot, fileSystem}) {
    const
        existing   = await readTrustedText({filePath, trustedRoot, fileSystem, label: 'relocated seat file'}),
        projectsTo = (source, rendering) => sameJson(ownedProjection(source), ownedProjection(rendering));

    if (existing === null || projectsTo(existing, desiredContent) || !projectsTo(existing, previousContent)) return false;

    const
        before = previousContent.split('\n'),
        after  = desiredContent.split('\n'),
        moves  = new Map();

    if (before.length !== after.length) return false;

    for (const [index, line] of before.entries()) {
        if (line === after[index]) continue;
        // one previous line rendered two ways has no single new line
        if (moves.has(line) && moves.get(line) !== after[index]) return false;

        moves.set(line, after[index])
    }

    const
        owned     = relocatableLines(existing, {previousContent, desiredContent}),
        relocated = existing.split('\n').map((line, index) => owned.has(index) ? moves.get(line) ?? line : line).join('\n');

    if (!projectsTo(relocated, desiredContent)) return false;

    await publishTextAtomically({filePath, content: relocated, fileSystem});

    return true
}

/**
 * @summary Brings an Antigravity memory loader up to date while it is still a Fleet rendering ({@link
 * isAntigravityMemoryLoader}). A seat move, a rename, a new login or a newer loader text changes what Fleet
 * renders, so such a file is replaced. Any other content is left to the convergence, which refuses it.
 * @param {Object} loader The convergence's `{filePath, desiredContent, ownedLabel, trustedRoot, fileSystem}`.
 * @returns {Promise<Object|null>} The `updated` artifact, or `null` when the convergence should decide.
 */
export async function refreshAntigravityMemoryLoader({filePath, desiredContent, ownedLabel, trustedRoot, fileSystem}) {
    const existing = await readOptionalText(filePath, fileSystem);

    if (existing === null || existing === desiredContent || !isAntigravityMemoryLoader(existing)) return null;

    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label: ownedLabel});
    await publishTextAtomically({filePath, content: desiredContent, fileSystem});

    return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.UPDATED, ownedLabel)
}

/**
 * @summary Where a moved seat's paths pointed before its folder was copied: the previous root's harness home
 * under the seat's previous id, and its checkout when that sat inside the seat's folder (one outside it did
 * not move). A root move keeps the id and a rename keeps the root. `null` without a previous root, or when
 * neither the root nor the id changed.
 * @param {Object}      options
 * @param {String|null} options.previousInstanceRoot The agents root the seat's folder was copied from.
 * @param {String|null} [options.previousAgentId]    The id the seat had there; `null` for its own.
 * @param {String}      options.instanceRoot         This agents root, resolved.
 * @param {String}      options.targetRepoRoot       This checkout, resolved.
 * @param {Object}      options.agent                The plan's `{id, harnessType}`.
 * @param {Function}    options.deriveInstanceHome   Per-agent home derivation seam.
 * @returns {{agentId: String, instanceRoot: String, instanceHome: String, targetRepoRoot: String}|null}
 * @private
 */
function previousSeatPlacement({previousInstanceRoot, previousAgentId = null, instanceRoot, targetRepoRoot, agent, deriveInstanceHome}) {
    if (previousInstanceRoot === null) return null;

    assertAbsolutePath(previousInstanceRoot, 'previousInstanceRoot');

    const
        root    = path.resolve(previousInstanceRoot),
        agentId = previousAgentId ?? agent.id,
        inSeat  = relativeWithin(path.join(instanceRoot, agent.id), targetRepoRoot);

    if (root === instanceRoot && agentId === agent.id) return null;

    return {
        agentId,
        instanceRoot  : root,
        instanceHome  : deriveInstanceHome({instanceRoot: root, agentId, harnessType: agent.harnessType}),
        targetRepoRoot: inSeat === null ? targetRepoRoot : path.join(root, agentId, inSeat)
    }
}

/**
 * @summary Re-addresses a generator's rendering at a seat's previous placement to the files it becomes at
 * the current one, so each rendering pairs with its current file.
 * @param {Object[]} files     `{path, content}` rendered for the previous placement.
 * @param {Object}   previous  `{targetRepoRoot, instanceHome}` there.
 * @param {Object}   current   `{targetRepoRoot, instanceHome}` here.
 * @returns {Object[]}
 * @private
 */
function rehomeFiles(files, previous, current) {
    return files.map(file => {
        for (const key of ['targetRepoRoot', 'instanceHome']) {
            const relative = relativeWithin(previous[key], file.path);
            if (relative !== null) return {...file, path: path.join(current[key], relative)}
        }

        return file
    })
}

/**
 * The create-only projection: existing bearer-authored content is never a divergence.
 * @private
 */
function createOnlyOwnedProjection() {
    return null;
}

/**
 * The whole-file projection for fully Fleet-owned generated artifacts (hook scripts): any
 * content drift — a hand-edit or a stale template generation — fails closed and loud.
 * @private
 */
function wholeFileOwnedProjection(source) {
    return source;
}

/**
 * @summary Scan Kimi `config.toml` once for Fleet-owned scalars, array-of-tables blocks, and relocatable line indices.
 * Harness-owned additions the seat's first login writes (provider tables) sit outside the projection.
 * @private
 */
function scanKimiOwnedToml(source) {
    const result = {blocks: [], scalars: {}},
          lines  = new Set();
    let   current = null;

    source.split(/\r?\n/).forEach((line, index) => {
        const trimmed = line.trim();

        if (/^\[\[[^\]]+\]\]$/.test(trimmed)) {
            current = [trimmed];
            result.blocks.push(current);
            lines.add(index);
            return
        }
        if (/^\[[^\]]+\]$/.test(trimmed)) { current = null; return }
        if (current) {
            lines.add(index);
            if (trimmed && !trimmed.startsWith('#')) current.push(trimmed);
            return
        }

        const scalar = trimmed.match(/^(default_permission_mode|default_model)\s*=\s*(.*)$/);
        if (scalar) {
            lines.add(index);
            if (scalar[2]) result.scalars[scalar[1]] = scalar[2].trim()
        }
    });

    return {projection: canonicalize(result), lines}
}

/**
 * The Fleet-owned surface of a generated `opencode.jsonc`: the `neo-mjs-*` MCP entries plus the
 * `instructions` array (the memory-layer load wiring). Resident additions outside those keys are
 * free. Legal JSONC comments and trailing commas are normalized only for comparison; the source
 * bytes themselves remain resident-owned outside Fleet's narrow MCP replacements.
 * @private
 */
function opencodeJsoncOwnedProjection(source) {
    let parsed;
    try {
        parsed = parseJsonLike(source);
    } catch {
        return {__invalidJson: true};
    }

    const result = {instructions: parsed?.instructions},
          mcp    = pickMcpEntries(parsed?.mcp);

    if (Object.keys(mcp).length) result.mcp = mcp;

    return canonicalize(result);
}

/**
 * @summary The lines of a generated `opencode.jsonc` a relocation may move: the `neo-mjs-*` MCP entries, the
 * `instructions`, and the `external_directory` grants the Fleet wrote for the seat's own folders (the keys
 * its rendering at the previous home has and its current rendering no longer does). An entry the operator
 * added stays theirs, however much it resembles a Fleet one.
 * @param {String} source
 * @param {Object} renderings `{previousContent, desiredContent}`.
 * @returns {Set<Number>}
 * @private
 */
function opencodeJsoncRelocatableLines(source, {previousContent, desiredContent}) {
    const grants = content => {
        try {
            return Object.keys(parseJsonLike(content)?.permission?.external_directory ?? {})
        } catch {
            return []
        }
    };
    const kept = new Set(grants(desiredContent)), moved = new Set(grants(previousContent).filter(key => !kept.has(key)));

    return linesStartingWithin(source, [
        ...jsonPropertyRanges(source, ['mcp'], isNeoMcpName),
        ...jsonPropertyRanges(source, [], key => key === 'instructions'),
        ...jsonPropertyRanges(source, ['permission', 'external_directory'], key => moved.has(key))
    ])
}

/**
 * @summary The lines whose first non-blank character lies inside one of the ranges.
 * @param {String}     source
 * @param {Number[][]} ranges `[start, end]` offsets.
 * @returns {Set<Number>}
 * @private
 */
function linesStartingWithin(source, ranges) {
    const owned  = new Set();
    let   offset = 0;

    source.split('\n').forEach((line, index) => {
        const first = offset + line.length - line.trimStart().length;

        ranges.some(([start, end]) => first >= start && first < end) && owned.add(index);
        offset += line.length + 1
    });

    return owned
}

/**
 * @summary Every line of a file the Fleet owns whole.
 * @param {String} source
 * @returns {Set<Number>}
 * @private
 */
function everyLine(source) {
    return new Set(source.split('\n').keys())
}

/**
 * @summary Render only structurally valid Fleet-owned MCP tables from the resolved plan. Disabled
 * `streamable-http` rows with no plane target (`url: null`) are omitted rather than written without
 * a transport (`codex mcp list` rejects tables lacking both `url` and `command`). Project policy
 * belongs to the resident; convergence preserves existing settings without a runtime-root setup template.
 * @private
 */
function renderCodexProjectConfig(plan) {
    return [
        CODEX_PROJECT_HEADER,
        plan.filter(server => server.transport !== 'streamable-http' || Boolean(server.url)).map(renderCodexMcpTable).join('\n\n'),
        ''
    ].join('\n');
}

/**
 * @summary One Codex project table. Only a server the Fleet switches off carries `enabled`
 * ({@link convergeCodexProjectSwitches}).
 * @private
 */
function renderCodexMcpTable(server) {
    const transportLines = server.transport === 'streamable-http'
        ? [
            `url = ${JSON.stringify(server.url)}`,
            `bearer_token_env_var = ${JSON.stringify(server.credentialEnvVar)}`
        ]
        : [
            `command = ${JSON.stringify(server.command)}`,
            `args = ${JSON.stringify(server.args)}`,
            ...(server.environment ? [`env = { ${Object.entries(server.environment)
                .map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ')} }`] : []),
            `env_vars = ${JSON.stringify(server.runtimeEnv)}`
        ];

    return [
        `[mcp_servers."${server.name}"]`,
        ...transportLines,
        'startup_timeout_sec = 30',
        'tool_timeout_sec = 120',
        ...(server.enabled ? [] : ['enabled = false'])
    ].join('\n');
}

/**
 * @summary Extract a Codex MCP server name from one parsed TOML table header.
 * @param {{array: Boolean, body: String}|null} header
 * @returns {String|null}
 * @private
 */
function codexMcpServerName(header) {
    if (!header || header.array) return null;

    return header.body.match(/^mcp_servers\."([^"]+)"$/)?.[1] ?? null
}

/** @private */
function projectCodexOwnedProjection(source) {
    const lines   = source.split(/\r?\n/), result = {};
    let   current = null, buffer = [];

    const flush = () => {
        if (current && isNeoMcpName(current)) {
            result[current] = trimTomlTableSuffix(buffer.map(line => line.trimEnd()).join('\n')).trim();
        }
    };

    for (const line of lines) {
        const header = parseTomlTableHeader(line);

        if (header) {
            flush();
            current = codexMcpServerName(header);
            buffer  = current ? [line] : [];
            continue;
        }
        if (current) buffer.push(line);
    }
    flush();

    return canonicalize(result);
}

/** @private */
function codexHomeOwnedProjection(source) {
    const wanted = new Set([
        'cli_auth_credentials_store',
        'mcp_oauth_credentials_store',
        'features.memories'
    ]), result = {};
    let table = '';

    for (const rawLine of source.split(/\r?\n/)) {
        const header = parseTomlTableHeader(rawLine);

        if (header) {
            table = header.array ? '' : header.body;
            continue
        }

        const line = rawLine.replace(/\s+#.*$/, '').trim();
        if (!line) continue;
        const entry = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
        if (!entry) continue;
        const key = table ? `${table}.${entry[1]}` : entry[1];
        if (wanted.has(key)) result[key] = entry[2].trim();
    }

    return canonicalize(result);
}

/**
 * @summary Bring the `enabled` line of each `neo-mjs-*` table in a Codex project config to the plan:
 * `enabled = false` closes a table the Fleet switches off, and a switched-on table carries none, so
 * the seat's own switch decides. The app's switch writes the seat's Codex home (the user layer), and
 * the project layer outranks it, so an `enabled = true` here would shadow the switch. Converging the
 * line apart from the rest of the table lets a cockpit change of the matrix land instead of reading
 * as divergence. A tenant seat's transport receipt that vouched for the previous tables is re-issued
 * for the converged ones first, so a crash between the two writes leaves a receipt the next Start can
 * still use.
 * @param {Object}   options
 * @param {String}   options.filePath     The project `config.toml`.
 * @param {Object[]} options.plan         The bound MCP plan (`name`, `enabled`).
 * @param {String}   options.instanceHome The seat's instance home (receipt location).
 * @param {String}   options.adapter      Harness type the receipt names.
 * @param {String}   options.trustedRoot  The target repository root.
 * @param {Object}   options.fileSystem   Promise filesystem seam.
 * @returns {Promise<Boolean>} whether Fleet changed the project artifact.
 * @private
 */
async function convergeCodexProjectSwitches({filePath, plan, instanceHome, adapter, trustedRoot, fileSystem}) {
    const source = await readOptionalText(filePath, fileSystem);
    if (source === null) return false;

    const
        off    = new Set(plan.filter(server => !server.enabled).map(server => server.name)),
        output = [];
    let table = null, lastContent = -1;

    const close = () => {
        if (table && off.has(table)) output.splice(lastContent + 1, 0, 'enabled = false')
    };

    for (const line of source.replace(CODEX_PROJECT_HEADER_V1, CODEX_PROJECT_HEADER).split('\n')) {
        const header = parseTomlTableHeader(line);

        if (header) {
            const name = codexMcpServerName(header);

            close();
            table       = name && isNeoMcpName(name) ? name : null;
            output.push(line);
            lastContent = output.length - 1;
            continue
        }

        if (table && /^\s*enabled\s*=\s*(?:true|false)\s*(?:#.*)?\r?$/.test(line)) continue;

        output.push(line);

        if (table && line.trim() && !line.trim().startsWith('#')) lastContent = output.length - 1
    }

    close();

    const converged = output.join('\n');

    if (converged === source) return false;

    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label: 'mcp_servers."neo-mjs-*".enabled'});

    const
        artifact           = path.basename(filePath),
        receiptPath        = path.join(instanceHome, TRANSPORT_RECEIPT_FILE),
        projectReceiptPath = path.join(instanceHome, PROJECT_MCP_RECEIPT_FILE),
        sourceSplit        = splitTransportProjection(projectCodexOwnedProjection(source)),
        targetSplit        = splitTransportProjection(projectCodexOwnedProjection(converged)),
        sourceHash         = hashProjection({transport: sourceSplit.transport, other: sourceSplit.other}),
        targetHash         = hashProjection({transport: targetSplit.transport, other: targetSplit.other}),
        recorded           = await readProjectionReceipt({receiptPath: projectReceiptPath, artifact, fileSystem}),
        receipt            = await readTransportReceipt({receiptPath, adapter, filePath, fileSystem});

    if (recorded.includes(sourceHash)) {
        await writeProjectionReceipt({
            receiptPath: projectReceiptPath,
            artifact,
            sha256     : targetHash,
            previous   : sourceHash,
            trustedRoot: instanceHome,
            fileSystem
        })
    }

    if (receipt?.projectionSha256 === hashProjection(sourceSplit.transport)) {
        await convergeTransportReceipt({
            receiptPath,
            adapter,
            filePath,
            projectionSha256: hashProjection(targetSplit.transport),
            fileSystem,
            instanceHome
        })
    }

    await publishTextAtomically({filePath, content: converged, fileSystem});
    return true
}

/**
 * @summary Add the narrow Codex project-trust row only while remote MCP is selected, then remove
 * exactly Fleet's marked block on opt-out. Trust keys use the checkout's real path, as Codex does;
 * only an exact former lexical block may migrate. Re-entry reads semantic trust, preserving native settings
 * inserted inside Fleet's comments; mixed blocks cannot be removed on opt-out. A non-trusted row
 * rejects remote admission. This keeps the no-intent home artifact byte-identical
 * to the stdio baseline while making the generated project MCP config consumable at runtime.
 * A relocated seat's block, exactly as Fleet rendered it for a `previousRepoPaths` entry, moves to the
 * checkout's new path.
 * @param {Object} options
 * @returns {Promise<Boolean>} whether Fleet changed the home artifact.
 * @private
 */
async function convergeCodexRemoteTrust({filePath, repoPath, previousRepoPaths = [], remote, trustedRoot, fileSystem}) {
    const
        source        = await readTrustedText({filePath, trustedRoot, fileSystem, label: 'Codex remote MCP project trust', optional: false}),
        failTrust     = reason => { throw transportDivergence(filePath, CODEX_TRUST_OWNED_KEY, reason) },
        publishTrust  = async content => { await publishTextAtomically({filePath, content, fileSystem}); return true },
        trustPath     = remote ? await fileSystem.realpath(repoPath) : repoPath,
        expectedBlock = renderCodexRemoteTrustBlock(trustPath),
        begin         = source.indexOf(CODEX_REMOTE_TRUST_BEGIN),
        endMarker     = source.indexOf(CODEX_REMOTE_TRUST_END);

    if ((begin < 0) !== (endMarker < 0) ||
        source.lastIndexOf(CODEX_REMOTE_TRUST_BEGIN) !== begin ||
        source.lastIndexOf(CODEX_REMOTE_TRUST_END) !== endMarker ||
        endMarker < begin) {
        failTrust('malformed Fleet trust marker')
    }

    const existingTrust = remote ? readCodexProjectTrust(source, trustPath, filePath) : undefined;

    if (begin >= 0) {
        const
            end   = endMarker + CODEX_REMOTE_TRUST_END.length,
            block = source.slice(begin, end);

        if (remote) {
            const
                legacyMatch   = trustPath !== repoPath && readCodexProjectTrust(block, repoPath, filePath) !== undefined,
                previousMatch = !legacyMatch && block !== expectedBlock
                    && previousRepoPaths.some(previousPath => previousPath && block === renderCodexRemoteTrustBlock(previousPath));

            if (legacyMatch && block !== renderCodexRemoteTrustBlock(repoPath)) failTrust('legacy Fleet trust block diverged');
            if (legacyMatch || previousMatch) {
                // the operator's own decision about the new checkout stands: a distrust is never overwritten
                if (existingTrust !== undefined && existingTrust !== 'trusted') failTrust('resident trust row is not trusted');

                // An existing resident grant already owns canonical trust; never create a duplicate table.
                const replacement = existingTrust === 'trusted' ? '' : expectedBlock;
                return publishTrust(source.slice(0, begin) + replacement + source.slice(end))
            }
            if (existingTrust !== 'trusted') failTrust('Fleet trust block diverged');
            return false
        }

        const removable = /^# Fleet-managed remote MCP project trust begin\n\[projects\.(.+)\]\ntrust_level = "trusted"\n# Fleet-managed remote MCP project trust end$/.test(block);
        if (!removable) failTrust('Fleet trust block diverged');

        const suffix = source.slice(end).startsWith('\n\n') ? source.slice(end + 2) : source.slice(end);
        return publishTrust(source.slice(0, begin) + suffix)
    }

    if (!remote || existingTrust === 'trusted') return false;
    if (existingTrust !== undefined) failTrust('resident trust row is not trusted');

    const featureHeader = /^\[features\]\s*$/m.exec(source);
    if (!featureHeader) failTrust('features insertion anchor is missing');

    return publishTrust(source.slice(0, featureHeader.index) + expectedBlock + '\n\n' + source.slice(featureHeader.index))
}

/** @private */
function renderCodexRemoteTrustBlock(repoPath) {
    return [
        CODEX_REMOTE_TRUST_BEGIN,
        `[projects.${JSON.stringify(repoPath)}]`,
        'trust_level = "trusted"',
        CODEX_REMOTE_TRUST_END
    ].join('\n')
}

/** @summary Read native TOML trust without exposing resident source in parser diagnostics. @private */
function readCodexProjectTrust(source, repoPath, filePath) {
    try {
        return parseToml(source).projects?.[repoPath]?.trust_level
    } catch {
        throw transportDivergence(filePath, CODEX_TRUST_OWNED_KEY, 'invalid Codex home TOML')
    }
}

const TRANSPORT_SERVER_NAMES = Object.freeze([
    `${NEO_MCP_NAME_PREFIX}memory-core`,
    `${NEO_MCP_NAME_PREFIX}knowledge-base`
]);

const TRANSPORT_RECEIPT_FILE = '.neo-fleet-mcp-transport.json';

// Beside the transport receipt in the seat's instance home: the owned projection Fleet last wrote to the project file.
const PROJECT_MCP_RECEIPT_FILE = '.neo-fleet-mcp-project.json';

// Beside a Codex home config: the projection of the launcher tables Fleet last wrote there.
const CODEX_LAUNCH_RECEIPT = '.neo-fleet-codex-launch.json';

// Beside an OpenCode home config: the projection of the launcher rows Fleet last wrote there.
const OPENCODE_LAUNCH_RECEIPT = '.neo-fleet-opencode-launch.json';

/**
 * @summary Recognize the former exact invocation without widening any other managed setting.
 * Retirement trigger: delete once every active seat has recorded `PROJECT_MCP_RECEIPT_FILE` past the pre-receipt rollback horizon.
 * @private
 */
function previousNodeRuntimePlan(plan) {
    return plan.some(server => server.environment)
        ? plan.map(({environment, ...server}) => server)
        : null;
}

/**
 * @summary Exact pre-placement slot vocabulary for upgrading only an untouched Fleet projection.
 * Descriptor history is bounded here; unrelated operator edits remain a divergence.
 * Retirement trigger: delete once every active seat has recorded `PROJECT_MCP_RECEIPT_FILE` past the pre-receipt rollback horizon.
 * @param {Object[]} plan Bound current plan.
 * @returns {Object[]} Prior generated plan.
 * @private
 */
function previousPlacementPlan(plan) {
    return plan.map(server => ({...server,
        runtimeEnv        : [...(MCP_SERVER_DESCRIPTORS[server.key].legacyRuntimeEnv || MCP_SERVER_DESCRIPTORS[server.key].runtimeEnv)],
        requiredRuntimeEnv: [...MCP_SERVER_DESCRIPTORS[server.key].requiredRuntimeEnv]
    }))
}

/**
 * @summary Enumerate independent prior vocabularies declared by the fixed server catalog. Each server
 * keeps its current row or drops only its latest added names, preserving resident placement and all
 * other bytes. This recognizes mixed generations without accepting an arbitrary edited row.
 * Retirement trigger: delete once every active seat has recorded `PROJECT_MCP_RECEIPT_FILE` past the pre-receipt rollback horizon.
 * @param {Object[]} plan Bound current plan.
 * @returns {Object[][]} Prior generated plans; empty when no server declares an applicable addition.
 * @private
 */
function previousVocabularyPlans(plan) {
    const variants = [plan];

    for (const server of plan) {
        const {previousRuntimeEnv, runtimeEnv} = MCP_SERVER_DESCRIPTORS[server.key];
        const dropped                          = previousRuntimeEnv ? runtimeEnv.filter(name => !previousRuntimeEnv.includes(name)) : [];

        if (!dropped.some(name => server.runtimeEnv.includes(name))) continue;

        variants.push(...variants.map(candidate => candidate.map(row => row.key === server.key ? {...row,
            runtimeEnv        : row.runtimeEnv.filter(name => !dropped.includes(name)),
            requiredRuntimeEnv: row.requiredRuntimeEnv.filter(name => !dropped.includes(name))
        } : row)))
    }

    return variants.slice(1)
}

/**
 * @summary The packaged runtime a seat's existing Codex project rows run, when an install has since moved
 * it and this Start selects the installed one: every stdio row names one executable and its entrypoint under
 * one root, and that pair has the current runtime's packaged shape — the organism at `PACKAGED_ORGANISM`
 * inside a bundle, the executable at the current executable's place in it. A hand-pointed executable,
 * another root shape, two runtimes or the current runtime answer `null`.
 * Retirement trigger: delete once every active seat has recorded `PROJECT_MCP_RECEIPT_FILE` past the pre-receipt rollback horizon.
 * @param {String} source The existing project config.
 * @param {Object[]} plan Bound current plan.
 * @returns {{agentosRuntimeRoot: String, nodePath: String}|null}
 * @private
 */
function priorPackagedCodexRuntime(source, plan) {
    const
        bundleOf = root => root.endsWith(path.sep + PACKAGED_ORGANISM) ? root.slice(0, -(PACKAGED_ORGANISM.length + 1)) : null,
        stdio    = plan.filter(server => server.transport === 'stdio'),
        bundle   = stdio.length ? bundleOf(stdio[0].sourceRoot) : null;

    if (!bundle) return null;

    let servers, prior = null;

    try {
        servers = parseToml(source).mcp_servers
    } catch {
        return null
    }

    for (const server of stdio) {
        const row = servers?.[server.name], entry = row?.args?.[0];

        if (typeof row?.command !== 'string' || typeof entry !== 'string') continue;

        const root = entry.slice(0, -(server.entrypoint.length + 1));

        if (path.join(root, server.entrypoint) !== entry ||
            (prior && (prior.agentosRuntimeRoot !== root || prior.nodePath !== row.command))) return null;

        prior = {agentosRuntimeRoot: root, nodePath: row.command}
    }

    const priorBundle = prior && bundleOf(prior.agentosRuntimeRoot);

    return priorBundle && prior.agentosRuntimeRoot !== stdio[0].sourceRoot &&
        prior.nodePath === path.join(priorBundle, path.relative(bundle, stdio[0].command)) ? prior : null
}

/** @summary The bound plan as another runtime ran it: only each row's invocation moves. @private */
function rebindRuntime(plan, {agentosRuntimeRoot, nodePath}) {
    return plan.map(server => ({...server, ...runtimeInvocation(server, agentosRuntimeRoot, nodePath)}))
}

/** @private */
function localizePlan(plan) {
    return plan.map(server => server.target === 'tenant' || server.transport === 'streamable-http'
        ? {...server, target: 'resident', transport: 'stdio', url: null, credentialEnvVar: null}
        : {...server});
}

/** @private */
/**
 * @summary Converge the seat's project MCP file by its recorded owned-projection receipt (`PROJECT_MCP_RECEIPT_FILE`),
 * consulting the enumerated fallback candidates whenever the receipt does not vouch for the on-disk projection
 * (both for pre-receipt seats and for seats whose receipt was left stale by a rollback to a pre-receipt build).
 * Retirement trigger for the fallback candidate list (`legacyContent`, `runtimeLegacyContent`,
 * `runtimeLegacyStdioContent`, `placementLegacyContent`, `priorRuntimeContent`): delete once every active
 * seat has recorded `PROJECT_MCP_RECEIPT_FILE` past the pre-receipt rollback horizon.
 * @private
 */
async function convergeTransportArtifact({
    filePath,
    desiredContent,
    legacyContent,
    runtimeLegacyContent,
    runtimeLegacyStdioContent,
    placementLegacyContent,
    priorRuntimeContent = null,
    ownedProjection,
    mergeTransport,
    adapter,
    instanceHome,
    remote,
    ownedLabel,
    trustedRoot,
    fileSystem
}) {
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label: ownedLabel});

    const
        split                = content => splitTransportProjection(ownedProjection(content)),
        receiptPath          = path.join(instanceHome, TRANSPORT_RECEIPT_FILE),
        projectReceiptPath   = path.join(instanceHome, PROJECT_MCP_RECEIPT_FILE),
        artifactName         = path.basename(filePath),
        desired              = split(desiredContent),
        desiredHash          = hashProjection({transport: desired.transport, other: desired.other}),
        legacy               = split(legacyContent),
        placementPrevious    = [].concat(placementLegacyContent || []).map(split),
        runtimePrevious      = runtimeLegacyContent && split(runtimeLegacyContent),
        runtimePreviousStdio = runtimeLegacyStdioContent && split(runtimeLegacyStdioContent),
        recorded             = await readProjectionReceipt({receiptPath: projectReceiptPath, artifact: artifactName, trustedRoot: instanceHome, fileSystem}),
        record               = previous => writeProjectionReceipt({
            receiptPath: projectReceiptPath, artifact: artifactName, sha256: desiredHash, previous, trustedRoot: instanceHome, fileSystem
        });
    let artifactStatus = WORKSPACE_ARTIFACT_STATES.MATCH,
        existing       = await readOptionalText(filePath, fileSystem);

    if (existing === null) {
        await writeManagedFile({filePath, content: desiredContent, isNew: true, trustedRoot, label: ownedLabel, fileSystem});
        existing       = desiredContent;
        artifactStatus = WORKSPACE_ARTIFACT_STATES.CREATED
    }

    const
        actual         = split(existing),
        actualHash     = actual.invalid ? null : hashProjection({transport: actual.transport, other: actual.other}),
        recordedMatch  = Boolean(actualHash && recorded.includes(actualHash)),
        otherChanged   = !sameJson(actual.other, desired.other),
        recognised     = recordedMatch ? [] : [...placementPrevious, ...[].concat(priorRuntimeContent?.(existing) ?? []).map(split)],
        runtimeUpgrade = otherChanged && (recordedMatch || matchesProjectionCandidate([runtimePrevious, ...recognised], 'other', actual.other));

    if (actual.invalid || desired.invalid || legacy.invalid || (!runtimeUpgrade && otherChanged)) {
        throw transportDivergence(filePath, ownedLabel, actual.invalid ? 'invalid managed artifact' : 'non-transport managed keys differ')
    }

    const transportChanged = !sameJson(actual.transport, desired.transport);

    if (transportChanged) {
        const receipt    = await readTransportReceipt({receiptPath, adapter, filePath, fileSystem});
        const authorized = recordedMatch || (receipt
            ? receipt.projectionSha256 === hashProjection(actual.transport)
            : matchesProjectionCandidate([legacy, ...recognised, runtimePreviousStdio], 'transport', actual.transport));

        if (!authorized) {
            throw transportDivergence(filePath, ownedLabel, 'current MC/KB projection is neither markerless legacy stdio nor receipt-authenticated')
        }
    }

    if (transportChanged || runtimeUpgrade) {
        const names      = runtimeUpgrade ? CANONICAL_MCP_NAMES : TRANSPORT_SERVER_NAMES;
        const merged     = mergeTransport(existing, desiredContent, names);
        const mergedPlan = split(merged);

        if (mergedPlan.invalid || !sameJson(mergedPlan.transport, desired.transport) || !sameJson(mergedPlan.other, desired.other)) {
            throw transportDivergence(filePath, ownedLabel, 'transport-only merge could not preserve the managed artifact contract')
        }

        await record(actualHash);
        await publishTextAtomically({filePath, content: merged, fileSystem});
        artifactStatus = WORKSPACE_ARTIFACT_STATES.UPDATED
    } else if (recorded[0] !== desiredHash) {
        await record(null)
    }

    const artifacts = [artifactRecord(filePath, artifactStatus, ownedLabel)];

    if (remote) {
        artifacts.push(await convergeTransportReceipt({
            receiptPath, adapter, filePath, projectionSha256: hashProjection(desired.transport), fileSystem, instanceHome
        }))
    } else if (await removeReceiptFile({receiptPath, trustedRoot: instanceHome, label: 'transport receipt', fileSystem})) {
        artifacts.push(artifactRecord(receiptPath, WORKSPACE_ARTIFACT_STATES.UPDATED, 'transport receipt removed'))
    }

    return artifacts
}

/** @private */
function splitTransportProjection(projection) {
    if (!projection || projection.__invalidJson) {
        return {invalid: true, transport: {}, other: {}}
    }

    const
        hasMcpBag = Object.hasOwn(projection, 'mcp'),
        bag       = hasMcpBag ? (projection.mcp || {}) : projection,
        transport = {},
        otherBag  = {...bag};

    for (const name of TRANSPORT_SERVER_NAMES) {
        if (Object.hasOwn(bag, name)) transport[name] = bag[name];
        delete otherBag[name]
    }

    const other = hasMcpBag
        ? {...projection, ...(Object.keys(otherBag).length ? {mcp: otherBag} : {})}
        : otherBag;

    if (hasMcpBag && Object.keys(otherBag).length === 0) delete other.mcp;

    return {
        invalid  : false,
        transport: canonicalize(transport),
        other    : canonicalize(other)
    }
}

/** @private */
function hashProjection(projection) {
    return crypto.createHash('sha256').update(JSON.stringify(canonicalize(projection))).digest('hex')
}

/**
 * @summary Create a new 0600 file with `flag: 'wx'` or atomically replace an existing file after creating
 * parent directories and re-checking symlink segments under `trustedRoot`.
 * @param {Object}  options
 * @param {String}  options.filePath
 * @param {String}  options.content
 * @param {Boolean} options.isNew
 * @param {String}  options.trustedRoot
 * @param {String}  options.label
 * @param {Object}  options.fileSystem
 * @param {Boolean} [options.ensureCreateMode=false]
 * @returns {Promise<void>}
 * @private
 */
async function writeManagedFile({filePath, content, isNew, trustedRoot, label, fileSystem, ensureCreateMode = false}) {
    await fileSystem.mkdir(path.dirname(filePath), {recursive: true});
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label});

    if (isNew) {
        await fileSystem.writeFile(filePath, content, {encoding: 'utf8', flag: 'wx', mode: 0o600});
        if (ensureCreateMode) await fileSystem.chmod(filePath, 0o600)
    } else {
        await publishTextAtomically({filePath, content, fileSystem})
    }
}

/**
 * @summary Back up an existing resident JSON file under `instanceHome`, verify no concurrent rewrite
 * occurred since `source` was read, and atomically publish the updated JSON payload.
 * @param {Object}      options
 * @param {String}      options.filePath
 * @param {String}      options.instanceHome
 * @param {String}      options.backupName
 * @param {String}      options.backupLabel
 * @param {String}      options.ownedLabel
 * @param {String|null} options.source
 * @param {Object}      options.parsed
 * @param {String}      options.conflictReason
 * @param {Number}     [options.dirMode]
 * @param {String|null}[options.targetDir=null]
 * @param {Object}      options.fileSystem
 * @returns {Promise<void>}
 * @private
 */
async function backupAndPublishJson({filePath, instanceHome, backupName, backupLabel, ownedLabel, source, parsed, conflictReason, dirMode, targetDir = null, fileSystem}) {
    const
        backup  = path.join(instanceHome, backupName),
        dirOpts = dirMode ? {recursive: true, mode: dirMode} : {recursive: true};

    await assertNoSymlinkSegments({rootPath: instanceHome, targetPath: backup, fileSystem, label: backupLabel});
    await fileSystem.mkdir(instanceHome, dirOpts);
    if (source !== null) await publishTextAtomically({filePath: backup, content: source, fileSystem});

    if (await readOptionalText(filePath, fileSystem) !== source) {
        throw divergentArtifact(filePath, ownedLabel, conflictReason)
    }

    if (targetDir) await fileSystem.mkdir(targetDir, dirOpts);
    await publishTextAtomically({filePath, content: JSON.stringify(parsed, null, 2) + '\n', fileSystem})
}

/**
 * @summary Read and parse one JSON receipt, optionally guarding symlink segments first.
 * @param {Object}  options
 * @param {String}  options.receiptPath       Receipt file path.
 * @param {Object}  options.fileSystem        Promise filesystem seam.
 * @param {String} [options.trustedRoot=null] Optional root bounding symlink checks before reading.
 * @param {String} [options.label='receipt']  Label for symlink divergence errors.
 * @returns {Promise<*|null>} Parsed JSON value, or `null` when absent or malformed.
 * @private
 */
async function readJsonReceipt({receiptPath, fileSystem, trustedRoot = null, label = 'receipt'}) {
    const raw = trustedRoot
        ? await readTrustedText({filePath: receiptPath, trustedRoot, fileSystem, label})
        : await readOptionalText(receiptPath, fileSystem);
    if (raw === null) return null;

    try { return JSON.parse(raw) }
    catch (error) {
        if (error instanceof SyntaxError) return null;
        throw error
    }
}

/**
 * @summary Serialize and atomically publish one JSON receipt, ensuring its parent directory exists.
 * @param {Object}   options
 * @param {String}   options.receiptPath          Receipt file path.
 * @param {*}        options.payload              JSON-serializable receipt payload.
 * @param {Object}   options.fileSystem           Promise filesystem seam.
 * @param {String}  [options.trustedRoot=null]    Optional root bounding symlink checks before writing.
 * @param {String}  [options.label='receipt']     Label for symlink divergence errors.
 * @param {Boolean} [options.skipUnchanged=false] Skip writing when on-disk bytes already match.
 * @returns {Promise<Boolean>} Whether the receipt was written.
 * @private
 */
async function writeJsonReceipt({receiptPath, payload, fileSystem, trustedRoot = null, label = 'receipt', skipUnchanged = false}) {
    if (trustedRoot) await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: receiptPath, fileSystem, label});

    const content = JSON.stringify(payload, null, 2) + '\n';
    if (skipUnchanged && await readOptionalText(receiptPath, fileSystem) === content) return false;

    await fileSystem.mkdir(path.dirname(receiptPath), {recursive: true});
    await publishTextAtomically({filePath: receiptPath, content, fileSystem});
    return true
}

/**
 * @summary Remove one receipt file if present, guarding symlink segments first.
 * @param {Object} options
 * @param {String} options.receiptPath Receipt file path.
 * @param {String} options.trustedRoot Root bounding symlink checks.
 * @param {String} options.label       Label for symlink divergence errors.
 * @param {Object} options.fileSystem  Promise filesystem seam.
 * @returns {Promise<Boolean>} `true` when unlinked, `false` when already absent (`ENOENT`).
 * @private
 */
async function removeReceiptFile({receiptPath, trustedRoot, label, fileSystem}) {
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: receiptPath, fileSystem, label});

    return ignoreEnoent(fileSystem.unlink(receiptPath).then(() => true), false)
}

/**
 * @summary The owned-projection digests a projection receipt admits: the one Fleet wrote last, and the
 * one before it while that write is in flight. Empty when no receipt can vouch.
 * @param {Object}      options
 * @param {String}      options.receiptPath                   Receipt file path.
 * @param {String}      options.artifact                      Expected target artifact basename.
 * @param {Number}     [options.version=1]                    Expected receipt schema version.
 * @param {String|null}[options.trustedRoot=null]             Optional root bounding symlink checks.
 * @param {String}     [options.label='project MCP receipt']  Label for symlink divergence errors.
 * @param {Object}      options.fileSystem                    Promise filesystem seam.
 * @returns {Promise<String[]>} Validated sha256 digests admitted by the receipt.
 * @private
 */
async function readProjectionReceipt({receiptPath, artifact, version = 1, trustedRoot = null, label = 'project MCP receipt', fileSystem}) {
    const receipt = await readJsonReceipt({receiptPath, trustedRoot, label, fileSystem});

    return receipt?.version === version && receipt.artifact === artifact
        ? [receipt.sha256, receipt.previous].filter(hash => SHA256_HEX_PATTERN.test(hash ?? ''))
        : []
}

/**
 * @summary Record the owned-projection digest Fleet wrote to a managed artifact, keeping the prior digest
 * admissible while the target write is in flight.
 * @param {Object}      options
 * @param {String}      options.receiptPath                   Receipt file path.
 * @param {String}      options.artifact                      Target artifact basename.
 * @param {Number}     [options.version=1]                    Receipt schema version.
 * @param {String}      options.sha256                        Desired owned-projection sha256 digest.
 * @param {String|null}[options.previous=null]                Prior owned-projection sha256 digest.
 * @param {String|null}[options.trustedRoot=null]             Optional root bounding symlink checks.
 * @param {String}     [options.label='project MCP receipt']  Label for symlink divergence errors.
 * @param {Object}      options.fileSystem                    Promise filesystem seam.
 * @returns {Promise<void>}
 * @private
 */
async function writeProjectionReceipt({receiptPath, artifact, version = 1, sha256, previous = null, trustedRoot = null, label = 'project MCP receipt', fileSystem}) {
    await writeJsonReceipt({
        receiptPath,
        payload: {version, artifact, sha256, previous: previous && previous !== sha256 ? previous : null},
        trustedRoot, label, fileSystem
    })
}

/**
 * @summary Converge one Fleet-owned projection inside a resident config file under a sha256 custody receipt.
 * Only a projection admitted by the receipt (or `isFormerProjection`) may be replaced; the receipt names
 * the desired digest with the prior digest before the target file is atomically published.
 * @param {Object} options Convergence paths, callbacks, and policy flags.
 * @returns {Promise<Object|null>} Artifact observation, or `null` when skipped.
 * @private
 */
async function convergeReceiptedProjection(options) {
    const {
        filePath, receiptPath, receiptVersion = 1, receiptLabel, ownedLabel, trustedRoot, fileSystem,
        requireExisting = false, skipWhenAbsent = false, skipEmptyMatch = false, recordEmptyMatch = false,
        chmodOnMatch = null, parseSource, resolveDesired, renderContent, isFormerProjection = null,
        invalidReason, divergentReason, concurrentWriteReason = null
    } = options;

    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label: ownedLabel});
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: receiptPath, fileSystem, label: receiptLabel});

    const source = requireExisting ? await fileSystem.readFile(filePath, 'utf8') : await readOptionalText(filePath, fileSystem);
    if (source === null && skipWhenAbsent) return null;

    let actual, context;
    try { ({actual, context} = parseSource(source)) }
    catch { throw divergentArtifact(filePath, ownedLabel, invalidReason) }

    const
        {desired, content: preRendered} = resolveDesired({source, actual, context}),
        artifact                        = path.basename(filePath),
        hasActual                       = Object.keys(actual).length > 0,
        actualHash                      = hashContent(JSON.stringify(actual)),
        desiredHash                     = hashContent(JSON.stringify(desired)),
        recorded                        = await readProjectionReceipt({receiptPath, artifact, version: receiptVersion, fileSystem}),
        record                          = previous => writeProjectionReceipt({receiptPath, artifact, version: receiptVersion, sha256: desiredHash, previous, fileSystem});

    if (source !== null && actualHash === desiredHash) {
        if (skipEmptyMatch && !hasActual) return null;
        if (chmodOnMatch) await fileSystem.chmod(filePath, chmodOnMatch);
        if ((recordEmptyMatch || hasActual) && !recorded.includes(desiredHash)) await record(null);
        return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.MATCH, ownedLabel)
    }

    if (hasActual && !recorded.includes(actualHash) && !isFormerProjection?.(actual)) {
        throw divergentArtifact(filePath, ownedLabel, divergentReason)
    }

    const output = preRendered ?? renderContent({source, actual, context, desired, desiredHash});

    await fileSystem.mkdir(path.dirname(filePath), {recursive: true});
    await record(hasActual ? actualHash : null);

    if (concurrentWriteReason && await readOptionalText(filePath, fileSystem) !== source) {
        throw divergentArtifact(filePath, ownedLabel, concurrentWriteReason)
    }

    await publishTextAtomically({filePath, content: output, fileSystem});
    return artifactRecord(filePath, writtenStatus(source === null), ownedLabel)
}

/**
 * @summary Retire a Fleet-written file only when its bytes still match Fleet's content receipt.
 * @param {Object} options
 * @param {String} options.filePath     Target file path.
 * @param {String} options.receiptPath  Sibling content receipt path.
 * @param {String} options.trustedRoot  Root bounding symlink checks.
 * @param {Object} options.fileSystem   Promise filesystem seam.
 * @param {String} options.ownedLabel   Label for symlink checks, divergence errors, and artifact observation.
 * @param {String} options.editedReason Divergence reason when on-disk bytes differ from the receipt.
 * @returns {Promise<{artifact: Object|null, unreceipted: Boolean}>}
 * @private
 */
async function retireReceiptBoundFile({filePath, receiptPath, trustedRoot, fileSystem, ownedLabel, editedReason}) {
    const existing = await readTrustedText({filePath, trustedRoot, fileSystem, label: ownedLabel});
    if (existing === null) {
        await removeReceiptFile({receiptPath, trustedRoot, label: 'content receipt', fileSystem});
        return {artifact: null, unreceipted: false}
    }

    const recorded = await readContentReceipt({receiptPath, filePath, trustedRoot, fileSystem});
    if (recorded === null) return {artifact: null, unreceipted: true};
    if (recorded !== hashContent(existing)) throw divergentArtifact(filePath, ownedLabel, editedReason);

    await fileSystem.unlink(filePath);
    await removeReceiptFile({receiptPath, trustedRoot, label: 'content receipt', fileSystem});

    return {artifact: artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.UPDATED, `${ownedLabel} retired`), unreceipted: false}
}

/** @private */
async function readTransportReceipt({receiptPath, adapter, filePath, fileSystem}) {
    const raw = await readOptionalText(receiptPath, fileSystem);
    if (raw === null) return null;

    let receipt;
    try { receipt = JSON.parse(raw) }
    catch { throw transportDivergence(receiptPath, 'transport receipt', 'invalid JSON') }

    if (!isJsonObject(receipt) ||
        Object.keys(receipt).sort().join(',') !== 'adapter,artifact,projectionSha256,version' ||
        receipt.version !== 1 ||
        receipt.adapter !== adapter ||
        receipt.artifact !== path.basename(filePath) ||
        !SHA256_HEX_PATTERN.test(receipt.projectionSha256 || '')) {
        throw transportDivergence(receiptPath, 'transport receipt', 'receipt identity or shape differs')
    }

    return receipt
}

/** @private */
async function convergeTransportReceipt({receiptPath, adapter, filePath, projectionSha256, fileSystem, instanceHome}) {
    const
        desired  = {version: 1, adapter, artifact: path.basename(filePath), projectionSha256},
        existing = await readJsonReceipt({receiptPath, fileSystem, trustedRoot: instanceHome, label: 'transport receipt'});

    if (sameJson(existing, desired)) {
        return artifactRecord(receiptPath, WORKSPACE_ARTIFACT_STATES.MATCH, 'transport receipt')
    }

    await writeJsonReceipt({receiptPath, payload: desired, fileSystem});

    return artifactRecord(receiptPath, writtenStatus(!existing), 'transport receipt')
}

/** @private */
function hashContent(content) {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex')
}

/**
 * @summary The sha256 a content receipt records for its file, or `null` when no receipt can vouch for
 * it: absent, malformed, or naming another file. `null` grants no authority, so the caller fails closed.
 * @private
 */
async function readContentReceipt({receiptPath, filePath, trustedRoot, fileSystem}) {
    const receipt = await readJsonReceipt({receiptPath, fileSystem, trustedRoot, label: 'content receipt'});

    return receipt?.version === 1 && receipt.artifact === path.basename(filePath) && SHA256_HEX_PATTERN.test(receipt.sha256 ?? '')
        ? receipt.sha256
        : null
}

/**
 * @summary Replace each named managed table with its desired one. A table only one side has moves with the
 * server's carrier or retires when a disabled `streamable-http` server has no plane target (omitted so
 * `codex mcp list` stays valid). The caller's recognised projection vouched for the transition.
 * @private
 */
function mergeCodexTransport(existing, desired, names = TRANSPORT_SERVER_NAMES) {
    let   output       = existing;
    const added        = [];
    const replacements = names.flatMap(name => {
        const
            current = findTomlMcpTable(existing, name),
            target  = findTomlMcpTable(desired, name);

        if (!current && !target) return [];
        if (!current) {
            added.push(target.value);
            return []
        }

        if (target) return [{start: current.start, end: current.end, value: target.value}];

        const after = existing.slice(current.end).startsWith('\n\n') ? 2 : existing.slice(current.end).startsWith('\n') ? 1 : 0;
        const start = !after && existing.slice(Math.max(0, current.start - 2), current.start) === '\n\n' ? current.start - 1 : current.start;

        return [{start, end: current.end + after, value: ''}]
    }).sort((a, b) => b.start - a.start);

    for (const replacement of replacements) {
        output = output.slice(0, replacement.start) + replacement.value + output.slice(replacement.end)
    }

    return added.length ? output.replace(/\s*$/, '\n\n') + added.join('\n\n') + '\n' : output
}

/**
 * @summary Exclude resident separator whitespace and comment lines from an owned TOML table.
 * @private
 */
function trimTomlTableSuffix(source) {
    return source.replace(/(?:\r?\n[ \t]*(?:#[^\r\n]*)?)*[ \t]*$/, '');
}

/** @private */
function findTomlMcpTable(source, name) {
    let start = null, boundary = source.length, lineStart = 0;

    while (lineStart < source.length) {
        const
            lineEnd = source.indexOf('\n', lineStart),
            line    = source.slice(lineStart, lineEnd === -1 ? source.length : lineEnd),
            header  = parseTomlTableHeader(line);

        if (start === null) {
            if (codexMcpServerName(header) === name) start = lineStart
        } else if (header) {
            boundary = lineStart;
            break
        }

        if (lineEnd === -1) break;

        lineStart = lineEnd + 1
    }

    if (start === null) return null;

    const value = trimTomlTableSuffix(source.slice(start, boundary));

    return {start, end: start + value.length, value}
}

/** @private */
function mergeJsonTransport(existing, desired, containerName, names = TRANSPORT_SERVER_NAMES) {
    const desiredBag = parseJsonLike(desired)?.[containerName];

    if (!desiredBag || typeof desiredBag !== 'object') {
        throw transportDivergence(containerName, 'JSON MCP container', 'desired container is missing')
    }

    const requireContainer = (source, reason) => {
        const prop = findDirectJsonProperty(source, findJsonObjectRange(source), containerName);
        if (!prop || source[prop.valueStart] !== '{') throw transportDivergence(containerName, 'JSON MCP container', reason);
        return {start: prop.valueStart, end: prop.valueEnd}
    };

    const
        existingRange   = requireContainer(existing, 'existing container is missing'),
        desiredRange    = requireContainer(desired, 'desired container source is missing'),
        existingProps   = directJsonProperties(existing, existingRange),
        desiredProps    = directJsonProperties(desired, desiredRange),
        existingKeys    = new Set(existingProps.map(entry => entry.key)),
        desiredByKey    = new Map(desiredProps.map(entry => [entry.key, entry])),
        strictTransport = names === TRANSPORT_SERVER_NAMES,
        replace         = new Map(),
        remove          = new Set(),
        add             = [];

    for (const name of names) {
        const hasCurrent = existingKeys.has(name), target = desiredByKey.get(name);
        if (hasCurrent && target) {
            replace.set(name, desired.slice(target.valueStart, target.valueEnd));
            continue
        }
        if (strictTransport) throw transportDivergence(name, 'JSON MCP entry', 'managed entry is missing');
        if (hasCurrent) remove.add(name);
        else if (target) add.push(desired.slice(target.keyStart, target.valueEnd))
    }

    return editJsonObjectProperties(existing, existingRange, existingProps, {replace, remove, add})
}

/** @private */
function parseJsonLike(source) {
    return JSON.parse(normalizeJsonc(source))
}

/**
 * @summary Build a fail-closed `FLEET_WORKSPACE_DIVERGENT` error carrying a structured artifact payload.
 * @private
 */
function divergentError(message, {path: filePath, ownedKeys, reason}) {
    return new ManagedWorkspacePreparationError(message, {
        code    : 'FLEET_WORKSPACE_DIVERGENT',
        artifact: {path: filePath, status: WORKSPACE_ARTIFACT_STATES.DIVERGENT, ownedKeys, ...(reason ? {reason} : {})}
    })
}

/** @private */
function transportDivergence(filePath, ownedKeys, reason) {
    return divergentError(
        `prepareManagedAgentWorkspace: refusing unauthenticated MCP transport transition at '${filePath}' (${reason}).`,
        {path: filePath, ownedKeys, reason}
    )
}

/**
 * @summary Converges one Fleet-owned text file: create it when absent, match it when its owned
 * projection agrees, refuse the start otherwise. With a `receiptPath`, a file that still hashes to
 * Fleet's last write is Fleet's to replace, so generated content can follow its source; a person's
 * edit, or a missing or malformed receipt, still refuses. Matching bytes do not establish authorship:
 * only an actual Fleet create/update records a write.
 * @private
 */
async function convergeTextArtifact({filePath, desiredContent, ownedProjection, ownedLabel, trustedRoot, fileSystem, receiptPath = null}) {
    const recordWrite = content => receiptPath && writeJsonReceipt({
        receiptPath,
        payload      : {version: 1, artifact: path.basename(filePath), sha256: hashContent(content)},
        trustedRoot, label: 'content receipt', skipUnchanged: true, fileSystem
    });

    let existing = await readTrustedText({filePath, trustedRoot, fileSystem, label: ownedLabel});
    if (existing === null) {
        await fileSystem.mkdir(path.dirname(filePath), {recursive: true});
        await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label: ownedLabel});
        try {
            await fileSystem.writeFile(filePath, desiredContent, {encoding: 'utf8', flag: 'wx', mode: 0o600});
            await recordWrite(desiredContent);
            return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.CREATED, ownedLabel);
        } catch (writeError) {
            if (writeError?.code !== 'EEXIST') throw writeError;
            existing = await fileSystem.readFile(filePath, 'utf8');
        }
    }

    const
        actual  = ownedProjection(existing),
        desired = ownedProjection(desiredContent);

    if (sameJson(actual, desired)) {
        return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.MATCH, ownedLabel);
    }

    if (receiptPath && await readContentReceipt({receiptPath, filePath, trustedRoot, fileSystem}) === hashContent(existing)) {
        await publishTextAtomically({filePath, content: desiredContent, fileSystem});
        await recordWrite(desiredContent);
        return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.UPDATED, ownedLabel);
    }

    throw divergentError(
        `prepareManagedAgentWorkspace: refusing to overwrite divergent Fleet-owned content at '${filePath}' (${ownedLabel}).`,
        {path: filePath, ownedKeys: ownedLabel, reason: actual.__invalidJson ? 'invalid JSON' : 'Fleet-owned keys differ or are missing'}
    );
}

/**
 * @summary Converges one directory: create it when absent (with `mode` when given), match it when it
 * is a real directory, refuse a symlink or any other entry. An existing directory keeps its mode.
 * @private
 */
async function ensureDirectoryArtifact(directoryPath, trustedRoot, fileSystem, {mode} = {}) {
    const stat = await ignoreEnoent(fileSystem.lstat(directoryPath), null);

    if (stat) {
        if (stat.isSymbolicLink()) {
            throw divergentArtifact(directoryPath, 'directory', 'symlinked resident-owned directory');
        }
        if (!stat.isDirectory()) {
            throw divergentError(
                `prepareManagedAgentWorkspace: expected directory '${directoryPath}', found another filesystem entry.`,
                {path: directoryPath, ownedKeys: 'directory'}
            );
        }
        return artifactRecord(directoryPath, WORKSPACE_ARTIFACT_STATES.MATCH, 'directory');
    }

    await fileSystem.mkdir(directoryPath, {recursive: true, ...(mode ? {mode} : {})});
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: directoryPath, fileSystem, label: 'directory'});
    return artifactRecord(directoryPath, WORKSPACE_ARTIFACT_STATES.CREATED, 'directory');
}

/** @private */
function canonicalize(value) {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (!value || typeof value !== 'object') return value;

    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]));
}

/** @private */
function unsupported(reason) {
    return new ManagedWorkspacePreparationError(
        `prepareManagedAgentWorkspace: unsupported adapter state — ${reason}.`,
        {code: 'FLEET_WORKSPACE_UNSUPPORTED'}
    );
}

/**
 * @summary Assert that `value` is a non-empty string, throwing the requested error class with exact prefix.
 * @param {*}        value
 * @param {String}   name
 * @param {Object}  [options]
 * @param {String}  [options.prefix='prepareManagedAgentWorkspace']
 * @param {Function}[options.ErrorType=ManagedWorkspacePreparationError]
 * @private
 */
function assertNonEmptyString(value, name, {prefix = 'prepareManagedAgentWorkspace', ErrorType = ManagedWorkspacePreparationError} = {}) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new ErrorType(`${prefix}: '${name}' must be a non-empty string.`)
    }
}

/** @private */
function assertAbsolutePath(value, name) {
    assertNonEmptyString(value, name);
    if (!path.isAbsolute(value)) {
        throw new ManagedWorkspacePreparationError(`prepareManagedAgentWorkspace: '${name}' must be absolute, received '${value}'.`);
    }
}

export default prepareManagedAgentWorkspace;
