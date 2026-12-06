import {createSeatArmingReader}                    from './seatArmingReader.mjs';
import {PRESENCE_STATES, presenceIdentityForAgent} from './fleetPresenceStateAdapter.mjs';
import {redactCredentials}                         from './redactCredentials.mjs'

/**
 * @module ai/services/fleet/fleetWakeRoutesSource
 * @summary The DECOMPOSED per-seat wake-route read: one row per registered agent carrying each
 * axis of the wake path separately — subscription intent, seat-side route arming, delivery-lane
 * liveness, the last terminal delivery failure, and presence freshness — plus a capability
 * envelope declaring how much of that truth was reachable.
 *
 * The sibling wake view (`fleetWakeStateAdapter.readFleetWakeStateSnapshot`) FUSES its axes into
 * one taxonomy word per agent, which is right for a roster telltale and wrong for diagnosis: a
 * fused verdict cannot say WHICH leg broke, and a crash-loop that hides behind a healthy-looking
 * fused answer is precisely the incident class this surface exists to end. This source never
 * fuses: every axis answers as itself, with its own reason when it cannot answer.
 *
 * Fail-honest discipline, verbatim from the adapter it complements: every unreachable source
 * degrades to its own `unknown` with the reason preserved; an axis nobody can observe yet is a
 * typed `unobserved`, never a fabricated healthy default; and a throwing collaborator can never
 * take a sibling axis down with it. The source resolves no configuration — every read path is
 * injected at the composing entrypoint, and construction refuses to exist without the collaborators
 * it cannot honestly substitute.
 */

export const WAKE_ROUTES_SOURCE_LABEL = 'fleet:wakeRoutes'

/**
 * @summary The decisions a rotation record carries: the receipt's `sessionRotation.state`, written by
 * `ai/daemons/orchestrator/scheduling/sessionRotation.mjs`.
 * @type {String[]}
 */
export const ROTATION_STATES = Object.freeze(['requested', 'completed', 'refused', 'incomplete'])

const
    DELIVERY_STATES  = Object.freeze(['alive', 'down', 'unknown']),
    // PRESENCE_STATES imports from the adapter sibling — the vocabulary's one exporting home.
    ARMED_UNOBSERVED = Object.freeze({
        state : 'unobserved',
        // The absent-reader branch, not a structural gap: a deployment with no local wake lane
        // (cloud profiles disable local-only wake delivery) injects no arming read, and the axis
        // says so instead of fabricating an armed or unarmed verdict nothing observed.
        reason: 'arming read path unavailable'
    })

/**
 * @summary Builds the wake-routes read source over injected collaborators.
 * @param {Object} options
 * @param {Function} options.listAgents `() => Object[]` registry roster rows (each needs an `id`).
 * @param {Function} options.resolveViewerIdentity `() => String|null` — the authenticated viewer.
 * @param {Function|null} [options.listActiveSubscriptionObservations] `() =>
 *     Iterable<{identity: String, lastPollAt: String|null, pullRoute: {lastPollAt}|null}>` (sync or
 *     async) yielding one redacted observation per wake identity holding an ACTIVE subscription —
 *     membership, the most recent authenticated-poll stamp (null until one lands: absence-of-signal,
 *     never a verdict), and the identity's message pull route with that route's own stamp.
 *     Absent ⇒ the subscription axis is honestly unreadable for every seat.
 * @param {Function|null} [options.resolveDeliveryLiveness] `() => {alive: Boolean|'unknown',
 *     reason}` (sync or async) — the delivery-lane authority. Absent ⇒ axis unknown with reason.
 * @param {Function|null} [options.resolveTerminalDeliveryFailures] `() => {state:
 *     'observed'|'unknown', reason, byIdentity: Map}` (sync or async). Absent ⇒ axis unknown.
 * @param {Function|null} [options.resolveSeatArming] `() => {state: 'observed'|'unknown', reason,
 *     byIdentity: Map}` (sync or async) — an explicit seat-arming authority. Wins over
 *     `wakeReceiverManifestPath`; with neither, the arming axis is a typed `unobserved` — the
 *     no-local-wake-lane branch, not an error.
 * @param {String|null} [options.wakeReceiverManifestPath] Absolute path of the published 0600
 *     wake-receiver route manifest. Without an explicit resolver, a declared path composes the
 *     arming authority HERE, over the receiver's own loader (see `seatArmingReader`) — the one
 *     composition site production and the spec share, so the wired envelope is witnessable
 *     without resolver injection. The path VALUE stays injected (deployment-declared through the
 *     `fleet.wakeReceiverManifestPath` leaf); this source still resolves no configuration.
 * @param {Function|null} [options.readPresence] `() => Object` (sync or async) resolving the
 *     roster-presence report (`who_is_online` payload shape: `{agents: [{identity, state,
 *     reason, signals}]}`). Absent ⇒ the presence axis is a typed `unobserved`.
 * @param {Function|null} [options.readFleetArming] `(agentId) => {state, reason}|null` — the wake
 *     route the Fleet recorded when it started the seat. It only explains a seat the manifest does
 *     not carry; the manifest and the seat's own pull route stay the authorities for armed.
 * @param {Function} [options.wakeIdentityFor] `(agent) => String` roster row → wake identity.
 *     Default: the exported presence canonicalizer — ONE registry→plane identity boundary for
 *     both live presence consumers, accepting the registry's full production spelling domain
 *     (`defineAgent` persists `githubUsername` unchanged, so `@`-prefixed rows are accepted
 *     spellings; blind prefixing would fabricate `seat absent` for them on every axis).
 * @param {Function} [options.now] Clock override for tests.
 * @returns {{readRotationRoutes: Function, readWakeRoutes: Function}}
 */
export function createFleetWakeRoutesSource({
    listAgents,
    resolveViewerIdentity,
    listActiveSubscriptionObservations = null,
    resolveDeliveryLiveness = null,
    resolveTerminalDeliveryFailures = null,
    resolveSeatArming = null,
    wakeReceiverManifestPath = null,
    readPresence = null,
    readFleetArming = null,
    wakeIdentityFor = presenceIdentityForAgent,
    now = () => new Date()
} = {}) {
    if (typeof listAgents !== 'function') {
        throw new TypeError('createFleetWakeRoutesSource requires a listAgents collaborator')
    }
    if (typeof resolveViewerIdentity !== 'function') {
        throw new TypeError('createFleetWakeRoutesSource requires a resolveViewerIdentity collaborator')
    }

    resolveSeatArming = resolveSeatArming ?? (wakeReceiverManifestPath
        ? createSeatArmingReader({manifestPath: wakeReceiverManifestPath})
        : null);

    /**
     * @summary Reads the registered roster while containing throws so both full and rotation-only
     * snapshots share one unreadable-roster fallback.
     * @returns {Promise<Object[]|Error|*>}
     * @private
     */
    async function readAgents() {
        try {
            return await listAgents()
        } catch (error) {
            return error
        }
    }

    /**
     * @summary Builds the source-level degraded response when the registry roster cannot be read.
     * @param {*} agents
     * @param {String|null} viewer
     * @returns {Object}
     * @private
     */
    function unreadableRosterResponse(agents, viewer) {
        // No roster means no rows CAN exist — a throw AND a non-array answer are both a
        // source-level degrade, never an empty fleet: "we cannot see the registry" must stay
        // distinguishable from "the registry is empty".
        return {
            capability: {
                source    : WAKE_ROUTES_SOURCE_LABEL,
                state     : 'degraded',
                confidence: 'none',
                capturedAt: toIsoString(now()),
                reason    : (agents instanceof Error ? redactReason(agents) : 'fleet roster answer unreadable') || 'fleet roster unreadable'
            },
            viewer,
            count: 0,
            seats: []
        }
    }

    /**
     * @summary Reads one decomposed wake-route snapshot across the registered roster, launching
     * all five independent axes and the roster read concurrently so slow plane axes (`who_is_online`)
     * do not wait serially behind subscription observations.
     * @returns {Promise<Object>} `{capability, viewer, count, seats}` — see the module note.
     */
    async function readWakeRoutes() {
        const
            viewer                                                       = safeViewer(resolveViewerIdentity),
            [subscription, arming, delivery, failures, presence, agents] = await Promise.all([
                readSubscriptionAxis(listActiveSubscriptionObservations),
                readArmingAxis(resolveSeatArming),
                readDeliveryAxis(resolveDeliveryLiveness),
                readFailuresAxis(resolveTerminalDeliveryFailures),
                readPresenceAxis(readPresence),
                readAgents()
            ]);

        if (!Array.isArray(agents)) {
            return unreadableRosterResponse(agents, viewer)
        }

        const seats = []

        for (const agent of agents) {
            if (!agent?.id) continue

            const
                identity   = wakeIdentityFor(agent),
                subscribed = subscription.rowFor(identity)

            seats.push({
                agentId      : agent.id,
                agentIdentity: identity,
                subscription : subscribed,
                armed        : explainUnarmed(withPullArming(arming.rowFor(identity), subscription.pullRouteFor(identity)), readFleetArming, agent.id),
                delivery     : {state: delivery.state, reason: delivery.reason},
                lastFailure  : failures.rowFor(identity),
                presence     : presence.rowFor(identity),
                rotation     : subscription.rotationFor(identity)
            })
        }

        // Axis availability decides the envelope over EVERY declared axis, because a decomposed
        // diagnostic envelope must certify the conjunction of all its constituents: `wired/observed`
        // while any declared axis cannot answer would be the fused over-certification this surface
        // exists to end. The arming axis was the structurally silent one — a hardcoded `false` here
        // until the receiver-manifest read existed — so `wired` is REACHABLE only since that read
        // landed, and only when every axis genuinely answers. Some axes answering = degraded/partial;
        // none = degraded/none.
        const
            axisOk   = [subscription.ok, arming.ok, delivery.ok, failures.ok, presence.ok],
            fullyOk  = axisOk.every(Boolean),
            anyTruth = axisOk.some(Boolean)

        return {
            capability: {
                source    : WAKE_ROUTES_SOURCE_LABEL,
                state     : fullyOk ? 'wired' : 'degraded',
                confidence: fullyOk ? 'observed' : (anyTruth ? 'partial' : 'none'),
                capturedAt: toIsoString(now()),
                reason    : fullyOk ? null : [
                    subscription.ok ? null : `subscription axis: ${subscription.reason}`,
                    arming.ok       ? null : `arming axis: ${arming.reason}`,
                    delivery.ok     ? null : `delivery axis: ${delivery.reason}`,
                    failures.ok     ? null : `failure axis: ${failures.reason}`,
                    presence.ok     ? null : `presence axis: ${presence.reason}`
                ].filter(Boolean).join('; ') || null
            },
            viewer,
            count: seats.length,
            seats
        }
    }

    /**
     * @summary Reads only the subscription axis and roster concurrently to project per-seat
     * rotation records for `fleetActivity`'s rotation slot through the same single projection seam
     * as {@link #readWakeRoutes}, avoiding unrelated presence (`who_is_online`), arming, delivery,
     * and failure reads on every activity snapshot.
     * @returns {Promise<Object>} `{capability, viewer, count, seats}` where each seat carries `{agentId, agentIdentity, rotation}`.
     */
    async function readRotationRoutes() {
        const
            viewer                 = safeViewer(resolveViewerIdentity),
            [subscription, agents] = await Promise.all([
                readSubscriptionAxis(listActiveSubscriptionObservations),
                readAgents()
            ]);

        if (!Array.isArray(agents)) {
            return unreadableRosterResponse(agents, viewer)
        }

        const seats = [];

        for (const agent of agents) {
            if (!agent?.id) continue

            const identity = wakeIdentityFor(agent);

            seats.push({
                agentId      : agent.id,
                agentIdentity: identity,
                rotation     : subscription.rotationFor(identity)
            })
        }

        return {
            capability: {
                source    : WAKE_ROUTES_SOURCE_LABEL,
                state     : subscription.ok ? 'wired' : 'degraded',
                confidence: subscription.ok ? 'observed' : 'none',
                capturedAt: toIsoString(now()),
                reason    : subscription.ok ? null : `subscription axis: ${subscription.reason}`
            },
            viewer,
            count: seats.length,
            seats
        }
    }

    return {readRotationRoutes, readWakeRoutes}
}

/**
 * @summary Resolves the subscription axis once per snapshot: a bulk observation scan becomes a
 * per-seat membership + poll-recency answer. Active rows carry `lastPollAt` — the route-health
 * derivation input for poll-only routes ("healthy, polls elsewhere" vs "nobody ever polls") —
 * with null staying null: absence of polls renders absence-of-signal, never a verdict. A missing
 * reader or a failed scan degrades EVERY seat's axis with the same reason — never a fabricated
 * `none`. The seat's pull route feeds the arming axis through `pullRouteFor`, never this row: an
 * unreadable axis observes none. The same scan carries the seat's rotation ({@link rotationRow}).
 * @param {Function|null} listActiveSubscriptionObservations
 * @returns {Promise<{ok: Boolean, reason: String|null, rowFor: Function, pullRouteFor: Function, rotationFor: Function}>}
 * @private
 */
async function readSubscriptionAxis(listActiveSubscriptionObservations) {
    const unreadable = reason => ({
        ok          : false,
        reason,
        rowFor      : () => ({state: 'unknown', reason}),
        pullRouteFor: () => null,
        rotationFor : () => ({state: 'unknown', reason})
    })

    if (typeof listActiveSubscriptionObservations !== 'function') {
        return unreadable('subscription read path unavailable')
    }

    try {
        const observations = new Map();

        for (const observation of await listActiveSubscriptionObservations()) {
            // A malformed entry (a bare identity string from a pre-observation supplier included)
            // fails the WHOLE axis: skipping it would render that seat `none` — a fabricated
            // no-subscription verdict — where honest degradation is `unknown` with a reason.
            if (typeof observation?.identity !== 'string' || observation.identity === '') {
                throw new Error('subscription observations unreadable')
            }

            observations.set(observation.identity, {
                lastPollAt: stampOf(observation.lastPollAt),
                pullRoute : observation.pullRoute !== null && typeof observation.pullRoute === 'object'
                    ? {lastPollAt: stampOf(observation.pullRoute.lastPollAt)}
                    : null,
                rotation  : observation.rotation
            })
        }

        return {
            ok          : true,
            reason      : null,
            pullRouteFor: identity => observations.get(identity)?.pullRoute ?? null,
            rotationFor : identity => rotationRow(observations.get(identity)?.rotation),
            rowFor      : identity => observations.has(identity)
                ? {state: 'active', reason: null, lastPollAt: observations.get(identity).lastPollAt}
                : {state: 'none', reason: null}
        }
    } catch (error) {
        return unreadable(redactReason(error) || 'subscription scan failed')
    }
}

/**
 * @summary Resolves the receiver half of the seat-arming axis: a seat is ARMED here iff the published
 * wake-receiver manifest carries a loader-valid route for its identity (the `seatArmingReader`
 * authority). A seat's own pull route arms it beside this ({@link withPullArming}).
 *
 * Absent resolver ⇒ every seat answers the typed `unobserved` — the no-local-wake-lane branch, the
 * same shape the axis carried while it was structurally silent, now scoped to deployments where
 * nobody CAN read arming rather than to everyone. A throwing or out-of-contract resolver degrades
 * to `unknown` with the reason; a seat absent from a healthy answer is genuinely UNARMED (`none`)
 * — a first-class healthy answer, distinct from unreadable, mirroring the failures axis'
 * observed-with-no-receipt.
 *
 * The `route` detail on an armed row is the resolver's allowlisted projection (route count,
 * adapter, app, address type) — the manifest's signing keys never reach this envelope, and the
 * resolver's own spec asserts that omission.
 * @param {Function|null} resolveSeatArming
 * @returns {Promise<{ok: Boolean, reason: String|null, rowFor: Function}>}
 * @private
 */
async function readArmingAxis(resolveSeatArming) {
    if (typeof resolveSeatArming !== 'function') {
        return {ok: false, reason: ARMED_UNOBSERVED.reason, rowFor: () => ({...ARMED_UNOBSERVED})}
    }

    let answer

    try {
        answer = await resolveSeatArming()
    } catch (error) {
        const reason = redactReason(error) || 'seat arming read failed'

        return {ok: false, reason, rowFor: () => ({state: 'unknown', reason})}
    }

    if ((answer?.state !== 'observed' && answer?.state !== 'unknown') || !(answer?.byIdentity instanceof Map)) {
        const reason = 'seat arming resolver returned an out-of-contract value'

        return {ok: false, reason, rowFor: () => ({state: 'unknown', reason})}
    }

    if (answer.state === 'unknown') {
        const reason = redactReason(answer.reason) || 'seat arming resolver answered unknown'

        return {ok: false, reason, rowFor: () => ({state: 'unknown', reason})}
    }

    return {
        ok    : true,
        reason: null,
        rowFor: identity => {
            const row = answer.byIdentity.get(identity)

            if (!row) return {state: 'none', reason: null}

            return {
                state : 'armed',
                reason: null,
                route : {
                    routeCount : Number.isFinite(row.routeCount) ? row.routeCount : 1,
                    adapter    : typeof row.adapter     === 'string' ? row.adapter     : null,
                    appName    : typeof row.appName     === 'string' ? row.appName     : null,
                    addressType: typeof row.addressType === 'string' ? row.addressType : null
                }
            }
        }
    }
}

/**
 * @summary A seat that pulls is armed by its own pull route: an active `SENT_TO_ME` subscription on
 * the pull transport, which no receiver carries because its seat polls it. The route's own
 * `lastPollAt` rides along, null until its first poll; a stamp on any other subscription is no
 * evidence of one. The route is observed whatever the manifest read answered, but a receiver route
 * the manifest carries keeps its own detail: a poll proves nothing about whether the seat retired it.
 * @param {Object} row The arming axis row for the seat.
 * @param {Object|null} pullRoute The seat's pull route, `{lastPollAt}`, or null.
 * @returns {Object}
 * @private
 */
function withPullArming(row, pullRoute) {
    if (!pullRoute || row.state === 'armed') return row;

    return {state: 'armed', reason: null, route: {adapter: 'pull', lastPollAt: pullRoute.lastPollAt}}
}

/**
 * @summary A seat the manifest does not carry says why, when the Fleet's own arming of it reported
 * `unarmed`. Any other row passes through untouched: the manifest decides armed, and an unobserved or
 * unknown axis keeps its own reason.
 * @param {Object} row The arming axis row for the seat.
 * @param {Function|null} readFleetArming
 * @param {String} agentId
 * @returns {Object}
 * @private
 */
function explainUnarmed(row, readFleetArming, agentId) {
    if (row.state !== 'none' || typeof readFleetArming !== 'function') return row;

    let route;

    try {
        route = readFleetArming(agentId)
    } catch {
        return row
    }

    return route?.state === 'unarmed' && route.reason ? {...row, reason: redactReason(route.reason)} : row
}

/**
 * @summary Resolves the delivery-lane axis under the injected-resolver contract: `alive` must be
 * `true`/`false`/`'unknown'`; a throw or an out-of-contract answer degrades to `unknown` with the
 * reason preserved — an injected authority can never fabricate a state.
 * @param {Function|null} resolveDeliveryLiveness
 * @returns {Promise<{ok: Boolean, state: String, reason: String|null}>}
 * @private
 */
async function readDeliveryAxis(resolveDeliveryLiveness) {
    if (typeof resolveDeliveryLiveness !== 'function') {
        return {ok: false, state: 'unknown', reason: 'delivery liveness read path unavailable'}
    }

    let answer

    try {
        answer = await resolveDeliveryLiveness()
    } catch (error) {
        return {ok: false, state: 'unknown', reason: redactReason(error) || 'delivery liveness read failed'}
    }

    const alive = answer?.alive

    if (alive === true)  return {ok: true, state: 'alive', reason: null}
    if (alive === false) return {ok: true, state: 'down', reason: redactReason(answer.reason)}

    return {
        ok    : false,
        state : 'unknown',
        reason: redactReason(answer?.reason) || (alive === 'unknown'
            ? 'delivery liveness resolver answered unknown'
            : 'delivery liveness resolver returned an out-of-contract value')
    }
}

/**
 * @summary Resolves the terminal-failure axis: `state` must be `'observed'`/`'unknown'` with a
 * `byIdentity` Map — anything else degrades to `unknown` for every seat. Observed-with-no-receipt
 * is a first-class healthy answer, distinct from unreadable.
 * @param {Function|null} resolveTerminalDeliveryFailures
 * @returns {Promise<{ok: Boolean, reason: String|null, rowFor: Function}>}
 * @private
 */
async function readFailuresAxis(resolveTerminalDeliveryFailures) {
    const degraded = reason => ({
        ok    : false,
        reason,
        rowFor: () => ({state: 'unknown', reason, receipt: null})
    })

    if (typeof resolveTerminalDeliveryFailures !== 'function') {
        return degraded('terminal delivery read path unavailable')
    }

    let answer

    try {
        answer = await resolveTerminalDeliveryFailures()
    } catch (error) {
        return degraded(redactReason(error) || 'terminal delivery read failed')
    }

    if ((answer?.state !== 'observed' && answer?.state !== 'unknown') || !(answer?.byIdentity instanceof Map)) {
        return degraded('terminal delivery resolver returned an out-of-contract value')
    }

    if (answer.state === 'unknown') {
        return degraded(redactReason(answer.reason) || 'terminal delivery resolver answered unknown')
    }

    return {
        ok    : true,
        reason: null,
        rowFor: identity => {
            const receipt = answer.byIdentity.get(identity)?.[0] || null

            return {
                state  : 'observed',
                reason : receipt ? `terminal wake delivery failure: ${receipt.errorClass}` : null,
                receipt: receipt ? {errorClass: receipt.errorClass, failedAt: receipt.failedAt} : null
            }
        }
    }
}

/**
 * @summary Resolves the presence axis from the roster-presence report. Absent reader ⇒ typed
 * `unobserved` (nobody asked — never rendered as absence); malformed or throwing reader ⇒
 * `unknown` with the reason; a seat missing from a healthy report answers `unknown` for itself
 * without degrading its siblings.
 * @param {Function|null} readPresence
 * @returns {Promise<{ok: Boolean, reason: String|null, rowFor: Function}>}
 * @private
 */
async function readPresenceAxis(readPresence) {
    if (typeof readPresence !== 'function') {
        const reason = 'presence read path unavailable'

        return {ok: false, reason, rowFor: () => ({state: 'unobserved', lastSeenAt: null, reason})}
    }

    let payload

    try {
        payload = await readPresence()
    } catch (error) {
        const reason = redactReason(error) || 'presence read failed'

        return {ok: false, reason, rowFor: () => ({state: 'unknown', lastSeenAt: null, reason})}
    }

    if (!Array.isArray(payload?.agents)) {
        const reason = 'presence answer unreadable'

        return {ok: false, reason, rowFor: () => ({state: 'unknown', lastSeenAt: null, reason})}
    }

    const byIdentity = new Map()

    for (const row of payload.agents) {
        if (typeof row?.identity !== 'string' || !PRESENCE_STATES.includes(row.state)) continue

        byIdentity.set(row.identity, {
            state     : row.state,
            lastSeenAt: row.signals?.activityRecency?.lastActivityAt ?? null,
            reason    : typeof row.reason === 'string' ? redactReason(row.reason) : null
        })
    }

    return {
        ok    : true,
        reason: null,
        rowFor: identity => byIdentity.get(identity) ??
            {state: 'unknown', lastSeenAt: null, reason: 'seat absent from the presence report'}
    }
}

function safeViewer(resolveViewerIdentity) {
    try {
        const viewer = resolveViewerIdentity()

        return typeof viewer === 'string' && viewer.length > 0 ? viewer : null
    } catch {
        return null
    }
}

/**
 * @summary A seat's rotation axis: the decision the plane recorded on the seat's newest sunset receipt,
 * as the subscription observation carries it. `completed` names the old and the new
 * Memory Core session, which is the retired mark the cockpit renders; `incomplete` with
 * `no-fresh-session` reports an old session that never handed over, and nothing is stopped. A plane
 * that reports no rotations, or a seat it holds no row for, reads `unobserved`; a seat without a
 * receipt record reads `none`; a record outside the contract reads `unknown`.
 * @param {Object|null|undefined} rotation The observation's `rotation`.
 * @returns {Object}
 * @private
 */
function rotationRow(rotation) {
    if (rotation === undefined) return {state: 'unobserved', reason: null};
    if (rotation === null)      return {state: 'none', reason: null};

    if (!ROTATION_STATES.includes(rotation.state)) return {state: 'unknown', reason: 'rotation record unreadable'};

    return {
        state         : rotation.state,
        reason        : stampOf(rotation.reason),
        receiptId     : stampOf(rotation.receiptId),
        decidedAt     : stampOf(rotation.decidedAt),
        oldSessionId  : stampOf(rotation.oldSessionId),
        newSessionId  : stampOf(rotation.newSessionId),
        nextEligibleAt: stampOf(rotation.nextEligibleAt)
    }
}

function stampOf(value) {
    return typeof value === 'string' && value !== '' ? value : null
}

function redactReason(value) {
    if (value == null) return null

    const text = String(value?.message || value || '').replace(/\s+/g, ' ').trim().slice(0, 240)

    return text ? redactCredentials(text) : null
}

function toIsoString(value) {
    const date = value instanceof Date ? value : new Date(value)

    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

export default createFleetWakeRoutesSource;
