import {isReservedRoutineSeat} from '../../fleet/openWorkHolder.mjs';

/**
 * @summary Find new routine invitations that would interrupt a reserved reviewer. Existing
 * review owners can finish their round even when the head has moved. Read history only for
 * reserved logins without an explicit assignment purpose.
 * @param {Object} options
 * @param {String} options.owner GitHub organization of the resolved target.
 * @param {String[]} options.reviewers Individual GitHub logins, without the leading @.
 * @param {String} [options.reviewPurpose] Purpose of an explicitly named expert read.
 * @param {Function} options.readReviewers Reads all submitted reviewer logins for this PR.
 * @returns {Promise<String[]>} New reserved requests that must not be sent.
 */
export async function reservedInvitations({owner, reviewers, reviewPurpose, readReviewers}) {
    if (owner.toLowerCase() !== 'neomjs' || (typeof reviewPurpose === 'string' && reviewPurpose.trim())) {
        return [];
    }

    const reserved = reviewers.filter(login => isReservedRoutineSeat('@' + login));

    if (!reserved.length) return [];

    const prior = new Set((await readReviewers()).trim().toLowerCase().split(/\s+/));

    return reserved.filter(login => !prior.has(login.toLowerCase()));
}

/**
 * @summary Reads the reviewer state GitHub actually seated out of a `requested_reviewers` REST response.
 *
 * The `POST`/`DELETE` `requested_reviewers` endpoints answer with the full pull-request object, whose
 * `requested_reviewers` / `requested_teams` arrays are the post-mutation truth. That makes the response
 * itself the verification channel — no follow-up read is needed, and none should be added: a second call
 * would open a window in which a concurrent change could make the read disagree with what this call did.
 *
 * Logins are lower-cased because GitHub treats them case-insensitively (a caller passing `Neo-GPT` is
 * seated as `neo-gpt`); comparing raw would report a seated reviewer as missing.
 *
 * @param {string} stdout Raw `gh api` stdout for the mutation.
 * @returns {{users: Set<string>, teams: Set<string>}|null} Seated logins/slugs, or `null` when the payload
 * does not carry the expected shape — an unverifiable result the caller must surface as a failure rather
 * than degrade into an echo of its own request.
 */
export function parseSeatedReviewerState(stdout) {
    let parsed;

    try {
        parsed = JSON.parse(stdout);
    } catch {
        return null;
    }

    const {requested_reviewers: users, requested_teams: teams} = parsed || {};

    // Both arrays must be present. A payload missing them proves nothing about who is seated, and
    // treating "absent" as "empty" would silently resurrect the false-success this guard exists to stop.
    if (!Array.isArray(users) || !Array.isArray(teams)) {
        return null;
    }

    return {
        users: new Set(users.map(user => user?.login?.toLowerCase()).filter(Boolean)),
        teams: new Set(teams.map(team => team?.slug?.toLowerCase()).filter(Boolean))
    };
}
