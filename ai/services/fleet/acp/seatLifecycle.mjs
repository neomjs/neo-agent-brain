import path                                                                     from 'node:path';
import {isSelfOwningHarness}                                                    from '../../../../src/fleet/contract/harnessTypes.mjs';
import {deriveAgentInstanceHome}                                                from '../deriveAgentInstanceHome.mjs';
import {AGENT_IDENTITY_ENV_VAR, AGENT_IDENTITY_PATTERN, normalizeAgentIdentity} from '../deriveHarnessLaunchSpec.mjs';
import FleetRegistryService                                                     from '../FleetRegistryService.mjs';
import {REMOTE_MCP_CREDENTIAL_ENV_VAR, SEAT_PLANE_BASE_ENV_VAR}                 from '../mcpServers.mjs';
import {gitIdentityEnv}                                                         from '../seatGitIdentity.mjs';
import {BASE_PROCESS_RECORD, gitlabProjectOf}                                   from '../seatRuntimeRecord.mjs';
import InstallService                                                           from './InstallService.mjs';
import LoginService                                                             from './LoginService.mjs';
import PermissionService                                                        from './PermissionService.mjs';
import AcpRegistryService                                                       from './RegistryService.mjs';
import Seat                                                                     from './Seat.mjs';
import WakeService                                                              from './WakeService.mjs';

/**
 * @module ai/services/fleet/acp/seatLifecycle
 * @summary Lifecycle controller for self-owning (`ownsProcess: true`) ACP seats managed by
 * `FleetLifecycleService`. Resolves installed agent binaries, constructs `Seat`, observes its
 * reactive `state` and `sessionId` via `observeConfig()`, persists every new `sessionId` to
 * `FleetRegistryService`, wires all five ACP host services with generation-scoped cleanup, and
 * supplies restart-safe version-pin retention for `InstallService`.
 */

const
    activePinGeneration = new Map(),
    inFlightStarts      = new WeakMap(),
    RUNNING_SEAT_STATES = new Set(['asks', 'busy', 'idle', 'login', 'starting']);

let nextGeneration = 0;

/**
 * @summary Resolves the five ACP host service collaborators and optional test launch override.
 * @param {Object} lifecycle `FleetLifecycleService` instance.
 * @returns {Object}
 */
export function resolveAcpHostServices(lifecycle) {
    const overrides = lifecycle?.acpHostServices ?? {};

    return {
        installService   : overrides.installService    ?? InstallService,
        loginService     : overrides.loginService      ?? LoginService,
        permissionService: overrides.permissionService ?? PermissionService,
        registryService  : overrides.registryService   ?? AcpRegistryService,
        resolveLaunch    : overrides.resolveLaunch     ?? null,
        seatStreamHub    : overrides.seatStreamHub     ?? lifecycle?.seatStreamHub ?? null,
        wakeService      : overrides.wakeService       ?? WakeService
    }
}

/**
 * @summary Collects all persisted `acpVersion` pins for `acpAgent` across every configured
 * self-owning seat in `registry` (running and stopped), so uninstall and prune checks remain
 * accurate across Fleet restarts.
 * @param {Object} registry `FleetRegistryService` or compatible collaborator.
 * @param {String} acpAgent ACP registry agent identifier.
 * @returns {String[]} Sorted, deduplicated pinned version strings.
 */
export function collectPinnedAcpVersions(registry, acpAgent) {
    if (!registry || typeof acpAgent !== 'string' || !acpAgent.trim()) return [];

    const
        target   = acpAgent.trim(),
        versions = new Set();

    for (const seat of registry.listAgents?.() ?? []) {
        if (!isSelfOwningHarness(seat?.harnessType)) continue;
        if (seat.acpAgent !== target) continue;

        if (typeof seat.acpVersion === 'string' && seat.acpVersion.trim()) {
            versions.add(seat.acpVersion.trim())
        }
    }

    return [...versions].sort()
}

/**
 * @summary Uninstalls an installed ACP agent version while protecting both live pinned seats and
 * persisted `acpVersion` pins held by stopped seats in `FleetRegistryService`.
 * @param {Object}   options
 * @param {String}   options.id
 * @param {String}   options.version
 * @param {String[]} [options.activeVersions=[]]
 * @param {Object}   [options.installService=InstallService]
 * @param {Object}   [options.registry=FleetRegistryService]
 * @returns {Promise<{id: String, removed: Boolean, version: String}>}
 */
export function uninstallAcpAgentVersion({
    activeVersions = [],
    id,
    installService = InstallService,
    registry       = FleetRegistryService,
    version
}) {
    const combined = [...new Set([...collectPinnedAcpVersions(registry, id), ...activeVersions])];

    return installService.uninstall({activeVersions: combined, id, version})
}

/**
 * @summary Prunes unused installed versions of an ACP agent while keeping versions pinned by
 * running seats, persisted `acpVersion`s on configured (including stopped) seats, and caller
 * `keepVersions`.
 * @param {Object}   options
 * @param {String}   options.id
 * @param {String[]} [options.keepVersions=[]]
 * @param {Object}   [options.installService=InstallService]
 * @param {Object}   [options.registry=FleetRegistryService]
 * @returns {Promise<{id: String, kept: String[], removed: String[]}>}
 */
export function pruneUnusedAcpAgentVersions({
    id,
    installService = InstallService,
    keepVersions   = [],
    registry       = FleetRegistryService
}) {
    const combined = [...new Set([...collectPinnedAcpVersions(registry, id), ...keepVersions])];

    return installService.pruneUnused({id, keepVersions: combined})
}

/**
 * @summary Resolves the installed command, args, env, and version for an ACP seat from
 * `InstallService` / `RegistryService` or an injected test override.
 * @param {Object} options
 * @param {Object} options.agent
 * @param {Object} options.services
 * @returns {Promise<{args: String[], command: String, env: Object, installDir: String|null, version: String|null}>}
 * @private
 */
async function resolveAcpAgentLaunch({agent, services}) {
    const
        acpAgent         = typeof agent.acpAgent === 'string' ? agent.acpAgent.trim() : '',
        requestedVersion = typeof agent.acpVersion === 'string' && agent.acpVersion.trim() ? agent.acpVersion.trim() : null;

    if (!acpAgent) {
        throw new Error(`FleetLifecycleService.start: agent '${agent.id}' has no acpAgent configured.`)
    }

    if (typeof services.resolveLaunch === 'function') {
        const custom = await services.resolveLaunch({
            acpAgent,
            acpVersion     : requestedVersion,
            agent,
            installService : services.installService,
            registryService: services.registryService
        });

        if (!custom || typeof custom.command !== 'string' || !custom.command.trim()) {
            throw new Error(`FleetLifecycleService.start: ACP launch resolver returned no command for '${acpAgent}'.`)
        }

        return {
            args      : Array.isArray(custom.args) ? [...custom.args] : [],
            command   : custom.command,
            env       : custom.env && typeof custom.env === 'object' ? {...custom.env} : {},
            installDir: custom.installDir ?? null,
            version   : custom.version ?? requestedVersion ?? null
        }
    }

    const {installService, registryService} = services;

    if (requestedVersion) {
        const installed = await installService.resolveInstalled({id: acpAgent, version: requestedVersion});

        if (!installed) {
            throw new Error(`FleetLifecycleService.start: ACP agent '${acpAgent}@${requestedVersion}' is not installed.`)
        }

        return {
            args      : [...installed.args],
            command   : installed.command,
            env       : {...installed.env},
            installDir: installed.installDir,
            version   : installed.receipt.version
        }
    }

    const entry = registryService.getAgent?.(acpAgent) ?? null;

    if (entry?.version) {
        const exact = await installService.resolveInstalled({id: acpAgent, version: entry.version});

        if (exact) {
            return {
                args      : [...exact.args],
                command   : exact.command,
                env       : {...exact.env},
                installDir: exact.installDir,
                version   : exact.receipt.version
            }
        }
    }

    const installedList = await installService.listInstalled({id: acpAgent});

    if (installedList.length > 0) {
        const [chosen] = [...installedList].sort((a, b) =>
            String(b.version ?? '').localeCompare(String(a.version ?? ''), undefined, {numeric: true}) ||
            String(b.installedAt ?? '').localeCompare(String(a.installedAt ?? ''))
        );

        return {
            args      : [...chosen.args],
            command   : chosen.command,
            env       : {...chosen.env},
            installDir: chosen.installDir,
            version   : chosen.version
        }
    }

    throw new Error(`FleetLifecycleService.start: ACP agent '${acpAgent}' is not installed.`)
}

/**
 * @summary Builds the `Seat#serverPlan` payload from the prepared workspace plan and resolved
 * credentials without leaking secrets into the agent's own process environment.
 * @param {Object} options
 * @returns {Object|null}
 * @private
 */
function buildAcpServerPlan({agent, agentIdentity, bridgeToken, bridgeTokenEnvVar, credentialEnvVar, opts, pat}) {
    if (opts.serverPlan) return opts.serverPlan;
    if (!Array.isArray(opts.acpServerPlan)) return null;

    const
        resident    = opts.resolvedResidentMcpEnv ?? {},
        gitlabProj  = agent.forge === 'gitlab' ? gitlabProjectOf(agent) : null,
        envByServer = {
            'neural-link': {
                ...(resident['neural-link'] || {}),
                [AGENT_IDENTITY_ENV_VAR]: agentIdentity,
                ...(bridgeToken ? {[bridgeTokenEnvVar]: bridgeToken} : {})
            },
            'github-workflow': {
                ...(resident['github-workflow'] || {}),
                [AGENT_IDENTITY_ENV_VAR]: agentIdentity,
                ...(agent.forge !== 'gitlab' && pat ? {[credentialEnvVar]: pat, GITHUB_TOKEN: pat} : {}),
                ...(opts.resolvedMcpCredential ? {[REMOTE_MCP_CREDENTIAL_ENV_VAR]: opts.resolvedMcpCredential} : {}),
                ...(opts.resolvedMcpEndpoint ? {[SEAT_PLANE_BASE_ENV_VAR]: opts.resolvedMcpEndpoint} : {}),
                ...(opts.resolvedMcpTarget ? {NEO_SEAT_PLANE_TARGET: JSON.stringify(opts.resolvedMcpTarget)} : {})
            },
            'gitlab-workflow': {
                ...(resident['gitlab-workflow'] || {}),
                [AGENT_IDENTITY_ENV_VAR]: agentIdentity,
                ...(agent.forge === 'gitlab' && pat ? {
                    NEO_GITLAB_PAT : pat,
                    NEO_GITLAB_HOST: agent.forgeHost,
                    ...(gitlabProj ? {NEO_GITLAB_PROJECT: gitlabProj} : {})
                } : {})
            }
        };

    return {
        agent     : {id: agentIdentity, forge: agent.forge ?? 'github'},
        envByServer,
        mcpServers: opts.acpServerPlan
    }
}

/**
 * @summary Starts a self-owning (`ownsProcess: true`) ACP seat, wires all five ACP host services,
 * observes `state` and `sessionId` reactively, and returns the standard lifecycle status snapshot.
 * @param {Object} lifecycle `FleetLifecycleService` instance.
 * @param {Object} params
 * @param {String} params.id
 * @param {Object} params.agent Raw definition from `FleetRegistryService#getDefinition`.
 * @param {Object} [params.opts={}]
 * @returns {Promise<Object>}
 */
export function startSelfOwningSeat(lifecycle, {id, agent, opts = {}}) {
    let bySeat = inFlightStarts.get(lifecycle);

    if (!bySeat) {
        bySeat = new Map();
        inFlightStarts.set(lifecycle, bySeat)
    }

    const existingStart = bySeat.get(id);

    if (existingStart) return existingStart;

    const promise = startSelfOwningSeatOnce(lifecycle, {id, agent, opts}).finally(() => {
        if (bySeat.get(id) === promise) {
            bySeat.delete(id)
        }
    });

    bySeat.set(id, promise);
    return promise
}

/**
 * @summary Internal single-flight implementation for {@link startSelfOwningSeat}.
 * @param {Object} lifecycle `FleetLifecycleService` instance.
 * @param {Object} params
 * @param {String} params.id
 * @param {Object} params.agent Raw definition from `FleetRegistryService#getDefinition`.
 * @param {Object} [params.opts={}]
 * @returns {Promise<Object>}
 * @private
 */
async function startSelfOwningSeatOnce(lifecycle, {id, agent, opts = {}}) {
    const
        fail          = message => { throw new Error(`FleetLifecycleService.start: ${message}`) },
        registry      = lifecycle.getRegistry(),
        agentIdentity = normalizeAgentIdentity(agent.githubUsername);

    if (!AGENT_IDENTITY_PATTERN.test(agentIdentity)) {
        fail(`agent '${id}' has no valid githubUsername identity.`)
    }

    const pat = Object.hasOwn(opts, 'resolvedCredential')
        ? opts.resolvedCredential
        : registry.resolveCredential(id);

    if (typeof pat !== 'string' || pat.trim() === '') {
        fail(`agent '${id}' has no ${agent.forge === 'gitlab' ? 'GitLab' : 'GitHub'} PAT stored; store one before starting it.`)
    }

    const
        services = resolveAcpHostServices(lifecycle),
        launch   = await resolveAcpAgentLaunch({agent, services});

    if (opts.startSignal?.aborted) return lifecycle.canceledStart(id);

    const
        instanceRoot  = lifecycle.getInstanceRoot(),
        instanceHome  = deriveAgentInstanceHome({instanceRoot, agentId: id, harnessType: agent.harnessType}),
        seatRoot      = agent.seatHome || path.resolve(instanceRoot, id),
        transcriptDir = opts.transcriptDir ?? path.join(seatRoot, 'transcripts'),
        usageDir      = opts.usageDir      ?? path.join(seatRoot, 'usage'),
        cwd           = opts.cwd           ?? seatRoot,
        needsBridge   = Array.isArray(opts.acpServerPlan) && opts.acpServerPlan.some(row => row.key === 'neural-link' && row.enabled),
        bridgeToken   = needsBridge ? registry.mintBridgeToken(id)?.token ?? null : null,
        serverPlan    = buildAcpServerPlan({
            agent,
            agentIdentity,
            bridgeToken,
            bridgeTokenEnvVar: lifecycle.bridgeTokenEnvVar,
            credentialEnvVar : lifecycle.credentialEnvVar,
            opts,
            pat
        }),
        seatEnv       = {
            ...launch.env,
            ...(opts.gitIdentity ? gitIdentityEnv(opts.gitIdentity) : {})
        };

    // Release and destroy any superseded ACP seat instance before registering the replacement generation.
    const prior = lifecycle.processes.get(id);

    if (prior?.cleanupAcpSeat) {
        prior.cleanupAcpSeat({destroySeat: true})
    }

    const seat = Neo.create(Seat, {
        agentId            : id,
        agentosRuntimeRoot : opts.agentosRuntimeRoot ?? null,
        allowProtocolV2    : Boolean(opts.allowProtocolV2),
        args               : launch.args,
        command            : launch.command,
        cwd,
        env                : seatEnv,
        mcpServers         : opts.mcpServers ?? null,
        nodePath           : opts.nodePath ?? null,
        permissionTimeoutMs: opts.permissionTimeoutMs ?? null,
        recordPresence     : opts.recordPresence ?? null,
        serverPlan,
        serverToken        : opts.resolvedMcpCredential ?? null,
        sessionId          : typeof agent.sessionId === 'string' && agent.sessionId.trim() ? agent.sessionId.trim() : null,
        transcriptDir,
        usageDir,
        workingRules       : opts.workingRules ?? null
    });

    seat.permissionFn = services.permissionService.createPermissionHandler({seat, seatId: id});

    const
        generation    = ++nextGeneration,
        pinnedVersion = launch.version || null,
        unobservers   = [];

    let cleaned         = false,
        detachStream    = null,
        unregisterLogin = null;

    if (pinnedVersion) {
        services.installService.pinSeat(id, {id: agent.acpAgent, version: pinnedVersion});
        activePinGeneration.set(id, generation)
    }

    services.wakeService.registerSeat(id, seat);

    if (services.seatStreamHub) {
        detachStream = services.seatStreamHub.attachSeat(id, {
            seat,
            transcript: seat.transcript,
            transcriptDir
        })
    }

    unregisterLogin = services.loginService.registerSeat(id, seat);

    const onLog = ({text}) => {
        if (lifecycle.processes.get(id) === record) {
            record.stderrBytes += Buffer.byteLength(String(text || ''), 'utf8')
        }
    };

    const cleanup = ({destroySeat = false, terminalState = null} = {}) => {
        if (!cleaned) {
            cleaned = true;

            for (const unobserve of unobservers) {
                try { unobserve() } catch {}
            }
            unobservers.length = 0;

            if (!seat.isDestroyed) {
                try { seat.un('log', onLog) } catch {}
            }

            const wakeTerminal = terminalState ?? (record.state === 'failed' ? 'failed' : record.state === 'stopped' ? 'stopped' : null);

            try { services.wakeService.unregisterSeat(id, seat, wakeTerminal ? {state: wakeTerminal} : undefined) } catch {}
            try { detachStream?.() } catch {}
            try { unregisterLogin?.() } catch {}

            if (pinnedVersion && activePinGeneration.get(id) === generation) {
                activePinGeneration.delete(id);
                try { services.installService.unpinSeat(id) } catch {}
            }
        }

        if (destroySeat && !seat.isDestroyed) {
            try { seat.destroy() } catch {}
        }
    };

    const record = {
        ...BASE_PROCESS_RECORD,
        id,
        acpAgent          : agent.acpAgent,
        acpAuthRequired   : null,
        acpGeneration     : generation,
        acpSeat           : seat,
        acpStopPromise    : null,
        acpVersion        : pinnedVersion,
        bindingIncarnation: agent.bindingIncarnation ?? null,
        binaryVersion     : pinnedVersion,
        cleanupAcpSeat    : cleanup,
        cwd,
        harnessType       : agent.harnessType,
        instanceHome,
        launchCommand     : launch.command,
        pid               : null,
        startedAt         : new Date().toISOString(),
        state             : 'running'
    };

    const persistSessionId = value => {
        if (typeof value !== 'string') return;
        const trimmed = value.trim();
        if (!trimmed || lifecycle.processes.get(id) !== record) return;

        try {
            registry.setSessionId?.(id, trimmed)
        } catch (error) {
            console.warn(`[FleetLifecycleService] failed to persist ACP sessionId for '${id}': ${error?.message ?? error}`)
        }
    };

    seat.on('log', onLog);

    unobservers.push(
        seat.observeConfig(seat, 'sessionId', value => persistSessionId(value)),
        seat.observeConfig(seat, 'state', value => {
            if (lifecycle.processes.get(id) !== record) return;

            if (RUNNING_SEAT_STATES.has(value)) {
                record.state = 'running';
                if (seat.child?.pid != null) record.pid = seat.child.pid;
                if (value === 'login') {
                    record.acpAuthRequired = true
                } else if (value !== 'starting') {
                    record.acpAuthRequired = false
                }
                record.failureReason = null;
                return
            }

            if (value === 'failed') {
                Object.assign(record, {
                    acpAuthRequired: null,
                    exitedAt       : new Date().toISOString(),
                    failureReason  : seat.exitReason || 'the ACP agent process ended unexpectedly',
                    pid            : null,
                    state          : 'failed'
                });
                cleanup();
                return
            }

            if (value === 'stopped') {
                // Terminal login reconnects the same Seat instance; keep host registrations intact.
                if (seat.preservingForReconnect) {
                    record.pid = null;
                    return
                }

                Object.assign(record, {
                    acpAuthRequired: null,
                    exitedAt       : new Date().toISOString(),
                    pid            : null,
                    state          : 'stopped'
                });
                cleanup()
            }
        })
    );

    lifecycle.processes.set(id, record);

    try {
        await seat.start()
    } catch (error) {
        Object.assign(record, {
            acpAuthRequired: null,
            exitedAt       : new Date().toISOString(),
            failureReason  : seat.exitReason || error?.message || 'the ACP agent failed to start',
            pid            : null,
            state          : 'failed'
        });
        cleanup({destroySeat: true});
        throw error
    }

    if (opts.startSignal?.aborted) {
        try { await seat.stop() } catch {}
        cleanup({destroySeat: true});
        Object.assign(record, {acpAuthRequired: null, exitedAt: new Date().toISOString(), pid: null, state: 'stopped'});
        return lifecycle.canceledStart(id)
    }

    record.pid             = seat.child?.pid ?? null;
    record.binaryVersion   = pinnedVersion ?? seat.agent?.info?.version ?? null;
    record.acpAuthRequired = seat.state === 'login';
    record.state           = 'running';

    if (typeof seat.sessionId === 'string' && seat.sessionId.trim() && seat.sessionId.trim() !== agent.sessionId) {
        persistSessionId(seat.sessionId)
    }

    return lifecycle.status(id)
}

/**
 * @summary Gracefully stops a running self-owning ACP seat, runs generation-scoped cleanup, and
 * destroys the `Seat` instance so no orphan child process survives.
 * @param {Object} record
 * @param {Object} options
 * @param {String} options.id
 * @param {Number} [options.canceledStarts=0]
 * @returns {Promise<{cleanupUnresolved: Boolean, id: String, state: String, success: Boolean}>}
 */
export function stopSelfOwningSeat(record, {canceledStarts = 0, id}) {
    if (record.acpStopPromise) return record.acpStopPromise;

    if (record.state !== 'running' && record.state !== 'stopping') {
        record.cleanupAcpSeat?.({destroySeat: true});
        return Promise.resolve({
            cleanupUnresolved: false,
            id,
            state            : record.state,
            success          : canceledStarts > 0,
            ...(canceledStarts ? {canceledStarts} : {})
        })
    }

    const seat = record.acpSeat;

    record.stopRequested = true;
    record.exitReason    = null;

    record.acpStopPromise = (async () => {
        try {
            if (seat && !seat.isDestroyed) {
                await seat.stop()
            }
        } finally {
            record.cleanupAcpSeat?.({destroySeat: true, terminalState: 'stopped'});
            record.acpAuthRequired = null;
            record.exitedAt      ??= new Date().toISOString();
            record.pid             = null;
            record.state           = 'stopped';
            record.acpStopPromise  = null
        }

        return {
            cleanupUnresolved: false,
            id,
            state            : 'stopped',
            success          : true,
            ...(canceledStarts ? {canceledStarts} : {})
        }
    })();

    return record.acpStopPromise
}

/**
 * @summary Stops every live self-owning ACP seat tracked by `lifecycle` (used on Fleet shutdown).
 * @param {Object} lifecycle `FleetLifecycleService` instance.
 * @returns {Promise<void>}
 */
export async function stopAllSelfOwningSeats(lifecycle) {
    const stops = [];

    for (const record of lifecycle.processes.values()) {
        if (record?.acpSeat && (record.state === 'running' || record.state === 'stopping')) {
            stops.push(lifecycle.stop(record.id))
        }
    }

    if (stops.length) {
        await Promise.allSettled(stops)
    }
}
