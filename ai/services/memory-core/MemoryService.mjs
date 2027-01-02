import Base                                                                                                                                                                                                                                                                    from 'neo.mjs/src/core/Base.mjs';
import StorageRouter                                                                                                                                                                                                                                                           from './managers/StorageRouter.mjs';
import {CHANNEL_SEPARATION_NOTICE, assertOneOf, buildDegradedQueryResponse, buildInvalidTrustTierResponse, buildLeaseYieldFields, buildMemoryQueryWhere, buildUnavailableWriteVisibility, parsePositiveInt, projectBaseMemoryRow, projectClientProvenance, projectQueryScores} from './helpers/memoryReadProjection.mjs';
import {applyChromaFacetMetadata, buildFacetChromaWhere, composeFacetSearchText, extractMemoryFacets, matchesRequestedFacets, normalizeFacetFilter}                                                                                                                                                    from './helpers/memoryFacets.mjs';
import {describeInvalidSelectorAxes, matchBriefingSelectors, normalizeBriefingSelectors, resolvePreBriefLimit, resolveWalWorkspaceProvenance, scoreQueryTokenHits}                                                                                                                            from './helpers/briefingSelectors.mjs';
import {matchesLegacyTenant, resolveSharingPolicy}                                                                                                                                                                                                                             from './helpers/resolveSharingPolicy.mjs';
import {canonicalRawMemoryGraphId, RAW_MEMORY_NODE_LABEL}                                                                                                                                                                                                                      from './helpers/rawMemoryGraphIdentity.mjs';
import {queryMiniSummariesMap, queryPendingMiniSummaryIds, restoreTimedOutArchives}                                                                                                                                                                                            from './helpers/miniSummaryBacklog.mjs';
import crypto                                                                                                                                                                                                                                                                  from 'crypto';
import GraphService                                                                                                                                                                                                                                                            from './GraphService.mjs';
import logger                                                                                                                                                                                                                                                                  from '../../mcp/server/memory-core/logger.mjs';
import SessionService                                                                                                                                                                                                                                                          from './SessionService.mjs';
import {readTenantFamilyRosterSource}                                                                                                                                                                                                                                          from '../graph/tenantFamilyRoster.mjs';
import SummaryService                                                                                                                                                                                                                                                          from './SummaryService.mjs';
import TurnPresenceService                                                                                                                                                                                                                                                     from './TurnPresenceService.mjs';
import {withTimeout, WITH_TIMEOUT_CODE}                                                                                                                                                                                                                                        from './helpers/withTimeout.mjs';
import {OPENAI_COMPATIBLE_REQUEST_TIMEOUT_CODE, PROVIDER_TIMEOUT_CODE}                                                                                                                                                                                                         from '../../provider/createTimeoutError.mjs';

import {
    appendWalGraphProjectionMarker,
    appendWalMemory,
    classifyMemoryWalDrain,
    computeOldestPendingAgeMs,
    getMissingMemoryWalLeaves,
    pruneReconciledWalSegments,
    readPendingWalRecords,
    readWalMarkedIds
} from './helpers/memoryWalStore.mjs';

import {composeTurnDocumentText, formatTurnDocumentForRead, resolveTurnDocumentForRead}               from './helpers/turnDocumentText.mjs';
import {isCollectionQuarantined}                                                                      from './helpers/quarantineStore.mjs';
import {buildChatModel}                                                                               from '../../provider/buildChatModel.mjs';
import aiConfig                                                                                       from '../../mcp/server/memory-core/config.mjs';
import {readSecretCarrier}                                                                            from '../shared/secretCarrier.mjs';
import RequestContextService, {SHARED_USER_ID, normalizeUserId}                                       from '../../mcp/server/shared/services/RequestContextService.mjs';
import {TRUST_TIERS, TRUST_TIER_ORDER, TRUST_TIER_RANKS, isTrustTierAtLeast, resolveSummaryTrustTier} from '../../graph/trustTiers.mjs';
import {readSafeAgentIdentityNodes, resolveGraphNodeTrustTier}                                        from '../../graph/agentIdentityTrust.mjs';
import {normalizeAgentIdentityNodeId}                                                                 from '../../graph/normalizeAgentIdentityNodeId.mjs';

import {CONCEPT_EXPANSION_EDGE_TYPES, MEMORY_TERMINAL_EDGE_TYPES, enrichWithConceptWalk} from '../graph/conceptAnchoredRetrieval.mjs';
import {buildMemoryResolveCandidate}                                                     from './conceptWalkMemoryGate.mjs';
import MemoryCoreRecorderService                                                         from './MemoryCoreRecorderService.mjs';
import {redactReadFailure}                                                               from '../fleet/redactReadFailure.mjs';
import {CORPUS_GRAPH_ORIGIN, CORPUS_PROJECTION_CONSUMER, resolveCorpusProjectionAdmission} from '../graph/corpusProjectionContract.mjs';
import {readCorpusProjectionReceipt}                                                     from '../graph/corpusProjectionReceiptStore.mjs';
import {writerStamp}                                                                     from '../../daemons/wake/sunsetReceipt.mjs';
import {runWithProviderActivityContext}                                                  from '../shared/providerActivityLedger.mjs';

const CONTEXT_FRONTIER_PROJECTION_CACHE_MAX = 64;
const contextFrontierProjectionCache        = new Map();
const SHARING_POLICIES                      = ['private', 'team', 'legacy'];
const SQL_SET_ARCHIVE                       = "json_set(json_set(data, '$.properties.archivedAt', ?), '$.properties.archivedReason', ?)";
const SQL_CLEAR_ARCHIVE                     = "json_remove(data, '$.properties.archivedAt', '$.properties.archivedReason')";

/**
 * @summary Logs a service failure and returns a structured MemoryService error envelope.
 * @param {String} logContext Log label describing the failing operation.
 * @param {String} errorSummary Human-readable error title.
 * @param {String} code Machine-readable error code.
 * @param {Error} error Caught failure.
 * @returns {{error: String, message: String, code: String}}
 */
function buildLoggedErrorResponse(logContext, errorSummary, code, error) {
    logger.error(`[MemoryService] ${logContext}:`, error);
    return {error: errorSummary, message: error.message, code}
}

/**
 * @summary Projects the common recency turn fields shared by summary and full hydration passes.
 * Stored workspace provenance rides along when the row carries one (graph `properties.workspace` or
 * the pending-WAL record's workspace), so selector matching can judge ticket locality against each
 * turn's own workspace; rows without provenance keep the key absent and the caller's corpus-origin
 * fallback applies (legacy rows).
 * @param {Object} row Graph or pending WAL turn row.
 * @returns {{id: String, sessionId: String, timestamp: String, projectionPending: Boolean, workspace: String|undefined}}
 */
function projectRecentTurnBase(row) {
    const workspace = firstNonblankString(row.workspace);
    return {
        id               : row.id,
        sessionId        : row.sessionId,
        timestamp        : row.timestamp,
        ...(workspace ? {workspace} : {}),
        projectionPending: row.projectionPending === true
    }
}

/**
 * @summary Fetches one tenant-scoped summary document and metadata row for a graph neighbor's `semanticVectorId`.
 * @param {Object} collection Chroma summary collection.
 * @param {String} vectorId Neighbor `semanticVectorId`.
 * @param {String|undefined} userId Normalized tenant id, or undefined in single-tenant mode.
 * @returns {Promise<{content: String|null, metadata: Object|null}>}
 */
async function fetchNeighborSummaryDocument(collection, vectorId, userId) {
    // Filter by owner even on direct id lookup: a neighbor's semanticVectorId can point at another tenant's summary.
    const getArgs = {
              ids    : [vectorId],
              include: ['documents', 'metadatas'],
              ...(userId ? {where: {$or: [{userId}, {userId: SHARED_USER_ID}]}} : {})
          },
          result   = await collection.get(getArgs),
          metadata = result.metadatas ? result.metadatas[0] : null;

    return {
        content: formatTurnDocumentForRead(resolveTurnDocumentForRead({documents: result.documents, metadata})),
        metadata
    }
}

/**
 * @summary Builds a tenant-and-source-disjoint cache key for last-known-good Context Frontier views.
 * @param {Object} config Resolved corpus-projection config.
 * @param {Object} [options={}]
 * @param {'compact'|'full'} [options.projection='compact']
 * @param {Number} [options.neighborLimit=12]
 * @param {String[]} [options.types]
 * @returns {String}
 */
function getContextFrontierProjectionCacheKey(config, {projection = 'compact', neighborLimit = 12, types} = {}) {
    const userId = normalizeUserId(
        RequestContextService.getUserId() ?? RequestContextService.getAgentIdentityNodeId()
    ) || SHARED_USER_ID,
        typesKey = Array.isArray(types) && types.length > 0 ? [...types].sort().join(',') : '*';

    return `${userId}\u0000${config.sourceRepository}\u0000${config.sourceRef}\u0000${projection}\u0000${projection === 'compact' ? neighborLimit : 'all'}\u0000${typesKey}`
}

/**
 * @summary Retains one bounded tenant-safe last-known-good Context Frontier view.
 * @param {Map} cache Cache seam.
 * @param {String} key Tenant/source key.
 * @param {Object} value Current admitted view.
 * @returns {void}
 */
function rememberContextFrontierProjection(cache, key, value) {
    cache.delete(key);
    cache.set(key, structuredClone(value));

    while (cache.size > CONTEXT_FRONTIER_PROJECTION_CACHE_MAX) {
        cache.delete(cache.keys().next().value)
    }
}

/**
 * @summary Returns a typed withheld result or the tenant/source-matched last-known-good view.
 * @param {Object} options
 * @param {Object} options.admission Failed current admission.
 * @param {Map} options.cache Cache seam.
 * @param {String} options.cacheKey Tenant/source key.
 * @returns {Object}
 */
function buildContextFrontierProjectionFallback({admission, cache, cacheKey}) {
    const cached = cache.get(cacheKey);

    if (cached) {
        return {
            ...structuredClone(cached),
            projectionStatus   : 'last-known-good',
            projectionAdmission: admission
        }
    }

    return {
        _channelSeparation : CHANNEL_SEPARATION_NOTICE,
        status             : 'withheld',
        code               : 'CORPUS_PROJECTION_NOT_CURRENT',
        projectionStatus   : 'unavailable',
        projectionAdmission: admission
    }
}

/** @summary Converts a WAL record's numeric timestamp (`metadata.timestamp ?? record.timestamp`) to ISO-8601 or `null`. */
function walRecordTimestampIso(record) {
    const timestampMs = Number(record?.metadata?.timestamp ?? record?.timestamp);
    return Number.isFinite(timestampMs) ? new Date(timestampMs).toISOString() : null
}

/**
 * @summary Returns the first non-blank string across the candidate values, or `null` when every
 * candidate is absent, non-string, empty, or whitespace-only. Workspace provenance resolution uses
 * this so an empty/whitespace value at one level never masks a valid value at a later level and
 * never qualifies as provenance itself (the round-3 `??` chain let `''` mask a valid
 * `metadata.workspaceKey` and let `' '` block the corpus fallback while `''` did not).
 * @param {...*} candidates Candidate values in priority order.
 * @returns {String|null} First non-blank string (trimmed), or null.
 */
function firstNonblankString(...candidates) {
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate.trim();
        }
    }
    return null;
}

/**
 * `resolveWalWorkspaceProvenance` is imported from `./helpers/briefingSelectors.mjs` (see the
 * import below): ONE shared resolver for the pending recency overlay, the graph-projection drain,
 * AND the standalone SQLite row indexing (B2/B3 r6), so all three compile the exact same
 * record -> metadata -> stored-projection -> blank precedence instead of drifting apart.
 */

/**
 * The `add_memory` success message. Deliberately says ACCEPTED rather than "successfully added":
 * the previous wording answered "was it accepted?" while callers read it as "is it queryable?",
 * and an immediate read-back returning nothing then reads as data loss. It must also not swing the
 * other way — the write IS durable at this point, so nothing here may imply failure or partial
 * success. `visibility` on the same response carries the actionable half.
 * @type {String}
 */
export const MEMORY_ACCEPTED_MESSAGE = 'Memory accepted and durably logged to the write-ahead log; `query_recent_turns` returns it immediately, semantic recall waits for the embed drain (see `visibility`).';

/**
 * Response-side latency budgets for the `addMemory` disclosure stages. The WAL append is the
 * never-fail durability anchor — but the RESPONSE must never be held hostage by the derived
 * disclosure work that follows it: on a contended plane, an unbounded presence write or pending-WAL
 * scan can push an ACCEPTED save past the client's transport timeout — the caller then reads durable
 * success as `-32001` data loss, the exact misread the disclosure exists to prevent. Deliberately
 * module constants, not config leaves: they price a transport contract (client timeouts), not a
 * deployment choice. The aggregate budget includes bounded scheduling/logging overhead around the
 * two awaited stages; synchronous mailbox SQLite work is omitted rather than priced retrospectively.
 * @type {Number}
 */
const PRESENCE_TERMINAL_BUDGET_MS = 300;
const VISIBILITY_READ_BUDGET_MS   = 400;
const POST_WAL_RESPONSE_BUDGET_MS = 1_000;

/**
 * Re-exported from `./helpers/withTimeout.mjs` (moved there so `SessionService` can share it without
 * a `MemoryService` ⇄ `SessionService` import cycle). Kept exported here for back-compat with
 * existing importers.
 *
 * `WITH_TIMEOUT_CODE` travels with it deliberately: an importer that can reach the thrower but not its
 * identity has to hardcode the literal to classify a rejection, which is the silent-drift failure the
 * constant exists to remove.
 */
export {withTimeout,
        WITH_TIMEOUT_CODE};

/**
 * Label carried by the backfill's OUTER window rejection, shared by the wrapper that produces it and
 * the classifier that names it.
 *
 * `WITH_TIMEOUT_CODE` identifies the *code family*, not the instance — every `withTimeout` in the tree
 * sets it. Classifying on the code alone therefore labels ANY escaping wrapper rejection as
 * `timeout-outer`, including one from an unrelated nested wrapper that never involved this window; a
 * consumer would then widen a window that was not binding. The label is the instance discriminator, and
 * a single constant is what keeps the producer and the classifier from drifting apart silently.
 *
 * Module-private: both the wrapper that sets it and the classifier that reads it live here, and there is
 * no external consumer. Exporting it would publish a contract nothing depends on — and a public label is
 * a thing future code could match on instead of asking this module, which is the coupling the single
 * constant exists to avoid.
 * @type {String}
 */
const MINI_SUMMARY_OUTER_LABEL = 'miniSummary backfill summarize';

/**
 * @summary Whether a former login confers its renamed identity's trust tier.
 * Requires an open SQLite graph database handle so former-login aliases can be resolved.
 * @returns {Boolean}
 */
function formerLoginsConferTrust() {
    const db = GraphService.db?.storage?.db;
    return Boolean(db && typeof db.prepare === 'function' && db.open !== false);
}

/**
 * @summary Service for handling adding, listing, and querying agent memories.
 *
 * This service acts as the primary interface for interacting with the 'memories' collection in ChromaDB.
 * It handles the creation of new memory entries (including embedding generation), retrieving memories by session,
 * and performing semantic searches to find relevant past interactions.
 *
 * **Multi-tenant isolation:** When a request arrives via Streamable HTTP with a valid OIDC Bearer
 * token, `RequestContextService.getUserId()` returns the authenticated user's identifier
 * (derived from the token's `preferred_username` / `sub` claim). Writes (`addMemory`) tag
 * ChromaDB metadata with that `userId`; reads (`listMemories`, `queryMemories`, and the
 * graph-bridged summary fetches inside `getContextFrontier` and `preBriefSession`) apply a
 * `where: {userId}` filter so tenants only see their own data. In stdio transport mode no
 * request context is active, `getUserId()` returns `undefined`, and writes + reads fall through
 * unchanged — single-tenant backward-compat. Team/private sharing policy controls whether reads
 * include only caller-owned records, team-shared records, or legacy untagged data.
 *
 * @class Neo.ai.services.memory-core.MemoryService
 * @extends Neo.core.Base
 * @singleton
 * @see Neo.ai.mcp.server.shared.services.RequestContextService
 */
class MemoryService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.memory-core.MemoryService'
         * @protected
         */
        className: 'Neo.ai.services.memory-core.MemoryService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    static trustTierRanks = TRUST_TIER_RANKS

    static maxTrustTierRank = TRUST_TIER_ORDER.length - 1

    /**
     * @summary Resolves a summary row's provenance trust tier from source-memory metadata.
     *
     * `getContextFrontier()` hydrates session summaries, not raw memories. Summaries are
     * derived content, so their ranking tier is the most restrictive source-memory tier
     * stamped by `SessionService`.
     *
     * @param {Object} metadata Chroma summary metadata row.
     * @returns {String} Trust tier, or `unclassified` for pre-provenance summaries.
     */
    static resolveSummaryTrustTier(metadata) {
        return resolveSummaryTrustTier(metadata);
    }

    /**
     * @summary Converts a provenance trust tier into a multiplier for frontier result ranking.
     *
     * Higher-trust tiers remain closer to the graph topology weight. Lower/unclassified tiers
     * are still returned, but rank behind equally weighted higher-trust contexts.
     *
     * @param {String} trustTier Resolved provenance trust tier.
     * @returns {Number} Weight multiplier in the range `(0, 1]`.
     */
    static getFrontierTrustWeight(trustTier) {
        const rank = this.trustTierRanks.get(trustTier) ?? this.maxTrustTierRank;

        return Number(((this.maxTrustTierRank - rank + 1) / (this.maxTrustTierRank + 1)).toFixed(6));
    }

    /**
     * @summary Resolves a raw memory row's provenance trust tier from live `AgentIdentity` graph nodes.
     *
     * Reads `GraphService.db?.storage?.db` via {@link resolveGraphNodeTrustTier}; never falls back
     * to a static roster file. Unseeded or unreachable graphs return `unclassified`.
     *
     * While selection by subject is dormant, a `formerLogins` spelling resolves to its renamed
     * identity ahead of a reclaimed node. Once the cutover activates it (or when activation
     * cannot be read), only exact node matches resolve and former spellings confer no tier.
     *
     * @param {Object} metadata Chroma metadata row.
     * @param {Object} [trustContext] Optional per-query pre-read identity snapshot `{nodes, confersFormer}`.
     * @returns {String} Trust tier, or `unclassified` when no matching graph node exists.
     */
    static resolveMemoryTrustTier(metadata, trustContext = null) {
        const rawId = typeof metadata?.agentIdentity === 'string' ? metadata.agentIdentity.trim() : '';

        if (!rawId) {
            return TRUST_TIERS.UNCLASSIFIED;
        }

        const
            nodes         = Array.isArray(trustContext?.nodes) ? trustContext.nodes : null,
            confersFormer = typeof trustContext?.confersFormer === 'boolean' ? trustContext.confersFormer : formerLoginsConferTrust();

        return resolveGraphNodeTrustTier(nodes ? null : GraphService.db?.storage?.db, rawId, {
            allowFormerLogins : confersFormer,
            preferFormerLogins: confersFormer,
            nodes
        });
    }

    /**
     * @summary Returns true when a row satisfies the optional minimum trust threshold.
     * @param {Object} metadata Chroma metadata row.
     * @param {String|undefined} minTrustTier Optional minimum accepted trust tier.
     * @param {Object} [trustContext] Optional per-query pre-read identity snapshot `{nodes, confersFormer}`.
     * @returns {Boolean}
     */
    static matchesMinTrustTier(metadata, minTrustTier, trustContext = null) {
        return !minTrustTier || isTrustTierAtLeast(this.resolveMemoryTrustTier(metadata, trustContext), minTrustTier);
    }

    /**
     * @summary Starts MemoryService without awaiting graph/vector storage readiness.
     *
     * `add_memory` acceptance is the local WAL. GraphService/StorageRouter work is reached only by
     * read/query/projection paths, so startup degradation there must not make the mandatory turn-save
     * tool unavailable before it can append its WAL row.
     * @returns {Promise<void>}
     */
    async initAsync() {
        await super.initAsync();
    }

    /**
     * Triggered once this singleton reaches its ready state (after `initAsync` resolves).
     *
     * The hosted graph-projection drain loop is a perpetual background process, NOT mandatory
     * startup work, so it is started here rather than inside `initAsync` (which `Neo.core.Base`
     * reserves for awaited startup that gates `isReady`). It is skipped under `unitTestMode` so
     * unit specs importing this singleton stay hermetic — no live drain interval and no
     * real-WAL-dir startup drain.
     * @param {Boolean} value
     * @param {Boolean} oldValue
     * @protected
     */
    afterSetIsReady(value, oldValue) {
        super.afterSetIsReady(value, oldValue);

        if (value && !Neo.config.unitTestMode) {
            this._startGraphProjectionDrainLoop()
        }
    }

    /**
     * Clears the hosted graph-projection drain interval and any in-flight projection retry timers
     * on teardown, so neither fires against a torn-down singleton.
     * @override
     */
    destroy() {
        this._clearGraphProjectionTimers();
        super.destroy()
    }

    /**
     * @summary Persists an authored diary entry for future sessions with the existing per-turn save protocol.
     *
     * The caller summarizes context, explains consequential choices using their deciding evidence
     * or tradeoffs, and records lessons, uncertainty, outcomes and continuation. Detailed receipts
     * stay in referenced artifacts; a simple turn can have a short entry.
     *
     * The protocol-mandated per-turn save is engineered to
     * never fail or stall **on the embed**, once the `memoryWal` config block is present
     * (an absent block — a stale materialized overlay — returns a caught, actionable envelope).
     *
     * Write order is the contract:
     * 1. **Config + validation gates** — the stale-overlay guard and the corruption-class
     *    rejection (empty / whitespace-only / below-`memoryWal.minFieldLength` fields) are the
     *    only deliberate error envelopes; everything after them is never-fail.
     * 2. **Durable JSONL write-ahead append** — the full payload lands on local disk first, so a
     *    crash or embed failure never loses the turn.
     * 3. **Asynchronous graph projection** — the `AGENT_MEMORY` node + edges are derived from the
     *    accepted WAL record and must never veto the turn save. `queryRecentTurns` overlays pending
     *    WAL records until projection catches up, preserving read-after-write recency without making
     *    SQLite graph availability part of the acceptance gate.
     * 4. **No embed on this path.** The model-dependent Chroma `collection.add` is owned entirely
     *    by the orchestrator-managed embed daemon (`ai/daemons/embed/daemon.mjs`), which drains the
     *    WAL with retry/backoff and marks records reconciled. Until a record is drained, the WAL
     *    pending-overlay keeps recency recall content-complete. Embed/Chroma contention therefore
     *    cannot fail, block, or even touch this tool.
     *
     * When the MCP transport has resolved a real `AgentIdentity`, the write stamps both the
     * Chroma metadata (`agentIdentity`) and a graph `AUTHORED_BY` edge. Fallback-only identities
     * remain scalar metadata so single-tenant and unseeded callers do not create edges to nodes
     * that do not exist.
     *
     * @param {Object} options
     * @param {String} options.prompt          Summarized task context, intended outcome and constraints.
     * @param {String} options.response        Outcomes, artifact references and continuation.
     * @param {String} options.decisionContext Decisions made in the turn, each paired with its deciding fact or source reference, plus what stays open.
     * @param {String} [options.sessionId] The ID of the session this memory belongs to. If omitted, resolves from the request-bound `Mcp-Session-Id` header when present.
     * @param {String} [options.agent]   The agent profile (e.g. 'antigravity').
     * @param {String} [options.model]   The model name (e.g. 'gemini-3.1-pro').
     * @param {Number} [options.amountToolCalls] The number of tool calls executed during the turn.
     * @param {Array|String} [options.toolsUsed] Descriptions or array of tools used.
     * @param {String[]} [options.decisions] Optional list of structured decisions made in this turn.
     * @param {String[]} [options.failures] Optional list of structured failures or dead ends encountered.
     * @param {String[]} [options.artifacts] Optional list of file paths, ticket IDs, or artifacts touched.
     * @param {String} [options.writerKey] The writer key the seat's harness hook stamps, stored on the node.
     * @param {String} [options.writerTurn] The turn id the same hook stamps. Stored on the node, and named
     *   by the turn-presence terminal, so the save closes its own turn rather than the seat's newest interval.
     * @returns {Promise<{id: String, sessionId: String, timestamp: String, message: String,
     *     visibility: Object, mailbox: null, stageTimings: {walMs: Number, mailboxMs: null,
     *     mailboxTerminal: 'omitted', mailboxReason: 'synchronous-query-outside-accepted-write-contract',
     *     presenceMs: Number, presenceTerminal: 'completed'|'deferred'|'failed',
     *     presenceReason: String|null|undefined, visibilityMs: Number,
     *     postWalMs: Number, postWalBudgetMs: Number}}>} Memory-write confirmation. `mailbox` is
     *     deliberately `null`: its synchronous SQLite enrichment is outside the accepted-write
     *     latency contract, and callers use `list_messages` for the authoritative mailbox read.
     *     `stageTimings` names the omission and reports the bounded post-WAL disclosure stages.
     */
    async addMemory({prompt, response, decisionContext, sessionId, agent, model, amountToolCalls, toolsUsed, decisions, failures, artifacts, writerKey, writerTurn}) {
        // Stale-overlay guard (caught + actionable): the gitignored config.mjs is a MATERIALIZED
        // template copy, so on a clone predating the memoryWal block these leaves resolve
        // undefined — and the validation gate's minFieldLength read below was an UNCAUGHT
        // TypeError on every save. Fail loud and name the fix; never fabricate a default
        // dir/minFieldLength here (the config template owns defaults; a hidden fallback
        // would silently split the WAL across directories).
        const missingLeaves = getMissingMemoryWalLeaves(aiConfig.memoryWal, ['dir', 'minFieldLength', 'retentionLimit']);
        if (missingLeaves.length > 0) {
            return {
                error  : 'Failed to add memory',
                message: `memoryWal config leaves missing: ${missingLeaves.join(', ')} — sync the memoryWal block from config.template.mjs into the local config.mjs (node ai/scripts/setup/initServerConfigs.mjs --migrate-config) and restart memory-core.`,
                code   : 'MEMORY_ADD_ERROR'
            };
        }

        try {
            // The validation gate is a deliberate rejection — the ONE path that intentionally
            // returns a validation envelope. Living inside the try keeps enveloping uniform:
            // anything unexpected it throws still surfaces as MEMORY_ADD_ERROR, never uncaught.
            const invalidFields = this.getInvalidMemoryFields({prompt, decisionContext, response});
            if (invalidFields.length > 0) {
                return {
                    error  : 'Invalid memory payload',
                    message: `Rejected empty/below-minimum field(s): ${invalidFields.join(', ')}. The per-turn save must carry the turn's real content — empty fields are the corrupted-memory class.`,
                    code   : 'MEMORY_VALIDATION_ERROR'
                };
            }

            const combinedText = composeTurnDocumentText({prompt, thought: decisionContext, response});
            const now          = Date.now();
            const timestamp    = new Date(now).toISOString();
            const memoryId     = crypto.randomUUID();

            if (!sessionId) {
                sessionId = SessionService.currentSessionId;
            }

            const metadata = {
                prompt,
                response,
                thought: decisionContext,
                sessionId,
                // Deliberate dual timestamp representation: Chroma metadata.timestamp = epoch-ms
                // (numeric where-range filtering); the graph row's properties.timestamp below =
                // ISO string (drives validateSessionForResume.lastActivityAt).
                timestamp: now,
                type     : 'agent-interaction'
            };

            // Tenant-isolation tag: present only when a request context was established
            // by the Streamable HTTP transport layer. In stdio mode it is absent — single-tenant fallthrough.
            const requestIdentity   = RequestContextService.getAgentIdentityNodeId();
            const userId            = normalizeUserId(RequestContextService.getUserId());
            const canonicalIdentity = normalizeAgentIdentityNodeId(requestIdentity || userId || agent);

            if (userId) metadata.userId = userId;
            if (canonicalIdentity) metadata.agentIdentity = canonicalIdentity;

            if (agent) metadata.agent = agent;
            if (model) metadata.model = model;
            if (amountToolCalls !== undefined) metadata.amountToolCalls = amountToolCalls;
            if (toolsUsed !== undefined) {
                metadata.toolsUsed = typeof toolsUsed === 'string' ? toolsUsed : JSON.stringify(toolsUsed);
            }
            applyChromaFacetMetadata(metadata, {decisions, failures, artifacts});

            // 1. Durable write-ahead append: full payload to local disk BEFORE any
            //    model-dependent work. This is the never-fail anchor — once this returns, the turn
            //    survives a crash, an embed failure, or a Chroma outage. The embed used to be
            //    awaited here, which also lost the graph node below whenever it threw.
            const walDir = aiConfig.memoryWal.dir;

            // 2. Schedule the Native Edge Graph projection from the accepted WAL record. This is
            //    derived work: graph contention/unavailability must not reject the mandatory
            //    add_memory save once the WAL append has succeeded. Recency reads merge pending WAL
            //    rows until the graph projection catches up.
            const stamp            = writerStamp({writerKey, writerTurn});
            const memoryProperties = {
                ...(canonicalIdentity ? { agentIdentity: canonicalIdentity } : {}),
                ...(userId ? { userId } : {}),
                sessionId,
                timestamp,
                ...stamp
            };
            const stageTimings = {};
            const walStartedAt = Date.now();

            const {segmentKey} = await appendWalMemory(
                {
                    id                    : memoryId,
                    timestamp             : now,
                    metadata,
                    document              : combinedText,
                    graphProjectionVersion: 1,
                    graphProjection       : {
                        requestIdentity,
                        memoryProperties
                    }
                },
                {dir: walDir, planeId: aiConfig.plane.id}
            );

            stageTimings.walMs = Date.now() - walStartedAt;
            SessionService.noteSessionWrite(sessionId);
            const postWalStartedAt = Date.now();

            this._scheduleMemoryGraphProjection({
                memoryId,
                timestamp,
                sessionId,
                segmentKey,
                walDir,
                requestIdentity,
                memoryProperties
            });

            // 3. WAL retention (write-side, best-effort): bound the reconciled-segment count on
            //    each append. Never prunes a segment holding a pending record, never fails the save.
            //    The embed itself no longer runs here — the orchestrator-managed embed daemon
            //    (`ai/daemons/embed/daemon.mjs`) drains pending records with retry/backoff; the
            //    WAL pending-overlay keeps recency recall content-complete in the meantime.
            pruneReconciledWalSegments({
                dir             : walDir,
                retentionLimit  : aiConfig.memoryWal.retentionLimit,
                activeSegmentKey: segmentKey
            }).catch(() => {});

            // The per-turn miniSummary is NOT generated inline: that fired a chat-model call on every
            // memory write, in parallel with the orchestrator's exclusive-heavy tasks — starving the
            // model of an idle window. The AGENT_MEMORY node is already projected by
            // `_projectMemoryToGraph` (with a null miniSummary); the scheduled `backfillMiniSummaries`
            // pass enriches it under the heavy lease. Model inference stays orchestrator-driven.

            // 5. Mailbox enrichment is deliberately OUTSIDE this response. Its direct better-sqlite3
            //    CTE is synchronous: no timeout can interrupt the first slow call after WAL acceptance,
            //    and a retrospective cooldown cannot bound the request that paid it. Honest omission is
            //    safer than making a durable save wait for a convenience signal. `list_messages` remains
            //    the authoritative read and a future bounded/cached producer may restore enrichment.
            const mailbox = null;

            stageTimings.mailboxMs       = null;
            stageTimings.mailboxTerminal = 'omitted';
            stageTimings.mailboxReason   = 'synchronous-query-outside-accepted-write-contract';

            // 6. Completed-turn terminal proof: closes the active turn-presence interval when
            //    add_memory succeeds, but never makes add_memory the liveness primary or a failure
            //    dependency. If graph/presence is degraded, the WAL save remains successful.
            const presenceStartedAt = Date.now();
            try {
                // Pre-attach the late-failure handler BEFORE racing: on a budget overrun the
                // original write keeps running fire-and-forget (the terminal still lands, late)
                // and its own catch prevents an unhandled rejection.
                // `recordTurnPresence` is SYNCHRONOUS — it returns the persisted payload, not a
                // promise. Calling `.catch()` on that object threw `presenceWrite.catch is not a
                // function` inside this try on every single save, which is why the disposition read
                // a constant `failed` while the terminal itself landed correctly: the write already
                // completed on the line above. Deferring through `then` makes the value a real
                // thenable AND converts a synchronous throw into a rejection this block can classify.
                const presenceWrite = Promise.resolve().then(() => TurnPresenceService.recordTurnPresence({
                    action  : 'terminal',
                    source  : 'add_memory',
                    closedBy: memoryId,
                    ...(stamp.writerTurn ? {turnId: stamp.writerTurn} : {})
                }));
                presenceWrite.catch(error => logger.warn(`[MemoryService] Late turn-presence terminal failed (non-fatal): ${error.message}`));

                await withTimeout(presenceWrite, PRESENCE_TERMINAL_BUDGET_MS, 'add_memory presence terminal');
                stageTimings.presenceTerminal = 'completed';
            } catch (error) {
                stageTimings.presenceTerminal = error.code === WITH_TIMEOUT_CODE ? 'deferred' : 'failed';

                // The outcome alone is not diagnosable. A constant `failed` beside a server-only
                // warn cost multiple seats days of blind sampling, because the one client surface
                // that carries service logs could not slice back far enough on a chatty plane.
                // Carrying the sanitized reason to the caller makes the NEXT occurrence of this
                // class self-diagnosing. Reuses the shared reduction rather than growing a fourth
                // private copy — its order is load-bearing: collapse, redact, and only then bound,
                // because a replacement can outgrow its match.
                stageTimings.presenceReason = redactReadFailure(error);

                logger.warn(`[MemoryService] Turn presence terminalization ${stageTimings.presenceTerminal} (non-fatal): ${error.message}`);
            }
            stageTimings.presenceMs = Date.now() - presenceStartedAt;

            // 7. Disclose acceptance PLUS which read families can already see it.
            //
            // The old response was `message: "Memory successfully added"` and nothing else. That
            // sentence is true — the WAL append above makes the write durable — and it answers
            // "was it accepted?" while a caller is asking "can I rely on it?". A caller checking the
            // second question with a SEMANTIC read gets nothing back while the embed drain is
            // pending, and reads that as DATA LOSS. On a live deployment that cost a team three
            // sessions and wrote a phantom outage into their own corpus as durable history.
            //
            // The failure direction is what makes it expensive: a caller who assumes immediate
            // semantic visibility concludes the write vanished, which is the most alarming available
            // wrong answer and the one most likely to trigger a redeploy — which really does destroy
            // the corpus. So the disclosure has to be structured, not just prose: an agent branches
            // on fields, and a caveat it has to read is a caveat it can skip.
            //
            // It must also not over-correct. Telling a caller "not queryable" full stop would send
            // them away from `query_recent_turns`, which returns this write immediately — trading one
            // wrong conclusion for its mirror image. Hence per-axis fields rather than one boolean.
            const visibilityStartedAt = Date.now();
            const visibility          = await withTimeout(
                this.describeWriteVisibility({memoryId, walDir, segmentKey}),
                VISIBILITY_READ_BUDGET_MS,
                'add_memory visibility read'
            ).catch(error => {
                logger.warn(`[MemoryService] Write-visibility read ${error.code === WITH_TIMEOUT_CODE ? 'over budget' : 'failed'} (non-fatal): ${error.message}`);
                return buildUnavailableWriteVisibility(true);
            });
            stageTimings.visibilityMs    = Date.now() - visibilityStartedAt;
            stageTimings.postWalMs       = Date.now() - postWalStartedAt;
            stageTimings.postWalBudgetMs = POST_WAL_RESPONSE_BUDGET_MS;

            return {id: memoryId, sessionId, timestamp, message: MEMORY_ACCEPTED_MESSAGE, visibility, mailbox, stageTimings};
        } catch (error) {
            // Reaches here only for WAL acceptance or validation-adjacent failures. Graph
            // projection, embed, and every model-dependent step are off this path by construction.
            return buildLoggedErrorResponse('Error adding memory', 'Failed to add memory', 'MEMORY_ADD_ERROR', error);
        }
    }

    /**
     * @summary Schedules best-effort graph projection for a WAL-accepted memory.
     *
     * The mandatory durability contract ends at the WAL append. Graph rows and provenance edges are
     * derived projection work, so they are deliberately moved behind the acceptance boundary; any
     * graph failure is logged while the WAL row remains visible as projection-pending rather than
     * surfacing as an `add_memory` error envelope.
     *
     * @param {Object} options
     * @param {String} options.memoryId
     * @param {String} options.timestamp ISO timestamp.
     * @param {String} options.sessionId
     * @param {String} options.segmentKey WAL segment key.
     * @param {String} options.walDir WAL directory.
     * @param {String|undefined} options.requestIdentity Bound AgentIdentity, when present.
     * @param {Object} options.memoryProperties Graph properties derived from the WAL metadata.
     * @param {Number} [attempt=1] Current bounded retry attempt.
     * @returns {void}
     * @private
     */
    /**
     * @summary Reports the memory WAL embed-drain backlog, so "is my write semantically searchable
     * yet?" is answerable.
     *
     * The disclosure on `add_memory` tells a caller SEMANTIC queryability is deferred; this is what
     * they poll to find out when it is not. Shipping the disclosure without this would just relocate
     * the uncertainty — an honest caveat with no instrument behind it leaves the caller exactly as
     * stuck, and still guessing.
     *
     * Scoped to the embed axis on purpose. Recency recall (`query_recent_turns`) is served from the
     * WAL overlay and never waits on this backlog, so a non-zero depth here does NOT mean recent
     * turns are unreadable.
     *
     * Measured only, for the same reason as the per-write disclosure: no drain cadence exists to
     * derive an ETA from, so this reports depth and age and declines to predict.
     *
     * @returns {Promise<Object>}
     */
    async describeDrainState() {
        const stallThresholdMs = aiConfig.memoryWal.embedDrainStallThresholdMs;

        try {
            const pending            = await readPendingWalRecords({dir: aiConfig.memoryWal.dir}),
                  oldestPendingAgeMs = computeOldestPendingAgeMs(pending);

            return {
                observable: true,
                state     : classifyMemoryWalDrain({
                    observable       : true,
                    pendingDrainDepth: pending.length,
                    oldestPendingAgeMs,
                    stallThresholdMs
                }),
                stallThresholdMs,
                pendingDrainDepth : pending.length,
                oldestPendingAgeMs,
                // Zero pending is the ONLY state that means every accepted write is SEMANTICALLY
                // queryable, and it is stated positively so a caller does not have to infer it from an
                // absent field. Named for the axis: recency recall never waits on this backlog, so an
                // unqualified `allWritesQueryable` would understate what already works.
                allWritesSemanticallyQueryable: pending.length === 0
            }
        } catch (error) {
            logger.warn(`[MemoryService] Drain-state read degraded (non-fatal): ${error.message}`);

            // Says it could not measure rather than reporting a reassuring zero. A drain read that
            // fails is not an empty backlog, and reporting 0 here would recreate the original defect
            // one layer up: a caller trusting a number that means "unknown".
            return {
                observable                    : false,
                state                         : classifyMemoryWalDrain({observable: false}),
                stallThresholdMs,
                pendingDrainDepth             : null,
                oldestPendingAgeMs            : null,
                allWritesSemanticallyQueryable: null
            }
        }
    }

    /**
     * @summary Describes which read families can see a just-accepted write, and how far behind the
     * deferred one is.
     *
     * ## Why the axis is named rather than a bare `queryable`
     *
     * "Queryable" is not one property. Two independent reconciliation streams sit behind this write,
     * and only one of them delays a read:
     *
     * - **Recency (`query_recent_turns`) is immediate.** Graph projection is derived work after WAL
     *   acceptance, and `readPendingRecencyRows` overlays graph-pending WAL rows while it catches up,
     *   with `readPendingWalRecords` hydrating content Chroma does not have yet. So the row AND its
     *   content are served from the WAL from the moment the append returns.
     * - **Semantic recall (`query_raw_memories`) waits.** Vector search needs the embedding; there is
     *   no overlay that can substitute for one.
     *
     * An earlier revision of this method reported a single `queryable: false`. That claim is FALSE for
     * recency and would push a caller toward the mirror-image of the bug this disclosure exists to
     * prevent: instead of concluding the write vanished, they would conclude it is unreadable when
     * `query_recent_turns` would have returned it. The repository's own `AC3: with the embed down, a
     * just-written turn is immediately recency-visible` fixture was green while that prose shipped —
     * a passing positive control contradicting the documentation is the documentation's falsifier.
     *
     * ## Why the state is derived from a marker read
     *
     * `semanticQueryable` comes from `readWalMarkedIds` — a POSITIVE observation that this record's
     * embed marker exists — not from its absence in the pending set. Absence is ambiguous (reconciled
     * OR not present at all) and would fail open. It also keeps the envelope self-consistent: the
     * embed daemon can win the race between the append and this read, and the previous revision then
     * returned `state: 'deferred'` alongside `pendingDrainDepth: 0`, which cannot both be true.
     *
     * `thisWritePending` is the strict inverse of `semanticQueryable`, derived from that same single
     * observation, so the two can never drift apart into a contradiction.
     *
     * `pendingDrainDepth` is deliberately a SEPARATE proposition from this write's own state: the
     * backlog can be non-empty while this particular write has reconciled. Collapsing them is the
     * conflation this method exists to avoid.
     *
     * There is deliberately no `expectedVisibleBy`: the embed drain has no cadence leaf and the daemon
     * exposes no interval, so any ETA would be a plausible number with nothing behind it — the exact
     * class of value this disclosure exists to eliminate.
     *
     * Fails soft: this is a disclosure attached to an already-successful durable write, so a WAL read
     * problem must degrade the disclosure rather than turn a successful save into an error. That is
     * the one place a soft failure is correct here, and it is scoped to a filesystem read.
     *
     * @param {Object} options
     * @param {String} options.memoryId Id of the write just accepted.
     * @param {String} options.walDir Resolved WAL directory.
     * @param {String} options.segmentKey Segment the write was appended to; scopes the marker read.
     * @returns {Promise<Object>}
     */
    async describeWriteVisibility({memoryId, walDir, segmentKey}) {
        try {
            const marked     = await readWalMarkedIds({dir: walDir, segmentKey}),
                  reconciled = marked.has(memoryId),
                  pending    = await readPendingWalRecords({dir: walDir});

            return {
                // Immediate, and stated positively so a caller does not infer unavailability from an
                // absent field. The WAL overlay serves this read the moment the append returns.
                recencyQueryable  : true,
                semanticQueryable : reconciled,
                state             : reconciled ? 'reconciled' : 'embed-deferred',
                pendingDrainDepth : pending.length,
                oldestPendingAgeMs: computeOldestPendingAgeMs(pending),
                thisWritePending  : !reconciled,
                hint              : reconciled
                    ? 'Reconciled: both `query_recent_turns` and semantic recall return this write.'
                    : '`query_recent_turns` returns this write NOW. Semantic recall (`query_raw_memories`) needs the embed drain — poll `healthcheck` for `memoryWalDrain` rather than retrying the write, which duplicates it without making the first one visible sooner.'
            }
        } catch (error) {
            logger.warn(`[MemoryService] Write-visibility disclosure degraded (non-fatal): ${error.message}`);
            return buildUnavailableWriteVisibility();
        }
    }

    _scheduleMemoryGraphProjection(options, attempt = 1) {
        // Read the reactive AiConfig leaves at the use site (re-read per retry attempt) so a runtime
        // healing-mutation (recovery actuator setData) is reflected — never captured at module load.
        const me          = this,
              maxAttempts = aiConfig.memoryService.graphProjectionMaxAttempts,
              delayMs     = attempt === 1
                  ? 0
                  : Math.min(aiConfig.memoryService.graphProjectionRetryBaseMs * 2 ** (attempt - 2), aiConfig.memoryService.graphProjectionRetryMaxMs);

        me.graphProjectionRetryTimers ??= new Set();

        const timer = setTimeout(async () => {
            me.graphProjectionRetryTimers.delete(timer);

            try {
                await MemoryCoreRecorderService.trackJob('memory-graph-projection', () => me._projectMemoryToGraph(options));
            } catch (error) {
                if (attempt < maxAttempts) {
                    logger.warn(`[MemoryService] Deferred graph projection failed for ${options.memoryId} (attempt ${attempt}/${maxAttempts}); retrying: ${error.message}`);
                    me._scheduleMemoryGraphProjection(options, attempt + 1);
                    return;
                }

                logger.warn(`[MemoryService] Deferred graph projection failed for ${options.memoryId} after ${maxAttempts} attempts; WAL row remains projection-pending: ${error.message}`);
            }
        }, delayMs);

        // Track + unref the retry timer: destroy() must cancel in-flight retries (they would
        // otherwise fire against a torn-down singleton), and a one-shot CLI add_memory must be able
        // to exit without the backoff chain holding the event loop open.
        timer.unref?.();
        me.graphProjectionRetryTimers.add(timer)
    }

    /**
     * @summary Projects one WAL-accepted memory into the Native Edge Graph.
     * @param {Object} options
     * @param {String} options.memoryId
     * @param {String} options.timestamp ISO timestamp.
     * @param {String} options.sessionId
     * @param {String} options.segmentKey WAL segment key.
     * @param {String} options.walDir WAL directory.
     * @param {String|undefined} options.requestIdentity Bound AgentIdentity, when present.
     * @param {Object} options.memoryProperties Graph properties derived from the WAL metadata.
     * @returns {Promise<void>}
     * @private
     */
    async _projectMemoryToGraph({memoryId, timestamp, sessionId, segmentKey, walDir, requestIdentity, memoryProperties}) {
        const graphNodeId = canonicalRawMemoryGraphId(memoryId);

        GraphService.upsertNode({
            id              : graphNodeId,
            type            : RAW_MEMORY_NODE_LABEL,
            name            : `Memory: ${timestamp}`,
            description     : `Turn diary entry inside session ${sessionId}.`,
            semanticVectorId: graphNodeId,
            // Archive-aware: a tombstone set while this record was graph-pending (the projection-lag
            // window) is replayed onto the node here, so a deferred projection cannot reintroduce an
            // archived row un-tombstoned. See _withArchiveState + the durable ARCHIVED_AGENT_IDENTITY marker.
            properties: this._withArchiveState(memoryProperties)
        });

        // Stamp write-time provenance when the transport resolved a real AgentIdentity.
        // Fallback-only identities remain scalar metadata so single-tenant/unseeded callers
        // keep working without hallucinated graph edges to nodes that do not exist.
        if (requestIdentity) {
            GraphService.linkNodes(graphNodeId, requestIdentity, 'AUTHORED_BY', 1.0, {
                timestamp,
                userId      : normalizeUserId(requestIdentity),
                sharedEntity: true
            });
        }

        // Link this memory dynamically to the active context frontier.
        GraphService.linkNodes('frontier', graphNodeId, 'SPAWNED_MEMORY', 0.8);

        await appendWalGraphProjectionMarker({id: graphNodeId, segmentKey}, {dir: walDir});
    }

    /**
     * @summary Starts the hosted graph-projection drain loop.
     *
     * This is the cloud-safe backstop for WAL-accepted rows whose immediate bounded retry exhausted
     * or whose process restarted before projection completed. It mirrors the embed daemon's durable
     * WAL-reconcile shape without requiring a separate local orchestrator process.
     *
     * @returns {void}
     * @private
     */
    _startGraphProjectionDrainLoop() {
        if (this.graphProjectionDrainTimer) return;

        const runDrain = label => MemoryCoreRecorderService
            .trackJob('graph-projection-drain', () => this.drainPendingGraphProjections())
            .catch(error => logger.warn(`[MemoryService] graph projection ${label} failed: ${error.message}`));

        runDrain('startup drain');
        this.graphProjectionDrainTimer = setInterval(() => runDrain('drain'), aiConfig.memoryService.graphProjectionDrainIntervalMs);
        this.graphProjectionDrainTimer.unref?.();
    }

    /**
     * @summary Stops the drain interval and cancels in-flight projection retry timers.
     *
     * Invoked by `destroy()`; kept as its own method so the teardown is unit-testable without
     * tearing down the shared singleton.
     * @returns {void}
     * @private
     */
    _clearGraphProjectionTimers() {
        const me = this;

        if (me.graphProjectionDrainTimer) {
            clearInterval(me.graphProjectionDrainTimer);
            me.graphProjectionDrainTimer = null;
        }

        me.graphProjectionRetryTimers?.forEach(timer => clearTimeout(timer));
        me.graphProjectionRetryTimers?.clear()
    }

    /**
     * @summary Reconciles graph-pending WAL records into the Native Edge Graph.
     * @param {Object} [options]
     * @param {String[]} [options.ids] Optional targeted records.
     * @param {Number} [options.limit] Maximum pending records to process.
     * @returns {Promise<{pending: Number, projected: Number, failed: Number}>}
     */
    async drainPendingGraphProjections({ids, limit = aiConfig.memoryWal.batchSize} = {}) {
        const records = await readPendingWalRecords({
            dir       : aiConfig.memoryWal.dir,
            ids,
            limit,
            markerType: 'graph'
        });
        const summary = {pending: records.length, projected: 0, failed: 0};

        for (const record of records) {
            if (record.graphProjectionVersion !== 1) continue;

            try {
                await this._projectMemoryToGraph(this._graphProjectionOptionsFromWalRecord(record));
                summary.projected++;
            } catch (error) {
                summary.failed++;
                logger.warn(`[MemoryService] graph projection drain failed for ${record.id}: ${error.message}`);
            }
        }

        return summary;
    }

    /**
     * @summary Rebuilds graph-projection inputs from a WAL record.
     *
     * Workspace precedence (B4 r5, one resolver — see {@link resolveWalWorkspaceProvenance}): the
     * record's fresh resolved workspace is the source of truth for its own turn, so on drain it
     * UPDATES the node's `memoryProperties.workspace` — overriding even a conflicting stored
     * projection value — which makes the post-drain projected view agree with the pre-drain
     * pending view (record-first) instead of flipping search results across the transition. A
     * blank resolved workspace leaves the stored properties untouched (blank never masks).
     * @param {Object} record WAL memory record.
     * @returns {Object} Options for {@link _projectMemoryToGraph}.
     * @private
     */
    _graphProjectionOptionsFromWalRecord(record) {
        const meta          = record.metadata || {},
              timestamp     = walRecordTimestampIso(record) ?? new Date().toISOString(),
              storedOptions = record.graphProjection || {},
              // B4 r5: ONE resolver for pending and projected WAL provenance — the same
              // record-first value the pending overlay carries is written into the node here.
              resolvedWorkspace = resolveWalWorkspaceProvenance(record),
              storedProperties  = storedOptions.memoryProperties;

        return {
            memoryId        : record.id,
            timestamp,
            sessionId       : meta.sessionId,
            segmentKey      : record.segmentKey,
            walDir          : aiConfig.memoryWal.dir,
            requestIdentity : storedOptions.requestIdentity,
            memoryProperties: storedProperties
                ? (resolvedWorkspace
                    ? {...storedProperties, workspace: resolvedWorkspace}
                    : storedProperties)
                : {
                    ...(meta.agentIdentity ? { agentIdentity: meta.agentIdentity } : {}),
                    ...(meta.userId ? { userId: normalizeUserId(meta.userId) } : {}),
                    ...(resolvedWorkspace ? { workspace: resolvedWorkspace } : {}),
                    sessionId: meta.sessionId,
                    timestamp
                }
        };
    }

    /**
     * @summary Returns the names of memory payload fields failing the validation gate.
     *
     * The gate targets the unambiguous corrupted-memory class: empty / whitespace-only
     * content (every corrupted row had empty `prompt`/`thought`/`response` *metadata* — the Chroma
     * document always embeds non-empty labels, which is why the predicate reads the fields, not the
     * document). The floor is the `memoryWal.minFieldLength` config leaf, defaulting to 1
     * (= non-empty after trim): deliberately conservative so thin-but-real boot heartbeats keep
     * passing until the planned boot-heartbeat liveness-marker carve-out routes them off this path
     * entirely.
     *
     * @param {Object} fields
     * @param {String} fields.prompt
     * @param {String} fields.decisionContext
     * @param {String} fields.response
     * @returns {String[]} Invalid field names; empty array when the payload passes.
     */
    getInvalidMemoryFields(fields) {
        return Object.entries(fields)
            .filter(([, value]) => typeof value !== 'string' || value.trim().length < aiConfig.memoryWal.minFieldLength)
            .map(([name]) => name);
    }

    /**
     * @summary Reads WAL-pending payload metadata for specific memory ids (the pending-overlay).
     *
     * Backs the recency-hydration fallback: a just-written turn whose embed is still deferred (or
     * failing) has no Chroma document yet, but its full payload sits in the WAL. Recency reads are
     * best-effort; strict mode propagates thrown WAL read errors. An absent directory still reads
     * as empty, so absence decisions rely on shared placement (PlaneDataRootMount.spec.mjs).
     *
     * @param {String[]} ids Memory UUIDs to look up.
     * @param {Object} [options]
     * @param {Boolean} [options.strict=false] Propagate WAL read failures instead of returning an empty map.
     * @returns {Promise<Map<String, Object>>} id → WAL `metadata` payload for pending records.
     */
    async _readWalMetadataByIds(ids, {strict = false} = {}) {
        try {
            const records = await readPendingWalRecords({dir: aiConfig.memoryWal.dir, ids});
            return new Map(records.map(record => [record.id, record.metadata || {}]));
        } catch (error) {
            if (strict) throw error;
            return new Map();
        }
    }

    /**
     * @summary Reads pending WAL records as recency rows for graph-projection lag/failure windows.
     *
     * Graph projection is derived work after WAL acceptance. Until it catches up, the WAL itself is
     * the read-after-write source of truth for the caller's own recency feed. This overlay
     * applies the same tenant-sharing decision as the graph query before cursor eligibility.
     *
     * @param {Object} options
     * @param {String} options.identity Canonical AgentIdentity to recall.
     * @param {String} options.userId Normalized tenant id.
     * @param {Object} [options.before] Optional compound pagination cursor.
     * @param {String} [options.policy] Explicit resolved sharing policy; omitted keeps tenant scope and soft failure.
     * @param {Set<String>} [options.excludeIds] Graph rows already present in this page query.
     * @returns {Promise<Object[]>} Row-shaped pending turns.
     * @private
     */
    async _readPendingWalRecencyRows({identity, userId, before, policy, excludeIds = new Set()} = {}) {
        try {
            // Identity-level tombstone short-circuit: archiveMemoriesByAgentIdentity sweeps ALL of an
            // identity's memories + writes a durable marker, and the graph-SQL recency path already
            // excludes archivedAt — so an archived identity's graph-PENDING rows must be excluded here
            // too, else they leak into recency recall during projection lag.
            if (this._archivedIdentityState(identity)) {
                return [];
            }

            // No raw read-limit here: readPendingWalRecords walks each daily segment in append
            // (oldest-first) order, so capping the raw count would drop the NEWEST graph-pending rows
            // — exactly the just-written, not-yet-projected turns the read-after-write overlay must
            // surface. The recency bound belongs at the recency-eligible level instead: the caller
            // (queryRecentTurns) sorts the identity-filtered merge and slices to the page size. The
            // pending set is naturally bounded by the drain cadence + write rate.
            const records = await readPendingWalRecords({dir: aiConfig.memoryWal.dir, markerType: 'graph'});
            const rows    = [];

            for (const record of records) {
                if (!record?.id || excludeIds.has(record.id)) continue;
                if (record.graphProjectionVersion !== 1) continue;

                const meta = record.metadata || {};
                if (meta.agentIdentity !== identity || meta.archivedAt) continue;
                const admitted = policy === 'team' || (policy === 'legacy'
                    ? matchesLegacyTenant({ownerId: meta.userId, userId, sharedUserId: SHARED_USER_ID})
                    : normalizeUserId(meta.userId) === userId);
                if (!admitted) continue;

                const timestamp = walRecordTimestampIso(record);
                if (!timestamp) continue;
                if (before?.timestamp) {
                    const beforeTimestamp = String(before.timestamp),
                          beforeId        = String(before.id ?? '');
                    if (timestamp > beforeTimestamp || (timestamp === beforeTimestamp && record.id >= beforeId)) {
                        continue;
                    }
                }

                rows.push({
                    id               : record.id,
                    sessionId        : meta.sessionId,
                    timestamp,
                    miniSummary      : meta.miniSummary ?? null,
                    // Stored workspace provenance rides the pending overlay too — ONE resolver
                    // (record-first, see resolveWalWorkspaceProvenance), so ticket locality judges
                    // the record's own workspace exactly like the graph-projected path instead of
                    // falling back to the corpus origin — and an empty/whitespace value never masks
                    // a valid later candidate or qualifies as provenance itself (SF1).
                    workspace        : resolveWalWorkspaceProvenance(record),
                    projectionPending: true
                });
            }

            return rows;
        } catch (error) {
            if (policy !== undefined) throw error;
            return [];
        }
    }

    /**
     * @summary Builds the truncated raw-content summary used when no `miniSummary` exists yet.
     * Shared by the Chroma and WAL fallback paths of {@link _hydrateRecentTurnSummaries}.
     * @param {Object} meta Payload metadata (`prompt` / `response`).
     * @returns {String|null} ≤200-char one-liner, or `null` when the metadata carries no content.
     */
    _rawSummaryFromMeta(meta) {
        const raw = [meta?.prompt, meta?.response].filter(Boolean).join(' — ').replace(/\s+/g, ' ').trim();

        if (!raw) return null;

        return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
    }

    /**
     * @summary Resolves `{miniSummary, summaryFallback}` from a stored graph summary or bounded raw fallback.
     * @param {String|null|undefined} storedSummary Stored graph summary when present.
     * @param {Object} fallbackMeta Row or metadata carrying `prompt`/`response` for raw fallback.
     * @returns {{miniSummary: String|null, summaryFallback: Boolean}}
     * @protected
     */
    _resolveMiniSummaryFields(storedSummary, fallbackMeta) {
        const fallback    = storedSummary ? null : this._rawSummaryFromMeta(fallbackMeta),
              miniSummary = storedSummary || fallback;

        return {
            miniSummary    : miniSummary ?? null,
            summaryFallback: !storedSummary && Boolean(fallback)
        }
    }

    /**
     * @summary Resolves the caller's normalized tenant id, clamped sharing policy, and Chroma where-clause scope.
     * @param {String} [memorySharing] Optional caller-requested sharing policy override.
     * @returns {{userId: String|undefined, policy: String, tenantScope: Object|null}}
     * @protected
     */
    _resolveTenantChromaScope(memorySharing) {
        const userId   = normalizeUserId(RequestContextService.getUserId()),
              {policy} = resolveSharingPolicy({
                  configuredDefault: aiConfig.memorySharing.defaultPolicy,
                  requested        : memorySharing
              });

        return {userId, policy, tenantScope: userId && policy === 'private' ? {userId} : null}
    }

    /**
     * @summary Executes `collection.get(query)` on the memory collection, optionally bounded by `withTimeout`.
     * @param {Object} query Chroma `collection.get` arguments (`ids` or `where`, plus `include`).
     * @param {Object} [options={}]
     * @param {String} [options.labelPrefix] When set, bounds both `getMemoryCollection` and `collection.get` with `withTimeout`.
     * @param {Number} [options.timeoutMs=aiConfig.memoryService.chromaFetchTimeoutMs] Timeout window applied when `labelPrefix` is set.
     * @returns {Promise<Object>} Raw Chroma `collection.get` response.
     * @protected
     */
    async _fetchMemoryCollectionGet(query, {labelPrefix, timeoutMs = aiConfig.memoryService.chromaFetchTimeoutMs} = {}) {
        const bound      = (promise, step) => labelPrefix ? withTimeout(promise, timeoutMs, `${labelPrefix} ${step}`) : promise,
              collection = await bound(StorageRouter.getMemoryCollection(), 'getMemoryCollection');

        return bound(collection.get(query), 'collection.get')
    }

    /**
     * @summary Fetches Chroma memory metadata rows by id into a `Map`, optionally bounded by `chromaFetchTimeoutMs`.
     * @param {String[]} ids Memory ids to retrieve.
     * @param {Object} [options={}]
     * @param {String} [options.labelPrefix] When set, wraps both Chroma calls with `withTimeout`.
     * @param {Boolean} [options.defaultEmpty=true] Coalesce missing metadata entries to `{}`.
     * @returns {Promise<Map<String, Object>>}
     * @protected
     */
    async _fetchMemoryMetadataByIds(ids, {labelPrefix, defaultEmpty = true} = {}) {
        const fetched = await this._fetchMemoryCollectionGet({ids, include: ['metadatas']}, {labelPrefix});

        return new Map((fetched.ids || []).map((id, index) => [
            id,
            defaultEmpty ? (fetched.metadatas?.[index] || {}) : fetched.metadatas?.[index]
        ]))
    }

    /**
     * @summary Fetches Chroma memory metadata for `ids` fail-soft and overlays missing entries from the WAL.
     * @param {String[]} ids Memory ids to hydrate.
     * @param {Function} isMissing Predicate `(meta) => Boolean` identifying rows that require WAL fallback.
     * @returns {Promise<Map<String, Object>>}
     * @protected
     */
    async _fetchMemoryMetadataWithWalFallback(ids, isMissing) {
        let byId = new Map();

        if (ids.length === 0) return byId;

        try {
            byId = await this._fetchMemoryMetadataByIds(ids);
        } catch {
            // Content store unreachable: fall through to the WAL overlay below instead of failing the read.
        }

        const missingIds = ids.filter(id => isMissing(byId.get(id)));

        if (missingIds.length > 0) {
            const walById = await this._readWalMetadataByIds(missingIds);
            walById.forEach((meta, id) => byId.set(id, meta));
        }

        return byId
    }

    /** @summary Reads WAL metadata before Chroma metadata under `chromaFetchTimeoutMs`, optionally collecting partial failures. */
    async _readBoundedContentEvidence(ids, {labelPrefix, defaultEmpty = true, allowPartial = false}) {
        const unavailableSources = [];
        const readSource         = async (source, fn) => {
            try {
                return await fn();
            } catch (error) {
                if (!allowPartial) throw error;
                unavailableSources.push(source);
                return new Map();
            }
        };

        // Snapshot WAL before Chroma: an embed marker may retire the WAL fallback during the read.
        const walById    = await readSource('wal', () => withTimeout(this._readWalMetadataByIds(ids, {strict: true}), aiConfig.memoryService.chromaFetchTimeoutMs, `${labelPrefix} WAL read`));
        const chromaById = await readSource('chroma', () => this._fetchMemoryMetadataByIds(ids, {labelPrefix, defaultEmpty}));

        return {walById, chromaById, unavailableSources};
    }

    /**
     * @summary Runs a graph-side archive or unarchive `UPDATE Nodes` for `AGENT_MEMORY` rows matching `filterClause`.
     * @param {Object} sqlite Open better-sqlite3 database handle.
     * @param {Boolean} archive `true` to set archive fields on live rows; `false` to clear them on archived rows.
     * @param {String} filterClause SQL predicate targeting the row(s) to update.
     * @param {Array} filterParams Bound parameters for `filterClause`.
     * @param {String} [archivedAt] ISO timestamp when `archive` is `true`.
     * @param {String} [archivedReason] Tombstone provenance when `archive` is `true`.
     * @returns {Object} better-sqlite3 run result (`{changes}`).
     * @protected
     */
    _runMemoryArchiveSql(sqlite, archive, filterClause, filterParams, archivedAt, archivedReason) {
        const setExpr = archive ? SQL_SET_ARCHIVE : SQL_CLEAR_ARCHIVE,
              guard   = archive ? 'IS NULL' : 'IS NOT NULL',
              params  = archive ? [archivedAt, archivedReason, ...filterParams] : filterParams;

        return sqlite.prepare(`
            UPDATE Nodes
            SET data = ${setExpr}
            WHERE json_extract(data, '$.label') = 'AGENT_MEMORY'
              AND ${filterClause}
              AND json_extract(data, '$.properties.archivedAt') ${guard}
        `).run(...params)
    }

    /**
     * @summary Mirrors an archive or unarchive transition onto cached `AGENT_MEMORY` graph nodes.
     * @param {String[]} ids Memory/node ids whose cached properties should be updated.
     * @param {{archivedAt: String, archivedReason: String}|null} [archiveState=null] Metadata to set, or `null` to clear.
     * @protected
     */
    _setNodeCacheArchiveState(ids, archiveState = null) {
        const nodeCache = GraphService.db?.nodes;
        if (!nodeCache) return;

        for (const id of ids) {
            const cached = nodeCache.get(id);
            if (!cached?.properties) continue;

            if (archiveState) {
                cached.properties.archivedAt     = archiveState.archivedAt;
                cached.properties.archivedReason = archiveState.archivedReason;
            } else {
                delete cached.properties.archivedAt;
                delete cached.properties.archivedReason;
            }
        }
    }

    /**
     * @summary Adds the graph-owned per-turn summary to session-scoped Chroma rows.
     *
     * The session read already authorized and selected these memory ids through Chroma. The graph
     * lookup supplies only the compact field keyed by the same ids; it cannot add a row or widen the
     * tenant result. Until backfill reaches a row — or when the graph is unavailable — the existing
     * bounded raw fallback keeps the title useful and `summaryFallback` names that weaker source.
     * @param {Object[]} memories One already-authorized page from Chroma.
     * @param {String} sessionId Session whose graph summaries to join.
     * @returns {Object[]} Rows carrying `miniSummary` and `summaryFallback`.
     * @private
     */
    _hydrateListedMemorySummaries(memories, sessionId) {
        let miniSummaryById = new Map();

        try {
            miniSummaryById = SessionService.getSessionMiniSummaries(sessionId)
        } catch {
            // The session read remains useful without the graph. Each row below carries an explicit
            // raw fallback disposition instead of turning one unavailable projection into a failed page.
        }

        return memories.map(memory => ({
            ...memory,
            ...this._resolveMiniSummaryFields(miniSummaryById.get(memory.id), memory)
        }))
    }

    /**
     * @summary Reads graph-owned `miniSummary` properties in a single SQLite query for a set of memory ids.
     * @param {String[]} ids Memory ids to look up.
     * @returns {Map<String, String>} Map from node id to stored `miniSummary`.
     * @private
     */
    _getMiniSummariesByIds(ids) {
        try {
            return queryMiniSummariesMap(GraphService.db?.storage?.db, {ids});
        } catch {
            // Graph lookup is best-effort; callers fall back to _rawSummaryFromMeta.
            return new Map();
        }
    }

    /**
     * @summary Retrieves all memories for a session and returns a paginated payload.
     * Each returned row carries `miniSummary` plus `summaryFallback`: `false` means the compact
     * value came from the graph, while `true` names the bounded raw-content fallback used before
     * backfill reaches that turn.
     * @param {Object} options
     * @param {String} options.sessionId The ID of the session to list memories for.
     * @param {Number} options.limit     The maximum number of memories to return.
     * @param {Number} options.offset    The number of memories to skip.
     * @param {String} [options.memorySharing] Optional tenant-isolation policy override (mirrors queryMemories) — lets callers and tests select 'team' / 'private' without depending on ambient defaultPolicy resolution.
     * @param {Number} [options.chromaTimeoutMs=aiConfig.memoryService.chromaFetchTimeoutMs] Test seam for bounding Chroma metadata reads.
     * @returns {Promise<{sessionId: string, count: number, total: number, memories: Object[]}>}
     */
    async listMemories({sessionId, limit=100, offset=0, memorySharing, chromaTimeoutMs} = {}) {
        try {
            if (!sessionId) {
                return { sessionId, count: 0, total: 0, memories: [] };
            }

            const {userId, policy, tenantScope} = this._resolveTenantChromaScope(memorySharing),
                  where                         = tenantScope ? {$and: [{sessionId}, tenantScope]} : {sessionId},
                  result                        = await this._fetchMemoryCollectionGet(
                      {where, include: ['metadatas']},
                      {labelPrefix: 'listMemories', timeoutMs: chromaTimeoutMs}
                  );

            let malformedTimestamps = 0;

            let records = result.ids.map((id, index) => {
                const metadata = result.metadatas[index] || {};

                // Tombstone exclusion: archived rows are dropped from recall.
                if (metadata.archivedAt) return null;

                const base = projectBaseMemoryRow(id, metadata);
                if (base.timestamp === null) malformedTimestamps++;

                return {
                    ...base,
                    agent          : metadata.agent || null,
                    model          : metadata.model || null,
                    amountToolCalls: metadata.amountToolCalls || 0,
                    toolsUsed      : metadata.toolsUsed || null,
                    _userId        : metadata.userId
                };
            }).filter(Boolean); // Tombstone exclusion (archived rows returned null above)

            if (userId && policy === 'legacy') {
                records = records.filter(r => matchesLegacyTenant({ownerId: r._userId, userId, sharedUserId: SHARED_USER_ID}));
            }

            records.forEach(r => delete r._userId);
            records.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

            const total    = records.length;
            const memories = this._hydrateListedMemorySummaries(records.slice(offset, offset + limit), sessionId);

            return {
                _channelSeparation: CHANNEL_SEPARATION_NOTICE,
                sessionId,
                count             : memories.length,
                total,
                memories,
                // Counted across the PROJECTED set, not the returned page: the guard protects every
                // row the map touches, so this is how many unprojectable rows it absorbed — a row
                // outside the page would still have failed the whole call before the guard existed.
                // Present only when non-zero: absence means every projected row resolved cleanly.
                ...(malformedTimestamps > 0 && {malformedTimestamps})
            };
        } catch (error) {
            return buildLoggedErrorResponse('Error listing memories', 'Failed to list memories', 'MEMORY_LIST_ERROR', error);
        }
    }

    /**
     * @summary Runs a dual-store archive or unarchive sweep for every memory stamped with `agentIdentity`.
     * @param {Object} options
     * @param {String} options.agentIdentity The stamped `metadata.agentIdentity` value to sweep.
     * @param {Boolean} options.archive `true` to tombstone live rows; `false` to restore archived rows.
     * @param {String} [options.reason=''] Tombstone provenance when archiving.
     * @param {Boolean} [options.dryRun=false] Preview `matchedCount` without mutating stores (archive only).
     * @returns {Promise<Object>}
     * @protected
     */
    async _sweepAgentIdentityArchive({agentIdentity, archive, reason = '', dryRun = false}) {
        if (!agentIdentity) {
            return {error: 'Bad Request', message: "'agentIdentity' is required.", code: 'MISSING_AGENT_IDENTITY'};
        }

        try {
            const collection  = await StorageRouter.getMemoryCollection(),
                  matched     = await collection.get({where: {agentIdentity}, include: ['metadatas']}),
                  matchedIds  = matched.ids       || [],
                  matchedMeta = matched.metadatas || [],
                  targets     = [];

            for (let i = 0; i < matchedIds.length; i++) {
                const meta       = matchedMeta[i],
                      isArchived = Boolean(meta?.archivedAt);
                if (archive ? !isArchived : isArchived) {
                    targets.push({id: matchedIds[i], meta: meta || {}});
                }
            }

            if (archive && dryRun) {
                return {agentIdentity, matchedCount: matchedIds.length, archivedCount: 0, dryRun: true};
            }

            const archivedAt     = archive ? new Date().toISOString() : '',
                  archivedReason = archive ? (reason || '') : '',
                  targetIds      = targets.map(r => r.id);

            if (targets.length > 0) {
                await collection.update({
                    ids      : targetIds,
                    metadatas: targets.map(r => ({...r.meta, archivedAt, archivedReason}))
                });
            }

            const sqlite = GraphService.db?.storage?.db;
            if (sqlite) {
                this._runMemoryArchiveSql(
                    sqlite, archive, "json_extract(data, '$.properties.agentIdentity') = ?", [agentIdentity], archivedAt, archivedReason
                );
            }

            this._setNodeCacheArchiveState(targetIds, archive ? {archivedAt, archivedReason} : null);

            const markerId = `ARCHIVED_AGENT_IDENTITY:${agentIdentity}`;
            if (archive) {
                GraphService.upsertGlobalNode({
                    id         : markerId,
                    type       : 'ARCHIVED_AGENT_IDENTITY',
                    name       : `Archived identity: ${agentIdentity}`,
                    description: 'Tombstone marker: deferred graph projection + recency overlay exclude this identity.',
                    properties : {agentIdentity, archivedAt, archivedReason}
                });
                logger.info(`[MemoryService] archiveMemoriesByAgentIdentity('${agentIdentity}'): matched ${matchedIds.length}, archived ${targets.length}`);
                return {agentIdentity, matchedCount: matchedIds.length, archivedCount: targets.length, dryRun: false};
            }

            GraphService.removeNodes([markerId]);
            logger.info(`[MemoryService] unarchiveMemoriesByAgentIdentity('${agentIdentity}'): restored ${targets.length}`);
            return {agentIdentity, restoredCount: targets.length};
        } catch (error) {
            return archive
                ? buildLoggedErrorResponse('Error archiving memories by agentIdentity', 'Failed to archive memories', 'MEMORY_ARCHIVE_ERROR', error)
                : buildLoggedErrorResponse('Error unarchiving memories by agentIdentity', 'Failed to unarchive memories', 'MEMORY_UNARCHIVE_ERROR', error);
        }
    }

    /**
     * @summary Tombstones every memory stamped with `agentIdentity` so it stops surfacing in recall,
     * while RETAINING the rows (forensics) and staying operator-reversible — the Memory-Core
     * primitive the Fleet agent-removal reconciliation consumes via the `archiveMemoriesFn` seam.
     *
     * Sets `archivedAt` (+ `archivedReason`) across BOTH stores — the Chroma row metadata (read by
     * `queryMemories` / `listMemories`) and the graph `AGENT_MEMORY` node (read by `queryRecentTurns`
     * and the topology frontier) — so the recall paths that exclude `archivedAt` stop returning the
     * rows. Idempotent: already-tombstoned rows are skipped. Keys on the STAMPED write-identity
     * (`@<github-username>` for FM stdio+PAT agents, per the `add_memory` stamping) — NOT a registry id.
     *
     * @param {Object}  options
     * @param {String}  options.agentIdentity The stamped `metadata.agentIdentity` value to sweep.
     * @param {String}  [options.reason] Tombstone provenance, stored per row as `archivedReason`.
     * @param {Boolean} [options.dryRun=false] Preview `matchedCount` without tombstoning.
     * @returns {Promise<Object>} `{agentIdentity, matchedCount, archivedCount, dryRun}`.
     */
    async archiveMemoriesByAgentIdentity({agentIdentity, reason, dryRun = false} = {}) {
        return this._sweepAgentIdentityArchive({agentIdentity, archive: true, reason, dryRun});
    }

    /**
     * @summary Reverses {@link archiveMemoriesByAgentIdentity} — clears `archivedAt` for `agentIdentity`
     * so the rows recall again (operator re-provisioning). A hard purge is a separate
     * explicit op, never the tombstone default.
     *
     * Chroma metadata cannot hold `null`, so the cleared marker is the empty string `''` (falsy → the
     * recall-exclusions re-admit the row); the graph node's marker is removed via `json_remove`.
     *
     * @param {Object} options
     * @param {String} options.agentIdentity The stamped identity to restore.
     * @returns {Promise<Object>} `{agentIdentity, restoredCount}`.
     */
    async unarchiveMemoriesByAgentIdentity({agentIdentity} = {}) {
        return this._sweepAgentIdentityArchive({agentIdentity, archive: false});
    }

    /**
     * @summary Looks up the durable tombstone marker for an agent identity.
     *
     * The archive op ({@link MemoryService#archiveMemoriesByAgentIdentity}) writes a global,
     * RLS-exempt `ARCHIVED_AGENT_IDENTITY:<identity>` node; this reads it so the deferred
     * graph-projection drain + the recency overlay can tombstone a record whose graph node did
     * not exist when the archive ran (the projection-lag leak: Chroma embed and graph projection
     * are independent derived states that catch up on different clocks).
     * @param {String} agentIdentity The stamped write-identity.
     * @returns {Object|null} `{archivedAt, archivedReason}` when archived, else `null`.
     * @private
     */
    _archivedIdentityState(agentIdentity) {
        if (!agentIdentity) {
            return null;
        }

        const props = GraphService.getNodeRecord({id: `ARCHIVED_AGENT_IDENTITY:${agentIdentity}`})?.properties;
        return props?.archivedAt ? {archivedAt: props.archivedAt, archivedReason: props.archivedReason || ''} : null;
    }

    /**
     * @summary Returns `memoryProperties` augmented with `archivedAt`/`archivedReason` when the row's
     * `agentIdentity` carries a durable tombstone marker — applied at every `AGENT_MEMORY` mint site so
     * a tombstone set during projection lag survives a later (re)projection.
     * @param {Object} memoryProperties The properties about to be projected onto the graph node.
     * @returns {Object} The same object, or a tombstoned copy when the identity is archived.
     * @private
     */
    _withArchiveState(memoryProperties) {
        const archived = this._archivedIdentityState(memoryProperties?.agentIdentity);
        return archived
            ? {...memoryProperties, archivedAt: archived.archivedAt, archivedReason: archived.archivedReason}
            : memoryProperties;
    }

    /**
     * @summary Cross-session, reverse-chronological *recency* recall over `AGENT_MEMORY` graph nodes.
     *
     * The recency retrieval axis — the complement to {@link queryMemories}' *relevance* (semantic)
     * axis. Built for post-compaction context recovery ("what just happened, in order"), which
     * semantic search cannot reconstruct. Reads graph-projected `AGENT_MEMORY` rows plus WAL-pending
     * rows whose graph projection has not caught up yet. Default recovery is tenant-scoped; explicit
     * wider sharing is policy-clamped (effective `team` permits public summary or full `prompt`/`response`;
     * effective `legacy` remains public-summary-only). A request-bound tenant is always required.
     *
     * Graduated from a cross-family Ideation Sandbox; see the originating issue for the full
     * acceptance-criteria + signal ledger.
     *
     * @param {Object} [options]
     * @param {String} [options.agentIdentity='@me'] Whose turns to recall. `'@me'` (or omitted) resolves to the request-bound caller.
     * @param {Number} [options.limit=20]            Max turns (clamped 1..100).
     * @param {Object} [options.before]              Compound cursor `{timestamp, id}` (pass a prior page's `nextCursor`); returns turns strictly older than it. The `(timestamp, id)` pair — not timestamp alone — disambiguates turns sharing a timestamp, so pages never duplicate or skip a row.
     * @param {String} [options.before.timestamp]    ISO timestamp of the last turn on the previous page.
     * @param {String} [options.before.id]           Node id of the last turn on the previous page (tiebreaks equal timestamps).
     * @param {String} [options.detail='summary']    `'summary'` → compact `miniSummary` straight from the graph (no Chroma join); `'full'` → join Chroma (with pending-embed WAL overlay when missing/rejected; `collection.get` has no local timeout) for `prompt`/`response`.
     * @param {String} [options.projection='public'] `'public'` (default) excludes the private `decisionContext` field; `'private'` includes it (own-agent tenant recovery only; refused on effective `team`/`legacy` before reads and clamped to `'public'` on `private`-policy peer reads).
     * @param {String} [options.memorySharing] Explicit private/team/legacy policy, never broader than the configured default. Effective `team` permits `detail:'summary'|'full'` with `projection:'public'`; effective `legacy` (including clamped `team`) and `implicitTeam` accept `detail:'summary'` with `projection:'public'` only.
     * @param {Object} [controls] Internal read options, separate from the MCP payload.
     * @param {Boolean} [controls.sessionsOnly=false] Require graph and WAL reads and skip content hydration.
     * @returns {Promise<{count: number, turns: Object[], nextCursor: {timestamp: String, id: String}|null, memorySharing?: Object, hint?: String}>} Reverse-chronological turns; `nextCursor` is the compound cursor to pass as `before` for the next page, or `null` when no further turns remain. `hint` explains an empty page for another identity under an owner-scoped policy.
     */
    async queryRecentTurns({agentIdentity='@me', limit=20, before, detail='summary', projection='public', memorySharing} = {}, {sessionsOnly = false} = {}) {
        const emptyPage = scope => ({_channelSeparation: CHANNEL_SEPARATION_NOTICE, count: 0, turns: [], nextCursor: null, ...(scope ? {scope} : {})});
        try {
            const sqlite            = GraphService.db?.storage?.db;
            const callerIdentity    = normalizeAgentIdentityNodeId(RequestContextService.getAgentIdentityNodeId());
            const selfRead          = !agentIdentity || agentIdentity === '@me';
            const identity          = selfRead ? callerIdentity : normalizeAgentIdentityNodeId(agentIdentity);
            const configuredDefault = aiConfig.memorySharing.defaultPolicy;

            // Recovery of one's own identity stays tenant-scoped. On a `team` deployment, a public-summary read of
            // another identity takes the team policy that already entitles any caller to it; elsewhere it stays private.
            const implicitTeam = memorySharing === undefined && !selfRead && identity !== callerIdentity
                && projection === 'public' && detail === 'summary' && configuredDefault === 'team';

            if (!sqlite && memorySharing === undefined && !implicitTeam && !sessionsOnly) return emptyPage();

            // Without a request-bound tenant, a cross-session read would span tenants.
            // Unresolved scope therefore answers empty instead of inheriting the session-
            // scoped single-tenant "return all" fallback; identity alone is not ownership.
            const userId = normalizeUserId(RequestContextService.getUserId());
            if (!userId) {
                return emptyPage('fail-closed: no resolvable tenant');
            }

            if (memorySharing !== undefined) {
                assertOneOf({value: memorySharing, allowed: SHARING_POLICIES, message: 'memorySharing must name private, team or legacy.'});
            }

            const requested = implicitTeam ? 'team' : memorySharing;
            const sharing   = requested === undefined ? null : resolveSharingPolicy({configuredDefault, requested});
            const policy    = sharing?.policy ?? 'private';
            assertOneOf({value: policy, allowed: SHARING_POLICIES, message: 'The configured memory sharing policy is unavailable.'});
            if (sharing && policy !== 'private' && (projection !== 'public' || (policy !== 'team' && detail !== 'summary'))) {
                throw new TypeError('Shared recency reads accept public summaries only (or public full turns under effective team sharing).');
            }
            if (!sqlite) {
                throw new Error('The graph recency reader is unavailable.');
            }
            if (selfRead && !identity) {
                return emptyPage('fail-closed: no resolvable agent identity');
            }

            // Private content still requires both the default tenant scope and author identity.
            const effectiveProjection = (projection === 'private' && identity === callerIdentity) ? 'private' : 'public';
            const boundedLimit        = Math.max(1, Math.min(Number(limit) || 20, 100));
            const params              = [identity];
            let   ownerClause         = '';
            if (policy === 'private') {
                ownerClause = "AND json_extract(memory.data, '$.properties.userId') = ?";
                params.push(userId);
            } else if (policy === 'legacy') {
                ownerClause = `AND (
                    json_extract(memory.data, '$.properties.userId') IN (?, ?)
                    OR json_extract(memory.data, '$.properties.userId') IS NULL
                    OR json_extract(memory.data, '$.properties.userId') = ''
                    OR json_extract(memory.data, '$.properties.userId') = 0
                )`;
                params.push(userId, SHARED_USER_ID);
            }
            let cursorClause = '';
            if (before?.timestamp) {
                cursorClause = "AND (json_extract(memory.data, '$.properties.timestamp') < ? OR (json_extract(memory.data, '$.properties.timestamp') = ? AND memory.id < ?))";
                params.push(String(before.timestamp), String(before.timestamp), String(before.id ?? ''));
            }
            params.push(boundedLimit);

            // Snapshot WAL before SQL so concurrent projection cannot hide a pending turn.
            const pendingRows = await this._readPendingWalRecencyRows({
                identity, userId, before, ...(sharing || sessionsOnly ? {policy} : {})
            });
            const graphRows = sqlite.prepare(`
                SELECT memory.id                                            AS id,
                       json_extract(memory.data, '$.properties.sessionId')   AS sessionId,
                       json_extract(memory.data, '$.properties.timestamp')   AS timestamp,
                       json_extract(memory.data, '$.properties.miniSummary') AS miniSummary,
                       json_extract(memory.data, '$.properties.workspace')   AS workspace
                FROM Nodes memory
                WHERE json_extract(memory.data, '$.label') = 'AGENT_MEMORY'
                  AND json_extract(memory.data, '$.properties.agentIdentity') = ?
                  ${ownerClause}
                  AND json_extract(memory.data, '$.properties.archivedAt') IS NULL
                  ${cursorClause}
                ORDER BY json_extract(memory.data, '$.properties.timestamp') DESC, memory.id DESC
                LIMIT ?
            `).all(...params);

            const graphIds = new Set(graphRows.map(row => row.id));
            // B4 r5 (one resolver, record-first): a still-pending WAL record is the read-after-write
            // source of truth for its own turn — when a record is pending for an ALREADY-VISIBLE
            // graph row, the record's resolved workspace overrides the node's stale stored workspace
            // until the drain propagates the same record-first value into the node (see
            // _graphProjectionOptionsFromWalRecord), so searches never flip across the transition.
            // Only admitted pending rows (identity/tenant/cursor-filtered above) can override, and a
            // blank record workspace never masks the node's stored value.
            const pendingWorkspaceById = new Map(
                pendingRows
                    .filter(row => graphIds.has(row.id) && row.workspace)
                    .map(row => [row.id, row.workspace])
            );
            const rows     = [
                ...graphRows.map(row => pendingWorkspaceById.has(row.id) ? {...row, workspace: pendingWorkspaceById.get(row.id)} : row),
                ...pendingRows.filter(row => !graphIds.has(row.id))
            ]
                .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)) || String(b.id).localeCompare(String(a.id)))
                .slice(0, boundedLimit);
            const turns = sessionsOnly ? rows.map(projectRecentTurnBase) : detail === 'full'
                ? await this._hydrateRecentTurnContent(rows, effectiveProjection)
                : await this._hydrateRecentTurnSummaries(rows);

            // An owner-scoped read of another identity sees only rows owned by the caller's userId, so an empty
            // page must not read as "this identity has no turns". A hint, never a `scope` refusal.
            const hint = turns.length === 0 && identity !== callerIdentity && policy !== 'team'
                ? `${policy} reads only rows owned by this caller${policy === 'legacy' ? ', shared or untagged' : ''}; ${identity} may have turns outside it, ` +
                  (configuredDefault === 'team' ? 'readable with memorySharing \'team\' (public summaries or public full turns)' : 'which this deployment\'s sharing default keeps unreadable')
                : null;

            return {
                _channelSeparation: CHANNEL_SEPARATION_NOTICE,
                count             : turns.length,
                turns,
                nextCursor        : turns.length === boundedLimit
                    ? {timestamp: turns[turns.length - 1].timestamp, id: turns[turns.length - 1].id}
                    : null,
                ...(sharing ? {memorySharing: {policy, clamped: sharing.clamped}} : {}),
                ...(hint ? {hint} : {})
            };
        } catch (error) {
            return buildLoggedErrorResponse('Error querying recent turns', 'Failed to query recent turns', 'RECENT_TURNS_ERROR', error);
        }
    }

    /**
     * @summary Joins `AGENT_MEMORY` rows to their Chroma content for the `detail:'full'` projection.
     * The graph node id equals the Chroma document id (both are the memory's UUID), so the join key
     * is `row.id`. The private `decisionContext` field is included only for the explicit `'private'` projection.
     *
     * **Pending-overlay:** turns whose embed is still deferred (or failing) have no Chroma
     * document yet — their payload is filled from the WAL instead, and a Chroma outage degrades to
     * the overlay rather than failing the whole recency read. Read-after-write stays content-complete
     * even under the exact contention the decoupled write path exists for.
     *
     * @param {Object[]} rows       Graph rows from {@link queryRecentTurns}.
     * @param {String}   projection `'public'` (default, omits `decisionContext`) | `'private'`.
     * @returns {Promise<Object[]>}
     */
    async _hydrateRecentTurnContent(rows, projection) {
        if (rows.length === 0) return [];

        const byId = await this._fetchMemoryMetadataWithWalFallback(
            rows.map(row => row.id),
            meta => !meta || (meta.prompt == null && meta.response == null)
        );

        return rows.map(row => {
            const meta = byId.get(row.id) || {};
            const turn = {
                ...projectRecentTurnBase(row),
                miniSummary: row.miniSummary ?? null,
                prompt     : meta.prompt   ?? null,
                response   : meta.response ?? null
            };
            // Privacy: the private `decisionContext` field is included only when the caller passed the
            // already-authorized 'private' projection (own-agent recall — gated in queryRecentTurns).
            if (projection === 'private') {
                turn.decisionContext = meta.thought ?? meta.decisionContext ?? null;
            }
            return turn;
        });
    }

    /**
     * @summary Builds the compact 'summary' projection for {@link queryRecentTurns}.
     *
     * Each turn carries `summary` = its stored `miniSummary`, OR a truncated raw fallback when no
     * summary exists yet (pre-backfill turns, or turns written while the summarizer was unavailable)
     * — so the recency feed is never content-empty (`summaryFallback: true` marks the raw-derived
     * ones). Summarized turns stay graph-only; the Chroma fetch runs **best-effort and only for the
     * un-summarized subset** — a no-op once the backfill has run, and silently skipped if the content
     * store is unreachable (the turn then keeps `summary: null` rather than failing the read).
     * @param {Object[]} rows Graph rows from {@link queryRecentTurns}.
     * @returns {Promise<Object[]>}
     */
    async _hydrateRecentTurnSummaries(rows) {
        const unsummarizedIds = rows.filter(row => !row.miniSummary).map(row => row.id),
              byId            = await this._fetchMemoryMetadataWithWalFallback(unsummarizedIds, meta => !this._rawSummaryFromMeta(meta));

        return rows.map(row => {
            const {miniSummary, summaryFallback} = this._resolveMiniSummaryFields(row.miniSummary, byId.get(row.id));

            return {
                ...projectRecentTurnBase(row),
                summary: miniSummary ?? (row.miniSummary ?? null),
                summaryFallback
            }
        });
    }

    /**
     * @summary Best-effort inline tweet-summary for a single turn, via the configured chat model.
     *
     * Reuses the `modelProvider` reactive-Provider SSOT through {@link buildChatModel} — the user's
     * deployment-agnostic choice resolves to **local** (gemma4 via `openAiCompatible`/`ollama`) OR
     * **remote** (gemini-flash via `gemini`), identically in local + cloud. **Fail-soft:** never throws
     * into the write path — no-provider, timeout, empty output and provider error all resolve, the
     * caller stores no summary, and recency recall falls back to raw content.
     *
     * Reports **why** alongside **whether**. A bare `null` collapsed no-provider, empty output, timeout
     * and provider error into one indistinguishable outcome, so no consumer could tell a window that
     * needs widening from a provider that was never reachable — the cause was destroyed here, one frame
     * above every counter that tried to describe it. `cause` is classified from `error.code`, never from
     * the message: a reworded message stops matching silently, and an unrelated error mentioning a
     * timeout would be misread as one.
     *
     * **Return-shape migration, not a truthiness-compatible change.** A failure used to be a falsy
     * `null` and is now a truthy `{summary: null, cause}`, so any consumer testing the RESULT for
     * truthiness inverts. The sweep is the only production caller and reads `.summary`; the shape is
     * documented here as a migration rather than described as backward compatible, because a future
     * caller written against "falsy means failed" would be silently wrong.
     *
     * @param {Object} options
     * @param {String} options.prompt
     * @param {String} options.response
     * @param {Function} [options.buildModel=buildChatModel] Chat-model factory seam. Exists so a spec can
     * drive the real classification path — the `no-model` branch, whitespace normalization, and the
     * `catch`'s code-based split — instead of substituting the whole producer and asserting its own
     * fixtures back. A suite that injects the expected cause strings proves the tally, not the vocabulary.
     * @returns {Promise<Object>} `{summary, cause}` — `summary` is a one-line summary capped at
     * `aiConfig.memoryService.miniSummaryMaxChars` (default 280) with `cause: null`, or `summary: null`
     * with `cause` naming the failure: `'no-model'`, `'empty-output'`, `'timeout-inner'`, or
     * `'provider-error'`. `timeoutCode` carries which layer gave up when the cause is a timeout —
     * the wrapper or the provider — since those are distinct facts worth keeping.
     */
    async buildMiniSummary({prompt, response, buildModel = buildChatModel}) {
        try {
            const model = buildModel({
                modelProvider           : aiConfig.modelProvider,
                openAiCompatibleConfig  : aiConfig.openAiCompatible,
                ollamaConfig            : aiConfig.ollama,
                geminiApiKey            : readSecretCarrier({value: aiConfig.geminiApiKey, file: aiConfig.geminiApiKeyFile, valueName: 'geminiApiKey', fileName: 'geminiApiKeyFile'}),
                geminiModelName         : aiConfig.modelName,
                providerActivityRecorder: MemoryCoreRecorderService,
                providerActivityService : 'memory-core'
            });
            if (!model) return {summary: null, cause: 'no-model'};

            // `thought` is deliberately NOT summarized here, and adding it would be a privacy change
            // rather than an input-quality one. `thought` is private: `queryRecentTurns` forces
            // `projection: 'public'` for any peer read precisely so it never crosses the MCP boundary.
            // The resulting `miniSummary`, however, is returned by BOTH public shapes ungated — the
            // full projection emits it before the private-projection gate, and the summary projection
            // takes no projection argument at all. Feeding `thought` to the summarizer would therefore
            // launder private reasoning into a public field as derived text, defeating that gate
            // instead of passing through it. Widening this input requires a private summary tier that
            // the public shapes can withhold; until that exists, prompt + response only.
            const promptText = `Summarize this agent turn in one line, max ${aiConfig.memoryService.miniSummaryMaxChars} characters, no preamble:\nUser: ${prompt ?? ''}\nAgent: ${response ?? ''}`;
            // Calibrated above measured local-model summary latency (~5.3s warm / ~13s cold on M5 Max
            // gemma-4-31b-it) and kept under the 30s outer backfill per-item timeout (`miniSummaryTimeoutMs`).
            const result = await withTimeout(
                model.generateContent(promptText, {
                    timeoutMs     : aiConfig.memoryService.generateMiniSummaryTimeoutMs,
                    operationLabel: 'miniSummary generation',
                    operationStage: 'mc-mini-summary',
                    // Batch, not interactive: the only runtime caller is the backfill sweep, so this
                    // queue-jumped real interactive traffic on behalf of a background job.
                    priority      : 'batch',
                    // Same summary-task leaf `SessionService.summarizeSession` reads: both are
                    // summarization, so a second knob would be two names for one decision. Omitted when
                    // empty via `|| undefined`, matching that call site exactly — a one-line summary has
                    // no use for a hidden thinking pass, and without this the model can spend the whole
                    // completion budget reasoning and return nothing.
                    reasoning_effort: aiConfig.localModels.chat.summaryReasoningEffort || undefined
                }),
                aiConfig.memoryService.generateMiniSummaryTimeoutMs,
                'miniSummary generation'
            );

            const raw = result?.response?.text?.() ?? null;

            // Normalize BEFORE classifying, not after. A whitespace-only answer ('   ', '\n\n') is
            // truthy, so a raw truthiness check passes it as usable; it then normalizes to '' and was
            // returned as a SUCCESS carrying an empty summary, which the sweep recorded as `unspecified`
            // — the one cause that means "the summarizer told us nothing". A model that answers with
            // whitespace is empty-output, and the classification has to see the same string the caller
            // would store.
            const summary = raw === null || raw === undefined
                ? ''
                : String(raw).replace(/\s+/g, ' ').trim();

            if (!summary) {
                return {summary: null, cause: 'empty-output'};
            }

            return {
                summary: summary.slice(0, aiConfig.memoryService.miniSummaryMaxChars),
                cause  : null
            };
        } catch (error) {
            logger.warn(`[MemoryService] miniSummary generation failed (fail-soft): ${error.message}`);

            // Classified by code, never by message. Three producers can report that the inner budget was
            // exceeded — this method's own `withTimeout` wrapper, and the provider's two layers — and all
            // three mean the same actionable thing: the inner window was too small. Which layer noticed is
            // kept in `timeoutCode` rather than folded into the cause, because that distinction is a real
            // fact (`createTimeoutError` keeps its two codes separate for the same reason) and erasing it
            // would hide whether the provider or the wrapper gave up first.
            const isTimeout = error?.code === WITH_TIMEOUT_CODE ||
                              error?.code === PROVIDER_TIMEOUT_CODE ||
                              error?.code === OPENAI_COMPATIBLE_REQUEST_TIMEOUT_CODE;

            return isTimeout
                ? {summary: null, cause: 'timeout-inner', timeoutCode: error.code}
                : {summary: null, cause: 'provider-error'};
        }
    }

    /**
     * @summary Merges a generated `miniSummary` into an existing `AGENT_MEMORY` node without changing tenant ownership.
     *
     * Backfill runs as daemon/system work, usually without a request-bound tenant. Plain
     * {@link GraphService#upsertNode} is intentionally RLS-aware and may not see private
     * tenant rows from that context, so it can treat an existing tenant-owned memory as a
     * new node. The backfill path must instead update the full persisted node JSON in
     * place, preserving `userId`, `agentIdentity`, `sessionId`, timestamps, and every
     * other property while adding only `miniSummary`.
     *
     * @param {Object} options
     * @param {String} options.id          Existing `AGENT_MEMORY` node id.
     * @param {String} options.miniSummary Generated compact summary to merge.
     * @returns {Boolean} `true` when the node was updated, `false` when the row is missing.
     * @private
     */
    updateMemoryMiniSummary({id, miniSummary}) {
        const graph  = GraphService.db,
              sqlite = graph?.storage?.db;

        if (!sqlite) {
            return false;
        }

        const row = sqlite.prepare('SELECT data FROM Nodes WHERE id = ? LIMIT 1').get(id);
        if (!row?.data) {
            return false;
        }

        const existing = JSON.parse(row.data),
              // Archive-aware: this addNodes overwrites the node, so a tombstone set after `existing` was
              // read (the merge-vs-archive race) must be replayed from the durable marker (_withArchiveState).
              properties = this._withArchiveState({...(existing.properties || {}), miniSummary}),
              nodeData   = {
                  id   : existing.id || id,
                  label: existing.label || 'AGENT_MEMORY',
                  properties
              };

        graph.storage.addNodes([nodeData]);

        return true;
    }

    /**
     * @summary Persists a failed miniSummary generation attempt on the node and ends retries once its budget is spent.
     *
     * Persisted monotonically on the `AGENT_MEMORY` node so consecutive backfill passes see prior attempts
     * without re-arming an unbounded retry loop. `miniSummaryExhaustedAt` takes the turn out of the summary
     * backlog and nothing else: {@link queryRecentTurns} still surfaces the start of its raw text. If a
     * future controller widens the generation window and returns a turn to the backlog, it MUST clear both
     * `miniSummaryAttempts` and `miniSummaryExhaustedAt` together.
     *
     * @param {String} id Memory node id.
     * @returns {Boolean} `true` when this attempt spent the budget.
     * @protected
     */
    _exhaustMiniSummaryAttempt(id) {
        const budget = aiConfig.memoryService.miniSummaryMaxAttempts,
              sqlite = GraphService.db?.storage?.db;

        // Budget checked BEFORE any SQLite write so `<= 0` means disabled with zero mutation, not silent
        // bookkeeping that fires on the first pass after re-enabling. A non-finite budget is rejected at
        // backfill entry, so this trusts the SSOT directly.
        if (budget <= 0 || !sqlite || !id) {
            return false
        }

        sqlite.prepare(`
            UPDATE Nodes
            SET data = json_set(data, '$.properties.miniSummaryAttempts', COALESCE(json_extract(data, '$.properties.miniSummaryAttempts'), 0) + 1)
            WHERE id = ? AND json_extract(data, '$.label') = 'AGENT_MEMORY'
        `).run(id);

        const attempts = sqlite.prepare(
            `SELECT json_extract(data, '$.properties.miniSummaryAttempts') AS attempts FROM Nodes WHERE id = ? LIMIT 1`
        ).get(id)?.attempts || 0;

        if (attempts < budget) {
            return false
        }

        logger.warn(`[MemoryService] miniSummary generation failed ${attempts}x for ${id}; the turn keeps its raw text and is not retried`);

        sqlite.prepare(
            `UPDATE Nodes SET data = json_set(data, '$.properties.miniSummaryExhaustedAt', ?) WHERE id = ?`
        ).run(new Date().toISOString(), id);

        return true
    }

    /**
     * @summary Reversibly archives a single `AGENT_MEMORY` graph node via the `archivedAt` marker —
     * used by the miniSummary backfill for structurally-un-summarizable rows (no Chroma content, so
     * the embedding never landed). Graph-only: a no-content row has no Chroma metadata row to stamp.
     * Idempotent via the `archivedAt IS NULL` guard; reversible by clearing `archivedAt`. The recall
     * and backfill pending queries already exclude `archivedAt`, so an archived node leaves both
     * surfaces. Mirrors {@link MemoryService#archiveMemoriesByAgentIdentity} (the by-identity
     * dual-store primitive), narrowed to one id and the graph store.
     * @param {Object} options
     * @param {String} options.id           The AGENT_MEMORY node id.
     * @param {String} [options.reason='']  Provenance, stored as `archivedReason`.
     * @returns {Boolean} `true` if a live (not-already-archived) row was archived.
     */
    archiveMemoryNode({id, reason = ''} = {}) {
        const sqlite = GraphService.db?.storage?.db;

        if (!sqlite || !id) {
            return false;
        }

        const archivedAt = new Date().toISOString(),
              info       = this._runMemoryArchiveSql(sqlite, true, 'id = ?', [id], archivedAt, reason);

        // Node-cache coherence: getContextFrontier reads the in-memory node cache, which the SQL
        // UPDATE does not touch. Mirror the marker — but only on a REAL archive (info.changes > 0),
        // so an idempotent re-run (the DB UPDATE no-ops, keeping the original archivedAt) does not
        // stamp a fresh timestamp on the cache and drift it from the persisted row.
        if (info.changes > 0) {
            this._setNodeCacheArchiveState([id], {archivedAt, archivedReason: reason});
        }

        return info.changes > 0;
    }

    /**
     * @summary Reconciles exact, owner-bound no-content archives against positive durable payload evidence.
     *
     * Operator maintenance only; this is not an MCP tool. Dry-run reports eligibility without clearing
     * markers. Apply rechecks the persisted row and identity tombstone in one transaction, then clears
     * only the graph archive fields. Raw content, ownership and summary-attempt counters are preserved.
     * @param {Object} options
     * @param {String[]} options.ids One to one hundred exact memory ids.
     * @param {Boolean} [options.apply=false] Apply the eligible repairs instead of reporting them.
     * @param {Function} [options.shouldYield] Cooperative lease-bound vote; remaining candidates are reported unprocessed.
     * @returns {Promise<Object>} Owner scope, per-id dispositions and repaired count; no raw content.
     */
    async reconcileNoContentArchives({ids, apply = false, shouldYield} = {}) {
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 ||
            ids.some(id => typeof id !== 'string' || !id.trim() || id !== id.trim()) || typeof apply !== 'boolean') {
            throw new TypeError('Reconciliation requires 1–100 exact memory ids and a boolean apply flag');
        }
        const userId        = normalizeUserId(RequestContextService.getUserId()),
              agentIdentity = normalizeAgentIdentityNodeId(RequestContextService.getAgentIdentityNodeId());
        if (!userId || !agentIdentity) throw new Error('Reconciliation requires a bound tenant and agent identity');

        const sqlite = GraphService.db?.storage?.db;
        if (!sqlite) throw new Error('The graph reconciliation store is unavailable');
        const selected  = [...new Set(ids.map(canonicalRawMemoryGraphId))],
              readOwned = sqlite.prepare(`SELECT data FROM Nodes WHERE id = ?
                  AND json_extract(data, '$.label') = 'AGENT_MEMORY'
                  AND json_extract(data, '$.properties.userId') = ?
                  AND json_extract(data, '$.properties.agentIdentity') = ?`),
              readArchive = sqlite.prepare(`SELECT 1 FROM Nodes WHERE id = ?
                  AND json_extract(data, '$.properties.archivedAt') IS NOT NULL
                  AND json_extract(data, '$.properties.archivedAt') != ''`),
              archiveId = `ARCHIVED_AGENT_IDENTITY:${agentIdentity}`,
              results = selected.map(id => {
                  const row = readOwned.get(id, userId, agentIdentity), properties = row && JSON.parse(row.data).properties;
                  return {id, status: !row ? 'not-owned-or-missing' :
                      properties.archivedAt && properties.archivedReason === 'no-content' ? 'candidate' : 'not-no-content-archive',
                      ...(row ? {snapshot: row.data} : {})};
              }),
              candidates = results.filter(row => row.status === 'candidate');
        let   yielded                                   = Boolean(shouldYield?.());
        const {walById, chromaById, unavailableSources} = candidates.length && !yielded && !readArchive.get(archiveId)
            ? await this._readBoundedContentEvidence(candidates.map(row => row.id), {labelPrefix: 'no-content reconciliation', defaultEmpty: false, allowPartial: true})
            : {walById: new Map(), chromaById: new Map(), unavailableSources: []};

        const clear = sqlite.prepare(`UPDATE Nodes SET data = ${SQL_CLEAR_ARCHIVE}
            WHERE id = ? AND data = ?
              AND json_extract(data, '$.label') = 'AGENT_MEMORY'
              AND json_extract(data, '$.properties.userId') = ?
              AND json_extract(data, '$.properties.agentIdentity') = ?
              AND json_extract(data, '$.properties.archivedReason') = 'no-content'`);
        sqlite.transaction(() => {
            const identityArchived = Boolean(readArchive.get(archiveId));
            for (const row of candidates) {
                if (yielded || shouldYield?.()) { yielded = true; row.status = 'unprocessed'; continue }
                if (identityArchived) { row.status = 'identity-archived'; continue }
                if (readOwned.get(row.id, userId, agentIdentity)?.data !== row.snapshot) { row.status = 'changed'; continue }
                const evidence = [chromaById.get(row.id), walById.get(row.id)].filter(Boolean);
                if (evidence.some(meta => meta.archivedAt)) { row.status = 'content-archived'; continue }
                if (evidence.some(meta => meta.userId != null && normalizeUserId(meta.userId) !== userId ||
                    meta.agentIdentity != null && normalizeAgentIdentityNodeId(meta.agentIdentity) !== agentIdentity)) {
                    row.status = 'content-owner-mismatch'; continue
                }
                const positive = evidence.some(meta => normalizeUserId(meta.userId) === userId &&
                    normalizeAgentIdentityNodeId(meta.agentIdentity) === agentIdentity &&
                    [meta.prompt, meta.response].some(value => typeof value === 'string' && value.trim()));
                if (!positive) { row.status = 'no-positive-content'; continue }
                row.status = apply ? (clear.run(row.id, row.snapshot, userId, agentIdentity).changes ? 'restored' : 'changed') : 'eligible';
            }
        })();

        this._setNodeCacheArchiveState(results.filter(row => row.status === 'restored').map(row => row.id));
        return {userId, agentIdentity, apply, unavailableSources, restored: results.filter(row => row.status === 'restored').length,
            ...(yielded ? buildLeaseYieldFields(results.filter(row => row.status === 'unprocessed').length) : {}),
            results: results.map(({id, status}) => ({id, status}))};
    }

    /**
     * @summary Backfills compact per-turn summaries for existing `AGENT_MEMORY` graph rows.
     *
     * Mirrors the inline {@link addMemory} enrichment path for pre-existing memories and for
     * turns written while the summarizer was unavailable. The scan is graph-first and SPLIT across
     * both ends of the backlog — a fresh reserve (newest) + an aged-drain bulk (oldest) — so the
     * aged tail converges instead of starving behind perpetual fresh inflow (see
     * `aiConfig.memoryService.miniSummaryBackfillFreshReserve`). Chroma is only joined by the selected node ids to
     * fetch that memory's own prompt/response. Updates merge `miniSummary` into the same graph node
     * through a tenant-preserving storage-layer merge, preserving tenant attribution (`userId`,
     * `agentIdentity`) and every other property already present on the row.
     *
     * Fail-soft by construction: a failure for one row never aborts the batch, and a later batch retries
     * it. A turn that times out or gets no text spends one of its attempts. A provider that fails for
     * every turn says nothing about the turns, so its failures count only in a sweep that also wrote a
     * summary. Without one the rows stay unmodified, and the scheduler backs off.
     *
     * @param {Object} [options]
     * @param {Number} [options.limit] Maximum rows to fetch. Defaults to
     *     `aiConfig.summarizationBatchLimit`.
     * @param {Number} [options.freshReserve] Of `limit`, how many newest rows to reserve before the
     *     remainder drains the oldest. Defaults to `aiConfig.memoryService.miniSummaryBackfillFreshReserve`; clamped to
     *     `limit`. Exposed for deterministic split-coverage tests.
     * @param {Number} [options.maxRunMs] Wall-clock budget for the run; defaults to
     *     `aiConfig.memoryService.miniSummaryBackfillMaxRunMs`. The loop stops starting new rows once reached and defers
     *     the remainder to the next sweep, keeping the supervised child under its watchdog.
     * @param {Function} [options.now] Clock seam (defaults to `Date.now`) for deterministic budget tests.
     * @param {Function} [options.shouldYield] Cooperative lease-bound vote at persisted-row boundaries.
     * @param {Number} [options.outerTimeoutMs] Outer per-item window; defaults to
     * `aiConfig.memoryService.miniSummaryTimeoutMs`. Exposed so a spec can make the REAL outer wrapper
     * reject inside a test budget — witnessing `timeout-outer` any other way times a different wrapper.
     * @param {Function} [options.buildMiniSummary] Optional summarizer seam. Returns `{summary, cause}`;
     * a bare string / `null` is accepted and its failure is tallied as `unspecified` rather than guessed.
     * @returns {Promise<Object>} Pass tallies, the same fields on **every** exit:
     * `processed` rows attempted · `updated` summaries written · `deferred` failures left pending ·
     * `missingContent` rows archived as un-summarizable · `exhausted` rows whose attempt budget is spent
     * (no longer retried, still recalled) · `restored` rows brought back from an archive ·
     * `runBudgetHit` whether the wall-clock budget stopped the run ·
     * `failedInner` / `failedOuter` failures by **control-flow branch** (falsy return vs escaped throw) —
     * a branch says WHICH path ran, never WHY, so neither may be read as a timeout verdict ·
     * `failureCauses` a per-cause tally (`timeout-inner`, `timeout-outer`, `no-model`, `empty-output`,
     * `provider-error`, `unspecified`) — the only field that carries the reason, and the only one a
     * consumer may use to name a binding timeout.
     */
    async backfillMiniSummaries({limit, freshReserve, buildMiniSummary, maxRunMs, shouldYield, outerTimeoutMs = aiConfig.memoryService.miniSummaryTimeoutMs, now = () => Date.now()} = {}) {
        const sqlite = GraphService.db?.storage?.db,
              tally  = {processed: 0, updated: 0, deferred: 0, missingContent: 0, exhausted: 0, restored: 0, runBudgetHit: false, failedInner: 0, failedOuter: 0, failureCauses: {}};

        if (!sqlite) {
            return tally;
        }

        // Fail loud on an unresolved leaf, before touching a single row. A stale operator overlay
        // resolves this to `undefined`, and a consumer-local fallback there would silently restore the
        // unbounded loop this sweep exists to bound — the config provider owns defaults, via the
        // template. Mirrors the `memoryWalConfigLeafGaps` stance: name what is missing and the remedy,
        // rather than run in a state whose whole point is that it cannot be observed from inside.
        if (!Number.isFinite(aiConfig.memoryService.miniSummaryMaxAttempts)) {
            throw new Error(
                'MemoryService.backfillMiniSummaries: memoryService.miniSummaryMaxAttempts is unresolved. ' +
                'Re-materialize the config overlay: node ai/scripts/setup/initServerConfigs.mjs --migrate-config'
            );
        }

        const defaultLimit = Number(aiConfig.summarizationBatchLimit) || 50;
        const boundedLimit = Math.max(1, Math.min(Number(limit) || defaultLimit, defaultLimit));
        const summarize    = buildMiniSummary || (options => this.buildMiniSummary(options));
        const runBudgetMs  = Number(maxRunMs) > 0 ? Number(maxRunMs) : aiConfig.memoryService.miniSummaryBackfillMaxRunMs;
        const startedAt    = now();

        // Split the batch across BOTH ends of the backlog. A single newest-first fetch is
        // LIFO — fresh add_memory rows land at the DESC top, so a newest-only batch re-summarizes
        // inflow forever while the aged tail starves. A fresh reserve (newest — feeds the summary
        // producer→consumer soft-gate + absorbs inflow) + an aged-drain bulk (oldest — converges the
        // starved tail). De-dup: the windows overlap once the backlog is shallower than the limit.
        const reserveBudget = Number.isInteger(freshReserve) && freshReserve >= 0 ? freshReserve : aiConfig.memoryService.miniSummaryBackfillFreshReserve;
        const reserve       = Math.min(reserveBudget, boundedLimit);
        const drainLimit    = boundedLimit - reserve;

        tally.restored = restoreTimedOutArchives(sqlite);

        const rows = [...new Set([
            ...queryPendingMiniSummaryIds(sqlite, {direction: 'DESC', limit: reserve}),
            ...queryPendingMiniSummaryIds(sqlite, {direction: 'ASC', limit: drainLimit})
        ])].map(id => ({id}));

        if (rows.length === 0) {
            return tally;
        }

        if (shouldYield?.()) {
            return {...tally, ...buildLeaseYieldFields(rows.length)};
        }

        let byId;
        try {
            const {walById, chromaById} = await this._readBoundedContentEvidence(rows.map(row => row.id), {labelPrefix: 'miniSummary backfill'});
            byId = chromaById;

            for (const [id, metadata] of walById) {
                const stored = byId.get(id);
                if (!stored?.prompt && !stored?.response) byId.set(id, metadata);
            }
        } catch (error) {
            logger.warn(`[MemoryService] miniSummary backfill deferred the whole batch (durable content unavailable, fail-soft): ${error.message}`);
            // Both branch counters stay 0: the content store was unreachable, so no generation was
            // attempted. Attributing these rows to either branch would report generation timeouts that
            // never happened and steer an adaptive consumer toward widening a window that is not the fault.
            return {...tally, processed: rows.length, deferred: rows.length};
        }

        // `failedInner` / `failedOuter` split the SAME failures the `deferred`/`exhausted` pair already
        // counts, by the branch they arrived on — because which branch a failure takes is a function of
        // the generation window, not a fixed property of the code. `generateMiniSummaryTimeoutMs` fires
        // inside `buildMiniSummary`, whose try/catch swallows it into a falsy return (inner); the outer
        // `miniSummaryTimeoutMs` wraps `summarize()` from outside, so its rejection escapes to the catch
        // below (outer). Widening the inner leaf past the outer one moves every failure from one branch
        // to the other while `deferred` and `exhausted` report an identical shape — so a consumer reading
        // only those totals goes blind at exactly the window an adaptive controller is actuating toward.
        // `failureCauses` is the dimension the branch counters cannot supply. A branch says WHICH code
        // path ran; a cause says WHY. `failedInner` counts every falsy-returning generation — a missing
        // provider and an exceeded window land on it identically — so a consumer that reads a branch as
        // a timeout verdict is asserting something no counter here measured. Causes are reported by the
        // summarizer and tallied verbatim; nothing is inferred from a branch.
        const providerFailures = [];
        let   yielded          = false;

        for (const row of rows) {
            if (shouldYield?.()) {
                yielded = true;
                break;
            }
            // Bound the run safely under the ProcessSupervisor watchdog: stop starting new rows once
            // the wall-clock budget is reached and defer the unprocessed remainder to the next
            // scheduled sweep, rather than risk a watchdog SIGKILL that makes zero forward progress.
            if (now() - startedAt >= runBudgetMs) {
                tally.runBudgetHit = true;
                break;
            }

            tally.processed++;

            // Intra-run progress so a long backfill is observable rather than silent. Written
            // directly to stderr — the channel ProcessSupervisor captures into orchestrator.log
            // (child stdout is ignored). Deliberately NOT the Provider-gated logger, whose stderr
            // routing would require mutating the read-only config Provider. The `[INFO]` prefix maps
            // to the supervisor's child-stderr level parser.
            if (tally.processed % 5 === 0) {
                console.error(`[INFO] [MemoryService] miniSummary backfill: ${tally.processed}/${rows.length} (${tally.updated} updated, ${tally.deferred + providerFailures.length} deferred)`);
            }

            const metadata = byId.get(row.id);
            if (!metadata || (!metadata.prompt && !metadata.response)) {
                // No recoverable content (the embedding never landed or was purged) — reversibly
                // archive the node so it leaves the pending set AND counts as progress, instead of
                // skipping it forever (a permanent backlog floor that also misfires the scheduler's
                // no-progress backoff). The pending + recall queries already exclude `archivedAt`.
                this.archiveMemoryNode({id: row.id, reason: 'no-content'});
                tally.missingContent++;
                continue;
            }

            let cause;

            try {
                const generated = await withTimeout(
                    summarize({prompt: metadata.prompt, response: metadata.response}),
                    outerTimeoutMs,
                    MINI_SUMMARY_OUTER_LABEL
                );

                // An injected summarizer may still return a bare string or null rather than the
                // `{summary, cause}` contract. Normalise it WITHOUT guessing: a bare failure reports
                // `unspecified`, never a plausible-looking cause. Inventing one here would recreate the
                // exact defect this contract exists to close — a consumer reading a cause that nothing
                // observed — and `unspecified` correctly denies a downstream timeout verdict.
                const isContract  = generated !== null && typeof generated === 'object',
                      miniSummary = isContract ? generated.summary : generated;

                if (miniSummary) {
                    tally[this.updateMemoryMiniSummary({id: row.id, miniSummary}) ? 'updated' : 'missingContent']++;
                    continue;
                }

                tally.failedInner++;
                cause = isContract && generated.cause || 'unspecified';
            } catch (error) {
                logger.warn(`[MemoryService] miniSummary backfill deferred for ${row.id} (fail-soft): ${error.message}`);

                // A thrown attempt is a failed attempt too. NOT the dominant path: `buildMiniSummary`
                // catches its own inner timeout and returns null, so the observed 20s timeout reaches
                // the falsy branch above. This covers what escapes that catch — a provider throwing
                // outside the timeout guard, or an injected summarizer — so neither path can loop.
                tally.failedOuter++;

                // The OUTER window, identified by code rather than message. Anything reaching here that
                // is not this wrapper's own rejection escaped the summarizer's guard entirely, so it is
                // an error rather than a window problem — and calling it a timeout would tell a widening
                // consumer to widen for something no window would have prevented.
                // Code AND label: the code names the family (every wrapper in the tree sets it), the label
                // names THIS window. A nested wrapper's rejection that escaped the summarizer is an error,
                // not a window problem — my own comment above said so while the code still called it a
                // timeout, which would tell a widening consumer to widen for something no window prevented.
                const isOuterWindow = error?.code === WITH_TIMEOUT_CODE &&
                                      error?.label === MINI_SUMMARY_OUTER_LABEL;

                cause = isOuterWindow ? 'timeout-outer' : 'provider-error';
            }

            tally.failureCauses[cause] = (tally.failureCauses[cause] || 0) + 1;

            if (cause === 'provider-error' || cause === 'no-model') {
                providerFailures.push(row.id);
            } else {
                tally[this._exhaustMiniSummaryAttempt(row.id) ? 'exhausted' : 'deferred']++;
            }
        }

        // Only a summary written in this sweep proves that the provider answers. Without that proof its
        // failures say nothing about the turns, so the turns keep their attempts.
        for (const id of providerFailures) {
            tally[tally.updated && this._exhaustMiniSummaryAttempt(id) ? 'exhausted' : 'deferred']++;
        }

        if (tally.runBudgetHit) {
            logger.info(`[MemoryService] miniSummary backfill hit the ${runBudgetMs}ms run budget after ${tally.processed}/${rows.length} row(s); deferring the remainder to the next sweep`);
        }

        // Completion line so the run ends with a visible tally, not silence (stderr → captured by the supervisor).
        // The cause tally is appended only when something failed: a starved plane is diagnosed from captured
        // stderr, not by a caller inspecting this return value, so the reason has to reach the log too — while a
        // healthy run keeps its existing shape rather than carrying an empty object every sweep.
        const causeEntries = Object.entries(tally.failureCauses),
              causeSuffix  = causeEntries.length
                  ? ` [causes: ${causeEntries.map(([cause, count]) => `${cause}=${count}`).join(', ')}]`
                  : '';

        console.error(`[INFO] [MemoryService] miniSummary backfill ${yielded ? 'yielded' : 'complete'}: ${tally.processed}/${rows.length} processed (${tally.updated} updated, ${tally.deferred} deferred, ${tally.missingContent} missing-content, ${tally.exhausted} exhausted)${causeSuffix}`);

        return {...tally, ...(yielded ? buildLeaseYieldFields(rows.length - tally.processed) : {})};
    }

    /**
     * @summary Executes a semantic search against the memory collection, preserving Pass-2 `compositeScore` and `reRanked`.
     * @param {Object} options
     * @param {String} options.query         The search query string.
     * @param {Number} options.nResults      The number of results to return.
     * @param {String} [options.sessionId]   Optional session ID to filter results.
     * @param {String} [options.memorySharing] Optional override for tenant isolation policy.
     * @param {String} [options.minTrustTier] Optional minimum accepted provenance trust tier.
     * @param {Boolean} [options.conceptWalk] Optional concept-graph walk enrichment flag.
     * @param {String} [options.agentIdentity] Optional author identity filter (`'@me'`, `'@<handle>'`, or `'all'`).
     * @param {String} [options.detail='full'] `'full'` (default) or `'summary'` (omits prompt/decisionContext/response).
     * @param {String} [options.projection] `'public'` (omits decisionContext on full detail) or `'private'`.
     * @param {String[]} [options.facets] Optional hard-inclusion facet filter (`decisions`, `failures`, `artifacts`; OR union; omitted/`[]` unfiltered).
     * @param {Boolean} [options.includeBoilerplate=false] Opt-in: when true, includes marked `'session-init'` rows (tombstoned `archivedAt` rows stay excluded).
     * @returns {Promise<{query: string, count: number, reRanked: boolean, results: Object[]}>}
     */
    async queryMemories({query, nResults, sessionId, memorySharing, minTrustTier, conceptWalk, agentIdentity, detail = 'full', projection, facets, includeBoilerplate = false}) {
        assertOneOf({value: detail, allowed: ['summary', 'full'], message: `Invalid detail "${detail}". Expected "summary" or "full".`});

        if (projection !== undefined) {
            assertOneOf({value: projection, allowed: ['public', 'private'], message: `Invalid projection "${projection}". Expected "public" or "private".`});
        }

        const facetFilter    = normalizeFacetFilter(facets);
        const authorScope    = SummaryService.constructor.resolveAuthorScope(agentIdentity);
        const authorVariants = SummaryService.constructor.expandAuthorScopeVariants(authorScope);

        try {
            if (minTrustTier && !this.constructor.trustTierRanks.has(minTrustTier)) {
                return buildInvalidTrustTierResponse('MEMORY_QUERY_INVALID_TRUST_TIER');
            }

            const {userId, policy, tenantScope} = this._resolveTenantChromaScope(memorySharing);

            // Quarantine guard: a fenced (known-corrupt, awaiting-repair) collection is NOT served — fail-fast to
            // an empty result rather than serve a corrupt index. The autonomous quarantine heal sets the fence.
            if (await isCollectionQuarantined(aiConfig.collections.memory, {dir: aiConfig.orchestrator.recoveryActuator.servingFenceDir})) {
                return {results: [], quarantined: true};
            }

            const collection = await StorageRouter.getMemoryCollection();
            const queryArgs  = {
                queryTexts: [query],
                nResults,
                // 'distances' is load-bearing — the Dual-Pass re-ranker's semantic score needs it (else topology-only).
                include   : ['metadatas', 'distances']
            };

            if ((tenantScope === null && userId && policy === 'legacy') || minTrustTier || facetFilter) {
                queryArgs.nResults = nResults * 5;
            }

            const where = buildMemoryQueryWhere({sessionId, tenantScope, authorVariants, facetFilter, includeBoilerplate});

            if (where) queryArgs.where = where;

            const searchResult = await runWithProviderActivityContext({operationStage: 'mc-query-embedding', service: 'memory-core'}, () =>
                collection.query(queryArgs));

            // The re-ranker stays non-throwing on a corrupt/unqueryable collection but stamps a
            // `_degraded` marker. Surface it as an explicit degraded envelope so a failed query path
            // is distinguishable from a genuine no-match (which returns count:0 WITHOUT `degraded`).
            if (searchResult?._degraded) {
                return buildDegradedQueryResponse({
                    searchResult,
                    defaultCollection: 'memory',
                    surfaceLabel     : 'Memory',
                    query
                });
            }

            const reRanked        = Boolean(searchResult._reRanked);
            let   ids             = searchResult.ids?.[0] || [];
            let   distances       = searchResult.distances?.[0] || [];
            let   metadatas       = searchResult.metadatas?.[0] || [];
            let   compositeScores = reRanked && Array.isArray(searchResult.compositeScores?.[0])
                ? searchResult.compositeScores[0]
                : null;
            const keepIndices = indices => {
                ids       = indices.map(i => ids[i]);
                distances = indices.map(i => distances[i]);
                metadatas = indices.map(i => metadatas[i]);
                if (compositeScores) compositeScores = indices.map(i => compositeScores[i]);
            };

            // Tombstone exclusion: archived rows (metadata.archivedAt set) are dropped from
            // recall. UNCONDITIONAL — the legacy/trust post-filter below only runs for some policies,
            // so the exclusion cannot live there. A dropped archived row reads as a genuine no-match.
            if (metadatas.some(m => m?.archivedAt)) {
                keepIndices(metadatas.flatMap((m, i) => m?.archivedAt ? [] : [i]));
            }

            const trustContext = {
                nodes        : readSafeAgentIdentityNodes(GraphService.db?.storage?.db),
                confersFormer: formerLoginsConferTrust()
            };

            if ((userId && policy === 'legacy') || minTrustTier || facetFilter) {
                const filteredIndices = [];
                for (let i = 0; i < metadatas.length; i++) {
                    const tenantMatch = !userId || policy !== 'legacy' || matchesLegacyTenant({ownerId: metadatas[i]?.userId, userId, sharedUserId: SHARED_USER_ID});
                    const trustMatch  = this.constructor.matchesMinTrustTier(metadatas[i], minTrustTier, trustContext);
                    const facetMatch  = matchesRequestedFacets(metadatas[i], facetFilter);

                    if (tenantMatch && trustMatch && facetMatch) {
                        filteredIndices.push(i);
                        if (filteredIndices.length === nResults) break;
                    }
                }
                keepIndices(filteredIndices);
            }

            let   malformedTimestamps = 0;
            const miniSummaryById     = detail === 'summary' ? this._getMiniSummariesByIds(ids) : null;

            const shapeMemoryRow = (row, metadata = {}, summaryMap = miniSummaryById) => {
                if (detail === 'summary') {
                    const storedSummary = summaryMap?.get(row.id)
                        || summaryMap?.get(canonicalRawMemoryGraphId(row.id))
                        || metadata.miniSummary
                        || null;
                    const rowFacets                                                                                                              = extractMemoryFacets({...metadata, ...row});
                    const {id, sessionId, timestamp, type, agentIdentity, trustTier, distance, relevanceScore, compositeScore, via, conceptPath} = row;
                    return {
                        id, sessionId, timestamp, type, agentIdentity, ...projectClientProvenance({...metadata, ...row}), trustTier, distance, relevanceScore,
                        decisions: rowFacets.decisions,
                        failures : rowFacets.failures,
                        artifacts: rowFacets.artifacts,
                        ...(compositeScore !== undefined && {compositeScore}),
                        ...this._resolveMiniSummaryFields(storedSummary, metadata),
                        ...(via !== undefined && {via}),
                        ...(conceptPath !== undefined && {conceptPath})
                    };
                }

                const {thought, ...rest} = row;
                if (projection === 'public') delete rest.decisionContext;
                return rest;
            };

            const memories = ids.map((id, index) => {
                const metadata  = metadatas[index] || {};
                const trustTier = this.constructor.resolveMemoryTrustTier(metadata, trustContext);
                const base      = projectBaseMemoryRow(id, metadata);

                if (base.timestamp === null) malformedTimestamps++;

                return shapeMemoryRow({
                    ...base,
                    agentIdentity: metadata.agentIdentity || null,
                    trustTier,
                    ...projectQueryScores({distances, compositeScores, index})
                }, metadata);
            });

            // Opt-in concept-anchored wrap (default OFF → the block above is the byte-identical flat
            // path). The walk augments — never displaces — the embedding top-k with concept-neighborhood
            // memories, each re-authorized through the SAME tenant/tombstone/trust gate via
            // buildMemoryResolveCandidate (the direct get bypasses the where clause, so the gate re-applies it).
            let results          = memories,
                conceptWalkEvent = null;

            if (conceptWalk) {
                const {candidates, event} = await enrichWithConceptWalk({
                    graphService         : GraphService,
                    query,
                    candidates           : memories,
                    conceptWalk          : true,
                    traversableNodeLabels: ['AGENT_MEMORY'], // this surface's eligible candidate type
                    traversableEdgeTypes : CONCEPT_EXPANSION_EDGE_TYPES, // (i) expansion: walk THROUGH concept↔concept relations only
                    terminalEdgeTypes    : MEMORY_TERMINAL_EDGE_TYPES, // (i) terminal admission: only MENTIONED_IN/TAGGED_CONCEPT→AGENT_MEMORY hydrates (an arbitrary SENT_TO→memory is rejected)
                    resolveCandidate     : buildMemoryResolveCandidate({
                        collection,
                        userId,
                        policy,
                        sessionId,
                        minTrustTier,
                        facets             : facetFilter,
                        includeBoilerplate : Boolean(includeBoilerplate),
                        sharedUserId       : SHARED_USER_ID,
                        resolveTrustTier   : metadata      => this.constructor.resolveMemoryTrustTier(metadata, trustContext),
                        matchesMinTrustTier: (metadata, m) => this.constructor.matchesMinTrustTier(metadata, m, trustContext)
                    }),
                    emit: retrievalEvent => logger.info?.('[MemoryService] concept-walk retrieval', retrievalEvent)
                });

                const filteredCandidates = authorVariants !== null
                    ? candidates.filter(c => SummaryService.constructor.matchesAuthorScope(c.agentIdentity ? [c.agentIdentity] : [], authorVariants))
                    : candidates;
                const walkSummaryMap = detail === 'summary'
                    ? this._getMiniSummariesByIds(filteredCandidates.map(c => c.id))
                    : null;
                results = filteredCandidates.map(c =>
                    (detail === 'summary' && !('summaryFallback' in c)) || (detail === 'full' && projection === 'public' && ('decisionContext' in c || 'thought' in c))
                        ? shapeMemoryRow(c, c, walkSummaryMap)
                        : c
                );
                conceptWalkEvent = event;
            }

            return {
                _channelSeparation: CHANNEL_SEPARATION_NOTICE,
                query,
                count             : results.length,
                reRanked,
                results,
                ...(conceptWalk ? {conceptWalk: conceptWalkEvent} : {}),
                // Present only when non-zero: absence means every projected row resolved cleanly.
                ...(malformedTimestamps > 0 && {malformedTimestamps})
            };
        } catch (error) {
            return buildLoggedErrorResponse('Error querying memories', 'Failed to query memories', 'MEMORY_QUERY_ERROR', error);
        }
    }

    /**
     * @summary Executes the Context Priming Engine to fetch the topological frontier and hydrate semantic contexts.
     *
     * Defaults to `projection: 'compact'`, returning `totalNeighbors`, `neighborCounts` by node label,
     * `topology` (`frontier: {id, type, name}` and the top `neighborLimit` `strategicNeighbors` by weight
     * without `description`), and the top `neighborLimit` `semanticContexts` trimmed to
     * `{nodeId, name, weightedScore, trustTier}` plus the first 300 characters of `content`.
     * Pass `projection: 'full'` for the complete topology and untruncated semantic contexts, or `types`
     * to filter neighbors by node label in either projection.
     *
     * @param {Object} [options={}]
     * @param {'compact'|'full'} [options.projection='compact'] Response projection (`compact` or `full`).
     * @param {Number} [options.neighborLimit=12] Maximum strategic neighbors and semantic contexts returned in `compact` projection.
     * @param {String[]} [options.types] Optional node label filter (e.g. `['ISSUE', 'AGENT_MEMORY']`).
     * @returns {Promise<Object>}
     */
    async getContextFrontier({projection = 'compact', neighborLimit = 12, types} = {}) {
        return this.getContextFrontierWithProjection({projection, neighborLimit, types})
    }

    /**
     * @summary Internal D2 implementation behind the `get_context_frontier` MCP operation.
     * @param {Object} [options] Test seams and caller parameters; production reads the resolved MC child config.
     * @param {'compact'|'full'} [options.projection='compact']
     * @param {Number} [options.neighborLimit=12]
     * @param {String[]} [options.types]
     * @param {Object} [options.projectionConfig=aiConfig.orchestrator.corpusProjection]
     * @param {Function} [options.readProjectionReceipt=readCorpusProjectionReceipt]
     * @param {Map} [options.projectionCache=contextFrontierProjectionCache]
     * @returns {Promise<Object>}
     */
    async getContextFrontierWithProjection({
        projection = 'compact',
        neighborLimit = 12,
        types,
        projectionConfig = aiConfig.orchestrator.corpusProjection,
        readProjectionReceipt = readCorpusProjectionReceipt,
        projectionCache = contextFrontierProjectionCache
    } = {}) {
        assertOneOf({value: projection, allowed: ['compact', 'full'], message: `MemoryService.getContextFrontier: projection must be 'compact' or 'full', received ${JSON.stringify(projection)}`, ErrorClass: Error});

        const numericNeighborLimit = parsePositiveInt(neighborLimit, 'MemoryService.getContextFrontier: neighborLimit');

        if (types !== undefined && (!Array.isArray(types) || types.length === 0 || !types.every(type => typeof type === 'string' && type.trim().length > 0))) {
            throw new Error(`MemoryService.getContextFrontier: types must be a non-empty array of strings, received ${JSON.stringify(types)}`)
        }

        const normalizedTypes                                     = types ? types.map(type => type.trim()) : undefined;
        const {enabled, receiptPath, sourceRepository, sourceRef} = projectionConfig || {};
        const readAdmission                                       = () => resolveCorpusProjectionAdmission({
            enabled, receiptPath, sourceRepository, sourceRef,
            consumer   : CORPUS_PROJECTION_CONSUMER.contextFrontier,
            readReceipt: readProjectionReceipt,
            onReadError: error => logger.warn(`[MemoryService] Corpus projection receipt unavailable for Context Frontier: ${error.message}`)
        });

        try {
            const cacheKey = getContextFrontierProjectionCacheKey(projectionConfig, {
                      projection,
                      neighborLimit: numericNeighborLimit,
                      types        : normalizedTypes
                  }),
                  before   = await readAdmission();

            if (!before.admission.admitted) {
                return buildContextFrontierProjectionFallback({admission: before.admission, cache: projectionCache, cacheKey})
            }

            // 1. Traverse Graph Topology
            const topology = GraphService.getContextFrontier(normalizedTypes ? {types: normalizedTypes} : undefined);
            let view;

            if (!topology) {
                view = {message: 'No context frontier configured. Graph topology returns null.'}
            } else {
                // 2. Unpack mapping to map context to Chroma db entries
                const matchedNeighbors = Array.isArray(topology.strategicNeighbors) ? topology.strategicNeighbors : [];
                const semanticContexts = [];
                const collection       = await StorageRouter.getSummaryCollection();
                const userId           = normalizeUserId(RequestContextService.getUserId());

                for (const neighbor of matchedNeighbors) {
                    if (neighbor.semanticVectorId) {
                        try {
                            const {content, metadata} = await fetchNeighborSummaryDocument(collection, neighbor.semanticVectorId, userId);

                            if (content) {
                                const {id: nodeId, name, relationship, weight} = neighbor;
                                const trustTier                                = this.constructor.resolveSummaryTrustTier(metadata),
                                      trustWeight   = this.constructor.getFrontierTrustWeight(trustTier),
                                      weightedScore = Number(((Number(weight) || 0) * trustWeight).toFixed(6));

                                semanticContexts.push({
                                    nodeId, name, relationship, weight,
                                    trustTier, trustWeight, weightedScore, content, metadata
                                })
                            }
                        } catch (e) {
                            logger.warn(`[MemoryService] Failed to fetch vector ${neighbor.semanticVectorId} for node ${neighbor.id}`)
                        }
                    }
                }

                const sortedSemanticContexts = semanticContexts.sort((a, b) =>
                    (b.weightedScore - a.weightedScore) || (b.weight - a.weight)
                );

                if (projection === 'full') {
                    view = {_channelSeparation: CHANNEL_SEPARATION_NOTICE, topology, semanticContexts: sortedSemanticContexts}
                } else {
                    const neighborCounts = {};

                    for (const neighbor of matchedNeighbors) {
                        const typeKey = neighbor.type || 'UNKNOWN';
                        neighborCounts[typeKey] = (neighborCounts[typeKey] || 0) + 1;
                    }

                    const compactNeighbors = matchedNeighbors.slice(0, numericNeighborLimit).map(
                              ({id, type, name, relationship, weight, direction}) => ({id, type, name, relationship, weight, direction})
                          ),
                          compactSemanticContexts = sortedSemanticContexts.slice(0, numericNeighborLimit).map(
                              ({nodeId, name, weightedScore, trustTier, content}) => ({
                                  nodeId, name, weightedScore, trustTier,
                                  content: typeof content === 'string' ? content.slice(0, 300) : content
                              })
                          );

                    view = {
                        _channelSeparation: CHANNEL_SEPARATION_NOTICE,
                        totalNeighbors    : matchedNeighbors.length,
                        neighborCounts,
                        topology          : {
                            frontier          : {
                                id  : topology.frontier?.id,
                                type: topology.frontier?.type,
                                name: topology.frontier?.name
                            },
                            strategicNeighbors: compactNeighbors
                        },
                        semanticContexts  : compactSemanticContexts
                    }
                }
            }

            if (!projectionConfig.enabled) return view;

            const after = await readAdmission();

            if (!after.admission.admitted || after.fingerprint !== before.fingerprint) {
                const admission = after.admission.admitted
                    ? {
                        ...after.admission,
                        admitted   : false,
                        fallback   : 'last-known-good',
                        reasonCode : 'projection-changed-during-read',
                        staleFacets: [...after.admission.requiredFacets]
                    }
                    : after.admission;

                return buildContextFrontierProjectionFallback({admission, cache: projectionCache, cacheKey})
            }

            const admittedView = {...view, projectionStatus: 'current', projectionAdmission: before.admission};

            rememberContextFrontierProjection(projectionCache, cacheKey, admittedView);

            return admittedView
        } catch (error) {
            return buildLoggedErrorResponse('Error running getContextFrontier', 'Failed to retrieve context frontier', 'CONTEXT_FRONTIER_ERROR', error);
        }
    }

    /**
     * @summary Contextualizes an agent by loading high-weight neighbors and episodic context for a target node,
     * and/or by searching the caller's tenant-scoped recent turns through the shared `query`/`files`/`ticket`
     * selector contract (ai/services/memory-core/helpers/briefingSelectors.mjs) — the same contract the
     * standalone `npx neo-memory-core` surface implements deterministically over SQLite.
     *
     * WORKSPACE SCOPE: selector searches bind to ONE workspace before matching, ranking, and limiting.
     * An absent or blank `workspace` binds the plane's ACTIVE workspace — the corpus graph origin
     * (`neomjs/neo`), the same terminal fallback real recency reads apply to rows that carry no stored
     * workspace provenance (plane-native `addMemory` writes stamp none, so they resolve there). An
     * explicit key scopes to exactly that workspace — explicit slugs stay distinct from Git-derived
     * keys — and `'*'` opts into cross-workspace recall. Returned turns carry their resolved
     * `workspace` plus the harness provenance the store carries (`harness`/`agent`/`model` when present).
     *
     * MIXING RULE (exactly one): `targetId` resolves FIRST — before limit and selector validation. An
     * unknown `targetId` returns `NODE_NOT_FOUND` regardless of any supplied selectors or limit. A known
     * `targetId` returns the legacy `{target, context}` brief verbatim; when selectors are also supplied,
     * the brief is enriched with the selector-matched `decisions`, `failures`, `artifacts`, and `turns`.
     * A known `targetId` combined with a malformed selector — an unparseable ticket string OR a
     * wrong-typed axis (non-string `query`, non-array `files` or non-string entries, non-string
     * `ticket`, non-string `workspace`) — fails closed with `INVALID_PARAMETERS`
     * AFTER the graph lookup succeeds — distinct from the unknown-target `NODE_NOT_FOUND`.
     * Without `targetId`, the call is a pure selector search over the caller's tenant-scoped recent
     * turns: zero matches returns a valid empty briefing (`count: 0`), never an error — explicitly
     * distinct from `NODE_NOT_FOUND`. A FAILED recency read (the `query_recent_turns` error envelope)
     * surfaces verbatim for pure and mixed calls alike — it is never composed into a successful
     * zero-count briefing; a genuine empty page (including the tenant-scoped fail-closed empty read)
     * still returns the valid empty briefing. At least one of `targetId`, `query`, `files`, `ticket`
     * must be supplied (`INVALID_PARAMETERS` otherwise; `workspace` alone supplies no axis).
     * Limit contract: a supplied value below 1 fails closed with `INVALID_PARAMETERS` on the selector
     * surface and for negative values everywhere — EXCEPT the legacy targetId-only call with limit
     * exactly 0, which keeps the pre-selector behavior (the target with an empty context). An absent
     * or unparseable limit keeps the default.
     *
     * @param {Object} options
     * @param {String} [options.targetId] The Target Epic / Node ID to brief against. Resolves first, before limit and selector validation.
     * @param {String} [options.query] Optional lexical query; every token must match and the axis ranks within the narrowed pool (match strength, then recency).
     * @param {String[]} [options.files] Optional normalized relative paths (structured artifacts or exact path mentions; root-level names match bare and `./`-prefixed occurrences).
     * @param {String} [options.ticket] Optional project-local ticket reference ('#42' [not-ticket-ref: selector-syntax example], '42', or 'owner/repo#42' [not-ticket-ref: selector-syntax example]).
     * @param {String} [options.workspace] Optional workspace scope: absent/blank binds the active workspace (the corpus graph origin), an explicit key scopes to exactly that workspace, and '*' opts into cross-workspace recall.
     * @param {Number} [options.limit=5] Max context neighbors (legacy targetId brief) and max selector-matched turns (clamped 1..50; supplied values below 1 are rejected, except the legacy targetId-only zero).
     * @returns {Promise<Object>}
     */
    async preBriefSession({targetId, query, files, ticket, workspace, limit = 5} = {}) {
        try {
            const hasTarget = typeof targetId === 'string' && targetId.trim().length > 0;

            // MIXING RULE: `targetId` resolves FIRST — before limit and selector validation — so an
            // unknown target returns NODE_NOT_FOUND regardless of any supplied selectors or limit.
            let brief    = null;
            let baseNode = null;

            if (hasTarget) {
                baseNode = GraphService.getNode({ id: targetId });
                if (!baseNode) {
                    return {error: `Node ${targetId} not found in the Native Graph.`, code: 'NODE_NOT_FOUND'};
                }
            }

            // Selectors normalize before the limit resolves (pure derivation, no side effects) so the
            // legacy zero-limit exception below can tell a targetId-only call from a selector call.
            const selectors = normalizeBriefingSelectors({query, files, ticket});

            // Limit resolves after the target: supplied values below 1 fail closed (zero must never
            // silently become the default limit); absent or unparseable input keeps the default.
            // Legacy contract: a targetId-only call with limit EXACTLY 0 keeps the pre-selector
            // behavior — the target with an empty context (the neighbor slice yields none) — instead
            // of failing closed. The selector surface has no legacy equivalent, so zero stays
            // rejected there, and negative values stay rejected on every call shape.
            const limitResolution = resolvePreBriefLimit(limit, {defaultValue: 5, maxValue: 50});
            const legacyZeroLimit = hasTarget && !selectors.supplied && !limitResolution.ok && limitResolution.raw === 0;
            if (!limitResolution.ok && !legacyZeroLimit) {
                return {error: limitResolution.error, code: 'INVALID_PARAMETERS'};
            }
            const turnLimit = legacyZeroLimit ? 0 : limitResolution.value;

            // Malformed supplied axes (wrong types) fail closed AFTER the graph lookup succeeded —
            // the same position as the unparseable-ticket rule — instead of silently degenerating
            // into "axis not supplied" and returning a legacy brief. Target-first is preserved: an
            // unknown target still returns NODE_NOT_FOUND above, before this validation runs.
            const axisErrors = describeInvalidSelectorAxes(selectors, {query, files, ticket});
            if (workspace !== undefined && workspace !== null && typeof workspace !== 'string') {
                axisErrors.push(`Invalid workspace selector: expected a string, received ${JSON.stringify(workspace)}.`);
            }

            // Workspace scope: absent/blank binds the plane's ACTIVE workspace — the corpus graph
            // origin, the same terminal fallback real recency reads apply to workspace-less rows —
            // an explicit key scopes to exactly that workspace (slugs stay distinct from Git-derived
            // keys), and '*' opts into cross-workspace recall. The scope binds before matching,
            // ranking, and limiting inside _searchBriefingTurns.
            const workspaceScope = typeof workspace === 'string' && workspace.trim()
                ? workspace.trim()
                : CORPUS_GRAPH_ORIGIN;

            if (axisErrors.length > 0 || (!hasTarget && !selectors.supplied)) {
                return {
                    error: axisErrors.length > 0
                        ? axisErrors.join(' ')
                        : 'pre_brief_session requires targetId or at least one of query, files, ticket.',
                    code: 'INVALID_PARAMETERS'
                };
            }

            if (hasTarget) {
                let {neighbors} = GraphService.getNeighbors(limitResolution.raw > 50 ? { id: targetId, limit: limitResolution.raw } : { id: targetId });

                // Focus purely on highest-weight semantic and architectural relationships
                neighbors = Array.isArray(neighbors)
                    ? neighbors
                        .filter(n => n.weight >= 0.5) // filter weak noise
                        .sort((a, b) => b.weight - a.weight)
                        .slice(0, limitResolution.raw)
                    : [];

                brief      = {target: baseNode, context: []};
                const collection = await StorageRouter.getSummaryCollection(),
                      userId     = normalizeUserId(RequestContextService.getUserId());

                for (const neighbor of neighbors) {
                    let episodicContext = null;

                    if (neighbor.semanticVectorId) {
                        try {
                            ({content: episodicContext} = await fetchNeighborSummaryDocument(collection, neighbor.semanticVectorId, userId));
                        } catch (e) {
                             // Missing vector is fine, we still have structural graph data
                        }
                    }

                    const {id, type, name, relationship, weight} = neighbor;
                    brief.context.push({id, type, name, relationship, weight, episodicContext});
                }

                brief._channelSeparation = CHANNEL_SEPARATION_NOTICE;
            }

            // Legacy targetId-only calls keep the exact pre-existing result shape.
            if (!selectors.supplied) {
                return brief;
            }

            const selectorBrief = await this._searchBriefingTurns(selectors, turnLimit, workspaceScope);

            // A failed recency read surfaces its error envelope verbatim — pure and mixed calls
            // alike — never merged into a successful brief.
            if (selectorBrief && typeof selectorBrief.code === 'string' && !Array.isArray(selectorBrief.turns)) {
                return selectorBrief;
            }

            // Documented mixing rule: legacy target fields verbatim + selector-matched briefing fields.
            return brief ? {...brief, ...selectorBrief} : selectorBrief;

        } catch (error) {
            return buildLoggedErrorResponse('Error in preBriefSession', 'Failed to generate contextual brief', 'PRE_BRIEF_ERROR', error);
        }
    }

    /**
     * @summary Runs the shared selector contract over the caller's tenant-scoped recent turns and composes
     * the structured briefing envelope (`decisions`, `failures`, `artifacts`, `turns`).
     *
     * The candidate pool is the same tenant-scoped recency read `query_recent_turns` serves. A FAILED
     * read answers with the service's error envelope (`{error, message, code}`) and is returned
     * verbatim — never composed into a successful zero-count briefing; a genuine page, including the
     * tenant-scoped fail-closed EMPTY read (no resolvable tenant or agent identity), still composes a
     * valid empty briefing. The pool is a FIXED recency window (up to the `query_recent_turns` page
     * ceiling of 100 turns), independent of the output `limit`: selectors apply to the whole window
     * first and `limit` then caps only the returned turns, so which turns can match never changes
     * with `limit`.
     *
     * Workspace scope binds BEFORE matching, ranking, and limiting: each candidate's workspace
     * provenance (turn or metadata `workspace`/`workspaceKey`, first nonblank) falls back to the
     * corpus graph origin for legacy rows, and only candidates inside `workspaceScope` are judged —
     * `'*'` admits every workspace (explicit cross-workspace recall). Ticket locality still derives
     * from each candidate turn's own workspace key, matching the standalone backend's stored
     * workspace key. `query` matches every token and ranks within the narrowed pool by match
     * strength (query-token occurrence count) before recency; without a query the pool keeps pure
     * recency order. Returned turns carry their resolved `workspace`, `projectionPending`, and the
     * harness provenance the store carries (`harness`/`agent`/`model` when present).
     *
     * @param {Object} selectors Normalized selectors from {@link normalizeBriefingSelectors}.
     * @param {Number} limit Maximum briefing turns (`1..50`), applied to the OUTPUT only.
     * @param {String} workspaceScope Resolved workspace scope: a workspace key, the corpus graph origin (active workspace), or '*' for cross-workspace recall.
     * @returns {Promise<Object>} Briefing envelope, or the recency read's error envelope when the read failed.
     * @protected
     */
    async _searchBriefingTurns(selectors, limit, workspaceScope = CORPUS_GRAPH_ORIGIN) {
        // Fixed recency window, independent of the output limit: the query_recent_turns page ceiling.
        const recency = await this.queryRecentTurns({
            agentIdentity: '@me',
            limit        : 100,
            detail       : 'full',
            projection   : 'private'
        });

        // Read failure vs empty page: queryRecentTurns answers failures with the service's error
        // envelope ({error, message, code}) and genuine pages — including genuine empty ones — with
        // a turns array. Anything without a turns array is a FAILED read: surface the envelope
        // verbatim instead of composing a successful zero-count briefing from it.
        if (!recency || !Array.isArray(recency.turns)) {
            return recency && typeof recency.code === 'string'
                ? recency
                : {error: 'Failed to query recent turns', code: 'RECENT_TURNS_ERROR'};
        }

        const candidateTurns = recency.turns;

        const metadataById = candidateTurns.length > 0
            ? await this._fetchMemoryMetadataWithWalFallback(
                candidateTurns.map(turn => turn.id),
                meta => !meta || (meta.prompt == null && meta.response == null)
            )
            : new Map();

        const matched = [];

        for (const turn of candidateTurns) {
            const meta   = metadataById.get(turn.id) || {};
            const facets = extractMemoryFacets(meta);
            const text   = [
                turn.prompt ?? meta.prompt,
                turn.decisionContext ?? meta.thought ?? meta.decisionContext,
                turn.response ?? meta.response,
                composeFacetSearchText(facets)
            ].filter(Boolean).join('\n');

            // Candidate workspace provenance (first nonblank across turn/metadata levels), with
            // the corpus-origin fallback for legacy rows that carry no stored workspace — the same
            // terminal fallback the active-workspace scope itself uses, so plane-native writes
            // (which stamp no workspace) resolve into the default scope. Empty/whitespace values
            // neither mask a valid later candidate nor qualify as provenance themselves.
            const workspaceKey = firstNonblankString(turn.workspace, turn.workspaceKey, meta.workspace, meta.workspaceKey) ?? CORPUS_GRAPH_ORIGIN;

            // Workspace scope binds before matching, ranking, and limiting: cross-workspace recall
            // happens only through the explicit '*' opt-in.
            if (workspaceScope !== '*' && workspaceKey !== workspaceScope) {
                continue;
            }

            if (!matchBriefingSelectors(
                {text, artifacts: facets.artifacts, workspaceKey},
                selectors,
                {workspaceKey: CORPUS_GRAPH_ORIGIN}
            )) {
                continue;
            }

            matched.push({turn, meta, facets, workspaceKey, hits: selectors.query ? scoreQueryTokenHits(text, selectors.query) : 0});
        }

        // Plane ranking: query-match strength within the narrowed pool first (a stronger hit
        // outranks a weaker one regardless of recency), then recency (newest first, id tiebreak).
        // Without a query axis every hit count is zero and the pool keeps pure recency order.
        matched.sort((a, b) =>
            (b.hits - a.hits) ||
            String(b.turn.timestamp).localeCompare(String(a.turn.timestamp)) ||
            String(b.turn.id).localeCompare(String(a.turn.id))
        );

        const page = matched.slice(0, limit);

        const turns = page.map(({turn, meta, facets, workspaceKey}) => ({
            id             : turn.id,
            sessionId      : turn.sessionId,
            timestamp      : turn.timestamp,
            workspace      : workspaceKey,
            projectionPending: turn.projectionPending === true,
            ...(firstNonblankString(meta.harness, meta.clientName) ? {harness: firstNonblankString(meta.harness, meta.clientName)} : {}),
            ...(firstNonblankString(meta.agent) ? {agent: firstNonblankString(meta.agent)} : {}),
            ...(firstNonblankString(meta.model) ? {model: firstNonblankString(meta.model)} : {}),
            summary        : this._rawSummaryFromMeta(meta) ?? turn.miniSummary ?? null,
            summaryFallback: true,
            decisions      : facets.decisions,
            failures       : facets.failures,
            artifacts      : facets.artifacts
        }));

        const aggregate = key => {
            const seen  = new Set();
            const items = [];

            for (const {facets} of page) {
                for (const item of facets[key]) {
                    if (!seen.has(item)) {
                        seen.add(item);
                        items.push(item);
                        if (items.length >= 50) {
                            return items;
                        }
                    }
                }
            }

            return items;
        };

        return {
            mode           : 'plane',
            workspace      : workspaceScope,
            selectors      : {
                query : selectors.query,
                files : selectors.files,
                ticket: selectors.ticket ? selectors.ticket.raw : null
            },
            count          : turns.length,
            decisions      : aggregate('decisions'),
            failures       : aggregate('failures'),
            artifacts      : aggregate('artifacts'),
            turns,
            harnesses      : [...new Set(turns.map(turn => turn.harness).filter(Boolean))].sort(),
            retrievalMode  : 'plane-recency',
            summaryFallback: true,
            _channelSeparation: CHANNEL_SEPARATION_NOTICE
        };
    }

    /**
     * Mutates the current Session/Epic focus of the Active Context Frontier.
     *
     * @summary Event-Ordering: This method triggers `GoldenPathSynthesizer.synthesizeGoldenPath()`
     * asynchronously (fire-and-forget). If invoked immediately after a local ticket file edit
     * (but BEFORE `SyncService` Stage 2 runs `IssueIngestor`), the Golden Path will be synthesized
     * using potentially *stale graph state*. This is an intentional architectural trade-off of the
     * event-driven model: priority updates (like pivoting to a new Epic) are immediate, while
     * substrate content updates rely on the async SyncService pipeline.
     * If this fires during Stage 2 ingestion mid-flight, SQLite handles concurrent reads safely,
     * though the synthesis might miss the in-flight ingestion data.
     *
     * @param {Object} options
     * @param {String} options.targetNodeId The semantic target ID.
     * @param {Number} [options.weight=1.0] Importance weighting.
     * @param {String} [options.relationship='STRATEGIC_PIVOT'] Relationships label.
     * @returns {Promise<Object>}
     */
    async mutateFrontier({targetNodeId, weight = 1.0, relationship = 'STRATEGIC_PIVOT'}) {
        try {
            if (!targetNodeId) {
                return {error: 'targetNodeId is required', code: 'INVALID_PARAMETERS'};
            }

            const result = GraphService.mutateFrontier({ targetNodeId, weight, relationship });

            // Trigger event-driven Golden Path Synthesis
            import('../../services/graph/GoldenPathSynthesizer.mjs').then(mod => {
                mod.default.synthesizeGoldenPath({
                    readFamilySource: () => readTenantFamilyRosterSource({aiConfig})
                }).catch(err => {
                    logger.error('[MemoryService] Event-driven Golden Path Synthesis failed:', err);
                });
            }).catch(err => {
                logger.error('[MemoryService] Failed to load GoldenPathSynthesizer:', err);
            });

            return {
                message: 'Successfully mutated the context frontier.',
                result
            };
        } catch (error) {
            return buildLoggedErrorResponse('Error running mutateFrontier', 'Failed to mutate context frontier', 'MUTATE_FRONTIER_ERROR', error);
        }
    }
}

export default Neo.setupClass(MemoryService);
