import path                                          from 'node:path';
import {isDeepStrictEqual}                           from 'node:util';
import {HARNESS_TYPES}                               from '../../../src/fleet/contract/harnessTypes.mjs';
import {deriveAgentInstanceHome}                     from './deriveAgentInstanceHome.mjs';
import {LAUNCHER_ENTRYPOINT, launchRowEnvNames}      from './managedAgentWorkspacePlan.mjs';
import {LAUNCH_GRANT_ENV_VAR, LAUNCH_ISSUER_ENV_VAR} from './mcpLaunchAdmission.mjs';
import {isOnInstance}                                from './provisionAgentRepo.mjs';

// Per-family launch contracts — ONE entry per LAUNCHABLE family, keyed by the durable harness-type
// from the canonical Fleet harness-type authority. Every entry carries the three
// template halves; all of them are CROSS-PROCESS CONTRACTS (each harness reads its exact env var /
// command-line switch), so fixed module data, not configurable fields — an override would set a
// name the harness never reads, silently collapsing the isolation (fail-OPEN):
//
// - isolation — one OR BOTH of:
//   `homeEnvVar`  (CLI families): the env var the harness honors as its config/state home.
//   `homeArgFlag` (Electron/Chromium app-bundle families): the switch that relocates the profile
//   AND the per-profile single-instance lock — which is precisely what lets many supervised
//   instances of one GUI app coexist on a single machine (probed per family; see the fn JSDoc).
// - `modeArgs` — the LONG-LIVED mode half for CLI families (both CLIs exit immediately on a
//   non-TTY/EOF'd stdin, so a supervisable template pins a protocol mode AND the supervisor holds
//   stdin open as a pipe — the lifecycle service's stdio contract):
//   - codex `app-server`: the CLI's own long-lived JSON-RPC-over-stdio protocol mode — probed alive
//     at 4s on a held pipe (codex-cli 0.144.0-alpha.4), clean SIGTERM stop.
//   - claude-code stream-json print mode: the CLI's long-lived stream-JSON session over stdio —
//     probed alive at 4s on a held pipe (claude CLI 2.1.156), clean SIGTERM stop. `--verbose` is
//     required by the CLI when combining `--print` with `--output-format stream-json`.
//   GUI app-bundle families are inherently long-lived (an app run IS the session) and indifferent
//   to stdin — empty unless the app requires an opt-in launch switch (`antigravity` remote debugging).
// - `versionProbeArgs` — the argv for the supervisor's best-effort `binaryVersion` capture, or
//   `null` when the family cannot answer a version ask without booting the whole app (probed:
//   antigravity boots and emits wizard log lines instead of a version) — the supervisor SKIPS the
//   probe and `binaryVersion` stays honestly `null`. For `homeArgFlag` families the derivation
//   prepends the isolation flag, so even the probe subprocess can never cross into another
//   instance's (or the operator's own) single-instance scope.
// - `authMode` — how the operator-owned per-home auth step happens for the family:
//   `'marker'` = a documented marker file inside the AUTH home flips the lifecycle `authRequired`
//   heuristic (the login is a command; Codex Desktop deliberately uses the sibling bundled CLI
//   against its nested `codex-home`). `'in-app'` = auth is the sign-in INSIDE the
//   launched window — no marker exists, `authRequired` stays honestly `null`, and the handoff
//   instruction must render from THIS mode, never from the (permanently null) heuristic.
//   `'env-key'` = auth rides the SPAWN ENVIRONMENT (a provider API key in the seat env), so no
//   per-home auth step exists at all: no marker to check (`authRequired` stays `null`), no window
//   to sign in through (the supervised mode is headless) — the handoff names the provisioning
//   assumption instead of inventing a login.
// Per-field declaration support is shared with the Body through `resolveHarnessSeatSetting`.
const HARNESS_LAUNCH_CONTRACTS = {
    'antigravity': {
        authMode        : 'in-app',
        homeArgFlag     : '--user-data-dir',
        modeArgs        : ['--remote-debugging-port=0'],
        versionProbeArgs: null
    },
    'claude-code': {
        authMode        : 'marker',
        homeEnvVar      : 'CLAUDE_CONFIG_DIR',
        modeArgs        : ['--input-format', 'stream-json', '--output-format', 'stream-json', '--print', '--verbose'],
        versionProbeArgs: ['--version']
    },
    'claude-desktop': {
        authMode        : 'in-app',
        homeArgFlag     : '--user-data-dir',
        modeArgs        : [],
        versionProbeArgs: ['--version']
    },
    'codex': {
        authMode        : 'marker',
        homeEnvVar      : 'CODEX_HOME',
        modeArgs        : ['app-server'],
        versionProbeArgs: ['--version']
    },
    'codex-desktop': {
        authMode        : 'marker',
        versionProbeArgs: null
    },
    // Isolation is a TWO-var XDG pair, not a single homeEnvVar: the derivation points BOTH
    // XDG_CONFIG_HOME and XDG_DATA_HOME at the instance home (plus XDG_CACHE_HOME at a child),
    // so config AND state unify beneath it — see the derivation branch + the fn JSDoc probe record.
    'opencode': {
        authMode        : 'env-key',
        modeArgs        : ['serve', '--hostname', '127.0.0.1', '--port', '0'],
        versionProbeArgs: ['--version']
    },
    // Native Electron desktop app: embeds its own OpenCode sidecar honoring XDG_CONFIG_HOME /
    // XDG_DATA_HOME while isolating Chromium's single-instance lock under <instanceHome>/electron-profile.
    'opencode-desktop': {
        authMode        : 'env-key',
        homeArgFlag     : '--user-data-dir',
        versionProbeArgs: null
    },
    // v0.28+: `kimi web` is the resident server mode (`kimi server` is hard-deprecated). Isolation
    // is the single KIMI_CODE_HOME var — config AND state unify beneath it. Probe record in the fn JSDoc.
    'kimi-code': {
        authMode        : 'env-key',
        homeEnvVar      : 'KIMI_CODE_HOME',
        modeArgs        : ['web', '--no-open', '--port', '0'],
        versionProbeArgs: ['--version']
    }
};

// Lockstep guard (fail-loud at import): the launch vocabulary is a strict SUBSET of the shared
// registry authority — a contract for an unregistered type means the two lists were edited out of
// order (register the harness type first; the Body's pickers/cards derive from that same entry).
{
    const registered = new Set(HARNESS_TYPES.map(entry => entry.type));

    for (const type of Object.keys(HARNESS_LAUNCH_CONTRACTS)) {
        if (!registered.has(type)) {
            throw new Error(`deriveHarnessLaunchSpec: launch contract '${type}' is not a registered harness type (src/fleet/contract/harnessTypes.mjs). Register the type there first — the launch vocabulary must stay a subset of the authority.`);
        }
    }
}

/**
 * @summary The launch-TEMPLATED subset of the shared harness-type registry, alphabetical — the ONE
 * derived truth for "can the Fleet Manager launch this family?". Consumers (the onboarding
 * conductor's curated intent, cockpit launchability rendering) read this instead of keeping a
 * second list. `native-neo` is deliberately registered-but-unlaunchable: it names the Body-native
 * agent runtime, not an external harness process — it joins this set only when that runtime exists
 * to be spawned.
 * @type {ReadonlyArray<String>}
 */
export const LAUNCHABLE_HARNESS_TYPES = Object.freeze(Object.keys(HARNESS_LAUNCH_CONTRACTS).sort());

/**
 * @summary The family's operator-owned auth mode — `'marker'` (a documented marker file inside the
 * home drives the lifecycle `authRequired` heuristic; the login is a command), `'in-app'` (auth
 * is the sign-in inside the launched window; no marker exists and `authRequired` stays honestly
 * `null`, so ANY auth handoff for these families must branch on THIS mode, never on the
 * permanently-null heuristic), or `'env-key'` (auth rides the spawned env as a provider API key;
 * no per-home step exists, `authRequired` stays `null`, and the handoff names the provisioning
 * assumption). `null` for unlaunchable/unknown families — consumers fail closed.
 * @param {String} harnessType
 * @returns {'marker'|'in-app'|'env-key'|null}
 */
export function getHarnessAuthMode(harnessType) {
    return HARNESS_LAUNCH_CONTRACTS[harnessType]?.authMode ?? null;
}

/**
 * @summary Derive the per-family harness launch template for a Fleet Manager agent: the
 * `{command, args, env, versionProbeArgs}` spec that starts one ISOLATED harness instance bound to
 * its own config/state home.
 *
 * The pure half of Fleet Manager harness-launch templating: given a harness family, the agent's
 * derived instance home (see {@link Neo.ai.services.fleet.deriveAgentInstanceHome}) and the
 * config-resolved binary path, decide *how* that harness launches — deterministic template math
 * only, with no fs / spawn / env / config access. `FleetLifecycleService.resolveLaunch` consumes
 * this as the curated-intent normal form (`harnessType` stays classification; the registry payload
 * never carries a command), keeping the correctness-and-security-critical mapping fully
 * unit-testable.
 *
 * Per-family contracts — isolation AND liveness (see the contract map above for the mechanism
 * split: env-var homes for CLI families, `--user-data-dir` profile relocation for app-bundle
 * families):
 *
 * - **`'codex'`** → `{command: binaryPath, args: ['app-server'], env: {CODEX_HOME: instanceHome}}`.
 *   Isolation empirically proven: the codex CLI honors `CODEX_HOME` — `codex doctor` against a
 *   fresh home reports no-auth while the default `~/.codex` stays untouched, so per-agent homes
 *   never share auth or session state. Liveness empirically proven: `app-server` on a held-open
 *   piped stdin stays resident and stops cleanly on SIGTERM. Two caveats: an app-bundled codex
 *   binary (e.g. the ChatGPT.app `Resources/codex-cli/bin/codex`) updates with its app —
 *   pin the AiConfig `fleet.harnessBinaries.codex` leaf and read the lifecycle status's
 *   `binaryVersion` surface; and per-home `codex login` is the operator-owned auth step (a
 *   freshly-derived home starts unauthenticated by design — the lifecycle status's `authRequired`
 *   surfaces it).
 *
 * - **`'codex-desktop'`** → the packaged app MAIN binary with two fixed child homes beneath the
 *   contained Fleet instance home: `codex-home` (auth/state) + `electron-profile` (native Chromium
 *   profile + single-instance lock). Its launch tuple is
 *   `--user-data-dir=<electronProfile> --open-project=<absolute provisioned cwd>` plus child-only
 *   `CODEX_HOME`, `CODEX_ELECTRON_USER_DATA_PATH` (the app-side mirror of the same profile), and
 *   `CODEX_SPARKLE_ENABLED=false` (secondary residents never own updates). Unlike the other GUI
 *   families, OAuth remains marker-driven through the bundled CLI, so the result carries typed
 *   `authHome` and `electronProfile` metadata for the lifecycle owner. A missing or relative cwd
 *   throws before spawn: silently opening the Fleet server's cwd would fork project-keyed memory.
 *   The app binary is never executed as a version probe — that would boot another GUI/helper set;
 *   installed-bundle capability proof is owned by `manageCodexDesktopRuntime` instead.
 *
 * - **`'claude-code'`** → `{command: binaryPath, args: ['--mcp-config',
 *   '<instanceHome>/mcp-config.json', '--strict-mcp-config', <stream-json print mode>], env:
 *   {CLAUDE_CONFIG_DIR: instanceHome}}`. The explicit strict path binds the secret-free, Fleet-owned
 *   MCP projection prepared before spawn; the CLI's documented `${VAR}` expansion resolves dynamic
 *   Fleet child env only in memory. Isolation empirically verified (claude CLI 2.1.156,
 *   macOS): pointing `CLAUDE_CONFIG_DIR` at a fresh dir yields a logged-out instance materializing
 *   its own config tree (`.claude.json`, `projects/`, `sessions/`) while the default `~/.claude`
 *   stays the untouched ambient auth home. Liveness empirically verified: the stream-JSON session
 *   on a held-open piped stdin stays resident and stops cleanly on SIGTERM. Per-home `/login` is
 *   the operator-owned auth step.
 *
 * - **`'claude-desktop'`** → `{command: binaryPath, args: ['--user-data-dir=<home>'], env:
 *   {CLAUDE_USER_DATA_DIR: instanceHome}}`. The env binding is not redundant: installed Desktop
 *   1.20186.1 otherwise appends its internal `-3p` suffix and reads a sibling config path. Its exact
 *   startup code applies `CLAUDE_USER_DATA_DIR` through Electron `app.setPath('userData', ...)`, so
 *   config, logs, and profile stay contained at the derived resident home.
 *   The app-bundle MAIN binary (`Claude.app/Contents/MacOS/Claude`, a universal Mach-O) spawned
 *   DIRECTLY — a real supervisable child, not an `open -n` launcher. Probed on the exact binary
 *   (Claude 1.20186.0, macOS): two instances with distinct `--user-data-dir` homes coexist
 *   (the Electron single-instance lock keys on the profile dir), each home materializes its own
 *   Chromium profile tree, both stop SIGTERM-clean (exit 0), and
 *   `--user-data-dir=<home> --version` answers `1.20186.0` in ~330ms without booting the app.
 *   Auth is the in-app sign-in inside the launched window — no CLI login; no documented auth
 *   marker, so the lifecycle `authRequired` heuristic stays `null` (honest unknown) for this
 *   family.
 *
 * - **`'antigravity'`** → `{command: binaryPath, args: ['--user-data-dir=<home>', '--remote-debugging-port=0'], env: {}}`.
 *   Direct-spawn contract on `Antigravity.app/Contents/MacOS/Antigravity`; `--remote-debugging-port=0`
 *   opts into profile-local `DevToolsActivePort` and `AGY_BROWSER_ACTIVE_PORT_FILE`. Probed (macOS):
 *   dual-instance coexistence on distinct homes, SIGTERM-clean exit 0. Its binary cannot answer
 *   `--version` without booting the app, so `versionProbeArgs` is `null` (`binaryVersion` stays
 *   honestly `null`). Auth is in-app sign-in (`authRequired: null`).
 *
 * - **`'opencode'`** → `{command: binaryPath, args: ['serve', '--hostname', '127.0.0.1', '--port',
 *   '0'], env: {XDG_CONFIG_HOME: instanceHome, XDG_DATA_HOME: instanceHome, XDG_CACHE_HOME:
 *   '<instanceHome>/cache'}}`. The headless `serve` mode is the supervisable shape: stdio-
 *   indifferent (stays resident on an EOF'd stdin as well as a held pipe) and SIGTERM-clean.
 *   `--port 0` auto-assigns; the bound port is discovered from the server's listening log line.
 *   Isolation is a TWO-var XDG pair, not one home var: OpenCode reads its seat config from
 *   `$XDG_CONFIG_HOME/opencode/opencode.json(c)` and its state (db, logs, repos) from
 *   `$XDG_DATA_HOME/opencode/` — pointing BOTH at the instance home unifies the whole footprint
 *   as `<instanceHome>/opencode/` (the seat-config generator's planting target), with
 *   `XDG_CACHE_HOME=<instanceHome>/cache` containing the model-catalog cache; the bun runtime
 *   cache stays HOME-relative (harmless artifact). Probed (opencode-ai 1.18.3, darwin-arm64):
 *   `serve` alive at 4s with stdin held AND with stdin EOF, clean SIGTERM; unified-home census
 *   `<home>/opencode/{opencode.jsonc, opencode.db, log/, repos/}`; `--version` answers `1.18.3`
 *   in milliseconds. Auth is `'env-key'`: the provider API key rides the seat env (the portable
 *   flatrate property — the OpenCode+Kimi path), so NO per-home auth step exists; OAuth via
 *   `opencode auth login` writes provider state into the data home but is not the fleet path,
 *   and no documented marker exists, so `authRequired` stays honestly `null`.
 *
 * - **`'kimi-code'`** → `{command: binaryPath, args: ['web', '--no-open', '--port', '0'], env:
 *   {KIMI_CODE_HOME: instanceHome}}`. The resident `web` server mode is the supervisable shape
 *   (v0.28 hard-deprecated the `server` subcommand in its favor): stdio-indifferent (stays
 *   resident on an EOF'd stdin) and SIGTERM-clean; `--port 0` auto-assigns, with the bound port
 *   + bearer token printed on the startup banner (the supervisor's discovery surface, opencode
 *   parity). Isolation is the single `KIMI_CODE_HOME` var: config and state unify beneath it.
 *   Probed (kimi 0.28.0, darwin-arm64, 2026-07-20): `web --no-open --port 0` alive at 5s on an
 *   EOF'd stdin, bound-port banner line, clean SIGTERM exit, isolation census
 *   `<home>/{device_id, server/, server.token, workspaces.json, telemetry/}`, and a per-home
 *   `server/instances/{server_id}.json` carrying `{pid, host, port, heartbeat_at}` — the exact
 *   coordinate contract the wake daemon's kimi-server adapter discovers, so a
 *   Fleet-launched kimi seat is wake-addressable by construction (daemon subscriptions point
 *   `harnessTargetMetadata.lockPath`/envelope overrides at the instance home; the tracked
 *   SessionStart hook `.kimi-code/hooks/wakeEnvelopeHook.mjs` is `KIMI_CODE_HOME`-aware).
 *   `--version` answers in ~0.3s without booting. Auth is `'env-key'`: the flatrate API key
 *   rides the seat env (the portable-flatrate property), so NO per-home auth step exists;
 *   OAuth file storage under the home is the interactive alternative, and no documented marker
 *   exists, so `authRequired` stays honestly `null`.
 *
 * `open -n -a …` launches remain **excluded by design**: `open` detaches — the spawned process is
 * the launcher, not the harness — so the Fleet Manager could never supervise (signal, reap, or
 * observe) the actual harness. The app-bundle families above are templated precisely because their
 * MAIN binaries spawn directly; the exclusion still bars any template built on a detaching
 * launcher.
 *
 * An unknown / absent `harnessType` **throws**, naming the supported set — mirroring the lifecycle
 * service's "classification, not a launcher" stance: this module maps known families; it never
 * guesses a brittle command for an unknown one.
 *
 * @param {Object} options
 * @param {String} options.harnessType  The harness family — one of {@link LAUNCHABLE_HARNESS_TYPES}.
 * @param {String} options.instanceHome The agent's isolated harness home (see
 *                                      {@link Neo.ai.services.fleet.deriveAgentInstanceHome}).
 * @param {String} options.binaryPath   The harness binary to spawn (config-resolved by the caller;
 *                                      never guessed here).
 * @param {String} [options.cwd]        Final provisioned checkout; required + absolute for
 *                                      `codex-desktop`, ignored by other families.
 * @param {String} [options.serverPassword] Opt-in per-seat wake-server password (`opencode`
 *                                      family only): provisions `OPENCODE_SERVER_USERNAME` /
 *                                      `OPENCODE_SERVER_PASSWORD` into the seat env so the
 *                                      embedded server demands basic auth and the seat-side
 *                                      wake-envelope plugin can copy the pair. Caller-generated
 *                                      (seat generator / lifecycle); this derivation stays
 *                                      deterministic — absent ⇒ no auth keys are provisioned.
 * @param {String} [options.model]           The seat's declared model; `claude-code` takes it as
 *                                           `--model`. A Codex family reads its own from `config.toml`.
 * @param {String} [options.reasoningEffort] The seat's declared reasoning effort; `claude-code` takes it
 *                                           as `--effort`, Desktop through `CLAUDE_CODE_EFFORT_LEVEL`.
 *                                           The environment outranks session choices; absent, Fleet sets no level.
 * @returns {{command: String, args: String[], env: Object, versionProbeArgs: String[]|null}} a
 * fresh spec per call — `args` / `env` / `versionProbeArgs` are caller-mutable without cross-call
 * bleed. `versionProbeArgs` is the argv for the supervisor's best-effort version capture
 * (isolation-flag-prefixed for `homeArgFlag` families) or `null` when the family cannot answer one
 * without booting the app — the supervisor skips the probe.
 * @throws {Error} If any argument is not a non-empty string, or `harnessType` is not a launchable
 * family.
 */
export function deriveHarnessLaunchSpec({harnessType, instanceHome, binaryPath, cwd, serverPassword, model, reasoningEffort} = {}) {
    assertNonEmptyString(harnessType,  'harnessType');
    assertNonEmptyString(instanceHome, 'instanceHome');
    assertNonEmptyString(binaryPath,   'binaryPath');

    const contract = HARNESS_LAUNCH_CONTRACTS[harnessType];

    if (!contract) {
        const supported = LAUNCHABLE_HARNESS_TYPES.map(type => `'${type}'`).join(', ');
        throw new Error(`deriveHarnessLaunchSpec: unsupported harnessType '${harnessType}'. Supported: ${supported}.`);
    }

    if (harnessType === 'codex-desktop') {
        if (!path.isAbsolute(instanceHome)) {
            throw new Error(`deriveHarnessLaunchSpec: 'instanceHome' must be absolute for codex-desktop, received '${instanceHome}'.`);
        }
        if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
            throw new Error("deriveHarnessLaunchSpec: 'cwd' must be an absolute provisioned checkout for codex-desktop.");
        }

        const
            authHome        = deriveCodexHome({harnessType, instanceHome}),
            electronProfile = guiProfileDir(harnessType, instanceHome);

        return {
            command: binaryPath,
            args   : [`--user-data-dir=${electronProfile}`, `--open-project=${cwd}`],
            env    : {
                CODEX_HOME                   : authHome,
                CODEX_ELECTRON_USER_DATA_PATH: electronProfile,
                CODEX_SPARKLE_ENABLED        : 'false'
            },
            versionProbeArgs: null,
            authHome,
            electronProfile
        };
    }

    if (harnessType === 'opencode' || harnessType === 'opencode-desktop') {
        const isDesktop = harnessType === 'opencode-desktop';

        return {
            command: binaryPath,
            args   : isDesktop ? [`${contract.homeArgFlag}=${guiProfileDir(harnessType, instanceHome)}`] : [...contract.modeArgs],
            env    : {
                XDG_CONFIG_HOME: instanceHome,
                XDG_DATA_HOME  : instanceHome,
                XDG_CACHE_HOME : path.join(instanceHome, 'cache'),
                XDG_STATE_HOME : path.join(instanceHome, 'state'),
                ...(!isDesktop && serverPassword ? {
                    OPENCODE_SERVER_USERNAME: 'opencode',
                    OPENCODE_SERVER_PASSWORD: serverPassword
                } : {})
            },
            versionProbeArgs: isDesktop ? null : [...contract.versionProbeArgs]
        };
    }

    if (contract.homeEnvVar) {
        const extraArgs = harnessType === 'claude-code' ? [
            '--mcp-config', path.join(instanceHome, 'mcp-config.json'),
            '--strict-mcp-config',
            ...(model           ? ['--model',  model]           : []),
            ...(reasoningEffort ? ['--effort', reasoningEffort] : [])
        ] : [];

        return {
            command         : binaryPath,
            args            : [...extraArgs, ...contract.modeArgs],
            env             : {[contract.homeEnvVar]: instanceHome},
            versionProbeArgs: contract.versionProbeArgs && [...contract.versionProbeArgs]
        };
    }

    // homeArgFlag family: isolation rides argv on both launch and version probe.
    const homeArg = `${contract.homeArgFlag}=${guiProfileDir(harnessType, instanceHome)}`;

    return {
        command: binaryPath,
        args   : [homeArg, ...contract.modeArgs],
        env    : harnessType === 'claude-desktop' ? {
            CLAUDE_USER_DATA_DIR: instanceHome,
            ...(reasoningEffort ? {CLAUDE_CODE_EFFORT_LEVEL: reasoningEffort} : {})
        } : {},
        versionProbeArgs: contract.versionProbeArgs && [homeArg, ...contract.versionProbeArgs]
    };
}

/**
 * @summary The `--user-data-dir` a Fleet-launched GUI family runs with: `<instanceHome>/electron-profile`
 * for `codex-desktop` and `opencode-desktop`, the instance home itself for `claude-desktop` and
 * `antigravity`. The launch argv and the wake route both read it from here, and so does recovery when
 * a seat's helpers still need their cleanup, so the profile the receiver matches and the profile the
 * window was started with are one value by construction.
 * @param {String} harnessType
 * @param {String} instanceHome
 * @returns {String}
 */
export function guiProfileDir(harnessType, instanceHome) {
    return harnessType === 'codex-desktop' || harnessType === 'opencode-desktop'
        ? path.join(instanceHome, 'electron-profile')
        : instanceHome
}

/**
 * @summary The `CODEX_HOME` a Fleet-launched Codex seat runs with: the instance home itself for
 * `codex`, its `codex-home` child for `codex-desktop`, whose Electron profile sits beside it. The
 * launch env and every reader of the seat's Codex state (its memories) take it from here.
 * @param {Object} options
 * @param {String} options.harnessType  The seat's harness family.
 * @param {String} options.instanceHome The seat's absolute harness home.
 * @returns {String|null} `null` for a family that is not Codex.
 */
export function deriveCodexHome({harnessType, instanceHome} = {}) {
    if (harnessType === 'codex')         return instanceHome;
    if (harnessType === 'codex-desktop') return path.join(instanceHome, 'codex-home');

    return null
}

/**
 * @summary The wake address of a Fleet-launched GUI seat: the `userDataDir` its window was launched
 * with, which the wake receiver resolves to that exact process before it types anything.
 * @param {Object} options
 * @param {String} options.harnessType  The seat's harness family.
 * @param {String} options.instanceHome The seat's absolute harness home.
 * @returns {{addressType: 'userDataDir', instanceAddress: String}|null} `null` for a family the
 *     Fleet does not launch as a GUI window, or a home that is not absolute.
 */
export function deriveHarnessWakeAddress({harnessType, instanceHome} = {}) {
    if (!SURVIVING_HARNESS_TYPES.has(harnessType)) return null;
    if (typeof instanceHome !== 'string' || !path.isAbsolute(instanceHome)) return null;

    return {addressType: 'userDataDir', instanceAddress: guiProfileDir(harnessType, instanceHome)}
}

/**
 * @summary True when CLI version output contains a semver triple `>= min` (`[major, minor, patch]`).
 * @param {String}   output Raw `--version` stdout/stderr.
 * @param {Number[]} min    Minimum `[major, minor, patch]` triple.
 * @returns {Boolean}
 * @private
 */
function hasMinSemver(output, min) {
    const match = /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(?:[-+][^\s]+)?(?:\s|$)/.exec(String(output ?? ''));
    if (!match) return false;

    const parts = [Number(match[1]), Number(match[2]), Number(match[3])];

    for (let i = 0; i < 3; i++) {
        if (parts[i] !== min[i]) return parts[i] > min[i]
    }
    return true
}

/**
 * @summary Remote-MCP CLI capability probe contract per harness family (`args` + output `accepts`
 * predicate), or `null` for families that expose no remote MCP artifact grammar.
 * @param {String} harnessType
 * @returns {{args: String[], accepts: Function}|null}
 */
export function resolveRemoteMcpCapabilityProbe(harnessType) {
    if (harnessType === 'codex' || harnessType === 'codex-desktop') {
        return {args: ['mcp', 'add', '--help'], accepts: output => output.includes('--url') && output.includes('--bearer-token-env-var')}
    }
    if (harnessType === 'claude-code') {
        return {args: ['mcp', 'add', '--help'], accepts: output => output.includes('--transport') && output.includes('--header')}
    }
    if (harnessType === 'kimi-code') {
        return {args: ['--version'], accepts: output => /(?:^|\s)0\.29\.1(?:\s|$)/.test(output)}
    }
    if (harnessType === 'opencode') {
        return {args: ['--version'], accepts: output => hasMinSemver(output, [1, 18, 5])}
    }
    return null
}

/**
 * Guard a required string argument.
 * @param {*}      value
 * @param {String} name
 * @throws {Error} If `value` is not a non-empty string.
 * @private
 */
function assertNonEmptyString(value, name) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`deriveHarnessLaunchSpec: '${name}' must be a non-empty string.`);
    }
}

// The agent-identity env var is a CROSS-PROCESS CONTRACT too: the MCP identity resolution chain
// (`RequestContextService`, `Orchestrator`, `KbAlertingService`, `assertExpectedIdentity`) reads this
// exact name, so the FM injects the definition's GitHub login under it — the AgentIdentity authority.
// Fleet `id` remains the per-instance process/home key and may differ when one login owns multiple
// residents. Intentionally NOT configurable — an override would set a var those consumers never read
// (fail-OPEN).
/** @summary Cross-process agent identity env slot read by the MCP identity resolution chain. */
export const AGENT_IDENTITY_ENV_VAR = 'NEO_AGENT_IDENTITY';

/** @summary Validated forge username pattern for injected agent identities. */
export const AGENT_IDENTITY_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;

/** @summary Validated uppercase environment variable key pattern. */
export const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;

// The AiConfig `fleet.harnessBinaries` leaf key per harness family. An unknown family has no
// entry — `resolveLaunch` fails loud instead of guessing a command for it.
/** @summary AiConfig `fleet.harnessBinaries` leaf key per launchable harness family. */
export const HARNESS_BINARY_LEAF_KEYS = {
    'antigravity'     : 'antigravity',
    'claude-code'     : 'claudeCode',
    'claude-desktop'  : 'claudeDesktop',
    'codex'           : 'codex',
    'codex-desktop'   : 'codexDesktop',
    'kimi-code'       : 'kimiCode',
    'opencode'        : 'openCode',
    'opencode-desktop': 'openCodeDesktop'
};

// Per-family auth-marker files inside an instance home: present ⇒ the home has completed its
// operator-owned per-home login; absent ⇒ `authRequired` surfaces `true` so the cockpit shows the
// onboarding step honestly. A HEURISTIC on documented CLI state layouts, not a credential read —
// the marker's presence is checked, never its content. The app-bundle GUI families
// (claude-desktop / antigravity) have NO documented marker — auth is the in-app sign-in inside a
// Chromium profile — so they carry no entry and `authRequiredForHome` answers `null` (honest
// unknown), never a guessed boolean.
// Codex Desktop authenticates through the bundled CLI against its typed nested authHome.
/** @summary Presence-only per-home auth marker filenames for CLI/bundled-CLI marker families. */
export const HARNESS_AUTH_MARKERS = {
    'claude-code'  : '.credentials.json',
    'codex'        : 'auth.json',
    'codex-desktop': 'auth.json'
};

// The families whose seat outlives this server: an app is stdin-indifferent, so no pipe held here is
// its liveness (see "Seat survival" in the class summary). The catalog says which types run as an app.
/** @summary Harness families whose app-bundle process outlives the Fleet server. */
export const SURVIVING_HARNESS_TYPES = new Set(HARNESS_TYPES.filter(entry => entry.runsAs === 'app').map(entry => entry.type));

// The ONLY ambient parent-env vars that cross into a spawned harness. The FM's own environment
// carries operator secrets (provider API keys, tokens, session vars) that must never leak into
// every peer: a tokenless instance silently inheriting the parent's `GH_TOKEN` would collapse the
// per-agent credential boundary. Benign process-runtime vars only; everything else a child needs
// arrives explicitly via the launch template or the reserved injections in `start`.
/** @summary Benign parent-env keys permitted to cross into a spawned harness process. */
export const AMBIENT_ENV_ALLOWLIST = Object.freeze([
    'HOME', 'LANG', 'LC_ALL', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER'
]);

/** @summary Set lookup mirror of {@link AMBIENT_ENV_ALLOWLIST}. */
export const AMBIENT_ENV_KEYS = new Set(AMBIENT_ENV_ALLOWLIST);

// Env keys that would mutate the merge target's prototype chain instead of (or in addition to)
// defining an own property — a registry-authored `{"__proto__": …}` must be rejected, never
// assigned. JSON.parse creates these as OWN keys, so they DO survive into Object.entries.
/** @summary Own keys rejected during env merges to prevent prototype-chain mutation. */
export const PROTO_ENV_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

/** @summary True when `value` is a non-null, non-array object. */
export const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** @summary Strips leading `@` and whitespace from a forge username string, or returns `''`. */
export const normalizeAgentIdentity = value => typeof value === 'string' ? value.trim().replace(/^@/, '') : '';

/** @summary Extracts the `--user-data-dir=` profile argument from a launch argv, if present. */
export const profileArgOf = args => args.find(arg => arg.startsWith('--user-data-dir=')) ?? null;

/** @summary Resolves a curated seat's auth home from its launch spec and auth-marker table. */
export const authHomeOf = (harnessType, launch, instanceHome) => launch.authHome ?? (HARNESS_AUTH_MARKERS[harnessType] ? instanceHome : null);

/** @summary True when `agent` is a curated (non-raw-launch) Antigravity seat. */
export const isCuratedAntigravity = agent => agent?.harnessType === 'antigravity' && !agent.metadata?.launch && SURVIVING_HARNESS_TYPES.has(agent.harnessType);

/**
 * @summary Validates and copies a plain string-valued env map into `target`, throwing the first validation error.
 * @param {*} source
 * @param {Object} options `{target, invalidMap, check}`
 * @returns {Object}
 */
export function mergeValidatedEnv(source, {target = {}, invalidMap, check}) {
    if (invalidMap && !isPlainObject(source)) throw new Error(invalidMap);
    for (const [key, value] of Object.entries(source)) {
        const error = check(key, value);
        if (error) throw new Error(error);
        target[key] = value
    }
    return target
}

/**
 * @summary Copies allowlisted ambient environment keys from `source`, optionally seeded with `extra`.
 * @param {Object} [source=process.env]
 * @param {Object|null} [extra=null]
 * @returns {Object}
 */
export function pickAmbientEnv(source = process.env, extra = null) {
    const env = extra ? {...extra} : {};
    for (const key of AMBIENT_ENV_ALLOWLIST) if (typeof source[key] === 'string') env[key] = source[key];
    return env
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

/**
 * @summary Parse Codex's normalized MCP list while tolerating its benign launcher warning outside
 * the JSON payload. Only one outer JSON array is accepted; callers never surface its raw content.
 * @param {String|Buffer} output
 * @returns {Object[]}
 */
export function parseCodexMcpList(output) {
    const
        source = String(output),
        start  = source.indexOf('['),
        end    = source.lastIndexOf(']');

    if (start === -1 || end < start) throw new SyntaxError('Codex MCP list did not contain a JSON array.');

    const rows = JSON.parse(source.slice(start, end + 1));
    if (!Array.isArray(rows) || rows.some(row => !isPlainObject(row))) throw new TypeError('Codex MCP list JSON must be an array of objects.');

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

/**
 * @summary Resolve the launch spec for an agent — command + args + per-agent launch env.
 * **Normal form — curated intent:** no `metadata.launch` + a templated `harnessType` ⇒ the spec
 * is derived internally: {@link Neo.ai.services.fleet.deriveAgentInstanceHome} keys an isolated
 * instance home (by agent **id**, never `githubUsername`) under `lifecycle.getInstanceRoot`, and
 * {@link Neo.ai.services.fleet.deriveHarnessLaunchSpec} maps it onto the family template with
 * the `lifecycle.getHarnessBinaryPath`-resolved binary. Nothing registry-authored is executed —
 * `harnessType` stays classification. An untemplated `harnessType` with no launch spec throws
 * (fail-closed; this service never guesses a brittle command).
 * **SECURITY STOP-LINE — the raw-launch compatibility path:** an explicit `metadata.launch =
 * {command, args, env}` is honored as-is, but it executes an ARBITRARY command in a
 * credential-bearing child (the PAT + Bridge token ride that env). It is a Brain/operator-only
 * COMPATIBILITY surface and must NEVER become the Body-reachable normal form — a pane-supplied
 * command string would be remote code execution with credentials attached.
 * The optional `launch.env` (a plain Object of string values) is shape-validated here; `start`
 * merges it onto the child env BEFORE the reserved injections (reserved keys always win)
 * and rejects any reserved-key collision fail-fast.
 * @param {Object} lifecycle Lifecycle service instance exposing `getHarnessBinaryPath` and `getInstanceRoot`.
 * @param {Object} agent Raw agent definition.
 * @param {Object} [opts={}] Start options; the final provisioned `cwd` is launch input for
 *                           `codex-desktop` and the owner directory for Fleet-managed OpenCode.
 * @param {String} [opts.serverPassword] Supervisor-generated OpenCode server credential.
 * @returns {{command: String, args: String[], env: Object, instanceHome: String|null}}
 */
export function resolveAgentLaunchSpec(lifecycle, agent, opts = {}) {
    const launch = agent.metadata?.launch;

    if (!launch) {
        // Curated-intent fallback: classification (harnessType) + the config-resolved instance
        // root / binary path decide the launch — the registry payload contributes no command.
        const
            proof      = opts.remoteMcpCapability,
            binaryPath = proof === undefined
                ? lifecycle.getHarnessBinaryPath(agent.harnessType)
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
        const instanceHome = deriveAgentInstanceHome({instanceRoot: lifecycle.getInstanceRoot(), agentId: agent.id, harnessType: agent.harnessType});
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

    const
        envPrefix = `FleetLifecycleService: agent '${agent.id}' has an invalid metadata.launch.env —`,
        env       = mergeValidatedEnv(launch.env ?? {}, {
            invalidMap: `${envPrefix} expected a plain Object of string values.`,
            check     : (key, value) => PROTO_ENV_KEYS.includes(key)
                ? `${envPrefix} prototype-mutating key '${key}' is rejected (JSON-parsed own keys survive into the merge; assigning them would mutate the prototype chain, never define an env var).`
                : typeof value !== 'string' ? `${envPrefix} '${key}' must map to a String value.` : null
        });

    return {command: launch.command, args: Array.isArray(launch.args) ? launch.args : [], env, instanceHome: null};
}
