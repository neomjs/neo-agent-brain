import fs                                      from 'fs/promises';
import path                                    from 'path';
import {normalizeMailboxIdentityForComparison} from './mailboxReadStateClassifier.mjs';
import * as walSegmentStore                    from './walSegmentStore.mjs';

/**
 * @summary Durable JSONL write-ahead store for accepted A2A mailbox messages.
 *
 * `MailboxService.addMessage` appends the canonical message intent here after all deliberate
 * pre-ack validation has passed and before derived graph projection starts. A graph write, wake
 * pump, or later vector/search failure can leave the record pending, but cannot erase the accepted
 * `MESSAGE:*` id.
 *
 * Message WAL records intentionally live under the existing memory WAL root for this acceptance
 * boundary. That keeps local/test/cloud volume reachability aligned with the proven memory WAL
 * substrate until the dedicated message drain topology promotes its own host-mode config.
 *
 * @module ai/services/memory-core/helpers/messageWalStore
 */

const MESSAGE_WAL_SEGMENT_RE      = /^message-wal-(\d{4}-\d{2}-\d{2})\.jsonl$/,
      MESSAGE_WAL_GRAPH_MARKER_RE = /^message-wal-(\d{4}-\d{2}-\d{2})\.graph\.jsonl$/,
      // Graph markers remain the durable projected-id index even when a payload segment is
      // temporarily missing or unreadable. Deriving the segment population from payload names alone
      // made those ids vanish as false-healthy before the unreadable-candidate boundary could
      // observe them.
      MESSAGE_WAL_SEGMENT_PATTERNS  = [MESSAGE_WAL_SEGMENT_RE, MESSAGE_WAL_GRAPH_MARKER_RE],
      projectionStatsCache          = new Map(),
      reconciledMessageSegmentCache = new Map(),
      isMessageId                   = id => typeof id === 'string' && id.startsWith('MESSAGE:'),
      isVersion1MessageRecord       = record => record.graphProjectionVersion === 1,
      MESSAGE_WAL_STORE             = {
          cache             : reconciledMessageSegmentCache,
          cacheScopes       : ['graph', 'embed'],
          getRecordsFileName: getMessageWalRecordsFileName,
          invalidIdMessage  : 'record.id must be a MESSAGE:* id',
          isValidId         : isMessageId,
          segmentPatterns   : MESSAGE_WAL_SEGMENT_PATTERNS
      };

/**
 * @summary Names the `messageWal` config leaves missing from a config slice, and derives UTC-day
 * segment keys (`getMessageWalSegmentKey`).
 *
 * Mirrors `memoryWal` stale-overlay diagnostics: local `config.mjs` files are materialized
 * template copies, so a deployment whose overlay predates the message WAL drain leaves would
 * otherwise fail later with a generic TypeError. Consumers call this before touching the leaves
 * and fail loud with the exact missing keys plus the config-migration remediation.
 */
export {getMissingWalLeaves as getMissingMessageWalLeaves, getWalSegmentKey as getMessageWalSegmentKey} from './walSegmentStore.mjs';

/**
 * @summary Normalizes the immutable sender/destination fact stored beside a graph marker.
 *
 * Recipient-cohort knowledge is deliberately not part of this value. Historical broadcasts can
 * have a trustworthy `sentBy` / `to: 'AGENT:*'` route while lacking the later send-time audience
 * snapshot, so route and cohort evidence must remain independently upgradeable.
 *
 * @param {*} value Candidate marker value.
 * @returns {{disposition: 'known', sentBy: String, to: String}|{disposition: 'legacy-unknown'}|null}
 * @private
 */
function normalizeMailboxRoutingMarker(value) {
    if (
        value?.disposition === 'known' &&
        typeof value.sentBy === 'string' && value.sentBy.length > 0 &&
        typeof value.to === 'string' && value.to.length > 0
    ) {
        return {disposition: 'known', sentBy: value.sentBy, to: value.to}
    }

    if (value?.disposition === 'legacy-unknown') {
        return {disposition: 'legacy-unknown'}
    }

    return null
}

/**
 * @summary Normalizes the immutable broadcast-cohort fact stored beside a graph marker.
 *
 * `known` means the accepted WAL carried a send-time audience snapshot, including the valid
 * zero-recipient case. `legacy-unknown` is an explicit compatibility disposition for historical
 * rows that predate that snapshot; it is deliberately distinct from known zero so read-path
 * integrity checks never manufacture recipients or repeatedly parse the same legacy WAL row.
 *
 * @param {*} value Candidate marker value.
 * @returns {{disposition: 'known', intendedRecipientCount: Number}|{disposition: 'legacy-unknown'}|null}
 * @private
 */
function normalizeBroadcastCohortMarker(value) {
    if (value?.disposition === 'known' && Number.isSafeInteger(value.intendedRecipientCount) && value.intendedRecipientCount >= 0) {
        return {disposition: 'known', intendedRecipientCount: value.intendedRecipientCount}
    }

    if (value?.disposition === 'legacy-unknown') {
        return {disposition: 'legacy-unknown'}
    }

    return null
}

/**
 * @summary Merges append-only projection-marker evidence without allowing later weaker facts to
 * downgrade known evidence.
 *
 * The first known fact is authoritative because the initial projection marker is written from the
 * accepted WAL record. A later unknown can never erase it. A later conflicting known fact is kept
 * out of the serving value and surfaced through the conflict set instead of silently winning by
 * file position.
 *
 * @param {Map<String,Object>} factsById Resolved monotonic facts.
 * @param {Set<String>} conflictIds Ids carrying conflicting known facts.
 * @param {String} id Message id.
 * @param {Object|null} incoming Normalized incoming fact.
 * @param {Function} equalKnown Compares two known facts.
 * @returns {void}
 * @private
 */
function mergeProjectionMarkerFact(factsById, conflictIds, id, incoming, equalKnown) {
    if (!incoming) return;

    const current = factsById.get(id);

    if (!current || (current.disposition === 'legacy-unknown' && incoming.disposition === 'known')) {
        factsById.set(id, incoming);
        return
    }

    if (current.disposition === 'known' && incoming.disposition === 'known' && !equalKnown(current, incoming)) {
        conflictIds.add(id);
    }
}

/**
 * @summary Builds the message WAL records file name for a segment key.
 * @param {String} segmentKey `YYYY-MM-DD` day key.
 * @returns {String} JSONL records file name.
 */
export function getMessageWalRecordsFileName(segmentKey) {
    return `message-wal-${segmentKey}.jsonl`;
}

/**
 * @summary Builds the graph-projection markers file name for a message WAL segment key.
 * @param {String} segmentKey `YYYY-MM-DD` day key.
 * @returns {String} JSONL graph-projection markers file name.
 */
export function getMessageWalGraphMarkersFileName(segmentKey) {
    return `message-wal-${segmentKey}.graph.jsonl`;
}

/**
 * @summary Builds the embed markers file name for a message WAL segment key.
 * @param {String} segmentKey `YYYY-MM-DD` day key.
 * @returns {String} JSONL embed markers file name.
 */
export function getMessageWalEmbedMarkersFileName(segmentKey) {
    return `message-wal-${segmentKey}.embedded.jsonl`;
}

/**
 * @summary Appends one accepted A2A message intent to its UTC-day WAL segment, optionally pruning
 * reconciled non-active segments beyond `retentionLimit`.
 * @param {Object} record
 * @param {String} record.id Stable `MESSAGE:*` id.
 * @param {Number} record.timestamp Epoch-ms write time.
 * @param {Object} options
 * @param {String} options.dir Message WAL directory.
 * @param {String} options.planeId Resolved server plane identity; stamped after caller fields.
 * @param {Date|Number} [options.now] Clock source for the segment key.
 * @param {Object} [options.lockOptions] Forwarded to {@link withAppendLock}.
 * @param {Number} [options.retentionLimit] Maximum reconciled non-active segments to retain
 *   (`aiConfig.memoryWal.retentionLimit`, shared across both WAL families); scheduled detached via
 *   `.catch(() => {})` off the awaited append return path when positive.
 * @returns {Promise<{filePath: String, segmentKey: String}>}
 */
export async function appendWalMessage(record, options = {}) {
    const result = await walSegmentStore.appendWalSegmentRecord('appendWalMessage', record, options, MESSAGE_WAL_STORE);

    if (Number.isFinite(options.retentionLimit) && options.retentionLimit > 0) {
        pruneReconciledMessageWalSegments({
            dir             : options.dir,
            retentionLimit  : options.retentionLimit,
            activeSegmentKey: result.segmentKey
        }).catch(() => {});
    }

    return result;
}

/**
 * @summary Appends a graph-projection success marker for one accepted message WAL record.
 *
 * The accepted message JSONL remains the authority. This marker records only that the derived
 * Native Edge Graph projection completed, so drain hosts can retry crash/pending rows
 * idempotently without reprocessing already-converged messages.
 *
 * @param {Object} marker
 * @param {String} marker.id Stable `MESSAGE:*` id.
 * @param {String} marker.segmentKey WAL segment key containing the accepted record.
 * @param {Number} [marker.projectedAt] Epoch-ms projection completion time.
 * @param {Object} [marker.mailboxRouting] Immutable canonical sender/destination fact.
 * @param {Object} [marker.broadcastCohort] Immutable intended-cohort fact for broadcasts.
 * @param {Object} options
 * @param {String} options.dir Message WAL directory.
 * @returns {Promise<String>} Written markers file path.
 */
export function appendMessageWalGraphProjectionMarker({id, segmentKey, projectedAt, mailboxRouting, broadcastCohort}, {dir} = {}) {
    return walSegmentStore.appendWalMarkerEntry('appendMessageWalGraphProjectionMarker', {dir, id, segmentKey}, {
        ...MESSAGE_WAL_STORE,
        cacheScopes: 'graph',
        getFileName: getMessageWalGraphMarkersFileName,
        buildMarker: () => {
            const normalizedMailboxRouting  = mailboxRouting === undefined ? undefined : normalizeMailboxRoutingMarker(mailboxRouting),
                  normalizedBroadcastCohort = broadcastCohort === undefined ? undefined : normalizeBroadcastCohortMarker(broadcastCohort);

            if (mailboxRouting !== undefined && !normalizedMailboxRouting) {
                throw new TypeError('appendMessageWalGraphProjectionMarker: mailboxRouting must be known with sentBy/to or legacy-unknown');
            }
            if (broadcastCohort !== undefined && !normalizedBroadcastCohort) {
                throw new TypeError('appendMessageWalGraphProjectionMarker: broadcastCohort must be known with a non-negative integer count or legacy-unknown');
            }

            return {
                id,
                projectedAt: projectedAt ?? Date.now(),
                ...(normalizedMailboxRouting ? {mailboxRouting: normalizedMailboxRouting} : {}),
                ...(normalizedBroadcastCohort ? {broadcastCohort: normalizedBroadcastCohort} : {})
            };
        }
    });
}

/**
 * @summary Appends an embed marker for one accepted message WAL record.
 *
 * Two writers share this file, as `add_memory`'s embed markers are shared with `purgeSession`: the
 * embed daemon's message drain marks a record embedded, and a sender's retraction marks it
 * `retracted` BEFORE deleting its vector. Either marker ends the record's pending state, so a
 * retracted record is never embedded from its WAL copy, and a retraction that lands while the drain
 * is mid-`add` is undone by the drain's purge-race compensation. Each marker is one short line,
 * well inside POSIX's atomic-append range.
 *
 * @param {Object} marker
 * @param {String} marker.id Stable `MESSAGE:*` id.
 * @param {String} marker.segmentKey WAL segment key containing the accepted record.
 * @param {Number} [marker.embeddedAt] Epoch-ms marker time.
 * @param {Boolean} [marker.retracted] `true` when a retraction, not an embed, writes the marker.
 * @param {Object} options
 * @param {String} options.dir Message WAL directory.
 * @returns {Promise<String>} Written markers file path.
 */
export function appendMessageWalEmbedMarker({id, segmentKey, embeddedAt, retracted}, {dir} = {}) {
    return walSegmentStore.appendWalMarkerEntry('appendMessageWalEmbedMarker', {dir, id, segmentKey}, {
        ...MESSAGE_WAL_STORE,
        cacheScopes: 'embed',
        getFileName: getMessageWalEmbedMarkersFileName,
        buildMarker: () => ({id, embeddedAt: embeddedAt ?? Date.now(), ...(retracted ? {retracted: true} : {})})
    });
}

/**
 * @summary Builds the metadata `admissionWhere` filters on, from one message's route.
 *
 * The WAL mapper and the graph backfill (`backfillMessageEmbeddings.mjs`) both call this, so the
 * two sources cannot disagree on what admission reads. Identities are stored canonical, so admission
 * compares one spelling. A broadcast with a known audience is `known`, counts it in `recipientCount`
 * and lists it in `recipients`; one without (older than the audience snapshot) is `legacy-unknown`.
 * An empty audience is counted but not listed, because Chroma rejects `[]`. The count is what admits
 * a known-zero broadcast to everyone, as `getMessage` does, since a `where` clause cannot test for a
 * missing key.
 *
 * @param {Object}   route
 * @param {String}   route.sentBy     Sender identity.
 * @param {String}   route.to         Destination identity, or `AGENT:*`.
 * @param {String[]} [route.audience] A broadcast's known recipients; absent when unknown.
 * @param {String}   [route.threadId] Thread id.
 * @param {Number}   route.sentAt     Send time, epoch ms.
 * @returns {Object}
 */
export function toMessageEmbedMetadata({sentBy, to, audience, threadId, sentAt}) {
    const broadcast = to === 'AGENT:*',
          metadata  = {
              from: normalizeMailboxIdentityForComparison(sentBy),
              to  : normalizeMailboxIdentityForComparison(to),
              kind: broadcast ? 'broadcast' : 'direct',
              sentAt
          };

    if (broadcast) {
        metadata.cohort = Array.isArray(audience) ? 'known' : 'legacy-unknown';

        if (Array.isArray(audience)) {
            metadata.recipientCount = audience.length;

            if (audience.length > 0) {
                metadata.recipients = audience.map(normalizeMailboxIdentityForComparison)
            }
        }
    }

    if (threadId) {
        metadata.threadId = threadId
    }

    return metadata
}

/**
 * @summary The text a message is embedded as: its subject and body.
 * @param {Object} properties A message's `subject` and `bodyText`.
 * @returns {String}
 */
export function toMessageEmbedDocument(properties) {
    return [properties.subject, properties.bodyText].filter(Boolean).join('\n\n')
}

/**
 * @summary Maps one accepted message WAL record to the embed drain's record shape.
 *
 * The route is the record's immutable send-time routing, not the graph's, and
 * {@link toMessageEmbedMetadata} turns it into what admission filters on.
 *
 * @param {Object} record Accepted message WAL record (`graphProjectionVersion: 1`).
 * @param {String} segmentKey WAL segment key containing the record.
 * @returns {{id: String, segmentKey: String, document: String, metadata: Object}}
 */
export function toMessageEmbedRecord(record, segmentKey) {
    const {message, routing} = record,
          {properties}       = message;

    return {
        id      : record.id,
        segmentKey,
        document: toMessageEmbedDocument(properties),
        metadata: toMessageEmbedMetadata({
            sentBy  : routing.sentBy,
            to      : routing.to,
            audience: routing.broadcastRecipients,
            threadId: properties.partOfThread,
            sentAt  : record.timestamp
        })
    }
}

/**
 * @summary Builds a cacheable signature for graph-projection marker files.
 * @param {String} dir Message WAL directory.
 * @param {String[]} segmentKeys Segment keys newest first.
 * @returns {Promise<Object[]>}
 * @private
 */
async function getGraphMarkerFileStats(dir, segmentKeys) {
    const stats = [];

    for (const segmentKey of segmentKeys) {
        const filePath = path.join(dir, getMessageWalGraphMarkersFileName(segmentKey));

        try {
            const stat = await fs.stat(filePath);
            stats.push({
                filePath,
                segmentKey,
                signature: `${segmentKey}:${stat.size}:${stat.mtimeMs}`
            });
        } catch (e) {
            if (e?.code === 'ENOENT') continue;
            throw e;
        }
    }

    return stats;
}

/**
 * @summary Builds change-sensitive signatures for accepted-message payload segments.
 *
 * Read-path repair uses these signatures only to bound retries for an unreadable indexed record.
 * File kind is included so replacing an accidental directory with the expected JSONL file wakes a
 * deferred candidate immediately, even if coarse filesystem timestamps happen to coincide.
 *
 * @param {String} dir Message WAL directory.
 * @param {String[]} segmentKeys Segment keys newest first.
 * @returns {Promise<Map<String,String>>}
 * @private
 */
async function getPayloadSignaturesBySegment(dir, segmentKeys) {
    const signatures = new Map();

    for (const segmentKey of segmentKeys) {
        const filePath = path.join(dir, getMessageWalRecordsFileName(segmentKey));

        try {
            const stat = await fs.stat(filePath);
            signatures.set(segmentKey, [
                stat.isFile() ? 'file' : 'non-file',
                stat.dev,
                stat.ino,
                stat.size,
                stat.mtimeMs
            ].join(':'));
        } catch (e) {
            signatures.set(segmentKey, `unavailable:${e?.code || 'unknown'}`);
        }
    }

    return signatures
}

/**
 * @summary Reads message WAL records from newest segment to oldest, skipping corrupt lines.
 * @param {Object} options
 * @param {String} options.dir Message WAL directory.
 * @returns {Promise<Object[]>}
 */
export async function readWalMessages({dir} = {}) {
    if (!dir) {
        throw new TypeError('readWalMessages: dir is required');
    }

    const records = [];

    for (const segmentKey of await walSegmentStore.listSegmentKeysByPatterns(dir, MESSAGE_WAL_SEGMENT_PATTERNS)) {
        records.push(...(await walSegmentStore.readJsonlEntries(path.join(dir, getMessageWalRecordsFileName(segmentKey))))
            .map(walSegmentStore.surfaceWalPlaneProvenance));
    }

    return records;
}

/**
 * @summary Reads the graph-projection marker index for accepted message WAL records.
 *
 * The marker index is deliberately smaller than the accepted-message WAL and is safe to consult
 * from read-path repair gates. It lets callers detect graph/WAL divergence or locate a targeted
 * message id without parsing every accepted message record on the common path.
 *
 * @param {Object} options
 * @param {String} options.dir Message WAL directory.
 * @returns {Promise<{projectedCount: Number, projectedIds: Set<String>, segmentById: Map<String,String>, mailboxRoutingById: Map<String,Object>, broadcastCohortById: Map<String,Object>, markerConflicts: Object, payloadSignatureBySegment: Map<String,String>}>}
 */
export async function getMessageWalGraphProjectionStats({dir} = {}) {
    if (!dir) {
        throw new TypeError('getMessageWalGraphProjectionStats: dir is required');
    }

    const segmentKeys               = await walSegmentStore.listSegmentKeysByPatterns(dir, MESSAGE_WAL_SEGMENT_PATTERNS),
          markerStats               = await getGraphMarkerFileStats(dir, segmentKeys),
          payloadSignatureBySegment = await getPayloadSignaturesBySegment(dir, segmentKeys),
          signature                 = [
              ...markerStats.map(item => item.signature),
              ...[...payloadSignatureBySegment].map(([segmentKey, value]) => `payload:${segmentKey}:${value}`)
          ].join('|'),
          cached                    = projectionStatsCache.get(dir);

    if (cached?.signature === signature) {
        return cached.stats;
    }

    const segmentById         = new Map(),
          mailboxRoutingById  = new Map(),
          broadcastCohortById = new Map(),
          markerConflicts     = {
              mailboxRoutingIds : new Set(),
              broadcastCohortIds: new Set()
          };

    for (const {filePath, segmentKey} of markerStats) {
        for (const entry of await walSegmentStore.readJsonlEntries(filePath)) {
            const id = entry?.id;

            if (!isMessageId(id)) continue;

            if (!segmentById.has(id)) {
                segmentById.set(id, segmentKey);
            }

            mergeProjectionMarkerFact(
                mailboxRoutingById,
                markerConflicts.mailboxRoutingIds,
                id,
                normalizeMailboxRoutingMarker(entry?.mailboxRouting),
                (current, incoming) => current.sentBy === incoming.sentBy && current.to === incoming.to
            );
            mergeProjectionMarkerFact(
                broadcastCohortById,
                markerConflicts.broadcastCohortIds,
                id,
                normalizeBroadcastCohortMarker(entry?.broadcastCohort),
                (current, incoming) => current.intendedRecipientCount === incoming.intendedRecipientCount
            );
        }
    }

    const stats = {
        projectedCount: segmentById.size,
        projectedIds  : new Set(segmentById.keys()),
        segmentById,
        mailboxRoutingById,
        broadcastCohortById,
        markerConflicts,
        payloadSignatureBySegment
    };

    projectionStatsCache.set(dir, {signature, stats});

    return stats;
}

/**
 * @summary Reads accepted message WAL records for specific ids only.
 *
 * Targeted read-path repair uses graph-projection markers as the id -> segment index, then opens
 * only the segment(s) containing the requested ids. This avoids pulling the full deployment-age
 * WAL when `getMessage` needs to rebuild one damaged MESSAGE projection.
 *
 * @param {Object} options
 * @param {String} options.dir Message WAL directory.
 * @param {String[]} options.ids Message ids to read.
 * @param {Number} [options.limit] Maximum matching records to return.
 * @returns {Promise<Object[]>}
 */
export async function readWalMessagesByIds({dir, ids, limit} = {}) {
    if (!dir) {
        throw new TypeError('readWalMessagesByIds: dir is required');
    }

    if (!Array.isArray(ids) || ids.length === 0) return [];

    const idFilter      = new Set(ids.filter(isMessageId)),
          bounded       = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : Infinity,
          records       = [],
          {segmentById} = await getMessageWalGraphProjectionStats({dir}),
          idsBySegment  = new Map();

    for (const id of idFilter) {
        const segmentKey = segmentById.get(id);

        if (!segmentKey) continue;
        if (!idsBySegment.has(segmentKey)) {
            idsBySegment.set(segmentKey, new Set());
        }
        idsBySegment.get(segmentKey).add(id);
    }

    for (const [segmentKey, segmentIds] of idsBySegment) {
        if (records.length >= bounded) break;

        const segmentRecords = (await walSegmentStore.readJsonlEntries(path.join(dir, getMessageWalRecordsFileName(segmentKey))))
            .map(walSegmentStore.surfaceWalPlaneProvenance);

        for (const record of segmentRecords) {
            if (records.length >= bounded) break;
            if (record?.graphProjectionVersion !== 1) continue;
            if (segmentIds.has(record.id)) {
                records.push(record);
            }
        }
    }

    return records;
}

const MESSAGE_GRAPH_PENDING_SPEC = {
    ...MESSAGE_WAL_STORE,
    cacheScope        : 'graph',
    getMarkersFileName: getMessageWalGraphMarkersFileName,
    isPendingRecord   : isVersion1MessageRecord
};

const MESSAGE_EMBED_PENDING_SPEC = {
    ...MESSAGE_GRAPH_PENDING_SPEC,
    cacheScope        : 'embed',
    getMarkersFileName: getMessageWalEmbedMarkersFileName,
    mapRecord         : toMessageEmbedRecord
};

/**
 * @summary Reads accepted message WAL records whose graph-projection marker is still absent.
 *
 * Segments confirmed to have `0` pending records for `(dir, segmentKey)` are cached by their
 * payload + marker file stat signature so steady-state 250 ms drain polls skip re-reading and
 * `JSON.parse`-ing historical JSONL files unless a file changes on disk.
 *
 * @param {Object} options
 * @param {String} options.dir Message WAL directory.
 * @param {String[]} [options.ids] Optional targeted record ids.
 * @param {Number} [options.limit] Maximum pending records to return.
 * @returns {Promise<Object[]>} Pending records newest segment first.
 */
export function readPendingMessageWalRecords(options) {
    return walSegmentStore.readPendingWalSegmentRecords(options, MESSAGE_GRAPH_PENDING_SPEC);
}

/**
 * @summary Reads accepted message WAL records that carry no embed marker yet, in the embed drain's
 * record shape.
 *
 * Each record comes back through {@link toMessageEmbedRecord}, so `drainWalOnce` embeds it without
 * knowing it is a message. Embedding is independent of graph projection: a record waits here until
 * the drain marks it embedded or a retraction marks it retracted, whatever its projection state.
 * Segments with `0` pending records are cached by their payload + embed-marker stat signature, as
 * {@link readPendingMessageWalRecords} caches graph-reconciled ones, so a poll over the retained
 * segments re-parses only the files that changed.
 *
 * @param {Object} options
 * @param {String} options.dir Message WAL directory.
 * @param {String[]} [options.ids] Optional targeted record ids.
 * @param {Number} [options.limit] Maximum pending records to return.
 * @returns {Promise<Object[]>} Pending drain records, newest segment first.
 */
export function readPendingMessageWalEmbedRecords(options) {
    return walSegmentStore.readPendingWalSegmentRecords(options, MESSAGE_EMBED_PENDING_SPEC);
}

/**
 * @summary Removes fully-reconciled, non-active message WAL segments beyond a retention bound.
 *
 * Mirrors `pruneReconciledWalSegments` in `memoryWalStore.mjs`: `appendWalMessage` schedules this
 * detached (`.catch(() => {})`) off the awaited `add_message` return path (`aiConfig.memoryWal.retentionLimit`,
 * shared across both WAL families) so writes never wait on historical segment reads. Mailbox views read
 * the graph (not WAL segment files) and only boot-time `ensureBroadcastCohortStamps` (`readMessageWalCandidateRecords`)
 * scans historical segments. A segment is reconciled only when every record is both projected and
 * embedded (or retracted), so the active segment and any segment holding an unprojected or unembedded
 * record are kept — the embed drain never loses a record to pruning, as the memory WAL's drain does not.
 *
 * @param {Object} options
 * @param {String} options.dir Message WAL directory.
 * @param {Number} options.retentionLimit Maximum reconciled segments to retain; older ones are removed.
 *   Non-positive / non-finite values disable pruning (no-op).
 * @param {String} [options.activeSegmentKey] Segment key currently being written; always retained.
 * @returns {Promise<Number>} Count of removed segments.
 */
export function pruneReconciledMessageWalSegments(options = {}) {
    return walSegmentStore.pruneReconciledWalSegmentsBase(options, {
        ...MESSAGE_WAL_STORE,
        getMarkerFileNames: segmentKey => [getMessageWalGraphMarkersFileName(segmentKey), getMessageWalEmbedMarkersFileName(segmentKey)],
        isRecordReconciled: (record, [projected, embedded]) =>
            Boolean(record?.id) &&
            (record.graphProjectionVersion !== 1 || (projected.has(record.id) && embedded.has(record.id))),
        onSegmentsRemoved: () => projectionStatsCache.delete(options.dir),
        skipUnreadable   : true
    });
}
