import {
    createFleetWireResponse,
    FLEET_WIRE_RESPONSE_STATES
} from '../../../src/fleet/contract/wire.mjs';
import {createFleetRegistryBridge}  from './createFleetRegistryBridge.mjs';
import {
    parseAdmittedBindingQuery,
    validateAdmittedBindingProjection
} from './familyAdmittedBindingContract.mjs';
import {parseManagedRemovalRequest} from './familyLifecycleIntent.mjs';
import {
    parseSeatFamilyDetailQuery,
    seatFamilyDetailUnavailable,
    validateSeatFamilyDetail
} from './familyManualAct.mjs';
import {normalizeExpectedPlaneTarget, normalizeSecureMcpEndpoint} from './mcpWireParsing.mjs';

/**
 * The static transport-failure message handed to the wire bridge, so an unreachable plane is told
 * apart from a plane that answered with a refusal.
 * @type {String}
 */
const UNREACHABLE = 'fleet: the plane did not answer';
/** @summary Maximum wait for a bounded binding read or lifecycle response. */
const FLEET_REQUEST_TIMEOUT_MS = 5000;
/** @summary Short ceiling for upstream `/fleet/probe` so host relaunch/cockpit probes never hang. */
const FLEET_PROBE_TIMEOUT_MS = 2000;
/** @summary Non-secret identity scalar fields forwarded from plane `/fleet/probe`. */
const SAFE_PROBE_IDENTITY_FIELDS = Object.freeze([
    'userId',
    'username',
    'source',
    'authProvider',
    'authSource',
    'providerBaseUrl',
    'providerUserId',
    'providerUsername',
    'providerDisplayName'
]);

/** @summary Extracts only known non-secret plane admission identity fields from `/fleet/probe`. */
function sanitizePlaneProbeIdentity(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

    const identity = {};

    for (const field of SAFE_PROBE_IDENTITY_FIELDS) {
        const value = raw[field];

        if (value !== undefined && value !== null && ['string', 'number', 'boolean'].includes(typeof value)) {
            identity[field] = value
        }
    }

    if (typeof raw.ownerPrincipal === 'string' && raw.ownerPrincipal.trim().length > 0) {
        identity.ownerPrincipal = raw.ownerPrincipal.trim();
        return identity
    }

    const resolution = raw.ownerResolution;

    if (resolution && typeof resolution === 'object' && !Array.isArray(resolution) &&
        typeof resolution.state === 'string' && resolution.state.trim().length > 0) {
        identity.ownerResolution = {
            state : resolution.state.trim(),
            reason: typeof resolution.reason === 'string' ? resolution.reason : ''
        };
        return identity
    }

    return null
}

/** @summary Identifies HTTP auth refusal independently of the response body. */
const isHttpAuthRefusal = status => status === 401 || status === 403;

/** @summary Identifies an auth denial or a negotiated refusal of a selected family verb. */
const isFamilyAdmissionRefusal = (error, meta) => isHttpAuthRefusal(meta.status) ||
    (!meta.failedHttp && error.wireState === FLEET_WIRE_RESPONSE_STATES.refused);

/**
 * @module ai/services/fleet/planeFleetClient
 * @summary The containerized plane's fleet surface, as the host relay reaches it in plane mode: a seat
 * is defined on the plane first, because the plane owns a seat's definition and its operator; the relay
 * only applies what the plane answered.
 *
 * It presents the **fleet-surface credential** (`fleet.planeAdmissionBearer`) and never a plane-minted
 * MC bearer: the credential-class ledger forbids that at `/fleet`, and the boot entry asserts the two are
 * distinct mints unless the plane bearer is the operator's declared forge PAT
 * (`assertFleetPlaneAdmissionBearerClass`). Without a credential, every call refuses with that reason and
 * sends nothing.
 *
 * Zero config reads: the boot entry (`devFleetServer.mjs`) resolves the leaves at its use site and
 * injects them. The envelope is {@link createFleetRegistryBridge}'s versioned wire; this module owns the
 * transport and the mapping of its outcomes only.
 */

/**
 * @summary Create the plane fleet client. Construction validates the endpoint and sends nothing.
 * @param {Object}   options
 * @param {String}   options.baseUrl     The plane base; the client addresses `<baseUrl>/fleet`.
 * @param {String}   options.credential  The fleet-surface credential; empty refuses every call unsent.
 * @param {Function} [options.fetchImpl] Injection seam for tests; defaults to the global `fetch`.
 * @returns {Object} Host client for registration, binding reads, and family lifecycle operations.
 * @throws {TypeError} When `<baseUrl>/fleet` fails the shared secure-endpoint policy.
 */
export function createPlaneFleetClient({baseUrl, credential, fetchImpl = globalThis.fetch}) {
    const endpoint = normalizeSecureMcpEndpoint(`${String(baseUrl ?? '').replace(/\/+$/, '')}/fleet`);

    if (!endpoint) {
        throw new TypeError('createPlaneFleetClient: the plane fleet endpoint must be https, or http on loopback, with no credentials in the URL')
    }

    const sendWire = async (request, meta = null, signal = undefined) => {
        const response = await fetchImpl(endpoint, {
            method : 'POST',
            headers: {Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json'},
            body   : JSON.stringify(request),
            signal
        });
        const httpStatus = typeof response?.status === 'number' ? response.status : null;
        const failedHttp = response?.ok === false || (httpStatus !== null && (httpStatus < 200 || httpStatus >= 300));

        if (meta) {
            meta.status     = httpStatus;
            meta.failedHttp = failedHttp;
        }

        if (failedHttp) {
            let body = null;
            try {
                body = await response.json();
            } catch {
                // Non-JSON auth/HTTP error falls back to closed refusal below.
            }
            const statusError = isHttpAuthRefusal(httpStatus)
                ? 'fleet: unauthorized'
                : httpStatus !== null
                    ? `fleet: HTTP ${httpStatus}`
                    : 'fleet: HTTP error';
            if (httpStatus !== null && httpStatus >= 500) {
                throw new Error(statusError);
            }
            if (body && typeof body === 'object' && body.ok === false &&
                typeof body.state === 'string' && body.state !== FLEET_WIRE_RESPONSE_STATES.ok) {
                return body;
            }
            return createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.refused, {
                error   : typeof body?.error === 'string' && body.error.trim() ? `${statusError} (${body.error.trim()})` : statusError,
                protocol: {capabilities: request.protocol?.capabilities ?? [], version: request.protocol?.versions?.[0] ?? 1}
            });
        }

        return response.json()
    };

    const bridge = createFleetRegistryBridge(request => sendWire(request), {transportFailureMessage: UNREACHABLE});

    /** @summary Bounds a Fleet operation and optionally retains the HTTP result for failure classification. */
    const timedBridge = (meta = null) => {
        const signal = AbortSignal.timeout(FLEET_REQUEST_TIMEOUT_MS);
        return createFleetRegistryBridge(request => sendWire(request, meta, signal), {transportFailureMessage: UNREACHABLE});
    };

    /** @summary Sends a typed act and returns a bounded outcome even when Fleet denies it before dispatch. */
    const manualAct = async (method, params) => {
        const failure = (status, code) => ({
            status, code, kind: method === 'confirmSeatFamily' ? 'confirm' : 'correct',
            seatId: params?.seatId ?? null, operationId: null, digest: null, receipt: null
        });
        if (!credential) return failure('refused', 'fleet-credential-unavailable');

        const meta = {};
        try {
            return await timedBridge(meta)[method](params);
        } catch (error) {
            return isFamilyAdmissionRefusal(error, meta)
                ? failure('refused', 'fleet-credential-refused')
                : failure('unavailable', 'manual-family-publication-unavailable');
        }
    };

    return {
        /**
         * @summary Queries the attached plane's `GET <baseUrl>/fleet/probe` with the armed fleet-surface
         * credential under a short timeout, returning strictly sanitized admission identity (`ownerPrincipal`
         * or `ownerResolution`) and `fleetDataDir` without ever echoing credential material.
         * @param {Object} [options={}]
         * @param {Number} [options.timeoutMs=2000] Positive timeout ceiling in milliseconds.
         * @returns {Promise<{ok: true, identity: Object, fleetDataDir?: String}|{ok: false, reason: String}>}
         */
        async probe({timeoutMs = FLEET_PROBE_TIMEOUT_MS} = {}) {
            if (!credential) return {ok: false, reason: 'fleet-credential-unavailable'};

            const boundMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : FLEET_PROBE_TIMEOUT_MS;

            try {
                const response = await fetchImpl(`${endpoint}/probe`, {
                    method : 'GET',
                    headers: {Authorization: `Bearer ${credential}`},
                    signal : AbortSignal.timeout(boundMs)
                });
                const httpStatus = typeof response?.status === 'number' ? response.status : null;
                const failedHttp = response?.ok === false || (httpStatus !== null && (httpStatus < 200 || httpStatus >= 300));

                if (failedHttp) {
                    return {
                        ok    : false,
                        reason: isHttpAuthRefusal(httpStatus)
                            ? 'fleet: unauthorized'
                            : httpStatus !== null ? `fleet: HTTP ${httpStatus}` : 'fleet: HTTP error'
                    }
                }

                const body     = await response.json();
                const result   = body?.ok === true && body.result && typeof body.result === 'object' ? body.result : null;
                const identity = sanitizePlaneProbeIdentity(result?.identity);

                if (!identity) return {ok: false, reason: 'fleet: malformed probe response'};

                const fleetDataDir = typeof result.fleetDataDir === 'string' && result.fleetDataDir.trim()
                    ? result.fleetDataDir.trim()
                    : null;
                const payload = {
                    ok: true,
                    identity,
                    ...(fleetDataDir ? {fleetDataDir} : {})
                };
                const protectedValues = [...new Set([credential, credential.trim()].filter(Boolean))];
                const serialized      = JSON.stringify(payload);

                if (protectedValues.some(secret => serialized.includes(secret))) {
                    return {ok: false, reason: 'fleet: secret-bearing probe response rejected'}
                }

                return payload
            } catch {
                return {ok: false, reason: UNREACHABLE}
            }
        },

        /**
         * @summary Submits a selected confirmation with independently admitted plane authority.
         * @param {Object} params Closed manual family confirmation.
         * @returns {Promise<Object>}
         */
        confirmSeatFamily: params => manualAct('confirmSeatFamily', params),

        /**
         * @summary Submits a selected correction to the original declaration on the plane.
         * @param {Object} params Closed manual family correction.
         * @returns {Promise<Object>}
         */
        correctSeatFamily: params => manualAct('correctSeatFamily', params),

        /**
         * @summary Define a seat on the plane, which records its operator from its own admission.
         * @param {Object} definition The operator's definition, credential included.
         * @returns {Promise<Object>} `{status: 'defined', definition}` carrying the plane's public answer,
         *     `{status: 'rejected', reason}` in the plane's own words (or because it answered no definition),
         *     or `{status: 'unavailable', reason}`.
         */
        async defineAgent(definition) {
            if (!credential) {
                return {status: 'rejected', reason: 'This plane connection can\'t add agents: reconnect the plane with your own GitHub or GitLab PAT. (No fleet-surface credential is declared: neither fleet.planeAdmissionBearer nor a forge-PAT fleet.planeBearerClass.)'}
            }

            try {
                const answer = await bridge.defineAgent(definition);

                if (answer?.status === 'rejected') {
                    return answer
                }

                return answer && typeof answer === 'object'
                    ? {status: 'defined', definition: answer}
                    : {status: 'rejected', reason: 'the plane answered without a definition'}
            } catch (error) {
                return error.message === UNREACHABLE
                    ? {status: 'unavailable', reason: `the plane did not answer at ${endpoint}`}
                    : {status: 'rejected', reason: error.message}
            }
        },

        /**
         * @summary Submits a typed removal stage through the same authenticated Fleet surface as registration.
         * @param {Object} request Closed phase, target and pending tuple or completed Stop.
         * @returns {Promise<Object>} Exact pending or retired state, or bounded refusal.
         */
        async managedRemoval(request) {
            const parsed = parseManagedRemovalRequest(request);
            if (!parsed || !credential) return {state: 'refused', code: 'removal-publication-unavailable'};
            const {seatId, incarnation, removalId} = parsed.removal;
            try {
                const result        = await timedBridge().fleetManagedRemoval(parsed);
                const target        = normalizeExpectedPlaneTarget(result?.target);
                const matchesTarget = target && (!parsed.target ||
                    (target.planeId === parsed.target.planeId && target.dataRoot === parsed.target.dataRoot));
                if (matchesTarget && result.seatId === seatId && result.incarnation === incarnation && result.removalId === removalId &&
                    (result.state === 'retired' || (parsed.phase === 'prepare' && result.state === 'pending'))) {
                    return {state: result.state, seatId, incarnation, removalId, target};
                }
                if (result?.state === 'refused' && typeof result.code === 'string' && /^removal-[a-z-]{1,48}$/.test(result.code)) {
                    return {state: 'refused', code: result.code};
                }
                return {state: 'refused', code: 'removal-result-invalid'};
            } catch {
                return {state: 'refused', code: 'removal-publication-unavailable'};
            }
        },

        /**
         * @summary Reads the selected family projection from the connected plane's Fleet surface.
         * @param {Object} request Closed exact binding query.
         * @returns {Promise<Readonly<Object>>}
         */
        async readSeatFamilyDetail(request) {
            const query = parseSeatFamilyDetailQuery(request);
            if (!query) return seatFamilyDetailUnavailable({code: 'invalid-family-detail-query'});
            if (!credential) return seatFamilyDetailUnavailable({...query, code: 'fleet-credential-unavailable'});

            const meta = {};
            try {
                return validateSeatFamilyDetail(await timedBridge(meta).fleetSeatFamilyDetail(query), query);
            } catch (error) {
                const code = isFamilyAdmissionRefusal(error, meta) ? 'fleet-credential-refused' : 'family-detail-unavailable';
                return seatFamilyDetailUnavailable({...query, code});
            }
        },

        /**
         * @summary Reads a seat's admitted membership binding and pending transition state through
         * the registered Fleet projection using the fleet-surface credential. Validates the returned
         * target, seatId, incarnation, and providerSubject client-side; wrong credentials, wrong
         * targets, stale incarnations, malformed envelopes, and unreachable planes fail closed.
         * @param {Object} query Closed `{seatId, target, incarnation?, providerSubject?}`.
         * @returns {Promise<Readonly<Object>>}
         */
        async readAdmittedBinding(query) {
            const parsed = parseAdmittedBindingQuery(query);
            if (!parsed.ok) {
                return Object.freeze({binding: null, code: parsed.code, pending: null, seatId: null, status: 'refused', target: null});
            }
            const {seatId, target, incarnation, providerSubject} = parsed.query;

            if (!credential) {
                return Object.freeze({
                    binding: null,
                    code   : 'fleet-credential-unavailable',
                    pending: null,
                    seatId,
                    status : 'refused',
                    target
                });
            }

            const params = {
                seatId,
                target,
                ...(incarnation !== null ? {incarnation} : {}),
                ...(providerSubject !== null ? {providerSubject} : {})
            };

            const meta = {failedHttp: false, status: null};
            try {
                const answer = await timedBridge(meta).fleetAdmittedBinding(params);
                return validateAdmittedBindingProjection(answer, parsed.query);
            } catch (error) {
                if (meta.status !== null && meta.status >= 500) {
                    return Object.freeze({binding: null, code: 'plane-unavailable', pending: null, seatId, status: 'unavailable', target});
                }
                if (error.message === UNREACHABLE) {
                    return Object.freeze({binding: null, code: 'plane-unreachable', pending: null, seatId, status: 'unavailable', target});
                }
                return Object.freeze({
                    binding: null,
                    code   : isHttpAuthRefusal(meta.status) || /unauthorized|forbidden|authentication required|provider identity required|401|403/i.test(error.message)
                        ? 'fleet-credential-refused'
                        : 'binding-projection-refused',
                    pending: null,
                    seatId,
                    status : 'refused',
                    target
                });
            }
        }
    }
}
