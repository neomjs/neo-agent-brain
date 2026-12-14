import {familyMembershipKey}        from '../shared/identityPublicationKeys.mjs';
import {
    isIdentityPublicationIdentifier,
    isIdentityPublicationSubject
}                                     from '../shared/identityPublicationOperation.mjs';
import {
    FAMILY_VOCABULARY_LIMIT,
    parseSeatFamilyDetailQuery,
    seatFamilyDetailUnavailable,
    validateSeatFamilyDetail
}                                     from './familyManualAct.mjs';
import {normalizeExpectedPlaneTarget} from './mcpWireParsing.mjs';

export {
    FAMILY_VOCABULARY_LIMIT,
    parseSeatFamilyDetailQuery,
    seatFamilyDetailUnavailable,
    validateSeatFamilyDetail
};

/**
 * @module ai/services/fleet/familyAdmittedBindingContract
 * @summary Pure, dependency-light wire contract for Fleet's authenticated host-facing admitted
 * binding projection (`fleetAdmittedBinding`). Kept strictly independent of Fleet's server-side
 * publisher runtime, journal custody, and registry modules so host clients (`planeFleetClient.mjs`)
 * validate queries and projections without importing server-only orchestration.
 */

const
    REFUSAL_REASONS = Object.freeze({
        'admitted-binding-changed'    : 'The seat binding changed during this Start. Review the current seat before starting it again.',
        'admitted-binding-missing'    : 'The seat has no proven registration on this Fleet plane. Check its plane registration and credential binding.',
        'admitted-binding-pending'    : 'The seat has a pending identity publication. Wait for Fleet to publish the binding, then retry.',
        'admitted-binding-refused'    : 'The Fleet plane did not admit this exact seat binding. Check the seat registration and identity publication.',
        'admitted-binding-unavailable': 'The Fleet plane could not verify the seat binding. Retry when Fleet identity publication is available.'
    }),
    QUERY_KEYS      = new Set(['incarnation', 'providerSubject', 'seatId', 'target']),
    PROJECTION_KEYS = Object.freeze(['binding', 'code', 'pending', 'seatId', 'status', 'target']),
    BINDING_KEYS    = Object.freeze([
        'admissionRevision',
        'admittedMembershipRevision',
        'bindingId',
        'incarnation',
        'planeRevision',
        'providerSubject',
        'seatId'
    ]),
    PENDING_KEYS        = Object.freeze(['incarnation', 'kind', 'operationId', 'operationKind', 'phase', 'removalId', 'seatId']),
    PROJECTION_STATUSES = new Set(['admitted', 'pending', 'refused', 'unavailable']),
    PENDING_KINDS       = new Set(['baseline', 'replacement', 'retirement']),
    SAFE_CODE_RE        = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** @summary Creates a bounded Start refusal for an exact-binding check. */
export function admittedBindingError(status) {
    const code = 'admitted-binding-' + status;
    return Object.assign(new Error(code), {code});
}

/** @summary Returns only a static, user-facing refusal reason for a recognized code. */
export function admittedBindingRefusalReason(code) {
    return Object.hasOwn(REFUSAL_REASONS, code) ? REFUSAL_REASONS[code] : null;
}

/** @summary Checks for a plain JSON-compatible object with no custom prototype chain. */
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** @summary Checks that a plain object owns exactly the named keys. */
const hasExactKeys = (value, keys) => isPlainObject(value) &&
    Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));

/** @summary Checks for a safe non-negative integer without `-0`. */
const isNonNegInt = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);

/** @summary Checks the durable pair of monotonic revisions from a confirmed binding. */
export function isAdmittedBindingFloor(value) {
    return hasExactKeys(value, ['membership', 'plane']) && isNonNegInt(value.membership) && value.membership > 0 &&
        isNonNegInt(value.plane) && value.plane >= value.membership;
}

/** @summary Rejects an admitted projection that moved behind either established revision. */
export function admittedBindingStatus({status, floor}, minimum = null) {
    return status === 'admitted' && minimum && (floor.membership < minimum.membership || floor.plane < minimum.plane)
        ? 'refused' : status;
}

/** @summary Clamps diagnostic codes to safe bounded tokens. */
export function safeCode(value, fallback) {
    return typeof value === 'string' && SAFE_CODE_RE.test(value) ? value : fallback;
}

/** @summary Recursively freezes a detached response object. */
export function freeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
}

/** @summary Checks strict equality between two normalized provider subjects. */
export function sameSubject(left, right) {
    return Boolean(left && right) &&
        left.authProvider === right.authProvider &&
        left.providerBaseUrl === right.providerBaseUrl &&
        left.providerUserId === right.providerUserId;
}

/** @summary Builds a closed, secret-free admitted-binding projection payload. */
export function boundedProjection({status, code = null, seatId = null, target = null, binding = null, pending = null}) {
    return freeze({
        binding,
        code,
        pending,
        seatId,
        status,
        target: target ? {planeId: target.planeId, dataRoot: target.dataRoot} : null
    });
}

/**
 * @summary Validates and normalizes the closed host binding query parameters.
 * @param {*} params Candidate `{seatId, target, incarnation?, providerSubject?}`.
 * @returns {{ok: true, query: Object}|{ok: false, code: String}}
 */
export function parseAdmittedBindingQuery(params) {
    if (!isPlainObject(params)) {
        return {ok: false, code: 'invalid-binding-query'};
    }
    const keys = Object.keys(params);
    if (keys.some(key => !QUERY_KEYS.has(key))) {
        return {ok: false, code: 'invalid-binding-query'};
    }
    if (!isIdentityPublicationIdentifier(params.seatId)) {
        return {ok: false, code: 'invalid-seat-id'};
    }
    const target = normalizeExpectedPlaneTarget(params.target);
    if (!target) {
        return {ok: false, code: 'invalid-target'};
    }
    let incarnation = null;
    if (params.incarnation !== undefined && params.incarnation !== null) {
        if (!isIdentityPublicationIdentifier(params.incarnation)) {
            return {ok: false, code: 'invalid-incarnation'};
        }
        incarnation = params.incarnation;
    }
    let providerSubject = null;
    if (params.providerSubject !== undefined && params.providerSubject !== null) {
        if (!isIdentityPublicationSubject(params.providerSubject)) {
            return {ok: false, code: 'invalid-provider-subject'};
        }
        providerSubject = {
            authProvider   : params.providerSubject.authProvider,
            providerBaseUrl: params.providerSubject.providerBaseUrl,
            providerUserId : params.providerSubject.providerUserId
        };
    }
    return {
        ok   : true,
        query: {incarnation, providerSubject, seatId: params.seatId, target}
    };
}

/**
 * @summary Detaches the complete expected identity of one managed seat binding for durable launch custody.
 * A general projection query may omit identity fields. A launch reference must name the exact incarnation and subject.
 * @param {*} value Closed `{seatId, target, incarnation, providerSubject}` reference.
 * @returns {Readonly<Object>|null} A complete reference, or null if incomplete or invalid.
 */
export function normalizeAdmittedBindingReference(value) {
    const parsed = parseAdmittedBindingQuery(value);
    return parsed.ok && parsed.query.incarnation && parsed.query.providerSubject ? freeze(parsed.query) : null;
}

/**
 * @summary Validates a Fleet admitted-binding projection on the host client boundary against the
 * caller's independently held target, seatId, and optional incarnation/providerSubject. Rejects
 * malformed, forged, target-mismatched, or incarnation-mismatched answers fail-closed.
 * @param {*} value Wire response payload from `fleetAdmittedBinding`.
 * @param {Object} expected Independently held `{seatId, target, incarnation?, providerSubject?}`.
 * @returns {Readonly<Object>} Validated frozen projection or fail-closed refusal/unavailability.
 */
export function validateAdmittedBindingProjection(value, expected = {}) {
    const parsedExpected = parseAdmittedBindingQuery(expected);
    if (!parsedExpected.ok) {
        return boundedProjection({status: 'refused', code: parsedExpected.code});
    }
    const {seatId, target, incarnation, providerSubject} = parsedExpected.query;

    if (!hasExactKeys(value, PROJECTION_KEYS) || !PROJECTION_STATUSES.has(value.status)) {
        return boundedProjection({status: 'refused', code: 'malformed-binding-projection', seatId, target});
    }
    const responseTarget = normalizeExpectedPlaneTarget(value.target);
    if (!responseTarget || responseTarget.planeId !== target.planeId || responseTarget.dataRoot !== target.dataRoot) {
        return boundedProjection({status: 'refused', code: 'target-mismatch', seatId, target});
    }
    if (value.seatId !== seatId) {
        return boundedProjection({status: 'refused', code: 'seat-mismatch', seatId, target});
    }
    if (value.code !== null && (typeof value.code !== 'string' || !SAFE_CODE_RE.test(value.code))) {
        return boundedProjection({status: 'refused', code: 'malformed-binding-projection', seatId, target});
    }

    let validatedPending = null;
    if (value.pending !== null) {
        if (!hasExactKeys(value.pending, PENDING_KEYS) || !PENDING_KINDS.has(value.pending.kind)) {
            return boundedProjection({status: 'refused', code: 'malformed-binding-projection', seatId, target});
        }
        if (typeof value.pending.operationKind !== 'string' || !SAFE_CODE_RE.test(value.pending.operationKind) ||
            typeof value.pending.phase !== 'string' || !SAFE_CODE_RE.test(value.pending.phase)) {
            return boundedProjection({status: 'refused', code: 'malformed-binding-projection', seatId, target});
        }
        if ((value.pending.operationId !== null && !isIdentityPublicationIdentifier(value.pending.operationId)) ||
            (value.pending.removalId !== null && !isIdentityPublicationIdentifier(value.pending.removalId)) ||
            (value.pending.incarnation !== null && !isIdentityPublicationIdentifier(value.pending.incarnation)) ||
            (value.pending.seatId !== null && !isIdentityPublicationIdentifier(value.pending.seatId))) {
            return boundedProjection({status: 'refused', code: 'malformed-binding-projection', seatId, target});
        }
        validatedPending = {...value.pending};
    }

    let validatedBinding = null;
    if (value.binding !== null) {
        const b = value.binding;
        if (!hasExactKeys(b, BINDING_KEYS) ||
            !isIdentityPublicationIdentifier(b.seatId) ||
            !isIdentityPublicationIdentifier(b.incarnation) ||
            !isIdentityPublicationSubject(b.providerSubject) ||
            !isNonNegInt(b.admittedMembershipRevision) || b.admittedMembershipRevision < 1 ||
            !isNonNegInt(b.planeRevision) || b.planeRevision < 1 ||
            !isNonNegInt(b.admissionRevision) ||
            b.admittedMembershipRevision > b.planeRevision) {
            return boundedProjection({status: 'refused', code: 'malformed-binding-projection', seatId, target});
        }
        const expectedBindingId = familyMembershipKey({
            incarnation: b.incarnation,
            planeId    : target.planeId,
            subject    : b.providerSubject
        });
        if (b.bindingId !== expectedBindingId) {
            return boundedProjection({status: 'refused', code: 'malformed-binding-projection', seatId, target});
        }
        validatedBinding = {
            admissionRevision         : b.admissionRevision,
            admittedMembershipRevision: b.admittedMembershipRevision,
            bindingId                 : b.bindingId,
            incarnation               : b.incarnation,
            planeRevision             : b.planeRevision,
            providerSubject           : {
                authProvider   : b.providerSubject.authProvider,
                providerBaseUrl: b.providerSubject.providerBaseUrl,
                providerUserId : b.providerSubject.providerUserId
            },
            seatId: b.seatId
        };
    }

    if (value.status === 'admitted') {
        if (!validatedBinding || validatedPending !== null || value.code !== null) {
            return boundedProjection({status: 'refused', code: 'malformed-binding-projection', seatId, target});
        }
        if (validatedBinding.seatId !== seatId) {
            return boundedProjection({status: 'refused', code: 'seat-mismatch', seatId, target});
        }
        if (incarnation !== null && validatedBinding.incarnation !== incarnation) {
            return boundedProjection({status: 'refused', code: 'incarnation-mismatch', seatId, target});
        }
        if (providerSubject !== null && !sameSubject(validatedBinding.providerSubject, providerSubject)) {
            return boundedProjection({status: 'refused', code: 'subject-mismatch', seatId, target});
        }
    }

    if (value.status === 'pending' && validatedPending === null) {
        return boundedProjection({status: 'refused', code: 'malformed-binding-projection', seatId, target});
    }

    return boundedProjection({
        binding: validatedBinding,
        code   : value.code,
        pending: validatedPending,
        seatId,
        status : value.status,
        target
    });
}

/**
 * @summary Fail-closed response returned when `fleetAdmittedBinding` is invoked on an unwired
 * bridge. Validates query shape first so malformed queries never read as healthy unavailability.
 * @param {Object} params Wire request params.
 * @returns {Readonly<Object>}
 */
export function unwiredAdmittedBindingResponse(params) {
    const parsed = parseAdmittedBindingQuery(params);
    if (!parsed.ok) {
        return boundedProjection({status: 'refused', code: parsed.code});
    }
    return boundedProjection({
        code  : 'admitted-binding-unwired',
        seatId: parsed.query.seatId,
        status: 'unavailable',
        target: parsed.query.target
    });
}
