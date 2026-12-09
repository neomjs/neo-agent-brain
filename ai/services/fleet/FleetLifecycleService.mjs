import {execFile, execFileSync, spawn}                                                            from 'child_process';
import {createHash}                                                                               from 'node:crypto';
import fs                                                                                         from 'fs';
import os                                                                                         from 'os';
import path                                                                                       from 'path';
import {isDeepStrictEqual}                                                                        from 'node:util';
import AiConfig                                                                                   from '../../config.mjs';
import {generateLocalBearerToken}                                                                 from '../../mcp/server/shared/helpers/localBearer.mjs';
import Base                                                                                       from 'neo.mjs/src/core/Base.mjs';
import {MCP_SERVERS, mcpCatalogFor, resolveMcpMatrix}                                             from '../../../src/fleet/contract/mcpServers.mjs';
import {listHarnessTypes, resolveHarnessSeatSettings}                                             from '../../../src/fleet/contract/harnessTypes.mjs';
import {REMOTE_MCP_CREDENTIAL_ENV_VAR, SEAT_PLANE_BASE_ENV_VAR}                                   from './mcpServers.mjs';
import {admittedBindingError, admittedBindingStatus, normalizeAdmittedBindingReference}           from './familyAdmittedBindingContract.mjs';
import {isIdentityPublicationIdentifier}                                                          from '../shared/identityPublicationOperation.mjs';
import {normalizeExpectedPlaneTarget}                                                             from './mcpWireParsing.mjs';
import {OPERATOR_PRESENCE_PATH_ENV_VAR, operatorPresenceRecordPath}                               from './operatorPresenceRecord.mjs';
import {deriveAgentInstanceHome}                                                                  from './deriveAgentInstanceHome.mjs';
import {toBareIdentity}                                                                           from '../../daemons/wake/armSeatWakeRoute.mjs';
import {AUTH_FAILURES, LISTENER_STATE_RELATIVE}                                                   from '../../scripts/lifecycle/hooks/claude/wakeListenerHook.mjs';
import {deriveCodexHome, deriveHarnessLaunchSpec, guiProfileDir, resolveRemoteMcpCapabilityProbe} from './deriveHarnessLaunchSpec.mjs';
import {readCodexSeatSettings}                                                                    from './codexConfigToml.mjs';
import {deriveNodeRuntimeEnv, NODE_RUNTIME_ENV}                                                   from './deriveNodeRuntimeEnv.mjs';
import FleetRegistryService                                                                       from './FleetRegistryService.mjs';
import {readSeatEnvOperatorKeys, SEAT_ENV_NOT_REGULAR}                                            from './seatEnvFile.mjs';
import {convergeSeatSessionPreset, readSeatSessionFolder}                                         from './seatSessionFolder.mjs';
import {readSeatExitReason}                                                                       from './seatExitReason.mjs';
import memoryCoreConfig                                                                           from '../../mcp/server/memory-core/config.mjs';
import knowledgeBaseConfig                                                                        from '../../mcp/server/knowledge-base/config.mjs';
import neuralLinkConfig                                                                           from '../../mcp/server/neural-link/config.mjs';
import githubWorkflowConfig                                                                       from '../../mcp/server/github-workflow/config.mjs';
import gitlabWorkflowConfig                                                                       from '../../mcp/server/gitlab-workflow/config.mjs';
import {LAUNCHER_ENTRYPOINT, MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS, launchRowEnvNames}         from './managedAgentWorkspacePlan.mjs';
import McpLaunchAdmissionService                                                                  from './McpLaunchAdmissionService.mjs';
import {LAUNCH_ADMISSION_REASONS}                                                                 from '../../../src/fleet/contract/launchAdmission.mjs';
import {isOnInstance}                                                                             from './provisionAgentRepo.mjs';
import {cleanupCodexDesktopCrashpad, probeCodexDesktopCapabilities}                               from './manageCodexDesktopRuntime.mjs';
import {HARNESS_GENERATION_FAMILIES, isHarnessGenerationId, listHarnessGenerations, markHarnessGenerationProven,
        materializeHarnessGeneration, readHarnessBundleInfo, readHarnessGenerationLedger, readHarnessHostGate,
        recordHarnessGenerationBindingRefusal, retireHarnessGenerations}                  from './harnessGeneration.mjs';
import {AntigravityProjectBindingRefusal, classifyBindingRefusal}                 from './antigravityProjectBinding.mjs';
import {GIT_IDENTITY_ENV, gitIdentityEnv}                                         from './seatGitIdentity.mjs';
import {runtimeGenerationPin, readRuntimeGeneration, readRuntimeGenerationRecord} from './runtimeGeneration.mjs';
import {assertRuntimeGenerationReferences, waitForRuntimeGenerationReferences}    from './runtimeGenerationLease.mjs';
import {createSeatRuntimeRecord, isBridgeSigningAuthority, seatRuntimeSnapshot}   from './seatRuntimeRecord.mjs';
import {writeFileAtomicSync}                                                      from '../shared/atomicFileWrite.mjs';

import {createResidentMcpInputOwner, createBridgeTokenOwner, restoreLaunchCredentialOwner} from './launchCredentialOwners.mjs';
import {recoverLaunchProfileGrants, spawnEnvForLaunchAdmission}                            from './launchProfileCustody.mjs';
import {LAUNCH_ADMISSION_PROTOCOL, LAUNCH_GRANT_ENV_VAR, LAUNCH_ISSUER_ENV_VAR}            from './mcpLaunchAdmission.mjs';
import {probeAntigravityRuntime}                                                           from './probeAntigravityRuntime.mjs';
import {
    assistiveAccessRefusal,
    isWindowRect,
    isWindowRefusal,
    placeSeatWindow,
    readSeatWindowRecord,
    readSeatWindowRect,
    sameWindowRect,
    waitForSeatWindowRect,
    windowRefusalRemedy,
    writeSeatWindowRecord
} from './seatWindowRect.mjs';

// Reserve the Neural Link policy slot against credential collisions and launch-metadata overrides.
// Fleet does not impose a projection; explicitly restricted NL servers own their own ceiling.
const TOOL_PROJECTION_MODE_ENV_VAR = 'NEO_NL_TOOL_PROJECTION_MODE';

// The agent-identity env var is a CROSS-PROCESS CONTRACT too: the MCP identity resolution chain
// (`RequestContextService`, `Orchestrator`, `KbAlertingService`, `assertExpectedIdentity`) reads this
// exact name, so the FM injects the definition's GitHub login under it — the AgentIdentity authority.
// Fleet `id` remains the per-instance process/home key and may differ when one login owns multiple
// residents. Intentionally NOT configurable — an override would set a var those consumers never read
// (fail-OPEN).
const AGENT_IDENTITY_ENV_VAR = 'NEO_AGENT_IDENTITY';

const REMOTE_MCP_SERVER_KEYS = new Set(['memory-core', 'knowledge-base']);

// The slots a GitLab seat's spawn fills (its PAT, its instance, its project), reserved like the PAT slot.
const GITLAB_SEAT_ENV = MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS['gitlab-workflow'].seatEnv;

// Values the Fleet injects per seat, which the resident envelope never exports from the host's own config.
const SEAT_ENV = new Set([
    AGENT_IDENTITY_ENV_VAR,
    ...Object.values(MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS).flatMap(descriptor => descriptor.seatEnv || [])
]);

/**
 * @summary The GitLab project a seat works in: its working repository's slug, when that repository lives
 * on the instance the seat's PAT is bound to.
 * @param {Object} agent The registry definition.
 * @returns {String|null}
 * @private
 */
function gitlabProjectOf(agent) {
    const repo = agent.metadata?.repo;

    if (repo?.forge !== 'gitlab') return null;

    return isOnInstance(repo.cloneUrl, new URL(agent.forgeHost)) ? repo.repoSlug : null
}

/**
 * @summary Parse Codex's normalized MCP list while tolerating its benign launcher warning outside
 * the JSON payload. Only one outer JSON array is accepted; callers never surface its raw content.
 * @param {String|Buffer} output
 * @returns {Object[]}
 * @private
 */
function parseCodexMcpList(output) {
    const
        source = String(output),
        start  = source.indexOf('['),
        end    = source.lastIndexOf(']');

    if (start === -1 || end < start) {
        throw new SyntaxError('Codex MCP list did not contain a JSON array.')
    }

    const rows = JSON.parse(source.slice(start, end + 1));

    if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
        throw new TypeError('Codex MCP list JSON must be an array of objects.')
    }

    return rows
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
function isLaunchedRow(transport, planRow, identity) {
    const
        env     = transport.env && typeof transport.env === 'object' ? transport.env : {},
        runtime = planRow.environment || {},
        allowed = new Set([...Object.keys(runtime), 'NEO_AGENT_IDENTITY', LAUNCH_ISSUER_ENV_VAR, LAUNCH_GRANT_ENV_VAR,
            ...launchRowEnvNames(planRow).placement]);

    return transport.command === planRow.command &&
        isDeepStrictEqual(transport.args, [path.join(planRow.sourceRoot, LAUNCHER_ENTRYPOINT), '--server', planRow.key]) &&
        !(transport.env_vars?.length) &&
        Object.entries(runtime).every(([name, value]) => env[name] === value) &&
        env.NEO_AGENT_IDENTITY === identity &&
        [LAUNCH_ISSUER_ENV_VAR, LAUNCH_GRANT_ENV_VAR].every(name => typeof env[name] === 'string' && env[name] !== '') &&
        Object.keys(env).every(name => allowed.has(name))
}

// The AiConfig `fleet.harnessBinaries` leaf key per harness family. An unknown family has no
// entry — `resolveLaunch` fails loud instead of guessing a command for it.
const HARNESS_BINARY_LEAF_KEYS = {
    'antigravity'     : 'antigravity',
    'claude-code'     : 'claudeCode',
    'claude-desktop'  : 'claudeDesktop',
    'codex'           : 'codex',
    'codex-desktop'   : 'codexDesktop',
    'kimi-code'       : 'kimiCode',
    'opencode'        : 'openCode',
    'opencode-desktop': 'openCodeDesktop'
};

// The harness-generation store calls the lifecycle makes; `harnessGenerationStore` replaces them in specs.
const HARNESS_GENERATION_STORE = Object.freeze({
    list                : listHarnessGenerations,
    markProven          : markHarnessGenerationProven,
    materialize         : materializeHarnessGeneration,
    readBundleInfo      : readHarnessBundleInfo,
    readLedger          : readHarnessGenerationLedger,
    recordBindingRefusal: recordHarnessGenerationBindingRefusal,
    retire              : retireHarnessGenerations
});

/**
 * @summary The outermost `.app` bundle a harness binary path lies in, or `null` for a path outside one.
 * @param {String|null} binaryPath
 * @returns {String|null}
 */
function appBundleOf(binaryPath) {
    const at = typeof binaryPath === 'string' ? binaryPath.indexOf('.app/') : -1;

    return at > 0 ? binaryPath.slice(0, at + 4) : null
}

// The ONLY ambient parent-env vars that cross into a spawned harness. The FM's own environment
// carries operator secrets (provider API keys, tokens, session vars) that must never leak into
// every peer: a tokenless instance silently inheriting the parent's `GH_TOKEN` would collapse the
// per-agent credential boundary. Benign process-runtime vars only; everything else a child needs
// arrives explicitly via the launch template or the reserved injections in `start`.
const AMBIENT_ENV_ALLOWLIST = Object.freeze([
    'HOME', 'LANG', 'LC_ALL', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER'
]);
const AMBIENT_ENV_KEYS    = new Set(AMBIENT_ENV_ALLOWLIST);
const LAUNCHD_SYSTEM_DIRS = new Set([
    '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin'
]);
const STANDARD_TOOL_BIN_DIRS = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin']);

/**
 * @summary Append standard POSIX/macOS tool directories (`/opt/homebrew/bin`, `/usr/local/bin`)
 * when the parent `PATH` is a macOS `launchd` GUI path (optionally preceded by organism `shims`
 * and `node_modules/.bin`), preserving caller segment order without duplicating present entries.
 * @param {String} value Raw `PATH` string.
 * @returns {String}
 * @private
 */
function normalizeAmbientPath(value) {
    const segments = value.split(path.delimiter).filter(Boolean);

    if (!segments.includes('/usr/bin') || !segments.includes('/bin') ||
        !segments.every(entry => LAUNCHD_SYSTEM_DIRS.has(entry) || entry.endsWith('/shims') || entry.endsWith('/node_modules/.bin'))) {
        return value
    }

    const seen = new Set(segments);

    for (const dir of STANDARD_TOOL_BIN_DIRS) {
        if (!seen.has(dir)) {
            segments.push(dir);
            seen.add(dir)
        }
    }

    return segments.join(path.delimiter)
}

// Env keys that would mutate the merge target's prototype chain instead of (or in addition to)
// defining an own property — a registry-authored `{"__proto__": …}` must be rejected, never
// assigned. JSON.parse creates these as OWN keys, so they DO survive into Object.entries.
const PROTO_ENV_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);


// Per-family auth-marker files inside an instance home: present ⇒ the home has completed its
// operator-owned per-home login; absent ⇒ `authRequired` surfaces `true` so the cockpit shows the
// onboarding step honestly. A HEURISTIC on documented CLI state layouts, not a credential read —
// the marker's presence is checked, never its content. The app-bundle GUI families
// (claude-desktop / antigravity) have NO documented marker — auth is the in-app sign-in inside a
// Chromium profile — so they carry no entry and `authRequiredForHome` answers `null` (honest
// unknown), never a guessed boolean.
const HARNESS_AUTH_MARKERS = {
    'claude-code': '.credentials.json',
    'codex'      : 'auth.json',
    // Codex Desktop authenticates through the bundled CLI against its typed nested authHome.
    'codex-desktop': 'auth.json'
};

// The families whose seat outlives this server: an app is stdin-indifferent, so no pipe held here is
// its liveness (see "Seat survival" in the class summary). The catalog says which types run as an app.
const SURVIVING_HARNESS_TYPES = new Set(listHarnessTypes().filter(entry => entry.runsAs === 'app').map(entry => entry.type));

/**
 * @summary Whether a Start's launch admission owns the seat's Bridge token. A packaged Start whose admission plan
 * enables `neural-link` gets a renewing owner ({@link FleetLifecycleService#launchAdmissionOwners}): every launch
 * redeems a token minted for it, so the seat env carries no static copy.
 * @param {Object|null} runtimeGeneration The Start's packaged runtime, or the pin its record keeps.
 * @param {Object|null} launchAdmission The Start's `{generation, plan, …}` admission.
 * @returns {Boolean}
 */
function admissionOwnsBridgeToken(runtimeGeneration, launchAdmission) {
    return Boolean(runtimeGeneration) && launchAdmission?.plan.some(row => row.key === 'neural-link' && row.enabled) === true
}

/**
 * @summary The surviving seat's lease in its harness home: the pid a later server adopts. A seat home
 * that holds one may still have its process running.
 * @type {String}
 */
export const SEAT_LEASE_FILE = '.neo-fleet-seat-lease.json';

// A Node system error code (`EACCES`, `ERR_…`): the only part of a caught failure a refusal may carry.
const SYSTEM_ERROR_CODE = /^E[A-Z0-9_]+$/;

// The Codex Desktop cleanup's callers: their refusals are written for the operator, pids and counts only.
const CODEX_CLEANUP_CALLERS = ['cleanupCodexDesktopCrashpad', 'inspectCodexDesktopCrashpadProcesses'];

// Why a seat reads `stopped` when its process died with no Fleet server watching: lease adoption and runtime recovery.
const UNSUPERVISED_EXIT = 'the seat exited while no Fleet server supervised it';

/**
 * @summary The words a status may carry about a caught failure: a named caller's refusal without its
 * `<caller>: ` prefix, else the system error code. Anything else is `null` and the Fleet log keeps the
 * cause, because a message can embed a path or a value no roster row may show.
 * @param {Error} error
 * @param {String} subject What failed, as the Fleet log line names it.
 * @param {String[]} [callers=[]] Callers whose refusals are worded for the operator.
 * @returns {String|null}
 */
function failureWords(error, subject, callers = []) {
    const
        message = String(error?.message ?? ''),
        caller  = callers.find(name => message.startsWith(`${name}: `)),
        words   = caller ? message.slice(caller.length + 2) : SYSTEM_ERROR_CODE.test(error?.code ?? '') ? error.code : null;

    // what the words leave out (the whole message, or a refusal's own cause) stays in the Fleet log
    if (!words || error.cause) console.error(`[fleet] ${subject}:`, error);

    return words
}

/**
 * @summary Read a live process's start time, state and command line through `ps`. The start time
 * pins a pid to one process, so a reused pid never passes for the seat that held it; the fixed locale
 * and zone render that time identically for the server that leases it and the one that later checks it.
 * @param {Number} pid
 * @returns {{startedAt: String, exited: Boolean, command: String}|null} `null` when no such process
 *     answers. `exited` marks a zombie: it has exited, and only its parent has not reaped it yet.
 * @private
 */
function inspectProcess(pid) {
    const options = {encoding: 'utf8', env: {PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC'}};

    try {
        const [state, ...startedAt] = execFileSync('ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='], options).trim().split(/\s+/);

        return state ? {
            startedAt: startedAt.join(' '),
            exited   : state.startsWith('Z'),
            command  : execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], options).trim()
        } : null
    } catch {
        return null
    }
}

/**
 * @summary Every process's command line, through `ps`.
 * @returns {String[]|null} `null` when the process table cannot be read.
 * @private
 */
function listProcessCommands() {
    try {
        return execFileSync('ps', ['-axww', '-o', 'command='], {
            encoding : 'utf8',
            env      : {PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C'},
            maxBuffer: 16 * 1024 * 1024
        }).split('\n').map(line => line.trim()).filter(Boolean)
    } catch {
        return null
    }
}

/**
 * @summary The interpreter line a launched script names in its shebang, or `null` for a binary. The
 * kernel runs a script as that exact line followed by the script path, so the line is the only
 * `argv[0]` a script's process may show ahead of the launch path.
 * @param {String|null} file Resolved launch path.
 * @returns {String|null}
 * @private
 */
function readShebangLine(file) {
    let fd;

    try {
        const buffer = Buffer.alloc(512);

        fd = fs.openSync(file, 'r');

        const head = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');

        return head.startsWith('#!') ? head.slice(2).split('\n')[0].trim() || null : null
    } catch {
        return null
    } finally {
        if (fd !== undefined) fs.closeSync(fd)
    }
}

/** @summary Matches an exact Electron profile argument in a process command line. */
function hasSeatProfile(command, profileArg) {
    for (let at = command.indexOf(profileArg); at !== -1; at = command.indexOf(profileArg, at + 1)) {
        const end = at + profileArg.length;
        if (command[at - 1] === ' ' && (end === command.length || command[end] === ' ')) return true;
    }
    return false;
}

/**
 * @summary Whether a live command line is this seat's own main process: the launch binary as `argv[0]`,
 * or a launched script behind exactly the interpreter line its shebang names, and the profile argument
 * as a whole word. A longer profile path, an argument that only embeds the profile, a helper binary,
 * and any other program running the launch path as an operand all fail.
 * @param {String} command `ps` command line.
 * @param {Object} seat
 * @param {String|null} seat.launchCommand Resolved launch path.
 * @param {String|null} seat.launchInterpreter Its shebang line when it is a script ({@link readShebangLine}).
 * @param {String|null} seat.profileArg `--user-data-dir=<profile>` exactly as the seat was launched with it.
 * @returns {Boolean}
 * @private
 */
function runsSeatLaunch(command, {launchCommand, launchInterpreter, profileArg}) {
    const
        isProgram = line => line === launchCommand || line.startsWith(`${launchCommand} `),
        isScript  = Boolean(launchInterpreter) && command.startsWith(`${launchInterpreter} `) && isProgram(command.slice(launchInterpreter.length + 1));

    return Boolean(launchCommand && profileArg) && (isProgram(command) || isScript) && hasSeatProfile(command, profileArg)
}

/**
 * @class Neo.ai.services.fleet.FleetLifecycleService
 * @extends Neo.core.Base
 * @singleton
 *
 * @summary
 * Brain-side (Node-only) process supervision for Fleet Manager agents. The second leaf of the
 * Fleet Manager MVP: where the registry *defines* an agent, this service *runs* it —
 * `start` / `stop` / `restart` / `status` / `listRunning` for the external harness process.
 *
 * It composes the registry: `start(id)` resolves the agent definition and (via the Brain-internal
 * `resolveCredential`) the PAT, then spawns the harness command. Launch resolution has two forms
 * (see {@link resolveLaunch}):
 * - **Curated intent (the normal form):** no `metadata.launch` + a templated `harnessType` ⇒ the
 *   spec is derived internally — {@link Neo.ai.services.fleet.deriveAgentInstanceHome} keys an
 *   isolated per-agent harness home (by agent **id**, never `githubUsername`) under the resolved
 *   {@link getInstanceRoot}, and {@link Neo.ai.services.fleet.deriveHarnessLaunchSpec} maps it onto
 *   the family template with the {@link getHarnessBinaryPath}-resolved binary. `harnessType` stays
 *   classification: the registry payload never carries a command.
 * - **Raw launch (SECURITY STOP-LINE — Brain/operator-only by CONSTRUCTION):** an explicit
 *   `metadata.launch = {command, args, env}` executes an ARBITRARY command in a credential-bearing
 *   child (the PAT + Bridge token ride that env). The wire cannot author it: the registry's
 *   `defineAgent` / `updateAgent` REJECT a `launch` key in metadata, so the only write path is the
 *   registry-internal `setLaunchOverride` — a method that exists on no bridge and no wire allowlist.
 *   Wire callers send curated `harnessType` intent, nothing more.
 *
 * **Supervision transport (the topology that keeps a harness alive):** children spawn with
 * `stdio: ['pipe', 'ignore', 'pipe']` — stdin is a HELD-OPEN pipe, because the CLI families exit
 * immediately on an EOF'd/ignored stdin (probed on the exact binaries: codex `app-server` and
 * claude-code stream-json both stay alive on a held pipe and exit without it); the app-bundle GUI
 * families (claude-desktop / antigravity) are stdin-indifferent — the held pipe is harmless there,
 * and pid/SIGTERM is the supervision handle (probed per family: dual-instance coexistence on
 * distinct `--user-data-dir` homes, SIGTERM-clean exit 0). The launch templates pin the
 * per-family long-lived mode args. Stdout is discarded except for Fleet-managed OpenCode, whose
 * exact listening banner is the authoritative bound-port surface for the supervisor-owned wake
 * bootstrap; stderr is drained byte-counted as below.
 *
 * **Seat survival (the app-bundle families):** those seats spawn detached into their own process
 * group with no stdio held here, so a teardown of this server's group never reaches them, and each
 * leaves a secret-free lease in its harness home. A later server re-adopts a seat whose live process
 * still matches its lease ({@link adoptLeasedSeats}); Stop then signals it by pid.
 *
 * **Child env (minimal by construction):** the child receives ONLY the `AMBIENT_ENV_ALLOWLIST`
 * process-runtime vars — never a full parent-env copy, so ambient operator secrets cannot leak into
 * a peer — plus the launch spec's own env (its isolation home var), plus the reserved injections.
 * A `launch.env` key naming a reserved slot (`credentialEnvVar`, `NEO_MCP_REMOTE_TOKEN`, `NEO_SEAT_PLANE_BASE`, `NEO_SEAT_PLANE_TARGET`,
 * `NEO_OPERATOR_PRESENCE_PATH`, `bridgeTokenEnvVar`, `NEO_NL_TOOL_PROJECTION_MODE`, `NEO_AGENT_IDENTITY`, the GitLab seat slots, the four
 * `GIT_AUTHOR_*` / `GIT_COMMITTER_*` identity slots) or a prototype-mutating key
 * (`__proto__` / `constructor` / `prototype`) is rejected fail-fast, naming the offending key.
 *
 * **Credential security boundary** (inherited from the registry's two-hemisphere rule): the GitHub
 * repository PAT is
 * injected into the spawned **child's environment only** — onto the minimal allowlisted env above
 * (the parent env is never mutated), under a configurable var (`credentialEnvVar`, default
 * `GH_TOKEN`). It is **never** placed in `argv` (visible in `ps`), never written to the tracked
 * process record, and never logged. The already-probed remote MCP plane bearer is a SECOND credential
 * class, injected only when supplied under the fixed `NEO_MCP_REMOTE_TOKEN` slot, with the plane it was
 * proven against under `NEO_SEAT_PLANE_BASE` so the seat's hooks reach that plane as the seat; it is
 * never substituted for `GH_TOKEN`. A status read can never surface either secret because the records hold none. The
 * **Bridge session token** is a THIRD, distinct credential class, injected the same way under its
 * own var (`bridgeTokenEnvVar`) — minted per spawn, never co-mingled with either provider
 * credential.
 *
 * **Harness-auth provisioning at spawn:** `start` injects a freshly-minted Bridge token and the
 * definition's canonical GitHub login under `NEO_AGENT_IDENTITY`. A custom Fleet instance id cannot
 * become an alternate provider identity. Managed harnesses retain the ordinary Neural Link developer
 * surface; being launched by Fleet does not classify an agent as a restricted in-app assistant.
 * Explicit NL server projections remain server-owned, and `launch.env` cannot pre-load reserved slots.
 *
 * **Supervision idiom** mirrors `ai/daemons/orchestrator/services/ProcessSupervisorService` (the
 * injectable `spawnFn` test seam, env-merge, graceful `SIGTERM`→`SIGKILL` stop, and draining the
 * child's stderr — counting bytes only, never retaining the content — so a noisy harness cannot block on pipe backpressure) without reusing it:
 * that supervisor is coupled to the orchestrator's fixed task-definition / task-state model, a poor
 * fit for a dynamic registry-keyed fleet. Extracting a shared primitive would touch critical
 * orchestrator infra and is intentionally deferred.
 *
 * Scope: process supervision and harness-auth provisioning. Wake routing has its own provisioning
 * contract.
 */
class FleetLifecycleService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.FleetLifecycleService'
         * @protected
         */
        className: 'Neo.ai.services.fleet.FleetLifecycleService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    // The members below are PLAIN fields, not reactive `_` configs: they are injectable seams /
    // settings, not change-propagating state, and a singleton's reactive configs do not re-apply
    // synchronously when overwritten per test (verified failure). Plain assignment is immediate.

    /**
     * Child-env variable the resolved PAT is injected under. Configurable so a harness expecting a
     * different name (`GITHUB_TOKEN`, …) can be accommodated.
     * @member {String} credentialEnvVar='GH_TOKEN'
     */
    credentialEnvVar = 'GH_TOKEN'

    /**
     * Child-env variable the minted Bridge session token is injected under — a credential class
     * DISTINCT from the PAT, so never `credentialEnvVar`. The Bridge handshake reads it.
     * @member {String} bridgeTokenEnvVar='NEO_FLEET_BRIDGE_TOKEN'
     */
    bridgeTokenEnvVar = 'NEO_FLEET_BRIDGE_TOKEN'

    /**
     * The absolute root the isolated harness config/state homes (`CODEX_HOME` / `CLAUDE_CONFIG_DIR`)
     * of template-launched agents are derived under, at `<id>/harness/<type>`. `null` ⇒ the AiConfig
     * `fleet.agentsRoot` leaf (the config SSOT owning default + env binding).
     * The field is the explicit test / per-tenant override seam, never a default shadow.
     * @member {String|null} instanceRoot=null
     */
    instanceRoot = null

    /**
     * Per-harness-family binary-path overrides, keyed by `harnessType` (e.g. `{codex: '/opt/codex'}`).
     * `null` / missing key ⇒ the family's AiConfig `fleet.harnessBinaries.*` leaf (the config
     * SSOT). The field is the explicit test / per-tenant override seam, never a default shadow.
     * @member {Object|null} harnessBinaryPaths=null
     */
    harnessBinaryPaths = null

    /**
     * Per-family harness-generation opt-in overrides, keyed by `harnessType` (e.g. `{'codex-desktop': true}`).
     * `null` / missing key ⇒ the family's AiConfig `fleet.harnessGenerations.*` leaf. The test /
     * per-tenant override seam, as {@link harnessBinaryPaths} is for the binary path.
     * @member {Object|null} harnessGenerationOptIns=null
     */
    harnessGenerationOptIns = null

    /**
     * Harness-generation store root override; `null` ⇒ the AiConfig `fleet.harnessGenerations.root` leaf.
     * @member {String|null} harnessGenerationRoot=null
     */
    harnessGenerationRoot = null

    /**
     * The store calls an opted-in Start and a retirement make, `{list, markProven, materialize, readBundleInfo,
     * readLedger, recordBindingRefusal, retire}` with `harnessGeneration.mjs`'s signatures. Defaults to that
     * module; injectable so unit specs never copy, sign-check, probe or delete a vendor bundle.
     * @member {Object|null} harnessGenerationStore=null
     */
    harnessGenerationStore = null

    /**
     * The host check that decides whether an opted-in family's seats run its generations or its installed
     * bundle, with `readHarnessHostGate`'s signature (`({family}) => {ready, reason}`). Defaults to it;
     * injectable so unit specs never read the host's managed preferences.
     * @member {Function|null} harnessHostGate=null
     */
    harnessHostGate = null

    /**
     * The admission of each installed build this process already tried, keyed by store root, family and
     * version. A build is tried once per Fleet process, and concurrent Starts share its one admission: a
     * rejected build never costs every Start an admission, and the next Fleet build, whose admitting code
     * may differ, tries it again. An admission that throws instead of refusing (an unreadable ledger, a
     * full disk) is dropped, so the next Start tries the build again.
     * @member {Map<String, Promise<Object>>} harnessGenerationAttempts
     * @private
     */
    harnessGenerationAttempts = new Map()

    /**
     * The binding retries {@link harnessBindingRetry} granted. A retry pins a Start only through a token in
     * this set, so no Start request or tool input can name a generation other than the selected one.
     * @member {WeakSet<Object>} harnessBindingRetries
     * @private
     */
    harnessBindingRetries = new WeakSet()

    /**
     * The Antigravity Start contexts {@link resolveAntigravityStartContext} resolved for a binding retry: the only
     * contexts {@link validateAntigravityStartContext} lets run a generation other than the selected one.
     * @member {WeakSet<Object>} harnessBindingRetryContexts
     * @private
     */
    harnessBindingRetryContexts = new WeakSet()

    /**
     * Grace period after `SIGTERM` before `stop` escalates to `SIGKILL`.
     * @member {Number} sigkillTimeoutMs=5000
     */
    sigkillTimeoutMs = 5000

    /**
     * Registry collaborator. Defaults (via {@link getRegistry}) to the `FleetRegistryService`
     * singleton; inject a stub in tests so lifecycle specs never touch the real credential store.
     * @member {Object|null} registry=null
     */
    registry = null

    /**
     * Process-spawn implementation. Defaults (via {@link getSpawnFn}) to `child_process.spawn`;
     * inject a stub in tests so specs never launch a real binary.
     * @member {Function|null} spawnFn=null
     */
    spawnFn = null

    /**
     * Auxiliary-subprocess implementation for the version probe. Defaults (via
     * {@link getExecFileFn}) to `child_process.execFile`; inject a recorder in tests to assert the
     * probe's env boundary without executing a binary.
     * @member {Function|null} execFileFn=null
     */
    execFileFn = null


    /**
     * @member {Function|null} residentMcpEnvSource=null
     * Injectable producer of selected resolved config leaves for one resident MCP server.
     * Values cross only into the child environment, never registry, status or generated files.
     */
    residentMcpEnvSource = null

    /**
     * Fetch implementation for the Fleet-owned OpenCode session-creation request. Defaults to the
     * process-global `fetch`; injectable so unit witnesses can prove the exact request without a
     * live server.
     * @member {Function|null} fetchFn=null
     */
    fetchFn = null

    /**
     * Auxiliary-subprocess implementation for the generated OpenCode wake-envelope hook. Kept
     * distinct from {@link #member-execFileFn}: version probes are best-effort, while this hook is
     * an awaited boot contract whose failure degrades the route.
     * @member {Function|null} openCodeHookExecFileFn=null
     */
    openCodeHookExecFileFn = null

    /**
     * Bound for observing the OpenCode listening banner before the wake route degrades fail-closed.
     * Plain-field test seam; the production default is intentionally fixed rather than env-derived.
     * @member {Number} openCodeBootstrapTimeoutMs=10000
     */
    openCodeBootstrapTimeoutMs = 10000

    /**
     * Installed-bundle capability probe for `codex-desktop`. Defaults to the read-only static
     * bundle inspector; injectable so lifecycle specs never depend on an installed GUI app.
     * @member {Function|null} codexDesktopCapabilityProbeFn=null
     */
    codexDesktopCapabilityProbeFn = null

    /**
     * Installed-bundle capability probe for curated Antigravity. Defaults to the measured,
     * read-only runtime fingerprint probe; injectable so lifecycle specs need no installed app.
     * @member {Function|null} antigravityRuntimeProbeFn=null
     */
    antigravityRuntimeProbeFn = null

    /**
     * Exact-profile Crashpad cleanup after a Codex Desktop main exit. Defaults to the bounded
     * process-ownership helper; injectable so unit specs never inspect or signal host processes.
     * @member {Function|null} codexDesktopCleanupFn=null
     */
    codexDesktopCleanupFn = null

    /**
     * The issuer of native MCP launch admission for Claude Desktop seats. Defaults (via
     * {@link getLaunchAdmission}) to the `McpLaunchAdmissionService` singleton.
     * @member {Object|null} launchAdmission=null
     */
    launchAdmission = null

    /** @member {Function|null} readStartBindingTarget Reads the seat's independently stored registration plane. @private */
    readStartBindingTarget = null

    /**
     * Override path to Claude Desktop's `main.log` for unplanned-exit classification ({@link exitReasonFor}).
     * @member {String|null} claudeMainLogPath=null
     */
    claudeMainLogPath = null

    /**
     * Process inspection behind the seat lease: `(pid) => {startedAt, exited, command}|null`. Defaults
     * to a `ps` read; injectable so unit specs never inspect host processes.
     * @member {Function|null} processInspectFn=null
     */
    processInspectFn = null

    /**
     * Process-table read behind {@link desktopProfileInUse}: `() => String[]|null`, one command line per
     * process. Defaults to a `ps` read; injectable so unit specs never inspect host processes.
     * @member {Function|null} processListFn=null
     */
    processListFn = null

    /**
     * Signal delivery to an adopted seat, which has no child handle: `(pid, signal) => void`.
     * Defaults to `process.kill`; injectable so unit specs never signal host processes.
     * @member {Function|null} processSignalFn=null
     */
    processSignalFn = null

    /**
     * Poll interval while `stop` waits for an adopted seat to exit.
     * @member {Number} adoptedExitPollMs=100
     */
    adoptedExitPollMs = 100

    /**
     * Reads a GUI seat's window rectangle by pid: `(pid) => Promise<{x, y, width, height}|null>`. Defaults
     * (via {@link getWindowRectReadFn}) to the System Events read of `seatWindowRect.mjs` on macOS and to
     * none elsewhere; injectable so unit specs never query a host window.
     * @member {Function|null} windowRectReadFn=null
     */
    windowRectReadFn = null

    /**
     * Places a GUI seat's window by pid and reads it back: `(pid, rect) => Promise<rect|null>`. Defaults
     * (via {@link getWindowRectPlaceFn}) to the System Events set of `seatWindowRect.mjs` on macOS and to
     * none elsewhere; injectable for the same reason.
     * @member {Function|null} windowRectPlaceFn=null
     */
    windowRectPlaceFn = null

    /**
     * The platform the window adapter is chosen for. Plain-field test seam; defaults to this process's.
     * @member {String} windowPlatform=process.platform
     */
    windowPlatform = process.platform

    /**
     * Bound for a started GUI seat's first window before its window restore gives up.
     * @member {Number} windowRestoreTimeoutMs=20000
     */
    windowRestoreTimeoutMs = 20000

    /**
     * Poll interval while a window restore waits for the seat's first window.
     * @member {Number} windowRestorePollMs=500
     */
    windowRestorePollMs = 500

    /**
     * Whether this process has read the seat leases yet: adoption runs once, before the first
     * lifecycle read or write.
     * @member {Boolean} leasesAdopted=false
     * @private
     */
    leasesAdopted = false

    /**
     * Supervised processes keyed by agent id. Records carry NO secret.
     * @member {Map<String,Object>} processes
     * @private
     */
    processes = new Map()

    /**
     * Verified packaged runtime observed by the Fleet entrypoint, or null in checkout mode.
     * This is a boot fact, never a user setting or evidence of an adopted seat's original runtime.
     * @member {Object|null} installedRuntime=null
     */
    installedRuntime = null

    /**
     * Starts still preparing or arming, including those queued for a seat's home, keyed by each attempt's Stop signal.
     * Every attempt owns two fences: Stop aborts its `stop` controller synchronously, and the operator's Skip its `skip`
     * controller ({@link skipDependencies}). Finishing one attempt cannot remove another attempt's cancellation.
     * @member {Map<String, Map<AbortSignal, Object>>} pendingStarts
     * @private
     */
    pendingStarts = new Map()

    /**
     * The dependency rows of each seat's latest Start that reached its install, keyed by agent id and bound to that
     * attempt's signal ({@link setPendingDependencies}): live while the attempt is pending, its final rows after.
     * @member {Map<String, {signal: AbortSignal, rows: Object[]}>} attemptDependencies
     * @private
     */
    attemptDependencies = new Map()

    /**
     * The Git identity each seat's last provisioned start resolved, keyed by agent id: what its commits carry, or why
     * the start refused. Kept apart from {@link processes} because a refused start leaves no launch record.
     * @member {Map<String,Object>} gitIdentities
     * @private
     */
    gitIdentities = new Map()
    /**
     * What each seat's last provisioned start found of its declared model in its harness's catalog, keyed by agent
     * id: offered, refused with the reason, or a read that could not say. Kept apart from {@link processes} for the
     * same reason as {@link gitIdentities}.
     * @member {Map<String,Object>} seatModels
     * @private
     */
    seatModels = new Map()
    /**
     * The catalog each seat's harness offered at its last start that read one, with when: what Configuration offers
     * while the seat runs, since a second app-server is never started beside a running seat's own.
     * @member {Map<String,Object>} seatCatalogs
     * @private
     */
    seatCatalogs = new Map()

    // ---- public API ---------------------------------------------------------

    /**
     * @summary Register a Start before its first asynchronous operation or queue wait.
     * @param {String} id Seat id.
     * @returns {AbortSignal} This attempt's Stop fence, shared by preparation, admission and arming.
     */
    beginStart(id) {
        const attempt = {stop: new AbortController(), skip: new AbortController()};
        let   pending = this.pendingStarts.get(id);

        if (!pending) this.pendingStarts.set(id, pending = new Map());
        pending.set(attempt.stop.signal, attempt);
        return attempt.stop.signal
    }

    /**
     * @summary Proves the exact admitted binding of the registry seat being started. The registered
     * attempt keeps its original local definition and reference through preparation and the final check.
     * @param {String} id Registry seat id.
     * @param {Object} [options]
     * @param {AbortSignal|null} [options.startSignal] Existing lifecycle attempt, required for Start.
     * @param {Object|null} [options.agent] The registry snapshot the provisioner started preparing.
     * @param {Boolean} [options.allowFirstPlaneBind] Let provisioning establish the ordinary seat credential binding before verification.
     * @param {Object|null} [options.expected] Exact binding and local identity held by a managed Restart before Stop.
     * @returns {Promise<Object|null>} Frozen reference and local identity, or null until the supported first plane bind.
     */
    async verifyStartBinding(id, {startSignal = null, agent = null, allowFirstPlaneBind = false, expected = null} = {}) {
        const issuer = this.getLaunchAdmission();
        if (!issuer.requireAdmittedBinding) return null;

        startSignal?.throwIfAborted();
        const registry = this.getRegistry(),
              attempt  = startSignal ? this.pendingStarts.get(id)?.get(startSignal) : null,
              local    = this.readStartBindingIdentity(id);
        if ((startSignal && !attempt) || (agent && !isDeepStrictEqual(local, startBindingIdentity(agent))) ||
            attempt?.bindingIdentity && !isDeepStrictEqual(local, attempt.bindingIdentity) ||
            expected && !isDeepStrictEqual(local, expected.local)) throw admittedBindingError('changed');
        if (attempt) attempt.bindingIdentity = local;

        const target = normalizeExpectedPlaneTarget(this.readStartBindingTarget?.(id));
        if (!target) {
            if (allowFirstPlaneBind && attempt && !attempt.verifiedBinding && !expected) return null;
            throw admittedBindingError('missing');
        }

        const prior = attempt?.verifiedBinding ?? expected;
        if (prior && !isDeepStrictEqual(target, prior.reference.target)) throw admittedBindingError('changed');

        let reference = prior?.reference;
        if (!reference) {
            const captured = await registry.captureSeatPublicationSubject(id);
            startSignal?.throwIfAborted();
            if (captured?.state !== 'available' || !captured.subject) throw admittedBindingError('unavailable');
            const {authProvider, providerBaseUrl, providerUserId} = captured.subject;
            reference = normalizeAdmittedBindingReference({
                seatId         : id, target, incarnation: local.planeIncarnation,
                providerSubject: {authProvider, providerBaseUrl, providerUserId}
            });
            if (!reference) throw admittedBindingError('missing');
        }

        const proof = Object.freeze({local, reference});
        this.assertStartBindingCurrent(id, proof);
        const observation = await issuer.observeAdmittedBinding(reference);
        startSignal?.throwIfAborted();
        this.assertStartBindingCurrent(id, proof);
        const status = admittedBindingStatus(observation, attempt?.verifiedBinding?.floor ?? prior?.floor);
        if (status !== 'admitted') throw admittedBindingError(status);
        const verified = Object.freeze({...proof, floor: observation.floor});
        if (attempt) attempt.verifiedBinding = verified;
        return verified;
    }

    /** @summary Reads the underlying registry identity, excluding a seat with pending local removal. @protected */
    readStartBindingIdentity(id) {
        const registry = this.getRegistry(),
              local    = startBindingIdentity(registry.getDefinition(id));
        if (!isIdentityPublicationIdentifier(local?.incarnation) ||
            !isIdentityPublicationIdentifier(local?.planeIncarnation)) throw admittedBindingError('missing');
        if (registry.getPendingRemovals().some(removal => removal.seatId === id && removal.incarnation === local.incarnation)) {
            throw admittedBindingError('pending');
        }
        return local;
    }

    /** @summary Synchronously fences an observation against the current local birth, subject and target. @protected */
    assertStartBindingCurrent(id, {local, reference}) {
        if (!isDeepStrictEqual(local, this.readStartBindingIdentity(id)) ||
            !isDeepStrictEqual(reference.target, normalizeExpectedPlaneTarget(this.readStartBindingTarget?.(id)))) {
            throw admittedBindingError('changed');
        }
        const subject = this.getRegistry().getDefinition(id)?.publicationSubject;
        if (subject?.authProvider !== reference.providerSubject.authProvider ||
            subject.providerBaseUrl !== reference.providerSubject.providerBaseUrl ||
            subject.providerUserId !== reference.providerSubject.providerUserId) throw admittedBindingError('changed');
    }

    /**
     * @summary One pending Start's Skip fence: {@link skipDependencies} aborts it, which ends that attempt's dependency
     * install and lets its launch go on.
     * @param {String} id Seat id.
     * @param {AbortSignal} signal The signal returned by {@link beginStart}.
     * @returns {AbortSignal|null} `null` once the attempt has finished.
     */
    dependencySkipSignal(id, signal) {
        return this.pendingStarts.get(id)?.get(signal)?.skip.signal ?? null
    }

    /**
     * @summary The operator's Skip: ends the dependency install of every pending Start of the seat. The checkouts it
     * interrupts read `skipped`, and each attempt launches. A Start already past its install goes on unchanged, and a
     * Stop still wins.
     * @param {String} id Seat id.
     * @returns {{id: String, skippedStarts: Number}} How many pending Starts this Skip reached; a repeated Skip does not
     * count them again.
     */
    skipDependencies(id) {
        let skippedStarts = 0;

        for (const {skip} of this.pendingStarts.get(id)?.values() ?? []) {
            if (!skip.signal.aborted) {
                skip.abort();
                skippedStarts++
            }
        }

        return {id, skippedStarts}
    }

    /**
     * @summary Release exactly the completed attempt, preserving queued or newer Starts. Its dependency rows stay
     * readable as its final outcome, and its install phase ends with it.
     * @param {String} id Seat id.
     * @param {AbortSignal} signal The signal returned by {@link beginStart}.
     */
    finishStart(id, signal) {
        const pending = this.pendingStarts.get(id),
              attempt = this.attemptDependencies.get(id);

        pending?.delete(signal);
        if (pending?.size === 0) this.pendingStarts.delete(id);
        // a checkout the attempt never decided reads as unknown, never as still installing
        if (attempt?.signal === signal) attempt.rows = attempt.rows.filter(({state}) => state !== 'installing')
    }

    /**
     * @summary Answer for a canceled attempt without overwriting a newer launch's process record.
     * @param {String} id Seat id.
     * @returns {Object} Finite Start result; `canceled` distinguishes it from a stopped process.
     */
    canceledStart(id) {
        return {id, state: 'stopped', pid: null, canceled: true, reason: 'stop-requested'}
    }

    /**
     * @summary Why this Fleet refuses every Start right now, or `null` when it may start seats. `state` is `'booting'`
     * while the packaged runtime's verification or launch continuity's recovery runs, so Start opens by itself when
     * they finish, and `'refused'` for a gate that holds until something changes. `reason` is in the words the cockpit
     * shows on a closed Start. These are {@link start}'s fleet-wide gates in its order: the packaged runtime's
     * verification, launch continuity, runtime custody. A booting packaged Fleet answers its wire before verification
     * and recovery settle, so the roster says why Start stays closed until they do.
     * @returns {{state: 'booting'|'refused', reason: String}|null}
     */
    startGate() {
        const admission = this.getLaunchAdmission(), runtime = this.installedRuntime,
              refused   = reason => ({state: 'refused', reason: `the Fleet refuses Starts: ${reason}`});

        if (runtime?.failureReason) return refused(runtime.failureReason);
        if ((runtime?.verify && !runtime.verified) || ['pending-recovery', 'recovering'].includes(admission.continuityPhase)) {
            return {state: 'booting', reason: 'the Fleet is verifying its runtime: Start opens when it finishes'}
        }
        if (admission.continuityPhase !== 'ready') return refused(`launch continuity is ${admission.continuityPhase}`);
        if (admission.journalFailed) return refused('its runtime custody is frozen');
        return null
    }

    /**
     * @summary Start an agent's harness process. Idempotent while running (returns current status).
     * @param {String}  id          Registry agent id.
     * @param {Object} [opts={}]    Spawn options.
     * @param {String} [opts.cwd]   The child's working directory — the agent's provisioned repo
     *                              checkout. Omitted ⇒ the child inherits this process's cwd (the
     *                              unchanged legacy behavior). The Fleet Manager turnkey path
     *                              ({@link Neo.ai.services.fleet.startAgentProvisioned}) supplies the
     *                              `ensureAgentRepo`-derived `repoPath` here, so an FM-spawned harness
     *                              runs inside ITS repo rather than the Fleet Manager's own directory.
     * @param {String|null} [opts.resolvedCredential] Already-resolved GitHub repository credential.
     * @param {String|null} [opts.resolvedMcpCredential] Already-probed remote MC/KB plane credential.
     * @param {String|null} [opts.resolvedMcpEndpoint] The plane that credential was proven against;
     *     injected only with it.
     * @param {Object} [opts.resolvedMcpTarget] Retained `{planeId, dataRoot}` target, serialized only alongside
     *     the plane endpoint and credential. Omission supplies no inferred target.
     * @param {Object} [opts.remoteMcpCapability] Exact capability proof returned by
     *     {@link assertRemoteMcpCapability}; binds the curated launch to the same resolved binary
     *     snapshot instead of re-reading a mutable AiConfig path after preparation.
     * @param {Object} [opts.gitIdentity] `{name, email}` the seat commits as, injected as author and committer
     *     under the four reserved `GIT_AUTHOR_*` / `GIT_COMMITTER_*` slots.
     * @param {AbortSignal} [opts.startSignal] The pending managed attempt's lifecycle-owned Stop fence.
     * @param {Object} [opts.runtimeGeneration] The boot descriptor used by this prepared Start's MCP
     *     commands. Raw launches and adopted records have no inferred generation.
     * @param {Object[]} [opts.runtimePlan] The exact plan prepared for that runtime; its digest binds custody.
     * @param {Object} [opts.runtimeReferenceGuard] Transient generation-parent exclusion held through Start publication.
     * @param {Function} [opts.bindAntigravityProject] Trusted, curated Antigravity-only Start callback. When present,
     *     it runs after the app-bundle process is leased and before its reserved MCP generation activates; this
     *     callback path returns a Promise while every other harness keeps the synchronous status shape.
     * @param {Object} [opts.launchAdmission] `{generation, plan, owners}`: a reserved app-bundle seat's launch
     *     admission, its bound MCP plan, and `owners.pat` / `owners.plane`, the owners Start selected for the
     *     seat's credentials. The generation activates only after the seat is leased; Antigravity may first
     *     await its trusted project-binding callback. Credentials reach children only through those owners,
     *     never from the environment injected here; a failed Start revokes the exact generation.
     * @returns {Object|Promise<Object>} status (see {@link status}); the trusted Antigravity binding path and Codex Desktop helper re-proof are async.
     */
    start(id, opts = {}) {
        return this.getLaunchAdmission().requireAdmittedBinding && !opts.startSignal
            ? this.startRegistered(id, opts) : this.startSeat(id, opts);
    }

    /** @summary Registers a direct checkout Start so Stop also cancels it while waiting or retrying cleanup. @protected */
    async startRegistered(id, opts, expected = null) {
        const startSignal = this.beginStart(id);
        try {
            if (expected) await this.verifyStartBinding(id, {startSignal, expected});
            return await this.startSeat(id, {...opts, startSignal});
        } finally {
            this.finishStart(id, startSignal);
        }
    }

    /** @summary Resolves and spawns one Start after matching its proof to the lifecycle-owned attempt. @protected */
    startSeat(id, opts, bindingProof = null) {
        const bindAntigravityProject = opts.bindAntigravityProject ?? null;
        if (bindAntigravityProject !== null && typeof bindAntigravityProject !== 'function') {
            throw new Error('FleetLifecycleService.start: Antigravity project binding callback is invalid.')
        }

        if (opts.startSignal?.aborted) return this.canceledStart(id);
        if (this.installedRuntime?.failureReason) throw new Error(`Fleet Start refused: ${this.installedRuntime.failureReason}.`);
        if (this.installedRuntime?.verify && !this.installedRuntime.verified) {
            throw new Error('Fleet Start refused: running runtime generation is not verified.');
        }
        if (this.getLaunchAdmission().continuityPhase !== 'ready') throw new Error('Fleet Start refused: launch continuity is not ready.');
        if (this.isRunning(id)) {
            if (bindAntigravityProject) throw new Error('FleetLifecycleService.start: Antigravity project binding requires a new Start.');
            return this.status(id)
        }
        if (this.getLaunchAdmission().journalFailed) throw new Error('Fleet Start refused: runtime custody is frozen.');
        this.assertNoPendingRemoval(id);

        if (this.installedRuntime && !opts.runtimeGeneration) {
            throw new Error('Fleet Start refused: a packaged Start requires its prepared runtime.');
        }

        if (opts.runtimeGeneration && opts.runtimeGeneration !== this.installedRuntime?.generation) {
            throw new Error('FleetLifecycleService.start: prepared runtime does not match this Fleet boot.')
        }
        if (opts.runtimeGeneration && !this.getLaunchAdmission().journal) {
            throw new Error('Fleet Start refused: packaged runtime custody is not attached.');
        }
        if (opts.runtimeGeneration) {
            assertRuntimeGenerationReferences(opts.runtimeReferenceGuard, path.dirname(opts.runtimeGeneration.directory));
        }

        const priorRecord = this.processes.get(id);

        if (priorRecord?.cleanupObservationUnknown) {
            throw new Error(`FleetLifecycleService.start: cleanup is unverified for agent '${id}'. After confirming the harness and its helpers are stopped, move the invalid lease aside and restart Fleet.`);
        }
        if (priorRecord?.ownershipUnresolved) {
            throw new Error(`FleetLifecycleService.start: refusing to spawn agent '${id}' while its leased seat process is alive but cannot be identified.`);
        }

        if (priorRecord?.state === 'stopping') {
            throw new Error(`FleetLifecycleService.start: refusing to spawn agent '${id}' while Codex Desktop helper ownership is still being finalized.`);
        }

        if (priorRecord?.cleanupUnresolved) {
            if (!priorRecord.child && priorRecord.electronProfile) {
                priorRecord.crashpadExecutable ??= this.probeCrashpadExecutable(priorRecord.launchCommand);
            }

            if (priorRecord.child || !priorRecord.electronProfile || !priorRecord.crashpadExecutable) {
                const detail = priorRecord.failureReason ? ` (${priorRecord.failureReason})` : '';
                throw new Error(`FleetLifecycleService.start: refusing to spawn agent '${id}' while Codex Desktop helper ownership is unresolved after a lifecycle failure${detail}.`);
            }

            priorRecord.finalizePromise = null;

            return this.finalizeCodexDesktopHelpers(priorRecord).then(() => {
                if (priorRecord.cleanupUnresolved) {
                    const detail = priorRecord.failureReason ? ` (${priorRecord.failureReason})` : '';
                    throw new Error(`FleetLifecycleService.start: refusing to spawn agent '${id}' while Codex Desktop helper ownership is unresolved after a lifecycle failure${detail}.`);
                }

                return this.start(id, opts);
            });
        }

        // The RAW definition read (Brain-internal): the public getAgent projection deliberately
        // redacts metadata.launch, so the spawn path — the one consumer entitled to the launch
        // override — reads through the registry's definition surface instead.
        const agent = this.getRegistry().getDefinition(id);
        if (!agent) throw new Error(`FleetLifecycleService.start: unknown agent '${id}'.`);

        if (this.getLaunchAdmission().requireAdmittedBinding && !bindingProof) {
            return this.verifyStartBinding(id, {agent, startSignal: opts.startSignal}).then(proof => this.startSeat(id, opts, proof), error => {
                if (opts.startSignal?.aborted) return this.canceledStart(id);
                throw error;
            });
        }

        const resolvedMcpTarget = Object.hasOwn(opts, 'resolvedMcpTarget')
            ? normalizeExpectedPlaneTarget(opts.resolvedMcpTarget) : null;
        if (Object.hasOwn(opts, 'resolvedMcpTarget') && !resolvedMcpTarget) {
            throw new Error('FleetLifecycleService.start: invalid resolved MCP plane target.')
        }

        // A Start that brings no capability proof (no repository, or no remote MCP) launches an opted-in family's
        // selected generation all the same, and refuses with the family when it holds none.
        const generation = opts.remoteMcpCapability === undefined && !agent.metadata?.launch && this.selectedHarnessGeneration(agent.harnessType);

        if (generation) opts = {...opts, remoteMcpCapability: this.harnessGenerationLaunch(agent.harnessType, generation)};

        const resolvedProcessEnvironment = Object.hasOwn(opts, 'resolvedProcessEnvironment')
            ? this.validateResolvedProcessEnvironment(opts.resolvedProcessEnvironment)
            : this.snapshotAmbientProcessEnvironment();

        if (bindAntigravityProject) {
            const
                signal     = opts.startSignal,
                generation = opts.launchAdmission?.generation,
                admission  = this.getLaunchAdmission().statusOf?.(id);

            if (agent.harnessType !== 'antigravity' || agent.metadata?.launch ||
                !SURVIVING_HARNESS_TYPES.has(agent.harnessType)) {
                throw new Error('FleetLifecycleService.start: project binding is only available to curated Antigravity seats.')
            }
            if (!signal || typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function' ||
                typeof signal.removeEventListener !== 'function' || !this.pendingStarts.get(id)?.has(signal)) {
                throw new Error('FleetLifecycleService.start: Antigravity project binding requires its registered managed Start signal.')
            }
            if (typeof generation !== 'string' || !generation.trim() || !Array.isArray(opts.launchAdmission?.plan) ||
                admission?.state !== 'reserved' || admission.generation !== generation) {
                throw new Error('FleetLifecycleService.start: Antigravity project binding requires the matching reserved launch generation.')
            }
        }

        const agentIdentity = typeof agent.githubUsername === 'string'
            ? agent.githubUsername.trim().replace(/^@/, '')
            : '';

        if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/.test(agentIdentity)) {
            throw new Error(`FleetLifecycleService.start: agent '${id}' has no valid githubUsername identity.`)
        }

        const
            curatedOpenCode = agent.harnessType === 'opencode' && !agent.metadata?.launch,
            cwd             = curatedOpenCode
                ? this.resolveOpenCodeOwnerDirectory(opts.cwd, id)
                : opts.cwd,
            serverPassword  = curatedOpenCode ? generateLocalBearerToken() : undefined,
            launchOptions   = {...opts};

        delete launchOptions.bindAntigravityProject;
        delete launchOptions.resolvedProcessEnvironment;

        const launch                          = this.resolveLaunch(agent, {...launchOptions, cwd, serverPassword}),
              {command, args, env: launchEnv} = launch;

        if (bindAntigravityProject && !launch.instanceHome) {
            throw new Error('FleetLifecycleService.start: curated Antigravity has no isolated profile home for project binding.')
        }

        // Env-key contract guard (fail-fast): each reserved class occupies a DISTINCT child-env slot.
        // The PAT + Bridge-token keys are configurable, so a misconfiguration that collides two (e.g.
        // bridgeTokenEnvVar === credentialEnvVar) would write one credential then overwrite it with the
        // other — collapsing the distinct-credential-class boundary (the Bridge token lands in the PAT
        // slot), or occupying the NL-policy / agent-identity vars. Reject BEFORE injecting any
        // secret; never spawn under a broken env contract.
        const envKeys = [
            this.credentialEnvVar,
            REMOTE_MCP_CREDENTIAL_ENV_VAR,
            SEAT_PLANE_BASE_ENV_VAR,
            'NEO_SEAT_PLANE_TARGET',
            OPERATOR_PRESENCE_PATH_ENV_VAR,
            this.bridgeTokenEnvVar,
            TOOL_PROJECTION_MODE_ENV_VAR,
            AGENT_IDENTITY_ENV_VAR,
            ...GITLAB_SEAT_ENV,
            ...GIT_IDENTITY_ENV
        ];
        if (envKeys.some(key => !key) || new Set(envKeys).size !== envKeys.length) {
            throw new Error(`FleetLifecycleService.start: env-key contract violated — credentialEnvVar, the fixed remote-MCP credential, seat plane-base/target and operator-presence slots, bridgeTokenEnvVar, the NL-policy var, the agent-identity var, the GitLab seat slots and the Git identity slots must be non-empty and pairwise distinct (got ${JSON.stringify(envKeys)}).`);
        }

        // The launch env may not name a reserved slot: allowing it would either let registry-authored
        // data pre-load a secret / identity slot, or be silently clobbered by the reserved injections
        // below. Neither may happen silently — fail fast, naming the colliding key, BEFORE any secret
        // is minted or injected.
        for (const key of Object.keys(launchEnv)) {
            if (envKeys.includes(key)) {
                throw new Error(`FleetLifecycleService.start: launch env key '${key}' collides with a reserved env slot for agent '${id}' (reserved: ${JSON.stringify(envKeys)}).`);
            }
        }

        // The seat's own .env may add keys for its servers, never a reserved slot: `--env-file` never
        // overwrites, so such a line would only make the file disagree with what the seat runs on.
        let operatorKeys = [];

        try {
            operatorKeys = agent.seatHome ? readSeatEnvOperatorKeys(agent.seatHome) : []
        } catch (error) {
            if (error.code !== SEAT_ENV_NOT_REGULAR) throw error;

            throw new Error(`FleetLifecycleService.start: agent '${id}' cannot start: ${error.message}`)
        }

        const shadowed = operatorKeys.find(key => envKeys.includes(key) || key === 'GITHUB_TOKEN');

        if (shadowed) {
            throw new Error(`FleetLifecycleService.start: the seat's .env sets '${shadowed}', a slot the Fleet fills itself; remove it from the file before starting agent '${id}'.`);
        }

        // Child env: the MINIMAL allowlisted base — never a full parent-env copy. An instance must
        // not silently inherit the parent's `GH_TOKEN` or provider secrets; only benign
        // process-runtime vars cross the boundary (see AMBIENT_ENV_ALLOWLIST). The launch env (the
        // isolation home var, plus any Brain-set compat extras) merges BEFORE the reserved
        // injections so the reserved keys always win, then the agent's own PAT lands under
        // credentialEnvVar; an agent without one is refused below, before the spawn.
        const env = {...resolvedProcessEnvironment};
        for (const [key, value] of Object.entries(launchEnv)) {
            env[key] = value;
        }

        if (!agent.metadata?.launch) {
            const resident = Object.hasOwn(opts, 'resolvedResidentMcpEnv')
                ? opts.resolvedResidentMcpEnv : this.resolveResidentMcpEnvironment(agent);
            for (const values of Object.values(resident)) {
                for (const [key, value] of Object.entries(values)) {
                    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || envKeys.includes(key) ||
                        ['GH_TOKEN', 'GITHUB_TOKEN'].includes(key) || typeof value !== 'string') {
                        throw new Error('FleetLifecycleService.start: invalid or reserved resident MCP environment slot.')
                    }
                    if (Object.hasOwn(env, key) && env[key] !== value) {
                        throw new Error(`FleetLifecycleService.start: conflicting resident MCP environment slot '${key}'.`)
                    }
                    env[key] = value
                }
            }
        }

        // Executable preflight (fail-closed, BEFORE any secret is resolved or minted): the command
        // must resolve to an executable file exactly the way the spawn will resolve it — child cwd
        // for path-shaped/relative forms, the child's PATH for bare forms, executable permission
        // required (existence alone lets a mode-0644 candidate publish a running status, then flip
        // to failed on the child's asynchronous permission error — a transient false-running state
        // no supervisor may emit).
        const resolvedCommand = this.resolveExecutable(command, env.PATH, cwd);
        if (!resolvedCommand) {
            throw new Error(`FleetLifecycleService.start: harness binary '${command}' not found or not executable for agent '${id}' (path-shaped commands resolve against the child cwd; bare commands against the child's PATH; executable permission required). Pin the AiConfig fleet.harnessBinaries leaf or the harnessBinaryPaths field to a real executable.`);
        }

        let
            authCommand            = launch.instanceHome && HARNESS_AUTH_MARKERS[agent.harnessType] ? resolvedCommand : null,
            codexDesktopCapability = null;

        if (agent.harnessType === 'codex-desktop' && launch.instanceHome) {
            // the CLI the capability proof bound, so a pinned generation's app and CLI stay one build
            const configuredAuthCommand = opts.remoteMcpCapability?.binaryPath ?? this.getHarnessBinaryPath('codex');

            authCommand = configuredAuthCommand && this.resolveExecutable(configuredAuthCommand, env.PATH, opts.cwd);

            if (!authCommand) {
                const reason = 'bundled Codex CLI auth command is unavailable';
                this.publishUnavailable({id, launch, resolvedCommand, cwd, reason});
                throw new Error(`FleetLifecycleService.start: codex-desktop is unavailable for agent '${id}' — ${reason}.`);
            }

            try {
                codexDesktopCapability = this.getCodexDesktopCapabilityProbe()({binaryPath: resolvedCommand});
            } catch {
                codexDesktopCapability = {available: false, reason: 'installed-bundle capability probe failed'};
            }

            if (!codexDesktopCapability?.available || !path.isAbsolute(codexDesktopCapability.crashpadExecutable || '')) {
                const reason = codexDesktopCapability?.reason || 'exact packaged Crashpad helper proof is missing';
                this.publishUnavailable({id, launch, resolvedCommand, authCommand, cwd, reason});
                throw new Error(`FleetLifecycleService.start: codex-desktop is unavailable for agent '${id}' — ${reason}.`);
            }
        }

        // The provisioned start resolves the PAT once, BEFORE any checkout or config mutation, then
        // hands that exact value through here. Own-property semantics are load-bearing: an explicit
        // `null` is a resolved negative result and must not trigger a second registry read that
        // could observe a different credential.
        const pat = Object.hasOwn(opts, 'resolvedCredential')
            ? opts.resolvedCredential
            : this.getRegistry().resolveCredential(id);

        // Every agent holds its forge's PAT: without one a GitHub seat's `gh` falls back to the machine's
        // keyring account, someone else's identity. Every spawn passes here, restarts included, and a
        // blank value stored before the requirement is no PAT either.
        if (typeof pat !== 'string' || pat.trim() === '') {
            throw new Error(`FleetLifecycleService.start: agent '${id}' has no ${agent.forge === 'gitlab' ? 'GitLab' : 'GitHub'} PAT stored; store one before starting it.`)
        }

        // The PAT goes where its forge's workflow server reads it: a GitHub PAT under credentialEnvVar, a
        // GitLab PAT beside its own instance and the working project — never under GH_TOKEN.
        if (agent.forge === 'gitlab') {
            const project = gitlabProjectOf(agent);

            env.NEO_GITLAB_PAT  = pat;
            env.NEO_GITLAB_HOST = agent.forgeHost;
            if (project) env.NEO_GITLAB_PROJECT = project;
        } else {
            env[this.credentialEnvVar] = pat;
        }

        // Remote plane bearer: a second provider credential resolved + authenticated by
        // startAgentProvisioned through FleetTenantService. It has NO implicit fallback to the
        // repository PAT: provider equality is a deployment fact, never a Fleet assumption. The plane it
        // was proven against rides with it, so the seat's hooks reach that plane as the seat.
        const remoteMcpCredential = Object.hasOwn(opts, 'resolvedMcpCredential')
            ? opts.resolvedMcpCredential
            : null;
        if (remoteMcpCredential != null) {
            env[REMOTE_MCP_CREDENTIAL_ENV_VAR] = remoteMcpCredential;
            if (opts.resolvedMcpEndpoint) {
                env[SEAT_PLANE_BASE_ENV_VAR] = opts.resolvedMcpEndpoint;
                if (resolvedMcpTarget) env.NEO_SEAT_PLANE_TARGET = JSON.stringify(resolvedMcpTarget)
            }
        }

        // The Fleet's host record of the operator's presence: the seat's Stop hook reads it with one local file
        // read. The path, never its content, so a seat always reads the Fleet's current record.
        env[OPERATOR_PRESENCE_PATH_ENV_VAR] = operatorPresenceRecordPath();

        // Bridge token: a credential class DISTINCT from the PAT. Mint one + inject it under
        // bridgeTokenEnvVar (never credentialEnvVar). The raw token enters the child env only — the
        // tracked process record never carries it (mirrors the PAT secret posture); the Bridge
        // handshake verifies it and fails closed on absence/mismatch.
        const bridgeToken = opts.runtimeGeneration
            ? this.getRegistry().mintBridgeToken(id, {withAuthority: true})
            : this.getRegistry().mintBridgeToken(id);
        if (opts.runtimeGeneration && !isBridgeSigningAuthority(bridgeToken.authority)) {
            throw new Error('FleetLifecycleService.start: original Bridge signing authority was not captured.');
        }
        // An admitted seat's owner redeems a token per launch, so a copy here would be the env's one credential that
        // stops working an hour after Start. The mint stays: its signing authority is what that owner renews with.
        if (!admissionOwnsBridgeToken(opts.runtimeGeneration, opts.launchAdmission)) env[this.bridgeTokenEnvVar] = bridgeToken.token;

        // Agent identity: every FM-spawned harness carries the definition's canonical GitHub login
        // under the FIXED NEO_AGENT_IDENTITY var (a cross-process contract — the MCP identity
        // resolution chain reads this exact name). The Fleet id remains the instance/process/home
        // key and cannot impersonate a distinct provider identity. It is a reserved slot: launch.env
        // can never pre-load it (guard above).
        env[AGENT_IDENTITY_ENV_VAR] = agentIdentity;

        // The seat's Git identity, resolved and verified by the provisioned start: its commits name the seat
        // as author and committer, whatever Git config the host holds.
        if (opts.gitIdentity) Object.assign(env, gitIdentityEnv(opts.gitIdentity));

        // The child's working directory: the agent's provisioned repo checkout when the caller supplies
        // it (the Fleet Manager turnkey path via startAgentProvisioned). Omitted ⇒ inherit this process's
        // cwd — but an FM-spawned harness is meant to operate on ITS repo, not the Fleet Manager's dir.
        //
        // stdio topology is the LIVENESS contract: stdin MUST be a held-open pipe — both supported
        // harness CLIs treat ignored/EOF'd stdin as session-end and exit immediately (probed on the
        // exact binaries; see the class summary). Fleet-managed OpenCode is the one stdout consumer:
        // its listening banner carries the OS-assigned port needed by the owner-session bootstrap.
        // Every other family retains stdout=ignore; stderr is drained byte-counted below. A surviving
        // (app-bundle) seat is the exception: its own group and no pipe, so it outlives this server.
        const
            survivesFleetExit = Boolean(launch.instanceHome) && SURVIVING_HARNESS_TYPES.has(agent.harnessType),
            spawnOptions      = survivesFleetExit
                ? {detached: true, stdio: 'ignore', env: spawnEnvForLaunchAdmission(env, opts.launchAdmission, this.bridgeTokenEnvVar)}
                : {stdio: ['pipe', curatedOpenCode ? 'pipe' : 'ignore', 'pipe'], env: spawnEnvForLaunchAdmission(env, opts.launchAdmission, this.bridgeTokenEnvVar)};

        if (cwd != null) spawnOptions.cwd = cwd;

        let openCodeWakeRoute = null;

        if (curatedOpenCode) {
            const
                hookPath     = path.join(launch.instanceHome, 'write-wake-envelope.mjs'),
                envelopePath = path.join(launch.instanceHome, 'opencode', 'wake-envelope.json');

            if (!fs.existsSync(hookPath) || !fs.statSync(hookPath).isFile()) {
                throw new Error(`FleetLifecycleService.start: Fleet-managed OpenCode agent '${id}' is missing its generated wake hook at '${hookPath}'. Prepare the managed workspace before launch.`);
            }

            // A stopped server can never own a live route. Remove its exact prior envelope BEFORE
            // spawn so a failed new bootstrap cannot leave the daemon targeting stale coordinates.
            fs.rmSync(envelopePath, {force: true});

            openCodeWakeRoute = {
                state    : 'starting',
                reason   : null,
                port     : null,
                sessionId: null,
                projectId: null,
                directory: cwd,
                envelopePath,
                hookPath
            };
        }

        if (agent.harnessType === 'claude-desktop' && launch.instanceHome) {
            if (opts.startSignal?.aborted) return this.canceledStart(id);
            const preset = convergeSeatSessionPreset({instanceHome: launch.instanceHome, cwd});
            if (preset.status !== 'unchanged') {
                console.info(`[FleetLifecycleService] seat '${id}' session preset ${preset.status} for '${preset.cwd}'.`);
            }
        }

        if (bindingProof) {
            if (this.pendingStarts.get(id)?.get(opts.startSignal)?.verifiedBinding !== bindingProof) throw admittedBindingError('changed');
            this.assertStartBindingCurrent(id, bindingProof);
        }

        let child;
        try {
            const spawn = this.getSpawnFn();

            if (opts.startSignal?.aborted) return this.canceledStart(id);
            child = spawn(resolvedCommand, args, spawnOptions);
        } catch (error) {
            // the record names why, as every other `failed` record does: a cockpit prints `failureReason`, never `error`
            const words = failureWords(error, `the seat process of agent '${id}' could not be spawned`);

            this.processes.set(id, {id, cwd: cwd ?? null, state: 'failed', pid: null, startedAt: null, exitCode: null, exitedAt: new Date().toISOString(), error: error.message,
                failureReason: words ? `the seat process could not be spawned: ${words}` : 'the seat process could not be spawned; the Fleet log names the cause'});
            throw error;
        }

        const record = {
            id, child,
            bindingIncarnation: agent.bindingIncarnation ?? null,
            bridgeAuthority   : opts.runtimeGeneration ? structuredClone(bridgeToken.authority) : null,
            cwd               : cwd ?? null,
            pid               : child.pid ?? null,
            state             : 'running',
            startedAt         : new Date().toISOString(),
            exitCode          : null,
            signal            : null,
            exitedAt          : null,
            stderrBytes       : 0,
            // Curated-launch observability: the family + isolated home let `status` compute the live
            // per-home `authRequired` heuristic; null for raw-launch agents (unknown layout).
            harnessType             : launch.instanceHome ? agent.harnessType : null,
            instanceHome            : launch.instanceHome ?? null,
            authHome                : launch.authHome ?? (HARNESS_AUTH_MARKERS[agent.harnessType] ? launch.instanceHome : null),
            authCommand,
            electronProfile         : launch.electronProfile ?? null,
            crashpadExecutable      : codexDesktopCapability?.crashpadExecutable ?? null,
            launchCommand           : launch.instanceHome ? resolvedCommand : null,
            binaryVersion           : null,
            failureReason           : null,
            cleanupUnresolved       : false,
            finalizePromise         : null,
            wakeRoute               : openCodeWakeRoute,
            openCodeBootstrapStarted: false,
            openCodeBootstrapTimer  : null,
            // Seat survival: set by writeSeatLease for a leased seat; a later server's adopted record
            // carries `adopted: true` instead of a child handle.
            adopted     : false,
            pidStartedAt: null,
            // what proves later that the leased pid still runs this seat ({@link probeSeat})
            launchInterpreter  : survivesFleetExit ? readShebangLine(resolvedCommand) : null,
            profileArg         : survivesFleetExit ? args.find(arg => arg.startsWith('--user-data-dir=')) ?? null : null,
            admissionGeneration: null,
            runtimeGeneration  : opts.runtimeGeneration ?? null,
            // the admitted vendor build this Start launched; a running seat keeps it until its next Start
            harnessGeneration: opts.remoteMcpCapability?.harnessGeneration ?? null,
            stopRequested    : false,
            exitReason       : null
        };
        this.processes.set(id, record);

        // Best-effort version surface (the pin/verify half of the executable preflight): capture
        // the template-owned version-probe argv async onto the record — the status read surfaces
        // what actually runs, so an app-bundle alpha channel that self-updated is VISIBLE, not
        // silently different. The argv is per-family template data: arg-isolated families carry
        // their `--user-data-dir` flag so the probe subprocess can never land inside another
        // profile's single-instance scope, and a family whose binary cannot answer a version ask
        // without booting the whole app derives `null` — the probe is SKIPPED and `binaryVersion`
        // stays honestly null (see deriveHarnessLaunchSpec). Raw launches keep the legacy bare
        // `--version`. Failure is non-fatal (version stays null); the probe never blocks the spawn
        // path. The probe runs under the SAME minimal env as the supervised child: every subprocess
        // this service creates shares one secret boundary — an auxiliary execFile inheriting the
        // full parent env would hand ambient provider secrets to the probed binary.
        const versionProbeArgs = launch.versionProbeArgs === undefined ? ['--version'] : launch.versionProbeArgs;

        if (versionProbeArgs) {
            try {
                this.getExecFileFn()(resolvedCommand, versionProbeArgs, {timeout: 3000, env}, (error, stdout) => {
                    if (!error && stdout) record.binaryVersion = String(stdout).trim().split('\n')[0].slice(0, 80);
                });
            } catch (ignored) {}
        }

        // Drain stderr so a noisy harness can't block on a full pipe buffer. Retain only a byte
        // COUNT, never the content: the child's stderr is untrusted and may echo the injected PAT,
        // and a status read must never surface a secret (we cannot enforce "the child won't log it").
        child.stderr?.on?.('data', chunk => {
            record.stderrBytes += chunk.length;
        });

        child.on?.('exit', (code, signal) => this.finalizeExitedProcess(record, {code, signal}));
        child.on?.('error', error => {
            if (record.wakeRoute) {
                clearTimeout(record.openCodeBootstrapTimer);
                record.openCodeBootstrapTimer = null;
                try { fs.rmSync(record.wakeRoute.envelopePath, {force: true}); } catch {}
                record.wakeRoute.state     = 'degraded';
                record.wakeRoute.reason    = 'OpenCode process failed; wake route unavailable';
                record.wakeRoute.port      = null;
                record.wakeRoute.sessionId = null;
                record.wakeRoute.projectId = null;
            }
            record.state         = 'failed';
            record.error         = error.message;
            record.failureReason = 'tracked harness process emitted an error';
            record.exitedAt      = new Date().toISOString();

            this.revokeProcessAdmission(record);

            if (record.electronProfile && record.pid != null) {
                // A successfully spawned Desktop main can emit `error` without proving process exit.
                // Keep the child handle + block replacement until stop drives the main to `exit` and
                // the profile finalizer proves zero helpers. Pre-spawn errors have no pid/profile
                // ownership and retain the legacy retryable failure path below.
                record.cleanupUnresolved = true;
            } else {
                record.child = null;
            }
            this.persistRuntimeState(record);
        });

        if (opts.startSignal?.aborted) {
            opts.launchAdmission && this.getLaunchAdmission().revoke(id, LAUNCH_ADMISSION_REASONS.STOP_REQUESTED, {generation: opts.launchAdmission.generation});
            void this.stop(id, {cancelPending: false});
            return this.canceledStart(id)
        }

        if (openCodeWakeRoute) this.observeOpenCodeWakeBootstrap(record, {env});

        // A survivor no later server could re-adopt is not a launch: while this server still holds
        // its handle, it is stopped through the ordinary Stop, and the start fails with the reason.
        if (survivesFleetExit) {
            child.unref?.();

            const leaseFailure = this.writeSeatLease(record);

            if (leaseFailure) {
                record.failureReason = `the seat could not be leased (${leaseFailure}), so it was stopped`;
                opts.launchAdmission && this.getLaunchAdmission().revoke(id, LAUNCH_ADMISSION_REASONS.LEASE_FAILED, {generation: opts.launchAdmission.generation});
                void this.stop(id, {cancelPending: false});
                throw new Error(`FleetLifecycleService.start: ${record.failureReason} — agent '${id}'.`)
            }

            // The window returns to where the operator left it once the harness has one. The harness's
            // own restoration stays the first word: a window already at the recorded frame is kept.
            record.windowRestore = this.restoreSeatWindow(record);
        }

        try {
            const slots = this.launchAdmissionOwners({agent, record, launchAdmission: opts.launchAdmission});
            if (survivesFleetExit && opts.launchAdmission) record.admissionGeneration = opts.launchAdmission.generation;
            if (record.runtimeGeneration) {
                record.pidStartedAt ??= this.getProcessInspectFn()(record.pid)?.startedAt ?? null;
                record.runtimeStart = createSeatRuntimeRecord({record, identity: agentIdentity,
                    plan   : opts.runtimePlan, env, owners: slots,
                    profile: opts.launchAdmission?.profile ?? null, leaseRequired: survivesFleetExit});
                this.getLaunchAdmission().persistAdmission();
            }

            // Activation follows durable Start publication and any trusted project-binding callback.
            if (survivesFleetExit && opts.launchAdmission) {
                if (bindAntigravityProject) {
                    return this.finishAntigravityStart({id, agent, record, env, opts, callback: bindAntigravityProject});
                }
                const activation = this.activateLaunchAdmission({id, agent, record, env, launchAdmission: opts.launchAdmission});
                if (activation instanceof Promise) {
                    return activation.then(
                        () => opts.startSignal?.aborted ? this.canceledStart(id) : this.status(id),
                        error => this.failLaunchCommit(record, error)
                    );
                }
            }
        } catch (error) {
            this.failLaunchCommit(record, error);
        }

        return this.status(id);
    }

    /** @summary Stops only the process tracked by the failed Start, even after an asynchronous activation. @private */
    failLaunchCommit(record, error) {
        if (this.processes.get(record.id) === record && !record.stopRequested) {
            record.failureReason = 'the original Start could not be committed; the new seat is being stopped';
            void this.stop(record.id, {cancelPending: false});
        }
        throw error;
    }

    /** @summary Binds the same original credential owners for durable Start capture and later activation. */
    launchAdmissionOwners({agent, record, launchAdmission}) {
        const
            owners = launchAdmission?.owners ?? {},
            slots  = {
                [agent.forge === 'gitlab' ? 'NEO_GITLAB_PAT' : this.credentialEnvVar]: owners.pat,
                [REMOTE_MCP_CREDENTIAL_ENV_VAR]                                      : owners.plane
            };
        if (admissionOwnsBridgeToken(record.runtimeGeneration, launchAdmission)) {
            slots[this.bridgeTokenEnvVar] = createBridgeTokenOwner({registry: this.getRegistry(), agent, authority: record.bridgeAuthority});
        }
        return slots;
    }

    /** @summary Activate a reserved generation only after its surviving process has passed Start gates. */
    activateLaunchAdmission({id, agent, record, env, launchAdmission}) {
        if (!launchAdmission) return;
        const slots = this.launchAdmissionOwners({agent, record, launchAdmission});
        record.admissionGeneration = launchAdmission.generation;
        return this.getLaunchAdmission().activate({
            generation    : launchAdmission.generation,
            agentId       : id,
            plan          : launchAdmission.plan,
            env           : Object.fromEntries(Object.entries(env).filter(([name]) => !Object.hasOwn(slots, name))),
            owners        : Object.fromEntries(Object.entries(slots).filter(([, owner]) => owner)),
            residentInputs: launchAdmission.residentInputs ?? {},
            probe         : () => this.probeSeat(record)
        })
    }

    /**
     * @summary Finish a curated Antigravity Start only after its trusted project binding succeeds.
     * The reservation remains reserved across the await. Failure or Stop revokes that exact generation
     * before ordinary process cleanup; successful activation requires the same tracked live PID/birth.
     * A bound Start proves the harness generation it ran. A refused binding, never a Stop, leaves one Fleet
     * log line naming the seat, the refusal code and the harness generation it ran, and its error carries
     * `harnessBindingRefusal` for {@link harnessBindingRetry}.
     * @param {Object} options
     * @returns {Promise<Object>} Running status after binding, or a finite canceled Start result.
     * @private
     */
    async finishAntigravityStart({id, agent, record, env, opts, callback}) {
        const
            launchAdmission = opts.launchAdmission,
            generation      = launchAdmission.generation,
            signal          = opts.startSignal,
            descriptor      = Object.freeze({
                id,
                pid         : record.pid,
                pidStartedAt: record.pidStartedAt,
                instanceHome: record.instanceHome,
                cwd         : record.cwd,
                signal
            });
        let failureReason = null, failureCause = null;

        try {
            if (signal.aborted) {
                failureReason = LAUNCH_ADMISSION_REASONS.STOP_REQUESTED
            } else {
                await callback(descriptor);

                if (!signal.aborted && record.runtimeStart) {
                    await recoverLaunchProfileGrants({managedRoot: fs.realpathSync(this.getInstanceRoot()),
                        instanceHome: record.instanceHome, workspaceRoot: record.cwd, binding: record.runtimeStart.profile});
                }

                if (signal.aborted) {
                    failureReason = LAUNCH_ADMISSION_REASONS.STOP_REQUESTED
                } else if (this.processes.get(id) !== record || record.pid !== descriptor.pid ||
                    record.pidStartedAt !== descriptor.pidStartedAt) {
                    failureReason = LAUNCH_ADMISSION_REASONS.START_FAILED
                } else {
                    const live = this.probeSeat(record);

                    if (live !== 'live') {
                        failureReason = live === 'gone' ? LAUNCH_ADMISSION_REASONS.PROCESS_EXITED : LAUNCH_ADMISSION_REASONS.START_FAILED
                    } else if (record.state !== 'running') {
                        failureReason = LAUNCH_ADMISSION_REASONS.START_FAILED
                    } else {
                        const reservation = this.getLaunchAdmission().statusOf(id);

                        if (reservation?.state !== 'reserved' || reservation.generation !== generation) {
                            failureReason = LAUNCH_ADMISSION_REASONS.PLAN_CHANGED
                        } else {
                            await this.activateLaunchAdmission({id, agent, record, env, launchAdmission});
                            await this.markHarnessGenerationProven(opts.remoteMcpCapability?.harnessGeneration);
                            return this.status(id)
                        }
                    }
                }
            }
        } catch (error) {
            failureCause = error;
            failureReason = signal.aborted ? LAUNCH_ADMISSION_REASONS.STOP_REQUESTED : LAUNCH_ADMISSION_REASONS.START_FAILED
        }

        failureReason ??= LAUNCH_ADMISSION_REASONS.START_FAILED;
        let revokeFailed = false;

        try {
            this.getLaunchAdmission().revoke(id, failureReason, {generation})
        } catch (error) {
            failureCause ??= error;
            revokeFailed = true
        }

        let stopResult = null, cleanupUnresolved = false, cleanupFailed = false;

        if (this.processes.get(id) === record && record.state !== 'stopped') {
            const ownership = this.probeSeat(record);

            if (ownership === 'gone') {
                // `gone` includes a PID now owned by a process born later. Finalize our record and
                // lease without delivering a signal to that unrelated process.
                try {
                    await this.finalizeExitedProcess(record, {code: null, signal: null})
                } catch (error) {
                    failureCause ??= error;
                    cleanupFailed = true
                }
            } else if (ownership === 'unknown') {
                // An answering but unidentifiable PID is not safe to signal or call stopped. Hold
                // this exact record so a later Start cannot replace it while ownership is unclear.
                this.holdUnidentifiedSeat(record);
                cleanupUnresolved = true
            } else {
                try {
                    stopResult = await this.stop(id, {cancelPending: false})
                } catch (error) {
                    failureCause ??= error;
                    cleanupFailed = true;
                    // The refusal below is intentionally bounded; the raw cleanup error is not a UI/status value.
                }
            }
        } else if (record.finalizePromise) {
            try { await record.finalizePromise } catch (error) {
                failureCause ??= error
                cleanupFailed = true
            }
        }

        if (record.ownershipUnresolved) {
            cleanupUnresolved = true
        } else if (record.state === 'stopped') {
            cleanupUnresolved = Boolean(record.cleanupUnresolved || stopResult?.cleanupUnresolved)
        } else {
            const originalSeat = this.probeSeat(record);
            cleanupUnresolved = originalSeat !== 'gone' || Boolean(record.cleanupUnresolved || stopResult?.cleanupUnresolved);
            if (originalSeat === 'live') failureCause ??= new Error('the original Antigravity process is still live after its lifecycle record changed')
        }

        cleanupUnresolved ||= revokeFailed || cleanupFailed;

        if (!signal.aborted) {
            // the Start answers the cockpit with a fixed refusal, so this line is the only record of which step refused
            const
                generation = opts.remoteMcpCapability?.harnessGeneration,
                code       = typeof failureCause?.code === 'string' && /^[\w-]{1,64}$/.test(failureCause.code) ? failureCause.code : failureReason;

            console.warn(`[FleetLifecycleService] seat '${id}' Antigravity binding refused (${code})` +
                (generation ? ` on generation ${generation.shortVersion} (${String(generation.generationId).slice(0, 12)})` : '') +
                (cleanupUnresolved ? '; its cleanup is unresolved.' : '; the seat was stopped.'))
        }

        if (cleanupUnresolved) {
            const error = new Error(`FleetLifecycleService.start: Antigravity project binding failed; cleanup for agent '${id}' is unresolved.`,
                failureCause ? {cause: failureCause} : undefined);
            error.code = 'ANTIGRAVITY_BINDING_FAILED';
            throw error
        }

        if (signal.aborted) return this.canceledStart(id);

        const
            error             = new Error('FleetLifecycleService.start: Antigravity project binding failed; the seat was stopped before admission activation.',
                failureCause ? {cause: failureCause} : undefined),
            harnessGeneration = opts.remoteMcpCapability?.harnessGeneration;

        error.code = 'ANTIGRAVITY_BINDING_FAILED';

        // only the binding's own refusal can count against the build; a later step's failure says nothing about it
        if (failureCause instanceof AntigravityProjectBindingRefusal && harnessGeneration) {
            error.harnessBindingRefusal = {family: harnessGeneration.family, generationId: harnessGeneration.generationId, code: failureCause.code}
        }

        throw error
    }

    /** @summary A pending removal fences every new Start, including service paths without a plane relay. */
    assertNoPendingRemoval(id) {
        if (this.getRegistry().getPendingRemovals?.().some(removal => removal.seatId === id)) {
            throw admittedBindingError('pending');
        }
    }

    /**
     * @summary Stop the exact registered incarnation for one pending removal. Keep the original process
     * observation bound to the completion while the caller proves and retains its publication subject.
     * @param {Object} removal Registry-owned pending removal.
     * @returns {Promise<{result: Readonly<Object>, assertCurrent: Function}>} A completed, locally verified Stop.
     */
    async stopForRemoval(removal) {
        const {seatId, incarnation, removalId} = removal,
              registry                         = this.getRegistry(),
              refusal                          = () => new Error(`FleetManager.removeAgent: cleanup failed for agent '${seatId}'; refusing to deregister without the exact completed Stop.`),
              assertPending                    = () => {
                  const current = registry.getDefinition(seatId);
                  if (current?.bindingIncarnation !== incarnation || !registry.getPendingRemovals().some(row =>
                      row.seatId === seatId && row.incarnation === incarnation && row.removalId === removalId)) throw refusal();
              };

        assertPending();
        this.adoptLeasedSeats();
        const record = this.processes.get(seatId);
        this.refreshInvalidSeatLease(record);
        if (record?.cleanupObservationUnknown ||
            (record?.bindingIncarnation && record.bindingIncarnation !== incarnation) ||
            (record?.state === 'running' && record.bindingIncarnation !== incarnation)) throw refusal();

        const stopped = await this.stop(seatId);
        if (stopped.id !== seatId || stopped.state !== 'stopped' || stopped.cleanupUnresolved) throw refusal();

        const assertCurrent = () => {
            assertPending();
            const current = this.processes.get(seatId);
            if (current !== record || current && (current.state !== 'stopped' || current.child ||
                current.ownershipUnresolved || current.cleanupUnresolved || current.cleanupObservationUnknown)) throw refusal();
        };
        assertCurrent();

        return {
            assertCurrent,
            result: Object.freeze({seatId, incarnation, removalId, outcome: 'removed', completedAt: Date.now(), cleanupUnresolved: false})
        };
    }

    /**
     * @summary Cancel pending Starts immediately, then gracefully stop an existing process:
     * `SIGTERM`, then `SIGKILL` after `sigkillTimeoutMs`.
     * @param {String} id
     * @param {Object} [options]
     * @param {Boolean} [options.cancelPending=true] Internal cleanup stops the tracked process
     *     without issuing another Stop intent against pending Starts or a newer admission.
     * @returns {Promise<Object>} `{success, id, state, cleanupUnresolved}`; the final field is true
     * only when exact-profile Codex Desktop helper ownership remains unresolved. With no process,
     * `canceledStarts` counts newly canceled attempts; a repeated Stop does not count them again.
     */
    stop(id, {cancelPending = true} = {}) {
        let canceledStarts = 0;

        for (const {stop: controller} of cancelPending ? this.pendingStarts.get(id)?.values() ?? [] : []) {
            if (!controller.signal.aborted) {
                controller.abort(LAUNCH_ADMISSION_REASONS.STOP_REQUESTED);
                canceledStarts++
            }
        }

        this.adoptLeasedSeats();

        // Stop intent ends the seat's launch admission before any signal, and a Stop that fails keeps it ended.
        if (cancelPending) this.getLaunchAdmission().revoke(id, LAUNCH_ADMISSION_REASONS.STOP_REQUESTED);

        const record = this.processes.get(id);

        this.refreshAdoptedSeat(record);

        if (record && (record.state === 'running' || record.state === 'stopping' || record.cleanupUnresolved)) {
            record.stopRequested = true;
            record.exitReason    = null
        }

        // A helper proof the bundle could not give at adoption is asked for again on each retry.
        if (record?.cleanupUnresolved && !record.child && record.electronProfile) {
            record.crashpadExecutable ??= this.probeCrashpadExecutable(record.launchCommand)
        }

        if (record?.state === 'stopping' && record.finalizePromise) {
            return record.finalizePromise.then(() => ({
                success          : record.state === 'stopped',
                id,
                state            : record.state,
                cleanupUnresolved: Boolean(record.cleanupUnresolved)
            }));
        }

        if (record?.cleanupUnresolved && !record.child && record.electronProfile && record.crashpadExecutable) {
            record.finalizePromise = null;

            return this.finalizeCodexDesktopHelpers(record).then(() => ({
                success          : record.state === 'stopped',
                id,
                state            : record.state,
                cleanupUnresolved: Boolean(record.cleanupUnresolved)
            }));
        }

        if (record?.adopted && !record.child && record.state === 'running') {
            record.adoptedStop ??= this.stopAdoptedSeat(record).finally(() => {
                record.adoptedStop = null
            });

            return record.adoptedStop
        }

        if (!record || !record.child || (record.state !== 'running' && !record.cleanupUnresolved)) {
            return Promise.resolve({success: canceledStarts > 0, id, state: record?.state ?? 'stopped', cleanupUnresolved: Boolean(record?.cleanupUnresolved || record?.cleanupObservationUnknown || record?.ownershipUnresolved), ...(canceledStarts ? {canceledStarts} : {})});
        }

        const child = record.child;

        const signalStop = () => new Promise(resolve => {
            let settled = false;

            const finish = async () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);

                // The tracked main's exit is only phase 1 for Codex Desktop. Its profile-owned
                // Crashpad helpers re-parent to PID 1 on current builds, so stop does not resolve
                // until the exact-profile finalizer proves zero residuals (or fails closed).
                await record.finalizePromise;

                resolve({success: record.state === 'stopped', id, state: record.state, cleanupUnresolved: Boolean(record.cleanupUnresolved)});
            };

            const timer = setTimeout(() => {
                try { child.kill?.('SIGKILL'); } catch (e) {}
            }, this.sigkillTimeoutMs);
            timer.unref?.();

            child.once?.('exit', () => { void finish() });
            child.once?.('error', () => { void finish() });

            try {
                child.kill?.('SIGTERM');
            } catch (e) {
                void finish();
            }
        });

        // The window rectangle is read while the window still exists: before the signal, never after. An
        // internal cleanup stop (a failed lease or Start) keeps no window, and a seat without one signals at once.
        return cancelPending && this.keepsWindowRect(record) && record.pid != null
            ? this.captureSeatWindow(record).then(signalStop)
            : signalStop()
    }

    /**
     * Stop (settling the pending stop) then start, **re-using the spawn `cwd`** the agent was started with
     * (read from the persisted process record) — so a provisioned agent restarts inside its own checkout,
     * not this process's directory, and its checkout-path-keyed auto-memory does not fork. `restart` of a
     * non-running agent is just `start` (at the recorded `cwd` when one exists).
     * Packaged seats use FleetManager's prepared restart, never this checkout-only compatibility path.
     * @param {String} id
     * @returns {Promise<Object>} status
     */
    async restart(id) {
        if (this.installedRuntime) throw new Error('Fleet restart refused: a packaged seat requires a prepared managed restart.');
        const guarded  = this.getLaunchAdmission().requireAdmittedBinding;
        const binding  = guarded ? await this.verifyStartBinding(id) : null;
        const priorCwd = this.processes.get(id)?.cwd ?? null;
        const stopped  = await this.stop(id);

        if (stopped.cleanupUnresolved || (guarded && stopped.state !== 'stopped')) {
            throw new Error(`FleetLifecycleService.restart: cleanup failed for agent '${id}'; refusing to spawn a replacement over ambiguous residual processes.`);
        }

        const opts = priorCwd != null ? {cwd: priorCwd} : {};
        return binding ? this.startRegistered(id, opts, binding) : this.start(id, opts);
    }

    /**
     * Status snapshot for one agent (never carries a secret — `stderrBytes` is a count, not content;
     * `authRequired` checks a marker file's PRESENCE, never its content).
     * @param {String} id
     * @returns {Object} `{id, state, running, adopted, pid, startedAt, uptimeMs, exitCode, exitedAt,
     *     stderrBytes, authRequired, instanceHome, authHome, launchCommand, authCommand,
     *     binaryVersion, failureReason, cleanupUnresolved, wakeRoute, rotationRoute, repos, dependencies, sessionFolder}` — `authRequired`
     *     is the LIVE per-home
     *     auth-marker heuristic for curated launches (`true` = the operator-owned per-home login has
     *     not happened yet; recomputed each read so a completed login flips it without a restart);
     *     for a family without a marker, `true` while its listener record holds an auth-class turn failure
     *     ({@link authRequiredFromListener}); `null` otherwise and for raw-launch / untracked agents. `instanceHome` + `launchCommand` name the GUI or
     *     CLI launch vessel; marker families also expose the distinct `authHome` + `authCommand`
     *     pair consumed by the operator-owned login handoff. These absolute paths are intentionally
     *     safe for the dev-only unauthenticated loopback Fleet bridge: they expose no auth contents.
     *     `binaryVersion` is the best-effort `--version` capture of what actually ran (`null`
     *     until/unless the probe answered); `failureReason` is a bounded lifecycle-owned reason,
     *     never raw child output. Fleet-managed OpenCode additionally carries a non-secret
     *     `wakeRoute` (`starting | ready | degraded`, owner tuple, envelope path); a GUI seat the
     *     Fleet armed at start carries one too (`ready | unarmed`, the reason, the adapter and the
     *     window's `userDataDir`). `rotationRoute` is the route the receiver opens the seat's fresh
     *     session through after its sunset handover ({@link setRotationRoute}), with the same fields;
     *     `null` for a harness without one. Server and signing credentials never enter the record or
     *     projection. `adopted` marks a
     *     seat this server re-adopted from its lease rather than spawned; such a seat holds no pipe,
     *     so its `stderrBytes` stays `0` and its `exitCode` is unknown (`null`). `repos` is the
     *     per-repository outcome {@link setRepoOutcomes} recorded for this launch, `null` until one is;
     *     repository rows carry `via: 'start'|'prepare'` and observation time `at` when supplied by their producer;
     *     `dependencies` is each checkout's row from the seat's latest Start that reached its install
     *     ({@link setPendingDependencies}): live while that Start is pending, its final rows once it ended, launched or
     *     not; `null` before one.
     *     `sessionFolder` is where a running Claude Desktop seat's session opened ({@link sessionFolderFor}).
     *     `gitIdentity` is the identity the seat's last provisioned start resolved ({@link setGitIdentity}), also
     *     after a start it refused; `null` before the first. `seatModel` is what that start found of the seat's
     *     declared model in its harness's catalog ({@link setSeatModel}); `null` before a start read one.
     *     `runtimeGeneration` carries the original Start's runtime and retention pin; missing original
     *     bindings are explicitly unknown, even when this Fleet has a newer installed runtime.
     *     `harnessGeneration` is the vendor build a running seat launched from (`{family, generationId, shortVersion,
     *     buildVersion}`), `null` when stopped or for a family that has not opted in; a later admission never changes it.
     *     `windowPlacement` carries the GUI seat's window restore disposition (`none | pending | kept | restored | refused | unsupported`),
     *     including macOS Accessibility / AppleEvents refusal reasons (`-25211`, `-1743`, `-10004`).
     */
    status(id) {
        this.adoptLeasedSeats();

        const record = this.processes.get(id);
        if (!record) return {id, state: 'stopped', running: false, adopted: false, pid: null, startedAt: null, uptimeMs: null, exitCode: null, exitedAt: null, stderrBytes: 0, authRequired: null, instanceHome: null, authHome: null, launchCommand: null, authCommand: null, binaryVersion: null, failureReason: null, cleanupUnresolved: false, wakeRoute: null, rotationRoute: null, windowPlacement: null, repos: null, dependencies: this.dependenciesOf(id), sessionFolder: null, exitReason: null, gitIdentity: this.gitIdentityOf(id), seatModel: this.seatModelOf(id), launchAdmission: this.launchAdmissionOf(id, null), harnessGeneration: null};

        this.refreshAdoptedSeat(record);

        return {
            id,
            state      : record.state,
            running    : record.state === 'running',
            adopted    : Boolean(record.adopted),
            pid        : record.pid,
            startedAt  : record.startedAt,
            uptimeMs   : record.state === 'running' && record.startedAt ? Date.now() - Date.parse(record.startedAt) : null,
            exitCode   : record.exitCode,
            exitedAt   : record.exitedAt,
            stderrBytes: record.stderrBytes ?? 0,
            // A recorded auth failure outranks the marker, which proves a credential exists, not that it works.
            authRequired     : this.authRequiredFromListener(record.runtimeStart?.identity) || this.authRequiredForHome(record.harnessType, record.authHome),
            instanceHome     : record.instanceHome ?? null,
            authHome         : record.authHome ?? null,
            launchCommand    : record.launchCommand ?? null,
            authCommand      : record.authCommand ?? null,
            binaryVersion    : record.binaryVersion ?? null,
            failureReason    : record.failureReason ?? null,
            cleanupUnresolved: Boolean(record.cleanupUnresolved || record.cleanupObservationUnknown || record.ownershipUnresolved),
            wakeRoute        : record.wakeRoute ? {
                state          : record.wakeRoute.state,
                reason         : record.wakeRoute.reason,
                port           : record.wakeRoute.port ?? null,
                sessionId      : record.wakeRoute.sessionId ?? null,
                projectId      : record.wakeRoute.projectId ?? null,
                directory      : record.wakeRoute.directory ?? null,
                envelopePath   : record.wakeRoute.envelopePath ?? null,
                adapter        : record.wakeRoute.adapter ?? null,
                addressType    : record.wakeRoute.addressType ?? null,
                instanceAddress: record.wakeRoute.instanceAddress ?? null,
                subscriptionId : record.wakeRoute.subscriptionId ?? null
            } : null,
            rotationRoute    : record.rotationRoute ? {
                state          : record.rotationRoute.state,
                reason         : record.rotationRoute.reason,
                adapter        : record.rotationRoute.adapter ?? null,
                addressType    : record.rotationRoute.addressType ?? null,
                instanceAddress: record.rotationRoute.instanceAddress ?? null,
                subscriptionId : record.rotationRoute.subscriptionId ?? null
            } : null,
            repos            : record.repos ? record.repos.map(repo => ({...repo})) : null,
            dependencies     : this.dependenciesOf(id),
            sessionFolder    : this.sessionFolderFor(record),
            exitReason       : this.exitReasonFor(record),
            gitIdentity      : this.gitIdentityOf(id),
            seatModel        : this.seatModelOf(id),
            launchAdmission  : this.launchAdmissionOf(id, record),
            runtimeGeneration: this.runtimeGenerationOf(record),
            harnessGeneration: record.state === 'running' && record.harnessGeneration ? {...record.harnessGeneration} : null,
            windowPlacement  : record.windowPlacement ? structuredClone(record.windowPlacement) : null
        };
    }

    /**
     * @summary Projects this Start's runtime for retention and display, independent of MCP-child activity.
     * Only proved terminal lifecycle states release a pin; unresolved cleanup or ownership retains it.
     * @param {Object} record Existing lifecycle record.
     * @returns {Object} Runtime facts plus `pin: held|released|unknown`.
     * @private
     */
    runtimeGenerationOf(record) {
        const pin = this.getLaunchAdmission().journalFailed || record.runtimeUnresolved || record.ownershipUnresolved || record.cleanupUnresolved ? 'unknown' :
            record.state === 'stopped' ? 'released' :
                ['running', 'stopping'].includes(record.state) ? 'held' : 'unknown';
        return record.runtimeGeneration ? {...runtimeGenerationPin(record.runtimeGeneration), pin} :
            {id: null, directory: null, runtimeRoot: null, executable: null, payloadDigest: null, pin: 'unknown'}
    }

    /**
     * @summary Whether a Claude Desktop or Antigravity seat's profile rows can start new MCP children
     * ({@link Neo.ai.services.fleet.McpLaunchAdmissionService#statusOf}): its generation's state, or `stale`
     * for a running seat this Fleet holds none for. `null` for every other family, for a raw launch, and for
     * a stopped seat with nothing to say.
     * @param {String} id
     * @param {Object|null} record The lifecycle record, if any.
     * @returns {Object|null}
     * @private
     */
    launchAdmissionOf(id, record) {
        const
            admission = this.getLaunchAdmission(),
            running   = record?.state === 'running';

        return admission.holds(id) || (running && record.harnessType === 'claude-desktop')
            ? admission.statusOf(id, {running})
            : null
    }

    /**
     * @summary The status projection of what a seat's last provisioned start found of its declared model.
     * @param {String} id
     * @returns {Object|null} `{state, model, reasoningEffort, reason}`, or `null` before a start read a catalog.
     * @private
     */
    seatModelOf(id) {
        const recorded = this.seatModels.get(id);

        return recorded ? {...recorded} : null
    }

    /**
     * @summary Where a running Claude Desktop seat's session opened, against the checkout it was
     * launched in, read from the seat's own profile ({@link module:ai/services/fleet/seatSessionFolder}).
     * Only that family carries one, because it is the family that cannot be launched into a folder.
     * @param {Object} record A process record.
     * @returns {Object|null} `null` for another family, a seat not running, or a launch without a
     *     checkout, a profile or a start time.
     */
    sessionFolderFor(record) {
        return record.harnessType === 'claude-desktop' && record.state === 'running' && record.instanceHome && record.cwd && record.startedAt
            ? readSeatSessionFolder({instanceHome: record.instanceHome, expected: record.cwd, since: record.startedAt})
            : null
    }

    /**
     * @summary Why a supervised seat exited without a `stop(id)` request, captured at exit finalization
     * ({@link finalizeExitedProcess}).
     * @param {Object|null} record A process record.
     * @returns {Object|null}
     */
    exitReasonFor(record) {
        return record?.state === 'stopped' && record.exitReason
            ? {...record.exitReason}
            : null
    }

    /**
     * @summary Classify an unplanned process exit at the moment {@link finalizeExitedProcess} observes it.
     * @param {Object} record Tracked lifecycle record with `exitedAt` set.
     * @returns {Object|null}
     * @private
     */
    readExitReasonFor(record) {
        if (!record?.exitedAt) return null;

        return readSeatExitReason({
            harnessType: record.harnessType,
            exitedAt   : record.exitedAt,
            ...(this.claudeMainLogPath ? {logPath: this.claudeMainLogPath} : {})
        })
    }

    /**
     * @summary The status projection of a seat's recorded Git identity: its state, source, name and email.
     * @param {String} id
     * @returns {Object|null} `{state, source?, name?, email?}`, or `null` before the seat's first provisioned start.
     * @private
     */
    gitIdentityOf(id) {
        const recorded = this.gitIdentities.get(id);

        return recorded ? {...recorded} : null
    }

    /**
     * @summary Records the per-repository outcome of the provisioned start behind a launch, so
     * {@link status} still reports which of the seat's other repositories it prepared, and why one
     * failed, after the start's own answer is gone. Bound to that launch like {@link setWakeRoute}: a
     * fresh start writes a fresh record. Runtime preparation merges only the rows it touched.
     * A stopped record retains its launch key but cannot accept a late preparation result.
     * @param {String} id
     * @param {Object[]} repos `[{repoSlug, state: 'prepared' | 'failed', reason?, via?, at?}]`, reasons already
     *     redacted at the source.
     * @param {Object} launch `{pid, startedAt}` from the status of that start.
     * @returns {Boolean} `true` when recorded; `false` for an unknown seat or a launch it has since replaced.
     */
    setRepoOutcomes(id, repos, launch) {
        const record = this.launchRecord(id, launch);

        if (!record || record.state !== 'running') return false;

        const merged = new Map((record.repos ?? []).map(row => [row.repoSlug, row]));
        for (const {repoSlug, state, reason, via, at} of repos) {
            merged.set(repoSlug, {repoSlug, state, ...(reason != null ? {reason} : {}),
                ...(via != null ? {via} : {}), ...(at != null ? {at} : {})})
        }
        record.repos = [...merged.values()];
        return true
    }

    /**
     * @summary Retire a successfully removed checkout's current outcome, including a stopped seat's
     * last-start row. Sibling outcomes remain; absence is a no-op. The caller owns the seat-home hold.
     * @param {String} id
     * @param {String} repoSlug
     * @returns {Boolean} Whether an outcome row was retired.
     */
    retireRepoOutcome(id, repoSlug) {
        const record = this.processes.get(id), rows = record?.repos;
        if (!rows) return false;
        const next = rows.filter(row => row.repoSlug !== repoSlug);
        if (next.length === rows.length) return false;
        record.repos = next;
        return true
    }

    /**
     * @summary Records the dependency rows a pending Start has reached, so {@link status} reports its install phase
     * before any launch exists, and its final rows after it ends, launched or not. Bound to that attempt: a signal the
     * seat no longer has pending is refused, so a finished attempt's late report never rewrites them; a later
     * attempt's first report replaces them.
     * @param {String} id
     * @param {AbortSignal} signal The attempt's signal from {@link beginStart}.
     * @param {Object[]} rows `[{repoSlug, state, reason?}]`, `installing` included.
     * @returns {Boolean} `true` when recorded.
     */
    setPendingDependencies(id, signal, rows) {
        if (!this.pendingStarts.get(id)?.has(signal)) return false;

        this.attemptDependencies.set(id, {signal, rows: this.outcomeRows(rows)});
        return true
    }

    /**
     * @summary A seat's dependency rows for {@link status}: its latest attempt's, `null` before one.
     * @param {String} id
     * @returns {Object[]|null}
     * @private
     */
    dependenciesOf(id) {
        return this.attemptDependencies.get(id)?.rows.map(row => ({...row})) ?? null
    }

    /**
     * @summary Copies `[{repoSlug, state, reason?, update?, seatStart?}]` rows, keeping only those fields.
     * @param {Object[]} rows
     * @returns {Object[]}
     * @private
     */
    outcomeRows(rows) {
        return rows.map(({reason, repoSlug, seatStart, state, update}) => ({repoSlug, state, ...(reason != null ? {reason} : {}),
            ...(update ? {update: {...update}} : {}), ...(seatStart ? {seatStart: {...seatStart}} : {})}))
    }

    /**
     * @summary Records the Git identity a seat's provisioned start resolved, so {@link status} reports what its
     * commits carry, or why the start refused (`missing`, `unknown`, `mismatch`). Bound to the seat rather than a
     * launch: a refused start spawns nothing, and its seat's row still has to say why. Each start replaces it.
     * @param {String} id
     * @param {Object} gitIdentity `{state, source?, name?, email?}`; other fields are not recorded.
     */
    setGitIdentity(id, gitIdentity) {
        const fields = ['state', 'source', 'name', 'email'].filter(key => gitIdentity?.[key] != null);

        this.gitIdentities.set(id, Object.fromEntries(fields.map(key => [key, gitIdentity[key]])))
    }

    /**
     * @summary Records what a seat's provisioned start found of its declared model in its harness's catalog, so
     * {@link status} says why a start refused (`refused`, with the reason) or that the read could not say
     * (`partial`, `unavailable`). Each provisioned start clears it first, so it never outlives the start it describes.
     * @param {String}      id
     * @param {Object|null} seatModel `{state, model, reasoningEffort, reason}`; `null` clears it
     */
    setSeatModel(id, seatModel) {
        if (!seatModel) {
            this.seatModels.delete(id);
            return
        }

        const {state, model = null, reasoningEffort = null, reason = null} = seatModel;

        this.seatModels.set(id, {state, model, reasoningEffort, reason})
    }

    /**
     * @summary Keeps the catalog a seat's start read, stamped with its time, for {@link seatCatalogOf}.
     * @param {String} id
     * @param {Object} catalog A {@link module:ai/services/fleet/seatModelCatalog.readSeatModelCatalog} answer
     */
    setSeatCatalog(id, catalog) {
        this.seatCatalogs.set(id, {...catalog, observedAt: new Date().toISOString()})
    }

    /**
     * @summary The catalog a seat's last start read, as it was then, or `null` before one did.
     * @param {String} id
     * @returns {Object|null}
     */
    seatCatalogOf(id) {
        const kept = this.seatCatalogs.get(id);

        return kept ? structuredClone(kept) : null
    }

    /**
     * @summary Records the wake route the Fleet armed for a GUI seat it started, so {@link status}
     * reports whether a peer can wake the seat and why not. An OpenCode route belongs to the seat's own
     * envelope lifecycle and is never replaced here.
     *
     * A route describes one launch, and arming finishes after the start returns: a seat restarted in
     * the meantime runs at the same profile path, so only its `pid` and `startedAt` tell the launches
     * apart.
     * @param {String} id
     * @param {Object} route `{state, reason, adapter, addressType, instanceAddress, subscriptionId}`.
     * @param {Object} launch `{pid, startedAt}` from the status of the start the route was armed for.
     * @returns {Boolean} `true` when recorded; `false` for an unknown seat, one that owns its route, or
     *     a launch the seat has since replaced.
     */
    setWakeRoute(id, route, launch) {
        const record = this.launchRecord(id, launch);

        if (!record || record.wakeRoute?.hookPath) return false;

        record.wakeRoute = {...route};
        return true
    }

    /**
     * @summary Records the rotation route the Fleet armed beside the wake route, so {@link status} says
     * whether the receiver can open the seat's fresh session after its sunset handover, and why not.
     * Bound to its launch like {@link setWakeRoute}.
     * @param {String} id
     * @param {Object} route `{state, reason, adapter, addressType, instanceAddress, subscriptionId}`.
     * @param {Object} launch `{pid, startedAt}` from the status of the start the route was armed for.
     * @returns {Boolean} `true` when recorded; `false` for an unknown seat or a launch it has since replaced.
     */
    setRotationRoute(id, route, launch) {
        const record = this.launchRecord(id, launch);

        if (!record) return false;

        record.rotationRoute = {...route};
        return true
    }

    /**
     * @summary The seat's process record while it still describes the launch `{pid, startedAt}` names. A seat
     * restarted in the meantime runs at the same profile path, so only those two tell the launches apart.
     * @param {String} id
     * @param {Object} [launch={}] `{pid, startedAt}` from the status of the start in question.
     * @returns {Object|null}
     * @protected
     */
    launchRecord(id, {pid, startedAt} = {}) {
        const record = this.processes.get(id);

        return record && record.pid === pid && record.startedAt === startedAt ? record : null
    }

    /**
     * @summary The live per-home auth heuristic: `false` when the family's auth-marker file exists
     * inside the auth home (the operator-owned per-home login completed), `true` when the home
     * exists without it, `null` when the family/home is unknown (raw launches). Presence-only —
     * the marker's content is never read.
     * @param {String|null} harnessType
     * @param {String|null} authHome
     * @returns {Boolean|null}
     */
    authRequiredForHome(harnessType, authHome) {
        const marker = harnessType && HARNESS_AUTH_MARKERS[harnessType];
        if (!marker || !authHome) return null;

        return !fs.existsSync(path.join(authHome, marker));
    }

    /**
     * @summary Whether a seat's last turn ended on an error only the operator repairs, read from the seat's
     * wake listener record. A Desktop seat has no auth marker ({@link authRequiredForHome} answers `null`), and
     * a signed-out seat cannot report itself, so the `StopFailure` error its listener kept is the evidence.
     * Answers `true` or `null`, never `false`: a record without an auth failure does not prove a sign-in.
     * @param {String|null} identity The seat's GitHub login, with or without `@`.
     * @param {Object} [options]
     * @param {String} [options.homeDir=os.homedir()] The host home the seat's listener writes under.
     * @returns {Boolean|null}
     */
    authRequiredFromListener(identity, {homeDir = os.homedir()} = {}) {
        if (typeof identity !== 'string' || !identity) return null;

        try {
            const record = JSON.parse(fs.readFileSync(path.join(homeDir, LISTENER_STATE_RELATIVE, `${toBareIdentity(identity)}.json`), 'utf8'));

            return AUTH_FAILURES.has(record?.failure?.error) ? true : null
        } catch {
            return null
        }
    }

    /**
     * @summary What a Codex seat's home config is set to now, model and reasoning effort. This is configured
     * state, which a running or resumed thread may override, so never proof of what a chat runs on
     * ({@link module:ai/services/fleet/codexConfigToml.readCodexSeatSettings}). Read live, so a pick made in
     * the app shows without a restart, a stopped seat's included.
     * @param {Object} agent The seat's definition, `{id, harnessType, metadata}`.
     * @returns {{model: String|null, reasoningEffort: String|null}|null} `null` for a family Fleet does not
     * configure through a config file, a raw launch, and a home with no readable config yet.
     */
    harnessSettingsFor(agent) {
        if (resolveHarnessSeatSettings(agent?.harnessType) !== 'codex-config' || agent.metadata?.launch) return null;

        const instanceHome = deriveAgentInstanceHome({instanceRoot: this.getInstanceRoot(), agentId: agent.id, harnessType: agent.harnessType});

        try {
            return readCodexSeatSettings(fs.readFileSync(path.join(deriveCodexHome({harnessType: agent.harnessType, instanceHome}), 'config.toml'), 'utf8'))
        } catch {
            return null
        }
    }

    /**
     * @returns {Object[]} status of every currently-running agent.
     */
    listRunning() {
        this.adoptLeasedSeats();

        for (const record of this.processes.values()) {
            this.refreshAdoptedSeat(record)
        }

        return [...this.processes.values()].filter(record => record.state === 'running').map(record => this.status(record.id));
    }

    /**
     * @param {String} id
     * @returns {Boolean} whether the agent's process is tracked as running.
     */
    isRunning(id) {
        this.adoptLeasedSeats();
        this.refreshAdoptedSeat(this.processes.get(id));

        return this.processes.get(id)?.state === 'running';
    }

    /**
     * @summary Re-adopt the seats a previous Fleet server started and left running. A registered
     * app-bundle agent's lease is checked against the live process: the pid answers, its start time
     * is the leased one, and its command line carries the profile this agent's home derives — never a
     * profile the lease names. A verified seat becomes a `running` record marked `adopted`, with no
     * child handle. Unreadable or invalid leases retain evidence and block a new launch or completed removal.
     * Runs once per process, before its first lifecycle read or write.
     */
    adoptLeasedSeats() {
        if (this.leasesAdopted) return;
        this.leasesAdopted = true;

        let agents;

        try {
            agents = this.getRegistry().listAgents?.() ?? []
        } catch {
            return
        }

        for (const {id} of agents) {
            const agent = this.processes.has(id) ? null : this.getRegistry().getDefinition(id);

            if (agent && !agent.metadata?.launch && SURVIVING_HARNESS_TYPES.has(agent.harnessType)) {
                try {
                    this.adoptLeasedSeat(agent)
                } catch (error) {
                    // One unreadable seat home must not take every agent's lifecycle reads down with it.
                    const words = failureWords(error, `the seat lease of agent '${id}' could not be read`);

                    this.processes.set(id, {id, child: null, adopted: false, state: 'failed', cleanupObservationUnknown: true, pid: null, startedAt: null, exitCode: null, exitedAt: null, stderrBytes: 0, failureReason: words ? `the seat lease could not be read: ${words}` : 'the seat lease could not be read; the Fleet log names the cause'})
                }
            }
        }
    }

    // ---- internals ----------------------------------------------------------

    /**
     * @summary Verify and adopt one agent's lease (see {@link adoptLeasedSeats}).
     * @param {Object} agent Raw registry definition of an app-bundle agent.
     * @private
     */
    adoptLeasedSeat(agent) {
        const
            {harnessType} = agent,
            instanceHome  = deriveAgentInstanceHome({instanceRoot: this.getInstanceRoot(), agentId: agent.id, harnessType}),
            leasePath     = path.join(instanceHome, SEAT_LEASE_FILE),
            record        = {id: agent.id, child: null, adopted: false, pid: null, startedAt: null, exitCode: null, signal: null, exitedAt: null, stderrBytes: 0, harnessType, instanceHome, stopRequested: false, exitReason: null};
        let launch = null, lease, leaseSource;

        try {
            leaseSource = fs.readFileSync(leasePath, 'utf8');
            lease = JSON.parse(leaseSource)
        } catch (error) {
            if (error?.code === 'ENOENT') return;   // no lease: the seat never outlived a server
        }

        // The seat can write its own lease, so the lease supplies only what nothing else knows: the
        // pid, its start time, startedAt, the checkout and a generation id. Commands, profile and homes
        // derive from the registry and AiConfig exactly as `start` derives them, and a generation's
        // binaries from this Fleet's own ledger entry for that id; an id it has not admitted voids the lease.
        const
            generationId = lease?.harnessGenerationId ?? null,
            generation   = generationId === null ? null : this.harnessGenerationsOf(harnessType).find(({id}) => id === generationId) ?? null,
            pinned       = generation && this.harnessGenerationLaunch(harnessType, generation);

        record.cwd       = typeof lease?.cwd === 'string' && path.isAbsolute(lease.cwd) ? lease.cwd : null;
        record.startedAt = typeof lease?.startedAt === 'string' && !Number.isNaN(Date.parse(lease.startedAt)) ? lease.startedAt : null;

        try {
            launch = deriveHarnessLaunchSpec({harnessType, instanceHome, binaryPath: pinned ? pinned.launchBinaryPath : this.getHarnessBinaryPath(harnessType), cwd: record.cwd})
        } catch {}

        if (!launch || (generationId !== null && !pinned) || lease?.agentId !== agent.id || !Number.isInteger(lease.pid) ||
            typeof lease.pidStartedAt !== 'string' || (lease.bindingIncarnation != null && lease.bindingIncarnation !== agent.bindingIncarnation)) {
            Object.assign(record, {state: 'stopped', cleanupObservationUnknown: true, failureReason: 'the seat lease is invalid'});
            if (Number.isSafeInteger(lease?.pid) && lease.pid > 0) {
                record.invalidLease = {pid: lease.pid, pidStartedAt: lease.pidStartedAt, digest: createHash('sha256').update(leaseSource).digest('hex')};
                this.refreshInvalidSeatLease(record);
            }
            this.processes.set(agent.id, record);
            return
        }
        record.bindingIncarnation = lease.bindingIncarnation ?? null;

        record.launchCommand = this.resolveExecutable(launch.command, process.env.PATH, record.cwd);

        Object.assign(record, {
            pid              : lease.pid,
            pidStartedAt     : lease.pidStartedAt,
            launchInterpreter: readShebangLine(record.launchCommand),
            profileArg       : launch.args.find(arg => arg.startsWith('--user-data-dir=')) ?? null
        });

        const seat = this.probeSeat(record);

        // A seat proven gone keeps its leased `startedAt`: the fleet did launch it, so the fleet view
        // reports an observed `stopped` with this reason, never an agent outside fleet supervision.
        if (seat === 'gone') {
            this.removeSeatLease(record);
            this.processes.set(agent.id, {...record, pid: null, state: 'stopped', failureReason: UNSUPERVISED_EXIT});
            return
        }

        this.processes.set(agent.id, Object.assign(record, {
            adopted           : true,
            state             : 'running',
            authHome          : launch.authHome ?? (HARNESS_AUTH_MARKERS[harnessType] ? instanceHome : null),
            authCommand       : harnessType === 'codex-desktop' ? this.resolveExecutable(pinned ? pinned.binaryPath : this.getHarnessBinaryPath('codex'), process.env.PATH, record.cwd) : null,
            harnessGeneration : pinned ? pinned.harnessGeneration : null,
            electronProfile   : launch.electronProfile ?? null,
            crashpadExecutable: harnessType === 'codex-desktop' ? this.probeCrashpadExecutable(record.launchCommand) : null,
            binaryVersion     : null,
            failureReason     : null,
            cleanupUnresolved : false,
            finalizePromise   : null,
            wakeRoute         : null
        }));

        if (seat === 'unknown') this.holdUnidentifiedSeat(record)
    }

    /**
     * @summary The exact Crashpad helper an adopted Codex Desktop seat's finalizer scopes to,
     * re-proven from the installed bundle as `start` proves it.
     * @param {String|null} binaryPath
     * @returns {String|null} `null` when the bundle no longer proves one; the seat's helper cleanup
     *     then stays unresolved (see {@link finalizeExitedProcess}).
     * @private
     */
    probeCrashpadExecutable(binaryPath) {
        try {
            const capability = binaryPath && this.getCodexDesktopCapabilityProbe()({binaryPath});

            return capability?.available && path.isAbsolute(capability.crashpadExecutable || '') ? capability.crashpadExecutable : null
        } catch {
            return null
        }
    }

    /**
     * @summary Lease a surviving seat's pid in its harness home, with the facts only this spawn knows:
     * the pid and its start time (without which a later server cannot tell the seat from a reused
     * pid), startedAt, the checkout and the id of the harness generation it launched from.
     * @param {Object} record Fresh lifecycle record of an app-bundle seat.
     * @returns {String|null} why the seat could not be leased, or `null` once the lease is written.
     * @private
     */
    writeSeatLease(record) {
        const pidStartedAt = record.pid != null ? this.getProcessInspectFn()(record.pid)?.startedAt : null;

        if (!pidStartedAt) return 'its start time could not be read';

        const leasePath = path.join(record.instanceHome, SEAT_LEASE_FILE);

        try {
            writeFileAtomicSync(leasePath, JSON.stringify({
                version    : 1,
                agentId    : record.id,
                harnessType: record.harnessType,
                pid        : record.pid,
                pidStartedAt,
                startedAt  : record.startedAt,
                cwd        : record.cwd,
                ...(record.bindingIncarnation ? {bindingIncarnation: record.bindingIncarnation} : {}),
                ...(record.harnessGeneration && {harnessGenerationId: record.harnessGeneration.generationId})
            }, null, 4), {mode: 0o600, fsync: true});
            record.pidStartedAt = pidStartedAt;
            return null
        } catch (error) {
            const words = failureWords(error, `the lease of agent '${record.id}' could not be written`);

            return words ? `its lease could not be written: ${words}` : 'its lease could not be written; the Fleet log names the cause'
        }
    }

    /**
     * @summary Drop a seat's lease once its process is gone; a no-op for seats that hold none.
     * @param {Object} record
     * @private
     */
    removeSeatLease(record) {
        if (!record.instanceHome || !SURVIVING_HARNESS_TYPES.has(record.harnessType)) return;

        try {
            fs.rmSync(path.join(record.instanceHome, SEAT_LEASE_FILE), {force: true})
        } catch {}   // a lease that cannot be removed is judged again by the next server
    }

    /**
     * @summary Clears an invalid lease only after proving its original process is gone and the file is unchanged.
     * An unreadable lease has no process identity. It remains held for explicit operator reconciliation.
     * @param {Object|undefined} record Held seat record.
     * @protected
     */
    refreshInvalidSeatLease(record) {
        const lease = record?.invalidLease;
        if (!lease) return;
        try {
            let gone = false;
            try {
                this.getProcessSignalFn()(lease.pid, 0);
            } catch (error) {
                if (error?.code === 'ESRCH') gone = true;
                else if (error?.code !== 'EPERM') return;
            }

            if (!gone) {
                const observed      = this.getProcessInspectFn()(lease.pid);
                const originalBirth = typeof lease.pidStartedAt === 'string' ? Date.parse(lease.pidStartedAt) : NaN,
                      currentBirth = typeof observed?.startedAt === 'string' ? Date.parse(observed.startedAt) : NaN;
                gone = observed?.exited === true ||
                    (Number.isFinite(originalBirth) && Number.isFinite(currentBirth) && originalBirth !== currentBirth);
            }
            if (!gone) return;

            const profileArg = `--user-data-dir=${guiProfileDir(record.harnessType, record.instanceHome)}`;
            const commands   = (this.processListFn || listProcessCommands)();
            if (!Array.isArray(commands) || commands.some(command => hasSeatProfile(command, profileArg))) return;

            const leasePath = path.join(record.instanceHome, SEAT_LEASE_FILE);
            if (createHash('sha256').update(fs.readFileSync(leasePath)).digest('hex') !== lease.digest) return;
            fs.rmSync(leasePath);
            Object.assign(record, {invalidLease: null, cleanupObservationUnknown: false, failureReason: UNSUPERVISED_EXIT});
        } catch {
            // Keep the hold when process inspection or lease custody cannot be verified.
        }
    }

    /**
     * @summary Re-prove an adopted seat on each read: there is no child `exit` event to announce it. A
     * seat proven gone is finalized; one that answers but cannot be identified is held (see
     * {@link holdUnidentifiedSeat}); a held seat identified again runs as before. This also rechecks
     * an owned process held by a failed native Start, so its unresolved ownership can later clear.
     * @param {Object|undefined} record
     * @private
     */
    refreshAdoptedSeat(record) {
        this.refreshInvalidSeatLease(record);
        if (!record || (!record.adopted && !record.ownershipUnresolved) || record.adoptedStop ||
            (record.state !== 'running' && !record.ownershipUnresolved)) return;

        const seat = this.probeSeat(record);

        if (seat === 'gone') {
            record.ownershipUnresolved = false;
            void this.finalizeExitedProcess(record, {code: null, signal: null})
        } else if (seat === 'unknown') {
            this.holdUnidentifiedSeat(record)
        } else if (record.ownershipUnresolved) {
            Object.assign(record, {state: 'running', ownershipUnresolved: false, failureReason: null})
        }
    }

    /**
     * @summary Hold an adopted seat whose process answers but cannot be identified: not `running`,
     * since nothing may signal it, and not `stopped`, since it may still be the seat. The lease stays,
     * Start refuses, and each read probes again until the process is identified or gone.
     * @param {Object} record Adopted record.
     * @private
     */
    holdUnidentifiedSeat(record) {
        record.state               = 'failed';
        record.ownershipUnresolved = true;
        record.failureReason       = 'the leased seat process is alive but cannot be identified as this seat'
    }

    /**
     * @summary Stop a seat this server adopted: SIGTERM, then SIGKILL after `sigkillTimeoutMs`, by pid.
     * Ownership is proven again before each signal and on each poll, so a pid now owned by another
     * process, or one that cannot be identified, never receives the seat's signal.
     * @param {Object} record Adopted running record.
     * @returns {Promise<Object>} `{success, id, state, cleanupUnresolved}`, as {@link stop}.
     * @private
     */
    async stopAdoptedSeat(record) {
        record.stopRequested = true;
        record.exitReason    = null;

        await this.captureSeatWindow(record);

        const
            signal = this.getProcessSignalFn(),
            result = () => ({success: record.state === 'stopped', id: record.id, state: record.state,
                cleanupUnresolved: Boolean(record.cleanupUnresolved || record.ownershipUnresolved)});
        let exitSignal = null,
            seat       = this.probeSeat(record);

        for (const name of ['SIGTERM', 'SIGKILL']) {
            if (seat !== 'live') break;

            try { signal(record.pid, name) } catch {}
            exitSignal = name;
            seat       = await this.waitForAdoptedExit(record)
        }

        if (seat === 'unknown') {
            this.holdUnidentifiedSeat(record);
            return result()
        }

        if (seat === 'live') {
            record.failureReason = 'the adopted seat did not exit after SIGKILL';
            return result()
        }

        await this.finalizeExitedProcess(record, {code: null, signal: exitSignal});

        return result()
    }

    /**
     * @param {Object} record Adopted record.
     * @returns {Promise<String>} the seat's {@link probeSeat} state once it is no longer `live`, or
     *     `live` when `sigkillTimeoutMs` passes first.
     * @private
     */
    async waitForAdoptedExit(record) {
        const deadline = Date.now() + this.sigkillTimeoutMs;
        let seat;

        while ((seat = this.probeSeat(record)) === 'live' && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, this.adoptedExitPollMs))
        }

        return seat
    }

    /**
     * @summary Prove whether an adopted seat's leased process is still the seat. `live`: its pid
     * answers, was born at the leased start time and runs this seat's launch. `gone`: the pid is free,
     * or it now belongs to a process born later. `unknown`: the pid answers but cannot be identified.
     * @param {Object} record Adopted record: `pid`, `pidStartedAt`, `launchCommand`, `launchInterpreter`, `profileArg`.
     * @returns {String} `live`, `gone` or `unknown`.
     * @private
     */
    probeSeat(record) {
        if (!this.isProcessAlive(record.pid)) return 'gone';

        const live = this.getProcessInspectFn()(record.pid);

        if (!live) return this.isProcessAlive(record.pid) ? 'unknown' : 'gone';
        if (live.startedAt !== record.pidStartedAt || live.exited) return 'gone';

        return runsSeatLaunch(live.command, record) ? 'live' : 'unknown'
    }

    /**
     * @param {Number} pid
     * @returns {Boolean} whether a process answers signal 0 (`EPERM` means it exists).
     * @private
     */
    isProcessAlive(pid) {
        try {
            this.getProcessSignalFn()(pid, 0);
            return true
        } catch (error) {
            return error?.code === 'EPERM'
        }
    }

    /** @returns {Object} the issuer of native MCP launch admission. @private */
    getLaunchAdmission() {
        return this.launchAdmission || McpLaunchAdmissionService;
    }

    /**
     * @summary Attaches the one Fleet journal before any lifecycle record is created or adopted.
     * Previous records are returned for recovery checks, never automatically adopted as authority.
     * @param {Object} options Journal custody and durable-write seams.
     * @returns {Object|null} Previous evidence and its issuer-handoff disposition.
     */
    openRuntimeCustody(options) {
        if (this.processes.size) throw new Error('Runtime custody must be opened before lifecycle adoption or Start.');
        return this.getLaunchAdmission().openJournal({...options,
            readSeatStarts: () => [...this.processes.values()].filter(record => record.runtimeStart).map(seatRuntimeSnapshot)});
    }

    /**
     * @summary Re-attach original runtime pins and reconstruct native admission without preparing a profile.
     * Lease adoption remains the process owner. A different or unobserved process retains an unknown pin;
     * it cannot inherit the old Start's grants. A seat whose process is gone reads `stopped`, the reason
     * naming an unsupervised exit only when it was saved running. Authority-returning recovery runs full
     * payload verification (`verifyRuntime`, seeded from the running generation's verified read so it is
     * inventoried at most once per boot), while retained non-restored pins check records only (`readRuntimeGenerationRecord`).
     * @param {Object} options
     * @param {Object} options.tenantService Original plane/tenant credential owner.
     * @param {Function} [options.verifyRuntime=readRuntimeGeneration] Isolated-test seam for payload verification.
     * @param {Function} [options.readGrants=recoverLaunchProfileGrants] Isolated-test seam for profile custody.
     * @returns {Promise<Object[]>} Admission dispositions without credentials or capabilities.
     */
    async recoverRuntimeCustody(options = {}) {
        if (!this.getLaunchAdmission().journal) throw new Error('Runtime custody must be attached before recovery.');
        const runtime = runtimeGenerationPin(this.installedRuntime?.generation);
        const guard   = await waitForRuntimeGenerationReferences({directory: path.dirname(runtime.directory), signal: options.signal});
        try {
            const result = await this.recoverRuntimeCustodyUnderGuard(options, guard);
            assertRuntimeGenerationReferences(guard, path.dirname(runtime.directory));
            return result;
        } finally { guard.release(); }
    }

    /**
     * @summary Reconstructs retained references while publication and retirement share exclusion.
     * Seeds `verified` from the running generation's verified read (`this.installedRuntime`), checks full
     * payloads in `restoreSeat`, and uses record reads (`readRuntimeGenerationRecord`, with injected
     * `verifyRuntime` fallback for unsealed test fixtures) on the post-recovery `runtimeUnresolved` pass.
     * @private
     */
    async recoverRuntimeCustodyUnderGuard({tenantService, verifyRuntime = readRuntimeGeneration, readGrants = recoverLaunchProfileGrants}, runtimeReferenceGuard) {
        const admission = this.getLaunchAdmission();
        if (!admission.journal) throw new Error('Runtime custody must be attached before recovery.');
        const previous = admission.journal.previous, registry = this.getRegistry(), verified = new Map(),
              current  = this.installedRuntime?.verified ??
                  (this.installedRuntime?.generation?.compatibility?.launchProtocol === LAUNCH_ADMISSION_PROTOCOL &&
                      typeof this.installedRuntime.verify !== 'function' ? this.installedRuntime.generation : null),
              currentPin = this.installedRuntime?.generation ? runtimeGenerationPin(this.installedRuntime.generation) : null,
              readRecord = async options => (await readRuntimeGenerationRecord(options)) ??
                  (verifyRuntime !== readRuntimeGeneration ? verifyRuntime(options) : null);
        if (current) verified.set(JSON.stringify(runtimeGenerationPin(current)), Promise.resolve(current));
        this.adoptLeasedSeats();
        for (const saved of previous?.snapshot.seats ?? []) {
            const start  = saved.start;
            let   record = this.processes.get(start.agentId);
            if (!record) {
                record = {id: start.agentId, child: null, adopted: false, pid: start.pid, startedAt: start.startedAt,
                    state              : 'failed', harnessType: start.harnessType, instanceHome: start.instanceHome,
                    ownershipUnresolved: true, failureReason: 'the original runtime seat could not be re-adopted'};
                this.processes.set(start.agentId, record);
            }
            Object.assign(record, {runtimeStart: structuredClone(start), runtimeGeneration: {...start.runtime},
                runtimeUnresolved: true, admissionGeneration: start.admissionGeneration,
                cleanupUnresolved: Boolean(record.cleanupUnresolved || saved.cleanupUnresolved)});
            if (!record.adopted && this.probeSeat(start) === 'gone') {
                // The seat process is gone, so its ownership is resolved. What may still be owed is a Codex Desktop
                // seat's helper cleanup, which the next Stop or Start runs once the record names its profile and app.
                record.ownershipUnresolved = false;
                if (!record.cleanupUnresolved) {
                    Object.assign(record, {state: 'stopped', runtimeUnresolved: false,
                        failureReason: saved.state === 'running' ? UNSUPERVISED_EXIT : null});
                } else if (start.harnessType === 'codex-desktop') {
                    record.electronProfile ??= guiProfileDir(start.harnessType, start.instanceHome);
                    record.launchCommand   ??= start.launchCommand;
                }
            }
        }

        /** @summary Verify a retained pin without importing its code or replacing its lifecycle record. */
        const verifyPin = async (start, read = verifyRuntime) => {
            const record = this.processes.get(start.agentId);
            if (!record || !this.matchesRuntimeStart(record, start)) return false;
            const key = JSON.stringify(start.runtime);
            if (!verified.has(key)) {
                verified.set(key, read === verifyRuntime && isDeepStrictEqual(start.runtime, currentPin) &&
                    typeof this.installedRuntime?.verify === 'function'
                    ? this.installedRuntime.verify(verifyRuntime)
                    : Promise.resolve().then(() => read({directory: start.runtime.directory})));
            }
            try {
                const runtime = await verified.get(key);
                record.runtimeUnresolved = !runtime || !isDeepStrictEqual(runtimeGenerationPin(runtime), start.runtime) ||
                    runtime.compatibility?.launchProtocol !== LAUNCH_ADMISSION_PROTOCOL ||
                    this.processes.get(start.agentId) !== record || !this.matchesRuntimeStart(record, start) || this.probeSeat(record) !== 'live';
            } catch {}
            return !record.runtimeUnresolved;
        };
        const dispositions = await admission.recover({registry, runtimeReferenceGuard, restoreSeat: async (start, saved) => {
            if (!await verifyPin(start, verifyRuntime)) throw new Error('runtime pin unverified');
            return this.readOriginalRuntimeInputs(start, saved, {tenantService, readGrants});
        }});
        for (const {start} of previous?.snapshot.seats ?? []) await verifyPin(start, readRecord);
        admission.persistAdmission();
        return dispositions;
    }

    /**
     * @summary Read the original profile and reconstruct its input owners for either handoff or recovery.
     * @param {Object} start Immutable Start record.
     * @param {Object} saved Admission metadata from the same Start.
     * @param {Object} options Existing tenant service and optional custody reader; fresh Starts may be checked at handoff.
     * @returns {Promise<Object>} Transient capabilities and callbacks, never persistable credentials.
     * @private
     */
    async readOriginalRuntimeInputs(start, saved, {tenantService, readGrants = recoverLaunchProfileGrants, adopted = true} = {}) {
        const record = this.processes.get(start.agentId), registry = this.getRegistry();
        if (!record || !this.matchesRuntimeStart(record, start, {adopted})) throw new Error('original Start record missing or changed');
        const capabilities = await readGrants({managedRoot: fs.realpathSync(this.getInstanceRoot()),
            instanceHome: record.instanceHome, workspaceRoot: record.cwd, binding: start.profile});
        const owners = Object.fromEntries(Object.entries(saved.credentialBindings).map(([name, binding]) =>
            [name, restoreLaunchCredentialOwner(binding, {registry, tenantService})]));
        const residentInputs = Object.fromEntries(Object.entries(saved.residentBindings).map(([key, source]) =>
            [key, createResidentMcpInputOwner({binding: source.binding, names: source.names, read: () => this.readResidentMcpInput(key)})]));
        const probe = () => this.processes.get(start.agentId) === record && this.matchesRuntimeStart(record, start, {adopted}) &&
            !record.runtimeUnresolved ? this.probeSeat(record) : 'unknown';
        return {capabilities, owners, residentInputs, probe};
    }

    /**
     * @summary Verify surviving runtime pins and current original-owner inputs before the issuer seals succession.
     *
     * A pending Start or a legacy seat refuses the handoff without preventing ordinary Quit, while a record that claims
     * no process, as a Start refused or failed before spawn leaves, holds nothing and is passed over. Any other
     * unprovable fact removes only the authority it would have carried, so one seat never blocks the update:
     * - a server that cannot prove loses its grant;
     * - a seat that cannot prove its original Start loses its generation and is carried unresolved;
     * - a stale generation is carried stale.
     *
     * An unresolved seat keeps running and keeps its runtime retained; only its launch admission ends.
     *
     * Pins are proved by their record, never by re-hashing the payload: the successor's recovery re-verifies the
     * bytes before any generation is active again, while a re-hash costs seconds per runtime inside the handoff's
     * one deadline. For the same reason every survivor proves at once: the stage costs its slowest seat, never the
     * sum. Each outcome reaches the stage witness as it settles, so an overrun names the seats that finished.
     * @param {Object} options Existing tenant owner, with isolated-test seams for runtime/profile reads.
     * @param {Number} [options.deadlineMs] Remaining whole-quit budget in milliseconds.
     * @returns {Promise<Object>} The admission owner's terminal handoff disposition.
     */
    handoffRuntimeCustody({tenantService, verifyRuntime = readRuntimeGenerationRecord, readGrants = recoverLaunchProfileGrants, onStage = null, deadlineMs} = {}) {
        const admission = this.getLaunchAdmission();
        return admission.handoff({onStage, deadlineMs, verifySeats: async witness => {
            if (this.pendingStarts.size) throw new Error('a Start is pending');
            this.adoptLeasedSeats();
            const verified = new Map(), survivors = [];
            for (const record of this.processes.values()) {
                if (record.state === 'stopped' && !record.ownershipUnresolved && !record.cleanupUnresolved) continue;
                const start = record.runtimeStart;
                if (!start && record.pid == null && !record.child && !record.adopted && !record.ownershipUnresolved && !record.cleanupUnresolved) continue;
                if (!start) throw new Error(`seat ${record.id} is not a live original Start`);
                survivors.push([record, start])
            }
            const outcomes = await Promise.allSettled(survivors.map(async ([record, start]) => {
                const verdict = await this.verifySurvivor(record, start, {admission, verified, tenantService, verifyRuntime, readGrants})
                    .catch(error => ({unproved: error?.message || 'unproved'}));
                // The revocations sit outside the verdict, so a failed durable write still refuses the handoff.
                if (verdict.unproved) {
                    record.runtimeUnresolved = true;
                    if (start.admissionGeneration) admission.revoke(start.agentId, LAUNCH_ADMISSION_REASONS.RECOVERY_UNVERIFIED, {generation: start.admissionGeneration});
                    witness(`survivor ${start.agentId}: unresolved (${verdict.unproved})`);
                    return
                }
                for (const [key, reason] of verdict.unprovedServers) {
                    admission.revokeServerGrant(start.agentId, key, reason, {generation: start.admissionGeneration})
                }
                witness(`survivor ${start.agentId}: ${verdict.unprovedServers.length ? verdict.unprovedServers.map(([key]) => key).join(', ') + ' revoked' : 'verified'}`)
            }));
            const failed = outcomes.find(outcome => outcome.status === 'rejected');
            if (failed) throw failed.reason
        }});
    }

    /**
     * @summary One surviving seat's handoff verdict: which of its servers cannot prove, or why the seat itself cannot.
     * Reads and proves only; the caller applies the revocations.
     * @param {Object} record The seat's lifecycle record.
     * @param {Object} start Its immutable original Start.
     * @param {Object} options The admission issuer, the shared runtime reads, and the handoff's read seams.
     * @returns {Promise<{unprovedServers: Array<[String, String]>}>} `[serverKey, reason]` pairs to revoke.
     * @throws {Error} When the seat cannot prove its original Start, runtime pin, generation or inputs.
     * @private
     */
    async verifySurvivor(record, start, {admission, verified, tenantService, verifyRuntime, readGrants}) {
        const unprovedServers = [];
        if (record.runtimeUnresolved || !this.matchesRuntimeStart(record, start, {adopted: false}) || this.probeSeat(record) !== 'live') throw new Error(`seat ${record.id} is not a live original Start`);
        const key = JSON.stringify(start.runtime);
        if (!verified.has(key)) verified.set(key, Promise.resolve().then(() => verifyRuntime({directory: start.runtime.directory})));
        const runtime = await verified.get(key);
        if (!runtime || !isDeepStrictEqual(runtimeGenerationPin(runtime), start.runtime) ||
            runtime.compatibility?.launchProtocol !== LAUNCH_ADMISSION_PROTOCOL) throw new Error(`runtime pin changed: ${record.id}`);
        if (!start.admissionGeneration) return {unprovedServers};
        const saved = admission.admissionSnapshot().generations.find(row => row.id === start.admissionGeneration);
        if (saved?.state === 'revoked' || saved?.state === 'stale') return {unprovedServers};
        if (saved?.state !== 'active') throw new Error(`admission generation missing: ${record.id}`);
        const recovered = await this.readOriginalRuntimeInputs(start, saved, {tenantService, readGrants, adopted: false});
        const servers   = admission.recoverServers({saved, start, recovered});
        for (const server of servers.values()) {
            if (server.state === 'revoked') continue;
            const resident = recovered.residentInputs[server.key], env = resident ? resident.read() : {};
            if (env === null || server.resident.some(name => server.required.includes(name) && typeof env[name] !== 'string')) {
                unprovedServers.push([server.key, LAUNCH_ADMISSION_REASONS.CREDENTIAL_MISSING]);
                continue
            }
            const values = server.owned.map(name => recovered.owners[name].resolve());
            if (values.some(value => typeof value !== 'string' || !value.trim())) {
                unprovedServers.push([server.key, LAUNCH_ADMISSION_REASONS.CREDENTIAL_MISSING]);
                continue
            }
            const port       = typeof env.NEO_NL_PORT === 'string' && /^[1-9][0-9]{0,4}$/.test(env.NEO_NL_PORT) ? Number(env.NEO_NL_PORT) : null;
            const generation = admission.generations.get(start.agentId);
            const proofs     = await Promise.all(server.owned.map((name, index) => admission.prove(generation, name, values[index], port)));
            if (proofs.some(row => row.verdict !== 'proved') || resident && !resident.matches()) unprovedServers.push([server.key, LAUNCH_ADMISSION_REASONS.RECOVERY_UNVERIFIED]);
        }
        if (recovered.probe() !== 'live') throw new Error(`process not live: ${record.id}`);
        return {unprovedServers}
    }

    /**
     * @summary Corroborates the immutable Start against the lease-derived record and current registry identity.
     * @param {Object} record Record adopted through the existing lifecycle owner.
     * @param {Object} start Original durable Start, never derived from a writable lease.
     * @param {Object} [options]
     * @param {Boolean} [options.adopted=true] Recovery requires adoption; handoff may inspect the original child.
     * @returns {Boolean}
     * @private
     */
    matchesRuntimeStart(record, start, {adopted = true} = {}) {
        const agent = this.getRegistry().getDefinition(start.agentId);
        return !!agent && !agent.metadata?.launch && start.leaseRequired && (record.adopted || !adopted && record.child) && record.state === 'running' &&
            !record.ownershipUnresolved && !record.cleanupUnresolved &&
            agent.harnessType === start.harnessType && agent.githubUsername?.trim().replace(/^@/, '') === start.identity &&
            ['pid', 'pidStartedAt', 'startedAt', 'cwd', 'instanceHome', 'launchCommand', 'launchInterpreter', 'profileArg', 'harnessType']
                .every(key => (record[key] ?? null) === start[key]);
    }

    /**
     * @summary Publishes an observed terminal/error state from a process callback. Durability loss freezes
     * the issuer and leaves retention unknown; a callback cannot throw an unhandled process exception.
     * @param {Object} record
     * @returns {Boolean} Whether its observation was durably published, or needed no runtime record.
     * @private
     */
    persistRuntimeState(record) {
        if (!record.runtimeStart) return true;
        if (!this.getLaunchAdmission().journal) return false;
        try {
            this.getLaunchAdmission().persistAdmission();
            return true
        } catch {
            record.failureReason = 'Fleet runtime custody could not be updated; launch admission is frozen';
            return false
        }
    }

    /** @summary Revokes from a process callback while preserving cleanup after a failed durable write. */
    revokeProcessAdmission(record) {
        if (!record.admissionGeneration) return;
        const admission = this.getLaunchAdmission();
        try {
            admission.revoke(record.id, LAUNCH_ADMISSION_REASONS.PROCESS_EXITED, {generation: record.admissionGeneration});
        } catch {
            admission.freezeAdmission();
            record.failureReason = 'Fleet admission revocation could not be committed; the issuer is frozen';
        }
    }

    /**
     * @summary Whether a process runs a Claude Desktop or Antigravity seat's profile: a launch binary of the seat
     * (the configured one or any admitted generation's) with its own `--user-data-dir` as a whole word, the proof
     * the lease uses ({@link probeSeat}). Helpers carry the argument too, but not the binary, so they do not count.
     * Start rewrites the profile's MCP rows only when this answers `false`.
     * @param {Object} agent Raw registry definition of a Desktop seat.
     * @returns {Boolean|null} `null` when the process table cannot be read.
     */
    desktopProfileInUse(agent) {
        const
            {harnessType} = agent,
            instanceHome  = deriveAgentInstanceHome({instanceRoot: this.getInstanceRoot(), agentId: agent.id, harnessType}),
            binaries      = [this.getHarnessBinaryPath(harnessType), ...this.harnessGenerationsOf(harnessType).map(({binaryPath}) => binaryPath)],
            seats         = binaries.map(binaryPath => {
                const
                    launch        = deriveHarnessLaunchSpec({harnessType, instanceHome, binaryPath}),
                    launchCommand = this.resolveExecutable(launch.command, process.env.PATH);

                return {launchCommand, launchInterpreter: readShebangLine(launchCommand), profileArg: launch.args.find(arg => arg.startsWith('--user-data-dir=')) ?? null}
            }),
            commands      = (this.processListFn || listProcessCommands)();

        return Array.isArray(commands) ? commands.some(command => seats.some(seat => runsSeatLaunch(command, seat))) : null
    }

    /** @returns {Function} process inspection behind the seat lease. @private */
    getProcessInspectFn() {
        return this.processInspectFn || inspectProcess;
    }

    /** @returns {Function} signal delivery to an adopted seat. @private */
    getProcessSignalFn() {
        return this.processSignalFn || ((pid, signal) => process.kill(pid, signal));
    }

    /** @returns {Function|null} the window read behind the rectangle capture, or `null` where no adapter exists. @private */
    getWindowRectReadFn() {
        return this.windowRectReadFn || (this.windowPlatform === 'darwin' ? pid => readSeatWindowRect(pid) : null);
    }

    /** @returns {Function|null} the window placement behind the restore, or `null` where no adapter exists. @private */
    getWindowRectPlaceFn() {
        return this.windowRectPlaceFn || (this.windowPlatform === 'darwin' ? (pid, rect, options) => placeSeatWindow(pid, rect, options) : null);
    }

    /**
     * @summary Whether the Fleet keeps this seat's window rectangle: a GUI family launched into its own
     * harness home — the lease's seat set, read from the record so an adopted seat qualifies too.
     * @param {Object|null} record
     * @returns {Boolean}
     * @private
     */
    keepsWindowRect(record) {
        return Boolean(record?.instanceHome) && SURVIVING_HARNESS_TYPES.has(record.harnessType)
    }

    /**
     * @summary Logs a single structured warning when a seat window capture or restore is refused by macOS,
     * attaching a System Settings remedy only when the refusal class names its grant (`-25211` Accessibility,
     * `-1743` Automation of System Events).
     * @param {String} seatId
     * @param {'capture'|'restore'} action
     * @param {{reason: String}} refusal
     * @private
     */
    warnWindowRefusal(seatId, action, refusal) {
        const remedy = windowRefusalRemedy(refusal?.reason);

        console.warn(`[FleetLifecycleService] seat '${seatId}' window ${action} refused: ${refusal?.reason}${remedy ? ` (${remedy})` : ''}.`)
    }

    /**
     * @summary Records a GUI seat's window rectangle before the seat is signalled, so the next start can
     * put the window back. A failed or empty read, a macOS Accessibility / AppleEvents refusal (`-25211`,
     * `-1743`, `-10004`), or a minimised or missing window keeps the previous `.neo-fleet-window.json`
     * record intact on disk.
     * @param {Object} record Lifecycle record about to be stopped.
     * @returns {Promise<Object|null>} The recorded rectangle, or `null` when nothing was recorded.
     * @private
     */
    async captureSeatWindow(record) {
        if (!this.keepsWindowRect(record) || record.pid == null) return null;

        const read = this.getWindowRectReadFn();

        if (!read) return null;

        let rect = null;

        try { rect = await read(record.pid) } catch (error) { rect = assistiveAccessRefusal(error) }

        if (isWindowRefusal(rect)) {
            record.windowCapture = {state: 'refused', reason: rect.reason};
            this.warnWindowRefusal(record.id, 'capture', rect);
            return null
        }

        if (!isWindowRect(rect)) return null;

        const failure = writeSeatWindowRecord({instanceHome: record.instanceHome, agentId: record.id, harnessType: record.harnessType, rect});

        record.windowCapture = failure ? {state: 'failed', reason: failure} : {state: 'recorded', rect: {...rect}};

        return failure ? null : rect
    }

    /**
     * @summary Puts a started GUI seat's window back where its record says, once the seat has a window:
     * nothing when the harness restored it itself (`kept`), one placement with a read-back otherwise
     * (`restored`), and a named reason when macOS denies Accessibility / AppleEvents (`-25211`, `-1743`,
     * `-10004`), the frame did not take, or no window appeared (`refused`). The disposition lives on
     * `windowPlacement` and is projected by {@link status}.
     * @param {Object} record Lifecycle record of a seat this server just started.
     * @returns {Promise<Object>} `{state, requested, observed, reason, at}`.
     * @private
     */
    async restoreSeatWindow(record) {
        const placement = record.windowPlacement = {state: 'none', requested: null, observed: null, reason: null, at: null};

        if (!this.keepsWindowRect(record) || record.pid == null) return placement;

        const read = this.getWindowRectReadFn(), place = this.getWindowRectPlaceFn();

        if (!read || !place) return Object.assign(placement, {state: 'unsupported', reason: `no window adapter on ${this.windowPlatform}`});

        const saved = readSeatWindowRecord(record.instanceHome);

        if (!saved) return placement;

        Object.assign(placement, {state: 'pending', requested: {...saved.rect}});

        try {
            const observed = await waitForSeatWindowRect(record.pid, {readFn: read, timeoutMs: this.windowRestoreTimeoutMs, pollMs: this.windowRestorePollMs});

            if (this.processes.get(record.id) !== record || record.state !== 'running') {
                return Object.assign(placement, {state: 'refused', reason: 'the seat stopped before its window appeared', at: new Date().toISOString()})
            }

            if (isWindowRefusal(observed)) {
                this.warnWindowRefusal(record.id, 'restore', observed);
                return Object.assign(placement, {state: 'refused', reason: observed.reason, at: new Date().toISOString()})
            }

            if (!observed) return Object.assign(placement, {state: 'refused', reason: `no window appeared within ${this.windowRestoreTimeoutMs} ms`, at: new Date().toISOString()});

            placement.observed = {...observed};

            if (sameWindowRect(observed, saved.rect)) return Object.assign(placement, {state: 'kept', at: new Date().toISOString()});

            const after = await place(record.pid, saved.rect, {
                instanceHome   : record.instanceHome,
                harnessType    : record.harnessType,
                expectedProcess: {pid: record.pid, startedAt: record.pidStartedAt}
            });

            placement.at = new Date().toISOString();

            if (isWindowRefusal(after)) {
                this.warnWindowRefusal(record.id, 'restore', after);
                return Object.assign(placement, {state: 'refused', reason: after.reason})
            }

            if (isWindowRect(after)) placement.observed = {...after};

            return Object.assign(placement, isWindowRect(after) && sameWindowRect(after, saved.rect)
                ? {state: 'restored'}
                : {state: 'refused', reason: isWindowRect(after) ? 'the window did not take the recorded frame (a display missing, or the frame clamped)' : 'the window could not be placed or read back'})
        } catch (error) {
            const refusal = assistiveAccessRefusal(error);

            if (refusal) {
                this.warnWindowRefusal(record.id, 'restore', refusal);
                return Object.assign(placement, {state: 'refused', reason: refusal.reason, at: new Date().toISOString()})
            }

            return Object.assign(placement, {state: 'refused', reason: error?.message ?? String(error), at: new Date().toISOString()})
        }
    }

    /**
     * @summary Publish a safe, non-running `unavailable` record when Codex Desktop's installed
     * bundle cannot prove its private profile/project/updater contract. This happens before PAT
     * resolution, Bridge-token minting, or spawn; status can therefore distinguish unavailable
     * capability from an ordinary stopped agent without carrying a secret or raw environment.
     * @param {Object} options
     * @private
     */
    publishUnavailable({id, launch, resolvedCommand, authCommand = null, cwd = null, reason}) {
        this.processes.set(id, {
            id,
            child             : null,
            cwd               : cwd ?? null,
            pid               : null,
            state             : 'unavailable',
            startedAt         : null,
            exitCode          : null,
            signal            : null,
            exitedAt          : new Date().toISOString(),
            stderrBytes       : 0,
            harnessType       : null,
            instanceHome      : launch.instanceHome ?? null,
            authHome          : launch.authHome ?? null,
            authCommand,
            electronProfile   : launch.electronProfile ?? null,
            crashpadExecutable: null,
            launchCommand     : resolvedCommand ?? null,
            binaryVersion     : null,
            failureReason     : String(reason),
            cleanupUnresolved : false,
            finalizePromise   : null
        });
    }

    /**
     * @summary Finalize one tracked main-process exit. Ordinary harnesses stop immediately; Codex
     * Desktop enters `stopping` until its exact-profile packaged Crashpad helpers are terminated and
     * a re-scan proves zero. Ambiguous ownership becomes a durable `failed` status rather than a
     * broader kill or a false stopped claim.
     * @param {Object} record Tracked lifecycle record.
     * @param {Object} exit `{code, signal}` from the child.
     * @returns {Promise<void>}
     * @private
     */
    finalizeExitedProcess(record, {code, signal}) {
        if (record.finalizePromise) return record.finalizePromise;

        clearTimeout(record.openCodeBootstrapTimer);
        record.openCodeBootstrapTimer = null;
        if (record.wakeRoute) {
            let reason = record.wakeRoute.state === 'starting'
                ? 'OpenCode server exited before the wake route became ready'
                : 'OpenCode server exited; wake route unavailable';

            try {
                fs.rmSync(record.wakeRoute.envelopePath, {force: true});
            } catch {
                reason += '; stale envelope cleanup failed';
            }

            record.wakeRoute.state     = 'degraded';
            record.wakeRoute.reason    = reason;
            record.wakeRoute.port      = null;
            record.wakeRoute.sessionId = null;
            record.wakeRoute.projectId = null;
        }

        record.exitCode = code;
        record.signal   = signal;
        record.exitedAt = new Date().toISOString();
        record.child    = null;

        this.revokeProcessAdmission(record);
        this.removeSeatLease(record);

        if (!record.electronProfile) {
            record.state           = 'stopped';
            record.exitReason      = record.stopRequested ? null : this.readExitReasonFor(record);
            this.persistRuntimeState(record);
            record.finalizePromise = Promise.resolve();
            return record.finalizePromise;
        }

        // Only an adopted Codex Desktop seat can lack its helper proof (Start refuses without one):
        // its helpers' cleanup cannot be shown, so it is never reported as a clean stop.
        if (!record.crashpadExecutable) {
            record.state             = 'failed';
            record.exitReason        = null;
            record.cleanupUnresolved = true;
            record.failureReason     = 'Codex Desktop helper cleanup cannot be proven: the installed bundle no longer names its Crashpad helper';
            this.persistRuntimeState(record);
            record.finalizePromise   = Promise.resolve();
            return record.finalizePromise;
        }

        return this.finalizeCodexDesktopHelpers(record);
    }

    /**
     * @summary Run or retry the helper-only finalization for a Desktop record whose main has exited.
     * A transient ambiguous scan remains a durable failed state, but a later `stop()` or `start()` can
     * re-run the exact same profile/executable proof and clear `cleanupUnresolved` only after zero residuals.
     * @param {Object} record Tracked Codex Desktop lifecycle record.
     * @returns {Promise<void>}
     * @private
     */
    finalizeCodexDesktopHelpers(record) {
        record.state           = 'stopping';
        record.finalizePromise = Promise.resolve()
            .then(() => this.getCodexDesktopCleanup()({
                electronProfile   : record.electronProfile,
                crashpadExecutable: record.crashpadExecutable
            }))
            .then(() => {
                record.state             = 'stopped';
                record.exitReason        = record.stopRequested ? null : this.readExitReasonFor(record);
                record.failureReason     = null;
                record.cleanupUnresolved = false;
            })
            .catch(error => {
                const words = failureWords(error, `the Codex Desktop helper cleanup of agent '${record.id}' failed`, CODEX_CLEANUP_CALLERS);

                record.state             = 'failed';
                record.exitReason        = null;
                record.failureReason     = words ? `Codex Desktop helper cleanup failed: ${words}` : 'Codex Desktop helper cleanup failed; the Fleet log names the cause';
                record.cleanupUnresolved = true;
            }).then(() => { this.persistRuntimeState(record) });

        return record.finalizePromise;
    }

    /** @returns {Function} installed-bundle capability probe. @private */
    getCodexDesktopCapabilityProbe() {
        return this.codexDesktopCapabilityProbeFn || probeCodexDesktopCapabilities;
    }

    /** @returns {Function} installed Antigravity fingerprint probe. @private */
    getAntigravityRuntimeProbeFn() {
        return this.antigravityRuntimeProbeFn || probeAntigravityRuntime;
    }

    /** @returns {Function} exact-profile post-exit cleanup. @private */
    getCodexDesktopCleanup() {
        return this.codexDesktopCleanupFn || cleanupCodexDesktopCrashpad;
    }

    /**
     * Resolve the launch spec for an agent — command + args + per-agent launch env.
     *
     * **Normal form — curated intent:** no `metadata.launch` + a templated `harnessType` ⇒ the spec
     * is derived internally: {@link Neo.ai.services.fleet.deriveAgentInstanceHome} keys an isolated
     * instance home (by agent **id**, never `githubUsername`) under {@link getInstanceRoot}, and
     * {@link Neo.ai.services.fleet.deriveHarnessLaunchSpec} maps it onto the family template with
     * the {@link getHarnessBinaryPath}-resolved binary. Nothing registry-authored is executed —
     * `harnessType` stays classification. An untemplated `harnessType` with no launch spec throws
     * (fail-closed; this service never guesses a brittle command).
     *
     * **SECURITY STOP-LINE — the raw-launch compatibility path:** an explicit `metadata.launch =
     * {command, args, env}` is honored as-is, but it executes an ARBITRARY command in a
     * credential-bearing child (the PAT + Bridge token ride that env). It is a Brain/operator-only
     * COMPATIBILITY surface and must NEVER become the Body-reachable normal form — a pane-supplied
     * command string would be remote code execution with credentials attached.
     *
     * The optional `launch.env` (a plain Object of string values) is shape-validated here; {@link
     * start} merges it onto the child env BEFORE the reserved injections (reserved keys always win)
     * and rejects any reserved-key collision fail-fast.
     * @param {Object} agent
     * @param {Object} [opts] Start options; the final provisioned `cwd` is launch input for
     *                        `codex-desktop` and the owner directory for Fleet-managed OpenCode.
     * @param {String} [opts.serverPassword] Supervisor-generated OpenCode server credential.
     * @returns {{command: String, args: String[], env: Object}}
     * @private
     */
    resolveLaunch(agent, opts = {}) {
        const launch = agent.metadata?.launch;

        if (!launch) {
            // Curated-intent fallback: classification (harnessType) + the config-resolved instance
            // root / binary path decide the launch — the registry payload contributes no command.
            const
                proof      = opts.remoteMcpCapability,
                binaryPath = proof === undefined
                    ? this.getHarnessBinaryPath(agent.harnessType)
                    : proof?.launchBinaryPath;

            if (proof !== undefined &&
                (proof?.harnessType !== agent.harnessType || !path.isAbsolute(binaryPath || ''))) {
                throw new Error(`FleetLifecycleService: agent '${agent.id}' received an invalid remote MCP capability proof for harnessType '${agent.harnessType}'.`)
            }
            if (!binaryPath) {
                throw new Error(`FleetLifecycleService: agent '${agent.id}' (harnessType '${agent.harnessType}') has no launch template. Use a templated harnessType, or have the Brain/operator set a launch override via FleetRegistryService.setLaunchOverride.`);
            }
            if (agent.harnessType === 'claude-desktop' && (typeof opts.cwd !== 'string' || !path.isAbsolute(opts.cwd))) {
                throw new Error("FleetLifecycleService.start: 'cwd' must be an absolute provisioned checkout for claude-desktop.")
            }
            const instanceHome = deriveAgentInstanceHome({instanceRoot: this.getInstanceRoot(), agentId: agent.id, harnessType: agent.harnessType});
            return {
                ...deriveHarnessLaunchSpec({
                    harnessType    : agent.harnessType,
                    instanceHome,
                    binaryPath,
                    cwd            : opts.cwd,
                    model          : agent.model,
                    reasoningEffort: agent.reasoningEffort,
                    serverPassword : opts.serverPassword
                }),
                // carried for observability: `status` computes the live per-home authRequired from it
                instanceHome
            };
        }

        if (!launch.command) {
            throw new Error(`FleetLifecycleService: agent '${agent.id}' (harnessType '${agent.harnessType}') has no launch spec. Set metadata.launch = {command, args}.`);
        }

        const env = launch.env ?? {};
        if (typeof env !== 'object' || Array.isArray(env)) {
            throw new Error(`FleetLifecycleService: agent '${agent.id}' has an invalid metadata.launch.env — expected a plain Object of string values.`);
        }
        for (const [key, value] of Object.entries(env)) {
            if (PROTO_ENV_KEYS.includes(key)) {
                throw new Error(`FleetLifecycleService: agent '${agent.id}' has an invalid metadata.launch.env — prototype-mutating key '${key}' is rejected (JSON-parsed own keys survive into the merge; assigning them would mutate the prototype chain, never define an env var).`);
            }
            if (typeof value !== 'string') {
                throw new Error(`FleetLifecycleService: agent '${agent.id}' has an invalid metadata.launch.env — '${key}' must map to a String value.`);
            }
        }

        return {command: launch.command, args: Array.isArray(launch.args) ? launch.args : [], env, instanceHome: null};
    }

    /**
     * @summary Resolve the Fleet-owned OpenCode session directory to one existing canonical
     * checkout. The supervisor creates the top-level session against this exact directory and
     * rejects any response that names another one; an inherited or relative cwd would make session
     * ownership ambiguous.
     * @param {*} cwd Requested managed checkout.
     * @param {String} id Agent id for the named error.
     * @returns {String} Canonical absolute directory.
     * @private
     */
    resolveOpenCodeOwnerDirectory(cwd, id) {
        if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
            throw new Error(`FleetLifecycleService.start: Fleet-managed OpenCode agent '${id}' requires an absolute provisioned cwd for owner-session binding.`);
        }

        try {
            return fs.realpathSync(cwd);
        } catch {
            throw new Error(`FleetLifecycleService.start: Fleet-managed OpenCode agent '${id}' requires an existing provisioned cwd for owner-session binding.`);
        }
    }

    /**
     * @summary Drain the supervised OpenCode server stdout and consume exactly its complete
     * loopback listening-banner line. The first valid port starts the Fleet-owned session bootstrap;
     * no session-list or child-session discovery exists in this path.
     * @param {Object} record Tracked OpenCode lifecycle record.
     * @param {Object} options
     * @param {Object} options.env Exact child env, including env-only server credentials.
     * @returns {void}
     * @private
     */
    observeOpenCodeWakeBootstrap(record, {env}) {
        let buffer = '';

        record.openCodeBootstrapTimer = setTimeout(() => {
            this.degradeOpenCodeWakeRoute(record, 'OpenCode listening banner was not observed before the bootstrap deadline');
        }, this.openCodeBootstrapTimeoutMs);
        record.openCodeBootstrapTimer.unref?.();

        record.child?.stdout?.on?.('data', chunk => {
            if (record.openCodeBootstrapStarted || record.wakeRoute?.state !== 'starting') return;

            buffer += String(chunk);

            let newlineIndex;
            while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
                buffer     = buffer.slice(newlineIndex + 1);

                const match = /^opencode server listening on http:\/\/127\.0\.0\.1:(\d+)$/.exec(line);
                if (!match) continue;

                const port = Number(match[1]);
                if (!Number.isInteger(port) || port < 1 || port > 65535) {
                    this.degradeOpenCodeWakeRoute(record, 'OpenCode listening banner carried an invalid loopback port');
                    return;
                }

                record.openCodeBootstrapStarted = true;
                record.wakeRoute.port            = port;
                clearTimeout(record.openCodeBootstrapTimer);
                record.openCodeBootstrapTimer = null;
                void this.bootstrapOpenCodeWakeRoute(record, {env, port});
                return;
            }

            // The banner is short. Retain only the last partial line so untrusted/noisy stdout can
            // never become an unbounded record; the listener still drains every byte.
            if (buffer.length > 4096) buffer = buffer.slice(-4096);
        });
    }

    /**
     * @summary Create the Fleet-owned top-level OpenCode session and invoke the already-generated
     * atomic wake-envelope hook with its exact authority tuple.
     *
     * Ordering is strict: listening banner → `POST /api/session?directory=…` with no parent id →
     * validate `{id,projectID,directory,parentID}` → hook. Any failure removes the exact envelope
     * and leaves the process running with a degraded route; no session-list fallback exists.
     * @param {Object} record Tracked OpenCode lifecycle record.
     * @param {Object} options
     * @param {Object} options.env Exact child env, including env-only server credentials.
     * @param {Number} options.port Parsed loopback server port.
     * @returns {Promise<void>}
     * @private
     */
    async bootstrapOpenCodeWakeRoute(record, {env, port}) {
        const route = record.wakeRoute;
        let   stage = 'session creation';

        try {
            const
                url           = new URL(`http://127.0.0.1:${port}/api/session`),
                authorization = 'Basic ' + Buffer.from(
                    `${env.OPENCODE_SERVER_USERNAME}:${env.OPENCODE_SERVER_PASSWORD}`
                ).toString('base64');

            url.searchParams.set('directory', route.directory);

            const response = await this.getFetchFn()(url, {
                method : 'POST',
                headers: {
                    'content-type' : 'application/json',
                    'authorization': authorization
                },
                body    : '{}',
                redirect: 'error',
                signal  : AbortSignal.timeout(5000)
            });

            if (!response?.ok) {
                throw new Error('session creation returned a non-success status');
            }

            stage = 'session response validation';

            const raw     = await response.json(),
                  session = raw?.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : raw;
            if (!session?.id || typeof session.id !== 'string' || !session?.projectID || typeof session.projectID !== 'string' ||
                (session.directory ?? session.location?.directory) !== route.directory || session.parentID != null
            ) {
                throw new Error('session creation returned an invalid owner tuple');
            }

            // A stopped/replaced record cannot publish a route after its async creation returned.
            if (this.processes.get(record.id) !== record || record.state !== 'running') return;

            stage = 'wake-envelope hook';

            const args = [
                route.hookPath,
                '--data-home', record.instanceHome,
                '--port', String(port),
                '--session-id', session.id,
                '--project-id', session.projectID,
                '--directory', route.directory
            ];
            // The generated hook needs only benign process-runtime vars, the seat identity it stamps
            // into the envelope (it refuses to run without one), and its own server credential pair.
            // Repository/MCP/Bridge credentials belong to the harness child and must not fan out here.
            const hookEnv = {};

            for (const key of AMBIENT_ENV_ALLOWLIST) {
                if (env[key] !== undefined) hookEnv[key] = env[key];
            }
            if (process.versions?.electron) {
                hookEnv.ELECTRON_RUN_AS_NODE = '1';
            }
            hookEnv[AGENT_IDENTITY_ENV_VAR]  = env[AGENT_IDENTITY_ENV_VAR];
            hookEnv.OPENCODE_SERVER_USERNAME = env.OPENCODE_SERVER_USERNAME;
            hookEnv.OPENCODE_SERVER_PASSWORD = env.OPENCODE_SERVER_PASSWORD;

            await new Promise((resolve, reject) => {
                try {
                    this.getOpenCodeHookExecFileFn()(
                        process.execPath,
                        args,
                        {cwd: route.directory, env: hookEnv, timeout: 5000},
                        error => error ? reject(error) : resolve()
                    );
                } catch (error) {
                    reject(error);
                }
            });

            stage = 'wake-envelope verification';
            if (this.processes.get(record.id) !== record || record.state !== 'running') {
                fs.rmSync(route.envelopePath, {force: true});
                return;
            }
            this.verifyOpenCodeWakeEnvelope(record, {
                port,
                sessionId: session.id,
                projectId: session.projectID,
                env
            });

            route.state     = 'ready';
            route.reason    = null;
            route.sessionId = session.id;
            route.projectId = session.projectID;
            record.failureReason = null;
        } catch (error) {
            console.warn(`[FleetLifecycleService] OpenCode wake bootstrap failed for '${record.id}' during ${stage}: ${error?.message ?? String(error)}`);
            try {
                fs.rmSync(route.envelopePath, {force: true});
            } catch {
                stage += ' and envelope cleanup';
            }
            this.degradeOpenCodeWakeRoute(record, `OpenCode wake bootstrap failed during ${stage}`);
        }
    }

    /**
     * @summary Verify the generated hook actually published the exact owner tuple, credentials, and
     * 0600 mode before declaring the wake route ready.
     * @param {Object} record Tracked OpenCode lifecycle record.
     * @param {Object} expected Expected authority and coordinate fields.
     * @returns {void}
     * @throws {Error} On any missing, malformed, mismatched, or over-permissive envelope.
     * @private
     */
    verifyOpenCodeWakeEnvelope(record, {port, sessionId, projectId, env}) {
        const
            envelope = JSON.parse(fs.readFileSync(record.wakeRoute.envelopePath, 'utf8')),
            mode     = fs.statSync(record.wakeRoute.envelopePath).mode & 0o777;

        if (envelope.hostname !== '127.0.0.1' ||
            envelope.port !== port ||
            envelope.sessionId !== sessionId ||
            envelope.projectId !== projectId ||
            envelope.directory !== record.wakeRoute.directory ||
            envelope.username !== env.OPENCODE_SERVER_USERNAME ||
            envelope.password !== env.OPENCODE_SERVER_PASSWORD ||
            mode !== 0o600
        ) {
            throw new Error('generated OpenCode wake envelope did not preserve the owner tuple');
        }
    }

    /**
     * @summary Mark the OpenCode wake route degraded without stopping its supervised server. The
     * reason is lifecycle-owned and bounded; raw child/fetch/hook output never reaches status.
     * @param {Object} record Tracked lifecycle record.
     * @param {String} reason Safe reason.
     * @returns {void}
     * @private
     */
    degradeOpenCodeWakeRoute(record, reason) {
        clearTimeout(record.openCodeBootstrapTimer);
        record.openCodeBootstrapTimer = null;

        if (!record.wakeRoute || record.wakeRoute.state === 'ready') return;

        record.wakeRoute.state  = 'degraded';
        record.wakeRoute.reason = String(reason).slice(0, 240);
        record.failureReason    = record.wakeRoute.reason;
    }

    /**
     * @summary Resolve the root the harness homes are derived under: the `instanceRoot` field when
     * explicitly injected (the test/tenant override seam), else the AiConfig `fleet.agentsRoot`
     * leaf — the SSOT that owns the default AND its env binding (`NEO_FLEET_AGENTS_ROOT`), per the
     * config-is-SSOT contract: this service never re-derives from `process.env` and holds no hidden
     * default.
     * @returns {String}
     */
    getInstanceRoot() {
        return this.instanceRoot || AiConfig.fleet.agentsRoot;
    }

    /**
     * @summary Resolve every curated seat's enabled resident MCP child-env envelope at Start.
     * Remote MC/KB, on a tenant or on the plane the Fleet serves, need only their separately resolved
     * bearer. Invalid placement refuses before provisioning; no ambient config or credential is
     * silently inherited.
     * @param {Object} agent Fleet definition.
     * @param {Object} [options]
     * @param {Boolean} [options.remote] Whether the seat reaches MC/KB remotely, as the start placed
     *     it; omitted, only a tenant row does.
     * @returns {Object<String,Object<String,String>>} Per-server child environment, not an artifact.
     */
    resolveResidentMcpEnvironment(agent, options) {
        return this.captureResidentMcpInputs(agent, {...options, bind: false}).environment;
    }

    /**
     * @summary Capture the export used by preparation and optionally bind later reads to that same source.
     * @param {Object} agent Original Fleet definition.
     * @param {Object} [options]
     * @param {Boolean} [options.remote] Existing placement choice for this Start.
     * @param {Boolean} [options.bind=true] False retains the ordinary transient-export API.
     * @returns {Object} Transient `{environment,owners}`; owners retain only metadata and callbacks.
     */
    captureResidentMcpInputs(agent, {remote = agent.mcpTarget?.kind === 'tenant', bind = true} = {}) {
        const environment = {}, owners = {};
        if (agent.metadata?.launch) return {environment, owners};
        const matrix = resolveMcpMatrix(agent.mcpServers, mcpCatalogFor(agent.forge));
        for (const {key} of MCP_SERVERS) {
            if (!matrix[key] || (remote && REMOTE_MCP_SERVER_KEYS.has(key))) continue;
            const current = this.readResidentMcpInput(key);
            environment[key] = current.env;
            if (bind) {
                owners[key] = createResidentMcpInputOwner({binding: current.binding, names: Object.keys(current.env),
                    read: () => this.readResidentMcpInput(key)});
            }
        }
        return {environment, owners};
    }

    /**
     * @summary Read the existing resolved config export and classify its server, plane and provider owners.
     * @param {String} key Fixed MCP catalog key.
     * @returns {Object} `{env,binding}`; only binding may enter durable custody.
     */
    readResidentMcpInput(key) {
        const descriptor    = MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[key];
        const providerSlots = descriptor.providerCredentialEnv || {};
        const envNames      = descriptor.runtimeEnv.filter(name => !SEAT_ENV.has(name) && !Object.values(providerSlots).includes(name));
        if (descriptor.providerCredentialEnv) {
            for (const provider of [AiConfig.modelProvider, AiConfig.embeddingProvider]) {
                if (providerSlots[provider]) envNames.push(providerSlots[provider]);
            }
        }
        const config = {
            'memory-core'    : memoryCoreConfig, 'knowledge-base': knowledgeBaseConfig, 'neural-link': neuralLinkConfig,
            'github-workflow': githubWorkflowConfig, 'gitlab-workflow': gitlabWorkflowConfig
        }[key];
        const values = this.residentMcpEnvSource ? this.residentMcpEnvSource(key) : config.exportEnv({envNames, includePlaneMembers: true});
        if (!values || typeof values !== 'object' || Array.isArray(values) || !path.isAbsolute(values.NEO_PLANE_DATA_ROOT || '')) {
            throw new Error(`FleetLifecycleService: '${key}' has no placed resident MCP environment.`);
        }
        return {env: {...values}, binding: {version: 1, kind: 'resident-config', server: key,
            plane    : {id: values.NEO_PLANE_ID, dataRoot: values.NEO_PLANE_DATA_ROOT},
            providers: {model: descriptor.providerCredentialEnv ? config.modelProvider : null,
                embedding: descriptor.providerCredentialEnv ? config.embeddingProvider : null,
                ask      : key === 'knowledge-base' ? config.askSynthesis.provider : null}}};
    }

    /**
     * @summary Resolve the harness binary path for one harness family: the `harnessBinaryPaths`
     * field entry when explicitly injected (the test/tenant override seam), else the family's
     * AiConfig `fleet.harnessBinaries.*` leaf — the SSOT owning the default and its env binding
     * (`NEO_FLEET_CODEX_BIN` / `NEO_FLEET_CODEX_DESKTOP_BIN` / `NEO_FLEET_CLAUDE_CODE_BIN` /
     * `NEO_FLEET_CLAUDE_DESKTOP_BIN` / `NEO_FLEET_ANTIGRAVITY_BIN` /
     * `NEO_FLEET_KIMI_CODE_BIN` / `NEO_FLEET_OPENCODE_BIN`). The codex leaf default is the
     * ChatGPT-app-bundled CLI, which updates with its app, so production fleets pin the leaf;
     * `status().binaryVersion` surfaces what actually ran. The app-bundle families default to
     * their macOS bundle MAIN binaries (directly spawnable — never an `open -n` launcher). An
     * untemplated family resolves `null` — {@link resolveLaunch} fails loud rather than guessing.
     * @param {String} harnessType
     * @returns {String|null}
     */
    getHarnessBinaryPath(harnessType) {
        const leafKey = HARNESS_BINARY_LEAF_KEYS[harnessType];

        return this.harnessBinaryPaths?.[harnessType] || (leafKey ? AiConfig.fleet.harnessBinaries[leafKey] : null);
    }

    /**
     * @summary Whether a GUI family starts its seats from admitted harness generations, and why not when the
     * host decided: its `fleet.harnessGenerations` leaf (unless `harnessGenerationOptIns` overrides it), then
     * its host gate. A host that does not let the family's seats run generations (Claude Desktop without its
     * updater policy) leaves the family to the vendor's own updater, and its seats start from the installed bundle.
     * @param {String} harnessType
     * @returns {{optedIn: Boolean, reason: String|null}} `reason` is the host gate's.
     * @private
     */
    harnessGenerationOwnership(harnessType) {
        const leafOn = Object.hasOwn(HARNESS_GENERATION_FAMILIES, harnessType) &&
            (this.harnessGenerationOptIns?.[harnessType] ?? AiConfig.fleet.harnessGenerations[HARNESS_BINARY_LEAF_KEYS[harnessType]]) === true;

        if (!leafOn) return {optedIn: false, reason: null};

        const {ready, reason} = (this.harnessHostGate || readHarnessHostGate)({family: harnessType});

        return {optedIn: ready, reason: ready ? null : reason}
    }

    /**
     * @summary Whether a GUI family starts its seats from admitted harness generations
     * ({@link harnessGenerationOwnership}).
     * @param {String} harnessType
     * @returns {Boolean}
     * @private
     */
    harnessGenerationsOptedIn(harnessType) {
        return this.harnessGenerationOwnership(harnessType).optedIn
    }

    /**
     * @summary The harness-generation store calls: the injected seam, else the engine's.
     * @returns {Object}
     * @private
     */
    getHarnessGenerationStore() {
        return this.harnessGenerationStore || HARNESS_GENERATION_STORE;
    }

    /**
     * @summary The harness-generation store root: the override, else the `fleet.harnessGenerations.root` leaf.
     * @returns {String}
     * @private
     */
    getHarnessGenerationRoot() {
        return this.harnessGenerationRoot || AiConfig.fleet.harnessGenerations.root;
    }

    /**
     * @summary What the Fleet's background acquisition needs for one GUI family, from the same reads a Start
     * makes: whether the family starts its seats from admitted generations (and the host's reason when it does
     * not), the store root, and the installed `.app` that serves as the vendor feed's reference bundle until a
     * generation is selected.
     * @param {String} harnessType
     * @returns {{optedIn: Boolean, reason: String|null, root: String, installedBundle: String|null}}
     */
    harnessAcquisitionContext(harnessType) {
        return {
            ...this.harnessGenerationOwnership(harnessType),
            root           : this.getHarnessGenerationRoot(),
            installedBundle: appBundleOf(this.getHarnessBinaryPath(harnessType))
        }
    }

    /**
     * @summary A GUI family's admitted generations whose copy is present, newest first, whether or not the
     * family opts in now: a seat started while it did still runs from one. Empty for every other family.
     * @param {String} harnessType
     * @returns {Object[]} `{family, id, appBundle, binaryPath, shortVersion, buildVersion}` each.
     * @private
     */
    harnessGenerationsOf(harnessType) {
        if (!Object.hasOwn(HARNESS_GENERATION_FAMILIES, harnessType)) return [];

        return this.getHarnessGenerationStore().list({root: this.getHarnessGenerationRoot(), family: harnessType})
            .map(generation => ({family: harnessType, ...generation}))
    }

    /**
     * @summary Retires the family's admitted generations nothing holds (`retireHarnessGenerations`). The
     * store reads {@link heldHarnessGenerations} on its admission chain, in the step that removes, so a pin
     * published while the retirement waits keeps its copy. Ownership it cannot prove keeps everything, and
     * the result names the seat.
     * @param {String} harnessType
     * @returns {Promise<{retired: String[], kept: String[], reason?: String}>}
     */
    async retireHarnessGenerations(harnessType) {
        if (!Object.hasOwn(HARNESS_GENERATION_FAMILIES, harnessType)) return {retired: [], kept: []};

        return this.getHarnessGenerationStore().retire({root: this.getHarnessGenerationRoot(), family: harnessType,
            held: () => this.heldHarnessGenerations(harnessType)})
    }

    /**
     * @summary The family's generation ids the seat lifecycle holds now: every seat record's pin and every
     * pin a lease of the family's seats declares on disk, so a seat this server has not adopted yet keeps
     * its build too. A lease declares no pin only by omitting the key, as the Fleet writes it for a seat
     * launched without a generation.
     * @param {String} harnessType
     * @returns {Set<String>}
     * @throws {Error} Naming the seat whose hold cannot be proved: a pending Start, which selects its build
     *     before its record pins it, an unreadable lease, or a lease that is not the seat's own or pins no
     *     generation id.
     * @private
     */
    heldHarnessGenerations(harnessType) {
        const [pending] = this.pendingStarts.keys();

        if (pending) throw new Error(`a Start of seat '${pending}' is pending`);

        const held = new Set();

        for (const {harnessGeneration} of this.processes.values()) {
            if (harnessGeneration?.family === harnessType) held.add(harnessGeneration.generationId)
        }

        for (const {id} of this.getRegistry().listAgents?.() ?? []) {
            if (this.getRegistry().getDefinition(id)?.harnessType !== harnessType) continue;

            const leasePath = path.join(deriveAgentInstanceHome({instanceRoot: this.getInstanceRoot(), agentId: id, harnessType}), SEAT_LEASE_FILE);
            let lease;

            try {
                lease = JSON.parse(fs.readFileSync(leasePath, 'utf8'))
            } catch (error) {
                if (error?.code === 'ENOENT') continue;
                throw new Error(`the lease of seat '${id}' could not be read`)
            }

            if (lease?.agentId === id && !Object.hasOwn(lease, 'harnessGenerationId')) continue;

            if (lease?.agentId !== id || !isHarnessGenerationId(lease.harnessGenerationId)) {
                throw new Error(`the lease of seat '${id}' does not prove its harness generation`)
            }

            held.add(lease.harnessGenerationId)
        }

        return held
    }

    /**
     * @summary The generation an opted-in family's next Start launches, admitting nothing: its newest admitted
     * generation, or `null` when the family has not opted in or its host leaves it to the vendor's updater.
     * A Start reaches it through {@link resolveHarnessGeneration}, which bootstraps a family that holds none
     * from its installed build.
     * @param {String} harnessType
     * @returns {Object|null} One of {@link harnessGenerationsOf}.
     * @throws {Error} When the family opted in and holds no admitted generation; it names the latest rejection.
     */
    selectedHarnessGeneration(harnessType) {
        if (!this.harnessGenerationsOptedIn(harnessType)) return null;

        const [selected] = this.harnessGenerationsOf(harnessType);

        if (!selected) {
            const latest = this.getHarnessGenerationStore().readLedger({root: this.getHarnessGenerationRoot(), family: harnessType}).rejected.at(-1);

            throw new Error(`FleetLifecycleService: '${harnessType}' starts from admitted harness generations and has none` +
                `${latest ? `; the latest rejection: ${latest.reason}` : ''}.`)
        }

        return selected
    }

    /**
     * @summary {@link selectedHarnessGeneration} after admission. The installed build, the `.app` around the
     * family's `harnessBinaries` path, only bootstraps: it goes through admission while the family holds no
     * generation, once per version and process. After that the Fleet's acquisition is the family's only source,
     * so an older installed bundle never displaces a newer admitted build. An opted-in Start never falls back
     * to the installed bundle; a family its host leaves to the vendor's updater admits nothing at all.
     * @param {String} harnessType
     * @returns {Promise<Object|null>}
     * @throws {Error} As {@link selectedHarnessGeneration}.
     */
    async resolveHarnessGeneration(harnessType) {
        if (!this.harnessGenerationsOptedIn(harnessType)) return null;

        const
            store     = this.getHarnessGenerationStore(),
            root      = this.getHarnessGenerationRoot(),
            installed = appBundleOf(this.getHarnessBinaryPath(harnessType));

        if (installed && fs.existsSync(installed) && !this.harnessGenerationsOf(harnessType).length) {
            const
                {shortVersion, buildVersion} = store.readBundleInfo(installed),
                attempt                      = [root, harnessType, shortVersion, buildVersion].join('\0');

            // a ledger entry whose copy is gone does not count: admission restores the copy under the same id
            if (!this.harnessGenerationAttempts.has(attempt)) {
                const admission = store.materialize({root, family: harnessType, sourceBundle: installed, source: 'installed'});

                this.harnessGenerationAttempts.set(attempt, admission);
                admission.catch(() => this.harnessGenerationAttempts.delete(attempt))
            }
            await this.harnessGenerationAttempts.get(attempt)
        }

        return this.selectedHarnessGeneration(harnessType)
    }

    /**
     * @summary The family's newest admitted generation whose copy is present and that a bound Start proved: the
     * build a refused binding retries on.
     * @param {String} harnessType
     * @returns {Object|null} One of {@link harnessGenerationsOf}.
     */
    newestProvenHarnessGeneration(harnessType) {
        return this.harnessGenerationsOf(harnessType).find(generation => generation.provenAt) ?? null
    }

    /**
     * @summary Records, best-effort, that a Start bound on `generation`: its first bound Start proves it. A
     * store that cannot record it costs the Start nothing, and the next bound Start records it.
     * @param {Object|undefined} generation A capability's `harnessGeneration` pin, `{family, generationId}`.
     * @returns {Promise<void>}
     * @private
     */
    async markHarnessGenerationProven(generation) {
        if (!generation) return;

        try {
            await this.getHarnessGenerationStore().markProven({root: this.getHarnessGenerationRoot(), family: generation.family, id: generation.generationId})
        } catch (error) {
            console.warn(`[FleetLifecycleService] the bound Start on ${generation.family} generation ${String(generation.generationId).slice(0, 12)} ` +
                `could not be recorded as its proof: ${error.message}`)
        }
    }

    /**
     * @summary Whether a refused Antigravity binding earns one retry, and on which build. It does when the code
     * counts against a build (`classifyBindingRefusal`), the refused generation is unproven, and the family holds
     * a proven one: the same seat on the newest proven generation is what makes the refusal the build's. A retry
     * runs a proven generation, so its own refusal never earns another.
     * @param {Error} error A Start's error; only `ANTIGRAVITY_BINDING_FAILED` carrying `harnessBindingRefusal` qualifies.
     * @returns {Object|null} `{family, refusedGenerationId, code, weight, generationId}`, for
     *     {@link resolveAntigravityStartContext} and then {@link recordHarnessBindingRefusal}.
     */
    harnessBindingRetry(error) {
        const refusal = error?.code === 'ANTIGRAVITY_BINDING_FAILED' ? error.harnessBindingRefusal : null;

        if (refusal?.family !== 'antigravity') return null;

        const weight = classifyBindingRefusal(refusal.code);

        if (weight === 'uncounted') return null;

        const
            refused = this.harnessGenerationsOf(refusal.family).find(({id}) => id === refusal.generationId),
            proven  = this.newestProvenHarnessGeneration(refusal.family);

        if (!refused || refused.provenAt || !proven) return null;

        const retry = Object.freeze({family: refusal.family, refusedGenerationId: refused.id, code: refusal.code, weight, generationId: proven.id});

        this.harnessBindingRetries.add(retry);
        return retry
    }

    /**
     * @summary Counts a refused binding against its build once the retry on the proven generation bound
     * (`recordHarnessGenerationBindingRefusal`), and logs the outcome. Best-effort: the seat already runs.
     * @param {Object} retry A retry {@link harnessBindingRetry} granted.
     * @returns {Promise<{rejected: Boolean}|null>} `null` for a retry this service did not grant, or a store failure.
     */
    async recordHarnessBindingRefusal(retry) {
        if (!this.harnessBindingRetries.has(retry)) return null;

        const refused = String(retry.refusedGenerationId).slice(0, 12);

        try {
            const result = await this.getHarnessGenerationStore().recordBindingRefusal({root: this.getHarnessGenerationRoot(),
                family: retry.family, id: retry.refusedGenerationId, code: retry.code, weight: retry.weight});

            console.warn(`[FleetLifecycleService] ${retry.family} generation ${refused} refused binding (${retry.code}) where proven ` +
                `${String(retry.generationId).slice(0, 12)} bound; it is ${result.rejected ? 'rejected' : 'kept'}.`);
            return result
        } catch (error) {
            console.warn(`[FleetLifecycleService] the binding refusal of ${retry.family} generation ${refused} could not be recorded: ${error.message}`);
            return null
        }
    }

    /**
     * @summary The binaries a seat launched from a generation runs, in the shape of a capability proof: the
     * generation's main binary, the bundled Codex CLI from the same copy for Codex Desktop (the main binary
     * for every other family), and the pin its lifecycle record carries.
     * @param {String} harnessType
     * @param {Object} generation One of {@link harnessGenerationsOf}.
     * @returns {{harnessType: String, binaryPath: String, launchBinaryPath: String, harnessGeneration: Object}}
     *     `harnessGeneration` is `{family, generationId, shortVersion, buildVersion}`.
     */
    harnessGenerationLaunch(harnessType, generation) {
        return {
            harnessType,
            binaryPath       : harnessType === 'codex-desktop' ? this.harnessGenerationBinaryPath(generation, 'codex') : generation.binaryPath,
            launchBinaryPath : generation.binaryPath,
            harnessGeneration: {family: harnessType, generationId: generation.id, shortVersion: generation.shortVersion, buildVersion: generation.buildVersion}
        }
    }

    /**
     * @summary A family binary inside an admitted generation: the path the configured binary has inside the
     * installed `.app`, re-rooted at the generation's copy. This is how a Codex Desktop seat's app and its
     * bundled CLI come from one build.
     * @param {Object} generation One of {@link harnessGenerationsOf}.
     * @param {String} binaryFamily The family whose `harnessBinaries` path is re-rooted (`codex` for the CLI).
     * @returns {String}
     * @throws {Error} When that configured binary lies outside the installed bundle.
     */
    harnessGenerationBinaryPath(generation, binaryFamily) {
        const
            configured = this.getHarnessBinaryPath(binaryFamily),
            installed  = appBundleOf(configured);

        if (!installed || path.basename(installed) !== path.basename(generation.appBundle)) {
            throw new Error(`FleetLifecycleService: the '${binaryFamily}' binary '${configured}' is not inside the installed ` +
                `${path.basename(generation.appBundle)}, so it cannot come from the ${generation.family} generation.`)
        }

        return path.join(generation.appBundle, path.relative(installed, configured))
    }

    /**
     * @summary Prove the installed harness can encode Fleet's remote MCP grammar before any repo or
     * home mutation. This is a blocking admission gate, not the later best-effort version surface:
     * each family is checked against the exact grammar Fleet will generate.
     * @param {Object} agent Raw agent definition.
     * @returns {Promise<Object>} Non-secret `{harnessType,binaryPath,launchBinaryPath}` proof. For
     *     Codex Desktop, `binaryPath` is the bundled Codex config consumer and
     *     `launchBinaryPath` is the desktop harness executable; other families use one path for both.
     *     A family that opted in to harness generations proves paths inside its selected generation,
     *     and the proof carries that pin as `harnessGeneration`.
     */
    async assertRemoteMcpCapability(agent, {antigravityStartContext} = {}) {
        if (agent?.harnessType === 'antigravity') {
            const context = antigravityStartContext ?? await this.resolveAntigravityStartContext(agent);

            this.validateAntigravityStartContext(agent, context);

            return context.capability
        }

        const
            {harnessType, id} = agent,
            generation        = await this.resolveHarnessGeneration(harnessType),
            pinned            = generation && this.harnessGenerationLaunch(harnessType, generation),
            binaryFamily      = harnessType === 'codex-desktop' ? 'codex' : harnessType,
            configured        = pinned ? pinned.binaryPath : this.getHarnessBinaryPath(binaryFamily),
            binaryPath        = configured && this.resolveExecutable(configured, process.env.PATH),
            configuredLaunch  = pinned ? pinned.launchBinaryPath : this.getHarnessBinaryPath(harnessType),
            launchBinaryPath  = configuredLaunch && this.resolveExecutable(configuredLaunch, process.env.PATH);

        if (!binaryPath) {
            throw new Error(`FleetLifecycleService.assertRemoteMcpCapability: harness binary '${configured || binaryFamily}' is unavailable for agent '${id}'.`)
        }
        if (!launchBinaryPath) {
            throw new Error(`FleetLifecycleService.assertRemoteMcpCapability: launch binary '${configuredLaunch || harnessType}' is unavailable for agent '${id}'.`)
        }

        const proof = pinned ? {harnessType, binaryPath, launchBinaryPath, harnessGeneration: pinned.harnessGeneration} : {harnessType, binaryPath, launchBinaryPath};

        if (harnessType === 'claude-desktop' || harnessType === 'opencode-desktop') return proof;

        const probe = resolveRemoteMcpCapabilityProbe(harnessType);

        if (!probe) {
            throw new Error(`FleetLifecycleService.assertRemoteMcpCapability: harnessType '${harnessType}' has no remote MCP artifact grammar.`)
        }

        const {args, accepts} = probe;

        let output;

        try {
            output = await this.execForCapability(binaryPath, args)
        } catch {
            throw new Error(`FleetLifecycleService.assertRemoteMcpCapability: installed '${harnessType}' capability probe failed for agent '${id}'.`)
        }

        if (!accepts(output)) {
            throw new Error(`FleetLifecycleService.assertRemoteMcpCapability: installed '${harnessType}' does not expose Fleet's required remote MCP grammar for agent '${id}'.`)
        }

        return proof
    }

    /**
     * @summary Resolve one curated Antigravity Start against a copied benign environment and the
     * installed-runtime fingerprint that has native workspace-MCP evidence. No path, profile, or
     * global config is written here; unsupported or unidentifiable builds refuse before Start. When
     * Antigravity opted in to harness generations, the build is its selected generation, or for a binding
     * retry the newest proven one, and the capability carries the pin as `harnessGeneration`.
     * @param {Object} agent Raw registry definition.
     * @param {Object|null} [retry=null] A retry {@link harnessBindingRetry} granted; nothing else pins a build.
     * @returns {Promise<Object>} `{capability, processEnvironment, registryDirectory}` with no credentials.
     */
    async resolveAntigravityStartContext(agent, retry = null) {
        if (agent?.harnessType !== 'antigravity' || agent.metadata?.launch ||
            !SURVIVING_HARNESS_TYPES.has(agent.harnessType)) {
            throw new Error(`FleetLifecycleService.resolveAntigravityStartContext: agent '${agent?.id || 'unknown'}' is not a curated Antigravity seat.`)
        }

        if (retry !== null && (!this.harnessBindingRetries.has(retry) || this.newestProvenHarnessGeneration('antigravity')?.id !== retry.generationId)) {
            throw new Error('FleetLifecycleService.resolveAntigravityStartContext: a binding retry pins only the newest proven generation it was granted.')
        }

        const processEnvironment = this.snapshotAmbientProcessEnvironment();

        if (!path.isAbsolute(processEnvironment.HOME || '')) {
            throw new Error('FleetLifecycleService.resolveAntigravityStartContext: an absolute HOME is required for the Antigravity profile context.')
        }

        const
            generation       = retry ? this.newestProvenHarnessGeneration('antigravity') : await this.resolveHarnessGeneration('antigravity'),
            pinned           = generation && this.harnessGenerationLaunch('antigravity', generation),
            configuredBinary = pinned ? pinned.launchBinaryPath : this.getHarnessBinaryPath('antigravity'),
            launchBinaryPath = configuredBinary && this.resolveExecutable(configuredBinary, processEnvironment.PATH);

        if (!launchBinaryPath) {
            throw new Error(`FleetLifecycleService.resolveAntigravityStartContext: configured Antigravity binary '${configuredBinary || 'unavailable'}' is unavailable.`)
        }

        const nativeRuntime = await this.getAntigravityRuntimeProbeFn()({selectedBinaryPath:launchBinaryPath});

        if (!nativeRuntime?.available) {
            throw new Error(`FleetLifecycleService.resolveAntigravityStartContext: selected Antigravity runtime is unsupported (${nativeRuntime?.reason || 'runtime-unproven'}).`)
        }

        const capability = {
            harnessType: 'antigravity',
            binaryPath : launchBinaryPath,
            launchBinaryPath,
            nativeRuntime,
            ...(pinned && {harnessGeneration: pinned.harnessGeneration})
        };

        const context = {
            capability,
            processEnvironment,
            registryDirectory: path.join(processEnvironment.HOME, '.gemini', 'config', 'projects')
        };

        if (retry) this.harnessBindingRetryContexts.add(context);

        return context
    }

    /**
     * @summary Validate that a reused Antigravity start context names the currently selected binary,
     * a supported runtime probe, and the matching per-home project registry. A context resolved for a
     * binding retry names the newest proven generation instead, and no other. This accepts the exact
     * proof from {@link resolveAntigravityStartContext} without repeating its file hashing.
     * @param {Object} agent Raw registry definition.
     * @param {Object} context Context returned by {@link resolveAntigravityStartContext}.
     * @returns {void}
     * @private
     */
    validateAntigravityStartContext(agent, context) {
        const environment = this.validateResolvedProcessEnvironment(context?.processEnvironment);

        if (agent?.harnessType !== 'antigravity' || agent.metadata?.launch ||
            !SURVIVING_HARNESS_TYPES.has(agent.harnessType) || !path.isAbsolute(environment.HOME || '')) {
            throw new Error('FleetLifecycleService.assertRemoteMcpCapability: the Antigravity start context is invalid.')
        }

        const
            generation       = this.harnessBindingRetryContexts.has(context)
                ? this.newestProvenHarnessGeneration('antigravity')
                : this.selectedHarnessGeneration('antigravity'),
            configuredBinary = generation ? generation.binaryPath : this.getHarnessBinaryPath('antigravity'),
            selectedBinary   = configuredBinary && this.resolveExecutable(configuredBinary, environment.PATH),
            capability       = context.capability;

        if (!selectedBinary || capability?.harnessType !== 'antigravity' ||
            capability.binaryPath !== selectedBinary || capability.launchBinaryPath !== selectedBinary ||
            (capability.harnessGeneration?.generationId ?? null) !== (generation?.id ?? null) ||
            capability.nativeRuntime?.available !== true ||
            context.registryDirectory !== path.join(environment.HOME, '.gemini', 'config', 'projects')) {
            throw new Error('FleetLifecycleService.assertRemoteMcpCapability: the Antigravity runtime proof does not match its selected binary and profile context.')
        }
    }

    /**
     * @summary Copy only the benign parent environment allowlist, appending missing standard
     * POSIX/macOS tool directories (`/opt/homebrew/bin`, `/usr/local/bin`) when the parent
     * `PATH` is a stripped GUI `launchd` path.
     * @returns {Object} A fresh copy of only the benign parent environment allowlist.
     */
    snapshotAmbientProcessEnvironment() {
        const environment = {};

        for (const key of AMBIENT_ENV_ALLOWLIST) {
            if (typeof process.env[key] === 'string') environment[key] = process.env[key];
        }

        if (typeof environment.PATH === 'string') {
            environment.PATH = normalizeAmbientPath(environment.PATH)
        }

        return environment
    }

    /**
     * @summary Validate and copy the optional resolved process environment; credentials and arbitrary
     * launch settings cannot be introduced through this allowlisted snapshot.
     * @param {*} environment
     * @returns {Object}
     * @private
     */
    validateResolvedProcessEnvironment(environment) {
        if (!environment || typeof environment !== 'object' || Array.isArray(environment)) {
            throw new Error('FleetLifecycleService.start: resolvedProcessEnvironment must be an object of allowlisted string values.')
        }

        const copy = {};

        for (const [key, value] of Object.entries(environment)) {
            if (!AMBIENT_ENV_KEYS.has(key) || typeof value !== 'string') {
                throw new Error('FleetLifecycleService.start: resolvedProcessEnvironment contains an invalid or non-allowlisted entry.')
            }
            copy[key] = value;
        }

        return copy
    }

    /**
     * @summary Ask an installed adapter to read the generated remote MCP projection before spawn.
     * Codex and Codex Desktop expose a secret-free normalized `mcp list --json` view, so this gate
     * proves the generated project config is trusted, parsed, and still maps only MC + KB to the
     * selected remote plane. The probe receives no repository or plane credential. Other adapter
     * families retain their exact version/grammar admission plus renderer fixtures until they expose
     * an equivalent non-mutating normalized read.
     * @param {Object} options
     * @param {Object} options.agent Raw agent definition.
     * @param {String} options.binaryPath Capability-proven installed adapter binary.
     * @param {String} options.repoPath Canonical prepared checkout path.
     * @param {String} options.instanceHome Canonical prepared harness instance home.
     * @param {Object} options.mcpMatrix Effective MCP enabled-state matrix.
     * @param {Object} options.mcpTarget Resolved non-secret tenant target.
     * @param {Object[]} options.mcpPlan Exact non-secret renderer input returned by workspace preparation.
     * @param {String[]} [options.launched=[]] Servers this Start runs through Fleet's launcher, whose rows carry
     *     the launcher contract instead of the plain Node runtime env.
     * @returns {Promise<Object>} Redacted installed-adapter inspection receipt.
     */
    async inspectPreparedRemoteMcpAdapter({
        agent,
        binaryPath,
        repoPath,
        instanceHome,
        mcpMatrix,
        mcpTarget,
        mcpPlan,
        launched = []
    } = {}) {
        const
            harnessType   = agent?.harnessType,
            agentIdentity = typeof agent?.githubUsername === 'string'
                ? agent.githubUsername.trim().replace(/^@/, '')
                : '';

        if (!['codex', 'codex-desktop'].includes(harnessType)) {
            return {harnessType, inspected: false, serverNames: []}
        }

        if (!path.isAbsolute(binaryPath || '') ||
            !path.isAbsolute(repoPath || '') ||
            !path.isAbsolute(instanceHome || '') ||
            !mcpMatrix ||
            typeof mcpMatrix !== 'object' ||
            !mcpTarget ||
            mcpTarget.kind !== 'tenant' ||
            !mcpTarget.resources ||
            !Array.isArray(mcpPlan) ||
            !/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/.test(agentIdentity)) {
            throw new Error(`FleetLifecycleService.inspectPreparedRemoteMcpAdapter: malformed prepared Codex inspection input for agent '${agent?.id || 'unknown'}'.`)
        }

        const codexHome = harnessType === 'codex-desktop'
            ? path.join(instanceHome, 'codex-home')
            : instanceHome;
        let rows;

        try {
            const output = await this.execForPreparedCodexInspection(binaryPath, {
                cwd: repoPath,
                codexHome
            });

            rows = parseCodexMcpList(output)
        } catch {
            throw new Error(`FleetLifecycleService.inspectPreparedRemoteMcpAdapter: installed '${harnessType}' could not consume the generated MCP projection for agent '${agent.id}'.`)
        }

        const
            expectedNames = MCP_SERVERS.map(({key}) => `neo-mjs-${key}`),
            neoRows       = rows.filter(row => typeof row?.name === 'string' && row.name.startsWith('neo-mjs-')),
            byName        = new Map(neoRows.map(row => [row.name, row])),
            planByKey     = new Map(mcpPlan.map(server => [server?.key, server]));

        if (neoRows.length !== expectedNames.length ||
            byName.size !== expectedNames.length ||
            expectedNames.some(name => !byName.has(name)) ||
            mcpPlan.length !== MCP_SERVERS.length ||
            planByKey.size !== MCP_SERVERS.length ||
            MCP_SERVERS.some(({key}) => !planByKey.has(key)) ||
            new Set(mcpPlan.map(server => server?.sourceRoot)).size !== 1) {
            throw new Error(`FleetLifecycleService.inspectPreparedRemoteMcpAdapter: installed '${harnessType}' did not expose the exact Fleet MCP server set for agent '${agent.id}'.`)
        }

        for (const {key} of MCP_SERVERS) {
            const
                name      = `neo-mjs-${key}`,
                row       = byName.get(name),
                planRow   = planByKey.get(key),
                transport = row.transport || {},
                enabled   = mcpMatrix[key] === true;

            if (planRow?.name !== name ||
                planRow.enabled !== enabled ||
                row.enabled !== enabled ||
                !path.isAbsolute(planRow.command || '') ||
                !path.isAbsolute(planRow.sourceRoot || '') ||
                !Array.isArray(planRow.args) ||
                !planRow.args.every(value => typeof value === 'string') ||
                !Array.isArray(planRow.runtimeEnv) ||
                !planRow.runtimeEnv.every(value => /^[A-Z][A-Z0-9_]*$/.test(value)) ||
                (planRow.environment && !isDeepStrictEqual(planRow.environment, NODE_RUNTIME_ENV))) {
                throw new Error(`FleetLifecycleService.inspectPreparedRemoteMcpAdapter: prepared plan did not preserve the exact generated descriptor for '${name}'.`)
            }

            if (REMOTE_MCP_SERVER_KEYS.has(key)) {
                const
                    resource         = mcpTarget.resources[key],
                    staticHeaders    = transport.http_headers,
                    envHeaderAliases = transport.env_http_headers;

                if (transport.type !== 'streamable_http' ||
                    transport.url !== resource?.url ||
                    transport.bearer_token_env_var !== REMOTE_MCP_CREDENTIAL_ENV_VAR ||
                    planRow.target !== 'tenant' ||
                    planRow.transport !== 'streamable-http' ||
                    planRow.url !== resource?.url ||
                    planRow.credentialEnvVar !== REMOTE_MCP_CREDENTIAL_ENV_VAR ||
                    (staticHeaders && Object.keys(staticHeaders).length > 0) ||
                    (envHeaderAliases && Object.keys(envHeaderAliases).length > 0)) {
                    throw new Error(`FleetLifecycleService.inspectPreparedRemoteMcpAdapter: installed '${harnessType}' reported a non-canonical remote projection for '${name}'.`)
                }
            } else if (transport.type !== 'stdio' ||
                planRow.target !== 'resident' ||
                planRow.transport !== 'stdio' ||
                (launched.includes(key)
                    ? !isLaunchedRow(transport, planRow, agentIdentity)
                    : planRow.environment && !isDeepStrictEqual(transport.env, NODE_RUNTIME_ENV))) {
                throw new Error(`FleetLifecycleService.inspectPreparedRemoteMcpAdapter: installed '${harnessType}' did not preserve '${name}' local stdio execution contract.`)
            }
        }

        return {
            harnessType,
            inspected  : true,
            serverNames: expectedNames
        }
    }

    /**
     * @summary Execute one bounded, secret-free installed-capability probe through the lifecycle's
     * injectable `execFile` seam.
     * @param {String} command
     * @param {String[]} args
     * @returns {Promise<String>} Combined stdout/stderr for grammar matching only.
     * @protected
     */
    execForCapability(command, args) {
        const env = {};

        for (const key of AMBIENT_ENV_ALLOWLIST) {
            if (process.env[key] !== undefined) env[key] = process.env[key];
        }

        return new Promise((resolve, reject) => {
            let   settled = false;
            const done    = (error, stdout='', stderr='') => {
                if (settled) return;
                settled = true;
                error ? reject(error) : resolve(`${stdout}${stderr}`)
            };

            try {
                const pending = this.getExecFileFn()(command, args, {timeout: 5000, env}, done);

                if (pending?.then) {
                    pending.then(result => {
                        if (typeof result === 'string' || Buffer.isBuffer(result)) {
                            done(null, result)
                        } else {
                            done(null, result?.stdout, result?.stderr)
                        }
                    }, done)
                }
            } catch (error) {
                done(error)
            }
        })
    }

    /**
     * @summary Execute Codex's non-mutating generated-config read with the exact prepared cwd/home.
     * The environment is the benign runtime allowlist plus `CODEX_HOME`; neither Fleet credential
     * slot is present, so parsing cannot become an authentication side channel.
     * @param {String} command
     * @param {Object} options
     * @param {String} options.cwd
     * @param {String} options.codexHome
     * @returns {Promise<String>} Combined stdout/stderr for bounded parsing only.
     * @protected
     */
    execForPreparedCodexInspection(command, {cwd, codexHome}) {
        const env = {CODEX_HOME: codexHome};

        for (const key of AMBIENT_ENV_ALLOWLIST) {
            if (process.env[key] !== undefined) env[key] = process.env[key];
        }

        return new Promise((resolve, reject) => {
            let   settled = false;
            const done    = (error, stdout='', stderr='') => {
                if (settled) return;
                settled = true;
                error ? reject(error) : resolve(`${stdout}${stderr}`)
            };

            try {
                const pending = this.getExecFileFn()(command, ['mcp', 'list', '--json'], {
                    cwd,
                    env,
                    timeout  : 5000,
                    maxBuffer: 1024 * 1024
                }, done);

                if (pending?.then) {
                    pending.then(result => {
                        if (typeof result === 'string' || Buffer.isBuffer(result)) {
                            done(null, result)
                        } else {
                            done(null, result?.stdout, result?.stderr)
                        }
                    }, done)
                }
            } catch (error) {
                done(error)
            }
        })
    }

    /**
     * @returns {Object} the registry collaborator (injected stub or the default singleton).
     * @private
     */
    getRegistry() {
        return this.registry || FleetRegistryService;
    }

    /**
     * @returns {Function} the spawn implementation (injected stub or `child_process.spawn`).
     * @private
     */
    getSpawnFn() {
        return this.spawnFn || spawn;
    }

    /**
     * @returns {Function} the version-probe implementation (injected stub or `child_process.execFile`).
     * @private
     */
    getExecFileFn() {
        return this.execFileFn || execFile;
    }


    /**
     * @returns {Function} the OpenCode session-creation fetch implementation.
     * @private
     */
    getFetchFn() {
        return this.fetchFn || globalThis.fetch;
    }

    /**
     * @returns {Function} the generated OpenCode hook subprocess implementation.
     * @private
     */
    getOpenCodeHookExecFileFn() {
        return this.openCodeHookExecFileFn || execFile;
    }

    /**
     * @summary Synchronous, SPAWN-EQUIVALENT executable resolution for the preflight: it mirrors
     * the exact process-resolution boundary the spawn will hit. Path-shaped commands (absolute OR
     * relative like `./bin/h`) resolve against the CHILD's cwd — the spawn chdirs before exec, so
     * a relative command is the child's business, never the Fleet Manager process cwd. Bare
     * commands scan the CHILD's PATH (the allowlisted one), with relative PATH entries also
     * cwd-resolved. A candidate must be an EXECUTABLE FILE — mere existence is not executable
     * discovery: a mode-0644 file would pass an existence check, then die asynchronously on
     * permission denial AFTER a running status was published. Returns `null` when nothing
     * resolves, which the preflight converts into a synchronous, named failure.
     * @param {String} command    The launch command (absolute/relative path or bare binary name).
     * @param {String} [pathValue] The child env's PATH value.
     * @param {String} [cwd]       The child's working directory; defaults to this process's cwd.
     * @returns {String|null} The resolved executable path, or `null` when the command cannot resolve.
     * @private
     */
    resolveExecutable(command, pathValue, cwd) {
        const base = cwd ?? process.cwd();

        const isExecutableFile = candidate => {
            try {
                fs.accessSync(candidate, fs.constants.X_OK);
                return fs.statSync(candidate).isFile();
            } catch (ignored) {
                return false;
            }
        };

        if (command.includes('/')) {
            const candidate = path.resolve(base, command);
            return isExecutableFile(candidate) ? candidate : null;
        }

        for (const dir of String(pathValue || '').split(path.delimiter)) {
            if (dir) {
                const candidate = path.resolve(base, dir, command);
                if (isExecutableFile(candidate)) return candidate;
            }
        }

        return null;
    }
}

/** @summary Selects the exact local birth and remote registration the Start is preparing. */
function startBindingIdentity(agent) {
    return agent ? Object.freeze({
        incarnation     : agent.bindingIncarnation,
        planeIncarnation: agent.planeBindingIncarnation,
        login           : agent.githubUsername,
        forge           : agent.forge,
        forgeHost       : agent.forgeHost
    }) : null;
}

export default Neo.setupClass(FleetLifecycleService);
