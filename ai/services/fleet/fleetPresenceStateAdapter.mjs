/**
 * @module ai/services/fleet/fleetPresenceStateAdapter
 * @summary Maps the plane's roster-presence report onto the Fleet roster DTO — the presence axis
 * of the truth-preserving presence contract, the THIRD independent signal beside the
 * wake and throttle telltales: presence-fresh ≠ wake-route-healthy ≠ identity-bound, and no axis
 * ever infers another.
 *
 * The truth source is the `who_is_online` report (the shipped band embryo: `online | idle | dark |
 * benched | neverConnected`, plus per-row activity recency), read over the identity-proven plane
 * client in plane mode and from the in-process Memory Core in host mode, and injected through the
 * SAME bulk `readPresence` seam the decomposed wake-routes source consumes — one producer contract,
 * two consumers, never a second authority. An absent reader leaves every row honestly `unknown`
 * under a `degraded/none` capability. That is the tier-degradation rendering contract at the
 * producer boundary: *a liveness tier a deployment cannot emit produces ABSENCE OF SIGNAL, never a
 * verdict* — "we cannot see presence" stays mechanically distinguishable from "the fleet is dark".
 *
 * Participation is a separate observation from the same rows: a row whose band this vocabulary
 * skips still says what the seat's identity node records, and a row that names no status is an
 * unanswered read for that seat, never a seat without a node.
 *
 * Row-local honesty mirrors the wake-routes presence axis exactly: a seat missing from a HEALTHY
 * report answers `unknown` for itself (with its own reason) without degrading its siblings or the
 * capability — the producer answered in-contract; absence of one seat is that row's truth. Only a
 * missing, throwing, or out-of-contract PRODUCER degrades the capability envelope.
 *
 * Beacon-horizon derivation: the plane's verbose rows vouch the beacon horizons per seat
 * (`signals.turnPresence.freshUntil` / `.expiresAt`, verbatim from the TurnPresenceService
 * observation), and the `active-turn` grade DERIVES from those
 * vouched horizons evaluated at THIS snapshot's own `capturedAt` bound — never from the
 * producer-computed `fresh` boolean when horizons are present. The boolean was stamped at the
 * producer's clock; the envelope declares `capturedAt` as the observation-time bound for every
 * row, so the grade and the bound must share one clock value or the render lies by skew. Rows
 * whose producers vouch NO horizons (older projection, degraded tier) fall back to the vouched
 * boolean — absence of the horizon tier produces absence of refinement, never a verdict. No
 * second clock authority: this module evaluates vouched instants against a vouched bound; it
 * never re-computes liveness with windows of its own.
 */

import {redactCredentials} from './redactCredentials.mjs'

/**
 * The closed presence band vocabulary — the plane's shipped `who_is_online` embryo. This adapter
 * is the vocabulary's ONE exporting home; the decomposed wake-routes source imports it for its own
 * presence axis so the two consumers can never drift.
 * @type {String[]}
 */
export const PRESENCE_STATES = Object.freeze(['online', 'idle', 'dark', 'benched', 'neverConnected'])

/**
 * The GRADED render vocabulary this adapter emits — the banded recency contract derived from the
 * plane's verdicts plus the vouched beacon horizons: `active-turn` (a fresh turn-presence beacon —
 * mid-turn RIGHT NOW, regardless of add_memory staleness: the 70-minute-turn flap falsifier) ·
 * `fresh` (the plane says online: recent durable activity, no fresh beacon) · `recent` (the
 * plane's idle window) · `dark` (rostered, not recently seen), with the membership facts
 * (`benched` / `neverConnected`) passing through untouched — they are participation truth, not
 * recency grades. The grade DERIVES; it never re-computes liveness (no second clock authority).
 * @type {String[]}
 */
export const PRESENCE_BANDS = Object.freeze(['active-turn', 'fresh', 'recent', 'dark', 'benched', 'neverConnected'])

/**
 * @summary Grade one plane presence verdict + its vouched beacon signal onto the banded render
 * vocabulary. Pure and total: an out-of-vocabulary input state passes through unchanged (the
 * caller's own closed-set admission already refused it — this function never fabricates a grade).
 * @param {Object} options
 * @param {String} options.state The plane's own verdict (`online` · `idle` · `dark` · `benched` · `neverConnected`).
 * @param {Boolean} [options.beaconFresh=false] Whether the row's vouched turn-presence beacon is fresh.
 * @returns {String}
 */
export function gradePresenceBand({state, beaconFresh = false} = {}) {
    // membership facts are never recency-graded — a fresh beacon cannot rescue a benched seat
    // here any more than it may in the plane's own hard gate
    if (state === 'benched' || state === 'neverConnected') {
        return state
    }

    if (beaconFresh) {
        return 'active-turn'
    }

    return state === 'online' ? 'fresh' : state === 'idle' ? 'recent' : state
}

/**
 * @summary Derive one row's beacon freshness from its vouched horizons, evaluated at the
 * snapshot's observation bound. Pure and total — the ONE place beacon freshness is decided.
 *
 * Precedence: an expired observation (`expiresAt` at/behind the bound) vouches nothing,
 * whatever its `fresh` boolean claims; a present `freshUntil` governs against the bound (the
 * producer's boolean was stamped at the PRODUCER's clock — trusting it across the skew is how a
 * finished turn keeps rendering `active-turn`); horizons absent or unparseable fall back to the
 * vouched boolean (tier degradation: no horizon tier ⇒ no refinement, never a verdict); no
 * usable bound falls back the same way.
 * @param {Object} options
 * @param {Object|null} [options.turnPresence] The row's vouched beacon observation
 *     (`{fresh, freshUntil, expiresAt, …}`) — `null` when the seat emitted none.
 * @param {Number|null} [options.boundAt] The snapshot's observation bound as epoch ms.
 * @returns {Boolean}
 */
export function beaconFreshAtBound({turnPresence, boundAt = null} = {}) {
    if (!turnPresence || typeof turnPresence !== 'object') {
        return false
    }

    const booleanFallback = turnPresence.fresh === true

    if (!Number.isFinite(boundAt)) {
        return booleanFallback
    }

    const expiresAt = toTime(turnPresence.expiresAt)

    // the expired-observation veto precedes EVERY other signal — including the boolean
    // fallback for degraded horizon tiers: a row whose freshUntil is absent or malformed
    // must still lose a validly expired observation, or the fallback re-opens the exact
    // producer-clock trust this helper exists to close
    if (expiresAt !== null && expiresAt <= boundAt) {
        return false
    }

    const freshUntil = toTime(turnPresence.freshUntil)

    if (freshUntil === null) {
        return booleanFallback
    }

    return freshUntil > boundAt
}

/**
 * The closed set of beacon facets a presence observation carries — the fact the band grading
 * folds in and would otherwise drop: `fresh` / `stale` are the vouched horizons at the snapshot
 * bound (the same evaluation the grade uses), `absent` is a row carrying no `turnPresence` at all
 * (a seat whose hooks never beaconed — invisible on every band while `add_memory` keeps it
 * green), `unobserved` is no observation for the seat: the presence read did not answer, or the
 * answered report carries no row for it. Never inferred from the band.
 * @type {String[]}
 */
export const PRESENCE_BEACON_FACETS = Object.freeze(['fresh', 'stale', 'absent', 'unobserved'])

/**
 * @summary The row-level beacon facet at the snapshot bound — pure and total, the grade's own
 * freshness decision seen from the other side: `fresh` exactly when {@link beaconFreshAtBound}
 * says so, `stale` when an observation exists but does not vouch at the bound (expired, past its
 * `freshUntil`, or a degraded tier whose boolean says not fresh), `absent` when the row carries
 * no observation.
 * @param {Object} options
 * @param {Object|null} [options.turnPresence] The row's vouched beacon observation, or `null`.
 * @param {Number|null} [options.boundAt] The snapshot's observation bound as epoch ms.
 * @returns {'fresh'|'stale'|'absent'}
 */
export function beaconFacetAtBound({turnPresence, boundAt = null} = {}) {
    if (!turnPresence || typeof turnPresence !== 'object') {
        return 'absent'
    }

    return beaconFreshAtBound({turnPresence, boundAt}) ? 'fresh' : 'stale'
}

export const PRESENCE_SOURCE_LABEL = 'fleet:presenceState'

/**
 * The closed set of typed capability reason codes this adapter will pass through — the render
 * contract's side of the binding-signal chain. The producing client stamps `planeBlockerCode`
 * at the refusal sites that KNOW (identity-oracle refusals); this adapter passes a RECOGNIZED
 * stamp through verbatim and drops everything else — never message-matching, never inventing a
 * code, the same closed-set admission every other tier gets.
 * @type {String[]}
 */
export const PRESENCE_CAPABILITY_REASON_CODES = Object.freeze(['viewer-binding-unavailable'])

/**
 * @summary A presence row's participation, as its identity node records it: the status the plane gates on, and
 * the operator's reason and date when the row carries them.
 * @param {Object} row One `who_is_online` agent row
 * @returns {{status: String|null, reason: String|null, since: String|null}}
 */
export function participationOf(row) {
    const signals = row?.signals ?? {},
          status  = signals.participationStatus ?? row?.participationStatus;

    return {
        status: typeof status === 'string' && status ? status : null,
        reason: typeof signals.statusReason === 'string' ? redactReason(signals.statusReason) : null,
        since : typeof signals.participationSince === 'string' ? signals.participationSince : null
    }
}

/**
 * @summary A presence row's display facts (`{family, displayName}`) as the plane reports them.
 * Ignores raw `@identity` fallbacks in `row.name` so an un-named node does not overwrite the
 * registry login with its handle.
 * @param {Object} row One `who_is_online` agent row.
 * @returns {{family: String|null, displayName: String|null}}
 */
export function identityDisplayOf(row) {
    const family   = typeof row?.family === 'string' ? row.family.trim() : '',
          name     = typeof row?.name === 'string' ? row.name.trim() : '',
          identity = typeof row?.identity === 'string' ? row.identity.trim() : ''

    return {
        family     : family || null,
        displayName: name && name !== identity ? name : null
    }
}

/**
 * @summary Reads the fleet-wide presence snapshot: one band row per registered agent plus a
 * capability envelope declaring whether the presence producer answered.
 *
 * Capability semantics: `wired/observed` when the bulk reader answered in-contract (individual
 * seats absent from the report stay row-local `unknown` — the producer still answered);
 * `degraded/none` when no reader exists for this mode or the reader threw / answered out of
 * contract. There is no `partial` tier here by design: the producer is ONE bulk report, so it
 * either vouched the snapshot or it did not — per-seat gaps are row truth, not producer health.
 *
 * **Freshness bound (the reader contract):** the reader runs synchronously *within* this snapshot,
 * so the envelope's `capturedAt` IS the observation-time bound for every row. `lastSeenAt` carries
 * the producer's per-seat activity recency verbatim; staleness beyond the snapshot bound is the
 * producer's residual to declare, never this adapter's to hide.
 * @param {Object} options={}
 * @param {Object[]} [options.agents] Registry roster rows; each needs an `id`.
 * @param {Function|null} [options.readPresence] `() => Promise<Object>` resolving the
 *     roster-presence report (`who_is_online` payload shape: `{agents: [{identity, state, reason,
 *     signals, validationState?, since?}]}` — the same seam `wireFleetWakeRoutesSource` consumes).
 *     Auth-validation provenance passes through; this adapter never re-derives it. Absent ⇒ every row is
 *     honestly `unknown` under a degraded capability.
 * @param {Function} [options.presenceIdentityFor] `(agent) => String` roster row → presence report
 *     identity. The default canonicalizes into the report's `@<login>` shape while accepting the
 *     registry's FULL production input domain: `defineAgent` stores `githubUsername` unchanged and
 *     requires only truthiness, so a persisted `@neo-gpt` and a bare `neo-gpt` are BOTH accepted
 *     spellings of one seat — leading `@`s are stripped before the single canonical prefix, so an
 *     answered plane row is never converted into a fabricated `seat absent` by spelling alone.
 * @param {Date|String} [options.capturedAt] Capture timestamp — the observation-time bound above.
 *     When omitted (`undefined`) and the resolved report carries a valid `payload.generatedAt`, that
 *     producer timestamp becomes the single snapshot bound for both `beaconFacetAtBound` and `capability.capturedAt`.
 * @returns {Promise<{capability: Object, states: Object[], operatorPresence: Object|null}>} `operatorPresence` is
 *     {@link operatorPresenceOf} of an answered report, else `null`. `states` rows:
 *     `{agentId, presence, beacon, lastSeenAt, confidence, source, identityDisplay, participation, participationRead, sleep}`
 *     (+ `reason` when `presence` is `unknown`, or `{validationState, since}` when the plane vouched stale validation);
 *     `beacon` is one of {@link PRESENCE_BEACON_FACETS}, evaluated at the same bound as the grade.
 *     `identityDisplay` is {@link identityDisplayOf} for the seat's row (`null` when the report never
 *     answered or holds no row for the seat).
 *     `participation` is the identity node's ({@link participationOf}), read from the seat's row even when its
 *     band is out of vocabulary. It is `null` with `participationRead: {state: 'read'}` where an answered report
 *     holds no row for the seat (no node), and `null` with `{state: 'unread', reason}` where the report never
 *     answered or the seat's row names no status, so an unanswered read is never mistaken for a seat without a node.
 *     `sleep` is {@link sleepOf} of the seat's verbose row or top-level `asleep` map (`null` when awake or unanswered).
 */
export async function readFleetPresenceSnapshot({
    agents = [],
    readPresence = null,
    presenceIdentityFor = presenceIdentityForAgent,
    capturedAt
} = {}) {
    const hasReader     = typeof readPresence === 'function',
          explicitBound = capturedAt !== undefined,
          states        = []

    // ONE resolved bound: the same instant the envelope declares as `capturedAt` is the
    // instant every beacon horizon is evaluated against — bound and declaration can never
    // drift apart by clock skew or a second `new Date()`
    let capturedAtIso       = toIsoString(explicitBound ? capturedAt : new Date()),
        capturedAtMs        = new Date(capturedAtIso).getTime(),
        byIdentity          = null,
        participationById   = null,
        identityDisplayById = null,
        sleepById           = null,
        asleepMap           = null,
        operatorPresence    = null,
        readReasonCode      = null,
        readReason          = hasReader
            ? null
            : 'no presence truth source exists for this mode: no who_is_online reader was injected'

    if (hasReader) {
        try {
            const payload = await readPresence()

            if (!Array.isArray(payload?.agents)) {
                readReason = 'presence answer unreadable'
            } else {
                if (!explicitBound && (typeof payload.generatedAt === 'string' || payload.generatedAt instanceof Date)) {
                    const generatedAtMs = Date.parse(payload.generatedAt)

                    if (Number.isFinite(generatedAtMs)) {
                        capturedAtMs  = generatedAtMs
                        capturedAtIso = new Date(generatedAtMs).toISOString()
                    }
                }

                byIdentity          = new Map()
                participationById   = new Map()
                identityDisplayById = new Map()
                sleepById           = new Map()
                asleepMap           = payload.asleep && typeof payload.asleep === 'object' && !Array.isArray(payload.asleep)
                    ? payload.asleep
                    : null
                operatorPresence    = operatorPresenceOf(payload)

                for (const row of payload.agents) {
                    if (typeof row?.identity !== 'string') continue

                    // participation, display, and sleep facts are independent observations, taken before the band check below
                    participationById.set(row.identity, participationOf(row))
                    identityDisplayById.set(row.identity, identityDisplayOf(row))

                    const sleep = sleepOf(row, asleepMap, row.identity)

                    if (sleep) {
                        sleepById.set(row.identity, sleep)
                    }

                    // Out-of-vocabulary rows are skipped, not admitted: a producer emitting a band
                    // this contract does not know must not leak an open enum to every consumer —
                    // the affected seat answers `unknown` via the absent-row path below instead.
                    if (!PRESENCE_STATES.includes(row.state)) continue

                    // the vouched beacon observation (horizons + boolean): the ONLY input the
                    // recency grade adds over the plane's own verdict — evaluated at the snapshot
                    // bound, never trusted at the producer's clock; the facet keeps on the wire the
                    // fact the grade folds in (an absent beacon and a stale one grade alike)
                    const beacon = beaconFacetAtBound({turnPresence: row.signals?.turnPresence, boundAt: capturedAtMs})

                    byIdentity.set(row.identity, {
                        state          : row.state,
                        beacon,
                        beaconFresh    : beacon === 'fresh',
                        lastSeenAt     : row.signals?.activityRecency?.lastActivityAt ?? null,
                        reason         : typeof row.reason === 'string' ? redactReason(row.reason) : null,
                        validationState: row.validationState === 'stale-validated' ? row.validationState : null,
                        since          : row.validationState === 'stale-validated' && Number.isFinite(row.since) ? row.since : null
                    })
                }
            }
        } catch (error) {
            readReason = redactReason(error) || 'presence read failed';

            if (PRESENCE_CAPABILITY_REASON_CODES.includes(error?.planeBlockerCode)) {
                readReasonCode = error.planeBlockerCode
            }
        }
    }

    for (const agent of asArray(agents)) {
        const agentId = agent?.id

        if (!agentId) continue

        let presence = 'unknown',
            // no observation for this seat until an answered report carries its row
            beacon            = 'unobserved',
            lastSeenAt        = null,
            rowReason         = readReason,
            validationState   = null,
            since             = null,
            identityDisplay   = null,
            // a report that never answered leaves every seat's participation unread; an answered one
            // without this seat's row has no identity node for it, the open-set case
            participation     = null,
            participationRead = byIdentity ? {state: 'read'} : {state: 'unread', reason: readReason || 'presence unreadable'},
            sleep             = null

        if (byIdentity) {
            const identity = presenceIdentityFor(agent),
                  row      = byIdentity.get(identity),
                  observed = participationById.get(identity)

            identityDisplay = identityDisplayById.get(identity) ?? null
            sleep           = sleepById.get(identity) ?? sleepOf(null, asleepMap, identity)

            if (observed?.status) {
                participation = observed
            } else if (observed) {
                participationRead = {state: 'unread', reason: 'the presence row names no participation status'}
            }

            if (row) {
                // the emitted band is the GRADED vocabulary: the plane's verdict refined by the
                // vouched beacon (a fresh beacon grades active-turn even over stale add_memory —
                // the long-turn flap falsifier), membership facts passing through untouched
                presence        = gradePresenceBand({state: row.state, beaconFresh: row.beaconFresh})
                beacon          = row.beacon
                lastSeenAt      = row.lastSeenAt
                rowReason       = row.reason
                validationState = row.validationState
                since           = row.since
            } else {
                rowReason = 'seat absent from the presence report'
            }
        }

        const entry = {
            agentId,
            presence,
            beacon,
            lastSeenAt,
            confidence: presence === 'unknown' ? 'none' : 'observed',
            source    : PRESENCE_SOURCE_LABEL,
            identityDisplay,
            participation,
            participationRead,
            sleep
        }

        if (presence === 'unknown') {
            entry.reason = rowReason || 'presence unreadable'
        }

        if (validationState) {
            entry.validationState = validationState
            entry.since           = since
        }

        states.push(entry)
    }

    const producerAnswered = Boolean(byIdentity)

    return {
        capability: {
            source    : PRESENCE_SOURCE_LABEL,
            state     : producerAnswered ? 'wired' : 'degraded',
            confidence: producerAnswered ? 'observed' : 'none',
            capturedAt: capturedAtIso,
            reason    : producerAnswered ? null : readReason,
            ...(readReasonCode ? {reasonCode: readReasonCode} : {})
        },
        states,
        operatorPresence
    }
}

/**
 * Closed set of sleep provenance tags the plane's verbose `who_is_online` rows emit.
 * @type {ReadonlyArray<String>}
 */
export const SLEEP_SOURCES = Object.freeze(['seat_sleep', 'sunset_handover'])

/**
 * @summary Normalizes one seat's intentional sleep projection from a verbose `who_is_online` row
 * (`row.sleep`), falling back to the terse `payload.asleep[identity]` wake-time map when talking to
 * an older plane. Returns `null` when the seat is awake or the value is invalid.
 * @param {Object|null} [row] One `who_is_online` verbose agent row.
 * @param {Object|null} [asleepMap] Top-level `payload.asleep` map (`{[identity]: wakeAt}`).
 * @param {String|null} [identity] Canonical `@<login>` identity key for fallback lookup.
 * @returns {{wakeAt: String, wakeEarly: Boolean|null, since: String|null, reason: String|null, source: String|null}|null}
 */
export function sleepOf(row = null, asleepMap = null, identity = null) {
    const record = row?.sleep

    if (record && typeof record === 'object' && !Array.isArray(record)) {
        const wakeAt = normalizeSleepWakeAt(record.wakeAt)

        if (wakeAt) {
            return {
                wakeAt,
                wakeEarly: typeof record.wakeEarly === 'boolean' ? record.wakeEarly : (wakeAt === 'operator' ? false : null),
                since    : typeof record.since === 'string' && record.since.trim() ? record.since.trim() : null,
                reason   : typeof record.reason === 'string' ? redactReason(record.reason) : null,
                source   : SLEEP_SOURCES.includes(record.source) ? record.source : null
            }
        }
    }

    if (identity && asleepMap && typeof asleepMap === 'object' && !Array.isArray(asleepMap) && Object.hasOwn(asleepMap, identity)) {
        const wakeAt = normalizeSleepWakeAt(asleepMap[identity])

        if (wakeAt) {
            return {
                wakeAt,
                wakeEarly: wakeAt === 'operator' ? false : null,
                since    : null,
                reason   : null,
                source   : null
            }
        }
    }

    return null
}

function normalizeSleepWakeAt(value) {
    if (typeof value !== 'string') return null

    const trimmed = value.trim()

    if (!trimmed) return null
    if (trimmed === 'operator') return 'operator'

    return Number.isNaN(Date.parse(trimmed)) ? null : trimmed
}

/**
 * @summary Validates whitelisted `setSeatSleep` params, invokes the injected writer, and maps
 * closed-set `SeatSleepService` domain refusals into fixed operator-facing rejection envelopes
 * without leaking raw remote errors across the Fleet wire.
 * @param {Function} writer Bound `set_seat_sleep` writer.
 * @param {Object} [params={}]
 * @returns {Promise<Object>}
 */
export async function invokeSeatSleep(writer, {action, targetIdentity, wakeAt, wakeEarly, reason} = {}) {
    if (action !== 'sleep' && action !== 'wake') {
        return {status: 'rejected', reason: "action must be 'sleep' or 'wake'"}
    }

    const target = typeof targetIdentity === 'string' ? targetIdentity.trim() : ''

    if (!target) {
        return {status: 'rejected', reason: 'targetIdentity is required'}
    }

    const payload = {action, targetIdentity: target}

    if (action === 'sleep') {
        const normalizedWakeAt = typeof wakeAt === 'string' ? wakeAt.trim() : ''

        if (!normalizedWakeAt) {
            return {status: 'rejected', reason: "wakeAt is required when action is 'sleep'"}
        }

        payload.wakeAt = normalizedWakeAt

        if (wakeEarly !== undefined) {
            if (typeof wakeEarly !== 'boolean') {
                return {status: 'rejected', reason: 'wakeEarly must be a boolean'}
            }

            payload.wakeEarly = wakeEarly
        }

        if (reason !== undefined && reason !== null) {
            if (typeof reason !== 'string') {
                return {status: 'rejected', reason: 'reason must be a string'}
            }

            payload.reason = reason
        }
    } else if (wakeAt !== undefined || wakeEarly !== undefined || reason !== undefined) {
        return {status: 'rejected', reason: "wakeAt, wakeEarly, and reason apply to action 'sleep' only"}
    }

    try {
        return await writer(payload)
    } catch (error) {
        const text = String(error?.message ?? error ?? '')

        if (/no active push or pull wake route/i.test(text)) {
            return {status: 'rejected', code: 'no-wake-route', reason: 'this seat has no active wake route; choose Until I wake it instead'}
        }

        if (/wakeEarly needs a timed wakeAt/i.test(text)) {
            return {status: 'rejected', code: 'invalid-wake-early', reason: 'early wakes apply only to a timed sleep window'}
        }

        if (/must be in the future|not a valid|valid UTC|invalid seat sleep timestamp/i.test(text)) {
            return {status: 'rejected', code: 'invalid-wake-time', reason: 'wake time must be a valid future time or operator'}
        }

        if (/exceeds maximum length/i.test(text)) {
            return {status: 'rejected', code: 'invalid-reason', reason: 'reason exceeds maximum length'}
        }

        throw error
    }
}

/**
 * @summary The operator's mode from an answered report. A plane older than the record omits it, which
 * its contract reads as `present`; a mode outside `present | away` reads `null`, the same unknown as a
 * report that never answered.
 * @param {Object} payload The answered `who_is_online` report.
 * @returns {Object|null} `{mode, since, until, setBy, expired?}` or `null`.
 */
export function operatorPresenceOf(payload) {
    const record = payload?.operatorPresence;

    if (record == null) {
        return {mode: 'present', since: null, until: null, setBy: null}
    }

    if (!['present', 'away'].includes(record.mode)) {
        return null
    }

    return {
        mode : record.mode,
        since: record.since ?? null,
        until: record.until ?? null,
        setBy: record.setBy ?? null,
        ...(record.expired === true ? {expired: true} : {})
    }
}

/**
 * @summary The default registry-row → presence-report identity join, canonicalized over the
 * registry's production input domain: `FleetRegistryService.defineAgent` stores `githubUsername`
 * unchanged (truthiness is its only requirement), so `neo-gpt` and `@neo-gpt` are both accepted
 * persisted spellings of one seat. Leading `@`s are stripped before the single canonical prefix —
 * a spelling variant must never convert an ANSWERED plane row into a fabricated `seat absent`.
 * Exported so the wake-routes sibling (and the family repair of the shared join pattern) can adopt
 * the same canonicalization instead of growing a second divergent one.
 * @param {Object} agent Registry roster row.
 * @returns {String} `@<login>` — the presence report's identity shape.
 */
export function presenceIdentityForAgent(agent) {
    return `@${String(agent.githubUsername ?? agent.id).replace(/^@+/, '')}`
}

function asArray(value) {
    return Array.isArray(value) ? value : []
}

function toTime(value) {
    if (value == null) return null

    const time = new Date(value).getTime()

    return Number.isNaN(time) ? null : time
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
