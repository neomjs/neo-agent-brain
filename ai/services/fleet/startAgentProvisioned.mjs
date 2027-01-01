import {REMOTE_MCP_CREDENTIAL_ENV_VAR}     from './mcpServers.mjs';
import {ensureAgentRepo, ensureAgentRepos, fastForwardAgentRepo}
    from './ensureAgentRepo.mjs';
import {installSeatDependencies}                          from './installAgentRepoDependencies.mjs';
import {canConfigureCodexHelpers, requireCodexFleetHooks} from './codexHelperPolicy.mjs';
import {LAUNCH_ADMISSION_REASONS}                         from '../../../src/fleet/contract/launchAdmission.mjs';
import {createSeatPatOwner, createSeatPlaneOwner, createTenantBearerOwner, servedPlaneBinding, tenantProvesSeat}
    from './launchCredentialOwners.mjs';
import {launchRefusalOf}                      from '../../../src/fleet/contract/launchAuthority.mjs';
import {isSelfOwningHarness}                  from '../../../src/fleet/contract/harnessTypes.mjs';
import {createAcpPresenceWriter}              from './acp/seatLifecycle.mjs';
import {mcpCatalogFor, resolveMcpMatrix}      from '../../../src/fleet/contract/mcpServers.mjs';
import {prepareManagedAgentWorkspace}         from './prepareManagedAgentWorkspace.mjs';
import {resolveSeatPlaneTarget}               from './resolveSeatPlaneTarget.mjs';
import {normalizeExpectedPlaneTarget}         from './mcpWireParsing.mjs';
import {importSeatMemory, MEMORY_IMPORT_NONE} from './seatMemoryImport.mjs';
import {
    convergeSeatGitIdentity,
    credentialRefusalOf,
    proveSeatForgeAccount,
    resolveSeatGitIdentity
}                                                        from './seatGitIdentity.mjs';
import {convergeSeatCompactWindow}                                                               from './seatCompactWindow.mjs';
import {readSeatModelCatalog, unofferedDeclaration}                                              from './seatModelCatalog.mjs';
import {bindAntigravityProject}                                                                  from './antigravityProjectBinding.mjs';
import {probeAntigravityRuntime, verifyAntigravityProfileListener}                               from './probeAntigravityRuntime.mjs';
import {excludeManagedWorkspaceFiles}                                                            from './excludeManagedWorkspaceFiles.mjs';
import {readCodexWakeArtifact}                                                                   from './readCodexWakeArtifact.mjs';
import {buildCodexWakeHookCommand, buildCodexWakePullCommand, resolveInstalledCodexHookLauncher} from './codexHookLauncher.mjs';
import {assertRuntimeGenerationReferences, RUNTIME_REFERENCE_START_WAIT_MS,
        waitForRuntimeGenerationReferences}                                    from './runtimeGenerationLease.mjs';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';

const
    DEFAULT_AGENTOS_RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
    pendingPlaneFirstBinds       = new Map();

/**
 * @summary Serializes concurrent first-time plane-credential binds for the same `(endpoint, agentId)`
 * so an overlapping Start reuses the first Start's stored binding instead of minting a competing token.
 * @param {String} key Composite `${endpoint}\0${agentId}` lock key.
 * @param {Function} fn Async critical-section callback.
 * @returns {Promise<*>} Result of `fn()`.
 * @private
 */
async function withPendingPlaneFirstBind(key, fn) {
    const previous = pendingPlaneFirstBinds.get(key) ?? Promise.resolve();
    const run      = previous.catch(() => {}).then(fn);
    const tail     = run.catch(() => {});

    pendingPlaneFirstBinds.set(key, tail);

    try {
        return await run
    } finally {
        if (pendingPlaneFirstBinds.get(key) === tail) {
            pendingPlaneFirstBinds.delete(key)
        }
    }
}

/**
 * @summary Resolve the provider login that names the canonical AgentIdentity. Fleet `id` names one
 * resident process/home and may differ when a user owns multiple instances; it is never identity
 * authority.
 * @param {Object} agent Fleet definition.
 * @returns {String} Canonical `@login`.
 * @private
 */
function expectedAgentIdentity(agent) {
    const login = typeof agent?.githubUsername === 'string'
        ? agent.githubUsername.trim().replace(/^@/, '')
        : '';

    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/.test(login)) {
        throw new Error(`startAgentProvisioned: agent '${agent?.id}' has no valid githubUsername identity.`)
    }

    return `@${login}`
}

/**
 * @summary Admit only the exact selected Antigravity profile/runtime context returned by the lifecycle. @private */
function validAntigravityStartContext(context) {
    const capability = context?.capability;

    if (capability?.harnessType !== 'antigravity' || capability.nativeRuntime?.available !== true ||
        typeof capability.nativeRuntime?.fingerprints?.appAsarSha256 !== 'string' ||
        !path.isAbsolute(capability.binaryPath || '') || capability.binaryPath !== capability.launchBinaryPath ||
        !context?.processEnvironment || typeof context.processEnvironment !== 'object' || Array.isArray(context.processEnvironment) ||
        !path.isAbsolute(context.processEnvironment.HOME || '') || !path.isAbsolute(context.registryDirectory || '')) {
        throw new Error('startAgentProvisioned: Antigravity requires a supported installed runtime and the original profile/process context.')
    }

    return context
}

/**
 * @summary Spawn the harness, re-reading the seat's launch authority first.
 *
 * `FleetManager.startAgent` admits a start, but provisioning and preparation are asynchronous, so the
 * authority admitted at entry can be released while they run — and the queued spawn would still land.
 * Every spawn therefore goes through here rather than calling `start` directly: the refusal is read
 * from the registry AT the spawn, not inherited from the entry check, so no await placed above it can
 * reopen the window. The seat's participation is re-read here too, before the registry, so a bench
 * recorded during preparation refuses the spawn; one recorded after this read lands on a started seat.
 *
 * @param {Object}   options
 * @param {Object}   options.lifecycleService   Supervisor supplying `getRegistry()` and `start()`.
 * @param {Object}   options.registry           The lifecycle service's registry — re-read here.
 * @param {String}   options.agentId            Registry agent id.
 * @param {Object}  [options.startOptions]      Forwarded verbatim to `lifecycleService.start`.
 * @param {Function}[options.readParticipation] `() => Promise<Object|null>` the seat's participation now.
 * @returns {Promise<Object>} the agent's lifecycle status.
 * @throws {Error} when the seat's launch authority was released, or its identity benched, while preparation ran.
 * @private
 */
async function spawnPermitted({lifecycleService, registry, agent, instanceRoot, agentId, startOptions, readParticipation, wakeCommand = null}) {
    const checkAdmission = participation => {
        const definition = registry.getAgent(agentId),
              released   = launchRefusalOf(definition),
              refusal    = released ?? launchRefusalOf(definition, participation);

        startOptions?.startSignal?.throwIfAborted();
        if (refusal) {
            throw new Error(`startAgentProvisioned: agent '${agentId}' was ${refusal}; it was ${released ? 'released' : 'benched'} while its start was being prepared, so the harness is not spawned.`)
        }
    };

    checkAdmission(readParticipation ? await readParticipation() : null);
    if (canConfigureCodexHelpers(agent)) {
        try {
            const launcherPath           = await resolveInstalledCodexHookLauncher(lifecycleService.installedRuntime);
            const expectedLauncherSha256 = lifecycleService.installedRuntime?.generation?.codexHookLauncherSha256 ?? null;
            await requireCodexFleetHooks({
                agent, instanceRoot, cwd:startOptions?.cwd, launcherPath, expectedLauncherSha256, wakeCommand, signal:startOptions?.startSignal,
                resolveBinary: () => {
                    if (startOptions?.remoteMcpCapability?.binaryPath) return startOptions.remoteMcpCapability.binaryPath;
                    const generation = lifecycleService.selectedHarnessGeneration(agent.harnessType);
                    return generation ? lifecycleService.harnessGenerationLaunch(agent.harnessType, generation).binaryPath :
                        lifecycleService.getHarnessBinaryPath('codex')
                }
            })
        } finally {
            // A release, bench or Stop during the native check takes precedence over its result.
            checkAdmission(readParticipation ? await readParticipation() : null);
        }
    }

    return startOptions ? lifecycleService.start(agentId, startOptions) : lifecycleService.start(agentId)
}

/**
 * @summary Start a Fleet Manager agent's harness *in its own provisioned repo* — the turnkey
 * "define → start" entry that makes the repo-provisioning chain live.
 *
 * `FleetLifecycleService.start` supervises a process but knows nothing about repos: it spawns the
 * harness in the Fleet Manager's own working directory. This composer closes that gap. Given an agent
 * whose definition carries its working-repo coordinates (`metadata.repo = {cloneUrl, repoSlug}`), it
 * first ensures the target checkout exists — clone-or-reuse, never clobber, via
 * {@link Neo.ai.services.fleet.ensureAgentRepo} — then hydrates the checkout + isolated harness home
 * through {@link Neo.ai.services.fleet.prepareManagedAgentWorkspace}, and only then starts the harness
 * with its `cwd` pinned to the prepared checkout. Fleet Manager auto-memory is checkout-path-keyed, so
 * the path is load-bearing: launching in the wrong or unprepared directory is a silent correctness
 * failure.
 *
 * **Fail-closed:** a provisioning OR preparation error propagates and the harness is NEVER spawned —
 * the Fleet Manager must not launch an agent into an unprovisioned, divergent, unsupported, or
 * identity-colliding directory/home.
 *
 * **The seat's other repositories** (`metadata.repos`, set through `FleetManager.setRepos`) are cloned
 * beside the working checkout with the same PAT before the spawn. They are not fail-closed: one that
 * cannot be cloned is reported on the status and the launch goes on.
 *
 * **Raw launch overrides:** an agent with `metadata.launch` has no repo to provision and no plane
 * placement, so it starts in the inherited cwd; curated seats without `metadata.repo` refuse before
 * secret reads because remote MC/KB servers must be rendered into a managed workspace.
 *
 * **Seat home is a record, not a derivation:** the registry row names `<agentsRoot>/<id>` from birth
 * ({@link Neo.ai.services.fleet.FleetRegistryService#defineAgent}), and a start whose managed root
 * derives a different path is refused before the PAT read and any checkout (`FLEET_SEAT_HOME_MISMATCH`,
 * naming the record and both remedies) — a changed root must never mint a second, empty seat while the
 * real one sits untouched elsewhere. A row older than the record names no home and is refused too
 * (`FLEET_SEAT_HOME_UNBOUND`) until a deliberate act binds it
 * ({@link Neo.ai.services.fleet.FleetRegistryService#relocateSeatHome} from `null`): a directory that
 * happens to exist under the current root carries no binding authority, so nothing is adopted from
 * the filesystem. Only that act, or a deliberate move, rewrites the record.
 *
 * **Memory Core and Knowledge Base live where the team reads them**
 * ({@link Neo.ai.services.fleet.resolveSeatPlaneTarget}). A tenant row keeps its tenant and tenant
 * credential. On the default plane, a start binds the seat PAT already held by the registry only when
 * no plane binding exists; `FleetTenantService` proves the seat identity and served plane before it
 * stores that PAT encrypted. A start that proceeds to provisioning re-reads and re-proves the binding
 * before checkout and carries its target to the child. A tenant can capture its authenticated bootstrap
 * target; unavailable optional plane proof leaves that target absent. Wake arming re-proves its binding
 * before subscription. A seat that reaches Memory Core or Knowledge Base and cannot get there refuses to
 * start and says why: no managed repo to render the remote servers into, a harness with no remote Memory
 * Core, a failed identity/plane proof, failed persistence, or a Fleet that serves neither
 * `fleet.planeBase` nor `fleet.localPlaneBase`. A private per-seat `stdio` store is no fallback. Only a
 * non-tenant curated seat whose `mcpServers` disables both `memory-core` and `knowledge-base` starts
 * without a plane (`placement = null`), keeping local `stdio` servers (`neural-link`, forge workflow).
 *
 * **The seat commits as itself.** Before anything is cloned or bound, a repo-bearing start resolves the identity the
 * seat's commits carry ({@link module:ai/services/fleet/seatGitIdentity.resolveSeatGitIdentity}): its declaration,
 * else its forge account read with its PAT. Without one it refuses (`FLEET_SEAT_GIT_IDENTITY_MISSING`, or
 * `FLEET_SEAT_GIT_IDENTITY_UNKNOWN` when the account could not be read), and a PAT that answers for another account
 * than the seat's refuses as `FLEET_SEAT_GIT_IDENTITY_MISMATCH`, before anything is touched. Every managed checkout then gets that identity
 * in its own config scope and must read it back, with the launch env and without it
 * ({@link module:ai/services/fleet/seatGitIdentity.convergeSeatGitIdentity}); a checkout holding another identity
 * refuses the start (`FLEET_SEAT_GIT_IDENTITY_MISMATCH`) and keeps it. The spawn carries the identity as author and
 * committer, and the lifecycle records the outcome for the seat's status, refusals included.
 *
 * Pure composition over injectable seams: `ensureRepo` (default {@link Neo.ai.services.fleet.ensureAgentRepo}),
 * `prepareWorkspace` (default {@link Neo.ai.services.fleet.prepareManagedAgentWorkspace}), the Git identity pair
 * (`resolveGitIdentity`, `convergeGitIdentity`), and `cloneRepo` (forwarded to provisioning) make the order/failure
 * contract unit-testable without a git binary or filesystem, mirroring the `spawnFn` / `cloneRepo` idioms across the
 * Fleet services.
 *
 * @param {Object}    options
 * @param {Object}    options.lifecycleService The `FleetLifecycleService` (or a stub) that supervises
 *                                             the process — supplies `getRegistry()`, `isRunning(id)`,
 *                                             `status(id)`, `resolveHarnessGeneration(harnessType)`,
 *                                             and `start(id, {cwd})`.
 * @param {String}    options.agentId          The Fleet Manager agent id to start.
 * @param {String}   [options.managedRoot]     The absolute, trusted fleet-managed checkout root —
 *                                             required only when the agent carries `metadata.repo`.
 * @param {String}   [options.planeBase]       The plane the Fleet serves (`fleet.planeBase` in plane-attach
 *                                             mode or `fleet.localPlaneBase` in own mode), as its entrypoint
 *                                             resolved it; omitting it refuses non-tenant curated starts
 *                                             whenever `memory-core` or `knowledge-base` is enabled.
 * @param {Function|null} [options.provisionPlaneCredential=null] Optional async own-mode credential
 *                                             provisioner `({agentId, expectedIdentity, agentIdentityNodeId, planeBase}) => Promise<String>`
 *                                             used when no plane credential is bound yet; omitted, falls
 *                                             back to the seat's existing Forge PAT.
 * @param {Function} [options.cloneRepo]       `(cloneUrl, repoPath) => Promise<void>` clone seam,
 *                                             forwarded to `ensureRepo`; defaults to a real `git clone`.
 * @param {Function} [options.ensureRepo]      The repo-provisioning composer; defaults to
 *                                             {@link Neo.ai.services.fleet.ensureAgentRepo}, injectable
 *                                             for tests.
 * @param {Function} [options.fastForwardRepo] `({repoPath, cloneUrl, credential, credentialOrigin, signal}) => Promise<Object>`,
 *                                             one checkout's fast-forward before its install; defaults to
 *                                             {@link module:ai/services/fleet/ensureAgentRepo.fastForwardAgentRepo}.
 * @param {Function} [options.prepareWorkspace] The post-provisioning workspace/home composer; defaults
 *                                              to {@link Neo.ai.services.fleet.prepareManagedAgentWorkspace}.
 * @param {Function} [options.importMemory]     The adopted seat's memory convergence before preparation;
 *                                              defaults to {@link module:ai/services/fleet/seatMemoryImport.importSeatMemory}.
 * @param {Function} [options.installDependencies] `({checkouts, seatRoot, signal, skipSignal, onRows}) => Promise<Object[]>`,
 *                                              each checkout's locked dependencies before the spawn; defaults to
 *                                              {@link module:ai/services/fleet/installAgentRepoDependencies.installSeatDependencies}.
 * @param {AbortSignal} [options.dependencySkipSignal] The operator's Skip of this Start's install: the interrupted
 *                                              checkouts read `skipped` and the launch goes on.
 * @param {Function} [options.resolveGitIdentity]  `({agent, credential}) => Promise<Object>`, the identity the seat's
 *                                                 commits carry; defaults to `resolveSeatGitIdentity`.
 * @param {Function} [options.convergeGitIdentity] `({repoPath, identity}) => Promise<Object>`, one checkout brought to
 *                                                 that identity; defaults to `convergeSeatGitIdentity`.
 * @param {Function} [options.convergeCompactWindow] `({repoRoot, compactWindow}) => Promise<Boolean>`, a declared
 *                                                 compact window written into the prepared checkout; defaults to
 *                                                 {@link module:ai/services/fleet/seatCompactWindow.convergeSeatCompactWindow}.
 * @param {Function} [options.proveForgeAccount]   `({agent, credential}) => Promise<{ok}>`, whether a PAT a Claude
 *                                                 Desktop seat's MCP child redeems is the seat's own; defaults to
 *                                                 `proveSeatForgeAccount`.
 * @param {Function} [options.readModelCatalog]    `({agent, instanceRoot, lifecycleService}) => Promise<Object|null>`, the
 *                                                 catalog the seat's harness offers, kept for Configuration and
 *                                                 checked against a declared model; defaults to
 *                                                 {@link module:ai/services/fleet/seatModelCatalog.readSeatModelCatalog}.
 * @param {Function} [options.readParticipation]   `() => Promise<Object|null>`, the seat's participation as its
 *                                                 identity node records it, re-read before the spawn; absent, the
 *                                                 spawn checks the registry alone.
 * @param {Function} [options.excludeWorkspaceFiles] Local Git exclusion writer for Antigravity artifacts; test seam.
 * @param {Function} [options.bindProject] Curated Antigravity project binder; test seam.
 * @param {Function} [options.acquireRuntimeReferences] Existing runtime-parent lease acquisition; test seam.
 * @param {Function} [options.probeAntigravityRuntimeFn] Re-probe seam for the selected Antigravity binary.
 * @param {Function} [options.prepareNativeWake] Optional wake-only preparation after workspace validation.
 * @param {Function|null} [options.recordPresence=null] Optional presence writer override for self-owning ACP seats.
 * @param {Function|null} [options.recordTurnPresence=null] Optional MCP turn-presence transport seam for ACP seats.
 * @param {Object}   [options.tenantService]     Remote tenant authority. Lazily imports the real
 *                                              singleton only for an opted-in remote seat.
 * @param {Number}   [options.admissionMark]    The non-Stop admission revocation mark, read where the managed
 *                                              Start began; omitted, this composer reads it before its first
 *                                              await.
 * @param {AbortSignal} [options.startSignal] The lifecycle-owned pending attempt. Omitted, this
 *                                              direct composer registers and finishes its own attempt.
 * @param {String}   [options.instanceRoot]     Explicit harness-home root; omitted ⇒ the lifecycle
 *                                              service's config-resolved `getInstanceRoot()` value.
 * @param {String}   [options.agentosRuntimeRoot] Installed AgentOS runtime root; defaults to the
 *                                                package root containing this composer.
 * @param {String}   [options.nodePath]         Node executable override in checkout mode. Packaged
 *     preparation uses the verified Fleet boot runtime; disagreeing root or executable overrides refuse.
 * @returns {Promise<Object>} the agent's lifecycle status (see `FleetLifecycleService.status`). A prepared
 *   seat's status also carries `seatInstructions`, the preparer's decision about its instructions file,
 *   so whoever starts the seat sees why it got, kept or lost one, and an adopted seat `memoryImport`
 *   (`{state: 'copied' | 'present', source, destination, files}`). A seat with other repositories also
 *   carries `repos`: `[{repoSlug, state: 'prepared' | 'failed', reason?}]`, where a failed entry's
 *   `reason` is the failure's credential-redacted, bounded diagnostic. A repo-bearing seat's status carries
 *   `dependencies`, one row per checkout it works in, the working one first:
 *   `[{repoSlug, state: 'installed' | 'present' | 'unverified' | 'not-applicable' | 'skipped' | 'failed', reason?, update?, seatStart?}]`,
 *   where `update` is the checkout's fast-forward before its install (`{state: 'fast-forwarded' | 'up-to-date' |
 *   'skipped' | 'failed', reason?, from?, to?}`) and `seatStart` its repository's own start step after it
 *   (`{state: 'ran' | 'failed' | 'skipped' | 'canceled', reason?}`). Stop returns a finite
 *   `{id, state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'}` for this attempt;
 *   it never replaces a newer launch's record.
 *   Claude preparation may also return `repoTrust`: per-assignment file-projection observations
 *   (`projected`, `trusted`, `distrusted`, or `unverified`), not native-session acceptance receipts.
 *   An Antigravity Start whose project binding a new, unproven build refused runs once more on the family's
 *   newest proven build (`lifecycleService.harnessBindingRetry`), and answers with that retry.
 * @throws {Error} when `lifecycleService` / `agentId` is missing, the agent is unknown or has no GitHub
 *   PAT stored (refused before any checkout), the seat cannot reach the Memory Core it must use (see
 *   above; refused before any checkout), `managedRoot`
 *   is absent for a repo-bearing agent, a repo-bearing raw launch override would bypass curated
 *   preparation, the managed root derives a seat home other than the recorded one or the row records
 *   none (`FLEET_SEAT_HOME_MISMATCH` / `FLEET_SEAT_HOME_UNBOUND`, refused before the PAT read),
 *   provisioning/preparation fails (re-thrown — no spawn), a consented memory import left the seat's
 *   memory empty (`FLEET_SEAT_MEMORY_IMPORT_UNCONVERGED`, no spawn), the seat has no Git identity to commit under
 *   or a checkout holds another (`FLEET_SEAT_GIT_IDENTITY_MISSING` / `_UNKNOWN` / `_MISMATCH`, no spawn), or the
 *   seat's launch authority was released, or its identity benched, while preparation ran ({@link spawnPermitted}).
 */
export async function startAgentProvisioned(options = {}) {
    const {lifecycleService, agentId} = options;

    if (!lifecycleService) throw new Error("startAgentProvisioned: 'lifecycleService' is required.");
    if (!agentId)          throw new Error("startAgentProvisioned: 'agentId' is required.");

    const ownAttempt  = !options.startSignal,
          startSignal = options.startSignal ?? lifecycleService.beginStart(agentId);

    try {
        startSignal.throwIfAborted();
        const status = await provisionWithBindingRetry({...options, startSignal});
        return startSignal.aborted ? lifecycleService.canceledStart(agentId) : status
    } catch (error) {
        if (startSignal.aborted) return lifecycleService.canceledStart(agentId);
        throw error
    } finally {
        if (ownAttempt) lifecycleService.finishStart(agentId, startSignal)
    }
}

/**
 * @summary {@link provisionAgent}, once more when the lifecycle grants a refused Antigravity binding a retry on the
 * newest proven build. The refusal counts against the refused build only when that retry binds; a refused retry
 * is final, counts nothing, and its error is the Start's answer.
 * @param {Object} options The public composer's options plus its registered `startSignal`.
 * @returns {Promise<Object>} The prepared seat's status.
 * @private
 */
async function provisionWithBindingRetry(options) {
    const {lifecycleService, startSignal} = options;

    try {
        return await provisionAgent(options)
    } catch (error) {
        const retry = !startSignal.aborted && typeof lifecycleService.harnessBindingRetry === 'function'
            ? lifecycleService.harnessBindingRetry(error)
            : null;

        if (!retry) throw error;

        const status = await provisionAgent(options, retry);
        await lifecycleService.recordHarnessBindingRefusal(retry);
        return status
    }
}

/**
 * @summary Prepare and launch under the caller's lifecycle-owned pending attempt.
 * @param {Object} options The public composer's options plus its registered `startSignal`.
 * @param {Object|null} [retry=null] A binding retry the lifecycle granted, pinning the newest proven Antigravity
 *     build; a second argument, so no caller's options can set it.
 * @returns {Promise<Object>} The prepared seat's status.
 * @private
 */
async function provisionAgent({
    lifecycleService,
    agentId,
    managedRoot,
    repoMirrorRoot = null,
    planeBase = null,
    provisionPlaneCredential = null,
    cloneRepo,
    ensureRepo = ensureAgentRepo,
    fastForwardRepo = fastForwardAgentRepo,
    prepareWorkspace = prepareManagedAgentWorkspace,
    prepareNativeWake = null,
    wakeBinding = null,
    importMemory = importSeatMemory,
    installDependencies = installSeatDependencies,
    dependencySkipSignal,
    resolveGitIdentity = resolveSeatGitIdentity,
    convergeGitIdentity = convergeSeatGitIdentity,
    convergeCompactWindow = convergeSeatCompactWindow,
    proveForgeAccount = proveSeatForgeAccount,
    readModelCatalog = readSeatModelCatalog,
    excludeWorkspaceFiles = excludeManagedWorkspaceFiles,
    bindProject = bindAntigravityProject,
    acquireRuntimeReferences = waitForRuntimeGenerationReferences,
    probeAntigravityRuntimeFn = probeAntigravityRuntime,
    recordPresence = null,
    recordTurnPresence = null,
    readParticipation = null,
    tenantService = null,
    admissionMark = null,
    trialGenerationId = null,
    startSignal,
    instanceRoot,
    agentosRuntimeRoot,
    nodePath
} = {}, retry = null) {
    if (!lifecycleService) throw new Error("startAgentProvisioned: 'lifecycleService' is required.");
    if (!agentId)          throw new Error("startAgentProvisioned: 'agentId' is required.");

    // Already running ⇒ short-circuit to the current status; do not re-provision. `start` is itself
    // idempotent while running, but provisioning ahead of it would be a pointless git inspection on an
    // agent that is already up.
    if (lifecycleService.isRunning(agentId)) return lifecycleService.status(agentId);

    const installedRuntime = lifecycleService.installedRuntime;
    if (installedRuntime) {
        if ((agentosRuntimeRoot !== undefined && agentosRuntimeRoot !== installedRuntime.runtimeRoot) ||
            (nodePath !== undefined && nodePath !== installedRuntime.executable)) {
            throw new Error('startAgentProvisioned: packaged runtime overrides disagree with the verified Fleet boot runtime.')
        }
        agentosRuntimeRoot = installedRuntime.runtimeRoot;
        nodePath           = installedRuntime.executable;
    } else {
        if (agentosRuntimeRoot === undefined) agentosRuntimeRoot = DEFAULT_AGENTOS_RUNTIME_ROOT;
    }

    const registry = lifecycleService.getRegistry(),
          agent    = registry.getDefinition?.(agentId) ?? registry.getAgent(agentId);
    if (!agent) throw new Error(`startAgentProvisioned: unknown agent '${agentId}'.`);
    lifecycleService.assertNoPendingRemoval?.(agentId);

    // What the seat says about its model belongs to this start: one refused before the model check, or with
    // nothing declared, must not leave an earlier refusal standing as its cause.
    lifecycleService.setSeatModel?.(agentId, null);

    // A raw launch override renders no MCP config, so it has no placement. When the Fleet serves no
    // plane and the seat declares neither a tenant nor enabled MC/KB servers, it stays local-only
    // (preserving resident neural-link/forge rows without private per-seat MC/KB fallback).
    const
        repo         = agent.metadata?.repo,
        target       = agent.mcpTarget,
        mcpMatrix    = agent.metadata?.launch ? null : resolveMcpMatrix(agent.mcpServers, mcpCatalogFor(agent.forge)),
        usesPlaneMcp = Boolean(mcpMatrix && (mcpMatrix['memory-core'] || mcpMatrix['knowledge-base'])),
        placement    = agent.metadata?.launch || (!planeBase && !target && !usesPlaneMcp)
            ? null
            : resolveSeatPlaneTarget({target, harnessType: agent.harnessType, planeBase}),
        remote       = target?.kind === 'tenant' || placement?.kind === 'plane';

    // Structural refusals first: none of them may read a secret.
    if (!repo && remote) {
        throw new Error(`startAgentProvisioned: agent '${agentId}' reaches its Memory Core remotely and requires a managed repo, the workspace its remote servers are rendered into.`)
    }

    if (placement?.kind === 'refused') {
        throw new Error(`startAgentProvisioned: agent '${agentId}' cannot start: ${placement.reason}.`)
    }

    // The managed-workspace contract is coupled to Fleet's curated harness launch. A repo-bearing raw
    // override can execute an unrelated command and consumes no derived home/MCP artifacts, so
    // reporting it as prepared would be a false resident-ready claim.
    if (repo && agent.metadata?.launch) {
        throw new Error(`startAgentProvisioned: repo-bearing agent '${agentId}' uses a raw metadata.launch override; curated managed-workspace preparation is required.`);
    }

    // Every seat the Fleet launches itself has a seat directory under the agents root — the managed
    // clone, the harness home, the survivor lease — repo or not; only a raw `metadata.launch` override
    // derives no home. The registry names where that directory lives, and the agents root derives the
    // same path at every start. A different derivation means the root changed under a materialized
    // seat, and going on would mint a second, empty seat while the real one sits untouched elsewhere
    // — refused before the PAT read, any checkout and any home effect, naming the record and both ways out.
    if (!agent.metadata?.launch) {
        if (!managedRoot) {
            throw new Error(`startAgentProvisioned: 'managedRoot' is required to place the seat home for agent '${agentId}'.`);
        }

        const
            seatHome         = path.resolve(managedRoot, agentId),
            recordedSeatHome = agent.seatHome ?? null;

        if (recordedSeatHome && recordedSeatHome !== seatHome) {
            throw Object.assign(new Error(
                `startAgentProvisioned: agent '${agentId}' records its seat home at '${recordedSeatHome}', but the current agents root derives '${seatHome}'. Nothing was created. Restore the previous agents root, or move the seat deliberately and relocate its record.`
            ), {code: 'FLEET_SEAT_HOME_MISMATCH', recordedSeatHome, derivedSeatHome: seatHome})
        }

        // A row older than the record names no home. A directory under the current root carries no
        // binding authority — the stray empty seat an earlier start minted satisfies that test as well
        // as the real one — so nothing is adopted here: the start refuses until a deliberate act
        // (relocateSeatHome from nothing) names the directory the seat's files live in.
        if (!recordedSeatHome) {
            throw Object.assign(new Error(
                `startAgentProvisioned: agent '${agentId}' was registered before Fleet recorded seat homes and names none; the current agents root derives '${seatHome}'. Nothing was created; bind its home deliberately (relocateSeatHome from null) to the directory its files live in, then start it again.`
            ), {code: 'FLEET_SEAT_HOME_UNBOUND', derivedSeatHome: seatHome})
        }
    }

    if (repo && (typeof agentosRuntimeRoot !== 'string' || !path.isAbsolute(agentosRuntimeRoot))) {
        throw new Error(`startAgentProvisioned: 'agentosRuntimeRoot' must be an absolute path for agent '${agentId}'.`)
    }

    // A family that starts from harness generations admits a new installed build here, before anything reads the
    // harness (the catalog, the capability proof) or touches the checkout; one with no admitted build refuses here.
    // An explicit Antigravity build trial resolves its waiting build directly rather than bootstrapping.
    const explicitTrial = retry === null && trialGenerationId !== null;

    if (!explicitTrial || agent.harnessType !== 'antigravity') {
        await lifecycleService.resolveHarnessGeneration(agent.harnessType);
        startSignal.throwIfAborted()
    }

    // Resolve Antigravity's selected native build, profile environment, and registry before credential reads or
    // checkout effects. The profile probe remains a closed-seat gate below, before any managed file is touched.
    let antigravityStartContext = null;

    if (repo && agent.harnessType === 'antigravity') {
        if (typeof lifecycleService.resolveAntigravityStartContext !== 'function') {
            throw new Error('startAgentProvisioned: Antigravity has no trusted lifecycle context resolver.')
        }

        antigravityStartContext = validAntigravityStartContext(
            explicitTrial
                ? await lifecycleService.resolveAntigravityStartContext(agent, null, {trialGenerationId})
                : await lifecycleService.resolveAntigravityStartContext(agent, retry)
        );
        startSignal.throwIfAborted()
    }

    // Non-Stop admission invalidations retain their mark; Stop is owned by the lifecycle signal. Codex Desktop
    // seats start only Neural Link through the issuer, whose Bridge token renews at every
    // launch (and over parent IPC); their other rows keep the seat env the Fleet spawns them with.
    const
        desktopRows    = Boolean(repo) && ['claude-desktop', 'antigravity'].includes(agent.harnessType),
        launchedRows   = Boolean(repo) && agent.harnessType === 'codex-desktop' ? ['neural-link'] : null,
        admission      = desktopRows || launchedRows ? lifecycleService.getLaunchAdmission() : null,
        admissionSince = admission ? admissionMark ?? admission.revocationMark(agentId) : null;

    // Resolve the resident child envelope and seat PAT before any checkout/config mutation.
    // The same resolved envelope names the rendered slots and supplies the eventual spawn.
    const residentInputs         = installedRuntime && admission ? lifecycleService.captureResidentMcpInputs(agent, {remote}) : null;
    const resolvedResidentMcpEnv = residentInputs?.environment ?? lifecycleService.resolveResidentMcpEnvironment(agent, {remote});
    const patOwner               = desktopRows ? createSeatPatOwner({registry, agent, proveForgeAccount}) : null;

    const replacementState = typeof registry.getCredentialReplacementState === 'function'
        ? registry.getCredentialReplacementState(agentId)
        : null;
    if (replacementState) {
        const
            surface = replacementState.surface === 'plane' ? 'plane' : 'forge',
            reason  = replacementState.state === 'corrupt'
                ? `agent '${agentId}' cannot start because its credential replacement journal cannot be read; repair or re-run replaceSeatCredential before starting it.`
                : `agent '${agentId}' has an incomplete credential replacement across its forge and plane stores; re-run replaceSeatCredential to reconcile it before starting.`;
        throw Object.assign(new Error(`startAgentProvisioned: ${reason}`), {
            code             : 'FLEET_SEAT_CREDENTIAL_REPLACEMENT_INCOMPLETE',
            cause            : 'indeterminate',
            surface,
            credentialRefusal: Object.freeze({surface, cause: 'indeterminate', verdict: 'refused', status: null, reason})
        })
    }

    const resolvedCredential = registry.resolveCredential(agentId);

    // the creation test, applied to what is stored: a blank value written before the requirement
    // is no PAT either
    if (typeof resolvedCredential !== 'string' || resolvedCredential.trim() === '') {
        const reason = `agent '${agentId}' has no GitHub PAT stored; store one before starting it.`;
        throw Object.assign(new Error(`startAgentProvisioned: ${reason}`), {
            cause            : 'indeterminate',
            surface          : 'forge',
            credentialRefusal: Object.freeze({surface: 'forge', cause: 'indeterminate', verdict: 'refused', status: null, reason})
        })
    }

    // What the seat's harness offers is read at every start, declared or not, before the harness is configured or
    // launched: Configuration offers it while the seat runs, and a declared value it lacks refuses here. Only a
    // complete catalog proves an absence. A Codex read runs the harness's app-server in the seat's home, where it
    // writes its own state, and is over before the start goes on.
    const readOffered = async () => {
        const
            catalog     = await readModelCatalog({agent, instanceRoot: instanceRoot ?? lifecycleService.getInstanceRoot?.(), lifecycleService}),
            unavailable = unofferedDeclaration(catalog, agent);

        startSignal.throwIfAborted();
        if (catalog?.stillRunning) {
            throw Object.assign(new Error(`startAgentProvisioned: agent '${agentId}' cannot start: ${catalog.reason}. Nothing was cloned or configured and the harness did not start; start it again once that process has ended.`), {code: 'FLEET_SEAT_HOME_IN_USE'})
        }

        if (catalog && catalog.state !== 'unsupported') {
            lifecycleService.setSeatCatalog?.(agentId, catalog);
            (agent.model || agent.reasoningEffort) && lifecycleService.setSeatModel?.(agentId, {state: unavailable ? 'refused' : catalog.state, model: agent.model ?? null, reasoningEffort: agent.reasoningEffort ?? null, reason: unavailable ?? catalog.reason})
        }

        if (unavailable) {
            throw Object.assign(new Error(`startAgentProvisioned: agent '${agentId}' cannot start: ${unavailable}. Nothing was cloned or configured and the harness did not start. Change it in Detail › Configuration, then start it again.`), {code: 'FLEET_SEAT_MODEL_UNAVAILABLE'})
        }
    };

    // No repo coordinates ⇒ nothing to provision; start in the inherited cwd (backward-compatible).
    // A consented memory import converges into the managed workspace, so without one it cannot.
    if (!repo) {
        if (agent.memoryImport && agent.memoryImport !== MEMORY_IMPORT_NONE) {
            throw Object.assign(new Error(
                "startAgentProvisioned: the memory import needs the seat's repository: set it before starting it."
            ), {code: 'FLEET_SEAT_MEMORY_IMPORT_UNCONVERGED', source: agent.memoryImport, destination: null, step: 'memory import'})
        }

        await readOffered();

        return spawnPermitted({lifecycleService, registry, agent, instanceRoot:instanceRoot ?? lifecycleService.getInstanceRoot?.(),
            agentId, readParticipation, startOptions: {
                resolvedCredential,
                startSignal,
                ...(typeof recordPresence === 'function' ? {recordPresence} : {}),
                ...(typeof recordTurnPresence === 'function' ? {recordTurnPresence} : {})
            }});
    }

    // The identity the seat's commits carry, resolved before anything is cloned or bound: without one, every commit
    // would name whoever the host's Git config names.
    const gitIdentity = await resolveGitIdentity({agent, credential: resolvedCredential});
    startSignal.throwIfAborted();

    if (gitIdentity.state === 'missing' || gitIdentity.state === 'unknown' || gitIdentity.state === 'mismatch') {
        lifecycleService.setGitIdentity?.(agentId, gitIdentity);
        const refusal = credentialRefusalOf(gitIdentity, 'forge');

        throw Object.assign(new Error({
            missing : `startAgentProvisioned: agent '${agentId}' has no Git identity to commit under: ${gitIdentity.reason}. Nothing was changed. Declare the name and email its commits carry (gitName and gitEmail), then start it again.`,
            unknown : `startAgentProvisioned: agent '${agentId}' cannot start until its Git identity is known: ${gitIdentity.reason}. Nothing was changed. Check its PAT and its forge, or declare the name and email its commits carry (gitName and gitEmail), then start it again.`,
            mismatch: `startAgentProvisioned: agent '${agentId}' would commit as another account: ${gitIdentity.reason}. Nothing was changed. Store the seat's own PAT, or declare the name and email its commits carry (gitName and gitEmail), then start it again.`
        }[gitIdentity.state]), {
            code             : `FLEET_SEAT_GIT_IDENTITY_${gitIdentity.state.toUpperCase()}`,
            gitIdentity,
            cause            : refusal.cause,
            surface          : 'forge',
            credentialRefusal: refusal
        })
    }

    // read after the identity check, so its refusals stay true that nothing was changed
    await readOffered();

    // App-bundle profile files are rewritten below, which only a closed application tolerates. The lifecycle's
    // own record says the seat is not running; an outside process holding this exact profile refuses the Start.
    if (desktopRows) {
        const inUse = lifecycleService.desktopProfileInUse(agent);

        if (inUse !== false) {
            const application = agent.harnessType === 'antigravity' ? 'Antigravity' : 'Claude Desktop';
            throw Object.assign(new Error(`startAgentProvisioned: agent '${agentId}' cannot start: ${inUse
                ? `its ${application} profile is open in a process this Fleet does not supervise. Quit that ${application}, then start the seat again`
                : `the process table could not be read to confirm its ${application} is closed`}. Nothing was cloned or configured.`), {code: 'FLEET_SEAT_PROFILE_IN_USE'})
        }
    }

    const commitIdentity = {name: gitIdentity.name, email: gitIdentity.email};

    // A Claude Desktop seat's MCP children redeem its credentials later, each from the owner selected here and
    // proved the way this Start proves it: the PAT from the registry, the plane credential from its tenant or
    // binding, never the one for the other.
    let
        remotePlan                   = null,
        resolvedMcpCredential,
        resolvedMcpTarget,
        remoteCapability             = antigravityStartContext?.capability ?? null,
        planeOwner                   = null;

    const activeTenantService = remote ? tenantService ?? (await import('./FleetTenantService.mjs')).default : null;
    startSignal.throwIfAborted();

    if (target?.kind === 'tenant') {
        remotePlan = activeTenantService.resolveMcpResources(target.tenantId);

        if (!remotePlan) {
            throw new Error(`startAgentProvisioned: MCP tenant '${target.tenantId}' is unavailable for agent '${agentId}'.`)
        }

        resolvedMcpCredential = activeTenantService.resolveMcpCredential(target.tenantId);

        if (!resolvedMcpCredential) {
            throw new Error(`startAgentProvisioned: MCP tenant '${target.tenantId}' has no plane credential for agent '${agentId}'.`)
        }

        remoteCapability ??= await lifecycleService.assertRemoteMcpCapability(agent, {
            mainCheckout: agentosRuntimeRoot,
            nodePath
        });
        startSignal.throwIfAborted();

        const expectedIdentity = expectedAgentIdentity(agent),
              requirePlane     = installedRuntime && desktopRows;
        const probeArgs = {
            tenantId  : target.tenantId,
            credential: resolvedMcpCredential,
            expectedIdentity
        };
        let readiness = await activeTenantService.probeSeatCredential({...probeArgs, servedPlane: true});
        startSignal.throwIfAborted();

        const provenPlane = tenantProvesSeat(readiness, expectedIdentity) ? servedPlaneBinding(readiness) : null;

        // Optional plane reads can fail after ordinary readiness; a second ordinary proof carries no target.
        if (!requirePlane && !tenantProvesSeat(readiness, expectedIdentity)) {
            readiness = await activeTenantService.probeSeatCredential(probeArgs)
        }
        startSignal.throwIfAborted();

        if (!tenantProvesSeat(readiness, expectedIdentity)) {
            const refusal = credentialRefusalOf(readiness, 'plane');
            throw Object.assign(
                new Error(`startAgentProvisioned: remote MCP credential readiness failed for agent '${agentId}'.`),
                {cause: refusal.cause, surface: 'plane', credentialRefusal: refusal}
            )
        }

        if (requirePlane && !provenPlane) throw new Error('startAgentProvisioned: the tenant did not prove one original plane for runtime recovery.');
        if (provenPlane) resolvedMcpTarget = normalizeExpectedPlaneTarget({planeId: provenPlane.id, dataRoot: provenPlane.dataRoot});
        if (desktopRows) planeOwner = createTenantBearerOwner({tenantService: activeTenantService, agentId, tenantId: target.tenantId,
            endpoint: remotePlan.endpoint, expectedIdentity, provenPlane});
    } else if (placement?.kind === 'plane') {
        const
            expectedIdentity = expectedAgentIdentity(agent),
            storedArgs       = {planeBase: placement.endpoint, agentId};

        let stored = activeTenantService.resolveSeatPlaneCredential(storedArgs);

        remotePlan            = placement;
        remoteCapability      ??= await lifecycleService.assertRemoteMcpCapability(agent, {
            mainCheckout: agentosRuntimeRoot,
            nodePath
        });
        startSignal.throwIfAborted();

        if (!stored) {
            const bindPlaneCredential = async () => {
                const initialPlaneCredential = typeof provisionPlaneCredential === 'function'
                    ? await provisionPlaneCredential({
                        agentId,
                        expectedIdentity,
                        agentIdentityNodeId: `AGENT_IDENTITY:${expectedIdentity}`,
                        planeBase          : placement.endpoint
                    })
                    : resolvedCredential;
                startSignal.throwIfAborted();

                const binding = await activeTenantService.storeSeatPlaneCredential({
                    ...storedArgs,
                    identity  : expectedIdentity,
                    credential: initialPlaneCredential,
                    ifAbsent  : true
                });
                startSignal.throwIfAborted();

                const currentStored = activeTenantService.resolveSeatPlaneCredential(storedArgs);

                if (!currentStored) {
                    if (binding?.status !== 'stored') {
                        const refusal = credentialRefusalOf(binding, 'plane');
                        throw Object.assign(
                            new Error(
                                typeof provisionPlaneCredential === 'function'
                                    ? `startAgentProvisioned: agent '${agentId}' could not bind its provisioned plane credential to the Fleet plane at ${placement.endpoint}: ${binding?.reason ?? 'the credential was not accepted'}.`
                                    : `startAgentProvisioned: agent '${agentId}' could not bind its existing PAT to the Fleet plane at ${placement.endpoint}: ${binding?.reason ?? 'the credential was not accepted'}.`
                            ),
                            {cause: refusal.cause, surface: 'plane', credentialRefusal: refusal}
                        )
                    }

                    throw Object.assign(
                        new Error(`startAgentProvisioned: agent '${agentId}' plane binding was not readable after storage.`),
                        {
                            cause            : 'indeterminate',
                            surface          : 'plane',
                            credentialRefusal: Object.freeze({surface: 'plane', cause: 'indeterminate', verdict: 'refused', status: null, reason: 'plane binding was not readable after storage'})
                        }
                    )
                }

                return currentStored
            };

            stored = typeof provisionPlaneCredential === 'function'
                ? await withPendingPlaneFirstBind(`${placement.endpoint}\0${agentId}`, async () => {
                    startSignal.throwIfAborted();
                    return activeTenantService.resolveSeatPlaneCredential(storedArgs) ?? await bindPlaneCredential()
                })
                : await bindPlaneCredential()
        }

        resolvedMcpCredential = stored.credential;

        const readiness = await activeTenantService.probeSeatPlaneCredential({
            planeBase    : placement.endpoint,
            credential   : stored.credential,
            expectedIdentity,
            expectedPlane: stored.plane
        });
        startSignal.throwIfAborted();

        if (!readiness?.ok) {
            const refusal = credentialRefusalOf(readiness, 'plane');
            throw Object.assign(
                new Error(`startAgentProvisioned: agent '${agentId}' cannot use its plane at ${placement.endpoint}: ${readiness?.reason ?? 'the readiness probe failed'}.`),
                {cause: refusal.cause, surface: 'plane', credentialRefusal: refusal}
            )
        }

        // proved against the plane this Start met, so a binding moved to another plane does not carry over
        const provenPlane = stored.plane;
        resolvedMcpTarget = normalizeExpectedPlaneTarget({planeId: provenPlane.id, dataRoot: provenPlane.dataRoot});

        if (!resolvedMcpTarget) throw new Error('startAgentProvisioned: invalid stored MCP plane target.');

        if (desktopRows) planeOwner = createSeatPlaneOwner({tenantService: activeTenantService, agentId,
            planeBase: placement.endpoint, expectedIdentity, provenPlane});
    }

    // Ensure the checkout exists (clone-or-reuse, never clobber). A throw here propagates: the harness
    // is never spawned into an unprovisioned / conflicting directory (fail-closed). Input validation
    // (managedRoot / agentId / repoSlug / a missing cloneUrl when a clone is needed) is inherited from
    // the provisioning chain's own contracts — not re-implemented here. The seat's own PAT
    // authenticates its clone, so a private repo needs no credentials on the Fleet host. The PAT is
    // presented only to the origin it was stored for (a GitLab seat's `forgeHost`, else GitHub's).
    const
        credentialOrigin           = agent.forgeHost,
        {repoPath: targetRepoRoot} = await ensureRepo({
            managedRoot,
            agentId,
            repoSlug  : repo.repoSlug,
            cloneUrl  : repo.cloneUrl,
            credential: resolvedCredential,
            credentialOrigin,
            ...(repoMirrorRoot ? {mirrorRoot: repoMirrorRoot} : {}),
            cloneRepo
        });
    startSignal.throwIfAborted();

    const antigravityExclusion = antigravityStartContext
        ? excludeWorkspaceFiles({targetRepoRoot})
        : null;
    startSignal.throwIfAborted();

    // Additional repositories use the same ordered preparation as the live-seat operation. The
    // working checkout remains the launch gate; a failed additional clone remains a redacted row.
    const
        additional = await ensureAgentRepos({
            repos: agent.metadata?.repos ?? [], managedRoot, agentId, credential: resolvedCredential,
            credentialOrigin, ...(repoMirrorRoot ? {mirrorRoot: repoMirrorRoot} : {}), cloneRepo, ensureRepo, via: 'start',
            isCurrent: () => {startSignal.throwIfAborted(); return true}
        }),
        repos = additional.repos,
        checkouts = [{...repo, repoPath: targetRepoRoot}, ...additional.checkouts];

    // Every checkout the seat commits in carries its identity before anything runs there. One that holds another
    // identity keeps it, and the start stops: a disagreement is never masked by the launch env.
    for (const {repoPath: checkout} of checkouts) {
        const outcome = await convergeGitIdentity({repoPath: checkout, identity: commitIdentity});
        startSignal.throwIfAborted();

        if (outcome.state !== 'converged') {
            lifecycleService.setGitIdentity?.(agentId, {...gitIdentity, state: 'mismatch'});

            throw Object.assign(new Error(
                `startAgentProvisioned: agent '${agentId}' commits as '${commitIdentity.name} <${commitIdentity.email}>', but its checkout '${checkout}' ${outcome.reason}. The harness is not spawned, and no identity the Fleet did not write was changed. Declare the identity the seat commits as, or remove the other one from that checkout's Git config, then start it again.`
            ), {code: 'FLEET_SEAT_GIT_IDENTITY_MISMATCH', repoPath: checkout, found: outcome.found, gitIdentity})
        }
    }

    lifecycleService.setGitIdentity?.(agentId, gitIdentity);

    // Each checkout first moves to its remote's default branch, when that moves nothing a seat wrote, so the install
    // below reads the lockfile its session will work with. The install gets each outcome, which its row carries as
    // `update` and which decides whether a tree the Fleet did not install may be adopted. Like the install's, no
    // outcome stops the launch.
    const updates = await Promise.all(checkouts.map(({repoPath, cloneUrl}) => fastForwardRepo({repoPath, cloneUrl,
        credential: resolvedCredential, credentialOrigin, signal: startSignal})));
    startSignal.throwIfAborted();

    // Each checkout's locked dependencies go in before anything runs there, so the seat's first session finds the
    // skills its instructions name. Like an other repository's clone, no outcome stops the launch, and neither does a
    // Skip; a Stop during the install does, after `npm` has exited. The rows reach the seat's status as they change,
    // and the final ones stay there as this attempt's outcome, launched or not.
    const dependencyRows = await installDependencies({
        checkouts : checkouts.map((checkout, index) => updates[index] ? {...checkout, update: updates[index]} : checkout),
        seatRoot  : path.resolve(managedRoot, agentId),
        signal    : startSignal,
        skipSignal: dependencySkipSignal,
        onRows    : rows => lifecycleService.setPendingDependencies(agentId, startSignal, rows)
    });
    lifecycleService.setPendingDependencies(agentId, startSignal, dependencyRows);
    startSignal.throwIfAborted();

    // Preparation is a mandatory gate for repo-bearing agents. The lifecycle owns the resolved
    // instance-root SSOT; the explicit option is only a test/per-tenant seam. A preparation throw
    // propagates, so `start` is never called over divergent or unsupported resident state.
    const seatInstanceRoot = instanceRoot ?? lifecycleService.getInstanceRoot?.();

    // A moved seat's row names the home it left (`relocateSeatHome`), and a renamed one also its former id
    // (`renameAgent`). When the harness homes live in the seat folders, as they do under one agents root, that
    // home is where Fleet rendered the files the copy carries, under the id it is named after, and the
    // preparation re-derives them for this home. The home may be named after this id (a later root move) or the
    // former one, and nothing else.
    const
        previousName    = typeof agent.previousSeatHome === 'string' ? path.basename(agent.previousSeatHome) : null,
        previousAgentId = previousName && [agentId, agent.previousId].includes(previousName) &&
            path.resolve(seatInstanceRoot) === path.resolve(managedRoot) ? previousName : null,
        previousInstanceRoot = previousAgentId ? path.dirname(agent.previousSeatHome) : null;

    // A Claude Desktop seat's profile rows carry one launch grant per enabled server, reserved before the rows
    // are written. The lifecycle activates them once the seat runs and is leased; a Start that fails before
    // that revokes them, so a row written here never admits a child of a seat this Start did not launch.
    // A holder that never releases refuses this Start by name instead of holding it forever.
    const runtimeReferenceGuard = installedRuntime
        ? await acquireRuntimeReferences({directory: path.dirname(installedRuntime.generation.directory), signal: startSignal,
            deadlineMs: RUNTIME_REFERENCE_START_WAIT_MS})
        : null;

    let reservation, prepared, memory, status, nativeWakePreparation, preparedCodexWakeCommand = null;

    try {
        startSignal.throwIfAborted();
        if (installedRuntime) assertRuntimeGenerationReferences(runtimeReferenceGuard, path.dirname(installedRuntime.generation.directory));
        reservation = admission && await admission.reserve({agent, registry, since: admissionSince, startSignal,
            runtimeGeneration: installedRuntime?.generation ?? null, runtimeReferenceGuard, servers: launchedRows});
        // Import before create-only birth files: the adopted seat's own notes take precedence.
        memory = await importMemory({agent, instanceRoot: seatInstanceRoot});
        startSignal.throwIfAborted();

        prepared = await prepareWorkspace({
            agent,
            targetRepoRoot,
            assignedRepos      : checkouts,
            instanceRoot       : seatInstanceRoot,
            previousInstanceRoot,
            previousAgentId,
            agentosRuntimeRoot,
            nodePath,
            residentMcpEnv     : resolvedResidentMcpEnv,
            remoteMcpCapability: remoteCapability,
            ...(antigravityStartContext ? {antigravityStart: {
                capability        : antigravityStartContext.capability,
                processEnvironment: antigravityStartContext.processEnvironment,
                registryDirectory : antigravityStartContext.registryDirectory,
                exclusion         : antigravityExclusion
            }} : {}),
            // the plan's remote kind, whether a connected tenant or the Fleet's plane serves MC and KB
            mcpTarget          : remotePlan && {
                kind            : 'tenant',
                credentialEnvVar: REMOTE_MCP_CREDENTIAL_ENV_VAR,
                resources       : remotePlan.resources
            },
            ...(reservation ? {launchAdmission: {issuer: reservation.issuer, identity: reservation.identity, grants: reservation.grants}} : {})
        });

        startSignal.throwIfAborted();

        if (!prepared ||
            prepared.targetRepoRoot !== targetRepoRoot ||
            prepared.agentosRuntimeRoot !== path.resolve(agentosRuntimeRoot)) {
            throw new Error(`startAgentProvisioned: preparation did not return the exact AgentOS runtime and target repo roots for agent '${agentId}'.`);
        }
        if (installedRuntime && (!Array.isArray(prepared.mcpPlan) || prepared.mcpPlan.some(row =>
            row.command !== nodePath || row.sourceRoot !== agentosRuntimeRoot))) {
            throw new Error('startAgentProvisioned: prepared MCP commands do not bind the verified Fleet boot runtime.')
        }

        if (antigravityStartContext && (prepared.antigravityProject?.name !== agent.id ||
            prepared.antigravityProject.root !== targetRepoRoot || typeof prepared.antigravityProject.id !== 'string' ||
            !prepared.antigravityProject.id)) {
            throw new Error(`startAgentProvisioned: Antigravity preparation did not return the receipt-owned project for agent '${agentId}'.`)
        }

        if (agent.compactWindow) await convergeCompactWindow({repoRoot: prepared.targetRepoRoot, compactWindow: agent.compactWindow});

        if (remote) {
            await lifecycleService.inspectPreparedRemoteMcpAdapter({
                agent,
                binaryPath  : remoteCapability.binaryPath,
                repoPath    : prepared.targetRepoRoot,
                instanceHome: prepared.instanceHome,
                mcpMatrix   : prepared.mcpMatrix,
                mcpPlan     : prepared.mcpPlan,
                mcpTarget   : {
                    kind     : 'tenant',
                    resources: remotePlan.resources
                },
                // the servers this Start launches through the issuer: their rows are Fleet's launcher tables
                launched    : Object.keys(prepared.launchAdmissionBinding?.grants ?? {})
            })
            startSignal.throwIfAborted();
        }

        if (prepareNativeWake && ['codex-desktop', 'antigravity'].includes(agent.harnessType)) {
            try {
                let codexSelection = null;
                if (installedRuntime && agent.harnessType === 'codex-desktop') {
                    const launcherPath = await resolveInstalledCodexHookLauncher(installedRuntime);
                    codexSelection = launcherPath
                        ? {
                            nodePath      : installedRuntime.executable,
                            hookModulePath: path.join(installedRuntime.runtimeRoot, 'ai/daemons/wake/codexWakeHook.mjs'),
                            launcherPath
                        }
                        : await readCodexWakeArtifact(installedRuntime.generation)
                }
                startSignal.throwIfAborted();
                nativeWakePreparation = await prepareNativeWake({agent, instanceHome:prepared.instanceHome,
                    workspaceRoot:prepared.targetRepoRoot, ...codexSelection,
                    configDir:antigravityStartContext ? path.dirname(antigravityStartContext.registryDirectory) : undefined,
                    antigravityProject:prepared.antigravityProject ?? null,
                    appDataDir:antigravityStartContext?.processEnvironment?.HOME
                        ? path.join(antigravityStartContext.processEnvironment.HOME, '.gemini', 'antigravity')
                        : null});
                if (!nativeWakePreparation || typeof nativeWakePreparation !== 'object') {
                    nativeWakePreparation = {state:'refused', reason:'invalid-preparation-result'}
                } else if (nativeWakePreparation.state === 'prepared' && codexSelection?.launcherPath && wakeBinding) {
                    const binding = {
                        launcherPath: codexSelection.launcherPath,
                        manifestPath: wakeBinding.manifestPath,
                        stateDir    : wakeBinding.stateDir,
                        agentId     : agent.id
                    };
                    preparedCodexWakeCommand = {submit: buildCodexWakeHookCommand(binding), pull: buildCodexWakePullCommand(binding)}
                }
            } catch {
                nativeWakePreparation = {state:'refused', reason:'preparation-failed'}
            }
            startSignal.throwIfAborted()
        }

        const bindProjectCallback = antigravityStartContext && (async descriptor => {
            if (descriptor?.id !== agentId || descriptor.instanceHome !== prepared.instanceHome ||
                descriptor.cwd !== targetRepoRoot || descriptor.signal !== startSignal ||
                !Number.isSafeInteger(descriptor.pid) || descriptor.pid <= 0 ||
                typeof descriptor.pidStartedAt !== 'string' || !descriptor.pidStartedAt) {
                throw new Error(`startAgentProvisioned: Antigravity received a mismatched original Start descriptor for agent '${agentId}'.`)
            }

            const capability = antigravityStartContext.capability,
                  project    = prepared.antigravityProject;

            return bindProject({
                profileDirectory      : descriptor.instanceHome,
                expectedProcess       : {pid: descriptor.pid, startedAt: descriptor.pidStartedAt},
                project,
                registryDirectory     : antigravityStartContext.registryDirectory,
                signal                : startSignal,
                verifyProfileListener : verifyAntigravityProfileListener,
                verifyNativeCapability: async ({profileDirectory, project: selected, registeredProjectProof, browserProduct}) => {
                    const current = await probeAntigravityRuntimeFn({selectedBinaryPath: capability.binaryPath});

                    if (!current?.available || current.binaryPath !== capability.binaryPath ||
                        typeof current.fingerprints?.appAsarSha256 !== 'string' ||
                        JSON.stringify(current.fingerprints) !== JSON.stringify(capability.nativeRuntime.fingerprints)) {
                        return {verified: false, reason: 'runtime-changed-during-start'}
                    }
                    if (profileDirectory !== descriptor.instanceHome || selected.id !== project.id ||
                        selected.name !== project.name || selected.root !== project.root ||
                        registeredProjectProof?.verified !== true ||
                        registeredProjectProof.profileDirectory !== descriptor.instanceHome ||
                        registeredProjectProof.projectId !== project.id || registeredProjectProof.projectName !== project.name ||
                        registeredProjectProof.projectRoot !== project.root || typeof browserProduct !== 'string' || !browserProduct) {
                        return {verified: false}
                    }

                    return {
                        verified         : true,
                        projectId        : project.id,
                        projectName      : project.name,
                        projectRoot      : project.root,
                        browserProduct,
                        capabilityVersion: `${current.fingerprints.shortVersion}:${current.fingerprints.appAsarSha256}`
                    }
                }
            })
        });

        status = await spawnPermitted({
            lifecycleService,
            registry,
            agent,
            instanceRoot: seatInstanceRoot,
            agentId,
            readParticipation,
            wakeCommand : preparedCodexWakeCommand,
            startOptions: {
                startSignal,
                cwd        : prepared.targetRepoRoot,
                resolvedCredential,
                resolvedResidentMcpEnv,
                gitIdentity: commitIdentity,
                ...(installedRuntime ? {runtimeGeneration: installedRuntime.generation, runtimePlan: prepared.mcpPlan, runtimeReferenceGuard} : {}),
                ...(remote
                    ? {resolvedMcpCredential, resolvedMcpEndpoint: remotePlan.endpoint, remoteMcpCapability: remoteCapability}
                    : antigravityStartContext ? {remoteMcpCapability: remoteCapability} : {}),
                ...(resolvedMcpTarget ? {resolvedMcpTarget} : {}),
                ...(isSelfOwningHarness(agent.harnessType) ? {
                    acpServerPlan     : prepared.mcpPlan,
                    agentosRuntimeRoot: prepared.agentosRuntimeRoot,
                    presenceBaseUrl   : remotePlan?.resources?.['memory-core']?.url ?? '',
                    recordPresence    : typeof recordPresence === 'function'
                        ? recordPresence
                        : createAcpPresenceWriter({
                            agentId,
                            baseUrl   : remotePlan?.resources?.['memory-core']?.url ?? '',
                            credential: resolvedMcpCredential ?? '',
                            identity  : expectedAgentIdentity(agent),
                            ...(typeof recordTurnPresence === 'function' ? {recordTurnPresence} : {})
                        }),
                    ...(nodePath ? {nodePath} : {})
                } : {}),
                ...(antigravityStartContext ? {resolvedProcessEnvironment: antigravityStartContext.processEnvironment} : {}),
                ...(bindProjectCallback ? {bindAntigravityProject: bindProjectCallback} : {}),
                ...(reservation ? {launchAdmission: {
                    generation: reservation.generation,
                    plan      : prepared.mcpPlan,
                    ...(prepared.launchAdmissionBinding ? {profile: prepared.launchAdmissionBinding} : {}),
                    // recovery holds each resident input against the servers the generation launches
                    ...(residentInputs ? {residentInputs: launchedRows
                        ? Object.fromEntries(Object.entries(residentInputs.owners).filter(([key]) => launchedRows.includes(key)))
                        : residentInputs.owners} : {}),
                    owners    : {
                        pat: patOwner,
                        ...(planeOwner ? {plane: planeOwner} : {})
                    }
                }} : {})
            }
        })
    } catch (error) {
        reservation && admission.revoke(agentId, startSignal.aborted ? LAUNCH_ADMISSION_REASONS.STOP_REQUESTED : LAUNCH_ADMISSION_REASONS.START_FAILED, {generation: reservation.generation});
        throw error
    } finally {
        runtimeReferenceGuard?.release();
    }

    // the answer reaches whoever pressed Start; the launch record keeps it for every later read
    startSignal.throwIfAborted();

    if (repos.length) {
        lifecycleService.setRepoOutcomes(agentId, repos, {pid: status?.pid, startedAt: status?.startedAt})
    }

    return {
        ...status,
        ...(prepared.seatInstructions ? {seatInstructions: prepared.seatInstructions} : {}),
        ...(prepared.repoTrust ? {repoTrust: prepared.repoTrust} : {}),
        ...(memory.state !== 'none' ? {memoryImport: memory} : {}),
        ...(repos.length ? {repos} : {}),
        ...(nativeWakePreparation !== undefined ? {nativeWakePreparation} : {}),
        dependencies: dependencyRows
    }
}
