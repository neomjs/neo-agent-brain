import {test, expect}            from '@playwright/test';
import {execFileSync, spawnSync} from 'node:child_process';
import fs                        from 'node:fs';
import os                        from 'node:os';
import path                      from 'node:path';

import {
    ABLATION,
    LEDGER_READERS,
    WARM_WINDOWS,
    bucketByDay,
    buildSeat,
    classifyProviderFamily,
    collectAntigravityRecords,
    collectClaudeRecords,
    isColdPrefill,
    parseAntigravityTranscript,
    parseClaudeTranscript,
    parseKimiWire,
    parseOpencodeRows,
    readAntigravityConversationModel,
    readAntigravitySummariesDb,
    redactSensitiveTokens,
    renderReport
} from '../../../../../../ai/scripts/diagnostics/seatCostReport.mjs';
import {
    syntheticOpencodeRows,
    syntheticWireContent,
    writeSyntheticAntigravityFixture,
    writeSyntheticClaudeFixture,
    writeSyntheticFixtures
} from './fixtures/seatCost/syntheticFixtures.mjs';

// Fixture provenance: DETERMINISTIC SYNTHETIC records from
// ./fixtures/seatCost/syntheticFixtures.mjs, generated against the published per-day drain
// table (parent-ticket forensics: iris 253/971/1,449 calls, phoebe 177/603/934, plus the
// 2026-08-08 ablation day). Per-call timestamps and token cells are generated — uniform
// splits and evenly-spaced synthetic times with deterministically placed over-window gaps —
// so the committed evidence proves every parser/aggregation/gap/ablation/CLI property at
// full scale WITHOUT carrying real per-call telemetry (cycle-3 review boundary: projected
// real-ledger fixtures must not be committed, even with content stripped). The live-ledger
// reproduction (digit-identical table on the operator machine, zero-consecutive-dupe census)
// remains as untracked corroboration on the source ticket; the dedupe arm below stays a
// synthetic pair.
const
    repoRoot    = process.cwd(),
    scriptPath  = path.join(repoRoot, 'ai/scripts/diagnostics/seatCostReport.mjs'),
    wireFixture = syntheticWireContent(),
    rowsFixture = syntheticOpencodeRows();

/**
 * The temp dir the CLI arms read through. Assigned in `beforeAll`, NOT at module scope.
 *
 * **The bug this shape fixes.** `fixtureDir` was a module-scope `mkdtempSync` with
 * `writeSyntheticFixtures()` called beside it at import time, while cleanup was a top-level
 * `test.afterAll`. Those are two different lifecycles: the fixtures were an IMPORT side effect and
 * their removal a TEST-lifecycle hook, so nothing tied the directory's existence to the window in
 * which the tests actually needed it. The two CLI arms then failed with
 * `ENOENT … /seatcost-fixtures-XXXXXX/kimi-wire.jsonl` — a spawned child looking for a directory
 * that had already been swept — and the same run leaked one uncleaned temp dir (52 had accumulated
 * on this machine).
 *
 * It reproduced in EVERY full-suite run and passed in isolation, which is exactly why it was read as
 * flake for weeks. It is not flake: it is deterministic, and it only needs enough sibling files in
 * the worker to surface. That distinction matters beyond this file — a suite cannot be safely
 * parallelized or path-scoped while failures like this are dismissed as noise.
 * @type {String|null}
 */
let fixtureDir         = null;
let antigravityFixture = null;
let claudeFixture      = null;

test.describe('seatCostReport — harness ledger aggregation', () => {
    test.beforeAll(() => {
        fixtureDir         = fs.mkdtempSync(path.join(os.tmpdir(), 'seatcost-fixtures-'));
        writeSyntheticFixtures(fixtureDir);
        antigravityFixture = writeSyntheticAntigravityFixture(fixtureDir);
        claudeFixture      = writeSyntheticClaudeFixture(fixtureDir);
    });

    test.afterAll(() => {
        if (fixtureDir) {
            fs.rmSync(fixtureDir, {recursive: true, force: true});
            fixtureDir         = null;
            antigravityFixture = null;
            claudeFixture      = null
        }
    });

    test('kimi wire parsing dedupes consecutive double-written lines, keeps model identity', () => {
        const line = JSON.stringify({
            type : 'usage.record',
            time : 1785600000000,
            model: 'kimi-code/k3',
            usage: {inputOther: 10, inputCacheRead: 20, inputCacheCreation: 0, output: 5}
        });
        const records = parseKimiWire([
            '{"type":"prompt"}',
            line,
            line, // the consecutive exact double-write
            JSON.stringify({type: 'usage.record', time: 1785600001000, model: 'kimi-code/k3-256k', usage: {inputOther: 11, inputCacheRead: 21, inputCacheCreation: 0, output: 6}})
        ].join('\n'));

        expect(records).toHaveLength(2);
        expect(records[0]).toMatchObject({model: 'kimi-code/k3', family: 'kimi', freshInput: 10, cacheRead: 20, output: 5});
    });

    test('kimi wire dedupe keeps a same-time/same-tokens pair whose model cell disagrees', () => {
        // Emmy's falsifier: identical time + tokens with kimi-code/k3 then openai/gpt-5 must
        // return count=2 — a mid-session provider switch, not a double-write; erasing the
        // second record drops the gpt family's usage from the report.
        const usage   = {inputOther: 10, inputCacheRead: 20, inputCacheCreation: 0, output: 5};
        const records = parseKimiWire([
            JSON.stringify({type: 'usage.record', time: 1785600000000, model: 'kimi-code/k3', usage}),
            JSON.stringify({type: 'usage.record', time: 1785600000000, model: 'openai/gpt-5', usage})
        ].join('\n'));

        expect(records).toHaveLength(2);
        expect(records[0]).toMatchObject({model: 'kimi-code/k3', family: 'kimi'});
        expect(records[1]).toMatchObject({model: 'openai/gpt-5', family: 'gpt', freshInput: 10, cacheRead: 20, output: 5});
    });

    test('opencode parsing enforces the assistant-role boundary at the parser, not the query', () => {
        const records = parseOpencodeRows([
            // Emmy's falsifier: a token-bearing role:user row must NOT be counted
            {time_created: 1785600000000, data: JSON.stringify({role: 'user', time: {created: 1785600000000}, tokens: {input: 999, output: 9, cache: {read: 9, write: 0}}})},
            {time_created: 1785600001000, data: JSON.stringify({role: 'assistant', providerID: 'kimi-for-coding', modelID: 'k3', time: {created: 1785600001000}, tokens: {input: 100, output: 7, reasoning: 3, cache: {read: 500, write: 0}}})}
        ]);

        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({freshInput: 100, cacheRead: 500, output: 10, providerID: 'kimi-for-coding', modelID: 'k3', family: 'kimi'});
    });

    test('provider-family classification maps model identity to the warm-window families', () => {
        expect(classifyProviderFamily({providerID: 'kimi-for-coding', modelID: 'k3'})).toBe('kimi');
        expect(classifyProviderFamily({model: 'kimi-code/k3-256k'})).toBe('kimi');
        expect(classifyProviderFamily({providerID: 'anthropic', modelID: 'claude-opus-4'})).toBe('claude');
        expect(classifyProviderFamily({providerID: 'openai', modelID: 'gpt-5'})).toBe('gpt');
        expect(classifyProviderFamily({model: 'gemini-4-carbon'})).toBe('gemini');
        expect(classifyProviderFamily({model: 'gemini-4-hydrogen-tiered-high'})).toBe('gemini');
        expect(classifyProviderFamily({model: 'gemini-4-neon'})).toBe('gemini');
        expect(WARM_WINDOWS.gemini).toBeNull();
        expect(classifyProviderFamily({providerID: 'unknown-future-provider', modelID: 'x'})).toBeNull();
    });

    test('the claude warm window encodes the 1h normal-regime branch, not the 5min overage branch', () => {
        // Ada's falsifier: her Claude Code seat's harness states 1h as the normal regime
        // (2026-08-09 first-party read); the 5min drop arrives only inside subscription
        // overage. Encoding the overage branch as the baseline INVERTS the safeguard — a
        // claude seat judged cold at 6 minutes would be sunset ~12x too early, PAYING the
        // fresh-boot cost to dodge a re-bill that was not coming.
        expect(WARM_WINDOWS.claude).toBe(60 * 60 * 1000);
    });

    test('the coverage line names every reader-less harness — a missing source as visible as a missing measurement', () => {
        // Ada's falsifier: gpt:null renders `unmeasured` (a visible hole), but a harness with
        // no ledger reader produces no rows at all — and the two absences looked identical.
        // The rendered line is asserted LITERALLY (never derived from the registry under
        // test): a coverage line that stopped naming a reader-less harness goes red here.
        const seat   = buildSeat('iris', 'kimi-code', parseKimiWire(wireFixture));
        const report = renderReport([seat]);

        expect(report).toContain('Ledger coverage: readers exist for antigravity, claude-code, kimi-code, opencode');
        expect(report).toContain('NO ledger reader (the harness produces no rows — a missing source, distinct from `unmeasured`): claude-desktop, codex.');
    });

    test('the LEDGER_READERS roster is a conscious-update pin — a wrong value goes red', () => {
        // Ada's mutation falsifier: deriving the coverage expectation from the same object
        // the renderer iterates let a flipped `true` pass silently (confirmed 14/14 green
        // at the pre-pin head). The roster is pinned BY DESIGN (the identityRoots spec
        // precedent): wiring a reader without updating this pin fails here — never silently.
        // `claude-code` now has a verified 1h warm-window reading (Ada 2026-08-09, Grace
        // 2026-12-06); `claude-desktop` remains reader-less and unmeasured.
        expect(LEDGER_READERS).toEqual({
            'antigravity'   : true,
            'claude-code'   : true,
            'claude-desktop': false,
            'codex'         : false,
            'kimi-code'     : true,
            'opencode'      : true
        });
    });

    test('a GPT-backed opencode seat renders unmeasured through the exact CLI classification path', () => {
        // Emmy's falsifier: an OpenAI/GPT row through the OpenCode mapping must NOT inherit the
        // measured kimi warm window — provider identity survives ingestion and selects the family.
        const gptRows = [
            {time_created: 1785600000000, data: JSON.stringify({role: 'assistant', providerID: 'openai', modelID: 'gpt-5', time: {created: 1785600000000}, tokens: {input: 100, output: 5, cache: {read: 0, write: 0}}})},
            {time_created: 1785600000000 + 31 * 60 * 1000, data: JSON.stringify({role: 'assistant', providerID: 'openai', modelID: 'gpt-5', time: {created: 1785600000000 + 31 * 60 * 1000}, tokens: {input: 120, output: 6, cache: {read: 0, write: 0}}})}
        ];
        const seat   = buildSeat('euclid', 'opencode', parseOpencodeRows(gptRows));
        const report = renderReport([seat]);

        expect(seat.family).toBe('gpt');
        expect(WARM_WINDOWS[seat.family]).toBeNull();
        // 31 minutes apart: a numeric gap count would be exactly 1 under any measured window
        expect(report).toContain('| 2026-08-01 | euclid | 2 | 220 | 0 | 0 | 11 | 231 | 0.00% | unmeasured |');
    });

    test('the 07-31→08-02 drain table reproduces exactly from deterministic synthetic fixtures (AC-1)', () => {
        const iris   = buildSeat('iris',   'kimi-code', parseKimiWire(wireFixture));
        const phoebe = buildSeat('phoebe', 'opencode',  parseOpencodeRows(rowsFixture));

        expect(iris.family).toBe('kimi');
        expect(phoebe.family).toBe('kimi');

        // The published per-day table, cross-checked against the parent ticket's forensics
        // and asserted hardcoded here so a generator drift fails the suite:
        // iris totals 2,673 calls / 13.2M fresh / 1,170M cache; phoebe 1,714 / 20.8M / 715M.
        expect(iris.days.get('2026-07-31')).toMatchObject({calls: 253,  freshInput: 1285993, cacheRead: 82288640,  output: 234556, gapsOverWindow: 1});
        expect(iris.days.get('2026-08-01')).toMatchObject({calls: 971,  freshInput: 6774121, cacheRead: 401658112, output: 694075, gapsOverWindow: 6});
        expect(iris.days.get('2026-08-02')).toMatchObject({calls: 1449, freshInput: 5112472, cacheRead: 686494464, output: 736375, gapsOverWindow: 0});

        expect(phoebe.days.get('2026-07-31')).toMatchObject({calls: 177, freshInput: 985210,  cacheRead: 29168640,  output: 155561, gapsOverWindow: 3});
        expect(phoebe.days.get('2026-08-01')).toMatchObject({calls: 603, freshInput: 11602266, cacheRead: 332071424, output: 366113, gapsOverWindow: 9});
        expect(phoebe.days.get('2026-08-02')).toMatchObject({calls: 934, freshInput: 8224871,  cacheRead: 353372928, output: 487086, gapsOverWindow: 7});

        // The 2026-08-08 ablation day (post-reset, capped arm begins)
        expect(iris.days.get('2026-08-08')).toMatchObject({calls: 253, freshInput: 814684, cacheRead: 69824000, output: 236271, gapsOverWindow: 2});
        expect(phoebe.days.get('2026-08-08')).toMatchObject({calls: 206, freshInput: 2818972, cacheRead: 39663616, output: 170364, gapsOverWindow: 2});
    });

    test('the ablation flag renders the capped-vs-control needle comparison (AC-4)', () => {
        const seats = [
            buildSeat('iris',   'kimi-code', parseKimiWire(wireFixture)),
            buildSeat('phoebe', 'opencode',  parseOpencodeRows(rowsFixture))
        ];
        const report = renderReport(seats, {ablation: true});

        expect(report).toContain(`capped at ${ABLATION.capTokens.toLocaleString('en-US')}`);
        // 08-08 needle tokens: iris 814,684+236,271; phoebe 2,818,972+170,364
        expect(report).toContain('- 2026-08-08: iris needle tokens 1,050,955 · phoebe needle tokens 2,989,336');
    });

    test('CLI end-to-end over --fixtures prints the published drain table with the needle column (AC-1)', () => {
        const output = execFileSync('node', [scriptPath, '--fixtures', fixtureDir], {encoding: 'utf8'});

        expect(output).toContain('| 2026-07-31 | iris | 253 | 1,285,993 | 82,288,640 | 0 | 234,556 | 83,809,189 | 5.07% | 1 |');
        expect(output).toContain('| 2026-08-01 | phoebe | 603 | 11,602,266 | 332,071,424 | 0 | 366,113 | 344,039,803 | 39.89% | 9 |');
        expect(output).toContain('| 2026-08-02 | iris | 1,449 | 5,112,472 | 686,494,464 | 0 | 736,375 | 692,343,311 | 19.50% | 0 |');
        expect(output).toContain('| 2026-08-02 | phoebe | 934 | 8,224,871 | 353,372,928 | 0 | 487,086 | 362,084,885 | 29.04% | 7 |');
    });

    test('CLI --help exits 0 and documents --ablation and the public flags (AC-4)', () => {
        const output = execFileSync('node', [scriptPath, '--help'], {encoding: 'utf8'});

        expect(output).toContain('--antigravity-root');
        expect(output).toContain('--antigravity-seat');
        expect(output).toContain('--ablation');
        expect(output).toContain('--fixtures');
        expect(output).toContain('--opencode-rows');
        expect(output).toContain('--kimi-root');
        expect(output).toContain('--from');
    });

    test('CLI --from/--to bounds the rendered window', () => {
        const output = execFileSync('node', [scriptPath, '--fixtures', fixtureDir, '--from', '2026-08-01', '--to', '2026-08-01'], {encoding: 'utf8'});

        expect(output).toContain('2026-08-01');
        expect(output).not.toContain('2026-07-31');
        expect(output).not.toContain('2026-08-02');
    });

    test('antigravity transcript parser counts PLANNER_RESPONSE + CHECKPOINT compactions and >50K cold prefills', () => {
        expect(isColdPrefill(50_000, 0)).toBe(false);
        expect(isColdPrefill(50_001, 0)).toBe(true);
        expect(isColdPrefill(60_000, 5_000)).toBe(true);   // 7.7% cache hit (<10%)
        expect(isColdPrefill(60_000, 12_000)).toBe(false); // 16.7% cache hit (>=10%)

        const records = parseAntigravityTranscript([
            JSON.stringify({type: 'USER_INPUT', created_at: '2026-11-19T10:00:00Z', content: 'hi'}),
            JSON.stringify({type: 'PLANNER_RESPONSE', created_at: '2026-11-19T10:01:00Z', input_tokens: 34_000, cache_read_tokens: 0, output_tokens: 800}),
            JSON.stringify({type: 'PLANNER_RESPONSE', created_at: '2026-11-19T10:02:00Z', input_tokens: 110_000, cache_read_tokens: 0, output_tokens: 1_200}),
            JSON.stringify({type: 'CHECKPOINT', created_at: '2026-11-19T10:05:00Z', input_tokens: 4_500, cache_read_tokens: 508_000, output_tokens: 9_500}),
            'not-valid-json'
        ].join('\n'), {model: 'gemini-4-carbon', role: 'root'});

        expect(records).toHaveLength(3);
        expect(records[0]).toMatchObject({freshInput: 34_000, coldPrefills: 0, compactions: 0, role: 'root', family: 'gemini'});
        expect(records[1]).toMatchObject({freshInput: 110_000, coldPrefills: 1, compactions: 0, role: 'root'});
        expect(records[2]).toMatchObject({freshInput: 4_500, cacheRead: 508_000, output: 9_500, coldPrefills: 0, compactions: 1});
    });

    test('antigravity SQLite + JSONL reader aggregates recursive (root + child) usage read-only with zero WAL creation', () => {
        const {rootDir, maryamRootId} = antigravityFixture;

        // Verify `used_claude\0false\0gemini-4-carbon` in gen_metadata resolves to gemini-4-carbon, never claude
        expect(readAntigravityConversationModel(path.join(rootDir, 'conversations', `${maryamRootId}.db`))).toBe('gemini-4-carbon');

        const maryamRecords = collectAntigravityRecords(rootDir, {workspaceFilter: 'neo-gemini-maryam'});
        const juliaRecords  = collectAntigravityRecords(rootDir, {workspaceFilter: 'neo-gemini-julia'});
        const maryamSeat    = buildSeat('maryam', 'antigravity', maryamRecords);
        const juliaSeat     = buildSeat('julia',  'antigravity', juliaRecords);

        expect(maryamSeat.family).toBe('gemini');
        expect(maryamSeat.days.get('2026-11-19')).toMatchObject({
            calls       : 6,
            rootCalls   : 4,
            childCalls  : 2,
            freshInput  : 248_000,
            cacheRead   : 785_000,
            coldPrefills: 2,
            compactions : 1,
            output      : 17_000
        });
        expect(juliaSeat.days.get('2026-11-19')).toMatchObject({
            calls       : 1,
            rootCalls   : 1,
            childCalls  : 0,
            freshInput  : 30_000,
            cacheRead   : 150_000,
            coldPrefills: 0,
            compactions : 0,
            output      : 1_200
        });

        // Strict read-only open check: zero -wal or -shm sidecar files created on inspected stores
        expect(fs.existsSync(path.join(rootDir, 'conversation_summaries.db-wal'))).toBe(false);
        expect(fs.existsSync(path.join(rootDir, 'conversation_summaries.db-shm'))).toBe(false);
        expect(fs.existsSync(path.join(rootDir, 'conversations', `${maryamRootId}.db-wal`))).toBe(false);
    });

    test('antigravity reader degrades gracefully when optional SQLite files are absent', () => {
        const jsonlOnlyRoot = path.join(fixtureDir, 'antigravity-jsonl-only');
        const logDir        = path.join(jsonlOnlyRoot, 'brain', '55555555-5555-4555-8555-555555555555', '.system_generated/logs');
        fs.mkdirSync(logDir, {recursive: true});
        fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), `${JSON.stringify({
            type             : 'PLANNER_RESPONSE',
            created_at       : '2026-11-19T12:00:00Z',
            input_tokens     : 75_000,
            cache_read_tokens: 0,
            output_tokens    : 2_500
        })}\n`);

        expect(readAntigravitySummariesDb(path.join(jsonlOnlyRoot, 'conversation_summaries.db'))).toEqual({summaries: [], parents: []});
        expect(readAntigravityConversationModel(path.join(jsonlOnlyRoot, 'conversations/missing.db'))).toBe('');

        const seat = buildSeat('antigravity', 'antigravity', collectAntigravityRecords(jsonlOnlyRoot));
        expect(seat.family).toBeNull();
        expect(seat.days.get('2026-11-19')).toMatchObject({
            calls       : 1,
            rootCalls   : 1,
            childCalls  : 0,
            freshInput  : 75_000,
            coldPrefills: 1,
            output      : 2_500
        });
    });

    test('seatCostReport.mjs introduces zero os.homedir() antigravity or claude derivations (ADR-0019 §3 B5)', () => {
        const source      = fs.readFileSync(scriptPath, 'utf8');
        const homedirUses = source.split('\n').filter(line => line.includes('os.homedir()'));

        expect(source).not.toContain('.gemini/antigravity');
        expect(source).not.toMatch(/['"`][^'"`]*\.claude\b/);
        expect(homedirUses).toHaveLength(2); // strictly the pre-existing kimi-code + opencode defaults
    });

    test('claude transcript parser dedupes streaming message.id/uuid chunks and enforces assistant/non-synthetic boundary (#2167)', () => {
        const content = [
            'not-json',
            JSON.stringify({type: 'user', uuid: 'u1', timestamp: '2026-12-06T10:00:00Z', message: {role: 'user', model: 'claude-opus-5-5', usage: {input_tokens: 999, output_tokens: 99}}}),
            JSON.stringify({type: 'assistant', uuid: 'u2a', timestamp: '2026-12-06T10:00:01Z', message: {id: 'msg_1', role: 'assistant', model: 'claude-opus-5-5', usage: {input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 120_000, cache_creation: {ephemeral_1h_input_tokens: 120_000}, output_tokens: 10}}}),
            JSON.stringify({type: 'assistant', uuid: 'u2b', timestamp: '2026-12-06T10:00:02Z', message: {id: 'msg_1', role: 'assistant', model: 'claude-opus-5-5', usage: {input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 120_000, cache_creation: {ephemeral_1h_input_tokens: 120_000}, output_tokens: 300}}}),
            // Fallback uuid dedupe when message.id is absent + cacheWrite derived from 5m+1h when aggregate field omitted
            JSON.stringify({type: 'assistant', uuid: 'u-no-msgid', timestamp: '2026-12-06T10:05:00Z', message: {role: 'assistant', model: 'claude-fable-5-2', usage: {input_tokens: 20, cache_read_input_tokens: 120_000, cache_creation: {ephemeral_5m_input_tokens: 1_500}, output_tokens: 50}}}),
            JSON.stringify({type: 'assistant', uuid: 'u-no-msgid', timestamp: '2026-12-06T10:05:01Z', message: {role: 'assistant', model: 'claude-fable-5-2', usage: {input_tokens: 20, cache_read_input_tokens: 120_000, cache_creation: {ephemeral_5m_input_tokens: 1_500}, output_tokens: 200}}}),
            // Excluded replies
            JSON.stringify({type: 'assistant', uuid: 'u-syn', timestamp: '2026-12-06T10:06:00Z', message: {id: 'msg_syn', role: 'assistant', model: '<synthetic>', usage: {input_tokens: 500, output_tokens: 50}}}),
            JSON.stringify({type: 'assistant', uuid: 'u-err', isApiErrorMessage: true, timestamp: '2026-12-06T10:07:00Z', message: {id: 'msg_err', role: 'assistant', model: 'claude-opus-5-5', usage: {input_tokens: 500, output_tokens: 50}}}),
            JSON.stringify({type: 'assistant', uuid: 'u-side', isSidechain: true, timestamp: '2026-12-06T10:08:00Z', message: {id: 'msg_side', role: 'assistant', model: 'claude-sonnet-4-6', usage: {input_tokens: 500, output_tokens: 50}}})
        ].join('\n');

        const records = parseClaudeTranscript(content);

        expect(records).toHaveLength(2);
        expect(records[0]).toMatchObject({freshInput: 100, cacheRead: 0, cacheWrite: 120_000, cacheWrite1h: 120_000, cacheWrite5m: 0, output: 300, coldPrefills: 1, family: 'claude'});
        expect(records[1]).toMatchObject({freshInput: 20, cacheRead: 120_000, cacheWrite: 1_500, cacheWrite1h: 0, cacheWrite5m: 1_500, output: 200, coldPrefills: 0, family: 'claude'})
    });

    test('claude collector excludes subagents/, dedupes resumed transcripts, counts >1h gaps, and runs standalone via CLI (#2167)', () => {
        const {rootDir, sessionAId} = claudeFixture;
        const records               = collectClaudeRecords(rootDir);
        const seat                  = buildSeat('grace', 'claude-code', records);

        expect(seat.family).toBe('claude');
        expect(seat.days.get('2026-12-06')).toMatchObject({
            calls         : 4,
            freshInput    : 500,
            cacheRead     : 370_000,
            cacheWrite    : 380_000,
            cacheWrite1h  : 370_000,
            cacheWrite5m  : 10_000,
            coldPrefills  : 2,
            gapsOverWindow: 1,
            output        : 1_900
        });

        const sampleUuid = '095892f3-027f-47aa-8092-a13ae31f72ca';
        const mdOutput   = execFileSync('node', [
            scriptPath,
            '--claude-seat', `grace=${rootDir}`,
            '--claude-seat', `${sampleUuid}=${rootDir}`
        ], {encoding: 'utf8'});

        expect(mdOutput).toContain('## Claude Code');
        expect(mdOutput).toContain('| 2026-12-06 | grace | 4 | 500 | 370,000 | 380,000 (370,000/10,000) | 2 | 1 | 1,900 |');
        expect(mdOutput).toContain('| 2026-12-06 | <redacted-uuid> | 4 | 500 | 370,000 | 380,000 (370,000/10,000) | 2 | 1 | 1,900 |');
        expect(mdOutput).not.toContain(sampleUuid);
        expect(mdOutput).not.toContain(sessionAId);
        expect(mdOutput).not.toContain(rootDir);

        const jsonOutput = JSON.parse(execFileSync('node', [
            scriptPath,
            '--claude-root', rootDir,
            '--json'
        ], {encoding: 'utf8'}));

        expect(jsonOutput.claude).toMatchObject({
            family : 'claude',
            harness: 'claude-code',
            days   : {
                '2026-12-06': {
                    calls         : 4,
                    freshInput    : 500,
                    cacheRead     : 370_000,
                    cacheWrite    : 380_000,
                    cacheWrite1h  : 370_000,
                    cacheWrite5m  : 10_000,
                    coldPrefills  : 2,
                    gapsOverWindow: 1,
                    output        : 1_900
                }
            }
        });

        const failed = spawnSync('node', [scriptPath, '--claude-root', `/Users/alice/missing-${sampleUuid}`], {encoding: 'utf8'});
        expect(failed.status).toBe(1);
        expect(failed.stderr).toContain('--claude-root');
        expect(failed.stderr).toContain('ENOENT');
        expect(failed.stderr).not.toContain(sampleUuid);
        expect(failed.stderr).not.toContain('/Users/alice')
    });

    test('claude parser rejects malformed non-numeric or negative counters before dedupe and aggregation (#2167)', () => {
        const content = [
            // Valid snapshot for msg_mix_1
            JSON.stringify({type: 'assistant', uuid: 'u-m1-ok', timestamp: '2026-12-06T12:00:00Z', message: {id: 'msg_mix_1', role: 'assistant', model: 'claude-opus-5-5', usage: {input_tokens: 100, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 1_000, cache_creation: {ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 0}, output_tokens: 450}}}),
            // Malformed duplicate sharing msg_mix_1 with string output_tokens must NOT overwrite valid snapshot or coerce strings
            JSON.stringify({type: 'assistant', uuid: 'u-m1-bad-str', timestamp: '2026-12-06T12:00:01Z', message: {id: 'msg_mix_1', role: 'assistant', model: 'claude-opus-5-5', usage: {input_tokens: 100, output_tokens: '99999'}}}),
            // Malformed standalone rows: string cache_creation component, negative counter, non-finite counter, non-object cache_creation
            JSON.stringify({type: 'assistant', uuid: 'u-m2-bad-cc', timestamp: '2026-12-06T12:01:00Z', message: {id: 'msg_mix_2', role: 'assistant', model: 'claude-opus-5-5', usage: {input_tokens: 10, cache_creation: {ephemeral_1h_input_tokens: '5000'}, output_tokens: 20}}}),
            JSON.stringify({type: 'assistant', uuid: 'u-m3-neg', timestamp: '2026-12-06T12:02:00Z', message: {id: 'msg_mix_3', role: 'assistant', model: 'claude-opus-5-5', usage: {input_tokens: 10, cache_read_input_tokens: -5, output_tokens: 20}}}),
            JSON.stringify({type: 'assistant', uuid: 'u-m4-cc-arr', timestamp: '2026-12-06T12:03:00Z', message: {id: 'msg_mix_4', role: 'assistant', model: 'claude-opus-5-5', usage: {input_tokens: 10, cache_creation: [], output_tokens: 20}}}),
            JSON.stringify({type: 'assistant', uuid: 'u-m5-bad-agg', timestamp: '2026-12-06T12:04:00Z', message: {id: 'msg_mix_5', role: 'assistant', model: 'claude-opus-5-5', usage: {input_tokens: 10, cache_creation_input_tokens: '200', output_tokens: 20}}}),
            // Second valid row
            JSON.stringify({type: 'assistant', uuid: 'u-m6-ok', timestamp: '2026-12-06T12:05:00Z', message: {id: 'msg_mix_6', role: 'assistant', model: 'claude-opus-5-5', usage: {input_tokens: 50, cache_read_input_tokens: 5_000, output_tokens: 150}}})
        ].join('\n');

        const records = parseClaudeTranscript(content);
        const seat    = buildSeat('grace', 'claude-code', records);
        const day     = seat.days.get('2026-12-06');

        expect(records).toHaveLength(2);
        expect(day).toMatchObject({
            calls       : 2,
            freshInput  : 150,
            cacheRead   : 10_000,
            cacheWrite  : 1_000,
            cacheWrite5m: 1_000,
            cacheWrite1h: 0,
            output      : 600
        });
        expect(typeof day.output).toBe('number');
        expect(typeof day.cacheWrite).toBe('number');
        expect(typeof day.cacheWrite1h).toBe('number')
    });

    test('claude CLI stdout and error stderr stay safe when explicit paths contain spaces (#2167)', () => {
        const spacedDir  = path.join(fixtureDir, 'My Claude Projects', 'Secret Folder');
        const spacedFile = path.join(spacedDir, 'session with spaces.jsonl');
        const sampleUuid = '095892f3-027f-47aa-8092-a13ae31f72ca';

        fs.mkdirSync(spacedDir, {recursive: true});
        fs.writeFileSync(spacedFile, `${JSON.stringify({
            type     : 'assistant',
            uuid     : 'u-space-1',
            timestamp: '2026-12-06T14:00:00.000Z',
            message  : {
                id   : 'msg_space_001',
                role : 'assistant',
                model: 'claude-opus-5-5',
                usage: {input_tokens: 40, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 500, cache_creation: {ephemeral_5m_input_tokens: 500}, output_tokens: 120}
            }
        })}\n`);

        const mdOut   = execFileSync('node', [scriptPath, '--claude-seat', `grace=${spacedDir}`], {encoding: 'utf8'});
        const jsonOut = execFileSync('node', [scriptPath, '--claude-root', spacedDir, '--json'], {encoding: 'utf8'});

        for (const out of [mdOut, jsonOut]) {
            expect(out).not.toContain('My Claude Projects');
            expect(out).not.toContain('Secret Folder');
            expect(out).not.toContain(spacedDir);
        }

        expect(mdOut).toContain('| 2026-12-06 | grace | 1 | 40 | 20,000 | 500 (0/500) | 0 | 0 | 120 |');
        expect(JSON.parse(jsonOut).claude.days['2026-12-06']).toMatchObject({calls: 1, freshInput: 40, cacheRead: 20_000, cacheWrite: 500, output: 120});

        // Redactor also scrubs quoted filesystem paths with spaces
        expect(redactSensitiveTokens(`ENOENT: stat '/Users/alice/My Claude Projects/Secret Folder/${sampleUuid}'`))
            .toBe(`ENOENT: stat '<redacted-path>'`);

        // Missing path with spaces reports flag + code only, never any path segment
        const missing = spawnSync('node', [scriptPath, '--claude-root', `/Users/alice/My Claude Projects/Secret Folder/missing-${sampleUuid}`], {encoding: 'utf8'});
        expect(missing.status).toBe(1);
        expect(missing.stderr).toContain('--claude-root');
        expect(missing.stderr).toContain('ENOENT');
        expect(missing.stderr).not.toContain('My Claude Projects');
        expect(missing.stderr).not.toContain('Secret Folder');
        expect(missing.stderr).not.toContain(sampleUuid);
        expect(missing.stderr).not.toContain('/Users/alice');

        // File instead of directory with spaces reports flag only, never the path
        const notDir = spawnSync('node', [scriptPath, '--claude-seat', `grace=${spacedFile}`], {encoding: 'utf8'});
        expect(notDir.status).toBe(1);
        expect(notDir.stderr).toContain('--claude-seat');
        expect(notDir.stderr).toContain('not a directory');
        expect(notDir.stderr).not.toContain('My Claude Projects');
        expect(notDir.stderr).not.toContain('Secret Folder');
        expect(notDir.stderr).not.toContain('session with spaces');

        // Malformed --claude-seat spec containing a path with spaces never echoes the raw spec
        const badSpec = spawnSync('node', [scriptPath, '--claude-seat', '/Users/alice/My Claude Projects/Secret Folder'], {encoding: 'utf8'});
        expect(badSpec.status).toBe(1);
        expect(badSpec.stderr).toContain('--claude-seat');
        expect(badSpec.stderr).not.toContain('My Claude Projects');
        expect(badSpec.stderr).not.toContain('Secret Folder');
        expect(badSpec.stderr).not.toContain('/Users/alice')
    });

    test('output and CLI errors redact session UUIDs, file:// URIs, and local filesystem paths', () => {
        const sampleUuid = '095892f3-027f-47aa-8092-a13ae31f72ca';
        const samplePath = '/Users/alice/.gemini/antigravity/brain';
        const redacted   = redactSensitiveTokens(`seat ${sampleUuid} at ${samplePath} and file:///var/tmp/secret/log.jsonl`);

        expect(redacted).not.toContain(sampleUuid);
        expect(redacted).not.toContain('/Users/alice');
        expect(redacted).not.toContain('/var/tmp/secret');
        expect(redacted).toContain('<redacted-uuid>');
        expect(redacted).toContain('<redacted-path>');

        const mdOutput = execFileSync('node', [
            scriptPath,
            '--antigravity-seat', `maryam=${antigravityFixture.rootDir}#neo-gemini-maryam`,
            '--antigravity-seat', `${sampleUuid}=${antigravityFixture.rootDir}#neo-gemini-julia`
        ], {encoding: 'utf8'});

        expect(mdOutput).toContain('## Antigravity (root + child)');
        expect(mdOutput).toContain('| 2026-11-19 | maryam | 6 (4+2) | 248,000 | 785,000 | 2 | 1 | 17,000 |');
        expect(mdOutput).toContain('| 2026-11-19 | <redacted-uuid> | 1 (1+0) | 30,000 | 150,000 | 0 | 0 | 1,200 |');
        expect(mdOutput).not.toContain(sampleUuid);
        expect(mdOutput).not.toContain(antigravityFixture.maryamRootId);
        expect(mdOutput).not.toContain(antigravityFixture.rootDir);

        const jsonOutput = JSON.parse(execFileSync('node', [
            scriptPath,
            '--antigravity-root', antigravityFixture.rootDir,
            '--json'
        ], {encoding: 'utf8'}));

        expect(jsonOutput.antigravity).toMatchObject({
            family : 'gemini',
            harness: 'antigravity',
            days   : {
                '2026-11-19': {
                    calls       : 7,
                    rootCalls   : 5,
                    childCalls  : 2,
                    freshInput  : 278_000,
                    cacheRead   : 935_000,
                    coldPrefills: 2,
                    compactions : 1,
                    output      : 18_200
                }
            }
        });

        const failed = spawnSync('node', [scriptPath, '--antigravity-root', `/Users/alice/missing-${sampleUuid}`], {encoding: 'utf8'});
        expect(failed.status).toBe(1);
        expect(failed.stderr).not.toContain(sampleUuid);
        expect(failed.stderr).not.toContain('/Users/alice');
    });
});
