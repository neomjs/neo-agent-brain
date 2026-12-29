import {test, expect}                  from '@playwright/test';
import {assembleDataIntegrityEvidence} from '../../../../../../../ai/daemons/orchestrator/services/dataIntegrityEvidenceAssembler.mjs';
import {classifyDataIntegrityMode}     from '../../../../../../../ai/daemons/orchestrator/services/dataIntegrityModeClassifier.mjs';

// The glue: producers' per-signal diagnoses (recoveryClass + evidenceFacts) → per-collection classifier rows,
// augmenting with rowCount (false-storm denominator) + documentsPresentCount (WAL-stall-vs-wipe).

const coverageDiag  = facts => ({recoveryClass: 'data-integrity', evidenceFacts: facts});
const dimensionDiag = facts => ({recoveryClass: 'data-integrity', evidenceFacts: facts});

test.describe('assembleDataIntegrityEvidence — producers→classifier glue', () => {
    test('coverage-drift fact → a per-collection row augmented with rowCount + documentsPresentCount', () => {
        const rows = assembleDataIntegrityEvidence({
            diagnoses                   : [coverageDiag([{type: 'vector-coverage-drift', collection: 'neo-agent-memory', missingFromVectorCount: 200}])],
            collectionSizes             : {'neo-agent-memory': 1000},
            documentsPresentByCollection: {'neo-agent-memory': 200}
        });

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({collection: 'neo-agent-memory', rowCount: 1000, missingFromVectorCount: 200, documentsPresentCount: 200});
    });

    test('multiple per-collection signals fold into one row per collection', () => {
        const rows = assembleDataIntegrityEvidence({
            diagnoses: [
                coverageDiag([{type: 'vector-coverage-drift', collection: 'neo-agent-memory', missingFromVectorCount: 50}]),
                dimensionDiag([{type: 'vector-dimension-mismatch', collection: 'neo-agent-memory', mismatchedVectorCount: 3}]),
                {recoveryClass: 'data-integrity', evidenceFacts: [{type: 'vector-count-regression', collection: 'neo-agent-sessions', previousCount: 100, currentCount: 80}]}
            ],
            collectionSizes: {'neo-agent-memory': 1000, 'neo-agent-sessions': 100}
        });

        const mem  = rows.find(r => r.collection === 'neo-agent-memory'),
              sess = rows.find(r => r.collection === 'neo-agent-sessions');
        expect(mem).toMatchObject({missingFromVectorCount: 50, mismatchedVectorCount: 3});
        expect(sess).toMatchObject({countRegressed: true});
    });

    test('a measured collection classifies as clean unless a finding names it (#3037)', () => {
        const rows = assembleDataIntegrityEvidence({
            diagnoses: [
                coverageDiag([{type: 'vector-coverage-drift', collection: 'gap', missingFromVectorCount: 5}]),
                dimensionDiag([{type: 'vector-dimension-mismatch', collection: 'wrong-dimension', mismatchedVectorCount: 5}])
            ],
            measuredCollections: ['gap', 'healthy', 'wrong-dimension']
        });

        expect(rows.map(row => [row.collection, classifyDataIntegrityMode(row).terminalAction])).toEqual([
            ['gap',             'quarantine'],
            ['healthy',         'none'],
            ['wrong-dimension', 'freeze']
        ]);
    });

    test('store-level signals (sqlite / bloat) fold into one store-level row keyed by serviceId', () => {
        const rows = assembleDataIntegrityEvidence({
            diagnoses: [
                {recoveryClass: 'data-integrity', evidenceFacts: [{type: 'sqlite-integrity-failure', pragma: 'quick_check'}]},
                {recoveryClass: 'data-integrity', evidenceFacts: [{type: 'store-bloat', signal: 'absolute'}]}
            ],
            serviceId: 'mc-server'
        });

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({collection: 'mc-server', sqliteIntegrityOk: false, sizeAnomaly: true});
    });

    test('no diagnoses → no rows', () => {
        expect(assembleDataIntegrityEvidence({diagnoses: []})).toEqual([]);
    });

    test('end-to-end: assemble → classify → the right autonomous modes', () => {
        // WAL-stall: coverage gap + documents intact.
        const walStall = assembleDataIntegrityEvidence({
            diagnoses                   : [coverageDiag([{type: 'vector-coverage-drift', collection: 'neo-agent-memory', missingFromVectorCount: 200}])],
            collectionSizes             : {'neo-agent-memory': 1000},
            documentsPresentByCollection: {'neo-agent-memory': 200}
        });
        expect(classifyDataIntegrityMode(walStall[0])).toMatchObject({mode: 'wal-stall', terminalAction: 're-embed-missing'});

        // Wipe: coverage gap + documents gone.
        const wipe = assembleDataIntegrityEvidence({
            diagnoses                   : [coverageDiag([{type: 'vector-coverage-drift', collection: 'neo-agent-memory', missingFromVectorCount: 200}])],
            collectionSizes             : {'neo-agent-memory': 1000},
            documentsPresentByCollection: {'neo-agent-memory': 0}
        });
        expect(classifyDataIntegrityMode(wipe[0])).toMatchObject({mode: 'wipe', terminalAction: 'quarantine'});

        // Store-level sqlite failure → quarantine.
        const sqlite = assembleDataIntegrityEvidence({
            diagnoses: [{recoveryClass: 'data-integrity', evidenceFacts: [{type: 'sqlite-integrity-failure', pragma: 'integrity_check'}]}]
        });
        expect(classifyDataIntegrityMode(sqlite[0])).toMatchObject({mode: 'sqlite-integrity', terminalAction: 'quarantine'});
    });

    test('AC-4 (#1434): per-collection KB store-bloat routes to neo-knowledge-base row and classifies to defrag (leaving mc-server row distinct)', () => {
        const kbRows = assembleDataIntegrityEvidence({
            diagnoses: [{
                recoveryClass: 'data-integrity',
                evidenceFacts: [{
                    type            : 'store-bloat',
                    signal          : 'dead-elements',
                    collection      : 'neo-knowledge-base',
                    hnswOccupancy   : 253_743,
                    liveCount       : 86_560,
                    deadElementCount: 167_183,
                    deadFraction    : 167_183 / 253_743
                }]
            }],
            serviceId: 'mc-server'
        });

        expect(kbRows).toHaveLength(1);
        expect(kbRows[0]).toMatchObject({
            collection      : 'neo-knowledge-base',
            rowCount        : 86_560,
            sizeAnomaly     : true,
            hnswOccupancy   : 253_743,
            liveCount       : 86_560,
            deadElementCount: 167_183
        });
        expect(classifyDataIntegrityMode(kbRows[0])).toMatchObject({
            collection    : 'neo-knowledge-base',
            mode          : 'store-bloat',
            terminalAction: 'defrag'
        });

        const combined = assembleDataIntegrityEvidence({
            diagnoses: [
                {recoveryClass: 'data-integrity', evidenceFacts: [{type: 'store-bloat', signal: 'dead-elements', collection: 'neo-knowledge-base', hnswOccupancy: 253_743, liveCount: 86_560}]},
                {recoveryClass: 'data-integrity', evidenceFacts: [{type: 'store-bloat', signal: 'absolute'}]}
            ],
            serviceId: 'mc-server'
        });
        expect(combined.map(row => row.collection)).toEqual(['neo-knowledge-base', 'mc-server']);
        expect(classifyDataIntegrityMode(combined[0])).toMatchObject({collection: 'neo-knowledge-base', terminalAction: 'defrag'});
        expect(classifyDataIntegrityMode(combined[1])).toMatchObject({collection: 'mc-server', terminalAction: 'defrag'});
    });

    test('preserves unmeasured collectionSizes and documentsPresentByCollection as null (never 0) and projects structured presence without leaking raw fields (#3047)', () => {
        const rows = assembleDataIntegrityEvidence({
            diagnoses: [
                coverageDiag([{type: 'vector-coverage-drift', collection: 'unmeasured', missingFromVectorCount: 3}]),
                coverageDiag([{type: 'vector-coverage-drift', collection: 'structured', missingFromVectorCount: 4}]),
                dimensionDiag([{type: 'vector-dimension-mismatch', collection: 'short-dim', mismatchedVectorCount: 1, sampledCount: 1, incomplete: true}])
            ],
            documentsPresentByCollection: {
                structured: {
                    documentsPresentCount : 2,
                    documentsAbsentCount  : 0,
                    documentsVerifiedCount: 2,
                    complete              : false,
                    bounded               : true,
                    ids                   : ['secret-row-id'],
                    documents             : ['secret user text'],
                    embeddings            : [[0.123, 0.456]]
                }
            }
        });

        const unmeasured = rows.find(r => r.collection === 'unmeasured'),
              structured = rows.find(r => r.collection === 'structured'),
              shortDim   = rows.find(r => r.collection === 'short-dim');

        expect(unmeasured.rowCount).toBeNull();
        expect(unmeasured.documentsPresentCount).toBeNull();
        expect(classifyDataIntegrityMode(unmeasured)).toMatchObject({mode: 'coverage-gap-unverified', terminalAction: 'quarantine'});

        expect(structured).toMatchObject({
            rowCount                : null,
            missingFromVectorCount  : 4,
            documentsPresentCount   : 2,
            documentsAbsentCount    : 0,
            documentsVerifiedCount  : 2,
            documentPresenceComplete: false,
            documentPresenceBounded : true
        });
        expect(JSON.stringify(structured)).not.toContain('secret-row-id');
        expect(JSON.stringify(structured)).not.toContain('secret user text');
        expect(JSON.stringify(structured)).not.toContain('0.123');
        expect(classifyDataIntegrityMode(structured)).toMatchObject({mode: 'coverage-gap-unverified', terminalAction: 'quarantine'});

        expect(shortDim).toMatchObject({
            rowCount                 : null,
            mismatchedVectorCount    : 1,
            dimensionSampledCount    : 1,
            dimensionSampleIncomplete: true
        });
        expect(classifyDataIntegrityMode(shortDim)).toMatchObject({mode: 'dimension-systemic', terminalAction: 'freeze'});
    });
});
