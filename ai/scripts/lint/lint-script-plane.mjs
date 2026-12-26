import {createRequire} from 'node:module';
import fs              from 'node:fs';
import * as yaml       from 'js-yaml';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';

import {buildTaskDefinitions}   from '../../daemons/orchestrator/taskDefinitions.mjs';
import {TASK_AUTHORITY_BY_NAME} from '../../daemons/orchestrator/taskAuthority.mjs';
import {
    FINDING,
    resolveEntrypointPlane,
    walkCapabilityClosure
}                              from './scriptPlaneClosure.mjs';
import {runAiConfigBindingLint}             from './aiConfigBindingLint.mjs';
import {runExplicitGraphStoreOwnershipLint} from './explicitGraphStoreOwnership.mjs';
import {isEntryModule}                      from '../../services/shared/isEntryModule.mjs';

/**
 * Fails a build when a container-plane or shared-primitive executable root requires a host capability.
 *
 * **Two failure classes, deliberately asymmetric (ADR-0014 [not-ticket-ref: authority], 2026-12-25
 * amendment, Route 3):**
 *
 * - An **authority conflict** (`authority-conflict-in-plane`) fails the build: the orchestrator
 *   declares a non-host class and the closure requires a host-shell actuator or Docker socket.
 *   `host-edge` declarations (e.g. `neuralLinkBridge`'s host loopback network locality) are not
 *   independently reproducible from static subprocess/socket closure and are not policed here.
 * - An **unresolved edge** is ratcheted by identity via `UNRESOLVED_EDGE_LEDGER` (may only shrink).
 */

const
    __filename   = fileURLToPath(import.meta.url),
    PROJECT_ROOT = path.resolve(path.dirname(__filename), '../../..'),
    require      = createRequire(import.meta.url);

/**
 * @summary Paths this lint reads. Imported by the workflow scan-root parity spec as the SSOT.
 *
 * `ai/**` is deliberately broad: the closure walks transitively, so a capability introduced anywhere
 * a script can reach changes a verdict here. Narrowing this to `ai/scripts/**` would mean the guard
 * does not RUN on the edit that changes its own answer — the failure mode the parity spec exists to
 * prevent.
 * @type {String[]}
 */
export const SCAN_SURFACE = Object.freeze([
    'package.json',
    'cloud/package.json',
    'ai/**',
    'src/**',
    'ai/scripts/lint/aiConfigBindingLint.mjs',
    'ai/scripts/lint/explicitGraphStoreOwnership.mjs',
    'ai/scripts/lint/lint-script-plane.mjs',
    'ai/scripts/lint/scriptPlaneClosure.mjs',
    'test/**/*.mjs',
    '.github/workflows/brain-lint.yml'
]);

/**
 * @summary Stable identity for one unresolved edge, deliberately WITHOUT its line number.
 *
 * A count is not an identity, and a ratchet on a count is a gate that cannot see substitution: one
 * edge disappears, a different one appears, the total is unchanged and CI stays green while the
 * closure got no sounder. Naming each edge is what makes the ledger below a ratchet rather than a
 * tally.
 *
 * The line is excluded on purpose. Including it would make every edge churn on any edit above it,
 * and a ledger that churns is a ledger nobody reads — the identity has to be about the EDGE, not
 * about where the edge currently sits.
 *
 * @param {Object} finding An `unresolved-edge` finding.
 * @param {String} [projectRoot]
 * @returns {String}
 */
export function edgeIdentity(finding, projectRoot = PROJECT_ROOT) {
    const rel    = finding.module ? path.relative(projectRoot, finding.module) : finding.entrypoint,
          detail = finding.specifier ? finding.specifier
                 : finding.callee    ? `${finding.member}->${finding.callee}`
                 // The owning member is the discriminator of last resort. Without it, two dynamic
                 // imports in one module collapse to a single identity and swapping one for the
                 // other passes a Set-backed ratchet unchanged — the substitution this ledger
                 // exists to catch, scoped inside a file instead of across them.
                 : finding.member    ? finding.member
                 : null;

    return [rel, finding.reason, detail].filter(Boolean).join('::')
}

/**
 * @summary Every unresolved edge known to exist, by identity. The ratchet's whole surface.
 *
 * MEASURED, not chosen, and it may only ever SHRINK. An entry disappears when the edge is genuinely
 * resolved; a new identity fails the build even when one of these vanishes in the same commit, which
 * is the case a count-based baseline waves through.
 *
 * The dominant cause is a single site — `ai/ConfigProvider.mjs`'s `await import(absolutePath)` on a
 * runtime-resolved overlay path. It is deliberately NOT special-cased: a dynamic import on a computed
 * path could statically carry anything, and an exemption to make the number look better is precisely
 * the hand-authored metadata this lane exists to remove.
 * @type {ReadonlyArray<String>}
 */
export const UNRESOLVED_EDGE_LEDGER = Object.freeze([
    // Dynamic imports on runtime-computed paths, keyed by the member that performs them — three of
    // these live in ONE module, and until the identity carried its member they collapsed into a
    // single entry. The measured population was 9 while the real one was 12.
    'ai/ConfigProvider.mjs::dynamic-import::load',
    // The tenant-parser loader. Unfollowable is this edge's PURPOSE, not a limitation of it: a
    // deployment pins a root, a tenant names a module below it, and the module is chosen at runtime
    // — so no static closure can name the target, by construction. The soundness the closure loses
    // here is bought back by containment rather than by analysis: the specifier is resolved against
    // the pinned root and re-verified to sit under it after symlinks, in one module that reads no
    // config of its own (`source/tenantParserLoader.mjs`). Recorded rather than special-cased,
    // per this ledger's own rule.
    'ai/services/knowledge-base/source/tenantParserLoader.mjs::dynamic-import::importModule',
    // Exact sibling of the tenant-parser loader: deployment-pinned, tenant-selected extractor
    // modules are intentionally unknowable to the static closure and recover soundness through
    // realpath containment plus module-owned identity/version validation.
    'ai/services/knowledge-base/source/tenantExtractorLoader.mjs::dynamic-import::importModule',
    'ai/mcp/client/config.mjs::dynamic-import::load',
    'ai/scripts/lint/lint-config-template-ssot.mjs::dynamic-import::buildConfigEnvDefaultsForTemplate',
    'ai/scripts/lint/lint-config-template-ssot.mjs::dynamic-import::collectConfigPathKindsFromTemplate',
    'ai/scripts/lint/lint-config-template-ssot.mjs::dynamic-import::withTier1ConfigForLint',
    'ai/scripts/maintenance/defragChromaDB.mjs::dynamic-import::loadConfig',
    // The preflight's ticket-archaeology detector lives in `neo-agent-skills`, whose `exports` map
    // names no module path, so the file is resolved through the package manifest's `bin`
    // declaration and imported by URL at module scope. The target is one file inside one
    // installed package, verified to exist before the import; the closure cannot name it because
    // the specifier is computed, not because it is unknown.
    'ai/scripts/agent-preflight.mjs::dynamic-import::<module-scope>'
]);

/**
 * @summary Every production executable root across npm scripts, workflows, and orchestrator tasks,
 * deduplicated by repo-relative module path.
 * @param {Object} [scripts] Combined repository package scripts.
 * @param {Object} [authorityByScript] Output of `buildAuthorityByScript`.
 * @returns {Array<{name: String, rel: String, via: String}>}
 */
export function readEntrypoints(
    scripts           = readPackageScripts(),
    authorityByScript = buildAuthorityByScript()
) {
    const byRel = new Map();

    Object.entries(scripts).forEach(([name, command]) => {
        const rel = command.match(/(ai\/scripts\/[\w./-]+\.mjs)/)?.[1];

        // Two npm aliases can point at one script (`defragChromaDB` has two); the population is
        // MODULES with a plane, not invocation names, so it dedupes on the path.
        if (rel && !byRel.has(rel)) {
            byRel.set(rel, {name, rel, via: 'npm'})
        }
    });

    readWorkflowEntrypoints().forEach(rel => {
        if (!byRel.has(rel)) {
            byRel.set(rel, {name: rel, rel, via: 'workflow'})
        }
    });

    Object.entries(authorityByScript).forEach(([rel, {taskName}]) => {
        if (!byRel.has(rel)) {
            byRel.set(rel, {name: taskName, rel, via: 'task'})
        }
    });

    return [...byRel.values()]
}

/**
 * @summary Reads executable script contracts from the Host root and independent Cloud package.
 * @param {String} [projectRoot=PROJECT_ROOT]
 * @returns {Object<String, String>} Combined script map; duplicate names retain the first manifest.
 */
export function readPackageScripts(projectRoot = PROJECT_ROOT) {
    const scripts = {};

    for (const relative of ['package.json', 'cloud/package.json']) {
        const file = path.join(projectRoot, relative);

        if (!fs.existsSync(file)) continue;

        Object.entries(require(file).scripts || {}).forEach(([name, command]) => {
            scripts[name] ??= command
        })
    }

    return scripts
}

/**
 * @summary `ai/scripts` modules a GitHub workflow invokes directly, without going through npm.
 *
 * The npm block is not the whole invocation surface. Several workflows run a script straight —
 * `run: node ./ai/scripts/lint/lint-script-plane.mjs`, in `brain-lint.yml` — so an npm-only
 * census misses them, and the omission was self-demonstrating: **this lint invokes itself from a
 * workflow and did not score itself.** A guard blind to its own execution path is the shape it
 * exists to catch.
 *
 * Steps are read through the YAML parser rather than by grepping the file, so a path inside a comment
 * or an unrelated key cannot be mistaken for an invocation. The command is then matched inside the
 * step's `run` text, because that text is shell, not structure.
 *
 * @param {Object} [options]
 * @returns {String[]} repo-relative module paths, deduped.
 */
export function readWorkflowEntrypoints({
    workflowDir = path.join(PROJECT_ROOT, '.github/workflows')
} = {}) {
    if (!fs.existsSync(workflowDir)) {
        return []
    }

    const found = new Set();

    fs.readdirSync(workflowDir)
        .filter(name => name.endsWith('.yml') || name.endsWith('.yaml'))
        .forEach(name => {
            let doc;

            try {
                doc = yaml.load(fs.readFileSync(path.join(workflowDir, name), 'utf8'))
            } catch {
                // An unparseable workflow is not this lint's subject; the workflow-syntax gates own it.
                return
            }

            Object.values(doc?.jobs ?? {}).forEach(job => {
                (job?.steps ?? []).forEach(step => {
                    const run = typeof step?.run === 'string' ? step.run : '';

                    for (const match of run.matchAll(/node\s+\.?\/?(ai\/scripts\/[\w./-]+\.mjs)/g)) {
                        found.add(match[1])
                    }
                })
            })
        });

    return [...found].sort()
}

/**
 * @summary Sentinel config that surfaces config-gated task roots (e.g. `neuralLinkBridge`) without
 * reading live `AiConfig`.
 * @type {Object}
 */
export const CENSUS_TASK_CONFIG = Object.freeze({
    chromaDataDir                    : '/census',
    chromaHost                       : 'census',
    chromaPort                       : 1,
    neuralLinkBridgeLivenessTimeoutMs: 1,
    neuralLinkBridgePort             : 1
});

/**
 * @summary Joins orchestrator tasks to the module each one executes (`args[0]`), keyed by script path.
 * @param {Object} [options]
 * @returns {Object} repo-relative script path -> `{taskName, authorityClass}`.
 */
export function buildAuthorityByScript({
    definitions     = buildTaskDefinitions(CENSUS_TASK_CONFIG),
    authorityByName = TASK_AUTHORITY_BY_NAME,
    projectRoot     = PROJECT_ROOT
} = {}) {
    const byScript = {};

    Object.entries(definitions).forEach(([taskName, definition]) => {
        // The executed module is `node`'s FIRST argument, never "the first arg ending in .mjs".
        // A later `.mjs` argument may be config or data; only argv[0] identifies the executable root.
        const [script] = definition?.args ?? [];

        if (typeof script !== 'string' || !/\.(mjs|js)$/.test(script) || !(taskName in authorityByName)) {
            return
        }

        // A third-party binary is a leaf for the same reason a bare package specifier is: its plane
        // is not ours to derive, and the subject here is what OUR roots require.
        if (script.includes('node_modules/')) {
            return
        }

        byScript[path.relative(projectRoot, path.resolve(script))] = {
            taskName,
            authorityClass: authorityByName[taskName]
        }
    });

    return byScript
}

/**
 * @summary Per-folder plane tally over the npm-declared entrypoints, for the structure map.
 *
 * The navigational answer the map could not give before: `ai/scripts` names its folders after the
 * VERB (`maintenance`, `diagnostics`, `runners`) and never the plane, so "can this run where there is
 * no host shell" required opening the file. A folder carrying more than one plane is flagged `mixed`,
 * because that is the case a reader most needs to see and the one a folder name most reliably hides.
 *
 * Entrypoints whose plane is unresolved are counted under `unresolved` rather than folded into a
 * class — a folder that is half-unknown must not read as homogeneous.
 *
 * @param {Object} [options]
 * @returns {Object} `{folder: {planes, mixed, entrypoints}}`, folder-keyed and sorted.
 */
export function buildPlaneProjection({
    entrypoints       = readEntrypoints(),
    authorityByScript = buildAuthorityByScript(),
    projectRoot       = PROJECT_ROOT
} = {}) {
    const byFolder = {};

    entrypoints.forEach(({rel}) => {
        const
            folder    = rel.slice(0, rel.lastIndexOf('/')),
            closure   = walkCapabilityClosure({entrypoint: path.join(projectRoot, rel)}),
            authority = authorityByScript[rel] ?? null,
            {plane}   = resolveEntrypointPlane({
                closure,
                authorityClass: authority?.authorityClass ?? null,
                taskName      : authority?.taskName ?? null,
                entrypoint    : rel
            }),
            key       = plane ?? 'unresolved';

        byFolder[folder] ??= {planes: {}, mixed: false, entrypoints: {}};
        byFolder[folder].planes[key] = (byFolder[folder].planes[key] ?? 0) + 1;
        byFolder[folder].entrypoints[rel.slice(folder.length + 1)] = key;
    });

    Object.values(byFolder).forEach(entry => {
        entry.mixed = Object.keys(entry.planes).length > 1
    });

    return Object.fromEntries(Object.entries(byFolder).sort(([a], [b]) => a.localeCompare(b)))
}

/**
 * @summary Runs the lint over every executable root in the census.
 * @param {Object} [options]
 * @returns {{exitCode: Number, conflicts: Object[], edges: String[], appeared: String[], resolved: String[], planes: Object}}
 */
export function runLint({
    entrypoints       = readEntrypoints(),
    authorityByScript = buildAuthorityByScript(),
    ledger            = UNRESOLVED_EDGE_LEDGER,
    projectRoot       = PROJECT_ROOT
} = {}) {
    const
        conflicts = [],
        // Deduped across the population: the same edge is reached from many entrypoints, and counting
        // it once per entrypoint measures the import graph's shape rather than the closure's soundness.
        edges     = new Set(),
        planes    = {'host-edge': 0, 'container-plane': 0, 'shared-primitive': 0, unresolved: 0};

    entrypoints.forEach(({rel}) => {
        const
            closure   = walkCapabilityClosure({entrypoint: path.join(projectRoot, rel)}),
            authority = authorityByScript[rel] ?? null,
            result    = resolveEntrypointPlane({
                closure,
                authorityClass: authority?.authorityClass ?? null,
                taskName      : authority?.taskName ?? null,
                entrypoint    : rel
            });

        planes[result.plane ?? 'unresolved'] = (planes[result.plane ?? 'unresolved'] ?? 0) + 1;

        result.findings.forEach(finding => {
            if (finding.kind === FINDING.unresolvedEdge) {
                edges.add(edgeIdentity(finding, projectRoot))
            } else {
                conflicts.push(finding)
            }
        })
    });

    const
        known    = new Set(ledger),
        appeared = [...edges].filter(id => !known.has(id)).sort(),
        resolved = [...known].filter(id => !edges.has(id)).sort(),
        byVia    = via => entrypoints.filter(entry => entry.via === via).length;

    console.log(`[lint-script-plane] ${entrypoints.length} executable root(s) — `
        + `${byVia('npm')} npm-declared, ${byVia('workflow')} workflow-invoked, `
        + `${byVia('task')} orchestrator-task`);
    console.log(`  host-edge ${planes['host-edge']} · container-plane ${planes['container-plane']} `
        + `· shared-primitive ${planes['shared-primitive']} · unresolved ${planes.unresolved}`);

    if (conflicts.length === 0 && appeared.length === 0 && resolved.length === 0) {
        console.log(`\n  OK — 0 authority conflicts; ${edges.size} unresolved edge(s), all known.`);
        return {exitCode: 0, conflicts, edges: [...edges], appeared, resolved, planes}
    }

    if (resolved.length > 0) {
        console.error(`\n[lint-script-plane] FAILED — stale unresolved-edge ledger authority `
            + `(${resolved.length}):\n`);
        resolved.forEach(id => console.error(`    - ${id}`));
        console.error('\n  Remove stale authority from UNRESOLVED_EDGE_LEDGER. A ledger that only grows');
        console.error('  is a record, not a ratchet.\n')
    }

    if (conflicts.length > 0) {
        console.error(`\n[lint-script-plane] FAILED — ${conflicts.length} authority conflict(s):\n`);

        conflicts.forEach(finding => {
            console.error(`  ${finding.entrypoint}  (task: ${finding.taskName})`);
            console.error(`    ${finding.message}`);
            (finding.evidence ?? []).forEach(site => console.error(`      ${site}`));
            console.error('')
        });

        console.error('  The orchestrator\'s declared class and the code\'s capability closure disagree.');
        console.error('  Fix whichever is wrong — do NOT silence this by widening the taxonomy.\n')
    }

    if (appeared.length > 0) {
        console.error(`\n[lint-script-plane] FAILED — ${appeared.length} unresolved edge(s) not in the `
            + 'ledger:\n');
        appeared.forEach(id => console.error(`    + ${id}`));
        console.error('\n  A call the closure cannot follow makes a no-host verdict unsound. Resolve the');
        console.error('  edge, or — if it is genuinely unfollowable — add its identity to the ledger with');
        console.error('  the reason. Never swap one identity for another to keep a total steady.\n')
    }

    return {exitCode: 1, conflicts, edges: [...edges], appeared, resolved, planes}
}

// Import-safe: the workflow scan-root parity spec imports SCAN_SURFACE from this module, and a bare
// `process.exit()` at module scope would terminate the test process on import.
if (isEntryModule(import.meta.url)) {
    const
        planeResult   = runLint(),
        storeResult   = runExplicitGraphStoreOwnershipLint(),
        bindingResult = runAiConfigBindingLint({projectRoot: PROJECT_ROOT});

    if (bindingResult.findings.length === 0) {
        console.log(`ai-config-binding: OK (${bindingResult.filesScanned} modules)`)
    } else {
        console.error(`[ai-config-binding] FAILED — ${bindingResult.findings.length} non-canonical AiConfig default import(s):`);
        bindingResult.findings.forEach(finding => console.error(
            `  ${finding.file}:${finding.line ?? '?'} imported '${finding.localName}' from '${finding.specifier}' (expected '${finding.expected}')`
        ))
    }

    process.exit(Math.max(
        planeResult.exitCode,
        storeResult.exitCode,
        bindingResult.findings.length > 0 ? 1 : 0
    ))
}
