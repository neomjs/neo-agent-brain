import {execFileSync}                                                                     from 'node:child_process';
import {createHash}                                                                       from 'node:crypto';
import fs                                                                                 from 'node:fs';
import path                                                                               from 'node:path';
import {deriveAgentInstanceHome}                                                          from './deriveAgentInstanceHome.mjs';
import {authHomeOf, deriveHarnessLaunchSpec, isPlainObject, pickAmbientEnv, profileArgOf} from './deriveHarnessLaunchSpec.mjs';
import {isLaunchProfileBinding}                                                           from './launchProfileCustody.mjs';
import {resolveCodexDesktopCapability}                                                    from './manageCodexDesktopRuntime.mjs';
import {canonicalJson, isAdmissibleEnvName, isLaunchIdentity}                             from './mcpLaunchAdmission.mjs';
import {isRuntimeGenerationPin, runtimeGenerationPin}                                     from './runtimeGeneration.mjs';
import {isOnInstance}                                                                     from './provisionAgentRepo.mjs';
import {launchRowEnvNames, MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS}                      from './managedAgentWorkspacePlan.mjs';
import {SEAT_LIFECYCLE_READ_ONLY_STATES, SEAT_LIFECYCLE_STATES}                           from '../../../src/fleet/contract/seatLifecycle.mjs';

/**
 * @module ai/services/fleet/seatRuntimeRecord
 * @summary The closed original process/runtime binding stored with the existing Fleet journal.
 * Only an actual prepared Start creates it. A lease observation cannot create or repair one.
 * This record retains code and corroborates a Start; admission recovery also needs positive issuer
 * succession, profile custody and the original input owners. It contains no environment or credential.
 */
const keys = ['version', 'agentId', 'identity', 'harnessType', 'pid', 'pidStartedAt', 'startedAt',
    'cwd', 'instanceHome', 'launchCommand', 'launchInterpreter', 'profileArg', 'leaseRequired',
    'runtime', 'planSha256', 'profile', 'admissionGeneration', 'bridgeAuthority', 'targets'];
const exact = (value, names) => isPlainObject(value) &&
    Object.keys(value).sort().join(',') === [...names].sort().join(',');
const text              = value => typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0');
const absolute          = value => text(value) && path.isAbsolute(value) && path.resolve(value) === value;
const hash              = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const optional          = (value, check) => value === null || check(value);
const BRIDGE_ENTRYPOINT = 'ai/mcp/client/stdioToStreamableHttp.mjs';

/** @summary Admit only target URLs that carry no embedded authentication or query/fragment payload. */
function isTargetUrl(value) {
    try {
        const url = new URL(value);
        return text(value) && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
    } catch { return false }
}

/** @summary Validate a fixed target against the original runtime and the supported launch protocol. */
function isTarget(value, runtime) {
    if (!exact(value, ['key', 'target', 'args', 'slots']) ||
        !Object.hasOwn(MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS, value.key) ||
        !['resident', 'tenant'].includes(value.target) || !Array.isArray(value.args) || !value.args.every(text) ||
        !Array.isArray(value.slots) || new Set(value.slots.map(slot => slot?.name)).size !== value.slots.length ||
        !value.slots.every(slot => exact(slot, ['name', 'required', 'state']) && isAdmissibleEnvName(slot.name) &&
            typeof slot.required === 'boolean' && ['owner', 'held', 'absent'].includes(slot.state))) return false;
    if (value.target === 'tenant') {
        return ['memory-core', 'knowledge-base'].includes(value.key) && value.args.length === 5 &&
            value.args[0] === path.join(runtime.runtimeRoot, BRIDGE_ENTRYPOINT) && value.args[1] === '--url' &&
            isTargetUrl(value.args[2]) && value.args[3] === '--token-env' && isAdmissibleEnvName(value.args[4]) &&
            value.slots.length === 1 && value.slots[0].name === value.args[4] && value.slots[0].required;
    }
    const expected = [path.join(runtime.runtimeRoot, MANAGED_WORKSPACE_MCP_SERVER_DESCRIPTORS[value.key].entrypoint),
        ...(value.key === 'neural-link' ? ['--cwd', runtime.runtimeRoot] : [])];
    return canonicalJson(value.args) === canonicalJson(expected);
}

/**
 * @summary Capture enabled fixed targets and input presence without copying any environment values.
 * `held` records presence only, not recoverability: reconstruction still needs its original source.
 * @param {Object[]} plan Exact prepared rows.
 * @param {Object} env The transient environment of this Start.
 * @param {Object} owners Existing credential callbacks keyed by their concrete environment slots.
 * @param {Object} runtime The original runtime pin.
 * @returns {Object[]} Closed target metadata; optional absence remains explicit.
 */
function captureTargets(plan, env, owners, runtime) {
    return plan.filter(row => row.enabled).map(row => {
        if (row.command !== runtime.executable || row.sourceRoot !== runtime.runtimeRoot) {
            throw new Error('Original Start target does not bind its runtime.');
        }
        const names = launchRowEnvNames(row), value = {
            key : row.key, target: row.target,
            args: row.target === 'tenant'
                ? [path.join(row.sourceRoot, BRIDGE_ENTRYPOINT), '--url', row.url, '--token-env', row.credentialEnvVar]
                : [...row.args],
            slots: names.redeemed.map(name => ({name, required: names.required.includes(name),
                state: typeof owners[name]?.resolve === 'function' && typeof owners[name].prove === 'function'
                    ? 'owner' : typeof env[name] === 'string' ? 'held' : 'absent'}))
        };
        if (!isTarget(value, runtime)) throw new Error('Original Start target metadata is invalid.');
        return value;
    });
}

/** @summary Validate only the original public signer binding; never accept a key or token in the record. */
export function isBridgeSigningAuthority(value) {
    return exact(value, ['version', 'source', 'registryRoot', 'publicKeySha256']) && value.version === 1 &&
        ['config', 'registry-file'].includes(value.source) && absolute(value.registryRoot) && hash(value.publicKeySha256);
}

/**
 * @summary Validates the closed persisted binding without inferring missing original facts.
 * @param {*} value
 * @returns {Boolean}
 */
export function isSeatRuntimeRecord(value) {
    return exact(value, keys) && value.version === 2 && text(value.agentId) && isLaunchIdentity(value.identity) &&
        text(value.harnessType) && Number.isSafeInteger(value.pid) && value.pid > 0 &&
        optional(value.pidStartedAt, text) && text(value.startedAt) && Number.isFinite(Date.parse(value.startedAt)) &&
        [value.cwd, value.instanceHome, value.launchCommand].every(absolute) &&
        optional(value.launchInterpreter, text) && optional(value.profileArg, text) &&
        typeof value.leaseRequired === 'boolean' && (!value.leaseRequired || text(value.pidStartedAt)) &&
        isRuntimeGenerationPin(value.runtime) && hash(value.planSha256) && isBridgeSigningAuthority(value.bridgeAuthority) &&
        Array.isArray(value.targets) && value.targets.every(target => isTarget(target, value.runtime)) &&
        new Set(value.targets.map(target => target.key)).size === value.targets.length &&
        optional(value.admissionGeneration, text) && optional(value.profile, isLaunchProfileBinding) &&
        (!value.profile || value.profile.identity === value.identity) &&
        (value.harnessType !== 'claude-desktop' || value.profile?.version === 1 && value.admissionGeneration !== null) &&
        (value.harnessType !== 'antigravity' || value.profile?.kind === 'antigravity' && value.admissionGeneration !== null &&
            value.profile.instanceHome === value.instanceHome && value.profile.workspaceRoot === value.cwd)
}

/**
 * @summary Captures the original process, fixed targets, input-slot states and public signer binding.
 * @param {Object} options
 * @param {Object} options.record The lifecycle's fresh process record, after any required lease commit.
 * @param {String} options.identity Validated forge identity actually injected into this Start.
 * @param {Object[]} options.plan Exact prepared rows; persist the digest plus classified fixed-target metadata.
 * @param {Object} [options.env={}] Transient Start inputs; only slot presence is recorded.
 * @param {Object} [options.owners={}] Original credential callbacks, used only to classify owned slots.
 * @param {Object|null} [options.profile=null] Preparation's non-secret Desktop profile binding.
 * @param {Boolean} options.leaseRequired Whether this harness survives Fleet exit.
 * @returns {Object} A detached binding; never a secret-bearing lifecycle-record copy.
 */
export function createSeatRuntimeRecord({record, identity, plan, env = {}, owners = {}, profile = null, leaseRequired}) {
    if (!Array.isArray(plan)) throw new Error('Original runtime Start requires its prepared plan.');
    if (profile?.version === 4) throw new Error('Retired OpenCode launch profile bindings cannot create a new Start.');
    const runtime = runtimeGenerationPin(record.runtimeGeneration);
    const value   = {
        version          : 2, agentId: record.id, identity, harnessType: record.harnessType,
        pid              : record.pid, pidStartedAt: record.pidStartedAt ?? null, startedAt: record.startedAt,
        cwd              : record.cwd, instanceHome: record.instanceHome, launchCommand: record.launchCommand,
        launchInterpreter: record.launchInterpreter ?? null, profileArg: record.profileArg ?? null,
        leaseRequired, runtime,
        planSha256         : sha256Hex(canonicalJson(plan)),
        profile            : profile === null ? null : structuredClone(profile),
        admissionGeneration: record.admissionGeneration ?? null,
        bridgeAuthority    : structuredClone(record.bridgeAuthority),
        targets            : captureTargets(plan, env, owners, runtime)
    };
    if (!isSeatRuntimeRecord(value)) throw new Error('Original runtime Start binding is incomplete or invalid.');
    return value
}

/**
 * @summary Projects the existing lifecycle record's retention state without making another registry.
 * @param {Object} record
 * @returns {Object}
 */
export function seatRuntimeSnapshot(record) {
    return {start: structuredClone(record.runtimeStart), state: record.state,
        ownershipUnresolved: Boolean(record.ownershipUnresolved || record.runtimeUnresolved), cleanupUnresolved: Boolean(record.cleanupUnresolved)}
}

/**
 * @summary Validates the closed mutable retention envelope around an immutable Start binding.
 * The state is a word of the public seat lifecycle contract: what the Fleet writes, or a read-only word
 * (`exited`, which recovery re-persists as `stopped`; it leaves with the next snapshot version).
 */
export function isSeatRuntimeSnapshot(value) {
    return exact(value, ['start', 'state', 'ownershipUnresolved', 'cleanupUnresolved']) && isSeatRuntimeRecord(value.start) &&
        (SEAT_LIFECYCLE_STATES.includes(value.state) || SEAT_LIFECYCLE_READ_ONLY_STATES.includes(value.state)) &&
        typeof value.ownershipUnresolved === 'boolean' && typeof value.cleanupUnresolved === 'boolean'
}

/**
 * @summary The surviving seat's lease in its harness home: the pid a later server adopts. A seat home
 * that holds one may still have its process running.
 * @type {String}
 */
export const SEAT_LEASE_FILE = '.neo-fleet-seat-lease.json';

/** @summary Path to a surviving seat's lease file inside its harness home. */
export const seatLeasePath = instanceHome => path.join(instanceHome, SEAT_LEASE_FILE);

/** @summary Hex-encoded SHA-256 digest of a string or Buffer. */
export const sha256Hex = data => createHash('sha256').update(data).digest('hex');

/** @summary Reads and parses a seat's lease JSON, returning `null` on ENOENT or `{source, lease, error}`. */
export function readSeatLeaseFile(instanceHome) {
    let source;
    try {
        source = fs.readFileSync(seatLeasePath(instanceHome), 'utf8');
        return {source, lease: JSON.parse(source), error: null}
    } catch (error) {
        return error?.code === 'ENOENT' ? null : {source, lease: null, error}
    }
}

/** @summary Default fields shared by supervised, adopted, failed, and unavailable seat process records. */
export const BASE_PROCESS_RECORD = Object.freeze({
    child             : null, adopted           : false, cwd              : null, pid               : null, pidStartedAt      : null,
    startedAt         : null, exitCode          : null,  signal           : null, exitedAt          : null, stderrBytes       : 0,
    harnessType       : null, instanceHome      : null,  authHome         : null, authCommand       : null, electronProfile   : null,
    crashpadExecutable: null, launchCommand     : null,  binaryVersion    : null, failureReason     : null, cleanupUnresolved : false,
    finalizePromise   : null, wakeRoute         : null,  admissionGeneration: null, runtimeGeneration: null, harnessGeneration: null,
    stopRequested     : false, exitReason       : null
});

/** @summary True when a seat record carries an unresolved cleanup, lease-observation, or ownership hold. */
export const isUnresolvedCleanup = record => Boolean(record?.cleanupUnresolved || record?.cleanupObservationUnknown || record?.ownershipUnresolved);

// A Node system error code (`EACCES`, `ERR_…`): the only part of a caught failure a refusal may carry.
export const SYSTEM_ERROR_CODE = /^E[A-Z0-9_]+$/;

// Why a seat reads `stopped` when its process died with no Fleet server watching: lease adoption and runtime recovery.
export const UNSUPERVISED_EXIT = 'the seat exited while no Fleet server supervised it';

/**
 * @summary Formats a safe operator-facing failure message from a caught error: the system error code
 * when present, else a log pointer. Details that cannot be surfaced on a roster row stay in the Fleet log.
 * @param {String} prefix Operator-facing failure prefix.
 * @param {Error} error
 * @param {String} subject What failed, as the Fleet log line names it.
 * @returns {String}
 */
export function failureMessage(prefix, error, subject) {
    const code = SYSTEM_ERROR_CODE.test(error?.code ?? '') ? error.code : null;

    // what the code leaves out (the whole message, or a refusal's own cause) stays in the Fleet log
    if (!code || error?.cause) console.error(`[fleet] ${subject}:`, error);

    return code ? `${prefix}: ${code}` : `${prefix}; the Fleet log names the cause`
}

/**
 * @summary Executes one bounded, secret-free auxiliary subprocess through an injectable `execFile` seam,
 * accepting either Node's callback style or a Promise-returning test stub.
 * @param {Function} execFn
 * @param {String} command
 * @param {String[]} args
 * @param {Object} [options={}]
 * @returns {Promise<String>} Combined stdout/stderr.
 */
export function execBounded(execFn, command, args, {cwd, env, extraEnv, maxBuffer} = {}) {
    const execOptions = {timeout: 5000, env: env ?? pickAmbientEnv(process.env, extraEnv), ...(cwd !== undefined && {cwd}), ...(maxBuffer !== undefined && {maxBuffer})};

    return new Promise((resolve, reject) => {
        let   settled = false;
        const done    = (error, stdout = '', stderr = '') => {
            if (settled) return;
            settled = true;
            error ? reject(error) : resolve(`${stdout}${stderr}`)
        };

        try {
            const pending = execFn(command, args, execOptions, done);
            if (pending?.then) {
                pending.then(result => typeof result === 'string' || Buffer.isBuffer(result)
                    ? done(null, result)
                    : done(null, result?.stdout, result?.stderr), done)
            }
        } catch (error) {
            done(error)
        }
    })
}

/** @summary Runs `ps` in a fixed C/UTC locale, returning trimmed stdout or `null` on failure. */
export function readPs(args, extra = null) {
    try {
        return execFileSync('ps', args, {
            encoding: 'utf8',
            env     : {PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC'},
            ...extra
        }).trim()
    } catch {
        return null
    }
}

/**
 * @summary Read a live process's start time, state and command line through `ps`. The start time
 * pins a pid to one process, so a reused pid never passes for the seat that held it; the fixed locale
 * and zone render that time identically for the server that leases it and the one that later checks it.
 * @param {Number} pid
 * @returns {{startedAt: String, exited: Boolean, command: String}|null} `null` when no such process
 *     answers. `exited` marks a zombie: it has exited, and only its parent has not reaped it yet.
 */
export function inspectProcess(pid) {
    const header = readPs(['-p', String(pid), '-o', 'stat=', '-o', 'lstart=']);
    if (!header) return null;

    const [state, ...startedAt] = header.split(/\s+/),
          command               = readPs(['-ww', '-p', String(pid), '-o', 'command=']);
    return command === null ? null : {startedAt: startedAt.join(' '), exited: state.startsWith('Z'), command}
}

/**
 * @summary Every process's command line, through `ps`.
 * @returns {String[]|null} `null` when the process table cannot be read.
 */
export function listProcessCommands() {
    const output = readPs(['-axww', '-o', 'command='], {maxBuffer: 16 * 1024 * 1024});
    return output === null ? null : output.split('\n').map(line => line.trim()).filter(Boolean)
}

/**
 * @summary The interpreter line a launched script names in its shebang, or `null` for a binary. The
 * kernel runs a script as that exact line followed by the script path, so the line is the only
 * `argv[0]` a script's process may show ahead of the launch path.
 * @param {String|null} file Resolved launch path.
 * @returns {String|null}
 */
export function readShebangLine(file) {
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
export function hasSeatProfile(command, profileArg) {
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
 */
export function runsSeatLaunch(command, {launchCommand, launchInterpreter, profileArg}) {
    const
        isProgram = line => line === launchCommand || line.startsWith(`${launchCommand} `),
        isScript  = Boolean(launchInterpreter) && command.startsWith(`${launchInterpreter} `) && isProgram(command.slice(launchInterpreter.length + 1));

    return Boolean(launchCommand && profileArg) && (isProgram(command) || isScript) && hasSeatProfile(command, profileArg)
}

/**
 * @summary Verify and adopt one agent's lease, dispatching lifecycle lookups and probes through `lifecycle`.
 * @param {Object} lifecycle Lifecycle service instance.
 * @param {Object} agent Raw registry definition of an app-bundle agent.
 * @returns {void}
 */
export function adoptLeasedSeatRecord(lifecycle, agent) {
    const
        {harnessType} = agent,
        instanceHome  = deriveAgentInstanceHome({instanceRoot: lifecycle.getInstanceRoot(), agentId: agent.id, harnessType}),
        leaseFile     = readSeatLeaseFile(instanceHome);

    if (!leaseFile) return;   // no lease: the seat never outlived a server

    const
        {lease, source: leaseSource} = leaseFile,
        record                       = {...BASE_PROCESS_RECORD, id: agent.id, harnessType, instanceHome},
        // The seat can write its own lease, so the lease supplies only what nothing else knows: the
        // pid, its start time, startedAt, the checkout and a generation id. Commands, profile and homes
        // derive from the registry and AiConfig exactly as `start` derives them, and a generation's
        // binaries from this Fleet's own ledger entry for that id; an id it has not admitted voids the lease.
        generationId                 = lease?.harnessGenerationId ?? null,
        generation                   = generationId === null ? null : lifecycle.harnessGenerationsOf(harnessType).find(({id}) => id === generationId) ?? null,
        pinned                       = generation && lifecycle.harnessGenerationLaunch(harnessType, generation);
    let launch = null;

    record.cwd       = typeof lease?.cwd === 'string' && path.isAbsolute(lease.cwd) ? lease.cwd : null;
    record.startedAt = typeof lease?.startedAt === 'string' && !Number.isNaN(Date.parse(lease.startedAt)) ? lease.startedAt : null;

    try { launch = deriveHarnessLaunchSpec({harnessType, instanceHome, binaryPath: pinned ? pinned.launchBinaryPath : lifecycle.getHarnessBinaryPath(harnessType), cwd: record.cwd}) } catch {}

    if (!launch || (generationId !== null && !pinned) || lease?.agentId !== agent.id || !Number.isInteger(lease.pid) ||
        typeof lease.pidStartedAt !== 'string' || (lease.bindingIncarnation != null && lease.bindingIncarnation !== agent.bindingIncarnation)) {
        Object.assign(record, {state: 'stopped', cleanupObservationUnknown: true, failureReason: 'the seat lease is invalid'});
        if (Number.isSafeInteger(lease?.pid) && lease.pid > 0) {
            record.invalidLease = {pid: lease.pid, pidStartedAt: lease.pidStartedAt, digest: sha256Hex(leaseSource)};
            lifecycle.refreshInvalidSeatLease(record);
        }
        lifecycle.processes.set(agent.id, record);
        return
    }

    const launchCommand = lifecycle.resolveExecutable(launch.command, process.env.PATH, record.cwd);
    Object.assign(record, {
        bindingIncarnation: lease.bindingIncarnation ?? null,
        launchCommand,
        pid               : lease.pid,
        pidStartedAt      : lease.pidStartedAt,
        launchInterpreter : readShebangLine(launchCommand),
        profileArg        : profileArgOf(launch.args)
    });

    const seat = lifecycle.probeSeat(record);

    // A seat proven gone keeps its leased `startedAt`: the fleet did launch it, so the fleet view
    // reports an observed `stopped` with this reason, never an agent outside fleet supervision.
    if (seat === 'gone') {
        lifecycle.removeSeatLease(record);
        lifecycle.processes.set(agent.id, {...record, pid: null, state: 'stopped', failureReason: UNSUPERVISED_EXIT});
        return
    }

    lifecycle.processes.set(agent.id, Object.assign(record, {
        adopted           : true,
        state             : 'running',
        authHome          : authHomeOf(harnessType, launch, instanceHome),
        authCommand       : harnessType === 'codex-desktop' ? lifecycle.resolvePinnedBinary('codex', pinned, {field: 'binaryPath', cwd: record.cwd}).executable : null,
        harnessGeneration : pinned ? pinned.harnessGeneration : null,
        electronProfile   : launch.electronProfile ?? null,
        crashpadExecutable: harnessType === 'codex-desktop'
            ? resolveCodexDesktopCapability({binaryPath: record.launchCommand, probeFn: lifecycle.codexDesktopCapabilityProbeFn}).crashpadExecutable
            : null
    }));

    if (seat === 'unknown') lifecycle.holdUnidentifiedSeat(record)
}

/**
 * @summary The GitLab project a seat works in: its working repository's slug, when that repository lives
 * on the instance the seat's PAT is bound to.
 * @param {Object} agent The registry definition.
 * @returns {String|null}
 */
export function gitlabProjectOf(agent) {
    const repo = agent.metadata?.repo;

    if (repo?.forge !== 'gitlab') return null;

    return isOnInstance(repo.cloneUrl, new URL(agent.forgeHost)) ? repo.repoSlug : null
}
