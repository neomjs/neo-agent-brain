import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import {mkdtemp, rm}  from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';
import {
    partitionLmsModelsByLaneDecision,
    readModelLaneRecordSync,
    writeModelLaneDecision
} from '../../../../../../ai/services/graph/lmsModelLaneStore.mjs';

test.describe('lmsModelLaneStore — single atomic lane record and model role partitioning', () => {
    let tmpDir, recordPath;

    test.beforeEach(async () => {
        tmpDir     = await mkdtemp(path.join(os.tmpdir(), 'neo-lms-model-lane-store-'));
        recordPath = path.join(tmpDir, 'lms-model-lanes.json');
    });

    test.afterEach(async () => {
        await rm(tmpDir, {recursive: true, force: true});
    });

    test('AC-3: missing or empty record path defaults to both lanes enabled and healthy', () => {
        for (const target of [recordPath, '', null]) {
            const read = readModelLaneRecordSync(target);

            expect(read).toEqual({
                ok          : true,
                exists      : false,
                brokenRecord: false,
                recordError : null,
                lanes       : {
                    embedding: {enabled: true, since: null, by: null, reason: null},
                    chat     : {enabled: true, since: null, by: null, reason: null}
                }
            });
        }
    });

    test('atomic temp+rename write persists `{embedding, chat}` cleanly and repeating the same state does not move `since`', async () => {
        let tick = Date.UTC(2026, 11, 18, 14, 18, 0);

        const firstOff = await writeModelLaneDecision({
            recordPath,
            lane   : 'chat',
            enabled: false,
            by     : 'owner:github:42',
            reason : 'Drawing film frames',
            now    : () => tick
        });

        expect(firstOff.ok).toBe(true);
        expect(firstOff.changed).toBe(true);
        expect(firstOff.lanes.chat).toEqual({
            enabled: false,
            since  : '2026-12-18T14:18:00.000Z',
            by     : 'owner:github:42',
            reason : 'Drawing film frames'
        });

        // Saying "off" a second time later must be idempotent and MUST NOT move `since`.
        tick += 5 * 60 * 1000;
        const repeatOff = await writeModelLaneDecision({
            recordPath,
            lane   : 'chat',
            enabled: false,
            by     : 'owner:github:42',
            reason : 'Second click',
            now    : () => tick
        });

        expect(repeatOff.ok).toBe(true);
        expect(repeatOff.changed).toBe(false);
        expect(repeatOff.lanes.chat.since).toBe('2026-12-18T14:18:00.000Z');
        expect(repeatOff.lanes.chat.reason).toBe('Drawing film frames');

        // Switching back on advances `since`; repeating "on" does not move it.
        tick += 8 * 60 * 1000;
        const backOn = await writeModelLaneDecision({
            recordPath,
            lane   : 'chat',
            enabled: true,
            by     : 'owner:github:42',
            reason : 'Renders complete',
            now    : () => tick
        });

        expect(backOn.ok).toBe(true);
        expect(backOn.changed).toBe(true);
        expect(backOn.lanes.chat.since).toBe('2026-12-18T14:31:00.000Z');

        tick += 2 * 60 * 1000;
        const repeatOn = await writeModelLaneDecision({
            recordPath,
            lane   : 'chat',
            enabled: true,
            by     : 'owner:github:42',
            now    : () => tick
        });

        expect(repeatOn.ok).toBe(true);
        expect(repeatOn.changed).toBe(false);
        expect(repeatOn.lanes.chat.since).toBe('2026-12-18T14:31:00.000Z');

        // Only the single record file exists on disk — no second residency file or .tmp residue.
        expect(fs.readdirSync(tmpDir)).toEqual(['lms-model-lanes.json']);
        const onDisk = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
        expect(Object.keys(onDisk).sort()).toEqual(['chat', 'embedding']);
    });

    test('AC-3: corrupt or schema-invalid record preserves fallback state, reports brokenRecord, and blocks clobbering writes', async () => {
        const written = await writeModelLaneDecision({
            recordPath,
            lane   : 'chat',
            enabled: false,
            by     : 'owner:github:7',
            reason : 'Hold chat off'
        });

        expect(written.ok).toBe(true);
        const lastValid = written.lanes;

        // Corrupt the JSON on disk.
        fs.writeFileSync(recordPath, '{torn json', 'utf8');

        const afterCorrupt = readModelLaneRecordSync(recordPath, {fallback: lastValid});
        expect(afterCorrupt.ok).toBe(false);
        expect(afterCorrupt.brokenRecord).toBe(true);
        expect(afterCorrupt.recordError).toContain('invalid JSON');
        expect(afterCorrupt.lanes.chat.enabled).toBe(false);
        expect(afterCorrupt.lanes.embedding.enabled).toBe(true);

        // Write against a broken record refuses cleanly without overwriting the corrupt file.
        const blocked = await writeModelLaneDecision({
            recordPath,
            lane   : 'embedding',
            enabled: false,
            by     : 'owner:github:7'
        });
        expect(blocked).toMatchObject({ok: false, status: 'refused', code: 'broken-record'});
        expect(fs.readFileSync(recordPath, 'utf8')).toBe('{torn json');

        // Schema-invalid record with no fallback does not crash and surfaces brokenRecord.
        fs.writeFileSync(
            recordPath,
            JSON.stringify({embedding: {enabled: 'yes', since: null, by: null}, chat: {enabled: true, since: null, by: null}}),
            'utf8'
        );

        const coldRead = readModelLaneRecordSync(recordPath);
        expect(coldRead.ok).toBe(false);
        expect(coldRead.brokenRecord).toBe(true);
        expect(coldRead.recordError).toContain('enabled flag must be a boolean');
        expect(coldRead.lanes.embedding.enabled).toBe(true);
        expect(coldRead.lanes.chat.enabled).toBe(true);
    });

    test('partitionLmsModelsByLaneDecision handles distinct lanes, shared chat+embedding models, and unmapped ids', () => {
        const chatOff = {embedding: {enabled: true}, chat: {enabled: false}};
        const bothOff = {embedding: {enabled: false}, chat: {enabled: false}};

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
