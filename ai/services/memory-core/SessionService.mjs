import aiConfig                                      from '../../mcp/server/memory-core/config.mjs';
import {readSecretCarrier}                           from '../shared/secretCarrier.mjs';
import Base                                          from 'neo.mjs/src/core/Base.mjs';
import {buildChatModel}                              from '../../provider/buildChatModel.mjs';
import {invokeWithGuardrail}                         from './helpers/consumerFrictionHelper.mjs';
import {withTimeout}                                 from './helpers/withTimeout.mjs';
import {appendWalEmbedMarker, readPendingWalRecords} from './helpers/memoryWalStore.mjs';
import {queryMiniSummariesMap}                       from './helpers/miniSummaryBacklog.mjs';
import {verifyPersistedVector}                       from './helpers/verifyPersistedVector.mjs';
import {
    canonicalizeSessionTurnInput,
    computeSessionTurnInputRevision,
    formatTurnDocumentForRead,
    resolveTurnDocumentForRead
} from './helpers/turnDocumentText.mjs';
import {
    acknowledgeSessionSummaryReceipt,
    recoverSessionSummaryReceipts,
    stageSessionSummaryReceipt
} from './helpers/sessionSummaryReceiptStore.mjs';
import {
    getFinalizedSessionIds,
    getFreshTurnPresenceSessionIds,
    hasFreshTurnPresenceForSession,
    isSessionFinalized,
    resolveLogicalSessionId          as lookupLogicalSessionId,
    resolveOwnerScope,
    resolveServerSessionIdForMessage as resolveMessageSessionId,
    resolveSessionForMemoryWrite     as resolveMemorySessionWrite,
    retireVerifiedSession
} from './helpers/sessionBindingStore.mjs';
import crypto                                                from 'crypto';
import GraphService                                          from './GraphService.mjs';
import {CORPUS_GRAPH_ORIGIN, CORPUS_PROJECTION_ORIGIN}       from '../graph/corpusProjectionContract.mjs';
import {capSessionsForSweep}                                 from './capSessionsForSweep.mjs';
import {TRUST_TIERS, TRUST_TIER_RANKS}                       from '../../graph/trustTiers.mjs';
import {lookupIdentityTrustTier, readGraphIdentityTrustById} from '../../graph/agentIdentityTrust.mjs';

import StorageRouter                     from './managers/StorageRouter.mjs';
import Json                              from 'neo.mjs/src/util/Json.mjs';
import fs                                from 'fs';
import path                              from 'path';
import os                                from 'os';
import logger                            from '../../mcp/server/memory-core/logger.mjs';
import {activeWakeSubscriptionStatusSql} from './wakeSubscriptionStatusPolicy.mjs';
import RequestContextService, {
    SHARED_USER_ID,
    normalizeUserId,
    resolveSummaryVisibilityUserId
} from '../../mcp/server/shared/services/RequestContextService.mjs';
import MemoryCoreRecorderService from './MemoryCoreRecorderService.mjs';

const CHROMA_SESSION_READ_TIMEOUT_MS = 10000;

const NEO_REPO_ALIASES = new Set([CORPUS_PROJECTION_ORIGIN, 'neo.mjs', CORPUS_GRAPH_ORIGIN, 'neomjs/neo.mjs']);

/**
 * @summary Returns the active SQLite handle backing `GraphService`, or `null` when unavailable.
 * @returns {Object|null}
 */
function getGraphDb() {
    return GraphService.db?.storage?.db || null;
}

/**
 * @summary Runs a synchronous SQLite callback against the active graph DB with uniform missing/error handling.
 * @param {String} errorLabel Prefix for `[SessionService]` warning logs on error.
 * @param {*} fallback Return value on SQLite error (and when DB is absent unless `missingFallback` overrides).
 * @param {Function} fn Callback receiving the live SQLite handle.
 * @param {Object} [options]
 * @param {*} [options.missingFallback=fallback] Return value when the graph DB is absent.
 * @param {String} [options.missingMessage] Optional warning message logged when the graph DB is absent.
 * @returns {*}
 */
function withGraphDb(errorLabel, fallback, fn, {missingFallback = fallback, missingMessage} = {}) {
    const db = getGraphDb();

    if (!db) {
        if (missingMessage) logger.warn(`[SessionService] ${missingMessage}`);
        return missingFallback;
    }

    try {
        return fn(db);
    } catch (error) {
        logger.warn(`[SessionService] ${errorLabel}: ${error.message}`);
        return fallback;
    }
}

/**
 * @summary Extracts bounded tool identifiers from a serialized `toolsUsed` turn metadata value.
 * @param {String} rawTools
 * @param {Set<String>} targetSet
 */
function recordToolsUsed(rawTools, targetSet) {
    const add    = value => targetSet.add(String(value).substring(0, 50)),
          toolId = entry => entry.name || entry.toolAction || entry.toolSummary || 'unknown_tool';

    try {
        const parsed = JSON.parse(rawTools);

        if (!Array.isArray(parsed)) {
            add(parsed);
            return;
        }

        for (const item of parsed) {
            if (!item) continue;

            if (typeof item !== 'string') {
                add(toolId(item));
                continue;
            }

            try {
                add(toolId(JSON.parse(item)));
            } catch {
                add(item);
            }
        }
    } catch {
        add(rawTools);
    }
}

/**
 * @summary Normalizes an `owner/repo` or short repository alias to a canonical repository token.
 * Only `neomjs/neo` aliases normalize to `CORPUS_PROJECTION_ORIGIN` (`'neo'`); any other repository
 * token normalizes to a distinct lowercase identifier so foreign references mark the session without
 * requiring an enumerated repository table.
 * @param {String|null|undefined} rawRepo
 * @returns {String|null}
 */
function normalizeRepoToken(rawRepo) {
    if (typeof rawRepo !== 'string') return null;
    const trimmed = rawRepo.trim().toLowerCase();
    if (!trimmed) return null;
    if (NEO_REPO_ALIASES.has(trimmed)) return CORPUS_PROJECTION_ORIGIN;
    if (trimmed.startsWith('neomjs/')) return trimmed.slice('neomjs/'.length);
    return trimmed;
}

/**
 * @summary Extracts `issue-N` graph node IDs discussed in a session summary and its turns.
 *
 * The Native Edge Graph projects only `CORPUS_GRAPH_ORIGIN` (`neomjs/neo`) under bare `issue-N` IDs.
 * - Qualified `neomjs/neo` issue references link `issue-N` directly; foreign qualified references
 *   (owner/repo qualifiers, short repo aliases, or foreign GitHub URLs) never link `issue-N`.
 * - Bare issue references link `issue-N` only when the session's detected repository
 *   context is unambiguously `neomjs/neo` (`sessionRepos.size === 1 && sessionRepos.has('neo')`).
 *
 * @param {...String} texts Summary and turn documents for the session.
 * @returns {String[]} Canonical `issue-N` node IDs to link as `DISCUSSED_IN`.
 */
export function extractSessionDiscussedIssueIds(...texts) {
    const linkedIssues  = new Set(),
          sessionRepos  = new Set(),
          residualTexts = [],
          urlIssueRegex = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:issues|pull)\/(\d+)\b/gi,
          urlRepoRegex  = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\b/gi,
          pathRepoRegex = /(?:^|[\s"'`(])(?:\/[^\s"'`)]*\/)?neomjs\/([A-Za-z0-9_.-]+)(?=[/\s"'`),.:;]|$)/gi,
          qualifiedRegex = /(?<![A-Za-z0-9_./-])(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\s*|([A-Za-z][A-Za-z0-9_.-]*)|(Stage|Brain|Institution|Skills|Neo)\s+(?:PR\s+|pull\s+|issue\s+|ticket\s+)?)#(\d+)\b/gi,
          bareIssueRegex = /(?<![A-Za-z0-9_./#-])(?:#|issue-)(\d+)\b/gi,
          toPositiveInt  = raw => {
              const n = Number(raw);
              return Number.isSafeInteger(n) && n > 0 ? n : null;
          },
          recordRepo     = rawRepo => {
              const repo = normalizeRepoToken(rawRepo);
              if (repo) sessionRepos.add(repo);
              return repo;
          },
          recordIssueRef = (rawRepo, rawNum) => {
              const repo = recordRepo(rawRepo),
                    num  = toPositiveInt(rawNum);
              if (repo === CORPUS_PROJECTION_ORIGIN && num !== null) linkedIssues.add(`issue-${num}`);
              return ' ';
          };

    for (const rawText of texts) {
        if (typeof rawText !== 'string' || !rawText) continue;

        for (const match of rawText.matchAll(urlRepoRegex))  recordRepo(match[1]);
        for (const match of rawText.matchAll(pathRepoRegex)) recordRepo(`neomjs/${match[1]}`);

        residualTexts.push(
            rawText
                .replace(urlIssueRegex,  (_, rawRepo, rawNum) => recordIssueRef(rawRepo, rawNum))
                .replace(qualifiedRegex, (_, fullRepo, neoSlug, shortLabel, rawNum) => recordIssueRef(fullRepo || neoSlug || shortLabel, rawNum))
        );
    }

    if (sessionRepos.size === 1 && sessionRepos.has(CORPUS_PROJECTION_ORIGIN)) {
        for (const masked of residualTexts) {
            for (const match of masked.matchAll(bareIssueRegex)) {
                const num = toPositiveInt(match[1]);
                if (num !== null) linkedIssues.add(`issue-${num}`);
            }
        }
    }

    return Array.from(linkedIssues);
}

/**
 * @summary Service for handling session summarization and drift detection.
 *
 * **Architecture & Strategy:**
 * The primary challenge in managing session summaries is that agents are stateless and sessions
 * rarely have a clean, explicit "end" event (e.g., crashes, network disconnects, or simply stopping work).
 *
 * To address this, this service employs an **"Eventual Consistency"** strategy for summarization:
 * 1.  **Startup Scan:** On initialization, we scan for sessions that have been active recently (last 30 days).
 * 2.  **Drift Detection:** We compare the actual number of memories in the database against the `memoryCount`
 *     recorded in the existing summary.
 * 3.  **Self-Healing:** If the counts differ (indicating new memories added or old ones deleted), we
 *     trigger a re-summarization.
 *
 * **Parallel Sessions Trade-off:**
 * In a scenario where multiple sessions are running in parallel (e.g., Session A and Session B),
 * the drift sweep skips sessions whose latest graph-backed `AGENT_MEMORY` is still inside the
 * active-agent idle threshold. Stale/crashed sessions remain eligible for self-healing, and
 * explicit disconnect markers still summarize through the `SummarizationJobs.pending` path.
 *
 * @class Neo.ai.services.memory-core.SessionService
 * @extends Neo.core.Base
 * @singleton
 */
class SessionService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.memory-core.SessionService'
         * @protected
         */
        className: 'Neo.ai.services.memory-core.SessionService',
        /**
         * @member {String|null} _legacySessionId=crypto.randomUUID()
         * @protected
         */
        _legacySessionId: crypto.randomUUID(),
        /**
         * @member {Object|null} memoryCollection_=null
         * @protected
         * @reactive
         */
        memoryCollection_: null,
        /**
         * @member {Object|null} model_=null
         * @protected
         * @reactive
         */
        model_: null,
        /**
         * @member {Object|null} sessionsCollection_=null
         * @protected
         * @reactive
         */
        sessionsCollection_: null,
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    static trustTierRanks = TRUST_TIER_RANKS

    /**
     * @summary Resolves source-memory provenance for a derived session summary.
     *
     * A session summary is derived content: it must retain the most restrictive trust tier of
     * its source memories so the summarizer cannot launder lower-trust material into its own
     * higher-trust identity. Unknown or pre-provenance memories therefore collapse to
     * `unclassified`.
     *
     * @param {Object[]} [metadatas=[]] Source memory metadata rows.
     * @param {Map<String, String>} [identityTiers] Pre-read graph trust map (defaults to live GraphService SQLite).
     * @returns {{sourceAgentIdentities: String[], sourceTrustTier: String, unclassifiedSourceCount: Number}}
     */
    static resolveSummarySourceProvenance(metadatas = [], identityTiers = readGraphIdentityTrustById(getGraphDb())) {
        const sourceAgentIdentities = new Set(),
              unclassifiedRank      = this.trustTierRanks.get(TRUST_TIERS.UNCLASSIFIED),
              rankOf                = tier => this.trustTierRanks.get(tier) ?? unclassifiedRank;
        let   sourceTrustTier         = null,
              unclassifiedSourceCount = 0;

        for (const metadata of metadatas || []) {
            const agentIdentity = typeof metadata?.agentIdentity === 'string' && metadata.agentIdentity ? metadata.agentIdentity : null,
                  trustTier     = lookupIdentityTrustTier(identityTiers, agentIdentity);

            if (agentIdentity) sourceAgentIdentities.add(agentIdentity);
            if (trustTier === TRUST_TIERS.UNCLASSIFIED) unclassifiedSourceCount++;
            if (sourceTrustTier === null || rankOf(trustTier) > rankOf(sourceTrustTier)) sourceTrustTier = trustTier;
        }

        return {
            sourceAgentIdentities: [...sourceAgentIdentities],
            sourceTrustTier      : sourceTrustTier || TRUST_TIERS.UNCLASSIFIED,
            unclassifiedSourceCount
        };
    }

    /**
     * @summary Initializes the active session summarization model from Memory Core provider config.
     *
     * The OpenAI-compatible path uses the shared `Neo.ai.provider.OpenAiCompatible` chat-completions
     * abstraction so local models such as Qwen3-8b remain operator-configured models, not bespoke
     * Memory Core provider classes. The provider configs are refreshed before each summary request to
     * preserve the existing runtime-config mutation behavior used by tests and embedded operators.
     *
     * @param {Object} config
     */
    construct(config) {
        super.construct(config);

        this._transportConversationDigests = new Map();
        this._degradedSessionBindings      = new Map();

        logger.info(`[SessionService] Initialized new fallback session: ${this._legacySessionId}`);

        if (aiConfig.modelProvider === 'gemini') {
            const GEMINI_API_KEY = aiConfig.geminiApiKey;
            if (!GEMINI_API_KEY) {
                logger.warn('⚠️  [Startup] GEMINI_API_KEY not set for generation model.');
                return;
            }
        }

        // Delegate to `buildChatModel` so the dispatch is testable + unknown
        // provider names throw loudly rather than silently fall through to Gemini.
        if (aiConfig.modelProvider === 'openAiCompatible') {
            logger.info(`[SessionService] Initializing generation model via OpenAI-Compatible API (${aiConfig.openAiCompatible.model})`);
        } else if (aiConfig.modelProvider === 'ollama') {
            logger.info(`[SessionService] Initializing generation model via native Ollama (${aiConfig.ollama.model})`);
        } else if (aiConfig.modelProvider === 'gemini') {
            logger.info(`[SessionService] Initializing generation model via Gemini (${aiConfig.modelName})`);
        }

        this.model = buildChatModel({
            modelProvider           : aiConfig.modelProvider,
            openAiCompatibleConfig  : aiConfig.openAiCompatible,
            ollamaConfig            : aiConfig.ollama,
            geminiApiKey            : readSecretCarrier({value: aiConfig.geminiApiKey, file: aiConfig.geminiApiKeyFile, valueName: 'geminiApiKey', fileName: 'geminiApiKeyFile'}),
            geminiModelName         : aiConfig.modelName,
            providerActivityRecorder: MemoryCoreRecorderService,
            providerActivityService : 'memory-core'
        });
    }

    /**
     * @returns {String|null}
     */
    get currentSessionId() {
        return RequestContextService.getSessionId() || this._legacySessionId;
    }

    /**
     * @param {String|null} value
     */
    set currentSessionId(value) {
        this._legacySessionId = value;
    }

    /**
     * @summary Records a distinct conversation digest observed on a transport so multi-conversation
     * transports can never be mistaken for proven-exclusive single-conversation transports.
     * @param {String} transportId
     * @param {String} keyDigest
     */
    noteTransportConversation(transportId, keyDigest) {
        if (!transportId || !keyDigest) return;
        let seen = this._transportConversationDigests.get(transportId);
        if (!seen) {
            seen = new Set();
            this._transportConversationDigests.set(transportId, seen);
        }
        seen.add(keyDigest);
    }

    /**
     * @summary Returns true when more than one distinct conversation key has been observed on `transportId`.
     * @param {String} transportId
     * @returns {Boolean}
     */
    isTransportMultiConversation(transportId) {
        return (this._transportConversationDigests.get(transportId)?.size || 0) > 1;
    }

    /**
     * @summary Releases transport-only tracking when a Streamable HTTP transport closes.
     * Never queues or finalizes logical session summary work.
     * @param {String} transportId
     */
    clearTransportTracking(transportId) {
        transportId && this._transportConversationDigests.delete(transportId);
    }

    /**
     * @summary Resolves the logical Memory Core session id for an `add_memory` write.
     * @param {Object} [options]
     * @param {String} [options.sessionId] Explicit caller-supplied session id (Option C).
     * @param {String} [options.writerKey] Stamped writerKey carried on the call.
     * @param {String} [options.writerTurn] Stamped writerTurn carried on the call.
     * @returns {Object} Resolved session descriptor or structured conflict/ownership error envelope.
     */
    resolveSessionForMemoryWrite({sessionId, writerKey, writerTurn} = {}) {
        return resolveMemorySessionWrite(getGraphDb(), {
            explicitSessionId           : sessionId,
            writerKey,
            writerTurn,
            context                     : RequestContextService.get() || {},
            fallbackMap                 : this._degradedSessionBindings,
            isTransportMultiConversation: id => this.isTransportMultiConversation(id),
            onTransportConversation     : (id, digest) => this.noteTransportConversation(id, digest)
        });
    }

    /**
     * @summary Resolves the server-owned logical session id for `add_message`.
     * Returns `null` when the call carries no verified binding evidence so Option C callers retain
     * their owner-validated `originSessionId`.
     * @param {Object} [args]
     * @returns {String|null}
     */
    resolveServerSessionIdForMessage(args = {}) {
        return resolveMessageSessionId(getGraphDb(), {
            writerKey                   : args?.writerKey,
            writerTurn                  : args?.writerTurn,
            context                     : RequestContextService.get() || {},
            fallbackMap                 : this._degradedSessionBindings,
            isTransportMultiConversation: id => this.isTransportMultiConversation(id),
            onTransportConversation     : (id, digest) => this.noteTransportConversation(id, digest)
        });
    }

    /**
     * @summary Read-only lookup of the caller's bound logical session id for `HealthService`.
     * Returns `null` when no binding exists; never mints and never consults turn presence.
     * @param {Object} [options]
     * @returns {String|null}
     */
    resolveLogicalSessionId(options = {}) {
        return lookupLogicalSessionId(getGraphDb(), {
            writerKey                   : options?.writerKey,
            writerTurn                  : options?.writerTurn,
            context                     : RequestContextService.get() || {},
            fallbackMap                 : this._degradedSessionBindings,
            isTransportMultiConversation: id => this.isTransportMultiConversation(id)
        });
    }

    /**
     * @summary Applies a verified, conversation-scoped permanent retirement to a logical session.
     * @param {Object} [options]
     * @returns {Object}
     */
    retireSession(options = {}) {
        return retireVerifiedSession(getGraphDb(), {
            ...options,
            context: options?.context ?? (RequestContextService.get() || {})
        });
    }

    /**
     * @returns {Promise<void>}
     */
    async initAsync() {
        await super.initAsync();

        // Wait for StorageRouter to be ready (connected)
        await StorageRouter.ready();

        // Use StorageRouter
        this.memoryCollection = await StorageRouter.getMemoryCollection();
        this.sessionsCollection = await StorageRouter.getSummaryCollection();
    }

    /**
     * @summary Resolves session ids that are still externally active in another harness/process.
     *
     * The spawned `summarize-sessions.mjs` child has its own `currentSessionId`, so drift detection
     * cannot rely on `this.currentSessionId` alone. `AGENT_MEMORY` graph nodes already carry the
     * source identity, session id, and timestamp; pairing fresh rows with an active
     * `WAKE_SUBSCRIPTION` gives the drift sweep a cross-process exclusion predicate without
     * introducing a second session registry.
     *
     * @param {Object} [options]
     * @param {Number|Date|String} [options.now=Date.now()] Clock source for tests.
     * @returns {Set<String>} Session ids considered active outside the current process.
     */
    getExternallyActiveSessionIds({now = Date.now()} = {}) {
        if (!getGraphDb()) return new Set();

        const nowMs = typeof now === 'number' ? now : new Date(now).getTime();
        if (!Number.isFinite(nowMs)) return new Set();

        const cutoffMs = nowMs - aiConfig.orchestrator.swarmHeartbeat.idleThresholdMs;

        return withGraphDb('Failed to resolve externally active sessions', new Set(), sqlite => {

            // The subscribed identities are a handful of rows, so they are materialized once and the
            // memories are matched against them. A correlated EXISTS here re-scanned every node for
            // every memory row: minutes of synchronous CPU per drift sweep on a 230k-node graph.
            const rows = sqlite.prepare(`
                WITH subscribed AS (
                    SELECT DISTINCT json_extract(subscription.data, '$.properties.agentIdentity') AS agentIdentity
                    FROM Nodes subscription
                    WHERE json_extract(subscription.data, '$.label') = 'WAKE_SUBSCRIPTION'
                      AND ${activeWakeSubscriptionStatusSql('subscription.data')}
                      AND json_extract(subscription.data, '$.properties.harnessTarget') != 'disabled'
                )
                SELECT DISTINCT
                       COALESCE(
                           json_extract(memory.data, '$.properties.agentIdentity'),
                           json_extract(memory.data, '$.properties.userId')
                       ) as agentIdentity,
                       json_extract(memory.data, '$.properties.sessionId') as sessionId,
                       json_extract(memory.data, '$.properties.timestamp') as timestampField,
                       json_extract(memory.data, '$.properties.name')      as nameField
                FROM Nodes memory
                WHERE json_extract(memory.data, '$.label') = 'AGENT_MEMORY'
                  AND json_extract(memory.data, '$.properties.sessionId') IS NOT NULL
                  AND COALESCE(
                      json_extract(memory.data, '$.properties.agentIdentity'),
                      json_extract(memory.data, '$.properties.userId')
                  ) IN (SELECT agentIdentity FROM subscribed)
            `).all();

            const activeSessionIds = new Set();

            for (const row of rows) {
                const timestampMs = this.resolveGraphTimestampMs(row.timestampField, row.nameField);
                if (timestampMs !== null && timestampMs >= cutoffMs) activeSessionIds.add(row.sessionId);
            }

            return activeSessionIds;
        });
    }

    /**
     * @summary Normalizes graph-memory timestamp fields into epoch milliseconds.
     * @param {String|Number|null} timestampField Structured `AGENT_MEMORY.properties.timestamp`.
     * @param {String|null} [nameField] Legacy `Memory: <iso>` fallback.
     * @returns {Number|null}
     */
    resolveGraphTimestampMs(timestampField, nameField) {
        const value = !timestampField && typeof nameField === 'string'
            ? (nameField.match(/^Memory:\s+(.+)$/)?.[1] || null)
            : timestampField;

        if (typeof value === 'number') return Number.isFinite(value) ? value : null;
        if (typeof value !== 'string' || value.trim() === '') return null;

        const parsed = Number.isFinite(Number(value)) ? Number(value) : Date.parse(value);
        return Number.isFinite(parsed) ? parsed : null;
    }

    /**
     * Finds sessions that need summarization by detecting "Drift" between the database state
     * and the summary metadata.
     *
     * **Logic:**
     * 1.  **Scope:** Fetches memory and summary metadata across all sessions (all-time). The prior
     *     30-day window was an obsolete safeguard from boot-coupled summarization that stranded old sessions.
     * 2.  **Grouping:** Folds each fetched page directly into per-session count and latest-activity
     *     state. Peak discovery retention therefore scales with distinct sessions plus one Chroma page,
     *     rather than retaining metadata for every memory and summary row in the all-time scan.
     * 3.  **Comparison:**
     *     -   **Missing Summary:** If a session has memories but no summary, it is flagged.
     *     -   **Count Mismatch:** If `DB_Count !== Summary_Count`, it implies the session has changed
     *         (new memories added or removed) since the last summary. It is flagged for update.
     *
     * **Scenarios:**
     * -   **Happy Path (Sequential):** Session A ends. Summary is created (Count: 10). Next startup sees
     *     DB: 10, Summary: 10. Match. No action. Zero overhead.
     * -   **Parallel / Crash Path:** Session A crashes after adding 5 memories. Summary has 10, DB has 15.
     *     Next startup sees Mismatch. Re-summarizes to capture the lost 5 memories.
     *
     * 4.  **Churn-gate:** A session whose newest memory is within the swarm idle window
     *     (`swarmHeartbeat.idleThresholdMs`) is still actively receiving turns; its DB count climbs
     *     every turn while the last summary's count lags, so it trips the Case-B mismatch on *every*
     *     sweep. Such sessions are skipped until they go quiet, collapsing the re-summarization ratio
     *     toward ~1 (measured churn before the gate: 7 sessions re-summarized 16-22×/day).
     *
     * @param {Object} [options]
     * @param {Number|Date|String} [options.now=Date.now()] Clock source (testable; also threaded to
     *   `getExternallyActiveSessionIds` so a sweep uses one consistent clock).
     * @returns {Promise<String[]>} List of Session IDs requiring summarization.
     */
    async findSessionsToSummarize({now = Date.now()} = {}) {
        // 1. Get metadata for memories and summaries — all-time scope. (The prior 30-day window
        // was an obsolete boot/healthcheck-timeout safeguard from when MC summarized on server boot.)
        const limit                   = aiConfig.summarizationBatchLimit,
              maxIterations           = 1000, // Safety break: max 2M records (2000 * 1000)
              scanCollectionMetadatas = async (collection, label, onMetadata) => {
                  let offset = 0, iterations = 0, count = 0;

                  while (true) {
                      if (iterations++ > maxIterations) {
                          logger.warn(`[SessionService] Scanned ${iterations * limit} ${label} records. Stopping safety break.`);
                          break;
                      }

                      // Omit `where` dynamically to avoid passing `where: undefined`
                      const batch = await collection.get({include: ['metadatas'], limit, offset});
                      if (batch.ids.length === 0) break;

                      count += batch.metadatas.length;
                      batch.metadatas.forEach(onMetadata);
                      offset += limit;

                      if (batch.ids.length < limit) break;
                  }

                  return count;
              };

        const sessions            = new Map(), // sessionId => {count, lastActivity}
              memoryMetadataCount = await scanCollectionMetadatas(this.memoryCollection, 'memory', metadata => {
                  const {sessionId} = metadata;
                  if (!sessionId) return;

                  let sessionData = sessions.get(sessionId);
                  if (!sessionData) {
                      sessionData = {count: 0, lastActivity: 0};
                      sessions.set(sessionId, sessionData);
                  }
                  sessionData.count++;

                  // Normalize to epoch-ms (numeric, numeric-string, ISO, and the legacy
                  // `Memory: <iso>` name formats are all in play) so lastActivity is a reliable
                  // clock for the churn-gate below — mirrors getExternallyActiveSessionIds.
                  const tsMs = this.resolveGraphTimestampMs(metadata.timestamp, metadata.name);
                  if (tsMs !== null && tsMs > sessionData.lastActivity) sessionData.lastActivity = tsMs;
              });

        if (memoryMetadataCount === 0) return [];

        // 3. Fetch existing summaries (matches the all-time scope of the memory fetch)
        const summaryMap = new Map(); // sessionId => memoryCount
        await scanCollectionMetadatas(this.sessionsCollection, 'summary', metadata => {
            if (metadata.sessionId) summaryMap.set(metadata.sessionId, metadata.memoryCount || 0);
        });

        // 4. Determine candidates
        const nowMs = typeof now === 'number' ? now : new Date(now).getTime();
        // Re-summary churn-gate threshold. Reuses the swarm idle definition — one idle
        // concept, no new config leaf. A session whose newest memory is within this window
        // is still actively receiving turns, so summarizing it now is stale-on-write and re-churns.
        const db                         = getGraphDb(),
              churnCooldownMs            = aiConfig.orchestrator.swarmHeartbeat.idleThresholdMs,
              externallyActiveSessionIds = this.getExternallyActiveSessionIds({now: nowMs}),
              freshPresenceSessionIds    = getFreshTurnPresenceSessionIds(db, {now: nowMs}),
              finalizedSessionIds        = getFinalizedSessionIds(db),
              sessionsToUpdate           = [];

        sessions.forEach((sessionData, sessionId) => {
            const summaryCount = summaryMap.get(sessionId),
                  isFinalized  = finalizedSessionIds.has(sessionId);

            // Skip the in-process current session (it summarizes on its own sunset).
            if (!isFinalized && sessionId === this.currentSessionId) return;

            // AC-4 (E): summary work keys on the logical session and waits while it holds fresh
            // turn presence (verified permanent retirements bypass the presence wait).
            if (!isFinalized && freshPresenceSessionIds.has(sessionId)) return;

            // PRIMARY churn-gate: an actively-growing session trips the Case-B count mismatch
            // below on EVERY sweep (measured: 7 sessions re-summarized 16-22×/day while holding the
            // heavy-maintenance lease). Graph-truth via the memory timestamp closes the gap the
            // WAKE_SUBSCRIPTION skip misses; once the session goes quiet past the window it is
            // summarized once → counts match → no further churn. A crashed session IS idle, so the
            // eventual-consistency capture still fires once it ages past the window (no regression).
            //
            // Timestamp-edge hardening:
            //   • Future-skew: a clock-drifted memory (plausible across multi-machine / multi-tenant
            //     deployments) gives lastActivity > nowMs, so a bare `nowMs - lastActivity` is
            //     negative — perpetually below the cooldown — which would gate the session FOREVER.
            //     The `idleMs >= 0` guard treats a future timestamp as eligible (summarize once)
            //     rather than permanently stuck.
            //   • Unparseable/missing timestamp: resolveGraphTimestampMs returns null, so lastActivity
            //     stays 0 (falsy) and bypasses this gate — fail-open, since a session we cannot time
            //     is better summarized than stranded.
            const idleMs = nowMs - sessionData.lastActivity;
            if (!isFinalized && sessionData.lastActivity && idleMs >= 0 && idleMs < churnCooldownMs) return;

            // Secondary cross-harness skip — now largely subsumed by the idle-gate above; retained as
            // defense-in-depth pending the follow-up cleanup (idle-gate ⊇ this for fresh rows).
            if (!isFinalized && externallyActiveSessionIds.has(sessionId)) {
                logger.info(`[SessionService] Skipping externally active session ${sessionId} during drift detection.`);
                return;
            }

            // Case A (missing summary) or Case B (count mismatch — new memories added OR deleted).
            // This self-corrects: once updated, the counts match, and it won't run again.
            if (summaryCount === undefined || sessionData.count !== summaryCount) {
                if (summaryCount !== undefined) {
                    logger.info(`[SessionService] Updating active session ${sessionId} (DB: ${sessionData.count} !== Summary: ${summaryCount})`);
                }
                sessionsToUpdate.push({sessionId, lastActivity: sessionData.lastActivity});
            }
        });

        // 5. Sort candidates to prioritize the most recent sessions first
        sessionsToUpdate.sort((a, b) => b.lastActivity - a.lastActivity);

        return sessionsToUpdate.map(s => s.sessionId);
    }

    /**
     * @summary Summarizes a single session into factual structured JSON while preserving canonical turn-input revision digests.
     * @param {String} sessionId The ID of the session to summarize.
     * @returns {Promise<object|null>}
     */
    async summarizeSession(sessionId) {
        if (!sessionId) {
            logger.warn('summarizeSession called without a sessionId, opting out.');
            return null;
        }

        // Paginate — a single un-paginated .get (the prior behavior) hit Chroma's default page bound
        // and undercounted larger sessions, so the written memoryCount fell below the drift-detector's
        // paginated count and the session was re-summarized every sweep (and the summary was truncated
        // to the first page). Real Chroma respects offset, so this gathers the full set; dedup-by-id +
        // stop-when-a-page-adds-nothing-new is a defensive guard that safely terminates even if a backing
        // collection (e.g. an offset-blind mock) repeats a page, instead of looping forever.
        let   memories   = {ids: [], documents: [], metadatas: []};
        const pageLimit  = aiConfig.summarizationBatchLimit,
              seenIds    = new Set();
        let   pageOffset = 0;

        while (true) {
            const page = await this.memoryCollection.get({
                where  : {sessionId},
                include: ['documents', 'metadatas'],
                limit  : pageLimit,
                offset : pageOffset
            });
            const pageCount = page.ids?.length || 0;

            if (pageCount === 0) break;

            let addedThisPage = 0;

            for (let i = 0; i < pageCount; i++) {
                if (seenIds.has(page.ids[i])) continue;
                seenIds.add(page.ids[i]);
                memories.ids.push(page.ids[i]);
                // Field↔document de-dup: reconstruct a dropped turn-document from its split metadata
                // (resolveTurnDocumentForRead no-ops on summaries via the type discriminator).
                memories.documents.push(resolveTurnDocumentForRead({documents: [page.documents[i]], metadata: page.metadatas[i]}));
                memories.metadatas.push(page.metadatas[i]);
                addedThisPage++;
            }

            // No new ids — the collection ignored offset (an offset-blind mock) or repeated the last
            // page; either way we've gathered everything, so stop instead of looping forever.
            if (addedThisPage === 0) break;

            pageOffset += pageCount;
        }

        if (memories.ids.length === 0) return null;

        memories = canonicalizeSessionTurnInput(memories);

        // Natively bypass arbitrary Context Windows or chunking loops.
        // We enforce strict Lossless extraction for local performance consistency.
        // NOTE: Large sessions natively require the backing daemon (MLX/OpenAiCompatible) to have
        // sufficient `n_ctx` capabilities (128k+).
        const aggregatedContent  = memories.documents.join('\n\n---\n\n'),
              dreamInputRevision = computeSessionTurnInputRevision(memories);

        let   lastActivity    = Date.now(),
              firstActivity   = lastActivity,
              totalToolCalls  = 0;
        const extractedAgents = new Set(),
              extractedModels = new Set(),
              allToolsUsed    = new Set(),
              timestamps      = (memories.metadatas || []).map(m => m.timestamp).filter(Boolean);

        if (timestamps.length > 0) {
            firstActivity = Math.min(...timestamps);
            lastActivity  = Math.max(...timestamps);
        }

        for (const m of memories.metadatas || []) {
            if (m.agent) extractedAgents.add(m.agent);
            if (m.model) extractedModels.add(m.model);
            const parsedCalls = m.amountToolCalls ? parseInt(m.amountToolCalls, 10) : NaN;
            if (!isNaN(parsedCalls)) totalToolCalls += parsedCalls;
            if (m.toolsUsed) recordToolsUsed(m.toolsUsed, allToolsUsed);
        }

        const participatingAgents = Array.from(extractedAgents),
              models              = Array.from(extractedModels);

        const buildSummaryPrompt = sessionContent => `
Analyze the following development session and provide a structured summary in JSON format. The JSON object should have the following properties:

- "summary": (String) A concise, factual summary of the session. State the goals, recorded decisions, deciding facts, modified artifacts, and final outcomes in factual register. Explicitly avoid chain-of-thought or "thought process" / "reasoning" narration. Mention participating agents when relevant.
- "title": (String) A concise, descriptive title for the session (max 10 words).
- "category": (String) Classify the task into one of the following: 'bugfix', 'feature', 'refactoring', 'documentation', 'new-app', 'analysis', 'other'.
- "quality": (Number) A score from 0-100 rating the session's flow and focus. 100 is a perfect, focused session. 0 is a completely derailed or useless session.
- "productivity": (Number) A score from 0-100 indicating if the session's primary goals were achieved. 100 means all goals were met. 0 means no goals were met.
- "impact": (Number) A score from 0-100 estimating the significance of the changes made. 100 is a critical, high-impact change. 0 is a trivial or no-impact change.
- "complexity": (Number) A score from 0-100 rating the task's complexity based on factors like file touchpoints, depth of changes (core vs. app-level), and cognitive load. A simple typo fix is < 10. A deep refactoring of a core module is > 90.
- "technologies": (String[]) An array of key technologies, frameworks, or libraries involved (e.g., "neo.mjs", "chromadb", "nodejs").

Critical: Do not include any markdown formatting (e.g., \`json) in your response.

Context: This session involved the following agents: ${participatingAgents.join(', ') || 'unknown'} running on models: ${models.join(', ') || 'unknown'}.
Total Tool Calls Executed: ${totalToolCalls}
Unique Tools Utilized: ${Array.from(allToolsUsed).join(', ') || 'none recorded'}

---

${formatTurnDocumentForRead(sessionContent) ?? ''}
`;

        // Consumer-Friction Channel: wrap the summarization LLM invocation with a bidirectional
        // guardrail. Angle 2 (upstream pre-check) skips invocation when the estimated prompt
        // tokens exceed the consumer's safe processing band; Angle 1 (downstream try/catch)
        // categorizes engine-level failures into friction symptoms. Friction is emitted with
        // `serviceDomain: 'memory-core'` for handoff rendering by
        // `GoldenPathSynthesizer.synthesizeGoldenPath`. Consumer model naming covers all three
        // active providers for guardrail/log surfaces.
        const consumerModel =
            aiConfig.modelProvider === 'openAiCompatible' ? aiConfig.openAiCompatible.model :
            aiConfig.modelProvider === 'ollama'           ? aiConfig.ollama.model :
            aiConfig.modelName;

        // Per-task no-think + grammar-constrained structured output for the summary.
        // `summaryReasoningEffort` (default 'none') disables the gemma MoE's hidden thinking pass
        // (~2× faster, no measured quality loss). `summarySchema` enforces valid, fence-free JSON via
        // the provider's json_schema path. Passing `undefined` effort omits the param (model default).
        const summarySchema = {
            type      : 'object',
            properties: {
                summary     : {type: 'string'},
                title       : {type: 'string'},
                category    : {type: 'string'},
                quality     : {type: 'number'},
                productivity: {type: 'number'},
                impact      : {type: 'number'},
                complexity  : {type: 'number'},
                technologies: {type: 'array', items: {type: 'string'}}
            },
            required: ['summary', 'title', 'category', 'quality', 'productivity', 'impact', 'complexity', 'technologies']
        };

        // Bound the synthesis call: pass the interactive budget to the provider (both honor
        // `options.timeoutMs` and throw a uniform PROVIDER_TIMEOUT on overshoot) AND race a
        // `withTimeout` as a provider-agnostic backstop, mirroring `buildMiniSummary`. Without this an
        // in-size-band but slow local synthesis grinds to the provider socket cap — the ~30-min stall
        // that strands SummarizationJobs leases past expiry. On timeout the guardrail emits a `timeout`
        // friction symptom, which the degraded fallback below treats like an oversize skip.
        const runGuardrailed = (prompt, note) => {
            const summaryTimeoutMs = aiConfig.sessionSummaryTimeoutMs;
            return invokeWithGuardrail({
                invocationFn             : () => withTimeout(
                    this.model.generateContent(prompt, {timeoutMs: summaryTimeoutMs, operationLabel: 'session summarization', operationStage: 'mc-session-summary', priority: 'batch', reasoning_effort: aiConfig.localModels.chat.summaryReasoningEffort || undefined, responseSchema: summarySchema, responseSchemaName: 'sessionSummary'}),
                    summaryTimeoutMs,
                    'session summarization'
                ),
                inputPayload             : prompt,
                model                    : consumerModel,
                assetRef                 : sessionId,
                consumer                 : 'SessionService.summarizeSession',
                contextLimitTokens       : aiConfig.localModels.chat.contextLimitTokens,
                safeProcessingLimitTokens: aiConfig.localModels.chat.safeProcessingLimitTokens,
                serviceDomain            : 'memory-core',
                note
            });
        };

        // Raw turns are the preferred, full-fidelity input.
        let summarySourceTier = 'raw',
            summaryDegraded   = false,
            guardrailed       = await runGuardrailed(
                buildSummaryPrompt(aggregatedContent),
                `summarizationBatchLimit=${aiConfig.summarizationBatchLimit}`
            );

        // The RAW synthesis can fail two recoverable ways: an oversized prompt is pre-check-skipped
        // (`size-precheck-skip`), or a slow in-band synthesis exceeds `sessionSummaryTimeoutMs` and aborts
        // (`timeout`). Rather than silently emitting NO summary, fall back to a compact per-turn input:
        // the stored miniSummary when present, else a truncated raw snippet (the
        // _hydrateRecentTurnSummaries pattern). The compact prompt is far smaller, so it also clears the
        // timeout the raw prompt could not. Robust to the fail-soft / absent-miniSummary case
        // (buildMiniSummary + the backfill can leave turns with no miniSummary), so the fallback never
        // falls through to a null summary. The result is provenance-labeled degraded; raw turns remain
        // the canonical drill-down substrate, and graph extraction still consumes raw.
        const skipSymptom     = guardrailed.friction?.symptom,
              recoverableSkip = skipSymptom === 'size-precheck-skip' || skipSymptom === 'timeout';
        if (!guardrailed.result && recoverableSkip) {
            const FALLBACK_CHARS = 280, // truncated-raw snippet cap (matches the per-turn miniSummary cap)
                  miniByMemoryId   = this.getSessionMiniSummaries(sessionId),
                  degradedEntries  = (memories.ids || [])
                      .map((id, index) => ({
                          miniSummary: miniByMemoryId.get(id),
                          document   : memories.documents?.[index] || '',
                          timestamp  : Number(memories.metadatas?.[index]?.timestamp) || index
                      }))
                      .sort((a, b) => a.timestamp - b.timestamp)
                      .map(turn => (turn.miniSummary || (formatTurnDocumentForRead(turn.document) ?? '').slice(0, FALLBACK_CHARS)).trim())
                      .filter(Boolean);

            if (degradedEntries.length > 0) {
                const usedTier        = miniByMemoryId.size > 0 ? 'miniSummary' : 'truncatedRaw',
                      degradedContent = degradedEntries.map((entry, index) => `Turn ${index + 1}: ${entry}`).join('\n'),
                      degradedResult  = await runGuardrailed(
                          buildSummaryPrompt(degradedContent),
                          `summarizationBatchLimit=${aiConfig.summarizationBatchLimit}; sourceTier=${usedTier}`
                      );
                if (degradedResult.result) {
                    guardrailed       = degradedResult;
                    summarySourceTier = usedTier;
                    summaryDegraded   = true;
                    logger.info(`[SessionService] summarizeSession: raw synthesis ${skipSymptom === 'timeout' ? 'timed out' : 'exceeded the safe band'}; built a provenance-labeled degraded (${usedTier}) summary from ${degradedEntries.length} turns for session ${sessionId}.`);
                }
            }
        }

        if (!guardrailed.result) {
            logger.warn(`[SessionService] summarizeSession: invocation guardrail emitted ${guardrailed.friction?.symptom} for session ${sessionId}; skipping summary.`);
            return null;
        }

        const summaryData = Json.extract(guardrailed.result.response.text());

        if (!summaryData) {
            logger.warn(`Failed to parse summary for session ${sessionId}`);
            return null;
        }

        const {summary, title, category, quality, productivity, impact, complexity, technologies} = summaryData;

        const summaryId = `summary_${sessionId}`,
              timestamp = new Date(lastActivity).toISOString();

        // Multi-tenant isolation tag: graph-trusted non-external sessions use `shared`;
        // private sessions keep the active request userId or unanimous background source tenant.
        const identityTiers    = readGraphIdentityTrustById(getGraphDb()),
              sourceProvenance = this.constructor.resolveSummarySourceProvenance(memories.metadatas, identityTiers),
              userId           = resolveSummaryVisibilityUserId({
                  userId               : RequestContextService.getUserId(),
                  participatingAgents,
                  sourceAgentIdentities: sourceProvenance.sourceAgentIdentities,
                  trustedIdentities    : identityTiers,
                  sourceUserIds        : memories.metadatas?.map(m => m?.userId)
              }),
              provenanceProps  = {
                  sessionId,
                  sourceTrustTier : sourceProvenance.sourceTrustTier,
                  provenancePolicy: 'most-restrictive-source',
                  sourceTier      : summarySourceTier,
                  degraded        : summaryDegraded,
                  rawCanonical    : true,
                  ...(userId ? {userId} : {})
              },
              summaryMetadata  = {
                  ...provenanceProps,
                  timestamp  : lastActivity,
                  memoryCount: memories.ids.length,
                  dreamInputRevision,
                  title, category, quality, productivity, impact, complexity,
                  technologies           : (technologies || []).join(','),
                  participatingAgents    : participatingAgents.join(','),
                  models                 : models.join(','),
                  totalToolCalls,
                  toolsUsed              : Array.from(allToolsUsed).join(','),
                  sourceAgentIdentities  : sourceProvenance.sourceAgentIdentities.join(','),
                  unclassifiedSourceCount: sourceProvenance.unclassifiedSourceCount
              };

        await this.sessionsCollection.upsert({ids: [summaryId], documents: [summary], metadatas: [summaryMetadata]});

        // Atomic-write Prevent floor: the upsert relies on Chroma auto-embed (no explicit vector), so confirm
        // a vector actually persisted. A metadata-only summary is logged loud for the recovery actuator; the
        // row is expected data so it is never deleted, and a verify failure never breaks the persist.
        await verifyPersistedVector(this.sessionsCollection, summaryId, aiConfig.vectorDimension, logger, 'session summary');

        // --- 1. Topological Ingestion (Graph Mapping) ---
        GraphService.upsertNode({
            id              : summaryId,
            type            : 'SESSION_SUMMARY',
            name            : title,
            description     : `${category} session by ${participatingAgents.join(', ')}`,
            semanticVectorId: summaryId,
            properties      : {
                ...provenanceProps,
                sourceAgentIdentities: sourceProvenance.sourceAgentIdentities
            }
        });

        // Tie the summary strategically to the current focal point
        GraphService.linkNodes('frontier', summaryId, 'SESSION_COMPLETED', 1.0);

        for (const agentIdentity of sourceProvenance.sourceAgentIdentities) {
            if (lookupIdentityTrustTier(identityTiers, agentIdentity) === TRUST_TIERS.UNCLASSIFIED) continue;
            GraphService.linkNodes(summaryId, agentIdentity, 'AUTHORED_BY', 1.0, {
                timestamp,
                userId          : normalizeUserId(agentIdentity),
                sharedEntity    : true,
                provenancePolicy: 'most-restrictive-source'
            });
        }

        // --- 2. Semantic Extraction (Repository-Qualified Linkage) ---
        for (const issueId of extractSessionDiscussedIssueIds(summary, aggregatedContent)) {
            // Tie the summary session logically to the issues being discussed
            GraphService.linkNodes(summaryId, issueId, 'DISCUSSED_IN', 0.8);
        }

        // 3. Antigravity Artifact Ingestion (Passive Scan)
        // Add a 12-hour buffer window for offline drafting match
        await this.ingestAntigravityArtifacts(sessionId, summaryId, firstActivity - (12 * 3600000), lastActivity + (12 * 3600000));

        // Durable receipt boundary: this is deliberately the final side effect before return.
        // If SQLite staging fails, summarizeSession throws and the caller cannot count/complete the
        // result. Once staged, recovery can reconstruct this exact Chroma row without the model.
        this.stageSessionSummaryReceipt({sessionId, summaryId, document: summary, metadata: summaryMetadata});

        return {sessionId, summaryId, title, memoryCount: memories.ids.length};
    }

    /**
     * @summary Returns a `memory-id → miniSummary` map for a session's turns.
     *
     * Sourced from the graph (`AGENT_MEMORY` nodes carry `miniSummary` in `data.properties`;
     * Chroma metadata does not), scoped by `sessionId`. Keyed by memory id (== the Chroma document
     * id) so `summarizeSession`'s size-fallback can join per turn: stored miniSummary when present,
     * else a truncated raw snippet — a provenance-labeled degraded summary instead of a silent skip.
     *
     * @param {String} sessionId
     * @returns {Map<String,String>} memory id → miniSummary (only turns that have one; empty when none / graph unavailable).
     */
    getSessionMiniSummaries(sessionId) {
        return queryMiniSummariesMap(getGraphDb(), {sessionId});
    }

    /**
     * Passively scans the local Antigravity brain directory for implementation plans
     * and structurally ingests them into the vector DB and edge graph if their timestamps
     * match the active session.
     * @param {String} sessionId
     * @param {String} summaryId
     * @param {Number} minTimeMs
     * @param {Number} maxTimeMs
     */
    async ingestAntigravityArtifacts(sessionId, summaryId, minTimeMs, maxTimeMs) {
        try {
            const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
            if (!fs.existsSync(brainDir)) return;

            for (const convId of fs.readdirSync(brainDir)) {
                const planPath = path.join(brainDir, convId, 'implementation_plan.md');
                if (!fs.existsSync(planPath)) continue;

                const stats = fs.statSync(planPath);
                // Match artifact to session timeframe
                if (!(stats.mtimeMs >= minTimeMs && stats.mtimeMs <= maxTimeMs)) continue;

                const content    = fs.readFileSync(planPath, 'utf8'),
                      artifactId = `plan_${convId}`;

                logger.info(`[SessionService] Ingesting Antigravity artifact: ${planPath}`);

                // Push into ChromaDB
                try {
                    // Tenant tag: attribute the ingested artifact to the user who
                    // triggered the summarization cycle. In a multi-tenant cloud deploy,
                    // concurrent users summarizing overlapping time windows each produce
                    // their own tenant-tagged copy; cross-tenant isolation holds because
                    // the ChromaDB id is also conversation-scoped.
                    const planUserId   = RequestContextService.getUserId(),
                          planMetadata = {
                              sessionId,
                              timestamp: stats.mtimeMs,
                              type     : 'implementation_plan',
                              source   : 'antigravity',
                              ...(planUserId ? {userId: planUserId} : {})
                          };

                    await this.memoryCollection.upsert({ids: [artifactId], metadatas: [planMetadata], documents: [content]});

                    // Atomic-write Prevent floor: confirm the auto-embed actually persisted a vector;
                    // a metadata-only plan is logged for the recovery actuator (never deleted/thrown).
                    await verifyPersistedVector(this.memoryCollection, artifactId, aiConfig.vectorDimension, logger, 'antigravity plan');
                } catch (e) {
                    logger.warn(`[SessionService] Failed to vector-upsert plan: ${e.message}`);
                }

                // Tie it structurally into Graph
                GraphService.upsertNode({
                    id              : artifactId,
                    type            : 'IMPLEMENTATION_PLAN',
                    name            : `Antigravity Plan (${convId})`,
                    description     : `Strategically generated implementation plan via Antigravity Brain for session ${sessionId}.`,
                    semanticVectorId: artifactId
                });

                // Link it to the current Session summary node
                GraphService.linkNodes(summaryId, artifactId, 'CONTAINED_PLAN', 1.0);
            }
        } catch (e) {
            logger.warn(`[SessionService] Antigravity artifacts ingestion failed: ${e.message}`);
        }
    }

    /**
     * Overrides the current session ID manually.
     * Helpful for reconnecting a fragmented session after a server restart.
     *
     * @summary Manual session override (Legacy / Stdio fallback). When a request-scoped
     * session is active via `RequestContextService`, this method intentionally fails.
     * The `Mcp-Session-Id` header is the authoritative source for multi-tenant isolation,
     * and allowing manual overrides would break tenant boundaries.
     *
     * @protected Assumes the caller is authorized to claim the given sessionId in a single-tenant environment.
     * @param {Object} args
     * @param {String} args.sessionId
     * @returns {Promise<Object>}
     */
    async setSessionId({ sessionId }) {
        if (!sessionId || typeof sessionId !== 'string') {
            return { error: 'Invalid sessionId', code: 'INVALID_SESSION_ID' };
        }

        // Enforce request-scoped immutability
        if (RequestContextService.getSessionId()) {
            return {
                error: 'Cannot manually override request-scoped sessions. Manage session identity via Mcp-Session-Id header.',
                code : 'REQUEST_SCOPED_SESSION_ACTIVE'
            };
        }

        const oldSessionId = this.currentSessionId;
        if (oldSessionId === sessionId) {
            return { success: true, sessionId: this.currentSessionId, message: "Session ID unchanged." };
        }

        try {
            // Prune old session if 0 memories
            if (this.memoryCollection) {
                const memories = await this.memoryCollection.get({
                    where: { sessionId: oldSessionId },
                    limit: 1
                });
                if (!memories.ids || memories.ids.length === 0) {
                    logger.info(`[SessionService] Abandoning orphaned zero-memory session ID: ${oldSessionId}`);
                    // If no memories exist, we can just abandon the old ID.
                }
            }
        } catch (e) {
            logger.warn(`[SessionService] Error checking old session during override: ${e.message}`);
        }

        logger.info(`[SessionService] Overriding session ID: ${oldSessionId} -> ${sessionId}`);
        this.currentSessionId = sessionId;

        return { success: true, sessionId: this.currentSessionId, replacedSessionId: oldSessionId };
    }

    /**
     * Validates whether a session ID is in a state safe for the agent to resume by reconnecting
     * with that session ID in their `Mcp-Session-Id` header. **Pure read-only query — does NOT
     * modify `RequestContextService` or any server-side session state.**
     *
     * Session-id binding is owned by the transport layer
     * (`Mcp-Session-Id` header → `RequestContextService.getSessionId()`). This method answers the
     * agent's prerequisite question — *"is this session_id safe to use before reconnecting?"* —
     * and returns a structured payload covering memory count, last activity, and current
     * summarization status so the agent can decide whether to resume or start fresh.
     *
     * **State decision tree:**
     * 1. `SummarizationJobs.status === 'completed'` → `SESSION_FINALIZED` (resuming would append
     *    to a closed-book session whose summary already shipped; agent should start fresh).
     * 2. `SummarizationJobs.status === 'in_progress'` AND lease unexpired → `SESSION_BUSY`
     *    (concurrent summarization mid-flight; agent should retry shortly to avoid losing
     *    appended memories from the in-flight summary, or start fresh).
     * 3. No memories AND no SummarizationJobs row → `SESSION_NOT_FOUND` (no session existed
     *    or it was fully purged).
     * 4. Otherwise (memories exist, status is `pending` / `failed` / `none` / expired
     *    `in_progress`) → resumable; payload returns memory count, last activity, summarization
     *    status.
     *
     * @param {Object} args
     * @param {String} args.sessionId The session ID to validate.
     * @param {Number} [args.chromaTimeoutMs=CHROMA_SESSION_READ_TIMEOUT_MS] Test seam for bounding Chroma metadata reads.
     * @returns {Promise<Object>} Either a success payload (`{success: true, sessionId, status:
     *     'resumable', memoryCount, lastActivityAt, summarizationStatus}`) OR a structured error
     *     with one of `INVALID_SESSION_ID`, `SESSION_NOT_FOUND`, `SESSION_FINALIZED`, `SESSION_BUSY`.
     * @see RequestContextService — transport-layer session binding
     * @see SummarizationJobs — lease semantics (TTL + status enum)
     */
    async validateSessionForResume({sessionId, chromaTimeoutMs = CHROMA_SESSION_READ_TIMEOUT_MS} = {}) {
        if (!sessionId || typeof sessionId !== 'string') {
            return {error: 'Invalid sessionId', code: 'INVALID_SESSION_ID'};
        }

        // Fast SQLite check on summarization-job state — gates FINALIZED + BUSY error paths
        // before the more expensive Chroma read.
        // AC-5 (S3): interim summaries (`status = 'completed'`, `finalized_at IS NULL`) stay
        // resumable; only a verified retirement stamping `finalized_at` returns `SESSION_FINALIZED`.
        let   summarizationStatus = 'none';
        const jobRow              = withGraphDb(
            `validateSessionForResume: error checking SummarizationJobs for ${sessionId}`,
            null,
            db => db.prepare('SELECT status, expires_at, finalized_at FROM SummarizationJobs WHERE session_id = ?').get(sessionId)
        );
        if (jobRow) {
            summarizationStatus = jobRow.status;

            if (jobRow.finalized_at != null) {
                return {
                    error              : 'Session has been finalized via verified retirement. Resuming would append to a closed-book session; start fresh instead.',
                    code               : 'SESSION_FINALIZED',
                    sessionId,
                    summarizationStatus: jobRow.status,
                    finalizedAt        : new Date(jobRow.finalized_at).toISOString()
                };
            }

            if (jobRow.status === 'in_progress' && jobRow.expires_at > Date.now()) {
                return {
                    error              : 'Session is currently being summarized by another worker (lease active). Retry shortly or start fresh.',
                    code               : 'SESSION_BUSY',
                    sessionId,
                    summarizationStatus: 'in_progress',
                    leaseExpiresAt     : new Date(jobRow.expires_at).toISOString()
                };
            }
            // status === 'pending' / 'failed' / interim 'completed' / expired 'in_progress': resumable below.
        }

        // Memory-collection probe for count + last activity. Tenant-aware filter consistent
        // with MemoryService.listMemories — userId tag plus SHARED_USER_ID legacy commons.
        const userId      = normalizeUserId(RequestContextService.getUserId());
        let   memoryCount = 0,
              lastActivityAt = null;
        try {
            const collection = await withTimeout(
                StorageRouter.getMemoryCollection(),
                chromaTimeoutMs,
                'validateSessionForResume getMemoryCollection'
            );
            if (collection) {
                const where  = userId ? {$and: [{sessionId}, {$or: [{userId}, {userId: SHARED_USER_ID}]}]} : {sessionId},
                      result = await withTimeout(
                          collection.get({where, include: ['metadatas']}),
                          chromaTimeoutMs,
                          'validateSessionForResume collection.get'
                      );

                memoryCount = result.ids?.length || 0;

                if (memoryCount > 0) {
                    const timestamps = (result.metadatas || [])
                        .map(m => (m?.timestamp ? new Date(m.timestamp).getTime() : NaN))
                        .filter(Number.isFinite);
                    if (timestamps.length > 0) lastActivityAt = new Date(Math.max(...timestamps)).toISOString();
                }
            }
        } catch (e) {
            logger.warn(`[SessionService] validateSessionForResume: error querying memories for ${sessionId}: ${e.message}`);
            // Fall through — treat as no memories.
        }

        // The embed is deferred, so a just-written memory (e.g. the resume boot-heartbeat
        // this validator exists to health-check) may not be in Chroma yet — and a Chroma outage
        // lands here too. The AGENT_MEMORY graph rows are written synchronously; consult them
        // (same tenant predicate as the Chroma where above) before declaring SESSION_NOT_FOUND.
        if (memoryCount === 0) {
            const tenantClause = userId
                ? `AND (json_extract(data, '$.properties.userId') = ? OR json_extract(data, '$.properties.userId') = ?)`
                : '';
            const row = withGraphDb(
                `validateSessionForResume: graph fallback failed for ${sessionId}`,
                null,
                db => db.prepare(`
                    SELECT COUNT(*)                                          AS count,
                           MAX(json_extract(data, '$.properties.timestamp')) AS lastTimestamp
                    FROM Nodes
                    WHERE json_extract(data, '$.label') = 'AGENT_MEMORY'
                      AND json_extract(data, '$.properties.sessionId') = ?
                      ${tenantClause}
                `).get(...(userId ? [sessionId, userId, SHARED_USER_ID] : [sessionId]))
            );

            if (row?.count > 0) {
                memoryCount    = row.count;
                lastActivityAt = row.lastTimestamp || lastActivityAt;
            }
        }

        if (memoryCount === 0 && summarizationStatus === 'none') {
            return {
                error: 'No session found with the supplied ID. Either the session never existed or its data has been purged.',
                code : 'SESSION_NOT_FOUND',
                sessionId
            };
        }

        return {success: true, sessionId, status: 'resumable', memoryCount, lastActivityAt, summarizationStatus};
    }

    /**
     * Queues a low-latency summarization marker for a logical session.
     *
     * @summary Writes an idempotent `pending` SummarizationJobs row without running
     * summarization inline. Multiple MCP server instances can race this cheap marker
     * safely; the orchestrator-owned summary lane remains the only drainer and the
     * existing lease transition serializes the expensive summarization work. A job inside its
     * failure backoff stays `failed`: a reconnecting session must not re-enter through the pending
     * drain what the drift sweep keeps out (see `failSummarizationJob`).
     * @param {String} sessionId Session id whose transport disconnected.
     * @param {Number} [now=Date.now()]
     * @returns {Boolean} true when the marker was written, false otherwise.
     */
    queueSummarizationJob(sessionId, now = Date.now()) {
        if (!sessionId || typeof sessionId !== 'string') return false;

        return withGraphDb(`Error queueing summarization job for ${sessionId}`, false, db => {
            db.prepare(`
                INSERT INTO SummarizationJobs (session_id, status, lease_token, expires_at, retry_count)
                VALUES (?, 'pending', NULL, NULL, 0)
                ON CONFLICT(session_id) DO UPDATE SET
                    status      = 'pending',
                    lease_token = NULL,
                    expires_at  = NULL
                WHERE SummarizationJobs.status != 'completed'
                    AND SummarizationJobs.status != 'in_progress'
                    AND NOT (SummarizationJobs.status = 'failed' AND coalesce(SummarizationJobs.expires_at, 0) > ?)
            `).run(sessionId, now);

            return true;
        }, {missingMessage: `queueSummarizationJob skipped for ${sessionId}: SQLite graph is not available.`});
    }

    /**
     * Reads pending low-latency summarization job ids in insertion order.
     *
     * @summary Provides the orchestrator child process with the exact pending lane
     * payload before it falls back to the broader drift sweep.
     * @param {Object} [options]
     * @param {Number} [options.limit=50] Maximum pending rows to drain in one child run.
     * @returns {String[]}
     */
    getPendingSummarizationJobIds({limit = 50} = {}) {
        const numericLimit = Number.isInteger(limit) && limit > 0 ? limit : 50;

        return withGraphDb('Error reading pending summarization jobs', [], db =>
            db.prepare(`SELECT session_id FROM SummarizationJobs WHERE status = 'pending' ORDER BY rowid ASC LIMIT ?`)
                .all(numericLimit)
                .map(row => row.session_id)
                .filter(Boolean)
        );
    }

    /**
     * Drains pending summarization markers through the existing lease-backed summarizer.
     *
     * @summary Reuses {@link summarizeSessions} with explicit session ids so each
     * `pending` row travels through `claimSummarizationJob()` and cannot be processed
     * twice by overlapping pending/drift drains. Defers non-finalized sessions holding
     * fresh turn presence until quiet.
     * @param {Object} [options]
     * @param {Number} [options.limit=50] Maximum pending rows to drain in one child run.
     * @param {Number} [options.now=Date.now()] Clock source for tests.
     * @returns {Promise<{processed: number, sessions: object[], pending: number}>}
     */
    async summarizePendingSessions({limit = 50, now = Date.now()} = {}) {
        const db         = getGraphDb(),
              sessionIds = this.getPendingSummarizationJobIds({limit}),
              processed  = [];

        for (const sessionId of sessionIds) {
            if (!isSessionFinalized(db, sessionId) && hasFreshTurnPresenceForSession(db, sessionId, {now})) {
                continue;
            }

            const result = await this.summarizeSessions({sessionId});

            if (result?.error) {
                logger.warn(`[SessionService] Pending summarization failed for ${sessionId}: ${result.message}`);
                continue;
            }

            if (Array.isArray(result?.sessions)) processed.push(...result.sessions);
        }

        return {pending: sessionIds.length, processed: processed.length, sessions: processed};
    }

    /**
     * @summary Persists the exact summary result in the durable SQLite coordinator before
     * `summarizeSession()` may return it to a caller.
     * @param {Object} receipt
     * @param {String} receipt.sessionId
     * @param {String} receipt.summaryId
     * @param {String} receipt.document
     * @param {Object} receipt.metadata
     * @returns {{bytes:Number,encoding:String,stagedAt:Number}}
     */
    stageSessionSummaryReceipt(receipt) {
        return stageSessionSummaryReceipt({db: getGraphDb(), ...receipt});
    }

    /**
     * @summary Replays staged/completed exact result envelopes before any drift path may
     * invoke the summary model. Legacy rows without envelopes remain drift-repair candidates.
     * @param {Object} [options]
     * @param {String|null} [options.sessionId=null]
     * @returns {Promise<Object>} Receipt recovery counters.
     */
    async recoverSessionSummaryReceipts({sessionId = null} = {}) {
        return recoverSessionSummaryReceipts({
            db               : getGraphDb(),
            collection       : this.sessionsCollection,
            sessionId,
            expectedDimension: aiConfig.vectorDimension,
            log              : logger
        });
    }

    /**
     * Claims an exclusive lease on a summarization job using the SummarizationJobs table.
     * Prevents race conditions across concurrent MCP instances.
     * @summary Provides exclusive lock acquisition for the background summarization coordinator loop.
     * @param {String} sessionId
     * @param {String} leaseToken
     * @param {Number|Object} [ttlMs=300000] Default 5-minute lease, or options.
     * @param {Object} [options]
     * @param {Boolean} [options.allowCompletedRepair=false] Reclaim `completed` rows when a caller
     *     already proved summary-artifact drift and needs to rebuild the missing/outdated artifact.
     * @returns {Boolean} true if the lease was claimed successfully, false otherwise.
     */
    claimSummarizationJob(sessionId, leaseToken, ttlMs = 300000, options = {}) {
        if (ttlMs && typeof ttlMs === 'object') {
            options = ttlMs;
            ttlMs   = 300000;
        }

        const allowCompletedRepair = options.allowCompletedRepair === true,
              now                  = Date.now(),
              expiresAt            = now + ttlMs;

        // Fallback: allow execution if DB is somehow missing
        return withGraphDb(`Error claiming job for ${sessionId}`, false, db => db.transaction(() => {
            const existing = db.prepare('SELECT status, expires_at FROM SummarizationJobs WHERE session_id = ?').get(sessionId);

            if (!existing) {
                db.prepare(`
                    INSERT INTO SummarizationJobs (session_id, status, lease_token, expires_at, retry_count)
                    VALUES (?, 'in_progress', ?, ?, 0)
                `).run(sessionId, leaseToken, expiresAt);
                return true;
            }

            const isCompletedRepair = existing.status === 'completed' && allowCompletedRepair,
                  canClaim          = isCompletedRepair
                      || existing.status === 'pending'
                      || existing.status === 'failed'
                      || (existing.status === 'in_progress' && existing.expires_at < now);

            if (!canClaim) return false;

            const clearReceiptSql = isCompletedRepair
                ? ', result_envelope = NULL, result_encoding = NULL, result_staged_at = NULL, result_acknowledged_at = NULL, result_last_replayed_at = NULL'
                : '';

            db.prepare(`
                UPDATE SummarizationJobs
                SET status = 'in_progress', lease_token = ?, expires_at = ?, retry_count = retry_count + 1${clearReceiptSql}
                WHERE session_id = ?
            `).run(leaseToken, expiresAt, sessionId);
            return true;
        })(), {missingFallback: true});
    }

    /**
     * Marks a durability-qualified summarization job as completed in the coordinator table.
     * @summary Finalizes only when the exact replay envelope already exists; missing durable
     * state throws so the caller cannot emit a false completed/processed receipt.
     * @param {String} sessionId
     * @returns {Boolean}
     */
    completeSummarizationJob(sessionId) {
        return acknowledgeSessionSummaryReceipt({db: getGraphDb(), sessionId});
    }

    /**
     * Marks a summarization job as failed in the coordinator table and records when a drift sweep may
     * retry it: `summaryFailureBackoffBaseMs`, doubling with each claim since the job's last success,
     * capped at `summaryFailureBackoffMaxMs`. A session the model cannot summarize then costs one
     * attempt per window instead of one per sweep under the heavy-maintenance lease. An explicit
     * single-session run ignores the window.
     * @summary Releases a failed job's lease and backs off its next drift attempt.
     * @param {String} sessionId
     * @param {Number} [now=Date.now()]
     */
    failSummarizationJob(sessionId, now = Date.now()) {
        withGraphDb(`Error failing job for ${sessionId}`, undefined, db => {
            // The doubling stops at the fewest steps that reach the cap, so the cap binds for any
            // declared policy and the shift cannot overflow.
            db.prepare(`
                UPDATE SummarizationJobs
                SET status      = 'failed',
                    lease_token = NULL,
                    expires_at  = ? + min(? << min(coalesce(retry_count, 0), ?), ?)
                WHERE session_id = ?
            `).run(
                now,
                aiConfig.summaryFailureBackoffBaseMs,
                Math.max(0, Math.ceil(Math.log2(aiConfig.summaryFailureBackoffMaxMs / aiConfig.summaryFailureBackoffBaseMs))),
                aiConfig.summaryFailureBackoffMaxMs,
                sessionId
            );
        });
    }

    /**
     * @summary Session ids whose last summary attempt failed and whose retry time has not arrived.
     * @param {Number} [now=Date.now()]
     * @returns {Set<String>}
     */
    getSessionIdsInFailureBackoff(now = Date.now()) {
        const db = getGraphDb();
        return db
            ? new Set(db.prepare(`SELECT session_id FROM SummarizationJobs WHERE status = 'failed' AND expires_at > ?`).pluck().all(now))
            : new Set();
    }

    /**
     * Summarizes sessions based on the provided sessionId or all unsummarized sessions.
     * Note: If the current active sessionId is explicitly passed, it WILL be summarized.
     * @param {Object}  options
     * @param {String}  [options.sessionId]  A specific session ID to summarize.
     * @returns {Promise<{processed: number, sessions: object[], failed: number|undefined, backoff: number|undefined}|{error: string, message: string, code: string}>}
     *     A sweep also counts what it leaves open: sessions that failed now, and those still waiting out an earlier failure.
     */
    async summarizeSessions({ sessionId } = {}) {
        try {
            let   open                    = {};
            const processed               = [],
                  leaseToken              = crypto.randomUUID(),
                  runClaimedSummarization = async (id, {claimOptions, onCompleted, onFailed, onSkipped} = {}) => {
                      const claimed = claimOptions
                          ? this.claimSummarizationJob(id, leaseToken, claimOptions)
                          : this.claimSummarizationJob(id, leaseToken);

                      if (!claimed) {
                          onSkipped?.();
                          logger.info(`[SessionService] Skipping session ${id} - active lease held by another instance or already completed.`);
                          return null;
                      }

                      try {
                          const result = await this.summarizeSession(id);
                          if (result) {
                              this.completeSummarizationJob(id);
                              onCompleted?.(id);
                              return result;
                          }
                          this.failSummarizationJob(id);
                          onFailed?.();
                      } catch (err) {
                          this.failSummarizationJob(id);
                          onFailed?.();
                          logger.error(`[SessionService] Summarization failed for ${id}:`, err);
                      }

                      return null;
                  };

            // Exact durable replay wins over model re-synthesis. For new receipts, this repairs
            // Chroma before drift detection; legacy completed rows without an envelope still flow
            // through the existing allowCompletedRepair fallback below.
            const {unverified} = await this.recoverSessionSummaryReceipts({sessionId: sessionId || null});

            if (sessionId) {
                const result = await runClaimedSummarization(sessionId);
                if (result) processed.push(result);
            } else {
                // Cap the per-sweep drain so the child releases the heavy-maintenance lease after a
                // small batch — the fair picker then interleaves dream / golden-path / backfill rather
                // than waiting out the whole drift list. The next sweep re-derives the remainder.
                // Sessions inside their failure backoff are dropped BEFORE the cap, so the slots go to
                // sessions that can run.
                const driftCandidates     = await this.findSessionsToSummarize(),
                      backedOff           = this.getSessionIdsInFailureBackoff(),
                      eligible            = driftCandidates.filter(id => !backedOff.has(id)),
                      backoffCount        = driftCandidates.length - eligible.length,
                      sessionsToSummarize = capSessionsForSweep(eligible, aiConfig.maxSessionsPerSummarySweep),
                      // Hardware concurrency scaling: Gemini (Cloud) scales over host CPU;
                      // local LLMs with massive-context bounds MUST run serially to prevent VRAM OOM.
                      batchSize           = aiConfig.modelProvider === 'gemini'
                          ? Math.max(1, Math.floor(os.cpus().length * 0.75))
                          : 1,
                      total               = sessionsToSummarize.length;

                logger.info(`[SessionService] Found ${total} sessions to summarize. Processing in batches of ${batchSize}...`);

                let completed     = 0,
                    failedCount   = 0,
                    skippedClaims = 0;

                for (let i = 0; i < total; i += batchSize) {
                    const chunk = sessionsToSummarize.slice(i, i + batchSize);
                    logger.info(`[SessionService] Processing batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(total / batchSize)} (${chunk.length} sessions)...`);

                    const results = await Promise.all(chunk.map(id => runClaimedSummarization(id, {
                        claimOptions: {allowCompletedRepair: true},
                        onSkipped   : () => { skippedClaims++; },
                        onFailed    : () => { failedCount++; },
                        onCompleted : () => {
                            // Per-session completion progress so a 15-30 min run emits output,
                            // not silence. This occurs AFTER the durable acknowledgement, so
                            // "done" cannot get ahead of the recoverable result receipt.
                            // Direct stderr is captured by ProcessSupervisor into orchestrator.log.
                            console.error(`[INFO] [SessionService] session summarization: ${++completed}/${total} done (${id})`);
                        }
                    })));

                    processed.push(...results.filter(Boolean));
                }

                console.error(`[INFO] [SessionService] session summarization drift complete: candidates=${total}; processed=${processed.length}; failed=${failedCount}; skippedClaims=${skippedClaims}; backoff=${backoffCount}; unverifiedReceipts=${unverified}`);
                open = {backoff: backoffCount, failed: failedCount};
            }

            return {processed: processed.length, sessions: processed, ...open};

        } catch (error) {
            logger.error('[SessionService] Error during session summarization:', error);
            return {error: 'Session summarization failed', message: error.message, code: 'SUMMARIZATION_ERROR'};
        }
    }

    /**
     * Permanently deletes all raw memories and summaries associated with a specific session ID.
     * Operates exclusively within the caller's tenant boundary. A single-tenant (unauthenticated)
     * call will not delete records owned by the SHARED_USER_ID.
     * @param {Object} args
     * @param {String} args.sessionId
     * @returns {Promise<{deletedMemories: number, deletedSummaries: number, message: string}>}
     */
    async purgeSession({ sessionId }) {
        if (!sessionId || typeof sessionId !== 'string') {
            return {error: 'Invalid sessionId', code: 'INVALID_SESSION_ID'};
        }

        try {
            const userId = normalizeUserId(RequestContextService.getUserId()),
                  // Construct filter: ensure tenant isolation.
                  where  = userId ? {'$and': [{sessionId}, {userId}]} : {sessionId};

            // Tombstone the WAL-pending records BEFORE the content-store delete below — this
            // ordering is the load-bearing purge contract with the embed daemon: the daemon
            // re-reads pending state after every successful embed, so a record tombstoned here
            // mid-embed surfaces in that re-read and is compensated with a `collection.delete`.
            // If the delete ran first, a daemon add landing in between would resurrect purged
            // data with no tombstone left to detect it (see `ai/daemons/embed/drainCycle.mjs`).
            try {
                const walDir = aiConfig.memoryWal.dir;

                for (const record of await readPendingWalRecords({dir: walDir})) {
                    const meta = record.metadata || {};
                    // Mirror the tenant-scoped `where` predicate: never tombstone across the
                    // caller's tenant boundary.
                    if (meta.sessionId !== sessionId) continue;
                    if (userId && meta.userId !== userId) continue;
                    await appendWalEmbedMarker({id: record.id, segmentKey: record.segmentKey}, {dir: walDir});
                }
            } catch (walError) {
                logger.warn(`[SessionService] WAL tombstone pass for ${sessionId} failed: ${walError.message}`);
            }

            const deleteMatchingFromCollection = async collection => {
                if (!collection) return 0;
                const found = await collection.get({where, include: []});
                if (!found?.ids?.length) return 0;
                await collection.delete({ids: found.ids});
                return found.ids.length;
            };

            const deletedMemories  = await deleteMatchingFromCollection(this.memoryCollection),
                  deletedSummaries = await deleteMatchingFromCollection(this.sessionsCollection);

            withGraphDb(`Error cleaning up SummarizationJobs for ${sessionId}`, undefined, db => {
                db.prepare('DELETE FROM SummarizationJobs WHERE session_id = ?').run(sessionId);
                const ownerScope = resolveOwnerScope(RequestContextService.get() || {});
                db.prepare('DELETE FROM SessionBindings WHERE session_id = ? AND owner_scope = ?').run(sessionId, ownerScope);
            });

            return {
                success: true,
                deletedMemories,
                deletedSummaries,
                message: `Purged session ${sessionId}: deleted ${deletedMemories} memories and ${deletedSummaries} summaries.`
            };
        } catch (error) {
            logger.error(`[SessionService] Error purging session ${sessionId}:`, error);
            return {error: 'Failed to purge session', message: error.message, code: 'PURGE_SESSION_ERROR'};
        }
    }
}

export default Neo.setupClass(SessionService);
