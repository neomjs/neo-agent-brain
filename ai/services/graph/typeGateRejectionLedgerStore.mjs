import {createJsonlLedgerStore, incrementLedgerCount, queryJsonlRecords} from '../shared/jsonlLedgerStore.mjs';

/**
 * @module ai/services/graph/typeGateRejectionLedgerStore
 * @summary Durable append-only ledger for computed-Golden-Path candidate-admission rejections.
 * One physical stream carries stage-discriminated actionability and Discussion-liveness rows while
 * stage-aware read/fold/query defaults preserve the existing actionability-only view.
 * It is distinct from the routing-contradiction guard
 * the `routeAttributionLedgerStore` records: the guard filters candidates that CONTRADICT the current focus,
 * these admission gates reject candidates before scoring. Keeping the two as sibling ledgers (one
 * runtime dir + shared low-level append/read I/O, distinct filenames + record shapes) lets the downstream
 * disposition query either gate without cross-contamination. This store specializes pruning because its one
 * physical file carries two independently retained stage views.
 *
 * The producer (the emit at the gate's real filter point) lives in `GoldenPathSynthesizer`; this module owns
 * the filename + record `stage` + the queryable fold (`summarize`/`query`) the disposition reads. Low-level
 * JSONL I/O delegates to the shared `jsonlLedgerStore` primitives — no duplicated append or rewrite.
 */

/**
 * The JSONL leaf, a sibling of the route-attribution ledger inside the same runtime state dir.
 * @type {String}
 */
export const TYPE_GATE_REJECTION_FILENAME = 'type-gate-rejection.jsonl';

/**
 * The record `stage` discriminator — self-describes a type-gate rejection if it is ever read alongside
 * route-attribution records in a merged analysis.
 * @type {String}
 */
export const TYPE_GATE_REJECTION_STAGE = 'actionability-type-gate';

/**
 * @summary Exact stage discriminator for source-lifecycle/decaying-support rejections.
 * @type {String}
 */
export const DISCUSSION_LIVENESS_REJECTION_STAGE = 'discussion-liveness-gate';

const REJECTION_STAGES = new Set([
    TYPE_GATE_REJECTION_STAGE,
    DISCUSSION_LIVENESS_REJECTION_STAGE
]);

/**
 * @summary Accepts only the two producer-owned candidate-admission stage discriminators.
 * @param {String} stage
 * @returns {String|null}
 */
function normalizeRejectionStage(stage) {
    return REJECTION_STAGES.has(stage) ? stage : null;
}

/**
 * @summary Retains the newest `maxEvents` rows per producer-owned stage while preserving global
 * append order and discarding invalid-stage rows.
 * @param {Object[]} records Physical ledger rows in append order.
 * @param {Number} maxEvents Per-stage retention cap.
 * @returns {Object[]} Retained rows in append order.
 */
function selectPerStageRetained(records, maxEvents) {
    const counts   = new Map([...REJECTION_STAGES].map(stage => [stage, 0])),
          retained = [];

    for (let index = records.length - 1; index >= 0; index--) {
        const record = records[index],
              stage  = normalizeRejectionStage(record?.stage);

        if (stage && counts.get(stage) < maxEvents) {
            counts.set(stage, counts.get(stage) + 1);
            retained.push(record);
        }
    }

    retained.reverse();

    return retained;
}

// Preserve the legacy caller prefixes inherited when delegating through `routeAttributionLedgerStore`.
// Observability must not gate synthesis; stat/prune failures are swallowed so the next append retries.
const ledger = createJsonlLedgerStore({
    appendCaller  : 'appendRouteAttribution',
    filename      : TYPE_GATE_REJECTION_FILENAME,
    getPathCaller : 'getRouteAttributionLedgerFilePath',
    maxEventsLabel: 'the AiConfig leaf',
    pruneCaller   : 'pruneTypeGateRejectionLedger',
    selectRetained: selectPerStageRetained,
    stampAt       : true
});

/**
 * @summary Appends one candidate-admission rejection to the shared physical rejection stream, then applies the
 * configured retention cap independently to each producer-owned stage. A busy Discussion-liveness producer
 * therefore cannot evict the actionability evidence that powers the compatibility-default read. The same
 * `maxEvents` and `triggerBytes` AiConfig leaves remain authoritative; this store owns no defaults.
 * @param {Object} entry A rejection row with one of the two exact `stage` discriminators.
 * @param {Object} options
 * @param {String} options.dir The durable state directory.
 * @param {Number} [options.now] Epoch ms used to stamp `at` when absent.
 * @param {Number} [options.triggerBytes] Byte threshold that arms stage-aware pruning.
 * @param {Number} [options.maxEvents] Per-stage retention cap.
 * @returns {Promise<String>} The physical ledger file path written to.
 * @throws {TypeError} when the row has no producer-owned stage.
 */
export async function appendTypeGateRejection(entry, options = {}) {
    if (!entry || typeof entry !== 'object' || !normalizeRejectionStage(entry.stage)) {
        throw new TypeError('appendTypeGateRejection: entry.stage must be a producer-owned rejection stage');
    }

    return ledger.append(entry, options);
}

/**
 * @summary Bounds each producer-owned stage within the one physical rejection stream to its newest `maxEvents`
 * rows while preserving global append order among retained rows. Invalid-stage rows are discarded during an
 * atomic rewrite because no reader can treat them as candidate-admission evidence.
 * @param {Object} options
 * @param {String} options.dir The durable state directory.
 * @param {Number} options.maxEvents Per-stage retention cap from the existing AiConfig leaf.
 * @returns {Promise<{pruned: Number, retained: Number}>} Physical row counts after stage-aware pruning.
 */
export const pruneTypeGateRejectionLedger = ledger.prune;

/**
 * @summary Reads one exact rejection stage (oldest → newest) from the sibling ledger file. Delegates to
 * the shared shape-agnostic reader with the type-gate filename — same ENOENT-is-empty / corrupt-line-skipped /
 * unreadable-file-throws contract.
 * @param {Object} options
 * @param {String} options.dir The durable state directory (the shared route-attribution ledger dir).
 * @param {String} [options.stage=TYPE_GATE_REJECTION_STAGE] Exact stage view.
 * @returns {Promise<Object[]>} The parsed records in append order.
 */
export async function readTypeGateRejectionLedger({dir, stage = TYPE_GATE_REJECTION_STAGE} = {}) {
    const normalizedStage = normalizeRejectionStage(stage);
    if (!normalizedStage) return [];

    return (await ledger.read({dir})).filter(record => record?.stage === normalizedStage);
}

/**
 * @summary Folds one stage of a mixed candidate-admission stream into its queryable evidence surface:
 * totals, how often each exclusion label rejected a candidate, and how often each node was rejected. Pure — no
 * I/O; the caller reads the ledger then summarizes. This is the type-gate analog of
 * `summarizeRouteAttributionLedger` (which folds the guard-filter stream's arming reasons + blocked nodes).
 * @param {Object[]} [records=[]] Mixed-stage rejection records.
 * @param {Object} [options]
 * @param {String} [options.stage=TYPE_GATE_REJECTION_STAGE] Exact stage view.
 * @returns {Object} `{total, byRejectionBucket, byRejectionLabel, rejectedNodeCounts, lastEventAt}`.
 */
export function summarizeTypeGateRejectionLedger(records = [], {stage = TYPE_GATE_REJECTION_STAGE} = {}) {
    const normalizedStage = normalizeRejectionStage(stage),
          rows            = normalizedStage && Array.isArray(records)
              ? records.filter(record => record?.stage === normalizedStage)
              : [];

    const byRejectionBucket  = {},
          rejectedNodeCounts = {};

    let lastEventAt = null;

    for (const record of rows) {
        if (!record || typeof record !== 'object') continue;

        for (const label of Array.isArray(record.rejectionBucket) ? record.rejectionBucket : []) {
            incrementLedgerCount(byRejectionBucket, label);
        }

        incrementLedgerCount(rejectedNodeCounts, record.nodeId);

        if (Number.isFinite(record.at) && (lastEventAt === null || record.at > lastEventAt)) {
            lastEventAt = record.at;
        }
    }

    return {
        total           : rows.length,
        byRejectionBucket,
        byRejectionLabel: normalizedStage === TYPE_GATE_REJECTION_STAGE ? {...byRejectionBucket} : {},
        rejectedNodeCounts,
        lastEventAt
    };
}

/**
 * @summary Filters a type-gate rejection stream into a queryable view — the "what was rejected" surface that
 * complements the summarized counts. Pure: restrict by one exact stage plus an optional inclusive time window, rejection buckets, and
 * node ids; returns newest-first (by `at`), capped at `limit`. A non-object record, or one outside a requested
 * time window, is dropped; an untimed record is excluded when a time bound is requested. A record matches a
 * `rejectionLabels` filter when its `rejectionBucket` array intersects the requested set.
 * @param {Object[]} [records=[]] The type-gate rejection records (as read from the ledger).
 * @param {Object} [options]
 * @param {Number} [options.sinceMs] Lower bound (inclusive) on `at`.
 * @param {Number} [options.untilMs] Upper bound (inclusive) on `at`.
 * @param {String[]} [options.rejectionLabels] Restrict to records whose `rejectionBucket` intersects these.
 * @param {String[]} [options.rejectionBuckets] Generic alias for liveness or actionability buckets.
 * @param {String[]} [options.nodeIds] Restrict to these rejected node ids.
 * @param {String} [options.stage=TYPE_GATE_REJECTION_STAGE] Exact stage view.
 * @param {Number} [options.limit] Max records returned (newest-first); omitted → all matches.
 * @returns {Object[]} The matching records, newest-first.
 */
export function queryTypeGateRejectionLedger(records = [], options = {}) {
    const {sinceMs, untilMs, rejectionLabels, rejectionBuckets, nodeIds, limit, stage = TYPE_GATE_REJECTION_STAGE} = options,
          normalizedStage = normalizeRejectionStage(stage);

    if (!normalizedStage) return [];

    return queryJsonlRecords(records, {
        arrayIntersects: {rejectionBucket: Array.isArray(rejectionBuckets) ? rejectionBuckets : rejectionLabels},
        fieldIn        : {nodeId: nodeIds, stage: [normalizedStage]},
        limit,
        sinceMs,
        untilMs
    });
}
