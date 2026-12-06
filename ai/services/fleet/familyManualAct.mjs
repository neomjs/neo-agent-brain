import crypto                                from 'node:crypto';
import {validateIdentityPublicationSnapshot} from '../shared/identityPublicationClient.mjs';
import {IDENTITY_PUBLICATION_LIMITS, isIdentityPublicationFamily,
        isIdentityPublicationIdentifier, isIdentityPublicationModel,
        validateIdentityPublicationOperation}                    from '../shared/identityPublicationOperation.mjs';
import {resolveSeatBindingIncarnation} from './familyLifecycleIntent.mjs';
import {normalizeExpectedPlaneTarget} from './mcpWireParsing.mjs';
import {isOwnerPrincipal}             from './SeatOperatorRegistryService.mjs';

/**
 * @module ai/services/fleet/familyManualAct
 * @summary Server-owned producer for narrow manual family confirmations (`confirmSeatFamily`) and
 * corrections (`correctSeatFamily`). Stamps authenticated principal and provenance exclusively from
 * the Fleet admission context (rejecting forged provenance and ordinary seat credentials), binds
 * active admitted seat state from a qualified Memory Core snapshot, checks any expected selection,
 * and persists durable retry intent before issuance, freshly re-checks `operatesSeat` at the issuance boundary while preserving
 * distinct failure codes, and returns only bounded secret-free status or receipt data to the Body.
 */

const
    SELECTION_KEYS = ['incarnation', 'admissionRevision', 'membershipRevision'],
    CONFIRM_PARAM_KEYS = new Set([
        'family', 'model', 'newFamily', 'retryToken', 'seatId', 'target', 'unattestedReason'
    ]),
    CORRECT_PARAM_KEYS = new Set([
        'family', 'model', 'newFamily', 'reason', 'retryToken', 'seatId', 'target',
        'targetAdmissionId', 'unattestedReason'
    ]),
    FORGED_PROVENANCE_KEYS = new Set([
        'admittedPrincipal', 'binding', 'confirmedBy', 'effectiveAt', 'envelope',
        'expectedAdmissionRevision', 'expectedMembershipRevision', 'incarnation', 'kid',
        'operationId', 'operatorPrincipal', 'ownerPrincipal', 'principal', 'privateKey',
        'provenance', 'signature', 'subject'
    ]),
    RECEIPT_KEYS = Object.freeze([
        'admissionId', 'admissionRevision', 'admittedAt', 'bindingIds',
        'kind', 'membershipRevision', 'operationId', 'revision'
    ]),
    VALID_OUTCOME_STATUSES = new Set([
        'accepted', 'already-accepted', 'ambiguous', 'conflict',
        'idempotent', 'pending', 'reconcile-required', 'refused', 'unavailable'
    ]),
    DISTINCT_OPERATOR_REFUSALS = new Set(['no-principal', 'unknown-seat', 'unowned', 'other-operator']),
    SAFE_CODE_RE               = /^[a-z0-9][a-z0-9-]{0,63}$/,
    CONTROL_CHAR_RE            = /[\u0000-\u001f\u007f]/u;

/** @summary Checks for a plain object with no custom prototype chain. */
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** @summary Checks a bounded non-empty trimmed reason string without control characters. */
function isBoundedReason(value) {
    return typeof value === 'string' && value.length > 0 && value.trim() === value &&
        !CONTROL_CHAR_RE.test(value) && Buffer.byteLength(JSON.stringify(value), 'utf8') <= IDENTITY_PUBLICATION_LIMITS.reasonBytes;
}

/** @summary Checks a safe non-negative integer representable as a finite timestamp. */
const isValidTimestamp = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0) &&
    Number.isFinite(new Date(value).getTime());

/** @summary Clamps diagnostic codes to safe bounded tokens. */
function safeCode(value, fallback) {
    return typeof value === 'string' && SAFE_CODE_RE.test(value) ? value : fallback;
}

/** @summary Recursively freezes a detached response object. */
function freeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
}

/** @summary Builds a closed, secret-free response object safe to cross the Fleet wire to the Body. */
function boundedResponse({status, code = null, kind, seatId = null, operationId = null, digest = null, receipt = null}) {
    return freeze({
        code,
        digest,
        kind,
        operationId,
        receipt: sanitizeReceipt(receipt),
        seatId,
        status
    });
}

/** @summary Copies only the closed receipt schema, stripping any delivery, key, or envelope extras. */
function sanitizeReceipt(receipt) {
    if (!isPlainObject(receipt) || !RECEIPT_KEYS.every(key => Object.hasOwn(receipt, key))) return null;
    if (!isIdentityPublicationIdentifier(receipt.operationId) ||
        !['baseline', 'bind', 'retire', 'rekey', 'confirm', 'correct'].includes(receipt.kind) ||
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

/** @summary Locates the unique currently active admitted binding for a seat in a qualified snapshot. */
function findActiveAdmittedBinding(snapshot, seatId) {
    const matches = [];
    for (const subjectRecord of snapshot.subjects) {
        const activeIds = new Set(
            subjectRecord.source.memberships
                .filter(member => member.until === null)
                .map(member => member.bindingId)
        );
        for (const entry of subjectRecord.bindings) {
            if (entry.currentSeatId === seatId && activeIds.has(entry.bindingId)) {
                matches.push({entry, subjectRecord});
            }
        }
    }
    if (matches.length === 0) return {code: 'seat-not-admitted', status: 'refused'};
    if (matches.length > 1)   return {code: 'admitted-binding-ambiguous', status: 'unavailable'};
    return {active: matches[0], status: 'found'};
}

/** @summary Compares a caller's observed selection to canonical state without giving the selection authority. */
function matchesSelection(selection, incarnation, admissionRevision, membershipRevision) {
    return selection === null ||
        (selection.incarnation === incarnation && selection.admissionRevision === admissionRevision &&
            selection.membershipRevision === membershipRevision);
}

/** @summary Checks whether a retry request carries the exact same semantic intent as a retained act. */
function matchesPriorSemanticIntent(priorOp, kind, params, principal) {
    if (priorOp.kind !== kind || priorOp.operatorPrincipal !== principal || priorOp.binding.seatId !== params.seatId) {
        return false;
    }
    if (!matchesSelection(params.selection, priorOp.binding.incarnation, priorOp.expectedAdmissionRevision, priorOp.expectedMembershipRevision) ||
        priorOp.family !== params.family || priorOp.newFamily !== params.newFamily ||
        priorOp.model !== params.model || priorOp.unattestedReason !== params.unattestedReason) {
        return false;
    }
    if (kind === 'correct') {
        return priorOp.targetAdmissionId === params.targetAdmissionId && priorOp.reason === params.reason;
    }
    return true;
}

/** @summary Validates closed input shape and rejects forged provenance or unknown keys fail-closed. */
function validateManualParams(kind, params) {
    const seatId = typeof params?.seatId === 'string' && isIdentityPublicationIdentifier(params.seatId)
        ? params.seatId
        : null;

    if (!isPlainObject(params)) {
        return {code: 'invalid-input', seatId, status: 'refused'};
    }

    const allowedKeys = kind === 'correct' ? CORRECT_PARAM_KEYS : CONFIRM_PARAM_KEYS;
    for (const key of Object.keys(params)) {
        if (FORGED_PROVENANCE_KEYS.has(key)) {
            return {code: 'forged-provenance', seatId, status: 'refused'};
        }
        if (!allowedKeys.has(key) && key !== 'selection') {
            return {code: 'invalid-input', seatId, status: 'refused'};
        }
    }

    for (const requiredKey of allowedKeys) {
        if (!Object.hasOwn(params, requiredKey)) {
            return {code: 'invalid-input', seatId, status: 'refused'};
        }
    }

    if (!seatId) {
        return {code: 'invalid-seat-id', seatId: null, status: 'refused'};
    }
    if (!isIdentityPublicationIdentifier(params.retryToken)) {
        return {code: 'invalid-retry-token', seatId, status: 'refused'};
    }
    const target = normalizeExpectedPlaneTarget(params.target);
    if (!target) {
        return {code: 'invalid-target', seatId, status: 'refused'};
    }
    if (!isIdentityPublicationFamily(params.family)) {
        return {code: 'invalid-family', seatId, status: 'refused'};
    }
    if (typeof params.newFamily !== 'boolean') {
        return {code: 'invalid-new-family', seatId, status: 'refused'};
    }
    if (params.model === null) {
        if (!isBoundedReason(params.unattestedReason)) {
            return {code: 'invalid-unattested-reason', seatId, status: 'refused'};
        }
    } else if (!isIdentityPublicationModel(params.model) || params.unattestedReason !== null) {
        return {code: 'invalid-model', seatId, status: 'refused'};
    }
    if (kind === 'correct') {
        if (!isIdentityPublicationIdentifier(params.targetAdmissionId)) {
            return {code: 'invalid-target-admission', seatId, status: 'refused'};
        }
        if (!isBoundedReason(params.reason)) {
            return {code: 'invalid-correction-reason', seatId, status: 'refused'};
        }
    }

    const hasSelection = Object.hasOwn(params, 'selection');
    const selection = hasSelection ? params.selection : null;
    if (hasSelection && (!isPlainObject(selection) || Object.keys(selection).length !== SELECTION_KEYS.length ||
        SELECTION_KEYS.some(key => !Object.hasOwn(selection, key)) ||
        !isIdentityPublicationIdentifier(selection.incarnation) ||
        [selection.admissionRevision, selection.membershipRevision].some(revision =>
            !Number.isSafeInteger(revision) || revision < 0 || Object.is(revision, -0)))) {
        return {code: 'invalid-selection', seatId, status: 'refused'};
    }

    return {seatId, selection: selection && {...selection}, status: 'valid', target};
}

/** @summary Verifies authenticated admission context without trusting caller params or seat credentials. */
function validateAdmission(admission) {
    if (!isPlainObject(admission)) {
        return {code: 'no-principal', status: 'refused'};
    }
    if (admission.source === 'seat-token' || admission.authSource === 'seat-token' || admission.isSeatCredential === true) {
        return {code: 'seat-credential-refused', status: 'refused'};
    }
    if (!isOwnerPrincipal(admission.ownerPrincipal)) {
        return {code: 'no-principal', status: 'refused'};
    }
    return {principal: admission.ownerPrincipal, status: 'valid'};
}

/** @summary Validates request + admission when no manual family handler is wired, keeping refusals fail-closed. */
export function unwiredManualFamilyActResponse(kind, params, admission = null) {
    const checkedParams = validateManualParams(kind, params);
    if (checkedParams.status !== 'valid') {
        return boundedResponse({code: checkedParams.code, kind, seatId: checkedParams.seatId, status: checkedParams.status});
    }
    const checkedAdmission = validateAdmission(admission);
    if (checkedAdmission.status !== 'valid') {
        return boundedResponse({code: checkedAdmission.code, kind, seatId: checkedParams.seatId, status: checkedAdmission.status});
    }
    return boundedResponse({
        code  : 'manual-family-handler-not-wired',
        kind,
        seatId: checkedParams.seatId,
        status: 'unavailable'
    });
}

/**
 * @summary Relays one selected act while keeping verification and issuance on the composed plane.
 * @param {String} kind Either confirm or correct.
 * @param {Object} params Closed manual act request and its observed selection.
 * @param {Function} readIncarnation Reads the mirrored definition's canonical incarnation.
 * @param {Function} submit Sends the act through the authenticated Fleet surface.
 * @returns {Promise<Readonly<Object>>} Bounded result for the selected seat.
 */
export async function relayManualFamilyAct(kind, params, readIncarnation, submit) {
    const checked = validateManualParams(kind, params);
    const {seatId, selection} = checked;
    const respond = (status, code) => boundedResponse({status, code, kind, seatId});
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
        const answer = await submit({...params, selection, target: checked.target});
        const receipt = sanitizeReceipt(answer?.receipt);
        const accepted = ['accepted', 'already-accepted', 'idempotent'].includes(answer?.status);

        if (answer?.kind !== kind || answer.seatId !== seatId || !VALID_OUTCOME_STATUSES.has(answer.status) ||
            (answer.code !== null && safeCode(answer.code, null) === null) ||
            (answer.operationId !== null && !isIdentityPublicationIdentifier(answer.operationId)) ||
            (answer.digest !== null && (typeof answer.digest !== 'string' || !/^[a-f0-9]{64}$/.test(answer.digest))) ||
            (answer.receipt !== null && (!receipt || receipt.kind !== kind || receipt.operationId !== answer.operationId)) ||
            (accepted && (!answer.operationId || !answer.digest || !receipt))) {
            return respond('unavailable', 'manual-family-result-invalid');
        }

        return boundedResponse({status: answer.status, code: answer.code, kind, seatId,
            operationId: answer.operationId, digest: answer.digest, receipt});
    } catch {
        return respond('unavailable', 'manual-family-publication-unavailable');
    }
}

/**
 * @summary Creates the typed manual confirmation and correction producer bound to one plane target,
 * operator registry, durable publication journal, qualified snapshot reader, and issuance boundary.
 * Model declarations, harness read-back, and seat Start never invoke this producer.
 * @param {Object} options
 * @param {Object} options.target Independently resolved `{planeId, dataRoot}` target.
 * @param {Object} options.registry Registry exposing fresh `operatesSeat(principal, seatId)`.
 * @param {Object} options.journal Opened `openFamilyPublicationJournal` instance.
 * @param {Function} options.readSnapshot Qualified Memory Core snapshot reader (`readSnapshot()`).
 * @param {Function} options.issueOperation Issuance boundary receiving retained act + fresh `authorize`.
 * @param {Function} [options.clock=Date.now] Shared wall-clock reader returning Unix ms.
 * @param {Function} [options.createOperationId] Deterministic/UUID operation id generator.
 * @returns {Readonly<Object>} Typed `{confirmSeatFamily, correctSeatFamily}` handlers.
 */
export function createManualFamilyActHandler({
    target,
    registry,
    journal,
    readSnapshot,
    issueOperation,
    clock             = Date.now,
    createOperationId = kind => `op-${kind}-${crypto.randomUUID()}`
} = {}) {
    const normalizedTarget = normalizeExpectedPlaneTarget(target);
    if (!normalizedTarget || !registry || typeof registry.operatesSeat !== 'function' ||
        !journal || typeof journal.prepare !== 'function' || typeof journal.read !== 'function' ||
        typeof readSnapshot !== 'function' || typeof issueOperation !== 'function' ||
        typeof clock !== 'function' || typeof createOperationId !== 'function') {
        throw Object.assign(new Error('Manual family act handler requires valid target, registry, journal, snapshot reader, and issuer.'), {
            code: 'invalid-manual-family-handler-binding'
        });
    }

    /** @summary Checks current `operatesSeat` relation freshly and preserves distinct failure codes. */
    function checkOperatesSeat(principal, seatId) {
        try {
            const relation = registry.operatesSeat(principal, seatId);
            if (relation?.operates === true) return {authorized: true};
            if (relation?.reason === 'unavailable') {
                return {authorized: false, code: 'operator-relation-unavailable', status: 'unavailable'};
            }
            if (DISTINCT_OPERATOR_REFUSALS.has(relation?.reason)) {
                return {authorized: false, code: relation.reason, status: 'refused'};
            }
            return {authorized: false, code: 'operator-relation-unavailable', status: 'unavailable'};
        } catch {
            return {authorized: false, code: 'operator-relation-unavailable', status: 'unavailable'};
        }
    }

    /** @summary Refuses a stale or retiring canonical definition even before Memory Core observes the change. */
    function checkSelectedDefinition(seatId, selection) {
        if (!selection) return {authorized: true};
        try {
            const definition = registry.getDefinition(seatId);
            if (!definition || resolveSeatBindingIncarnation(seatId, definition) !== selection.incarnation) {
                return {authorized: false, code: 'selection-changed', status: 'conflict'};
            }
            const pending = registry.readPublicationPendingState();
            if (pending.state !== 'available') {
                return {authorized: false, code: 'registry-unavailable', status: 'unavailable'};
            }
            if (pending.pendingRemovals.some(entry => entry.incarnation === selection.incarnation)) {
                return {authorized: false, code: 'pending-retirement', status: 'conflict'};
            }
            return {authorized: true};
        } catch {
            return {authorized: false, code: 'registry-unavailable', status: 'unavailable'};
        }
    }

    /** @summary Reads an already-retained manual act for `(principal, seatId, retryToken)` if present. */
    function readRetainedIntent(principal, seatId, retryToken) {
        if (typeof journal.readByIntent !== 'function') return {entry: null, ok: true};
        try {
            return {entry: journal.readByIntent({principal, retryToken, seatId}), ok: true};
        } catch (error) {
            return {code: safeCode(error?.code, 'journal-unavailable'), ok: false};
        }
    }

    /** @summary Reconciles a recovered retained entry against the caller's semantic intent. */
    function resolveRetainedIntent(entry, kind, params, principal, seatId) {
        if (!matchesPriorSemanticIntent(entry.operation, kind, params, principal)) {
            return {
                response: boundedResponse({code: 'intent-conflict', kind, seatId, status: 'conflict'}),
                state   : 'done'
            };
        }
        if (entry.state === 'accepted') {
            return {
                response: boundedResponse({
                    code       : null,
                    digest     : entry.digest,
                    kind,
                    operationId: entry.operation.operationId,
                    receipt    : entry.receipt,
                    seatId,
                    status     : 'accepted'
                }),
                state: 'done'
            };
        }
        return {retained: entry, state: 'retained'};
    }

    /** @summary Shared typed execution path for `confirmSeatFamily` and `correctSeatFamily`. */
    async function execute(kind, params, admission) {
        const checkedParams = validateManualParams(kind, params);
        if (checkedParams.status !== 'valid') {
            return boundedResponse({code: checkedParams.code, kind, seatId: checkedParams.seatId, status: checkedParams.status});
        }
        const {seatId, selection, target: requestTarget} = checkedParams;
        params = {...params, selection};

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

        // Recover an existing retained manual intent for (principal, seatId, retryToken) if present.
        let retained = null;
        const initialLookup = readRetainedIntent(principal, seatId, params.retryToken);
        if (!initialLookup.ok) {
            return boundedResponse({code: initialLookup.code, kind, seatId, status: 'unavailable'});
        }
        if (initialLookup.entry) {
            const resolved = resolveRetainedIntent(initialLookup.entry, kind, params, principal, seatId);
            if (resolved.state === 'done') return resolved.response;
            retained = resolved.retained;
        }

        if (!retained) {
            let snapshotResult = null;
            let snapshotError  = null;
            try {
                snapshotResult = await readSnapshot();
            } catch (error) {
                snapshotError = error;
            }

            // Re-check retained intent after asynchronous snapshot acquisition so a simultaneous
            // identical request recovers the winning act even if the snapshot saw an advanced revision.
            const postSnapshotLookup = readRetainedIntent(principal, seatId, params.retryToken);
            if (!postSnapshotLookup.ok) {
                return boundedResponse({code: postSnapshotLookup.code, kind, seatId, status: 'unavailable'});
            }
            if (postSnapshotLookup.entry) {
                const resolved = resolveRetainedIntent(postSnapshotLookup.entry, kind, params, principal, seatId);
                if (resolved.state === 'done') return resolved.response;
                retained = resolved.retained;
            } else {
                if (snapshotError) {
                    return boundedResponse({
                        code  : safeCode(snapshotError?.code, 'family-source-unavailable'),
                        kind,
                        seatId,
                        status: 'unavailable'
                    });
                }
                if (snapshotResult?.state !== 'available') {
                    return boundedResponse({
                        code  : safeCode(snapshotResult?.code, 'family-source-unavailable'),
                        kind,
                        seatId,
                        status: 'unavailable'
                    });
                }
                const checkedSnapshot = validateIdentityPublicationSnapshot(snapshotResult.snapshot, normalizedTarget);
                if (!checkedSnapshot.valid) {
                    return boundedResponse({
                        code  : checkedSnapshot.code,
                        kind,
                        seatId,
                        status: checkedSnapshot.code === 'family-snapshot-target-mismatch' ? 'refused' : 'unavailable'
                    });
                }

                const bindingLookup = findActiveAdmittedBinding(checkedSnapshot.snapshot, seatId);
                if (bindingLookup.status !== 'found') {
                    return boundedResponse({code: bindingLookup.code, kind, seatId, status: bindingLookup.status});
                }
                const {entry, subjectRecord} = bindingLookup.active;
                if (!matchesSelection(selection, entry.binding.incarnation, subjectRecord.admissionRevision, subjectRecord.membershipRevision)) {
                    return boundedResponse({code: 'selection-changed', kind, seatId, status: 'conflict'});
                }

                const definition = checkSelectedDefinition(seatId, selection);
                if (!definition.authorized) {
                    return boundedResponse({code: definition.code, kind, seatId, status: definition.status});
                }

                if (kind === 'correct') {
                    const original = subjectRecord.source.declarations.find(item => item.admissionId === params.targetAdmissionId);
                    if (!original) {
                        return boundedResponse({code: 'correction-target-not-found', kind, seatId, status: 'refused'});
                    }
                    if (original.bindingId !== entry.bindingId) {
                        return boundedResponse({code: 'correction-binding-mismatch', kind, seatId, status: 'refused'});
                    }
                    if (original.operatorPrincipal !== principal) {
                        return boundedResponse({code: 'correction-principal-mismatch', kind, seatId, status: 'refused'});
                    }
                }

                const effectiveAt = clock();
                const operationId = createOperationId(kind);
                if (!isValidTimestamp(effectiveAt)) {
                    return boundedResponse({code: 'clock-unavailable', kind, seatId, status: 'unavailable'});
                }
                if (!isIdentityPublicationIdentifier(operationId)) {
                    return boundedResponse({code: 'invalid-operation-id', kind, seatId, status: 'unavailable'});
                }

                // Use the seat's current admitted key so post-rekey declarations bind cleanly at MC.
                const admittedBinding = {
                    incarnation: entry.binding.incarnation,
                    seatId     : entry.currentSeatId,
                    subject    : entry.binding.subject
                };

                const candidateOperation = {
                    binding                   : admittedBinding,
                    effectiveAt,
                    expectedAdmissionRevision : subjectRecord.admissionRevision,
                    expectedMembershipRevision: subjectRecord.membershipRevision,
                    family                    : params.family,
                    kind,
                    model                     : params.model,
                    newFamily                 : params.newFamily,
                    operationId,
                    operatorPrincipal         : principal,
                    unattestedReason          : params.unattestedReason,
                    ...(kind === 'correct' ? {reason: params.reason, targetAdmissionId: params.targetAdmissionId} : {})
                };

                const validatedOp = validateIdentityPublicationOperation(candidateOperation);
                if (!validatedOp.valid) {
                    return boundedResponse({code: safeCode(validatedOp.code, 'invalid-operation'), kind, seatId, status: 'refused'});
                }

                try {
                    retained = journal.prepare({operation: candidateOperation, retryToken: params.retryToken});
                } catch (error) {
                    const code = safeCode(error?.code, 'journal-unavailable');
                    if (code === 'intent-conflict') {
                        const raceLookup = readRetainedIntent(principal, seatId, params.retryToken);
                        if (!raceLookup.ok) {
                            return boundedResponse({code: raceLookup.code, kind, seatId, status: 'unavailable'});
                        }
                        if (raceLookup.entry) {
                            const resolved = resolveRetainedIntent(raceLookup.entry, kind, params, principal, seatId);
                            if (resolved.state === 'done') return resolved.response;
                            retained = resolved.retained;
                        }
                    }
                    if (!retained) {
                        return boundedResponse({
                            code,
                            kind,
                            seatId,
                            status: code === 'intent-conflict' ? 'conflict' : 'unavailable'
                        });
                    }
                }
            }
        }

        if (retained.state === 'accepted') {
            return boundedResponse({
                code       : null,
                digest     : retained.digest,
                kind,
                operationId: retained.operation.operationId,
                receipt    : retained.receipt,
                seatId,
                status     : 'accepted'
            });
        }

        // Freshly recheck current operatesSeat at the actual issuance boundary before issuing.
        const checkIssuance = () => {
            const ownership = checkOperatesSeat(principal, seatId);
            return ownership.authorized ? checkSelectedDefinition(seatId, selection) : ownership;
        };
        const issuanceAuthority = checkIssuance();
        if (!issuanceAuthority.authorized) {
            return boundedResponse({
                code       : issuanceAuthority.code,
                digest     : retained.digest,
                kind,
                operationId: retained.operation.operationId,
                seatId,
                status     : issuanceAuthority.status
            });
        }

        const authorize = () => {
            const fresh = checkIssuance();
            return fresh.authorized ? {authorized: true} : {authorized: false, code: fresh.code};
        };

        let outcome;
        try {
            outcome = await issueOperation({
                authorize,
                canonicalOperation: retained.canonicalOperation,
                digest            : retained.digest,
                operation         : retained.operation,
                operationId       : retained.operation.operationId,
                phase             : retained.state,
                target            : normalizedTarget
            });
        } catch (error) {
            return boundedResponse({
                code       : safeCode(error?.code, 'publication-unavailable'),
                digest     : retained.digest,
                kind,
                operationId: retained.operation.operationId,
                seatId,
                status     : 'unavailable'
            });
        }

        const rawStatus = outcome?.state ?? outcome?.status;
        const status    = VALID_OUTCOME_STATUSES.has(rawStatus) ? rawStatus : 'unavailable';
        const code      = ['accepted', 'idempotent', 'already-accepted'].includes(status)
            ? null
            : safeCode(outcome?.code, status === 'unavailable' ? 'publication-unavailable' : 'publication-refused');

        return boundedResponse({
            code,
            digest     : retained.digest,
            kind,
            operationId: retained.operation.operationId,
            receipt    : outcome?.receipt ?? null,
            seatId,
            status
        });
    }

    return Object.freeze({
        /**
         * @summary Admits one typed manual family confirmation through current seat authority.
         * @param {Object} params Closed `{seatId, target, retryToken, family, newFamily, model, unattestedReason, selection?}`.
         * @param {Object|null} admission Server-stamped `{ownerPrincipal}` from Fleet admission context.
         * @returns {Promise<Readonly<Object>>} Bounded secret-free status or receipt.
         */
        confirmSeatFamily(params, admission = null) {
            return execute('confirm', params, admission);
        },

        /**
         * @summary Admits one typed manual family correction naming the original admission and confirming tenure.
         * @param {Object} params Closed `{seatId, target, retryToken, targetAdmissionId, reason, family, newFamily, model, unattestedReason, selection?}`.
         * @param {Object|null} admission Server-stamped `{ownerPrincipal}` from Fleet admission context.
         * @returns {Promise<Readonly<Object>>} Bounded secret-free status or receipt.
         */
        correctSeatFamily(params, admission = null) {
            return execute('correct', params, admission);
        }
    });
}

/**
 * @summary Composes and wires the typed manual family confirmation/correction handler onto a
 * FleetControlBridge instance at composed-Fleet boot. Leaves the seam explicitly unwired (`null`)
 * when required plane/journal/snapshot/issuer dependencies are absent (honest `unavailable`).
 * @param {Object} options
 * @param {Object} options.bridge FleetControlBridge owner receiving `manualFamilyActHandler`.
 * @param {Object|null} options.target Independently observed `{planeId, dataRoot}` target.
 * @param {Object|null} options.registry Seat operator registry exposing `operatesSeat(principal, seatId)`.
 * @param {Object|null} options.journal Opened `openFamilyPublicationJournal` instance.
 * @param {Function|null} options.readSnapshot Qualified Memory Core snapshot reader.
 * @param {Function|null} options.issueOperation Issuance boundary receiving retained act + fresh `authorize`.
 * @param {Function} [options.clock] Optional shared wall-clock seam.
 * @param {Function} [options.createOperationId] Optional operation-id generator seam.
 * @returns {Readonly<Object>|null} Wired handler, or `null` when unwired.
 */
export function wireManualFamilyActHandler({
    bridge,
    target,
    registry,
    journal,
    readSnapshot,
    issueOperation,
    clock,
    createOperationId
} = {}) {
    if (!bridge || typeof bridge !== 'object') {
        throw Object.assign(new Error('Manual family act wiring requires a FleetControlBridge target.'), {
            code: 'invalid-manual-family-handler-binding'
        });
    }
    if (!target || !registry || !journal || !readSnapshot || !issueOperation) {
        bridge.manualFamilyActHandler = null;
        return null;
    }
    const handler = createManualFamilyActHandler({
        ...(clock ? {clock} : {}),
        ...(createOperationId ? {createOperationId} : {}),
        issueOperation,
        journal,
        readSnapshot,
        registry,
        target
    });
    bridge.manualFamilyActHandler = handler;
    return handler;
}
