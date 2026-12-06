import {resolveHarnessType}       from '../../../src/fleet/contract/harnessTypes.mjs';
import {presenceIdentityForAgent} from './fleetPresenceStateAdapter.mjs';

/**
 * @module ai/services/fleet/wireFleetHostAxes
 * @summary Host-side Fleet publisher for the `COMPOSED_HOST_AXES` operational channel (`publish_host_axes`).
 *
 * Projects configured `{identity, seatId, harnessType}` rows from `FleetRegistryService` for every managed
 * seat definition (including offline, `dark`, `neverConnected`, `benched`, and heterogeneous multi-seat
 * identities) and publishes on startup, registry `definitionChange`, and each periodic pulse over the
 * existing verified plane client.
 */

/**
 * @summary Builds one `publish_host_axes` payload from managed `FleetRegistryService` definitions.
 * Entries lacking an id, identity, or registered `HARNESS_TYPES` key are skipped so a partial record
 * cannot poison the whole snapshot.
 * @param {Object[]} definitions Managed seat definitions from `FleetRegistryService#listAgents()`.
 * @param {Object}   [options]
 * @param {Function} [options.now] `() → epoch ms`
 * @returns {{publishedAt: String, seats: Array<{identity: String, seatId: String, harnessType: String}>}}
 */
export function hostAxesPublicationOf(definitions, {now = () => Date.now()} = {}) {
    const
        rows  = Array.isArray(definitions) ? definitions : [],
        seen  = new Set(),
        seats = [];

    for (const def of rows) {
        if (!def || typeof def !== 'object') continue;

        const
            seatId      = typeof def.id === 'string' ? def.id.trim() : '',
            harnessType = typeof def.harnessType === 'string' ? def.harnessType.trim() : '';

        if (!seatId || !resolveHarnessType(harnessType)) continue;

        const
            identity = presenceIdentityForAgent(def).trim().toLowerCase(),
            pairKey  = `${identity}\0${seatId}`;

        if (!/^@[\w.-]{1,100}$/.test(identity) || seen.has(pairKey)) continue;

        seen.add(pairKey);
        seats.push({identity, seatId, harnessType})
    }

    seats.sort((a, b) => a.identity.localeCompare(b.identity) || a.seatId.localeCompare(b.seatId));

    const timestamp = now();

    return {
        publishedAt: (timestamp instanceof Date ? timestamp : new Date(timestamp)).toISOString(),
        seats
    }
}

/**
 * @summary Wires startup, `definitionChange`, and periodic-pulse host-axes publication against a registry.
 * Failures are logged once per distinct error and never fail the calling pulse or registry mutation.
 * @param {Object}   options
 * @param {{listAgents: Function, on?: Function, un?: Function}} options.registry
 * @param {Function} options.publish `args → Promise`: plane client's `publish_host_axes` call.
 * @param {Function} [options.now]
 * @param {Object}   [options.log=console]
 * @returns {{publishNow: Function, stop: Function}}
 */
export function wireFleetHostAxes({registry, publish, now = () => Date.now(), log = console}) {
    let lastFailure = null,
        stopped     = false;

    const publishNow = async () => {
        if (stopped) return;

        try {
            const publication = hostAxesPublicationOf(registry.listAgents(), {now});
            await publish(publication);
            lastFailure = null
        } catch (error) {
            const failure = String(error?.message ?? error);

            failure !== lastFailure && log.warn(`[fleet] host-axes seats were not published: ${failure}`);
            lastFailure = failure
        }
    };

    const onDefinitionChange = () => {
        void publishNow()
    };

    registry.on?.('definitionChange', onDefinitionChange);

    return {
        publishNow,
        stop() {
            stopped = true;
            registry.un?.('definitionChange', onDefinitionChange)
        }
    }
}

export default wireFleetHostAxes;
