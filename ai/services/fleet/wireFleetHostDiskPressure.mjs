import path                        from 'node:path';
import AiConfig                    from '../../config.mjs';
import {reconcileHostDiskPressure} from './hostDiskPressure.mjs';
import {presenceIdentityForAgent}  from './fleetPresenceStateAdapter.mjs';

/**
 * @module ai/services/fleet/wireFleetHostDiskPressure
 * @summary Wires the host disk-pressure probe into the Fleet host pulse loop.
 *
 * Reads thresholds directly from `AiConfig.fleet.hostDiskPressure` at each invocation,
 * enforces `intervalMs` cooldown so healthy pulses incur zero directory scans, persists episode
 * state atomically via the supplied store, and routes per-seat + summary observations through the
 * existing plane `admit_open_work_wake` intake. Never deletes anything and never fails the pulse.
 */

/**
 * @summary Creates a bounded, interval-gated host disk-pressure reconciliation callback for `devFleetServer`.
 * @param {Object} options
 * @param {{listAgents: Function, getAgentsRoot?: Function}} options.registry Fleet registry service.
 * @param {{load: Function, save: Function}} options.store Atomic JSON file store for episode state.
 * @param {Function} options.admitWake `(observation) => Promise<Object>` plane intake (`admit_open_work_wake`).
 * @param {Function} [options.readPresence] `() => Promise<Object|null>` verbose `who_is_online` reader.
 * @param {Function} [options.isEnabled=() => true] Enablement gate (matches `openWorkWakes`).
 * @param {Function} [options.reconcile=reconcileHostDiskPressure] Injectable reconciler seam for specs.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @param {Object} [options.log=console]
 * @returns {Function} Async pulse handler (`() => Promise<Object|null>`).
 */
export function wireFleetHostDiskPressure({
    registry,
    store,
    admitWake,
    readPresence = null,
    isEnabled    = () => true,
    reconcile    = reconcileHostDiskPressure,
    now          = Date.now,
    log          = console
}) {
    let nextCheckAt = 0,
        inFlight    = null;

    return () => {
        if (inFlight) return inFlight;

        const at = now();
        if (at < nextCheckAt || !isEnabled()) return Promise.resolve(null);

        const intervalMs = AiConfig.fleet.hostDiskPressure.intervalMs;
        nextCheckAt = at + (Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 900000);

        inFlight = (async () => {
            try {
                const
                    agentsRoot     = typeof registry.getAgentsRoot === 'function'
                        ? registry.getAgentsRoot()
                        : AiConfig.fleet.agentsRoot,
                    minFreeBytes   = AiConfig.fleet.hostDiskPressure.minFreeBytes,
                    seatFloorBytes = AiConfig.fleet.hostDiskPressure.seatFloorBytes,
                    sharedRoot     = AiConfig.fleet.hostDiskPressure.sharedRoot,
                    agents         = Array.isArray(registry.listAgents?.()) ? registry.listAgents() : [],
                    seats          = agents
                        .filter(agent => agent && typeof agent.id === 'string' && agent.id.trim())
                        .map(agent => ({
                            id      : agent.id.trim(),
                            identity: presenceIdentityForAgent(agent).trim().toLowerCase(),
                            rootPath: path.join(agentsRoot, agent.id.trim())
                        })),
                    presence       = typeof readPresence === 'function'
                        ? await readPresence().catch(() => null) : null,
                    priorState     = store.load(),
                    result         = await reconcile({
                        volumePath: agentsRoot,
                        seats,
                        sharedRoot,
                        minFreeBytes,
                        seatFloorBytes,
                        state     : priorState,
                        presence,
                        now       : at,
                        admitWake,
                        log
                    });

                if (result?.state && ['opened', 'recovered'].includes(result.action)) {
                    store.save(result.state)
                }

                return result
            } catch (error) {
                log.warn(`[fleet:host-disk] probe tick failed: ${error?.message ?? error}`);
                return null
            } finally {
                inFlight = null
            }
        })();

        return inFlight
    }
}

export default wireFleetHostDiskPressure;
