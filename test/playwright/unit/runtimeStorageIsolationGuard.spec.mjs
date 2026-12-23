import {expect, test}   from '@playwright/test';
import {execFileSync}   from 'node:child_process';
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
    registerRunOwnedChromaEndpoint,
    registerRunOwnedSqliteRoot,
    resolveRealPath
} from '../runtimeStorageIsolationGuard.mjs';

const
    repoRoot     = path.resolve(import.meta.dirname, '../../..'),
    brainPresent = hasBrainTier(repoRoot),
    require      = createRequire(import.meta.url);

test.describe('test/playwright/runtimeStorageIsolationGuard — pure classifiers', () => {
    test('classifySqliteTarget allows anonymous, :memory:, Buffer, fd, and mode=memory URIs', () => {
        for (const target of ['', '   ', undefined, null, ':memory:', ' :memory: ', 3, Buffer.from('sqlite')]) {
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

    test('classifySqliteTarget normalizes symlinks via nearest existing ancestor for run-owned roots', () => {
        const fakeRealpath = target => {
            if (target === '/var/folders/abc/T/neo-playwright-1') return '/private/var/folders/abc/T/neo-playwright-1';
            if (target === '/private/var/folders/abc/T/neo-playwright-1') return '/private/var/folders/abc/T/neo-playwright-1';
            if (target === '/tmp/neo-playwright-1') return '/private/tmp/neo-playwright-1';
            if (target === '/private/tmp/neo-playwright-1') return '/private/tmp/neo-playwright-1';
            throw Object.assign(new Error(`ENOENT: ${target}`), {code: 'ENOENT'});
        };

        expect(resolveRealPath('/var/folders/abc/T/neo-playwright-1/nested/missing.sqlite', fakeRealpath))
            .toBe('/private/var/folders/abc/T/neo-playwright-1/nested/missing.sqlite');

        expect(classifySqliteTarget('/var/folders/abc/T/neo-playwright-1/nested/unit.sqlite', {
            storageRoot : '/private/var/folders/abc/T/neo-playwright-1',
            realpathSync: fakeRealpath
        })).toMatchObject({allowed: true, reason: 'run-owned-root'});

        expect(classifySqliteTarget('/tmp/neo-playwright-1/worker-0/unit.sqlite', {
            storageRoot : '/private/tmp/neo-playwright-1',
            realpathSync: fakeRealpath
        })).toMatchObject({allowed: true, reason: 'run-owned-root'});
    });

    test('classifySqliteTarget allows ONLY storageRoot / explicit allowedRoots and refuses generic tmp/repo-tmp/prod', () => {
        const
            storageRoot = path.join(os.tmpdir(), 'neo-storage-root-spec'),
            prodGraph   = path.join(repoRoot, '.neo-ai-data', 'sqlite', 'memory-core-graph.sqlite'),
            repoTmpDb   = path.join(repoRoot, 'tmp', 'stale.sqlite');

        expect(classifySqliteTarget(path.join(storageRoot, 'worker-0', 'graph.sqlite'), {storageRoot}))
            .toMatchObject({allowed: true, reason: 'run-owned-root'});
        expect(classifySqliteTarget('/custom/disposable/db.sqlite', {
            allowedRoots: ['/custom/disposable'],
            realpathSync: value => value
        })).toMatchObject({allowed: true, reason: 'run-owned-root'});

        expect(classifySqliteTarget('/tmp/other.sqlite', {realpathSync: value => value}))
            .toMatchObject({allowed: false, reason: 'non-run-owned-path'});
        expect(classifySqliteTarget('/var/folders/abc/T/other-run.sqlite', {
            storageRoot : '/var/folders/abc/T/neo-playwright-this-run',
            realpathSync: value => value
        })).toMatchObject({allowed: false, reason: 'non-run-owned-path'});
        expect(classifySqliteTarget(repoTmpDb, {storageRoot}))
            .toMatchObject({allowed: false, reason: 'non-run-owned-path'});
        expect(classifySqliteTarget(prodGraph, {storageRoot})).toMatchObject({allowed: false, reason: 'non-run-owned-path'});
        expect(classifySqliteTarget('/live/prod-test-dir/graph.sqlite', {
            storageRoot : '/var/folders/abc/T/neo-playwright-this-run',
            realpathSync: value => value
        }).allowed).toBe(false);
        expect(classifySqliteTarget('file:/live/prod.sqlite?mode=rwc', {
            storageRoot : '/tmp/neo-playwright-this-run',
            realpathSync: value => value
        }).allowed).toBe(false);

        expect(() => assertSqliteTargetIsolated(prodGraph, {storageRoot}))
            .toThrow(/UNIT_STORAGE_ISOLATION_GUARD:.*memory-core-graph\.sqlite/);
    });

    test('classifyChromaTarget allows only loopback testPort and registered endpoints; refuses prod and unregistered endpoints', () => {
        expect(classifyChromaTarget(undefined, {testPort: 18180, prodPort: 8000})).toMatchObject({
            allowed: false,
            reason : 'production-chroma-port',
            port   : 8000
        });
        expect(classifyChromaTarget({host: '127.0.0.1'}, {testPort: 18180, prodPort: 8000}).allowed).toBe(false);
        expect(classifyChromaTarget({host: '127.0.0.1', port: 8000}, {testPort: 18180, prodPort: 8000}).allowed).toBe(false);
        expect(classifyChromaTarget({host: '127.0.0.1', port: '8000'}, {testPort: 18180, prodPort: 8000}).allowed).toBe(false);
        expect(classifyChromaTarget({path: 'http://127.0.0.1:8000'}, {testPort: 18180, prodPort: 8000}).allowed).toBe(false);

        expect(classifyChromaTarget({host: '127.0.0.1', port: 54321}, {testPort: 18180, prodPort: 8000})).toMatchObject({
            allowed: false,
            reason : 'unregistered-chroma-endpoint',
            port   : 54321
        });
        expect(classifyChromaTarget({host: '127.0.0.1', port: 8001}, {testPort: 18180, prodPort: 8000})).toMatchObject({
            allowed: false,
            reason : 'unregistered-chroma-endpoint',
            port   : 8001
        });
        expect(classifyChromaTarget({host: 'remote-chroma.example', port: 9000}, {testPort: 18180, prodPort: 8000})).toMatchObject({
            allowed: false,
            reason : 'unregistered-chroma-endpoint',
            port   : 9000
        });
        expect(classifyChromaTarget({host: 'remote-chroma.example', port: 18180}, {testPort: 18180, prodPort: 8000})).toMatchObject({
            allowed: false,
            reason : 'unregistered-chroma-endpoint',
            port   : 18180
        });

        for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]']) {
            expect(classifyChromaTarget({host, port: 18180, database: 'default_database'}, {testPort: 18180, prodPort: 8000}))
                .toMatchObject({allowed: true, reason: 'run-scoped-test-chroma', port: 18180});
        }
        expect(classifyChromaTarget({path: 'http://127.0.0.1:18180'}, {testPort: 18180, prodPort: 8000}))
            .toMatchObject({allowed: true, reason: 'run-scoped-test-chroma', port: 18180});

        expect(classifyChromaTarget({host: 'localhost', port: 54321}, {
            testPort        : 18180,
            prodPort        : 8000,
            allowedEndpoints: [{host: '127.0.0.1', port: 54321}]
        })).toMatchObject({allowed: true, reason: 'registered-run-mock', port: 54321});

        // Production exclusion must win when testPort or allowedEndpoints conflict with prodPort.
        expect(classifyChromaTarget({host: '127.0.0.1', port: 18180}, {
            testPort        : 18180,
            prodPort        : 18180,
            allowedEndpoints: [{host: '127.0.0.1', port: 18180}]
        })).toMatchObject({allowed: false, reason: 'production-chroma-port', port: 18180});
        expect(classifyChromaTarget({host: 'localhost', port: 8000}, {
            testPort: 8000,
            prodPort: 8000
        })).toMatchObject({allowed: false, reason: 'production-chroma-port', port: 8000});

        expect(() => assertChromaTargetIsolated({host: '127.0.0.1', port: 18180}, {
            clientKind: 'ChromaClient',
            testPort  : 18180,
            prodPort  : 18180
        })).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:.*production Chroma port 18180/);

        expect(() => assertChromaTargetIsolated(undefined, {clientKind: 'ChromaClient', testPort: 18180}))
            .toThrow(/UNIT_STORAGE_ISOLATION_GUARD:.*ChromaClient.*8000/);
        expect(() => assertChromaTargetIsolated({host: '127.0.0.1', port: 54321}, {clientKind: 'ChromaClient', testPort: 18180}))
            .toThrow(/UNIT_STORAGE_ISOLATION_GUARD:.*unregistered Chroma endpoint/);
    });
});

test.describe('test/playwright/runtimeStorageIsolationGuard — live worker enforcement & reach report', () => {
    test('deregister() puts the original module loader back (#2535)', () => {
        const guard  = pathToFileURL(path.join(repoRoot, 'test/playwright/runtimeStorageIsolationGuard.mjs')).href,
              script = `
                  import Module from 'node:module';
                  const original = Module._load; // before the import: the guard activates itself there
                  const {activateRuntimeStorageIsolationGuard} = await import(${JSON.stringify(guard)});
                  const {deregister} = activateRuntimeStorageIsolationGuard(), patched = Module._load !== original;
                  deregister();
                  console.log(JSON.stringify({patched, restored: Module._load === original}))`,
              // a process of its own: this worker has to stay guarded
              output = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {encoding: 'utf8', env: {...process.env, NODE_OPTIONS: ''}});

        expect(JSON.parse(output.trim().split('\n').at(-1))).toEqual({patched: true, restored: true})
    });

    test('reports active state, redirects os.tmpdir() into NEO_TEST_RUN_TMP_ROOT containing NEO_TEST_STORAGE_ROOT, and prints strict reach statement', () => {
        const
            status      = getRuntimeStorageIsolationStatus(),
            report      = formatStorageIsolationReachReport(),
            runTmpRoot  = resolveRealPath(process.env.NEO_TEST_RUN_TMP_ROOT),
            storageRoot = resolveRealPath(process.env.NEO_TEST_STORAGE_ROOT),
            tmpReal     = resolveRealPath(os.tmpdir()),
            relStorage  = path.relative(runTmpRoot, storageRoot);

        expect(status.active).toBe(true);
        expect(tmpReal).toBe(runTmpRoot);
        expect(relStorage && !relStorage.startsWith('..') && !path.isAbsolute(relStorage)).toBe(true);
        expect(report).toContain('active=true');
        expect(report).toContain('NEO_TEST_RUN_TMP_ROOT');
        expect(report).toContain('NEO_TEST_STORAGE_ROOT');
        expect(report).toContain('registerRunOwnedSqliteRoot');
        expect(report).toContain('registerRunOwnedChromaEndpoint');
        expect(report).toContain('NODE_OPTIONS');
        expect(report).toContain('hostBarrelRuntimeReach.spec.mjs');
    });

    test('intercepts ESM static import, dynamic import, and CJS createRequire for better-sqlite3 and honors registerRunOwnedSqliteRoot()', async () => {
        test.skip(!brainPresent, 'Brain-tier dependencies are not installed');

        const
            hostTmpBase    = process.env.NEO_TEST_HOST_TMP_ROOT || (process.platform === 'win32' ? os.tmpdir() : '/tmp'),
            tempDir        = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-guard-sqlite-')),
            externalRoot   = fs.mkdtempSync(path.join(hostTmpBase, 'neo-guard-ext-')),
            staticModPath  = path.join(tempDir, 'static-sqlite-importer.mjs'),
            disposableDb   = path.join(tempDir, 'allowed.sqlite'),
            externalDb     = path.join(externalRoot, 'registered.sqlite'),
            hostTmpDb      = path.join(hostTmpBase, 'outside-host.sqlite'),
            prodDb         = path.join(repoRoot, '.neo-ai-data', 'sqlite', 'memory-core-graph.sqlite'),
            repoTmpDb      = path.join(repoRoot, 'tmp', 'stale.sqlite'),
            sqliteResolved = import.meta.resolve('better-sqlite3');

        fs.writeFileSync(
            staticModPath,
            `import Database from ${JSON.stringify(sqliteResolved)};\nexport default Database;\n`
        );

        try {
            const
                {default: StaticDatabase}               = await import(pathToFileURL(staticModPath).href),
                {default: DynamicDatabase, SqliteError} = await import('better-sqlite3'),
                CjsDatabase                             = require('better-sqlite3'),
                before                                  = getRuntimeStorageIsolationStatus();

            expect(typeof SqliteError).toBe('function');
            expect(StaticDatabase).toBe(DynamicDatabase);
            expect(CjsDatabase).toBe(DynamicDatabase);

            const memDb = new StaticDatabase(':memory:');
            expect(memDb instanceof StaticDatabase).toBe(true);
            memDb.close();

            // os.tmpdir() is redirected into NEO_TEST_RUN_TMP_ROOT
            const tmpDb = DynamicDatabase(disposableDb);
            expect(tmpDb instanceof DynamicDatabase).toBe(true);
            tmpDb.close();

            // Host /tmp, NEO_TEST_HOST_TMP_ROOT outside runTmpDir, and <repoRoot>/tmp are refused by default
            expect(() => new DynamicDatabase(externalDb)).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new DynamicDatabase(hostTmpDb)).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new DynamicDatabase(repoTmpDb)).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new StaticDatabase(prodDb)).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new CjsDatabase(prodDb)).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => CjsDatabase(prodDb)).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);

            // registerRunOwnedSqliteRoot allows externalRoot until dispose() is called
            const disposeOuter = registerRunOwnedSqliteRoot(externalRoot);
            const disposeInner = registerRunOwnedSqliteRoot(externalRoot);
            const regDb        = new DynamicDatabase(externalDb);
            regDb.close();
            disposeInner();
            // Outer registration keeps it allowed until outer disposes
            const regDb2 = new DynamicDatabase(externalDb);
            regDb2.close();
            disposeOuter();
            disposeOuter(); // idempotent
            expect(() => new DynamicDatabase(externalDb)).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);

            const after = getRuntimeStorageIsolationStatus();
            expect(after.sqliteChecked).toBeGreaterThanOrEqual(before.sqliteChecked + 11);
            expect(after.sqliteBlocked).toBeGreaterThanOrEqual(before.sqliteBlocked + 7);
        } finally {
            fs.rmSync(tempDir, {force: true, recursive: true});
            fs.rmSync(externalRoot, {force: true, recursive: true});
        }
    });

    test('intercepts ChromaClient and AdminClient in ESM + CJS and honors registerRunOwnedChromaEndpoint()', async () => {
        test.skip(!brainPresent, 'Brain-tier dependencies are not installed');

        const
            esmChroma      = await import('chromadb'),
            cjsChroma      = require('chromadb'),
            before         = getRuntimeStorageIsolationStatus(),
            prevPort       = process.env.NEO_CHROMA_PORT_TEST,
            activePort     = Number(prevPort) || 19234,
            activeProdPort = Number(process.env.NEO_CHROMA_PORT_PROD) || 8000;

        expect(typeof esmChroma.knownEmbeddingFunctions).toBe('object');
        expect(typeof esmChroma.registerEmbeddingFunction).toBe('function');

        if (!prevPort) {
            process.env.NEO_CHROMA_PORT_TEST = String(activePort);
        }

        try {
            expect(() => new esmChroma.ChromaClient()).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new esmChroma.ChromaClient({host: '127.0.0.1', port: activeProdPort})).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new esmChroma.AdminClient({host: '127.0.0.1', port: activeProdPort})).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new cjsChroma.ChromaClient()).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new cjsChroma.AdminClient({host: '127.0.0.1', port: activeProdPort})).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new esmChroma.ChromaClient({host: '127.0.0.1', port: 54321})).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => new esmChroma.ChromaClient({host: 'remote-chroma.example', port: 9000})).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            expect(() => registerRunOwnedChromaEndpoint({host: '127.0.0.1', port: activeProdPort})).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);

            // Production port registration stays refused even if NEO_CHROMA_PORT_TEST collides with prodPort.
            process.env.NEO_CHROMA_PORT_TEST = String(activeProdPort);
            try {
                expect(() => registerRunOwnedChromaEndpoint({host: '127.0.0.1', port: activeProdPort})).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);
            } finally {
                process.env.NEO_CHROMA_PORT_TEST = String(activePort);
            }

            const allowedTestClient = new esmChroma.ChromaClient({host: '127.0.0.1', port: activePort, database: 'default_database'});
            expect(allowedTestClient instanceof esmChroma.ChromaClient).toBe(true);

            const disposeMock = registerRunOwnedChromaEndpoint({host: '127.0.0.1', port: 54321});
            const allowedMockClient = new esmChroma.ChromaClient({host: 'localhost', port: 54321});
            expect(allowedMockClient instanceof esmChroma.ChromaClient).toBe(true);
            disposeMock();
            disposeMock(); // idempotent
            expect(() => new esmChroma.ChromaClient({host: '127.0.0.1', port: 54321})).toThrow(/UNIT_STORAGE_ISOLATION_GUARD:/);

            const after = getRuntimeStorageIsolationStatus();
            expect(after.chromaChecked).toBeGreaterThanOrEqual(before.chromaChecked + 10);
            expect(after.chromaBlocked).toBeGreaterThanOrEqual(before.chromaBlocked + 8);
        } finally {
            if (prevPort === undefined) {
                delete process.env.NEO_CHROMA_PORT_TEST;
            } else {
                process.env.NEO_CHROMA_PORT_TEST = prevPort;
            }
        }
    });
});
