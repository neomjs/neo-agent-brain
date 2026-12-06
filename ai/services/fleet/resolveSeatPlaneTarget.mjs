import {supportsTenantMcpTarget}                       from '../../../src/fleet/contract/harnessTypes.mjs';
import {normalizeSecureMcpEndpoint, planeMcpResources} from './mcpWireParsing.mjs';

/**
 * @module ai/services/fleet/resolveSeatPlaneTarget
 * @summary Where a seat's Memory Core and Knowledge Base live, decided at each start. A seat writes its
 * memories where its peers read them, on the plane the Fleet serves, never into a private per-seat store
 * that silently forks the team's memory.
 *
 * - A seat bound to a connected tenant keeps that tenant.
 * - Any other seat on a Fleet that serves a plane (`fleet.planeBase` in plane-attach mode or
 *   `fleet.localPlaneBase` in own mode) reaches that plane's `/mc/mcp` and `/kb/mcp` Streamable HTTP endpoints.
 * - A seat that cannot reach a plane refuses to start rather than fall back to a private per-seat `stdio`
 *   store: a Fleet that serves no plane, a declared plane that is not a secure MCP endpoint, or a harness
 *   with no remote Memory Core.
 */

/**
 * @summary Resolves one seat's MC/KB target from its registry row and the plane the Fleet serves.
 * @param {Object} options
 * @param {Object|null} options.target The row's `mcpTarget`: `null`, or `{kind: 'tenant', tenantId}`.
 * @param {String} options.harnessType
 * @param {String} [options.planeBase] The plane the Fleet serves (`fleet.planeBase` or `fleet.localPlaneBase`),
 *     as its entrypoint resolved it.
 * @returns {Object} `{kind: 'tenant', tenantId}`, `{kind: 'plane', endpoint, resources}`,
 *     or `{kind: 'refused', reason}`.
 */
export function resolveSeatPlaneTarget({target, harnessType, planeBase}) {
    if (target?.kind === 'tenant') {
        return {kind: 'tenant', tenantId: target.tenantId}
    }

    if (!planeBase) {
        return {
            kind  : 'refused',
            reason: 'the Fleet serves no plane — configure fleet.planeBase (NEO_FLEET_PLANE_BASE) or fleet.localPlaneBase (NEO_FLEET_LOCAL_PLANE_BASE), or bind the seat to a connected tenant; private per-seat stdio Memory Core and Knowledge Base fallback is retired'
        }
    }

    const endpoint = normalizeSecureMcpEndpoint(planeBase);

    if (!endpoint) {
        return {kind: 'refused', reason: 'fleet.planeBase is not a secure MCP endpoint, and a private per-seat store is no fallback'}
    }

    if (!supportsTenantMcpTarget(harnessType)) {
        return {kind: 'refused', reason: `${harnessType} cannot reach a remote Memory Core, and on a Fleet that serves a plane a private per-seat store would write memories no peer reads`}
    }

    return {kind: 'plane', endpoint, resources: planeMcpResources(endpoint)}
}

export default resolveSeatPlaneTarget;
