import {execFileSync}  from 'node:child_process';
import path            from 'node:path';
import fs              from 'node:fs';
import {fileURLToPath} from 'node:url';

/** @summary Refuses symbolic-link ancestors before creating or opening a vendor config directory. */
function assertDirectoryChain(directory) {
    for (let current = directory; ; current = path.dirname(current)) {
        try {
            const stat = fs.lstatSync(current);
            if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Unsafe configuration directory');
        } catch (error) { if (error.code !== 'ENOENT') throw error }
        if (current === path.dirname(current)) break
    }
}

/** @module ai/daemons/wake/antigravityWakeSidecar
 * @summary App-launched per-instance pump; the host dispatcher owns lease and request authority.
 */

const DIRECT_FAILURE_CODES = new Set(['AGY_ANCESTOR_UNAVAILABLE', 'AGY_CAPABILITY_UNAVAILABLE', 'AGY_TICK_STALLED']);
const STAGE_FAILURE_CODES  = Object.freeze(Object.assign(Object.create(null), {
    args    : 'AGY_ARGS_INVALID',
    dispatch: 'AGY_DISPATCH_FAILURE',
    import  : 'AGY_IMPORT_FAILURE'
}));
const SAFE_SYMBOLIC_CODE = /^[A-Z][A-Z0-9_]{1,47}$/;
export const DEFAULT_PS_TIMEOUT_MS     = 5_000;
export const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
export const DEFAULT_TICK_TIMEOUT_MS   = 30_000;

/** @summary Terminates a wedged sidecar with `SIGKILL`, bypassing `process.exit()`'s `uv__threadpool_cleanup` deadlock. */
export function hardExitAntigravitySidecar() {
    process.kill(process.pid, 'SIGKILL')
}

/**
 * @summary Tags an error with its sidecar lifecycle stage while preserving direct failure codes and immutable inputs.
 * @param {String} stage
 * @param {unknown} error
 * @returns {Error}
 */
function tagSidecarError(stage, error) {
    if (error && typeof error === 'object') {
        if (DIRECT_FAILURE_CODES.has(error.code) || typeof error.sidecarStage === 'string') return error;
        if (!Object.isFrozen(error) && Object.isExtensible(error)) {
            error.sidecarStage = stage;
            return error;
        }
        const wrapped = new Error('Antigravity sidecar failure', {cause: error});
        wrapped.sidecarStage = stage;
        if (typeof error.code === 'string') wrapped.code = error.code;
        return wrapped;
    }
    const wrapped = new Error('Antigravity sidecar failure', {cause: error});
    wrapped.sidecarStage = stage;
    return wrapped;
}

/**
 * @summary Classifies a sidecar failure into a bounded symbolic reason token without leaking paths, messages, or values.
 * @param {unknown} error
 * @returns {String}
 */
export function classifyAntigravitySidecarFailure(error) {
    const directCode = typeof error?.code === 'string' ? error.code : null;
    if (directCode && DIRECT_FAILURE_CODES.has(directCode)) return directCode;

    const stage = typeof error?.sidecarStage === 'string' && Object.hasOwn(STAGE_FAILURE_CODES, error.sidecarStage)
        ? STAGE_FAILURE_CODES[error.sidecarStage]
        : null;
    const base     = stage || 'AGY_STARTUP_FAILURE';
    const rawCode  = directCode ?? (typeof error?.cause?.code === 'string' ? error.cause.code : null);
    const safeCode = rawCode && SAFE_SYMBOLIC_CODE.test(rawCode) && rawCode !== base ? rawCode : null;

    return safeCode ? `${base}:${safeCode}` : base;
}

/** @summary Finds the unique Antigravity App main ancestor in a host process census. */
export function resolveAntigravitySidecarAncestor({sidecarPid, rows}) {
    if (!Number.isSafeInteger(sidecarPid) || sidecarPid <= 0 || !Array.isArray(rows)) return null;
    const byPid = new Map();
    for (const row of rows) {
        if (!Number.isSafeInteger(row.pid) || !Number.isSafeInteger(row.ppid) || byPid.has(row.pid)) return null;
        byPid.set(row.pid, row);
    }
    let   current = byPid.get(sidecarPid);
    const seen    = new Set();
    while (current && !seen.has(current.pid)) {
        seen.add(current.pid);
        const command = current.command || '';
        const match   = command.match(/^(.*?\/Antigravity\.app)\/Contents\/MacOS\/Antigravity(?:\s|$)/);
        if (match) {
            const profile = command.match(/(?:^|\s)--user-data-dir=(.*?)(?=\s--|$)/);
            if (!profile || !path.isAbsolute(profile[1]) || !current.startedAt || !path.isAbsolute(match[1])) return null;
            return {appPid:current.pid, appStart:current.startedAt, appBundle:match[1], instanceHome:profile[1]};
        }
        current = byPid.get(current.ppid);
    }
    return null;
}

/** @summary Reads only process metadata needed to bind the sidecar to its App ancestor, under a bounded `ps` timeout. */
export function readAntigravityProcessRows({timeoutMs = DEFAULT_PS_TIMEOUT_MS, exec = execFileSync} = {}) {
    const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PS_TIMEOUT_MS;
    const output  = exec('ps', ['-axo', 'pid=,ppid=,lstart=,command='], {
        encoding : 'utf8',
        maxBuffer: 8 * 1024 * 1024,
        timeout,
        env      : {LC_ALL: 'C', TZ: 'UTC'}
    });
    return output.split('\n').map(line => {
        const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.*)$/);
        return m && {pid:Number(m[1]), ppid:Number(m[2]), startedAt:m[3].replace(/\s+/g,' '), command:m[4]};
    }).filter(Boolean);
}

/**
 * @summary Validates the vendor's bare loopback host:port or an HTTP(S) loopback origin.
 * The original environment is never rewritten; this only gates the App-provided capability.
 */
export function validateAntigravitySidecarCapability({environment, appBundle, realpath = fs.realpathSync}) {
    try {
        const address = environment?.ANTIGRAVITY_LS_ADDRESS;
        if (typeof address !== 'string') return false;
        const match = /^(?:(?:https?):\/\/)?(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(?:\/)?$/.exec(address);
        if (!match || Number(match[1]) > 65535) return false;
        // A bare address has no path, including a slash; a URL may use its canonical root slash.
        if (!address.includes('://') && address.endsWith('/')) return false;
        const bundle = realpath(appBundle), exe = realpath(environment.ANTIGRAVITY_AGENTAPI_EXE);
        return exe === path.join(bundle, 'Contents', 'Resources', 'bin', 'language_server');
    } catch { return false }
}

/**
 * @summary Calls the host dispatcher for one attested App ancestor and one fixed receiver state.
 * The host dispatcher independently verifies the App lease, registered profile, current root and
 * request nonce before sending; a discovered App process alone confers no routing authority.
 */
export async function runAntigravitySidecar({stateDir, manifestPath, environment = process.env, sidecarPid = process.pid,
    signal, intervalMs = 1000, tickTimeoutMs = DEFAULT_TICK_TIMEOUT_MS, readRows = readAntigravityProcessRows,
    validateCapability = validateAntigravitySidecarCapability, dispatch}) {
    if (!path.isAbsolute(stateDir || '') || !path.isAbsolute(manifestPath || '') ||
        !Number.isSafeInteger(intervalMs) || intervalMs < 100 ||
        !Number.isSafeInteger(tickTimeoutMs) || tickTimeoutMs <= 0 || typeof dispatch !== 'function') throw new TypeError('Invalid sidecar configuration');
    while (!signal?.aborted) {
        const app = resolveAntigravitySidecarAncestor({sidecarPid, rows:readRows()});
        if (!app) {
            const error = new Error('Antigravity App ancestor unavailable');
            error.code = 'AGY_ANCESTOR_UNAVAILABLE';
            throw error
        }
        if (!validateCapability({environment, appBundle:app.appBundle})) {
            const error = new Error('Antigravity App capability unavailable');
            error.code = 'AGY_CAPABILITY_UNAVAILABLE';
            throw error
        }
        let tickTimer = null;
        let stalled   = false;
        try {
            await new Promise((resolve, reject) => {
                tickTimer = setTimeout(() => {
                    if (signal?.aborted) return;
                    stalled = true;
                    const error = new Error('Antigravity sidecar tick stalled');
                    error.code  = 'AGY_TICK_STALLED';
                    reject(error);
                }, tickTimeoutMs);
                Promise.resolve()
                    .then(() => dispatch({stateDir, manifestPath, environment, sidecarPid, signal, ...app}))
                    .then(resolve, reject);
            });
        } catch (error) {
            if (stalled) throw error;
            if (signal?.aborted) break;
            throw tagSidecarError('dispatch', error);
        } finally {
            if (tickTimer !== null) clearTimeout(tickTimer);
        }
        if (signal?.aborted) break;
        await new Promise(resolve => {
            const timer = setTimeout(done, intervalMs);
            function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
            signal?.addEventListener('abort', done, {once:true});
            if (signal?.aborted) done();
        });
    }
}

/**
 * @summary Runs a sidecar coroutine with `SIGTERM`/`SIGINT` abort propagation and `SIGKILL` escalation on
 * shutdown-grace expiry or `AGY_TICK_STALLED`, preventing wedged orphans and `uv__threadpool_cleanup` deadlocks.
 * @param {Object}   options
 * @param {Function} options.run
 * @param {Number}   [options.shutdownGraceMs=DEFAULT_SHUTDOWN_GRACE_MS]
 * @param {Function} [options.registerSignal]
 * @param {Function} [options.unregisterSignal]
 * @param {Function} [options.forceExit=hardExitAntigravitySidecar]
 * @param {Object}   [options.logger=console]
 * @returns {Promise<*>}
 */
export async function runAntigravitySidecarWithShutdown({
    run,
    shutdownGraceMs  = DEFAULT_SHUTDOWN_GRACE_MS,
    registerSignal   = (sig, fn) => process.once(sig, fn),
    unregisterSignal = (sig, fn) => process.off(sig, fn),
    forceExit        = hardExitAntigravitySidecar,
    logger           = console
}) {
    const controller = new AbortController();
    let   timer      = null;

    const handleSignal = exitCode => () => {
        if (!controller.signal.aborted) {
            controller.abort();
        }
        if (timer === null) {
            timer = setTimeout(() => forceExit(exitCode), shutdownGraceMs);
        }
    };
    const onTerm = handleSignal(143);
    const onInt  = handleSignal(130);

    registerSignal('SIGTERM', onTerm);
    registerSignal('SIGINT',  onInt);

    try {
        return await run(controller.signal)
    } catch (error) {
        if (classifyAntigravitySidecarFailure(error) === 'AGY_TICK_STALLED') {
            logger.error?.('Antigravity sidecar stopped: AGY_TICK_STALLED');
            forceExit(1);
        }
        throw error
    } finally {
        if (timer !== null) clearTimeout(timer);
        unregisterSignal('SIGTERM', onTerm);
        unregisterSignal('SIGINT',  onInt);
    }
}

async function main() {
    const args = process.argv.slice(2);
    if (args.length !== 4 || args[0] !== '--manifest' || args[2] !== '--state' ||
        !path.isAbsolute(args[1] || '') || !path.isAbsolute(args[3] || '')) {
        throw tagSidecarError('args', new Error('Expected absolute --manifest and --state paths'));
    }
    let dispatchAntigravitySidecarRecords;
    try {
        ({dispatchAntigravitySidecarRecords} = await import('./fleetPrimarySessionWake.mjs'));
    } catch (error) {
        throw tagSidecarError('import', error);
    }
    await runAntigravitySidecarWithShutdown({
        run: signal => runAntigravitySidecar({
            manifestPath: args[1],
            stateDir    : args[3],
            signal,
            dispatch    : dispatchAntigravitySidecarRecords
        })
    });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        console.error('Antigravity sidecar stopped: ' + classifyAntigravitySidecarFailure(error));
        process.exitCode = 1
    });
}

/**
 * @summary Validates the send-only sidecar definition without writing the configuration root.
 * Existing unrelated configuration is preserved. A different existing owned definition is refused.
 * The caller owns App generation selection and must not invoke this for a live, unconsented seat.
 */
export function inspectAntigravitySidecar({configDir, nodePath, modulePath, manifestPath, stateDir, previous}) {
    for (const value of [configDir, nodePath, modulePath, manifestPath, stateDir]) {
        if (!path.isAbsolute(value || '')) throw new TypeError('Absolute sidecar paths required');
    }
    const id = 'neo-primary-session', sidecarDir = path.join(configDir, 'sidecars', id);
    assertDirectoryChain(sidecarDir);
    const configPath = path.join(configDir, 'config.json'), definitionPath = path.join(sidecarDir, 'sidecar.json');
    const definition = {description:'Neo primary session wake', command:nodePath,
        args:[modulePath,'--manifest',manifestPath,'--state',stateDir],
        env:{ELECTRON_RUN_AS_NODE:'1'}, restart_policy:'on-failure'};
    if (previous && (!path.isAbsolute(previous.nodePath || '') || !path.isAbsolute(previous.modulePath || ''))) throw new TypeError('Invalid previous runtime');
    const oldDefinition = previous && {...definition, command:previous.nodePath,
        args:[previous.modulePath,'--manifest',manifestPath,'--state',stateDir]};
    const readRegular = file => {
        try {
            const stat = fs.lstatSync(file);
            if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe configuration file');
            return fs.readFileSync(file, 'utf8');
        } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    };
    const previousDefinition = readRegular(definitionPath), previousConfig = readRegular(configPath);
    const actualDefinition   = previousDefinition === null ? null : JSON.parse(previousDefinition);
    const replacing          = actualDefinition !== null && JSON.stringify(actualDefinition) !== JSON.stringify(definition);
    if (replacing && (!oldDefinition || JSON.stringify(actualDefinition) !== JSON.stringify(oldDefinition))) {
        throw new Error('Conflicting owned sidecar definition');
    }
    const config = previousConfig === null ? {} : JSON.parse(previousConfig);
    if (!config || typeof config !== 'object' || Array.isArray(config) ||
        (config.sidecars !== undefined && (!config.sidecars || typeof config.sidecars !== 'object' || Array.isArray(config.sidecars)))) {
        throw new Error('Invalid sidecar configuration');
    }
    const existing = config.sidecars?.[id];
    // projectId selects where the App would create a conversation. This sidecar only sends to
    // a verified existing conversation, so it preserves that preference without using it.
    if (existing !== undefined && (!actualDefinition || existing?.enabled !== true ||
        Object.keys(existing).some(key => !['enabled', 'projectId', 'schemaVersion'].includes(key)) ||
        (Object.hasOwn(existing, 'projectId') && (typeof existing.projectId !== 'string' || !existing.projectId.trim())) ||
        (Object.hasOwn(existing, 'schemaVersion') && existing.schemaVersion !== 1))) {
        throw new Error('Conflicting owned sidecar configuration');
    }
    if (replacing && existing === undefined) throw new Error('Previous sidecar is not enabled');
    return {id, sidecarDir, configPath, definitionPath, definition, previousDefinition, replacing, config, existing}
}

/** @summary Installs an inspected sidecar, rechecking ownership under the config lock. */
export async function materializeAntigravitySidecar(options) {
    const initial = inspectAntigravitySidecar(options);
    fs.mkdirSync(initial.sidecarDir, {recursive:true, mode:0o700});
    const {withOutboxLock}      = await import('./outboxLock.mjs');
    const {writeFileAtomicSync} = await import('../../services/shared/atomicFileWrite.mjs');
    return withOutboxLock(initial.configPath, async () => {
        const {id, configPath, definitionPath, definition, previousDefinition, replacing, config, existing} = inspectAntigravitySidecar(options);
        if (previousDefinition === null || replacing) writeFileAtomicSync(definitionPath, JSON.stringify(definition, null, 2) + '\n', {mode:0o600});
        if (existing === undefined) {
            config.sidecars = {...config.sidecars, [id]:{enabled:true}};
            writeFileAtomicSync(configPath, JSON.stringify(config, null, 2) + '\n', {mode:0o600, preserveMode:true});
        }
        return {state:'configured', sidecarId:id, definitionPath};
    });
}

/** @summary Prepares the two hook registrations in an explicit workspace, preserving other hooks. */
export async function materializeAntigravityWakeHooks({workspaceRoot,nodePath,hookPath,manifestPath,stateDir,previous}) {
    for (const value of [workspaceRoot,nodePath,hookPath,manifestPath,stateDir]) {
        if (!path.isAbsolute(value || '') || value.includes('\0')) throw new TypeError('Absolute hook paths required');
    }
    const quote    = value => "'" + value.replace(/'/g, "'\\\\''") + "'";
    const hooksDir = path.join(workspaceRoot,'.agents'), file=path.join(hooksDir,'hooks.json');
    assertDirectoryChain(hooksDir);
    if (previous && (!path.isAbsolute(previous.nodePath || '') || !path.isAbsolute(previous.hookPath || ''))) throw new TypeError('Invalid previous runtime');
    const entries = (node, hook) => {
        const command = event => 'ELECTRON_RUN_AS_NODE=1 ' + [node,hook,'--event',event,'--manifest',manifestPath,'--state',stateDir].map(quote).join(' ');
        return {SessionStart:[{command:command('SessionStart')}],PreInvocation:[{command:command('PreInvocation')}]}
    };
    const desired = entries(nodePath,hookPath), old = previous && entries(previous.nodePath,previous.hookPath);
    fs.mkdirSync(hooksDir,{recursive:true,mode:0o700});
    const {withOutboxLock}      = await import('./outboxLock.mjs');
    const {writeFileAtomicSync} = await import('../../services/shared/atomicFileWrite.mjs');
    return withOutboxLock(file,async()=>{
        let config = {};
        try {
            const stat = fs.lstatSync(file);
            if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe hooks file');
            config=JSON.parse(fs.readFileSync(file,'utf8'));
        } catch (error) { if (error.code !== 'ENOENT') throw error }
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid hooks file');
        const actual = config['neo-primary-session'];
        if (actual !== undefined && JSON.stringify(actual) !== JSON.stringify(desired) &&
            (!old || JSON.stringify(actual) !== JSON.stringify(old))) throw new Error('Conflicting owned hooks');
        if (JSON.stringify(actual) === JSON.stringify(desired)) return {state:'configured',path:file};
        config['neo-primary-session']=desired;
        writeFileAtomicSync(file,JSON.stringify(config,null,2)+'\n',{mode:0o600,preserveMode:true});
        return {state:'configured',path:file};
    });
}
