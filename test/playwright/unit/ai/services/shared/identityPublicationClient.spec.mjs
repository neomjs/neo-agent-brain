import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import {setup} from '../../../../setup.mjs';
import IdentityPublicationClient, {
    createIdentityPublicationClient,
    validateIdentityPublicationLineage,
    validateIdentityPublicationSnapshot
} from '../../../../../../ai/services/shared/identityPublicationClient.mjs';
import * as publicationClient from '../../../../../../ai/services/shared/identityPublicationClient.mjs';
import {familyAdmissionKey, familyLineageHead, familyMembershipKey}
    from '../../../../../../ai/services/shared/identityPublicationKeys.mjs';
import {compileFoundingFamilySeed} from '../../../../../../ai/graph/identityFoundingSeed.mjs';

setup();

const target    = {planeId: 'family-plane', dataRoot: '/served/root'}, identity = '@viewer';
const subject   = {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '123'};
const founder   = {...subject, providerUserId: '456'};
const binding   = {subject: {...subject, providerUsername: 'outside'}, seatId: 'seat-a', incarnation: 'inc-a'};
const bindingId = familyMembershipKey({planeId: target.planeId, ...binding});

/** @summary Builds the physical owner's current complete founding-plus-admitted wire shape. */
function snapshot() {
    const founding = structuredClone(compileFoundingFamilySeed({identities: [{id: '@founder', type: 'AgentIdentity',
        properties: {accountType: 'agent', modelFamily: 'gpt'}}], subjects: [{identityKey: '@founder', subject: founder}]}));
    return {version: 1, target: {...target}, revision: 2, baselineSince: 100, founding, foundingRevision: 1,
        foundingProvenance: {sourceRevision: 'reviewed-source', installedAt: 90, issuer: 'issuer-a', lineageHead: expectedLineage().head},
        counts            : {subjects: 2, admittedSubjects: 1, memberships: 1, declarations: 1, corrections: 0},
        subjects          : [{subject: {...subject}, membershipRevision: 1, admissionRevision: 1,
            bindings: [{bindingId, binding: structuredClone(binding), currentSeatId: 'seat-a'}],
            source  : {baselineSince: 100, revision: 2, memberships: [{bindingId, since: 100, until: null}],
                declarations: [{admissionId: familyAdmissionKey({planeId: target.planeId, issuer: 'issuer-a', operationId: 'operation-a', kind: 'confirm'}), bindingId, operatorPrincipal: 'operator-a', since: 110,
                    revision: 2, family: 'gpt', model: null}], corrections: []}},
        {subject: {...founder}, membershipRevision: 0, admissionRevision: 0, bindings: [],
            source: {baselineSince: 100, revision: 2, memberships: [], declarations: [], corrections: []}}]};
}

/** @summary Drives the actual owned client through its explicit transport seam without network access. */
function fixture({identities = [identity], targets = [target], response = () => ({state: 'available', snapshot: snapshot()}), probe} = {}) {
    const calls  = [], sessions = [];
    const client = createIdentityPublicationClient({baseUrl: 'https://plane.example/mc/mcp', credential: 'fixture-token',
        expectedIdentity: identity, expectedTarget: target,
        createSession   : () => {
            const ordinal = sessions.length;
            const session = {closed: 0, terminated: 0,
                client: {async connect() {calls.push({name: 'connect', ordinal});}, async close() {session.closed++;},
                    async callTool({name, arguments: args}) {
                        calls.push({name, args, ordinal});
                        const plane = targets[Math.min(ordinal, targets.length - 1)];
                        if (name === 'healthcheck') await probe?.();
                        return {structuredContent: name === 'list_permissions' ? {identity: identities[Math.min(ordinal, identities.length - 1)]} :
                            name === 'healthcheck' ? {plane: {id: plane.planeId, dataRoot: plane.dataRoot}} : await response({ordinal, name, args})};
                    }},
                transport: {async terminateSession() {session.terminated++;}}
            };
            sessions.push(session);
            return session;
        }});
    return {client, calls, sessions};
}

test('reads a complete coherent observation including a founding-only subject', async () => {
    const {client, calls} = fixture();
    try {
        expect(client instanceof IdentityPublicationClient).toBe(true);
        expect(calls).toEqual([]);
        const result = await client.readSnapshot();
        expect(result).toMatchObject({state: 'available', snapshot: {revision: 2, foundingRevision: 1,
            counts: {subjects: 2, admittedSubjects: 1}}});
        expect(calls.map(call => call.name)).toEqual(['connect', 'list_permissions', 'healthcheck', 'get_identity_publication_snapshot']);
        expect(calls[2].args).toEqual({scope: 'plane'});
        expect(Object.isFrozen(result.snapshot.founding.entries[0])).toBe(true);
    } finally {await client.close(); client.destroy();}
});

for (const [label, corrupt] of [
    ['founding digest', value => {value.founding.digest = 'sha256:' + '0'.repeat(64);}],
    ['founding revision', value => {value.foundingRevision = 2;}],
    ['missing founding provenance', value => {delete value.foundingProvenance;}],
    ['malformed original lineage', value => {value.foundingProvenance.lineageHead = 'forged';}],
    ['missing founding-only subject', value => {value.subjects.pop(); value.counts.subjects--;}],
    ['invented founding-only subject', value => {value.subjects[1].subject.providerUserId = '789';}],
    ['admitted subject count', value => {value.counts.admittedSubjects = 2;}],
    ['founding row with admission', value => {value.subjects[1].admissionRevision = 1;}],
    ['mixed owner revision', value => {value.subjects[0].source.revision++;}],
    ['missing admitted binding', value => {value.subjects[0].bindings = [];}],
    ['negative clock', value => {value.foundingProvenance.installedAt = -1;}],
    ['nonfinite Date clock', value => {value.foundingProvenance.installedAt = Number.MAX_SAFE_INTEGER;}]
]) test('refuses malformed complete source: ' + label, () => {
    const value = snapshot(); corrupt(value);
    expect(validateIdentityPublicationSnapshot(value, target)).toEqual({valid: false, code: 'family-snapshot-invalid'});
});

test('source mismatch cannot replace the independently held target after a valid session proof', async () => {
    const value    = snapshot(); value.target.dataRoot = '/different';
    const {client} = fixture({response: () => ({state: 'available', snapshot: value})});
    try {expect(await client.readSnapshot()).toEqual({state: 'unavailable', code: 'family-snapshot-target-mismatch'});}
    finally {await client.close(); client.destroy();}
});

test('unknown source is unavailable rather than a manufactured empty population', async () => {
    for (const result of [null, {}, {state: 'unavailable', code: 'membership-unknown'}, {state: 'unavailable', code: 'untrusted-prose'}]) {
        const {client} = fixture({response: () => result});
        try {expect(await client.readSnapshot()).toEqual({state: 'unavailable', code: result?.code === 'membership-unknown' ? 'membership-unknown' : 'family-source-unavailable'});}
        finally {await client.close(); client.destroy();}
    }
});

test('each read returns a detached observation without caching history', async () => {
    const value = snapshot(), {client, calls} = fixture({response: () => ({state: 'available', snapshot: value})});
    try {
        const [a, b] = await Promise.all([client.readSnapshot(), client.readSnapshot()]);
        expect(a.state).toBe('available'); expect(b).toEqual(a); expect(a.snapshot).not.toBe(b.snapshot);
        value.subjects[0].source.declarations[0].family = 'claude';
        expect(a.snapshot.subjects[0].source.declarations[0].family).toBe('gpt');
        expect((await client.readSnapshot()).snapshot.subjects[0].source.declarations[0].family).toBe('claude');
        expect(calls.filter(call => call.name === 'connect')).toHaveLength(1);
    } finally {await client.close(); client.destroy();}
});

test('reconnect proves identity and target before repeating a source read', async () => {
    for (const options of [{identities: [identity, '@other']}, {targets: [target, {...target, dataRoot: '/other'}]}]) {
        const {client, calls} = fixture({...options, response: () => {throw Object.assign(new Error('Session invalid'), {code: 404});}});
        try {
            expect((await client.readSnapshot()).state).toBe('unavailable');
            expect(calls.filter(call => call.name === 'get_identity_publication_snapshot')).toHaveLength(1);
            expect(calls.filter(call => call.name === 'list_permissions')).toHaveLength(2);
        } finally {await client.close(); client.destroy();}
    }
});

test('Neo destruction closes the owned transport and prevents all new reads', async () => {
    const {client, sessions} = fixture();
    expect(await client.connect()).toEqual({state: 'bound'});
    client.destroy();
    await client.close();
    expect(await client.readSnapshot()).toEqual({state: 'unavailable', code: 'family-source-closed'});
    expect(sessions[0]).toMatchObject({closed: 1, terminated: 1});
});

test('close invokes the transport owner before waiting on its pending proof', async () => {
    let entered, release;
    const reached            = new Promise(resolve => {entered = resolve;});
    const pending            = new Promise(resolve => {release = resolve;});
    const {client, sessions} = fixture({probe: async () => {entered(); await pending;}});
    const reading            = client.readSnapshot();
    await reached;
    const closeOwner = client.planeClient.close.bind(client.planeClient);
    let   called     = false;
    client.planeClient.close = () => {called = true; release(); return closeOwner();};
    try {
        const closing = client.close();
        await Promise.resolve();
        expect(called).toBe(true);
        await closing;
        expect(await reading).toEqual({state: 'unavailable', code: 'family-source-closed'});
        expect(sessions[0]).toMatchObject({closed: 1, terminated: 1});
    } finally {release(); await reading; await client.close(); client.destroy();}
});

test('explicit bootstrap inputs are required before any connection is allocated', () => {
    for (const patch of [{credential: ''}, {expectedIdentity: null}, {expectedTarget: null}]) {
        expect(() => Neo.create(IdentityPublicationClient, {baseUrl: 'https://plane.example/mc/mcp', credential: 'fixture-token',
            expectedIdentity: identity, expectedTarget: target, ...patch})).toThrow('explicit credential');
    }
});

test('a rejected proof settling after Neo destruction writes no late client state', async () => {
    const {client} = fixture();
    await client.ready();
    let reject;
    client.planeClient.init = () => new Promise((resolve, refused) => {reject = refused;});
    const reading = client.readSnapshot();
    const closing = client.close();
    client.destroy();
    const stateAfterDestroy = client.sourceState;
    reject(new Error('late proof refusal'));
    expect(await reading).toEqual({state: 'unavailable', code: 'family-source-closed'});
    await closing;
    expect(client.sourceState).toBe(stateAfterDestroy);
});

for (const code of ['publication-boot-unavailable', 'founding-source-conflict', 'founding-source-unavailable',
    'founding-history-unreconciled', 'founding-input-invalid']) {
    test('preserves the protected source refusal: ' + code, async () => {
        const {client} = fixture({response: () => ({state: 'unavailable', code})});
        try {expect(await client.readSnapshot()).toEqual({state: 'unavailable', code});}
        finally {await client.close(); client.destroy();}
    });
}

/** @summary Holds the independently provisioned bound lineage without adopting the response's identity. */
function expectedLineage() {
    const lineage = {issuer: 'issuer-a', reservation: {attemptId: 'attempt-a', kid: 'key-a',
        originRunId: '11111111-1111-4111-8111-111111111111'}, fingerprint: 'sha256:' + 'a'.repeat(64)};
    return {...lineage, head: familyLineageHead({planeId: target.planeId, ...lineage})};
}

/** @summary Produces the closed observation beside the existing snapshot response. */
function publicationObservation({revision = 0, operationId, kind} = {}) {
    const receipt = operationId === undefined ? {state: 'not-requested'} : {state: 'not-found', operationId};
    if (kind) {
        receipt.state = 'found'; receipt.digest = 'b'.repeat(64);
        receipt.result = {operationId, kind, revision: kind === 'baseline' ? 1 : 2, admittedAt: kind === 'confirm' ? 110 : 100,
            membershipRevision: kind === 'baseline' ? null : 1, admissionRevision: ['confirm', 'correct'].includes(kind) ? 1 : kind === 'baseline' ? null : 0,
            bindingIds        : [bindingId], admissionId: ['confirm', 'correct'].includes(kind)
                ? familyAdmissionKey({planeId: target.planeId, issuer: 'issuer-a', operationId, kind}) : null};
    }
    return {version: 1, target: {...target}, revision, baseline: revision === 0 ? 'absent' : 'present',
        lineage: expectedLineage(), founding: {revision: 1, digest: snapshot().founding.digest}, receipt};
}

test('observes proven baseline absence without upgrading the ordinary family snapshot', async () => {
    const value = publicationObservation(), {client, calls} = fixture({response: () =>
        ({state: 'unavailable', code: 'membership-unknown', publicationObservation: value})});
    try {
        expect(await client.readPublicationObservation({expectedLineage: expectedLineage()}))
            .toEqual({state: 'available', publicationObservation: value});
        expect(await client.readSnapshot()).toEqual({state: 'unavailable', code: 'membership-unknown'});
        expect(calls.map(call => call.name)).toEqual(['connect', 'list_permissions', 'healthcheck',
            'get_identity_publication_snapshot', 'get_identity_publication_snapshot']);
        expect(calls.at(-1).args).toEqual({});
    } finally {await client.close(); client.destroy();}
});

test('observes a selected original receipt through the existing registered snapshot read', async () => {
    const value           = publicationObservation({revision: 2, operationId: 'operation-a', kind: 'confirm'}),
          {client, calls} = fixture({response: () => ({state: 'available', snapshot: snapshot(), publicationObservation: value})});
    try {
        const result = await client.readPublicationObservation({operationId: 'operation-a', expectedLineage: expectedLineage()});
        expect(result).toEqual({state: 'available', publicationObservation: value});
        expect(calls.at(-1)).toMatchObject({name: 'get_identity_publication_snapshot', args: {operationId: 'operation-a'}});
        expect(result.publicationObservation).not.toBe(value);
        expect(Object.isFrozen(result.publicationObservation.receipt.result.bindingIds)).toBe(true);
    } finally {await client.close(); client.destroy();}
});

test('links a correction receipt to its original declaration binding', async () => {
    const operationId = 'operation-correction';
    const observation = publicationObservation({revision: 3, operationId, kind: 'correct'});
    const sourceSnapshot = snapshot();
    const admitted = sourceSnapshot.subjects[0];

    Object.assign(observation.receipt.result, {revision: 3, admittedAt: 120, admissionRevision: 2});
    sourceSnapshot.revision = 3;
    sourceSnapshot.counts.corrections = 1;
    sourceSnapshot.subjects.forEach(subject => {subject.source.revision = 3;});
    admitted.admissionRevision = 2;
    admitted.source.corrections.push({admissionId: observation.receipt.result.admissionId,
        targetAdmissionId: admitted.source.declarations[0].admissionId, operatorPrincipal: 'operator-a', revision: 3,
        family: 'claude', model: null});

    const {client} = fixture({response: () => ({state: 'available', snapshot: sourceSnapshot, publicationObservation: observation})});
    try {
        expect(await client.readPublicationObservation({operationId, expectedLineage: expectedLineage()}))
            .toEqual({state: 'available', publicationObservation: observation});
    } finally {await client.close(); client.destroy();}
});

for (const [label, corrupt] of [
    ['binding absent from the complete snapshot', response => {
        response.publicationObservation.receipt.result.bindingIds = ['identity-family-membership-' + '0'.repeat(64)];
    }],
    ['admission absent from the complete snapshot', response => {
        response.snapshot.subjects[0].source.declarations[0].admissionId = 'other-admission';
    }]
]) test('refuses a selected receipt with ' + label, async () => {
    const response = {state: 'available', snapshot: snapshot(),
        publicationObservation: publicationObservation({revision: 2, operationId: 'operation-a', kind: 'confirm'})};
    corrupt(response);
    expect(validateIdentityPublicationSnapshot(response.snapshot, target).valid).toBe(true);
    expect(publicationClient.validateIdentityPublicationObservation(response.publicationObservation, target,
        {operationId: 'operation-a', expectedLineage: expectedLineage()}).valid).toBe(true);
    const {client} = fixture({response: () => response});
    try {
        expect(await client.readPublicationObservation({operationId: 'operation-a', expectedLineage: expectedLineage()}))
            .toEqual({state: 'unavailable', code: 'family-publication-observation-invalid'});
    } finally {await client.close(); client.destroy();}
});

test('requires independently held lineage and a valid selector before allocating a session', async () => {
    for (const options of [{}, {expectedLineage: null}, {expectedLineage: {...expectedLineage(), head: 'forged'}},
        {expectedLineage: expectedLineage(), operationId: ''},
        {expectedLineage: expectedLineage(), operationId: 'é'.repeat(128)}]) {
        const {client, calls} = fixture();
        try {
            expect(await client.readPublicationObservation(options)).toEqual({state: 'unavailable', code: 'family-publication-observation-invalid'});
            expect(calls).toEqual([]);
        } finally {await client.close(); client.destroy();}
    }
});

for (const kind of ['baseline', 'bind', 'retire', 'rekey', 'confirm', 'correct']) {
    test('validates the exact original ' + kind + ' receipt', () => {
        const value = publicationObservation({revision: 3, operationId: 'operation-a', kind});
        expect(publicationClient.validateIdentityPublicationObservation(value, target,
            {operationId: 'operation-a', expectedLineage: expectedLineage()})).toEqual({valid: true, publicationObservation: value});
    });
}

for (const [label, corrupt] of [
    ['unknown root field', value => {value.current = true;}],
    ['inherited lineage', value => {value.lineage = Object.create(value.lineage);}],
    ['unsupported version', value => {value.version = 2;}],
    ['absent positive revision', value => {value.baseline = 'absent';}],
    ['present zero revision', value => {value.revision = 0;}],
    ['negative zero', value => {value.revision = -0; value.baseline = 'absent';}],
    ['missing founding', value => {delete value.founding;}],
    ['founding revision', value => {value.founding.revision = 2;}],
    ['founding digest', value => {value.founding.digest = 'a'.repeat(64);}],
    ['reserve-only lineage', value => {value.lineage.fingerprint = null;}],
    ['lineage unknown field', value => {value.lineage.publicKey = 'untrusted';}],
    ['original run grammar', value => {value.lineage.reservation.originRunId = 'run-a';}],
    ['lineage head', value => {value.lineage.head = 'identity-family-lineage-head-' + '0'.repeat(64);}],
    ['wrong selected operation', value => {value.receipt.operationId = 'other';}],
    ['unsolicited not-requested state', value => {value.receipt = {state: 'not-requested'};}],
    ['unknown receipt field', value => {value.receipt.secret = 'untrusted';}],
    ['logical digest', value => {value.receipt.digest = 'sha256:' + 'b'.repeat(64);}],
    ['result operation', value => {value.receipt.result.operationId = 'other';}],
    ['unknown operation kind', value => {value.receipt.result.kind = 'unknown';}],
    ['future receipt revision', value => {value.receipt.result.revision = 4;}],
    ['nonbaseline revision one', value => {value.receipt.result.revision = 1;}],
    ['future subject counter', value => {value.receipt.result.membershipRevision = 3;}],
    ['missing result field', value => {delete value.receipt.result.admittedAt;}],
    ['nonfinite Date boundary', value => {value.receipt.result.admittedAt = Number.MAX_SAFE_INTEGER;}],
    ['empty nonbaseline binding', value => {value.receipt.result.bindingIds = [];}],
    ['duplicate binding', value => {value.receipt.result.bindingIds.push(bindingId);}],
    ['noncanonical binding id', value => {value.receipt.result.bindingIds = ['foreign'];}],
    ['declaration id', value => {value.receipt.result.admissionId = 'foreign';}],
    ['zero declaration counter', value => {value.receipt.result.admissionRevision = 0;}]
]) test('rejects malformed publication observation: ' + label, () => {
    const value = publicationObservation({revision: 3, operationId: 'operation-a', kind: 'confirm'}); corrupt(value);
    expect(publicationClient.validateIdentityPublicationObservation(value, target,
        {operationId: 'operation-a', expectedLineage: expectedLineage()}))
        .toEqual({valid: false, code: 'family-publication-observation-invalid'});
});

test('binds every held lineage field and target rather than adopting a well-formed foreign source', () => {
    for (const change of [value => {value.issuer = 'foreign';}, value => {value.reservation.attemptId = 'foreign';},
        value => {value.reservation.kid = 'foreign';}, value => {value.reservation.originRunId = '22222222-2222-4222-8222-222222222222';},
        value => {value.fingerprint = 'sha256:' + 'f'.repeat(64);}]) {
        const value = publicationObservation(); change(value.lineage);
        value.lineage.head = familyLineageHead({planeId: target.planeId, ...value.lineage});
        expect(publicationClient.validateIdentityPublicationObservation(value, target, {expectedLineage: expectedLineage()}))
            .toEqual({valid: false, code: 'family-publication-observation-lineage-mismatch'});
    }
    const value = publicationObservation(); value.target.dataRoot = '/foreign';
    expect(publicationClient.validateIdentityPublicationObservation(value, target, {expectedLineage: expectedLineage()}))
        .toEqual({valid: false, code: 'family-publication-observation-target-mismatch'});
});

test('supports explicit not-found only for the selected operation and an empty admitted baseline', () => {
    const absent = publicationObservation({operationId: 'operation-a'});
    expect(publicationClient.validateIdentityPublicationObservation(absent, target,
        {operationId: 'operation-a', expectedLineage: expectedLineage()})).toEqual({valid: true, publicationObservation: absent});
    expect(publicationClient.validateIdentityPublicationObservation(absent, target, {expectedLineage: expectedLineage()}).valid).toBe(false);
    const empty = publicationObservation({revision: 1, operationId: 'operation-a', kind: 'baseline'});
    empty.receipt.result.bindingIds = [];
    expect(publicationClient.validateIdentityPublicationObservation(empty, target,
        {operationId: 'operation-a', expectedLineage: expectedLineage()})).toEqual({valid: true, publicationObservation: empty});
});

test('reconnect re-proves identity and plane before repeating the selected observation', async () => {
    const value = publicationObservation({operationId: 'operation-a'});
    for (const options of [{}, {identities: [identity, '@other']}, {targets: [target, {...target, dataRoot: '/other'}]}]) {
        const {client, calls} = fixture({...options, response: ({ordinal}) => {
            if (ordinal === 0) throw Object.assign(new Error('Session invalid'), {code: 404});
            return {state: 'unavailable', code: 'membership-unknown', publicationObservation: value};
        }});
        try {
            const result = await client.readPublicationObservation({operationId: 'operation-a', expectedLineage: expectedLineage()});
            expect(result.state).toBe(Object.keys(options).length ? 'unavailable' : 'available');
            expect(calls.filter(call => call.name === 'get_identity_publication_snapshot').map(call => call.args))
                .toEqual(Array(Object.keys(options).length ? 1 : 2).fill({operationId: 'operation-a'}));
            expect(calls.filter(call => call.name === 'list_permissions')).toHaveLength(2);
        } finally {await client.close(); client.destroy();}
    }
});

test('does not turn negative or malformed source responses into publication authority', async () => {
    const value = publicationObservation();
    for (const response of [{state: 'unavailable', code: 'publication-restore-fenced', publicationObservation: value},
        {state: 'unavailable', code: 'arbitrary secret diagnostic', publicationObservation: value},
        {state: 'unavailable', code: 'membership-unknown'}, {state: 'available', publicationObservation: value},
        {state: 'unavailable', code: 'membership-unknown', snapshot: snapshot(), publicationObservation: value}]) {
        const {client} = fixture({response: () => response});
        try {
            const result = await client.readPublicationObservation({expectedLineage: expectedLineage()});
            expect(result.state).toBe('unavailable');
            expect(JSON.stringify(result)).not.toContain('arbitrary secret');
        } finally {await client.close(); client.destroy();}
    }
});

test('captures held input before proof and fences observation reads after close', async () => {
    let entered, release;
    const reached = new Promise(resolve => {entered = resolve;}), pending = new Promise(resolve => {release = resolve;});
    const held    = expectedLineage(), value = publicationObservation(), {client} = fixture({probe: async () => {entered(); await pending;},
        response: () => ({state: 'unavailable', code: 'membership-unknown', publicationObservation: value})});
    const reading = client.readPublicationObservation({expectedLineage: held});
    await reached; held.issuer = 'changed-during-proof'; release();
    try {
        expect((await reading).state).toBe('available');
        await client.close();
        expect(await client.readPublicationObservation({expectedLineage: expectedLineage()}))
            .toEqual({state: 'unavailable', code: 'family-source-closed'});
    } finally {release(); await client.close(); client.destroy();}
});

for (const [label, corrupt] of [
    ['snapshot revision', value => {value.publicationObservation.revision++;}],
    ['snapshot target', value => {value.snapshot.target.dataRoot = '/other';}],
    ['founding revision', value => {value.snapshot.foundingRevision = 2;}],
    ['founding digest', value => {value.publicationObservation.founding.digest = 'sha256:' + 'c'.repeat(64);}],
    ['founding issuer', value => {value.snapshot.foundingProvenance.issuer = 'other';}],
    ['founding lineage', value => {value.snapshot.foundingProvenance.lineageHead = 'identity-family-lineage-head-' + '0'.repeat(64);}],
    ['missing observation', value => {delete value.publicationObservation;}]
]) test('refuses a mixed physical response: ' + label, async () => {
    const response = {state: 'available', snapshot: snapshot(), publicationObservation: publicationObservation({revision: 2})};
    corrupt(response);
    const {client} = fixture({response: () => response});
    try {
        expect(await client.readPublicationObservation({expectedLineage: expectedLineage()}))
            .toEqual({state: 'unavailable', code: 'family-publication-observation-invalid'});
    } finally {await client.close(); client.destroy();}
});

test('observes baseline admission on the next read without caching the prior absence', async () => {
    let   response        = {state: 'unavailable', code: 'membership-unknown', publicationObservation: publicationObservation()};
    const {client, calls} = fixture({response: () => response});
    try {
        const first = await client.readPublicationObservation({expectedLineage: expectedLineage()});
        response = {state: 'available', snapshot: snapshot(), publicationObservation: publicationObservation({revision: 2})};
        const second = await client.readPublicationObservation({expectedLineage: expectedLineage()});
        expect(first).toMatchObject({state: 'available', publicationObservation: {revision: 0, baseline: 'absent'}});
        expect(second).toMatchObject({state: 'available', publicationObservation: {revision: 2, baseline: 'present'}});
        expect(calls.filter(call => call.name === 'connect')).toHaveLength(1);
        expect(calls.filter(call => call.name === 'get_identity_publication_snapshot')).toHaveLength(2);
    } finally {await client.close(); client.destroy();}
});

test('closing a publication observation during proof prevents a late tool read', async () => {
    let entered, release;
    const reached                   = new Promise(resolve => {entered = resolve;}), pending = new Promise(resolve => {release = resolve;});
    const {client, calls, sessions} = fixture({probe: async () => {entered(); await pending;}});
    const reading                   = client.readPublicationObservation({expectedLineage: expectedLineage()});
    await reached;
    try {
        const closing = client.close(); release(); await closing;
        expect(await reading).toEqual({state: 'unavailable', code: 'family-source-closed'});
        expect(calls.some(call => call.name === 'get_identity_publication_snapshot')).toBe(false);
        expect(sessions[0]).toMatchObject({closed: 1, terminated: 1});
    } finally {release(); await client.close(); client.destroy();}
});

/** @summary Builds a bound `get_identity_publication_lineage` wire witness matching `expectedLineage()`. */
function boundLineageResponse(patch = {}) {
    const lineage = expectedLineage();
    return {
        state      : 'bound',
        target     : {...target},
        issuer     : lineage.issuer,
        reservation: {...lineage.reservation},
        head       : lineage.head,
        fingerprint: lineage.fingerprint,
        ...patch
    };
}

test('validateIdentityPublicationLineage accepts a bound witness and returns detached frozen trust', () => {
    const input  = boundLineageResponse();
    const result = validateIdentityPublicationLineage(input, target);

    expect(result).toEqual({
        valid        : true,
        verifierTrust: {
            state  : 'available',
            target,
            issuer : 'issuer-a',
            lineage: expectedLineage(),
            keys   : [{kid: 'key-a', fingerprint: expectedLineage().fingerprint}]
        }
    });
    expect(Object.isFrozen(result.verifierTrust)).toBe(true);
    expect(Object.isFrozen(result.verifierTrust.keys)).toBe(true);
    expect(Object.isFrozen(result.verifierTrust.keys[0])).toBe(true);
    expect(Object.isFrozen(result.verifierTrust.lineage.reservation)).toBe(true);

    input.reservation.kid = 'mutated-after';
    expect(result.verifierTrust.keys[0].kid).toBe('key-a');
});

test('validateIdentityPublicationLineage fails closed on reserved, fenced, conflict, unadmitted, target-mismatch, and malformed payloads', () => {
    const reservedHead = familyLineageHead({
        planeId    : target.planeId,
        issuer     : 'issuer-a',
        reservation: expectedLineage().reservation,
        fingerprint: null
    });

    for (const [label, payload, expectedCode] of [
        ['reserved', {
            state      : 'reserved',
            target     : {...target},
            issuer     : 'issuer-a',
            reservation: expectedLineage().reservation,
            head       : reservedHead,
            fingerprint: null
        }, 'publication-lineage-unbound'],
        ['fenced', {state: 'fenced', target: {...target}, code: 'publication-restore-fenced'}, 'publication-restore-fenced'],
        ['conflict key', {state: 'conflict', target: {...target}, code: 'lineage-key-conflict'}, 'lineage-key-conflict'],
        ['conflict reservation', {state: 'conflict', target: {...target}, code: 'lineage-reservation-conflict'}, 'lineage-reservation-conflict'],
        ['conflict rotation', {state: 'conflict', target: {...target}, code: 'lineage-rotation-required'}, 'lineage-rotation-required'],
        ['unadmitted not provisioned', {state: 'unadmitted', target: {...target}, code: 'publication-not-provisioned'}, 'publication-not-provisioned'],
        ['unadmitted lineage missing', {state: 'unadmitted', target: {...target}, code: 'lineage-missing'}, 'lineage-missing'],
        ['unadmitted unrecognized code', {state: 'unadmitted', target: {...target}, code: 'arbitrary-untrusted-text'}, 'publication-lineage-unbound'],
        ['target planeId mismatch', boundLineageResponse({target: {...target, planeId: 'other-plane'}}), 'family-lineage-target-mismatch'],
        ['target dataRoot mismatch', boundLineageResponse({target: {...target, dataRoot: '/other'}}), 'family-lineage-target-mismatch'],
        ['null payload', null, 'family-lineage-invalid'],
        ['array payload', [], 'family-lineage-invalid'],
        ['extra root key', boundLineageResponse({extra: true}), 'family-lineage-invalid'],
        ['missing head', (() => {const v = boundLineageResponse(); delete v.head; return v;})(), 'family-lineage-invalid'],
        ['extra target key', boundLineageResponse({target: {...target, extra: 1}}), 'family-lineage-invalid'],
        ['bad head digest', boundLineageResponse({head: 'identity-family-lineage-head-' + '0'.repeat(64)}), 'family-lineage-invalid'],
        ['bad fingerprint', boundLineageResponse({fingerprint: 'sha256:bad'}), 'family-lineage-invalid'],
        ['bad originRunId', boundLineageResponse({reservation: {...expectedLineage().reservation, originRunId: 'not-a-uuid'}}), 'family-lineage-invalid'],
        ['empty attemptId', boundLineageResponse({reservation: {...expectedLineage().reservation, attemptId: ''}}), 'family-lineage-invalid'],
        ['invalid issuer', boundLineageResponse({issuer: ''}), 'family-lineage-invalid'],
        ['invalid kid', boundLineageResponse({reservation: {...expectedLineage().reservation, kid: ''}}), 'family-lineage-invalid']
    ]) {
        expect(validateIdentityPublicationLineage(payload, target), label).toEqual({valid: false, code: expectedCode});
    }

    expect(validateIdentityPublicationLineage(boundLineageResponse(), {planeId: 'p', dataRoot: 'relative'}))
        .toEqual({valid: false, code: 'family-lineage-invalid'});
});

test('IdentityPublicationClient#readLineage reads live bound trust without caching across calls', async () => {
    let remote = boundLineageResponse();
    const {client, calls} = fixture({response: () => remote});
    try {
        const first = await client.readLineage();
        expect(first).toEqual({
            state  : 'available',
            target,
            issuer : 'issuer-a',
            lineage: expectedLineage(),
            keys   : [{kid: 'key-a', fingerprint: expectedLineage().fingerprint}]
        });
        expect(Object.isFrozen(first)).toBe(true);
        expect(Object.isFrozen(first.keys[0])).toBe(true);

        remote = {state: 'fenced', target: {...target}, code: 'publication-restore-fenced'};
        expect(await client.readLineage()).toEqual({state: 'unavailable', code: 'publication-restore-fenced'});

        remote = boundLineageResponse();
        expect((await client.readLineage()).state).toBe('available');
        expect(calls.filter(call => call.name === 'connect')).toHaveLength(1);
        expect(calls.filter(call => call.name === 'get_identity_publication_lineage')).toHaveLength(3);
    } finally {await client.close(); client.destroy();}
});

test('IdentityPublicationClient#readLineage fails closed on non-bound, mismatched, malformed, reconnect-drift, and closed states', async () => {
    for (const [label, remote, expectedCode] of [
        ['reserved', {
            state      : 'reserved',
            target     : {...target},
            issuer     : 'issuer-a',
            reservation: expectedLineage().reservation,
            head       : familyLineageHead({planeId: target.planeId, issuer: 'issuer-a', reservation: expectedLineage().reservation, fingerprint: null}),
            fingerprint: null
        }, 'publication-lineage-unbound'],
        ['fenced', {state: 'fenced', target: {...target}, code: 'publication-restore-fenced'}, 'publication-restore-fenced'],
        ['conflict', {state: 'conflict', target: {...target}, code: 'lineage-key-conflict'}, 'lineage-key-conflict'],
        ['unadmitted', {state: 'unadmitted', target: {...target}, code: 'lineage-missing'}, 'lineage-missing'],
        ['target-mismatch', boundLineageResponse({target: {...target, dataRoot: '/other'}}), 'family-lineage-target-mismatch'],
        ['malformed', boundLineageResponse({head: 'forged'}), 'family-lineage-invalid'],
        ['empty object', {}, 'publication-lineage-unbound'],
        ['null response', null, 'family-source-unavailable']
    ]) {
        const {client} = fixture({response: () => remote});
        try {
            expect(await client.readLineage(), label).toEqual({state: 'unavailable', code: expectedCode});
        } finally {await client.close(); client.destroy();}
    }

    // Reconnect re-proves identity and plane before repeating get_identity_publication_lineage
    for (const options of [{identities: [identity, '@other']}, {targets: [target, {...target, dataRoot: '/other'}]}]) {
        const {client, calls} = fixture({...options, response: () => {throw Object.assign(new Error('Session invalid'), {code: 404});}});
        try {
            expect((await client.readLineage()).state).toBe('unavailable');
            expect(calls.filter(call => call.name === 'get_identity_publication_lineage')).toHaveLength(1);
            expect(calls.filter(call => call.name === 'list_permissions')).toHaveLength(2);
        } finally {await client.close(); client.destroy();}
    }

    // Closed client refuses reads immediately
    const {client: closedClient, sessions} = fixture({response: () => boundLineageResponse()});
    expect(await closedClient.connect()).toEqual({state: 'bound'});
    await closedClient.close();
    closedClient.destroy();
    expect(await closedClient.readLineage()).toEqual({state: 'unavailable', code: 'family-source-closed'});
    expect(sessions[0]).toMatchObject({closed: 1, terminated: 1});

    // Closing mid-proof prevents late get_identity_publication_lineage read
    let entered, release;
    const reached = new Promise(resolve => {entered = resolve;}), pending = new Promise(resolve => {release = resolve;});
    const {client: midCloseClient, calls: midCalls, sessions: midSessions} = fixture({
        probe   : async () => {entered(); await pending;},
        response: () => boundLineageResponse()
    });
    const reading = midCloseClient.readLineage();
    await reached;
    try {
        const closing = midCloseClient.close();
        release();
        await closing;
        expect(await reading).toEqual({state: 'unavailable', code: 'family-source-closed'});
        expect(midCalls.some(call => call.name === 'get_identity_publication_lineage')).toBe(false);
        expect(midSessions[0]).toMatchObject({closed: 1, terminated: 1});
    } finally {release(); await midCloseClient.close(); midCloseClient.destroy();}
});
