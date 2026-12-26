import {execFileSync}             from 'node:child_process';
import fs                         from 'node:fs';
import path, {posix as pathPosix} from 'node:path';
import {resolveSuperClass}        from './classHierarchyResolution.mjs';
import {inspectSourceModule}      from './inspectSourceModule.mjs';

export const CODE_INDEX_EXTRACTOR_VERSION = '1.0.0';

const EMPTY_GIT_PROVENANCE = Object.freeze({repoRoot: null, commit: null, origin: null});
const GIT_SHA_PATTERN      = /^[0-9a-f]{40}$/iu;
const IGNORED_DIRECTORIES  = new Set(['.git', 'node_modules']);
const INDEX_INTERNALS      = new WeakMap();

/**
 * @summary Compares two strings in deterministic code-unit order.
 * @param {String} left
 * @param {String} right
 * @returns {Number}
 */
function compareStrings(left, right) {
    return left < right ? -1 : left > right ? 1 : 0
}

/**
 * @summary Compares two indexed records by `sourcePath` then ascending `line`.
 * @param {{sourcePath: String, line: Number}} left
 * @param {{sourcePath: String, line: Number}} right
 * @returns {Number}
 */
function compareByLocation(left, right) {
    return left.sourcePath === right.sourcePath
        ? left.line - right.line
        : compareStrings(left.sourcePath, right.sourcePath)
}

/**
 * @summary Appends `value` to an array bucket stored under `key` in `map`.
 * @param {Map} map
 * @param {String} key
 * @param {*} value
 */
function pushBucket(map, key, value) {
    let bucket = map.get(key);

    if (!bucket) {
        bucket = [];
        map.set(key, bucket);
    }

    bucket.push(value);
}

/**
 * @summary Appends one frozen unresolved-target record with canonical field defaults.
 * @param {Array<Object>} unresolved
 * @param {Object} entry
 */
function pushUnresolved(unresolved, {
    kind,
    sourcePath,
    line       = 1,
    className  = null,
    methodName = null,
    receiver   = null,
    callee     = null,
    ...rest
}) {
    unresolved.push(Object.freeze({
        kind,
        sourcePath,
        line,
        className,
        methodName,
        receiver,
        callee,
        ...rest
    }));
}

/**
 * @summary Creates a frozen not-found response with ranked candidate suggestions.
 * @param {*} query
 * @param {String[]} candidates
 * @param {Object|null} [extra=null]
 * @returns {Object}
 */
function createNotFound(query, candidates, extra = null) {
    return Object.freeze({
        found     : false,
        query,
        ...extra,
        candidates: Object.freeze(candidates)
    })
}

/**
 * @summary Freezes internal, outbound, and inbound edge buckets for a folder scene.
 * @param {{internal: Array, outbound: Array, inbound: Array}} buckets
 * @returns {Object}
 */
function freezeEdgeBuckets(buckets) {
    return Object.freeze({
        internal: Object.freeze(buckets.internal),
        outbound: Object.freeze(buckets.outbound),
        inbound : Object.freeze(buckets.inbound)
    })
}

/**
 * @summary Converts platform path separators to POSIX forward slashes.
 * @param {String} value
 * @returns {String}
 */
function toPosixPath(value) {
    return value.split(path.sep).join('/')
}

/**
 * @summary Creates a coded error for source-tree index failures.
 * @param {String} code
 * @param {String} message
 * @param {Object} [details]
 * @returns {Error}
 */
function createIndexError(code, message, details = undefined) {
    const error = new Error(message);

    error.code = code;
    if (details !== undefined) {
        error.details = details;
    }

    return error
}

/**
 * @summary Retrieves private lookup tables bound to an `indexSourceTree()` handle.
 * @param {Object} index
 * @returns {Object}
 */
function getIndexInternals(index) {
    const internals = index && typeof index === 'object' ? INDEX_INTERNALS.get(index) : null;

    if (!internals) {
        throw createIndexError(
            'CODE_INDEX_INVALID_HANDLE',
            'Expected an index object returned by indexSourceTree().'
        )
    }

    return internals
}

/**
 * @summary Runs one `git -C <startDir>` read query and returns trimmed stdout or `null` on failure.
 * @param {String} startDir
 * @param {String[]} args
 * @param {Function} [runGit=execFileSync]
 * @returns {String|null}
 */
function runGitQuery(startDir, args, runGit = execFileSync) {
    try {
        const output = String(runGit('git', ['-C', startDir, ...args], {
            encoding: 'utf8',
            stdio   : ['ignore', 'pipe', 'pipe']
        })).trim();

        return output || null
    } catch {
        return null
    }
}

/**
 * @summary Resolves a git checkout's top-level root, HEAD SHA, and `origin` URL via `git`,
 * returning nulls outside a checkout or across a `node_modules` boundary.
 * @param {String} startDir Absolute directory inside or equal to a checkout.
 * @param {Object} [options]
 * @param {Function} [options.runGit=execFileSync]
 * @returns {{repoRoot: String|null, commit: String|null, origin: String|null}}
 */
function readGitProvenance(startDir, {runGit = execFileSync} = {}) {
    const topLevel = runGitQuery(startDir, ['rev-parse', '--show-toplevel'], runGit);

    if (!topLevel) {
        return EMPTY_GIT_PROVENANCE
    }

    let physicalTop;
    let physicalStart;

    try {
        physicalTop   = fs.realpathSync(topLevel);
        physicalStart = fs.realpathSync(startDir);
    } catch {
        return EMPTY_GIT_PROVENANCE
    }

    const relative = path.relative(physicalTop, physicalStart);

    if (
        relative === '..'
        || relative.startsWith(`..${path.sep}`)
        || path.isAbsolute(relative)
        || relative.split(path.sep).includes('node_modules')
    ) {
        return EMPTY_GIT_PROVENANCE
    }

    const repoRoot = relative === ''
        ? startDir
        : startDir.endsWith(`${path.sep}${relative}`)
            ? startDir.slice(0, startDir.length - relative.length - 1)
            : physicalTop;
    const rawHead = runGitQuery(startDir, ['rev-parse', 'HEAD'], runGit);
    const commit  = rawHead && GIT_SHA_PATTERN.test(rawHead) ? rawHead : null;
    const origin  = runGitQuery(startDir, ['config', '--get', 'remote.origin.url'], runGit);

    return {repoRoot, commit, origin}
}

/**
 * @summary Collects `.mjs` files recursively under `absRoot` in deterministic path order.
 * @param {String} absRoot
 * @param {String} baseDir
 * @returns {Array<{absPath: String, sourcePath: String}>}
 */
function collectMjsFiles(absRoot, baseDir) {
    const collected = [];

    function visit(dirPath) {
        const entries = fs.readdirSync(dirPath, {withFileTypes: true});

        for (const entry of entries) {
            if (entry.isDirectory()) {
                if (!IGNORED_DIRECTORIES.has(entry.name)) {
                    visit(path.join(dirPath, entry.name));
                }
            } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
                const absPath    = path.join(dirPath, entry.name);
                const sourcePath = toPosixPath(path.relative(baseDir, absPath));
                collected.push({absPath, sourcePath});
            }
        }
    }

    visit(absRoot);
    collected.sort((left, right) => compareStrings(left.sourcePath, right.sourcePath));

    return collected
}

/**
 * @summary Resolves one mixin reference using the shared import/path resolver.
 * @param {Object} options
 * @returns {String|null}
 */
function resolveMixinReference({sourcePath, mixinRef, imports, descriptorsByPath}) {
    if (!mixinRef) {
        return null
    }

    if (mixinRef.kind === 'literal') {
        return mixinRef.value || null
    }

    return resolveSuperClass({
        sourcePath,
        descriptor: {
            declaresSuper      : true,
            superClassReference: mixinRef,
            imports
        },
        descriptorsByPath
    })
}

/**
 * @summary Walks a local directory of `.mjs` modules and builds a resolved Neo-aware code index.
 * @param {Object} options
 * @param {String} options.rootDir Directory to index.
 * @returns {Object} Plain resolved index structure.
 */
export function indexSourceTree({rootDir} = {}) {
    if (!rootDir || typeof rootDir !== 'string') {
        throw createIndexError('CODE_INDEX_ROOT_NOT_FOUND', 'Code index requires a non-empty rootDir path.')
    }

    const absRoot = path.resolve(rootDir);
    let stat;

    try {
        stat = fs.statSync(absRoot);
    } catch {
        throw createIndexError('CODE_INDEX_ROOT_NOT_FOUND', `Code index root directory not found: ${rootDir}`, {rootDir: absRoot})
    }

    if (!stat.isDirectory()) {
        throw createIndexError('CODE_INDEX_ROOT_NOT_FOUND', `Code index root is not a directory: ${rootDir}`, {rootDir: absRoot})
    }

    const startedAt = performance.now();
    const gitMeta   = readGitProvenance(absRoot);
    const baseDir   = (gitMeta.repoRoot && (absRoot === gitMeta.repoRoot || absRoot.startsWith(`${gitMeta.repoRoot}${path.sep}`)))
        ? gitMeta.repoRoot
        : path.basename(absRoot) === 'src'
            ? path.dirname(absRoot)
            : absRoot;
    const rootPrefix = toPosixPath(path.relative(baseDir, absRoot));
    const files      = collectMjsFiles(absRoot, baseDir);

    const descriptorsByPath = new Map();
    const rawClassesByName  = new Map();
    const unresolved        = [];

    for (const file of files) {
        const content   = fs.readFileSync(file.absPath, 'utf8');
        const inspected = inspectSourceModule(content, file.sourcePath, {
            strict      : false,
            extractCalls: true
        });

        if (inspected.parseFailed) {
            pushUnresolved(unresolved, {
                kind      : 'parse',
                sourcePath: file.sourcePath,
                target    : file.sourcePath,
                reason    : 'parse-failed',
                message   : inspected.message
            });
            continue
        }

        for (const item of inspected.unindexedClasses || []) {
            pushUnresolved(unresolved, {
                kind         : 'class',
                sourcePath   : file.sourcePath,
                line         : item.line,
                className    : item.name,
                declaresSuper: item.declaresSuper,
                target       : item.name || '<anonymous class>',
                expression   : item.expression,
                reason       : item.reason
            });
        }

        if (!inspected.className) {
            continue
        }

        descriptorsByPath.set(file.sourcePath, inspected);

        if (rawClassesByName.has(inspected.className)) {
            pushUnresolved(unresolved, {
                kind      : 'class',
                sourcePath: file.sourcePath,
                className : inspected.className,
                target    : inspected.className,
                reason    : 'duplicate-class-name'
            });
            continue
        }

        rawClassesByName.set(inspected.className, {
            sourcePath: file.sourcePath,
            inspected
        });
    }

    const classEntries       = new Map();
    let   declaredSuperCount = 0;
    let   resolvedSuperCount = 0;

    for (const [className, {sourcePath, inspected}] of rawClassesByName.entries()) {
        const superClass         = resolveSuperClass({sourcePath, descriptor: inspected, descriptorsByPath});
        const superClassResolved = Boolean(superClass && rawClassesByName.has(superClass));

        if (inspected.declaresSuper) {
            declaredSuperCount++;
            if (superClassResolved) {
                resolvedSuperCount++;
            } else {
                pushUnresolved(unresolved, {
                    kind  : 'extends',
                    sourcePath,
                    className,
                    target: superClass || '(anonymous)',
                    reason: superClass ? 'superclass-not-in-tree' : 'superclass-unresolved'
                });
            }
        }

        const resolvedMixins = [];
        const seenMixins     = new Set();

        for (const mixinRef of inspected.mixins) {
            const mixinName = resolveMixinReference({
                sourcePath,
                mixinRef,
                imports: inspected.imports,
                descriptorsByPath
            });

            if (mixinName && rawClassesByName.has(mixinName)) {
                if (!seenMixins.has(mixinName)) {
                    seenMixins.add(mixinName);
                    resolvedMixins.push(mixinName);
                }
            } else {
                pushUnresolved(unresolved, {
                    kind  : 'mixin',
                    sourcePath,
                    line  : mixinRef.line || 1,
                    className,
                    target: mixinName || mixinRef.value || mixinRef.name || '(unknown)',
                    reason: 'mixin-not-in-tree'
                });
            }
        }

        classEntries.set(className, {
            className,
            ntype        : inspected.ntype,
            sourcePath,
            declaresSuper: inspected.declaresSuper,
            superClass,
            superClassResolved,
            mixins       : resolvedMixins,
            ownConfigs   : inspected.configs,
            rawMethods   : inspected.methods
        });
    }

    const extendsSpineCache = new Map();

    function getExtendsSpine(className) {
        if (extendsSpineCache.has(className)) {
            return extendsSpineCache.get(className)
        }

        const spine   = [];
        const seen    = new Set();
        let   current = className;

        while (current && classEntries.has(current) && !seen.has(current)) {
            seen.add(current);
            const entry = classEntries.get(current);
            spine.push(entry);
            current = entry.superClassResolved ? entry.superClass : null;
        }

        extendsSpineCache.set(className, spine);
        return spine
    }

    const fullLookupCache = new Map();

    function getLookupChain(className) {
        if (fullLookupCache.has(className)) {
            return fullLookupCache.get(className)
        }

        const spine    = getExtendsSpine(className);
        const spineSet = new Set(spine.map(item => item.className));
        const ordered  = [];
        const emitted  = new Set();

        function appendMixinBranch(mixinName) {
            if (!mixinName || emitted.has(mixinName) || spineSet.has(mixinName)) {
                return
            }

            const mixinEntry = classEntries.get(mixinName);
            if (!mixinEntry) {
                return
            }

            emitted.add(mixinName);
            ordered.push(mixinEntry);

            for (const nestedMixin of mixinEntry.mixins) {
                appendMixinBranch(nestedMixin);
            }

            if (mixinEntry.superClassResolved) {
                appendMixinBranch(mixinEntry.superClass);
            }
        }

        for (const spineEntry of spine) {
            if (!emitted.has(spineEntry.className)) {
                emitted.add(spineEntry.className);
                ordered.push(spineEntry);
            }

            for (const mixinName of spineEntry.mixins) {
                appendMixinBranch(mixinName);
            }
        }

        fullLookupCache.set(className, ordered);
        return ordered
    }

    function getSuperLookupChain(entry) {
        if (!entry.superClassResolved || !entry.superClass) {
            return []
        }

        return getLookupChain(entry.superClass)
    }

    function getOverrideCandidatesChain(entry) {
        const superChain = getSuperLookupChain(entry);
        const seen       = new Set(superChain.map(item => item.className));
        const ownMixins  = [];

        for (const mixinName of entry.mixins) {
            for (const item of getLookupChain(mixinName)) {
                if (!seen.has(item.className)) {
                    seen.add(item.className);
                    ownMixins.push(item);
                }
            }
        }

        return [...ownMixins, ...superChain]
    }

    const effectiveConfigsByClass = new Map();
    const lookupChainByClass      = new Map();

    for (const className of classEntries.keys()) {
        const lookupChain = getLookupChain(className);
        const configMap   = new Map();

        lookupChainByClass.set(className, Object.freeze(lookupChain.map(item => item.className)));

        for (let idx = lookupChain.length - 1; idx >= 0; idx--) {
            const owner = lookupChain[idx];

            for (const cfg of owner.ownConfigs) {
                const prev = configMap.get(cfg.name);

                configMap.set(cfg.name, {
                    reactive     : Boolean(prev?.reactive || cfg.reactive),
                    reactiveOwner: prev?.reactiveOwner ?? (cfg.reactive ? owner.className : null),
                    reactiveLine : prev?.reactiveLine ?? (cfg.reactive ? cfg.line : null)
                });
            }
        }

        effectiveConfigsByClass.set(className, configMap);
    }

    const hooks            = [];
    const hooksByMethodKey = new Map();
    const calls            = [];
    const callsByTarget    = new Map();
    const overridesByBase  = new Map();
    const allConfigWrites  = [];
    const allMethods       = [];
    const classes          = {};

    const callPairs = {
        this : {total: 0, bound: 0},
        me   : {total: 0, bound: 0},
        super: {total: 0, bound: 0}
    };
    let totalHookMethods = 0;
    let boundHookMethods = 0;

    for (const entry of classEntries.values()) {
        const lookupChain       = getLookupChain(entry.className);
        const superChain        = getSuperLookupChain(entry);
        const overrideChain     = getOverrideCandidatesChain(entry);
        const effectiveConfigs  = effectiveConfigsByClass.get(entry.className);
        const hooksByConfigName = new Map();
        const finalizedMethods  = [];

        for (const rawMethod of entry.rawMethods) {
            const methodKey           = `${entry.className}#${rawMethod.name}`;
            const addMethodUnresolved = fields => pushUnresolved(unresolved, {
                sourcePath: entry.sourcePath,
                className : entry.className,
                methodName: rawMethod.name,
                ...fields
            });
            const ancestorOwner = overrideChain.find(candidate => candidate.rawMethods.some(
                candidateMethod => candidateMethod.name === rawMethod.name
                    && candidateMethod.static === rawMethod.static
                    && candidateMethod.kind === rawMethod.kind
            ));
            const overrides     = Boolean(ancestorOwner);
            const overridesFrom = ancestorOwner ? `${ancestorOwner.className}#${rawMethod.name}` : null;
            const callsSuper    = rawMethod.calls.some(
                call => !call.computed
                    && call.receiver === 'super'
                    && (call.callee === rawMethod.name || (rawMethod.kind === 'constructor' && call.callee === 'constructor'))
            );

            if (overridesFrom) {
                pushBucket(overridesByBase, overridesFrom, Object.freeze({
                    className : entry.className,
                    methodName: rawMethod.name,
                    sourcePath: entry.sourcePath,
                    line      : rawMethod.line,
                    callsSuper
                }));
            }

            let finalizedHook = null;

            if (rawMethod.hook) {
                totalHookMethods++;
                const {kind, configName} = rawMethod.hook;
                const cfgInfo            = effectiveConfigs.get(configName);

                if (cfgInfo?.reactive) {
                    const {reactiveOwner: configOwner, reactiveLine: configLine} = cfgInfo;

                    boundHookMethods++;
                    finalizedHook = Object.freeze({kind, configName, configOwner, configLine, bound: true});

                    const hookRow = Object.freeze({
                        className : entry.className,
                        sourcePath: entry.sourcePath,
                        methodName: rawMethod.name,
                        line      : rawMethod.line,
                        hookKind  : kind,
                        configName,
                        configOwner,
                        configLine,
                        bound     : true
                    });

                    hooks.push(hookRow);
                    hooksByMethodKey.set(methodKey, hookRow);
                    pushBucket(hooksByConfigName, configName, Object.freeze({
                        hookKind  : kind,
                        methodName: rawMethod.name,
                        line      : rawMethod.line
                    }));
                } else {
                    const reason = cfgInfo ? 'config-not-reactive' : 'no-matching-config';

                    finalizedHook = Object.freeze({kind, configName, bound: false, reason});
                    addMethodUnresolved({kind: 'hook', line: rawMethod.line, target: configName, reason});
                }
            }

            const seenPairs = new Set();

            for (const call of rawMethod.calls) {
                if (call.computed) {
                    addMethodUnresolved({
                        kind    : 'call',
                        line    : call.line,
                        receiver: call.receiver,
                        callee  : call.callee,
                        target  : call.expression,
                        reason  : 'computed-member'
                    });
                    continue
                }

                const searchChain = call.receiver === 'super' ? superChain : lookupChain;
                const targetOwner = searchChain.find(candidate => candidate.rawMethods.some(
                    candidateMethod => !candidateMethod.computed
                        && candidateMethod.name === call.callee
                        && candidateMethod.static === rawMethod.static
                        && (candidateMethod.kind === 'method' || candidateMethod.kind === 'constructor')
                ));

                const pairKey = `${call.receiver}:${call.callee}`;
                if (!seenPairs.has(pairKey)) {
                    seenPairs.add(pairKey);
                    callPairs[call.receiver].total++;
                    if (targetOwner) {
                        callPairs[call.receiver].bound++;
                    }
                }

                if (targetOwner) {
                    const targetKey = `${targetOwner.className}#${call.callee}`;
                    const callRow   = Object.freeze({
                        kind        : 'call',
                        sourcePath  : entry.sourcePath,
                        line        : call.line,
                        column      : call.column,
                        callerClass : entry.className,
                        callerMethod: rawMethod.name,
                        isStatic    : rawMethod.static,
                        receiver    : call.receiver,
                        targetClass : targetOwner.className,
                        targetMethod: call.callee,
                        targetKey,
                        expression  : call.expression
                    });

                    calls.push(callRow);
                    pushBucket(callsByTarget, targetKey, callRow);
                } else {
                    const reason = (call.receiver === 'super' && entry.declaresSuper && !entry.superClassResolved)
                        ? 'superclass-not-in-tree'
                        : (!rawMethod.static && effectiveConfigs.has(call.callee))
                            ? 'config-callback'
                            : 'method-not-on-chain';

                    addMethodUnresolved({
                        kind    : 'call',
                        line    : call.line,
                        receiver: call.receiver,
                        callee  : call.callee,
                        target  : `${call.receiver}.${call.callee}`,
                        reason
                    });
                }
            }

            for (const write of rawMethod.configWrites) {
                if (write.receiver === 'external') {
                    addMethodUnresolved({
                        kind      : 'write',
                        line      : write.line,
                        receiver  : 'external',
                        configName: write.name,
                        target    : write.name,
                        expression: write.expression,
                        reason    : 'receiver-class-unresolved'
                    });
                    continue
                }

                if (write.isStatic) {
                    continue
                }

                allConfigWrites.push(Object.freeze({
                    sourcePath  : entry.sourcePath,
                    line        : write.line,
                    column      : write.column,
                    writerClass : entry.className,
                    writerMethod: rawMethod.name,
                    receiver    : write.receiver,
                    configName  : write.name,
                    writeKind   : write.writeKind,
                    operator    : write.operator,
                    expression  : write.expression
                }));
            }

            const finalizedMethod = Object.freeze({
                name    : rawMethod.name,
                kind    : rawMethod.kind,
                static  : rawMethod.static,
                computed: rawMethod.computed,
                line    : rawMethod.line,
                endLine : rawMethod.endLine,
                overrides,
                overridesFrom,
                callsSuper,
                hook    : finalizedHook
            });

            finalizedMethods.push(finalizedMethod);
            allMethods.push(Object.freeze({
                className : entry.className,
                sourcePath: entry.sourcePath,
                ...finalizedMethod
            }));
        }

        const ownConfigNames   = new Set(entry.ownConfigs.map(cfg => cfg.name));
        const finalizedConfigs = entry.ownConfigs.map(cfg => {
            const effective = effectiveConfigs.get(cfg.name);
            return Object.freeze({
                name       : cfg.name,
                declaredKey: cfg.declaredKey,
                reactive   : Boolean(effective?.reactive),
                inherited  : false,
                definedOn  : effective?.reactiveOwner || entry.className,
                line       : cfg.line,
                hooks      : Object.freeze(hooksByConfigName.get(cfg.name) || [])
            });
        });

        for (const [cfgName, cfgHooks] of hooksByConfigName.entries()) {
            if (ownConfigNames.has(cfgName)) {
                continue
            }

            const effective = effectiveConfigs.get(cfgName);
            finalizedConfigs.push(Object.freeze({
                name       : cfgName,
                declaredKey: `${cfgName}_`,
                reactive   : true,
                inherited  : true,
                definedOn  : effective.reactiveOwner,
                line       : effective.reactiveLine,
                hooks      : Object.freeze(cfgHooks)
            }));
        }

        const spine      = getExtendsSpine(entry.className);
        const spineNames = spine.map(item => item.className);
        const tailEntry  = spine.at(-1);
        if (tailEntry?.declaresSuper && !tailEntry.superClassResolved && tailEntry.superClass) {
            spineNames.push(tailEntry.superClass);
        }

        classes[entry.className] = Object.freeze({
            className         : entry.className,
            ntype             : entry.ntype,
            sourcePath        : entry.sourcePath,
            declaresSuper     : entry.declaresSuper,
            superClass        : entry.superClass,
            superClassResolved: entry.superClassResolved,
            chain             : Object.freeze(spineNames),
            mixins            : Object.freeze([...entry.mixins]),
            configs           : Object.freeze(finalizedConfigs),
            methods           : Object.freeze(finalizedMethods)
        });
    }

    const indexDurationMs = Number((performance.now() - startedAt).toFixed(2));
    const stats           = Object.freeze({
        fileCount   : files.length,
        classCount  : classEntries.size,
        superclasses: Object.freeze({
            declared: declaredSuperCount,
            resolved: resolvedSuperCount
        }),
        callPairs: Object.freeze({
            this : Object.freeze({...callPairs.this}),
            me   : Object.freeze({...callPairs.me}),
            super: Object.freeze({...callPairs.super}),
            all  : Object.freeze({
                total: callPairs.this.total + callPairs.me.total + callPairs.super.total,
                bound: callPairs.this.bound + callPairs.me.bound + callPairs.super.bound
            })
        }),
        hooks: Object.freeze({
            total: totalHookMethods,
            bound: boundHookMethods
        }),
        unresolvedCount: unresolved.length
    });

    const index = Object.freeze({
        extractorVersion: CODE_INDEX_EXTRACTOR_VERSION,
        rootDir         : absRoot,
        baseDir,
        rootPrefix,
        origin          : gitMeta.origin,
        commit          : gitMeta.commit,
        indexDurationMs,
        stats,
        classes         : Object.freeze(classes),
        methods         : Object.freeze(allMethods),
        calls           : Object.freeze(calls),
        hooks           : Object.freeze(hooks),
        configWrites    : Object.freeze(allConfigWrites),
        unresolved      : Object.freeze(unresolved)
    });

    INDEX_INTERNALS.set(index, {
        callsByTarget,
        hooksByMethodKey,
        overridesByBase,
        lookupChainByClass,
        effectiveConfigsByClass
    });

    return index
}

/**
 * @summary Ranks candidate symbol or folder names matching a failed lookup query.
 * @param {String} query
 * @param {String[]} universe
 * @param {Number} [maxCandidates=20]
 * @returns {String[]}
 */
function findCandidates(query, universe, maxCandidates = 20) {
    const needle = String(query || '').toLowerCase();
    const tail   = needle.split(/[.#/]/u).filter(Boolean).at(-1) || needle;

    const directMatches = universe.filter(item => item.toLowerCase().includes(needle));
    if (directMatches.length > 0) {
        return directMatches.slice(0, maxCandidates)
    }

    const tailMatches = universe.filter(item => item.toLowerCase().includes(tail));
    if (tailMatches.length > 0) {
        return tailMatches.slice(0, maxCandidates)
    }

    return universe.slice(0, maxCandidates)
}

/**
 * @summary Finds the nearest non-static, non-computed instance method on a lookup chain.
 * @param {ReadonlyArray<String>} chainNames
 * @param {String} methodName
 * @param {Object} classes
 * @returns {{className: String, method: Object}|null}
 */
function findNearestChainMethod(chainNames, methodName, classes) {
    for (const ownerName of chainNames) {
        const ownerClass = classes[ownerName];
        const method     = ownerClass?.methods.find(
            item => !item.computed && !item.static && item.kind === 'method' && item.name === methodName
        );

        if (method) {
            return {className: ownerName, method}
        }
    }

    return null
}

/**
 * @summary Checks whether a bound-receiver config write on `writerClass` reaches `targetClass#methodName`
 * directly or through `super` forwarding along intermediate hook overrides.
 * @param {String} writerClass
 * @param {String} targetClass
 * @param {String} methodName
 * @param {Object} internals
 * @param {Object} classes
 * @returns {Boolean}
 */
function canChainWriteReachHook(writerClass, targetClass, methodName, internals, classes) {
    const writerLookup = internals.lookupChainByClass.get(writerClass);

    if (!writerLookup) {
        return false
    }

    let   current = findNearestChainMethod(writerLookup, methodName, classes);
    const visited = new Set();

    while (current) {
        if (visited.has(current.className)) {
            return false
        }
        visited.add(current.className);

        if (current.className === targetClass) {
            return true
        }

        if (!current.method.callsSuper) {
            return false
        }

        const owner       = classes[current.className];
        const superLookup = owner?.superClassResolved ? internals.lookupChainByClass.get(owner.superClass) : null;
        current = superLookup ? findNearestChainMethod(superLookup, methodName, classes) : null;
    }

    return false
}

/**
 * @summary Reads one class card (`file`, `chain`, `mixins`, `configs` with hooks, `methods`, and unresolved rows).
 * @param {Object} index Output of `indexSourceTree`.
 * @param {String} className Exact class name.
 * @returns {Object}
 */
export function readClassCard(index, className) {
    getIndexInternals(index);

    const card = index.classes[className];

    if (!card) {
        const unindexed = index.unresolved.filter(
            row => row.kind === 'class' && row.className === className
        );

        return createNotFound(className, findCandidates(className, Object.keys(index.classes).sort()), {
            unindexed: Object.freeze(unindexed)
        })
    }

    const classUnresolved = index.unresolved.filter(
        row => row.className === className || (row.kind === 'class' && row.sourcePath === card.sourcePath)
    );

    return Object.freeze({
        found     : true,
        className : card.className,
        ntype     : card.ntype,
        sourcePath: card.sourcePath,
        chain     : card.chain,
        mixins    : card.mixins,
        configs   : card.configs,
        methods   : card.methods,
        unresolved: Object.freeze(classUnresolved)
    })
}

/**
 * @summary Reads direct call sites of `<ClassName>#<method>` and, for bound hooks, reachable config writes
 * labelled strictly as `possible dispatch` while surfacing unresolved writes separately.
 * @param {Object} index Output of `indexSourceTree`.
 * @param {String} methodTarget `<ClassName>#<methodName>`
 * @returns {Object}
 */
export function readMethodCallers(index, methodTarget) {
    const internals  = getIndexInternals(index);
    const targetText = String(methodTarget || '');
    const hashIndex  = targetText.indexOf('#');
    const validShape = hashIndex > 0 && hashIndex < targetText.length - 1;
    const className  = validShape ? targetText.slice(0, hashIndex) : '';
    const methodName = validShape ? targetText.slice(hashIndex + 1) : '';
    const cls        = validShape ? index.classes[className] : null;

    if (!cls) {
        const allMethodTargets = index.methods
            .filter(item => !item.computed)
            .map(item => `${item.className}#${item.name}`)
            .sort();

        return createNotFound(methodTarget, findCandidates(methodTarget, allMethodTargets))
    }

    const method = cls.methods.find(item => !item.computed && item.name === methodName);

    if (!method) {
        const sameClassSymbols = cls.methods
            .filter(item => !item.computed)
            .map(item => `${cls.className}#${item.name}`)
            .sort();

        return createNotFound(methodTarget, findCandidates(methodName, sameClassSymbols))
    }

    const targetKey          = `${className}#${methodName}`;
    const directCalls        = [...(internals.callsByTarget.get(targetKey) || [])].sort(compareByLocation);
    const overrides          = [...(internals.overridesByBase.get(targetKey) || [])].sort(compareByLocation);
    const boundHook          = internals.hooksByMethodKey.get(targetKey) || null;
    const possibleDispatches = [];

    if (boundHook) {
        for (const write of index.configWrites) {
            if (
                write.receiver !== 'external'
                && write.configName === boundHook.configName
                && internals.effectiveConfigsByClass.get(write.writerClass)?.get(boundHook.configName)?.reactive
                && canChainWriteReachHook(write.writerClass, className, methodName, internals, index.classes)
            ) {
                possibleDispatches.push(Object.freeze({
                    kind        : 'possible dispatch',
                    label       : 'possible dispatch',
                    sourcePath  : write.sourcePath,
                    line        : write.line,
                    column      : write.column,
                    writerClass : write.writerClass,
                    writerMethod: write.writerMethod,
                    receiver    : write.receiver,
                    configName  : write.configName,
                    writeKind   : write.writeKind,
                    expression  : write.expression
                }));
            }
        }

        possibleDispatches.sort(compareByLocation);
    }

    const hookConfigName   = method.hook?.configName || null;
    const methodUnresolved = index.unresolved
        .filter(row => (row.kind === 'hook' && row.className === className && row.methodName === methodName)
            || (hookConfigName !== null && row.kind === 'write' && row.configName === hookConfigName))
        .sort(compareByLocation);

    return Object.freeze({
        found             : true,
        target            : targetKey,
        className,
        methodName,
        sourcePath        : cls.sourcePath,
        line              : method.line,
        hook              : method.hook,
        calls             : Object.freeze(directCalls),
        possibleDispatches: Object.freeze(possibleDispatches),
        overrides         : Object.freeze(overrides),
        unresolved        : Object.freeze(methodUnresolved)
    })
}

/**
 * @summary Reads one subsystem folder's classes, internal/border inheritance & mixin edges, and inbound external calls.
 * @param {Object} index Output of `indexSourceTree`.
 * @param {String} folderQuery Folder path relative to repo root or indexed root.
 * @returns {Object}
 */
export function readFolderScene(index, folderQuery) {
    getIndexInternals(index);

    const cleaned = toPosixPath(String(folderQuery || '').trim())
        .replace(/^\.\//u, '')
        .replace(/\/+$/u, '');
    const allClasses        = Object.values(index.classes);
    const candidatePrefixes = [];

    if (!cleaned || cleaned === '.') {
        candidatePrefixes.push(index.rootPrefix || '');
    } else {
        candidatePrefixes.push(cleaned);
        if (index.rootPrefix && !cleaned.startsWith(`${index.rootPrefix}/`) && cleaned !== index.rootPrefix) {
            candidatePrefixes.push(`${index.rootPrefix}/${cleaned}`);
        }
    }

    let matchedFolder = null;
    let scopedClasses = [];

    for (const prefix of candidatePrefixes) {
        const matches = prefix === ''
            ? allClasses
            : allClasses.filter(cls => cls.sourcePath.startsWith(`${prefix}/`));

        if (matches.length > 0) {
            matchedFolder = prefix || '.';
            scopedClasses = matches;
            break;
        }
    }

    if (!matchedFolder) {
        const folderSet = new Set();

        for (const cls of allClasses) {
            let dir = pathPosix.dirname(cls.sourcePath);
            while (dir && dir !== '.') {
                folderSet.add(dir);
                if (index.rootPrefix && dir.startsWith(`${index.rootPrefix}/`)) {
                    folderSet.add(dir.slice(index.rootPrefix.length + 1));
                }
                dir = pathPosix.dirname(dir);
            }
        }

        return createNotFound(folderQuery, findCandidates(cleaned, [...folderSet].sort()))
    }

    scopedClasses.sort((a, b) => compareStrings(a.sourcePath, b.sourcePath));
    const inScopeNames = new Set(scopedClasses.map(cls => cls.className));
    const inheritance  = {internal: [], outbound: [], inbound: []};
    const mixins       = {internal: [], outbound: [], inbound: []};

    for (const cls of scopedClasses) {
        if (cls.declaresSuper && cls.superClass) {
            if (inScopeNames.has(cls.superClass)) {
                inheritance.internal.push(Object.freeze({from: cls.className, to: cls.superClass}));
            } else {
                inheritance.outbound.push(Object.freeze({
                    from      : cls.className,
                    to        : cls.superClass,
                    resolved  : cls.superClassResolved,
                    targetPath: index.classes[cls.superClass]?.sourcePath || null
                }));
            }
        }

        for (const mixinName of cls.mixins) {
            if (inScopeNames.has(mixinName)) {
                mixins.internal.push(Object.freeze({from: cls.className, mixin: mixinName}));
            } else {
                mixins.outbound.push(Object.freeze({
                    from      : cls.className,
                    mixin     : mixinName,
                    targetPath: index.classes[mixinName]?.sourcePath || null
                }));
            }
        }
    }

    for (const cls of allClasses) {
        if (inScopeNames.has(cls.className)) {
            continue
        }

        if (cls.superClass && inScopeNames.has(cls.superClass)) {
            inheritance.inbound.push(Object.freeze({
                from      : cls.className,
                sourcePath: cls.sourcePath,
                to        : cls.superClass
            }));
        }

        for (const mixinName of cls.mixins) {
            if (inScopeNames.has(mixinName)) {
                mixins.inbound.push(Object.freeze({
                    from      : cls.className,
                    sourcePath: cls.sourcePath,
                    mixin     : mixinName
                }));
            }
        }
    }

    const externalCallsByTarget = new Map();

    for (const call of index.calls) {
        if (inScopeNames.has(call.targetClass) && !inScopeNames.has(call.callerClass)) {
            pushBucket(externalCallsByTarget, call.targetKey, call);
        }
    }

    const externalCalls = [...externalCallsByTarget.entries()]
        .sort(([a], [b]) => compareStrings(a, b))
        .map(([target, groupCalls]) => Object.freeze({
            target,
            targetClass : groupCalls[0].targetClass,
            targetMethod: groupCalls[0].targetMethod,
            callCount   : groupCalls.length,
            callers     : Object.freeze(groupCalls.map(call => Object.freeze({
                sourcePath  : call.sourcePath,
                line        : call.line,
                callerClass : call.callerClass,
                callerMethod: call.callerMethod,
                receiver    : call.receiver
            })))
        }));

    const sceneUnresolved = index.unresolved.filter(
        row => (row.className && inScopeNames.has(row.className))
            || (matchedFolder === '.' ? Boolean(row.sourcePath) : row.sourcePath.startsWith(`${matchedFolder}/`))
    );

    return Object.freeze({
        found  : true,
        folder : matchedFolder,
        classes: Object.freeze(scopedClasses.map(cls => Object.freeze({
            className  : cls.className,
            ntype      : cls.ntype,
            sourcePath : cls.sourcePath,
            superClass : cls.superClass,
            mixins     : cls.mixins,
            configCount: cls.configs.length,
            methodCount: cls.methods.length
        }))),
        inheritance  : freezeEdgeBuckets(inheritance),
        mixins       : freezeEdgeBuckets(mixins),
        externalCalls: Object.freeze(externalCalls),
        unresolved   : Object.freeze(sceneUnresolved)
    })
}

/**
 * @summary Returns revision-bound tree coverage totals for index diagnostics.
 * @param {Object} index Output of `indexSourceTree`.
 * @returns {Object}
 */
export function summarizeSourceTreeIndex(index) {
    getIndexInternals(index);

    return Object.freeze({
        origin          : index.origin,
        commit          : index.commit,
        extractorVersion: index.extractorVersion,
        rootDir         : index.rootDir,
        indexDurationMs : index.indexDurationMs,
        stats           : index.stats,
        unresolved      : index.unresolved
    })
}
