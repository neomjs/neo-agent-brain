import fs              from 'node:fs';
import {createRequire} from 'node:module';
import path            from 'node:path';

/**
 * Pre-Flight (structural fast-path): authoring `fixtures/seatCost/syntheticFixtures.mjs`
 * replaces the retired projected-real-ledger fixture data inside the same fixture directory;
 * consumers (`seatCostReport.spec.mjs`) already exist; sibling-file-lift applies; no novel
 * directory choice.
 *
 * @summary Deterministic synthetic fixture generator for the seatCostReport specs.
 *
 * Emits both harness-ledger fixtures as PURELY SYNTHETIC records whose per-day aggregates
 * reproduce the published 2026-07-31→08-02 drain table plus the 2026-08-08 ablation day
 * EXACTLY (calls, fresh input, cache read/write, output, over-window gap incidence —
 * 2,926 wire records + 1,920 opencode rows). Per-call timestamps and token cells are
 * generated, never real: uniform token splits (floor + remainder) and evenly-spaced
 * synthetic times with deterministically placed over-window gaps. The committed evidence
 * therefore proves every parser/aggregation/gap/ablation/CLI property at full scale
 * without carrying real per-call telemetry (cycle-3 review boundary: real ledger
 * projections must not be committed even with content stripped). The live-ledger
 * reproduction stays as untracked corroboration on the source ticket.
 *
 * Gap arithmetic: each seat's records run contiguously across midnight (~2s), so
 * cross-day pairs never count; each `gaps` entry places exactly that many intra-day
 * 30-minute idle jumps; the 08-02→08-08 timeline void (~5 days, inside the 30-day
 * corruption guard) contributes exactly one automatic gap per seat on 08-08, so the
 * 08-08 targets below carry ONE intra-day gap to land the published count of 2.
 */

const DAY_MS              = 86_400_000;
const DAY_START_OFFSET_MS = 1_000;           // records begin 1s after UTC midnight
const GAP_EXTRA_MS        = 30 * 60 * 1000;  // one deterministic over-window idle jump (kimi warm window is 20min)

/**
 * Per-day aggregate targets: the published drain table (parent-ticket forensics) plus the
 * ablation day. `gaps` counts ONLY the intra-day placements — see the module docblock for
 * the automatic 08-08 void gap. The spec asserts these numbers hardcoded, independently of
 * this table, so a generator drift fails the suite.
 */
const WIRE_DAYS = [
    {day: '2026-07-31', calls: 253,  freshInput: 1285993, cacheRead: 82288640,  output: 234556, gaps: 1, model: 'kimi-code/k3'},
    {day: '2026-08-01', calls: 971,  freshInput: 6774121, cacheRead: 401658112, output: 694075, gaps: 6, model: 'kimi-code/k3'},
    {day: '2026-08-02', calls: 1449, freshInput: 5112472, cacheRead: 686494464, output: 736375, gaps: 0, model: 'kimi-code/k3'},
    {day: '2026-08-08', calls: 253,  freshInput: 814684,  cacheRead: 69824000,  output: 236271, gaps: 1, model: 'kimi-code/k3-256k'}
];

const ROW_DAYS = [
    {day: '2026-07-31', calls: 177, freshInput: 985210,  cacheRead: 29168640,  output: 155561, gaps: 3},
    {day: '2026-08-01', calls: 603, freshInput: 11602266, cacheRead: 332071424, output: 366113, gaps: 9},
    {day: '2026-08-02', calls: 934, freshInput: 8224871,  cacheRead: 353372928, output: 487086, gaps: 7},
    {day: '2026-08-08', calls: 206, freshInput: 2818972,  cacheRead: 39663616,  output: 170364, gaps: 1}
];

const dayStart = day => Date.parse(`${day}T00:00:00.000Z`);

/**
 * Splits `total` into `n` non-negative integers summing EXACTLY to `total`: uniform floor
 * shares plus one extra unit on the first `total % n` cells. Deliberately uniform — the
 * fixture's synthetic nature stays visible in the data itself.
 */
const splitExact = (total, n) => {
    const base = Math.floor(total / n), extra = total % n;

    return Array.from({length: n}, (_, i) => base + (i < extra ? 1 : 0))
};

/**
 * Deterministic per-call timestamps for one day: `calls` records starting 1s after UTC
 * midnight, evenly spaced below the 20-minute warm window, with `gaps` over-window
 * 30-minute jumps placed at evenly spread positions. The day's span stays inside the UTC
 * day, so cross-midnight intervals to the next generated day are ~2s and never count.
 *
 * @param {Object} target one WIRE_DAYS / ROW_DAYS entry
 * @returns {Number[]}
 */
function dayTimes({day, calls, gaps}) {
    const start    = dayStart(day) + DAY_START_OFFSET_MS;
    const baseStep = Math.floor((DAY_MS - 2 * DAY_START_OFFSET_MS - gaps * GAP_EXTRA_MS) / (calls - 1));
    const gapAfter = new Set();

    for (let k = 1; k <= gaps; k++) {
        gapAfter.add(Math.round(k * (calls - 1) / (gaps + 1)));
    }

    const times = [];
    let   t     = start;

    for (let i = 0; i < calls; i++) {
        times.push(t);
        t += baseStep + (gapAfter.has(i) ? GAP_EXTRA_MS : 0);
    }

    return times
}

/**
 * The synthetic kimi-code `wire.jsonl` content: one `usage.record` line per call, cache
 * write always 0 (matching the published table's zero cache-write column). 08-08 records
 * carry the capped arm's `kimi-code/k3-256k` model marker; both model strings classify
 * into the kimi family.
 *
 * @returns {String}
 */
export function syntheticWireContent() {
    const lines = [];

    for (const target of WIRE_DAYS) {
        const times  = dayTimes(target);
        const fresh  = splitExact(target.freshInput, target.calls);
        const cached = splitExact(target.cacheRead,  target.calls);
        const output = splitExact(target.output,     target.calls);

        for (let i = 0; i < target.calls; i++) {
            lines.push(JSON.stringify({
                type : 'usage.record',
                time : times[i],
                model: target.model,
                usage: {inputOther: fresh[i], inputCacheRead: cached[i], inputCacheCreation: 0, output: output[i]}
            }));
        }
    }

    return `${lines.join('\n')}\n`
}

/**
 * The synthetic opencode `message` rows (`{time_created, data}` shape, assistant role,
 * kimi-for-coding/k3 identity, reasoning 0 — the reasoning fold is covered by the
 * hand-authored parser unit in the spec).
 *
 * @returns {Array<{time_created:Number, data:String}>}
 */
export function syntheticOpencodeRows() {
    const rows = [];

    for (const target of ROW_DAYS) {
        const times  = dayTimes(target);
        const fresh  = splitExact(target.freshInput, target.calls);
        const cached = splitExact(target.cacheRead,  target.calls);
        const output = splitExact(target.output,     target.calls);

        for (let i = 0; i < target.calls; i++) {
            rows.push({
                time_created: times[i],
                data        : JSON.stringify({
                    role      : 'assistant',
                    providerID: 'kimi-for-coding',
                    modelID   : 'k3',
                    time      : {created: times[i]},
                    tokens    : {input: fresh[i], output: output[i], reasoning: 0, cache: {read: cached[i], write: 0}}
                })
            });
        }
    }

    return rows
}

/**
 * Writes both fixtures (`kimi-wire.jsonl` + `opencode-rows.json`) into `dir`, the file
 * shape the CLI's `--fixtures` flag consumes. Callers own the directory (the spec uses a
 * fresh `os.tmpdir()` child and removes it in `afterAll`).
 *
 * @param {String} dir existing target directory
 */
export function writeSyntheticFixtures(dir) {
    fs.writeFileSync(path.join(dir, 'kimi-wire.jsonl'),   syntheticWireContent());
    fs.writeFileSync(path.join(dir, 'opencode-rows.json'), JSON.stringify(syntheticOpencodeRows()));
}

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
