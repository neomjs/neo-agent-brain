import FleetControlBridge from './FleetControlBridge.mjs';
import {
    createFleetWireResponse,
    FLEET_WIRE_METHODS,
    FLEET_WIRE_RESPONSE_STATES,
    selectFleetWireContract
} from '../../../src/fleet/contract/wire.mjs';

/**
 * The verbs that create a seat, and so record its operator.
 * @type {String[]}
 */
export const SEAT_CREATING_METHODS = Object.freeze(['defineAgent']);

/**
 * The verbs that receive the server-stamped admission (`{ownerPrincipal}`) as their second argument:
 * seat creation, manual family acts and Detail authority reads, so caller params never supply
 * provenance or operator authority.
 * @type {String[]}
 */
export const ADMISSION_BEARING_METHODS = Object.freeze([
    'defineAgent', 'confirmSeatFamily', 'correctSeatFamily', 'fleetSeatFamilyDetail',
    'listPermissionRequests', 'answerPermission', 'startSeatLogin', 'setSeatOption',
    'promptSeat', 'cancelSeatTurn',
    'setModelLaneState'
]);

/**
 * @summary Negotiate one transport-delivered Fleet request, then route it through the
 * {@link FleetControlBridge} allowlist. This is the single choke-point shared by the HTTP transport
 * and Electron injection: protocol selection happens before method lookup, unknown methods fail as
 * their own closed state, and bridge execution returns one finite response state.
 *
 * **Never throws to the transport.** Unsupported protocol/capability offers, rejected method names,
 * and thrown operations all return a versioned closed envelope. No legacy unversioned request can
 * masquerade as an operation failure or empty result.
 *
 * @param {Object}  request Versioned `{method, params, protocol}` request.
 * @param {String}  request.method   One of {@link FLEET_WIRE_METHODS}.
 * @param {*}      [request.params]  The single argument forwarded to the operation — a definition
 *                                   object for `defineAgent`, an id string for the lifecycle ops,
 *                                   omitted for `listAgents` / `fleetStatus`.
 * @param {Object} [bridge=FleetControlBridge] The control surface; inject a stub in tests.
 * @param {Object|null} [admission=null] The server's own stamp: `{ownerPrincipal}` from a plane login, or the
 *     local server's custody `{local, viewer, runsHere}`. Only a {@link ADMISSION_BEARING_METHODS} verb receives
 *     it, as its second argument, so operator authority comes from admission.
 * @returns {Promise<Object>} Versioned finite-state response envelope.
 */
export async function dispatchFleetRequest(request = {}, bridge = FleetControlBridge, admission = null) {
    const
        {method, params} = request || {},
        selection        = selectFleetWireContract(request?.protocol);

    if (!selection.ok) {
        return createFleetWireResponse(selection.state, selection)
    }

    if (!FLEET_WIRE_METHODS.includes(method)) {
        return createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.unsupportedMethod, {
            error   : "fleet: method '" + method + "' is not on the control surface",
            protocol: selection.protocol
        })
    }

    try {
        const result = ADMISSION_BEARING_METHODS.includes(method) ? await bridge[method](params, admission) : await bridge[method](params);

        return createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.ok, {
            protocol: selection.protocol,
            result
        })
    } catch (error) {
        // Never expose the raw error across the wire — it can carry a stack trace / internal paths.
        // Log it server-side; return a sanitized, method-scoped failure the pane can act on.
        console.error(`[fleet] dispatch of '${method}' failed:`, error);

        return createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.operationFailed, {
            error   : "fleet: '" + method + "' failed",
            protocol: selection.protocol
        })
    }
}

export {FLEET_WIRE_METHODS};
