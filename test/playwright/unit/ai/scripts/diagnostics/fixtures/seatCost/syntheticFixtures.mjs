import fs              from 'node:fs';
import {createRequire} from 'node:module';
import path            from 'node:path';

/**
 * @summary Deterministic synthetic fixture generators for the seatCostReport specs (Antigravity and Claude Code).
 */

/**
 * @summary Writes a deterministic synthetic Antigravity `appDataDir` tree (JSONL + SQLite) into `dir`.
 * @param {String} dir existing target directory under `os.tmpdir()`
 * @returns {{rootDir:String, maryamRootId:String, childId:String, grandchildId:String, juliaRootId:String}}
 */
export function writeSyntheticAntigravityFixture(dir) {
    const Database     = createRequire(import.meta.url)('better-sqlite3');
    const rootDir      = path.join(dir, 'antigravity-synthetic');
    const maryamRootId = '11111111-1111-4111-8111-111111111111';
    const childId      = '22222222-2222-4222-8222-222222222222';
    const grandchildId = '33333333-3333-4333-8333-333333333333';
    const juliaRootId  = '44444444-4444-4444-8444-444444444444';

    const writeTranscript = (id, steps) => {
        const logDir = path.join(rootDir, 'brain', id, '.system_generated/logs');
        fs.mkdirSync(logDir, {recursive: true});
        fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), `${steps.map(s => JSON.stringify(s)).join('\n')}\n`);
    };

    writeTranscript(maryamRootId, [
        {step_index: 0, type: 'USER_INPUT', created_at: '2026-11-19T09:59:59Z', content: 'boot'},
        {step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T10:00:00Z', input_tokens: 34_000, cache_read_tokens: 0, output_tokens: 1_000},
        {step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T10:05:00Z', input_tokens: 4_000, cache_read_tokens: 180_000, output_tokens: 2_000},
        {step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T10:10:00Z', input_tokens: 120_000, cache_read_tokens: 0, output_tokens: 3_000},
        {step_index: 4, type: 'CHECKPOINT', created_at: '2026-11-19T10:20:00Z', input_tokens: 5_000, cache_read_tokens: 510_000, output_tokens: 9_000, content: '# Resuming from a compaction'},
        {step_index: 5, type: 'GENERIC', created_at: '2026-11-19T10:21:00Z'}
    ]);

    writeTranscript(childId, [
        {step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T10:12:00Z', input_tokens: 25_000, cache_read_tokens: 90_000, output_tokens: 1_500}
    ]);

    writeTranscript(grandchildId, [
        {step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T10:15:00Z', input_tokens: 60_000, cache_read_tokens: 5_000, output_tokens: 500}
    ]);

    writeTranscript(juliaRootId, [
        {step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T11:00:00Z', input_tokens: 30_000, cache_read_tokens: 150_000, output_tokens: 1_200}
    ]);

    const summaryDb = new Database(path.join(rootDir, 'conversation_summaries.db'));
    summaryDb.exec(`
        CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            parent_conversation_id TEXT NOT NULL DEFAULT '',
            nesting_depth INTEGER NOT NULL DEFAULT 0,
            workspace_uris TEXT NOT NULL DEFAULT '',
            app_data_dir TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE conversation_parents (
            conversation_id TEXT PRIMARY KEY,
            parent_id TEXT NOT NULL
        );
    `);

    const insertSummary = summaryDb.prepare(`
        INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, workspace_uris, app_data_dir)
        VALUES (?, ?, ?, ?, ?)
    `);
    insertSummary.run(maryamRootId, '', 0, '["file:///synthetic/agents/neo-gemini-maryam/neomjs/neo"]', '');
    insertSummary.run(childId, maryamRootId, 1, '["file:///synthetic/agents/neo-gemini-maryam/neomjs/neo"]', '');
    insertSummary.run(juliaRootId, '', 0, '["file:///synthetic/agents/neo-gemini-julia/neomjs/neo"]', '');

    summaryDb.prepare(`INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)`).run(grandchildId, childId);
    summaryDb.close();

    const convDir = path.join(rootDir, 'conversations');
    fs.mkdirSync(convDir, {recursive: true});

    const writeConvDb = (id, modelBlobText) => {
        const cdb = new Database(path.join(convDir, `${id}.db`));
        cdb.exec(`CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0)`);
        const buf = Buffer.from(modelBlobText, 'utf8');
        cdb.prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (0, ?, ?)`).run(buf, buf.length);
        cdb.close();
    };

    writeConvDb(maryamRootId, '\x12used_claude\x00false\x00gemini-4-carbon\x00MODEL_PLACEHOLDER_M427');
    writeConvDb(childId, '\x12gemini-4-hydrogen-tiered-high\x00');
    writeConvDb(juliaRootId, '\x12gemini-4-carbon\x00');

    return {rootDir, maryamRootId, childId, grandchildId, juliaRootId}
}

/**
 * @summary Writes a deterministic synthetic Claude Code projects/sessions JSONL tree into `dir`.
 * Covers streaming `message.id` dedupe, cross-file resumed dedupe, `<synthetic>` / `isApiErrorMessage` /
 * `isSidechain` / `user` rejection, `subagents/` exclusion, `1h`/`5m` cache writes, and `>1h` gap counting.
 * @param {String} dir existing target directory under `os.tmpdir()`
 * @returns {{rootDir:String, sessionAId:String, sessionBId:String}}
 */
export function writeSyntheticClaudeFixture(dir) {
    const rootDir    = path.join(dir, 'claude-synthetic');
    const projectDir = path.join(rootDir, '-synthetic-workspace-neo');
    const sessionAId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const sessionBId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const subDir     = path.join(projectDir, sessionAId, 'subagents');

    fs.mkdirSync(subDir, {recursive: true});

    const writeJsonl = (filePath, rows) => {
        fs.writeFileSync(filePath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`);
    };

    writeJsonl(path.join(projectDir, `${sessionAId}.jsonl`), [
        // Non-assistant row with usage must be rejected at parser boundary
        {
            type     : 'user',
            uuid     : 'u-user-1',
            timestamp: '2026-12-06T10:00:00.000Z',
            message  : {role: 'user', model: 'claude-opus-5-5', usage: {input_tokens: 99_999, output_tokens: 999}}
        },
        // Call 1 (cold 1h cache write): streaming chunk 1 (partial output) + chunk 2 (final output) share msg_synth_001
        {
            type     : 'assistant',
            uuid     : 'u-a-1a',
            timestamp: '2026-12-06T10:00:01.000Z',
            message  : {
                id   : 'msg_synth_001',
                role : 'assistant',
                model: 'claude-opus-5-5',
                usage: {
                    input_tokens               : 200,
                    cache_read_input_tokens    : 0,
                    cache_creation_input_tokens: 180_000,
                    cache_creation             : {ephemeral_1h_input_tokens: 180_000, ephemeral_5m_input_tokens: 0},
                    output_tokens              : 15
                }
            }
        },
        {
            type     : 'assistant',
            uuid     : 'u-a-1b',
            timestamp: '2026-12-06T10:00:03.000Z',
            message  : {
                id   : 'msg_synth_001',
                role : 'assistant',
                model: 'claude-opus-5-5',
                usage: {
                    input_tokens               : 200,
                    cache_read_input_tokens    : 0,
                    cache_creation_input_tokens: 180_000,
                    cache_creation             : {ephemeral_1h_input_tokens: 180_000, ephemeral_5m_input_tokens: 0},
                    output_tokens              : 450
                }
            }
        },
        // Synthetic error / sidechain rows must be excluded
        {
            type     : 'assistant',
            uuid     : 'u-synth-err',
            timestamp: '2026-12-06T10:05:00.000Z',
            message  : {id: 'msg_synth_err', role: 'assistant', model: '<synthetic>', usage: {input_tokens: 5_000, output_tokens: 100}}
        },
        {
            type             : 'assistant',
            uuid             : 'u-api-err',
            isApiErrorMessage: true,
            timestamp        : '2026-12-06T10:06:00.000Z',
            message          : {id: 'msg_api_err', role: 'assistant', model: 'claude-opus-5-5', usage: {input_tokens: 5_000, output_tokens: 100}}
        },
        {
            type       : 'assistant',
            uuid       : 'u-sidechain',
            isSidechain: true,
            timestamp  : '2026-12-06T10:07:00.000Z',
            message    : {id: 'msg_sidechain', role: 'assistant', model: 'claude-sonnet-4-6', usage: {input_tokens: 40_000, cache_read_input_tokens: 100_000, output_tokens: 800}}
        },
        // Call 2 (warm cache hit 10m later, 5m delta write)
        {
            type     : 'assistant',
            uuid     : 'u-a-2',
            timestamp: '2026-12-06T10:10:00.000Z',
            message  : {
                id   : 'msg_synth_002',
                role : 'assistant',
                model: 'claude-opus-5-5',
                usage: {
                    input_tokens               : 50,
                    cache_read_input_tokens    : 180_000,
                    cache_creation_input_tokens: 4_000,
                    cache_creation             : {ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 4_000},
                    output_tokens              : 600
                }
            }
        },
        // Call 3 (75m idle gap > 60m Claude warm window -> triggers 1 gap>1h and cold 1h cache rewrite)
        {
            type     : 'assistant',
            uuid     : 'u-a-3',
            timestamp: '2026-12-06T11:25:00.000Z',
            message  : {
                id   : 'msg_synth_003',
                role : 'assistant',
                model: 'claude-opus-5-5',
                usage: {
                    input_tokens               : 100,
                    cache_read_input_tokens    : 0,
                    cache_creation_input_tokens: 190_000,
                    cache_creation             : {ephemeral_1h_input_tokens: 190_000, ephemeral_5m_input_tokens: 0},
                    output_tokens              : 350
                }
            }
        }
    ]);

    // Resumed session file replaying msg_synth_001 plus one new call 5m later
    writeJsonl(path.join(projectDir, `${sessionBId}.jsonl`), [
        {
            type     : 'assistant',
            uuid     : 'u-b-replay',
            timestamp: '2026-12-06T10:00:03.000Z',
            message  : {
                id   : 'msg_synth_001',
                role : 'assistant',
                model: 'claude-opus-5-5',
                usage: {
                    input_tokens               : 200,
                    cache_read_input_tokens    : 0,
                    cache_creation_input_tokens: 180_000,
                    cache_creation             : {ephemeral_1h_input_tokens: 180_000, ephemeral_5m_input_tokens: 0},
                    output_tokens              : 450
                }
            }
        },
        {
            type     : 'assistant',
            uuid     : 'u-b-4',
            timestamp: '2026-12-06T11:30:00.000Z',
            message  : {
                id   : 'msg_synth_004',
                role : 'assistant',
                model: 'claude-opus-5-5',
                usage: {
                    input_tokens               : 150,
                    cache_read_input_tokens    : 190_000,
                    cache_creation_input_tokens: 6_000,
                    cache_creation             : {ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 6_000},
                    output_tokens              : 500
                }
            }
        }
    ]);

    // Subagent transcript under subagents/ must be completely ignored
    writeJsonl(path.join(subDir, 'agent-sub-001.jsonl'), [
        {
            type     : 'assistant',
            uuid     : 'u-sub-1',
            timestamp: '2026-12-06T10:15:00.000Z',
            message  : {
                id   : 'msg_sub_001',
                role : 'assistant',
                model: 'claude-haiku-4-5',
                usage: {input_tokens: 500_000, cache_read_input_tokens: 500_000, output_tokens: 5_000}
            }
        }
    ]);

    return {rootDir, sessionAId, sessionBId}
}
