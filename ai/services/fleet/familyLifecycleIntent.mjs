import {createHash}                                   from 'node:crypto';
import fs                                             from 'node:fs';
import {normalizeExpectedPlaneTarget}                from './mcpWireParsing.mjs';
import {stringifyCanonicalJson}                       from '../shared/canonicalJson.mjs';
import {familyQueueKey, familySubjectStateKey}        from '../shared/identityPublicationKeys.mjs';
import {isIdentityPublicationIdentifier,
        isIdentityPublicationSubject,
        validateIdentityPublicationOperation}         from '../shared/identityPublicationOperation.mjs';

/**
 * @module ai/services/fleet/familyLifecycleIntent
 * @summary Pure validation, completed-removal gating, and per-subject revision projection helpers for
 * retaining Fleet registry lifecycle transitions (`bind`, `rekey`, `retire`) into the durable family
 * publication journal. Owns no file handles, process events, or signing authority.
 */

const
    TRANSITION_KINDS     = new Set(['bind', 'rekey', 'retire']),
    MEMBERSHIP_KINDS     = new Set(['bind', 'rekey', 'retire']),
    DECLARATION_KINDS    = new Set(['confirm', 'correct']),
    REMOVAL_RESULT_KEYS  = Object.freeze([
        'cleanupUnresolved', 'completedAt', 'incarnation', 'outcome', 'removalId', 'seatId'
    ]),
    SUBJECT_KEYS         = Object.freeze([
        'authProvider', 'providerBaseUrl', 'providerUserId', 'providerUsername'
    ]);

/** @summary Checks a plain object carrying only its own enumerable data keys in `keys`. */
function isPlainExact(value, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        return false;
    }
    const own = Reflect.ownKeys(value);
    return own.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/** @summary Gives an exact canonical removal the same id after a lost prepare reply. */
export function relayRemovalOperationId(seatId, incarnation) {
    return createHash('sha256').update(stringifyCanonicalJson(['fleet-managed-removal', seatId, incarnation])).digest('hex');
}

/** @summary Checks a finite non-negative integer timestamp representable by Date. */
function isValidTime(value) {
    return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0) &&
        Number.isFinite(new Date(value).getTime());
}

/** @summary Recursively freezes a detached plain JSON value. */
function freeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
}

/** @summary Normalizes retained journal entries to the canonical `journal.prepare()` result shape. */
function describeRetained({canonicalOperation, digest, operation, receipt, state}) {
    return {canonicalOperation, digest, operation, receipt, state};
}

/**
 * @summary Resolves a seat's binding incarnation without mutating `registry.json`. Uses the seat's
 * persisted `bindingIncarnation` when present, or derives a stable deterministic legacy incarnation
 * from `(seatId, createdAt)` so pre-existing rows match across read-only baseline capture, rename,
 * and managed removal.
 * @param {String} seatId Current seat identifier.
 * @param {Object|null} agent Registry agent definition row.
 * @returns {String} Valid identity publication incarnation identifier.
 */
export function resolveSeatBindingIncarnation(seatId, agent) {
    if (isIdentityPublicationIdentifier(agent?.bindingIncarnation)) {
        return agent.bindingIncarnation;
    }
    const seed = stringifyCanonicalJson({
        createdAt: typeof agent?.createdAt === 'string' ? agent.createdAt : null,
        seatId
    });
    return 'legacy-binding-' + createHash('sha256').update('neo.fleet.legacy-binding-incarnation.v1\0' + seed).digest('hex');
}

/**
 * @summary Validates a persisted or proved forge provider subject without coercing fields.
 * @param {*} value Candidate `{authProvider, providerBaseUrl, providerUserId, providerUsername}`.
 * @returns {Readonly<Object>|null} Detached frozen subject, or `null` if absent/invalid.
 */
export function normalizeStoredSubject(value) {
    if (!isPlainExact(value, SUBJECT_KEYS)) return null;
    if (!isIdentityPublicationSubject({
        authProvider   : value.authProvider,
        providerBaseUrl: value.providerBaseUrl,
        providerUserId : value.providerUserId
    }) || !isIdentityPublicationIdentifier(value.providerUsername)) {
        return null;
    }
    return freeze({
        authProvider    : value.authProvider,
        providerBaseUrl : value.providerBaseUrl,
        providerUserId  : value.providerUserId,
        providerUsername: value.providerUsername
    });
}

/**
 * @summary Validates a persisted registry lifecycle transition record loaded from `registry.json`.
 * @param {*} raw Persisted transition object.
 * @returns {Object|null} Detached normalized transition, or `null` when malformed.
 */
export function normalizeStoredTransition(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !TRANSITION_KINDS.has(raw.kind)) {
        return null;
    }
    if (!isIdentityPublicationIdentifier(raw.id) ||
        !isIdentityPublicationIdentifier(raw.seatId) ||
        !isIdentityPublicationIdentifier(raw.incarnation) ||
        !isValidTime(raw.effectiveAt)) {
        return null;
    }

    const subject = raw.subject === null || raw.subject === undefined ? null : normalizeStoredSubject(raw.subject);
    if (raw.subject != null && !subject) return null;

    const retainedOperationId = raw.retainedOperationId === null || raw.retainedOperationId === undefined
        ? null
        : (isIdentityPublicationIdentifier(raw.retainedOperationId) ? raw.retainedOperationId : false);
    if (retainedOperationId === false) return null;

    if (raw.kind === 'bind') {
        return {
            effectiveAt        : raw.effectiveAt,
            id                 : raw.id,
            incarnation        : raw.incarnation,
            kind               : 'bind',
            retainedOperationId,
            seatId             : raw.seatId,
            subject
        };
    }

    if (raw.kind === 'rekey') {
        if (!isIdentityPublicationIdentifier(raw.newSeatId) || raw.newSeatId === raw.seatId) return null;
        return {
            effectiveAt        : raw.effectiveAt,
            id                 : raw.id,
            incarnation        : raw.incarnation,
            kind               : 'rekey',
            newSeatId          : raw.newSeatId,
            retainedOperationId,
            seatId             : raw.seatId,
            subject
        };
    }

    if (!isPlainExact(raw.removal, ['completedAt', 'operationId', 'outcome']) ||
        !isIdentityPublicationIdentifier(raw.removal.operationId) ||
        !isValidTime(raw.removal.completedAt) ||
        raw.removal.outcome !== 'removed' ||
        raw.removal.completedAt > raw.effectiveAt ||
        (raw.ownerPrincipal != null && !isIdentityPublicationIdentifier(raw.ownerPrincipal))) {
        return null;
    }

    return {
        effectiveAt        : raw.effectiveAt,
        id                 : raw.id,
        incarnation        : raw.incarnation,
        kind               : 'retire',
        removal            : {
            completedAt: raw.removal.completedAt,
            operationId: raw.removal.operationId,
            outcome    : 'removed'
        },
        ...(raw.ownerPrincipal ? {ownerPrincipal: raw.ownerPrincipal} : {}),
        retainedOperationId,
        seatId             : raw.seatId,
        subject
    };
}

/**
 * @summary Validates a persisted pending managed removal record loaded from `registry.json`.
 * @param {*} raw Persisted pending removal object.
 * @returns {Object|null} Detached normalized pending removal, or `null` when malformed.
 */
export function normalizeStoredPendingRemoval(raw) {
    const keys = ['createdAt', 'incarnation', 'removalId', 'retireOperationId', 'seatId', 'subject'];
    if (raw?.ownerPrincipal != null) keys.push('ownerPrincipal');
    if (!isPlainExact(raw, keys) || (raw.ownerPrincipal != null && !isIdentityPublicationIdentifier(raw.ownerPrincipal))) return null;
    if (!isIdentityPublicationIdentifier(raw.removalId) ||
        !isIdentityPublicationIdentifier(raw.retireOperationId) ||
        !isIdentityPublicationIdentifier(raw.seatId) ||
        !isIdentityPublicationIdentifier(raw.incarnation) ||
        !isValidTime(raw.createdAt)) {
        return null;
    }
    const subject = raw.subject === null ? null : normalizeStoredSubject(raw.subject);
    if (raw.subject !== null && !subject) return null;

    return {
        createdAt        : raw.createdAt,
        incarnation      : raw.incarnation,
        removalId        : raw.removalId,
        ...(raw.ownerPrincipal ? {ownerPrincipal: raw.ownerPrincipal} : {}),
        retireOperationId: raw.retireOperationId,
        seatId           : raw.seatId,
        subject
    };
}

/**
 * @summary Validates a completed managed removal result before any retirement transition is admitted.
 * Refuses malformed shapes, unresolved cleanup, non-`'removed'` outcomes (including grant revocations),
 * and invalid completion timestamps without altering pending custody.
 * @param {*} result Candidate completed managed removal result.
 * @returns {Readonly<Object>} Validated result or bounded refusal `{valid: false, code}`.
 */
export function validateCompletedRemovalResult(result) {
    if (!isPlainExact(result, REMOVAL_RESULT_KEYS)) {
        return freeze({valid: false, code: 'removal-result-invalid'});
    }
    if (!isIdentityPublicationIdentifier(result.removalId) ||
        !isIdentityPublicationIdentifier(result.seatId) ||
        !isIdentityPublicationIdentifier(result.incarnation)) {
        return freeze({valid: false, code: 'removal-result-invalid'});
    }
    if (result.cleanupUnresolved !== false) {
        return freeze({valid: false, code: 'removal-cleanup-unresolved'});
    }
    if (result.outcome !== 'removed') {
        return freeze({valid: false, code: 'removal-outcome-unsupported'});
    }
    if (!isValidTime(result.completedAt)) {
        return freeze({valid: false, code: 'removal-timestamp-invalid'});
    }
    return freeze({
        cleanupUnresolved: false,
        completedAt      : result.completedAt,
        incarnation      : result.incarnation,
        outcome          : 'removed',
        removalId        : result.removalId,
        seatId           : result.seatId,
        valid            : true
    });
}

/**
 * @summary Parses the plane's closed two-phase managed removal request. Operator authority comes from
 * Fleet transport admission, outside this payload.
 */
export function parseManagedRemovalRequest(value) {
    if (!isPlainExact(value, ['phase', 'removal', 'target'])) return null;
    const target = normalizeExpectedPlaneTarget(value.target), {phase, removal} = value;
    if (phase !== 'prepare' && phase !== 'complete') return null;
    if (!target && (phase !== 'prepare' || value.target !== null)) return null;
    if (phase === 'prepare') {
        if (!isPlainExact(removal, ['seatId', 'incarnation', 'removalId']) ||
            !Object.values(removal).every(isIdentityPublicationIdentifier)) return null;
        return freeze({phase, removal: {...removal}, target});
    }

    const {valid, ...result} = validateCompletedRemovalResult(removal);
    return valid ? freeze({phase, removal: result, target}) : null;
}

/**
 * @summary Projects the next expected `(membershipRevision, admissionRevision)` per stable provider
 * subject so new lifecycle operations (`bind`, `rekey`, `retire`) serialize cleanly behind any pending
 * membership or manual family acts already queued in the durable journal.
 * @param {Object} options
 * @param {String} options.planeId Bound plane identifier.
 * @param {Object} options.baseline Retained baseline journal entry.
 * @param {Object[]} options.journalEntries Detached list from `journal.listEntries()`.
 * @param {Object|null} [options.snapshot=null] Optional live admitted MC snapshot.
 * @returns {Object} `{valid: true, getNext(subject), advanceMembership(subject)}` or `{valid: false, code}`.
 */
export function projectSubjectRevisions({planeId, baseline, journalEntries, snapshot = null}) {
    const counters = new Map();

    const ensure = subject => {
        const key = familyQueueKey({planeId, subject});
        let entry = counters.get(key);
        if (!entry) {
            entry = {admissionRevision: 0, membershipRevision: 0};
            counters.set(key, entry);
        }
        return entry;
    };

    if (snapshot) {
        const snapshotBySubjectId = new Map();
        for (const subjectRecord of snapshot.subjects || []) {
            const subjectId = familySubjectStateKey({planeId, subject: subjectRecord.subject});
            snapshotBySubjectId.set(subjectId, {
                admissionRevision : subjectRecord.admissionRevision,
                membershipRevision: subjectRecord.membershipRevision
            });
            const entry = ensure(subjectRecord.subject);
            entry.membershipRevision = subjectRecord.membershipRevision;
            entry.admissionRevision  = subjectRecord.admissionRevision;
        }

        for (const item of journalEntries) {
            if (item.queue === null) continue;
            const {operation} = item;
            const postMembership = operation.expectedMembershipRevision + (MEMBERSHIP_KINDS.has(operation.kind) ? 1 : 0);
            const postAdmission  = operation.expectedAdmissionRevision + (DECLARATION_KINDS.has(operation.kind) ? 1 : 0);
            if (item.state === 'accepted') {
                const subjectId = familySubjectStateKey({planeId, subject: operation.binding.subject});
                const admitted  = snapshotBySubjectId.get(subjectId);
                if (!admitted ||
                    (item.receipt?.membershipRevision ?? 0) > admitted.membershipRevision ||
                    (item.receipt?.admissionRevision ?? 0) > admitted.admissionRevision) {
                    return {valid: false, code: 'snapshot-stale'};
                }
                continue;
            }
            const entry = ensure(operation.binding.subject);
            entry.membershipRevision = Math.max(entry.membershipRevision, postMembership);
            entry.admissionRevision  = Math.max(entry.admissionRevision, postAdmission);
        }
    } else {
        for (const binding of baseline.operation.bindings) {
            const entry = ensure(binding.subject);
            entry.membershipRevision = 1;
        }
        for (const item of journalEntries) {
            if (item.queue === null) continue;
            const {operation} = item;
            const postMembership = operation.expectedMembershipRevision + (MEMBERSHIP_KINDS.has(operation.kind) ? 1 : 0);
            const postAdmission  = operation.expectedAdmissionRevision + (DECLARATION_KINDS.has(operation.kind) ? 1 : 0);
            const entry = ensure(operation.binding.subject);
            entry.membershipRevision = Math.max(entry.membershipRevision, postMembership);
            entry.admissionRevision  = Math.max(entry.admissionRevision, postAdmission);
        }
    }

    return {
        valid: true,
        getNext(subject) {
            const entry = ensure(subject);
            return {
                expectedAdmissionRevision : entry.admissionRevision,
                expectedMembershipRevision: entry.membershipRevision
            };
        },
        advanceMembership(subject) {
            const entry = ensure(subject);
            entry.membershipRevision += 1;
        }
    };
}

/**
 * @summary Builds and validates one canonical lifecycle operation (`bind`, `rekey`, or `retire`) from a
 * durable registry transition record and its proved forge subject.
 * @param {Object} options
 * @param {Object} options.transition Normalized registry lifecycle transition.
 * @param {Object} options.subject Proved `{authProvider, providerBaseUrl, providerUserId, providerUsername}`.
 * @param {Number} options.expectedMembershipRevision Projected membership revision for the subject queue.
 * @param {Number} options.expectedAdmissionRevision Projected admission revision for the subject queue.
 * @returns {Object} Validation result from `validateIdentityPublicationOperation`.
 */
export function buildLifecycleOperation({
    transition,
    subject,
    expectedMembershipRevision,
    expectedAdmissionRevision
}) {
    const
        normalizedSubject = normalizeStoredSubject(subject),
        binding           = normalizedSubject ? {
            incarnation: transition.incarnation,
            seatId     : transition.seatId,
            subject    : {...normalizedSubject}
        } : null;

    if (!binding) {
        return freeze({valid: false, code: 'lifecycle-subject-invalid'});
    }

    const base = {
        binding,
        effectiveAt               : transition.effectiveAt,
        expectedAdmissionRevision,
        expectedMembershipRevision,
        kind                      : transition.kind,
        operationId               : transition.id
    };

    const operation = transition.kind === 'rekey'
        ? {...base, newSeatId: transition.newSeatId}
        : transition.kind === 'retire'
            ? {...base, removal: {...transition.removal}}
            : base;

    const checked = validateIdentityPublicationOperation(operation);
    if (!checked.valid) return checked;

    return freeze({
        canonicalOperation: stringifyCanonicalJson(checked.operation),
        digest            : checked.digest,
        operation         : checked.operation,
        valid             : true
    });
}

/**
 * @summary Projects durable registry lifecycle transitions (`bind`, `rekey`, `retire`) into the
 * provisioned family publication journal in exact per-subject queue order (including behind pending
 * manual acts). Skips transitions already subsumed by the retained baseline, deduplicates retries and
 * concurrent preparations by original `operationId`, and caches proved non-secret subjects back onto
 * registry state via `persistMetadata`.
 * @param {Object} options
 * @param {Object} options.journal Provisioned journal from `openFamilyPublicationJournal`.
 * @param {Function} options.readState Registry lease reader returning `{state: 'available', definitions, transitions, credentials}` or unavailability.
 * @param {Function} options.persistMetadata Atomic registry metadata writer accepting `{provedUpdates, retainedIds}`.
 * @param {Function} options.resolveAccount Maps `(forge, forgeHost)` to canonical forge account metadata.
 * @param {Function} options.readForgeSubject Async forge subject prover `({agent, credential, fetchFn})`.
 * @param {Function|null} [options.readSnapshot=null] Optional qualified admitted snapshot reader.
 * @param {Function} [options.fetchFn] Isolated forge transport seam.
 * @returns {Promise<Object>} Retained operations `{state: 'retained', operations}` or bounded unavailability/refusal.
 */
export async function retainLifecycleIntents({
    journal,
    readState,
    persistMetadata,
    resolveAccount,
    readForgeSubject,
    readSnapshot = null,
    fetchFn
} = {}) {
    if (!journal || typeof journal.readBaseline !== 'function' ||
        typeof journal.listEntries !== 'function' || typeof journal.prepare !== 'function' ||
        !journal.target?.planeId) {
        return {state: 'unavailable', code: 'journal-unavailable'};
    }

    const baseline = journal.readBaseline();
    if (!baseline) {
        return {state: 'unavailable', code: 'baseline-missing'};
    }

    const refreshSnapshot = async () => {
        if (typeof readSnapshot !== 'function') return {state: 'available', snapshot: null};
        let snapResult;
        try {
            snapResult = await readSnapshot();
        } catch {
            return {state: 'unavailable', code: 'family-source-unavailable'};
        }
        if (snapResult?.state !== 'available' || !snapResult.snapshot) {
            return {state: 'unavailable', code: snapResult?.code ?? 'family-source-unavailable'};
        }
        return {state: 'available', snapshot: snapResult.snapshot};
    };

    const initialSnap = await refreshSnapshot();
    if (initialSnap.state !== 'available') {
        return {state: 'unavailable', code: initialSnap.code};
    }
    let activeSnapshot = initialSnap.snapshot;

    const loaded = readState();
    if (loaded?.state !== 'available') {
        return {state: 'unavailable', code: loaded?.code ?? 'registry-unavailable'};
    }

    const
        {definitions, transitions, credentials} = loaded,
        journalEntries        = journal.listEntries(),
        retainedByOpId        = new Map(journalEntries.map(entry => [entry.operation.operationId, entry])),
        baselineByIncarnation = new Map(baseline.operation.bindings.map(binding => [binding.incarnation, binding])),
        reachedBaselineSeat   = new Set(),
        subjectByIncarnation  = new Map();

    for (const binding of baseline.operation.bindings) {
        subjectByIncarnation.set(binding.incarnation, binding.subject);
    }
    for (const entry of journalEntries) {
        if (entry.queue !== null && entry.operation.binding) {
            subjectByIncarnation.set(entry.operation.binding.incarnation, entry.operation.binding.subject);
        }
    }
    for (const [, agent] of definitions) {
        if (agent.bindingIncarnation && agent.publicationSubject) {
            const stored = normalizeStoredSubject(agent.publicationSubject);
            if (stored) subjectByIncarnation.set(agent.bindingIncarnation, stored);
        }
    }
    for (const item of transitions) {
        if (item.subject) subjectByIncarnation.set(item.incarnation, item.subject);
    }

    const initialRevisions = projectSubjectRevisions({
        baseline,
        journalEntries,
        planeId: journal.target.planeId,
        snapshot: activeSnapshot
    });
    if (!initialRevisions.valid) {
        return {state: 'unavailable', code: initialRevisions.code};
    }

    const
        operations    = [],
        provedUpdates = new Map(),
        retainedIds   = new Map(),
        flushMetadata = () => {
            if (provedUpdates.size === 0 && retainedIds.size === 0) return;
            persistMetadata({provedUpdates, retainedIds});
            provedUpdates.clear();
            retainedIds.clear();
        };

    for (const transition of transitions) {
        const baselineBinding = baselineByIncarnation.get(transition.incarnation) ?? null;
        if (baselineBinding && !reachedBaselineSeat.has(transition.incarnation)) {
            if (transition.kind === 'bind') {
                if (transition.seatId === baselineBinding.seatId) reachedBaselineSeat.add(transition.incarnation);
                if (!transition.retainedOperationId) retainedIds.set(transition.id, baseline.operation.operationId);
                continue;
            }
            if (transition.seatId === baselineBinding.seatId) {
                reachedBaselineSeat.add(transition.incarnation);
            } else if (transition.kind === 'rekey') {
                if (transition.newSeatId === baselineBinding.seatId) reachedBaselineSeat.add(transition.incarnation);
                if (!transition.retainedOperationId) retainedIds.set(transition.id, baseline.operation.operationId);
                continue;
            }
        }

        const existingEntry = retainedByOpId.get(transition.id);
        if (existingEntry) {
            if (!transition.retainedOperationId) {
                retainedIds.set(transition.id, existingEntry.operation.operationId);
            }
            operations.push(describeRetained(existingEntry));
            continue;
        }

        let subject = transition.subject ?? subjectByIncarnation.get(transition.incarnation) ?? null;
        if (!subject) {
            let liveSeat = null;
            for (const [seatId, agent] of definitions) {
                if (agent.bindingIncarnation === transition.incarnation) {
                    liveSeat = {agent, seatId};
                    break;
                }
            }
            if (!liveSeat) {
                flushMetadata();
                return {state: 'unavailable', code: 'lifecycle-subject-unavailable', operations, seatId: transition.seatId, transitionId: transition.id};
            }
            let account;
            try {
                account = resolveAccount(liveSeat.agent.forge ?? 'github', liveSeat.agent.forgeHost);
            } catch {
                flushMetadata();
                return {state: 'unavailable', code: 'lifecycle-definition-invalid', operations, seatId: transition.seatId, transitionId: transition.id};
            }
            const pat = Object.hasOwn(credentials, liveSeat.seatId) && typeof credentials[liveSeat.seatId] === 'string'
                ? credentials[liveSeat.seatId].trim()
                : '';
            if (!pat) {
                flushMetadata();
                return {state: 'unavailable', code: 'lifecycle-subject-unavailable', operations, seatId: transition.seatId, transitionId: transition.id};
            }
            const proved = await readForgeSubject({
                agent     : {...liveSeat.agent, ...account},
                credential: pat,
                fetchFn
            });
            subject = normalizeStoredSubject(proved);
            if (!subject) {
                flushMetadata();
                return {state: 'unavailable', code: 'lifecycle-subject-unavailable', operations, seatId: transition.seatId, transitionId: transition.id};
            }
            subjectByIncarnation.set(transition.incarnation, subject);
            provedUpdates.set(transition.incarnation, subject);
        }

        // Bind projected revisions synchronously inside the journal's exclusive lock so any manual act
        // or concurrent lifecycle operation retained during an async forge probe cannot leave stale revisions.
        let entry = null;
        for (let attempt = 0; attempt < 2; attempt++) {
            let prepared;
            try {
                prepared = journal.prepare({
                    build: liveEntries => {
                        const liveBaseline = liveEntries.find(item => item.queue === null);
                        if (!liveBaseline) return {refused: true, code: 'baseline-missing'};

                        const raced = liveEntries.find(item => item.operation.operationId === transition.id);
                        if (raced) {
                            if (raced.operation.kind === transition.kind &&
                                raced.operation.binding?.incarnation === transition.incarnation) {
                                return {entry: describeRetained(raced), skip: true};
                            }
                            throw Object.assign(new Error('Family publication journal refused: intent-conflict'), {code: 'intent-conflict'});
                        }

                        const liveRevisions = projectSubjectRevisions({
                            baseline      : liveBaseline,
                            journalEntries: liveEntries,
                            planeId       : journal.target.planeId,
                            snapshot      : activeSnapshot
                        });
                        if (!liveRevisions.valid) {
                            return {refused: true, code: liveRevisions.code};
                        }

                        const {expectedMembershipRevision, expectedAdmissionRevision} = liveRevisions.getNext(subject);
                        const built = buildLifecycleOperation({
                            expectedAdmissionRevision,
                            expectedMembershipRevision,
                            subject,
                            transition
                        });
                        if (!built.valid) {
                            return {refused: true, code: built.code};
                        }

                        return {operation: built.operation};
                    }
                });
            } catch (error) {
                flushMetadata();
                throw error;
            }

            if (prepared?.state === 'refused') {
                if (prepared.code === 'snapshot-stale' && typeof readSnapshot === 'function' && attempt === 0) {
                    const refreshed = await refreshSnapshot();
                    if (refreshed.state !== 'available') {
                        flushMetadata();
                        return {state: 'unavailable', code: refreshed.code, operations, seatId: transition.seatId, transitionId: transition.id};
                    }
                    activeSnapshot = refreshed.snapshot;
                    continue;
                }
                flushMetadata();
                const terminalState = prepared.code === 'snapshot-stale' || prepared.code === 'baseline-missing'
                    ? 'unavailable'
                    : 'refused';
                return {state: terminalState, code: prepared.code, operations, seatId: transition.seatId, transitionId: transition.id};
            }

            entry = describeRetained(prepared);
            break;
        }

        retainedByOpId.set(transition.id, entry);
        retainedIds.set(transition.id, entry.operation.operationId);
        operations.push(entry);
    }

    flushMetadata();

    return {state: 'retained', operations};
}

/**
 * @summary Parses and validates persisted `publicationTransitions` and `pendingRemovals` tables
 * from a parsed `registry.json` object without silently coercing malformed rows to empty arrays.
 * @param {Object} data Parsed `registry.json` object.
 * @returns {{ok: true, pendingRemovals: Object[], transitions: Object[]}|{ok: false, reason: String}}
 */
export function parseRegistryPendingTables(data) {
    const transitions = [], pendingRemovals = [];

    if (data.publicationTransitions !== undefined) {
        if (!Array.isArray(data.publicationTransitions)) {
            return {ok: false, reason: 'the seat registry has a malformed publicationTransitions list'};
        }
        for (const item of data.publicationTransitions) {
            const normalized = normalizeStoredTransition(item);
            if (!normalized) {
                return {ok: false, reason: 'the seat registry has a malformed publication transition entry'};
            }
            transitions.push(normalized);
        }
    }

    if (data.pendingRemovals !== undefined) {
        if (!Array.isArray(data.pendingRemovals)) {
            return {ok: false, reason: 'the seat registry has a malformed pendingRemovals list'};
        }
        for (const item of data.pendingRemovals) {
            const normalized = normalizeStoredPendingRemoval(item);
            if (!normalized) {
                return {ok: false, reason: 'the seat registry has a malformed pending removal entry'};
            }
            pendingRemovals.push(normalized);
        }
    }

    return {ok: true, pendingRemovals, transitions};
}

/**
 * @summary Reads Fleet's current pending managed-removal and lifecycle-transition state directly
 * from `registry.json`, preserving explicit `registry-unavailable` whenever the registry load is
 * unreadable, corrupt, malformed, or vanished beneath an active seat population.
 * @param {String} filePath Absolute path to `registry.json`.
 * @param {Object} [options]
 * @param {Number} [options.loadedAgentsSize=0] Count of seats already loaded in memory.
 * @param {String|null} [options.registryUnreadable=null] Prior load-failure reason if known.
 * @returns {Readonly<{state: 'available', pendingRemovals: Object[], transitions: Object[]}|{state: 'unavailable', code: String}>}
 */
export function readRegistryPendingState(filePath, {loadedAgentsSize = 0, registryUnreadable = null} = {}) {
    if (registryUnreadable) {
        return freeze({code: 'registry-unavailable', state: 'unavailable'});
    }
    if (typeof filePath !== 'string' || !filePath) {
        return freeze({code: 'registry-unavailable', state: 'unavailable'});
    }

    let raw;
    try {
        raw = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT' && loadedAgentsSize === 0) {
            return freeze({pendingRemovals: [], state: 'available', transitions: []});
        }
        return freeze({code: 'registry-unavailable', state: 'unavailable'});
    }

    let data;
    try {
        data = JSON.parse(raw);
    } catch {
        return freeze({code: 'registry-unavailable', state: 'unavailable'});
    }

    const isTable = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!isTable(data) || (data.agents !== undefined && !isTable(data.agents))) {
        return freeze({code: 'registry-unavailable', state: 'unavailable'});
    }

    const parsed = parseRegistryPendingTables(data);
    if (!parsed.ok) {
        return freeze({code: 'registry-unavailable', state: 'unavailable'});
    }

    return freeze({
        pendingRemovals: parsed.pendingRemovals,
        state          : 'available',
        transitions    : parsed.transitions
    });
}
