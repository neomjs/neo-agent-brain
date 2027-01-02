import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import {mkdtemp, rm}  from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';
import {
    createLmsModelLaneStore,
    LMS_MODEL_LANE_DECISIONS_FILENAME,
    LMS_MODEL_LANE_OBSERVED_FILENAME,
    partitionLmsModelsByLaneDecision
} from '../../../../../../ai/services/graph/lmsModelLaneStore.mjs';

test.describe('lmsModelLaneStore — durable host-edge operator lane decisions and residency snapshot', () => {
    let stateDir;

    test.beforeEach(async () => {
        stateDir = await mkdtemp(path.join(os.tmpdir(), 'neo-lms-model-lane-store-'));
    });

    test.afterEach(async () => {
        await rm(stateDir, {recursive: true, force: true});
    });

    test('AC-3: missing record means both lanes are on with revision 0 and healthy record status', async () => {
        const store = createLmsModelLaneStore({stateDir});
        const sync  = store.readDecisionsSync();
        const async = await store.readDecisions();

        for (const result of [sync, async]) {
            expect(result.ok).toBe(true);
            expect(result.exists).toBe(false);
            expect(result.brokenRecord).toBe(false);
            expect(result.recordError).toBeNull();
            expect(result.recordHealth).toEqual({status: 'ok', error: null});
            expect(result.revision).toBe(0);
            expect(result.lanes.embedding).toEqual({enabled: true, updatedBy: null, updatedAt: null, reason: null, revision: 0});
            expect(result.lanes.chat).toEqual({enabled: true, updatedBy: null, updatedAt: null, reason: null, revision: 0});
            expect(result.history).toEqual([]);
        }
    });

    test('atomic write persists decisions across restarts with monotonic CAS revision and append-only history', async () => {
        let   tick  = Date.UTC(2026, 11, 18, 14, 18, 0);
        const store = createLmsModelLaneStore({stateDir, now: () => tick});

        const first = await store.setLane({
            lane            : 'chat',
            enabled         : false,
            updatedBy       : 'owner:github:42',
            reason          : 'Drawing film frames',
            expectedRevision: 0
        });

        expect(first.ok).toBe(true);
        expect(first.changed).toBe(true);
        expect(first.revision).toBe(1);
        expect(first.entry).toEqual({
            enabled  : false,
            updatedBy: 'owner:github:42',
            updatedAt: '2026-12-18T14:18:00.000Z',
            reason   : 'Drawing film frames',
            revision : 1
        });

        // Stale CAS expectedRevision is refused without mutating disk state.
        const conflict = await store.setLane({
            lane            : 'embedding',
            enabled         : false,
            updatedBy       : 'owner:github:42',
            expectedRevision: 0
        });

        expect(conflict).toMatchObject({
            ok              : false,
            status          : 'conflict',
            refused         : 'revision-conflict',
            code            : 'revision-conflict',
            currentRevision : 1,
            expectedRevision: 0
        });

        tick += 13 * 60 * 1000;
        const second = await store.setLane({
            lane            : 'chat',
            enabled         : true,
            updatedBy       : 'owner:github:42',
            reason          : 'Renders complete',
            expectedRevision: 1
        });

        expect(second.ok).toBe(true);
        expect(second.changed).toBe(true);
        expect(second.revision).toBe(2);
        expect(second.history).toHaveLength(2);
        expect(second.history[0]).toMatchObject({revision: 1, lane: 'chat', from: true, to: false, updatedBy: 'owner:github:42', reason: 'Drawing film frames'});
        expect(second.history[1]).toMatchObject({revision: 2, lane: 'chat', from: false, to: true, updatedBy: 'owner:github:42', reason: 'Renders complete'});

        // Fresh store instance (simulated restart) reads persisted file cleanly, with no leftover .tmp files.
        const restarted = createLmsModelLaneStore({stateDir});
        const persisted = restarted.readDecisionsSync();

        expect(persisted.ok).toBe(true);
        expect(persisted.exists).toBe(true);
        expect(persisted.revision).toBe(2);
        expect(persisted.lanes.chat.enabled).toBe(true);
        expect(persisted.lanes.chat.updatedBy).toBe('owner:github:42');
        expect(persisted.lanes.embedding.enabled).toBe(true);
        expect(persisted.history).toHaveLength(2);

        const files = fs.readdirSync(stateDir);
        expect(files).toEqual([LMS_MODEL_LANE_DECISIONS_FILENAME]);
    });

    test('AC-3: corrupt or schema-invalid decision record leaves last known effective state in place and reports brokenRecord', async () => {
        const store = createLmsModelLaneStore({stateDir});

        await store.setLane({lane: 'chat', enabled: false, updatedBy: 'owner:github:7', reason: 'Hold chat off'});
        expect(store.readDecisionsSync().lanes.chat.enabled).toBe(false);

        // Corrupt the JSON on disk.
        fs.writeFileSync(path.join(stateDir, LMS_MODEL_LANE_DECISIONS_FILENAME), '{torn json', 'utf8');

        const afterCorrupt = store.readDecisionsSync();
        expect(afterCorrupt.ok).toBe(false);
        expect(afterCorrupt.brokenRecord).toBe(true);
        expect(afterCorrupt.recordHealth.status).toBe('broken');
        expect(afterCorrupt.recordError).toContain('invalid JSON');
        // Last known effective state (`chat: off, embedding: on`) stays intact!
        expect(afterCorrupt.lanes.chat.enabled).toBe(false);
        expect(afterCorrupt.lanes.embedding.enabled).toBe(true);

        // A write against a broken record refuses cleanly without clobbering the corrupt file.
        const writeBlocked = await store.setLane({lane: 'embedding', enabled: false, updatedBy: 'owner:github:7'});
        expect(writeBlocked).toMatchObject({ok: false, status: 'refused', code: 'broken-record'});
        expect(fs.readFileSync(path.join(stateDir, LMS_MODEL_LANE_DECISIONS_FILENAME), 'utf8')).toBe('{torn json');

        // Cold start against a schema-invalid record does not crash and surfaces brokenRecord.
        fs.writeFileSync(
            path.join(stateDir, LMS_MODEL_LANE_DECISIONS_FILENAME),
            JSON.stringify({schemaVersion: 1, revision: 1, lanes: {embedding: {enabled: 'yes'}, chat: {enabled: true}}, history: []}),
            'utf8'
        );

        const coldStore = createLmsModelLaneStore({stateDir});
        const coldRead  = coldStore.readDecisionsSync();
        expect(coldRead.ok).toBe(false);
        expect(coldRead.brokenRecord).toBe(true);
        expect(coldRead.recordHealth.status).toBe('broken');
        expect(coldRead.recordError).toContain('enabled flag must be a boolean');
        expect(coldRead.lanes.embedding.enabled).toBe(true);
        expect(coldRead.lanes.chat.enabled).toBe(true);
    });

    test('observed residency file writes atomically, reads cleanly, and flags corrupt snapshots', async () => {
        const store    = createLmsModelLaneStore({stateDir});
        const snapshot = {
            schemaVersion: 1,
            applicable   : true,
            host         : 'http://127.0.0.1:1234',
            observedAt   : '2026-12-18T14:20:00.000Z',
            lanes        : {
                embedding: {
                    model                : 'text-embedding-qwen3-embedding-8b',
                    models               : ['text-embedding-qwen3-embedding-8b'],
                    loaded               : true,
                    memoryBytes          : 4680000000,
                    contextLength        : 32768,
                    observedAt           : '2026-12-18T14:20:00.000Z',
                    loadedAgainstDecision: false
                },
                chat: {
                    model                : 'google/gemma-4-26b-a4b',
                    models               : ['google/gemma-4-26b-a4b'],
                    loaded               : true,
                    memoryBytes          : 15641352350,
                    contextLength        : 131072,
                    observedAt           : '2026-12-18T14:20:00.000Z',
                    loadedAgainstDecision: true
                }
            }
        };

        expect(store.readObservationSync()).toMatchObject({ok: true, exists: false, observation: null, health: {status: 'missing'}});

        store.writeObservationSync(snapshot);
        const readBack = store.readObservationSync();

        expect(readBack.ok).toBe(true);
        expect(readBack.exists).toBe(true);
        expect(readBack.brokenObservation).toBe(false);
        expect(readBack.observation).toEqual(snapshot);

        fs.writeFileSync(path.join(stateDir, LMS_MODEL_LANE_OBSERVED_FILENAME), 'not-json', 'utf8');
        const broken = await store.readObservation();
        expect(broken.ok).toBe(false);
        expect(broken.brokenObservation).toBe(true);
        expect(broken.health.status).toBe('broken');
    });

    test('partitionLmsModelsByLaneDecision handles distinct lanes, shared chat+embedding models, and unmapped ids', () => {
        const chatOff = {lanes: {embedding: {enabled: true}, chat: {enabled: false}}};
        const bothOff = {lanes: {embedding: {enabled: false}, chat: {enabled: false}}};

        const distinct = partitionLmsModelsByLaneDecision({
            models     : ['chat-m', 'embed-m', 'extra-unmapped'],
            roleByModel: {'chat-m': 'chat', 'embed-m': 'embedding'},
            decisions  : chatOff
        });

        expect(distinct.activeModels).toEqual(['embed-m', 'extra-unmapped']);
        expect(distinct.disabledModels).toEqual([{model: 'chat-m', lanes: ['chat']}]);
        expect(distinct.disabledLanes).toEqual(['chat']);

        // Shared chat+embedding model stays active while embedding is still on, and disables only when both are off.
        const sharedChatOff = partitionLmsModelsByLaneDecision({
            models     : ['shared-m'],
            roleByModel: {'shared-m': 'chat+embedding'},
            decisions  : chatOff
        });
        expect(sharedChatOff.activeModels).toEqual(['shared-m']);
        expect(sharedChatOff.disabledModels).toEqual([]);

        const sharedBothOff = partitionLmsModelsByLaneDecision({
            models     : ['shared-m'],
            roleByModel: {'shared-m': 'chat+embedding'},
            decisions  : bothOff
        });
        expect(sharedBothOff.activeModels).toEqual([]);
        expect(sharedBothOff.disabledModels).toEqual([{model: 'shared-m', lanes: ['chat', 'embedding']}]);
    });
});
