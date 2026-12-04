/**
 * @summary The ONE fleet↔identity join seam: resolves a fleet-registry agent's display facts
 * (`{family, engineTag}`) for the cockpit DTO from the pre-joined plane identity projection,
 * emitting {@link UNKNOWN_IDENTITY_FAMILY} whenever the connected plane has no answer.
 *
 * **Source discipline:** READ-ONLY over the single production join (`planeIdentity` from
 * `fleetPresenceStateAdapter` via `FleetControlBridge.fleetRoster()`). Never imports static seed
 * files and never falls back to harness inference — every deployment's own plane roster owns its
 * seats' display families, and an absent or unclassified plane row stays explicitly `'unknown'`.
 *
 * **`engineTag` is deliberately `null`:** current-engine truth is session/era metadata, not a flat
 * identity field; null renders as a hidden tag rather than publishing a stale baseline.
 * @module ai/services/fleet/resolveIdentityDisplay
 */

/**
 * Explicit sentinel family emitted when the connected plane cannot classify the seat's display family.
 * @type {String}
 */
export const UNKNOWN_IDENTITY_FAMILY = 'unknown';

/**
 * @summary Resolve a fleet agent's display facts from its pre-joined plane identity projection.
 * @param {String|null} agentIdOrLogin The agent's GitHub username or registry id (passed by the
 *     `FleetControlBridge` resolver seam for injectable test doubles).
 * @param {Object} [options] Plane display context.
 * @param {Object|null} [options.planeIdentity] Pre-joined plane identity projection (`{family, displayName}`).
 * @returns {{family: String, engineTag: String|null}} Display facts; `family` is always a
 *     non-empty string (`UNKNOWN_IDENTITY_FAMILY` when the plane has no answer) and `engineTag` is `null`.
 */
export function resolveIdentityDisplay(agentIdOrLogin, {planeIdentity} = {}) {
    const raw    = planeIdentity?.family,
          family = typeof raw === 'string' && raw.trim() ? raw.trim() : UNKNOWN_IDENTITY_FAMILY;

    return {family, engineTag: null};
}
