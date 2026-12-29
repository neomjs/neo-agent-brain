import {test, expect} from '@playwright/test';
import {
    createDataIntegrityEvidenceGatherer,
    DEFAULT_DOCUMENT_PRESENCE_SAMPLE_SIZE,
    gatherDocumentPresence
} from '../../../../../../../ai/daemons/orchestrator/services/dataIntegrityEvidenceGatherer.mjs';
import {classifyDataIntegrityMode} from '../../../../../../../ai/daemons/orchestrator/services/dataIntegrityModeClassifier.mjs';

test.describe('dataIntegrityEvidenceGatherer — bounded document presence & sweep coordination (#3047)', () => {
    test('never cross-binds an unknown or foreign collection name to memory/session router handles', async () => {
        let memoryCalled  = false,
            summaryCalled = false;

        const storageRouter = {
            ready               : async () => {},
            getMemoryCollection : async () => { memoryCalled = true;  return {get: async () => ({ids: ['id-1'], documents: ['wrong']})}; },
            getSummaryCollection: async () => { summaryCalled = true; return {get: async () => ({ids: ['id-1'], documents: ['wrong']})}; }
        };

        const outcome = await gatherDocumentPresence({
            missingCountsByCollection: {'foreign-collection': 1},
            gapIdsByCollection       : {'foreign-collection': ['id-1']},
            storageRouter,
            collectionNames          : {memory: 'neo-agent-memory', session: 'neo-agent-sessions'}
        });

        expect(memoryCalled).toBe(false);
        expect(summaryCalled).toBe(false);
        expect(outcome.observationsByCollection['foreign-collection']).toEqual({
            documentsPresentCount : null,
            documentsAbsentCount  : 0,
            documentsVerifiedCount: 0,
            complete              : false,
            bounded               : false
        });
        expect(outcome.probe).toMatchObject({
            status               : 'probe-unavailable',
            unverifiedCollections: ['foreign-collection']
        });
    });

    test('surfaces bounded presence when missingFromVectorCount exceeds audited sample size', async () => {
        const ids     = ['g1', 'g2', 'g3', 'g4'],
              storage = {
                  ready               : async () => {},
                  getMemoryCollection : async () => ({
                      name: 'neo-agent-memory',
                      get : async ({ids: reqIds}) => ({ids: reqIds, documents: reqIds.map(() => 'intact text')})
                  }),
                  getSummaryCollection: async () => ({get: async () => ({ids: [], documents: []})})
              };

        const outcome = await gatherDocumentPresence({
            missingCountsByCollection: {'neo-agent-memory': 4},
            gapIdsByCollection       : {'neo-agent-memory': ids},
            storageRouter            : storage,
            sampleSize               : 2
        });

        expect(outcome.observationsByCollection['neo-agent-memory']).toEqual({
            documentsPresentCount : 2,
            documentsAbsentCount  : 0,
            documentsVerifiedCount: 2,
            complete              : false,
            bounded               : true
        });
        expect(outcome.probe).toEqual({
            status            : 'bounded',
            boundedCollections: ['neo-agent-memory']
        });
    });

    test('createDataIntegrityEvidenceGatherer preserves healthy sibling and KB bloat when collection A dimension probe fails', async () => {
        const vec4 = [0.1, 0.2, 0.3, 0.4];

        const gather = createDataIntegrityEvidenceGatherer({
            serviceId        : 'mc-server',
            expectedDimension: 4,
            storageRouter    : {
                ready               : async () => {},
                getMemoryCollection : async () => { throw new Error('memory handle offline'); },
                getSummaryCollection: async () => ({
                    name: 'neo-agent-sessions',
                    get : async ({ids}) => !ids
                        ? {ids: ['s1', 's2']}
                        : {ids: ['s1', 's2'], embeddings: [vec4, vec4]}
                })
            },
            gatherCoverage: async () => ({
                collections: [
                    {name: 'neo-agent-memory',   ok: true, metadataRowCount: 4, missingFromVectorCount: 0, extraInVectorCount: 0},
                    {name: 'neo-agent-sessions', ok: true, metadataRowCount: 2, missingFromVectorCount: 0, extraInVectorCount: 0}
                ]
            }),
            gatherKbDeadElements: async observedAt => ({
                status   : 'bloated',
                diagnosis: {
                    recoveryClass: 'data-integrity',
                    observedAt,
                    evidenceFacts: [{type: 'store-bloat', signal: 'dead-elements', collection: 'neo-knowledge-base', liveCount: 100, deadFraction: 0.5}]
                }
            }),
            nowFn: () => 1_750_000_000_000
        });

        const {rows, probes} = await gather();

        expect(probes.coverage).toEqual({status: 'ok'});
        expect(probes.dimensions).toMatchObject({
            status           : 'probe-unavailable',
            failedCollections: ['neo-agent-memory']
        });
        expect(probes.documentPresence).toEqual({status: 'ok'});
        expect(probes.kbDeadElements.status).toBe('bloated');

        // Memory (failed dimension probe) must NOT appear as clean; healthy sibling & KB bloat MUST survive.
        expect(rows.map(row => row.collection)).toEqual(['neo-agent-sessions', 'neo-knowledge-base']);
        expect(classifyDataIntegrityMode(rows[0])).toMatchObject({collection: 'neo-agent-sessions', mode: 'clean', terminalAction: 'none'});
        expect(classifyDataIntegrityMode(rows[1])).toMatchObject({collection: 'neo-knowledge-base', mode: 'store-bloat', terminalAction: 'defrag'});
        expect(DEFAULT_DOCUMENT_PRESENCE_SAMPLE_SIZE).toBe(100);
    });

    test('uses bounded safe reasons for readiness, handle, and read failures on both probes without leaking thrown source markers', async () => {
        const MARKER = 'SYNTHETIC_SOURCE_MARKER_9912';

        // 1. Readiness failure on both probes
        const readyOutcome = await createDataIntegrityEvidenceGatherer({
            serviceId        : 'mc-server',
            expectedDimension: 4,
            storageRouter    : {
                ready               : async () => { throw new Error(`provider fail: ${MARKER}`); },
                getMemoryCollection : async () => ({name: 'neo-agent-memory', get: async () => ({ids: [], documents: [], metadatas: []})}),
                getSummaryCollection: async () => ({name: 'neo-agent-sessions', get: async () => ({ids: [], documents: [], metadatas: []})})
            },
            gatherCoverage: async () => ({
                collections: [{
                    name                  : 'neo-agent-memory',
                    ok                    : false,
                    metadataRowCount      : 1,
                    missingFromVectorCount: 1,
                    extraInVectorCount    : 0,
                    missingVectorIds      : ['row-1']
                }]
            }),
            gatherKbDeadElements: async () => ({status: 'clean'}),
            nowFn               : () => 1_750_000_000_000
        })();

        expect(readyOutcome.probes.dimensions.probeError).toBe('storage-not-ready');
        expect(readyOutcome.probes.documentPresence.probeError).toBe('storage-not-ready');
        expect(JSON.stringify(readyOutcome)).not.toContain(MARKER);

        // 2. Handle failure on both probes
        const handleOutcome = await createDataIntegrityEvidenceGatherer({
            serviceId        : 'mc-server',
            expectedDimension: 4,
            storageRouter    : {
                ready               : async () => {},
                getMemoryCollection : async () => { throw new Error(`handle leak: ${MARKER}`); },
                getSummaryCollection: async () => ({name: 'neo-agent-sessions', get: async () => ({ids: [], embeddings: []})})
            },
            gatherCoverage: async () => ({
                collections: [{
                    name                  : 'neo-agent-memory',
                    ok                    : false,
                    metadataRowCount      : 1,
                    missingFromVectorCount: 1,
                    extraInVectorCount    : 0,
                    missingVectorIds      : ['row-1']
                }]
            }),
            gatherKbDeadElements: async () => ({status: 'clean'}),
            nowFn               : () => 1_750_000_000_000
        })();

        expect(handleOutcome.probes.dimensions.probeError).toBe('neo-agent-memory: handle-unavailable');
        expect(handleOutcome.probes.documentPresence.probeError).toBe('neo-agent-memory: handle-unavailable');
        expect(JSON.stringify(handleOutcome)).not.toContain(MARKER);

        // 3. Read failure on both probes
        const readOutcome = await createDataIntegrityEvidenceGatherer({
            serviceId        : 'mc-server',
            expectedDimension: 4,
            storageRouter    : {
                ready               : async () => {},
                getMemoryCollection : async () => ({
                    name: 'neo-agent-memory',
                    get : async () => { throw new Error(`read leak: ${MARKER}`); }
                }),
                getSummaryCollection: async () => ({name: 'neo-agent-sessions', get: async () => ({ids: [], embeddings: []})})
            },
            gatherCoverage: async () => ({
                collections: [{
                    name                  : 'neo-agent-memory',
                    ok                    : false,
                    metadataRowCount      : 1,
                    missingFromVectorCount: 1,
                    extraInVectorCount    : 0,
                    missingVectorIds      : ['row-1']
                }]
            }),
            gatherKbDeadElements: async () => ({status: 'clean'}),
            nowFn               : () => 1_750_000_000_000
        })();

        expect(readOutcome.probes.dimensions.probeError).toBe('neo-agent-memory: read-failed');
        expect(readOutcome.probes.documentPresence.probeError).toBe('neo-agent-memory: read-failed');
        expect(JSON.stringify(readOutcome)).not.toContain(MARKER);

        // 4. Successful-response control
        const okOutcome = await createDataIntegrityEvidenceGatherer({
            serviceId        : 'mc-server',
            expectedDimension: 4,
            storageRouter    : {
                ready               : async () => {},
                getMemoryCollection : async () => ({
                    name: 'neo-agent-memory',
                    get : async ({ids, include = []}) => {
                        if (!ids) return {ids: ['row-1']};
                        if (include.includes('embeddings')) return {ids, embeddings: [[1, 2, 3, 4]]};
                        return {ids, documents: ['intact source text'], metadatas: [{kind: 'note'}]};
                    }
                }),
                getSummaryCollection: async () => ({name: 'neo-agent-sessions', get: async () => ({ids: [], embeddings: []})})
            },
            gatherCoverage: async () => ({
                collections: [{
                    name                  : 'neo-agent-memory',
                    ok                    : false,
                    metadataRowCount      : 1,
                    missingFromVectorCount: 1,
                    extraInVectorCount    : 0,
                    missingVectorIds      : ['row-1']
                }]
            }),
            gatherKbDeadElements: async () => ({status: 'clean'}),
            nowFn               : () => 1_750_000_000_000
        })();

        expect(okOutcome.probes.dimensions).toEqual({status: 'ok'});
        expect(okOutcome.probes.documentPresence).toEqual({status: 'ok'});
        expect(classifyDataIntegrityMode(okOutcome.rows[0])).toMatchObject({
            collection    : 'neo-agent-memory',
            mode          : 'wal-stall',
            terminalAction: 're-embed-missing'
        });
    });
});
