import path                                  from 'node:path';
import {buildSubjectFamilyProjection}        from '../../graph/identityFamilyProjection.mjs';
import {validateIdentityPublicationSnapshot} from '../shared/identityPublicationClient.mjs';
import {familyMembershipKey}                 from '../shared/identityPublicationKeys.mjs';
import {isIdentityPublicationIdentifier}     from '../shared/identityPublicationOperation.mjs';
import {
    boundedProjection,
    FAMILY_VOCABULARY_LIMIT,
    freeze,
    parseSeatFamilyDetailHostQuery,
    parseSeatFamilyDetailQuery,
    seatFamilyDetailUnavailable,
    parseAdmittedBindingQuery,
    safeCode,
    sameSubject,
    unwiredAdmittedBindingResponse,
    validateAdmittedBindingProjection
} from './familyAdmittedBindingContract.mjs';
import {resolveSeatBindingIncarnation} from './familyLifecycleIntent.mjs';
import {wireManualFamilyActHandler}    from './familyManualAct.mjs';
import {openFamilyPublicationJournal}  from './familyPublicationJournal.mjs';
import {normalizeExpectedPlaneTarget}  from './mcpWireParsing.mjs';

export {
    parseAdmittedBindingQuery,
    unwiredAdmittedBindingResponse,
    validateAdmittedBindingProjection
};

/**
 * @module ai/services/fleet/familyAdmittedBinding
 * @summary Server-side Fleet admitted-binding projection and composed Fleet publisher runtime.
 *
 * Projects a seat's current admitted membership strictly from a qualified Memory Core snapshot
 * joined with a positively readable Fleet publication journal and registry pending-state view.
 * Absent or unreadable journal/registry custody, local registry presence, historical journal
 * receipts, wrong credentials, wrong targets, and retired or stale incarnations never upgrade
 * present authority. Also composes the production Fleet publisher (journal + registry baseline and
 * `definitionChange`-driven lifecycle advancement + manual family acts + class-9 issuer + admitted
 * binding projection) over one qualified Memory Core source.
 */

const LIFECYCLE_KINDS = new Set(['baseline', 'bind', 'rekey', 'retire']);

/**
 * @summary Checks whether a journal `rekey` entry is proved reflected by the current qualified
 * Memory Core snapshot's monotonic `membershipRevision`. Name matching alone is insufficient when
 * an incarnation renames in a cycle (`A -> B -> A`), because an earlier revision can carry the
 * same seat name as a later unapplied rename. Only an `accepted` journal entry whose verified MC
 * receipt proved admission at `expectedMembershipRevision + 1` can be proved reflected by a
 * snapshot at or beyond that revision; unaccepted (`prepared`/`dispatched`) entries never clear
 * on a coincidental subject revision bump or matching seat name.
 * @private
 */
function isJournalRekeyReflected(item, admittedByIncarnation) {
    const op       = item.operation;
    const admitted = admittedByIncarnation.get(op.binding.incarnation);
    if (!admitted) return false;
    if (admitted.retired) return true;
    if (item.state !== 'accepted') return false;
    const targetRev = op.expectedMembershipRevision + 1;
    if (item.receipt && item.receipt.membershipRevision !== targetRev) return false;
    if (admitted.membershipRevision < targetRev) return false;
    return admitted.membershipRevision > targetRev || admitted.currentSeatId === op.newSeatId;
}

/** @summary Reads Fleet's current pending removals and lifecycle transitions fail-closed. */
function readRegistryPending(registry) {
    if (!registry || typeof registry !== 'object') {
        return {code: 'registry-unavailable', ok: false};
    }
    if (typeof registry.readPublicationPendingState === 'function') {
        try {
            const state = registry.readPublicationPendingState();
            if (state?.state !== 'available' || !Array.isArray(state.pendingRemovals) || !Array.isArray(state.transitions)) {
                return {code: safeCode(state?.code, 'registry-unavailable'), ok: false};
            }
            return {ok: true, pendingRemovals: state.pendingRemovals, transitions: state.transitions};
        } catch {
            return {code: 'registry-unavailable', ok: false};
        }
    }
    if (registry.registryUnreadable ||
        typeof registry.getPendingRemovals !== 'function' ||
        typeof registry.getPublicationTransitions !== 'function') {
        return {code: 'registry-unavailable', ok: false};
    }
    try {
        const
            pendingRemovals = registry.getPendingRemovals(),
            transitions     = registry.getPublicationTransitions();
        if (!Array.isArray(pendingRemovals) || !Array.isArray(transitions)) {
            return {code: 'registry-unavailable', ok: false};
        }
        return {ok: true, pendingRemovals, transitions};
    } catch {
        return {code: 'registry-unavailable', ok: false};
    }
}

/**
 * @summary Reads restrictive pending retirement/replacement state from both Fleet's publication
 * journal and registry. Both owners must be positively readable before returning `ok: true`;
 * pending transitions remain active until the current qualified MC snapshot accounts for them
 * (historical journal acknowledgements never clear an unreflected transition).
 */
function inspectPendingForSeat({journal, registry, seatId, activeIncarnation, admittedByIncarnation}) {
    if (!journal || typeof journal.listEntries !== 'function') {
        return {code: 'journal-unavailable', ok: false};
    }

    let entries;
    try {
        entries = journal.listEntries();
        if (!Array.isArray(entries)) {
            return {code: 'journal-unavailable', ok: false};
        }
    } catch {
        return {code: 'journal-unavailable', ok: false};
    }

    const regState = readRegistryPending(registry);
    if (!regState.ok) {
        return {code: regState.code, ok: false};
    }
    const {pendingRemovals, transitions} = regState;

    const journalByOpId = new Map();
    for (const item of entries) {
        if (item.operation?.operationId) {
            journalByOpId.set(item.operation.operationId, item);
        }
    }

    let pendingBaseline = null, pendingRetirement = null, pendingReplacement = null;

    for (const item of entries) {
        const op = item.operation;
        if (op.kind === 'baseline') {
            if (item.state !== 'accepted') {
                pendingBaseline ??= {
                    incarnation  : null,
                    kind         : 'baseline',
                    operationId  : op.operationId,
                    operationKind: 'baseline',
                    phase        : item.state,
                    removalId    : null,
                    seatId       : null
                };
            }
            continue;
        }
        const phase = item.state === 'accepted' ? 'unobserved-in-snapshot' : item.state;
        if (op.kind === 'retire') {
            const admitted = admittedByIncarnation.get(op.binding.incarnation);
            if (admitted?.retired === true && admitted.membershipRevision >= op.expectedMembershipRevision + 1) continue;
            const matches = (activeIncarnation && op.binding.incarnation === activeIncarnation) ||
                op.binding.seatId === seatId;
            if (matches && !pendingRetirement) {
                pendingRetirement = {
                    incarnation  : op.binding.incarnation,
                    kind         : 'retirement',
                    operationId  : op.operationId,
                    operationKind: 'retire',
                    phase,
                    removalId    : op.removal.operationId,
                    seatId       : op.binding.seatId
                };
            }
            continue;
        }
        if (op.kind === 'rekey') {
            if (isJournalRekeyReflected(item, admittedByIncarnation)) {
                continue;
            }
            const matches = (activeIncarnation && op.binding.incarnation === activeIncarnation) ||
                op.binding.seatId === seatId ||
                op.newSeatId === seatId;
            if (matches && !pendingReplacement) {
                pendingReplacement = {
                    incarnation  : op.binding.incarnation,
                    kind         : 'replacement',
                    operationId  : op.operationId,
                    operationKind: 'rekey',
                    phase,
                    removalId    : null,
                    seatId       : op.newSeatId
                };
            }
            continue;
        }
        if (op.kind === 'bind') {
            const admitted = admittedByIncarnation.get(op.binding.incarnation);
            if (admitted && admitted.membershipRevision >= op.expectedMembershipRevision + 1) continue;
            const matches = (activeIncarnation && op.binding.incarnation === activeIncarnation) ||
                op.binding.seatId === seatId;
            if (matches && !pendingReplacement) {
                pendingReplacement = {
                    incarnation  : op.binding.incarnation,
                    kind         : 'replacement',
                    operationId  : op.operationId,
                    operationKind: 'bind',
                    phase,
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
        const admitted = admittedByIncarnation.get(transition.incarnation) ?? null;
        if (transition.kind === 'bind' && admitted) continue;
        if (transition.kind === 'retire' && admitted?.retired) continue;
        if (transition.kind === 'rekey') {
            if (admitted?.retired) continue;
            const retainedEntry = transition.retainedOperationId ? journalByOpId.get(transition.retainedOperationId) : null;
            if (retainedEntry && retainedEntry.operation.kind === 'rekey' &&
                retainedEntry.operation.binding.incarnation === transition.incarnation &&
                retainedEntry.operation.newSeatId === transition.newSeatId &&
                isJournalRekeyReflected(retainedEntry, admittedByIncarnation)) {
                continue;
            }
        }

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
 * @summary Projects one subject and selected incarnation from the same observation as the binding.
 * @private
 */
function projectSeatFamilyDetail({binding, entry, includeKnownFamilies, ownerPrincipal, registry, snapshot, subjectRecord, target}) {
    const {seatId, incarnation, admissionRevision, admittedMembershipRevision: membershipRevision} = binding;
    const selection                                                                                = {incarnation, admissionRevision, membershipRevision};
    const projection                                                                               = buildSubjectFamilyProjection({
        subject : subjectRecord.subject,
        source  : subjectRecord.source,
        founding: snapshot.founding
    });
    if (!projection.valid) {
        return seatFamilyDetailUnavailable({seatId, incarnation, target, code: 'family-projection-unavailable'});
    }

    const effective = projection.intervals.at(-1), membership = projection.membership.intervals.at(-1);
    const members   = new Map(membership.members.map(member => [member.bindingId, member]));
    const seats     = subjectRecord.bindings.filter(item => members.has(item.bindingId))
        .map(item => ({seatId: item.currentSeatId, family: members.get(item.bindingId).family}));
    const selected         = members.get(entry.bindingId);
    const canConfirm       = Boolean(ownerPrincipal && registry?.operatesSeat?.(ownerPrincipal, seatId).operates);
    const declarations     = subjectRecord.source.declarations.filter(item => item.bindingId === entry.bindingId);
    const targets          = new Set(declarations.map(item => item.admissionId));
    const corrections      = subjectRecord.source.corrections.filter(item => targets.has(item.targetAdmissionId));
    const latestCorrection = new Map();
    for (const correction of corrections) {
        const previous = latestCorrection.get(correction.targetAdmissionId);
        if (!previous || previous.revision < correction.revision) latestCorrection.set(correction.targetAdmissionId, correction);
    }
    const active    = declarations.find(item => item.admissionId === selected.admissionId);
    const summarize = declaration => {
        const correction = latestCorrection.get(declaration.admissionId);
        return {
            admissionId: declaration.admissionId,
            since      : declaration.since,
            family     : declaration.family,
            model      : declaration.model,
            canCorrect : canConfirm && declaration.operatorPrincipal === ownerPrincipal,
            correction : correction ? {admissionId: correction.admissionId, revision: correction.revision,
                family: correction.family, model: correction.model} : null
        };
    };

    const vocabulary = includeKnownFamilies && canConfirm ? [...new Set([
        ...snapshot.founding.entries.map(entry => entry.family),
        ...snapshot.subjects.flatMap(({source}) => [
            ...source.declarations.map(entry => entry.family),
            ...source.corrections.map(entry => entry.family)
        ])
    ])].sort() : null;

    return freeze({
        seatId,
        incarnation,
        target,
        selection,
        ...(vocabulary ? {knownFamilies: vocabulary.slice(0, FAMILY_VOCABULARY_LIMIT), knownFamilyCount: vocabulary.length} : {}),
        state             : membership.state,
        code              : null,
        classification    : {state: effective.state, family: effective.family, origin: effective.origin},
        affectedSeats     : seats.filter(seat => seat.seatId === seatId).concat(seats.filter(seat => seat.seatId !== seatId)),
        affectedSeatCount : seats.length,
        activeDeclaration : active ? summarize(active) : null,
        declarationHistory: declarations.toSorted((a, b) => b.revision - a.revision).slice(0, 16).map(summarize),
        declarationCount  : declarations.length,
        correctionHistory : corrections.toSorted((a, b) => b.revision - a.revision).slice(0, 16).map(
            ({admissionId, targetAdmissionId, revision, family, model}) => ({admissionId, targetAdmissionId, revision, family, model})),
        correctionCount   : corrections.length,
        canConfirm
    });
}

/**
 * @summary Creates the authenticated Fleet admitted-binding reader backed by a qualified Memory
 * Core snapshot reader and Fleet's positively readable journal and registry pending state. Never
 * caches snapshots and never upgrades local registry presence, unproved pending state, stale
 * incarnations, or historical receipts into `admitted`.
 * @param {Object} options
 * @param {Object} options.target Independently observed `{planeId, dataRoot}` target.
 * @param {Function} options.readSnapshot Async qualified Memory Core snapshot reader.
 * @param {Object|null} [options.journal=null] Opened `openFamilyPublicationJournal` instance.
 * @param {Object|null} [options.registry=null] FleetRegistryService exposing pending state reads.
 * @returns {Readonly<Object>} Binding and Detail reads sharing the qualified observation.
 */
export function createAdmittedBindingReader({target, readSnapshot, journal = null, registry = null} = {}) {
    const normalizedTarget = normalizeExpectedPlaneTarget(target);
    if (!normalizedTarget || typeof readSnapshot !== 'function') {
        throw Object.assign(new Error('Admitted binding reader requires a valid target and readSnapshot function.'), {
            code: 'invalid-admitted-binding-reader'
        });
    }

    /**
     * @summary Reads the binding and projects additional data only for a qualified active match.
     * @param {Object} params Closed binding query.
     * @param {Function|null} [project=null] Internal projector over the already qualified observation.
     * @returns {Promise<Readonly<Object>>}
     */
    async function readBinding(params, project = null) {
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
                    currentSeatId     : entry.currentSeatId,
                    membershipRevision: subjectRecord.membershipRevision,
                    retired           : member?.until !== null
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
            if (pendingState.pendingRetirement) {
                return boundedProjection({
                    code   : 'pending-retirement',
                    pending: pendingState.pendingRetirement,
                    seatId,
                    status : 'pending',
                    target : normalizedTarget
                });
            }
            if (pendingState.pendingReplacement) {
                const pendingCode = pendingState.pendingReplacement.operationKind === 'bind'
                    ? 'pending-bind'
                    : 'pending-replacement';
                return boundedProjection({
                    code   : pendingCode,
                    pending: pendingState.pendingReplacement,
                    seatId,
                    status : 'pending',
                    target : normalizedTarget
                });
            }
            if (retiredIncarnationMatch) {
                return boundedProjection({
                    code  : 'binding-retired',
                    seatId,
                    status: 'refused',
                    target: normalizedTarget
                });
            }
            return boundedProjection({
                code  : 'binding-not-admitted',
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

        return project ? project({binding, entry, snapshot, subjectRecord, target: normalizedTarget}) : boundedProjection({
            binding,
            code   : null,
            pending: null,
            seatId,
            status : 'admitted',
            target : normalizedTarget
        });
    }

    const reader = Object.freeze({
        /**
         * @summary Reads current admitted membership and pending transitions for exact launch binding.
         * @param {Object} params Closed binding query.
         * @returns {Promise<Readonly<Object>>}
         */
        readAdmittedBinding: params => readBinding(params),

        /**
         * @summary Reads an exact seat's canonical family and the admitted operator's available acts.
         * @param {Object} params Closed canonical `{seatId, incarnation, target, includeKnownFamilies?}` query.
         * @param {Object|null} admission Server-resolved principal from Fleet transport.
         * @returns {Promise<Readonly<Object>>}
         */
        async readSeatFamilyDetail(params, admission) {
            const query = parseSeatFamilyDetailQuery(params);
            if (!query) return seatFamilyDetailUnavailable({code: 'invalid-family-detail-query'});
            const {seatId, incarnation, target, includeKnownFamilies} = query;
            const unavailable                                         = (code, state) => seatFamilyDetailUnavailable({seatId, incarnation, target: normalizedTarget, code, state});
            if (target && (target.planeId !== normalizedTarget.planeId || target.dataRoot !== normalizedTarget.dataRoot)) {
                return unavailable('target-mismatch');
            }
            const readIncarnation = () => {
                const definition = registry?.getDefinition?.(seatId);
                return definition ? resolveSeatBindingIncarnation(seatId, definition) : null;
            };
            try {
                const before = readIncarnation();
                if (before && before !== incarnation) return unavailable('selection-changed');
                const result = await readBinding({seatId, incarnation, target: normalizedTarget},
                    facts => projectSeatFamilyDetail({...facts, includeKnownFamilies, ownerPrincipal: admission?.ownerPrincipal, registry}));
                const current = readIncarnation();
                if (current && current !== incarnation) return unavailable('selection-changed');
                if (Object.hasOwn(result, 'selection')) {
                    return current === incarnation ? result : unavailable('selection-changed');
                }
                if (!current && (result.code !== 'pending-retirement' || result.pending?.incarnation !== incarnation)) {
                    return unavailable('selection-changed');
                }

                const state = result.code === 'pending-retirement' ? 'retirement-pending' :
                    result.code === 'pending-bind' ? 'proposed' :
                    ['membership-unknown', 'baseline-pending'].includes(result.code) ? 'membership-unknown' : 'unavailable';
                return unavailable(result.code, state);
            } catch {
                return unavailable('family-detail-unavailable');
            }
        },

        /**
         * @summary Resolves a server-proved local cockpit `{seatId, includeKnownFamilies?}` query against
         * the local registry and wired plane target, then delegates to the canonical exact reader.
         * @param {Object} params Closed local cockpit query or canonical exact binding query.
         * @param {Object|null} admission Server-stamped local cockpit admission (`{localCockpit: true, ownerPrincipal?}`).
         * @returns {Promise<Readonly<Object>>}
         */
        async readLocalSeatFamilyDetail(params, admission) {
            if (parseSeatFamilyDetailQuery(params)) return reader.readSeatFamilyDetail(params, admission);
            const localQuery = parseSeatFamilyDetailHostQuery(params);
            if (!localQuery) return seatFamilyDetailUnavailable({code: 'invalid-family-detail-query'});
            const {seatId, includeKnownFamilies} = localQuery;
            const unavailable                    = code => seatFamilyDetailUnavailable({seatId, target: normalizedTarget, code});
            try {
                const definition  = registry?.getDefinition?.(seatId),
                      incarnation = definition ? resolveSeatBindingIncarnation(seatId, definition) : null,
                      query       = incarnation ? parseSeatFamilyDetailQuery({
                          seatId, incarnation, target: normalizedTarget,
                          ...(includeKnownFamilies ? {includeKnownFamilies: true} : {})
                      }) : null;
                return query ? reader.readSeatFamilyDetail(query, admission) : unavailable('local-binding-unproved');
            } catch {
                return unavailable('family-detail-unavailable');
            }
        }
    });

    return reader;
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
 * source: durable publication journal, startup baseline capture, `definitionChange`-driven
 * serialized lifecycle-intent retention and FIFO queue issuance, typed manual family confirm and
 * correct handlers, and the host-facing admitted binding projection. Manual acts always enforce
 * fresh `operatesSeat` authority; lifecycle sync never bypasses manual authority or queues.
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
 * @param {Object} [options.logger] Optional bounded logger.
 * @returns {Readonly<Object>}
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
    lifecycleAuthorize = null,
    logger = null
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
            return {code: 'verifier-trust-unavailable', ok: false};
        }
        if (trust?.state !== 'available' || !trust.lineage || trust.issuer !== issuer) {
            return {code: safeCode(trust?.code, 'verifier-trust-unavailable'), ok: false};
        }
        return {expectedLineage: trust.lineage, ok: true};
    }

    const issueManualOperation = async ({authorize, operationId, target: opTarget}) => {
        const lineage = await readBoundLineage();
        if (!lineage.ok) {
            return freeze({code: lineage.code, operationId, state: 'unavailable'});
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
            return freeze({code: lineage.code, state: 'unavailable'});
        }
        let prepared;
        try {
            prepared = await registry.preparePublicationBaseline({
                expectedLineage: lineage.expectedLineage,
                fetchFn        : callFetch,
                journal
            });
        } catch (error) {
            return freeze({code: safeCode(error?.code, 'journal-unavailable'), state: 'unavailable'});
        }
        if (prepared?.state === 'accepted') {
            return freeze({digest: prepared.digest, operationId: prepared.operation.operationId, receipt: prepared.receipt, state: 'accepted'});
        }
        if (prepared?.state !== 'prepared' && prepared?.state !== 'dispatched') {
            return freeze(prepared ?? {code: 'baseline-capture-unavailable', state: 'unavailable'});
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
            return freeze({code: lineage.code, outcomes: [], state: 'unavailable'});
        }
        let retained;
        try {
            retained = await registry.retainPublicationLifecycleIntents({
                fetchFn     : callFetch,
                journal,
                readSnapshot
            });
        } catch (error) {
            return freeze({code: safeCode(error?.code, 'journal-unavailable'), outcomes: [], state: 'unavailable'});
        }
        if (retained?.state !== 'retained') {
            return freeze({code: safeCode(retained?.code, 'lifecycle-retention-unavailable'), outcomes: [], state: retained?.state ?? 'unavailable'});
        }

        let entries;
        try {
            entries = journal.listEntries();
        } catch (error) {
            return freeze({code: safeCode(error?.code, 'journal-unavailable'), outcomes: [], state: 'unavailable'});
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

    let closed         = false;
    let activeAdvance  = null;
    let rerunRequested = false;
    let latestOutcome  = null;

    async function runAdvancePass() {
        const baseline = await ensureBaseline();
        if (closed) return baseline;
        if (!['accepted', 'already-accepted', 'idempotent'].includes(baseline?.state)) {
            latestOutcome = freeze({baseline, lifecycle: null, state: baseline?.state ?? 'unavailable'});
            if (baseline?.state === 'refused' || baseline?.state === 'unavailable') {
                logger?.warn?.(`[FamilyPublication] baseline advancement stopped (${baseline.state}: ${baseline.code ?? 'unknown'})`);
            }
            return latestOutcome;
        }
        const lifecycle = await syncLifecycle();
        latestOutcome   = freeze({baseline, lifecycle, state: lifecycle?.state ?? 'unavailable'});
        return latestOutcome;
    }

    function scheduleAdvance() {
        if (closed) return activeAdvance ?? Promise.resolve(latestOutcome);
        if (activeAdvance) {
            rerunRequested = true;
            return activeAdvance;
        }
        activeAdvance = Promise.resolve().then(async () => {
            try {
                do {
                    rerunRequested = false;
                    await runAdvancePass();
                } while (rerunRequested && !closed);
                return latestOutcome;
            } catch (error) {
                latestOutcome = freeze({baseline: null, code: safeCode(error?.code, 'publisher-advance-failed'), lifecycle: null, state: 'unavailable'});
                logger?.warn?.(`[FamilyPublication] publisher advancement failed (${latestOutcome.code})`);
                return latestOutcome;
            } finally {
                activeAdvance = null;
            }
        });
        return activeAdvance;
    }

    const onDefinitionChange = () => {
        if (!closed) scheduleAdvance();
    };

    if (typeof registry.on === 'function') {
        registry.on('definitionChange', onDefinitionChange);
    }

    function close() {
        closed         = true;
        rerunRequested = false;
        if (typeof registry.un === 'function') {
            registry.un('definitionChange', onDefinitionChange);
        }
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
        lastOutcome        : () => latestOutcome,
        manualHandler,
        readAdmittedBinding: bindingReader.readAdmittedBinding,
        scheduleAdvance,
        start              : () => scheduleAdvance(),
        syncLifecycle,
        whenSettled        : async () => {
            while (activeAdvance) {
                await activeAdvance;
            }
            return latestOutcome;
        }
    });
}
