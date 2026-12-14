import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {
        name             : 'FamilyManualActTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {expect, test}                 from '@playwright/test';
import fs                             from 'node:fs';
import os                             from 'node:os';
import path                           from 'node:path';
import Neo                            from 'neo.mjs/src/Neo.mjs';
import * as core                      from 'neo.mjs/src/core/_export.mjs';
import FleetControlBridge             from '../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import FleetManager                   from '../../../../../../ai/services/fleet/FleetManager.mjs';
import FleetRegistryService           from '../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import ForgeConnectionRegistryService from '../../../../../../ai/services/fleet/ForgeConnectionRegistryService.mjs';
import SeatOperatorRegistryService    from '../../../../../../ai/services/fleet/SeatOperatorRegistryService.mjs';
import {
    createTenantRosterSeatFamilyService,
    relayManualFamilyAct,
    unwiredManualFamilyActResponse
}                                                            from '../../../../../../ai/services/fleet/familyManualAct.mjs';
import {dispatchFleetS1Request} from '../../../../../../ai/services/fleet/fleetServerPolicy.mjs';
import {startFleetServer}       from '../../../../../../ai/services/fleet/fleetServer.mjs';
import {createPlaneFleetClient} from '../../../../../../ai/services/fleet/planeFleetClient.mjs';
import {
    createTenantFamilyResolver,
    readTenantFamilyRosterSource
}                                                            from '../../../../../../ai/services/graph/tenantFamilyRoster.mjs';
import {
    buildSeatTokenRegistry,
    mintSeatToken,
    writeSeatTokenRegistry
}                                                            from '../../../../../../ai/mcp/server/shared/helpers/seatToken.mjs';
import {createFleetWireRequest}                              from '../../../../../../src/fleet/contract/wire.mjs';

const
    nativeFetch    = globalThis.fetch,
    logger         = {info() {}, warn() {}, error() {}},
    TARGET         = {planeId: 'test-plane', dataRoot: '/test/served-root'},
    FORGE_API      = 'https://api.github.com',
    OPERATOR_A_PAT = `ghp_${'a'.repeat(36)}`,
    OPERATOR_B_PAT = `ghp_${'b'.repeat(36)}`,
    SEAT_PAT_BASE  = 'ghp_seat_token_fixture_',
    T0             = 1735000000000;

let tempRoot, fleetDir, agentsDir, rosterPath, seatTokenPath, savedState;

/** @summary Creates a mock GitHub `/user` fetch answering operator and seat PATs without hitting the network. */
function createMockForgeFetch({seatUsers = {}, dropNextMethod = null} = {}) {
    let   shouldDrop = dropNextMethod;
    const handler    = async (input, init = {}) => {
        const url = String(input);
        if (url === `${FORGE_API}/user`) {
            const bearer = init.headers?.Authorization?.replace(/^Bearer /, '') ?? '';
            if (bearer === OPERATOR_A_PAT) {
                return new Response(JSON.stringify({id: 9001, login: 'operator-a', name: 'Operator A'}), {
                    status : 200,
                    headers: {'content-type': 'application/json', 'x-oauth-scopes': 'repo'}
                });
            }
            if (bearer === OPERATOR_B_PAT) {
                return new Response(JSON.stringify({id: 9002, login: 'operator-b', name: 'Operator B'}), {
                    status : 200,
                    headers: {'content-type': 'application/json', 'x-oauth-scopes': 'repo'}
                });
            }
            if (Object.hasOwn(seatUsers, bearer)) {
                const {id, login} = seatUsers[bearer];
                return new Response(JSON.stringify({id, login, name: login}), {
                    status : 200,
                    headers: {'content-type': 'application/json', 'x-oauth-scopes': 'repo'}
                });
            }
            return new Response(JSON.stringify({message: 'Bad credentials'}), {status: 401});
        }
        if (shouldDrop && url.endsWith('/fleet') && typeof init.body === 'string') {
            const parsed = JSON.parse(init.body);
            if (parsed?.method === shouldDrop) {
                shouldDrop = null;
                await nativeFetch(input, init);
                throw new TypeError('simulated lost HTTP reply after server commit');
            }
        }
        return nativeFetch(input, init);
    };
    handler.armDrop = method => { shouldDrop = method; };
    return handler;
}

/** @summary Boots an isolated production-path composed Fleet server backed by `auth.tenantFamilyRosterPath`. */
async function bootFleet({
    rosterFile       = rosterPath,
    seatTokenFile    = '',
    clock            = Date.now,
    createOperationId,
    fetchImpl
} = {}) {
    const aiConfig = {
        auth: {
            mode                   : 'github-pat',
            allowedOrigins         : ['http://localhost:8080', 'http://127.0.0.1:8080'],
            allowedUsers           : ['operator-a:9001', 'operator-b:9002'],
            githubApiBaseUrl       : FORGE_API,
            patCacheTtlSeconds     : 60,
            patDiskCachePath       : '',
            patStaleGraceSeconds   : 0,
            patValidationTimeoutMs : 5_000,
            pinFirstProviderSubject: false,
            seatTokenRegistryPath  : seatTokenFile,
            tenantFamilyRosterPath : rosterFile
        },
        fleet: {
            agentsRoot                   : agentsDir,
            cockpitOrigins               : ['http://localhost:8080', 'http://127.0.0.1:8080'],
            dataDir                      : fleetDir,
            identityPublicationSignerFile: '',
            planeBase                    : '',
            planeInternalHosts           : [],
            port                         : 8083,
            wakeSelfBase                 : ''
        },
        mcpHttpHost  : '127.0.0.1',
        mcpListenHost: '127.0.0.1',
        orchestrator : {
            deploymentStateBridge: {
                maxSnapshotBytes: 256 * 1024,
                snapshotPath    : '',
                staleAfterMs    : 120_000
            }
        },
        plane    : {dataRoot: TARGET.dataRoot, id: TARGET.planeId},
        publicUrl: 'https://agent-os.example.test/mc/mcp'
    };

    const server = await startFleetServer({
        aiConfig,
        dispatch       : (request, context) => dispatchFleetS1Request(request, FleetControlBridge, context),
        fetchImpl,
        host           : '127.0.0.1',
        logger,
        manualFamilyAct: {clock, ...(createOperationId ? {createOperationId} : {}), fetchFn: fetchImpl, registry: FleetRegistryService},
        planeGuard     : ({aiConfig: cfg}) => ({
            dataRoot    : cfg.plane.dataRoot,
            fleetDataDir: cfg.fleet.dataDir,
            planeId     : cfg.plane.id
        }),
        port           : 0
    });

    return {
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close  : () => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve())),
        server
    };
}

/** @summary Sends a raw authenticated Fleet wire request over HTTP `/fleet`. */
async function postWire(baseUrl, token, method, params) {
    const res = await nativeFetch(`${baseUrl}/fleet`, {
        method : 'POST',
        headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
        body   : JSON.stringify(createFleetWireRequest(method, params))
    });
    return {status: res.status, body: await res.json()};
}

/** @summary Registers the GitHub connection and seeds Operator A (`9001`) and Operator B (`9002`). */
function registerForgeOperators() {
    ForgeConnectionRegistryService.initialize({actor: 'spec', apply: true});
    const {connectionId} = ForgeConnectionRegistryService.register({
        actor       : 'spec',
        apply       : true,
        authProvider: 'github',
        endpoint    : FORGE_API
    });
    return {
        connectionId,
        principalA: `owner:${connectionId}:9001`,
        principalB: `owner:${connectionId}:9002`
    };
}

/** @summary Builds a local host-side relay wrapper exercising `FleetControlBridge` + `createPlaneFleetClient`. */
function createHostRelay({baseUrl, credential, fetchImpl, targetOverride = () => TARGET, incarnationOverride = null}) {
    const client     = createPlaneFleetClient({baseUrl, credential, fetchImpl});
    const hostBridge = {
        planeFleet : client,
        getRegistry: () => ({
            getDefinition: seatId => {
                const def = FleetRegistryService.getDefinition(seatId);
                if (!def) return null;
                const inc = incarnationOverride ? incarnationOverride(seatId, def) : def.bindingIncarnation;
                return {...def, planeBindingIncarnation: inc};
            }
        }),
        getManager  : () => ({
            getLifecycleService: () => ({
                readStartBindingTarget: () => targetOverride()
            })
        })
    };
    return {
        client,
        detail : params => FleetControlBridge.fleetSeatFamilyDetail.call(hostBridge, params),
        confirm: params => FleetControlBridge.confirmSeatFamily.call(hostBridge, params),
        correct: params => FleetControlBridge.correctSeatFamily.call(hostBridge, params)
    };
}

test.describe.configure({mode: 'serial'});

test.describe('familyManualAct — Option D tenant-roster seat-family Detail and manual acts (#2425)', () => {
    test.beforeEach(() => {
        tempRoot      = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'family-roster-2425-')));
        fleetDir      = path.join(tempRoot, 'fleet');
        agentsDir     = path.join(tempRoot, 'agents');
        rosterPath    = path.join(tempRoot, 'tenant-family-roster.json');
        seatTokenPath = path.join(tempRoot, 'seat-tokens.json');
        fs.mkdirSync(fleetDir,  {recursive: true, mode: 0o700});
        fs.mkdirSync(agentsDir, {recursive: true, mode: 0o700});
        fs.writeFileSync(rosterPath, JSON.stringify({version: 1, seats: []}, null, 2) + '\n', {mode: 0o600});

        savedState = {
            bridgeAdmitted       : FleetControlBridge.admittedBindingReader,
            bridgeDeploymentState: FleetControlBridge.deploymentStateSource,
            bridgeHandler        : FleetControlBridge.manualFamilyActHandler,
            bridgeManager        : FleetControlBridge.manager,
            bridgePlaneFleet     : FleetControlBridge.planeFleet,
            bridgeRegistry       : FleetControlBridge.registry,
            forgeDataDir         : ForgeConnectionRegistryService.dataDir,
            managerRoot          : FleetManager.managedRoot,
            operatorDataDir      : SeatOperatorRegistryService.dataDir,
            registryAgentsRoot   : FleetRegistryService.agentsRoot,
            registryDataDir      : FleetRegistryService.dataDir
        };

        FleetRegistryService.dataDir              = fleetDir;
        FleetRegistryService.agentsRoot           = agentsDir;
        FleetRegistryService.agents.clear();
        FleetRegistryService.loadedDir            = null;
        SeatOperatorRegistryService.dataDir       = fleetDir;
        ForgeConnectionRegistryService.dataDir    = fleetDir;
        FleetControlBridge.admittedBindingReader  = null;
        FleetControlBridge.deploymentStateSource  = null;
        FleetControlBridge.manualFamilyActHandler = null;
        FleetControlBridge.manager                = null;
        FleetControlBridge.planeFleet             = null;
        FleetControlBridge.registry               = null;
    });

    test.afterEach(() => {
        globalThis.fetch                          = nativeFetch;
        FleetControlBridge.admittedBindingReader  = savedState.bridgeAdmitted;
        FleetControlBridge.deploymentStateSource  = savedState.bridgeDeploymentState;
        FleetControlBridge.manualFamilyActHandler = savedState.bridgeHandler;
        FleetControlBridge.manager                = savedState.bridgeManager;
        FleetControlBridge.planeFleet             = savedState.bridgePlaneFleet;
        FleetControlBridge.registry               = savedState.bridgeRegistry;
        ForgeConnectionRegistryService.dataDir    = savedState.forgeDataDir;
        FleetManager.managedRoot                  = savedState.managerRoot;
        SeatOperatorRegistryService.dataDir       = savedState.operatorDataDir;
        FleetRegistryService.agentsRoot           = savedState.registryAgentsRoot;
        FleetRegistryService.dataDir              = savedState.registryDataDir;
        FleetRegistryService.agents.clear();
        FleetRegistryService.loadedDir            = null;
        fs.rmSync(tempRoot, {force: true, recursive: true});
    });

    test('AC-1: read unclassified seat, distinguish missing fact from unavailable source, confirm without model, recover lost reply across server restart, and keep failed operations atomic', async () => {
        const {principalA} = registerForgeOperators();
        const seatPat1     = SEAT_PAT_BASE + '1';
        FleetRegistryService.defineAgent({
            credential    : seatPat1,
            forge         : 'github',
            githubUsername: 'seat-login-1',
            harnessType   : 'codex',
            id            : 'seat-1'
        }, {ownerPrincipal: principalA});

        // Mint a seat token so we verify seat credentials are refused on manual family acts.
        const minted = mintSeatToken({agentIdentityNodeId: 'AGENT_IDENTITY:@seat-1'});
        writeSeatTokenRegistry(seatTokenPath, buildSeatTokenRegistry({
            generation: 1,
            planeId   : TARGET.planeId,
            rows      : [minted.row]
        }));

        const mockFetch = createMockForgeFetch({
            seatUsers: {[seatPat1]: {id: 50001, login: 'seat-login-1'}}
        });
        globalThis.fetch = mockFetch;

        let opSeq = 0;
        let fleet = await bootFleet({
            clock            : () => T0,
            createOperationId: kind => `op-${kind}-${++opSeq}`,
            fetchImpl        : mockFetch,
            seatTokenFile    : seatTokenPath
        });

        try {
            const relay = createHostRelay({baseUrl: fleet.baseUrl, credential: OPERATOR_A_PAT, fetchImpl: mockFetch});

            // 1. Direct own-plane read + relayed read both distinguish missing fact (`unconfirmed-seat`)
            const directUnclassified = await FleetControlBridge.fleetSeatFamilyDetail(
                {seatId: 'seat-1', includeKnownFamilies: true},
                {ownerPrincipal: principalA}
            );
            expect(directUnclassified).toMatchObject({
                seatId           : 'seat-1',
                state            : 'unconfirmed-seat',
                code             : null,
                canConfirm       : true,
                activeDeclaration: null,
                knownFamilies    : [],
                knownFamilyCount : 0,
                classification   : {state: 'unconfirmed-seat', family: null, origin: 'admitted'}
            });

            const beforeConfirm = await relay.detail({seatId: 'seat-1', includeKnownFamilies: true});
            expect(beforeConfirm).toMatchObject({
                seatId        : 'seat-1',
                state         : 'unconfirmed-seat',
                code          : null,
                canConfirm    : true,
                knownFamilies : [],
                classification: {state: 'unconfirmed-seat', family: null, origin: 'admitted'}
            });
            expect(beforeConfirm.selection).toEqual({
                incarnation       : FleetRegistryService.getDefinition('seat-1').bindingIncarnation,
                admissionRevision : 0,
                membershipRevision: 1
            });

            // 2. Distinguish unavailable source (ENOENT & corrupted JSON) from missing fact
            const savedEmpty = fs.readFileSync(rosterPath, 'utf8');
            fs.rmSync(rosterPath);
            const missingSource = await relay.detail({seatId: 'seat-1', includeKnownFamilies: true});
            expect(missingSource).toMatchObject({state: 'unavailable', code: 'tenant-roster-missing', selection: null, canConfirm: false});
            expect(Object.hasOwn(missingSource, 'knownFamilies')).toBe(false);

            fs.writeFileSync(rosterPath, '{not-valid-json', {mode: 0o600});
            const corruptSource = await relay.detail({seatId: 'seat-1'});
            expect(corruptSource).toMatchObject({state: 'unavailable', code: 'tenant-roster-invalid', selection: null, canConfirm: false});
            fs.writeFileSync(rosterPath, savedEmpty, {mode: 0o600});

            // 3. Confirm without a model (`model: null`), lose the HTTP reply AFTER server commit, retry -> same single decision
            const confirmParams = {
                seatId          : 'seat-1',
                target          : TARGET,
                selection       : beforeConfirm.selection,
                retryToken      : 'retry-confirm-seat-1',
                family          : 'gpt',
                newFamily       : true,
                model           : null,
                unattestedReason: 'operator-verified-without-bound-model'
            };

            mockFetch.armDrop('confirmSeatFamily');
            const lostReply = await relay.confirm(confirmParams);
            expect(lostReply).toMatchObject({status: 'unavailable', code: 'manual-family-publication-unavailable', seatId: 'seat-1'});

            const recovered = await relay.confirm(confirmParams);
            expect(recovered.status).toBe('accepted');
            expect(recovered.operationId).toBe('op-confirm-1');
            expect(recovered.receipt).toMatchObject({
                admissionId       : 'adm-op-confirm-1',
                admissionRevision : 1,
                admittedAt        : T0,
                kind              : 'confirm',
                membershipRevision: 1,
                operationId       : 'op-confirm-1',
                revision          : 1
            });

            // 4. Full composed Fleet server restart over the same roster file -> retry returns identical single decision
            await fleet.close();
            expect(FleetControlBridge.manualFamilyActHandler).toBeNull();

            fleet = await bootFleet({
                clock            : () => T0 + 5000,
                createOperationId: kind => `op-${kind}-${++opSeq}`,
                fetchImpl        : mockFetch,
                seatTokenFile    : seatTokenPath
            });
            const relayAfterRestart = createHostRelay({baseUrl: fleet.baseUrl, credential: OPERATOR_A_PAT, fetchImpl: mockFetch});

            const afterRestartRetry = await relayAfterRestart.confirm(confirmParams);
            expect(afterRestartRetry).toEqual(recovered);

            const afterRestartDetail = await relayAfterRestart.detail({seatId: 'seat-1', includeKnownFamilies: true});
            expect(afterRestartDetail).toMatchObject({
                state            : 'classified',
                canConfirm       : true,
                classification   : {state: 'classified', family: 'gpt', origin: 'admitted'},
                activeDeclaration: {admissionId: 'adm-op-confirm-1', family: 'gpt', model: null, canCorrect: true, correction: null},
                declarationCount : 1,
                knownFamilies    : ['gpt'],
                knownFamilyCount : 1
            });

            // Verify single decision on disk with explicit `initialModel: null`
            const persistedBeforeFailures = fs.readFileSync(rosterPath, 'utf8');
            const parsedRoster            = JSON.parse(persistedBeforeFailures);
            expect(parsedRoster.seats).toHaveLength(1);
            expect(parsedRoster.seats[0]).toMatchObject({
                identityId     : '@seat-1',
                provider       : 'github',
                providerBaseUrl: FORGE_API,
                providerUserId : '50001',
                initialFamily  : 'gpt',
                initialModel   : null,
                rotations      : []
            });

            // 5. Failed operations leave prior roster file byte-for-byte intact
            const intentConflict = await relayAfterRestart.confirm({...confirmParams, family: 'claude'});
            expect(intentConflict).toMatchObject({status: 'conflict', code: 'intent-conflict'});

            const forged = await postWire(fleet.baseUrl, OPERATOR_A_PAT, 'confirmSeatFamily', {
                ...confirmParams,
                retryToken       : 'retry-forged',
                operatorPrincipal: principalA
            });
            expect(forged.body.result).toMatchObject({status: 'refused', code: 'forged-provenance'});

            const missingReason = await relayAfterRestart.confirm({
                ...confirmParams,
                selection       : afterRestartDetail.selection,
                retryToken      : 'retry-no-reason',
                family          : 'claude',
                newFamily       : true,
                model           : null,
                unattestedReason: '   '
            });
            expect(missingReason).toMatchObject({status: 'refused', code: 'invalid-unattested-reason'});

            const wrongNewFamily = await relayAfterRestart.confirm({
                ...confirmParams,
                selection : afterRestartDetail.selection,
                retryToken: 'retry-already-known',
                family    : 'gpt',
                newFamily : true
            });
            expect(wrongNewFamily).toMatchObject({status: 'refused', code: 'family-already-known'});

            const unknownFamily = await relayAfterRestart.confirm({
                ...confirmParams,
                selection : afterRestartDetail.selection,
                retryToken: 'retry-unknown-family',
                family    : 'gemini',
                newFamily : false
            });
            expect(unknownFamily).toMatchObject({status: 'refused', code: 'unknown-family'});

            const seatTokenRefusal = await postWire(fleet.baseUrl, minted.token, 'confirmSeatFamily', {
                ...confirmParams,
                selection : afterRestartDetail.selection,
                retryToken: 'retry-seat-token',
                family    : 'claude',
                newFamily : true
            });
            expect([401, 403].includes(seatTokenRefusal.status)).toBe(true);
            expect(seatTokenRefusal.body?.ok).not.toBe(true);

            const directSeatCredRefusal = await FleetControlBridge.confirmSeatFamily({
                ...confirmParams,
                selection : afterRestartDetail.selection,
                retryToken: 'retry-seat-cred-direct',
                family    : 'claude',
                newFamily : true
            }, {source: 'seat-token', ownerPrincipal: principalA});
            expect(directSeatCredRefusal).toMatchObject({status: 'refused', code: 'seat-credential-refused'});

            expect(fs.readFileSync(rosterPath, 'utf8')).toBe(persistedBeforeFailures);

            // Unwired response stays fail-closed
            expect(unwiredManualFamilyActResponse('confirm', confirmParams, {ownerPrincipal: principalA})).toMatchObject({
                status: 'unavailable',
                code  : 'manual-family-handler-not-wired'
            });
        } finally {
            await fleet.close();
        }
    });

    test('AC-2: rotation preserves history, correction targets affected period only, and stale selection, renamed login, conflicting seats, and operator change refuse cleanly', async () => {
        const {principalA, principalB} = registerForgeOperators();
        const seatPat1                 = SEAT_PAT_BASE + '1';
        const seatPatConflict          = SEAT_PAT_BASE + 'conflict';

        FleetRegistryService.defineAgent({
            credential    : seatPat1,
            forge         : 'github',
            githubUsername: 'seat-login-1',
            harnessType   : 'codex',
            id            : 'seat-1'
        }, {ownerPrincipal: principalA});

        const mockFetch = createMockForgeFetch({
            seatUsers: {
                [seatPat1]       : {id: 50001, login: 'seat-login-1'},
                [seatPatConflict]: {id: 50001, login: 'seat-login-1'}
            }
        });
        globalThis.fetch = mockFetch;

        let nowMs         = T0;
        let opSeq         = 0;
        let hostTarget    = TARGET;
        let midFlightSwap = false;
        let fleet         = await bootFleet({
            clock            : () => nowMs,
            createOperationId: kind => `op-${kind}-${++opSeq}`,
            fetchImpl        : mockFetch
        });

        try {
            let   detailReads = 0;
            const relayA      = createHostRelay({
                baseUrl            : fleet.baseUrl,
                credential         : OPERATOR_A_PAT,
                fetchImpl          : mockFetch,
                targetOverride     : () => hostTarget,
                incarnationOverride: (seatId, def) => {
                    if (midFlightSwap && ++detailReads === 2) return 'inc-swapped-midflight';
                    return def.bindingIncarnation;
                }
            });
            const relayB = createHostRelay({baseUrl: fleet.baseUrl, credential: OPERATOR_B_PAT, fetchImpl: mockFetch});

            // 1. Initial confirm at T0 (`gpt`, unattested)
            const initialDetail = await relayA.detail({seatId: 'seat-1', includeKnownFamilies: true});
            const confirm1      = await relayA.confirm({
                seatId          : 'seat-1',
                target          : TARGET,
                selection       : initialDetail.selection,
                retryToken      : 'tok-confirm-1',
                family          : 'gpt',
                newFamily       : true,
                model           : null,
                unattestedReason: 'initial-unattested'
            });
            expect(confirm1.status).toBe('accepted');
            const firstAdmissionId = confirm1.receipt.admissionId;

            // 2. Later rotation at T1 (`claude`, attested model) preserves T0 historical charging
            const T1 = T0 + 60_000;
            nowMs    = T1;
            const after1 = await relayA.detail({seatId: 'seat-1'});
            const rotate = await relayA.confirm({
                seatId          : 'seat-1',
                target          : TARGET,
                selection       : after1.selection,
                retryToken      : 'tok-rotate-2',
                family          : 'claude',
                newFamily       : true,
                model           : 'claude-opus-4-8',
                unattestedReason: null
            });
            expect(rotate.status).toBe('accepted');

            const actor    = {__typename: 'User', databaseId: 50001, login: 'seat-login-1'};
            let   resolver = createTenantFamilyResolver({source: readTenantFamilyRosterSource({rosterPath}), observedAt: T1 + 1000});
            expect(resolver.asOf(actor, T0).family).toBe('gpt');
            expect(resolver.asOf(actor, T1).family).toBe('claude');
            expect(resolver.intervalUnion(actor, T0, T1).families).toEqual(['claude', 'gpt']);

            // 3. Targeted retroactive correction on T0 declaration ONLY (`gpt` -> `gemini`)
            const T2 = T1 + 60_000;
            nowMs    = T2;
            const after2 = await relayA.detail({seatId: 'seat-1'});

            // Stale selection (from before rotation) and wrong target refuse cleanly
            const staleCorrect = await relayA.correct({
                seatId           : 'seat-1',
                target           : TARGET,
                selection        : initialDetail.selection,
                retryToken       : 'tok-correct-stale',
                targetAdmissionId: firstAdmissionId,
                reason           : 'fix-initial-period',
                family           : 'gemini',
                newFamily        : true,
                model            : null,
                unattestedReason : 'corrected-without-model'
            });
            expect(staleCorrect).toMatchObject({status: 'conflict', code: 'selection-changed'});

            const wrongTarget = await relayA.correct({
                seatId           : 'seat-1',
                target           : {...TARGET, dataRoot: '/other-plane'},
                selection        : after2.selection,
                retryToken       : 'tok-correct-wrong-target',
                targetAdmissionId: firstAdmissionId,
                reason           : 'fix-initial-period',
                family           : 'gemini',
                newFamily        : true,
                model            : null,
                unattestedReason : 'corrected-without-model'
            });
            expect(wrongTarget).toMatchObject({status: 'refused', code: 'target-mismatch'});

            const corrected = await relayA.correct({
                seatId           : 'seat-1',
                target           : TARGET,
                selection        : after2.selection,
                retryToken       : 'tok-correct-1',
                targetAdmissionId: firstAdmissionId,
                reason           : 'fix-initial-period',
                family           : 'gemini',
                newFamily        : true,
                model            : null,
                unattestedReason : 'corrected-without-model'
            });
            expect(corrected.status).toBe('accepted');

            resolver = createTenantFamilyResolver({source: readTenantFamilyRosterSource({rosterPath}), observedAt: T2 + 1000});
            expect(resolver.asOf(actor, T0).family).toBe('gemini');
            expect(resolver.asOf(actor, T1).family).toBe('claude');
            expect(resolver.intervalUnion(actor, T0, T1).families).toEqual(['claude', 'gemini']);

            const afterCorrect = await relayA.detail({seatId: 'seat-1', includeKnownFamilies: true});
            expect(afterCorrect.classification.family).toBe('claude');
            const initialRow = afterCorrect.declarationHistory.find(row => row.admissionId === firstAdmissionId);
            expect(initialRow).toMatchObject({family: 'gpt', model: null, correction: {family: 'gemini', model: null}});
            expect(afterCorrect.correctionHistory[0].targetAdmissionId).toBe(firstAdmissionId);

            // Secret hygiene: neither operator principal nor PAT leaks into Detail
            const serialized = JSON.stringify(afterCorrect);
            expect(serialized.includes(principalA)).toBe(false);
            expect(serialized.includes(OPERATOR_A_PAT)).toBe(false);

            // Host mid-flight selection change & wrong host target fail closed (Detail relay parity)
            midFlightSwap = true;
            detailReads   = 0;
            const midFlightDetail = await relayA.detail({seatId: 'seat-1'});
            expect(midFlightDetail).toMatchObject({state: 'unavailable', code: 'selection-changed', canConfirm: false});
            midFlightSwap = false;

            hostTarget = {...TARGET, dataRoot: '/obsolete-plane'};
            const wrongHostDetail = await relayA.detail({seatId: 'seat-1', includeKnownFamilies: true});
            expect(wrongHostDetail).toMatchObject({state: 'unavailable', code: 'target-mismatch', canConfirm: false});
            expect(Object.hasOwn(wrongHostDetail, 'knownFamilies')).toBe(false);
            hostTarget = TARGET;

            // 4. Operator change: non-owner B cannot see chooser vocabulary or edit; after transfer B can rotate but NOT correct A's declaration
            const detailAsB = await relayB.detail({seatId: 'seat-1', includeKnownFamilies: true});
            expect(detailAsB.canConfirm).toBe(false);
            expect(Object.hasOwn(detailAsB, 'knownFamilies')).toBe(false);
            expect(detailAsB.activeDeclaration.canCorrect).toBe(false);

            const nonOwnerAct = await relayB.confirm({
                seatId          : 'seat-1',
                target          : TARGET,
                selection       : afterCorrect.selection,
                retryToken      : 'tok-non-owner',
                family          : 'fable',
                newFamily       : true,
                model           : null,
                unattestedReason: 'unauthorized'
            });
            expect(nonOwnerAct).toMatchObject({status: 'refused', code: 'other-operator'});

            const transferredToB = SeatOperatorRegistryService.transfer({actor: 'spec', apply: true, seat: 'seat-1', from: principalA, to: principalB});
            expect(transferredToB.ok).toBe(true);
            const detailAfterTransferB = await relayB.detail({seatId: 'seat-1'});
            expect(detailAfterTransferB.canConfirm).toBe(true);
            expect(detailAfterTransferB.activeDeclaration.canCorrect).toBe(false);

            const crossPrincipalCorrect = await relayB.correct({
                seatId           : 'seat-1',
                target           : TARGET,
                selection        : detailAfterTransferB.selection,
                retryToken       : 'tok-cross-principal-correct',
                targetAdmissionId: firstAdmissionId,
                reason           : 'other-operator-cannot-amend-earlier-principal',
                family           : 'fable',
                newFamily        : true,
                model            : null,
                unattestedReason : 'denied'
            });
            expect(crossPrincipalCorrect).toMatchObject({status: 'refused', code: 'correction-principal-mismatch'});
            const transferredToA = SeatOperatorRegistryService.transfer({actor: 'spec', apply: true, seat: 'seat-1', from: principalB, to: principalA});
            expect(transferredToA.ok).toBe(true);

            // 5. Renamed seat / login: stale pre-rename selection refuses; fresh read preserves history & formerLogins
            const preRenameDef = FleetRegistryService.getDefinition('seat-1');
            FleetRegistryService.renameAgent('seat-1', {
                from    : preRenameDef.seatHome,
                seatHome: path.resolve(agentsDir, 'seat-1-renamed'),
                to      : 'seat-1-renamed'
            });
            // Update seat's GitHub login to simulate handle rename on same stable providerUserId 50001
            const renamedRow = FleetRegistryService.getDefinition('seat-1-renamed');
            FleetRegistryService.agents.set('seat-1-renamed', {...renamedRow, githubUsername: 'seat-login-1-new'});

            const stalePreRename = await relayA.confirm({
                seatId          : 'seat-1-renamed',
                target          : TARGET,
                selection       : afterCorrect.selection, // membershipRevision is still 1; post-rename is 2
                retryToken      : 'tok-stale-rename',
                family          : 'fable',
                newFamily       : true,
                model           : null,
                unattestedReason: 'stale-selection'
            });
            expect(stalePreRename).toMatchObject({status: 'conflict', code: 'selection-changed'});

            const T3 = T2 + 60_000;
            nowMs    = T3;
            const renamedDetail = await relayA.detail({seatId: 'seat-1-renamed'});
            expect(renamedDetail.selection.membershipRevision).toBe(2);
            expect(renamedDetail.classification.family).toBe('claude');

            const postRenameRotate = await relayA.confirm({
                seatId          : 'seat-1-renamed',
                target          : TARGET,
                selection       : renamedDetail.selection,
                retryToken      : 'tok-post-rename',
                family          : 'fable',
                newFamily       : true,
                model           : null,
                unattestedReason: 'rotated-after-rename'
            });
            expect(postRenameRotate.status).toBe('accepted');

            resolver = createTenantFamilyResolver({source: readTenantFamilyRosterSource({rosterPath}), observedAt: T3 + 1000});
            expect(resolver.current('@seat-1-renamed').family).toBe('fable');
            expect(resolver.lookupHistoricalAlias('seat-login-1', T0).family).toBe('gemini');

            // 6. Conflicting seats sharing one providerUserId -> ambiguous-seats, canConfirm: false, mutation refused
            FleetRegistryService.defineAgent({
                credential    : seatPatConflict,
                forge         : 'github',
                githubUsername: 'seat-login-1',
                harnessType   : 'codex',
                id            : 'seat-conflict'
            }, {ownerPrincipal: principalA});
            const capturedConflict = await FleetRegistryService.captureSeatPublicationSubject('seat-conflict', {fetchFn: mockFetch});
            expect(capturedConflict.state).toBe('available');

            const conflictDetail = await relayA.detail({seatId: 'seat-1-renamed'});
            expect(conflictDetail).toMatchObject({
                state            : 'ambiguous-seats',
                canConfirm       : false,
                affectedSeatCount: 2,
                classification   : {state: 'ambiguous-seats', family: null, origin: 'admitted'}
            });
            const conflictWrite = await relayA.confirm({
                seatId          : 'seat-1-renamed',
                target          : TARGET,
                selection       : conflictDetail.selection,
                retryToken      : 'tok-conflict-write',
                family          : 'gpt',
                newFamily       : false,
                model           : null,
                unattestedReason: 'must-refuse'
            });
            expect(conflictWrite).toMatchObject({status: 'conflict', code: 'ambiguous-seats'});
        } finally {
            await fleet.close();
        }
    });

    test('AC-3: #2420 review-budget, family-addressed mailbox, and filtered wake all read the same single roster file; provider admission stays independent of family availability', async () => {
        const {principalA} = registerForgeOperators();
        const seatPat1     = SEAT_PAT_BASE + 'ac3-1';
        const seatPat2     = SEAT_PAT_BASE + 'ac3-2';

        FleetRegistryService.defineAgent({
            credential    : seatPat1,
            forge         : 'github',
            githubUsername: 'author-seat',
            harnessType   : 'codex',
            id            : 'author-seat'
        }, {ownerPrincipal: principalA});
        FleetRegistryService.defineAgent({
            credential    : seatPat2,
            forge         : 'github',
            githubUsername: 'reviewer-seat',
            harnessType   : 'codex',
            id            : 'reviewer-seat'
        }, {ownerPrincipal: principalA});

        const mockFetch = createMockForgeFetch({
            seatUsers: {
                [seatPat1]: {id: 60001, login: 'author-seat'},
                [seatPat2]: {id: 60002, login: 'reviewer-seat'}
            }
        });
        globalThis.fetch = mockFetch;

        let nowMs = T0;
        let fleet = await bootFleet({clock: () => nowMs, fetchImpl: mockFetch});

        try {
            const relay = createHostRelay({baseUrl: fleet.baseUrl, credential: OPERATOR_A_PAT, fetchImpl: mockFetch});

            // Confirm both seats through the production Fleet relay into the single tenant roster file
            const d1 = await relay.detail({seatId: 'author-seat'});
            const c1 = await relay.confirm({
                seatId          : 'author-seat',
                target          : TARGET,
                selection       : d1.selection,
                retryToken      : 'tok-ac3-1',
                family          : 'claude',
                newFamily       : true,
                model           : null,
                unattestedReason: 'ac3-author'
            });
            expect(c1.status).toBe('accepted');

            const d2 = await relay.detail({seatId: 'reviewer-seat'});
            const c2 = await relay.confirm({
                seatId          : 'reviewer-seat',
                target          : TARGET,
                selection       : d2.selection,
                retryToken      : 'tok-ac3-2',
                family          : 'gpt',
                newFamily       : true,
                model           : null,
                unattestedReason: 'ac3-reviewer'
            });
            expect(c2.status).toBe('accepted');

            // 1. Review-budget / cross-family PR verdict off the exact same single roster file
            const T1       = T0 + 10_000;
            const resolver = createTenantFamilyResolver({
                source    : readTenantFamilyRosterSource({rosterPath}),
                observedAt: T1 + 1000
            });
            const verdict = resolver.resolveVerdict({
                author           : {__typename: 'User', databaseId: 60001, login: 'author-seat'},
                authorAssociation: 'MEMBER',
                createdAt        : T0,
                headRefOid       : 'abc123',
                reviews          : [{
                    author     : {__typename: 'User', databaseId: 60002, login: 'reviewer-seat'},
                    state      : 'APPROVED',
                    submittedAt: T1,
                    commit     : {oid: 'abc123'}
                }]
            });
            expect(verdict).toMatchObject({
                qualified        : true,
                authorFamilies   : ['claude'],
                approvingFamilies: ['gpt'],
                crossFamily      : true
            });

            // 2 & 3. Real MailboxService family-addressed delivery + WakeSubscriptionService filtered wake off the same file
            const GraphService            = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default;
            const MailboxService          = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).default;
            const PermissionService       = (await import('../../../../../../ai/services/memory-core/PermissionService.mjs')).default;
            const RequestContextService   = (await import('../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs')).default;
            const WakeSubscriptionService = (await import('../../../../../../ai/services/memory-core/WakeSubscriptionService.mjs')).default;
            const LifecycleService        = (await import('../../../../../../ai/services/memory-core/lifecycle/SystemLifecycleService.mjs')).default;
            const {cleanupChromaManager}  = await import('../memory-core/util.mjs');

            if (!LifecycleService._initPromise) await LifecycleService.initAsync();
            else await LifecycleService.ready();

            const origMailboxReader = MailboxService.familySourceReader;
            const origWakeReader    = WakeSubscriptionService.familySourceReader;
            const origMailboxNow    = MailboxService._now;
            const rosterReader      = () => readTenantFamilyRosterSource({rosterPath});
            try {
                MailboxService.familySourceReader          = rosterReader;
                WakeSubscriptionService.familySourceReader = rosterReader;
                MailboxService._now                        = () => T1;

                for (const id of ['@author-seat', '@reviewer-seat']) {
                    GraphService.upsertNode({
                        id,
                        type      : 'AgentIdentity',
                        name      : id,
                        properties: {accountType: 'agent', participationStatus: 'active', modelFamily: 'spoof', family: 'spoof'}
                    });
                }
                await RequestContextService.run({agentIdentityNodeId: '@author-seat'}, () =>
                    PermissionService.grantPermission({to: '@reviewer-seat', scope: 'CAN_REPLY_TO'})
                );

                // Family-addressed mailbox delivery routes strictly via the single roster file
                const sent = await RequestContextService.run({agentIdentityNodeId: '@reviewer-seat'}, () =>
                    MailboxService.addMessage({to: 'AGENT:claude/opus', subject: 'AC-3 single ledger check', body: 'hello'})
                );
                expect(sent.status).toBe('sent');
                expect(GraphService.db.nodes.get(sent.messageId).properties.to).toBe('@author-seat');

                // Filtered wake (`whoIsOnline({family: 'claude'})`) resolves strictly `@author-seat`
                const claudeOnly = await WakeSubscriptionService.whoIsOnline({family: 'claude', verbose: true, now: new Date(T1)});
                expect(claudeOnly.agents.map(a => a.identity)).toEqual(['@author-seat']);
                expect(claudeOnly.agents[0].family).toBe('claude');
            } finally {
                MailboxService.familySourceReader          = origMailboxReader;
                WakeSubscriptionService.familySourceReader = origWakeReader;
                MailboxService._now                        = origMailboxNow;
                await cleanupChromaManager();
            }

            // 4. Provider admission stays independent of family roster availability (missing & corrupted roster still admit /fleet/probe and /fleet)
            fs.rmSync(rosterPath);
            const probeMissing = await nativeFetch(`${fleet.baseUrl}/fleet/probe`, {
                headers: {Authorization: `Bearer ${OPERATOR_A_PAT}`}
            });
            expect(probeMissing.status).toBe(200);
            const bootMissing = await postWire(fleet.baseUrl, OPERATOR_A_PAT, 'getBootIdentity', {});
            expect(bootMissing.status).toBe(200);
            expect(bootMissing.body.ok).toBe(true);

            fs.writeFileSync(rosterPath, '{corrupted', {mode: 0o600});
            const probeCorrupt = await nativeFetch(`${fleet.baseUrl}/fleet/probe`, {
                headers: {Authorization: `Bearer ${OPERATOR_A_PAT}`}
            });
            expect(probeCorrupt.status).toBe(200);
        } finally {
            await fleet.close();
        }
    });

    test('relayManualFamilyAct enforces selection, incarnation match, and response shape validation', async () => {
        const params = {
            seatId          : 'seat-1',
            target          : TARGET,
            selection       : {incarnation: 'inc-1', admissionRevision: 0, membershipRevision: 1},
            retryToken      : 'tok-relay',
            family          : 'gpt',
            newFamily       : true,
            model           : null,
            unattestedReason: 'relay-check'
        };
        const noSelection = {...params};
        delete noSelection.selection;
        expect(await relayManualFamilyAct('confirm', noSelection, () => 'inc-1', async () => { throw new Error('must not run'); }))
            .toMatchObject({status: 'refused', code: 'selection-required'});

        expect(await relayManualFamilyAct('confirm', params, () => 'inc-other', async () => { throw new Error('must not run'); }))
            .toMatchObject({status: 'conflict', code: 'selection-changed'});

        expect(await relayManualFamilyAct('confirm', params, () => 'inc-1', async () => ({status: 'accepted', kind: 'confirm', seatId: 'seat-1'})))
            .toMatchObject({status: 'unavailable', code: 'manual-family-result-invalid'});

        expect(() => createTenantRosterSeatFamilyService({target: TARGET, rosterPath: '', registry: FleetRegistryService}))
            .toThrow(/requires valid target, rosterPath, and registry/);
    });
});
