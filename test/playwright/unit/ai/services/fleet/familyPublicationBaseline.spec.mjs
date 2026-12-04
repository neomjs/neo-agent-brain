import {expect, test} from '@playwright/test';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import {setup}                                                                   from '../../../../setup.mjs';
import FleetRegistryService                                                      from '../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import {openFamilyPublicationJournal}                                            from '../../../../../../ai/services/fleet/familyPublicationJournal.mjs';
import {stringifyCanonicalJson}                                                  from '../../../../../../ai/services/shared/canonicalJson.mjs';
import {familyLineageHead, familyMembershipKey}                                  from '../../../../../../ai/services/shared/identityPublicationKeys.mjs';
import {IDENTITY_PUBLICATION_MAX_OPERATION_BYTES}                                from '../../../../../../ai/services/shared/identityPublicationOperation.mjs';
import {IDENTITY_PUBLICATION_MAX_COMPACT_BYTES, identityPublicationCompactBound} from '../../../../../../ai/services/shared/identityPublicationSignature.mjs';

setup();

const target  = {planeId: 'fleet-plane', dataRoot: '/served/fleet-plane'}, issuer = 'fleet-issuer';
const lineage = {issuer, reservation: {attemptId: 'first-attempt', kid: 'key-a',
    originRunId: '11111111-1111-4111-8111-111111111111'}, fingerprint: 'sha256:' + 'a'.repeat(64)};
lineage.head = familyLineageHead({planeId: target.planeId, ...lineage});

let root, directory, source, requested;

/** @summary Supplies a qualified complete absence or selected receipt from the isolated plane. */
function observation(revision = 0, receipt = {state: 'not-requested'}, plane = target) {
    return {state: 'available', publicationObservation: {version: 1, target: plane, revision,
        baseline: revision === 0 ? 'absent' : 'present', lineage,
        founding: {revision: 1, digest: 'sha256:' + 'b'.repeat(64)}, receipt}};
}

/** @summary Reopens the real journal from disk under the same independently held owner binding. */
function journal() {
    return openFamilyPublicationJournal({directory, target, issuer, readPublicationObservation: request => {
        requested.push(request);
        return source(request);
    }});
}

/** @summary Uses the normal owner mutation to accept a seat with an isolated account proof. */
function define(id, options = {}) {
    return FleetRegistryService.defineAgent({id, githubUsername: id, credential: `fixture-${id}`, harnessType: 'codex', ...options});
}

/** @summary Builds a provider response tied to the exact fixture credential rather than registry login alone. */
function forgeResponse(url, {headers, redirect}) {
    expect(redirect).toBe('error');
    const login = headers.Authorization.replace('Bearer fixture-', '');
    const id    = /^seat-(\d+)$/.test(login) ? Number(login.slice(5)) + 100 : {alice: 11, bob: 12, carol: 13}[login];
    if (url === 'https://gitlab.example/api/v4/user') return {ok: true, json: async () => ({username: login, id})};
    expect(url).toBe('https://api.github.com/user');
    return {ok: true, json: async () => ({login, id})};
}

/** @summary Enters baseline preparation through the actual registry owner. */
function prepare(fetchFn = forgeResponse) {
    return FleetRegistryService.preparePublicationBaseline({journal: journal(), expectedLineage: lineage, fetchFn});
}

test.beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-publication-baseline-')));
    directory = path.join(root, 'journal');
    fs.mkdirSync(directory, {mode: 0o700});
    fs.writeFileSync(path.join(directory, 'publication-intents.json'), stringifyCanonicalJson({version: 1, target, issuer, entries: []}) + '\n', {mode: 0o600});
    FleetRegistryService.dataDir = root;
    source = () => observation();
    requested = [];
});

test.afterEach(() => {
    FleetRegistryService.dataDir = null;
    fs.rmSync(root, {force: true, recursive: true});
});

test('captures every registry binding and retains the exact operation after reopening', async () => {
    define('bob', {forge: 'gitlab', forgeHost: 'https://gitlab.example'});
    define('alice');

    const result = await prepare();
    expect(result.state).toBe('prepared');
    expect(result.operation.bindings).toMatchObject([
        {seatId: 'alice', subject: {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '11', providerUsername: 'alice'}},
        {seatId: 'bob', subject: {authProvider: 'gitlab', providerBaseUrl: 'https://gitlab.example/api/v4', providerUserId: '12', providerUsername: 'bob'}}
    ]);
    expect(new Set(result.operation.bindings.map(binding => binding.incarnation)).size).toBe(2);
    expect(requested).toEqual([{expectedLineage: lineage}]);

    define('carol');
    expect(await prepare(() => {throw new Error('an existing baseline does not re-probe forge accounts');})).toEqual(result);
    expect(journal().readBaseline()).toEqual(result);
});

test('a concurrent definition invalidates the entire capture before a journal write', async () => {
    define('alice');
    let entered, resume;
    const atProbe  = new Promise(resolve => {entered = resolve;});
    const released = new Promise(resolve => {resume = resolve;});
    const pending  = prepare(async (...args) => {
        entered();
        await released;
        return forgeResponse(...args);
    });
    await atProbe;
    define('bob');
    resume();

    expect(await pending).toEqual({state: 'unavailable', code: 'registry-changed'});
    expect(journal().readBaseline()).toBeNull();
    expect((await prepare()).operation.bindings.map(binding => binding.seatId)).toEqual(['alice', 'bob']);
});

test('credential replacement during a capture invalidates all proved subjects', async () => {
    define('alice');
    const result = await prepare((...args) => {
        FleetRegistryService.replaceCredential('alice', 'fixture-new-owner');
        return forgeResponse(...args);
    });
    expect(result).toEqual({state: 'unavailable', code: 'registry-changed'});
    expect(journal().readBaseline()).toBeNull();
});

test('registry mutations cannot enter while the census owns the same lease', () => {
    define('alice');
    using lease = FleetRegistryService.acquireRegistryLease();
    expect(() => FleetRegistryService.configureAgent({id: 'alice', harnessType: 'claude'})).toThrow('lease');
    expect(FleetRegistryService.getAgent('alice').harnessType).toBe('codex');
});

test('a later mutation cannot turn a lost registry into a smaller complete census', async () => {
    define('alice');
    const registry = path.join(root, 'registry.json');
    fs.unlinkSync(registry);
    expect(() => define('bob')).toThrow('registry unavailable');
    expect(fs.existsSync(registry)).toBe(false);
    expect(await prepare()).toEqual({state: 'unavailable', code: 'registry-unavailable'});
});

test('simultaneous first captures retain one baseline while an owned empty census remains representable', async () => {
    fs.writeFileSync(path.join(root, 'registry.json'), '{"agents":{}}');
    const results = await Promise.all([prepare(), prepare()]);
    expect(results[0]).toMatchObject({state: 'prepared', operation: {kind: 'baseline', bindings: []}});
    expect(results[1]).toEqual(results[0]);
    expect(journal().readBaseline()).toEqual(results[0]);
});

test('a dispatched baseline recovers only its selected qualified receipt and holds further operations', async () => {
    define('alice');
    const prepared = await prepare(), operationId = prepared.operation.operationId;
    journal().recordDispatch(operationId);
    const following = {kind: 'bind', operationId: 'following-bind', effectiveAt: 1, expectedMembershipRevision: 0,
        expectedAdmissionRevision: 0, binding: {...prepared.operation.bindings[0], seatId: 'later', incarnation: 'later-incarnation'}};
    journal().prepare({operation: following});
    expect(() => journal().recordDispatch(following.operationId)).toThrow('baseline-unaccepted');

    source = () => observation(0, {state: 'not-found', operationId});
    expect(await prepare(() => {throw new Error('no new forge proof on restart');})).toEqual({state: 'not-found', operationId});
    expect(journal().readBaseline()).toMatchObject({state: 'dispatched', digest: prepared.digest});

    const receipt = {operationId, kind: 'baseline', revision: 1, admittedAt: 10, membershipRevision: null,
        admissionRevision: null, admissionId: null,
        bindingIds       : prepared.operation.bindings.map(binding => familyMembershipKey({planeId: target.planeId, ...binding}))};
    source = () => observation(1, {state: 'found', operationId, digest: prepared.digest, result: receipt});
    expect(await prepare()).toMatchObject({state: 'accepted', canonicalOperation: prepared.canonicalOperation, receipt});
    expect(requested.at(-1)).toEqual({expectedLineage: lineage, operationId});
    expect(journal().recordDispatch(following.operationId)).toMatchObject({state: 'dispatched'});
});

test('an existing or differently rooted remote baseline cannot initialize local history', async () => {
    define('alice');
    source = () => observation(1);
    expect(await prepare()).toMatchObject({state: 'unavailable', code: 'baseline-present-without-receipt'});
    source = () => observation(0, {state: 'not-requested'}, {...target, dataRoot: '/different'});
    expect(await prepare()).toMatchObject({state: 'unavailable', code: 'family-publication-observation-target-mismatch'});
    expect(journal().readBaseline()).toBeNull();
});

test('missing history and incomplete registry or provider evidence never become an empty census', async () => {
    const registry = path.join(root, 'registry.json');
    expect(await prepare()).toEqual({state: 'unavailable', code: 'registry-unavailable'});
    fs.writeFileSync(registry, '{}');
    expect(await prepare()).toEqual({state: 'unavailable', code: 'registry-unavailable'});
    fs.writeFileSync(registry, '{"agents":{}}');
    define('alice');
    define('bob');
    const missingStableId = (url, init) => init.headers.Authorization === 'Bearer fixture-bob'
        ? {ok: true, json: async () => ({login: 'bob'})} : forgeResponse(url, init);
    expect(await prepare(missingStableId)).toEqual({state: 'refused', code: 'baseline-subject-unavailable',
        details: {seatId: 'bob', seatCount: 2, limit: 128, remedy: 'correct-or-retire'}});
    expect(journal().readBaseline()).toBeNull();
    fs.unlinkSync(path.join(directory, 'publication-intents.json'));
    await expect(prepare()).rejects.toThrow('journal-missing');
});

for (const seatCount of [128, 129]) {
    test(`preserves the full census at the ${seatCount}-seat boundary`, async () => {
        for (let index = 0; index < seatCount; index++) define('seat-' + String(index).padStart(3, '0'));
        const before = fs.readFileSync(path.join(root, 'registry.json'), 'utf8');
        const result = await prepare();
        if (seatCount === 128) {
            expect(result.operation.bindings).toHaveLength(128);
            expect(identityPublicationCompactBound(Buffer.byteLength(result.canonicalOperation, 'utf8')))
                .toBeLessThanOrEqual(IDENTITY_PUBLICATION_MAX_COMPACT_BYTES);
        } else {
            expect(result).toEqual({state: 'refused', code: 'baseline-capacity-exceeded',
                details: {seatId: 'seat-128', seatCount, limit: 128, remedy: 'correct-or-retire'}});
            expect(requested).toEqual([]);
            expect(journal().readBaseline()).toBeNull();
        }
        expect(fs.readFileSync(path.join(root, 'registry.json'), 'utf8')).toBe(before);
        expect(identityPublicationCompactBound(IDENTITY_PUBLICATION_MAX_OPERATION_BYTES)).toBe(588887);
        expect(identityPublicationCompactBound(IDENTITY_PUBLICATION_MAX_OPERATION_BYTES + 1)).toBeGreaterThan(588887);
    });
}
