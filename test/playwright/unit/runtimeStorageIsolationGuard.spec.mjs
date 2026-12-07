import {expect, test}   from '@playwright/test';
import fs               from 'node:fs';
import {createRequire}  from 'node:module';
import os               from 'node:os';
import path             from 'node:path';
import {pathToFileURL}  from 'node:url';
import {hasBrainTier}   from '../playwright.config.unit.mjs';
import {
    assertChromaTargetIsolated,
    assertSqliteTargetIsolated,
    classifyChromaTarget,
    classifySqliteTarget,
    formatStorageIsolationReachReport,
    getRuntimeStorageIsolationStatus,
    resolveRealPath
} from '../runtimeStorageIsolationGuard.mjs';

const
    repoRoot     = path.resolve(import.meta.dirname, '../../..'),
    brainPresent = hasBrainTier(repoRoot),
    require      = createRequire(import.meta.url);

test.describe('test/playwright/runtimeStorageIsolationGuard — pure classifiers', () => {
    test('classifySqliteTarget allows anonymous, :memory:, Buffer, and mode=memory URIs', () => {
        for (const target of ['', '   ', undefined, null, ':memory:', ' :memory: ', Buffer.from('sqlite')]) {
            expect(classifySqliteTarget(target).allowed, String(target)).toBe(true);
        }

        expect(classifySqliteTarget('file:memdb1?mode=memory&cache=shared')).toMatchObject({
            allowed: true,
            reason : 'sqlite-uri-memory'
        });
        expect(classifySqliteTarget('file::memory:?cache=shared')).toMatchObject({
            allowed: true,
            reason : 'sqlite-uri-memory'
        });
    });

    test('classifySqliteTarget normalizes symlinks via nearest existing ancestor (macOS /var/folders and /tmp)', () => {
        const fakeRealpath = target => {
            if (target === '/var/folders/abc/T') return '/private/var/folders/abc/T';
            if (target === '/private/var/folders/abc/T') return '/private/var/folders/abc/T';
            if (target === '/tmp') return '/private/tmp';
            if (target === '/private/tmp') return '/private/tmp';
            if (target === '/repo/tmp') return '/repo/tmp';
            throw Object.assign(new Error(`ENOENT: ${target}`), {code: 'ENOENT'});
        };

        expect(resolveRealPath('/var/folders/abc/T/nested/missing.sqlite', fakeRealpath))
            .toBe('/private/var/folders/abc/T/nested/missing.sqlite');

        expect(classifySqliteTarget('/var/folders/abc/T/nested/unit.sqlite', {
            tmpDir      : '/var/folders/abc/T',
            repoTmpDir  : '/repo/tmp',
            realpathSync: fakeRealpath
        })).toMatchObject({
            allowed: true,
            reason : 'disposable-root'
        });

        expect(classifySqliteTarget('/tmp/worker-0/unit.sqlite', {
            tmpDir      : '/private/tmp',
            repoTmpDir  : '/repo/tmp',
            realpathSync: fakeRealpath
        })).toMatchObject({
            allowed: true,
            reason : 'disposable-root'
        });
    });

    test('classifySqliteTarget allows NEO_TEST_STORAGE_ROOT, <repoRoot>/tmp, and explicit allowedRoots', () => {
        const storageRoot = path.join(os.tmpdir(), 'neo-storage-root-spec');

        expect(classifySqliteTarget(path.join(storageRoot, 'worker-0', 'graph.sqlite'), {storageRoot}))
            .toMatchObject({allowed: true, reason: 'disposable-root'});
        expect(classifySqliteTarget(path.join(repoRoot, 'tmp', 'unit-scratch.sqlite')))
            .toMatchObject({allowed: true, reason: 'disposable-root'});
        expect(classifySqliteTarget('/custom/disposable/db.sqlite', {
            tmpDir      : '/os/tmp',
            repoTmpDir  : '/repo/tmp',
            allowedRoots: ['/custom/disposable'],
            realpathSync: value => value
        })).toMatchObject({allowed: true, reason: 'disposable-root'});
    });

    test('classifySqliteTarget refuses production paths and rejects substring "test" false-allows', () => {
        const prodGraph = path.join(repoRoot, '.neo-ai-data', 'sqlite', 'memory-core-graph.sqlite');

        expect(classifySqliteTarget(prodGraph).allowed).toBe(false);
        expect(classifySqliteTarget('/live/prod-test-dir/graph.sqlite', {
            tmpDir      : '/os/tmp',
            repoTmpDir  : '/repo/tmp',
            realpathSync: value => value
        }).allowed).toBe(false);
        expect(classifySqliteTarget('/tmp-evil/graph.sqlite', {
            tmpDir      : '/tmp',
            repoTmpDir  : '/repo/tmp',
            realpathSync: value => value
        }).allowed).toBe(false);
        expect(classifySqliteTarget('file:/live/prod.sqlite?mode=rwc', {
            tmpDir      : '/tmp',
            repoTmpDir  : '/repo/tmp',
            realpathSync: value => value
        }).allowed).toBe(false);

        expect(() => assertSqliteTargetIsolated(prodGraph)).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:.*memory-core-graph\.sqlite/);
    });

    test('classifyChromaTarget refuses default/explicit prod port 8000 and allows run-scoped testPort or ephemeral ports', () => {
        expect(classifyChromaTarget(undefined, {testPort: 18180, prodPort: 8000})).toMatchObject({
            allowed: false,
            reason : 'production-chroma-port',
            port   : 8000
        });
        expect(classifyChromaTarget({host: '127.0.0.1'}, {testPort: 18180, prodPort: 8000}).allowed).toBe(false);
        expect(classifyChromaTarget({host: '127.0.0.1', port: 8000}, {testPort: 18180, prodPort: 8000}).allowed).toBe(false);
        expect(classifyChromaTarget({host: '127.0.0.1', port: '8000'}, {testPort: 18180, prodPort: 8000}).allowed).toBe(false);
        expect(classifyChromaTarget({path: 'http://127.0.0.1:8000'}, {testPort: 18180, prodPort: 8000}).allowed).toBe(false);

        expect(classifyChromaTarget({
            host    : '127.0.0.1',
            port    : 18180,
            database: 'default_database'
        }, {testPort: 18180, prodPort: 8000})).toMatchObject({
            allowed: true,
            reason : 'run-scoped-test-chroma',
            port   : 18180
        });
        expect(classifyChromaTarget({path: 'http://127.0.0.1:18180'}, {testPort: 18180, prodPort: 8000})).toMatchObject({
            allowed: true,
            reason : 'run-scoped-test-chroma',
            port   : 18180
        });
        expect(classifyChromaTarget({host: '127.0.0.1', port: 54321}, {testPort: 18180, prodPort: 8000})).toMatchObject({
            allowed: true,
            reason : 'ephemeral-non-prod-port',
            port   : 54321
        });

        expect(() => assertChromaTargetIsolated(undefined, {clientKind: 'ChromaClient', testPort: 18180}))
            .toThrow(/UNIT_STORAGE_ISOLATION_GUARD:.*ChromaClient.*8000/);
    });
});

test.describe('test/playwright/runtimeStorageIsolationGuard — live worker enforcement & reach report', () => {
    test('reports active state and explicit enforcement reach statement', () => {
        const
            status = getRuntimeStorageIsolationStatus(),
            report = formatStorageIsolationReachReport();

        expect(status.active).toBe(true);
        expect(report).toContain('active=true');
        expect(report).toContain('test/playwright/unit/**');
        expect(report).toContain('better-sqlite3');
        expect(report).toContain('ChromaClient');
        expect(report).toContain('AdminClient');
        expect(report).toContain('NODE_OPTIONS');
        expect(report).toContain('hostBarrelRuntimeReach.spec.mjs');
    });

    test('intercepts ESM static import, dynamic import, and CJS createRequire for better-sqlite3', async () => {
        test.skip(!brainPresent, 'Brain-tier dependencies are not installed');

        const
            tempDir        = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-guard-sqlite-')),
            staticModPath  = path.join(tempDir, 'static-sqlite-importer.mjs'),
            disposableDb   = path.join(tempDir, 'allowed.sqlite'),
            prodDb         = path.join(repoRoot, '.neo-ai-data', 'sqlite', 'memory-core-graph.sqlite'),
            sqliteResolved = import.meta.resolve('better-sqlite3');

        fs.writeFileSync(
            staticModPath,
            `import Database from ${JSON.stringify(sqliteResolved)};\nexport default Database;\n`
        );

        try {
            const
                {default: StaticDatabase}                        = await import(pathToFileURL(staticModPath).href),
                {default: DynamicDatabase, SqliteError}          = await import('better-sqlite3'),
                CjsDatabase                                      = require('better-sqlite3'),
                before                                           = getRuntimeStorageIsolationStatus();

            expect(typeof SqliteError).toBe('function');
            expect(StaticDatabase).toBe(DynamicDatabase);
            expect(CjsDatabase).toBe(DynamicDatabase);

            const memDb = new StaticDatabase(':memory:');
            expect(memDb instanceof StaticDatabase).toBe(true);
            memDb.close();

            const tmpDb = DynamicDatabase(disposableDb);
            expect(tmpDb instanceof DynamicDatabase).toBe(true);
            tmpDb.close();

            expect(() => new StaticDatabase(prodDb)).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new DynamicDatabase(prodDb)).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new CjsDatabase(prodDb)).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => CjsDatabase(prodDb)).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);

            const after = getRuntimeStorageIsolationStatus();
            expect(after.sqliteChecked).toBeGreaterThanOrEqual(before.sqliteChecked + 6);
            expect(after.sqliteBlocked).toBeGreaterThanOrEqual(before.sqliteBlocked + 4);
        } finally {
            fs.rmSync(tempDir, {force: true, recursive: true});
        }
    });

    test('intercepts ChromaClient and AdminClient in ESM + CJS while preserving module exports', async () => {
        test.skip(!brainPresent, 'Brain-tier dependencies are not installed');

        const
            esmChroma  = await import('chromadb'),
            cjsChroma  = require('chromadb'),
            before     = getRuntimeStorageIsolationStatus(),
            prevPort   = process.env.NEO_CHROMA_PORT_TEST,
            activePort = Number(prevPort) || 19234;

        expect(typeof esmChroma.knownEmbeddingFunctions).toBe('object');
        expect(typeof esmChroma.registerEmbeddingFunction).toBe('function');

        if (!prevPort) {
            process.env.NEO_CHROMA_PORT_TEST = String(activePort);
        }

        try {
            expect(() => new esmChroma.ChromaClient()).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new esmChroma.ChromaClient({host: '127.0.0.1', port: 8000})).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new esmChroma.AdminClient({host: '127.0.0.1', port: 8000})).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new cjsChroma.ChromaClient()).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new cjsChroma.AdminClient({host: '127.0.0.1', port: 8000})).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);

            const allowedTestClient = new esmChroma.ChromaClient({host: '127.0.0.1', port: activePort});
            expect(allowedTestClient instanceof esmChroma.ChromaClient).toBe(true);

            const allowedMockClient = new esmChroma.ChromaClient({host: '127.0.0.1', port: 54321});
            expect(allowedMockClient instanceof esmChroma.ChromaClient).toBe(true);

            const after = getRuntimeStorageIsolationStatus();
            expect(after.chromaChecked).toBeGreaterThanOrEqual(before.chromaChecked + 7);
            expect(after.chromaBlocked).toBeGreaterThanOrEqual(before.chromaBlocked + 5);
        } finally {
            if (prevPort === undefined) {
                delete process.env.NEO_CHROMA_PORT_TEST;
            } else {
                process.env.NEO_CHROMA_PORT_TEST = prevPort;
            }
        }
    });
});
