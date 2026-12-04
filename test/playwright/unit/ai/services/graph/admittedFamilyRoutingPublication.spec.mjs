import {setup} from '../../../../setup.mjs';

const appName = 'AdmittedFamilyRoutingPublicationTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}              from '@playwright/test';
import Database                    from 'better-sqlite3';
import {generateKeyPairSync, sign} from 'node:crypto';
import {spawnSync}                 from 'node:child_process';
import {readFileSync}              from 'node:fs';
import fs                          from 'fs-extra';
import os                          from 'node:os';
import path                        from 'node:path';
import Neo                         from 'neo.mjs/src/Neo.mjs';
import * as core                   from 'neo.mjs/src/core/_export.mjs';
import                             'neo.mjs/src/manager/Instance.mjs';
import RequestContextService                  from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import {compileFoundingFamilySeed}            from '../../../../../../ai/graph/identityFoundingSeed.mjs';
import {createAdmittedIdentityFamilyResolver} from '../../../../../../ai/services/graph/admittedFamilyResolution.mjs';
import {
    createIdentityPublicationClient,
    validateIdentitySubjectBindings
} from '../../../../../../ai/services/shared/identityPublicationClient.mjs';
import {stringifyCanonicalJson} from '../../../../../../ai/services/shared/canonicalJson.mjs';
import {
    familyLineageHead,
    familyMembershipKey
} from '../../../../../../ai/services/shared/identityPublicationKeys.mjs';
import {admitIdentityPublication, readIdentityPublicationSnapshot} from '../../../../../../ai/services/memory-core/helpers/identityPublicationAdmission.mjs';
import {installIdentityFoundingSource}                             from '../../../../../../ai/services/memory-core/helpers/identityFoundingStorage.mjs';
import {consumeIdentityPublicationBoot}                            from '../../../../../../ai/services/memory-core/helpers/identityPublicationLineage.mjs';
import {
    bindAdministratively,
    bindAtFirstAdmission,
    renameBoundIdentities
} from '../../../../../../ai/services/memory-core/helpers/subjectBinding.mjs';
import {
    acquireRevalidationFamilyContext,
    resolveIdentitiesForFamily,
    resolveIdentityForFamily,
    revalidationSweep
} from '../../../../../../ai/scripts/lifecycle/revalidationSweep.mjs';
import {
    PUBLICATION_STATES,
    PUBLISH_CHANNELS,
    PUBLISH_FORMATS,
    REFUSAL_CODES,
    SWITCH_STATES,
    computePublishRevisionDigest,
    createAdmittedPublishFamilyResolver,
    createPublishExecutor
} from '../../../../../../ai/services/fleet/publishExecutor.mjs';
import {wireOperatorComposeWriter} from '../../../../../../ai/services/fleet/wireOperatorComposeWriter.mjs';

const API     = 'https://api.github.com';
const OLD_API = 'https://old-forge.example/api/v3';
const TARGET  = {planeId: 'admitted-routing-fixture', dataRoot: '/fixture/admitted-routing'};

const subject = (id, base = API, provider = 'github') => ({
    authProvider   : provider,
    providerBaseUrl: base,
    providerUserId : String(id)
});

/**
 * @summary Builds a coherent detached `{state: 'available', snapshot, subjectBindings}` observation
 * with explicit `subjects` histories and explicit `bindings` (`subjectBindings`).
 */
function buildObservation({
    founders = [],
    subjects = [],
    bindings = [],
    baselineSince = 10
} = {}) {
    const founding = compileFoundingFamilySeed({
        identities: founders.map(([identityKey, family]) => ({
            id        : identityKey,
            type      : 'AgentIdentity',
            properties: {accountType: 'agent', modelFamily: family}
        })),
        subjects: founders.map(([identityKey, , id, base = API]) => ({
            identityKey,
            subject: subject(id, base)
        }))
    });

    const inputs = [...subjects];
    for (const entry of founding.entries) {
        const key = stringifyCanonicalJson(entry.subject);
        if (!inputs.some(row => stringifyCanonicalJson(subject(row.id, row.base, row.provider)) === key)) {
            inputs.push({
                id          : entry.subject.providerUserId,
                base        : entry.subject.providerBaseUrl,
                provider    : entry.subject.authProvider,
                foundingOnly: true
            });
        }
    }

    let   revision      = 1;
    const builtSubjects = inputs.map(row => {
        const stable     = subject(row.id, row.base, row.provider);
        const rawMembers = row.foundingOnly
            ? []
            : (row.memberships ?? [{
                seatId     : row.seatId ?? `seat-${row.id}`,
                incarnation: row.incarnation ?? `inc-${row.id}`,
                since      : row.since ?? baselineSince,
                until      : row.until ?? null,
                families   : row.families ?? [],
                corrections: row.corrections ?? []
            }]);

        const builtMemberships  = [];
        const builtBindings     = [];
        const builtDeclarations = [];
        const builtCorrections  = [];

        for (const member of rawMembers) {
            const binding = {
                subject    : {...stable, providerUsername: member.username ?? `login-${row.id}`},
                seatId     : member.seatId,
                incarnation: member.incarnation
            };
            const bindingId = familyMembershipKey({planeId: TARGET.planeId, ...binding});
            builtBindings.push({
                bindingId,
                binding,
                currentSeatId: member.currentSeatId ?? member.seatId
            });
            builtMemberships.push({
                bindingId,
                since: member.since ?? baselineSince,
                until: member.until ?? null
            });

            const memberDecls = (member.families ?? []).map(([since, family], index) => {
                const admissionId = `admission-${row.id}-${member.incarnation}-${index}`;
                return {
                    admissionId,
                    bindingId,
                    operatorPrincipal: 'operator',
                    since,
                    revision         : ++revision,
                    family,
                    model            : null
                };
            });
            builtDeclarations.push(...memberDecls);

            for (const [index, family] of (member.corrections ?? [])) {
                builtCorrections.push({
                    admissionId      : `correction-${row.id}-${member.incarnation}-${builtCorrections.length}`,
                    targetAdmissionId: memberDecls[index].admissionId,
                    operatorPrincipal: 'operator',
                    revision         : ++revision,
                    family,
                    model            : null
                });
            }
        }

        return {
            subject           : stable,
            membershipRevision: row.foundingOnly ? 0 : builtBindings.length,
            admissionRevision : builtDeclarations.length + builtCorrections.length,
            bindings          : builtBindings,
            source            : {
                baselineSince,
                revision    : 0,
                memberships : builtMemberships,
                declarations: builtDeclarations,
                corrections : builtCorrections
            }
        };
    });

    for (const entry of builtSubjects) {
        entry.source.revision = revision;
    }

    const subjectBindings = bindings.map(([identityId, id, base = API, formerBaseUrls = [], provider = 'github']) => ({
        identityId,
        subject: subject(id, base, provider),
        formerBaseUrls
    }));

    return {
        state   : 'available',
        subjectBindings,
        snapshot: {
            version           : 1,
            target            : {...TARGET},
            revision,
            baselineSince,
            founding,
            foundingRevision  : 1,
            foundingProvenance: {
                sourceRevision: 'reviewed-fixture',
                installedAt   : 1,
                issuer        : 'fixture-fleet',
                lineageHead   : 'identity-family-lineage-head-' + 'a'.repeat(64)
            },
            counts: {
                subjects        : builtSubjects.length,
                admittedSubjects: builtSubjects.filter(row => row.membershipRevision > 0).length,
                memberships     : builtSubjects.reduce((n, row) => n + row.bindings.length, 0),
                declarations    : builtSubjects.reduce((n, row) => n + row.source.declarations.length, 0),
                corrections     : builtSubjects.reduce((n, row) => n + row.source.corrections.length, 0)
            },
            subjects: builtSubjects
        }
    };
}

/**
 * @summary Opens an isolated physical SQLite database with the full IdentityPublication + SubjectBinding schema.
 */
function openPhysicalPublicationDb() {
    const db = new Database(':memory:');
    db.exec(`PRAGMA foreign_keys = ON;
        CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
        CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT NOT NULL REFERENCES Nodes(id) ON DELETE CASCADE,
            target TEXT NOT NULL REFERENCES Nodes(id) ON DELETE CASCADE, type TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE GraphLog (log_id INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL, entity_type TEXT NOT NULL);
        CREATE TRIGGER node_insert AFTER INSERT ON Nodes BEGIN INSERT INTO GraphLog(entity_id, entity_type) VALUES (NEW.id, 'nodes'); END;
        CREATE TRIGGER node_update AFTER UPDATE ON Nodes BEGIN INSERT INTO GraphLog(entity_id, entity_type) VALUES (NEW.id, 'nodes'); END;`);

    const key     = generateKeyPairSync('ed25519');
    const reserve = {
        version    : 1,
        target     : TARGET,
        issuer     : 'fixture-fleet',
        reservation: {attemptId: 'attempt-1', kid: 'key-a', originRunId: '123e4567-e89b-42d3-a456-426614174000'},
        trust      : null
    };
    const bootText = stringifyCanonicalJson({
        ...reserve,
        trust: [{kid: 'key-a', publicKey: key.publicKey.export({type: 'spki', format: 'der'}).toString('base64url')}]
    });

    expect(consumeIdentityPublicationBoot(db, stringifyCanonicalJson(reserve), TARGET).state).toBe('reserved');
    expect(consumeIdentityPublicationBoot(db, bootText, TARGET).state).toBe('bound');

    const signOp = (operation, issuedAt = 100) => {
        const payload = Buffer.from(stringifyCanonicalJson({
            version  : 1,
            purpose  : 'identity-family-publication',
            audience : TARGET.planeId,
            issuer   : 'fixture-fleet',
            kid      : 'key-a',
            issuedAt,
            expiresAt: issuedAt + 300000,
            operation
        }));
        return payload.toString('base64url') + '.' + sign(
            null,
            Buffer.concat([Buffer.from('neo.identity-family-publication.v1\0'), payload]),
            key.privateKey
        ).toString('base64url');
    };

    const admit = (operation, at = 100) => admitIdentityPublication(db, signOp(operation, at), {
        bootText,
        target: TARGET,
        clock : () => at
    });

    return {db, bootText, admit};
}

function buildValidPublishPayload(overrides = {}) {
    return {
        schemaVersion: 1,
        channel      : PUBLISH_CHANNELS.x,
        account      : '@neomjs',
        text         : 'Neo.mjs v14 ships admitted-family routing and publication attestation.',
        media        : [],
        hypothesis   : 'Concrete architectural releases with cross-family review drive durable adoption.',
        format       : PUBLISH_FORMATS.post,
        inReplyTo    : null,
        attestation  : null,
        ...overrides
    };
}

test.describe('Admitted Family Routing & Publication (#1513)', () => {
    test.describe('AC-1 / AC-6: createAdmittedIdentityFamilyResolver pure contract', () => {
        test('resolves founding-only, admitted confirm, forward change, correction, and pair distinctness', () => {
            const source = buildObservation({
                founders: [['@founder-gpt', 'gpt', '100']],
                subjects: [
                    {id: '101', families: [[10, 'gpt'], [25, 'claude']]},
                    {id: '102', families: [[10, 'gpt']], corrections: [[0, 'gemini']]}
                ],
                bindings: [
                    ['@founder-gpt', '100'],
                    ['@changer',     '101'],
                    ['@corrected',   '102']
                ]
            });

            const resolverEarly = createAdmittedIdentityFamilyResolver({source, observedAt: 20});
            expect(resolverEarly.sourceState).toBe('available');
            expect(resolverEarly.classifyIdentity('@founder-gpt')).toMatchObject({classified: true, family: 'gpt', state: 'classified'});
            expect(resolverEarly.classifyIdentity('@changer', 20)).toMatchObject({classified: true, family: 'gpt'});
            expect(resolverEarly.classifyIdentity('@corrected', 20)).toMatchObject({classified: true, family: 'gemini'});

            const resolverLate = createAdmittedIdentityFamilyResolver({source, observedAt: 40});
            expect(resolverLate.classifyIdentity('@changer', 30)).toMatchObject({classified: true, family: 'claude'});
            expect(resolverLate.classifyPair('@changer', '@corrected').distinct).toBe(true);
            expect(resolverLate.classifyPair('@founder-gpt', '@changer', 20).distinct).toBe(false);
        });

        test('supports formerBaseUrls continuity: old-only, old-retired+new-active, and conflicting cross-endpoint refusal', () => {
            const source = buildObservation({
                subjects: [
                    // 201 moved endpoint before any new-endpoint admission; history lives only under OLD_API
                    {id: '201', base: OLD_API, families: [[10, 'gpt']]},
                    // 202 retired OLD_API at 20 and bound NEW_API at 20 with claude
                    {id: '202', base: OLD_API, until: 20, families: [[10, 'gpt']]},
                    {id: '202', base: API, since: 20, families: [[20, 'claude']]},
                    // 203 remains active on both OLD_API (gpt) and NEW_API (claude) simultaneously
                    {id: '203', base: OLD_API, families: [[10, 'gpt']]},
                    {id: '203', base: API, since: 20, families: [[20, 'claude']]}
                ],
                bindings: [
                    ['@moved-old-only',  '201', API, [OLD_API]],
                    ['@moved-handoff',   '202', API, [OLD_API]],
                    ['@moved-conflict',  '203', API, [OLD_API]]
                ]
            });

            const resolver = createAdmittedIdentityFamilyResolver({source, observedAt: 40});
            expect(resolver.classifyIdentity('@moved-old-only', 30)).toMatchObject({classified: true, family: 'gpt'});
            expect(resolver.classifyIdentity('@moved-handoff', 15)).toMatchObject({classified: true, family: 'gpt'});
            expect(resolver.classifyIdentity('@moved-handoff', 25)).toMatchObject({classified: true, family: 'claude'});
            expect(resolver.classifyIdentity('@moved-conflict', 25)).toMatchObject({
                classified: false,
                state     : 'ambiguous-seats',
                code      : 'family-ambiguous-seats'
            });
        });

        test('handles rename, login reuse non-inheritance, non-authority of currentSeatId/founding identityKey, and failure states', () => {
            const source = buildObservation({
                founders: [['@old', 'gpt', '301']],
                subjects: [
                    // S1 (301) renamed from @old -> @new
                    {id: '301', families: [[10, 'gpt'], [25, 'claude']]},
                    // S2 (302) registered reclaimed @old with NO admitted family (or its own distinct one)
                    {id: '302', memberships: [{seatId: '@old', incarnation: 'inc-302', since: 20, until: null, families: []}]},
                    // 303 unconfirmed
                    {id: '303', memberships: [{seatId: 'seat-303', incarnation: 'inc-303', since: 10, until: null, families: []}]},
                    // 304 ambiguous concurrent seats
                    {id: '304', memberships: [
                        {seatId: 'seat-304a', incarnation: 'inc-304a', since: 10, until: null, families: [[10, 'gpt']]},
                        {seatId: 'seat-304b', incarnation: 'inc-304b', since: 10, until: null, families: [[10, 'claude']]}
                    ]},
                    // 305 retired (empty-membership at t=30)
                    {id: '305', until: 20, families: [[10, 'gemini']]}
                ],
                bindings: [
                    ['@new',         '301'],
                    ['@old',         '302'],
                    ['@unconfirmed', '303'],
                    ['@ambiguous',   '304'],
                    ['@retired',     '305']
                ]
            });
            // Poison currentSeatId on 301 to '@spoofed-seat' to prove currentSeatId confers no binding
            source.snapshot.subjects[0].bindings[0].currentSeatId = '@spoofed-seat';

            const resolver = createAdmittedIdentityFamilyResolver({source, observedAt: 40});
            expect(resolver.classifyIdentity('@new', 30)).toMatchObject({classified: true, family: 'claude'});
            // Reused @old MUST NOT inherit S1's founding 'gpt' or admitted 'claude'; it resolves S2 -> unconfirmed-seat
            expect(resolver.classifyIdentity('@old', 30)).toMatchObject({
                classified: false,
                state     : 'unconfirmed-seat',
                code      : 'family-unconfirmed-seat'
            });
            expect(resolver.classifyIdentity('@spoofed-seat', 30)).toMatchObject({
                classified: false,
                state     : 'subject-unbound',
                code      : 'family-subject-unbound'
            });
            expect(resolver.classifyIdentity('@unconfirmed', 30)).toMatchObject({classified: false, state: 'unconfirmed-seat', code: 'family-unconfirmed-seat'});
            expect(resolver.classifyIdentity('@ambiguous', 30)).toMatchObject({classified: false, state: 'ambiguous-seats', code: 'family-ambiguous-seats'});
            expect(resolver.classifyIdentity('@retired', 30)).toMatchObject({classified: false, state: 'empty-membership', code: 'family-empty-membership'});
            expect(resolver.classifyIdentity('@301', 30)).toMatchObject({classified: false, state: 'subject-unbound', code: 'family-subject-unbound'});
        });

        test('fails closed on missing/malformed subjectBindings and unavailable source', () => {
            const valid = buildObservation({
                subjects: [{id: '401', families: [[10, 'gpt']]}],
                bindings: [['@a', '401']]
            });

            const noBindings = {state: 'available', snapshot: valid.snapshot};
            expect(createAdmittedIdentityFamilyResolver({source: noBindings, observedAt: 40}).classifyIdentity('@a'))
                .toMatchObject({sourceState: 'unavailable', classified: false, code: 'subject-binding-unavailable'});

            const dupIdentity = structuredClone(valid);
            dupIdentity.subjectBindings.push({...dupIdentity.subjectBindings[0], subject: subject('402')});
            expect(createAdmittedIdentityFamilyResolver({source: dupIdentity, observedAt: 40}).classifyIdentity('@a'))
                .toMatchObject({sourceState: 'unavailable', classified: false, code: 'family-subject-bindings-invalid'});

            const dupSubject = structuredClone(valid);
            dupSubject.subjectBindings.push({...dupSubject.subjectBindings[0], identityId: '@b'});
            expect(createAdmittedIdentityFamilyResolver({source: dupSubject, observedAt: 40}).classifyIdentity('@a'))
                .toMatchObject({sourceState: 'unavailable', classified: false, code: 'family-subject-bindings-invalid'});

            const badFormer = structuredClone(valid);
            badFormer.subjectBindings[0].formerBaseUrls = [API];
            expect(createAdmittedIdentityFamilyResolver({source: badFormer, observedAt: 40}).classifyIdentity('@a'))
                .toMatchObject({sourceState: 'unavailable', classified: false, code: 'family-subject-bindings-invalid'});

            const unavailable = createAdmittedIdentityFamilyResolver({
                source    : {state: 'unavailable', code: 'publication-restore-fenced'},
                observedAt: 40
            });
            expect(unavailable.classifyPair('@a', '@b')).toMatchObject({
                sourceState: 'unavailable',
                code       : 'publication-restore-fenced',
                distinct   : false
            });
        });
    });

    test.describe('AC-2 / AC-3: Physical SQLite SubjectBinding + readIdentityPublicationSnapshot + IdentityPublicationClient#readRoutingSnapshot', () => {
        test('reads coherent subjectBindings across bind, rename, login reuse, formerBaseUrls move, and fails closed on corrupt SubjectBinding', async () => {
            const {db, bootText, admit} = openPhysicalPublicationDb();
            try {
                const s1Old = subject('1001', OLD_API);
                const s1New = subject('1001', API);
                const s2    = subject('1002', API);
                const s3    = subject('1003', API);

                const seed = compileFoundingFamilySeed({
                    identities: [{id: '@old-login', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'gpt'}}],
                    subjects  : [{identityKey: '@old-login', subject: s1Old}]
                });
                expect(installIdentityFoundingSource(db, {bootText, target: TARGET, seed, sourceRevision: 'rev-seed-1', clock: () => 95}).state)
                    .toBe('installed');

                const b1Old = {seatId: 'seat-1', incarnation: 'inc-1', subject: {...s1Old, providerUsername: 'old-login'}};
                const b1New = {seatId: 'seat-1', incarnation: 'inc-1-new', subject: {...s1New, providerUsername: 'new-login'}};
                const b2    = {seatId: 'seat-2', incarnation: 'inc-2', subject: {...s2, providerUsername: 'reclaimed'}};
                const b3    = {seatId: 'seat-3', incarnation: 'inc-3', subject: {...s3, providerUsername: 'third'}};

                expect(admit({kind: 'baseline', operationId: 'base-1', effectiveAt: 90, expectedPlaneRevision: 0, bindings: [b1Old, b2, b3]}, 100).state)
                    .toBe('accepted');
                expect(admit({kind: 'confirm', operationId: 'conf-1', binding: b1Old, effectiveAt: 105, expectedMembershipRevision: 1, expectedAdmissionRevision: 0, operatorPrincipal: 'op', family: 'claude', model: null, unattestedReason: 'fixture', newFamily: true}, 110).state)
                    .toBe('accepted');
                expect(admit({kind: 'retire', operationId: 'ret-1', binding: b1Old, effectiveAt: 115, expectedMembershipRevision: 1, expectedAdmissionRevision: 1, removal: {operationId: 'rm-1', completedAt: 115, outcome: 'removed'}}, 120).state)
                    .toBe('accepted');
                expect(admit({kind: 'bind', operationId: 'bind-1-new', binding: b1New, effectiveAt: 125, expectedMembershipRevision: 0, expectedAdmissionRevision: 0}, 130).state)
                    .toBe('accepted');
                expect(admit({kind: 'confirm', operationId: 'conf-1-new', binding: b1New, effectiveAt: 135, expectedMembershipRevision: 1, expectedAdmissionRevision: 0, operatorPrincipal: 'op', family: 'gemini', model: null, unattestedReason: 'fixture', newFamily: true}, 140).state)
                    .toBe('accepted');
                expect(admit({kind: 'confirm', operationId: 'conf-2', binding: b2, effectiveAt: 145, expectedMembershipRevision: 1, expectedAdmissionRevision: 0, operatorPrincipal: 'op', family: 'claude', model: null, unattestedReason: 'fixture', newFamily: false}, 150).state)
                    .toBe('accepted');

                db.transaction(() => {
                    bindAdministratively(db, {subject: s1Old, identityId: '@old-login', foundingRevision: 'rev-seed-1', at: 100});
                    bindAdministratively(db, {subject: s1New, identityId: '@old-login', foundingRevision: 'rev-seed-1', at: 130});
                    renameBoundIdentities(db, id => (id === '@old-login' ? '@new-login' : id));
                    bindAtFirstAdmission(db, {subject: s2, identityId: '@old-login', at: 150});
                    bindAtFirstAdmission(db, {subject: s3, identityId: '@unconfirmed-3', at: 150});
                })();

                const physical = readIdentityPublicationSnapshot(db, {bootText, target: TARGET});
                expect(physical.state).toBe('available');
                expect(physical.subjectBindings).toEqual(expect.arrayContaining([
                    {identityId: '@new-login', subject: s1New, formerBaseUrls: [OLD_API]},
                    {identityId: '@old-login', subject: s2,    formerBaseUrls: []},
                    {identityId: '@unconfirmed-3', subject: s3, formerBaseUrls: []}
                ]));

                const resolver = createAdmittedIdentityFamilyResolver({source: physical, observedAt: 200});
                expect(resolver.classifyIdentity('@new-login', 115)).toMatchObject({classified: true, family: 'claude'});
                expect(resolver.classifyIdentity('@new-login', 145)).toMatchObject({classified: true, family: 'gemini'});
                expect(resolver.classifyIdentity('@old-login', 155)).toMatchObject({classified: true, family: 'claude'});
                expect(resolver.classifyIdentity('@unconfirmed-3', 155)).toMatchObject({classified: false, state: 'unconfirmed-seat'});

                // Client readRoutingSnapshot validates + returns {state, snapshot, subjectBindings}
                const client = createIdentityPublicationClient({
                    baseUrl         : 'https://plane.example/mc/mcp',
                    credential      : 'fixture-token',
                    expectedIdentity: '@viewer',
                    expectedTarget  : TARGET,
                    createSession   : () => ({
                        client: {
                            async connect() {},
                            async close() {},
                            async callTool({name}) {
                                if (name === 'list_permissions') return {structuredContent: {identity: '@viewer'}};
                                if (name === 'healthcheck') return {structuredContent: {plane: {id: TARGET.planeId, dataRoot: TARGET.dataRoot}}};
                                return {structuredContent: {state: 'available', snapshot: physical.snapshot, subjectBindings: physical.subjectBindings}};
                            }
                        },
                        transport: {async terminateSession() {}}
                    })
                });
                try {
                    const routing = await client.readRoutingSnapshot();
                    expect(routing.state).toBe('available');
                    expect(routing.subjectBindings).toEqual(physical.subjectBindings);
                    expect(Object.isFrozen(routing.subjectBindings[0])).toBe(true);
                } finally {
                    await client.close();
                    client.destroy();
                }

                // Client fails closed when subjectBindings missing or malformed, or stale 404 reconnect proves wrong target
                for (const [payload, expectedCode] of [
                    [{state: 'available', snapshot: physical.snapshot}, 'subject-binding-unavailable'],
                    [{state: 'available', snapshot: physical.snapshot, subjectBindings: [{identityId: '@a', subject: s1New, formerBaseUrls: [API]}]}, 'family-subject-bindings-invalid']
                ]) {
                    const badClient = createIdentityPublicationClient({
                        baseUrl         : 'https://plane.example/mc/mcp',
                        credential      : 'fixture-token',
                        expectedIdentity: '@viewer',
                        expectedTarget  : TARGET,
                        createSession   : () => ({
                            client: {
                                async connect() {},
                                async close() {},
                                async callTool({name}) {
                                    if (name === 'list_permissions') return {structuredContent: {identity: '@viewer'}};
                                    if (name === 'healthcheck') return {structuredContent: {plane: {id: TARGET.planeId, dataRoot: TARGET.dataRoot}}};
                                    return {structuredContent: payload};
                                }
                            },
                            transport: {async terminateSession() {}}
                        })
                    });
                    try {
                        expect(await badClient.readRoutingSnapshot()).toEqual({state: 'unavailable', code: expectedCode});
                    } finally {
                        await badClient.close();
                        badClient.destroy();
                    }
                }

                expect(validateIdentitySubjectBindings(physical.subjectBindings).valid).toBe(true);

                // Stale 404 reconnect re-proves identity and target root before repeating readRoutingSnapshot
                for (const reconnectOptions of [
                    {identities: ['@viewer', '@imposter'], targets: [TARGET, TARGET]},
                    {identities: ['@viewer', '@viewer'],   targets: [TARGET, {...TARGET, dataRoot: '/wrong-root'}]}
                ]) {
                    let   ordinal         = 0;
                    const reconnectClient = createIdentityPublicationClient({
                        baseUrl         : 'https://plane.example/mc/mcp',
                        credential      : 'fixture-token',
                        expectedIdentity: '@viewer',
                        expectedTarget  : TARGET,
                        createSession   : () => {
                            const sessionIdx = ordinal++;
                            return {
                                client: {
                                    async connect() {},
                                    async close() {},
                                    async callTool({name}) {
                                        const id    = reconnectOptions.identities[Math.min(sessionIdx, 1)];
                                        const plane = reconnectOptions.targets[Math.min(sessionIdx, 1)];
                                        if (name === 'list_permissions') return {structuredContent: {identity: id}};
                                        if (name === 'healthcheck')      return {structuredContent: {plane: {id: plane.planeId, dataRoot: plane.dataRoot}}};
                                        throw Object.assign(new Error('Session invalid'), {code: 404});
                                    }
                                },
                                transport: {async terminateSession() {}}
                            };
                        }
                    });
                    try {
                        const res = await reconnectClient.readRoutingSnapshot();
                        expect(res.state).toBe('unavailable');
                        expect(ordinal).toBe(2);
                    } finally {
                        await reconnectClient.close();
                        reconnectClient.destroy();
                    }
                }

                // Corrupt SubjectBinding scopes failure to the routing projection only:
                // (1) qualified snapshot and selected receipt stay available to non-routing readers,
                // (2) IdentityPublicationClient#readSnapshot and #readPublicationObservation succeed,
                // (3) IdentityPublicationClient#readRoutingSnapshot and in-process routing resolvers fail closed.
                db.prepare('UPDATE SubjectBinding SET formerBaseUrls = ? WHERE identityId = ?').run('not-json', '@new-login');

                const corruptPhysical = readIdentityPublicationSnapshot(db, {bootText, target: TARGET, operationId: 'base-1'});
                expect(corruptPhysical.state).toBe('available');
                expect(Object.hasOwn(corruptPhysical, 'subjectBindings')).toBe(false);
                expect(corruptPhysical.snapshot.revision).toBe(physical.snapshot.revision);
                expect(corruptPhysical.publicationObservation.receipt).toMatchObject({
                    state      : 'found',
                    operationId: 'base-1'
                });

                const corruptResolver = createAdmittedIdentityFamilyResolver({source: corruptPhysical, observedAt: 200});
                expect(corruptResolver.classifyIdentity('@new-login', 145)).toMatchObject({
                    classified : false,
                    sourceState: 'unavailable',
                    state      : 'unavailable',
                    code       : 'subject-binding-unavailable',
                    family     : null
                });

                const scopedClient = createIdentityPublicationClient({
                    baseUrl         : 'https://plane.example/mc/mcp',
                    credential      : 'fixture-token',
                    expectedIdentity: '@viewer',
                    expectedTarget  : TARGET,
                    createSession   : () => ({
                        client: {
                            async connect() {},
                            async close() {},
                            async callTool({name, arguments: args}) {
                                if (name === 'list_permissions') return {structuredContent: {identity: '@viewer'}};
                                if (name === 'healthcheck')      return {structuredContent: {plane: {id: TARGET.planeId, dataRoot: TARGET.dataRoot}}};
                                return {
                                    structuredContent: readIdentityPublicationSnapshot(db, {
                                        bootText,
                                        target: TARGET,
                                        ...(args?.operationId === undefined ? {} : {operationId: args.operationId})
                                    })
                                };
                            }
                        },
                        transport: {async terminateSession() {}}
                    })
                });
                try {
                    const historyRead = await scopedClient.readSnapshot();
                    expect(historyRead.state).toBe('available');
                    expect(historyRead.snapshot.revision).toBe(physical.snapshot.revision);

                    const receiptRead = await scopedClient.readPublicationObservation({
                        operationId    : 'base-1',
                        expectedLineage: physical.publicationObservation.lineage
                    });
                    expect(receiptRead.state).toBe('available');
                    expect(receiptRead.publicationObservation.receipt).toMatchObject({
                        state      : 'found',
                        operationId: 'base-1'
                    });

                    const routingRead = await scopedClient.readRoutingSnapshot();
                    expect(routingRead).toEqual({state: 'unavailable', code: 'subject-binding-unavailable'});
                } finally {
                    await scopedClient.close();
                    scopedClient.destroy();
                }
            } finally {
                db.close();
            }
        });
    });

    test.describe('AC-3 / AC-4 / AC-5: Real MailboxService, WakeSubscriptionService, FleetControlBridge & revalidationSweep', () => {
        test.describe.configure({mode: 'serial'});

        let MailboxService, WakeSubscriptionService, GraphService, PermissionService, LifecycleService,
            FleetControlBridge, mailboxAiConfig, messageWalDir, originalAutoSave;

        test.beforeAll(async () => {
            mailboxAiConfig         = (await import('../../../../../../ai/mcp/server/memory-core/config.template.mjs')).default;
            messageWalDir           = mailboxAiConfig.messageWal.dir;
            GraphService            = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
            MailboxService          = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).default;
            WakeSubscriptionService = (await import('../../../../../../ai/services/memory-core/WakeSubscriptionService.mjs')).default;
            PermissionService       = (await import('../../../../../../ai/services/memory-core/PermissionService.mjs')).default;
            LifecycleService        = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
            FleetControlBridge      = (await import('../../../../../../ai/services/fleet/FleetControlBridge.mjs')).default;

            if (!LifecycleService._initPromise) {
                await LifecycleService.initAsync();
            } else {
                await LifecycleService.ready();
            }
            originalAutoSave         = GraphService.db.autoSave;
            GraphService.db.autoSave = true;
        });

        test.afterAll(async () => {
            const {cleanupChromaManager} = await import('../memory-core/util.mjs');
            await cleanupChromaManager();
            GraphService.db.autoSave = originalAutoSave;
            fs.removeSync(messageWalDir);
        });

        test.beforeEach(async () => {
            MailboxService.familySourceReader           = null;
            WakeSubscriptionService.familySourceReader  = null;
            FleetControlBridge.publishFamilySource      = null;
            FleetControlBridge.publishExecutor          = null;
            FleetControlBridge.composeWriter            = null;
            FleetControlBridge.registry                 = null;
            WakeSubscriptionService.subscriptionCache.clear();
            WakeSubscriptionService.liveCursor = 0;

            if (GraphService.db) {
                GraphService.db.nodes.clear();
                GraphService.db.edges.clear();
                GraphService.db.vicinityLoadedNodes.clear();
                if (GraphService.db.storage?.db) {
                    await GraphService.db.storage.clear();
                    GraphService.db.storage.db.exec('DELETE FROM GraphLog');
                }
            }
            fs.removeSync(messageWalDir);

            GraphService.upsertNode({id: '@tobiu', type: 'AgentIdentity', name: 'Tobi', properties: {accountType: 'human'}});
            GraphService.upsertNode({id: 'AGENT:*', type: 'BroadcastSentinel', name: 'Broadcast', properties: {accountType: 'sentinel'}});
        });

        test.afterEach(() => {
            MailboxService.familySourceReader           = null;
            WakeSubscriptionService.familySourceReader  = null;
            FleetControlBridge.publishFamilySource      = null;
            FleetControlBridge.publishExecutor          = null;
            FleetControlBridge.composeWriter            = null;
            FleetControlBridge.registry                 = null;
            WakeSubscriptionService.subscriptionCache.clear();
        });

        function seedAgents(entries) {
            for (const {id, accountType = 'agent', participationStatus = 'active', modelFamily = 'spoof', family = 'spoof', since = null} of entries) {
                GraphService.upsertNode({
                    id,
                    type      : 'AgentIdentity',
                    name      : id,
                    properties: {accountType, participationStatus, modelFamily, family, since, displayName: id}
                });
            }
        }

        test('MailboxService: alias routing, initial requestPublish attestation + attestPublishRevision, single observation, and fail-closed refusals', async () => {
            seedAgents([
                {id: '@sender',      modelFamily: 'spoof'},
                {id: '@new-name',    modelFamily: 'spoof'},
                {id: '@old-reused',  modelFamily: 'spoof'},
                {id: '@corrected',   modelFamily: 'spoof'},
                {id: '@unconfirmed', modelFamily: 'claude'},
                {id: '@ambiguous',   modelFamily: 'claude'},
                {id: '@retired',     modelFamily: 'claude'},
                {id: '@unbound',     modelFamily: 'claude'}
            ]);

            for (const targetId of ['@new-name', '@corrected']) {
                await RequestContextService.run({agentIdentityNodeId: targetId}, () =>
                    PermissionService.grantPermission({to: '@sender', scope: 'CAN_REPLY_TO'})
                );
            }

            let   sourceCalls = 0;
            const obs         = buildObservation({
                founders: [['@old-reused', 'claude', '1001']],
                subjects: [
                    // 1001 renamed to @new-name and switched gpt -> claude
                    {id: '1001', families: [[10, 'gpt'], [25, 'claude']]},
                    // 1002 reclaimed @old-reused with NO admitted family
                    {id: '1002', memberships: [{seatId: 'seat-1002', incarnation: 'inc-1002', since: 20, until: null, families: []}]},
                    // 1003 corrected from claude -> gemini
                    {id: '1003', families: [[10, 'claude']], corrections: [[0, 'gemini']]},
                    {id: '1004', families: [[10, 'gpt']]},
                    {id: '1005', memberships: [{seatId: 'seat-1005', incarnation: 'inc-1005', since: 10, until: null, families: []}]},
                    {id: '1006', memberships: [
                        {seatId: 'seat-1006a', incarnation: 'inc-1006a', since: 10, until: null, families: [[10, 'gpt']]},
                        {seatId: 'seat-1006b', incarnation: 'inc-1006b', since: 10, until: null, families: [[10, 'claude']]}
                    ]},
                    {id: '1007', until: 20, families: [[10, 'gemini']]}
                ],
                bindings: [
                    ['@new-name',    '1001'],
                    ['@old-reused',  '1002'],
                    ['@corrected',   '1003'],
                    ['@sender',      '1004'],
                    ['@unconfirmed', '1005'],
                    ['@ambiguous',   '1006'],
                    ['@retired',     '1007']
                ]
            });
            const origNow = MailboxService._now;
            MailboxService._now = () => 1000;
            MailboxService.familySourceReader = () => {
                sourceCalls++;
                return obs;
            };

            try {
                // 1. Alias resolution routes strictly via admitted family + SubjectBinding (1 source call)
                const routed = await RequestContextService.run({agentIdentityNodeId: '@sender'}, () =>
                    MailboxService.addMessage({to: 'AGENT:claude/opus', subject: 'alias check', body: 'hi'})
                );
                expect(routed.status).toBe('sent');
                expect(sourceCalls).toBe(1);
                expect(GraphService.db.nodes.get(routed.messageId).properties.to).toBe('@new-name');

                // Flat modelFamily on @unbound never matches
                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@sender'}, () =>
                        MailboxService.addMessage({to: 'AGENT:gemini/pro', subject: 'corrected', body: 'ok'})
                    )
                ).resolves.toMatchObject({status: 'sent'});

                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@sender'}, () =>
                        MailboxService.addMessage({to: 'AGENT:spoof/model', subject: 'spoof', body: 'no'})
                    )
                ).rejects.toThrow(/Unrecognized 'to' format/);

                // 2. Initial requestPublish admission with inline attestation: 1 coherent observation
                const payload         = buildValidPublishPayload();
                const digest          = computePublishRevisionDigest(payload);
                const reviewByNewName = await RequestContextService.run({agentIdentityNodeId: '@new-name'}, () =>
                    MailboxService.addMessage({to: '@tobiu', subject: `APPROVED ${digest}`, body: `Verified ${digest}`})
                );

                sourceCalls = 0;
                const inlineAdmitted = await RequestContextService.run({agentIdentityNodeId: '@sender'}, () =>
                    MailboxService.addMessage({
                        to            : '@tobiu',
                        subject       : '[requestPublish] inline attestation',
                        body          : payload.text,
                        taggedConcepts: ['requestPublish'],
                        requestPublish: {
                            ...payload,
                            attestation: {reviewerMessageId: reviewByNewName.messageId, revisionDigest: digest}
                        }
                    })
                );
                expect(sourceCalls).toBe(1);
                expect(inlineAdmitted.revision.attestation).toMatchObject({
                    reviewerFrom  : '@new-name',
                    reviewerFamily: 'claude',
                    revisionDigest: digest
                });

                // 3. attestPublishRevision: corrected family (gemini vs gpt) succeeds with 1 observation
                const unattested = await RequestContextService.run({agentIdentityNodeId: '@sender'}, () =>
                    MailboxService.addMessage({
                        to            : '@tobiu',
                        subject       : '[requestPublish] post-hoc attestation',
                        body          : payload.text,
                        taggedConcepts: ['requestPublish'],
                        requestPublish: payload
                    })
                );
                const reviewByCorrected = await RequestContextService.run({agentIdentityNodeId: '@corrected'}, () =>
                    MailboxService.addMessage({to: '@tobiu', subject: `APPROVED ${digest}`, body: `Verified ${digest}`})
                );
                sourceCalls = 0;
                const attested = await RequestContextService.run({agentIdentityNodeId: '@sender'}, () =>
                    MailboxService.attestPublishRevision({
                        taskId           : unattested.messageId,
                        reviewerMessageId: reviewByCorrected.messageId,
                        revisionDigest   : digest
                    })
                );
                expect(sourceCalls).toBe(1);
                expect(attested.attestation).toMatchObject({reviewerFrom: '@corrected', reviewerFamily: 'gemini'});

                // 4. Refusals for reused login, unconfirmed, ambiguous, retired (empty), unbound, and unavailable source
                for (const badReviewer of ['@old-reused', '@unconfirmed', '@ambiguous', '@retired', '@unbound']) {
                    const badMsg = await RequestContextService.run({agentIdentityNodeId: badReviewer}, () =>
                        MailboxService.addMessage({to: '@tobiu', subject: `APPROVED ${digest}`, body: `Verified ${digest}`})
                    );
                    await expect(
                        RequestContextService.run({agentIdentityNodeId: '@sender'}, () =>
                            MailboxService.attestPublishRevision({
                                taskId           : unattested.messageId,
                                reviewerMessageId: badMsg.messageId,
                                revisionDigest   : digest
                            })
                        )
                    ).rejects.toMatchObject({code: 'refused: attestation'});
                }

                // Same-family refusal when both author and reviewer are gpt
                const sameFamReview = await RequestContextService.run({agentIdentityNodeId: '@sender'}, () =>
                    MailboxService.addMessage({to: '@tobiu', subject: `APPROVED ${digest}`, body: `Verified ${digest}`})
                );
                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@sender'}, () =>
                        MailboxService.attestPublishRevision({
                            taskId           : unattested.messageId,
                            reviewerMessageId: sameFamReview.messageId,
                            revisionDigest   : digest
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: same-family'});

                // Unavailable source refuses attestation AND alias resolution with named code
                MailboxService.familySourceReader = () => ({state: 'unavailable', code: 'publication-restore-fenced'});
                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@sender'}, () =>
                        MailboxService.addMessage({to: 'AGENT:claude/opus', subject: 'fail', body: 'closed'})
                    )
                ).rejects.toMatchObject({code: 'publication-restore-fenced'});
                await expect(
                    RequestContextService.run({agentIdentityNodeId: '@sender'}, () =>
                        MailboxService.attestPublishRevision({
                            taskId           : unattested.messageId,
                            reviewerMessageId: reviewByNewName.messageId,
                            revisionDigest   : digest
                        })
                    )
                ).rejects.toMatchObject({code: 'refused: attestation'});
            } finally {
                MailboxService._now = origNow;
            }
        });

        test('WakeSubscriptionService#whoIsOnline: admitted family filter, rename/login-reuse/correction/controls, participationStatus & activity, and fail-closed on unavailable source', async () => {
            const T0 = '2026-06-19T12:00:00.000Z';
            seedAgents([
                {id: '@renamed-gemini', participationStatus: 'active',           family: 'spoof'},
                {id: '@benched-gemini', participationStatus: 'operator_benched', family: 'spoof'},
                {id: '@old-reused',     participationStatus: 'active',           family: 'gemini'},
                {id: '@corrected-gpt',  participationStatus: 'active',           family: 'gemini'},
                {id: '@unconfirmed',    participationStatus: 'active',           family: 'gemini'},
                {id: '@ambiguous',      participationStatus: 'active',           family: 'gemini'},
                {id: '@retired',        participationStatus: 'active',           family: 'gemini'},
                {id: '@unbound',        participationStatus: 'active',           family: 'gemini'}
            ]);
            // Fresh activity on @renamed-gemini and @benched-gemini
            for (const owner of ['@renamed-gemini', '@benched-gemini']) {
                GraphService.upsertNode({
                    id        : `AGENT_MEMORY:${owner}:${T0}`,
                    type      : 'AGENT_MEMORY',
                    name      : 'Mem',
                    properties: {agentIdentity: owner, timestamp: T0, sessionId: 'sess-1'}
                });
            }

            // Unprovisioned source: unfiltered projects family: null; family-filtered throws named code
            const unprovisionedAll = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            expect(unprovisionedAll.agents.find(a => a.identity === '@renamed-gemini')?.family).toBeNull();
            await expect(
                WakeSubscriptionService.whoIsOnline({family: 'gemini', verbose: true, now: new Date(T0)})
            ).rejects.toMatchObject({code: 'publication-not-provisioned'});

            const obs = buildObservation({
                founders: [['@old-reused', 'gemini', '2001']],
                subjects: [
                    {id: '2001', families: [[10, 'gpt'], [25, 'gemini']]},
                    {id: '2002', families: [[10, 'gemini']]},
                    {id: '2003', memberships: [{seatId: 'seat-2003', incarnation: 'inc-2003', since: 20, until: null, families: []}]},
                    {id: '2004', families: [[10, 'gemini']], corrections: [[0, 'gpt']]},
                    {id: '2005', memberships: [{seatId: 'seat-2005', incarnation: 'inc-2005', since: 10, until: null, families: []}]},
                    {id: '2006', memberships: [
                        {seatId: 'seat-2006a', incarnation: 'inc-2006a', since: 10, until: null, families: [[10, 'gemini']]},
                        {seatId: 'seat-2006b', incarnation: 'inc-2006b', since: 10, until: null, families: [[10, 'claude']]}
                    ]},
                    {id: '2007', until: 20, families: [[10, 'gemini']]}
                ],
                bindings: [
                    ['@renamed-gemini', '2001'],
                    ['@benched-gemini', '2002'],
                    ['@old-reused',     '2003'],
                    ['@corrected-gpt',  '2004'],
                    ['@unconfirmed',    '2005'],
                    ['@ambiguous',      '2006'],
                    ['@retired',        '2007']
                ]
            });

            WakeSubscriptionService.familySourceReader = () => obs;

            const geminiOnly = await WakeSubscriptionService.whoIsOnline({family: 'gemini', verbose: true, now: new Date(T0)});
            expect(geminiOnly.agents.map(a => a.identity).sort()).toEqual(['@benched-gemini', '@renamed-gemini']);
            const activeRow  = geminiOnly.agents.find(a => a.identity === '@renamed-gemini');
            const benchedRow = geminiOnly.agents.find(a => a.identity === '@benched-gemini');
            expect(activeRow).toMatchObject({family: 'gemini', online: true, participationStatus: 'active'});
            expect(benchedRow).toMatchObject({family: 'gemini', online: false, participationStatus: 'operator_benched'});

            // Unfiltered projects true families or null for unbound/unconfirmed/ambiguous/retired
            const allRows = await WakeSubscriptionService.whoIsOnline({verbose: true, now: new Date(T0)});
            expect(allRows.agents.find(a => a.identity === '@corrected-gpt')?.family).toBe('gpt');
            for (const nullId of ['@old-reused', '@unconfirmed', '@ambiguous', '@retired', '@unbound']) {
                expect(allRows.agents.find(a => a.identity === nullId)?.family, nullId).toBeNull();
            }
        });

        test('FleetControlBridge + publishExecutor: single coherent observation per autoApproveAttested evaluation & failure controls', async () => {
            const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-admitted-1513-'));
            const xCredDir = path.join(tempRoot, 'social-credentials', 'x');
            await fs.mkdir(xCredDir, {recursive: true});
            await fs.writeFile(
                path.join(xCredDir, '_neomjs.json'),
                JSON.stringify({accessToken: 'secret-token-1513', expiresAt: Date.UTC(2026, 11, 1)}),
                {encoding: 'utf8', mode: 0o600}
            );

            try {
                const payload  = buildValidPublishPayload();
                const digest   = computePublishRevisionDigest(payload);
                const reviewId = 'MESSAGE:15130000-0000-4000-8000-000000000001';
                const reqId    = 'MESSAGE:15130000-0000-4000-8000-000000000002';

                const makeStore = (requesterId, reviewerId) => {
                    const messages = new Map([
                        [reviewId, {
                            messageId             : reviewId,
                            from                  : reviewerId,
                            revisionDigest        : digest,
                            attestedRevisionDigest: digest
                        }],
                        [reqId, {
                            messageId  : reqId,
                            from       : requesterId,
                            createdAt  : '2026-10-01T00:00:00.000Z',
                            publication: {
                                state          : PUBLICATION_STATES.queued,
                                textAsRequested: payload.text
                            },
                            currentRevision: {
                                revisionNumber: 1,
                                revisionDigest: digest,
                                createdBy     : requesterId,
                                payload,
                                approval      : null,
                                attestation   : {
                                    reviewerMessageId: reviewId,
                                    revisionDigest   : digest
                                }
                            },
                            revisions: []
                        }]
                    ]);
                    messages.get(reqId).revisions = [messages.get(reqId).currentRevision];
                    return {
                        messages,
                        async getMessage({messageId}) { return messages.get(messageId) ?? null; },
                        async transitionPublishState({taskId, newState, attemptId, providerId, readbackAt, textAsRequested, textAsPublished, refusalReason}) {
                            const rec = messages.get(taskId);
                            rec.publication = {
                                ...rec.publication,
                                state          : newState,
                                attemptId      : attemptId ?? rec.publication.attemptId,
                                providerId     : providerId ?? rec.publication.providerId,
                                readbackAt     : readbackAt ?? rec.publication.readbackAt,
                                textAsRequested: textAsRequested ?? rec.publication.textAsRequested,
                                textAsPublished: textAsPublished ?? rec.publication.textAsPublished,
                                refusalReason  : refusalReason ?? null
                            };
                            return {ok: true, publication: rec.publication};
                        }
                    };
                };

                // 1. Single coherent observation per evaluation even when publishFamilySource mutates between calls
                let   sourceReads = 0;
                const firstObs    = buildObservation({
                    subjects: [
                        {id: '3001', base: OLD_API, families: [[10, 'gpt']]},
                        {id: '3002', families: [[10, 'claude']], corrections: [[0, 'gemini']]}
                    ],
                    bindings: [
                        ['@author-renamed',   '3001', API, [OLD_API]],
                        ['@reviewer-correct', '3002', API]
                    ]
                });
                // Second observation would flip @reviewer-correct to gpt (same as author) if called twice!
                const secondObs = buildObservation({
                    subjects: [
                        {id: '3001', base: OLD_API, families: [[10, 'gpt']]},
                        {id: '3002', families: [[10, 'gpt']]}
                    ],
                    bindings: [
                        ['@author-renamed',   '3001', API, [OLD_API]],
                        ['@reviewer-correct', '3002', API]
                    ]
                });

                FleetControlBridge.publishFamilySource = () => {
                    sourceReads++;
                    return sourceReads === 1 ? firstObs : secondObs;
                };

                FleetControlBridge.registry = {getDataDir: () => tempRoot};
                const switchStore = FleetControlBridge.getPublishSwitchStore();
                await switchStore.setSwitch({
                    peer        : '@author-renamed',
                    channel     : 'x',
                    to          : SWITCH_STATES.autoApproveAttested,
                    expectedFrom: SWITCH_STATES.approveEach,
                    reason      : 'attested release',
                    who         : '@tobiu'
                });

                const store1 = makeStore('@author-renamed', '@reviewer-correct');
                FleetControlBridge.composeWriter = wireOperatorComposeWriter({
                    addMessage            : async () => ({}),
                    getMessage            : arg => store1.getMessage(arg),
                    transitionPublishState: arg => store1.transitionPublishState(arg)
                });

                // Drive FleetControlBridge.getPublishIdentityFamilyResolver() via createPublishExecutor with mock platform
                const bridgeExec = createPublishExecutor({
                    mailbox              : FleetControlBridge.composeWriter,
                    custodyDir           : tempRoot,
                    switchStore          : {'@author-renamed:x': SWITCH_STATES.autoApproveAttested},
                    resolveIdentityFamily: FleetControlBridge.getPublishIdentityFamilyResolver(),
                    now                  : () => Date.UTC(2026, 9, 25, 2, 0, 0),
                    platform             : {
                        async publishPost(call) {
                            return {providerId: 'x-1513', readback: {providerId: 'x-1513', text: call.text}};
                        }
                    }
                });
                FleetControlBridge.publishExecutor = bridgeExec;

                const okRes = await FleetControlBridge.publish(reqId, digest);
                expect(okRes).toMatchObject({ok: true, state: PUBLICATION_STATES.published, providerId: 'x-1513'});
                expect(sourceReads).toBe(1);

                // Verify FleetControlBridge.getPublishExecutor() uses FleetControlBridge.publishFamilySource + real MailboxService end-to-end
                FleetControlBridge.publishExecutor = null;
                seedAgents([
                    {id: '@author-renamed',   modelFamily: 'spoof'},
                    {id: '@reviewer-correct', modelFamily: 'spoof'}
                ]);
                MailboxService.familySourceReader    = () => firstObs;
                FleetControlBridge.publishFamilySource = () => firstObs;

                const realCreated = await RequestContextService.run({agentIdentityNodeId: '@author-renamed'}, () =>
                    MailboxService.addMessage({
                        to            : '@tobiu',
                        subject       : '[requestPublish] bridge + mailbox integration',
                        body          : payload.text,
                        taggedConcepts: ['requestPublish'],
                        requestPublish: payload
                    })
                );
                const realReview = await RequestContextService.run({agentIdentityNodeId: '@reviewer-correct'}, () =>
                    MailboxService.addMessage({
                        to     : '@tobiu',
                        subject: `APPROVED ${digest}`,
                        body   : `Verified ${digest}`
                    })
                );
                await RequestContextService.run({agentIdentityNodeId: '@author-renamed'}, () =>
                    MailboxService.attestPublishRevision({
                        taskId           : realCreated.messageId,
                        reviewerMessageId: realReview.messageId,
                        revisionDigest   : digest
                    })
                );

                FleetControlBridge.composeWriter = wireOperatorComposeWriter({
                    addMessage            : args => RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () => MailboxService.addMessage(args)),
                    getMessage            : args => RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () => MailboxService.getMessage(args)),
                    transitionPublishState: args => RequestContextService.run({agentIdentityNodeId: '@tobiu'}, () => MailboxService.transitionPublishState(args))
                });
                const autoDerivedExecutor = FleetControlBridge.getPublishExecutor();
                expect(autoDerivedExecutor).toBeTruthy();
                const realBridgePublishRes = await autoDerivedExecutor.publish(realCreated.messageId, digest, {
                    now     : () => Date.UTC(2026, 9, 25, 2, 0, 0),
                    platform: {
                        async publishPost(call) {
                            return {providerId: 'x-real-bridge-1513', readback: {providerId: 'x-real-bridge-1513', text: call.text}};
                        }
                    }
                });
                expect(realBridgePublishRes).toMatchObject({
                    ok        : true,
                    state     : PUBLICATION_STATES.published,
                    providerId: 'x-real-bridge-1513'
                });

                // 2. Unwired, unavailable, unbound, unconfirmed, ambiguous, empty, same-family, and login-reuse refuse with refused: attestation
                const failureObs = buildObservation({
                    founders: [['@reused', 'claude', '4001']],
                    subjects: [
                        {id: '4001', families: [[10, 'gpt']]},
                        {id: '4002', memberships: [{seatId: 's-4002', incarnation: 'i-4002', since: 20, until: null, families: []}]},
                        {id: '4003', memberships: [{seatId: 's-4003', incarnation: 'i-4003', since: 10, until: null, families: []}]},
                        {id: '4004', memberships: [
                            {seatId: 's-4004a', incarnation: 'i-4004a', since: 10, until: null, families: [[10, 'gpt']]},
                            {seatId: 's-4004b', incarnation: 'i-4004b', since: 10, until: null, families: [[10, 'claude']]}
                        ]},
                        {id: '4005', until: 20, families: [[10, 'claude']]},
                        {id: '4006', families: [[10, 'gpt']]}
                    ],
                    bindings: [
                        ['@author',      '4001'],
                        ['@reused',      '4002'],
                        ['@unconfirmed', '4003'],
                        ['@ambiguous',   '4004'],
                        ['@retired',     '4005'],
                        ['@same-fam',    '4006']
                    ]
                });

                const cases = [
                    {label: 'unwired',     familySource: null, reviewer: '@same-fam'},
                    {label: 'unavailable', familySource: () => ({state: 'unavailable', code: 'publication-not-provisioned'}), reviewer: '@same-fam'},
                    {label: 'unbound',     familySource: () => failureObs, reviewer: '@unbound'},
                    {label: 'unconfirmed', familySource: () => failureObs, reviewer: '@unconfirmed'},
                    {label: 'ambiguous',   familySource: () => failureObs, reviewer: '@ambiguous'},
                    {label: 'empty',       familySource: () => failureObs, reviewer: '@retired'},
                    {label: 'same-family', familySource: () => failureObs, reviewer: '@same-fam'},
                    {label: 'login-reuse', familySource: () => failureObs, reviewer: '@reused'}
                ];

                for (const {label, familySource, reviewer} of cases) {
                    FleetControlBridge.publishFamilySource = familySource;
                    const failStore = makeStore('@author', reviewer);
                    const exec      = createPublishExecutor({
                        mailbox              : failStore,
                        custodyDir           : tempRoot,
                        switchStore          : {'@author:x': SWITCH_STATES.autoApproveAttested},
                        resolveIdentityFamily: FleetControlBridge.getPublishIdentityFamilyResolver(),
                        now                  : () => Date.UTC(2026, 9, 25, 2, 0, 0),
                        platform             : {async publishPost() { throw new Error(`should not publish for ${label}`); }}
                    });
                    const res = await exec.publish(reqId, digest);
                    expect(res, label).toMatchObject({
                        ok     : false,
                        state  : PUBLICATION_STATES.refused,
                        refused: REFUSAL_CODES.attestation
                    });
                }
            } finally {
                await fs.rm(tempRoot, {recursive: true, force: true});
            }
        });

        test('devFleetServer host-mode composition: physical SQLite IdentityPublicationService.getIdentityPublicationSnapshot() + MailboxService + FleetControlBridge', () => {
            const rootUrl = new URL('../../../../../../', import.meta.url).href;
            const script  = `
                import assert from 'node:assert/strict';
                import {registerHooks} from 'node:module';
                import {generateKeyPairSync, sign} from 'node:crypto';
                import Database from 'better-sqlite3';
                const url = path => new URL(path, ${JSON.stringify(rootUrl)}).href;
                await import('neo.mjs/src/Neo.mjs');
                await import('neo.mjs/src/core/_export.mjs');
                const {stringifyCanonicalJson} = await import(url('ai/services/shared/canonicalJson.mjs'));
                const {compileFoundingFamilySeed} = await import(url('ai/graph/identityFoundingSeed.mjs'));
                const {consumeIdentityPublicationBoot, readIdentityPublicationLineage} = await import(url('ai/services/memory-core/helpers/identityPublicationLineage.mjs'));
                const {admitIdentityPublication, readIdentityPublicationSnapshot} = await import(url('ai/services/memory-core/helpers/identityPublicationAdmission.mjs'));
                const {installIdentityFoundingSource} = await import(url('ai/services/memory-core/helpers/identityFoundingStorage.mjs'));
                const {bindAtFirstAdmission} = await import(url('ai/services/memory-core/helpers/subjectBinding.mjs'));

                const db = new Database(':memory:');
                db.exec('CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL); CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, target TEXT, type TEXT, data TEXT NOT NULL);');
                const target = {planeId: 'host-composition', dataRoot: '/fixture/host-composition'};
                const key = generateKeyPairSync('ed25519');
                const reserve = {version: 1, target, issuer: 'fixture-fleet', reservation: {attemptId: 'att-1', kid: 'kid-1', originRunId: '123e4567-e89b-42d3-a456-426614174000'}, trust: null};
                const reserveText = stringifyCanonicalJson(reserve);
                const boundText   = stringifyCanonicalJson({...reserve, trust: [{kid: 'kid-1', publicKey: key.publicKey.export({type: 'spki', format: 'der'}).toString('base64url')}]});
                const sAuthor = {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '501'};
                const sRev    = {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '502'};
                const seed = compileFoundingFamilySeed({
                    identities: [{id: '@author-host', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'gemini'}}],
                    subjects  : [{identityKey: '@author-host', subject: sAuthor}]
                });

                globalThis.compCfg = {
                    identityPublicationBoot    : reserveText,
                    identityPublicationFounding: null,
                    plane                      : {id: target.planeId, dataRoot: target.dataRoot}
                };
                globalThis.compGraph = {
                    async ready() {},
                    consumeIdentityPublicationBoot: (t, tgt) => consumeIdentityPublicationBoot(db, t, tgt),
                    installIdentityFoundingSource : opts => installIdentityFoundingSource(db, opts),
                    admitIdentityPublication      : (tok, opts) => admitIdentityPublication(db, tok, opts),
                    readIdentityPublicationSnapshot: opts => readIdentityPublicationSnapshot(db, opts),
                    readIdentityPublicationLineage : (t, tgt) => readIdentityPublicationLineage(db, t, tgt)
                };

                const serviceUrl = url('ai/services/memory-core/IdentityPublicationService.mjs');
                const cfgTarget  = '../../mcp/server/memory-core/' + 'config.mjs';
                const hooks = registerHooks({resolve(specifier, context, nextResolve) {
                    if (context.parentURL === serviceUrl && specifier === cfgTarget) {
                        return {url: 'data:text/javascript,export default globalThis.compCfg', shortCircuit: true};
                    }
                    if (context.parentURL === serviceUrl && specifier === './GraphService.mjs') {
                        return {url: 'data:text/javascript,export default globalThis.compGraph', shortCircuit: true};
                    }
                    return nextResolve(specifier, context);
                }});

                try {
                    const IdentityPublicationService = (await import(serviceUrl)).default;
                    await IdentityPublicationService.ready();
                    IdentityPublicationService.configureBoot();
                    assert.equal((await IdentityPublicationService.start()).state, 'reserved');

                    globalThis.compCfg.identityPublicationBoot     = boundText;
                    globalThis.compCfg.identityPublicationFounding = stringifyCanonicalJson({seed, sourceRevision: 'host-rev-1'});
                    IdentityPublicationService.configureBoot();
                    assert.equal((await IdentityPublicationService.start()).state, 'bound');

                    const now = Date.now();
                    const signOp = op => {
                        const payload = Buffer.from(stringifyCanonicalJson({version: 1, purpose: 'identity-family-publication', audience: target.planeId, issuer: 'fixture-fleet', kid: 'kid-1', issuedAt: now, expiresAt: now + 300000, operation: op}));
                        return payload.toString('base64url') + '.' + sign(null, Buffer.concat([Buffer.from('neo.identity-family-publication.v1\\0'), payload]), key.privateKey).toString('base64url');
                    };
                    const bAuth = {seatId: 's-auth', incarnation: 'i-auth', subject: {...sAuthor, providerUsername: 'author-host'}};
                    const bRev  = {seatId: 's-rev',  incarnation: 'i-rev',  subject: {...sRev,    providerUsername: 'rev-host'}};
                    const rBase = IdentityPublicationService.publish(signOp({kind: 'baseline', operationId: 'base', effectiveAt: now - 10, expectedPlaneRevision: 0, bindings: [bAuth, bRev]}));
                    assert.equal(rBase.statusCode, 201, JSON.stringify(rBase.body));
                    const rC1 = IdentityPublicationService.publish(signOp({kind: 'confirm', operationId: 'c1', binding: bAuth, effectiveAt: now - 5, expectedMembershipRevision: 1, expectedAdmissionRevision: 0, operatorPrincipal: 'op', family: 'gemini', model: null, unattestedReason: 'fixture', newFamily: false}));
                    assert.equal(rC1.statusCode, 201, JSON.stringify(rC1.body));
                    const rC2 = IdentityPublicationService.publish(signOp({kind: 'confirm', operationId: 'c2', binding: bRev,  effectiveAt: now - 5, expectedMembershipRevision: 1, expectedAdmissionRevision: 0, operatorPrincipal: 'op', family: 'claude', model: null, unattestedReason: 'fixture', newFamily: true}));
                    assert.equal(rC2.statusCode, 201, JSON.stringify(rC2.body));

                    db.transaction(() => {
                        bindAtFirstAdmission(db, {subject: sAuthor, identityId: '@author-host', at: now});
                        bindAtFirstAdmission(db, {subject: sRev,    identityId: '@rev-host',    at: now});
                    })();

                    const {default: FleetControlBridge} = await import(url('ai/services/fleet/FleetControlBridge.mjs'));
                    const {createPublishExecutor, computePublishRevisionDigest, SWITCH_STATES, PUBLICATION_STATES} = await import(url('ai/services/fleet/publishExecutor.mjs'));
                    FleetControlBridge.publishFamilySource = () => IdentityPublicationService.getIdentityPublicationSnapshot();

                    const publishAt = Date.now();
                    const payload = {schemaVersion: 1, channel: 'x', account: '@neomjs', text: 'Host SQLite composition test', media: [], hypothesis: 'Host mode works end to end.', format: 'post', inReplyTo: null};
                    const digest  = computePublishRevisionDigest(payload);
                    const fakeMailbox = {
                        async getMessage({messageId}) {
                            if (messageId === 'MESSAGE:rev-1') return {messageId, from: '@rev-host', revisionDigest: digest, attestedRevisionDigest: digest};
                            return {
                                messageId      : 'MESSAGE:req-1',
                                from           : '@author-host',
                                createdAt      : new Date(publishAt).toISOString(),
                                publication    : {state: 'queued', textAsRequested: payload.text},
                                currentRevision: {revisionNumber: 1, revisionDigest: digest, payload, approval: null, attestation: {reviewerMessageId: 'MESSAGE:rev-1', revisionDigest: digest}},
                                revisions      : []
                            };
                        },
                        async transitionPublishState({newState, providerId}) {
                            return {ok: true, publication: {state: newState, providerId}};
                        }
                    };
                    const exec = createPublishExecutor({
                        mailbox              : fakeMailbox,
                        credentials          : {'x:@neomjs': 'secret-tok'},
                        switchStore          : {'@author-host:x': SWITCH_STATES.autoApproveAttested},
                        resolveIdentityFamily: FleetControlBridge.getPublishIdentityFamilyResolver(),
                        now                  : () => publishAt,
                        platform             : {async publishPost(call) { return {providerId: 'host-pub-1', readback: {providerId: 'host-pub-1', text: call.text}}; }}
                    });
                    const res = await exec.publish('MESSAGE:req-1', digest);
                    assert.equal(res.ok, true, JSON.stringify(res));
                    assert.equal(res.state, PUBLICATION_STATES.published);
                    assert.equal(res.providerId, 'host-pub-1');
                    process.stdout.write('HOST_COMPOSITION_OK');
                } finally {
                    hooks.deregister();
                    db.close();
                }
            `;
            const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {encoding: 'utf8'});
            expect(child.status, child.stderr).toBe(0);
            expect(child.stdout).toBe('HOST_COMPOSITION_OK');
        });
    });

    test.describe('AC-4 / AC-6: revalidationSweep acquireRevalidationFamilyContext & sweep lifecycle', () => {
        test('acquireRevalidationFamilyContext acquires, tears down cleanly, and fails closed on config/viewer/target/404/bindings/members errors', async () => {
            const obs = buildObservation({
                subjects: [{id: '9001', families: [[10, 'gemini']]}],
                bindings: [['@neo-gemini-julia', '9001']]
            });

            const sessions          = [];
            const makeClientFactory = ({
                identities = ['@viewer'],
                targets = [TARGET],
                snapshotResponse = () => ({state: 'available', snapshot: obs.snapshot, subjectBindings: obs.subjectBindings}),
                whoResponse = () => ({agents: [{identity: '@neo-gemini-julia', participationStatus: 'active', signals: {participationSince: '2026-05-18T00:00:00.000Z'}}]})
            } = {}) => options => createIdentityPublicationClient({
                ...options,
                createSession: () => {
                    const ordinal = sessions.length;
                    const session = {
                        closed    : 0,
                        terminated: 0,
                        client    : {
                            async connect() {},
                            async close() { session.closed++; },
                            async callTool({name}) {
                                const plane = targets[Math.min(ordinal, targets.length - 1)];
                                if (name === 'list_permissions') return {structuredContent: {identity: identities[Math.min(ordinal, identities.length - 1)]}};
                                if (name === 'healthcheck')      return {structuredContent: {plane: {id: plane.planeId, dataRoot: plane.dataRoot}}};
                                if (name === 'who_is_online')    return {structuredContent: await whoResponse({ordinal})};
                                return {structuredContent: await snapshotResponse({ordinal})};
                            }
                        },
                        transport: {async terminateSession() { session.terminated++; }}
                    };
                    sessions.push(session);
                    return session;
                }
            });

            // 1. Valid acquisition + teardown
            const planeTarget = [TARGET.planeId, TARGET.dataRoot];
            const good        = await acquireRevalidationFamilyContext({
                planeBase       : 'https://plane.example',
                planeBearer     : 'bearer-1513',
                planeTarget,
                expectedIdentity: '@viewer',
                createClient    : makeClientFactory()
            });
            expect(good.source.state).toBe('available');
            expect(good.source.subjectBindings).toEqual(obs.subjectBindings);
            expect(good.members).toEqual([{
                id        : '@neo-gemini-julia',
                type      : 'AgentIdentity',
                properties: {participationStatus: 'active', since: '2026-05-18T00:00:00.000Z'}
            }]);
            expect(sessions[0]).toMatchObject({closed: 1, terminated: 1});

            // 2. Missing config fails closed
            const badConfig = await acquireRevalidationFamilyContext({
                planeBase       : '',
                planeBearer     : 'bearer-1513',
                planeTarget,
                expectedIdentity: '@viewer',
                createClient    : makeClientFactory()
            });
            expect(badConfig).toEqual({
                source : {state: 'unavailable', code: 'family-source-configuration-unavailable'},
                members: null
            });

            // 3. Target mismatch
            const wrongTarget = await acquireRevalidationFamilyContext({
                planeBase       : 'https://plane.example',
                planeBearer     : 'bearer-1513',
                planeTarget,
                expectedIdentity: '@viewer',
                createClient    : makeClientFactory({targets: [{planeId: TARGET.planeId, dataRoot: '/wrong-root'}]})
            });
            expect(wrongTarget).toEqual({
                source : {state: 'unavailable', code: 'plane-binding-unavailable'},
                members: null
            });

            // 4. Viewer mismatch
            const wrongViewer = await acquireRevalidationFamilyContext({
                planeBase       : 'https://plane.example',
                planeBearer     : 'bearer-1513',
                planeTarget,
                expectedIdentity: '@viewer',
                createClient    : makeClientFactory({identities: ['@imposter']})
            });
            expect(wrongViewer).toEqual({
                source : {state: 'unavailable', code: 'viewer-binding-unavailable'},
                members: null
            });

            // 5. Stale 404 reconnect to wrong root
            const stale404WrongRoot = await acquireRevalidationFamilyContext({
                planeBase       : 'https://plane.example',
                planeBearer     : 'bearer-1513',
                planeTarget,
                expectedIdentity: '@viewer',
                createClient    : makeClientFactory({
                    targets         : [TARGET, {planeId: TARGET.planeId, dataRoot: '/wrong-on-reconnect'}],
                    snapshotResponse: () => { throw Object.assign(new Error('Session invalid'), {code: 404}); }
                })
            });
            expect(stale404WrongRoot).toEqual({
                source : {state: 'unavailable', code: 'plane-binding-unavailable'},
                members: null
            });

            // 6. Missing subjectBindings in snapshot response
            const missingBindings = await acquireRevalidationFamilyContext({
                planeBase       : 'https://plane.example',
                planeBearer     : 'bearer-1513',
                planeTarget,
                expectedIdentity: '@viewer',
                createClient    : makeClientFactory({
                    snapshotResponse: () => ({state: 'available', snapshot: obs.snapshot})
                })
            });
            expect(missingBindings).toEqual({
                source : {state: 'unavailable', code: 'subject-binding-unavailable'},
                members: null
            });

            // 7. Unreadable who_is_online payload
            const unreadableMembers = await acquireRevalidationFamilyContext({
                planeBase       : 'https://plane.example',
                planeBearer     : 'bearer-1513',
                planeTarget,
                expectedIdentity: '@viewer',
                createClient    : makeClientFactory({
                    whoResponse: () => ({unexpected: true})
                })
            });
            expect(unreadableMembers).toEqual({
                source : {state: 'unavailable', code: 'member-population-unavailable'},
                members: null
            });
        });

        test('revalidationSweep handles rename, family change/correction, login reuse non-inheritance, and active/inactive selection', async () => {
            const source = buildObservation({
                founders: [['@old-reused', 'gemini', '9101']],
                subjects: [
                    {id: '9101', families: [[10, 'gpt'], [20, 'gemini']]},
                    {id: '9102', families: [[10, 'gemini']], corrections: [[0, 'claude']]},
                    {id: '9103', memberships: [{seatId: 's-9103', incarnation: 'i-9103', since: 20, until: null, families: []}]},
                    {id: '9104', families: [[10, 'gpt']]}
                ],
                bindings: [
                    ['@new-gemini',      '9101'],
                    ['@corrected-claude','9102'],
                    ['@old-reused',      '9103'],
                    ['@benched-gpt',     '9104']
                ]
            });

            const members = [
                {id: '@new-gemini',       type: 'AgentIdentity', properties: {accountType: 'agent', participationStatus: 'active',          since: '2026-05-18T00:00:00.000Z'}},
                {id: '@corrected-claude', type: 'AgentIdentity', properties: {accountType: 'agent', participationStatus: 'active',          since: '2026-05-18T00:00:00.000Z'}},
                {id: '@old-reused',       type: 'AgentIdentity', properties: {accountType: 'agent', participationStatus: 'active',          since: '2026-05-18T00:00:00.000Z'}},
                {id: '@benched-gpt',      type: 'AgentIdentity', properties: {accountType: 'agent', participationStatus: 'operator_benched',since: '2026-05-18T00:00:00.000Z'}}
            ];

            // Gemini sweep notifies ONLY @new-gemini (never @old-reused, never @corrected-claude)
            const sweepResult = await revalidationSweep({
                family      : 'gemini',
                dryRun      : true,
                familySource: source,
                members,
                io          : {
                    searchIssues: () => [{number: 1513, title: 'Tier-2', body: '## Unresolved Liveness\n- `gemini`: benched'}],
                    postComment : () => {}
                }
            });
            expect(sweepResult.identityLogin).toBe('@new-gemini');
            expect(sweepResult.identityLogins).toEqual(['@new-gemini']);

            // Sole inactive gpt identity is selected when no active gpt exists
            expect(resolveIdentityForFamily('gpt', {source, members, observedAt: 50}).id).toBe('@benched-gpt');

            // Multiple inactive identities for one family throw rather than inferring
            const twoInactiveMembers = [
                {id: '@new-gemini',       type: 'AgentIdentity', properties: {accountType: 'agent', participationStatus: 'operator_benched'}},
                {id: '@corrected-claude', type: 'AgentIdentity', properties: {accountType: 'agent', participationStatus: 'operator_benched'}}
            ];
            const twoGeminiSource = buildObservation({
                subjects: [
                    {id: '9201', families: [[10, 'gemini']]},
                    {id: '9202', families: [[10, 'gemini']]}
                ],
                bindings: [
                    ['@new-gemini',       '9201'],
                    ['@corrected-claude', '9202']
                ]
            });
            expect(() => resolveIdentitiesForFamily('gemini', {source: twoGeminiSource, members: twoInactiveMembers, observedAt: 50}))
                .toThrow(/Multiple inactive identities for family=gemini/);
        });
    });

    test('AC-6 static census: migrated routing, liveness, publish, and revalidation files have zero resolveResidentFamilyById or static/flat family fallbacks', () => {
        const root  = path.resolve(import.meta.dirname, '../../../../../..');
        const files = [
            'ai/services/memory-core/MailboxService.mjs',
            'ai/services/memory-core/WakeSubscriptionService.mjs',
            'ai/services/fleet/publishExecutor.mjs',
            'ai/services/fleet/FleetControlBridge.mjs',
            'ai/scripts/lifecycle/revalidationSweep.mjs'
        ];

        for (const relPath of files) {
            const content = readFileSync(path.join(root, relPath), 'utf8');
            expect(content, `${relPath} must not reference resolveResidentFamilyById`).not.toContain('resolveResidentFamilyById');
            expect(content, `${relPath} must not fall back to node properties.modelFamily`).not.toMatch(/\.(?:properties|props)\??\.(?:modelFamily|family)\b/);
            if (relPath !== 'ai/services/memory-core/MailboxService.mjs') {
                expect(content, `${relPath} must not import identityRoots or agentFamilyResolution`).not.toMatch(/from\s+['"][^'"]*(?:identityRoots|agentFamilyResolution)/);
            }
        }
    });
});
