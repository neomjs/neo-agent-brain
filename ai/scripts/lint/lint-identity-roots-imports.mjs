#!/usr/bin/env node
/**
 * @summary Fails when any production module under `ai/` or `src/` imports the static Neo-team
 * identity roots (`ai/graph/identityRoots.mjs`) or its migration seed module
 * (`ai/graph/identityRootsMigration.mjs`) outside the explicit team-tooling allowlist.
 *
 * Runtime Agent OS services, daemons, and MCP tools must read identity facts from the plane's
 * graph so external operators run the same runtime without our team's checked-in roster.
 * Non-runtime team tooling (seeding, migrations, worktree bootstrap, static roster snapshots,
 * and the coherence lint) stays explicitly allowlisted, and any allowlisted entry that stops
 * importing a guarded module fails as stale so the allowlist can only shrink.
 */

import fs                               from 'node:fs';
import path                             from 'node:path';
import process                          from 'node:process';
import {fileURLToPath}                  from 'node:url';
import {isEntryModule}                  from '../../services/shared/isEntryModule.mjs';
import {parseModule, walkWithAncestors} from './scriptPlaneClosure.mjs';

const
    __filename        = fileURLToPath(import.meta.url),
    __dirname         = path.dirname(__filename),
    PROJECT_ROOT      = path.resolve(__dirname, '../../..'),
    MODULE_EXTENSIONS = new Set(['.mjs', '.js', '.cjs']),
    SKIP_DIRS         = new Set(['.git', 'dist', 'node_modules']),
    PACKAGE_PREFIX    = 'neo-agent-brain/';

/**
 * @summary Repo-relative production roots scanned by this lint.
 * @type {ReadonlyArray<String>}
 */
export const SCAN_ROOTS = Object.freeze(['ai', 'src']);

/**
 * @summary Workflow-parity SSOT: globs whose changes can affect this lint's verdict.
 * @type {ReadonlyArray<String>}
 */
export const SCAN_SURFACE = Object.freeze(
    SCAN_ROOTS.flatMap(root => [...MODULE_EXTENSIONS].map(ext => `${root}/**/*${ext}`))
);

/**
 * @summary Repo-relative POSIX paths of the static team-roster modules forbidden at runtime.
 * @type {ReadonlyArray<String>}
 */
export const GUARDED_TARGETS = Object.freeze([
    'ai/graph/identityRoots.mjs',
    'ai/graph/identityRootsMigration.mjs'
]);

/**
 * @summary Explicit non-runtime team-tooling importers permitted to load guarded identity roots.
 *
 * Every entry must actively import a guarded target; stale entries fail the lint so the list
 * acts as a shrinking ratchet rather than a permanent exemption ledger.
 * @type {ReadonlyArray<String>}
 */
export const ALLOWED_IMPORTERS = Object.freeze([
    'ai/graph/agentCoAuthorEmails.mjs',
    'ai/graph/identityRootsMigration.mjs',
    'ai/scripts/fleet/deriveFleetRoster.mjs',
    'ai/scripts/lint/lint-identity-engine-coherence.mjs',
    'ai/scripts/migrations/bootstrapWorktree.mjs',
    'ai/scripts/setup/seedAgentIdentities.mjs'
]);

/**
 * @summary Converts a filesystem path into a repo-relative POSIX path.
 * @param {String} rootDir Repository root directory.
 * @param {String} targetPath Absolute file path.
 * @returns {String}
 */
function toPosixRelative(rootDir, targetPath) {
    return path.relative(rootDir, targetPath).split(path.sep).join('/')
}

/**
 * @summary Returns true when an ESTree node is `import.meta.url`.
 * @param {Object|null} node ESTree expression.
 * @returns {Boolean}
 */
function isImportMetaUrl(node) {
    return node?.type === 'MemberExpression'
        && !node.computed
        && node.object?.type === 'MetaProperty'
        && node.object.meta?.name === 'import'
        && node.object.property?.name === 'meta'
        && node.property?.type === 'Identifier'
        && node.property.name === 'url'
}

/**
 * @summary Extracts a statically-known module specifier from an ESTree expression, or `null`.
 * @param {Object|null} node ESTree expression.
 * @returns {String|null}
 */
function extractStaticSpecifier(node) {
    if (!node) return null;

    if (node.type === 'Literal' && typeof node.value === 'string') {
        return node.value
    }

    if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
        return node.quasis[0]?.value?.cooked ?? null
    }

    if (node.type === 'BinaryExpression' && node.operator === '+') {
        const left  = extractStaticSpecifier(node.left),
              right = extractStaticSpecifier(node.right);

        return left !== null && right !== null ? `${left}${right}` : null
    }

    if (node.type === 'MemberExpression' && !node.computed && node.property?.name === 'href') {
        return extractStaticSpecifier(node.object)
    }

    if (node.type === 'NewExpression'
        && node.callee?.type === 'Identifier'
        && node.callee.name === 'URL'
        && node.arguments.length >= 2
        && isImportMetaUrl(node.arguments[1])) {
        return extractStaticSpecifier(node.arguments[0])
    }

    return null
}

/**
 * @summary Resolves an import specifier to a guarded target path, or `null` when unrelated.
 * @param {String|null} specifier Raw specifier string.
 * @param {String} absFilePath Absolute path of the importing module.
 * @param {String} projectRoot Repository root directory.
 * @param {ReadonlyArray<String>} guardedTargets Repo-relative POSIX guarded module paths.
 * @returns {String|null}
 */
export function resolveGuardedTarget(specifier, absFilePath, projectRoot = PROJECT_ROOT, guardedTargets = GUARDED_TARGETS) {
    if (typeof specifier !== 'string' || specifier.length === 0) {
        return null
    }

    const
        clean   = specifier.split(/[?#]/)[0],
        targets = new Set(guardedTargets),
        match   = candidate => {
            if (targets.has(candidate)) return candidate;
            if (!candidate.endsWith('.mjs') && targets.has(`${candidate}.mjs`)) return `${candidate}.mjs`;
            return null
        };

    if (clean.startsWith('file://')) {
        try {
            return match(toPosixRelative(projectRoot, fileURLToPath(clean)))
        } catch {
            return null
        }
    }

    if (clean.startsWith('.')) {
        return match(toPosixRelative(projectRoot, path.resolve(path.dirname(absFilePath), clean)))
    }

    if (clean.startsWith('/')) {
        return match(toPosixRelative(projectRoot, path.resolve(clean)))
    }

    const stripped = clean.startsWith(PACKAGE_PREFIX) ? clean.slice(PACKAGE_PREFIX.length) : clean;

    return match(stripped)
}

/**
 * @summary Finds every static import, re-export, literal dynamic `import()`, and literal
 * `require()` targeting a guarded identity-roots module inside one source file.
 * @param {String} source Module source text.
 * @param {String} filePath Module path (absolute or repo-relative).
 * @param {Object} [options]
 * @param {String} [options.projectRoot=PROJECT_ROOT] Repository root directory.
 * @param {ReadonlyArray<String>} [options.guardedTargets=GUARDED_TARGETS] Guarded repo-relative paths.
 * @returns {{findings: Array<{file:String,line:Number|null,kind:String,specifier:String,target:String}>, unparseable: Boolean}}
 */
export function findGuardedImports(source, filePath, {
    projectRoot    = PROJECT_ROOT,
    guardedTargets = GUARDED_TARGETS
} = {}) {
    const
        absFilePath = path.isAbsolute(filePath) ? filePath : path.resolve(projectRoot, filePath),
        relFilePath = toPosixRelative(projectRoot, absFilePath),
        ast         = parseModule(source);

    if (!ast) {
        return {findings: [], unparseable: true}
    }

    const
        findings = [],
        record   = (node, kind, specifier) => {
            const target = resolveGuardedTarget(specifier, absFilePath, projectRoot, guardedTargets);

            if (target) {
                findings.push({
                    file: relFilePath,
                    kind,
                    line: node.loc?.start?.line ?? null,
                    specifier,
                    target
                })
            }
        };

    walkWithAncestors(ast, node => {
        if (node.type === 'ImportDeclaration' && typeof node.source?.value === 'string') {
            record(node, 'static-import', node.source.value);
            return
        }

        if ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration')
            && typeof node.source?.value === 'string') {
            record(node, 're-export', node.source.value);
            return
        }

        if (node.type === 'ImportExpression') {
            const specifier = extractStaticSpecifier(node.source);

            if (specifier) {
                record(node, 'dynamic-import', specifier)
            }
            return
        }

        if (node.type === 'CallExpression'
            && node.callee?.type === 'Identifier'
            && node.callee.name === 'require'
            && node.arguments.length > 0) {
            const specifier = extractStaticSpecifier(node.arguments[0]);

            if (specifier) {
                record(node, 'require', specifier)
            }
        }
    });

    return {findings, unparseable: false}
}

/**
 * @summary Recursively lists JS modules beneath `rootDir` without following symlinks.
 * @param {String} rootDir Absolute directory path.
 * @returns {String[]} Sorted absolute file paths.
 */
function listModuleFiles(rootDir) {
    if (!fs.existsSync(rootDir)) {
        return []
    }

    const files = [];

    const walk = directory => {
        fs.readdirSync(directory, {withFileTypes: true}).forEach(entry => {
            const target = path.join(directory, entry.name);

            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name)) {
                    walk(target)
                }
            } else if (entry.isFile() && MODULE_EXTENSIONS.has(path.extname(entry.name))) {
                files.push(target)
            }
        })
    };

    walk(rootDir);

    return files.sort()
}

/**
 * @summary Scans production module roots for unauthorized guarded-root imports and stale allowlist entries.
 * @param {Object} [options]
 * @param {String} [options.projectRoot=PROJECT_ROOT] Repository root directory.
 * @param {ReadonlyArray<String>} [options.roots=SCAN_ROOTS] Repo-relative directories to scan.
 * @param {ReadonlyArray<String>} [options.allowedImporters=ALLOWED_IMPORTERS] Allowlisted repo-relative paths.
 * @param {ReadonlyArray<String>} [options.guardedTargets=GUARDED_TARGETS] Guarded repo-relative paths.
 * @returns {{filesScanned:Number,allowedHits:Array<Object>,violations:Array<Object>,staleAllowlist:String[],unparseable:String[]}}
 */
export function checkIdentityRootsImports({
    projectRoot      = PROJECT_ROOT,
    roots            = SCAN_ROOTS,
    allowedImporters = ALLOWED_IMPORTERS,
    guardedTargets   = GUARDED_TARGETS
} = {}) {
    const
        allowed        = new Set(allowedImporters),
        matchedAllowed = new Set(),
        files          = [],
        allowedHits    = [],
        violations     = [],
        unparseable    = [];

    for (const root of roots) {
        files.push(...listModuleFiles(path.join(projectRoot, root)))
    }

    for (const file of files) {
        const
            relPath = toPosixRelative(projectRoot, file),
            source  = fs.readFileSync(file, 'utf8'),
            result  = findGuardedImports(source, file, {projectRoot, guardedTargets});

        if (result.unparseable) {
            unparseable.push(relPath);
            continue
        }

        for (const finding of result.findings) {
            if (allowed.has(relPath)) {
                matchedAllowed.add(relPath);
                allowedHits.push(finding)
            } else {
                violations.push(finding)
            }
        }
    }

    violations.sort((a, b) => a.file.localeCompare(b.file) || ((a.line ?? 0) - (b.line ?? 0)));
    allowedHits.sort((a, b) => a.file.localeCompare(b.file) || ((a.line ?? 0) - (b.line ?? 0)));

    const staleAllowlist = [...allowed].filter(entry => !matchedAllowed.has(entry)).sort();

    return {
        allowedHits,
        filesScanned: files.length,
        staleAllowlist,
        unparseable : unparseable.sort(),
        violations
    }
}

/**
 * @summary Executes the lint, logs a concise verdict, and returns an exit code plus findings.
 * @param {Object} [options]
 * @param {String} [options.projectRoot=PROJECT_ROOT] Repository root directory.
 * @param {ReadonlyArray<String>} [options.roots=SCAN_ROOTS] Repo-relative directories to scan.
 * @param {ReadonlyArray<String>} [options.allowedImporters=ALLOWED_IMPORTERS] Allowlisted repo-relative paths.
 * @param {ReadonlyArray<String>} [options.guardedTargets=GUARDED_TARGETS] Guarded repo-relative paths.
 * @param {Object} [options.logger=console] Output sink.
 * @returns {{exitCode:Number,filesScanned:Number,allowedHits:Array<Object>,violations:Array<Object>,staleAllowlist:String[],unparseable:String[]}}
 */
export function runLint({
    projectRoot      = PROJECT_ROOT,
    roots            = SCAN_ROOTS,
    allowedImporters = ALLOWED_IMPORTERS,
    guardedTargets   = GUARDED_TARGETS,
    logger           = console
} = {}) {
    const
        result = checkIdentityRootsImports({projectRoot, roots, allowedImporters, guardedTargets}),
        failed = result.violations.length > 0 || result.staleAllowlist.length > 0 || result.unparseable.length > 0;

    if (!failed) {
        logger.log(
            `[lint-identity-roots-imports] OK — ${result.filesScanned} module(s) scanned across ` +
            `${roots.join(', ')}; ${allowedImporters.length} allowlisted team-tooling importer(s), 0 runtime violations.`
        );
        return {exitCode: 0, ...result}
    }

    if (result.violations.length > 0) {
        logger.error(
            `[lint-identity-roots-imports] FAILED — ${result.violations.length} unauthorized runtime import(s) ` +
            'of static identity roots:'
        );
        for (const finding of result.violations) {
            logger.error(`  ${finding.file}:${finding.line ?? '?'} [${finding.kind}] '${finding.specifier}' -> ${finding.target}`)
        }
        logger.error(
            'Runtime Agent OS services, daemons, and MCP tools must read identity facts from the plane graph, ' +
            'never from static team-roster files.'
        )
    }

    if (result.staleAllowlist.length > 0) {
        logger.error(
            `[lint-identity-roots-imports] FAILED — ${result.staleAllowlist.length} stale allowlist entr(ies) ` +
            'no longer import a guarded identity-roots module:'
        );
        for (const entry of result.staleAllowlist) {
            logger.error(`  - ${entry}`)
        }
        logger.error('Remove stale paths from ALLOWED_IMPORTERS so the allowlist stays a shrinking ratchet.')
    }

    if (result.unparseable.length > 0) {
        logger.error(
            `[lint-identity-roots-imports] FAILED — ${result.unparseable.length} module(s) failed AST parsing:`
        );
        for (const file of result.unparseable) {
            logger.error(`  - ${file}`)
        }
    }

    return {exitCode: 1, ...result}
}

if (isEntryModule(import.meta.url)) {
    const args = process.argv.slice(2);

    if (args.includes('--help') || args.includes('-h')) {
        console.log('Usage: node ai/scripts/lint/lint-identity-roots-imports.mjs [--root <repoRoot>]');
        console.log('');
        console.log('Fails when any module under ai/ or src/ outside ALLOWED_IMPORTERS imports');
        console.log('ai/graph/identityRoots.mjs or ai/graph/identityRootsMigration.mjs.');
        process.exit(0)
    }

    const
        rootIdx     = args.indexOf('--root'),
        projectRoot = rootIdx !== -1 && args[rootIdx + 1] ? path.resolve(args[rootIdx + 1]) : PROJECT_ROOT;

    process.exit(runLint({projectRoot}).exitCode)
}
