import {test, expect} from '@playwright/test';
import fs             from 'fs-extra';
import os             from 'node:os';
import path           from 'node:path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    createDefragHealOperation,
    estimateRequiredShadowBytes,
    inspectAndHashKbBundle,
    measureChromaDiskHeadroom,
    streamKbBundleIntoCollection,
    validateCanonicalCollectionAgainstBundle,
    waitForChromaHeartbeat,
    waitForKbWriteDrainAck
} from '../../../../../../../ai/services/memory-core/helpers/defragHeal.mjs';
import {dispatchHeal} from '../../../../../../../ai/services/memory-core/helpers/healActionDispatch.mjs';
import {
    assertNoIncompleteDefragState,
    clearDefragState,
    discardAbortedShadow,
    listCollectionIds,
    rewriteCollectionViaShadowPromotion,
    writeDefragState
} from '../../../../../../../ai/scripts/maintenance/defragChromaDB.mjs';
import {
    createBundlePayloadWriteStream,
    endBundlePayload
} from '../../../../../../../ai/services/shared/bundlePayload.mjs';
import {
    acquireHeavyMaintenanceLease,
    releaseHeavyMaintenanceLease,
    withHeavyMaintenanceLease
} from '../../../../../../../ai/daemons/orchestrator/services/heavyMaintenanceLeasePrimitives.mjs';
import {createKbWriteGate} from '../../../../../../../ai/services/knowledge-base/helpers/kbWriteGate.mjs';

const KB_COLLECTION = 'neo-knowledge-base';
const DIM           = 4;
const NOW           = 1_795_400_000_000;

/**
 * @summary Writes a genuine brotli-compressed Knowledge Base backup bundle fixture on disk.
 * @param {Object} options
 * @param {String} options.rootDir Temporary parent directory.
 * @param {Array<Object>} options.rows KB rows (`{id, embedding, metadata, document}`).
 * @param {Array<Object>} [options.integrityOverride] Optional custom `bundle-meta.integrity` array.
 * @returns {Promise<{bundleRoot: String, meta: Object}>}
 */
async function createTempKbBundle({rootDir, rows, integrityOverride = null}) {
    const bundleRoot = path.join(rootDir, `backup-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
          kbDir      = path.join(bundleRoot, 'kb'),
          payload    = path.join(kbDir, 'kb-backup-fixture.jsonl.br');

    await fs.ensureDir(kbDir);

    const writer = createBundlePayloadWriteStream(payload);
    for (const row of rows) {
        writer.write(`${JSON.stringify(row)}\n`);
    }
    await endBundlePayload(writer);

    const integrity = integrityOverride ?? [
        {subsystem: 'kb',    status: rows.length > 0 ? 'pass' : 'empty', sourceCount: rows.length, bundleCount: rows.length},
        {subsystem: 'mc',    status: 'pass', sourceCount: 10, bundleCount: 10},
        {subsystem: 'graph', status: 'pass', sourceCount: 20, bundleCount: 20}
    ];

    const meta = {
        schemaVersion: 1,
        createdAt    : new Date(NOW).toISOString(),
        integrity
    };

    await fs.writeJson(path.join(bundleRoot, 'bundle-meta.json'), meta, {spaces: 2});

    return {bundleRoot, meta};
}

/**
 * @summary In-memory Chroma client double supporting `createCollection`, `getCollection`, `deleteCollection`,
 * `listCollections`, `modify({name})`, `add`, `upsert`, `delete`, `get`, and `count` across a simulated restart boundary.
 * @param {Object} [initialRowsByName={}] Initial collection map `name -> Array<{id, embedding, metadata, document}>`.
 * @returns {Object}
 */
function createMockChroma(initialRowsByName = {}) {
    const store = new Map();

    const makeHandle = initialName => {
        let currentName = initialName;

        return {
            get name() {
                return currentName;
            },
            async count() {
                const rows = store.get(currentName);
                if (!rows) throw new Error(`Collection ${currentName} does not exist`);
                return rows.size;
            },
            async add({ids = [], embeddings = [], metadatas = [], documents} = {}) {
                const rows = store.get(currentName);
                if (!rows) throw new Error(`Collection ${currentName} does not exist`);
                for (let i = 0; i < ids.length; i++) {
                    rows.set(ids[i], {
                        id       : ids[i],
                        embedding: embeddings[i],
                        metadata : metadatas[i] ?? {},
                        document : documents ? documents[i] : null
                    });
                }
            },
            async upsert(payload) {
                return this.add(payload);
            },
            async delete({ids = []} = {}) {
                const rows = store.get(currentName);
                if (!rows) throw new Error(`Collection ${currentName} does not exist`);
                for (const id of ids) {
                    rows.delete(id);
                }
            },
            async get({ids = null, limit = 2000, offset = 0, include = ['embeddings', 'metadatas', 'documents']} = {}) {
                const rows = store.get(currentName);
                if (!rows) throw new Error(`Collection ${currentName} does not exist`);

                const entries = ids
                    ? ids.filter(id => rows.has(id)).map(id => rows.get(id))
                    : Array.from(rows.values()).slice(offset, offset + limit);

                const result = {ids: entries.map(entry => entry.id)};
                if (include.includes('embeddings')) result.embeddings = entries.map(entry => entry.embedding);
                if (include.includes('metadatas'))  result.metadatas  = entries.map(entry => entry.metadata);
                if (include.includes('documents'))  result.documents  = entries.map(entry => entry.document);
                return result;
            },
            async modify({name: nextName} = {}) {
                const rows = store.get(currentName);
                if (!rows) throw new Error(`Collection ${currentName} does not exist`);
                if (store.has(nextName)) throw new Error(`Collection ${nextName} already exists`);
                store.delete(currentName);
                store.set(nextName, rows);
                currentName = nextName;
            }
        };
    };

    for (const [name, rows] of Object.entries(initialRowsByName)) {
        const map = new Map();
        for (const row of rows) {
            map.set(row.id, {...row});
        }
        store.set(name, map);
    }

    return {
        store,
        async heartbeat() {
            return {'nanosecond heartbeat': NOW};
        },
        async createCollection({name}) {
            if (store.has(name)) {
                throw new Error(`Collection ${name} already exists`);
            }
            store.set(name, new Map());
            return makeHandle(name);
        },
        async getCollection({name}) {
            if (!store.has(name)) {
                const err = new Error(`Collection ${name} does not exist.`);
                err.name  = 'ChromaNotFoundError';
                throw err;
            }
            return makeHandle(name);
        },
        async deleteCollection({name}) {
            if (!store.has(name)) {
                throw new Error(`Collection ${name} does not exist.`);
            }
            store.delete(name);
        },
        async listCollections() {
            return Array.from(store.keys(), name => ({name}));
        }
    };
}

function sampleRows() {
    return [
        {id: 'kb-1', embedding: [0.1, 0.2, 0.3, 0.4], metadata: {source: 'src/Neo.mjs'},       document: null},
        {id: 'kb-2', embedding: [0.5, 0.6, 0.7, 0.8], metadata: {source: 'src/core/Base.mjs'}, document: null},
        {id: 'kb-3', embedding: [0.9, 0.1, 0.2, 0.3], metadata: {source: 'src/data/Store.mjs'}, document: null}
    ];
}

function bloatedObservation(overrides = {}) {
    return {
        status          : 'ok',
        collection      : KB_COLLECTION,
        dimension       : DIM,
        vectorSegmentIds: ['11111111-1111-4111-8111-111111111111'],
        hnswOccupancy   : 10,
        liveCount       : 3,
        deadElementCount: 7,
        deadFraction    : 0.7,
        ...overrides
    };
}

/**
 * @summary Runs recovery through actual lease files, the KB gate, a compressed bundle and
 * the production shadow swap. Each dispatch acquires a fresh lease over the same store.
 * @param {String} dir Case-specific temporary directory.
 * @param {Object} [options] Optional initial drain delay and injected interruption points.
 * @returns {Object} Store, durable state path, event log and dispatch function.
 */
function createRecoveryCase(dir, {
    drainFirst = false, onRestart, onReady, onValidate, onLoad, readDeadElements, readMarker = fs.readJson
} = {}) {
    const rows      = sampleRows(),
          chroma    = createMockChroma({[KB_COLLECTION]: rows}),
          leasePath = path.join(dir, 'heavy-maintenance-lease.json'),
          statePath = path.join(dir, 'defrag-state', 'kb.json'),
          writeGate = createKbWriteGate({leasePath}),
          leaseIds  = [],
          events    = [],
          runs      = [],
          current   = () => chroma.getCollection({name: KB_COLLECTION});

    let drainPolls = 0;

    const op = createDefragHealOperation({
        getExpectedCollection: () => KB_COLLECTION,
        readDeadElements     : readDeadElements ?? (async () => {
            events.push('read-dead-elements');
            const liveCount = await (await current()).count();
            return {
                observation      : runs.length <= 1 ? bloatedObservation() : bloatedObservation({
                    hnswOccupancy: liveCount, liveCount, deadElementCount: 0, deadFraction: 0
                }),
                gcDefragThreshold: 0.2
            };
        }),
        withWriterFence: async task => {
            const outcome = await withHeavyMaintenanceLease(({lease}) => {
                events.push(`lease-acquired:${lease.kbWriteExclusive}`);
                leaseIds.push(lease.leaseId);
                return task({lease});
            }, {owner: 'defrag-heal', reason: 'kb-store-bloat-defrag', kbWriteExclusive: true, leasePath, staleAfterMs: 60_000});

            events.push('lease-released');
            return outcome.result;
        },
        probeKbWriteGate: async () => {
            const gate = await writeGate.getHealthStatus();
            events.push(`probe-write-gate:${++drainPolls}:${gate.gate}`);
            return drainFirst && drainPolls === 1 ? {...gate, inFlightWrites: 1} : gate;
        },
        writeBackupBundle: () => {
            events.push('write-backup-bundle');
            return createTempKbBundle({rootDir: dir, rows});
        },
        checkFreeDisk: async () => {
            events.push('check-free-disk');
            return {ok: true, freeBytes: 10_000_000, requiredBytes: 100_000};
        },
        promoteShadow: async ({collectionName, bundleRoot, kbDir, sourceIds, bundleSha, expectedDimension, now}) => {
            events.push('promote-shadow');
            await assertNoIncompleteDefragState({statePath});
            return rewriteCollectionViaShadowPromotion({
                client      : chroma,
                collectionName,
                sourceIds,
                loadShadowFn: async ({collection}) => {
                    await streamKbBundleIntoCollection({kbDir, collection, expectedDimension: DIM, batchSize: 2});
                    await onLoad?.();
                },
                embeddingFunction: {},
                statePath,
                stateBase        : {bundleSha, bundleRoot, expectedDimension},
                timestamp        : now,
                log              : () => {},
                warn             : () => {}
            });
        },
        discardAbortedShadow: () => discardAbortedShadow({client: chroma, statePath}),
        readAttemptState    : async () => (await fs.pathExists(statePath)) ? readMarker(statePath) : null,
        writeAttemptState   : state => writeDefragState({statePath, state}),
        clearAttemptState   : () => clearDefragState({statePath}),
        restartService      : async service => {
            expect(await fs.pathExists(leasePath)).toBe(true);
            expect(await fs.pathExists(statePath)).toBe(true);
            events.push(`restart:${service}`);
            await onRestart?.(service, chroma.store.get(KB_COLLECTION));
        },
        waitForChromaReady: async () => {
            events.push('wait-chroma-ready');
            await onReady?.();
        },
        revalidateCanonical: async ({expectedIds, sampleRow}) => {
            events.push('revalidate-canonical');
            const result = await validateCanonicalCollectionAgainstBundle({
                collection: await current(), expectedIds, sampleRow, listIdsFn: listCollectionIds
            });
            return onValidate ? onValidate(result) : result;
        },
        restoreFromBundle: async ({kbDir, extraIds}) => {
            events.push('restore-from-bundle');
            const collection = await current();
            if (extraIds.length) await collection.delete({ids: extraIds});
            await streamKbBundleIntoCollection({kbDir, collection, expectedDimension: DIM});
        },
        drainPollIntervalMs: 0,
        sleep              : async () => {}
    });

    const run = now => dispatchHeal({
        action        : 'defrag',
        collection    : KB_COLLECTION,
        now,
        recentRuns    : runs,
        healOperations: {defrag: op},
        recordRun     : async attempt => { runs.push(attempt); }
    });

    return {chroma, current, events, leaseIds, leasePath, run, runs, statePath, writeGate};
}

test.describe('Neo.ai.services.memory-core.helpers.defragHeal', () => {
    let tempRoot;

    test.beforeEach(async () => {
        tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-defrag-heal-spec-'));
    });

    test.afterEach(async () => {
        if (tempRoot) {
            await fs.remove(tempRoot);
        }
    });

    test('executes full fenced KB defrag pipeline in strict order and integrates with dispatchHeal anti-thrash', async () => {
        const {events, leasePath, run, runs, statePath} = createRecoveryCase(tempRoot, {drainFirst: true});

        const firstOutcome = await run(NOW);

        expect(firstOutcome.status).toBe('healed');
        expect(firstOutcome.detail).toMatchObject({
            collection         : KB_COLLECTION,
            expectedCount      : 3,
            observedCount      : 3,
            deadFractionBefore : 0.7,
            hnswOccupancyBefore: 10,
            liveCountBefore    : 3,
            parkingDeleted     : true
        });
        expect(firstOutcome.detail.bundleSha).toMatch(/^[0-9a-f]{64}$/);
        expect(runs).toHaveLength(1);
        expect(await fs.pathExists(leasePath)).toBe(false);
        expect(await fs.pathExists(statePath)).toBe(false);

        expect(events).toEqual([
            'read-dead-elements',
            'lease-acquired:true',
            'probe-write-gate:1:closed',
            'probe-write-gate:2:closed',
            'write-backup-bundle',
            'check-free-disk',
            'promote-shadow',
            'restart:chroma',
            'wait-chroma-ready',
            'revalidate-canonical',
            'restart:kb-server',
            'lease-released'
        ]);

        // Anti-thrash cooldown holds an immediate repeat run
        const secondOutcome = await run(NOW + 1_000);

        expect(secondOutcome.status).toBe('thrash-cooldown');
    });

    test('returns unsafe-input for any target other than the KB collection and mutates nothing', async () => {
        const touched = [];
        const op      = createDefragHealOperation({
            getExpectedCollection: () => KB_COLLECTION,
            readDeadElements     : async () => { touched.push('read'); return {}; },
            withWriterFence      : async () => { touched.push('fence'); },
            probeKbWriteGate     : async () => { touched.push('probe'); },
            writeBackupBundle    : async () => { touched.push('backup'); },
            checkFreeDisk        : async () => { touched.push('disk'); },
            promoteShadow        : async () => { touched.push('promote'); },
            restartService       : async () => { touched.push('restart'); },
            revalidateCanonical  : async () => { touched.push('revalidate'); },
            restoreFromBundle    : async () => { touched.push('restore'); }
        });

        for (const invalidTarget of ['neo-agent-sessions', 'neo-agent-memory', 'other', '', null]) {
            const outcome = await op({collection: invalidTarget, now: NOW});
            expect(outcome.status).toBe('unsafe-input');
            expect(outcome.detail.reason).toBe('unsupported-defrag-target');
        }

        expect(touched).toEqual([]);
    });

    test('defers without acquiring lease or mutating when dead-element ratio is at/below threshold or unverified', async () => {
        const mutations   = [];
        let   observation = bloatedObservation({deadFraction: 0.2, deadElementCount: 2});

        const op = createDefragHealOperation({
            getExpectedCollection: () => KB_COLLECTION,
            readDeadElements     : async () => ({observation, gcDefragThreshold: 0.2}),
            withWriterFence      : async () => { mutations.push('fence'); },
            probeKbWriteGate     : async () => { mutations.push('probe'); },
            writeBackupBundle    : async () => { mutations.push('backup'); },
            checkFreeDisk        : async () => { mutations.push('disk'); },
            promoteShadow        : async () => { mutations.push('promote'); },
            restartService       : async () => { mutations.push('restart'); },
            revalidateCanonical  : async () => { mutations.push('revalidate'); },
            restoreFromBundle    : async () => { mutations.push('restore'); }
        });

        const atThreshold = await op({collection: KB_COLLECTION, now: NOW});
        expect(atThreshold).toMatchObject({
            status: 'deferred',
            detail: {reason: 'below-defrag-threshold', deadFraction: 0.2, gcDefragThreshold: 0.2}
        });

        observation     = {status: 'unverified', reason: 'hot-rollback-journal'};
        const hotSqlite = await op({collection: KB_COLLECTION, now: NOW});
        expect(hotSqlite).toMatchObject({
            status: 'deferred',
            detail: {
                reason           : 'dead-element-observation-unavailable',
                observationStatus: 'unverified',
                observationReason: 'hot-rollback-journal'
            }
        });

        expect(mutations).toEqual([]);
    });

    test('defers and mutates nothing when lease is held or kb-server drain acknowledgement times out', async () => {
        const leasePath = path.join(tempRoot, 'contended', 'heavy-maintenance-lease.json'),
              mutations = [];

        const external = await acquireHeavyMaintenanceLease({
            leasePath,
            owner       : 'backup',
            reason      : 'scheduled',
            staleAfterMs: 60_000
        });
        expect(external.acquired).toBe(true);

        let fakeClock = NOW;

        const op = createDefragHealOperation({
            getExpectedCollection: () => KB_COLLECTION,
            readDeadElements     : async () => ({observation: bloatedObservation(), gcDefragThreshold: 0.2}),
            withWriterFence      : async task => {
                const outcome = await withHeavyMaintenanceLease(
                    acquisition => task({lease: acquisition.lease}),
                    {
                        owner           : 'defrag-heal',
                        reason          : 'kb-store-bloat-defrag',
                        kbWriteExclusive: true,
                        leasePath,
                        staleAfterMs    : 60_000
                    }
                );
                return outcome.status === 'completed'
                    ? outcome.result
                    : {status: 'deferred', detail: {reason: 'writer-fence-not-acquired', holder: outcome.lease?.owner ?? null}};
            },
            probeKbWriteGate   : async () => ({gate: 'closed', leaseId: 'wrong-lease-id', inFlightWrites: 0}),
            writeBackupBundle  : async () => { mutations.push('backup'); },
            checkFreeDisk      : async () => { mutations.push('disk'); },
            promoteShadow      : async () => { mutations.push('promote'); },
            restartService     : async () => { mutations.push('restart'); },
            revalidateCanonical: async () => { mutations.push('revalidate'); },
            restoreFromBundle  : async () => { mutations.push('restore'); },
            drainTimeoutMs     : 1_000,
            drainPollIntervalMs: 250,
            clock              : () => fakeClock,
            sleep              : async ms => { fakeClock += ms; }
        });

        // 1. Contended lease -> deferred before probing kb-server
        const heldOutcome = await op({collection: KB_COLLECTION, now: NOW});
        expect(heldOutcome).toMatchObject({
            status: 'deferred',
            detail: {reason: 'writer-fence-not-acquired', holder: 'backup'}
        });

        await releaseHeavyMaintenanceLease({leasePath, token: external.lease.token});

        // 2. Lease acquired, but kb-server reports wrong leaseId -> deferred + lease released, zero mutations
        const unackedOutcome = await op({collection: KB_COLLECTION, now: NOW});
        expect(unackedOutcome).toMatchObject({
            status: 'deferred',
            detail: {reason: 'kb-write-drain-unacknowledged', timeoutMs: 1_000}
        });
        expect(await fs.pathExists(leasePath)).toBe(false);
        expect(mutations).toEqual([]);
    });

    test('gates rename on bundle integrity (never status: success) and defers when free disk is insufficient', async () => {
        const rows      = sampleRows(),
              mutations = [];

        let integrityOverride = [
            {subsystem: 'kb',    status: 'empty', sourceCount: 0, bundleCount: 0},
            {subsystem: 'mc',    status: 'pass',  sourceCount: 5, bundleCount: 5},
            {subsystem: 'graph', status: 'pass',  sourceCount: 5, bundleCount: 5}
        ];
        let freeBytes = 100;

        const op = createDefragHealOperation({
            getExpectedCollection: () => KB_COLLECTION,
            readDeadElements     : async () => ({observation: bloatedObservation(), gcDefragThreshold: 0.2}),
            withWriterFence      : task => task({lease: {leaseId: 'lease-1'}}),
            probeKbWriteGate     : async () => ({gate: 'closed', leaseId: 'lease-1', inFlightWrites: 0}),
            writeBackupBundle    : async () => ({
                status: 'success',
                ...(await createTempKbBundle({rootDir: tempRoot, rows: integrityOverride ? [] : rows, integrityOverride}))
            }),
            checkFreeDisk: async ({liveCount, dimension}) => {
                const requiredBytes = estimateRequiredShadowBytes({liveCount, dimension});
                return {ok: freeBytes >= requiredBytes, freeBytes, requiredBytes};
            },
            promoteShadow      : async () => { mutations.push('promote'); },
            restartService     : async () => { mutations.push('restart'); },
            revalidateCanonical: async () => { mutations.push('revalidate'); },
            restoreFromBundle  : async () => { mutations.push('restore'); }
        });

        const emptyBundleOutcome = await op({collection: KB_COLLECTION, now: NOW});
        expect(emptyBundleOutcome).toMatchObject({
            status: 'failed',
            detail: {reason: 'bundle-integrity-check-failed', restorable: false}
        });
        expect(mutations).toEqual([]);

        // Valid bundle, insufficient free disk -> deferred before shadow creation, sha recorded
        integrityOverride         = null;
        const lowDiskOutcome = await op({collection: KB_COLLECTION, now: NOW});
        expect(lowDiskOutcome.status).toBe('deferred');
        expect(lowDiskOutcome.detail.reason).toBe('insufficient-free-disk-for-shadow');
        expect(lowDiskOutcome.detail.bundleSha).toMatch(/^[0-9a-f]{64}$/);
        expect(mutations).toEqual([]);
    });

    test('restores from bundle and records failed with both counts when store reports 0 rows after restart (#66 shape)', async () => {
        const {current, events, run} = createRecoveryCase(tempRoot, {
            onRestart(service, store) {
                if (service === 'chroma') store.clear();
            }
        });
        const outcome = await run(NOW);

        expect(outcome.status).toBe('failed');
        expect(outcome.detail).toMatchObject({
            reason        : 'post-restart-count-mismatch',
            collection    : KB_COLLECTION,
            expectedCount : 3,
            observedCount : 0,
            missingIdCount: 3,
            extraIdCount  : 0,
            restored      : true
        });
        expect(outcome.detail.bundleSha).toMatch(/^[0-9a-f]{64}$/);

        // Bundle restore brought all 3 records back before kb-server restarted and before lease released
        const restoredCollection = await current();
        expect(await restoredCollection.count()).toBe(3);
        expect(await listCollectionIds({collection: restoredCollection})).toEqual(['kb-1', 'kb-2', 'kb-3']);
        expect(events.slice(-6)).toEqual([
            'restart:chroma', 'wait-chroma-ready', 'revalidate-canonical',
            'restore-from-bundle', 'restart:kb-server', 'lease-released'
        ]);
    });

    test('restores an equal-count ID mismatch during the original lease', async () => {
        const {current, run} = createRecoveryCase(tempRoot, {
            onRestart(service, store) {
                if (service !== 'chroma') return;
                store.delete('kb-3');
                store.set('kb-stray', {id: 'kb-stray', embedding: [0.1, 0.1, 0.1, 0.1], metadata: {}, document: null});
            }
        });

        expect(await run(NOW)).toMatchObject({
            status: 'failed',
            detail: {
                reason        : 'post-restart-id-set-mismatch',
                expectedCount : 3,
                observedCount : 3,
                missingIdCount: 1,
                extraIdCount  : 1,
                restored      : true
            }
        });
        expect((await listCollectionIds({collection: await current()})).sort()).toEqual(['kb-1', 'kb-2', 'kb-3']);
    });

    for (const read of ['EIO', 'missing']) {
        test(`a lost parking reply keeps the marker when the outer read reports ${read}`, async () => {
            const {chroma, run, statePath} = createRecoveryCase(tempRoot, {
                readMarker() {
                    if (read === 'EIO') throw Object.assign(new Error('marker read failed'), {code: 'EIO'});
                    return null;
                }
            });
            const get = chroma.getCollection;

            chroma.getCollection = async options => {
                const handle = await get(options),
                      rename = handle.modify;

                if (options.name === KB_COLLECTION) {
                    handle.modify = async next => {
                        await rename(next);
                        throw new Error('parking reply lost');
                    };
                }
                return handle;
            };

            const result = await run(NOW);

            expect(result).toMatchObject({
                status: 'failed',
                detail: {reason: 'shadow-promotion-failed', error: 'parking reply lost'}
            });
            const marker = await fs.readJson(statePath);
            expect(result.detail.bundleSha).toMatch(/^[a-f0-9]{64}$/);
            expect(marker).toMatchObject({
                phase: 'shadow-loaded', bundleSha: result.detail.bundleSha, bundleRoot: result.detail.bundleRoot
            });
            expect(chroma.store.has(KB_COLLECTION)).toBe(false);
            for (const name of [marker.parkingName, marker.shadowName]) {
                expect([...chroma.store.get(name).keys()]).toEqual(['kb-1', 'kb-2', 'kb-3']);
            }
            await expect(assertNoIncompleteDefragState({statePath})).rejects.toMatchObject({code: 'DEFRAG_INCOMPLETE_STATE'});
        });
    }

    test('a refused promotion leaves a truncated marker byte-for-byte intact', async () => {
        const {chroma, run, statePath} = createRecoveryCase(tempRoot),
              truncated                = '{"phase":"live-parked","parkingName":';

        await fs.outputFile(statePath, truncated);
        expect(await run(NOW)).toMatchObject({status: 'failed', detail: {failedStep: 'shadow-promotion'}});
        expect(await fs.readFile(statePath, 'utf8')).toBe(truncated);
        expect([...chroma.store.keys()]).toEqual([KB_COLLECTION]);
    });

    for (const failRead of [false, true]) {
        test(`a refused shadow deletion is retried without touching the sync shadow (read fails: ${failRead})`, async () => {
            let failed = true;

            const {chroma, run, statePath} = createRecoveryCase(tempRoot, {
                readDeadElements: async () => ({observation: bloatedObservation(), gcDefragThreshold: 0.2}),
                readMarker(file) {
                    if (failed && failRead) throw new Error('marker read failed');
                    return fs.readJson(file);
                },
                onLoad() {
                    if (failed) throw new Error('load interrupted');
                }
            });
            const syncShadow = `${KB_COLLECTION}-shadow-1-sync`,
                  remove     = chroma.deleteCollection;

            const sync = await chroma.createCollection({name: syncShadow});
            await sync.add({ids: ['incoming'], embeddings: [[0, 0, 1, 0]]});
            chroma.deleteCollection = async options => {
                if (failed) throw new Error('Chroma is unreachable');
                return remove(options);
            };

            expect(await run(NOW)).toMatchObject({status: 'failed', detail: {reason: 'shadow-promotion-failed'}});
            const leftover = [...chroma.store.keys()].filter(name => ![KB_COLLECTION, syncShadow].includes(name));
            expect(leftover).toHaveLength(1);
            expect(await fs.readJson(statePath)).toMatchObject({phase: 'shadow-loading', shadowName: leftover[0]});

            failed = false;
            expect((await run(NOW + 600_001)).status).toBe('healed');
            expect([...chroma.store.keys()].sort()).toEqual([KB_COLLECTION, syncShadow]);
            expect((await sync.get()).ids).toEqual(['incoming']);
            expect(await fs.pathExists(statePath)).toBe(false);
        });
    }

    test('measureChromaDiskHeadroom and waitForChromaHeartbeat honor disk bounds and readiness polling', async () => {
        const segmentId  = '22222222-2222-4222-8222-222222222222',
              segmentDir = path.join(tempRoot, segmentId);

        await fs.ensureDir(segmentDir);
        await fs.writeFile(path.join(segmentDir, 'data_level0.bin'), Buffer.alloc(4096));

        const headroomOk = await measureChromaDiskHeadroom({
            dataDir         : tempRoot,
            liveCount       : 2,
            dimension       : DIM,
            hnswOccupancy   : 4,
            vectorSegmentIds: [segmentId],
            fsModule        : {
                readdir: (...args) => fs.promises.readdir(...args),
                stat   : (...args) => fs.promises.stat(...args),
                statfs : async () => ({bavail: 1000, bsize: 4096})
            }
        });
        expect(headroomOk.ok).toBe(true);

        const headroomLow = await measureChromaDiskHeadroom({
            dataDir         : tempRoot,
            liveCount       : 2,
            dimension       : DIM,
            hnswOccupancy   : 4,
            vectorSegmentIds: [segmentId],
            fsModule        : {
                readdir: (...args) => fs.promises.readdir(...args),
                stat   : (...args) => fs.promises.stat(...args),
                statfs : async () => ({bavail: 1, bsize: 512})
            }
        });
        expect(headroomLow.ok).toBe(false);
        expect(headroomLow.reason).toBe('insufficient-free-disk-for-shadow');

        let attempts = 0;
        await waitForChromaHeartbeat({
            heartbeatFn   : async () => {
                if (++attempts < 3) throw new Error('ECONNREFUSED');
            },
            timeoutMs     : 5_000,
            pollIntervalMs: 0,
            sleep         : async () => {}
        });
        expect(attempts).toBe(3);

        const bundle = await createTempKbBundle({rootDir: tempRoot, rows: sampleRows()});
        const info   = await inspectAndHashKbBundle({bundleRoot: bundle.bundleRoot, meta: bundle.meta, expectedDimension: DIM});
        expect(info.ok).toBe(true);
        expect(info.expectedCount).toBe(3);

        const drainTimeout = await waitForKbWriteDrainAck({
            leaseId         : 'lease-a',
            probeKbWriteGate: async () => ({gate: 'open', leaseId: null, inFlightWrites: 0}),
            timeoutMs       : 0,
            pollIntervalMs  : 0,
            sleep           : async () => {}
        });
        expect(drainTimeout.acknowledged).toBe(false);
    });

    for (const step of ['chroma-restart', 'chroma-readiness', 'post-restart-revalidation']) {
        test(`refreshes KB after a ${step} failure and reconciles the saved bundle on retry`, async () => {
            const empty = step === 'chroma-readiness';
            let   fault = true;

            const {current, events, run, statePath} = createRecoveryCase(tempRoot, {
                onRestart(service, store) {
                    if (service !== 'chroma') return;
                    if (fault && step === 'chroma-restart') throw new Error('runtime-access-disabled');
                    if (empty) store.clear();
                },
                onReady() {
                    if (fault && empty) throw new Error('readiness timeout');
                },
                onValidate(result) {
                    if (fault && step === 'post-restart-revalidation') throw new Error('read interrupted');
                    return result;
                }
            });

            const first = await run(NOW);
            expect(first).toMatchObject({
                status: 'failed',
                detail: {
                    reason              : step + '-failed',
                    failedStep          : step,
                    collection          : KB_COLLECTION,
                    expectedCount       : 3,
                    postRestartValidated: false,
                    kbServerRestarted   : true
                }
            });
            const {bundleSha, bundleRoot} = first.detail;
            expect(bundleSha).toMatch(/^[0-9a-f]{64}$/);
            expect(typeof bundleRoot).toBe('string');
            expect(events.slice(-2)).toEqual(['restart:kb-server', 'lease-released']);
            expect(await fs.readJson(statePath)).toMatchObject({
                phase: 'post-promotion-unverified', failedStep: step, bundleSha, bundleRoot
            });

            fault = false;
            events.length = 0;
            const retry = await run(NOW + 600_001);
            expect(events).not.toContain('promote-shadow');
            expect(events).not.toContain('read-dead-elements');
            expect(events.includes('restart:chroma')).toBe(step === 'chroma-restart');
            expect(retry.detail).toMatchObject({
                collection: KB_COLLECTION, expectedCount: 3, bundleSha, bundleRoot, reconciledInterruptedAttempt: true
            });
            if (empty) {
                expect(retry.status).toBe('failed');
                expect(retry.detail).toMatchObject({
                    reason           : 'post-restart-count-mismatch',
                    failedStep       : 'post-restart-validation',
                    observedCount    : 0,
                    restored         : true,
                    kbServerRestarted: true
                });
                expect(await (await current()).count()).toBe(3);
            } else {
                expect(retry.status).toBe('healed');
                expect(retry.detail.observedCount).toBe(3);
            }
            expect(await fs.pathExists(statePath)).toBe(false);
            expect(events.slice(-2)).toEqual(['restart:kb-server', 'lease-released']);
        });
    }

    for (const [change, count, missing, extra] of [
        ['insert', 4, 0, 1], ['delete', 2, 1, 0], ['replace', 3, 1, 1], ['vector', 3, 0, 0], ['unknown', null, null, null]
    ]) {
        test(`a new lease preserves an intervening KB change (${change})`, async () => {
            let fault = true;

            const {current, events, leaseIds, run, statePath, writeGate} = createRecoveryCase(tempRoot, {
                onValidate(result) {
                    if (fault) throw new Error('read interrupted');
                    return change === 'unknown' ? null : result;
                }
            });

            const first = await run(NOW);
            expect(first.detail.reason).toBe('post-restart-revalidation-failed');
            const marker = await fs.readJson(statePath),
                  target = await current();

            await writeGate.runWrite('fixture', async () => {
                if (change === 'delete' || change === 'replace') await target.delete({ids: ['kb-2']});
                if (change !== 'delete') {
                    await target.upsert({
                        ids       : [change === 'vector' ? 'kb-1' : 'new'],
                        embeddings: [[0, 0, 0, 1]],
                        metadatas : [{source: 'new.mjs'}]
                    });
                }
            });
            const before = structuredClone(await target.get());

            fault = false;
            for (const now of [NOW + 600_001, NOW + 1_200_002]) {
                events.length = 0;
                const retry = await run(now);
                expect(retry).toMatchObject({
                    status: 'failed',
                    detail: {
                        reason                      : 'reconcile-collection-conflict',
                        restored                    : false,
                        reconciledInterruptedAttempt: true,
                        bundleSha                   : marker.bundleSha,
                        bundleRoot                  : marker.bundleRoot,
                        expectedCount               : 3,
                        observedCount               : count,
                        missingIdCount              : missing,
                        extraIdCount                : extra
                    }
                });
                expect(retry.detail.kbServerRestarted).toBe(false);
                expect(retry.detail.sampleValid).toBe(!['vector', 'unknown'].includes(change));
                expect(events.slice(2)).toEqual(['wait-chroma-ready', 'revalidate-canonical', 'lease-released']);
                expect(await fs.readJson(statePath)).toEqual(marker);
                expect(await (await current()).get()).toEqual(before);
                expect((await writeGate.getHealthStatus()).gate).toBe('open');
            }
            expect(new Set(leaseIds).size).toBe(3);
            expect((await run(NOW + 1_200_003)).status).toBe('thrash-cooldown');
        });
    }

    test('a retry refreshes the KB only after restarting Chroma, and later matching evidence can finish recovery', async () => {
        let offline = true;

        const {current, events, run, statePath, writeGate} = createRecoveryCase(tempRoot, {
            onRestart(service) {
                if (offline && service === 'chroma') throw new Error('restart refused');
            }
        });

        const first = await run(NOW);
        expect(first.detail.reason).toBe('chroma-restart-failed');
        const target = await current();
        await writeGate.runWrite('fixture', () => target.delete({ids: ['kb-2']}));
        offline = false;

        events.length = 0;
        const conflict = await run(NOW + 600_001);
        expect(conflict.detail).toMatchObject({
            reason           : 'reconcile-collection-conflict',
            validationReason : 'post-restart-count-mismatch',
            kbServerRestarted: true,
            restored         : false,
            observedCount    : 2
        });
        expect(events.slice(2)).toEqual([
            'restart:chroma', 'wait-chroma-ready', 'revalidate-canonical', 'restart:kb-server', 'lease-released'
        ]);
        expect(await fs.readJson(statePath)).toMatchObject({
            bundleSha: first.detail.bundleSha, bundleRoot: first.detail.bundleRoot
        });

        events.length = 0;
        const repeat = await run(NOW + 1_200_002);
        expect(repeat.detail).toMatchObject({reason: 'reconcile-collection-conflict', kbServerRestarted: false});
        expect(events.slice(2)).toEqual(['wait-chroma-ready', 'revalidate-canonical', 'lease-released']);
        expect((await target.get()).ids).toEqual(['kb-1', 'kb-3']);

        // After the rate window, exercise recovery from a later matching collection.
        const row = sampleRows()[1];
        await writeGate.runWrite('fixture', () => target.add({
            ids: [row.id], embeddings: [row.embedding], metadatas: [row.metadata]
        }));
        events.length = 0;
        const resolved = await run(NOW + 3_600_001);
        expect(resolved.status).toBe('healed');
        expect(events.slice(2)).toEqual(['wait-chroma-ready', 'revalidate-canonical', 'restart:kb-server', 'lease-released']);
        expect(await fs.pathExists(statePath)).toBe(false);
    });
});
