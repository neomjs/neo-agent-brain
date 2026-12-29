import {setup} from '../../../../setup.mjs';

setup({neoConfig: {unitTestMode: true}, appConfig: {name: 'MemoryCoreProgramUsageTest'}});

import {test, expect}        from '@playwright/test';
import Database              from 'better-sqlite3';
import fs                    from 'node:fs/promises';
import os                    from 'node:os';
import path                  from 'node:path';
import Neo                   from 'neo.mjs/src/Neo.mjs';
import * as core             from 'neo.mjs/src/core/_export.mjs';
import RequestContextService from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';

const day = 86_400_000;

test('program counts follow the recorded route, preserve legacy rows and expose missing UTC days after restart', async () => {
    const {default: recorder} = await import('../../../../../../ai/services/memory-core/MemoryCoreRecorderService.mjs'),
          dir                 = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-program-days-')),
          file                = path.join(dir, 'usage.sqlite'),
          now                 = Date.parse('2026-12-10T12:00:00Z'),
          options             = {now, sinceMs: 8 * day, isProgramTool: tool => tool === 'get_graph_scene'};

    let db = new Database(file);
    try {
        recorder.ensureSchema.call({db});
        db.exec('ALTER TABLE mc_tool_call_log DROP COLUMN door');
        db.prepare('INSERT INTO mc_tool_call_log (id, sequence_id, timestamp, tool) VALUES (?, ?, ?, ?)')
            .run('legacy', 'before', now - 7 * day, 'get_graph_scene');
        recorder.ensureSchema.call({db});
        expect(db.prepare('SELECT door FROM mc_tool_call_log').get().door).toBeNull();

        const writer = {db, buildToolCallRecord: recorder.buildToolCallRecord.bind(recorder)},
              record = (door, age, toolName, complete = true) => RequestContextService.run({door}, () => {
                  const entry = {toolName, args: {door: 'agent'}, timestamp: now - age * day},
                        id    = recorder.beginToolCall.call(writer, entry);
                  expect(id).toBeTruthy();
                  if (complete) recorder.logToolCall.call(writer, {...entry, id, success: true});
              });

        record('agent', 5, 'healthcheck');
        record('service', 5, 'get_graph_scene');
        record('agent', 4, 'get_graph_scene', false);
        record('agent', 3, 'get_graph_scene');
        record('service', 3, 'get_graph_scene');
        record('agent', 2, 'healthcheck');
        record('agent', 1, 'healthcheck');
        record('service', 0, 'get_graph_scene');

        RequestContextService.run({door: 'agent'}, () => recorder.logToolCall.call(writer, {
            toolName: 'get_graph_scene', timestamp: now - 3 * day, failureStage: 'health_gate'
        }));
        expect(db.prepare('SELECT COUNT(*) AS n FROM mc_tool_call_log').get().n).toBe(10);
        db.close();
        db = new Database(file);
        recorder.ensureSchema.call({db});
        const rows = recorder.getProgramToolDays.call({db}, options);

        expect(rows).toHaveLength(8);
        expect(rows.map(row => [row.date, row.coverage, row.programCallsAtMcp, row.programCallsAtService])).toEqual([
            ['2026-12-03', 'unknown',  null, null],
            ['2026-12-04', 'unknown',  null, null],
            ['2026-12-05', 'observed', 0, 1],
            ['2026-12-06', 'observed', 1, 0],
            ['2026-12-07', 'observed', 2, 1],
            ['2026-12-08', 'observed', 0, 0],
            ['2026-12-09', 'observed', 0, 0],
            ['2026-12-10', 'partial',  0, 1]
        ]);
        expect(rows[0].unclassified).toBe(1);
        expect(rows[1].recorded).toBe(0);
        expect(recorder.getProgramToolDays.call({db}, {...options, sinceMs: day})[0].coverage).toBe('partial');
    } finally {
        if (db.open) db.close();
        await fs.rm(dir, {recursive: true, force: true});
    }
});

test('the MCP metrics handler classifies prefixed and refused program calls from the serving catalog', async () => {
    const {default: recorder} = await import('../../../../../../ai/services/memory-core/MemoryCoreRecorderService.mjs'),
          {callTool}          = await import('../../../../../../ai/mcp/server/memory-core/toolService.mjs'),
          db                  = new Database(':memory:'),
          saved               = {db: recorder.db, dbPath: recorder.dbPath},
          metrics             = () => RequestContextService.run({door: 'agent'}, () =>
              callTool('get_memory_core_tool_metrics', {sinceMs: 8 * day})),
          refused             = door => RequestContextService.run({door}, () =>
              callTool('mc__save_nl_transaction', {}, {toolProjection: {door, mode: 'harness-embedded'}}));

    try {
        Object.assign(recorder, {db, dbPath: ':memory:'});
        recorder.ensureSchema();
        await expect(refused('service')).rejects.toMatchObject({code: 'POLICY_REFUSED'});
        expect((await metrics()).programToolDays.at(-1)).toMatchObject({
            coverage: 'partial', programCallsAtMcp: 0, programCallsAtService: 1
        });
        await expect(refused('agent')).rejects.toMatchObject({code: 'POLICY_REFUSED'});
        expect((await metrics()).programToolDays.at(-1)).toMatchObject({
            coverage: 'partial', programCallsAtMcp: 1, programCallsAtService: 1
        });
        recorder.db = null;
        expect(await metrics()).toMatchObject({status: 'unavailable', programToolDays: []});
    } finally {
        Object.assign(recorder, saved);
        db.close();
    }
});
