import Base                                                                                from 'neo.mjs/src/core/Base.mjs';
import {createPlaneMailboxClient}                                                          from '../fleet/planeMailboxClient.mjs';
import {normalizeAgentIdentity, normalizeExpectedPlaneTarget, normalizeSecureMcpEndpoint}  from '../fleet/mcpWireParsing.mjs';
import {isSetupRunId}                                                                      from '../fleet/setupRunRecord.mjs';
import {stringifyCanonicalJson}                                                            from './canonicalJson.mjs';
import {familyAdmissionKey, familyLineageHead, familyMembershipKey, familySubjectStateKey} from './identityPublicationKeys.mjs';
import {IDENTITY_PUBLICATION_LIMITS, isIdentityPublicationBinding, isIdentityPublicationIdentifier,
    isIdentityPublicationSubject} from './identityPublicationOperation.mjs';
import {buildFamilyProjection}                 from '../../graph/identityFamilyProjection.mjs';
import {validateFoundingFamilySeed}            from '../../graph/identityFoundingSeed.mjs';
import {TRUST_TIERS}                           from '../../graph/trustTiers.mjs';
import {TRUST_TIER_RANKS, normalizeTrustLogin} from '../../graph/agentIdentityTrust.mjs';

/**
 * @module ai/services/shared/identityPublicationClient
 * @summary A read-only admitted-history client with explicit credential, viewer and remote-target custody.
 * The reused planeMailboxClient is a direct MC wire client, not a call to a Fleet service. It owns
 * session correlation, single-flight recovery, 404-only replay and terminal teardown. This adapter
 * requires both session proofs and validates every complete returned snapshot; it caches no history.
 * The production Server owns this Neo instance and its close barrier; each read obtains a fresh snapshot.
 */

/** @summary Checks a closed plain JSON record after canonical serialization has rejected exotic values. */
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
/** @summary Validates canonical counters without coercion. */
const integer = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
/** @summary Requires a representable nonnegative Date boundary rather than merely a safe counter. */
const time = value => integer(value) && Number.isFinite(new Date(value).getTime());
/** @summary Freezes a detached snapshot, never a transport's shared payload. */
function freeze(value) {
    if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
    return value;
}
/** @summary Returns bounded source states without forwarding arbitrary remote diagnostics. */
const unavailable = code => Object.freeze({state: 'unavailable', code});
/** Source-owned refusal vocabulary; unrecognized remote text never becomes a diagnostic. */
const SOURCE_REFUSALS = new Set(['publication-graph-unavailable', 'publication-transaction-in-progress',
    'publication-not-provisioned', 'publication-trust-unavailable', 'publication-restore-fenced',
    'publication-history-unavailable', 'publication-lineage-unbound', 'membership-unknown',
    'lineage-reservation-conflict', 'lineage-rotation-required', 'lineage-key-conflict', 'lineage-missing',
    'publication-boot-unavailable', 'founding-source-conflict', 'founding-source-unavailable',
    'founding-history-unreconciled', 'founding-input-invalid', 'subject-binding-unavailable']);

/**
 * @summary Validates the protected provider-subject to `AgentIdentity` bindings read beside a family snapshot.
 * Enforces unique identities, unique current subjects and valid distinct `formerBaseUrls` without coercion.
 * @param {*} value Remote `subjectBindings` array.
 * @returns {Object} Detached frozen `subjectBindings` or an explicit invalid result.
 */
export function validateIdentitySubjectBindings(value) {
    try {
        const canonical = stringifyCanonicalJson(value);
        if (!Array.isArray(value)) throw new Error('Malformed subject bindings.');
        const identities = new Set(), subjects = new Set();
        for (const item of value) {
            if (!exact(item, ['identityId', 'subject', 'formerBaseUrls']) ||
                typeof item.identityId !== 'string' || !item.identityId || item.identityId.trim() !== item.identityId ||
                /[\u0000-\u001f\u007f]/u.test(item.identityId) || !exact(item.subject, ['authProvider', 'providerBaseUrl', 'providerUserId']) ||
                !isIdentityPublicationSubject(item.subject) || !Array.isArray(item.formerBaseUrls)) {
                throw new Error('Malformed subject binding entry.');
            }
            const former = new Set();
            for (const url of item.formerBaseUrls) {
                if (typeof url !== 'string' || url === item.subject.providerBaseUrl || former.has(url) ||
                    !isIdentityPublicationSubject({...item.subject, providerBaseUrl: url})) {
                    throw new Error('Malformed formerBaseUrls entry.');
                }
                former.add(url);
            }
            const subjectKey = stringifyCanonicalJson(item.subject);
            if (identities.has(item.identityId) || subjects.has(subjectKey)) {
                throw new Error('Duplicate identity or subject binding.');
            }
            identities.add(item.identityId);
            subjects.add(subjectKey);
        }
        return {valid: true, subjectBindings: freeze(JSON.parse(canonical))};
    } catch {
        return {valid: false, code: 'family-subject-bindings-invalid'};
    }
}

/**
 * @summary Validates one complete founding-and-admitted observation against an independently held target.
 * Authority/completeness comes from the proven source; local validation cannot confer it on a caller's
 * object. The admission revision and the founding digest/revision/provenance bind their distinct sources;
 * physical coherence belongs to the one MC read. No local checksum claims source authority.
 * @param {Object} value Remote snapshot.
 * @param {Object} expectedTarget Independently declared planeId/dataRoot.
 * @returns {Object} Detached frozen snapshot or an explicit invalid result.
 */
export function validateIdentityPublicationSnapshot(value, expectedTarget) {
    try {
        const canonical = stringifyCanonicalJson(value), target = normalizeExpectedPlaneTarget(expectedTarget);
        if (!target || !exact(value, ['version', 'target', 'revision', 'founding', 'foundingRevision', 'foundingProvenance', 'baselineSince', 'counts', 'subjects']) || value.version !== 1 ||
            !exact(value.target, ['planeId', 'dataRoot']) || !integer(value.revision) || value.revision < 1 ||
            !time(value.baselineSince) || !Array.isArray(value.subjects) ||
            !exact(value.counts, ['subjects', 'admittedSubjects', 'memberships', 'declarations', 'corrections']) ||
            !Object.values(value.counts).every(integer)) throw new Error('Malformed snapshot.');
        if (value.target.planeId !== target.planeId || value.target.dataRoot !== target.dataRoot) {
            return {valid: false, code: 'family-snapshot-target-mismatch'};
        }
        const provenance = value.foundingProvenance;
        if (!validateFoundingFamilySeed(value.founding) || value.foundingRevision !== 1 ||
            !exact(provenance, ['sourceRevision', 'installedAt', 'issuer', 'lineageHead']) ||
            typeof provenance.sourceRevision !== 'string' || !provenance.sourceRevision.trim() || !time(provenance.installedAt) ||
            !isIdentityPublicationIdentifier(provenance.issuer) || typeof provenance.lineageHead !== 'string' ||
            !/^identity-family-lineage-head-[a-f0-9]{64}$/.test(provenance.lineageHead)) throw new Error('Malformed founding source.');
        const foundingSubjects = new Set(value.founding.entries.map(entry => familySubjectStateKey({planeId: target.planeId, subject: entry.subject})));
        const subjects         = new Set(), bindings = new Set(), activeSeats = new Set(), admissions = new Set(), revisions = new Set();
        const activeChanges    = new Map();
        let   operationCount   = 1, declarationCount = 0, correctionCount = 0, admittedSubjectCount = 0;
        for (const item of value.subjects) {
            if (!exact(item, ['subject', 'membershipRevision', 'admissionRevision', 'bindings', 'source']) ||
                !exact(item.subject, ['authProvider', 'providerBaseUrl', 'providerUserId']) ||
                !integer(item.membershipRevision) || item.membershipRevision > value.revision ||
                !integer(item.admissionRevision) || item.admissionRevision > value.revision ||
                !Array.isArray(item.bindings) || !exact(item.source, ['baselineSince', 'revision', 'memberships', 'declarations', 'corrections']) ||
                item.source.revision !== value.revision ||
                item.source.baselineSince !== value.baselineSince || !buildFamilyProjection(item.source).valid ||
                item.source.declarations.length + item.source.corrections.length !== item.admissionRevision) throw new Error('Malformed subject.');
            const subjectKey = familySubjectStateKey({planeId: target.planeId, subject: item.subject});
            if (subjects.has(subjectKey)) throw new Error('Repeated subject.');
            subjects.add(subjectKey);
            if (item.membershipRevision === 0) {
                if (!foundingSubjects.has(subjectKey) || item.bindings.length || item.admissionRevision !== 0 ||
                    item.source.memberships.length || item.source.declarations.length || item.source.corrections.length) {
                    throw new Error('Malformed founding-only subject.');
                }
            } else {
                if (!item.bindings.length) throw new Error('Missing admitted bindings.');
                admittedSubjectCount++;
            }
            declarationCount += item.source.declarations.length; correctionCount += item.source.corrections.length;
            const memberIds = new Set(item.source.memberships.map(member => member.bindingId));
            if (memberIds.size !== item.bindings.length) throw new Error('Incomplete bindings.');
            operationCount += item.membershipRevision + item.admissionRevision -
                (item.source.memberships.some(member => member.since === value.baselineSince) ? 1 : 0);
            for (const member of item.source.memberships) {
                activeChanges.set(member.since, (activeChanges.get(member.since) ?? 0) + 1);
                if (member.until !== null) activeChanges.set(member.until, (activeChanges.get(member.until) ?? 0) - 1);
            }
            for (const entry of item.bindings) {
                if (!exact(entry, ['bindingId', 'binding', 'currentSeatId']) || !isIdentityPublicationBinding(entry.binding) ||
                    !isIdentityPublicationIdentifier(entry.currentSeatId) || !memberIds.has(entry.bindingId) || bindings.has(entry.bindingId) ||
                    entry.bindingId !== familyMembershipKey({planeId: target.planeId, ...entry.binding}) ||
                    Object.keys(item.subject).some(key => item.subject[key] !== entry.binding.subject[key])) throw new Error('Foreign binding.');
                bindings.add(entry.bindingId);
                if (item.source.memberships.find(member => member.bindingId === entry.bindingId).until === null) {
                    if (activeSeats.has(entry.currentSeatId)) throw new Error('Repeated active seat.');
                    activeSeats.add(entry.currentSeatId);
                }
            }
            for (const admission of [...item.source.declarations, ...item.source.corrections]) {
                if (admission.revision <= 1 || admissions.has(admission.admissionId) || revisions.has(admission.revision)) {
                    throw new Error('Invalid admission revision.');
                }
                admissions.add(admission.admissionId); revisions.add(admission.revision);
            }
        }
        if ([...foundingSubjects].some(subject => !subjects.has(subject)) || admittedSubjectCount !== value.counts.admittedSubjects ||
            operationCount !== value.revision || subjects.size !== value.counts.subjects || bindings.size !== value.counts.memberships ||
            declarationCount !== value.counts.declarations || correctionCount !== value.counts.corrections) throw new Error('Inconsistent owner counters.');
        let activeCount = 0;
        for (const [, delta] of [...activeChanges].sort(([a], [b]) => a - b)) {
            activeCount += delta;
            if (activeCount < 0 || activeCount > IDENTITY_PUBLICATION_LIMITS.baselineBindings) throw new Error('Invalid active capacity.');
        }
        return {valid: true, snapshot: freeze(JSON.parse(canonical))};
    } catch {
        return {valid: false, code: 'family-snapshot-invalid'};
    }
}

/** @summary Checks the consumed boot lineage, including its exact original-run reservation and derived head. */
function observationLineage(value, planeId) {
    if (!exact(value, ['issuer', 'reservation', 'head', 'fingerprint']) ||
        !exact(value.reservation, ['attemptId', 'kid', 'originRunId']) ||
        !isIdentityPublicationIdentifier(value.issuer) || !isIdentityPublicationIdentifier(value.reservation.kid) ||
        !isSetupRunId(value.reservation.originRunId) || typeof value.reservation.attemptId !== 'string' ||
        !value.reservation.attemptId || value.reservation.attemptId.trim() !== value.reservation.attemptId ||
        /[\u0000-\u001f\u007f]/u.test(value.reservation.attemptId) ||
        typeof value.fingerprint !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value.fingerprint)) return false;
    return value.head === familyLineageHead({planeId, ...value});
}

/** @summary Captures independently held read inputs before any asynchronous session proof. */
function observationRequest(options, target) {
    const detached = JSON.parse(stringifyCanonicalJson(options));
    if (!target || !exact(detached, Object.hasOwn(detached, 'operationId') ? ['operationId', 'expectedLineage'] : ['expectedLineage']) ||
        !observationLineage(detached.expectedLineage, target.planeId) ||
        Object.hasOwn(detached, 'operationId') && !isIdentityPublicationIdentifier(detached.operationId)) throw new Error('Invalid observation request.');
    return detached;
}

/** @summary Validates an original stored receipt without treating it as current membership or retry permission. */
function observationReceipt(receipt, {operationId}, observation) {
    if (operationId === undefined) return exact(receipt, ['state']) && receipt.state === 'not-requested';
    if (receipt?.operationId !== operationId) return false;
    if (receipt.state === 'not-found') return exact(receipt, ['state', 'operationId']);
    if (!exact(receipt, ['state', 'operationId', 'digest', 'result']) || receipt.state !== 'found' ||
        typeof receipt.digest !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.digest)) return false;
    const result = receipt.result, declaration = ['confirm', 'correct'].includes(result?.kind);
    if (!exact(result, ['operationId', 'kind', 'revision', 'admittedAt', 'membershipRevision', 'admissionRevision', 'bindingIds', 'admissionId']) ||
        result.operationId !== operationId || !['baseline', 'bind', 'retire', 'rekey', 'confirm', 'correct'].includes(result.kind) ||
        !integer(result.revision) || result.revision < 1 || result.revision > observation.revision || !time(result.admittedAt) ||
        !Array.isArray(result.bindingIds) || result.bindingIds.length > IDENTITY_PUBLICATION_LIMITS.baselineBindings ||
        result.bindingIds.some(id => typeof id !== 'string' || !/^identity-family-membership-[a-f0-9]{64}$/.test(id)) ||
        new Set(result.bindingIds).size !== result.bindingIds.length) return false;
    if (result.kind === 'baseline' ? result.revision !== 1 || result.membershipRevision !== null || result.admissionRevision !== null :
        result.revision <= 1 || result.bindingIds.length !== 1 || !integer(result.membershipRevision) || result.membershipRevision < 1 ||
        !integer(result.admissionRevision) || result.membershipRevision + result.admissionRevision > result.revision) return false;
    return declaration ? result.admissionRevision > 0 && result.admissionId === familyAdmissionKey({
        planeId: observation.target.planeId, issuer: observation.lineage.issuer, operationId, kind: result.kind}) : result.admissionId === null;
}

/** @summary Confirms that a found receipt refers to bindings and admission history in the same snapshot. */
function receiptMatchesSnapshot(receipt, snapshot) {
    if (receipt.state !== 'found') return true;

    const {admissionId, bindingIds, kind, revision} = receipt.result;
    const admittedBindings                          = new Set(snapshot.subjects.flatMap(({bindings}) => bindings.map(({bindingId}) => bindingId)));

    if (!bindingIds.every(bindingId => admittedBindings.has(bindingId))) return false;
    if (admissionId === null) return true;

    return snapshot.subjects.some(({source}) => {
        const admissions = kind === 'confirm' ? source.declarations : source.corrections;
        const admission  = admissions.find(item => item.admissionId === admissionId && item.revision === revision);

        if (!admission) return false;
        if (kind === 'confirm') return admission.bindingId === bindingIds[0];

        return source.declarations.some(item => item.admissionId === admission.targetAdmissionId && item.bindingId === bindingIds[0]);
    });
}

/**
 * @summary Validates one closed publication observation against held target, lineage and operation selection.
 * The authenticated physical owner supplies completeness; a valid observation grants no mint, replay or
 * publication permission. The caller must compare its retained logical digest and original-run custody.
 * @param {Object} value Remote publication observation.
 * @param {Object} expectedTarget Independently bound planeId/dataRoot.
 * @param {Object} options Required expectedLineage and optional operationId.
 * @returns {Object} Detached frozen publicationObservation or a bounded invalid result.
 */
export function validateIdentityPublicationObservation(value, expectedTarget, options) {
    try {
        const canonical = stringifyCanonicalJson(value), target = normalizeExpectedPlaneTarget(expectedTarget),
              request   = observationRequest(options, target);
        if (!exact(value, ['version', 'target', 'revision', 'baseline', 'lineage', 'founding', 'receipt']) || value.version !== 1 ||
            !exact(value.target, ['planeId', 'dataRoot']) || !integer(value.revision) ||
            value.baseline !== (value.revision === 0 ? 'absent' : 'present') ||
            !exact(value.founding, ['revision', 'digest']) || value.founding.revision !== 1 ||
            typeof value.founding.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value.founding.digest)) throw new Error();
        if (value.target.planeId !== target.planeId || value.target.dataRoot !== target.dataRoot) {
            return {valid: false, code: 'family-publication-observation-target-mismatch'};
        }
        if (!observationLineage(value.lineage, target.planeId) || !observationReceipt(value.receipt, request, value)) throw new Error();
        if (stringifyCanonicalJson(value.lineage) !== stringifyCanonicalJson(request.expectedLineage)) {
            return {valid: false, code: 'family-publication-observation-lineage-mismatch'};
        }
        return {valid: true, publicationObservation: freeze(JSON.parse(canonical))};
    } catch {
        return {valid: false, code: 'family-publication-observation-invalid'};
    }
}

/**
 * @summary Validates a bound `get_identity_publication_lineage` witness against the expected plane
 * target and returns the verifier's consumed trust generation `{state: 'available', target, issuer,
 * lineage, keys}`. Reserved, fenced, conflicted, unadmitted, or malformed observations fail closed.
 * @param {*} value Remote `get_identity_publication_lineage` payload.
 * @param {Object} expectedTarget Independently bound `{planeId, dataRoot}`.
 * @returns {Object} Valid `{valid: true, verifierTrust}` or fail-closed `{valid: false, code}`.
 */
export function validateIdentityPublicationLineage(value, expectedTarget) {
    try {
        const target = normalizeExpectedPlaneTarget(expectedTarget);
        if (!target) return {valid: false, code: 'family-lineage-invalid'};
        const detached = JSON.parse(stringifyCanonicalJson(value));
        if (!detached || typeof detached !== 'object' || Array.isArray(detached)) {
            return {valid: false, code: 'family-lineage-invalid'};
        }
        if (detached.state !== 'bound') {
            return {
                valid: false,
                code : typeof detached.code === 'string' && SOURCE_REFUSALS.has(detached.code)
                    ? detached.code
                    : 'publication-lineage-unbound'
            };
        }
        if (!exact(detached, ['state', 'target', 'issuer', 'reservation', 'head', 'fingerprint']) ||
            !exact(detached.target, ['planeId', 'dataRoot'])) {
            return {valid: false, code: 'family-lineage-invalid'};
        }
        if (detached.target.planeId !== target.planeId || detached.target.dataRoot !== target.dataRoot) {
            return {valid: false, code: 'family-lineage-target-mismatch'};
        }
        const lineage = {
            issuer     : detached.issuer,
            reservation: detached.reservation,
            head       : detached.head,
            fingerprint: detached.fingerprint
        };
        if (!observationLineage(lineage, target.planeId)) {
            return {valid: false, code: 'family-lineage-invalid'};
        }
        return {
            valid        : true,
            verifierTrust: freeze({
                state : 'available',
                target: {planeId: target.planeId, dataRoot: target.dataRoot},
                issuer: lineage.issuer,
                lineage,
                keys  : [{kid: lineage.reservation.kid, fingerprint: lineage.fingerprint}]
            })
        };
    } catch {
        return {valid: false, code: 'family-lineage-invalid'};
    }
}


/**
 * @summary Owns one explicitly bound, read-only Memory Core connection and its terminal close barrier.
 * Construction is passive. connect() proves the bootstrap binding; each read obtains one fresh physical snapshot.
 * @class Neo.ai.services.shared.IdentityPublicationClient
 * @extends Neo.core.Base
 */
class IdentityPublicationClient extends Base {
    static config = {
        /** @member {String} className @protected */
        className: 'Neo.ai.services.shared.IdentityPublicationClient',
        /** @member {String|null} baseUrl Explicit Memory Core endpoint. */
        baseUrl: null,
        /** @member {String|null} credential Caller-owned remote MC bearer, never a forge-token fallback. */
        credential: null,
        /** @member {String|null} expectedIdentity Independently authenticated bootstrap viewer. */
        expectedIdentity: null,
        /** @member {Object|null} expectedTarget Independently bound planeId/dataRoot. */
        expectedTarget: null,
        /** @member {Function|null} fetchImpl Explicit transport test seam. */
        fetchImpl: null,
        /** @member {Function|null} createSession Explicit session test seam. */
        createSession: null,
        /** @member {String[]} allowPlainHttpHosts Deployment-declared confidential endpoints. */
        allowPlainHttpHosts: []
    }

    /** @member {Object|null} planeClient Owned direct MC transport. @private */
    planeClient = null;
    /** @member {Promise|null} initialization Shared initial proof. @private */
    initialization = null;
    /** @member {Promise|null} closing Terminal resource barrier. @private */
    closing = null;
    /** @member {Boolean} closed Prevents reacquisition after disposal. @private */
    closed = false;
    /** @member {Object|null} trustByLoginCache Short-TTL cache for graph-backed login trust. @private */
    trustByLoginCache = null;
    /** @member {Object} sourceState Named connection state; never a retained history snapshot. */
    sourceState = unavailable('family-source-uninitialized');

    /** @summary Validates bootstrap inputs before allocating the passive transport. @param {Object} config */
    construct(config = {}) {
        const identity = normalizeAgentIdentity(config.expectedIdentity), target = normalizeExpectedPlaneTarget(config.expectedTarget),
            endpoint   = normalizeSecureMcpEndpoint(config.baseUrl, {allowPlainHttpHosts: config.allowPlainHttpHosts});
        if (!identity || !target || !endpoint || typeof config.credential !== 'string' || !config.credential || config.credential.trim() !== config.credential) {
            throw Object.assign(new Error('Family source requires an explicit credential, authenticated viewer and remote target.'),
                {code: 'family-source-configuration-unavailable'});
        }
        super.construct({...config, baseUrl: endpoint, expectedIdentity: identity, expectedTarget: target});
        this.planeClient = createPlaneMailboxClient({baseUrl: this.baseUrl, credential: this.credential,
            fetchImpl: this.fetchImpl, createSession: this.createSession, allowPlainHttpHosts: this.allowPlainHttpHosts});
    }

    /** @summary Proves the explicit identity and target without reading or caching family history. @returns {Promise<Object>} */
    async connect() {
        if (this.closed || this.isDestroying || this.isDestroyed) return unavailable('family-source-closed');
        try {
            this.initialization ??= this.planeClient.init({expectedIdentity: this.expectedIdentity, expectedTarget: this.expectedTarget});
            const result = await this.initialization;
            if (this.closed || this.isDestroying || this.isDestroyed) return unavailable('family-source-closed');
            if (!result.ok) {
                this.initialization = null;
                return this.sourceState = unavailable(result.blockerCode ?? 'family-source-unavailable');
            }
            return this.sourceState = Object.freeze({state: 'bound'});
        } catch {
            if (this.closed || this.isDestroying || this.isDestroyed) return unavailable('family-source-closed');
            this.initialization = null;
            return this.sourceState = unavailable('family-source-unavailable');
        }
    }

    /** @summary Reads one complete committed snapshot; unread or malformed source never becomes empty success. @returns {Promise<Object>} */
    async readSnapshot() {
        const state = await this.connect();
        if (state.state !== 'bound') return state;
        try {
            const result = await this.planeClient.callTool('get_identity_publication_snapshot', {});
            if (this.closed || this.isDestroying || this.isDestroyed) return unavailable('family-source-closed');
            if (result?.state !== 'available') return unavailable(result?.state === 'unavailable' && SOURCE_REFUSALS.has(result.code)
                ? result.code : 'family-source-unavailable');
            const checked = validateIdentityPublicationSnapshot(result.snapshot, this.expectedTarget);
            return checked.valid ? Object.freeze({state: 'available', snapshot: checked.snapshot}) : unavailable(checked.code);
        } catch (error) {
            return unavailable(this.closed || this.isDestroying || this.isDestroyed ? 'family-source-closed' :
                ['viewer-binding-unavailable', 'plane-binding-unavailable'].find(code =>
                    error?.code === code || error?.planeBlockerCode === code) ?? 'family-source-unavailable');
        }
    }

    /**
     * @summary Reads one complete committed family snapshot together with the protected `SubjectBinding`
     * rows read in the same physical MC transaction. Fails closed when `subjectBindings` are absent or malformed.
     * @returns {Promise<Object>} Available `{state, snapshot, subjectBindings}` or bounded unavailability.
     */
    async readRoutingSnapshot() {
        const state = await this.connect();
        if (state.state !== 'bound') return state;
        try {
            const result = await this.planeClient.callTool('get_identity_publication_snapshot', {});
            if (this.closed || this.isDestroying || this.isDestroyed) return unavailable('family-source-closed');
            if (result?.state !== 'available') return unavailable(result?.state === 'unavailable' && SOURCE_REFUSALS.has(result.code)
                ? result.code : 'family-source-unavailable');
            const checked = validateIdentityPublicationSnapshot(result.snapshot, this.expectedTarget);
            if (!checked.valid) return unavailable(checked.code);
            if (!Object.hasOwn(result, 'subjectBindings')) return unavailable('subject-binding-unavailable');
            const bindings = validateIdentitySubjectBindings(result.subjectBindings);
            return bindings.valid
                ? Object.freeze({state: 'available', snapshot: checked.snapshot, subjectBindings: bindings.subjectBindings})
                : unavailable(bindings.code);
        } catch (error) {
            return unavailable(this.closed || this.isDestroying || this.isDestroyed ? 'family-source-closed' :
                ['viewer-binding-unavailable', 'plane-binding-unavailable'].find(code =>
                    error?.code === code || error?.planeBlockerCode === code) ?? 'family-source-unavailable');
        }
    }

    /**
     * @summary Reads publication position and an optional original receipt using the existing snapshot tool.
     * The independently held lineage is captured before proof/reconnect. Before a baseline exists this
     * method can observe revision zero; readSnapshot still withholds family authority in that state.
     * @param {Object} options Required expectedLineage {issuer,reservation,head,fingerprint}; optional operationId.
     * @returns {Promise<Object>} Available publicationObservation or bounded source unavailability.
     */
    async readPublicationObservation(options) {
        if (this.closed || this.isDestroying || this.isDestroyed) return unavailable('family-source-closed');
        const target = normalizeExpectedPlaneTarget(this.expectedTarget);
        let request;
        try {request = observationRequest(options, target);} catch {return unavailable('family-publication-observation-invalid');}
        const state = await this.connect();
        if (state.state !== 'bound') return state;
        try {
            const result = await this.planeClient.callTool('get_identity_publication_snapshot',
                request.operationId === undefined ? {} : {operationId: request.operationId});
            if (this.closed || this.isDestroying || this.isDestroyed) return unavailable('family-source-closed');
            const absent = result?.state === 'unavailable' && result.code === 'membership-unknown';
            if (result?.state !== 'available' && !absent) return unavailable(result?.state === 'unavailable' && SOURCE_REFUSALS.has(result.code)
                ? result.code : 'family-source-unavailable');
            const checked = validateIdentityPublicationObservation(result.publicationObservation, target, request);
            if (!checked.valid) return unavailable(checked.code);
            const observation = checked.publicationObservation;
            if (absent) {
                if (observation.baseline !== 'absent' || Object.hasOwn(result, 'snapshot')) return unavailable('family-publication-observation-invalid');
            } else {
                const snapshot = validateIdentityPublicationSnapshot(result.snapshot, target);
                if (!snapshot.valid || observation.baseline !== 'present' || snapshot.snapshot.revision !== observation.revision ||
                    snapshot.snapshot.foundingRevision !== observation.founding.revision || snapshot.snapshot.founding.digest !== observation.founding.digest ||
                    snapshot.snapshot.foundingProvenance.issuer !== observation.lineage.issuer ||
                    snapshot.snapshot.foundingProvenance.lineageHead !== observation.lineage.head ||
                    !receiptMatchesSnapshot(observation.receipt, snapshot.snapshot)) return unavailable('family-publication-observation-invalid');
            }
            return Object.freeze({state: 'available', publicationObservation: observation});
        } catch (error) {
            return unavailable(this.closed || this.isDestroying || this.isDestroyed ? 'family-source-closed' :
                ['viewer-binding-unavailable', 'plane-binding-unavailable'].find(code =>
                    error?.code === code || error?.planeBlockerCode === code) ?? 'family-source-unavailable');
        }
    }

    /**
     * @summary Reads the verifier's current bound trust generation through `get_identity_publication_lineage`.
     * Never caches trust across calls; reserved, fenced, conflicted, unadmitted, or target-mismatched
     * responses fail closed as bounded unavailability.
     * @returns {Promise<Object>} Available `{state, target, issuer, lineage, keys}` or bounded unavailability.
     */
    async readLineage() {
        if (this.closed || this.isDestroying || this.isDestroyed) return unavailable('family-source-closed');
        const target = normalizeExpectedPlaneTarget(this.expectedTarget);
        if (!target) return unavailable('family-source-configuration-unavailable');
        const state = await this.connect();
        if (state.state !== 'bound') return state;
        try {
            const result = await this.planeClient.callTool('get_identity_publication_lineage', {});
            if (this.closed || this.isDestroying || this.isDestroyed) return unavailable('family-source-closed');
            const checked = validateIdentityPublicationLineage(result, target);
            return checked.valid ? checked.verifierTrust : unavailable(checked.code);
        } catch (error) {
            return unavailable(this.closed || this.isDestroying || this.isDestroyed ? 'family-source-closed' :
                ['viewer-binding-unavailable', 'plane-binding-unavailable'].find(code =>
                    error?.code === code || error?.planeBlockerCode === code) ?? 'family-source-unavailable');
        }
    }

    /**
     * @summary Reads graph-backed login → trustTier map via `who_is_online({verbose: true})`.
     *
     * Caches a valid non-null `Map<String, String>` for `maxAgeMs` (`maxAgeMs <= 0` bypasses the
     * cache). Errors and malformed/unavailable responses return `null` without caching so callers
     * fail closed and recover on the next call when Memory Core becomes reachable.
     *
     * @param {Object} [options]
     * @param {Number} [options.maxAgeMs=15000] Cache TTL in milliseconds (`<= 0` bypasses cache).
     * @returns {Promise<Map<String, String>|null>}
     */
    async readIdentityTrustByLogin({maxAgeMs = 15000} = {}) {
        if (this.closed || this.isDestroying || this.isDestroyed) return null;

        if (maxAgeMs > 0 && this.trustByLoginCache && (Date.now() - this.trustByLoginCache.fetchedAt) < maxAgeMs) {
            return new Map(this.trustByLoginCache.map);
        }

        const state = await this.connect();
        if (state.state !== 'bound') return null;

        try {
            const result = await this.planeClient.callTool('who_is_online', {verbose: true});
            if (this.closed || this.isDestroying || this.isDestroyed || !Array.isArray(result?.agents)) return null;

            const map = new Map();
            for (const agent of result.agents) {
                const login = normalizeTrustLogin(agent?.githubLogin);
                const tier  = typeof agent?.trustTier === 'string' ? agent.trustTier : '';

                if (login && TRUST_TIER_RANKS.has(tier) && tier !== TRUST_TIERS.UNCLASSIFIED) {
                    map.set(login, tier);
                }
            }

            this.trustByLoginCache = {map, fetchedAt: Date.now()};
            return new Map(map);
        } catch {
            return null;
        }
    }

    /** @summary Fences new reads and drains initial proof and transport teardown exactly once. @returns {Promise<void>} */
    close() {
        this.closed = true;
        this.trustByLoginCache = null;
        this.sourceState = unavailable('family-source-closed');
        if (!this.closing) {
            const client = this.planeClient, initialization = this.initialization, stopping = client?.close();
            this.closing = (async () => {
                await Promise.allSettled([stopping, initialization]);
                // init may still cross its initial close await; retire that late epoch too.
                await client?.close();
            })();
        }
        return this.closing;
    }

    /** @summary Retires the owned connection when the Neo owner is destroyed. @param {...*} args */
    destroy(...args) {
        this.close().catch(() => {});
        super.destroy(...args);
    }
}

const IdentityPublicationClientClass = Neo.setupClass(IdentityPublicationClient);
export default IdentityPublicationClientClass;

/** @summary Compatibility constructor; lifecycle and resources belong to the returned Neo instance. @param {Object} options @returns {Object} */
export function createIdentityPublicationClient(options) {
    return Neo.create(IdentityPublicationClientClass, options);
}
