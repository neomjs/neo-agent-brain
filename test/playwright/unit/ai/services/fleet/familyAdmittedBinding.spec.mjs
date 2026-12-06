import {setup} from '../../../../setup.mjs';

const appName = 'FamilyAdmittedBindingTest';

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

import {expect, test}       from '@playwright/test';
import {spawnSync}          from 'node:child_process';
import fs                   from 'node:fs';
import os                   from 'node:os';
import path                 from 'node:path';
import Neo                  from 'neo.mjs/src/Neo.mjs';
import * as core            from 'neo.mjs/src/core/_export.mjs';
import FleetControlBridge   from '../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import FleetManager         from '../../../../../../ai/services/fleet/FleetManager.mjs';
import FleetRegistryService from '../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import {
    createAdmittedBindingReader,
    unwiredAdmittedBindingResponse,
    validateAdmittedBindingProjection,
    wireAdmittedBindingReader
}                                               from '../../../../../../ai/services/fleet/familyAdmittedBinding.mjs';
import {openFamilyPublicationJournal} from '../../../../../../ai/services/fleet/familyPublicationJournal.mjs';
import {dispatchFleetRequest}         from '../../../../../../ai/services/fleet/dispatchFleetRequest.mjs';
import {startFleetBridgeServer}       from '../../../../../../ai/services/fleet/fleetBridgeServer.mjs';
import {startFleetServer}             from '../../../../../../ai/services/fleet/fleetServer.mjs';
import {createPlaneFleetClient}       from '../../../../../../ai/services/fleet/planeFleetClient.mjs';
import {generateLocalBearerToken}     from '../../../../../../ai/mcp/server/shared/helpers/localBearer.mjs';
import RequestContextService          from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';
import {createFleetWireRequest}       from '../../../../../../src/fleet/contract/wire.mjs';
import {compileFoundingFamilySeed}    from '../../../../../../ai/graph/identityFoundingSeed.mjs';
import {stringifyCanonicalJson}       from '../../../../../../ai/services/shared/canonicalJson.mjs';
import {
    familyLineageHead,
    familyMembershipKey
}                                               from '../../../../../../ai/services/shared/identityPublicationKeys.mjs';
import {
    issuer as FIXTURE_ISSUER,
    lineage as fixtureLineage,
    observation as fixtureObservation,
    target as FIXTURE_TARGET,
    writePublicationJournal
}                                               from './fixtures/familyPublicationFixture.mjs';

const rootUrl = new URL('../../../../../../', import.meta.url).href;

const SUBJECT_A = Object.freeze({
    authProvider   : 'github',
    providerBaseUrl: 'https://api.github.com',
    providerUserId : '1001'
});

const SUBJECT_B = Object.freeze({
    authProvider   : 'github',
    providerBaseUrl: 'https://api.github.com',
    providerUserId : '2002'
});

/** @summary Builds a valid detached MC snapshot for isolated AC-1 projection tests. */
function makeSnapshot({
    target = FIXTURE_TARGET,
    revision = 1,
    baselineSince = 1_700_000_000_000,
    subjects = []
} = {}) {
    const
        founding    = compileFoundingFamilySeed({
            identities: [{id: '@founder', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'gpt'}}],
            subjects  : [{identityKey: '@founder', subject: {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '999999'}}]
        }),
        lin         = fixtureLineage(),
        founderRow  = {
            admissionRevision : 0,
            bindings          : [],
            membershipRevision: 0,
            source            : {baselineSince, corrections: [], declarations: [], memberships: [], revision},
            subject           : {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '999999'}
        },
        allSubjects = [founderRow, ...subjects],
        memberships = allSubjects.reduce((sum, item) => sum + item.bindings.length, 0),
        admitted    = allSubjects.filter(item => item.membershipRevision > 0).length;

    return {
        baselineSince,
        counts            : {
            admittedSubjects: admitted,
            corrections     : 0,
            declarations    : 0,
            memberships,
            subjects        : allSubjects.length
        },
        founding,
        foundingProvenance: {
            installedAt   : baselineSince - 1000,
            issuer        : lin.issuer,
            lineageHead   : lin.head,
            sourceRevision: 'fixture-rev-1'
        },
        foundingRevision: 1,
        revision,
        subjects        : allSubjects,
        target          : {...target},
        version         : 1
    };
}

/** @summary Builds one admitted subject record inside a fixture snapshot. */
function makeSubjectRecord({
    target = FIXTURE_TARGET,
    subject = SUBJECT_A,
    seatId = 'seat-a',
    currentSeatId = seatId,
    incarnation = 'inc-a-1',
    membershipRevision = 1,
    planeRevision = 1,
    baselineSince = 1_700_000_000_000,
    since = baselineSince,
    until = null,
    extraBindings = []
} = {}) {
    const
        bindingSubject = {...subject, providerUsername: `${seatId}-login`},
        primaryId      = familyMembershipKey({incarnation, planeId: target.planeId, subject}),
        bindings       = [
            {binding: {incarnation, seatId, subject: bindingSubject}, bindingId: primaryId, currentSeatId},
            ...extraBindings.map(extra => ({
                binding      : {
                    incarnation: extra.incarnation,
                    seatId     : extra.seatId,
                    subject    : {...subject, providerUsername: `${extra.seatId}-login`}
                },
                bindingId    : familyMembershipKey({incarnation: extra.incarnation, planeId: target.planeId, subject}),
                currentSeatId: extra.currentSeatId ?? extra.seatId
            }))
        ],
        memberships    = [
            {bindingId: primaryId, since, until},
            ...extraBindings.map(extra => ({
                bindingId: familyMembershipKey({incarnation: extra.incarnation, planeId: target.planeId, subject}),
                since    : extra.since ?? baselineSince + 1000,
                until    : extra.until ?? null
            }))
        ];

    return {
        admissionRevision: 0,
        bindings,
        membershipRevision,
        source           : {
            baselineSince,
            corrections : [],
            declarations: [],
            memberships,
            revision    : planeRevision
        },
        subject
    };
}

/** @summary Builds a minimal AiConfig tree for isolated loopback startFleetServer AC-1 HTTP checks. */
function makeFleetConfig({dataDir, agentsRoot, target = FIXTURE_TARGET}) {
    return {
        allowedHosts: ['127.0.0.1', 'localhost'],
        auth        : {
            allowedUsers            : [],
            githubApiBaseUrl        : 'https://forge.fixture',
            host                    : null,
            issuerUrl               : null,
            mode                    : 'github-pat',
            patCacheTtlSeconds      : 60,
            patDiskCachePath        : '',
            patStaleGraceSeconds    : 0,
            patValidationTimeoutMs  : 5000,
            pinFirstProviderSubject : false,
            providerBootstrapPat    : '',
            providerBootstrapPatFile: '',
            trustProxyIdentity      : false
        },
        fleet        : {
            admissionTokenFile           : '',
            agentsRoot,
            bearer                       : '',
            bearerHandshake              : false,
            cockpitOrigins               : ['http://127.0.0.1:8080'],
            contentRoot                  : '',
            dataDir,
            identityPublicationSignerFile: '',
            openWorkWakes                : false,
            planeAdmissionBearer         : '',
            planeAdmissionBearerFile     : '',
            planeBase                    : '',
            planeBearer                  : '',
            planeBearerClass             : '',
            planeBearerFile              : '',
            planeCredentialFd            : null,
            planeInternalHosts           : [],
            port                         : 0,
            signingKey                   : '',
            viewerMcAuthorization        : '',
            viewerMcAuthorizationFile    : '',
            wakeReceiverBase             : '',
            wakeReceiverManifestPath     : '',
            wakeReceiverStateDir         : '',
            wakeSelfBase                 : ''
        },
        mcpHttpHost  : '127.0.0.1',
        mcpListenHost: '127.0.0.1',
        orchestrator : {
            deploymentStateBridge: {maxSnapshotBytes: 262144, snapshotPath: '', staleAfterMs: 120000}
        },
        plane    : {dataRoot: target.dataRoot, id: target.planeId, standalone: false},
        publicUrl: 'http://127.0.0.1:0/fleet'
    };
}

test.describe('familyAdmittedBinding — authenticated Fleet binding projection (AC-1)', () => {
    let tempRoot, savedManagedRoot, savedBridgeReader, savedRegistryState;

    test.beforeEach(() => {
        tempRoot          = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-admitted-binding-')));
        fs.chmodSync(tempRoot, 0o700);
        savedManagedRoot   = FleetManager.managedRoot;
        savedBridgeReader  = FleetControlBridge.admittedBindingReader;
        savedRegistryState = {
            agents                : FleetRegistryService.agents,
            dataDir               : FleetRegistryService.dataDir,
            loadedDir             : FleetRegistryService.loadedDir,
            pendingRemovals       : FleetRegistryService.pendingRemovals,
            publicationTransitions: FleetRegistryService.publicationTransitions,
            registryUnreadable    : FleetRegistryService.registryUnreadable
        };
    });

    test.afterEach(() => {
        FleetManager.managedRoot                  = savedManagedRoot;
        FleetControlBridge.admittedBindingReader  = savedBridgeReader;
        FleetRegistryService.dataDir                = savedRegistryState.dataDir;
        FleetRegistryService.loadedDir              = savedRegistryState.loadedDir;
        FleetRegistryService.agents                 = savedRegistryState.agents;
        FleetRegistryService.pendingRemovals        = savedRegistryState.pendingRemovals;
        FleetRegistryService.publicationTransitions = savedRegistryState.publicationTransitions;
        FleetRegistryService.registryUnreadable     = savedRegistryState.registryUnreadable;
        fs.rmSync(tempRoot, {force: true, recursive: true});
    });

    test('authenticated /fleet HTTP projection binds exact target, provider subject, seat/incarnation, and admitted revision; rejects wrong credential, target, incarnation, retired bindings, local-only seats, and forged params', async () => {
        const
            fleetDir         = path.join(tempRoot, 'fleet'),
            agentsDir        = path.join(tempRoot, 'agents'),
            journalDir       = path.join(tempRoot, 'journal'),
            fleetSurfacePat  = 'ghp' + '_fleetSurfaceCredential0123456789abcdef',
            ordinaryMcBearer = 'mc_ordinaryBearerMustNotAuthenticateFleet0123',
            snapshot         = makeSnapshot({
                revision: 4,
                subjects: [
                    makeSubjectRecord({
                        incarnation       : 'inc-a-active',
                        membershipRevision: 3,
                        planeRevision     : 4,
                        seatId            : 'seat-a',
                        since             : 1_700_000_006_000,
                        subject           : SUBJECT_A,
                        until             : null,
                        extraBindings     : [{
                            incarnation: 'inc-a-old',
                            seatId     : 'seat-a-legacy',
                            since      : 1_700_000_000_000,
                            until      : 1_700_000_005_000
                        }]
                    }),
                    makeSubjectRecord({
                        incarnation       : 'inc-b-retired',
                        membershipRevision: 2,
                        planeRevision     : 4,
                        seatId            : 'seat-b',
                        subject           : SUBJECT_B,
                        until             : 1_700_000_010_000
                    })
                ]
            });

        fs.mkdirSync(fleetDir, {recursive: true, mode: 0o700});
        fs.mkdirSync(agentsDir, {recursive: true, mode: 0o700});
        writePublicationJournal(journalDir);
        fs.chmodSync(journalDir, 0o700);

        const journal = openFamilyPublicationJournal({
            directory                 : journalDir,
            issuer                    : FIXTURE_ISSUER,
            readPublicationObservation: async () => fixtureObservation(2),
            target                    : FIXTURE_TARGET
        });

        const server = await startFleetServer({
            admittedBinding: {
                journal,
                readSnapshot: async () => ({state: 'available', snapshot}),
                registry    : {
                    getPendingRemovals       : () => [],
                    getPublicationTransitions: () => []
                }
            },
            aiConfig   : makeFleetConfig({agentsRoot: agentsDir, dataDir: fleetDir}),
            authService: {
                setupPreCors() {},
                async setup({app}) {
                    app.use((req, res, next) => {
                        if (req.headers.authorization !== `Bearer ${fleetSurfacePat}`) {
                            res.status(401).json({error: 'unauthorized'});
                            return;
                        }
                        req.auth = {
                            authProvider   : 'github',
                            providerBaseUrl: 'https://api.github.com',
                            providerUserId : '1001',
                            source         : 'github-pat',
                            userId         : 'operator-a'
                        };
                        next();
                    });
                }
            },
            host            : '127.0.0.1',
            logger          : {error() {}, info() {}, warn() {}},
            planeGuard      : () => ({dataRoot: FIXTURE_TARGET.dataRoot, planeId: FIXTURE_TARGET.planeId}),
            port            : 0,
            transportService: {computeAllowedHosts: () => ['127.0.0.1'], installCors() {}}
        });

        try {
            const baseUrl = `http://127.0.0.1:${server.address().port}`;
            const client  = createPlaneFleetClient({baseUrl, credential: fleetSurfacePat});

            // 1. Exact active admitted binding
            const admitted = await client.readAdmittedBinding({
                incarnation    : 'inc-a-active',
                providerSubject: SUBJECT_A,
                seatId         : 'seat-a',
                target         : FIXTURE_TARGET
            });
            expect(admitted).toEqual({
                binding: {
                    admissionRevision         : 0,
                    admittedMembershipRevision: 3,
                    bindingId                 : familyMembershipKey({incarnation: 'inc-a-active', planeId: FIXTURE_TARGET.planeId, subject: SUBJECT_A}),
                    incarnation               : 'inc-a-active',
                    planeRevision             : 4,
                    providerSubject           : SUBJECT_A,
                    seatId                    : 'seat-a'
                },
                code   : null,
                pending: null,
                seatId : 'seat-a',
                status : 'admitted',
                target : FIXTURE_TARGET
            });

            // 2. Wrong credential / ordinary MC bearer refused at /fleet auth
            const wrongCredClient = createPlaneFleetClient({baseUrl, credential: ordinaryMcBearer});
            expect(await wrongCredClient.readAdmittedBinding({seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
                binding: null, code: 'fleet-credential-refused', status: 'refused'
            });

            // 3. Wrong target (wrong planeId and wrong dataRoot) refused/unavailable
            expect(await client.readAdmittedBinding({
                seatId: 'seat-a',
                target: {dataRoot: FIXTURE_TARGET.dataRoot, planeId: 'other-plane'}
            })).toMatchObject({binding: null, code: 'target-mismatch', status: 'refused'});
            expect(await client.readAdmittedBinding({
                seatId: 'seat-a',
                target: {dataRoot: '/served/other-root', planeId: FIXTURE_TARGET.planeId}
            })).toMatchObject({binding: null, code: 'target-mismatch', status: 'refused'});

            // 4. Stale / retired incarnation never upgrades present authority
            expect(await client.readAdmittedBinding({
                incarnation: 'inc-a-old',
                seatId     : 'seat-a',
                target     : FIXTURE_TARGET
            })).toMatchObject({code: 'binding-retired', status: 'refused'});
            expect(await client.readAdmittedBinding({
                incarnation: 'inc-never-existed',
                seatId     : 'seat-a',
                target     : FIXTURE_TARGET
            })).toMatchObject({code: 'incarnation-mismatch', status: 'refused'});
            expect(await client.readAdmittedBinding({
                incarnation: 'inc-b-retired',
                seatId     : 'seat-b',
                target     : FIXTURE_TARGET
            })).toMatchObject({binding: null, code: 'binding-retired', status: 'refused'});

            // 5. Wrong provider subject refused
            expect(await client.readAdmittedBinding({
                providerSubject: SUBJECT_B,
                seatId         : 'seat-a',
                target         : FIXTURE_TARGET
            })).toMatchObject({code: 'subject-mismatch', status: 'refused'});

            // 6. Local-only / unadmitted seat never upgrades to admitted
            expect(await client.readAdmittedBinding({
                seatId: 'seat-local-only',
                target: FIXTURE_TARGET
            })).toMatchObject({binding: null, code: 'binding-not-admitted', status: 'refused'});

            // 7. Forged query fields refused unsent
            expect(await client.readAdmittedBinding({
                admitted: true,
                seatId  : 'seat-a',
                target  : FIXTURE_TARGET
            })).toMatchObject({binding: null, code: 'invalid-binding-query', status: 'refused'});
        } finally {
            await new Promise(resolve => server.close(resolve));
        }

        // Teardown detaches bridge reader cleanly
        expect(FleetControlBridge.admittedBindingReader).toBeNull();
        expect(unwiredAdmittedBindingResponse({seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            binding: null, code: 'admitted-binding-unwired', status: 'unavailable'
        });
    });

    test('Detail uses founding authority and reports each of the conflicting active seats', async () => {
        const owner    = 'owner:test:1001';
        const binding  = makeSubjectRecord();
        const founding = makeSnapshot({subjects: [binding]});
        founding.founding = compileFoundingFamilySeed({
            identities: [{id: '@seat-a', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'gpt'}}],
            subjects  : [{identityKey: '@seat-a', subject: SUBJECT_A}]
        });
        founding.subjects.shift();
        founding.counts.subjects--;

        const sibling = makeSubjectRecord({
            planeRevision: 3,
            extraBindings: [{incarnation: 'inc-a-2', seatId: 'seat-a-sibling', since: founding.baselineSince}]
        });
        sibling.admissionRevision = 2;
        sibling.source.declarations = sibling.bindings.map(({bindingId}, index) => ({
            admissionId      : 'admission-' + index,
            bindingId,
            operatorPrincipal: owner,
            since            : founding.baselineSince + index + 10,
            revision         : index + 2,
            family           : index === 0 ? 'gpt' : 'claude',
            model            : null
        }));
        const ambiguous = makeSnapshot({revision: 3, subjects: [sibling]});
        ambiguous.counts.declarations = 2;

        let   snapshot = founding;
        const reader   = createAdmittedBindingReader({
            target      : FIXTURE_TARGET,
            readSnapshot: async () => ({state: 'available', snapshot}),
            journal     : {listEntries: () => []},
            registry    : {
                getDefinition              : () => ({bindingIncarnation: 'inc-a-1'}),
                readPublicationPendingState: () => ({state: 'available', pendingRemovals: [], transitions: []}),
                operatesSeat               : () => ({operates: true})
            }
        });
        const query = {seatId: 'seat-a', incarnation: 'inc-a-1', target: FIXTURE_TARGET};
        expect(await reader.readSeatFamilyDetail(query, {ownerPrincipal: owner})).toMatchObject({
            state            : 'unconfirmed-seat',
            classification   : {state: 'classified', family: 'gpt', origin: 'founding'},
            activeDeclaration: null
        });

        snapshot = ambiguous;
        expect(await reader.readSeatFamilyDetail(query, {ownerPrincipal: owner})).toMatchObject({
            state            : 'ambiguous-seats',
            classification   : {state: 'ambiguous-seats', family: null, origin: 'admitted'},
            affectedSeats    : [{seatId: 'seat-a', family: 'gpt'}, {seatId: 'seat-a-sibling', family: 'claude'}],
            activeDeclaration: {admissionId: 'admission-0', canCorrect: true}
        });
    });

    test('own-plane fleetSeatFamilyDetail accepts closed seatId-only queries on the local cockpit ingress while keeping the canonical plane transport strictly canonical (#2140)', async () => {
        const owner           = 'owner:test:1001',
              binding         = makeSubjectRecord(),
              snapshot        = makeSnapshot({subjects: [binding]}),
              fleetSurfacePat = 'ghp_canonical_plane_surface_token',
              cockpitBearer   = generateLocalBearerToken(),
              nonOpBearer     = generateLocalBearerToken(),
              cockpitOrigin   = 'http://127.0.0.1:8080',
              canonicalRoot   = path.join(tempRoot, 'canonical-detail-transport'),
              canonicalFleet  = path.join(canonicalRoot, 'fleet'),
              canonicalAgents = path.join(canonicalRoot, 'agents');
        snapshot.founding = compileFoundingFamilySeed({
            identities: [{id: '@seat-a', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'gpt'}}],
            subjects  : [{identityKey: '@seat-a', subject: SUBJECT_A}]
        });
        snapshot.subjects.shift();
        snapshot.counts.subjects--;
        fs.mkdirSync(canonicalFleet, {recursive: true, mode: 0o700});
        fs.mkdirSync(canonicalAgents, {recursive: true, mode: 0o700});

        let currentIncarnation = 'inc-a-1',
            mutateDuringRead   = false,
            throwOnRegistry    = false;

        const savedPlaneFleet = FleetControlBridge.planeFleet,
              savedReader     = FleetControlBridge.admittedBindingReader;
        const registry = {
            getDefinition(seatId) {
                if (throwOnRegistry) throw new Error('registry unavailable');
                if (seatId === 'seat-local-only') return {};
                return seatId === 'seat-a' ? {bindingIncarnation: currentIncarnation} : null;
            },
            readPublicationPendingState: () => ({state: 'available', pendingRemovals: [], transitions: []}),
            operatesSeat               : principal => ({operates: principal === owner})
        };
        const readSnapshot = async () => {
            if (mutateDuringRead) {
                currentIncarnation = 'inc-a-replaced';
            }
            return {state: 'available', snapshot};
        };

        try {
            FleetControlBridge.planeFleet = null;

            // AC-2 (canonical HTTP transport): startFleetServer (/fleet via dispatchFleetS1Request) refuses seatId-only
            // and spoofed-localCockpit queries while enforcing exact canonical binding, target-mismatch, and selection-changed.
            const canonicalServer = await startFleetServer({
                admittedBinding: {journal: {listEntries: () => []}, readSnapshot, registry},
                aiConfig       : makeFleetConfig({agentsRoot: canonicalAgents, dataDir: canonicalFleet}),
                authService    : {
                    setupPreCors() {},
                    async setup({app}) {
                        app.use((req, res, next) => {
                            if (req.headers.authorization !== `Bearer ${fleetSurfacePat}`) {
                                res.status(401).json({error: 'unauthorized'});
                                return;
                            }
                            req.auth = {userId: 'plane-relay', source: 'fleet-ingress'};
                            next();
                        });
                    }
                },
                host            : '127.0.0.1',
                logger          : {error() {}, info() {}, warn() {}},
                planeGuard      : () => ({dataRoot: FIXTURE_TARGET.dataRoot, planeId: FIXTURE_TARGET.planeId}),
                port            : 0,
                transportService: {computeAllowedHosts: () => ['127.0.0.1'], installCors() {}}
            });
            try {
                const canonicalUrl = `http://127.0.0.1:${canonicalServer.address().port}/fleet`,
                      postPlane    = async params => {
                          const response = await fetch(canonicalUrl, {
                              method : 'POST',
                              headers: {Authorization: `Bearer ${fleetSurfacePat}`, 'Content-Type': 'application/json'},
                              body   : JSON.stringify(createFleetWireRequest('fleetSeatFamilyDetail', params))
                          });
                          expect(response.status).toBe(200);
                          return (await response.json()).result;
                      };

                for (const shortOrSpoofed of [
                    {seatId: 'seat-a'},
                    {seatId: 'seat-a', includeKnownFamilies: true},
                    {seatId: 'seat-a', localCockpit: true}
                ]) {
                    expect(await postPlane(shortOrSpoofed))
                        .toMatchObject({state: 'unavailable', code: 'invalid-family-detail-query', canConfirm: false});
                }

                expect(await postPlane({seatId: 'seat-a', incarnation: 'inc-a-1', target: FIXTURE_TARGET}))
                    .toMatchObject({seatId: 'seat-a', incarnation: 'inc-a-1', target: FIXTURE_TARGET, state: 'unconfirmed-seat', canConfirm: false});

                expect(await postPlane({seatId: 'seat-a', incarnation: 'inc-a-1', target: {planeId: 'other-plane', dataRoot: '/other'}}))
                    .toMatchObject({state: 'unavailable', code: 'target-mismatch', canConfirm: false});

                expect(await postPlane({seatId: 'seat-a', incarnation: 'inc-stale', target: FIXTURE_TARGET}))
                    .toMatchObject({state: 'unavailable', code: 'selection-changed', canConfirm: false});
            } finally {
                await new Promise(resolve => canonicalServer.close(resolve));
            }

            // AC-1 & AC-3 (local cockpit HTTP transport): startFleetBridgeServer stamps server-proved localCockpit
            // admission and resolves closed {seatId} / {seatId, includeKnownFamilies: true} queries on the own-plane bridge.
            wireAdmittedBindingReader({
                bridge : FleetControlBridge,
                target : FIXTURE_TARGET,
                journal: {listEntries: () => []},
                registry,
                readSnapshot
            });

            // Direct unprivileged bridge call without localCockpit admission refuses short queries fail-closed.
            expect(await FleetControlBridge.fleetSeatFamilyDetail({seatId: 'seat-a'}, {ownerPrincipal: owner}))
                .toMatchObject({state: 'unavailable', code: 'invalid-family-detail-query', canConfirm: false});

            const cockpitServer = await startFleetBridgeServer({
                port          : 0,
                bearerToken   : cockpitBearer,
                allowedOrigins: [cockpitOrigin],
                viewerContext : {userId: 'operator-a', agentIdentityNodeId: '@operator-a', ownerPrincipal: owner},
                runInContext  : (context, fn) => RequestContextService.run(context, fn),
                dispatch      : dispatchFleetRequest
            });
            const nonOpServer = await startFleetBridgeServer({
                port          : 0,
                bearerToken   : nonOpBearer,
                allowedOrigins: [cockpitOrigin],
                viewerContext : {userId: 'other-user', agentIdentityNodeId: '@other-user', ownerPrincipal: 'owner:other:9999'},
                runInContext  : (context, fn) => RequestContextService.run(context, fn),
                dispatch      : dispatchFleetRequest
            });
            try {
                const postCockpit = async (srv, token, params) => {
                    const response = await fetch(`http://127.0.0.1:${srv.address().port}/fleet`, {
                        method : 'POST',
                        headers: {
                            Authorization : `Bearer ${token}`,
                            Origin        : cockpitOrigin,
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify(createFleetWireRequest('fleetSeatFamilyDetail', params))
                    });
                    expect(response.status).toBe(200);
                    return (await response.json()).result;
                };

                // AC-1: own-plane {seatId} resolves local incarnation + wired target and omits knownFamilies when not requested
                const detail = await postCockpit(cockpitServer, cockpitBearer, {seatId: 'seat-a'});
                expect(detail).toMatchObject({
                    seatId           : 'seat-a',
                    incarnation      : 'inc-a-1',
                    target           : FIXTURE_TARGET,
                    state            : 'unconfirmed-seat',
                    canConfirm       : true,
                    classification   : {state: 'classified', family: 'gpt', origin: 'founding'},
                    activeDeclaration: null
                });
                expect(Object.hasOwn(detail, 'knownFamilies')).toBe(false);

                // AC-1: own-plane {seatId, includeKnownFamilies: true} includes exact knownFamilies for operating principal only
                const withChooser = await postCockpit(cockpitServer, cockpitBearer, {seatId: 'seat-a', includeKnownFamilies: true});
                expect(withChooser).toMatchObject({
                    seatId          : 'seat-a',
                    incarnation     : 'inc-a-1',
                    target          : FIXTURE_TARGET,
                    canConfirm      : true,
                    knownFamilies   : ['gpt'],
                    knownFamilyCount: 1
                });

                const nonOperator = await postCockpit(nonOpServer, nonOpBearer, {seatId: 'seat-a', includeKnownFamilies: true});
                expect(nonOperator.canConfirm).toBe(false);
                expect(Object.hasOwn(nonOperator, 'knownFamilies')).toBe(false);

                // AC-1: mid-read incarnation change fences own-plane cockpit reads as selection-changed
                mutateDuringRead = true;
                const raced = await postCockpit(cockpitServer, cockpitBearer, {seatId: 'seat-a'});
                expect(raced).toMatchObject({state: 'unavailable', code: 'selection-changed', canConfirm: false});
                mutateDuringRead   = false;
                currentIncarnation = 'inc-a-1';

                // AC-2: canonical queries over the local cockpit also preserve target-mismatch and selection-changed checks
                expect(await postCockpit(cockpitServer, cockpitBearer, {seatId: 'seat-a', incarnation: 'inc-a-1', target: {planeId: 'other-plane', dataRoot: '/other'}}))
                    .toMatchObject({state: 'unavailable', code: 'target-mismatch', canConfirm: false});
                expect(await postCockpit(cockpitServer, cockpitBearer, {seatId: 'seat-a', incarnation: 'inc-stale', target: FIXTURE_TARGET}))
                    .toMatchObject({state: 'unavailable', code: 'selection-changed', canConfirm: false});

                // AC-3: malformed queries fail closed with invalid-family-detail-query
                for (const bad of [
                    null,
                    [],
                    {seatId: ' bad '},
                    {seatId: 'seat-a', extra: true},
                    {seatId: 'seat-a', includeKnownFamilies: false},
                    {seatId: 'seat-a', incarnation: 'inc-a-1'},
                    {seatId: 'seat-a', target: FIXTURE_TARGET}
                ]) {
                    expect(await postCockpit(cockpitServer, cockpitBearer, bad))
                        .toMatchObject({state: 'unavailable', code: 'invalid-family-detail-query', canConfirm: false});
                }
                const customProto = Object.assign(Object.create({inherited: true}), {seatId: 'seat-a'});
                expect(await FleetControlBridge.fleetSeatFamilyDetail(customProto, {localCockpit: true, ownerPrincipal: owner}))
                    .toMatchObject({state: 'unavailable', code: 'invalid-family-detail-query', canConfirm: false});

                // AC-3: absent local registry seat fails closed with local-binding-unproved; local-only seat stays binding-not-admitted
                expect(await postCockpit(cockpitServer, cockpitBearer, {seatId: 'seat-missing'}))
                    .toMatchObject({seatId: 'seat-missing', incarnation: null, target: FIXTURE_TARGET, state: 'unavailable', code: 'local-binding-unproved', canConfirm: false});
                expect(await postCockpit(cockpitServer, cockpitBearer, {seatId: 'seat-local-only'}))
                    .toMatchObject({seatId: 'seat-local-only', target: FIXTURE_TARGET, state: 'unavailable', code: 'binding-not-admitted', canConfirm: false});

                // Registry errors stay bounded (never throw)
                throwOnRegistry = true;
                expect(await postCockpit(cockpitServer, cockpitBearer, {seatId: 'seat-a'}))
                    .toMatchObject({seatId: 'seat-a', target: FIXTURE_TARGET, state: 'unavailable', code: 'family-detail-unavailable', canConfirm: false});
            } finally {
                await new Promise(resolve => cockpitServer.close(resolve));
                await new Promise(resolve => nonOpServer.close(resolve));
            }
        } finally {
            FleetControlBridge.planeFleet            = savedPlaneFleet;
            FleetControlBridge.admittedBindingReader = savedReader;
        }
    });

    test('reports pending retirement, pending replacement/rekey, pending bind, and unavailable MC/journal states without upgrading retired incarnations', async () => {
        const
            journalDir = path.join(tempRoot, 'journal-pending'),
            subjectAOp = {...SUBJECT_A, providerUsername: 'seat-a-login'},
            subjectBOp = {...SUBJECT_B, providerUsername: 'seat-b-login'},
            baseOpId   = 'op-baseline-1',
            baselineOp = {
                bindings             : [{incarnation: 'inc-a-1', seatId: 'seat-a', subject: subjectAOp}],
                effectiveAt          : 1_700_000_000_000,
                expectedPlaneRevision: 0,
                kind                 : 'baseline',
                operationId          : baseOpId
            },
            snapshot   = makeSnapshot({
                revision: 2,
                subjects: [
                    makeSubjectRecord({
                        incarnation       : 'inc-a-1',
                        membershipRevision: 1,
                        planeRevision     : 2,
                        seatId            : 'seat-a',
                        subject           : SUBJECT_A,
                        until             : null
                    }),
                    makeSubjectRecord({
                        incarnation       : 'inc-b-retired',
                        membershipRevision: 2,
                        planeRevision     : 2,
                        seatId            : 'seat-b',
                        subject           : SUBJECT_B,
                        until             : 1_700_000_005_000
                    })
                ]
            });

        writePublicationJournal(journalDir);
        fs.chmodSync(journalDir, 0o700);
        const obsMap  = new Map();
        const journal = openFamilyPublicationJournal({
            directory                 : journalDir,
            issuer                    : FIXTURE_ISSUER,
            readPublicationObservation: async ({operationId}) => obsMap.get(operationId) ?? fixtureObservation(0),
            target                    : FIXTURE_TARGET
        });

        // Admit baseline into journal so subject queues can prepare
        const preparedBase = await journal.prepareBaseline({
            capture        : accept => accept(baselineOp.bindings),
            expectedLineage: fixtureLineage()
        });
        journal.recordDispatch(preparedBase.operation.operationId);
        obsMap.set(preparedBase.operation.operationId, fixtureObservation(1, {
            digest     : preparedBase.digest,
            operationId: preparedBase.operation.operationId,
            result     : {
                admissionId       : null,
                admissionRevision : null,
                admittedAt        : 1_700_000_000_500,
                bindingIds        : [familyMembershipKey({incarnation: 'inc-a-1', planeId: FIXTURE_TARGET.planeId, subject: SUBJECT_A})],
                kind              : 'baseline',
                membershipRevision: null,
                operationId       : preparedBase.operation.operationId,
                revision          : 1
            },
            state: 'found'
        }));
        expect((await journal.reconcile(preparedBase.operation.operationId, fixtureLineage())).state).toBe('accepted');

        // 1. Pending rekey on active seat-a -> seat-a-v2
        journal.prepare({
            operation: {
                binding                   : {incarnation: 'inc-a-1', seatId: 'seat-a', subject: subjectAOp},
                effectiveAt               : 1_700_000_010_000,
                expectedAdmissionRevision : 0,
                expectedMembershipRevision: 1,
                kind                      : 'rekey',
                newSeatId                 : 'seat-a-v2',
                operationId               : 'op-rekey-a-1'
            }
        });

        // 2. Pending bind on recreated seat-b (new incarnation inc-b-new) while inc-b-retired is retired in MC
        journal.prepare({
            operation: {
                binding                   : {incarnation: 'inc-b-new', seatId: 'seat-b', subject: subjectBOp},
                effectiveAt               : 1_700_000_015_000,
                expectedAdmissionRevision : 0,
                expectedMembershipRevision: 2,
                kind                      : 'bind',
                operationId               : 'op-bind-b-2'
            }
        });

        let   pendingRemovals = [];
        let   mcAnswer        = {snapshot, state: 'available'};
        const reader          = createAdmittedBindingReader({
            journal,
            readSnapshot: async () => mcAnswer,
            registry    : {
                getPendingRemovals       : () => pendingRemovals,
                getPublicationTransitions: () => []
            },
            target: FIXTURE_TARGET
        });

        // Both old and new keys report pending-replacement during rekey
        expect(await reader.readAdmittedBinding({seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            code   : 'pending-replacement',
            pending: {incarnation: 'inc-a-1', kind: 'replacement', operationId: 'op-rekey-a-1', operationKind: 'rekey', seatId: 'seat-a-v2'},
            status : 'pending'
        });
        expect(await reader.readAdmittedBinding({seatId: 'seat-a-v2', target: FIXTURE_TARGET})).toMatchObject({
            binding: null,
            code   : 'pending-replacement',
            pending: {incarnation: 'inc-a-1', kind: 'replacement', operationId: 'op-rekey-a-1', operationKind: 'rekey', seatId: 'seat-a-v2'},
            status : 'pending'
        });

        // Pending removal takes precedence over active binding as pending-retirement
        pendingRemovals = [{incarnation: 'inc-a-1', removalId: 'rem-a-1', retireOperationId: 'op-ret-a-1', seatId: 'seat-a', subject: SUBJECT_A}];
        expect(await reader.readAdmittedBinding({seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            code   : 'pending-retirement',
            pending: {incarnation: 'inc-a-1', kind: 'retirement', phase: 'removal-in-progress', removalId: 'rem-a-1'},
            status : 'pending'
        });
        pendingRemovals = [];

        // Retired inc-b-retired stays REFUSED even while inc-b-new has a pending bind on the same seat key
        expect(await reader.readAdmittedBinding({incarnation: 'inc-b-retired', seatId: 'seat-b', target: FIXTURE_TARGET})).toMatchObject({
            binding: null, code: 'binding-retired', pending: null, status: 'refused'
        });
        expect(await reader.readAdmittedBinding({incarnation: 'inc-b-new', seatId: 'seat-b', target: FIXTURE_TARGET})).toMatchObject({
            binding: null, code: 'pending-bind', pending: {incarnation: 'inc-b-new', kind: 'replacement', operationKind: 'bind'}, status: 'pending'
        });

        // Unavailable MC states propagate honestly even when journal holds an accepted historical baseline receipt
        for (const code of ['membership-unknown', 'publication-restore-fenced', 'family-source-unavailable']) {
            mcAnswer = {code, state: 'unavailable'};
            expect(await reader.readAdmittedBinding({incarnation: 'inc-a-1', seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
                binding: null, code, pending: null, status: 'unavailable'
            });
        }

        // Accepted historical baseline receipt for inc-a-1 never upgrades present authority when MC reports inc-a-1 retired
        mcAnswer = {
            snapshot: makeSnapshot({
                revision: 3,
                subjects: [
                    makeSubjectRecord({
                        incarnation       : 'inc-a-1',
                        membershipRevision: 2,
                        planeRevision     : 3,
                        seatId            : 'seat-a',
                        subject           : SUBJECT_A,
                        until             : 1_700_000_004_000
                    }),
                    makeSubjectRecord({
                        incarnation       : 'inc-b-retired',
                        membershipRevision: 2,
                        planeRevision     : 3,
                        seatId            : 'seat-b',
                        subject           : SUBJECT_B,
                        until             : 1_700_000_005_000
                    })
                ]
            }),
            state: 'available'
        };
        expect(await reader.readAdmittedBinding({incarnation: 'inc-a-1', seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            binding: null, code: 'binding-retired', pending: null, status: 'refused'
        });

        // Corrupt journal fails closed
        mcAnswer = {snapshot, state: 'available'};
        fs.writeFileSync(path.join(journalDir, 'publication-intents.json'), '{not-json');
        expect(await reader.readAdmittedBinding({seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            binding: null, code: 'journal-unavailable', status: 'unavailable'
        });

        // Client validator rejects malformed admitted payloads (e.g., extra keys or missing binding)
        expect(validateAdmittedBindingProjection({
            binding: null, code: null, pending: null, seatId: 'seat-a', status: 'admitted', target: FIXTURE_TARGET
        }, {seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            code: 'malformed-binding-projection', status: 'refused'
        });
    });

    test('fails closed when journal or registry pending state is absent/unreadable, and keeps accepted historical journal receipts pending until reflected in the current qualified MC snapshot', async () => {
        const
            journalDir   = path.join(tempRoot, 'journal-fail-closed'),
            registryDir  = path.join(tempRoot, 'registry-fail-closed'),
            subjectAOp   = {...SUBJECT_A, providerUsername: 'seat-a-login'},
            preRekeySnap = makeSnapshot({
                revision: 1,
                subjects: [
                    makeSubjectRecord({
                        incarnation       : 'inc-a-1',
                        membershipRevision: 1,
                        planeRevision     : 1,
                        seatId            : 'seat-a',
                        subject           : SUBJECT_A,
                        until             : null
                    })
                ]
            }),
            postRekeySnap = makeSnapshot({
                revision: 2,
                subjects: [
                    makeSubjectRecord({
                        currentSeatId     : 'seat-a-v2',
                        incarnation       : 'inc-a-1',
                        membershipRevision: 2,
                        planeRevision     : 2,
                        seatId            : 'seat-a',
                        subject           : SUBJECT_A,
                        until             : null
                    })
                ]
            }),
            postRetireSnap = makeSnapshot({
                revision: 3,
                subjects: [
                    makeSubjectRecord({
                        currentSeatId     : 'seat-a-v2',
                        incarnation       : 'inc-a-1',
                        membershipRevision: 3,
                        planeRevision     : 3,
                        seatId            : 'seat-a',
                        subject           : SUBJECT_A,
                        until             : 1_700_000_030_000
                    })
                ]
            });

        fs.mkdirSync(registryDir, {recursive: true, mode: 0o700});
        writePublicationJournal(journalDir);
        fs.chmodSync(journalDir, 0o700);

        const obsMap  = new Map();
        const journal = openFamilyPublicationJournal({
            directory                 : journalDir,
            issuer                    : FIXTURE_ISSUER,
            readPublicationObservation: async ({operationId}) => obsMap.get(operationId) ?? fixtureObservation(0),
            target                    : FIXTURE_TARGET
        });

        // 1. Absent journal or absent registry MUST return unavailable (never admitted)
        const noJournalReader = createAdmittedBindingReader({
            journal     : null,
            readSnapshot: async () => ({snapshot: preRekeySnap, state: 'available'}),
            registry    : {getPendingRemovals: () => [], getPublicationTransitions: () => []},
            target      : FIXTURE_TARGET
        });
        expect(await noJournalReader.readAdmittedBinding({seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            binding: null, code: 'journal-unavailable', status: 'unavailable'
        });

        const noRegistryReader = createAdmittedBindingReader({
            journal,
            readSnapshot: async () => ({snapshot: preRekeySnap, state: 'available'}),
            registry    : null,
            target      : FIXTURE_TARGET
        });
        expect(await noRegistryReader.readAdmittedBinding({seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            binding: null, code: 'registry-unavailable', status: 'unavailable'
        });

        // 2. Real FleetRegistryService preserves registry-unavailable on corrupt/malformed/vanished registry.json
        FleetRegistryService.dataDir                = registryDir;
        FleetRegistryService.loadedDir              = null;
        FleetRegistryService.agents                 = new Map();
        FleetRegistryService.pendingRemovals        = [];
        FleetRegistryService.publicationTransitions = [];
        FleetRegistryService.registryUnreadable     = null;

        const realRegReader = createAdmittedBindingReader({
            journal,
            readSnapshot: async () => ({snapshot: preRekeySnap, state: 'available'}),
            registry    : FleetRegistryService,
            target      : FIXTURE_TARGET
        });

        const regFile = path.join(registryDir, 'registry.json');
        fs.writeFileSync(regFile, '{corrupt-registry-json', 'utf8');
        expect(FleetRegistryService.readPublicationPendingState()).toMatchObject({code: 'registry-unavailable', state: 'unavailable'});
        expect(await realRegReader.readAdmittedBinding({seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            binding: null, code: 'registry-unavailable', status: 'unavailable'
        });

        fs.writeFileSync(regFile, JSON.stringify({agents: {}, publicationTransitions: 'not-an-array'}), 'utf8');
        expect(FleetRegistryService.readPublicationPendingState()).toMatchObject({code: 'registry-unavailable', state: 'unavailable'});
        expect(await realRegReader.readAdmittedBinding({seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            binding: null, code: 'registry-unavailable', status: 'unavailable'
        });

        fs.writeFileSync(regFile, JSON.stringify({agents: {'seat-a': {id: 'seat-a'}}}), 'utf8');
        FleetRegistryService.loadedDir = null;
        expect(await realRegReader.readAdmittedBinding({seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            seatId: 'seat-a', status: 'admitted'
        });

        // Vanished registry.json beneath active loaded seats fails closed
        fs.unlinkSync(regFile);
        expect(FleetRegistryService.readPublicationPendingState()).toMatchObject({code: 'registry-unavailable', state: 'unavailable'});
        expect(await realRegReader.readAdmittedBinding({seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            binding: null, code: 'registry-unavailable', status: 'unavailable'
        });

        // 3. Historical accepted journal receipt MUST NOT drop restriction before current qualified MC snapshot reflects it
        const preparedBase = await journal.prepareBaseline({
            capture        : accept => accept([{incarnation: 'inc-a-1', seatId: 'seat-a', subject: subjectAOp}]),
            expectedLineage: fixtureLineage()
        });
        journal.recordDispatch(preparedBase.operation.operationId);
        obsMap.set(preparedBase.operation.operationId, fixtureObservation(1, {
            digest     : preparedBase.digest,
            operationId: preparedBase.operation.operationId,
            result     : {
                admissionId       : null,
                admissionRevision : null,
                admittedAt        : 1_700_000_000_500,
                bindingIds        : [familyMembershipKey({incarnation: 'inc-a-1', planeId: FIXTURE_TARGET.planeId, subject: SUBJECT_A})],
                kind              : 'baseline',
                membershipRevision: null,
                operationId       : preparedBase.operation.operationId,
                revision          : 1
            },
            state: 'found'
        }));
        expect((await journal.reconcile(preparedBase.operation.operationId, fixtureLineage())).state).toBe('accepted');

        // Rekey seat-a -> seat-a-v2 reconciled as 'accepted' in journal, with matching registry transition
        const rekeyPrep = journal.prepare({
            operation: {
                binding                   : {incarnation: 'inc-a-1', seatId: 'seat-a', subject: subjectAOp},
                effectiveAt               : 1_700_000_010_000,
                expectedAdmissionRevision : 0,
                expectedMembershipRevision: 1,
                kind                      : 'rekey',
                newSeatId                 : 'seat-a-v2',
                operationId               : 'op-rekey-a-accepted'
            }
        });
        journal.recordDispatch('op-rekey-a-accepted');
        obsMap.set('op-rekey-a-accepted', fixtureObservation(2, {
            digest     : rekeyPrep.digest,
            operationId: 'op-rekey-a-accepted',
            result     : {
                admissionId       : null,
                admissionRevision : 0,
                admittedAt        : 1_700_000_010_500,
                bindingIds        : [familyMembershipKey({incarnation: 'inc-a-1', planeId: FIXTURE_TARGET.planeId, subject: SUBJECT_A})],
                kind              : 'rekey',
                membershipRevision: 2,
                operationId       : 'op-rekey-a-accepted',
                revision          : 2
            },
            state: 'found'
        }));
        expect((await journal.reconcile('op-rekey-a-accepted', fixtureLineage())).state).toBe('accepted');

        let currentSnap    = preRekeySnap;
        let regTransitions = [{
            effectiveAt        : 1_700_000_010_000,
            id                 : 'tr-rekey-1',
            incarnation        : 'inc-a-1',
            kind               : 'rekey',
            newSeatId          : 'seat-a-v2',
            retainedOperationId: 'op-rekey-a-accepted',
            seatId             : 'seat-a',
            subject            : subjectAOp
        }];
        const snapshotJoinReader = createAdmittedBindingReader({
            journal,
            readSnapshot: async () => ({snapshot: currentSnap, state: 'available'}),
            registry    : {
                getPendingRemovals       : () => [],
                getPublicationTransitions: () => regTransitions
            },
            target: FIXTURE_TARGET
        });

        // While MC snapshot still reports seat-a (pre-rekey), accepted journal receipt stays pending-replacement
        expect(await snapshotJoinReader.readAdmittedBinding({seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            code   : 'pending-replacement',
            pending: {incarnation: 'inc-a-1', operationId: 'op-rekey-a-accepted', operationKind: 'rekey', phase: 'unobserved-in-snapshot', seatId: 'seat-a-v2'},
            status : 'pending'
        });
        expect(await snapshotJoinReader.readAdmittedBinding({seatId: 'seat-a-v2', target: FIXTURE_TARGET})).toMatchObject({
            code   : 'pending-replacement',
            pending: {incarnation: 'inc-a-1', operationId: 'op-rekey-a-accepted', operationKind: 'rekey', phase: 'unobserved-in-snapshot', seatId: 'seat-a-v2'},
            status : 'pending'
        });

        // Once current qualified MC snapshot reflects seat-a-v2, rekey clears cleanly to admitted
        currentSnap = postRekeySnap;
        expect(await snapshotJoinReader.readAdmittedBinding({incarnation: 'inc-a-1', seatId: 'seat-a-v2', target: FIXTURE_TARGET})).toMatchObject({
            binding: {incarnation: 'inc-a-1', seatId: 'seat-a-v2'},
            status : 'admitted'
        });

        // Now record an accepted retire receipt in journal while MC snapshot STILL shows seat-a-v2 active
        const retirePrep = journal.prepare({
            operation: {
                binding                   : {incarnation: 'inc-a-1', seatId: 'seat-a-v2', subject: subjectAOp},
                effectiveAt               : 1_700_000_020_000,
                expectedAdmissionRevision : 0,
                expectedMembershipRevision: 2,
                kind                      : 'retire',
                operationId               : 'op-retire-a-accepted',
                removal                   : {completedAt: 1_700_000_020_000, operationId: 'rem-a-accepted', outcome: 'removed'}
            }
        });
        journal.recordDispatch('op-retire-a-accepted');
        obsMap.set('op-retire-a-accepted', fixtureObservation(3, {
            digest     : retirePrep.digest,
            operationId: 'op-retire-a-accepted',
            result     : {
                admissionId       : null,
                admissionRevision : 0,
                admittedAt        : 1_700_000_020_500,
                bindingIds        : [familyMembershipKey({incarnation: 'inc-a-1', planeId: FIXTURE_TARGET.planeId, subject: SUBJECT_A})],
                kind              : 'retire',
                membershipRevision: 3,
                operationId       : 'op-retire-a-accepted',
                revision          : 3
            },
            state: 'found'
        }));
        expect((await journal.reconcile('op-retire-a-accepted', fixtureLineage())).state).toBe('accepted');

        regTransitions = [
            ...regTransitions,
            {
                effectiveAt        : 1_700_000_020_000,
                id                 : 'tr-retire-1',
                incarnation        : 'inc-a-1',
                kind               : 'retire',
                removal            : {completedAt: 1_700_000_020_000, operationId: 'rem-a-accepted', outcome: 'removed'},
                retainedOperationId: 'op-retire-a-accepted',
                seatId             : 'seat-a-v2',
                subject            : subjectAOp
            }
        ];

        // While MC snapshot still shows inc-a-1 active, accepted retire receipt stays pending-retirement (never admitted)
        expect(await snapshotJoinReader.readAdmittedBinding({incarnation: 'inc-a-1', seatId: 'seat-a-v2', target: FIXTURE_TARGET})).toMatchObject({
            code   : 'pending-retirement',
            pending: {incarnation: 'inc-a-1', operationId: 'op-retire-a-accepted', operationKind: 'retire', phase: 'unobserved-in-snapshot', removalId: 'rem-a-accepted'},
            status : 'pending'
        });

        // Once current qualified MC snapshot reflects retirement, seat-a-v2 is refused as binding-retired
        currentSnap = postRetireSnap;
        expect(await snapshotJoinReader.readAdmittedBinding({incarnation: 'inc-a-1', seatId: 'seat-a-v2', target: FIXTURE_TARGET})).toMatchObject({
            binding: null, code: 'binding-retired', pending: null, status: 'refused'
        });
    });

    test('keeps rekey cycles (A -> B -> A) and unaccepted rekeys pending until the qualified MC snapshot proves the target membershipRevision', async () => {
        const
            journalDir = path.join(tempRoot, 'journal-rekey-cycle'),
            subjectAOp = {...SUBJECT_A, providerUsername: 'seat-a-login'},
            rev1SnapA  = makeSnapshot({
                revision: 1,
                subjects: [
                    makeSubjectRecord({
                        currentSeatId     : 'seat-a',
                        incarnation       : 'inc-a-1',
                        membershipRevision: 1,
                        planeRevision     : 1,
                        seatId            : 'seat-a',
                        subject           : SUBJECT_A,
                        until             : null
                    })
                ]
            }),
            rev2SnapB  = makeSnapshot({
                revision: 2,
                subjects: [
                    makeSubjectRecord({
                        currentSeatId     : 'seat-b',
                        incarnation       : 'inc-a-1',
                        membershipRevision: 2,
                        planeRevision     : 2,
                        seatId            : 'seat-a',
                        subject           : SUBJECT_A,
                        until             : null
                    })
                ]
            }),
            rev3SnapA  = makeSnapshot({
                revision: 3,
                subjects: [
                    makeSubjectRecord({
                        currentSeatId     : 'seat-a',
                        incarnation       : 'inc-a-1',
                        membershipRevision: 3,
                        planeRevision     : 3,
                        seatId            : 'seat-a',
                        subject           : SUBJECT_A,
                        until             : null
                    })
                ]
            });

        writePublicationJournal(journalDir);
        fs.chmodSync(journalDir, 0o700);

        const obsMap  = new Map();
        const journal = openFamilyPublicationJournal({
            directory                 : journalDir,
            issuer                    : FIXTURE_ISSUER,
            readPublicationObservation: async ({operationId}) => obsMap.get(operationId) ?? fixtureObservation(0),
            target                    : FIXTURE_TARGET
        });

        const preparedBase = await journal.prepareBaseline({
            capture        : accept => accept([{incarnation: 'inc-a-1', seatId: 'seat-a', subject: subjectAOp}]),
            expectedLineage: fixtureLineage()
        });
        journal.recordDispatch(preparedBase.operation.operationId);
        obsMap.set(preparedBase.operation.operationId, fixtureObservation(1, {
            digest     : preparedBase.digest,
            operationId: preparedBase.operation.operationId,
            result     : {
                admissionId       : null,
                admissionRevision : null,
                admittedAt        : 1_700_000_000_500,
                bindingIds        : [familyMembershipKey({incarnation: 'inc-a-1', planeId: FIXTURE_TARGET.planeId, subject: SUBJECT_A})],
                kind              : 'baseline',
                membershipRevision: null,
                operationId       : preparedBase.operation.operationId,
                revision          : 1
            },
            state: 'found'
        }));
        expect((await journal.reconcile(preparedBase.operation.operationId, fixtureLineage())).state).toBe('accepted');

        let currentSnap    = rev1SnapA;
        let regTransitions = [
            {
                effectiveAt        : 1_700_000_010_000,
                id                 : 'tr-cycle-1',
                incarnation        : 'inc-a-1',
                kind               : 'rekey',
                newSeatId          : 'seat-b',
                retainedOperationId: null,
                seatId             : 'seat-a',
                subject            : subjectAOp
            },
            {
                effectiveAt        : 1_700_000_020_000,
                id                 : 'tr-cycle-2',
                incarnation        : 'inc-a-1',
                kind               : 'rekey',
                newSeatId          : 'seat-a',
                retainedOperationId: null,
                seatId             : 'seat-b',
                subject            : subjectAOp
            }
        ];

        const reader = createAdmittedBindingReader({
            journal,
            readSnapshot: async () => ({snapshot: currentSnap, state: 'available'}),
            registry    : {
                getPendingRemovals       : () => [],
                getPublicationTransitions: () => regTransitions
            },
            target: FIXTURE_TARGET
        });

        // 1. Unretained A -> B -> A cycle MUST NOT clear just because rev-1 snapshot still names seat-a
        expect(await reader.readAdmittedBinding({incarnation: 'inc-a-1', seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            code   : 'pending-replacement',
            pending: {incarnation: 'inc-a-1', operationKind: 'rekey', phase: 'unretained', seatId: 'seat-b'},
            status : 'pending'
        });

        // 2. Retain first rekey (seat-a -> seat-b, rev 1 -> 2) as prepared (unaccepted): even if snapshot reaches rev 3 with seat-a, an unaccepted rekey never clears
        const rekey1 = journal.prepare({
            operation: {
                binding                   : {incarnation: 'inc-a-1', seatId: 'seat-a', subject: subjectAOp},
                effectiveAt               : 1_700_000_010_000,
                expectedAdmissionRevision : 0,
                expectedMembershipRevision: 1,
                kind                      : 'rekey',
                newSeatId                 : 'seat-b',
                operationId               : 'op-rekey-cycle-1'
            }
        });
        regTransitions[0] = {...regTransitions[0], retainedOperationId: 'op-rekey-cycle-1'};
        currentSnap = rev3SnapA;
        expect(await reader.readAdmittedBinding({incarnation: 'inc-a-1', seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            code   : 'pending-replacement',
            pending: {incarnation: 'inc-a-1', operationId: 'op-rekey-cycle-1', operationKind: 'rekey', phase: 'prepared', seatId: 'seat-b'},
            status : 'pending'
        });

        // 3. Accept BOTH cycle steps in journal: A -> B (expectedRev 1 -> 2) and B -> A (expectedRev 2 -> 3)
        journal.recordDispatch('op-rekey-cycle-1');
        obsMap.set('op-rekey-cycle-1', fixtureObservation(2, {
            digest     : rekey1.digest,
            operationId: 'op-rekey-cycle-1',
            result     : {
                admissionId       : null,
                admissionRevision : 0,
                admittedAt        : 1_700_000_010_500,
                bindingIds        : [familyMembershipKey({incarnation: 'inc-a-1', planeId: FIXTURE_TARGET.planeId, subject: SUBJECT_A})],
                kind              : 'rekey',
                membershipRevision: 2,
                operationId       : 'op-rekey-cycle-1',
                revision          : 2
            },
            state: 'found'
        }));
        expect((await journal.reconcile('op-rekey-cycle-1', fixtureLineage())).state).toBe('accepted');

        const rekey2 = journal.prepare({
            operation: {
                binding                   : {incarnation: 'inc-a-1', seatId: 'seat-b', subject: subjectAOp},
                effectiveAt               : 1_700_000_020_000,
                expectedAdmissionRevision : 0,
                expectedMembershipRevision: 2,
                kind                      : 'rekey',
                newSeatId                 : 'seat-a',
                operationId               : 'op-rekey-cycle-2'
            }
        });
        journal.recordDispatch('op-rekey-cycle-2');
        obsMap.set('op-rekey-cycle-2', fixtureObservation(3, {
            digest     : rekey2.digest,
            operationId: 'op-rekey-cycle-2',
            result     : {
                admissionId       : null,
                admissionRevision : 0,
                admittedAt        : 1_700_000_020_500,
                bindingIds        : [familyMembershipKey({incarnation: 'inc-a-1', planeId: FIXTURE_TARGET.planeId, subject: SUBJECT_A})],
                kind              : 'rekey',
                membershipRevision: 3,
                operationId       : 'op-rekey-cycle-2',
                revision          : 3
            },
            state: 'found'
        }));
        expect((await journal.reconcile('op-rekey-cycle-2', fixtureLineage())).state).toBe('accepted');
        regTransitions[1] = {...regTransitions[1], retainedOperationId: 'op-rekey-cycle-2'};

        // 3a. Stale rev-1 snapshot (seat-a) stays pending-replacement even though currentSeatId matches the second rekey newSeatId ('seat-a')
        currentSnap = rev1SnapA;
        expect(await reader.readAdmittedBinding({incarnation: 'inc-a-1', seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            code   : 'pending-replacement',
            pending: {incarnation: 'inc-a-1', operationId: 'op-rekey-cycle-1', operationKind: 'rekey', phase: 'unobserved-in-snapshot', seatId: 'seat-b'},
            status : 'pending'
        });

        // 3b. Intermediate rev-2 snapshot (seat-b) reflects the first rekey, while the second rekey (targetRev 3) stays pending-replacement
        currentSnap = rev2SnapB;
        expect(await reader.readAdmittedBinding({incarnation: 'inc-a-1', seatId: 'seat-b', target: FIXTURE_TARGET})).toMatchObject({
            code   : 'pending-replacement',
            pending: {incarnation: 'inc-a-1', operationId: 'op-rekey-cycle-2', operationKind: 'rekey', phase: 'unobserved-in-snapshot', seatId: 'seat-a'},
            status : 'pending'
        });
        expect(await reader.readAdmittedBinding({incarnation: 'inc-a-1', seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            code   : 'pending-replacement',
            pending: {incarnation: 'inc-a-1', operationId: 'op-rekey-cycle-2', operationKind: 'rekey', phase: 'unobserved-in-snapshot', seatId: 'seat-a'},
            status : 'pending'
        });

        // 3c. Current rev-3 snapshot (seat-a) proves both accepted rekeys are reflected -> clears cleanly to admitted
        currentSnap = rev3SnapA;
        expect(await reader.readAdmittedBinding({incarnation: 'inc-a-1', seatId: 'seat-a', target: FIXTURE_TARGET})).toMatchObject({
            binding: {admittedMembershipRevision: 3, incarnation: 'inc-a-1', seatId: 'seat-a'},
            pending: null,
            status : 'admitted'
        });
    });
});

/**
 * @summary Builds the self-contained child-process script that exercises the complete real
 * Memory Core and Fleet family-publication source stack together: two-phase verifier-first
 * class-9 provisioning, real SQLite Memory Core (`consumeIdentityPublicationBoot`,
 * `installIdentityFoundingSource`, `admitIdentityPublication`, `readIdentityPublicationSnapshot`,
 * `readIdentityPublicationLineage`) behind real MC HTTP `AuthService` + MCP Streamable HTTP tools,
 * real composed `startFleetServer` (`familyPublication` coordinator + `FleetRegistryService` +
 * `openFamilyPublicationJournal` + `createFamilyPublicationIssuer` + `wireManualFamilyActHandler` +
 * `wireAdmittedBindingReader`), real `createPlaneFleetClient.readAdmittedBinding`, real
 * `createAdmittedFamilyResolver`, full 128-seat supported census, manual confirm/correct wire,
 * rekey/retire/bind lifecycle, missing-journal and whole-capture overflow/invalid-entry refusals,
 * and secret-free output/log/journal verification.
 */
function jointWitnessScript(root) {
    return `
        import assert from 'node:assert/strict';
        import {spawnSync} from 'node:child_process';
        import fs from 'node:fs';
        import fsPromises from 'node:fs/promises';
        import http from 'node:http';
        import path from 'node:path';
        import {fileURLToPath} from 'node:url';
        import Database from 'better-sqlite3';
        import * as yaml from 'js-yaml';

        // This single-process witness intentionally cycles Server.prototype.boot across multiple planes/phases.
        process.setMaxListeners(32);

        const rootUrl = ${JSON.stringify(rootUrl)};
        const repoRootPath = fileURLToPath(rootUrl);
        const workRoot = ${JSON.stringify(root)};
        const url = rel => new URL(rel, rootUrl).href;

        const {createCompositionNoop, installIdentityPublicationCompositionHooks} = await import(url('test/playwright/unit/ai/mcp/server/memory-core/fixtures/identityPublicationCompositionFixture.mjs'));
        await import('neo.mjs/src/Neo.mjs');
        await import('neo.mjs/src/core/_export.mjs');

        const RequestContextService = (await import(url('ai/mcp/server/shared/services/RequestContextService.mjs'))).default;
        const {stringifyCanonicalJson: canonical} = await import(url('ai/services/shared/canonicalJson.mjs'));
        const {IDENTITY_PUBLICATION_LIMITS} = await import(url('ai/services/shared/identityPublicationOperation.mjs'));
        const {compileFoundingFamilySeed} = await import(url('ai/graph/identityFoundingSeed.mjs'));
        const {consumeIdentityPublicationBoot, readIdentityPublicationLineage} = await import(url('ai/services/memory-core/helpers/identityPublicationLineage.mjs'));
        const {admitIdentityPublication, readIdentityPublicationSnapshot} = await import(url('ai/services/memory-core/helpers/identityPublicationAdmission.mjs'));
        const {installIdentityFoundingSource} = await import(url('ai/services/memory-core/helpers/identityFoundingStorage.mjs'));
        const {createAdmittedFamilyResolver} = await import(url('ai/services/graph/admittedFamilyResolution.mjs'));
        const {hostLayout} = await import(url('ai/scripts/setup/firstRun.mjs'));
        const {RECIPE_VERSION} = await import(url('ai/services/fleet/firstRunRecipe.mjs'));
        const {provisionPublicationInSetup} = await import(url('ai/services/fleet/setupOrchestration.mjs'));
        const {createSetupRecord, setupRecordPath} = await import(url('ai/services/fleet/setupRunRecord.mjs'));
        const {createHost, persistSetupRecord, recordConsent} = await import(url('ai/services/fleet/hostEffects.mjs'));
        const {createFleetWireRequest} = await import(url('src/fleet/contract/wire.mjs'));
        const {dispatchFleetRequest} = await import(url('ai/services/fleet/dispatchFleetRequest.mjs'));

        const PLANE_BEARER = 'ghp' + '_planeBearerSecretToken0123456789abcdef';
        const OPERATOR_A_PAT = 'ghp' + '_operatorAPatSecretToken0123456789abcdef';
        const OPERATOR_B_PAT = 'ghp' + '_operatorBPatSecretToken0123456789abcdef';
        const SEAT_PAT_PREFIX = 'ghp' + '_seatPatSecretValue_';
        const CAPTURED_LOGS = [];
        const quietLogger = {
            info : msg => CAPTURED_LOGS.push(String(msg)),
            warn : msg => CAPTURED_LOGS.push(String(msg)),
            error: msg => CAPTURED_LOGS.push(String(msg))
        };

        const deferred = () => {
            let resolve;
            const promise = new Promise(done => { resolve = done; });
            return {promise, resolve};
        };

        const target = {planeId: 'joint-witness-plane', dataRoot: path.join(workRoot, 'plane-data')};
        fs.mkdirSync(target.dataRoot, {recursive: true, mode: 0o700});

        let db = new Database(':memory:');
        const initSchema = database => {
            database.exec('CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL); CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, target TEXT, type TEXT, data TEXT NOT NULL);');
        };
        initSchema(db);

        const seed = compileFoundingFamilySeed({
            identities: [{id: '@founder', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'claude'}}],
            subjects  : [{identityKey: '@founder', subject: {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '900001'}}]
        });
        const foundingText = canonical({sourceRevision: 'joint-witness-rev-1', seed});

        const mcConfig = {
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
                githubApiBaseUrl       : 'https://api.github.com',
                patCacheTtlSeconds     : 60,
                patStaleGraceSeconds   : 0,
                patDiskCachePath       : '',
                patValidationTimeoutMs : 5000,
                allowedUsers           : [],
                pinFirstProviderSubject: false,
                host                   : null,
                issuerUrl              : null,
                trustProxyIdentity     : false
            }
        };

        const noop = createCompositionNoop();
        const health = new Proxy({
            recordStartupDependency: () => undefined,
            ensureHealthy          : () => {throw new Error('fixture embedder unavailable');}
        }, {get: (obj, prop) => obj[prop] ?? noop[prop]});
        const graph = new Proxy({
            async ready() {},
            consumeIdentityPublicationBoot: (text, resolvedTarget) => consumeIdentityPublicationBoot(db, text, resolvedTarget),
            installIdentityFoundingSource : options => installIdentityFoundingSource(db, options),
            admitIdentityPublication      : (token, options) => admitIdentityPublication(db, token, options),
            readIdentityPublicationSnapshot: options => readIdentityPublicationSnapshot(db, options),
            readIdentityPublicationLineage : (text, resolvedTarget) => readIdentityPublicationLineage(db, text, resolvedTarget)
        }, {get: (obj, prop) => obj[prop] ?? noop[prop]});
        const memory = new Proxy({addMemory: async () => ({ok: true})}, {get: (obj, prop) => obj[prop] ?? noop[prop]});
        const permissions = new Proxy({listPermissions: async () => ({identity: '@' + RequestContextService.getUserId()})},
            {get: (obj, prop) => obj[prop] ?? noop[prop]});

        const serverUrl = url('ai/mcp/server/memory-core/Server.mjs');
        const hooks = installIdentityPublicationCompositionHooks({
            config: mcConfig, graph, health, logger: quietLogger, memory, noop, permissions, rootUrl
        });

        // Fixture forge identity map: operator A, operator B, plane viewer, and 130 unique seat subjects
        const forgeUsersByToken = new Map([
            [PLANE_BEARER,   {id: 1000, login: 'plane-viewer'}],
            [OPERATOR_A_PAT, {id: 1001, login: 'operator-a'}],
            [OPERATOR_B_PAT, {id: 1002, login: 'operator-b'}]
        ]);
        for (let i = 1; i <= 130; i++) {
            forgeUsersByToken.set(SEAT_PAT_PREFIX + i, {id: 50000 + i, login: 'seat-login-' + i});
        }

        let publicationGate = null;
        const armPublicationGate = () => {
            publicationGate = {entered: deferred(), release: deferred()};
            return publicationGate;
        };

        const actualFetch = globalThis.fetch;
        const forgeFetch = async (input, options = {}) => {
            const addr = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
            if (addr.href === 'https://api.github.com/user') {
                const auth  = options.headers?.Authorization ?? options.headers?.authorization ?? '';
                const token = String(auth).replace(/^Bearer\\s+/i, '');
                const user  = forgeUsersByToken.get(token);
                return user
                    ? new Response(JSON.stringify(user), {status: 200, headers: {'content-type': 'application/json'}})
                    : new Response(JSON.stringify({message: 'Bad credentials'}), {status: 401});
            }
            assert.equal(addr.hostname, '127.0.0.1');
            if (publicationGate && addr.pathname.endsWith('/identity/family-publications') &&
                String(options.method ?? 'GET').toUpperCase() === 'POST') {
                const gate = publicationGate;
                publicationGate = null;
                gate.entered.resolve();
                await gate.release.promise;
            }
            return actualFetch(input, options);
        };
        globalThis.fetch = forgeFetch;

        const Server = (await import(serverUrl)).default;
        const TransportService = (await import(url('ai/mcp/server/shared/services/TransportService.mjs'))).default;
        const FleetControlBridge = (await import(url('ai/services/fleet/FleetControlBridge.mjs'))).default;
        const FleetManager = (await import(url('ai/services/fleet/FleetManager.mjs'))).default;
        const FleetRegistryService = (await import(url('ai/services/fleet/FleetRegistryService.mjs'))).default;
        const ForgeConnectionRegistryService = (await import(url('ai/services/fleet/ForgeConnectionRegistryService.mjs'))).default;
        const SeatOperatorRegistryService = (await import(url('ai/services/fleet/SeatOperatorRegistryService.mjs'))).default;
        const {startFleetServer} = await import(url('ai/services/fleet/fleetServer.mjs'));
        const {createPlaneFleetClient} = await import(url('ai/services/fleet/planeFleetClient.mjs'));
        const {createIdentityPublicationClient} = await import(url('ai/services/shared/identityPublicationClient.mjs'));

        class ComposedWitnessServer extends Server {
            static config = {className: 'Test.Unit.MemoryCore.JointFamilyWitnessMcServer'};
            async boot() {}
            startHeapObservation() {}
            startResolvedConfigReport() {}
        }
        Neo.setupClass(ComposedWitnessServer);

        let mcServerInstance = null, currentMcPort = 0;
        const bootMc = async (bootJson, founding = bootJson ? foundingText : null) => {
            for (const mcp of TransportService.mcpServers.values()) await mcp.close();
            await mcServerInstance?.mcpServer?.close();
            if (TransportService.httpServer?.listening) {
                await new Promise(resolve => TransportService.httpServer.close(resolve));
            }
            TransportService.httpServer = null;
            TransportService.transports.clear();
            TransportService.mcpServers.clear();
            mcServerInstance?.destroy();
            mcServerInstance = Neo.create(ComposedWitnessServer);
            await mcServerInstance.ready();
            Object.assign(mcServerInstance, {
                aiConfig                  : mcConfig,
                buildRequestContext       : async auth => ({userId: auth.userId, username: auth.username}),
                getPlaneMembers           : () => [{default: target.dataRoot + '/graph.sqlite', path: 'storagePaths.graph', resolved: target.dataRoot + '/graph.sqlite'}],
                loadCustomConfig          : async () => {
                    mcConfig.identityPublicationBoot     = bootJson;
                    mcConfig.identityPublicationFounding = founding;
                },
                logger                    : quietLogger,
                logSiblingConcurrency() {},
                runHealthcheckAndLogStatus: async () => {}
            });
            await Server.prototype.boot.call(mcServerInstance);
            await mcServerInstance.identityPublicationStartup;
            currentMcPort = TransportService.httpServer.address().port;
        };

        // Ingress proxy mapping /mc/* -> real MC HTTP server on currentMcPort
        const ingress = http.createServer((req, res) => {
            const targetPath = req.url.replace(/^\\/mc/, '') || '/';
            const proxy = http.request({
                hostname: '127.0.0.1',
                port    : currentMcPort,
                path    : targetPath,
                method  : req.method,
                headers : {...req.headers, host: '127.0.0.1:' + currentMcPort}
            }, up => {
                res.writeHead(up.statusCode, up.headers);
                up.pipe(res);
            });
            proxy.on('error', err => { res.statusCode = 502; res.end(err.message); });
            req.pipe(proxy);
        });
        await new Promise(resolve => ingress.listen(0, '127.0.0.1', resolve));
        const ingressBase = 'http://127.0.0.1:' + ingress.address().port;

        let fleetServer = null, overflowFleetServer = null, mcReadClient = null;
        try {
            const setupTarget = {...target, endpoint: ingressBase};
            const parseEnvLines = envText => Object.fromEntries(
                envText.split(/\\r?\\n/).filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
            );
            let setupTick = 0;

            // Verify the real Compose fleet-server definition pins NEO_FLEET_DATA_DIR to the fleet-data named volume
            const baseCompose = yaml.load(fs.readFileSync(path.join(repoRootPath, 'deploy/cloud/docker-compose.yml'), 'utf8'));
            const fleetComposeService = baseCompose.services['fleet-server'];
            assert.ok(fleetComposeService.environment.includes('NEO_FLEET_DATA_DIR=/app/.neo-ai-data/fleet'));
            assert.ok(fleetComposeService.volumes.includes('fleet-data:/app/.neo-ai-data/fleet'));
            const PUBLICATION_JOURNAL_CLI = 'ai/scripts/fleet/familyPublicationJournal.mjs';

            /**
             * Exercises the real hostLayout + provisionPublicationInSetup setup owner with NO manual
             * journalDirectory override: provisioning executes the real plane-local
             * ai/scripts/fleet/familyPublicationJournal.mjs CLI inside the fleet-server Compose service
             * against its mounted fleet-data volume (NEO_FLEET_DATA_DIR), distinct from host stateRoot.
             */
            const provisionPlaneViaSetup = async (stateRoot, fleetVolumeDir, runId) => {
                const setupLayout = hostLayout({homeDir: path.join(stateRoot, 'home'), stateRoot});
                const setupRoot   = path.join(stateRoot, 'setup');
                const patPath     = path.join(stateRoot, 'operator', 'plane-pat');
                const journalDir  = path.join(fleetVolumeDir, 'family-publication');
                const journalFile = path.join(journalDir, 'publication-intents.json');
                const sentinelFile = path.join(fleetVolumeDir, 'existing-fleet-sentinel.json');
                const sentinelBody = '{"preserved":true}\\n';

                fs.mkdirSync(setupRoot, {recursive: true, mode: 0o700});
                fs.mkdirSync(path.dirname(patPath), {recursive: true, mode: 0o700});
                fs.mkdirSync(setupLayout.secretsDir, {recursive: true, mode: 0o700});
                fs.mkdirSync(fleetVolumeDir, {recursive: true, mode: 0o700});
                fs.writeFileSync(sentinelFile, sentinelBody, {mode: 0o600});
                fs.writeFileSync(patPath, PLANE_BEARER + '\\n', {mode: 0o600});

                let stagedSignerHostFile = null;
                let reserveBootJson      = null;
                let activeBootJson       = null;
                let journalReadyAtBind   = false;
                const journalExecLog     = [];

                const setupHost = createHost({
                    fsModule: fsPromises,
                    now     : () => Date.now() + (++setupTick * 1000),
                    platform: () => 'darwin',
                    run     : async (command, args) => {
                        if (command === 'docker' && args[0] === 'compose' && args.includes('exec') && args.includes(PUBLICATION_JOURNAL_CLI)) {
                            const execIdx = args.indexOf('exec');
                            const cliIdx  = args.indexOf(PUBLICATION_JOURNAL_CLI);
                            assert.deepEqual(args.slice(execIdx, cliIdx + 1), ['exec', '-T', 'fleet-server', 'node', PUBLICATION_JOURNAL_CLI]);
                            const cliArgs = args.slice(cliIdx + 1);
                            journalExecLog.push(cliArgs);
                            const res = spawnSync(process.execPath, [path.join(repoRootPath, PUBLICATION_JOURNAL_CLI), ...cliArgs], {
                                encoding: 'utf8',
                                env     : {...process.env, NEO_FLEET_DATA_DIR: fleetVolumeDir},
                                timeout : 15_000
                            });
                            if (res.status !== 0) {
                                throw Object.assign(new Error('journal CLI exited ' + res.status), {stderr: res.stderr, stdout: res.stdout});
                            }
                            return {stderr: res.stderr, stdout: res.stdout};
                        }
                        if (command === 'docker' && args[0] === 'compose' && args.includes('up')) {
                            const envIdx    = args.indexOf('--env-file');
                            const envText   = await fsPromises.readFile(envIdx >= 0 ? args[envIdx + 1] : setupLayout.envFile, 'utf8');
                            const parsedEnv = parseEnvLines(envText);
                            const rawBoot   = parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT ?? null;
                            const bootJson  = rawBoot === 'null' ? null : rawBoot;
                            activeBootJson  = bootJson;
                            if (parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE) {
                                stagedSignerHostFile = parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE;
                                journalReadyAtBind   = fs.existsSync(journalFile);
                            } else if (bootJson) {
                                reserveBootJson = bootJson;
                            }
                            // the real Memory Core boots on the founding the setup carrier delivers, never out of band
                            await bootMc(bootJson, parsedEnv.NEO_IDENTITY_PUBLICATION_FOUNDING ?? null);
                        }
                        return {stdout: '', stderr: ''};
                    },
                    uid: () => typeof process.getuid === 'function' ? process.getuid() : 501
                });

                const recordPath = setupRecordPath(setupRoot, runId);
                let record = createSetupRecord({now: setupHost.now, recipeVersion: RECIPE_VERSION, runId, target: setupTarget});
                await persistSetupRecord(recordPath, record, setupHost);
                record = (await recordConsent({answer: 'local-small', host: setupHost, record, recordPath, stepId: 'preset'})).record;
                record = (await recordConsent({answer: patPath, host: setupHost, record, recordPath, stepId: 'plane-credential'})).record;
                record = (await recordConsent({answer: 'declined', host: setupHost, record, recordPath, stepId: 'desktop-wake'})).record;

                await bootMc(null);
                const readLineage = async () => readIdentityPublicationLineage(db, activeBootJson, target);
                const provResult  = await provisionPublicationInSetup({
                    founding    : foundingText,
                    host        : setupHost,
                    layout      : setupLayout,
                    readLineage,
                    readSnapshot: async () => readIdentityPublicationSnapshot(db, {bootText: activeBootJson, target}),
                    record,
                    recordPath,
                    setupRoot,
                    supported : true,
                    target    : setupTarget
                });

                assert.equal(provResult.state, 'bound', 'hostLayout + provisionPublicationInSetup must bind cleanly: ' + JSON.stringify(provResult));
                assert.equal(journalReadyAtBind, true, 'authorized setup provisioner must establish journal custody in fleet-data volume before phase-2 bind');
                assert.equal(fs.existsSync(path.join(stateRoot, 'fleet')), false, 'host stateRoot must not receive a divergent Fleet journal copy');
                assert.equal(fs.readFileSync(sentinelFile, 'utf8'), sentinelBody, 'existing Fleet volume data must survive untouched');
                assert.equal(journalExecLog.length, 1);
                assert.equal(journalExecLog[0][0], 'init');
                assert.ok(stagedSignerHostFile && fs.existsSync(stagedSignerHostFile));
                assert.ok(fs.existsSync(journalFile));
                assert.equal(fs.lstatSync(journalDir).mode & 0o777, 0o700);
                assert.equal(fs.lstatSync(journalFile).mode & 0o777, 0o600);

                return {
                    activeBootJson,
                    fleetVolumeDir,
                    journalDir,
                    journalExecLog,
                    journalFile,
                    layout: setupLayout,
                    provResult,
                    readLineage,
                    recordPath,
                    reserveBootJson,
                    setupHost,
                    setupRoot,
                    stagedSignerHostFile
                };
            };

            // === PHASE A: Real hostLayout + provisionPublicationInSetup initializes signer AND fleet-data volume journal ===
            const agentsDir = path.join(workRoot, 'agents-root');
            fs.mkdirSync(agentsDir, {recursive: true, mode: 0o700});
            const phaseASetup = await provisionPlaneViaSetup(
                path.join(workRoot, 'host-state'),
                path.join(workRoot, 'fleet-volume-a'),
                '11111111-1111-4111-8111-111111111111'
            );
            const {
                activeBootJson,
                fleetVolumeDir: fleetDir,
                journalExecLog: phaseAJournalExecLog,
                journalFile,
                layout: phaseALayout,
                provResult,
                readLineage: phaseAReadLineage,
                recordPath: phaseARecordPath,
                reserveBootJson,
                setupHost: phaseAHost,
                setupRoot: phaseASetupRoot,
                stagedSignerHostFile
            } = phaseASetup;

            const parsedSigner = JSON.parse(fs.readFileSync(stagedSignerHostFile, 'utf8'));
            assert.ok(typeof parsedSigner.privateKey === 'string' && parsedSigner.privateKey.length > 20);

            // === PHASE B: Real composed Fleet Server auto-advances 128-seat baseline on startup ===
            FleetManager.managedRoot = agentsDir;

            const resetFleetDataDir = dir => {
                ForgeConnectionRegistryService.dataDir = dir;
                const init = ForgeConnectionRegistryService.initialize({actor: 'joint-witness', apply: true});
                assert.equal(init.ok, true, 'forge connection registry init failed: ' + JSON.stringify(init));
                const reg = ForgeConnectionRegistryService.register({
                    actor       : 'joint-witness',
                    apply       : true,
                    authProvider: 'github',
                    endpoint    : 'https://api.github.com'
                });
                assert.equal(reg.ok, true, 'forge connection register failed: ' + JSON.stringify(reg));
                SeatOperatorRegistryService.dataDir = dir;
                FleetRegistryService.dataDir        = dir;
                FleetRegistryService.agents.clear();
                FleetRegistryService.pendingRemovals        = [];
                FleetRegistryService.publicationTransitions = [];
                FleetRegistryService.registryUnreadable     = null;
                FleetRegistryService.loadedDir              = null;
                return 'owner:' + reg.connectionId + ':1001';
            };
            const operatorAPrincipal = resetFleetDataDir(fleetDir);

            const makeFleetTree = (dataDir, signerPath) => ({
                allowedHosts : ['127.0.0.1', 'localhost'],
                auth         : {
                    allowedUsers            : [],
                    githubApiBaseUrl        : 'https://api.github.com',
                    host                    : null,
                    issuerUrl               : null,
                    mode                    : 'github-pat',
                    patCacheTtlSeconds      : 60,
                    patDiskCachePath        : '',
                    patStaleGraceSeconds    : 0,
                    patValidationTimeoutMs  : 5000,
                    pinFirstProviderSubject : false,
                    providerBootstrapPat    : '',
                    providerBootstrapPatFile: '',
                    trustProxyIdentity      : false
                },
                fleet        : {
                    admissionTokenFile           : '',
                    agentsRoot                   : agentsDir,
                    bearer                       : '',
                    bearerHandshake              : false,
                    cockpitOrigins               : ['http://127.0.0.1:8080'],
                    contentRoot                  : '',
                    dataDir,
                    identityPublicationSignerFile: signerPath,
                    openWorkWakes                : false,
                    planeAdmissionBearer         : '',
                    planeAdmissionBearerFile     : '',
                    planeBase                    : ingressBase,
                    planeBearer                  : PLANE_BEARER,
                    planeBearerClass             : '',
                    planeBearerFile              : '',
                    planeCredentialFd            : null,
                    planeInternalHosts           : ['127.0.0.1'],
                    port                         : 0,
                    signingKey                   : '',
                    viewerMcAuthorization        : '',
                    viewerMcAuthorizationFile    : '',
                    wakeReceiverBase             : '',
                    wakeReceiverManifestPath     : '',
                    wakeReceiverStateDir         : '',
                    wakeSelfBase                 : ''
                },
                mcpHttpHost  : '127.0.0.1',
                mcpListenHost: '127.0.0.1',
                orchestrator : {deploymentStateBridge: {maxSnapshotBytes: 262144, snapshotPath: '', staleAfterMs: 120000}},
                plane        : {dataRoot: target.dataRoot, id: target.planeId, standalone: false},
                publicUrl    : 'http://127.0.0.1:0/fleet'
            });

            const censusCap = IDENTITY_PUBLICATION_LIMITS.baselineBindings;
            assert.equal(censusCap, 128);

            for (let i = 1; i <= censusCap; i++) {
                FleetRegistryService.defineAgent({
                    credential    : SEAT_PAT_PREFIX + i,
                    forge         : 'github',
                    githubUsername: 'seat-login-' + i,
                    harnessType   : 'codex',
                    id            : 'seat-' + i
                }, {ownerPrincipal: operatorAPrincipal});
            }

            // Hold startup baseline POST mid-flight to witness real pre-baseline membership-unknown over HTTP
            const baselineGate = armPublicationGate();
            fleetServer = await startFleetServer({
                aiConfig          : makeFleetTree(fleetDir, stagedSignerHostFile),
                familyPublication : {fetchFn: forgeFetch},
                fetchImpl         : forgeFetch,
                host              : '127.0.0.1',
                logger            : quietLogger,
                planeGuard        : () => ({dataRoot: target.dataRoot, planeId: target.planeId}),
                port              : 0,
                resolveViewerClaim: async () => ({agentIdentityNodeId: '@plane-viewer'})
            });

            assert.ok(fleetServer.familyPublication, 'composed Fleet server must auto-wire server.familyPublication');
            const fleetBase   = 'http://127.0.0.1:' + fleetServer.address().port;
            const hostClientA = createPlaneFleetClient({baseUrl: fleetBase, credential: OPERATOR_A_PAT, fetchImpl: forgeFetch});

            await baselineGate.entered.promise;
            let loseNextConfirmReply = false, changeHostSelectionOnRead = false, replacementIncarnation = null, hostTarget = null;
            const host = {
                planeFleet: createPlaneFleetClient({
                    baseUrl: fleetBase,
                    credential: OPERATOR_A_PAT,
                    async fetchImpl(endpoint, init) {
                        const reply = await forgeFetch(endpoint, init);
                        if (loseNextConfirmReply && JSON.parse(init.body).method === 'confirmSeatFamily') {
                            loseNextConfirmReply = false;
                            await reply.json();
                            throw new Error('test dropped an already admitted reply');
                        }
                        if (changeHostSelectionOnRead && JSON.parse(init.body).method === 'fleetSeatFamilyDetail') {
                            replacementIncarnation = 'replacement-after-read';
                        }
                        return reply;
                    }
                }),
                getRegistry: () => ({getDefinition: id => {
                    const def = FleetRegistryService.getDefinition(id);
                    return def && {planeBindingIncarnation: replacementIncarnation ?? def.bindingIncarnation};
                }}),
                getManager: () => ({getLifecycleService: () => ({readStartBindingTarget: () => hostTarget})}),
                fleetSeatFamilyDetail: FleetControlBridge.fleetSeatFamilyDetail,
                confirmSeatFamily: FleetControlBridge.confirmSeatFamily,
                correctSeatFamily: FleetControlBridge.correctSeatFamily
            };
            const onHost = async (method, params) => (await dispatchFleetRequest(createFleetWireRequest(method, params), host)).result;
            const preBaselineDetail = await onHost('fleetSeatFamilyDetail', {seatId: 'seat-1'});
            assert.equal(preBaselineDetail.state, 'membership-unknown', JSON.stringify(preBaselineDetail));
            assert.equal(preBaselineDetail.canConfirm, false);
            const preBaselineChooser = await onHost('fleetSeatFamilyDetail', {seatId: 'seat-1', includeKnownFamilies: true});
            assert.equal(preBaselineChooser.state, 'membership-unknown');
            assert.equal(Object.hasOwn(preBaselineChooser, 'knownFamilies'), false);

            const preBaselineRead = await hostClientA.readAdmittedBinding({seatId: 'seat-1', target});
            assert.equal(preBaselineRead.status, 'unavailable');
            assert.equal(preBaselineRead.code, 'membership-unknown');

            // Release real startup baseline admission and await owner settlement (no manual ensureBaseline call)
            baselineGate.release.resolve();
            const startupOutcome = await fleetServer.familyPublication.whenSettled();
            const baselineOutcome = startupOutcome.baseline;
            assert.equal(baselineOutcome.state, 'accepted', 'startup 128-seat baseline must admit cleanly: ' + JSON.stringify(startupOutcome));
            assert.equal(baselineOutcome.receipt.revision, 1);
            assert.equal(baselineOutcome.receipt.bindingIds.length, 128);

            const seat1Def   = FleetRegistryService.getAgent('seat-1');
            const seat127Def = FleetRegistryService.getAgent('seat-127');
            const seat128Def = FleetRegistryService.getAgent('seat-128');

            // Verify authenticated host projection over real HTTP for seat-1
            const seat1Admitted = await hostClientA.readAdmittedBinding({
                incarnation    : seat1Def.bindingIncarnation,
                providerSubject: {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '50001'},
                seatId         : 'seat-1',
                target
            });
            assert.equal(seat1Admitted.status, 'admitted');
            assert.equal(seat1Admitted.binding.incarnation, seat1Def.bindingIncarnation);
            assert.equal(seat1Admitted.binding.admittedMembershipRevision, 1);
            assert.equal(seat1Admitted.binding.planeRevision, 1);

            // === PHASE C: Real typed manual confirm + correct over real HTTP /fleet ===
            const postWire = async (token, method, params) => {
                const res = await forgeFetch(fleetBase + '/fleet', {
                    body   : JSON.stringify(createFleetWireRequest(method, params)),
                    headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
                    method : 'POST'
                });
                return res.json();
            };

            const beforeConfirm = await onHost('fleetSeatFamilyDetail', {seatId: 'seat-1'});
            assert.equal(beforeConfirm.state, 'unconfirmed-seat', JSON.stringify(beforeConfirm));
            assert.equal(beforeConfirm.canConfirm, true);
            assert.equal(beforeConfirm.activeDeclaration, null);
            assert.deepEqual(beforeConfirm.target, target);
            assert.equal(Object.hasOwn(beforeConfirm, 'knownFamilies'), false);
            const chooser = await onHost('fleetSeatFamilyDetail', {seatId: 'seat-1', includeKnownFamilies: true});
            assert.equal(chooser.canConfirm, true);
            assert.ok(Array.isArray(chooser.knownFamilies));
            assert.equal(chooser.knownFamilyCount, chooser.knownFamilies.length);
            changeHostSelectionOnRead = true;
            const lateDetail = await onHost('fleetSeatFamilyDetail', {seatId: 'seat-1'});
            assert.equal(lateDetail.code, 'selection-changed');
            assert.equal(lateDetail.canConfirm, false);
            changeHostSelectionOnRead = false;
            replacementIncarnation = null;

            const hostClientB = createPlaneFleetClient({baseUrl: fleetBase, credential: OPERATOR_B_PAT, fetchImpl: forgeFetch});
            const query = {seatId: 'seat-1', incarnation: beforeConfirm.incarnation, target};
            assert.equal((await hostClientB.readSeatFamilyDetail(query)).canConfirm, false);

            const confirmParams = {
                selection       : beforeConfirm.selection,
                family          : 'gpt',
                model           : null,
                newFamily       : true,
                retryToken      : 'retry-confirm-seat-1',
                seatId          : 'seat-1',
                target,
                unattestedReason: 'operator-verified-without-bound-model'
            };

            // The same plane ID over different storage is a stale selection.
            const staleTarget = {...target, dataRoot: '/obsolete-family-plane'};
            hostTarget = staleTarget;
            const wrongDetail = await onHost('fleetSeatFamilyDetail', {seatId: 'seat-1', includeKnownFamilies: true});
            assert.equal(wrongDetail.code, 'target-mismatch');
            assert.deepEqual(wrongDetail.target, staleTarget);
            assert.equal(wrongDetail.selection, null);
            assert.equal(wrongDetail.canConfirm, false);
            assert.equal(Object.hasOwn(wrongDetail, 'knownFamilies'), false);
            const wrongConfirm = await onHost('confirmSeatFamily', {...confirmParams, target: staleTarget});
            assert.equal(wrongConfirm.status, 'refused');
            assert.equal(wrongConfirm.code, 'target-mismatch');
            assert.equal(wrongConfirm.operationId, null);
            hostTarget = null;

            // Non-owner Operator B is refused cleanly
            const nonOwnerConfirm = await postWire(OPERATOR_B_PAT, 'confirmSeatFamily', confirmParams);
            assert.equal(nonOwnerConfirm.ok, true);
            assert.equal(nonOwnerConfirm.result.status, 'refused');
            assert.equal(nonOwnerConfirm.result.code, 'other-operator');

            // The plane commits before the host loses its reply. The original intent still recovers.
            loseNextConfirmReply = true;
            const lost = await onHost('confirmSeatFamily', confirmParams);
            assert.equal(lost.status, 'unavailable', JSON.stringify(lost));
            const accepted = await onHost('confirmSeatFamily', confirmParams);
            const confirmRes = {result: accepted};
            assert.equal(confirmRes.result.status, 'accepted', JSON.stringify(confirmRes));
            assert.equal(confirmRes.result.receipt.kind, 'confirm');
            const firstAdmissionId = confirmRes.result.receipt.admissionId;
            assert.ok(firstAdmissionId);

            // Same-token retry recovers exact accepted receipt idempotently
            const confirmRetry = await postWire(OPERATOR_A_PAT, 'confirmSeatFamily', confirmParams);
            assert.equal(confirmRetry.result.status, 'accepted');
            assert.equal(confirmRetry.result.operationId, confirmRes.result.operationId);

            // Owner Operator A corrects seat-1 from gpt -> claude
            const afterConfirm = await onHost('fleetSeatFamilyDetail', {seatId: 'seat-1'});
            assert.equal(afterConfirm.classification.family, 'gpt');
            assert.equal(afterConfirm.activeDeclaration.canCorrect, true);
            const correct = {
                selection        : afterConfirm.selection,
                family           : 'claude',
                model            : null,
                newFamily        : false,
                reason           : 'verified-family-correction',
                retryToken       : 'retry-correct-seat-1',
                seatId           : 'seat-1',
                target,
                targetAdmissionId: firstAdmissionId,
                unattestedReason : 'operator-corrected-without-bound-model'
            };
            const wrongCorrection = await onHost('correctSeatFamily', {...correct, target: staleTarget});
            assert.equal(wrongCorrection.status, 'refused');
            assert.equal(wrongCorrection.code, 'target-mismatch');
            assert.equal(wrongCorrection.operationId, null);
            const staleCorrection = await onHost('correctSeatFamily', {...correct, selection: beforeConfirm.selection});
            assert.equal(staleCorrection.code, 'selection-changed');
            const correctRes = {result: await onHost('correctSeatFamily', correct)};
            assert.equal(correctRes.result.status, 'accepted');
            assert.equal(correctRes.result.receipt.kind, 'correct');
            const afterCorrect = await onHost('fleetSeatFamilyDetail', {seatId: 'seat-1'});
            assert.equal(afterCorrect.classification.family, 'claude');
            assert.equal(afterCorrect.activeDeclaration.family, 'gpt');
            assert.equal(afterCorrect.activeDeclaration.correction.family, 'claude');
            const otherSeatChooser = await onHost('fleetSeatFamilyDetail', {seatId: 'seat-2', includeKnownFamilies: true});
            assert.equal(otherSeatChooser.activeDeclaration, null);
            assert.deepEqual(otherSeatChooser.knownFamilies.filter(family => family === 'claude' || family === 'gpt'), ['claude', 'gpt']);
            assert.equal(Object.hasOwn(await hostClientB.readSeatFamilyDetail({...query, includeKnownFamilies: true}), 'knownFamilies'), false);
            assert.equal(afterCorrect.correctionHistory[0].targetAdmissionId, firstAdmissionId);
            assert.equal((await hostClientB.readSeatFamilyDetail(query)).activeDeclaration.canCorrect, false);
            const serializedDetail = JSON.stringify(afterCorrect);
            assert.equal(serializedDetail.includes(operatorAPrincipal), false);
            assert.equal(serializedDetail.includes(OPERATOR_A_PAT), false);

            // Verify real #1296 qualified MC client + admitted family resolver reads claude for seat-1's subject
            mcReadClient = createIdentityPublicationClient({
                allowPlainHttpHosts: ['127.0.0.1'],
                baseUrl            : ingressBase + '/mc/mcp',
                credential         : PLANE_BEARER,
                expectedIdentity   : '@plane-viewer',
                expectedTarget     : target,
                fetchImpl          : forgeFetch
            });
            const qualifiedSnap = await mcReadClient.readSnapshot();
            assert.equal(qualifiedSnap.state, 'available');
            assert.equal(qualifiedSnap.snapshot.counts.memberships, 128);
            assert.equal(qualifiedSnap.snapshot.counts.declarations, 1);
            assert.equal(qualifiedSnap.snapshot.counts.corrections, 1);

            const observedAt = correctRes.result.receipt.admittedAt + 1000;
            const resolver   = createAdmittedFamilyResolver({
                observedAt,
                providerBaseUrl: 'https://api.github.com',
                source         : qualifiedSnap
            });
            const resolved = resolver.classifyActor({__typename: 'User', databaseId: 50001, login: 'seat-login-1'}, observedAt);
            assert.equal(resolved.state, 'classified', JSON.stringify(resolved));
            assert.equal(resolved.family, 'claude');

            // === PHASE D: Owner-driven lifecycle (rekey, retire, bind via definitionChange — no manual syncLifecycle calls) ===
            // 1. Rekey seat-128 -> seat-128-renamed via FleetRegistryService.renameAgent
            const rekeyGate = armPublicationGate();
            FleetRegistryService.renameAgent('seat-128', {
                from    : seat128Def.seatHome,
                seatHome: path.resolve(agentsDir, 'seat-128-renamed'),
                to      : 'seat-128-renamed'
            });
            await rekeyGate.entered.promise;

            const pendingOldRekey = await hostClientA.readAdmittedBinding({seatId: 'seat-128', target});
            assert.equal(pendingOldRekey.status, 'pending');
            assert.equal(pendingOldRekey.code, 'pending-replacement');
            const pendingNewRekey = await hostClientA.readAdmittedBinding({seatId: 'seat-128-renamed', target});
            assert.equal(pendingNewRekey.status, 'pending');
            assert.equal(pendingNewRekey.code, 'pending-replacement');

            rekeyGate.release.resolve();
            const rekeySettled = await fleetServer.familyPublication.whenSettled();
            assert.equal(rekeySettled.lifecycle.state, 'synced');
            assert.equal(rekeySettled.lifecycle.outcomes[0].state, 'accepted');

            const admittedRenamed = await hostClientA.readAdmittedBinding({
                incarnation: seat128Def.bindingIncarnation,
                seatId     : 'seat-128-renamed',
                target
            });
            assert.equal(admittedRenamed.status, 'admitted');
            assert.equal(admittedRenamed.binding.incarnation, seat128Def.bindingIncarnation);
            assert.equal(admittedRenamed.binding.admittedMembershipRevision, 2);

            const oldKeyGone = await hostClientA.readAdmittedBinding({seatId: 'seat-128', target});
            assert.equal(oldKeyGone.status, 'refused');
            assert.equal(oldKeyGone.code, 'binding-not-admitted');

            // 2. Managed removal & retirement of seat-127 via FleetManager.removeAgent
            const retireGate = armPublicationGate();
            const removedRes = await FleetManager.removeAgent('seat-127', {fetchFn: forgeFetch});
            assert.equal(removedRes.success, true);
            await retireGate.entered.promise;

            const pendingRetire = await hostClientA.readAdmittedBinding({
                incarnation: seat127Def.bindingIncarnation,
                seatId     : 'seat-127',
                target
            });
            assert.equal(pendingRetire.status, 'pending');
            assert.equal(pendingRetire.code, 'pending-retirement');
            const retirement = await hostClientA.readSeatFamilyDetail({seatId: 'seat-127', incarnation: seat127Def.bindingIncarnation, target});
            assert.equal(retirement.state, 'retirement-pending', JSON.stringify(retirement));
            assert.equal(retirement.canConfirm, false);

            retireGate.release.resolve();
            const retireSettled = await fleetServer.familyPublication.whenSettled();
            assert.equal(retireSettled.lifecycle.state, 'synced');
            assert.equal(retireSettled.lifecycle.outcomes[0].state, 'accepted');

            const retiredSeat = await hostClientA.readAdmittedBinding({
                incarnation: seat127Def.bindingIncarnation,
                seatId     : 'seat-127',
                target
            });
            assert.equal(retiredSeat.status, 'refused');
            assert.equal(retiredSeat.code, 'binding-retired');

            // 3. Bind replacement seat-129 over real /fleet HTTP via createPlaneFleetClient.defineAgent
            const bindGate = armPublicationGate();
            const defined129 = await hostClientA.defineAgent({
                credential    : SEAT_PAT_PREFIX + 129,
                forge         : 'github',
                githubUsername: 'seat-login-129',
                harnessType   : 'codex',
                id            : 'seat-129'
            });
            assert.equal(defined129.status, 'defined', JSON.stringify(defined129));
            const seat129Def = FleetRegistryService.getAgent('seat-129');
            await bindGate.entered.promise;

            const pendingBind = await hostClientA.readAdmittedBinding({
                incarnation: seat129Def.bindingIncarnation,
                seatId     : 'seat-129',
                target
            });
            assert.equal(pendingBind.status, 'pending');
            assert.equal(pendingBind.code, 'pending-bind');
            const proposal = await onHost('fleetSeatFamilyDetail', {seatId: 'seat-129'});
            assert.equal(proposal.state, 'proposed', JSON.stringify(proposal));
            assert.equal(proposal.canConfirm, false);

            bindGate.release.resolve();
            const bindSettled = await fleetServer.familyPublication.whenSettled();
            assert.equal(bindSettled.lifecycle.state, 'synced');
            assert.equal(bindSettled.lifecycle.outcomes[0].state, 'accepted');

            const admittedBind = await hostClientA.readAdmittedBinding({
                incarnation: seat129Def.bindingIncarnation,
                seatId     : 'seat-129',
                target
            });
            assert.equal(admittedBind.status, 'admitted');
            assert.equal(admittedBind.binding.incarnation, seat129Def.bindingIncarnation);

            // === PHASE E: Already-bound missing-custody refusal, startup missing-journal refusal, and whole-capture refusals ===
            await new Promise(resolve => fleetServer.close(resolve));
            fleetServer = null;

            // E0a. Previously bound plane MUST refuse missing journal custody read-only without recreating the file
            const savedPhaseAJournal = fs.readFileSync(journalFile, 'utf8');
            fs.unlinkSync(journalFile);
            const missingBoundRes = await provisionPublicationInSetup({
                host       : phaseAHost,
                layout     : phaseALayout,
                readLineage: phaseAReadLineage,
                record     : provResult.record,
                recordPath : phaseARecordPath,
                setupRoot  : phaseASetupRoot,
                supported  : true,
                target     : setupTarget
            });
            assert.equal(missingBoundRes.state, 'refused');
            assert.equal(missingBoundRes.code, 'journal-missing');
            assert.equal(phaseAJournalExecLog.at(-1)[0], 'verify');
            assert.equal(fs.existsSync(journalFile), false, 'previously bound run must never recreate a missing journal');
            fs.writeFileSync(journalFile, savedPhaseAJournal, {mode: 0o600});

            db.close();
            db = new Database(':memory:');
            initSchema(db);
            await bootMc(reserveBootJson);
            await bootMc(activeBootJson);

            // E0b. Missing journal fails closed at startup without creating a replacement journal
            const missingJournalDir = path.join(workRoot, 'fleet-missing-journal');
            fs.mkdirSync(missingJournalDir, {recursive: true, mode: 0o700});
            fs.mkdirSync(path.join(missingJournalDir, 'family-publication'), {recursive: true, mode: 0o700});
            resetFleetDataDir(missingJournalDir);
            const missingJournalServer = await startFleetServer({
                aiConfig          : makeFleetTree(missingJournalDir, stagedSignerHostFile),
                familyPublication : {fetchFn: forgeFetch},
                fetchImpl         : forgeFetch,
                host              : '127.0.0.1',
                logger            : quietLogger,
                planeGuard        : () => ({dataRoot: target.dataRoot, planeId: target.planeId}),
                port              : 0,
                resolveViewerClaim: async () => ({agentIdentityNodeId: '@plane-viewer'})
            });
            try {
                const missingOutcome = await missingJournalServer.familyPublication.whenSettled();
                assert.equal(missingOutcome.baseline.state, 'unavailable');
                assert.equal(missingOutcome.baseline.code, 'journal-missing');
                assert.equal(fs.existsSync(path.join(missingJournalDir, 'family-publication', 'publication-intents.json')), false);
            } finally {
                await new Promise(resolve => missingJournalServer.close(resolve));
            }

            // E1. Invalid/unresolvable credential in one seat refuses the whole baseline capture on a freshly setup-provisioned plane (zero admitted)
            db.close();
            db = new Database(':memory:');
            initSchema(db);
            const invalidSetup = await provisionPlaneViaSetup(
                path.join(workRoot, 'host-state-invalid'),
                path.join(workRoot, 'fleet-volume-invalid'),
                '22222222-2222-4222-8222-222222222222'
            );
            const invalidDir            = invalidSetup.fleetVolumeDir;
            const invalidOwnerPrincipal = resetFleetDataDir(invalidDir);

            FleetRegistryService.defineAgent({
                credential    : SEAT_PAT_PREFIX + 1,
                forge         : 'github',
                githubUsername: 'seat-login-1',
                harnessType   : 'codex',
                id            : 'valid-seat-1'
            }, {ownerPrincipal: invalidOwnerPrincipal});
            FleetRegistryService.defineAgent({
                credential    : 'ghp' + '_invalidUnresolvableSeatToken00000000',
                forge         : 'github',
                githubUsername: 'broken-seat',
                harnessType   : 'codex',
                id            : 'broken-seat-2'
            }, {ownerPrincipal: invalidOwnerPrincipal});

            const invalidFleetServer = await startFleetServer({
                aiConfig          : makeFleetTree(invalidDir, invalidSetup.stagedSignerHostFile),
                familyPublication : {fetchFn: forgeFetch},
                fetchImpl         : forgeFetch,
                host              : '127.0.0.1',
                logger            : quietLogger,
                planeGuard        : () => ({dataRoot: target.dataRoot, planeId: target.planeId}),
                port              : 0,
                resolveViewerClaim: async () => ({agentIdentityNodeId: '@plane-viewer'})
            });
            let invalidRes;
            try {
                const invalidOutcome = await invalidFleetServer.familyPublication.whenSettled();
                invalidRes = invalidOutcome.baseline;
                assert.equal(invalidRes.state, 'refused');
                assert.equal(invalidRes.details.seatId, 'broken-seat-2');
                assert.equal(invalidRes.details.remedy, 'correct-or-retire');
            } finally {
                await new Promise(resolve => invalidFleetServer.close(resolve));
            }

            // E2. 129-seat overflow refuses the whole baseline capture on a freshly setup-provisioned plane (zero admitted)
            db.close();
            db = new Database(':memory:');
            initSchema(db);
            const overflowSetup = await provisionPlaneViaSetup(
                path.join(workRoot, 'host-state-overflow'),
                path.join(workRoot, 'fleet-volume-overflow'),
                '33333333-3333-4333-8333-333333333333'
            );
            const overflowDir            = overflowSetup.fleetVolumeDir;
            const overflowOwnerPrincipal = resetFleetDataDir(overflowDir);

            for (let i = 1; i <= censusCap + 1; i++) {
                FleetRegistryService.defineAgent({
                    credential    : SEAT_PAT_PREFIX + i,
                    forge         : 'github',
                    githubUsername: 'seat-login-' + i,
                    harnessType   : 'codex',
                    id            : 'overflow-seat-' + i
                }, {ownerPrincipal: overflowOwnerPrincipal});
            }

            overflowFleetServer = await startFleetServer({
                aiConfig          : makeFleetTree(overflowDir, overflowSetup.stagedSignerHostFile),
                familyPublication : {fetchFn: forgeFetch},
                fetchImpl         : forgeFetch,
                host              : '127.0.0.1',
                logger            : quietLogger,
                planeGuard        : () => ({dataRoot: target.dataRoot, planeId: target.planeId}),
                port              : 0,
                resolveViewerClaim: async () => ({agentIdentityNodeId: '@plane-viewer'})
            });

            const overflowOutcome = await overflowFleetServer.familyPublication.whenSettled();
            const overflowRes     = overflowOutcome.baseline;
            assert.equal(overflowRes.state, 'refused');
            assert.equal(overflowRes.details.seatCount, 129);
            assert.equal(overflowRes.details.limit, 128);
            assert.equal(overflowRes.details.remedy, 'correct-or-retire');

            // Confirm MC still has zero baseline admitted after whole-capture refusals
            const postOverflowClient = createPlaneFleetClient({
                baseUrl   : 'http://127.0.0.1:' + overflowFleetServer.address().port,
                credential: OPERATOR_A_PAT,
                fetchImpl : forgeFetch
            });
            const postOverflowBinding = await postOverflowClient.readAdmittedBinding({seatId: 'overflow-seat-1', target});
            assert.equal(postOverflowBinding.status, 'unavailable');
            assert.equal(postOverflowBinding.code, 'membership-unknown');

            // === PHASE F: Secret-free verification across responses, logs, and journal custody ===
            const journalText = fs.readFileSync(journalFile, 'utf8');
            const serialized  = JSON.stringify({
                admittedBind, admittedRenamed, baselineOutcome, confirmRes, correctRes, invalidRes,
                logs: CAPTURED_LOGS, overflowRes, seat1Admitted
            }) + journalText;

            for (const secret of [parsedSigner.privateKey, 'BEGIN PRIVATE KEY', PLANE_BEARER, OPERATOR_A_PAT, OPERATOR_B_PAT, SEAT_PAT_PREFIX]) {
                assert.equal(serialized.includes(secret), false, 'secret leaked: ' + secret.slice(0, 12));
            }
        } finally {
            if (mcReadClient) await mcReadClient.close().catch(() => {});
            if (fleetServer) await new Promise(resolve => fleetServer.close(resolve));
            if (overflowFleetServer) await new Promise(resolve => overflowFleetServer.close(resolve));
            for (const mcp of TransportService.mcpServers.values()) await mcp.close().catch(() => {});
            await mcServerInstance?.mcpServer?.close().catch(() => {});
            if (TransportService.httpServer?.listening) {
                await new Promise(resolve => TransportService.httpServer.close(resolve));
            }
            mcServerInstance?.destroy();
            await new Promise(resolve => ingress.close(resolve));
            db.close();
            hooks.deregister();
            globalThis.fetch = actualFetch;
        }
    `;
}

test.describe('joint #1296/#1297 source witness — provisioning, 128-seat census, publisher, manual wire, and whole-capture refusal (AC-2)', () => {
    test('exercises two-phase provisioning, 128-seat baseline, manual confirm/correct, rekey/retire/bind, admitted host projection, 129-seat whole-capture refusal, and secret exclusion across real owners', () => {
        const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'joint-family-witness-')));
        fs.chmodSync(tempRoot, 0o700);
        try {
            const run = spawnSync(process.execPath, ['--input-type=module', '-e', jointWitnessScript(tempRoot)], {
                encoding: 'utf8',
                timeout : 60_000
            });
            expect(run.stderr, run.stdout).toBe('');
            expect(run.status, `exit=${run.status}\nstdout=${run.stdout}\nstderr=${run.stderr}`).toBe(0);
        } finally {
            fs.rmSync(tempRoot, {force: true, recursive: true});
        }
    });
});
