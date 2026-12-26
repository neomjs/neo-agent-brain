import aiConfig                 from '../../mcp/server/knowledge-base/config.mjs';
import BaseHealthService        from '../../mcp/server/shared/services/BaseHealthService.mjs';
import ChromaManager            from './ChromaManager.mjs';
import DatabaseLifecycleService from './DatabaseLifecycleService.mjs';
import {
    applyEmbeddingProbeOverlay,
    createEmbeddingProbeProducer,
    runAttributedEmbeddingProbe
}                               from '../shared/embeddingProbe.mjs';
import {readDeployedRevision} from '../shared/deployedRevision.mjs';
import logger                 from '../../mcp/server/knowledge-base/logger.mjs';
import KBRecorderService      from './KBRecorderService.mjs';
import kbWriteGate            from './helpers/kbWriteGate.mjs';

// The embedding-probe policy is NOT frozen here. It was, with five literals byte-identical to
// Memory Core's leaf defaults, which made the same policy configurable on one side of the plane and
// unreachable on the other. Every value now resolves from `aiConfig.healthcheck` AT THE USE SITE so a
// deployment change takes effect on the next arm rather than at the next image build.

/**
 * @summary Probes the same embedding path used by Knowledge Base query and ingest operations.
 *
 * The consumer-owned 30-second default is deliberately explicit: it is the slow-sample tolerance
 * boundary. Scheduling and retry backoff remain lifecycle-owned by `HealthService`.
 *
 * The default reads Knowledge Base's resolved embedding leaves at the use site. Tier-1 inheritance
 * keeps those leaves aligned with the configured provider while preserving this service's ownership
 * boundary and the reactive Provider SSOT.
 *
 * @param {Object}   [options]
 * @param {Object}   [options.cfg=aiConfig] Resolved Knowledge Base embedding provider configuration.
 * @param {Function} [options.embedText] Injectable embedding call.
 * @param {String}   [options.input='neo-kb-healthcheck-embedding-canary'] Probe text.
 * @param {Function} [options.now=Date.now] Injectable clock.
 * @param {Number}   [options.timeoutMs=30000] Consumer-owned provider deadline.
 * @returns {Promise<Object>} Health-safe embedding observation.
 */
export async function buildKnowledgeBaseEmbeddingProbeBlock({
    cfg       = aiConfig,
    embedText,
    input     = 'neo-kb-healthcheck-embedding-canary',
    now       = Date.now,
    timeoutMs = aiConfig.healthcheck.embeddingProbeTimeoutMs
} = {}) {
    return runAttributedEmbeddingProbe({
        cfg, input, now, timeoutMs,
        embedText: embedText || (async (text, explicitProvider, options) => {
            const {default: TextEmbeddingService} = await import('../memory-core/TextEmbeddingService.mjs');
            return TextEmbeddingService.embedText(text, explicitProvider, options);
        }),
        operationLabel          : 'Knowledge Base embedding probe',
        providerActivityRecorder: KBRecorderService,
        service                 : 'knowledge-base'
    });
}

/**
 * @summary Monitors and validates the ChromaDB dependency for the Knowledge Base MCP server.
 *
 * Monitors and validates the ChromaDB dependency for the Knowledge Base MCP server.
 *
 * This service acts as a gatekeeper, ensuring that ChromaDB is properly running,
 * accessible, and contains the expected collection before any knowledge base operations proceed.
 *
 * Key responsibilities:
 * - Connectivity validation: Ensures ChromaDB is reachable via heartbeat
 * - Collection verification: Confirms the knowledge base collection exists
 * - Intelligent caching: Reduces overhead by caching health status for 5 minutes
 * - Graceful degradation: Provides clear, actionable error messages when dependencies are missing
 * - Recovery detection: Automatically detects when issues are resolved (e.g., after starting ChromaDB)
 *
 * The service is designed to be non-blocking at startup, allowing the server to run even
 * when ChromaDB is not available, while failing gracefully at the tool-call level with helpful
 * error messages to guide users toward resolution.
 *
 * @class Neo.ai.services.knowledge-base.HealthService
 * @extends Neo.ai.mcp.server.shared.services.BaseHealthService
 * @singleton
 */
class HealthService extends BaseHealthService {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.knowledge-base.HealthService'
         * @protected
         */
        className: 'Neo.ai.services.knowledge-base.HealthService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * @member {Boolean} cacheHealthyResponses=true
         * @protected
         */
        cacheHealthyResponses: true,
        /**
         * @member {Boolean} cacheRuntimeRevisionSkew=true
         * @protected
         */
        cacheRuntimeRevisionSkew: true,
        /**
         * @member {Object} runtimeFreshnessConfig
         * @protected
         */
        runtimeFreshnessConfig: {
            serverKey  : 'knowledge-base',
            serviceName: 'Knowledge Base MCP server'
        },
        /**
         * @member {String} serviceLabel='Knowledge Base'
         * @protected
         */
        serviceLabel: 'Knowledge Base',
        /**
         * @member {Object} writeGate=kbWriteGate
         * @summary Shared Knowledge Base Chroma write-admission gate. Injectable for tests.
         */
        writeGate: kbWriteGate
    }

    /**
     * Knowledge Base logger reference for BaseHealthService cache/transition diagnostics.
     * @member {Object} logger
     * @protected
     */
    logger = logger;

    /**
     * Lifecycle-owned embedding probe producer (`createEmbeddingProbeProducer`).
     * Health reads only inspect its state; they never schedule or execute provider work.
     * @member {Object} #embeddingProbeProducer
     * @private
     */
    #embeddingProbeProducer = createEmbeddingProbeProducer({
        wrapRun: async (fn, ctx) => {
            try {
                return await fn(ctx);
            } catch {
                return {
                    status             : 'failed',
                    error              : 'probe-could-not-run:EMBEDDING_PROBE_EXECUTION_ERROR',
                    errorClassification: 'probe-could-not-run',
                    errorCode          : 'EMBEDDING_PROBE_EXECUTION_ERROR'
                };
            }
        }
    });

    /**
     * Checks if ChromaDB is running and accessible.
     *
     * Intent: This is the most critical check. Without ChromaDB running, no knowledge base
     * operations are possible. We use the heartbeat endpoint to verify connectivity.
     *
     * @returns {Promise<Object>} {running: boolean, error?: string}
     * @private
     */
    async #checkChromaConnection() {
        try {
            await ChromaManager.client.heartbeat();
            return {running: true};
        } catch (e) {
            return {
                running: false,
                error  : `ChromaDB is not accessible at ${aiConfig.engines.chroma.host}:${aiConfig.engines.chroma.port}. Please start ChromaDB externally or update the configured host/port.`
            };
        }
    }

    /**
     * Counts the canonical KB collection, invalidating a stale resolved handle once
     * when Chroma reports the handle no longer points at a live collection.
     *
     * @returns {Promise<Object>} {name, exists, count, error?}
     * @private
     */
    async #checkKnowledgeBaseCollection() {
        const base = {name: aiConfig.collectionName, exists: false, count: 0};

        for (let attempt = 0; attempt < 2; attempt++) {
            let collection;

            try {
                collection = await ChromaManager.getKnowledgeBaseCollection();
            } catch (error) {
                return {...base, error: error.message};
            }

            try {
                return {...base, exists: true, count: await collection.count()};
            } catch (error) {
                if (attempt > 0 || !ChromaManager.isCollectionNotFoundError(error)) {
                    return {...base, error: error.message};
                }

                ChromaManager.invalidateKnowledgeBaseCollectionCache();
            }
        }

        return base;
    }

    /**
     * Verifies that the required collections exist and are accessible.
     *
     * Intent: Even if ChromaDB is running, we need to ensure our specific collection
     * is properly initialized. This check confirms the knowledge base collection
     * is available for operations.
     *
     * @returns {Promise<Object>} {knowledgeBase: Object|null, error?: string}
     * @private
     */
    async #checkCollections() {
        try {
            const knowledgeBase = await this.#checkKnowledgeBaseCollection(),
                  result        = {knowledgeBase};

            if (knowledgeBase.error) {
                result.error = `Failed to access collections: ${knowledgeBase.error}`;
            }

            return result;
        } catch (e) {
            return {
                knowledgeBase: {
                    name  : aiConfig.collectionName,
                    exists: false,
                    count : 0,
                    error : e.message
                },
                error: `Failed to access collections: ${e.message}`
            };
        }
    }

    /**
     * @summary Projects the lifecycle producer's latest embedding observation onto health truth.
     *
     * A healthy vector is the only state that publishes `features.embedding: true`. A settled
     * failure degrades immediately, while no observation publishes `null` and fails closed. The
     * input payload is never mutated, which keeps cached-green database truth reusable while a
     * later producer failure changes the outward health verdict immediately.
     *
     * @param {Object} payload Database/corpus health payload under construction or from cache.
     * @returns {Object} Health payload carrying current embedding observation truth.
     * @private
     */
    #applyEmbeddingProbe(payload) {
        return applyEmbeddingProbeOverlay(payload, this.#embeddingProbeProducer.readState(), {
            prefix                 : 'Knowledge Base embedding probe',
            degradeOnUnobserved    : true,
            featureKey             : 'embedding',
            healthyArtifactLabel   : 'vector',
            includeDeadline        : true,
            unknownError           : 'unknown embedding-provider error',
            formatUnavailableReason: () =>
                `producer not started — no embedding observation exists (configured deadline ${aiConfig.healthcheck.embeddingProbeTimeoutMs}ms)`
        });
    }

    /**
     * @summary Starts or re-arms the lifecycle-owned Knowledge Base embedding probe producer.
     *
     * Delegates scheduling, epoch fencing, handle pairing, and preserve-vs-refresh re-arming to
     * {@link createEmbeddingProbeProducer} while keeping config resolution inline at the use site.
     *
     * @param {Object}   [options]
     * @param {Number}   [options.cadenceMs=60000] Producer attempt cadence.
     * @param {Number}   [options.timeoutMs=30000] Per-attempt provider deadline.
     * @param {Number}   [options.healthyTtlMs=60000] Healthy-result staleness floor.
     * @param {Number}   [options.failureTtlMs=30000] Base failure backoff.
     * @param {Number}   [options.failureTtlMaxMs=600000] Failure-backoff ceiling.
     * @param {Function} [options.runProbe] Injectable attempt body.
     * @param {Function} [options.keyFor] Injectable provider-generation key.
     * @param {Function} [options.scheduler] Injectable interval scheduler.
     * @param {Function} [options.clearSchedule] Injectable interval clearer.
     * @param {Function} [options.clock] Injectable time source.
     * @returns {Promise<Object>|null} First gate-annotated observation, or `null` when disabled.
     */
    startEmbeddingProbe({
        cadenceMs       = aiConfig.healthcheck.embeddingProbeCadenceMs,
        timeoutMs       = aiConfig.healthcheck.embeddingProbeTimeoutMs,
        healthyTtlMs    = aiConfig.healthcheck.embeddingProbeHealthyTtlMs,
        failureTtlMs    = aiConfig.healthcheck.embeddingProbeFailureTtlMs,
        failureTtlMaxMs = aiConfig.healthcheck.embeddingProbeFailureTtlMaxMs,
        runProbe,
        ...rest
    } = {}) {
        const started = this.#embeddingProbeProducer.start({
            cadenceMs, timeoutMs, healthyTtlMs, failureTtlMs, failureTtlMaxMs,
            ...rest,
            runAttempt       : runProbe,
            defaultRunAttempt: ({timeoutMs: attemptTimeoutMs}) => buildKnowledgeBaseEmbeddingProbeBlock({timeoutMs: attemptTimeoutMs}),
            defaultKeyFor    : () => `${aiConfig.embeddingProvider}:${aiConfig.vectorDimension}`
        });

        return started ? started.firstTick : null;
    }

    /**
     * @summary Disarms the embedding probe schedule and epoch-fences queued callbacks.
     * @returns {void}
     */
    stopEmbeddingProbe() {
        this.#embeddingProbeProducer.stop();
    }

    /**
     * @summary Disarms and drops the embedding producer for test/restart-boundary isolation.
     * @returns {void}
     */
    clearEmbeddingProbeProducer() {
        this.#embeddingProbeProducer.clear();
    }

    /**
     * Performs a comprehensive health check without using the cache.
     *
     * Intent: This is the core health check logic, separated from the caching layer
     * for clarity. It systematically verifies each dependency and builds a detailed
     * status payload that can be used for diagnostics, logging, and error messages.
     *
     * The checks are performed in order of criticality:
     * 1. ChromaDB connectivity (if it's not running, nothing else matters)
     * 2. Collection accessibility (ensures data structures are ready)
     * 3. The lifecycle producer's latest observed embedding result (projected by `healthcheck()`)
     *
     * Status levels:
     * - healthy: ChromaDB connected, KB corpus accessible, embedding provider ready
     * - degraded: ChromaDB connected, but KB corpus or embedding provider unavailable
     * - unhealthy: ChromaDB not reachable
     *
     * @returns {Promise<object>} A comprehensive health status payload
     * @protected
     */
    async performHealthCheck() {
        const payload = {
            status   : 'healthy',
            timestamp: new Date().toISOString(),
            database : {
                process   : DatabaseLifecycleService.getDatabaseStatus(),
                connection: {
                    connected  : false,
                    collections: null
                }
            },
            features: {
                embedding: null
            },
            details: [],
            version: process.env.npm_package_version || '1.0.0',
            // The package version answers "which release line", not "which commit". `runtimeFreshness`
            // below answers "are my tool schemas stale against MY OWN checkout" — both are blind to a
            // plane running several hundred commits behind, which is the drift that gets attributed to
            // product quality. Always emitted, `unknown` when no build wrote a revision: an omitted
            // field reads as current to every naive consumer.
            deployedRevision: readDeployedRevision(),
            runtimeRevision : await this.resolveRuntimeRevisionSkew(),
            uptime          : process.uptime(),
            runtimeFreshness: await this.resolveRuntimeFreshness()
        };

        // Step 1: Check ChromaDB connectivity
        const connectionCheck = await this.#checkChromaConnection();
        payload.database.connection.connected = connectionCheck.running;

        if (!connectionCheck.running) {
            payload.status = 'unhealthy';
            payload.details.push(connectionCheck.error);
            return this.#applyEmbeddingProbe(payload);
        }

        // Step 2: Check collections
        const collectionsCheck = await this.#checkCollections();
        payload.database.connection.collections = {
            knowledgeBase: collectionsCheck.knowledgeBase
        };

        if (collectionsCheck.error || !collectionsCheck.knowledgeBase?.exists) {
            payload.status = 'degraded';
            payload.details.push(collectionsCheck.error || 'The required knowledge base collection is missing');
        }

        // If we made it here with no errors, report success
        if (payload.status === 'healthy') {
            payload.details.push('Connected to the orchestrator-managed ChromaDB instance');
            payload.details.push('All features are operational');
        }

        return this.#applyEmbeddingProbe(payload);
    }

    /**
     * @summary Overlays live runtime freshness and embedding-probe state onto a cached healthy payload.
     * @param {Object} cached Cached healthy payload.
     * @returns {Promise<Object>}
     * @protected
     */
    async refreshCachedHealth(cached) {
        return this.#applyEmbeddingProbe(await super.refreshCachedHealth(cached));
    }

    /**
     * @summary Attaches live write-gate state on every `healthcheck()` return path.
     * @param {Object} payload Health payload.
     * @returns {Promise<Object>}
     * @protected
     */
    async finalizeHealthResponse(payload) {
        return {
            ...payload,
            writeGate: await this.resolveWriteGate()
        };
    }

    /**
     * @summary Resolves the live Knowledge Base write-gate state and in-flight Chroma write count.
     *
     * Evaluated fresh on every `healthcheck()` return path (never served from `cachedHealth`) so
     * maintenance coordinators polling for drain acknowledgement observe current gate and in-flight state.
     * @returns {Promise<{gate: String, leaseId: String|null, inFlightWrites: Number}>}
     */
    async resolveWriteGate() {
        return this.writeGate.getHealthStatus();
    }
}

export default Neo.setupClass(HealthService);
