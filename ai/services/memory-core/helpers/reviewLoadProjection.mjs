/**
 * @module ai/services/memory-core/helpers/reviewLoadProjection
 * @summary Native review obligations from the Fleet's normalized PR snapshot. The roster counts
 * requests and standing changes. Routing also retains begun work across head changes.
 */

import {isKnownModelFamily, resolveOutsideAuthorContext}           from '../../graph/outsideCommitRepair.mjs';
import {openWorkFreshness, UNAVAILABLE_AFTER_MS}                   from '../../fleet/openWorkFreshness.mjs';
import {DEFAULT_GITHUB_ROUTED_REVIEW_SEATS, githubSeatFamiliesOf}  from '../../fleet/openWorkHolder.mjs';

/**
 * @summary Native seat identity check (`@<handle>`).
 * @param {*} id
 * @returns {Boolean}
 * @private
 */
const isNativeSeat = id => typeof id === 'string' && id.startsWith('@') && id.length > 1;

/**
 * @summary Combine current review requests with each reviewer's latest standing opinion on one PR.
 * A request that returns after a change request is still a single obligation. A historical review
 * alone cannot establish one. The caller owns repository identity, freshness and coverage.
 * @param {Object} row Normalized open-work row.
 * @param {Function} [resolve] Maps a provider reviewer to a registered seat.
 * @returns {Map} Native reviewer to request and standing-change evidence.
 */
export function reviewObligations(row, resolve = value => value) {
    const obligations = new Map();

    if (row.draft) return obligations;

    for (const id of row.requested ?? []) {
        const seat = resolve(id);

        if (isNativeSeat(seat)) obligations.set(seat, {requested: true, standing: false, since: null})
    }

    for (const opinion of row.opinions ?? []) {
        if (opinion?.state !== 'CHANGES_REQUESTED' || opinion.bot) continue;

        const seat = resolve(opinion.reviewer);

        if (isNativeSeat(seat) && seat !== row.owner?.seat) {
            obligations.set(seat, {requested: obligations.get(seat)?.requested ?? false, standing: true, since: opinion.at ?? null})
        }
    }

    return obligations
}

/**
 * @summary Projects active review load from open-work rows. An older plane may also supply
 * independently observed review pings. A new plane never echoes the Fleet's own copy into routing.
 *
 * Counts requests and standing changes once per seat and PR. Retains earlier work across a push
 * while the new head lacks independent approval, omitting unstarted reviewers removed
 * from `row.requested`. When `seatFamilies` is provided, marks repairing seats and author-family
 * seats `independent: false` and never lets a non-independent approval clear an open review need.
 *
 * @param {Object[]|Object<String, Object>} rows Open-work snapshot rows (array or record map).
 * @param {Object} [options]
 * @param {Map|Object|null} [options.a2aLoad=null] Optional A2A review load by native seat.
 * @param {Object<String, String>|null} [options.seatFamilies=null] Native seat to concrete model family.
 * @param {Object<String, {family?: String, login?: String}>|null} [options.githubRoutedSeats=DEFAULT_GITHUB_ROUTED_REVIEW_SEATS]
 *     GitHub-routed reviewer seats whose `login:<login>` aliases and families merge into load projection.
 * @param {Map<String, String>|Object<String, String>|null} [options.loginToSeat=null] Optional extra login-to-`@seat` alias map.
 * @param {Date|String|Number|null} [options.now=null] Clock source for stale-row filtering.
 * @param {Number|null} [options.staleAfterMs=null] Freshness bound matching `openWorkFreshness`.
 * @returns {Map<String, {open: Number, active: Number, begun: Number, changedHead: Number, items: Object[]}>}
 *     Native seat → active review load; absent entry indicates zero load.
 */
export function projectActiveReviewLoad(rows, {
    a2aLoad           = null,
    seatFamilies      = null,
    githubRoutedSeats = DEFAULT_GITHUB_ROUTED_REVIEW_SEATS,
    loginToSeat       = null,
    now               = null,
    staleAfterMs      = null
} = {}) {
    const
        hasFreshness          = now !== null && now !== undefined && staleAfterMs !== null && staleAfterMs !== undefined,
        nowMs                 = !hasFreshness ? NaN
            : now instanceof Date ? now.getTime()
                : typeof now === 'number' ? now : Date.parse(now),
        enforceFresh          = hasFreshness && Number.isFinite(nowMs) && Number.isFinite(staleAfterMs) && staleAfterMs >= 0,
        rowList               = Array.isArray(rows) ? rows : rows && typeof rows === 'object' ? Object.values(rows) : [],
        effectiveSeatFamilies = {...githubSeatFamiliesOf(githubRoutedSeats), ...(seatFamilies ?? {})},
        loginAliasMap         = new Map(),
        itemsBySeat           = new Map();

    if (githubRoutedSeats && typeof githubRoutedSeats === 'object' && !Array.isArray(githubRoutedSeats)) {
        for (const [seat, config] of Object.entries(githubRoutedSeats)) {
            if (!isNativeSeat(seat) || !config || typeof config !== 'object' || Array.isArray(config)) continue;
            const login = (typeof config.login === 'string' && config.login.trim() ? config.login.trim() : seat.slice(1)).toLowerCase();
            loginAliasMap.set(login, seat);
            loginAliasMap.set(seat.slice(1).toLowerCase(), seat)
        }
    }
    const extraAliases = loginToSeat instanceof Map
        ? [...loginToSeat.entries()]
        : loginToSeat && typeof loginToSeat === 'object' && !Array.isArray(loginToSeat)
            ? Object.entries(loginToSeat)
            : [];
    for (const [rawLogin, seat] of extraAliases) {
        if (typeof rawLogin !== 'string' || !isNativeSeat(seat)) continue;
        const cleaned = rawLogin.replace(/^(?:login:|@)/i, '').trim().toLowerCase();
        if (cleaned) loginAliasMap.set(cleaned, seat)
    }

    const resolveReviewerSeat = id => {
        if (typeof id !== 'string') return null;
        if (isNativeSeat(id)) {
            return loginAliasMap.get(id.slice(1).toLowerCase()) ?? id
        }
        if (id.toLowerCase().startsWith('login:')) {
            const login = id.slice(6).trim().toLowerCase();
            return login ? (loginAliasMap.get(login) ?? null) : null
        }
        return null
    };

    for (const row of rowList) {
        if (!row || typeof row !== 'object' || Array.isArray(row) || row.draft === true) continue;
        if (!Number.isInteger(row.number) || row.number < 1 || typeof row.head !== 'string' || !row.head) continue;
        if (enforceFresh && openWorkFreshness(row.observedAt, {
            now               : nowMs,
            staleAfterMs,
            unavailableAfterMs: Math.max(UNAVAILABLE_AFTER_MS, staleAfterMs)
        }) !== 'ok') continue;

        const
            requested      = Array.isArray(row.requested) ? row.requested : [],
            reviews        = Array.isArray(row.reviews) ? row.reviews : [],
            opinions       = Array.isArray(row.opinions) ? row.opinions : [],
            rowRepo        = typeof row.repo === 'string' && row.repo ? row.repo : null,
            rowKey         = `${rowRepo ?? ''}#${row.number}`,
            outsideContext = resolveOutsideAuthorContext({
                disclosedFamilies: row.disclosedFamilies,
                head             : row.head,
                outsideRepair    : row.outsideRepair,
                seatFamilies     : effectiveSeatFamilies
            }),
            repairSeatSet  = new Set(outsideContext.repairSeats),
            authorFamilies = new Set(outsideContext.authorFamilies);

        if (row.owner?.kind === 'seat' && isKnownModelFamily(effectiveSeatFamilies[row.owner.seat])) {
            authorFamilies.add(effectiveSeatFamilies[row.owner.seat])
        }

        if (!outsideContext.repairValid && row.outsideRepair && typeof row.outsideRepair === 'object' &&
            (!row.outsideRepair.head || row.outsideRepair.head === row.head) && Array.isArray(row.outsideRepair.repairSeats)) {
            for (const seat of row.outsideRepair.repairSeats) {
                if (isNativeSeat(seat)) {
                    repairSeatSet.add(seat);
                    if (isKnownModelFamily(effectiveSeatFamilies[seat])) {
                        authorFamilies.add(effectiveSeatFamilies[seat])
                    }
                }
            }
        }

        const
            isIndependent                 = seat => {
                if (row.owner?.kind === 'seat' && row.owner.seat === seat) return false;
                if (repairSeatSet.has(seat)) return false;
                if (authorFamilies.size > 0) {
                    const family = isKnownModelFamily(effectiveSeatFamilies[seat]) ? effectiveSeatFamilies[seat] : null;
                    if (family && authorFamilies.has(family)) return false
                }
                return true
            },
            nonBotReviews                 = reviews
                .filter(r => r && !r.bot)
                .map(r => ({...r, reviewer: resolveReviewerSeat(r.reviewer)}))
                .filter(r => r.reviewer),
            nonBotOpinions                = opinions
                .filter(o => o && !o.bot)
                .map(o => ({...o, reviewer: resolveReviewerSeat(o.reviewer)}))
                .filter(o => o.reviewer),
            isVerifiedIndependentApproval = opinion => {
                if (!opinion.onHead || opinion.state !== 'APPROVED') return false;
                if (!isIndependent(opinion.reviewer)) return false;
                if (authorFamilies.size > 0) {
                    const family = isKnownModelFamily(effectiveSeatFamilies[opinion.reviewer]) ? effectiveSeatFamilies[opinion.reviewer] : null;
                    return Boolean(family && !authorFamilies.has(family))
                }
                return true
            },
            approvedOnHead                = nonBotOpinions.some(isVerifiedIndependentApproval),
            hasOnHead                     = seat => nonBotReviews.some(r => r.onHead && r.reviewer === seat) ||
                nonBotOpinions.some(o => o.onHead && o.reviewer === seat),
            begun                         = [
                ...nonBotReviews.filter(r => r.state !== 'DISMISSED' && r.state !== 'PENDING'),
                ...nonBotOpinions.filter(o => ['CHANGES_REQUESTED', 'APPROVED'].includes(o.state))
            ],
            earlier                       = new Set(begun.filter(r => !r.onHead).map(r => r.reviewer)),
            obligations                   = reviewObligations({requested, opinions, owner: row.owner}, resolveReviewerSeat);

        // Routing retains a review begun on an older head even before the next request.
        if (!approvedOnHead) {
            for (const seat of earlier) {
                if (seat !== row.owner?.seat && !hasOnHead(seat) && !obligations.has(seat)) obligations.set(seat, null)
            }
        }

        for (const [seat, obligation] of obligations) {
            const bucket      = itemsBySeat.get(seat) ?? new Map(),
                  changedHead = earlier.has(seat) && !hasOnHead(seat);

            if (bucket.has(rowKey)) continue;
            bucket.set(rowKey, {
                repo : rowRepo,
                key  : rowKey,
                pr   : row.number,
                head : row.head,
                state: obligation?.requested ? 'requested' : changedHead ? 'changed-head' : 'changes-requested',
                begun: begun.some(r => r.reviewer === seat),
                changedHead,
                independent: isIndependent(seat)
            });
            itemsBySeat.set(seat, bucket)
        }
    }

    const
        a2aEntries = a2aLoad instanceof Map
            ? [...a2aLoad.entries()]
            : a2aLoad && typeof a2aLoad === 'object' && !Array.isArray(a2aLoad)
                ? Object.entries(a2aLoad)
                : [],
        a2aBySeat  = new Map();

    for (const [rawSeat, entry] of a2aEntries) {
        const seat = resolveReviewerSeat(rawSeat);
        if (seat) a2aBySeat.set(seat, entry)
    }

    const
        allSeats = new Set([...itemsBySeat.keys(), ...a2aBySeat.keys()]),
        result   = new Map();

    for (const seat of allSeats) {
        const
            items          = Array.from(itemsBySeat.get(seat)?.values() ?? []),
            countedKeys    = new Set(items.filter(item => item.repo).map(item => `${item.repo}#${item.pr}`)),
            countedBarePrs = new Set(items.map(item => item.pr)),
            a2aEntry       = a2aBySeat.get(seat);
        let open           = items.length;

        if (typeof a2aEntry === 'number' && Number.isInteger(a2aEntry) && a2aEntry >= 0) {
            open = Math.max(open, a2aEntry)
        } else if (a2aEntry && typeof a2aEntry === 'object' && !Array.isArray(a2aEntry)) {
            const loops = Array.isArray(a2aEntry.loops) ? a2aEntry.loops : null;
            if (loops && loops.length > 0) {
                const extraLoops = new Set();
                for (const loop of loops) {
                    const pr = Number(loop?.pr);
                    if (!Number.isInteger(pr) || pr <= 0) continue;
                    const loopRepo = typeof loop?.repo === 'string' && loop.repo ? loop.repo : null;
                    if (loopRepo) {
                        const loopKey = `${loopRepo}#${pr}`;
                        if (!countedKeys.has(loopKey)) extraLoops.add(`repo:${loopKey}`)
                    } else if (!countedBarePrs.has(pr)) {
                        extraLoops.add(`pr:${pr}`)
                    }
                }
                const reportedExcess = Number.isInteger(a2aEntry.open) && a2aEntry.open > loops.length
                    ? a2aEntry.open - loops.length
                    : 0;
                open = items.length + extraLoops.size + reportedExcess
            } else if (Number.isInteger(a2aEntry.open) && a2aEntry.open >= 0) {
                open = Math.max(open, a2aEntry.open)
            }
        }

        if (open === 0 && items.length === 0) continue;

        result.set(seat, {
            open,
            active     : items.length,
            begun      : items.filter(item => item.begun).length,
            changedHead: items.filter(item => item.changedHead).length,
            items
        })
    }

    return result
}
