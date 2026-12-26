import path                 from 'path';
import * as walSegmentStore from './walSegmentStore.mjs';

/**
 * @summary Durable JSONL write-ahead store for `add_memory` payloads.
 *
 * The per-turn save (AGENTS.md §critical_gates Gate 5) must never fail or stall on the model-dependent
 * Chroma embed. `MemoryService.addMemory` therefore appends the FULL turn payload here — a local,
 * append-only filesystem write, the most reliable write available — BEFORE returning, and the embed
 * happens asynchronously afterwards (Phase 1: a transitional fire-and-forget in-process; Phase 2:
 * the orchestrator-managed `ai/daemons/embed/` drain daemon). A crash, embed failure, or stalled
 * embedding model never loses the payload: it stays pending in the WAL until an embed pass succeeds.
 *
 * ## File layout (two files per UTC-day segment, one writer at a time)
 *
 * - `wal-YYYY-MM-DD.jsonl`          — memory records; written by the MCP-server process(es).
 * - `wal-YYYY-MM-DD.embedded.jsonl` — embed markers; written only by the embedder of the era
 *                                     (Phase 1: the server's deferred embed; Phase 2: the daemon).
 *
 * Records and markers are deliberately split into separate files instead of one shared append
 * stream: POSIX `O_APPEND` atomicity is only dependable for small writes, and memory records
 * (multi-KB `thought` payloads) appended concurrently with tiny markers from a second process could
 * interleave. For a per-clone dir, one writer per file removes the interleave class by construction;
 * for a SHARED dir (multiple harness clones draining through one embedder),
 * {@link module:ai/services/memory-core/helpers/walAppendLock} serializes the record writers across
 * processes to preserve the same no-interleave guarantee — best-effort, never blocking the never-fail
 * `add_memory` turn-save.
 * A record is "pending" when its id has no marker; a segment is "reconciled" when no record in it
 * is pending. Reads tolerate corrupt lines (skip, never throw) — sibling discipline to
 * {@link module:ai/services/memory-core/helpers/remRunStateStore}.
 *
 * @module ai/services/memory-core/helpers/memoryWalStore
 */

const SEGMENT_RE                = /^wal-(\d{4}-\d{2}-\d{2})\.jsonl$/,
      reconciledWalSegmentCache = new Map(),
      MEMORY_WAL_STORE          = {
          cache             : reconciledWalSegmentCache,
          cacheScopes       : ['embed', 'graph'],
          getRecordsFileName: getWalRecordsFileName,
          segmentPatterns   : [SEGMENT_RE]
      };

/**
 * @summary Names the `memoryWal` config leaves missing from a config slice (`getMissingMemoryWalLeaves`)
 * and derives UTC-day segment keys (`getWalSegmentKey`).
 *
 * The stale-overlay guard: gitignored `config.mjs` files are MATERIALIZED copies of
 * `config.template.mjs` (reconciled via `ai/scripts/setup/initServerConfigs.mjs
 * --migrate-config`), so a deployment whose overlay predates the `memoryWal` block — or this
 * block's daemon leaves — resolves them as `undefined` at runtime. Consumers
 * (`MemoryService.addMemory`, `ai/daemons/embed/daemon.mjs`) call this BEFORE touching the
 * leaves and fail loud with the remediation, naming exactly what is missing. Deliberately no
 * hidden fallbacks: fabricating a default `dir` here would silently split the WAL across two
 * directories — the config provider owns defaults, via the template.
 *
 * Pure function over a plain slice — unit-testable without reading or mutating the shared
 * AiConfig singleton (the B4 shared-singleton write ban).
 *
 * Date-keyed segments rotate naturally without any cross-process coordination, and their names
 * sort lexicographically === chronologically, which `readPendingWalRecords` relies on.
 */
export {getMissingWalLeaves as getMissingMemoryWalLeaves, getWalSegmentKey} from './walSegmentStore.mjs';

/**
 * @summary Classifies the observable embed-drain backlog using the shared stall threshold.
 *
 * This is the single state definition consumed by both the orchestrator watchdog and the Memory
 * Core health envelope. Keeping the threshold comparison here prevents a green MCP healthcheck and
 * a failed watchdog from describing the same backlog differently. A read failure is explicit
 * `unobservable`, never a reassuring `caught-up`; a non-empty backlog only becomes `stalled` after
 * its oldest measurable record strictly exceeds the configured threshold.
 *
 * @param {Object} options
 * @param {Boolean} options.observable Whether the WAL backlog was measured successfully.
 * @param {Number|null} options.pendingDrainDepth Count of records awaiting an embed marker.
 * @param {Number|null} options.oldestPendingAgeMs Age of the oldest pending record.
 * @param {Number} options.stallThresholdMs Configured stall threshold; `<= 0` disables stall classification.
 * @returns {'caught-up'|'pending'|'stalled'|'unobservable'}
 */
export function classifyMemoryWalDrain({
    observable,
    pendingDrainDepth,
    oldestPendingAgeMs,
    stallThresholdMs
} = {}) {
    if (observable !== true || !Number.isInteger(pendingDrainDepth) || pendingDrainDepth < 0) {
        return 'unobservable'
    }

    if (pendingDrainDepth === 0) {
        return 'caught-up'
    }

    if (
        Number.isFinite(stallThresholdMs) && stallThresholdMs > 0 &&
        Number.isFinite(oldestPendingAgeMs) && oldestPendingAgeMs > stallThresholdMs
    ) {
        return 'stalled'
    }

    return 'pending'
}

/**
 * @summary Finds the oldest finite WAL record timestamp (epoch ms or ISO string), or `null` when none exist.
 * @param {Object[]} records Pending WAL records.
 * @returns {Number|null}
 */
export function findOldestWalTimestampMs(records) {
    let oldest = null;

    for (const record of records || []) {
        const value = record?.timestamp;
        const at    = typeof value === 'number'
            ? (Number.isFinite(value) ? value : null)
            : (Number.isFinite(Date.parse(value ?? '')) ? Date.parse(value) : null);

        if (at !== null && (oldest === null || at < oldest)) {
            oldest = at
        }
    }

    return oldest
}

/**
 * @summary Computes the age in ms of the oldest pending WAL record, or `null` when none carry a valid timestamp.
 * @param {Object[]} records Pending WAL records.
 * @param {Number} [now=Date.now()] Current epoch milliseconds.
 * @returns {Number|null}
 */
export function computeOldestPendingAgeMs(records, now = Date.now()) {
    const oldest = findOldestWalTimestampMs(records);
    return oldest === null ? null : Math.max(0, now - oldest)
}

/**
 * @summary Builds the records file name for a segment key.
 * @param {String} segmentKey `YYYY-MM-DD` day key.
 * @returns {String} JSONL records file name.
 */
export function getWalRecordsFileName(segmentKey) {
    return `wal-${segmentKey}.jsonl`;
}

/**
 * @summary Builds the embed-markers file name for a segment key.
 * @param {String} segmentKey `YYYY-MM-DD` day key.
 * @returns {String} JSONL markers file name.
 */
export function getWalMarkersFileName(segmentKey) {
    return `wal-${segmentKey}.embedded.jsonl`;
}

/**
 * @summary Builds the graph-projection markers file name for a segment key.
 * @param {String} segmentKey `YYYY-MM-DD` day key.
 * @returns {String} JSONL graph-projection markers file name.
 */
export function getWalGraphMarkersFileName(segmentKey) {
    return `wal-${segmentKey}.graph.jsonl`;
}

/**
 * @summary Appends one memory record to its UTC-day WAL segment. The durable write `addMemory`
 * awaits BEFORE any model-dependent work — this returning is what makes the turn save crash-safe.
 *
 * @param {Object} record
 * @param {String} record.id        Memory UUID (= Chroma document id = graph node id).
 * @param {Number} record.timestamp Epoch-ms write time.
 * @param {Object} record.metadata  The FULL Chroma metadata payload (prompt/thought/response/...).
 * @param {String} record.document  The combined text the embedder will index.
 * @param {Object} options
 * @param {String} options.dir Directory for WAL segment files.
 * @param {String} options.planeId Resolved server plane identity; stamped after caller fields.
 * @param {Date|Number} [options.now] Clock source for the segment key (defaults to record.timestamp).
 * @param {Object} [options.lockOptions] Forwarded to {@link withAppendLock} (tuning + spec injection of
 *     fs/clock/liveness/sleep). Omit for the default per-append serialization.
 * @returns {Promise<{filePath: String, segmentKey: String}>}
 */
export function appendWalMemory(record, options) {
    return walSegmentStore.appendWalSegmentRecord('appendWalMemory', record, options, MEMORY_WAL_STORE);
}

/**
 * @summary Appends an embed-success marker for one record. A marked record is no longer pending;
 * its WAL copy only awaits segment pruning.
 *
 * @param {Object} marker
 * @param {String} marker.id         Memory UUID the embed succeeded for.
 * @param {String} marker.segmentKey Segment key the record was written under.
 * @param {Number} [marker.embeddedAt] Epoch-ms embed completion time.
 * @param {Object} options
 * @param {String} options.dir Directory for WAL segment files.
 * @returns {Promise<String>} Written markers file path.
 */
export function appendWalEmbedMarker({id, segmentKey, embeddedAt}, {dir} = {}) {
    return walSegmentStore.appendWalMarkerEntry('appendWalEmbedMarker', {dir, id, segmentKey}, {
        ...MEMORY_WAL_STORE,
        buildMarker: () => ({id, embeddedAt: embeddedAt ?? Date.now()}),
        getFileName: getWalMarkersFileName
    });
}

/**
 * @summary Appends a graph-projection success marker for one WAL record.
 *
 * Separate from the embed marker by design: Chroma reconciliation and graph projection are two
 * different derived states. A record may be embedded while graph projection is still pending, so
 * recency overlays and retention must not rely on the embed marker as graph evidence.
 *
 * @param {Object} marker
 * @param {String} marker.id          Memory UUID the graph projection succeeded for.
 * @param {String} marker.segmentKey  Segment key the record was written under.
 * @param {Number} [marker.projectedAt] Epoch-ms projection completion time.
 * @param {Object} options
 * @param {String} options.dir Directory for WAL segment files.
 * @returns {Promise<String>} Written markers file path.
 */
export function appendWalGraphProjectionMarker({id, segmentKey, projectedAt}, {dir} = {}) {
    return walSegmentStore.appendWalMarkerEntry('appendWalGraphProjectionMarker', {dir, id, segmentKey}, {
        ...MEMORY_WAL_STORE,
        buildMarker: () => ({id, projectedAt: projectedAt ?? Date.now()}),
        getFileName: getWalGraphMarkersFileName
    });
}

/**
 * @summary Reads the reconciliation-marked ids for ONE segment — a positive observation.
 *
 * Exists because "not in the pending set" is ambiguous: it is true both for a record that
 * reconciled AND for a record that is not in the WAL at all. Deriving a caller-visible
 * "your write is queryable" claim from that absence fails OPEN — an unobserved record would be
 * reported as reconciled. This answers the question positively instead, so the claim rests on a
 * marker that was actually read.
 *
 * Markers are per-segment (`appendWalEmbedMarker` / `appendWalGraphProjectionMarker` both carry the
 * record's `segmentKey`), so the lookup is segment-scoped by construction.
 *
 * @param {Object} options
 * @param {String} options.dir Directory for WAL segment files.
 * @param {String} options.segmentKey Segment whose marker stream is read.
 * @param {String} [options.markerType='embed'] Marker stream: `'embed'` or `'graph'`.
 * @returns {Promise<Set<String>>} Marked record ids; empty when the segment has no marker file.
 */
export async function readWalMarkedIds({dir, segmentKey, markerType = 'embed'} = {}) {
    if (!dir || !segmentKey) return new Set();

    const markerFileName = markerType === 'graph' ? getWalGraphMarkersFileName : getWalMarkersFileName;

    return walSegmentStore.readWalMarkedIdsFromFile(path.join(dir, markerFileName(segmentKey)));
}

/**
 * @summary Invalidates cached reconciled-segment signatures for one segment key across marker streams.
 * @param {String} dir Directory for WAL segment files.
 * @param {String} segmentKey UTC-day segment key.
 * @returns {void}
 */
export function deleteReconciledWalSegmentCacheEntries(dir, segmentKey) {
    walSegmentStore.deleteReconciledWalCacheEntries(reconciledWalSegmentCache, dir, segmentKey, MEMORY_WAL_STORE.cacheScopes);
}

/**
 * @summary Reads pending (appended but not yet embed-marked) WAL records, newest segment first.
 *
 * Serves two consumers: the embed drain (Phase 1 deferred embed / Phase 2 daemon) reading the
 * backlog, and `MemoryService`'s recency-hydration fallback reading specific ids whose content is
 * not yet in Chroma — the pending-overlay that keeps `query_recent_turns` content-complete while
 * the embed is deferred or failing.
 *
 * Segments confirmed to have `0` pending records for `(dir, markerType, segmentKey)` are cached
 * by their records + marker file stat signature so steady-state 250 ms drain polls skip re-reading
 * and `JSON.parse`-ing historical JSONL files unless a file changes on disk.
 *
 * Uses the same marker-file reader (`readWalMarkedIdsFromFile`) that `readWalMarkedIds` uses for
 * per-write disclosure, so "pending" here and "reconciled" there can never disagree about one record.
 *
 * @param {Object} options
 * @param {String} options.dir Directory for WAL segment files.
 * @param {String[]} [options.ids] When given, only records with these ids are returned.
 * @param {Number} [options.limit] Maximum records to return (applied after the ids filter).
 * @param {String} [options.markerType='embed'] Reconciliation marker stream: `'embed'` or `'graph'`;
 *   graph-marker reads only treat versioned graph-projection records as pending work.
 * @returns {Promise<Object[]>} Pending records (each carries its `segmentKey`), newest segment first.
 */
export function readPendingWalRecords({dir, ids, limit, markerType = 'embed'} = {}) {
    return walSegmentStore.readPendingWalSegmentRecords({dir, ids, limit}, {
        ...MEMORY_WAL_STORE,
        cacheScope        : markerType,
        getMarkersFileName: markerType === 'graph' ? getWalGraphMarkersFileName : getWalMarkersFileName,
        isPendingRecord   : markerType === 'graph' ? record => record.graphProjectionVersion === 1 : null
    });
}

/**
 * @summary Removes fully-reconciled, non-active WAL segments beyond a retention bound.
 *
 * Write-side retention (sibling discipline to `pruneRemRunStates`): callers schedule this detached
 * (`pruneReconciledWalSegments(...).catch(() => {})`) off the awaited `add_memory` return path so
 * appends never wait on historical segment reads. Segments with ANY pending record and the active
 * segment are never removed. Bound defaults to `aiConfig.memoryWal.retentionLimit` (shared with
 * `messageWalStore`).
 *
 * @param {Object} options
 * @param {String} options.dir Directory for WAL segment files.
 * @param {Number} options.retentionLimit Maximum reconciled segments to retain; older ones are removed.
 *   Non-positive / non-finite values disable pruning (no-op).
 * @param {String} [options.activeSegmentKey] Segment key currently being written; always retained.
 * @returns {Promise<Number>} Count of removed segments.
 */
export function pruneReconciledWalSegments(options) {
    return walSegmentStore.pruneReconciledWalSegmentsBase(options, {
        ...MEMORY_WAL_STORE,
        getMarkerFileNames: segmentKey => [getWalMarkersFileName(segmentKey), getWalGraphMarkersFileName(segmentKey)],
        isRecordReconciled: (record, [marked, graphMarked]) =>
            Boolean(record?.id) &&
            marked.has(record.id) &&
            (record.graphProjectionVersion !== 1 || graphMarked.has(record.id))
    });
}
