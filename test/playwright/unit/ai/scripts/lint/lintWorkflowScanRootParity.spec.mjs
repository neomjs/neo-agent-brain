import {test, expect} from '@playwright/test';
import fs             from 'fs-extra';
import * as yaml      from 'js-yaml';
import path           from 'node:path';

import {SCAN_SURFACE as ADR_STATUS_SURFACE}             from '../../../../../../ai/scripts/lint/lint-adr-status.mjs';
import {SCAN_SURFACE as CONFIG_TEMPLATE_SURFACE}        from '../../../../../../ai/scripts/lint/lint-config-template-ssot.mjs';
import {SCAN_SURFACE as IDENTITY_ROOTS_IMPORTS_SURFACE} from '../../../../../../ai/scripts/lint/lint-identity-roots-imports.mjs';
import {SCAN_SURFACE as MCP_LOCATION_SURFACE}           from '../../../../../../ai/scripts/lint/lint-mcp-test-locations.mjs';
import {SCAN_SURFACE as NPM_ENTRYPOINTS_SURFACE}        from '../../../../../../ai/scripts/lint/lint-npm-script-entrypoints.mjs';
import {SCAN_SURFACE as PUBLIC_DOCS_SURFACE}            from '../../../../../../ai/scripts/lint/lint-public-docs.mjs';
import {SCAN_SURFACE as RETRY_BOUNDS_SURFACE}           from '../../../../../../ai/scripts/lint/lint-retry-bounds.mjs';
import {SCAN_SURFACE as SCRIPT_PLANE_SURFACE}           from '../../../../../../ai/scripts/lint/lint-script-plane.mjs';

/**
 * @summary The scanned ⊆ watched invariant for path-filtered lint workflows, as a mechanical fact.
 *
 * Every path-filtered lint workflow and the lint it runs are two hand-maintained copies of one
 * fact: which files can change the lint's verdict. When they diverge, nothing red exists at the
 * moment of divergence — an introducing PR lands ungated and the NEXT unrelated run turns red
 * (late, misattributed enforcement: the guard present, correct, and never run). This spec is the
 * always-on tooth: the unit lane runs on every PR, so the divergence itself becomes the red.
 *
 * Enforcement model:
 * - `imported` registry entries take the lint's own exported scan surface as SSOT — a lint that
 *   gains a scan root widens its exported surface in the same edit, and an unwidened workflow
 *   filter fails here without any registry change.
 * - `declared` entries carry the surface as reviewed constants beside the lint's name, verified
 *   against the lint's source at registration; converting them to `imported` is the follow-up path.
 * - The completeness walk derives the workflow set from `.github/workflows/*-lint.yml`: a new
 *   path-filtered lint workflow must register the lints it runs here or this spec fails; a registry
 *   entry whose workflow disappeared fails as stale.
 * - Coverage is asserted on representative sample paths generated from each surface glob (deep and
 *   shallow), matched against the workflow's patterns per trigger with GitHub-Actions glob
 *   semantics ('**' spans zero or more segments). A trigger without a `paths` filter is covered by
 *   construction — it always runs.
 * - Reproducibility inputs are part of the surface: a registered lint's workflow must also watch the
 *   lint's script and the workflow file itself.
 */

const ROOT_DIR      = path.resolve(process.cwd());
const WORKFLOWS_DIR = path.join(ROOT_DIR, '.github/workflows');

/**
 * The registry: one entry per lint that a path-filtered lint workflow runs.
 *
 * `workflow` is the `*-lint.yml` file whose triggers must re-run the lint; several lints share one.
 * `surface` lists every glob (or literal file) whose changes can change the lint's verdict.
 * `scriptRel` is the lint implementation the workflow executes (a verdict input by definition).
 * `source` marks whether the surface is imported from the lint (SSOT) or declared here.
 */
const REGISTRY = Object.freeze({
    'Script Plane Lint': {
        workflow : 'brain-lint.yml',
        scriptRel: 'ai/scripts/lint/lint-script-plane.mjs',
        source   : 'imported',
        surface  : SCRIPT_PLANE_SURFACE
    },
    'Config Template SSOT Lint': {
        workflow : 'brain-lint.yml',
        scriptRel: 'ai/scripts/lint/lint-config-template-ssot.mjs',
        source   : 'imported',
        surface  : CONFIG_TEMPLATE_SURFACE
    },
    'Identity Vocabulary Lint': {
        workflow : 'brain-lint.yml',
        scriptRel: 'ai/scripts/lint/lint-identity-vocabulary.mjs',
        source   : 'declared',
        surface  : ['ai/mcp/server/*/openapi.yaml']
    },
    'MCP Test Location Lint': {
        workflow : 'brain-lint.yml',
        scriptRel: 'ai/scripts/lint/lint-mcp-test-locations.mjs',
        source   : 'imported',
        surface  : MCP_LOCATION_SURFACE
    },
    'Public Documentation Manifest Lint': {
        workflow : 'brain-lint.yml',
        scriptRel: 'ai/scripts/lint/lint-public-docs.mjs',
        source   : 'imported',
        surface  : PUBLIC_DOCS_SURFACE
    },
    // Its categories scan any file under `ai/` (`openapi.yaml` included), plus `ACTIVE_ANTIGRAVITY_ROOTS` and
    // `RETIRED_ACTIVE_PATHS`. The untracked ones stay listed because a PR can add them.
    'Retired Primitives Check': {
        workflow : 'brain-lint.yml',
        scriptRel: 'ai/scripts/diagnostics/check-retired-primitives.mjs',
        source   : 'declared',
        surface  : [
            '.agents/ANTIGRAVITY_RULES.md',
            '.gemini/concepts/**',
            '.gemini/settings.template.json',
            '.github/AI_QUICK_START.md',
            '.gitignore',
            '.npmignore',
            'ai/**',
            'learn/agentos/tooling/**'
        ]
    },
    'OpenAPI Service Parity Lint': {
        workflow : 'brain-lint.yml',
        scriptRel: 'ai/scripts/lint/lint-openapi-service-parity.mjs',
        source   : 'declared',
        surface  : [
            'ai/mcp/ToolService.mjs',
            'ai/mcp/server/**/*.mjs',
            'ai/mcp/server/**/openapi.yaml',
            'ai/scripts/diagnostics/mcpHandlerSignatureCensus.mjs',
            'ai/services.mjs',
            'ai/services/**/*.mjs'
        ]
    },
    // `package.json` defines the invocation and pins the Engine whose guides it reads; `package-lock.json` resolves
    // that pin and the Skills bin that lints them.
    'Engine Guide Script References': {
        workflow : 'brain-lint.yml',
        scriptRel: 'package.json',
        source   : 'declared',
        surface  : [
            'ai/mcp/server/*/openapi.yaml',
            'cloud/package.json',
            'package-lock.json',
            'package.json'
        ]
    },
    'ADR Status Lint': {
        workflow : 'brain-lint.yml',
        scriptRel: 'ai/scripts/lint/lint-adr-status.mjs',
        source   : 'imported',
        surface  : ADR_STATUS_SURFACE
    },
    'Identity Engine Coherence Lint': {
        workflow : 'brain-lint.yml',
        scriptRel: 'ai/scripts/lint/lint-identity-engine-coherence.mjs',
        source   : 'declared',
        surface  : [
            'ai/graph/identityRoots.mjs',
            'learn/agentos/ModelStats.md'
        ]
    },
    'Identity Roots Runtime Import Lint': {
        workflow : 'brain-lint.yml',
        scriptRel: 'ai/scripts/lint/lint-identity-roots-imports.mjs',
        source   : 'imported',
        surface  : IDENTITY_ROOTS_IMPORTS_SURFACE
    },
    'Retry Bounds Lint': {
        workflow : 'brain-lint.yml',
        scriptRel: 'ai/scripts/lint/lint-retry-bounds.mjs',
        source   : 'imported',
        surface  : RETRY_BOUNDS_SURFACE
    },
    'NPM Script Entrypoints Lint': {
        workflow : 'brain-lint.yml',
        scriptRel: 'ai/scripts/lint/lint-npm-script-entrypoints.mjs',
        source   : 'imported',
        surface  : NPM_ENTRYPOINTS_SURFACE
    }
});

/**
 * Converts a GitHub-Actions path-filter glob into an anchored RegExp.
 * '**' spans zero or more path segments; '*' spans within one segment.
 * @param {String} glob Path-filter pattern
 * @returns {RegExp}
 */
function globToRegExp(glob) {
    const segments = glob.split('/');
    let   out      = '^';

    segments.forEach((segment, index) => {
        const last = index === segments.length - 1;

        if (segment === '**') {
            out += last ? '.*' : '(?:[^/]+/)*'
        } else {
            out += segment
                .replace(/[.+^${}()|[\]\\]/g, '\\$&')
                .replace(/\*/g, '[^/]*');
            last || (out += '/')
        }
    });

    return new RegExp(`${out}$`)
}

/**
 * Generates representative concrete paths a surface glob would scan — one deep, one shallow —
 * so coverage is asserted on files, not on glob-subsumption theory.
 * @param {String} glob Surface pattern (or literal file path)
 * @returns {String[]}
 */
function samplesFromGlob(glob) {
    if (!glob.includes('*')) return [glob];

    // Path filters match FILES: a trailing '**' must sample concrete files under the
    // directory, never the directory path itself.
    if (glob.endsWith('/**')) {
        const base = glob.slice(0, -3);

        return [`${base}/deep/nested/sample.txt`, `${base}/sample.txt`]
    }

    const deep    = glob.replace(/\*\*/g, 'deep/nested').replace(/\*/g, 'sample');
    const shallow = glob.replace(/\/\*\*\//g, '/').replace(/\/\*\*/g, '').replace(/\*\*\//g, '').replace(/\*/g, 'sample');

    return [...new Set([deep, shallow])]
}

/**
 * Names every surface sample a trigger's watch patterns fail to match.
 * A trigger without a paths filter watches everything — no gaps by construction.
 * @param {String[]} surface Surface globs
 * @param {String[]|null} watched Trigger paths filter, or null when unfiltered
 * @returns {String[]} Unmatched sample paths
 */
function coverageGaps(surface, watched) {
    if (!watched) return [];

    const matchers = watched.map(globToRegExp);

    return surface
        .flatMap(samplesFromGlob)
        .filter(sample => !matchers.some(matcher => matcher.test(sample)))
}

/**
 * Reads a workflow's per-trigger paths filters. YAML parses the `on:` key as boolean true,
 * so both spellings are consulted.
 * @param {String} workflowName File name under .github/workflows
 * @returns {Object} {pull_request: String[]|null, push: String[]|null}
 */
function readWorkflowPaths(workflowName) {
    const doc      = yaml.load(fs.readFileSync(path.join(WORKFLOWS_DIR, workflowName), 'utf8'));
    const triggers = doc.on ?? doc[true] ?? {};

    return {
        pull_request: triggers.pull_request?.paths ?? null,
        push        : triggers.push?.paths ?? null
    }
}

test.describe('lint workflow scan-root parity (scanned ⊆ watched, mechanically)', () => {
    const lintWorkflows = fs.readdirSync(WORKFLOWS_DIR).filter(name => /-lint\.ya?ml$/.test(name));

    test('completeness: every path-filtered lint workflow is registered; no registry entry is stale', () => {
        const pathFiltered = lintWorkflows.filter(name => {
            const {pull_request, push} = readWorkflowPaths(name);

            return Boolean(pull_request || push)
        });

        const registered   = new Set(Object.values(REGISTRY).map(entry => entry.workflow));
        const unregistered = pathFiltered.filter(name => !registered.has(name));
        const stale        = Object.keys(REGISTRY).filter(lint => !lintWorkflows.includes(REGISTRY[lint].workflow));

        expect(unregistered, 'a new path-filtered lint workflow must register the scan surface of each lint it runs '
            + 'here (imported from the lint where possible, declared otherwise)').toEqual([]);
        expect(stale, 'a registry entry must not outlive its workflow').toEqual([]);
    });

    test('registered surfaces are non-empty lists', () => {
        for (const [name, entry] of Object.entries(REGISTRY)) {
            expect(Array.isArray(entry.surface) && entry.surface.length > 0,
                `${name}: the scan surface must be a non-empty list`).toBe(true)
        }
    });

    for (const [lint, entry] of Object.entries(REGISTRY)) {
        const workflowName = entry.workflow;

        test(`${lint} (${workflowName}): every scan surface sample is watched on both triggers`, () => {
            const triggerPaths = readWorkflowPaths(workflowName);

            for (const trigger of ['pull_request', 'push']) {
                const gaps = coverageGaps(entry.surface, triggerPaths[trigger]);

                expect(gaps, `${lint} ${trigger}: these scanned paths would not re-run the lint — `
                    + `the introducing PR lands ungated and the next unrelated run turns red`).toEqual([])
            }
        });

        test(`${lint} (${workflowName}): its workflow watches the lint script and itself`, () => {
            const triggerPaths = readWorkflowPaths(workflowName);
            const selfInputs   = [entry.scriptRel, `.github/workflows/${workflowName}`];

            expect(fs.existsSync(path.join(ROOT_DIR, entry.scriptRel)),
                `${lint}: registered lint script must exist`).toBe(true);

            for (const trigger of ['pull_request', 'push']) {
                const gaps = coverageGaps(selfInputs, triggerPaths[trigger]);

                expect(gaps, `${lint} ${trigger}: the lint's own implementation and workflow `
                    + `are verdict inputs and must re-run it`).toEqual([])
            }
        })
    }

    // ---- the guard can go red: synthetic fixtures drive both failure directions ----

    test('red direction: an unwatched scan root is reported as a gap', () => {
        const gaps = coverageGaps(['ai/**/*.mjs', 'docs/**/*.md'], ['ai/**/*.mjs']);

        expect(gaps).toEqual(['docs/deep/nested/sample.md', 'docs/sample.md'])
    });

    test('red direction: removing a watch pattern surfaces the orphaned samples', () => {
        const surface = ['ai/**/*.mjs', 'test/**/*.mjs'];
        const covered = coverageGaps(surface, ['ai/**/*.mjs', 'test/**/*.mjs']);
        const removed = coverageGaps(surface, ['ai/**/*.mjs']);

        expect(covered).toEqual([]);
        expect(removed).toEqual(['test/deep/nested/sample.mjs', 'test/sample.mjs'])
    });

    test('glob semantics: ** spans zero segments, * stays within one', () => {
        expect(globToRegExp('ai/**/*.mjs').test('ai/direct.mjs')).toBe(true);
        expect(globToRegExp('ai/**/*.mjs').test('ai/a/b/c/deep.mjs')).toBe(true);
        expect(globToRegExp('ai/**/*.mjs').test('src/other.mjs')).toBe(false);
        expect(globToRegExp('ai/mcp/server/*/openapi.yaml').test('ai/mcp/server/kb/openapi.yaml')).toBe(true);
        expect(globToRegExp('ai/mcp/server/*/openapi.yaml').test('ai/mcp/server/a/b/openapi.yaml')).toBe(false);
        expect(globToRegExp('learn/**').test('learn/tree.json')).toBe(true);
        expect(globToRegExp('learn/**').test('learn/a/b/deep.md')).toBe(true)
    });

    test('an unfiltered trigger is covered by construction', () => {
        expect(coverageGaps(['anything/**'], null)).toEqual([])
    })
});
