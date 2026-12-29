import path                                                         from 'path';
import {fileURLToPath}                                              from 'url';
import Base                                                         from 'neo.mjs/src/core/Base.mjs';
import RuntimeFreshnessService                                      from './RuntimeFreshnessService.mjs';
import {createCachedRuntimeRevisionReader, readRuntimeRevisionSkew} from '../../../../services/shared/runtimeRevisionSkew.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * @summary Pure, config-free abstract base class for Neo MCP HealthService singletons.
 *
 * Centralizes the shared lifecycle infrastructure across Memory Core, Knowledge Base,
 * GitHub Workflow, and Neural Link health services without importing `AiConfig` or any
 * server `config.mjs` (preserving the reactive Provider SSOT):
 * - {@link Neo.ai.mcp.server.shared.services.RuntimeFreshnessService} tracker setup,
 *   mutable test seams (`bootRuntimeIdentity`, `bootRuntimeFreshnessErrors`,
 *   `runtimeStartedAt`, `runtimeFreshnessReader`, `runtimeFreshnessCacheDuration`), and
 *   `resolveRuntimeFreshness()`.
 * - Runtime revision skew resolution (`resolveRuntimeRevisionSkew()`), parameterized
 *   between single-flight TTL-cached REST reads (containerized plane services) and
 *   uncached direct reads (host-side GitHub Workflow).
 * - Opt-in healthy-only single-flight TTL caching for `healthcheck()` with strict write
 *   ordering (cache fields updated inside `.then()` before `.finally()` clears the
 *   in-flight promise). Services that stay live/uncached (Neural Link) leave
 *   `cacheHealthyResponses: false`.
 * - Parameterized `ensureHealthy()` allowlist gate (accepting `['healthy']` by default so
 *   unhealthy, degraded, missing, or unknown statuses fail closed, or `['healthy', 'degraded']`
 *   for GitHub Workflow's degraded identity-drift contract).
 *
 * Optional subclass hooks: `getRuntimeFreshnessOptions()`, `refreshCachedHealth(cached, now, options)`,
 * `applyEmbeddingState(payload)`, `finalizeHealthResponse(payload, options)`, `onHealthCheckError(error)`, and
 * `getHealthErrorDetails(health)`. Subclasses MUST override `performHealthCheck(options)`.
 *
 * @class Neo.ai.mcp.server.shared.services.BaseHealthService
 * @extends Neo.core.Base
 */
class BaseHealthService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.mcp.server.shared.services.BaseHealthService'
         * @protected
         */
        className: 'Neo.ai.mcp.server.shared.services.BaseHealthService',
        /**
         * Duration (in milliseconds) for which cached healthy results remain valid.
         * @member {Number} cacheDuration=300000
         * @protected
         */
        cacheDuration: 5 * 60 * 1000,
        /**
         * Opt-in healthy-only single-flight TTL cache for `healthcheck()`.
         * Leave `false` for services that must remain live/uncached (e.g. Neural Link).
         * @member {Boolean} cacheHealthyResponses=false
         * @protected
         */
        cacheHealthyResponses: false,
        /**
         * Logger method used for routine cache diagnostics (`'debug'`, `'fileDebug'`, or `null`).
         * @member {String|null} cacheLogMethod='debug'
         * @protected
         */
        cacheLogMethod: 'debug',
        /**
         * Opt-in single-flight TTL holder for `resolveRuntimeRevisionSkew()`.
         * @member {Boolean} cacheRuntimeRevisionSkew=false
         * @protected
         */
        cacheRuntimeRevisionSkew: false,
        /**
         * Optional options object passed to `healthcheck()` by `ensureHealthy()`.
         * @member {Object|null} ensureHealthyOptions=null
         * @protected
         */
        ensureHealthyOptions: null,
        /**
         * Health statuses accepted by `ensureHealthy()` (closed allowlist: any unlisted or missing
         * status is rejected).
         * @member {String[]} ensureHealthyAcceptStatuses=['healthy']
         * @protected
         */
        ensureHealthyAcceptStatuses: ['healthy'],
        /**
         * Declarative options for the default `getRuntimeFreshnessOptions()` builder
         * (`{serverKey, serviceName, includeConfigDigest?, assertionFacts?, restartScope?, ...}`).
         * @member {Object|null} runtimeFreshnessConfig=null
         * @protected
         */
        runtimeFreshnessConfig: null,
        /**
         * Short service label used in `ensureHealthy()` errors and recovery log messages.
         * @member {String} serviceLabel='Service'
         * @protected
         */
        serviceLabel: 'Service'
    }

    /**
     * Cached payload from the most recent healthy check (non-healthy payloads are never cached).
     * @member {Object|null} cachedHealth=null
     * @protected
     */
    cachedHealth = null
    /**
     * In-flight promise deduplicating concurrent fresh health checks.
     * @member {Promise<Object>|null} healthCheckPromise=null
     * @protected
     */
    healthCheckPromise = null
    /**
     * Timestamp (in milliseconds) of when `cachedHealth` was populated.
     * @member {Number|null} lastCheckTime=null
     * @protected
     */
    lastCheckTime = null
    /**
     * Per-server logger reference assigned as a class field so monkey-patched logger methods
     * remain observable without config cloning.
     * @member {Object|null} logger=null
     * @protected
     */
    logger = null
    /**
     * Most recent fresh health status used for transition logging.
     * @member {String|null} previousStatus=null
     * @protected
     */
    previousStatus = null
    /**
     * Duration (in milliseconds) for which runtime freshness remains cached.
     * @member {Number} runtimeFreshnessCacheDuration=30000
     */
    runtimeFreshnessCacheDuration = 30 * 1000
    /**
     * Optional unit-test seam for injecting boot/current runtime identity reads.
     * @member {Function|null} runtimeFreshnessReader=null
     */
    runtimeFreshnessReader = null
    /**
     * Optional unit-test seam for overriding `readRuntimeRevisionSkew` inputs.
     * @member {Object|null} runtimeRevisionSkewOptions=null
     */
    runtimeRevisionSkewOptions = null

    /**
     * Boot-time runtime identity captured before long-lived MCP clients can go stale.
     * @member {Object} bootRuntimeIdentity
     */
    get bootRuntimeIdentity() {
        return this.runtimeFreshnessTracker?.bootRuntimeIdentity || {};
    }

    set bootRuntimeIdentity(value) {
        if (this.runtimeFreshnessTracker) this.runtimeFreshnessTracker.bootRuntimeIdentity = value || {};
    }

    /**
     * Boot-time runtime identity read errors.
     * @member {String[]} bootRuntimeFreshnessErrors
     */
    get bootRuntimeFreshnessErrors() {
        return this.runtimeFreshnessTracker?.bootRuntimeFreshnessErrors || [];
    }

    set bootRuntimeFreshnessErrors(value) {
        if (this.runtimeFreshnessTracker) this.runtimeFreshnessTracker.bootRuntimeFreshnessErrors = Array.isArray(value) ? value : [];
    }

    /**
     * ISO timestamp captured when this service module was loaded.
     * @member {String|null} runtimeStartedAt
     */
    get runtimeStartedAt() {
        return this.runtimeFreshnessTracker?.startedAt ?? null;
    }

    set runtimeStartedAt(value) {
        if (this.runtimeFreshnessTracker) this.runtimeFreshnessTracker.startedAt = value;
    }

    /**
     * @summary Initializes the runtime freshness tracker and optional revision-skew TTL holder.
     * @param {Object} [config] Initial instance configuration.
     */
    construct(config) {
        super.construct(config);

        const freshnessOptions = this.getRuntimeFreshnessOptions();

        this.runtimeFreshnessTracker    = freshnessOptions ? RuntimeFreshnessService.createTracker(freshnessOptions) : null;
        this.runtimeRevisionSkewTracker = this.cacheRuntimeRevisionSkew ? createCachedRuntimeRevisionReader() : null;
    }

    /**
     * @summary Builds options for `RuntimeFreshnessService.createTracker()` from `runtimeFreshnessConfig`.
     * @returns {Object|null}
     * @protected
     */
    getRuntimeFreshnessOptions() {
        const cfg = this.runtimeFreshnessConfig;

        if (!cfg) return null;

        const openApi = {key: 'openApiDigest', path: path.resolve(__dirname, `../../${cfg.serverKey}/openapi.yaml`), errorLabel: 'OpenAPI digest'},
              files   = cfg.includeConfigDigest === false
                  ? [openApi]
                  : [{key: 'configDigest', path: path.resolve(__dirname, '../../../../config.mjs'), errorLabel: 'config digest'}, openApi];

        return {
            files,
            identityLabel     : 'config/schema identity',
            assertionFacts    : 'tool-schema/source facts',
            restartScope      : 'cached source, config, and tool definitions',
            unavailableSummary: 'config digest and OpenAPI digest',
            ...cfg
        };
    }

    /**
     * @summary Performs a live, uncached health check. Subclasses MUST override this method.
     * @param {Object} [options] Optional service-specific options.
     * @returns {Promise<Object>}
     * @protected
     */
    async performHealthCheck(options) {
        throw new Error(`${this.className}: must override performHealthCheck()`);
    }

    /**
     * @summary Lays the embedding model's last test over a storage answer. The default knows no model.
     * The payload may be shared or cached, so an override returns a copy.
     * @param {Object} payload What the storage check found.
     * @returns {Object}
     * @protected
     */
    applyEmbeddingState(payload) {
        return payload;
    }

    /**
     * @summary Refreshes request-time fields on a cached healthy payload without mutating the cache.
     * Returning `null` invalidates the cache and falls through to a fresh `performHealthCheck()`.
     * @param {Object} cached Cached healthy payload.
     * @param {Number} now Epoch-ms timestamp of the current request.
     * @param {Object} [options] Optional service-specific options.
     * @returns {Promise<Object|null>}
     * @protected
     */
    async refreshCachedHealth(cached, now, options) {
        return {...cached, runtimeFreshness: await this.resolveRuntimeFreshness()};
    }

    /**
     * @summary Logs an unexpected error and returns the standard `HEALTH_CHECK_ERROR` payload.
     * @param {Error} error Unexpected healthcheck failure.
     * @param {Boolean} [includeDetails=false] Include a `details` array entry.
     * @returns {Object}
     * @protected
     */
    buildUnexpectedHealthError(error, includeDetails = false) {
        this.logger?.error('[HealthService] Unexpected error during health check:', error);

        return {
            status : 'unhealthy',
            ...(includeDetails ? {details: [`Unexpected error: ${error.message}`]} : {}),
            error  : 'Health check failed unexpectedly',
            message: error.message,
            code   : 'HEALTH_CHECK_ERROR'
        };
    }

    /**
     * @summary Emits a routine cache diagnostic line through the configured `cacheLogMethod`.
     * @param {String} message Diagnostic log message.
     * @returns {void}
     * @protected
     */
    logCacheEvent(message) {
        if (this.cacheLogMethod) this.logger?.[this.cacheLogMethod]?.(message);
    }

    /**
     * @summary Logs meaningful health status transitions (recovery and outage detection).
     * @param {String} previousStatus Prior health status.
     * @param {String} nextStatus New health status.
     * @returns {void}
     * @protected
     */
    logStatusTransition(previousStatus, nextStatus) {
        if (!this.logger || previousStatus === nextStatus) return;

        const tracksDegraded = !this.ensureHealthyAcceptStatuses.includes('degraded');

        if (previousStatus === 'unhealthy' && nextStatus === 'healthy') {
            this.logger.info(`🎉 [HealthService] System recovered! ${this.serviceLabel} is now fully operational.`);
        } else if (nextStatus === 'unhealthy' && (previousStatus === 'healthy' || tracksDegraded)) {
            this.logger.warn('⚠️  [HealthService] System became unhealthy. Tools may fail until dependencies are resolved.');
        } else if (tracksDegraded && previousStatus === 'unhealthy' && nextStatus === 'degraded') {
            this.logger.info('⚠️  [HealthService] System partially recovered. ChromaDB is running but some features unavailable.');
        } else if (tracksDegraded && previousStatus === 'degraded' && nextStatus === 'healthy') {
            this.logger.info('✅ [HealthService] System fully recovered! All features now operational.');
        }
    }

    /**
     * @summary Checks service health, optionally using the healthy-only single-flight TTL cache.
     *
     * When `cacheHealthyResponses` is `true`, only `status === 'healthy'` payloads are served
     * from cache; `degraded` and `unhealthy` responses are never cached so recovery is detected
     * immediately. Cache fields are written inside `.then()` before `.finally()` clears
     * `healthCheckPromise` so resuming callers never observe an empty gap between dedup and cache.
     *
     * The cached and shared payload is the storage's answer alone. The embedding model's state is laid
     * over it here, per caller, so a busy model neither empties the cache nor reaches a caller that
     * asked without it.
     *
     * @param {Object} [options] Optional service-specific options.
     * @param {Boolean} [options.needsEmbedding=true] `false` leaves the embedding model's state out.
     * @returns {Promise<Object>} Health status payload.
     */
    async healthcheck(options) {
        const overlay  = payload => options?.needsEmbedding === false ? payload : this.applyEmbeddingState(payload),
              finalize = payload => this.finalizeHealthResponse ? this.finalizeHealthResponse(overlay(payload), options) : overlay(payload);

        try {
            if (!this.cacheHealthyResponses) {
                return await finalize(await this.performHealthCheck(options));
            }

            const now = Date.now(),
                  age = this.lastCheckTime ? now - this.lastCheckTime : Infinity;

            if (this.cachedHealth?.status === 'healthy' && age < this.cacheDuration) {
                this.logCacheEvent(`[HealthService] Using cached health status (age: ${Math.round(age / 1000)}s)`);

                const refreshed = await this.refreshCachedHealth(this.cachedHealth, now, options);

                if (refreshed) return await finalize(refreshed);

                this.clearCache();
            }

            if (this.healthCheckPromise) {
                this.logCacheEvent('[HealthService] Joining in-flight health check...');
                return await finalize(await this.healthCheckPromise);
            }

            this.logCacheEvent('[HealthService] Performing fresh health check');

            this.healthCheckPromise = this.performHealthCheck(options).then(health => {
                if (this.previousStatus) this.logStatusTransition(this.previousStatus, health.status);

                const isHealthy = health.status === 'healthy';

                this.cachedHealth   = isHealthy ? health : null;
                this.lastCheckTime  = isHealthy ? Date.now() : null;
                this.previousStatus = health.status;

                return health;
            }).finally(() => {
                this.healthCheckPromise = null;
            });

            return await finalize(await this.healthCheckPromise);
        } catch (error) {
            if (this.onHealthCheckError) return overlay(this.onHealthCheckError(error));
            throw error;
        }
    }

    /**
     * @summary Gatekeeper ensuring the service is healthy before allowing an operation to proceed.
     * Fails closed whenever `health?.status` is not listed in `ensureHealthyAcceptStatuses`.
     * @param {Object}  [options]
     * @param {Boolean} [options.needsEmbedding=true] `false` for an operation that works without the embedding model.
     * @throws {Error} When `health?.status` is not accepted by `ensureHealthyAcceptStatuses`.
     * @returns {Promise<void>}
     */
    async ensureHealthy({needsEmbedding = true} = {}) {
        const health = await this.healthcheck({...this.ensureHealthyOptions, needsEmbedding});

        if (!this.ensureHealthyAcceptStatuses.includes(health?.status)) {
            const details   = this.getHealthErrorDetails ? this.getHealthErrorDetails(health) : (health?.details || []),
                  statusMsg = health?.status === 'degraded' ? 'not fully operational' : 'not available';

            throw new Error(`${this.serviceLabel} is ${statusMsg}:\n  - ${details.join('\n  - ')}`);
        }
    }

    /**
     * @summary Clears health, runtime-freshness, and optional revision-skew caches so the next
     * check performs a fresh probe.
     * @returns {void}
     */
    clearCache() {
        this.cachedHealth  = null;
        this.lastCheckTime = null;
        this.runtimeFreshnessTracker?.clearCache();
        this.runtimeRevisionSkewTracker?.clearCache();
        this.logCacheEvent('[HealthService] Cache cleared, next health check will be fresh');
    }

    /**
     * @summary Resolves the live runtime freshness diagnostic for this MCP process.
     * @returns {Promise<Object|null>} Runtime freshness diagnostic payload.
     */
    async resolveRuntimeFreshness() {
        return this.runtimeFreshnessTracker?.resolve({reader: this.runtimeFreshnessReader, cacheDuration: this.runtimeFreshnessCacheDuration}) ?? null;
    }

    /**
     * @summary Resolves the running Brain revision's commit distance behind `dev`.
     *
     * Delegates to the single-flight TTL holder when `cacheRuntimeRevisionSkew` is enabled, or
     * calls uncached `readRuntimeRevisionSkew()` directly otherwise. Never throws and never
     * alters health `status`.
     *
     * @returns {Promise<{revision: (String|null), behindBy: (Number|null), comparedTo: String, checkedAt: String, reason: (String|null)}>}
     */
    async resolveRuntimeRevisionSkew() {
        const options = this.runtimeRevisionSkewOptions || {};

        return this.runtimeRevisionSkewTracker ? this.runtimeRevisionSkewTracker.resolve(options) : readRuntimeRevisionSkew(options);
    }
}

export default Neo.setupClass(BaseHealthService);
