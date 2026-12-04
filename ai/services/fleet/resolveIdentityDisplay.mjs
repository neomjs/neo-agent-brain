import {resolveHarnessFamily} from '../../../src/fleet/contract/harnessTypes.mjs';

/**
 * @summary The ONE fleet↔identity join seam: resolves a fleet-registry agent's display facts
 * (`{family, engineTag}`) for the cockpit DTO from plane-sourced records, falling back only to a
 * declared single-vendor harness and otherwise emitting {@link UNKNOWN_IDENTITY_FAMILY}.
 *
 * **Source discipline:** READ-ONLY over caller-supplied plane projections (`planeIdentity`,
 * `presence` from `who_is_online` / `fleetPresenceStateAdapter`, or `identityNodes` from graph
 * reads). Never imports local static seed files — every deployment's own plane roster owns its
 * seats' display families, and an unanswered plane never leaks another team's roster.
 *
 * **`engineTag` is deliberately `null`:** current-engine truth is session/era metadata, not a flat
 * identity field; null renders as a hidden tag rather than publishing a stale baseline.
 *
 * **Closed-set honesty:** a declared single-vendor harness supplies display family only when the
 * plane has no answer. Any-provider or unknown harnesses and absent plane rows yield `'unknown'`
 * (`UNKNOWN_IDENTITY_FAMILY`) explicitly — never `null` or `''`, and never review authority.
 * @module ai/services/fleet/resolveIdentityDisplay
 */

/**
 * Explicit sentinel family emitted when neither the connected plane nor a single-vendor harness
 * can classify the seat's display family.
 * @type {String}
 */
export const UNKNOWN_IDENTITY_FAMILY = 'unknown';

/** @summary Normalizes an agent handle by stripping leading `@` characters and trimming whitespace. @private */
function normalizeLogin(value) {
    return typeof value === 'string' ? value.replace(/^@+/, '').trim() : '';
}

/** @summary Extracts a non-empty family string from a plane display record or identity node. @private */
function extractFamily(record) {
    for (const candidate of [record?.family, record?.properties?.modelFamily, record?.modelFamily]) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate.trim();
        }
    }

    return null;
}

/** @summary Locates the matching plane display record for `login` across caller-supplied projections. @private */
function findPlaneRecord(login, {planeIdentity, presence, identityNodes}) {
    if (planeIdentity && typeof planeIdentity === 'object') {
        return planeIdentity;
    }

    if (!login) return null;

    const presenceRows = Array.isArray(presence?.agents)
        ? presence.agents
        : Array.isArray(presence?.states)
            ? presence.states
            : Array.isArray(presence)
                ? presence
                : null;

    if (presenceRows) {
        const row = presenceRows.find(item =>
            item && typeof item === 'object' &&
            (normalizeLogin(item.identity) === login || normalizeLogin(item.agentId) === login)
        );

        if (row) return row.identityDisplay ?? row;
    }

    if (Array.isArray(identityNodes)) {
        return identityNodes.find(node =>
            node && typeof node === 'object' &&
            (normalizeLogin(node.id) === login || normalizeLogin(node.properties?.githubLogin) === login)
        ) ?? null;
    }

    return null;
}

/**
 * @summary Resolve a fleet agent's display facts from plane projections or declared harness.
 * @param {String|null} agentIdOrLogin The agent's GitHub username or registry id, with or without
 *     a leading `@` (e.g. `acme-alpha`, `@acme-alpha`).
 * @param {Object} [options] Plane and registry display context.
 * @param {String} [options.harnessType] Declared harness, used only when the plane has no answer.
 * @param {Object|null} [options.planeIdentity] Pre-joined plane identity projection for this seat.
 * @param {Object|Object[]|null} [options.presence] Plane `who_is_online` payload or presence states.
 * @param {Object[]|null} [options.identityNodes] Plane-read `AgentIdentity` graph nodes.
 * @returns {{family: String, engineTag: String|null}} Display facts; `family` is always a
 *     non-empty string (`UNKNOWN_IDENTITY_FAMILY` when unclassified) and `engineTag` is `null`.
 */
export function resolveIdentityDisplay(agentIdOrLogin, {harnessType, planeIdentity, presence, identityNodes} = {}) {
    const login       = normalizeLogin(agentIdOrLogin),
          planeFamily = extractFamily(findPlaneRecord(login, {planeIdentity, presence, identityNodes})),
          family      = planeFamily ?? resolveHarnessFamily(harnessType) ?? UNKNOWN_IDENTITY_FAMILY;

    return {family, engineTag: null};
}
