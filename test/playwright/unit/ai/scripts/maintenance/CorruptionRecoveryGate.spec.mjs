import {execFile}     from 'child_process';
import fs             from 'fs-extra';
import os             from 'os';
import path           from 'path';
import {promisify}    from 'util';
import {test, expect} from '@playwright/test';

import Neo                         from 'neo.mjs/src/Neo.mjs';
import * as core                   from 'neo.mjs/src/core/_export.mjs';
import AiConfig                    from '../../../../../../ai/config.template.mjs';
import kbConfig                    from '../../../../../../ai/mcp/server/knowledge-base/config.template.mjs';
import memoryCoreConfig            from '../../../../../../ai/mcp/server/memory-core/config.template.mjs';
import {Orchestrator}              from '../../../../../../ai/daemons/orchestrator/Orchestrator.mjs';
import MemoryService               from '../../../../../../ai/services/memory-core/MemoryService.mjs';
import SummaryService              from '../../../../../../ai/services/memory-core/SummaryService.mjs';
import {auditChromaVectorCoverage} from '../../../../../../ai/scripts/maintenance/checkChromaIntegrity.mjs';
import {getQuarantineFilePath,
        isCollectionQuarantined,
        quarantineCollection,
        storeFenceTargets}         from '../../../../../../ai/services/memory-core/helpers/quarantineStore.mjs';
import {getFreezeRecordsFilePath}  from '../../../../../../ai/services/memory-core/helpers/freezeRecordStore.mjs';
import {buildDimensionConsistencyDiagnosis} from '../../../../../../ai/daemons/orchestrator/services/dimensionConsistencyDiagnosis.mjs';
import {interpretCoverageAudit}    from '../../../../../../ai/daemons/orchestrator/services/dataIntegrityCoverageDiagnosis.mjs';
import {assembleDataIntegrityEvidence} from '../../../../../../ai/daemons/orchestrator/services/dataIntegrityEvidenceAssembler.mjs';
import {classifyDataIntegrityMode} from '../../../../../../ai/daemons/orchestrator/services/dataIntegrityModeClassifier.mjs';
import {createReEmbedMissingHeal,
        createReEmbedMissingHealOperation} from '../../../../../../ai/services/memory-core/helpers/reEmbedMissingHeal.mjs';
import DataRecoveryActuatorService from '../../../../../../ai/daemons/orchestrator/services/DataRecoveryActuatorService.mjs';
import {DEFAULT_DISPATCH_BOUNDS}   from '../../../../../../ai/services/memory-core/helpers/healActionDispatch.mjs';

const execFileAsync = promisify(execFile);

/*
 * v13.1 release gate — the keystone integration proof for the Agent OS data-integrity immune system.
 *
 * The component layers each ship on their own (the coverage-drift detect-producer, the mode classifier,
 * the autonomous data-recovery actuator, the re-embed-missing heal op, the atomic-write invariant, …).
 * None of them proves the layers COMPOSE into the demonstrable release bar. This spec is that proof — the
 * v13.1 definition-of-done:
 *
 *   a corruption injected in test  →  auto-DETECTED  →  DIAGNOSED  →  autonomously HEALED
 *   end-to-end, with NO human in the loop — never discovered weeks later by a failed backup, and never
 *   merely paged into an operatorless cloud. (This gate previously, wrongly, certified that escalate-and-
 *   page-the-operator flow — the smoke-detector-not-fire-extinguisher anti-pattern the escalate-deletion removed. Its
 *   green meant the system did NOT heal. This is the corrected proof: the extinguisher fires.)
 *
 * It drives the REAL pipeline against a REAL injected corruption (an isolated Chroma SQLite via
 * fs.mkdtemp — never touches live data), rather than hand-built fixtures, so it falsifies the
 * "all subs green, nothing proven" trap:
 *
 *   inject (metadata + document persisted, vector absent — the corruption-incident shape)
 *     → auditChromaVectorCoverage      (DETECT: the immune system SEES a store "up but data-gutted" —
 *                                       the container-health blind spot that hid the incident for ~weeks)
 *     → classifyDataIntegrityMode      (DIAGNOSE: wal-stall — documents survive → lossless re-embed; the
 *                                       terminal is AUTONOMOUS, never an escalate/operator-page outcome)
 *     → DataRecoveryActuatorService.applyHeal({action: 're-embed-missing'})
 *                                      (HEAL: the ACT — re-embed the orphaned rows from their surviving
 *                                       documents and upsert the recovered vectors in place. No operator,
 *                                       no page: a cloud deployment has no human to gate.)
 *
 * The embedding provider is stubbed (a deterministic same-dimension vector) so the gate proves the
 * PIPELINE, not the provider; the real op still audits → re-embeds → write-invariant-gates → upserts.
 *
 * @see https://github.com/neomjs/neo/issues/14046
 * @see https://github.com/neomjs/neo/issues/14039
 * @see https://github.com/neomjs/neo/issues/14134
 */

const OBSERVED_AT          = 1_750_000_000_000,
      METADATA_IDS         = ['mem-1', 'mem-2', 'mem-3'],
      DETERMINISTIC_VECTOR = [0.10, 0.20, 0.30, 0.40];

/**
 * @summary Writes a minimal Chroma HNSW `index_metadata.pickle` (id → label map) so an audit reads
 * the segment as having persisted vectors. Mirrors the proven injection in `CheckChromaIntegrity.spec.mjs`.
 */
async function writeVectorIndexPickle(pickleDir, ids) {
    await fs.ensureDir(pickleDir);

    const pickleScript = [
        'import json, pickle, sys',
        'ids = json.loads(sys.argv[2])',
        'data = {"id_to_label": {id_: index for index, id_ in enumerate(ids)}}',
        'with open(sys.argv[1], "wb") as handle:',
        '    pickle.dump(data, handle)'
    ].join('\n');

    await execFileAsync('python3', ['-c', pickleScript, path.join(pickleDir, 'index_metadata.pickle'), JSON.stringify(ids)]);
}

/**
 * @summary Builds an isolated Memory Core Chroma snapshot for `auditChromaVectorCoverage`.
 *
 * A single `neo-agent-memory` collection with METADATA rows for every id in {@link METADATA_IDS}
 * and a VECTOR segment. When `writeVectorPickle` is false the segment's HNSW pickle is OMITTED —
 * the corruption-incident "metadata persisted, vectors absent" shape. When true the pickle covers
 * exactly the metadata ids — a clean store.
 *
 * @param {String} tmpDir
 * @param {Object} options
 * @param {String} [options.collectionName='neo-agent-memory']
 * @param {Boolean} options.writeVectorPickle
 * @returns {String} The chroma.sqlite3 snapshot path.
 */
async function injectMemoryCoreSnapshot(tmpDir, {collectionName = 'neo-agent-memory', writeVectorPickle}) {
    const sqlitePath = path.join(tmpDir, 'chroma.sqlite3');

    await execFileAsync('sqlite3', [sqlitePath, `
        create table collections (
            id text primary key,
            name text not null,
            dimension integer,
            database_id text not null
        );
        create table segments (
            id text primary key,
            type text not null,
            scope text not null,
            collection text not null
        );
        create table embeddings (
            id integer primary key,
            segment_id text not null,
            embedding_id text not null,
            seq_id blob not null,
            created_at timestamp not null default current_timestamp,
            unique(segment_id, embedding_id)
        );
        insert into collections (id, name, dimension, database_id) values
            ('collection-a', '${collectionName}', 4096, 'db-a');
        insert into segments (id, type, scope, collection) values
            ('meta-a', 'urn:chroma:segment/metadata/sqlite', 'METADATA', 'collection-a'),
            ('vec-a',  'urn:chroma:segment/vector/hnsw-local-persisted', 'VECTOR', 'collection-a');
        insert into embeddings (segment_id, embedding_id, seq_id) values
            ('meta-a', 'mem-1', x'01'),
            ('meta-a', 'mem-2', x'02'),
            ('meta-a', 'mem-3', x'03');
    `]);

    // The vector pickle lives at ${persistDir}/${vectorSegmentId}/index_metadata.pickle.
    // Omitting it = the vectors are gone while the metadata/doc rows remain (the gutted-store shape).
    if (writeVectorPickle) {
        await writeVectorIndexPickle(path.join(tmpDir, 'vec-a'), METADATA_IDS);
    }

    return sqlitePath;
}

/**
 * @summary A minimal recording Chroma collection double (mirrors `reEmbedMissingHeal.spec.mjs`): `.get`
 * returns documents/metadatas for ids whose metadata row still materializes (the surviving WAL-stall
 * documents), and `.upsert` records the recovered-vector writes so the gate can assert the ACT fired in
 * place. The heal needs a collection HANDLE; the file-level audit (DETECT) only reads the snapshot, so the
 * handle is modelled here, seeded with the same gutted rows the snapshot carries.
 */
function mockCollection(docsById = {}) {
    const upserts = [];

    return {
        name: 'neo-agent-memory',
        upserts,
        async get({ids}) {
            const result = {ids: [], documents: [], metadatas: []};

            for (const id of ids) {
                if (Object.hasOwn(docsById, id)) {
                    result.ids.push(id);
                    result.documents.push(docsById[id].document);
                    result.metadatas.push(docsById[id].metadata ?? {});
                }
            }

            return result;
        },
        async upsert(payload) {
            upserts.push(payload);
        }
    };
}

test.describe('v13.1 release gate — corruption injection → detect → diagnose → autonomous HEAL', () => {
    test('injected vector-loss / drain-stall coverage shape is DETECTED, DIAGNOSED (wal-stall), and autonomously HEALED — re-embedded in place, never paged', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-corruption-gate-'));

        try {
            // 1. INJECT — the "up but data-gutted" shape: metadata + documents present, vectors absent.
            //    This is the drain-stall disposition at the recovery-gate layer: once the stalled deferred-embed
            //    drain leaves persisted rows without vectors, the coverage audit is deliberately provenance-blind
            //    and the same wal-stall → re-embed-missing gate is the recovery proof.
            const snapshotPath = await injectMemoryCoreSnapshot(tmpDir, {writeVectorPickle: false});

            // 2. DETECT — the audit SEES the gutted store (the container-health blind spot, closed).
            const coverageResult = await auditChromaVectorCoverage({
                snapshotPath,
                persistDir     : tmpDir,
                collectionNames: ['neo-agent-memory'],
                sampleSize     : 2,
                includeFullIds : true
            });

            const drifted = coverageResult.collections.find(collection => collection.name === 'neo-agent-memory');

            expect(drifted.ok).toBe(false);
            expect(drifted.missingFromVectorCount).toBeGreaterThan(0);   // the audit sees the gutted rows
            expect(coverageResult.failedCollections).toBeGreaterThanOrEqual(1);

            // 3. DIAGNOSE — the classifier routes wal-stall → re-embed-missing: AUTONOMOUS, never escalate.
            //    The documents survive (the WAL-stall shape), so the coverage gap is losslessly re-embeddable.
            const decision = classifyDataIntegrityMode({
                collection            : 'neo-agent-memory',
                rowCount              : METADATA_IDS.length,
                missingFromVectorCount: drifted.missingFromVectorCount,
                documentsPresentCount : drifted.missingFromVectorCount
            });

            expect(decision).toMatchObject({mode: 'wal-stall', terminalAction: 're-embed-missing', autonomous: true});

            // 4. HEAL — the autonomous data actuator RE-EMBEDS the orphaned rows (defer becomes act).
            //    The actuator's anti-thrash gate keys on the collection NAME; the runtime adapter resolves
            //    that name → the live handle (cross-store-guarded) + re-audits the absent ids, then delegates
            //    to the pure op. A stub embedFn supplies the deterministic vector (no live provider); the real
            //    op write-invariant-gates each recovered row before upserting it back in place.
            const collection = mockCollection({
                'mem-1': {document: 'surviving document for mem-1', metadata: {kind: 'turn'}},
                'mem-2': {document: 'surviving document for mem-2', metadata: {kind: 'turn'}},
                'mem-3': {document: 'surviving document for mem-3', metadata: {kind: 'turn'}}
            });

            const reEmbedMissing = createReEmbedMissingHeal({
                embedFn          : async documents => documents.map(() => DETERMINISTIC_VECTOR.slice()),
                auditCoverage    : async ({evidence}) => ({missingVectorIds: evidence.missingVectorIds}),
                expectedDimension: DETERMINISTIC_VECTOR.length
            });

            const healOperation = createReEmbedMissingHealOperation({
                reEmbedMissing,
                getMemoryCollection    : async () => collection,
                resolveMissingVectorIds: async () => [...METADATA_IDS]
            });

            const actuator = Neo.create(DataRecoveryActuatorService, {
                healOperations  : {[decision.terminalAction]: healOperation},
                recordRun       : async () => {},      // anti-thrash recorder (required for a mutating heal)
                recentRunsReader: async () => []        // no prior runs → within the dispatch envelope
            });

            const outcome = await actuator.applyHeal({
                action    : decision.terminalAction,
                collection: 'neo-agent-memory',   // the NAME — the anti-thrash key + cross-store guard
                evidence  : {missingVectorIds: [...METADATA_IDS]},
                now       : OBSERVED_AT
            });

            // 5. HEALED — the ACT fired: every orphaned row was re-embedded and written back in place.
            expect(outcome.status).toBe('healed');
            expect(outcome.detail.reEmbedded).toBe(METADATA_IDS.length);
            expect(outcome.detail.rejected.count).toBe(0);
            expect(collection.upserts).toHaveLength(1);
            expect(collection.upserts[0].ids.slice().sort()).toEqual([...METADATA_IDS].sort());

            // 6. NO operator page, NO escalate — the terminal is an autonomous heal, not a page-into-the-void
            //    (the model shift the escalate-deletion made: a cloud deployment has no operator to escalate to).
            expect(decision.terminalAction).not.toBe('escalate');
            expect(outcome.status).not.toBe('escalated');
        } finally {
            await fs.remove(tmpDir);
        }
    });

    test('count-regression is DIAGNOSED (count-loss) and autonomously QUARANTINED — fenced from serving, never paged', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-corruption-gate-quarantine-'));

        try {
            const COLLECTION = 'neo-agent-memory';

            // DIAGNOSE — a regressed row count is NOT row-level repairable (the data already left, nothing to
            // re-embed from) → quarantine, the safe-default autonomous terminal. Never re-embed, never escalate.
            const decision = classifyDataIntegrityMode({collection: COLLECTION, countRegressed: true});
            expect(decision).toMatchObject({mode: 'count-loss', terminalAction: 'quarantine', autonomous: true});

            // HEAL — the autonomous actuator FENCES the collection from similarity-serving (the real quarantine
            // op writes the durable fence). quarantine is non-mutating containment, so it needs no recordRun.
            const actuator = Neo.create(DataRecoveryActuatorService, {
                healOperations: {
                    quarantine: async ({collection}) => {
                        await quarantineCollection(collection, {dir: tmpDir, reason: decision.mode, now: OBSERVED_AT});
                        return {status: 'quarantined', detail: {collection}};
                    }
                },
                recentRunsReader: async () => []
            });

            const outcome = await actuator.applyHeal({
                action    : decision.terminalAction,
                collection: COLLECTION,
                evidence  : {mode: decision.mode},
                now       : OBSERVED_AT
            });

            // QUARANTINED — the ACT fired: the collection is fenced. That the queries obey this fence, and that it
            // ends, is proven below through the orchestrator's own wiring.
            expect(outcome.status).toBe('quarantined');
            expect(await isCollectionQuarantined(COLLECTION, {dir: tmpDir})).toBe(true);

            // No operator page, no escalate — an autonomous containment terminal, never a page-into-the-void.
            expect(decision.terminalAction).not.toBe('escalate');
            expect(outcome.status).not.toBe('escalated');
        } finally {
            await fs.remove(tmpDir);
        }
    });

    test('store-level sqlite-integrity → quarantine fences EVERY served collection, not the unguarded service id', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-corruption-gate-sqlite-'));

        try {
            // The store-expansion contract (storeFenceTargets): a store-level service id fences ALL served
            // collections; a served-collection target fences exactly itself.
            const SERVED = ['neo-agent-memory', 'neo-agent-summary'];
            expect(storeFenceTargets('mc-server',        SERVED)).toEqual(SERVED);
            expect(storeFenceTargets('neo-agent-memory', SERVED)).toEqual(['neo-agent-memory']);

            // DIAGNOSE — a store-level SQLite-integrity failure is keyed by the service id (NOT a served
            // collection) and routes to quarantine (non-losslessly recoverable).
            const SERVICE_ID = 'mc-server',
                  decision   = classifyDataIntegrityMode({collection: SERVICE_ID, sqliteIntegrityOk: false});
            expect(decision).toMatchObject({terminalAction: 'quarantine', autonomous: true});

            // HEAL — the real op expands the store-level target to EVERY served collection. Fencing only the
            // service id (the pre-fix bug) would leave a fence NO query guard observes.
            const actuator = Neo.create(DataRecoveryActuatorService, {
                healOperations: {
                    quarantine: async ({collection}) => {
                        const targets = storeFenceTargets(collection, SERVED);
                        for (const target of targets) {
                            await quarantineCollection(target, {dir: tmpDir, reason: decision.mode, now: OBSERVED_AT});
                        }
                        return {status: 'quarantined', detail: {collection, fenced: targets}};
                    }
                },
                recentRunsReader: async () => []
            });

            const outcome = await actuator.applyHeal({
                action    : decision.terminalAction,
                collection: SERVICE_ID,
                evidence  : {mode: decision.mode},
                now       : OBSERVED_AT
            });

            expect(outcome.status).toBe('quarantined');
            // the service id is NOT a served collection → fencing it alone is invisible to the guards
            expect(await isCollectionQuarantined(SERVICE_ID,         {dir: tmpDir})).toBe(false);
            // BOTH served collections ARE fenced → queryMemories / querySummaries observe it
            expect(await isCollectionQuarantined('neo-agent-memory',  {dir: tmpDir})).toBe(true);
            expect(await isCollectionQuarantined('neo-agent-summary', {dir: tmpDir})).toBe(true);
        } finally {
            await fs.remove(tmpDir);
        }
    });

    test('a clean store produces NO diagnosis and NO action (no false-positive immune response)', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-corruption-gate-clean-'));

        try {
            const snapshotPath = await injectMemoryCoreSnapshot(tmpDir, {writeVectorPickle: true});

            const coverageResult = await auditChromaVectorCoverage({
                snapshotPath,
                persistDir     : tmpDir,
                collectionNames: ['neo-agent-memory'],
                sampleSize     : 2,
                includeFullIds : true
            });

            const collection = coverageResult.collections.find(collection => collection.name === 'neo-agent-memory');

            expect(collection.ok).toBe(true);
            expect(collection.missingFromVectorCount).toBe(0);
            expect(collection.extraInVectorCount).toBe(0);

            // Clean coverage → the classifier yields `clean` / `none` → no action (no false-positive heal).
            const decision = classifyDataIntegrityMode({
                collection            : 'neo-agent-memory',
                rowCount              : METADATA_IDS.length,
                missingFromVectorCount: collection.missingFromVectorCount,
                documentsPresentCount : 0
            });

            expect(decision).toMatchObject({mode: 'clean', terminalAction: 'none', autonomous: true});
        } finally {
            await fs.remove(tmpDir);
        }
    });
});

/**
 * The way back. The tests above call each layer by hand, which hid that no sweep ever reported a healthy collection, so
 * no fence ended. This part runs the orchestrator's own gatherer, heal operations and fence, and asks the real queries.
 */
test.describe('release gate — a fence ends once the collection is healthy (#3037)', () => {
    const collection = memoryCoreConfig.collections.memory,
          query      = {query: 'anything', nResults: 1},
          fenced     = {results: [], quarantined: true},
          fenceDir   = AiConfig.orchestrator.recoveryActuator.servingFenceDir,
          isFenced   = name => isCollectionQuarantined(name, {dir: fenceDir});

    let actuator, now, orchestrator, service, sweep, tmpDir;

    test.beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-corruption-gate-release-'));
        now    = OBSERVED_AT;

        const snapshotPath = await injectMemoryCoreSnapshot(tmpDir, {collectionName: collection, writeVectorPickle: false});

        orchestrator = Object.create(Orchestrator.prototype, {
            dataDir                           : {value: tmpDir},
            dataIntegrityCoverageGatherer     : {value: () => auditChromaVectorCoverage({snapshotPath, persistDir: tmpDir})},
            dataIntegrityKbDeadElementGatherer: {value: async () => ({status: 'clean'})},
            probeFrozenCollectionHealth       : {value: async () => ({dimensionConsistent: true, embedderHealthy: true})}
        });
        actuator = orchestrator.beforeSetDataRecoveryActuatorService(null);
        Object.defineProperty(orchestrator, 'dataRecoveryActuatorService', {value: actuator});
        service = orchestrator.beforeSetDataIntegrityDiagnosisService(null);
        sweep   = async () => (await service.gatherAndDiagnose({observedAt: now += 3_600_000}))
            .heals.map(({action, outcome}) => [action, outcome.status]);
    });

    test.afterEach(async () => {
        service?.destroy();
        actuator?.destroy();
        await Promise.all([tmpDir, getQuarantineFilePath(fenceDir)].map(target => fs.remove(target)));
    });

    /** As Chroma does it: the index file holds what has been persisted, the rest waits in the queue. */
    async function repair() {
        await writeVectorIndexPickle(path.join(tmpDir, 'vec-a'), METADATA_IDS.slice(0, 2));
        await execFileAsync('sqlite3', [path.join(tmpDir, 'chroma.sqlite3'), `
            create table max_seq_id (segment_id text primary key, seq_id blob not null);
            create table embeddings_queue (seq_id integer primary key, operation integer, topic text, id text, vector blob);
            insert into max_seq_id values ('vec-a', 2);
            insert into embeddings_queue values (3, 0, 'persistent://default/default/collection-a', '${METADATA_IDS[2]}', x'00');
        `]);
    }

    test('damage takes the collection out of search, its repair brings it back', async () => {
        expect(await sweep()).toEqual([['quarantine', 'quarantined']]);
        expect(await MemoryService.queryMemories(query)).toEqual(fenced);

        expect(await sweep()).toEqual([['quarantine', 'quarantined']]);
        expect(await isFenced(collection)).toBe(true);

        await repair();
        expect(await sweep()).toEqual([['unquarantine', 'unquarantined']]);
        expect(await isFenced(collection)).toBe(false);
        expect(await sweep()).toEqual([]);
    });

    test('a frozen store stays out of search until the freeze itself ends', async () => {
        await repair();
        await actuator.applyHeal({action: 'freeze', collection: 'mc-server', now});

        expect(await sweep()).toEqual([]);
        expect(await MemoryService.queryMemories(query)).toEqual(fenced);
        expect(await SummaryService.querySummaries(query)).toEqual(fenced);

        expect((await orchestrator.runFreezeReprobeCycleIfActive(now += 86_400_000)).map(({status}) => status)).toEqual(['unfrozen']);
        expect(await isFenced(collection)).toBe(false);
        expect(await isFenced(memoryCoreConfig.collections.session)).toBe(false);
    });

    // Nobody can tell what else is frozen, so nothing opens. The order matters: a freeze that rewrote the file first
    // would make it readable for the release that follows.
    for (const names of [['memory', 'session'], ['session', 'memory']]) {
        test(`an unreadable freeze file keeps every fence, checked in the order ${names.join(', ')}`, async () => {
            const {memory, session} = memoryCoreConfig.collections,
                  damaged           = '{"mc-server": {"frozenAt"',
                  recordsFile       = getFreezeRecordsFilePath(orchestrator.getFreezeRecordsDir()),
                  serviceId         = orchestrator.dataIntegrityServiceId;

            await quarantineCollection(session, {dir: fenceDir, now, reason: 'wipe'});
            await fs.outputFile(recordsFile, damaged);

            service.evidenceGatherer = async () => ({
                rows: assembleDataIntegrityEvidence({
                    diagnoses: [buildDimensionConsistencyDiagnosis({
                        observedAt: now,
                        samples   : [{collection: memory, expectedDimension: 4096, mismatchedVectorCount: 4}],
                        serviceId
                    })],
                    measuredCollections: interpretCoverageAudit({
                        collections: names.map(name => ({
                            extraInVectorCount    : 0,
                            missingFromVectorCount: 0,
                            name                  : memoryCoreConfig.collections[name],
                            ok                    : true
                        })),
                        observedAt: now,
                        serviceId
                    }).measuredCollections,
                    serviceId
                })
            });

            for (let run = 0; run < 2; run++) {
                expect(Object.fromEntries(await sweep())).toEqual({freeze: 'failed', unquarantine: 'failed'});
                expect(await fs.readFile(recordsFile, 'utf8')).toBe(damaged);
                expect([await isFenced(memory), await isFenced(session)]).toEqual([true, true]);
            }
        });
    }
});

/*
 * v13.1 release gate — the self-heal SOAK proof: the single-shot gate above proves ONE corruption
 * heals; this proves the immune system survives SUSTAINED operation — the "runs autonomously for weeks (~95%)"
 * bar. It drives N inject→detect→diagnose→HEAL cycles on an accelerated clock through the REAL `applyHeal`
 * dispatch (default bounds: 3 mutating runs / hour, 10-min cooldown), threading the anti-thrash ledger across
 * cycles, and asserts the three failure modes a single shot cannot surface:
 *   - CONVERGENCE     — every cycle resolves to a terminal (healed OR anti-thrash-contained), never stuck/escalate.
 *   - NO HOT-LOOP     — under continuous re-injection the executed heals are BOUNDED by the rate/cooldown gate
 *                       (they do NOT grow 1:1 with the cycle count); the anti-thrash demonstrably engages.
 *   - BOUNDED STATE   — the active anti-thrash working set (the windowed recentRuns) stays ≤ the per-window cap
 *                       across the whole run; old attempts age out, so it never grows with the cycle count.
 * Reuses the proven injector + pipeline above — no parallel harness.
 */
test.describe('v13.1 release gate — self-heal SOAK: N corruption+heal cycles survive sustained operation (#14165)', () => {
    test('N accelerated cycles converge, never hot-loop, and keep the anti-thrash working set bounded', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-corruption-soak-'));

        try {
            const CYCLES = 24,             // weeks in miniature
                  CYCLE_STEP_MS = 12 * 60 * 1000, // 12 min/cycle on the accelerated clock (> the 10-min cooldown)
                  WINDOW_MS     = 3600000,        // mirror DEFAULT_DISPATCH_BOUNDS.windowMs (the anti-thrash window)
                  ledger        = [];             // the heal-event ledger — append-only attempt log; the recentRuns source

            let healCount     = 0,
                deferCount    = 0,
                maxRecentRuns = 0;

            // The recentRuns projection: executed-attempt rows for this collection within the anti-thrash window.
            const recentRunsAt = now => ledger
                .filter(entry => entry.collection === 'neo-agent-memory' && now - entry.at < WINDOW_MS)
                .map(entry => ({action: entry.action, collection: entry.collection, at: entry.at}));

            for (let cycle = 0; cycle < CYCLES; cycle++) {
                const now = OBSERVED_AT + cycle * CYCLE_STEP_MS;

                // INJECT — the vector-loss (wal-stall) shape into a FRESH per-cycle store = sustained corruption pressure.
                const cycleDir = path.join(tmpDir, `cycle-${cycle}`);
                await fs.ensureDir(cycleDir);
                const snapshotPath = await injectMemoryCoreSnapshot(cycleDir, {writeVectorPickle: false});

                // DETECT + DIAGNOSE (the proven pipeline).
                const coverageResult = await auditChromaVectorCoverage({
                    snapshotPath, persistDir: cycleDir, collectionNames: ['neo-agent-memory'], sampleSize: 2, includeFullIds: true
                });
                const drifted = coverageResult.collections.find(collection => collection.name === 'neo-agent-memory');
                expect(drifted.ok).toBe(false); // every cycle's injection is seen — the detect never goes blind

                const decision = classifyDataIntegrityMode({
                    collection            : 'neo-agent-memory', rowCount: METADATA_IDS.length,
                    missingFromVectorCount: drifted.missingFromVectorCount, documentsPresentCount: drifted.missingFromVectorCount
                });
                expect(decision).toMatchObject({mode: 'wal-stall', terminalAction: 're-embed-missing', autonomous: true});

                const collection = mockCollection(Object.fromEntries(
                    METADATA_IDS.map(id => [id, {document: `surviving document for ${id} (cycle ${cycle})`, metadata: {kind: 'turn'}}])
                ));
                const reEmbedMissing = createReEmbedMissingHeal({
                    embedFn          : async documents => documents.map(() => DETERMINISTIC_VECTOR.slice()),
                    auditCoverage    : async ({evidence}) => ({missingVectorIds: evidence.missingVectorIds}),
                    expectedDimension: DETERMINISTIC_VECTOR.length
                });
                const healOperation = createReEmbedMissingHealOperation({
                    reEmbedMissing, getMemoryCollection: async () => collection, resolveMissingVectorIds: async () => [...METADATA_IDS]
                });

                maxRecentRuns = Math.max(maxRecentRuns, recentRunsAt(now).length);

                // HEAL — the REAL dispatch with the accumulating anti-thrash state (recordRun appends only on execute).
                const actuator = Neo.create(DataRecoveryActuatorService, {
                    healOperations  : {[decision.terminalAction]: healOperation},
                    recordRun       : async ({action, collection, at}) => { ledger.push({action, collection, at}); },
                    recentRunsReader: async () => recentRunsAt(now)
                });

                const outcome = await actuator.applyHeal({
                    action  : decision.terminalAction, collection: 'neo-agent-memory',
                    evidence: {missingVectorIds: [...METADATA_IDS]}, now
                });

                // CONVERGENCE — a terminal every cycle, never stuck/escalate/paged.
                expect(['healed', 'rate-limited', 'thrash-cooldown', 'deferred']).toContain(outcome.status);
                expect(outcome.status).not.toBe('escalated');

                if (outcome.status === 'healed') healCount++; else deferCount++;
            }

            // CONVERGENCE — every cycle accounted for (no stuck / errored cycle).
            expect(healCount + deferCount).toBe(CYCLES);

            // NO HOT-LOOP — the anti-thrash demonstrably engaged (some cycles deferred) AND the system still
            // healed (it is not wedged shut); the executed heals are strictly fewer than the cycles.
            expect(healCount).toBeGreaterThan(0);
            expect(deferCount).toBeGreaterThan(0);
            expect(healCount).toBeLessThan(CYCLES);

            // BOUNDED STATE — the active anti-thrash working set never exceeds the per-window cap across the run
            // (old attempts age out of the window on the accelerated clock — no monotonic growth with cycle count).
            expect(maxRecentRuns).toBeLessThanOrEqual(DEFAULT_DISPATCH_BOUNDS.maxRunsPerWindow);
        } finally {
            await fs.remove(tmpDir);
        }
    });
});

/**
 * End-to-end verification driving the REAL `Orchestrator.dataIntegrityEvidenceGatherer` +
 * `DataIntegrityDiagnosisService.gatherAndDiagnose` + `DataRecoveryActuatorService` + temp Chroma SQLite +
 * controlled 4-row collection doubles + real `MemoryService.queryMemories` serving fence.
 */
test.describe('release gate — unmeasured recovery inputs never collapse to zero (#3047)', () => {
    const collection        = memoryCoreConfig.collections.memory,
          sessionCollection = memoryCoreConfig.collections.session,
          expectedDim       = AiConfig.vectorDimension,
          wrongDim          = expectedDim === 512 ? 256 : 512,
          query             = {query: 'anything', nResults: 1},
          fenced            = {results: [], quarantined: true},
          fenceDir          = AiConfig.orchestrator.recoveryActuator.servingFenceDir,
          isFenced          = name => isCollectionQuarantined(name, {dir: fenceDir}),
          FOUR_IDS          = ['SENTINEL_ROW_ID_1', 'SENTINEL_ROW_ID_2', 'SENTINEL_ROW_ID_3', 'SENTINEL_ROW_ID_4'],
          GOOD_VEC          = Array.from({length: expectedDim}, (_, idx) => idx === 0 ? 0.987654321 : 0),
          BAD_VEC           = Array.from({length: wrongDim},    (_, idx) => idx === 0 ? 0.987654321 : 0);

    let tmpDir, now;

    test.beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-corruption-gate-3047-'));
        now    = OBSERVED_AT;
    });

    test.afterEach(async () => {
        await Promise.all([tmpDir, getQuarantineFilePath(fenceDir)].map(target => fs.remove(target)));
    });

    async function seedSqlite(dir, specs) {
        const sqlitePath = path.join(dir, 'chroma.sqlite3'),
              statements = [`
                  create table collections (
                      id text primary key,
                      name text not null,
                      dimension integer,
                      database_id text not null
                  );
                  create table segments (
                      id text primary key,
                      type text not null,
                      scope text not null,
                      collection text not null
                  );
                  create table embeddings (
                      id integer primary key,
                      segment_id text not null,
                      embedding_id text not null,
                      seq_id blob not null,
                      created_at timestamp not null default current_timestamp,
                      unique(segment_id, embedding_id)
                  );
              `];

        for (const spec of specs) {
            statements.push(`
                insert into collections (id, name, dimension, database_id) values
                    ('${spec.collectionId}', '${spec.name}', ${expectedDim}, 'db-a');
                insert into segments (id, type, scope, collection) values
                    ('${spec.metaSegId}', 'urn:chroma:segment/metadata/sqlite', 'METADATA', '${spec.collectionId}'),
                    ('${spec.vecSegId}',  'urn:chroma:segment/vector/hnsw-local-persisted', 'VECTOR', '${spec.collectionId}');
            `);
            if (spec.ids.length > 0) {
                const values = spec.ids.map(id => `('${spec.metaSegId}', '${id}', x'01')`).join(',\n');
                statements.push(`insert into embeddings (segment_id, embedding_id, seq_id) values ${values};`);
            }
        }

        await execFileAsync('sqlite3', [sqlitePath, statements.join('\n')]);

        for (const spec of specs) {
            if (spec.writeVectorPickle) {
                await writeVectorIndexPickle(path.join(dir, spec.vecSegId), spec.pickleIds ?? spec.ids);
            }
        }

        return sqlitePath;
    }

    function createSweepHarness({
        snapshotPath,
        storageRouter,
        kbGatherer              = async () => ({status: 'clean'}),
        reEmbedMissingOverride  = null,
        defragOverride          = null,
        embedFn                 = null,
        coverageSampleSize      = 100
    }) {
        const orchestrator = Object.create(Orchestrator.prototype, {
            dataDir                           : {value: tmpDir},
            dataIntegrityStorageRouter        : {value: storageRouter},
            dataIntegrityCoverageGatherer     : {
                value: ({
                    collectionNames = [collection, sessionCollection],
                    sampleSize      = coverageSampleSize,
                    includeFullIds  = false
                } = {}) => auditChromaVectorCoverage({
                    snapshotPath,
                    persistDir: path.dirname(snapshotPath),
                    collectionNames,
                    sampleSize,
                    includeFullIds
                })
            },
            dataIntegrityKbDeadElementGatherer: {value: kbGatherer},
            ...(embedFn ? {dataIntegrityEmbedFn: {value: embedFn}} : {}),
            probeFrozenCollectionHealth       : {value: async () => ({dimensionConsistent: true, embedderHealthy: true})}
        });

        const actuator = orchestrator.beforeSetDataRecoveryActuatorService(null);
        if (reEmbedMissingOverride) actuator.healOperations['re-embed-missing'] = reEmbedMissingOverride;
        if (defragOverride)         actuator.healOperations.defrag              = defragOverride;
        Object.defineProperty(orchestrator, 'dataRecoveryActuatorService', {value: actuator});

        const service = orchestrator.beforeSetDataIntegrityDiagnosisService(null);
        return {orchestrator, actuator, service};
    }

    function makeControlledRouter({memoryCollection, summaryCollection}) {
        return {
            ready               : async () => {},
            getMemoryCollection : async () => typeof memoryCollection  === 'function' ? memoryCollection()  : memoryCollection,
            getSummaryCollection: async () => typeof summaryCollection === 'function' ? summaryCollection() : summaryCollection
        };
    }

    const emptyCollection = name => ({
        name,
        get: async () => ({ids: [], documents: [], metadatas: [], embeddings: []})
    });

    test('coverage gaps with intact text and complete split turns classify as wal-stall, contain on failed/unavailable repair from a clean start, and release only after verified recovery', async () => {
        for (const [label, rowBuilder] of [
            ['intact text',         id => ({document: `SENTINEL_SECRET_DOC_TEXT ${id}`, metadata: {kind: 'note'}})],
            ['complete split turn', () => ({document: null, metadata: {type: 'agent-interaction', prompt: 'SENTINEL_PROMPT_SECRET', thought: 't', response: 'r'}})]
        ]) {
            const caseDir = path.join(tmpDir, label.replaceAll(' ', '-'));
            await fs.ensureDir(caseDir);
            await fs.remove(getQuarantineFilePath(fenceDir));

            const snapshotPath = await seedSqlite(caseDir, [{
                      collectionId     : 'col-mem',
                      name             : collection,
                      metaSegId        : 'meta-mem',
                      vecSegId         : 'vec-mem',
                      ids              : FOUR_IDS,
                      writeVectorPickle: false
                  }]),
                  upsertCalls  = [],
                  memDouble    = {
                      name  : collection,
                      get   : async ({ids, include = []}) => {
                          if (!ids) return {ids: []};
                          if (include.includes('embeddings')) return {ids, embeddings: ids.map(() => GOOD_VEC)};
                          return {
                              ids,
                              documents: ids.map(id => rowBuilder(id).document),
                              metadatas: ids.map(id => rowBuilder(id).metadata)
                          };
                      },
                      upsert: async recordSet => { upsertCalls.push(recordSet); }
                  },
                  // Clean start (NO preinstalled fence, NO successful repair stub): real `re-embed-missing`
                  // runs the live second SQLite coverage audit and fails on embedder outage -> fallback quarantine!
                  {orchestrator, actuator, service} = createSweepHarness({
                      snapshotPath,
                      storageRouter: makeControlledRouter({memoryCollection: memDouble, summaryCollection: emptyCollection(sessionCollection)}),
                      embedFn      : async () => { throw new Error('embedder unavailable'); }
                  });

            try {
                expect(await isFenced(collection)).toBe(false);

                const failedDecision = await service.gatherAndDiagnose({observedAt: now += 3_600_000});

                expect(failedDecision.status).toBe('unresolved');
                expect(failedDecision.status).not.toBe('healed');
                expect(failedDecision.classifications).toEqual([
                    expect.objectContaining({collection, mode: 'wal-stall', terminalAction: 're-embed-missing'})
                ]);
                expect(failedDecision.heals).toEqual([
                    expect.objectContaining({
                        collection,
                        action     : 're-embed-missing',
                        mode       : 'wal-stall',
                        outcome    : expect.objectContaining({status: 'failed'}),
                        containment: expect.objectContaining({action: 'quarantine', status: 'quarantined'})
                    })
                ]);
                expect(failedDecision.probes.documentPresence).toEqual({status: 'ok'});
                expect(upsertCalls).toHaveLength(0);
                expect(await isFenced(collection)).toBe(true);
                expect(await MemoryService.queryMemories(query)).toEqual(fenced);

                // Repeat sweep while gap remains still keeps the fence closed (no premature release).
                await service.gatherAndDiagnose({observedAt: now += 3_600_000});
                expect(await isFenced(collection)).toBe(true);
                expect(await MemoryService.queryMemories(query)).toEqual(fenced);

                // Privacy: probes and classifications carry zero row ids; full decision & persisted heal
                // ledger carry zero source text, metadata payloads, or raw vectors.
                const ledgerDir  = orchestrator.getHealLedgerDir(),
                      ledgerDump = await fs.pathExists(ledgerDir)
                          ? (await Promise.all((await fs.readdir(ledgerDir)).map(f => fs.readFile(path.join(ledgerDir, f), 'utf8')))).join('\n')
                          : '',
                      dumped     = `${JSON.stringify(failedDecision)}\n${ledgerDump}`;

                expect(JSON.stringify({
                    classifications: failedDecision.classifications,
                    probes         : failedDecision.probes
                })).not.toContain('SENTINEL_ROW_ID_');
                expect(dumped).not.toContain('SENTINEL_SECRET_DOC_TEXT');
                expect(dumped).not.toContain('SENTINEL_PROMPT_SECRET');
                expect(dumped).not.toContain('0.987654321');

                // Once vectors are verified recovered on disk, the next clean audit lifts the fence.
                await writeVectorIndexPickle(path.join(caseDir, 'vec-mem'), FOUR_IDS);
                const recoveredDecision = await service.gatherAndDiagnose({observedAt: now += 3_600_000});
                expect(recoveredDecision.status).toBe('clean');
                expect(recoveredDecision.heals).toContainEqual(expect.objectContaining({
                    collection,
                    action : 'unquarantine',
                    outcome: {status: 'unquarantined'}
                }));
                expect(await isFenced(collection)).toBe(false);
            } finally {
                service.destroy();
                actuator.destroy();
            }
        }

        // Surviving-source gap on sessions collection: real `re-embed-missing` returns `no-op` -> contained from clean start!
        const sessDir = path.join(tmpDir, 'wal-stall-sessions-noop');
        await fs.ensureDir(sessDir);
        await fs.remove(getQuarantineFilePath(fenceDir));

        const sessSnapshot = await seedSqlite(sessDir, [{
                  collectionId     : 'col-sess',
                  name             : sessionCollection,
                  metaSegId        : 'meta-sess',
                  vecSegId         : 'vec-sess',
                  ids              : ['sess-1', 'sess-2'],
                  writeVectorPickle: false
              }]),
              sessHarness  = createSweepHarness({
                  snapshotPath : sessSnapshot,
                  storageRouter: makeControlledRouter({
                      memoryCollection : emptyCollection(collection),
                      summaryCollection: {
                          name: sessionCollection,
                          get : async ({ids, include = []}) => {
                              if (!ids) return {ids: []};
                              if (include.includes('embeddings')) return {ids, embeddings: ids.map(() => GOOD_VEC)};
                              return {ids, documents: ids.map(() => 'intact session summary'), metadatas: ids.map(() => ({kind: 'summary'}))};
                          }
                      }
                  })
              });

        try {
            expect(await isFenced(sessionCollection)).toBe(false);
            const sessDecision = await sessHarness.service.gatherAndDiagnose({observedAt: now += 3_600_000});

            expect(sessDecision.status).toBe('unresolved');
            expect(sessDecision.classifications).toEqual([
                expect.objectContaining({collection: sessionCollection, mode: 'wal-stall', terminalAction: 're-embed-missing'})
            ]);
            expect(sessDecision.heals).toEqual([
                expect.objectContaining({
                    collection : sessionCollection,
                    action     : 're-embed-missing',
                    outcome    : expect.objectContaining({status: 'no-op'}),
                    containment: expect.objectContaining({action: 'quarantine', status: 'quarantined'})
                })
            ]);
            expect(await isFenced(sessionCollection)).toBe(true);
            expect(await SummaryService.querySummaries(query)).toEqual(fenced);
        } finally {
            sessHarness.service.destroy();
            sessHarness.actuator.destroy();
        }
    });

    test('absent text and partial turn metadata classify as wipe, quarantine, and block MemoryService.queryMemories', async () => {
        for (const [label, rowBuilder] of [
            ['absent text',           () => ({document: null, metadata: {kind: 'note'}})],
            ['partial turn metadata', id => id === FOUR_IDS[3]
                ? {document: null, metadata: {type: 'agent-interaction', prompt: 'SENTINEL_PROMPT_SECRET', thought: 't'}}
                : {document: `SENTINEL_SECRET_DOC_TEXT ${id}`, metadata: {kind: 'note'}}]
        ]) {
            const caseDir = path.join(tmpDir, label.replaceAll(' ', '-'));
            await fs.ensureDir(caseDir);
            await fs.remove(getQuarantineFilePath(fenceDir));

            const snapshotPath = await seedSqlite(caseDir, [{
                      collectionId     : 'col-mem',
                      name             : collection,
                      metaSegId        : 'meta-mem',
                      vecSegId         : 'vec-mem',
                      ids              : FOUR_IDS,
                      writeVectorPickle: false
                  }]),
                  memDouble    = {
                      name: collection,
                      get : async ({ids, include = []}) => {
                          if (!ids) return {ids: []};
                          if (include.includes('embeddings')) return {ids, embeddings: ids.map(() => GOOD_VEC)};
                          return {
                              ids,
                              documents: ids.map(id => rowBuilder(id).document),
                              metadatas: ids.map(id => rowBuilder(id).metadata)
                          };
                      }
                  },
                  {actuator, service} = createSweepHarness({
                      snapshotPath,
                      storageRouter: makeControlledRouter({memoryCollection: memDouble, summaryCollection: emptyCollection(sessionCollection)})
                  });

            try {
                const decision = await service.gatherAndDiagnose({observedAt: now += 3_600_000});

                expect(decision.status).toBe('healed');
                expect(decision.classifications).toEqual([
                    expect.objectContaining({collection, mode: 'wipe', terminalAction: 'quarantine'})
                ]);
                expect(decision.heals).toEqual([
                    expect.objectContaining({collection, action: 'quarantine', outcome: expect.objectContaining({status: 'quarantined'})})
                ]);
                expect(await isFenced(collection)).toBe(true);
                expect(await MemoryService.queryMemories(query)).toEqual(fenced);
            } finally {
                service.destroy();
                actuator.destroy();
            }
        }
    });

    test('failed read, omitted row, duplicate/foreign reply, and bounded sample < missing settle as unverified containment (NOT wipe, NOT wal-stall)', async () => {
        const cases = [
            {
                label     : 'failed-read',
                ids       : FOUR_IDS,
                sampleSize: 100,
                docReply  : async () => { throw new Error('chroma read timeout'); }
            },
            {
                label     : 'omitted-row',
                ids       : FOUR_IDS,
                sampleSize: 100,
                docReply  : async ({ids}) => ({ids: ids.slice(0, 3), documents: ['t1', 't2', 't3'], metadatas: [{}, {}, {}]})
            },
            {
                label     : 'duplicate-reply',
                ids       : FOUR_IDS,
                sampleSize: 100,
                docReply  : async ({ids}) => ({ids: [ids[0], ids[0], ids[1], ids[2]], documents: ['t1', null, 't2', 't3'], metadatas: [{}, {}, {}, {}]})
            },
            {
                label     : 'foreign-reply',
                ids       : FOUR_IDS,
                sampleSize: 100,
                docReply  : async ({ids}) => ({ids: [ids[0], ids[1], ids[2], 'foreign-row'], documents: ['t1', 't2', 't3', null], metadatas: [{}, {}, {}, {}]})
            },
            {
                label     : 'missing-metadata-with-null-doc',
                ids       : FOUR_IDS,
                sampleSize: 100,
                docReply  : async ({ids}) => ({ids, documents: ids.map(() => null)})
            },
            {
                label     : 'malformed-numeric-doc',
                ids       : FOUR_IDS,
                sampleSize: 100,
                docReply  : async ({ids}) => ({ids, documents: ids.map(() => 12345), metadatas: ids.map(() => ({kind: 'note'}))})
            },
            {
                label     : 'bounded-sample',
                ids       : Array.from({length: 105}, (_, idx) => `BOUNDED_ID_${idx}`),
                sampleSize: 100,
                docReply  : async ({ids}) => ({ids, documents: ids.map(() => 'intact text'), metadatas: ids.map(() => ({}))})
            }
        ];

        for (const scenario of cases) {
            const caseDir = path.join(tmpDir, scenario.label);
            await fs.ensureDir(caseDir);
            await fs.remove(getQuarantineFilePath(fenceDir));

            const snapshotPath = await seedSqlite(caseDir, [{
                      collectionId     : 'col-mem',
                      name             : collection,
                      metaSegId        : 'meta-mem',
                      vecSegId         : 'vec-mem',
                      ids              : scenario.ids,
                      writeVectorPickle: false
                  }]),
                  memDouble    = {
                      name: collection,
                      get : async ({ids, include = []}) => {
                          if (!ids) return {ids: []};
                          if (include.includes('embeddings')) return {ids, embeddings: []};
                          return scenario.docReply({ids});
                      }
                  },
                  {actuator, service} = createSweepHarness({
                      snapshotPath,
                      coverageSampleSize: scenario.sampleSize,
                      storageRouter     : makeControlledRouter({memoryCollection: memDouble, summaryCollection: emptyCollection(sessionCollection)})
                  });

            try {
                const decision = await service.gatherAndDiagnose({observedAt: now += 3_600_000});

                expect(decision.classifications).toEqual([
                    expect.objectContaining({collection, mode: 'coverage-gap-unverified', terminalAction: 'quarantine'})
                ]);
                expect(decision.classifications[0].mode).not.toBe('wipe');
                expect(decision.classifications[0].mode).not.toBe('wal-stall');
                expect(await isFenced(collection)).toBe(true);
                expect(await MemoryService.queryMemories(query)).toEqual(fenced);
            } finally {
                service.destroy();
                actuator.destroy();
            }
        }
    });

    test('dimension mismatches classify 1/4 targeted (deferred, unresolved, fence preserved), 2/4 & 4/4 systemic (freeze), and short 1-of-4 incomplete (NOT dimension-targeted)', async () => {
        const snapshotPath = await seedSqlite(tmpDir, [{
            collectionId     : 'col-mem',
            name             : collection,
            metaSegId        : 'meta-mem',
            vecSegId         : 'vec-mem',
            ids              : FOUR_IDS,
            writeVectorPickle: true
        }]);

        // 1/4 wrong dimension from a CLEAN unfenced start (NO preinstalled fence, NO repair stub) ->
        // dimension-targeted -> re-embed-rows deferred + fallback quarantine containment -> releases ONLY after verified clean!
        await fs.remove(getQuarantineFilePath(fenceDir));
        expect(await isFenced(collection)).toBe(false);

        let oneOfFourVectors = [BAD_VEC, GOOD_VEC, GOOD_VEC, GOOD_VEC];
        const oneOfFour = createSweepHarness({
            snapshotPath,
            storageRouter: makeControlledRouter({
                memoryCollection : {
                    name: collection,
                    get : async ({ids}) => !ids
                        ? {ids: FOUR_IDS}
                        : {ids, embeddings: oneOfFourVectors}
                },
                summaryCollection: emptyCollection(sessionCollection)
            })
        });

        try {
            const decision = await oneOfFour.service.gatherAndDiagnose({observedAt: now += 3_600_000});
            expect(decision.status).toBe('deferred');
            expect(decision.status).not.toBe('healed');
            expect(decision.classifications).toEqual([
                expect.objectContaining({collection, mode: 'dimension-targeted', terminalAction: 're-embed-rows'})
            ]);
            expect(decision.heals).toEqual([
                expect.objectContaining({
                    collection,
                    action     : 're-embed-rows',
                    outcome    : expect.objectContaining({status: 'deferred'}),
                    containment: expect.objectContaining({action: 'quarantine', status: 'quarantined'})
                })
            ]);
            expect(await isFenced(collection)).toBe(true);
            expect(await MemoryService.queryMemories(query)).toEqual(fenced);

            // Repeat sweep while 1/4 mismatch remains -> stays contained!
            await oneOfFour.service.gatherAndDiagnose({observedAt: now += 3_600_000});
            expect(await isFenced(collection)).toBe(true);
            expect(await MemoryService.queryMemories(query)).toEqual(fenced);

            // Once all 4 vectors verify at expectedDim, the clean audit releases the fence.
            oneOfFourVectors = [GOOD_VEC, GOOD_VEC, GOOD_VEC, GOOD_VEC];
            const cleanDecision = await oneOfFour.service.gatherAndDiagnose({observedAt: now += 3_600_000});
            expect(cleanDecision.status).toBe('clean');
            expect(cleanDecision.heals).toContainEqual(expect.objectContaining({
                collection,
                action : 'unquarantine',
                outcome: {status: 'unquarantined'}
            }));
            expect(await isFenced(collection)).toBe(false);
        } finally {
            oneOfFour.service.destroy();
            oneOfFour.actuator.destroy();
        }

        // 2/4, 4/4 wrong, and short 1-of-4 embedding reply -> dimension-systemic -> freeze (NEVER dimension-targeted)
        for (const [label, embeddingReply, expectIncompleteProbe] of [
            ['2-of-4',      ids => ({ids, embeddings: [BAD_VEC, BAD_VEC, GOOD_VEC, GOOD_VEC]}), false],
            ['4-of-4',      ids => ({ids, embeddings: [BAD_VEC, BAD_VEC, BAD_VEC, BAD_VEC]}),   false],
            ['short-1-of-4', ids => ({ids: [ids[0]], embeddings: [BAD_VEC]}),                   true]
        ]) {
            await fs.remove(getQuarantineFilePath(fenceDir));
            const harness = createSweepHarness({
                snapshotPath,
                storageRouter: makeControlledRouter({
                    memoryCollection : {
                        name: collection,
                        get : async ({ids}) => !ids ? {ids: FOUR_IDS} : embeddingReply(ids)
                    },
                    summaryCollection: emptyCollection(sessionCollection)
                })
            });

            try {
                const decision = await harness.service.gatherAndDiagnose({observedAt: now += 3_600_000});

                expect(decision.classifications, label).toEqual([
                    expect.objectContaining({collection, mode: 'dimension-systemic', terminalAction: 'freeze'})
                ]);
                expect(decision.heals, label).toEqual([
                    expect.objectContaining({collection, action: 'freeze', outcome: expect.objectContaining({status: 'frozen'})})
                ]);
                expect(await isFenced(collection)).toBe(true);
                expect(await MemoryService.queryMemories(query)).toEqual(fenced);

                if (expectIncompleteProbe) {
                    expect(decision.probes.dimensions).toMatchObject({
                        status               : 'probe-unavailable',
                        incompleteCollections: [collection]
                    });
                }

                // Privacy: freeze records, fence file, heal ledger, and decision carry zero ids/vectors.
                const filesToCheck = [
                    getQuarantineFilePath(fenceDir),
                    getFreezeRecordsFilePath(harness.orchestrator.getFreezeRecordsDir())
                ];
                let persisted = JSON.stringify(decision);
                for (const file of filesToCheck) {
                    if (await fs.pathExists(file)) persisted += `\n${await fs.readFile(file, 'utf8')}`;
                }
                expect(persisted).not.toContain('SENTINEL_ROW_ID_');
                expect(persisted).not.toContain('0.987654321');
            } finally {
                harness.service.destroy();
                harness.actuator.destroy();
            }
        }
    });

    test('healthy sibling collection and independent KB store-bloat survive a failed probe on collection A', async () => {
        const snapshotPath = await seedSqlite(tmpDir, [
            {
                collectionId     : 'col-mem',
                name             : collection,
                metaSegId        : 'meta-mem',
                vecSegId         : 'vec-mem',
                ids              : FOUR_IDS,
                writeVectorPickle: true
            },
            {
                collectionId     : 'col-sess',
                name             : sessionCollection,
                metaSegId        : 'meta-sess',
                vecSegId         : 'vec-sess',
                ids              : ['sess-1', 'sess-2'],
                writeVectorPickle: true
            }
        ]);

        // Pre-fence both collections: only the healthy sibling may lift; the failed collection stays fenced.
        await quarantineCollection(collection,        {dir: fenceDir, now, reason: 'prior-a'});
        await quarantineCollection(sessionCollection, {dir: fenceDir, now, reason: 'prior-b'});

        const defragCalls = [],
              harness     = createSweepHarness({
                  snapshotPath,
                  storageRouter: makeControlledRouter({
                      memoryCollection : () => { throw new Error('memory collection offline'); },
                      summaryCollection: {
                          name: sessionCollection,
                          get : async ({ids}) => !ids
                              ? {ids: ['sess-1', 'sess-2']}
                              : {ids, embeddings: [GOOD_VEC, GOOD_VEC]}
                      }
                  }),
                  kbGatherer: async observedAt => ({
                      status   : 'bloated',
                      diagnosis: {
                          recoveryClass: 'data-integrity',
                          observedAt,
                          evidenceFacts: [{
                              type            : 'store-bloat',
                              signal          : 'dead-elements',
                              collection      : kbConfig.collectionName,
                              hnswOccupancy   : 250_000,
                              liveCount       : 80_000,
                              deadElementCount: 170_000,
                              deadFraction    : 0.68
                          }]
                      }
                  }),
                  defragOverride: async call => {
                      defragCalls.push(call);
                      return {status: 'healed', detail: {collection: call.collection}};
                  }
              });

        try {
            const decision = await harness.service.gatherAndDiagnose({observedAt: now += 3_600_000});

            expect(decision.probes.dimensions).toMatchObject({
                status           : 'probe-unavailable',
                failedCollections: [collection]
            });
            // Failed collection A stays fenced; healthy sibling B lifts its fence!
            expect(await isFenced(collection)).toBe(true);
            expect(await isFenced(sessionCollection)).toBe(false);
            expect(decision.heals).toContainEqual(expect.objectContaining({
                collection: sessionCollection,
                action    : 'unquarantine',
                outcome   : {status: 'unquarantined'}
            }));
            // Independent KB store-bloat survived and routed to defrag!
            expect(decision.classifications).toContainEqual(expect.objectContaining({
                collection    : kbConfig.collectionName,
                mode          : 'store-bloat',
                terminalAction: 'defrag'
            }));
            expect(defragCalls).toHaveLength(1);
            expect(defragCalls[0].collection).toBe(kbConfig.collectionName);
        } finally {
            harness.service.destroy();
            harness.actuator.destroy();
        }
    });

    test('duplicate original dimension id list and mismatched collection handle stay incomplete, preserve affected fence, and process healthy sibling', async () => {
        const snapshotPath = await seedSqlite(tmpDir, [
            {
                collectionId     : 'col-mem',
                name             : collection,
                metaSegId        : 'meta-mem',
                vecSegId         : 'vec-mem',
                ids              : ['A', 'B'],
                writeVectorPickle: true
            },
            {
                collectionId     : 'col-sess',
                name             : sessionCollection,
                metaSegId        : 'meta-sess',
                vecSegId         : 'vec-sess',
                ids              : ['sess-1', 'sess-2'],
                writeVectorPickle: true
            }
        ]);

        const scenarios = [
            {
                label        : 'duplicate-list-A-A-B',
                expectedError: `${collection}: invalid-id-list`,
                memoryDouble : {
                    name: collection,
                    get : async ({ids}) => !ids
                        ? {ids: ['A', 'A', 'B']}
                        : {ids, embeddings: ids.map(() => GOOD_VEC)}
                }
            },
            {
                label        : 'mismatched-handle-named-for-sessions',
                expectedError: `${collection}: collection-mismatch`,
                memoryDouble : {
                    name: sessionCollection,
                    get : async ({ids}) => !ids
                        ? {ids: ['A', 'B']}
                        : {ids, embeddings: ids.map(() => GOOD_VEC)}
                }
            }
        ];

        for (const scenario of scenarios) {
            await fs.remove(getQuarantineFilePath(fenceDir));
            await quarantineCollection(collection,        {dir: fenceDir, now, reason: 'prior-mem'});
            await quarantineCollection(sessionCollection, {dir: fenceDir, now, reason: 'prior-sess'});

            const harness = createSweepHarness({
                snapshotPath,
                storageRouter: makeControlledRouter({
                    memoryCollection : scenario.memoryDouble,
                    summaryCollection: {
                        name: sessionCollection,
                        get : async ({ids}) => !ids
                            ? {ids: ['sess-1', 'sess-2']}
                            : {ids, embeddings: [GOOD_VEC, GOOD_VEC]}
                    }
                })
            });

            try {
                const decision = await harness.service.gatherAndDiagnose({observedAt: now += 3_600_000});

                expect(decision.status, scenario.label).toBe('probe-unavailable');
                expect(decision.probes.dimensions, scenario.label).toMatchObject({
                    status               : 'probe-unavailable',
                    probeError           : scenario.expectedError,
                    incompleteCollections: [collection]
                });
                // Affected collection fence stays closed; healthy sibling lifts its fence!
                expect(await isFenced(collection), scenario.label).toBe(true);
                expect(await MemoryService.queryMemories(query), scenario.label).toEqual(fenced);
                expect(await isFenced(sessionCollection), scenario.label).toBe(false);
                expect(decision.heals, scenario.label).toContainEqual(expect.objectContaining({
                    collection: sessionCollection,
                    action    : 'unquarantine',
                    outcome   : {status: 'unquarantined'}
                }));
            } finally {
                harness.service.destroy();
                harness.actuator.destroy();
            }
        }
    });

    test('preserves unresolved aggregate status for 1/4 targeted deferred + sibling quarantined AND for short clean-looking reply with no verified row', async () => {
        // Case 1: 1/4 targeted deferred on memory + wipe quarantined on sessions -> status === 'deferred' (NOT 'healed')
        const mixedDir = path.join(tmpDir, 'mixed-deferred-and-quarantined');
        await fs.ensureDir(mixedDir);
        await fs.remove(getQuarantineFilePath(fenceDir));

        const mixedSnapshot = await seedSqlite(mixedDir, [
                  {
                      collectionId     : 'col-mem',
                      name             : collection,
                      metaSegId        : 'meta-mem',
                      vecSegId         : 'vec-mem',
                      ids              : FOUR_IDS,
                      writeVectorPickle: true
                  },
                  {
                      collectionId     : 'col-sess',
                      name             : sessionCollection,
                      metaSegId        : 'meta-sess',
                      vecSegId         : 'vec-sess',
                      ids              : ['sess-1', 'sess-2'],
                      writeVectorPickle: false
                  }
              ]),
              mixedHarness  = createSweepHarness({
                  snapshotPath : mixedSnapshot,
                  storageRouter: makeControlledRouter({
                      memoryCollection : {
                          name: collection,
                          get : async ({ids}) => !ids
                              ? {ids: FOUR_IDS}
                              : {ids, embeddings: [BAD_VEC, GOOD_VEC, GOOD_VEC, GOOD_VEC]}
                      },
                      summaryCollection: {
                          name: sessionCollection,
                          get : async ({ids, include = []}) => {
                              if (!ids) return {ids: []};
                              if (include.includes('embeddings')) return {ids, embeddings: []};
                              return {ids, documents: ids.map(() => null), metadatas: ids.map(() => ({kind: 'summary'}))};
                          }
                      }
                  })
              });

        try {
            const decision = await mixedHarness.service.gatherAndDiagnose({observedAt: now += 3_600_000});

            expect(decision.status).toBe('deferred');
            expect(decision.status).not.toBe('healed');
            expect(await isFenced(collection)).toBe(true);
            expect(await isFenced(sessionCollection)).toBe(true);
        } finally {
            mixedHarness.service.destroy();
            mixedHarness.actuator.destroy();
        }

        // Case 2: short clean-looking reply (1 of 4 valid vectors, 0 mismatched) + no verified row -> probe-unavailable (NOT 'clean')
        const shortDir = path.join(tmpDir, 'short-clean-looking');
        await fs.ensureDir(shortDir);
        await fs.remove(getQuarantineFilePath(fenceDir));
        await quarantineCollection(collection, {dir: fenceDir, now, reason: 'prior-fence'});

        const shortSnapshot = await seedSqlite(shortDir, [{
                  collectionId     : 'col-mem',
                  name             : collection,
                  metaSegId        : 'meta-mem',
                  vecSegId         : 'vec-mem',
                  ids              : FOUR_IDS,
                  writeVectorPickle: true
              }]),
              shortHarness  = createSweepHarness({
                  snapshotPath : shortSnapshot,
                  storageRouter: makeControlledRouter({
                      memoryCollection : {
                          name: collection,
                          get : async ({ids}) => !ids
                              ? {ids: FOUR_IDS}
                              : {ids: [ids[0]], embeddings: [GOOD_VEC]}
                      },
                      summaryCollection: emptyCollection(sessionCollection)
                  })
              });

        try {
            const decision = await shortHarness.service.gatherAndDiagnose({observedAt: now += 3_600_000});

            expect(decision.status).toBe('probe-unavailable');
            expect(decision.status).not.toBe('clean');
            expect(decision.probes.dimensions).toMatchObject({
                status               : 'probe-unavailable',
                incompleteCollections: [collection]
            });
            expect(await isFenced(collection)).toBe(true);
        } finally {
            shortHarness.service.destroy();
            shortHarness.actuator.destroy();
        }
    });

    test('keeps thrown synthetic source markers out of decision diagnostic records on both probes', async () => {
        const MARKER   = 'SYNTHETIC_PROVIDER_LEAK_MARKER_8842',
              leakDir  = path.join(tmpDir, 'provider-error-sanitization');
        await fs.ensureDir(leakDir);
        await fs.remove(getQuarantineFilePath(fenceDir));

        const leakSnapshot = await seedSqlite(leakDir, [{
                  collectionId     : 'col-mem',
                  name             : collection,
                  metaSegId        : 'meta-mem',
                  vecSegId         : 'vec-mem',
                  ids              : FOUR_IDS,
                  writeVectorPickle: false
              }]),
              leakHarness  = createSweepHarness({
                  snapshotPath : leakSnapshot,
                  storageRouter: makeControlledRouter({
                      memoryCollection : {
                          name: collection,
                          get : async () => { throw new Error(`provider failed while reading ${MARKER}`); }
                      },
                      summaryCollection: emptyCollection(sessionCollection)
                  })
              });

        try {
            const decision = await leakHarness.service.gatherAndDiagnose({observedAt: now += 3_600_000});

            expect(decision.probes.documentPresence).toMatchObject({
                status    : 'probe-unavailable',
                probeError: `${collection}: read-failed`
            });
            expect(decision.probes.dimensions).toMatchObject({
                status    : 'probe-unavailable',
                probeError: `${collection}: read-failed`
            });
            expect(JSON.stringify(decision)).not.toContain(MARKER);
            expect(await isFenced(collection)).toBe(true);
        } finally {
            leakHarness.service.destroy();
            leakHarness.actuator.destroy();
        }
    });
});
