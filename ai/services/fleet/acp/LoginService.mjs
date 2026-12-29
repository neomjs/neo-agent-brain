import {spawn}              from 'node:child_process';
import Base                 from 'neo.mjs/src/core/Base.mjs';
import FleetRegistryService from '../FleetRegistryService.mjs';
import {
    buildTerminalLoginEnv,
    classifyLoginUrl,
    extractAuthUrl,
    hasForgedLoginProvenanceKey
} from './loginHelpers.mjs';

const
    ALLOWED_START_KEYS = new Set(['agentId', 'methodId']),
    CANCEL_NEXT_STEP   = 'Login was cancelled and the seat is stopped. Start the seat again and run startSeatLogin when ready to sign in.';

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
 * @summary Escapes a POSIX shell argument with single quotes for macOS Terminal / Linux shell wrappers.
 * @param {String} value
 * @returns {String}
 * @private
 */
function shellQuote(value) {
    return `'${String(value).replace(/'/g, `'\\''`)}'`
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
 * - **One login at a time per seat:** concurrent `startSeatLogin` calls for the same seat are
 *   refused while an active attempt is in flight.
 * - **Full URL visibility & `https:`-only auto-open:** any login URL emitted by an agent is surfaced
 *   verbatim in `loginState.browserUrl` and via `loginUrl`; only `https:` URLs invoke `openBrowser`
 *   without a second confirmation.
 * - **Automatic session continuation:** once an `agent` or `terminal` login succeeds, the waiting
 *   session opens/reconnects automatically and drains preserved queued prompts and wakes.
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
         * Optional injectable terminal runner `({args, command, cwd, env, seatId, signal}) => Promise<{cancelled?: Boolean, code: Number|null, signal?: String|null}>`.
         * Defaults to launching the installed `command` with `args` and seat-isolated `env` in a
         * visible process/terminal without capturing or logging stdin/stdout/stderr.
         * @member {Function|null} terminalLauncher=null
         */
        terminalLauncher: null
    }

    /**
     * Active login attempts keyed by `seatId` (`{abortController, methodId, promise}`), enforcing
     * strictly one login at a time per seat.
     * @member {Map<String, Object>} inFlight
     * @protected
     */
    inFlight = new Map()
    /**
     * Registered live ACP seats keyed by `seatId` (`{seat, cleanup}`).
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

        if (active) {
            active.cancelled = true;
            active.abortController.abort(new Error('login-cancelled'))
        }

        await seat.stop();
        seat.setLoginStatus({
            browserUrl   : null,
            error        : null,
            inFlight     : false,
            methodId     : active?.methodId ?? null,
            nextStep     : CANCEL_NEXT_STEP,
            overrideState: 'cancelled'
        });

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
            url     = classifiedUrl.url,
            command = process.platform === 'darwin'
                ? 'open'
                : (process.platform === 'win32' ? 'cmd' : 'xdg-open'),
            args    = process.platform === 'win32' ? ['/c', 'start', '', url] : [url],
            child   = spawn(command, args, {detached: true, stdio: 'ignore'});

        child.on('error', Neo.emptyFn);
        child.unref()
    }

    /**
     * @summary Runs the installed agent binary interactively for a `terminal` auth method without
     * piping or capturing stdin/stdout/stderr into Brain logs, transcripts, or disk.
     * @param {Object}      options
     * @param {String[]}    options.args
     * @param {String}      options.command
     * @param {String}      options.cwd
     * @param {Object}      options.env
     * @param {AbortSignal} options.signal
     * @returns {Promise<{cancelled: Boolean, code: Number|null, signal: String|null}>}
     * @protected
     */
    defaultTerminalLauncher({args, command, cwd, env, signal}) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                resolve({cancelled: true, code: null, signal: 'ABORT'});
                return
            }

            let child;

            if (process.platform === 'darwin' && !process.stdin.isTTY) {
                const
                    cmdline = [command, ...args].map(shellQuote).join(' '),
                    script  = `tell application "Terminal" to do script ${JSON.stringify(`cd ${shellQuote(cwd)} && ${cmdline}`)}`;

                child = spawn('osascript', ['-e', script], {cwd, env, stdio: 'ignore'})
            } else {
                // Inherited TTY: user keystrokes go straight to the agent binary and never touch Brain buffers
                child = spawn(command, args, {cwd, env, stdio: 'inherit'})
            }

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
     * @summary Cancels active login controllers and detaches all registered seats on destroy.
     * @param {...*} args
     */
    destroy(...args) {
        for (const active of this.inFlight.values()) {
            active.abortController.abort(new Error('service-destroyed'))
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
        if (!classifiedUrl || this.isDestroyed) return;

        seat.setLoginStatus({
            browserUrl: classifiedUrl,
            inFlight  : this.inFlight.has(seatId),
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
     * @summary Invokes the agent's advertised `logout` / `auth/logout` RPC under operator admission.
     * Refuses cleanly when the agent did not advertise `auth.logout`.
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
     * signals into observable `loginChange` / `loginUrl` events.
     * @param {String}                         seatId
     * @param {Neo.ai.services.fleet.acp.Seat} seat
     * @returns {Function} Idempotent unregister hook.
     */
    registerSeat(seatId, seat) {
        if (!isNonEmptyString(seatId) || !seat) {
            throw new TypeError('LoginService.registerSeat requires a non-empty seatId and a Seat instance')
        }

        const id = seatId.trim();

        this.unregisterSeat(id);

        const
            onStateChange = () => {
                if (this.isDestroyed || seat.isDestroyed) return;

                this.fire('loginChange', {
                    agentId   : id,
                    loginState: seat.loginState,
                    seatState : seat.state
                })
            },
            onAuthUrl     = ({url}) => {
                const
                    classified = classifyLoginUrl(url),
                    methodId   = this.inFlight.get(id)?.methodId ?? seat.loginState?.methodId ?? null;

                classified && this.handleAuthUrl(seat, id, methodId, classified).catch(Neo.emptyFn)
            };

        seat.on('stateChange', onStateChange);
        seat.on('authUrl',     onAuthUrl);

        this.seats.set(id, {
            cleanup: () => {
                if (!seat.isDestroyed) {
                    seat.un('stateChange', onStateChange);
                    seat.un('authUrl',     onAuthUrl)
                }
            },
            seat
        });

        return () => this.unregisterSeat(id)
    }

    /**
     * @summary Executes an `agent`-type login via `seat.authenticate({methodId})`, handles any
     * returned browser URL under `https:`-only auto-open rules, and opens the waiting session.
     * @param {Neo.ai.services.fleet.acp.Seat} seat
     * @param {String}                         seatId
     * @param {Object}                         method
     * @param {AbortSignal}                    signal
     * @returns {Promise<Object>}
     * @protected
     */
    async runAgentLogin(seat, seatId, method, signal) {
        const answer = await seat.authenticate({methodId: method.id}, {signal});

        if (signal.aborted) {
            return {cancelled: true, seatState: seat.state}
        }

        const urlInfo = extractAuthUrl(answer);

        if (urlInfo) {
            await this.handleAuthUrl(seat, seatId, method.id, urlInfo)
        }

        if (signal.aborted) {
            return {cancelled: true, seatState: seat.state}
        }

        const seatState = await seat.openSession();

        return {browserUrl: urlInfo, cancelled: false, seatState}
    }

    /**
     * @summary Executes a `terminal`-type login by running the installed `seat.command` with the
     * frozen `initialize` `terminalArgs` inside the seat's isolated home env, then reconnecting the
     * seat while preserving queued prompts and wakes.
     * @param {Neo.ai.services.fleet.acp.Seat} seat
     * @param {String}                         seatId
     * @param {Object}                         method
     * @param {AbortSignal}                    signal
     * @returns {Promise<Object>}
     * @protected
     */
    async runTerminalLogin(seat, seatId, method, signal) {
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
                args   : [...method.terminalArgs],
                command: seat.command,
                cwd    : seat.cwd,
                env,
                seatId,
                signal
            });

        if (signal.aborted || outcome?.cancelled) {
            return {cancelled: true, seatState: seat.state}
        }

        if (outcome?.code !== 0) {
            return {
                cancelled: true,
                error    : `Terminal login exited with ${outcome?.signal ?? `code ${outcome?.code ?? 'unknown'}`}.`,
                seatState: seat.state
            }
        }

        const seatState = await seat.reconnectAfterLogin();

        return {browserUrl: null, cancelled: false, seatState}
    }

    /**
     * @summary Fleet wire verb `startSeatLogin({agentId, methodId})`: begins one login at a time for
     * an admitted seat operator using a method advertised during `initialize`. Unknown methods and
     * concurrent logins for the same seat are refused fail-closed.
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

        const
            {seat} = entry,
            method = seat.getAuthMethod(chosenId);

        if (!method) {
            return {agentId: seatId, methodId: chosenId, ok: false, reason: 'unknown-auth-method', status: 'rejected'}
        }

        const
            abortController = new AbortController(),
            tracker         = {abortController, cancelled: false, methodId: method.id};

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
                ? await this.runTerminalLogin(seat, seatId, method, abortController.signal)
                : await this.runAgentLogin(seat, seatId, method, abortController.signal);

            if (tracker.cancelled || abortController.signal.aborted || outcome.cancelled) {
                await seat.stop();
                seat.setLoginStatus({
                    browserUrl   : null,
                    error        : outcome.error ?? null,
                    inFlight     : false,
                    methodId     : method.id,
                    nextStep     : CANCEL_NEXT_STEP,
                    overrideState: 'cancelled'
                });
                this.fire('loginChange', {agentId: seatId, loginState: seat.loginState, seatState: seat.state});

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
            if (tracker.cancelled || abortController.signal.aborted) {
                await seat.stop();
                seat.setLoginStatus({
                    browserUrl   : null,
                    error        : null,
                    inFlight     : false,
                    methodId     : method.id,
                    nextStep     : CANCEL_NEXT_STEP,
                    overrideState: 'cancelled'
                });
                this.fire('loginChange', {agentId: seatId, loginState: seat.loginState, seatState: seat.state});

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
            if (this.inFlight.get(seatId) === tracker) {
                this.inFlight.delete(seatId)
            }
        }
    }

    /**
     * @summary Unregisters a seat from login coordination and removes its event listeners.
     * @param {String} seatId
     */
    unregisterSeat(seatId) {
        const entry = this.seats.get(seatId);

        if (!entry) return;

        this.seats.delete(seatId);
        entry.cleanup()
    }
}

export default Neo.setupClass(LoginService);
