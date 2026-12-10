/**
 * @module ai/daemons/orchestrator/hostEdgeGuard
 * @summary Fail-loud module-resolution and filesystem artifact-open boundary for `host-edge`
 * orchestrator processes.
 *
 * Kept free of Neo/AiConfig/fs-extra imports so the cold host-edge launcher can arm the guard
 * BEFORE the daemon module graph evaluates — ensuring neither a static import nor a direct
 * filesystem open can touch container-plane stores or MCP server logs under `.neo-ai-data`.
 *
 * @see ai/planeConfig.mjs
 */
import fs                                                    from 'node:fs';
import fsPromises                                            from 'node:fs/promises';
import {createRequire, registerHooks, syncBuiltinESMExports} from 'node:module';
import path                                                  from 'node:path';
import {fileURLToPath}                                       from 'node:url';
import {resolvePlaneDataRoot}                                from '../../planeConfig.mjs';

const REPO_ROOT       = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');
const nodeRequire     = createRequire(import.meta.url);
const rawRealpathSync = fs.realpathSync;

let activeGuard = null;

/**
 * @summary Container-plane packages that a graphless `host-edge` process must never resolve.
 * @type {ReadonlySet<String>}
 */
export const HOST_EDGE_FORBIDDEN_PACKAGES = Object.freeze(new Set([
    'better-sqlite3',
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

const GUARDED_FS_SYNC_AND_CALLBACK_METHODS = Object.freeze([
    'openSync',
    'readFileSync',
    'writeFileSync',
    'appendFileSync',
    'mkdirSync',
    'createReadStream',
    'createWriteStream',
    'open',
    'readFile',
    'writeFile',
    'appendFile',
    'mkdir'
]);

const GUARDED_FS_PROMISE_METHODS = Object.freeze([
    'open',
    'readFile',
    'writeFile',
    'appendFile',
    'mkdir'
]);

const GUARDED_FS_EXTRA_METHODS = Object.freeze([
    ...GUARDED_FS_SYNC_AND_CALLBACK_METHODS,
    'ensureDir',
    'ensureDirSync',
    'mkdirp',
    'mkdirpSync',
    'ensureFile',
    'ensureFileSync',
    'outputFile',
    'outputFileSync',
    'readJson',
    'readJsonSync',
    'writeJson',
    'writeJsonSync'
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
    const bareName = typeof specifier === 'string'
        ? specifier.startsWith('@')
            ? specifier.split('/').slice(0, 2).join('/')
            : specifier.split('/')[0]
        : '';
    const resolvedPath = resolveModuleDisplayPath(resolvedUrl);
    const normalized   = resolvedPath.replace(/\\/g, '/');

    if (HOST_EDGE_FORBIDDEN_PACKAGES.has(bareName)) {
        return {forbidden: true, resolvedPath, reason: `forbidden package "${bareName}"`};
    }

    for (const pkg of HOST_EDGE_FORBIDDEN_PACKAGES) {
        if (normalized.includes(`/node_modules/${pkg}/`)) {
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
 * @summary Fails loud if a `host-edge` filesystem operation targets any artifact inside the
 * checkout's container-plane `.neo-ai-data` root, naming the exact resolved path.
 * @param {Object} options
 * @param {String} options.targetPath Target path passed to a filesystem call.
 * @param {String} [options.operation='open'] Operation label for diagnostics.
 * @param {String} [options.repoRoot=REPO_ROOT] Checkout root anchoring `.neo-ai-data`.
 * @param {String} [options.planeRoot] Pre-resolved plane root override.
 * @param {Function} [options.realpathSync=rawRealpathSync] Symlink resolver seam for tests.
 * @returns {String} The verified host-local path.
 * @throws {Error} Naming the resolved path when `targetPath` falls inside `.neo-ai-data`.
 */
export function assertHostEdgeArtifactPathAllowed({
    targetPath,
    operation    = 'open',
    repoRoot     = REPO_ROOT,
    planeRoot,
    realpathSync = rawRealpathSync
}) {
    const resolvedTarget    = resolveRealOrLexical(targetPath, realpathSync);
    const resolvedPlaneRoot = resolveRealOrLexical(
        planeRoot ?? resolvePlaneDataRoot({rootDir: repoRoot}),
        realpathSync
    );

    if (isPathInsideRoot(resolvedTarget, resolvedPlaneRoot)) {
        throw new Error(
            `[host-edge] Refusing to open container-plane artifact "${resolvedTarget}" ` +
            `(inside "${resolvedPlaneRoot}") via ${operation} under authorityProfile="host-edge". ` +
            'A host-edge process may own isolated host state, but must not open container-plane artifacts.'
        );
    }

    return resolvedTarget;
}

/**
 * @summary Refuses a `host-edge` data directory that resolves inside the checkout's `.neo-ai-data` plane root.
 * @param {Object} options
 * @param {String} options.dataDir Resolved `orchestrator.dataDir`.
 * @param {String} [options.repoRoot=REPO_ROOT] Checkout root anchoring the plane directory.
 * @param {Function} [options.realpathSync=rawRealpathSync] Symlink resolver seam for tests.
 * @returns {String} The verified host-local data directory path.
 * @throws {Error} Naming the exact resolved path when `dataDir` falls inside `.neo-ai-data`.
 */
export function assertHostEdgeDataDirIsolated({
    dataDir,
    repoRoot     = REPO_ROOT,
    realpathSync = rawRealpathSync
}) {
    const resolvedDataDir   = resolveRealOrLexical(dataDir, realpathSync);
    const resolvedPlaneRoot = resolveRealOrLexical(resolvePlaneDataRoot({rootDir: repoRoot}), realpathSync);

    if (isPathInsideRoot(resolvedDataDir, resolvedPlaneRoot)) {
        throw new Error(
            `[host-edge] Refusing to open container-plane artifact root "${resolvedDataDir}" ` +
            `(inside "${resolvedPlaneRoot}") under authorityProfile="host-edge". ` +
            'Set NEO_AI_ORCHESTRATOR_DIR to a host-local state directory outside .neo-ai-data.'
        );
    }

    return resolvedDataDir;
}

/**
 * @summary Arms both the synchronous module-resolution guard and the `node:fs` / `node:fs/promises`
 * container-plane artifact-open boundary for a `host-edge` process.
 *
 * Designed to run at cold host entry (before importing the daemon module graph) and idempotently
 * inside daemon boot so neither static/dynamic container-plane imports nor direct filesystem opens
 * under `.neo-ai-data` can succeed silently.
 *
 * @param {Object} [options]
 * @param {String} [options.repoRoot=REPO_ROOT] Checkout root anchoring `.neo-ai-data`.
 * @param {String} [options.planeRoot] Explicit plane root override for isolated tests.
 * @returns {{deregister: Function}} Guard handle supporting `.deregister()`.
 */
export function installHostEdgeContainerPlaneGuard({
    repoRoot  = REPO_ROOT,
    planeRoot
} = {}) {
    if (activeGuard) {
        return activeGuard.handle;
    }

    const resolvedPlaneRoot = resolveRealOrLexical(
        planeRoot ?? resolvePlaneDataRoot({rootDir: repoRoot}),
        rawRealpathSync
    );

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

    const originalFsMethods        = new Map();
    const originalFsPromiseMethods = new Map();
    const patchedCachedModules     = [];

    for (const methodName of GUARDED_FS_SYNC_AND_CALLBACK_METHODS) {
        const original = fs[methodName];
        if (typeof original !== 'function') {
            continue;
        }

        originalFsMethods.set(methodName, original);
        fs[methodName] = function guardedFsMethod(target, ...rest) {
            const normalized = normalizeFsTargetPath(target);
            if (normalized !== null) {
                assertHostEdgeArtifactPathAllowed({
                    operation : `fs.${methodName}`,
                    planeRoot : resolvedPlaneRoot,
                    repoRoot,
                    targetPath: normalized
                });
            }

            return original.call(this, target, ...rest);
        };
    }

    for (const methodName of GUARDED_FS_PROMISE_METHODS) {
        const original = fsPromises[methodName];
        if (typeof original !== 'function') {
            continue;
        }

        originalFsPromiseMethods.set(methodName, original);
        fsPromises[methodName] = async function guardedFsPromiseMethod(target, ...rest) {
            const normalized = normalizeFsTargetPath(target);
            if (normalized !== null) {
                assertHostEdgeArtifactPathAllowed({
                    operation : `fs.promises.${methodName}`,
                    planeRoot : resolvedPlaneRoot,
                    repoRoot,
                    targetPath: normalized
                });
            }

            return original.call(this, target, ...rest);
        };
    }

    // Cover already-loaded CommonJS fs wrappers (`graceful-fs` / `fs-extra`) when the guard is
    // armed after static imports (e.g. direct `daemon.mjs` launch with `authorityProfile=host-edge`).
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
        for (const methodName of GUARDED_FS_EXTRA_METHODS) {
            const original = exportsObj[methodName];
            if (typeof original !== 'function') {
                continue;
            }

            originals.set(methodName, original);
            exportsObj[methodName] = function guardedCachedFsMethod(target, ...rest) {
                const normalized = normalizeFsTargetPath(target);
                if (normalized !== null) {
                    assertHostEdgeArtifactPathAllowed({
                        operation : `fs-extra.${methodName}`,
                        planeRoot : resolvedPlaneRoot,
                        repoRoot,
                        targetPath: normalized
                    });
                }

                return original.call(this, target, ...rest);
            };
        }

        if (originals.size > 0) {
            patchedCachedModules.push({exportsObj, originals});
        }
    }

    syncBuiltinESMExports();

    const handle = {
        deregister() {
            uninstallHostEdgeContainerPlaneGuard();
        }
    };

    activeGuard = {
        handle,
        moduleHook,
        originalFsMethods,
        originalFsPromiseMethods,
        patchedCachedModules
    };

    return handle;
}

/**
 * @summary Removes the active `host-edge` module and filesystem artifact guard (primarily for tests).
 * @returns {void}
 */
export function uninstallHostEdgeContainerPlaneGuard() {
    if (!activeGuard) {
        return;
    }

    const {moduleHook, originalFsMethods, originalFsPromiseMethods, patchedCachedModules} = activeGuard;
    activeGuard = null;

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
