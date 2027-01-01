import fs                  from 'node:fs';
import {assertSeatSegment} from '../deriveAgentRepoPath.mjs';

/**
 * @module ai/services/fleet/acp/legacyDefinitions
 * @summary Single boundary where retired legacy seat harness definitions in `registry.json`
 * normalize onto the protocol-driven `acp` harness and persist back in their migrated form.
 * Keeping the retirement map and normalization/persistence helpers here avoids growing
 * `FleetRegistryService.mjs` and lets sibling legacy-adapter retirements add one row cleanly.
 */

/**
 * @summary Retired legacy harness-type definitions that normalize onto `acp` when read from
 * `registry.json`. Each entry preserves the seat's prior `harness/<legacyHarnessType>` home
 * across restarts until the seat is explicitly reconfigured onto another harness or ACP agent.
 * @type {Readonly<Record<String, Readonly<{harnessType: String, acpAgent: String, legacyHarnessType: String}>>>}
 */
export const LEGACY_HARNESS_MIGRATIONS = Object.freeze({
    'kimi-code'       : Object.freeze({harnessType: 'acp', acpAgent: 'kimi-code', legacyHarnessType: 'kimi-code'}),
    'opencode'        : Object.freeze({harnessType: 'acp', acpAgent: 'opencode',  legacyHarnessType: 'opencode'}),
    'opencode-desktop': Object.freeze({harnessType: 'acp', acpAgent: 'opencode',  legacyHarnessType: 'opencode-desktop'})
});

/**
 * @summary Reports whether `harnessType` is an allowlisted retired legacy harness key that
 * normalizes onto `harnessType: 'acp'`.
 * @param {*} harnessType
 * @returns {Boolean}
 */
export function isLegacyHarnessType(harnessType) {
    return typeof harnessType === 'string' && Object.hasOwn(LEGACY_HARNESS_MIGRATIONS, harnessType)
}

/**
 * @summary Normalizes an agents record table from `registry.json` against a retired-harness
 * migration map, migrating matched entries onto `{harnessType, acpAgent, legacyHarnessType}` while
 * preserving every other field (`id`, `seatHome`, `sessionId`, `metadata`, etc.). Already-migrated
 * and non-legacy rows pass through unchanged.
 * @param {Object} entries    Raw `data.agents` map from `registry.json`.
 * @param {Object} [migrations=LEGACY_HARNESS_MIGRATIONS] Retired-harness migration map.
 * @returns {{agents: Map<String, Object>, migrated: Boolean}}
 */
export function normalizeLegacySeatEntries(entries, migrations = LEGACY_HARNESS_MIGRATIONS) {
    const agents   = new Map();
    let   migrated = false;

    for (const [id, rawDef] of Object.entries(entries || {})) {
        if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
            agents.set(id, rawDef);
            continue
        }

        if (!Object.hasOwn(migrations, rawDef.harnessType)) {
            if (rawDef.harnessType === 'acp' && Object.hasOwn(rawDef, 'legacyHarnessType')) {
                const candidate = typeof rawDef.legacyHarnessType === 'string' ? rawDef.legacyHarnessType.trim() : '';
                const allowed   = candidate && Object.hasOwn(migrations, candidate) ? migrations[candidate] : null;

                if (!allowed || allowed.acpAgent !== rawDef.acpAgent) {
                    const cleaned = {...rawDef};
                    delete cleaned.legacyHarnessType;
                    agents.set(id, cleaned);
                    continue
                }
            }

            agents.set(id, rawDef);
            continue
        }

        const migration         = migrations[rawDef.harnessType];
        let   legacyHarnessType = migration.legacyHarnessType;

        if (typeof rawDef.legacyHarnessType === 'string' && rawDef.legacyHarnessType.trim()) {
            const candidate = rawDef.legacyHarnessType.trim();
            try {
                assertSeatSegment(candidate, 'legacyHarnessType', 'FleetRegistryService.readRegistry');
                legacyHarnessType = candidate
            } catch {}
        }

        migrated = true;
        agents.set(id, {
            ...rawDef,
            harnessType: migration.harnessType,
            acpAgent   : migration.acpAgent,
            legacyHarnessType
        })
    }

    return {agents, migrated}
}

/**
 * @summary Persists migrated legacy seat definitions back to `registry.json` in their normalized
 * form. Reuses an already-held registry mutation lease when present; otherwise acquires a short
 * lease and re-reads under exclusion so concurrent writers are never clobbered. Read-only fixture
 * directories (`EACCES`/`EPERM`/`EROFS`) are ignored gracefully so reads still return normalized rows.
 * @param {Object}              options
 * @param {Object}              options.registry   `FleetRegistryService` instance.
 * @param {Map<String, Object>} options.agents     Normalized seat map from the initial read.
 * @param {Object}              [options.migrations=LEGACY_HARNESS_MIGRATIONS] Retired-harness migration table.
 * @param {Object|null}         [options.lease=null] Active mutation lease, or `null` when called from `ensureLoaded`.
 * @returns {Map<String, Object>}
 */
export function persistMigratedRegistryTable({registry, agents, migrations = LEGACY_HARNESS_MIGRATIONS, lease = null}) {
    const isReadOnlyError = error => ['EACCES', 'EPERM', 'EROFS'].includes(error?.code);

    if (lease) {
        try {
            registry.writeRegistry(agents, lease)
        } catch (error) {
            if (!isReadOnlyError(error)) {
                console.warn(`[FleetRegistryService] Could not persist migrated registry at ${registry.registryPath()}: ${error?.message ?? error}`)
            }
        }
        return agents
    }

    try {
        using writeLease = registry.acquireRegistryLease();
        const raw = JSON.parse(fs.readFileSync(registry.registryPath(), 'utf8'));

        if (raw && typeof raw === 'object' && !Array.isArray(raw) &&
            raw.agents && typeof raw.agents === 'object' && !Array.isArray(raw.agents)) {
            const fresh = normalizeLegacySeatEntries(raw.agents, migrations);
            if (fresh.migrated) {
                registry.writeRegistry(fresh.agents, writeLease)
            }
            return fresh.agents
        }
    } catch (error) {
        if (!isReadOnlyError(error)) {
            console.warn(`[FleetRegistryService] Could not persist migrated registry at ${registry.registryPath()}: ${error?.message ?? error}`)
        }
    }

    return agents
}
