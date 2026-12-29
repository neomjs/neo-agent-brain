/**
 * @module ai/services/fleet/fleetOpenWorkSource
 * @summary Each seat's open work, projected from the open-work producer's state: the pull requests it
 * owns (CI, verdict, mergeability) and the ones whose review is requested of it. Every row names who
 * holds its next action ({@link module:ai/services/fleet/openWorkHolder}), and `awaitingMerge` lists
 * the rows the operator holds, whoever owns them: a PR no seat owns is in no seat's lists.
 *
 * The envelope carries the producer's freshness, never this read's: `ok` within the stale bound after
 * the producer's last pulse, `stale` past it or after a failed pulse, and `unavailable` before any
 * pulse answered or once the last answer is too old to show. A partial pulse says so in `coverage`.
 * A stopped producer therefore reads stale, then unavailable, and never "no open work".
 *
 * Each row keeps its own age too: a row partial pulses carried without observing it is `stale` past
 * the stale bound, and past the unavailable bound it leaves the projection and is counted in
 * `unobserved`, never shown as current work.
 */

import {holderOf, mergeLineOf, operatorMergeVisibility}          from './openWorkHolder.mjs';
import {credentialRefusalOf}                                     from './seatGitIdentity.mjs';
import {openWorkFreshness, STALE_AFTER_MS, UNAVAILABLE_AFTER_MS} from './openWorkFreshness.mjs';
import {projectRunwaySummary}                                    from './openWorkRunway.mjs';

const UNVERIFIABLE_FAMILIES_REASON = 'seat model families unavailable — external cross-family approvals could not be verified';

/**
 * @summary The part of a row a holder acts on, with its title, when it was last observed and who holds
 * it. A row stored before the snapshot carried titles reads `null`.
 * @param {Object} row
 * @param {Boolean} stale
 * @param {{seatFamilies: Object<String,String>|null, line: Map<String,String>}} decide The seat families and the merge
 *     line the wake round decides with.
 * @returns {Object}
 * @private
 */
function summaryOf(row, stale, decide) {
    const {repo, number, title, head, ci, verdict, mergeable, draft, reviews, reviewRecords, observedAt, forge, forgeHost, url} = row;

    return {repo, number, title: title ?? null, head, ci, verdict, mergeable, draft, reviews: reviews ?? [],
        ...reviewRecords ? {reviewRecords} : {},
        ...forge ? {forge} : {},
        ...forgeHost ? {forgeHost} : {},
        ...url ? {url} : {},
        observedAt, stale, holder: holderOf(row, decide)}
}

/**
 * @summary Empty per-seat open-work projection entry.
 * @returns {{authored: Object[], reviewing: Object[], credentialRefusal: Object|null, tokenExpiresAt: String|null}}
 * @private
 */
function emptySeatWork() {
    return {authored: [], reviewing: [], credentialRefusal: null, tokenExpiresAt: null}
}

/**
 * @summary Project the producer's state into the per-seat envelope. Each `seats[id]` entry carries
 * `{authored, reviewing, credentialRefusal, tokenExpiresAt}`, creating an entry even when a seat holds
 * no open pull-request rows so a refused credential or expiring token is surfaced on `fleetOpenWork.seats[id]`.
 * When at least one merge-ready outside PR carries an independent on-head approval whose cross-family
 * status cannot be verified due to incomplete evidence (empty/unavailable `seatFamilies` OR a partially
 * seeded map missing that approver's binding, as distinct from a bound seat explicitly classified as
 * `'unknown'`), the row still enters `awaitingMerge` marked `familyVerification: 'unverifiable'` while
 * `holder` keeps the stricter autonomous decision and `coverage` downgrades from `'complete'` to
 * `'partial'` with an explicit `reason`.
 * @param {Object|null} state The producer's state.
 * @param {Object}   options
 * @param {Function} options.now `() → epoch ms`.
 * @param {Number}   [options.staleAfterMs]
 * @param {Number}   [options.unavailableAfterMs]
 * @param {Object<String,String>|null} [options.seatFamilies=null] Seat to model family, from the presence read: an
 *     outside PR that names a model reads approved only from a seat of a known other family, as in the wake round.
 * @param {String[]|Set<String>|null} [options.unclassifiedSeats=null] Bound seats explicitly carrying the `'unknown'`
 *     family sentinel (truly unclassified reviewers rather than incomplete evidence).
 * @param {String[]|null} [options.absentSeats=null] Seats the presence read shows no sign of acting: a row ahead in
 *     the merge line whose author is one of them holds no place, as in the wake round.
 * @returns {{state: 'ok'|'stale'|'unavailable', observedAt: String|null, coverage: String, reason: String|null,
 *     detail: String|null, unobserved: Number, seats: Object<String, {authored: Object[], reviewing: Object[], credentialRefusal: Object|null, tokenExpiresAt: String|null}>, awaitingMerge: Object[], waiting?: Object[]}}
 */
export function projectOpenWork(state, {now, staleAfterMs = STALE_AFTER_MS, unavailableAfterMs = UNAVAILABLE_AFTER_MS, seatFamilies = null, unclassifiedSeats = null, familyResolver = null, absentSeats = null}) {
    const
        time       = now(),
        rosterMaps = familyResolver && typeof familyResolver.toSeatFamilyMaps === 'function'
            ? familyResolver.toSeatFamilyMaps(time)
            : null,
        resolvedFamilies     = seatFamilies ?? rosterMaps?.seatFamilies ?? null,
        resolvedUnclassified = unclassifiedSeats ?? rosterMaps?.unclassifiedSeats ?? null,
        freshnessOf   = observedAt => openWorkFreshness(observedAt, {now: time, staleAfterMs, unavailableAfterMs}),
        freshness     = freshnessOf(state?.observedAt),
        seats         = {},
        awaitingMerge = [],
        waiting       = [],
        seat          = id => seats[id] ??= emptySeatWork();

    for (const [id, readState] of Object.entries(state?.seatReads ?? {})) {
        if (!id.startsWith('@') || !readState || typeof readState !== 'object') continue;
        if (freshnessOf(readState.observedAt ?? state?.observedAt) === 'unavailable') continue;

        const entry = seat(id);
        entry.credentialRefusal = readState.credentialRefusal
            ? credentialRefusalOf(readState.credentialRefusal, 'forge')
            : null;
        entry.tokenExpiresAt    = typeof readState.tokenExpiresAt === 'string' ? readState.tokenExpiresAt : null
    }

    if (freshness === 'unavailable') {
        const runway = state?.runway
            ? projectRunwaySummary(state.runway, {now: time, staleAfterMs, unavailableAfterMs, producerState: 'unavailable'})
            : undefined;

        return {
            state     : 'unavailable',
            observedAt: state?.observedAt ?? null,
            coverage  : 'unavailable',
            reason    : state?.reason ?? null,
            detail    : state?.detail ?? null,
            unobserved: 0,
            seats,
            awaitingMerge,
            ...(runway ? {runway} : {})
        }
    }

    const
        rows   = Object.values(state.snapshot?.rows ?? {}),
        decide = {seatFamilies: resolvedFamilies, line: mergeLineOf(rows, {seatFamilies: resolvedFamilies, absentSeats, now: time})};
    let familyVerificationDegraded = false,
        unobserved                 = 0;

    for (const row of rows) {
        const rowFreshness = freshnessOf(row.observedAt);

        if (rowFreshness === 'unavailable') {
            unobserved++;
            continue
        }

        const summary    = summaryOf(row, rowFreshness === 'stale', decide),
              visibility = operatorMergeVisibility(row, {holder: summary.holder, seatFamilies: resolvedFamilies, unclassifiedSeats: resolvedUnclassified});

        if (visibility.familyVerification === 'unverifiable') {
            familyVerificationDegraded = true
        }

        if (summary.holder.waiting) waiting.push(summary);
        row.owner?.seat && seat(row.owner.seat).authored.push(summary);
        row.requested.filter(id => id.startsWith('@')).forEach(id => seat(id).reviewing.push(summary));
        visibility.visible && awaitingMerge.push(
            visibility.familyVerification === 'unverifiable'
                ? {...summary, familyVerification: 'unverifiable'}
                : summary
        )
    }

    const
        projectedState = freshness === 'stale' || state.coverage === 'stale' ? 'stale' : 'ok',
        runway         = state?.runway
            ? projectRunwaySummary(state.runway, {now: time, staleAfterMs, unavailableAfterMs, producerState: projectedState})
            : undefined;

    return {
        state     : projectedState,
        observedAt: state.observedAt,
        coverage  : familyVerificationDegraded && state.coverage === 'complete' ? 'partial' : state.coverage,
        reason    : state.reason ?? (familyVerificationDegraded ? UNVERIFIABLE_FAMILIES_REASON : null),
        detail    : state.detail ?? null,
        unobserved,
        seats,
        awaitingMerge,
        ...(waiting.length ? {waiting} : {}),
        ...(runway ? {runway} : {})
    }
}

const GITHUB_ABSENT_REASONS = new Set([
    'no seat works on a GitHub repository',
    'no seat has a GitHub login'
]);

/**
 * @summary Merges per-seat open-work entries from a secondary forge projection (e.g. GitLab)
 * into a primary projection (GitHub) without mutating either input.
 * @param {Object} primarySeats
 * @param {Object} secondarySeats
 * @returns {Object}
 * @private
 */
function mergeSeatMaps(primarySeats, secondarySeats) {
    const merged = {};

    for (const [id, entry] of Object.entries(primarySeats ?? {})) {
        merged[id] = {
            authored         : [...entry.authored],
            reviewing        : [...entry.reviewing],
            credentialRefusal: entry.credentialRefusal ?? null,
            tokenExpiresAt   : entry.tokenExpiresAt ?? null
        }
    }

    for (const [id, entry] of Object.entries(secondarySeats ?? {})) {
        if (!merged[id]) {
            merged[id] = {
                authored         : [...entry.authored],
                reviewing        : [...entry.reviewing],
                credentialRefusal: entry.credentialRefusal ?? null,
                tokenExpiresAt   : entry.tokenExpiresAt ?? null
            };
            continue
        }

        merged[id].authored.push(...entry.authored);
        merged[id].reviewing.push(...entry.reviewing);
        merged[id].credentialRefusal ??= entry.credentialRefusal ?? null;
        merged[id].tokenExpiresAt    ??= entry.tokenExpiresAt ?? null
    }

    return merged
}

/**
 * @summary Picks the newer ISO observation instant from two timestamps.
 * @param {String|null} left
 * @param {String|null} right
 * @returns {String|null}
 * @private
 */
function newerIso(left, right) {
    if (!left)  return right ?? null;
    if (!right) return left;

    return Date.parse(right) > Date.parse(left) ? right : left
}

/**
 * @summary Composes the primary (GitHub) and secondary (GitLab) open-work projections. When the
 * secondary producer is inactive (zero GitLab seats registered), returns `primary` unchanged.
 * On a GitLab-only fleet (primary unavailable solely because no seat works on GitHub), returns
 * the GitLab projection directly without degrading its state or coverage.
 * @param {Object}      primary        GitHub projection from {@link projectOpenWork}.
 * @param {Object|null} secondaryState Raw state of the GitLab open-work producer.
 * @param {Object}      options        Projection options forwarded to {@link projectOpenWork}.
 * @returns {Object}
 */
export function mergeOpenWorkProjections(primary, secondaryState, options) {
    if (!secondaryState?.active) {
        return primary
    }

    const
        secondary    = projectOpenWork(secondaryState, options),
        githubAbsent = primary.state === 'unavailable' && Object.keys(primary.seats ?? {}).length === 0 &&
            (primary.reason === null || GITHUB_ABSENT_REASONS.has(primary.reason));

    if (githubAbsent) {
        return secondary
    }

    const
        seats         = mergeSeatMaps(primary.seats, secondary.seats),
        awaitingMerge = [...primary.awaitingMerge, ...secondary.awaitingMerge],
        unobserved    = (primary.unobserved ?? 0) + (secondary.unobserved ?? 0),
        reasons       = [primary.reason, secondary.reason].filter(Boolean);

    if (primary.state === 'unavailable' && secondary.state === 'unavailable') {
        return {
            state     : 'unavailable',
            observedAt: newerIso(primary.observedAt, secondary.observedAt),
            coverage  : 'unavailable',
            reason    : reasons.length ? reasons.join('; ') : null,
            detail    : primary.detail ?? secondary.detail ?? null,
            unobserved,
            seats,
            awaitingMerge,
            ...(primary.runway ? {runway: primary.runway} : {})
        }
    }

    const
        bothLive = primary.state !== 'unavailable' && secondary.state !== 'unavailable',
        state    = bothLive
            ? (primary.state === 'stale' || secondary.state === 'stale' ? 'stale' : 'ok')
            : (primary.state !== 'unavailable' ? primary.state : secondary.state),
        coverage = bothLive && primary.coverage === 'complete' && secondary.coverage === 'complete'
            ? 'complete'
            : 'partial';

    return {
        state,
        observedAt: newerIso(primary.observedAt, secondary.observedAt),
        coverage,
        reason    : reasons.length ? reasons.join('; ') : null,
        detail    : primary.detail ?? secondary.detail ?? null,
        unobserved,
        seats,
        awaitingMerge,
        ...(primary.waiting ? {waiting: primary.waiting} : {}),
        ...(primary.runway ? {runway: primary.runway} : {})
    }
}

/**
 * @summary The Fleet bridge's open-work source over one primary (GitHub) producer and an optional
 * secondary (GitLab) producer.
 * @param {Object}   options
 * @param {{getState: Function}} options.producer
 * @param {{getState: Function}|null} [options.gitlabProducer=null]
 * @param {Function} [options.now]
 * @param {Function} [options.seatFamilies] `() → Object<String,String>|null`, the seats' families at each read.
 * @param {Function} [options.absentSeats] `() → String[]|null`, the seats showing no sign of acting at each read.
 * @param {Number}   [options.staleAfterMs]
 * @param {Number}   [options.unavailableAfterMs]
 * @returns {{readOpenWork: Function}}
 */
export function createFleetOpenWorkSource({producer, gitlabProducer = null, now = () => Date.now(), seatFamilies = () => null, unclassifiedSeats = () => null, familyResolver = () => null, absentSeats = () => null, ...bounds}) {
    return {
        /**
         * @summary One seat's open work, or every seat's, under the producer's envelope. The
         * operator's `awaitingMerge` is answered either way.
         * @param {Object} [params]
         * @param {String} [params.seat] A seat id such as `@neo-opus-ada`.
         * @returns {Object}
         */
        readOpenWork({seat = null} = {}) {
            const
                options    = {now, ...bounds, seatFamilies: seatFamilies(), unclassifiedSeats: unclassifiedSeats(), familyResolver: familyResolver(), absentSeats: absentSeats()},
                primary    = projectOpenWork(producer.getState(), options),
                projection = gitlabProducer
                    ? mergeOpenWorkProjections(primary, gitlabProducer.getState(), options)
                    : primary;

            return seat
                ? {...projection, seats: {[seat]: projection.seats[seat] ?? emptySeatWork()}}
                : projection
        }
    }
}

export default createFleetOpenWorkSource;
