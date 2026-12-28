import Base            from 'neo.mjs/src/core/Base.mjs';
import CollectionProxy from './CollectionProxy.mjs';
import GraphService    from '../GraphService.mjs';
import logger          from '../../../mcp/server/memory-core/logger.mjs';
import aiConfig        from '../../../mcp/server/memory-core/config.mjs';
import {
    PROPOSED_PLANE_CANDIDATE_MULTIPLIER,
    SHIPPED_PLANE_CANDIDATE_MULTIPLIER,
    computePlaneCandidateLimit,
    rankPlaneCandidates
} from '../helpers/boilerplateClassifier.mjs';

/**
 * How much closer a linked record counts than it is. Two neighbouring matches lie about 0.01 apart and the first thirty
 * spread over 0.3, so a link moves a record up a place or two and never over a clearly better match.
 * @type {Number}
 */
const LINK_BONUS = 0.02;

/**
 * StorageRouter acts as a transparent Proxy pattern for the underlying vector databases.
 * It reads aiConfig.engine ('chroma' or 'hybrid') and dispatches collection
 * calls (add, upsert, get, query) to the appropriate managers.
 *
 * If 'hybrid' is selected:
 *  - Writes are dispatched to both databases (mirroring).
 *  - Reads return from the primary database (Neo) to avoid duplication.
 *
 * @class Neo.ai.services.memory-core.managers.StorageRouter
 * @extends Neo.core.Base
 */
class StorageRouter extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.memory-core.managers.StorageRouter'
         * @protected
         */
        className: 'Neo.ai.services.memory-core.managers.StorageRouter',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Cached stateless {@link CollectionProxy} instances keyed by `collectionType` so
     * repeated collection lookups never allocate and retain unbounded `Neo.core.Base` instances
     * in `Neo.manager.Instance`.
     * @member {Map<String, CollectionProxy>} proxies
     * @protected
     */
    proxies = new Map()

    /**
     * @summary Returns the cached {@link CollectionProxy} for `collectionType`, creating and
     * wiring the query re-ranker once on first access.
     * @param {String}  collectionType Collection key (`memory`, `summary`, `graph`, `temporalSummary`, `message`).
     * @param {Boolean} [reRank=false] Whether to attach {@link #injectQueryReRanker}.
     * @returns {CollectionProxy}
     * @protected
     */
    getOrCreateProxy(collectionType, reRank = false) {
        let proxy = this.proxies.get(collectionType);

        if (!proxy) {
            proxy = Neo.create(CollectionProxy, {collectionType});

            if (reRank) {
                this.injectQueryReRanker(proxy, collectionType);
            }

            this.proxies.set(collectionType, proxy);
        }

        return proxy;
    }

    /**
     * @summary Destroys cached {@link CollectionProxy} instances before tearing down the router.
     * @param {...*} args
     */
    destroy(...args) {
        for (const proxy of this.proxies.values()) {
            proxy?.destroy?.();
        }
        this.proxies.clear();
        super.destroy(...args);
    }

    /**
     * @returns {Promise<CollectionProxy>} A proxy respecting aiConfig.engine
     */
    async getMemoryCollection() {
        return this.getOrCreateProxy('memory', true);
    }

    /**
     * @returns {Promise<CollectionProxy>} A proxy respecting aiConfig.engine
     */
    async getSummaryCollection() {
        return this.getOrCreateProxy('summary', true);
    }

    /**
     * @returns {Promise<CollectionProxy>} A proxy respecting aiConfig.engine
     */
    async getGraphCollection() {
        return this.getOrCreateProxy('graph');
    }

    /**
     * @summary Resolves the temporal-summary collection (the pyramid's durable L1/L2 window
     * records). Semantic window queries ("what happened this week") ride the same re-ranker
     * the session-summary path uses.
     * @returns {Promise<CollectionProxy>} A proxy respecting aiConfig.engine
     */
    async getTemporalSummaryCollection() {
        return this.getOrCreateProxy('temporalSummary', true);
    }

    /**
     * @summary Resolves the A2A message collection, which the embed daemon's message drain writes.
     * No query re-ranker: `MailboxService.queryMessages` ranks by distance inside its admission filter.
     * @returns {Promise<CollectionProxy>} A proxy respecting aiConfig.engine
     */
    async getMessageCollection() {
        return this.getOrCreateProxy('message');
    }

    /**
     * @summary On-demand probe of each collection's vector-query (HNSW) path.
     *
     * A populated-but-corrupt collection passes `count()` but throws on `query()` (e.g. a desynced
     * HNSW segment raising "Error finding id"). `injectQueryReRanker` catches that and stamps a
     * `_degraded` marker; this probe surfaces it per collection. It deliberately lives as a method +
     * `ai/scripts/maintenance/probeCollectionQueryHealth.mjs` script — NOT a healthcheck field and NOT
     * an MCP tool — so the always-on "is it healthy?" poll stays terse and the per-collection query
     * cost (plus its response-schema bytes) is paid only when an operator opts in.
     *
     * @returns {Promise<Object>} `{status: 'healthy'|'degraded', collections: {memory, summary}}`
     */
    async probeCollectionQueryHealth() {
        const dimension   = aiConfig.vectorDimension || 4096,
              probe       = new Array(dimension).fill(0),
              collections = {},
              probes      = [
                  {type: 'memory',  get: () => this.getMemoryCollection()},
                  {type: 'summary', get: () => this.getSummaryCollection()}
              ];

        // Unit vector — non-degenerate for ANN distance; the content is irrelevant to the probe,
        // which only cares whether the query path traverses the vector segment without throwing.
        probe[0] = 1;

        let degraded = null;

        for (const {type, get} of probes) {
            try {
                const collection = await get();
                const count      = await collection.count().catch(() => 0);
                const res        = await collection.query({queryEmbeddings: [probe], nResults: 1});

                if (res?._degraded) {
                    collections[type] = {status: 'degraded', count, signature: res._degradedSignature, error: res._degradedReason};
                    degraded = degraded || `${type}: ${res._degradedReason}`;
                } else {
                    collections[type] = {status: 'healthy', count};
                }
            } catch (e) {
                collections[type] = {status: 'degraded', error: e.message};
                degraded = degraded || `${type}: ${e.message}`;
            }
        }

        return degraded
            ? {status: 'degraded', error: degraded, collections}
            : {status: 'healthy', collections};
    }

    /**
     * @summary Injects the Dual-Pass Re-Ranking Middleware into the CollectionProxy.
     *
     * Pass 1: Uses ChromaDB\'s ANN search to fetch top K candidates.
     * Pass 2: Re-ranks based on topological weighting via the SQLite Native Edge Graph.
     *
     * **Degraded-result contract:** if the Pass-1 ChromaDB query throws (e.g. a desynced HNSW
     * segment raising "Error finding id"), the middleware stays non-throwing but returns a
     * `_degraded: true` result carrying `_degradedReason` / `_degradedCollection` /
     * `_degradedSignature`. Tool-facing callers (`SummaryService.querySummaries`,
     * `MemoryService.queryMemories`) MUST surface this as a degraded envelope rather than
     * collapsing it into a silent empty `{count:0}` — a degraded query path and a genuine
     * no-match must remain distinguishable to the caller.
     *
     * On a successful Pass-2 re-rank, returns `compositeScores: [number[]]` (6-decimal rounded
     * sort keys: the relevance of each row, with the {@link LINK_BONUS} of its links) alongside `_reRanked: true`.
     *
     * @param {CollectionProxy} proxy
     * @param {String} collectionType
     */
    injectQueryReRanker(proxy, collectionType) {
        const originalQuery = proxy.query.bind(proxy);

        proxy.query = async (args) => {
            const {
                includeBoilerplate  = false,
                candidateMultiplier = collectionType === 'memory' ? PROPOSED_PLANE_CANDIDATE_MULTIPLIER : SHIPPED_PLANE_CANDIDATE_MULTIPLIER,
                ...chromaArgs
            } = args || {};
            const originalNResults = chromaArgs.nResults || 10;
            const expandedNResults = computePlaneCandidateLimit(originalNResults, candidateMultiplier);

            // Pass 1: Semantic retrieval — wrapped in try/catch to prevent
            // embedding function failures from crashing the entire query pipeline.
            let searchResult;

            try {
                const pass1Args = {...chromaArgs, nResults: expandedNResults};
                searchResult    = await originalQuery(pass1Args);
            } catch (e) {
                // A populated-but-corrupt collection throws here (e.g. ChromaDB "Error finding id" on a
                // desynced HNSW segment). Returning a bare clean-empty result would be indistinguishable
                // from a genuine no-match and silently hide the failure for days. Stay non-throwing (the
                // Pass-2 pipeline resilience this catch exists for is preserved), but stamp a `_degraded`
                // marker — symmetric to the success path's `_reRanked` — so the tool-facing callers can
                // surface a degraded envelope instead of a silent `{count:0}`.
                const isCorruptionSignature = /Error finding id/i.test(e.message);

                logger.error(`[StorageRouter] Pass 1 semantic retrieval failed on the '${collectionType}' collection${isCorruptionSignature ? ' (HNSW corruption signature "Error finding id")' : ''}: ${e.message}`);

                return {
                    ids                : [[]], distances: [[]], metadatas: [[]], documents: undefined,
                    _degraded          : true,
                    _degradedReason    : e.message,
                    _degradedCollection: collectionType,
                    _degradedSignature : isCorruptionSignature ? 'chroma-error-finding-id' : 'chroma-query-error'
                };
            }

            const pass1Ids = searchResult?.ids?.[0];

            if (!pass1Ids || pass1Ids.length === 0) {
                return searchResult;
            }

            // Pass 2: Topological filtering/weighting
            const topology     = GraphService.getContextFrontier();
            const graphWeights = new Map();

            if (topology?.strategicNeighbors) {
                if (Array.isArray(topology.strategicNeighbors)) {
                    topology.strategicNeighbors.forEach(n => {
                        graphWeights.set(n.id, n.weight);
                        if (n.semanticVectorId) graphWeights.set(n.semanticVectorId, n.weight);
                    });
                } else {
                    logger.warn(`[StorageRouter] topology.strategicNeighbors is not iterable (type: ${typeof topology.strategicNeighbors}). Skipping re-ranking weights.`);
                }
            }

            const distances = searchResult.distances?.[0] || [];
            const metadatas = searchResult.metadatas?.[0] || [];
            const documents = searchResult.documents?.[0] || null;

            // Compute composite scores
            const rankedResults = pass1Ids.map((id, index) => {
                const distance = Number(distances[index] ?? 0),
                      gravity  = GraphService.getNodeGravity(id),
                      // How well the record is linked: its weight at the frontier, and how many edges it has
                      links    = (graphWeights.get(id) ?? 0) + Math.log10(1 + (gravity?.in_degree ?? 0) + (gravity?.out_degree ?? 0)) * 0.1;

                return {
                    id,
                    distance,
                    metadata      : metadatas[index],
                    document      : documents ? documents[index] : null,
                    compositeScore: 1 / (1 + distance - LINK_BONUS * Math.min(links, 1))
                };
            });

            // Exclude archived rows before slicing and optionally de-rank pure init/ack
            // boilerplate on raw memory queries while preserving exact input order on ties.
            const topK = rankPlaneCandidates(rankedResults, {
                nResults          : originalNResults,
                includeBoilerplate: collectionType === 'memory' ? Boolean(includeBoilerplate) : true
            });

            // Re-pack into ChromaDB format
            return {
                ids            : [topK.map(r => r.id)],
                distances      : [topK.map(r => r.distance)],
                metadatas      : [topK.map(r => r.metadata)],
                documents      : searchResult.documents ? [topK.map(r => r.document)] : undefined,
                compositeScores: [topK.map(r => Number(r.compositeScore.toFixed(6)))],
                _reRanked      : true
            };
        };
    }

    /**
     * Used by export/import processes to target specific or all active engines
     * @returns {Promise<Object[]>}
     */
    async getActiveManagers() {
        return this.getOrCreateProxy('memory', true).getManagers();
    }

    /**
     * Ensure the active engines are booted
     */
    async initAsync() {
        await super.initAsync();
        await this.getOrCreateProxy('memory', true).getManagers();
    }
}

export default Neo.setupClass(StorageRouter);
