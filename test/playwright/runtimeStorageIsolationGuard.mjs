/**
 * @module test/playwright/runtimeStorageIsolationGuard
 * @summary Harness-level runtime storage isolation guard for unit tests (`better-sqlite3` & `chromadb`).
 *
 * Enforces strict run-owned runtime isolation across every unit spec regardless of whether it
 * imports `setup.mjs` or constructs `Database` / `ChromaClient` / `AdminClient` with literal,
 * variable, computed, or omitted arguments. Pure classifiers are exported for focused unit testing
 * without disarming the active suite hooks.
 */
import fs                      from 'node:fs';
import Module, {registerHooks} from 'node:module';
import path                    from 'node:path';
import process                 from 'node:process';

const
    PRELOAD_OPTION           = `--import=${import.meta.url}`,
    ACTIVE_SYMBOL            = Symbol.for('neo.playwright.runtime-storage-isolation-guard.active'),
    STATE_SYMBOL             = Symbol.for('neo.playwright.runtime-storage-isolation-guard.state'),
    WRAPPERS_SYMBOL          = Symbol.for('neo.playwright.runtime-storage-isolation-guard.wrappers'),
    DEFAULT_PROD_CHROMA_PORT = 8000,
    SQLITE_ENTRYPOINT_SUFFIX = '/node_modules/better-sqlite3/lib/index.js',
    CHROMA_ESM_SUFFIX        = '/node_modules/chromadb/dist/chromadb.mjs',
    CHROMA_CJS_SUFFIX        = '/node_modules/chromadb/dist/cjs/chromadb.cjs',
    wrappedTargets           = new WeakMap(),
    activeProxies            = new WeakSet(),
    trackedUrls              = {sqlite: new Set(), chromaEsm: new Set(), chromaCjs: new Set()};

const normalizeSlashes = value => String(value || '').replaceAll('\\', '/');

function parsePort(value) {
    if (value === undefined || value === null || value === '') return null;
    const num = Number(value);
    return Number.isInteger(num) && num > 0 && num <= 65535 ? num : null;
}

const normalizeHost     = host => String(host || 'localhost').trim().toLowerCase().replace(/^\[|\]$/g, '');
const isLoopbackHost    = host => { const h = normalizeHost(host); return h === 'localhost' || h === '127.0.0.1' || h === '::1'; };
const canonicalHost     = host => isLoopbackHost(host) ? '127.0.0.1' : normalizeHost(host);

/**
 * @summary Normalizes a path by resolving symlinks via its nearest existing ancestor.
 * @param {String} targetPath Target filesystem path.
 * @param {Function} [realpathSync=fs.realpathSync] Symlink-resolution seam for tests.
 * @returns {String}
 */
export function resolveRealPath(targetPath, realpathSync = fs.realpathSync) {
    let current = path.resolve(targetPath);
    const tail  = [];
    while (true) {
        try {
            const real = realpathSync(current);
            return tail.length ? path.join(real, ...tail.reverse()) : real;
        } catch {
            const parent = path.dirname(current);
            if (parent === current) return path.resolve(targetPath);
            tail.push(path.basename(current));
            current = parent;
        }
    }
}

function isPathWithinRoot(candidatePath, rootPath) {
    const rel = path.relative(rootPath, candidatePath);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function inspectSqliteUri(uri) {
    try {
        const parsed = new URL(uri);
        if (parsed.searchParams.get('mode') === 'memory' || parsed.pathname === ':memory:' || parsed.pathname === '/:memory:') {
            return {isMemoryUri: true, filePath: null};
        }
        return {isMemoryUri: false, filePath: fileURLToPathCompat(parsed)};
    } catch {
        return {isMemoryUri: false, filePath: uri.replace(/^file:(?:\/\/)?/, '').split(/[?#]/)[0]};
    }
}

function fileURLToPathCompat(url) {
    let pathname = decodeURIComponent(url.pathname || '');
    if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(pathname)) pathname = pathname.slice(1);
    return pathname;
}

const allowSqlite = (reason, rawTarget = '') => ({allowed: true, reason, rawTarget, resolvedPath: null, allowedRoots: []});

/**
 * @summary Pure classifier deciding whether a `better-sqlite3` target is in-memory or run-owned.
 * @param {*} filename Raw first argument passed to `Database(...)`.
 * @param {Object} [options]
 * @param {String|null} [options.storageRoot=null] Active run's `NEO_TEST_STORAGE_ROOT`.
 * @param {String[]} [options.allowedRoots=[]] Explicitly registered run-owned roots.
 * @param {Function} [options.realpathSync=fs.realpathSync] Symlink-resolution seam.
 * @returns {{allowed: Boolean, reason: String, rawTarget: String, resolvedPath: String|null, allowedRoots: String[]}}
 */
export function classifySqliteTarget(filename, {storageRoot = null, allowedRoots = [], realpathSync = fs.realpathSync} = {}) {
    if (Buffer.isBuffer(filename)) return allowSqlite('buffer', '<Buffer>');
    if (filename === undefined || filename === null) return allowSqlite('anonymous');
    if (typeof filename === 'number' && Number.isInteger(filename) && filename >= 0) return allowSqlite('file-descriptor', `fd:${filename}`);

    const rawTarget = String(filename), trimmed = rawTarget.trim();
    if (trimmed === '' || trimmed === ':memory:') return allowSqlite(trimmed === '' ? 'anonymous' : 'memory', rawTarget);

    let pathInput = trimmed;
    if (trimmed.startsWith('file:')) {
        const uriInfo = inspectSqliteUri(trimmed);
        if (uriInfo.isMemoryUri) return allowSqlite('sqlite-uri-memory', rawTarget);
        pathInput = uriInfo.filePath || trimmed;
    }

    const
        resolvedPath    = resolveRealPath(pathInput, realpathSync),
        normalizedRoots = [...new Set([storageRoot, ...(allowedRoots || [])].filter(Boolean).map(r => resolveRealPath(r, realpathSync)))],
        allowed         = normalizedRoots.length > 0 && normalizedRoots.some(root => isPathWithinRoot(resolvedPath, root));

    return {allowed, reason: allowed ? 'run-owned-root' : 'non-run-owned-path', rawTarget, resolvedPath, allowedRoots: normalizedRoots};
}

/**
 * @summary Asserts that a `better-sqlite3` target resolves to an in-memory or run-owned target.
 * @param {*} filename Raw first argument passed to `Database(...)`.
 * @param {Object} [options] Forwarded to {@link classifySqliteTarget}.
 * @returns {Object} Classification result when allowed.
 * @throws {Error} `UNIT_STORAGE_ISOLATION_GUARD:` when targeting a non-run-owned SQLite path.
 */
export function assertSqliteTargetIsolated(filename, options = {}) {
    const result = classifySqliteTarget(filename, options);
    if (result.allowed) return result;
    throw new Error(
        `UNIT_STORAGE_ISOLATION_GUARD: refusing better-sqlite3 target "${result.rawTarget}" (resolved: "${result.resolvedPath}") ` +
        `outside run-owned roots [${result.allowedRoots.join(', ') || 'none'}]. ` +
        'Use \':memory:\', a path inside NEO_TEST_STORAGE_ROOT, or registerRunOwnedSqliteRoot().'
    );
}

/**
 * @summary Pure classifier deciding whether a `ChromaClient` / `AdminClient` target is run-owned.
 * @param {Object|undefined} options Constructor options passed to `ChromaClient` / `AdminClient`.
 * @param {Object} [config]
 * @param {Number|String|null} [config.testPort=null] Active run-scoped `NEO_CHROMA_PORT_TEST`.
 * @param {Number|String} [config.prodPort=8000] Production Chroma port to block.
 * @param {Array<{host?: String, port: Number|String}>} [config.allowedEndpoints=[]] Registered run-owned endpoints.
 * @returns {{allowed: Boolean, reason: String, host: String, port: Number, ssl: Boolean, database: String, testPort: Number|null, prodPort: Number}}
 */
export function classifyChromaTarget(options, {testPort = null, prodPort = DEFAULT_PROD_CHROMA_PORT, allowedEndpoints = []} = {}) {
    const
        resolvedTestPort = parsePort(testPort),
        resolvedProdPort = parsePort(prodPort) ?? DEFAULT_PROD_CHROMA_PORT,
        opts             = options && typeof options === 'object' ? options : {};

    let host = opts.host || 'localhost', ssl = Boolean(opts.ssl), database = opts.database || 'default_database',
        port = (opts.port === undefined || opts.port === null || opts.port === '') ? DEFAULT_PROD_CHROMA_PORT : Number(opts.port);

    if (opts.path) {
        try {
            const parsed = new URL(opts.path);
            host = parsed.hostname || host;
            ssl  = parsed.protocol === 'https:';
            port = parsed.port ? Number(parsed.port) : (ssl ? 443 : 80);
        } catch {}
    }

    const
        reqHost      = canonicalHost(host),
        isTestChroma = isLoopbackHost(host) && resolvedTestPort !== null && port === resolvedTestPort,
        isRegistered = !isTestChroma && port !== resolvedProdPort &&
            (allowedEndpoints || []).some(ep => ep && parsePort(ep.port) === port && canonicalHost(ep.host || '127.0.0.1') === reqHost),
        allowed      = isTestChroma || isRegistered,
        reason       = isTestChroma
            ? 'run-scoped-test-chroma'
            : (port === resolvedProdPort ? 'production-chroma-port' : (isRegistered ? 'registered-run-mock' : 'unregistered-chroma-endpoint'));

    return {allowed, reason, host, port, ssl, database, testPort: resolvedTestPort, prodPort: resolvedProdPort};
}

/**
 * @summary Asserts that a `ChromaClient` / `AdminClient` target is run-owned.
 * @param {Object|undefined} options Constructor options passed to `ChromaClient` / `AdminClient`.
 * @param {Object} [config]
 * @param {String} [config.clientKind='ChromaClient'] Client constructor label for diagnostics.
 * @param {Number|String|null} [config.testPort=null] Active run-scoped `NEO_CHROMA_PORT_TEST`.
 * @param {Number|String} [config.prodPort=8000] Production Chroma port to block.
 * @param {Array<{host?: String, port: Number|String}>} [config.allowedEndpoints=[]] Registered run-owned endpoints.
 * @returns {Object} Classification result when allowed.
 * @throws {Error} `UNIT_STORAGE_ISOLATION_GUARD:` when targeting production or an unregistered endpoint.
 */
export function assertChromaTargetIsolated(options, {clientKind = 'ChromaClient', testPort = null, prodPort = DEFAULT_PROD_CHROMA_PORT, allowedEndpoints = []} = {}) {
    const result = classifyChromaTarget(options, {testPort, prodPort, allowedEndpoints});
    if (result.allowed) return result;
    const detail = result.reason === 'production-chroma-port'
        ? `production Chroma port ${result.prodPort}`
        : `unregistered Chroma endpoint ${result.host}:${result.port}`;
    throw new Error(
        `UNIT_STORAGE_ISOLATION_GUARD: refusing ${clientKind} targeting ${detail} ` +
        `(host=${result.host}, port=${result.port}, database=${result.database}, testChromaPort=${result.testPort ?? 'unset'}). ` +
        'Target NEO_CHROMA_PORT_TEST on loopback or registerRunOwnedChromaEndpoint().'
    );
}

function getMutableState() {
    if (!globalThis[STATE_SYMBOL]) {
        Object.defineProperty(globalThis, STATE_SYMBOL, {
            value: {
                active: false, sqliteChecked: 0, chromaChecked: 0, sqliteBlocked: 0, chromaBlocked: 0,
                activatedAt: null, storageRoot: null, testChromaPort: null,
                registeredSqliteRoots: new Set(), registeredChromaEndpoints: new Set()
            }
        });
    }
    return globalThis[STATE_SYMBOL];
}

/**
 * @summary Registers an explicit run-owned SQLite root directory and returns an idempotent `dispose()` callback.
 * @param {String} rootDir Disposable root directory created for the calling test.
 * @returns {Function} Idempotent disposal callback removing this registration.
 * @throws {TypeError} When `rootDir` is not a non-empty string.
 */
export function registerRunOwnedSqliteRoot(rootDir) {
    if (!rootDir || typeof rootDir !== 'string') throw new TypeError('registerRunOwnedSqliteRoot: rootDir must be a non-empty string');
    const state = getMutableState(), entry = {root: resolveRealPath(rootDir)};
    state.registeredSqliteRoots.add(entry);
    return () => { state.registeredSqliteRoots.delete(entry); };
}

/**
 * @summary Registers an explicit run-owned Chroma endpoint (e.g. an in-process HTTP mock) and returns `dispose()`.
 * @param {Object} options
 * @param {String} [options.host='127.0.0.1'] Hostname for the mock endpoint.
 * @param {Number|String} options.port Port number for the mock endpoint.
 * @returns {Function} Idempotent disposal callback removing this registration.
 * @throws {TypeError|Error} When `port` is invalid or targets `prodPort` without matching `testPort`.
 */
export function registerRunOwnedChromaEndpoint({host = '127.0.0.1', port} = {}) {
    const
        resolvedPort = parsePort(port),
        prodPort     = parsePort(process.env.NEO_CHROMA_PORT_PROD) ?? DEFAULT_PROD_CHROMA_PORT,
        testPort     = parsePort(process.env.NEO_CHROMA_PORT_TEST);
    if (!resolvedPort) throw new TypeError('registerRunOwnedChromaEndpoint: port must be a valid TCP port (1-65535)');
    if (resolvedPort === prodPort && resolvedPort !== testPort) {
        throw new Error(`UNIT_STORAGE_ISOLATION_GUARD: refusing to register production Chroma port ${prodPort} as a run-owned endpoint.`);
    }
    const state = getMutableState(), entry = {host: canonicalHost(host), port: resolvedPort};
    state.registeredChromaEndpoints.add(entry);
    return () => { state.registeredChromaEndpoints.delete(entry); };
}

/**
 * @summary Returns an immutable snapshot of the runtime storage isolation guard's live status.
 * @returns {{active: Boolean, sqliteChecked: Number, chromaChecked: Number, sqliteBlocked: Number, chromaBlocked: Number, activatedAt: String|null, storageRoot: String|null, testChromaPort: Number|null}}
 */
export function getRuntimeStorageIsolationStatus() {
    const {registeredSqliteRoots, registeredChromaEndpoints, ...rest} = getMutableState();
    return {
        ...rest,
        storageRoot   : process.env.NEO_TEST_STORAGE_ROOT || rest.storageRoot || null,
        testChromaPort: parsePort(process.env.NEO_CHROMA_PORT_TEST) ?? rest.testChromaPort ?? null
    };
}

/**
 * @summary Formats the explicit enforcement-reach statement emitted once by the unit runner.
 * @returns {String}
 */
export function formatStorageIsolationReachReport() {
    const status = getRuntimeStorageIsolationStatus();
    return [
        `[runtimeStorageIsolationGuard] active=${status.active} (storageRoot=${status.storageRoot || 'unset'}, testChromaPort=${status.testChromaPort ?? 'unset'})`,
        '  covered   : test/playwright/unit/** across all Playwright unit projects (unit, unit-brain*, chroma-setup/teardown)',
        '  decides   : ESM + CJS (registerHooks + Module._load) better-sqlite3 Database(...) / new Database(...) ' +
        '(NEO_TEST_RUN_TMP_ROOT / NEO_TEST_STORAGE_ROOT with TMPDIR redirected per run, :memory:/memory-URI, or registerRunOwnedSqliteRoot; refuses host /tmp, NEO_TEST_HOST_TMP_ROOT, /var/folders, and <repoRoot>/tmp) ' +
        'and chromadb new ChromaClient(...) / new AdminClient(...) (loopback NEO_CHROMA_PORT_TEST or registerRunOwnedChromaEndpoint; refuses prodPort and unregistered endpoints)',
        '  non-reach : spawned child processes that explicitly strip NODE_OPTIONS (e.g. hostBarrelRuntimeReach.spec.mjs) and non-Node external binaries'
    ].join('\n');
}

function runInvocationGuard(checkedKey, blockedKey, checkFn) {
    const state = getMutableState();
    if (!state.active) return;
    state[checkedKey]++;
    try {
        checkFn(state);
    } catch (error) {
        state[blockedKey]++;
        throw error;
    }
}

const guardSqliteInvocation = filename => runInvocationGuard('sqliteChecked', 'sqliteBlocked', state => {
    state.storageRoot = process.env.NEO_TEST_STORAGE_ROOT || state.storageRoot || null;
    const runTmpRoot  = process.env.NEO_TEST_RUN_TMP_ROOT || null;
    assertSqliteTargetIsolated(filename, {
        storageRoot : state.storageRoot,
        allowedRoots: [runTmpRoot, ...[...state.registeredSqliteRoots].map(e => e.root)].filter(Boolean)
    });
});

const guardChromaInvocation = (options, clientKind) => runInvocationGuard('chromaChecked', 'chromaBlocked', state => {
    const
        testPort = parsePort(process.env.NEO_CHROMA_PORT_TEST),
        prodPort = parsePort(process.env.NEO_CHROMA_PORT_PROD) ?? DEFAULT_PROD_CHROMA_PORT;
    state.testChromaPort = testPort ?? state.testChromaPort;
    assertChromaTargetIsolated(options, {
        clientKind,
        prodPort,
        testPort,
        allowedEndpoints: [...state.registeredChromaEndpoints]
    });
});

function memoizeProxy(target, buildProxy) {
    if (activeProxies.has(target)) return target;
    if (wrappedTargets.has(target)) return wrappedTargets.get(target);
    const proxy = buildProxy(target);
    wrappedTargets.set(target, proxy);
    activeProxies.add(proxy);
    return proxy;
}

const wrapSqliteDatabase = Database => typeof Database !== 'function' ? Database : memoizeProxy(Database, target => new Proxy(target, {
    construct(t, args, newTarget) { guardSqliteInvocation(args[0]); return Reflect.construct(t, args, newTarget); },
    apply(t, thisArg, args)       { guardSqliteInvocation(args[0]); return Reflect.apply(t, thisArg, args); }
}));

const wrapChromaClient = (ClientClass, clientKind) => typeof ClientClass !== 'function' ? ClientClass : memoizeProxy(ClientClass, target => new Proxy(target, {
    construct(t, args, newTarget) { guardChromaInvocation(args[0], clientKind); return Reflect.construct(t, args, newTarget); }
}));

const wrapChromaCjsExports = exportsObj => (!exportsObj || typeof exportsObj !== 'object' || activeProxies.has(exportsObj.ChromaClient))
    ? exportsObj
    : memoizeProxy(exportsObj, target => new Proxy(target, {
        get(t, prop, receiver) {
            if (prop === 'ChromaClient') return wrapChromaClient(t.ChromaClient, 'ChromaClient');
            if (prop === 'AdminClient') return wrapChromaClient(t.AdminClient, 'AdminClient');
            return Reflect.get(t, prop, receiver);
        }
    }));

function resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved?.url) {
        const normalized = normalizeSlashes(resolved.url);
        if (specifier === 'better-sqlite3' || normalized.endsWith(SQLITE_ENTRYPOINT_SUFFIX)) trackedUrls.sqlite.add(resolved.url);
        else if (normalized.endsWith(CHROMA_ESM_SUFFIX)) trackedUrls.chromaEsm.add(resolved.url);
        else if (normalized.endsWith(CHROMA_CJS_SUFFIX)) trackedUrls.chromaCjs.add(resolved.url);
    }
    return resolved;
}

function load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!result || result.source == null) return result;
    const
        normalized  = normalizeSlashes(url),
        isSqlite    = trackedUrls.sqlite.has(url) || normalized.endsWith(SQLITE_ENTRYPOINT_SUFFIX),
        isChromaEsm = trackedUrls.chromaEsm.has(url) || normalized.endsWith(CHROMA_ESM_SUFFIX),
        isChromaCjs = trackedUrls.chromaCjs.has(url) || normalized.endsWith(CHROMA_CJS_SUFFIX);
    if (!isSqlite && !isChromaEsm && !isChromaCjs) return result;

    const
        src    = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8'),
        footer = isSqlite
            ? ";(() => { const w = globalThis[Symbol.for('neo.playwright.runtime-storage-isolation-guard.wrappers')]; if (w) module.exports = w.wrapSqliteDatabase(module.exports); })();"
            : (isChromaEsm
                ? ";(() => { const w = globalThis[Symbol.for('neo.playwright.runtime-storage-isolation-guard.wrappers')]; if (w) { ChromaClient = w.wrapChromaClient(ChromaClient, 'ChromaClient'); AdminClient = w.wrapChromaClient(AdminClient, 'AdminClient'); } })();"
                : ";(() => { const w = globalThis[Symbol.for('neo.playwright.runtime-storage-isolation-guard.wrappers')]; if (w) module.exports = w.wrapChromaCjsExports(module.exports); })();");
    return {...result, source: `${src}\n${footer}\n`};
}

function patchLoadedCjsModule(request, parent, isMain, loaded) {
    const pkg = request === 'better-sqlite3' || request.includes('better-sqlite3')
        ? 'sqlite'
        : ((request === 'chromadb' || request.includes('chromadb')) ? 'chroma' : null);
    if (!pkg) return loaded;

    let filename = null;
    try { filename = Module._resolveFilename(request, parent, isMain); } catch {}
    const normalized = normalizeSlashes(filename);

    if (pkg === 'sqlite' && (request === 'better-sqlite3' || normalized.endsWith(SQLITE_ENTRYPOINT_SUFFIX))) {
        const wrapped = wrapSqliteDatabase(loaded);
        if (filename && Module._cache?.[filename]) Module._cache[filename].exports = wrapped;
        return wrapped;
    }
    if (pkg === 'chroma' && (request === 'chromadb' || normalized.endsWith(CHROMA_CJS_SUFFIX))) return wrapChromaCjsExports(loaded);
    return loaded;
}

/**
 * @summary Activates the runtime storage isolation guard in this process and descendant Node processes.
 * @returns {{deregister: Function, preloadOption: String, status: Object}}
 */
export function activateRuntimeStorageIsolationGuard() {
    const state = getMutableState();
    if (!globalThis[WRAPPERS_SYMBOL]) Object.defineProperty(globalThis, WRAPPERS_SYMBOL, {value: {wrapChromaCjsExports, wrapChromaClient, wrapSqliteDatabase}});

    const nodeOptions = process.env.NODE_OPTIONS || '';
    if (!nodeOptions.split(/\s+/).includes(PRELOAD_OPTION)) process.env.NODE_OPTIONS = `${nodeOptions} ${PRELOAD_OPTION}`.trim();

    if (globalThis[ACTIVE_SYMBOL]) {
        return {deregister: globalThis[ACTIVE_SYMBOL].deregister, preloadOption: PRELOAD_OPTION, status: getRuntimeStorageIsolationStatus()};
    }

    state.active         = true;
    state.activatedAt    = state.activatedAt || new Date().toISOString();
    state.storageRoot    = process.env.NEO_TEST_STORAGE_ROOT || state.storageRoot || null;
    state.testChromaPort = parsePort(process.env.NEO_CHROMA_PORT_TEST) ?? state.testChromaPort ?? null;

    const hookHandle = registerHooks({resolve, load}), origModuleLoad = Module._load;
    Module._load = function patchedModuleLoad(request, parent, isMain) {
        const loaded = origModuleLoad.apply(this, arguments);
        return (state.active && typeof request === 'string') ? patchLoadedCjsModule(request, parent, isMain, loaded) : loaded;
    };

    const deregister = () => {
        state.active = false;
        hookHandle?.deregister?.();
        if (Module._load === patchedModuleLoad) Module._load = origModuleLoad;
        delete globalThis[ACTIVE_SYMBOL];
    };

    Object.defineProperty(globalThis, ACTIVE_SYMBOL, {configurable: true, value: {deregister, hookHandle}});
    return {deregister, preloadOption: PRELOAD_OPTION, status: getRuntimeStorageIsolationStatus()};
}

activateRuntimeStorageIsolationGuard();
