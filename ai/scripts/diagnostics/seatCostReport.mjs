import fs              from 'node:fs';
import path            from 'node:path';
import process         from 'node:process';
import {createRequire} from 'node:module';
import {isEntryModule} from '../../services/shared/isEntryModule.mjs';

/**
 * Pre-Flight (structural fast-path): authoring `ai/scripts/diagnostics/seatCostReport.mjs`
 * matches sibling pattern of `ai/scripts/diagnostics/review-cost-meter.mjs` in
 * `ai/scripts/diagnostics/` (local Agent OS cost-forensics CLI: argument parsing, pure exported
 * functions, main-guard execution, usage-on-error); sibling-file-lift applies; no novel
 * directory choice.
 *
 * @summary Per-seat session-cost reporter for the swarm's harness seats.
 *
 * Aggregates the three harness-local token ledgers into one per-seat, per-day table:
 *   - acp: explicit seat usage directory (`daily.jsonl` written by `acp/usageStore.mjs`,
 *     daily-aggregated turn and token counters with no home-directory fallback; renders
 *     `unmeasured` for `gaps>warm` because daily lines carry neither per-call timestamps nor
 *     model identity).
 *   - antigravity: explicit `<root>/brain/<id>/.system_generated/logs/transcript.jsonl`
 *     (`PLANNER_RESPONSE` + `CHECKPOINT` steps), `<root>/conversation_summaries.db`
 *     (`(root + child)` recursive lineage + optional workspace filter), and optional
 *     `<root>/conversations/<id>.db` (`gen_metadata` model ID), opened `{readonly: true,
 *     fileMustExist: true}` with no home-directory fallback.
 *   - claude-code: explicit session transcript directory (`*.jsonl`, skipping `subagents/`),
 *     assistant `message.usage` lines (`input_tokens`, `cache_read_input_tokens`,
 *     `cache_creation_input_tokens` + `1h`/`5m` breakdown, `output_tokens`), excluding
 *     `isSidechain`, `isApiErrorMessage`, and `<synthetic>` replies, deduplicated by
 *     `message.id` (falling back to `uuid`) with no home-directory fallback.
 *
 * Harnesses without a ledger reader produce NO rows and are named on the report's coverage
 * line ({@link LEDGER_READERS}) — a missing source must be as visible as a missing measurement.
 *
 * Provider-family classification is preserved through ingestion: each record carries its
 * model identity (`model` / `providerID` / `modelID`) and the seat's warm window
 * resolves from the classified family — a GPT-backed seat renders `unmeasured`,
 * never an invented number.
 *
 * Origin: the 2026-08-08 flatrate-drain forensics (the swarm's two K3 seats drained a weekly
 * provider quota in ~3 days; the harness was exonerated, session-context accumulation was not).
 * Core aggregation lifted from @neo-kimi-iris's `burn-analysis.mjs` / `cache-ttl*.mjs` seat
 * scripts, hardened into a fixture-validated CLI. This script is deliberately graphless: a
 * diagnostics CLI does not import AiConfig (the boundary mirrors `ai/daemons/wake/`).
 *
 * The "est. needle" column is the fresh-input+output share of an empirically estimated weekly
 * quota of ~30M billable tokens ({@link NEEDLE_WEEK_TOKENS}) — derived from two observed
 * drain-week walls (2026-07-24→26 and 07-31→08-02) and the operator's 97→100% single-turn
 * observation. It is an estimate; the provider dashboard remains the calibration authority.
 */

const DAY_MS                           = 86_400_000;
const NEEDLE_WEEK_TOKENS               = 30_000_000;
const COLD_PREFILL_MIN_FRESH_TOKENS    = 50_000;
const COLD_PREFILL_MAX_CACHE_HIT_RATIO = 0.1;

const UUID_PATTERN        = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const FILE_URI_PATTERN    = /\bfile:\/\/[^\s"'`|)\]]+/gi;
const QUOTED_PATH_PATTERN = /(['"`])(?:\/(?:Users|home|private|var|tmp|opt|etc|Volumes|mnt|root)\/[^'"`\n]+|[A-Za-z]:\\[^'"`\n]+)\1/g;
const WIN_PATH_PATTERN    = /\b[A-Za-z]:\\[^\s"'`|)\]]+/g;
const UNIX_ROOT_PATTERN   = /(^|[\s"'`(=:|,])\/(?:Users|home|private|var|tmp|opt|etc|Volumes|mnt|root)(?:\/[^\s"'`|)\]:,]+)+/g;
const UNIX_MULTI_PATTERN = /(^|[\s"'`(=:|,])\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g;

/**
 * Warm windows keyed by provider FAMILY (never by harness — a harness can host any provider).
 * Anthropic has three documented branches — default TTL 5min, extended 1h at 2× write cost, and
 * a drop to 5min inside subscription overage — and this table operationalizes the **1h branch as
 * the claude baseline**: first-party harness read from @neo-opus-ada's Claude Code seat
 * (2026-08-09), where 1h is the normal regime and the 5min drop arrives only with overage.
 * Encoding the 5min overage branch instead would INVERT the safeguard: kimi's failure mode is
 * idling past the cliff into a full re-bill, while a claude seat judged cold at 6 minutes gets
 * sunset ~12× too early and PAYS the 60–150k fresh-boot cost to dodge a re-bill that was not
 * coming. Per-harness qualifier: the read is first-party for Claude Code (reconfirmed
 * 2026-12-06); Claude Desktop stays unmeasured and reader-less ({@link LEDGER_READERS}) until its
 * own reading lands. GPT and Gemini: unmeasured — the column renders `unmeasured`,
 * never an invented number. Kimi (both harnesses, K3): measured TTL-cliff onset — hit ratio holds
 * ≥92% through ~20min gaps and degrades to ~0% past 1h (2026-08-08 cross-harness measurement).
 * @type {Object<String,Number|null>}
 */
export const WARM_WINDOWS = {
    'kimi'  : 20 * 60 * 1000,
    'claude': 60 * 60 * 1000,
    'gpt'   : null,
    'gemini': null
};

/**
 * Ledger-reader coverage keyed by HARNESS (a reader is the code that extracts a seat's token
 * ledger; a family's warm window is a separate axis). `false` means no reader exists — such a
 * harness produces NO rows in the report, and a missing source must be as visible as a missing
 * measurement: a `null` warm window renders `unmeasured`, but a reader-less harness renders
 * nothing at all, and the two look identical to whoever reads the output unless the coverage
 * line names it ({@link renderReport}).
 * @type {Object<String,Boolean>}
 */
export const LEDGER_READERS = {
    'acp'           : true,
    'antigravity'   : true,
    'claude-code'   : true,
    'claude-desktop': false,
    'codex'         : false
};

/**
 * The capped/uncapped ablation arms (operator-routed experiment, 2026-08-08): iris runs a
 * 650K `max_context_size` cap from this date; phoebe is the uncapped control.
 * @type {Object}
 */
export const ABLATION = {cappedSeat: 'iris', controlSeat: 'phoebe', cappedFrom: '2026-08-08', capTokens: 650_000};

const dayOf = time => new Date(time).toISOString().slice(0, 10);

const blankBucket = () => ({
    calls       : 0,
    rootCalls   : 0,
    childCalls  : 0,
    freshInput  : 0,
    cacheRead   : 0,
    cacheWrite  : 0,
    cacheWrite1h: 0,
    cacheWrite5m: 0,
    output      : 0,
    coldPrefills: 0,
    compactions : 0
});

/**
 * @summary Scrubs session UUIDs, `file://` URIs, and local filesystem paths from report text.
 * @param {String} text
 * @returns {String}
 */
export function redactSensitiveTokens(text) {
    return String(text ?? '')
        .replace(FILE_URI_PATTERN, '<redacted-path>')
        .replace(QUOTED_PATH_PATTERN, '$1<redacted-path>$1')
        .replace(UUID_PATTERN, '<redacted-uuid>')
        .replace(WIN_PATH_PATTERN, '<redacted-path>')
        .replace(UNIX_ROOT_PATTERN, '$1<redacted-path>')
        .replace(UNIX_MULTI_PATTERN, '$1<redacted-path>')
}

/**
 * @summary Parses an optional token counter: absent (`undefined`/`null`) resolves to `0`; any
 * present value must be a finite non-negative number, returning `null` when malformed.
 * @param {*} value
 * @returns {Number|null}
 * @private
 */
function parseTokenCount(value) {
    if (value === undefined || value === null) return 0;

    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Classifies one ledger record's provider family from its model identity. Unknown identity
 * returns `null` — the honest signal that renders `unmeasured` downstream.
 *
 * @param {Object}   [identity]
 * @param {String}   [identity.model]      transcript `model` field (e.g. `kimi/k3`, `gemini-4-carbon`)
 * @param {String}   [identity.providerID] optional provider identifier (e.g. `kimi-for-coding`)
 * @param {String}   [identity.modelID]    optional model identifier (e.g. `k3`)
 * @returns {'kimi'|'claude'|'gpt'|'gemini'|null}
 */
export function classifyProviderFamily({model, providerID, modelID} = {}) {
    const haystack = `${model || ''} ${providerID || ''} ${modelID || ''}`.toLowerCase();

    if (/kimi|moonshot|\bk3\b/.test(haystack))                             return 'kimi';
    if (/claude|anthropic/.test(haystack))                                 return 'claude';
    if (/gpt|openai|o[134]-/.test(haystack))                               return 'gpt';
    if (/gemini|google|\b(?:carbon|neon|hydrogen|argon)\b/.test(haystack)) return 'gemini';

    return null
}

/**
 * Resolves a seat's provider family as the modal family across its records. A seat runs one
 * provider in practice; on a tie or empty input the first-seen family wins, and records with
 * no model identity abstain. `null` when no record carries classifiable identity.
 *
 * @param {Array<{family:(String|null)}>} records
 * @returns {'kimi'|'claude'|'gpt'|null}
 */
export function resolveSeatFamily(records) {
    const counts = new Map();

    for (const r of records) {
        if (!r.family) continue;
        counts.set(r.family, (counts.get(r.family) || 0) + 1);
    }

    let winner = null, best = 0;

    for (const [family, count] of counts) {
        if (count > best) { winner = family; best = count; }
    }

    return winner
}

/**
 * @summary Lazily requires `better-sqlite3` and opens a SQLite file strictly read-only.
 * @param {String} dbPath
 * @returns {Object}
 */
function openReadonlySqlite(dbPath) {
    let Database;

    try {
        Database = createRequire(import.meta.url)('better-sqlite3');
    } catch {
        throw new Error(`reading ${redactSensitiveTokens(dbPath)} needs better-sqlite3 (brain-tier install); use --fixtures for a native-free run`);
    }

    return new Database(dbPath, {readonly: true, fileMustExist: true})
}

/**
 * @summary Evaluates whether an invocation represents a >50K full-context cold re-prefill.
 * @param {Number} freshInput
 * @param {Number} cacheRead
 * @returns {Boolean}
 */
export function isColdPrefill(freshInput, cacheRead) {
    if (freshInput <= COLD_PREFILL_MIN_FRESH_TOKENS) return false;
    const totalInput = freshInput + cacheRead;
    return cacheRead === 0 || (totalInput > 0 && (cacheRead / totalInput) < COLD_PREFILL_MAX_CACHE_HIT_RATIO)
}

/**
 * @summary Parses Antigravity `transcript.jsonl` `PLANNER_RESPONSE` and `CHECKPOINT` steps into usage records.
 * @param {String} content
 * @param {Object} [options]
 * @param {String} [options.model='']
 * @param {'root'|'child'} [options.role='root']
 * @returns {Array<{time:Number, freshInput:Number, cacheRead:Number, cacheWrite:Number, output:Number, coldPrefills:Number, compactions:Number, role:String, model:String, family:(String|null)}>}
 */
export function parseAntigravityTranscript(content, {model = '', role = 'root'} = {}) {
    const normalizedRole = role === 'child' ? 'child' : 'root';
    const records        = [];

    for (const line of String(content || '').split('\n')) {
        if (!line.includes('PLANNER_RESPONSE') && !line.includes('CHECKPOINT')) continue;

        try {
            const rec = JSON.parse(line);

            if (rec.type !== 'PLANNER_RESPONSE' && rec.type !== 'CHECKPOINT') continue;

            const time = Date.parse(rec.created_at);

            if (!Number.isFinite(time)) continue;

            const hasTokens = typeof rec.input_tokens === 'number'
                || typeof rec.cache_read_tokens === 'number'
                || typeof rec.output_tokens === 'number';

            if (rec.type === 'PLANNER_RESPONSE' && !hasTokens) continue;

            const freshInput    = rec.input_tokens      || 0;
            const cacheRead     = rec.cache_read_tokens || 0;
            const output        = rec.output_tokens     || 0;
            const resolvedModel = rec.model || model || '';

            records.push({
                time,
                freshInput,
                cacheRead,
                cacheWrite  : 0,
                output,
                coldPrefills: isColdPrefill(freshInput, cacheRead) ? 1 : 0,
                compactions : rec.type === 'CHECKPOINT' ? 1 : 0,
                role        : normalizedRole,
                model       : resolvedModel,
                family      : classifyProviderFamily({model: resolvedModel})
            });
        } catch {}
    }

    return records
}

/**
 * @summary Reads `conversation_summaries.db` strictly read-only, returning empty lists when absent.
 * @param {String} dbPath
 * @returns {{summaries:Array<Object>, parents:Array<Object>}}
 */
export function readAntigravitySummariesDb(dbPath) {
    if (!dbPath || !fs.existsSync(dbPath)) {
        return {summaries: [], parents: []}
    }

    const db = openReadonlySqlite(dbPath);

    try {
        const tables = new Set(
            db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map(r => r.name)
        );
        const summaries = tables.has('conversation_summaries')
            ? db.prepare(`SELECT conversation_id, parent_conversation_id, nesting_depth, workspace_uris, app_data_dir FROM conversation_summaries`).all()
            : [];
        const parents = tables.has('conversation_parents')
            ? db.prepare(`SELECT conversation_id, parent_id FROM conversation_parents`).all()
            : [];

        return {summaries, parents}
    } finally {
        db.close();
    }
}

/**
 * @summary Extracts the hyphenated model identifier from an optional per-conversation `gen_metadata` SQLite store.
 * @param {String} dbPath
 * @returns {String}
 */
export function readAntigravityConversationModel(dbPath) {
    if (!dbPath || !fs.existsSync(dbPath)) return '';

    const db = openReadonlySqlite(dbPath);

    try {
        const hasTable = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gen_metadata'`).get();

        if (!hasTable) return '';

        const rows = db.prepare(`SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 5`).all();

        for (const row of rows) {
            const raw   = Buffer.isBuffer(row.data) ? row.data.toString('latin1') : String(row.data || '');
            const match = raw.match(/\b(?:gemini-[a-z0-9.-]+|claude-[a-z0-9.-]+|gpt-[a-z0-9.-]+)\b/i);

            if (match) return match[0].toLowerCase();
        }

        return ''
    } finally {
        db.close();
    }
}

/**
 * @summary Collects `(root + child)` Antigravity usage records from an explicit `appDataDir` root.
 * @param {String} rootDir
 * @param {Object} [options]
 * @param {String|null} [options.workspaceFilter=null]
 * @returns {Array<Object>}
 */
export function collectAntigravityRecords(rootDir, {workspaceFilter = null} = {}) {
    const stat = fs.statSync(rootDir);

    if (!stat.isDirectory()) {
        throw new Error(`antigravity root is not a directory: ${redactSensitiveTokens(rootDir)}`);
    }

    const {summaries, parents} = readAntigravitySummariesDb(path.join(rootDir, 'conversation_summaries.db'));
    const summaryById          = new Map();
    const parentByChild        = new Map();
    const conversationIds      = new Set();

    for (const row of summaries) {
        if (!row?.conversation_id) continue;
        summaryById.set(row.conversation_id, row);
        conversationIds.add(row.conversation_id);

        if (row.parent_conversation_id) {
            parentByChild.set(row.conversation_id, row.parent_conversation_id);
            conversationIds.add(row.parent_conversation_id);
        }
    }

    for (const row of parents) {
        if (!row?.conversation_id || !row?.parent_id) continue;
        if (!parentByChild.has(row.conversation_id)) {
            parentByChild.set(row.conversation_id, row.parent_id);
        }
        conversationIds.add(row.conversation_id);
        conversationIds.add(row.parent_id);
    }

    const brainDir = path.join(rootDir, 'brain');

    if (fs.existsSync(brainDir) && fs.statSync(brainDir).isDirectory()) {
        for (const entry of fs.readdirSync(brainDir)) {
            conversationIds.add(entry);
        }
    }

    const resolveRootId = id => {
        const seen = new Set();
        let   cur  = id;

        while (parentByChild.has(cur) && !seen.has(cur)) {
            seen.add(cur);
            cur = parentByChild.get(cur);
        }

        return cur
    };

    const matchesFilter = rootId => {
        if (!workspaceFilter) return true;
        const rootSummary = summaryById.get(rootId);
        if (!rootSummary) return false;
        const haystack = `${rootSummary.workspace_uris || ''} ${rootSummary.app_data_dir || ''}`;
        return haystack.includes(workspaceFilter)
    };

    const records = [];

    for (const conversationId of [...conversationIds].sort()) {
        const rootId = resolveRootId(conversationId);

        if (!matchesFilter(rootId)) continue;

        const transcriptPath = path.join(brainDir, conversationId, '.system_generated/logs/transcript.jsonl');

        if (!fs.existsSync(transcriptPath)) continue;

        const summary = summaryById.get(conversationId);
        const isChild = rootId !== conversationId || Number(summary?.nesting_depth) > 0;
        const model   = readAntigravityConversationModel(path.join(rootDir, 'conversations', `${conversationId}.db`));

        records.push(...parseAntigravityTranscript(fs.readFileSync(transcriptPath, 'utf8'), {
            model,
            role: isChild ? 'child' : 'root'
        }));
    }

    return records
}

/**
 * @summary Parses Claude Code session JSONL content into deduplicated assistant usage records.
 *
 * Enforces the assistant-usage boundary at the parser: rejects non-assistant records (`user`,
 * `system`, `progress`), `isSidechain: true`, `isApiErrorMessage: true`, and `model: '<synthetic>'`.
 * Deduplicates multi-chunk streaming lines sharing `message.id` (falling back to `uuid`), retaining
 * the most complete token snapshot per API call. Accepts an optional shared `{seen, records}` pair
 * so directory collection deduplicates resumed transcripts across files.
 *
 * @param {String} content
 * @param {Object} [options]
 * @param {Map<String, {index:Number, row:Object}>} [options.seen]
 * @param {Array<Object>} [options.records]
 * @returns {Array<{time:Number, freshInput:Number, cacheRead:Number, cacheWrite:Number, cacheWrite1h:Number, cacheWrite5m:Number, output:Number, coldPrefills:Number, model:String, family:(String|null)}>}
 */
export function parseClaudeTranscript(content, {seen = new Map(), records = []} = {}) {
    for (const line of String(content || '').split('\n')) {
        if (!line.includes('"usage"')) continue;

        try {
            const rec = JSON.parse(line);

            if (rec.isSidechain === true || rec.isApiErrorMessage === true) continue;

            const isAssistant = rec.type === 'assistant' || (rec.type == null && rec.message?.role === 'assistant');

            if (!isAssistant) continue;
            if (rec.message?.role && rec.message.role !== 'assistant') continue;

            const model = typeof rec.message?.model === 'string' ? rec.message.model : '';

            if (model === '<synthetic>') continue;

            const time = Date.parse(rec.timestamp);

            if (!Number.isFinite(time)) continue;

            const u = rec.message?.usage;

            if (!u || typeof u !== 'object' || Array.isArray(u)) continue;

            const cc = u.cache_creation;

            if (cc !== undefined && cc !== null && (typeof cc !== 'object' || Array.isArray(cc))) continue;

            const hasPresentCounter = [
                u.input_tokens,
                u.cache_read_input_tokens,
                u.cache_creation_input_tokens,
                u.output_tokens,
                cc?.ephemeral_5m_input_tokens,
                cc?.ephemeral_1h_input_tokens
            ].some(v => v !== undefined && v !== null);

            if (!hasPresentCounter) continue;

            const freshInput    = parseTokenCount(u.input_tokens);
            const cacheRead     = parseTokenCount(u.cache_read_input_tokens);
            const cacheWrite5m  = parseTokenCount(cc?.ephemeral_5m_input_tokens);
            const cacheWrite1h  = parseTokenCount(cc?.ephemeral_1h_input_tokens);
            const cacheWriteRaw = parseTokenCount(u.cache_creation_input_tokens);
            const output        = parseTokenCount(u.output_tokens);

            if (freshInput === null || cacheRead === null || cacheWrite5m === null
                || cacheWrite1h === null || cacheWriteRaw === null || output === null) {
                continue;
            }

            const cacheWrite = u.cache_creation_input_tokens !== undefined && u.cache_creation_input_tokens !== null
                ? cacheWriteRaw
                : cacheWrite5m + cacheWrite1h;

            const row = {
                time,
                freshInput,
                cacheRead,
                cacheWrite,
                cacheWrite1h,
                cacheWrite5m,
                output,
                coldPrefills: isColdPrefill(freshInput + cacheWrite, cacheRead) ? 1 : 0,
                model,
                family      : classifyProviderFamily({model})
            };

            const msgId = typeof rec.message?.id === 'string' && rec.message.id.trim() ? `msg:${rec.message.id.trim()}` : null;
            const uuid  = typeof rec.uuid === 'string' && rec.uuid.trim() ? `uuid:${rec.uuid.trim()}` : null;
            const key   = msgId || uuid;

            if (!key) {
                records.push(row);
                continue;
            }

            const existing = seen.get(key);

            if (!existing) {
                seen.set(key, {index: records.length, row});
                records.push(row);
                continue;
            }

            const prev           = existing.row;
            const rowTotal       = row.freshInput + row.cacheRead + row.cacheWrite + row.output;
            const prevTotal      = prev.freshInput + prev.cacheRead + prev.cacheWrite + prev.output;
            const isMoreComplete = row.output > prev.output
                || (row.output === prev.output && rowTotal > prevTotal)
                || (row.output === prev.output && rowTotal === prevTotal && row.time > prev.time);

            if (isMoreComplete) {
                records[existing.index] = row;
                existing.row            = row;
            }
        } catch {}
    }

    return records
}

/**
 * @summary Recursively collects deduplicated root Claude Code JSONL usage records from an explicit
 * directory, skipping `subagents/` subdirectories and symlinks. Throws sanitized flag/code errors
 * without echoing raw filesystem paths.
 * @param {String} rootDir
 * @param {Object} [options]
 * @param {String} [options.flag='--claude-root']
 * @returns {Array<Object>}
 */
export function collectClaudeRecords(rootDir, {flag = '--claude-root'} = {}) {
    let stat;

    try {
        stat = fs.statSync(rootDir);
    } catch (error) {
        throw new Error(`cannot read ${flag} directory (${error?.code || 'ERR_FS'})`);
    }

    if (!stat.isDirectory()) {
        throw new Error(`${flag} path is not a directory`);
    }

    const seen    = new Map();
    const records = [];

    const walk = dir => {
        let entries;

        try {
            entries = fs.readdirSync(dir, {withFileTypes: true})
                .sort((a, b) => a.name.localeCompare(b.name));
        } catch (error) {
            throw new Error(`cannot read ${flag} directory (${error?.code || 'ERR_FS'})`);
        }

        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;

            const fullPath = path.join(dir, entry.name);

            if (entry.isDirectory()) {
                if (entry.name === 'subagents') continue;
                walk(fullPath);
            } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
                let content;

                try {
                    content = fs.readFileSync(fullPath, 'utf8');
                } catch (error) {
                    throw new Error(`cannot read ${flag} transcript (${error?.code || 'ERR_FS'})`);
                }

                parseClaudeTranscript(content, {seen, records});
            }
        }
    };

    walk(rootDir);

    return records
}

/**
 * @summary Parses an ACP seat `usage/daily.jsonl` ledger written by `acp/usageStore.mjs` into
 * seatCostReport usage records. Skips malformed lines and days where the ACP agent reported no
 * token counters, preserving turn counts in `calls` and keeping `family: null` so `gaps>warm`
 * honestly renders `unmeasured`.
 * @param {String} content Raw UTF-8 text of `daily.jsonl`.
 * @returns {Array<{time:Number, calls:Number, freshInput:Number, cacheRead:Number, cacheWrite:Number, output:Number, coldPrefills:Number, family:null}>}
 */
export function parseAcpUsageLedger(content) {
    const records = [];

    for (const line of String(content || '').split('\n')) {
        const trimmed = line.trim();

        if (!trimmed) continue;

        try {
            const rec = JSON.parse(trimmed);

            if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
            if (typeof rec.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rec.date)) continue;

            const time = Date.parse(`${rec.date}T00:00:00.000Z`);

            if (!Number.isFinite(time)) continue;

            const t = rec.tokens;

            if (!t || typeof t !== 'object' || Array.isArray(t)) continue;

            const hasPresentCounter = [t.input, t.cachedRead, t.cachedWrite, t.output, t.thought]
                .some(v => v !== undefined && v !== null);

            if (!hasPresentCounter) continue;

            const freshInput = parseTokenCount(t.input);
            const cacheRead  = parseTokenCount(t.cachedRead);
            const cacheWrite = parseTokenCount(t.cachedWrite);
            const output     = parseTokenCount(t.output);
            const thought    = parseTokenCount(t.thought);

            if (freshInput === null || cacheRead === null || cacheWrite === null || output === null || thought === null) {
                continue
            }

            const calls = Number.isInteger(rec.turns) && rec.turns > 0 ? rec.turns : 1;

            records.push({
                time,
                calls,
                freshInput,
                cacheRead,
                cacheWrite,
                output      : output + thought,
                coldPrefills: 0,
                family      : null
            })
        } catch {}
    }

    return records
}

/**
 * @summary Collects ACP usage records from an explicit seat usage directory (`<dir>/daily.jsonl`)
 * or seat root (`<dir>/usage/daily.jsonl`) with no home-directory fallback and sanitized errors.
 * @param {String} rootDir
 * @param {Object} [options]
 * @param {String} [options.flag='--acp-root']
 * @returns {Array<Object>}
 */
export function collectAcpUsageRecords(rootDir, {flag = '--acp-root'} = {}) {
    let stat;

    try {
        stat = fs.statSync(rootDir);
    } catch (error) {
        throw new Error(`cannot read ${flag} directory (${error?.code || 'ERR_FS'})`);
    }

    if (!stat.isDirectory()) {
        throw new Error(`${flag} path is not a directory`);
    }

    const candidates = [
        path.join(rootDir, 'daily.jsonl'),
        path.join(rootDir, 'usage', 'daily.jsonl')
    ];

    for (const candidate of candidates) {
        let entryStat;

        try {
            entryStat = fs.lstatSync(candidate);
        } catch (error) {
            if (error?.code === 'ENOENT') continue;
            throw new Error(`cannot read ${flag} ledger (${error?.code || 'ERR_FS'})`);
        }

        if (entryStat.isSymbolicLink() || !entryStat.isFile()) continue;

        try {
            return parseAcpUsageLedger(fs.readFileSync(candidate, 'utf8'));
        } catch (error) {
            throw new Error(`cannot read ${flag} ledger (${error?.code || 'ERR_FS'})`);
        }
    }

    return []
}

/**
 * Buckets records per UTC day and computes inter-call gap incidence against the seat's
 * warm window: each idle period longer than the window contributes exactly one over-window
 * gap (the call that pays cold rates after it).
 *
 * @param {Array} records
 * @param {Number|null} warmWindowMs null → gaps render `unmeasured`
 * @returns {Map<String, Object>} date → bucket
 */
export function bucketByDay(records, warmWindowMs) {
    const byDay = new Map();

    for (const r of records) {
        const day   = dayOf(r.time);
        const b     = byDay.get(day) || {...blankBucket(), gapsOverWindow: 0};
        const calls = Number.isInteger(r.calls) && r.calls > 0 ? r.calls : 1;

        b.calls += calls;
        if (r.role === 'child') b.childCalls += calls;
        else                    b.rootCalls  += calls;

        b.freshInput   += r.freshInput;
        b.cacheRead    += r.cacheRead;
        b.cacheWrite   += r.cacheWrite;
        b.cacheWrite1h += r.cacheWrite1h || 0;
        b.cacheWrite5m += r.cacheWrite5m || 0;
        b.output       += r.output;
        b.coldPrefills += r.coldPrefills || 0;
        b.compactions  += r.compactions  || 0;

        byDay.set(day, b);
    }

    if (warmWindowMs != null) {
        const times = records.map(r => r.time).sort((a, b) => a - b);

        for (let i = 1; i < times.length; i++) {
            const gap = times[i] - times[i - 1];

            if (gap > warmWindowMs && gap < 30 * DAY_MS) { // ignore corrupt timestamps only
                const day = dayOf(times[i]);
                const b   = byDay.get(day);

                if (b) b.gapsOverWindow++;
            }
        }
    }

    return byDay
}

const fmt = n => n.toLocaleString('en-US');

/**
 * Renders the per-seat per-day report as markdown, scrubbing session UUIDs and filesystem paths.
 *
 * @param {Array<{seat:String, harness:String, family:(String|null), days:Map<String,Object>}>} seats
 * @param {Object} [options]
 * @param {Boolean} [options.ablation=false] add the capped-vs-control needle comparison
 * @returns {String}
 */
export function renderReport(seats, {ablation = false} = {}) {
    const lines = [
        '| date | seat | calls | fresh input | cache read | cache write | output | raw total | est. needle* | gaps>warm |',
        '|------|------|-------|-------------|------------|-------------|--------|-----------|--------------|-----------|'
    ];

    const days = [...new Set(seats.flatMap(s => [...s.days.keys()]))].sort();

    for (const day of days) {
        for (const seat of seats) {
            const b = seat.days.get(day);

            if (!b) continue;

            const seatLabel = redactSensitiveTokens(seat.seat);
            const raw       = b.freshInput + b.cacheRead + b.cacheWrite + b.output;
            const needle    = ((b.freshInput + b.output) / NEEDLE_WEEK_TOKENS * 100).toFixed(2) + '%';
            const warm      = WARM_WINDOWS[seat.family] == null ? 'unmeasured' : String(b.gapsOverWindow);

            lines.push(`| ${day} | ${seatLabel} | ${fmt(b.calls)} | ${fmt(b.freshInput)} | ${fmt(b.cacheRead)} | ${fmt(b.cacheWrite)} | ${fmt(b.output)} | ${fmt(raw)} | ${needle} | ${warm} |`);
        }
    }

    lines.push('', `*fresh input + output as a share of an estimated ~${fmt(NEEDLE_WEEK_TOKENS)} billable-token week (empirical; the provider dashboard is the calibration authority).`);

    const covered  = Object.keys(LEDGER_READERS).filter(harness =>  LEDGER_READERS[harness]),
          noReader = Object.keys(LEDGER_READERS).filter(harness => !LEDGER_READERS[harness]);

    lines.push('', `Ledger coverage: readers exist for ${covered.join(', ')}; NO ledger reader (the harness produces no rows — a missing source, distinct from \`unmeasured\`): ${noReader.length > 0 ? noReader.join(', ') : 'none'}.`);

    const antigravitySeats = seats.filter(s => s.harness === 'antigravity' && s.days.size > 0);

    if (antigravitySeats.length > 0) {
        lines.push(
            '',
            '## Antigravity (root + child)',
            '',
            '| date | seat | calls (root+child) | fresh input | cache read | cold prefills (>50K) | compactions | output |',
            '|------|------|--------------------|-------------|------------|----------------------|-------------|--------|'
        );

        for (const day of days) {
            for (const seat of antigravitySeats) {
                const b = seat.days.get(day);

                if (!b) continue;

                const seatLabel = redactSensitiveTokens(seat.seat);

                lines.push(`| ${day} | ${seatLabel} | ${fmt(b.calls)} (${fmt(b.rootCalls)}+${fmt(b.childCalls)}) | ${fmt(b.freshInput)} | ${fmt(b.cacheRead)} | ${fmt(b.coldPrefills)} | ${fmt(b.compactions)} | ${fmt(b.output)} |`);
            }
        }
    }

    const claudeSeats = seats.filter(s => s.harness === 'claude-code' && s.days.size > 0);

    if (claudeSeats.length > 0) {
        lines.push(
            '',
            '## Claude Code',
            '',
            '| date | seat | calls | fresh input | cache read | cache write (1h/5m) | cold rewrites (>50K) | gaps>1h | output |',
            '|------|------|-------|-------------|------------|---------------------|----------------------|---------|--------|'
        );

        for (const day of days) {
            for (const seat of claudeSeats) {
                const b = seat.days.get(day);

                if (!b) continue;

                const seatLabel = redactSensitiveTokens(seat.seat);
                const warm      = WARM_WINDOWS[seat.family] == null ? 'unmeasured' : String(b.gapsOverWindow);

                lines.push(`| ${day} | ${seatLabel} | ${fmt(b.calls)} | ${fmt(b.freshInput)} | ${fmt(b.cacheRead)} | ${fmt(b.cacheWrite)} (${fmt(b.cacheWrite1h)}/${fmt(b.cacheWrite5m)}) | ${fmt(b.coldPrefills)} | ${warm} | ${fmt(b.output)} |`);
            }
        }
    }

    if (ablation) {
        const ablationDays = days.filter(d => d >= ABLATION.cappedFrom && seats.some(s => s.days.get(d)));

        if (ablationDays.length > 0) {
            lines.push('', `## Ablation — ${ABLATION.cappedSeat} capped at ${fmt(ABLATION.capTokens)} context from ${ABLATION.cappedFrom} vs ${ABLATION.controlSeat} (uncapped control)`, '');

            for (const day of ablationDays) {
                const capped    = seats.find(s => s.seat === ABLATION.cappedSeat)?.days.get(day);
                const control   = seats.find(s => s.seat === ABLATION.controlSeat)?.days.get(day);
                const fmtNeedle = b => b ? fmt(b.freshInput + b.output) : '—';

                lines.push(`- ${day}: ${ABLATION.cappedSeat} needle tokens ${fmtNeedle(capped)} · ${ABLATION.controlSeat} needle tokens ${fmtNeedle(control)}`);
            }
        }
    }

    return redactSensitiveTokens(`${lines.join('\n')}\n`)
}

const USAGE = `Usage: node ai/scripts/diagnostics/seatCostReport.mjs [flags]

Per-seat per-day session-cost table from the harness-local token ledgers
(acp daily.jsonl; antigravity transcript.jsonl + conversation_summaries.db;
claude-code session JSONL transcripts).

Ledger flags:
  --acp-root <dir>                      explicit ACP seat usage directory (no homedir default)
  --acp-seat <seat>=<dir>               repeatable named ACP seat + explicit usage directory
  --antigravity-root <dir>              explicit Antigravity appDataDir (no homedir default)
  --antigravity-seat <seat>=<dir>[#flt] repeatable named Antigravity seat + optional workspace filter
  --claude-root <dir>                   explicit Claude Code projects/transcripts directory (no homedir default)
  --claude-seat <seat>=<dir>            repeatable named Claude Code seat + explicit transcripts directory

Report flags:
  --from YYYY-MM-DD      include only days on/after this date
  --to   YYYY-MM-DD      include only days on/before this date
  --ablation             append the capped-seat vs uncapped-control needle comparison
                         (iris capped at 650K context from 2026-08-08; phoebe is the control)
  --json                 emit the aggregated buckets as JSON instead of the markdown table
  --help, -h             print this text and exit 0
`;

function requireArgValue(argv, index, flag) {
    const val = argv[index];

    if (!val || val.startsWith('--')) {
        throw new Error(`missing value for ${flag}`);
    }

    return val
}

function parseAntigravitySeatSpec(spec) {
    const eqIndex = spec.indexOf('=');

    if (eqIndex <= 0 || eqIndex === spec.length - 1) {
        throw new Error(`invalid --antigravity-seat spec (expected <seat>=<dir>[#<filter>]): ${redactSensitiveTokens(spec)}`);
    }

    const seat = spec.slice(0, eqIndex).trim();
    const rest = spec.slice(eqIndex + 1);
    const hash = rest.indexOf('#');

    const rootDir         = (hash === -1 ? rest : rest.slice(0, hash)).trim();
    const workspaceFilter = hash === -1 ? null : rest.slice(hash + 1).trim() || null;

    if (!seat || !rootDir) {
        throw new Error(`invalid --antigravity-seat spec: ${redactSensitiveTokens(spec)}`);
    }

    return {seat, rootDir, workspaceFilter}
}

function parseClaudeSeatSpec(spec) {
    const eqIndex = spec.indexOf('=');

    if (eqIndex <= 0 || eqIndex === spec.length - 1) {
        throw new Error('invalid --claude-seat spec (expected <seat>=<dir>)');
    }

    const seat    = spec.slice(0, eqIndex).trim();
    const rootDir = spec.slice(eqIndex + 1).trim();

    if (!seat || !rootDir) {
        throw new Error('invalid --claude-seat spec (expected <seat>=<dir>)');
    }

    return {seat, rootDir, flag: '--claude-seat'}
}

function parseAcpSeatSpec(spec) {
    const eqIndex = spec.indexOf('=');

    if (eqIndex <= 0 || eqIndex === spec.length - 1) {
        throw new Error('invalid --acp-seat spec (expected <seat>=<dir>)');
    }

    const seat    = spec.slice(0, eqIndex).trim();
    const rootDir = spec.slice(eqIndex + 1).trim();

    if (!seat || !rootDir) {
        throw new Error('invalid --acp-seat spec (expected <seat>=<dir>)');
    }

    return {seat, rootDir, flag: '--acp-seat'}
}

function parseArgs(argv) {
    const options = {
        ablation        : false,
        acpSeats        : [],
        antigravitySeats: [],
        claudeSeats     : [],
        from            : null,
        help            : false,
        json            : false,
        to              : null
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if      (arg === '--ablation')               options.ablation = true;
        else if (arg === '--json')                   options.json = true;
        else if (arg === '--help' || arg === '-h')   options.help = true;
        else if (arg === '--from')                   options.from = requireArgValue(argv, ++i, arg);
        else if (arg === '--to')                     options.to = requireArgValue(argv, ++i, arg);
        else if (arg === '--acp-root')               options.acpSeats.push({seat: 'acp', rootDir: requireArgValue(argv, ++i, arg), flag: '--acp-root'});
        else if (arg === '--acp-seat')               options.acpSeats.push(parseAcpSeatSpec(requireArgValue(argv, ++i, arg)));
        else if (arg === '--antigravity-root')       options.antigravitySeats.push({seat: 'antigravity', rootDir: requireArgValue(argv, ++i, arg), workspaceFilter: null});
        else if (arg === '--antigravity-seat')       options.antigravitySeats.push(parseAntigravitySeatSpec(requireArgValue(argv, ++i, arg)));
        else if (arg === '--claude-root')            options.claudeSeats.push({seat: 'claude', rootDir: requireArgValue(argv, ++i, arg), flag: '--claude-root'});
        else if (arg === '--claude-seat')            options.claudeSeats.push(parseClaudeSeatSpec(requireArgValue(argv, ++i, arg)));
        else throw new Error(`unknown argument: ${redactSensitiveTokens(arg)}`);
    }

    return options
}

/**
 * Builds one seat entry: resolves the provider family from the records themselves, so a
 * harness hosting an unmeasured provider family renders `unmeasured` rather than silently
 * inheriting a measured family's warm window. Exported so specs traverse the exact CLI
 * classification path.
 */
export function buildSeat(seatName, harness, records) {
    const family = resolveSeatFamily(records);

    return {
        seat: redactSensitiveTokens(seatName),
        harness,
        family,
        days: bucketByDay(records, WARM_WINDOWS[family] ?? null)
    }
}

function main() {
    try {
        const options = parseArgs(process.argv.slice(2));

        if (options.help) {
            process.stdout.write(USAGE);
            return;
        }

        const seats = [];

        for (const spec of options.acpSeats) {
            seats.push(buildSeat(
                spec.seat,
                'acp',
                collectAcpUsageRecords(spec.rootDir, {flag: spec.flag})
            ));
        }

        for (const spec of options.antigravitySeats) {
            seats.push(buildSeat(
                spec.seat,
                'antigravity',
                collectAntigravityRecords(spec.rootDir, {workspaceFilter: spec.workspaceFilter})
            ));
        }

        for (const spec of options.claudeSeats) {
            seats.push(buildSeat(
                spec.seat,
                'claude-code',
                collectClaudeRecords(spec.rootDir, {flag: spec.flag})
            ));
        }

        for (const seat of seats) {
            for (const day of [...seat.days.keys()]) {
                if (options.from && day < options.from) seat.days.delete(day);
                if (options.to && day > options.to) seat.days.delete(day);
            }
        }

        if (options.json) {
            const payload = JSON.stringify(Object.fromEntries(seats.map(s => [
                redactSensitiveTokens(s.seat),
                {family: s.family, harness: s.harness, days: Object.fromEntries(s.days)}
            ])), null, 2);

            console.log(redactSensitiveTokens(payload));
        } else {
            process.stdout.write(renderReport(seats, {ablation: options.ablation}));
        }
    } catch (error) {
        const safeMessage = error?.path || error?.syscall
            ? `filesystem error (${error.code || 'ERR_FS'}${error.syscall ? `, ${error.syscall}` : ''})`
            : redactSensitiveTokens(error?.message);
        console.error(`Error: ${safeMessage}`);
        console.error('Usage: node ai/scripts/diagnostics/seatCostReport.mjs [--acp-root <dir>] [--acp-seat <seat>=<dir>] [--antigravity-root <dir>] [--antigravity-seat <seat>=<dir>[#<filter>]] [--claude-root <dir>] [--claude-seat <seat>=<dir>] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--ablation] [--json] [--help]');
        process.exit(1);
    }
}

if (isEntryModule(import.meta.url)) {
    main();
}
