import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {
        name             : 'FamilyManualActTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {expect, test}                                    from '@playwright/test';
import fs                                                from 'node:fs';
import os                                                from 'node:os';
import path                                              from 'node:path';
import Neo                                               from 'neo.mjs/src/Neo.mjs';
import * as core                                         from 'neo.mjs/src/core/_export.mjs';
import FleetControlBridge                                from '../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import FleetManager                                      from '../../../../../../ai/services/fleet/FleetManager.mjs';
import FleetRegistryService                              from '../../../../../../ai/services/fleet/FleetRegistryService.mjs';
import ForgeConnectionRegistryService                    from '../../../../../../ai/services/fleet/ForgeConnectionRegistryService.mjs';
import SeatOperatorRegistryService                       from '../../../../../../ai/services/fleet/SeatOperatorRegistryService.mjs';
import {createManualFamilyActHandler,
        wireManualFamilyActHandler}                      from '../../../../../../ai/services/fleet/familyManualAct.mjs';
import {openFamilyPublicationJournal}                    from '../../../../../../ai/services/fleet/familyPublicationJournal.mjs';
import {dispatchFleetS1Request}                          from '../../../../../../ai/services/fleet/fleetServerPolicy.mjs';
import {startFleetServer}                                from '../../../../../../ai/services/fleet/fleetServer.mjs';
import {buildSeatTokenRegistry, mintSeatToken,
        writeSeatTokenRegistry}                              from '../../../../../../ai/mcp/server/shared/helpers/seatToken.mjs';
import {compileFoundingFamilySeed} from '../../../../../../ai/graph/identityFoundingSeed.mjs';
import {stringifyCanonicalJson}    from '../../../../../../ai/services/shared/canonicalJson.mjs';
import {familyAdmissionKey, familyLineageHead,
        familyMembershipKey}                                 from '../../../../../../ai/services/shared/identityPublicationKeys.mjs';
import {validateIdentityPublicationOperation}               from '../../../../../../ai/services/shared/identityPublicationOperation.mjs';
import {createFleetWireRequest, FLEET_WIRE_RESPONSE_STATES} from '../../../../../../src/fleet/contract/wire.mjs';

const
    nativeFetch = globalThis.fetch,
    logger      = {info() {}, warn() {}, error() {}},
    TARGET      = {planeId: 'test-plane', dataRoot: '/test/served-root'},
    ISSUER      = 'issuer-a',
    PAT         = `ghp_${'x'.repeat(36)}`,
    SUBJECT     = {authProvider: 'github', providerBaseUrl: 'https://api.github.test', providerUserId: '1001'},
    FOUNDER     = {authProvider: 'github', providerBaseUrl: 'https://api.github.test', providerUserId: '9999'},
    TIMESTAMP   = 1700000000000;

let tempRoot, fleetDir, journalDir, agentsDir, journalFile, savedState;

/** @summary Derives an independently known lineage for the test plane. */
function buildLineage(attemptId = 'attempt-a') {
    const value = {
        fingerprint: 'sha256:' + 'a'.repeat(64),
        issuer     : ISSUER,
        reservation: {attemptId, kid: 'key-a', originRunId: '11111111-1111-4111-8111-111111111111'}
    };
    return {...value, head: familyLineageHead({planeId: TARGET.planeId, ...value})};
}

/** @summary Builds a detached qualified observation for the selected operation, with its original receipt. */
function buildObservation(operation, revision) {
    const {operationId, kind} = operation;
    const baseline            = kind === 'baseline';
    const declaration         = kind === 'confirm' || kind === 'correct';
    const bindings            = baseline ? operation.bindings : [operation.binding];
    return {
        state                 : 'available',
        publicationObservation: {
            version : 1,
            target  : {...TARGET},
            revision,
            baseline: 'present',
            lineage : buildLineage(),
            founding: {revision: 1, digest: 'sha256:' + 'b'.repeat(64)},
            receipt : {
                state : 'found',
                operationId,
                digest: validateIdentityPublicationOperation(operation).digest,
                result: {
                    admissionId       : declaration ? familyAdmissionKey({planeId: TARGET.planeId, issuer: ISSUER, operationId, kind}) : null,
                    admissionRevision : baseline ? null : operation.expectedAdmissionRevision + Number(declaration),
                    admittedAt        : TIMESTAMP + revision,
                    bindingIds        : bindings.map(binding => familyMembershipKey({planeId: TARGET.planeId, ...binding})),
                    kind,
                    membershipRevision: baseline ? null : operation.expectedMembershipRevision + Number(!declaration),
                    operationId,
                    revision
                }
            }
        }
    };
}

/** @summary Builds a complete schema-valid Memory Core snapshot for one or more bindings on the subject. */
function buildSnapshot({
    seatId             = 'seat-a',
    incarnation        = 'inc-a',
    providerUsername   = 'seat-a',
    extraBindings      = [],
    memberships        = null,
    declarations       = [],
    corrections        = [],
    membershipRevision = null,
    admissionRevision  = null,
    target             = TARGET
} = {}) {
    const primaryBinding   = {subject: {...SUBJECT, providerUsername}, seatId, incarnation};
    const primaryBindingId = familyMembershipKey({planeId: TARGET.planeId, ...primaryBinding});
    const allBindings      = [
        ...extraBindings,
        {bindingId: primaryBindingId, binding: primaryBinding, currentSeatId: seatId}
    ];
    const resolvedMemberships = memberships ?? allBindings.map(entry => ({
        bindingId: entry.bindingId,
        since    : 100,
        until    : null
    }));
    const resolvedMembershipRevision = membershipRevision ?? allBindings.length;
    const resolvedAdmissionRevision  = admissionRevision ?? (declarations.length + corrections.length);
    const hasBaselineMembership      = resolvedMemberships.some(member => member.since === 100);
    const revision                   = 1 + resolvedMembershipRevision + resolvedAdmissionRevision - (hasBaselineMembership ? 1 : 0);

    const founding = structuredClone(compileFoundingFamilySeed({
        identities: [{id: '@founder', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'gpt'}}],
        subjects  : [{identityKey: '@founder', subject: FOUNDER}]
    }));

    return {
        version           : 1,
        target            : {...target},
        revision,
        baselineSince     : 100,
        founding,
        foundingRevision  : 1,
        foundingProvenance: {
            installedAt   : 90,
            issuer        : ISSUER,
            lineageHead   : buildLineage().head,
            sourceRevision: 'reviewed-source'
        },
        counts            : {
            admittedSubjects: 1,
            corrections     : corrections.length,
            declarations    : declarations.length,
            memberships     : allBindings.length,
            subjects        : 2
        },
        subjects          : [
            {
                subject           : {...SUBJECT},
                membershipRevision: resolvedMembershipRevision,
                admissionRevision : resolvedAdmissionRevision,
                bindings          : allBindings,
                source            : {
                    baselineSince: 100,
                    corrections,
                    declarations,
                    memberships  : resolvedMemberships,
                    revision
                }
            },
            {
                subject           : {...FOUNDER},
                membershipRevision: 0,
                admissionRevision : 0,
                bindings          : [],
                source            : {
                    baselineSince: 100,
                    corrections  : [],
                    declarations : [],
                    memberships  : [],
                    revision
                }
            }
        ]
    };
}

/** @summary Initializes the publication journal with an accepted baseline so declaration tests start cleanly. */
async function initJournalWithBaseline({readPublicationObservation = () => { throw new Error('unexpected observation read'); }} = {}) {
    fs.writeFileSync(journalFile, stringifyCanonicalJson({version: 1, target: TARGET, issuer: ISSUER, entries: []}) + '\n', {mode: 0o600});
    const binding = {subject: {...SUBJECT, providerUsername: 'seat-a'}, seatId: 'seat-a', incarnation: 'inc-a'};
    const lineage = buildLineage();
    let   phase   = 'absent';
    let   retainedBaseline = null;
    const journal = openFamilyPublicationJournal({
        directory                 : journalDir,
        issuer                    : ISSUER,
        readPublicationObservation: () => phase === 'absent'
            ? {
                state                 : 'available',
                publicationObservation: {
                    version : 1,
                    target  : {...TARGET},
                    revision: 0,
                    baseline: 'absent',
                    lineage,
                    founding: {revision: 1, digest: 'sha256:' + 'b'.repeat(64)},
                    receipt : {state: 'not-requested'}
                }
            }
            : buildObservation(retainedBaseline, 1),
        target                    : TARGET
    });
    const prepared = await journal.prepareBaseline({expectedLineage: lineage, capture: retain => retain([binding])});
    retainedBaseline = prepared.operation;
    phase = 'present';
    journal.recordDispatch(retainedBaseline.operationId);
    await journal.reconcile(retainedBaseline.operationId, lineage);
    return openFamilyPublicationJournal({
        directory: journalDir,
        issuer   : ISSUER,
        readPublicationObservation,
        target   : TARGET
    });
}

/** @summary Builds a closed valid confirmSeatFamily parameter payload. */
function confirmParams(overrides = {}) {
    return {
        family          : 'claude',
        model           : 'claude-opus-4-7',
        newFamily       : false,
        retryToken      : 'retry-confirm-1',
        seatId          : 'seat-a',
        target          : {...TARGET},
        unattestedReason: null,
        ...overrides
    };
}

/** @summary Builds a closed valid correctSeatFamily parameter payload. */
function correctParams(overrides = {}) {
    return {
        family           : 'claude',
        model            : 'claude-opus-4-7',
        newFamily        : false,
        reason           : 'Correct family declaration after audit.',
        retryToken       : 'retry-correct-1',
        seatId           : 'seat-a',
        target           : {...TARGET},
        targetAdmissionId: 'adm-1',
        unattestedReason : null,
        ...overrides
    };
}

/** @summary Creates a valid closed MC receipt matching an operation for test issuers. */
function receiptFor(operation, revision = 2) {
    return {
        admissionId       : familyAdmissionKey({planeId: TARGET.planeId, issuer: ISSUER, operationId: operation.operationId, kind: operation.kind}),
        admissionRevision : operation.expectedAdmissionRevision + 1,
        admittedAt        : TIMESTAMP + revision,
        bindingIds        : [familyMembershipKey({planeId: TARGET.planeId, ...operation.binding})],
        kind              : operation.kind,
        membershipRevision: operation.expectedMembershipRevision,
        operationId       : operation.operationId,
        revision
    };
}

/** @summary Starts an isolated composed Fleet HTTP server over real AuthService + dispatchFleetS1Request. */
async function startFleetHttpServer({authMiddleware = null, auth = {}, dispatch = null, manualFamilyAct = null} = {}) {
    const aiConfig = {
        allowedHosts: null,
        authMiddleware,
        auth        : {
            allowedUsers           : [],
            githubApiBaseUrl       : 'https://api.github.test',
            host                   : null,
            issuerUrl              : null,
            mode                   : authMiddleware ? 'custom' : (auth.mode ?? 'github-pat'),
            patCacheTtlSeconds     : 60,
            patDiskCachePath       : '',
            patValidationTimeoutMs : 5_000,
            pinFirstProviderSubject: false,
            trustProxyIdentity     : false,
            ...auth
        },
        fleet        : {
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
        plane        : {dataRoot: TARGET.dataRoot, id: TARGET.planeId},
        publicUrl    : 'https://agent-os.example.test/mc/mcp'
    };

    const server = await startFleetServer({
        aiConfig,
        dispatch  : dispatch ?? ((request, context) => dispatchFleetS1Request(request, FleetControlBridge, context)),
        host      : '127.0.0.1',
        logger,
        manualFamilyAct,
        planeGuard: ({aiConfig: cfg}) => ({
            dataRoot    : cfg.plane.dataRoot,
            fleetDataDir: cfg.fleet.dataDir,
            planeId     : cfg.plane.id
        }),
        port      : 0
    });

    return {
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close  : () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    };
}

/** @summary Registers the GitHub forge connection and defines a seat owned by the resulting principal. */
function setupSeatWithOperator({seatId = 'seat-a', userId = '1001', login = 'seat-a'} = {}) {
    ForgeConnectionRegistryService.initialize({actor: 'spec', apply: true});
    const {connectionId} = ForgeConnectionRegistryService.register({
        actor       : 'spec',
        apply       : true,
        authProvider: 'github',
        endpoint    : 'https://api.github.test'
    });
    const principal = `owner:${connectionId}:${userId}`;
    FleetRegistryService.defineAgent({credential: PAT, githubUsername: seatId, harnessType: 'codex'}, {ownerPrincipal: principal});
    return {connectionId, login, principal};
}

test.describe.configure({mode: 'serial'});

test.describe('familyManualAct — server-owned manual family confirmation and correction (#2032)', () => {
    test.beforeEach(() => {
        tempRoot   = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'family-manual-act-')));
        fleetDir   = path.join(tempRoot, 'fleet');
        journalDir = path.join(tempRoot, 'journal');
        agentsDir  = path.join(tempRoot, 'agents');
        fs.mkdirSync(fleetDir, {recursive: true, mode: 0o700});
        fs.mkdirSync(journalDir, {recursive: true, mode: 0o700});
        fs.mkdirSync(agentsDir, {recursive: true, mode: 0o700});
        journalFile = path.join(journalDir, 'publication-intents.json');

        savedState = {
            bridgeDeploymentState: FleetControlBridge.deploymentStateSource,
            bridgeHandler        : FleetControlBridge.manualFamilyActHandler,
            bridgeManager        : FleetControlBridge.manager,
            bridgeRegistry       : FleetControlBridge.registry,
            forgeDataDir         : ForgeConnectionRegistryService.dataDir,
            managerRoot          : FleetManager.managedRoot,
            operatorDataDir      : SeatOperatorRegistryService.dataDir,
            registryAgentsRoot   : FleetRegistryService.agentsRoot,
            registryDataDir      : FleetRegistryService.dataDir
        };

        FleetRegistryService.dataDir           = fleetDir;
        FleetRegistryService.agentsRoot        = agentsDir;
        FleetRegistryService.agents.clear();
        FleetRegistryService.loadedDir         = null;
        SeatOperatorRegistryService.dataDir    = fleetDir;
        ForgeConnectionRegistryService.dataDir = fleetDir;
        FleetControlBridge.deploymentStateSource  = null;
        FleetControlBridge.manualFamilyActHandler = null;
        FleetControlBridge.manager                = null;
        FleetControlBridge.registry               = null;
    });

    test.afterEach(() => {
        globalThis.fetch                          = nativeFetch;
        FleetControlBridge.deploymentStateSource  = savedState.bridgeDeploymentState;
        FleetControlBridge.manualFamilyActHandler = savedState.bridgeHandler;
        FleetControlBridge.manager                = savedState.bridgeManager;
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

    test('AC-1: Composed startFleetServer wires manual handler from observed plane, admits registered forge PAT for confirm & correct, cleans up on close, and refuses unauthorized callers before bridge', async () => {
        const {principal}  = setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        const observations = new Map();
        const journal      = await initJournalWithBaseline({
            readPublicationObservation: async ({operationId}) => observations.get(operationId) ?? {state: 'unavailable'}
        });
        const issued       = [];
        let   clockTick    = TIMESTAMP + 100;
        let   snapshotObj  = buildSnapshot();

        const VALID_PAT = 'pat-registered-owner';
        const UNREG_PAT = 'pat-unregistered-owner';
        globalThis.fetch     = async (input, init) => {
            if (String(input) === 'https://api.github.test/user') {
                const bearer = init.headers.Authorization?.replace(/^Bearer /, '');
                if (bearer === VALID_PAT) {
                    return new Response(JSON.stringify({id: 1001, login: 'seat-a', name: 'Owner'}), {
                        status : 200,
                        headers: {'content-type': 'application/json', 'x-oauth-scopes': 'repo'}
                    });
                }
                if (bearer === UNREG_PAT) {
                    return new Response(JSON.stringify({id: 2002, login: 'other', name: 'Other'}), {
                        status : 200,
                        headers: {'content-type': 'application/json', 'x-oauth-scopes': 'repo'}
                    });
                }
            }
            return nativeFetch(input, init);
        };

        // 1. Registered GitHub PAT via composed startFleetServer -> AuthService -> S1 -> Bridge -> Handler
        const patServer = await startFleetHttpServer({
            manualFamilyAct: {
                clock            : () => ++clockTick,
                createOperationId: kind => `op-${kind}-http-1`,
                issueOperation   : async payload => {
                    issued.push(payload);
                    const revision = payload.operation.kind === 'confirm' ? 2 : 3;
                    journal.recordDispatch(payload.operationId);
                    observations.set(payload.operationId, buildObservation(payload.operation, revision));
                    await journal.reconcile(payload.operationId, buildLineage());
                    return {state: 'accepted', receipt: receiptFor(payload.operation, revision)};
                },
                journal,
                readSnapshot: async () => ({state: 'available', snapshot: snapshotObj})
            }
        });
        expect(FleetControlBridge.manualFamilyActHandler).not.toBeNull();
        try {
            const confirmResponse = await nativeFetch(`${patServer.baseUrl}/fleet`, {
                body   : JSON.stringify(createFleetWireRequest('confirmSeatFamily', confirmParams())),
                headers: {Authorization: `Bearer ${VALID_PAT}`, 'Content-Type': 'application/json'},
                method : 'POST'
            });
            expect(confirmResponse.status).toBe(200);
            const confirmEnvelope = await confirmResponse.json();
            expect(confirmEnvelope.ok).toBe(true);
            expect(confirmEnvelope.state).toBe(FLEET_WIRE_RESPONSE_STATES.ok);
            expect(confirmEnvelope.result).toMatchObject({
                code       : null,
                kind       : 'confirm',
                operationId: 'op-confirm-http-1',
                seatId     : 'seat-a',
                status     : 'accepted'
            });
            expect(issued).toHaveLength(1);
            expect(issued[0].operation.operatorPrincipal).toBe(principal);

            // Advance snapshot with the admitted confirmation so correctSeatFamily targets it end-to-end
            const confirmAdmissionId = confirmEnvelope.result.receipt.admissionId;
            snapshotObj = buildSnapshot({
                admissionRevision: 1,
                declarations     : [{
                    admissionId      : confirmAdmissionId,
                    bindingId        : confirmEnvelope.result.receipt.bindingIds[0],
                    family           : 'claude',
                    model            : 'claude-opus-4-7',
                    operatorPrincipal: principal,
                    revision         : 2,
                    since            : issued[0].operation.effectiveAt
                }]
            });

            const correctResponse = await nativeFetch(`${patServer.baseUrl}/fleet`, {
                body   : JSON.stringify(createFleetWireRequest('correctSeatFamily', correctParams({
                    family           : 'gpt',
                    model            : 'gpt-5',
                    targetAdmissionId: confirmAdmissionId
                }))),
                headers: {Authorization: `Bearer ${VALID_PAT}`, 'Content-Type': 'application/json'},
                method : 'POST'
            });
            expect(correctResponse.status).toBe(200);
            const correctEnvelope = await correctResponse.json();
            expect(correctEnvelope.ok).toBe(true);
            expect(correctEnvelope.state).toBe(FLEET_WIRE_RESPONSE_STATES.ok);
            expect(correctEnvelope.result).toMatchObject({
                code       : null,
                kind       : 'correct',
                operationId: 'op-correct-http-1',
                seatId     : 'seat-a',
                status     : 'accepted'
            });
            expect(issued).toHaveLength(2);
            expect(issued[1].operation.operatorPrincipal).toBe(principal);
            expect(issued[1].operation.targetAdmissionId).toBe(confirmAdmissionId);
        } finally {
            await patServer.close();
        }
        expect(FleetControlBridge.manualFamilyActHandler).toBeNull();

        // 2. Unregistered forge endpoint -> refused at S1 before reaching FleetControlBridge
        const unregBridgeCalls = [];
        const unregServer      = await startFleetHttpServer({
            auth    : {githubApiBaseUrl: 'https://unregistered.github.test'},
            dispatch: (request, context) => {
                const spyBridge = {
                    confirmSeatFamily: (...args) => { unregBridgeCalls.push(args); return FleetControlBridge.confirmSeatFamily(...args); },
                    correctSeatFamily: (...args) => { unregBridgeCalls.push(args); return FleetControlBridge.correctSeatFamily(...args); }
                };
                return dispatchFleetS1Request(request, spyBridge, context);
            }
        });
        globalThis.fetch = async (input, init) => {
            if (String(input) === 'https://unregistered.github.test/user') {
                return new Response(JSON.stringify({id: 1001, login: 'seat-a', name: 'Owner'}), {
                    status : 200,
                    headers: {'content-type': 'application/json'}
                });
            }
            return nativeFetch(input, init);
        };
        try {
            for (const method of ['confirmSeatFamily', 'correctSeatFamily']) {
                const params = method === 'confirmSeatFamily' ? confirmParams() : correctParams();
                const res    = await nativeFetch(`${unregServer.baseUrl}/fleet`, {
                    body   : JSON.stringify(createFleetWireRequest(method, params)),
                    headers: {Authorization: `Bearer ${UNREG_PAT}`, 'Content-Type': 'application/json'},
                    method : 'POST'
                });
                const body = await res.json();
                expect(body.ok).toBe(false);
                expect(body.state).toBe(FLEET_WIRE_RESPONSE_STATES.refused);
                expect(body.error).toContain('forge-resolved admission subject');
            }
            expect(unregBridgeCalls).toEqual([]);
        } finally {
            await unregServer.close();
        }

        // 3. Real AuthService in seat-token mode -> refused at S1 before reaching FleetControlBridge
        const seatTokenPath = path.join(tempRoot, 'seat-tokens.json');
        const minted        = mintSeatToken({agentIdentityNodeId: 'AGENT_IDENTITY:@seat-a'});
        writeSeatTokenRegistry(seatTokenPath, buildSeatTokenRegistry({
            generation: 1,
            planeId   : TARGET.planeId,
            rows      : [minted.row]
        }));
        const seatTokenBridgeCalls = [];
        const seatTokenServer      = await startFleetHttpServer({
            auth    : {mode: 'seat-token', seatTokenRegistryPath: seatTokenPath},
            dispatch: (request, context) => {
                const spyBridge = {
                    confirmSeatFamily: (...args) => { seatTokenBridgeCalls.push(args); return FleetControlBridge.confirmSeatFamily(...args); },
                    correctSeatFamily: (...args) => { seatTokenBridgeCalls.push(args); return FleetControlBridge.correctSeatFamily(...args); }
                };
                return dispatchFleetS1Request(request, spyBridge, context);
            }
        });
        try {
            for (const method of ['confirmSeatFamily', 'correctSeatFamily']) {
                const params = method === 'confirmSeatFamily' ? confirmParams() : correctParams();
                const res    = await nativeFetch(`${seatTokenServer.baseUrl}/fleet`, {
                    body   : JSON.stringify(createFleetWireRequest(method, params)),
                    headers: {Authorization: `Bearer ${minted.token}`, 'Content-Type': 'application/json'},
                    method : 'POST'
                });
                const body = await res.json();
                expect(body.ok).toBe(false);
                expect(body.state).toBe(FLEET_WIRE_RESPONSE_STATES.refused);
                expect(body.error).toContain('forge-resolved admission subject');
            }
            expect(seatTokenBridgeCalls).toEqual([]);
        } finally {
            await seatTokenServer.close();
        }

        // 4. Possession-only (local-bearer) and OIDC subjects -> refused at S1 before reaching FleetControlBridge
        const otherAuthSubjects = [
            {label: 'local-bearer', auth: {userId: 'local', source: 'local-bearer'}},
            {label: 'oidc',         auth: {userId: 'oidc-u', source: 'oidc', authProvider: 'oidc', providerBaseUrl: 'https://idp.example', providerUserId: 'f3b2'}}
        ];
        for (const item of otherAuthSubjects) {
            const bridgeCalls = [];
            const server      = await startFleetHttpServer({
                authMiddleware(req, res, next) {
                    req.auth = item.auth;
                    next();
                },
                dispatch: (request, context) => {
                    const spyBridge = {
                        confirmSeatFamily: (...args) => { bridgeCalls.push(args); return FleetControlBridge.confirmSeatFamily(...args); },
                        correctSeatFamily: (...args) => { bridgeCalls.push(args); return FleetControlBridge.correctSeatFamily(...args); }
                    };
                    return dispatchFleetS1Request(request, spyBridge, context);
                }
            });
            try {
                for (const method of ['confirmSeatFamily', 'correctSeatFamily']) {
                    const params = method === 'confirmSeatFamily' ? confirmParams() : correctParams();
                    const res    = await nativeFetch(`${server.baseUrl}/fleet`, {
                        body   : JSON.stringify(createFleetWireRequest(method, params)),
                        headers: {'Content-Type': 'application/json'},
                        method : 'POST'
                    });
                    const body = await res.json();
                    expect(body.ok, item.label).toBe(false);
                    expect(body.state, item.label).toBe(FLEET_WIRE_RESPONSE_STATES.refused);
                    expect(body.error, item.label).toContain('forge-resolved admission subject');
                }
                expect(bridgeCalls, item.label).toEqual([]);
            } finally {
                await server.close();
            }
        }
    });

    test('AC-1: Composed startFleetServer without manualFamilyAct answers unavailable for valid admitted requests, fails closed on forged/invalid input, and wireManualFamilyActHandler requires a bridge', async () => {
        let missingBridgeError = null;
        try {
            wireManualFamilyActHandler({target: TARGET});
        } catch (error) {
            missingBridgeError = error;
        }
        expect(missingBridgeError?.code).toBe('invalid-manual-family-handler-binding');

        setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        const VALID_PAT = 'pat-registered-owner';
        globalThis.fetch = async (input, init) => {
            if (String(input) === 'https://api.github.test/user' &&
                init.headers.Authorization === `Bearer ${VALID_PAT}`) {
                return new Response(JSON.stringify({id: 1001, login: 'seat-a', name: 'Owner'}), {
                    status : 200,
                    headers: {'content-type': 'application/json', 'x-oauth-scopes': 'repo'}
                });
            }
            return nativeFetch(input, init);
        };

        const unwiredServer = await startFleetHttpServer();
        expect(FleetControlBridge.manualFamilyActHandler).toBeNull();
        try {
            for (const method of ['confirmSeatFamily', 'correctSeatFamily']) {
                const params = method === 'confirmSeatFamily' ? confirmParams() : correctParams();
                const res    = await nativeFetch(`${unwiredServer.baseUrl}/fleet`, {
                    body   : JSON.stringify(createFleetWireRequest(method, params)),
                    headers: {Authorization: `Bearer ${VALID_PAT}`, 'Content-Type': 'application/json'},
                    method : 'POST'
                });
                expect(res.status, method).toBe(200);
                const envelope = await res.json();
                expect(envelope.ok, method).toBe(true);
                expect(envelope.state, method).toBe(FLEET_WIRE_RESPONSE_STATES.ok);
                expect(envelope.result, method).toMatchObject({
                    code  : 'manual-family-handler-not-wired',
                    kind  : method === 'confirmSeatFamily' ? 'confirm' : 'correct',
                    seatId: 'seat-a',
                    status: 'unavailable'
                });
            }

            // Forged provenance and invalid input must fail closed before unwired fallback
            const forgedRes = await nativeFetch(`${unwiredServer.baseUrl}/fleet`, {
                body   : JSON.stringify(createFleetWireRequest('confirmSeatFamily', confirmParams({
                    operatorPrincipal: 'owner:forged:1001'
                }))),
                headers: {Authorization: `Bearer ${VALID_PAT}`, 'Content-Type': 'application/json'},
                method : 'POST'
            });
            expect((await forgedRes.json()).result).toMatchObject({
                code  : 'forged-provenance',
                kind  : 'confirm',
                seatId: 'seat-a',
                status: 'refused'
            });

            const invalidTokenRes = await nativeFetch(`${unwiredServer.baseUrl}/fleet`, {
                body   : JSON.stringify(createFleetWireRequest('confirmSeatFamily', confirmParams({
                    retryToken: '   '
                }))),
                headers: {Authorization: `Bearer ${VALID_PAT}`, 'Content-Type': 'application/json'},
                method : 'POST'
            });
            expect((await invalidTokenRes.json()).result).toMatchObject({
                code  : 'invalid-retry-token',
                kind  : 'confirm',
                seatId: 'seat-a',
                status: 'refused'
            });

            const invalidShapeRes = await nativeFetch(`${unwiredServer.baseUrl}/fleet`, {
                body   : JSON.stringify(createFleetWireRequest('confirmSeatFamily', {
                    ...confirmParams(),
                    unexpectedField: true
                })),
                headers: {Authorization: `Bearer ${VALID_PAT}`, 'Content-Type': 'application/json'},
                method : 'POST'
            });
            expect((await invalidShapeRes.json()).result).toMatchObject({
                code  : 'invalid-input',
                kind  : 'confirm',
                seatId: 'seat-a',
                status: 'refused'
            });
        } finally {
            await unwiredServer.close();
        }
        expect(FleetControlBridge.manualFamilyActHandler).toBeNull();
    });

    test('AC-1: Forged provenance, direct seat-token/missing-principal admission, and wrong targets are refused fail-closed on both wired and unwired bridge', async () => {
        const {principal} = setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        const journal     = await initJournalWithBaseline();
        let   issuerCalls = 0;

        const wireHandler = () => {
            FleetControlBridge.manualFamilyActHandler = createManualFamilyActHandler({
                clock            : () => TIMESTAMP + 100,
                createOperationId: kind => `op-${kind}-1`,
                issueOperation   : async () => { issuerCalls++; return {state: 'accepted'}; },
                journal,
                readSnapshot     : async () => ({state: 'available', snapshot: buildSnapshot()}),
                registry         : FleetRegistryService,
                target           : TARGET
            });
        };

        const forgedPayloads = [
            ['operatorPrincipal', {operatorPrincipal: principal}],
            ['ownerPrincipal',    {ownerPrincipal: principal}],
            ['principal',         {principal}],
            ['provenance',        {provenance: {actor: principal}}],
            ['binding',           {binding: {seatId: 'seat-a', incarnation: 'inc-a', subject: {...SUBJECT, providerUsername: 'seat-a'}}}],
            ['operationId',       {operationId: 'op-forged-1'}],
            ['signature',         {signature: 'forged-sig'}]
        ];

        for (const wired of [false, true]) {
            FleetControlBridge.manualFamilyActHandler = null;
            if (wired) wireHandler();

            for (const [field, patch] of forgedPayloads) {
                const cRes = await FleetControlBridge.confirmSeatFamily(confirmParams(patch), {ownerPrincipal: principal});
                expect(cRes, `confirm wired=${wired} ${field}`).toMatchObject({status: 'refused', code: 'forged-provenance', kind: 'confirm', seatId: 'seat-a'});

                const rRes = await FleetControlBridge.correctSeatFamily(correctParams(patch), {ownerPrincipal: principal});
                expect(rRes, `correct wired=${wired} ${field}`).toMatchObject({status: 'refused', code: 'forged-provenance', kind: 'correct', seatId: 'seat-a'});
            }

            // Direct calls with seat credentials or missing/malformed principal
            for (const badAdmission of [
                {admission: {source: 'seat-token', ownerPrincipal: principal}, expected: 'seat-credential-refused'},
                {admission: {authSource: 'seat-token', ownerPrincipal: principal}, expected: 'seat-credential-refused'},
                {admission: {isSeatCredential: true, ownerPrincipal: principal}, expected: 'seat-credential-refused'},
                {admission: null, expected: 'no-principal'},
                {admission: {}, expected: 'no-principal'},
                {admission: {ownerPrincipal: 'not-an-owner-principal'}, expected: 'no-principal'}
            ]) {
                expect(await FleetControlBridge.confirmSeatFamily(confirmParams(), badAdmission.admission))
                    .toMatchObject({status: 'refused', code: badAdmission.expected, kind: 'confirm'});
                expect(await FleetControlBridge.correctSeatFamily(correctParams(), badAdmission.admission))
                    .toMatchObject({status: 'refused', code: badAdmission.expected, kind: 'correct'});
            }
        }

        // Wrong target (planeId mismatch, dataRoot mismatch, and snapshot target mismatch) refuse before touching journal or issuer
        wireHandler();
        const beforeJournal = fs.readFileSync(journalFile, 'utf8');

        expect(await FleetControlBridge.confirmSeatFamily(
            confirmParams({target: {planeId: 'other-plane', dataRoot: TARGET.dataRoot}}),
            {ownerPrincipal: principal}
        )).toMatchObject({status: 'refused', code: 'target-mismatch', kind: 'confirm'});

        expect(await FleetControlBridge.confirmSeatFamily(
            confirmParams({target: {planeId: TARGET.planeId, dataRoot: '/other/root'}}),
            {ownerPrincipal: principal}
        )).toMatchObject({status: 'refused', code: 'target-mismatch', kind: 'confirm'});

        FleetControlBridge.manualFamilyActHandler = createManualFamilyActHandler({
            clock            : () => TIMESTAMP + 100,
            createOperationId: kind => `op-${kind}-mismatch`,
            issueOperation   : async () => { issuerCalls++; return {state: 'accepted'}; },
            journal,
            readSnapshot     : async () => ({
                state   : 'available',
                snapshot: buildSnapshot({target: {planeId: 'other-plane', dataRoot: TARGET.dataRoot}})
            }),
            registry: FleetRegistryService,
            target  : TARGET
        });
        expect(await FleetControlBridge.confirmSeatFamily(confirmParams(), {ownerPrincipal: principal}))
            .toMatchObject({status: 'refused', code: 'family-snapshot-target-mismatch', kind: 'confirm'});

        expect(issuerCalls).toBe(0);
        expect(fs.readFileSync(journalFile, 'utf8')).toBe(beforeJournal);
    });

    test('a manual act checks the selected seat and revisions before retaining it, and retries the original selection', async () => {
        const {principal} = setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        const journal = await initJournalWithBaseline(),
              initial = fs.readFileSync(journalFile, 'utf8'),
              incarnation = FleetRegistryService.getDefinition('seat-a').bindingIncarnation,
              selection = {incarnation, admissionRevision: 0, membershipRevision: 1},
              calls = [];
        let snapshot = buildSnapshot({incarnation});
        const handler = createManualFamilyActHandler({
            clock            : () => TIMESTAMP + 100,
            createOperationId: () => 'op-selected-confirm',
            issueOperation   : async ({operation}) => {
                calls.push(operation);
                return {state: 'pending'};
            },
            journal,
            readSnapshot     : async () => ({state: 'available', snapshot}),
            registry         : FleetRegistryService,
            target           : TARGET
        });
        const admission = {ownerPrincipal: principal};

        for (const mismatch of [{incarnation: 'replacement'}, {admissionRevision: 1}, {membershipRevision: 2}]) {
            const stale = {...selection, ...mismatch};
            expect(await handler.confirmSeatFamily(confirmParams({selection: stale}), admission))
                .toMatchObject({status: 'conflict', code: 'selection-changed'});
            expect(await handler.correctSeatFamily(correctParams({selection: stale}), admission))
                .toMatchObject({status: 'conflict', code: 'selection-changed'});
        }
        expect(await handler.confirmSeatFamily(confirmParams({selection: {...selection, operatorPrincipal: principal}}), admission))
            .toMatchObject({status: 'refused', code: 'invalid-selection'});
        expect(fs.readFileSync(journalFile, 'utf8')).toBe(initial);
        expect(calls).toEqual([]);

        const params = confirmParams({selection});
        const first = await handler.confirmSeatFamily(params, admission);
        expect(first).toMatchObject({status: 'pending', operationId: 'op-selected-confirm'});
        expect(calls[0]).toMatchObject({
            operatorPrincipal: principal, binding: {incarnation},
            expectedAdmissionRevision: 0, expectedMembershipRevision: 1
        });

        snapshot = buildSnapshot({incarnation: 'replacement'});
        const changed = await handler.confirmSeatFamily({...params, selection: {...selection, incarnation: 'replacement'}}, admission);
        expect(changed).toMatchObject({status: 'conflict', code: 'intent-conflict'});
        expect(calls).toHaveLength(1);
        const retry = await handler.confirmSeatFamily(params, admission);
        expect(retry).toMatchObject({status: 'pending', operationId: first.operationId, digest: first.digest});
        expect(calls[1]).toEqual(calls[0]);

        snapshot = buildSnapshot({incarnation});
        const removal = FleetRegistryService.beginAgentRemoval('seat-a', {removalId: 'selection-retire',
            expectedIncarnation: incarnation, ownerPrincipal: principal});
        expect(removal.state).toBe('pending');
        const late = await handler.confirmSeatFamily({...params, retryToken: 'late-retirement-confirm'}, admission);
        expect(late).toMatchObject({status: 'conflict', code: 'pending-retirement'});
        expect(journal.readByIntent({principal, seatId: 'seat-a', retryToken: 'late-retirement-confirm'})).toBeNull();
        expect(calls).toHaveLength(2);
    });

    test('AC-1: Preserves all 5 distinct operatesSeat failure codes and former operator refusal after transfer', async () => {
        const {connectionId, principal: principalA} = setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        const principalB                            = `owner:${connectionId}:2002`;
        FleetRegistryService.defineAgent({credential: PAT, githubUsername: 'unowned-seat', harnessType: 'codex'});

        const journal     = await initJournalWithBaseline();
        let   issuerCalls = 0;

        const handlerWithRegistry = registry => createManualFamilyActHandler({
            clock            : () => TIMESTAMP + 100,
            createOperationId: kind => `op-${kind}-1`,
            issueOperation   : async () => { issuerCalls++; return {state: 'accepted'}; },
            journal,
            readSnapshot     : async () => ({state: 'available', snapshot: buildSnapshot()}),
            registry,
            target           : TARGET
        });

        // Real registry cases: unknown-seat, unowned, other-operator, operator-relation-unavailable
        const realHandler = handlerWithRegistry(FleetRegistryService);
        expect(await realHandler.confirmSeatFamily(confirmParams({seatId: 'missing-seat'}), {ownerPrincipal: principalA}))
            .toMatchObject({status: 'refused', code: 'unknown-seat'});
        expect(await realHandler.confirmSeatFamily(confirmParams({seatId: 'unowned-seat'}), {ownerPrincipal: principalA}))
            .toMatchObject({status: 'refused', code: 'unowned'});
        expect(await realHandler.confirmSeatFamily(confirmParams({seatId: 'seat-a'}), {ownerPrincipal: principalB}))
            .toMatchObject({status: 'refused', code: 'other-operator'});

        // Transfer seat-a from A to B -> former operator A is now refused with 'other-operator'
        const transferred = SeatOperatorRegistryService.transfer({
            actor: 'plane-admin', apply: true, from: principalA, seat: 'seat-a', to: principalB
        });
        expect(transferred).toMatchObject({ok: true});
        expect(await realHandler.confirmSeatFamily(confirmParams({seatId: 'seat-a'}), {ownerPrincipal: principalA}))
            .toMatchObject({status: 'refused', code: 'other-operator'});

        // Corrupt seat-operators.json -> real operatesSeat returns {operates: false, reason: 'unavailable'} -> 'operator-relation-unavailable'
        const storeFile     = path.join(fleetDir, 'seat-operators.json');
        const operatorBytes = fs.readFileSync(storeFile, 'utf8');
        fs.writeFileSync(storeFile, '{"schema": 1');
        try {
            expect(await realHandler.confirmSeatFamily(confirmParams({seatId: 'seat-a'}), {ownerPrincipal: principalB}))
                .toMatchObject({status: 'unavailable', code: 'operator-relation-unavailable'});
        } finally {
            fs.writeFileSync(storeFile, operatorBytes);
        }

        // Also prove 'no-principal' from registry.operatesSeat is preserved distinctly (never collapsed)
        const noPrincipalHandler = handlerWithRegistry({
            operatesSeat: () => ({operates: false, reason: 'no-principal'})
        });
        expect(await noPrincipalHandler.confirmSeatFamily(confirmParams({seatId: 'seat-a'}), {ownerPrincipal: principalB}))
            .toMatchObject({status: 'refused', code: 'no-principal'});

        expect(issuerCalls).toBe(0);
    });

    test('AC-1: Issuance-boundary recheck catches mid-flight transfer/removal/unreadable store before issueOperation AND authorize() callback rechecks live', async () => {
        const {connectionId, principal: principalA} = setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        const principalB                            = `owner:${connectionId}:2002`;
        const journal                               = await initJournalWithBaseline();

        // Scenario 1: Transferred during async readSnapshot() -> caught at issuance boundary with ZERO issueOperation calls
        let   issuerCalls     = 0;
        const transferHandler = createManualFamilyActHandler({
            clock            : () => TIMESTAMP + 100,
            createOperationId: kind => `op-${kind}-recheck-1`,
            issueOperation   : async () => { issuerCalls++; return {state: 'accepted'}; },
            journal,
            readSnapshot     : async () => {
                SeatOperatorRegistryService.transfer({
                    actor: 'plane-admin', apply: true, from: principalA, seat: 'seat-a', to: principalB
                });
                return {state: 'available', snapshot: buildSnapshot()};
            },
            registry: FleetRegistryService,
            target  : TARGET
        });
        expect(await transferHandler.confirmSeatFamily(confirmParams({retryToken: 'retry-tx'}), {ownerPrincipal: principalA}))
            .toMatchObject({status: 'refused', code: 'other-operator', operationId: 'op-confirm-recheck-1'});
        expect(issuerCalls).toBe(0);

        // Scenario 2: Seat removed during async readSnapshot() -> caught as 'unknown-seat' with ZERO issueOperation calls
        const removeHandler = createManualFamilyActHandler({
            clock            : () => TIMESTAMP + 101,
            createOperationId: kind => `op-${kind}-recheck-2`,
            issueOperation   : async () => { issuerCalls++; return {state: 'accepted'}; },
            journal,
            readSnapshot     : async () => {
                FleetRegistryService.removeAgent('seat-a');
                return {state: 'available', snapshot: buildSnapshot()};
            },
            registry: FleetRegistryService,
            target  : TARGET
        });
        expect(await removeHandler.confirmSeatFamily(confirmParams({retryToken: 'retry-rm'}), {ownerPrincipal: principalB}))
            .toMatchObject({status: 'refused', code: 'unknown-seat', operationId: 'op-confirm-recheck-2'});
        expect(issuerCalls).toBe(0);

        // Scenario 3: Operator store becomes unreadable during async readSnapshot() -> caught as 'operator-relation-unavailable'
        FleetRegistryService.defineAgent({credential: PAT, githubUsername: 'seat-a', harnessType: 'codex'}, {ownerPrincipal: principalA});
        const storeFile      = path.join(fleetDir, 'seat-operators.json');
        const operatorBytes  = fs.readFileSync(storeFile, 'utf8');
        const corruptHandler = createManualFamilyActHandler({
            clock            : () => TIMESTAMP + 102,
            createOperationId: kind => `op-${kind}-recheck-3`,
            issueOperation   : async () => { issuerCalls++; return {state: 'accepted'}; },
            journal,
            readSnapshot     : async () => {
                fs.writeFileSync(storeFile, '{corrupt');
                return {state: 'available', snapshot: buildSnapshot()};
            },
            registry: FleetRegistryService,
            target  : TARGET
        });
        try {
            expect(await corruptHandler.confirmSeatFamily(confirmParams({retryToken: 'retry-corrupt'}), {ownerPrincipal: principalA}))
                .toMatchObject({status: 'unavailable', code: 'operator-relation-unavailable', operationId: 'op-confirm-recheck-3'});
            expect(issuerCalls).toBe(0);
        } finally {
            fs.writeFileSync(storeFile, operatorBytes);
        }

        // Scenario 4: authorize() callback passed to issueOperation rechecks operatesSeat live mid-issuance
        let liveAuthBefore, liveAuthAfter;
        const midIssuanceHandler = createManualFamilyActHandler({
            clock            : () => TIMESTAMP + 103,
            createOperationId: kind => `op-${kind}-recheck-4`,
            issueOperation   : async ({authorize}) => {
                liveAuthBefore = authorize();
                SeatOperatorRegistryService.transfer({
                    actor: 'plane-admin', apply: true, from: principalA, seat: 'seat-a', to: principalB
                });
                liveAuthAfter = authorize();
                return {state: 'refused', code: liveAuthAfter.code};
            },
            journal,
            readSnapshot: async () => ({state: 'available', snapshot: buildSnapshot()}),
            registry    : FleetRegistryService,
            target      : TARGET
        });
        const midRes = await midIssuanceHandler.confirmSeatFamily(confirmParams({retryToken: 'retry-mid'}), {ownerPrincipal: principalA});
        expect(liveAuthBefore).toEqual({authorized: true});
        expect(liveAuthAfter).toEqual({authorized: false, code: 'other-operator'});
        expect(midRes).toMatchObject({status: 'refused', code: 'other-operator'});
    });

    test('AC-2: Retry recovers exact operationId/effectiveAt/digest across restarts while pending AND after MC acceptance without false conflict; changed intent returns conflict', async () => {
        const {principal} = setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        const journal     = await initJournalWithBaseline();
        let   clockValue  = TIMESTAMP + 500;
        let   idCounter   = 0;
        let   snapshotObj = buildSnapshot();
        let   issuerCalls = [];

        const makeHandler = (customJournal = journal, issueFn = null) => createManualFamilyActHandler({
            clock            : () => ++clockValue,
            createOperationId: kind => `op-${kind}-${++idCounter}`,
            issueOperation   : issueFn ?? (async payload => {
                issuerCalls.push(payload);
                return {state: 'pending', code: 'awaiting-mc'};
            }),
            journal     : customJournal,
            readSnapshot: async () => ({state: 'available', snapshot: snapshotObj}),
            registry    : FleetRegistryService,
            target      : TARGET
        });

        // 1. First attempt prepares & leaves operation in 'prepared' (transient failure before dispatch)
        const handler1 = makeHandler();
        const firstRes = await handler1.confirmSeatFamily(confirmParams({retryToken: 'retry-stable'}), {ownerPrincipal: principal});
        expect(firstRes).toMatchObject({
            kind       : 'confirm',
            operationId: 'op-confirm-1',
            seatId     : 'seat-a',
            status     : 'pending'
        });
        const retainedBefore = journal.read('op-confirm-1');

        // 2. Restart (fresh journal + fresh handler) while still prepared -> recovers EXACT operationId, effectiveAt, canonicalOperation, digest
        const reopenedJournal = openFamilyPublicationJournal({
            directory                 : journalDir,
            issuer                    : ISSUER,
            readPublicationObservation: () => { throw new Error('not reconciled yet'); },
            target                    : TARGET
        });
        const handler2 = makeHandler(reopenedJournal, async payload => {
            issuerCalls.push(payload);
            reopenedJournal.recordDispatch(payload.operationId);
            return {state: 'dispatched', code: 'in-flight'};
        });
        const retryPrepared = await handler2.confirmSeatFamily(confirmParams({retryToken: 'retry-stable'}), {ownerPrincipal: principal});
        expect(retryPrepared.operationId).toBe(firstRes.operationId);
        expect(retryPrepared.digest).toBe(firstRes.digest);
        expect(issuerCalls[1].operation.effectiveAt).toBe(retainedBefore.operation.effectiveAt);
        expect(issuerCalls[1].canonicalOperation).toBe(retainedBefore.canonicalOperation);

        // 3. MC accepts and snapshot advances admissionRevision 0 -> 1; reconcile journal then retry after restart
        const acceptedOp = retainedBefore.operation;
        const obsJournal = openFamilyPublicationJournal({
            directory                 : journalDir,
            issuer                    : ISSUER,
            readPublicationObservation: () => buildObservation(acceptedOp, 2),
            target                    : TARGET
        });
        await obsJournal.reconcile(acceptedOp.operationId, buildLineage());
        snapshotObj = buildSnapshot({
            admissionRevision: 1,
            declarations     : [{
                admissionId      : familyAdmissionKey({planeId: TARGET.planeId, issuer: ISSUER, operationId: acceptedOp.operationId, kind: 'confirm'}),
                bindingId        : familyMembershipKey({planeId: TARGET.planeId, ...acceptedOp.binding}),
                family           : acceptedOp.family,
                model            : acceptedOp.model,
                operatorPrincipal: principal,
                revision         : 2,
                since            : TIMESTAMP + 501
            }]
        });

        const callsBeforeAcceptedRetry = issuerCalls.length;
        const handler3                 = makeHandler(openFamilyPublicationJournal({
            directory                 : journalDir,
            issuer                    : ISSUER,
            readPublicationObservation: () => { throw new Error('unused'); },
            target                    : TARGET
        }));
        const acceptedRetry = await handler3.confirmSeatFamily(confirmParams({retryToken: 'retry-stable'}), {ownerPrincipal: principal});
        expect(acceptedRetry).toMatchObject({
            code       : null,
            digest     : firstRes.digest,
            kind       : 'confirm',
            operationId: firstRes.operationId,
            receipt    : receiptFor(acceptedOp, 2),
            seatId     : 'seat-a',
            status     : 'accepted'
        });
        expect(issuerCalls.length).toBe(callsBeforeAcceptedRetry);

        // 4. Same retryToken with ANY changed semantic field returns conflict with zero issuer calls
        for (const patch of [
            {family: 'gpt'},
            {newFamily: true},
            {model: null, unattestedReason: 'Operator attested family without model probe'},
            {model: 'claude-sonnet-4-6'}
        ]) {
            const conflict = await handler3.confirmSeatFamily(confirmParams({retryToken: 'retry-stable', ...patch}), {ownerPrincipal: principal});
            expect(conflict).toMatchObject({status: 'conflict', code: 'intent-conflict', kind: 'confirm', seatId: 'seat-a'});
        }
        // Switching confirm -> correct on the same retryToken also returns conflict
        const switchKind = await handler3.correctSeatFamily(correctParams({retryToken: 'retry-stable'}), {ownerPrincipal: principal});
        expect(switchKind).toMatchObject({status: 'conflict', code: 'intent-conflict', kind: 'correct', seatId: 'seat-a'});

        // Also test correction retry conflicts on reason, targetAdmissionId, unattestedReason
        const correctHandler = makeHandler(obsJournal, async payload => {
            issuerCalls.push(payload);
            return {state: 'pending'};
        });
        const admissionId  = familyAdmissionKey({planeId: TARGET.planeId, issuer: ISSUER, operationId: acceptedOp.operationId, kind: 'confirm'});
        const firstCorrect = await correctHandler.correctSeatFamily(correctParams({
            retryToken       : 'retry-correct-stable',
            targetAdmissionId: admissionId
        }), {ownerPrincipal: principal});
        expect(firstCorrect.status).toBe('pending');
        const callsBeforeCorrectConflict = issuerCalls.length;
        for (const patch of [
            {reason: 'Different correction reason.'},
            {targetAdmissionId: 'adm-different'},
            {model: null, unattestedReason: 'Changed to unattested'}
        ]) {
            expect(await correctHandler.correctSeatFamily(correctParams({
                retryToken       : 'retry-correct-stable',
                targetAdmissionId: admissionId,
                ...patch
            }), {ownerPrincipal: principal})).toMatchObject({status: 'conflict', code: 'intent-conflict'});
        }
        expect(issuerCalls.length).toBe(callsBeforeCorrectConflict);
    });

    test('AC-2: Literal model: null + unattestedReason + newFamily: true retained verbatim even when seat has a declared model; validates model/unattestedReason pairing', async () => {
        const {principal} = setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        // Seat has a declared model in FleetRegistryService, which must NOT be inherited when caller passes model: null
        FleetRegistryService.configureAgent({id: 'seat-a', model: 'claude-opus-4-7', reasoningEffort: 'high'});
        expect(FleetRegistryService.getAgent('seat-a').model).toBe('claude-opus-4-7');

        const journal = await initJournalWithBaseline();
        const issued  = [];
        const handler = createManualFamilyActHandler({
            clock            : () => TIMESTAMP + 200,
            createOperationId: kind => `op-${kind}-unattested`,
            issueOperation   : async payload => {
                issued.push(payload);
                journal.recordDispatch(payload.operationId);
                return {state: 'accepted', receipt: receiptFor(payload.operation, 2)};
            },
            journal,
            readSnapshot: async () => ({state: 'available', snapshot: buildSnapshot()}),
            registry    : FleetRegistryService,
            target      : TARGET
        });

        // Validation rules: attested model requires null unattestedReason; model: null requires non-empty unattestedReason
        expect(await handler.confirmSeatFamily(confirmParams({
            model           : 'claude-opus-4-7',
            unattestedReason: 'Should be null when model is attested'
        }), {ownerPrincipal: principal})).toMatchObject({status: 'refused', code: 'invalid-model'});

        expect(await handler.confirmSeatFamily(confirmParams({
            model           : null,
            unattestedReason: null
        }), {ownerPrincipal: principal})).toMatchObject({status: 'refused', code: 'invalid-unattested-reason'});

        expect(await handler.confirmSeatFamily(confirmParams({
            model           : null,
            unattestedReason: '   '
        }), {ownerPrincipal: principal})).toMatchObject({status: 'refused', code: 'invalid-unattested-reason'});

        // Valid unattested novel-family confirmation retains literal null + reason + newFamily: true verbatim
        const res = await handler.confirmSeatFamily(confirmParams({
            family          : 'novel-family',
            model           : null,
            newFamily       : true,
            retryToken      : 'retry-unattested',
            unattestedReason: 'Operator attested family without model probe'
        }), {ownerPrincipal: principal});
        expect(res).toMatchObject({status: 'accepted', code: null});

        const retained = journal.read('op-confirm-unattested');
        expect(retained.operation.model).toBeNull();
        expect(retained.operation.unattestedReason).toBe('Operator attested family without model probe');
        expect(retained.operation.newFamily).toBe(true);
        expect(retained.operation.family).toBe('novel-family');
        expect(retained.operation.operatorPrincipal).toBe(principal);
        expect(issued[0].operation.model).toBeNull();
    });

    test('AC-2: Model configuration/read-back and Start do NOT activate family or write to publication-intents.json', async () => {
        setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        fs.writeFileSync(journalFile, stringifyCanonicalJson({version: 1, target: TARGET, issuer: ISSUER, entries: []}) + '\n', {mode: 0o600});
        const journalBefore = fs.readFileSync(journalFile, 'utf8');

        let confirmCalls = 0;
        FleetControlBridge.manualFamilyActHandler = {
            confirmSeatFamily: () => { confirmCalls++; throw new Error('must not be called'); },
            correctSeatFamily: () => { confirmCalls++; throw new Error('must not be called'); }
        };
        const startCalls = [];
        FleetControlBridge.manager = {
            startAgent: async id => { startCalls.push(id); return {id, state: 'running'}; }
        };

        // Configure model + reasoningEffort and read back
        const configured = FleetRegistryService.configureAgent({id: 'seat-a', model: 'claude-opus-4-7', reasoningEffort: 'high'});
        expect(configured).toMatchObject({id: 'seat-a', model: 'claude-opus-4-7', reasoningEffort: 'high'});
        const readBack = FleetRegistryService.getAgent('seat-a');
        expect(readBack).toMatchObject({id: 'seat-a', model: 'claude-opus-4-7', reasoningEffort: 'high'});

        // Start seat via FleetControlBridge#startAgent
        const started = await FleetControlBridge.startAgent('seat-a');
        expect(started).toMatchObject({id: 'seat-a', state: 'running'});
        expect(startCalls).toEqual(['seat-a']);

        // Neither model read-back nor Start invoked confirmSeatFamily or touched the publication journal
        expect(confirmCalls).toBe(0);
        expect(fs.readFileSync(journalFile, 'utf8')).toBe(journalBefore);
        expect(JSON.parse(fs.readFileSync(journalFile, 'utf8')).entries).toEqual([]);
    });

    test('AC-2: Post-rekey seat confirmation binds entry.currentSeatId while keeping original incarnation and subject', async () => {
        const {principal} = setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        // Rename seat in real FleetRegistryService (and SeatOperatorRegistryService)
        FleetRegistryService.renameAgent('seat-a', {
            from    : FleetRegistryService.getAgent('seat-a').seatHome,
            seatHome: path.join(agentsDir, 'seat-renamed'),
            to      : 'seat-renamed'
        });
        expect(FleetRegistryService.operatesSeat(principal, 'seat-renamed')).toEqual({operates: true});

        const journal  = await initJournalWithBaseline();
        const issued   = [];
        const snapshot = buildSnapshot({
            incarnation       : 'inc-a',
            membershipRevision: 2,
            providerUsername  : 'seat-a',
            seatId            : 'seat-a'
        });
        // Simulate post-rekey admitted binding: binding.seatId was original 'seat-a', currentSeatId is 'seat-renamed'
        snapshot.subjects[0].bindings[0].currentSeatId = 'seat-renamed';

        const handler = createManualFamilyActHandler({
            clock            : () => TIMESTAMP + 300,
            createOperationId: kind => `op-${kind}-rekeyed`,
            issueOperation   : async payload => {
                issued.push(payload);
                journal.recordDispatch(payload.operationId);
                return {state: 'accepted', receipt: receiptFor(payload.operation, 3)};
            },
            journal,
            readSnapshot: async () => ({state: 'available', snapshot}),
            registry    : FleetRegistryService,
            target      : TARGET
        });

        const res = await handler.confirmSeatFamily(confirmParams({
            retryToken: 'retry-rekeyed',
            seatId    : 'seat-renamed'
        }), {ownerPrincipal: principal});

        expect(res).toMatchObject({
            code       : null,
            kind       : 'confirm',
            operationId: 'op-confirm-rekeyed',
            seatId     : 'seat-renamed',
            status     : 'accepted'
        });
        expect(issued[0].operation.binding).toEqual({
            incarnation: 'inc-a',
            seatId     : 'seat-renamed',
            subject    : {...SUBJECT, providerUsername: 'seat-a'}
        });
    });

    test('AC-3: correctSeatFamily enforces targetAdmissionId, incarnation binding, confirming principal tenure, and bounded secret-free wire response', async () => {
        const {connectionId, principal: principalA} = setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        const principalB                            = `owner:${connectionId}:2002`;
        const journal                               = await initJournalWithBaseline();

        const activeBinding    = {subject: {...SUBJECT, providerUsername: 'seat-a'}, seatId: 'seat-a', incarnation: 'inc-b'};
        const retiredBinding   = {subject: {...SUBJECT, providerUsername: 'seat-a'}, seatId: 'seat-a', incarnation: 'inc-a'};
        const activeBindingId  = familyMembershipKey({planeId: TARGET.planeId, ...activeBinding});
        const retiredBindingId = familyMembershipKey({planeId: TARGET.planeId, ...retiredBinding});

        const admActiveA  = familyAdmissionKey({planeId: TARGET.planeId, issuer: ISSUER, operationId: 'op-confirm-active-a', kind: 'confirm'});
        const admRetiredA = familyAdmissionKey({planeId: TARGET.planeId, issuer: ISSUER, operationId: 'op-confirm-retired-a', kind: 'confirm'});

        const snapshot = buildSnapshot({
            admissionRevision: 2,
            declarations     : [
                {
                    admissionId      : admRetiredA,
                    bindingId        : retiredBindingId,
                    family           : 'gpt',
                    model            : 'gpt-5',
                    operatorPrincipal: principalA,
                    revision         : 3,
                    since            : 110
                },
                {
                    admissionId      : admActiveA,
                    bindingId        : activeBindingId,
                    family           : 'gpt',
                    model            : 'gpt-5',
                    operatorPrincipal: principalA,
                    revision         : 4,
                    since            : 160
                }
            ],
            extraBindings     : [{bindingId: retiredBindingId, binding: retiredBinding, currentSeatId: 'seat-a'}],
            incarnation       : 'inc-b',
            membershipRevision: 3,
            memberships       : [
                {bindingId: retiredBindingId, since: 100, until: 150},
                {bindingId: activeBindingId, since: 150, until: null}
            ],
            seatId            : 'seat-a'
        });

        let issuerCalls = 0;
        FleetControlBridge.manualFamilyActHandler = createManualFamilyActHandler({
            clock            : () => TIMESTAMP + 400,
            createOperationId: kind => `op-${kind}-ac3`,
            issueOperation   : async payload => {
                issuerCalls++;
                journal.recordDispatch(payload.operationId);
                // Intentionally return forbidden secret/envelope extras to prove the wire layer strips them completely
                return {
                    canonicalOperation: 'RAW_CANONICAL_SHOULD_NOT_LEAK',
                    envelope          : {signed: 'RAW_ENVELOPE_SHOULD_NOT_LEAK'},
                    kid               : 'kid-1',
                    privateKey        : 'SECRET_KEY',
                    receipt           : {
                        ...receiptFor(payload.operation, 5),
                        extraSecret: 'LEAK'
                    },
                    signature: 'SIG',
                    state    : 'accepted',
                    token    : 'HEADER.SIG'
                };
            },
            journal,
            readSnapshot: async () => ({state: 'available', snapshot}),
            registry    : FleetRegistryService,
            target      : TARGET
        });

        // 1. Unknown targetAdmissionId -> 'correction-target-not-found'
        expect(await FleetControlBridge.correctSeatFamily(correctParams({
            retryToken       : 'retry-corr-missing',
            targetAdmissionId: 'adm-does-not-exist'
        }), {ownerPrincipal: principalA})).toMatchObject({status: 'refused', code: 'correction-target-not-found'});

        // 2. targetAdmissionId belonging to retired incarnation binding -> 'correction-binding-mismatch'
        expect(await FleetControlBridge.correctSeatFamily(correctParams({
            retryToken       : 'retry-corr-retired',
            targetAdmissionId: admRetiredA
        }), {ownerPrincipal: principalA})).toMatchObject({status: 'refused', code: 'correction-binding-mismatch'});

        // 3. Valid correction by original confirming principal A still operating seat -> succeeds via dispatchFleetS1Request
        //    and returns closed 7-key result + closed 8-key receipt with zero leaked secret fields!
        const wireEnvelope = await dispatchFleetS1Request(
            createFleetWireRequest('correctSeatFamily', correctParams({
                family           : 'claude',
                model            : 'claude-opus-4-7',
                reason           : 'Confirmed wrong family previously.',
                retryToken       : 'retry-corr-valid',
                targetAdmissionId: admActiveA
            })),
            FleetControlBridge,
            {ownerPrincipal: principalA}
        );

        expect(wireEnvelope.ok).toBe(true);
        expect(wireEnvelope.state).toBe(FLEET_WIRE_RESPONSE_STATES.ok);
        expect(Object.keys(wireEnvelope.result).sort()).toEqual([
            'code', 'digest', 'kind', 'operationId', 'receipt', 'seatId', 'status'
        ]);
        expect(Object.keys(wireEnvelope.result.receipt).sort()).toEqual([
            'admissionId', 'admissionRevision', 'admittedAt', 'bindingIds',
            'kind', 'membershipRevision', 'operationId', 'revision'
        ]);
        expect(wireEnvelope.result).toMatchObject({
            code       : null,
            kind       : 'correct',
            operationId: 'op-correct-ac3',
            seatId     : 'seat-a',
            status     : 'accepted'
        });

        const wireText = JSON.stringify(wireEnvelope);
        for (const forbidden of ['token', 'envelope', 'signature', 'privateKey', 'SECRET_KEY', 'HEADER.SIG', 'extraSecret', 'LEAK', 'kid', 'RAW_CANONICAL']) {
            expect(wireText).not.toContain(forbidden);
        }

        const retainedCorrect = journal.read('op-correct-ac3');
        expect(retainedCorrect.operation).toMatchObject({
            expectedAdmissionRevision : 2,
            expectedMembershipRevision: 3,
            operatorPrincipal         : principalA,
            reason                    : 'Confirmed wrong family previously.',
            targetAdmissionId         : admActiveA
        });

        // Verify journal.readByIntent directly (found, null, invalid token refusal)
        expect(journal.readByIntent({principal: principalA, retryToken: 'retry-corr-valid', seatId: 'seat-a'}))
            .toMatchObject({operation: {operationId: 'op-correct-ac3'}});
        expect(journal.readByIntent({principal: principalA, retryToken: 'never-used-token', seatId: 'seat-a'})).toBeNull();
        expect(() => journal.readByIntent({principal: principalA, retryToken: '   ', seatId: 'seat-a'}))
            .toThrow('invalid-retry-token');

        // 4. Transfer seat-a from A to B:
        //    - principal B attempting to correct principal A's confirmation -> 'correction-principal-mismatch'
        //    - former principal A attempting to correct after transfer -> 'other-operator'
        const callsBeforeTransfer = issuerCalls;
        SeatOperatorRegistryService.transfer({
            actor: 'plane-admin', apply: true, from: principalA, seat: 'seat-a', to: principalB
        });

        expect(await FleetControlBridge.correctSeatFamily(correctParams({
            retryToken       : 'retry-corr-by-b',
            targetAdmissionId: admActiveA
        }), {ownerPrincipal: principalB})).toMatchObject({status: 'refused', code: 'correction-principal-mismatch'});

        expect(await FleetControlBridge.correctSeatFamily(correctParams({
            retryToken       : 'retry-corr-by-former-a',
            targetAdmissionId: admActiveA
        }), {ownerPrincipal: principalA})).toMatchObject({status: 'refused', code: 'other-operator'});

        expect(issuerCalls).toBe(callsBeforeTransfer);
    });

    test('AC-2: Simultaneous identical first-attempt requests interleaved across readSnapshot recover the accepted winner without preparing a second operation', async () => {
        const {principal}  = setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        const observations = new Map();
        const journal      = await initJournalWithBaseline({
            readPublicationObservation: async ({operationId}) => observations.get(operationId) ?? {state: 'unavailable'}
        });

        let clockTick  = TIMESTAMP + 700;
        let idCounter  = 0;
        let issueCalls = 0;
        const gates    = [];

        const handler = createManualFamilyActHandler({
            clock            : () => ++clockTick,
            createOperationId: kind => `op-${kind}-interleaved-${++idCounter}`,
            issueOperation   : async payload => {
                issueCalls++;
                journal.recordDispatch(payload.operationId);
                observations.set(payload.operationId, buildObservation(payload.operation, 2));
                await journal.reconcile(payload.operationId, buildLineage());
                return {state: 'accepted', receipt: receiptFor(payload.operation, 2)};
            },
            journal,
            readSnapshot: () => new Promise(resolve => {
                gates.push(resolve);
            }),
            registry: FleetRegistryService,
            target  : TARGET
        });

        const params     = confirmParams({retryToken: 'retry-concurrent-accepted'});
        const admission  = {ownerPrincipal: principal};
        const req1       = handler.confirmSeatFamily(params, admission);
        while (gates.length < 1) await Promise.resolve();
        const req2       = handler.confirmSeatFamily(params, admission);
        while (gates.length < 2) await Promise.resolve();

        // Both requests passed the pre-snapshot intent check; release request 1 with rev 0 and let it settle.
        gates[0]({state: 'available', snapshot: buildSnapshot({admissionRevision: 0})});
        const res1 = await req1;
        expect(res1).toMatchObject({
            code       : null,
            kind       : 'confirm',
            operationId: 'op-confirm-interleaved-1',
            seatId     : 'seat-a',
            status     : 'accepted'
        });

        const admittedOp = journal.read(res1.operationId).operation;
        const rev1Snap   = buildSnapshot({
            admissionRevision: 1,
            declarations     : [{
                admissionId      : res1.receipt.admissionId,
                bindingId        : res1.receipt.bindingIds[0],
                family           : admittedOp.family,
                model            : admittedOp.model,
                operatorPrincipal: principal,
                revision         : 2,
                since            : admittedOp.effectiveAt
            }]
        });

        // Release request 2 with the advanced snapshot (admissionRevision: 1).
        gates[1]({state: 'available', snapshot: rev1Snap});
        const res2 = await req2;

        expect(res2).toEqual(res1);
        expect(issueCalls).toBe(1);
        const persisted = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
        expect(persisted.entries).toHaveLength(2);
    });

    test('AC-2: Simultaneous identical requests recover a still-dispatched winner after readSnapshot and on concurrent prepare intent-conflict without a second journal entry', async () => {
        const {principal}  = setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        const observations = new Map();
        const realJournal  = await initJournalWithBaseline({
            readPublicationObservation: async ({operationId}) => observations.get(operationId) ?? {state: 'unavailable'}
        });

        // Part A: Winner is still dispatched/pending when request 2 finishes readSnapshot() with an advanced snapshot.
        let clockTick  = TIMESTAMP + 800;
        let idCounter  = 0;
        let issueCalls = 0;
        const issued   = [];
        const gates    = [];

        const dispatchedHandler = createManualFamilyActHandler({
            clock            : () => ++clockTick,
            createOperationId: kind => `op-${kind}-pending-race-${++idCounter}`,
            issueOperation   : async payload => {
                issueCalls++;
                issued.push(payload);
                realJournal.recordDispatch(payload.operationId);
                return {code: 'awaiting-mc', state: 'pending'};
            },
            journal     : realJournal,
            readSnapshot: () => new Promise(resolve => {
                gates.push(resolve);
            }),
            registry: FleetRegistryService,
            target  : TARGET
        });

        const paramsA   = confirmParams({retryToken: 'retry-concurrent-dispatched'});
        const admission = {ownerPrincipal: principal};
        const reqA1     = dispatchedHandler.confirmSeatFamily(paramsA, admission);
        while (gates.length < 1) await Promise.resolve();
        const reqA2     = dispatchedHandler.confirmSeatFamily(paramsA, admission);
        while (gates.length < 2) await Promise.resolve();

        gates[0]({state: 'available', snapshot: buildSnapshot({admissionRevision: 0})});
        const resA1 = await reqA1;
        expect(resA1).toMatchObject({
            code       : 'awaiting-mc',
            kind       : 'confirm',
            operationId: 'op-confirm-pending-race-1',
            seatId     : 'seat-a',
            status     : 'pending'
        });

        // Request 2 receives an advanced snapshot revision while the winner is still dispatched.
        const opA1 = realJournal.read(resA1.operationId).operation;
        gates[1]({
            state   : 'available',
            snapshot: buildSnapshot({
                admissionRevision: 1,
                declarations     : [{
                    admissionId      : familyAdmissionKey({planeId: TARGET.planeId, issuer: ISSUER, operationId: opA1.operationId, kind: 'confirm'}),
                    bindingId        : familyMembershipKey({planeId: TARGET.planeId, ...opA1.binding}),
                    family           : opA1.family,
                    model            : opA1.model,
                    operatorPrincipal: principal,
                    revision         : 2,
                    since            : opA1.effectiveAt
                }]
            })
        });
        const resA2 = await reqA2;

        expect(resA2.operationId).toBe(resA1.operationId);
        expect(resA2.digest).toBe(resA1.digest);
        expect(resA2.status).toBe('pending');
        expect(issueCalls).toBe(2);
        expect(issued[1].operationId).toBe(resA1.operationId);
        expect(issued[1].digest).toBe(resA1.digest);
        expect(issued[1].phase).toBe('dispatched');
        expect(JSON.parse(fs.readFileSync(journalFile, 'utf8')).entries).toHaveLength(2);

        // Reconcile the dispatched entry so the seat queue is clear for Part B.
        observations.set(opA1.operationId, buildObservation(opA1, 2));
        await realJournal.reconcile(opA1.operationId, buildLineage());

        // Part B: Narrower race where a concurrent prepare lands after the post-snapshot check,
        // triggering catch (intent-conflict) around journal.prepare and recovering the winning act.
        const prepareErrors = [];
        const spyJournal    = {
            prepare(arg) {
                try {
                    return realJournal.prepare(arg);
                } catch (error) {
                    prepareErrors.push(error?.code);
                    throw error;
                }
            },
            read        : id => realJournal.read(id),
            readByIntent: arg => realJournal.readByIntent(arg)
        };

        const winnerOp = {
            binding                   : opA1.binding,
            effectiveAt               : TIMESTAMP + 901,
            expectedAdmissionRevision : 0,
            expectedMembershipRevision: 1,
            family                    : 'claude',
            kind                      : 'confirm',
            model                     : 'claude-opus-4-7',
            newFamily                 : false,
            operationId               : 'op-confirm-narrow-winner',
            operatorPrincipal         : principal,
            unattestedReason          : null
        };
        let   winnerPrepared = false;
        let   narrowCalls    = 0;
        const narrowHandler  = createManualFamilyActHandler({
            clock: () => {
                // Inject the concurrent winner between post-snapshot lookup and journal.prepare.
                if (!winnerPrepared) {
                    winnerPrepared = true;
                    realJournal.prepare({operation: winnerOp, retryToken: 'retry-narrow-race'});
                    realJournal.recordDispatch(winnerOp.operationId);
                }
                return TIMESTAMP + 902;
            },
            createOperationId: kind => `op-${kind}-narrow-loser`,
            issueOperation   : async payload => {
                narrowCalls++;
                observations.set(payload.operationId, buildObservation(payload.operation, 2));
                await realJournal.reconcile(payload.operationId, buildLineage());
                return {state: 'accepted', receipt: receiptFor(payload.operation, 2)};
            },
            journal: spyJournal,
            // Schema-valid snapshot at admissionRevision 1 differs from winnerOp's 0 so journal.prepare throws intent-conflict.
            readSnapshot: async () => ({
                state   : 'available',
                snapshot: buildSnapshot({
                    admissionRevision: 1,
                    declarations     : [{
                        admissionId      : familyAdmissionKey({planeId: TARGET.planeId, issuer: ISSUER, operationId: opA1.operationId, kind: 'confirm'}),
                        bindingId        : familyMembershipKey({planeId: TARGET.planeId, ...opA1.binding}),
                        family           : opA1.family,
                        model            : opA1.model,
                        operatorPrincipal: principal,
                        revision         : 2,
                        since            : opA1.effectiveAt
                    }]
                })
            }),
            registry: FleetRegistryService,
            target  : TARGET
        });

        const narrowRes      = await narrowHandler.confirmSeatFamily(confirmParams({retryToken: 'retry-narrow-race'}), admission);
        const retainedWinner = realJournal.read(winnerOp.operationId);

        expect(prepareErrors).toEqual(['intent-conflict']);
        expect(narrowCalls).toBe(1);
        expect(narrowRes).toMatchObject({
            code       : null,
            digest     : retainedWinner.digest,
            kind       : 'confirm',
            operationId: winnerOp.operationId,
            receipt    : receiptFor(winnerOp, 2),
            seatId     : 'seat-a',
            status     : 'accepted'
        });
        expect(JSON.parse(fs.readFileSync(journalFile, 'utf8')).entries).toHaveLength(3);
    });

    test('AC-2: Simultaneous interleaved requests with the same retryToken and conflicting semantic intent return intent-conflict without preparing or issuing a second operation', async () => {
        const {principal}  = setupSeatWithOperator({seatId: 'seat-a', userId: '1001'});
        const observations = new Map();
        const journal      = await initJournalWithBaseline({
            readPublicationObservation: async ({operationId}) => observations.get(operationId) ?? {state: 'unavailable'}
        });

        let clockTick  = TIMESTAMP + 1000;
        let idCounter  = 0;
        let issueCalls = 0;
        const gates    = [];

        const handler = createManualFamilyActHandler({
            clock            : () => ++clockTick,
            createOperationId: kind => `op-${kind}-conflict-race-${++idCounter}`,
            issueOperation   : async payload => {
                issueCalls++;
                journal.recordDispatch(payload.operationId);
                observations.set(payload.operationId, buildObservation(payload.operation, 2));
                await journal.reconcile(payload.operationId, buildLineage());
                return {state: 'accepted', receipt: receiptFor(payload.operation, 2)};
            },
            journal,
            readSnapshot: () => new Promise(resolve => {
                gates.push(resolve);
            }),
            registry: FleetRegistryService,
            target  : TARGET
        });

        const admission = {ownerPrincipal: principal};
        const req1      = handler.confirmSeatFamily(confirmParams({
            family    : 'gpt',
            model     : 'gpt-5',
            retryToken: 'retry-concurrent-conflict'
        }), admission);
        while (gates.length < 1) await Promise.resolve();

        const req2 = handler.confirmSeatFamily(confirmParams({
            family    : 'claude',
            model     : 'claude-opus-4-7',
            retryToken: 'retry-concurrent-conflict'
        }), admission);
        while (gates.length < 2) await Promise.resolve();

        gates[0]({state: 'available', snapshot: buildSnapshot({admissionRevision: 0})});
        const res1 = await req1;
        expect(res1).toMatchObject({
            code       : null,
            kind       : 'confirm',
            operationId: 'op-confirm-conflict-race-1',
            seatId     : 'seat-a',
            status     : 'accepted'
        });

        const op1      = journal.read(res1.operationId).operation;
        const rev1Snap = buildSnapshot({
            admissionRevision: 1,
            declarations     : [{
                admissionId      : res1.receipt.admissionId,
                bindingId        : res1.receipt.bindingIds[0],
                family           : op1.family,
                model            : op1.model,
                operatorPrincipal: principal,
                revision         : 2,
                since            : op1.effectiveAt
            }]
        });

        gates[1]({state: 'available', snapshot: rev1Snap});
        const res2 = await req2;

        expect(res2).toMatchObject({
            code       : 'intent-conflict',
            digest     : null,
            kind       : 'confirm',
            operationId: null,
            receipt    : null,
            seatId     : 'seat-a',
            status     : 'conflict'
        });
        expect(issueCalls).toBe(1);
        expect(JSON.parse(fs.readFileSync(journalFile, 'utf8')).entries).toHaveLength(2);
    });
});
