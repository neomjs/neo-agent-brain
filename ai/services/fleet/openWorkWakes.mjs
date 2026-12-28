/**
 * @module ai/services/fleet/openWorkWakes
 * @summary Pure holder-action planning over the existing producer state. The caller persists the
 * returned ledger before attempting a send; "admitted" means that attempt was reserved, never delivered.
 *
 * Open episodes bind the full head, native seat and action kind. An author on another head owes a
 * different action even if the kind is unchanged. Incomplete or stale evidence preserves the prior
 * holding; it cannot invent a departure and then a second arrival. First and quiet observations
 * baseline without a backlog burst; an unread row defers that baseline once, bound to its full head.
 * A rotation action is the exception: no seat holds it, so nobody already knows of it. Outside a quiet
 * round it wakes one seat even on a first observation, and a slot stored as a baseline retries.
 * The external gate decides quiet; this module neither polls nor sends.
 * Outside repair episodes also bind the last verified CI evidence key and disposition. Changed verified
 * evidence or a positive content-to-mechanical decision renews the action; unread evidence retains the
 * prior episode without claiming it is current. Other rotation kinds retain their existing identities.
 *
 * Nobody holds a head while its checks run again, as after an edited description, or while GitHub recomputes its
 * mergeability after a merge elsewhere. Such a round ends none of the {@link ONCE_PER_HEAD} actions asked for on it.
 * An author's `repair-ci` and `route-review` do end: the author waits for the checks, so each result is news. A head
 * without CI has no result to wait for, so its `route-review` stays as well.
 *
 * A skipped merge keeps its original observation and payload until its route answers, even after the
 * transition leaves the producer's bounded history. Admitted merges need no permanent seen set: the
 * saved pulse excludes their original observations on the next round. A merge's `unblocked` wakes, one
 * per issue and assignee seat, follow the same rule, keyed by the pulse whose read resolved them. A
 * parent issue's `closeout` wakes, one per steward seat, also ride `pendingMerges`: they hold until each
 * route answers, never escalate to the rotation, and clear if a read re-observes the parent with an open sub.
 *
 * Three escalations ride the rotation when an action's holder cannot or does not act. An `unowned` PR owes its author an
 * action, but no seat is that author. A `holder-unreachable` slot is a holder wake that would be sent if the holder's
 * route were not `unreachable`. A `holder-silent` slot is an admitted holder wake the receiver recorded `delivered`,
 * whose action is still open {@link HOLDER_SILENT_MS} later: silence is certified from a delivery, never an attempt.
 * A GitHub-routed reviewer gets no wake, so there GitHub's own record of the request certifies it.
 * Each wakes one rotation seat per head, and that seat is never the holder it escalates. A notice kind (an approved head
 * waiting on its close target's blocker) asks nothing a rotation seat could take over, so it never escalates.
 *
 * An owed reply to an outside comment is planned beside the holder, under its own slot, and escalates as a holder's
 * wake does. Its episode is the owed turn's time, so the slot starts over when a member answers and a later outside
 * turn is owed. An active `triage-outside` slot covers every turn before it and pins later turns to the seat it woke;
 * without one (e.g. `approve-runs`, pending CI, outside `repair-ci`, or an unowned PR), an untouched reply rides the
 * rotation under an episode-bound slot that baselines first observations and carries across head pushes without
 * double-waking.
 *
 * An outside PR that names a model is never handed by the rotation to a seat of a lab it names (operator ruling,
 * 2026-11-14); a seat whose family is unknown stays eligible. For routine community reviews (`triage-outside` and
 * outside `review`), family independence, Fable reservation (`@neo-fable*`), and live seat availability
 * are hard eligibility gates evaluated before WIP review load and `2x` initial Dorothy weight — when no eligible seat
 * qualifies, the slot holds `pending` rather than waiving family independence or waking a reserved/unavailable seat.
 * Routine outside maintainer actions (`approve-runs` and `respond-comment`) also enforce Fable reservation and live
 * seat availability over plane-routed seats only (never selecting a GitHub-only reviewer relay), holding `pending`
 * until an eligible non-Fable plane seat is available. Other non-review rotation actions keep the existing
 * whole-roster fallback.
 */
import {createHash}                        from 'node:crypto';
import {resolveOutsideAuthorContext}       from '../graph/outsideCommitRepair.mjs';
import {projectActiveReviewLoad}           from '../memory-core/helpers/reviewLoadProjection.mjs';
import {openWorkFreshness, STALE_AFTER_MS} from './openWorkFreshness.mjs';
import {
    activeCiRepairClassification, ciRepairEvidenceOf, decidableRow, DEFAULT_GITHUB_ROUTED_REVIEW_SEATS,
    githubSeatFamiliesOf, holderOf, incompleteRow, isEligibleOutsidePullRequest, isGithubRoutedSeat,
    isReservedRoutineSeat, mergeLineOf, responderOf
} from './openWorkHolder.mjs';
import {isOpenWorkCiIncompleteReads, OPEN_WORK_WAKE_REASONS as REASONS, unblockedEpisodeOf} from './openWorkWakeMessage.mjs';
import {OPEN_WORK_QUERY_COSTS}                                                              from '../github-workflow/queries/openWorkQueries.mjs';

export {DEFAULT_GITHUB_ROUTED_REVIEW_SEATS};

/** @summary How long a holder's delivered wake may stay unanswered before its holder reads silent. */
export const HOLDER_SILENT_MS = 4 * 60 * 60 * 1000;

/** @summary How long an admitted rotation wake may stay unanswered after delivery before handing off to another seat. */
export const ROTATION_SILENT_MS = 30 * 60 * 1000;

/** @summary Rolling window over which observed GitHub activity certifies a GitHub-routed seat as active. */
export const GITHUB_SEAT_ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * @summary Initial capacity-allocation weights for eligible routine community reviews. Reducible by
 * passing an explicit `routineWeights` override map.
 * @type {Readonly<Object<String, Number>>}
 */
export const DEFAULT_ROUTINE_REVIEW_WEIGHTS = Object.freeze({'@neo-dot-dorothy': 2});

/**
 * @summary Outside-PR rotation kinds governed by capacity-aware eligible routine review selection
 * (hard family independence, Fable reservation, explicit availability, WIP load-first, then weight).
 * @type {ReadonlyArray<String>}
 */
export const ROUTINE_COMMUNITY_REVIEW_KINDS = Object.freeze(['triage-outside', 'review']);

/**
 * @summary Outside-PR rotation kinds requiring a plane-routed maintainer seat (never a GitHub-only
 * reviewer relay) while still enforcing Fable reservation (`@neo-fable*`) and live seat availability.
 * @type {ReadonlyArray<String>}
 */
export const ROUTINE_OUTSIDE_MAINTAINER_KINDS = Object.freeze(['approve-runs', 'respond-comment']);

/**
 * @summary The kinds that only inform their holder: the next step waits on someone else, so there is nothing a
 * rotation seat could take over. They wake a reachable holder once and never escalate.
 * @type {Set<String>}
 */
const NOTICE_KINDS = new Set(['await-prerequisite']);

/**
 * @summary The kinds a new result of the same head's checks does not change, so they are asked for once per head.
 * @type {Set<String>}
 */
const ONCE_PER_HEAD = new Set(['rebase', 'review', 'unowned']);

/**
 * @summary Deterministic rotation seat selection from the participating roster, advancing to the first reachable seat
 * that is not excluded. The offset hashes over the whole roster, so an excluded seat passes the pick to its successor.
 * @param {Object} row
 * @param {String} kind
 * @param {String[]} roster
 * @param {Function} routeOf
 * @param {String[]} [exclude=[]] Seats never picked: an escalation's holder, even while its route answers.
 * @returns {String|null}
 */
export function pickRotationSeat(row, kind, roster, routeOf, exclude = []) {
    if (!roster.length) return null;
    const
        digest = createHash('sha256').update(JSON.stringify([row.repo, row.number, row.head, kind])).digest(),
        offset = digest.readUInt32BE(0) % roster.length;

    for (let index = 0; index < roster.length; index++) {
        const seat = roster[(offset + index) % roster.length];
        if (!exclude.includes(seat) && routeOf(seat) !== 'unreachable') return seat
    }

    return null
}

/**
 * @summary Normalizes a GitHub-routed review seat map into valid `@seat -> {family, login, weight}` entries.
 * @param {Object|null} [githubRoutedSeats=DEFAULT_GITHUB_ROUTED_REVIEW_SEATS]
 * @returns {Object<String, {family: String|null, login: String, weight: Number}>}
 * @private
 */
function normalizeGithubRoutedSeats(githubRoutedSeats = DEFAULT_GITHUB_ROUTED_REVIEW_SEATS) {
    const normalized = {};
    if (!githubRoutedSeats || typeof githubRoutedSeats !== 'object' || Array.isArray(githubRoutedSeats)) {
        return normalized
    }

    for (const [seat, config] of Object.entries(githubRoutedSeats)) {
        if (typeof seat !== 'string' || !seat.startsWith('@') || seat.length <= 1 ||
            !config || typeof config !== 'object' || Array.isArray(config)) continue;
        const
            login  = (typeof config.login === 'string' && config.login.trim() ? config.login.trim() : seat.slice(1)).toLowerCase(),
            family = typeof config.family === 'string' && config.family.trim() && config.family.trim().toLowerCase() !== 'unknown'
                ? config.family.trim() : null,
            weight = typeof config.weight === 'number' && Number.isFinite(config.weight) ? config.weight : 1;

        normalized[seat] = {family, login, weight}
    }

    return normalized
}

/**
 * @summary Pure GitHub-derived availability for GitHub-routed reviewer seats (such as `@neo-dot-dorothy`),
 * scanning snapshot rows for non-bot timestamped activity within `[now - activeWindowMs, now]` across
 * `row.opinions[].at`, `row.turns[].at`, and `row.reviewRecords.events[].at`. Fails closed (`'inactive'`)
 * when no recent GitHub activity is observed.
 * @param {Object[]|Object<String, Object>} rows Open-work snapshot rows (array or record map).
 * @param {Object} [options]
 * @param {Object|null} [options.githubRoutedSeats=DEFAULT_GITHUB_ROUTED_REVIEW_SEATS]
 * @param {Date|String|Number} [options.now=Date.now()]
 * @param {Number} [options.activeWindowMs=GITHUB_SEAT_ACTIVE_WINDOW_MS]
 * @returns {Object<String, 'active'|'inactive'>}
 */
export function deriveGithubSeatAvailability(rows, {
    githubRoutedSeats = DEFAULT_GITHUB_ROUTED_REVIEW_SEATS,
    now               = Date.now(),
    activeWindowMs    = GITHUB_SEAT_ACTIVE_WINDOW_MS
} = {}) {
    const
        seats    = normalizeGithubRoutedSeats(githubRoutedSeats),
        entries  = Object.entries(seats),
        result   = Object.fromEntries(entries.map(([seat]) => [seat, 'inactive'])),
        nowMs    = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.parse(now),
        windowMs = Number.isFinite(activeWindowMs) && activeWindowMs >= 0 ? activeWindowMs : GITHUB_SEAT_ACTIVE_WINDOW_MS;

    if (!entries.length || !Number.isFinite(nowMs)) return result;

    const
        floorMs      = nowMs - windowMs,
        rowList      = Array.isArray(rows) ? rows : rows && typeof rows === 'object' ? Object.values(rows) : [],
        withinWindow = at => {
            const ms = at instanceof Date ? at.getTime() : typeof at === 'number' ? at : typeof at === 'string' ? Date.parse(at) : NaN;
            return Number.isFinite(ms) && ms >= floorMs && ms <= nowMs
        },
        matchers     = entries.map(([seat, {login}]) => ({
            seat,
            login,
            ids: new Set([seat.toLowerCase(), `@${login}`, `login:${login}`])
        })),
        markIdentity = (id, at) => {
            if (typeof id !== 'string' || !withinWindow(at)) return;
            const lower = id.toLowerCase();
            for (const matcher of matchers) {
                if (result[matcher.seat] !== 'active' && matcher.ids.has(lower)) result[matcher.seat] = 'active'
            }
        },
        markLogin    = (login, at) => {
            if (typeof login !== 'string' || !withinWindow(at)) return;
            const lower = login.toLowerCase();
            for (const matcher of matchers) {
                if (result[matcher.seat] !== 'active' && matcher.login === lower) result[matcher.seat] = 'active'
            }
        };

    for (const row of rowList) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;

        if (Array.isArray(row.opinions)) {
            for (const opinion of row.opinions) {
                if (opinion && !opinion.bot) markIdentity(opinion.reviewer, opinion.at)
            }
        }
        if (Array.isArray(row.turns)) {
            for (const turn of row.turns) {
                if (turn && !turn.bot) markIdentity(turn.by, turn.at)
            }
        }
        if (Array.isArray(row.reviewRecords?.events)) {
            for (const event of row.reviewRecords.events) {
                if (!event || typeof event !== 'object') continue;
                markLogin(event.actor?.login, event.at);
                if (event.kind === 'reviewed') markLogin(event.reviewer?.login, event.at)
            }
        }
    }

    return result
}

/**
 * @summary Pure capacity-aware seat selector for routine community reviews (`triage-outside`,
 * `review`). Enforces hard eligibility first (excluding `exclude`, `sameLab`, reserved Fable seats,
 * absent/exhausted/unreachable seats, non-positive weights, and any seat missing or not
 * `'active'`/`'reachable'` when an explicit `seatPresence` map is supplied), then selects the lowest
 * live WIP review load within the winning presence tier, then performs deterministic weighted slot
 * selection over the tied candidates in roster order. Treats GitHub-routed seats' direct plane
 * `routeOf` as `'unknown'` because their delivery rides a plane-reachable relay carrier. Returns
 * `{seat: null, reason: 'no-eligible-seat', candidates: []}` rather than waiving family
 * independence, Fable reservation, or availability.
 * @param {Object} options
 * @param {Object} options.row
 * @param {String} options.kind
 * @param {String[]} [options.roster=[]]
 * @param {Function} [options.routeOf]
 * @param {Iterable<String>} [options.exclude=[]]
 * @param {Iterable<String>} [options.sameLab=[]]
 * @param {Iterable<String>|null} [options.reservedSeats=null]
 * @param {Object<String, Number>|null} [options.exhaustedUntil=null]
 * @param {Iterable<String>|null} [options.absentSeats=null]
 * @param {Object<String, String>|null} [options.seatPresence=null]
 * @param {Map|Object|null} [options.reviewLoad=null]
 * @param {Object<String, Number>|null} [options.routineWeights=null]
 * @param {Object|null} [options.githubRoutedSeats=DEFAULT_GITHUB_ROUTED_REVIEW_SEATS]
 * @param {Number} [options.now=Date.now()]
 * @returns {{seat: String|null, reason: 'no-eligible-seat'|null, candidates: String[]}}
 */
export function selectRoutineReviewSeat({
    row,
    kind,
    roster            = [],
    routeOf           = () => 'unknown',
    exclude           = [],
    sameLab           = [],
    reservedSeats     = null,
    exhaustedUntil    = null,
    absentSeats       = null,
    seatPresence      = null,
    reviewLoad        = null,
    routineWeights    = null,
    githubRoutedSeats = DEFAULT_GITHUB_ROUTED_REVIEW_SEATS,
    now               = Date.now()
} = {}) {
    const
        candidatesRoster    = Array.isArray(roster) ? roster : [],
        githubSeats         = normalizeGithubRoutedSeats(githubRoutedSeats),
        excludedSet         = new Set(exclude ?? []),
        sameLabSet          = new Set(sameLab ?? []),
        absentSet           = absentSeats instanceof Set ? absentSeats : new Set(absentSeats ?? []),
        hasExplicitPresence = seatPresence !== null && seatPresence !== undefined &&
            typeof seatPresence === 'object' && !Array.isArray(seatPresence),
        weightOf            = seat => {
            const raw = routineWeights && Object.hasOwn(routineWeights, seat)
                ? routineWeights[seat]
                : (Object.hasOwn(githubSeats, seat)
                    ? githubSeats[seat].weight
                    : (Object.hasOwn(DEFAULT_ROUTINE_REVIEW_WEIGHTS, seat) ? DEFAULT_ROUTINE_REVIEW_WEIGHTS[seat] : 1));
            return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0
        },
        loadOf              = seat => {
            const raw = reviewLoad instanceof Map
                ? reviewLoad.get(seat)?.open
                : (reviewLoad && typeof reviewLoad === 'object' && Object.hasOwn(reviewLoad, seat)
                    ? (typeof reviewLoad[seat] === 'object' ? reviewLoad[seat]?.open : reviewLoad[seat])
                    : 0);
            return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
        },
        seen          = new Set(),
        activeTier    = [],
        reachableTier = [],
        generalTier   = [];

    for (const seat of candidatesRoster) {
        if (typeof seat !== 'string' || !seat.startsWith('@') || seat.length <= 1 || seen.has(seat)) continue;
        seen.add(seat);
        if (excludedSet.has(seat) || sameLabSet.has(seat) || isReservedRoutineSeat(seat, reservedSeats)) continue;
        if (absentSet.has(seat)) continue;
        if (exhaustedUntil && Object.hasOwn(exhaustedUntil, seat) && exhaustedUntil[seat] > now) continue;
        const effectiveRoute = Object.hasOwn(githubSeats, seat) ? 'unknown' : routeOf(seat);
        if (effectiveRoute === 'unreachable') continue;
        if (weightOf(seat) <= 0) continue;

        if (hasExplicitPresence) {
            const tier = Object.hasOwn(seatPresence, seat) ? seatPresence[seat] : 'unknown';
            if (tier === 'active') activeTier.push(seat);
            else if (tier === 'reachable') reachableTier.push(seat)
        } else {
            generalTier.push(seat)
        }
    }

    const tier = hasExplicitPresence
        ? (activeTier.length ? activeTier : reachableTier)
        : generalTier;

    if (!tier.length) {
        return {seat: null, reason: 'no-eligible-seat', candidates: []}
    }

    const
        minLoad        = Math.min(...tier.map(loadOf)),
        tiedCandidates = tier.filter(seat => loadOf(seat) === minLoad),
        weights        = tiedCandidates.map(weightOf),
        allInteger     = weights.every(Number.isInteger),
        slots          = weights.map(weight => allInteger ? weight : Math.max(1, Math.round(weight * 100))),
        totalSlots     = slots.reduce((sum, count) => sum + count, 0),
        digest         = createHash('sha256').update(JSON.stringify([row?.repo, row?.number, row?.head, kind])).digest();
    let pick = digest.readUInt32BE(0) % totalSlots;

    for (let index = 0; index < tiedCandidates.length; index++) {
        if (pick < slots[index]) {
            return {seat: tiedCandidates[index], reason: null, candidates: tiedCandidates}
        }
        pick -= slots[index]
    }

    return {seat: tiedCandidates[0], reason: null, candidates: tiedCandidates}
}

/**
 * @summary A source identity that can bind a wake, without shortening its head.
 * @param {Object} row
 * @returns {Boolean}
 * @private
 */
function hasIdentity(row) {
    return typeof row?.repo === 'string' && row.repo.length > 0 &&
        Number.isInteger(row.number) && row.number > 0 &&
        row.key === `${row.repo}#${row.number}` && typeof row.head === 'string' && row.head.length > 0
}

/** @summary Copies normalized coverage diagnostics; legacy rows get no invented specific missing read. */
function ciIncompleteReadsOf(row) {
    const reads = row.ciRepairIncompleteReads;
    if (isOpenWorkCiIncompleteReads(reads)) return [...reads];
    if (Array.isArray(reads) && reads.length === 0) return [];
    return incompleteRow(row) ? ['legacy-coverage'] : [];
}

/**
 * @summary One stable task identity and its action-specific payload.
 * @param {Object} row
 * @param {String} seat
 * @param {String} role
 * @param {String} kind
 * @param {String} episode The first observation of the open action, or the terminal observation id.
 * @param {String|null} [holder=null] An escalation's holder, part of its identity: two holders are two tasks.
 * @param {Object|null} [ciRepair=null] Outside repair's current evidence and actionable classification.
 * @param {String|null} [requestReviewer=null] GitHub-routed reviewer `@identity` requested via relay carrier.
 * @returns {Object}
 * @private
 */
function wakeOf(row, seat, role, kind, episode, holder = null, ciRepair = null, requestReviewer = null) {
    return {
        key: JSON.stringify([row.repo, row.number, row.head, seat, kind, episode,
            ...(holder ? [holder] : []), ...(requestReviewer ? [requestReviewer] : [])]),
        to : seat, pr: row.key, repo: row.repo, number: row.number, head: row.head,
        role, kind, episode, reason: REASONS[kind],
        ...(holder ? {holder} : {}),
        ...(ciRepair ? {ciRepair} : {}),
        ...(requestReviewer ? {requestReviewer} : {})
    }
}

/**
 * @summary Plan eligible attempts, retaining skipped routes and refusing incomplete open-row evidence.
 * @param {Object} options
 * @param {Object} options.state The producer state, including snapshot, observation and transitions.
 * @param {Object|null} options.ledger Previous {pulse, holding, pendingMerges, baselines}; null starts a quiet baseline.
 *     `pendingMerges` holds skipped transition wakes: a merge's `post-merge` under its episode, each `unblocked` under its key, and each parent `closeout` under its key.
 * @param {Number} options.now Epoch milliseconds.
 * @param {Function} [options.routeOf] Native seat to reachable, unreachable or unknown; only unreachable skips.
 * @param {Array<String|Object>} [options.rotationSeats] Participating native seats (or pulse seat records) for rotation actions.
 * @param {Object<String, Number>|null} [options.exhaustedUntil=null] Native seat to the epoch milliseconds its plan
 *     resets (`capacityThrottleState.mjs#exhaustedUntilOf`). The rotation passes such a seat over until then, the way it
 *     passes an unreachable one. Work a seat holds as reviewer or author keeps routing through `routeOf` alone.
 * @param {String[]|null} [options.absentSeats=null] Native seats that show no sign they can act: dark, with no reachable
 *     wake. Absence is inferred, so it orders the rotation's pick rather than blocking it: such a seat is picked only
 *     when no other seat qualifies, and an admitted slot moves on from it once one does. Held work ignores it, except
 *     that an absent author's PR holds no place in the merge line ({@link mergeLineOf}).
 * @param {Object<String, 'active'|'reachable'|'inactive'>|null} [options.seatPresence=null] Known rotation presence tiers
 *     from verbose `who_is_online` (`rotationPresenceOf`): `'active'` (`online` / `idle`), `'reachable'` (`dark` with a
 *     reachable wake receiver), and `'inactive'` (`dark` non-`reachable`, `neverConnected`, `benched`). When present,
 *     rotation prioritizes `'active'` seats ahead of `'reachable'` cold wakes, and keeps both ahead of `'inactive'` /
 *     absent seats while preserving non-same-lab priority over same-lab fallback. `null` preserves the existing fallback.
 * @param {Boolean} [options.quiet=false] Baseline the observed actions without admitting sends.
 * @param {Object<String, {state: String, at: String|null}>|null} [options.deliveries=null] Delivery verdicts of admitted
 *     holder and ownerless rotation wakes, by the message id their slot recorded (`projectMessageDelivery`). Only
 *     `delivered` can certify silence ({@link HOLDER_SILENT_MS} for holders, {@link ROTATION_SILENT_MS} for ownerless
 *     rotation slots); any other verdict, or none, escalates or hands off nothing. Named-holder escalations keep
 *     absence-only handoff.
 * @param {Object<String,String>|null} [options.seatFamilies=null] Native seat to its model family, read with the route
 *     map. Without it no approval of a named outside PR counts, so a round that plans one reads it and plans again.
 * @param {Map|Object|null} [options.seatReviewLoad=null] Optional A2A review load map merged with snapshot open rows
 *     via {@link projectActiveReviewLoad} for WIP-first routine review selection.
 * @param {Object<String, Number>|null} [options.routineWeights=null] Optional per-seat weight overrides for routine
 *     community reviews (defaults to {@link DEFAULT_ROUTINE_REVIEW_WEIGHTS}).
 * @param {Iterable<String>|null} [options.reservedSeats=null] Reserved routine seats excluded from automatic routine
 *     review routing and unstarted self-requests (defaults to `@neo-fable*`).
 * @param {Object|null} [options.githubRoutedSeats=DEFAULT_GITHUB_ROUTED_REVIEW_SEATS] Optional GitHub-routed reviewer
 *     seats participating via GitHub activity availability and plane-reachable relay wakes.
 * @returns {{wakes: Object[], ledger: Object|null}} Inputs are never mutated.
 */
export function planOpenWorkWakes({state, ledger, now, routeOf = () => 'unknown', rotationSeats, exhaustedUntil = null, absentSeats = null, seatPresence = null, seatReviewLoad = null, routineWeights = null, reservedSeats = null, githubRoutedSeats = DEFAULT_GITHUB_ROUTED_REVIEW_SEATS, quiet = false, deliveries = null, seatFamilies = null}) {
    const
        wakes   = [],
        holding = Object.fromEntries(Object.entries(ledger?.holding ?? {}).map(([key, entry]) =>
            [key, quiet && entry.status === 'pending' ? {...entry, status: 'baseline'} : entry])),
        pendingMerges = quiet ? {} : {...(ledger?.pendingMerges ?? {})},
        baselines     = {...(ledger?.baselines ?? {})},
        previousPulse = ledger?.pulse ? Date.parse(ledger.pulse) : -Infinity,
        pulse         = Date.parse(state?.observedAt),
        baseline      = !ledger || quiet;

    if (!state?.snapshot?.rows || !['complete', 'partial'].includes(state.coverage) ||
        openWorkFreshness(state.observedAt, {now}) !== 'ok' || pulse < previousPulse) {
        return {wakes, ledger: ledger ?? null}
    }

    const
        decided               = new Set(),
        current               = new Set(),
        ended                 = new Set(),
        native                = seat => typeof seat === 'string' && seat.startsWith('@') && seat.length > 1,
        githubSeats           = normalizeGithubRoutedSeats(githubRoutedSeats),
        githubSeatIds         = Object.keys(githubSeats),
        effectiveSeatFamilies = {...githubSeatFamiliesOf(githubSeats), ...(seatFamilies ?? {})},
        roster                = [...new Set((Array.isArray(rotationSeats) ? rotationSeats : state?.pulses?.at(-1)?.seats ?? [])
            .filter(item => typeof item === 'string' ? native(item) : !item?.benched && native(item?.seat))
            .map(item => typeof item === 'string' ? item : item.seat))],
        activeGithubRoster    = githubSeatIds.filter(seat => {
            const weight = routineWeights && Object.hasOwn(routineWeights, seat) ? routineWeights[seat] : githubSeats[seat].weight;
            return typeof weight === 'number' && Number.isFinite(weight) && weight > 0
        }),
        routineRoster         = [...new Set([...roster, ...activeGithubRoster])],
        // A seat waiting for its plan to reset is unreachable for the rotation only; the roster and its offset stay whole
        rotationRoute         = seat => exhaustedUntil && Object.hasOwn(exhaustedUntil, seat) && exhaustedUntil[seat] > now
            ? 'unreachable' : routeOf(seat),
        absent                = new Set(Array.isArray(absentSeats) ? absentSeats : []),
        hasExplicitPresence   = seatPresence !== null && seatPresence !== undefined &&
            typeof seatPresence === 'object' && !Array.isArray(seatPresence),
        hasPresence           = hasExplicitPresence && Object.keys(seatPresence).length > 0,
        githubAvailability    = deriveGithubSeatAvailability(state.snapshot.rows, {githubRoutedSeats: githubSeats, now}),
        inactiveGithubSeats   = Object.entries(githubAvailability).filter(([, tier]) => tier !== 'active').map(([seat]) => seat),
        routineSeatPresence   = hasPresence
            ? Object.assign({...seatPresence}, Object.fromEntries(Object.entries(githubAvailability).map(([seat, tier]) =>
                [seat, seatPresence[seat] === 'inactive' ? 'inactive' : tier])))
            : null,
        // An admitted wake the receiver recorded `delivered` at least `thresholdMs` ago
        silent                = ({messageId}, thresholdMs = HOLDER_SILENT_MS) => {
            const verdict = deliveries && typeof messageId === 'string' && Object.hasOwn(deliveries, messageId) ? deliveries[messageId] : null;

            return verdict?.state === 'delivered' && now - Date.parse(verdict.at) >= thresholdMs
        },
        rotationSlot          = (row, kind, holder) => JSON.stringify([row.repo, row.number, row.head, 'rotation', kind, ...(holder ? [holder] : [])]),
        activeReviewLoad      = projectActiveReviewLoad(Object.values(state.snapshot.rows), {
            a2aLoad          : seatReviewLoad,
            seatFamilies     : effectiveSeatFamilies,
            githubRoutedSeats: githubSeats,
            now,
            staleAfterMs     : STALE_AFTER_MS
        }),
        matchesSeatReviewer   = (seat, id) => {
            if (typeof id !== 'string') return false;
            const lower = id.toLowerCase();
            if (lower === seat.toLowerCase()) return true;
            const cfg = githubSeats[seat];
            return Boolean(cfg && (lower === `@${cfg.login}` || lower === `login:${cfg.login}`))
        },
        // When GitHub last recorded a review request to the seat; NaN while its history cannot be read to the end
        askedAt               = (row, seat) => {
            const
                {events, historyCoverage} = row.reviewRecords ?? {},
                times                     = (historyCoverage !== 'unavailable' && Array.isArray(events) ? events : [])
                    .filter(event => event?.kind === 'requested' && event.reviewer?.login?.toLowerCase() === githubSeats[seat].login)
                    .map(event => Date.parse(event.at));

            return times.length ? Math.max(...times) : NaN
        },
        recordHandedOutLoad   = (seat, row) => {
            if (!native(seat) || !row) return;
            const
                rowRepo  = typeof row.repo === 'string' && row.repo ? row.repo : null,
                rowKey   = row.key ?? `${rowRepo ?? ''}#${row.number}`,
                existing = activeReviewLoad.get(seat);
            if (existing) {
                if (existing.items.some(item => (item.key ?? `${item.repo ?? ''}#${item.pr}`) === rowKey)) return;
                existing.open += 1;
                existing.active += 1;
                existing.items.push({repo: rowRepo, pr: row.number, key: rowKey, head: row.head, state: 'handed-out'})
            } else {
                activeReviewLoad.set(seat, {
                    open       : 1,
                    active     : 1,
                    begun      : 0,
                    changedHead: 0,
                    items      : [{repo: rowRepo, pr: row.number, key: rowKey, head: row.head, state: 'handed-out'}]
                })
            }
        };

    for (const entry of Object.values(holding)) {
        if (entry?.status !== 'admitted' || entry.wake?.role !== 'rotation' ||
            !ROUTINE_COMMUNITY_REVIEW_KINDS.includes(entry.wake.kind)) continue;
        const row = state.snapshot.rows[entry.wake.pr];
        if (!row || row.draft || row.head !== entry.wake.head || openWorkFreshness(row.observedAt, {now}) !== 'ok') continue;
        const loadedSeat = entry.wake.requestReviewer ?? entry.wake.to;
        const reviewed   = (Array.isArray(row.reviews) && row.reviews.some(r => r && !r.bot && r.onHead && matchesSeatReviewer(loadedSeat, r.reviewer))) ||
            (Array.isArray(row.opinions) && row.opinions.some(o => o && !o.bot && o.onHead && matchesSeatReviewer(loadedSeat, o.reviewer)));
        if (reviewed) continue;
        recordHandedOutLoad(loadedSeat, row)
    }

    /**
     * Holds one rotation-routed slot: an outside PR's action, an episode-bound rotation reply, or an escalation naming
     * the holder it never picks. An admitted slot stays admitted until its seat reads absent — or, for ownerless
     * rotation slots without a named holder, stays silent past {@link ROTATION_SILENT_MS} after a confirmed delivery —
     * the plane took its wake, and an unwoken seat qualifies; a quiet round baselines. When an explicit `episode` is
     * supplied (e.g. `respond-comment`), the slot resets on episode change, carries across head pushes while the
     * episode is unchanged, and keeps a baselined episode quiet until a new episode opens.
     */
    const rotate = (row, kind, holder = null, {episode: explicitEpisode = null, baseline: rowBaseline = false} = {}) => {
        const
            slot     = rotationSlot(row, kind, holder),
            admissionId = kind === 'approve-runs' || kind === 'triage-outside' ? row.contribution?.admissionId : null,
            previous = (explicitEpisode && holding[slot]?.wake?.episode !== explicitEpisode ||
                admissionId && holding[slot]?.admissionId && holding[slot].admissionId !== admissionId) ? undefined : holding[slot],
            settled  = explicitEpisode && !previous
                ? Object.values(holding).find(({wake}) =>
                    wake.pr === row.key && wake.role === 'rotation' && wake.kind === kind && wake.episode === explicitEpisode)
                : undefined,
            outsideRepair   = kind === 'repair-ci' && row.owner?.kind === 'outside',
            evidence        = outsideRepair ? ciRepairEvidenceOf(row) : null,
            classification  = outsideRepair ? activeCiRepairClassification(row) : null,
            knownKey        = evidence?.key ?? null,
            previousKey     = previous?.ciRepairEvidenceKey ?? previous?.wake?.ciRepair?.evidenceKey ?? null,
            hasRepairRecord = previous && (Object.hasOwn(previous, 'ciRepairEvidenceKey') || Object.hasOwn(previous.wake, 'ciRepair')),
            renewed         = outsideRepair && previous && knownKey &&
                (hasRepairRecord && knownKey !== previousKey || knownKey === previousKey &&
                    previous.ciRepairDisposition === 'content' && classification?.kind === 'mechanical'),
            carried         = settled ? {...settled, wake: wakeOf(row, settled.wake.to, 'rotation', kind, explicitEpisode, holder, null)} : undefined,
            prior           = renewed ? undefined : previous ?? carried,
            episode         = explicitEpisode ?? prior?.wake?.episode ?? state.observedAt,
            holdBaseline    = explicitEpisode ? rowBaseline : quiet,
            lastKey         = outsideRepair ? knownKey ?? previousKey : null,
            disposition     = classification?.kind ?? (knownKey && knownKey !== previousKey ? null : prior?.ciRepairDisposition),
            repairRecord    = outsideRepair ? {
                ...(lastKey ? {ciRepairEvidenceKey: lastKey} : {}),
                ...(lastKey && disposition ? {ciRepairDisposition: disposition} : {})
            } : {},
            incompleteReads = outsideRepair ? ciIncompleteReadsOf(row) : [],
            ciRepair        = outsideRepair ? {evidenceKey: knownKey, kind: classification?.kind === 'mechanical' ? 'mechanical' : 'unclassified',
                ...(incompleteReads.length ? {incompleteReads} : {})} : null,
            outsideContext  = row?.owner?.kind === 'outside'
                ? resolveOutsideAuthorContext({disclosedFamilies: row.disclosedFamilies, head: row.head, outsideRepair: row.outsideRepair, seatFamilies: effectiveSeatFamilies})
                : null,
            labs            = outsideContext?.authorFamilies.length ? outsideContext.authorFamilies : null,
            repairSeats     = kind === 'review' && outsideContext ? outsideContext.repairSeats : [],
            // A seat of a lab the PR names (or a content-repairing seat for review) never picks it while another seat answers
            sameLab         = [...new Set([
                ...repairSeats,
                ...(labs ? routineRoster.filter(seat => labs.includes(effectiveSeatFamilies[seat])) : [])
            ])],
            route           = holdBaseline ? () => 'unknown' : rotationRoute,
            active          = holdBaseline ? route : seat => absent.has(seat) || (hasPresence && seatPresence[seat] !== 'active') ? 'unreachable' : rotationRoute(seat),
            present         = holdBaseline ? route : seat => absent.has(seat) || (hasPresence && seatPresence[seat] !== 'active' && seatPresence[seat] !== 'reachable') ? 'unreachable' : rotationRoute(seat),
            keep            = [...(holder ? [holder] : []), ...repairSeats],
            // The seats this slot handed on from: a wake to one again would only repeat its first receipt
            woken                      = prior?.handedFrom ?? [],
            isRoutineCommunityReview   = row?.owner?.kind === 'outside' && ROUTINE_COMMUNITY_REVIEW_KINDS.includes(kind),
            isRoutineOutsideMaintainer = isEligibleOutsidePullRequest(row) && ROUTINE_OUTSIDE_MAINTAINER_KINDS.includes(kind),
            isReservedFilteredRotation = isRoutineCommunityReview || isRoutineOutsideMaintainer,
            pickRelayCarrier           = (skip = woken) => {
                const base = {
                    row, kind: `${kind}:relay`, roster, routeOf: rotationRoute,
                    exclude          : [...(holder ? [holder] : []), ...skip, ...githubSeatIds],
                    reservedSeats, exhaustedUntil, absentSeats: absent,
                    seatPresence     : hasPresence ? seatPresence : null,
                    reviewLoad       : activeReviewLoad,
                    routineWeights   : {},
                    githubRoutedSeats: {},
                    now
                };
                return selectRoutineReviewSeat({...base, sameLab}).seat ??
                    (sameLab.length ? selectRoutineReviewSeat({...base, sameLab: []}).seat : null)
            },
            pickRoutineAssignment      = (skip = woken) => {
                const target = selectRoutineReviewSeat({
                    row, kind, roster: routineRoster, routeOf: rotationRoute,
                    exclude          : [...keep, ...skip, ...inactiveGithubSeats],
                    sameLab, reservedSeats, exhaustedUntil, absentSeats: absent,
                    seatPresence     : routineSeatPresence,
                    reviewLoad       : activeReviewLoad,
                    routineWeights,
                    githubRoutedSeats: githubSeats,
                    now
                }).seat;
                if (!target) return null;
                if (!Object.hasOwn(githubSeats, target)) return {to: target, requestReviewer: null};
                const carrier = pickRelayCarrier(skip);
                return carrier ? {to: carrier, requestReviewer: target} : null
            },
            pickRoutineOutsideMaintainer = (skip = woken) => {
                const seat = selectRoutineReviewSeat({
                    row, kind, roster, routeOf: rotationRoute,
                    exclude: [...keep, ...skip, ...githubSeatIds],
                    sameLab: [],
                    reservedSeats, exhaustedUntil, absentSeats: absent,
                    seatPresence     : hasPresence ? seatPresence : null,
                    reviewLoad       : null,
                    routineWeights   : {},
                    githubRoutedSeats: {},
                    now
                }).seat;
                return seat ? {to: seat, requestReviewer: null} : null
            },
            // Prefer non-same-lab active seats, then non-same-lab dark-but-reachable seats (preserving cold wakes
            // ahead of same-lab fallback), then same-lab present seats, then the full roster only when none qualifies
            pickTier                 = (byRoute, skip = woken, excludeLabs = sameLab) =>
                pickRotationSeat(row, kind, roster, byRoute, [...keep, ...skip, ...excludeLabs]),
            pickPresent              = (skip = woken) =>
                pickTier(active, skip) ??
                pickTier(present, skip) ??
                (sameLab.length ? pickTier(active, skip, []) ?? pickTier(present, skip, []) : null),
            pickFallback             = (skip = woken) =>
                pickTier(route, skip) ??
                (sameLab.length ? pickTier(route, skip, []) : null),
            // A re-pick keeps the slot's failed submissions counted, so a failing escalation stays bounded
            hold                     = (seat, status, requestReviewer = null) => {
                const handedFrom = prior?.attempts && prior.wake.to !== seat && !woken.includes(prior.wake.to) ? [...woken, prior.wake.to] : woken;

                return holding[slot] = {wake: wakeOf(row, seat, 'rotation', kind, episode, holder, ciRepair, requestReviewer), status,
                    ...repairRecord,
                    ...(admissionId ? {admissionId} : {}),
                    ...(prior?.attempts ? {attempts: prior.attempts} : {}),
                    ...(handedFrom.length ? {handedFrom} : {})}
            };

        current.add(slot);
        if (prior?.status === 'admitted') {
            // Only a wake the plane took hands on: a spent slot has no receipt, so its count stays the last word.
            // Delivery-certified silence handoff applies only to ownerless rotation; named-holder escalations keep absence-only handoff.
            const
                handedFrom = [...woken, prior.wake.to],
                handoff    = !quiet && prior.messageId && (absent.has(prior.wake.to) || !holder && silent(prior, ROTATION_SILENT_MS)),
                next       = handoff
                    ? (isRoutineCommunityReview
                        ? pickRoutineAssignment(handedFrom)
                        : isRoutineOutsideMaintainer
                            ? pickRoutineOutsideMaintainer(handedFrom)
                            : (() => { const picked = pickPresent(handedFrom); return picked ? {to: picked, requestReviewer: null} : null })())
                    : null;

            if (next) {
                // A new recipient is a new wake, so its submissions count afresh
                holding[slot] = {
                    wake  : wakeOf(row, next.to, 'rotation', kind, episode, holder, ciRepair, next.requestReviewer),
                    status: 'admitted', ...repairRecord, ...(admissionId ? {admissionId} : {}), handedFrom
                };
                wakes.push(holding[slot].wake);
                if (isRoutineCommunityReview) recordHandedOutLoad(next.requestReviewer ?? next.to, row)
            } else if (outsideRepair) holding[slot] = {...prior, ...repairRecord};
            else if (carried) holding[slot] = prior;
            return;
        }

        if (explicitEpisode && prior?.status === 'baseline') {
            if (carried) holding[slot] = prior;
            return;
        }

        const assignment = isRoutineCommunityReview
            ? (holdBaseline ? null : pickRoutineAssignment())
            : isRoutineOutsideMaintainer
                ? (holdBaseline ? null : pickRoutineOutsideMaintainer())
                : (() => { const picked = pickPresent() ?? pickFallback(); return picked ? {to: picked, requestReviewer: null} : null })();

        if (assignment && !holdBaseline) {
            wakes.push(hold(assignment.to, 'admitted', assignment.requestReviewer).wake);
            if (isRoutineCommunityReview) recordHandedOutLoad(assignment.requestReviewer ?? assignment.to, row)
        } else {
            const placeholder = isReservedFilteredRotation
                ? (prior?.wake?.to && prior.wake.to !== holder && !isReservedRoutineSeat(prior.wake.to, reservedSeats) &&
                    !Object.hasOwn(githubSeats, prior.wake.to) ? prior.wake.to : '@rotation')
                : (assignment?.to ?? [prior?.wake?.to, ...roster, '@rotation'].find(item => item && item !== holder));
            hold(placeholder, holdBaseline ? 'baseline' : 'pending')
        }
    };

    /**
     * Holds one native seat's slot for an action on the row's head. An explicit episode binds the slot: when the
     * episode moves, the same seat owes the same kind again, and when only the head moves, the new head's slot keeps
     * what the episode already settled. A pending wake waits for its seat's route, and meanwhile the rotation hears
     * that it waits; it hears the same of an admitted wake the seat left unanswered {@link HOLDER_SILENT_MS} after
     * delivery. A notice asks nothing the rotation could take over, and neither does a draft its author keeps back.
     */
    const holdSeat = (row, seat, role, kind, rowBaseline, episode = null) => {
        const
            escalates = !NOTICE_KINDS.has(kind) && !(row.draft && kind === 'route-review'),
            slot      = JSON.stringify([row.repo, row.number, row.head, seat, kind]),
            prior     = episode && holding[slot]?.wake?.episode !== episode ? undefined : holding[slot],
            settled   = episode && Object.values(holding).find(({wake}) =>
                wake.pr === row.key && wake.to === seat && wake.kind === kind && wake.episode === episode),
            // A settled wake's receipt moves with it, or its delivered silence could never be read on the new head
            entry     = prior ?? {wake: wakeOf(row, seat, role, kind, episode ?? state.observedAt),
                status: settled?.status ?? (rowBaseline ? 'baseline' : 'pending'),
                ...(settled?.status === 'admitted' && settled.messageId ? {messageId: settled.messageId} : {})};

        current.add(slot);
        holding[slot] = entry;

        if (!rowBaseline && entry.status === 'pending') {
            if (routeOf(seat) !== 'unreachable') {
                holding[slot] = {...entry, status: 'admitted'};
                wakes.push(entry.wake)
            } else if (escalates) {
                rotate(row, 'holder-unreachable', seat)
            }
        } else if (entry.status === 'admitted' && escalates &&
            (silent(entry) || holding[rotationSlot(row, 'holder-silent', seat)]?.status === 'admitted')) {
            // The seat's wake arrived, and the action it asked for is still open. A sent escalation stays held
            // while it is, even through a round that could not read the delivery, so it is never sent twice.
            rotate(row, 'holder-silent', seat)
        }
    };

    /**
     * Keeps the {@link ONCE_PER_HEAD} slots of a head GitHub has no answer for yet, each with its escalations, and the
     * `route-review` of a head without CI. A review its seat has given on this head is answered, so a later request for
     * it is a new one.
     */
    const keepAsked = row => {
        for (const [slot, {wake}] of Object.entries(holding)) {
            if (wake.pr === row.key && wake.head === row.head &&
                (ONCE_PER_HEAD.has(wake.kind) || row.ci === null && wake.kind === 'route-review') &&
                !(wake.kind === 'review' && row.reviews.some(review => review.onHead && review.reviewer === wake.to))) {
                [slot, rotationSlot(row, 'holder-silent', wake.to), rotationSlot(row, 'holder-unreachable', wake.to)].forEach(key => current.add(key))
            }
        }
        githubSeatIds.filter(seat => !row.reviews.some(review => review.onHead && matchesSeatReviewer(seat, review.reviewer)))
            .forEach(seat => current.add(rotationSlot(row, 'holder-silent', seat)))
    };

    /**
     * Holds the reply an outside comment is owed. When no seat is engaged yet, an active `triage-outside` slot covers
     * turns up to its episode and pins later turns to its seat; without an active triage slot, an existing seat-held
     * reply stays held across holder transitions (avoiding drops or duplicate wakes) and an uncovered comment rides the
     * rotation bound to `responder.episode`.
     */
    const respond = (row, rowBaseline) => {
        const
            existing = Object.values(holding).find(({wake}) => wake.pr === row.key && wake.kind === 'respond-comment') ?? null,
            held     = existing?.wake.episode ?? null;

        let responder = responderOf(row, {held, reservedSeats, githubRoutedSeats: githubSeats});

        if (!responder || !REASONS[responder.kind]) return;

        let {role, ids} = responder;

        if (role === 'rotation') {
            const
                triageSlot = rotationSlot(row, 'triage-outside'),
                triage     = current.has(triageSlot) ? holding[triageSlot] : null;

            if (triage?.status === 'admitted' && native(triage.wake.to) && !triage.wake.requestReviewer) {
                const coveredEpisode = responder.episode;

                responder = responderOf(row, {held, since: triage.wake.episode, reservedSeats, githubRoutedSeats: githubSeats});

                if (!responder) {
                    if (existing && (existing.status === 'admitted' || existing.status === 'baseline') &&
                        Date.parse(coveredEpisode) <= Date.parse(existing.wake.episode)) {
                        const slot = existing.wake.role === 'rotation'
                            ? rotationSlot(row, existing.wake.kind)
                            : JSON.stringify([row.repo, row.number, row.head, existing.wake.to, existing.wake.kind]);

                        current.add(slot);
                        if (existing.wake.head !== row.head) {
                            holding[slot] = {
                                ...existing,
                                wake: wakeOf(row, existing.wake.to, existing.wake.role, existing.wake.kind, existing.wake.episode)
                            }
                        }
                    }
                    return
                }

                role = 'reviewer';
                ids  = [triage.wake.to]
            } else if (existing && existing.wake.role !== 'rotation' && native(existing.wake.to) &&
                (existing.status === 'admitted' || !isEligibleOutsidePullRequest(row) ||
                    (!isReservedRoutineSeat(existing.wake.to, reservedSeats) && !isGithubRoutedSeat(existing.wake.to, githubSeats))) &&
                Date.parse(responder.episode) <= Date.parse(existing.wake.episode)) {
                holdSeat(row, existing.wake.to, existing.wake.role, responder.kind, rowBaseline, existing.wake.episode);
                return
            } else {
                rotate(row, responder.kind, null, {episode: responder.episode, baseline: rowBaseline});
                return
            }
        }

        for (const seat of ids.filter(native)) holdSeat(row, seat, role, responder.kind, rowBaseline, responder.episode)
    };

    const line = mergeLineOf(Object.values(state.snapshot.rows), {seatFamilies, absentSeats, now, reservedSeats, githubRoutedSeats});

    for (const row of Object.values(state.snapshot.rows)) {
        if (!hasIdentity(row)) continue;

        const incomplete = incompleteRow(row);
        if (!decidableRow(row, now)) {
            if (baseline) baselines[row.key] = row.head;
            continue
        }

        const holder = holderOf(incomplete ? {...row, partial: true} : row, {seatFamilies, line, reservedSeats, githubRoutedSeats});

        if (holder.role === 'unknown') {
            if (baseline) baselines[row.key] = row.head;
            continue
        }

        const rowBaseline = baseline || baselines[row.key] === row.head;

        delete baselines[row.key];
        decided.add(row.key);

        if (incomplete) {
            for (const [slot, entry] of Object.entries(holding)) {
                if (entry.wake.pr === row.key && entry.wake.kind !== 'repair-ci') current.add(slot);
            }
        }

        // An admitted classifier's episode survives its content handback and unread evidence gaps.
        // Pending unsent work still retires; no Task state or automatic re-pick is invented here.
        const repairSlot = rotationSlot(row, 'repair-ci'), priorRepair = holding[repairSlot];
        if (row.ci === 'red' && isEligibleOutsidePullRequest(row) &&
            holder.role === 'author' && priorRepair?.status === 'admitted') {
            current.add(repairSlot);
            const classification = activeCiRepairClassification(row);
            if (classification?.kind === 'content') {
                holding[repairSlot] = {...priorRepair, ciRepairEvidenceKey: classification.evidenceKey, ciRepairDisposition: 'content'};
            }
        }

        if (holder.role === 'rotation' && REASONS[holder.kind]) {
            rotate(row, holder.kind)
        } else if (holder.role === 'author' && row.owner?.kind === 'unowned' && REASONS[holder.kind] && !NOTICE_KINDS.has(holder.kind)) {
            // The author owes the action, and no seat is the author: once per head, like any rotation action
            rotate(row, 'unowned')
        } else if (REASONS[holder.kind]) {
            const seats = holder.role === 'reviewer' ||
                holder.role === 'author' && row.owner?.kind === 'seat'
                ? holder.ids.filter(native) : [];

            for (const seat of seats) holdSeat(row, seat, holder.role, holder.kind, rowBaseline);
            // A GitHub-routed reviewer gets no wake whose silence could be read: the age of its request stands in for it
            for (const seat of holder.role === 'reviewer' && !rowBaseline ? githubSeatIds : []) {
                // A sent escalation stays held through a round that could not read the request, so it is never sent twice
                if (holder.ids.some(id => matchesSeatReviewer(seat, id)) && (now - askedAt(row, seat) >= HOLDER_SILENT_MS ||
                    holding[rotationSlot(row, 'holder-silent', seat)]?.status === 'admitted')) {
                    rotate(row, 'holder-silent', seat)
                }
            }
        } else if (holder.role === 'none' && (row.ci === 'pending' || !['CONFLICTING', 'MERGEABLE'].includes(row.mergeable) ||
            // a head without CI is settled by `mergeState`, which GitHub recomputes on its own
            row.ci === null && row.mergeState === 'UNKNOWN')) {
            keepAsked(row)
        }

        // A pause suspends an existing obligation. Do not spend the first opportunity
        // of a row that arrived paused, or discard the receipt of one already sent.
        if (row.contribution?.paused || row.contribution?.pausedSpeakers?.length) {
            for (const [slot, {wake}] of Object.entries(holding)) {
                if (wake.pr !== row.key) continue;
                if (wake.kind === 'respond-comment' || row.contribution.paused && wake.head === row.head &&
                    (wake.kind === 'approve-runs' || wake.kind === 'triage-outside')) current.add(slot)
            }
        }
        if (!incomplete) respond(row, rowBaseline)
    }

    for (const transition of state.transitions ?? []) {
        const observed = Date.parse(transition.pulse);

        if (!Number.isFinite(observed) || observed <= previousPulse || observed > pulse ||
            !hasIdentity(transition) || !['merged', 'closed'].includes(transition.kind)) continue;

        const open = state.snapshot.rows[transition.key];

        // A retained close may precede the currently observed reopening.
        if (!open || Date.parse(open.observedAt) <= observed) ended.add(transition.key);

        if (baseline || transition.kind !== 'merged' || transition.owner?.kind !== 'seat' ||
            !native(transition.owner.seat) || typeof transition.id !== 'string' || !transition.id) continue;

        pendingMerges[transition.id] ??= wakeOf(transition, transition.owner.seat, 'author', 'post-merge', transition.id)
    }

    for (const transition of state.transitions ?? []) {
        const resolved = Date.parse(transition.unblock?.at);

        if (baseline || transition.kind !== 'merged' || !Array.isArray(transition.unblock?.issues) || !hasIdentity(transition) ||
            !(resolved > previousPulse && resolved <= pulse) || typeof transition.id !== 'string' || !transition.id) continue;

        for (const {issue, seats} of transition.unblock.issues) {
            for (const seat of (Array.isArray(seats) ? seats : []).filter(native)) {
                const wake = {...wakeOf(transition, seat, 'assignee', 'unblocked', unblockedEpisodeOf(transition.id, issue)), unblocks: issue};

                pendingMerges[wake.key] ??= wake
            }
        }
    }

    for (const [id, wake] of Object.entries(pendingMerges)) {
        if (wake.kind === 'closeout' && state.snapshot.openSubs && Object.hasOwn(state.snapshot.openSubs, wake.pr)) {
            delete pendingMerges[id]
        }
    }

    for (const transition of state.transitions ?? []) {
        const observed = Date.parse(transition.pulse);

        if (baseline || transition.kind !== 'closeout' || !(observed > previousPulse && observed <= pulse) ||
            typeof transition.repo !== 'string' || !transition.repo ||
            !Number.isInteger(transition.number) || transition.number < 1 ||
            transition.key !== `${transition.repo}#${transition.number}` ||
            typeof transition.episode !== 'string' || !transition.episode ||
            state.snapshot.openSubs && Object.hasOwn(state.snapshot.openSubs, transition.key)) continue;

        const role = transition.role === 'author' ? 'author' : 'assignee';

        for (const seat of (Array.isArray(transition.seats) ? transition.seats : []).filter(native)) {
            for (const [id, prior] of Object.entries(pendingMerges)) {
                if (prior.kind === 'closeout' && prior.pr === transition.key && prior.to === seat && prior.episode !== transition.episode) {
                    delete pendingMerges[id]
                }
            }
            const wake = wakeOf({key: transition.key, repo: transition.repo, number: transition.number, head: null}, seat, role, 'closeout', transition.episode);

            pendingMerges[wake.key] ??= wake
        }
    }

    for (const [slot, entry] of Object.entries(holding)) {
        const pr = entry.wake.pr;

        if (ended.has(pr) || decided.has(pr) && !current.has(slot) ||
            !Object.hasOwn(state.snapshot.rows, pr) && (state.coverage === 'complete' || state.snapshot.closed?.[pr])) {
            delete holding[slot]
        }
    }

    for (const pr of Object.keys(baselines)) {
        if (ended.has(pr) || !Object.hasOwn(state.snapshot.rows, pr) &&
            (state.coverage === 'complete' || state.snapshot.closed?.[pr])) delete baselines[pr]
    }

    if (!baseline) {
        for (const [id, wake] of Object.entries(pendingMerges)) {
            if (routeOf(wake.to) === 'unreachable') continue;

            wakes.push(wake);
            delete pendingMerges[id]
        }
    }

    return {wakes, ledger: {pulse: state.observedAt, holding, pendingMerges, baselines}}
}

const
    QUOTA_HOUR_MS = 60 * 60 * 1000,
    OBSERVE_MS    = 24 * QUOTA_HOUR_MS,
    QUOTA_SHARE   = 0.2;

/**
 * @summary Validate every retained seat receipt, requiring successful reads for current participating seats.
 * @param {Object} seat
 * @param {Boolean} latest Whether this receipt names the current roster and its latest read capability.
 * @returns {String|null} A refusal, or null.
 * @private
 */
function seatReceiptFailure(seat, latest) {
    const
        count = value => Number.isInteger(value) && value >= 0,
        read  = value => value === null || value && typeof value.complete === 'boolean' && count(value.rows);

    if (!seat || typeof seat.seat !== 'string' || !/^@[a-z\d][a-z\d-]*$/i.test(seat.seat) ||
        typeof seat.benched !== 'boolean' || !['complete', 'partial', 'failed', 'credential-unread'].includes(seat.outcome) ||
        !read(seat.authored) || !read(seat.held) || !read(seat.terminal) ||
        seat.terminal !== null && typeof seat.terminal.required !== 'boolean') {
        return 'a pulse has malformed seat coverage'
    }

    if (latest && !seat.benched && (seat.outcome !== 'complete' ||
        seat.authored?.complete !== true || seat.held?.complete !== true ||
        !seat.terminal || seat.terminal.required && !seat.terminal.complete)) {
        return 'a participating seat has an incomplete or unsuccessful owed read'
    }

    return null
}

/**
 * @summary Validate one compact query receipt without inventing an issuer, reset window or missing cost.
 * @param {Object} quota
 * @param {Number} started
 * @param {Number} finished
 * @param {Number} pulseIndex Order within the retained observation history.
 * @returns {Object|null} The validated quota window, or null.
 * @private
 */
function quotaReceipt(quota, started, finished, pulseIndex) {
    const
        natural    = value => Number.isSafeInteger(value) && value >= 0,
        first      = Date.parse(quota?.firstAt),
        last       = Date.parse(quota?.lastAt),
        attempt    = Date.parse(quota?.firstAttemptAt ?? quota?.firstAt),
        reset      = quota?.resetAt === null ? null : Date.parse(quota?.resetAt),
        legacy     = quota?.reported === undefined,
        reported   = legacy || quota.reported,
        attributed = typeof quota?.viewerId === 'string' && !!quota.viewerId &&
            !/\s/.test(quota.viewerId) && Number.isFinite(reset) && natural(quota.limit) && quota.limit > 0,
        zeroCostFailedCalls = quota?.zeroCostFailedCalls ?? (quota?.cost === 0 ? quota.failed : 0);
    let apiBase;

    try {
        if (typeof quota?.apiBase !== 'string') return null;
        const url = new URL(quota.apiBase);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
        apiBase = url.href.replace(/\/+$/, '')
    } catch {
        return null
    }

    if (!natural(quota.cost) || typeof quota.unknown !== 'boolean' ||
        !natural(quota.calls) || quota.calls === 0 || !natural(quota.failed) || quota.failed > quota.calls ||
        typeof quota.firstAt !== 'string' || typeof quota.lastAt !== 'string' ||
        !Number.isFinite(first) || !Number.isFinite(last) || !Number.isFinite(attempt) ||
        attempt < started || first < attempt || last > finished || last < first ||
        quota.resetAt !== null && (typeof quota.resetAt !== 'string' || !Number.isFinite(reset)) ||
        quota.viewerId !== null && (typeof quota.viewerId !== 'string' || !quota.viewerId || /\s/.test(quota.viewerId)) ||
        quota.limit !== null && (!natural(quota.limit) || quota.limit === 0) ||
        quota.remaining != null && (!natural(quota.remaining) || attributed && quota.remaining > quota.limit) ||
        !natural(zeroCostFailedCalls) || zeroCostFailedCalls > quota.failed) return null;

    if (legacy) {
        if (!attributed || quota.unknown !== false) return null;
    } else if (typeof quota.reported !== 'boolean' || !/^[a-f\d]{64}$/.test(quota.queryHash ?? '') ||
        !natural(quota.firstOrdinal) || quota.firstOrdinal < 1 || !natural(quota.lastOrdinal) ||
        quota.lastOrdinal < quota.firstOrdinal || quota.lastOrdinal - quota.firstOrdinal + 1 < quota.calls ||
        ![0, quota.calls].includes(quota.failed) || quota.unknown !== (!attributed || !reported) ||
        reported && (!natural(quota.maxMeasuredCost) || quota.maxMeasuredCost > quota.cost || quota.maxMeasuredCost * quota.calls < quota.cost) ||
        !reported && (quota.cost !== 0 || quota.maxMeasuredCost !== null || quota.failed !== quota.calls || zeroCostFailedCalls !== 0)) return null;

    if (!attributed && quota.failed !== quota.calls) return null;

    return {
        apiBase, viewerId: quota.viewerId, attributed, reported, queryHash: quota.queryHash ?? null,
        key            : attributed ? JSON.stringify([apiBase, quota.viewerId, reset]) : null,
        start          : reset === null ? null : reset - QUOTA_HOUR_MS, reset, first: attempt, last,
        limit          : quota.limit, cost: quota.cost, calls: quota.calls, failed: quota.failed, zeroCostFailedCalls,
        maxMeasuredCost: legacy ? null : quota.maxMeasuredCost,
        order          : [pulseIndex, legacy ? null : quota.lastOrdinal],
        userTotal      : !legacy && attributed && reported && !quota.failed && quota.remaining != null
            ? {at: quota.lastAt, used: quota.limit - quota.remaining, remaining: quota.remaining, order: [pulseIndex, quota.lastOrdinal]} : null
    }
}

/** @summary Preserve uncertain within-pulse order for legacy aggregates; never let an older total cover a later call. */
function latestOrder(left, right) {
    if (!left || right[0] > left[0]) return right;
    if (right[0] < left[0]) return left;
    return [left[0], left[1] === null || right[1] === null ? null : Math.max(left[1], right[1])]
}

/** @summary A successful response covers its own call and every earlier ordered observer attempt. */
function coversOrder(success, latest) {
    return success[0] > latest[0] || success[0] === latest[0] && success[1] !== null && latest[1] !== null && success[1] >= latest[1]
}

/**
 * @summary Certify one operational-estimate window, retaining measured, estimated and unattributed charges separately.
 * A sample count never stands in for elapsed time. Prefix costs before the day's cutoff still belong
 * to an intersecting quota window, so its coverage must begin at or before that window's start.
 * A delayed receipt in the day also selects its returned issuer window, even if that window has ended.
 * Older pre-telemetry pulses are not evidence; a fresh version-one tail must establish the whole day.
 * Gaps owe no reads. The latest complete read proves each current participating seat's capability
 * within that window; earlier unsuccessful reads do not erase it, but all recorded costs still count.
 * @param {Object} state The producer state with ordered version-one pulse receipts.
 * @param {Object} options
 * @param {Number} options.now Epoch milliseconds.
 * @returns {{holds: Boolean, reason: String|null, certification?: Object}} A policy receipt, never a mathematical failed-cost bound or live enablement.
 */
export function wakeGateOf(state, {now}) {
    const refuse = reason => ({holds: false, reason});

    if (!Number.isFinite(now) || !state || !['complete', 'partial'].includes(state.coverage) ||
        openWorkFreshness(state.observedAt, {now}) !== 'ok') return refuse('the producer observation is not fresh');

    if (!Array.isArray(state.pulses) || !state.pulses.length) return refuse('no version-one observation history');

    const
        pulses = state.pulses.slice(state.pulses.findLastIndex(pulse => pulse?.telemetryVersion !== 1) + 1),
        end    = Date.parse(state.observedAt),
        start  = end - OBSERVE_MS,
        times  = pulses.map(pulse => Date.parse(pulse.at));

    if (!pulses.length || times.at(-1) !== end) return refuse('the latest telemetry does not represent the producer observation');
    if (!Number.isFinite(times[0]) || times[0] > start) return refuse('less than 24 elapsed hours of version-one observations');

    const quotas = new Map(), attempts = [], estimates = new Map();
    let   anchor = start;

    for (let index = 0; index < pulses.length; index++) {
        const
            pulse    = pulses[index],
            observed = times[index],
            finished = Date.parse(pulse.finishedAt);

        if (typeof pulse.at !== 'string' || typeof pulse.finishedAt !== 'string' ||
            !Number.isFinite(observed) || !Number.isFinite(finished) || observed > finished || finished > now ||
            index > 0 && (observed <= times[index - 1] || observed < Date.parse(pulses[index - 1].finishedAt)) ||
            !Number.isFinite(pulse.intervalMs) || pulse.intervalMs <= 0 ||
            !Array.isArray(pulse.quota) || !Array.isArray(pulse.seats) ||
            pulse.costUnknown != null && typeof pulse.costUnknown !== 'boolean') return refuse('malformed or unordered pulse telemetry');

        if (pulse.outside != null && (typeof pulse.outside !== 'object' || Array.isArray(pulse.outside) ||
            typeof pulse.outside.complete !== 'boolean' || !Number.isInteger(pulse.outside.rows) || pulse.outside.rows < 0)) {
            return refuse('a pulse has malformed seat coverage')
        }
        if (index === pulses.length - 1 && (!pulse.outside || pulse.outside.complete !== true)) {
            return refuse('the outside pull-request read is missing or incomplete')
        }

        const seen         = new Set();
        let   minimumCalls = 0, calls = 0, unpricedCalls = 0;

        for (const seat of pulse.seats) {
            const error = seatReceiptFailure(seat, index === pulses.length - 1);
            if (error) return refuse(error);
            if (seen.has(seat.seat)) return refuse('a pulse repeats a seat coverage identity');
            seen.add(seat.seat);
            minimumCalls += Math.max(
                Number(seat.authored !== null) + Number(seat.held !== null) +
                    Number(seat.terminal?.required === true && (seat.terminal.complete || seat.terminal.rows > 0)),
                Number(seat.outcome === 'failed')
            )
        }

        for (const receipt of pulse.quota) {
            const quota = quotaReceipt(receipt, observed, finished, index);
            if (!quota) return refuse('a query has missing, malformed or unknown quota evidence');
            calls += quota.calls;
            unpricedCalls += quota.reported ? 0 : quota.calls;
            attempts.push(quota);

            const metadata = OPEN_WORK_QUERY_COSTS.find(item => item.queryHash === quota.queryHash);
            if (metadata) {
                const key    = JSON.stringify([quota.apiBase, quota.queryHash]),
                    estimate = estimates.get(key) ?? {apiBase: quota.apiBase, ...metadata, maxMeasuredCost: null, reservePerCall: metadata.formulaCost};
                if (quota.reported && quota.maxMeasuredCost !== null) estimate.maxMeasuredCost = Math.max(estimate.maxMeasuredCost ?? 0, quota.maxMeasuredCost);
                estimate.reservePerCall = Math.max(1, estimate.formulaCost, estimate.maxMeasuredCost ?? 0);
                estimates.set(key, estimate)
            }

            if (!quota.attributed) continue;

            const bucket = quotas.get(quota.key);
            if (bucket && bucket.limit !== quota.limit) return refuse('one issuer quota window reports conflicting measured limits');
            const next = bucket ?? {apiBase: quota.apiBase, viewerId: quota.viewerId, reset: quota.reset,
                start         : quota.start, limit: quota.limit, measured: 0, estimated: 0, unattributed: 0,
                estimatedCalls: 0, unattributedCalls: 0, selected: false, latest: null, userTotal: null};
            next.measured += quota.reported ? quota.cost : 0;
            next.latest = latestOrder(next.latest, quota.order);
            next.selected ||= quota.last >= start || quota.reset > start && quota.start <= end;
            if (quota.userTotal && (!next.userTotal || coversOrder(quota.userTotal.order, next.userTotal.order))) next.userTotal = quota.userTotal;
            quotas.set(quota.key, next)
        }

        if (pulse.costUnknown != null && pulse.costUnknown !== (unpricedCalls > 0)) return refuse('a pulse has unknown query cost without classified attempts');
        if (calls < minimumCalls) return refuse('seat reads have no complete attributed query-cost receipts')
    }

    for (const attempt of attempts) {
        const estimate = estimates.get(JSON.stringify([attempt.apiBase, attempt.queryHash]));
        if (attempt.attributed) {
            const count = attempt.reported ? attempt.zeroCostFailedCalls : attempt.calls;
            if (!count) continue;
            if (!estimate) return refuse('pending: a failed query has no declared operational estimate');
            const bucket = quotas.get(attempt.key);
            bucket.estimated += count * estimate.reservePerCall;
            bucket.estimatedCalls += count;
        } else {
            const matches = [...quotas.values()].filter(bucket => bucket.apiBase === attempt.apiBase &&
                bucket.start <= attempt.last && bucket.reset > attempt.first && (bucket.selected || attempt.last >= start));
            if (!matches.length && attempt.last < start) continue;
            if (!estimate || !matches.length) return refuse('pending: unattributed attempts have no known endpoint window or query estimate');
            // A compact range may straddle a reset; charge its whole reserve to every intersecting window.
            const reserve = Math.max(attempt.cost, attempt.calls * estimate.reservePerCall);
            for (const bucket of matches) {
                bucket.unattributed += reserve;
                bucket.unattributedCalls += attempt.calls;
                bucket.latest = latestOrder(bucket.latest, attempt.order);
                bucket.selected = true;
            }
        }
    }

    const charged = [...quotas.values()].filter(bucket => bucket.selected);
    for (const bucket of charged) anchor = Math.min(anchor, bucket.start);

    const latestSeats = new Set(pulses.at(-1).seats.map(seat => seat.seat));
    if (!state.readers || typeof state.readers !== 'object' || Array.isArray(state.readers) ||
        Object.keys(state.readers).some(login => !latestSeats.has(`@${login}`))) {
        return refuse('the latest pulse does not cover the current producer readers')
    }

    const first = times.findLastIndex(time => time <= anchor);
    if (first < 0) return refuse(`the issuer quota window prefix is not retained: required start ${new Date(anchor).toISOString()} precedes ${pulses[0].at}`);

    if (openWorkFreshness(pulses.at(-1).finishedAt, {now}) !== 'ok') return refuse('the retained observation window is no longer fresh');

    const certified = [];
    for (const bucket of charged) {
        const total         = bucket.measured + bucket.estimated + bucket.unattributed,
            observedTotal   = bucket.userTotal && coversOrder(bucket.userTotal.order, bucket.latest) ? bucket.userTotal : null,
            withinUserTotal = observedTotal && observedTotal.used <= QUOTA_SHARE * bucket.limit;
        if (!withinUserTotal && total > QUOTA_SHARE * bucket.limit) return refuse('an issuer exceeded 20% under the declared operational-estimate policy');
        certified.push({apiBase: bucket.apiBase, viewerId: bucket.viewerId, resetAt: new Date(bucket.reset).toISOString(), limit: bucket.limit,
            measured      : bucket.measured, estimated: bucket.estimated, unattributed: bucket.unattributed,
            estimatedCalls: bucket.estimatedCalls, unattributedCalls: bucket.unattributedCalls,
            decision      : withinUserTotal ? 'reported-user-total' : 'operational-estimate',
            userTotal     : observedTotal ? {at: observedTotal.at, used: observedTotal.used, remaining: observedTotal.remaining} : null})
    }

    return {holds: true, reason: null, certification: {
        version  : 1, policy: 'open-work-operational-estimate-v1',
        window   : {start: new Date(start).toISOString(), end: new Date(end).toISOString(), retainedFrom: pulses[0].at},
        estimates: [...estimates.values()], buckets: certified
    }}
}

export default planOpenWorkWakes;
