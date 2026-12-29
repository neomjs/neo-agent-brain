/**
 * @module ai/services/shared/serviceNonHeapMb
 * @summary Measured non-heap memory footprint (V8 overhead, native allocations, and in-cgroup probe peak)
 * for each API server, shared between Compose headroom verification and V8 heap ceiling knob invariants.
 *
 * Pure and Neo-free so host-side deployment materializers, registry validators, and Compose specs
 * consult one authoritative measurement table without duplicating magic numbers.
 */

/**
 * What each API server's cgroup holds beyond its declared V8 old-space heap, in MiB, measured on the
 * local plane on 2026-09-24 at the Compose limits declared in `deploy/cloud/docker-compose.yml`:
 * - `v8`: V8's `heap_size_limit` minus the declared old-space ceiling (grows with the container limit;
 *   768 reports 816 under 1g, 864 under 1.5g or 2g).
 * - `native`: RSS minus the V8 heap total (`fleet-server` has no heap observation, so its whole RSS stands in).
 * - `probe`: peak RSS of the container healthcheck's own `node` process, which runs in the same cgroup.
 *
 * These are samples, not bounds: a server whose native footprint grows needs a new measurement here.
 * The orchestrator is absent because its supervised children share its cgroup, so this sum does not bound it.
 * @type {Object<String, {v8: Number, native: Number, probe: Number}>}
 */
export const SERVICE_NON_HEAP_MB = Object.freeze({
    'kb-server'   : Object.freeze({v8: 96, native:  99, probe: 121}),
    'mc-server'   : Object.freeze({v8: 96, native: 256, probe: 121}),
    'fleet-server': Object.freeze({v8: 48, native:  95, probe:  73})
});

/**
 * @summary Returns the total measured non-heap footprint (`v8 + native + probe`) in MiB for a declared
 * API server, or `null` when the service key is unknown.
 * @param {String} serviceKey Compose service key (e.g. `'kb-server'`, `'mc-server'`, `'fleet-server'`).
 * @returns {Number|null}
 */
export function totalServiceNonHeapMb(serviceKey) {
    if (typeof serviceKey !== 'string' || !Object.hasOwn(SERVICE_NON_HEAP_MB, serviceKey)) {
        return null
    }

    const {v8, native, probe} = SERVICE_NON_HEAP_MB[serviceKey];

    return v8 + native + probe
}
