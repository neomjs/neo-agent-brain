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
 * @summary Creates an independent, single-flight, interval-gated host disk-pressure controller for `devFleetServer`.
 * Triggered off the open-work pulse without blocking GitHub observations; owns its single-flight lifetime and
 * explicit `stop()` drain/abort for clean shutdown.
 * @param {Object} options
 * @param {{listAgents: Function, getAgentsRoot?: Function}} options.registry Fleet registry service.
 * @param {{load: Function, save: Function}} options.store Atomic JSON file store for episode state.
 * @param {Function} options.admitWake `(observation) => Promise<Object>` plane intake (`admit_open_work_wake`).
 * @param {Function} [options.readPresence] `() => Promise<Object|null>` verbose `who_is_online` reader.
 * @param {Function} [options.isEnabled=() => true] Enablement gate (matches `openWorkWakes`).
 * @param {Function} [options.reconcile=reconcileHostDiskPressure] Injectable reconciler seam for specs.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @param {Object} [options.log=console]
 * @returns {{pulse: Function, stop: Function}} Controller with non-overlapping `pulse()` and draining `stop()`.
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
    let stopped     = false,
        nextCheckAt = 0,
        inFlight    = null,
        activeAbort = null;

    const pulse = () => {
        if (stopped) return inFlight ?? Promise.resolve(null);
        if (inFlight) return inFlight;

        const at = now();
        if (at < nextCheckAt || !isEnabled()) return Promise.resolve(null);

        nextCheckAt = at + AiConfig.fleet.hostDiskPressure.intervalMs;
        activeAbort = new AbortController();
        const {signal} = activeAbort;

        inFlight = (async () => {
            try {
                const
                    agentsRoot = typeof registry.getAgentsRoot === 'function'
                        ? registry.getAgentsRoot()
                        : AiConfig.fleet.agentsRoot,
                    agents     = Array.isArray(registry.listAgents?.()) ? registry.listAgents() : [],
                    seats      = agents
                        .filter(agent => agent && typeof agent.id === 'string' && agent.id.trim())
                        .map(agent => ({
                            id      : agent.id.trim(),
                            identity: presenceIdentityForAgent(agent).trim().toLowerCase(),
                            rootPath: path.join(agentsRoot, agent.id.trim())
                        })),
                    presence   = !signal.aborted && typeof readPresence === 'function'
                        ? await readPresence().catch(() => null) : null,
                    priorState = store.load(),
                    result     = await reconcile({
                        volumePath    : agentsRoot,
                        seats,
                        sharedRoot    : AiConfig.fleet.hostDiskPressure.sharedRoot,
                        minFreeBytes  : AiConfig.fleet.hostDiskPressure.minFreeBytes,
                        seatFloorBytes: AiConfig.fleet.hostDiskPressure.seatFloorBytes,
                        state         : priorState,
                        presence,
                        now           : at,
                        signal,
                        admitWake,
                        log
                    });

                if (result?.state && (result.persistedProgress || ['opened', 'updated', 'recovered'].includes(result.action))) {
                    store.save(result.state)
                }

                return result
            } catch (error) {
                log.warn(`[fleet:host-disk] probe tick failed: ${error?.message ?? error}`);
                return null
            } finally {
                inFlight    = null;
                activeAbort = null
            }
        })();

        return inFlight
    };

    return {
        pulse,
        /** @summary Prevents new scans, aborts an active walk cleanly, and resolves once in-flight work settles. */
        stop() {
            stopped = true;
            activeAbort?.abort();
            return inFlight ?? Promise.resolve(null)
        }
    }
}

export default wireFleetHostDiskPressure;
