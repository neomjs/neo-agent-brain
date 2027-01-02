import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'AdrSyncSourcesTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}            from '@playwright/test';
import Neo                       from 'neo.mjs/src/Neo.mjs';
import * as core                 from 'neo.mjs/src/core/_export.mjs';
import fs                        from 'node:fs';
import os                        from 'node:os';
import path                      from 'node:path';
import {TestLifecycleHelper}     from '../../memory-core/util.mjs';
import {
    buildCoreAdrSyncSources,
    summarizeAdrIngestPhaseOutcome
} from '../../../../../../../ai/services/ingestion/helpers/adrSyncSources.mjs';
import {KNOWN_CUT_REPOSITORIES}  from '../../../../../../../ai/services/shared/adrIdentityCodec.mjs';

test.describe('Multi-repo canonical ADR sync sources & AdrSource admission (#3161)', () => {
    let GraphService;
    let AdrIngestor;
    let AdrSource;
    let SystemLifecycleService;
    let StorageRouter;
    let origGetGraphCollection;
    let tmpRoot;

    test.beforeAll(async () => {
        GraphService           = (await import('../../../../../../../ai/services/memory-core/GraphService.mjs')).default;
        AdrIngestor            = (await import('../../../../../../../ai/services/ingestion/AdrIngestor.mjs')).default;
        AdrSource              = (await import('../../../../../../../ai/services/knowledge-base/source/AdrSource.mjs')).default;
        SystemLifecycleService = (await import('../../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
        StorageRouter          = (await import('../../../../../../../ai/services.mjs')).Memory_StorageRouter;

        await TestLifecycleHelper.cleanupGraphService(GraphService, SystemLifecycleService, null, null, 'clear');

        if (!SystemLifecycleService._initPromise) {
            await SystemLifecycleService.initAsync();
        } else {
            await SystemLifecycleService.ready();
        }

        if (!GraphService.db) {
            GraphService._initPromise = null;
            await GraphService.initAsync();
        }
    });

    test.beforeEach(() => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-adr-multi-repo-'));

        if (GraphService.db) {
            GraphService.db.nodes.clear();
            GraphService.db.edges.clear();
            GraphService.db.vicinityLoadedNodes.clear();

            if (GraphService.db.storage?.db) {
                GraphService.db.storage.clear();
                GraphService.db.storage.db.exec('DELETE FROM GraphLog');
                GraphService.db.lastSyncId = 0;
            }
        }

        AdrIngestor.resetCatalog();
        AdrSource.resetCatalog();

        origGetGraphCollection           = StorageRouter.getGraphCollection;
        StorageRouter.getGraphCollection = async () => null;
    });

    test.afterEach(() => {
        if (origGetGraphCollection) {
            StorageRouter.getGraphCollection = origGetGraphCollection;
        }
        if (tmpRoot && fs.existsSync(tmpRoot)) {
            fs.rmSync(tmpRoot, {recursive: true, force: true});
        }
    });

    test.afterAll(async () => {
        await TestLifecycleHelper.cleanupGraphService(GraphService, SystemLifecycleService, null, null, 'clear');
    });

    test('buildCoreAdrSyncSources binds both Brain and installed Engine repositories whenever at least one ADR folder exists', () => {
        const brainDecisions  = path.join(tmpRoot, 'learn/agentos/decisions');
        const engineDecisions = path.join(tmpRoot, 'node_modules/neo.mjs/learn/agentos/decisions');
        const expectedBrain   = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo-agent-brain');
        const expectedEngine  = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo');
        const expectedBoth    = [
            {
                decisionsDir: 'learn/agentos/decisions',
                sourceRoot  : path.resolve(tmpRoot),
                repository  : expectedBrain
            },
            {
                decisionsDir: 'learn/agentos/decisions',
                sourceRoot  : path.resolve(tmpRoot, 'node_modules/neo.mjs'),
                repository  : expectedEngine
            }
        ];

        // Absent directories yield an empty source list (no ambient cwd fallback).
        expect(buildCoreAdrSyncSources({brainRoot: tmpRoot})).toEqual([]);
        expect(buildCoreAdrSyncSources({brainRoot: ''})).toEqual([]);

        // Brain only (missing node_modules/neo.mjs/learn/agentos/decisions) -> still keeps BOTH sources
        // so AdrIngestor surfaces the missing Engine directory as a loud per-repository failure.
        fs.mkdirSync(brainDecisions, {recursive: true});
        expect(buildCoreAdrSyncSources({brainRoot: tmpRoot})).toEqual(expectedBoth);

        // Both Brain and installed Engine present -> same explicit multi-repo sources.
        fs.mkdirSync(engineDecisions, {recursive: true});
        expect(buildCoreAdrSyncSources({brainRoot: tmpRoot})).toEqual(expectedBoth);
    });

    test('AdrIngestor multi-repo sync -> SQLite -> AdrSource.extractFromRepository admits Brain & Engine ADRs with zero 0044 collision and legacy coexistence', async () => {
        const
            brainDecisions  = path.join(tmpRoot, 'learn/agentos/decisions'),
            engineRoot      = path.join(tmpRoot, 'node_modules/neo.mjs'),
            engineDecisions = path.join(engineRoot, 'learn/agentos/decisions'),
            sqlitePath      = path.join(tmpRoot, 'memory-core-adr-proof.sqlite');

        fs.mkdirSync(brainDecisions,  {recursive: true});
        fs.mkdirSync(engineDecisions, {recursive: true});

        const brainFiles = {
            'learn/agentos/decisions/0040-agentos-extraction-topology.md': [
                '# ADR 0040: AgentOS Extraction Topology',
                '',
                '| Attribute | Value |',
                '| --- | --- |',
                '| **Status** | Accepted |',
                '',
                '## 1. Context',
                'Brain extraction topology.'
            ].join('\n'),
            'learn/agentos/decisions/0044-an-acp-agent-takes-a-seat.md': [
                '# ADR 0044: An ACP Agent Takes a Seat',
                '',
                '| Attribute | Value |',
                '| --- | --- |',
                '| **Status** | Accepted |',
                '',
                '## 1. Context',
                'Brain ACP agent seating contract.'
            ].join('\n'),
            'learn/agentos/decisions/0045-memory-core-program-and-agent-audiences.md': [
                '# ADR 0045: Memory Core Program and Agent Audiences',
                '',
                '| Attribute | Value |',
                '| --- | --- |',
                '| **Status** | Accepted |',
                '',
                '## 1. Context',
                'Brain Memory Core audience contract.'
            ].join('\n')
        };

        const engineFiles = {
            'learn/agentos/decisions/0020-agent-harness-concept.md': [
                '---',
                'type: redirect',
                'target: adr:github.com:1347756127:neomjs%2Fneo-agent-institution:0020',
                '---',
                '',
                '# Moved to neomjs/neo-agent-institution'
            ].join('\n'),
            'learn/agentos/decisions/0043-vdom-diff-placement.md': [
                '# ADR 0043: VDOM Diff Placement',
                '',
                '| Attribute | Value |',
                '| --- | --- |',
                '| **Status** | Accepted |',
                '',
                '## 1. Context',
                'Engine VDOM diff placement.'
            ].join('\n'),
            'learn/agentos/decisions/0044-design-system.md': [
                '# ADR 0044: Design System',
                '',
                '| Attribute | Value |',
                '| --- | --- |',
                '| **Status** | Accepted |',
                '',
                '## 1. Context',
                'Engine design system architecture.'
            ].join('\n'),
            'learn/agentos/decisions/0045-touch-gesture-events.md': [
                '# ADR 0045: Touch Gesture Events',
                '',
                '| Attribute | Value |',
                '| --- | --- |',
                '| **Status** | Accepted |',
                '',
                '## 1. Context',
                'Engine touch gesture events.'
            ].join('\n'),
            'learn/agentos/decisions/0050-an-app-is-data.md': [
                '# ADR 0050: An App Is Data',
                '',
                '| Attribute | Value |',
                '| --- | --- |',
                '| **Status** | Accepted |',
                '',
                '## 1. Context',
                'Engine app-is-data contract.'
            ].join('\n')
        };

        for (const [rel, body] of Object.entries(brainFiles)) {
            fs.writeFileSync(path.join(tmpRoot, rel), body + '\n', 'utf8');
        }
        for (const [rel, body] of Object.entries(engineFiles)) {
            fs.writeFileSync(path.join(engineRoot, rel), body + '\n', 'utf8');
        }

        // Seed unmigrated legacy ADR nodes under CORPUS_GRAPH_ORIGIN with null repositoryId
        // to prove clean coexistence alongside canonical multi-repo nodes.
        const legacyStats = await AdrIngestor.syncAdrsToGraph({
            decisionsDir: 'learn/agentos/decisions',
            sourceRoot  : engineRoot
        });
        expect(legacyStats.errors).toEqual([]);
        expect(GraphService.db.nodes.get('adr-0044')).toBeTruthy();

        // Now run the multi-repo canonical sync that RemDigestion dispatches.
        const sources = buildCoreAdrSyncSources({brainRoot: tmpRoot});
        expect(sources).toHaveLength(2);

        const stats = await AdrIngestor.syncAdrsToGraph({sources});
        expect(stats.errors).toEqual([]);
        expect(stats.refused).toEqual([]);
        expect(stats.adrsProcessed).toBe(7);
        expect(stats.adrsUpserted).toBe(7);
        expect(stats.perRepository).toEqual({
            'neomjs/neo-agent-brain': {
                namespace   : 'neomjs/neo-agent-brain',
                repositoryId: '1344062228',
                processed   : 3,
                admitted    : 3,
                upserted    : 3,
                skipped     : 0,
                refused     : 0,
                failed      : 0
            },
            'neomjs/neo': {
                namespace   : 'neomjs/neo',
                repositoryId: '220867748',
                processed   : 4,
                admitted    : 4,
                upserted    : 4,
                skipped     : 0,
                refused     : 0,
                failed      : 0
            }
        });

        // Second and third ingests are idempotent: 0 upserts, 7 unchanged skips, 0 errors/refusals.
        for (let pass = 0; pass < 2; pass++) {
            const repeatStats = await AdrIngestor.syncAdrsToGraph({sources});
            expect(repeatStats.errors).toEqual([]);
            expect(repeatStats.refused).toEqual([]);
            expect(repeatStats.adrsProcessed).toBe(7);
            expect(repeatStats.adrsUpserted).toBe(0);
            expect(repeatStats.adrsSkipped).toBe(7);
            expect(repeatStats.perRepository['neomjs/neo-agent-brain']).toMatchObject({
                processed: 3, admitted: 3, upserted: 0, skipped: 3, refused: 0, failed: 0
            });
            expect(repeatStats.perRepository['neomjs/neo']).toMatchObject({
                processed: 4, admitted: 4, upserted: 0, skipped: 4, refused: 0, failed: 0
            });
        }

        const
            brainKey0044  = 'adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0044',
            engineKey0044 = 'adr:github.com:220867748:neomjs%2Fneo:0044',
            brainNode44   = GraphService.db.nodes.get(brainKey0044),
            engineNode44  = GraphService.db.nodes.get(engineKey0044);

        expect(brainNode44).toBeTruthy();
        expect(engineNode44).toBeTruthy();
        expect(brainNode44.properties.adrAdmissionRecord.sourceTuple.repositoryId).toBe('1344062228');
        expect(engineNode44.properties.adrAdmissionRecord.sourceTuple.repositoryId).toBe('220867748');
        expect(brainNode44.properties.title).toBe('An ACP Agent Takes a Seat');
        expect(engineNode44.properties.title).toBe('Design System');
        // Unmigrated legacy node coexists intact without blocking canonical nodes or reference resolution.
        expect(GraphService.db.nodes.get('adr-0044')).toBeTruthy();

        // Persist the exact SQLite graph database to disk and wipe the in-memory catalog to prove
        // cross-process AdrSource.extractFromRepository() admission from SQLite alone.
        fs.writeFileSync(sqlitePath, GraphService.db.storage.db.serialize());
        AdrSource.resetCatalog();
        expect(AdrSource.getAdmissionCatalog().size).toBe(0);

        const runExtract = async (repoSlug, filesMap) => {
            const chunks = [];
            const res    = await AdrSource.extractFromRepository({
                context: {
                    repoSlug,
                    repositoryReader: {readText: async sourcePath => filesMap[sourcePath]},
                    territory       : {
                        assignments: Object.keys(filesMap).sort().map(sourcePath => ({
                            entry       : {sourcePath},
                            relativePath: path.posix.basename(sourcePath)
                        }))
                    }
                },
                options     : {sqlitePath},
                writeStream : {write: line => chunks.push(JSON.parse(String(line)))},
                createHashFn: chunk => `hash:${chunk.canonicalKey || chunk.name}`
            });
            return {res, chunks};
        };

        const brainExtract  = await runExtract('neo-agent-brain', brainFiles);
        const engineExtract = await runExtract('neo', engineFiles);

        expect(brainExtract.res.admissionAvailable).toBe(true);
        expect(brainExtract.res.count).toBe(3);
        expect(brainExtract.res.refusedSourcePaths).toEqual([]);
        expect(brainExtract.chunks.map(c => c.canonicalKey).sort()).toEqual([
            'adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0040',
            brainKey0044,
            'adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0045'
        ]);

        expect(engineExtract.res.admissionAvailable).toBe(true);
        expect(engineExtract.res.count).toBe(4);
        expect(engineExtract.res.refusedSourcePaths).toEqual([]);
        expect(engineExtract.res.redirects).toHaveLength(1);
        expect(engineExtract.chunks.map(c => c.canonicalKey).sort()).toEqual([
            'adr:github.com:220867748:neomjs%2Fneo:0043',
            engineKey0044,
            'adr:github.com:220867748:neomjs%2Fneo:0045',
            'adr:github.com:220867748:neomjs%2Fneo:0050'
        ]);

        // Verify zero 0044 collision across Brain & Engine emitted chunks and reference resolution.
        const brainChunk44  = brainExtract.chunks.find(c => c.adrNumber === '0044');
        const engineChunk44 = engineExtract.chunks.find(c => c.adrNumber === '0044');
        expect(brainChunk44).toMatchObject({
            type        : 'adr',
            canonicalKey: brainKey0044,
            repositoryId: '1344062228',
            namespace   : 'neomjs/neo-agent-brain',
            slug        : 'an-acp-agent-takes-a-seat',
            title       : 'An ACP Agent Takes a Seat'
        });
        expect(engineChunk44).toMatchObject({
            type        : 'adr',
            canonicalKey: engineKey0044,
            repositoryId: '220867748',
            namespace   : 'neomjs/neo',
            slug        : 'design-system',
            title       : 'Design System'
        });

        expect(AdrSource.resolveAdrReference('neomjs/neo#adr:design-system', {sqlitePath}))
            .toMatchObject({resolved: true, canonicalKey: engineKey0044});
        expect(AdrSource.resolveAdrReference('neomjs/neo-agent-brain#adr:an-acp-agent-takes-a-seat', {sqlitePath}))
            .toMatchObject({resolved: true, canonicalKey: brainKey0044});
    });

    test('RA-1: unmigrated legacy Brain node 0019 (without repositoryId) is refused for neomjs/neo#adr-0019 before and after Brain+Engine ingest', async () => {
        const
            brainDecisions  = path.join(tmpRoot, 'learn/agentos/decisions'),
            engineRoot      = path.join(tmpRoot, 'node_modules/neo.mjs'),
            engineDecisions = path.join(engineRoot, 'learn/agentos/decisions'),
            sqliteBefore    = path.join(tmpRoot, 'legacy-0019-before.sqlite'),
            sqliteAfter     = path.join(tmpRoot, 'legacy-0019-after.sqlite');

        fs.mkdirSync(brainDecisions,  {recursive: true});
        fs.mkdirSync(engineDecisions, {recursive: true});

        fs.writeFileSync(path.join(brainDecisions, '0019-aiconfig-reactive-provider-ssot.md'), [
            '# ADR 0019: AiConfig Reactive Provider SSOT',
            '',
            '| Attribute | Value |',
            '| --- | --- |',
            '| **Status** | Accepted |',
            '',
            '## 1. Context',
            'Brain-only ADR 0019.'
        ].join('\n') + '\n', 'utf8');

        fs.writeFileSync(path.join(engineDecisions, '0043-vdom-diff-placement.md'), [
            '# ADR 0043: VDOM Diff Placement',
            '',
            '| Attribute | Value |',
            '| --- | --- |',
            '| **Status** | Accepted |',
            '',
            '## 1. Context',
            'Engine ADR 0043 (Engine has no 0019).'
        ].join('\n') + '\n', 'utf8');

        // Seed unmigrated legacy Brain node 0019 (carries legacy Engine namespace with null repositoryId).
        const legacyStats = await AdrIngestor.syncAdrsToGraph({
            decisionsDir: 'learn/agentos/decisions',
            sourceRoot  : tmpRoot
        });
        expect(legacyStats.errors).toEqual([]);
        const legacyNode = GraphService.db.nodes.get('adr-0019');
        expect(legacyNode).toBeTruthy();
        expect(legacyNode.properties.adrAdmissionRecord.sourceTuple.repositoryId).toBeNull();
        expect(legacyNode.properties.adrAdmissionRecord.aliasBindings[0].namespace).toBe('neomjs/neo');

        // Before canonical ingest: Engine-qualified references must refuse legacy unstamped 0019.
        expect(AdrIngestor.resolveAdrReference('neomjs/neo#adr-0019', {forge: 'github.com'}))
            .toMatchObject({resolved: false, status: 'unresolved', canonicalKey: null, reasonCode: 'NOT_FOUND'});
        expect(AdrIngestor.resolveAdrReference('neomjs/neo#adr:aiconfig-reactive-provider-ssot', {forge: 'github.com'}))
            .toMatchObject({resolved: false, status: 'unresolved', canonicalKey: null, reasonCode: 'NOT_FOUND'});
        expect(AdrIngestor.resolveAdrReference('adr-0019', {namespace: 'neomjs/neo', forge: 'github.com'}))
            .toMatchObject({resolved: false, status: 'unresolved', canonicalKey: null, reasonCode: 'NOT_FOUND'});
        expect(AdrIngestor.isAdmittedAdrEndpoint('neomjs/neo#adr-0019')).toBe(false);

        fs.writeFileSync(sqliteBefore, GraphService.db.storage.db.serialize());
        AdrSource.resetCatalog();
        expect(AdrSource.resolveAdrReference('neomjs/neo#adr-0019', {forge: 'github.com', sqlitePath: sqliteBefore}))
            .toMatchObject({resolved: false, status: 'unresolved', canonicalKey: null, reasonCode: 'NOT_FOUND'});

        // Run canonical Brain + Engine ingest (Brain admits 0019; Engine does NOT have 0019).
        const sources = buildCoreAdrSyncSources({brainRoot: tmpRoot});
        const stats   = await AdrIngestor.syncAdrsToGraph({sources});
        expect(stats.errors).toEqual([]);
        expect(stats.refused).toEqual([]);

        const brainKey0019 = 'adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0019';

        // After canonical ingest: Engine-qualified 0019 stays refused while Brain-qualified 0019 resolves to Brain.
        expect(AdrIngestor.resolveAdrReference('neomjs/neo#adr-0019', {forge: 'github.com'}))
            .toMatchObject({resolved: false, status: 'unresolved', canonicalKey: null, reasonCode: 'NOT_FOUND'});
        expect(AdrIngestor.resolveAdrReference('neomjs/neo#adr:aiconfig-reactive-provider-ssot', {forge: 'github.com'}))
            .toMatchObject({resolved: false, status: 'unresolved', canonicalKey: null, reasonCode: 'NOT_FOUND'});
        expect(AdrIngestor.resolveAdrReference('neomjs/neo-agent-brain#adr-0019', {forge: 'github.com'}))
            .toMatchObject({resolved: true, canonicalKey: brainKey0019});

        fs.writeFileSync(sqliteAfter, GraphService.db.storage.db.serialize());
        AdrSource.resetCatalog();
        expect(AdrSource.resolveAdrReference('neomjs/neo#adr-0019', {forge: 'github.com', sqlitePath: sqliteAfter}))
            .toMatchObject({resolved: false, status: 'unresolved', canonicalKey: null, reasonCode: 'NOT_FOUND'});
        expect(AdrSource.resolveAdrReference('neomjs/neo-agent-brain#adr-0019', {forge: 'github.com', sqlitePath: sqliteAfter}))
            .toMatchObject({resolved: true, canonicalKey: brainKey0019});
    });

    test('RA-1: unmigrated legacy Brain node 0044 is refused before Engine ingest and resolves to Engine 0044 (not Brain) after ingest', async () => {
        const
            brainDecisions  = path.join(tmpRoot, 'learn/agentos/decisions'),
            engineRoot      = path.join(tmpRoot, 'node_modules/neo.mjs'),
            engineDecisions = path.join(engineRoot, 'learn/agentos/decisions'),
            sqliteBefore    = path.join(tmpRoot, 'legacy-0044-before.sqlite'),
            sqliteAfter     = path.join(tmpRoot, 'legacy-0044-after.sqlite');

        fs.mkdirSync(brainDecisions,  {recursive: true});
        fs.mkdirSync(engineDecisions, {recursive: true});

        fs.writeFileSync(path.join(brainDecisions, '0044-an-acp-agent-takes-a-seat.md'), [
            '# ADR 0044: An ACP Agent Takes a Seat',
            '',
            '| Attribute | Value |',
            '| --- | --- |',
            '| **Status** | Accepted |',
            '',
            '## 1. Context',
            'Brain ADR 0044.'
        ].join('\n') + '\n', 'utf8');

        fs.writeFileSync(path.join(engineDecisions, '0044-design-system.md'), [
            '# ADR 0044: Design System',
            '',
            '| Attribute | Value |',
            '| --- | --- |',
            '| **Status** | Accepted |',
            '',
            '## 1. Context',
            'Engine ADR 0044.'
        ].join('\n') + '\n', 'utf8');

        // Seed unmigrated legacy Brain node 0044 (carries legacy Engine namespace with null repositoryId).
        const legacyStats = await AdrIngestor.syncAdrsToGraph({
            decisionsDir: 'learn/agentos/decisions',
            sourceRoot  : tmpRoot
        });
        expect(legacyStats.errors).toEqual([]);
        expect(GraphService.db.nodes.get('adr-0044').properties.title).toBe('An ACP Agent Takes a Seat');
        expect(GraphService.db.nodes.get('adr-0044').properties.adrAdmissionRecord.sourceTuple.repositoryId).toBeNull();

        // Before Engine ingest: Engine-qualified 0044 must be refused rather than returning legacy Brain 0044.
        expect(AdrIngestor.resolveAdrReference('neomjs/neo#adr-0044', {forge: 'github.com'}))
            .toMatchObject({resolved: false, status: 'unresolved', canonicalKey: null, reasonCode: 'NOT_FOUND'});
        expect(AdrIngestor.resolveAdrReference('neomjs/neo#adr:an-acp-agent-takes-a-seat', {forge: 'github.com'}))
            .toMatchObject({resolved: false, status: 'unresolved', canonicalKey: null, reasonCode: 'NOT_FOUND'});

        fs.writeFileSync(sqliteBefore, GraphService.db.storage.db.serialize());
        AdrSource.resetCatalog();
        expect(AdrSource.resolveAdrReference('neomjs/neo#adr-0044', {forge: 'github.com', sqlitePath: sqliteBefore}))
            .toMatchObject({resolved: false, status: 'unresolved', canonicalKey: null, reasonCode: 'NOT_FOUND'});

        // Run canonical Brain + Engine ingest.
        const sources = buildCoreAdrSyncSources({brainRoot: tmpRoot});
        const stats   = await AdrIngestor.syncAdrsToGraph({sources});
        expect(stats.errors).toEqual([]);
        expect(stats.refused).toEqual([]);

        const
            brainKey0044  = 'adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0044',
            engineKey0044 = 'adr:github.com:220867748:neomjs%2Fneo:0044';

        // After Brain + Engine ingest: Engine-qualified 0044 resolves specifically to Engine's stamped record.
        const engineByNum = AdrIngestor.resolveAdrReference('neomjs/neo#adr-0044', {forge: 'github.com'});
        expect(engineByNum).toMatchObject({resolved: true, canonicalKey: engineKey0044});
        expect(engineByNum.record.sourceTuple.repositoryId).toBe('220867748');
        expect(engineByNum.record.title).toBe('Design System');

        const brainByNum = AdrIngestor.resolveAdrReference('neomjs/neo-agent-brain#adr-0044', {forge: 'github.com'});
        expect(brainByNum).toMatchObject({resolved: true, canonicalKey: brainKey0044});
        expect(brainByNum.record.sourceTuple.repositoryId).toBe('1344062228');
        expect(brainByNum.record.title).toBe('An ACP Agent Takes a Seat');

        // Brain's legacy slug under neomjs/neo remains refused.
        expect(AdrIngestor.resolveAdrReference('neomjs/neo#adr:an-acp-agent-takes-a-seat', {forge: 'github.com'}))
            .toMatchObject({resolved: false, status: 'unresolved', canonicalKey: null, reasonCode: 'NOT_FOUND'});

        fs.writeFileSync(sqliteAfter, GraphService.db.storage.db.serialize());
        AdrSource.resetCatalog();
        expect(AdrSource.resolveAdrReference('neomjs/neo#adr-0044', {forge: 'github.com', sqlitePath: sqliteAfter}))
            .toMatchObject({resolved: true, canonicalKey: engineKey0044});
        expect(AdrSource.resolveAdrReference('neomjs/neo-agent-brain#adr-0044', {forge: 'github.com', sqlitePath: sqliteAfter}))
            .toMatchObject({resolved: true, canonicalKey: brainKey0044});

        // Two repositories both carrying stamped repositoryIds claiming the same canonical slug are still refused.
        const imposterRoot = path.join(tmpRoot, 'imposter-neo');
        fs.mkdirSync(path.join(imposterRoot, 'learn/agentos/decisions'), {recursive: true});
        fs.writeFileSync(path.join(imposterRoot, 'learn/agentos/decisions/0044-design-system.md'), [
            '# ADR 0044: Competing Design System',
            '',
            '| Attribute | Value |',
            '| --- | --- |',
            '| **Status** | Accepted |'
        ].join('\n') + '\n', 'utf8');

        const collisionStats = await AdrIngestor.syncAdrsToGraph({
            sources: [{
                decisionsDir: 'learn/agentos/decisions',
                sourceRoot  : imposterRoot,
                repository  : {forge: 'github.com', repositoryId: '9999999999', namespace: 'neomjs/neo'}
            }]
        });
        expect(collisionStats.refused.some(r => r.code === 'ADR_NAMESPACE_OCCUPANCY_CONFLICT')).toBe(true);
        expect(collisionStats.perRepository['neomjs/neo']).toMatchObject({
            repositoryId: '9999999999',
            processed   : 1,
            admitted    : 0,
            refused     : 1,
            failed      : 0
        });
    });

    test('RA-2: summarizeAdrIngestPhaseOutcome maps empty sources to skipped, clean sync to completed, and refusals/failures to failed with per-repo counts', () => {
        const
            brainRepo = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo-agent-brain'),
            engineRepo = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo'),
            sources    = [
                {decisionsDir: 'learn/agentos/decisions', sourceRoot: '/brain', repository: brainRepo},
                {decisionsDir: 'learn/agentos/decisions', sourceRoot: '/brain/node_modules/neo.mjs', repository: engineRepo}
            ];

        // 1. Zero ADR sources -> skipped with explicit reason.
        const skippedOutcome = summarizeAdrIngestPhaseOutcome(null, []);
        expect(skippedOutcome.phaseStatus).toBe('skipped');
        expect(skippedOutcome.warningMessage).toContain('no-adr-sources');
        expect(skippedOutcome.details).toMatchObject({
            reason       : 'no-adr-sources',
            reasonCode   : 'no-adr-sources',
            admitted     : 0,
            refused      : 0,
            failed       : 0,
            perRepository: {}
        });

        // 2. Clean multi-repo sync -> completed with per-repository counts.
        const cleanOutcome = summarizeAdrIngestPhaseOutcome({
            adrsProcessed: 48,
            adrsUpserted : 48,
            adrsSkipped  : 0,
            refused      : [],
            errors       : [],
            perRepository: {
                'neomjs/neo-agent-brain': {namespace: 'neomjs/neo-agent-brain', repositoryId: '1344062228', processed: 33, admitted: 33, upserted: 33, skipped: 0, refused: 0, failed: 0},
                'neomjs/neo'            : {namespace: 'neomjs/neo',             repositoryId: '220867748',  processed: 15, admitted: 15, upserted: 15, skipped: 0, refused: 0, failed: 0}
            }
        }, sources);
        expect(cleanOutcome.phaseStatus).toBe('completed');
        expect(cleanOutcome.warningMessage).toBeNull();
        expect(cleanOutcome.details).toMatchObject({
            processed: 48,
            admitted : 48,
            refused  : 0,
            failed   : 0
        });
        expect(cleanOutcome.details.perRepository['neomjs/neo-agent-brain'].admitted).toBe(33);
        expect(cleanOutcome.details.perRepository['neomjs/neo'].admitted).toBe(15);

        // 3. Refused & failed ADRs -> failed (never bare completed) with per-repository counts.
        const degradedOutcome = summarizeAdrIngestPhaseOutcome({
            adrsProcessed: 5,
            adrsUpserted : 2,
            adrsSkipped  : 1,
            refused      : [{file: '0044-bad.md', namespace: 'neomjs/neo', code: 'ADR_PARSE_ERROR', message: 'bad alias'}],
            errors       : ['[0044-bad.md] bad alias', '[0045-write.md] sqlite locked'],
            perRepository: {
                'neomjs/neo-agent-brain': {namespace: 'neomjs/neo-agent-brain', repositoryId: '1344062228', processed: 3, admitted: 2, upserted: 1, skipped: 1, refused: 0, failed: 1},
                'neomjs/neo'            : {namespace: 'neomjs/neo',             repositoryId: '220867748',  processed: 2, admitted: 1, upserted: 1, skipped: 0, refused: 1, failed: 0}
            }
        }, sources);
        expect(degradedOutcome.phaseStatus).toBe('failed');
        expect(degradedOutcome.warningMessage).toContain('refused=1');
        expect(degradedOutcome.warningMessage).toContain('failed=1');
        expect(degradedOutcome.details).toMatchObject({
            processed : 5,
            admitted  : 3,
            upserted  : 2,
            skipped   : 1,
            refused   : 1,
            failed    : 1,
            errorCount: 2
        });
        expect(degradedOutcome.details.perRepository['neomjs/neo-agent-brain']).toMatchObject({admitted: 2, refused: 0, failed: 1});
        expect(degradedOutcome.details.perRepository['neomjs/neo']).toMatchObject({admitted: 1, refused: 1, failed: 0});

        // 4. Sources present but zero decisions admitted -> skipped (never bare completed).
        const emptyRunOutcome = summarizeAdrIngestPhaseOutcome({
            adrsProcessed: 0,
            adrsUpserted : 0,
            adrsSkipped  : 0,
            refused      : [],
            errors       : [],
            perRepository: {
                'neomjs/neo-agent-brain': {namespace: 'neomjs/neo-agent-brain', repositoryId: '1344062228', processed: 0, admitted: 0, upserted: 0, skipped: 0, refused: 0, failed: 0},
                'neomjs/neo'            : {namespace: 'neomjs/neo',             repositoryId: '220867748',  processed: 0, admitted: 0, upserted: 0, skipped: 0, refused: 0, failed: 0}
            }
        }, sources);
        expect(emptyRunOutcome.phaseStatus).toBe('skipped');
        expect(emptyRunOutcome.warningMessage).toContain('no-adr-sources');
        expect(emptyRunOutcome.details.reason).toBe('no-adr-sources');
    });

    test('RA-2: missing Engine ADR directory fails the REM adrIngest phase loudly instead of reporting completed', async () => {
        const brainDecisions = path.join(tmpRoot, 'learn/agentos/decisions');
        fs.mkdirSync(brainDecisions, {recursive: true});
        fs.writeFileSync(path.join(brainDecisions, '0040-brain-only.md'), [
            '# ADR 0040: Brain Only Fixture',
            '',
            '| Attribute | Value |',
            '|---|---|',
            '| **Status** | Accepted |',
            '',
            'Brain decision present while node_modules/neo.mjs/learn/agentos/decisions is absent.'
        ].join('\n'));

        const sources = buildCoreAdrSyncSources({brainRoot: tmpRoot});
        expect(sources).toHaveLength(2);

        const syncStats = await AdrIngestor.syncAdrsToGraph({sources});
        const outcome   = summarizeAdrIngestPhaseOutcome(syncStats, sources);

        expect(outcome.phaseStatus).toBe('failed');
        expect(outcome.details.admitted).toBe(1);
        expect(outcome.details.failed).toBe(1);
        expect(outcome.details.perRepository['neomjs/neo-agent-brain']).toMatchObject({admitted: 1, failed: 0, refused: 0});
        expect(outcome.details.perRepository['neomjs/neo']).toMatchObject({admitted: 0, failed: 1, refused: 0});
        expect(outcome.warningMessage).toContain('neomjs/neo: admitted=0, refused=0, failed=1');
    });
});
