/**
 * @module ai/services/fleet/devFleetServer
 * @summary Node-process entry that runs the dev-server (Option B) app↔fleet HTTP transport — the
 * companion process Agent Institution starts so the product pane's
 * fleet controls go live in a plain browser, without the Electron shell (Option A, the product
 * target). It owns the Neo namespace bootstrap (so the `FleetControlBridge → FleetManager /
 * FleetRegistryService` singletons behind `startFleetBridgeServer` construct) + SIGTERM/SIGINT
 * clean-stop, and delegates all HTTP + routing to {@link startFleetBridgeServer}.
 *
 * **The launch contract (trust boundary, entry half).** Before serving, this entry:
 * 1. resolves the process bearer — from the launcher's one-shot pipe (`fleet.bearerFd`) when set
 *    (sole home: combining with `fleet.bearer` or any read/parse defect refuses startup without
 *    fallback), else `NEO_FLEET_BEARER` when canonically set, else generates a fresh one. The
 *    bearer is never logged, persisted, or echoed by this process.
 * 2. resolves and BINDS the viewer — the stdio identity chain (`NEO_AGENT_IDENTITY` → gh CLI)
 *    produces the claim; its VERIFICATION authority depends on the mailbox-seam plane (step 5):
 *    in-process mode verifies against a seeded host `AgentIdentity` graph node, while plane mode
 *    verifies plane-side (the client's `list_permissions` proof binds the bearer's server-resolved
 *    subject to the claim) and deliberately never opens host Memory Core — a missing or stale host
 *    graph cannot veto a healthy configured plane. Either way startup fails closed with a named
 *    remediation: every admitted request is stamped with this viewer.
 * 3. on an occupied port, probes the incumbent through its authenticated `/fleet/probe`: reuse only
 *    on "same token, same viewer"; anything else exits with the probe's named refusal — an unknown,
 *    stale, or wrong-viewer process is never silently adopted.
 * 4. wires the mailbox-mirror source BEHIND the boundary: the adapter reads through the real
 *    `MailboxService.listMessages` under the per-request identity `RequestContextService` carries —
 *    admission is the Memory Core's decision, attributed to the transport-stamped viewer.
 * 5. decides the mailbox-seam plane ONCE: a configured `fleet.planeBase` binds the
 *    mailbox, compose, and catch-up seams to the containerized plane through an identity-verified
 *    MCP client — the bearer's plane-side subject must BE the boot-resolved viewer, else startup
 *    refuses plane mode fail-closed; an empty base keeps the in-process singletons. All-or-nothing
 *    per boot, logged either way — the operator can always trust which plane the cockpit shows.
 *    With the launcher's credential pipe (`fleet.planeCredentialFd`), the bearer arrives as the
 *    pipe's first frame, and each later frame rotates it in place, answered on the same pipe.
 * 6. binds the packaged runtime by its sealed record (`bindCurrentRuntime`), opens runtime custody
 *    in `'pending-recovery'` (`awaitRecovery: true`) so Starts are excluded, and starts
 *    `startFleetBridgeServer` listening before timing payload inventory (`runtime verify`) and
 *    continuity recovery (`recovery`) as separate post-transport boot phases, keeping transport
 *    readiness inside the shell's 15 s window while Starts remain gated until verification and
 *    recovery settle.
 *
 * Invocation: `node ai/services/fleet/devFleetServer.mjs` (or `npm run ai:fleet-server`). Loopback
 * only; the port is `NEO_FLEET_PORT` (default 8083) and must match the URL the App Worker's
 * `installFleetBridge` targets; the exact cockpit origins come from `NEO_FLEET_COCKPIT_ORIGIN`
 * (comma-separated, default `http://localhost:8080,http://127.0.0.1:8080`).
 *
 * @see ai/services/fleet/fleetBridgeServer.mjs
 * @see ai/services/fleet/fleetLaunchContract.mjs
 * @see Agent Institution's Fleet transport (the App-Worker consumer)
 */

// Neo namespace bootstrap (entry-point invariant): `Neo` + `core/_export` populate globalThis.Neo so
// the fleet singletons' `Neo.setupClass` succeeds at module-load; `InstanceManager` binds the aliases.
import Neo                                                             from 'neo.mjs/src/Neo.mjs';
import * as core                                                       from 'neo.mjs/src/core/_export.mjs';
import InstanceManager                                                 from 'neo.mjs/src/manager/Instance.mjs';
import AiConfig                                                        from '../../config.mjs';
import neuralLinkConfig                                                from '../../mcp/server/neural-link/config.mjs';
import RequestContextService                                           from '../../mcp/server/shared/services/RequestContextService.mjs';
import FleetControlBridge                                              from './FleetControlBridge.mjs';
import FleetManager                                                    from './FleetManager.mjs';
import FleetRegistryService                                            from './FleetRegistryService.mjs';
import AcpWakeService, {createManifestAcpRouteResolver}                from './acp/WakeService.mjs';
import {FLEET_BRIDGE_STATES, settleFleetBridge, superviseFleetBridge}  from './settleFleetBridge.mjs';
import {detectMemoryCandidates}                                        from './seatMemoryImport.mjs';
import {describeOperatorSeatConflation, operatorSeatConflationWarning} from './operatorSeatConflation.mjs';
import {dispatchFleetRequest}                                          from './dispatchFleetRequest.mjs';
import {startFleetBridgeServer}                                        from './fleetBridgeServer.mjs';
import {createFleetWakeFanout}                                         from './fleetWakeFanout.mjs';
import SeatStreamHub                                                   from './acp/SeatStreamHub.mjs';
import {probeExistingFleetServer, resolveFleetBearerFromLaunch, resolveFleetViewer,
        resolveFleetViewerClaim}                                          from './fleetLaunchContract.mjs';
import {FORGE_PAT_BEARER_CLASSES,
        assertFleetPlaneAdmissionBearerClass,
        assertFleetPlaneBearerClass,
        assertFleetViewerMcAuthorizationClass,
        declaresFleetPlaneBearer}                                         from './fleetServer.mjs';
import {assertLoopbackPlaneBase, normalizeLoopbackPlaneBase} from './loopbackPlaneIngress.mjs';
import {createOwnModeSeatTokenProvisioner}                   from './ownModeSeatTokenProvisioner.mjs';
import {openPlaneCredentialChannel, planeCredentialAnswer}   from './planeCredentialChannel.mjs';
import {createPlaneFleetClient}                              from './planeFleetClient.mjs';
import {createPlaneMailboxClient}                            from './planeMailboxClient.mjs';
import {createPlaneWakeIdentitiesReader,
        createPlaneWakeObservationsReader}                               from './planeWakeIdentitiesReader.mjs';
import {createCapacityThrottleOptions}    from './capacityThrottleState.mjs';
import {createFleetWakeSseConsumer}       from './fleetWakeSseConsumer.mjs';
import {startFleetPrimaryWakePump}        from '../../daemons/wake/fleetPrimarySessionWake.mjs';
import {createHostWhoIsOnlineReader}      from './hostWhoIsOnlineReader.mjs';
import {createPlaneWhoIsOnlineReader}     from './planeWhoIsOnlineReader.mjs';
import {createPlaneDeploymentStateReader} from './planeDeploymentStateReader.mjs';
import {createPlanePrLaneActivityReader}  from './planePrLaneActivityReader.mjs';
import {createGitLabLaneReader}           from './gitlabLaneReader.mjs';
import {createGitLabActivityReader}       from './gitlabActivityReader.mjs';
import {readActiveWakeSubscriptionIdentities,
        readActiveWakeSubscriptionObservations}                          from '../memory-core/readActiveWakeSubscriptionIdentities.mjs';
import {wireBootIdentityReadSource}                      from './wireBootIdentityReadSource.mjs';
import {wireDeploymentStateReadSource}                   from './wireDeploymentStateReadSource.mjs';
import {wireModelLaneService}                            from './modelLaneService.mjs';
import {resolveHostEdgeModelLaneStateDir}                from '../graph/lmsModelLaneStore.mjs';
import {resolveHostEdgeStateDir}                         from '../../../src/composition/orchestrator/hostEdgeProfile.mjs';
import {wireFleetActivityReadSource}                     from './wireFleetActivityReadSource.mjs';
import {wireFleetCatchUpSource}                          from './wireFleetCatchUpSource.mjs';
import {wireFleetTasksSource}                            from './wireFleetTasksSource.mjs';
import {wireFleetGoldenPathSource}                       from './wireFleetGoldenPathSource.mjs';
import {wireFleetGraphSceneSource}                       from './wireFleetGraphSceneSource.mjs';
import {wireFleetHarnessAcquisition}                     from './wireFleetHarnessAcquisition.mjs';
import {wireFleetMemoriesSource}                         from './wireFleetMemoriesSource.mjs';
import {fileStore, seatReaders, wireFleetOpenWorkSource} from './wireFleetOpenWorkSource.mjs';
import {createExternalIssueReplyRound}                   from './externalIssueReplyWakes.mjs';
import {wireFleetOpenWorkWakes}                          from './wireFleetOpenWorkWakes.mjs';
import {wireFleetHostAxes}                               from './wireFleetHostAxes.mjs';
import {wireFleetHostDiskPressure}                       from './wireFleetHostDiskPressure.mjs';
import DeploymentUpdateService                           from './DeploymentUpdateService.mjs';
import {wireFleetOpenWorkCopy}                           from './wireFleetOpenWorkCopy.mjs';
import {wireFleetRecentTurnsSource}                      from './wireFleetRecentTurnsSource.mjs';
import {wireFleetSessionMemoriesSource}                  from './wireFleetSessionMemoriesSource.mjs';
import {wireFleetWakeRoutesSource}                       from './wireFleetWakeRoutesSource.mjs';
import {wireOperatorComposeWriter}                       from './wireOperatorComposeWriter.mjs';
import {bindCurrentRuntime, runtimeGenerationPin}        from './runtimeGeneration.mjs';
import {createRetainedRuntimePrefetch}                   from './runtimeGenerationRecovery.mjs';
import {createHash}                                      from 'node:crypto';
import net                                               from 'node:net';
import path                                              from 'node:path';
import {fileURLToPath}                                   from 'node:url';
import {isEntryModule}                                   from '../shared/isEntryModule.mjs';

export const FLEET_BOOT_PHASES = Object.freeze([
    'runtime bind',
    'viewer claim',
    'plane init',
    'transport',
    'runtime verify',
    'recovery'
]);

/**
 * @summary Formats one per-phase Fleet boot millisecond log line.
 * @param {String} phase Canonical boot phase name (`FLEET_BOOT_PHASES`).
 * @param {Number} elapsedMs Measured phase duration in milliseconds.
 * @param {String} [detail=''] Optional non-secret phase context.
 * @returns {String}
 */
export function formatFleetBootPhaseLine(phase, elapsedMs, detail = '') {
    const ms = Math.max(0, Math.round(Number(elapsedMs) || 0));
    return `[fleet] boot phase ${phase}: ${ms} ms${detail ? ` (${detail})` : ''}`;
}

/**
 * @summary Formats the plane-mode boot refusal line from the typed admission cause and credential
 * source so stored-PAT 401s, configured/piped-bearer 401s, policy 403s, and temporarily downed
 * planes emit accurate operator guidance without prescribing wrong remedies.
 * @param {Object} options
 * @param {String} options.planeBase Configured plane base URL.
 * @param {Object} options.admission Failed admission result from `planeMailboxClient.init()`.
 * @param {'stored-pat'|'piped-bearer'|'configured-bearer'} [options.credentialSource='configured-bearer']
 *     Source of the boot bearer presented to the plane.
 * @returns {String}
 */
export function formatPlaneModeRefusedLine({planeBase, admission, credentialSource = 'configured-bearer'}) {
    const reason = admission?.reason || 'unknown refusal',
          cause  = admission?.cause
              || (reason.startsWith('credential refused') ? 'credential-refused'
                  : reason.startsWith('access refused') ? 'access-refused'
                      : reason.startsWith('plane unreachable') ? 'unreachable' : null),
          advice = cause === 'credential-refused'
              ? (credentialSource === 'stored-pat'
                  ? 'the plane refused the stored PAT; Connect a current one.'
                  : credentialSource === 'piped-bearer'
                      ? 'the plane refused the piped bearer; supply a valid credential.'
                      : 'the plane refused the configured bearer; supply a valid fleet.planeBearer / fleet.planeBearerFile.')
              : cause === 'access-refused'
                  ? 'the plane refused access (HTTP 403); check plane ingress/access policy or credential permissions.'
                  : cause === 'unreachable'
                      ? 'plane not answering; waiting for it.'
                      : 'fix fleet.planeBase / fleet.planeBearer, or empty the base for in-process mode.';

    return `[fleet] plane mode refused (${planeBase}): ${reason} — ${advice}`
}

const ROSTER_MUTATION_METHODS = new Set([
    'adoptAgent', 'adoptSeatWindowTarget', 'applySeatWindowTarget', 'configureAgent', 'connectTenant', 'defineAgent', 'prepareRepos',
    'releaseAgent', 'removeAgent', 'removeRepoCheckout', 'replaceSeatCredential',
    'restartAgent', 'setAvatar', 'setPlaneCredential', 'setRepo', 'setRepos',
    'setSeatSleep', 'setSeatWindowTarget', 'skipAgentDependencies', 'startAgent', 'stopAgent'
]);

const MAILBOX_MUTATION_METHODS = new Set([
    'approvePublishRevision', 'composeOperatorMessage', 'editPublishRequest',
    'markOwnMessageRead', 'publish', 'setOperatorPresence', 'setPublishSwitch',
    'transitionOwnTask'
]);

/**
 * @summary Maps a Fleet wire method to the SSE invalidation topics emitted after an accepted write.
 * @param {String} method
 * @returns {String[]}
 */
export function topicsForFleetMethod(method) {
    if (ROSTER_MUTATION_METHODS.has(method))  return ['roster'];
    if (MAILBOX_MUTATION_METHODS.has(method)) return ['questions', 'activity'];
    if (method === 'setModelLaneState')       return ['health'];
    return []
}

const
    stripObservedAt = (key, value) => key === 'observedAt' ? undefined : value,
    orderedEntries  = map => map && typeof map === 'object' && !Array.isArray(map)
        ? Object.keys(map).sort().map(key => [key, map[key]])
        : map ?? null;

/**
 * @summary Evaluates whether an open-work producer pulse produced new transitions, coverage/reason changes,
 * or any projection-visible mutation in `snapshot.rows` or `seatReads` (ignoring volatile `observedAt` stamps).
 * @param {Object|null} state
 * @param {Object|null} [previous=null]
 * @returns {{changed: Boolean, next: {coverage: String|null, reason: String|null, hasSnapshot: Boolean, signature: String|null}}}
 */
export function didOpenWorkPulseMutate(state, previous = null) {
    const next = {
        coverage   : state?.coverage ?? null,
        reason     : state?.reason   ?? null,
        hasSnapshot: Boolean(state?.snapshot),
        signature  : state && typeof state === 'object'
            ? createHash('sha256').update(JSON.stringify({
                coverage   : state.coverage ?? null,
                reason     : state.reason   ?? null,
                detail     : state.detail   ?? null,
                hasSnapshot: Boolean(state.snapshot),
                rows       : orderedEntries(state.snapshot?.rows),
                seatReads  : orderedEntries(state.seatReads)
            }, stripObservedAt)).digest('hex')
            : null
    };

    if (!state || typeof state !== 'object') {
        return {changed: false, next}
    }

    const
        observedAt   = state.observedAt ?? null,
        pulseChanged = Array.isArray(state.transitions) && observedAt !== null &&
            state.transitions.some(item => item?.pulse === observedAt || item?.unblock?.at === observedAt);

    if (pulseChanged) return {changed: true, next};
    if (!previous)    return {changed: next.hasSnapshot || next.coverage !== null, next};

    const changed = next.coverage !== previous.coverage ||
        next.reason !== previous.reason ||
        next.hasSnapshot !== previous.hasSnapshot ||
        next.signature !== previous.signature;

    return {changed, next}
}

/**
 * @summary Wraps `dispatchFleetRequest` so accepted lifecycle/mailbox mutations emit typed `fleet-topic` frames.
 * @param {Object} [options={}]
 * @param {Function} [options.dispatch=dispatchFleetRequest]
 * @param {Function} [options.emitTopic]
 * @param {Function} [options.invalidateQuestions]
 * @returns {Function}
 */
export function createBridgeTopicDispatch({
    dispatch            = dispatchFleetRequest,
    emitTopic           = null,
    invalidateQuestions = null
} = {}) {
    return async (request, bridge, admission) => {
        const envelope = await dispatch(request, bridge, admission);

        if (envelope?.ok) {
            const topics = topicsForFleetMethod(request?.method);

            if (topics.includes('questions')) {
                invalidateQuestions?.()
            }
            for (const topic of topics) {
                emitTopic?.(topic)
            }
        }

        return envelope
    }
}

/**
 * @summary Builds `FleetManager.presenceStateOptions` so a timed-out presence read that resolves
 * late emits a `'roster'` SSE invalidation topic, letting push-connected cockpits recover without
 * waiting out the fallback safety sweep while fast in-bound reads emit nothing.
 * @param {Object} options
 * @param {Function} options.readPresence Active plane or host presence reader.
 * @param {Function} options.emitTopic `(topic, observedAt) => *` SSE topic emitter.
 * @returns {{readPresence: Function, onLatePresence: Function}}
 */
export function createPresenceStateOptions({readPresence, emitTopic}) {
    return {
        readPresence,
        onLatePresence: (payload, settledAtMs) => emitTopic?.(
            'roster',
            typeof payload?.generatedAt === 'string' && payload.generatedAt
                ? payload.generatedAt
                : new Date(settledAtMs).toISOString()
        )
    }
}

/**
 * @summary Composes the launch contract and starts the authenticated Fleet transport.
 * @returns {Promise<void>}
 * @private
 */
async function boot() {
    const runtimeBindStartedAt = Date.now();
    const runtime              = await bindCurrentRuntime({
        args          : process.argv.slice(2),
        runtimeRoot   : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
        executable    : process.execPath,
        verificationFd: AiConfig.fleet.runtimeVerificationFd
    });
    console.log(formatFleetBootPhaseLine('runtime bind', Date.now() - runtimeBindStartedAt,
        runtime.generation ? `generation ${runtime.generation.id.slice(0, 12)}` : 'checkout'));
    const lifecycle = FleetManager.getLifecycleService();
    lifecycle.installedRuntime = runtime.generation ? runtime : null;

    // Resolved HERE, at the use site, not captured at module scope: an overlay applied after
    // import must still be honoured. `cockpitOrigins` is csv-typed, so the split/trim the caller
    // used to do belongs to the leaf machinery instead.
    const port        = AiConfig.fleet.port,
          bearerToken = await resolveFleetBearerFromLaunch({
              suppliedToken: AiConfig.fleet.bearer,
              bearerFd     : AiConfig.fleet.bearerFd
          }),
          origins     = AiConfig.fleet.cockpitOrigins;

    // This entrypoint owns config resolution; FleetManager only consumes the resolved roots.
    FleetManager.managedRoot    = AiConfig.fleet.agentsRoot;
    FleetManager.repoMirrorRoot = AiConfig.fleet.repoMirrorRoot;

    // The mailbox-seam plane decision: resolved ONCE at boot, BEFORE viewer binding, all-or-nothing,
    // logged. The leaves resolve here at the use site (the AiConfig SSOT contract); the client itself
    // reads no config. The decision also selects the viewer's VERIFICATION AUTHORITY:
    //  - plane mode: the graphless identity claim (env/gh chain only) is verified by the PLANE —
    //    the client's init proves the bearer's server-resolved subject IS the claim. Host Memory
    //    Core is never opened, so a missing/stale host graph cannot veto a healthy plane. Fail-closed:
    //    a bearer resolving to any OTHER subject would silently re-attribute every admission
    //    decision — refusal is the only honest outcome.
    //  - in-process mode: the existing host-graph verification (seeded AgentIdentity node).
    const planeBase = AiConfig.fleet.planeBase.trim(),
          // The launcher's credential pipe: set, the bearer and its class arrive as the first frame,
          // and every later frame is a rotation (served once the transport listens)
          credentialChannel = AiConfig.fleet.planeCredentialFd === null ? null : openPlaneCredentialChannel({
              stream: new net.Socket({fd: AiConfig.fleet.planeCredentialFd, readable: true, writable: true, allowHalfOpen: true})
          }),
          // Held here only: a bearer never enters AiConfig
          planeCredential   = credentialChannel ? await readBootCredential() : null,
          // The credential arms through the ASSERT variant — matching the composed server's call
          // site for this same credential, so the two-home custody split AND the credential-class
          // non-alias teeth arrive together: a bearer aliasing the deployment's admission token
          // fails this boot exactly as in production. Never the direct leaf alone.
          planeClient = planeBase ? createPlaneMailboxClient({
              baseUrl   : `${planeBase.replace(/\/+$/, '')}/mc/mcp`,
              credential: assertFleetPlaneBearerClass({planeCredential})
          }) : null;

    let
        fleetWakeStreamConsumer       = null,
        armedAdmissionBearer          = '',
        openWork                      = null,
        harnessAcquisition            = null,
        hostAxesRound                 = null,
        hostDiskPressureRound         = null,
        deploymentUpdate              = null,
        nativeWakePump                = null,
        wakeRound                     = null,
        server                        = null,
        lastOpenWorkObservation       = null,
        lastGitLabOpenWorkObservation = null,
        viewer;

    const
        eventFanout    = createFleetWakeFanout(),
        seatStreamHub  = Neo.create(SeatStreamHub),
        emitFleetTopic = (topic, observedAt = null) => viewer?.agentIdentityNodeId
            ? eventFanout.publishTopic(viewer.agentIdentityNodeId, {topic, observedAt})
            : null,
        recordOpenWorkPulse = (state, gitlabState = null) => {
            const outcome = didOpenWorkPulseMutate(state, lastOpenWorkObservation);
            lastOpenWorkObservation = outcome.next;
            let changed = outcome.changed, observedAt = state?.observedAt ?? null;

            if (gitlabState?.active) {
                const glOutcome = didOpenWorkPulseMutate(gitlabState, lastGitLabOpenWorkObservation);
                lastGitLabOpenWorkObservation = glOutcome.next;
                if (glOutcome.changed) {
                    changed = true;
                    observedAt = gitlabState.observedAt ?? observedAt
                }
            }
            changed && emitFleetTopic('open-work', observedAt)
        },
        bridgeDispatch      = createBridgeTopicDispatch({
            emitTopic          : topic => emitFleetTopic(topic),
            invalidateQuestions: () => FleetControlBridge.invalidateQuestionsCache()
        }),
        readPlaneAdmission  = () => FleetControlBridge.planeFleet?.probe() ?? null;

    /**
     * @summary The teeth a configured bearer meets, applied to a piped one, at boot and at every rotation.
     * @param {Object} credential The piped `{bearer, bearerClass}`
     * @returns {String} Its fleet-surface bearer
     * @throws {Error} When the bearer aliases the admission token, the viewer mint or a fleet-surface mint
     */
    function assertPipedCredentialClass(credential) {
        assertFleetPlaneBearerClass({planeCredential: credential});
        assertFleetViewerMcAuthorizationClass({planeCredential: credential});

        return assertFleetPlaneAdmissionBearerClass({planeCredential: credential})
    }

    /**
     * @summary Reads the boot bearer, the pipe's first frame, through the teeth a configured bearer
     * meets. A refusal is answered on the pipe before the process exits, so the launcher reads why.
     * @returns {Promise<Object>} The piped `{bearer, bearerClass}`
     */
    async function readBootCredential() {
        const frame = await credentialChannel.next();

        if (!frame) {
            console.error('[fleet] the credential pipe closed before it carried the boot bearer.');
            process.exit(1)
        }

        let reason = !planeBase
            ? 'fleet.planeCredentialFd is set, but fleet.planeBase is empty: the credential pipe serves plane mode only'
            : declaresFleetPlaneBearer()
                ?'fleet.planeCredentialFd and fleet.planeBearer / fleet.planeBearerFile both name the plane bearer; with the pipe set, it is the only home'
                : frame.ok ? null : frame.reason;

        if (!reason) {
            try {
                assertPipedCredentialClass(frame.credential)
            } catch (error) {
                reason = error.message
            }
        }

        if (reason) {
            console.error(`[fleet] the piped boot bearer is refused: ${reason}`);
            await credentialChannel.answer({state: 'refused', reason});
            process.exit(1)
        }

        return frame.credential
    }

    /**
     * @summary Arms the plane's fleet surface: the wake stream and the seat-define client present
     * the fleet-surface bearer. A rotation that changes it re-arms both, so neither keeps a replaced bearer.
     * @param {String} planeAdmissionBearer Empty leaves the stream unarmed and refuses every define
     */
    function armFleetSurface(planeAdmissionBearer) {
        fleetWakeStreamConsumer?.stop();
        fleetWakeStreamConsumer = planeAdmissionBearer ? createFleetWakeSseConsumer({
            eventsUrl : `${planeBase.replace(/\/+$/, '')}/fleet/events`,
            credential: planeAdmissionBearer,
            pollDigest: args => planeClient.callTool('manage_wake_subscription', {action: 'poll-digest', ...args}),
            onFrame   : ({event, observedAt}) => {
                if (event === 'state') {
                    emitFleetTopic('health', observedAt)
                } else if (event === 'wake') {
                    FleetControlBridge.invalidateQuestionsCache();
                    emitFleetTopic('questions', observedAt);
                    emitFleetTopic('activity', observedAt);
                    emitFleetTopic('roster', observedAt)
                }
            }
        }) : null;
        fleetWakeStreamConsumer?.start();
        armedAdmissionBearer = planeAdmissionBearer;

        // The plane owns a seat's definition and operator, so a seat is defined there first, with the
        // same fleet-surface credential; an empty one refuses every define with that reason.
        FleetControlBridge.planeFleet = createPlaneFleetClient({baseUrl: planeBase, credential: planeAdmissionBearer})
    }

    /**
     * @summary Adopts a piped successor bearer: the teeth a configured bearer meets, then the plane's
     * proof for the bound viewer. On a refusal the current bearer keeps serving.
     * @param {Object} credential The piped `{bearer, bearerClass}`
     * @returns {Promise<Object>} The frame's answer
     */
    async function adoptPlaneCredential(credential) {
        let answer, planeAdmissionBearer;

        try {
            planeAdmissionBearer = assertPipedCredentialClass(credential);
            answer               = planeCredentialAnswer(await planeClient.rotate({credential: credential.bearer}), viewer.agentIdentityNodeId)
        } catch (error) {
            answer = {state: 'refused', reason: error.message}
        }

        if (answer.state === 'adopted') {
            planeAdmissionBearer !== armedAdmissionBearer && armFleetSurface(planeAdmissionBearer);
            emitFleetTopic('health');
            console.log(`[fleet] plane bearer rotated: ${answer.identity} verified plane-side; the replaced session retires once its calls settle`)
        } else {
            console.warn(`[fleet] plane bearer rotation refused: ${answer.reason}; the current bearer keeps serving`)
        }

        return answer
    }

    /** @summary Drain owned observation/sender work before closing its verified plane session. */
    async function closeObservedWorkAndPlane() {
        const stopped = await Promise.allSettled([
            Promise.resolve().then(() => fleetWakeStreamConsumer?.stop()),
            Promise.resolve().then(() => openWork?.stop()),
            Promise.resolve().then(() => hostAxesRound?.stop()),
            Promise.resolve().then(() => hostDiskPressureRound?.stop()),
            Promise.resolve().then(() => deploymentUpdate?.stop()).finally(() => deploymentUpdate?.destroy()),
            Promise.resolve().then(() => wakeRound?.stop()),
            Promise.resolve().then(() => harnessAcquisition?.stop()),
            Promise.resolve().then(() => { FleetManager.harnessAcquisitionStatusReader = null }),
            Promise.resolve().then(() => nativeWakePump?.stop())
        ]);
        await planeClient?.close();
        const failed = stopped.find(result => result.status === 'rejected');
        if (failed) throw failed.reason
    }

    if (planeClient) {
        const viewerClaimStartedAt = Date.now();
        viewer = await resolveFleetViewerClaim();
        console.log(formatFleetBootPhaseLine('viewer claim', Date.now() - viewerClaimStartedAt,
            `viewer: ${viewer.agentIdentityNodeId}, mode: plane`));

        const planeInitStartedAt = Date.now();
        const admission          = await planeClient.init({expectedIdentity: viewer.agentIdentityNodeId});
        console.log(formatFleetBootPhaseLine('plane init', Date.now() - planeInitStartedAt,
            admission.ok ? `verified: ${admission.identity}` : `refused: ${admission.reason}`));

        // The boot frame's answer, flushed before a refusal exits
        await credentialChannel?.answer(planeCredentialAnswer(admission, viewer.agentIdentityNodeId));

        if (!admission.ok) {
            const credentialSource = credentialChannel
                ? (FORGE_PAT_BEARER_CLASSES.includes(planeCredential?.bearerClass) ? 'stored-pat' : 'piped-bearer')
                : 'configured-bearer';

            console.error(formatPlaneModeRefusedLine({planeBase, admission, credentialSource}));
            process.exit(1)
        }

        // The boot witness: name the verification authority explicitly so a capture/log always
        // shows WHICH plane verified this viewer (and that the host graph was not consulted).
        console.log(`[fleet] mailbox/compose/catch-up seams bound to the containerized plane at ${planeBase} (viewer ${admission.identity} verified plane-side; host graph not consulted)`)
    } else {
        const viewerClaimStartedAt = Date.now();
        viewer = await resolveFleetViewer();
        console.log(formatFleetBootPhaseLine('viewer claim', Date.now() - viewerClaimStartedAt,
            `viewer: ${viewer.agentIdentityNodeId}, mode: host`));
        console.log(formatFleetBootPhaseLine('plane init', 0, 'skipped: host mode'));

        console.log('[fleet] fleet.planeBase is empty — mailbox/compose/catch-up seams stay in-process (host plane; viewer verified against the host graph).')
    }

    let retainedPrefetch = null;

    // From here on, EVERY exit — wiring throws included — closes the proven plane session awaited:
    // the try below spans the whole post-admission life (wiring + serve + occupied-port handling),
    // so the ALL-exits close guarantee is structural, not prose.
    try {

    if (runtime.generation) {
        lifecycle.openRuntimeCustody({
            directory    : lifecycle.getRegistry().admissionDirectory(),
            awaitRecovery: true
        });
        retainedPrefetch = createRetainedRuntimePrefetch({
            previous  : lifecycle.getLaunchAdmission().journal?.previous ?? null,
            currentPin: runtimeGenerationPin(runtime.generation)
        });
    }

    // Wire the cross-process boot-identity reader BEFORE serving: getBootIdentity() then serves the
    // orchestrator's advisory fact from the shared runtime-state dir (read at this use site), instead of
    // the advisory-unknown fallback. Fail-soft — an absent dir leaves the seam honestly unwired.
    wireBootIdentityReadSource({dir: AiConfig.orchestrator.dataDir});

    // Wire the host-edge LM Studio model-lane control surface BEFORE serving: reads decisions +
    // observed residency from the host-edge state dir and refuses writes from seats or non-LMS hosts.
    wireModelLaneService({
        bridge  : FleetControlBridge,
        stateDir: resolveHostEdgeModelLaneStateDir({
            authorityProfile   : AiConfig.orchestrator.authorityProfile,
            orchestratorDataDir: AiConfig.orchestrator.dataDir,
            lmsEnabled         : AiConfig.orchestrator.lms.enabled,
            fallbackHostEdgeDir: resolveHostEdgeStateDir()
        }),
        lmsEnabled      : AiConfig.orchestrator.lms.enabled,
        host            : AiConfig.openAiCompatible.host,
        configuredModels: {
            embedding: AiConfig.openAiCompatible.embeddingModel,
            chat     : AiConfig.openAiCompatible.model
        },
        listRegisteredSeatIds: () => FleetRegistryService.listAgents().map(entry => entry.id)
    });

    // Wire the cross-process deployment-state reader the same way: fleetDeploymentState() then serves the
    // bounded projection of the orchestrator's snapshot instead of the honest unavailable fallback. The
    // truth is read where it lives, like every other seam above: in plane mode through the admitted
    // plane client (`get_deployment_state_snapshot` — the plane's own reader verdict, projected here
    // unchanged; this process's data root has no orchestrator writing a file), in-process from the
    // snapshot file. The three leaves are read here because this entrypoint is where config resolution
    // belongs; the wiring itself owns no default. Fail-soft — an empty path with no plane leaves the seam
    // unwired, and the boot log says which.
    const deploymentStateSource = wireDeploymentStateReadSource({
        path        : AiConfig.orchestrator.deploymentStateBridge.snapshotPath,
        staleAfterMs: AiConfig.orchestrator.deploymentStateBridge.staleAfterMs,
        maxBytes    : AiConfig.orchestrator.deploymentStateBridge.maxSnapshotBytes,
        ...(planeClient ? {readImpl: createPlaneDeploymentStateReader(planeClient)} : {})
    });

    console.log(deploymentStateSource
        ? planeClient
            ? `[fleet] deployment-state read-source wired to the plane (get_deployment_state_snapshot via ${planeBase})`
            : `[fleet] deployment-state read-source wired (${AiConfig.orchestrator.deploymentStateBridge.snapshotPath})`
        : '[fleet] deployment-state read-source unwired — fleetDeploymentState answers unavailable');

    // Wire the wake-telltale producer sources (the S2 axis). This entrypoint is where config
    // resolution belongs; the adapter itself never resolves it. Fail-soft by construction — a
    // failing scan or an absent source degrades to honest per-row `unknown` inside the adapter,
    // never a fabricated state.
    //
    // The axes follow the mailbox-seam plane decision: truth that moved with the hard cut is read
    // where it now lives. In-process mode keeps the host truths (local daemon PID file + host
    // graph scan). Plane mode reads subscription intent from the containerized plane through the
    // proven client — the host graph holds only pre-cut relic rows there, and the retired local
    // daemon's absent PID file would read as OBSERVED not-running, fabricating `suppressed` for
    // every genuinely subscribed seat. The delivery axes stay honestly `unknown` in plane mode
    // until the plane exposes a vouching surface: delivery runs container-side and behind the
    // signed host receiver, and neither is observable from this process today.
    if (planeClient) {
        // The plane NOW exposes the vouching surface this branch was honestly waiting for: the
        // composed fleet-server's `/fleet/events` stream. This process consumes it with the
        // fleet-client PLANE-ADMISSION bearer — its own mint, class-checked at resolution: a
        // plane-minted MC credential must never dial the fleet surface, and an ALIASED declaration
        // refuses the boot loudly right here (the structural close below still runs); only a plane
        // bearer declared as the operator's forge PAT (`fleet.planeBearerClass`) serves both. An
        // EMPTY declaration arms nothing: the axis renders the honest reason and poll stays the truth
        // lane. One credential either way — no second header is synthesized, and the composed
        // server's boot arming covers the shared viewer identity. Connection catch-up rides
        // `poll-digest` through the proven plane client, cold start included (the stream's
        // `state` handshake vouches the subscription id). Fail-soft past construction: a dead
        // stream degrades the axis back to honest `unknown` with the disconnect reason.
        armFleetSurface(assertFleetPlaneAdmissionBearerClass({planeCredential}));

        const seatPlaneRegistry = await FleetManager.getTenantService();
        lifecycle.readStartBindingTarget = agentId => {
            const binding = seatPlaneRegistry.resolveSeatPlaneCredential({planeBase, agentId});
            return binding ? {planeId: binding.plane.id, dataRoot: binding.plane.dataRoot} : null;
        };

        FleetManager.wakeStateOptions = {
            // The proven client returns PARSED payloads (its mapToolResult owns envelope handling)
            // — the reader consumes them directly; a second parse here would reject every healthy
            // answer and silently blind the whole axis. Two projections of the ONE fleet-identities
            // read: membership for the fused S2 axis, redacted per-identity poll observations for
            // the decomposed routes verb's recency derivation.
            listActiveSubscriptionIdentities  : createPlaneWakeIdentitiesReader(planeClient),
            listActiveSubscriptionObservations: createPlaneWakeObservationsReader(planeClient),
            // read per call: a rotation re-arms the stream
            resolveDeliveryLiveness           : () => fleetWakeStreamConsumer?.resolveDeliveryLiveness() ?? {
                alive : 'unknown',
                reason: 'no fleet-surface credential declared (fleet.planeAdmissionBearer / fleet.planeAdmissionBearerFile, or a forge-PAT fleet.planeBearerClass) — poll remains the truth lane'
            },
            resolveTerminalDeliveryFailures   : () => ({
                state     : 'unknown',
                reason    : 'terminal delivery receipts live with the containerized delivery authority; not exposed yet',
                byIdentity: new Map()
            }),
            // The signed host receiver survives the hard cut HOST-side in both modes, so its
            // manifest coordinate is mode-independent truth: the `fleet.wakeReceiverManifestPath`
            // leaf binds the SAME `NEO_WAKE_RECEIVER_MANIFEST` export the runbook materializes the
            // receiver's plist from. Declared-empty ⇒ no local wake lane ⇒ arming typed-unobserved.
            wakeReceiverManifestPath: AiConfig.fleet.wakeReceiverManifestPath,
            wakeReceiverStateDir    : AiConfig.fleet.wakeReceiverStateDir,
            // The receiver address this plane can reach, for arming a GUI seat started here
            // (FleetManager.armSeatWake). Host mode binds none, so its seats stay unarmed with that reason.
            wakeReceiverBase: AiConfig.fleet.wakeReceiverBase.trim()
        };

        // The plane this Fleet serves: a seat's MC/KB live there (startAgentProvisioned) and its wake
        // route is armed against it (armSeatWake). Host mode leaves it null.
        FleetManager.planeBase = planeBase;

        console.log(`[fleet] wake-state seam bound to the containerized plane at ${planeBase} (subscription axis plane-side; delivery liveness ${fleetWakeStreamConsumer ? 'observed from the composed wake stream' : 'unarmed — no fleet-surface credential declared'}; terminal receipts honest-unknown)`)
    } else {
        // The dormant graph-attached wake daemon (`ai/daemons/wake/daemon.mjs`) is retired.
        // Host mode binds the shared host-graph subscription scan and receiver coordinates, and
        // leaves delivery liveness / terminal delivery failure receipts honestly `unknown` unless
        // an explicit resolver is injected.
        FleetManager.wakeStateOptions = {
            // The same two projections of the shared host-graph scan the plane branch reads over
            // MCP — one query, both modes, no second copy free to drift.
            listActiveSubscriptionIdentities  : readActiveWakeSubscriptionIdentities,
            listActiveSubscriptionObservations: readActiveWakeSubscriptionObservations,
            // Same mode-independent receiver-manifest coordinate as the plane branch — the signed
            // host receiver is host-bound truth either way (see the plane-branch comment).
            wakeReceiverManifestPath: AiConfig.fleet.wakeReceiverManifestPath,
            wakeReceiverStateDir    : AiConfig.fleet.wakeReceiverStateDir
        };

        const rawLocalPlaneBase = AiConfig.fleet.localPlaneBase.trim();
        const localPlaneBase    = rawLocalPlaneBase ? assertLoopbackPlaneBase(rawLocalPlaneBase) : '';

        if (localPlaneBase) {
            FleetManager.planeBase                = localPlaneBase;
            FleetManager.provisionPlaneCredential = createOwnModeSeatTokenProvisioner({
                registryPath: AiConfig.auth.seatTokenRegistryPath,
                planeId     : AiConfig.plane.id
            });
        }

        console.log(localPlaneBase
            ? `[fleet] wake-state seam stays host-local (host graph subscription scan; delivery liveness + terminal receipts honest-unknown); local own-mode MCP plane bound at ${localPlaneBase}`
            : '[fleet] wake-state seam stays host-local (host graph subscription scan; delivery liveness + terminal receipts honest-unknown)')
    }

    // The presence AXIS has ONE reader per mode and two consumers, the roster and the decomposed
    // routes verb below — never a second authority. A host Fleet reads the same projection from its
    // in-process Memory Core, so a seat's participation comes from its identity node in both modes.
    const readPresence = planeClient
        ? createPlaneWhoIsOnlineReader(planeClient)
        : createHostWhoIsOnlineReader(async () => {
            const [{default: wakeSubscriptions}, {default: graph}] = await Promise.all([
                import('../memory-core/WakeSubscriptionService.mjs'),
                import('../memory-core/GraphService.mjs')
            ]);

            // the singleton opens its graph after import; a read before that is not a closed graph
            await graph.ready();

            return {wakeSubscriptions, graph}
        });

    FleetManager.presenceStateOptions = createPresenceStateOptions({readPresence, emitTopic: emitFleetTopic});

    // The throttle axis rides the same answer: each row's plan-capacity reading and context fill, joined like presence.
    FleetManager.throttleStateOptions = createCapacityThrottleOptions(readPresence);

    // The decomposed wake-routes verb rides the SAME per-mode truth the fused wake axis was bound
    // to above — one authority per axis, never a second source. Presence joins over the roster's
    // reader; host mode leaves delivery liveness and terminal receipts honestly unbound unless an
    // explicit resolver is provided.
    const wakeRoutes = wireFleetWakeRoutesSource({
        listAgents                        : () => FleetManager.getLifecycleService().getRegistry().listAgents(),
        resolveViewerIdentity             : () => RequestContextService.getAgentIdentityNodeId(),
        listActiveSubscriptionObservations: FleetManager.wakeStateOptions.listActiveSubscriptionObservations ?? null,
        resolveDeliveryLiveness           : FleetManager.wakeStateOptions.resolveDeliveryLiveness ?? null,
        resolveTerminalDeliveryFailures   : FleetManager.wakeStateOptions.resolveTerminalDeliveryFailures ?? null,
        // Arming reads the published wake-receiver manifest through the receiver's own loader. The
        // coordinate is deployment-declared through ONE env name (`NEO_WAKE_RECEIVER_MANIFEST`,
        // bound by the `fleet.wakeReceiverManifestPath` leaf) and rides the same wakeStateOptions
        // vehicle as its sibling read paths; the path→reader composition lives in the routes
        // SOURCE, the Neo-free site the spec exercises. An explicit resolver stays the override seam.
        resolveSeatArming       : FleetManager.wakeStateOptions.resolveSeatArming ?? null,
        wakeReceiverManifestPath: FleetManager.wakeStateOptions.wakeReceiverManifestPath ?? null,
        readPresence,
        // why a seat the manifest does not carry is unarmed, as the Fleet recorded it at the start
        readFleetArming         : agentId => FleetManager.getLifecycleService().status(agentId).wakeRoute
    });

    // Wire the composed activitySource onto FleetControlBridge. The memory-core mailbox + graph
    // singletons are imported lazily at this boot use site (mirroring readActiveWakeSubscriptionIdentities's
    // lazy GraphService) and INJECTED — the composer's slot readers never import a singleton, so the
    // mailbox identity/permission binding stays here. The synced content root is the `fleet.contentRoot`
    // leaf, resolved here at the use site (a Brain checkout carries no `resources/content`, so the
    // deployment names a corpus checkout root or one origin's tree, and the pre-split path stays the
    // default); the wiring resolves the origins under it. The pulls reader fills the composer's last honest-empty slot so the PR/lane slot emits pr-activity
    // events (opens/reviews/merges) alongside issues + lane-claims + stall. Fail-soft: an unavailable
    // singleton leaves activitySource unwired.
    // Each seat's lane outlives the held page and this process: its record lives beside the registry,
    // saved for the mailbox it was read from, so a restart against another plane never shows this one's.
    const laneClaimStore  = fileStore(path.join(FleetRegistryService.getDataDir(), 'lane-claims.json')),
          laneClaimSource = planeClient ? `plane:${planeBase.replace(/\/+$/, '')}` : 'host',
          // the rotation slot reads only the subscription-backed rotation rows from wake-routes,
          // keeping one projection without pulling `who_is_online` into every `fleetActivity` read
          readWakeRoutes     = wakeRoutes ? () => (wakeRoutes.readRotationRoutes ?? wakeRoutes.readWakeRoutes)() : null,
          readGitLabLanes    = createGitLabLaneReader({
              listDefinitions  : () => FleetRegistryService.listAgents(),
              resolveCredential: id => FleetRegistryService.resolveCredential(id)
          }),
          readGitLabActivity = createGitLabActivityReader({
              listDefinitions  : () => FleetRegistryService.listAgents(),
              resolveCredential: id => FleetRegistryService.resolveCredential(id)
          });

    if (planeClient) {
        // Plane mode: every seam rides the verified client — no in-process memory-core spin-up at
        // all (opening the host graph/mailbox is the split-brain read this mode exists to end). The
        // PR/lane slot too: this process has no corpus, so the plane serves the slot from the corpus
        // its orchestrator materializes (`get_pr_lane_activity`), stall findings included.
        // The PR contributor is this process's own open-work producer (wired below, read at request
        // time), for every repository the registry's seats work on; the plane keeps the issue, lane-claim
        // and stall contributors.
        wireFleetActivityReadSource({
            listMessages         : args => planeClient.listMessages(args),
            readPrLane           : createPlanePrLaneActivityReader(planeClient),
            readGitLabLanes,
            readGitLabActivity,
            openWorkProducer     : () => openWork?.producer ?? null,
            readWakeRoutes,
            resolveViewerIdentity: () => RequestContextService.getAgentIdentityNodeId(),
            laneClaimStore,
            laneClaimSource
        });

        // Explicit observation preserves receipts; older planes refuse it before dispatch.
        wireOperatorComposeWriter({
            addMessage    : args => planeClient.addMessage(args),
            getMessage    : args => planeClient.getMessage(args),
            markRead      : args => planeClient.markRead(args),
            transitionTask: args => planeClient.transitionTask(args),
            // Observer mode is explicit and non-stamping. A Fleet mirror invocation without a scope
            // is this process's own inbox, never an implicit broad read on the plane.
            observeMessages    : args => planeClient.listMessages({...args, observer: args.observer ?? {scope: 'own'}}),
            setOperatorPresence: args => planeClient.callTool('set_operator_presence', args),
            setSeatSleep       : args => planeClient.callTool('set_seat_sleep', args)
        });

        // Plane mode holds no independently declared remote target (`{planeId, dataRoot}`) on `fleet.*`,
        // so outbound publication family checks stay explicitly unavailable rather than borrowing the
        // host graph or trusting an untargeted snapshot.
        FleetControlBridge.publishFamilySource = () => ({
            state: 'unavailable',
            code : 'family-source-configuration-unavailable'
        })
    } else {
        Promise.all([
            import('../memory-core/MailboxService.mjs'),
            import('../memory-core/GraphService.mjs'),
            import('../memory-core/OperatorPresenceService.mjs'),
            import('../memory-core/SeatSleepService.mjs'),
            import('../graph/tenantFamilyRoster.mjs')
        ]).then(([
            {default: MailboxService},
            {default: GraphService},
            {default: OperatorPresenceService},
            {default: SeatSleepService},
            {readTenantFamilyRosterSource}
        ]) => {
            wireFleetActivityReadSource({
                contentRoot          : AiConfig.fleet.contentRoot,
                listMessages         : MailboxService.listMessages.bind(MailboxService),
                graphService         : GraphService,
                readGitLabLanes,
                readGitLabActivity,
                openWorkProducer     : () => openWork?.producer ?? null,
                readWakeRoutes,
                resolveViewerIdentity: () => RequestContextService.getAgentIdentityNodeId(),
                laneClaimStore,
                laneClaimSource
            });

            // The write-side sibling: the composeOperatorMessage verb's writer. Same lazy-singleton
            // boundary discipline — the bound addMessage resolves the author + principal class from
            // the request context the authenticated ingress stamped; the seam carries payload, never
            // identity. Fail-soft: an unavailable singleton leaves the compose seam honestly unwired.
            wireOperatorComposeWriter({
                addMessage            : MailboxService.addMessage.bind(MailboxService),
                getMessage            : MailboxService.getMessage.bind(MailboxService),
                markRead              : MailboxService.markRead.bind(MailboxService),
                transitionTask        : MailboxService.transitionTask.bind(MailboxService),
                transitionPublishState: MailboxService.transitionPublishState.bind(MailboxService),
                approvePublishRevision: MailboxService.approvePublishRevision.bind(MailboxService),
                attestPublishRevision : MailboxService.attestPublishRevision.bind(MailboxService),
                editPublishRequest    : MailboxService.editPublishRequest.bind(MailboxService),
                observeMessages       : args => MailboxService.listMessages({...args, observer: args.observer ?? {scope: 'own'}}),
                setOperatorPresence   : OperatorPresenceService.setOperatorPresence.bind(OperatorPresenceService),
                setSeatSleep          : SeatSleepService.setSeatSleep.bind(SeatSleepService)
            });

            // Production injection for Fleet content publishExecutor cross-family checks: one
            // Option D tenant-roster observation per evaluation.
            FleetControlBridge.publishFamilySource = () => readTenantFamilyRosterSource({aiConfig: AiConfig})
        }).catch(error => console.warn('[fleet] activity source not wired:', error?.message ?? error))
    }

    // The mailbox mirror goes live ONLY behind the boundary: the adapter + MailboxService load
    // lazily (the established cross-process read pattern — pay the memory-core import when a pane
    // actually asks), and the bound identity resolves PER REQUEST from the context the transport
    // stamped — the composer never receives, trusts, or forwards a caller-supplied viewer.
    // The whoami bootstrap seam: the SAME per-request binding the mirror source reads — the
    // ingress stamps the viewer, this exposes it as the identity the cockpit passes back
    // explicitly as the mirror's subject (the anti-fork contract's missing first leg).
    FleetControlBridge.viewerIdentitySource = {
        resolveViewerIdentity: () => RequestContextService.getAgentIdentityNodeId()
    };

    // The S3 catch-up source stays behind the authenticated ingress. Its two calls reuse the exact
    // Memory Core registered operations (schema validation, source ownership, recorder, and
    // notAuthority envelopes included) through a lazy import; no MCP code crosses into the Body.
    // The closure holds zero result cache. The source instance holds only per-viewer runtime anchors,
    // so a cockpit reload preserves them while this process lives and a service restart resets them.
    const callHistoryOperation = planeClient
        ? (name, args) => planeClient.callTool(name, args)
        : async (name, args) => {
            const {callTool} = await import('../../mcp/server/memory-core/toolService.mjs');

            return callTool(name, args)
        };

    wireFleetCatchUpSource({
        exploreMemoryHistory     : args => callHistoryOperation('explore_memory_history', args),
        explorePullRequestHistory: args => callHistoryOperation('explore_pull_request_history', args),
        resolveViewerIdentity    : () => RequestContextService.getAgentIdentityNodeId()
    });

    // The memories view rides the SAME operation boundary as the catch-up source: the single
    // registered `get_all_summaries` op through the proven plane client (plane mode) or the lazy
    // tool-service import (in-process mode). Zero new Memory Core surface — the session-summary
    // corpus is the deployment's settled team-visible cross-author read, so no per-request
    // authority is simulated here.
    wireFleetMemoriesSource({
        getAllSummaries      : args => callHistoryOperation('get_all_summaries', args),
        resolveViewerIdentity: () => RequestContextService.getAgentIdentityNodeId()
    });

    // The Tasks view reads the existing truth verbs only: the deployment-state snapshot and the
    // REM pipeline state ride the same Memory Core operation boundary as the sources above. The
    // Knowledge Base's own ingestion progress is reachable ONLY in in-process mode — the plane
    // client proves its identity against the Memory Core plane and holds no Knowledge Base
    // session — so plane mode leaves that operation out and the source answers the axis as
    // `unwired` (the snapshot carries the deployment's real ingestion lane in both modes).
    wireFleetTasksSource({
        getDeploymentStateSnapshot: args => callHistoryOperation('get_deployment_state_snapshot', args),
        getRemPipelineState       : args => callHistoryOperation('get_rem_pipeline_state', args),
        resolveViewerIdentity     : () => RequestContextService.getAgentIdentityNodeId(),
        ...(planeClient ? {} : {
            getIngestionProgress: async args => {
                const
                    {callTool} = await import('../../mcp/server/knowledge-base/toolService.mjs'),
                    result     = await callTool('get_ingestion_progress', args),
                    text       = result?.content?.find?.(item => item?.type === 'text')?.text;

                // the in-process tool service may answer the transport envelope; the source reads
                // the payload, so unwrap exactly as the plane client does for its own results
                return typeof text === 'string' ? JSON.parse(text) : result
            }
        })
    });

    // The Golden Path view reads both producer surfaces through Memory Core operations, because
    // the handoff volume is the plane's and a fleet server on the host (the packaged shell's
    // plane-attach mode) has no handoff file of its own. The route sidecar carries admission;
    // `get_sandman_handoff` carries the complete human-readable strategic section and its own file
    // update/freshness metadata. The two axes stay independent: handoff staleness does not alter
    // route capability. Nothing is ranked here.
    wireFleetGoldenPathSource({
        getComputedRoute   : args => callHistoryOperation('get_computed_route', args),
        getRemPipelineState: args => callHistoryOperation('get_rem_pipeline_state', args),
        getSandmanHandoff  : args => callHistoryOperation('get_sandman_handoff', args)
    });

    // The Observatory's scene: the whole graph the viewer may see, in one `get_graph_scene` read, with the
    // route the Golden Path view above reads as its overlay, so the two cannot disagree about which route
    // is current. The graph's own RLS decides what is absent; this feed reinvents no filter.
    wireFleetGraphSceneSource({
        getComputedRoute: args => callHistoryOperation('get_computed_route', args),
        getGraphScene   : args => callHistoryOperation('get_graph_scene', args)
    });

    // The memories DRILL-IN rides the same operation boundary one level deeper: the single
    // registered `get_session_memories` op serves the turn-level records a summary card points
    // at. Same posture as the summaries source — the memory corpus is the deployment's settled
    // team-visible read; the plane's own sharing policy governs what the operation answers.
    wireFleetSessionMemoriesSource({
        getSessionMemories   : args => callHistoryOperation('get_session_memories', args),
        resolveViewerIdentity: () => RequestContextService.getAgentIdentityNodeId()
    });

    // The thought stream rides the same operation boundary: the single registered
    // `query_recent_turns` op answers a seat's newest public turn summaries, and the plane's own
    // sharing policy decides what a viewer may see of a peer.
    wireFleetRecentTurnsSource({
        queryRecentTurns     : args => callHistoryOperation('query_recent_turns', args),
        resolveViewerIdentity: () => RequestContextService.getAgentIdentityNodeId()
    });

    // Memory candidates are read where the seats live, and this relay is the process that launches
    // them; the composed plane service holds no seats and leaves the source unwired.
    FleetControlBridge.memoryCandidatesSource = {
        async readMemoryCandidates(context) {
            const candidates = await detectMemoryCandidates(context);

            return {capability: {state: 'wired'}, candidates, count: candidates.length,
                ...(context ? {scope: {kind: 'seat', id: context.agent.id}} : {})}
        }
    };

    FleetControlBridge.mailboxMirrorSource = {
        async readMailboxMirror(params = {}) {
            const {readFleetMailboxMirror} = await import('./fleetMailboxMirrorAdapter.mjs');

            // Plane mode keeps the audit contract intact: the read executes as the plane bearer's
            // subject, which init PROVED is the boot viewer — the same identity the ingress stamps
            // on every request and resolveBoundIdentity reports. One identity, two witnesses.
            if (planeClient) {
                return readFleetMailboxMirror({
                    listMessages        : args => planeClient.listMessages(args),
                    resolveBoundIdentity: () => RequestContextService.getAgentIdentityNodeId(),
                    ...params
                })
            }

            const {default: MailboxService} = await import('../memory-core/MailboxService.mjs');

            return readFleetMailboxMirror({
                mailboxService      : MailboxService,
                resolveBoundIdentity: () => RequestContextService.getAgentIdentityNodeId(),
                ...params
            })
        }
    };

        const transportStartedAt = Date.now();

        AcpWakeService.stopping     = false;
        AcpWakeService.resolveRoute = AiConfig.fleet.wakeReceiverManifestPath
            ? createManifestAcpRouteResolver({manifestPath: AiConfig.fleet.wakeReceiverManifestPath})
            : null;

        // Claim the transport before starting an observer that can persist or send. A rejected
        // second boot must never compete with the incumbent's ledger or automatic wake path.
        lifecycle.seatStreamHub = seatStreamHub;
        server = await startFleetBridgeServer({
            port,
            bearerToken,
            acpWakeHandler: AcpWakeService.createHttpHandler(),
            dispatch      : bridgeDispatch,
            eventFanout,
            seatStreamHub,
            viewerContext : viewer,
            // Custody: this server answers for a seat only while it holds the agent process it spawned
            runsHere      : seatId => Boolean(lifecycle.getSeat(seatId)?.child),
            allowedOrigins: origins,
            // The launcher's custody decision, resolved at the use site: Agent Institution arms
            // the browser bearer handshake in this process env; a standalone boot defaults off.
            bearerHandshake: AiConfig.fleet.bearerHandshake,
            // The viewer's class-3 MC mint, when the deployment declares one: class-asserted here
            // (never the relay's plane or admission credential), served by the armed handshake as
            // the pair, refused at transport startup if it aliases the process bearer. Empty is
            // the honest not-armed default.
            mcAuthorization: assertFleetViewerMcAuthorizationClass({planeCredential}) || null,
            readPlaneAdmission,
            runInContext   : (context, fn) => RequestContextService.run(context, fn)
        });
        const acpWakePort = server.address?.()?.port;
        if (FleetManager.wakeStateOptions && acpWakePort) {
            FleetManager.wakeStateOptions.acpWakeHostUrl = `http://127.0.0.1:${acpWakePort}/wake/acp`
        }

        if (FleetManager.wakeStateOptions.wakeReceiverManifestPath && FleetManager.wakeStateOptions.wakeReceiverStateDir) {
            nativeWakePump = startFleetPrimaryWakePump({
                manifestPath    : FleetManager.wakeStateOptions.wakeReceiverManifestPath,
                stateDir        : FleetManager.wakeStateOptions.wakeReceiverStateDir,
                verifyCodexRoute: (config, resident) => FleetManager.verifyCodexWakeRoute(config, resident)
            })
        }

        const bridgeState = await settleFleetBridge({
            port    : neuralLinkConfig.port,
            registry: FleetRegistryService
        });

        if (bridgeState.state === FLEET_BRIDGE_STATES.READY) {
            console.log(`[fleet] Neural Link Bridge ${bridgeState.state} on port ${bridgeState.port} (${bridgeState.action}; key sha256 ${bridgeState.publicKeySha256?.slice(0, 12)}…)`);
        } else {
            console.warn(`[fleet] Neural Link Bridge ${bridgeState.state} on port ${bridgeState.port} (${bridgeState.reason}): ${bridgeState.summary} Next step: ${bridgeState.nextStep}`);
        }

        // Each seat reads with its own PAT. This entrypoint owns the one enable switch after the
        // plane proved the viewer, whose observations the plane's intake admits and sends as @system,
        // and whose admitted wakes it reads back from the receiver's records.
        wakeRound = AiConfig.fleet.openWorkWakes && planeClient ? wireFleetOpenWorkWakes({
            registry    : FleetRegistryService,
            isEnabled   : () => AiConfig.fleet.openWorkWakes,
            admitWake   : observation => planeClient.callTool('admit_open_work_wake', observation),
            readDelivery: messageIds => planeClient.callTool('read_open_work_wake_delivery', {messageIds}),
            readPresence
        }) : null;

        // The same session publishes each pulse's projection to the plane, whose copy every seat's digest reads,
        // and publishes managed-seat harness metadata on startup, definitionChange, and every pulse (`publish_host_axes`).
        const copyRound = planeClient ? wireFleetOpenWorkCopy({publish: args => planeClient.callTool('publish_open_work_copy', args)}) : null;
        hostAxesRound   = planeClient ? wireFleetHostAxes({registry: FleetRegistryService, publish: args => planeClient.callTool('publish_host_axes', args)}) : null;
        void hostAxesRound?.publishNow();

        const externalIssueRound = wakeRound ? createExternalIssueReplyRound({
            watchStore : fileStore(path.join(FleetRegistryService.getDataDir(), 'external-issue-watches.json')),
            cursorStore: fileStore(path.join(FleetRegistryService.getDataDir(), 'external-issue-reply-cursors.json'), {fsync: true}),
            readers    : seatReaders({
                listDefinitions  : () => FleetRegistryService.listAgents(),
                resolveCredential: id => FleetRegistryService.resolveCredential(id),
                readPresence
            }),
            admitWake: observation => planeClient.callTool('admit_open_work_wake', observation),
            isEnabled: () => AiConfig.fleet.openWorkWakes
        }) : null;

        hostDiskPressureRound = wakeRound ? wireFleetHostDiskPressure({
            registry : FleetRegistryService,
            store    : fileStore(path.join(FleetRegistryService.getDataDir(), 'host-disk-pressure-episode.json'), {fsync: true}),
            admitWake: observation => planeClient.callTool('admit_open_work_wake', observation),
            readPresence,
            isEnabled: () => AiConfig.fleet.openWorkWakes
        }) : null;

        deploymentUpdate = wakeRound && normalizeLoopbackPlaneBase(planeBase) ? Neo.create(DeploymentUpdateService, {
            store         : fileStore(path.join(FleetRegistryService.getDataDir(), 'deployment-update-episode.json'), {fsync: true}),
            readDeployment: () => deploymentStateSource?.produceDeploymentState(),
            readGeneration: () => runtime.verified,
            listAgents    : () => FleetRegistryService.listAgents(),
            readPresence,
            isEnabled     : () => AiConfig.fleet.openWorkWakes,
            admitWake     : observation => planeClient.callTool('admit_open_work_wake', observation),
            readDelivery  : messageIds => planeClient.callTool('read_open_work_wake_delivery', {messageIds})
        }) : null;

        openWork = wireFleetOpenWorkSource({registry: FleetRegistryService, readPresence,
            onPulse: (state, {gitlabState, ...projectionInputs} = {}) => {
                recordOpenWorkPulse(state, gitlabState);
                const externalIssueRead = externalIssueRound?.().catch(() => {
                    console.warn('[fleet] external issue watch list or checkpoints unreadable for this pulse.');
                });
                // Trigger off the awaited GitHub pulse so a slow recursive disk walk never stalls review wakes;
                // `wireFleetHostDiskPressure` owns its single-flight lifetime and `closeObservedWorkAndPlane` drains it.
                void hostDiskPressureRound?.pulse();
                void deploymentUpdate?.pulse();
                return Promise.all([wakeRound?.(state), copyRound?.(state, projectionInputs), hostAxesRound?.publishNow(), externalIssueRead])
            }});

        // Nothing but the Fleet ever updates a seat's harness: it fetches and admits every opted-in family's
        // new builds itself, a seat adopts one at its next Start, and builds no seat holds are retired.
        harnessAcquisition = wireFleetHarnessAcquisition({
            context   : family => lifecycle.harnessAcquisitionContext(family),
            retire    : family => lifecycle.retireHarnessGenerations(family),
            intervalMs: AiConfig.fleet.harnessGenerations.checkIntervalHours * 3_600_000,
            onUpdate  : () => {
                emitFleetTopic('health');
                emitFleetTopic('roster')
            }
        });
        FleetManager.harnessAcquisitionStatusReader = () => harnessAcquisition?.status?.() ?? null;

        AiConfig.fleet.openWorkWakes && console.log(wakeRound
            ? '[fleet] open-work wakes wired; rounds stay quiet until measured admission holds'
            : '[fleet] open-work wakes requested but unwired: a plane-verified viewer is required');

        const bridgeSupervisor = superviseFleetBridge({
            port             : neuralLinkConfig.port,
            registry         : FleetRegistryService,
            initialSettlement: bridgeState,
            onStateChange(settlement, previousSettlement) {
                if (settlement?.state !== previousSettlement?.state || settlement?.action === 'started' || settlement?.action === 'replaced') {
                    emitFleetTopic('health');
                    emitFleetTopic('roster')
                }
                if (settlement?.state !== FLEET_BRIDGE_STATES.READY) {
                    console.warn(`[fleet] Neural Link Bridge ${settlement?.state} on port ${settlement?.port} (${settlement?.reason}): ${settlement?.summary} Next step: ${settlement?.nextStep}`);
                } else if (
                    settlement.action === 'started'
                    || settlement.action === 'replaced'
                    || previousSettlement?.state !== FLEET_BRIDGE_STATES.READY
                ) {
                    console.log(`[fleet] Neural Link Bridge ${settlement.state} on port ${settlement.port} (${settlement.action}; key sha256 ${settlement.publicKeySha256?.slice(0, 12)}…)`);
                }
            }
        });

        // AWAITED plane teardown before every exit: an un-awaited close races process death, which
        // leaks the proven plane session (the server reaps it only on its own timeline).
        let shutdown;
        /** @summary Drains in-flight requests and seals runtime continuity under one whole-quit budget (`AiConfig.fleet.shutdownBudgetMs`). */
        const cleanShutdown = signal => shutdown ??= (async () => {
            const
                startedAt      = Date.now(),
                elapsed        = () => Date.now() - startedAt,
                proofTimeoutMs = lifecycle.getLaunchAdmission().proofTimeoutMs,
                budgetMs       = AiConfig.fleet.shutdownBudgetMs > 0 ? AiConfig.fleet.shutdownBudgetMs : proofTimeoutMs,
                remaining      = () => Math.max(0, budgetMs - elapsed());
            console.log(`[fleet] received ${signal}; stopping.`);
            AcpWakeService.beginShutdown();
            await lifecycle.stopSelfOwningSeats?.();
            bridgeSupervisor?.stop();
            // no new harness run starts; one in flight dies with the process, and its family's next run sweeps its staging
            harnessAcquisition?.stop();
            FleetManager.harnessAcquisitionStatusReader = null;
            try {
                // The first line lands before the first await: a handoff the host kills mid-way still leaves its trace.
                if (runtime.generation) {
                    console.log(`[fleet] continuity handoff starting: ${lifecycle.listRunning().length} running seat(s); shutdown budget ${budgetMs} ms; drain and proofs bounded by ${proofTimeoutMs} ms each`);
                } else {
                    console.log('[fleet] continuity handoff skipped: no runtime generation, so a successor restores no seat');
                }
                runtime.generation && console.log(`[fleet] continuity handoff: draining requests (${elapsed()} ms / ${budgetMs} ms budget)`);
                await server.drainFleetRequests(Math.min(proofTimeoutMs, remaining()));
                if (runtime.generation) {
                    // Each stage is witnessed before its await, so a kill mid-stage still names the stage it died in.
                    await lifecycle.handoffRuntimeCustody({
                        tenantService: await FleetManager.getTenantService(),
                        deadlineMs   : remaining(),
                        onStage      : stage => console.log(`[fleet] continuity handoff: ${stage} (${elapsed()} ms / ${budgetMs} ms budget)`)
                    });
                    console.log(`[fleet] continuity handoff sealed after ${elapsed()} ms (budget ${budgetMs} ms); a successor rebinds the released origin`);
                }
            } catch (error) {
                // The service names the stage it refused at (`Fleet continuity refused: <stage>.`); the log keeps it with the time it took.
                console.error(`[fleet] continuity handoff was not completed after ${elapsed()} ms: ${error?.message ?? error} (budget ${budgetMs} ms); a package update must refuse surviving-seat continuity.`);
            } finally {
                try {
                    const prefetch = retainedPrefetch;
                    retainedPrefetch = null;
                    await prefetch?.release();
                    await lifecycle.getLaunchAdmission().closeUnclean();
                    await closeObservedWorkAndPlane();
                } finally {
                    process.exit(0);
                }
            }
        })();

        process.on('SIGTERM', () => cleanShutdown('SIGTERM'));
        process.on('SIGINT',  () => cleanShutdown('SIGINT'));

        // Identity facts only — the bearer is deliberately absent from every log line this
        // process emits; the launcher that supplied (or will inject) it owns the hand-off.
        console.log(`[fleet] authenticated app<->fleet transport listening on http://127.0.0.1:${server.address().port}/fleet (viewer: ${viewer.agentIdentityNodeId}, bearer: ${AiConfig.fleet.bearerFd != null ? 'piped' : AiConfig.fleet.bearer ? 'supplied' : 'generated'})`);
        console.log(formatFleetBootPhaseLine('transport', Date.now() - transportStartedAt, `port: ${server.address().port}`));

        // Every later frame on the credential pipe is a rotation, adopted one at a time
        credentialChannel?.serve(adoptPlaneCredential).then(
            ()    => console.log('[fleet] the credential pipe closed; the bound plane bearer keeps serving'),
            error => console.error(`[fleet] the credential pipe failed (${error?.message ?? error}); the bound plane bearer keeps serving`)
        );

        if (runtime.generation) {
            const runtimeVerifyStartedAt = Date.now();
            let   runtimeVerified        = false;
            try {
                await runtime.verify();
                runtimeVerified = true;
                console.log(formatFleetBootPhaseLine('runtime verify', Date.now() - runtimeVerifyStartedAt,
                    `generation ${runtime.generation.id.slice(0, 12)}${runtime.verifiedByHost ? ' (host-verified)' : ''}`));
                const recoveryStartedAt = Date.now();
                const prefetch          = retainedPrefetch;
                retainedPrefetch        = null;
                const dispositions = await lifecycle.recoverRuntimeCustody({
                    tenantService: await FleetManager.getTenantService(),
                    prefetch
                });
                const recoveryMs = Date.now() - recoveryStartedAt;
                const record     = lifecycle.getLaunchAdmission().continuityRecord;
                // The successor says what it inherited: a lost handoff is the one fact the roster line cannot name by itself.
                console.log(`[fleet] continuity recovery: previous issuer ${record?.previousReason ?? (record?.handoffProved ? 'handed-off' : 'none')}` +
                    (record?.origin ? ` at ${record.origin}` : '') + `; ${dispositions.length} retained generation(s)` +
                    (dispositions.length ? ': ' + dispositions.map(row => `${row.agentId} ${row.state}${row.detail ? ` (${row.detail})` : ''}`).join(', ') : ''));
                console.log(formatFleetBootPhaseLine('recovery', recoveryMs, `${dispositions.length} retained generation(s)`));
                emitFleetTopic('roster')
            } catch (error) {
                if (!runtimeVerified) {
                    const prefetch = retainedPrefetch;
                    retainedPrefetch = null;
                    await prefetch?.release();
                    lifecycle.getLaunchAdmission().failRuntimeVerification();
                    emitFleetTopic('roster');
                    console.error(`[fleet] runtime verification failed; Starts remain refused: ${error?.message ?? error}`);
                    console.log(formatFleetBootPhaseLine('runtime verify', Date.now() - runtimeVerifyStartedAt,
                        `failed: ${error?.code || 'runtime-integrity-failed'}`));
                    console.log(formatFleetBootPhaseLine('recovery', 0, 'skipped: runtime verification failed'));
                } else {
                    throw error;
                }
            }
        } else {
            console.log(formatFleetBootPhaseLine('runtime verify', 0, 'skipped: no runtime generation'));
            console.log(formatFleetBootPhaseLine('recovery', 0, 'skipped: no runtime generation'));
        }

        // Seat-conflation honesty at boot: a viewer claim that IS a registered agent identity
        // means every operator action through this transport inherits agent attribution — the
        // gh-auth fallback on a seat machine produces exactly this. The transport stays up (the
        // admission is truthful about its subject); the operator sends knowingly or fixes the
        // credential. All three check outcomes are named or deliberately silent: conflated warns
        // loudly; a null decision (empty id list — the registry reader swallows missing/corrupt
        // files into empty, so [] is genuinely ambiguous between "no agents" and "unreadable",
        // and the reader's own warn is the disambiguator) logs that it CANNOT judge; only a
        // verified-clean posture is silent — the healthy operator case earns no noise. A throwing
        // check degrades the CHECK (named), never the boot.
        try {
            const conflation = describeOperatorSeatConflation({
                viewerIdentity: viewer.agentIdentityNodeId,
                registeredIds : FleetManager.getLifecycleService().getRegistry().listAgents().map(entry => entry.id)
            });

            if (conflation?.conflated) {
                console.warn(`[fleet] ${operatorSeatConflationWarning(conflation.seatIdentity)}`)
            } else if (conflation === null) {
                console.log('[fleet] operator-seat conflation check: the registry lists no agents — cannot judge (a fresh plane, or an unreadable registry; an unreadable one warns separately).')
            }
        } catch (error) {
            console.warn(`[fleet] operator-seat conflation check unavailable (non-fatal): ${error.message}`)
        }
    } catch (error) {
        // EVERY exit below this line closes the proven plane session AWAITED — startup failures,
        // probe failures, reuse, and refusal alike would otherwise orphan it on the plane. The
        // client's close() is a shared terminal barrier, so overlapping closers are safe. The
        // wake-stream consumer stops on the same paths: its reconnect loop must not outlive boot.
        const ownedServer = server;
        try {
            await lifecycle.stopSelfOwningSeats?.();
            const prefetch = retainedPrefetch;
            retainedPrefetch = null;
            await prefetch?.release();
            await lifecycle.getLaunchAdmission().closeUnclean();
            await closeObservedWorkAndPlane();
        } finally {
            eventFanout.dispose();
            seatStreamHub.destroy();
            ownedServer?.close();
        }
        if (error?.code !== 'EADDRINUSE' || ownedServer) {
            throw error
        }

        // Occupied port: reuse-or-refuse through the incumbent's authenticated probe — never
        // silent adoption of a process we cannot verify.
        let probe;

        try {
            probe = await probeExistingFleetServer({
                probeUrl           : `http://127.0.0.1:${port}/fleet/probe`,
                bearerToken,
                agentIdentityNodeId: viewer.agentIdentityNodeId
            })
        } catch (probeError) {
            throw probeError
        }

        if (probe.reusable) {
            console.log(`[fleet] healthy Fleet already listening on port ${port} (${probe.reason}; viewer: ${probe.viewer}, pid: ${probe.pid}) — reusing it.`);
            process.exit(0)
        }

        console.error(`[fleet] port ${port} is occupied and NOT reusable: ${probe.reason}`);
        process.exit(1)
    }
}

// Process-entry only: start + register signal handlers ONLY when this file is the main module, never
// on import — preserves the process-entry isolation invariant (mirrors the orchestrator/kb daemons).
const isDirectRun = isEntryModule(import.meta.url);

if (isDirectRun) {
    boot().catch(error => {
        console.error('[fleet] dev server failed to start:', error.message);
        process.exit(1)
    })
}
