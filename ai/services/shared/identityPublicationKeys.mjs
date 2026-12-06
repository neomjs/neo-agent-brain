import crypto                   from 'node:crypto';
import {stringifyCanonicalJson} from './canonicalJson.mjs';

/**
 * @module ai/services/shared/identityPublicationKeys
 * @summary Domain-separated record keys for admitted family history and Fleet dispatch custody.
 * These functions encode already-admitted identity/provenance; knowing a key grants no authority.
 * Provider/API-base normalization belongs to authentication, not to a later key lookup.
 */

/** @type {String} Common stem of the typed family record-id domains. */
export const FAMILY_RECORD_PREFIX = 'identity-family-';
/**
 * @summary Closed key domains reserved by the publication writer and graph protection guards.
 * The common stem is shared with older ordinary graph slugs.
 * @type {ReadonlyArray<String>}
 */
export const FAMILY_RECORD_KIND_PREFIXES = Object.freeze([
    'membership', 'queue', 'plane-state', 'founding', 'subject-state', 'receipt',
    'episode', 'correction', 'lineage', 'lineage-head', 'intent'
].map(kind => FAMILY_RECORD_PREFIX + kind + '-'));
/** @type {String} Reserved graph label/relation namespace owned by typed family admission. */
export const FAMILY_GRAPH_TYPE_PREFIX = 'IDENTITY_FAMILY_';

/**
 * @summary Requires an explicit non-empty identity component without coercion or normalization.
 * @param {*} value Identity component.
 * @param {String} name Field name for the refusal.
 * @returns {String} Unchanged component.
 */
function identityPart(value, name) {
    if (typeof value !== 'string' || !value || value.trim() !== value) {
        throw new TypeError(name + ' must be an explicit non-empty identity string.');
    }

    return value;
}

/**
 * @summary Selects the stable provider namespace and subject; mutable usernames are never a fallback.
 * @param {Object} subject AuthService-stamped provider facts.
 * @returns {String[]} Provider, API base and stable user ID.
 */
function subjectTuple(subject) {
    return ['authProvider', 'providerBaseUrl', 'providerUserId'].map(field => {
        if (!subject || !Object.hasOwn(subject, field)) {
            throw new TypeError('A publication subject requires its own ' + field + '.');
        }

        return identityPart(subject[field], field);
    });
}

/**
 * @summary Hashes one canonical tuple under a fixed record-kind domain, yielding a path-safe key.
 * @param {String} kind Internal record-kind selector, never supplied by a request.
 * @param {Array} tuple Validated identity components.
 * @returns {String} A fixed prefix and lowercase SHA-256 digest; raw principals never enter paths.
 */
function recordKey(kind, tuple) {
    const prefix = FAMILY_RECORD_PREFIX + kind + '-';
    if (!FAMILY_RECORD_KIND_PREFIXES.includes(prefix)) throw new TypeError('Unknown family record key domain.');

    const digest = crypto.createHash('sha256')
        .update('neo.identity-family.' + kind + '.v1\0', 'utf8')
        .update(stringifyCanonicalJson(tuple), 'utf8')
        .digest('hex');

    return prefix + digest;
}

/**
 * @summary Names one immutable admitted binding incarnation, independent of seat-key or login renames.
 * @param {Object} options
 * @param {String} options.planeId Admitted plane identity.
 * @param {Object} options.subject Stable provider/base/user-id facts.
 * @param {String} options.incarnation Opaque binding incarnation; remove/recreate must mint another.
 * @returns {String} Membership record key.
 */
export function familyMembershipKey({planeId, subject, incarnation} = {}) {
    return recordKey('membership', [
        identityPart(planeId, 'planeId'), subjectTuple(subject), identityPart(incarnation, 'incarnation')
    ]);
}

/**
 * @summary Selects the per-identity serialized queue without tying it to one binding or mutable login.
 * @param {Object} options
 * @param {String} options.planeId Admitted plane identity.
 * @param {Object} options.subject Stable provider/base/user-id facts.
 * @returns {String} Queue key in a domain separate from membership records.
 */
export function familyQueueKey({planeId, subject} = {}) {
    return recordKey('queue', [identityPart(planeId, 'planeId'), subjectTuple(subject)]);
}

/** @summary Names MC's complete-plane baseline and publication revision, separate from Fleet queues. */
export function familyPlaneStateKey({planeId} = {}) {
    return recordKey('plane-state', [identityPart(planeId, 'planeId')]);
}

/** @summary Names the plane's immutable founding source separately from C7 admission counters. */
export function familyFoundingKey({planeId} = {}) {
    return recordKey('founding', [identityPart(planeId, 'planeId')]);
}

/** @summary Names one stable subject's MC revision counters without using its mutable login or seat key. */
export function familySubjectStateKey({planeId, subject} = {}) {
    return recordKey('subject-state', [identityPart(planeId, 'planeId'), subjectTuple(subject)]);
}

/**
 * @summary Names an operation receipt across re-signing and key rotation under the stable issuer.
 * @param {Object} options
 * @param {String} options.planeId Admitted plane identity.
 * @param {String} options.issuer Stable Fleet issuer, not a signing kid.
 * @param {String} options.operationId Durable logical operation identity.
 * @returns {String} Receipt record key; logical digest conflicts are checked by its owner.
 */
export function familyReceiptKey({planeId, issuer, operationId} = {}) {
    return recordKey('receipt', [
        identityPart(planeId, 'planeId'), identityPart(issuer, 'issuer'), identityPart(operationId, 'operationId')
    ]);
}

/** @summary Names one immutable declaration or correction, separately from its operation receipt. */
export function familyAdmissionKey({planeId, issuer, operationId, kind} = {}) {
    if (!['confirm', 'correct'].includes(kind)) throw new TypeError('Expected a family declaration or correction.');
    return recordKey(kind === 'confirm' ? 'episode' : 'correction', [
        identityPart(planeId, 'planeId'), identityPart(issuer, 'issuer'), identityPart(operationId, 'operationId')
    ]);
}

/**
 * @summary Names the plane's single lineage without giving a changed issuer a fresh namespace.
 * @param {Object} options
 * @param {String} options.planeId Independently admitted plane identity.
 * @returns {String} Protected lineage node key.
 */
export function familyLineageKey({planeId} = {}) {
    return recordKey('lineage', [identityPart(planeId, 'planeId')]);
}

/**
 * @summary Names the exact reserved or bound first-generation head before dispatch or after observation.
 * @param {Object} options Validated boot lineage components.
 * @param {String} options.planeId Plane identity.
 * @param {String} options.issuer Stable Fleet issuer.
 * @param {Object} options.reservation Own identity fields for the original attempt, kid and host run.
 * @param {String|null} options.fingerprint Derived public fingerprint; null before generation.
 * @returns {String} Deterministic head; equality is evidence, never generation authority.
 */
export function familyLineageHead({planeId, issuer, reservation, fingerprint} = {}) {
    if (fingerprint !== null && (typeof fingerprint !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(fingerprint))) {
        throw new TypeError('Lineage fingerprint must be explicit null or a derived SHA-256 fingerprint.');
    }
    const reserved = ['attemptId', 'kid', 'originRunId'].map(key => {
        if (!reservation || !Object.hasOwn(reservation, key)) {
            throw new TypeError('A lineage reservation requires its own ' + key + '.');
        }
        return identityPart(reservation[key], key);
    });
    return recordKey('lineage-head', [identityPart(planeId, 'planeId'), identityPart(issuer, 'issuer'),
        ...reserved, fingerprint]);
}

/**
 * @summary Names one explicit operator act's retained retry custody, never its canonical family fact.
 * The target incarnation and logical contents live in this record; changing them must conflict,
 * not select a fresh key. Losing a client token creates another act and cannot imply a retry.
 * @param {Object} options
 * @param {String} options.planeId Admitted plane identity.
 * @param {String} options.principal Server-stamped operator principal.
 * @param {String} options.seatId The act's original seat key.
 * @param {String} options.retryToken The client's retained opaque token for this explicit act.
 * @returns {String} Fleet intent key.
 */
export function familyIntentKey({planeId, principal, seatId, retryToken} = {}) {
    return recordKey('intent', [
        identityPart(planeId, 'planeId'), identityPart(principal, 'principal'),
        identityPart(seatId, 'seatId'), identityPart(retryToken, 'retryToken')
    ]);
}
