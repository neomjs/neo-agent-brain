import fs                                  from 'fs/promises';
import path                                from 'path';
import {UNKNOWN_PLANE_ID, isOpaquePlaneId} from '../../../planeConfig.mjs';
import {withAppendLock}                    from './walAppendLock.mjs';

/**
 * @summary Shared UTC-day JSONL segment-store primitives for Memory Core WAL families.
 *
 * Centralizes the durable segment-file mechanics shared by `memoryWalStore` and
 * `messageWalStore`: corruption-tolerant JSONL reads, read-side plane provenance surfacing,
 * UTC-day segment keys, stale-overlay leaf diagnostics, pattern-driven segment enumeration,
 * stat-signature reconciliation caching, locked record appends, marker appends, pending-record
 * scanning, and reconciled-segment retention pruning.
 *
 * Uses default `import fs from 'fs/promises'` and invokes `fs.readFile(...)` directly so unit
 * tests that monkey-patch `fs.readFile` observe every WAL segment read.
 *
 * @module ai/services/memory-core/helpers/walSegmentStore
 */

const isNonEmptyString = value => typeof value === 'string' && value.length > 0;

/**
 * @summary Names the config leaves missing (`undefined` or `null`) from a WAL config slice.
 * @param {Object|undefined} slice Resolved WAL config slice.
 * @param {String[]} requiredLeaves Leaf names the calling consumer is about to read.
 * @returns {String[]} Missing leaf names; empty array when the slice satisfies the consumer.
 */
export function getMissingWalLeaves(slice, requiredLeaves) {
    if (!slice) return [...requiredLeaves];

    return requiredLeaves.filter(leaf => slice[leaf] === undefined || slice[leaf] === null);
}

/**
 * @summary Derives the UTC-day segment key for a write timestamp.
 *
 * Date-keyed segments rotate naturally without cross-process coordination, and their names sort
 * lexicographically === chronologically, which pending-record readers and pruners rely on.
 *
 * @param {Date|Number} [now=new Date()] Clock source (epoch ms or Date).
 * @returns {String} `YYYY-MM-DD` UTC day key.
 */
export function getWalSegmentKey(now = new Date()) {
    return new Date(now).toISOString().slice(0, 10);
}

/**
 * @summary Parses one JSONL file into entries, skipping corrupt or torn lines.
 *
 * Corruption tolerance is load-bearing: a torn final line (crash mid-append) must cost exactly
 * that line, never the read path.
 *
 * @param {String} filePath JSONL file path.
 * @returns {Promise<Object[]>} Parsed entries; `[]` when the file does not exist.
 */
export async function readJsonlEntries(filePath) {
    let text;

    try {
        text = await fs.readFile(filePath, 'utf8');
    } catch (e) {
        if (e?.code === 'ENOENT') return [];
        throw e;
    }

    const entries = [];

    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
            entries.push(JSON.parse(line));
        } catch (e) {
            // Torn/corrupt line: skip — the WAL read path must never throw on partial appends.
        }
    }

    return entries;
}

/**
 * @summary Reads non-empty `id` values from a JSONL marker file into a Set.
 * @param {String} filePath Marker JSONL file path.
 * @returns {Promise<Set<String>>} Marked record ids; empty when the marker file does not exist.
 */
export async function readWalMarkedIdsFromFile(filePath) {
    return new Set((await readJsonlEntries(filePath)).map(entry => entry?.id).filter(Boolean));
}

/**
 * @summary Surfaces absent or invalid historical provenance as the explicit read-side `unknown` sentinel.
 *
 * Read projection only: no durable row is rewritten. Current valid provenance is preserved
 * byte-for-byte in the returned object; only rows whose writer cannot be attributed receive the
 * sentinel in memory.
 *
 * @param {Object} record Parsed WAL record.
 * @returns {Object} Record with a usable `planeId` or `unknown`.
 */
export function surfaceWalPlaneProvenance(record) {
    return isOpaquePlaneId(record?.planeId) ? record : {...record, planeId: UNKNOWN_PLANE_ID};
}

/**
 * @summary Lists unique segment keys matching one or more filename patterns, newest first.
 * @param {String} dir Directory containing WAL segment files.
 * @param {RegExp[]} patterns Filename regexes whose first capture group yields `YYYY-MM-DD`.
 * @returns {Promise<String[]>} Sorted unique segment keys (lexicographic desc === chronological desc).
 */
export async function listSegmentKeysByPatterns(dir, patterns) {
    let names;

    try {
        names = await fs.readdir(dir);
    } catch (e) {
        if (e?.code === 'ENOENT') return [];
        throw e;
    }

    const keys = new Set(
        names.map(name => patterns.reduce((found, re) => found || name.match(re)?.[1], null)).filter(Boolean)
    );

    return [...keys].sort((a, b) => b.localeCompare(a));
}

/**
 * @summary Builds a cache key for a reconciled WAL segment's stat signature.
 * @param {String} dir Directory for WAL segment files.
 * @param {String} segmentKey UTC-day segment key.
 * @param {String} [scope] Optional reconciliation stream scope (e.g. `'embed'` or `'graph'`).
 * @returns {String} Null-byte-delimited cache key scoped to the resolved directory.
 */
export function getReconciledWalCacheKey(dir, segmentKey, scope) {
    const resolvedDir = path.resolve(dir);

    return scope === undefined ? `${resolvedDir}\u0000${segmentKey}` : `${resolvedDir}\u0000${scope}\u0000${segmentKey}`;
}

/**
 * @summary Deletes cached reconciled-segment signatures for one or more segment keys across scopes.
 * @param {Map<String,String>} cache Reconciled-segment stat-signature cache.
 * @param {String} dir Directory for WAL segment files.
 * @param {String|String[]} segmentKeys UTC-day segment key or keys to evict.
 * @param {String|String[]} scopes Reconciliation stream scope or scopes to evict.
 * @returns {void}
 */
export function deleteReconciledWalCacheEntries(cache, dir, segmentKeys, scopes) {
    if (!cache || !dir || !segmentKeys) return;

    const keys      = Array.isArray(segmentKeys) ? segmentKeys : [segmentKeys],
          scopeList = Array.isArray(scopes) ? scopes : [scopes];

    for (const segmentKey of keys) {
        if (!segmentKey) continue;
        for (const scope of scopeList) {
            cache.delete(getReconciledWalCacheKey(dir, segmentKey, scope));
        }
    }
}

/**
 * @summary Reads a change-sensitive metadata signature for a single WAL file.
 * @param {String} filePath File path to stat.
 * @returns {Promise<String|null>} Signature string, `'missing'` on `ENOENT`, or `null` when non-regular/unstatable.
 */
export async function getWalFileStatSignature(filePath) {
    try {
        const stat = await fs.stat(filePath);
        if (!stat.isFile()) return null;
        return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch (error) {
        return error?.code === 'ENOENT' ? 'missing' : null;
    }
}

/**
 * @summary Computes the composite stat signature of a segment's records file and marker file.
 * @param {String} dir Directory for WAL segment files.
 * @param {String} recordsFileName Records JSONL file name inside `dir`.
 * @param {String} markersFileName Markers JSONL file name inside `dir`.
 * @returns {Promise<String|null>} Composite signature, or `null` if either file cannot be statted as a regular/missing file.
 */
export async function getWalSegmentStatSignature(dir, recordsFileName, markersFileName) {
    const [recordsSig, markersSig] = await Promise.all([
        getWalFileStatSignature(path.join(dir, recordsFileName)),
        getWalFileStatSignature(path.join(dir, markersFileName))
    ]);

    return recordsSig && markersSig ? `${recordsSig}|${markersSig}` : null;
}

/**
 * @summary Validates provenance and appends one durable record to its UTC-day WAL segment under
 * the shared cross-process append lock.
 * @param {String} fnName Exported caller name for validation error messages.
 * @param {Object} record WAL record payload (`id`, `timestamp`, ...).
 * @param {Object} [options]
 * @param {String} options.dir Directory for WAL segment files.
 * @param {String} options.planeId Resolved server plane identity; stamped after caller fields.
 * @param {Date|Number} [options.now] Clock source for the segment key.
 * @param {Object} [options.lockOptions] Forwarded to {@link withAppendLock}.
 * @param {Object} store Family configuration (`getRecordsFileName`, `cache`, `cacheScopes`, optional `isValidId`, `invalidIdMessage`).
 * @returns {Promise<{filePath: String, segmentKey: String}>}
 */
export async function appendWalSegmentRecord(fnName, record, {dir, planeId, now, lockOptions} = {}, store = {}) {
    const isValidId        = store.isValidId || isNonEmptyString,
          invalidIdMessage = store.invalidIdMessage || 'record.id is required';

    if (!dir) throw new TypeError(`${fnName}: dir is required`);
    if (!isValidId(record?.id)) throw new TypeError(`${fnName}: ${invalidIdMessage}`);
    if (!isOpaquePlaneId(planeId)) throw new TypeError(`${fnName}: planeId must be an opaque resolved plane identity`);

    await fs.mkdir(dir, {recursive: true});

    const segmentKey = getWalSegmentKey(now ?? record.timestamp ?? new Date()),
          filePath   = path.join(dir, store.getRecordsFileName(segmentKey)),
          // Server provenance is LAST so a caller-owned record.planeId can never spoof the accepting plane.
          line       = `${JSON.stringify({...record, segmentKey, planeId})}\n`;

    // Serialize cross-process writers so a SHARED WAL dir cannot interleave multi-KB records; on a
    // bounded acquire-timeout it falls through and writes UNLOCKED, so the never-fail turn-save
    // (§critical_gates Gate 5) is never blocked by a contended/hung lock.
    await withAppendLock(filePath, () => fs.appendFile(filePath, line, 'utf8'), lockOptions);
    deleteReconciledWalCacheEntries(store.cache, dir, segmentKey, store.cacheScopes);

    return {filePath, segmentKey};
}

/**
 * @summary Validates target inputs and appends one JSONL marker entry to a segment's marker file.
 * @param {String} fnName Exported caller name for validation error messages.
 * @param {Object} target Target identifiers (`dir`, `id`, `segmentKey`).
 * @param {Object} spec Family and marker configuration (`getFileName`, `buildMarker`, `cache`, `cacheScopes`, optional `isValidId`).
 * @returns {Promise<String>} Written marker file path.
 */
export async function appendWalMarkerEntry(fnName, {dir, id, segmentKey}, spec = {}) {
    const isValidId = spec.isValidId || isNonEmptyString;

    if (!dir) throw new TypeError(`${fnName}: dir is required`);
    if (!isValidId(id) || !isNonEmptyString(segmentKey)) {
        throw new TypeError(`${fnName}: id and segmentKey are required`);
    }

    const marker   = spec.buildMarker(),
          filePath = path.join(dir, spec.getFileName(segmentKey));

    await fs.mkdir(dir, {recursive: true});
    await fs.appendFile(filePath, `${JSON.stringify(marker)}\n`, 'utf8');
    deleteReconciledWalCacheEntries(spec.cache, dir, segmentKey, spec.cacheScopes);

    return filePath;
}

/**
 * @summary Reads pending (unmarked) JSONL WAL records across segments, newest first, with
 * stat-signature caching for reconciled segments.
 *
 * Segments confirmed to have `0` pending records for `(dir, segmentKey, cacheScope)` are cached by
 * their records + marker file stat signature so steady-state drain polls skip re-reading and
 * parsing unchanged historical segments. Targeted `ids` reads and `limit`-truncated segments never
 * populate the cache.
 *
 * @param {Object} [query]
 * @param {String} query.dir Directory for WAL segment files.
 * @param {String[]} [query.ids] When provided, return only pending records matching these ids.
 * @param {Number} [query.limit] Maximum pending records to return.
 * @param {Object} spec Store-specific configuration for segment lookup, caching, and mapping.
 * @param {RegExp[]} spec.segmentPatterns Filename regexes passed to {@link listSegmentKeysByPatterns}.
 * @param {Function} spec.getRecordsFileName Maps `segmentKey` to the records file name.
 * @param {Function} spec.getMarkersFileName Maps `segmentKey` to the markers file name.
 * @param {Map<String,String>} spec.cache Reconciled-segment stat-signature cache.
 * @param {String} [spec.cacheScope] Optional stream scope folded into the cache key.
 * @param {Function|null} [spec.isPendingRecord=null] Optional predicate filtering candidate records.
 * @param {Function} [spec.mapRecord=surfaceWalPlaneProvenance] Transforms each returned record.
 * @returns {Promise<Object[]>} Pending records, newest segment first.
 */
export async function readPendingWalSegmentRecords({dir, ids, limit} = {}, spec = {}) {
    if (!dir) return [];

    const {cache, cacheScope, getMarkersFileName, getRecordsFileName, isPendingRecord, segmentPatterns} = spec;

    const mapRecord = spec.mapRecord || surfaceWalPlaneProvenance,
          idFilter  = Array.isArray(ids) ? new Set(ids) : null,
          bounded   = Number.isFinite(limit) && limit > 0 ? limit : Infinity,
          pending   = [];

    for (const segmentKey of await listSegmentKeysByPatterns(dir, segmentPatterns)) {
        if (pending.length >= bounded) break;

        const recordsFileName = getRecordsFileName(segmentKey),
              markersFileName = getMarkersFileName(segmentKey),
              cacheKey        = !idFilter ? getReconciledWalCacheKey(dir, segmentKey, cacheScope) : null,
              statSignature   = cacheKey ? await getWalSegmentStatSignature(dir, recordsFileName, markersFileName) : null;

        if (cacheKey && statSignature && cache.get(cacheKey) === statSignature) continue;

        const records = await readJsonlEntries(path.join(dir, recordsFileName));

        if (records.length === 0) {
            if (cacheKey && statSignature) cache.set(cacheKey, statSignature);
            continue;
        }

        const markedIds = await readWalMarkedIdsFromFile(path.join(dir, markersFileName));

        let segmentPendingCount = 0,
            truncatedByLimit    = false;

        for (const record of records) {
            if (!record?.id || markedIds.has(record.id)) continue;
            if (isPendingRecord && !isPendingRecord(record)) continue;

            segmentPendingCount++;

            if (idFilter && !idFilter.has(record.id)) continue;
            if (pending.length >= bounded) {
                truncatedByLimit = true;
                break;
            }
            pending.push(mapRecord(record, segmentKey));
        }

        if (cacheKey && statSignature && !truncatedByLimit) {
            if (segmentPendingCount === 0) {
                cache.set(cacheKey, statSignature);
            } else {
                cache.delete(cacheKey);
            }
        }
    }

    return pending;
}

/**
 * @summary Removes fully-reconciled, non-active WAL segments beyond `retentionLimit`.
 *
 * Excludes `activeSegmentKey`, evaluates each remaining segment against `isRecordReconciled`,
 * removes the records and marker files for segments beyond `retentionLimit` (oldest first), and
 * evicts reconciled-segment cache entries before invoking optional `onSegmentsRemoved`.
 *
 * @param {Object} [options]
 * @param {String} options.dir Directory for WAL segment files.
 * @param {Number} options.retentionLimit Maximum reconciled non-active segments to retain.
 * @param {String} [options.activeSegmentKey] Segment key currently being written; always retained.
 * @param {Object} spec Store-specific configuration for segment lookup, reconciliation, and eviction.
 * @param {RegExp[]} spec.segmentPatterns Filename regexes passed to {@link listSegmentKeysByPatterns}.
 * @param {Function} spec.getRecordsFileName Maps `segmentKey` to the records file name.
 * @param {Function} spec.getMarkerFileNames Maps `segmentKey` to an array of marker file names.
 * @param {Function} spec.isRecordReconciled Predicate `(record, markerSets) => Boolean`.
 * @param {Map<String,String>} [spec.cache] Reconciled-segment cache to evict removed segments from.
 * @param {String|String[]} [spec.cacheScopes] Stream scopes to evict from `spec.cache`.
 * @param {Boolean} [spec.skipUnreadable=false] When `true`, unreadable segments are skipped instead of throwing.
 * @param {Function} [spec.onSegmentsRemoved] Called with the removed segment keys when `removed.length > 0`.
 * @returns {Promise<Number>} Count of removed segments.
 */
export async function pruneReconciledWalSegmentsBase({dir, retentionLimit, activeSegmentKey} = {}, spec = {}) {
    if (!dir || !Number.isFinite(retentionLimit) || retentionLimit <= 0) return 0;

    const {cache, cacheScopes, getMarkerFileNames, getRecordsFileName, isRecordReconciled, onSegmentsRemoved, segmentPatterns, skipUnreadable} = spec;

    const segmentKeys = (await listSegmentKeysByPatterns(dir, segmentPatterns)).filter(key => key !== activeSegmentKey);

    if (segmentKeys.length <= retentionLimit) return 0;

    const reconciled = [];

    for (const segmentKey of segmentKeys) {
        let records, markerSets;

        try {
            records    = await readJsonlEntries(path.join(dir, getRecordsFileName(segmentKey)));
            markerSets = await Promise.all(
                getMarkerFileNames(segmentKey).map(fileName => readWalMarkedIdsFromFile(path.join(dir, fileName)))
            );
        } catch (error) {
            if (skipUnreadable) continue;
            throw error;
        }

        if (records.every(record => isRecordReconciled(record, markerSets))) {
            reconciled.push(segmentKey);
        }
    }

    // listSegmentKeysByPatterns returns newest-first; everything beyond the bound is oldest.
    const toRemove = reconciled.slice(retentionLimit);

    await Promise.all(toRemove.flatMap(segmentKey =>
        [getRecordsFileName(segmentKey), ...getMarkerFileNames(segmentKey)]
            .map(fileName => fs.rm(path.join(dir, fileName), {force: true}))
    ));

    if (toRemove.length > 0) {
        deleteReconciledWalCacheEntries(cache, dir, toRemove, cacheScopes);
        onSegmentsRemoved?.(toRemove);
    }

    return toRemove.length;
}
