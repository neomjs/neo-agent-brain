#!/usr/bin/env node
/**
 * @summary Bans mechanical AiConfig SSOT antipatterns (the reactive-provider decision record): inline `process.env`
 * reads inside `leaf(...)` default expressions in `config.template.mjs`, implementation-file
 * config pass-throughs, hidden defaults, type coercions, exports, defensive optional chaining
 * around `AiConfig`, test imports of gitignored operator overlays, and test-side exports derived
 * from canonical config-template Providers.
 *
 * ## The rule
 *
 * `config.template.mjs` is the declarative configuration SSOT: every value is
 * `leaf(default, envVarName, type)`, where the environment override is named by the
 * string-literal `envVarName` argument and resolved by the config system. A `default`
 * expression that itself reads `process.env` (typically an inline
 * `process.env.UNIT_TEST_MODE === 'true' ? test : prod` branch) leaks imperative
 * env-resolution into the canonical config — the same root the `resolveAiDataRoot`
 * over-engineering hit. Env-resolution belongs at the env/test layer, not baked into
 * the SSOT, so this guard makes the antipattern un-mergeable rather than "review harder".
 *
 * ## What this catches
 *
 * Any single-line `leaf( ... process.env ... )` default across every `config.template.mjs`
 * under `ai/` and canonical `src/`. Env access must flow through the leaf env-var-name argument; a test
 * override belongs in the test layer (the `test-unit` npm script shell env), not an
 * inline branch. Test modules may import committed templates for direct reads, but may not
 * synchronously materialize and export a second authority from the reactive Provider.
 *
 * Scope: single-line leaf defaults (the established idiom — the realistic regression
 * copies that shape). Multi-line leaf bodies are not parsed. The gitignored `config.mjs`
 * overlays are out of scope by design: they are generated from these templates, so the
 * template is the SSOT fix site.
 *
 * ## Baseline + burndown
 *
 * The known pre-existing instances live in `BASELINE` so this lint lands enforcing
 * (blocks NEW antipattern instances) without failing the build on the historical debt.
 * Each reshape that removes an instance must also drop its `BASELINE` row — a row that no
 * longer matches a live violation fails the lint, keeping the burndown honest.
 *
 * @see learn/agentos/decisions  The AiConfig reactive Provider SSOT decision record.
 */
import fs                             from 'node:fs';
import path                           from 'node:path';
import process                        from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {parse}            from 'acorn';
import {load as loadYaml} from 'js-yaml';
import {isEntryModule}    from '../../services/shared/isEntryModule.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const ROOT_DIR   = path.resolve(__dirname, '../../..');

const CONFIG_TEMPLATE_BASENAME = 'config.template.mjs';
// The Tier-1 root base: canonical default leaves live here since the template/base split — the
// declarative-SSOT rules must cover it exactly like a template, or base-only leaves bypass the lint.
const CONFIG_BASE_BASENAME            = 'configBase.mjs';
const CONFIG_LEAF_PARITY_REL          = 'ai/scripts/lint/config-leaf-parity.json';
const COMPOSE_DEFAULT_PARITY_KEY      = '$composeDefaultParity';
const BEHAVIOR_BINDING_PROJECTION_KEY = '$behaviorBindingProjection';
const CONFIG_OVERLAY_BASENAME         = 'config.mjs';
const SCAN_ROOT_REL                   = 'ai';
const DOMAIN_SOURCE_ROOT_REL          = 'src';
const IMPLEMENTATION_SCAN_ROOT_RELS   = Object.freeze([SCAN_ROOT_REL, DOMAIN_SOURCE_ROOT_REL]);
const TEST_SCAN_ROOT_REL              = 'test';
const DEPLOY_SCAN_ROOT_REL            = 'deploy/cloud';
const SELF_REL_FILE                   = 'ai/scripts/lint/lint-config-template-ssot.mjs';
const ADR_0019_REL_FILE               = 'learn/agentos/decisions/0019-aiconfig-reactive-provider-ssot.md';
const ANTIPATTERN_GUARD_FILE          = path.join(ROOT_DIR, 'ai/scripts/lint/check-aiconfig-antipatterns.mjs');
const TEST_MUTATION_GUARD_FILE        = path.join(ROOT_DIR, 'ai/scripts/lint/check-aiconfig-test-mutation.mjs');

// The workflow-parity SSOT: every glob a path-filtered workflow must watch for this lint's
// verdict to stay reproducible at PR time (scanned ⊆ watched as a mechanical fact, not YAML
// prose). Consumed by lintWorkflowScanRootParity.spec.mjs; derived from the scan roots above
// so a new root cannot silently widen the scan without widening this surface.
export const SCAN_SURFACE = Object.freeze([
    `${SCAN_ROOT_REL}/**/*.mjs`,
    `${DOMAIN_SOURCE_ROOT_REL}/**/*.mjs`,
    `${TEST_SCAN_ROOT_REL}/**/*.mjs`,
    // The Compose/default parity and behavior-binding projection rules both read deploy templates,
    // so this lint's scan is wider than its `.mjs` roots. Declaring it here is what makes the
    // sibling parity spec DEMAND the workflow watch it; leaving it undeclared would let the spec
    // report a satisfied invariant over an incomplete picture of what this lint actually reads —
    // the same shape as the unprojected clock these rules exist to catch, one layer up.
    `${DEPLOY_SCAN_ROOT_REL}/**`,
    // The AiConfig catalog is a verdict input for the tag-to-executable-rule ownership check.
    // Both executable guards live under the ai/**/*.mjs surface above.
    ADR_0019_REL_FILE
]);
const CONFIG_TEMPLATE_KIND_CACHE         = new Map();
const SERVICE_EXPORT_CONFIG_TEMPLATE_REL = Object.freeze({
    GH_Config        : 'ai/mcp/server/github-workflow/config.template.mjs',
    KB_Config        : 'ai/mcp/server/knowledge-base/config.template.mjs',
    Memory_Config    : 'ai/mcp/server/memory-core/config.template.mjs',
    NeuralLink_Config: 'ai/mcp/server/neural-link/config.template.mjs'
});

/**
 * Pre-existing inline-env leaf defaults, keyed by `<file>::<envVar>`. Each entry is a
 * burndown row for the declarative-config reshape: dropping the inline branch from the
 * template must also drop the matching row here. `reshape` records the verified fix shape.
 * @type {ReadonlyArray<{file: String, env: String, ticket: String, reshape: String}>}
 */
export const BASELINE = Object.freeze([
    // EMPTY — all config.template inline-`process.env` leaf defaults have been reshaped to the
    // declarative toggle+formula shape. The lint is now FULLY ENFORCING: any NEW inline-`process.env`
    // leaf default is a fresh violation (no grandfathered instances remain).
]);

/**
 * Pre-existing implementation-level AiConfig SSOT guard hits (the B2/B3/B5 antipatterns). These rows are not
 * permission to add more; they keep this lint fail-build for NEW regressions while the
 * broader AiConfig cleanup retires existing boundaries one by one.
 * @type {ReadonlyArray<{file: String, kind: String, text: String, ticket: String, reason: String}>}
 */
export const AI_CONFIG_IMPLEMENTATION_BASELINE = Object.freeze([
    {
        file  : 'ai/daemons/orchestrator/Orchestrator.mjs',
        kind  : 'config-pass-through',
        text  : 'runtimeAccessConfig: AiConfig.orchestrator.deploymentRuntimeAccess,',
        ticket: '#13939',
        reason: 'Existing bootstrap handoff; cleanup belongs to the #12456 fan-out.'
    },
    {
        file  : 'ai/daemons/orchestrator/Orchestrator.mjs',
        kind  : 'config-pass-through',
        text  : 'actuatorConfig                : AiConfig.orchestrator.recoveryActuator',
        ticket: '#13939',
        reason: 'Existing bootstrap handoff; cleanup belongs to the #12456 fan-out.'
    },
    {
        file  : 'ai/daemons/orchestrator/daemon.mjs',
        kind  : 'config-pass-through',
        text  : 'primaryDevSyncRootsConfig: AiConfig.orchestrator.devSyncRoots,',
        ticket: '#13939',
        reason: 'Existing entrypoint injection boundary; cleanup belongs to the #12456 fan-out.'
    }
]);

/**
 * Existing module-scope AiConfig primitive leaf captures that freeze resolved Provider values at
 * module load. These rows are not permission to add more captures: they document residual P1
 * debt while the lint fails NEW primitive/formula leaf freezes. Namespace and object-valued
 * leaves are deliberately excluded because their nested reads stay live through the Provider proxy.
 * @type {ReadonlyArray<{file: String, kind: String, text: String, ticket: String, reason: String}>}
 */
export const AI_CONFIG_MODULE_SCOPE_BASELINE = Object.freeze([
    {
        file  : 'ai/scripts/diagnostics/analyzeNlTelemetry.mjs',
        kind  : 'module-scope-leaf-capture',
        text  : 'const DB_PATH    = aiConfig.storagePaths.graph;',
        ticket: '#14239',
        reason: 'Frozen primitive path leaf; existing P1 burndown debt.'
    },
    {
        file  : 'ai/scripts/diagnostics/analyzeNlTelemetry.mjs',
        kind  : 'module-scope-leaf-capture',
        text  : 'const RLAIF_PATH = aiConfig.datasets.rlaif.trajectories;',
        ticket: '#14239',
        reason: 'Frozen primitive dataset leaf; existing P1 burndown debt.'
    },
    {
        file  : 'ai/services/knowledge-base/DatabaseService.mjs',
        kind  : 'module-scope-leaf-capture',
        text  : 'const cwd       = aiConfig.neoRootDir;',
        ticket: '#14239',
        reason: 'Frozen primitive root path leaf; existing P1 burndown debt.'
    },
    {
        file  : 'ai/services/knowledge-base/QueryService.mjs',
        kind  : 'module-scope-leaf-capture',
        text  : 'const cwd       = aiConfig.neoRootDir;',
        ticket: '#14239',
        reason: 'Frozen primitive root path leaf; existing P1 burndown debt.'
    }
]);

/**
 * @summary Normalizes paths for deterministic lint keys.
 * @param {String} file Path to normalize.
 * @returns {String}
 */
const normalizeFile = file => file.split(path.sep).join('/');

/**
 * @summary Recursively collects files matching `predicate` under a directory, skipping `node_modules`.
 * @param {String} dir Absolute directory to walk.
 * @param {Function} predicate Receives an `fs.Dirent`; returns true to collect the file.
 * @returns {String[]} Absolute file paths, sorted.
 */
function walkFiles(dir, predicate) {
    if (!fs.existsSync(dir)) return [];

    const out = [];

    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        const full = path.join(dir, entry.name);

        if (entry.isDirectory()) {
            if (entry.name !== 'node_modules') out.push(...walkFiles(full, predicate));
        } else if (predicate(entry)) {
            out.push(full);
        }
    }

    return out.sort();
}

/**
 * @summary Recursively collects `config.template.mjs` and `configBase.mjs` files under a directory.
 * @param {String} dir Absolute directory to walk.
 * @returns {String[]} Absolute file paths, sorted.
 */
const walkConfigTemplates = dir => walkFiles(dir, e => e.name === CONFIG_TEMPLATE_BASENAME || e.name === CONFIG_BASE_BASENAME);

/**
 * @summary Recursively collects `.mjs` files under a directory.
 * @param {String} dir Absolute directory to walk.
 * @returns {String[]} Absolute file paths, sorted.
 */
const walkMjsFiles = dir => walkFiles(dir, e => e.name.endsWith('.mjs'));

/**
 * @summary Collects implementation files across the legacy `ai/` tree and canonical `src/`.
 * @param {String} rootDir Repository root.
 * @param {Function} [walker=walkMjsFiles] Directory walker.
 * @returns {String[]}
 */
const walkImplementationRoots = (rootDir, walker = walkMjsFiles) =>
    IMPLEMENTATION_SCAN_ROOT_RELS.flatMap(root => walker(path.join(rootDir, root))).sort();

const EXCLUDED_IMPLEMENTATION_BASENAMES = new Set([
    CONFIG_TEMPLATE_BASENAME, CONFIG_BASE_BASENAME, CONFIG_OVERLAY_BASENAME
]);

/**
 * @summary Filters files to the Brain implementation scope for AiConfig SSOT implementation linting.
 * @param {String} file Repo-relative path.
 * @returns {Boolean}
 */
function shouldScanAiConfigImplementation(file) {
    const normalized = normalizeFile(file);

    return IMPLEMENTATION_SCAN_ROOT_RELS.some(root => normalized.startsWith(`${root}/`)) &&
        normalized.endsWith('.mjs') &&
        normalized !== SELF_REL_FILE &&
        !EXCLUDED_IMPLEMENTATION_BASENAMES.has(path.basename(normalized));
}

/**
 * @summary The A4 catalog rule object consumed by the config-template scanner.
 * @type {{id: String, detect: Function}}
 */
const INLINE_ENV_LEAF_RULE = Object.freeze({id: 'A4', detect: detectInlineEnvLeaves});

/**
 * @summary Executable implementation rules for direct AiConfig misuse.
 *
 * Catalog ids live on the same objects as their predicates. Descriptive ids cover additional
 * SSOT failure shapes that the ADR decision sentence governs but its A/B/C catalog does not name;
 * the ADR ownership validator deliberately projects only A/B/C ids.
 * @type {ReadonlyArray<{id: String, kind: String, pattern: RegExp}>}
 */
export const AI_CONFIG_IMPLEMENTATION_RULES = Object.freeze([
    Object.freeze({
        id     : 'B1',
        kind   : 'export',
        pattern: /\bexport\s+(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*AiConfig(?:\?\.|\.)/
    }),
    Object.freeze({
        id     : 'B5',
        kind   : 'config-pass-through',
        pattern: /\b[A-Za-z_$][\w$]*Config[\w$]*\s*:\s*AiConfig(?:\?\.|\.)/
    }),
    Object.freeze({
        id     : 'B5',
        kind   : 'config-parameter-default',
        pattern: /[({,]\s*[A-Za-z_$][\w$]*Config[\w$]*\s*=\s*AiConfig(?:\?\.|\.)/
    }),
    Object.freeze({
        id     : 'B3',
        kind   : 'defensive-optional-chain',
        pattern: /\bAiConfig\?\.|\bAiConfig(?:\.[A-Za-z_$][\w$]*)+\?\./
    }),
    Object.freeze({
        id     : 'TYPE-COERCION',
        kind   : 'type-coercion',
        pattern: /\b(?:Number|Boolean)\s*\(\s*AiConfig(?:\?\.|\.)/
    }),
    Object.freeze({
        id     : 'HIDDEN-DEFAULT',
        kind   : 'hidden-default',
        pattern: /\bAiConfig(?:\?\.|\.[A-Za-z_$][\w$]*)[^;\n]*(?:\?\?|\|\|)/
    })
]);

/**
 * @summary Detects single-line `leaf(...)` defaults that read `process.env` inline.
 *
 * Pure: operates on source text, so it is unit-testable without touching disk. Env access
 * in a declarative leaf must flow through the env-var-name argument, never an inline
 * `process.env` read in the default expression.
 * @param {String} source File contents.
 * @returns {Array<{line: Number, env: (String|null), key: (String|null), text: String}>}
 */
export function detectInlineEnvLeaves(source) {
    const violations = [],
          lines      = source.split('\n');

    lines.forEach((text, index) => {
        if (!/\bleaf\s*\(/.test(text))      return;
        if (!/\bprocess\.env\b/.test(text)) return;

        const env = (text.match(/'([A-Z][A-Z0-9_]{2,})'/) || [])[1] || null,
              key = (text.match(/(\w+)\s*:\s*leaf\s*\(/)   || [])[1] || null;

        violations.push({line: index + 1, env, key, text: text.trim()});
    });

    return violations;
}

const isCommentLine = trimmed => /^(?:\/\/|\/\*|\*)/.test(trimmed);
const parenDelta    = text => text.split('(').length - text.split(')').length;

/**
 * @summary Detects mechanical AiConfig SSOT implementation violations around `AiConfig`.
 *
 * The detector is intentionally conservative: it catches the recurrence shapes that
 * review keeps missing without parsing every legitimate direct leaf read. Nuanced
 * sanctioned boundaries stay review-owned, and local Provider subtree variables are
 * allowed. New config-shaped pass-throughs, parameter defaults, exports, hidden
 * defaults, type coercions, and defensive optional chains fail early.
 * @param {String} source File contents.
 * @returns {Array<{line: Number, kind: String, text: String}>}
 */
export function detectAiConfigImplementationViolations(source) {
    const violations = [];

    source.split('\n').forEach((text, index) => {
        const trimmed = text.trim();

        if (!trimmed || isCommentLine(trimmed) || !/\bAiConfig(?:\?\.|\.)/.test(trimmed)) return;

        for (const rule of AI_CONFIG_IMPLEMENTATION_RULES) {
            if (rule.pattern.test(trimmed)) {
                violations.push({line: index + 1, kind: rule.kind, rule: rule.id, text: trimmed});
            }
        }
    });

    return violations;
}

/**
 * @summary Collects config paths that resolve to frozen leaves versus live Provider proxies.
 *
 * The scanner follows the `config.template.mjs` meta-leaf style: namespace objects are live proxy
 * paths, object-valued leaves return nested live proxies, and primitive/formula leaves return the
 * value itself. It intentionally reads source text instead of importing config modules so this lint
 * stays a static guard with no Neo bootstrap side effects.
 * @param {String} source Config template source.
 * @returns {{primitiveLeafPaths: Set<String>, liveProxyPaths: Set<String>}}
 */
export function collectConfigPathKindsFromSource(source) {
    const primitiveLeafPaths = new Set(),
          liveProxyPaths     = new Set(),
          stack              = [];
    let   insideData    = false,
          dataIndent    = 0,
          leafCallDepth = 0;

    for (const text of source.split('\n')) {
        const code    = stripStringsAndLineComment(text),
              trimmed = code.trim(),
              indent  = code.length - code.trimStart().length;

        if (!insideData) {
            if (/^\s*data\s*:\s*\{/.test(code)) {
                insideData   = true;
                dataIndent   = indent;
                stack.length = 0;
            }
            continue;
        }

        if (leafCallDepth > 0) {
            leafCallDepth = Math.max(0, leafCallDepth + parenDelta(code));
            continue;
        }

        if (trimmed.startsWith('}') && indent <= dataIndent) {
            insideData   = false;
            stack.length = 0;
            continue;
        }

        while (stack.length > 0 && stack.at(-1).indent >= indent) stack.pop();

        const match = code.match(/^(\s*)([A-Za-z_$][\w$]*)\s*:\s*(leaf\s*\(|\{)/);
        if (!match) continue;

        const [, , prop, rhs] = match,
              key             = [...stack.map(entry => entry.prop), prop].join('.');

        if (rhs.startsWith('leaf')) {
            (/:\s*leaf\s*\(\s*\{/.test(code) ? liveProxyPaths : primitiveLeafPaths).add(key);
            leafCallDepth = Math.max(0, parenDelta(code.slice(code.indexOf('leaf'))));
        } else {
            liveProxyPaths.add(key);
            stack.push({indent, prop});
        }
    }

    return {primitiveLeafPaths, liveProxyPaths};
}

/**
 * @summary Runs resolved config collection with a raw Tier-1 parent instance.
 *
 * Config-isolation specs may delete `Neo.ai.Config` after the root module is cached. Re-importing
 * cannot replay registration, while assigning the exported Proxy violates ConfigProvider#getParent's
 * raw-instance contract. A fresh ConfigBase is declaration-equivalent to the thin root template;
 * when this helper creates it, the root is removed again so lint imports cannot mutate later tests.
 * @param {String} rootDir Repo root.
 * @param {Function} callback Work that requires the Tier-1 parent.
 * @returns {Promise<*>}
 */
async function withTier1ConfigForLint(rootDir, callback) {
    globalThis.Neo ??= {};
    globalThis.Neo.config ??= {environment: 'development'};

    await import('neo.mjs/src/Neo.mjs');

    let transientRoot;

    if (!Neo.ai?.Config) {
        const RootConfigBase = (await import(
            pathToFileURL(path.join(rootDir, 'ai', CONFIG_BASE_BASENAME)).href
        )).default;

        transientRoot = Neo.create(RootConfigBase);
        Neo.ai.Config = transientRoot
    }

    try {
        return await callback()
    } finally {
        if (transientRoot) {
            if (Neo.ai?.Config === transientRoot) delete Neo.ai.Config;
            transientRoot.destroy()
        }
    }
}

/**
 * @summary Walks a static `config.data` descriptor tree, dispatching leaf descriptors and namespaces.
 * @param {Object} data Static `config.data` descriptor tree.
 * @param {Object} handlers
 * @param {Function} handlers.isLeaf Predicate identifying a leaf descriptor object.
 * @param {Function} handlers.onLeaf Invoked with `(dotPath, descriptor)` for each leaf.
 * @param {Function} [handlers.onNamespace] Invoked with `(dotPath, node)` for each non-leaf namespace.
 * @param {String[]} [parts] Accumulated path segments.
 * @returns {void}
 */
function walkConfigDataTree(data, {isLeaf, onLeaf, onNamespace}, parts = []) {
    for (const [prop, value] of Object.entries(data || {})) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;

        const nextParts = [...parts, prop],
              key       = nextParts.join('.');

        if (isLeaf(value)) {
            onLeaf(key, value);
        } else {
            onNamespace?.(key, value);
            walkConfigDataTree(value, {isLeaf, onLeaf, onNamespace}, nextParts);
        }
    }
}

/**
 * @summary Returns existing files belonging to one template surface, template first so template classifications win over sibling `configBase.mjs`.
 * @param {String} templatePath Absolute path to a `config.template.mjs` or `configBase.mjs`.
 * @returns {String[]}
 */
function templateFamilyFiles(templatePath) {
    const basePath = path.join(path.dirname(templatePath), CONFIG_BASE_BASENAME),
          files    = path.basename(templatePath) !== CONFIG_BASE_BASENAME && fs.existsSync(basePath)
              ? [templatePath, basePath]
              : [templatePath];

    return files.filter(file => fs.existsSync(file));
}

/**
 * @summary Merges `source` path kinds into `target`, preserving earlier classifications.
 * @param {{primitiveLeafPaths: Set<String>, liveProxyPaths: Set<String>}} target Destination kinds.
 * @param {{primitiveLeafPaths: Set<String>, liveProxyPaths: Set<String>}} source Additional kinds.
 * @returns {{primitiveLeafPaths: Set<String>, liveProxyPaths: Set<String>}}
 */
function mergeKindsInto(target, source) {
    const classified = p => target.primitiveLeafPaths.has(p) || target.liveProxyPaths.has(p);

    source.primitiveLeafPaths.forEach(p => {classified(p) || target.primitiveLeafPaths.add(p)});
    source.liveProxyPaths.forEach(p => {classified(p) || target.liveProxyPaths.add(p)});
    return target;
}

const flattenKindPaths = kinds => [...new Set([...kinds.primitiveLeafPaths, ...kinds.liveProxyPaths])].sort();

/**
 * @summary Collects the union of resolved path kinds across a template and its sibling `configBase.mjs`.
 * @param {String} templatePath Absolute template path.
 * @returns {Promise<{primitiveLeafPaths: Set<String>, liveProxyPaths: Set<String>}>}
 */
async function collectTemplateFamilyKinds(templatePath) {
    const kinds = {primitiveLeafPaths: new Set(), liveProxyPaths: new Set()};

    for (const file of templateFamilyFiles(templatePath)) {
        mergeKindsInto(kinds, await collectConfigPathKindsFromTemplate(file));
    }

    return kinds;
}

/**
 * @summary Collects declared config paths from a config class's OWN static `config.data` tree —
 * the declaration-form-transparent collector.
 *
 * The line scanner above recognises exactly two declaration shapes (`name: leaf(` and `name: {`),
 * so a subtree built by ANY other call — a descriptor factory, a shared builder — silently leaves
 * the declared set while the resolved tree stays correct (green specs, blinded gate). This
 * collector never parses text: it imports the module and walks the class's own static `config.data`,
 * so every form that *evaluates* to a valid descriptor tree is collected identically — inline
 * literal, descriptor factory, or anything a future author builds.
 *
 * Two shape decisions, both load-bearing:
 *
 * - **The class's OWN static config, not the template proxy.** `config.template.mjs` files export
 *   `createConfigProxy(...)` (values, not descriptors) and carry no `data` of their own; the
 *   sibling `configBase.mjs` classes hold the descriptor trees. Walking per-file own statics
 *   reproduces the text union's decomposition exactly — Tier-1 inheritance never leaks in,
 *   because the deep-merge happens at instance creation, not in the static config.
 * - **Kind rule mirrors the text scanner's semantics.** A leaf descriptor (`default`+`env`+`type`
 *   keys) classifies as `liveProxyPaths` only when its default is a PLAIN object (matching the
 *   scanner's `leaf({` test — `leaf([...])` stays primitive, arrays never classify as proxies).
 *
 * Boot contract: `globalThis.Neo.config` must exist before `src/Neo.mjs` evaluates. A lint script
 * is a thread entrypoint, so the import is C1-legal; the boot is the same 4-line shape the
 * resolved-config print tool uses.
 * @param {String} templatePath Absolute path to a `config.template.mjs` or `configBase.mjs`.
 * @returns {Promise<{primitiveLeafPaths: Set<String>, liveProxyPaths: Set<String>}>}
 */
export async function collectConfigPathKindsFromTemplate(templatePath) {
    const primitiveLeafPaths = new Set(),
          liveProxyPaths     = new Set();

    // A template shell (createConfigProxy export, no own data) contributes nothing — its sibling
    // configBase carries the declarations, and the caller unions both.
    if (path.basename(templatePath) === CONFIG_TEMPLATE_BASENAME &&
        fs.existsSync(path.join(path.dirname(templatePath), CONFIG_BASE_BASENAME))
    ) {
        return {primitiveLeafPaths, liveProxyPaths};
    }

    const module_ = await withTier1ConfigForLint(ROOT_DIR, () => import(pathToFileURL(templatePath).href)),
          data    = module_.default?.config?.data;

    if (!data || typeof data !== 'object') return {primitiveLeafPaths, liveProxyPaths};

    walkConfigDataTree(data, {
        isLeaf: v => 'default' in v && 'env' in v && 'type' in v,
        onLeaf: (key, value) => {
            // An instance, as an array, is the value itself: the config hands it out as it is
            const isPlainObject = value.default != null && Object.getPrototypeOf(value.default) === Object.prototype;

            (isPlainObject ? liveProxyPaths : primitiveLeafPaths).add(key);
        },
        onNamespace: key => liveProxyPaths.add(key)
    });

    return {primitiveLeafPaths, liveProxyPaths};
}

/**
 * @summary The DECLARED config-path surface of one template, collector-swap edition: the union of
 * its own and its sibling `configBase.mjs`'s RESOLVED declaration trees. Drop-in equivalent of
 * `collectDeclaredConfigPaths` — see the zero-delta proof spec before any caller migrates.
 * @param {String} templatePath Absolute path to a `config.template.mjs`.
 * @returns {Promise<String[]>} Sorted, de-duplicated declared paths.
 */
export async function collectDeclaredConfigPathsFromTemplate(templatePath) {
    return flattenKindPaths(await collectTemplateFamilyKinds(templatePath));
}

/**
 * @summary Builds the effective env/default declaration map for one runtime config template.
 *
 * Tier-1 defaults apply to every server; a server's sibling `configBase.mjs` then contributes
 * its narrower leaves. This reads descriptor metadata, not resolved environment values, so the
 * Compose guard compares declarations without importing operator state.
 * @param {Object} options
 * @param {String} options.template Repo-relative config template.
 * @param {String} [options.rootDir] Repo root.
 * @returns {Promise<Object>} Env name to descriptor rows.
 */
export async function buildConfigEnvDefaultsForTemplate({template, rootDir = ROOT_DIR}) {
    return withTier1ConfigForLint(rootDir, async () => {
        const rootBase   = path.join(rootDir, 'ai', CONFIG_BASE_BASENAME),
              serverBase = path.join(path.dirname(path.join(rootDir, template)), CONFIG_BASE_BASENAME),
              out        = {};

        for (const file of new Set([rootBase, serverBase])) {
            const ConfigClass = (await import(pathToFileURL(file).href)).default;

            walkConfigDataTree(ConfigClass?.config?.data, {
                isLeaf: v => Object.hasOwn(v, 'default'),
                onLeaf: (configPath, value) => {
                    if (value.env) (out[value.env] ||= []).push({configPath, default: value.default});
                }
            });
        }

        return out;
    });
}

/**
 * @summary Resolves an import specifier to a repo-owned path under `ai/`.
 * @param {Object} options
 * @param {String} options.rootDir Repo root.
 * @param {String} options.file Repo-relative importer file.
 * @param {String} options.specifier Import specifier.
 * @returns {String|null} Absolute template path.
 */
function resolveRepoAiSpecifierPath({rootDir, file, specifier}) {
    const clean = specifier.replace(/[?#].*$/, '');
    let   abs;

    if (clean.startsWith('file:')) {
        try {
            abs = fileURLToPath(clean);
        } catch {
            return null;
        }
    } else if (clean.startsWith('neo.mjs/')) {
        abs = path.join(rootDir, clean.slice('neo.mjs/'.length));
    } else if (clean.startsWith(`${SCAN_ROOT_REL}/`)) {
        abs = path.join(rootDir, clean);
    } else if (clean.startsWith('.')) {
        abs = path.resolve(path.dirname(path.join(rootDir, file)), clean);
    } else if (path.isAbsolute(clean)) {
        abs = clean;
    } else {
        return null;
    }

    const relative = path.relative(rootDir, abs);

    return relative && !relative.startsWith('..') && !path.isAbsolute(relative) &&
        relative.startsWith(`${SCAN_ROOT_REL}${path.sep}`)
        ? abs
        : null;
}

/**
 * @summary Resolves a `config.mjs` import specifier to its matching `config.template.mjs`.
 * @param {Object} options
 * @param {String} options.rootDir Repo root.
 * @param {String} options.file Repo-relative importer file.
 * @param {String} options.specifier Import specifier.
 * @returns {String|null} Absolute template path.
 */
function resolveConfigTemplatePath({rootDir, file, specifier}) {
    const abs      = resolveRepoAiSpecifierPath({rootDir, file, specifier}),
          template = abs && path.basename(abs) === CONFIG_OVERLAY_BASENAME
              ? path.join(path.dirname(abs), CONFIG_TEMPLATE_BASENAME)
              : null;

    return template && fs.existsSync(template) ? template : null;
}

/**
 * @summary Resolves a direct import of a repo-owned canonical config template.
 * @param {Object} options
 * @param {String} options.rootDir Repo root.
 * @param {String} options.file Repo-relative importer file.
 * @param {String} options.specifier Import specifier.
 * @returns {String|null} Absolute template path.
 */
function resolveDirectConfigTemplatePath({rootDir, file, specifier}) {
    const abs = resolveRepoAiSpecifierPath({rootDir, file, specifier});

    return abs && path.basename(abs) === CONFIG_TEMPLATE_BASENAME && fs.existsSync(abs) ? abs : null;
}

/**
 * @summary Parses one executable ESM source with the shared lint options.
 * @param {String} source Module source.
 * @returns {Object} Acorn Program node.
 */
const parseModule = source => parse(source, {allowHashBang: true, ecmaVersion: 'latest', locations: true, sourceType: 'module'});

const AST_META_KEYS            = new Set(['loc', 'start', 'end', 'type']);
const SCOPE_NODE_TYPES         = new Set(['Program', 'BlockStatement', 'CatchClause', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const VAR_SCOPE_TYPES          = new Set(['Program', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const NON_EVALUATED_NODE_TYPES = new Set(['FunctionExpression', 'ArrowFunctionExpression', 'ClassExpression', 'FunctionDeclaration', 'ClassDeclaration']);
const NON_COMPUTED_KEY_HOLDERS = new Set(['Property', 'PropertyDefinition', 'MethodDefinition']);

/**
 * @summary Collects direct child AST nodes of `node`, skipping metadata keys and optional filtered keys.
 * @param {Object} node Acorn AST node.
 * @param {Function} [skipKey] Optional `(key, node) => Boolean` predicate.
 * @returns {Object[]}
 */
function astChildren(node, skipKey) {
    const children = [];

    for (const [key, value] of Object.entries(node)) {
        if (AST_META_KEYS.has(key) || skipKey?.(key, node)) continue;

        if (Array.isArray(value)) {
            value.forEach(child => {if (child?.type) children.push(child)});
        } else if (value?.type) {
            children.push(value);
        }
    }

    return children;
}

/**
 * @summary Walks an AST depth-first; returning `true` short-circuits and `false` prunes the subtree.
 * @param {Object} node Acorn AST node.
 * @param {Function} visit Visitor receiving `node`.
 * @param {Function} [skipKey] Optional `(key, node) => Boolean` predicate.
 * @returns {Boolean}
 */
function walkAst(node, visit, skipKey) {
    if (!node?.type) return false;

    const verdict = visit(node);

    if (verdict !== undefined) return verdict;

    return astChildren(node, skipKey).some(child => walkAst(child, visit, skipKey));
}

/**
 * @summary Walks an AST while retaining lexical variable scopes for dynamic-import evaluation.
 * @param {Object} node AST node.
 * @param {Function} visitor Visitor receiving `(node, scopes)`.
 * @param {Array<Map<String,Array<{init:Object,start:Number}>>>} [scopes] Active lexical scopes.
 * @param {Object|null} [parent] Parent AST node.
 * @returns {void}
 */
function walkAstScoped(node, visitor, scopes = [], parent = null) {
    if (!node?.type) return;

    const activeScopes = SCOPE_NODE_TYPES.has(node.type)
        ? [...scopes, Object.assign(new Map(), {scopeType: node.type})]
        : scopes;

    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier') {
        const target = parent?.type === 'VariableDeclaration' && parent.kind === 'var'
                  ? [...activeScopes].reverse().find(c => VAR_SCOPE_TYPES.has(c.scopeType))
                  : activeScopes.at(-1),
              list   = target.get(node.id.name) || [];

        if (node.init) list.push({init: node.init, start: node.start});
        target.set(node.id.name, list);
    } else if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left?.type === 'Identifier') {
        const target = [...activeScopes].reverse().find(c => c.has(node.left.name)) || activeScopes.at(-1),
              list   = target.get(node.left.name) || [];

        list.push({init: node.right, start: node.start});
        target.set(node.left.name, list);
    }

    visitor(node, activeScopes);
    astChildren(node).forEach(child => walkAstScoped(child, visitor, activeScopes, node));
}

/**
 * @summary Flattens visible lexical bindings at one import expression, with inner scopes winning.
 * @param {Array<Map<String,Array<{init:Object,start:Number}>>>} scopes Active lexical scopes.
 * @param {Number} position Import-expression source offset.
 * @returns {Map<String,Object>}
 */
function resolveVisibleBindings(scopes, position) {
    const bindings = new Map();

    for (const scope of scopes) {
        for (const [name, declarations] of scope) {
            const visible = declarations.filter(declaration => declaration.start < position).at(-1);

            if (visible) bindings.set(name, visible.init);
        }
    }

    return bindings;
}

/**
 * @summary Reads a static string value from a literal or expression-free template literal.
 * @param {Object} node AST node.
 * @returns {String|null}
 */
function readStaticString(node) {
    if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;

    if (node?.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
        return node.quasis[0].value.cooked;
    }

    return null;
}

const getMemberProp = member => member.computed ? readStaticString(member.property) : member.property?.name;
const createAstHit  = (node, lines, extra) => ({
    line  : node.loc.start.line,
    column: node.loc.start.column + 1,
    start : node.start,
    end   : node.end,
    text  : lines[node.loc.start.line - 1].trim(),
    ...extra
});

/**
 * @summary Collects top-level `VariableDeclarator` nodes and locally exported identifier names from an ESM AST.
 * @param {Object} ast Acorn Program node.
 * @returns {{declarations: Object[], exportedNames: Set<String>}}
 */
function collectTopLevelDeclarations(ast) {
    const declarations  = [],
          exportedNames = new Set();

    for (const statement of ast.body) {
        const isExport    = statement.type === 'ExportNamedDeclaration',
              declaration = statement.type === 'VariableDeclaration'
                  ? statement
                  : isExport && statement.declaration?.type === 'VariableDeclaration'
                      ? statement.declaration
                      : null;

        if (declaration) {
            declarations.push(...declaration.declarations);

            if (isExport) {
                declaration.declarations.forEach(item => {
                    if (item.id?.type === 'Identifier') exportedNames.add(item.id.name);
                });
            }
        }

        if (isExport && !statement.source) {
            statement.specifiers?.forEach(specifier => {
                if (specifier.local?.name) exportedNames.add(specifier.local.name);
            });
        }
    }

    return {declarations, exportedNames};
}

/**
 * @summary Evaluates the bounded string-expression vocabulary used to construct dynamic import
 * specifiers in tests. Unknown runtime values fail closed to `null`; callers may still inspect
 * literal contributors as a conservative fallback.
 * @param {Object} node AST expression.
 * @param {Map<String,Object>} bindings Variable initializer map.
 * @param {Set<String>} [visitedBindings] Cycle guard for identifier aliases.
 * @param {{rootDir:String,file:String}} [context] Source-location context.
 * @returns {String|null}
 */
function evaluateStaticString(node, bindings, visitedBindings = new Set(), context = {}) {
    if (!node) return null;

    const direct = readStaticString(node);

    if (direct !== null) return direct;

    const evalNode = expr => evaluateStaticString(expr, bindings, visitedBindings, context),
          evalArgs = args => {
              const values = args.map(evalNode);

              return values.includes(null) ? null : values;
          };

    if (node.type === 'Identifier' && bindings.has(node.name)) {
        if (visitedBindings.has(node.name)) return null;

        return evaluateStaticString(bindings.get(node.name), bindings, new Set([...visitedBindings, node.name]), context);
    }

    if (node.type === 'TemplateLiteral') {
        const parts = evalArgs(node.expressions);

        return parts && node.quasis.reduce(
            (acc, quasi, index) => acc + (quasi.value?.cooked ?? '') + (parts[index] ?? ''),
            ''
        );
    }

    if (node.type === 'BinaryExpression' && node.operator === '+') {
        const parts = evalArgs([node.left, node.right]);

        return parts && `${parts[0]}${parts[1]}`;
    }

    if (node.type === 'MemberExpression') {
        const property = getMemberProp(node);

        if (node.object?.type === 'MetaProperty' && node.object.meta?.name === 'import' &&
            node.object.property?.name === 'meta'
        ) {
            const sourceFile = path.join(context.rootDir || ROOT_DIR, context.file || '');

            return property === 'dirname' ? path.dirname(sourceFile)
                : property === 'filename' ? sourceFile
                : property === 'url'      ? pathToFileURL(sourceFile).href
                : null;
        }

        if (property === 'href') return evalNode(node.object);
    }

    if (node.type === 'NewExpression' && node.callee?.name === 'URL') {
        const values = evalArgs(node.arguments.slice(0, 2));

        if (!values?.length) return null;

        try {
            return values.length > 1 ? new URL(values[0], values[1]).href : values[0];
        } catch {
            return null;
        }
    }

    if (node.type === 'CallExpression') {
        const property = node.callee?.type === 'MemberExpression' ? getMemberProp(node.callee) : null,
              fnName   = property || (node.callee?.type === 'Identifier' ? node.callee.name : null);

        if (property === 'cwd' && node.callee.object?.name === 'process') return context.rootDir || ROOT_DIR;

        if (property === 'join' && node.callee.object?.type === 'ArrayExpression') {
            const separator = node.arguments.length === 0 ? ',' : evalNode(node.arguments[0]),
                  values    = evalArgs(node.callee.object.elements);

            return separator === null || !values ? null : values.join(separator);
        }

        if (property === 'dirname' || property === 'join' || property === 'resolve') {
            const values = evalArgs(node.arguments);

            return values && path[property](...values);
        }

        if (fnName === 'pathToFileURL' || fnName === 'fileURLToPath') {
            const value = evalNode(node.arguments[0]);

            if (value === null) return null;

            try {
                return fnName === 'pathToFileURL' ? pathToFileURL(value).href : fileURLToPath(value);
            } catch {
                return null;
            }
        }
    }

    return null;
}

/**
 * @summary Detects executable test imports that resolve to a repo-owned ignored config overlay.
 *
 * Acorn provides the executable-code boundary: comments and imports embedded in fixture strings are
 * data, not imports of the current test process. Dynamic imports may name a local URL variable; its
 * initializer is followed and only config paths with a real sibling template inside `ai/` qualify.
 * @param {String} source Test/helper source.
 * @param {Object} options
 * @param {String} options.file Repo-relative source path.
 * @param {String} [options.rootDir] Repo root.
 * @returns {Array<{file: String, line: Number, column: Number, kind: String, specifier: String, template: String, replacement: String, start: Number, end: Number, text: String}>}
 */
export function detectTestConfigOverlayImports(source, {file, rootDir = ROOT_DIR, ast = parseModule(source)} = {}) {
    const hits  = [],
          seen  = new Set(),
          lines = source.split('\n');

    const addNode = (node, kind, explicitSpecifier) => {
        const specifier = explicitSpecifier ?? readStaticString(node);
        if (specifier === null) return;

        const templatePath = resolveConfigTemplatePath({rootDir, file, specifier});
        if (!templatePath) return;

        const key = `${node.start}:${node.end}:${specifier}`;
        if (seen.has(key)) return;
        seen.add(key);

        hits.push(createAstHit(node, lines, {
            file,
            kind,
            specifier,
            template   : normalizeFile(path.relative(rootDir, templatePath)),
            replacement: specifier.replace(/config\.mjs(?=([?#]|$))/, CONFIG_TEMPLATE_BASENAME)
        }));
    };

    walkAstScoped(ast, (node, scopes) => {
        if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' ||
            (node.type === 'ExportNamedDeclaration' && node.source)
        ) {
            addNode(
                node.source,
                node.type === 'ImportDeclaration' && node.specifiers.length === 0
                    ? 'side-effect-import'
                    : 'static-import'
            );
        } else if (node.type === 'ImportExpression') {
            // Partial literal contributors are intentionally not treated as checkout-relative paths.
            // An unknown prefix can be a disposable repository root; claiming its trailing
            // `ai/config.mjs` literal belongs to this checkout would create a false positive at the
            // exact materialization seam this rule must preserve.
            const evaluated = evaluateStaticString(node.source, resolveVisibleBindings(scopes, node.start), new Set(), {rootDir, file});

            if (evaluated !== null) {
                addNode(
                    node.source,
                    readStaticString(node.source) === null ? 'dynamic-import-computed' : 'dynamic-import',
                    evaluated
                );
            }
        }
    });

    return hits.sort((a, b) => a.start - b.start);
}

/**
 * @summary Checks whether an expression synchronously reads an imported config Provider value.
 *
 * Function and class bodies are invocation/instantiation-time reads, not module-evaluation
 * materialization, so this bounded traversal deliberately does not enter them.
 * @param {Object} node Expression node.
 * @param {Set<String>} providerBindings Direct config-template Provider imports.
 * @param {Set<String>} derivedBindings Module-scope values already derived from a Provider.
 * @returns {Boolean}
 */
function expressionReadsConfigProvider(node, providerBindings, derivedBindings) {
    return walkAst(
        node,
        current => {
            if (current.type === 'Identifier') {
                return providerBindings.has(current.name) || derivedBindings.has(current.name) ? true : undefined;
            }
            if (NON_EVALUATED_NODE_TYPES.has(current.type)) return false;
        },
        (key, current) => !current.computed && (
            (key === 'property' && current.type === 'MemberExpression') ||
            (key === 'key' && NON_COMPUTED_KEY_HOLDERS.has(current.type))
        )
    );
}

/**
 * @summary Detects test-module exports that create a second authority from a directly imported
 * canonical config-template Provider.
 *
 * The rule is intentionally bounded to module evaluation: direct Provider re-exports and exported
 * values whose initializer synchronously reads the Provider are rejected. Functions that read the
 * Provider when invoked stay valid direct-use seams.
 * @param {String} source Test/helper source.
 * @param {Object} options
 * @param {String} options.file Repo-relative source path.
 * @param {String} [options.rootDir] Repo root.
 * @param {Object} [options.ast] Pre-parsed Acorn Program node.
 * @returns {Array<{file: String, line: Number, column: Number, kind: String, start: Number, end: Number, text: String}>}
 */
export function detectTestConfigProviderExports(
    source,
    {file, rootDir = ROOT_DIR, ast = parseModule(source)} = {}
) {
    const providerBindings = new Set(),
          derivedBindings  = new Set(),
          {declarations}   = collectTopLevelDeclarations(ast),
          hits             = [],
          lines            = source.split('\n'),
          readsProvider    = expr => expressionReadsConfigProvider(expr, providerBindings, derivedBindings),
          addNode          = (node, kind) => hits.push(createAstHit(node, lines, {file, kind}));

    for (const statement of ast.body) {
        if (statement.type !== 'ImportDeclaration') continue;

        const specifier = readStaticString(statement.source);
        if (!specifier || !resolveDirectConfigTemplatePath({rootDir, file, specifier})) continue;

        statement.specifiers
            .filter(b => b.type !== 'ImportSpecifier' || b.imported?.name === 'default')
            .forEach(b => providerBindings.add(b.local.name));
    }

    let changed = true;

    while (changed) {
        changed = false;

        for (const declaration of declarations) {
            if (declaration.id?.type !== 'Identifier' || !declaration.init || derivedBindings.has(declaration.id.name)) continue;

            if (readsProvider(declaration.init)) {
                derivedBindings.add(declaration.id.name);
                changed = true;
            }
        }
    }

    for (const statement of ast.body) {
        if (statement.type === 'ExportAllDeclaration' || (statement.type === 'ExportNamedDeclaration' && statement.source)) {
            const specifier = readStaticString(statement.source);

            if (specifier && resolveDirectConfigTemplatePath({rootDir, file, specifier})) {
                addNode(statement, 'config-provider-re-export');
            }
            continue;
        }

        if (statement.type === 'ExportDefaultDeclaration') {
            if (readsProvider(statement.declaration)) {
                const isDirect = statement.declaration.type === 'Identifier' && providerBindings.has(statement.declaration.name);

                addNode(statement, isDirect ? 'config-provider-re-export' : 'config-provider-derived-export');
            }
            continue;
        }

        if (statement.type !== 'ExportNamedDeclaration') continue;

        if (statement.declaration?.type === 'VariableDeclaration') {
            statement.declaration.declarations.forEach(declaration => {
                if (readsProvider(declaration.init)) addNode(declaration, 'config-provider-derived-export');
            });
        } else {
            statement.specifiers.forEach(specifier => {
                const localName = specifier.local?.name;

                if (providerBindings.has(localName))     addNode(specifier, 'config-provider-re-export');
                else if (derivedBindings.has(localName)) addNode(specifier, 'config-provider-derived-export');
            });
        }
    }

    return hits.sort((a, b) => a.start - b.start);
}

/**
 * @summary Reads and caches config-template path classifications.
 *
 * Since the template/base split, a Tier-1 template is a subclass shell: its canonical default
 * leaves live in the sibling `configBase.mjs`. The classification is therefore the union of both
 * files, template-declared paths winning — a shell-only read would leave every base-declared path
 * unclassifiable, and the fail-closed capture rule would flag legitimate subtree captures.
 * The same union applies to every per-server thin template with an adjacent base. Legacy full
 * templates still have no sibling base and therefore read exactly as before during transition.
 * @param {String} templatePath Absolute template path.
 * @returns {{primitiveLeafPaths: Set<String>, liveProxyPaths: Set<String>}}
 */
async function getConfigPathKindsForTemplate(templatePath) {
    const key = normalizeFile(templatePath);

    if (!CONFIG_TEMPLATE_KIND_CACHE.has(key)) {
        CONFIG_TEMPLATE_KIND_CACHE.set(key, await collectTemplateFamilyKinds(templatePath));
    }

    return CONFIG_TEMPLATE_KIND_CACHE.get(key);
}

/**
 * @summary The DECLARED config-path surface of one template — the union of its own declarations and
 * its sibling `configBase.mjs`, if one exists.
 *
 * The union, not the leaf set. `leaf({...})` — a leaf whose default is an object literal — classifies
 * as a live proxy rather than a primitive, so `logger` and `discussionDenylist` sit in `liveProxyPaths`
 * while being every bit as removable as their primitive siblings. Guarding only `primitiveLeafPaths`
 * would leave 8 declarations across the servers unwatched, and they are exactly the ones a reader
 * counting `leaf(` calls would expect to be covered.
 *
 * Reading the sibling base is what keeps this correct across the template/base split: whichever file a
 * declaration lives in, it is the same runtime surface, and a guard that watched only one file would
 * report a clean set for a leaf that merely moved out of view.
 *
 * @param {String} templatePath Absolute path to a `config.template.mjs`.
 * @returns {String[]} Sorted, de-duplicated declared paths.
 */
export function collectDeclaredConfigPaths(templatePath) {
    const kinds = {primitiveLeafPaths: new Set(), liveProxyPaths: new Set()};

    for (const file of templateFamilyFiles(templatePath)) {
        mergeKindsInto(kinds, collectConfigPathKindsFromSource(fs.readFileSync(file, 'utf8')));
    }

    return flattenKindPaths(kinds);
}

/**
 * @summary Builds the declared-path surface for every config template in the repo.
 * @param {Object} options={}
 * @param {String} [options.rootDir] Repo root.
 * @returns {Object} Repo-relative template path → sorted declared paths.
 */
export async function buildConfigLeafParitySnapshot({rootDir = ROOT_DIR} = {}) {
    const out = {};

    for (const file of walkImplementationRoots(rootDir, walkConfigTemplates)) {
        // The base is read THROUGH its template, never as a surface of its own: it declares no runtime
        // namespace, and listing it separately would double-count every path it contributes.
        if (path.basename(file) !== CONFIG_TEMPLATE_BASENAME) continue;

        const rel = normalizeFile(path.relative(rootDir, file));

        try {
            out[rel] = await collectDeclaredConfigPathsFromTemplate(file)
        } catch (error) {
            // A template that cannot be evaluated is NOT a path deletion: the collector could not
            // resolve the declaration form, and reporting its whole surface as GONE would be a
            // false statement about the diff. The reporter names this separately and never offers
            // --update-parity for it.
            out[rel] = {error: error?.message || String(error)}
        }
    }

    return out
}

/**
 * @summary Reads the committed `config-leaf-parity.json` document if present.
 * @param {String} [rootDir=ROOT_DIR] Repo root.
 * @returns {Object}
 */
function readParityDocument(rootDir = ROOT_DIR) {
    const snapshotPath = path.join(rootDir, CONFIG_LEAF_PARITY_REL);

    return fs.existsSync(snapshotPath) ? JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) : {};
}

/**
 * @summary Compares the live declared-path surface against the committed expectation.
 *
 * A dropped config leaf is silent at every gate and loud only at runtime, in a peer's process, as
 * `undefined` — so the expectation exists to make removal a REVIEWABLE act rather than an invisible
 * one. A deliberate removal updates the snapshot in the same commit; that diff is the review surface.
 *
 * Named paths, never counts. `106 → 105` tells nobody which leaf died, and a rename (one removed, one
 * added) nets to zero — which is precisely the refactor that would hide the loss.
 *
 * @param {Object} options={}
 * @param {String} [options.rootDir] Repo root.
 * @param {Object} [options.expectation] The committed snapshot; read from disk when omitted.
 * @returns {{added: Object, missing: Object, untracked: String[], vanished: String[]}}
 */
export async function detectConfigLeafParityViolations({rootDir = ROOT_DIR, expectation} = {}) {
    const document = expectation ?? readParityDocument(rootDir),
          expected = Object.fromEntries(Object.entries(document)
              .filter(([key]) => !key.startsWith('$'))),
          actual   = await buildConfigLeafParitySnapshot({rootDir}),
          result   = {added: {}, errors: {}, missing: {}, untracked: [], vanished: []};

    for (const [template, paths] of Object.entries(actual)) {
        if (paths && typeof paths === 'object' && !Array.isArray(paths) && paths.error) {
            result.errors[template] = paths.error;
            continue
        }

        if (!Object.hasOwn(expected, template)) {
            // A NEW template is not silently adopted: its whole surface would otherwise enter the
            // repo unreviewed, and the snapshot would bless it on first write.
            result.untracked.push(template);
            continue
        }

        const before  = new Set(expected[template]),
              after   = new Set(paths),
              missing = [...before].filter(configPath => !after.has(configPath)),
              added   = [...after].filter(configPath => !before.has(configPath));

        if (missing.length) result.missing[template] = missing.sort();
        if (added.length)   result.added[template]   = added.sort()
    }

    // A template that disappeared entirely — the failure the per-template diff cannot see, because it
    // iterates what still exists.
    result.vanished = Object.keys(expected).filter(template => !Object.hasOwn(actual, template)).sort();

    return result
}

/**
 * @summary Prints a config-leaf-parity failure as the exact paths that changed.
 * @param {Object} parity The {@link detectConfigLeafParityViolations} result.
 * @returns {void}
 */
function reportConfigLeafParity(parity) {
    const errorTemplates = Object.keys(parity.errors || {});

    console.error('[lint-config-template-ssot] config leaf parity FAILED');

    for (const template of errorTemplates) {
        console.error(`  ${template}: the collector could not RESOLVE this template's declaration form
    ${parity.errors[template]}
    This is not a path deletion: the gate cannot see through the form used, so no
    diff verdict is possible. Declare the subtree inline (or via leaf()), never widen the
    snapshot to hide it — --update-parity is deliberately not offered for this case.`);
    }

    for (const [entries, verb, sign] of [[parity.missing, 'GONE', '-'], [parity.added, 'ADDED', '+']]) {
        for (const [template, paths] of Object.entries(entries)) {
            console.error(`  ${template}: ${paths.length} declared path(s) ${verb}`);
            paths.forEach(configPath => console.error(`    ${sign} ${configPath}`));
        }
    }

    parity.untracked.forEach(template => console.error(`  ${template}: template is not in the parity snapshot`));
    parity.vanished.forEach(template => console.error(`  ${template}: template in the snapshot no longer exists`));

    console.error(`\nA config path reads \`undefined\` at runtime, in a peer's process, when it silently leaves
this surface — no other gate can see it.`);

    if (errorTemplates.length === 0) {
        console.error(`If the change is deliberate, record it:
    node ${SELF_REL_FILE} --update-parity
and commit the snapshot in the SAME commit, so the removal is reviewable.`);
    }
}

/**
 * @summary Resolves list-form, map-form, and YAML-merge Compose environments into one map.
 * @param {Object|Array|String|null} environment Compose environment declaration.
 * @param {Map<String,*>} [out] Accumulator.
 * @returns {Map<String,*>}
 */
export function collectComposeEnvironment(environment, out = new Map()) {
    if (Array.isArray(environment)) {
        environment.forEach(entry => collectComposeEnvironment(entry, out));
        return out;
    }

    if (typeof environment === 'string') {
        const sep = environment.indexOf('=');

        out.set(sep === -1 ? environment : environment.slice(0, sep), sep === -1 ? null : environment.slice(sep + 1));
        return out;
    }

    if (!environment || typeof environment !== 'object') return out;
    if (Object.hasOwn(environment, '<<')) collectComposeEnvironment(environment['<<'], out);

    for (const [env, value] of Object.entries(environment)) {
        if (env !== '<<') out.set(env, value);
    }

    return out;
}

/**
 * @summary Serializes scalar/CSV config defaults the same way Compose environment values arrive;
 * a `null` default is projected as the literal `null` (an unset leaf is a value an operator reads).
 * @param {*} value Config descriptor default.
 * @returns {String|undefined}
 */
function serializeConfigDefault(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return value.join(',');
    if (['boolean', 'number', 'string'].includes(typeof value)) return String(value);
}

/**
 * @summary Loads a parity-document policy section and reads each declared profile file on disk.
 * @param {Object} options
 * @param {String} options.rootDir Repo root.
 * @param {Object} [options.policy] Injected policy override.
 * @param {String} options.policyKey Key inside `config-leaf-parity.json`.
 * @param {String} options.unreadableKind Violation kind emitted when a profile file cannot be read or parsed.
 * @param {Function} [options.parseSource] Optional source parser (e.g. `loadYaml`).
 * @returns {{policy: Object|null, loaded: Object, violations: Object[]}}
 */
function loadPolicyProfiles({rootDir, policy, policyKey, unreadableKind, parseSource = source => source}) {
    const resolved = policy || readParityDocument(rootDir)[policyKey];

    if (!resolved) return {policy: null, loaded: {}, violations: []};

    const loaded     = {},
          violations = [];

    for (const file of Object.keys(resolved.profiles || {})) {
        try {
            loaded[file] = parseSource(fs.readFileSync(path.join(rootDir, file), 'utf8'));
        } catch (error) {
            violations.push({error: error?.message || String(error), file, kind: unreadableKind});
        }
    }

    return {policy: resolved, loaded, violations};
}

/**
 * @summary Compares parsed Compose profiles with declared config defaults and the committed census.
 *
 * This is deliberately a small deployment-boundary guard, not a general Compose evaluator:
 * interpolated values are deployment choices and therefore skipped; literal values are compared
 * with the owning config template, while retired/derived env names fail by policy.
 * @param {Object} options
 * @param {Object} options.policy Committed `$composeDefaultParity` policy.
 * @param {Object} options.composeDocuments Repo-relative Compose path to parsed YAML.
 * @param {Object} options.envDefaultsByTemplate Config template to env/default descriptor rows.
 * @returns {Array<Object>} Violations.
 */
export function detectComposeDefaultRestatementsFromDocuments({
    policy                = {},
    composeDocuments      = {},
    envDefaultsByTemplate = {}
} = {}) {
    const violations   = [],
          forbiddenEnv = policy.forbiddenEnv || {},
          environments = {};

    for (const [file, profile] of Object.entries(policy.profiles || {})) {
        const document = composeDocuments[file];

        if (!document) {
            violations.push({kind: 'compose-profile-missing', file});
            continue;
        }

        environments[file] = {};

        // Which declared exemptions this file actually needed. An exemption that never fires is not
        // harmless: the key it names has been removed, renamed, or has drifted off the default, and
        // the entry now silently licenses a future restatement nobody decided on. Exemptions are the
        // one part of a guard that never fails loudly on its own, so this is what expires them.
        const usedExemptions = new Set();

        // A defect in the POLICY is reported once per file/env, never once per service that happens to
        // restate the shared anchor. The exemption is declared per file and per env, so a blank reason
        // is one decision to repair — four byte-identical records for a four-service profile describes
        // the fan-out of the compose anchor rather than the size of the problem, and a reader counting
        // them would over-read the defect. `usedExemptions` bounds only the dormancy report below,
        // which is why this needs its own guard at the same file scope.
        const reportedUnreasoned = new Set();

        for (const [service, serviceConfig] of Object.entries(document.services || {})) {
            const environment = collectComposeEnvironment(serviceConfig?.environment);

            environments[file][service] = environment;

            for (const [env, value] of environment) {
                const rendered = value == null ? null : String(value);

                if (Object.hasOwn(forbiddenEnv, env)) {
                    violations.push({env, file, kind: 'derived-or-retired-env', reason: forbiddenEnv[env], service, value: rendered});
                    continue;
                }

                const template = profile.services?.[service],
                      rows     = envDefaultsByTemplate[template]?.[env] || [];

                if (!template || rendered == null || rendered.includes('${')) continue;

                const match = rows.find(row => serializeConfigDefault(row.default) === rendered);
                if (!match) continue;

                // A restatement that is DELIBERATE, named, and reasoned. The rule's subject is a second
                // declaration site that can silently drift from the config default — but a deployment
                // template naming the model it runs, or the provider serving a lane, is legitimate
                // operator documentation of an IDENTITY, and deleting it to satisfy a rule aimed at
                // tuning knobs trades a real artifact for a lint. The exemption is per-file and
                // per-env with a reason string, deliberately the same shape as `forbiddenEnv`: one
                // permits, one prohibits, and neither is allowed to be a bare list. An exemption that
                // cannot say why it exists is indistinguishable from the drift this rule catches.
                //
                // Marked used only where it SUPPRESSES a real match, never on the env's mere presence.
                // Presence-marking kept an exemption alive for a key that had drifted to a genuine
                // override — nothing left to exempt, the entry immortal, and silently ready to permit
                // the restatement again if the value ever drifted back.
                // The reason is checked for SUBSTANCE, not presence. `Object.hasOwn` alone accepted
                // `{NEO_MODEL: ''}` — an exemption that says nothing, which is precisely the state the
                // comment above calls indistinguishable from the drift this rule catches. The prose
                // carried the invariant and the check carried only half of it, so the escape hatch
                // false-greened on exactly the input the invariant was written to refuse.
                //
                // A blank or non-string reason is REPORTED rather than ignored: silently declining to
                // exempt would restore the rule but hide a malformed policy entry, leaving an operator
                // to debug a violation whose real cause is the exemption they thought they had written.
                if (Object.hasOwn(profile.exemptEnv || {}, env)) {
                    const reason = profile.exemptEnv[env];

                    if ((typeof reason !== 'string' || !reason.trim()) && !reportedUnreasoned.has(env)) {
                        reportedUnreasoned.add(env);
                        violations.push({configPath: match.configPath, env, file, kind: 'unreasoned-compose-default-exemption', reason});
                    }

                    // Counted as USED despite being rejected, so one malformed entry produces one
                    // violation naming its real cause rather than also tripping the dormant-exemption
                    // rule below. Two reports for one defect sends the reader to the wrong repair.
                    usedExemptions.add(env);
                    continue;
                }

                violations.push({configPath: match.configPath, env, file, kind: 'matches-config-default', service, value: rendered});
            }
        }

        for (const env of Object.keys(profile.exemptEnv || {})) {
            if (!usedExemptions.has(env)) {
                violations.push({env, file, kind: 'unused-compose-default-exemption', reason: profile.exemptEnv[env]});
            }
        }
    }

    const census = policy.census;

    if (census?.profile) {
        const actual = new Set(Object.values(environments[census.profile] || {})
                  .flatMap(environment => [...environment.keys()])
                  .filter(env => /^(?:NEO_|MCP_)/.test(env))),
              buckets    = [...(census.requiredDeploymentInputs || []), ...(census.optionalOverrides || []), ...(census.secrets || [])],
              expected   = new Set(buckets),
              duplicates = [...new Set(buckets.filter((env, index) => buckets.indexOf(env) !== index))],
              missing    = [...expected].filter(env => !actual.has(env)).sort(),
              unexpected = [...actual].filter(env => !expected.has(env)).sort();

        if (duplicates.length || missing.length || unexpected.length || actual.size !== census.remainingUniqueKeys) {
            violations.push({
                actualUniqueKeys  : actual.size,
                duplicates,
                expectedUniqueKeys: census.remainingUniqueKeys,
                file              : census.profile,
                kind              : 'census-drift',
                missing,
                unexpected
            });
        }
    }

    return violations;
}

/**
 * @summary Loads the committed Compose/default parity surface and returns violations.
 * @param {Object} [options]
 * @param {String} [options.rootDir] Repo root.
 * @param {Object} [options.policy] Injected policy.
 * @returns {Promise<Array<Object>>}
 */
export async function detectComposeDefaultRestatements({rootDir = ROOT_DIR, policy} = {}) {
    const {policy: resolved, loaded: composeDocuments, violations} = loadPolicyProfiles({
        rootDir,
        policy,
        policyKey     : COMPOSE_DEFAULT_PARITY_KEY,
        unreadableKind: 'compose-profile-unreadable',
        parseSource   : loadYaml
    });

    if (!resolved) return [];

    const envDefaultsByTemplate = {},
          templates             = new Set(Object.values(resolved.profiles || {})
              .flatMap(profile => Object.values(profile.services || {})));

    for (const template of templates) {
        envDefaultsByTemplate[template] = await buildConfigEnvDefaultsForTemplate({rootDir, template});
    }

    return [...violations, ...detectComposeDefaultRestatementsFromDocuments({
        composeDocuments, envDefaultsByTemplate, policy: resolved
    })];
}

const COMPOSE_VIOLATION_FORMATTERS = Object.freeze({
    'census-drift': v => [
        `  ${v.file}: census expected ${v.expectedUniqueKeys}, found ${v.actualUniqueKeys}`,
        v.missing.length && `    missing: ${v.missing.join(', ')}`,
        v.unexpected.length && `    unexpected: ${v.unexpected.join(', ')}`,
        v.duplicates.length && `    duplicate classifications: ${v.duplicates.join(', ')}`
    ],
    'matches-config-default'              : v => `  ${v.file} ${v.service}: ${v.env}=${v.value} matches ${v.configPath}`,
    'derived-or-retired-env'              : v => `  ${v.file} ${v.service}: ${v.env} is derived/retired — ${v.reason}`,
    'unreasoned-compose-default-exemption': v => `  ${v.file}: exemption for ${v.env} suppresses ${v.configPath} without saying why.
    recorded reason: ${JSON.stringify(v.reason)}
    An exemption that cannot say why it exists is indistinguishable from the drift this rule catches. Give it a non-empty rationale, or delete it and let the restatement be reported.`,
    'unused-compose-default-exemption': v => `  ${v.file}: exemption for ${v.env} never fired — the key is gone, renamed, or no longer equals its config default.
    recorded reason: ${v.reason}
    Drop the exemption, or fix the key it was meant to cover. A dormant exemption licenses a future restatement nobody decided on.`
});

/**
 * @summary Classifies a Compose source's projection of one clock leaf against its config default.
 *
 * ## Why a token search is not enough, and how it false-greens
 *
 * The first shape of this check asked only whether the env NAME appeared anywhere in the file. That
 * proves an identifier is present; it proves nothing about what an operator reads. Three shapes
 * passed it while publishing no usable information, and the middle one is the dangerous class:
 *
 * - a value that no longer matches the leaf (`"15000"` after the default moved to `20000`) — the
 *   comment is now confidently WRONG, which is worse than absent, because an operator trusts a
 *   number and only distrusts a blank;
 * - prose that merely names the variable (`# …_TIMEOUT_MS exists somewhere`);
 * - a contaminated token (`OLD_…_TIMEOUT_MS`), which slipped through because the earlier right-only
 *   boundary was justified by reasoning about SHORTER-vs-LONGER generated names and never
 *   considered a PREFIXED one.
 *
 * A documentation guard has to validate the information consumed, not the identifier carrying it,
 * or visibility drifts while enforcement stays green — the same operator-blindness this rule exists
 * to end, rebuilt one layer up.
 *
 * ## The canonical projection line
 *
 * Both boundaries are anchored, the line must be a COMMENT (never a live key — that is the sibling
 * rule's territory), the value must equal the current config default, and a trailing guidance
 * comment must be present and non-empty:
 *
 *     # NEO_X_TIMEOUT_MS: "15000"   # per-attempt ceiling, ONE single-input embed
 *
 * Requiring value-equality is what makes the projection self-invalidating: change the leaf and every
 * stale comment fails on the next run, so the documentation cannot rot silently.
 * One env name can bind more than one config path, so the accepted set is every row's default —
 * the same tolerance the sibling restatement rule applies, for the same reason: the projection is
 * correct if it names a value the leaf actually resolves to.
 * @param {String} source Raw Compose file text, comments included.
 * @param {String} env Environment variable name.
 * @param {Array<Object>} rows The leaf's `{configPath, default}` rows.
 * @returns {String|null} A violation kind, or `null` when the projection is valid.
 */
function classifyProjection(source, env, rows) {
    const
        expected = (rows || []).map(row => serializeConfigDefault(row.default)),
        line     = new RegExp(`^[^\\S\\n]*#[^\\S\\n]*(?<![A-Z0-9_])${env}(?![A-Z0-9_])[^\\S\\n]*:[^\\S\\n]*(\\S+?)[^\\S\\n]*(#[^\\n]*)?$`, 'm')
            .exec(source);

    if (!line) return 'unprojected-behavior-binding-clock';

    const [, rawValue, guidance] = line;

    if (!expected.includes(rawValue.replace(/^"|"$/g, ''))) return 'projection-default-mismatch';
    if (!guidance || !guidance.slice(1).trim())             return 'projection-missing-guidance';

    return null
}

/**
 * @summary Detects behavior-binding clock leaves that a covered Compose template never projects.
 *
 * ## Why this is the inverse of `detectComposeDefaultRestatements`, not a duplicate of it
 *
 * The sibling rule bans a Compose value that RESTATES a config default, because a restated default
 * is a second declaration site that silently pins the old number when the leaf changes. This rule
 * bans the opposite failure: a clock that binds real behavior and appears in the deployment file
 * NOWHERE, so an operator reading that file cannot see what governs the deployment. One says do not
 * duplicate the value; this one says do not hide the knob. Together they leave exactly one
 * declaration site and zero invisible clocks.
 *
 * Because the two rules pull in opposite directions, projection here is satisfied by a MENTION —
 * a commented line counts, a live assignment counts. That is deliberate: the commented form is what
 * lets a template document a clock without restating its default and tripping the sibling rule.
 * The match therefore runs against raw file text rather than parsed YAML, since a YAML parse drops
 * exactly the comments that carry the documentation.
 *
 * ## Scope is declared per profile, never inferred
 *
 * A blanket "every leaf must be projected" would flood a template with dozens of knobs irrelevant to
 * it, and a check that produces noise gets routed around within a week. So each profile names the env
 * NAMESPACES it is responsible for, and within those the `clockSuffixes` select the timing/retry
 * leaves mechanically — no semantic judgment at lint time. Widening coverage is a policy edit, which
 * keeps the decision reviewable instead of buried in a heuristic.
 * @param {Object} options
 * @param {Object} options.composeSources Raw file text keyed by repo-relative path.
 * @param {Object} options.envDefaultsByFile Env-name → config default, keyed by repo-relative path.
 * @param {Object} options.policy The `$behaviorBindingProjection` policy.
 * @returns {Array<Object>} Violations.
 */
export function detectUnprojectedBehaviorBindingClocksFromSources({composeSources, envDefaultsByFile, policy}) {
    const suffixes   = policy?.clockSuffixes || [],
          violations = [];

    for (const [file, profile] of Object.entries(policy?.profiles || {})) {
        const source = composeSources[file];
        if (typeof source !== 'string') continue;

        const defaults   = envDefaultsByFile[file] || {},
              namespaces = profile.namespaces || [];

        // The per-line trailing comment proves a line was annotated; it cannot prove the file still
        // explains what the knobs DO. Deleting every prose guidance block while leaving the one-line
        // annotations intact left this check green — visibility enforced down to the identifier and
        // the value, and silent about the only part an operator actually reads to make a decision.
        // The expected count is DECLARED per profile rather than inferred, so removing a block is a
        // policy edit someone reviews instead of a silent deletion.
        if (profile.guidanceMarker && profile.guidanceBlocks) {
            const found = source.split(profile.guidanceMarker).length - 1;

            if (found < profile.guidanceBlocks) {
                violations.push({
                    configDefault: `${found}/${profile.guidanceBlocks}`,
                    env          : profile.guidanceMarker,
                    file,
                    kind         : 'projection-guidance-blocks-missing'
                });
            }
        }

        for (const [env, rows] of Object.entries(defaults)) {
            if (!namespaces.some(ns => env.startsWith(ns)) || !suffixes.some(s => env.endsWith(s))) continue;

            const kind = classifyProjection(source, env, rows);

            if (kind) {
                violations.push({
                    configDefault: (rows || []).map(row => serializeConfigDefault(row.default)).join(' | '),
                    env, file, kind
                });
            }
        }
    }

    return violations;
}

/**
 * @summary Loads the behavior-binding projection surface and returns violations.
 * @param {Object} [options]
 * @param {String} [options.rootDir] Repo root.
 * @param {Object} [options.policy] Injected policy.
 * @returns {Promise<Array<Object>>}
 */
export async function detectUnprojectedBehaviorBindingClocks({rootDir = ROOT_DIR, policy} = {}) {
    const {policy: resolved, loaded: composeSources, violations} = loadPolicyProfiles({
        rootDir,
        policy,
        policyKey     : BEHAVIOR_BINDING_PROJECTION_KEY,
        unreadableKind: 'projection-profile-unreadable'
    });

    if (!resolved) return [];

    const envDefaultsByFile = {};

    for (const file of Object.keys(composeSources)) {
        envDefaultsByFile[file] = await buildConfigEnvDefaultsForTemplate({
            rootDir, template: resolved.profiles[file].template
        });
    }

    return [...violations, ...detectUnprojectedBehaviorBindingClocksFromSources({
        composeSources, envDefaultsByFile, policy: resolved
    })];
}

const PROJECTION_VIOLATION_FORMATTERS = Object.freeze({
    'unprojected-behavior-binding-clock': v => `  ${v.file}: ${v.env} binds behavior but is not projected
    fix: add   # ${v.env}: "${v.configDefault}"   # <plane-class guidance>
    (a COMMENT, never a live key — a live value equal to the default is the sibling rule's violation)`,
    'projection-default-mismatch': v => `  ${v.file}: ${v.env} is projected with a STALE value — config default is now ${v.configDefault}
    an operator reads this number and trusts it; a wrong projection is worse than none`,
    'projection-guidance-blocks-missing': v => `  ${v.file}: only ${v.configDefault} "${v.env}" blocks remain
    the per-line annotations survive deletion of the prose that explains the knobs; restore the block`,
    'projection-missing-guidance': v => `  ${v.file}: ${v.env} is projected without plane-class guidance
    add a trailing \`# …\` explaining what the knob does on a CPU-constrained vs GPU plane`
});

/**
 * @summary Maps imported config identifiers in one implementation file to config path kinds.
 * @param {Object} options
 * @param {String} [options.rootDir] Repo root.
 * @param {String} options.file Repo-relative file.
 * @param {String} options.source File source.
 * @returns {Map<String,{primitiveLeafPaths: Set<String>, liveProxyPaths: Set<String>}>}
 */
export async function buildConfigPathKindsByIdentifier({rootDir = ROOT_DIR, file, source} = {}) {
    const out = new Map();

    if (!file || !source) return out;

    for (const match of source.matchAll(/\bimport\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]*config\.mjs)['"]/g)) {
        const template = resolveConfigTemplatePath({rootDir, file, specifier: match[2]});

        if (template) out.set(match[1], await getConfigPathKindsForTemplate(template));
    }

    for (const match of source.matchAll(/\bimport\s*\{([^}]+)\}\s*from\s+['"]([^'"]*services\.mjs)['"]/g)) {
        for (const rawBinding of match[1].split(',')) {
            const binding = rawBinding.trim();
            if (!binding) continue;

            const [imported, alias] = binding.split(/\s+as\s+/),
                  rel               = SERVICE_EXPORT_CONFIG_TEMPLATE_REL[imported];

            if (rel) out.set(alias || imported, await getConfigPathKindsForTemplate(path.join(rootDir, rel)));
        }
    }

    if (!out.has('AiConfig')) {
        const rootTemplate = path.join(rootDir, 'ai/config.template.mjs');

        if (fs.existsSync(rootTemplate)) out.set('AiConfig', await getConfigPathKindsForTemplate(rootTemplate));
    }

    return out;
}

/**
 * @summary Detects module-load AiConfig primitive/formula leaf captures.
 *
 * Direct use-site reads remain valid. Namespace captures and object-valued leaf captures also remain
 * valid because later property reads go through live nested Provider proxies. This detector targets
 * primitive/formula leaves frozen at module evaluation time: a runtime
 * self-heal config mutation can be ignored by a stale closure. Function bodies and module-scope
 * functions that read AiConfig when invoked are intentionally out of scope.
 * @param {String} source File contents.
 * @param {Object} [options]
 * @param {Map<String,{primitiveLeafPaths: Set<String>, liveProxyPaths: Set<String>}>} [options.configPathKindsByIdentifier]
 * @returns {Array<{line: Number, kind: String, text: String}>}
 */
export function detectModuleScopeAiConfigCaptures(source, {configPathKindsByIdentifier = new Map()} = {}) {
    const violations = [];
    let   depth      = 0;

    source.split('\n').forEach((text, index) => {
        const trimmed = text.trim();

        if (depth === 0 && isPotentialModuleScopeConfigCapture(trimmed) &&
            shouldFlagModuleScopeCapture(trimmed, configPathKindsByIdentifier)
        ) {
            violations.push({line: index + 1, kind: 'module-scope-leaf-capture', text: trimmed});
        }

        for (const ch of stripStringsAndLineComment(text)) {
            if (ch === '{')      depth++;
            else if (ch === '}') depth = Math.max(0, depth - 1);
        }
    });

    return violations;
}

/**
 * @summary Checks whether a line can be a module-scope config capture before kind classification.
 * @param {String} trimmed Trimmed source line.
 * @returns {Boolean}
 */
function isPotentialModuleScopeConfigCapture(trimmed) {
    return Boolean(trimmed) && !isCommentLine(trimmed) && /\b(?:const|let|var)\b/.test(trimmed);
}

/**
 * @summary Decides whether a module-scope config capture freezes a primitive/formula leaf.
 * @param {String} trimmed Trimmed source line.
 * @param {Map<String,{primitiveLeafPaths: Set<String>, liveProxyPaths: Set<String>}>} configPathKindsByIdentifier
 * @returns {Boolean}
 */
function shouldFlagModuleScopeCapture(trimmed, configPathKindsByIdentifier) {
    const captures = readModuleScopeCapturePaths(trimmed, configPathKindsByIdentifier);

    return captures.some(({identifier, path: capturePath}) => {
        const kinds = configPathKindsByIdentifier.get(identifier);
        if (!kinds) return true;

        const key = capturePath.join('.');

        if (kinds.liveProxyPaths.has(key))     return false;
        if (kinds.primitiveLeafPaths.has(key)) return true;

        return ![...kinds.liveProxyPaths, ...kinds.primitiveLeafPaths].some(known => known.startsWith(`${key}.`));
    });
}

/**
 * @summary Extracts captured config paths from one module-scope declaration line.
 * @param {String} trimmed Trimmed source line.
 * @param {Map<String,{primitiveLeafPaths: Set<String>, liveProxyPaths: Set<String>}>} configPathKindsByIdentifier
 * @returns {Array<{identifier: String, path: String[]}>}
 */
function readModuleScopeCapturePaths(trimmed, configPathKindsByIdentifier) {
    const direct = trimmed.match(/\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*([A-Za-z_$][\w$]*)(?:\?\.|\.)((?:[A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*)/);

    if (direct) {
        return isConfigCaptureIdentifier(direct[1], configPathKindsByIdentifier)
            ? [{identifier: direct[1], path: direct[2].split('.')}]
            : [];
    }

    const destructured = trimmed.match(/\b(?:const|let|var)\s*\{([^}]+)\}\s*=\s*([A-Za-z_$][\w$]*)\b/);

    if (!destructured || !isConfigCaptureIdentifier(destructured[2], configPathKindsByIdentifier)) return [];

    return destructured[1]
        .split(',')
        .map(part => part.split('=')[0].split(':')[0].trim())
        .filter(prop => /^[A-Za-z_$][\w$]*$/.test(prop))
        .map(prop => ({identifier: destructured[2], path: [prop]}));
}

const KNOWN_CONFIG_IDENTIFIERS = new Set([
    'aiConfig', 'AiConfig', 'GH_Config', 'KB_Config', 'MC_Config',
    'Memory_Config', 'kbConfig', 'mcConfig', 'memoryCoreConfig'
]);

/**
 * @summary Checks whether an identifier is a config provider alias worth classifying.
 * @param {String} identifier Source identifier.
 * @param {Map<String,{primitiveLeafPaths: Set<String>, liveProxyPaths: Set<String>}>} configPathKindsByIdentifier
 * @returns {Boolean}
 */
function isConfigCaptureIdentifier(identifier, configPathKindsByIdentifier) {
    return configPathKindsByIdentifier.has(identifier) || KNOWN_CONFIG_IDENTIFIERS.has(identifier);
}

/**
 * @summary Removes quoted strings and line comments for brace-depth scanning.
 * @param {String} line Source line.
 * @returns {String}
 */
function stripStringsAndLineComment(line) {
    let out     = '',
        quote   = null,
        escaped = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];

        if (!quote && ch === '/' && line[i + 1] === '/') break;

        if (quote) {
            out    += ' ';
            quote   = !escaped && ch === quote ? null : quote;
            escaped = !escaped && ch === '\\';
            continue;
        }

        if (ch === '"' || ch === '\'' || ch === '`') {
            quote = ch;
            out  += ' ';
        } else {
            out += ch;
        }
    }

    return out;
}

/**
 * @summary Collects environment names owned by `leaf(default, env, type)` declarations.
 * @param {String} source Config source.
 * @returns {Set<String>} Declared environment names.
 */
export function collectConfigEnvNamesFromSource(source) {
    const names = new Set();

    walkAst(parseModule(source), node => {
        if (node.type !== 'CallExpression') return;

        const isLeaf = (node.callee?.type === 'Identifier' && node.callee.name === 'leaf') ||
            (node.callee?.type === 'MemberExpression' && !node.callee.computed && node.callee.property?.name === 'leaf');
        const envArg = isLeaf ? node.arguments?.[1] : null;

        if (envArg?.type === 'Literal' && typeof envArg.value === 'string' && envArg.value) {
            names.add(envArg.value);
        }
    });

    return names;
}

/**
 * @summary Builds the repository-wide set of env names already bound by AiConfig leaves.
 * @param {String} [rootDir] Repo root.
 * @returns {Set<String>} Declared environment names.
 */
export function collectDeclaredAiConfigEnvNames(rootDir = ROOT_DIR) {
    const names = new Set();

    walkImplementationRoots(rootDir, walkConfigTemplates).forEach(file => {
        collectConfigEnvNamesFromSource(fs.readFileSync(file, 'utf8')).forEach(name => names.add(name));
    });

    return names;
}

/**
 * @summary Classifies a source module as a thread entrypoint from executable ownership shape.
 *
 * A direct entry guard (`isEntryModule(import.meta.url)`, or a hand-rolled `process.argv[1]` /
 * `import.meta.url` comparison) or an unguarded top-level `main()` call is a
 * checkable execution boundary. File names are deliberately not authority: `Agent.mjs` and
 * `runAgent.mjs` differ by behaviour, not by a reader deciding that one name sounds entry-like.
 * @param {Object} options
 * @param {String} options.source Module source.
 * @param {Object} [options.ast] Parsed module.
 * @returns {Boolean}
 */
export function isThreadEntrypoint({source, ast = parseModule(source)}) {
    const callsMain = expression => {
        if (!expression) return false;
        if (expression.type === 'AwaitExpression' || expression.type === 'ChainExpression') {
            return callsMain(expression.argument ?? expression.expression);
        }
        if (expression.type !== 'CallExpression') return false;
        if (expression.callee?.type === 'Identifier' && expression.callee.name === 'main') return true;
        return expression.callee?.type === 'MemberExpression' && callsMain(expression.callee.object);
    };

    for (const statement of ast.body) {
        if (statement.type === 'ExpressionStatement' && callsMain(statement.expression)) return true;

        if (statement.type === 'IfStatement') {
            const condition = source.slice(statement.test.start, statement.test.end),
                  hasHelper = /\bisEntryModule\s*\(\s*import\s*\.\s*meta\s*\.\s*url\s*\)/.test(condition),
                  hasArgv   = /process\s*\.\s*argv\s*\[\s*1\s*]/.test(condition),
                  hasModule = /import\s*\.\s*meta\s*\.\s*url|fileURLToPath\s*\(\s*import\s*\.\s*meta\s*\.\s*url/.test(condition);

            if (hasHelper || (hasArgv && hasModule)) return true;
        }
    }

    return false;
}

/**
 * @summary Collects `process.env.NAME` / `process.env['NAME']` references from an AST subtree.
 * @param {Object} node AST subtree.
 * @returns {Set<String>} Environment names.
 */
function collectProcessEnvNames(node) {
    const out = new Set();

    walkAst(node, current => {
        if (current.type === 'MemberExpression' && current.object?.type === 'MemberExpression' &&
            current.object.object?.type === 'Identifier' && current.object.object.name === 'process' &&
            !current.object.computed && current.object.property?.name === 'env'
        ) {
            const name = current.computed ? current.property?.value : current.property?.name;

            if (typeof name === 'string' && name) out.add(name);
        }
    });

    return out;
}

/**
 * @summary Detects C1's module-evaluated competing-resolver shape in non-entrypoint modules.
 *
 * Import location is intentionally irrelevant. The violation requires an exported module-scope
 * value that re-reads an env name already owned by an AiConfig leaf; a bare `AiConfig` import
 * therefore stays green while `DEFAULT_DB_PATH = process.env.NEO_DB_PATH || ...; export
 * {DEFAULT_DB_PATH}` is red. An exported function that reads env only when invoked is not A1's
 * module-evaluation shape and remains outside C1.
 * @param {String} source Module source.
 * @param {Object} options
 * @param {Set<String>} options.configEnvNames Env names bound by AiConfig leaves.
 * @param {Object} [options.ast] Parsed module.
 * @returns {Array<{line: Number, kind: String, rule: String, binding: String, env: String, text: String}>}
 */
export function detectNonEntrypointConfigResolvers(
    source,
    {configEnvNames, ast = parseModule(source)} = {}
) {
    if (isThreadEntrypoint({source, ast})) return [];

    const {declarations, exportedNames} = collectTopLevelDeclarations(ast),
          byName                        = new Map(declarations
              .filter(item => item.id?.type === 'Identifier')
              .map(item => [item.id.name, item])),
          declaredNames                 = configEnvNames instanceof Set ? configEnvNames : new Set(),
          lines                         = source.split('\n'),
          violations                    = [];

    for (const binding of exportedNames) {
        const declaration = byName.get(binding);
        if (!declaration) continue;

        for (const env of collectProcessEnvNames(declaration.init)) {
            if (!declaredNames.has(env)) continue;

            const line = declaration.loc?.start?.line || 1;
            violations.push({
                line,
                kind: 'competing-config-resolver',
                rule: 'C1',
                binding,
                env,
                text: lines[line - 1]?.trim() || ''
            });
        }
    }

    return violations;
}

const MODULE_SCOPE_CAPTURE_RULE = Object.freeze({id: 'B2', detect: detectModuleScopeAiConfigCaptures});
const C1_RESOLVER_RULE          = Object.freeze({id: 'C1', detect: detectNonEntrypointConfigResolvers});
const TEST_CONFIG_RULES         = Object.freeze([
    Object.freeze({id: 'C3', detect: detectTestConfigOverlayImports}),
    Object.freeze({id: 'B1', detect: detectTestConfigProviderExports})
]);

/**
 * @summary AiConfig catalog rule objects executed by this guard.
 * @type {ReadonlyArray<Object>}
 */
export const ADR_0019_RULES = Object.freeze([
    INLINE_ENV_LEAF_RULE,
    ...AI_CONFIG_IMPLEMENTATION_RULES.filter(rule => /^[A-C]\d+$/.test(rule.id)),
    MODULE_SCOPE_CAPTURE_RULE,
    C1_RESOLVER_RULE,
    ...TEST_CONFIG_RULES
]);

const unwrapObjectFreeze = node =>
    node?.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    node.callee.object?.name === 'Object' &&
    node.callee.property?.name === 'freeze'
        ? node.arguments[0]
        : null;

/**
 * @summary Reads catalog ids from an exported array of executable rule objects.
 *
 * A detached string array is deliberately rejected. Every element must be an object carrying both
 * an `id` literal and the `pattern` or `detect` property the owning scanner invokes.
 * @param {String} source Guard module source.
 * @returns {String[]} Catalog ids in declaration order.
 */
export function collectCatalogRuleIdsFromSource(source) {
    const ast = parseModule(source);

    for (const statement of ast.body) {
        const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement,
              declarator  = declaration?.type === 'VariableDeclaration'
                  ? declaration.declarations.find(item => item.id?.name === 'ADR_0019_RULES')
                  : null;

        if (!declarator) continue;

        const expression = unwrapObjectFreeze(declarator.init) || declarator.init;

        if (expression?.type !== 'ArrayExpression') {
            throw new Error('ADR_0019_RULES must be an exported array of executable rule objects');
        }

        return expression.elements.map(element => {
            const frozenObj = unwrapObjectFreeze(element);

            if (frozenObj?.type !== 'ObjectExpression') {
                throw new Error('ADR_0019_RULES entries must be Object.freeze({...}) rule objects');
            }

            const properties = frozenObj.properties,
                  idProperty = properties.find(property => property.key?.name === 'id'),
                  executable = properties.some(property => ['pattern', 'detect'].includes(property.key?.name));

            if (idProperty?.value?.type !== 'Literal' || typeof idProperty.value.value !== 'string' || !executable) {
                throw new Error('Each ADR_0019_RULES object requires a string id plus pattern/detect');
            }

            return idProperty.value.value;
        });
    }

    throw new Error('Guard source does not export ADR_0019_RULES');
}

/**
 * @summary Builds the named guard registry consumed by the catalog's two-way ownership check.
 * @param {Object} [options] Injectable rule arrays/sources for mutation tests.
 * @returns {Map<String,Set<String>>} Guard name to enforced catalog ids.
 */
export function createAdr0019GuardRegistry({
    antipatternRules,
    antipatternSource  = fs.readFileSync(ANTIPATTERN_GUARD_FILE, 'utf8'),
    testMutationRules,
    testMutationSource = fs.readFileSync(TEST_MUTATION_GUARD_FILE, 'utf8'),
    configSsotRules    = ADR_0019_RULES
} = {}) {
    const idsOf = (rules, source) => new Set(rules ? rules.map(rule => rule.id) : collectCatalogRuleIdsFromSource(source));

    return new Map([
        ['check-aiconfig-antipatterns',  idsOf(antipatternRules, antipatternSource)],
        ['check-aiconfig-test-mutation', idsOf(testMutationRules, testMutationSource)],
        ['lint-config-template-ssot',    idsOf(configSsotRules)]
    ]);
}

/**
 * @summary Parses the AiConfig catalog ids and machine-owned enforcement tags.
 * @param {String} source ADR source.
 * @returns {Array<{id: String, tag: String, guards: String[], unenforced: Boolean, line: Number}>}
 */
export function parseAdr0019CatalogRows(source) {
    const rows      = [];
    let   inCatalog = false;

    source.split('\n').forEach((line, index) => {
        if (/^## 3\.\s/.test(line)) {
            inCatalog = true;
            return;
        }
        if (inCatalog && /^### Group D\/E\b/.test(line)) {
            inCatalog = false;
            return;
        }
        if (!inCatalog || !/^\|/.test(line)) return;

        const cells = line.split(/(?<!\\)\|/),
              id    = cells.length >= 5 ? cells[1].match(/\b([A-C]\d+)\b/)?.[1] : null;
        if (!id) return;

        const tag          = cells[3].trim(),
              guardedMatch = tag.match(/\[guarded:\s*([^\]]+)\]/),
              unenforced   = /\[unenforced(?::[^\]]+)?\]/.test(tag),
              guards       = guardedMatch
                  ? guardedMatch[1].split(',').map(value => value.trim()).filter(Boolean)
                  : [];

        rows.push({id, tag, guards, unenforced, line: index + 1});
    });

    return rows;
}

/**
 * @summary Validates the catalog's tag-to-executable-rule relation in both directions.
 *
 * A tagged guard must execute the named id (no overstatement), and every executable catalog id
 * must name that guard in the ADR (no understatement). `[unenforced: reason]` is the explicit
 * negative state; a live/proposed/file tag with neither state is rejected as unverifiable prose.
 * @param {Object} options
 * @param {String} options.adrSource ADR source.
 * @param {Map<String,Set<String>>} [options.guardRegistry] Injectable guard registry.
 * @returns {{rows: Object[], violations: Object[]}}
 */
export function validateAdr0019GuardOwnership({
    adrSource,
    guardRegistry = createAdr0019GuardRegistry()
}) {
    const rows       = parseAdr0019CatalogRows(adrSource),
          rowsById   = new Map(),
          violations = [],
          add        = (id, kind, extra) => violations.push({id, kind, ...extra});

    for (const row of rows) {
        if (rowsById.has(row.id)) {
            add(row.id, 'duplicate-row', {line: row.line});
            continue;
        }
        rowsById.set(row.id, row);

        if (row.guards.length === 0 && !row.unenforced) add(row.id, 'unverifiable-tag', {line: row.line, tag: row.tag});

        for (const guard of row.guards) {
            const ids = guardRegistry.get(guard);

            if (!ids || !ids.has(row.id)) {
                add(row.id, !ids ? 'unknown-guard' : 'overstates-enforcement', {guard, line: row.line});
            }
        }

        if (row.unenforced) {
            for (const [guard, ids] of guardRegistry) {
                if (ids.has(row.id)) add(row.id, 'understates-enforcement', {guard, line: row.line});
            }
        }
    }

    for (const [guard, ids] of guardRegistry) {
        for (const id of ids) {
            const row = rowsById.get(id);

            if (!row)                              add(id, 'guard-id-missing-from-adr', {guard});
            else if (!row.guards.includes(guard))  add(id, 'understates-enforcement', {guard, line: row.line});
        }
    }

    return {rows, violations};
}

/**
 * @summary Reads the AiConfig decision catalog and applies two-way guard-ownership validation.
 * @param {Object} [options]
 * @param {String} [options.rootDir] Repo root.
 * @param {String} [options.adrSource] Injected ADR source.
 * @param {Map<String,Set<String>>} [options.guardRegistry] Injectable registry.
 * @returns {{rows: Object[], violations: Object[]}}
 */
export function lintAdr0019GuardOwnership({
    rootDir   = ROOT_DIR,
    adrSource = fs.readFileSync(path.join(rootDir, ADR_0019_REL_FILE), 'utf8'),
    guardRegistry
} = {}) {
    return validateAdr0019GuardOwnership({adrSource, guardRegistry});
}

const implementationViolationKey = row => `${row.file}::${row.kind}::${row.text}`;

/**
 * @summary Loads `{file, source}` records from injected test fixtures or a directory walk.
 * @param {Object} options
 * @param {String} options.rootDir Repo root.
 * @param {Array<{file: String, source: String}>} [options.files] Injected file records (test seam).
 * @param {Function} options.collectPaths Returns absolute paths under `rootDir` when `files` is omitted.
 * @param {Function} [options.filter] Optional predicate on repo-relative `file` applied to both injected and walked records.
 * @returns {Array<{file: String, source: String}>}
 */
function loadLintRecords({rootDir, files, collectPaths, filter}) {
    if (files) return filter ? files.filter(({file}) => filter(file)) : files;

    return collectPaths(rootDir)
        .map(abs => ({abs, file: normalizeFile(path.relative(rootDir, abs))}))
        .filter(({file}) => !filter || filter(file))
        .map(({abs, file}) => ({file, source: fs.readFileSync(abs, 'utf8')}));
}

const loadImplementationRecords = (rootDir, files) => loadLintRecords({
    rootDir,
    files,
    collectPaths: walkImplementationRoots,
    filter      : shouldScanAiConfigImplementation
});

const collectRecordHits = (records, detect) => records.flatMap(record =>
    detect(record).map(hit => ({file: record.file, ...hit}))
);

/**
 * @summary Partitions live violations against a frozen baseline into new and stale-baseline sets.
 * @param {Object[]} violations Live violations.
 * @param {ReadonlyArray<Object>} baseline Expected baseline rows.
 * @param {Function} keyOf Maps a violation or baseline row to its stable identity key.
 * @returns {{violations: Object[], newViolations: Object[], staleBaseline: Object[]}}
 */
function partitionBaselineViolations(violations, baseline, keyOf) {
    const baselineKeys  = new Set(baseline.map(keyOf)),
          violationKeys = new Set(violations.map(keyOf));

    return {
        violations,
        newViolations: violations.filter(v => !baselineKeys.has(keyOf(v))),
        staleBaseline: baseline.filter(b => !violationKeys.has(keyOf(b)))
    };
}

/**
 * @summary Core lint: scans config templates and partitions inline-env leaf defaults into
 * baselined, new (unbaselined), and stale-baseline sets.
 * @param {Object} [options]
 * @param {String} [options.rootDir] Repo root.
 * @param {Array<{file: String, source: String}>} [options.files] Injected file records (test seam).
 * @param {ReadonlyArray<Object>} [options.baseline] Baseline rows.
 * @returns {{violations: Object[], newViolations: Object[], staleBaseline: Object[]}}
 */
export function lintConfigTemplateSsot({rootDir = ROOT_DIR, files, baseline = BASELINE} = {}) {
    const records = loadLintRecords({rootDir, files, collectPaths: dir => walkImplementationRoots(dir, walkConfigTemplates)});

    return partitionBaselineViolations(
        collectRecordHits(records, ({source}) => INLINE_ENV_LEAF_RULE.detect(source)),
        baseline,
        row => `${row.file}::${row.env}`
    );
}

/**
 * @summary Scans Brain implementation files for mechanical AiConfig SSOT hits.
 * @param {Object} [options]
 * @param {String} [options.rootDir] Repo root.
 * @param {Array<{file: String, source: String}>} [options.files] Injected file records (test seam).
 * @param {ReadonlyArray<Object>} [options.baseline] Baseline rows.
 * @returns {{violations: Object[], newViolations: Object[], staleBaseline: Object[]}}
 */
export function lintAiConfigImplementationSsot({rootDir = ROOT_DIR, files, baseline = AI_CONFIG_IMPLEMENTATION_BASELINE} = {}) {
    return partitionBaselineViolations(
        collectRecordHits(loadImplementationRecords(rootDir, files), ({source}) => detectAiConfigImplementationViolations(source)),
        baseline,
        implementationViolationKey
    );
}

/**
 * @summary Scans Brain implementation files for module-scope AiConfig leaf captures.
 * @param {Object} [options]
 * @param {String} [options.rootDir] Repo root.
 * @param {Array<{file: String, source: String}>} [options.files] Injected file records (test seam).
 * @param {ReadonlyArray<Object>} [options.baseline] Baseline rows.
 * @returns {{violations: Object[], newViolations: Object[], staleBaseline: Object[]}}
 */
export async function lintAiConfigModuleScopeCaptures({rootDir = ROOT_DIR, files, baseline = AI_CONFIG_MODULE_SCOPE_BASELINE} = {}) {
    const violations = [];

    for (const {file, source} of loadImplementationRecords(rootDir, files)) {
        const configPathKindsByIdentifier = await buildConfigPathKindsByIdentifier({rootDir, file, source});

        for (const hit of MODULE_SCOPE_CAPTURE_RULE.detect(source, {configPathKindsByIdentifier})) {
            violations.push({file, ...hit});
        }
    }

    return partitionBaselineViolations(violations, baseline, implementationViolationKey);
}

/**
 * @summary Scans non-entrypoint modules for exported resolvers that compete with AiConfig leaves.
 * @param {Object} [options]
 * @param {String} [options.rootDir] Repo root.
 * @param {Array<{file: String, source: String}>} [options.files] Injected implementation records.
 * @param {Set<String>} [options.configEnvNames] Injected leaf-owned env set.
 * @returns {{violations: Object[]}}
 */
export function lintNonEntrypointConfigResolvers({
    rootDir        = ROOT_DIR,
    files,
    configEnvNames = collectDeclaredAiConfigEnvNames(rootDir)
} = {}) {
    return {
        violations: collectRecordHits(
            loadImplementationRecords(rootDir, files),
            ({source}) => C1_RESOLVER_RULE.detect(source, {configEnvNames})
        )
    };
}

/**
 * @summary Scans the Playwright tree for config-authority violations: executable imports of
 * repo-owned ignored overlays and module-evaluated exports derived from canonical Providers.
 * This rule is target-zero by construction: there is no baseline or file allowlist.
 * @param {Object} [options]
 * @param {String} [options.rootDir] Repo root.
 * @param {Array<{file: String, source: String}>} [options.files] Injected test records.
 * @returns {{violations: Object[]}}
 */
export function lintTestConfigAuthority({rootDir = ROOT_DIR, files} = {}) {
    const records = loadLintRecords({rootDir, files, collectPaths: dir => walkMjsFiles(path.join(dir, TEST_SCAN_ROOT_REL))});

    return {
        violations: records.flatMap(({file, source}) => {
            const ast = parseModule(source);

            return TEST_CONFIG_RULES.flatMap(rule =>
                rule.detect(source, {file, rootDir, ast}).map(hit => ({...hit, rule: rule.id}))
            );
        })
    };
}

const FIX_HINT = 'Move env access into the leaf env-var-name argument — leaf(default, \'ENV_VAR\', type) — ' +
    'and relocate any UNIT_TEST_MODE branch to the test layer (the test-unit npm script shell env). ' +
    'Authority: the AiConfig reactive Provider SSOT decision record (issue #12451).';
const AI_CONFIG_FIX_HINT = 'Read resolved AiConfig leaves inline at the use site; local Provider subtree references are OK. ' +
    'Do not export config values, pass config-shaped objects through consumers, add hidden defaults/type coercions, ' +
    'or add defensive optional chaining unless the code names an ADR-19-sanctioned boundary. Authority: ADR 0019.';
const AI_CONFIG_MODULE_SCOPE_FIX_HINT = 'Do not freeze primitive/formula Provider leaves at module load. ' +
    'Read the leaf at the use site, or document an existing frozen primitive leaf in AI_CONFIG_MODULE_SCOPE_BASELINE ' +
    'as explicit #14239 burndown debt. Namespace and object-valued leaf captures stay live through nested Provider ' +
    'proxies and must not be baselined as violations. Authority: #14239 + ADR 0019.';
const TEST_CONFIG_OVERLAY_FIX_HINT = 'Tests resolve committed config templates, never repo-local ignored overlays. ' +
    'Import config.template.mjs directly; the Playwright resolver covers transitive production imports. ' +
    'Config-materialization probes must execute overlays only inside disposable child repositories. ' +
    'Read reactive Providers directly at each assertion/use site; do not export frozen snapshots, derived defaults, ' +
    'or the Provider itself as a second test authority. Authority: ADR 0019 B1/C3.';
const C1_FIX_HINT            = 'Read the AiConfig leaf at the use site. A non-entrypoint must not export a second resolver for an env the leaf already owns (ADR 0019 C1).';
const ADR_OWNERSHIP_FIX_HINT = 'Each §3 row must use `[guarded: <guard>]` for executable rule objects or `[unenforced: <reason>]`; declarations and tags must agree both ways.';

const formatFileLineDetail       = (v, suffix) => [`- ${v.file}:${v.line}${suffix}`, `    ${v.text}`];
const formatGenericFileViolation = v => `  ${v.file}: ${v.kind}${v.error ? ` — ${v.error}` : ''}`;
const formatKindViolation        = v => formatFileLineDetail(v, `  (${v.kind})`);
const formatStaleKindRow         = b => `- ${b.file}::${b.kind}::${b.text}  (${b.ticket})`;

/**
 * @summary Prints one non-empty violation or stale-baseline group in the canonical CLI format.
 * @param {Object[]} items Entries to report (no-op when empty).
 * @param {Object} options
 * @param {String} [options.header] Exact header line; when omitted, formats `[lint-config-template-ssot] FAILED - <count> <label>:\n`.
 * @param {String} [options.label] Pluralized failure label used when `header` is omitted.
 * @param {Function} options.formatItem Formats one entry into a line string or array of lines (falsy entries skipped).
 * @param {String} [options.hint] Optional trailing remediation paragraph.
 * @returns {void}
 */
function reportViolationGroup(items, {header, label, formatItem, hint}) {
    if (items.length === 0) return;

    console.error(header ?? `[lint-config-template-ssot] FAILED - ${items.length} ${label}:\n`);

    for (const item of items) {
        const formatted = formatItem(item);

        (Array.isArray(formatted) ? formatted.filter(Boolean) : [formatted]).forEach(line => console.error(line));
    }

    if (hint)        console.error(`\n${hint}\n`);
    else if (!header) console.error('');
}

/**
 * @summary CLI wrapper. Returns an exit code (0 clean, 1 on new violations or stale baseline rows).
 * @param {Object} [options] Forwarded to {@link lintConfigTemplateSsot}.
 * @returns {{exitCode: Number, violations: Object[], newViolations: Object[], staleBaseline: Object[], testConfig: Object, c1Resolvers: Object, adrOwnership: Object}}
 */
export async function runLint(options = {}) {
    const {
              rootDir = ROOT_DIR, files, baseline, implementationFiles, implementationBaseline,
              moduleScopeFiles, moduleScopeBaseline, testConfigFiles, c1Files, configEnvNames,
              adrSource, guardRegistry
          }                        = options,
          result                   = lintConfigTemplateSsot({rootDir, files, baseline}),
          implementationResult     = lintAiConfigImplementationSsot({rootDir, files: implementationFiles, baseline: implementationBaseline}),
          moduleScopeResult        = await lintAiConfigModuleScopeCaptures({rootDir, files: moduleScopeFiles, baseline: moduleScopeBaseline}),
          c1Result                 = lintNonEntrypointConfigResolvers({rootDir, files: c1Files, configEnvNames}),
          testConfigResult         = lintTestConfigAuthority({rootDir, files: testConfigFiles}),
          adrOwnershipResult       = lintAdr0019GuardOwnership({rootDir, adrSource, guardRegistry}),
          parityResult             = await detectConfigLeafParityViolations({rootDir}),
          composeDefaultViolations = await detectComposeDefaultRestatements({rootDir}),
          projectionViolations     = await detectUnprojectedBehaviorBindingClocks({rootDir}),
          {violations, newViolations, staleBaseline} = result,
          hasParityFailures = [parityResult.missing, parityResult.added, parityResult.errors || {}].some(o => Object.keys(o).length > 0) ||
              parityResult.untracked.length > 0 || parityResult.vanished.length > 0,
          failureGroups = [
              [newViolations, 'new inline process.env read(s) in a leaf default',
                  v => formatFileLineDetail(v, v.env ? `  (${v.env})` : ''), FIX_HINT],
              [staleBaseline, 'baseline row(s) no longer match a live violation (reshape landed — remove the row)',
                  b => `- ${b.file}::${b.env}  (${b.ticket})`],
              [implementationResult.newViolations, 'new AiConfig implementation SSOT violation(s)',
                  formatKindViolation, AI_CONFIG_FIX_HINT],
              [implementationResult.staleBaseline, 'AiConfig implementation baseline row(s) no longer match live code (cleanup landed — remove the row)',
                  formatStaleKindRow],
              [moduleScopeResult.newViolations, 'new module-scope AiConfig capture(s)',
                  formatKindViolation, AI_CONFIG_MODULE_SCOPE_FIX_HINT],
              [moduleScopeResult.staleBaseline, 'module-scope AiConfig baseline row(s) no longer match live code (cleanup landed — remove the row)',
                  formatStaleKindRow],
              [c1Result.violations, 'non-entrypoint competing config resolver(s)',
                  v => formatFileLineDetail(v, `  (${v.rule}/${v.env})`), C1_FIX_HINT],
              [testConfigResult.violations, 'test config-authority violation(s)',
                  v => formatFileLineDetail(v, `:${v.column}  (${v.kind})`), TEST_CONFIG_OVERLAY_FIX_HINT],
              [adrOwnershipResult.violations, 'ADR-0019 catalog ownership mismatch(es)',
                  v => `- ${v.id}${v.guard ? ` / ${v.guard}` : ''}: ${v.kind}${v.line ? ` (ADR line ${v.line})` : ''}`, ADR_OWNERSHIP_FIX_HINT]
          ],
          summary = {
              ...result,
              implementation : implementationResult,
              moduleScope    : moduleScopeResult,
              c1Resolvers    : c1Result,
              testConfig     : testConfigResult,
              adrOwnership   : adrOwnershipResult,
              composeDefaults: {violations: composeDefaultViolations}
          };

    if (hasParityFailures) reportConfigLeafParity(parityResult);

    for (const [items, header, formatters] of [
        [composeDefaultViolations, '[lint-config-template-ssot] Compose default parity FAILED', COMPOSE_VIOLATION_FORMATTERS],
        [projectionViolations,     '[lint-config-template-ssot] Behavior-binding clock projection FAILED', PROJECTION_VIOLATION_FORMATTERS]
    ]) {
        reportViolationGroup(items, {header, formatItem: v => (formatters[v.kind] || formatGenericFileViolation)(v)});
    }

    const hasFailures = hasParityFailures || composeDefaultViolations.length > 0 || projectionViolations.length > 0 ||
        failureGroups.some(([items]) => items.length > 0);

    if (!hasFailures) {
        console.log(`[lint-config-template-ssot] OK - ${violations.length} inline-env leaf default(s), ${implementationResult.violations.length} AiConfig implementation SSOT hit(s), ${moduleScopeResult.violations.length} module-scope AiConfig capture(s), ${c1Result.violations.length} C1 competing resolver(s), ${testConfigResult.violations.length} test config-authority violation(s), ${adrOwnershipResult.violations.length} ADR ownership mismatch(es), all baselined or target-zero.`);
        return {exitCode: 0, ...summary, projection: {violations: projectionViolations}};
    }

    for (const [items, label, formatItem, hint] of failureGroups) {
        reportViolationGroup(items, {label, formatItem, hint});
    }

    return {exitCode: 1, ...summary};
}

const HELP_TEXT = `Usage: node ai/scripts/lint/lint-config-template-ssot.mjs

Fails when a config.template.mjs leaf default reads process.env inline
(outside the BASELINE), when a BASELINE row no longer matches a violation,
when ai/ or src/ implementation code adds mechanical ADR-19 AiConfig SSOT violations,
when ai/ or src/ implementation code adds module-scope AiConfig leaf captures,
when a non-entrypoint exports a competing resolver for an AiConfig-owned env,
when ADR-0019 catalog tags disagree with executable guard rule objects,
when test code imports an ignored overlay / exports a config-template-derived authority,
when Compose restates a config default / derived-retired env,
or when a declared config path leaves a template surface without updating the snapshot.

  --update-parity   rewrite the config-leaf-parity snapshot from the live templates`;

async function main() {
    const arg = process.argv[2];

    if (arg === '--help' || arg === '-h') {
        console.log(HELP_TEXT);
        process.exit(0);
    }

    if (arg === '--update-parity') {
        // Deliberately NOT a --fix: this rewrites the record of what the repo declares, so it must be
        // an explicit act whose diff a reviewer reads. A flag that silently reconciled on every lint
        // run would turn the guard into a rubber stamp for the exact removal it exists to catch.
        const
            parityPath = path.join(ROOT_DIR, CONFIG_LEAF_PARITY_REL),
            current    = readParityDocument(ROOT_DIR),
            reserved   = Object.fromEntries(Object.entries(current).filter(([key]) => key.startsWith('$'))),
            snapshot   = await buildConfigLeafParitySnapshot(),
            total      = Object.values(snapshot).reduce((sum, paths) => sum + (Array.isArray(paths) ? paths.length : 0), 0);

        if (Object.values(snapshot).some(paths => !Array.isArray(paths))) {
            console.error('[lint-config-template-ssot] parity update REFUSED: at least one template could not be resolved (see errors above) — the snapshot would record an unverifiable surface. Resolve the declaration form first.');
            process.exit(1);
        }

        fs.writeFileSync(parityPath, `${JSON.stringify({...reserved, ...snapshot}, null, 4)}\n`);
        console.log(`[lint-config-template-ssot] parity snapshot updated: ${Object.keys(snapshot).length} template(s), ${total} declared path(s).`);
        console.log('Commit it in the SAME commit as the change it records.');
        process.exit(0);
    }

    const {exitCode} = await runLint();
    process.exit(exitCode);
}

if (isEntryModule(import.meta.url)) {
    main();
}
