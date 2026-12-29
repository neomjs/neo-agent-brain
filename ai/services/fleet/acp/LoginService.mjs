import {spawn}              from 'node:child_process';
import fs                   from 'node:fs';
import os                   from 'node:os';
import path                 from 'node:path';
import Base                 from 'neo.mjs/src/core/Base.mjs';
import FleetRegistryService from '../FleetRegistryService.mjs';
import {
    buildDarwinTerminalEntryScript,
    buildDarwinTerminalRunnerSource,
    buildTerminalLoginEnv,
    classifyLoginUrl,
    extractAuthUrl,
    hasForgedLoginProvenanceKey,
    parseTerminalRunnerJson,
    shellQuote
} from './loginHelpers.mjs';

const
    ALLOWED_START_KEYS       = new Set(['agentId', 'methodId']),
    BUSY_SEAT_STATES         = new Set(['asks', 'busy']),
    CANCEL_NEXT_STEP         = 'Login was cancelled and the seat is stopped. Start the seat again and run startSeatLogin when ready to sign in.',
    TERMINAL_UNAVAILABLE_MSG = 'Interactive terminal login requires an attached TTY or a configured terminalLauncher on this platform.',
    TERMINAL_NEXT_STEP       = 'Run Fleet from an interactive terminal or configure a terminal launcher to use this login method.';

/**
 * @summary Checks whether `value` is a plain JSON object.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @summary Checks whether `value` is a non-empty trimmed string.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0
}

/**
 * @summary Sends `signal` to a numeric PID if alive, ignoring already-exited processes.
 * @param {Number|null|undefined} pid
 * @param {String}                [signal='SIGTERM']
 * @private
 */
function safeKillPid(pid, signal='SIGTERM') {
    if (!Number.isInteger(pid) || pid <= 0) return;

    try {
        process.kill(pid, signal)
    } catch {
        // Process already exited or unavailable
    }
}

/**
 * @summary Host-side coordinator for ACP seat authentication (`agent`, `terminal`, cancellation, and
 * `logout`) behind Fleet operator admission.
 *
 * Security and lifecycle invariants:
 * - **Zero credential interception:** user-typed passwords, device codes, or API keys inside a
 *   terminal login never pass through `LoginService`, `Seat` logs, `Transcript`, or Brain disk.
 *   Terminal logins run the seat's own installed `seat.command` with frozen `initialize` `args`
 *   inside the seat's isolated home environment (`HOME` / `XDG_*`), never trusting mid-session
 *   messages or wire-supplied commands.
 * - **Registration-bound & login-state-bound attempts:** `startSeatLogin` is refused while a turn is
 *   running (`busy` / `asks`) or when the seat is not in `login`, and any pending login is immediately
 *   invalidated on `seat.stop()`, unregister, or seat replacement so stale completions never restart a
 *   stopped seat or remove a successor registration.
 * - **Full URL visibility & `https:`-only auto-open:** any login URL emitted by an agent is surfaced
 *   verbatim in `loginState.browserUrl` and via `loginUrl`; only `https:` URLs invoke `openBrowser`
 *   without a second confirmation.
 * - **Automatic session continuation:** once an `agent` or `terminal` login succeeds for a still-current
 *   registration, the waiting session opens/reconnects automatically and drains preserved queued prompts
 *   and wakes.
 * - **Clean cancellation:** cancelling a login stops the seat and records an actionable `nextStep`.
 *
 * Events:
 * - `loginChange`: `{agentId, loginState, seatState}`
 * - `loginUrl`: `{agentId, autoOpen, methodId, requiresConfirmation, scheme, url, warning}`
 * @class Neo.ai.services.fleet.acp.LoginService
 * @extends Neo.core.Base
 * @singleton
 */
class LoginService extends Base {
    /**
     * @member {Boolean} observable=true
     * @static
     */
    static observable = true

    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.LoginService'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.LoginService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * Optional injectable browser opener `(classifiedUrl, {agentId, methodId}) => Promise|void`.
         * Called automatically **only** when `classifiedUrl.autoOpen === true` (`https:` strictly).
         * @member {Function|null} openBrowser=null
         */
        openBrowser: null,
        /**
         * Optional `FleetRegistryService` collaborator override for tests (`operatesSeat`).
         * @member {Object|null} registry=null
         */
        registry: null,
        /**
         * Optional injectable `child_process.spawn` implementation for deterministic default-launcher tests.
         * @member {Function|null} spawnProcess=null
         */
        spawnProcess: null,
        /**
         * Optional TTY boolean override for default terminal launcher tests (`null` uses `Boolean(process.stdin?.isTTY)`).
         * @member {Boolean|null} terminalIsTTY=null
         */
        terminalIsTTY: null,
        /**
         * Optional injectable terminal runner `({args, command, cwd, env, seatId, signal}) => Promise<{cancelled?: Boolean, code: Number|null, error?: String, signal?: String|null, unsupported?: Boolean}>`.
         * Defaults to launching the installed `command` with `args` and seat-isolated `env` in a
         * visible process/terminal without capturing or logging stdin/stdout/stderr.
         * @member {Function|null} terminalLauncher=null
         */
        terminalLauncher: null,
        /**
         * Optional platform override for default terminal launcher tests (`null` uses `process.platform`).
         * @member {String|null} terminalPlatform=null
         */
        terminalPlatform: null,
        /**
         * Fallback polling cadence (ms) paired with `fs.watch` when awaiting macOS Terminal.app login completion.
         * @member {Number} terminalPollMs=40
         */
        terminalPollMs: 40
    }

    /**
     * Active login attempts keyed by `seatId`, enforcing strictly one attempt per current registration.
     * @member {Map<String, Object>} inFlight
     * @protected
     */
    inFlight = new Map()
    /**
     * Registered live ACP seats keyed by `seatId` (`{cleanup, id, seat}`).
     * @member {Map<String, Object>} seats
     * @protected
     */
    seats = new Map()

    /**
     * @summary Authorizes an admitted principal to manage login for `seatId`.
     * @param {String}      seatId
     * @param {String}      principal
     * @param {Object|null} [registryOverride=null]
     * @returns {{ok: Boolean, reason?: String}}
     * @protected
     */
    authorizeViewer(seatId, principal, registryOverride=null) {
        const
            registry = registryOverride ?? this.registry ?? FleetRegistryService,
            check    = registry?.operatesSeat?.(principal, seatId);

        if (check?.operates) return {ok: true};

        return {ok: false, reason: check?.reason ?? 'unauthorized'}
    }

    /**
     * @summary Cancels any in-flight login for `agentId`, stops the seat, and sets a clear next step.
     * @param {Object}      [params={}]
     * @param {String}       params.agentId
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` from Fleet admission.
     * @param {Object}      [options={}]
     * @param {Object|null} [options.registry=null]
     * @returns {Promise<Object>}
     */
    async cancelSeatLogin(params={}, admission=null, {registry=null}={}) {
        if (!isPlainObject(params) || hasForgedLoginProvenanceKey(params)) {
            return {ok: false, reason: 'invalid-params', status: 'rejected'}
        }

        const {agentId} = params;

        if (!isNonEmptyString(agentId)) {
            return {ok: false, reason: 'agentId must be a non-empty string', status: 'rejected'}
        }

        const
            seatId    = agentId.trim(),
            principal = admission?.ownerPrincipal;

        if (!isNonEmptyString(principal)) {
            return {agentId: seatId, ok: false, reason: 'no-principal', status: 'refused'}
        }

        const auth = this.authorizeViewer(seatId, principal, registry);

        if (!auth.ok) {
            return {agentId: seatId, ok: false, reason: auth.reason, status: 'refused'}
        }

        const entry = this.seats.get(seatId);

        if (!entry) {
            return {agentId: seatId, ok: false, reason: 'seat-not-registered', status: 'unavailable'}
        }

        const
            {seat} = entry,
            active = this.inFlight.get(seatId);

        if (active && active.entry === entry) {
            active.cancelled = true;
            active.abortController.abort(new Error('login-cancelled'))
        }

        await seat.stop();

        if (!this.isDestroyed && !seat.isDestroyed && this.seats?.get(seatId) === entry) {
            seat.setLoginStatus({
                browserUrl   : null,
                error        : null,
                inFlight     : false,
                methodId     : active?.entry === entry ? active.methodId : null,
                nextStep     : CANCEL_NEXT_STEP,
                overrideState: 'cancelled'
            })
        }

        return {
            agentId   : seatId,
            loginState: seat.loginState,
            nextStep  : CANCEL_NEXT_STEP,
            ok        : true,
            seatState : seat.state,
            status    : 'cancelled'
        }
    }

    /**
     * @summary Opens an `https:` login URL in the host's default browser without blocking the event loop.
     * Refuses any non-`https:` URL defensively even if called directly.
     * @param {Object} classifiedUrl Output of {@link classifyLoginUrl}.
     * @returns {Promise<void>}
     * @protected
     */
    async defaultOpenBrowser(classifiedUrl) {
        if (!classifiedUrl?.autoOpen) return;

        const
            spawnFn = this.spawnProcess ?? spawn,
            url     = classifiedUrl.url,
            command = process.platform === 'darwin'
                ? 'open'
                : (process.platform === 'win32' ? 'cmd' : 'xdg-open'),
            args    = process.platform === 'win32' ? ['/c', 'start', '', url] : [url],
            child   = spawnFn(command, args, {detached: true, stdio: 'ignore'});

        child.on('error', Neo.emptyFn);
        child.unref?.()
    }

    /**
     * @summary Runs the installed agent binary interactively for a `terminal` auth method without
     * piping or capturing stdin/stdout/stderr into Brain logs, transcripts, or disk.
     *
     * Behavior by environment:
     * - **Attached TTY:** spawns `command` directly with `stdio: 'inherit'` and seat-isolated `env`.
     * - **macOS non-TTY:** launches an ephemeral wrapper inside Terminal.app via `osascript` that
     *   applies the exact seat-isolated `env` to the interactive child and writes `pid.json` /
     *   `status.json`. An `osascript` exit `0` only acknowledges launch; completion waits for
     *   `status.json`, and aborting sends `SIGTERM` to the actual interactive process.
     * - **Non-macOS non-TTY:** returns an explicit `unsupported` outcome rather than inheriting
     *   non-interactive host streams.
     * @param {Object}      options
     * @param {String[]}    options.args
     * @param {String}      options.command
     * @param {String}      options.cwd
     * @param {Object}      options.env
     * @param {AbortSignal} options.signal
     * @returns {Promise<{cancelled: Boolean, code: Number|null, error?: String, signal: String|null, unsupported?: Boolean}>}
     * @protected
     */
    defaultTerminalLauncher({args, command, cwd, env, signal}) {
        if (signal?.aborted) {
            return Promise.resolve({cancelled: true, code: null, signal: 'ABORT'})
        }

        const
            isTTY    = this.terminalIsTTY    ?? Boolean(process.stdin?.isTTY),
            platform = this.terminalPlatform ?? process.platform,
            spawnFn  = this.spawnProcess     ?? spawn;

        if (isTTY) {
            return this.launchInheritedTtyTerminal({args, command, cwd, env, signal, spawnFn})
        }

        if (platform === 'darwin') {
            return this.launchDarwinTerminalWindow({args, command, cwd, env, signal, spawnFn})
        }

        return Promise.resolve({
            cancelled  : false,
            code       : null,
            error      : TERMINAL_UNAVAILABLE_MSG,
            signal     : null,
            unsupported: true
        })
    }

    /**
     * @summary Cancels active login controllers and detaches all registered seats on destroy.
     * @param {...*} args
     */
    destroy(...args) {
        for (const [seatId, active] of [...this.inFlight.entries()]) {
            this.invalidateAttempt(seatId, active, 'service-destroyed')
        }

        this.inFlight.clear();

        for (const seatId of [...this.seats.keys()]) {
            this.unregisterSeat(seatId)
        }

        super.destroy(...args)
    }

    /**
     * @summary Returns the authorized card-ready login state snapshot for one registered ACP seat.
     * @param {Object}      [params={}]
     * @param {String}       params.agentId
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` from Fleet admission.
     * @param {Object}      [options={}]
     * @param {Object|null} [options.registry=null]
     * @returns {Object}
     */
    getLoginState(params={}, admission=null, {registry=null}={}) {
        if (!isPlainObject(params) || hasForgedLoginProvenanceKey(params)) {
            return {ok: false, reason: 'invalid-params', status: 'rejected'}
        }

        const {agentId} = params;

        if (!isNonEmptyString(agentId)) {
            return {ok: false, reason: 'agentId must be a non-empty string', status: 'rejected'}
        }

        const
            seatId    = agentId.trim(),
            principal = admission?.ownerPrincipal;

        if (!isNonEmptyString(principal)) {
            return {agentId: seatId, ok: false, reason: 'no-principal', status: 'refused'}
        }

        const auth = this.authorizeViewer(seatId, principal, registry);

        if (!auth.ok) {
            return {agentId: seatId, ok: false, reason: auth.reason, status: 'refused'}
        }

        const entry = this.seats.get(seatId);

        if (!entry) {
            return {agentId: seatId, ok: false, reason: 'seat-not-registered', status: 'unavailable'}
        }

        return {
            agentId   : seatId,
            loginState: entry.seat.loginState,
            ok        : true,
            seatState : entry.seat.state,
            status    : 'ok'
        }
    }

    /**
     * @summary Surfaces a login URL verbatim on `seat.loginState` and emits `loginUrl`. Invokes the
     * browser opener automatically **only** when `classifiedUrl.autoOpen === true` (`https:` only).
     * @param {Neo.ai.services.fleet.acp.Seat} seat
     * @param {String}                         seatId
     * @param {String|null}                    methodId
     * @param {Object}                         classifiedUrl
     * @returns {Promise<void>}
     * @protected
     */
    async handleAuthUrl(seat, seatId, methodId, classifiedUrl) {
        if (!classifiedUrl || this.isDestroyed || seat.isDestroyed) return;

        const entry = this.seats.get(seatId);

        if (!entry || entry.seat !== seat) return;

        seat.setLoginStatus({
            browserUrl: classifiedUrl,
            inFlight  : this.inFlight.get(seatId)?.entry === entry,
            methodId,
            nextStep  : classifiedUrl.requiresConfirmation
                ? `Review the full address (${classifiedUrl.url}) and confirm before opening it.`
                : null
        });

        this.fire('loginUrl', {
            agentId             : seatId,
            autoOpen            : classifiedUrl.autoOpen,
            methodId,
            requiresConfirmation: classifiedUrl.requiresConfirmation,
            scheme              : classifiedUrl.scheme,
            url                 : classifiedUrl.url,
            warning             : classifiedUrl.warning
        });

        if (classifiedUrl.autoOpen) {
            const opener = this.openBrowser ?? (info => this.defaultOpenBrowser(info));

            await opener(classifiedUrl, {agentId: seatId, methodId})
        }
    }

    /**
     * @summary Marks an in-flight login attempt invalid, removes it from `inFlight` if still active,
     * and aborts its controller so pending launchers/RPCs terminate without restarting the seat.
     * @param {String} seatId
     * @param {Object} tracker
     * @param {String} reason
     * @protected
     */
    invalidateAttempt(seatId, tracker, reason) {
        if (!tracker || tracker.invalidated) return;

        tracker.invalidated       = true;
        tracker.invalidatedReason = reason;

        if (this.inFlight.get(seatId) === tracker) {
            this.inFlight.delete(seatId)
        }

        if (!tracker.abortController.signal.aborted) {
            tracker.abortController.abort(new Error(reason))
        }
    }

    /**
     * @summary Returns `true` strictly while `tracker` remains the active attempt for the current
     * seat registration and the seat has not been externally stopped, replaced, or destroyed.
     * @param {String} seatId
     * @param {Object} tracker
     * @returns {Boolean}
     * @protected
     */
    isAttemptCurrent(seatId, tracker) {
        if (
            this.isDestroyed ||
            !tracker ||
            tracker.invalidated ||
            tracker.cancelled ||
            tracker.abortController.signal.aborted
        ) {
            return false
        }

        const {entry, seat} = tracker;

        if (
            this.seats.get(seatId) !== entry ||
            this.inFlight.get(seatId) !== tracker ||
            seat.isDestroyed
        ) {
            return false
        }

        return tracker.reconnecting || seat.state === 'login'
    }

    /**
     * @summary Launches an interactive macOS Terminal.app window running an ephemeral Node wrapper
     * in the seat's isolated environment. Stays pending after `osascript` acknowledges launch until
     * the interactive child writes `status.json` or `signal` aborts and terminates the real child PID.
     * @param {Object}      options
     * @param {String[]}    options.args
     * @param {String}      options.command
     * @param {String}      options.cwd
     * @param {Object}      options.env
     * @param {AbortSignal} options.signal
     * @param {Function}    options.spawnFn
     * @returns {Promise<{cancelled: Boolean, code: Number|null, error?: String, signal: String|null}>}
     * @protected
     */
    launchDarwinTerminalWindow({args, command, cwd, env, signal, spawnFn}) {
        const
            tmpDir     = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-acp-term-')),
            abortFile  = path.join(tmpDir, 'abort'),
            pidFile    = path.join(tmpDir, 'pid.json'),
            runnerPath = path.join(tmpDir, 'runner.mjs'),
            scriptPath = path.join(tmpDir, 'run.sh'),
            specPath   = path.join(tmpDir, 'spec.json'),
            statusFile = path.join(tmpDir, 'status.json');

        fs.chmodSync(tmpDir, 0o700);
        fs.writeFileSync(specPath, JSON.stringify({
            abortFile,
            args,
            command,
            cwd,
            env,
            pidFile,
            statusFile
        }), {mode: 0o600});
        fs.writeFileSync(runnerPath, buildDarwinTerminalRunnerSource(specPath), {mode: 0o700});
        fs.writeFileSync(scriptPath, buildDarwinTerminalEntryScript({
            nodePath  : process.execPath,
            runnerPath
        }), {mode: 0o700});

        return new Promise((resolve, reject) => {
            const
                appleScript = `tell application "Terminal" to do script ${JSON.stringify(shellQuote(scriptPath))}`,
                launcher    = spawnFn('osascript', ['-e', appleScript], {cwd, stdio: 'ignore'});

            let launcherDone = false,
                pollTimer    = null,
                settled      = false,
                watcher      = null;

            const
                cleanupResources = () => {
                    signal?.removeEventListener('abort', onAbort);

                    if (pollTimer) {
                        clearInterval(pollTimer);
                        pollTimer = null
                    }

                    if (watcher) {
                        try { watcher.close() } catch {}
                        watcher = null
                    }

                    try {
                        fs.rmSync(tmpDir, {force: true, maxRetries: 5, recursive: true, retryDelay: 20})
                    } catch {
                        const retry = setTimeout(() => {
                            try {
                                fs.rmSync(tmpDir, {force: true, maxRetries: 3, recursive: true})
                            } catch {
                                // Best-effort temp dir cleanup after concurrent child exit
                            }
                        }, 100);

                        retry.unref?.()
                    }
                },
                killInteractiveChild = () => {
                    if (!launcherDone) {
                        try { launcher.kill?.('SIGTERM') } catch {}
                    }

                    try {
                        fs.writeFileSync(abortFile, '1', {mode: 0o600})
                    } catch {
                        // Temp dir already gone
                    }

                    let pids = null;

                    try {
                        pids = parseTerminalRunnerJson(fs.readFileSync(pidFile, 'utf8'))
                    } catch {
                        // PID file not written yet
                    }

                    if (pids) {
                        safeKillPid(pids.childPid,   'SIGTERM');
                        safeKillPid(pids.wrapperPid, 'SIGTERM')
                    }
                },
                finish = outcome => {
                    if (settled) return;
                    settled = true;
                    cleanupResources();
                    resolve(outcome)
                },
                fail = error => {
                    if (settled) return;
                    settled = true;
                    cleanupResources();
                    reject(error)
                },
                checkStatusFile = () => {
                    if (settled) return;

                    let outcome = null;

                    try {
                        if (!fs.existsSync(statusFile)) return;
                        outcome = parseTerminalRunnerJson(fs.readFileSync(statusFile, 'utf8'))
                    } catch {
                        return
                    }

                    if (!outcome) return;

                    if (outcome.error) {
                        fail(new Error(outcome.error));
                        return
                    }

                    finish({
                        cancelled: Boolean(outcome.cancelled || signal?.aborted),
                        code     : outcome.code ?? null,
                        signal   : outcome.signal ?? null
                    })
                },
                onAbort = () => {
                    if (settled) return;
                    killInteractiveChild();
                    finish({cancelled: true, code: null, signal: 'SIGTERM'})
                };

            signal?.addEventListener('abort', onAbort, {once: true});

            try {
                watcher = fs.watch(tmpDir, () => checkStatusFile());
                watcher.on?.('error', Neo.emptyFn)
            } catch {
                watcher = null
            }

            pollTimer = setInterval(checkStatusFile, Math.max(10, Number(this.terminalPollMs) || 40));
            pollTimer.unref?.();

            launcher.once('error', error => {
                launcherDone = true;
                fail(error)
            });

            launcher.once('exit', (code, exitSignal) => {
                launcherDone = true;

                if (settled) return;

                if (signal?.aborted) {
                    onAbort();
                    return
                }

                // A non-zero launcher exit means Terminal.app failed to open; code 0 only acknowledges
                // launch, so keep waiting for status.json written by the actual interactive login child.
                if (code !== 0) {
                    fail(new Error(`Terminal launcher failed (${exitSignal ?? `code ${code ?? 'unknown'}`}).`));
                    return
                }

                checkStatusFile()
            })
        })
    }

    /**
     * @summary Runs the installed agent binary directly on an attached TTY (`stdio: 'inherit'`).
     * @param {Object}      options
     * @param {String[]}    options.args
     * @param {String}      options.command
     * @param {String}      options.cwd
     * @param {Object}      options.env
     * @param {AbortSignal} options.signal
     * @param {Function}    options.spawnFn
     * @returns {Promise<{cancelled: Boolean, code: Number|null, signal: String|null}>}
     * @protected
     */
    launchInheritedTtyTerminal({args, command, cwd, env, signal, spawnFn}) {
        return new Promise((resolve, reject) => {
            const child = spawnFn(command, args, {cwd, env, stdio: 'inherit'});

            let settled = false;

            const
                finish  = outcome => {
                    if (settled) return;
                    settled = true;
                    signal?.removeEventListener('abort', onAbort);
                    resolve(outcome)
                },
                onAbort = () => {
                    try {
                        child.kill('SIGTERM')
                    } catch {
                        // Already gone
                    }
                    finish({cancelled: true, code: null, signal: 'SIGTERM'})
                };

            signal?.addEventListener('abort', onAbort, {once: true});
            child.once('error', error => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener('abort', onAbort);
                reject(error)
            });
            child.once('exit', (code, exitSignal) => {
                finish({cancelled: Boolean(signal?.aborted), code, signal: exitSignal ?? null})
            })
        })
    }

    /**
     * @summary Invokes the agent's advertised `logout` / `auth/logout` RPC under operator admission.
     * Refuses cleanly during an active turn (`busy` / `asks`) or when the agent did not advertise `auth.logout`.
     * @param {Object}      [params={}]
     * @param {String}       params.agentId
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` from Fleet admission.
     * @param {Object}      [options={}]
     * @param {Object|null} [options.registry=null]
     * @returns {Promise<Object>}
     */
    async logoutSeat(params={}, admission=null, {registry=null}={}) {
        if (!isPlainObject(params) || hasForgedLoginProvenanceKey(params)) {
            return {ok: false, reason: 'invalid-params', status: 'rejected'}
        }

        const {agentId} = params;

        if (!isNonEmptyString(agentId)) {
            return {ok: false, reason: 'agentId must be a non-empty string', status: 'rejected'}
        }

        const
            seatId    = agentId.trim(),
            principal = admission?.ownerPrincipal;

        if (!isNonEmptyString(principal)) {
            return {agentId: seatId, ok: false, reason: 'no-principal', status: 'refused'}
        }

        const auth = this.authorizeViewer(seatId, principal, registry);

        if (!auth.ok) {
            return {agentId: seatId, ok: false, reason: auth.reason, status: 'refused'}
        }

        const entry = this.seats.get(seatId);

        if (!entry) {
            return {agentId: seatId, ok: false, reason: 'seat-not-registered', status: 'unavailable'}
        }

        if (this.inFlight.has(seatId)) {
            return {agentId: seatId, ok: false, reason: 'login-already-in-progress', status: 'busy'}
        }

        const {seat} = entry;

        if (BUSY_SEAT_STATES.has(seat.state)) {
            return {agentId: seatId, ok: false, reason: 'seat-busy', seatState: seat.state, status: 'busy'}
        }

        if (!seat.agent?.supportsLogout) {
            return {agentId: seatId, ok: false, reason: 'logout-unsupported', status: 'refused'}
        }

        try {
            await seat.logout()
        } catch (error) {
            return {
                agentId: seatId,
                error  : error?.message ?? String(error),
                ok     : false,
                reason : 'logout-failed',
                status : 'failed'
            }
        }

        return {
            agentId   : seatId,
            loginState: seat.loginState,
            ok        : true,
            seatState : seat.state,
            status    : 'logged-out'
        }
    }

    /**
     * @summary Registers a live ACP seat for login coordination and forwards `stateChange` / `authUrl`
     * signals into observable `loginChange` / `loginUrl` events. Replacing an existing registration
     * invalidates its pending login, and the returned cleanup releases strictly this registration.
     * @param {String}                         seatId
     * @param {Neo.ai.services.fleet.acp.Seat} seat
     * @returns {Function} Idempotent registration-scoped unregister hook.
     */
    registerSeat(seatId, seat) {
        if (!isNonEmptyString(seatId) || !seat) {
            throw new TypeError('LoginService.registerSeat requires a non-empty seatId and a Seat instance')
        }

        const id = seatId.trim();

        this.unregisterSeat(id);

        let entry;

        const
            onStateChange = () => {
                if (this.isDestroyed || seat.isDestroyed || this.seats.get(id) !== entry) return;

                const
                    active          = this.inFlight.get(id),
                    externallyEnded = (seat.state === 'stopped' || seat.state === 'failed') && !seat.preservingForReconnect;

                if (
                    active &&
                    !active.cancelled &&
                    active.entry === entry &&
                    (externallyEnded || (!active.reconnecting && !seat.preservingForReconnect && seat.state !== 'login'))
                ) {
                    this.invalidateAttempt(id, active, `seat-${seat.state}`)
                }

                this.fire('loginChange', {
                    agentId   : id,
                    loginState: seat.loginState,
                    seatState : seat.state
                })
            },
            onAuthUrl     = ({url}) => {
                if (this.isDestroyed || seat.isDestroyed || this.seats.get(id) !== entry) return;

                const
                    active     = this.inFlight.get(id),
                    classified = classifyLoginUrl(url),
                    methodId   = (active?.entry === entry ? active.methodId : null) ?? seat.loginState?.methodId ?? null;

                classified && this.handleAuthUrl(seat, id, methodId, classified).catch(Neo.emptyFn)
            };

        entry = {
            cleanup: () => {
                if (!seat.isDestroyed) {
                    seat.un('stateChange', onStateChange);
                    seat.un('authUrl',     onAuthUrl)
                }
            },
            id,
            seat
        };

        seat.on('stateChange', onStateChange);
        seat.on('authUrl',     onAuthUrl);
        this.seats.set(id, entry);

        return () => this.unregisterSeat(id, entry)
    }

    /**
     * @summary Executes an `agent`-type login via `seat.authenticate({methodId})`, handles any
     * returned browser URL under `https:`-only auto-open rules, and opens the waiting session if the
     * attempt is still current.
     * @param {Neo.ai.services.fleet.acp.Seat} seat
     * @param {String}                         seatId
     * @param {Object}                         method
     * @param {Object}                         tracker
     * @returns {Promise<Object>}
     * @protected
     */
    async runAgentLogin(seat, seatId, method, tracker) {
        const
            {signal} = tracker.abortController,
            answer   = await seat.authenticate({methodId: method.id}, {signal});

        if (!this.isAttemptCurrent(seatId, tracker)) {
            return {cancelled: true, seatState: seat.state}
        }

        const urlInfo = extractAuthUrl(answer);

        if (urlInfo) {
            await this.handleAuthUrl(seat, seatId, method.id, urlInfo)
        }

        if (!this.isAttemptCurrent(seatId, tracker)) {
            return {cancelled: true, seatState: seat.state}
        }

        tracker.reconnecting = true;

        try {
            const seatState = await seat.openSession();

            return {browserUrl: urlInfo, cancelled: false, seatState}
        } finally {
            tracker.reconnecting = false
        }
    }

    /**
     * @summary Executes a `terminal`-type login by running the installed `seat.command` with the
     * frozen base launch args followed by the `initialize` `terminalArgs` inside the seat's isolated
     * home env, then reconnecting the seat while preserving queued prompts and wakes strictly when
     * the attempt is still current.
     * @param {Neo.ai.services.fleet.acp.Seat} seat
     * @param {String}                         seatId
     * @param {Object}                         method
     * @param {Object}                         tracker
     * @returns {Promise<Object>}
     * @protected
     */
    async runTerminalLogin(seat, seatId, method, tracker) {
        if (!isNonEmptyString(seat.command)) {
            throw new Error('The seat has no installed command to run terminal login.')
        }

        const
            launcher = this.terminalLauncher ?? (opts => this.defaultTerminalLauncher(opts)),
            env      = buildTerminalLoginEnv({
                ambientEnv: process.env,
                methodEnv : method.terminalEnv,
                seatEnv   : seat.env
            }),
            outcome  = await launcher({
                args   : [...(Array.isArray(seat.args) ? seat.args : []), ...method.terminalArgs],
                command: seat.command,
                cwd    : seat.cwd,
                env,
                seatId,
                signal : tracker.abortController.signal
            });

        if (!this.isAttemptCurrent(seatId, tracker) || outcome?.cancelled) {
            return {cancelled: true, seatState: seat.state}
        }

        if (outcome?.unsupported) {
            return {
                cancelled  : false,
                error      : outcome.error ?? TERMINAL_UNAVAILABLE_MSG,
                seatState  : seat.state,
                unsupported: true
            }
        }

        if (outcome?.code !== 0) {
            return {
                cancelled: true,
                error    : `Terminal login exited with ${outcome?.signal ?? `code ${outcome?.code ?? 'unknown'}`}.`,
                seatState: seat.state
            }
        }

        tracker.reconnecting = true;

        try {
            const seatState = await seat.reconnectAfterLogin();

            return {browserUrl: null, cancelled: false, seatState}
        } finally {
            tracker.reconnecting = false
        }
    }

    /**
     * @summary Fleet wire verb `startSeatLogin({agentId, methodId})`: begins one login at a time for
     * an admitted seat operator using a method advertised during `initialize`. Refuses while a turn
     * is running (`busy` / `asks`), when the seat is not in `login`, on unknown methods, or during
     * another active login attempt.
     * @param {Object}      [params={}]
     * @param {String}       params.agentId
     * @param {String}       params.methodId
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` from Fleet admission.
     * @param {Object}      [options={}]
     * @param {Object|null} [options.registry=null]
     * @returns {Promise<Object>}
     */
    async startSeatLogin(params={}, admission=null, {registry=null}={}) {
        if (
            !isPlainObject(params) ||
            hasForgedLoginProvenanceKey(params) ||
            Object.keys(params).some(key => !ALLOWED_START_KEYS.has(key))
        ) {
            return {ok: false, reason: 'invalid-params', status: 'rejected'}
        }

        const {agentId, methodId} = params;

        if (!isNonEmptyString(agentId) || !isNonEmptyString(methodId)) {
            return {ok: false, reason: 'agentId and methodId must be non-empty strings', status: 'rejected'}
        }

        const
            seatId    = agentId.trim(),
            chosenId  = methodId.trim(),
            principal = admission?.ownerPrincipal;

        if (!isNonEmptyString(principal)) {
            return {agentId: seatId, ok: false, reason: 'no-principal', status: 'refused'}
        }

        const auth = this.authorizeViewer(seatId, principal, registry);

        if (!auth.ok) {
            return {agentId: seatId, ok: false, reason: auth.reason, status: 'refused'}
        }

        const entry = this.seats.get(seatId);

        if (!entry) {
            return {agentId: seatId, ok: false, reason: 'seat-not-registered', status: 'unavailable'}
        }

        if (this.inFlight.has(seatId)) {
            return {agentId: seatId, methodId: chosenId, ok: false, reason: 'login-already-in-progress', status: 'busy'}
        }

        const {seat} = entry;

        if (BUSY_SEAT_STATES.has(seat.state)) {
            return {agentId: seatId, methodId: chosenId, ok: false, reason: 'seat-busy', seatState: seat.state, status: 'busy'}
        }

        if (seat.state !== 'login') {
            return {agentId: seatId, methodId: chosenId, ok: false, reason: 'login-not-needed', seatState: seat.state, status: 'refused'}
        }

        const method = seat.getAuthMethod(chosenId);

        if (!method) {
            return {agentId: seatId, methodId: chosenId, ok: false, reason: 'unknown-auth-method', status: 'rejected'}
        }

        const
            abortController = new AbortController(),
            tracker         = {
                abortController,
                cancelled        : false,
                entry,
                invalidated      : false,
                invalidatedReason: null,
                methodId         : method.id,
                reconnecting     : false,
                seat
            };

        this.inFlight.set(seatId, tracker);
        seat.setLoginStatus({
            browserUrl   : null,
            error        : null,
            inFlight     : true,
            methodId     : method.id,
            nextStep     : null,
            overrideState: 'authenticating'
        });
        this.fire('loginChange', {agentId: seatId, loginState: seat.loginState, seatState: seat.state});

        try {
            const outcome = method.type === 'terminal'
                ? await this.runTerminalLogin(seat, seatId, method, tracker)
                : await this.runAgentLogin(seat, seatId, method, tracker);

            // External stop, unregister, replacement, or service destroy invalidated this attempt:
            // never restart the seat, never overwrite its state, and never touch a successor registration.
            if (this.isDestroyed || tracker.invalidated || this.seats?.get(seatId) !== entry) {
                return {
                    agentId  : seatId,
                    methodId : method.id,
                    ok       : false,
                    reason   : tracker.invalidatedReason ?? 'seat-unregistered',
                    seatState: seat.state,
                    status   : 'cancelled'
                }
            }

            if (outcome.unsupported) {
                seat.setLoginStatus({
                    browserUrl   : null,
                    error        : outcome.error,
                    inFlight     : false,
                    methodId     : method.id,
                    nextStep     : TERMINAL_NEXT_STEP,
                    overrideState: null
                });
                this.fire('loginChange', {agentId: seatId, loginState: seat.loginState, seatState: seat.state});

                return {
                    agentId   : seatId,
                    error     : outcome.error,
                    loginState: seat.loginState,
                    methodId  : method.id,
                    nextStep  : TERMINAL_NEXT_STEP,
                    ok        : false,
                    reason    : 'terminal-unavailable',
                    seatState : seat.state,
                    status    : 'unsupported'
                }
            }

            if (tracker.cancelled || abortController.signal.aborted || outcome.cancelled) {
                tracker.cancelled = true;
                await seat.stop();

                if (!this.isDestroyed && !seat.isDestroyed && this.seats?.get(seatId) === entry) {
                    seat.setLoginStatus({
                        browserUrl   : null,
                        error        : outcome.error ?? null,
                        inFlight     : false,
                        methodId     : method.id,
                        nextStep     : CANCEL_NEXT_STEP,
                        overrideState: 'cancelled'
                    });
                    this.fire('loginChange', {agentId: seatId, loginState: seat.loginState, seatState: seat.state})
                }

                return {
                    agentId   : seatId,
                    loginState: seat.loginState,
                    methodId  : method.id,
                    nextStep  : CANCEL_NEXT_STEP,
                    ok        : false,
                    reason    : 'login-cancelled',
                    seatState : seat.state,
                    status    : 'cancelled'
                }
            }

            if (outcome.seatState === 'idle') {
                seat.setLoginStatus(null);
                this.fire('loginChange', {agentId: seatId, loginState: seat.loginState, seatState: seat.state});

                return {
                    agentId   : seatId,
                    browserUrl: outcome.browserUrl?.url ?? seat.loginState?.browserUrl ?? null,
                    loginState: seat.loginState,
                    methodId  : method.id,
                    ok        : true,
                    seatState : seat.state,
                    sessionId : seat.sessionId,
                    status    : 'authenticated'
                }
            }

            seat.setLoginStatus({
                browserUrl   : outcome.browserUrl ?? null,
                inFlight     : false,
                methodId     : method.id,
                nextStep     : null,
                overrideState: null
            });
            this.fire('loginChange', {agentId: seatId, loginState: seat.loginState, seatState: seat.state});

            return {
                agentId   : seatId,
                browserUrl: outcome.browserUrl?.url ?? seat.loginState?.browserUrl ?? null,
                loginState: seat.loginState,
                methodId  : method.id,
                ok        : false,
                reason    : 'still-login-needed',
                seatState : seat.state,
                status    : 'login-needed'
            }
        } catch (error) {
            if (this.isDestroyed || tracker.invalidated || this.seats?.get(seatId) !== entry) {
                return {
                    agentId  : seatId,
                    methodId : method.id,
                    ok       : false,
                    reason   : tracker.invalidatedReason ?? 'seat-unregistered',
                    seatState: seat.state,
                    status   : 'cancelled'
                }
            }

            if (tracker.cancelled || abortController.signal.aborted) {
                tracker.cancelled = true;
                await seat.stop();

                if (!this.isDestroyed && !seat.isDestroyed && this.seats?.get(seatId) === entry) {
                    seat.setLoginStatus({
                        browserUrl   : null,
                        error        : null,
                        inFlight     : false,
                        methodId     : method.id,
                        nextStep     : CANCEL_NEXT_STEP,
                        overrideState: 'cancelled'
                    });
                    this.fire('loginChange', {agentId: seatId, loginState: seat.loginState, seatState: seat.state})
                }

                return {
                    agentId   : seatId,
                    loginState: seat.loginState,
                    methodId  : method.id,
                    nextStep  : CANCEL_NEXT_STEP,
                    ok        : false,
                    reason    : 'login-cancelled',
                    seatState : seat.state,
                    status    : 'cancelled'
                }
            }

            seat.setLoginStatus({
                browserUrl   : null,
                error        : error?.message ?? String(error),
                inFlight     : false,
                methodId     : method.id,
                nextStep     : null,
                overrideState: null
            });
            this.fire('loginChange', {agentId: seatId, loginState: seat.loginState, seatState: seat.state});

            return {
                agentId   : seatId,
                error     : error?.message ?? String(error),
                loginState: seat.loginState,
                methodId  : method.id,
                ok        : false,
                reason    : 'login-failed',
                seatState : seat.state,
                status    : 'failed'
            }
        } finally {
            if (!this.isDestroyed && this.inFlight?.get(seatId) === tracker) {
                this.inFlight.delete(seatId)
            }
        }
    }

    /**
     * @summary Unregisters a seat from login coordination, invalidates any pending attempt owned by
     * that registration, and removes its event listeners. When `expectedEntry` is provided, a stale
     * cleanup hook cannot remove a successor registration for the same `seatId`.
     * @param {String}      seatId
     * @param {Object|null} [expectedEntry=null]
     */
    unregisterSeat(seatId, expectedEntry=null) {
        if (this.isDestroyed || !this.seats) return;

        const entry = this.seats.get(seatId);

        if (!entry || (expectedEntry && entry !== expectedEntry)) return;

        this.seats.delete(seatId);

        const active = this.inFlight.get(seatId);

        if (active && active.entry === entry) {
            this.invalidateAttempt(seatId, active, 'seat-unregistered')
        }

        entry.cleanup()
    }
}

export default Neo.setupClass(LoginService);
