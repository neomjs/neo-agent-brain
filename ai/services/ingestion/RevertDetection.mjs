/**
 * @module ai/services/ingestion/RevertDetection
 * @summary Reads explicit Git revert targets for the PR Outcome Tracker. The caller owns history
 * traversal and deciding whether a later revert reapplies the change.
 */

// In a merge revert the second line names the retained parent. Require it without capturing it.
const REVERT_TRAILER = /^\s*This reverts commit ([0-9a-f]{7,40})(?:\.?|, reversing\r?\nchanges made to [0-9a-f]{7,40}\.)\s*$/gim;

/**
 * @summary Extracts ordinary and merge revert targets from complete trailer lines.
 * @param {String} commitMessage
 * @returns {String[]} Reverted SHAs in message order, lowercased. Empty for non-string input.
 */
export function parseRevertTrailer(commitMessage) {
    return typeof commitMessage === 'string'
        ? Array.from(commitMessage.matchAll(REVERT_TRAILER), ([, sha]) => sha.toLowerCase())
        : [];
}

/**
 * @summary Whether a commit message reverts a specific target SHA. Matches on SHA-prefix equality in
 * either direction, so a 7-char abbreviated trailer SHA matches a full 40-char target and vice versa.
 * @param {String} commitMessage
 * @param {String} targetSha
 * @returns {Boolean}
 */
export function isRevertOf(commitMessage, targetSha) {
    if (typeof targetSha !== 'string' || targetSha === '') {
        return false;
    }

    const target = targetSha.toLowerCase();

    return parseRevertTrailer(commitMessage).some(sha => target.startsWith(sha) || sha.startsWith(target));
}
