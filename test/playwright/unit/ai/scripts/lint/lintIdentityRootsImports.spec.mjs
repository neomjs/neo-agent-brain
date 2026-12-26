import {expect, test} from '@playwright/test';
import {spawnSync}    from 'node:child_process';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';

import {
    ALLOWED_IMPORTERS,
    GUARDED_TARGETS,
    SCAN_ROOTS,
    SCAN_SURFACE,
    checkIdentityRootsImports,
    findGuardedImports,
    resolveGuardedTarget,
    runLint
} from '../../../../../../ai/scripts/lint/lint-identity-roots-imports.mjs';

const
    REPO_ROOT   = path.resolve(process.cwd()),
    SCRIPT_PATH = path.join(REPO_ROOT, 'ai/scripts/lint/lint-identity-roots-imports.mjs');

/**
 * @summary Creates an isolated fixture repository root for synthetic lint tests.
 * @returns {String}
 */
function makeTempRepo() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'neo-identity-roots-lint-'))
}

/**
 * @summary Writes a UTF-8 file relative to a fixture root, creating parent directories.
 * @param {String} rootDir
 * @param {String} relPath
 * @param {String} content
 */
function writeFixture(rootDir, relPath, content) {
    const absPath = path.join(rootDir, ...relPath.split('/'));

    fs.mkdirSync(path.dirname(absPath), {recursive: true});
    fs.writeFileSync(absPath, content, 'utf8')
}

/**
 * @summary Builds a silent in-memory logger for `runLint` tests.
 * @returns {{errors:String[],logs:String[],log:Function,error:Function}}
 */
function createLogger() {
    const logs   = [],
          errors = [];

    return {
        errors,
        logs,
        error: line => errors.push(String(line)),
        log  : line => logs.push(String(line))
    }
}

test.describe('lint-identity-roots-imports — AST detection', () => {
    test('detects static imports, re-exports, literal dynamic imports, URL dynamic imports, and require', () => {
        const source = [
            "import {IDENTITIES} from '../../graph/identityRoots.mjs';",
            "export {IDENTITIES as ROSTER} from '../../graph/identityRoots.mjs';",
            "export * from '../../graph/identityRootsMigration.mjs';",
            "const a = await import('../../graph/identityRoots.mjs');",
            'const b = await import(`../../graph/identityRoots.mjs`);',
            "const c = await import('../../graph/' + 'identityRoots.mjs');",
            "const d = await import(new URL('../../graph/identityRoots.mjs', import.meta.url));",
            "const e = await import(new URL('../../graph/identityRootsMigration.mjs', import.meta.url).href);",
            "const f = require('../../graph/identityRoots');"
        ].join('\n');

        const {findings, unparseable} = findGuardedImports(source, 'ai/services/runtime/SampleService.mjs', {
            projectRoot: '/repo'
        });

        expect(unparseable).toBe(false);
        expect(findings).toEqual([
            {file: 'ai/services/runtime/SampleService.mjs', kind: 'static-import',  line: 1, specifier: '../../graph/identityRoots.mjs',          target: 'ai/graph/identityRoots.mjs'},
            {file: 'ai/services/runtime/SampleService.mjs', kind: 're-export',      line: 2, specifier: '../../graph/identityRoots.mjs',          target: 'ai/graph/identityRoots.mjs'},
            {file: 'ai/services/runtime/SampleService.mjs', kind: 're-export',      line: 3, specifier: '../../graph/identityRootsMigration.mjs', target: 'ai/graph/identityRootsMigration.mjs'},
            {file: 'ai/services/runtime/SampleService.mjs', kind: 'dynamic-import', line: 4, specifier: '../../graph/identityRoots.mjs',          target: 'ai/graph/identityRoots.mjs'},
            {file: 'ai/services/runtime/SampleService.mjs', kind: 'dynamic-import', line: 5, specifier: '../../graph/identityRoots.mjs',          target: 'ai/graph/identityRoots.mjs'},
            {file: 'ai/services/runtime/SampleService.mjs', kind: 'dynamic-import', line: 6, specifier: '../../graph/identityRoots.mjs',          target: 'ai/graph/identityRoots.mjs'},
            {file: 'ai/services/runtime/SampleService.mjs', kind: 'dynamic-import', line: 7, specifier: '../../graph/identityRoots.mjs',          target: 'ai/graph/identityRoots.mjs'},
            {file: 'ai/services/runtime/SampleService.mjs', kind: 'dynamic-import', line: 8, specifier: '../../graph/identityRootsMigration.mjs', target: 'ai/graph/identityRootsMigration.mjs'},
            {file: 'ai/services/runtime/SampleService.mjs', kind: 'require',        line: 9, specifier: '../../graph/identityRoots',              target: 'ai/graph/identityRoots.mjs'}
        ])
    });

    test('resolves query-stringed, package-prefixed, and src-relative specifiers', () => {
        expect(resolveGuardedTarget('../../graph/identityRoots.mjs?bust=1', '/repo/ai/services/a/B.mjs', '/repo'))
            .toBe('ai/graph/identityRoots.mjs');
        expect(resolveGuardedTarget('neo-agent-brain/ai/graph/identityRoots.mjs', '/repo/src/fleet/x.mjs', '/repo'))
            .toBe('ai/graph/identityRoots.mjs');
        expect(resolveGuardedTarget('../../ai/graph/identityRoots.mjs', '/repo/src/fleet/x.mjs', '/repo'))
            .toBe('ai/graph/identityRoots.mjs')
    });

    test('does not false-positive on comments, docstrings, string literals, non-guarded siblings, or computed dynamic imports', () => {
        const source = [
            "// import {IDENTITIES} from '../../graph/identityRoots.mjs';",
            "/* export * from '../../graph/identityRootsMigration.mjs'; */",
            "import {TRUST_TIERS} from '../../graph/trustTiers.mjs';",
            "import {BROADCAST_SENTINEL} from '../../graph/mailboxRoots.mjs';",
            "const doc = 'ai/graph/identityRoots.mjs';",
            "const cmd = ['git', 'show', 'origin/dev:ai/graph/identityRoots.mjs'];",
            'export async function loadPlugin(spec) { return import(spec); }'
        ].join('\n');

        const {findings, unparseable} = findGuardedImports(source, 'ai/services/runtime/CleanService.mjs', {
            projectRoot: '/repo'
        });

        expect(unparseable).toBe(false);
        expect(findings).toEqual([])
    });

    test('fails closed when a module cannot be parsed', () => {
        const result = findGuardedImports('import {{{ broken syntax', 'ai/services/runtime/Broken.mjs', {
            projectRoot: '/repo'
        });

        expect(result.unparseable).toBe(true);
        expect(result.findings).toEqual([])
    })
});

test.describe('lint-identity-roots-imports — synthetic tree red/green proofs', () => {
    test('RED: refuses a planted runtime static import in ai/ and names the importing file', () => {
        const tmpRoot = makeTempRepo();

        try {
            writeFixture(tmpRoot, 'ai/graph/identityRoots.mjs', 'export const IDENTITIES = [];\n');
            writeFixture(tmpRoot, 'ai/scripts/setup/seedAgentIdentities.mjs', "import {IDENTITIES} from '../../graph/identityRoots.mjs';\nexport const n = IDENTITIES.length;\n");
            writeFixture(tmpRoot, 'ai/services/runtime/PlantedReader.mjs', "import {IDENTITIES} from '../../graph/identityRoots.mjs';\nexport const count = IDENTITIES.length;\n");

            const logger = createLogger(),
                  result = runLint({
                      allowedImporters: ['ai/scripts/setup/seedAgentIdentities.mjs'],
                      logger,
                      projectRoot     : tmpRoot
                  });

            expect(result.exitCode).toBe(1);
            expect(result.staleAllowlist).toEqual([]);
            expect(result.violations).toEqual([{
                file     : 'ai/services/runtime/PlantedReader.mjs',
                kind     : 'static-import',
                line     : 1,
                specifier: '../../graph/identityRoots.mjs',
                target   : 'ai/graph/identityRoots.mjs'
            }]);
            expect(logger.errors.join('\n')).toContain('ai/services/runtime/PlantedReader.mjs:1')
        } finally {
            fs.rmSync(tmpRoot, {force: true, recursive: true})
        }
    });

    test('RED: refuses a planted literal dynamic import in src/ and names the importing file', () => {
        const tmpRoot = makeTempRepo();

        try {
            writeFixture(tmpRoot, 'ai/graph/identityRoots.mjs', 'export const IDENTITIES = [];\n');
            writeFixture(tmpRoot, 'src/fleet/PlantedDynamic.mjs', "export const load = () => import('../../ai/graph/identityRoots.mjs');\n");

            const logger = createLogger(),
                  result = runLint({
                      allowedImporters: [],
                      logger,
                      projectRoot     : tmpRoot
                  });

            expect(result.exitCode).toBe(1);
            expect(result.violations).toEqual([{
                file     : 'src/fleet/PlantedDynamic.mjs',
                kind     : 'dynamic-import',
                line     : 1,
                specifier: '../../ai/graph/identityRoots.mjs',
                target   : 'ai/graph/identityRoots.mjs'
            }]);
            expect(logger.errors.join('\n')).toContain('src/fleet/PlantedDynamic.mjs:1')
        } finally {
            fs.rmSync(tmpRoot, {force: true, recursive: true})
        }
    });

    test('RED: refuses stale allowlist entries when an allowlisted file stops importing the roots', () => {
        const tmpRoot = makeTempRepo();

        try {
            writeFixture(tmpRoot, 'ai/graph/identityRoots.mjs', 'export const IDENTITIES = [];\n');
            writeFixture(tmpRoot, 'ai/scripts/setup/seedAgentIdentities.mjs', "import {IDENTITIES} from '../../graph/identityRoots.mjs';\nexport const n = IDENTITIES.length;\n");
            writeFixture(tmpRoot, 'ai/scripts/migrations/retiredTool.mjs', 'export const migrated = true;\n');

            const logger = createLogger(),
                  result = runLint({
                      allowedImporters: [
                          'ai/scripts/migrations/retiredTool.mjs',
                          'ai/scripts/setup/seedAgentIdentities.mjs'
                      ],
                      logger,
                      projectRoot     : tmpRoot
                  });

            expect(result.exitCode).toBe(1);
            expect(result.violations).toEqual([]);
            expect(result.staleAllowlist).toEqual(['ai/scripts/migrations/retiredTool.mjs']);
            expect(logger.errors.join('\n')).toContain('ai/scripts/migrations/retiredTool.mjs')
        } finally {
            fs.rmSync(tmpRoot, {force: true, recursive: true})
        }
    });

    test('GREEN: allows only active allowlisted importers and ignores non-import mentions', () => {
        const tmpRoot = makeTempRepo();

        try {
            writeFixture(tmpRoot, 'ai/graph/identityRoots.mjs', 'export const IDENTITIES = [];\n');
            writeFixture(tmpRoot, 'ai/scripts/setup/seedAgentIdentities.mjs', "import {IDENTITIES} from '../../graph/identityRoots.mjs';\nexport const n = IDENTITIES.length;\n");
            writeFixture(tmpRoot, 'ai/services/runtime/MentionOnly.mjs', "// Never import ai/graph/identityRoots.mjs here\nexport const msg = 'ai/graph/identityRoots.mjs';\n");

            const logger = createLogger(),
                  result = runLint({
                      allowedImporters: ['ai/scripts/setup/seedAgentIdentities.mjs'],
                      logger,
                      projectRoot     : tmpRoot
                  });

            expect(result.exitCode).toBe(0);
            expect(result.violations).toEqual([]);
            expect(result.staleAllowlist).toEqual([]);
            expect(result.allowedHits).toHaveLength(1)
        } finally {
            fs.rmSync(tmpRoot, {force: true, recursive: true})
        }
    })
});

test.describe('lint-identity-roots-imports — live repository contract', () => {
    test('exports the canonical scan surface, guarded targets, and team-tooling allowlist', () => {
        expect(SCAN_ROOTS).toEqual(['ai', 'src']);
        expect(SCAN_SURFACE).toContain('ai/**/*.mjs');
        expect(SCAN_SURFACE).toContain('src/**/*.mjs');
        expect(GUARDED_TARGETS).toEqual([
            'ai/graph/identityRoots.mjs',
            'ai/graph/identityRootsMigration.mjs'
        ]);
        expect(ALLOWED_IMPORTERS).toEqual([
            'ai/graph/agentCoAuthorEmails.mjs',
            'ai/graph/identityRootsMigration.mjs',
            'ai/scripts/fleet/deriveFleetRoster.mjs',
            'ai/scripts/lint/lint-identity-engine-coherence.mjs',
            'ai/scripts/migrations/bootstrapWorktree.mjs',
            'ai/scripts/setup/seedAgentIdentities.mjs'
        ])
    });

    test('passes on the live repository with zero unauthorized imports, zero stale allowlist entries, and zero unparseable files', () => {
        const result = checkIdentityRootsImports({projectRoot: REPO_ROOT});

        expect(result.filesScanned).toBeGreaterThan(100);
        expect(result.violations, JSON.stringify(result.violations)).toEqual([]);
        expect(result.staleAllowlist, JSON.stringify(result.staleAllowlist)).toEqual([]);
        expect(result.unparseable, JSON.stringify(result.unparseable)).toEqual([]);
        expect([...new Set(result.allowedHits.map(hit => hit.file))].sort()).toEqual([...ALLOWED_IMPORTERS].sort())
    });

    test('CLI exits 0 on the live repository and prints usage on --help', () => {
        const live = spawnSync('node', [SCRIPT_PATH], {cwd: REPO_ROOT, encoding: 'utf8'});

        expect(live.status, live.stderr).toBe(0);
        expect(live.stdout).toContain('[lint-identity-roots-imports] OK');
        expect(live.stdout).toContain('0 runtime violations');

        const help = spawnSync('node', [SCRIPT_PATH, '--help'], {cwd: REPO_ROOT, encoding: 'utf8'});

        expect(help.status).toBe(0);
        expect(help.stdout).toContain('Usage: node ai/scripts/lint/lint-identity-roots-imports.mjs')
    })
});
