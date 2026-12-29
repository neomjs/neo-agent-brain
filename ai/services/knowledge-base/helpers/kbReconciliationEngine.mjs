import {isConceptProjectionRow} from './conceptKbProjection.mjs';

/**
 * @summary Pure config-invalidation reconciliation engine for the Phase 4B KB reconciliation daemon.
 *
 * The cloud KB reconciliation daemon (`KbReconciliationService`)
 * periodically diffs each tenant's persisted Chroma chunks against the tenant's *current*
 * `KnowledgeBaseTenantConfig` version and (opt-in) tombstones the chunks left stale by a
 * config change. This module is the **pure core** of that daemon — no I/O, no clock, no
 * service references — so the staleness classification and the version-gap partition are
 * trivially unit-testable in isolation.
 *
 * **The V1 reconciliation signal.** Every chunk is stamped at ingest with the active
 * `tenantConfigVersion` (`VectorService.resolveTenantStamp`). When a tenant mutates
 * its `KnowledgeBaseTenantConfig`, `getTenantConfig().version` increments — and every chunk
 * ingested under the prior config is now *config-stale*: it may carry paths or a parse
 * structure only the superseded config produced. A chunk whose `metadata.tenantConfigVersion`
 * is below the tenant's current version is therefore a **config-invalidation orphan**. The
 * `versionGap` (how many config epochs the chunk has survived unrefreshed) gates the
 * destructive auto-tombstone: a chunk re-pushed within the grace window self-heals — the
 * re-push re-stamps it at the current version — while one that is not becomes actionable.
 *
 * The daemon owns the I/O: it enumerates tenants, reads `getTenantConfig().version`, fetches
 * each tenant's Chroma rows, calls this engine, emits Phase 4A telemetry, and (opt-in) issues
 * the `collection.delete`. This module only *classifies*.
 *
 * **The V1.x manifest signal.** A sibling claimed-state manifest per tenant,
 * `kb-manifest:<tenantId>`. It is deliberately separate from `KnowledgeBaseTenantConfig`
 * because that config node's `version` is the config-staleness signal above; routine push
 * manifests must not bump it. `diffTenantManifest()` classifies rows whose `metadata.sourcePath`
 * no longer appears in the persisted manifest for their `metadata.repoSlug`, but only when
 * the row's `metadata.ingestedAt` is at or before the manifest's `updatedAt` snapshot time.
 * Rows newer than the manifest are outside that manifest's authority and are skipped.
 *
 * @see ai/daemons/kb-reconciliation/KbReconciliationService.mjs — the daemon that consumes this engine.
 * @see ai/services/knowledge-base/KnowledgeBaseIngestionService.mjs — `getTenantConfig`, the version source.
 * @see ai/services/knowledge-base/VectorService.mjs — `resolveTenantStamp`, the `tenantConfigVersion` stamp.
 * @see ai/services/knowledge-base/helpers/kbAlertRuleEngine.mjs — the sibling pure-helper precedent.
 */

/**
 * @summary Default version-gap threshold — a config-stale chunk becomes auto-tombstone-eligible
 * once it is at least this many config versions behind the tenant's current config.
 *
 * `2` gives one full config epoch of grace: a chunk one version behind (`versionGap === 1`)
 * is stale-but-within-grace — the tenant's next routine push re-stamps it current; a chunk
 * two or more versions behind has survived a full epoch unrefreshed and is treated as
 * abandoned. Operator-overridable via `aiConfig.knowledgeBase.reconciliationOrphanVersionGap`.
 * @type {Number}
 */
export const DEFAULT_ORPHAN_VERSION_GAP = 2;

/**
 * @summary Normalizes an operator-supplied orphan version-gap to a safe positive threshold.
 *
 * A non-finite or sub-1 value (a stale `config.mjs`, an operator typo) degrades to
 * {@link DEFAULT_ORPHAN_VERSION_GAP} rather than corrupting the partition. The floor is `1`:
 * `versionGap >= 1` holds for every config-stale chunk, so a threshold of `1` means "no
 * grace — every stale chunk is actionable".
 *
 * @param {*} value Raw config value.
 * @returns {Number} A finite threshold `>= 1`.
 */
export function resolveOrphanVersionGap(value) {
    return Number.isFinite(value) && value >= 1 ? value : DEFAULT_ORPHAN_VERSION_GAP;
}

/**
 * @summary Classifies one tenant's Chroma rows into config-stale orphans.
 *
 * Pure — no I/O, no clock. A row is a **config-stale orphan** when its
 * `metadata.tenantConfigVersion` is a number strictly below `currentVersion` (the tenant's
 * current `getTenantConfig().version`). Each orphan's `versionGap = currentVersion -
 * tenantConfigVersion`; an orphan is **actionable** (auto-tombstone-eligible) when its
 * `versionGap` is at or above the resolved `orphanVersionGap`.
 *
 * Edge cases, both fail-safe (a chunk that cannot be classified is never actioned):
 * - `currentVersion <= 0` — the tenant resolves to the `kb-config.yaml` / default config
 *   tier (no graph node, version `0`). No chunk can be stale; the result is empty.
 * - A row whose `tenantConfigVersion` is missing / non-numeric — a chunk ingested before the
 *   stamp existed. It is **not** flagged: its config epoch is unknowable.
 *
 * @param {Object} params
 * @param {Array<{id: String, metadata: Object}>} params.rows  Tenant Chroma rows (the
 *        `KnowledgeBaseIngestionService.getTenantRows` shape — `{id, metadata}`).
 * @param {Number} params.currentVersion  The tenant's current `getTenantConfig().version`.
 * @param {Number} [params.orphanVersionGap]  Actionable threshold; normalized via
 *        {@link resolveOrphanVersionGap}.
 * @returns {{staleOrphans: Array<{id: String, tenantConfigVersion: Number, versionGap: Number}>, staleCount: Number, actionableIds: Array<String>, actionableCount: Number}}
 */
export function diffTenantChunks({rows, currentVersion, orphanVersionGap} = {}) {
    const staleOrphans  = [];
    const actionableIds = [];

    if (!Array.isArray(rows) || typeof currentVersion !== 'number' || currentVersion <= 0) {
        return {staleOrphans, staleCount: 0, actionableIds, actionableCount: 0};
    }

    const gapThreshold = resolveOrphanVersionGap(orphanVersionGap);

    for (const row of rows) {
        if (isConceptProjectionRow(row?.metadata)) {
            continue;
        }

        const stampedVersion = row?.metadata?.tenantConfigVersion;

        // Fail-safe: a missing / non-numeric stamp is unclassifiable — skip it.
        if (typeof stampedVersion !== 'number' || !(stampedVersion < currentVersion)) {
            continue;
        }

        const versionGap = currentVersion - stampedVersion;

        staleOrphans.push({id: row.id, tenantConfigVersion: stampedVersion, versionGap});

        if (versionGap >= gapThreshold) {
            actionableIds.push(row.id);
        }
    }

    return {
        staleOrphans,
        staleCount     : staleOrphans.length,
        actionableIds,
        actionableCount: actionableIds.length
    };
}

/**
 * @summary Classifies one tenant's Chroma rows into claimed-manifest orphans.
 *
 * Pure — no I/O, no clock. A row is a **manifest orphan** when all of the following are true:
 * the row has a `metadata.repoSlug`, the tenant has a persisted manifest for that repo, the
 * row has a finite numeric `metadata.ingestedAt`, the persisted manifest has a finite numeric
 * `updatedAt`, the row was ingested at or before that manifest snapshot, the row has a string
 * `metadata.sourcePath`, and that path is absent from the persisted `pathsAfterPush` set.
 * Every manifest orphan inside the manifest's authority window is immediately actionable:
 * unlike config staleness, there is no version-gap grace once the tenant's claimed current
 * path set no longer includes the row.
 *
 * Edge cases are fail-safe: malformed manifest maps, repos with no persisted manifest, and
 * rows missing `repoSlug` / `sourcePath` / `ingestedAt` are skipped so the daemon never
 * tombstones without a claimed baseline and freshness boundary.
 *
 * @param {Object} params
 * @param {Array<{id: String, metadata: Object}>} params.rows Tenant Chroma rows.
 * @param {Object<String, {pathsAfterPush: Array<String>, updatedAt: Number}>} params.manifestsByRepo Persisted repo manifests.
 * @returns {{manifestOrphans: Array<{id: String, repoSlug: String, sourcePath: String, ingestedAt: Number, manifestUpdatedAt: Number}>, orphanCount: Number, actionableIds: Array<String>, actionableCount: Number}}
 */
export function diffTenantManifest({rows, manifestsByRepo} = {}) {
    const manifestOrphans = [];
    const actionableIds   = [];

    if (!Array.isArray(rows) || !manifestsByRepo || typeof manifestsByRepo !== 'object' || Array.isArray(manifestsByRepo)) {
        return {manifestOrphans, orphanCount: 0, actionableIds, actionableCount: 0};
    }

    const manifests = new Map();

    for (const [repoSlug, manifest] of Object.entries(manifestsByRepo)) {
        const paths     = manifest?.pathsAfterPush,
              updatedAt = manifest?.updatedAt;

        if (typeof repoSlug !== 'string' || !repoSlug || !Array.isArray(paths) || !Number.isFinite(updatedAt)) {
            continue;
        }

        manifests.set(repoSlug, {
            pathSet: new Set(paths.filter(path => typeof path === 'string' && path.length > 0)),
            updatedAt
        });
    }

    if (manifests.size === 0) {
        return {manifestOrphans, orphanCount: 0, actionableIds, actionableCount: 0};
    }

    for (const row of rows) {
        if (isConceptProjectionRow(row?.metadata)) {
            continue;
        }

        const repoSlug   = row?.metadata?.repoSlug,
              sourcePath = row?.metadata?.sourcePath,
              ingestedAt = row?.metadata?.ingestedAt,
              manifest   = manifests.get(repoSlug);

        if (!manifest || typeof sourcePath !== 'string' || !sourcePath || !Number.isFinite(ingestedAt) ||
            ingestedAt > manifest.updatedAt || manifest.pathSet.has(sourcePath)) {
            continue;
        }

        manifestOrphans.push({id: row.id, repoSlug, sourcePath, ingestedAt, manifestUpdatedAt: manifest.updatedAt});
        actionableIds.push(row.id);
    }

    return {
        manifestOrphans,
        orphanCount    : manifestOrphans.length,
        actionableIds,
        actionableCount: actionableIds.length
    };
}

/**
 * @summary Classifies stale extraction generations for one tenant, in collection order.
 *
 * A completed snapshot may retire a path the current profile no longer yields, up to its own
 * timestamp. Only that proof can classify an unstamped legacy row. A valid prior digest still
 * reports drift outside that window, but cannot authorize removal. A single new chunk may be
 * all that landed before a yield. A path still yielded by a completed profile also needs a
 * current replacement in this same tenant and repository.
 *
 * @param {Object} params
 * @param {Object[]} params.rows Tenant rows from the shared collection.
 * @param {String} params.tenantId Tenant scope.
 * @param {Object} params.declaredByRepo Current extraction identities keyed by repo.
 * @param {Object} params.extractionSnapshotsByRepo Proof-bound snapshots keyed by repo.
 * @returns {{extractionOrphans: Object[], extractionOrphanCount: Number, actionableIds: String[], actionableCount: Number}}
 */
export function diffTenantExtractionIdentity({rows, tenantId, declaredByRepo, extractionSnapshotsByRepo} = {}) {
    const extractionOrphans = [],
          actionableIds     = [];

    if (!Array.isArray(rows) || typeof tenantId !== 'string' || !tenantId || !declaredByRepo) {
        return {extractionOrphans, extractionOrphanCount: 0, actionableIds, actionableCount: 0};
    }

    const candidates   = [],
          digest       = /^[a-f0-9]{64}$/u,
          isKey        = value => typeof value === 'string' && value.length > 0,
          yieldedPaths = new Map(),
          replacements = new Map();

    // Both sides of a replacement need an address. In particular, never coerce a malformed
    // repository slug into a matching object key when reading the declaration or its proof.
    function tenantMetadata(row) {
        const meta = row?.metadata;

        return meta?.tenantId === tenantId && !isConceptProjectionRow(meta) && isKey(row.id) && isKey(meta.repoSlug) && isKey(meta.sourcePath) ? meta : null;
    }

    for (const row of rows) {
        const meta = tenantMetadata(row);

        if (!meta) continue;

        const {repoSlug, sourcePath, ingestedAt} = meta;

        const declared = declaredByRepo[repoSlug]?.extractionIdentity,
              stamp    = Object.hasOwn(meta, 'extractionIdentity') ? meta.extractionIdentity : undefined;

        if (stamp === declared || typeof declared !== 'string' || !digest.test(declared)) continue;
        if (stamp != null && (typeof stamp !== 'string' || !digest.test(stamp))) continue;

        const snapshot = extractionSnapshotsByRepo?.[repoSlug],
              covered  = snapshot?.extractionIdentity === declared && Array.isArray(snapshot.yieldedSourcePaths) &&
                  Number.isFinite(snapshot.updatedAt) && Number.isFinite(ingestedAt) && ingestedAt <= snapshot.updatedAt;

        if (stamp == null && !covered) continue;

        // A clean repository never needs a path index. Rebuild on the next tick, even for the
        // same profile digest: the repository's contents may have changed.
        if (covered && !yieldedPaths.has(repoSlug)) {
            yieldedPaths.set(repoSlug, new Set(snapshot.yieldedSourcePaths));
        }

        const orphan = {
            id                : row.id,
            repoSlug,
            sourcePath,
            extractionIdentity: stamp ?? undefined,
            tier              : covered && !yieldedPaths.get(repoSlug).has(sourcePath) ? 'unyielded' : 'superseded',
            reason            : 'extraction-currency-mismatch'
        };

        extractionOrphans.push(orphan);
        if (!covered) continue;

        // A covered row and a newer, uncovered row can share the same replacement path.
        candidates.push(orphan);
        if (orphan.tier === 'superseded') {
            if (!replacements.has(repoSlug)) replacements.set(repoSlug, new Map());
            replacements.get(repoSlug).set(sourcePath, false);
        }
    }

    // A current row may precede or follow its predecessor. Keep only the paths waiting for one.
    if (replacements.size) {
        for (const row of rows) {
            const meta = tenantMetadata(row);

            if (!meta || !Object.hasOwn(meta, 'extractionIdentity')) continue;

            const waiting = replacements.get(meta.repoSlug);

            if (waiting?.has(meta.sourcePath) && meta.extractionIdentity === declaredByRepo[meta.repoSlug].extractionIdentity) {
                waiting.set(meta.sourcePath, true);
            }
        }
    }

    for (const orphan of candidates) {
        if (orphan.tier === 'unyielded' || replacements.get(orphan.repoSlug).get(orphan.sourcePath)) {
            actionableIds.push(orphan.id);
        }
    }

    return {
        extractionOrphans,
        extractionOrphanCount: extractionOrphans.length,
        actionableIds,
        actionableCount      : actionableIds.length
    };
}

/**
 * @summary Builds the Phase 4A telemetry `detail` payload for one tenant's reconciliation tick.
 *
 * Pure — kept here (not in the daemon) so the telemetry shape is unit-testable. The daemon
 * passes the returned object straight to `KBRecorderService.recordIngestionMetric`'s `detail`.
 *
 * @param {Object}  params
 * @param {{staleCount: Number, manifestOrphanCount: Number, parserOrphanCount: Number, extractionOrphanCount: Number, actionableCount: Number, totalOrphanCount: Number}} params.diff  Combined reconciliation diff.
 * @param {Number}  params.currentVersion   The tenant's current config version.
 * @param {Boolean} params.autoTombstone    Whether the daemon's auto-tombstone path is enabled.
 * @param {Number} [params.tombstonedCount=0] Chunks actually deleted this tick (`0` when auto-tombstone is off).
 * @returns {{staleCount: Number, manifestOrphanCount: Number, parserOrphanCount: Number, extractionOrphanCount: Number, totalOrphanCount: Number, actionableCount: Number, tombstonedCount: Number, currentVersion: Number, autoTombstone: Boolean}}
 */
export function formatReconciliationDetail({diff, currentVersion, autoTombstone, tombstonedCount = 0} = {}) {
    // Keep historical parser counts distinct from the current extraction signal.
    return {
        staleCount           : diff?.staleCount          ?? 0,
        manifestOrphanCount  : diff?.manifestOrphanCount ?? 0,
        parserOrphanCount    : diff?.parserOrphanCount   ?? 0,
        extractionOrphanCount: diff?.extractionOrphanCount ?? 0,
        totalOrphanCount     : diff?.totalOrphanCount    ?? diff?.staleCount ?? 0,
        actionableCount      : diff?.actionableCount     ?? 0,
        tombstonedCount      : Number.isFinite(tombstonedCount) ? tombstonedCount : 0,
        currentVersion       : typeof currentVersion === 'number' ? currentVersion : 0,
        autoTombstone        : autoTombstone === true
    };
}
