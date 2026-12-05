import {randomUUID}                                           from 'node:crypto';
import fs                                                     from 'node:fs';
import path                                                   from 'node:path';
import {holdFileLease}                                        from '../../daemons/shared/fileLease.mjs';
import {writeFileAtomicSync}                                  from '../shared/atomicFileWrite.mjs';
import {stringifyCanonicalJson}                               from '../shared/canonicalJson.mjs';
import {validateIdentityPublicationObservation}               from '../shared/identityPublicationClient.mjs';
import {familyIntentKey, familyMembershipKey, familyQueueKey} from '../shared/identityPublicationKeys.mjs';
import {IDENTITY_PUBLICATION_LIMITS, isIdentityPublicationIdentifier, validateIdentityPublicationOperation}
    from '../shared/identityPublicationOperation.mjs';
import {normalizeExpectedPlaneTarget}                         from './mcpWireParsing.mjs';

/**
 * @module ai/services/fleet/familyPublicationJournal
 * @summary Fleet's durable logical intent and dispatch custody. The provisioning owner must establish the
 * journal in an owner-controlled directory before use. A missing journal is unavailable. Neither preparing
 * intent nor recording dispatch authorizes signing, publication, or a new baseline.
 */

const
    VERSION     = 1,
    STATES      = new Set(['prepared', 'dispatched', 'accepted']),
    MEMBERSHIP  = new Set(['bind', 'rekey', 'retire']),
    DECLARATION = new Set(['confirm', 'correct']),
    INTENT_KEY  = /^identity-family-intent-[a-f0-9]{64}$/;

/** @summary Accepts just the fields of the current custody schema. */
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** @summary Returns a bounded failure without exposing the journal or transport payload. */
function refused(code) {
    return Object.assign(new Error('Family publication journal refused: ' + code), {code});
}

/** @summary Derives the Fleet queue from stable identity; a baseline has its own plane-wide slot. */
function queueOf(operation, target) {
    return operation.kind === 'baseline' ? null :
        familyQueueKey({planeId: target.planeId, subject: operation.binding.subject});
}

/** @summary Compares the stamped act while retaining the first operation ID and server-issued time. */
function manualIntent({operationId, effectiveAt, ...intent}) {
    return stringifyCanonicalJson(intent);
}

/** @summary Verifies that a qualified receipt acknowledges this exact logical operation. */
function matchesReceipt(receipt, checked, target) {
    if (receipt.state !== 'found' || receipt.digest !== checked.digest) return false;
    const operation  = checked.operation, {result} = receipt;
    const baseline   = operation.kind === 'baseline';
    const bindings   = baseline ? operation.bindings : [operation.binding];
    const bindingIds = bindings.map(binding => familyMembershipKey({planeId: target.planeId, ...binding}));

    return result.kind === operation.kind &&
        stringifyCanonicalJson(result.bindingIds) === stringifyCanonicalJson(bindingIds) &&
        result.membershipRevision === (baseline ? null : operation.expectedMembershipRevision + Number(MEMBERSHIP.has(operation.kind))) &&
        result.admissionRevision === (baseline ? null : operation.expectedAdmissionRevision + Number(DECLARATION.has(operation.kind)));
}

/** @summary Reads only a regular owner-only file from the directory protected by the journal lease. */
function readJournal(file, uid) {
    let fd;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077)) throw refused('journal-custody-unproved');
        const contents = fs.readFileSync(fd, 'utf8');
        const state    = JSON.parse(contents);
        if (contents !== stringifyCanonicalJson(state) + '\n') throw refused('journal-invalid');
        return state;
    } catch (error) {
        if (error.code === 'journal-custody-unproved' || error.code === 'journal-invalid') throw error;
        throw refused(error.code === 'ENOENT' ? 'journal-missing' : 'journal-unreadable');
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

/** @summary Validates retained bytes and a historical acknowledgement before reusing local custody. */
function readEntry(record, target, issuer) {
    if (!exact(record, ['canonicalOperation', 'digest', 'intentKey', 'phase', 'observation']) ||
        typeof record.canonicalOperation !== 'string' || !STATES.has(record.phase)) throw refused('journal-invalid');

    let checked;
    try {
        checked = validateIdentityPublicationOperation(JSON.parse(record.canonicalOperation));
    } catch {
        throw refused('journal-invalid');
    }
    if (!checked.valid || checked.canonicalOperation !== record.canonicalOperation || checked.digest !== record.digest) {
        throw refused('journal-invalid');
    }
    const validIntent = DECLARATION.has(checked.operation.kind)
        ? typeof record.intentKey === 'string' && INTENT_KEY.test(record.intentKey) : record.intentKey === null;
    if (!validIntent) {
        throw refused('journal-invalid');
    }
    if (record.phase === 'accepted') {
        const expectedLineage = record.observation?.lineage;
        const verified        = validateIdentityPublicationObservation(record.observation, target,
            {operationId: checked.operation.operationId, expectedLineage});
        if (!verified.valid || expectedLineage.issuer !== issuer ||
            !matchesReceipt(verified.publicationObservation.receipt, checked, target)) throw refused('journal-invalid');
    } else if (record.observation !== null) {
        throw refused('journal-invalid');
    }
    return {checked, queue: queueOf(checked.operation, target), record};
}

/** @summary Rebuilds the custody indexes and checks that persisted phases preserve dispatch order. */
function readEntries(state, target, issuer) {
    if (!exact(state, ['version', 'target', 'issuer', 'entries']) || state.version !== VERSION ||
        state.issuer !== issuer || stringifyCanonicalJson(state.target) !== stringifyCanonicalJson(target) ||
        !Array.isArray(state.entries)) throw refused('journal-invalid');

    const entries          = state.entries.map(record => readEntry(record, target, issuer));
    const operations       = new Set(), intents = new Set(), pendingQueues = new Set();
    const baselines        = entries.filter(entry => entry.queue === null);
    const baselineAccepted = baselines[0]?.record.phase === 'accepted';
    if (baselines.length > 1) throw refused('journal-invalid');

    for (const {checked, queue, record} of entries) {
        const {operationId} = checked.operation;
        if (operations.has(operationId) || record.intentKey && intents.has(record.intentKey) ||
            queue !== null && record.phase !== 'prepared' && (!baselineAccepted || pendingQueues.has(queue))) {
            throw refused('journal-invalid');
        }
        operations.add(operationId);
        if (record.intentKey) intents.add(record.intentKey);
        if (record.phase !== 'accepted') pendingQueues.add(queue);
    }
    return entries;
}

/** @summary Exposes the retained canonical operation and its historical receipt, if present. */
function describe({checked, record}, state = record.phase) {
    return {
        state,
        operation         : checked.operation,
        canonicalOperation: checked.canonicalOperation,
        digest            : checked.digest,
        receipt           : record.observation?.receipt.result ?? null
    };
}

/**
 * @summary Provisioning-time initializer for Fleet's durable family publication journal.
 * Establishes `publication-intents.json` once inside an owner-only (`0o700`) directory under the
 * journal lease. Re-running against an already valid journal for the same `(target, issuer)` is
 * idempotent; a corrupt, foreign-owned, or mismatched journal fails closed without modification.
 * Runtime callers must use {@link openFamilyPublicationJournal} and never auto-create missing custody.
 * @param {Object} options
 * @param {String} options.directory Existing or creatable absolute owner-controlled custody directory.
 * @param {Object} options.target Independently held planeId and dataRoot.
 * @param {String} options.issuer Stable publication issuer.
 * @returns {Readonly<{file: String, state: 'initialized'|'already-initialized'}>}
 */
export function initializeFamilyPublicationJournal({directory, target, issuer} = {}) {
    target = normalizeExpectedPlaneTarget(target);
    const uid = process.getuid?.();
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || !target || !isIdentityPublicationIdentifier(issuer) ||
        !Number.isInteger(uid)) throw refused('invalid-journal-binding');

    if (fs.existsSync(directory)) {
        const dirStat = fs.lstatSync(directory);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.uid !== uid || (dirStat.mode & 0o077)) {
            throw refused('journal-custody-unproved');
        }
    } else {
        fs.mkdirSync(directory, {recursive: true, mode: 0o700});
        fs.chmodSync(directory, 0o700);
    }

    const file  = path.join(directory, 'publication-intents.json');
    const lease = holdFileLease({directory, filename: 'publication-intents.lock', owner: 'fleet-family-publication', uid});
    try {
        try {
            const state = readJournal(file, uid);
            readEntries(state, target, issuer);
            return Object.freeze({file, state: 'already-initialized'});
        } catch (error) {
            if (error?.code !== 'journal-missing') throw error;
        }
        const initial = {
            version: VERSION,
            target : {planeId: target.planeId, dataRoot: target.dataRoot},
            issuer,
            entries: []
        };
        lease.assertCurrent();
        writeFileAtomicSync(file, stringifyCanonicalJson(initial) + '\n', {fsync: true, mode: 0o600});
        return Object.freeze({file, state: 'initialized'});
    } finally {
        lease.release();
    }
}

/**
 * @summary Opens the Fleet publication journal for one provisioned plane and stable issuer.
 * The owner supplies already validated registry and operator facts. Dispatch records precede any
 * side effect. Reconciliation reads only; it never re-signs, replays or prepares another operation.
 * @param {Object} options
 * @param {String} options.directory Existing canonical owner-controlled custody directory.
 * @param {Object} options.target Independently held planeId and dataRoot.
 * @param {String} options.issuer Stable publication issuer.
 * @param {Function} options.readPublicationObservation Existing qualified client read.
 * @returns {Object} Prepare, read, recordDispatch and reconcile methods.
 */
export function openFamilyPublicationJournal({directory, target, issuer, readPublicationObservation} = {}) {
    target = normalizeExpectedPlaneTarget(target);
    const uid = process.getuid?.();
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || !target || !isIdentityPublicationIdentifier(issuer) ||
        !Number.isInteger(uid) || typeof readPublicationObservation !== 'function') throw refused('invalid-journal-binding');
    const file = path.join(directory, 'publication-intents.json');

    /** @summary Serializes every read, compare and durable write against other Fleet holders. */
    function transact(apply) {
        const lease = holdFileLease({directory, filename: 'publication-intents.lock', owner: 'fleet-family-publication', uid});
        try {
            const state   = readJournal(file, uid);
            const entries = readEntries(state, target, issuer);
            return apply(entries, () => {
                lease.assertCurrent();
                writeFileAtomicSync(file, stringifyCanonicalJson(state) + '\n', {fsync: true});
            }, state.entries);
        } finally {
            lease.release();
        }
    }

    /** @summary Finds an operation by its original identifier; a missing entry proves no dispatch history. */
    function find(entries, operationId) {
        const entry = entries.find(item => item.checked.operation.operationId === operationId);
        if (!entry) throw refused('unknown-operation');
        return entry;
    }

    /** @summary Records validated bytes once inside the current journal transaction. */
    function retain(checked, intentKey, records, save) {
        const record = {canonicalOperation: checked.canonicalOperation, digest: checked.digest,
            intentKey, phase: 'prepared', observation: null};
        records.push(record);
        save();
        return describe({checked, record});
    }

    /** @summary Finds the plane-wide baseline slot without guessing an operation ID after restart. */
    function readBaseline() {
        return transact(entries => {
            const entry = entries.find(item => item.queue === null);
            return entry ? describe(entry) : null;
        });
    }

    /** @summary Qualifies the response against independently held target and lineage information. */
    async function observe(expectedLineage, operationId) {
        const request = operationId === undefined ? {expectedLineage} : {operationId, expectedLineage};
        try {
            request.expectedLineage = JSON.parse(stringifyCanonicalJson(expectedLineage));
            if (request.expectedLineage?.issuer !== issuer) return {state: 'unavailable', code: 'issuer-mismatch'};
            const result = await readPublicationObservation(structuredClone(request));
            if (result?.state === 'available') {
                const verified = validateIdentityPublicationObservation(result.publicationObservation, target, request);
                return verified.valid ? {state: 'available', observation: verified.publicationObservation} :
                    {state: 'unavailable', code: verified.code};
            }
        } catch {
            // Read/transport errors are bounded at this custody boundary.
        }
        return {state: 'unavailable', code: 'publication-observation-unavailable'};
    }

    /** @summary Preserves the single baseline slot if two complete captures reach the journal concurrently. */
    function retainBaseline(bindings, entries, save, records) {
        const prior = entries.find(entry => entry.queue === null);
        if (prior) return describe(prior);

        const checked = validateIdentityPublicationOperation({kind: 'baseline', operationId: randomUUID(),
            effectiveAt: Date.now(), expectedPlaneRevision: 0, bindings});
        if (!checked.valid) {
            const entryIndex = Number(/^bindings\[(\d+)\]/.exec(checked.field)?.[1]);
            return {state: 'refused', code: checked.code, details: {seatId: bindings[entryIndex]?.seatId ?? null,
                seatCount: bindings.length, limit: IDENTITY_PUBLICATION_LIMITS.baselineBindings, remedy: 'correct-or-retire'}};
        }
        return retain(checked, null, records, save);
    }

    /** @summary Builds a frozen detached queue-ordered snapshot of all entries inside a transaction. */
    function snapshotEntries(entries) {
        return Object.freeze(entries.map(entry => Object.freeze({
            ...describe(entry),
            queue: entry.queue
        })));
    }

    /** @summary Validates a non-baseline intent and derives its durable retry key once. */
    function checkIntent(operation, retryToken) {
        const checked = validateIdentityPublicationOperation(operation);
        if (!checked.valid) throw refused(checked.code);
        operation = checked.operation;
        if (operation.kind === 'baseline') throw refused('baseline-requires-qualified-capture');
        const manual = DECLARATION.has(operation.kind);
        if (manual ? !isIdentityPublicationIdentifier(retryToken) : retryToken !== null) throw refused('invalid-retry-token');
        const intentKey = manual ? familyIntentKey({planeId: target.planeId, principal: operation.operatorPrincipal,
            seatId: operation.binding.seatId, retryToken}) : null;
        return {checked, intentKey};
    }

    /** @summary Retains the validated intent against the current journal transaction. */
    function prepareInTransaction({checked, intentKey}, entries, save, records) {
        const {operation} = checked;
        const byId        = entries.find(entry => entry.checked.operation.operationId === operation.operationId);
        const byIntent    = intentKey && entries.find(entry => entry.record.intentKey === intentKey);
        if (byId && byIntent && byId !== byIntent) throw refused('intent-conflict');
        const prior = byId || byIntent;
        if (prior) {
            const sameOperation = intentKey
                ? manualIntent(prior.checked.operation) === manualIntent(operation)
                : prior.checked.digest === checked.digest;
            if (prior.record.intentKey !== intentKey || !sameOperation) throw refused('intent-conflict');
            return describe(prior);
        }
        return retain(checked, intentKey, records, save);
    }

    const journal = {
        issuer,
        target: Object.freeze({...target}),
        readBaseline,

        /** @summary Returns a detached snapshot of all retained journal entries in queue order. */
        listEntries() {
            return transact(entries => snapshotEntries(entries));
        },

        /** @summary Retains a new baseline only after a qualified absence and the registry owner's final capture. */
        async prepareBaseline({expectedLineage, capture}) {
            const prior = readBaseline();
            if (prior?.state === 'accepted') return prior;
            if (prior?.state === 'dispatched') return journal.reconcile(prior.operation.operationId, expectedLineage);

            const result = await observe(expectedLineage);
            if (result.state !== 'available') return result;

            const current = readBaseline();
            if (current?.state === 'accepted') return current;
            if (current?.state === 'dispatched') return journal.reconcile(current.operation.operationId, expectedLineage);
            if (result.observation.baseline !== 'absent') return {state: 'unavailable', code: 'baseline-present-without-receipt'};
            if (current) return current;
            if (typeof capture !== 'function') return {state: 'unavailable', code: 'baseline-capture-unavailable'};

            return capture(bindings => transact((entries, save, records) => retainBaseline(bindings, entries, save, records)));
        },

        /** @summary Retains one canonical intent, or builds and retains atomically against the locked live queue. */
        prepare({operation, build = null, retryToken = null}) {
            if (typeof build === 'function') {
                if (operation !== undefined) throw refused('invalid-prepare-arguments');
                return transact((entries, save, records) => {
                    const built = build(snapshotEntries(entries));
                    if (built?.skip) return built.entry;
                    if (built?.refused) return {state: 'refused', code: built.code};
                    return prepareInTransaction(checkIntent(built?.operation, retryToken), entries, save, records);
                });
            }

            const intent = checkIntent(operation, retryToken);
            return transact((entries, save, records) => prepareInTransaction(intent, entries, save, records));
        },

        /** @summary Reads the status and exact logical bytes retained for an original operation. */
        read(operationId) {
            return transact(entries => describe(find(entries, operationId)));
        },

        /** @summary Reads a retained manual declaration by `(principal, seatId, retryToken)`, or null if absent. */
        readByIntent({principal, seatId, retryToken} = {}) {
            if (!isIdentityPublicationIdentifier(principal) || !isIdentityPublicationIdentifier(seatId) ||
                !isIdentityPublicationIdentifier(retryToken)) {
                throw refused('invalid-retry-token');
            }
            const intentKey = familyIntentKey({planeId: target.planeId, principal, seatId, retryToken});
            return transact(entries => {
                const entry = entries.find(item => item.record.intentKey === intentKey);
                return entry ? describe(entry) : null;
            });
        },

        /** @summary Records dispatch once for the queue head, after the caller proves issuance authority. */
        recordDispatch(operationId) {
            return transact((entries, save) => {
                const entry = find(entries, operationId);
                if (entry.record.phase !== 'prepared') return describe(entry, 'already-' + entry.record.phase);
                if (entry.queue !== null && !entries.some(other => other.queue === null && other.record.phase === 'accepted')) {
                    throw refused('baseline-unaccepted');
                }
                if (entries.find(other => other.queue === entry.queue && other.record.phase !== 'accepted') !== entry) {
                    throw refused('operation-out-of-order');
                }
                entry.record.phase = 'dispatched';
                save();
                return describe(entry);
            });
        },

        /** @summary Retains a matching qualified acknowledgement for an already-dispatched operation. */
        async reconcile(operationId, expectedLineage) {
            const initial = transact(entries => find(entries, operationId));
            if (initial.record.phase !== 'dispatched') return describe(initial);
            const result = await observe(expectedLineage, operationId);
            if (result.state !== 'available') return result;
            const {observation} = result;
            if (observation.receipt.state === 'not-found') return {state: 'not-found', operationId};
            if (!matchesReceipt(observation.receipt, initial.checked, target)) return {state: 'conflict', code: 'receipt-mismatch'};

            return transact((entries, save) => {
                const current = find(entries, operationId);
                if (current.checked.digest !== initial.checked.digest || current.record.phase === 'prepared') {
                    return {state: 'conflict', code: 'custody-changed'};
                }
                if (current.record.phase === 'accepted') {
                    return stringifyCanonicalJson(current.record.observation.receipt) === stringifyCanonicalJson(observation.receipt)
                        ? describe(current) : {state: 'conflict', code: 'receipt-changed'};
                }
                current.record.phase = 'accepted';
                current.record.observation = observation;
                save();
                return describe(current);
            });
        }
    };
    return journal;
}
