import {parse}         from 'acorn';
import fs              from 'node:fs';
import {createRequire} from 'node:module';
import path            from 'node:path';

/**
 * Derives an `ai/scripts` entrypoint's execution plane from what it REACHES, never from what it is
 * called or where it sits.
 *
 * Two distinctions separate real host requirements from container-valid code under
 * ADR-0014 [not-ticket-ref: authority]:
 *
 * 1. **Requirement vs use:** a call inside a swallowing `try` (e.g. `backup.mjs` bundle-stamp
 *    degrading to `null`) or an uninvoked member is not a requirement.
 * 2. **Host-shell actuator vs container subprocess (2026-12-25 amendment):** `child_process` is a
 *    subprocess predicate, not a plane predicate. Only a binary outside of `CONTAINER_BINARIES` or a
 *    statically unresolved command (fail-closed, including parameter-fed wrappers unless every
 *    proven caller passes a container-present binary) require `host-shell`.
 */

const
    // Both spellings are live in this tree, so every specifier is normalised before comparison.
    NODE_PREFIX               = 'node:',
    FIRST_PARTY_SOURCE_PREFIX = 'neo.mjs/src/',
    SOURCE_EXTS               = ['.mjs', '.js', '.json'],
    ENV_ASSIGNMENT_RE         = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+/,
    SAFE_BINARY_RE            = /^[A-Za-z0-9._+-]+$/,
    // A command that starts a second one shows only its first binary
    SHELL_OPERATOR_RE         = /[;&|`\n]|\$\(/;

/**
 * @summary Capabilities whose REQUIRED use pins an entrypoint to the host edge.
 * @type {Object}
 */
export const HOST_CAPABILITY = Object.freeze({
    shell : 'host-shell',
    socket: 'docker-socket'
});

/**
 * @summary Bare specifiers that grant each host capability.
 * @type {Object}
 */
export const HOST_CAPABILITY_SOURCES = Object.freeze({
    [HOST_CAPABILITY.shell] : Object.freeze(['child_process']),
    [HOST_CAPABILITY.socket]: Object.freeze(['dockerode', 'docker-modem'])
});

/**
 * @summary Binaries the container plane carries (ADR-0014 [not-ticket-ref: authority], 2026-12-25 amendment). Every other
 * binary, and every command that can't be resolved to one of these, is `host-shell`.
 * @type {Readonly<Set<String>>}
 */
export const CONTAINER_BINARIES = Object.freeze(new Set(['find', 'gh', 'git', 'grep', 'node', 'npm', 'unzip']));

/** @summary Extracts the leading executable basename from a shell or binary string. */
function parseCommandToken(raw, requireTerminated = false) {
    let rest = String(raw ?? '').trimStart();

    if (SHELL_OPERATOR_RE.test(rest)) return null;

    while (ENV_ASSIGNMENT_RE.test(rest)) rest = rest.replace(ENV_ASSIGNMENT_RE, '');

    const match = rest.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))(\s*)/);

    if (!match || (requireTerminated && !match[4])) return null;

    const base = (match[1] ?? match[2] ?? match[3]).split(/[/\\]/).pop();

    if (base === 'env') {
        const afterEnv = rest.slice(match[0].length);

        return match[4] && !afterEnv.startsWith('-') ? parseCommandToken(afterEnv, requireTerminated) : null
    }

    return SAFE_BINARY_RE.test(base) ? base : null
}

/**
 * @summary Extracts the leading spawned binary from a `child_process` argument AST node; returns `null` to fail closed.
 * @param {Object|null} argNode ESTree argument expression.
 * @param {Map<String, String|null>|Object|Function|null} [constStrings] Known in-scope `const` string bindings.
 * @returns {String|null}
 */
export function extractLeadingBinary(argNode, constStrings = null) {
    if (!argNode) return null;

    if (argNode.type === 'Literal' && typeof argNode.value === 'string') return parseCommandToken(argNode.value);

    if (argNode.type === 'TemplateLiteral') {
        const [first, ...others] = argNode.quasis.map(({value}) => value.cooked);

        return typeof first === 'string' && !others.some(part => SHELL_OPERATOR_RE.test(part)) ? parseCommandToken(first, argNode.expressions.length > 0) : null
    }

    if (argNode.type === 'MemberExpression' && !argNode.computed
        && argNode.object?.type === 'Identifier' && argNode.object.name === 'process'
        && argNode.property?.type === 'Identifier' && argNode.property.name === 'execPath') {
        return 'node'
    }

    if (argNode.type === 'BinaryExpression' && argNode.operator === '+') {
        return argNode.left?.type === 'Literal' && typeof argNode.left.value === 'string'
            ? parseCommandToken(argNode.left.value, true)
            : null
    }

    if (argNode.type === 'Identifier' && constStrings) {
        const value = typeof constStrings === 'function' ? constStrings(argNode.name)
            : constStrings instanceof Map ? constStrings.get(argNode.name) : constStrings[argNode.name];

        return typeof value === 'string' ? parseCommandToken(value) : null
    }

    return null
}

/** @summary Extracts positional parameter names of a function AST node. */
function paramNamesOf(fnNode) {
    return (fnNode?.params ?? []).map(p =>
        p.type === 'Identifier' ? p.name
      : p.type === 'AssignmentPattern' && p.left?.type === 'Identifier' ? p.left.name
      : null
    )
}

/** @summary Whether `name` is shadowed by an inner callback parameter inside the owning member. */
function isShadowedByInnerParam(name, ancestors) {
    for (let i = 0; i < ancestors.length; i++) {
        const node = ancestors[i], parent = ancestors[i + 1];

        if (!isFunctionNode(node)) continue;

        if ((node.type === 'FunctionDeclaration' && node.id?.name)
            || (parent && isMemberKeyNode(parent) && parent.value === node)
            || (parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier' && parent.init === node)) {
            return false
        }

        let shadowed = false;

        (node.params ?? []).forEach(param => walkWithAncestors(param, cur => {
            if (cur.type === 'Identifier' && cur.name === name) shadowed = true
        }));

        if (shadowed) return true
    }

    return false
}

/**
 * @summary Normalises a module specifier for comparison: strips the `node:` prefix, keeps the package root.
 * @param {String} specifier Raw import specifier.
 * @returns {String}
 */
export function normalizeSpecifier(specifier) {
    const value = String(specifier || '');

    if (value.startsWith('.') || value.startsWith('/')) {
        return value
    }

    const bare = value.startsWith(NODE_PREFIX) ? value.slice(NODE_PREFIX.length) : value;

    // Scoped packages keep two segments (`@scope/name`); everything else keeps one, so a deep import
    // like `fs-extra/lib/json` compares equal to `fs-extra`.
    const parts = bare.split('/');

    return bare.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

/**
 * @summary Parses a module, returning `null` rather than throwing on syntax this parser cannot read.
 *
 * A parse failure is an UNRESOLVED EDGE, not a plane verdict — the caller turns it into a named
 * finding. Swallowing it into a default would reproduce the defect this whole lane exists to remove.
 *
 * @param {String} source Module text.
 * @returns {Object|null} ESTree program, or null when unparseable.
 */
export function parseModule(source) {
    try {
        return parse(String(source || ''), {ecmaVersion: 'latest', sourceType: 'module', locations: true})
    } catch {
        return null
    }
}

/**
 * @summary Depth-first walk yielding every node with its ancestor chain, nearest parent first.
 *
 * Hand-rolled because `acorn-walk` is not a dependency here and adding one to read a chain of
 * `TryStatement` ancestors is not worth the surface. Ancestors are what the requirement test needs;
 * a plain visitor cannot answer "is this call inside a swallowing try".
 *
 * @param {Object} node ESTree node.
 * @param {Function} visit Called as `(node, ancestors)`.
 * @param {Object[]} [ancestors] Internal.
 */
export function walkWithAncestors(node, visit, ancestors = []) {
    if (!node || typeof node.type !== 'string') {
        return
    }

    visit(node, ancestors);

    const nextAncestors = [node, ...ancestors];

    for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') {
            continue
        }

        const value = node[key];

        if (Array.isArray(value)) {
            value.forEach(child => walkWithAncestors(child, visit, nextAncestors))
        } else if (value && typeof value.type === 'string') {
            walkWithAncestors(value, visit, nextAncestors)
        }
    }
}

/**
 * @summary Whether a `catch` clause lets the failure abort the program.
 *
 * Rethrowing or exiting means the capability was REQUIRED after all — the guard only converts the
 * error's shape, it does not survive its absence. Anything else (logging, a fallback assignment, an
 * empty body) means the program continues without the capability — the graceful-degradation shape
 * ADR-0014 [not-ticket-ref: the authority this predicate implements] accepts.
 *
 * @param {Object} handler ESTree CatchClause.
 * @returns {Boolean} true when the handler rethrows or exits.
 */
export function handlerAborts(handler) {
    if (!handler) {
        // `try { … } finally { … }` with no catch does NOT swallow: the error still propagates.
        return true
    }

    let aborts = false;

    walkWithAncestors(handler.body, node => {
        if (node.type === 'ThrowStatement') {
            aborts = true
        }

        // `process.exit(…)` — the other way a handler declines to continue.
        if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression'
            && node.callee.object?.name === 'process' && node.callee.property?.name === 'exit') {
            aborts = true
        }
    });

    return aborts
}

/**
 * @summary Whether a call site is DEFERRED — inside a function, so it runs only if invoked.
 * Importing a module executes module scope, not function bodies; member-level invocation decides promotion.
 * @param {Object[]} ancestors Ancestor chain, nearest parent first.
 * @returns {Boolean}
 */
export function isDeferredCallSite(ancestors) {
    return ancestors.some(node => node.type === 'FunctionDeclaration'
        || node.type === 'FunctionExpression'
        || node.type === 'ArrowFunctionExpression')
}

/**
 * @summary The pseudo-member holding a module's top-level statements.
 *
 * Importing a module executes exactly this member and nothing else, which is why it is the only part
 * of a reached module that is invoked by construction.
 * @type {String}
 */
export const MODULE_SCOPE = '<module-scope>';

/**
 * @summary The nearest NAMED function-ish ancestor of a node — the member a call site belongs to.
 *
 * Member granularity is what makes the invocation walk sound. A module-level answer would say
 * "`backup.mjs` calls into `ConnectionService`, therefore everything `ConnectionService` can do is
 * required", which promotes `spawnBridgeProcess()` on the strength of an unrelated call to a sibling
 * method. The proof has to name the member, or it is reachability again with an extra step.
 *
 * Anonymous callbacks attribute to their enclosing named member: a `spawn` inside a `forEach` inside
 * `run()` runs when `run()` runs, which is the same approximation `isDeferredCallSite` already makes.
 *
 * @param {Object[]} ancestors Ancestor chain, nearest parent first.
 * @returns {String} member name, or `MODULE_SCOPE` when the node sits in top-level code.
 */
export function owningMember(ancestors) {
    // Whether a function boundary lies BELOW the ancestor under test. A key only owns a call site when
    // the site is inside that key's function VALUE.
    let crossedFunction = false;

    for (const node of ancestors) {
        if (isMemberKeyNode(node) && crossedFunction) {
            return node.key?.name ?? node.key?.value ?? MODULE_SCOPE
        }

        if (node.type === 'FunctionDeclaration' && node.id?.name) {
            return node.id.name
        }

        if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier'
            && (node.init?.type === 'FunctionExpression' || node.init?.type === 'ArrowFunctionExpression')) {
            return node.id.name
        }

        if (isFunctionNode(node)) {
            crossedFunction = true
        }
    }

    return MODULE_SCOPE
}

/** @summary Whether a node introduces a function scope. */
function isFunctionNode(node) {
    return node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression'
        || node.type === 'ArrowFunctionExpression'
}

/** @summary Whether a node is a keyed member slot — class method, class field, or object property. */
function isMemberKeyNode(node) {
    return node.type === 'MethodDefinition' || node.type === 'PropertyDefinition' || node.type === 'Property'
}

/**
 * @summary Whether an AST node references the process entry path (`isEntryModule(import.meta.url)`,
 * `process.argv`, or hoisted locals derived from them) to guard CLI-only execution.
 * @param {Object} node ESTree node to scan — an `if` test, or a declarator's initialiser.
 * @param {Set<String>} [bindings] Locals already known to hold an entry path.
 * @returns {Boolean}
 */
export function referencesEntryPath(node, bindings = new Set()) {
    let found = false;

    walkWithAncestors(node, current => {
        if (current.type === 'MemberExpression' && current.object?.name === 'process'
            && current.property?.name === 'argv') {
            found = true
        }

        // `import.meta.url` — acorn models `import.meta` as a MetaProperty.
        if (current.type === 'MetaProperty') {
            found = true
        }

        // The hoisted spelling: `const modulePath = fileURLToPath(import.meta.url)` above, and a test
        // of `cliEntryPath === modulePath` below. Both spellings are live in this tree, and reading
        // only the inline one is how the walk concluded that importing `labels.mjs` runs its CLI.
        if (current.type === 'Identifier' && bindings.has(current.name)) {
            found = true
        }
    });

    return found
}

/**
 * @summary Whether a node sits inside this repository's import-safe guard. See `referencesEntryPath`.
 * @param {Object[]} ancestors Ancestor chain, nearest parent first.
 * @param {Set<String>} [entryPathBindings] Locals derived from `process.argv` / `import.meta`.
 * @returns {Boolean}
 */
export function isEntrypointGuarded(ancestors, entryPathBindings = new Set()) {
    for (let i = 0; i < ancestors.length; i++) {
        const node = ancestors[i];

        if (node.type !== 'IfStatement') {
            continue
        }

        // Only the consequent is guarded; an `else` branch runs on import.
        if (i > 0 && ancestors[i - 1] === node.alternate) {
            continue
        }

        if (referencesEntryPath(node.test, entryPathBindings)) {
            return true
        }
    }

    return false
}

/**
 * @summary Whether a node sits inside a `try` block whose `catch` swallows the failure.
 *
 * The node must be in the try's BLOCK, not in its handler or finalizer — a call inside the catch is
 * not protected by that catch.
 *
 * @param {Object[]} ancestors Ancestor chain, nearest parent first.
 * @returns {Boolean}
 */
export function isGracefullyDegraded(ancestors) {
    for (let i = 0; i < ancestors.length; i++) {
        const node = ancestors[i];

        if (node.type !== 'TryStatement') {
            continue
        }

        // Identify which limb we came from by finding the previous ancestor in the chain.
        const cameFrom = i === 0 ? null : ancestors[i - 1];

        if (cameFrom && (cameFrom === node.handler || cameFrom === node.finalizer)) {
            continue
        }

        if (!handlerAborts(node.handler)) {
            return true
        }
    }

    return false
}

/**
 * @summary Static imports and required host capabilities for one module.
 *
 * Only STATIC imports are followed. A dynamic `import(expr)` with a non-literal specifier is an
 * unresolved edge and is reported as one — see `collectModuleFacts().unresolved`.
 *
 * @param {String} source Module text.
 * `importEdges` preserves the syntax kind and source coordinate for consumers that need to
 * reconcile package-boundary crossings. `imports` remains the compatibility projection consumed
 * by the closure and denial proof; both arrays are populated by one AST walk so they cannot drift.
 *
 * @returns {{imports: String[], importEdges: Object[], capabilities: Object[], unresolved: Object[], parsed: Boolean}}
 */
export function collectModuleFacts(source) {
    const
        ast          = parseModule(source),
        imports      = [],
        importEdges  = [],
        capabilities = [],
        unresolved   = [];

    if (!ast) {
        return {
            imports, importEdges, capabilities, unresolved: [{reason: 'unparseable'}],
            calls: [], members: [], bindings: {}, superBindings: [], parsed: false
        }
    }

    const addImport = (specifier, kind, node) => {
        imports.push(specifier);
        importEdges.push({
            kind,
            line: node.loc?.start?.line ?? null,
            specifier
        })
    };

    const
        hostBindings   = new Map(),
        importBindings = new Map(),
        superBindings  = new Set(),
        members        = new Set([MODULE_SCOPE]),
        memberParams   = new Map(),
        moduleConsts   = new Map(),
        localConsts    = new Map(),
        entryPaths     = new Set(),
        calls          = [],
        recordParams   = (name, fnNode) => {
            if (isFunctionNode(fnNode)) memberParams.set(name, memberParams.has(name) ? [] : paramNamesOf(fnNode))
        },
        extractHostRef   = expr => expr?.type === 'Identifier' ? hostBindings.get(expr.name) ?? null
            : expr?.type === 'MemberExpression' && !expr.computed && expr.object?.type === 'Identifier'
              && hostBindings.has(expr.object.name)
              ? {capability: hostBindings.get(expr.object.name).capability, method: expr.property?.name ?? null}
            : null,
        lookupScope      = member => name => {
            const locals = localConsts.get(member);

            return locals?.has(name) ? locals.get(name) : moduleConsts.get(name)
        },
        recordConstDecls = (decl, target, scope) => decl.declarations.forEach(entry => {
            if (entry.id?.type === 'Identifier') {
                target.set(entry.id.name, decl.kind === 'const' && !target.has(entry.id.name)
                    ? extractLeadingBinary(entry.init, scope) : null)
            }
        }),
        resolveCmdArg    = (argNode, member, ancestors) => {
            if (!argNode) return null;

            if (argNode.type === 'Identifier') {
                const {name} = argNode,
                      locals = localConsts.get(member);

                if (isShadowedByInnerParam(name, ancestors)) return null;
                if (locals?.has(name)) return locals.get(name);

                const paramIndex = (memberParams.get(member) ?? []).indexOf(name);

                return paramIndex !== -1 ? {paramIndex} : (moduleConsts.get(name) ?? null)
            }

            return extractLeadingBinary(argNode, lookupScope(member))
        };

    for (const stmt of ast.body) {
        const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;

        if (decl?.type === 'VariableDeclaration') recordConstDecls(decl, moduleConsts, moduleConsts)
    }

    walkWithAncestors(ast, (node, ancestors) => {
        if (node.type === 'ImportDeclaration') {
            const specifier = node.source.value;

            addImport(specifier, 'static-import', node);

            const normalized = normalizeSpecifier(specifier),
                  capability = Object.entries(HOST_CAPABILITY_SOURCES)
                      .find(([, sources]) => sources.includes(normalized))?.[0];

            node.specifiers.forEach(spec => importBindings.set(spec.local.name, {
                specifier,
                imported: spec.type === 'ImportDefaultSpecifier'   ? 'default'
                        : spec.type === 'ImportNamespaceSpecifier' ? '*'
                        : spec.imported?.name ?? spec.local.name
            }));

            if (capability) {
                node.specifiers.forEach(spec => hostBindings.set(spec.local.name, {
                    capability,
                    method: spec.type === 'ImportSpecifier' ? (spec.imported?.name ?? spec.local.name) : null
                }))
            }
            return
        }

        // `export {X as Y} from './p.mjs'` — a re-export binds a name to another module's value
        // without ever importing it locally, so it is invisible to the ImportDeclaration branch.
        if (node.type === 'ExportNamedDeclaration' && node.source?.value) {
            addImport(node.source.value, 'named-reexport', node);

            (node.specifiers ?? []).forEach(spec => importBindings.set(
                spec.exported?.name ?? spec.local?.name,
                {specifier: node.source.value, imported: spec.local?.name ?? 'default'}
            ));
            return
        }

        // `export * from './module.mjs'` is a real static reach edge. Keeping it out of the shared
        // parser made a barrel crossing invisible to both the capability closure and the extraction
        // consumer ledger even though every runtime follows it.
        if (node.type === 'ExportAllDeclaration' && node.source?.value) {
            addImport(node.source.value, 'export-all', node);
            return
        }

        // Declared members, so a caller in another module can be told "this target does not exist
        // here" — the difference between a resolved edge and an honest unresolved one.
        // A key is a MEMBER only when it holds a function. `{module: StateProvider}` is configuration,
        // and admitting it would let a foreign `X.module()` resolve to a config value.
        if (isMemberKeyNode(node)) {
            const name = node.key?.name ?? node.key?.value;

            if (name && (node.type === 'MethodDefinition' || isFunctionNode(node.value ?? {}))) {
                members.add(String(name));
                recordParams(String(name), node.value)
            }
        }

        if (node.type === 'FunctionDeclaration' && node.id?.name) {
            members.add(node.id.name);
            recordParams(node.id.name, node)
        }

        if (node.type === 'VariableDeclaration') {
            const owner = owningMember(ancestors);

            if (owner !== MODULE_SCOPE) {
                const locals = localConsts.get(owner) ?? localConsts.set(owner, new Map()).get(owner);

                recordConstDecls(node, locals, lookupScope(owner))
            }
        }

        // `class Service extends Base` — the inherited half of the member map. Without this, a
        // `this.someInheritedMethod()` call resolves to nothing in the subclass and the walk stops at a
        // member that is defined one file up. A subclass never mentions what it inherits, so a
        // member-existence test that reads only the subclass is unsound by construction here.
        if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
            if (node.superClass?.type === 'Identifier') {
                superBindings.add(node.superClass.name)
            }
        }

        if (node.type === 'ImportExpression') {
            if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
                addImport(node.source.value, 'literal-dynamic-import', node)
            } else {
                unresolved.push({
                    reason: 'dynamic-import',
                    // The owning member discriminates two dynamic imports in one module without
                    // reintroducing the line number. Keying identity on `module::reason` alone let
                    // one site be swapped for another inside the same file with the ledger none the
                    // wiser — the substitution the ledger exists to catch, scoped down one level.
                    member: owningMember(ancestors),
                    line  : node.loc?.start?.line ?? null
                })
            }
            return
        }

        // Track capability derivation through aliasing and single-argument wrappers (`promisify`).
        if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
            const
                {init} = node,
                alias  = init.type === 'Identifier' ? init.name
                       : init.type === 'CallExpression' && init.arguments?.length === 1
                         && init.arguments[0].type === 'Identifier' ? init.arguments[0].name
                       : null,
                hostRef = extractHostRef(init)
                        ?? (init.type === 'CallExpression' && init.arguments?.length === 1
                            ? extractHostRef(init.arguments[0]) : null);

            if (hostRef) {
                hostBindings.set(node.id.name, hostRef)
            }

            if (init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression') {
                members.add(node.id.name);
                recordParams(node.id.name, init)
            }

            if (referencesEntryPath(init, entryPaths)) {
                entryPaths.add(node.id.name)
            }

            const wrapped = init.type === 'CallExpression'
                ? (init.arguments ?? []).filter(arg => arg.type === 'Identifier' && importBindings.has(arg.name))
                : [];

            if (alias && importBindings.has(alias)) {
                importBindings.set(node.id.name, importBindings.get(alias))
            } else if (wrapped.length === 1) {
                importBindings.set(node.id.name, importBindings.get(wrapped[0].name))
            } else if (init.type === 'NewExpression' && init.callee?.type === 'Identifier'
                && importBindings.has(init.callee.name)) {
                importBindings.set(node.id.name, importBindings.get(init.callee.name))
            }
            return
        }

        if (node.type !== 'CallExpression') {
            return
        }

        const
            {callee} = node,
            args     = node.arguments ?? [],
            isMember = callee.type === 'MemberExpression' && !callee.computed,
            root     = callee.type === 'Identifier' ? callee.name
                     : isMember && callee.object?.type === 'Identifier' ? callee.object.name
                     : null,
            member   = owningMember(ancestors),
            guarded  = isEntrypointGuarded(ancestors, entryPaths),
            spreadAt = args.findIndex(arg => arg.type === 'SpreadElement');

        calls.push({
            member,
            binding          : root,
            targetMember     : isMember ? (callee.property?.name ?? null) : null,
            viaSelf          : isMember && (callee.object?.type === 'ThisExpression' || callee.object?.type === 'Super'),
            argRefs          : args.filter(arg => arg.type === 'Identifier').map(arg => arg.name),
            argBinaries      : (spreadAt === -1 ? args : args.slice(0, spreadAt)).map(arg => resolveCmdArg(arg, member, ancestors)),
            computed         : callee.type === 'MemberExpression' && callee.computed === true,
            entrypointGuarded: guarded,
            line             : node.loc?.start?.line ?? null
        });

        const hostBinding = root ? hostBindings.get(root) : null;

        if (hostBinding) {
            const {capability} = hostBinding;
            let   binary       = null,
                  paramIndex   = null;

            if (capability === HOST_CAPABILITY.shell) {
                const method   = hostBinding.method ?? (isMember ? callee.property?.name ?? null : null),
                      forkProp = method === 'fork'
                          ? args.slice(1).find(arg => arg.type === 'ObjectExpression')?.properties?.find(p =>
                              p.type === 'Property' && !p.computed && (p.key?.name === 'execPath' || p.key?.value === 'execPath'))
                          : null,
                      resolved = method === 'fork'
                          ? (forkProp ? resolveCmdArg(forkProp.value, member, ancestors) : 'node')
                          : resolveCmdArg(args[0], member, ancestors);

                if (typeof resolved === 'string') {
                    if (CONTAINER_BINARIES.has(resolved)) return;
                    binary = resolved
                } else if (resolved && typeof resolved.paramIndex === 'number') {
                    paramIndex = resolved.paramIndex
                }
            }

            const deferred = isDeferredCallSite(ancestors),
                  degraded = isGracefullyDegraded(ancestors);

            capabilities.push({
                capability,
                binary,
                paramIndex,
                deferred,
                entrypointGuarded: guarded,
                member,
                degradedInPlace  : degraded,
                required         : !deferred && !degraded,
                line             : node.loc?.start?.line ?? null
            })
        }
    });

    return {
        imports,
        importEdges,
        capabilities,
        unresolved,
        calls,
        members      : [...members],
        bindings     : Object.fromEntries(importBindings),
        superBindings: [...superBindings],
        parsed       : true
    }
}

/**
 * @summary Resolves a relative specifier to a file on disk, or `null` when nothing matches.
 * @param {String} specifier Relative import specifier.
 * @param {String} fromFile Absolute path of the importing module.
 * @returns {String|null}
 */
export function resolveRelative(specifier, fromFile) {
    const base = path.resolve(path.dirname(fromFile), specifier);

    if (fs.existsSync(base) && fs.statSync(base).isFile()) {
        return base
    }

    for (const ext of SOURCE_EXTS) {
        const candidate = base + ext;

        if (fs.existsSync(candidate)) {
            return candidate
        }
    }

    for (const ext of SOURCE_EXTS) {
        const candidate = path.join(base, `index${ext}`);

        if (fs.existsSync(candidate)) {
            return candidate
        }
    }

    return null
}

/**
 * @summary Resolves the import edges whose implementation belongs to this two-repository product.
 *
 * Arbitrary bare packages remain leaves: their internals are not part of Brain plane analysis.
 * `neo.mjs/src/**` is different. It is the pinned first-party Engine dependency whose Base classes
 * define inherited lifecycle members such as `ready()`. Treating that boundary as opaque turns
 * otherwise-static calls into unresolved dispatches the moment a consumer stops using a root-level
 * projection symlink.
 *
 * @param {String} specifier Module specifier.
 * @param {String} fromFile Absolute path of the importing module.
 * @returns {String|null}
 */
export function resolveModuleSpecifier(specifier, fromFile) {
    if (specifier.startsWith('.')) {
        return resolveRelative(specifier, fromFile)
    }

    if (!specifier.startsWith(FIRST_PARTY_SOURCE_PREFIX)) {
        return null
    }

    try {
        return createRequire(fromFile).resolve(specifier)
    } catch {
        return null
    }
}

/**
 * @summary Whether the closure owns the implementation behind one static module specifier.
 * @param {String} specifier Module specifier.
 * @returns {Boolean}
 */
function isFollowableSpecifier(specifier) {
    return specifier.startsWith('.') || specifier.startsWith(FIRST_PARTY_SOURCE_PREFIX)
}

/**
 * @summary Depth guard for the `extends` walk. Deeper than any hierarchy in this tree, and finite so a
 * cyclic `extends` — which cannot execute, but can be written — cannot hang the lint.
 * @type {Number}
 */
const MAX_SUPERCLASS_DEPTH = 12,
      /** Bound on a reconstructed call chain, so a corrupted parent map cannot spin a build. */
      MAX_CHAIN_LENGTH     = 64;

/**
 * @summary Walks an entrypoint's static import graph (Pass 1: reach), then its member-level
 * invocation graph (Pass 2: invoke), collecting required host capabilities and unresolved edges.
 *
 * Seeded by every reached module's top level plus the entrypoint's own members, propagation follows
 * named calls (and parameter-fed command binaries across proven call edges). Unfollowable dispatches
 * become `unresolved-dispatch` only when an unattributed capability remains behind that edge.
 *
 * @param {Object} options
 * @param {String} options.entrypoint Absolute path.
 * @param {Function} [options.readFile] `(absPath) => String|null`.
 * @param {Function} [options.resolve] `(specifier, fromFile) => String|null`.
 * @returns {{reached: String[], required: Object[], used: Object[], unresolved: Object[], invoked: String[]}}
 */
export function walkCapabilityClosure({
    entrypoint,
    readFile = absPath => (fs.existsSync(absPath) ? fs.readFileSync(absPath, 'utf8') : null),
    resolve  = resolveModuleSpecifier
}) {
    const
        seen       = new Set(),
        factsBy    = new Map(),
        importsBy  = new Map(),
        queue      = [entrypoint],
        required   = [],
        used       = [],
        unresolved = [];

    // ---- Pass 1: reach ----
    while (queue.length > 0) {
        const current = queue.shift();

        if (seen.has(current)) {
            continue
        }

        seen.add(current);

        const source = readFile(current);

        if (source === null) {
            unresolved.push({module: current, reason: 'unreadable'});
            continue
        }

        const facts = collectModuleFacts(source);

        factsBy.set(current, facts);
        facts.unresolved.forEach(edge => unresolved.push({module: current, ...edge}));

        const targets = new Set();

        facts.imports.forEach(specifier => {
            if (!isFollowableSpecifier(specifier)) {
                // An unrelated bare package is a leaf: its graph is not ours to police, and the
                // capability taxonomy already names the ones that matter.
                return
            }

            const target = resolve(specifier, current);

            if (target) {
                targets.add(target);
                queue.push(target)
            } else {
                unresolved.push({module: current, specifier, reason: 'unresolved-specifier'})
            }
        });

        importsBy.set(current, targets);
    }

    // ---- Pass 2: invoke ----
    const
        invoked      = new Map(),
        callEdgesTo  = new Map(),
        memberQueue  = [],
        dispatchGaps = [],

        /**
         * Follows a local binding to the module that DEFINES its value, hopping through re-export
         * barrels. `ai/services.mjs` is 225 lines of exactly that, and stopping at the barrel reports
         * a gap whose only cause is an indirection the code is explicit about.
         */
        resolveOrigin = (fromModule, binding, depth = 0) => {
            const record = factsBy.get(fromModule)?.bindings?.[binding];

            if (!record || depth > MAX_SUPERCLASS_DEPTH || !isFollowableSpecifier(record.specifier)) {
                return null
            }

            const target      = resolve(record.specifier, fromModule),
                  targetFacts = target ? factsBy.get(target) : null;

            if (!targetFacts) {
                return null
            }

            const {imported} = record;

            if (imported !== 'default' && imported !== '*' && targetFacts.bindings?.[imported]) {
                const onward = resolveOrigin(target, imported, depth + 1);

                if (onward) {
                    return onward
                }
            }

            return {module: target, exported: imported}
        },

        /**
         * Locates a member on a module, walking `extends` chains. A subclass never mentions the
         * members it inherits, so stopping at the subclass would report a gap where the code is
         * perfectly static — the same blind spot a single-file grep has.
         */
        findMember = (module, wanted, depth = 0) => {
            const facts = factsBy.get(module);

            if (!facts || depth > MAX_SUPERCLASS_DEPTH) {
                return null
            }

            if (facts.members.includes(wanted)) {
                return {module, member: wanted}
            }

            for (const superBinding of facts.superBindings) {
                const origin = resolveOrigin(module, superBinding);

                if (origin) {
                    const inherited = findMember(origin.module, wanted, depth + 1);

                    if (inherited) {
                        return inherited
                    }
                }
            }

            return null
        },

        /** Resolves a call on a local binding to the `(module, member)` it lands on. */
        resolveTarget = (fromModule, binding, wantedMember) => {
            const origin = resolveOrigin(fromModule, binding);

            if (!origin) {
                return null
            }

            // `Svc.run()` lands on `run`; a bare `helper()` lands on whatever name was imported.
            const wanted = wantedMember
                ?? (origin.exported === 'default' || origin.exported === '*' ? 'default' : origin.exported);

            return findMember(origin.module, wanted)
        },

        // Whether a host capability exists anywhere behind a module — memoised, cycle-safe.
        capabilityCache = new Map(),

        reachesCapability = (module, stack = new Set()) => {
            if (capabilityCache.has(module)) {
                return capabilityCache.get(module)
            }

            if (stack.has(module)) {
                // Mid-cycle: contribute nothing rather than answering. The outer frame decides.
                return false
            }

            stack.add(module);

            const answer = (factsBy.get(module)?.capabilities.length ?? 0) > 0
                || [...(importsBy.get(module) ?? [])].some(target => reachesCapability(target, stack));

            stack.delete(module);
            capabilityCache.set(module, answer);

            return answer
        },

        enqueue = (module, member, from = null) => {
            const key = `${module}::${member}`;

            if (!invoked.has(key)) {
                invoked.set(key, from);
                memberQueue.push({module, member, key})
            }
        },

        recordEdge = (tMod, tMem, fromMod, fromMem, argBinaries = null, opaque = false) => {
            const targetKey = `${tMod}::${tMem}`;

            (callEdgesTo.get(targetKey) ?? callEdgesTo.set(targetKey, []).get(targetKey))
                .push({fromModule: fromMod, fromMember: fromMem, argBinaries, opaque});
            enqueue(tMod, tMem, `${fromMod}::${fromMem}`)
        },

        collectParamBinaries = (module, member, paramIndex, visited = new Set()) => {
            const visitKey = `${module}::${member}::${paramIndex}`;

            if (visited.has(visitKey)) return {binaries: new Set(), unresolved: false};

            const edges = callEdgesTo.get(`${module}::${member}`) ?? [];

            if (edges.length === 0) return {binaries: new Set(), unresolved: true};

            visited.add(visitKey);

            const binaries     = new Set();
            let   paramUnknown = false;

            for (const edge of edges) {
                const arg = !edge.opaque && edge.argBinaries && paramIndex < edge.argBinaries.length
                    ? edge.argBinaries[paramIndex] : null;

                if (typeof arg === 'string') {
                    binaries.add(arg)
                } else if (arg && typeof arg.paramIndex === 'number') {
                    const sub = collectParamBinaries(edge.fromModule, edge.fromMember, arg.paramIndex, visited);

                    sub.binaries.forEach(bin => binaries.add(bin));
                    paramUnknown ||= sub.unresolved
                } else {
                    paramUnknown = true
                }
            }

            visited.delete(visitKey);

            return {binaries, unresolved: paramUnknown}
        };

    // Seeds. Importing a module executes its top level and nothing else; running the entrypoint is
    // what every member it declares is for.
    seen.forEach(module => enqueue(module, MODULE_SCOPE));
    (factsBy.get(entrypoint)?.members ?? []).forEach(member => enqueue(entrypoint, member));

    while (memberQueue.length > 0) {
        const {module, member} = memberQueue.shift(),
              facts            = factsBy.get(module);

        if (!facts) {
            continue
        }

        facts.calls.filter(call => call.member === member
            // Behind the import-safe guard, and this module is not the script — so it does not run.
            && !(call.entrypointGuarded && module !== entrypoint)).forEach(call => {
            (call.argRefs ?? []).forEach(name => {
                if (facts.members.includes(name)) {
                    recordEdge(module, name, module, member, null, true);
                    return
                }

                const passed = resolveTarget(module, name, null);

                if (passed) {
                    recordEdge(passed.module, passed.member, module, member, null, true)
                }
            });

            if (call.viaSelf) {
                if (call.targetMember && facts.members.includes(call.targetMember)) {
                    recordEdge(module, call.targetMember, module, member, call.argBinaries);
                    return
                }

                for (const superBinding of facts.superBindings) {
                    const inherited = resolveTarget(module, superBinding, call.targetMember);

                    if (inherited) {
                        recordEdge(inherited.module, inherited.member, module, member, call.argBinaries);
                        return
                    }
                }

                dispatchGaps.push({module, member, call, reason: 'self-member-not-found', behind: module});
                return
            }

            if (call.computed) {
                dispatchGaps.push({module, member, call, reason: 'computed-callee', behind: module});
                return
            }

            if (!call.binding) {
                return
            }

            if (!call.targetMember && facts.members.includes(call.binding)) {
                recordEdge(module, call.binding, module, member, call.argBinaries);
                return
            }

            const record = facts.bindings?.[call.binding];

            if (!record || !isFollowableSpecifier(record.specifier)) {
                return
            }

            const target = resolveTarget(module, call.binding, call.targetMember);

            if (target) {
                recordEdge(target.module, target.member, module, member, call.argBinaries)
            } else {
                dispatchGaps.push({
                    module, member, call,
                    reason: 'member-not-found',
                    behind: resolveOrigin(module, call.binding)?.module ?? resolve(record.specifier, module)
                })
            }
        })
    }

    // ---- Classify every capability site against what was proven to run ----
    factsBy.forEach((facts, module) => {
        facts.capabilities.forEach(entry => {
            const dormant = entry.entrypointGuarded && module !== entrypoint,
                  runs    = !dormant && (entry.required
                      || (!entry.degradedInPlace && invoked.has(`${module}::${entry.member}`)));

            if (runs && entry.capability === HOST_CAPABILITY.shell && entry.paramIndex != null) {
                const {binaries, unresolved: paramUnknown} = collectParamBinaries(module, entry.member, entry.paramIndex);

                if (!paramUnknown && binaries.size > 0 && [...binaries].every(bin => CONTAINER_BINARIES.has(bin))) {
                    return
                }
            }

            (runs ? required : used).push({module, ...entry})
        })
    });

    // Report an unfollowable dispatch only when an unattributed capability remains behind that edge.
    if (used.some(entry => !entry.degradedInPlace)) {
        dispatchGaps
            .filter(gap => gap.behind && reachesCapability(gap.behind))
            .forEach(gap => unresolved.push({
                module: gap.module,
                reason: 'unresolved-dispatch',
                member: gap.member,
                callee: [gap.call.binding, gap.call.targetMember].filter(Boolean).join('.') || null,
                line  : gap.call.line
            }))
    }

    return {reached: [...seen], required, used, unresolved, invoked: [...invoked.keys()], invokedBy: invoked}
}

/**
 * @summary Reconstructs the call chain that proved a `(module, member)` node runs, entrypoint first.
 *
 * A conflict finding without this says "something here needs a shell" and leaves the reader to find
 * the three calls that get there. With it, the finding names them. Cycles cannot occur — a node is
 * recorded once, on the edge that first proved it — but the walk is bounded anyway so a corrupted map
 * cannot hang a build.
 *
 * @param {Map} invokedBy `walkCapabilityClosure().invokedBy`.
 * @param {String} key `${module}::${member}`.
 * @returns {String[]} keys, root first.
 */
export function invocationChain(invokedBy, key) {
    const chain = [];

    let current = key;

    while (current && chain.length <= MAX_CHAIN_LENGTH) {
        chain.unshift(current);
        current = invokedBy.get(current) ?? null
    }

    return chain
}

/**
 * @summary Finding kinds this resolver emits. Every one names a real disagreement or a real gap.
 * @type {Object}
 */
export const FINDING = Object.freeze({
    authorityConflictInPlane: 'authority-conflict-in-plane',
    unresolvedEdge          : 'unresolved-edge'
});

/**
 * @summary Resolves one entrypoint's plane from its closure, with `TASK_AUTHORITY_BY_NAME` as the
 * authority for mapped tasks.
 *
 * Per ADR-0014 [not-ticket-ref: authority] (2026-12-25 amendment, Route 3), authority conviction is
 * deliberately asymmetric:
 * - `authority-conflict-in-plane` — the authority declares a non-host class (`container-plane` /
 *   `shared-primitive`), and the closure requires a host capability (`host-shell` actuator or
 *   `docker-socket`). Fails the build.
 * - `host-edge` declarations are NOT independently inferred or policed from static imports:
 *   e.g. `neuralLinkBridge` is `host-edge` by network-locality authority (binds host loopback
 *   `127.0.0.1:8081` per ADR-0019 [not-ticket-ref: authority] §10.7), which static subprocess/socket
 *   closure cannot verify.
 *
 * An unresolved edge NEVER downgrades to a plane. It is reported and the plane is `null`.
 *
 * @param {Object} options
 * @param {Object} options.closure Result of `walkCapabilityClosure`.
 * @param {String|null} [options.authorityClass] `ORCHESTRATOR_AUTHORITY_CLASS` value for a mapped task.
 * @param {String|null} [options.taskName] Task name, for finding messages.
 * @param {String} [options.entrypoint] Path, for finding messages.
 * @returns {{plane: String|null, basis: String, findings: Object[]}}
 */
export function resolveEntrypointPlane({closure, authorityClass = null, taskName = null, entrypoint = ''}) {
    const
        findings      = [],
        closureIsHost = closure.required.length > 0,
        hostEvidence  = closure.required.map(entry => `${entry.module}:${entry.line}`);

    closure.unresolved.forEach(edge => {
        findings.push({
            kind     : FINDING.unresolvedEdge,
            entrypoint,
            module   : edge.module ?? null,
            reason   : edge.reason,
            specifier: edge.specifier ?? null,
            member   : edge.member ?? null,
            callee   : edge.callee ?? null,
            line     : edge.line ?? null,
            message  : `unresolved edge (${edge.reason}) — the plane cannot be derived through it`
        })
    });

    const closureIsSound = closureIsHost || findings.length === 0;

    if (authorityClass) {
        if (authorityClass !== 'host-edge' && closureIsHost) {
            findings.push({
                kind    : FINDING.authorityConflictInPlane,
                entrypoint,
                taskName,
                authorityClass,
                evidence: hostEvidence,
                message : `authority declares '${authorityClass}' but the closure requires a host capability`
            })
        }

        return {plane: authorityClass, basis: 'authority', findings}
    }

    return {
        plane: closureIsSound ? (closureIsHost ? 'host-edge' : 'container-plane') : null,
        basis: closureIsSound ? 'closure' : 'unresolved',
        findings
    }
}
