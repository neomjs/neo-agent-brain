import {setup} from '../../../../setup.mjs';

const appName = 'FileSystemIngestorTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                from '@playwright/test';
import Neo                           from 'neo.mjs/src/Neo.mjs';
import * as core                     from 'neo.mjs/src/core/_export.mjs';
import InstanceManager               from 'neo.mjs/src/manager/Instance.mjs';
import fs                            from 'fs-extra';
import {promises as fsPromises}      from 'fs';
import path                          from 'path';
import os                            from 'os';
import {createRequire}               from 'module';
import {validateTenantFileReference} from '../../../../../../ai/services/shared/conceptIdentity.mjs';

const require = createRequire(import.meta.url);

test.describe('Neo.ai.services.memory-core.FileSystemIngestor', () => {
    let GraphService;
    let SystemLifecycleService;
    let FileSystemIngestor;
    let mockFsRoot;

    test.beforeAll(async () => {
        // Isolation is by CONSTRUCTION, not by mutation. Under `UNIT_TEST_MODE`, `storagePaths.graph`
        // is a formula resolving `graphTest` (`:memory:`) and `collections.*` resolve to generated
        // test names — both declared in `configBase.mjs`. This suite previously repointed all three
        // on the shared config singleton, so the writes bought nothing the harness had not already
        // provided; and only the graph path was ever handed back, leaving the two collection names
        // pointing at this suite's values for the remaining life of the worker.
        const tmpDir = path.resolve(process.cwd(), 'tmp');
        if (!fs.existsSync(tmpDir)) {
            fs.mkdirSync(tmpDir, { recursive: true });
        }
        mockFsRoot = path.join(tmpDir, `fs-ingest-mock-${process.pid}-${Date.now()}`);

        GraphService       = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        FileSystemIngestor = (await import('../../../../../../ai/services/memory-core/FileSystemIngestor.mjs')).default;
        SystemLifecycleService = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;

        const { TestLifecycleHelper } = await import('./util.mjs');
        await TestLifecycleHelper.cleanupGraphService(GraphService, SystemLifecycleService, null, fs, 'clear');

        if (!SystemLifecycleService._initPromise) { await SystemLifecycleService.initAsync(); } else { await SystemLifecycleService.ready(); }

        // Build the mock filesystem
        fs.ensureDirSync(mockFsRoot);
        fs.ensureDirSync(path.join(mockFsRoot, 'src'));
        fs.ensureDirSync(path.join(mockFsRoot, 'docs', 'output', 'html'));
        fs.ensureDirSync(path.join(mockFsRoot, 'resources', 'scss'));
        fs.ensureDirSync(path.join(mockFsRoot, 'resources', 'images'));
        fs.ensureDirSync(path.join(mockFsRoot, 'node_modules', 'dep'));
        // Agent harness directories are runtime state and must not be indexed.
        // .claude/worktrees/<NAME>/ carries each Claude Code session's own multi-GB
        // node_modules + its own .neo-ai-data (recursive substrate amplification).
        // .codex/ carries Codex agent state similarly.
        fs.ensureDirSync(path.join(mockFsRoot, '.claude', 'worktrees', 'test-worktree', 'node_modules', 'transitive-dep'));
        fs.ensureDirSync(path.join(mockFsRoot, '.codex', 'sessions'));

        fs.writeFileSync(path.join(mockFsRoot, 'src', 'App.mjs'), 'export default {}');
        fs.writeFileSync(path.join(mockFsRoot, 'docs', 'output', 'index.html'), '<html></html>');
        fs.writeFileSync(path.join(mockFsRoot, 'docs', 'output', 'html', 'nested.html'), '<html></html>');
        fs.writeFileSync(path.join(mockFsRoot, 'resources', 'scss', 'theme.scss'), 'body {}');
        fs.writeFileSync(path.join(mockFsRoot, 'resources', 'images', 'logo.png'), 'binary');
        fs.writeFileSync(path.join(mockFsRoot, 'resources', 'images', 'icon.svg'), '<svg></svg>');
        fs.writeFileSync(path.join(mockFsRoot, 'node_modules', 'dep', 'index.js'), 'foo');
        fs.writeFileSync(path.join(mockFsRoot, '.env'), 'SECRET=123');
        fs.writeFileSync(path.join(mockFsRoot, 'package.json'), '{}');
        fs.symlinkSync('/etc/hosts', path.join(mockFsRoot, 'src', 'escape.mjs'));
        // Files inside agent harness directories must be excluded at the top-level
        // directory boundary; a nested `node_modules` filter alone is insufficient.
        fs.writeFileSync(path.join(mockFsRoot, '.claude', 'worktrees', 'test-worktree', 'node_modules', 'transitive-dep', 'index.js'), 'agent-harness-leak');
        fs.writeFileSync(path.join(mockFsRoot, '.codex', 'sessions', 'session.json'), '{"data":"codex-state"}');
    });

    test.beforeEach(async () => {
        if (GraphService.db) {
            GraphService.db.nodes.clear();
            GraphService.db.edges.clear();
            GraphService.db.vicinityLoadedNodes.clear();

            if (GraphService.db.storage?.db) {
                await GraphService.db.storage.clear();
                GraphService.db.storage.db.exec('DELETE FROM GraphLog');
                GraphService.db.lastSyncId = 0;
            }
        }
    });

    test.afterAll(async () => {
        const { cleanupChromaManager, TestLifecycleHelper } = await import('./util.mjs');
        await cleanupChromaManager();

        // No config to hand back — nothing was mutated. The `'clear'` strategy never reads the path
        // argument: it clears the in-memory stores and calls `storage.clear()`.
        await TestLifecycleHelper.cleanupGraphService(GraphService, SystemLifecycleService, null, fs, 'clear');

        fs.removeSync(mockFsRoot);
    });

    test('should resolve canonical projectable file identities and reject non-evidence paths', () => {
        expect(FileSystemIngestor.resolveFileReference('src/App.mjs', mockFsRoot)).toMatchObject({
            valid       : true,
            nodeId      : 'file-src/App.mjs',
            relativePath: 'src/App.mjs'
        });
        expect(FileSystemIngestor.resolveFileReference('../outside.mjs', mockFsRoot)).toMatchObject({
            valid: false,
            code : 'OUTSIDE_REPOSITORY'
        });
        expect(FileSystemIngestor.resolveFileReference('missing.mjs', mockFsRoot)).toMatchObject({
            valid: false,
            code : 'MISSING_FILE'
        });
        expect(FileSystemIngestor.resolveFileReference('src', mockFsRoot)).toMatchObject({
            valid: false,
            code : 'NOT_A_FILE'
        });
        expect(FileSystemIngestor.resolveFileReference('src/escape.mjs', mockFsRoot)).toMatchObject({
            valid: false,
            code : 'NOT_A_FILE'
        });
        expect(FileSystemIngestor.resolveFileReference('resources/images/logo.png', mockFsRoot)).toMatchObject({
            valid: false,
            code : 'IGNORED_FILE'
        });

        const
            aliasRoot   = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-filesystem-resolver-alias-')),
            outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-filesystem-resolver-outside-'));

        try {
            fs.ensureDirSync(path.join(aliasRoot, 'real'));
            fs.ensureDirSync(path.join(aliasRoot, 'src'));
            fs.writeFileSync(path.join(aliasRoot, 'real', 'aliased.mjs'), 'export default true');
            fs.writeFileSync(path.join(aliasRoot, 'src', 'App.mjs'), 'export default true');
            fs.writeFileSync(path.join(outsideRoot, 'outside.mjs'), 'export default true');
            fs.symlinkSync(path.join(aliasRoot, 'real'), path.join(aliasRoot, 'alias'));
            fs.symlinkSync(outsideRoot, path.join(aliasRoot, 'outside-alias'));

            expect(FileSystemIngestor.resolveFileReference('alias/aliased.mjs', aliasRoot)).toMatchObject({
                valid: false,
                code : 'NON_CANONICAL_FILE_REFERENCE'
            });
            const outsideAlias = FileSystemIngestor.resolveFileReference('outside-alias/outside.mjs', aliasRoot);
            expect(outsideAlias).toMatchObject({valid: false, code: 'OUTSIDE_REPOSITORY'});
            expect(outsideAlias.nodeId).toBeUndefined();

            const wrongCase = FileSystemIngestor.resolveFileReference('SRC/App.mjs', aliasRoot);
            expect(wrongCase.valid).toBe(false);
            expect(['MISSING_FILE', 'NON_CANONICAL_FILE_REFERENCE']).toContain(wrongCase.code);
        } finally {
            fs.removeSync(aliasRoot);
            fs.removeSync(outsideRoot)
        }
    });

    test('resolves a split-tree reference in exactly one root, and reports a path both roots hold', () => {
        const
            brainRoot  = fs.mkdtempSync(path.join(os.tmpdir(), 'split-tree-brain-')),
            engineRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'split-tree-engine-')),
            roots      = [{name: 'brain', dir: brainRoot}, {name: 'engine', dir: engineRoot, version: '9.9.9'}];

        try {
            fs.outputFileSync(path.join(brainRoot, 'ai', 'Brain.mjs'), '');
            fs.outputFileSync(path.join(engineRoot, 'src', 'Engine.mjs'), '');
            fs.outputFileSync(path.join(brainRoot, 'README.md'), '');
            fs.outputFileSync(path.join(engineRoot, 'README.md'), '');

            const brainOnly = FileSystemIngestor.resolveSplitTreeReference('ai/Brain.mjs', roots);

            expect(brainOnly).toMatchObject({valid: true, nodeId: 'file-ai/Brain.mjs', root: 'brain'});
            expect(brainOnly, 'an unversioned root records no version').not.toHaveProperty('rootVersion');
            expect(FileSystemIngestor.resolveSplitTreeReference('src/Engine.mjs', roots)).toMatchObject({valid: true, nodeId: 'file-src/Engine.mjs', root: 'engine', rootVersion: '9.9.9'});
            expect(FileSystemIngestor.resolveSplitTreeReference('README.md', roots)).toMatchObject({valid: false, code: 'AMBIGUOUS_FILE'});
            expect(FileSystemIngestor.resolveSplitTreeReference('src/Gone.mjs', roots)).toMatchObject({valid: false, code: 'MISSING_FILE'});
            // the default roots are this checkout, then the installed Engine package at its pinned version
            expect(FileSystemIngestor.resolveSplitTreeReference('src/Neo.mjs')).toMatchObject({valid: true, nodeId: 'file-src/Neo.mjs', root: 'neo.mjs', rootVersion: require('neo.mjs/package.json').version})
        } finally {
            fs.removeSync(brainRoot);
            fs.removeSync(engineRoot)
        }
    });

    test('should dynamically ignore high-noise path patterns while preserving structural mapping', async () => {
        const stats = {
            pathNodesUpserted: 0,
            edgesCreated     : 0,
            edgesVerified    : 0,
            edgesDrifted     : 0,
            edgesCulled      : 0,
            edgesUnavailable : 0,
            coverageFailures : 0
        };

        // Override walk logic root physically mimicking neoRootDir logic natively
        await FileSystemIngestor.walkDirectory(mockFsRoot, mockFsRoot, null, stats, new Map(), new Map());

        // Nodes: src, src/App.mjs, docs, resources, resources/scss, resources/scss/theme.scss, resources/images, package.json
        // NOTE: Relative paths here depend on CWD. In `walkDirectory`, it compares against `neoRootDir`,
        // meaning `path.relative(neoRootDir, fullPath)` will be evaluated.

        // Let's assert based on DB injection output to ensure structural Graph integrity exists natively
        const allNodes = GraphService.db.nodes.items.map(n => n.properties?.path).filter(Boolean);

        // SHOULD NOT BE PRESENT:
        expect(allNodes.some(p => p.includes('docs/output'))).toBe(false);
        expect(allNodes.some(p => p.includes('node_modules'))).toBe(false);
        expect(allNodes.some(p => p.includes('.env'))).toBe(false);
        expect(allNodes.some(p => p.includes('.png'))).toBe(false);
        expect(allNodes.some(p => p.includes('.svg'))).toBe(false);
        expect(allNodes.some(p => p.includes('escape.mjs'))).toBe(false);
        // Agent harness directories must be excluded before their nested state is
        // traversed; those paths do not begin with the generic `node_modules/` prefix.
        expect(allNodes.some(p => p.includes('.claude'))).toBe(false);
        expect(allNodes.some(p => p.includes('.codex'))).toBe(false);

        // SHOULD BE PRESENT:
        expect(allNodes.some(p => p.endsWith('src/App.mjs'))).toBe(true);
        expect(allNodes.some(p => p.endsWith('package.json'))).toBe(true);
        expect(allNodes.some(p => p.endsWith('resources/scss/theme.scss'))).toBe(true);

        // We verify that the edge connection `CONTAINS` works hierarchically:
        const srcNode  = GraphService.db.nodes.items.find(n => n.label === 'DIRECTORY' && n.properties.path.endsWith('src'));
        const fileNode = GraphService.db.nodes.items.find(n => n.label === 'FILE' && n.properties.path.endsWith('src/App.mjs'));

        expect(srcNode).toBeDefined();
        expect(fileNode).toBeDefined();
        expect(fileNode.id).toBe('file-src/App.mjs');
        expect(fileNode.properties.isConceptEdgeStub).toBe(false);

        const link = GraphService.db.edges.items.find(e => e.source === srcNode.id && e.target === fileNode.id);
        expect(link).toBeDefined();
        expect(link.type).toBe('CONTAINS');
    });

    test('re-verifies an unchanged tree without rewriting CONTAINS edges (#17056)', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-filesystem-idempotency-'));

        try {
            fs.ensureDirSync(path.join(root, 'left'));
            fs.ensureDirSync(path.join(root, 'right'));
            fs.writeFileSync(path.join(root, 'left', 'a.mjs'), 'export const a = true');
            fs.writeFileSync(path.join(root, 'right', 'b.mjs'), 'export const b = true');

            const
                sqlite    = GraphService.db.storage.db,
                readEdges = () => sqlite.prepare(`
                    SELECT id, source, target, type, data
                    FROM Edges
                    WHERE type = 'CONTAINS'
                    ORDER BY source, target, id
                `).all(),
                readEdgeLogs = () => sqlite.prepare("SELECT * FROM GraphLog WHERE entity_type = 'edges' ORDER BY log_id").all();

            const firstStats = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: root});

            const firstEdges = readEdges();
            expect(firstStats).toEqual({
                status           : 'completed',
                pathNodesUpserted: 4,
                edgesCreated     : 4,
                edgesVerified    : 0,
                edgesDrifted     : 0,
                edgesCulled      : 0,
                edgesUnavailable : 0,
                coverageFailures : 0
            });
            expect(firstEdges).toHaveLength(4);

            sqlite.exec('DELETE FROM GraphLog');

            const secondStats = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: root});

            expect(secondStats).toEqual({
                status           : 'completed',
                pathNodesUpserted: 0,
                edgesCreated     : 0,
                edgesVerified    : 4,
                edgesDrifted     : 0,
                edgesCulled      : 0,
                edgesUnavailable : 0,
                coverageFailures : 0
            });
            expect(readEdges()).toEqual(firstEdges);
            expect(readEdgeLogs()).toEqual([]);

            const beforeAdd = readEdges();
            fs.writeFileSync(path.join(root, 'left', 'new.mjs'), 'export const added = true');
            const changedAt = new Date(Date.now() + 2000);
            fs.utimesSync(path.join(root, 'left'), changedAt, changedAt);
            sqlite.exec('DELETE FROM GraphLog');

            const thirdStats = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: root});

            const afterAdd  = readEdges();
            const addedEdge = afterAdd.find(edge => !beforeAdd.some(before => before.id === edge.id));

            expect(thirdStats).toEqual({
                status           : 'completed',
                pathNodesUpserted: 2,
                edgesCreated     : 1,
                edgesVerified    : 4,
                edgesDrifted     : 0,
                edgesCulled      : 0,
                edgesUnavailable : 0,
                coverageFailures : 0
            });
            expect(afterAdd).toHaveLength(5);
            expect(readEdgeLogs()).toEqual([
                expect.objectContaining({entity_id: addedEdge.id, entity_type: 'edges'})
            ]);
            expect(afterAdd.filter(edge => beforeAdd.some(before => before.id === edge.id))).toEqual(beforeAdd);
        } finally {
            fs.removeSync(root)
        }
    });

    test('excludes root/nested .git internals and wake-receiver record trees consistently across walk, single-root, split-tree, and tenant-reference admission while preserving ordinary same-name source directories', async () => {
        const root       = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-filesystem-noise-gate-'));
        const hexRecordA = 'a'.repeat(64) + '.json';
        const hexRecordB = 'b'.repeat(64) + '.json';
        const hexRecordC = 'c'.repeat(64) + '.json';
        const hexRecordD = 'd'.repeat(64) + '.json';
        const excluded   = [
            '.git/HEAD',
            'pkg/.git/HEAD',
            'sub/.git',
            `state/wake-receiver/records/${hexRecordA}`,
            'state/wake-receiver/records/retired.ndjson',
            `state/wake-receiver/archive/${hexRecordB}`,
            `state/wake-receiver-disabled/records/${hexRecordC}`,
            `wake-receiver-records/${hexRecordD}`,
            'nested/.neo-ai/memory-core/index.sqlite'
        ];
        const preserved = [
            'pkg/.github/a.mjs',
            'pkg/.gitignore',
            'pkg/.git-data/a.mjs',
            'src/wake-receiver/README.md',
            'docs/wake-receiver/Guide.md',
            'src/wake-receiver-disabled/README.md',
            'test/wake-receiver.spec.mjs',
            'src/core/App.mjs'
        ];
        const splitRoots = [{name: 'disposable', dir: root}];

        try {
            for (const rel of [...excluded, ...preserved]) {
                fs.outputFileSync(path.join(root, rel), `// fixture: ${rel}\n`);
            }

            const stats = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: root});
            expect(stats.status).toBe('completed');
            expect(stats.coverageFailures).toBe(0);

            const sqlite        = GraphService.db.storage.db;
            const persistedIds  = new Set(sqlite.prepare("SELECT id FROM Nodes WHERE id LIKE 'file-%'").all().map(r => r.id));
            const containsEdges = sqlite.prepare("SELECT source, target FROM Edges WHERE type = 'CONTAINS'").all();
            const edgeTargets   = new Set(containsEdges.map(e => e.target));

            for (const rel of excluded) {
                const nodeId = FileSystemIngestor.getRepositoryNodeId(rel);
                expect(persistedIds.has(nodeId), `walk must exclude ${rel}`).toBe(false);
                expect(edgeTargets.has(nodeId), `walk CONTAINS must exclude ${rel}`).toBe(false);
                expect(FileSystemIngestor.resolveFileReference(rel, root), `single resolver must exclude ${rel}`).toMatchObject({
                    valid: false,
                    code : 'IGNORED_FILE'
                });
                expect(FileSystemIngestor.resolveSplitTreeReference(rel, splitRoots), `split resolver must exclude ${rel}`).toMatchObject({
                    valid: false,
                    code : 'IGNORED_FILE'
                });
                expect(
                    validateTenantFileReference(rel, {tenantId: 'tenant-alpha', repoSlug: 'acme/app'}),
                    `tenant reference consumer must exclude ${rel}`
                ).toMatchObject({
                    valid: false,
                    code : 'IGNORED_FILE'
                });
            }

            // Receiver data subtrees and .git/.neo-ai directories must not enter the graph either
            for (const dirRel of [
                '.git',
                'pkg/.git',
                'state/wake-receiver/records',
                'state/wake-receiver/archive',
                'state/wake-receiver-disabled/records',
                'wake-receiver-records',
                'nested/.neo-ai'
            ]) {
                const dirNodeId = FileSystemIngestor.getRepositoryNodeId(dirRel);
                expect(persistedIds.has(dirNodeId), `walk must skip ignored directory ${dirRel}`).toBe(false);
            }

            for (const rel of preserved) {
                const nodeId = FileSystemIngestor.getRepositoryNodeId(rel);
                expect(persistedIds.has(nodeId), `walk must preserve ${rel}`).toBe(true);
                expect(edgeTargets.has(nodeId), `walk CONTAINS must preserve ${rel}`).toBe(true);
                expect(FileSystemIngestor.resolveFileReference(rel, root), `single resolver must preserve ${rel}`).toMatchObject({
                    valid       : true,
                    nodeId,
                    relativePath: rel
                });
                expect(FileSystemIngestor.resolveSplitTreeReference(rel, splitRoots), `split resolver must preserve ${rel}`).toMatchObject({
                    valid       : true,
                    nodeId,
                    relativePath: rel,
                    root        : 'disposable'
                });
                expect(
                    validateTenantFileReference(rel, {tenantId: 'tenant-alpha', repoSlug: 'acme/app'}),
                    `tenant reference consumer must preserve ${rel}`
                ).toMatchObject({
                    valid       : true,
                    relativePath: rel
                });
            }

            // Explicit parent -> child CONTAINS edge check for ordinary same-name source directory
            expect(containsEdges).toContainEqual({
                source: 'file-src/wake-receiver',
                target: 'file-src/wake-receiver/README.md'
            });
        } finally {
            fs.removeSync(root)
        }
    });

    // ─────────────────────────────────────────────────────────────────────
    // Walk-coverage verdicts (mounted SQLite, injected failures)
    //
    // Each test builds an isolated tree, injects exactly one fault at the fs or
    // GraphService seam, and restores the double in teardown. Node/edge assertions
    // read the persisted SQLite rows directly, so a status can never pass while the
    // graph disagrees with it.
    // ─────────────────────────────────────────────────────────────────────

    const readGraphRows = () => {
        const sqlite = GraphService.db.storage.db;
        return {
            fileNodeIds  : sqlite.prepare("SELECT id FROM Nodes WHERE id LIKE 'file-%' ORDER BY id").all().map(row => row.id),
            containsEdges: sqlite.prepare("SELECT source, target FROM Edges WHERE type = 'CONTAINS' ORDER BY source, target").all()
        };
    };

    const eacces = () => Object.assign(new Error('EACCES: permission denied'), {code: 'EACCES'});

    test('syncWorkspaceToGraph: a denied root listing reports an incomplete walk, not a completed one', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fs-denied-root-'));
        fs.writeFileSync(path.join(root, 'keep.mjs'), 'export const keep = true');

        const originalReaddir = fsPromises.readdir;
        fsPromises.readdir = async (dir, ...args) => {
            if (path.resolve(String(dir)) === path.resolve(root)) throw eacces();
            return originalReaddir.call(fsPromises, dir, ...args);
        };

        try {
            const result = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: root}),
                  rows   = readGraphRows();

            expect(result.status).toBe('incomplete');
            expect(result.coverageFailures).toBe(1);
            expect(result.pathNodesUpserted).toBe(0);
            // The denied listing means the walk never saw keep.mjs: nothing was projected.
            expect(rows.fileNodeIds).toEqual([]);
            expect(rows.containsEdges).toEqual([]);
        } finally {
            fsPromises.readdir = originalReaddir;
            fs.removeSync(root);
        }
    });

    test('syncWorkspaceToGraph: a denied file metadata read reports incomplete while sibling nodes persist', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fs-denied-lstat-'));
        fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = true');
        fs.writeFileSync(path.join(root, 'b.mjs'), 'export const b = true');

        const originalLstat = fsPromises.lstat,
              deniedFile    = path.join(root, 'a.mjs');
        fsPromises.lstat = async (target, ...args) => {
            if (path.resolve(String(target)) === path.resolve(deniedFile)) throw eacces();
            return originalLstat.call(fsPromises, target, ...args);
        };

        try {
            const result = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: root}),
                  rows   = readGraphRows();

            expect(result.status).toBe('incomplete');
            expect(result.coverageFailures).toBe(1);
            // The readable sibling was still projected and linked; the denied entry was not.
            expect(rows.fileNodeIds).toEqual(['file-b.mjs']);
            expect(rows.containsEdges).toEqual([{source: 'project-root', target: 'file-b.mjs'}]);
        } finally {
            fsPromises.lstat = originalLstat;
            fs.removeSync(root);
        }
    });

    test('syncWorkspaceToGraph: a denied subdirectory listing leaves partial coverage observable', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fs-denied-subdir-'));
        fs.writeFileSync(path.join(root, 'keep.mjs'), 'export const keep = true');
        fs.ensureDirSync(path.join(root, 'docs'));
        fs.writeFileSync(path.join(root, 'docs', 'page.md'), '# page');

        const originalReaddir = fsPromises.readdir,
              deniedDir       = path.join(root, 'docs');
        fsPromises.readdir = async (dir, ...args) => {
            if (path.resolve(String(dir)) === path.resolve(deniedDir)) throw eacces();
            return originalReaddir.call(fsPromises, dir, ...args);
        };

        try {
            const result = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: root}),
                  rows   = readGraphRows();

            expect(result.status).toBe('incomplete');
            expect(result.coverageFailures).toBe(1);
            // Siblings succeeded: keep.mjs and the docs DIRECTORY node are present and
            // linked, but everything below the denied listing is missing.
            expect(rows.fileNodeIds).toEqual(['file-docs', 'file-keep.mjs']);
            expect(rows.containsEdges).toEqual([
                {source: 'project-root', target: 'file-docs'},
                {source: 'project-root', target: 'file-keep.mjs'}
            ]);
        } finally {
            fsPromises.readdir = originalReaddir;
            fs.removeSync(root);
        }
    });

    test('syncWorkspaceToGraph: an unavailable required edge reports incomplete', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fs-edge-unavailable-'));
        fs.writeFileSync(path.join(root, 'keep.mjs'), 'export const keep = true');

        const originalEnsure = GraphService.ensureStructuralEdge;
        GraphService.ensureStructuralEdge = () => ({status: 'unavailable'});

        try {
            const result = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: root}),
                  rows   = readGraphRows();

            expect(result.status).toBe('incomplete');
            expect(result.edgesUnavailable).toBe(1);
            // The node write succeeded; only the required CONTAINS edge is missing.
            expect(rows.fileNodeIds).toEqual(['file-keep.mjs']);
            expect(rows.containsEdges).toEqual([]);
        } finally {
            GraphService.ensureStructuralEdge = originalEnsure;
            fs.removeSync(root);
        }
    });

    test('syncWorkspaceToGraph: a culled required edge reports incomplete', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fs-edge-culled-'));
        fs.writeFileSync(path.join(root, 'keep.mjs'), 'export const keep = true');

        const originalEnsure = GraphService.ensureStructuralEdge;
        GraphService.ensureStructuralEdge = () => ({status: 'culled'});

        try {
            const result = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: root}),
                  rows   = readGraphRows();

            expect(result.status).toBe('incomplete');
            expect(result.edgesCulled).toBe(1);
            expect(rows.fileNodeIds).toEqual(['file-keep.mjs']);
            expect(rows.containsEdges).toEqual([]);
        } finally {
            GraphService.ensureStructuralEdge = originalEnsure;
            fs.removeSync(root);
        }
    });

    test('syncWorkspaceToGraph: intentional exclusions and symlink skips keep a completed status', async () => {
        // Positive control against overcorrection: ignored paths and symlinks are normal
        // walk outcomes, not coverage failures.
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fs-exclusions-'));
        fs.writeFileSync(path.join(root, 'real.mjs'), 'export const real = true');
        fs.writeFileSync(path.join(root, '.env'), 'SECRET=123');
        fs.ensureDirSync(path.join(root, 'node_modules', 'dep'));
        fs.writeFileSync(path.join(root, 'node_modules', 'dep', 'index.js'), 'foo');
        fs.symlinkSync(path.join(root, 'real.mjs'), path.join(root, 'link.mjs'));

        try {
            const result = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: root}),
                  rows   = readGraphRows();

            expect(result.status).toBe('completed');
            expect(result.coverageFailures).toBe(0);
            expect(result.edgesCulled).toBe(0);
            expect(result.edgesUnavailable).toBe(0);
            expect(rows.fileNodeIds).toEqual(['file-real.mjs']);
            expect(rows.containsEdges).toEqual([{source: 'project-root', target: 'file-real.mjs'}]);
        } finally {
            fs.removeSync(root);
        }
    });

    test('syncWorkspaceToGraph: a pattern-excluded entry with unreadable metadata is not a coverage gap', async () => {
        // Regression witness: the walk used to lstat before the ignore check, so an
        // ignore-PATTERN-excluded entry whose metadata read failed was counted as a
        // coverage failure and failed the restore — although the path is deliberately
        // outside the graph. Pattern exclusion is path-only and type-independent, so
        // it must be decided before the lstat.
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fs-ignored-pattern-eacces-'));
        fs.writeFileSync(path.join(root, 'real.mjs'), 'export const real = true');
        fs.writeFileSync(path.join(root, '.env'), 'SECRET=123');

        const originalLstat = fsPromises.lstat,
              deniedFile    = path.join(root, '.env');
        fsPromises.lstat = async (target, ...args) => {
            if (path.resolve(String(target)) === path.resolve(deniedFile)) throw eacces();
            return originalLstat.call(fsPromises, target, ...args);
        };

        try {
            const result = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: root}),
                  rows   = readGraphRows();

            expect(result.status).toBe('completed');
            expect(result.coverageFailures).toBe(0);
            expect(rows.fileNodeIds).toEqual(['file-real.mjs']);
            expect(rows.containsEdges).toEqual([{source: 'project-root', target: 'file-real.mjs'}]);
        } finally {
            fsPromises.lstat = originalLstat;
            fs.removeSync(root);
        }
    });

    test('syncWorkspaceToGraph: an extension-excluded entry with unreadable metadata still counts as a coverage gap', async () => {
        // Deliberate asymmetry, guarded against overcorrection: extension exclusion is
        // type-dependent, so an entry whose metadata is unreadable (type unknown) cannot
        // be excused by it and remains a coverage gap. Only pattern exclusion is decided
        // before the metadata read.
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-fs-ignored-ext-eacces-'));
        fs.writeFileSync(path.join(root, 'real.mjs'), 'export const real = true');
        fs.writeFileSync(path.join(root, 'logo.png'), 'binary');

        const originalLstat = fsPromises.lstat,
              deniedFile    = path.join(root, 'logo.png');
        fsPromises.lstat = async (target, ...args) => {
            if (path.resolve(String(target)) === path.resolve(deniedFile)) throw eacces();
            return originalLstat.call(fsPromises, target, ...args);
        };

        try {
            const result = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: root}),
                  rows   = readGraphRows();

            expect(result.status).toBe('incomplete');
            expect(result.coverageFailures).toBe(1);
            expect(rows.fileNodeIds).toEqual(['file-real.mjs']);
            expect(rows.containsEdges).toEqual([{source: 'project-root', target: 'file-real.mjs'}]);
        } finally {
            fsPromises.lstat = originalLstat;
            fs.removeSync(root);
        }
    });
});
