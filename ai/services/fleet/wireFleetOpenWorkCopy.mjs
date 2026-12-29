import {projectOpenWork}     from './fleetOpenWorkSource.mjs';
import {reviewObligations}   from '../memory-core/helpers/reviewLoadProjection.mjs';
import {fitsOpenWorkCopy}    from '../memory-core/openWorkCopyStore.mjs';

/**
 * @module ai/services/fleet/wireFleetOpenWorkCopy
 * @summary The host half of the plane's open-work copy. After each producer pulse it publishes every tracked seat's
 * open work (`publish_open_work_copy`), so a seat's wake digest reads it from the plane, not from GitHub.
 */

/**
 * @summary The row a digest names: the pull request, its CI and verdict, whether it is stale,
 * when it was last observed, and who holds it.
 * @param {Object} row One projected row.
 * @returns {Object}
 * @private
 */
function digestRowOf({repo, number, title, ci, verdict, stale, observedAt = null, holder}) {
    return {
        repo,
        number,
        title,
        ci,
        verdict,
        stale,
        observedAt: typeof observedAt === 'string' && Number.isFinite(Date.parse(observedAt)) ? observedAt : null,
        holder    : {role: holder?.role ?? null, kind: holder?.kind ?? null}
    }
}

/**
 * @summary Whether a pulse proved complete authored-PR observation for one seat, required before
 * absence from `authored` can distinguish a closed PR from an incomplete seat search.
 * @param {Object} state      The producer's state.
 * @param {Object} projection Result of `projectOpenWork(state, {now})`.
 * @param {String} seat       Canonical `@identity`.
 * @returns {Boolean}
 * @private
 */
function seatAuthoredComplete(state, projection, seat) {
    if (projection.coverage !== 'complete') return false;
    if (state.snapshot?.complete === false) return false;
    if (state.seatReads?.[seat]?.credentialRefusal) return false;

    const
        snapshot      = state.snapshot,
        missed        = Array.isArray(snapshot?.missed) ? snapshot.missed : [],
        missedSeatIds = new Set(missed.filter(entry => typeof entry === 'string' && entry.startsWith('@')));

    if (missedSeatIds.has(seat)) return false;

    const searches = snapshot?.searches;

    if (searches && typeof searches === 'object') {
        const
            norm             = value => typeof value === 'string' ? value.trim().toLowerCase() : '',
            seatLogins       = (searches.seatLogins ?? []).map(norm).filter(Boolean),
            authoredLogins   = new Set((searches.authoredLogins ?? []).map(norm).filter(Boolean)),
            terminalMissed   = new Set((searches.terminalIncompleteLogins ?? []).map(norm).filter(Boolean)),
            incompleteLogins = new Set(seatLogins.filter(login => !authoredLogins.has(login) || terminalMissed.has(login)));

        if (incompleteLogins.size > 0) {
            const knownLogins = new Set([
                norm(seat.slice(1)),
                ...Object.values(snapshot.rows ?? {})
                    .filter(row => row?.owner?.seat === seat)
                    .map(row => norm(row.owner?.login))
                    .filter(Boolean)
            ]);

            const
                provedComplete = [...knownLogins].some(login => authoredLogins.has(login) && !terminalMissed.has(login)),
                provedMissed   = [...knownLogins].some(login => incompleteLogins.has(login));

            if (!provedComplete || provedMissed) return false
        }
    }

    return true
}

/**
 * @summary Publish load only for a complete pulse. Carried rows and missing opinions cannot
 * prove a reviewer is free. The digest's reviewing list stays limited to actual requests.
 * @param {Object} state Fleet producer state.
 * @param {Object} projection Per-seat projection of that pulse.
 * @returns {Map|null} Bounded review facts by seat, or null without complete evidence.
 * @private
 */
function reviewEvidenceOf(state, projection) {
    const {snapshot, observedAt} = state;

    if (projection.state !== 'ok' || projection.coverage !== 'complete' || projection.unobserved ||
        !snapshot?.complete || !snapshot.rows || snapshot.missed?.length || snapshot.searches?.disputedHeads) return null;

    const bySeat = new Map();

    for (const row of Object.values(snapshot.rows)) {
        if (row.observedAt !== observedAt || row.headDisputed || !row.requestsComplete || !row.opinionsComplete ||
            !Array.isArray(row.requested) || !Array.isArray(row.opinions)) return null;

        for (const [seat, facts] of reviewObligations(row)) {
            const rows = bySeat.get(seat) ?? [];

            rows.push({repo: row.repo, number: row.number, ...facts});
            bySeat.set(seat, rows)
        }
    }

    return bySeat
}

/**
 * @summary The publication for one producer state: every seat the projection holds is tracked, each with its own rows.
 * A projection that is unavailable publishes nothing, so the plane's copy ages on its own.
 * @param {Object|null} state The producer's state.
 * @param {Object}   options
 * @param {Function} options.now `() → epoch ms`.
 * @param {Object|null} [options.seatFamilies] Known reviewer families from the pulse.
 * @param {String[]|null} [options.unclassifiedSeats] Seats explicitly bound to an unknown family.
 * @param {String[]|null} [options.absentSeats] Authors who cannot hold a place in the merge line.
 * @returns {Object|null} The `publish_open_work_copy` arguments, or null.
 */
export function openWorkPublicationOf(state, {now, seatFamilies, unclassifiedSeats, absentSeats}) {
    const projection = projectOpenWork(state, {now, seatFamilies, unclassifiedSeats, absentSeats});

    if (projection.state === 'unavailable') return null;

    const evidence = reviewEvidenceOf(state, projection);

    const publication = {
        observedAt: projection.observedAt,
        coverage  : projection.coverage,
        reason    : projection.reason,
        unobserved: projection.unobserved,
        tracked   : Object.keys(projection.seats),
        ...(projection.runway ? {runway: projection.runway} : {}),
        seats     : Object.fromEntries(Object.entries(projection.seats).map(([seat, work]) =>
            [seat, {
                authoredComplete: seatAuthoredComplete(state, projection, seat),
                authored        : work.authored.map(digestRowOf),
                reviewing       : work.reviewing.map(digestRowOf),
                ...(evidence && !work.credentialRefusal && state.seatReads?.[seat]?.observedAt === state.observedAt
                    && !state.snapshot.searches?.missedReviewers?.includes(seat)
                    ? {reviewEvidence: evidence.get(seat) ?? []} : {})
            }]))
    };

    // Optional evidence must never crowd out the digest or silently truncate an obligation.
    if (evidence && !fitsOpenWorkCopy(publication)) {
        for (const work of Object.values(publication.seats)) delete work.reviewEvidence
    }

    return publication
}

/**
 * @summary The pulse hook that publishes the copy. A failed publication leaves the plane's previous copy, which then
 * reads stale by its own observation; it is logged once per distinct failure and never fails the pulse.
 * @param {Object}   options
 * @param {Function} options.publish `args → Promise`: the plane client's `publish_open_work_copy` call.
 * @param {Function} [options.now]
 * @param {Object}   [options.log=console]
 * @returns {Function} `(state, projectionInputs) → Promise<void>`. The presence inputs stay on the host.
 */
export function wireFleetOpenWorkCopy({publish, now = () => Date.now(), log = console}) {
    let lastFailure = null;

    return async (state, projectionInputs) => {
        const publication = openWorkPublicationOf(state, {...projectionInputs, now});

        if (!publication) return;

        try {
            const {refused = []} = await publish(publication) ?? {};

            refused.length && log.warn(`[fleet] the open-work copy refused ${refused.map(entry => entry.seat).join(', ')}`);
            lastFailure = null
        } catch (error) {
            const failure = String(error?.message ?? error);

            failure !== lastFailure && log.warn(`[fleet] the open-work copy was not published: ${failure}`);
            lastFailure = failure
        }
    }
}
