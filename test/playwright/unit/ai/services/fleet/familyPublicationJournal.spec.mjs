import {expect, test} from '@playwright/test';
import {execFileSync} from 'node:child_process';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import {setup}                                                            from '../../../../setup.mjs';
import {initializeFamilyPublicationJournal, openFamilyPublicationJournal} from '../../../../../../ai/services/fleet/familyPublicationJournal.mjs';
import {familyAdmissionKey, familyMembershipKey}                          from '../../../../../../ai/services/shared/identityPublicationKeys.mjs';
import {validateIdentityPublicationOperation}                             from '../../../../../../ai/services/shared/identityPublicationOperation.mjs';
import {issuer, lineage, observation, target, writePublicationJournal}    from './fixtures/familyPublicationFixture.mjs';

setup();

const subject = {authProvider: 'github', providerBaseUrl: 'https://api.github.com',
    providerUserId: 'stable-42', providerUsername: 'original-login'};
const binding   = {subject, seatId: 'seat-a', incarnation: 'inc-a'};
const timestamp = 1700000000000;
let directory, file, source;

/** @summary Establishes a single supported logical operation for each of the six phases of the fixture. */
function logical(kind, patch = {}) {
    const common = {kind, operationId: 'op-' + kind, effectiveAt: timestamp};
    if (kind === 'baseline') return {...common, expectedPlaneRevision: 0, bindings: [binding], ...patch};
    const bound = {...common, binding, expectedMembershipRevision: 1, expectedAdmissionRevision: 0};
    switch (kind) {
        case 'bind': return {...bound, expectedMembershipRevision: 0, ...patch};
        case 'rekey': return {...bound, newSeatId: 'renamed-seat', ...patch};
        case 'retire': return {...bound, removal: {operationId: 'removal-a', completedAt: timestamp, outcome: 'removed'}, ...patch};
        default: {
            const declaration = {...bound, family: 'fixture family', model: null, newFamily: true,
                operatorPrincipal: 'owner:connection:stable-person', unattestedReason: 'No bound model proposal.'};
            return kind === 'confirm' ? {...declaration, ...patch} : {...declaration, expectedAdmissionRevision: 1,
                targetAdmissionId: 'original-declaration', reason: 'Correct the original declaration.', ...patch};
        }
    }
}

/** @summary Builds a detached qualified observation for the selected operation, with its original receipt. */
function observed(operation, revision) {
    const {operationId, kind} = operation, baseline = kind === 'baseline';
    const declaration         = kind === 'confirm' || kind === 'correct';
    const bindings            = baseline ? operation.bindings : [operation.binding];
    return observation(revision, {
            state : 'found', operationId, digest: validateIdentityPublicationOperation(operation).digest,
            result: {operationId, kind, revision, admittedAt: timestamp + revision,
                membershipRevision: baseline ? null : operation.expectedMembershipRevision + Number(!declaration),
                admissionRevision : baseline ? null : operation.expectedAdmissionRevision + Number(declaration),
                bindingIds        : bindings.map(binding => familyMembershipKey({planeId: target.planeId, ...binding})),
                admissionId       : declaration ? familyAdmissionKey({planeId: target.planeId, issuer, operationId, kind}) : null}
    });
}

/** @summary Uses the real qualified-baseline path to retain fixture bindings. */
async function prepareFixtureBaseline(journal = reopen()) {
    source = () => observation();
    return journal.prepareBaseline({expectedLineage: lineage(), capture: retain => retain([binding])});
}

/** @summary Opens a fresh owner over the same file, without retaining local journal state. */
function reopen() {
    return openFamilyPublicationJournal({directory, target, issuer, readPublicationObservation: request => source(request)});
}

/** @summary Settles the fixture baseline so unrelated tests exercise their own boundary. */
async function establishBaseline(journal) {
    const {operation} = await prepareFixtureBaseline(journal);
    journal.recordDispatch(operation.operationId);
    source = () => observed(operation, 1);
    expect(await journal.reconcile(operation.operationId, lineage())).toMatchObject({state: 'accepted'});
}

test.beforeEach(() => {
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'family-publication-journal-')));
    file = writePublicationJournal(directory);
    source = () => {throw new Error('fixture observation not set');};
});

test.afterEach(() => fs.rmSync(directory, {force: true, recursive: true}));

test('recovers all six logical operations and their exact receipts after reopening across a lost acknowledgement', async () => {
    const renamed    = {...binding, seatId: 'renamed-seat'}, recreated = {...renamed, incarnation: 'inc-b'};
    const confirm    = logical('confirm', {binding: recreated, expectedMembershipRevision: 4});
    const baseline   = await prepareFixtureBaseline();
    const operations = [baseline.operation, logical('rekey'),
        logical('retire', {binding: renamed, expectedMembershipRevision: 2}),
        logical('bind', {binding: recreated, expectedMembershipRevision: 3}), confirm,
        logical('correct', {binding: recreated, expectedMembershipRevision: 4,
            targetAdmissionId: familyAdmissionKey({planeId: target.planeId, issuer, operationId: confirm.operationId, kind: 'confirm'})})];
    const retained = [baseline, ...operations.slice(1).map(operation => reopen().prepare({operation,
        retryToken: ['confirm', 'correct'].includes(operation.kind) ? operation.kind + '-token' : null}))];

    expect(() => reopen().recordDispatch('op-rekey')).toThrow('baseline-unaccepted');
    expect(() => reopen().prepare({operation: logical('baseline', {operationId: 'replacement-baseline'})}))
        .toThrow('baseline-requires-qualified-capture');
    expect(await reopen().prepareBaseline({expectedLineage: lineage(), capture: retain => retain([])})).toEqual(baseline);
    for (const [index, operation] of operations.entries()) {
        const {operationId}                = operation;
        const {canonicalOperation, digest} = retained[index];
        const response                     = observed(operation, index + 1);
        expect(reopen().recordDispatch(operationId)).toMatchObject({state: 'dispatched', canonicalOperation, digest});
        expect(reopen().recordDispatch(operationId)).toMatchObject({state: 'already-dispatched'});
        source = request => {
            expect(request).toEqual({operationId, expectedLineage: lineage()});
            return response;
        };
        const accepted = await reopen().reconcile(operationId, lineage());
        expect(accepted).toMatchObject({state: 'accepted', canonicalOperation, digest, receipt: response.publicationObservation.receipt.result});
        expect(reopen().read(operationId)).toEqual(accepted);
        expect(reopen().recordDispatch(operationId)).toMatchObject({state: 'already-accepted'});
    }
});

test('recovers the exact dispatch after the preparing process exits without an acknowledgement', async () => {
    const script = `
        const {modules, options, publicationObservation, bindings} = JSON.parse(process.argv[1]);
        await import(modules.neo);
        await import(modules.core);
        const {openFamilyPublicationJournal} = await import(modules.journal);
        const journal = openFamilyPublicationJournal({...options,
            readPublicationObservation: () => ({state: 'available', publicationObservation})});
        const {operation} = await journal.prepareBaseline({expectedLineage: publicationObservation.lineage,
            capture: retain => retain(bindings)});
        journal.recordDispatch(operation.operationId);
    `;
    const modules = {neo: import.meta.resolve('neo.mjs/src/Neo.mjs'), core: import.meta.resolve('neo.mjs/src/core/_export.mjs'),
        journal: new URL('../../../../../../ai/services/fleet/familyPublicationJournal.mjs', import.meta.url).href};
    execFileSync(process.execPath, ['--input-type=module', '-e', script,
        JSON.stringify({modules, options: {directory, target, issuer}, publicationObservation: observation().publicationObservation, bindings: [binding]})]);

    const pending     = reopen().readBaseline();
    const {operation} = pending, {operationId} = operation;
    expect(pending).toMatchObject({state: 'dispatched', digest: validateIdentityPublicationOperation(operation).digest, receipt: null});
    const response = observed(operation, 1);
    source = () => response;
    expect(await reopen().reconcile(operationId, lineage())).toMatchObject({state: 'accepted',
        canonicalOperation: pending.canonicalOperation, receipt: response.publicationObservation.receipt.result});
});

test('one manual retry token retains the first stamp and rejects different intent across restarts', () => {
    const operation = logical('confirm'), retryToken = 'retry-a';
    const original  = reopen().prepare({operation, retryToken});
    const restamped = {...operation, effectiveAt: timestamp + 10};
    for (const operationId of [operation.operationId, 'candidate-new-id']) {
        expect(reopen().prepare({operation: {...restamped, operationId}, retryToken})).toEqual(original);
    }
    for (const patch of [{family: 'another family'}, {binding: {...binding, incarnation: 'another-incarnation'}},
        {expectedMembershipRevision: 2}, {model: 'specified-model', unattestedReason: null}]) {
        expect(() => reopen().prepare({operation: {...restamped, operationId: 'candidate-new-id', ...patch}, retryToken}))
            .toThrow('intent-conflict');
    }
    expect(() => reopen().prepare({operation, retryToken: 'different-token'})).toThrow('intent-conflict');
    expect(() => reopen().prepare({operation})).toThrow('invalid-retry-token');
    expect(() => reopen().prepare({operation: logical('bind'), retryToken})).toThrow('invalid-retry-token');
});

test('an in-flight head blocks an incarnation and login change for that subject while a different subject can dispatch', async () => {
    const journal = reopen();
    await establishBaseline(journal);
    const retire = logical('retire'), confirm = logical('confirm', {binding: {...binding, incarnation: 'inc-b',
        subject: {...subject, providerUsername: 'renamed-login'}}});
    const unrelated = logical('bind', {binding: {...binding, seatId: 'seat-b', subject: {...subject, providerUserId: 'stable-99'}}});
    journal.prepare({operation: retire});
    journal.prepare({operation: confirm, retryToken: 'confirm-token'});
    journal.prepare({operation: unrelated});
    expect(() => reopen().recordDispatch(confirm.operationId)).toThrow('operation-out-of-order');
    journal.recordDispatch(retire.operationId);
    expect(() => reopen().recordDispatch(confirm.operationId)).toThrow('operation-out-of-order');
    expect(reopen().recordDispatch(unrelated.operationId)).toMatchObject({state: 'dispatched'});
    source = () => observed(retire, 2);
    expect(await reopen().reconcile(retire.operationId, lineage())).toMatchObject({state: 'accepted'});
    expect(reopen().recordDispatch(confirm.operationId)).toMatchObject({state: 'dispatched'});
});

test('a missing or unqualified acknowledgement leaves dispatch custody intact', async () => {
    const journal = reopen(), {operation} = await prepareFixtureBaseline(journal), {operationId} = operation;
    journal.recordDispatch(operationId);
    const before = fs.readFileSync(file, 'utf8');
    for (const [alter, state] of [
        [value => {value.receipt = {state: 'not-found', operationId};}, 'not-found'],
        [value => {value.target.dataRoot = '/unexpected-root';}, 'unavailable'],
        [value => {value.lineage = lineage('unexpected-attempt');}, 'unavailable'],
        [value => {value.receipt.digest = '0'.repeat(64);}, 'conflict'],
        [value => {value.receipt.result.bindingIds = [];}, 'conflict']
    ]) {
        const response = observed(operation, 1);
        alter(response.publicationObservation);
        source = () => response;
        expect(await reopen().reconcile(operationId, lineage())).toMatchObject({state});
        expect(fs.readFileSync(file, 'utf8')).toBe(before);
    }
    source = () => ({state: 'unavailable', code: 'publication-boot-unavailable'});
    expect(await reopen().reconcile(operationId, lineage())).toMatchObject({state: 'unavailable'});
    expect(await reopen().reconcile(operationId, {...lineage(), issuer: 'other-issuer'}))
        .toEqual({state: 'unavailable', code: 'issuer-mismatch'});
    source = () => {throw new Error('lost transport');};
    expect(await reopen().reconcile(operationId, lineage())).toMatchObject({state: 'unavailable'});
    expect(reopen().read(operationId)).toMatchObject({state: 'dispatched', receipt: null});
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
});

test('two observers may recover an acknowledgement once without conflicting over the file lease', async () => {
    const journal = reopen(), {operation} = await prepareFixtureBaseline(journal), {operationId} = operation;
    journal.recordDispatch(operationId);
    let resolve;
    const response = new Promise(settle => {resolve = settle;});
    source = () => response;
    const first = journal.reconcile(operationId, lineage()), second = reopen().reconcile(operationId, lineage());
    resolve(observed(operation, 1));
    const results = await Promise.all([first, second]);
    expect(results[0]).toMatchObject({state: 'accepted'});
    expect(results[1]).toEqual(results[0]);
    expect(reopen().read(operationId)).toEqual(results[0]);
});

test('missing, corrupt and exposed custody never seeds a new baseline', async () => {
    fs.unlinkSync(file);
    expect(() => reopen().prepare({operation: logical('baseline')})).toThrow('baseline-requires-qualified-capture');
    await expect(prepareFixtureBaseline()).rejects.toThrow('journal-missing');
    expect(fs.existsSync(file)).toBe(false);

    writePublicationJournal(directory, {version: 2, target, issuer, entries: []});
    await expect(prepareFixtureBaseline()).rejects.toThrow('journal-invalid');

    writePublicationJournal(directory);
    const journal = reopen(), {operation} = await prepareFixtureBaseline(journal);
    const state   = JSON.parse(fs.readFileSync(file, 'utf8'));
    state.entries[0].digest = '0'.repeat(64);
    writePublicationJournal(directory, state);
    expect(() => reopen().recordDispatch(operation.operationId)).toThrow('journal-invalid');

    fs.chmodSync(file, 0o644);
    await expect(prepareFixtureBaseline()).rejects.toThrow('journal-custody-unproved');
});

test('initializeFamilyPublicationJournal initializes once with owner-only custody, is idempotent, and refuses corrupt or foreign journals without modification', () => {
    const freshDir = path.join(directory, 'provisioned');
    const first    = initializeFamilyPublicationJournal({directory: freshDir, issuer, target});
    expect(first).toEqual({file: path.join(freshDir, 'publication-intents.json'), state: 'initialized'});
    expect(fs.statSync(freshDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(first.file).mode & 0o777).toBe(0o600);

    const second = initializeFamilyPublicationJournal({directory: freshDir, issuer, target});
    expect(second).toEqual({file: first.file, state: 'already-initialized'});

    const rawBefore = fs.readFileSync(first.file, 'utf8');
    expect(() => initializeFamilyPublicationJournal({
        directory: freshDir, issuer, target: {dataRoot: target.dataRoot, planeId: 'other-plane'}
    })).toThrow('journal-invalid');
    expect(fs.readFileSync(first.file, 'utf8')).toBe(rawBefore);

    fs.writeFileSync(first.file, '{corrupt');
    expect(() => initializeFamilyPublicationJournal({directory: freshDir, issuer, target})).toThrow('journal-unreadable');
    expect(fs.readFileSync(first.file, 'utf8')).toBe('{corrupt');
});
