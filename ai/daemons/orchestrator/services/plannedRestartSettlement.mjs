/**
 * @module ai/daemons/orchestrator/services/plannedRestartSettlement
 * @summary Pure helpers verifying whether an uncertain planned restart recovery run settled as applied.
 */

/**
 * Restart-bearing recovery actions whose positive settlement moves Docker's restart count.
 * @member {Set<String>} PLANNED_RESTART_ACTIONS
 */
export const PLANNED_RESTART_ACTIONS = new Set(['reconfigure', 'restart']);

/**
 * @summary Identifies a terminal that claims an uncertain restart settled as applied.
 * @param {Object} entry Recovery-run entry.
 * @param {String} serviceKey Compose service whose count is being projected.
 * @returns {Boolean}
 */
export function isAppliedRestartSettlementCandidate(entry, serviceKey) {
    const details = entry?.details;

    return details?.reasonCode === 'restart-effect-observed-applied' &&
        details?.effectDisposition === 'applied' &&
        details?.serviceKey === serviceKey &&
        PLANNED_RESTART_ACTIONS.has(details?.action) &&
        entry?.targetIdentity?.kind === 'compose-service' &&
        entry.targetIdentity.id === serviceKey;
}

/**
 * @summary Verifies the same-container StartedAt movement behind an applied settlement claim.
 * @param {Object} entry Recovery-run entry.
 * @param {String} serviceKey Compose service whose count is being projected.
 * @returns {Boolean}
 */
export function hasPositiveRestartSettlementEvidence(entry, serviceKey) {
    if (!isAppliedRestartSettlementCandidate(entry, serviceKey)) return false;
    if (
        entry.status !== 'actioned' ||
        entry.reobserveRequest !== null ||
        entry.details?.status !== 'actioned' ||
        !Number.isFinite(entry.completedAt)
    ) return false;

    const baseline      = entry.details?.reobservation?.baseline,
          observed      = entry.details?.reobservation?.observed,
          baselineAt    = Date.parse(baseline?.startedAt || ''),
          observedAt    = Date.parse(observed?.startedAt || ''),
          sameContainer = typeof baseline?.containerId === 'string' &&
              baseline.containerId.length > 0 &&
              baseline.containerId === observed?.containerId;

    return sameContainer && Number.isFinite(baselineAt) && Number.isFinite(observedAt) && observedAt > baselineAt;
}
