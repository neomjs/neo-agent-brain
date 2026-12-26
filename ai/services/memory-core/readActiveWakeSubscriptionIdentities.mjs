/**
 * @module ai/services/memory-core/readActiveWakeSubscriptionIdentities
 * @summary The trusted observation source for the fleet's wake axis: one bulk scan of
 * ACTIVE wake subscriptions, returning per-identity observations — administrative READ-observation
 * under the calling process's own authority, deliberately NOT the caller-owner management API
 * (which derives its owner from the request context and must never be impersonated).
 *
 * It lives beside the graph it reads: the memory-core owns WAKE_SUBSCRIPTION truth, and BOTH
 * consumers take the scan from here — the fleet dev-server's in-process mode (host plane, its own
 * graph handle) and the wake-subscription service's fleet-identities telemetry action (the
 * containerized plane, serving the same scan over MCP). One query, two processes, no second copy
 * free to drift.
 *
 * The observation is deliberately REDACTED to the fleet-disclosure class: the holder identity, the
 * most recent observational `lastPollAt` across that identity's active subscriptions, its
 * message pull route when it holds one, with that route's own stamp, and the rotation decision on
 * its newest sunset receipt (state, reason, the receipt and Memory Core session ids, and stamps) —
 * never the client-held watermark, never endpoint/filter/key-adjacent row properties, never message
 * content. Owner-only material stays behind the caller-owner `list` action.
 *
 * The graph service loads lazily per call: the fleet server pays the memory-core import cost only
 * when a roster read actually needs wake truth, and a fresh scan per snapshot means no long-lived
 * cache to go stale. Any failure — import, init, scan — THROWS, and the wake adapter converts that
 * into honest per-row `unknown` under a degraded capability; this module never fabricates an empty
 * fleet.
 *
 * Durable-first by construction: the fleet server is a SEPARATE PROCESS from the MCP server that
 * writes subscriptions, so the graph's in-memory `nodes.items` cache holds only what THIS process
 * happened to load — a cross-process reader that trusts it would report a subscribed agent as
 * `off`, fabricating the exact blind-switch the S2 axis exists to catch. SQLite is the only shared
 * truth, so the durable query is the production path; the cache scan survives solely as an
 * injected-double seam for tests.
 */

import {PULL_HARNESS_TARGET} from '../../daemons/wake/buildReceiverManifest.mjs';
import {getActiveSessionRotateRoutes,
        readSunsetReceipt}   from '../../daemons/wake/sunsetReceipt.mjs';
import {
    activeWakeSubscriptionStatusSql,
    isActiveWakeSubscriptionStatus,
    isReusableWakeSubscriptionStatus,
    resolvedWakeSubscriptionStatusSql,
    reusableWakeSubscriptionStatusSql,
    WITHDRAWN_WAKE_SUBSCRIPTION_STATUS
} from './wakeSubscriptionStatusPolicy.mjs';

/**
 * A message pull route: a `SENT_TO_ME` subscription on the pull transport, the route
 * `armSeatWakePull` arms and its seat polls through `poll-digest`. A poll stamps whatever row it
 * names, so a stamp on a push route or another trigger is no evidence of one.
 */
const PULL_ROUTE_SQL = `(json_extract(data, '$.properties.trigger') = 'SENT_TO_ME' AND json_extract(data, '$.properties.harnessTarget') = '${PULL_HARNESS_TARGET}')`

/**
 * The durable fleet-wide ACTIVE-subscription query. Mirrors the established WAKE_SUBSCRIPTION
 * durable read (`WakeSubscriptionService#_reconcileDuplicateSubscriptions`) minus its owner
 * predicate — this reader is fleet-wide by design. The status predicate is derived from the shared
 * policy rather than hand-written, so this SQL reader and the JS scan below cannot express
 * different meanings for a missing `status`.
 *
 * `MAX(lastPollAt)` aggregates the ISO-8601 stamp lexicographically — correct for UTC ISO strings
 * — and yields NULL for identities no poll has ever touched: absence stays absence. The pull
 * columns aggregate over the identity's pull routes only.
 */
const ACTIVE_OBSERVATIONS_SQL = `
    SELECT json_extract(data, '$.properties.agentIdentity') AS agentIdentity,
           MAX(json_extract(data, '$.properties.lastPollAt')) AS lastPollAt,
           MAX(${PULL_ROUTE_SQL}) AS pullRoute,
           MAX(CASE WHEN ${PULL_ROUTE_SQL} THEN json_extract(data, '$.properties.lastPollAt') END) AS pullRouteLastPollAt
    FROM Nodes
    WHERE json_extract(data, '$.label') = 'WAKE_SUBSCRIPTION'
      AND ${activeWakeSubscriptionStatusSql()}
    GROUP BY agentIdentity
`

/**
 * The durable fleet-wide wake routes, one row per subscription and nothing aggregated: the join key
 * between an identity and the wake receiver's per-subscription dispatch records. A route is an
 * active subscription or one the sender withdrew, which its owner can resume; a retired row is no
 * route. `refusal` is the receiver's last refusal of the route, as the sender recorded it. A pull
 * route has no receiver record at all, so it carries its own last poll, which concludes it instead.
 */
const ROUTES_SQL = `
    SELECT id,
           json_extract(data, '$.properties.agentIdentity') AS agentIdentity,
           ${resolvedWakeSubscriptionStatusSql()} = '${WITHDRAWN_WAKE_SUBSCRIPTION_STATUS}' AS withdrawn,
           json_extract(data, '$.properties.lastRefusal') AS refusal,
           ${PULL_ROUTE_SQL} AS pull,
           json_extract(data, '$.properties.lastPollAt') AS lastPollAt
    FROM Nodes
    WHERE json_extract(data, '$.label') = 'WAKE_SUBSCRIPTION'
      AND ${reusableWakeSubscriptionStatusSql()}
`

/**
 * Extended durable wake-route query carrying withdrawal provenance and transport adapter metadata
 * for the wake self-healing consumer (AC-1 / AC-3 / AC-7). Separated from {@link ROUTES_SQL} so
 * existing callers and unit specs observe the exact redacted 6-column shape unless opted in.
 */
const ROUTES_WITH_PROVENANCE_SQL = `
    SELECT id,
           json_extract(data, '$.properties.agentIdentity') AS agentIdentity,
           ${resolvedWakeSubscriptionStatusSql()} = '${WITHDRAWN_WAKE_SUBSCRIPTION_STATUS}' AS withdrawn,
           json_extract(data, '$.properties.lastRefusal') AS refusal,
           ${PULL_ROUTE_SQL} AS pull,
           json_extract(data, '$.properties.lastPollAt') AS lastPollAt,
           json_extract(data, '$.properties.withdrawalProvenance') AS withdrawalProvenance,
           json_extract(data, '$.properties.withdrawalReason') AS withdrawalReason,
           json_extract(data, '$.properties.withdrawnAt') AS withdrawnAt,
           json_extract(data, '$.properties.withdrawnBy') AS withdrawnBy,
           json_extract(data, '$.properties.degradedConsecutiveFailures') AS degradedConsecutiveFailures,
           json_extract(data, '$.properties.harnessTarget') AS harnessTarget,
           json_extract(data, '$.properties.harnessTargetMetadata.adapter') AS adapter
    FROM Nodes
    WHERE json_extract(data, '$.label') = 'WAKE_SUBSCRIPTION'
      AND ${reusableWakeSubscriptionStatusSql()}
`

/**
 * How far back a seat's sunset receipt may lie for its rotation to be read: the Fleet shows a seat's latest
 * rotation decision, and a receipt older than a day is the activity journal's history, not the seat's state.
 * @type {Number}
 */
const ROTATION_LOOKBACK_MS = 24 * 60 * 60 * 1000

/**
 * The stamp each rotation state records: when the plane decided the state the record holds.
 * @type {Readonly<Object>}
 */
const DECIDED_AT = Object.freeze({completed: 'completedAt', incomplete: 'incompleteAt', refused: 'refusedAt', requested: 'requestedAt'})

/**
 * A rotation that could not be read: no known state, which the Fleet reads as `unknown`.
 * @type {Readonly<Object>}
 */
const UNREADABLE_ROTATION = Object.freeze({state: null})

/**
 * @summary A reader of each seat's rotation: the decision the plane recorded on the seat's newest sunset receipt
 * (`readSunsetReceipt`), for the seats armed for rotation, the ones holding an active `SESSION_ROTATE` route. A
 * seat without a route, or whose receipt carries no decision, has none. A read that fails answers
 * {@link UNREADABLE_ROTATION}, so one unreadable receipt never darkens the rest of the wake axis.
 * @param {Object} sqlite The graph's `better-sqlite3` handle.
 * @param {Number} [now=Date.now()]
 * @returns {Function} `identity => Object|null`: `{state, reason, receiptId, decidedAt, oldSessionId, newSessionId,
 *     nextEligibleAt}`, or `null` for none.
 * @private
 */
function seatRotationReader(sqlite, now = Date.now()) {
    let armed

    try {
        armed = new Set(getActiveSessionRotateRoutes(sqlite).map(route => route.properties.agentIdentity))
    } catch {
        return () => UNREADABLE_ROTATION
    }

    const sinceIso = new Date(now - ROTATION_LOOKBACK_MS).toISOString(),
          nowIso   = new Date(now).toISOString()

    return identity => {
        if (!armed.has(identity)) return null

        try {
            const read   = readSunsetReceipt(sqlite, identity, {sinceIso, nowIso}),
                  record = read?.receipt.sessionRotation

            return record ? {
                state         : record.state ?? null,
                reason        : record.reason ?? null,
                receiptId     : read.receipt.id,
                decidedAt     : record[DECIDED_AT[record.state]] ?? null,
                oldSessionId  : record.oldSessionId ?? null,
                newSessionId  : record.newSessionId ?? null,
                nextEligibleAt: record.nextEligibleAt ?? null
            } : null
        } catch {
            return UNREADABLE_ROTATION
        }
    }
}

/**
 * @summary The graph's two read surfaces, once its async init has settled: the durable SQLite handle
 * (production) and the in-process node cache (the test-double seam).
 * @param {Object|null} graphService
 * @returns {Promise<{sqlite: Object|undefined, items: Object[]|undefined}>}
 * @private
 */
async function graphReadSurfaces(graphService) {
    const service = graphService || (await import('./GraphService.mjs')).default

    // `db` is populated by async init, not by module import: reading it straight off the fresh
    // import yields undefined. `ready()` is the ONLY architecture-compliant external wait —
    // `core.Base` triggers `initAsync()` itself during `Neo.create()`, so awaiting that method from
    // out here would run it a second time (`src/core/Base.mjs`). Mirrors `WakeSubscriptionService`.
    await service.ready()

    return {sqlite: service.db?.storage?.db, items: service.db?.nodes?.items}
}

/**
 * @summary Scan the graph for ACTIVE wake subscriptions and return one redacted observation per
 * holder identity: `{identity, lastPollAt, pullRoute, rotation}`. `lastPollAt` is null until an
 * authenticated poll has stamped one of that identity's subscriptions; `pullRoute` is `{lastPollAt}`
 * over its message pull routes only, or null when it holds none. `rotation` is the decision on the
 * seat's newest sunset receipt ({@link seatRotationReader}), or null for none; the cache-double
 * path cannot read receipts and carries no `rotation`, which the Fleet reads as a plane that reports none.
 * @param {Object} [options]
 * @param {Object} [options.graphService] Injectable service exposing `ready()` + `db`; defaults to
 *     the memory-core `GraphService` singleton, imported lazily.
 * @returns {Promise<Object[]>} `[{identity: String, lastPollAt: String|null, pullRoute:
 *     {lastPollAt: String|null}|null, rotation: Object|null}]` (deduplicated).
 * @throws {Error} When no read surface is reachable — the adapter maps this to honest `unknown`.
 */
export async function readActiveWakeSubscriptionObservations({graphService = null} = {}) {
    const {sqlite, items} = await graphReadSurfaces(graphService)

    if (sqlite) {
        const
            rows        = sqlite.prepare(ACTIVE_OBSERVATIONS_SQL).all().filter(row => typeof row.agentIdentity === 'string' && row.agentIdentity !== ''),
            rotationFor = seatRotationReader(sqlite)

        return rows.map(row => ({
            identity  : row.agentIdentity,
            lastPollAt: stampOf(row.lastPollAt),
            pullRoute : row.pullRoute === 1 ? {lastPollAt: stampOf(row.pullRouteLastPollAt)} : null,
            rotation  : rotationFor(row.agentIdentity)
        }))
    }

    // Test-double seam only: an injected service with no SQLite handle. Never the production path —
    // see the module note on cross-process cache truth.
    if (!items) {
        throw new Error('wake subscription scan: graph read surface unavailable')
    }

    const observations = new Map()

    for (const node of items) {
        if (node.label !== 'WAKE_SUBSCRIPTION') continue

        const props = node.properties || {}

        if (isActiveWakeSubscriptionStatus(props.status) && typeof props.agentIdentity === 'string' && props.agentIdentity !== '') {
            const
                held    = observations.get(props.agentIdentity) ?? {lastPollAt: null, pullRoute: null},
                stamped = stampOf(props.lastPollAt),
                isPull  = props.trigger === 'SENT_TO_ME' && props.harnessTarget === PULL_HARNESS_TARGET

            // The same MAX aggregation as the durable query, the pull stamp over pull routes only.
            observations.set(props.agentIdentity, {
                lastPollAt: latestStamp(held.lastPollAt, stamped),
                pullRoute : isPull ? {lastPollAt: latestStamp(held.pullRoute?.lastPollAt ?? null, stamped)} : held.pullRoute
            })
        }
    }

    return [...observations].map(([identity, observation]) => ({identity, ...observation}))
}

/**
 * @summary A row's stamp, or null when it carries none.
 * @param {*} value
 * @returns {String|null}
 * @private
 */
function stampOf(value) {
    return typeof value === 'string' && value !== '' ? value : null
}

/**
 * @summary The later of two ISO-8601 stamps, as SQL's `MAX` orders them: null never overwrites one.
 * @param {String|null} held
 * @param {String|null} stamped
 * @returns {String|null}
 * @private
 */
function latestStamp(held, stamped) {
    return held !== null && (stamped === null || held >= stamped) ? held : stamped
}

/**
 * @summary The wake routes of every holder identity: what joins a roster row to the wake receiver's
 * per-subscription dispatch records, and what tells a seat whose every route was withdrawn from one
 * that never subscribed. Same durable-first rule as {@link readActiveWakeSubscriptionObservations}.
 * The routes serve the projection that reads them in-process; they are not part of the redacted
 * observation the fleet serves.
 * @param {Object} [options]
 * @param {Object} [options.graphService] Injectable service exposing `ready()` + `db`; defaults to
 *     the memory-core `GraphService` singleton, imported lazily.
 * @param {Boolean} [options.includeWithdrawalProvenance=false] When true, attaches withdrawal
 *     provenance (`withdrawalProvenance`, `withdrawalReason`, `withdrawnAt`, `withdrawnBy`,
 *     `degradedConsecutiveFailures`) and transport metadata (`harnessTarget`, `adapter`).
 * @returns {Promise<Map<String, Object[]>>} identity → its routes, `{id, withdrawn, refusal, pull, lastPollAt, ...}`.
 * @throws {Error} When no read surface is reachable.
 */
export async function readWakeRoutesByIdentity({graphService = null, includeWithdrawalProvenance = false} = {}) {
    const
        {sqlite, items} = await graphReadSurfaces(graphService),
        byIdentity      = new Map(),
        add             = (identity, id, withdrawn, refusal, pull, lastPollAt, extra = null) => {
            if (typeof identity === 'string' && identity !== '' && typeof id === 'string' && id !== '') {
                const entry = {
                    id,
                    withdrawn : Boolean(withdrawn),
                    refusal   : refusal || null,
                    pull      : Boolean(pull),
                    lastPollAt: lastPollAt || null
                };

                if (includeWithdrawalProvenance) {
                    entry.withdrawalProvenance        = extra?.withdrawalProvenance || null;
                    entry.withdrawalReason            = extra?.withdrawalReason || null;
                    entry.withdrawnAt                 = extra?.withdrawnAt || null;
                    entry.withdrawnBy                 = extra?.withdrawnBy || null;
                    entry.degradedConsecutiveFailures = Number.isFinite(Number(extra?.degradedConsecutiveFailures))
                        ? Number(extra.degradedConsecutiveFailures)
                        : null;
                    entry.harnessTarget               = extra?.harnessTarget || null;
                    entry.adapter                     = extra?.adapter || null;
                }

                byIdentity.set(identity, [...(byIdentity.get(identity) ?? []), entry])
            }
        }

    if (sqlite) {
        const sql = includeWithdrawalProvenance ? ROUTES_WITH_PROVENANCE_SQL : ROUTES_SQL;

        for (const row of sqlite.prepare(sql).all()) {
            add(row.agentIdentity, row.id, row.withdrawn, row.refusal, row.pull, row.lastPollAt, row)
        }

        return byIdentity
    }

    // the test-double seam, as above
    if (!items) {
        throw new Error('wake subscription scan: graph read surface unavailable')
    }

    for (const node of items) {
        const status = node.properties?.status

        if (node.label === 'WAKE_SUBSCRIPTION' && isReusableWakeSubscriptionStatus(status)) {
            const props = node.properties ?? {};

            add(props.agentIdentity, node.id, status === WITHDRAWN_WAKE_SUBSCRIPTION_STATUS, props.lastRefusal,
                props.trigger === 'SENT_TO_ME' && props.harnessTarget === PULL_HARNESS_TARGET, props.lastPollAt,
                includeWithdrawalProvenance ? {
                    withdrawalProvenance       : props.withdrawalProvenance ?? null,
                    withdrawalReason           : props.withdrawalReason ?? null,
                    withdrawnAt                : props.withdrawnAt ?? null,
                    withdrawnBy                : props.withdrawnBy ?? null,
                    degradedConsecutiveFailures: props.degradedConsecutiveFailures ?? null,
                    harnessTarget              : props.harnessTarget ?? null,
                    adapter                    : props.harnessTargetMetadata?.adapter ?? null
                } : null)
        }
    }

    return byIdentity
}

/**
 * @summary Scan the graph for ACTIVE wake subscriptions and return their holder identities — the
 * membership-only projection of {@link readActiveWakeSubscriptionObservations}, kept for consumers
 * that need no recency.
 * @param {Object} [options]
 * @param {Object} [options.graphService] Injectable service exposing `ready()` + `db`; defaults to
 *     the memory-core `GraphService` singleton, imported lazily.
 * @returns {Promise<String[]>} The wake identities holding an active subscription (deduplicated).
 * @throws {Error} When no read surface is reachable — the adapter maps this to honest `unknown`.
 */
export async function readActiveWakeSubscriptionIdentities({graphService = null} = {}) {
    return (await readActiveWakeSubscriptionObservations({graphService})).map(observation => observation.identity)
}
