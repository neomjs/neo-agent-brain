/**
 * @module ai/services/memory-core/helpers/memoryFacets
 * @summary Shared pure helpers for optional structured turn facets (`decisions`, `failures`, `artifacts`):
 * input normalization/bounds, scalar Chroma metadata serialization/deserialization, FTS5 search text
 * composition, and strict hard-inclusion OR-union filter evaluation across standalone and plane stores.
 */

/**
 * Canonical optional structured facet names supported across standalone and plane Memory Core.
 * @type {ReadonlyArray<String>}
 */
export const MEMORY_FACET_KEYS = Object.freeze(['decisions', 'failures', 'artifacts']);

/**
 * Maximum number of items retained per facet array on a single turn.
 * @type {Number}
 */
export const MAX_FACET_ITEMS = 32;

/**
 * Maximum character length retained per individual facet item.
 * @type {Number}
 */
export const MAX_FACET_ITEM_CHARS = 1000;

const CHROMA_FACET_FIELDS = Object.freeze({
    decisions: Object.freeze({flag: 'hasDecisions', json: 'decisionsJson'}),
    failures : Object.freeze({flag: 'hasFailures',  json: 'failuresJson'}),
    artifacts: Object.freeze({flag: 'hasArtifacts', json: 'artifactsJson'})
});

/**
 * @summary Safely parses a JSON string into an array when valid; returns `null` otherwise.
 * @param {*} value Candidate JSON string.
 * @returns {Array|null}
 */
function parseJsonArray(value) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        return null;
    }

    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * @summary Normalizes a candidate facet list into deduplicated, trimmed, bounded non-empty strings.
 * @param {*} value Candidate facet array or JSON-serialized array string.
 * @returns {String[]}
 */
export function normalizeFacetItems(value) {
    const rawItems = Array.isArray(value) ? value : parseJsonArray(value);
    if (!rawItems) {
        return [];
    }

    const seen   = new Set();
    const result = [];

    for (const item of rawItems) {
        if (typeof item !== 'string') {
            continue;
        }
        const trimmed = item.trim();
        if (!trimmed) {
            continue;
        }
        const bounded = trimmed.length > MAX_FACET_ITEM_CHARS
            ? trimmed.slice(0, MAX_FACET_ITEM_CHARS)
            : trimmed;
        if (!seen.has(bounded)) {
            seen.add(bounded);
            result.push(bounded);
            if (result.length >= MAX_FACET_ITEMS) {
                break;
            }
        }
    }

    return result;
}

/**
 * @summary Normalizes the three optional structured facet arrays from an input payload.
 * @param {Object} [input={}]
 * @param {String[]} [input.decisions]
 * @param {String[]} [input.failures]
 * @param {String[]} [input.artifacts]
 * @returns {{decisions: String[], failures: String[], artifacts: String[]}}
 */
export function normalizeMemoryFacets({decisions, failures, artifacts} = {}) {
    return {
        decisions: normalizeFacetItems(decisions),
        failures : normalizeFacetItems(failures),
        artifacts: normalizeFacetItems(artifacts)
    };
}

/**
 * @summary Extracts structured `decisions`, `failures`, and `artifacts` arrays from standalone, WAL, or Chroma metadata.
 * @param {Object|null|undefined} metadata Raw turn metadata or row object.
 * @returns {{decisions: String[], failures: String[], artifacts: String[]}}
 */
export function extractMemoryFacets(metadata) {
    const source = metadata && typeof metadata === 'object' ? metadata : {};
    const nested = source.facets && typeof source.facets === 'object' ? source.facets : {};

    return {
        decisions: normalizeFacetItems(source.decisions ?? source.decisionsJson ?? source.decisions_json ?? nested.decisions),
        failures : normalizeFacetItems(source.failures  ?? source.failuresJson  ?? source.failures_json  ?? nested.failures),
        artifacts: normalizeFacetItems(source.artifacts ?? source.artifactsJson ?? source.artifacts_json ?? nested.artifacts)
    };
}

/**
 * @summary Serializes non-empty facets into Chroma-safe scalar metadata fields (`*Json` + boolean `has*` flags).
 * Returns `{}` when all facets are empty so non-faceted writes remain byte-identical.
 * @param {Object} [input={}]
 * @returns {Object}
 */
export function buildChromaFacetMetadata(input = {}) {
    const facets = normalizeMemoryFacets(input);
    const patch  = {};

    for (const key of MEMORY_FACET_KEYS) {
        if (facets[key].length > 0) {
            const {flag, json} = CHROMA_FACET_FIELDS[key];
            patch[json] = JSON.stringify(facets[key]);
            patch[flag] = true;
        }
    }

    return patch;
}

/**
 * @summary Applies non-empty scalar Chroma facet metadata fields onto `targetMetadata` in place.
 * @param {Object} targetMetadata Mutable metadata object for WAL/Chroma persistence.
 * @param {Object} [input={}] Candidate `{decisions, failures, artifacts}` payload.
 * @returns {Object} The mutated `targetMetadata`.
 */
export function applyChromaFacetMetadata(targetMetadata, input = {}) {
    const patch = buildChromaFacetMetadata(input);
    return Object.assign(targetMetadata, patch);
}

/**
 * @summary Validates and normalizes the optional `facets` filter argument for `query_raw_memories`.
 *
 * Omitted (`undefined`/`null`) and empty (`[]`) both resolve to `null` (unfiltered). Non-empty arrays
 * validate each entry against {@link MEMORY_FACET_KEYS} and return deduplicated facet names.
 *
 * @param {String[]|null|undefined} facets Requested facet filter list.
 * @returns {String[]|null}
 */
export function normalizeFacetFilter(facets) {
    if (facets === undefined || facets === null) {
        return null;
    }

    if (!Array.isArray(facets)) {
        throw new TypeError(`Invalid facets filter: expected an array of (${MEMORY_FACET_KEYS.join(', ')}).`);
    }

    if (facets.length === 0) {
        return null;
    }

    const seen   = new Set();
    const result = [];

    for (const entry of facets) {
        if (typeof entry !== 'string' || !MEMORY_FACET_KEYS.includes(entry)) {
            throw new TypeError(`Invalid facet "${entry}". Expected one of: ${MEMORY_FACET_KEYS.join(', ')}.`);
        }
        if (!seen.has(entry)) {
            seen.add(entry);
            result.push(entry);
        }
    }

    return result.length > 0 ? result : null;
}

/**
 * @summary Builds a Chroma `where` clause for a normalized non-empty `facets` filter (OR union across requested facets).
 * @param {String[]|null} facetFilter Normalized facet list from {@link normalizeFacetFilter}.
 * @returns {Object|null}
 */
export function buildFacetChromaWhere(facetFilter) {
    if (!Array.isArray(facetFilter) || facetFilter.length === 0) {
        return null;
    }

    const clauses = facetFilter.map(key => ({[CHROMA_FACET_FIELDS[key].flag]: true}));
    return clauses.length === 1 ? clauses[0] : {$or: clauses};
}

/**
 * @summary Evaluates strict hard-inclusion OR-union matching against extracted turn facets.
 * @param {Object|null|undefined} metadataOrFacets Raw metadata, SQLite row, or extracted facet object.
 * @param {String[]|null} facetFilter Normalized facet list from {@link normalizeFacetFilter}.
 * @returns {Boolean}
 */
export function matchesRequestedFacets(metadataOrFacets, facetFilter) {
    if (!Array.isArray(facetFilter) || facetFilter.length === 0) {
        return true;
    }

    const extracted = extractMemoryFacets(metadataOrFacets);
    return facetFilter.some(key => extracted[key].length > 0);
}

/**
 * @summary Joins non-empty structured facet values into plain text for SQLite FTS5 indexing.
 * @param {{decisions?: String[], failures?: String[], artifacts?: String[]}} [facets={}]
 * @returns {String}
 */
export function composeFacetSearchText(facets = {}) {
    const normalized = normalizeMemoryFacets(facets);
    return [
        ...normalized.decisions,
        ...normalized.failures,
        ...normalized.artifacts
    ].join('\n');
}

/**
 * @summary Serializes normalized facet arrays into nullable JSON column strings for SQLite storage.
 * @param {{decisions?: String[], failures?: String[], artifacts?: String[]}} [facets={}]
 * @returns {{decisionsJson: (String|null), failuresJson: (String|null), artifactsJson: (String|null)}}
 */
export function serializeFacetsToSqliteColumns(facets = {}) {
    const normalized = normalizeMemoryFacets(facets);
    return {
        decisionsJson: normalized.decisions.length > 0 ? JSON.stringify(normalized.decisions) : null,
        failuresJson : normalized.failures.length  > 0 ? JSON.stringify(normalized.failures)  : null,
        artifactsJson: normalized.artifacts.length > 0 ? JSON.stringify(normalized.artifacts) : null
    };
}

/**
 * @summary Extracts structured `decisions`, `failures`, and `artifacts` arrays from a SQLite row with `metadata_json` fallback.
 * @param {Object} row Raw SQLite row from `memories`.
 * @param {Object|null} [metadata=null] Optional already-parsed `metadata_json` object.
 * @returns {{decisions: String[], failures: String[], artifacts: String[]}}
 */
export function extractSqliteRowFacets(row, metadata = null) {
    let parsedMeta = metadata;
    if (!parsedMeta && typeof row?.metadata_json === 'string' && row.metadata_json.length > 0) {
        try {
            parsedMeta = JSON.parse(row.metadata_json);
        } catch {
            parsedMeta = {};
        }
    }
    return extractMemoryFacets({
        ...(parsedMeta && typeof parsedMeta === 'object' ? parsedMeta : {}),
        ...(row?.decisions_json ? {decisions_json: row.decisions_json} : {}),
        ...(row?.failures_json  ? {failures_json:  row.failures_json}  : {}),
        ...(row?.artifacts_json ? {artifacts_json: row.artifacts_json} : {})
    });
}

/**
 * @summary Inspects whether `memories` and `memories_fts` already carry the structured facet schema.
 * @param {Object} db Open `node:sqlite` `DatabaseSync` instance.
 * @returns {{missingMemoryColumns: String[], needsFtsUpgrade: Boolean}}
 */
function inspectSqliteFacetSchema(db) {
    const memoryColumns        = new Set(db.prepare('PRAGMA table_info(memories)').all().map(col => col.name));
    const missingMemoryColumns = ['decisions_json', 'failures_json', 'artifacts_json'].filter(col => !memoryColumns.has(col));
    const ftsColumns           = new Set(db.prepare('PRAGMA table_info(memories_fts)').all().map(col => col.name));
    const needsFtsUpgrade      = !ftsColumns.has('facets_text');

    return {missingMemoryColumns, needsFtsUpgrade};
}

/**
 * @summary Atomically upgrades pre-facet SQLite databases (`memories` columns + `memories_fts` `facets_text`) without data loss.
 *
 * Performs a lock-free fast-path check for already-upgraded databases, then acquires `BEGIN IMMEDIATE`
 * before re-checking schema state, adding missing columns, snapshotting `memories`, replacing `memories_fts`,
 * and backfilling every row inside one transaction so concurrent legacy writers cannot commit rows between
 * snapshot and FTS rebuild.
 * @param {Object} db Open `node:sqlite` `DatabaseSync` instance.
 */
export function migrateSqliteFacetSchema(db) {
    const preCheck = inspectSqliteFacetSchema(db);
    if (preCheck.missingMemoryColumns.length === 0 && !preCheck.needsFtsUpgrade) {
        return;
    }

    db.exec('BEGIN IMMEDIATE');
    try {
        // Re-inspect under the exclusive write lock so schema checks, ALTERs, snapshot, and FTS rebuild are atomic.
        const {missingMemoryColumns, needsFtsUpgrade} = inspectSqliteFacetSchema(db);

        if (missingMemoryColumns.length === 0 && !needsFtsUpgrade) {
            db.exec('COMMIT');
            return;
        }

        for (const colName of missingMemoryColumns) {
            db.exec(`ALTER TABLE memories ADD COLUMN ${colName} TEXT`);
        }

        const existingRows = db.prepare(
            'SELECT id, workspace, session_id, prompt, thought, response, metadata_json, decisions_json, failures_json, artifacts_json FROM memories'
        ).all();

        if (needsFtsUpgrade) {
            db.exec(`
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

        const updateFacetsStmt = db.prepare(
            'UPDATE memories SET decisions_json = ?, failures_json = ?, artifacts_json = ? WHERE id = ?'
        );
        const insertFtsStmt = needsFtsUpgrade
            ? db.prepare('INSERT INTO memories_fts (id, workspace, session_id, prompt, thought, response, facets_text) VALUES (?, ?, ?, ?, ?, ?, ?)')
            : null;

        for (const row of existingRows) {
            const facets = extractSqliteRowFacets(row);
            const {decisionsJson, failuresJson, artifactsJson} = serializeFacetsToSqliteColumns(facets);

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

        db.exec('COMMIT');
    } catch (error) {
        try {
            db.exec('ROLLBACK');
        } catch {}
        throw error;
    }
}
