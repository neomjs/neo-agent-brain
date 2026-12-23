/**
 * @summary Project an observed Brain runtime revision without propagating arbitrary health
 * diagnostic strings (which can carry host paths or command output). A legacy health answer
 * may supply only its actual image marker; that is not a measured dev comparison.
 * @param {Object|null} runtimeRevision
 * @param {String|null} [deployedRevision=null]
 * @returns {Object|null}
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
