import {familyMembershipKey}            from '../shared/identityPublicationKeys.mjs';
import {
    IDENTITY_PUBLICATION_LIMITS,
    isIdentityPublicationFamily,
    isIdentityPublicationIdentifier,
    isIdentityPublicationModel,
    isIdentityPublicationSubject
}                                         from '../shared/identityPublicationOperation.mjs';
import {normalizeExpectedPlaneTarget}     from './mcpWireParsing.mjs';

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

/** @summary Maximum exact family labels returned to the Detail chooser in one observation. */
export const FAMILY_VOCABULARY_LIMIT = 128;

/** @summary Validates a closed cockpit seatId-only Detail query and optional vocabulary opt-in. */
export function parseSeatFamilyDetailHostQuery(params) {
    const includeKnownFamilies = isPlainObject(params) && Object.hasOwn(params, 'includeKnownFamilies');
    const keys                 = includeKnownFamilies ? ['seatId', 'includeKnownFamilies'] : ['seatId'];
    if (!hasExactKeys(params, keys) || (includeKnownFamilies && params.includeKnownFamilies !== true) ||
        !isIdentityPublicationIdentifier(params.seatId)) return null;
    return {seatId: params.seatId, ...(includeKnownFamilies ? {includeKnownFamilies: true} : {})};
}

/** @summary Validates an exact seat observation, an optional plane target and vocabulary opt-in. */
export function parseSeatFamilyDetailQuery(params) {
    const includeKnownFamilies = isPlainObject(params) && Object.hasOwn(params, 'includeKnownFamilies');
    const keys                 = includeKnownFamilies ? ['seatId', 'incarnation', 'target', 'includeKnownFamilies'] : ['seatId', 'incarnation', 'target'];
    if (!hasExactKeys(params, keys) || (includeKnownFamilies && params.includeKnownFamilies !== true) ||
        !isIdentityPublicationIdentifier(params.seatId) || !isIdentityPublicationIdentifier(params.incarnation)) return null;
    const target = params.target === null ? null : normalizeExpectedPlaneTarget(params.target);
    return params.target === null || target ? {
        seatId: params.seatId, incarnation: params.incarnation, target, ...(includeKnownFamilies ? {includeKnownFamilies: true} : {})
    } : null;
}

/** @summary Produces the same closed Detail shape for pending, incomplete and unavailable data. */
export function seatFamilyDetailUnavailable({seatId = null, incarnation = null, target = null, code, state = 'unavailable'}) {
    return freeze({
        seatId, incarnation, target, state, code, selection: null, classification: null,
        affectedSeats    : seatId ? [{seatId, family: null}] : [], affectedSeatCount: seatId ? 1 : 0,
        activeDeclaration: null, declarationHistory: [], declarationCount: 0,
        correctionHistory: [], correctionCount: 0, canConfirm: false
    });
}

/** @summary Validates a family and nullable attested model on a selected declaration or amendment. */
const detailFact = row => isIdentityPublicationIdentifier(row.admissionId) &&
    isIdentityPublicationFamily(row.family) && isIdentityPublicationModel(row.model);

/** @summary Validates the bounded report against the host-controlled request and exact wire shape. */
export function validateSeatFamilyDetail(value, query) {
    const fallback      = () => seatFamilyDetailUnavailable({...query, code: 'invalid-family-detail-result'});
    const keys          = Object.keys(seatFamilyDetailUnavailable({code: null}));
    const hasVocabulary = isPlainObject(value) && Object.hasOwn(value, 'knownFamilies');
    if (hasVocabulary) keys.push('knownFamilies', 'knownFamilyCount');
    if (!hasExactKeys(value, keys) || value.seatId !== query.seatId || value.incarnation !== query.incarnation) return fallback();
    const target = normalizeExpectedPlaneTarget(value.target);
    if (!target) return fallback();
    if (query.target && (query.target.planeId !== target.planeId || query.target.dataRoot !== target.dataRoot)) {
        return seatFamilyDetailUnavailable({...query, code: 'target-mismatch'});
    }
    const {state, code, selection, classification, affectedSeats, affectedSeatCount, activeDeclaration,
        declarationHistory, declarationCount, correctionHistory, correctionCount, canConfirm} = value;

    if (['membership-unknown', 'proposed', 'retirement-pending', 'unavailable'].includes(state)) {
        return !hasVocabulary && selection === null && safeCode(code, null)
            ? seatFamilyDetailUnavailable({...query, target, code, state}) : fallback();
    }

    const amendment   = row => hasExactKeys(row, ['admissionId', 'revision', 'family', 'model']) && detailFact(row) && isNonNegInt(row.revision);
    const declaration = row => hasExactKeys(row, ['admissionId', 'since', 'family', 'model', 'canCorrect', 'correction']) &&
        detailFact(row) && isNonNegInt(row.since) && typeof row.canCorrect === 'boolean' &&
        (row.correction === null || amendment(row.correction));
    const list = (rows, max, total, valid) => Array.isArray(rows) && rows.length <= max &&
        isNonNegInt(total) && rows.length === Math.min(total, max) && rows.every(valid);
    const nullableFamily  = family => family === null || isIdentityPublicationFamily(family);
    const needsVocabulary = query.includeKnownFamilies === true && canConfirm === true;
    if (hasVocabulary !== needsVocabulary || (hasVocabulary &&
        (!list(value.knownFamilies, FAMILY_VOCABULARY_LIMIT, value.knownFamilyCount, isIdentityPublicationFamily) ||
            new Set(value.knownFamilies).size !== value.knownFamilies.length))) return fallback();

    if (code !== null || !['classified', 'unconfirmed-seat', 'ambiguous-seats'].includes(state) || typeof canConfirm !== 'boolean' ||
        !hasExactKeys(selection, ['incarnation', 'admissionRevision', 'membershipRevision']) || selection.incarnation !== query.incarnation ||
        !isNonNegInt(selection.admissionRevision) || !isNonNegInt(selection.membershipRevision) || selection.membershipRevision < 1 ||
        !hasExactKeys(classification, ['state', 'family', 'origin']) ||
        !['classified', 'unconfirmed-seat', 'ambiguous-seats', 'ambiguous-founders'].includes(classification.state) ||
        !['admitted', 'founding'].includes(classification.origin) ||
        (classification.state === 'classified' ? !isIdentityPublicationFamily(classification.family) : classification.family !== null) ||
        !list(affectedSeats, IDENTITY_PUBLICATION_LIMITS.baselineBindings, affectedSeatCount, row => hasExactKeys(row, ['seatId', 'family']) &&
            isIdentityPublicationIdentifier(row.seatId) && nullableFamily(row.family)) || affectedSeats[0]?.seatId !== query.seatId ||
        (activeDeclaration !== null && !declaration(activeDeclaration)) ||
        !list(declarationHistory, 16, declarationCount, declaration) ||
        !list(correctionHistory, 16, correctionCount, row => hasExactKeys(row, ['admissionId', 'targetAdmissionId', 'revision', 'family', 'model']) &&
            detailFact(row) && isNonNegInt(row.revision) && isIdentityPublicationIdentifier(row.targetAdmissionId))) return fallback();

    return freeze(structuredClone(value));
}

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
