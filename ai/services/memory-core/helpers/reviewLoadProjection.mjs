/**
 * @module ai/services/memory-core/helpers/reviewLoadProjection
 * @summary Pure derivation of per-reviewer open re-review loops from the plane-resident A2A
 * review-lifecycle trail.
 *
 * The swarm's review protocol makes the lifecycle pings mandatory, so the mailbox holds the
 * canonical record of who is holding what: a reviewer opens a loop with a `CHANGES_REQUESTED`
 * review-posted ping and retires it with their own later `APPROVED` one, and the author hands the
 * ball back with a re-review request addressed to the reviewer. The subject line is the protocol
 * surface — `relatedTickets` deliberately plays no part, because a review ping also lists the
 * TICKETS it resolves, and counting those would open phantom loops on issues nobody reviewed.
 *
 * The classifier is anchored on the FIRST bracket tag so that prose naming a disposition without
 * being one — a stale-approval warning quoting `APPROVED`, an author response quoting the
 * `CHANGES_REQUESTED` it answers — neither opens nor retires a loop. Messages whose subjects do not
 * follow the ping conventions are invisible to this derivation; the serving envelope declares that
 * blind class rather than pretending completeness.
 *
 * This helper performs no I/O, repair, configuration lookup, or mutation: callers pass already-read
 * message rows and receive the per-reviewer projection.
 */

import {isKnownModelFamily, resolveOutsideAuthorContext}           from '../../graph/outsideCommitRepair.mjs';
import {openWorkFreshness, UNAVAILABLE_AFTER_MS}                   from '../../fleet/openWorkFreshness.mjs';
import {DEFAULT_GITHUB_ROUTED_REVIEW_SEATS, githubSeatFamiliesOf}  from '../../fleet/openWorkHolder.mjs';

/**
 * The trail horizon: a loop whose latest movement is older than this ages out of the count. A
 * months-older open loop is a stale trail, not a live obligation — the envelope declares the
 * window rather than silently keeping or silently dropping it.
 * @type {Number}
 */
export const REVIEW_LOAD_TRAIL_HORIZON_MS = 30 * 24 * 60 * 60 * 1000;

const APPROVED_PATTERN   = /\bAPPROVED\b/i;
const CHANGES_PATTERN    = /\b(?:CHANGES_REQUESTED|REQUEST_CHANGES)\b/i;
const CLOSE_TAG_PATTERN  = /^(?:review-posted|APPROVED)\b/i;
const FIRST_TAG_PATTERN  = /^\s*\[([^\]]+)]/;
const OPEN_TAG_PATTERN   = /^(?:review-posted|CHANGES_REQUESTED|REQUEST_CHANGES)\b/i;
const PR_REF_PATTERN     = /\bPR\s*#(\d+)\b/gi;
const RETURN_TAG_PATTERN = /^(?:re-?review|review-response|author[- ]response)\b/i;

/**
 * @summary Native seat identity check (`@<handle>`).
 * @param {*} id
 * @returns {Boolean}
 * @private
 */
const isNativeSeat = id => typeof id === 'string' && id.startsWith('@') && id.length > 1;

/**
 * @summary Derives the per-reviewer re-review load from raw mailbox message rows.
 *
 * A loop `(reviewer, PR)` opens on the reviewer's `CHANGES_REQUESTED` ping and retires on their
 * own later `APPROVED` ping for the same PR — any later reviewer, any later round, only the same
 * identity closes what it opened. A fresh `CHANGES_REQUESTED` on an open loop re-arms it (the ball
 * is the author's again) and moves its clock. A re-review-class ping addressed TO the reviewer
 * marks the loop `returned`: the ball is provably back with its holder.
 *
 * @param {Object[]} messages Raw rows: `{from, to, subject, sentAt}` (missing fields skip a row).
 * @param {Object} [options]
 * @param {Number} [options.horizonMs=REVIEW_LOAD_TRAIL_HORIZON_MS] Trail window; older movement
 *     does not participate.
 * @param {Date|String|Number} [options.now=Date.now()] Clock source (unit-test seam).
 * @returns {Map<String, {open: Number, returned: Number, loops: Object[]}>} Reviewer identity →
 *     its load. `loops` rides oldest-first so the stalest obligation surfaces at the head. A
 *     reviewer with no open loops has NO map entry — the absent entry IS the zero.
 */
export function deriveReviewLoad(messages, {horizonMs = REVIEW_LOAD_TRAIL_HORIZON_MS, now = Date.now()} = {}) {
    const
        nowMs   = now instanceof Date ? now.getTime() : new Date(now).getTime(),
        floorMs = nowMs - horizonMs,
        loops   = new Map();

    const sorted = (Array.isArray(messages) ? messages : [])
        .slice()
        .sort((a, b) => new Date(a?.sentAt || 0).getTime() - new Date(b?.sentAt || 0).getTime());

    for (const message of sorted) {
        const {from, to, sentAt, subject} = message ?? {};

        if (!from || !subject || !sentAt) continue;

        const sentMs = new Date(sentAt).getTime();
        if (!Number.isFinite(sentMs) || sentMs < floorMs || sentMs > nowMs) continue;

        const refs = [...String(subject).matchAll(PR_REF_PATTERN)].map(match => Number(match[1]));
        if (refs.length === 0) continue;

        const firstTag = subject.match(FIRST_TAG_PATTERN)?.[1] ?? '';

        const
            approvedAt = subject.search(APPROVED_PATTERN),
            changesAt  = subject.search(CHANGES_PATTERN);

        // The disposition a subject IS beats the disposition it QUOTES: when both vocabularies
        // appear, the earlier mention carries the verdict — "APPROVED — all CHANGES_REQUESTED
        // items verified" retires the loop it names, it does not open one.
        if (changesAt > -1 && (approvedAt === -1 || changesAt < approvedAt) && OPEN_TAG_PATTERN.test(firstTag)) {
            for (const pr of refs) {
                loops.set(`${from}|${pr}`, {pr, returned: false, reviewer: from, since: new Date(sentMs).toISOString()});
            }
        } else if (approvedAt > -1 && CLOSE_TAG_PATTERN.test(firstTag)) {
            for (const pr of refs) {
                loops.delete(`${from}|${pr}`);
            }
        } else if (to && RETURN_TAG_PATTERN.test(firstTag)) {
            for (const pr of refs) {
                const loop = loops.get(`${to}|${pr}`);
                if (loop) loop.returned = true;
            }
        }
    }

    const byReviewer = new Map();

    for (const loop of loops.values()) {
        const list = byReviewer.get(loop.reviewer) ?? [];
        list.push(loop);
        byReviewer.set(loop.reviewer, list);
    }

    const result = new Map();

    for (const [reviewer, reviewerLoops] of byReviewer) {
        reviewerLoops.sort((a, b) => new Date(a.since).getTime() - new Date(b.since).getTime());

        result.set(reviewer, {
            loops   : reviewerLoops,
            open    : reviewerLoops.length,
            returned: reviewerLoops.filter(loop => loop.returned).length
        });
    }

    return result
}

/**
 * @summary Projects live per-seat active review load from open-work snapshot rows, optionally merged
 * with the plane's A2A review-lifecycle load (`who_is_online` verbose `{open, returned, loops}` or
 * terse `{[seat]: count}`).
 *
 * Ignores drafts, malformed rows, and stale rows when `now` and `staleAfterMs` are provided. Counts
 * active requested native reviews (`row.requested`) and preserves begun/changed-head obligations on
 * PRs not independently approved on their current head, while omitting unstarted reviewers removed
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
            hasEarlier                    = seat => nonBotReviews.some(r => !r.onHead && r.state !== 'DISMISSED' && r.state !== 'PENDING' && r.reviewer === seat) ||
                nonBotOpinions.some(o => !o.onHead && ['CHANGES_REQUESTED', 'APPROVED'].includes(o.state) && o.reviewer === seat),
            hasAny                        = seat => nonBotReviews.some(r => r.state !== 'DISMISSED' && r.state !== 'PENDING' && r.reviewer === seat) ||
                nonBotOpinions.some(o => ['CHANGES_REQUESTED', 'APPROVED'].includes(o.state) && o.reviewer === seat),
            addItem                       = (seat, item) => {
                let bucket = itemsBySeat.get(seat);
                if (!bucket) {
                    bucket = {items: [], seenRowKeys: new Set()};
                    itemsBySeat.set(seat, bucket)
                }
                if (bucket.seenRowKeys.has(rowKey)) return;
                bucket.seenRowKeys.add(rowKey);
                bucket.items.push(item)
            };

        for (const rawSeat of requested) {
            const seat = resolveReviewerSeat(rawSeat);
            if (!seat) continue;
            addItem(seat, {
                repo       : rowRepo,
                key        : rowKey,
                pr         : row.number,
                head       : row.head,
                state      : 'requested',
                begun      : hasAny(seat),
                changedHead: hasEarlier(seat) && !hasOnHead(seat),
                independent: isIndependent(seat)
            })
        }

        if (!approvedOnHead) {
            const earlierSeats = new Set();

            for (const opinion of nonBotOpinions) {
                if (!opinion.onHead && ['CHANGES_REQUESTED', 'APPROVED'].includes(opinion.state)) {
                    earlierSeats.add(opinion.reviewer)
                }
            }
            for (const review of nonBotReviews) {
                if (!review.onHead && review.state !== 'DISMISSED' && review.state !== 'PENDING') {
                    earlierSeats.add(review.reviewer)
                }
            }

            for (const seat of earlierSeats) {
                if (row.owner?.kind === 'seat' && row.owner.seat === seat) continue;
                if (hasOnHead(seat)) continue;
                addItem(seat, {
                    repo       : rowRepo,
                    key        : rowKey,
                    pr         : row.number,
                    head       : row.head,
                    state      : 'changed-head',
                    begun      : true,
                    changedHead: true,
                    independent: isIndependent(seat)
                })
            }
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
            items          = itemsBySeat.get(seat)?.items ?? [],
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
