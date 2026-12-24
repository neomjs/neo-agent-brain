import {exhaustedUntil, throttleStateFromCapacity, withPoolWindows} from '../../fleet/capacityThrottleState.mjs';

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
 * @summary A single read model supplies verbose pool diagnostics and the sparse terse quota map.
 * @param {Map<String,Object>} capacityByIdentity
 * @param {Number} nowMs
 * @returns {{pools: Object, quotaProjection: Object}}
 */
export function projectCapacityRoster(capacityByIdentity, nowMs) {
    const pools       = capacityPools(capacityByIdentity),
          rateLimited = Object.fromEntries([...capacityByIdentity].flatMap(([identity, capacity]) => {
              const merged = withPoolWindows(capacity, pools[capacity.poolKey]);
              if (throttleStateFromCapacity(merged, nowMs) !== 'rate-limited') return [];
              const until = exhaustedUntil(merged, nowMs);
              return [[identity, until === null ? 'unknown-reset' : new Date(until).toISOString()]]
          }));
    return {pools, quotaProjection: Object.keys(rateLimited).length ? {rateLimited} : {}}
}
