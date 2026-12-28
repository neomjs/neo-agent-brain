import {setup} from '../../../../setup.mjs';

const appName = 'ReconcileExcludedGraphPathsTest';

setup({
    neoConfig: {
        allowVdomUpdatesInTests: false,
        unitTestMode           : true,
        useDomApiRenderer      : false
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}  from '@playwright/test';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import {execFileSync}  from 'node:child_process';
import fs              from 'node:fs';
import {createRequire} from 'node:module';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {
    auditExcludedGraphPaths,
    parseArgs,
    parsePersistedPathNode,
    reconcileExcludedGraphPaths
} from '../../../../../../ai/scripts/maintenance/reconcileExcludedGraphPaths.mjs';
import FileSystemIngestor        from '../../../../../../ai/services/memory-core/FileSystemIngestor.mjs';
import {isIgnoredRepositoryPath} from '../../../../../../ai/services/shared/conceptEdgeValidation.mjs';
import {importGraphJsonl}     from '../../../../../../ai/services/memory-core/helpers/graphJsonlImport.mjs';

const require    = createRequire(import.meta.url);
const Database   = require('better-sqlite3');
const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const repoRoot   = path.resolve(__dirname, '../../../../../../');
const scriptPath = path.join(repoRoot, 'ai/scripts/maintenance/reconcileExcludedGraphPaths.mjs');

/**
 * @summary Creates a disposable SQLite graph database matching `SQLite.mjs`'s Nodes/Edges FK schema.
 * @param {String} [dbPath=':memory:']
 * @returns {Object}
 */
function createGraphDb(dbPath = ':memory:') {
    const db = new Database(dbPath);
    db.pragma('foreign_keys = ON');
    db.exec(`
        CREATE TABLE Nodes (
            id TEXT PRIMARY KEY,
            user_id TEXT,
            data TEXT NOT NULL
        );
        CREATE TABLE Edges (
            id TEXT PRIMARY KEY,
            user_id TEXT,
            source TEXT NOT NULL,
            target TEXT NOT NULL,
            type TEXT NOT NULL,
            data TEXT NOT NULL,
            FOREIGN KEY (source) REFERENCES Nodes(id) ON DELETE CASCADE,
            FOREIGN KEY (target) REFERENCES Nodes(id) ON DELETE CASCADE
        );
    `);
    return db;
}

/**
 * @summary Inserts a canonical Native Edge Graph node row into SQLite.
 * @param {Object} db
 * @param {Object} node
 */
function seedNode(db, node) {
    db.prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, ?, ?)').run(
        node.id,
        node.properties?.userId ?? null,
        JSON.stringify(node)
    );
}

/**
 * @summary Inserts a canonical Native Edge Graph edge row into SQLite.
 * @param {Object} db
 * @param {Object} edge
 */
function seedEdge(db, edge) {
    db.prepare('INSERT INTO Edges (id, user_id, source, target, type, data) VALUES (?, ?, ?, ?, ?, ?)').run(
        edge.id,
        edge.properties?.userId ?? null,
        edge.source,
        edge.target,
        edge.type,
        JSON.stringify(edge)
    );
}

/**
 * @summary Reads exact sorted persisted node and edge IDs directly from SQLite.
 * @param {Object} db
 * @returns {{nodeIds: String[], edgeIds: String[]}}
 */
function readPersistedIds(db) {
    return {
        nodeIds: db.prepare('SELECT id FROM Nodes ORDER BY id ASC').all().map(row => row.id),
        edgeIds: db.prepare('SELECT id FROM Edges ORDER BY id ASC').all().map(row => row.id)
    };
}

/**
 * @summary Writes JSONL node/edge records to a temporary bundle file.
 * @param {String}   filePath
 * @param {Object[]} records
 */
function writeGraphJsonl(filePath, records) {
    fs.mkdirSync(path.dirname(filePath), {recursive: true});
    fs.writeFileSync(filePath, records.map(record => JSON.stringify(record)).join('\n') + '\n', 'utf8');
}

/**
 * @summary Seeds a representative mixed graph with valid workspace files, concepts, and excluded noise nodes.
 * @param {Object} db
 */
function seedMixedFixture(db) {
    seedNode(db, {id: 'project-root', label: 'SYSTEM_ANCHOR', properties: {name: 'neo'}});
    seedNode(db, {id: 'concept-C', label: 'CONCEPT', properties: {name: 'Concept C'}});
    seedNode(db, {id: 'file-src/keep.mjs', label: 'FILE', properties: {path: 'src/keep.mjs'}});
    seedNode(db, {id: 'file-src/wake-receiver/README.md', label: 'FILE', properties: {path: 'src/wake-receiver/README.md'}});
    seedNode(db, {id: 'file-.git/HEAD', label: 'FILE', properties: {path: '.git/HEAD'}});
    seedNode(db, {id: 'file-apps/x/.git/config', label: 'FILE', properties: {path: 'apps/x/.git/config'}});
    seedNode(db, {id: 'file-var/wake-receiver/records/wake-1.json', label: 'FILE', properties: {path: 'var/wake-receiver/records/wake-1.json'}});
    seedNode(db, {id: 'file-var/wake-receiver/records', label: 'DIRECTORY', properties: {path: 'var/wake-receiver/records'}});

    // Valid structural and concept edges
    seedEdge(db, {id: 'e-root-keep', source: 'project-root', target: 'file-src/keep.mjs', type: 'CONTAINS'});
    seedEdge(db, {id: 'e-c-keep', source: 'concept-C', target: 'file-src/keep.mjs', type: 'REFERENCES'});
    seedEdge(db, {id: 'e-root-wr-doc', source: 'project-root', target: 'file-src/wake-receiver/README.md', type: 'CONTAINS'});

    // Incident incoming, outgoing, and internal edges on excluded nodes
    seedEdge(db, {id: 'e-root-git-head', source: 'project-root', target: 'file-.git/HEAD', type: 'CONTAINS'});
    seedEdge(db, {id: 'e-git-head-c', source: 'file-.git/HEAD', target: 'concept-C', type: 'REFERENCES'});
    seedEdge(db, {id: 'e-root-nested-git', source: 'project-root', target: 'file-apps/x/.git/config', type: 'CONTAINS'});
    seedEdge(db, {id: 'e-wr-dir-file', source: 'file-var/wake-receiver/records', target: 'file-var/wake-receiver/records/wake-1.json', type: 'CONTAINS'});
    seedEdge(db, {id: 'e-wr-file-c', source: 'file-var/wake-receiver/records/wake-1.json', target: 'concept-C', type: 'REFERENCES'});
}

test.describe('reconcileExcludedGraphPaths maintenance primitive (#2841)', () => {
    let tempRoot;

    test.beforeEach(() => {
        expect(typeof Neo.ns).toBe('function');
        expect(typeof core.Base).toBe('function');
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-reconcile-2841-'));
    });

    test.afterEach(() => {
        if (tempRoot && fs.existsSync(tempRoot)) {
            fs.rmSync(tempRoot, {recursive: true, force: true});
        }
    });

    test('(a)-(c) dry-run audit vs apply prune removes excluded nodes and both incoming/outgoing edges while preserving valid CONCEPT -> FILE controls', () => {
        const db = createGraphDb();

        try {
            seedMixedFixture(db);
            const initialIds = readPersistedIds(db);

            // (a) Dry-run leaves DB completely untouched
            const preview = reconcileExcludedGraphPaths(db, {apply: false});

            expect(preview.mode).toBe('dry-run');
            expect(preview.applied).toBe(false);
            expect(preview.certifiedClean).toBe(false);
            expect(preview.audit.excludedNodeIds).toEqual([
                'file-.git/HEAD',
                'file-apps/x/.git/config',
                'file-var/wake-receiver/records',
                'file-var/wake-receiver/records/wake-1.json'
            ]);
            expect(preview.audit.totals.byCategory).toEqual({
                'wake-receiver': 2,
                git            : 2,
                other          : 0
            });
            expect(preview.audit.incidentEdges).toEqual({
                total   : 5,
                incoming: 3,
                outgoing: 3,
                internal: 1
            });
            expect(preview.audit.validControl).toEqual({
                fileNodes         : 2,
                directoryNodes    : 0,
                containsEdges     : 2,
                incomingReferences: 1
            });
            expect(readPersistedIds(db)).toEqual(initialIds);

            // (b)-(c) Apply prune removes excluded nodes + incoming & outgoing incident edges, preserving valid workspace files & CONCEPT -> keep
            const applied = reconcileExcludedGraphPaths(db, {
                apply              : true,
                expectedFingerprint: preview.audit.selectionFingerprint
            });

            expect(applied.mode).toBe('apply');
            expect(applied.applied).toBe(true);
            expect(applied.certifiedClean).toBe(true);
            expect(applied.driftReassessed).toBe(false);
            expect(applied.removed).toEqual({
                nodes        : 4,
                edges        : 5,
                incomingEdges: 3,
                outgoingEdges: 3
            });
            expect(applied.after.clean).toBe(true);
            expect(applied.after.excludedNodeIds).toEqual([]);
            expect(applied.after.validControl).toEqual({
                fileNodes         : 2,
                directoryNodes    : 0,
                containsEdges     : 2,
                incomingReferences: 1
            });

            expect(readPersistedIds(db)).toEqual({
                nodeIds: [
                    'concept-C',
                    'file-src/keep.mjs',
                    'file-src/wake-receiver/README.md',
                    'project-root'
                ],
                edgeIds: [
                    'e-c-keep',
                    'e-root-keep',
                    'e-root-wr-doc'
                ]
            });
        } finally {
            db.close();
        }
    });

    test('(d) dirty-target + clean-bundle merge stays flagged until reconciled; isolated 3-root clean import + #2836/#2875 walk stays clean', async () => {
        const db = createGraphDb();

        try {
            // Dirty target already contains an excluded node and both incident edges
            seedNode(db, {id: 'project-root', label: 'SYSTEM_ANCHOR', properties: {name: 'neo'}});
            seedNode(db, {id: 'concept-C', label: 'CONCEPT', properties: {name: 'Concept C'}});
            seedNode(db, {id: 'file-src/keep.mjs', label: 'FILE', properties: {path: 'src/keep.mjs'}});
            seedNode(db, {id: 'file-.git/HEAD', label: 'FILE', properties: {path: '.git/HEAD'}});
            seedEdge(db, {id: 'e-c-keep', source: 'concept-C', target: 'file-src/keep.mjs', type: 'REFERENCES'});
            seedEdge(db, {id: 'e-root-git', source: 'project-root', target: 'file-.git/HEAD', type: 'CONTAINS'});
            seedEdge(db, {id: 'e-git-c', source: 'file-.git/HEAD', target: 'concept-C', type: 'REFERENCES'});

            // Merge a completely clean bundle into the dirty target (exact disaster-recovery semantics preserved)
            const cleanBundleFile = path.join(tempRoot, 'clean-bundle', 'graph-backup-clean.jsonl');
            writeGraphJsonl(cleanBundleFile, [
                {type: 'node', data: {id: 'project-root', label: 'SYSTEM_ANCHOR', properties: {name: 'neo'}}},
                {type: 'node', data: {id: 'concept-C', label: 'CONCEPT', properties: {name: 'Concept C'}}},
                {type: 'node', data: {id: 'file-src/keep.mjs', label: 'FILE', properties: {path: 'src/keep.mjs'}}},
                {type: 'edge', data: {id: 'e-c-keep', source: 'concept-C', target: 'file-src/keep.mjs', type: 'REFERENCES'}}
            ]);

            await importGraphJsonl({db, filePath: cleanBundleFile, mode: 'merge'});

            // Clean bundle merged into dirty target leaves stale excluded rows intact until audited & reconciled
            const postImportAudit = auditExcludedGraphPaths(db);
            expect(postImportAudit.clean).toBe(false);
            expect(postImportAudit.excludedNodeIds).toEqual(['file-.git/HEAD']);
            expect(postImportAudit.incidentEdgeIds).toEqual(['e-git-c', 'e-root-git']);

            const reconciled = reconcileExcludedGraphPaths(db, {
                apply              : true,
                expectedFingerprint: postImportAudit.selectionFingerprint
            });
            expect(reconciled.certifiedClean).toBe(true);
            expect(readPersistedIds(db)).toEqual({
                nodeIds: ['concept-C', 'file-src/keep.mjs', 'project-root'],
                edgeIds: ['e-c-keep']
            });
        } finally {
            db.close();
        }

        // Subprocess with all three DatabaseService.importDatabase roots physically isolated
        // (`file`, `NEO_BACKUP_PATH`, `cwd/dist/memory-backups`) + real FileSystemIngestor walk
        const
            isolatedCwd       = path.join(tempRoot, 'isolated-cwd'),
            isolatedBackupDir = path.join(tempRoot, 'isolated-backup-dir'),
            selectedBundleDir = path.join(tempRoot, 'selected-bundle-dir'),
            workspaceRoot     = path.join(tempRoot, 'workspace-root'),
            runnerScript      = path.join(tempRoot, 'isolated-three-root-check.mjs');

        fs.mkdirSync(isolatedCwd, {recursive: true});
        fs.mkdirSync(isolatedBackupDir, {recursive: true});
        fs.mkdirSync(path.join(workspaceRoot, 'src'), {recursive: true});
        fs.mkdirSync(path.join(workspaceRoot, '.git'), {recursive: true});
        fs.writeFileSync(path.join(workspaceRoot, 'src', 'keep.mjs'), 'export const ok = true;\n', 'utf8');
        fs.writeFileSync(path.join(workspaceRoot, '.git', 'HEAD'), 'ref: refs/heads/dev\n', 'utf8');

        writeGraphJsonl(path.join(selectedBundleDir, 'graph-backup-2026.jsonl'), [
            {type: 'node', data: {id: 'project-root', label: 'SYSTEM_ANCHOR', properties: {name: 'neo'}}},
            {type: 'node', data: {id: 'concept-C', label: 'CONCEPT', properties: {name: 'Concept C'}}},
            {type: 'node', data: {id: 'file-src/keep.mjs', label: 'FILE', properties: {path: 'src/keep.mjs'}}},
            {type: 'edge', data: {id: 'e-c-keep', source: 'concept-C', target: 'file-src/keep.mjs', type: 'REFERENCES'}}
        ]);

        fs.writeFileSync(runnerScript, `
            import path from 'node:path';
            import Neo from ${JSON.stringify(path.join(repoRoot, 'node_modules/neo.mjs/src/Neo.mjs'))};
            import * as core from ${JSON.stringify(path.join(repoRoot, 'node_modules/neo.mjs/src/core/_export.mjs'))};
            const {default: SystemLifecycleService} = await import(${JSON.stringify(path.join(repoRoot, 'ai/services/memory-core/lifecycle/SystemLifecycleService.mjs'))});
            const {default: DatabaseService}        = await import(${JSON.stringify(path.join(repoRoot, 'ai/services/memory-core/DatabaseService.mjs'))});
            const {default: GraphService}           = await import(${JSON.stringify(path.join(repoRoot, 'ai/services/memory-core/GraphService.mjs'))});
            const {default: FileSystemIngestor}     = await import(${JSON.stringify(path.join(repoRoot, 'ai/services/memory-core/FileSystemIngestor.mjs'))});
            const {auditExcludedGraphPaths}         = await import(${JSON.stringify(scriptPath)});

            if (!SystemLifecycleService._initPromise) { await SystemLifecycleService.initAsync(); } else { await SystemLifecycleService.ready(); }

            const db = GraphService.db.storage.db;
            db.prepare('DELETE FROM Edges').run();
            db.prepare('DELETE FROM Nodes').run();

            await DatabaseService.importDatabase({file: ${JSON.stringify(selectedBundleDir)}, mode: 'merge'});
            const walkResult = await FileSystemIngestor.syncWorkspaceToGraph({rootDir: ${JSON.stringify(workspaceRoot)}});
            const audit      = auditExcludedGraphPaths(db);
            const nodeIds    = db.prepare('SELECT id FROM Nodes ORDER BY id ASC').all().map(r => r.id);
            const edges      = db.prepare('SELECT id, source, target, type FROM Edges ORDER BY id ASC').all();

            // Negative control: placing an excluded graph file inside NEO_BACKUP_PATH contaminates directory-mode import
            // and is caught by auditExcludedGraphPaths via exact persisted IDs.
            const fsMod = await import('node:fs');
            fsMod.writeFileSync(path.join(${JSON.stringify(isolatedBackupDir)}, 'graph-backup-stray.jsonl'), [
                JSON.stringify({type: 'node', data: {id: 'file-.env', label: 'FILE', properties: {path: './.env'}}}),
                JSON.stringify({type: 'edge', data: {id: 'e-root-env', source: 'project-root', target: 'file-.env', type: 'CONTAINS'}})
            ].join('\\n') + '\\n', 'utf8');
            await DatabaseService.importDatabase({file: ${JSON.stringify(selectedBundleDir)}, mode: 'merge'});
            const contaminatedAudit = auditExcludedGraphPaths(db);

            console.log(JSON.stringify({
                walkStatus       : walkResult.status,
                clean            : audit.clean,
                excludedNodeIds  : audit.excludedNodeIds,
                nodeIds,
                edgeIds          : edges.map(e => e.id),
                hasRootSrcEdge   : edges.some(e => e.source === 'project-root' && e.target === 'file-src' && e.type === 'CONTAINS'),
                hasSrcKeepEdge   : edges.some(e => e.source === 'file-src' && e.target === 'file-src/keep.mjs' && e.type === 'CONTAINS'),
                contaminatedClean: contaminatedAudit.clean,
                contaminatedIds  : contaminatedAudit.excludedNodeIds
            }));
            process.exit(0);
        `, 'utf8');

        const rawOutput = execFileSync(process.execPath, [runnerScript], {
            cwd     : isolatedCwd,
            encoding: 'utf8',
            env     : {
                ...process.env,
                UNIT_TEST_MODE : 'true',
                NEO_BACKUP_PATH: isolatedBackupDir
            }
        });

        const parsed = JSON.parse(rawOutput.trim().split('\n').at(-1));
        expect(parsed.walkStatus).toBe('completed');
        expect(parsed.clean).toBe(true);
        expect(parsed.excludedNodeIds).toEqual([]);
        expect(parsed.nodeIds).toContain('file-src');
        expect(parsed.nodeIds).toContain('file-src/keep.mjs');
        expect(parsed.nodeIds).not.toContain('file-.git/HEAD');
        expect(parsed.edgeIds).toContain('e-c-keep');
        expect(parsed.hasRootSrcEdge).toBe(true);
        expect(parsed.hasSrcKeepEdge).toBe(true);
        expect(parsed.contaminatedClean).toBe(false);
        expect(parsed.contaminatedIds).toEqual(['file-.env']);
    });

    test('(e) preview-to-apply swap (.git/HEAD -> .git/config with identical counts) rejects under onDrift=reject and cleans cleanly under onDrift=reassess', () => {
        const db = createGraphDb();

        try {
            seedNode(db, {id: 'project-root', label: 'SYSTEM_ANCHOR', properties: {name: 'neo'}});
            seedNode(db, {id: 'concept-C', label: 'CONCEPT', properties: {name: 'Concept C'}});
            seedNode(db, {id: 'file-src/keep.mjs', label: 'FILE', properties: {path: 'src/keep.mjs'}});
            seedNode(db, {id: 'file-.git/HEAD', label: 'FILE', properties: {path: '.git/HEAD'}});
            seedEdge(db, {id: 'e-c-keep', source: 'concept-C', target: 'file-src/keep.mjs', type: 'REFERENCES'});
            seedEdge(db, {id: 'e-root-head', source: 'project-root', target: 'file-.git/HEAD', type: 'CONTAINS'});
            seedEdge(db, {id: 'e-head-c', source: 'file-.git/HEAD', target: 'concept-C', type: 'REFERENCES'});

            const preview = reconcileExcludedGraphPaths(db, {apply: false});
            expect(preview.audit.totals.excludedNodes).toBe(1);
            expect(preview.audit.incidentEdges).toEqual({total: 2, incoming: 1, outgoing: 1, internal: 0});

            // Mutate DB between preview and apply: swap .git/HEAD for .git/config with identical counts & edge directions
            db.prepare('DELETE FROM Edges WHERE id IN (?, ?)').run('e-root-head', 'e-head-c');
            db.prepare('DELETE FROM Nodes WHERE id = ?').run('file-.git/HEAD');
            seedNode(db, {id: 'file-.git/config', label: 'FILE', properties: {path: '.git/config'}});
            seedEdge(db, {id: 'e-root-config', source: 'project-root', target: 'file-.git/config', type: 'CONTAINS'});
            seedEdge(db, {id: 'e-config-c', source: 'file-.git/config', target: 'concept-C', type: 'REFERENCES'});

            const mutatedSnapshot = readPersistedIds(db);

            // Reject mode must fail closed and mutate zero rows
            let caughtError = null;
            try {
                reconcileExcludedGraphPaths(db, {
                    apply              : true,
                    expectedFingerprint: preview.audit.selectionFingerprint,
                    onDrift            : 'reject'
                });
            } catch (error) {
                caughtError = error;
            }

            expect(caughtError).not.toBeNull();
            expect(caughtError.code).toBe('GRAPH_RECONCILE_SELECTION_DRIFT');
            expect(caughtError.expectedFingerprint).toBe(preview.audit.selectionFingerprint);
            expect(caughtError.actualFingerprint).not.toBe(preview.audit.selectionFingerprint);
            expect(readPersistedIds(db)).toEqual(mutatedSnapshot);

            // Reassess mode deletes the freshly discovered .git/config and verifies zero residual excluded rows
            const reassessed = reconcileExcludedGraphPaths(db, {
                apply              : true,
                expectedFingerprint: preview.audit.selectionFingerprint,
                onDrift            : 'reassess'
            });

            expect(reassessed.certifiedClean).toBe(true);
            expect(reassessed.driftReassessed).toBe(true);
            expect(reassessed.removed).toEqual({nodes: 1, edges: 2, incomingEdges: 1, outgoingEdges: 1});
            expect(reassessed.after.clean).toBe(true);
            expect(readPersistedIds(db)).toEqual({
                nodeIds: ['concept-C', 'file-src/keep.mjs', 'project-root'],
                edgeIds: ['e-c-keep']
            });
        } finally {
            db.close();
        }
    });

    test('(f)-(g) post-legacy-import reconciliation after a second import and idempotent repeat apply preserve valid incoming references', async () => {
        const db = createGraphDb();

        try {
            const legacyBundleFile = path.join(tempRoot, 'legacy-bundle', 'graph-backup-legacy.jsonl');
            writeGraphJsonl(legacyBundleFile, [
                {type: 'node', data: {id: 'project-root', label: 'SYSTEM_ANCHOR', properties: {name: 'neo'}}},
                {type: 'node', data: {id: 'concept-C', label: 'CONCEPT', properties: {name: 'Concept C'}}},
                {type: 'node', data: {id: 'file-src/keep.mjs', label: 'FILE', properties: {path: 'src/keep.mjs'}}},
                {type: 'node', data: {id: 'file-.git/HEAD', label: 'FILE', properties: {path: '.git/HEAD'}}},
                {type: 'edge', data: {id: 'e-root-keep', source: 'project-root', target: 'file-src/keep.mjs', type: 'CONTAINS'}},
                {type: 'edge', data: {id: 'e-c-keep', source: 'concept-C', target: 'file-src/keep.mjs', type: 'REFERENCES'}},
                {type: 'edge', data: {id: 'e-root-git', source: 'project-root', target: 'file-.git/HEAD', type: 'CONTAINS'}},
                {type: 'edge', data: {id: 'e-git-c', source: 'file-.git/HEAD', target: 'concept-C', type: 'REFERENCES'}}
            ]);

            // First legacy import + reconciliation
            await importGraphJsonl({db, filePath: legacyBundleFile, mode: 'merge'});
            const firstRun = reconcileExcludedGraphPaths(db, {apply: true});
            expect(firstRun.certifiedClean).toBe(true);
            expect(firstRun.removed).toEqual({nodes: 1, edges: 2, incomingEdges: 1, outgoingEdges: 1});

            // (g) Idempotent repeat run without an intervening import removes zero rows and keeps valid edges
            const repeatRun = reconcileExcludedGraphPaths(db, {apply: true});
            expect(repeatRun.certifiedClean).toBe(true);
            expect(repeatRun.removed).toEqual({nodes: 0, edges: 0, incomingEdges: 0, outgoingEdges: 0});
            expect(readPersistedIds(db)).toEqual({
                nodeIds: ['concept-C', 'file-src/keep.mjs', 'project-root'],
                edgeIds: ['e-c-keep', 'e-root-keep']
            });

            // (f) Second legacy import re-introduces excluded rows; post-import audit catches and cleans them again
            await importGraphJsonl({db, filePath: legacyBundleFile, mode: 'merge'});
            const afterSecondImport = auditExcludedGraphPaths(db);
            expect(afterSecondImport.clean).toBe(false);
            expect(afterSecondImport.excludedNodeIds).toEqual(['file-.git/HEAD']);

            const secondRun = reconcileExcludedGraphPaths(db, {
                apply              : true,
                expectedFingerprint: afterSecondImport.selectionFingerprint
            });
            expect(secondRun.certifiedClean).toBe(true);
            expect(secondRun.removed).toEqual({nodes: 1, edges: 2, incomingEdges: 1, outgoingEdges: 1});
            expect(readPersistedIds(db)).toEqual({
                nodeIds: ['concept-C', 'file-src/keep.mjs', 'project-root'],
                edgeIds: ['e-c-keep', 'e-root-keep']
            });
        } finally {
            db.close();
        }
    });

    test('CLI parses flags cleanly and executes dry-run -> apply against a disposable SQLite file', () => {
        expect(parseArgs(['--db', '/tmp/graph.sqlite', '--apply', '--expected-fingerprint', 'abc123', '--reassess-on-drift', '--json'])).toEqual({
            dbPath             : path.resolve('/tmp/graph.sqlite'),
            apply              : true,
            expectedFingerprint: 'abc123',
            onDrift            : 'reassess',
            json               : true
        });

        const dbFile = path.join(tempRoot, 'cli-graph.sqlite');
        const db     = createGraphDb(dbFile);
        try {
            seedMixedFixture(db);
        } finally {
            db.close();
        }

        const dryJson = JSON.parse(execFileSync(process.execPath, [scriptPath, '--db', dbFile, '--json'], {encoding: 'utf8'}));
        expect(dryJson.mode).toBe('dry-run');
        expect(dryJson.certifiedClean).toBe(false);
        expect(dryJson.totals.excludedNodes).toBe(4);

        const applyJson = JSON.parse(execFileSync(process.execPath, [
            scriptPath,
            '--db', dbFile,
            '--apply',
            '--expected-fingerprint', dryJson.selectionFingerprint,
            '--json'
        ], {encoding: 'utf8'}));

        expect(applyJson.mode).toBe('apply');
        expect(applyJson.certifiedClean).toBe(true);
        expect(applyJson.removed).toEqual({nodes: 4, edges: 5, incomingEdges: 3, outgoingEdges: 3});
        expect(applyJson.after.totals.excludedNodes).toBe(0);
    });

    test('preserves writer-significant leading and trailing spaces in persisted file paths through preview, apply, and repeat', () => {
        const db = createGraphDb();

        try {
            const entries = [
                {path: ' dist/readme.md',               edgeId: 'e-c-dist-space', excluded: false},
                {path: 'src/data.png ',                 edgeId: 'e-c-png-space',  excluded: false},
                {path: '.git/HEAD',                     edgeId: 'e-c-git-head',   excluded: true},
                {path: 'src/keep.mjs',                  edgeId: 'e-c-keep',       excluded: false},
                {path: 'src/wake-receiver/README.md',   edgeId: 'e-c-wr-doc',     excluded: false}
            ];

            seedNode(db, {id: 'concept-C', label: 'CONCEPT', properties: {name: 'Concept C'}});

            for (const entry of entries) {
                const nodeId = FileSystemIngestor.getRepositoryNodeId(entry.path);
                expect(isIgnoredRepositoryPath(entry.path, false)).toBe(entry.excluded);
                expect(parsePersistedPathNode({
                    id  : nodeId,
                    data: JSON.stringify({id: nodeId, label: 'FILE', properties: {path: entry.path}})
                }).relativePath).toBe(entry.path);

                seedNode(db, {id: nodeId, label: 'FILE', properties: {path: entry.path}});
                seedEdge(db, {id: entry.edgeId, source: 'concept-C', target: nodeId, type: 'REFERENCES'});
            }

            const expectedRetained = {
                nodeIds: [
                    'concept-C',
                    FileSystemIngestor.getRepositoryNodeId(' dist/readme.md'),
                    FileSystemIngestor.getRepositoryNodeId('src/data.png '),
                    FileSystemIngestor.getRepositoryNodeId('src/keep.mjs'),
                    FileSystemIngestor.getRepositoryNodeId('src/wake-receiver/README.md')
                ].sort(),
                edgeIds: [
                    'e-c-dist-space',
                    'e-c-keep',
                    'e-c-png-space',
                    'e-c-wr-doc'
                ]
            };

            const preview = reconcileExcludedGraphPaths(db, {apply: false});
            expect(preview.certifiedClean).toBe(false);
            expect(preview.audit.excludedNodeIds).toEqual([FileSystemIngestor.getRepositoryNodeId('.git/HEAD')]);
            expect(preview.audit.incidentEdgeIds).toEqual(['e-c-git-head']);
            expect(preview.audit.validControl).toEqual({
                fileNodes         : 4,
                directoryNodes    : 0,
                containsEdges     : 0,
                incomingReferences: 4
            });

            const applied = reconcileExcludedGraphPaths(db, {
                apply              : true,
                expectedFingerprint: preview.audit.selectionFingerprint
            });
            expect(applied.certifiedClean).toBe(true);
            expect(applied.removed).toEqual({nodes: 1, edges: 1, incomingEdges: 1, outgoingEdges: 0});
            expect(applied.after.excludedNodeIds).toEqual([]);
            expect(applied.after.validControl.incomingReferences).toBe(4);
            expect(readPersistedIds(db)).toEqual(expectedRetained);

            const repeat = reconcileExcludedGraphPaths(db, {apply: true});
            expect(repeat.certifiedClean).toBe(true);
            expect(repeat.removed).toEqual({nodes: 0, edges: 0, incomingEdges: 0, outgoingEdges: 0});
            expect(readPersistedIds(db)).toEqual(expectedRetained);
        } finally {
            db.close();
        }
    });
});
