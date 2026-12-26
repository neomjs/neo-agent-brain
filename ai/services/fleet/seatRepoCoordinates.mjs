import {REPO_FORGES, assertRepoSlug} from './deriveAgentRepoPath.mjs';
import {isOnInstance}                from './provisionAgentRepo.mjs';

/**
 * @module ai/services/fleet/seatRepoCoordinates
 * @summary Pure validation and forge-binding helpers for seat repository coordinates consumed by
 * {@link Neo.ai.services.fleet.FleetManager}. Refusals name only the violated rule, never raw
 * caller strings that could embed credentials.
 */

/**
 * @summary The one rule for a repository a seat clones: a slug that passes the checkout path's own rule
 * ({@link assertRepoSlug}), and a remote naming that repo — https, ssh or the SCP-like
 * `git@host:owner/repo`, with no embedded credentials and never a local source. A GitHub slug is exactly
 * `<owner>/<repo>` and, without a clone URL, is the GitHub URL of the slug. A GitLab slug may name nested
 * groups and must name its clone URL, because without a seat its host cannot be derived (a seat-aware verb
 * derives it first, {@link seatRepoEntry}); the entry records `forge: 'gitlab'`, while GitHub stays
 * unrecorded. A refusal names the rule, never the refused value: a
 * caller's string may be a URL with a credential in it, and an error message travels to logs and panes.
 * @param {Object} coordinates
 * @param {String} [coordinates.repoSlug] `owner/repo`, or `group/…/project` on GitLab.
 * @param {String} [coordinates.cloneUrl] A remote naming that repo.
 * @param {String} [coordinates.forge='github'] One of {@link REPO_FORGES}.
 * @param {String} caller For the error message.
 * @returns {{repoSlug: String, cloneUrl: String, forge?: String}}
 * @throws {Error} On an unknown forge, a malformed slug, a GitLab entry without a clone URL, a clone URL
 * that is not a plain string (a query, fragment or whitespace included), or one that is not a remote naming
 * the slug's repo.
 */
export function repoCoordinates({repoSlug, cloneUrl, forge = 'github'}, caller) {
    if (!REPO_FORGES.includes(forge)) {
        throw new Error(`${caller}: forge must be one of ${REPO_FORGES.join(', ')}.`)
    }

    let segments;

    try {
        segments = assertRepoSlug(repoSlug, caller)
    } catch {
        throw new Error(`${caller}: repoSlug must be '<owner>/<repo>' in lowercase seat segments (a GitLab slug may name nested groups), never a reserved owner.`)
    }

    if (forge === 'github' && segments.length !== 2) {
        throw new Error(`${caller}: repoSlug must be exactly '<owner>/<repo>' on GitHub.`)
    }

    if (forge !== 'github' && cloneUrl == null) {
        throw new Error(`${caller}: a ${forge} repository needs its clone URL, because its host cannot be derived.`)
    }

    if (cloneUrl != null && (typeof cloneUrl !== 'string' || /[?#\s]/.test(cloneUrl))) {
        throw new Error(`${caller}: the clone URL must be a plain remote string, with no query, fragment or whitespace.`)
    }

    const
        escaped = repoSlug.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'),
        remote  = new RegExp(`^(?:https://[^/@\\s]+/|ssh://(?:[\\w.-]+@)?[^/@\\s:]+(?::\\d+)?/|[\\w.-]+@[\\w.-]+:)${escaped}(?:\\.git)?$`, 'i'),
        repo    = {repoSlug, cloneUrl: cloneUrl ?? `https://github.com/${repoSlug}.git`, ...(forge === 'github' ? {} : {forge})};

    if (!remote.test(repo.cloneUrl)) {
        throw new Error(`${caller}: the clone URL must be an https, ssh or SCP-like remote naming ${repoSlug}, with no credentials and no local source.`)
    }

    return repo
}

/**
 * @summary A seat-aware verb's entry before {@link repoCoordinates}: one that names no clone URL takes the
 * seat's forge, and on a GitLab seat its clone URL is the slug on the seat's own instance (`forgeHost`).
 * An entry naming its clone URL, and every entry of a GitHub seat, passes unchanged.
 * @param {Object}      entry `{repoSlug, cloneUrl?, forge?}`.
 * @param {Object|null} seat  The seat's public definition.
 * @returns {Object} the entry {@link repoCoordinates} reads.
 */
export function seatRepoEntry(entry, seat) {
    const forge = entry.forge ?? seat?.forge;

    return entry.cloneUrl == null && forge === 'gitlab' && seat?.forge === 'gitlab' && typeof entry.repoSlug === 'string'
        ? {...entry, forge, cloneUrl: `${seat.forgeHost}/${entry.repoSlug}.git`}
        : entry
}

/**
 * @summary Refuse a working repository off the seat's forge. A seat's PAT is bound to one host (its
 * `forgeHost` on GitLab, github.com otherwise), so a working repository elsewhere could neither clone with
 * it nor reach the seat's workflow server. The reason is worded for the operator, who reads it in Accounts.
 * @param {{repoSlug: String, cloneUrl: String, forge?: String}} repo Coordinates {@link repoCoordinates} accepted.
 * @param {Object|null} seat The seat's public definition; none means there is nothing to set.
 * @param {String} caller For the error message.
 * @throws {Error}
 */
export function assertOnSeatForge(repo, seat, caller) {
    if (!seat) return;

    const forge = seat.forge ?? 'github';

    if ((repo.forge ?? 'github') !== forge) {
        throw new Error(`${caller}: this seat works on ${forge === 'gitlab' ? 'its GitLab instance' : 'GitHub'}, so its working repository must live there too.`)
    }

    if (forge === 'gitlab' && !isOnInstance(repo.cloneUrl, new URL(seat.forgeHost))) {
        throw new Error(`${caller}: this seat's working repository must live on its GitLab instance, ${seat.forgeHost}.`)
    }
}
