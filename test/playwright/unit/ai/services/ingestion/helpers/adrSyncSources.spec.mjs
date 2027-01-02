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
import {buildCoreAdrSyncSources} from '../../../../../../../ai/services/ingestion/helpers/adrSyncSources.mjs';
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

    test('buildCoreAdrSyncSources binds both Brain and installed Engine repositories and skips absent Engine gracefully', () => {
        const brainDecisions  = path.join(tmpRoot, 'learn/agentos/decisions');
        const engineDecisions = path.join(tmpRoot, 'node_modules/neo.mjs/learn/agentos/decisions');
        const expectedBrain   = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo-agent-brain');
        const expectedEngine  = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo');

        // Absent directories yield an empty source list (no ambient cwd fallback).
        expect(buildCoreAdrSyncSources({brainRoot: tmpRoot})).toEqual([]);
        expect(buildCoreAdrSyncSources({brainRoot: ''})).toEqual([]);

        // Brain only (isolated fixture without node_modules/neo.mjs) -> graceful skip of Engine.
        fs.mkdirSync(brainDecisions, {recursive: true});
        const brainOnly = buildCoreAdrSyncSources({brainRoot: tmpRoot});
        expect(brainOnly).toEqual([{
            decisionsDir: 'learn/agentos/decisions',
            sourceRoot  : path.resolve(tmpRoot),
            repository  : expectedBrain
        }]);

        // Both Brain and installed Engine present -> explicit multi-repo sources.
        fs.mkdirSync(engineDecisions, {recursive: true});
        const both = buildCoreAdrSyncSources({brainRoot: tmpRoot});
        expect(both).toEqual([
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
        ]);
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
});
