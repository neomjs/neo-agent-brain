import {setup} from '../../../../setup.mjs';

setup({neoConfig: {unitTestMode: true}, appConfig: {name: 'CoreCorpusDatabaseSyncTest'}});

import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {execFileSync} from 'node:child_process';
import fs             from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';

import {readCoreCorpusManifest}                from '../../../../../../ai/services/knowledge-base/helpers/coreCorpusProfileRunner.mjs';
import {closeBundlePayload, openBundlePayload} from '../../../../../../ai/services/shared/bundlePayload.mjs';

/**
 * @summary Uses the checked-out commit as the explicit revision for an unstamped test tree.
 * @param {String} root
 * @returns {String}
 */
function checkoutRevision(root) {
    let gitHead = '';

    if (!process.env.NEO_TEST_BRAIN_REVISION) {
        try {
            gitHead = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim()
        } catch {
            gitHead = ''
        }
    }

    const revision = process.env.NEO_TEST_BRAIN_REVISION || gitHead || process.env.GITHUB_SHA || '';

    if (!/^[a-f0-9]{40}$/u.test(revision)) {
        throw new Error('The core-corpus unit receipt needs one exact Brain checkout revision')
    }

    return revision
}

/**
 * @summary Returns the first chunk a predicate accepts, without loading an entire large JSONL into memory.
 *
 * Read like the embedder reads it: a record holding a raw U+2028 stays one line.
 * @param {String} file
 * @param {Function} predicate Receives each parsed chunk.
 * @returns {Promise<Object|null>}
 */
async function findChunk(file, predicate) {
    const reader = openBundlePayload(file);

    try {
        for await (const line of reader) {
            if (!line) continue;
            const chunk = JSON.parse(line);

            if (predicate(chunk)) return chunk
        }
    } finally {
        closeBundlePayload(reader)
    }

    return null
}

/**
 * @summary Returns the module-context chunk of one repository-relative source path.
 * @param {String} file
 * @param {String} sourcePath
 * @returns {Promise<Object|null>}
 */
function moduleContext(file, sourcePath) {
    return findChunk(file, chunk => chunk.sourcePath === sourcePath && chunk.name.endsWith('[Module Context]'))
}

test.describe('Neo.ai.services.knowledge-base.DatabaseService shared core sync (#282)', () => {
    test('the exact Engine pin and Brain revision compile separately without consulting SourceRegistry', async () => {
        // Two real corpus builds take 16–30 s on CI runners; the 30 s default trips on a busy one.
        test.setTimeout(120_000);

        const
            aiConfig           = (await import('../../../../../../ai/mcp/server/knowledge-base/config.template.mjs')).default,
            DatabaseService    = (await import('../../../../../../ai/services.mjs')).KB_DatabaseService,
            VectorService      = (await import('../../../../../../ai/services/knowledge-base/VectorService.mjs')).default,
            SourceRegistry     = (await import('../../../../../../ai/services/knowledge-base/source/SourceRegistry.mjs')).default,
            AdrSource          = (await import('../../../../../../ai/services/knowledge-base/source/AdrSource.mjs')).default,
            kbLogger           = (await import('../../../../../../ai/mcp/server/knowledge-base/logger.mjs')).default,
            originalGetSources = SourceRegistry.getSources,
            originalWarn       = kbLogger.warn,
            originalGithubSha  = process.env.GITHUB_SHA,
            warnMessages       = [],
            directory          = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-core-sync-')),
            dataPath           = path.join(directory, 'core.jsonl');

        try {
            // Simulate `suite (base)`, where `HEAD` is detached to `HEAD^1` while `GITHUB_SHA` holds the event head.
            process.env.GITHUB_SHA = '0'.repeat(40);

            const brainRevision = checkoutRevision(aiConfig.neoRootDir);

            // Named mutant: reconnecting the old registry to the core scan makes this arm red.
            SourceRegistry.getSources = () => { throw new Error('legacy SourceRegistry consulted') };

            // Named mutant: omitting `logger` from DatabaseService.createKnowledgeBase drops
            // unavailable-ADR warnings onto console.warn instead of routing through kbLogger.warn.
            AdrSource.resetCatalog();
            kbLogger.warn = (...args) => { warnMessages.push(args.map(String).join(' ')); };

            const result = await DatabaseService.createKnowledgeBase({
                brainRevision, dataPath, listConfiguredTenantRepos: async () => ({tenantRepos: []})
            });
            const manifest  = await readCoreCorpusManifest(dataPath);
            const enginePin = JSON.parse(await fs.readFile(path.join(aiConfig.neoRootDir, 'package.json'), 'utf8'))
                .dependencies['neo.mjs'].match(/\/archive\/([a-f0-9]{40})\.tar\.gz$/u)?.[1];

            expect(result.count).toBeGreaterThan(0);
            expect(result.admissionAvailable).toBe(false);
            expect(manifest.admissionAvailable).toBe(false);
            expect(warnMessages.some(msg => msg.includes("ADR admission unavailable for 'neo'"))).toBe(true);
            expect(warnMessages.some(msg => msg.includes("ADR admission unavailable for 'neo-agent-brain'"))).toBe(true);
            expect(manifest.artifacts.map(item => item.repoSlug)).toEqual(['neo', 'neo-agent-brain']);
            expect(manifest.artifacts[0].revision).toBe(enginePin);
            expect(manifest.artifacts[1].revision).toBe(brainRevision);
            expect(manifest.artifacts.every(item => item.count > 0)).toBe(true);

            // The pinned Engine exports its theme-hook compiler, so the Engine profile carries hook records
            const hoverHook = await findChunk(manifest.artifacts[0].path,
                chunk => chunk.type === 'theme-hook' && chunk.name === '--neo-button-primary-background-color-hover');

            expect(hoverHook?.content).toMatch(/^Declaration resources\/css\/theme-base\//m);
            expect(hoverHook?.content).toMatch(/^Reader resources\/css\/src\/button\/Base\.css:\d+ /m);

            // The source-path resolver reads each module's own `extends`; same-name classes with
            // different parents are covered on fixtures in repositoryClassHierarchyResolver.spec.mjs.
            const timer = await moduleContext(manifest.artifacts[0].path, 'examples/component/timer/MainContainer.mjs');

            expect(timer?.extends).toBe('Neo.examples.ConfigurationViewport');
            expect(await moduleContext(manifest.artifacts[1].path, 'src/evolution/config.mjs'))
                .toMatchObject({extends: 'Neo.brain.evolution.ConfigBase'});

            const sharedPath   = 'test/playwright/setup.mjs';
            const engineShared = await findChunk(manifest.artifacts[0].path, chunk => chunk.sourcePath === sharedPath);
            const brainShared  = await findChunk(manifest.artifacts[1].path, chunk => chunk.sourcePath === sharedPath);

            expect(engineShared?.sourcePath).toBe(sharedPath);
            expect(brainShared?.sourcePath).toBe(sharedPath);
            expect(engineShared?.source).toBe(`node_modules/neo.mjs/${sharedPath}`);
            expect(brainShared?.source).toBe(sharedPath);
            expect(VectorService.createTenantAwareChunkId(engineShared, {
                tenantId: 'neo-shared', repoSlug: 'neo'
            })).not.toBe(VectorService.createTenantAwareChunkId(engineShared, {
                tenantId: 'neo-shared', repoSlug: 'neo-agent-brain'
            }));
        } finally {
            if (originalGithubSha === undefined) {
                delete process.env.GITHUB_SHA;
            } else {
                process.env.GITHUB_SHA = originalGithubSha;
            }
            SourceRegistry.getSources = originalGetSources;
            kbLogger.warn             = originalWarn;
            await fs.rm(directory, {recursive: true, force: true});
        }
    });

    test('a core repo in the effective tenant route refuses before JSONL or standalone embed writes', async () => {
        const DatabaseService           = (await import('../../../../../../ai/services.mjs')).KB_DatabaseService,
              directory                 = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-core-overlap-')),
              dataPath                  = path.join(directory, 'core.jsonl'),
              listConfiguredTenantRepos = async () => ({tenantRepos: [{
                  tenantId: 'neo-shared', repoSlug: 'neo', cloneUrl: 'https://github.com/neomjs/neo.git'
              }]});

        try {
            await expect(DatabaseService.createKnowledgeBase({dataPath, listConfiguredTenantRepos}))
                .rejects.toMatchObject({code: 'KB_CORE_CORPUS_ACQUISITION_OVERLAP'});
            expect(await fs.readdir(directory)).toEqual([]);
            await expect(DatabaseService.embedKnowledgeBase({dataPath, listConfiguredTenantRepos}))
                .rejects.toMatchObject({code: 'KB_CORE_CORPUS_ACQUISITION_OVERLAP'});
            expect(await fs.readdir(directory)).toEqual([])
        } finally {
            await fs.rm(directory, {recursive: true, force: true})
        }
    });
});
