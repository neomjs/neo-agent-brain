import {test, expect}                                                                from '@playwright/test';
import Neo                                                                           from 'neo.mjs/src/Neo.mjs';
import * as core                                                                     from 'neo.mjs/src/core/_export.mjs';
import {
    createLiveDimensionConsistencyGatherer,
    createLiveDimensionConsistencyOutcomeGatherer,
    gatherDimensionConsistencyDiagnosis,
    gatherDimensionConsistencyOutcome
} from '../../../../../../../ai/daemons/orchestrator/services/dimensionConsistencyGatherer.mjs';

// The live-Chroma audit+scheduling half of the dimension-consistency detect signal: it samples each
// collection via the (injected) dimension-audit primitive and feeds the samples to the pure producer.

const collections = [{collection: {}, collectionName: 'c1'}, {collection: {}, collectionName: 'c2'}];
const matchSample = name => ({collection: name, expectedDimension: 1024, mismatchedVectorCount: 0, sampledCount: 100});

test.describe('dimensionConsistencyGatherer', () => {
    test('samples every collection (one audit call each) and builds a diagnosis on a mismatch', async () => {
        const audited = [];
        const auditFn = async ({collectionName}) => {
            audited.push(collectionName);
            return collectionName === 'c1'
                ? {collection: 'c1', expectedDimension: 1024, mismatchedVectorCount: 3, sampledCount: 100}
                : matchSample('c2');
        };
        const diagnosis = await gatherDimensionConsistencyDiagnosis({collections, expectedDimension: 1024, serviceId: 'svc', observedAt: 1000, auditFn});
        expect(audited).toEqual(['c1', 'c2']);
        expect(diagnosis).not.toBeNull()
    });

    test('returns null when every sampled collection matches the dimension', async () => {
        const auditFn = async ({collectionName}) => matchSample(collectionName);
        expect(await gatherDimensionConsistencyDiagnosis({collections, expectedDimension: 1024, serviceId: 'svc', observedAt: 1000, auditFn})).toBeNull()
    });

    test('empty collections → null (nothing to diagnose)', async () => {
        expect(await gatherDimensionConsistencyDiagnosis({collections: [], expectedDimension: 1024, serviceId: 'svc', observedAt: 1000})).toBeNull()
    });

    test('a degraded audit (probe error, zero count) does not abort the gather — other mismatches still surface', async () => {
        const auditFn = async ({collectionName}) => collectionName === 'c1'
            ? {collection: 'c1', expectedDimension: 1024, mismatchedVectorCount: 0, sampledCount: 0, error: 'unreachable'}
            : {collection: 'c2', expectedDimension: 1024, mismatchedVectorCount: 2, sampledCount: 100};
        expect(await gatherDimensionConsistencyDiagnosis({collections, expectedDimension: 1024, serviceId: 'svc', observedAt: 1000, auditFn})).not.toBeNull()
    })
});

// The live-binding factory owns the Memory Core collection resolution + config binding, so the
// orchestrator just reads the AiConfig leaf at its
// use-site and injects the resolved deps. Injected storageRouter + auditFn keep it testable without live Chroma.
test.describe('createLiveDimensionConsistencyGatherer', () => {
    const makeRouter = () => {
        const calls = {ready: 0};
        return {
            calls,
            ready               : async () => { calls.ready++; },
            getMemoryCollection : async () => ({id: 'mem'}),
            getSummaryCollection: async () => ({id: 'sum'})
        };
    };

    test('resolves the memory + summary collections from the router, binds config, and builds a diagnosis on a mismatch', async () => {
        const router  = makeRouter(),
              audited = [],
              auditFn = async ({collectionName, expectedDimension}) => {
                  audited.push({collectionName, expectedDimension});
                  return {collection: collectionName, expectedDimension, mismatchedVectorCount: collectionName === 'neo-agent-memory' ? 4 : 0, sampledCount: 100};
              },
              gather    = createLiveDimensionConsistencyGatherer({storageRouter: router, expectedDimension: 1024, serviceId: 'mc-server', auditFn}),
              diagnosis = await gather(1000);
        expect(router.calls.ready).toBe(1);
        expect(audited.map(a => a.collectionName)).toEqual(['neo-agent-memory', 'neo-agent-sessions']);
        expect(audited.every(a => a.expectedDimension === 1024)).toBe(true);
        expect(diagnosis).not.toBeNull()
    });

    test('returns null when both live collections match the dimension', async () => {
        const router  = makeRouter(),
              auditFn = async ({collectionName, expectedDimension}) => ({collection: collectionName, expectedDimension, mismatchedVectorCount: 0, sampledCount: 100}),
              gather  = createLiveDimensionConsistencyGatherer({storageRouter: router, expectedDimension: 1024, serviceId: 'mc-server', auditFn});
        expect(await gather(1000)).toBeNull()
    });

    test('degrades to null (never throws) on a Chroma connection failure — coverage is not suppressed (#14130 AC3)', async () => {
        // ready() throws (Chroma down): an unguarded throw here would discard the already-gathered coverage
        // diagnosis in the shared evidence-gather and blank the whole sweep. Must resolve to null, not reject.
        const downRouter = {
            ready               : async () => { throw new Error('chroma connection refused'); },
            getMemoryCollection : async () => ({id: 'mem'}),
            getSummaryCollection: async () => ({id: 'sum'})
        };
        await expect(createLiveDimensionConsistencyGatherer({storageRouter: downRouter, expectedDimension: 1024, serviceId: 'mc-server'})(1000)).resolves.toBeNull();

        // mid-resolution failure (getCollection throws after a successful ready()) — same degrade.
        const midFailRouter = {
            ready               : async () => {},
            getMemoryCollection : async () => { throw new Error('chroma get failed'); },
            getSummaryCollection: async () => ({id: 'sum'})
        };
        await expect(createLiveDimensionConsistencyGatherer({storageRouter: midFailRouter, expectedDimension: 1024, serviceId: 'mc-server'})(1000)).resolves.toBeNull()
    });

    test('outcome gatherer surfaces structured probe errors without swallowing router or sibling failures (#3047)', async () => {
        // Router ready() throws -> structured probe-unavailable with bounded safe reason (no raw provider text)
        const downRouter = {
            ready               : async () => { throw new Error('SYNTHETIC_READY_MARKER chroma connection refused'); },
            getMemoryCollection : async () => ({id: 'mem'}),
            getSummaryCollection: async () => ({id: 'sum'})
        };
        const downOutcome = await createLiveDimensionConsistencyOutcomeGatherer({
            storageRouter    : downRouter,
            expectedDimension: 1024,
            serviceId        : 'mc-server'
        })(1000);
        expect(downOutcome.diagnosis).toBeNull();
        expect(downOutcome.probe).toMatchObject({
            status           : 'probe-unavailable',
            probeError       : 'storage-not-ready',
            failedCollections: ['neo-agent-memory', 'neo-agent-sessions']
        });
        expect(JSON.stringify(downOutcome)).not.toContain('SYNTHETIC_READY_MARKER');

        // Memory handle throws, summary handle succeeds with mismatch -> sibling mismatch survives + bounded safe reason
        const partialRouter = {
            ready               : async () => {},
            getMemoryCollection : async () => { throw new Error('SYNTHETIC_HANDLE_MARKER memory handle failed'); },
            getSummaryCollection: async () => ({id: 'sum'})
        };
        const partialOutcome = await createLiveDimensionConsistencyOutcomeGatherer({
            storageRouter    : partialRouter,
            expectedDimension: 1024,
            serviceId        : 'mc-server',
            auditFn          : async ({collectionName, expectedDimension}) => ({
                collection           : collectionName,
                expectedDimension,
                mismatchedVectorCount: 1,
                sampledCount         : 4
            })
        })(1000);
        expect(partialOutcome.diagnosis.evidenceFacts).toEqual([
            {type: 'vector-dimension-mismatch', collection: 'neo-agent-sessions', expectedDimension: 1024, mismatchedVectorCount: 1, sampledCount: 4}
        ]);
        expect(partialOutcome.failedCollections).toEqual(['neo-agent-memory']);
        expect(partialOutcome.probe).toMatchObject({
            status           : 'probe-unavailable',
            probeError       : 'neo-agent-memory: handle-unavailable',
            failedCollections: ['neo-agent-memory']
        });
        expect(JSON.stringify(partialOutcome)).not.toContain('SYNTHETIC_HANDLE_MARKER');

        // Memory getter returning a handle named for sessions is rejected as collection-mismatch while sibling still succeeds
        const auditedCollections = [],
              mismatchedRouter   = {
                  ready               : async () => {},
                  getMemoryCollection : async () => ({name: 'neo-agent-sessions', get: async () => ({ids: [], embeddings: []})}),
                  getSummaryCollection: async () => ({name: 'neo-agent-sessions', get: async () => ({ids: [], embeddings: []})})
              },
              mismatchedOutcome  = await createLiveDimensionConsistencyOutcomeGatherer({
                  storageRouter    : mismatchedRouter,
                  expectedDimension: 1024,
                  serviceId        : 'mc-server',
                  auditFn          : async ({collectionName, expectedDimension}) => {
                      auditedCollections.push(collectionName);
                      return {collection: collectionName, expectedDimension, mismatchedVectorCount: 0, sampledCount: 4};
                  }
              })(1000);
        expect(auditedCollections).toEqual(['neo-agent-sessions']);
        expect(mismatchedOutcome.incompleteCollections).toEqual(['neo-agent-memory']);
        expect(mismatchedOutcome.probe).toMatchObject({
            status               : 'probe-unavailable',
            probeError           : 'neo-agent-memory: collection-mismatch',
            incompleteCollections: ['neo-agent-memory']
        });

        // Thrown read error containing a synthetic marker maps to bounded safe reason 'read-failed'
        const readThrowOutcome = await gatherDimensionConsistencyOutcome({
            collections      : [{collection: {name: 'c1'}, collectionName: 'c1'}],
            expectedDimension: 1024,
            serviceId        : 'mc-server',
            observedAt       : 1000,
            auditFn          : async () => { throw new Error('SYNTHETIC_READ_MARKER raw vector leak'); }
        });
        expect(readThrowOutcome.probe).toMatchObject({
            status           : 'probe-unavailable',
            probeError       : 'c1: read-failed',
            failedCollections: ['c1']
        });
        expect(JSON.stringify(readThrowOutcome)).not.toContain('SYNTHETIC_READ_MARKER');

        // Short/incomplete reply surfaces incompleteCollections in probe AND incomplete on diagnosis fact
        const shortOutcome = await gatherDimensionConsistencyOutcome({
            collections      : [{collection: {}, collectionName: 'c1'}],
            expectedDimension: 1024,
            serviceId        : 'mc-server',
            observedAt       : 1000,
            auditFn          : async () => ({
                collection           : 'c1',
                expectedDimension    : 1024,
                mismatchedVectorCount: 1,
                sampledCount         : 1,
                requestedCount       : 4,
                incomplete           : true,
                error                : 'Incomplete embedding response: missing 3 of 4 requested ids'
            })
        });
        expect(shortOutcome.incompleteCollections).toEqual(['c1']);
        expect(shortOutcome.probe).toMatchObject({
            status               : 'probe-unavailable',
            incompleteCollections: ['c1']
        });
        expect(shortOutcome.diagnosis.evidenceFacts[0]).toMatchObject({
            collection           : 'c1',
            mismatchedVectorCount: 1,
            sampledCount         : 1,
            incomplete           : true,
            requestedCount       : 4
        });
    });
});
