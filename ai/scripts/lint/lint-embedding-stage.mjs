#!/usr/bin/env node
/**
 * @module ai/scripts/lint/lint-embedding-stage
 * @summary AST lint enforcing that every production embedding call names a closed, non-`'unknown'`
 * `operationStage` from `PROVIDER_ACTIVITY_STAGES` — directly on `embedText`/`embedTexts`, on
 * `buildEmbeddingProbeBlock`, or via an enclosing `runWithProviderActivityContext` around implicit
 * Chroma auto-embed operations.
 *
 * Fails closed on unparseable `.mjs` files so a syntax error cannot silently bypass attribution.
 */
import fs                               from 'node:fs';
import path                             from 'node:path';
import {fileURLToPath}                  from 'node:url';
import {isEntryModule}                  from '../../services/shared/isEntryModule.mjs';
import {PROVIDER_ACTIVITY_STAGES}       from '../../services/shared/providerActivityLedger.mjs';
import {parseModule, walkWithAncestors} from './scriptPlaneClosure.mjs';

const
    __filename  = fileURLToPath(import.meta.url),
    __dirname   = path.dirname(__filename),
    ROOT_DIR    = path.resolve(__dirname, '../../../'),
    SCAN_ROOTS  = Object.freeze(['ai', 'src']),
    SKIP_DIRS   = new Set(['node_modules', 'dist', '.git', 'test', 'tests', 'coverage']),
    CHROMA_METH = new Set(['add', 'embed', 'query', 'upsert']),
    EMBED_CALLS = new Set(['embedText', 'embedTexts']),
    PROBE_CALLS = new Set(['buildEmbeddingProbeBlock', 'runAttributedEmbeddingProbe']);

/**
 * @summary Production scan roots watched by CI workflow parity checks.
 * @type {ReadonlyArray<String>}
 */
export const SCAN_SURFACE = Object.freeze(SCAN_ROOTS.map(root => `${root}/**/*.mjs`));

/**
 * @summary Closed set of allowed non-`'unknown'` embedding operation stages.
 * @type {ReadonlyArray<String>}
 */
export const ALLOWED_OPERATION_STAGES = Object.freeze(
    PROVIDER_ACTIVITY_STAGES.filter(stage => stage !== 'unknown')
);

const
    ALLOWED_STAGE_SET = new Set(ALLOWED_OPERATION_STAGES),

    /**
     * Internal embedding dispatch boundaries whose callers are enforced by the sibling rules:
     * - `TextEmbeddingService.mjs`: defines `embedText`/`embedTexts`.
     * - `embeddingProbe.mjs`: forwards caller `operationStage` validated at `buildEmbeddingProbeBlock` call sites.
     * - `chromaClientPrimitives.mjs`: reads `AsyncLocalStorage` populated by `runWithProviderActivityContext`.
     */
    INTERNAL_EMBED_DISPATCH_FILES = new Set([
        'ai/services/memory-core/TextEmbeddingService.mjs',
        'ai/services/shared/embeddingProbe.mjs',
        'ai/services/shared/vector/chromaClientPrimitives.mjs'
    ]),

    /** Thin transparent Chroma proxy whose callers own attribution via `runWithProviderActivityContext`. */
    INTERNAL_CHROMA_PROXY_FILES = new Set([
        'ai/services/memory-core/managers/CollectionProxy.mjs'
    ]),

    /** Defines `runWithProviderActivityContext`. */
    INTERNAL_ACTIVITY_CONTEXT_FILES = new Set([
        'ai/services/shared/providerActivityLedger.mjs'
    ]);

/**
 * @summary Extracts the called identifier or non-computed member property name from a callee node.
 * @param {Object|null} callee ESTree callee node.
 * @returns {String|null}
 */
function calleeName(callee) {
    if (!callee) return null;
    if (callee.type === 'Identifier') return callee.name;
    if (callee.type === 'MemberExpression' && !callee.computed && callee.property?.type === 'Identifier') {
        return callee.property.name
    }
    return null
}

/**
 * @summary Returns a non-computed own property node from an `ObjectExpression`, or `null`.
 * @param {Object|null} objNode ESTree expression.
 * @param {String} keyName Property name to locate.
 * @returns {Object|null}
 */
function objectProperty(objNode, keyName) {
    if (objNode?.type !== 'ObjectExpression') return null;

    for (const prop of objNode.properties) {
        if (prop.type !== 'Property' || prop.computed) continue;
        const name = prop.key?.type === 'Identifier' ? prop.key.name
                   : prop.key?.type === 'Literal' ? String(prop.key.value)
                   : null;

        if (name === keyName) return prop
    }

    return null
}

/**
 * @summary Extracts a static string value from a `Literal` or interpolation-free `TemplateLiteral`.
 * @param {Object|null} node ESTree expression.
 * @returns {String|null}
 */
function staticStringValue(node) {
    if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
    if (node?.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
        return node.quasis[0].value.cooked ?? null
    }
    return null
}

/**
 * @summary Validates that an options object literal declares an allowlisted non-`'unknown'` `operationStage`.
 * @param {Object|null} objNode Options argument AST node.
 * @param {String} label Human-readable call label for diagnostics.
 * @returns {String|null} Failure reason, or `null` when valid.
 */
function validateOperationStageOption(objNode, label) {
    if (!objNode) {
        return `${label} omits options; pass an object literal with an allowlisted operationStage.`
    }
    if (objNode.type !== 'ObjectExpression') {
        return `${label} options must be an object literal declaring an allowlisted operationStage.`
    }

    const stageProp = objectProperty(objNode, 'operationStage');

    if (!stageProp) {
        return `${label} omits operationStage.`
    }

    const stage = staticStringValue(stageProp.value);

    if (stage === null) {
        return `${label} operationStage must be a static string literal from PROVIDER_ACTIVITY_STAGES.`
    }
    if (stage === 'unknown') {
        return `${label} refuses operationStage 'unknown'.`
    }
    if (!ALLOWED_STAGE_SET.has(stage)) {
        return `${label} uses unallowlisted operationStage '${stage}'.`
    }

    return null
}

/**
 * @summary Collects non-computed property names declared on an `ObjectExpression`.
 * @param {Object|null} objNode ESTree expression.
 * @returns {Set<String>}
 */
function objectKeySet(objNode) {
    const keys = new Set();

    if (objNode?.type !== 'ObjectExpression') return keys;

    for (const prop of objNode.properties) {
        if (prop.type !== 'Property' || prop.computed) continue;
        const name = prop.key?.type === 'Identifier' ? prop.key.name
                   : prop.key?.type === 'Literal' ? String(prop.key.value)
                   : null;

        if (name) keys.add(name)
    }

    return keys
}

/**
 * @summary Finds the nearest enclosing function or program scope node from an ancestor chain.
 * @param {Object[]} ancestors Nearest-parent-first ancestor chain.
 * @returns {Object|null}
 */
function enclosingScopeNode(ancestors) {
    for (const node of ancestors) {
        if (node.type === 'FunctionDeclaration'
            || node.type === 'FunctionExpression'
            || node.type === 'ArrowFunctionExpression'
            || node.type === 'Program') {
            return node
        }
    }
    return null
}

/**
 * @summary Checks whether an `embedText`/`embedTexts` call forwards the 3rd options parameter inside
 * a `buildEmbeddingProbeBlock` or `runAttributedEmbeddingProbe` `embedText` callback.
 * @param {Object} callNode ESTree CallExpression.
 * @param {Object[]} ancestors Nearest-parent-first ancestor chain.
 * @returns {Boolean}
 */
function isValidProbeEmbedForwarder(callNode, ancestors) {
    let cbIdx = -1;

    for (let i = 0; i < ancestors.length; i++) {
        const node = ancestors[i];
        if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
            cbIdx = i;
            break
        }
    }

    if (cbIdx === -1) return false;

    const cbFn      = ancestors[cbIdx],
          optsParam = cbFn.params?.[2];

    // Reject destructured 3rd params (e.g. `{signal, operationLabel}`) that silently strip `operationStage`.
    if (optsParam?.type !== 'Identifier') return false;

    const thirdArg = callNode.arguments?.[2],
          forwards = (thirdArg?.type === 'Identifier' && thirdArg.name === optsParam.name)
              || (thirdArg?.type === 'ObjectExpression'
                  && thirdArg.properties.some(prop => prop.type === 'SpreadElement'
                      && prop.argument?.type === 'Identifier'
                      && prop.argument.name === optsParam.name)
                  && !objectProperty(thirdArg, 'operationStage'));

    if (!forwards) return false;

    // Confirm the callback is passed as the `embedText` property of a probe helper call.
    for (let i = cbIdx + 1; i < ancestors.length; i++) {
        const node = ancestors[i];
        if (node.type === 'Property' && !node.computed
            && (node.key?.name === 'embedText' || node.key?.value === 'embedText')) {
            const objAncestor  = ancestors[i + 1],
                  callAncestor = ancestors[i + 2];

            if (objAncestor?.type === 'ObjectExpression'
                && callAncestor?.type === 'CallExpression'
                && callAncestor.arguments?.[0] === objAncestor
                && PROBE_CALLS.has(calleeName(callAncestor.callee))) {
                return true
            }
        }
    }

    return false
}

/**
 * @summary Resolves the static keys of a Chroma payload argument, following same-scope `const`/`let`
 * object initializers, member assignments, and `toChromaRecordSets` loops that strip `.embedding`.
 * @param {Object|null} argNode First argument to `.query`/`.add`/`.upsert`.
 * @param {Object[]} ancestors Nearest-parent-first ancestor chain.
 * @returns {{keys: Set<String>, stripsEmbedding: Boolean}}
 */
function inspectChromaPayloadArg(argNode, ancestors) {
    if (argNode?.type === 'ObjectExpression') {
        return {keys: objectKeySet(argNode), stripsEmbedding: false}
    }

    if (argNode?.type !== 'Identifier') {
        return {keys: new Set(), stripsEmbedding: false}
    }

    const scope = enclosingScopeNode(ancestors);

    if (!scope) return {keys: new Set(), stripsEmbedding: false};

    const keys           = new Set();
    let   fromRecordSets = false,
          deletesEmbedKey = false;

    walkWithAncestors(scope, node => {
        if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.id.name === argNode.name) {
            if (node.init?.type === 'ObjectExpression') {
                objectKeySet(node.init).forEach(key => keys.add(key))
            }
        }

        if (node.type === 'AssignmentExpression'
            && node.left?.type === 'MemberExpression'
            && !node.left.computed
            && node.left.object?.type === 'Identifier'
            && node.left.object.name === argNode.name
            && node.left.property?.type === 'Identifier') {
            keys.add(node.left.property.name)
        }

        if (node.type === 'ForOfStatement'
            && node.right?.type === 'CallExpression'
            && calleeName(node.right.callee) === 'toChromaRecordSets') {
            const decl = node.left?.type === 'VariableDeclaration' ? node.left.declarations?.[0]?.id : node.left;

            if (decl?.type === 'Identifier' && decl.name === argNode.name) {
                fromRecordSets = true
            }
        }

        if (node.type === 'UnaryExpression'
            && node.operator === 'delete'
            && node.argument?.type === 'MemberExpression'
            && !node.argument.computed
            && node.argument.property?.type === 'Identifier'
            && node.argument.property.name === 'embedding') {
            deletesEmbedKey = true
        }
    });

    return {keys, stripsEmbedding: fromRecordSets && deletesEmbedKey}
}

/**
 * @summary Reports whether a receiver expression names a Chroma collection rather than a provider or KB vector service.
 * @param {Object|null} objectNode Receiver AST node of `.embed(...)`.
 * @returns {Boolean}
 */
function isCollectionReceiver(objectNode) {
    const name = objectNode?.type === 'Identifier' ? objectNode.name
               : objectNode?.type === 'MemberExpression' && !objectNode.computed && objectNode.property?.type === 'Identifier'
                 ? objectNode.property.name
               : null;

    return typeof name === 'string' && /(?:collection|coll)$/i.test(name)
}

/**
 * @summary Reports whether a call executes inside the task callback (`args[1]`) of an enclosing
 * `runWithProviderActivityContext` carrying an allowlisted non-`'unknown'` `operationStage`.
 * @param {Object[]} ancestors Nearest-parent-first ancestor chain.
 * @returns {Boolean}
 */
function hasValidEnclosingActivityContext(ancestors) {
    for (let i = 0; i < ancestors.length; i++) {
        const node = ancestors[i];

        if (node.type !== 'CallExpression' || calleeName(node.callee) !== 'runWithProviderActivityContext') {
            continue
        }

        const cameFrom = i === 0 ? null : ancestors[i - 1];

        if (!cameFrom || cameFrom !== node.arguments?.[1]) {
            continue
        }

        if (validateOperationStageOption(node.arguments?.[0], 'runWithProviderActivityContext') === null) {
            return true
        }
    }

    return false
}

/**
 * @summary Analyzes one ES module's source for embedding-stage attribution violations.
 * @param {String} source Module source code.
 * @param {String} relPath Repo-relative POSIX file path.
 * @returns {Array<{file: String, line: Number, rule: String, reason: String}>}
 */
export function analyzeSource(source, relPath) {
    const normalizedPath = String(relPath || '').replace(/\\/g, '/'),
          ast            = parseModule(source);

    if (!ast) {
        return [{
            file  : normalizedPath,
            line  : 1,
            rule  : 'unparseable-module',
            reason: 'Module could not be parsed by Acorn (fail-closed).'
        }]
    }

    const violations = [];

    walkWithAncestors(ast, (node, ancestors) => {
        if (node.type !== 'CallExpression') return;

        const name = calleeName(node.callee),
              line = node.loc?.start?.line ?? 1;

        if (!name) return;

        // Rule A: explicit embedText / embedTexts calls.
        if (EMBED_CALLS.has(name) && !INTERNAL_EMBED_DISPATCH_FILES.has(normalizedPath)) {
            if (!isValidProbeEmbedForwarder(node, ancestors)) {
                const reason = validateOperationStageOption(node.arguments?.[2], `${name}()`);

                if (reason) {
                    violations.push({file: normalizedPath, line, rule: 'explicit-embed-stage', reason})
                }
            }
            return
        }

        // Rule B: probe helper call sites must declare an allowlisted stage.
        if (PROBE_CALLS.has(name) && normalizedPath !== 'ai/services/shared/embeddingProbe.mjs') {
            if (name === 'buildEmbeddingProbeBlock') {
                const reason = validateOperationStageOption(node.arguments?.[0], 'buildEmbeddingProbeBlock()');

                if (reason) {
                    violations.push({file: normalizedPath, line, rule: 'probe-operation-stage', reason})
                }
            } else if (objectProperty(node.arguments?.[0], 'operationStage')) {
                const reason = validateOperationStageOption(node.arguments?.[0], 'runAttributedEmbeddingProbe()');

                if (reason) {
                    violations.push({file: normalizedPath, line, rule: 'probe-operation-stage', reason})
                }
            }
            return
        }

        // Rule D: every runWithProviderActivityContext call must declare an allowlisted non-'unknown' stage.
        if (name === 'runWithProviderActivityContext' && !INTERNAL_ACTIVITY_CONTEXT_FILES.has(normalizedPath)) {
            const reason = validateOperationStageOption(node.arguments?.[0], 'runWithProviderActivityContext()');

            if (reason) {
                violations.push({file: normalizedPath, line, rule: 'activity-context-stage', reason})
            }
            return
        }

        // Rule C: implicit Chroma collection auto-embed calls must sit inside a valid activity context.
        if (CHROMA_METH.has(name)
            && node.callee.type === 'MemberExpression'
            && !node.callee.computed
            && !INTERNAL_CHROMA_PROXY_FILES.has(normalizedPath)) {
            let triggersImplicitEmbed = false,
                describeKind          = '';

            if (name === 'embed') {
                if (isCollectionReceiver(node.callee.object)) {
                    triggersImplicitEmbed = true;
                    describeKind          = 'collection.embed()';
                }
            } else {
                const {keys, stripsEmbedding} = inspectChromaPayloadArg(node.arguments?.[0], ancestors);

                if (name === 'query' && keys.has('queryTexts') && !keys.has('queryEmbeddings')) {
                    triggersImplicitEmbed = true;
                    describeKind          = 'collection.query({queryTexts})';
                } else if ((name === 'add' || name === 'upsert') && ((keys.has('documents') && !keys.has('embeddings')) || stripsEmbedding)) {
                    triggersImplicitEmbed = true;
                    describeKind          = `collection.${name}() without explicit embeddings`;
                }
            }

            if (triggersImplicitEmbed && !hasValidEnclosingActivityContext(ancestors)) {
                violations.push({
                    file  : normalizedPath,
                    line,
                    rule  : 'chroma-implicit-embed-context',
                    reason: `${describeKind} must execute inside runWithProviderActivityContext({operationStage, service}, ...) with an allowlisted non-'unknown' stage.`
                })
            }
        }
    });

    return violations
}

/**
 * @summary Recursively discovers production `.mjs` files under the configured scan roots.
 * @param {String} [rootDir=ROOT_DIR] Repository root.
 * @returns {String[]} Sorted absolute file paths.
 */
export function discoverSourceFiles(rootDir = ROOT_DIR) {
    const files = [];

    const walk = dir => {
        let entries;

        try {
            entries = fs.readdirSync(dir, {withFileTypes: true})
        } catch {
            return
        }

        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);

            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name)) walk(fullPath)
            } else if (entry.isFile() && entry.name.endsWith('.mjs') && !/\.spec\.mjs$/.test(entry.name)) {
                files.push(fullPath)
            }
        }
    };

    SCAN_ROOTS.forEach(root => walk(path.join(rootDir, root)));

    return files.sort()
}

/**
 * @summary Audits every production `.mjs` file under `ai/` and `src/` for embedding-stage attribution.
 * @param {Object} [options]
 * @param {String} [options.rootDir=ROOT_DIR] Repository root to scan.
 * @returns {{exitCode: Number, filesScanned: Number, violations: Array<{file: String, line: Number, rule: String, reason: String}>}}
 */
export function runLint({rootDir = ROOT_DIR} = {}) {
    const files      = discoverSourceFiles(rootDir),
          violations = [];

    for (const file of files) {
        const relPath = path.relative(rootDir, file).replace(/\\/g, '/'),
              source  = fs.readFileSync(file, 'utf8');

        violations.push(...analyzeSource(source, relPath))
    }

    return {
        exitCode    : violations.length === 0 ? 0 : 1,
        filesScanned: files.length,
        violations
    }
}

/**
 * @summary CLI entrypoint: prints violations or summary and exits non-zero on failure.
 * @returns {void}
 */
function main() {
    const {exitCode, filesScanned, violations} = runLint();

    if (exitCode === 0) {
        console.log(`[lint-embedding-stage] ${filesScanned} module(s) scanned, 0 violations.`);
        process.exit(0)
    }

    console.error(`\n[lint-embedding-stage] ${violations.length} violation(s) across ${filesScanned} module(s):\n`);

    for (const violation of violations) {
        console.error(`  ${violation.file}:${violation.line}  [${violation.rule}]  ${violation.reason}`)
    }

    console.error(`\n  Allowed operationStage values (${ALLOWED_OPERATION_STAGES.length}): ${ALLOWED_OPERATION_STAGES.join(', ')}\n`);
    process.exit(1)
}

if (isEntryModule(import.meta.url)) {
    main()
}
