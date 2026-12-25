/**
 * @module ai/daemons/orchestrator/hostEdgeGuard
 * @summary Fail-loud module-resolution, native-addon, and filesystem artifact-open boundary
 * for `host-edge` orchestrator processes.
 *
 * Kept free of Neo/AiConfig/fs-extra imports so the cold host-edge launcher can arm the guard
 * BEFORE the daemon module graph evaluates — refusing container-plane packages (including
 * `better-sqlite3` and `node:sqlite`), native `.node` addons via `process.dlopen`, and
 * `node:fs` / `node:fs/promises` / `fs-extra` opens under both the checkout `.neo-ai-data`
 * anchor and any `AiConfig`-resolved container-plane roots added during daemon boot.
 *
 * @see ai/planeConfig.mjs
 */
import fs                                                    from 'node:fs';
import fsPromises                                            from 'node:fs/promises';
import {createRequire, registerHooks, syncBuiltinESMExports} from 'node:module';
import path                                                  from 'node:path';
import {fileURLToPath}                                       from 'node:url';
import {resolvePlaneDataRoot}                                from '../../planeConfig.mjs';
import {isEntryModule}                                       from '../../services/shared/isEntryModule.mjs';

const REPO_ROOT       = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');
const nodeRequire     = createRequire(import.meta.url);
const rawRealpathSync = fs.realpathSync;

let activeGuard = null;

/**
 * @summary Container-plane packages and SQLite runtimes that a graphless `host-edge` process must never resolve.
 * @type {ReadonlySet<String>}
 */
export const HOST_EDGE_FORBIDDEN_PACKAGES = Object.freeze(new Set([
    'better-sqlite3',
    'node:sqlite',
    'sqlite',
    'chromadb',
    '@google/generative-ai'
]));

/**
 * @summary Container-plane repo-relative modules that a graphless `host-edge` process must never load.
 * @type {ReadonlyArray<String>}
 */
export const HOST_EDGE_FORBIDDEN_MODULE_TAILS = Object.freeze([
    'ai/services.mjs',
    'ai/graph/storage/SQLite.mjs',
    'ai/services/memory-core/GraphService.mjs',
    'ai/mcp/server/memory-core/logger.mjs',
    'ai/mcp/server/knowledge-base/logger.mjs',
    'ai/mcp/server/neural-link/logger.mjs',
    'ai/daemons/orchestrator/Orchestrator.mjs'
]);

/**
 * @summary Checkout `.neo-ai-data` subpaths that host orphan disposition must never delete or traverse into.
 * @type {ReadonlyArray<String>}
 */
export const HOST_CHECKOUT_PROTECTED_SUBPATHS = Object.freeze(['concepts']);

const ORPHAN_SQLITE_EXACT_NAMES = Object.freeze(new Set([
    'memory-core-graph.sqlite',
    'memory-core-graph.sqlite-wal',
    'memory-core-graph.sqlite-shm'
]));

const ORPHAN_SQLITE_PREFIX = 'memory-core-graph.sqlite.provider-activity-';

const ORPHAN_SERVER_LOG_PATTERN = /^(?:mc|kb|nl)-server-.*\.log$/;

const ORPHAN_WAKE_DAEMON_EXACT_NAMES = Object.freeze(new Set([
    'lastSyncId',
    'wake-daemon.pid',
    'wake-daemon.log',
    'bridge.log',
    'wakeSubscriptionLiveCursor',
    'wake-delivery-failures.json',
    'sweep-errors.log'
]));

const ORPHAN_WAKE_DAEMON_PREFIX_PATTERN = /^(?:inflight-|heartbeat-)/;

const GUARDED_FS_SINGLE_PATH_METHODS = Object.freeze([
    'openSync', 'readFileSync', 'writeFileSync', 'appendFileSync', 'mkdirSync',
    'opendirSync', 'readdirSync', 'truncateSync', 'rmSync', 'unlinkSync',
    'createReadStream', 'createWriteStream', 'openAsBlob',
    'open', 'readFile', 'writeFile', 'appendFile', 'mkdir',
    'opendir', 'readdir', 'truncate', 'rm', 'unlink'
]);

const GUARDED_FS_TWO_PATH_METHODS = Object.freeze([
    'copyFileSync', 'cpSync', 'renameSync', 'linkSync', 'symlinkSync',
    'copyFile', 'cp', 'rename', 'link', 'symlink'
]);

const GUARDED_FS_PROMISE_SINGLE_METHODS = Object.freeze([
    'open', 'readFile', 'writeFile', 'appendFile', 'mkdir',
    'opendir', 'readdir', 'truncate', 'rm', 'unlink'
]);

const GUARDED_FS_PROMISE_TWO_METHODS = Object.freeze([
    'copyFile', 'cp', 'rename', 'link', 'symlink'
]);

const GUARDED_FS_EXTRA_SINGLE_METHODS = Object.freeze([
    ...GUARDED_FS_SINGLE_PATH_METHODS,
    'ensureDir', 'ensureDirSync', 'mkdirp', 'mkdirpSync',
    'ensureFile', 'ensureFileSync', 'outputFile', 'outputFileSync',
    'readJson', 'readJsonSync', 'writeJson', 'writeJsonSync',
    'remove', 'removeSync', 'emptyDir', 'emptyDirSync'
]);

const GUARDED_FS_EXTRA_TWO_METHODS = Object.freeze([
    ...GUARDED_FS_TWO_PATH_METHODS,
    'copy', 'copySync', 'move', 'moveSync'
]);

/**
 * @summary Resolves a path through symlinks by walking up to the deepest existing ancestor,
 * falling back to lexical `path.resolve` when no ancestor resolves.
 * @param {String} targetPath
 * @param {Function} [realpathSync=rawRealpathSync]
 * @returns {String}
 * @private
 */
function resolveRealOrLexical(targetPath, realpathSync = rawRealpathSync) {
    const resolved = path.resolve(targetPath);
    const suffix   = [];
    let   current  = resolved;

    while (true) {
        try {
            const real = realpathSync(current);
            return suffix.length ? path.join(real, ...suffix.reverse()) : real;
        } catch {
            const parent = path.dirname(current);
            if (parent === current) {
                return resolved;
            }
            suffix.push(path.basename(current));
            current = parent;
        }
    }
}

/**
 * @summary Normalizes a Node `fs` path argument (`string`, `Buffer`, or `file:` `URL`) into a
 * string path; returns `null` for numeric file descriptors or non-path inputs.
 * @param {*} target
 * @returns {String|null}
 * @private
 */
function normalizeFsTargetPath(target) {
    if (typeof target === 'string') {
        return target;
    }

    if (Buffer.isBuffer(target)) {
        return target.toString('utf8');
    }

    if (target instanceof URL) {
        return target.protocol === 'file:' ? fileURLToPath(target) : null;
    }

    return null;
}

/**
 * @summary Normalizes a module resolution URL into a display filesystem path when `file:`, else returns the URL.
 * @param {String} url
 * @returns {String}
 * @private
 */
function resolveModuleDisplayPath(url) {
    if (typeof url === 'string' && url.startsWith('file://')) {
        try {
            return fileURLToPath(url);
        } catch {
            return url;
        }
    }

    return String(url ?? '');
}

/**
 * @summary Builds a deduplicated list of resolved forbidden container-plane roots from the
 * checkout anchor and any explicit `planeRoot` / `planeRoots` overrides.
 * @param {Object} options
 * @param {String} [options.repoRoot=REPO_ROOT]
 * @param {String} [options.planeRoot]
 * @param {Iterable<String>} [options.planeRoots]
 * @param {Function} [options.realpathSync=rawRealpathSync]
 * @returns {String[]}
 * @private
 */
function resolveForbiddenPlaneRoots({
    repoRoot     = REPO_ROOT,
    planeRoot,
    planeRoots,
    realpathSync = rawRealpathSync
} = {}) {
    const resolved = new Set();
    const rawList  = [];

    if (planeRoot) {
        rawList.push(planeRoot);
    } else {
        rawList.push(resolvePlaneDataRoot({rootDir: repoRoot}));
    }

    if (planeRoots) {
        for (const root of planeRoots) {
            if (typeof root === 'string' && root.length > 0) {
                rawList.push(root);
            }
        }
    }

    for (const candidate of rawList) {
        resolved.add(resolveRealOrLexical(candidate, realpathSync));
    }

    return [...resolved];
}

/**
 * @summary Checks path-component containment: returns `true` iff `targetPath` is equal to or a
 * descendant of `rootPath` (never misclassifying `..`-prefixed basenames such as `.neo-ai-data/..hidden`
 * as outside `rootPath`).
 * @param {String} targetPath Resolved target path.
 * @param {String} rootPath Resolved root directory path.
 * @returns {Boolean}
 */
export function isPathInsideRoot(targetPath, rootPath) {
    const relative = path.relative(rootPath, targetPath);

    return relative === '' || (
        relative !== '..' &&
        !relative.startsWith(`..${path.sep}`) &&
        !relative.startsWith('../') &&
        !relative.startsWith('..\\') &&
        !path.isAbsolute(relative)
    );
}

/**
 * @summary Classifies whether a module specifier or resolved URL crosses into forbidden container-plane code.
 * @param {Object} options
 * @param {String} options.specifier Raw import specifier.
 * @param {String} options.resolvedUrl Resolved module URL from Node's module loader.
 * @returns {{forbidden: Boolean, resolvedPath: String, reason?: String}}
 */
export function classifyHostEdgeModuleTarget({specifier, resolvedUrl}) {
    const rawSpec  = typeof specifier === 'string' ? specifier : '';
    const bareName = rawSpec.startsWith('@')
        ? rawSpec.split('/').slice(0, 2).join('/')
        : rawSpec.split('/')[0];
    const resolvedPath = resolveModuleDisplayPath(resolvedUrl);
    const normalized   = resolvedPath.replace(/\\/g, '/');

    if (HOST_EDGE_FORBIDDEN_PACKAGES.has(rawSpec) || HOST_EDGE_FORBIDDEN_PACKAGES.has(bareName) || HOST_EDGE_FORBIDDEN_PACKAGES.has(resolvedPath)) {
        const hit = HOST_EDGE_FORBIDDEN_PACKAGES.has(rawSpec) ? rawSpec : (HOST_EDGE_FORBIDDEN_PACKAGES.has(bareName) ? bareName : resolvedPath);
        return {forbidden: true, resolvedPath, reason: `forbidden package "${hit}"`};
    }

    for (const pkg of HOST_EDGE_FORBIDDEN_PACKAGES) {
        if (!pkg.startsWith('node:') && normalized.includes(`/node_modules/${pkg}/`)) {
            return {forbidden: true, resolvedPath, reason: `forbidden package "${pkg}"`};
        }
    }

    for (const tail of HOST_EDGE_FORBIDDEN_MODULE_TAILS) {
        if (normalized.endsWith(`/${tail}`) || normalized === tail) {
            return {forbidden: true, resolvedPath, reason: `container-plane module "${tail}"`};
        }
    }

    return {forbidden: false, resolvedPath};
}

/**
 * @summary Fails loud if a `host-edge` filesystem operation targets any artifact inside a
 * forbidden container-plane root, naming the exact resolved path.
 * @param {Object} options
 * @param {String} options.targetPath Target path passed to a filesystem call.
 * @param {String} [options.operation='open'] Operation label for diagnostics.
 * @param {String} [options.repoRoot=REPO_ROOT] Checkout root anchoring `.neo-ai-data`.
 * @param {String} [options.planeRoot] Pre-resolved single plane root override.
 * @param {Iterable<String>} [options.planeRoots] Additional forbidden container-plane roots/artifacts.
 * @param {Function} [options.realpathSync=rawRealpathSync] Symlink resolver seam for tests.
 * @returns {String} The verified host-local path.
 * @throws {Error} Naming the resolved path when `targetPath` falls inside a forbidden container-plane root.
 */
export function assertHostEdgeArtifactPathAllowed({
    targetPath,
    operation    = 'open',
    repoRoot     = REPO_ROOT,
    planeRoot,
    planeRoots,
    realpathSync = rawRealpathSync
}) {
    const resolvedTarget = resolveRealOrLexical(targetPath, realpathSync);
    const roots          = resolveForbiddenPlaneRoots({repoRoot, planeRoot, planeRoots, realpathSync});

    for (const root of roots) {
        if (isPathInsideRoot(resolvedTarget, root)) {
            throw new Error(
                `[host-edge] Refusing to open container-plane artifact "${resolvedTarget}" ` +
                `(inside "${root}") via ${operation} under authorityProfile="host-edge". ` +
                'A host-edge process may own isolated host state, but must not open container-plane artifacts.'
            );
        }
    }

    return resolvedTarget;
}

/**
 * @summary Refuses a `host-edge` data directory that resolves inside any forbidden container-plane root.
 * @param {Object} options
 * @param {String} options.dataDir Resolved `orchestrator.dataDir`.
 * @param {String} [options.repoRoot=REPO_ROOT] Checkout root anchoring the plane directory.
 * @param {Iterable<String>} [options.planeRoots] Additional container-plane roots from `AiConfig`.
 * @param {Function} [options.realpathSync=rawRealpathSync] Symlink resolver seam for tests.
 * @returns {String} The verified host-local data directory path.
 * @throws {Error} Naming the exact resolved path when `dataDir` falls inside a container-plane root.
 */
export function assertHostEdgeDataDirIsolated({
    dataDir,
    repoRoot     = REPO_ROOT,
    planeRoots,
    realpathSync = rawRealpathSync
}) {
    const resolvedDataDir = resolveRealOrLexical(dataDir, realpathSync);
    const roots           = resolveForbiddenPlaneRoots({repoRoot, planeRoots, realpathSync});

    for (const root of roots) {
        if (isPathInsideRoot(resolvedDataDir, root)) {
            throw new Error(
                `[host-edge] Refusing to open container-plane artifact root "${resolvedDataDir}" ` +
                `(inside "${root}") under authorityProfile="host-edge". ` +
                'Set NEO_AI_ORCHESTRATOR_DIR to a host-local state directory outside the container-plane data root.'
            );
        }
    }

    return resolvedDataDir;
}

/**
 * @summary Wraps a path-taking filesystem method to assert path isolation before delegating.
 * @param {Function} original
 * @param {String} operation
 * @param {Set<String>} forbiddenRoots
 * @param {String} repoRoot
 * @param {Number} pathArgCount
 * @param {Boolean} isAsync
 * @returns {Function}
 * @private
 */
function wrapFsMethod(original, operation, forbiddenRoots, repoRoot, pathArgCount, isAsync) {
    const check = (args) => {
        for (let i = 0; i < pathArgCount && i < args.length; i++) {
            const normalized = normalizeFsTargetPath(args[i]);
            if (normalized !== null) {
                assertHostEdgeArtifactPathAllowed({
                    operation,
                    planeRoots: forbiddenRoots,
                    repoRoot,
                    targetPath: normalized
                });
            }
        }
    };

    if (isAsync) {
        return async function guardedAsyncFsMethod(...args) {
            check(args);
            return original.apply(this, args);
        };
    }

    return function guardedSyncFsMethod(...args) {
        check(args);
        return original.apply(this, args);
    };
}

/**
 * @summary Arms the synchronous module-resolution guard, native-addon `process.dlopen` refusal,
 * and `node:fs` / `node:fs/promises` / `fs-extra` container-plane artifact-open boundary for a
 * `host-edge` process.
 *
 * Idempotent: calling again with additional `AiConfig`-resolved `planeRoots` merges them into
 * the live guard's forbidden-root set without duplicating hooks.
 *
 * @param {Object} [options]
 * @param {String} [options.repoRoot=REPO_ROOT] Checkout root anchoring `.neo-ai-data`.
 * @param {String} [options.planeRoot] Explicit single plane root override for isolated tests.
 * @param {Iterable<String>} [options.planeRoots] Additional container-plane roots/artifacts to guard.
 * @returns {{deregister: Function, forbiddenRoots: ReadonlySet<String>}} Guard handle.
 */
export function installHostEdgeContainerPlaneGuard({
    repoRoot  = REPO_ROOT,
    planeRoot,
    planeRoots
} = {}) {
    const resolvedRoots = resolveForbiddenPlaneRoots({
        repoRoot,
        planeRoot,
        planeRoots,
        realpathSync: rawRealpathSync
    });

    if (activeGuard) {
        for (const root of resolvedRoots) {
            activeGuard.forbiddenRoots.add(root);
        }
        return activeGuard.handle;
    }

    const forbiddenRoots = new Set(resolvedRoots);

    const moduleHook = registerHooks({
        resolve(specifier, context, nextResolve) {
            const result = nextResolve(specifier, context);
            const check  = classifyHostEdgeModuleTarget({specifier, resolvedUrl: result?.url});

            if (check.forbidden) {
                throw new Error(
                    `[host-edge] Refusing to load ${check.reason} via "${specifier}" ` +
                    `(resolved: ${check.resolvedPath}) under authorityProfile="host-edge". ` +
                    'A graphless host-edge process must not open container-plane artifacts.'
                );
            }

            return result;
        }
    });

    const originalDlopen = process.dlopen;
    process.dlopen = function guardedHostEdgeDlopen(mod, filename, ...rest) {
        const resolvedAddon = typeof filename === 'string'
            ? resolveRealOrLexical(filename, rawRealpathSync)
            : String(filename ?? '');
        throw new Error(
            `[host-edge] Refusing to load native addon "${resolvedAddon}" via process.dlopen ` +
            'under authorityProfile="host-edge". Native addons bypass JS filesystem guards and are ' +
            'disallowed in a graphless host-edge process.'
        );
    };

    const originalFsMethods        = new Map();
    const originalFsPromiseMethods = new Map();
    const patchedCachedModules     = [];

    const patchTarget = (targetObj, methods, prefix, pathArgCount, isAsync, store) => {
        for (const methodName of methods) {
            const original = targetObj[methodName];
            if (typeof original !== 'function' || store.has(methodName)) {
                continue;
            }
            store.set(methodName, original);
            targetObj[methodName] = wrapFsMethod(
                original, `${prefix}.${methodName}`, forbiddenRoots, repoRoot, pathArgCount, isAsync
            );
        }
    };

    patchTarget(fs, GUARDED_FS_SINGLE_PATH_METHODS, 'fs', 1, false, originalFsMethods);
    patchTarget(fs, GUARDED_FS_TWO_PATH_METHODS, 'fs', 2, false, originalFsMethods);
    patchTarget(fsPromises, GUARDED_FS_PROMISE_SINGLE_METHODS, 'fs.promises', 1, true, originalFsPromiseMethods);
    patchTarget(fsPromises, GUARDED_FS_PROMISE_TWO_METHODS, 'fs.promises', 2, true, originalFsPromiseMethods);

    for (const [cacheKey, mod] of Object.entries(nodeRequire.cache ?? {})) {
        const normalizedKey = cacheKey.replace(/\\/g, '/');
        if (!normalizedKey.includes('/node_modules/fs-extra/') && !normalizedKey.includes('/node_modules/graceful-fs/')) {
            continue;
        }

        const exportsObj = mod?.exports;
        if (!exportsObj || (typeof exportsObj !== 'object' && typeof exportsObj !== 'function')) {
            continue;
        }

        const originals = new Map();
        patchTarget(exportsObj, GUARDED_FS_EXTRA_SINGLE_METHODS, 'fs-extra', 1, false, originals);
        patchTarget(exportsObj, GUARDED_FS_EXTRA_TWO_METHODS, 'fs-extra', 2, false, originals);

        if (originals.size > 0) {
            patchedCachedModules.push({exportsObj, originals});
        }
    }

    syncBuiltinESMExports();

    const handle = {
        forbiddenRoots,
        deregister() {
            uninstallHostEdgeContainerPlaneGuard();
        }
    };

    activeGuard = {
        handle,
        forbiddenRoots,
        moduleHook,
        originalDlopen,
        originalFsMethods,
        originalFsPromiseMethods,
        patchedCachedModules
    };

    return handle;
}

/**
 * @summary Removes the active `host-edge` module, `process.dlopen`, and filesystem artifact guard (primarily for tests).
 * @returns {void}
 */
export function uninstallHostEdgeContainerPlaneGuard() {
    if (!activeGuard) {
        return;
    }

    const {
        moduleHook,
        originalDlopen,
        originalFsMethods,
        originalFsPromiseMethods,
        patchedCachedModules
    } = activeGuard;
    activeGuard = null;

    process.dlopen = originalDlopen;

    for (const [methodName, original] of originalFsMethods) {
        fs[methodName] = original;
    }

    for (const [methodName, original] of originalFsPromiseMethods) {
        fsPromises[methodName] = original;
    }

    for (const {exportsObj, originals} of patchedCachedModules) {
        for (const [methodName, original] of originals) {
            exportsObj[methodName] = original;
        }
    }

    syncBuiltinESMExports();
    moduleHook.deregister();
}

/**
 * @summary Follows a symlink (including dangling symlinks and paths traversing a dangling
 * symlink ancestor) up to a bounded hop count and resolves the target via `resolveRealOrLexical`.
 * Returns `null` when no symlink component is encountered.
 * @param {String} targetPath
 * @param {Function} [realpathSync=rawRealpathSync]
 * @param {Object} [fsImpl=fs]
 * @returns {String|null}
 * @private
 */
function resolveSymlinkTargetOrNull(targetPath, realpathSync = rawRealpathSync, fsImpl = fs) {
    if (typeof fsImpl?.lstatSync !== 'function' || typeof fsImpl?.readlinkSync !== 'function') {
        return null;
    }

    let current     = path.resolve(targetPath);
    let sawSymlink  = false;
    const seenPaths = new Set();

    for (let depth = 0; depth < 8; depth++) {
        if (seenPaths.has(current)) {
            break;
        }
        seenPaths.add(current);

        let   probe = current;
        const tail  = [];
        let   found = null;

        while (true) {
            try {
                const stat = fsImpl.lstatSync(probe);
                found = {probe, stat};
                break;
            } catch {
                const parent = path.dirname(probe);
                if (parent === probe) {
                    break;
                }
                tail.push(path.basename(probe));
                probe = parent;
            }
        }

        if (!found || !found.stat.isSymbolicLink()) {
            break;
        }

        let linkTarget;
        try {
            linkTarget = fsImpl.readlinkSync(found.probe);
        } catch {
            break;
        }

        sawSymlink = true;
        const resolvedLink = path.resolve(path.dirname(found.probe), linkTarget);
        current = tail.length ? path.join(resolvedLink, ...tail.reverse()) : resolvedLink;
    }

    return sawSymlink ? resolveRealOrLexical(current, realpathSync) : null;
}

/**
 * @summary Fail-closed validation for host-checkout `.neo-ai-data` orphan disposition targets.
 *
 * Refuses BEFORE any filesystem mutation if any target escapes `planeRoot`, equals `planeRoot`
 * itself, or resolves (lexically, via `realpathSync`, or through a live/dangling symlink target)
 * to or inside a protected subpath such as `concepts/`.
 *
 * @param {Object} options
 * @param {String} options.planeRoot Host-checkout `.neo-ai-data` root directory.
 * @param {String[]} options.targetPaths Candidate paths to validate before disposition.
 * @param {Function} [options.realpathSync=rawRealpathSync] Symlink resolver seam for tests.
 * @param {Object} [options.fsImpl=fs] Filesystem seam for symlink target inspection.
 * @returns {String[]} Validated resolved target paths.
 * @throws {Error} Naming the offending target path when any candidate is disallowed.
 */
export function assertHostCheckoutDispositionPathsAllowed({
    planeRoot,
    targetPaths,
    realpathSync = rawRealpathSync,
    fsImpl       = fs
} = {}) {
    if (typeof planeRoot !== 'string' || planeRoot.trim().length === 0) {
        throw new Error('[host-edge] Host-checkout orphan disposition requires a non-empty planeRoot string.');
    }

    if (!Array.isArray(targetPaths)) {
        throw new Error('[host-edge] Host-checkout orphan disposition requires targetPaths to be an array.');
    }

    const lexicalPlaneRoot  = path.resolve(planeRoot);
    const resolvedPlaneRoot = resolveRealOrLexical(lexicalPlaneRoot, realpathSync);
    const protectedRoots    = HOST_CHECKOUT_PROTECTED_SUBPATHS.map(subpath => {
        const lexicalProtected = path.join(lexicalPlaneRoot, subpath);
        const planeProtected   = path.join(resolvedPlaneRoot, subpath);
        const realProtected    = resolveRealOrLexical(planeProtected, realpathSync);
        return {subpath, lexicalProtected, planeProtected, realProtected};
    });

    const validated = [];

    for (const rawTarget of targetPaths) {
        if (typeof rawTarget !== 'string' || rawTarget.trim().length === 0) {
            throw new Error('[host-edge] Refusing host-checkout orphan disposition target: expected a non-empty path string.');
        }

        const lexicalTarget = path.isAbsolute(rawTarget)
            ? path.resolve(rawTarget)
            : path.resolve(lexicalPlaneRoot, rawTarget);
        const resolvedTarget = resolveRealOrLexical(lexicalTarget, realpathSync);
        const symlinkTarget  = resolveSymlinkTargetOrNull(lexicalTarget, realpathSync, fsImpl);
        const realCandidates = symlinkTarget ? [resolvedTarget, symlinkTarget] : [resolvedTarget];

        for (const candidate of realCandidates) {
            if (!isPathInsideRoot(candidate, resolvedPlaneRoot)) {
                throw new Error(
                    `[host-edge] Refusing host-checkout orphan disposition target "${rawTarget}" ` +
                    `(resolved: "${candidate}"): target escapes planeRoot "${resolvedPlaneRoot}".`
                );
            }

            if (candidate === resolvedPlaneRoot) {
                throw new Error(
                    `[host-edge] Refusing host-checkout orphan disposition target "${rawTarget}" ` +
                    `(resolved: "${candidate}"): cannot delete planeRoot "${resolvedPlaneRoot}" itself.`
                );
            }
        }

        if (lexicalTarget === lexicalPlaneRoot || lexicalTarget === resolvedPlaneRoot) {
            throw new Error(
                `[host-edge] Refusing host-checkout orphan disposition target "${rawTarget}": ` +
                `cannot delete planeRoot "${resolvedPlaneRoot}" itself.`
            );
        }

        for (const {subpath, lexicalProtected, planeProtected, realProtected} of protectedRoots) {
            const hitsProtected =
                isPathInsideRoot(lexicalTarget, lexicalProtected) ||
                isPathInsideRoot(lexicalTarget, planeProtected) ||
                realCandidates.some(candidate =>
                    isPathInsideRoot(candidate, planeProtected) ||
                    isPathInsideRoot(candidate, realProtected)
                );

            if (hitsProtected) {
                throw new Error(
                    `[host-edge] Refusing host-checkout orphan disposition target "${rawTarget}" ` +
                    `(resolved: "${symlinkTarget ?? resolvedTarget}"): protected subpath "${subpath}/" ` +
                    `inside "${resolvedPlaneRoot}" must be preserved.`
                );
            }
        }

        validated.push(resolvedTarget);
    }

    return validated;
}

/**
 * @summary Enumerates explicit orphaned host-checkout runtime artifacts inside `planeRoot`
 * (`sqlite/`, `logs/`, and `wake-daemon/`), leaving `concepts/`, `fleet/`, and any unrelated
 * files strictly untouched.
 * @param {Object} options
 * @param {String} options.planeRoot Host-checkout `.neo-ai-data` root directory.
 * @param {Object} [options.fsImpl=fs] Filesystem seam for tests.
 * @param {Function} [options.realpathSync=rawRealpathSync] Symlink resolver seam for tests.
 * @returns {String[]} Sorted array of absolute candidate paths.
 */
export function collectHostCheckoutOrphanCandidates({
    planeRoot,
    fsImpl       = fs,
    realpathSync = rawRealpathSync
} = {}) {
    if (typeof planeRoot !== 'string' || planeRoot.trim().length === 0) {
        throw new Error('[host-edge] collectHostCheckoutOrphanCandidates requires a non-empty planeRoot string.');
    }

    const resolvedPlaneRoot = resolveRealOrLexical(planeRoot, realpathSync);
    const candidates        = [];

    const readDirEntries = (dirPath) => {
        try {
            return fsImpl.readdirSync(dirPath, {withFileTypes: true});
        } catch (error) {
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
                return [];
            }
            throw error;
        }
    };

    const sqliteDir = path.join(resolvedPlaneRoot, 'sqlite');
    for (const entry of readDirEntries(sqliteDir)) {
        if (ORPHAN_SQLITE_EXACT_NAMES.has(entry.name) || entry.name.startsWith(ORPHAN_SQLITE_PREFIX)) {
            candidates.push(path.join(sqliteDir, entry.name));
        }
    }

    const logsDir = path.join(resolvedPlaneRoot, 'logs');
    for (const entry of readDirEntries(logsDir)) {
        if (entry.isFile() && ORPHAN_SERVER_LOG_PATTERN.test(entry.name)) {
            candidates.push(path.join(logsDir, entry.name));
        }
    }

    const wakeDaemonDir = path.join(resolvedPlaneRoot, 'wake-daemon');
    for (const entry of readDirEntries(wakeDaemonDir)) {
        if (ORPHAN_WAKE_DAEMON_EXACT_NAMES.has(entry.name) || ORPHAN_WAKE_DAEMON_PREFIX_PATTERN.test(entry.name)) {
            candidates.push(path.join(wakeDaemonDir, entry.name));
        }
    }

    return candidates.sort();
}

/**
 * @summary Inspects (dry-run by default) or removes orphaned pre-Docker host-checkout runtime
 * artifacts under `.neo-ai-data` while fail-closed protecting `concepts/` and preserving `fleet/`.
 *
 * Always validates every candidate with {@link assertHostCheckoutDispositionPathsAllowed} before
 * performing any filesystem mutation — even in dry-run mode — so disallowed paths fail loud.
 *
 * @param {Object} [options]
 * @param {String} [options.repoRoot=REPO_ROOT] Checkout root anchoring `.neo-ai-data` when `planeRoot` is omitted.
 * @param {String} [options.planeRoot] Explicit `.neo-ai-data` root override.
 * @param {String[]} [options.targetPaths] Optional explicit target list instead of auto-enumerated candidates.
 * @param {Boolean} [options.apply=false] When `true`, deletes validated candidates; defaults to read-only dry-run.
 * @param {Object} [options.fsImpl=fs] Filesystem seam for tests.
 * @param {Function} [options.realpathSync=rawRealpathSync] Symlink resolver seam for tests.
 * @returns {{apply: Boolean, candidates: String[], planeRoot: String, preservedConceptsDir: String, removed: String[]}}
 */
export function dispositionHostCheckoutOrphans({
    repoRoot     = REPO_ROOT,
    planeRoot,
    targetPaths,
    apply        = false,
    fsImpl       = fs,
    realpathSync = rawRealpathSync
} = {}) {
    const resolvedPlaneRoot = resolveRealOrLexical(
        planeRoot ?? resolvePlaneDataRoot({rootDir: repoRoot}),
        realpathSync
    );

    const candidates = targetPaths !== undefined
        ? (Array.isArray(targetPaths)
            ? targetPaths.map(p => typeof p === 'string'
                ? (path.isAbsolute(p) ? p : path.resolve(resolvedPlaneRoot, p))
                : p)
            : targetPaths)
        : collectHostCheckoutOrphanCandidates({planeRoot: resolvedPlaneRoot, fsImpl, realpathSync});

    assertHostCheckoutDispositionPathsAllowed({
        planeRoot  : resolvedPlaneRoot,
        targetPaths: candidates,
        realpathSync,
        fsImpl
    });

    const preservedConceptsDir = path.join(resolvedPlaneRoot, 'concepts');

    if (!apply) {
        return {
            apply: false,
            candidates,
            planeRoot: resolvedPlaneRoot,
            preservedConceptsDir,
            removed: []
        };
    }

    const removed = [];
    for (const target of candidates) {
        fsImpl.rmSync(target, {force: true, recursive: true});
        removed.push(target);
    }

    return {
        apply: true,
        candidates,
        planeRoot: resolvedPlaneRoot,
        preservedConceptsDir,
        removed
    };
}

/**
 * @summary Parses CLI arguments and executes the host-checkout orphan disposition command.
 * @param {String[]} [argv=process.argv.slice(2)]
 * @returns {Number} Exit code (`0` on success, `1` on runtime/guard refusal, `2` on usage error).
 * @private
 */
function runHostEdgeGuardCli(argv = process.argv.slice(2)) {
    let dispositionOrphans = false;
    let apply              = false;
    let repoRoot           = REPO_ROOT;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if (arg === '--disposition-orphans') {
            dispositionOrphans = true;
        } else if (arg === '--apply') {
            apply = true;
        } else if (arg === '--repo-root') {
            const next = argv[++i];
            if (!next || next.startsWith('--')) {
                console.error('Missing value for --repo-root');
                return 2;
            }
            repoRoot = path.resolve(next);
        } else if (arg.startsWith('--repo-root=')) {
            const value = arg.slice('--repo-root='.length);
            if (!value) {
                console.error('Missing value for --repo-root=');
                return 2;
            }
            repoRoot = path.resolve(value);
        } else {
            console.error(`Unknown argument: ${arg}`);
            console.error('Usage: node ai/daemons/orchestrator/hostEdgeGuard.mjs --disposition-orphans [--apply] [--repo-root <dir>]');
            return 2;
        }
    }

    if (!dispositionOrphans) {
        console.error('Usage: node ai/daemons/orchestrator/hostEdgeGuard.mjs --disposition-orphans [--apply] [--repo-root <dir>]');
        return 2;
    }

    try {
        const result  = dispositionHostCheckoutOrphans({repoRoot, apply});
        const summary = {
            apply               : result.apply,
            planeRoot           : result.planeRoot,
            preservedConceptsDir: result.preservedConceptsDir,
            candidateCount      : result.candidates.length,
            removedCount        : result.removed.length,
            candidates          : result.candidates,
            removed             : result.removed
        };
        process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
        return 0;
    } catch (error) {
        console.error(error.message);
        return 1;
    }
}

if (isEntryModule(import.meta.url)) {
    process.exitCode = runHostEdgeGuardCli();
}
