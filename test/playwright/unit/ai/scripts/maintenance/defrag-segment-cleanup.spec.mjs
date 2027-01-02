import {setup} from '../../../../setup.mjs';

const appName = 'DefragSegmentCleanupTest';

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

import {test, expect}                                                              from '@playwright/test';
import Neo                                                                         from 'neo.mjs/src/Neo.mjs';
import * as core                                                                   from 'neo.mjs/src/core/_export.mjs';
import {execFileSync}                                                              from 'child_process';
import fs                                                                          from 'fs-extra';
import path                                                                        from 'path';
import {getEmbeddingFunction, knownEmbeddingFunctions, serializeEmbeddingFunction} from 'chromadb';

/**
 * Verifies the unified-store-safe physical orphan cleanup in
 * `ai/scripts/maintenance/defragChromaDB.mjs`: `resolveLiveSegmentIds` +
 * `cleanOrphanedSegmentDirs`.
 *
 * Regression anchor: the prior step-6 keep-set was built from recreated *collection* ids,
 * but on-disk UUID dirs are named by *segment* id — a disjoint UUID space. The collection-id
 * keep-set therefore matched zero live dirs and deleted every live HNSW segment across BOTH
 * subsystems sharing the single unified persist dir (`learn/agentos/decisions/0003-chroma-topology-unified-only.md`).
 * These tests pin the corrected segment-registry keep-set with an explicit negative-mutation
 * assertion: live segment dirs (this target AND a sibling collection) survive; only true
 * orphans are removed.
 */
// Serial mode: shared dynamic-import symbol + tmp filesystem state. Mirrors the
// backup-retention.spec.mjs rationale; CI runs workers=1, this is a local-DX safeguard.
test.describe.configure({mode: 'serial'});

test.describe('defragChromaDB segment cleanup — unified-store-safe keep-set (#12140)', () => {
    let TARGETS, assertDefragTargetSupported, assertNoIncompleteDefragState, clearDefragState, createSwapCollectionName,
        discardAbortedShadow, resolveLiveSegmentIds, rewriteCollectionViaShadowPromotion, cleanOrphanedSegmentDirs,
        writeDefragState, inspectDefragStore, tmpRoot, nudge = 0, sqlite3Available = false;

    test.beforeAll(async () => {
        ({TARGETS, assertDefragTargetSupported, assertNoIncompleteDefragState, clearDefragState, createSwapCollectionName,
            discardAbortedShadow, resolveLiveSegmentIds, rewriteCollectionViaShadowPromotion, cleanOrphanedSegmentDirs,
            writeDefragState} = await import('../../../../../../ai/scripts/maintenance/defragChromaDB.mjs'));
        ({inspectDefragStore} = await import('../../../../../../ai/scripts/maintenance/checkChromaIntegrity.mjs'));
        try {
            execFileSync('sqlite3', ['--version'], {stdio: 'ignore'});
            sqlite3Available = true;
        } catch {}
    });

    test.beforeEach(async () => {
        tmpRoot = path.resolve(process.cwd(), 'tmp', `defrag-segment-cleanup-${process.pid}-${Date.now()}-${++nudge}`);
        await fs.ensureDir(tmpRoot);
    });

    test.afterEach(async () => {
        if (tmpRoot && await fs.pathExists(tmpRoot)) {
            await fs.remove(tmpRoot);
        }
    });

    /**
     * Seeds a UUID-named directory simulating an on-disk HNSW segment dir, with a marker file.
     */
    async function seedSegmentDir(uuid) {
        const dirPath = path.join(tmpRoot, uuid);
        await fs.ensureDir(dirPath);
        await fs.writeFile(path.join(dirPath, 'data_level0.bin'), 'hnsw-index-marker');
        return uuid;
    }

    function createRegistryBackedCollection({name, registry, failModifyTo = null}) {
        const rows       = new Map();
        const collection = {
            name,
            calls: {
                add   : [],
                get   : [],
                modify: []
            },
            async add(payload) {
                this.calls.add.push(payload);
                for (let i = 0; i < payload.ids.length; i++) {
                    rows.set(payload.ids[i], {
                        embedding: payload.embeddings[i],
                        metadata : payload.metadatas[i],
                        document : payload.documents[i]
                    });
                }
            },
            async count() {
                return rows.size;
            },
            async get({ids, include = []} = {}) {
                this.calls.get.push({ids, include});
                const foundIds = (ids || []).filter(id => rows.has(id));
                return {ids: foundIds};
            },
            async modify({name: nextName}) {
                this.calls.modify.push({name: nextName});
                if (nextName === failModifyTo) {
                    throw new Error(`forced modify failure for ${nextName}`);
                }
                registry.delete(this.name);
                this.name = nextName;
                registry.set(nextName, this);
            },
            rows
        };

        registry.set(name, collection);
        return collection;
    }

    function createRegistryBackedClient({registry, shadowFailModifyTo = null}) {
        const calls = {
            createCollection: [],
            deleteCollection: [],
            getCollection   : []
        };
        const created = [];

        return {
            calls,
            created,
            async createCollection({name}) {
                calls.createCollection.push({name});
                const collection = createRegistryBackedCollection({
                    name,
                    registry,
                    failModifyTo: shadowFailModifyTo
                });
                created.push(collection);
                return collection;
            },
            async deleteCollection({name}) {
                calls.deleteCollection.push({name});
                registry.delete(name);
            },
            async getCollection({name}) {
                calls.getCollection.push({name});
                const collection = registry.get(name);
                if (!collection) {
                    throw new Error(`Collection ${name} not found`);
                }
                return collection;
            },
            async listCollections() {
                return [...registry.values()];
            }
        };
    }

    function createCollectionData() {
        return {
            ids       : ['chunk-1', 'chunk-2'],
            embeddings: [[1, 0], [0, 1]],
            metadatas : [{source: 'a'}, {source: 'b'}],
            documents : [null, {body: 'object-doc'}]
        };
    }

    test('preserves every live segment dir (this target AND sibling) and removes only true orphans', async () => {
        // Realistic 36-char hyphenated segment-id UUIDs. Two are live (this target + a
        // sibling collection sharing the unified store); one is a true orphan absent from
        // the live registry.
        const thisTargetLive = '11111111-1111-4111-8111-111111111111';
        const siblingLive    = '22222222-2222-4222-8222-222222222222';
        const trueOrphan     = '33333333-3333-4333-8333-333333333333';
        const unrelated      = ['system-cache', 'abcdefabcdefabcdefabcdefabcdef123456', 'manual-backup'.padEnd(36, 'X')];

        await seedSegmentDir(thisTargetLive);
        await seedSegmentDir(siblingLive);
        await seedSegmentDir(trueOrphan);
        for (const name of unrelated) await fs.ensureDir(path.join(tmpRoot, name));
        // A real persist dir always contains chroma.sqlite3 (a FILE) — the isDirectory guard
        // must leave it untouched.
        await fs.writeFile(path.join(tmpRoot, 'chroma.sqlite3'), 'sqlite-marker');

        const liveSegmentIds = new Set([thisTargetLive, siblingLive]);

        const {kept, removed} = await cleanOrphanedSegmentDirs({
            dbPath: tmpRoot,
            liveSegmentIds,
            log   : () => {}
        });

        // Negative-mutation: both live segment dirs survive on disk.
        expect(await fs.pathExists(path.join(tmpRoot, thisTargetLive))).toBe(true);
        expect(await fs.pathExists(path.join(tmpRoot, siblingLive))).toBe(true);
        // A 36-character name containing a hyphen need not be a segment.
        for (const name of unrelated) expect(await fs.pathExists(path.join(tmpRoot, name))).toBe(true);
        expect(await fs.pathExists(path.join(tmpRoot, 'chroma.sqlite3'))).toBe(true);
        // Only the true orphan is physically removed.
        expect(await fs.pathExists(path.join(tmpRoot, trueOrphan))).toBe(false);

        // Return contract.
        expect(kept.sort()).toEqual([thisTargetLive, siblingLive].sort());
        expect(removed).toEqual([trueOrphan]);
    });

    test('target adapters share one unified store path while scoping collections per group', () => {
        const unifiedPath = path.join(tmpRoot, 'chroma', 'unified'),
              engines     = {chroma: {dataDir: unifiedPath, host: 'localhost', port: 8000}},
              kbConfig    = TARGETS['knowledge-base'].adapt({collectionName: 'neo-knowledge-base', engines}),
              collections = {graph: 'neo-native-graph', memory: 'neo-agent-memory', session: 'neo-agent-sessions'},
              mcConfig    = TARGETS['memory-core'].adapt({collections, engines});

        expect(kbConfig.path).toBe(unifiedPath);
        expect(mcConfig.path).toBe(unifiedPath);
        expect(kbConfig.collections).toEqual(['neo-knowledge-base']);
        expect(mcConfig.collections).toEqual([
            'neo-agent-memory',
            'neo-agent-sessions',
            'neo-native-graph'
        ]);
    });

    test('fails closed for Memory Core until safe multi-collection promotion exists', () => {
        expect(() => assertDefragTargetSupported({targetName: 'memory-core'}))
            .toThrow(/Memory Core defrag is disabled/);
        try {
            assertDefragTargetSupported({targetName: 'memory-core'});
        } catch (error) {
            expect(error.code).toBe('DEFRAG_MEMORY_CORE_UNSAFE');
        }

        expect(() => assertDefragTargetSupported({targetName: 'knowledge-base'})).not.toThrow();
    });

    test('durable phase markers block reruns until an incomplete defrag is cleared', async () => {
        const statePath = path.join(tmpRoot, 'defrag-state.json');

        await writeDefragState({
            statePath,
            state: {
                targetName    : 'knowledge-base',
                collectionName: 'neo-knowledge-base',
                phase         : 'live-parked',
                shadowName    : 'neo-knowledge-base-shadow-test',
                parkingName   : 'neo-knowledge-base-parking-test'
            }
        });

        await expect(assertNoIncompleteDefragState({statePath}))
            .rejects.toMatchObject({
                code : 'DEFRAG_INCOMPLETE_STATE',
                state: expect.objectContaining({phase: 'live-parked'})
            });

        await clearDefragState({statePath});
        await expect(assertNoIncompleteDefragState({statePath})).resolves.toBeUndefined();
    });

    test('durable phase marker can be returned when the caller owns resumability for that phase', async () => {
        const statePath = path.join(tmpRoot, 'defrag-state-resumable.json');

        await writeDefragState({
            statePath,
            state: {
                targetName    : 'memory-core',
                collectionName: 'neo-agent-memory',
                phase         : 'memory-core-repair-shadow-loading',
                shadowName    : 'neo-agent-memory-shadow-resume'
            }
        });

        const state = await assertNoIncompleteDefragState({
            statePath,
            allowedPhases: ['memory-core-repair-shadow-loading']
        });

        expect(state).toMatchObject({
            targetName    : 'memory-core',
            collectionName: 'neo-agent-memory',
            phase         : 'memory-core-repair-shadow-loading',
            shadowName    : 'neo-agent-memory-shadow-resume'
        });
    });

    function promotion(timestamp, {failShadow = false, failLive = false} = {}) {
        const registry    = new Map(), collectionName = 'neo-knowledge-base',
              statePath   = path.join(tmpRoot, 'defrag-state.json'),
              live        = createRegistryBackedCollection({name: collectionName, registry, failModifyTo: failLive ? collectionName : null}),
              client      = createRegistryBackedClient({registry, shadowFailModifyTo: failShadow ? collectionName : null}),
              parkingName = createSwapCollectionName(collectionName, 'parking', {timestamp, uuid: 'uuid-2'});
        let   uuid = 0;
        const run  = () => rewriteCollectionViaShadowPromotion({
            client, collectionName, statePath, timestamp,
            data: createCollectionData(), embeddingFunction: {name: 'dummy'}, uuidFactory: () => `uuid-${++uuid}`,
            log : () => {}, warn: () => {}, writeProgress: () => {}
        });
        return {client, collectionName, live, parkingName, registry, run, statePath}
    }

    test('shadow promotion loads replacement before parking live and never deletes canonical', async () => {
        const {client, collectionName, live, registry, run, statePath} = promotion(123),
              result                                                   = await run();

        expect(result.shadowName).toBe('neo-knowledge-base-shadow-123-uuid-1');
        expect(result.parkingName).toBe('neo-knowledge-base-parking-123-uuid-2');
        expect(result.parkingDeleted).toBe(true);
        expect(client.calls.createCollection).toEqual([{name: result.shadowName}]);
        expect(client.calls.deleteCollection).toEqual([{name: result.parkingName}]);
        expect(client.calls.deleteCollection).not.toContainEqual({name: collectionName});
        expect(live.calls.modify).toEqual([{name: result.parkingName}]);

        const canonical = registry.get(collectionName);
        expect(canonical).toBe(client.created[0]);
        expect(canonical.rows.size).toBe(2);
        expect(canonical.calls.add[0].documents).toEqual(['', '{"body":"object-doc"}']);
        expect(registry.has(result.parkingName)).toBe(false);

        const state = await fs.readJson(statePath);
        expect(state.phase).toBe('parking-deleted');
    });

    test('shadow promotion rolls live collection back when promotion fails after parking', async () => {
        const {live, collectionName, parkingName, registry, run, statePath} = promotion(456, {failShadow: true});
        await expect(run()).rejects.toThrow(`forced modify failure for ${collectionName}`);

        expect(registry.get(collectionName)).toBe(live);
        expect(live.calls.modify).toEqual([
            {name: parkingName},
            {name: collectionName}
        ]);
        // Nothing of the attempt is left: no shadow, and no marker that would block the next run.
        expect([...registry.keys()]).toEqual([collectionName]);
        expect(await fs.pathExists(statePath)).toBe(false);
    });

    test('a failed rollback keeps the shadow and the marker that names the parked original', async () => {
        const {client, collectionName, live, registry, run, statePath} = promotion(789, {failShadow: true, failLive: true});
        await expect(run()).rejects.toThrow(`forced modify failure for ${collectionName}`);

        expect(client.calls.deleteCollection).toEqual([]);
        expect(registry.get('neo-knowledge-base-parking-789-uuid-2')).toBe(live);
        expect(await fs.readJson(statePath)).toMatchObject({
            phase      : 'live-parked',
            parkingName: 'neo-knowledge-base-parking-789-uuid-2'
        });
    });

    test('a rename that lands although its response is lost costs neither the shadow nor the marker', async () => {
        const {client, live, registry, run, statePath} = promotion(901),
              rename                                   = live.modify;

        live.modify = async options => {
            await rename.call(live, options);
            throw new Error('response lost');
        };

        await expect(run()).rejects.toThrow('response lost');

        expect(client.calls.deleteCollection).toEqual([]);
        expect([...registry.keys()].sort()).toEqual([
            'neo-knowledge-base-parking-901-uuid-2',
            'neo-knowledge-base-shadow-901-uuid-1'
        ]);
        expect(await fs.readJson(statePath)).toMatchObject({parkingName: 'neo-knowledge-base-parking-901-uuid-2'});
    });

    for (const {title, phase, present, left, markerStays} of [{
        title  : 'deletes the shadow its marker names and leaves the one the KB sync resumes',
        phase  : 'shadow-loading',
        present: ['kb', 'kb-shadow-1-own', 'kb-shadow-1-sync'],
        left   : ['kb', 'kb-shadow-1-sync']
    }, {
        title  : 'clears the marker of a shadow that is already gone',
        phase  : 'creating-shadow',
        present: ['kb'],
        left   : ['kb']
    }, {
        title      : 'keeps everything when a crash during the rename took the canonical name',
        phase      : 'shadow-loaded',
        present    : ['kb-parking-1', 'kb-shadow-1-own'],
        left       : ['kb-parking-1', 'kb-shadow-1-own'],
        markerStays: true
    }, {
        title      : 'keeps everything after the rename',
        phase      : 'live-parked',
        present    : ['kb', 'kb-shadow-1-own'],
        left       : ['kb', 'kb-shadow-1-own'],
        markerStays: true
    }]) {
        test(`discarding an aborted attempt ${title}`, async () => {
            const registry  = new Map();
            const statePath = path.join(tmpRoot, 'defrag-state.json');

            present.forEach(name => createRegistryBackedCollection({name, registry}));
            await writeDefragState({statePath, state: {collectionName: 'kb', phase, shadowName: 'kb-shadow-1-own'}});

            await discardAbortedShadow({client: createRegistryBackedClient({registry}), statePath});

            expect([...registry.keys()]).toEqual(left);
            expect(await fs.pathExists(statePath)).toBe(Boolean(markerStays));
        });
    }

    test('registers Neo Chroma embedding functions before defrag collection hydration', async () => {
        const {default: AiConfig} = await import('../../../../../../ai/config.template.mjs');
        const warnings            = [];
        const originalWarn        = console.warn;

        console.warn = (...args) => warnings.push(args.join(' '));

        try {
            expect(knownEmbeddingFunctions.has('dummy_embedding_function')).toBe(true);
            expect(knownEmbeddingFunctions.has('dynamic_text_embedding_service')).toBe(true);

            const dummy = await getEmbeddingFunction({
                collectionName: 'schema deserialization',
                client        : {},
                efConfig      : {type: 'known', name: 'dummy_embedding_function', config: {}}
            });
            const dynamic = await getEmbeddingFunction({
                collectionName: 'schema deserialization',
                client        : {},
                efConfig      : {type: 'known', name: 'dynamic_text_embedding_service', config: {}}
            });

            expect(dummy?.name).toBe('dummy_embedding_function');
            expect(dummy).toBe(AiConfig.dummyEmbeddingFunction);
            // What Chroma writes into a collection it creates with the stand-in, read off its class
            expect(serializeEmbeddingFunction({embeddingFunction: AiConfig.dummyEmbeddingFunction}))
                .toEqual({type: 'known', name: 'dummy_embedding_function', config: {}});
            expect(dynamic?.name).toBe('dynamic_text_embedding_service');
            expect(warnings).toEqual([]);
        } finally {
            console.warn = originalWarn;
        }
    });

    test('skips UUID-named entries that are files, not directories', async () => {
        const liveSeg       = '66666666-6666-4666-8666-666666666666';
        const uuidNamedFile = '77777777-7777-4777-8777-777777777777';

        await seedSegmentDir(liveSeg);
        // A stray file whose name matches the UUID heuristic must not be removed: the
        // isDirectory guard short-circuits before any fs.remove.
        await fs.writeFile(path.join(tmpRoot, uuidNamedFile), 'not-a-dir');

        const {kept, removed} = await cleanOrphanedSegmentDirs({
            dbPath        : tmpRoot,
            liveSegmentIds: new Set([liveSeg]),
            log           : () => {}
        });

        expect(await fs.pathExists(path.join(tmpRoot, uuidNamedFile))).toBe(true);
        expect(removed).toHaveLength(0);
        expect(kept).toEqual([liveSeg]);
    });

    test('an empty segment set never permits even one directory removal', async () => {
        const id = await seedSegmentDir('10000000-1111-4111-8111-111111111111');
        for (const liveSegmentIds of [resolveLiveSegmentIds({dbPath: tmpRoot}), new Set()]) {
            await expect(cleanOrphanedSegmentDirs({dbPath: tmpRoot, liveSegmentIds})).rejects.toThrow(/empty.*segment/i);
            expect(await fs.pathExists(path.join(tmpRoot, id))).toBe(true);
        }
    });

    test('a reachable client cannot substitute for usable physical storage', async () => {
        const file   = path.join(tmpRoot, 'chroma.sqlite3'), calls = [],
              client = {getCollection: async () => { calls.push('get'); return {id: 'p'} }},
              check  = () => inspectDefragStore({dbPath: tmpRoot, client, collectionNames: ['kb']});
        await expect(check()).rejects.toThrow();
        expect(await fs.pathExists(file)).toBe(false);
        await fs.ensureFile(file);
        await expect(check()).rejects.toThrow(/registry/);
        await fs.remove(file);
        await fs.ensureDir(file);
        await expect(check()).rejects.toThrow(/registry/);
        await fs.remove(file);
        await fs.writeFile(path.join(tmpRoot, 'other'), 'fixture');
        await fs.symlink(path.join(tmpRoot, 'other'), file);
        await expect(check()).rejects.toThrow(/registry/);
        expect(calls).toEqual([]);
    });

    function createSqliteBackedProbeClient({file, target, onCreate} = {}) {
        const sql    = statement => execFileSync('sqlite3', [file, statement]),
              probes = new Map(),
              calls  = {create: [], del: []};
        let seq = 0;

        return {
            calls,
            probes,
            sql,
            async getCollection({name}) {
                return name === target.name ? target : {id: 'absent'}
            },
            async createCollection({name}) {
                const id = `probe-id-${++seq}`;
                calls.create.push(name);
                probes.set(name, id);
                if (onCreate) {
                    await onCreate({id, name, sql});
                } else {
                    sql(`INSERT INTO collections VALUES ('${id}','${name}','main',3);`);
                }
                return {id, name}
            },
            async deleteCollection({name}) {
                calls.del.push(name);
                probes.delete(name);
                sql(`DELETE FROM collections WHERE name='${name}';`);
            }
        }
    }

    test('checks the endpoint and sibling segments again after promotion', async () => {
        test.skip(!sqlite3Available, 'requires sqlite3');
        const file   = path.join(tmpRoot, 'chroma.sqlite3'),
              target = {name: 'kb', id: 'old'},
              client = createSqliteBackedProbeClient({file, target}),
              {sql}  = client,
              check  = options => inspectDefragStore({dbPath: tmpRoot, client, collectionNames: ['kb'], endpoint: '127.0.0.1:8000', probeDelayMs: 0, ...options});
        sql('CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT, database_id TEXT, dimension INTEGER);' +
            'CREATE TABLE segments (id TEXT PRIMARY KEY, scope TEXT, collection TEXT);');
        await expect(check()).rejects.toThrow(/registry/);
        sql(`INSERT INTO collections VALUES ('old','kb','main',3), ('sibling','kb','other',3);
             INSERT INTO segments VALUES ('v','VECTOR','old'), ('m','METADATA','old'),
                ('other-v','VECTOR','sibling'), ('other-m','METADATA','sibling');`);
        await expect(check({collectionNames: []})).rejects.toThrow(/target/i);
        await expect(check({collectionNames: ['kb','mc']})).rejects.toThrow(/registry/);
        const previous = await check(), before = resolveLiveSegmentIds({dbPath: tmpRoot});
        expect(client.calls.create).toHaveLength(1);
        expect(client.calls.del).toEqual(client.calls.create);
        expect(client.probes.size).toBe(0);
        target.id = 'new';
        await expect(check({previous, liveSegmentIds: before})).rejects.toThrow(/registry/);
        sql(`UPDATE collections SET id='new' WHERE id='old';
             UPDATE segments SET collection='new', id='v2' WHERE id='v';`);
        await expect(check()).rejects.toThrow(/registry/);
        sql("UPDATE segments SET collection='new', id='m2' WHERE id='m';");
        await expect(check({previous, liveSegmentIds: before})).rejects.toThrow(/segment/i);
        const current = resolveLiveSegmentIds({dbPath: tmpRoot});
        await check({previous, liveSegmentIds: current});
        // Post-promotion recheck (`previous` supplied) does not run a second write probe.
        expect(client.calls.create).toHaveLength(1);
        await fs.rename(file, file + '.original');
        await fs.copyFile(file + '.original', file);
        await expect(check({previous, liveSegmentIds: current})).rejects.toThrow(/file changed/);
        await fs.remove(file);
        await fs.rename(file + '.original', file);
        expect([...current].sort()).toEqual(['m2','other-m','other-v','v2']);
        sql("DELETE FROM segments WHERE collection='sibling';");
        await expect(check()).rejects.toThrow(/incomplete collection/i);
        sql("DELETE FROM collections WHERE id='sibling';");
        await expect(check({previous, liveSegmentIds: resolveLiveSegmentIds({dbPath: tmpRoot})})).rejects.toThrow(/sibling/i);
    });

    test('refuses a byte-identical copy folder, names folder and endpoint, and removes the probe collection', async () => {
        test.skip(!sqlite3Available, 'requires sqlite3');
        const liveDir  = path.join(tmpRoot, 'live'),
              copyDir  = path.join(tmpRoot, 'copy'),
              liveFile = path.join(liveDir, 'chroma.sqlite3'),
              target   = {name: 'kb', id: 'live-kb-id'},
              endpoint = '127.0.0.1:18765';

        await fs.ensureDir(liveDir);
        const client = createSqliteBackedProbeClient({file: liveFile, target});
        client.sql(`
            CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT, database_id TEXT, dimension INTEGER);
            CREATE TABLE segments (id TEXT PRIMARY KEY, scope TEXT, collection TEXT);
            INSERT INTO collections VALUES ('live-kb-id','kb','main',3);
            INSERT INTO segments VALUES ('seg-v','VECTOR','live-kb-id'), ('seg-m','METADATA','live-kb-id');
        `);
        await fs.copy(liveDir, copyDir);

        let caught;
        try {
            await inspectDefragStore({
                dbPath         : copyDir,
                client,
                collectionNames: ['kb'],
                endpoint,
                probeAttempts  : 2,
                probeDelayMs   : 0
            });
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(Error);
        expect(caught.message).toContain(copyDir);
        expect(caught.message).toContain(endpoint);
        expect(client.calls.create).toHaveLength(1);
        expect(client.calls.del).toEqual(client.calls.create);
        expect(client.probes.size).toBe(0);
        // Live store still has only the untouched target collection, with zero leftover probe rows.
        expect(execFileSync('sqlite3', [liveFile, 'SELECT name, id FROM collections;'], {encoding: 'utf8'}).trim())
            .toBe('kb|live-kb-id');
    });

    test('waits for delayed probe visibility and deletes the probe collection after success, refusal, or mid-probe error', async () => {
        test.skip(!sqlite3Available, 'requires sqlite3');
        const file   = path.join(tmpRoot, 'chroma.sqlite3'),
              target = {name: 'kb', id: 'kb-id'},
              sql    = statement => execFileSync('sqlite3', [file, statement]);

        sql(`
            CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT, database_id TEXT, dimension INTEGER);
            CREATE TABLE segments (id TEXT PRIMARY KEY, scope TEXT, collection TEXT);
            INSERT INTO collections VALUES ('kb-id','kb','main',3);
            INSERT INTO segments VALUES ('seg-v','VECTOR','kb-id'), ('seg-m','METADATA','kb-id');
        `);

        // 1. Delayed visibility: appears on the 3rd probe read; every registry read sets sqlite3's busy timeout.
        let   pendingInsert = null, probeReadCount = 0;
        const observedArgs  = [],
              delayedClient = createSqliteBackedProbeClient({
                  file,
                  target,
                  onCreate({id, name}) {
                      pendingInsert = () => sql(`INSERT INTO collections VALUES ('${id}','${name}','main',3);`);
                  }
              });
        const execWithDelay = async (cmd, args) => {
            expect(cmd).toBe('sqlite3');
            observedArgs.push(args);
            if (pendingInsert) {
                probeReadCount++;
                if (probeReadCount === 3) {
                    pendingInsert();
                    pendingInsert = null;
                }
            }
            return {stdout: execFileSync(cmd, args, {encoding: 'utf8'})}
        };

        const result = await inspectDefragStore({
            dbPath         : tmpRoot,
            client         : delayedClient,
            collectionNames: ['kb'],
            endpoint       : '127.0.0.1:18766',
            execFn         : execWithDelay,
            probeAttempts  : 4,
            probeDelayMs   : 0
        });
        expect(result.siblings.size).toBe(0);
        expect(probeReadCount).toBe(3);
        expect(observedArgs.length).toBe(4);
        for (const args of observedArgs) {
            expect(args.slice(0, 5)).toEqual(['-readonly', '-json', '-cmd', '.timeout 5000', file]);
        }
        expect(delayedClient.calls.del).toEqual(delayedClient.calls.create);
        expect(delayedClient.probes.size).toBe(0);

        // 2. Failure in the middle (SQLite throws non-busy error): probe is still cleaned up.
        let   readCalls     = 0;
        const midFailClient = createSqliteBackedProbeClient({file, target});
        await expect(inspectDefragStore({
            dbPath         : tmpRoot,
            client         : midFailClient,
            collectionNames: ['kb'],
            endpoint       : '127.0.0.1:18766',
            probeDelayMs   : 0,
            execFn         : async (cmd, args) => {
                if (++readCalls === 2) throw new Error('simulated mid-probe sqlite failure');
                return {stdout: execFileSync(cmd, args, {encoding: 'utf8'})}
            }
        })).rejects.toThrow('simulated mid-probe sqlite failure');
        expect(midFailClient.calls.create).toHaveLength(1);
        expect(midFailClient.calls.del).toEqual(midFailClient.calls.create);
        expect(midFailClient.probes.size).toBe(0);

        // 3. Cleanup failure after refusal never masks the primary mismatch error; after success it fails closed.
        const origWarn = console.warn;
        console.warn = () => {};
        try {
            const refuseFailDelete = createSqliteBackedProbeClient({file, target, onCreate: () => {}});
            refuseFailDelete.deleteCollection = async ({name}) => {
                refuseFailDelete.calls.del.push(name);
                throw new Error('delete failed');
            };
            await expect(inspectDefragStore({
                dbPath         : tmpRoot,
                client         : refuseFailDelete,
                collectionNames: ['kb'],
                endpoint       : '127.0.0.1:18766',
                probeAttempts  : 1,
                probeDelayMs   : 0
            })).rejects.toThrow(new RegExp(`${tmpRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*127\\.0\\.0\\.1:18766`));

            const okFailDelete = createSqliteBackedProbeClient({file, target});
            okFailDelete.deleteCollection = async ({name}) => {
                okFailDelete.calls.del.push(name);
                sql(`DELETE FROM collections WHERE name='${name}';`);
                throw new Error('cleanup delete failed');
            };
            await expect(inspectDefragStore({
                dbPath         : tmpRoot,
                client         : okFailDelete,
                collectionNames: ['kb'],
                endpoint       : '127.0.0.1:18766',
                probeDelayMs   : 0
            })).rejects.toThrow('cleanup delete failed');
        } finally {
            console.warn = origWarn;
        }
    });

    test('resolveLiveSegmentIds parses multiline sqlite output, trimming blanks and whitespace', async () => {
        // Existence guard requires a real chroma.sqlite3 file present before execFn runs.
        const sqlitePath = path.join(tmpRoot, 'chroma.sqlite3');
        await fs.writeFile(sqlitePath, 'sqlite-marker');

        let calledCmd, calledArgs;
        const result = resolveLiveSegmentIds({
            dbPath: tmpRoot,
            execFn: (cmd, args) => {
                calledCmd  = cmd;
                calledArgs = args;
                return 'seg-a\n  seg-b  \n\n\nseg-c\n';
            }
        });

        expect(calledCmd).toBe('sqlite3');
        expect(calledArgs).toEqual(['-readonly', '-cmd', '.timeout 5000', sqlitePath, 'SELECT id FROM segments;']);
        expect(result).toBeInstanceOf(Set);
        expect([...result].sort()).toEqual(['seg-a', 'seg-b', 'seg-c']);
    });

    test('resolveLiveSegmentIds returns an empty Set and never shells out when no chroma.sqlite3 is present', () => {
        let execCalled = false;

        const result = resolveLiveSegmentIds({
            dbPath: tmpRoot,  // empty dir, no chroma.sqlite3
            execFn: () => { execCalled = true; return ''; }
        });

        expect(result).toBeInstanceOf(Set);
        expect(result.size).toBe(0);
        expect(execCalled).toBe(false);
    });

    test('resolveLiveSegmentIds reads ids from a real chroma.sqlite3 via the real sqlite3 CLI', async () => {
        test.skip(!sqlite3Available, 'sqlite3 CLI not available in this environment');

        const sqlitePath = path.join(tmpRoot, 'chroma.sqlite3');
        const idA        = '44444444-4444-4444-8444-444444444444';
        const idB        = '55555555-5555-4555-8555-555555555555';

        // Build a minimal real segments table — exercises the production SELECT against the
        // actual sqlite3 CLI output shape (stub-drift guard: the default execFn is used).
        execFileSync('sqlite3', [sqlitePath, `CREATE TABLE segments (id TEXT PRIMARY KEY);
            INSERT INTO segments (id) VALUES ('${idA}'), ('${idB}');`]);

        const result = resolveLiveSegmentIds({dbPath: tmpRoot});

        expect([...result].sort()).toEqual([idA, idB].sort());
    });
});
