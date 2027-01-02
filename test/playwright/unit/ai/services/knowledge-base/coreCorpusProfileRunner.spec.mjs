import {setup} from '../../../../setup.mjs';

setup({appConfig: {name: 'CoreCorpusProfileRunnerTest'}});

import {test, expect}           from '@playwright/test';
import Neo                      from 'neo.mjs/src/Neo.mjs';
import * as core                from 'neo.mjs/src/core/_export.mjs';
import {createHash, randomUUID} from 'node:crypto';
import fs                       from 'node:fs/promises';
import os                       from 'node:os';
import path                     from 'node:path';

import {
    CORE_CORPUS_MANIFEST_SCHEMA,
    embedCoreCorpusProfiles,
    materializeCoreCorpusProfiles,
    readCoreCorpusManifest
} from '../../../../../../ai/services/knowledge-base/helpers/coreCorpusProfileRunner.mjs';
import {createRepositoryRevisionReader}                                   from '../../../../../../ai/services/knowledge-base/helpers/repositoryRevisionReader.mjs';
import {createExtractorCatalogue}                                         from '../../../../../../ai/services/knowledge-base/source/ExtractorCatalogue.mjs';
import {compileExtractionProfile,runExtractionProfile}                    from '../../../../../../ai/services/knowledge-base/helpers/extractionProfileRunner.mjs';
import {assertNoCoreCorpusAcquisitionOverlap,createCoreCorpusProfilePlan} from '../../../../../../ai/services/knowledge-base/helpers/coreCorpusProfilePlan.mjs';

import {createThemeHookManifestExtractor, loadInstalledThemeHookCompiler} from '../../../../../../ai/services/knowledge-base/source/ThemeHookManifestSource.mjs';
import {createExtractionProfileIdentity}                                  from '../../../../../../ai/services/knowledge-base/helpers/extractionProfileContract.mjs';
import {coreRowProtectionReason}                                          from '../../../../../../ai/scripts/maintenance/coreRowRetirementPlan.mjs';

const ENGINE_REVISION = 'a'.repeat(40),
      BRAIN_REVISION  = 'b'.repeat(40),
      IDENTITY        = 'c'.repeat(64);

/**
 * @summary Creates a two-repository manifest over real temporary files for the embed boundary.
 * @param {String} directory
 * @returns {Promise<{dataPath: String, manifest: Object}>}
 */
async function fixtureManifest(directory) {
    const dataPath  = path.join(directory, 'core.jsonl');
    const artifacts = [];

    for (const [repoSlug, revision] of [['neo', ENGINE_REVISION], ['neo-agent-brain', BRAIN_REVISION]]) {
        const
            file  = `${dataPath}.${repoSlug}.${revision}.${randomUUID()}.jsonl`,
            bytes = Buffer.from(JSON.stringify({name: `${repoSlug}/one`}) + '\n');

        await fs.writeFile(file, bytes);
        artifacts.push({
            tenantId: 'neo-shared', repoSlug, revision, extractionIdentity: IDENTITY,
            path    : file, sha256: createHash('sha256').update(bytes).digest('hex'), count: 1
        });
    }

    const manifest = {schemaVersion: CORE_CORPUS_MANIFEST_SCHEMA, artifacts};

    await fs.writeFile(`${dataPath}.profiles.json`, JSON.stringify(manifest));
    return {dataPath, manifest}
}

/**
 * @summary Supplies exact reader identities without touching an installed package in this unit.
 * @param {String} revision
 * @returns {Function}
 */
const readerAt = revision => async ({tenantId, repoSlug}) => ({tenantId, repoSlug, revision});

test.describe('shared core profile publication and additive embed (#282)', () => {
    let directory;

    test.beforeEach(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-core-corpus-'));
    });

    test.afterEach(async () => {
        await fs.rm(directory, {recursive: true, force: true});
    });

    test('effective tenant routes refuse core owner keys and clone aliases; disabled or other-tenant routes remain separate', () => {
        const check = tenantRepos => assertNoCoreCorpusAcquisitionOverlap({tenantId: 'neo-shared', tenantRepos});

        expect(() => check([{tenantId: 'neo-shared', repoSlug: 'neo', cloneUrl: 'https://example.test/other.git'}]))
            .toThrow(expect.objectContaining({code: 'KB_CORE_CORPUS_ACQUISITION_OVERLAP'}));
        expect(() => check([{tenantId: 'neo-shared', repoSlug: 'alias', cloneUrl: 'git@github.com:neomjs/neo-agent-brain.git'}]))
            .toThrow(expect.objectContaining({code: 'KB_CORE_CORPUS_ACQUISITION_OVERLAP'}));
        expect(() => check([])).not.toThrow();
        expect(() => check([{tenantId: 'neo-shared', repoSlug: 'neo', disabled: true}])).not.toThrow();
        expect(() => check([{tenantId: 'other', repoSlug: 'neo', cloneUrl: 'https://github.com/neomjs/neo.git'}])).not.toThrow();
        expect(() => check([{tenantId: 'neo-shared', repoSlug: 'tenant-app', cloneUrl: 'https://example.test/tenant-app.git'}])).not.toThrow()
    });

    test('stamps Engine and Brain in separate additive calls; no stale-deletion option can override the cut', async () => {
        const {dataPath} = await fixtureManifest(directory);
        const calls      = [];
        const options    = {
            dataPath,
            brainRoot          : directory,
            brainRevision      : BRAIN_REVISION,
            engineReaderFactory: readerAt(ENGINE_REVISION),
            brainReaderFactory : readerAt(BRAIN_REVISION),
            vectorService      : {
                async embed(file, opts) {
                    calls.push({file, opts});
                    return {settled: 1, remaining: 0, yielded: false}
                }
            }
        };

        const result = await embedCoreCorpusProfiles(options);

        expect(result.results).toHaveLength(2);
        expect(calls.map(call => call.opts.tenantContext)).toEqual([
            {tenantId: 'neo-shared', repoSlug: 'neo'},
            {tenantId: 'neo-shared', repoSlug: 'neo-agent-brain'}
        ]);
        expect(calls.every(call => call.opts.deleteStale === false)).toBe(true);
        expect(calls.every(call => call.opts.replaceSourceRevisions === true)).toBe(true);
        await expect(embedCoreCorpusProfiles({...options, staleStrategy: 'shadow-swap'}))
            .rejects.toMatchObject({code: 'KB_CORE_CORPUS_STALE_DELETION_DEFERRED'});
        expect(calls).toHaveLength(2);
    });

    test('refuses a changed artifact or changed image revision before calling the vector writer', async () => {
        const {dataPath, manifest} = await fixtureManifest(directory);
        const calls                = [];
        const options              = {
            dataPath, brainRoot: directory, brainRevision: BRAIN_REVISION,
            engineReaderFactory: readerAt(ENGINE_REVISION),
            brainReaderFactory : readerAt(BRAIN_REVISION),
            vectorService      : {async embed() { calls.push(true); return {settled: 1} }}
        };

        await fs.appendFile(manifest.artifacts[0].path, 'changed');
        await expect(embedCoreCorpusProfiles(options))
            .rejects.toMatchObject({code: 'KB_CORE_CORPUS_ARTIFACT_CHANGED'});
        expect(calls).toEqual([]);

        await fs.writeFile(manifest.artifacts[0].path, JSON.stringify({name: 'neo/one'}) + '\n');
        await expect(embedCoreCorpusProfiles({...options, engineReaderFactory: readerAt('d'.repeat(40))}))
            .rejects.toMatchObject({code: 'KB_CORE_CORPUS_REVISION_CHANGED'});
        expect(calls).toEqual([]);
    });

    test('does not publish a manifest when the second repository extraction refuses', async () => {
        const catalogue = createExtractorCatalogue([{
            extractorId: 'Fixture', version: '1.0.0',
            extract    : async ({context, writeStream}) => {
                if (context.repoSlug === 'neo-agent-brain') throw new Error('Brain source invalid');
                writeStream.write(JSON.stringify({source: 'src/one.md', type: 'doc', name: 'one', content: 'one'}) + '\n');
                return {count: 1, yieldedSourcePaths: ['src/one.md'], skippedSourcePaths: []}
            }
        }]);
        const profile = {
            profileSchemaVersion: 1,
            routes              : [{extractorId: 'Fixture', territory: {roots: ['src'], include: ['**/*.md']}}],
            fallback            : {action: 'exclude'}
        };
        const prepared = [];

        for (const [repoSlug, revision] of [['neo', ENGINE_REVISION], ['neo-agent-brain', BRAIN_REVISION]]) {
            const reader = createRepositoryRevisionReader({
                gitMirror: {
                    async listRevisionEntries() {
                        return [{sourcePath: 'src/one.md', mode: '100644', type: 'blob', oid: 'f'.repeat(40)}]
                    },
                    async readRevisionBlob() { return Buffer.from('one') },
                    async prefetchRevisionBlobs() { return {status: 'local'} }
                },
                mirrorRoot: directory, tenantId: 'neo-shared', repoSlug, revision
            });
            const compiled = await compileExtractionProfile({profile, catalogue, repositoryReader: reader});

            prepared.push({repoSlug, reader, compiled, extractionIdentity: IDENTITY});
        }

        const dataPath = path.join(directory, 'core.jsonl');

        await expect(materializeCoreCorpusProfiles({
            dataPath, prepared, tenantId: 'neo-shared', createHashFn: () => 'hash'
        })).rejects.toThrow('Brain source invalid');
        await expect(fs.access(`${dataPath}.profiles.json`)).rejects.toMatchObject({code: 'ENOENT'});
    });


    test('indexes pinned Engine theme hooks through the shared CSS route', async () => {
        const contents = new Map([
            ['resources/css/src/button/Base.css', '.neo-button:hover {background: var(--neo-button-primary-background-color-hover)}'],
            ['resources/css/theme-base/button/Base.css', '.neo-theme-neo-light {--neo-button-primary-background-color-hover: var(--neo-color-background-accent-hover)}'],
            ['resources/css/src/apps/demo/Viewport.css', '.demo {--neo-button-primary-background-color-hover: red}']
        ]);
        const reader = createRepositoryRevisionReader({
            gitMirror: {
                async listRevisionEntries() {
                    return [...contents.keys()].map(sourcePath => ({sourcePath, mode: '100644', type: 'blob', oid: 'f'.repeat(40)}))
                },
                async readRevisionBlob({sourcePath}) {return Buffer.from(contents.get(sourcePath))},
                async prefetchRevisionBlobs() {return {status: 'local'}}
            },
            mirrorRoot: directory, tenantId: 'neo-shared', repoSlug: 'neo', revision: ENGINE_REVISION
        });
        const route = createCoreCorpusProfilePlan('neo', {themeHooks: true}).profile.routes
            .find(item => item.extractorId === 'ThemeHookManifestSource');
        const catalogue = createExtractorCatalogue([createThemeHookManifestExtractor(entries => {
            expect(entries.map(([name]) => name)).toEqual(['src/button/Base.css', 'theme-base/button/Base.css']);
            return {
                schemaVersion: 1,
                components   : {
                    'button/Base.css': [{
                        name      : '--neo-button-primary-background-color-hover',
                        roles     : ['--neo-color-background-accent-hover'],
                        declaredIn: ['theme-base/button/Base.css'],
                        readers   : [{line: 1, property: 'background', selector: '.neo-button:hover'}]
                    }]
                }
            }
        })]);
        const chunks = [];
        const result = await runExtractionProfile({
            catalogue,
            profile         : {profileSchemaVersion: 1, routes: [route], fallback: {action: 'exclude'}},
            repositoryReader: reader,
            writeStream     : {write(line) {chunks.push(JSON.parse(line));}},
            createHashFn    : () => 'hash'
        });

        expect(result.count).toBe(1);
        expect(chunks[0]).toMatchObject({
            name      : '--neo-button-primary-background-color-hover',
            sourcePath: 'resources/css/src/button/Base.css',
            line_start: 1
        });
        expect(chunks[0].content).toContain('Role --neo-color-background-accent-hover');
        expect(chunks[0].content).toContain('Declaration resources/css/theme-base/button/Base.css')
    });

    test('leaves older pins unchanged and refuses a compiler outside the resolved Engine package', async () => {
        expect(await loadInstalledThemeHookCompiler(directory)).toBeNull();
        expect(createCoreCorpusProfilePlan('neo').roots).not.toContain('resources/css');

        const installed = path.join(directory, 'node_modules/neo.mjs/buildScripts/util');
        await fs.mkdir(installed, {recursive: true});
        await fs.writeFile(path.join(installed, 'themeHookManifest.mjs'),
            'export const compileThemeHookManifest = () => ({schemaVersion: 1});');
        await expect(loadInstalledThemeHookCompiler(directory)).rejects.toThrow('does not match the selected Brain root')
    });

    test('turns a provider refusal into a CLI failure while preserving the MCP error receipt', async () => {
        const {dataPath} = await fixtureManifest(directory);
        const options    = {
            dataPath, brainRoot: directory, brainRevision: BRAIN_REVISION,
            engineReaderFactory: readerAt(ENGINE_REVISION),
            brainReaderFactory : readerAt(BRAIN_REVISION),
            vectorService      : {async embed() { return {error: 'provider refused', code: 'KB_PROVIDER_REFUSED'} }}
        };

        await expect(embedCoreCorpusProfiles(options))
            .rejects.toMatchObject({code: 'KB_PROVIDER_REFUSED'});
        await expect(embedCoreCorpusProfiles({...options, viaMcp: true}))
            .resolves.toMatchObject({code: 'KB_PROVIDER_REFUSED', repoSlug: 'neo'});
    });

    test('adding a new route re-embeds only that route while keeping 0 untouched chunk hashes invalidated (#2186)', async () => {
        const makeExtractor = (extractorId, version, emittedName) => ({
            extractorId,
            version,
            deltaSafe        : true,
            requiresHierarchy: false,
            normalizeOptions : options => options || {},
            extract          : async ({context, writeStream}) => {
                const yieldedSourcePaths = [];
                for (const assignment of context.territory.assignments) {
                    const sourcePath = assignment.entry.sourcePath;
                    const text       = await context.repositoryReader.readText(sourcePath);
                    writeStream.write(JSON.stringify({
                        type   : extractorId === 'TestSource' ? 'test' : 'src',
                        kind   : 'fixture',
                        name   : `${emittedName}:${sourcePath}`,
                        content: text,
                        source : sourcePath
                    }) + '\n');
                    yieldedSourcePaths.push(sourcePath)
                }
                return {count: yieldedSourcePaths.length, yieldedSourcePaths, skippedSourcePaths: []}
            }
        });

        // Include 52 files (> batchSize 50) so Pass 1a exercises a genuine multi-batch yield without mutating aiConfig.
        const files = new Map([
            ['src/Base.mjs', 'export default class Base {}'],
            ...Array.from({length: 50}, (_, idx) => [`src/Extra${String(idx).padStart(2, '0')}.mjs`, `export const v = ${idx};`]),
            ['test/playwright/Base.spec.mjs', 'test("base", () => {});'],
            ['resources/css/theme-base/Base.css', '--neo-token: red;']
        ]);
        const makeReader = repoSlug => createRepositoryRevisionReader({
            gitMirror: {
                async listRevisionEntries() {
                    return [...files.keys()].map(sourcePath => ({sourcePath, mode: '100644', type: 'blob', oid: 'f'.repeat(40)}))
                },
                async readRevisionBlob({sourcePath}) { return Buffer.from(files.get(sourcePath)) },
                async prefetchRevisionBlobs() { return {status: 'local'} }
            },
            mirrorRoot: directory,
            tenantId  : 'neo-shared',
            repoSlug,
            revision  : repoSlug === 'neo' ? ENGINE_REVISION : BRAIN_REVISION
        });

        const hashChunk = (chunk, ctx = {}) => createHash('sha256').update(JSON.stringify({
            tenantId          : ctx.tenantId,
            repoSlug          : ctx.repoSlug,
            extractionIdentity: ctx.extractionIdentity,
            type              : chunk.type,
            name              : chunk.name,
            content           : chunk.content
        })).digest('hex');

        async function runMaterialization({includeThemeHooks, testSourceVersion = '2.0.0'}) {
            const extractors = [
                makeExtractor('ApiSource', '1.0.0', 'api'),
                makeExtractor('TestSource', testSourceVersion, 'test'),
                ...(includeThemeHooks ? [makeExtractor('ThemeHookManifestSource', '1.0.0', 'theme')] : [])
            ];
            const catalogue = createExtractorCatalogue(extractors);
            const profile   = {
                profileSchemaVersion: 1,
                routes              : [
                    {extractorId: 'ApiSource',  territory: {roots: ['src'], include: ['**/*.mjs']}},
                    {extractorId: 'TestSource', territory: {roots: ['test/playwright'], include: ['**/*.mjs']}},
                    ...(includeThemeHooks
                        ? [{extractorId: 'ThemeHookManifestSource', territory: {roots: ['resources/css'], include: ['**/*.css']}}]
                        : [])
                ],
                fallback: {action: 'exclude'}
            };
            const prepared = [];
            for (const repoSlug of ['neo', 'neo-agent-brain']) {
                const reader   = makeReader(repoSlug);
                const compiled = await compileExtractionProfile({profile, catalogue, repositoryReader: reader});
                prepared.push({repoSlug, reader, compiled, extractionIdentity: includeThemeHooks ? 'd'.repeat(64) : IDENTITY})
            }
            const subDir   = await fs.mkdtemp(path.join(directory, 'run-'));
            const dataPath = path.join(subDir, 'core.jsonl');
            const manifest = await materializeCoreCorpusProfiles({dataPath, prepared, tenantId: 'neo-shared', createHashFn: hashChunk});
            const neoArt   = manifest.artifacts.find(item => item.repoSlug === 'neo');
            const rows     = (await fs.readFile(neoArt.path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
            return {manifest, rows}
        }

        const before     = await runMaterialization({includeThemeHooks: false});
        const withTheme  = await runMaterialization({includeThemeHooks: true});
        const bumpedTest = await runMaterialization({includeThemeHooks: true, testSourceVersion: '3.0.0'});

        const byKey     = rows => new Map(rows.map(row => [`${row.extractorId}:${row.sourcePath}`, row]));
        const beforeMap = byKey(before.rows), themeMap = byKey(withTheme.rows), bumpedMap = byKey(bumpedTest.rows);

        // Adding ThemeHookManifestSource leaves every untouched route's extractionIdentity and hash identical (0 re-embeds).
        expect(themeMap.get('ApiSource:src/Base.mjs').hash).toBe(beforeMap.get('ApiSource:src/Base.mjs').hash);
        expect(themeMap.get('ApiSource:src/Base.mjs').extractionIdentity).toBe(beforeMap.get('ApiSource:src/Base.mjs').extractionIdentity);
        expect(themeMap.get('TestSource:test/playwright/Base.spec.mjs').hash).toBe(beforeMap.get('TestSource:test/playwright/Base.spec.mjs').hash);
        expect(themeMap.has('ThemeHookManifestSource:resources/css/theme-base/Base.css')).toBe(true);

        const changedWhenRouteAdded = [...themeMap.entries()].filter(([key, row]) => beforeMap.get(key)?.hash !== row.hash).map(([key]) => key);
        expect(changedWhenRouteAdded).toEqual(['ThemeHookManifestSource:resources/css/theme-base/Base.css']);

        // Manifest artifacts publish sorted per-route identities for downstream retirement/verification.
        const beforeIds = before.manifest.artifacts.find(item => item.repoSlug === 'neo').routeExtractionIdentities;
        const themeIds  = withTheme.manifest.artifacts.find(item => item.repoSlug === 'neo').routeExtractionIdentities;
        expect(beforeIds).toHaveLength(2);
        expect(themeIds).toHaveLength(3);
        expect(beforeIds.every(id => themeIds.includes(id))).toBe(true);

        // Bumping TestSource version invalidates ONLY TestSource chunks, leaving ApiSource and ThemeHookManifestSource untouched.
        const changedWhenTestBumped = [...bumpedMap.entries()].filter(([key, row]) => themeMap.get(key)?.hash !== row.hash).map(([key]) => key);
        expect(changedWhenTestBumped).toEqual(['TestSource:test/playwright/Base.spec.mjs']);
    });

    test('whole-profile to route-scoped cutover preserves rows on yield, retires superseded PROFILE_ROW post-write, keeps #419 legacy rows, and reaches 0-churn steady state (#2186)', async () => {
        const
            DatabaseService      = (await import('../../../../../../ai/services/knowledge-base/DatabaseService.mjs')).default,
            VectorService        = (await import('../../../../../../ai/services/knowledge-base/VectorService.mjs')).default,
            ChromaManager        = (await import('../../../../../../ai/services/knowledge-base/ChromaManager.mjs')).default,
            TextEmbeddingService = (await import('../../../../../../ai/services/memory-core/TextEmbeddingService.mjs')).default,
            origGetCollection    = ChromaManager.getKnowledgeBaseCollection,
            origEmbedTexts       = TextEmbeddingService.embedTexts;

        // Minimal exact in-memory Chroma collection supporting where ($and/$eq/$in), ids, limit/offset, upsert, delete, count.
        const store        = new Map();
        const matchesWhere = (meta, where) => {
            if (!where) return true;
            if (where.$and) return where.$and.every(clause => matchesWhere(meta, clause));
            if (where.$or)  return where.$or.some(clause => matchesWhere(meta, clause));
            return Object.entries(where).every(([field, cond]) => {
                if (cond && typeof cond === 'object' && '$eq' in cond) return meta?.[field] === cond.$eq;
                if (cond && typeof cond === 'object' && '$in' in cond) return cond.$in.includes(meta?.[field]);
                return meta?.[field] === cond
            })
        };
        const memoryCollection = {
            name: 'cutover-fixture-collection',
            async count() { return store.size },
            async get({where, ids, include = [], limit = 2000, offset = 0} = {}) {
                let rows = ids
                    ? ids.filter(id => store.has(id)).map(id => [id, store.get(id)])
                    : [...store.entries()].filter(([, meta]) => matchesWhere(meta, where));
                rows = rows.slice(offset, offset + limit);
                return {
                    ids      : rows.map(([id]) => id),
                    metadatas: include.includes('metadatas') ? rows.map(([, meta]) => ({...meta})) : undefined
                }
            },
            async upsert({ids, metadatas}) {
                ids.forEach((id, idx) => store.set(id, {...metadatas[idx]}))
            },
            async delete({ids}) {
                ids.forEach(id => store.delete(id))
            }
        };

        const makeExtractor = (extractorId, version, type) => ({
            extractorId,
            version,
            deltaSafe        : true,
            requiresHierarchy: false,
            normalizeOptions : options => options || {},
            extract          : async ({context, writeStream}) => {
                const yieldedSourcePaths = [];
                for (const assignment of context.territory.assignments) {
                    const sourcePath = assignment.entry.sourcePath;
                    const text       = await context.repositoryReader.readText(sourcePath);
                    writeStream.write(JSON.stringify({
                        type,
                        kind   : 'class',
                        name   : `${extractorId}:${sourcePath}`,
                        content: text,
                        source : sourcePath
                    }) + '\n');
                    yieldedSourcePaths.push(sourcePath)
                }
                return {count: yieldedSourcePaths.length, yieldedSourcePaths, skippedSourcePaths: []}
            }
        });

        // Include 52 files (> batchSize 50) so Pass 1a exercises a genuine multi-batch yield without mutating aiConfig.
        const files = new Map([
            ['src/Base.mjs', 'export default class Base {}'],
            ...Array.from({length: 50}, (_, idx) => [`src/Extra${String(idx).padStart(2, '0')}.mjs`, `export const v = ${idx};`]),
            ['test/playwright/Base.spec.mjs', 'test("base", () => {});'],
            ['resources/css/theme-base/Base.css', '--neo-token: red;']
        ]);
        const makeReader = repoSlug => createRepositoryRevisionReader({
            gitMirror: {
                async listRevisionEntries() {
                    return [...files.keys()].map(sourcePath => ({sourcePath, mode: '100644', type: 'blob', oid: 'f'.repeat(40)}))
                },
                async readRevisionBlob({sourcePath}) { return Buffer.from(files.get(sourcePath)) },
                async prefetchRevisionBlobs() { return {status: 'local'} }
            },
            mirrorRoot: directory,
            tenantId  : 'neo-shared',
            repoSlug,
            revision  : repoSlug === 'neo' ? ENGINE_REVISION : BRAIN_REVISION
        });

        const buildProfile = includeThemeHooks => ({
            catalogue: createExtractorCatalogue([
                makeExtractor('ApiSource', '1.0.0', 'src'),
                makeExtractor('TestSource', '2.0.0', 'test'),
                ...(includeThemeHooks ? [makeExtractor('ThemeHookManifestSource', '1.0.0', 'theme-hook')] : [])
            ]),
            profile: {
                profileSchemaVersion: 1,
                routes              : [
                    {extractorId: 'ApiSource',  territory: {roots: ['src'], include: ['**/*.mjs']}},
                    {extractorId: 'TestSource', territory: {roots: ['test/playwright'], include: ['**/*.mjs']}},
                    ...(includeThemeHooks
                        ? [{extractorId: 'ThemeHookManifestSource', territory: {roots: ['resources/css'], include: ['**/*.css']}}]
                        : [])
                ],
                fallback: {action: 'exclude'}
            }
        });

        // Seed pre-cutover whole-profile stamped row (production hash + ID) AND an un-stamped legacy row for unchanged src/Base.mjs.
        const initial         = buildProfile(false);
        const wholeProfileId  = createExtractionProfileIdentity({profile: initial.profile, catalogue: initial.catalogue});
        const neoStamp        = VectorService.resolveTenantStamp({tenantId: 'neo-shared', repoSlug: 'neo'});
        const oldProfileChunk = {
            type              : 'src',
            kind              : 'class',
            name              : 'ApiSource:src/Base.mjs',
            content           : files.get('src/Base.mjs'),
            source            : 'node_modules/neo.mjs/src/Base.mjs',
            sourcePath        : 'src/Base.mjs',
            rootKind          : 'neo-workspace',
            extractorId       : 'ApiSource',
            extractorVersion  : '1.0.0',
            extractionIdentity: wholeProfileId
        };
        oldProfileChunk.hash   = DatabaseService.createContentHash(oldProfileChunk, {
            tenantId: 'neo-shared', repoSlug: 'neo', extractionIdentity: wholeProfileId
        });
        const oldStamped  = VectorService.applyTenantStamp(oldProfileChunk, neoStamp);
        const legacyRowId = 'legacy-aug6-neo-base-row';
        const legacyMeta  = {
            tenantId  : 'neo-shared',
            repoSlug  : 'neo',
            type      : 'src',
            kind      : 'class',
            name      : 'ApiSource:src/Base.mjs',
            content   : files.get('src/Base.mjs'),
            source    : 'src/Base.mjs',
            sourcePath: 'src/Base.mjs'
        };

        store.set(oldStamped.id, oldStamped);
        store.set(legacyRowId, legacyMeta);

        // Core-row retirement protects stamped profile rows (`PROFILE_ROW`) while leaving un-stamped legacy rows eligible (`null`).
        expect(coreRowProtectionReason(oldStamped, {tenantId: 'neo-shared', repoSlug: 'neo'})).toBe('PROFILE_ROW');
        expect(coreRowProtectionReason(legacyMeta, {tenantId: 'neo-shared', repoSlug: 'neo'})).toBeNull();

        ChromaManager.getKnowledgeBaseCollection = async () => memoryCollection;
        TextEmbeddingService.embedTexts          = async texts => texts.map(() => [1, 0, 0, 0]);

        try {
            const materialize = async includeThemeHooks => {
                const {catalogue, profile} = buildProfile(includeThemeHooks);
                const repoIdentity         = createExtractionProfileIdentity({profile, catalogue});
                const prepared             = [];
                for (const repoSlug of ['neo', 'neo-agent-brain']) {
                    const reader   = makeReader(repoSlug);
                    const compiled = await compileExtractionProfile({profile, catalogue, repositoryReader: reader});
                    prepared.push({repoSlug, reader, compiled, extractionIdentity: repoIdentity})
                }
                const subDir   = await fs.mkdtemp(path.join(directory, 'cutover-'));
                const dataPath = path.join(subDir, 'core.jsonl');
                const manifest = await materializeCoreCorpusProfiles({
                    dataPath,
                    prepared,
                    tenantId    : 'neo-shared',
                    createHashFn: (chunk, ctx) => DatabaseService.createContentHash(chunk, ctx)
                });
                return {dataPath, manifest}
            };

            const run1    = await materialize(false);
            const neoRows = (await fs.readFile(run1.manifest.artifacts[0].path, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
            const newBase = VectorService.applyTenantStamp(neoRows.find(r => r.sourcePath === 'src/Base.mjs'), neoStamp);
            // Cutover changes the production ID once (whole-profile -> route-scoped).
            expect(newBase.id).not.toBe(oldStamped.id);

            // Pass 1a: a yielded cutover preserves BOTH old whole-profile PROFILE_ROW and un-stamped legacy row.
            const yieldedRun = await embedCoreCorpusProfiles({
                dataPath           : run1.dataPath,
                brainRoot          : directory,
                brainRevision      : BRAIN_REVISION,
                engineReaderFactory: readerAt(ENGINE_REVISION),
                brainReaderFactory : readerAt(BRAIN_REVISION),
                vectorService      : VectorService,
                shouldYield        : () => true
            });
            expect(yieldedRun.yielded).toBe(true);
            expect(store.has(oldStamped.id)).toBe(true);
            expect(store.has(legacyRowId)).toBe(true);

            // Pass 1a-skip: if any replacement chunk is guardrail-skipped (remaining === 0, skipped > 0), prior PROFILE_ROW stays preserved.
            const origEval = VectorService.evaluateEmbeddingInput;
            VectorService.evaluateEmbeddingInput = () => ({skip: true, reason: 'guardrail-probe'});
            try {
                const skippedRun = await embedCoreCorpusProfiles({
                    dataPath           : run1.dataPath,
                    brainRoot          : directory,
                    brainRevision      : BRAIN_REVISION,
                    engineReaderFactory: readerAt(ENGINE_REVISION),
                    brainReaderFactory : readerAt(BRAIN_REVISION),
                    vectorService      : VectorService
                });
                expect(skippedRun.results[0].result.remaining).toBe(0);
                expect(skippedRun.results[0].result.embedded).toBe(0);
                expect(skippedRun.results[0].result.deleted).toBe(0);
                expect(store.has(oldStamped.id)).toBe(true);
                expect(store.has(legacyRowId)).toBe(true)
            } finally {
                VectorService.evaluateEmbeddingInput = origEval
            }

            // Pass 1b: completed cutover embeds only the remaining 2 chunks, retires old PROFILE_ROW post-write, preserves un-stamped legacy row.
            const cutoverRun = await embedCoreCorpusProfiles({
                dataPath           : run1.dataPath,
                brainRoot          : directory,
                brainRevision      : BRAIN_REVISION,
                engineReaderFactory: readerAt(ENGINE_REVISION),
                brainReaderFactory : readerAt(BRAIN_REVISION),
                vectorService      : VectorService
            });
            expect(cutoverRun.results[0].result.embedded).toBe(2);
            expect(cutoverRun.results[0].result.deleted).toBe(1);
            expect(store.has(newBase.id)).toBe(true);
            expect(store.has(oldStamped.id)).toBe(false);
            expect(store.has(legacyRowId)).toBe(true);

            // Pass 2 (steady state): adding ThemeHookManifestSource embeds ONLY the new route (0 untouched re-embeds, 0 deletes).
            const run2      = await materialize(true);
            const steadyRun = await embedCoreCorpusProfiles({
                dataPath           : run2.dataPath,
                brainRoot          : directory,
                brainRevision      : BRAIN_REVISION,
                engineReaderFactory: readerAt(ENGINE_REVISION),
                brainReaderFactory : readerAt(BRAIN_REVISION),
                vectorService      : VectorService
            });
        expect(steadyRun.results[0].result.embedded).toBe(1);
            expect(steadyRun.results[0].result.deleted).toBe(0);
            expect(store.has(newBase.id)).toBe(true);
            expect(store.has(legacyRowId)).toBe(true)
        } finally {
            ChromaManager.getKnowledgeBaseCollection = origGetCollection;
            TextEmbeddingService.embedTexts          = origEmbedTexts
        }
    });

    test('surfaces admissionAvailable:false, admissionUnavailablePaths, and explicit warnings when AdrSource yields 0 admitted chunks (#3161)', async () => {
        const makeCase = async ({admit}) => {
            const adrFiles = {
                neo              : ['learn/agentos/decisions/0044-design-system.md'],
                'neo-agent-brain': ['learn/agentos/decisions/0044-an-acp-agent-takes-a-seat.md']
            };
            const catalogue = createExtractorCatalogue([
                {
                    extractorId: 'AdrSource',
                    version    : '1.0.0',
                    extract    : async ({context, writeStream}) => {
                        const paths = context.territory.assignments.map(a => a.entry.sourcePath);
                        if (!admit) {
                            return {
                                count             : 0,
                                admissionAvailable: false,
                                yieldedSourcePaths: [],
                                skippedSourcePaths: paths.map(sourcePath => ({
                                    sourcePath,
                                    reason: 'ADR_ADMISSION_EVIDENCE_UNAVAILABLE'
                                }))
                            };
                        }
                        for (const sourcePath of paths) {
                            writeStream.write(JSON.stringify({
                                type   : 'adr',
                                kind   : 'adr',
                                name   : path.posix.basename(sourcePath, '.md'),
                                content: '# ADR 0044',
                                source : sourcePath
                            }) + '\n');
                        }
                        return {
                            count             : paths.length,
                            admissionAvailable: true,
                            yieldedSourcePaths: paths,
                            skippedSourcePaths: []
                        };
                    }
                },
                {
                    extractorId: 'ApiSource',
                    version    : '1.0.0',
                    extract    : async ({context, writeStream}) => {
                        const paths = context.territory.assignments.map(a => a.entry.sourcePath);
                        for (const sourcePath of paths) {
                            writeStream.write(JSON.stringify({
                                type   : 'src',
                                kind   : 'class',
                                name   : sourcePath,
                                content: 'export default class Stub {}',
                                source : sourcePath
                            }) + '\n');
                        }
                        return {count: paths.length, yieldedSourcePaths: paths, skippedSourcePaths: []};
                    }
                }
            ]);

            const profile = {
                profileSchemaVersion: 1,
                routes              : [
                    {extractorId: 'ApiSource', territory: {roots: ['src'], include: ['**/*.mjs']}},
                    {extractorId: 'AdrSource', territory: {roots: ['learn/agentos/decisions'], include: ['[0-9][0-9][0-9][0-9]-*.md']}}
                ],
                fallback: {action: 'exclude'}
            };

            const prepared = [];
            for (const [repoSlug, revision] of [['neo', ENGINE_REVISION], ['neo-agent-brain', BRAIN_REVISION]]) {
                const entries = ['src/Stub.mjs', ...adrFiles[repoSlug]];
                const reader  = createRepositoryRevisionReader({
                    gitMirror: {
                        async listRevisionEntries() {
                            return entries.map(sourcePath => ({sourcePath, mode: '100644', type: 'blob', oid: 'f'.repeat(40)}));
                        },
                        async readRevisionBlob({sourcePath}) { return Buffer.from(`# ${sourcePath}`); },
                        async prefetchRevisionBlobs() { return {status: 'local'}; }
                    },
                    mirrorRoot: directory,
                    tenantId  : 'neo-shared',
                    repoSlug,
                    revision
                });
                const compiled = await compileExtractionProfile({profile, catalogue, repositoryReader: reader});
                prepared.push({repoSlug, reader, compiled, extractionIdentity: IDENTITY});
            }

            const subDir   = await fs.mkdtemp(path.join(directory, admit ? 'admitted-' : 'unavailable-'));
            const dataPath = path.join(subDir, 'core.jsonl');
            const warnings = [];
            const result   = await materializeCoreCorpusProfiles({
                dataPath,
                prepared,
                tenantId    : 'neo-shared',
                createHashFn: chunk => `hash:${chunk.sourcePath}`,
                logger      : {warn: msg => warnings.push(msg)}
            });
            const manifest = await readCoreCorpusManifest(dataPath);

            return {result, manifest, warnings};
        };

        const unavailable = await makeCase({admit: false});
        expect(unavailable.result.admissionAvailable).toBe(false);
        expect(unavailable.result.admissionUnavailablePaths).toEqual([
            'learn/agentos/decisions/0044-an-acp-agent-takes-a-seat.md',
            'learn/agentos/decisions/0044-design-system.md'
        ]);
        expect(unavailable.result.message).toContain('WARNING: ADR admission unavailable');
        expect(unavailable.manifest.admissionAvailable).toBe(false);
        expect(unavailable.manifest.admissionUnavailablePaths).toEqual([
            'learn/agentos/decisions/0044-an-acp-agent-takes-a-seat.md',
            'learn/agentos/decisions/0044-design-system.md'
        ]);
        expect(unavailable.manifest.artifacts.map(a => ({
            repoSlug                 : a.repoSlug,
            admissionAvailable       : a.admissionAvailable,
            admissionUnavailablePaths: a.admissionUnavailablePaths
        }))).toEqual([
            {
                repoSlug                 : 'neo',
                admissionAvailable       : false,
                admissionUnavailablePaths: ['learn/agentos/decisions/0044-design-system.md']
            },
            {
                repoSlug                 : 'neo-agent-brain',
                admissionAvailable       : false,
                admissionUnavailablePaths: ['learn/agentos/decisions/0044-an-acp-agent-takes-a-seat.md']
            }
        ]);
        expect(unavailable.warnings).toHaveLength(2);
        expect(unavailable.warnings[0]).toContain("ADR admission unavailable for 'neo'");
        expect(unavailable.warnings[1]).toContain("ADR admission unavailable for 'neo-agent-brain'");

        const admitted = await makeCase({admit: true});
        expect(admitted.result.admissionAvailable).toBe(true);
        expect(admitted.result.admissionUnavailablePaths).toEqual([]);
        expect(admitted.manifest.admissionAvailable).toBe(true);
        expect(admitted.manifest.admissionUnavailablePaths).toEqual([]);
        expect(admitted.manifest.artifacts.every(a => a.admissionAvailable === true)).toBe(true);
        expect(admitted.warnings).toEqual([]);
    });
});
