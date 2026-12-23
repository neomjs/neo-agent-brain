/**
 * @summary Project an observed Brain runtime revision without propagating arbitrary health
 * diagnostic strings (which can carry host paths or command output). A legacy health answer
 * may supply only its actual image marker; that is not a measured dev comparison.
 * A usable image marker takes precedence over the reported revision, including `local-build`;
 * a receipt cannot promote a local-build image into a measured revision at this boundary.
 * Only a full 40-character hexadecimal revision is admitted; an abbreviated revision is not
 * an identity claim. Matching full revisions, a nonnegative safe integer distance, a valid
 * timestamp, comparison to dev and no reported error are required for measured skew.
 * @param {Object|null} runtimeRevision The optional observed healthcheck block.
 * @param {String|null} [deployedRevision=null] The image's actual deployment marker.
 * @returns {{revision: String, behindBy: Number|null, comparedTo: String, checkedAt: String|null, reason: String|null}|null}
 *     The bounded fact, or null when neither input offers a usable revision/marker.
 *     The comparison branch is always 'dev'; behindBy is null when unmeasured, checkedAt is
 *     the normalized observed timestamp only when it belongs to the selected revision.
 *     reason is null for a measured comparison, otherwise 'comparison-unavailable'.
 *     A timestamp alone is never evidence that the comparison succeeded.
 */
export function projectRuntimeRevision(runtimeRevision, deployedRevision = null) {
    const marker = value => typeof value === 'string' && (/^[0-9a-f]{40}$/i.test(value) || value === 'local-build') ? value : null,
          legacy = marker(deployedRevision),
          reported = marker(runtimeRevision?.revision),
          revision = legacy ?? reported;

    if (!revision) return null;

    const checkedAt = typeof runtimeRevision?.checkedAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(runtimeRevision.checkedAt)
            && Number.isFinite(Date.parse(runtimeRevision.checkedAt)) ? new Date(runtimeRevision.checkedAt).toISOString() : null,
          valid = /^[0-9a-f]{40}$/i.test(revision) && reported === revision && runtimeRevision?.comparedTo === 'dev'
            && Number.isSafeInteger(runtimeRevision.behindBy) && runtimeRevision.behindBy >= 0 && checkedAt
            && !runtimeRevision.reason;

    return {
        revision,
        behindBy: valid ? runtimeRevision.behindBy : null,
        comparedTo: 'dev',
        checkedAt: reported === revision ? checkedAt : null,
        reason: valid ? null : 'comparison-unavailable'
    }
}
