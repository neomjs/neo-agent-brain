import fs                                                                       from 'node:fs';
import path                                                                     from 'node:path';
import {isSelfOwningHarness}                                                    from '../../../../src/fleet/contract/harnessTypes.mjs';
import {recordTurnPresenceOverMcp}                                              from '../../../mcp/server/memory-core/helpers/recordTurnPresenceOverMcp.mjs';
import {deriveAgentInstanceHome}                                                from '../deriveAgentInstanceHome.mjs';
import {assertSeatSegment}                                                      from '../deriveAgentRepoPath.mjs';
import {AGENT_IDENTITY_ENV_VAR, AGENT_IDENTITY_PATTERN, normalizeAgentIdentity} from '../deriveHarnessLaunchSpec.mjs';
import FleetRegistryService                                                     from '../FleetRegistryService.mjs';
import {REMOTE_MCP_CREDENTIAL_ENV_VAR, SEAT_PLANE_BASE_ENV_VAR}                 from '../mcpServers.mjs';
import {leaseEvidenceDetail}                                                    from '../moveSeatHomes.mjs';
import {gitIdentityEnv}                                                         from '../seatGitIdentity.mjs';
import {BASE_PROCESS_RECORD, gitlabProjectOf}                                   from '../seatRuntimeRecord.mjs';
import {ERROR_CODES}                                                            from './framing.mjs';
import InstallService                                                           from './InstallService.mjs';
import LoginService                                                             from './LoginService.mjs';
import OptionService                                                            from './OptionService.mjs';
import PermissionService                                                        from './PermissionService.mjs';
import PromptService                                                            from './PromptService.mjs';
import AcpRegistryService                                                       from './RegistryService.mjs';
import Seat                                                                     from './Seat.mjs';
import WakeService                                                              from './WakeService.mjs';
import {isLegacyHarnessType}                                                    from './legacyDefinitions.mjs';
import {applyAcpAgentQuirks}                                                    from './quirks/index.mjs';

/**
 * @module ai/services/fleet/acp/seatLifecycle
 * @summary Lifecycle controller for self-owning (`ownsProcess: true`) ACP seats managed by
 * `FleetLifecycleService`. Resolves installed agent binaries, constructs `Seat`, observes its
 * reactive `state` and `sessionId` via `observeConfig()`, persists every new `sessionId` to
 * `FleetRegistryService`, wires the ACP host services with generation-scoped cleanup, and
 * supplies restart-safe version-pin retention for `InstallService`.
 */

const
    activePinGeneration          = new Map(),
    inFlightStarts               = new WeakMap(),
    pendingAttemptPromises       = new WeakMap(),
    RUNNING_SEAT_STATES          = new Set(['asks', 'busy', 'idle', 'login', 'starting']),
    ACP_RESOURCE_NOT_FOUND_CODE  = -32002,
    ACP_INVALID_PARAMS_CODE      = -32602,
    MISSING_SESSION_DATA_PATTERN = /^(?:no_such_session|session_not_found)$/i,
    MISSING_SESSION_MSG_PATTERN  = /^(?:(?:no such|unknown|missing)\s+(?:session|conversation)\b|(?:session|conversation)(?:\s+id)?\s+(?:not found|was not found|does not exist|doesn't exist|no longer exists|is missing|is unknown|was deleted)\b)/i;

let nextGeneration = 0;

/**
 * @summary Escapes a literal identifier for exact regex matching.
 * @param {String} value
 * @returns {String}
 * @private
 */
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * @summary Reports whether a session error message directly names `requestedId` as missing,
 * rejecting arbitrary nouns (e.g. `"Session database missing..."`) or unrelated paths containing
 * `requestedId` as a directory segment (e.g. `"/fixture/amber/preferences.json"`).
 * @param {String} message
 * @param {String} requestedId
 * @returns {Boolean}
 * @private
 */
function matchesMissingSessionMessage(message, requestedId) {
    if (MISSING_SESSION_MSG_PATTERN.test(message)) {
        return true
    }

    if (!requestedId) return false;

    const escaped = escapeRegExp(requestedId);

    return new RegExp(
        `^(?:session|conversation)(?:\\s+id)?\\s+['"\`]?${escaped}['"\`]?\\s+(?:not found|was not found|does not exist|doesn't exist|no longer exists|is missing|is unknown|was deleted)\\b`,
        'i'
    ).test(message)
}

/**
 * @summary Reports whether an `ENOENT` error message specifically names `<requestedId>.session.json`
 * as the missing file basename rather than an unrelated file under a path containing `requestedId`.
 * @param {String} message
 * @param {String} requestedId
 * @returns {Boolean}
 * @private
 */
function isMissingSessionFileMessage(message, requestedId) {
    if (!requestedId) return false;

    const escaped = escapeRegExp(requestedId);

    return new RegExp(`(?:^|[/\\\\'"])${escaped}\\.session\\.json(?:['"\\s,)]|$)`).test(message)
}

/**
 * @summary Reports whether a failed `session/load` or `session/resume` error proves the target
 * session is absent on the agent side, as opposed to a transient or indeterminate failure (such as
 * JSON-RPC `-32603` internal/database errors, timeouts, transport disconnects, or `-32002` /
 * `ENOENT` for an unrelated file whose path happens to contain the session id) where abandoning
 * the saved conversation would lose history permanently.
 * @param {*}           error            Error thrown by `Seat#start()` / `Connection#request()`.
 * @param {String|null} [sessionId=null] Requested session identifier, used to confirm structured
 *                                       `data.sessionId` or exact `<sessionId>.session.json` `ENOENT`.
 * @returns {Boolean}
 */
export function isProvenMissingSessionError(error, sessionId = null) {
    if (!error || (error.method !== 'session/load' && error.method !== 'session/resume')) {
        return false
    }

    const
        data          = error.data && typeof error.data === 'object' ? error.data : null,
        dataCode      = data ? (data.code ?? data.reason ?? null) : null,
        dataSessionId = typeof data?.sessionId === 'string' ? data.sessionId.trim() : '',
        rawMessage    = typeof error.message === 'string' ? error.message : '',
        message       = rawMessage.replace(/^session\/(?:load|resume)\s*:\s*/i, '').trim(),
        requestedId   = typeof sessionId === 'string' ? sessionId.trim() : '';

    if (typeof dataCode === 'string' && MISSING_SESSION_DATA_PATTERN.test(dataCode.trim())) {
        return true
    }

    if (error.code === ACP_RESOURCE_NOT_FOUND_CODE) {
        return Boolean((requestedId && dataSessionId === requestedId) || matchesMissingSessionMessage(message, requestedId))
    }

    if (error.code === 'ENOENT') {
        return isMissingSessionFileMessage(message, requestedId) || matchesMissingSessionMessage(message, requestedId)
    }

    if (error.code === ACP_INVALID_PARAMS_CODE) {
        return matchesMissingSessionMessage(message, requestedId)
    }

    return false
}

/**
 * @summary Builds a presence writer bound to one ACP seat's canonical identity and resolved
 * Memory Core endpoint, forwarding `Usage` turn/capacity beacons through `recordTurnPresenceOverMcp`.
 * Returns a named skip when no Memory Core plane endpoint is configured rather than guessing a URL.
 * @param {Object}   options
 * @param {String}   options.agentId            Fleet seat identifier.
 * @param {String}   [options.baseUrl='']       Resolved Memory Core MCP endpoint (`/mc/mcp`).
 * @param {String}   [options.credential='']    Seat bearer credential for the Memory Core plane.
 * @param {String}   options.identity           Canonical `@login` agent identity.
 * @param {Function} [options.recordTurnPresence=recordTurnPresenceOverMcp] Transport seam.
 * @returns {Function} Async `(payload) => Promise<Object>` presence writer for `Seat#recordPresence`.
 */
export function createAcpPresenceWriter({
    agentId,
    baseUrl            = '',
    credential         = '',
    identity,
    recordTurnPresence = recordTurnPresenceOverMcp
}) {
    const
        resolvedBaseUrl = typeof baseUrl === 'string' ? baseUrl.trim() : '',
        writerKey       = `acp:${agentId}`;

    return async (payload = {}) => {
        const action = typeof payload?.action === 'string' ? payload.action : 'terminal';

        if (!resolvedBaseUrl) {
            return {
                action,
                agentIdentity: identity,
                reason       : 'no Memory Core plane is configured, so there is no served store to record presence in',
                status       : 'skipped'
            }
        }

        return recordTurnPresence({
            action,
            baseUrl: resolvedBaseUrl,
            credential,
            identity,
            source : payload.source ?? 'acp',
            writerKey,
            ...(payload.capacity !== undefined      ? {capacity: payload.capacity}           : {}),
            ...(payload.note !== undefined          ? {note: payload.note}                   : {}),
            ...(payload.terminalState !== undefined ? {terminalState: payload.terminalState} : {}),
            ...(payload.turnId !== undefined        ? {turnId: payload.turnId}               : {})
        })
    }
}

/**
 * @summary Builds a structured, non-destructive `ACP_AGENT_NOT_INSTALLED` error when a seat's
 * required ACP registry agent has no local `InstallService` receipt yet.
 * @param {Object}      options
 * @param {String}      options.acpAgent
 * @param {Object}      options.agent
 * @param {Object|null} options.entry
 * @param {String|null} options.requestedVersion
 * @returns {Error}
 * @private
 */
function createMissingAcpInstallError({acpAgent, agent, entry, requestedVersion}) {
    const
        dist               = entry?.distribution ?? null,
        distributionMethod = dist?.binary ? 'binary' : (dist?.npx ? 'npx' : (dist?.uvx ? 'uvx' : null)),
        packageSpec        = dist?.npx?.package ?? dist?.uvx?.package ?? null,
        availableVersion   = typeof entry?.version === 'string' && entry.version.trim() ? entry.version.trim() : null,
        legacyHarnessType  = isLegacyHarnessType(agent?.legacyHarnessType) ? agent.legacyHarnessType : null,
        versionSuffix      = requestedVersion ? `@${requestedVersion}` : (availableVersion ? `@${availableVersion}` : ''),
        message            = legacyHarnessType
            ? `FleetLifecycleService.start: migrated '${legacyHarnessType}' seat '${agent.id}' requires ACP agent '${acpAgent}${versionSuffix}' to be installed first; its existing seat home and conversation were left untouched. Install '${acpAgent}' via InstallService and start the seat again.`
            : `FleetLifecycleService.start: ACP agent '${acpAgent}${requestedVersion ? `@${requestedVersion}` : ''}' is not installed. Install '${acpAgent}' via InstallService and start the seat again.`;

    return Object.assign(new Error(message), {
        acpAgent,
        availableVersion,
        code           : 'ACP_AGENT_NOT_INSTALLED',
        distributionMethod,
        installRequired: true,
        legacyHarnessType,
        packageSpec,
        requestedVersion
    })
}

/**
 * @summary Explicitly installs the ACP registry agent required by a seat via `InstallService`
 * without mutating the seat's `registry.json` entry, `seatHome`, credentials, or prior sessions.
 * Idempotent when the required version is already installed.
 * @param {Object}      options
 * @param {Boolean}     [options.acceptWithoutScripts=false]
 * @param {Object}      options.agent
 * @param {Boolean}     [options.allowScripts=false]
 * @param {Boolean}     [options.allowUnverifiedChecksum=false]
 * @param {Object}      [options.installService=InstallService]
 * @param {Object}      [options.registryService=AcpRegistryService]
 * @param {AbortSignal} [options.signal=null]
 * @param {String|null} [options.version=null]
 * @returns {Promise<{acpAgent: String, alreadyInstalled: Boolean, args: String[], command: String, env: Object, installDir: String, method: String, version: String}>}
 */
export async function installAcpAgentForSeat({
    acceptWithoutScripts    = false,
    agent,
    allowScripts            = false,
    allowUnverifiedChecksum = false,
    installService          = InstallService,
    registryService         = AcpRegistryService,
    signal                  = null,
    version                 = null
}) {
    const
        acpAgent      = typeof agent?.acpAgent === 'string' ? agent.acpAgent.trim() : '',
        targetVersion = typeof version === 'string' && version.trim()
            ? version.trim()
            : (typeof agent?.acpVersion === 'string' && agent.acpVersion.trim() ? agent.acpVersion.trim() : null);

    if (!acpAgent) {
        throw new Error(`installAcpAgentForSeat: agent '${agent?.id ?? 'unknown'}' has no acpAgent configured.`)
    }

    const entry     = registryService?.getAgent?.(acpAgent) ?? null;
    const installed = await installService.install({
        acceptWithoutScripts,
        allowScripts,
        allowUnverifiedChecksum,
        ...(entry ? {entry} : {}),
        id     : acpAgent,
        signal,
        version: targetVersion
    });

    return {
        acpAgent,
        alreadyInstalled: Boolean(installed.alreadyInstalled),
        args            : [...installed.args],
        command         : installed.command,
        env             : {...installed.env},
        installDir      : installed.installDir,
        method          : installed.method,
        version         : installed.version
    }
}

/**
 * @summary Resolves the ACP host service collaborators and optional test launch override.
 * @param {Object} lifecycle `FleetLifecycleService` instance.
 * @returns {Object}
 */
export function resolveAcpHostServices(lifecycle) {
    const overrides = lifecycle?.acpHostServices ?? {};

    return {
        installService   : overrides.installService    ?? InstallService,
        loginService     : overrides.loginService      ?? LoginService,
        optionService    : overrides.optionService     ?? OptionService,
        permissionService: overrides.permissionService ?? PermissionService,
        promptService    : overrides.promptService     ?? PromptService,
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
async function resolveAcpAgentLaunch({agent, opts = {}, services, signal = null}) {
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
            registryService: services.registryService,
            signal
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

    const
        {installService, registryService} = services,
        entry                             = registryService.getAgent?.(acpAgent) ?? null,
        installConsent                    = opts?.installIfMissing;

    if (requestedVersion) {
        const installed = await installService.resolveInstalled({id: acpAgent, version: requestedVersion});

        if (installed) {
            return {
                args      : [...installed.args],
                command   : installed.command,
                env       : {...installed.env},
                installDir: installed.installDir,
                version   : installed.receipt.version
            }
        }

        if (installConsent) {
            const consentOpts = typeof installConsent === 'object' ? installConsent : {};

            return installAcpAgentForSeat({
                acceptWithoutScripts   : Boolean(consentOpts.acceptWithoutScripts),
                agent,
                allowScripts           : Boolean(consentOpts.allowScripts),
                allowUnverifiedChecksum: Boolean(consentOpts.allowUnverifiedChecksum),
                installService,
                registryService,
                signal,
                version                : requestedVersion
            })
        }

        throw createMissingAcpInstallError({acpAgent, agent, entry, requestedVersion})
    }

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

    if (installConsent) {
        const consentOpts = typeof installConsent === 'object' ? installConsent : {};

        return installAcpAgentForSeat({
            acceptWithoutScripts   : Boolean(consentOpts.acceptWithoutScripts),
            agent,
            allowScripts           : Boolean(consentOpts.allowScripts),
            allowUnverifiedChecksum: Boolean(consentOpts.allowUnverifiedChecksum),
            installService,
            registryService,
            signal
        })
    }

    throw createMissingAcpInstallError({acpAgent, agent, entry, requestedVersion: null})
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
 * @summary Starts a self-owning (`ownsProcess: true`) ACP seat, wires the ACP host services,
 * observes `state` and `sessionId` reactively, and returns the standard lifecycle status snapshot.
 * @param {Object} lifecycle `FleetLifecycleService` instance.
 * @param {Object} params
 * @param {String} params.id
 * @param {Object} params.agent Raw definition from `FleetRegistryService#getDefinition`.
 * @param {Object} [params.opts={}]
 * @returns {Promise<Object>}
 */
export function startSelfOwningSeat(lifecycle, {id, agent, opts = {}}) {
    let bySeat   = inFlightStarts.get(lifecycle),
        attempts = pendingAttemptPromises.get(lifecycle);

    if (!bySeat) {
        bySeat = new Map();
        inFlightStarts.set(lifecycle, bySeat)
    }

    if (!attempts) {
        attempts = new Set();
        pendingAttemptPromises.set(lifecycle, attempts)
    }

    const existingStart = bySeat.get(id);

    if (existingStart && !existingStart.signal.aborted) {
        return existingStart.promise
    }

    const
        ownAttempt  = !opts.startSignal,
        startSignal = opts.startSignal ?? lifecycle.beginStart(id),
        entry       = {promise: null, signal: startSignal};

    const onAbort = () => {
        if (bySeat.get(id) === entry) {
            bySeat.delete(id)
        }
    };

    startSignal.addEventListener?.('abort', onAbort, {once: true});

    const promise = startSelfOwningSeatOnce(lifecycle, {id, agent, opts: {...opts, startSignal}}).finally(() => {
        startSignal.removeEventListener?.('abort', onAbort);
        attempts.delete(promise);
        if (bySeat.get(id) === entry) {
            bySeat.delete(id)
        }
        if (ownAttempt) {
            lifecycle.finishStart(id, startSignal)
        }
    });

    entry.promise = promise;
    bySeat.set(id, entry);
    attempts.add(promise);
    return promise
}

/**
 * @summary Resolves an ACP seat's isolated harness home directory. Migrated seats carrying a
 * validated `legacyHarnessType` segment keep their prior `<seatRoot>/harness/<legacyHarnessType>`
 * directory so existing logins and session stores carry over unchanged; fresh ACP seats use
 * `<seatRoot>/harness/acp`.
 * @param {Object} options
 * @param {String} options.instanceRoot Absolute Fleet agents root.
 * @param {String} options.agentId      Seat identifier.
 * @param {Object} options.agent        Seat definition from `FleetRegistryService`.
 * @returns {String} Absolute contained harness home path.
 * @private
 */
function resolveAcpInstanceHome({instanceRoot, agentId, agent}) {
    return deriveAgentInstanceHome({
        instanceRoot,
        agentId,
        harnessType      : agent.harnessType,
        legacyHarnessType: agent.legacyHarnessType ?? null
    })
}

/**
 * @summary Reads a pre-migration session identifier once from a legacy seat's `wake-envelope.json`
 * when `agent.sessionId` is not yet stored in `registry.json`. Checks
 * `<instanceHome>/<acpAgent>/wake-envelope.json` first and falls back to
 * `<instanceHome>/wake-envelope.json`. Fails closed to `null` on missing, unreadable, or malformed files.
 * @param {Object}      options
 * @param {Object}      options.agent        Seat definition carrying `acpAgent` and `legacyHarnessType`.
 * @param {String}      options.instanceHome Resolved isolated harness home for the seat.
 * @param {String|null} [options.cwd=null]   Working directory the seat is starting in; envelopes naming another `cwd` are ignored.
 * @returns {String|null}
 * @private
 */
function readLegacyWakeEnvelopeSessionId({agent, instanceHome, cwd = null}) {
    if (typeof agent.legacyHarnessType !== 'string' || !agent.legacyHarnessType.trim()) return null;

    const
        acpAgent   = typeof agent.acpAgent === 'string' ? agent.acpAgent.trim() : '',
        candidates = [];

    if (acpAgent) {
        try {
            assertSeatSegment(acpAgent, 'acpAgent', 'readLegacyWakeEnvelopeSessionId');
            candidates.push(path.join(instanceHome, acpAgent, 'wake-envelope.json'))
        } catch {}
    }

    candidates.push(path.join(instanceHome, 'wake-envelope.json'));

    for (const filePath of candidates) {
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));

            if (typeof parsed?.cwd === 'string' && parsed.cwd.trim() && typeof cwd === 'string' && cwd) {
                if (path.resolve(parsed.cwd.trim()) !== path.resolve(cwd)) continue
            }

            if (typeof parsed?.sessionId === 'string' && parsed.sessionId.trim()) {
                return parsed.sessionId.trim()
            }
        } catch {}
    }

    return null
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
        startSignal  = opts.startSignal ?? null,
        services     = resolveAcpHostServices(lifecycle),
        instanceRoot = lifecycle.getInstanceRoot();

    if (startSignal?.aborted) return lifecycle.canceledStart(id);

    if (agent.legacyHarnessType) {
        const legacyRunning = await leaseEvidenceDetail({agent, source: instanceRoot});

        if (startSignal?.aborted) return lifecycle.canceledStart(id);

        if (legacyRunning) {
            fail(`seat '${id}' may still be running under '${agent.legacyHarnessType}': ${legacyRunning.evidence} (${legacyRunning.leasePath}). Quit it, or remove '${legacyRunning.leasePath}' if you know it is stale, then start again.`)
        }
    }

    let launch;

    try {
        launch = await resolveAcpAgentLaunch({agent, opts, services, signal: startSignal})
    } catch (error) {
        if (startSignal?.aborted) return lifecycle.canceledStart(id);
        throw error
    }

    if (startSignal?.aborted) return lifecycle.canceledStart(id);

    const
        instanceHome      = resolveAcpInstanceHome({instanceRoot, agentId: id, agent}),
        seatRoot          = agent.seatHome || path.resolve(instanceRoot, id),
        transcriptDir     = opts.transcriptDir ?? path.join(seatRoot, 'transcripts'),
        usageDir          = opts.usageDir      ?? path.join(seatRoot, 'usage'),
        cwd               = opts.cwd           ?? seatRoot,
        freshSession      = Boolean(opts.freshSession),
        explicitSessionId = !freshSession && typeof agent.sessionId === 'string' && agent.sessionId.trim() ? agent.sessionId.trim() : null,
        envelopeSessionId = !freshSession && !explicitSessionId && !opts.skipLegacyWakeEnvelope && isLegacyHarnessType(agent.legacyHarnessType)
            ? readLegacyWakeEnvelopeSessionId({agent, instanceHome, cwd})
            : null,
        initialSessionId  = explicitSessionId ?? envelopeSessionId,
        needsBridge       = Array.isArray(opts.acpServerPlan) && opts.acpServerPlan.some(row => row.key === 'neural-link' && row.enabled),
        bridgeToken       = needsBridge ? registry.mintBridgeToken(id)?.token ?? null : null,
        serverPlan        = buildAcpServerPlan({
            agent,
            agentIdentity,
            bridgeToken,
            bridgeTokenEnvVar: lifecycle.bridgeTokenEnvVar,
            credentialEnvVar : lifecycle.credentialEnvVar,
            opts,
            pat
        }),
        seatEnv           = applyAcpAgentQuirks({
            acpAgent: agent.acpAgent,
            instanceHome,
            env     : {
                XDG_CONFIG_HOME: instanceHome,
                XDG_DATA_HOME  : instanceHome,
                XDG_CACHE_HOME : path.join(instanceHome, 'cache'),
                XDG_STATE_HOME : path.join(instanceHome, 'state'),
                ...launch.env,
                ...(opts.gitIdentity ? gitIdentityEnv(opts.gitIdentity) : {})
            }
        }),
        presenceBaseUrl   = typeof opts.presenceBaseUrl === 'string'
            ? opts.presenceBaseUrl.trim()
            : (typeof opts.resolvedMcpEndpoint === 'string' && opts.resolvedMcpEndpoint.trim()
                ? `${opts.resolvedMcpEndpoint.trim().replace(/\/+$/, '')}/mc/mcp`
                : ''),
        recordPresence    = typeof opts.recordPresence === 'function'
            ? opts.recordPresence
            : createAcpPresenceWriter({
                agentId   : id,
                baseUrl   : presenceBaseUrl,
                credential: opts.resolvedMcpCredential ?? '',
                identity  : `@${agentIdentity}`,
                ...(typeof opts.recordTurnPresence === 'function' ? {recordTurnPresence: opts.recordTurnPresence} : {})
            });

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
        optionsDir         : seatRoot,
        permissionTimeoutMs: opts.permissionTimeoutMs ?? null,
        recordPresence,
        serverPlan,
        serverToken        : opts.resolvedMcpCredential ?? null,
        sessionId          : initialSessionId,
        transcriptDir,
        usageDir,
        workingRules       : opts.workingRules ?? null
    });

    seat.permissionFn = services.permissionService.createPermissionHandler({seat, seatId: id});

    const
        generation    = ++nextGeneration,
        pinnedVersion = launch.version || null,
        unobservers   = [];

    let cleaned                = false,
        detachStream           = null,
        pendingTerminalCleanup = null,
        unregisterLogin        = null,
        unregisterOptions      = null,
        unregisterPrompt       = null;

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

    unregisterLogin   = services.loginService.registerSeat(id, seat);
    unregisterOptions = services.optionService.registerSeat(id, seat);
    unregisterPrompt  = services.promptService.registerSeat(id, seat);

    const onLog = ({text}) => {
        if (lifecycle.processes.get(id) === record) {
            record.stderrBytes += Buffer.byteLength(String(text || ''), 'utf8')
        }
    };

    const onSeatExit = () => {
        if (pendingTerminalCleanup && lifecycle.processes.get(id) === record) {
            const terminalState = pendingTerminalCleanup;

            pendingTerminalCleanup = null;
            cleanup({terminalState})
        }
    };

    const cleanup = ({destroySeat = false, terminalState = null} = {}) => {
        if (!cleaned) {
            cleaned                = true;
            pendingTerminalCleanup = null;

            for (const unobserve of unobservers) {
                try { unobserve() } catch {}
            }
            unobservers.length = 0;

            if (!seat.isDestroyed) {
                try { seat.un('log',  onLog)      } catch {}
                try { seat.un('exit', onSeatExit) } catch {}
            }

            const wakeTerminal = terminalState ?? (record.state === 'failed' ? 'failed' : record.state === 'stopped' ? 'stopped' : null);

            try { services.wakeService.unregisterSeat(id, seat, wakeTerminal ? {state: wakeTerminal} : undefined) } catch {}
            try { detachStream?.() } catch {}
            try { unregisterLogin?.() } catch {}
            try { unregisterOptions?.() } catch {}
            try { unregisterPrompt?.() } catch {}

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

        const current = registry.getDefinition?.(id) ?? registry.getAgent?.(id) ?? null;

        if (current && (!isSelfOwningHarness(current.harnessType) || current.acpAgent !== record.acpAgent)) {
            return
        }

        try {
            registry.setSessionId?.(id, trimmed, {expectedAcpAgent: record.acpAgent})
        } catch (error) {
            console.warn(`[FleetLifecycleService] failed to persist ACP sessionId for '${id}': ${error?.message ?? error}`)
        }
    };

    seat.on('log',  onLog);
    seat.on('exit', onSeatExit);

    unobservers.push(
        seat.observeConfig(seat, 'sessionId', value => persistSessionId(value)),
        seat.observeConfig(seat, 'state', value => {
            if (lifecycle.processes.get(id) !== record) return;

            const canceled = Boolean(record.stopRequested || startSignal?.aborted);

            if (RUNNING_SEAT_STATES.has(value)) {
                if (canceled) return;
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
                const terminalState = canceled ? 'stopped' : 'failed';

                Object.assign(record, {
                    acpAuthRequired: null,
                    exitedAt       : record.exitedAt ?? new Date().toISOString(),
                    failureReason  : canceled ? null : (seat.exitReason || 'the ACP agent process ended unexpectedly'),
                    pid            : null,
                    state          : terminalState
                });
                // Defer teardown until Seat#onExit finishes emitting promptUndelivered so live SSE
                // streams receive undelivered entries before SeatStreamHub detaches.
                if (seat.exiting) {
                    pendingTerminalCleanup = terminalState
                } else {
                    cleanup({terminalState})
                }
                return
            }

            if (value === 'stopped') {
                // Terminal login reconnects the same Seat instance; keep host registrations intact.
                if (seat.preservingForReconnect && !canceled) {
                    record.pid = null;
                    return
                }

                Object.assign(record, {
                    acpAuthRequired: null,
                    exitedAt       : record.exitedAt ?? new Date().toISOString(),
                    failureReason  : canceled ? null : record.failureReason,
                    pid            : null,
                    state          : 'stopped'
                });
                if (seat.exiting) {
                    pendingTerminalCleanup = 'stopped'
                } else {
                    cleanup({terminalState: 'stopped'})
                }
            }
        })
    );

    lifecycle.processes.set(id, record);

    const settleCanceledStart = async () => {
        record.stopRequested = true;

        if (record.acpStopPromise) {
            try { await record.acpStopPromise } catch {}
        } else if (!seat.isDestroyed) {
            try { await seat.stop() } catch {}
        }

        cleanup({destroySeat: true, terminalState: 'stopped'});

        if (lifecycle.processes.get(id) === record) {
            Object.assign(record, {
                acpAuthRequired: null,
                exitedAt       : record.exitedAt ?? new Date().toISOString(),
                failureReason  : null,
                pid            : null,
                state          : 'stopped'
            })
        }

        return lifecycle.canceledStart(id)
    };

    const abortDuringHandshake = () => {
        record.stopRequested = true;
        if (!seat.isDestroyed) {
            seat.stop().catch(() => {})
        }
    };

    if (startSignal?.aborted) {
        return settleCanceledStart()
    }

    startSignal?.addEventListener?.('abort', abortDuringHandshake, {once: true});

    try {
        await seat.start()
    } catch (error) {
        if (
            envelopeSessionId &&
            isProvenMissingSessionError(error, envelopeSessionId) &&
            !startSignal?.aborted &&
            !record.stopRequested
        ) {
            cleanup({destroySeat: true, terminalState: 'failed'});
            return startSelfOwningSeatOnce(lifecycle, {
                id,
                agent,
                opts: {...opts, skipLegacyWakeEnvelope: true}
            })
        }
        if (startSignal?.aborted || record.stopRequested) {
            return settleCanceledStart()
        }

        if (lifecycle.processes.get(id) === record) {
            Object.assign(record, {
                acpAuthRequired: null,
                exitedAt       : new Date().toISOString(),
                failureReason  : seat.exitReason || error?.message || 'the ACP agent failed to start',
                pid            : null,
                state          : 'failed'
            })
        }
        cleanup({destroySeat: true, terminalState: 'failed'});
        throw error
    } finally {
        startSignal?.removeEventListener?.('abort', abortDuringHandshake)
    }

    if (startSignal?.aborted || record.stopRequested) {
        return settleCanceledStart()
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
            record.failureReason   = null;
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
 * @summary Stops every live and pending self-owning ACP seat tracked by `lifecycle` (used on Fleet
 * shutdown), including starts still inside binary resolution or handshake.
 * @param {Object} lifecycle `FleetLifecycleService` instance.
 * @returns {Promise<void>}
 */
export async function stopAllSelfOwningSeats(lifecycle) {
    const
        seatIds  = new Set(),
        attempts = [...(pendingAttemptPromises.get(lifecycle) ?? [])],
        registry = lifecycle.getRegistry?.();

    for (const record of lifecycle.processes.values()) {
        if (record?.acpSeat && (record.state === 'running' || record.state === 'stopping')) {
            seatIds.add(record.id)
        }
    }

    for (const seatId of inFlightStarts.get(lifecycle)?.keys() ?? []) {
        seatIds.add(seatId)
    }

    for (const seatId of lifecycle.pendingStarts?.keys() ?? []) {
        const def = registry?.getDefinition?.(seatId) ?? registry?.getAgent?.(seatId) ?? null;

        if (isSelfOwningHarness(def?.harnessType)) {
            seatIds.add(seatId)
        }
    }

    const settles = [
        ...[...seatIds].map(seatId => lifecycle.stop(seatId)),
        ...attempts
    ];

    if (settles.length) {
        await Promise.allSettled(settles)
    }
}
