// Class-only daemon implementation. Entry-point bootstrap (Neo + core/_export +
// InstanceManager) lives in `ai/daemons/kb-reconciliation/daemon.mjs`, following the
// canonical Orchestrator class+wrapper pattern. `Neo.setupClass(KbReconciliationService)`
// at file bottom uses `globalThis.Neo`, populated by the entry-point bootstrap chain.
import BaseKbPollingDaemon, {ROWS_PAGE_SIZE} from '../shared/BaseKbPollingDaemon.mjs';
import RequestContextService                 from '../../mcp/server/shared/services/RequestContextService.mjs';
import KBRecorderService                     from '../../services/knowledge-base/KBRecorderService.mjs';
import IngestionService                      from '../../services/knowledge-base/IngestionService.mjs';
import logger                                from '../../mcp/server/knowledge-base/logger.mjs';
import {
    diffTenantChunks,
    diffTenantExtractionIdentity,
    diffTenantManifest,
    formatReconciliationDetail,
    resolveOrphanVersionGap
} from '../../services/knowledge-base/helpers/kbReconciliationEngine.mjs';

/**
 * @summary KB reconciliation daemon — config-invalidation drift detection.
 *
 * Provides the config-drift leg of KB operability: when a tenant mutates its
 * `KnowledgeBaseTenantConfig`, `getTenantConfig().version` increments and every chunk
 * ingested under the prior config is now *config-stale* via its `tenantConfigVersion`
 * metadata. This daemon periodically diffs each tenant's persisted Chroma chunks against
 * the tenant's current config version, emits reconciliation telemetry, and — opt-in —
 * tombstones the chunks left stale by a config change.
 *
 * **Shape** — the canonical poll-loop daemon (the `SwarmHeartbeatService` / `KbAlertingService`
 * precedent): a `Neo.core.Base` singleton with `start()` / `stop()` / `scheduleNext()` /
 * `pulse()`. The entry-point wrapper `ai/daemons/kb-reconciliation/daemon.mjs` owns the Neo
 * bootstrap + SIGTERM.
 *
 * **Split** — the *pure* classification (config-stale detection, version-gap partition,
 * telemetry-detail shaping) lives in `kbReconciliationEngine.mjs` and is unit-tested in
 * isolation; this class owns only the I/O: the poll loop, tenant enumeration, the Chroma
 * read, telemetry emission, and the opt-in delete.
 *
 * **Opt-in** — `start()` is a no-op unless `aiConfig.knowledgeBase.reconciliationEnabled` is
 * true, so a default deployment never runs the daemon. The destructive auto-tombstone is a
 * *second* opt-in (`reconciliationAutoTombstone`, default false): with it off, the daemon
 * detects + emits telemetry only and issues no `collection.delete`.
 *
 * **Manifest reconciliation** — ingestion persists claimed path manifests in
 * `kb-manifest:<tenantId>`. This daemon reads those manifests and runs a second pure diff
 * pass so force-push, partial-push, or hook-failure leftovers become manifest orphans.
 * Config-stale and manifest-orphan actionable ids are unioned before the opt-in tombstone
 * call.
 *
 * @class Neo.ai.daemons.KbReconciliationService
 * @extends Neo.ai.daemons.BaseKbPollingDaemon
 * @singleton
 * @see ai/daemons/kb-reconciliation/daemon.mjs — the entry-point wrapper.
 * @see ai/services/knowledge-base/helpers/kbReconciliationEngine.mjs — the pure diff engine.
 * @see ai/daemons/kb-alerting/KbAlertingService.mjs — the sibling poll-loop daemon precedent.
 */
class KbReconciliationService extends BaseKbPollingDaemon {
    static config = {
        /**
         * @member {String} className='Neo.ai.daemons.KbReconciliationService'
         * @protected
         */
        className: 'Neo.ai.daemons.KbReconciliationService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * @member {String} disabledLabel='Reconciliation'
         * @protected
         */
        disabledLabel: 'Reconciliation',
        /**
         * @member {String} enabledConfigKey='reconciliationEnabled'
         * @protected
         */
        enabledConfigKey: 'reconciliationEnabled',
        /**
         * @member {String} intervalConfigKey='reconciliationIntervalMs'
         * @protected
         */
        intervalConfigKey: 'reconciliationIntervalMs',
        /**
         * @member {String} startLabel='KB reconciliation'
         * @protected
         */
        startLabel: 'KB reconciliation'
    }

    /**
     * @summary Executes one reconciliation pulse: enumerate tenants → per-tenant diff →
     * telemetry → opt-in tombstone.
     *
     * Per-tenant work is additionally guarded inside {@link reconcileTenant} so one tenant's
     * failure never aborts the rest.
     *
     * @returns {Promise<void>}
     * @protected
     */
    async runPulse() {
        const kbConfig         = this.getKbConfig(),
              autoTombstone    = kbConfig.reconciliationAutoTombstone === true,
              orphanVersionGap = resolveOrphanVersionGap(kbConfig.reconciliationOrphanVersionGap),
              tenants          = await this.fetchTenants();

        if (tenants.length === 0) {
            return // no tenants have ingestion telemetry yet → nothing to reconcile
        }

        const collection = await this.getCollection();

        for (const tenant of tenants) {
            await this.reconcileTenant({...tenant, collection, orphanVersionGap, autoTombstone})
        }

        logger.debug(`[KbReconciliationService] Pulse complete — ${tenants.length} tenant(s) reconciled (autoTombstone=${autoTombstone})`)
    }

    /**
     * @summary Reconciles one tenant: config-version diff + manifest diff → telemetry → opt-in tombstone.
     *
     * Never throws — a per-tenant failure (a config read, a Chroma error) is logged and the
     * remaining tenants still reconcile. A clean tenant (zero config-stale chunks) emits no
     * telemetry, so a `reconcile` event genuinely means drift was found.
     *
     * @param {Object}  params
     * @param {String}  params.tenantId
     * @param {String}  params.repoSlug          Representative repo slug for the telemetry row.
     * @param {Object}  params.collection        The Chroma `knowledge-base` collection.
     * @param {Number}  params.orphanVersionGap  Resolved actionable version-gap threshold.
     * @param {Boolean} params.autoTombstone     Whether the opt-in delete path is enabled.
     * @returns {Promise<void>}
     * @protected
     */
    async reconcileTenant({tenantId, repoSlug, collection, orphanVersionGap, autoTombstone}) {
        return RequestContextService.runAsDaemon(async () => {
            try {
                const currentVersion  = await this.fetchTenantConfigVersion(tenantId),
                      rows            = await this.fetchTenantRows(collection, tenantId),
                      manifestsByRepo = await this.fetchTenantManifests(tenantId),
                      declaredByRepo  = await this.fetchTenantExtractionIdentities(tenantId),
                      // Only the nested proof-bound snapshot answers what the completed current profile
                      // yielded. `pathsAfterPush` remains physical deletion authority in manifestDiff.
                      extractionSnapshotsByRepo = Object.fromEntries(
                          Object.entries(manifestsByRepo || {})
                              .filter(([, manifest]) => manifest?.extractionSnapshot)
                              .map(([repo, manifest]) => [repo, manifest.extractionSnapshot])
                      ),
                      configDiff     = diffTenantChunks({rows, currentVersion, orphanVersionGap}),
                      manifestDiff   = diffTenantManifest({rows, manifestsByRepo}),
                      extractionDiff = diffTenantExtractionIdentity({
                          rows,
                          tenantId,
                          declaredByRepo,
                          extractionSnapshotsByRepo
                      }),
                      diff = this.combineDiffs({configDiff, manifestDiff, extractionDiff});

                if (diff.totalOrphanCount === 0) {
                    return // clean tenant — emit nothing
                }

                let tombstonedCount = 0;

                if (autoTombstone && diff.actionableCount > 0) {
                    tombstonedCount = await this.tombstoneOrphans(collection, diff.actionableIds)
                }

                this.recordReconcileMetric({tenantId, repoSlug, diff, currentVersion, autoTombstone, tombstonedCount});

                logger.info(`[KbReconciliationService] tenant ${tenantId}: ${diff.staleCount} config-stale chunk(s), ${diff.manifestOrphanCount} manifest-orphan chunk(s), ${diff.extractionOrphanCount} extraction-currency orphan chunk(s), ${diff.actionableCount} actionable, ${tombstonedCount} tombstoned (autoTombstone=${autoTombstone})`)
            } catch (err) {
                logger.error(`[KbReconciliationService] Reconciliation failed for tenant ${tenantId}: ${err.message}`)
            }
        })
    }

    /**
     * @summary Test-stubbable seam — resolves a tenant's current config version.
     * @param {String} tenantId
     * @returns {Promise<Number>} `getTenantConfig().version`, or `0` on the yaml/default tier.
     * @protected
     */
    async fetchTenantConfigVersion(tenantId) {
        const config = await IngestionService.getTenantConfig({tenantId});

        return config?.version ?? 0
    }

    /**
     * @summary Test-stubbable seam — reads the persisted claimed-state manifests for a tenant.
     * @param {String} tenantId
     * @returns {Promise<Object<String, {pathsAfterPush: Array<String>, updatedAt: Number}>>}
     * @protected
     */
    async fetchTenantManifests(tenantId) {
        return IngestionService.getTenantManifests({tenantId})
    }

    /**
     * @summary Test-stubbable seam — current server-derived extraction identity per tenant repo.
     * @param {String} tenantId
     * @returns {Promise<Object<String, {extractionIdentity: String}>>}
     * @protected
     */
    async fetchTenantExtractionIdentities(tenantId) {
        const config         = await IngestionService.getTenantConfig({tenantId}),
              declaredByRepo = {};

        for (const repo of config?.tenantRepos || []) {
            if (
                typeof repo?.repoSlug === 'string'
                && repo.repoSlug
                && typeof repo?.extractionIdentity === 'string'
                && /^[a-f0-9]{64}$/u.test(repo.extractionIdentity)
            ) {
                declaredByRepo[repo.repoSlug] = {
                    extractionIdentity: repo.extractionIdentity
                }
            }
        }

        return declaredByRepo
    }

    /**
     * @summary Combines config-stale and manifest-orphan diff axes into one delete/telemetry contract.
     * @param {Object} params
     * @param {Object} params.configDiff Result from `diffTenantChunks`.
     * @param {Object} params.manifestDiff Result from `diffTenantManifest`.
     * @returns {{staleOrphans: Array, manifestOrphans: Array, staleCount: Number, manifestOrphanCount: Number, totalOrphanCount: Number, actionableIds: Array<String>, actionableCount: Number}}
     * @protected
     */
    combineDiffs({configDiff, manifestDiff, extractionDiff} = {}) {
        const actionableIds = [...new Set([
            ...(configDiff?.actionableIds || []),
            ...(manifestDiff?.actionableIds || []),
            ...(extractionDiff?.actionableIds || [])
        ])];
        // De-duplicated by id on purpose: one row can be an orphan under more than one signal, and
        // `totalOrphanCount` answers "how many rows", never "how many classifications".
        const orphanIds = new Set([
            ...(configDiff?.staleOrphans || []).map(orphan => orphan.id),
            ...(manifestDiff?.manifestOrphans || []).map(orphan => orphan.id),
            ...(extractionDiff?.extractionOrphans || []).map(orphan => orphan.id)
        ].filter(id => typeof id === 'string' && id.length > 0));

        return {
            staleOrphans         : configDiff?.staleOrphans || [],
            manifestOrphans      : manifestDiff?.manifestOrphans || [],
            extractionOrphans    : extractionDiff?.extractionOrphans || [],
            staleCount           : configDiff?.staleCount || 0,
            manifestOrphanCount  : manifestDiff?.orphanCount || 0,
            extractionOrphanCount: extractionDiff?.extractionOrphanCount || 0,
            totalOrphanCount     : orphanIds.size,
            actionableIds,
            actionableCount      : actionableIds.length
        }
    }

    /**
     * @summary Test-stubbable seam — tombstones the actionable orphan ids from Chroma.
     * @param {Object}        collection The Chroma `knowledge-base` collection.
     * @param {Array<String>} ids        Tenant-scoped actionable orphan chunk ids.
     * @returns {Promise<Number>} Count of ids deleted.
     * @protected
     */
    tombstoneOrphans(collection, ids) {
        return this.deleteCollectionIds(collection, ids)
    }

    /**
     * @summary Test-stubbable seam — emits one KB `reconcile` telemetry event.
     *
     * `recordIngestionMetric` is best-effort (it never throws into the caller); the
     * `reconcile` event type + the `chunksDeleted` / `reconcileEvents` rollup fields it
     * feeds are already first-class `KBRecorderService` / `KbAlertRuleEngine` surfaces, so
     * an operator can alert on reconciliation drift with no extra wiring.
     *
     * @param {Object}  params
     * @param {String}  params.tenantId
     * @param {String}  params.repoSlug
     * @param {Object}  params.diff             A combined config/manifest reconciliation diff.
     * @param {Number}  params.currentVersion
     * @param {Boolean} params.autoTombstone
     * @param {Number}  params.tombstonedCount
     * @returns {void}
     * @protected
     */
    recordReconcileMetric({tenantId, repoSlug, diff, currentVersion, autoTombstone, tombstonedCount}) {
        KBRecorderService.recordIngestionMetric?.({
            tenantId,
            repoSlug,
            eventType    : 'reconcile',
            chunksTotal  : diff.totalOrphanCount ?? diff.staleCount,
            chunksDeleted: tombstonedCount,
            detail       : formatReconciliationDetail({diff, currentVersion, autoTombstone, tombstonedCount})
        })
    }
}

export default Neo.setupClass(KbReconciliationService);

export {ROWS_PAGE_SIZE};
