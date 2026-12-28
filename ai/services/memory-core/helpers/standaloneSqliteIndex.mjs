import fs             from 'node:fs';
import path           from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {
    MEMORY_FACET_KEYS,
    composeFacetSearchText,
    extractMemoryFacets,
    matchesRequestedFacets,
    normalizeFacetFilter
} from './memoryFacets.mjs';

export {MEMORY_FACET_KEYS, extractMemoryFacets as extractMetadataFacets};

const WAL_SEGMENT_FILE_RE = /^wal-(\d{4}-\d{2}-\d{2})\.jsonl$/;

/**
 * @summary Extracts structured `decisions`, `failures`, and `artifacts` arrays from a SQLite row with metadata fallback.
 * @param {Object} row Raw SQLite row from `memories`.
 * @param {Object|null} [metadata=null] Optional already-parsed `metadata_json` object.
 * @returns {{decisions: String[], failures: String[], artifacts: String[]}}
 */
function extractRowFacets(row, metadata = null) {
    const parsedMeta = metadata ?? safeParseJson(row?.metadata_json, {});
    return extractMemoryFacets({
        ...parsedMeta,
        ...(row?.decisions_json ? {decisions_json: row.decisions_json} : {}),
        ...(row?.failures_json  ? {failures_json:  row.failures_json}  : {}),
        ...(row?.artifacts_json ? {artifacts_json: row.artifacts_json} : {})
    });
}

/**
 * @summary Resolves the display harness identifier for a stored standalone turn row.
 * @param {Object} row Raw SQLite row from `memories`.
 * @param {Object} metadata Parsed `metadata_json` object.
 * @returns {String}
 */
export function resolveTurnHarness(row, metadata) {
    const candidate = metadata?.harness ?? metadata?.clientName ?? row?.agent;
    const trimmed   = typeof candidate === 'string' ? candidate.trim() : '';
    return trimmed || 'unknown';
}

/**
 * @summary Evaluates optional explorer `agent`, `harness`, and `facet` filters against a single row.
 * @param {Object} row Raw SQLite row from `memories`.
 * @param {Object} metadata Parsed `metadata_json` object.
 * @param {{artifacts: String[], decisions: String[], failures: String[]}} facets Extracted facet arrays.
 * @param {Object} [filters={}]
 * @param {String} [filters.agent] Optional exact case-insensitive agent filter.
 * @param {String} [filters.harness] Optional exact case-insensitive harness filter.
 * @param {String} [filters.facet] Optional comma-separated facet filter (`decisions`, `failures`, `artifacts`).
 * @returns {Boolean}
 */
function matchesExplorerFilters(row, metadata, facets, {agent, harness, facet} = {}) {
    if (typeof agent === 'string' && agent.trim().length > 0) {
        const expected = agent.trim().toLowerCase();
        const actual   = String(row.agent ?? '').trim().toLowerCase();
        if (actual !== expected) {
            return false;
        }
    }

    if (typeof harness === 'string' && harness.trim().length > 0) {
        const expected = harness.trim().toLowerCase();
        const actual   = resolveTurnHarness(row, metadata).toLowerCase();
        if (actual !== expected) {
            return false;
        }
    }

    if (typeof facet === 'string' && facet.trim().length > 0) {
        const requested = facet
            .split(',')
            .map(token => token.trim().toLowerCase())
            .filter(Boolean);

        if (requested.length > 0) {
            const matchedAny = requested.some(
                key => MEMORY_FACET_KEYS.includes(key) && facets[key].length > 0
            );
            if (!matchedAny) {
                return false;
            }
        }
    }

    return true;
}

/**
 * @summary Parses JSON safely with a fallback value on malformed input.
 * @param {String|null|undefined} raw Raw JSON string.
 * @param {*} fallback Fallback value.
 * @returns {*}
 */
function safeParseJson(raw, fallback) {
    if (typeof raw !== 'string' || raw.length === 0) {
        return fallback;
    }
    try {
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

/**
 * @summary Normalizes stored `toolsUsed` metadata into a clean string array when available.
 * @param {*} rawTools Raw tools array or JSON string.
 * @returns {String[]|undefined}
 */
function parseToolsUsed(rawTools) {
    if (Array.isArray(rawTools)) {
        return rawTools.map(item => String(item));
    }
    if (typeof rawTools === 'string' && rawTools.trim().length > 0) {
        const parsed = safeParseJson(rawTools, null);
        if (Array.isArray(parsed)) {
            return parsed.map(item => String(item));
        }
        return rawTools.split(',').map(item => item.trim()).filter(Boolean);
    }
    return undefined;
}

/**
 * @summary Produces a deterministic bounded turn excerpt without requiring an LLM summarizer.
 * @param {Object} turn Turn text fields.
 * @param {String} [turn.prompt=''] Turn prompt.
 * @param {String} [turn.response=''] Turn response.
 * @param {Number} [maxChars=280] Maximum character length.
 * @returns {String}
 */
export function buildDeterministicSummary({prompt = '', response = ''} = {}, maxChars = 280) {
    const cleanPrompt   = String(prompt || '').replace(/\s+/g, ' ').trim();
    const cleanResponse = String(response || '').replace(/\s+/g, ' ').trim();
    const combined      = cleanPrompt && cleanResponse
        ? `Prompt: ${cleanPrompt} | Response: ${cleanResponse}`
        : (cleanPrompt || cleanResponse);

    if (combined.length <= maxChars) {
        return combined;
    }

    return `${combined.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

/**
 * @summary Compiles an arbitrary user query string into a syntax-safe FTS5 MATCH expression.
 * @param {String} rawQuery User-supplied natural-language query.
 * @returns {String|null} FTS5 query expression or null when no indexable tokens exist.
 */
export function buildSafeFts5MatchExpression(rawQuery) {
    if (typeof rawQuery !== 'string') {
        return null;
    }

    const matches = rawQuery.match(/[\p{L}\p{N}_]+/gu);
    if (!matches || matches.length === 0) {
        return null;
    }

    const seen   = new Set();
    const tokens = [];

    for (const token of matches) {
        const lower = token.toLowerCase();
        if (!seen.has(lower)) {
            seen.add(lower);
            tokens.push(`"${token.replace(/"/g, '""')}"`);
            if (tokens.length >= 32) {
                break;
            }
        }
    }

    return tokens.length > 0 ? tokens.join(' OR ') : null;
}

/**
 * @summary Normalizes epoch milliseconds and ISO 8601 strings from a WAL record timestamp.
 * @param {Number|String|undefined} rawTimestamp Timestamp input.
 * @returns {{epochMs: Number, isoTimestamp: String}}
 */
function normalizeTimestamp(rawTimestamp) {
    if (typeof rawTimestamp === 'number' && Number.isFinite(rawTimestamp)) {
        const epochMs = Math.trunc(rawTimestamp);
        return {epochMs, isoTimestamp: new Date(epochMs).toISOString()};
    }

    if (typeof rawTimestamp === 'string' && rawTimestamp.trim().length > 0) {
        const numeric = Number(rawTimestamp);
        if (Number.isFinite(numeric)) {
            const epochMs = Math.trunc(numeric);
            return {epochMs, isoTimestamp: new Date(epochMs).toISOString()};
        }
        const parsed = Date.parse(rawTimestamp);
        if (Number.isFinite(parsed)) {
            return {epochMs: parsed, isoTimestamp: new Date(parsed).toISOString()};
        }
    }

    const fallback = Date.now();
    return {epochMs: fallback, isoTimestamp: new Date(fallback).toISOString()};
}

/**
 * @summary Derived `node:sqlite` WAL/FTS5 index over canonical Memory Core JSONL WAL segments.
 */
export class StandaloneSqliteIndex {
    #allWorkspaceStmt  = null;
    #countMemoriesStmt = null;
    #countSessionStmt  = null;
    #deleteFtsStmt     = null;
    #getMetaStmt       = null;
    #insertFtsStmt     = null;
    #listMetaStmt      = null;
    #queryFtsAllStmt   = null;
    #queryFtsStmt      = null;
    #recentCursorStmt  = null;
    #recentHeadStmt    = null;
    #sessionPageStmt   = null;
    #setMetaStmt       = null;
    #upsertMemoryStmt  = null;

    /**
     * @summary Opens or initializes the derived SQLite WAL/FTS5 index and replays pending WAL bytes.
     * @param {Object} options
     * @param {String} options.indexPath Absolute path to `index.sqlite`.
     * @param {String} options.walDir Absolute path to the WAL segment directory.
     */
    constructor({indexPath, walDir}) {
        if (typeof indexPath !== 'string' || indexPath.trim().length === 0) {
            throw new Error('StandaloneSqliteIndex requires a non-empty indexPath.');
        }
        if (typeof walDir !== 'string' || walDir.trim().length === 0) {
            throw new Error('StandaloneSqliteIndex requires a non-empty walDir.');
        }

        this.indexPath = path.resolve(indexPath);
        this.walDir    = path.resolve(walDir);

        fs.mkdirSync(path.dirname(this.indexPath), {recursive: true});

        this.db = new DatabaseSync(this.indexPath);
        this.#initializeSchema();
        this.#prepareStatements();
        this.syncFromWalWatermark();
    }

    /**
     * @summary Creates SQLite WAL pragmas, core tables, indexes, and the `memories_fts` virtual table.
     */
    #initializeSchema() {
        this.db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA busy_timeout = 5000;
            PRAGMA synchronous = NORMAL;

            CREATE TABLE IF NOT EXISTS memories (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                timestamp INTEGER NOT NULL,
                iso_timestamp TEXT NOT NULL,
                workspace TEXT NOT NULL,
                workspace_source TEXT NOT NULL,
                agent TEXT,
                model TEXT,
                prompt TEXT NOT NULL,
                thought TEXT NOT NULL,
                response TEXT NOT NULL,
                type TEXT NOT NULL,
                tools_used_json TEXT,
                amount_tool_calls INTEGER,
                segment_key TEXT,
                plane_id TEXT,
                metadata_json TEXT NOT NULL,
                decisions_json TEXT,
                failures_json TEXT,
                artifacts_json TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_memories_workspace_ts
                ON memories (workspace, timestamp DESC, id DESC);

            CREATE INDEX IF NOT EXISTS idx_memories_session_ts
                ON memories (session_id, timestamp ASC, id ASC);

            CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
                id UNINDEXED,
                workspace UNINDEXED,
                session_id UNINDEXED,
                prompt,
                thought,
                response,
                facets_text,
                tokenize = 'unicode61'
            );

            CREATE TABLE IF NOT EXISTS index_meta (
                key TEXT PRIMARY KEY,
                value TEXT
            );
        `);

        this.#migrateFacetSchema();
    }

    /**
     * @summary Idempotently upgrades pre-facet SQLite databases (`memories` columns + `memories_fts` `facets_text`) without data loss.
     */
    #migrateFacetSchema() {
        const memoryColumns = new Set(
            this.db.prepare('PRAGMA table_info(memories)').all().map(col => col.name)
        );
        let addedMemoryColumn = false;

        for (const colName of ['decisions_json', 'failures_json', 'artifacts_json']) {
            if (!memoryColumns.has(colName)) {
                this.db.exec(`ALTER TABLE memories ADD COLUMN ${colName} TEXT`);
                addedMemoryColumn = true;
            }
        }

        const ftsColumns = new Set(
            this.db.prepare('PRAGMA table_info(memories_fts)').all().map(col => col.name)
        );
        const needsFtsUpgrade = !ftsColumns.has('facets_text');

        if (!addedMemoryColumn && !needsFtsUpgrade) {
            return;
        }

        const existingRows = this.db.prepare(
            'SELECT id, workspace, session_id, prompt, thought, response, metadata_json, decisions_json, failures_json, artifacts_json FROM memories'
        ).all();

        this.db.exec('BEGIN IMMEDIATE');
        try {
            if (needsFtsUpgrade) {
                this.db.exec(`
                    DROP TABLE memories_fts;
                    CREATE VIRTUAL TABLE memories_fts USING fts5(
                        id UNINDEXED,
                        workspace UNINDEXED,
                        session_id UNINDEXED,
                        prompt,
                        thought,
                        response,
                        facets_text,
                        tokenize = 'unicode61'
                    );
                `);
            }

            const updateFacetsStmt = this.db.prepare(
                'UPDATE memories SET decisions_json = ?, failures_json = ?, artifacts_json = ? WHERE id = ?'
            );
            const insertFtsStmt = needsFtsUpgrade
                ? this.db.prepare('INSERT INTO memories_fts (id, workspace, session_id, prompt, thought, response, facets_text) VALUES (?, ?, ?, ?, ?, ?, ?)')
                : null;

            for (const row of existingRows) {
                const facets        = extractRowFacets(row);
                const decisionsJson = facets.decisions.length > 0 ? JSON.stringify(facets.decisions) : null;
                const failuresJson  = facets.failures.length  > 0 ? JSON.stringify(facets.failures)  : null;
                const artifactsJson = facets.artifacts.length > 0 ? JSON.stringify(facets.artifacts) : null;

                updateFacetsStmt.run(decisionsJson, failuresJson, artifactsJson, row.id);

                if (insertFtsStmt) {
                    insertFtsStmt.run(
                        row.id,
                        row.workspace,
                        row.session_id,
                        row.prompt,
                        row.thought,
                        row.response,
                        composeFacetSearchText(facets)
                    );
                }
            }

            this.db.exec('COMMIT');
        } catch (error) {
            try {
                this.db.exec('ROLLBACK');
            } catch {}
            throw error;
        }
    }

    /**
     * @summary Prepares parameterized SQL statements using `?` bindings and single-quoted SQL literals.
     */
    #prepareStatements() {
        this.#upsertMemoryStmt = this.db.prepare(`
            INSERT INTO memories (
                id, session_id, timestamp, iso_timestamp, workspace, workspace_source,
                agent, model, prompt, thought, response, type,
                tools_used_json, amount_tool_calls, segment_key, plane_id, metadata_json,
                decisions_json, failures_json, artifacts_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                session_id        = excluded.session_id,
                timestamp         = excluded.timestamp,
                iso_timestamp     = excluded.iso_timestamp,
                workspace         = excluded.workspace,
                workspace_source  = excluded.workspace_source,
                agent             = excluded.agent,
                model             = excluded.model,
                prompt            = excluded.prompt,
                thought           = excluded.thought,
                response          = excluded.response,
                type              = excluded.type,
                tools_used_json   = excluded.tools_used_json,
                amount_tool_calls = excluded.amount_tool_calls,
                segment_key       = COALESCE(excluded.segment_key, memories.segment_key),
                plane_id          = COALESCE(excluded.plane_id, memories.plane_id),
                metadata_json     = excluded.metadata_json,
                decisions_json    = excluded.decisions_json,
                failures_json     = excluded.failures_json,
                artifacts_json    = excluded.artifacts_json
        `);

        this.#deleteFtsStmt = this.db.prepare('DELETE FROM memories_fts WHERE id = ?');
        this.#insertFtsStmt = this.db.prepare(`
            INSERT INTO memories_fts (id, workspace, session_id, prompt, thought, response, facets_text)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `);

        this.#countMemoriesStmt = this.db.prepare('SELECT COUNT(*) AS cnt FROM memories');
        this.#getMetaStmt       = this.db.prepare('SELECT value FROM index_meta WHERE key = ?');
        this.#listMetaStmt      = this.db.prepare('SELECT key, value FROM index_meta');
        this.#setMetaStmt       = this.db.prepare(`
            INSERT INTO index_meta (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `);

        this.#recentHeadStmt = this.db.prepare(`
            SELECT * FROM memories
            WHERE (? = '*' OR workspace = ?)
            ORDER BY timestamp DESC, id DESC
            LIMIT ?
        `);

        this.#recentCursorStmt = this.db.prepare(`
            SELECT * FROM memories
            WHERE (? = '*' OR workspace = ?)
              AND (timestamp < ? OR (timestamp = ? AND id < ?))
            ORDER BY timestamp DESC, id DESC
            LIMIT ?
        `);

        this.#queryFtsStmt = this.db.prepare(`
            SELECT
                m.*,
                bm25(memories_fts) AS bm25_score
            FROM memories_fts
            JOIN memories m ON m.id = memories_fts.id
            WHERE memories_fts MATCH ?
              AND (? = '*' OR m.workspace = ?)
              AND (? IS NULL OR m.session_id = ?)
            ORDER BY bm25_score ASC, m.timestamp DESC, m.id DESC
            LIMIT ?
        `);

        this.#countSessionStmt = this.db.prepare(`
            SELECT COUNT(*) AS cnt FROM memories
            WHERE session_id = ?
              AND (? = '*' OR workspace = ?)
        `);

        this.#sessionPageStmt = this.db.prepare(`
            SELECT * FROM memories
            WHERE session_id = ?
              AND (? = '*' OR workspace = ?)
            ORDER BY timestamp ASC, id ASC
            LIMIT ? OFFSET ?
        `);

        this.#allWorkspaceStmt = this.db.prepare(`
            SELECT * FROM memories
            WHERE (? = '*' OR workspace = ?)
            ORDER BY timestamp DESC, id DESC
        `);

        this.#queryFtsAllStmt = this.db.prepare(`
            SELECT
                m.*,
                bm25(memories_fts) AS bm25_score
            FROM memories_fts
            JOIN memories m ON m.id = memories_fts.id
            WHERE memories_fts MATCH ?
              AND (? = '*' OR m.workspace = ?)
            ORDER BY bm25_score ASC, m.timestamp DESC, m.id DESC
        `);
    }

    /**
     * @summary Normalizes a WAL JSON record into column values for `memories` and `memories_fts`.
     * @param {Object} record Raw WAL record.
     * @param {String|null} [fallbackSegmentKey=null] Optional segment key (`YYYY-MM-DD`).
     * @returns {Object|null} Normalized row object or null if `record.id` is missing.
     */
    #normalizeWalRecord(record, fallbackSegmentKey = null) {
        if (!record || typeof record !== 'object' || typeof record.id !== 'string' || !record.id.trim()) {
            return null;
        }

        const metadata                = record.metadata && typeof record.metadata === 'object' ? record.metadata : {};
        const {epochMs, isoTimestamp} = normalizeTimestamp(record.timestamp ?? metadata.timestamp);
        const sessionId               = String(metadata.sessionId || record.sessionId || 'standalone-session');
        const workspace               = String(record.workspace || metadata.workspace || 'default');
        const workspaceSource         = String(record.workspaceSource || metadata.workspaceSource || 'wal');
        const prompt                  = String(metadata.prompt ?? record.prompt ?? '');
        const thought                 = String(metadata.thought ?? metadata.decisionContext ?? record.thought ?? '');
        const response                = String(metadata.response ?? record.response ?? '');
        const type                    = String(metadata.type || record.type || 'agent-interaction');
        const agent                   = metadata.agent ?? record.agent ?? null;
        const model                   = metadata.model ?? record.model ?? null;
        const rawTools                = metadata.toolsUsed ?? record.toolsUsed;
        const parsedTools             = parseToolsUsed(rawTools);
        const toolsUsedJson           = parsedTools ? JSON.stringify(parsedTools) : null;
        const rawAmount               = metadata.amountToolCalls ?? record.amountToolCalls;
        const amountToolCalls         = Number.isInteger(rawAmount) ? rawAmount : null;
        const segmentKey              = record.segmentKey ?? fallbackSegmentKey ?? isoTimestamp.slice(0, 10);
        const planeId                 = record.planeId ?? null;
        const facets                  = extractMemoryFacets({...record, ...metadata});
        const decisionsJson           = facets.decisions.length > 0 ? JSON.stringify(facets.decisions) : null;
        const failuresJson            = facets.failures.length  > 0 ? JSON.stringify(facets.failures)  : null;
        const artifactsJson           = facets.artifacts.length > 0 ? JSON.stringify(facets.artifacts) : null;

        return {
            id             : record.id.trim(),
            sessionId,
            timestamp      : epochMs,
            isoTimestamp,
            workspace,
            workspaceSource,
            agent          : agent != null ? String(agent) : null,
            model          : model != null ? String(model) : null,
            prompt,
            thought,
            response,
            type,
            toolsUsedJson,
            amountToolCalls,
            segmentKey     : segmentKey ? String(segmentKey) : null,
            planeId        : planeId ? String(planeId) : null,
            metadataJson   : JSON.stringify(metadata),
            decisionsJson,
            failuresJson,
            artifactsJson,
            facetsText     : composeFacetSearchText(facets)
        };
    }

    /**
     * @summary Writes a single normalized row into both `memories` and `memories_fts` within the active transaction.
     * @param {Object} row Normalized row object.
     */
    #writeNormalizedRow(row) {
        this.#upsertMemoryStmt.run(
            row.id,
            row.sessionId,
            row.timestamp,
            row.isoTimestamp,
            row.workspace,
            row.workspaceSource,
            row.agent,
            row.model,
            row.prompt,
            row.thought,
            row.response,
            row.type,
            row.toolsUsedJson,
            row.amountToolCalls,
            row.segmentKey,
            row.planeId,
            row.metadataJson,
            row.decisionsJson,
            row.failuresJson,
            row.artifactsJson
        );
        this.#deleteFtsStmt.run(row.id);
        this.#insertFtsStmt.run(
            row.id,
            row.workspace,
            row.sessionId,
            row.prompt,
            row.thought,
            row.response,
            row.facetsText
        );
    }

    /**
     * @summary Enumerates canonical `wal-YYYY-MM-DD.jsonl` filenames in ascending order, ignoring marker/lock files.
     * @returns {String[]}
     */
    #listWalSegmentFiles() {
        if (!fs.existsSync(this.walDir)) {
            return [];
        }

        return fs.readdirSync(this.walDir)
            .filter(name => WAL_SEGMENT_FILE_RE.test(name))
            .sort();
    }

    /**
     * @summary Incrementally catches up new WAL bytes across segments or rebuilds from byte 0 when empty.
     * @returns {{replayedRecords: Number, segmentsChecked: Number}}
     */
    syncFromWalWatermark() {
        if (!this.db) {
            return {replayedRecords: 0, segmentsChecked: 0};
        }

        const segmentFiles = this.#listWalSegmentFiles();
        if (segmentFiles.length === 0) {
            return {replayedRecords: 0, segmentsChecked: 0};
        }

        // Read outside BEGIN IMMEDIATE: a concurrent writer regressing this map only triggers safe idempotent re-upserts.
        const memoryCount   = Number(this.#countMemoriesStmt.get()?.cnt || 0);
        const storedMapRaw  = this.#getMetaStmt.get('walFileSizesJson')?.value ?? null;
        const prevSizesMap  = memoryCount === 0 ? {} : safeParseJson(storedMapRaw, {});
        const nextSizesMap  = {};
        const rowsToUpsert  = [];
        let   metaChanged   = memoryCount === 0 || storedMapRaw === null;

        for (const fileName of segmentFiles) {
            const match      = fileName.match(WAL_SEGMENT_FILE_RE);
            const segmentKey = match ? match[1] : null;
            const filePath   = path.join(this.walDir, fileName);
            let   stat;

            try {
                stat = fs.statSync(filePath);
            } catch {
                continue;
            }

            const recordedOffset = prevSizesMap[fileName];
            const startOffset    = (
                Number.isInteger(recordedOffset) &&
                recordedOffset >= 0 &&
                recordedOffset <= stat.size
            ) ? recordedOffset : 0;

            if (startOffset !== recordedOffset) {
                metaChanged = true;
            }

            if (stat.size <= startOffset) {
                nextSizesMap[fileName] = startOffset;
                continue;
            }

            const byteLength = stat.size - startOffset;
            const buffer     = Buffer.allocUnsafe(byteLength);
            const fd         = fs.openSync(filePath, 'r');
            let   bytesRead  = 0;

            try {
                bytesRead = fs.readSync(fd, buffer, 0, byteLength, startOffset);
            } finally {
                fs.closeSync(fd);
            }

            const slice          = buffer.subarray(0, bytesRead);
            const lastNewlineIdx = slice.lastIndexOf(0x0a);

            if (lastNewlineIdx === -1) {
                nextSizesMap[fileName] = startOffset;
                continue;
            }

            const consumedBytes = lastNewlineIdx + 1;
            const textChunk     = slice.subarray(0, consumedBytes).toString('utf8');
            const lines         = textChunk.split('\n');

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) {
                    continue;
                }
                const parsed = safeParseJson(trimmed, null);
                const row    = this.#normalizeWalRecord(parsed, segmentKey);
                if (row) {
                    rowsToUpsert.push(row);
                }
            }

            nextSizesMap[fileName] = startOffset + consumedBytes;
            metaChanged            = true;
        }

        if (rowsToUpsert.length === 0 && !metaChanged) {
            return {replayedRecords: 0, segmentsChecked: segmentFiles.length};
        }

        const latestFileName     = segmentFiles[segmentFiles.length - 1];
        const latestMatch        = latestFileName.match(WAL_SEGMENT_FILE_RE);
        const latestSegmentKey   = latestMatch ? latestMatch[1] : '';
        const latestSegmentBytes = String(nextSizesMap[latestFileName] ?? 0);

        this.db.exec('BEGIN IMMEDIATE');
        try {
            for (const row of rowsToUpsert) {
                this.#writeNormalizedRow(row);
            }
            this.#setMetaStmt.run('walFileSizesJson', JSON.stringify(nextSizesMap));
            this.#setMetaStmt.run('latestSegmentKey', latestSegmentKey);
            this.#setMetaStmt.run('latestSegmentBytes', latestSegmentBytes);
            this.db.exec('COMMIT');
        } catch (error) {
            try {
                this.db.exec('ROLLBACK');
            } catch {}
            throw error;
        }

        return {
            replayedRecords: rowsToUpsert.length,
            segmentsChecked: segmentFiles.length
        };
    }

    /**
     * @summary Indexes a single WAL record immediately and advances byte watermarks.
     * @param {Object} record Canonical WAL record.
     * @returns {Boolean} True when indexed.
     */
    upsertMemory(record) {
        const row = this.#normalizeWalRecord(record);
        if (!row) {
            return false;
        }

        this.db.exec('BEGIN IMMEDIATE');
        try {
            this.#writeNormalizedRow(row);
            this.db.exec('COMMIT');
        } catch (error) {
            try {
                this.db.exec('ROLLBACK');
            } catch {}
            throw error;
        }

        this.syncFromWalWatermark();
        return true;
    }

    /**
     * @summary Queries recent turns in reverse-chronological order with deterministic summary fallback.
     * @param {Object} [options={}]
     * @param {String} [options.workspace='*'] Workspace key or `'*'` for cross-workspace recall.
     * @param {Number} [options.limit=20] Maximum turns (`1..100`).
     * @param {('summary'|'full')} [options.detail='summary'] Output detail level.
     * @param {{timestamp: (String|Number), id?: String}} [options.before] Pagination cursor.
     * @param {('public'|'private')} [options.projection='private'] Field projection policy.
     * @returns {Object}
     */
    queryRecentTurns({
        workspace  = '*',
        limit      = 20,
        detail     = 'summary',
        before,
        projection = 'private'
    } = {}) {
        this.syncFromWalWatermark();

        const effectiveWorkspace = typeof workspace === 'string' && workspace.trim() ? workspace.trim() : '*';
        const clampedLimit       = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 20)));
        const fetchLimit         = clampedLimit + 1;
        let   rows;

        if (before && before.timestamp !== undefined && before.timestamp !== null) {
            const {epochMs} = normalizeTimestamp(before.timestamp);
            const cursorId  = typeof before.id === 'string' && before.id.length > 0 ? before.id : '\uffff';
            rows = this.#recentCursorStmt.all(
                effectiveWorkspace,
                effectiveWorkspace,
                epochMs,
                epochMs,
                cursorId,
                fetchLimit
            );
        } else {
            rows = this.#recentHeadStmt.all(effectiveWorkspace, effectiveWorkspace, fetchLimit);
        }

        const hasMore   = rows.length > clampedLimit;
        const pageRows  = hasMore ? rows.slice(0, clampedLimit) : rows;
        const turns     = pageRows.map(row => {
            const excerpt = buildDeterministicSummary({prompt: row.prompt, response: row.response});
            const base    = {
                id             : row.id,
                sessionId      : row.session_id,
                timestamp      : row.iso_timestamp,
                workspace      : row.workspace,
                workspaceSource: row.workspace_source,
                type           : row.type,
                summary        : excerpt,
                miniSummary    : excerpt,
                summaryFallback: true
            };

            if (detail === 'full') {
                const toolsUsed = parseToolsUsed(row.tools_used_json);
                const facets    = extractRowFacets(row);
                return {
                    ...base,
                    prompt         : row.prompt,
                    ...(projection !== 'public' ? {decisionContext: row.thought, thought: row.thought} : {}),
                    response       : row.response,
                    agent          : row.agent,
                    model          : row.model,
                    decisions      : facets.decisions,
                    failures       : facets.failures,
                    artifacts      : facets.artifacts,
                    ...(toolsUsed ? {toolsUsed} : {}),
                    ...(row.amount_tool_calls != null ? {amountToolCalls: row.amount_tool_calls} : {})
                };
            }

            return base;
        });

        const lastTurn   = turns.length > 0 ? turns[turns.length - 1] : null;
        const nextCursor = hasMore && lastTurn
            ? {timestamp: lastTurn.timestamp, id: lastTurn.id}
            : null;

        return {
            count          : turns.length,
            workspace      : effectiveWorkspace,
            retrievalMode  : 'wal-sqlite',
            summaryFallback: true,
            turns,
            nextCursor
        };
    }

    /**
     * @summary Executes lexical FTS5 BM25 search over `memories_fts`, omitting vector `distance` and `compositeScore`.
     * @param {Object} [options={}]
     * @param {String} options.query Natural-language query string.
     * @param {String} [options.workspace='*'] Workspace filter or `'*'` for all workspaces.
     * @param {Number} [options.nResults=10] Maximum results (`1..100`).
     * @param {String} [options.sessionId] Optional session filter.
     * @param {('summary'|'full')} [options.detail='full'] Output detail level.
     * @param {('public'|'private')} [options.projection='private'] Field projection policy.
     * @param {String[]} [options.facets] Optional hard-inclusion facet filter (`decisions`, `failures`, `artifacts`; OR union; omitted/`[]` unfiltered).
     * @returns {Object}
     */
    queryRawMemories({
        query,
        workspace  = '*',
        nResults   = 10,
        sessionId,
        detail     = 'full',
        projection = 'private',
        facets
    } = {}) {
        const facetFilter = normalizeFacetFilter(facets);

        this.syncFromWalWatermark();

        const effectiveWorkspace = typeof workspace === 'string' && workspace.trim() ? workspace.trim() : '*';
        const clampedResults     = Math.min(100, Math.max(1, Math.trunc(Number(nResults) || 10)));
        const matchExpr          = buildSafeFts5MatchExpression(query);

        if (!matchExpr) {
            return {
                query        : String(query ?? ''),
                retrievalMode: 'lexical-fts5',
                workspace    : effectiveWorkspace,
                count        : 0,
                results      : []
            };
        }

        const sessionFilter = typeof sessionId === 'string' && sessionId.trim().length > 0
            ? sessionId.trim()
            : null;

        let rows;
        if (facetFilter) {
            rows = this.#queryFtsAllStmt
                .all(matchExpr, effectiveWorkspace, effectiveWorkspace)
                .filter(row => {
                    if (sessionFilter && row.session_id !== sessionFilter) {
                        return false;
                    }
                    return matchesRequestedFacets(extractRowFacets(row), facetFilter);
                })
                .slice(0, clampedResults);
        } else {
            rows = this.#queryFtsStmt.all(
                matchExpr,
                effectiveWorkspace,
                effectiveWorkspace,
                sessionFilter,
                sessionFilter,
                clampedResults
            );
        }

        const results = rows.map(row => {
            const rawBm25          = Number(row.bm25_score);
            const bm25Score        = Object.is(rawBm25, -0) ? 0 : rawBm25;
            const absBm25          = Math.abs(bm25Score);
            const lexicalRankScore = bm25Score < 0
                ? Number((absBm25 / (1 + absBm25)).toFixed(6))
                : 0;
            const excerpt          = buildDeterministicSummary({prompt: row.prompt, response: row.response});
            const metadata         = safeParseJson(row.metadata_json, {});
            const rowFacets        = extractRowFacets(row, metadata);

            const item = {
                id             : row.id,
                sessionId      : row.session_id,
                timestamp      : row.iso_timestamp,
                workspace      : row.workspace,
                workspaceSource: row.workspace_source,
                type           : row.type,
                agent          : row.agent,
                model          : row.model,
                decisions      : rowFacets.decisions,
                failures       : rowFacets.failures,
                artifacts      : rowFacets.artifacts,
                bm25Score,
                lexicalRankScore,
                miniSummary    : excerpt,
                summaryFallback: true
            };

            if (detail !== 'summary') {
                item.prompt   = row.prompt;
                item.response = row.response;
                item.metadata = metadata;
                if (projection !== 'public') {
                    item.decisionContext = row.thought;
                    item.thought         = row.thought;
                }
            }

            return item;
        });

        return {
            query        : String(query ?? ''),
            retrievalMode: 'lexical-fts5',
            workspace    : effectiveWorkspace,
            count        : results.length,
            results
        };
    }

    /**
     * @summary Lists memories for a specific `sessionId` in ascending chronological order.
     * @param {Object} [options={}]
     * @param {String} options.sessionId Target session identifier.
     * @param {String} [options.workspace='*'] Workspace filter or `'*'` for all workspaces.
     * @param {Number} [options.limit=100] Page size (`1..1000`).
     * @param {Number} [options.offset=0] Zero-based row offset.
     * @returns {Object}
     */
    getSessionMemories({
        sessionId,
        workspace = '*',
        limit     = 100,
        offset    = 0
    } = {}) {
        this.syncFromWalWatermark();

        const targetSession      = String(sessionId ?? '').trim();
        const effectiveWorkspace = typeof workspace === 'string' && workspace.trim() ? workspace.trim() : '*';
        const clampedLimit       = Math.min(1000, Math.max(1, Math.trunc(Number(limit) || 100)));
        const safeOffset         = Math.max(0, Math.trunc(Number(offset) || 0));

        if (!targetSession) {
            return {
                sessionId: '',
                workspace: effectiveWorkspace,
                count    : 0,
                total    : 0,
                limit    : clampedLimit,
                offset   : safeOffset,
                memories : []
            };
        }

        const total = Number(
            this.#countSessionStmt.get(targetSession, effectiveWorkspace, effectiveWorkspace)?.cnt || 0
        );
        const rows  = this.#sessionPageStmt.all(
            targetSession,
            effectiveWorkspace,
            effectiveWorkspace,
            clampedLimit,
            safeOffset
        );

        const memories = rows.map(row => {
            const excerpt  = buildDeterministicSummary({prompt: row.prompt, response: row.response});
            const metadata = safeParseJson(row.metadata_json, {});
            const facets   = extractRowFacets(row, metadata);
            return {
                id             : row.id,
                sessionId      : row.session_id,
                timestamp      : row.iso_timestamp,
                workspace      : row.workspace,
                workspaceSource: row.workspace_source,
                type           : row.type,
                agent          : row.agent,
                model          : row.model,
                prompt         : row.prompt,
                decisionContext: row.thought,
                thought        : row.thought,
                response       : row.response,
                decisions      : facets.decisions,
                failures       : facets.failures,
                artifacts      : facets.artifacts,
                miniSummary    : excerpt,
                summaryFallback: true,
                metadata
            };
        });

        return {
            sessionId: targetSession,
            workspace: effectiveWorkspace,
            count    : memories.length,
            total,
            limit    : clampedLimit,
            offset   : safeOffset,
            memories
        };
    }

    /**
     * @summary Lists distinct sessions ordered by latest turn timestamp for read-only explorer APIs.
     * @param {Object} [options={}]
     * @param {String} [options.workspace='*'] Workspace filter or `'*'` for all workspaces.
     * @param {String} [options.agent] Optional exact case-insensitive agent filter.
     * @param {String} [options.harness] Optional exact case-insensitive harness filter.
     * @param {Number} [options.limit=100] Page size (`1..500`).
     * @param {Number} [options.offset=0] Zero-based page offset.
     * @returns {Object}
     */
    listSessions({
        workspace = '*',
        agent,
        harness,
        limit     = 100,
        offset    = 0
    } = {}) {
        this.syncFromWalWatermark();

        const effectiveWorkspace = typeof workspace === 'string' && workspace.trim() ? workspace.trim() : '*';
        const clampedLimit       = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
        const safeOffset         = Math.max(0, Math.trunc(Number(offset) || 0));
        const rows               = this.#allWorkspaceStmt.all(effectiveWorkspace, effectiveWorkspace);
        const bySession          = new Map();

        for (const row of rows) {
            const metadata = safeParseJson(row.metadata_json, {});
            const facets   = extractRowFacets(row, metadata);

            if (!matchesExplorerFilters(row, metadata, facets, {agent, harness})) {
                continue;
            }

            const turnHarness = resolveTurnHarness(row, metadata);
            const sessionKey  = `${row.workspace}\0${row.session_id}`;
            let   entry       = bySession.get(sessionKey);

            if (!entry) {
                entry = {
                    sessionId     : row.session_id,
                    workspace     : row.workspace,
                    turnCount     : 0,
                    firstTimestamp: row.iso_timestamp,
                    lastTimestamp : row.iso_timestamp,
                    firstEpochMs  : row.timestamp,
                    lastEpochMs   : row.timestamp,
                    latestSummary : buildDeterministicSummary({prompt: row.prompt, response: row.response}),
                    agents        : new Set(),
                    harnesses     : new Set()
                };
                bySession.set(sessionKey, entry);
            }

            entry.turnCount++;
            if (row.timestamp < entry.firstEpochMs) {
                entry.firstEpochMs   = row.timestamp;
                entry.firstTimestamp = row.iso_timestamp;
            }
            if (row.timestamp > entry.lastEpochMs) {
                entry.lastEpochMs   = row.timestamp;
                entry.lastTimestamp = row.iso_timestamp;
                entry.latestSummary = buildDeterministicSummary({prompt: row.prompt, response: row.response});
            }
            if (row.agent) {
                entry.agents.add(row.agent);
            }
            entry.harnesses.add(turnHarness);
        }

        const allSessions = [...bySession.values()]
            .sort((a, b) => (
                (b.lastEpochMs - a.lastEpochMs)
                || a.workspace.localeCompare(b.workspace)
                || b.sessionId.localeCompare(a.sessionId)
            ))
            .map(entry => ({
                sessionId     : entry.sessionId,
                workspace     : entry.workspace,
                turnCount     : entry.turnCount,
                firstTimestamp: entry.firstTimestamp,
                lastTimestamp : entry.lastTimestamp,
                latestSummary : entry.latestSummary,
                agents        : [...entry.agents].sort(),
                harnesses     : [...entry.harnesses].sort()
            }));

        const page = allSessions.slice(safeOffset, safeOffset + clampedLimit);

        return {
            workspace: effectiveWorkspace,
            count    : page.length,
            total    : allSessions.length,
            limit    : clampedLimit,
            offset   : safeOffset,
            sessions : page
        };
    }

    /**
     * @summary Searches or lists turns with optional agent, harness, and structured facet filters for read-only explorer APIs.
     * @param {Object} [options={}]
     * @param {String} [options.query=''] Optional FTS5 search query; empty lists reverse-chronologically.
     * @param {String} [options.workspace='*'] Workspace filter or `'*'` for all workspaces.
     * @param {String} [options.agent] Optional exact case-insensitive agent filter.
     * @param {String} [options.harness] Optional exact case-insensitive harness filter.
     * @param {String} [options.facet] Optional comma-separated facet filter (`decisions`, `failures`, `artifacts`).
     * @param {Number} [options.limit=50] Page size (`1..200`).
     * @param {Number} [options.offset=0] Zero-based page offset.
     * @returns {Object}
     */
    searchUiMemories({
        query     = '',
        workspace = '*',
        agent,
        harness,
        facet,
        limit     = 50,
        offset    = 0
    } = {}) {
        this.syncFromWalWatermark();

        const rawQuery           = String(query ?? '').trim();
        const effectiveWorkspace = typeof workspace === 'string' && workspace.trim() ? workspace.trim() : '*';
        const clampedLimit       = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 50)));
        const safeOffset         = Math.max(0, Math.trunc(Number(offset) || 0));
        const hasQuery           = rawQuery.length > 0;
        let   rows;

        if (hasQuery) {
            const matchExpr = buildSafeFts5MatchExpression(rawQuery);
            if (!matchExpr) {
                return {
                    query        : rawQuery,
                    retrievalMode: 'lexical-fts5',
                    workspace    : effectiveWorkspace,
                    count        : 0,
                    total        : 0,
                    limit        : clampedLimit,
                    offset       : safeOffset,
                    results      : []
                };
            }
            rows = this.#queryFtsAllStmt.all(matchExpr, effectiveWorkspace, effectiveWorkspace);
        } else {
            rows = this.#allWorkspaceStmt.all(effectiveWorkspace, effectiveWorkspace);
        }

        const matched = [];

        for (const row of rows) {
            const metadata = safeParseJson(row.metadata_json, {});
            const facets   = extractRowFacets(row, metadata);

            if (!matchesExplorerFilters(row, metadata, facets, {agent, harness, facet})) {
                continue;
            }

            const excerpt = buildDeterministicSummary({prompt: row.prompt, response: row.response});
            const item    = {
                id             : row.id,
                sessionId      : row.session_id,
                timestamp      : row.iso_timestamp,
                workspace      : row.workspace,
                workspaceSource: row.workspace_source,
                type           : row.type,
                agent          : row.agent,
                harness        : resolveTurnHarness(row, metadata),
                model          : row.model,
                prompt         : row.prompt,
                decisionContext: row.thought,
                thought        : row.thought,
                response       : row.response,
                miniSummary    : excerpt,
                summaryFallback: true,
                facets,
                metadata
            };

            if (hasQuery) {
                const rawBm25          = Number(row.bm25_score);
                const bm25Score        = Object.is(rawBm25, -0) ? 0 : rawBm25;
                const absBm25          = Math.abs(bm25Score);
                item.bm25Score         = bm25Score;
                item.lexicalRankScore  = bm25Score < 0
                    ? Number((absBm25 / (1 + absBm25)).toFixed(6))
                    : 0;
            }

            matched.push(item);
        }

        const page = matched.slice(safeOffset, safeOffset + clampedLimit);

        return {
            query        : rawQuery,
            retrievalMode: hasQuery ? 'lexical-fts5' : 'chronological',
            workspace    : effectiveWorkspace,
            count        : page.length,
            total        : matched.length,
            limit        : clampedLimit,
            offset       : safeOffset,
            results      : page
        };
    }

    /**
     * @summary Computes read-only turn counts grouped by harness, agent, session, and structured facet.
     * @param {Object} [options={}]
     * @param {String} [options.workspace='*'] Workspace filter or `'*'` for all workspaces.
     * @returns {Object}
     */
    getExplorerStats({workspace = '*'} = {}) {
        this.syncFromWalWatermark();

        const effectiveWorkspace = typeof workspace === 'string' && workspace.trim() ? workspace.trim() : '*';
        const rows               = this.#allWorkspaceStmt.all(effectiveWorkspace, effectiveWorkspace);
        const harnessCounts      = new Map();
        const agentCounts        = new Map();
        const sessionStats       = new Map();
        const byFacet            = {decisions: 0, failures: 0, artifacts: 0};

        for (const row of rows) {
            const metadata = safeParseJson(row.metadata_json, {});
            const facets   = extractRowFacets(row, metadata);
            const harness  = resolveTurnHarness(row, metadata);
            const agentKey = typeof row.agent === 'string' && row.agent.trim() ? row.agent.trim() : 'unknown';

            harnessCounts.set(harness, (harnessCounts.get(harness) || 0) + 1);
            agentCounts.set(agentKey, (agentCounts.get(agentKey) || 0) + 1);

            for (const key of MEMORY_FACET_KEYS) {
                if (facets[key].length > 0) {
                    byFacet[key]++;
                }
            }

            const sessionKey = `${row.workspace}\0${row.session_id}`;
            let   session    = sessionStats.get(sessionKey);
            if (!session) {
                session = {
                    sessionId    : row.session_id,
                    workspace    : row.workspace,
                    turnCount    : 0,
                    lastTimestamp: row.iso_timestamp,
                    lastEpochMs  : row.timestamp
                };
                sessionStats.set(sessionKey, session);
            }
            session.turnCount++;
            if (row.timestamp > session.lastEpochMs) {
                session.lastEpochMs   = row.timestamp;
                session.lastTimestamp = row.iso_timestamp;
            }
        }

        const toSortedRecord = map => Object.fromEntries(
            [...map.entries()].sort(([a], [b]) => a.localeCompare(b))
        );

        const bySession = [...sessionStats.values()]
            .sort((a, b) => (
                (b.lastEpochMs - a.lastEpochMs)
                || a.workspace.localeCompare(b.workspace)
                || b.sessionId.localeCompare(a.sessionId)
            ))
            .slice(0, 100)
            .map(({sessionId, workspace: sessionWorkspace, turnCount, lastTimestamp}) => ({
                sessionId,
                workspace: sessionWorkspace,
                turnCount,
                lastTimestamp
            }));

        return {
            workspace    : effectiveWorkspace,
            totalTurns   : rows.length,
            totalSessions: sessionStats.size,
            byHarness    : toSortedRecord(harnessCounts),
            byAgent      : toSortedRecord(agentCounts),
            byFacet,
            bySession,
            storage      : this.getStorageStats()
        };
    }

    /**
     * @summary Computes WAL segment bytes, SQLite index file bytes, and indexed memory count.
     * @returns {{walBytes: Number, indexBytes: Number, memoryCount: Number}}
     */
    getStorageStats() {
        this.syncFromWalWatermark();

        let walBytes = 0;
        for (const fileName of this.#listWalSegmentFiles()) {
            try {
                walBytes += fs.statSync(path.join(this.walDir, fileName)).size;
            } catch {}
        }

        let indexBytes = 0;
        for (const candidate of [this.indexPath, `${this.indexPath}-wal`, `${this.indexPath}-shm`]) {
            try {
                indexBytes += fs.statSync(candidate).size;
            } catch {}
        }

        const memoryCount = Number(this.#countMemoriesStmt.get()?.cnt || 0);

        return {walBytes, indexBytes, memoryCount};
    }

    /**
     * @summary Reads persisted `index_meta` key-value pairs for watermark inspection.
     * @returns {Object<String,String>}
     */
    getIndexMeta() {
        const rows = this.#listMetaStmt.all();
        const meta = {};
        for (const row of rows) {
            meta[row.key] = row.value;
        }
        return meta;
    }

    /**
     * @summary Closes the underlying `node:sqlite` `DatabaseSync` handle idempotently.
     */
    close() {
        if (this.db) {
            this.db.close();
            this.db = null;
        }
    }
}

export default StandaloneSqliteIndex;
