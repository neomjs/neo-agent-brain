/**
 * @module ai/services/fleet/acp/loginHelpers
 * @summary Pure helpers for ACP seat authentication: normalizing `initialize` `authMethods`,
 * projecting the public `login-needed` card shape, classifying browser login URLs (`https:` only
 * for automatic open), isolating per-seat terminal login environments, and building reactive
 * `loginState` snapshots.
 *
 * Pure module: no Neo class, no process spawning, no disk I/O, and zero credential retention.
 */

import {pickAmbientEnv} from '../deriveHarnessLaunchSpec.mjs';

/**
 * Environment keys that anchor a seat's isolated home and credential store. A vendor method's
 * declared `env` may never overwrite any of these when the seat provides its own isolated values.
 * @type {ReadonlySet<String>}
 */
export const SEAT_HOME_ENV_KEYS = Object.freeze(new Set([
    'HOME',
    'USERPROFILE',
    'XDG_CACHE_HOME',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME'
]));

/**
 * Caller-supplied provenance keys rejected on Fleet login wire requests so operator authority
 * always comes exclusively from Fleet transport admission.
 * @type {ReadonlySet<String>}
 */
export const FORGED_LOGIN_PROVENANCE_KEYS = Object.freeze(new Set([
    'actor', 'admittedPrincipal', 'decidedAt', 'decidedBy', 'from',
    'operatorPrincipal', 'ownerPrincipal', 'principal', 'provenance',
    'subject', 'viewer', 'viewerIdentity', 'who'
]));

const
    CONTROL_CHAR_RE       = /[\u0000-\u001f\u007f]/,
    DISALLOWED_METHOD_ENV = /^(?:NEO_|GH_TOKEN$|GITHUB_TOKEN$|GITLAB_TOKEN$|OPENAI_API_KEY$|ANTHROPIC_API_KEY$|GEMINI_API_KEY$)/i,
    URL_KEYS              = ['verificationUriComplete', 'verification_uri_complete', 'url', 'authUrl', 'loginUrl', 'verificationUri', 'verification_uri', 'uri'];

/**
 * @summary Checks whether `value` is a plain JSON-like object (excluding arrays and null).
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @summary Checks whether `value` is a clean string without null bytes.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isCleanString(value) {
    return typeof value === 'string' && !value.includes('\u0000')
}

/**
 * @summary Validates a string array of CLI arguments declared in `initialize`'s `authMethods`.
 * @param {*} rawArgs
 * @returns {ReadonlyArray<String>}
 * @private
 */
function normalizeStringArgs(rawArgs) {
    if (!Array.isArray(rawArgs)) return Object.freeze([]);

    const clean = [];

    for (const item of rawArgs) {
        if (!isCleanString(item)) return Object.freeze([]);
        clean.push(item)
    }

    return Object.freeze(clean)
}

/**
 * @summary Validates a plain string-to-string env map declared in `initialize`'s `authMethods`.
 * Strips control/null bytes and Fleet-owned secret keys.
 * @param {*} rawEnv
 * @returns {Readonly<Object<String, String>>}
 * @private
 */
function normalizeMethodEnv(rawEnv) {
    if (!isPlainObject(rawEnv)) return Object.freeze({});

    const clean = {};

    for (const [key, value] of Object.entries(rawEnv)) {
        if (
            typeof key === 'string' &&
            key.length > 0 &&
            !CONTROL_CHAR_RE.test(key) &&
            !DISALLOWED_METHOD_ENV.test(key) &&
            isCleanString(value)
        ) {
            clean[key] = value
        }
    }

    return Object.freeze(clean)
}

/**
 * @summary Checks whether `params` carries any caller-supplied provenance or operator-identity
 * field that must come strictly from Fleet transport admission.
 * @param {*} params
 * @returns {Boolean}
 */
export function hasForgedLoginProvenanceKey(params) {
    return isPlainObject(params) && Object.keys(params).some(key => FORGED_LOGIN_PROVENANCE_KEYS.has(key))
}

/**
 * @summary Normalizes an agent's `initialize` `authMethods` list (supporting both ACP v1 `id` /
 * `_meta['terminal-auth']` and ACP v2 `methodId` / `type` / `args` / `env`) into frozen internal
 * descriptors.
 *
 * Security invariant: any `command` field inside `_meta['terminal-auth']` is deliberately ignored
 * so terminal logins always run the installed `seat.command` and never a foreign binary path.
 * @param {Array} [rawMethods=[]]
 * @returns {ReadonlyArray<Readonly<{description: String, id: String, name: String, terminalArgs: ReadonlyArray<String>, terminalEnv: Readonly<Object<String, String>>, type: ('agent'|'terminal')}>>}
 */
export function normalizeAuthMethods(rawMethods=[]) {
    if (!Array.isArray(rawMethods)) return Object.freeze([]);

    const
        seen   = new Set(),
        result = [];

    for (const raw of rawMethods) {
        if (!isPlainObject(raw)) continue;

        const id = typeof raw.id === 'string' && raw.id.trim()
            ? raw.id.trim()
            : (typeof raw.methodId === 'string' && raw.methodId.trim() ? raw.methodId.trim() : '');

        if (!id || seen.has(id)) continue;

        seen.add(id);

        const
            metaTerminal = isPlainObject(raw._meta?.['terminal-auth']) ? raw._meta['terminal-auth'] : null,
            type         = raw.type === 'terminal' || metaTerminal ? 'terminal' : 'agent',
            name         = typeof raw.name === 'string' && raw.name.trim()
                ? raw.name.trim()
                : (typeof metaTerminal?.label === 'string' && metaTerminal.label.trim() ? metaTerminal.label.trim() : id),
            description  = typeof raw.description === 'string' ? raw.description.trim() : '',
            rawArgs      = Array.isArray(metaTerminal?.args) ? metaTerminal.args : raw.args,
            rawEnv       = isPlainObject(metaTerminal?.env) && Object.keys(metaTerminal.env).length
                ? metaTerminal.env
                : raw.env;

        result.push(Object.freeze({
            description,
            id,
            name,
            terminalArgs: type === 'terminal' ? normalizeStringArgs(rawArgs) : Object.freeze([]),
            terminalEnv : type === 'terminal' ? normalizeMethodEnv(rawEnv)   : Object.freeze({}),
            type
        }))
    }

    return Object.freeze(result)
}

/**
 * @summary Projects normalized `authMethods` into the exact public card/wire shape
 * `{description, id, name, type}` without internal terminal execution fields.
 * @param {Array} [normalizedMethods=[]]
 * @returns {ReadonlyArray<Readonly<{description: String, id: String, name: String, type: ('agent'|'terminal')}>>}
 */
export function projectPublicAuthMethods(normalizedMethods=[]) {
    if (!Array.isArray(normalizedMethods)) return Object.freeze([]);

    return Object.freeze(normalizedMethods.map(({description, id, name, type}) => Object.freeze({
        description,
        id,
        name,
        type
    })))
}

/**
 * @summary Classifies a browser login URL from an agent. Always preserves the full exact URL string
 * for display, and permits opening without a second confirmation **only** for `https:` URLs.
 * Non-`https:` schemes (`http:`, `file:`, `javascript:`, custom schemes) require explicit confirmation
 * and never auto-open.
 * @param {*} rawUrl
 * @returns {Readonly<{autoOpen: Boolean, requiresConfirmation: Boolean, scheme: String, url: String, warning: String|null}>|null}
 */
export function classifyLoginUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return null;

    const trimmed = rawUrl.trim();

    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;

    let parsed;

    try {
        parsed = new URL(trimmed)
    } catch {
        return null
    }

    const
        scheme   = parsed.protocol.replace(/:$/, '').toLowerCase(),
        autoOpen = parsed.protocol === 'https:';

    return Object.freeze({
        autoOpen,
        requiresConfirmation: !autoOpen,
        scheme,
        url                 : trimmed,
        warning             : autoOpen
            ? null
            : `Login URL uses "${scheme}:" instead of "https:" and requires confirmation before opening.`
    })
}

/**
 * @summary Extracts and classifies the first explicit browser login URL from an `authenticate` /
 * `auth/login` response or auth notification payload.
 * @param {*} payload
 * @returns {Readonly<{autoOpen: Boolean, requiresConfirmation: Boolean, scheme: String, url: String, warning: String|null}>|null}
 */
export function extractAuthUrl(payload) {
    if (typeof payload === 'string') return classifyLoginUrl(payload);
    if (!isPlainObject(payload))     return null;

    const containers = [payload, payload._meta, payload.meta, payload.data].filter(isPlainObject);

    for (const container of containers) {
        for (const key of URL_KEYS) {
            if (typeof container[key] === 'string') {
                const classified = classifyLoginUrl(container[key]);

                if (classified) return classified
            }
        }
    }

    return null
}

/**
 * @summary Builds the isolated environment for a terminal login run: starts from the ambient
 * allowlist (`pickAmbientEnv`), merges sanitized `initialize` method env without letting it
 * override seat-owned home variables, and overlays the seat's own `env` (`HOME`, `XDG_*`) on top
 * so two seats of the same vendor sign into two independent accounts.
 * @param {Object}        [options={}]
 * @param {Object}        [options.ambientEnv=process.env]
 * @param {Object|null}   [options.methodEnv=null]
 * @param {Object|null}   [options.seatEnv=null]
 * @returns {Object<String, String>}
 */
export function buildTerminalLoginEnv({ambientEnv=process.env, methodEnv=null, seatEnv=null}={}) {
    const
        env      = {...pickAmbientEnv(ambientEnv)},
        safeSeat = isPlainObject(seatEnv) ? seatEnv : {};

    if (isPlainObject(methodEnv)) {
        for (const [key, value] of Object.entries(methodEnv)) {
            if (
                !DISALLOWED_METHOD_ENV.test(key) &&
                !(SEAT_HOME_ENV_KEYS.has(key) && Object.hasOwn(safeSeat, key)) &&
                isCleanString(value)
            ) {
                env[key] = value
            }
        }
    }

    for (const [key, value] of Object.entries(safeSeat)) {
        if (isCleanString(value)) {
            env[key] = value
        }
    }

    return env
}

/**
 * @summary Builds the frozen secret-free `Seat#loginState` snapshot consumed by roster cards,
 * transcripts, and `LoginService`.
 * @param {Object}        [options={}]
 * @param {Object|null}   [options.browserUrl=null]      Classified URL object from {@link classifyLoginUrl}.
 * @param {String|null}   [options.error=null]           Agent's own auth error text (fallback when `methods` is empty).
 * @param {Boolean}       [options.inFlight=false]       Whether a login attempt is currently running.
 * @param {Boolean}       [options.logoutSupported=false] Whether the agent advertised `auth.logout`.
 * @param {String|null}   [options.methodId=null]        Active or last-attempted auth method id.
 * @param {Array}         [options.methods=[]]           Public `{description, id, name, type}` auth methods.
 * @param {String|null}   [options.nextStep=null]        Actionable next step (e.g. after cancellation).
 * @param {String|null}   [options.overrideState=null]   Explicit login sub-state (`'authenticating'` | `'cancelled'`).
 * @param {String}        [options.seatState='stopped']  Current `Seat#state`.
 * @param {Number}        [options.waitingPrompts=0]     Queued prompts waiting for login completion.
 * @param {Number}        [options.waitingWakes=0]       Queued wakes waiting for login completion.
 * @returns {Readonly<Object>}
 */
export function buildLoginStateSnapshot({
    browserUrl=null,
    error=null,
    inFlight=false,
    logoutSupported=false,
    methodId=null,
    methods=[],
    nextStep=null,
    overrideState=null,
    seatState='stopped',
    waitingPrompts=0,
    waitingWakes=0
}={}) {
    const
        publicMethods = projectPublicAuthMethods(methods),
        state         = inFlight
            ? 'authenticating'
            : (overrideState === 'cancelled' && seatState === 'stopped'
                ? 'cancelled'
                : (seatState === 'login' ? 'login-needed' : 'ready'));

    return Object.freeze({
        browserUrl                    : browserUrl?.url ?? null,
        browserUrlRequiresConfirmation: browserUrl ? browserUrl.requiresConfirmation : false,
        browserUrlSafe                : browserUrl ? browserUrl.autoOpen : false,
        browserUrlScheme              : browserUrl?.scheme ?? null,
        browserUrlWarning             : browserUrl?.warning ?? null,
        error                         : typeof error === 'string' && error.trim() ? error.trim() : null,
        inFlight                      : Boolean(inFlight),
        logoutSupported               : Boolean(logoutSupported),
        methodId                      : typeof methodId === 'string' && methodId.trim() ? methodId.trim() : null,
        methods                       : publicMethods,
        nextStep                      : typeof nextStep === 'string' && nextStep.trim() ? nextStep.trim() : null,
        state,
        waitingPrompts                : Math.max(0, Number(waitingPrompts) || 0),
        waitingWakes                  : Math.max(0, Number(waitingWakes) || 0)
    })
}

/**
 * @summary Builds a seat's current {@link buildLoginStateSnapshot} from its reactive state,
 * frozen `initialize` methods, active override, and queued prompt/wake counts.
 * @param {Object} seat
 * @returns {Readonly<Object>}
 */
export function buildSeatLoginState(seat) {
    const override = seat.loginStatusOverride;

    return buildLoginStateSnapshot({
        browserUrl     : override?.browserUrl ?? null,
        error          : override?.error !== undefined ? override.error : seat.lastAuthError,
        inFlight       : Boolean(override?.inFlight),
        logoutSupported: Boolean(seat.agent?.supportsLogout),
        methodId       : override?.methodId ?? null,
        methods        : seat.authMethodsSnapshot,
        nextStep       : override?.nextStep ?? null,
        overrideState  : override?.overrideState ?? null,
        seatState      : seat.state,
        waitingPrompts : seat.queue.length,
        waitingWakes   : seat.wakeQueue.length
    })
}

/**
 * @summary Looks up one normalized auth method by trimmed `methodId` from a frozen method list.
 * @param {ReadonlyArray<Object>} methods
 * @param {String}                methodId
 * @returns {Object|null}
 */
export function findAuthMethod(methods, methodId) {
    if (typeof methodId !== 'string' || !methodId.trim()) return null;

    const target = methodId.trim();

    return (methods ?? []).find(item => item.id === target) ?? null
}

/**
 * @summary Escapes a POSIX shell argument with single quotes.
 * @param {String} value
 * @returns {String}
 */
export function shellQuote(value) {
    return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/**
 * @summary Builds the minimal POSIX shell entry script launched inside macOS Terminal.app, delegating
 * immediately to the Node interactive terminal runner so seat env values never undergo shell parsing.
 * @param {Object} options
 * @param {String} options.nodePath   Absolute path to the Node executable.
 * @param {String} options.runnerPath Absolute path to the ephemeral runner module.
 * @returns {String}
 */
export function buildDarwinTerminalEntryScript({nodePath, runnerPath}) {
    return `#!/bin/sh\nexec ${shellQuote(nodePath)} ${shellQuote(runnerPath)}\n`
}

/**
 * @summary Returns the standalone Node runner script executed inside an interactive macOS Terminal
 * window. It spawns the installed agent binary directly on Terminal's inherited TTY with the exact
 * seat-isolated environment from `spec.json`, writes `{childPid, wrapperPid}` to `pidFile`, forwards
 * termination/window-close signals (`SIGTERM`/`SIGINT`/`SIGHUP`) to the interactive child, and
 * atomically writes the real child's exit outcome to `statusFile`.
 * @param {String} specPath Absolute path to the `0o600` JSON spec file.
 * @returns {String}
 */
export function buildDarwinTerminalRunnerSource(specPath) {
    return [
        "import {spawn} from 'node:child_process';",
        "import fs      from 'node:fs';",
        '',
        `const specPath = ${JSON.stringify(specPath)};`,
        'const writeAtomic = (target, data) => {',
        "    const tmp = `${target}.tmp.${process.pid}`;",
        "    fs.writeFileSync(tmp, JSON.stringify(data), {mode: 0o600});",
        '    fs.renameSync(tmp, target);',
        '};',
        '',
        'let spec;',
        'try {',
        "    spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));",
        '} catch {',
        '    process.exit(1);',
        '}',
        '',
        'let settled = false;',
        'const finish = (outcome, exitCode) => {',
        '    if (settled) return;',
        '    settled = true;',
        '    try { writeAtomic(spec.statusFile, outcome); } catch {}',
        '    process.exit(exitCode);',
        '};',
        '',
        'if (fs.existsSync(spec.abortFile)) {',
        "    finish({cancelled: true, code: null, signal: 'ABORT'}, 130);",
        '}',
        '',
        "const child = spawn(spec.command, spec.args, {cwd: spec.cwd, env: spec.env, stdio: 'inherit'});",
        'try {',
        '    writeAtomic(spec.pidFile, {childPid: child.pid ?? null, wrapperPid: process.pid});',
        '} catch {',
        "    try { child.kill('SIGTERM'); } catch {}",
        '    process.exit(130);',
        '}',
        '',
        'if (fs.existsSync(spec.abortFile) || !fs.existsSync(specPath)) {',
        "    try { child.kill('SIGTERM'); } catch {}",
        "    finish({cancelled: true, code: null, signal: 'ABORT'}, 130);",
        '}',
        '',
        "for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {",
        '    process.on(sig, () => {',
        "        try { child.kill('SIGTERM'); } catch {}",
        '        if (fs.existsSync(spec.abortFile) || !fs.existsSync(specPath)) {',
        '            settled = true;',
        '            process.exit(130);',
        '        }',
        '        finish({cancelled: true, code: null, signal: sig}, 130);',
        '    });',
        '}',
        '',
        "child.once('error', error => {",
        '    finish({cancelled: false, code: null, error: error?.message ?? String(error), signal: null}, 1);',
        '});',
        "child.once('exit', (code, signal) => {",
        '    finish({cancelled: false, code: code ?? null, signal: signal ?? null}, code ?? 1);',
        '});',
        ''
    ].join('\n')
}

/**
 * @summary Parses an ephemeral terminal runner's JSON payload safely, returning `null` while absent or invalid.
 * @param {String} raw
 * @returns {Object|null}
 */
export function parseTerminalRunnerJson(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;

    try {
        const parsed = JSON.parse(raw);

        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch {
        return null
    }
}
