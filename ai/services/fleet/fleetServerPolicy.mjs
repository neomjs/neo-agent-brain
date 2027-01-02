import {dispatchFleetRequest} from './dispatchFleetRequest.mjs';
import {
    createFleetWireResponse,
    FLEET_WIRE_METHODS,
    FLEET_WIRE_RESPONSE_STATES,
    selectFleetWireContract
} from '../../../src/fleet/contract/wire.mjs';

/**
 * @summary The complete S1 wire policy for the composed Fleet service. Authentication makes the
 * identity-bearing probe ready, but exposes no plane data by itself: every wire verb names the
 * slice that owns its missing semantics. A marker is not a claim that this one slice is the verb's
 * sole prerequisite: for example, S3 owns roster projection while S4 supplies stable ownership
 * and S5 supplies its viewer grants. Extending
 * `FLEET_WIRE_METHODS` without extending this explicit ledger is a boot/test-visible contract
 * breach rather than an accidentally enabled capability.
 * @type {Readonly<Record<String, 'ready'|'awaiting-s2'|'awaiting-s3'|'awaiting-s4'|'awaiting-s5'|'awaiting-c1'>>}
 */
export const FLEET_S1_METHOD_POLICY = Object.freeze({
    defineAgent            : 'ready',
    configureAgent         : 'awaiting-s4',
    setRepo                : 'awaiting-s4',
    setRepos               : 'awaiting-s4',
    prepareRepos           : 'awaiting-s4',
    removeRepoCheckout     : 'awaiting-s4',
    setAvatar              : 'awaiting-s4',
    setPlaneCredential     : 'awaiting-c1',
    replaceSeatCredential  : 'awaiting-c1',
    adoptAgent             : 'awaiting-s4',
    releaseAgent           : 'awaiting-s4',
    listAgents             : 'awaiting-s3',
    getAgent               : 'awaiting-s3',
    startAgent             : 'awaiting-s5',
    stopAgent              : 'awaiting-s5',
    skipAgentDependencies  : 'awaiting-s5',
    restartAgent           : 'awaiting-s5',
    removeAgent            : 'awaiting-s5',
    fleetStatus            : 'awaiting-s3',
    fleetRuntimeStatus     : 'awaiting-s3',
    getBootIdentity        : 'ready',
    fleetDeploymentState   : 'ready',
    fleetActivity          : 'awaiting-s3',
    fleetHistory           : 'awaiting-s3',
    fleetMemories          : 'awaiting-s5',
    fleetSessionMemories   : 'awaiting-s5',
    fleetRecentTurns       : 'awaiting-s5',
    fleetMemoryCandidates  : 'awaiting-s5',
    fleetRoster            : 'awaiting-s3',
    fleetMailboxMirror     : 'awaiting-s5',
    connectTenant          : 'awaiting-c1',
    listTenants            : 'awaiting-s4',
    composeOperatorMessage : 'awaiting-s4',
    fleetOwnMessage        : 'awaiting-s4',
    fleetOwnQuestions      : 'awaiting-s4',
    markOwnMessageRead     : 'awaiting-s4',
    transitionOwnTask      : 'awaiting-s4',
    setOperatorPresence    : 'awaiting-s4',
    setSeatSleep           : 'awaiting-s4',
    publish                : 'awaiting-s4',
    readMetrics            : 'awaiting-s4',
    reply                  : 'awaiting-s4',
    approvePublishRevision : 'awaiting-s4',
    editPublishRequest     : 'awaiting-s4',
    readPublishSwitches    : 'awaiting-s4',
    setPublishSwitch       : 'awaiting-s4',
    markFleetCaughtUp      : 'awaiting-s4',
    resolveViewerIdentity  : 'awaiting-s4',
    fleetWakeRoutes        : 'awaiting-s3',
    fleetTasks             : 'awaiting-s3',
    fleetGoldenPath        : 'awaiting-s3',
    fleetGraphScene        : 'awaiting-s3',
    fleetOpenWork          : 'awaiting-s3',
    fleetSeatGitIdentity   : 'awaiting-s3',
    fleetSeatModelCatalog  : 'awaiting-s4',
    getSeatWindowState     : 'awaiting-s3',
    setSeatWindowTarget    : 'awaiting-s4',
    adoptSeatWindowTarget  : 'awaiting-s5',
    applySeatWindowTarget  : 'awaiting-s5',
    confirmSeatFamily      : 'ready',
    correctSeatFamily      : 'ready',
    fleetSeatFamilyDetail  : 'ready',
    readTranscript         : 'awaiting-s5',
    listTranscripts        : 'awaiting-s5',
    readSeatUsage          : 'awaiting-s5',
    listPermissionRequests : 'ready',
    answerPermission       : 'ready',
    startSeatLogin         : 'ready',
    setSeatOption          : 'ready',
    promptSeat             : 'ready',
    cancelSeatTurn         : 'ready',
    listAcpRegistryAgents  : 'ready',
    inspectAcpRegistryAgent: 'ready',
    getAcpRegistryIcon     : 'ready',
    getModelLaneState      : 'ready',
    setModelLaneState      : 'ready'
});

/**
 * @summary The R3 verb-class ledger: every wire verb is `read-observe` or `lifecycle-write`, and
 * the split is enforced AT ADMISSION — before availability negotiation — so authority shape never
 * leaks feature topology to a caller the shape refuses. Read-observe verbs admit any
 * authenticated context (possession-proven identity may look). Lifecycle-write verbs additionally
 * require the forge-resolved admission subject (`ownerPrincipal`): possession admits the
 * transport, identity owns the records — a caller without a stable subject cannot mutate what
 * nothing stable would own. The grant families later hang their envelopes on exactly these
 * classes; this ledger is the seam they consume.
 *
 * Same contract discipline as the slice ledger above: extending `FLEET_WIRE_METHODS` without
 * classifying the verb here is a boot/test-visible breach, and an UNCLASSIFIED verb refuses
 * fail-closed rather than defaulting into either class.
 * @type {Readonly<Record<String, 'read-observe'|'lifecycle-write'>>}
 */
export const FLEET_METHOD_SCOPE_CLASSES = Object.freeze({
    defineAgent           : 'lifecycle-write',
    configureAgent        : 'lifecycle-write',
    setRepo               : 'lifecycle-write',
    setRepos              : 'lifecycle-write',
    prepareRepos          : 'lifecycle-write',
    removeRepoCheckout    : 'lifecycle-write',
    setAvatar             : 'lifecycle-write',
    setPlaneCredential    : 'lifecycle-write',
    replaceSeatCredential : 'lifecycle-write',
    adoptAgent            : 'lifecycle-write',
    releaseAgent          : 'lifecycle-write',
    listAgents            : 'read-observe',
    getAgent              : 'read-observe',
    startAgent            : 'lifecycle-write',
    stopAgent             : 'lifecycle-write',
    skipAgentDependencies : 'lifecycle-write',
    restartAgent          : 'lifecycle-write',
    removeAgent           : 'lifecycle-write',
    fleetStatus           : 'read-observe',
    fleetRuntimeStatus    : 'read-observe',
    getBootIdentity       : 'read-observe',
    fleetDeploymentState  : 'read-observe',
    fleetActivity         : 'read-observe',
    fleetHistory          : 'read-observe',
    fleetMemories         : 'read-observe',
    fleetSessionMemories  : 'read-observe',
    fleetRecentTurns      : 'read-observe',
    fleetMemoryCandidates : 'read-observe',
    fleetRoster           : 'read-observe',
    fleetMailboxMirror    : 'read-observe',
    connectTenant         : 'lifecycle-write',
    listTenants           : 'read-observe',
    composeOperatorMessage: 'lifecycle-write',
    fleetOwnMessage       : 'read-observe',
    fleetOwnQuestions     : 'read-observe',
    markOwnMessageRead    : 'lifecycle-write',
    transitionOwnTask     : 'lifecycle-write',
    setOperatorPresence   : 'lifecycle-write',
    setSeatSleep          : 'lifecycle-write',
    publish               : 'lifecycle-write',
    readMetrics           : 'read-observe',
    reply                 : 'lifecycle-write',
    approvePublishRevision: 'lifecycle-write',
    editPublishRequest    : 'lifecycle-write',
    readPublishSwitches   : 'read-observe',
    setPublishSwitch      : 'lifecycle-write',
    markFleetCaughtUp     : 'lifecycle-write',
    resolveViewerIdentity : 'read-observe',
    fleetWakeRoutes       : 'read-observe',
    fleetTasks            : 'read-observe',
    fleetGoldenPath       : 'read-observe',
    fleetGraphScene       : 'read-observe',
    fleetOpenWork         : 'read-observe',
    fleetSeatGitIdentity  : 'read-observe',
    // it starts a stopped Codex seat's app-server, which writes its state into the seat's home
    fleetSeatModelCatalog  : 'lifecycle-write',
    getSeatWindowState     : 'read-observe',
    setSeatWindowTarget    : 'lifecycle-write',
    adoptSeatWindowTarget  : 'lifecycle-write',
    applySeatWindowTarget  : 'lifecycle-write',
    confirmSeatFamily      : 'lifecycle-write',
    correctSeatFamily      : 'lifecycle-write',
    fleetSeatFamilyDetail  : 'read-observe',
    readTranscript         : 'read-observe',
    listTranscripts        : 'read-observe',
    readSeatUsage          : 'read-observe',
    listPermissionRequests : 'read-observe',
    answerPermission       : 'lifecycle-write',
    startSeatLogin         : 'lifecycle-write',
    setSeatOption          : 'lifecycle-write',
    promptSeat             : 'lifecycle-write',
    cancelSeatTurn         : 'lifecycle-write',
    listAcpRegistryAgents  : 'read-observe',
    inspectAcpRegistryAgent: 'read-observe',
    getAcpRegistryIcon     : 'read-observe',
    getModelLaneState      : 'read-observe',
    setModelLaneState      : 'lifecycle-write'
});

const SLICE_LABELS = Object.freeze({
    'awaiting-s2': 'S2 admission policy',
    'awaiting-s3': 'S3 viewer projection',
    'awaiting-s4': 'S4 stable ownership',
    'awaiting-s5': 'S5 Fleet grants',
    'awaiting-c1': 'C1 connection broker'
});

/**
 * @summary The exact Fleet wire operations the composed service currently serves. The S2
 * admission subject opened the first one: `getBootIdentity`, a read-observe advisory whose bridge
 * answer degrades honestly when no boot-identity source is wired. The deployment-state observation
 * is the second: `fleetDeploymentState`, a read-observe projection of the orchestrator's snapshot,
 * served once the composed boot wires its read-source and answering `unavailable` until then. S4b's
 * operator relation opened the third and first write: `defineAgent`, admitted only with the
 * forge-resolved `ownerPrincipal`, which the new seat records as its operator.
 * @type {ReadonlyArray<String>}
 */
export const FLEET_S1_READY_METHODS = Object.freeze(
    Object.entries(FLEET_S1_METHOD_POLICY)
        .filter(([, disposition]) => disposition === 'ready')
        .map(([method]) => method)
);

/**
 * @summary Negotiate one composed-service request: protocol, then the R3 verb-class boundary AT
 * ADMISSION, then the S1 availability boundary. Unknown verbs retain the canonical
 * `unsupported-method` state; a KNOWN verb missing from the scope-class ledger refuses fail-closed
 * (never a defaulted class); a `lifecycle-write` verb without a forge-resolved admission subject
 * refuses BEFORE availability is negotiated — authority shape precedes feature topology, so an
 * unauthorized caller learns nothing about slice ownership; known future-slice verbs then return
 * a versioned `degraded` state naming their semantic owner and never touch `FleetControlBridge`.
 * @param {Object} request Versioned Fleet wire request (`{method, params, protocol}`).
 * @param {Object} [bridge] Injectable bridge used by the canonical dispatcher.
 * @param {Object|null} [requestContext] Frozen admission context (`createFleetRequestContext`
 *     shape); its `ownerPrincipal` is the resolved subject the lifecycle-write class requires, and
 *     its `ownerResolution` says why there is none.
 * @returns {Promise<Object>} Versioned finite-state response, refusal, or named-slice degradation.
 */
export async function dispatchFleetS1Request(request={}, bridge, requestContext=null) {
    const
        selection   = selectFleetWireContract(request?.protocol),
        known       = Object.hasOwn(FLEET_S1_METHOD_POLICY, request?.method),
        disposition = known ? FLEET_S1_METHOD_POLICY[request.method] : null;

    if (!selection.ok) {
        return createFleetWireResponse(selection.state, selection)
    }

    if (known) {
        const scopeClass = FLEET_METHOD_SCOPE_CLASSES[request.method];

        if (scopeClass !== 'read-observe' && scopeClass !== 'lifecycle-write') {
            return createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.refused, {
                error   : `fleet: '${request.method}' carries no scope class — the verb-class ledger must classify every wire verb`,
                protocol: selection.protocol
            })
        }

        if (scopeClass === 'lifecycle-write' && !requestContext?.ownerPrincipal) {
            const resolution = requestContext?.ownerResolution;

            return createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.refused, {
                error   : `fleet: '${request.method}' is a lifecycle-write verb and requires a forge-resolved admission subject — ${resolution ? `the owner is ${resolution.state}: ${resolution.reason}` : 'possession admits the transport, identity owns the records'}`,
                protocol: selection.protocol
            })
        }
    }

    if (disposition?.startsWith('awaiting-')) {
        return createFleetWireResponse(FLEET_WIRE_RESPONSE_STATES.degraded, {
            degraded: disposition,
            error   : `fleet: '${request.method}' awaits ${SLICE_LABELS[disposition]}`,
            protocol: selection.protocol
        })
    }

    // the admitted subject travels as the dispatcher's admission, so a seat-creating verb records its
    // operator from the context, never from params
    return dispatchFleetRequest(request, bridge, requestContext?.ownerPrincipal ? Object.freeze({ownerPrincipal: requestContext.ownerPrincipal}) : null)
}
