import {observeCapacityThrottle, withPoolWindows} from '../../fleet/capacityThrottleState.mjs';
import {normalizeThrottleState}                   from '../../fleet/fleetThrottleStateAdapter.mjs';

/**
 * @summary Pool readings cross-check their account's measured windows, never a seat's
 * hard rejection. A newer measured window can carry a still-future reset from an older
 * observation of the same pool/kind, but stale windows supply no evidence.
 * @param {Map<String,Object>} capacityByIdentity
 * @returns {Object} Pools by opaque key.
 */
export function capacityPools(capacityByIdentity) {
    const pools = {};

    for (const [identity, capacity] of capacityByIdentity) {
        if (!capacity.poolKey) continue;

        const pool = pools[capacity.poolKey] ??= {members: [], windows: []};

        pool.members.push(identity);

        for (const window of capacity.windows) {
            if (window.stale || window.kind === 'seat-quota') continue;

            const index = pool.windows.findIndex(known => known.kind === window.kind && known.model === window.model);

            if (index === -1) {
                pool.windows.push({...window});
                continue
            }

            const known = pool.windows[index],
                  newer = Date.parse(window.observedAt) > Date.parse(known.observedAt) ? window : known,
                  older = newer === window ? known : window;

            pool.windows[index] = {
                ...newer,
                resetsAt: newer.resetsAt ?? (older.resetsAt && Date.parse(older.resetsAt) > Date.parse(newer.observedAt) ? older.resetsAt : null)
            }
        }
    }

    return pools
}

/**
 * @summary Project one effective reading per seat. The oldest contributing sample bounds freshness
 * across measured rows. Unknown rows contribute neither a timestamp nor a fabricated reset.
 * @param {Map<String,Object>} capacityByIdentity
 * @param {Number} nowMs
 * @returns {{pools: Object, quotaProjection: Object, throttle: Object}}
 */
export function projectCapacityRoster(capacityByIdentity, nowMs) {
    const pools       = capacityPools(capacityByIdentity),
          byIdentity  = new Map(),
          missing     = [],
          rateLimited = {};

    let capturedAt = null;

    for (const [identity, capacity] of capacityByIdentity) {
        const merged  = withPoolWindows(capacity, pools[capacity.poolKey]),
              reading = observeCapacityThrottle(merged, nowMs),
              state   = normalizeThrottleState(reading.state);

        if (state === 'unknown') {
            missing.push(identity);
            continue
        }

        const evidence = reading.windows.map(({kind, model, observedAt, source}) => {
            if (observedAt && (!capturedAt || Date.parse(observedAt) < Date.parse(capturedAt))) {
                capturedAt = observedAt
            }
            return {kind, ...(model ? {model} : {}), observedAt, source: source ?? null}
        });

        byIdentity.set(identity, {state, evidence});
        if (state === 'rate-limited') {
            rateLimited[identity] = reading.until === null ? 'unknown-reset' : new Date(reading.until).toISOString()
        }
    }

    return {
        pools,
        quotaProjection: Object.keys(rateLimited).length ? {rateLimited} : {},
        throttle       : {byIdentity, capturedAt, missing}
    }
}
