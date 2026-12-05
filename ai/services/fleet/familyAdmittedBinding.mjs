import fs                                    from 'node:fs';
import path                                  from 'node:path';
import {validateIdentityPublicationSnapshot} from '../shared/identityPublicationClient.mjs';
import {familyMembershipKey}                 from '../shared/identityPublicationKeys.mjs';
import {
    isIdentityPublicationIdentifier,
    isIdentityPublicationSubject
} from '../shared/identityPublicationOperation.mjs';
import {wireManualFamilyActHandler}   from './familyManualAct.mjs';
import {openFamilyPublicationJournal} from './familyPublicationJournal.mjs';
import {normalizeExpectedPlaneTarget} from './mcpWireParsing.mjs';

/**
 * @module ai/services/fleet/familyAdmittedBinding
 * @summary Authenticated host-facing Fleet binding projection and composed Fleet publisher runtime.
 *
 * Projects a seat's current admitted membership strictly from a qualified Memory Core snapshot
 * joined with Fleet's pending publication journal and unresolved managed-removal state. Local
 * registry presence, historical receipts, wrong credentials, wrong targets, and retired or stale
 * incarnations never upgrade present authority. Also composes the production Fleet publisher
 * (journal + registry baseline/lifecycle retention + manual family acts + class-9 issuer +
 * admitted binding projection) over one qualified Memory Core source.
 */

const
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
    PENDING_KEYS = Object.freeze(['incarnation', 'kind', 'operationId', 'operationKind', 'phase', 'removalId', 'seatId']),
    PROJECTION_STATUSES = new Set(['admitted', 'pending', 'refused', 'unavailable']),
    PENDING_KINDS = new Set(['baseline', 'replacement', 'retirement']),
    LIFECYCLE_KINDS = new Set(['baseline', 'bind', 'rekey', 'retire']),
    SAFE_CODE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** @summary Checks for a plain JSON-compatible object with no custom prototype chain. */
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** @summary Checks that a plain object owns exactly the named keys. */
const hasExactKeys = (value, keys) => isPlainObject(value) &&
    Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));

/** @summary Checks for a safe non-negative integer without `-0`. */
const isNonNegInt = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);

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

/** @summary Checks strict equality between two normalized provider subjects. */
function sameSubject(left, right) {
    return Boolean(left && right) &&
        left.authProvider === right.authProvider &&
        left.providerBaseUrl === right.providerBaseUrl &&
        left.providerUserId === right.providerUserId;
}

/** @summary Builds a closed, secret-free admitted-binding projection payload. */
function boundedProjection({status, code = null, seatId = null, target = null, binding = null, pending = null}) {
    return freeze({
        binding,
        code,
        pending,
        seatId,
        status,
        target: target ? {planeId: target.planeId, dataRoot: target.dataRoot} : null
    });
}

/** @summary Validates and normalizes the closed host binding query parameters. */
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

/** @summary Reads restrictive pending retirement/replacement state from journal and registry. */
function inspectPendingForSeat({journal, registry, seatId, activeIncarnation, admittedByIncarnation = new Map()}) {
    let entries = [];
    if (journal) {
        try {
            entries = journal.listEntries();
        } catch {
            return {ok: false, code: 'journal-unavailable'};
        }
    }

    let pendingRemovals = [], transitions = [];
    if (registry) {
        try {
            if (typeof registry.getPendingRemovals === 'function') {
                pendingRemovals = registry.getPendingRemovals() ?? [];
            }
            if (typeof registry.getPublicationTransitions === 'function') {
                transitions = registry.getPublicationTransitions() ?? [];
            }
        } catch {
            return {ok: false, code: 'registry-unavailable'};
        }
    }

    const acceptedIds = new Set(
        entries.filter(item => item.state === 'accepted').map(item => item.operation.operationId)
    );

    let pendingBaseline = null, pendingRetirement = null, pendingReplacement = null;

    for (const item of entries) {
        if (item.state === 'accepted') continue;
        const op = item.operation;
        if (op.kind === 'baseline') {
            pendingBaseline ??= {
                incarnation  : null,
                kind         : 'baseline',
                operationId  : op.operationId,
                operationKind: 'baseline',
                phase        : item.state,
                removalId    : null,
                seatId       : null
            };
            continue;
        }
        if (op.kind === 'retire') {
            const matches = (activeIncarnation && op.binding.incarnation === activeIncarnation) ||
                op.binding.seatId === seatId;
            if (matches && !pendingRetirement) {
                pendingRetirement = {
                    incarnation  : op.binding.incarnation,
                    kind         : 'retirement',
                    operationId  : op.operationId,
                    operationKind: 'retire',
                    phase        : item.state,
                    removalId    : op.removal.operationId,
                    seatId       : op.binding.seatId
                };
            }
            continue;
        }
        if (op.kind === 'rekey') {
            const matches = (activeIncarnation && op.binding.incarnation === activeIncarnation) ||
                op.binding.seatId === seatId ||
                op.newSeatId === seatId;
            if (matches && !pendingReplacement) {
                pendingReplacement = {
                    incarnation  : op.binding.incarnation,
                    kind         : 'replacement',
                    operationId  : op.operationId,
                    operationKind: 'rekey',
                    phase        : item.state,
                    removalId    : null,
                    seatId       : op.newSeatId
                };
            }
            continue;
        }
        if (op.kind === 'bind') {
            const matches = (activeIncarnation && op.binding.incarnation === activeIncarnation) ||
                op.binding.seatId === seatId;
            if (matches && !pendingReplacement) {
                pendingReplacement = {
                    incarnation  : op.binding.incarnation,
                    kind         : 'replacement',
                    operationId  : op.operationId,
                    operationKind: 'bind',
                    phase        : item.state,
                    removalId    : null,
                    seatId       : op.binding.seatId
                };
            }
        }
    }

    if (!pendingRetirement) {
        for (const removal of pendingRemovals) {
            const matches = (activeIncarnation && removal.incarnation === activeIncarnation) ||
                removal.seatId === seatId;
            if (matches) {
                pendingRetirement = {
                    incarnation  : removal.incarnation ?? null,
                    kind         : 'retirement',
                    operationId  : null,
                    operationKind: 'retire',
                    phase        : 'removal-in-progress',
                    removalId    : removal.removalId ?? null,
                    seatId       : removal.seatId ?? null
                };
                break;
            }
        }
    }

    for (const transition of transitions) {
        if (transition.retainedOperationId && acceptedIds.has(transition.retainedOperationId)) continue;
        const admitted = admittedByIncarnation.get(transition.incarnation) ?? null;
        if (transition.kind === 'bind' && admitted) continue;
        if (transition.kind === 'rekey' && admitted && (admitted.retired || admitted.currentSeatId === transition.newSeatId)) continue;
        if (transition.kind === 'retire' && admitted?.retired) continue;
        const phase = transition.retainedOperationId ? 'prepared' : 'unretained';
        if (transition.kind === 'retire' && !pendingRetirement) {
            const matches = (activeIncarnation && transition.incarnation === activeIncarnation) ||
                transition.seatId === seatId;
            if (matches) {
                pendingRetirement = {
                    incarnation  : transition.incarnation,
                    kind         : 'retirement',
                    operationId  : transition.retainedOperationId ?? null,
                    operationKind: 'retire',
                    phase,
                    removalId    : transition.removal?.operationId ?? null,
                    seatId       : transition.seatId
                };
            }
        } else if (transition.kind === 'rekey' && !pendingReplacement) {
            const matches = (activeIncarnation && transition.incarnation === activeIncarnation) ||
                transition.seatId === seatId ||
                transition.newSeatId === seatId;
            if (matches) {
                pendingReplacement = {
                    incarnation  : transition.incarnation,
                    kind         : 'replacement',
                    operationId  : transition.retainedOperationId ?? null,
                    operationKind: 'rekey',
                    phase,
                    removalId    : null,
                    seatId       : transition.newSeatId
                };
            }
        } else if (transition.kind === 'bind' && !pendingReplacement) {
            const matches = (activeIncarnation && transition.incarnation === activeIncarnation) ||
                transition.seatId === seatId;
            if (matches) {
                pendingReplacement = {
                    incarnation  : transition.incarnation,
                    kind         : 'replacement',
                    operationId  : transition.retainedOperationId ?? null,
                    operationKind: 'bind',
                    phase,
                    removalId    : null,
                    seatId       : transition.seatId
                };
            }
        }
    }

    return {ok: true, pendingBaseline, pendingReplacement, pendingRetirement};
}

/**
 * @summary Creates the authenticated Fleet admitted-binding reader backed by a qualified Memory
 * Core snapshot reader and Fleet's pending publication state. Never caches snapshots and never
 * upgrades local registry presence, stale incarnations, or historical receipts into `admitted`.
 * @param {Object} options
 * @param {Object} options.target Independently observed `{planeId, dataRoot}` target.
 * @param {Function} options.readSnapshot Async qualified Memory Core snapshot reader.
 * @param {Object|null} [options.journal=null] Opened `openFamilyPublicationJournal` instance.
 * @param {Object|null} [options.registry=null] FleetRegistryService exposing pending removals/transitions.
 * @returns {Readonly<{readAdmittedBinding: Function}>}
 */
export function createAdmittedBindingReader({target, readSnapshot, journal = null, registry = null} = {}) {
    const normalizedTarget = normalizeExpectedPlaneTarget(target);
    if (!normalizedTarget || typeof readSnapshot !== 'function') {
        throw Object.assign(new Error('Admitted binding reader requires a valid target and readSnapshot function.'), {
            code: 'invalid-admitted-binding-reader'
        });
    }

    return Object.freeze({
        /**
         * @summary Reads the seat's current admitted membership binding and pending transition state.
         * @param {Object} params Closed `{seatId, target, incarnation?, providerSubject?}`.
         * @returns {Promise<Readonly<Object>>}
         */
        async readAdmittedBinding(params) {
            const parsed = parseAdmittedBindingQuery(params);
            if (!parsed.ok) {
                return boundedProjection({status: 'refused', code: parsed.code});
            }
            const {seatId, target: requestedTarget, incarnation, providerSubject} = parsed.query;

            if (requestedTarget.planeId !== normalizedTarget.planeId ||
                requestedTarget.dataRoot !== normalizedTarget.dataRoot) {
                return boundedProjection({
                    code  : 'target-mismatch',
                    seatId,
                    status: 'unavailable',
                    target: normalizedTarget
                });
            }

            let raw;
            try {
                raw = await readSnapshot();
            } catch {
                return boundedProjection({
                    code  : 'family-source-unavailable',
                    seatId,
                    status: 'unavailable',
                    target: normalizedTarget
                });
            }
            if (raw?.state !== 'available') {
                return boundedProjection({
                    code  : safeCode(raw?.code, 'family-source-unavailable'),
                    seatId,
                    status: 'unavailable',
                    target: normalizedTarget
                });
            }
            const checked = validateIdentityPublicationSnapshot(raw.snapshot, normalizedTarget);
            if (!checked.valid) {
                return boundedProjection({
                    code  : safeCode(checked.code, 'family-snapshot-invalid'),
                    seatId,
                    status: 'unavailable',
                    target: normalizedTarget
                });
            }
            const snapshot = checked.snapshot;

            const activeMatches           = [];
            const admittedByIncarnation   = new Map();
            let   retiredIncarnationMatch = false;

            for (const subjectRecord of snapshot.subjects) {
                const membershipById = new Map(
                    subjectRecord.source.memberships.map(member => [member.bindingId, member])
                );
                for (const entry of subjectRecord.bindings) {
                    const member = membershipById.get(entry.bindingId);
                    admittedByIncarnation.set(entry.binding.incarnation, {
                        currentSeatId: entry.currentSeatId,
                        retired      : member?.until !== null
                    });
                    if (member?.until === null && entry.currentSeatId === seatId) {
                        activeMatches.push({entry, subjectRecord});
                    } else if (member?.until !== null && (
                        (incarnation !== null && entry.binding.incarnation === incarnation) ||
                        (incarnation === null && entry.currentSeatId === seatId)
                    )) {
                        retiredIncarnationMatch = true;
                    }
                }
            }

            if (activeMatches.length > 1) {
                return boundedProjection({
                    code  : 'ambiguous-active-binding',
                    seatId,
                    status: 'unavailable',
                    target: normalizedTarget
                });
            }

            const activeIncarnation = activeMatches[0]?.entry.binding.incarnation ?? incarnation;
            const pendingState      = inspectPendingForSeat({journal, registry, seatId, activeIncarnation, admittedByIncarnation});
            if (!pendingState.ok) {
                return boundedProjection({
                    code  : pendingState.code,
                    seatId,
                    status: 'unavailable',
                    target: normalizedTarget
                });
            }

            if (pendingState.pendingBaseline) {
                return boundedProjection({
                    code   : 'baseline-pending',
                    pending: pendingState.pendingBaseline,
                    seatId,
                    status : 'pending',
                    target : normalizedTarget
                });
            }

            if (activeMatches.length === 0) {
                if (incarnation !== null && retiredIncarnationMatch) {
                    return boundedProjection({
                        code  : 'binding-retired',
                        seatId,
                        status: 'refused',
                        target: normalizedTarget
                    });
                }
                if (pendingState.pendingReplacement &&
                    (incarnation === null || pendingState.pendingReplacement.incarnation === incarnation)) {
                    return boundedProjection({
                        code   : pendingState.pendingReplacement.operationKind === 'bind' ? 'pending-bind' : 'pending-replacement',
                        pending: pendingState.pendingReplacement,
                        seatId,
                        status : 'pending',
                        target : normalizedTarget
                    });
                }
                return boundedProjection({
                    code  : retiredIncarnationMatch ? 'binding-retired' : 'binding-not-admitted',
                    seatId,
                    status: 'refused',
                    target: normalizedTarget
                });
            }

            const {entry, subjectRecord} = activeMatches[0];
            const binding                = {
                admissionRevision         : subjectRecord.admissionRevision,
                admittedMembershipRevision: subjectRecord.membershipRevision,
                bindingId                 : entry.bindingId,
                incarnation               : entry.binding.incarnation,
                planeRevision             : snapshot.revision,
                providerSubject           : {
                    authProvider   : subjectRecord.subject.authProvider,
                    providerBaseUrl: subjectRecord.subject.providerBaseUrl,
                    providerUserId : subjectRecord.subject.providerUserId
                },
                seatId: entry.currentSeatId
            };

            if (incarnation !== null && binding.incarnation !== incarnation) {
                return boundedProjection({
                    binding,
                    code  : retiredIncarnationMatch ? 'binding-retired' : 'incarnation-mismatch',
                    seatId,
                    status: 'refused',
                    target: normalizedTarget
                });
            }
            if (providerSubject !== null && !sameSubject(binding.providerSubject, providerSubject)) {
                return boundedProjection({
                    binding,
                    code  : 'subject-mismatch',
                    seatId,
                    status: 'refused',
                    target: normalizedTarget
                });
            }

            if (pendingState.pendingRetirement) {
                return boundedProjection({
                    binding,
                    code   : 'pending-retirement',
                    pending: pendingState.pendingRetirement,
                    seatId,
                    status : 'pending',
                    target : normalizedTarget
                });
            }
            if (pendingState.pendingReplacement) {
                return boundedProjection({
                    binding,
                    code   : 'pending-replacement',
                    pending: pendingState.pendingReplacement,
                    seatId,
                    status : 'pending',
                    target : normalizedTarget
                });
            }

            return boundedProjection({
                binding,
                code   : null,
                pending: null,
                seatId,
                status : 'admitted',
                target : normalizedTarget
            });
        }
    });
}

/**
 * @summary Wires the admitted-binding reader onto `FleetControlBridge`, or clears it explicitly
 * when target/source dependencies are absent.
 * @param {Object} options
 * @param {Object} options.bridge FleetControlBridge owner receiving `admittedBindingReader`.
 * @param {Object|null} options.target Independently observed `{planeId, dataRoot}` target.
 * @param {Function|null} options.readSnapshot Qualified Memory Core snapshot reader.
 * @param {Object|null} [options.journal=null] Opened `openFamilyPublicationJournal` instance.
 * @param {Object|null} [options.registry=null] FleetRegistryService owner.
 * @returns {Readonly<Object>|null}
 */
export function wireAdmittedBindingReader({bridge, target, readSnapshot, journal = null, registry = null} = {}) {
    if (!bridge || typeof bridge !== 'object') {
        throw Object.assign(new Error('Admitted binding wiring requires a FleetControlBridge target.'), {
            code: 'invalid-admitted-binding-wiring'
        });
    }
    if (!target || typeof readSnapshot !== 'function') {
        bridge.admittedBindingReader = null;
        return null;
    }
    const reader = createAdmittedBindingReader({journal, readSnapshot, registry, target});
    bridge.admittedBindingReader = reader;
    return reader;
}

/**
 * @summary Composes the production Fleet family-publication runtime over one qualified Memory Core
 * source: durable publication journal, baseline capture, lifecycle-intent retention & FIFO queue
 * issuance, typed manual family confirm/correct handlers, and the host-facing admitted binding
 * projection. Manual acts always enforce fresh `operatesSeat` authority; lifecycle sync never
 * bypasses manual authority or out-of-order queues.
 * @param {Object} options
 * @param {Object} options.target Independently observed `{planeId, dataRoot}` target.
 * @param {String} options.issuer Stable publication issuer from class-9 signing custody.
 * @param {String} options.journalDirectory Owner-controlled directory for `publication-intents.json`.
 * @param {Object} options.registry FleetRegistryService instance.
 * @param {Object} options.bridge FleetControlBridge instance.
 * @param {Function} options.createIssuer Factory (`app.createFamilyPublicationIssuer`).
 * @param {Function} options.readSnapshot Qualified MC `readSnapshot()` reader.
 * @param {Function} options.readPublicationObservation Qualified MC `readPublicationObservation(opts)` reader.
 * @param {Function} options.readLineage Qualified MC `readLineage()` reader returning verifier trust.
 * @param {Function} [options.clock] Optional shared wall-clock seam.
 * @param {Function} [options.createOperationId] Optional operation-id seam for manual acts.
 * @param {Function} [options.fetchFn] Optional forge subject lookup transport seam.
 * @param {Function} [options.lifecycleAuthorize] Optional lifecycle authority hook.
 * @returns {Readonly<Object>} `{journal, issuer, manualHandler, bindingReader, ensureBaseline, syncLifecycle, readAdmittedBinding, close}`.
 */
export function createComposedFamilyPublisher({
    target,
    issuer,
    journalDirectory,
    registry,
    bridge,
    createIssuer,
    readSnapshot,
    readPublicationObservation,
    readLineage,
    clock,
    createOperationId,
    fetchFn,
    lifecycleAuthorize = null
} = {}) {
    const normalizedTarget = normalizeExpectedPlaneTarget(target);
    if (!normalizedTarget || !isIdentityPublicationIdentifier(issuer) ||
        typeof journalDirectory !== 'string' || !path.isAbsolute(journalDirectory) ||
        !registry || !bridge || typeof createIssuer !== 'function' ||
        typeof readSnapshot !== 'function' || typeof readPublicationObservation !== 'function' ||
        typeof readLineage !== 'function') {
        throw Object.assign(new Error('Composed family publisher requires bound target, issuer, journal directory, registry, bridge, issuer factory, and qualified MC readers.'), {
            code: 'invalid-composed-publisher-binding'
        });
    }

    const journal = openFamilyPublicationJournal({
        directory: journalDirectory,
        issuer,
        readPublicationObservation,
        target   : normalizedTarget
    });

    const issuerInstance = createIssuer({
        authorize: async ctx => {
            const kind = ctx?.operation?.kind;
            if (kind === 'confirm' || kind === 'correct') {
                if (typeof ctx?.authorityContext?.authorize !== 'function') {
                    return {authorized: false, code: 'manual-authority-required'};
                }
                return ctx.authorityContext.authorize(ctx);
            }
            if (LIFECYCLE_KINDS.has(kind)) {
                if (ctx?.authorityContext?.lifecycleAuthorized !== true) {
                    return {authorized: false, code: 'lifecycle-authority-required'};
                }
                return typeof lifecycleAuthorize === 'function'
                    ? lifecycleAuthorize(ctx)
                    : {authorized: true};
            }
            return {authorized: false, code: 'unsupported-operation-kind'};
        },
        ...(clock ? {clock} : {}),
        journal
    });

    async function readBoundLineage() {
        let trust;
        try {
            trust = await readLineage();
        } catch {
            return {ok: false, code: 'verifier-trust-unavailable'};
        }
        if (trust?.state !== 'available' || !trust.lineage || trust.issuer !== issuer) {
            return {ok: false, code: safeCode(trust?.code, 'verifier-trust-unavailable')};
        }
        return {ok: true, expectedLineage: trust.lineage};
    }

    const issueManualOperation = async ({authorize, operationId, target: opTarget}) => {
        const lineage = await readBoundLineage();
        if (!lineage.ok) {
            return freeze({state: 'unavailable', code: lineage.code, operationId});
        }
        return issuerInstance.issue({
            authorityContext: {authorize},
            expectedIssuer  : issuer,
            expectedLineage : lineage.expectedLineage,
            expectedTarget  : opTarget ?? normalizedTarget,
            operationId
        });
    };

    const manualHandler = wireManualFamilyActHandler({
        bridge,
        ...(clock ? {clock} : {}),
        ...(createOperationId ? {createOperationId} : {}),
        issueOperation: issueManualOperation,
        journal,
        readSnapshot,
        registry,
        target        : normalizedTarget
    });

    const bindingReader = wireAdmittedBindingReader({
        bridge,
        journal,
        readSnapshot,
        registry,
        target: normalizedTarget
    });

    async function ensureBaseline({fetchFn: callFetch = fetchFn} = {}) {
        const lineage = await readBoundLineage();
        if (!lineage.ok) {
            return freeze({state: 'unavailable', code: lineage.code});
        }
        let prepared;
        try {
            prepared = await registry.preparePublicationBaseline({
                expectedLineage: lineage.expectedLineage,
                fetchFn        : callFetch,
                journal
            });
        } catch (error) {
            return freeze({state: 'unavailable', code: safeCode(error?.code, 'journal-unavailable')});
        }
        if (prepared?.state === 'accepted') {
            return freeze({state: 'accepted', operationId: prepared.operation.operationId, digest: prepared.digest, receipt: prepared.receipt});
        }
        if (prepared?.state !== 'prepared' && prepared?.state !== 'dispatched') {
            return freeze(prepared ?? {state: 'unavailable', code: 'baseline-capture-unavailable'});
        }
        return issuerInstance.issue({
            authorityContext: {lifecycleAuthorized: true},
            expectedIssuer  : issuer,
            expectedLineage : lineage.expectedLineage,
            expectedTarget  : normalizedTarget,
            operationId     : prepared.operation.operationId
        });
    }

    async function syncLifecycle({fetchFn: callFetch = fetchFn} = {}) {
        const lineage = await readBoundLineage();
        if (!lineage.ok) {
            return freeze({state: 'unavailable', code: lineage.code, outcomes: []});
        }
        let retained;
        try {
            retained = await registry.retainPublicationLifecycleIntents({
                fetchFn     : callFetch,
                journal,
                readSnapshot
            });
        } catch (error) {
            return freeze({state: 'unavailable', code: safeCode(error?.code, 'journal-unavailable'), outcomes: []});
        }
        if (retained?.state !== 'retained') {
            return freeze({state: retained?.state ?? 'unavailable', code: safeCode(retained?.code, 'lifecycle-retention-unavailable'), outcomes: []});
        }

        let entries;
        try {
            entries = journal.listEntries();
        } catch (error) {
            return freeze({state: 'unavailable', code: safeCode(error?.code, 'journal-unavailable'), outcomes: []});
        }

        const outcomes      = [];
        const blockedQueues = new Set();
        let   baselineOpen  = false;

        for (const entry of entries) {
            if (entry.state === 'accepted') continue;
            const kind = entry.operation.kind;
            if (entry.queue === null) {
                const outcome = await issuerInstance.issue({
                    authorityContext: {lifecycleAuthorized: true},
                    expectedIssuer  : issuer,
                    expectedLineage : lineage.expectedLineage,
                    expectedTarget  : normalizedTarget,
                    operationId     : entry.operation.operationId
                });
                outcomes.push(outcome);
                if (!['accepted', 'already-accepted', 'idempotent'].includes(outcome.state)) {
                    baselineOpen = true;
                }
                continue;
            }
            if (baselineOpen || blockedQueues.has(entry.queue)) continue;
            if (!LIFECYCLE_KINDS.has(kind)) {
                blockedQueues.add(entry.queue);
                continue;
            }
            const outcome = await issuerInstance.issue({
                authorityContext: {lifecycleAuthorized: true},
                expectedIssuer  : issuer,
                expectedLineage : lineage.expectedLineage,
                expectedTarget  : normalizedTarget,
                operationId     : entry.operation.operationId
            });
            outcomes.push(outcome);
            if (!['accepted', 'already-accepted', 'idempotent'].includes(outcome.state)) {
                blockedQueues.add(entry.queue);
            }
        }

        return freeze({outcomes, state: 'synced'});
    }

    function close() {
        if (manualHandler && bridge.manualFamilyActHandler === manualHandler) {
            bridge.manualFamilyActHandler = null;
        }
        if (bindingReader && bridge.admittedBindingReader === bindingReader) {
            bridge.admittedBindingReader = null;
        }
    }

    return Object.freeze({
        bindingReader,
        close,
        ensureBaseline,
        issuer             : issuerInstance,
        journal,
        manualHandler,
        readAdmittedBinding: bindingReader.readAdmittedBinding,
        syncLifecycle
    });
}
