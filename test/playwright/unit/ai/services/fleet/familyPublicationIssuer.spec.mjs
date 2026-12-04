import {expect, test}            from '@playwright/test';
import {execFileSync, spawnSync} from 'node:child_process';
import crypto                    from 'node:crypto';
import fs                        from 'node:fs';
import http                      from 'node:http';
import os                        from 'node:os';
import path                      from 'node:path';
import 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import {setup}        from '../../../../setup.mjs';

setup();

import * as issuerModule from '../../../../../../ai/services/fleet/familyPublicationIssuer.mjs';
import {
    PLANE_IDENTITY_PUBLICATION_PATH,
    assertNonComposedFleetHasNoPublicationCustody,
    createFamilyPublicationIssuer,
    loadClass9SignerCustody,
    resolveComposedFleetPublicationCustody,
    resolveFamilyPublicationEndpoint
} from '../../../../../../ai/services/fleet/familyPublicationIssuer.mjs';
import {openFamilyPublicationJournal} from '../../../../../../ai/services/fleet/familyPublicationJournal.mjs';
import FleetControlBridge             from '../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import FleetManager                   from '../../../../../../ai/services/fleet/FleetManager.mjs';
import {startFleetServer}             from '../../../../../../ai/services/fleet/fleetServer.mjs';
import {stringifyCanonicalJson}       from '../../../../../../ai/services/shared/canonicalJson.mjs';
import {familyAdmissionKey, familyLineageHead,
        familyMembershipKey}                   from '../../../../../../ai/services/shared/identityPublicationKeys.mjs';
import {validateIdentityPublicationOperation}  from '../../../../../../ai/services/shared/identityPublicationOperation.mjs';
import {
    IDENTITY_PUBLICATION_DOMAIN,
    IDENTITY_PUBLICATION_MEDIA_TYPE,
    IDENTITY_PUBLICATION_PURPOSE,
    IDENTITY_PUBLICATION_VALIDITY_MS
} from '../../../../../../ai/services/shared/identityPublicationSignature.mjs';

const
    REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../../../..'),
    ROOT_URL  = new URL('../../../../../../', import.meta.url).href,
    TARGET    = Object.freeze({planeId: 'test-plane', dataRoot: '/test/served-root'}),
    ISSUER    = 'issuer-a',
    BASE_TIME = 1700000000000,
    QUIET     = Object.freeze({info() {}, warn() {}, error() {}});

const SUBJECT_A = Object.freeze({
    authProvider    : 'github',
    providerBaseUrl : 'https://api.github.com',
    providerUserId  : 'stable-42',
    providerUsername: 'original-login'
});

const SUBJECT_B = Object.freeze({
    authProvider    : 'github',
    providerBaseUrl : 'https://api.github.com',
    providerUserId  : 'stable-99',
    providerUsername: 'second-login'
});

const BINDING_A = Object.freeze({subject: SUBJECT_A, seatId: 'seat-a', incarnation: 'inc-a'});
const BINDING_B = Object.freeze({subject: SUBJECT_B, seatId: 'seat-b', incarnation: 'inc-b'});

let tmpRoot, journalDir, journalFile, signerFile;

/** @summary Generates an Ed25519 custody keypair with canonical DER encodings and fingerprint. */
function generateCustodyKey(kid = 'kid-1') {
    const pair     = crypto.generateKeyPairSync('ed25519');
    const pkcs8Der = pair.privateKey.export({format: 'der', type: 'pkcs8'});
    const spkiDer  = pair.publicKey.export({format: 'der', type: 'spki'});
    return {
        kid,
        privateKey         : pair.privateKey,
        publicKey          : pair.publicKey,
        privateKeyBase64Url: pkcs8Der.toString('base64url'),
        publicKeyBase64Url : spkiDer.toString('base64url'),
        fingerprint        : `sha256:${crypto.createHash('sha256').update(spkiDer).digest('hex')}`
    };
}

/** @summary Writes a canonical class-9 signer custody file with explicit permissions. */
function writeSignerFile(filePath, {target = TARGET, issuer = ISSUER, kid, privateKeyBase64Url}, mode = 0o600) {
    const content = stringifyCanonicalJson({
        version   : 1,
        target,
        issuer,
        kid,
        privateKey: privateKeyBase64Url
    }) + '\n';
    fs.mkdirSync(path.dirname(filePath), {recursive: true});
    fs.writeFileSync(filePath, content, {mode: 0o600});
    fs.chmodSync(filePath, mode);
    return content;
}

/** @summary Derives an independently known lineage descriptor for the given reserved kid and fingerprint. */
function makeLineage({target = TARGET, issuer = ISSUER, kid = 'kid-1', fingerprint, attemptId = 'attempt-a',
    originRunId = '11111111-1111-4111-8111-111111111111'}) {
    const value = {
        issuer,
        reservation: {attemptId, kid, originRunId},
        fingerprint
    };
    return {...value, head: familyLineageHead({planeId: target.planeId, ...value})};
}

/** @summary Builds one canonical logical operation across supported publication phases. */
function logical(kind, patch = {}) {
    const common = {kind, operationId: `op-${kind}`, effectiveAt: BASE_TIME};
    if (kind === 'baseline') {
        return {...common, expectedPlaneRevision: 0, bindings: [BINDING_A], ...patch};
    }
    const bound = {
        ...common,
        binding                   : BINDING_A,
        expectedMembershipRevision: 1,
        expectedAdmissionRevision : 0
    };
    switch (kind) {
        case 'bind':
            return {...bound, binding: BINDING_B, expectedMembershipRevision: 0, ...patch};
        case 'rekey':
            return {...bound, newSeatId: 'renamed-seat', ...patch};
        case 'retire':
            return {
                ...bound,
                removal: {operationId: 'removal-a', completedAt: BASE_TIME, outcome: 'removed'},
                ...patch
            };
        case 'confirm':
            return {
                ...bound,
                family           : 'gpt',
                model            : null,
                newFamily        : false,
                operatorPrincipal: 'owner:connection:stable-person',
                unattestedReason : 'No bound model proposal.',
                ...patch
            };
        default:
            return {
                ...bound,
                expectedAdmissionRevision: 1,
                family                   : 'gpt',
                model                    : null,
                newFamily                : false,
                operatorPrincipal        : 'owner:connection:stable-person',
                unattestedReason         : 'No bound model proposal.',
                targetAdmissionId        : familyAdmissionKey({
                    planeId    : TARGET.planeId,
                    issuer     : ISSUER,
                    operationId: 'op-confirm',
                    kind       : 'confirm'
                }),
                reason                   : 'Correct the original declaration.',
                ...patch
            };
    }
}

/** @summary Builds a detached qualified observation for a receipt or not-found response. */
function buildObservation({operation = null, revision = 0, lineage, found = true, target = TARGET, issuer = ISSUER, admittedAt}) {
    const operationId = operation.operationId;
    const baseline    = operation.kind === 'baseline';
    const declaration = operation.kind === 'confirm' || operation.kind === 'correct';
    const bindings    = baseline ? operation.bindings : [operation.binding];
    const receipt     = found ? {
        state : 'found',
        operationId,
        digest: validateIdentityPublicationOperation(operation).digest,
        result: {
            operationId,
            kind              : operation.kind,
            revision,
            admittedAt        : admittedAt ?? BASE_TIME + revision,
            membershipRevision: baseline ? null : operation.expectedMembershipRevision + Number(!declaration),
            admissionRevision : baseline ? null : operation.expectedAdmissionRevision + Number(declaration),
            bindingIds        : bindings.map(b => familyMembershipKey({planeId: target.planeId, ...b})),
            admissionId       : declaration ? familyAdmissionKey({planeId: target.planeId, issuer, operationId, kind: operation.kind}) : null
        }
    } : {state: 'not-found', operationId};

    return {
        state                 : 'available',
        publicationObservation: {
            version : 1,
            target  : {...target},
            revision,
            baseline: revision > 0 ? 'present' : 'absent',
            lineage,
            founding: {revision: 1, digest: 'sha256:' + 'b'.repeat(64)},
            receipt
        }
    };
}

/** @summary Builds a plain test-owned config tree matching the resolved Tier-1 shape (no AiConfig import). */
function makePlainFleetTree({
    dataDir,
    agentsRoot,
    signerPath = '',
    admissionTokenFile = '',
    planeBearer = '',
    planeBearerFile = '',
    planeAdmissionBearer = '',
    planeAdmissionBearerFile = '',
    viewerMcAuthorization = '',
    viewerMcAuthorizationFile = '',
    bearer = '',
    signingKey = '',
    providerBootstrapPat = '',
    providerBootstrapPatFile = '',
    planeBase = '',
    planeInternalHosts = [],
    target = TARGET
} = {}) {
    return {
        publicUrl    : 'http://127.0.0.1:8083/fleet',
        allowedHosts : ['127.0.0.1', 'localhost'],
        mcpHttpHost  : '127.0.0.1',
        mcpListenHost: '127.0.0.1',
        plane        : {id: target.planeId, dataRoot: target.dataRoot, standalone: false},
        auth         : {
            mode                   : 'github-pat',
            host                   : null,
            issuerUrl              : null,
            trustProxyIdentity     : false,
            pinFirstProviderSubject: false,
            githubApiBaseUrl       : 'https://api.github.test',
            patCacheTtlSeconds     : 60,
            patStaleGraceSeconds   : 0,
            patDiskCachePath       : '',
            patValidationTimeoutMs : 5000,
            allowedUsers           : [],
            providerBootstrapPat,
            providerBootstrapPatFile
        },
        orchestrator : {
            deploymentStateBridge: {
                snapshotPath    : '',
                staleAfterMs    : 120000,
                maxSnapshotBytes: 256 * 1024
            }
        },
        fleet        : {
            port                         : 0,
            dataDir,
            agentsRoot,
            contentRoot                  : '',
            planeBase,
            planeBearer,
            planeInternalHosts,
            planeBearerFile,
            planeCredentialFd            : null,
            planeAdmissionBearer,
            planeAdmissionBearerFile,
            planeBearerClass             : '',
            admissionTokenFile,
            viewerMcAuthorization,
            viewerMcAuthorizationFile,
            bearer,
            signingKey,
            identityPublicationSignerFile: signerPath,
            bearerHandshake              : false,
            openWorkWakes                : false,
            cockpitOrigins               : ['http://127.0.0.1:8080'],
            wakeReceiverManifestPath     : '',
            wakeReceiverStateDir         : '',
            wakeReceiverBase             : '',
            wakeSelfBase                 : ''
        }
    };
}

/** @summary Asserts no private key material or 24-char slice appears in serialized text. */
function assertZeroSecretExposure(value, secret) {
    const haystack = typeof value === 'string' ? value : JSON.stringify(value);
    expect(haystack).not.toContain('BEGIN PRIVATE KEY');
    if (secret) {
        expect(haystack).not.toContain(secret);
        for (let i = 0; i + 24 <= secret.length; i += 8) {
            expect(haystack).not.toContain(secret.slice(i, i + 24));
        }
    }
}

/** @summary Verifies exact wire token structure and Ed25519 signature independently of the issuer. */
function decodeAndVerifyWireToken(token, {publicKey, expectedTarget = TARGET, expectedIssuer = ISSUER, expectedKid}) {
    const parts = token.split('.');
    expect(parts).toHaveLength(2);
    const payloadBytes = Buffer.from(parts[0], 'base64url');
    const sigBytes     = Buffer.from(parts[1], 'base64url');
    expect(payloadBytes.toString('base64url')).toBe(parts[0]);
    expect(sigBytes.toString('base64url')).toBe(parts[1]);
    expect(sigBytes.length).toBe(64);

    const signedBytes = Buffer.concat([Buffer.from(IDENTITY_PUBLICATION_DOMAIN + '\0', 'utf8'), payloadBytes]);
    expect(crypto.verify(null, signedBytes, publicKey, sigBytes)).toBe(true);

    const envelope = JSON.parse(payloadBytes.toString('utf8'));
    expect(payloadBytes.toString('utf8')).toBe(stringifyCanonicalJson(envelope));
    expect(envelope.version).toBe(1);
    expect(envelope.purpose).toBe(IDENTITY_PUBLICATION_PURPOSE);
    expect(envelope.audience).toBe(expectedTarget.planeId);
    expect(envelope.issuer).toBe(expectedIssuer);
    expect(envelope.kid).toBe(expectedKid);
    expect(envelope.expiresAt - envelope.issuedAt).toBe(IDENTITY_PUBLICATION_VALIDITY_MS);
    return envelope;
}

test.beforeEach(() => {
    tmpRoot     = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'family-publication-issuer-')));
    journalDir  = path.join(tmpRoot, 'journal');
    journalFile = path.join(journalDir, 'publication-intents.json');
    signerFile  = path.join(tmpRoot, 'custody', 'publication-signer.json');
    fs.mkdirSync(journalDir, {recursive: true});
    fs.writeFileSync(journalFile, stringifyCanonicalJson({version: 1, target: TARGET, issuer: ISSUER, entries: []}) + '\n', {mode: 0o600});
    fs.chmodSync(journalFile, 0o600);
});

test.afterEach(() => {
    fs.rmSync(tmpRoot, {force: true, recursive: true});
});

test('AC-1: enforces exact wire envelope contract and fails closed on invalid inputs before dispatch custody on both signing and re-signing', async () => {
    const key1    = generateCustodyKey('kid-1');
    const key2    = generateCustodyKey('kid-2');
    const lineage = makeLineage({kid: 'kid-1', fingerprint: key1.fingerprint});
    writeSignerFile(signerFile, {kid: 'kid-1', privateKeyBase64Url: key1.privateKeyBase64Url});

    // Endpoint resolution policy
    expect(resolveFamilyPublicationEndpoint('https://plane.example.test/')).toBe('https://plane.example.test' + PLANE_IDENTITY_PUBLICATION_PATH);
    expect(resolveFamilyPublicationEndpoint('http://127.0.0.1:3102/')).toBe('http://127.0.0.1:3102' + PLANE_IDENTITY_PUBLICATION_PATH);
    expect(resolveFamilyPublicationEndpoint('https://user:pass@plane.example.test')).toBeNull();
    expect(resolveFamilyPublicationEndpoint('http://ingress:8080')).toBeNull();
    expect(resolveFamilyPublicationEndpoint('http://ingress:8080', {allowPlainHttpHosts: ['ingress']}))
        .toBe('http://ingress:8080' + PLANE_IDENTITY_PUBLICATION_PATH);

    let   observationFn = () => {throw new Error('unexpected reconcile');};
    const journal       = openFamilyPublicationJournal({
        directory                 : journalDir,
        target                    : TARGET,
        issuer                    : ISSUER,
        readPublicationObservation: req => observationFn(req)
    });

    const baseline = logical('baseline');
    journal.prepare({operation: baseline});

    // Unknown option key and invalid bindings on createFamilyPublicationIssuer throw invalid-issuer-binding
    const baseIssuerOpts = {
        composedFleet: true,
        target       : TARGET,
        issuer       : ISSUER,
        endpoint     : 'https://plane.example.test' + PLANE_IDENTITY_PUBLICATION_PATH,
        journal,
        resolveSigner: () => loadClass9SignerCustody({signerFile, expectedTarget: TARGET, expectedIssuer: ISSUER}),
        authorize    : async () => ({authorized: true}),
        fetchImpl    : async () => {throw new Error('not expected');},
        clock        : () => BASE_TIME + 100
    };
    expect(() => createFamilyPublicationIssuer({...baseIssuerOpts, extraOption: true})).toThrow('invalid-issuer-binding');
    expect(() => createFamilyPublicationIssuer({...baseIssuerOpts, endpoint: 'https://plane.example.test/wrong-path'})).toThrow('invalid-issuer-binding');
    expect(() => createFamilyPublicationIssuer({...baseIssuerOpts, issuer: ''})).toThrow('invalid-issuer-binding');
    expect(() => createFamilyPublicationIssuer({...baseIssuerOpts, target: {planeId: 'p', dataRoot: 'relative'}})).toThrow('invalid-issuer-binding');

    let fetchCalls   = 0;
    let clockValue   = BASE_TIME + 100;
    let authImpl     = async () => ({authorized: true});
    let signerImpl   = () => loadClass9SignerCustody({signerFile, expectedTarget: TARGET, expectedIssuer: ISSUER});
    let fetchHandler = async () => {throw new Error('unexpected POST');};

    const issuer = createFamilyPublicationIssuer({
        ...baseIssuerOpts,
        authorize    : ctx => authImpl(ctx),
        resolveSigner: ctx => signerImpl(ctx),
        fetchImpl    : async (url, init) => {
            fetchCalls++;
            return fetchHandler(url, init);
        },
        clock        : () => clockValue
    });

    const validProfile = {
        algorithm : 'ed25519',
        domain    : IDENTITY_PUBLICATION_DOMAIN,
        mediaType : IDENTITY_PUBLICATION_MEDIA_TYPE,
        purpose   : IDENTITY_PUBLICATION_PURPOSE,
        validityMs: IDENTITY_PUBLICATION_VALIDITY_MS,
        version   : 1
    };

    const assertPreDispatchRefusals = async (invoke, expectedJournalState, opId) => {
        const callsBefore = fetchCalls;
        // Unknown request key
        expect(await invoke({operationId: opId, expectedLineage: lineage, extraKey: 1})).toMatchObject({state: 'refused', code: 'unknown-issuance-input'});
        // Bad operationId
        for (const badId of ['', ' padded ', null, 42]) {
            expect(await invoke({operationId: badId, expectedLineage: lineage})).toMatchObject({state: 'refused', code: 'invalid-operation-id'});
        }
        // Wrong profile fields & unknown profile key
        for (const badProfile of [
            {purpose: 'bridge'},
            {domain: 'other.domain'},
            {algorithm: 'rsa'},
            {validityMs: 60000},
            {mediaType: 'application/json'},
            {version: 2},
            {extra: true},
            []
        ]) {
            expect(await invoke({operationId: opId, expectedLineage: lineage, profile: badProfile}))
                .toMatchObject({state: 'refused', code: 'invalid-signing-profile'});
        }
        // Wrong expectedTarget / expectedIssuer / expectedKid / expectedLineage
        expect(await invoke({operationId: opId, expectedLineage: lineage, expectedTarget: {planeId: 'other', dataRoot: TARGET.dataRoot}}))
            .toMatchObject({state: 'refused', code: 'target-mismatch'});
        expect(await invoke({operationId: opId, expectedLineage: lineage, expectedIssuer: 'other-issuer'}))
            .toMatchObject({state: 'refused', code: 'issuer-mismatch'});
        expect(await invoke({operationId: opId, expectedLineage: lineage, expectedKid: ''}))
            .toMatchObject({state: 'refused', code: 'invalid-kid'});
        expect(await invoke({operationId: opId, expectedLineage: lineage, expectedKid: 'kid-other'}))
            .toMatchObject({state: 'refused', code: 'signer-kid-mismatch'});
        expect(await invoke({operationId: opId, expectedLineage: {...lineage, head: 'identity-family-lineage-head-' + '0'.repeat(64)}}))
            .toMatchObject({state: 'refused', code: 'invalid-expected-lineage'});
        // Unretained operation
        expect(await invoke({operationId: 'unretained-op', expectedLineage: lineage}))
            .toMatchObject({state: 'refused', code: 'unknown-operation'});

        // Bad clocks (NaN, negative, overflow)
        for (const badClock of [NaN, -1, -0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - IDENTITY_PUBLICATION_VALIDITY_MS + 1]) {
            clockValue = badClock;
            expect(await invoke({operationId: opId, expectedLineage: lineage}))
                .toMatchObject({state: 'refused', code: 'clock-unavailable'});
        }
        clockValue = BASE_TIME + 100;

        // Revoked & throwing authorize
        authImpl = async () => ({authorized: false, code: 'operator-revoked'});
        expect(await invoke({operationId: opId, expectedLineage: lineage})).toMatchObject({state: 'refused', code: 'operator-revoked'});
        authImpl = async () => {throw Object.assign(new Error('auth down'), {code: 'authority-down'});};
        expect(await invoke({operationId: opId, expectedLineage: lineage})).toMatchObject({state: 'refused', code: 'authority-down'});
        authImpl = async () => ({authorized: true});

        // Forged plain custody object
        signerImpl = () => ({custodySource: 'composed-fleet-file', fingerprint: key1.fingerprint, issuer: ISSUER, kid: 'kid-1', target: TARGET});
        expect(await invoke({operationId: opId, expectedLineage: lineage})).toMatchObject({state: 'refused', code: 'invalid-signer-custody'});

        // Mismatched key fingerprint for reserved kid
        const wrongKeySameKidFile = path.join(tmpRoot, 'custody', 'wrong-same-kid.json');
        writeSignerFile(wrongKeySameKidFile, {kid: 'kid-1', privateKeyBase64Url: key2.privateKeyBase64Url});
        signerImpl = () => loadClass9SignerCustody({signerFile: wrongKeySameKidFile, expectedTarget: TARGET, expectedIssuer: ISSUER});
        expect(await invoke({operationId: opId, expectedLineage: lineage})).toMatchObject({state: 'refused', code: 'signer-key-mismatch'});

        // RSA non-Ed25519 key in signer file
        const rsaPair = crypto.generateKeyPairSync('rsa', {modulusLength: 2048});
        const rsaFile = path.join(tmpRoot, 'custody', 'rsa-signer.json');
        writeSignerFile(rsaFile, {
            kid                : 'kid-rsa',
            privateKeyBase64Url: rsaPair.privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64url')
        });
        expect(() => loadClass9SignerCustody({signerFile: rsaFile, expectedTarget: TARGET, expectedIssuer: ISSUER})).toThrow('signer-invalid');
        signerImpl = () => loadClass9SignerCustody({signerFile: rsaFile, expectedTarget: TARGET, expectedIssuer: ISSUER});
        expect(await invoke({operationId: opId, expectedLineage: lineage})).toMatchObject({state: 'refused', code: 'signer-invalid'});

        // Restore valid signer
        signerImpl = () => loadClass9SignerCustody({signerFile, expectedTarget: TARGET, expectedIssuer: ISSUER});
        expect(fetchCalls).toBe(callsBefore);
        expect(journal.read(opId).state).toBe(expectedJournalState);
    };

    // Reconcile input validation fails closed with 0 HTTP calls
    expect(await issuer.reconcile({operationId: baseline.operationId, expectedLineage: lineage, extra: 1}))
        .toMatchObject({state: 'refused', code: 'unknown-issuance-input'});
    expect(await issuer.reconcile({operationId: '', expectedLineage: lineage}))
        .toMatchObject({state: 'refused', code: 'invalid-operation-id'});
    expect(await issuer.reconcile({operationId: baseline.operationId, expectedLineage: {...lineage, issuer: 'other'}}))
        .toMatchObject({state: 'refused', code: 'invalid-expected-lineage'});
    expect(await issuer.reconcile({operationId: baseline.operationId, expectedLineage: lineage}))
        .toMatchObject({state: 'prepared', operationId: baseline.operationId});
    expect(fetchCalls).toBe(0);

    // 1) All refusals on initial issue leave journal in 'prepared' with 0 HTTP calls
    await assertPreDispatchRefusals(req => issuer.issue(req), 'prepared', baseline.operationId);

    // 2) Valid initial issue with explicit valid profile checks exact wire envelope + headers
    let   capturedRequest = null;
    const baselineObs     = buildObservation({operation: baseline, revision: 1, lineage});
    fetchHandler = async (url, init) => {
        capturedRequest = {url, init};
        observationFn = () => baselineObs;
        return new Response(JSON.stringify({state: 'accepted', receipt: baselineObs.publicationObservation.receipt.result}), {
            status : 201,
            headers: {'content-type': 'application/json'}
        });
    };

    const baselineRes = await issuer.issue({
        operationId    : baseline.operationId,
        expectedLineage: lineage,
        expectedTarget : TARGET,
        expectedIssuer : ISSUER,
        expectedKid    : 'kid-1',
        profile        : validProfile
    });
    expect(baselineRes.state).toBe('accepted');
    expect(fetchCalls).toBe(1);
    expect(capturedRequest.url).toBe('https://plane.example.test' + PLANE_IDENTITY_PUBLICATION_PATH);
    expect(capturedRequest.init.method).toBe('POST');
    expect(capturedRequest.init.headers['content-type']).toBe(IDENTITY_PUBLICATION_MEDIA_TYPE);
    expect(Object.keys(capturedRequest.init.headers).some(k => k.toLowerCase() === 'authorization')).toBe(false);

    const decodedBaseline = decodeAndVerifyWireToken(capturedRequest.init.body, {
        publicKey  : key1.publicKey,
        expectedKid: 'kid-1'
    });
    expect(decodedBaseline.operation).toEqual(baseline);

    // 3) Dispatch a bind op whose delivery expires (401 outside-validity) so we can test ALL fail-closed inputs on redeliver()
    const bindOp = logical('bind');
    journal.prepare({operation: bindOp});
    fetchHandler = async () => new Response(JSON.stringify({error: {code: 'outside-validity'}}), {
        status : 401,
        headers: {'content-type': 'application/json'}
    });
    const expiredRes = await issuer.issue({operationId: bindOp.operationId, expectedLineage: lineage});
    expect(expiredRes).toMatchObject({state: 'refused', code: 'outside-validity', httpStatus: 401, retryableDelivery: true});
    expect(journal.read(bindOp.operationId).state).toBe('dispatched');

    observationFn = () => buildObservation({operation: bindOp, revision: 1, lineage, found: false});
    await assertPreDispatchRefusals(req => issuer.redeliver({reason: 'delivery-expired', ...req}), 'dispatched', bindOp.operationId);
    const badReasonRes = await issuer.redeliver({operationId: bindOp.operationId, expectedLineage: lineage, reason: 'unexpected-reason'});
    expect(badReasonRes).toMatchObject({state: 'refused', code: 'absent-receipt-no-replay-authority'});
    assertZeroSecretExposure([baselineRes, expiredRes, badReasonRes], key1.privateKeyBase64Url);
    expect(fetchCalls).toBe(2);
});

test('AC-2: writes durable dispatch custody before POST and refuses out-of-order/unaccepted-baseline before signing or sending', async () => {
    const key1    = generateCustodyKey('kid-1');
    const lineage = makeLineage({kid: 'kid-1', fingerprint: key1.fingerprint});
    writeSignerFile(signerFile, {kid: 'kid-1', privateKeyBase64Url: key1.privateKeyBase64Url});

    let   obsResponse = null;
    const reopen      = () => openFamilyPublicationJournal({
        directory                 : journalDir,
        target                    : TARGET,
        issuer                    : ISSUER,
        readPublicationObservation: () => obsResponse
    });
    const journal  = reopen();
    const baseline = logical('baseline');
    const bindOp   = logical('bind');
    journal.prepare({operation: baseline});
    journal.prepare({operation: bindOp});

    let fetchCalls                 = 0;
    let independentStateDuringPost = null;

    const issuer = createFamilyPublicationIssuer({
        composedFleet: true,
        target       : TARGET,
        issuer       : ISSUER,
        endpoint     : 'https://plane.example.test' + PLANE_IDENTITY_PUBLICATION_PATH,
        journal,
        resolveSigner: () => loadClass9SignerCustody({signerFile, expectedTarget: TARGET, expectedIssuer: ISSUER}),
        authorize    : async () => ({authorized: true}),
        clock        : () => BASE_TIME + 100,
        fetchImpl    : async () => {
            fetchCalls++;
            // Independent journal read from disk BEFORE HTTP response returns must already see 'dispatched'
            independentStateDuringPost = reopen().read(baseline.operationId).state;
            obsResponse = buildObservation({operation: baseline, revision: 1, lineage});
            return new Response(JSON.stringify({state: 'accepted', receipt: obsResponse.publicationObservation.receipt.result}), {
                status : 201,
                headers: {'content-type': 'application/json'}
            });
        }
    });

    // Baseline unaccepted -> bind fails recordDispatch before signing or HTTP POST
    expect(await issuer.issue({operationId: bindOp.operationId, expectedLineage: lineage}))
        .toMatchObject({state: 'refused', code: 'baseline-unaccepted'});
    expect(fetchCalls).toBe(0);
    expect(reopen().read(bindOp.operationId).state).toBe('prepared');

    // Baseline succeeds and proved durable dispatch custody on disk during POST
    const baselineRes = await issuer.issue({operationId: baseline.operationId, expectedLineage: lineage});
    expect(baselineRes.state).toBe('accepted');
    expect(independentStateDuringPost).toBe('dispatched');
    expect(fetchCalls).toBe(1);

    // Same-subject ordering: prepare retire then confirm; confirm fails operation-out-of-order with 0 POSTs
    const retireOp  = logical('retire');
    const confirmOp = logical('confirm');
    journal.prepare({operation: retireOp});
    journal.prepare({operation: confirmOp, retryToken: 'confirm-token-1'});
    expect(await issuer.issue({operationId: confirmOp.operationId, expectedLineage: lineage}))
        .toMatchObject({state: 'refused', code: 'operation-out-of-order'});
    expect(fetchCalls).toBe(1);
    expect(reopen().read(confirmOp.operationId).state).toBe('prepared');
});

test('AC-2: real Memory Core composition verifies issuance, expiry re-sign, lost-ack recovery, absent-receipt non-replay, and already-accepted', () => {
    const compDir = path.join(tmpRoot, 'mc-composition');
    fs.mkdirSync(compDir, {recursive: true});

    const script = `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import path from 'node:path';
        import {registerHooks} from 'node:module';
        import {generateKeyPairSync} from 'node:crypto';
        import {parse} from 'acorn';
        import Database from 'better-sqlite3';

        const rootUrl = ${JSON.stringify(ROOT_URL)}, compDir = ${JSON.stringify(compDir)};
        const url = rel => new URL(rel, rootUrl).href;

        await import('neo.mjs/src/Neo.mjs');
        await import('neo.mjs/src/core/_export.mjs');

        const RequestContextService = (await import(url('ai/mcp/server/shared/services/RequestContextService.mjs'))).default;
        const {stringifyCanonicalJson: canonical} = await import(url('ai/services/shared/canonicalJson.mjs'));
        const {familyAdmissionKey, familyLineageHead} = await import(url('ai/services/shared/identityPublicationKeys.mjs'));
        const {compileIdentityPublicationBoot} = await import(url('ai/services/memory-core/helpers/identityPublicationBoot.mjs'));
        const {compileFoundingFamilySeed} = await import(url('ai/graph/identityFoundingSeed.mjs'));
        const {consumeIdentityPublicationBoot, readIdentityPublicationLineage} = await import(url('ai/services/memory-core/helpers/identityPublicationLineage.mjs'));
        const {admitIdentityPublication, readIdentityPublicationSnapshot} = await import(url('ai/services/memory-core/helpers/identityPublicationAdmission.mjs'));
        const {installIdentityFoundingSource} = await import(url('ai/services/memory-core/helpers/identityFoundingStorage.mjs'));
        const {openFamilyPublicationJournal} = await import(url('ai/services/fleet/familyPublicationJournal.mjs'));
        const {createFamilyPublicationIssuer, loadClass9SignerCustody} = await import(url('ai/services/fleet/familyPublicationIssuer.mjs'));
        const {validateIdentityPublicationOperation} = await import(url('ai/services/shared/identityPublicationOperation.mjs'));

        const db = new Database(':memory:');
        db.exec('CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL); CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, target TEXT, type TEXT, data TEXT NOT NULL);');

        const target = {planeId: 'mc-issuer-composition', dataRoot: path.join(compDir, 'plane-root')};
        const issuerId = 'fleet-issuer-comp';
        const key = generateKeyPairSync('ed25519');
        const privDerB64 = key.privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64url');
        const pubDerB64  = key.publicKey.export({format: 'der', type: 'spki'}).toString('base64url');
        const reservation = {attemptId: 'comp-attempt', kid: 'comp-kid-1', originRunId: '123e4567-e89b-42d3-a456-426614174000'};
        const reserveText = canonical({version: 1, target, issuer: issuerId, reservation, trust: null});
        const boundText = canonical({version: 1, target, issuer: issuerId, reservation, trust: [{kid: reservation.kid, publicKey: pubDerB64}]});
        const expectedLineage = {
            issuer     : issuerId,
            reservation: {...reservation},
            fingerprint: compileIdentityPublicationBoot(boundText, target).descriptor.trust[0].fingerprint
        };
        expectedLineage.head = familyLineageHead({planeId: target.planeId, ...expectedLineage});

        const seed = compileFoundingFamilySeed({
            identities: [{id: '@founder', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'gpt'}}],
            subjects  : [{identityKey: '@founder', subject: {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: 'founder'}}]
        });
        const foundingText = canonical({sourceRevision: 'comp-founding-rev', seed});
        const config = {
            identityPublicationBoot    : null,
            identityPublicationFounding: null,
            plane                      : {id: target.planeId, dataRoot: target.dataRoot},
            transport                  : 'streamable-http',
            mcpHttpHost                : '127.0.0.1',
            mcpListenHost              : '127.0.0.1',
            mcpHttpPort                : 0,
            fleet                      : {cockpitOrigins: ['http://127.0.0.1:8080']},
            orchestrator               : {wakeDispatch: {}},
            auth                       : {
                mode                   : 'github-pat',
                githubApiBaseUrl       : 'https://forge.fixture',
                patCacheTtlSeconds     : 60,
                patStaleGraceSeconds   : 0,
                patDiskCachePath       : '',
                patValidationTimeoutMs : 1000,
                allowedUsers           : [],
                pinFirstProviderSubject: false,
                host                   : null,
                issuerUrl              : null,
                trustProxyIdentity     : false
            }
        };

        let installedResolve;
        const installedPromise = new Promise(resolve => {installedResolve = resolve;});
        const noop = new Proxy({}, {get: (_target, prop) => prop === 'then' ? undefined : () => undefined});
        const health = new Proxy({recordStartupDependency() {}, ensureHealthy: () => {throw new Error('stub');}},
            {get: (obj, prop) => obj[prop] ?? noop[prop]});
        const graph = new Proxy({
            async ready() {},
            consumeIdentityPublicationBoot: (text, resolvedTarget) => consumeIdentityPublicationBoot(db, text, resolvedTarget),
            installIdentityFoundingSource: opts => {const r = installIdentityFoundingSource(db, opts); installedResolve(); return r;},
            admitIdentityPublication: (token, opts) => admitIdentityPublication(db, token, opts),
            readIdentityPublicationSnapshot: opts => readIdentityPublicationSnapshot(db, opts),
            readIdentityPublicationLineage: (text, resolvedTarget) => readIdentityPublicationLineage(db, text, resolvedTarget)
        }, {get: (obj, prop) => obj[prop] ?? noop[prop]});
        const memory = new Proxy({addMemory: async () => ({ok: true})}, {get: (obj, prop) => obj[prop] ?? noop[prop]});
        const permissions = new Proxy({listPermissions: async () => ({identity: '@' + RequestContextService.getUserId()})},
            {get: (obj, prop) => obj[prop] ?? noop[prop]});
        Object.assign(globalThis, {
            compositionConfig: config, compositionGraph: graph, compositionHealth: health,
            compositionMemory: memory, compositionPermissions: permissions, compositionNoop: noop
        });

        const serverUrl  = url('ai/mcp/server/memory-core/Server.mjs');
        const toolsUrl   = url('ai/mcp/server/memory-core/toolService.mjs');
        const serviceUrl = url('ai/services/memory-core/IdentityPublicationService.mjs');
        const keep = new Set([
            '../BaseServer.mjs', './toolService.mjs', '../../ToolService.mjs',
            '../shared/services/AuthService.mjs', '../shared/services/AuthMiddleware.mjs',
            '../shared/services/RequestContextService.mjs', '../../../services/memory-core/IdentityPublicationService.mjs'
        ]);
        const stubs = new Map();
        for (const parent of [serverUrl, toolsUrl]) {
            const ast = parse(fs.readFileSync(new URL(parent), 'utf8'), {ecmaVersion: 'latest', sourceType: 'module'});
            for (const decl of ast.body.filter(node => node.type === 'ImportDeclaration')) {
                const spec = decl.source.value;
                if (!spec.startsWith('.') || keep.has(spec)) continue;
                const expr = name => {
                    if (spec.endsWith('config.mjs') || name === 'Memory_Config') return 'globalThis.compositionConfig';
                    if (spec.endsWith('/GraphService.mjs') || name === 'Memory_GraphService') return 'globalThis.compositionGraph';
                    if ((spec.endsWith('/HealthService.mjs') && name === 'default') || name === 'Memory_HealthService') return 'globalThis.compositionHealth';
                    if (spec.endsWith('/MemoryService.mjs')) return 'globalThis.compositionMemory';
                    if (spec.endsWith('/PermissionService.mjs')) return 'globalThis.compositionPermissions';
                    if (name === 'hostedCommunityToolNames') return 'new Set()';
                    if (name === 'getHostedCommunityBoundaryRejection') return '() => null';
                    if (name === 'areHostedCommunityToolsVisible') return '() => true';
                    return name === 'default' || spec.endsWith('/services.mjs') ? 'globalThis.compositionNoop' : '() => undefined';
                };
                stubs.set(parent + '|' + spec, decl.specifiers.map(item => item.type === 'ImportDefaultSpecifier'
                    ? 'export default ' + expr('default') + ';'
                    : 'export const ' + item.imported.name + ' = ' + expr(item.imported.name) + ';').join(';'));
            }
        }
        stubs.set(serviceUrl + '|../../mcp/server/memory-core/config.mjs', 'export default globalThis.compositionConfig;');
        stubs.set(serviceUrl + '|./GraphService.mjs', 'export default globalThis.compositionGraph;');
        const hooks = registerHooks({resolve(spec, ctx, next) {
            const code = stubs.get(ctx.parentURL + '|' + spec);
            return code === undefined ? next(spec, ctx) : {url: 'data:text/javascript,' + encodeURIComponent(code), shortCircuit: true};
        }});

        const actualFetch = globalThis.fetch;
        globalThis.fetch = async (input, options) => {
            const addr = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
            if (addr.href === 'https://forge.fixture/user') return new Response(JSON.stringify({id: 42, login: 'fixture-operator'}), {status: 200});
            assert.equal(addr.hostname, '127.0.0.1');
            return actualFetch(input, options);
        };

        let server, transport, service, pubClient;
        try {
            const Server = (await import(serverUrl)).default;
            class CompServer extends Server {
                static config = {className: 'Test.Unit.MemoryCore.FamilyPublicationIssuerCompositionServer'};
                async boot() {}
                startHeapObservation() {}
                startResolvedConfigReport() {}
            }
            Neo.setupClass(CompServer);
            transport = (await import(url('ai/mcp/server/shared/services/TransportService.mjs'))).default;
            service = (await import(serviceUrl)).default;
            const {createIdentityPublicationClient} = await import(url('ai/services/shared/identityPublicationClient.mjs'));

            const boot = async (bootText, founding = null) => {
                for (const mcp of transport.mcpServers.values()) await mcp.close();
                await server?.mcpServer?.close();
                if (transport.httpServer?.listening) await new Promise(resolve => transport.httpServer.close(resolve));
                transport.httpServer = null;
                transport.transports.clear();
                transport.mcpServers.clear();
                server?.destroy();
                server = Neo.create(CompServer);
                await server.ready();
                Object.assign(server, {
                    aiConfig: config,
                    logger  : {info() {}, warn() {}, error() {}},
                    loadCustomConfig: async () => {
                        config.identityPublicationBoot     = bootText;
                        config.identityPublicationFounding = founding;
                    },
                    getPlaneMembers: () => [{path: 'storagePaths.graph', resolved: target.dataRoot + '/graph.sqlite', default: target.dataRoot + '/graph.sqlite'}],
                    runHealthcheckAndLogStatus: async () => {},
                    logSiblingConcurrency() {},
                    buildRequestContext: async auth => ({userId: auth.userId, username: auth.username})
                });
                await Server.prototype.boot.call(server);
                await server.identityPublicationStartup;
            };
            await boot(reserveText);
            await boot(boundText, foundingText);
            await installedPromise;

            const port = transport.httpServer.address().port;
            pubClient = createIdentityPublicationClient({
                baseUrl         : 'http://127.0.0.1:' + port + '/mcp',
                credential      : 'fixture-pat',
                expectedIdentity: '@fixture-operator',
                expectedTarget  : target
            });

            const jDir = path.join(compDir, 'journal');
            const sFile = path.join(compDir, 'signer.json');
            fs.mkdirSync(jDir, {recursive: true});
            fs.writeFileSync(path.join(jDir, 'publication-intents.json'),
                canonical({version: 1, target, issuer: issuerId, entries: []}) + '\\n', {mode: 0o600});
            fs.writeFileSync(sFile, canonical({version: 1, target, issuer: issuerId, kid: reservation.kid, privateKey: privDerB64}) + '\\n', {mode: 0o600});

            const journal = openFamilyPublicationJournal({
                directory               : jDir,
                target,
                issuer                  : issuerId,
                readPublicationObservation: ({operationId, expectedLineage: el}) => pubClient.readPublicationObservation({operationId, expectedLineage: el})
            });

            let clockFn = () => Date.now();
            let authCalls = 0;
            let postTokens = [];
            let postMode = 'normal';
            const issuer = createFamilyPublicationIssuer({
                composedFleet: true,
                target,
                issuer       : issuerId,
                endpoint     : 'http://127.0.0.1:' + port + '/identity/family-publications',
                journal,
                resolveSigner: () => loadClass9SignerCustody({signerFile: sFile, expectedTarget: target, expectedIssuer: issuerId}),
                authorize    : async () => {authCalls++; return {authorized: true};},
                clock        : () => clockFn(),
                fetchImpl    : async (endpointUrl, init) => {
                    postTokens.push(init.body);
                    if (postMode === 'fail-before-send') {
                        throw new Error('simulated connection reset before write');
                    }
                    const res = await actualFetch(endpointUrl, init);
                    if (postMode === 'drop-after-commit') {
                        assert.equal(res.status, 201);
                        throw new Error('simulated dropped ack after commit');
                    }
                    return res;
                }
            });

            const subj1 = {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: 'u1', providerUsername: 'ada'};
            const subj2 = {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: 'u2', providerUsername: 'grace'};
            const b1 = {subject: subj1, seatId: 'seat-1', incarnation: 'inc-1'};
            const b2 = {subject: subj2, seatId: 'seat-2', incarnation: 'inc-2'};
            const t0 = Date.now() - 1000;

            // 1. Baseline -> 201 accepted -> reconciled -> journal accepted
            const opBaseline = {kind: 'baseline', operationId: 'comp-baseline', effectiveAt: t0, expectedPlaneRevision: 0, bindings: [b1]};
            journal.prepare({operation: opBaseline});
            const res1 = await issuer.issue({operationId: opBaseline.operationId, expectedLineage});
            assert.equal(res1.state, 'accepted');
            assert.equal(journal.read(opBaseline.operationId).state, 'accepted');
            assert.equal(postTokens.length, 1);

            // Ensure shared wall clock advances strictly past baseline admittedAt
            while (Date.now() <= res1.receipt.admittedAt) await new Promise(r => setTimeout(r, 2));

            // 2. Bind with expired clock -> 401 outside-validity -> redeliver({reason: 'delivery-expired'})
            const opBind = {
                kind: 'bind', operationId: 'comp-bind', effectiveAt: t0 + 10,
                binding: b2, expectedMembershipRevision: 0, expectedAdmissionRevision: 0
            };
            const retainedBind = journal.prepare({operation: opBind});
            clockFn = () => Date.now() - 350000;
            const expRes = await issuer.issue({operationId: opBind.operationId, expectedLineage});
            assert.equal(expRes.state, 'refused');
            assert.equal(expRes.code, 'outside-validity');
            assert.equal(expRes.httpStatus, 401);
            assert.equal(expRes.retryableDelivery, true);
            assert.equal(journal.read(opBind.operationId).state, 'dispatched');

            clockFn = () => Date.now();
            const redelRes = await issuer.redeliver({operationId: opBind.operationId, expectedLineage, reason: 'delivery-expired'});
            assert.equal(redelRes.state, 'accepted');
            assert.equal(journal.read(opBind.operationId).state, 'accepted');
            assert.equal(postTokens.length, 3);
            const envExpired = JSON.parse(Buffer.from(postTokens[1].split('.')[0], 'base64url').toString('utf8'));
            const envRedelivered = JSON.parse(Buffer.from(postTokens[2].split('.')[0], 'base64url').toString('utf8'));
            assert.equal(envExpired.operation.operationId, opBind.operationId);
            assert.equal(envRedelivered.operation.operationId, opBind.operationId);
            assert.equal(envExpired.operation.effectiveAt, envRedelivered.operation.effectiveAt);
            assert.equal(canonical(envExpired.operation), retainedBind.canonicalOperation);
            assert.equal(canonical(envRedelivered.operation), retainedBind.canonicalOperation);
            assert.equal(validateIdentityPublicationOperation(envRedelivered.operation).digest, retainedBind.digest);
            assert.notEqual(envExpired.issuedAt, envRedelivered.issuedAt);
            assert.notEqual(envExpired.expiresAt, envRedelivered.expiresAt);
            assert.notEqual(postTokens[1], postTokens[2]);

            while (Date.now() <= redelRes.receipt.admittedAt) await new Promise(r => setTimeout(r, 2));

            // 3. Lost acknowledgement when MC committed (confirm) -> reconciled accepted, 0 re-signings, 1 POST
            const opConfirm = {
                kind: 'confirm', operationId: 'comp-confirm', effectiveAt: t0 + 20,
                binding: b2, expectedMembershipRevision: 1, expectedAdmissionRevision: 0,
                family: 'gpt', model: null, newFamily: false,
                operatorPrincipal: 'owner:connection:stable-person', unattestedReason: 'No bound model proposal.'
            };
            journal.prepare({operation: opConfirm, retryToken: 'confirm-retry-1'});
            postMode = 'drop-after-commit';
            const postsBeforeConfirm = postTokens.length;
            const lostAckAccepted = await issuer.issue({operationId: opConfirm.operationId, expectedLineage});
            assert.equal(lostAckAccepted.state, 'accepted');
            assert.equal(lostAckAccepted.reconciled, true);
            assert.equal(postTokens.length - postsBeforeConfirm, 1);
            assert.equal(journal.read(opConfirm.operationId).state, 'accepted');
            postMode = 'normal';

            // 4. Lost acknowledgement when MC did NOT commit (absent receipt)
            const opCorrect = {
                kind: 'correct', operationId: 'comp-correct', effectiveAt: t0 + 30,
                binding: b2, expectedMembershipRevision: 1, expectedAdmissionRevision: 1,
                family: 'gpt', model: null, newFamily: false,
                operatorPrincipal: 'owner:connection:stable-person', unattestedReason: 'No bound model proposal.',
                targetAdmissionId: familyAdmissionKey({planeId: target.planeId, issuer: issuerId, operationId: opConfirm.operationId, kind: 'confirm'}),
                reason: 'Clarify confirmed family.'
            };
            journal.prepare({operation: opCorrect, retryToken: 'correct-retry-1'});
            postMode = 'fail-before-send';
            const postsBeforeCorrect = postTokens.length;
            const ambRes = await issuer.issue({operationId: opCorrect.operationId, expectedLineage});
            assert.equal(ambRes.state, 'ambiguous');
            assert.equal(ambRes.code, 'acknowledgement-lost');
            assert.equal(postTokens.length - postsBeforeCorrect, 1);

            // Second issue() -> reconcile-required / absent-receipt-no-replay-authority with 0 POSTs
            const secondIssue = await issuer.issue({operationId: opCorrect.operationId, expectedLineage});
            assert.equal(secondIssue.state, 'reconcile-required');
            assert.equal(secondIssue.code, 'absent-receipt-no-replay-authority');
            assert.equal(postTokens.length - postsBeforeCorrect, 1);

            // reconcile() -> not-found with 0 POSTs
            const recRes = await issuer.reconcile({operationId: opCorrect.operationId, expectedLineage});
            assert.equal(recRes.state, 'not-found');
            assert.equal(postTokens.length - postsBeforeCorrect, 1);

            // redeliver with absent-receipt / lost-acknowledgement refuses absent-receipt-no-replay-authority with 0 POSTs
            for (const badReason of ['absent-receipt', 'lost-acknowledgement']) {
                const ref = await issuer.redeliver({operationId: opCorrect.operationId, expectedLineage, reason: badReason});
                assert.equal(ref.state, 'refused');
                assert.equal(ref.code, 'absent-receipt-no-replay-authority');
            }
            assert.equal(postTokens.length - postsBeforeCorrect, 1);
            assert.equal(journal.read(opCorrect.operationId).state, 'dispatched');
            postMode = 'normal';

            // 5. Already-accepted op returns already-accepted with 0 authorize calls and 0 POSTs
            const authBefore = authCalls;
            const postsBeforeAlready = postTokens.length;
            const already = await issuer.issue({operationId: opBaseline.operationId, expectedLineage});
            assert.equal(already.state, 'already-accepted');
            assert.deepEqual(already.receipt, res1.receipt);
            assert.equal(authCalls, authBefore);
            assert.equal(postTokens.length, postsBeforeAlready);
        } finally {
            await pubClient?.close();
            pubClient?.destroy();
            for (const mcp of transport?.mcpServers?.values() ?? []) await mcp.close();
            await server?.mcpServer?.close();
            if (transport?.httpServer?.listening) await new Promise(resolve => transport.httpServer.close(resolve));
            server?.destroy();
            service?.destroy();
            hooks.deregister();
            db.close();
            globalThis.fetch = actualFetch;
        }
    `;

    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
        encoding: 'utf8',
        timeout : 30000
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
});

test('AC-2: key rotation re-signs identical logical bytes via AuthService loopback HTTP and preserves overlap idempotency', async () => {
    const BaseServer       = (await import('../../../../../../ai/mcp/server/BaseServer.mjs')).default;
    const TransportService = (await import('../../../../../../ai/mcp/server/shared/services/TransportService.mjs')).default;

    const key1    = generateCustodyKey('kid-1');
    const key2    = generateCustodyKey('kid-2');
    const lineage = makeLineage({kid: 'kid-1', fingerprint: key1.fingerprint});
    writeSignerFile(signerFile, {kid: 'kid-1', privateKeyBase64Url: key1.privateKeyBase64Url});

    const receiptsByOp = new Map();
    let   revision     = 0;
    let   obsMode      = 'normal';

    const makeAuthConfig = () => ({
        mcpHttpHost  : '127.0.0.1',
        mcpListenHost: '127.0.0.1',
        mcpHttpPort  : 0,
        transport    : 'streamable-http',
        fleet        : {cockpitOrigins: ['http://127.0.0.1:8080']},
        auth         : {
            mode                   : 'github-pat',
            githubApiBaseUrl       : 'https://forge.fixture',
            patCacheTtlSeconds     : 60,
            patStaleGraceSeconds   : 0,
            patDiskCachePath       : '',
            patValidationTimeoutMs : 1000,
            allowedUsers           : [],
            pinFirstProviderSubject: false,
            host                   : null,
            issuerUrl              : null,
            trustProxyIdentity     : false
        }
    });

    const bootLoopback = async publicKeysMap => {
        if (TransportService.httpServer?.listening) {
            await new Promise((resolve, reject) => TransportService.httpServer.close(err => err ? reject(err) : resolve()));
        }
        TransportService.app = null;
        TransportService.httpServer = null;
        TransportService.transports = new Map();
        TransportService.mcpServers = new Map();

        const serverStub = {
            aiConfig : makeAuthConfig(),
            mcpServer: {connect: async () => {}},
            onSessionClosed() {},
            logger                           : QUIET,
            getServerMetadata                : () => ({name: 'KeyRotationLoopbackFixture'}),
            createIdentityPublicationBoundary: () => ({
                audience  : TARGET.planeId,
                issuer    : ISSUER,
                publicKeys: publicKeysMap,
                admit     : async token => {
                    const envelope = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
                    const op       = envelope.operation;
                    const existing = receiptsByOp.get(op.operationId);
                    if (existing) {
                        return {statusCode: 200, body: {state: 'idempotent', receipt: existing.result}};
                    }
                    revision++;
                    const obs     = buildObservation({operation: op, revision, lineage});
                    const receipt = obs.publicationObservation.receipt.result;
                    receiptsByOp.set(op.operationId, {operation: op, revision, result: receipt, obs});
                    return {statusCode: 201, body: {state: 'accepted', receipt}};
                }
            })
        };
        await BaseServer.prototype.connectTransport.call(serverStub);
        return TransportService.httpServer.address().port;
    };

    try {
        // Phase 1: trust {kid-1, kid-2}, issue baseline with kid-1
        let port = await bootLoopback(new Map([['kid-1', key1.publicKey], ['kid-2', key2.publicKey]]));

        const journal = openFamilyPublicationJournal({
            directory                 : journalDir,
            target                    : TARGET,
            issuer                    : ISSUER,
            readPublicationObservation: ({operationId}) => {
                if (obsMode === 'force-not-found') {
                    return buildObservation({operation: {operationId, kind: 'rekey', binding: BINDING_A}, revision, lineage, found: false});
                }
                const entry = receiptsByOp.get(operationId);
                return entry ? entry.obs : buildObservation({operation: {operationId, kind: 'bind', binding: BINDING_B}, revision, lineage, found: false});
            }
        });

        let   activeEndpoint = `http://127.0.0.1:${port}/identity/family-publications`;
        const capturedTokens = [];
        const issuer         = createFamilyPublicationIssuer({
            composedFleet: true,
            target       : TARGET,
            issuer       : ISSUER,
            endpoint     : activeEndpoint,
            journal,
            resolveSigner: () => loadClass9SignerCustody({signerFile, expectedTarget: TARGET, expectedIssuer: ISSUER}),
            authorize    : async () => ({authorized: true}),
            clock        : () => Date.now(),
            fetchImpl    : (_url, init) => {
                capturedTokens.push(init.body);
                return globalThis.fetch(activeEndpoint, init);
            }
        });

        const baseline = logical('baseline');
        journal.prepare({operation: baseline});
        expect((await issuer.issue({operationId: baseline.operationId, expectedLineage: lineage})).state).toBe('accepted');

        // Phase 2: remove kid-1 from trust -> {kid-2} only
        port = await bootLoopback(new Map([['kid-2', key2.publicKey]]));
        activeEndpoint = `http://127.0.0.1:${port}/identity/family-publications`;

        const bindOp       = logical('bind');
        const retainedBind = journal.prepare({operation: bindOp});
        const untrustedRes = await issuer.issue({operationId: bindOp.operationId, expectedLineage: lineage});
        expect(untrustedRes).toMatchObject({
            state            : 'refused',
            code             : 'untrusted-envelope',
            httpStatus       : 401,
            retryableDelivery: true
        });
        expect(journal.read(bindOp.operationId).state).toBe('dispatched');

        // Rotate signer file on disk to kid-2, same stable issuer and target
        writeSignerFile(signerFile, {kid: 'kid-2', privateKeyBase64Url: key2.privateKeyBase64Url});
        const rotatedRes = await issuer.redeliver({operationId: bindOp.operationId, expectedLineage: lineage, reason: 'key-rotated'});
        expect(rotatedRes).toMatchObject({state: 'accepted', operationId: bindOp.operationId, digest: retainedBind.digest});
        expect(rotatedRes.delivery.kid).toBe('kid-2');
        expect(journal.read(bindOp.operationId).state).toBe('accepted');

        const envKid1 = decodeAndVerifyWireToken(capturedTokens[1], {publicKey: key1.publicKey, expectedKid: 'kid-1'});
        const envKid2 = decodeAndVerifyWireToken(capturedTokens[2], {publicKey: key2.publicKey, expectedKid: 'kid-2'});
        expect(stringifyCanonicalJson(envKid1.operation)).toBe(retainedBind.canonicalOperation);
        expect(stringifyCanonicalJson(envKid2.operation)).toBe(retainedBind.canonicalOperation);
        expect(envKid2.operation.operationId).toBe(bindOp.operationId);

        // Phase 3: overlap idempotency: kid-1 already committed, kid-2 redelivery returns 200 idempotent with exact original receipt
        port = await bootLoopback(new Map([['kid-1', key1.publicKey], ['kid-2', key2.publicKey]]));
        activeEndpoint = `http://127.0.0.1:${port}/identity/family-publications`;
        writeSignerFile(signerFile, {kid: 'kid-1', privateKeyBase64Url: key1.privateKeyBase64Url});

        const rekeyOp = logical('rekey');
        journal.prepare({operation: rekeyOp});
        // Simulate kid-1 reaching server & committing while observation temporarily reports not-found (so journal stays dispatched)
        obsMode = 'force-not-found';
        const firstRekeyToken = await (async () => {
            // Issue with kid-1; MC returns 201, journal.reconcile gets not-found -> 'ambiguous' / 'receipt-reconciliation-pending'
            const res = await issuer.issue({operationId: rekeyOp.operationId, expectedLineage: lineage});
            expect(res.state).toBe('ambiguous');
            return capturedTokens.at(-1);
        })();
        const originalReceipt = receiptsByOp.get(rekeyOp.operationId).result;
        expect(decodeAndVerifyWireToken(firstRekeyToken, {publicKey: key1.publicKey, expectedKid: 'kid-1'}).operation).toEqual(rekeyOp);

        // Rotate signer file to kid-2, call redeliver; first reconcile still sees not-found, POST returns 200 idempotent, then observation finds original receipt
        writeSignerFile(signerFile, {kid: 'kid-2', privateKeyBase64Url: key2.privateKeyBase64Url});
        let   reconcileCalls = 0;
        const origFetch      = globalThis.fetch;
        const idempotentRes  = await (async () => {
            // Flip obsMode back to normal right as POST hits the server
            const savedObsMode = obsMode;
            const prevFetch    = globalThis.fetch;
            globalThis.fetch = async (u, i) => {
                obsMode = 'normal';
                return prevFetch(u, i);
            };
            try {
                reconcileCalls++;
                return await issuer.redeliver({operationId: rekeyOp.operationId, expectedLineage: lineage, reason: 'key-rotated'});
            } finally {
                globalThis.fetch = prevFetch;
                void savedObsMode;
            }
        })();
        expect(reconcileCalls).toBe(1);
        expect(idempotentRes.state).toBe('idempotent');
        expect(idempotentRes.delivery.kid).toBe('kid-2');
        expect(idempotentRes.receipt).toEqual(originalReceipt);
        expect(receiptsByOp.size).toBe(3); // baseline, bind, rekey — no new logical act
        void origFetch;
    } finally {
        if (TransportService.httpServer?.listening) {
            await new Promise(resolve => TransportService.httpServer.close(resolve));
        }
        TransportService.app = null;
        TransportService.httpServer = null;
        TransportService.transports = new Map();
        TransportService.mcpServers = new Map();
    }
});

test('AC-3: enforces composed-Fleet-only custody, no generic signing surface, and devFleetServer boot refusal', async () => {
    const key1 = generateCustodyKey('kid-1');
    writeSignerFile(signerFile, {kid: 'kid-1', privateKeyBase64Url: key1.privateKeyBase64Url});

    const journal = openFamilyPublicationJournal({
        directory                 : journalDir,
        target                    : TARGET,
        issuer                    : ISSUER,
        readPublicationObservation: () => ({state: 'unavailable', code: 'unused'})
    });
    const baseOpts = {
        target       : TARGET,
        issuer       : ISSUER,
        endpoint     : 'https://plane.example.test' + PLANE_IDENTITY_PUBLICATION_PATH,
        journal,
        resolveSigner: () => loadClass9SignerCustody({signerFile, expectedTarget: TARGET, expectedIssuer: ISSUER}),
        authorize    : async () => ({authorized: true})
    };

    expect(() => createFamilyPublicationIssuer(baseOpts)).toThrow('composed-fleet-required');
    expect(() => createFamilyPublicationIssuer({...baseOpts, composedFleet: false})).toThrow('composed-fleet-required');

    const issuer = createFamilyPublicationIssuer({...baseOpts, composedFleet: true});
    expect(Object.keys(issuer)).toEqual(['issue', 'redeliver', 'reconcile', 'getStatus']);
    expect(Object.keys(issuerModule).some(name => /^sign|^export/i.test(name))).toBe(false);

    // Non-composed Fleet guard helper
    expect(() => assertNonComposedFleetHasNoPublicationCustody({
        aiConfig: makePlainFleetTree({dataDir: tmpRoot, agentsRoot: tmpRoot, signerPath: signerFile})
    })).toThrow('composed-fleet-only');
    expect(() => assertNonComposedFleetHasNoPublicationCustody({
        aiConfig: makePlainFleetTree({dataDir: tmpRoot, agentsRoot: tmpRoot, signerPath: ''})
    })).not.toThrow();

    // Real devFleetServer.mjs process exits non-zero with composed-fleet-only and leaks zero key bytes
    const devProc = spawnSync(process.execPath, ['ai/services/fleet/devFleetServer.mjs'], {
        cwd     : REPO_ROOT,
        encoding: 'utf8',
        timeout : 15000,
        env     : {
            ...process.env,
            NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE: signerFile
        }
    });
    expect(devProc.error).toBeUndefined();
    expect(devProc.status).not.toBe(0);
    const combinedOutput = `${devProc.stdout}\n${devProc.stderr}`;
    expect(combinedOutput).toContain('composed-fleet-only');
    assertZeroSecretExposure(combinedOutput, key1.privateKeyBase64Url);
});

test('AC-3: composed startFleetServer boots cleanly with valid custody, logs safe metadata, and wires end-to-end issuance', async () => {
    const key1    = generateCustodyKey('kid-1');
    const lineage = makeLineage({kid: 'kid-1', fingerprint: key1.fingerprint});
    writeSignerFile(signerFile, {kid: 'kid-1', privateKeyBase64Url: key1.privateKeyBase64Url});

    const fleetDataDir = path.join(tmpRoot, 'fleet-data');
    const agentsRoot   = path.join(tmpRoot, 'agents');
    fs.mkdirSync(fleetDataDir, {recursive: true});
    fs.mkdirSync(agentsRoot, {recursive: true});

    const priorManagedRoot = FleetManager.managedRoot;
    const priorBridgeDs    = FleetControlBridge.deploymentStateSource;
    const logs             = [];
    const testLogger       = {
        info : msg => logs.push(String(msg)),
        warn : msg => logs.push(String(msg)),
        error: msg => logs.push(String(msg))
    };

    // Unprovisioned composed Fleet boot
    let unprovisionedServer;
    try {
        unprovisionedServer = await startFleetServer({
            host            : '127.0.0.1',
            port            : 0,
            aiConfig        : makePlainFleetTree({dataDir: fleetDataDir, agentsRoot, signerPath: ''}),
            planeGuard      : () => ({planeId: TARGET.planeId, dataRoot: TARGET.dataRoot}),
            logger          : testLogger,
            authService     : {setupPreCors() {}, async setup() {}},
            transportService: {computeAllowedHosts: () => ['127.0.0.1'], installCors() {}}
        });
        expect(unprovisionedServer.familyPublicationStatus).toEqual({provisioned: false});
        expect(unprovisionedServer.createFamilyPublicationIssuer).toBeNull();
    } finally {
        if (unprovisionedServer) {
            await new Promise((resolve, reject) => unprovisionedServer.close(err => err ? reject(err) : resolve()));
        }
    }

    // Minimal MC HTTP endpoint on loopback (simulating /mc/identity/family-publications behind ingress)
    const baseline    = logical('baseline');
    const baselineObs = buildObservation({operation: baseline, revision: 1, lineage});
    const mcServer    = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === PLANE_IDENTITY_PUBLICATION_PATH) {
            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                const token = Buffer.concat(chunks).toString('utf8');
                const env   = decodeAndVerifyWireToken(token, {publicKey: key1.publicKey, expectedKid: 'kid-1'});
                expect(env.operation).toEqual(baseline);
                res.writeHead(201, {'content-type': 'application/json'});
                res.end(JSON.stringify({state: 'accepted', receipt: baselineObs.publicationObservation.receipt.result}));
            });
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise(resolve => mcServer.listen(0, '127.0.0.1', resolve));
    const mcBase = `http://127.0.0.1:${mcServer.address().port}`;

    let composedServer;
    try {
        logs.length = 0;
        composedServer = await startFleetServer({
            host            : '127.0.0.1',
            port            : 0,
            aiConfig        : makePlainFleetTree({dataDir: fleetDataDir, agentsRoot, signerPath: signerFile, planeBase: mcBase}),
            planeGuard      : () => ({planeId: TARGET.planeId, dataRoot: TARGET.dataRoot}),
            logger          : testLogger,
            authService     : {setupPreCors() {}, async setup() {}},
            transportService: {computeAllowedHosts: () => ['127.0.0.1'], installCors() {}}
        });

        expect(composedServer.familyPublicationStatus).toEqual({
            provisioned: true,
            target     : TARGET,
            issuer     : ISSUER,
            kid        : 'kid-1',
            fingerprint: key1.fingerprint
        });
        expect(Object.isFrozen(composedServer.familyPublicationStatus)).toBe(true);

        const joinedLogs = logs.join('\n');
        expect(joinedLogs).toContain(`issuer=${ISSUER}`);
        expect(joinedLogs).toContain('kid=kid-1');
        expect(joinedLogs).toContain(`fingerprint=${key1.fingerprint}`);
        assertZeroSecretExposure(joinedLogs, key1.privateKeyBase64Url);
        assertZeroSecretExposure(composedServer.familyPublicationStatus, key1.privateKeyBase64Url);

        const journal = openFamilyPublicationJournal({
            directory                 : journalDir,
            target                    : TARGET,
            issuer                    : ISSUER,
            readPublicationObservation: () => baselineObs
        });
        journal.prepare({operation: baseline});

        const serverIssuer = composedServer.createFamilyPublicationIssuer({
            journal,
            authorize: async () => ({authorized: true})
        });
        expect(Object.keys(serverIssuer)).toEqual(['issue', 'redeliver', 'reconcile', 'getStatus']);

        const status = await serverIssuer.getStatus();
        expect(status).toEqual({
            composedFleet: true,
            endpoint     : mcBase + PLANE_IDENTITY_PUBLICATION_PATH,
            issuer       : ISSUER,
            target       : TARGET,
            signer       : {
                provisioned: true,
                issuer     : ISSUER,
                kid        : 'kid-1',
                fingerprint: key1.fingerprint
            }
        });
        assertZeroSecretExposure(status, key1.privateKeyBase64Url);

        const issued = await serverIssuer.issue({operationId: baseline.operationId, expectedLineage: lineage});
        expect(issued).toMatchObject({
            state      : 'accepted',
            operationId: baseline.operationId,
            receipt    : baselineObs.publicationObservation.receipt.result
        });
        assertZeroSecretExposure(issued, key1.privateKeyBase64Url);
    } finally {
        if (composedServer) {
            await new Promise((resolve, reject) => composedServer.close(err => err ? reject(err) : resolve()));
        }
        await new Promise(resolve => mcServer.close(resolve));
        FleetManager.managedRoot = priorManagedRoot;
        FleetControlBridge.deploymentStateSource = priorBridgeDs;
    }
});

test('AC-3: refuses credential reuse, Bridge aliasing, bad file permissions, and symlinks on both direct custody and startFleetServer, with zero secret exposure', async () => {
    const fleetDataDir = path.join(tmpRoot, 'fleet-data');
    const agentsRoot   = path.join(tmpRoot, 'agents');
    fs.mkdirSync(fleetDataDir, {recursive: true});
    fs.mkdirSync(agentsRoot, {recursive: true});

    const priorManagedRoot = FleetManager.managedRoot;
    const priorBridgeDs    = FleetControlBridge.deploymentStateSource;

    const key1              = generateCustodyKey('kid-1');
    const bridgeKey         = generateCustodyKey('bridge');
    const bridgePem         = bridgeKey.privateKey.export({format: 'pem', type: 'pkcs8'});
    const bootstrapSecret   = 'bootstrap-admission-secret-value-123456';
    const launchGrantSecret = 'grant-id-1.launch-secret-value-abcdef';

    const admissionTokenFile = path.join(tmpRoot, 'secrets', 'admission-token');
    const bridgeSigningFile  = path.join(fleetDataDir, 'signing.key');
    const launchGrantFile    = path.join(fleetDataDir, 'launch-admission', 'grant-1.json');
    fs.mkdirSync(path.dirname(admissionTokenFile), {recursive: true});
    fs.mkdirSync(path.dirname(launchGrantFile), {recursive: true});
    fs.writeFileSync(admissionTokenFile, bootstrapSecret + '\n', {mode: 0o600});
    fs.writeFileSync(bridgeSigningFile, bridgePem, {mode: 0o600});
    fs.writeFileSync(launchGrantFile, launchGrantSecret + '\n', {mode: 0o600});

    const expectDirectAndBootRefusal = async (cfg, expectedCode, leakedCandidates = []) => {
        let directErr;
        try {
            resolveComposedFleetPublicationCustody({aiConfig: cfg, expectedTarget: TARGET});
        } catch (err) {
            directErr = err;
        }
        expect(directErr, `expected direct custody refusal ${expectedCode}`).toBeDefined();
        expect(directErr.code).toBe(expectedCode);
        for (const s of leakedCandidates) assertZeroSecretExposure(directErr.message, s);

        let bootErr;
        let server;
        try {
            server = await startFleetServer({
                host            : '127.0.0.1',
                port            : 0,
                aiConfig        : cfg,
                planeGuard      : () => ({planeId: TARGET.planeId, dataRoot: TARGET.dataRoot}),
                logger          : QUIET,
                authService     : {setupPreCors() {}, async setup() {}},
                transportService: {computeAllowedHosts: () => ['127.0.0.1'], installCors() {}}
            });
        } catch (err) {
            bootErr = err;
        } finally {
            if (server) await new Promise(resolve => server.close(resolve));
        }
        expect(bootErr, `expected startFleetServer refusal ${expectedCode}`).toBeDefined();
        expect(bootErr.code).toBe(expectedCode);
        for (const s of leakedCandidates) assertZeroSecretExposure(bootErr.message, s);
    };

    try {
        // 1. Bootstrap token path + raw bootstrap token content
        await expectDirectAndBootRefusal(
            makePlainFleetTree({dataDir: fleetDataDir, agentsRoot, signerPath: admissionTokenFile, admissionTokenFile}),
            'signer-credential-reuse',
            [bootstrapSecret]
        );
        const copiedBootstrapFile = path.join(tmpRoot, 'custody', 'copied-bootstrap.txt');
        fs.mkdirSync(path.dirname(copiedBootstrapFile), {recursive: true});
        fs.writeFileSync(copiedBootstrapFile, bootstrapSecret + '\n', {mode: 0o600});
        await expectDirectAndBootRefusal(
            makePlainFleetTree({dataDir: fleetDataDir, agentsRoot, signerPath: copiedBootstrapFile, admissionTokenFile}),
            'signer-credential-reuse',
            [bootstrapSecret]
        );

        // 2. Bridge signing.key path -> signer-credential-reuse
        await expectDirectAndBootRefusal(
            makePlainFleetTree({dataDir: fleetDataDir, agentsRoot, signerPath: bridgeSigningFile}),
            'signer-credential-reuse',
            [bridgeKey.privateKeyBase64Url]
        );

        // 3. Copied Bridge PEM at another path -> signer-aliases-bridge-key (both dataDir/signing.key & fleet.signingKey env)
        const copiedBridgePemFile = path.join(tmpRoot, 'custody', 'copied-bridge.pem');
        fs.writeFileSync(copiedBridgePemFile, bridgePem, {mode: 0o600});
        await expectDirectAndBootRefusal(
            makePlainFleetTree({dataDir: fleetDataDir, agentsRoot, signerPath: copiedBridgePemFile}),
            'signer-aliases-bridge-key',
            [bridgeKey.privateKeyBase64Url]
        );

        // 4. Bridge Ed25519 key re-encoded into valid canonical class-9 JSON -> signer-aliases-bridge-key
        const reencodedBridgeFile = path.join(tmpRoot, 'custody', 'reencoded-bridge.json');
        writeSignerFile(reencodedBridgeFile, {kid: 'kid-bridge', privateKeyBase64Url: bridgeKey.privateKeyBase64Url});
        await expectDirectAndBootRefusal(
            makePlainFleetTree({dataDir: fleetDataDir, agentsRoot, signerPath: reencodedBridgeFile}),
            'signer-aliases-bridge-key',
            [bridgeKey.privateKeyBase64Url]
        );
        await expectDirectAndBootRefusal(
            makePlainFleetTree({dataDir: path.join(tmpRoot, 'empty-fleet-data'), agentsRoot, signerPath: reencodedBridgeFile, signingKey: bridgePem}),
            'signer-aliases-bridge-key',
            [bridgeKey.privateKeyBase64Url]
        );

        // 5. Launch admission file under <dataDir>/launch-admission/ -> signer-credential-reuse
        await expectDirectAndBootRefusal(
            makePlainFleetTree({dataDir: fleetDataDir, agentsRoot, signerPath: launchGrantFile}),
            'signer-credential-reuse',
            [launchGrantSecret]
        );
        // Launch grant string <id>.<secret> outside forbidden path -> signer-invalid (or signer-credential-reuse if in forbiddenSecrets)
        const copiedLaunchGrantFile = path.join(tmpRoot, 'custody', 'copied-grant.txt');
        fs.writeFileSync(copiedLaunchGrantFile, launchGrantSecret + '\n', {mode: 0o600});
        await expectDirectAndBootRefusal(
            makePlainFleetTree({dataDir: fleetDataDir, agentsRoot, signerPath: copiedLaunchGrantFile}),
            'signer-invalid',
            [launchGrantSecret]
        );
        expect(() => loadClass9SignerCustody({
            signerFile      : copiedLaunchGrantFile,
            expectedTarget  : TARGET,
            forbiddenSecrets: [launchGrantSecret]
        })).toThrow('signer-credential-reuse');

        // 6. Bad permissions (0644, 0640) and symlink (O_NOFOLLOW) -> signer-custody-unproved
        const permFile = path.join(tmpRoot, 'custody', 'bad-perms.json');
        writeSignerFile(permFile, {kid: 'kid-1', privateKeyBase64Url: key1.privateKeyBase64Url}, 0o644);
        await expectDirectAndBootRefusal(
            makePlainFleetTree({dataDir: fleetDataDir, agentsRoot, signerPath: permFile}),
            'signer-custody-unproved',
            [key1.privateKeyBase64Url]
        );
        fs.chmodSync(permFile, 0o640);
        await expectDirectAndBootRefusal(
            makePlainFleetTree({dataDir: fleetDataDir, agentsRoot, signerPath: permFile}),
            'signer-custody-unproved',
            [key1.privateKeyBase64Url]
        );

        writeSignerFile(signerFile, {kid: 'kid-1', privateKeyBase64Url: key1.privateKeyBase64Url}, 0o600);
        const linkFile = path.join(tmpRoot, 'custody', 'symlink-signer.json');
        fs.symlinkSync(signerFile, linkFile);
        await expectDirectAndBootRefusal(
            makePlainFleetTree({dataDir: fleetDataDir, agentsRoot, signerPath: linkFile}),
            'signer-custody-unproved',
            [key1.privateKeyBase64Url]
        );

        // 7. Direct custody handle secret-exposure sweep
        const handle = loadClass9SignerCustody({signerFile, expectedTarget: TARGET, expectedIssuer: ISSUER});
        assertZeroSecretExposure(handle, key1.privateKeyBase64Url);
        expect(Object.isFrozen(handle)).toBe(true);
    } finally {
        FleetManager.managedRoot = priorManagedRoot;
        FleetControlBridge.deploymentStateSource = priorBridgeDs;
    }
});
