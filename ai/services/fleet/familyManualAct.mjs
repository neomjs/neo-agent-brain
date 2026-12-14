import crypto from 'node:crypto';
import fs     from 'node:fs';
import path   from 'node:path';
import {
    readTenantFamilyRosterSource,
    validateTenantFamilyRoster
}                                       from '../graph/tenantFamilyRoster.mjs';
import {normalizeExpectedPlaneTarget} from './mcpWireParsing.mjs';
import {isOwnerPrincipal}             from './SeatOperatorRegistryService.mjs';

/**
 * @module ai/services/fleet/familyManualAct
 * @summary Option D Fleet seat-family Detail reader and manual confirmation/correction service.
 *
 * Reads and atomically updates the single operator-owned tenant family roster JSON file
 * (`aiConfig.auth.tenantFamilyRosterPath`) that all tenant-roster readers consume — no second ledger,
 * journal, or signing layer. Stamps operator provenance strictly from Fleet transport admission,
 * binds edits to `(target, provider subject, seat incarnation, selection)`, persists bounded
 * idempotent retry receipts inside the same atomic commit, and validates all relay wire envelopes.
 */

export const FAMILY_VOCABULARY_LIMIT = 128;

const
    FAMILY_NAME_RE         = /^[a-z0-9][a-z0-9._-]{0,63}$/,
    POSITIVE_DECIMAL_RE    = /^[1-9][0-9]*$/,
    SAFE_CODE_RE           = /^[a-z0-9][a-z0-9-]{0,63}$/,
    CONTROL_CHAR_RE        = /[\u0000-\u001f\u007f]/u,
    FORMAT_CHAR_RE         = /[\p{Cc}\p{Cf}]/u,
    MAX_ID_BYTES           = 256,
    MAX_FAMILY_BYTES       = 256,
    MAX_MODEL_BYTES        = 512,
    MAX_REASON_BYTES       = 2048,
    MAX_AFFECTED_SEATS     = 128,
    MAX_HISTORY_ROWS       = 16,
    MAX_RETRY_RECEIPTS     = 32,
    SELECTION_KEYS         = Object.freeze(['incarnation', 'admissionRevision', 'membershipRevision']),
    CONFIRM_PARAM_KEYS     = new Set(['family', 'model', 'newFamily', 'retryToken', 'seatId', 'target', 'unattestedReason']),
    CORRECT_PARAM_KEYS     = new Set(['family', 'model', 'newFamily', 'reason', 'retryToken', 'seatId', 'target', 'targetAdmissionId', 'unattestedReason']),
    FORGED_PROVENANCE_KEYS = new Set([
        'admittedPrincipal', 'binding', 'confirmedBy', 'effectiveAt', 'envelope',
        'expectedAdmissionRevision', 'expectedMembershipRevision', 'incarnation', 'kid',
        'operationId', 'operatorPrincipal', 'ownerPrincipal', 'principal', 'privateKey',
        'provenance', 'signature', 'subject'
    ]),
    RECEIPT_KEYS               = Object.freeze([
        'admissionId', 'admissionRevision', 'admittedAt', 'bindingIds',
        'kind', 'membershipRevision', 'operationId', 'revision'
    ]),
    VALID_OUTCOME_STATUSES     = new Set([
        'accepted', 'already-accepted', 'ambiguous', 'conflict',
        'idempotent', 'pending', 'reconcile-required', 'refused', 'unavailable'
    ]),
    DISTINCT_OPERATOR_REFUSALS = new Set(['no-principal', 'unknown-seat', 'unowned', 'other-operator']),
    ROSTER_LOCKS               = new Map();

/** @summary Checks for a plain JSON-compatible object with no custom prototype chain. */
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** @summary Checks that a plain object owns exactly the named keys. */
const hasExactKeys = (value, keys) => isPlainObject(value) &&
    Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));

/** @summary Checks for a safe non-negative integer without `-0`. */
const isNonNegInt = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);

/** @summary Checks a safe non-negative integer representable as a finite timestamp. */
const isValidTimestamp = value => isNonNegInt(value) && Number.isFinite(new Date(value).getTime());

/** @summary Clamps diagnostic codes to safe bounded tokens. */
const safeCode = (value, fallback) => typeof value === 'string' && SAFE_CODE_RE.test(value) ? value : fallback;

/** @summary Recursively freezes a detached response object. */
function freeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
}

/** @summary Checks a bounded, well-formed string free of ASCII control characters. */
function isBoundedText(value, maxBytes, trimmed = true) {
    return typeof value === 'string' && value.trim().length > 0 && value.isWellFormed() &&
        (!trimmed || value.trim() === value) && !CONTROL_CHAR_RE.test(value) &&
        Buffer.byteLength(JSON.stringify(value), 'utf8') <= maxBytes;
}

/** @summary Validates a bounded opaque identifier used across Fleet seat-family wire surfaces. */
export const isSeatFamilyIdentifier = value => isBoundedText(value, MAX_ID_BYTES, true);

/** @summary Validates a wire-level family label in Detail responses. */
const isSeatFamilyLabel = value => isBoundedText(value, MAX_FAMILY_BYTES, false) && !FORMAT_CHAR_RE.test(value);

/** @summary Validates a canonical Option D family name accepted on manual confirm/correct acts. */
const isSeatFamilyName = value => typeof value === 'string' && FAMILY_NAME_RE.test(value) && value !== 'unknown';

/** @summary Validates a nullable model attestation string. */
const isSeatFamilyModel = value => value === null || isBoundedText(value, MAX_MODEL_BYTES, true);

/** @summary Validates a bounded non-empty reason string. */
const isBoundedReason = value => isBoundedText(value, MAX_REASON_BYTES, true);

/** @summary Parses an epoch ms or ISO timestamp into a safe non-negative integer, or `null`. */
function parseTimestamp(value) {
    const time = typeof value === 'number' ? value
        : typeof value === 'string' && value.trim().length > 0 ? Date.parse(value) : NaN;
    return isValidTimestamp(time) ? time : null;
}

/** @summary Resolves a seat's canonical local binding incarnation without Class-9 dependencies. */
function resolveLocalSeatIncarnation(seatId, def) {
    if (isSeatFamilyIdentifier(def?.bindingIncarnation)) return def.bindingIncarnation;
    const seed = JSON.stringify({createdAt: typeof def?.createdAt === 'string' ? def.createdAt : null, seatId});
    return 'legacy-binding-' + crypto.createHash('sha256').update('neo.fleet.legacy-binding-incarnation.v1\0' + seed).digest('hex');
}

/** @summary Normalizes a stable provider subject `{provider, providerBaseUrl, providerUserId}`. */
function normalizeProviderSubject(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const provider = typeof raw.authProvider === 'string' ? raw.authProvider.trim().toLowerCase()
        : typeof raw.provider === 'string' ? raw.provider.trim().toLowerCase() : '';
    if (!provider || !isBoundedText(provider, 64)) return null;

    let   providerBaseUrl = null;
    const rawBase         = typeof raw.providerBaseUrl === 'string' ? raw.providerBaseUrl.trim() : '';
    try {
        const parsed = new URL(rawBase);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            providerBaseUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
        }
    } catch {
        return null;
    }
    if (!providerBaseUrl) return null;

    const rawId          = raw.providerUserId;
    let   providerUserId = null;
    if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0) {
        providerUserId = String(rawId);
    } else if (typeof rawId === 'string') {
        providerUserId = provider === 'github'
            ? (POSITIVE_DECIMAL_RE.test(rawId) ? rawId : null)
            : (isBoundedText(rawId, MAX_ID_BYTES) ? rawId : null);
    }
    return providerUserId ? {provider, providerBaseUrl, providerUserId} : null;
}

/** @summary Builds the canonical lookup key for a normalized provider subject. */
const subjectKey = ({provider, providerBaseUrl, providerUserId}) => `${provider}\0${providerBaseUrl}\0${providerUserId}`;

/** @summary Validates an exact seat Detail query (`{seatId, incarnation, target, includeKnownFamilies?}`). */
export function parseSeatFamilyDetailQuery(params) {
    const includeKnownFamilies = isPlainObject(params) && Object.hasOwn(params, 'includeKnownFamilies');
    const keys                 = includeKnownFamilies ? ['seatId', 'incarnation', 'target', 'includeKnownFamilies'] : ['seatId', 'incarnation', 'target'];
    if (!hasExactKeys(params, keys) || (includeKnownFamilies && params.includeKnownFamilies !== true) ||
        !isSeatFamilyIdentifier(params.seatId) || !isSeatFamilyIdentifier(params.incarnation)) return null;
    const target = params.target === null ? null : normalizeExpectedPlaneTarget(params.target);
    return params.target === null || target ? {
        seatId: params.seatId, incarnation: params.incarnation, target, ...(includeKnownFamilies ? {includeKnownFamilies: true} : {})
    } : null;
}

/** @summary Produces the closed Detail shape for pending, incomplete, and unavailable reads. */
export function seatFamilyDetailUnavailable({seatId = null, incarnation = null, target = null, code, state = 'unavailable'}) {
    return freeze({
        seatId, incarnation, target, state, code, selection: null, classification: null,
        affectedSeats    : seatId ? [{seatId, family: null}] : [], affectedSeatCount: seatId ? 1 : 0,
        activeDeclaration: null, declarationHistory: [], declarationCount: 0,
        correctionHistory: [], correctionCount: 0, canConfirm: false
    });
}

/** @summary Validates a family and nullable attested model on a Detail declaration or amendment. */
const detailFact = row => isSeatFamilyIdentifier(row.admissionId) && isSeatFamilyLabel(row.family) && isSeatFamilyModel(row.model);

/** @summary Validates a relayed Detail response against the caller's query and exact wire shape. */
export function validateSeatFamilyDetail(value, query) {
    const fallback = () => seatFamilyDetailUnavailable({...query, code: 'invalid-family-detail-result'});
    const keys     = Object.keys(seatFamilyDetailUnavailable({code: null}));
    const hasVocab = isPlainObject(value) && Object.hasOwn(value, 'knownFamilies');
    if (hasVocab) keys.push('knownFamilies', 'knownFamilyCount');
    if (!hasExactKeys(value, keys) || value.seatId !== query.seatId || value.incarnation !== query.incarnation) return fallback();
    const target = normalizeExpectedPlaneTarget(value.target);
    if (!target) return fallback();
    if (query.target && (query.target.planeId !== target.planeId || query.target.dataRoot !== target.dataRoot)) {
        return seatFamilyDetailUnavailable({...query, code: 'target-mismatch'});
    }

    const {state, code, selection, classification, affectedSeats, affectedSeatCount, activeDeclaration,
        declarationHistory, declarationCount, correctionHistory, correctionCount, canConfirm} = value;

    if (['membership-unknown', 'proposed', 'retirement-pending', 'unavailable'].includes(state)) {
        return !hasVocab && selection === null && safeCode(code, null)
            ? seatFamilyDetailUnavailable({...query, target, code, state}) : fallback();
    }

    const amendment   = row => hasExactKeys(row, ['admissionId', 'revision', 'family', 'model']) && detailFact(row) && isNonNegInt(row.revision);
    const declaration = row => hasExactKeys(row, ['admissionId', 'since', 'family', 'model', 'canCorrect', 'correction']) &&
        detailFact(row) && isNonNegInt(row.since) && typeof row.canCorrect === 'boolean' &&
        (row.correction === null || amendment(row.correction));
    const list = (rows, max, total, valid) => Array.isArray(rows) && rows.length <= max &&
        isNonNegInt(total) && rows.length === Math.min(total, max) && rows.every(valid);
    const nullableFamily = family => family === null || isSeatFamilyLabel(family);
    const needsVocab     = query.includeKnownFamilies === true && canConfirm === true;
    if (hasVocab !== needsVocab || (hasVocab &&
        (!list(value.knownFamilies, FAMILY_VOCABULARY_LIMIT, value.knownFamilyCount, isSeatFamilyLabel) ||
            new Set(value.knownFamilies).size !== value.knownFamilies.length))) return fallback();

    if (code !== null || !['classified', 'unconfirmed-seat', 'ambiguous-seats'].includes(state) || typeof canConfirm !== 'boolean' ||
        !hasExactKeys(selection, SELECTION_KEYS) || selection.incarnation !== query.incarnation ||
        !isNonNegInt(selection.admissionRevision) || !isNonNegInt(selection.membershipRevision) || selection.membershipRevision < 1 ||
        !hasExactKeys(classification, ['state', 'family', 'origin']) ||
        !['classified', 'unconfirmed-seat', 'ambiguous-seats', 'ambiguous-founders'].includes(classification.state) ||
        !['admitted', 'founding'].includes(classification.origin) ||
        (classification.state === 'classified' ? !isSeatFamilyLabel(classification.family) : classification.family !== null) ||
        !list(affectedSeats, MAX_AFFECTED_SEATS, affectedSeatCount, row => hasExactKeys(row, ['seatId', 'family']) &&
            isSeatFamilyIdentifier(row.seatId) && nullableFamily(row.family)) || affectedSeats[0]?.seatId !== query.seatId ||
        (activeDeclaration !== null && !declaration(activeDeclaration)) ||
        !list(declarationHistory, MAX_HISTORY_ROWS, declarationCount, declaration) ||
        !list(correctionHistory, MAX_HISTORY_ROWS, correctionCount, row => hasExactKeys(row, ['admissionId', 'targetAdmissionId', 'revision', 'family', 'model']) &&
            detailFact(row) && isNonNegInt(row.revision) && isSeatFamilyIdentifier(row.targetAdmissionId))) return fallback();

    return freeze(structuredClone(value));
}

/** @summary Copies only the closed receipt schema, stripping any extras. */
function sanitizeReceipt(receipt) {
    if (!isPlainObject(receipt) || !RECEIPT_KEYS.every(key => Object.hasOwn(receipt, key))) return null;
    if (!isSeatFamilyIdentifier(receipt.operationId) ||
        !['confirm', 'correct'].includes(receipt.kind) ||
        !Number.isSafeInteger(receipt.revision) || receipt.revision < 1 ||
        !isValidTimestamp(receipt.admittedAt) || !Array.isArray(receipt.bindingIds) ||
        !receipt.bindingIds.every(id => typeof id === 'string')) {
        return null;
    }
    return {
        admissionId       : typeof receipt.admissionId === 'string' ? receipt.admissionId : null,
        admissionRevision : Number.isSafeInteger(receipt.admissionRevision) ? receipt.admissionRevision : null,
        admittedAt        : receipt.admittedAt,
        bindingIds        : [...receipt.bindingIds],
        kind              : receipt.kind,
        membershipRevision: Number.isSafeInteger(receipt.membershipRevision) ? receipt.membershipRevision : null,
        operationId       : receipt.operationId,
        revision          : receipt.revision
    };
}

/** @summary Builds a closed, secret-free response object safe to cross the Fleet wire to the Body. */
function boundedResponse({status, code = null, kind, seatId = null, operationId = null, digest = null, receipt = null}) {
    return freeze({code, digest, kind, operationId, receipt: sanitizeReceipt(receipt), seatId, status});
}

/** @summary Validates closed confirm/correct input shape and rejects forged provenance fail-closed. */
function validateManualParams(kind, params) {
    const seatId = isSeatFamilyIdentifier(params?.seatId) ? params.seatId : null;
    if (!isPlainObject(params)) return {code: 'invalid-input', seatId, status: 'refused'};

    const allowedKeys = kind === 'correct' ? CORRECT_PARAM_KEYS : CONFIRM_PARAM_KEYS;
    for (const key of Object.keys(params)) {
        if (FORGED_PROVENANCE_KEYS.has(key)) return {code: 'forged-provenance', seatId, status: 'refused'};
        if (!allowedKeys.has(key) && key !== 'selection') return {code: 'invalid-input', seatId, status: 'refused'};
    }
    for (const requiredKey of allowedKeys) {
        if (!Object.hasOwn(params, requiredKey)) return {code: 'invalid-input', seatId, status: 'refused'};
    }
    if (!seatId) return {code: 'invalid-seat-id', seatId: null, status: 'refused'};
    if (!isSeatFamilyIdentifier(params.retryToken)) return {code: 'invalid-retry-token', seatId, status: 'refused'};
    const target = normalizeExpectedPlaneTarget(params.target);
    if (!target) return {code: 'invalid-target', seatId, status: 'refused'};
    if (!isSeatFamilyName(params.family)) return {code: 'invalid-family', seatId, status: 'refused'};
    if (typeof params.newFamily !== 'boolean') return {code: 'invalid-new-family', seatId, status: 'refused'};
    if (params.model === null) {
        if (!isBoundedReason(params.unattestedReason)) return {code: 'invalid-unattested-reason', seatId, status: 'refused'};
    } else if (!isSeatFamilyModel(params.model) || params.unattestedReason !== null) {
        return {code: 'invalid-model', seatId, status: 'refused'};
    }
    if (kind === 'correct') {
        if (!isSeatFamilyIdentifier(params.targetAdmissionId)) return {code: 'invalid-target-admission', seatId, status: 'refused'};
        if (!isBoundedReason(params.reason)) return {code: 'invalid-correction-reason', seatId, status: 'refused'};
    }

    const hasSelection = Object.hasOwn(params, 'selection');
    const selection    = hasSelection ? params.selection : null;
    if (hasSelection && (!hasExactKeys(selection, SELECTION_KEYS) ||
        !isSeatFamilyIdentifier(selection.incarnation) ||
        !isNonNegInt(selection.admissionRevision) || !isNonNegInt(selection.membershipRevision))) {
        return {code: 'invalid-selection', seatId, status: 'refused'};
    }
    return {seatId, selection: selection && {...selection}, status: 'valid', target};
}

/** @summary Verifies authenticated admission context without trusting caller params or seat credentials. */
function validateAdmission(admission) {
    if (!isPlainObject(admission)) return {code: 'no-principal', status: 'refused'};
    if (admission.source === 'seat-token' || admission.authSource === 'seat-token' || admission.isSeatCredential === true) {
        return {code: 'seat-credential-refused', status: 'refused'};
    }
    if (!isOwnerPrincipal(admission.ownerPrincipal)) return {code: 'no-principal', status: 'refused'};
    return {principal: admission.ownerPrincipal, status: 'valid'};
}

/** @summary Validates request and admission when no manual family service is wired. */
export function unwiredManualFamilyActResponse(kind, params, admission = null) {
    const checkedParams = validateManualParams(kind, params);
    if (checkedParams.status !== 'valid') {
        return boundedResponse({code: checkedParams.code, kind, seatId: checkedParams.seatId, status: checkedParams.status});
    }
    const checkedAdmission = validateAdmission(admission);
    if (checkedAdmission.status !== 'valid') {
        return boundedResponse({code: checkedAdmission.code, kind, seatId: checkedParams.seatId, status: checkedAdmission.status});
    }
    return boundedResponse({code: 'manual-family-handler-not-wired', kind, seatId: checkedParams.seatId, status: 'unavailable'});
}

/** @summary Relays one selected act while keeping verification and roster mutation on the composed plane. */
export async function relayManualFamilyAct(kind, params, readIncarnation, submit) {
    const checked             = validateManualParams(kind, params);
    const {seatId, selection} = checked;
    const respond             = (status, code) => boundedResponse({status, code, kind, seatId});
    if (checked.status !== 'valid') return respond(checked.status, checked.code);
    if (!selection) return respond('refused', 'selection-required');

    let incarnation;
    try {
        incarnation = readIncarnation(seatId);
    } catch {
        return respond('unavailable', 'local-binding-unproved');
    }
    if (!incarnation) return respond('unavailable', 'local-binding-unproved');
    if (incarnation !== selection.incarnation) return respond('conflict', 'selection-changed');

    try {
        const answer   = await submit({...params, selection, target: checked.target});
        const receipt  = sanitizeReceipt(answer?.receipt);
        const accepted = ['accepted', 'already-accepted', 'idempotent'].includes(answer?.status);

        if (answer?.kind !== kind || answer.seatId !== seatId || !VALID_OUTCOME_STATUSES.has(answer.status) ||
            (answer.code !== null && safeCode(answer.code, null) === null) ||
            (answer.operationId !== null && !isSeatFamilyIdentifier(answer.operationId)) ||
            (answer.digest !== null && (typeof answer.digest !== 'string' || !/^[a-f0-9]{64}$/.test(answer.digest))) ||
            (answer.receipt !== null && (!receipt || receipt.kind !== kind || receipt.operationId !== answer.operationId)) ||
            (accepted && (!answer.operationId || !answer.digest || !receipt))) {
            return respond('unavailable', 'manual-family-result-invalid');
        }
        return boundedResponse({
            status     : answer.status, code: answer.code, kind, seatId,
            operationId: answer.operationId, digest: answer.digest, receipt
        });
    } catch {
        return respond('unavailable', 'manual-family-publication-unavailable');
    }
}

/** @summary Serializes async roster read-modify-write operations per resolved file path. */
function withRosterLock(rosterPath, fn) {
    const key  = path.resolve(rosterPath);
    const prev = ROSTER_LOCKS.get(key) ?? Promise.resolve();
    const run  = prev.catch(() => {}).then(fn);
    const tail = run.finally(() => { if (ROSTER_LOCKS.get(key) === tail) ROSTER_LOCKS.delete(key); });
    ROSTER_LOCKS.set(key, tail);
    return run;
}

/** @summary Collects sorted unique concrete family names present in a tenant roster. */
function collectKnownFamilies(rawRoster) {
    const set = new Set();
    for (const seat of rawRoster.seats) {
        if (typeof seat.initialFamily === 'string' && seat.initialFamily !== 'unknown') set.add(seat.initialFamily.trim().toLowerCase());
        for (const rot of seat.rotations ?? []) {
            if (typeof rot.family === 'string' && rot.family !== 'unknown') set.add(rot.family.trim().toLowerCase());
        }
        for (const corr of seat.corrections ?? []) {
            if (typeof corr.family === 'string' && corr.family !== 'unknown') set.add(corr.family.trim().toLowerCase());
        }
    }
    return [...set].sort();
}

/** @summary Builds the ordered declaration and correction projections for one roster seat row. */
function extractSeatHistory(rawSeat) {
    const declarations = [];
    if (rawSeat && rawSeat.initialFamily !== 'unknown') {
        declarations.push({
            admissionId      : typeof rawSeat.initialFamilyId === 'string' && rawSeat.initialFamilyId.trim() ? rawSeat.initialFamilyId : 'init',
            family           : rawSeat.initialFamily.trim().toLowerCase(),
            model            : rawSeat.initialModel ?? null,
            operatorPrincipal: typeof rawSeat.initialOperatorPrincipal === 'string' ? rawSeat.initialOperatorPrincipal : null,
            since            : parseTimestamp(rawSeat.initialSince ?? 0) ?? 0
        });
    }
    for (const rot of rawSeat?.rotations ?? []) {
        declarations.push({
            admissionId      : rot.id,
            family           : rot.family.trim().toLowerCase(),
            model            : rot.model ?? null,
            operatorPrincipal: typeof rot.operatorPrincipal === 'string' ? rot.operatorPrincipal : null,
            since            : parseTimestamp(rot.effectiveAt) ?? 0
        });
    }
    const corrections = (rawSeat?.corrections ?? []).map((corr, index) => ({
        admissionId      : corr.id,
        family           : corr.family.trim().toLowerCase(),
        model            : corr.model ?? null,
        revision         : isNonNegInt(corr.revision) ? corr.revision : index + 1,
        targetAdmissionId: corr.targetId
    }));
    return {declarations, corrections};
}

/** @summary Computes monotonic `(admissionRevision, membershipRevision)` for a seat row and current identity. */
function seatRevisions(rawSeat, seatId, currentLogin) {
    if (!rawSeat) return {admissionRevision: 0, membershipRevision: 1};
    const declCount         = (rawSeat.initialFamily === 'unknown' ? 0 : 1) + (rawSeat.rotations?.length ?? 0);
    const corrCount         = rawSeat.corrections?.length ?? 0;
    const admissionRevision = isNonNegInt(rawSeat.revision) ? rawSeat.revision : (declCount + corrCount);
    const storedMembership  = isNonNegInt(rawSeat.membershipRevision) && rawSeat.membershipRevision >= 1
        ? rawSeat.membershipRevision
        : 1 + (Array.isArray(rawSeat.formerLogins) ? rawSeat.formerLogins.length : 0);
    const drifted = rawSeat.identityId?.toLowerCase() !== `@${seatId.toLowerCase()}` ||
        (rawSeat.login ?? rawSeat.identityId?.replace(/^@+/, '')).toLowerCase() !== currentLogin;
    return {admissionRevision, membershipRevision: storedMembership + (drifted ? 1 : 0)};
}

/** @summary Checks whether a persisted retry receipt matches the caller's exact semantic intent. */
function matchesRetryIntent(entry, kind, params, principal) {
    const intent = entry?.intent;
    if (!intent || entry.kind !== kind || entry.principal !== principal || entry.seatId !== params.seatId) return false;
    const sameSel = params.selection === null
        ? intent.selection === null
        : isPlainObject(intent.selection) &&
            intent.selection.incarnation === params.selection.incarnation &&
            intent.selection.admissionRevision === params.selection.admissionRevision &&
            intent.selection.membershipRevision === params.selection.membershipRevision;
    if (!sameSel || intent.family !== params.family || intent.newFamily !== params.newFamily ||
        intent.model !== params.model || intent.unattestedReason !== params.unattestedReason) {
        return false;
    }
    return kind === 'correct'
        ? intent.targetAdmissionId === params.targetAdmissionId && intent.reason === params.reason
        : true;
}

/** @summary Atomically validates and replaces the tenant family roster JSON file on disk. */
function writeRosterAtomic(rosterPath, nextRoster) {
    validateTenantFamilyRoster(nextRoster);
    const payload = JSON.stringify(nextRoster, null, 2) + '\n';
    const tmpPath = `${rosterPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
        fs.writeFileSync(tmpPath, payload, {encoding: 'utf8', mode: 0o600});
        fs.renameSync(tmpPath, rosterPath);
    } catch (error) {
        try { fs.rmSync(tmpPath, {force: true}); } catch { /* ignore temp cleanup errors */ }
        throw error;
    }
}

/**
 * @summary Creates the Option D Fleet seat-family service backed directly by one operator-owned
 * tenant family roster file (`rosterPath`), serving `readSeatFamilyDetail`, `confirmSeatFamily`,
 * and `correctSeatFamily` without any Class-9 journal, signing custody, or second ledger.
 * @param {Object} options
 * @param {Object} options.target Independently observed `{planeId, dataRoot}` target.
 * @param {String} options.rosterPath Absolute path to the tenant family roster JSON file.
 * @param {Object} options.registry FleetRegistryService exposing `getDefinition` and `operatesSeat`.
 * @param {Function} [options.clock=Date.now] Shared wall-clock seam returning Unix ms.
 * @param {Function} [options.createOperationId] Deterministic/UUID operation id generator.
 * @param {Function} [options.fetchFn] Optional forge transport seam for initial subject capture.
 * @returns {Readonly<Object>} `{confirmSeatFamily, correctSeatFamily, readSeatFamilyDetail}`.
 */
export function createTenantRosterSeatFamilyService({
    target,
    rosterPath,
    registry,
    clock             = Date.now,
    createOperationId = kind => `op-${kind}-${crypto.randomUUID()}`,
    fetchFn
} = {}) {
    const normalizedTarget = normalizeExpectedPlaneTarget(target);
    const resolvedPath     = typeof rosterPath === 'string' ? rosterPath.trim() : '';
    if (!normalizedTarget || !resolvedPath || !registry || typeof registry.operatesSeat !== 'function' ||
        typeof registry.getDefinition !== 'function' || typeof clock !== 'function' ||
        typeof createOperationId !== 'function') {
        throw Object.assign(new Error('Tenant roster seat-family service requires valid target, rosterPath, and registry.'), {
            code: 'invalid-manual-family-handler-binding'
        });
    }

    /** @summary Checks current `operatesSeat` relation freshly while preserving distinct refusal codes. */
    function checkOperatesSeat(principal, seatId) {
        try {
            const relation = registry.operatesSeat(principal, seatId);
            if (relation?.operates === true) return {authorized: true};
            if (relation?.reason === 'unavailable') return {authorized: false, code: 'operator-relation-unavailable', status: 'unavailable'};
            if (DISTINCT_OPERATOR_REFUSALS.has(relation?.reason)) return {authorized: false, code: relation.reason, status: 'refused'};
            return {authorized: false, code: 'operator-relation-unavailable', status: 'unavailable'};
        } catch {
            return {authorized: false, code: 'operator-relation-unavailable', status: 'unavailable'};
        }
    }

    /** @summary Lists all active seat definitions in the registry without mutating registry state. */
    function listDefinitions() {
        if (typeof registry.listDefinitions === 'function') return registry.listDefinitions();
        if (registry.agents instanceof Map) return [...registry.agents.values()];
        return [];
    }

    /** @summary Checks whether `seatId` or `incarnation` currently holds a pending removal. */
    function isPendingRemoval(seatId, incarnation) {
        try {
            const pending = typeof registry.readPublicationPendingState === 'function'
                ? registry.readPublicationPendingState()
                : {state: 'available', pendingRemovals: registry.getPendingRemovals?.() ?? []};
            if (pending?.state !== 'available' || !Array.isArray(pending.pendingRemovals)) {
                return {ok: false, code: 'registry-unavailable'};
            }
            const retiring = pending.pendingRemovals.some(row => row.seatId === seatId || row.incarnation === incarnation);
            return {ok: true, retiring};
        } catch {
            return {ok: false, code: 'registry-unavailable'};
        }
    }

    /** @summary Resolves the current seat definition, incarnation, stable subject, and registry seat conflicts. */
    async function inspectSeat(seatId) {
        let def;
        try {
            def = registry.getDefinition(seatId);
        } catch {
            return {ok: false, status: 'unavailable', code: 'registry-unavailable', detailState: 'unavailable', incarnation: null};
        }
        if (!def) {
            return {ok: false, status: 'refused', code: 'unknown-seat', detailState: 'unavailable', incarnation: null};
        }

        const incarnation = resolveLocalSeatIncarnation(seatId, def);
        const removal     = isPendingRemoval(seatId, incarnation);
        if (!removal.ok) return {ok: false, status: 'unavailable', code: removal.code, detailState: 'unavailable', incarnation};
        if (removal.retiring) {
            return {ok: false, status: 'conflict', code: 'pending-retirement', detailState: 'retirement-pending', incarnation};
        }

        let subject = normalizeProviderSubject(def.publicationSubject);
        if (!subject && typeof registry.captureSeatPublicationSubject === 'function') {
            try {
                const captured = await registry.captureSeatPublicationSubject(seatId, fetchFn ? {fetchFn} : {});
                if (captured?.state === 'available') {
                    def = registry.getDefinition(seatId);
                    if (!def || resolveLocalSeatIncarnation(seatId, def) !== incarnation) {
                        return {ok: false, status: 'conflict', code: 'selection-changed', detailState: 'unavailable', incarnation};
                    }
                    subject = normalizeProviderSubject(captured.subject ?? def.publicationSubject);
                }
            } catch {
                return {ok: false, status: 'unavailable', code: 'seat-subject-unavailable', detailState: 'unavailable', incarnation};
            }
        }
        if (!subject) {
            return {ok: false, status: 'unavailable', code: 'seat-subject-unavailable', detailState: 'unavailable', incarnation};
        }

        const key          = subjectKey(subject);
        const currentLogin = (typeof def.githubUsername === 'string' && def.githubUsername.trim() ? def.githubUsername : seatId).trim().toLowerCase();
        if (typeof registry.captureSeatPublicationSubject === 'function') {
            for (const row of listDefinitions()) {
                if (!row || row.id === seatId || row.publicationSubject) continue;
                const rowLogin = typeof row.githubUsername === 'string' ? row.githubUsername.trim().toLowerCase() : '';
                if (rowLogin === currentLogin) {
                    try { await registry.captureSeatPublicationSubject(row.id, fetchFn ? {fetchFn} : {}); } catch { /* leave unproved */ }
                }
            }
        }
        const peers = listDefinitions().filter(row => {
            if (!row || row.id === seatId) return false;
            const peerSubject = normalizeProviderSubject(row.publicationSubject);
            return Boolean(peerSubject && subjectKey(peerSubject) === key);
        });
        return {ok: true, def, incarnation, subject, key, currentLogin, conflictingPeers: peers};
    }

    /** @summary Matches the roster entry for one provider subject and detects login/identity collisions. */
    function matchRosterSeat(rawRoster, {key, seatId, currentLogin}) {
        const expectedIdentity = `@${seatId.toLowerCase()}`;
        let   matchedIndex     = -1;
        const collisions       = [];

        for (let i = 0; i < rawRoster.seats.length; i++) {
            const row        = rawRoster.seats[i];
            const rowSubject = normalizeProviderSubject({
                provider       : row.provider ?? 'github',
                providerBaseUrl: row.providerBaseUrl ?? 'https://api.github.com',
                providerUserId : row.providerUserId
            });
            if (rowSubject && subjectKey(rowSubject) === key) {
                matchedIndex = i;
                continue;
            }
            const rowLogin = (row.login ?? row.identityId?.replace(/^@+/, '') ?? '').trim().toLowerCase();
            if (row.identityId?.toLowerCase() === expectedIdentity || rowLogin === currentLogin) {
                collisions.push(row);
            }
        }
        return {matchedIndex, rawSeat: matchedIndex >= 0 ? rawRoster.seats[matchedIndex] : null, collisions};
    }

    /** @summary Reads an exact seat's Option D family projection for both relayed and direct queries. */
    async function readSeatFamilyDetail(params, admission = null) {
        let query       = parseSeatFamilyDetailQuery(params);
        let directQuery = false;
        if (!query && isPlainObject(params) && Object.hasOwn(params, 'seatId') && isSeatFamilyIdentifier(params.seatId) &&
            !Object.hasOwn(params, 'incarnation') && !Object.hasOwn(params, 'target') &&
            Object.keys(params).every(key => key === 'seatId' || (key === 'includeKnownFamilies' && params[key] === true))) {
            directQuery = true;
            query = {
                seatId: params.seatId, incarnation: null, target: normalizedTarget,
                ...(params.includeKnownFamilies ? {includeKnownFamilies: true} : {})
            };
        }
        if (!query) return seatFamilyDetailUnavailable({code: 'invalid-family-detail-query'});

        const unavailable = (code, state = 'unavailable', incarnation = query.incarnation) =>
            seatFamilyDetailUnavailable({seatId: query.seatId, incarnation, target: normalizedTarget, code, state});

        if (query.target && (query.target.planeId !== normalizedTarget.planeId || query.target.dataRoot !== normalizedTarget.dataRoot)) {
            return unavailable('target-mismatch');
        }

        const seat = await inspectSeat(query.seatId);
        if (!seat.ok) {
            if (!directQuery && seat.incarnation && seat.incarnation !== query.incarnation) return unavailable('selection-changed');
            return unavailable(seat.code, seat.detailState, seat.incarnation ?? query.incarnation);
        }
        if (!directQuery && seat.incarnation !== query.incarnation) return unavailable('selection-changed');

        const source = readTenantFamilyRosterSource({rosterPath: resolvedPath});
        if (source.state !== 'available') return unavailable(source.code, 'unavailable', seat.incarnation);

        const compiled                                = validateTenantFamilyRoster(source.roster);
        const ownerPrincipal                          = isOwnerPrincipal(admission?.ownerPrincipal) ? admission.ownerPrincipal : null;
        const canOperate                              = Boolean(ownerPrincipal && checkOperatesSeat(ownerPrincipal, query.seatId).authorized);
        const {rawSeat, collisions}                   = matchRosterSeat(source.roster, {key: seat.key, seatId: query.seatId, currentLogin: seat.currentLogin});
        const {admissionRevision, membershipRevision} = seatRevisions(rawSeat, query.seatId, seat.currentLogin);
        const selection                               = {incarnation: seat.incarnation, admissionRevision, membershipRevision};
        const {declarations, corrections}             = extractSeatHistory(rawSeat);
        const latestCorr                              = new Map();
        for (const corr of corrections) {
            const prev = latestCorr.get(corr.targetAdmissionId);
            if (!prev || prev.revision <= corr.revision) latestCorr.set(corr.targetAdmissionId, corr);
        }

        const compiledSeat    = compiled.bySubject.get(seat.key) ?? null;
        const effectiveSeg    = compiledSeat?.segments.at(-1) ?? null;
        const effectiveFamily = effectiveSeg && effectiveSeg.family !== 'unknown' ? effectiveSeg.family : null;
        const hasConflict     = seat.conflictingPeers.length > 0 || collisions.length > 0;
        const canConfirm      = canOperate && !hasConflict;
        const affectedSeats   = [{seatId: query.seatId, family: effectiveFamily}].concat(
            seat.conflictingPeers.map(peer => ({seatId: peer.id, family: effectiveFamily})),
            collisions.map(row => ({seatId: row.identityId.replace(/^@+/, ''), family: row.initialFamily === 'unknown' ? null : row.initialFamily}))
        ).slice(0, MAX_AFFECTED_SEATS);

        const summarize = decl => {
            const corr = latestCorr.get(decl.admissionId);
            return {
                admissionId: decl.admissionId,
                since      : decl.since,
                family     : decl.family,
                model      : decl.model,
                canCorrect : canConfirm && Boolean(decl.operatorPrincipal) && decl.operatorPrincipal === ownerPrincipal,
                correction : corr ? {admissionId: corr.admissionId, revision: corr.revision, family: corr.family, model: corr.model} : null
            };
        };

        const activeDecl     = declarations.at(-1) ?? null;
        const origin         = activeDecl && !activeDecl.operatorPrincipal ? 'founding' : 'admitted';
        const state          = hasConflict ? 'ambiguous-seats' : (effectiveFamily ? 'classified' : 'unconfirmed-seat');
        const classification = {
            state,
            family: state === 'classified' ? effectiveFamily : null,
            origin
        };
        const known = query.includeKnownFamilies && canConfirm ? collectKnownFamilies(source.roster) : null;

        return freeze({
            seatId     : query.seatId,
            incarnation: seat.incarnation,
            target     : normalizedTarget,
            selection,
            ...(known ? {knownFamilies: known.slice(0, FAMILY_VOCABULARY_LIMIT), knownFamilyCount: known.length} : {}),
            state,
            code              : null,
            classification,
            affectedSeats,
            affectedSeatCount : 1 + seat.conflictingPeers.length + collisions.length,
            activeDeclaration : activeDecl ? summarize(activeDecl) : null,
            declarationHistory: declarations.toReversed().slice(0, MAX_HISTORY_ROWS).map(summarize),
            declarationCount  : declarations.length,
            correctionHistory : corrections.toReversed().slice(0, MAX_HISTORY_ROWS),
            correctionCount   : corrections.length,
            canConfirm
        });
    }

    /** @summary Executes one serialized atomic confirmation, rotation, or targeted correction. */
    async function execute(kind, params, admission) {
        const checkedParams = validateManualParams(kind, params);
        if (checkedParams.status !== 'valid') {
            return boundedResponse({code: checkedParams.code, kind, seatId: checkedParams.seatId, status: checkedParams.status});
        }
        const {seatId, selection, target: requestTarget} = checkedParams;
        const normalizedParams                           = {...params, selection};

        const checkedAdmission = validateAdmission(admission);
        if (checkedAdmission.status !== 'valid') {
            return boundedResponse({code: checkedAdmission.code, kind, seatId, status: checkedAdmission.status});
        }
        const {principal} = checkedAdmission;

        if (requestTarget.planeId !== normalizedTarget.planeId || requestTarget.dataRoot !== normalizedTarget.dataRoot) {
            return boundedResponse({code: 'target-mismatch', kind, seatId, status: 'refused'});
        }

        const initialAuthority = checkOperatesSeat(principal, seatId);
        if (!initialAuthority.authorized) {
            return boundedResponse({code: initialAuthority.code, kind, seatId, status: initialAuthority.status});
        }

        return withRosterLock(resolvedPath, async () => {
            const source = readTenantFamilyRosterSource({rosterPath: resolvedPath});
            if (source.state !== 'available') {
                return boundedResponse({code: source.code, kind, seatId, status: 'unavailable'});
            }

            const seat = await inspectSeat(seatId);
            if (!seat.ok) {
                return boundedResponse({code: seat.code, kind, seatId, status: seat.status});
            }

            const nextRoster                          = structuredClone(source.roster);
            const {matchedIndex, rawSeat, collisions} = matchRosterSeat(nextRoster, {
                key: seat.key, seatId, currentLogin: seat.currentLogin
            });

            // Recover an already-committed retry receipt BEFORE checking selection/vocabulary so
            // lost-reply retries (including across server restart) recover the same single decision.
            const priorReceipt = (rawSeat?.retryReceipts ?? []).find(
                item => item?.principal === principal && item?.seatId === seatId && item?.retryToken === normalizedParams.retryToken
            );
            if (priorReceipt) {
                if (!matchesRetryIntent(priorReceipt, kind, normalizedParams, principal)) {
                    return boundedResponse({code: 'intent-conflict', kind, seatId, status: 'conflict'});
                }
                return boundedResponse({
                    code       : null,
                    digest     : priorReceipt.digest,
                    kind,
                    operationId: priorReceipt.operationId,
                    receipt    : priorReceipt.receipt,
                    seatId,
                    status     : 'accepted'
                });
            }

            if (seat.conflictingPeers.length > 0) {
                return boundedResponse({code: 'ambiguous-seats', kind, seatId, status: 'conflict'});
            }
            if (collisions.length > 0) {
                return boundedResponse({code: 'conflicting-seat-identity', kind, seatId, status: 'conflict'});
            }

            const {admissionRevision, membershipRevision} = seatRevisions(rawSeat, seatId, seat.currentLogin);
            if (selection && (selection.incarnation !== seat.incarnation ||
                selection.admissionRevision !== admissionRevision ||
                selection.membershipRevision !== membershipRevision)) {
                return boundedResponse({code: 'selection-changed', kind, seatId, status: 'conflict'});
            }

            const known = new Set(collectKnownFamilies(nextRoster));
            if (normalizedParams.newFamily && known.has(normalizedParams.family)) {
                return boundedResponse({code: 'family-already-known', kind, seatId, status: 'refused'});
            }
            if (!normalizedParams.newFamily && !known.has(normalizedParams.family)) {
                return boundedResponse({code: 'unknown-family', kind, seatId, status: 'refused'});
            }

            // Freshly re-check operator tenure and incarnation at the commit boundary.
            const commitAuthority = checkOperatesSeat(principal, seatId);
            if (!commitAuthority.authorized) {
                return boundedResponse({code: commitAuthority.code, kind, seatId, status: commitAuthority.status});
            }
            const freshDef = registry.getDefinition(seatId);
            if (!freshDef || resolveLocalSeatIncarnation(seatId, freshDef) !== seat.incarnation) {
                return boundedResponse({code: 'selection-changed', kind, seatId, status: 'conflict'});
            }

            const now         = clock();
            const operationId = createOperationId(kind);
            if (!isValidTimestamp(now)) return boundedResponse({code: 'clock-unavailable', kind, seatId, status: 'unavailable'});
            if (!isSeatFamilyIdentifier(operationId)) return boundedResponse({code: 'invalid-operation-id', kind, seatId, status: 'unavailable'});

            const admissionId      = `adm-${operationId}`;
            const nextAdmissionRev = admissionRevision + 1;

            if (kind === 'confirm') {
                if (!rawSeat) {
                    nextRoster.seats.push({
                        identityId              : `@${seatId}`,
                        provider                : seat.subject.provider,
                        providerBaseUrl         : seat.subject.providerBaseUrl,
                        providerUserId          : seat.subject.providerUserId,
                        login                   : seat.currentLogin,
                        formerLogins            : [],
                        initialFamily           : normalizedParams.family,
                        initialSince            : now,
                        initialFamilyId         : admissionId,
                        initialModel            : normalizedParams.model,
                        initialOperatorPrincipal: principal,
                        ...(normalizedParams.unattestedReason !== null ? {initialUnattestedReason: normalizedParams.unattestedReason} : {}),
                        rotations    : [],
                        corrections  : [],
                        revision     : nextAdmissionRev,
                        membershipRevision,
                        retryReceipts: []
                    });
                } else {
                    const prevLogin = (rawSeat.login ?? rawSeat.identityId.replace(/^@+/, '')).trim().toLowerCase();
                    if (!Array.isArray(rawSeat.formerLogins)) rawSeat.formerLogins = [];
                    if (prevLogin !== seat.currentLogin && !rawSeat.formerLogins.includes(prevLogin)) {
                        rawSeat.formerLogins.push(prevLogin);
                    }
                    rawSeat.identityId         = `@${seatId}`;
                    rawSeat.login              = seat.currentLogin;
                    rawSeat.membershipRevision = membershipRevision;
                    rawSeat.revision           = nextAdmissionRev;

                    if (rawSeat.initialFamily === 'unknown' && (!Array.isArray(rawSeat.rotations) || rawSeat.rotations.length === 0)) {
                        rawSeat.initialFamily            = normalizedParams.family;
                        rawSeat.initialSince             = now;
                        rawSeat.initialFamilyId          = admissionId;
                        rawSeat.initialModel             = normalizedParams.model;
                        rawSeat.initialOperatorPrincipal = principal;
                        if (normalizedParams.unattestedReason !== null) rawSeat.initialUnattestedReason = normalizedParams.unattestedReason;
                        else delete rawSeat.initialUnattestedReason;
                    } else {
                        if (!Array.isArray(rawSeat.rotations)) rawSeat.rotations = [];
                        const prevSince = rawSeat.rotations.length > 0
                            ? parseTimestamp(rawSeat.rotations.at(-1).effectiveAt)
                            : parseTimestamp(rawSeat.initialSince ?? 0);
                        const effectiveAt = prevSince !== null && now <= prevSince ? prevSince + 1 : now;
                        rawSeat.rotations.push({
                            id               : admissionId,
                            effectiveAt,
                            family           : normalizedParams.family,
                            model            : normalizedParams.model,
                            operatorPrincipal: principal,
                            ...(normalizedParams.unattestedReason !== null ? {unattestedReason: normalizedParams.unattestedReason} : {})
                        });
                    }
                }
            } else {
                if (!rawSeat) {
                    return boundedResponse({code: 'correction-target-not-found', kind, seatId, status: 'refused'});
                }
                const {declarations} = extractSeatHistory(rawSeat);
                const original       = declarations.find(item => item.admissionId === normalizedParams.targetAdmissionId);
                if (!original) {
                    return boundedResponse({code: 'correction-target-not-found', kind, seatId, status: 'refused'});
                }
                if (original.operatorPrincipal !== principal) {
                    return boundedResponse({code: 'correction-principal-mismatch', kind, seatId, status: 'refused'});
                }
                const prevLogin = (rawSeat.login ?? rawSeat.identityId.replace(/^@+/, '')).trim().toLowerCase();
                if (!Array.isArray(rawSeat.formerLogins)) rawSeat.formerLogins = [];
                if (prevLogin !== seat.currentLogin && !rawSeat.formerLogins.includes(prevLogin)) {
                    rawSeat.formerLogins.push(prevLogin);
                }
                rawSeat.identityId         = `@${seatId}`;
                rawSeat.login              = seat.currentLogin;
                rawSeat.membershipRevision = membershipRevision;
                rawSeat.revision           = nextAdmissionRev;
                if (!Array.isArray(rawSeat.corrections)) rawSeat.corrections = [];
                rawSeat.corrections.push({
                    id               : admissionId,
                    targetId         : normalizedParams.targetAdmissionId,
                    family           : normalizedParams.family,
                    model            : normalizedParams.model,
                    reason           : normalizedParams.reason,
                    operatorPrincipal: principal,
                    revision         : nextAdmissionRev,
                    ...(normalizedParams.unattestedReason !== null ? {unattestedReason: normalizedParams.unattestedReason} : {})
                });
            }

            const targetSeat = matchedIndex >= 0 ? nextRoster.seats[matchedIndex] : nextRoster.seats.at(-1);
            const receipt    = {
                admissionId,
                admissionRevision: nextAdmissionRev,
                admittedAt       : now,
                bindingIds       : [seatId],
                kind,
                membershipRevision,
                operationId,
                revision         : nextAdmissionRev
            };
            const digest = crypto.createHash('sha256').update(JSON.stringify({
                kind, operationId, principal, seatId, target: normalizedTarget, receipt
            })).digest('hex');

            if (!Array.isArray(targetSeat.retryReceipts)) targetSeat.retryReceipts = [];
            targetSeat.retryReceipts.push({
                retryToken: normalizedParams.retryToken,
                principal,
                seatId,
                kind,
                intent    : {
                    family          : normalizedParams.family,
                    newFamily       : normalizedParams.newFamily,
                    model           : normalizedParams.model,
                    unattestedReason: normalizedParams.unattestedReason,
                    selection,
                    ...(kind === 'correct' ? {targetAdmissionId: normalizedParams.targetAdmissionId, reason: normalizedParams.reason} : {})
                },
                operationId,
                digest,
                receipt
            });
            if (targetSeat.retryReceipts.length > MAX_RETRY_RECEIPTS) {
                targetSeat.retryReceipts = targetSeat.retryReceipts.slice(-MAX_RETRY_RECEIPTS);
            }

            try {
                writeRosterAtomic(resolvedPath, nextRoster);
            } catch {
                return boundedResponse({code: 'tenant-roster-write-failed', kind, seatId, status: 'unavailable'});
            }

            return boundedResponse({code: null, digest, kind, operationId, receipt, seatId, status: 'accepted'});
        });
    }

    return Object.freeze({
        confirmSeatFamily(params, admission = null) { return execute('confirm', params, admission); },
        correctSeatFamily(params, admission = null) { return execute('correct', params, admission); },
        readSeatFamilyDetail
    });
}

/**
 * @summary Wires the Option D tenant-roster seat-family service onto `FleetControlBridge`, or
 * clears both manual-act and Detail seams explicitly when `target`, `rosterPath`, or `registry`
 * is absent.
 * @param {Object} options
 * @param {Object} options.bridge FleetControlBridge target.
 * @param {Object|null} options.target Independently observed `{planeId, dataRoot}` target.
 * @param {String|null} options.rosterPath Tenant family roster JSON path.
 * @param {Object|null} options.registry FleetRegistryService owner.
 * @param {Function} [options.clock] Optional shared wall-clock seam.
 * @param {Function} [options.createOperationId] Optional operation-id seam.
 * @param {Function} [options.fetchFn] Optional forge subject lookup transport seam.
 * @returns {Readonly<Object>|null} Wired service, or `null` when unwired.
 */
export function wireTenantRosterSeatFamilyService({
    bridge,
    target,
    rosterPath,
    registry,
    clock,
    createOperationId,
    fetchFn
} = {}) {
    if (!bridge || typeof bridge !== 'object') {
        throw Object.assign(new Error('Tenant roster seat-family wiring requires a FleetControlBridge target.'), {
            code: 'invalid-manual-family-handler-binding'
        });
    }
    const trimmedPath = typeof rosterPath === 'string' ? rosterPath.trim() : '';
    if (!target || !trimmedPath || !registry) {
        bridge.manualFamilyActHandler = null;
        return null;
    }
    const service = createTenantRosterSeatFamilyService({
        ...(clock ? {clock} : {}),
        ...(createOperationId ? {createOperationId} : {}),
        ...(fetchFn ? {fetchFn} : {}),
        registry,
        rosterPath: trimmedPath,
        target
    });
    bridge.manualFamilyActHandler = service;
    return service;
}
