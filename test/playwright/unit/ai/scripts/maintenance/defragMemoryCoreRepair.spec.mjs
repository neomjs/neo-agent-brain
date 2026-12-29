import Neo from 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import {EventEmitter}          from 'node:events';
import {test, expect}          from '@playwright/test';
import {mkdtemp, readFile, rm} from 'fs/promises';
import os                      from 'os';
import path                    from 'path';
import {
    addCollectionData,
    anyRepairNonClean,
    applyAutonomousSettlement,
    assertDefragTargetSupported,
    assertNoIncompleteDefragState,
    createDefragCommand,
    createUnrecoverablePreview,
    formatMemoryCoreRepairProgress,
    formatUnrecoverablePreview,
    listCollectionIds,
    promoteLoadedShadowCollection,
    repairMemoryCoreCollectionViaResumableShadow,
    repairMemoryCoreCollectionsViaFullEnumeration,
    runDefragChromaDBCli,
    validateLoadedCollection,
    writeDefragState
} from '../../../../../../ai/scripts/maintenance/defragChromaDB.mjs';
import {extractMemoryCoreCollectionData} from '../../../../../../ai/scripts/maintenance/repairMemoryCoreStoredEmbeddings.mjs';
import {buildTaskDefinitions}            from '../../../../../../ai/daemons/orchestrator/taskDefinitions.mjs';
import {ProcessSupervisorService}        from '../../../../../../ai/daemons/orchestrator/services/ProcessSupervisorService.mjs';
import {TaskStateService}                from '../../../../../../ai/daemons/orchestrator/services/TaskStateService.mjs';
import AiConfig                          from '../../../../../../ai/mcp/server/memory-core/config.template.mjs';

test('addCollectionData keeps a turn stored without its document without one and sanitizes every other document (#128)', async () => {
    const adds = [];

    await addCollectionData({
        collection: {add: async payload => { adds.push(payload); }},
        data      : {
            ids       : ['t1', 's1', 'x1'],
            embeddings: [[0.1], [0.2], [0.3]],
            metadatas : [{type: 'agent-interaction'}, {type: 'summary'}, {type: 'summary'}],
            documents : [null, 'summary', null]
        },
        writeProgress: () => {},
        log          : () => {}
    });

    expect(adds).toEqual([
        {ids: ['s1', 'x1'], embeddings: [[0.2], [0.3]], metadatas: [{type: 'summary'}, {type: 'summary'}], documents: ['summary', '']},
        {ids: ['t1'],       embeddings: [[0.1]],        metadatas: [{type: 'agent-interaction'}]}
    ]);
});

/**
 * AC4 — the Memory Core defrag-wiring orchestration: full (uncapped) enumeration ->
 * resumable shadow repair, with fail-loud on unrecoverable rows. The seams
 * (auditFn / extractFn / repairCollectionFn) are injected so the orchestration is verified without a
 * live Chroma store.
 */
test.describe('repairMemoryCoreCollectionsViaFullEnumeration (#14020)', () => {
    const embeddingFunction = {name: 'dummy'},
          embedFn           = async docs => docs.map(() => [0.1, 0.2]);

    function makeSeams({coverage, extractResults = {}, repairResults = {}, live = {}}) {
        const calls = {audit: [], extract: [], repair: [], clearState: [], writeState: [], reads: []},
              rows  = coverage.collections.map(row => ({collectionId: row.name, ...row}));

        const client = {
            async getCollection({name}) {
                const {id, ids} = live[name] ?? {id: name, ids: rows.find(row => row.name === name)?.allIds};

                return {
                    id, name,
                    async get({include, offset, limit}) {
                        calls.reads.push({name, include, offset});
                        if (ids instanceof Error) throw ids;
                        return {ids: ids.slice(offset, offset + limit)}
                    }
                }
            }
        };

        const seams = {
            auditFn  : async args => { calls.audit.push(args); return {collections: rows} },
            extractFn: async args => {
                calls.extract.push(args);
                return extractResults[args.collection.name] ?? {unrecoverable: [], counts: {total: args.allIds.length}}
            },
            repairCollectionFn: async args => {
                calls.repair.push(args);
                return repairResults[args.collectionName] || {
                    collectionName: args.collectionName,
                    promotion     : {promoted: args.collectionName},
                    counts        : extractResults[args.collection.name]?.counts || {}
                };
            },
            clearStateFn: async args => { calls.clearState.push(args); },
            writeStateFn: async args => { calls.writeState.push(args); }
        };

        return {calls, run: (collections, overrides) => repairMemoryCoreCollectionsViaFullEnumeration({
            client, collections, snapshotPath: '/snap', persistDir: '/persist', embedFn, embeddingFunction,
            statePath: '/state', log: () => {}, ...seams, ...overrides
        })};
    }

    test('full-enumeration audit feeds resumable repair per collection (happy path)', async () => {
        const coverage = {collections: [
                  {name: 'mc-memory', allIds: ['a', 'b', 'c'], missingVectorIds: ['c']},
                  {name: 'mc-graph',  allIds: ['x'],           missingVectorIds: []}
              ]},
              repairResults = {
                  'mc-memory': {collectionName: 'mc-memory', promotion: {promoted: 'mc-memory'}, counts: {total: 3, intact: 2, reEmbedded: 1, unrecoverable: 0}},
                  'mc-graph' : {collectionName: 'mc-graph',  promotion: {promoted: 'mc-graph'},  counts: {total: 1, intact: 1, reEmbedded: 0, unrecoverable: 0}}
              },
              live = {'mc-memory': {id: 'mc-memory', ids: ['c', 'a', 'b']}},
              {calls, run} = makeSeams({coverage, repairResults, live});

        const {results} = await run(['mc-memory', 'mc-graph']);

        // exactly one enumeration call, uncapped (includeFullIds), over the requested collections
        expect(calls.audit).toHaveLength(1);
        expect(calls.audit[0].includeFullIds).toBe(true);
        expect(calls.audit[0].collectionNames).toEqual(['mc-memory', 'mc-graph']);

        expect(calls.reads).toEqual(['mc-memory', 'mc-graph'].map(name => ({name, include: [], offset: 0})));

        // mutating repair receives the FULL {allIds, missingVectorIds} from the coverage, per collection
        expect(calls.repair.map(c => c.allIds)).toEqual([['a', 'b', 'c'], ['x']]);
        expect(calls.repair.map(c => c.missingVectorIds)).toEqual([['c'], []]);

        // both repaired/promoted through the resumable seam
        expect(calls.repair.map(c => c.collectionName)).toEqual(['mc-memory', 'mc-graph']);
        expect(results).toHaveLength(2);
        expect(results.every(r => r.promotion && !r.aborted)).toBe(true);

        // clean success CLEARS the durable marker (no rerun-poisoning); the aborted marker is never written
        expect(calls.clearState).toEqual([{statePath: '/state'}]);
        expect(calls.writeState).toHaveLength(0);
    });

    test('duplicate collection names select the coverage row matching the live collection id', async () => {
        const coverage = {collections: [
                  {name: 'mc-graph', collectionId: 'stale-id', allIds: ['stale'], missingVectorIds: ['stale']},
                  {name: 'mc-graph', collectionId: 'live-id',  allIds: ['live'],  missingVectorIds: []}
              ]},
              live = {'mc-graph': {id: 'live-id', ids: ['live']}},
              {calls, run} = makeSeams({coverage, live});

        const {results} = await run(['mc-graph']);

        expect(calls.repair).toHaveLength(1);
        expect(calls.repair[0].allIds).toEqual(['live']);
        expect(calls.repair[0].missingVectorIds).toEqual([]);
        expect(results[0].promotion).toEqual({promoted: 'mc-graph'});
    });

    test('duplicate collection names fail before extraction when the live collection id cannot be matched', async () => {
        const coverage = {collections: [
                  {name: 'mc-graph', collectionId: 'stale-id', allIds: ['stale'], missingVectorIds: ['stale']},
                  {name: 'mc-graph', collectionId: 'other-id', allIds: ['other'], missingVectorIds: []}
              ]},
              live = {'mc-graph': {id: 'live-id', ids: ['live']}},
              {calls, run} = makeSeams({coverage, live});

        await expect(run(['mc-graph'])).rejects.toThrow(/none match live collection id 'live-id'/);

        expect(calls.extract).toHaveLength(0);
        expect(calls.repair).toHaveLength(0);
    });

    test('a stale later collection stops the whole repair before extraction or shadow work', async () => {
        const row         = {name: 'mc-graph', collectionId: 'live-id', allIds: ['a', 'b'], missingVectorIds: ['b']},
              resumeState = {phase: 'memory-core-repair-shadow-loading', collectionName: 'mc-graph', shadowName: 'resume'};

        for (const [id, ids, matches, reason] of [
            ['other',   ['a', 'b'],      [row],      /none match live collection id/],
            [null,      ['a', 'b'],      [row],      /live collection id is unavailable/],
            [' ',       ['a', 'b'],      [row],      /live collection id is unavailable/],
            ['live-id', ['a', 'b'],      [row, row], /multiple coverage rows/],
            ['live-id', ['a', 'b', 'c'], [row],      /metadata ids/],
            ['live-id', ['a'],           [row],      /metadata ids/],
            ['live-id', ['a', 'c'],      [row],      /metadata ids/],
            ['live-id', ['a', 'a'],      [row],      /metadata ids/],
            ['live-id', new Error('page failed'), [row], /page failed/],
            ['live-id', ['a', 'b'], [{...row, collectionId: null}], /none match live collection id/],
            ['live-id', ['a', 'b'], [{...row, allIds: 'ab'}], /metadata ids/],
            ['live-id', ['a', 'b'], [{...row, allIds: {}}], /metadata ids/],
            ['live-id', ['a', 'b'], [{...row, allIds: ['a', 'a']}], /metadata ids/]
        ]) {
            for (const mode of [{dryRun: true}, {}, {resumeState}]) {
                const coverage     = {collections: [{name: 'mc-memory', allIds: ['ok'], missingVectorIds: []}, ...matches]},
                      {calls, run} = makeSeams({coverage, live: {'mc-graph': {id, ids}}});

                await expect(run(['mc-memory', 'mc-graph'], mode)).rejects.toThrow(reason);
                expect(calls).toMatchObject({extract: [], repair: [], writeState: [], clearState: []});
            }
        }
    });

    test('fail-loud: unrecoverable rows abort that collection promotion (no silent drop)', async () => {
        const unrecoverable = [{id: 'b', reason: 'document-empty', message: 'document field was empty'}],
              logs          = [];
        const coverage      = {collections: [{name: 'mc-memory', allIds: ['a', 'b'], missingVectorIds: ['b']}]},
              repairResults = {
                  'mc-memory': {collectionName: 'mc-memory', aborted: true, shadowName: 'mc-memory-shadow-resume', loadedCount: 1, sourceCount: 2, unrecoverable, counts: {total: 2, intact: 1, reEmbedded: 0, unrecoverable: 1}}
              },
              {calls, run} = makeSeams({coverage, repairResults});

        const {results} = await run(['mc-memory'], {stateBase: {targetName: 'memory-core'}, log: message => logs.push(message)});

        expect(calls.repair).toHaveLength(1);
        expect(results[0].aborted).toBe(true);
        expect(results[0].unrecoverable).toEqual(unrecoverable);
        expect(results[0].counts.unrecoverable).toBe(1);

        // an aborted repair NEVER clears the marker; it rewrites an explicit aborted marker so the next run
        // blocks as DEFRAG_INCOMPLETE_STATE with an accurate diagnostic
        expect(calls.clearState).toHaveLength(0);
        expect(calls.writeState).toHaveLength(1);
        expect(calls.writeState[0].statePath).toBe('/state');
        expect(calls.writeState[0].state.phase).toBe('memory-core-repair-aborted');
        expect(calls.writeState[0].state.targetName).toBe('memory-core');
        expect(calls.writeState[0].state.shadowName).toBe('mc-memory-shadow-resume');
        expect(calls.writeState[0].state.loadedCount).toBe(1);
        expect(calls.writeState[0].state.unrecoverablePreview).toEqual(unrecoverable);
        expect(calls.writeState[0].state.aborted).toEqual(['mc-memory']);
        expect(logs.some(message => message.includes('Reasons: b (document-empty: document field was empty)'))).toBe(true);
    });

    test('partial-promoted repair keeps recovered rows durable while retaining parked source', async () => {
        const coverage = {collections: [
                  {name: 'mc-memory', allIds: ['a', 'b'], missingVectorIds: ['b']},
                  {name: 'mc-graph',  allIds: ['g'],      missingVectorIds: []}
              ]},
              repairResults = {
                  'mc-memory': {
                      collectionName : 'mc-memory',
                      partialPromoted: true,
                      promotion      : {parkingName: 'mc-memory-parking', parkingDeleted: false},
                      shadowName     : 'mc-memory-shadow-resume',
                      loadedCount    : 1,
                      recoveredCount : 1,
                      sourceCount    : 2,
                      unrecoverable  : ['b'],
                      counts         : {total: 2, intact: 1, reEmbedded: 0, unrecoverable: 1}
                  },
                  'mc-graph': {
                      collectionName: 'mc-graph',
                      promotion     : {promoted: 'mc-graph'},
                      counts        : {total: 1, intact: 1, reEmbedded: 0, unrecoverable: 0}
                  }
              },
              {calls, run} = makeSeams({coverage, repairResults});

        const {results} = await run(['mc-memory', 'mc-graph'], {stateBase: {targetName: 'memory-core'}});

        expect(calls.repair.map(call => call.collectionName)).toEqual(['mc-memory', 'mc-graph']);
        expect(results[0].partialPromoted).toBe(true);
        expect(results[1].promotion).toEqual({promoted: 'mc-graph'});
        expect(calls.clearState).toHaveLength(0);
        expect(calls.writeState).toHaveLength(1);
        expect(calls.writeState[0].state.phase).toBe('memory-core-repair-partial-promoted');
        expect(calls.writeState[0].state.parkingName).toBe('mc-memory-parking');
        expect(calls.writeState[0].state.unrecoverable).toEqual(['b']);
        expect(calls.writeState[0].state.unrecoverableByCollection).toEqual({'mc-memory': ['b']});
        expect(calls.writeState[0].state.partialPromoted).toEqual(['mc-memory']);
        expect(calls.writeState[0].state.promoted).toEqual(['mc-memory', 'mc-graph']);
        expect(anyRepairNonClean(results)).toBe(true);
    });

    test('resume state skips earlier collections and resumes the matching collection repair', async () => {
        const coverage = {collections: [
                  {name: 'mc-memory',   allIds: ['old'], missingVectorIds: []},
                  {name: 'mc-sessions', allIds: ['a'],   missingVectorIds: ['a']}
              ]},
              repairResults = {
                  'mc-sessions': {collectionName: 'mc-sessions', promotion: {promoted: 'mc-sessions'}, counts: {total: 1, intact: 0, reEmbedded: 1, unrecoverable: 0}}
              },
              resumeState = {
                  phase         : 'memory-core-repair-shadow-loading',
                  collectionName: 'mc-sessions',
                  shadowName    : 'mc-sessions-shadow-resume'
              },
              {calls, run} = makeSeams({coverage, repairResults});

        const {results} = await run(['mc-memory', 'mc-sessions'], {resumeState});

        expect(calls.reads.map(read => read.name)).toEqual(['mc-sessions']);
        expect(calls.repair.map(call => call.collectionName)).toEqual(['mc-sessions']);
        expect(calls.repair[0].resumeState).toBe(resumeState);
        expect(results).toHaveLength(1);
        expect(results[0].promotion).toEqual({promoted: 'mc-sessions'});
        expect(calls.clearState).toEqual([{statePath: '/state'}]);
    });

    test('malformed resumable state fails closed instead of starting from zero', async () => {
        const coverage = {collections: [
                  {name: 'mc-memory', allIds: ['a'], missingVectorIds: ['a']}
              ]},
              {run} = makeSeams({coverage});

        await expect(run(['mc-memory'], {
            resumeState: {phase: 'memory-core-repair-shadow-loading'}
        })).rejects.toThrow(/missing collectionName or shadowName/);
    });

    test('dry-run reports clean extraction without promotion or state-marker writes', async () => {
        const coverage       = {collections: [{name: 'mc-memory', allIds: ['a', 'b'], missingVectorIds: ['b']}]},
              extractResults = {
                  'mc-memory': {data: {ids: ['a', 'b'], embeddings: [[1], [2]], documents: ['', 'doc'], metadatas: [{}, {}]}, unrecoverable: [], counts: {total: 2, intact: 1, reEmbedded: 1, unrecoverable: 0}}
              },
              {calls, run} = makeSeams({coverage, extractResults});

        const {results} = await run(['mc-memory'], {dryRun: true});

        expect(calls.audit[0].includeFullIds).toBe(true);
        expect(calls.extract).toHaveLength(1);
        expect(calls.repair).toHaveLength(0);
        expect(calls.clearState).toHaveLength(0);
        expect(calls.writeState).toHaveLength(0);
        expect(results).toEqual([{
            collectionName: 'mc-memory',
            dryRun        : true,
            counts        : {total: 2, intact: 1, reEmbedded: 1, unrecoverable: 0}
        }]);
    });

    test('dry-run reports unrecoverable rows without writing an aborted state marker', async () => {
        const unrecoverable = [{id: 'b', reason: 'metadata-row-missing', message: 'id was absent from the Chroma documents/metadatas read'}],
              logs          = [];
        const coverage       = {collections: [{name: 'mc-memory', allIds: ['a', 'b'], missingVectorIds: ['b']}]},
              extractResults = {
                  'mc-memory': {data: {ids: ['a'], embeddings: [[1]], documents: [''], metadatas: [{}]}, unrecoverable, counts: {total: 2, intact: 1, reEmbedded: 0, unrecoverable: 1}}
              },
              {calls, run} = makeSeams({coverage, extractResults});

        const {results} = await run(['mc-memory'], {dryRun: true, log: message => logs.push(message)});

        expect(calls.repair).toHaveLength(0);
        expect(calls.clearState).toHaveLength(0);
        expect(calls.writeState).toHaveLength(0);
        expect(results[0]).toMatchObject({
            collectionName: 'mc-memory',
            dryRun        : true,
            aborted       : true,
            unrecoverable,
            counts        : {total: 2, intact: 1, reEmbedded: 0, unrecoverable: 1}
        });
        expect(logs.some(message => message.includes(
            'Reasons: b (metadata-row-missing: id was absent from the Chroma documents/metadatas read)'
        ))).toBe(true);
        expect(anyRepairNonClean(results)).toBe(true);
    });

    test('throws when the enumeration returns no coverage row for a requested collection', async () => {
        const {run} = makeSeams({coverage: {collections: []}});

        await expect(run(['mc-memory'])).rejects.toThrow(/no coverage row for 'mc-memory'/);
    });

    test('omitting statePath skips all state-marker ops (no marker lifecycle without a path)', async () => {
        const coverage     = {collections: [{name: 'mc-memory', allIds: ['a'], missingVectorIds: []}]},
              {calls, run} = makeSeams({coverage});

        await run(['mc-memory'], {statePath: undefined});

        expect(calls.clearState).toHaveLength(0);
        expect(calls.writeState).toHaveLength(0);
    });
});

test.describe('repairMemoryCoreCollectionViaResumableShadow (#14020)', () => {
    const embedFn = async docs => docs.map(() => [0.1, 0.2]);

    function fixture({saved = [], allIds = ['a', 'b'], missingVectorIds = ['b'], resume = true} = {}) {
        const name       = 'mc-memory', shadowName = 'mc-memory-shadow-resume',
              states     = [], promotions = [], added = [], created = [], reads = [], effects = [],
              rows       = new Map(allIds.map(id => [id, {document: `doc-${id}`, metadata: {n: 1}, embedding: [1]}])),
              staged     = new Map(saved.map(id => [id, structuredClone(rows.get(id))])),
              collection = (source, id) => ({
                  id, name: id,
                  count: async () => source.size,
                  async get({ids, include, limit, offset = 0}) {
                      if (!ids) return {ids: [...source.keys()].slice(offset, offset + limit)};
                      reads.push({id, ids, include});
                      const keys = ids.filter(k => source.has(k));
                      if (source === staged) keys.reverse();
                      if (source === rows && include.includes('embeddings') && ids.some(k => missingVectorIds.includes(k))) {
                          throw new Error('Tried to read a missing source vector');
                      }
                      const result = {ids: keys};
                      for (const field of include) result[field] = keys.map(k => source.get(k)[field.slice(0, -1)]);
                      return result
                  },
                  async add(data) {
                      added.push(...data.ids);
                      data.ids.forEach((key, i) => staged.set(key, {
                          document: data.documents?.[i] ?? null, metadata: data.metadatas[i], embedding: data.embeddings[i]
                      }));
                  }
              }),
              live = collection(rows, name), shadow = collection(staged, shadowName),
              client = {
                  getCollection   : async ({name: key}) => key === name ? live : shadow,
                  createCollection: async ({name: key}) => { created.push(key); return shadow }
              },
              options = {
                  client, collectionName: name, collection: live, allIds, missingVectorIds,
                  statePath      : '/state', stateBase: {targetName: 'memory-core'}, embeddingFunction: {name: 'dummy'},
                  timestamp      : 123, uuidFactory: () => 'uuid-1', log: () => {},
                  embedFn        : async docs => { effects.push('provider'); return embedFn(docs) },
                  resumeState    : resume ? {phase: 'memory-core-repair-shadow-loading', collectionName: name, shadowName} : null,
                  writeStateFn   : async ({state}) => states.push(state),
                  promoteLoadedFn: async args => {
                      promotions.push(args);
                      return {shadowName: args.shadowName, parkingName: 'mc-memory-parking', parkingDeleted: args.deleteParking !== false}
                  }
              };
        return {
            live, rows, staged, shadow, states, promotions, reads, added, created, effects,
            run : overrides => repairMemoryCoreCollectionViaResumableShadow({...options, ...overrides}),
            full: dryRun => repairMemoryCoreCollectionsViaFullEnumeration({
                ...options, dryRun, collections: [name],
                clearStateFn      : async () => effects.push('clear'),
                auditFn           : async () => ({collections: [{name, collectionId: name, allIds, missingVectorIds}]}),
                repairCollectionFn: args => repairMemoryCoreCollectionViaResumableShadow({...args, promoteLoadedFn: options.promoteLoadedFn})
            })
        }
    }

    test('streams recovered batches into a shadow collection and checkpoints loaded count', async () => {
        const f = fixture({resume: false}), result = await f.run({extractFn: args => {
            expect(args.collectData).toBe(false);
            expect(args.skipIds).toEqual([]);
            return extractMemoryCoreCollectionData(args)
        }});
        expect(f.created).toEqual(['mc-memory-shadow-123-uuid-1']);
        expect(f.added).toEqual(['a', 'b']);
        expect(f.states.filter(s => s.phase === 'memory-core-repair-shadow-loading').map(s => s.loadedCount)).toEqual([0, 1, 2]);
        expect(f.promotions.map(p => p.sourceIds)).toEqual([['a', 'b']]);
        expect(result.promotion).toMatchObject({shadowName: f.created[0], parkingDeleted: true});
    });

    test('resumes across reordered batches without reading missing vectors or repeating provider work', async () => {
        const saved = Array.from({length: 1001}, (_, i) => 'row-' + i),
              f     = fixture({saved, allIds: [...saved, 'last'], missingVectorIds: [saved[0]]});
        const fields = {type: 'agent-interaction', prompt: 'p', thought: 't', response: 'r'};
        Object.assign(f.rows.get(saved[0]), {document: null, metadata: fields});
        Object.assign(f.staged.get(saved[0]), {document: null, metadata: {...fields}, embedding: [2]});
        f.rows.get(saved[1]).metadata = {x: 1, y: 2};
        f.staged.get(saved[1]).metadata = {y: 2, x: 1};
        // Real cosine-store round trip. Exact numeric equality would reject this intact copy.
        f.rows.get(saved[2]).embedding   = [1, 0.0014000001, 1.2];
        f.staged.get(saved[2]).embedding = [1, 0.0014000002, 1.2];
        const dry = await f.full(true);
        expect(dry.results[0].counts).toMatchObject({resumedExisting: saved.length, intact: 1});
        expect(f).toMatchObject({states: [], effects: [], added: []});
        const {counts} = await f.run();
        expect(counts).toMatchObject({resumedExisting: saved.length, intact: 1});
        expect(f.created).toEqual([]);
        expect(f.added).toEqual(['last']);
        expect(f.effects).toEqual([]);
        expect(Math.max(...f.reads.map(r => r.ids.length))).toBeLessThan(1000);
        expect(f.states.filter(s => s.phase === 'memory-core-repair-shadow-loading').map(s => s.loadedCount)).toEqual([1001, 1002]);
    });

    test('both dry run and repair refuse stale shadow rows without touching the marker or collections', async () => {
        for (const change of [
            f => f.rows.get('a').document = 'edited',
            f => f.rows.get('a').metadata.n++,
            f => f.rows.get('a').embedding = [1.000001],
            f => f.rows.get('a').embedding = [1, 0],
            f => { f.rows.get('a').embedding = [0]; f.staged.get('a').embedding = [1e-12] },
            f => f.rows.get('b').metadata.response = 'later',
            f => f.staged.get('b').embedding = [],
            f => f.staged.get('b').embedding = [NaN],
            f => f.shadow.id = f.live.id,
            f => f.shadow.id = null,
            f => f.shadow.count = async () => 3,
            f => f.staged.get('b').document = 'reconstructed',
            f => f.staged.set('extra', f.staged.get('a')),
            f => f.shadow.get = async () => ({ids: ['a', 'a']}),
            f => f.shadow.get = async ({ids}) => ids ? {ids} : {ids: ['a', 'b']},
            f => f.shadow.get = async ({ids}) => ids ? {ids: []} : {ids: ['a', 'b']},
            f => f.shadow.get = async ({ids}) => { if (ids) throw Error('read failed'); return {ids: ['a', 'b']} }
        ]) {
            for (const dryRun of [true, false]) {
                const f        = fixture({saved: ['a', 'b'], allIds: ['a', 'b', 'c'], missingVectorIds: ['b', 'c']}),
                      metadata = {type: 'session-init', prompt: 'p', thought: 't', response: 'before'};
                for (const rows of [f.rows, f.staged]) Object.assign(rows.get('b'), {document: null, metadata: {...metadata}});
                change(f);
                await expect(f.full(dryRun)).rejects.toThrow(/shadow|read failed/i);
                expect(f).toMatchObject({states: [], promotions: [], created: [], effects: [], added: []});
            }
        }
    });

    test('partially promotes recovered shadow rows and retains parked source on unrecoverable rows', async () => {
        const f = fixture({resume: false});
        f.rows.get('b').document = '';
        const result = await f.run();
        expect(f.promotions).toMatchObject([{sourceIds: ['a'], deleteParking: false}]);
        expect(result).toMatchObject({partialPromoted: true, recoveredCount: 1, promotion: {parkingDeleted: false}});
        expect(f.states.some(s => s.phase === 'memory-core-repair-aborted')).toBe(false);
        expect(f.states.find(s => s.partial)).toMatchObject({
            phase: 'memory-core-repair-shadow-loaded', recoveredCount: 1, unrecoverableCount: 1, unrecoverable: [{id: 'b'}]
        });
    });

    test('listCollectionIds handles valid terminal pages and rejects malformed pages after a full page', async () => {
        const makePaged = pages => {
            let calls = 0;
            return {get calls() { return calls }, async get({offset}) { calls++; return pages[offset] }}
        };

        expect(await listCollectionIds({collection: makePaged({0: {ids: []}}), batchSize: 2})).toEqual([]);
        expect(await listCollectionIds({collection: makePaged({0: {ids: ['a', 'b']}, 2: {ids: []}}), batchSize: 2})).toEqual(['a', 'b']);

        const shortFinal = makePaged({0: {ids: ['a', 'b']}, 2: {ids: ['c']}});
        expect(await listCollectionIds({collection: shortFinal, batchSize: 2})).toEqual(['a', 'b', 'c']);
        expect(shortFinal.calls).toBe(2);

        for (const badPage of [{ids: null}, {}, null]) {
            await expect(listCollectionIds({collection: makePaged({0: {ids: ['a', 'b']}, 2: badPage}), batchSize: 2})).rejects.toThrow(TypeError);
        }
    });

    test('malformed id page after a full page stops extraction before any promotion', async () => {
        const fullPage = Array.from({length: 2000}, (_, index) => `id-${index}`);
        for (const badPage of [{ids: null}, {}]) {
            const f = fixture({allIds: fullPage});
            f.shadow.get = async ({offset}) => offset === 0 ? {ids: fullPage} : badPage;
            await expect(f.run()).rejects.toThrow(TypeError);
            expect(f).toMatchObject({states: [], promotions: [], added: [], reads: [], effects: []});
        }
    });
});

test.describe('runDefragChromaDBCli (#14020)', () => {
    test('the CLI reserves JSON for explicit requests and retains target validation', () => {
        const command = args => createDefragCommand().exitOverride()
            .configureOutput({writeOut() {}, writeErr() {}})
            .parse(args, {from: 'user'}).opts();

        expect(command(['--target', 'knowledge-base'])).toEqual({target: 'knowledge-base'});
        expect(command(['-t', 'memory-core', '--allow-memory-core', '--dry-run'])).toEqual({
            target: 'memory-core', allowMemoryCore: true, dryRun: true
        });
        expect(() => command(['--target', 'knowledge-base', '--unknown'])).toThrow(/unknown option/);
        expect(() => command(['--target'])).toThrow(/argument missing/);
        expect(() => command(['--json'])).toThrow(/required option/);
        expect(createDefragCommand().helpInformation()).toContain('--json');
    });

    test('a supervised defrag records a held lease as skipped and preserves both clocks on disk', async () => {
        const dataDir         = await mkdtemp(path.join(os.tmpdir(), 'neo-defrag-child-')),
              stateFile       = path.join(dataDir, 'state.json'),
              {chromaDefrag}  = buildTaskDefinitions(),
              taskDefinitions = {chromaDefrag},
              options         = {stateFile, taskDefinitions, writeLogFn: () => {}},
              ledger          = Neo.create(TaskStateService, options),
              events          = [],
              supervisor      = Neo.create(ProcessSupervisorService, {
                  dataDir, taskDefinitions, taskStateService: ledger,
                  healthService: {recordTaskOutcome: (name, status, details) => events.push({status, details})},
                  spawnFn      : () => child,
                  writeLog     : () => {}
              });
        let child;

        try {
            ledger.configure(options);
            const invalid = ['', 'not-json', 'x'.repeat(65537), '{}', '[]', '0', '{"deferred":true}', '{"status":"failed"}'];

            for (const mode of ['held', 'completed', 'held', 'failed', ...invalid]) {
                ledger.markFailed('chromaDefrag', 1);
                const before = ledger.readState().chromaDefrag,
                      stdout = [];

                let runs = 0;
                child = Object.assign(new EventEmitter(), {stdout: new EventEmitter()});
                expect(supervisor.runTask('chromaDefrag', 'chroma-recycle-defrag')).toBe(true);

                const code = await runDefragChromaDBCli({
                    argv     : [chromaDefrag.command, ...chromaDefrag.args],
                    runDefrag: async () => {
                        runs++;
                        if (mode === 'failed') throw new Error('test failure');
                    },
                    withLease: async task => mode === 'held'
                        ? {status: 'held', lease: {owner: 'backup'}}
                        : {status: 'completed', result: await task()},
                    output: {log: line => stdout.push(line), error: () => {}},
                    exit  : value => value
                });
                expect(runs).toBe(mode === 'held' ? 0 : 1);
                expect(code).toBe(mode === 'failed' ? 1 : 0);

                if (mode === 'completed') expect(stdout).toEqual(['{"status":"completed"}']);
                if (mode === 'held') expect(stdout).toEqual(['{"deferred":true,"reason":"heavy-maintenance-lease-held"}']);

                const raw = invalid.includes(mode) ? mode : stdout.join('\n');
                child.stdout.emit('data', raw);
                child.emit('close', code);
                const saved = JSON.parse(await readFile(stateFile, 'utf8')).chromaDefrag;

                if (mode === 'completed') {
                    expect(saved.lastSuccessAt).toBeTruthy();
                    expect(saved.lastCompletion).toEqual({status: 'completed'});
                    expect(saved.failureStreakStartedAt).toBeNull();
                    expect(events.at(-1).status).toBe('completed');
                } else {
                    expect(saved.lastSuccessAt).toBe(before.lastSuccessAt);
                    expect(saved.failureStreakStartedAt).toBe(before.failureStreakStartedAt);
                    expect(saved.lastExitCode).toBe(mode === 'failed' ? 1 : null);
                }
                if (mode === 'held') {
                    expect(events.at(-1)).toMatchObject({status: 'skipped', details: {reasonCode: 'heavy-maintenance-lease-held'}});
                }
            }
        } finally {
            supervisor.destroy();
            ledger.destroy();
            await rm(dataDir, {recursive: true, force: true});
        }
    });

    test('runs standalone defrag inside the shared heavy-maintenance lease', async () => {
        const calls = {
            lease: [],
            run  : 0,
            exit : []
        };

        await runDefragChromaDBCli({
            runDefrag: async () => {
                calls.run++;
            },
            withLease: async (task, options) => {
                calls.lease.push(options);
                await task();
                return {status: 'acquired', result: undefined};
            },
            output: {
                log  : () => {},
                error: () => {}
            },
            exit: code => calls.exit.push(code)
        });

        expect(calls.run).toBe(1);
        expect(calls.lease).toEqual([{
            leasePath   : path.join(AiConfig.orchestrator.dataDir, 'heavy-maintenance-lease.json'),
            owner       : 'defrag',
            reason      : 'manual-cli',
            staleAfterMs: AiConfig.orchestrator.heavyMaintenanceLease.staleAfterMs,
            metadata    : {script: 'ai/scripts/maintenance/defragChromaDB.mjs'}
        }]);
        expect(calls.exit).toEqual([0]);
    });

    test('a contended lease can defer before the owner is readable', async () => {
        const logs = [];
        const code = await runDefragChromaDBCli({
            withLease: async () => ({status: 'held', guardContended: true, lease: null}),
            runDefrag: async () => { throw new Error('unexpected defrag'); },
            output   : {log: line => logs.push(line)},
            exit     : result => result
        });

        expect(code).toBe(0);
        expect(logs[0]).toContain('Deferred: heavy-maintenance lease unavailable');
    });

    test('defers without running defrag when another heavy task holds the lease', async () => {
        const logs  = [];
        const calls = {
            run : 0,
            exit: []
        };

        await runDefragChromaDBCli({
            runDefrag: async () => {
                calls.run++;
            },
            withLease: async () => ({
                status: 'held',
                lease : {
                    owner     : 'sandman',
                    reason    : 'manual-cli',
                    pid       : 123,
                    acquiredAt: '2026-06-25T21:00:00.000Z'
                }
            }),
            output: {
                log  : message => logs.push(message),
                error: () => {}
            },
            exit: code => calls.exit.push(code)
        });

        expect(calls.run).toBe(0);
        expect(calls.exit).toEqual([0]);
        expect(logs.some(message => message.includes("Deferred: heavy-maintenance lease held by 'sandman'"))).toBe(true);
    });
});

test.describe('assertDefragTargetSupported — Memory Core opt-in gate (#14020)', () => {
    test('fails closed for memory-core by default (no opt-in)', () => {
        expect(() => assertDefragTargetSupported({targetName: 'memory-core'})).toThrow(/Memory Core defrag is disabled/);
    });

    test('allows memory-core only with the explicit allowMemoryCore opt-in', () => {
        expect(() => assertDefragTargetSupported({targetName: 'memory-core', allowMemoryCore: true})).not.toThrow();
    });

    test('knowledge-base is always allowed', () => {
        expect(() => assertDefragTargetSupported({targetName: 'knowledge-base'})).not.toThrow();
    });
});

test.describe('promoteLoadedShadowCollection — retained-parking lifecycle (#14068)', () => {
    const embeddingFunction = {name: 'dummy'};

    // Minimal Chroma double: getCollection returns the live collection until the shadow is promoted
    // onto the canonical name, then returns the promoted shadow. Records deletes + state-marker phases
    // so a test can assert the retained-vs-deleted parking behavior of the partial-promotion path.
    function makePromoteHarness({sourceIds = ['a', 'b']} = {}) {
        const states = [], deletedCollections = [];

        function makeCollection(name) {
            return {
                name,
                async count()                   { return sourceIds.length },
                async get({ids = []} = {})      { return {ids} },
                async modify({name: newName})   { this.name = newName }
            }
        }

        const live   = makeCollection('mc-memory'),
              shadow = makeCollection('mc-memory-shadow'),
              client = {
                  async getCollection({name}) {
                      if (name === 'mc-memory') {
                          return shadow.name === 'mc-memory' ? shadow : live
                      }
                      throw new Error(`unexpected getCollection(${name})`)
                  },
                  async deleteCollection({name}) { deletedCollections.push(name) }
              };

        return {
            client, deletedCollections, live, shadow, sourceIds, states,
            promote: (overrides = {}) => promoteLoadedShadowCollection({
                client,
                collectionName  : 'mc-memory',
                shadowCollection: shadow,
                shadowName      : 'mc-memory-shadow',
                sourceIds,
                embeddingFunction,
                statePath       : '/state',
                timestamp       : 123,
                uuidFactory     : () => 'uuid-1',
                writeStateFn    : async ({state}) => { states.push(state) },
                ...overrides
            })
        }
    }

    test('rolls back parked live collection on shadow promotion failure while preserving resumable shadow', async () => {
        const harness = makePromoteHarness();

        harness.shadow.modify = async () => { throw new Error('forced shadow promotion failure') };

        await expect(harness.promote({warn: () => {}})).rejects.toThrow('forced shadow promotion failure');

        expect(harness.live.name).toBe('mc-memory');
        expect(harness.shadow.name).toBe('mc-memory-shadow');
        expect(harness.deletedCollections).toEqual([]);
        expect(harness.states.map(state => state.phase)).toEqual([
            'memory-core-repair-shadow-loaded',
            'live-parked',
            'live-rollback-complete'
        ]);
    });

    test('validateLoadedCollection enforces array data.ids, zero-count [], count match, and sample readability', async () => {
        const zeroCol = {async count() { return 0 }, async get() { return {ids: []} }};

        await expect(validateLoadedCollection({collection: zeroCol, data: {ids: []}, collectionName: 'mc-memory'})).resolves.toEqual({count: 0});
        for (const badData of [{}, {ids: null}]) {
            await expect(validateLoadedCollection({collection: zeroCol, data: badData, collectionName: 'mc-memory'})).rejects.toThrow(TypeError);
        }

        await expect(validateLoadedCollection({
            collection: {async count() { return 2 }, async get({ids}) { return {ids} }}, data: {ids: ['a', 'b']}, collectionName: 'mc-memory'
        })).resolves.toEqual({count: 2});
        await expect(validateLoadedCollection({
            collection: {async count() { return 1 }, async get() { return {ids: ['a']} }}, data: {ids: ['a', 'b']}, collectionName: 'mc-memory'
        })).rejects.toThrow("Collection 'mc-memory' validation failed: expected 2 rows, found 1.");
        await expect(validateLoadedCollection({
            collection: {async count() { return 2 }, async get() { return {ids: []} }}, data: {ids: ['a', 'b']}, collectionName: 'mc-memory'
        })).rejects.toThrow("Collection 'mc-memory' validation failed: sample id 'a' was not readable.");
    });

    test('deleteParking:false retains the parked source and records parking-retained', async () => {
        const harness = makePromoteHarness(),
              result  = await harness.promote({deleteParking: false});

        expect(harness.deletedCollections).toEqual([]);
        expect(result.parkingDeleted).toBe(false);
        expect(harness.states.some(state => state.phase === 'parking-retained')).toBe(true);
        expect(harness.states.some(state => state.phase === 'parking-deleted')).toBe(false);
        expect(harness.states.find(state => state.phase === 'parking-retained').parkingName).toMatch(/^mc-memory-parking-/);
    });

    test('deleteParking:true (default) deletes the parked source and records parking-deleted', async () => {
        const harness = makePromoteHarness(),
              result  = await harness.promote();

        expect(harness.deletedCollections).toHaveLength(1);
        expect(harness.deletedCollections[0]).toMatch(/^mc-memory-parking-/);
        expect(result.parkingDeleted).toBe(true);
        expect(harness.states.some(state => state.phase === 'parking-deleted')).toBe(true);
        expect(harness.states.some(state => state.phase === 'parking-retained')).toBe(false);
    });
});

test.describe('unrecoverable reason previews (#14023)', () => {
    test('keeps structured state previews and formats bounded operator logs', () => {
        const entries = [
            {id: 'a', reason: 'document-empty', message: 'document field was empty'},
            {id: 'b', reason: 'embedding-provider-error', message: 'context overflow'},
            'legacy-id'
        ];

        expect(createUnrecoverablePreview(entries, 2)).toEqual([
            {id: 'a', reason: 'document-empty', message: 'document field was empty'},
            {id: 'b', reason: 'embedding-provider-error', message: 'context overflow'}
        ]);
        expect(formatUnrecoverablePreview(entries, {limit: 2}))
            .toBe('a (document-empty: document field was empty); b (embedding-provider-error: context overflow); +1 more');
        expect(formatUnrecoverablePreview(['legacy-id'])).toBe('legacy-id (unknown)');
    });
});

test.describe('anyRepairNonClean — operator fail-loud predicate (#14062)', () => {
    test('true when any collection partial-promoted', () => {
        expect(anyRepairNonClean([
            {collectionName: 'mc-memory', partialPromoted: true, promotion: {}, unrecoverable: ['x']},
            {collectionName: 'mc-graph',  promotion: {}}
        ])).toBe(true);
    });

    test('true when any collection aborted', () => {
        expect(anyRepairNonClean([
            {collectionName: 'mc-memory', aborted: true, unrecoverable: ['x']}
        ])).toBe(true);
    });

    test('false when every collection promoted cleanly', () => {
        expect(anyRepairNonClean([
            {collectionName: 'mc-memory', promotion: {}},
            {collectionName: 'mc-graph',  promotion: {}}
        ])).toBe(false);
    });
});

test.describe('formatMemoryCoreRepairProgress — timestamped operator progress (#14017)', () => {
    const now            = '2026-06-25T18:45:00.000Z',
          collectionName = 'neo-agent-memory';

    test('timestamps representative repair phases while preserving progress details', () => {
        expect(formatMemoryCoreRepairProgress({
            collectionName,
            now,
            event: {
                phase : 'start',
                total : 22545,
                counts: {intact: 0, reEmbedded: 0, unrecoverable: 0}
            }
        })).toBe(`   [${now}] ⏳ 'neo-agent-memory': extraction starting (total=22545, intact=0, reEmbedded=0, unrecoverable=0)`);

        expect(formatMemoryCoreRepairProgress({
            collectionName,
            now,
            event: {
                phase    : 'intact-extract',
                percent  : 40,
                processed: 4000,
                total    : 8583,
                counts   : {intact: 4000}
            }
        })).toBe(`   [${now}] ⏳ 'neo-agent-memory': intact-vector extraction 40% (4000/8583; intact=4000)`);

        expect(formatMemoryCoreRepairProgress({
            collectionName,
            now,
            event: {
                phase    : 'missing-reembed',
                percent  : 30,
                processed: 5000,
                total    : 13962,
                counts   : {reEmbedded: 5000, unrecoverable: 0}
            }
        })).toBe(`   [${now}] ⏳ 'neo-agent-memory': missing-vector re-embed 30% (5000/13962; reEmbedded=5000, unrecoverable=0)`);

        expect(formatMemoryCoreRepairProgress({
            collectionName,
            now,
            event: {
                phase : 'complete',
                counts: {total: 22545, intact: 8583, reEmbedded: 13962, unrecoverable: 0}
            }
        })).toBe(`   [${now}] ✅ 'neo-agent-memory': extraction complete; counts {"total":22545,"intact":8583,"reEmbedded":13962,"unrecoverable":0}`);
    });

    test('timestamps fallback progress phases', () => {
        expect(formatMemoryCoreRepairProgress({
            collectionName,
            now,
            event: {
                phase    : 'unexpected-phase',
                percent  : 75,
                processed: 3,
                total    : 4
            }
        })).toBe(`   [${now}] ⏳ 'neo-agent-memory': unexpected-phase 75% (3/4)`);
    });
});

test.describe('applyAutonomousSettlement — a settled clean exit clears the non-clean marker', () => {
    const partial = (collectionName, residue, sourceCount, parkingName) => ({
        collectionName, partialPromoted: true, aborted: false, unrecoverable: residue, sourceCount,
        promotion: {parkingName}
    });

    test('all-bounded-terminal → settles, audits WITH the parking context, writes accepted-loss state, clears the marker', async () => {
        const audits = [], acceptedLossStates = [], cleared = [];

        const result = await applyAutonomousSettlement({
            results                 : [partial('mc-graph', [{id: 'a', reason: 'document-absent'}], 10000, 'mc-graph-parking-1')],
            statePath               : '/state/marker.json',
            auditDir                : '/state',
            appendFn                : async (entry, opts) => { audits.push({entry, opts}); },
            writeAcceptedLossStateFn: async (state, opts) => { acceptedLossStates.push({state, opts}); },
            clearFn                 : async opts => { cleared.push(opts); },
            now                     : () => '2026-06-27T13:31:00.000Z'
        });

        expect(result.settled).toBe(true);
        expect(cleared).toEqual([{statePath: '/state/marker.json'}]);
        expect(audits).toHaveLength(1);
        expect(audits[0].entry).toMatchObject({
            type           : 'auto-accepted-loss',
            collectionName : 'mc-graph',
            parkingName    : 'mc-graph-parking-1',
            strategyVersion: AiConfig.memoryRepair.strategyVersion
        });
        expect(audits[0].opts).toEqual({dir: '/state'});
        expect(acceptedLossStates).toHaveLength(1);
        expect(acceptedLossStates[0].opts).toEqual({dir: '/state'});
        expect(acceptedLossStates[0].state).toMatchObject({
            type           : 'auto-accepted-loss-state',
            phase          : 'memory-core-repair-recovered-with-accepted-loss',
            settledAt      : '2026-06-27T13:31:00.000Z',
            auditPath      : '/state/auto-accepted-loss.jsonl',
            defragStatePath: '/state/marker.json',
            collectionCount: 1,
            collections    : [{
                collectionName: 'mc-graph',
                parkingName   : 'mc-graph-parking-1',
                fingerprint   : audits[0].entry.fingerprint,
                acceptedIds   : ['a']
            }]
        });
    });

    test('any heal-path (transient) collection → NOT settled, no audit, marker left intact', async () => {
        const audits = [], cleared = [];

        const result = await applyAutonomousSettlement({
            results: [
                partial('mc-graph',  [{id: 'a', reason: 'document-absent'}],  10000, 'p1'),
                partial('mc-memory', [{id: 'b', reason: 'provider-timeout'}], 10000, 'p2')
            ],
            statePath: '/state/marker.json',
            auditDir : '/state',
            appendFn : async entry => { audits.push(entry); },
            clearFn  : async opts => { cleared.push(opts); }
        });

        expect(result.settled).toBe(false);
        expect(audits).toHaveLength(0);
        expect(cleared).toHaveLength(0);
    });

    test('the next maintenance pass is NOT blocked after a settled run (real marker lifecycle)', async () => {
        const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'neo-defrag-settle-'));

        try {
            const statePath = path.join(tmpDir, 'defrag-state.json');

            // the repair wrote a non-clean marker; it WOULD block the next run (anchor the defect)
            await writeDefragState({statePath, state: {phase: 'memory-core-repair-partial-promoted', targetName: 'memory-core'}});
            await expect(assertNoIncompleteDefragState({statePath, allowedPhases: []})).rejects.toThrow(/Incomplete Chroma defrag state/);

            // a settled autonomous run (real clearDefragState + real audit append into tmpDir)
            const result = await applyAutonomousSettlement({
                results : [partial('mc-graph', [{id: 'a', reason: 'document-absent'}], 10000, 'parking-1')],
                statePath,
                auditDir: tmpDir,
                now     : () => '2026-06-27T13:31:00.000Z'
            });
            expect(result.settled).toBe(true);

            // the next run is now unblocked — the marker is resolved
            await expect(assertNoIncompleteDefragState({statePath, allowedPhases: []})).resolves.toBeUndefined();
            const acceptedLossState = JSON.parse(await readFile(path.join(tmpDir, 'auto-accepted-loss-state.json'), 'utf8'));
            expect(acceptedLossState.phase).toBe('memory-core-repair-recovered-with-accepted-loss');
            expect(acceptedLossState.collections[0].parkingName).toBe('parking-1');
        } finally {
            await rm(tmpDir, {recursive: true, force: true});
        }
    });
});
