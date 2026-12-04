import fs              from 'node:fs';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseModule}   from './scriptPlaneClosure.mjs';

const
    __dirname    = path.dirname(fileURLToPath(import.meta.url)),
    PROJECT_ROOT = path.resolve(__dirname, '../../..'),
    SKIP_DIRS    = new Set(['.git', 'dist', 'node_modules']);

/**
 * @summary Canonical local identifier required for static default imports of the root AiConfig SSOT.
 * @type {String}
 */
export const CANONICAL_AI_CONFIG_BINDING = 'AiConfig';

/**
 * @summary Repo-relative POSIX paths of the two canonical AiConfig SSOT entry modules.
 * @type {ReadonlyArray<String>}
 */
export const AI_CONFIG_TARGETS = Object.freeze(['ai/config.mjs', 'src/config/AiConfig.mjs']);

const PACKAGE_TARGET_MAP = Object.freeze({
    'ai/config.mjs'                  : 'ai/config.mjs',
    'neo-agent-brain/ai/config.mjs'  : 'ai/config.mjs',
    'neo.mjs/src/config/AiConfig.mjs': 'src/config/AiConfig.mjs',
    'src/config/AiConfig.mjs'        : 'src/config/AiConfig.mjs'
});

/**
 * @summary Resolves an import specifier to one of `AI_CONFIG_TARGETS`, or `null` when unrelated.
 * @param {String|undefined} specifier Raw module specifier from an `ImportDeclaration`.
 * @param {String} absFilePath Absolute path of the importing module.
 * @param {String} projectRoot Repository root used to compute repo-relative POSIX paths.
 * @returns {String|null}
 */
function resolveAiConfigTarget(specifier, absFilePath, projectRoot) {
    if (typeof specifier !== 'string' || specifier.length === 0) {
        return null
    }

    if (specifier.startsWith('.')) {
        const resolved = path.relative(projectRoot, path.resolve(path.dirname(absFilePath), specifier))
            .split(path.sep)
            .join('/');

        return AI_CONFIG_TARGETS.includes(resolved) ? resolved : null
    }

    if (specifier.startsWith('/')) {
        const resolved = path.relative(projectRoot, path.resolve(specifier))
            .split(path.sep)
            .join('/');

        return AI_CONFIG_TARGETS.includes(resolved) ? resolved : null
    }

    return Object.hasOwn(PACKAGE_TARGET_MAP, specifier) ? PACKAGE_TARGET_MAP[specifier] : null
}

/**
 * @summary Finds non-canonical default-import bindings targeting the root AiConfig SSOT modules.
 *
 * Inspects top-level `ImportDeclaration` AST nodes only, so function parameters, destructured
 * options, comments, string literals, named-only imports, namespace imports, and per-server or
 * client config modules never trigger findings.
 *
 * @param {String} source Module source text.
 * @param {String} filePath Path of the inspected module (absolute or relative to `projectRoot`).
 * @param {String} [projectRoot=PROJECT_ROOT] Repository root for resolving relative specifiers.
 * @returns {Array<{file:String,line:Number|null,localName:String,specifier:String,expected:String}>}
 */
export function findNonCanonicalAiConfigDefaultImports(source, filePath, projectRoot = PROJECT_ROOT) {
    const ast = parseModule(source);

    if (!ast) {
        return []
    }

    const
        absFilePath = path.isAbsolute(filePath) ? filePath : path.resolve(projectRoot, filePath),
        relFilePath = path.relative(projectRoot, absFilePath).split(path.sep).join('/'),
        findings    = [];

    for (const node of ast.body) {
        if (node.type !== 'ImportDeclaration') {
            continue
        }

        const target = resolveAiConfigTarget(node.source?.value, absFilePath, projectRoot);

        if (!target) {
            continue
        }

        for (const specifier of node.specifiers ?? []) {
            if (specifier.type === 'ImportDefaultSpecifier' && specifier.local?.name !== CANONICAL_AI_CONFIG_BINDING) {
                findings.push({
                    expected : CANONICAL_AI_CONFIG_BINDING,
                    file     : relFilePath,
                    line     : specifier.loc?.start?.line ?? node.loc?.start?.line ?? null,
                    localName: specifier.local?.name,
                    specifier: node.source.value
                })
            }
        }
    }

    return findings
}

/**
 * @summary Recursively collects `.mjs` module paths under `rootDir` without following symlinks.
 * @param {String} rootDir Absolute directory to walk.
 * @returns {String[]} Sorted absolute `.mjs` file paths.
 */
function listMjsModules(rootDir) {
    if (!fs.existsSync(rootDir)) {
        return []
    }

    const files = [];

    const walk = directory => {
        fs.readdirSync(directory, {withFileTypes: true}).forEach(entry => {
            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name)) {
                    walk(path.join(directory, entry.name))
                }
            } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
                files.push(path.join(directory, entry.name))
            }
        })
    };

    walk(rootDir);

    return files.sort()
}

/**
 * @summary Audits all `.mjs` modules across `roots` for non-canonical AiConfig default-import bindings.
 * @param {Object} [options]
 * @param {String} [options.projectRoot=PROJECT_ROOT] Repository root directory.
 * @param {String[]} [options.roots=['ai', 'src', 'test']] Repo-relative directories to scan.
 * @returns {{filesScanned:Number,findings:Array<{file:String,line:Number|null,localName:String,specifier:String,expected:String}>}}
 */
export function runAiConfigBindingLint({projectRoot = PROJECT_ROOT, roots = ['ai', 'src', 'test']} = {}) {
    const
        files    = [],
        findings = [];

    for (const root of roots) {
        files.push(...listMjsModules(path.join(projectRoot, root)))
    }

    for (const file of files) {
        const source = fs.readFileSync(file, 'utf8');

        findings.push(...findNonCanonicalAiConfigDefaultImports(source, file, projectRoot))
    }

    findings.sort((a, b) => a.file.localeCompare(b.file) || ((a.line ?? 0) - (b.line ?? 0)));

    return {filesScanned: files.length, findings}
}
