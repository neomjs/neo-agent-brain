import fs                                                      from 'fs';
import path                                                    from 'path';
import {randomUUID}                                            from 'node:crypto';
import { Memory_Config as aiConfig }                           from '../../services.mjs';
import Base                                                    from 'neo.mjs/src/core/Base.mjs';
import { Memory_StorageRouter as StorageRouter }               from '../../services.mjs';
import { Memory_TextEmbeddingService as TextEmbeddingService } from '../../services.mjs';
import { Memory_GraphService as GraphService }                 from '../../services.mjs';
import Json                                                    from 'neo.mjs/src/util/Json.mjs';
import logger                                                  from '../../mcp/server/memory-core/logger.mjs';
import {isEntityTenantVisible}                                 from '../memory-core/helpers/graphRlsVisibility.mjs';
import {buildGraphProvider, resolveGraphModelProvider}         from './providerDispatch.mjs';
import {formatGoldenPathCapturedAt}                            from './goldenPathTimestamp.mjs';
import {
    buildEmbeddingDimensionMismatchMessage,
    getEmbeddingModelName,
    getEmbeddingVectorLength
} from './embeddingDimension.mjs';
import {
    buildComputedRouteFromPass,
    buildFailureOutcome,
    evaluateDiscussionLiveness,
    findComputedFocusContradiction,
    getComputedIssueEmphasisMultiplier,
    getComputedRecommendationExclusionLabels,
    getRoutingConflictReasons            as getRouteConflictReasons,
    isActionableComputedRecommendation   as isActionableRouteRecommendation,
    readInternalAuthorLogins,
    renderComputedGoldenPathContradictionSection,
    renderComputedGoldenPathEmptySection,
    renderComputedGoldenPathFailureSection
} from './computedGoldenPathRouting.mjs';
import {
    CORPUS_PROJECTION_CONSUMER,
    createCorpusProjectionAdmissionFingerprint,
    evaluateCorpusProjectionAdmission
} from './corpusProjectionContract.mjs';
import {readCorpusProjectionReceipt} from './corpusProjectionReceiptStore.mjs';
import {
    appendRouteAttribution,
    validateRouteAttributionRetention
} from './routeAttributionLedgerStore.mjs';
import {
    appendTypeGateRejection,
    TYPE_GATE_REJECTION_STAGE,
    DISCUSSION_LIVENESS_REJECTION_STAGE
} from './typeGateRejectionLedgerStore.mjs';
import {
    renderActivePrCycleState as renderActivePrCycleStateSection,
    renderStrategicInterpretationDegradedReason
} from './activePrCycleSection.mjs';
import {
    getRecentSummaryDocuments      as resolveRecentSummaryDocuments,
    pruneStaleFrontierGuideEdges   as pruneFrontierGuideEdges,
    renderConsolidationGapsSection as renderConsolidationGaps
} from './frontierConsolidation.mjs';
import {
    STRUCTURAL_COLD_START_EPSILON,
    classifyFrontierEmptyCause,
    inheritParentStructuralWeight,
    rankByDeclaredIntent,
    renderDeclaredIntentFallback
} from './goldenPathPickupBridge.mjs';
import {
    buildCurrentFocusCandidates,
    buildSilentThreadCandidates            as buildIssueFocusSilentThreadCandidates,
    buildStaleAssignmentCandidates         as buildIssueFocusStaleAssignmentCandidates,
    buildWorkGraphStallFindings            as buildIssueFocusWorkGraphStallFindings,
    findLastQualifyingAssignmentActivity   as findIssueFocusLastQualifyingAssignmentActivity,
    getIssueStructuralWeight               as getIssueFocusStructuralWeight,
    getStaleAssignmentMaintainers          as getIssueFocusStaleAssignmentMaintainers,
    hasOpenIssueBlocker                    as hasIssueFocusOpenBlocker,
    renderCurrentFocusCandidatesSection,
    renderSilentThreadCandidatesSection    as renderIssueFocusSilentThreadCandidatesSection,
    renderStaleAssignmentCandidatesSection as renderIssueFocusStaleAssignmentCandidatesSection,
    renderWorkGraphStallFindingsSection    as renderIssueFocusWorkGraphStallFindingsSection
} from './issueFocusSections.mjs';
import {
    CLOUD_PLANE_HOST_EDGE_ABSENT_REASON,
    createFocusV1HostEdgeReader,
    createFocusV1ProjectionReader,
    renderFocusV1Section
} from './focusV1Section.mjs';
import {BUSINESS_FOCUS_NODE_ID, resolveBusinessFocus} from './businessFocusSection.mjs';

// Candidate admission widens complete prefixes, but an unhealthy proxy must never drive
// exponentially large ANN requests or SQLite placeholder lists. The collection count narrows the
// real ceiling when available; this hard ceiling is an operational failure boundary, not a ranking
// input. SQLite hydration is chunked independently so the ceiling stays below no variable limit.
const SEMANTIC_QUERY_INITIAL_WIDTH = 20;
const SEMANTIC_QUERY_MAX_WIDTH     = 4096;
const SQLITE_ID_CHUNK_SIZE         = 500;

/**
 * Scoring-algorithm + route-version token stamped into every `computed-route.v1` this pass emits.
 * Shared by the scored route and the early-exit unavailable route so both carry one identity.
 * @type {String}
 */
const ROUTE_ALGORITHM_VERSION = 'golden-path.tri-vector.v1';

/**
 * @summary Ordered capability-gap tag prefixes and their handoff section headings; the first entry
 * doubles as the fallback bucket for unlabeled or unparseable gap entries.
 * @type {ReadonlyArray<{tag: String, heading: String}>}
 */
const CAPABILITY_GAP_CATEGORIES = Object.freeze([
    {tag: '[TEST_GAP]',             heading: '🧪 Critical Test Constraints'},
    {tag: '[GUIDE_GAP]',            heading: '🗺️ Guide Disconnects'},
    {tag: '[EXAMPLE_GAP]',          heading: '💡 Example Disconnects'},
    {tag: '[ORPHAN_CONCEPT]',       heading: '⚠️ Orphaned Concepts'},
    {tag: '[CONCEPT_REVERIFY_DUE]', heading: 'Concept Reverification Queue'},
    {tag: '[KB_DEMAND_GAP]',        heading: 'Agent FAQ Demand Gaps'}
]);

/**
 * @summary Normalizes a Date or numeric epoch value into a finite epoch millisecond timestamp.
 * @param {Date|Number} now Synthesis-pass clock value.
 * @returns {Number|null}
 */
function toEpochMs(now) {
    const nowMs = now instanceof Date ? now.getTime() : now;
    return Number.isFinite(nowMs) ? nowMs : null
}

/**
 * @summary Fail-open ledger persistence shared by route-attribution and type-gate rejection seams.
 * @param {Object[]} records Prepared ledger records.
 * @param {Function} appendFn Store append function (`appendRouteAttribution` / `appendTypeGateRejection`).
 * @param {String} label Human-readable ledger name for non-fatal warning logs.
 * @param {Object} [ledger={}] Resolved ledger directory and retention parameters.
 * @returns {Promise<void>}
 */
async function appendLedgerRecords(records, appendFn, label, {dir, maxEvents, triggerBytes} = {}) {
    if (records.length === 0 || typeof dir !== 'string' || dir.length === 0) return;

    try {
        const retention = validateRouteAttributionRetention(maxEvents, triggerBytes);

        for (const record of records) {
            await appendFn(record, {dir, ...retention})
        }
    } catch (error) {
        logger.warn(`[GoldenPathSynthesizer] ${label} ledger write failed (non-fatal): ${error?.message || error}`)
    }
}

// The embedding-dimension helpers were extracted to ./embeddingDimension.mjs (the SRP decomposition). They are
// imported above for the internal dimension guard, and re-exported here so the public API stays stable.
export {buildEmbeddingDimensionMismatchMessage, getEmbeddingModelName, getEmbeddingVectorLength};

/**
 * @class Neo.ai.daemons.services.GoldenPathSynthesizer
 * @extends Neo.core.Base
 * @singleton
 */
class GoldenPathSynthesizer extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.daemons.services.GoldenPathSynthesizer'
         * @protected
         */
        className: 'Neo.ai.daemons.services.GoldenPathSynthesizer',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Resolves the D2 corpus-projection admission before Golden Path reads either live store.
     *
     * Disabled is the compatibility posture for deployments that have not elected the new writer.
     * Once enabled, missing/corrupt/stale/projecting/failed issues or discussions withhold the pass
     * and preserve the last-known-good handoff. Pull-only lag is deliberately irrelevant to this
     * consumer; the shared consumer×facet map owns that distinction.
     * @returns {Promise<Object>}
     */
    static async getCorpusProjectionAdmission() {
        const config = aiConfig.orchestrator.corpusProjection;

        if (!config.enabled) {
            return {
                admitted      : true,
                fallback      : 'current',
                reasonCode    : 'projection-gate-disabled',
                requiredFacets: ['issues', 'discussions'],
                staleFacets   : [],
                fingerprint   : 'projection-gate-disabled'
            }
        }

        let receipt = null;
        try {
            receipt = await readCorpusProjectionReceipt(config.receiptPath)
        } catch (error) {
            logger.warn(`[GoldenPathSynthesizer] Corpus projection receipt unavailable: ${error.message}`)
        }

        return {
            ...evaluateCorpusProjectionAdmission({
                consumer                : CORPUS_PROJECTION_CONSUMER.computedGoldenPath,
                receipt,
                expectedSourceRepository: config.sourceRepository,
                expectedSourceRef       : config.sourceRef
            }),
            fingerprint: createCorpusProjectionAdmissionFingerprint(receipt)
        }
    }

    /**
     * @summary Returns maintainer logins eligible for stale-assignment progress acknowledgements: the plane's
     * members, read from its AgentIdentity nodes. Assignee comments still qualify independently in
     * `findLastQualifyingAssignmentActivity`.
     *
     * @param {Object[]} nodes AgentIdentity node records.
     * @returns {String[]} Maintainer logins without leading `@`.
     */
    static getStaleAssignmentMaintainers(nodes) {
        return getIssueFocusStaleAssignmentMaintainers(nodes)
    }

    /**
     * @summary Delegates stale-assignment activity detection to the focused issue-focus helper module.
     * @param {Object} issue Parsed issue record.
     * @param {String[]} issue.assignees Current assignee logins.
     * @param {String} issue.createdAt Issue creation timestamp.
     * @param {String} issue.content Markdown body without frontmatter.
     * @param {String[]} [maintainers=[]] Maintainer logins whose progress comments qualify.
     * @returns {{createdAt: Date, author: String, reason: String}}
     */
    static findLastQualifyingAssignmentActivity(issue, maintainers = []) {
        return findIssueFocusLastQualifyingAssignmentActivity(issue, maintainers)
    }

    /**
     * @summary Delegates stale-assignment candidate building to the focused issue-focus helper module.
     * @param {Object} options
     * @param {String} options.issuesDir Local synced issue directory.
     * @param {Date} [options.now=new Date()] Current clock for deterministic tests.
     * @param {Number} [options.thresholdMs=aiConfig.goldenPathStaleAssignmentThresholdMs] Stale threshold.
     * @param {String[]} [options.maintainers] Maintainer logins; read from the plane's identity nodes when omitted.
     * @returns {Array<Object>} Stale candidates sorted by oldest qualifying activity first.
     */
    static buildStaleAssignmentCandidates(options = {}) {
        return buildIssueFocusStaleAssignmentCandidates({
            ...options,
            thresholdMs: options.thresholdMs ?? aiConfig.goldenPathStaleAssignmentThresholdMs
        })
    }

    /**
     * @summary Delegates stale-assignment rendering to the focused issue-focus helper module.
     * @param {Array<Object>} candidates Stale assignment candidates.
     * @param {Object} options
     * @param {Date} [options.capturedAt=new Date()] Capture timestamp.
     * @param {Number} [options.limit=aiConfig.goldenPathStaleAssignmentRenderLimit] Maximum candidates to render.
     * @returns {String}
     */
    static renderStaleAssignmentCandidatesSection(candidates, options = {}) {
        return renderIssueFocusStaleAssignmentCandidatesSection(candidates, {
            ...options,
            limit: options.limit ?? aiConfig.goldenPathStaleAssignmentRenderLimit
        })
    }

    /**
     * @summary Delegates Silent Threads structural weighting to the focused issue-focus helper module.
     * @param {String} issueId Canonical graph issue id (`issue-N`).
     * @param {Object} [graphService=GraphService] Memory GraphService singleton or test double.
     * @returns {Number}
     */
    static getIssueStructuralWeight(issueId, graphService = GraphService) {
        return getIssueFocusStructuralWeight(issueId, graphService)
    }

    /**
     * @summary Delegates blocker detection for issue-focus visibility sections.
     * @param {Object} options
     * @param {String} options.issueId Canonical graph issue id (`issue-N`).
     * @param {Object} options.issue Parsed issue frontmatter.
     * @param {Object} [options.graphService=GraphService] Memory GraphService singleton or test double.
     * @returns {Boolean}
     */
    static hasOpenIssueBlocker(options) {
        return hasIssueFocusOpenBlocker(options)
    }

    /**
     * @summary Delegates visibility-only Silent Threads candidate building to the issue-focus helper module.
     * @param {Object} options
     * @param {String} options.issuesDir Local synced issue directory.
     * @param {Date} [options.now=new Date()] Current clock for deterministic tests.
     * @param {Set<String>} [options.goldenIds=new Set()] Current Computed Golden Path issue ids.
     * @param {Number} [options.thresholdMs=aiConfig.goldenPathSilentThreadThresholdMs] Idle threshold.
     * @param {Number} [options.minScore=aiConfig.goldenPathSilentThreadMinScore] Minimum silence score.
     * @param {Object} [options.graphService=GraphService] Memory GraphService singleton or test double.
     * @returns {Array<Object>} Silent-thread candidates sorted by silence score.
     */
    static buildSilentThreadCandidates(options = {}) {
        return buildIssueFocusSilentThreadCandidates({
            ...options,
            getStructuralWeight: options.getStructuralWeight || this.getIssueStructuralWeight.bind(this),
            minScore           : options.minScore ?? aiConfig.goldenPathSilentThreadMinScore,
            thresholdMs        : options.thresholdMs ?? aiConfig.goldenPathSilentThreadThresholdMs
        })
    }

    /**
     * @summary Delegates Silent Threads rendering to the focused issue-focus helper module.
     * @param {Array<Object>} candidates Silent-thread candidates.
     * @param {Object} options
     * @param {Date} [options.capturedAt=new Date()] Capture timestamp.
     * @param {Number} [options.limit=aiConfig.goldenPathSilentThreadRenderLimit] Maximum candidates to render.
     * @returns {String}
     */
    static renderSilentThreadCandidatesSection(candidates, options = {}) {
        return renderIssueFocusSilentThreadCandidatesSection(candidates, {
            ...options,
            limit: options.limit ?? aiConfig.goldenPathSilentThreadRenderLimit
        })
    }

    /**
     * @summary Delegates deterministic work-graph stall finding construction to the issue-focus helper.
     * @param {Object} options See `issueFocusSections.buildWorkGraphStallFindings`.
     * @returns {Object[]} Work-graph stall finding payloads.
     */
    static buildWorkGraphStallFindings(options = {}) {
        return buildIssueFocusWorkGraphStallFindings(options)
    }

    /**
     * @summary Delegates visibility-only stall finding handoff rendering to the issue-focus helper.
     * @param {Object[]} findings Stall finding payloads.
     * @param {Object} options See `issueFocusSections.renderWorkGraphStallFindingsSection`.
     * @returns {String}
     */
    static renderWorkGraphStallFindingsSection(findings, options = {}) {
        return renderIssueFocusWorkGraphStallFindingsSection(findings, {
            ...options,
            limit        : options.limit ?? aiConfig.goldenPathStallFindingRenderLimit,
            renderEnabled: options.renderEnabled ?? aiConfig.goldenPathStallFindingRenderEnabled
        })
    }

    /**
     * @summary Delegates computed-recommendation actionability to `computedGoldenPathRouting.mjs`.
     * @param {Object} nodeData Parsed graph node payload.
     * @returns {Boolean}
     */
    static isActionableComputedRecommendation(nodeData) {
        return isActionableRouteRecommendation(nodeData)
    }

    /**
     * @summary Normalizes the configured route-render limit into the positive integer required by
     * adaptive candidate admission. Invalid and non-positive values fail safe to one candidate.
     * @param {*} value Resolved route-render limit.
     * @returns {Number}
     */
    static normalizeAdmissionTarget(value) {
        const numericValue = Number(value);

        return Number.isFinite(numericValue) && numericValue > 0
            ? Math.max(1, Math.floor(numericValue))
            : 1
    }

    /**
     * @summary Maps a routing-guard contradiction into route-attribution ledger records — one per blocked
     * computed candidate. `armingReasons` are ONLY the reasons that actually armed the guard (via the shared
     * getRoutingConflictReasons authority), so incidental co-reasons (fresh-updated / agent-os) are never
     * mis-attributed as causes; `candidateReasons` keeps the full diagnostic set separately. Pure (no I/O, no
     * config read): the caller persists the result. Reasons are unioned across the armed Current Focus
     * candidates (all blocked nodes in one contradiction share the live focus context). No exclusion-label
     * dimension: every guard-blocked node already passed the actionability type-gate, so its exclusion set is
     * empty by construction — that evidence belongs to the type-gate producer, not this guard-filter one.
     * @param {{blockedNodes: Array<Object>, focusCandidates: Array<Object>}|null} focusContradiction Result from `findComputedFocusContradiction`.
     * @param {Number} nowMs Epoch ms stamped onto each record.
     * @returns {Object[]} `[{blockedNodeId, armingReasons, candidateReasons, at}]` (empty when no contradiction).
     */
    static buildRouteAttributionRecords(focusContradiction, nowMs) {
        if (!focusContradiction) return [];

        const blockedNodes     = Array.isArray(focusContradiction.blockedNodes)    ? focusContradiction.blockedNodes    : [],
              focusCandidates  = Array.isArray(focusContradiction.focusCandidates) ? focusContradiction.focusCandidates : [],
              armingReasons    = [...new Set(focusCandidates.flatMap(candidate => getRouteConflictReasons(candidate)))],
              candidateReasons = [...new Set(focusCandidates.flatMap(candidate => Array.isArray(candidate.reasons) ? candidate.reasons : []))];

        return blockedNodes
            .filter(item => item?.node?.id)
            .map(item => ({
                armingReasons,
                blockedNodeId: item.node.id,
                candidateReasons,
                at           : nowMs
            }))
    }

    /**
     * @summary The route-attribution record-seam: persists which computed candidates the routing guard filtered,
     * under which arming reasons, per synthesis run. FAIL-OPEN — a ledger-write failure (bad config/dir, I/O
     * error) is swallowed-logged and never aborts synthesis (the ledger is observability, never a gate); a
     * missing/empty `dir` is a silent no-op. The ledger directory + retention are supplied by the caller (the
     * synthesis boundary reads the resolved AiConfig leaves at its use site), which keeps this method a testable
     * seam (a per-test temporary dir) with no config-SSOT read of its own; retention is validated here before it
     * reaches the pure store helper.
     * @param {{blockedNodes: Array<Object>, focusCandidates: Array<Object>}|null} focusContradiction Result from `findComputedFocusContradiction`.
     * @param {Date|Number} now The synthesis-pass clock (Date or epoch ms).
     * @param {Object} [ledger] The resolved ledger boundary (from the caller's AiConfig read).
     * @param {String} [ledger.dir] The runtime ledger directory; absent/empty → no-op.
     * @param {Number} [ledger.maxEvents] Retention cap (validated here).
     * @param {Number} [ledger.triggerBytes] Prune byte-trigger (validated here).
     * @returns {Promise<void>}
     */
    static async recordRouteAttribution(focusContradiction, now, ledger) {
        const records = this.buildRouteAttributionRecords(focusContradiction, toEpochMs(now));
        await appendLedgerRecords(records, appendRouteAttribution, 'route-attribution', ledger)
    }

    /**
     * @summary Pure builder for candidate-admission rejection records. Actionability remains the
     * compatibility-default stage; Discussion liveness supplies its explicit sibling stage. Unknown
     * stages are dropped so they cannot leak into either stage-specific evidence view.
     * @param {Array<{nodeId: String, rejectionBucket: String[], stage: (String|undefined)}>} rejections Final-pass rejection rows.
     * @param {Number} nowMs Epoch ms stamped onto each record.
     * @returns {Object[]} `[{nodeId, rejectionBucket, stage, at}]` (empty when nothing was rejected).
     */
    static buildTypeGateRejectionRecords(rejections, nowMs) {
        return (Array.isArray(rejections) ? rejections : [])
            .filter(item =>
                typeof item?.nodeId === 'string' &&
                item.nodeId.length > 0 &&
                (item.stage == null || [TYPE_GATE_REJECTION_STAGE, DISCUSSION_LIVENESS_REJECTION_STAGE].includes(item.stage))
            )
            .map(item => ({
                nodeId         : item.nodeId,
                rejectionBucket: Array.isArray(item.rejectionBucket) ? item.rejectionBucket : [],
                stage          : item.stage || TYPE_GATE_REJECTION_STAGE,
                at             : nowMs
            }))
    }

    /**
     * @summary The candidate-admission rejection record-seam: persists final-pass actionability and
     * Discussion-liveness rows into one stage-discriminated physical stream. FAIL-OPEN, exactly like
     * `recordRouteAttribution` — a ledger-write failure is
     * swallowed-logged and never aborts synthesis (the ledger is observability, never a gate); a missing/empty
     * `dir` is a silent no-op. Reuses the route-attribution ledger's runtime dir + retention leaves while the
     * rejection store applies the cap per stage inside one SIBLING file, so liveness pressure cannot evict the
     * compatibility-default actionability view.
     * @param {Array<{nodeId: String, rejectionBucket: String[], stage: (String|undefined)}>} rejections Final-pass rejection rows.
     * @param {Date|Number} now The synthesis-pass clock (Date or epoch ms).
     * @param {Object} [ledger] The resolved ledger boundary (from the caller's AiConfig read).
     * @param {String} [ledger.dir] The runtime ledger directory; absent/empty → no-op.
     * @param {Number} [ledger.maxEvents] Retention cap (validated before the store write).
     * @param {Number} [ledger.triggerBytes] Prune byte-trigger (validated before the store write).
     * @returns {Promise<void>}
     */
    static async recordTypeGateRejections(rejections, now, ledger) {
        const records = this.buildTypeGateRejectionRecords(rejections, toEpochMs(now));
        await appendLedgerRecords(records, appendTypeGateRejection, 'type-gate rejection', ledger)
    }

    /**
     * @summary Delegates stale frontier GUIDE-edge pruning to `frontierConsolidation.mjs`.
     * @param {Object} [options]
     * @param {Object} [options.graphService=GraphService] Graph service instance.
     * @param {Set<String>} [options.currentTargetIds=new Set()] Current computed target ids.
     * @returns {Number} Count of stale guide edges removed.
     */
    static pruneStaleFrontierGuideEdges(options) {
        return pruneFrontierGuideEdges(options)
    }

    /**
     * @summary Frontier-empty declared-intent fallback: when the semantic route is empty, gather actionable UNBLOCKED open `ISSUE` nodes, rank them by declared intent
     * (open-epic membership x parent activity, recency), and render the provenance-led section. Returns `''`
     * when nothing qualifies, so the caller renders the normal empty section. Read-only + additive — it
     * cannot zero or gate the base route; it only fires when the route already produced nothing.
     * @param {Object} [remState={}] Measured REM pipeline state (`{undigested, digested, recentCycles}`)
     *   from `HealthService.getRemPipelineState()`, fetched by the async caller; feeds the honest cause
     *   classification. A missing/partial object degrades to the `UNATTRIBUTED` phrase (never a guessed cause).
     * @returns {String}
     */
    static buildDeclaredIntentFallback(remState = {}) {
        const {items, cause} = this.buildDeclaredIntentItems(remState);

        // Renders `''` for an empty set, so an unavailable/short-circuited compute keeps the
        // caller's normal empty section — the pre-extraction behavior.
        return renderDeclaredIntentFallback(items, aiConfig.goldenPathTopNodeRenderLimit, cause)
    }

    /**
     * @summary Computes the ranked declared-intent set backing the frontier-empty fallback, separated
     * from its rendering so ONE walk feeds both the human section and the typed route's advisory slot.
     *
     * Keeping compute and render apart is what lets the typed `computed-route.v1` advisory carry the
     * same declared-intent items the handoff shows, instead of the two drifting apart or the bounded
     * SQLite walk running twice.
     *
     * @param {Object} [remState={}] Measured REM pipeline state; feeds the honest cause classification.
     * @returns {{items: Object[], cause: Object|null}} Ranked `{id, title, inOpenEpic, epicActivity,
     *   blocked, filedAt}` leaves (empty when unavailable) plus the measured frontier-empty cause.
     */
    static buildDeclaredIntentItems(remState = {}) {
        const sqliteDb = GraphService.db?.storage?.db;
        if (!sqliteDb) return {items: [], cause: null};

        // Fully SQLite-sourced — cold-cache correct BY CONSTRUCTION. The in-memory node/edge stores are
        // lazy, so this fallback (which exists to rescue exactly the cold cache) reads open issues, their
        // inbound edges, and neighbor (parent-epic / blocker) states straight from the SQLite source of
        // truth — never from a possibly-unhydrated `nodes.get` / `getByIndex` (per cross-family review).
        // Bounded rescue: cap to the most-recent candidates so the per-item edge/state reads below can never
        // blow the scheduling budget when the repo has hundreds of open issues (the frontier-empty fallback
        // fires exactly when the backlog is large). The "~80 fat tickets" scenario is recent, and recency is
        // the ranking tiebreak, so a recent-N cap keeps the surfaced tree leaves correct while bounding cost.
        const FALLBACK_CANDIDATE_CAP = 250;

        let openIssues, inboundStmt, stateStmt;
        try {
            openIssues  = sqliteDb.prepare(`
                SELECT n.id, n.data FROM Nodes n
                WHERE n.id LIKE 'issue-%'
                  AND (json_extract(n.data, '$.properties.state') = 'OPEN' OR json_extract(n.data, '$.state') = 'OPEN')
                ORDER BY json_extract(n.data, '$.properties.createdAt') DESC
                LIMIT ${FALLBACK_CANDIDATE_CAP}
            `).all();
            inboundStmt = sqliteDb.prepare(`SELECT source, type FROM Edges WHERE target = ?`);
            stateStmt   = sqliteDb.prepare(`SELECT json_extract(data, '$.properties.state') AS s1, json_extract(data, '$.state') AS s2 FROM Nodes WHERE id = ?`);
        } catch (error) {
            return {items: [], cause: null};
        }

        const isOpenNode = nodeId => {
            const row = stateStmt.get(nodeId);
            return !!row && (row.s1 === 'OPEN' || row.s2 === 'OPEN');
        };

        const items = [];

        for (const {id, data} of openIssues) {
            let nodeData;
            try { nodeData = JSON.parse(data); } catch (error) { continue; }
            if (!this.isActionableComputedRecommendation(nodeData)) continue;

            const inbound    = inboundStmt.all(id),
                  blocked    = inbound.some(e => e.type === 'BLOCKS' && isOpenNode(e.source)),
                  parentEdge = inbound.find(e => e.type === 'PARENT_OF'),
                  inOpenEpic = !!(parentEdge && isOpenNode(parentEdge.source));

            // Open-epic TREE leaves only (the AC): a standalone open issue is not a tree leaf, so an
            // all-standalone empty pass still renders the normal empty section.
            if (!inOpenEpic) continue;

            items.push({
                id          : String(id).replace(/^issue-/, ''),
                // Carried for the typed route's advisory slot, which needs a human label; the
                // rendered section shows the id alone and ignores it.
                title       : nodeData.properties?.title || nodeData.properties?.name || null,
                inOpenEpic,
                epicActivity: getIssueFocusStructuralWeight(parentEdge.source),
                blocked,
                filedAt     : nodeData.properties?.createdAt || nodeData.properties?.filedAt || null
            });
        }

        // Attribute the MEASURED frontier-empty cause (honest-states) from the caller-supplied REM
        // pipeline state. get_rem_pipeline_state is an operator-facing DIAGNOSTIC envelope: a failed axis
        // projects a fallback 0 / [] plus an `axisErrors` marker. Those sentinels must NOT become asserted
        // GP causes — a failed axis reads as unknown (undefined) so the classifier degrades to UNATTRIBUTED
        // rather than a confident COLD_START / REM_STALLED from a fallback value.
        const axisErrors = remState.axisErrors || {};
        const cause      = classifyFrontierEmptyCause({
            digested        : axisErrors.digested     ? undefined : remState.digested,
            undigested      : axisErrors.undigested   ? undefined : remState.undigested,
            recentCycleCount: axisErrors.recentCycles ? undefined
                               : (Array.isArray(remState.recentCycles) ? remState.recentCycles.length : undefined),
            frontierAnchorEmpty: true
        });

        return {items: rankByDeclaredIntent(items), cause};
    }

    /**
     * @summary Publishes an honest degraded `computed-route.v1` sidecar for a pass that exits before
     * it can score any route (storage router down, collections missing, embedding unavailable or
     * dimension-mismatched).
     *
     * Every pass must own the CURRENT typed state. Without this, an early exit simply returns while
     * the PREVIOUS pass's sidecar stays on disk — unexpired, `status: 'fresh'`, and still
     * executable — so a consumer routes work this pass never computed. Publishing a `degraded` /
     * `kind: 'none'` outcome makes the failure legible and unroutable.
     *
     * Fail-safe ordering: if the honest publication cannot itself be written, the prior sidecar is
     * REMOVED rather than left behind. Absence of a route is safe — consumers fail open to zero
     * directives — whereas a surviving stale executable route is not.
     *
     * @param {Date}   now   Pass capture time (injected).
     * @param {String} runId The failing pass's run id, so the degraded route names the pass it belongs to.
     * @returns {void}
     */
    static publishUnavailableComputedRoute(now, runId) {
        const routePath = path.join(path.dirname(aiConfig.handoffFilePath), 'computed-route.json');

        try {
            const route = buildComputedRouteFromPass({
                routeFailure    : {status: 'failed'},
                routedTopNodes  : [],
                scoredSourceIds : [],
                now,
                runId,
                ttlMs           : aiConfig.goldenPathRouteTtlMs,
                routeVersion    : ROUTE_ALGORITHM_VERSION,
                algorithmVersion: ROUTE_ALGORITHM_VERSION
            });

            fs.mkdirSync(path.dirname(routePath), {recursive: true});
            fs.writeFileSync(routePath, JSON.stringify(route, null, 2) + '\n', 'utf-8')
        } catch (error) {
            logger.warn(`[GoldenPathSynthesizer] Could not publish the unavailable computed-route; quarantining any prior sidecar instead: ${error.message}`);
            this.quarantineComputedRouteSidecar(routePath)
        }
    }

    /**
     * @summary Removes a computed-route sidecar so a prior pass's route cannot remain executable when
     * the current pass has none to publish.
     *
     * Absence is the safe state — consumers fail open to zero directives — whereas a surviving stale
     * route silently steers work the current pass never computed.
     *
     * @param {String} routePath Absolute path to the sidecar.
     * @returns {void}
     */
    static quarantineComputedRouteSidecar(routePath) {
        try {
            fs.rmSync(routePath, {force: true})
        } catch (error) {
            logger.warn(`[GoldenPathSynthesizer] Prior computed-route sidecar could not be quarantined; a stale route may remain readable: ${error.message}`)
        }
    }

    /**
     * @summary Delegates the Active PR Cycle State section to `activePrCycleSection.mjs`.
     * @param {Object} [options] See `activePrCycleSection.renderActivePrCycleState`.
     * @returns {String}
     */
    static renderActivePrCycleState(options = {}) {
        return renderActivePrCycleStateSection({
            ...options,
            freshnessMs: options.freshnessMs ?? aiConfig.goldenPathActivePrStateFreshnessMs,
            limit      : options.limit ?? aiConfig.goldenPathRecentOpenPrRenderLimit
        })
    }

    /**
     * Synthesizes the Golden Path (strategic priorities) deterministically by analyzing Graph topology
     * combined with Vector Similarity (Hybrid GraphRAG).
     *
     * @summary Anchor & Echo: Priority weighting relies strictly on the organic Hebbian decay curve.
     * We avoid hardcoded multiplier bonuses (e.g., for PRs) to prevent zeroing out the natural
     * physics simulation of the queue. Task state is queried via both `$.properties.state` and
     * `$.state` to ensure reliable `OPEN` detection across varying JSON schemas.
     */
    async fetchOpenPRs({readFamilySource, now} = {}) {
        const [{execFile}, {promisify}, {default: PullRequestService}] = await Promise.all([
            import('node:child_process'), import('node:util'), import('../github-workflow/PullRequestService.mjs')
        ]);
        const {stdout} = await promisify(execFile)('gh', ['repo', 'view', '--json', 'nameWithOwner'], {timeout: 5000});
        const repo     = JSON.parse(stdout).nameWithOwner;
        if (typeof repo !== 'string' || !repo.includes('/')) throw new Error('Repository coordinate unavailable.');
        return PullRequestService.listFamilyReviewSummaries({repo}, {readFamilySource,
            ...(now === undefined ? {} : {now: () => now})});
    }

    /**
     * @summary Delegates recency-ordered summary reads to `frontierConsolidation.mjs`.
     * @param {Object} collection Summary Chroma collection (exposes async `.get`).
     * @param {Number} n Number of most-recent summaries to return.
     * @returns {Promise<{documents: String[]}>}
     */
    static getRecentSummaryDocuments(collection, n) {
        return resolveRecentSummaryDocuments(collection, n)
    }

    /**
     * @summary Delegates the Consolidation Gaps section to `frontierConsolidation.mjs`.
     * @param {Object} summaryColl Summary Chroma collection (exposes async `.get`).
     * @param {Object} [options]
     * @param {Number} [options.limit=5] Max undigested sessions to sample.
     * @returns {Promise<String>}
     */
    static renderConsolidationGapsSection(summaryColl, options) {
        return renderConsolidationGaps(summaryColl, options)
    }

    /**
     * @summary Delegates Focus (v1) host-edge reader construction to `focusV1Section.mjs`.
     * @param {Object} [options={}] See `focusV1Section.createFocusV1HostEdgeReader`.
     * @returns {{readFocusV1Inputs: Function}}
     */
    static createFocusV1HostEdgeReader(options = {}) {
        return createFocusV1HostEdgeReader(options)
    }

    /**
     * Resolves the issue corpus directory from an explicit argument or the materialized
     * corpus projection when enabled, refusing when neither is configured.
     * @param {String} [issuesDir] Explicit issue corpus directory override.
     * @returns {String}
     */
    static resolveIssuesDir(issuesDir) {
        if (typeof issuesDir === 'string' && issuesDir.trim().length > 0) {
            return issuesDir;
        }

        if (aiConfig.orchestrator.corpusProjection.enabled && aiConfig.orchestrator.corpusProjection.materializedRoot) {
            return path.resolve(aiConfig.orchestrator.corpusProjection.materializedRoot, 'issues');
        }

        throw new Error(
            'GoldenPathSynthesizer#resolveIssuesDir: no issuesDir supplied and orchestrator.corpusProjection.enabled is false ' +
            '(set orchestrator.corpusProjection.enabled / orchestrator.corpusProjection.materializedRoot or pass issuesDir).'
        );
    }

    /**
     * @summary Runs one Golden Path pass: ranks open work against the frontier, writes the handoff and
     * publishes the typed `computed-route.v1` sidecar the handoff renders from.
     *
     * The pass mints its run id once, before any read, so its opening log line and the route's
     * `provenance.runId` name the same pass, on the early-exit branches too.
     *
     * @param {Object}  [options={}]
     * @param {Boolean} [options.repoEnrichmentEnabled=true] `false` skips the repository-backed handoff
     * sections: current focus, stale assignments, silent threads, open-PR cycle state, stall findings and the backlog.
     * @param {String}  [options.issuesDir] The issue corpus; the materialized projection when it is enabled.
     * @param {Object}  [options.focusV1Inputs] Optional pre-read Focus (v1) block inputs.
     * @param {Function|{readFocusV1Inputs: Function}} [options.focusV1Reader] Optional host-edge reader supplying Focus (v1) inputs.
     * @param {Date}    [options.now=new Date()] Pass capture time (injected).
     * @param {String}  [options.runId=randomUUID()] The pass's run id (injected).
     * @returns {Promise<Object>} A `withheld` outcome, a failure outcome, or the completed pass with its `computedRoute`.
     */
    async synthesizeGoldenPath({
        repoEnrichmentEnabled = true,
        issuesDir,
        focusV1Inputs,
        focusV1Reader,
        readFamilySource,
        now   = new Date(),
        runId = randomUUID()
    } = {}) {
        const Synthesizer      = this.constructor;
        const capturedAt       = now instanceof Date ? now : new Date(now);
        const abortUnavailable = (reasonCode, error, logMessage, logError) => {
            logError === undefined ? logger.warn(logMessage) : logger.warn(logMessage, logError);
            Synthesizer.publishUnavailableComputedRoute(now, runId);
            return buildFailureOutcome(reasonCode, error);
        };

        logger.info(`[GoldenPathSynthesizer] Initializing Hybrid GraphRAG Strategic Traversal (run ${runId})...`);

        const projectionAdmission = await Synthesizer.getCorpusProjectionAdmission();

        if (!projectionAdmission.admitted) {
            logger.warn(
                `[GoldenPathSynthesizer] Withholding live-store read; corpus projection is not current ` +
                `(${projectionAdmission.reasonCode}; stale=${projectionAdmission.staleFacets.join(',') || 'unknown'}). ` +
                'Preserving the last-known-good handoff.'
            );

            return {
                status      : 'withheld',
                reasonCode  : 'corpus-projection-not-current',
                wroteHandoff: false,
                admission   : projectionAdmission
            }
        }

        let graphColl   = null;
        let summaryColl = null;
        try {
            graphColl = await StorageRouter.getGraphCollection();
            summaryColl = await StorageRouter.getSummaryCollection();
        } catch (e) {
            return abortUnavailable('storage-router-unavailable', e, '[GoldenPathSynthesizer] StorageRouter unavailable. Skipping Golden Path extraction.');
        }

        if (!graphColl || !summaryColl) {
            return abortUnavailable('collections-missing', 'graph or summary collection missing', '[GoldenPathSynthesizer] Collections missing. Skipping Golden Path extraction.');
        }

        // Generate the Frontier Baseline Vector from the N MOST-RECENT session summaries.
        // (Was `summaryColl.get({limit:2})` — storage-order, not recency — which anchored the frontier
        // to arbitrary/old summaries so recent work never ranked into the candidate pool.)
        let frontierEmbedding = null;
        try {
            const recent = await Synthesizer.getRecentSummaryDocuments(summaryColl, 2);

            let frontierText = "Neo.mjs Active Strategic Context: ";
            if (recent && recent.documents && recent.documents.length > 0) {
                frontierText += recent.documents.join("\n\n");
            } else {
                frontierText += "Initialization and Stabilization.";
            }

            logger.debug('[GoldenPathSynthesizer] Computing Frontier Baseline Vector...');
            frontierEmbedding = await TextEmbeddingService.embedText(frontierText, aiConfig.embeddingProvider);
        } catch (e) {
            return abortUnavailable('frontier-embedding-failed', e, '[GoldenPathSynthesizer] Failed to generate Frontier Baseline Vector. Aborting Hybrid route.', e);
        }

        const actualDimension     = getEmbeddingVectorLength(frontierEmbedding);
        const configuredDimension = Number(aiConfig.vectorDimension);

        if (!Number.isInteger(actualDimension) ||
            !Number.isInteger(configuredDimension) ||
            configuredDimension <= 0 ||
            actualDimension !== configuredDimension) {
            const provider = aiConfig.embeddingProvider;
            const model    = getEmbeddingModelName(aiConfig, provider);

            const message = buildEmbeddingDimensionMismatchMessage({
                provider,
                model,
                configuredDimension,
                actualDimension
            });

            return abortUnavailable('embedding-dimension-mismatch', message, message);
        }

        let   scoredNodes                  = [];
        let   typeGateRejections           = [];
        let   discussionLivenessRejections = [];
        const scoringStats                 = {
            semanticCandidates          : 0,
            sqliteOpenMatches           : 0,
            blockedCandidates           : 0,
            nonActionableCandidates     : 0,
            discussionLivenessRejections: 0,
            scoredCandidates            : 0,
            selectedTopNodes            : 0,
            prunedGuideEdges            : 0,
            semanticQueryPasses         : 0,
            semanticQueryRequestedWidth : 0,
            semanticCorpusSize          : null,
            semanticReturnedCandidates  : 0,
            semanticUniqueCandidates    : 0,
            semanticCorpusExhausted     : false,
            candidateAdmissionStopReason: null
        };
        const SEMANTIC_WEIGHT    = 2.0;
        const STRUCTURAL_WEIGHT  = 1.0;
        const admissionTarget    = Synthesizer.normalizeAdmissionTarget(aiConfig.goldenPathTopNodeRenderLimit);
        let   routeFailure       = null;
        let   semanticCorpusSize = null;
        const setRouteFailure    = (reasonCode, err) => {
            routeFailure = buildFailureOutcome(reasonCode, err);
            scoringStats.candidateAdmissionStopReason = reasonCode;
        };

        try {
            if (typeof graphColl.count === 'function') {
                const count = Number(await graphColl.count());

                if (!Number.isInteger(count) || count < 0) {
                    throw new Error(`Graph collection returned invalid corpus count: ${count}`)
                }

                semanticCorpusSize = count;
                scoringStats.semanticCorpusSize = count
            }
        } catch (error) {
            logger.warn('[GoldenPathSynthesizer] Failed to count semantic graph candidates.', error);
            setRouteFailure('semantic-query-failed', error)
        }

        const admissionCeiling = Math.min(
            semanticCorpusSize === null ? SEMANTIC_QUERY_MAX_WIDTH : Math.max(1, semanticCorpusSize + 1),
            SEMANTIC_QUERY_MAX_WIDTH
        );
        let requestedWidth = Math.min(SEMANTIC_QUERY_INITIAL_WIDTH, admissionCeiling);
        let admissionDone  = semanticCorpusSize === 0;

        if (admissionDone) {
            scoringStats.semanticCorpusExhausted      = true;
            scoringStats.candidateAdmissionStopReason = 'semantic-corpus-exhausted'
        }

        const internalAuthorLogins = readInternalAuthorLogins(
            GraphService,
            error => logger.warn(`[GoldenPathSynthesizer] AgentIdentity nodes unavailable; community multiplier off for this pass: ${error.message}`)
        );

        // Candidate admission is a bounded whole-prefix loop: every widened pass rebuilds the full
        // state/blocker/actionability/liveness chain, then commits only the final successful attempt.
        // A returned prefix shorter than requested is the only corpus-exhaustion proof; equality widens.
        while (!routeFailure && !admissionDone) {
            let semanticIds       = [];
            let semanticDistances = [];

            scoringStats.semanticQueryPasses++;
            scoringStats.semanticQueryRequestedWidth = requestedWidth;

            try {
                const semanticResults = await graphColl.query({
                    queryEmbeddings: [frontierEmbedding],
                    nResults       : requestedWidth,
                    where          : {type: {'$in': ['ISSUE', 'DISCUSSION']}}
                });

                if (semanticResults?._degraded) {
                    throw new Error(semanticResults._degradedReason || 'Graph semantic query returned a degraded envelope')
                }

                for (const key of ['ids', 'distances']) {
                    const envelope = semanticResults?.[key];
                    if (!Array.isArray(envelope) || envelope.length !== 1 || !Array.isArray(envelope[0])) {
                        throw new Error(`Graph semantic query returned an invalid ${key} envelope; expected exactly one nested query-result array`)
                    }
                }

                const
                    rawIds       = semanticResults.ids[0],
                    rawDistances = semanticResults.distances[0];

                if (rawIds.length !== rawDistances.length) {
                    throw new Error(`Graph semantic query returned ${rawIds.length} ids but ${rawDistances.length} distances`)
                }
                if (rawIds.some(id => typeof id !== 'string' || id.trim().length === 0)) {
                    throw new Error('Graph semantic query returned a non-string or empty id')
                }
                if (rawDistances.some(distance => typeof distance !== 'number' || !Number.isFinite(distance) || distance < 0)) {
                    throw new Error('Graph semantic query returned a non-finite, non-numeric, or negative distance')
                }

                const seenIds = new Set();
                rawIds.forEach((id, index) => {
                    if (!seenIds.has(id)) {
                        seenIds.add(id);
                        semanticIds.push(id);
                        semanticDistances.push(rawDistances[index])
                    }
                });

                scoringStats.semanticUniqueCandidates = semanticIds.length;
                scoringStats.semanticReturnedCandidates = rawIds.length;
            } catch (e) {
                logger.warn('[GoldenPathSynthesizer] Failed to query semantic vectors from ChromaDB.', e);
                setRouteFailure('semantic-query-failed', e);
                break
            }

            const attemptScoredNodes                  = [];
            const attemptTypeGateRejections           = [];
            const attemptDiscussionLivenessRejections = [];
            const attemptStats                        = {
                semanticCandidates          : semanticIds.length,
                sqliteOpenMatches           : 0,
                blockedCandidates           : 0,
                nonActionableCandidates     : 0,
                discussionLivenessRejections: 0
            };

            try {
                if (semanticIds.length > 0) {
                    const resultById = new Map();

                    for (let offset = 0; offset < semanticIds.length; offset += SQLITE_ID_CHUNK_SIZE) {
                        const
                            idChunk      = semanticIds.slice(offset, offset + SQLITE_ID_CHUNK_SIZE),
                            placeholders = idChunk.map(() => '?').join(','),
                            stmt         = GraphService.db.storage.db.prepare(`
                                SELECT n.id, n.data
                                FROM Nodes n
                                WHERE (json_extract(n.data, '$.properties.state') = 'OPEN' OR json_extract(n.data, '$.state') = 'OPEN')
                                  AND n.id IN (${placeholders})
                            `);

                        stmt.all(...idChunk).forEach(row => resultById.set(row.id, row))
                    }

                    // Preserve semantic prefix order after chunked SQLite hydration.
                    for (let i = 0; i < semanticIds.length; i++) {
                        const issueId = semanticIds[i];
                        const row     = resultById.get(issueId);
                        if (!row) continue;
                        let   nodeData = null;
                        try { nodeData = JSON.parse(row.data); } catch (e) {}
                        nodeData ||= {id: issueId};

                        // One cache-loading, RLS-safe projection owns direct support, blockers, and parent facts.
                        // Operational failures throw into this pass's fail-loud mapping boundary.
                        const structuralSupport = GraphService.getInboundStructuralSupport({id: issueId});
                        if (!structuralSupport) continue;
                        attemptStats.sqliteOpenMatches++;

                        if (structuralSupport.hasOpenBlocker) {
                            attemptStats.blockedCandidates++;
                            continue
                        }

                        if (!Synthesizer.isActionableComputedRecommendation(nodeData)) {
                            attemptStats.nonActionableCandidates++;
                            attemptTypeGateRejections.push({
                                nodeId         : issueId,
                                rejectionBucket: getComputedRecommendationExclusionLabels(nodeData)
                            });
                            continue
                        }

                        const liveness = evaluateDiscussionLiveness(nodeData, structuralSupport.decayingWeight);
                        if (!liveness.eligible) {
                            attemptStats.discussionLivenessRejections++;
                            attemptDiscussionLivenessRejections.push({
                                nodeId         : issueId,
                                rejectionBucket: liveness.rejectionBucket,
                                stage          : DISCUSSION_LIVENESS_REJECTION_STAGE
                            });
                            continue
                        }

                        const rawStructScore = structuralSupport.decayingWeight;
                        let   struct_score   = rawStructScore;

                        // Parent inheritance can lift an ISSUE score, but never supplies the decaying
                        // support used by the Discussion-liveness decision above.
                        if (
                            issueId.startsWith('issue-') &&
                            rawStructScore <= STRUCTURAL_COLD_START_EPSILON &&
                            structuralSupport.parentId
                        ) {
                            const parentSupport = GraphService.getInboundStructuralSupport({id: structuralSupport.parentId});
                            if (parentSupport) {
                                struct_score = inheritParentStructuralWeight({
                                    structuralWeight      : rawStructScore,
                                    parentStructuralWeight: parentSupport.decayingWeight
                                })
                            }
                        }

                        struct_score *= getComputedIssueEmphasisMultiplier(nodeData, internalAuthorLogins);

                        // Lower distance = Higher significance. (Add 0.1 to avoid div by 0 and curb massive asymptotes)
                        const semanticScore = 1.0 / (semanticDistances[i] + 0.1);
                        const priority      = (semanticScore * SEMANTIC_WEIGHT) + (struct_score * STRUCTURAL_WEIGHT);

                        attemptScoredNodes.push({
                            node      : nodeData,
                            score     : priority,
                            semantic  : semanticScore,
                            structural: struct_score
                        })
                    }
                }
            } catch (e) {
                logger.warn('[GoldenPathSynthesizer] Error executing hybrid mapping across local Graph Store.', e);
                setRouteFailure('graph-store-mapping-failed', e);
                break
            }

            const corpusExhausted      = scoringStats.semanticReturnedCandidates < requestedWidth;
            const renderableCount      = attemptScoredNodes.filter(node => node.score > -5000).length;
            const renderLimitSatisfied = renderableCount >= admissionTarget;

            if (renderLimitSatisfied || corpusExhausted) {
                scoredNodes                  = attemptScoredNodes;
                typeGateRejections           = attemptTypeGateRejections;
                discussionLivenessRejections = attemptDiscussionLivenessRejections;
                Object.assign(scoringStats, attemptStats, {
                    semanticCorpusExhausted     : corpusExhausted,
                    candidateAdmissionStopReason: renderLimitSatisfied ? 'render-limit-satisfied' : 'semantic-corpus-exhausted'
                });
                admissionDone = true;
            } else if (requestedWidth >= admissionCeiling) {
                const message = `Adaptive candidate admission reached its safe width ${admissionCeiling}` +
                    ` without ${admissionTarget} unique admissible candidates or verified exhaustion.`;
                scoredNodes = attemptScoredNodes;
                Object.assign(scoringStats, attemptStats, {semanticCorpusExhausted: false});
                setRouteFailure('candidate-admission-budget-exhausted', message);
            } else {
                requestedWidth = Math.min(requestedWidth * 2, admissionCeiling)
            }
        }

        if (!routeFailure && scoringStats.semanticCandidates === 0) {
            logger.info('[GoldenPathSynthesizer] No semantic nodes found. Golden path empty.');
        }

        // Sort descending by calculated priority
        scoredNodes.sort((a, b) => b.score - a.score);

        // Remove mathematically rejected targets (Negative ROI), then slice
        const topNodes = routeFailure ? [] : scoredNodes.filter(n => n.score > -5000).slice(0, admissionTarget);

        const runRepoSection = (label, fn, fallback = '') => {
            if (!repoEnrichmentEnabled) return fallback;
            try {
                return fn();
            } catch (e) {
                logger.warn(`[GoldenPathSynthesizer] Failed to generate ${label}`, e);
                return fallback;
            }
        };

        const currentFocusCandidates = runRepoSection(
            'Current Release / Incident Focus',
            () => buildCurrentFocusCandidates({issuesDir: Synthesizer.resolveIssuesDir(issuesDir), now}),
            []
        );

        const focusContradiction = findComputedFocusContradiction({
            currentFocusCandidates,
            topNodes
        });
        const routedTopNodes = focusContradiction
            ? topNodes.filter(item => !focusContradiction.blockedIds.has(item.node.id))
            : topNodes;
        const goldenIds = new Set(routedTopNodes.map(item => item.node.id));
        scoringStats.scoredCandidates = scoredNodes.length;
        scoringStats.selectedTopNodes = routedTopNodes.length;
        scoringStats.prunedGuideEdges = Synthesizer.pruneStaleFrontierGuideEdges({
            currentTargetIds: goldenIds
        });

        // Record which computed candidates the routing guard filtered — covers BOTH the partial-block branch
        // (some survived) and the no-survivor branch — into the route-attribution ledger. Fail-open inside the
        // method; never gates synthesis. This is the live record-seam the one-shot measurement dataset snapshotted.
        if (focusContradiction) {
            await Synthesizer.recordRouteAttribution(focusContradiction, now, {
                dir         : aiConfig.goldenPathRouteAttributionLedgerDir,
                maxEvents   : aiConfig.goldenPathRouteAttributionLedgerMaxEvents,
                triggerBytes: aiConfig.goldenPathRouteAttributionLedgerPruneTriggerBytes
            })
        }

        // Record the FINAL adaptive pass's actionability + Discussion-liveness rejections once into the
        // existing stage-discriminated sibling ledger. Provisional widening passes never write evidence.
        await Synthesizer.recordTypeGateRejections([
            ...typeGateRejections,
            ...discussionLivenessRejections
        ], now, {
            dir         : aiConfig.goldenPathRouteAttributionLedgerDir,
            maxEvents   : aiConfig.goldenPathRouteAttributionLedgerMaxEvents,
            triggerBytes: aiConfig.goldenPathRouteAttributionLedgerPruneTriggerBytes
        })

        let markdownAppend = '';

        // The declared-intent advisory exists only for an empty route and costs a REM read plus a
        // bounded SQLite walk, so it is computed on that branch alone — but BEFORE the renderer runs,
        // because the typed route (not the Markdown) is now the render input.
        let declaredIntent = {items: [], cause: null};

        if (!routeFailure && routedTopNodes.length === 0 && !focusContradiction) {
            // Measured REM pipeline state so the fallback attributes the real cause (REM_STALLED vs
            // FRONTIER_UNANCHORED); the async fetch lives here to keep the SQLite builder sync.
            let remState = {};

            try {
                const {default: HealthService} = await import('../../services/memory-core/HealthService.mjs');
                remState = await HealthService.getRemPipelineState()
            } catch (error) {
                logger.warn(`[GoldenPathSynthesizer] REM pipeline state unavailable for fallback cause: ${error.message}`)
            }

            declaredIntent = Synthesizer.buildDeclaredIntentItems(remState)
        }

        // Typed once: the canonical pass assembles `computed-route.v1` BEFORE any renderer, and the
        // sections below render FROM it — so the machine route and the human handoff cannot disagree.
        // Fail-open: a contract violation (an unmaterialized config leaf, a malformed pass outcome)
        // yields a null typed route plus a warning, and the sections render the pass data directly.
        // Nothing can diverge from a route that was never produced, and enrichment must never cost
        // the human handoff.
        const scoredSourceIds = scoredNodes.map(entry => entry?.node?.id ?? entry?.id).filter(Boolean);
        let   computedRoute   = null;

        try {
            computedRoute = buildComputedRouteFromPass({
                routeFailure,
                routedTopNodes,
                focusContradiction,
                declaredIntentItems: declaredIntent.items.map(item => ({
                    id   : `issue-${item.id}`,
                    title: item.title || `Open-epic tree leaf #${item.id}`
                })),
                scoredSourceIds,
                now             : capturedAt,
                runId,
                ttlMs           : aiConfig.goldenPathRouteTtlMs,
                routeVersion    : ROUTE_ALGORITHM_VERSION,
                algorithmVersion: ROUTE_ALGORITHM_VERSION,
                renderLimit     : aiConfig.goldenPathTopNodeRenderLimit
            })
        } catch (routeError) {
            computedRoute = null;
            logger.warn(`[GoldenPathSynthesizer] Typed computed-route assembly failed (route absent this pass): ${routeError.message}`)
        }

        if (routeFailure) {
            markdownAppend = renderComputedGoldenPathFailureSection({
                capturedAt,
                failure: routeFailure,
                stats  : scoringStats
            });
            logger.warn(`[GoldenPathSynthesizer] Golden Path route failed loud: ${routeFailure.reasonCode} — rendered degraded handoff section.`);
        } else if (routedTopNodes.length > 0) {
            logger.info(`[GoldenPathSynthesizer] Top Issue 1 (${routedTopNodes[0].node.id}): Priority ${routedTopNodes[0].score.toFixed(2)} [Sem: ${routedTopNodes[0].semantic.toFixed(2)} / Struc: ${routedTopNodes[0].structural.toFixed(2)}]`);

            // Explicitly anchor this to the frontier context so the Agent NEVER loses sight of it
            markdownAppend = `\n## Computed Golden Path (Strategic Recommendation)\n\n`;
            markdownAppend += `Captured at: ${formatGoldenPathCapturedAt(capturedAt)}\n\n`;
            markdownAppend += `Based on the latest Tri-Vector Synthesis and Topological Priorities, the following tasks are mathematically recommended as the next immediate focus:\n\n`;

            // Render FROM the typed route: it owns the item set, order, rank and score, so this section
            // and the machine route cannot disagree. The tri-vector breakdown is presentation detail the
            // v1 contract deliberately does not carry, so it is looked up per id — never re-ordered here.
            // A null typed route (assembly failed) falls back to the pass data so the handoff survives;
            // there is no typed route to diverge from in that case.
            const scoredById = new Map(
                routedTopNodes.filter(entry => entry?.node?.id).map(entry => [entry.node.id, entry])
            );

            const renderedRows = computedRoute?.route?.items?.length > 0
                ? computedRoute.route.items.map(routeItem => ({
                      id    : routeItem.id,
                      rank  : routeItem.rank,
                      score : routeItem.score,
                      title : routeItem.title,
                      scored: scoredById.get(routeItem.id)
                  }))
                : routedTopNodes.filter(entry => entry?.node?.id).map((entry, index) => ({
                      id    : entry.node.id,
                      rank  : index + 1,
                      score : entry.score,
                      title : entry.node.properties?.title || entry.node.properties?.name || entry.node.name || 'Unknown Title',
                      scored: entry
                  }));

            // The GUIDES edges below all originate at the shared `frontier` hub. linkNodes
            // culls an edge whose endpoint is missing and reports no error, so an absent hub
            // drops every reinforcement write in silence — inbound structural support reads
            // zero while this method still reports success. Ensure once, from the boot manifest,
            // before the loop; the edges stay tenant-scoped because Golden Path reinforcement
            // is per-tenant learning.
            GraphService.ensureGlobalBootSeedNode('frontier');

            renderedRows.forEach(row => {
                GraphService.linkNodes('frontier', row.id, 'GUIDES', row.scored?.score ?? row.score ?? 0);

                const breakdown = row.scored
                    ? ` (Semantic: ${row.scored.semantic.toFixed(2)}, Structural: ${row.scored.structural.toFixed(2)})`
                    : '';

                markdownAppend += `${row.rank}. **${row.id}**: Score ${(row.score ?? 0).toFixed(2)}${breakdown}\n   - *${row.title}*\n`;
            });

            if (focusContradiction) {
                const blockedRefs = focusContradiction.blockedNodes.map(item => item.node.id).join(', ');
                markdownAppend += `\n> **Routing Guard:** Filtered content/narrative computed candidate(s) ${blockedRefs} because live Current Release / Incident Focus would make them contradictory immediate routes.\n\n`;
            }

            let strategicBrief                    = '',
                strategicInterpretationReasonCode = 'strategic-brief-missing',
                strategicInterpretationError      = '';

            try {
                const graphProvider = resolveGraphModelProvider(aiConfig);
                logger.info(`[GoldenPathSynthesizer] Instantiating ${graphProvider} provider to interpret Mathematical Golden Path...`);
                const provider = buildGraphProvider({
                    modelProvider: graphProvider,
                    ollamaConfig : {
                        embeddingModel: aiConfig.ollama.embeddingModel,
                        host          : aiConfig.ollama.host,
                        keep_alive    : aiConfig.ollama.keep_alive,
                        model         : aiConfig.ollama.model
                    },
                    openAiCompatibleConfig: {
                        apiKey    : aiConfig.openAiCompatible.apiKey,
                        host      : aiConfig.openAiCompatible.host,
                        keep_alive: aiConfig.openAiCompatible.keep_alive,
                        model     : aiConfig.openAiCompatible.model
                    }
                });

                // Get adjacent frontier topology for context
                const frontierTopology = GraphService.getContextFrontier({ depth: 1 });

                const interpretPrompt = `
You are the Neo.mjs Strategic Steering Engine.
The mathematical engine has evaluated the codebase and determined the following top priority features based on semantic and structural weight:

${markdownAppend}

Active Topological Context Frontier:
${JSON.stringify(frontierTopology, null, 2)}

Synthesize a concise, 2-to-3 sentence Strategic Brief for the development agent explaining exactly *why* these tasks are the current structural priority given the active frontier, and how the agent should pivot.

Mandatory Schema:
{ "strategic_brief": "String (2-3 sentences)" }
DO NOT output markdown, \`\`\`json blocks, or any other explanations. Provide purely the JSON object.
`;

                const result = await provider.generate(interpretPrompt);

                const payload = Json.extract(result.content);
                if (payload && payload.strategic_brief) {
                    strategicBrief = payload.strategic_brief;
                    logger.info('[GoldenPathSynthesizer] Successfully appended semantic strategic brief to Golden Path.');
                } else {
                    strategicInterpretationReasonCode = 'strategic-brief-invalid-json';
                    strategicInterpretationError      = 'Provider output did not contain strategic_brief.';
                }
            } catch (e) {
                strategicInterpretationReasonCode = 'strategic-brief-provider-failed';
                strategicInterpretationError      = e instanceof Error ? e.message : String(e || strategicInterpretationReasonCode);
                logger.warn('[GoldenPathSynthesizer] Failed to generate semantic interpretation for Golden Path. Rendering degraded reason.', e);
            }

            if (!strategicBrief) {
                strategicBrief = renderStrategicInterpretationDegradedReason({
                    error     : strategicInterpretationError,
                    reasonCode: strategicInterpretationReasonCode
                });
            }

            markdownAppend += `\n> **Strategic Interpretation:**\n> ${strategicBrief}\n\n`;
        } else if (focusContradiction) {
            // The renderer no longer assembles a route of its own: it renders the typed substitution
            // items, so the human rows and the executable route are one set. A `kind: 'none'` route
            // (visibility-only focus — epic umbrella / not-code-ready) passes no items and keeps the
            // diagnostic-only branch, which is the honest "no immediate machine route" state.
            markdownAppend = renderComputedGoldenPathContradictionSection({
                capturedAt,
                contradiction: focusContradiction,
                routeItems   : computedRoute?.route?.kind === 'current-focus-substitution' ? computedRoute.route.items : [],
                stats        : scoringStats
            });
            logger.info('[GoldenPathSynthesizer] Computed route contradicted Current Focus; rendered diagnostic instead of routing content work.');
        } else {
            // The declared-intent set was computed above, before the typed assembly, so ONE bounded walk
            // feeds both this section and the route's advisory slot — they cannot describe different
            // leaves.
            const declaredIntentFallback = renderDeclaredIntentFallback(
                declaredIntent.items,
                aiConfig.goldenPathTopNodeRenderLimit,
                declaredIntent.cause
            );

            if (declaredIntentFallback) {
                markdownAppend = declaredIntentFallback;
                logger.info('[GoldenPathSynthesizer] Frontier empty — rendered declared-intent fallback (unblocked open-epic tree leaves).');
            } else {
                markdownAppend = renderComputedGoldenPathEmptySection(scoringStats, capturedAt);
                logger.info('[GoldenPathSynthesizer] No actionable unblocked issues found. Golden path empty.');
            }
        }

        // Centralize full generation of sandman_handoff.md here, enforcing completely idempotent behavior.
        // TTL pruning and centralized overwrite happen in the same render pass.
        let handoffContent = `# Autonomous Handoff (Dream Pipeline & Golden Path)\n\n`;
        handoffContent += `The Native Edge Graph has audited the codebase structurally. The following architectural coverage gaps currently exist natively within the SQLite matrix.\n\n`;

        const TTL_MS           = 7 * 24 * 60 * 60 * 1000; // 7 days TTL (Time-to-Live)
        const gapNow           = Date.now();
        let   gapElementsCount = 0;
        let   prunedGaps       = 0;
        const gapBuckets       = CAPABILITY_GAP_CATEGORIES.map(category => ({...category, items: []}));

        GraphService.db.nodes.items.forEach(node => {
            // Plane-wide sandman_handoff.md must never disclose non-core tenant concept names.
            const rawGap = node.properties?.capabilityGap;
            if (!rawGap || !isEntityTenantVisible(node, null)) return;

            if (gapNow - (node.properties.lastGapCheck || gapNow) > TTL_MS) {
                // Stale, prune it!
                delete node.properties.capabilityGap;
                GraphService.upsertNode(node);
                prunedGaps++;
                return;
            }

            try {
                // Parse JSON encoded array if possible, otherwise fallback to traditional string
                const gaps = [...new Set(rawGap.startsWith('[') ? JSON.parse(rawGap) : rawGap.split(/\\n|\n/))];
                gaps.forEach(gapMessage => {
                    const msg = gapMessage.trim();
                    if (!msg) return;

                    gapElementsCount++;
                    const matched = gapBuckets.find(bucket => msg.includes(bucket.tag));
                    (matched || gapBuckets[0]).items.push({
                        id : node.id,
                        msg: matched ? msg.replace(matched.tag, '').trim() : msg
                    });
                });
            } catch (e) {
                gapBuckets[0].items.push({id: node.id, msg: rawGap.replace(/\\n/g, ' ')});
                gapElementsCount++;
            }
        });

        if (gapElementsCount === 0) {
            handoffContent += `*No architectural gaps detected at this time. Codebase is aligned with structural jsdoc graph expectations.*\n`;
        } else {
            const limit = 5;
            for (const {heading, items} of gapBuckets) {
                if (items.length > 0) {
                    handoffContent += `### ${heading} (\`${Math.min(items.length, limit)}\` of \`${items.length}\` items)\n`;
                    items.slice(0, limit).forEach(g => handoffContent += `- **\`${g.id}\`**: ${g.msg}\n`);
                    handoffContent += `\n`;
                }
            }
        }

        if (prunedGaps > 0) {
            logger.info(`[GoldenPathSynthesizer] TTL Pruning eradicated ${prunedGaps} stale Gaps from the Native Graph.`);
        }

        // --- Brain-Pillar Consumer-Friction Channel V1 (visibility-only) ---
        // Surface ConsumerFriction records emitted by upstream brain consumers (e.g.,
        // SemanticGraphExtractor, SessionService.summarizeSession) when substrate payloads
        // were the wrong shape for them (context-overflow, parse-failure, size-precheck-skip,
        // etc.). Visibility-only: no orchestrator routing changes; the section is
        // human/swarm-reading substrate so operators / peers can see consumer-side friction
        // and decide whether to adjust upstream emission (e.g. smaller summarization windows,
        // larger-context consumer choice).
        try {
            const {renderConsumerFrictionSection} = await import('../../services/memory-core/helpers/consumerFrictionHelper.mjs');
            const frictionSection                 = renderConsumerFrictionSection();

            if (frictionSection) {
                handoffContent += frictionSection + '\n';
            }
        } catch (err) {
            // Defensive: ConsumerFrictionHelper failure must not break handoff rendering.
            // Log + continue with the rest of the handoff content.
            logger.warn(`[GoldenPathSynthesizer] ConsumerFriction section render failed: ${err.message}`);
        }

        // --- Business focus: the dashboard's first screen as the first addressable `## ` section,
        // when the deployment configures a source; an empty leaf writes nothing, with no error.
        try {
            const businessFocusSourcePath = aiConfig.businessFocusSourcePath;

            if (businessFocusSourcePath) {
                // The stored node, not a projection: `projectNode` exposes a type's public fact set only, and
                // the previous in-cap block is private by design. Warm the cache the way `upsertNode` does.
                GraphService.db.getAdjacentNodes(BUSINESS_FOCUS_NODE_ID, 'both');

                const focus = resolveBusinessFocus({
                    sourcePath  : businessFocusSourcePath,
                    previousNode: GraphService.db.nodes.get(BUSINESS_FOCUS_NODE_ID) ?? null,
                    now
                });

                if (focus.node) {
                    GraphService.upsertNode(focus.node);
                }

                if (focus.section) {
                    handoffContent += '\n' + focus.section;
                }
            }
        } catch (e) {
            logger.warn(`[GoldenPathSynthesizer] Business focus section render failed: ${e.message}`);
        }

        // --- Consolidation Gaps (consolidation-liveness: undigested sessions made visible) ---
        try {
            const gapsSection = await Synthesizer.renderConsolidationGapsSection(summaryColl);
            if (gapsSection) {
                handoffContent += gapsSection;
            }
        } catch (e) {
            logger.warn(`[GoldenPathSynthesizer] Consolidation Gaps section render failed: ${e.message}`);
        }

        // --- Focus (v1): v1 rows, views, reach and outbound, what waits for the operator's word ---
        let focusV1Append = '';
        try {
            let   resolvedFocus   = focusV1Inputs && typeof focusV1Inputs === 'object' ? focusV1Inputs : null;
            const effectiveReader = focusV1Reader ?? createFocusV1ProjectionReader({
                projectionPath    : aiConfig.focusV1ProjectionPath,
                outboundLedgerPath: aiConfig.outboundLedgerSourcePath,
                ...(repoEnrichmentEnabled === false ? {absentReason: CLOUD_PLANE_HOST_EDGE_ABSENT_REASON} : {})
            });

            if (!resolvedFocus) {
                const readFn = typeof effectiveReader === 'function' ? effectiveReader : effectiveReader?.readFocusV1Inputs?.bind(effectiveReader);
                if (readFn) resolvedFocus = await readFn({now: capturedAt});
            }

            focusV1Append = '\n' + renderFocusV1Section({
                ...(resolvedFocus && typeof resolvedFocus === 'object' ? resolvedFocus : {}),
                capturedAt
            });
        } catch (e) {
            logger.warn(`[GoldenPathSynthesizer] Focus (v1) section render failed: ${e.message}`);
            focusV1Append = '\n' + renderFocusV1Section({capturedAt});
        }

        // --- Current Release / Incident Focus ---
        const currentFocusAppend = runRepoSection(
            'Current Release / Incident Focus',
            () => renderCurrentFocusCandidatesSection(currentFocusCandidates, {capturedAt})
        );

        // --- Stale Assignment Candidates ---
        const staleAssignmentAppend = runRepoSection(
            'Stale Assignment Candidates',
            () => Synthesizer.renderStaleAssignmentCandidatesSection(
                Synthesizer.buildStaleAssignmentCandidates({issuesDir: Synthesizer.resolveIssuesDir(issuesDir), now}),
                {capturedAt}
            )
        );

        // --- Silent Threads ---
        const silentThreadsAppend = runRepoSection(
            'Silent Threads',
            () => Synthesizer.renderSilentThreadCandidatesSection(
                Synthesizer.buildSilentThreadCandidates({issuesDir: Synthesizer.resolveIssuesDir(issuesDir), now, goldenIds}),
                {capturedAt}
            )
        );

        // --- Active PR Cycle State ---
        let openPrs       = [];
        let prStateAppend = '';
        if (repoEnrichmentEnabled) {
            try {
                const prs = await this.fetchOpenPRs({readFamilySource, now});

                if (!Array.isArray(prs)) {
                    throw new Error('fetchOpenPRs did not return an array');
                }

                openPrs       = prs;
                prStateAppend = Synthesizer.renderActivePrCycleState({prs, capturedAt, now: capturedAt});
            } catch (e) {
                logger.warn('[GoldenPathSynthesizer] Failed to generate Active PR Cycle State', e);
                prStateAppend = Synthesizer.renderActivePrCycleState({capturedAt, error: e, now: capturedAt});
            }
        }

        // The static Handoff Retrospective section was removed from the Golden Path: a durable Markdown
        // compression is the wrong shape for "what happened since I last looked" — that surface is the
        // on-demand runtime query views (memory/session + PR-history), never a blob inside the batch
        // handoff. Its capped readers + render/fold modules were deleted with it as unreferenced
        // substrate; the runtime views build source-complete adapters under their own contract.

        // --- Work-Graph Stall Inference ---
        const stallFindingsAppend = runRepoSection(
            'Work-Graph Stall Inference',
            () => Synthesizer.renderWorkGraphStallFindingsSection(
                Synthesizer.buildWorkGraphStallFindings({issuesDir: Synthesizer.resolveIssuesDir(issuesDir), now: capturedAt, prs: openPrs}),
                {capturedAt}
            )
        );

        // --- Executive Priority Backlog ---
        const backlogAppend = runRepoSection('Latest Priority Backlog', () => {
            const mdFiles        = fs.readdirSync(Synthesizer.resolveIssuesDir(issuesDir)).filter(f => f.endsWith('.md'));
            const openIssuesData = [];
            for (const file of mdFiles) {
                const issueId = file.replace(/\\.md$/, '');
                if (goldenIds.has(issueId)) continue; // Skip if already in Golden Path

                // Query SQLite GraphService natively instead of reading the filesystem content again
                const dbNode = GraphService.db.nodes.get(issueId);
                if (dbNode && (dbNode.state === 'OPEN' || dbNode.properties?.state === 'OPEN') && !dbNode.properties?.labels?.includes('needs-re-triage')) {
                    const numericId = parseInt(issueId.replace('issue-', ''), 10) || 0;
                    openIssuesData.push({id: issueId, numericId, node: dbNode});
                }
            }

            openIssuesData.sort((a, b) => b.numericId - a.numericId);
            const latest5 = openIssuesData.slice(0, 5);
            if (latest5.length === 0) return '';

            let section = `\n## 📋 Latest Priority Backlog\n\nThe following open tickets represent the most recently created structural objectives.\n\n`;
            latest5.forEach((item, idx) => {
                const title     = item.node.properties?.title || item.node.properties?.name || item.node.name || 'Unknown Title';
                const labels    = item.node.properties?.labels || [];
                const labelTags = labels.length > 0 ? ' [\\`' + labels.join('\\`, \\`') + '\\`]' : '';
                section += `${idx + 1}. **${item.id}**${labelTags}\n   - *${title}*\n`;
            });
            return section;
        });

        handoffContent += `${focusV1Append}${currentFocusAppend}${staleAssignmentAppend}${silentThreadsAppend}${prStateAppend}${stallFindingsAppend}${backlogAppend}${markdownAppend}`;

        // Close the pre-read admission TOCTOU window at the publish boundary. The writer stamps its
        // projecting receipt before touching either live store; if that fingerprint moved during
        // this pass, discard the newly rendered artifacts and retain the prior handoff/route.
        const projectionRecheck = await Synthesizer.getCorpusProjectionAdmission();

        if (!projectionRecheck.admitted || projectionRecheck.fingerprint !== projectionAdmission.fingerprint) {
            const admission = projectionRecheck.admitted
                ? {
                    ...projectionRecheck,
                    admitted   : false,
                    fallback   : 'last-known-good',
                    reasonCode : 'projection-changed-during-read',
                    staleFacets: [...projectionRecheck.requiredFacets]
                }
                : projectionRecheck;

            logger.warn('[GoldenPathSynthesizer] Corpus projection moved during synthesis; preserving last-known-good artifacts.');

            return {
                status      : 'withheld',
                reasonCode  : 'corpus-projection-changed-during-read',
                wroteHandoff: false,
                admission
            }
        }

        const handoffFile = aiConfig.handoffFilePath;
        fs.mkdirSync(path.dirname(handoffFile), {recursive: true});
        fs.writeFileSync(handoffFile, handoffContent.trim() + '\n', 'utf-8');
        logger.info(`[GoldenPathSynthesizer] sandman_handoff.md freshly generated via Centralized Pipeline. Golden Path integrated.`);

        logger.info(`[GoldenPathSynthesizer] Mathematical Golden Path established. Anchored ${topNodes.length} strategic nodes to frontier.`);

        // Publish the typed route assembled BEFORE the renderer above — the same object the handoff
        // section rendered from, so the sidecar and the human artifact cannot describe different
        // routes. Consumers (AgentOrchestrator, the projection channel) read this instead of
        // reparsing the rendered Markdown.
        //
        // Every pass owns the CURRENT typed state: when this pass produced no typed route, a prior
        // pass's sidecar must not survive as an executable route. Absence is safe (consumers fail
        // open to zero directives); a stale route is not.
        const routeSidecarPath = path.join(path.dirname(handoffFile), 'computed-route.json');

        if (computedRoute) {
            try {
                fs.writeFileSync(routeSidecarPath, JSON.stringify(computedRoute, null, 2) + '\n', 'utf-8')
            } catch (writeError) {
                logger.warn(`[GoldenPathSynthesizer] Typed computed-route sidecar write failed; quarantining any prior route: ${writeError.message}`);
                Synthesizer.quarantineComputedRouteSidecar(routeSidecarPath)
            }
        } else {
            logger.warn('[GoldenPathSynthesizer] No typed computed-route this pass; quarantining any prior route sidecar.');
            Synthesizer.quarantineComputedRouteSidecar(routeSidecarPath)
        }

        return {
            ...(routeFailure || {status: 'completed'}),
            wroteHandoff    : true,
            selectedTopNodes: scoringStats.selectedTopNodes,
            prunedGuideEdges: scoringStats.prunedGuideEdges,
            scoringStats,
            computedRoute
        };
    }
}

export default Neo.setupClass(GoldenPathSynthesizer);
