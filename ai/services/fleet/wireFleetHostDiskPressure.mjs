import path                                              from 'node:path';
import AiConfig                                          from '../../config.mjs';
import {reconcileHostDiskPressure}                       from './hostDiskPressure.mjs';
import {summarizeKeptReasons, sweepHostThrowawayFolders} from './hostThrowawayCleanup.mjs';
import {presenceIdentityForAgent}                        from './fleetPresenceStateAdapter.mjs';

/**
 * @module ai/services/fleet/wireFleetHostDiskPressure
 * @summary Wires host throwaway-folder cleanup and host disk-pressure probing into the Fleet host pulse loop.
 *
 * Reads thresholds and throwaway toggles directly from `AiConfig.fleet.hostDiskPressure` at each invocation,
 * enforces `intervalMs` cooldown so healthy pulses stay lightweight, runs expiry/pressure throwaway reclamation
 * ahead of per-seat pressure wakes under the same single-flight `AbortController` and `stop()` drain, persists
 * episode state and last-sweep metadata atomically via the supplied store, and routes remaining pressure alerts
 * through `admit_open_work_wake`. Never fails the pulse.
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
 * @param {Function|null} [options.sweepThrowaway=sweepHostThrowawayFolders] Injectable throwaway sweeper seam for specs (`null` disables).
 * @param {Function} [options.reconcile=reconcileHostDiskPressure] Injectable reconciler seam for specs.
 * @param {Function} [options.now=Date.now] Clock seam.
 * @param {Object} [options.log=console]
 * @returns {{pulse: Function, stop: Function}} Controller with non-overlapping `pulse()` and draining `stop()`.
 */
export function wireFleetHostDiskPressure({
    registry,
    store,
    admitWake,
    readPresence   = null,
    isEnabled      = () => true,
    sweepThrowaway = sweepHostThrowawayFolders,
    reconcile      = reconcileHostDiskPressure,
    now            = Date.now,
    log            = console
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
                    priorState = store.load();

                let throwawayResult = null;
                if (!signal.aborted && AiConfig.fleet.hostDiskPressure.throwaway.enabled && typeof sweepThrowaway === 'function') {
                    try {
                        throwawayResult = await sweepThrowaway({
                            volumePath  : agentsRoot,
                            seats,
                            sharedRoot  : AiConfig.fleet.hostDiskPressure.sharedRoot,
                            minFreeBytes: AiConfig.fleet.hostDiskPressure.minFreeBytes,
                            dryRun      : AiConfig.fleet.hostDiskPressure.throwaway.dryRun,
                            minQuietMs  : AiConfig.fleet.hostDiskPressure.throwaway.minQuietMs,
                            now         : at,
                            signal,
                            log
                        })
                    } catch (error) {
                        log.warn(`[fleet:host-throwaway] sweep tick failed: ${error?.message ?? error}`)
                    }
                }

                if (signal.aborted) {
                    return {action: 'aborted', state: priorState ?? {active: false}, throwaway: throwawayResult}
                }

                const
                    presence = typeof readPresence === 'function'
                        ? await readPresence().catch(() => null) : null,
                    result   = await reconcile({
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

                const
                    sweepReceipt = throwawayResult?.summaryLine ? {
                        at                   : throwawayResult.at,
                        mode                 : throwawayResult.mode,
                        freeBeforeBytes      : throwawayResult.freeBeforeBytes,
                        freeAfterBytes       : throwawayResult.freeAfterBytes,
                        reclaimedBytes       : throwawayResult.reclaimedBytes,
                        estimatedRemovedBytes: throwawayResult.estimatedRemovedBytes,
                        removedCount         : throwawayResult.removed?.length ?? 0,
                        keptCount            : throwawayResult.kept?.length ?? 0,
                        keptReasonCounts     : throwawayResult.keptReasonCounts ?? summarizeKeptReasons(throwawayResult.kept ?? []),
                        summaryLine          : throwawayResult.summaryLine
                    } : null,
                    episodeChanged = Boolean(result?.state && (result.persistedProgress || ['opened', 'updated', 'recovered'].includes(result.action)));

                if (episodeChanged || sweepReceipt) {
                    const
                        baseState  = result?.state ?? priorState ?? {active: false},
                        lastSweep  = sweepReceipt ?? priorState?.lastThrowawaySweep;
                    store.save(lastSweep ? {...baseState, lastThrowawaySweep: lastSweep} : baseState)
                }

                return throwawayResult ? {...result, throwaway: throwawayResult} : result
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
