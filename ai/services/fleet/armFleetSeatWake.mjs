import {armSeatWakeRoute}           from '../../daemons/wake/armSeatWakeRoute.mjs';
import {SESSION_ROTATE_TRIGGER}     from '../../daemons/wake/sessionRotation.mjs';
import {createPlaneMailboxClient}   from './planeMailboxClient.mjs';
import {deriveHarnessWakeAddress}   from './deriveHarnessLaunchSpec.mjs';
import {normalizeSecureMcpEndpoint} from './mcpWireParsing.mjs';
import {redactReadFailure}          from './redactReadFailure.mjs';
import {resolveSeatPlaneTarget}     from './resolveSeatPlaneTarget.mjs';

/**
 * @module ai/services/fleet/armFleetSeatWake
 * @summary Arms the wake route of a GUI seat the Fleet has just launched, acting AS that seat on its
 * plane, so a peer's message wakes the window without anyone subscribing it by hand.
 *
 * **Why the Fleet and not a hook inside the harness.** A seat's route needs a subscription owned by
 * the seat's own identity, addressed to the exact window it runs in. The Fleet holds both facts at
 * launch: the seat's plane credential, proven to resolve to the seat before spawn, and the
 * `--user-data-dir` it launched the window with. A harness hook would depend on each harness running
 * it; this caller does not.
 *
 * **The plane decides what "the same route" is.** Every start subscribes the seat's one route —
 * `SENT_TO_ME`, no filters, this receiver's URL — and the Memory Core's `subscribe` either returns the
 * existing row for that route key, refreshed to this window and dispatch, or creates one. A row on
 * another receiver, trigger or filter is a different route: it neither stands in for this one nor is
 * withdrawn.
 *
 * **Never fails a start.** Every refusal is a returned `{state: 'unarmed', reason}`; the seat keeps
 * running and its status says why it cannot be woken. `null` means "no GUI wake applies to this
 * family" — the Fleet records nothing, and a family with its own route keeps it: OpenCode's, and the
 * pull route a Claude Desktop seat arms at its own SessionStart.
 *
 * **Two route classes, one path.** The `wake` class arms the `SENT_TO_ME` route that types a wake
 * digest. The `rotation` class arms the `SESSION_ROTATE` route that opens the seat's fresh session after
 * its sunset handover (`ai/daemons/wake/sessionRotation.mjs`). That route admits no wake, so a Claude
 * Desktop seat whose wakes are pulled still gets one, and its SessionStart arming leaves it alone,
 * because it retires only `SENT_TO_ME` routes that type.
 */

/**
 * The receiver dispatch per GUI family the Fleet arms: `appName` selects the family's composer
 * keystroke dialect and process-identity lookup while the OS target is the seat's `userDataDir`-resolved
 * running process (`instancePid` -> `System Events` `application process id`), plus the focus seed
 * Codex requires. Claude Desktop has no entry: its seat retires every route that types into its window
 * when it arms its pull route, so one armed here would only come back stale.
 * @type {Object}
 */
export const GUI_WAKE_DISPATCH = Object.freeze({
    'antigravity'     : Object.freeze({adapter: 'osascript', appName: 'Antigravity'}),
    'codex-desktop'   : Object.freeze({adapter: 'osascript', appName: 'Codex', focusSeedKey: 'r'}),
    'opencode-desktop': Object.freeze({adapter: 'osascript', appName: 'OpenCode'})
});

/**
 * The receiver dispatch per GUI family whose fresh-session step is measured: the app's shortcuts come
 * from `hostHarnessMetadata.mjs`. Codex and Antigravity join once their fresh-session keystroke is
 * measured.
 * @type {Object}
 */
export const GUI_ROTATION_DISPATCH = Object.freeze({
    'claude-desktop': Object.freeze({adapter: 'osascript', appName: 'Claude'})
});

/**
 * Families whose `SESSION_ROTATE` route runs over native `primary-session` transport when enrolled,
 * never falling back to unmeasured `osascript` keystrokes when unenrolled.
 * @type {ReadonlyArray<String>}
 */
export const PRIMARY_SESSION_ROTATION_FAMILIES = Object.freeze(['antigravity']);

/**
 * The route classes this path arms: the dispatch table each reads and the trigger each subscribes.
 * @type {Object}
 */
export const FLEET_ROUTE_CLASSES = Object.freeze({
    wake    : Object.freeze({dispatchTable: GUI_WAKE_DISPATCH,     trigger: 'SENT_TO_ME'}),
    rotation: Object.freeze({dispatchTable: GUI_ROTATION_DISPATCH, trigger: SESSION_ROTATE_TRIGGER})
});

/**
 * @summary Arms one launched GUI seat: proves its plane credential, subscribes its route, and
 * publishes the route to the host receiver.
 * @param {Object} options
 * @param {Object} options.agent Registry definition (`id`, `harnessType`, `githubUsername`, `mcpTarget`).
 * @param {String} options.instanceHome The started seat's harness home (from its lifecycle status).
 * @param {String} options.planeBase The plane this Fleet is attached to (`fleet.planeBase`).
 * @param {String} options.receiverBase The receiver's plane-facing base (`fleet.wakeReceiverBase`).
 * @param {String} options.manifestPath The receiver's route manifest (`fleet.wakeReceiverManifestPath`).
 * @param {Object} options.tenantService Resolves the seat's plane resources and credential.
 * @param {AbortSignal} [options.startSignal] Pending Start fence. The caller holds the seat home
 *     through this operation, so cancellation cleanup cannot withdraw a newer Start's subscription.
 * @param {String} [options.routeClass='wake'] A {@link FLEET_ROUTE_CLASSES} key: `wake` or `rotation`.
 * @param {Function} [options.createClient=createPlaneMailboxClient] Plane MCP client seam.
 * @param {Function} [options.armRoute=armSeatWakeRoute] Publish seam.
 * @param {Object} [options.logger=console]
 * @returns {Promise<Object|null>} `{state: 'ready'|'unarmed', reason, adapter, addressType,
 *     instanceAddress, subscriptionId}`, or `null` when no GUI wake applies to the family.
 *     A canceled attempt whose withdrawal cannot be confirmed also returns `cleanupUnresolved: true`
 *     and the candidate `subscriptionId` when known; it never reports that route ready or removed.
 */
export async function armFleetSeatWake({
    agent,
    instanceHome,
    planeBase,
    receiverBase,
    manifestPath,
    primarySession = null,
    tenantService,
    startSignal,
    routeClass   = 'wake',
    createClient = createPlaneMailboxClient,
    armRoute     = armSeatWakeRoute,
    logger       = console
} = {}) {
    const routeSpec = FLEET_ROUTE_CLASSES[routeClass];

    if (!routeSpec) throw new Error(`armFleetSeatWake: unknown route class '${routeClass}'`);

    const supportsPrimary = routeClass === 'wake'
        ? ['codex-desktop', 'antigravity'].includes(agent?.harnessType)
        : routeClass === 'rotation' && PRIMARY_SESSION_ROTATION_FAMILIES.includes(agent?.harnessType);
    const dispatch = primarySession && supportsPrimary ? {adapter: 'primary-session'} : routeSpec.dispatchTable[agent?.harnessType];

    if (!dispatch) return null;

    const address = deriveHarnessWakeAddress({harnessType: agent.harnessType, instanceHome});

    if (!address) {
        return {state: 'unarmed', reason: 'the seat has no launched profile to address'}
    }
    if (primarySession && (!supportsPrimary || primarySession.family !== agent.harnessType ||
        primarySession.agentId !== agent.id || primarySession.instanceHome !== instanceHome ||
        (routeClass === 'rotation' && (typeof primarySession.projectId !== 'string' || !primarySession.projectId ||
            typeof primarySession.projectRoot !== 'string' || !primarySession.projectRoot)))) {
        return {state: 'unarmed', reason: 'primary-session host admission is incomplete or inconsistent'}
    }

    // Every reason lands on a public status, and the plane, the publisher and thrown errors author most
    // of them: each one passes the Fleet's diagnostic reduction.
    const route   = {adapter: dispatch.adapter, ...address, subscriptionId: null},
          unarmed = reason => ({state: 'unarmed', reason: redactReadFailure(reason), ...route}),
          login   = typeof agent.githubUsername === 'string' ? agent.githubUsername.trim().replace(/^@/, '') : '',
          target  = agent.mcpTarget;

    if (startSignal?.aborted) return unarmed('start canceled by Stop');

    if (!login) return unarmed('the seat has no GitHub identity to subscribe as');

    // The seat subscribes where its start placed its Memory Core, with the credential proven there.
    const placement = resolveSeatPlaneTarget({target, harnessType: agent.harnessType, planeBase});
    let   plan, credential, stored = null;

    if (placement.kind === 'tenant') {
        plan       = tenantService?.resolveMcpResources(target.tenantId);
        credential = plan && tenantService.resolveMcpCredential(target.tenantId);

        if (!plan || !credential) return unarmed('the seat\'s plane is not connected');

        if (normalizeSecureMcpEndpoint(planeBase ?? '') !== plan.endpoint) {
            return unarmed('the seat\'s plane is not the plane this Fleet is attached to, and the receiver URL is declared for that plane only')
        }
    } else if (placement.kind === 'plane') {
        stored = tenantService?.resolveSeatPlaneCredential({planeBase: placement.endpoint, agentId: agent.id});

        if (!stored) return unarmed('the seat holds no plane credential to subscribe with');

        plan       = placement;
        credential = stored.credential;
    } else {
        return unarmed(placement.reason || 'the seat has no plane placement that dispatches wakes')
    }

    if (!receiverBase || !manifestPath) {
        return unarmed('no wake receiver is declared (fleet.wakeReceiverBase and fleet.wakeReceiverManifestPath)')
    }

    let url;

    try {
        url = new URL('/wake', receiverBase).href
    } catch {
        return unarmed('fleet.wakeReceiverBase is not a valid URL')
    }

    const identity = `@${login}`;

    // A Start on a seat that is already running skips the start's own proof, so arming proves the
    // binding itself: the credential subscribes only on the plane it was stored against.
    if (stored) {
        const binding = await tenantService.probeSeatPlaneCredential({
            planeBase       : placement.endpoint,
            credential,
            expectedIdentity: identity,
            expectedPlane   : stored.plane
        });

        if (startSignal?.aborted) return unarmed('start canceled by Stop');

        if (!binding?.ok) return unarmed(`the seat's plane credential is not proven on this plane: ${binding?.reason ?? 'no reason given'}`);
    }

    const client  = createClient({baseUrl: plan.resources['memory-core'].url, credential});
    const publish = () => armRoute({
        listSubscriptions    : async () => (await client.callTool('manage_wake_subscription', {action: 'list'}))?.subscriptions,
        manifestPath,
        tuple                : {identity, instanceAddress: address.instanceAddress, instanceType: address.addressType},
        adapterConfigById    : primarySession && subscriptionId ? {[subscriptionId]: {primarySession}} : undefined,
        desiredSubscriptionId: subscriptionId,
        desiredAdapter       : dispatch.adapter,
        logger
    });
    let result, subscriptionId = null, subscriptionRequested = false;

    // Subscribe may have completed remotely while Stop arrived. Reconcile the exact route before
    // releasing the seat home; the publisher removes absent caller-owned IDs and preserves peers.
    const withdrawCanceled = async () => {
        if (subscriptionId) {
            await client.callTool('manage_wake_subscription', {action: 'unsubscribe', subscriptionId});
            await publish()
        }
        return unarmed('start canceled by Stop')
    };

    try {
        const proof = await client.init({expectedIdentity: identity});

        if (startSignal?.aborted) return unarmed('start canceled by Stop');

        if (!proof?.ok) return unarmed(`the seat credential did not prove ${identity}: ${proof?.reason ?? 'no reason given'}`);

        subscriptionRequested = true;
        ({subscriptionId} = await client.callTool('manage_wake_subscription', {
            action               : 'subscribe',
            trigger              : routeSpec.trigger,
            filters              : {},
            harnessTarget        : 'a2a-webhook',
            harnessTargetMetadata: primarySession ? {...dispatch, url} : {...dispatch, url, ...address}
        }) ?? {});

        if (!subscriptionId) return unarmed('the plane accepted the subscription without naming it');
        if (startSignal?.aborted) return await withdrawCanceled();

        const published = await publish();

        if (startSignal?.aborted) return await withdrawCanceled();

        if (!published.armed) return unarmed(published.reason);

        // `armed` speaks for every route the seat owns; `ready` is a claim about this one.
        const nativeWake = Boolean(primarySession && routeClass === 'wake');
        result = published.subscriptionIds?.includes(subscriptionId)
            ? {state: 'ready', reason: nativeWake ? 'route published; recipient not yet witnessed' : null, ...route, subscriptionId,
                ...(nativeWake ? {recipientState: 'unknown'} : {})}
            : unarmed(`the publish carried no route for ${subscriptionId}`)
    } catch (error) {
        return {
            ...unarmed(`${routeClass} arming failed: ${error?.message ?? error}`),
            ...(startSignal?.aborted && subscriptionRequested ? {cleanupUnresolved: true, subscriptionId} : {})
        }
    } finally {
        await Promise.resolve(client.close?.()).catch(() => {})
    }

    // Stop can arrive while session teardown is pending; the closed client cannot prove withdrawal.
    if (startSignal?.aborted && result.state === 'ready') {
        return {...result, state: 'unarmed', reason: 'start canceled by Stop', cleanupUnresolved: true}
    }
    return result
}

export default armFleetSeatWake;
