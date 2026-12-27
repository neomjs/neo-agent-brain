// Class-only daemon base. Entry-point bootstrap (Neo + core/_export +
// InstanceManager) lives in each `ai/daemons/kb-*/daemon.mjs` wrapper.
// `Neo.setupClass(BaseKbPollingDaemon)` at file bottom uses `globalThis.Neo`,
// populated by the entry-point bootstrap chain.
import {fileURLToPath}     from 'node:url';
import Base                from 'neo.mjs/src/core/Base.mjs';
import aiConfig            from '../../mcp/server/memory-core/config.mjs';
import logger              from '../../mcp/server/knowledge-base/logger.mjs';
import {assertConfigFresh} from '../../scripts/setup/initServerConfigs.mjs';
import KBRecorderService   from '../../services/knowledge-base/KBRecorderService.mjs';

/**
 * @summary Chroma `collection.get` page size for the batched per-tenant rows fetch.
 * @type {Number}
 */
const ROWS_PAGE_SIZE = 2000;

/**
 * @summary Memory-core config directory checked by {@link runKbDaemonEntry}.
 *
 * `kb-*` daemons read config via the memory-core overlay (`aiConfig.knowledgeBase`) and own
 * no overlay of their own.
 * @type {String}
 */
const KB_SERVER_PATH = fileURLToPath(new URL('../../mcp/server/memory-core/', import.meta.url));

/**
 * @summary Shared base class for Knowledge Base poll-loop daemons.
 *
 * Consolidates the poll-loop lifecycle (`start` / `stop` / `scheduleNext` / `pulse`),
 * `aiConfig.knowledgeBase` read seam, tenant rollup enumeration, lazy Chroma collection access,
 * batched per-tenant row pagination, and chunk-id deletion shared by
 * `KbGarbageCollectionService`, `KbReconciliationService`, and `KbAlertingService`.
 *
 * Subclasses declare `singleton: true`, their config-key / log-label descriptors, and implement
 * {@link runPulse}.
 *
 * @class Neo.ai.daemons.BaseKbPollingDaemon
 * @extends Neo.core.Base
 */
class BaseKbPollingDaemon extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.daemons.BaseKbPollingDaemon'
         * @protected
         */
        className: 'Neo.ai.daemons.BaseKbPollingDaemon',
        /**
         * Short label used in the disabled-on-start log line (and fallback for `stop()` when `stopLabel` is `null`).
         * @member {String|null} disabledLabel=null
         * @protected
         */
        disabledLabel: null,
        /**
         * Leaf name on `aiConfig.knowledgeBase` gating whether `start()` activates polling.
         * @member {String|null} enabledConfigKey=null
         * @protected
         */
        enabledConfigKey: null,
        /**
         * Leaf name on `aiConfig.knowledgeBase` supplying the default poll interval in milliseconds.
         * @member {String|null} intervalConfigKey=null
         * @protected
         */
        intervalConfigKey: null,
        /**
         * Whether the poll loop is running.
         * Plain singleton state; no reactive hooks are attached.
         * @member {Boolean} isPolling=false
         * @protected
         */
        isPolling: false,
        /**
         * Active `setTimeout` handle for the next pulse; `null` when not scheduled.
         * Plain singleton state; no reactive hooks are attached.
         * @member {Object|null} pollHandle=null
         * @protected
         */
        pollHandle: null,
        /**
         * Interval between daemon pulses in milliseconds.
         * Populated from the subclass's `aiConfig.knowledgeBase` interval leaf on `start()`.
         * Plain singleton state; no reactive hooks are attached.
         * @member {Number|null} pollIntervalMs=null
         * @protected
         */
        pollIntervalMs: null,
        /**
         * Human-readable daemon activity label used in the start log line.
         * @member {String|null} startLabel=null
         * @protected
         */
        startLabel: null,
        /**
         * Optional label used in the stop log line; falls back to `disabledLabel` when `null`.
         * @member {String|null} stopLabel=null
         * @protected
         */
        stopLabel: null
    }

    /**
     * @summary Returns the short class tag used in log lines (e.g. `'KbAlertingService'`).
     * @returns {String}
     * @protected
     */
    getLogTag() {
        return this.className.split('.').pop()
    }

    /**
     * @summary Optional subclass hook invoked on `start()` after the enable gate passes
     * and before awaiting `KBRecorderService.ready()`.
     * @returns {void}
     * @protected
     */
    onBeforeStart() {}

    /**
     * @summary Starts the daemon poll loop. Idempotent; a no-op while already polling.
     *
     * Exits early (without scheduling) when the subclass's `aiConfig.knowledgeBase` enable flag
     * is false — the daemon process then has nothing keeping the event loop alive and exits.
     *
     * @param {Object} [options]
     * @param {Number} [options.pollIntervalMs] Override the configured poll interval.
     * @returns {Promise<void>}
     */
    async start({pollIntervalMs} = {}) {
        const tag = this.getLogTag();

        if (this.isPolling) {
            logger.debug(`[${tag}] Already polling; start() is a no-op.`);
            return
        }

        if (!this.enabledConfigKey || !this.intervalConfigKey) {
            throw new Error(`[${tag}] Subclass must declare enabledConfigKey and intervalConfigKey`)
        }

        const kbConfig = this.getKbConfig();

        if (!kbConfig[this.enabledConfigKey]) {
            logger.info(`[${tag}] ${this.disabledLabel} disabled (aiConfig.knowledgeBase.${this.enabledConfigKey}=false); not starting.`);
            return
        }

        this.pollIntervalMs = pollIntervalMs ?? kbConfig[this.intervalConfigKey];
        this.onBeforeStart();

        await KBRecorderService.ready();

        this.isPolling = true;
        logger.info(`[${tag}] Starting ${this.startLabel} (interval: ${this.pollIntervalMs}ms)`);

        this.scheduleNext()
    }

    /**
     * @summary Stops the poll loop. Idempotent. Cancels any pending pulse so a clean
     * SIGTERM under launchd/systemd does not leave a timer wedging the event loop.
     * @returns {void}
     */
    stop() {
        if (this.pollHandle) {
            clearTimeout(this.pollHandle);
            this.pollHandle = null
        }
        this.isPolling = false;
        logger.info(`[${this.getLogTag()}] ${this.stopLabel || this.disabledLabel} stopped.`)
    }

    /**
     * @summary Schedules the next pulse. Called after each pulse settles so a single
     * thrown error never breaks the loop.
     * @returns {void}
     * @protected
     */
    scheduleNext() {
        if (!this.isPolling) return;

        this.pollHandle = setTimeout(() => this.pulse().catch(err => {
            logger.error(`[${this.getLogTag()}] Pulse threw uncaught error:`, err);
            this.scheduleNext()
        }), this.pollIntervalMs)
    }

    /**
     * @summary Executes one guarded pulse cycle around {@link runPulse}.
     *
     * Wrapped in try/catch/finally so a failed cycle is logged and `scheduleNext()` still fires —
     * one bad cycle must not stop the daemon.
     *
     * @returns {Promise<void>}
     * @protected
     */
    async pulse() {
        try {
            await this.runPulse()
        } catch (err) {
            // A single-cycle failure must not stop the daemon — log and let `finally`
            // reschedule. Catching here also keeps `pulse()` from rejecting, so the loop
            // never double-schedules (the `finally` + `scheduleNext`'s own `.catch`).
            logger.error(`[${this.getLogTag()}] Pulse failed:`, err)
        } finally {
            this.scheduleNext()
        }
    }

    /**
     * @summary Subclass hook performing one pulse's domain work inside {@link pulse}.
     * @returns {Promise<void>}
     * @protected
     */
    async runPulse() {}

    /**
     * @summary Test-stubbable seam over `aiConfig.knowledgeBase`.
     *
     * Reads the resolved AiConfig Provider subtree directly; missing subtree shape must fail
     * loud instead of being converted into a disabled polling daemon.
     *
     * @returns {Object}
     * @protected
     */
    getKbConfig() {
        return aiConfig.knowledgeBase
    }

    /**
     * @summary Test-stubbable seam — enumerates the distinct tenants recorded in ingestion telemetry.
     *
     * The substrate-real tenant list is the distinct `tenantId` set of
     * `KBRecorderService.getTenantIngestionRollup()` (all-time) — every tenant that has ever
     * ingested. Deduped to one entry per tenant; the first-seen `repoSlug` is kept as the
     * representative slug for that tenant's telemetry row.
     *
     * @returns {Promise<Array<{tenantId: String, repoSlug: String}>>}
     * @protected
     */
    async fetchTenants() {
        const rollup = KBRecorderService.getTenantIngestionRollup() || [],
              seen   = new Map();

        for (const row of rollup) {
            if (row?.tenantId && !seen.has(row.tenantId)) {
                seen.set(row.tenantId, row.repoSlug || 'neo')
            }
        }

        return [...seen].map(([tenantId, repoSlug]) => ({tenantId, repoSlug}))
    }

    /**
     * @summary Test-stubbable seam over `ChromaManager.getKnowledgeBaseCollection`.
     *
     * Lazily imports `ChromaManager` on call so subclasses that never touch Chroma (such as
     * `KbAlertingService`) do not add an eager Chroma dependency at module load.
     *
     * @returns {Promise<Object>} The Chroma `knowledge-base` collection.
     * @protected
     */
    async getCollection() {
        const {default: ChromaManager} = await import('../../services/knowledge-base/ChromaManager.mjs');

        return ChromaManager.getKnowledgeBaseCollection()
    }

    /**
     * @summary Test-stubbable seam — fetches all of a tenant's Chroma rows, batched.
     *
     * Mirrors the batched `collection.get({where: {tenantId}})` idiom of
     * `IngestionService.getTenantRows`; kept local rather than calling that `@protected` method
     * so maintenance daemons remain additive to ingestion internals.
     *
     * @param {Object} collection The Chroma `knowledge-base` collection.
     * @param {String} tenantId
     * @returns {Promise<Array<{id: String, metadata: Object}>>}
     * @protected
     */
    async fetchTenantRows(collection, tenantId) {
        const rows   = [];
        let   offset = 0,
              batch;

        do {
            batch = await collection.get({
                include: ['metadatas'],
                limit  : ROWS_PAGE_SIZE,
                offset,
                where  : {tenantId}
            });

            for (let i = 0; i < (batch.ids?.length || 0); i++) {
                rows.push({id: batch.ids[i], metadata: batch.metadatas?.[i] || {}})
            }

            offset += ROWS_PAGE_SIZE
        } while ((batch.ids?.length || 0) === ROWS_PAGE_SIZE);

        return rows
    }

    /**
     * @summary Deletes a non-empty list of chunk ids from a Chroma collection and returns the count.
     * @param {Object}        collection The Chroma `knowledge-base` collection.
     * @param {Array<String>} ids        Tenant-scoped chunk ids to delete.
     * @returns {Promise<Number>} Count of ids deleted.
     * @protected
     */
    async deleteCollectionIds(collection, ids) {
        if (!Array.isArray(ids) || ids.length === 0) {
            return 0
        }

        await collection.delete({ids});

        return ids.length
    }
}

/**
 * @summary Shared entry-point lifecycle harness for `kb-*` polling daemon wrappers.
 *
 * Registers `SIGTERM` / `SIGINT` clean-shutdown handlers, runs the stale-overlay boot guard
 * against the memory-core overlay using the entrypoint's `AiConfig.validateRequiredEnv` findings,
 * and starts `service`. Called only behind `isEntryModule(import.meta.url)` so importing a daemon
 * wrapper stays side-effect-free.
 *
 * @param {Object}   options
 * @param {Object}   options.service     Singleton daemon exposing `start()` and `stop()`.
 * @param {String}   options.serviceName Diagnostic log prefix name.
 * @param {Object[]} options.findings    Required-env findings from `AiConfig.validateRequiredEnv`.
 * @returns {Promise<void>}
 */
export function runKbDaemonEntry({service, serviceName, findings}) {
    const cleanShutdown = signal => {
        logger.info(`[${serviceName}] Received ${signal}; stopping.`);
        service.stop();
        process.exit(0)
    };

    process.on('SIGTERM', () => cleanShutdown('SIGTERM'));
    process.on('SIGINT',  () => cleanShutdown('SIGINT'));

    return assertConfigFresh({requiredFindings: findings, serverPath: KB_SERVER_PATH})
        .then(() => service.start())
        .catch(err => {
            logger.error(`[${serviceName}] Daemon start failed:`, err);
            process.exit(1)
        })
}

export default Neo.setupClass(BaseKbPollingDaemon);

export {ROWS_PAGE_SIZE};
