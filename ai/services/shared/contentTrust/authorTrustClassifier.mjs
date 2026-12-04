import {TRUST_TIERS, TRUST_TIER_ORDER} from '../../../graph/trustTiers.mjs';

/**
 * @summary Fail-closed GitHub-author → content-trust-tier classifier (organism self-defense substrate).
 *
 * The read- and ingest-boundary sanitizers (astroturfSanitizer) need to know whether a GitHub
 * comment author is a graph-rostered identity, a repository collaborator, or an outside party
 * (`external` / `unclassified`) before deciding whether to defang and quarantine their content.
 *
 * Pure + injectable by design: it consumes a graph-derived `trustByLogin` map plus optional
 * repository collaborators / `authorAssociation` rather than reading static checked-in rosters
 * or performing I/O. It NEVER infers trust upward from comment prose — a credible-sounding
 * critique from an unknown login still classifies `external`.
 *
 * @see ../../../graph/trustTiers.mjs (TRUST_TIERS taxonomy)
 * @see ./astroturfSanitizer.mjs (the primary consumer — gates defang/redaction on `isExternalTier`)
 */

/**
 * @summary Normalizes a GitHub login for comparison: trims, strips a leading `@`, lowercases.
 * @param {*} login
 * @returns {String} normalized login, or '' for non-strings / empties
 */
export function normalizeLogin(login) {
    return typeof login === 'string' ? login.trim().replace(/^@/, '').toLowerCase() : ''
}

/**
 * GitHub `CommentAuthorAssociation` values that prove repository maintainer / organization member
 * standing even when the author login is not listed in the plane's graph roster.
 * @type {Set<String>}
 */
const REPO_TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * @summary Looks up a recognized non-unclassified trust tier from a `Map` or plain object keyed by login.
 * @param {Map<String, String>|Object|null|undefined} trustByLogin Login → trustTier source.
 * @param {String} normalized Normalized bare lowercase login.
 * @returns {String|null} Recognized trust tier (excluding `unclassified`), or `null`.
 */
function resolveTrustByLogin(trustByLogin, normalized) {
    if (!trustByLogin || !normalized) {
        return null
    }

    let tier = null;

    if (trustByLogin instanceof Map) {
        if (trustByLogin.has(normalized)) {
            tier = trustByLogin.get(normalized);
        } else {
            for (const [key, value] of trustByLogin) {
                if (normalizeLogin(key) === normalized) {
                    tier = value;
                    break
                }
            }
        }
    } else if (typeof trustByLogin === 'object') {
        if (Object.hasOwn(trustByLogin, normalized)) {
            tier = trustByLogin[normalized];
        } else {
            for (const [key, value] of Object.entries(trustByLogin)) {
                if (normalizeLogin(key) === normalized) {
                    tier = value;
                    break
                }
            }
        }
    }

    return TRUST_TIER_ORDER.includes(tier) && tier !== TRUST_TIERS.UNCLASSIFIED ? tier : null
}

/**
 * @summary Classifies a GitHub author login into a content-trust tier — fail-closed.
 *
 * Resolution order:
 * 1. Empty / non-string login → `UNCLASSIFIED` (no author info; still untrusted).
 * 2. Login matches a non-unclassified tier in `trustByLogin` → that identity's graph-backed tier.
 * 3. Login in the injected repo-collaborator set → `REPO_TRUSTED` (write-access humans we don't seed).
 * 4. GitHub `authorAssociation` in `['OWNER', 'MEMBER', 'COLLABORATOR']` → `REPO_TRUSTED`.
 * 5. Anything else → `EXTERNAL` (the conservative default; never inferred up from prose).
 *
 * `formerLogins` confer no tier of their own: GitHub reports a renamed account's content under its
 * current login, so a released login only ever names whoever registered it since.
 *
 * @param {String} login GitHub author login (bare `octocat` or `@octocat` both accepted)
 * @param {Object}                     [opts]
 * @param {Map<String, String>|Object} [opts.trustByLogin] Graph-backed login → trustTier map.
 * @param {Set<String>|String[]}       [opts.collaborators] Repo collaborator logins (write+).
 * @param {String}                     [opts.authorAssociation] GitHub `CommentAuthorAssociation`.
 * @returns {String} a `TRUST_TIERS` value
 */
export function classifyAuthorTrust(login, {trustByLogin, collaborators, authorAssociation} = {}) {
    const normalized = normalizeLogin(login);

    if (!normalized) {
        return TRUST_TIERS.UNCLASSIFIED
    }

    const graphTier = resolveTrustByLogin(trustByLogin, normalized);

    if (graphTier) {
        return graphTier
    }

    // Normalize every entry the same way regardless of container (array OR Set), so a Set
    // carrying `@Mixed-Case` logins still matches the normalized comparison key.
    const collaboratorList = collaborators instanceof Set
        ? [...collaborators]
        : (Array.isArray(collaborators) ? collaborators : []);
    const
        normalizedAssociation = typeof authorAssociation === 'string' ? authorAssociation.trim().toUpperCase() : '',
        standing              = new Set(collaboratorList.map(normalizeLogin)).has(normalized) || REPO_TRUSTED_ASSOCIATIONS.has(normalizedAssociation);

    return standing ? TRUST_TIERS.REPO_TRUSTED : TRUST_TIERS.EXTERNAL
}

/**
 * @summary Whether a tier is untrusted-origin — the gate the sanitizer keys defang/redaction on.
 *
 * Both `external` (a real outside party) and `unclassified` (no resolvable author) are untrusted:
 * content from either is defang-and-quarantine eligible. Every roster / collaborator tier is trusted.
 *
 * @param {String} tier a `TRUST_TIERS` value
 * @returns {Boolean}
 */
export function isExternalTier(tier) {
    return tier === TRUST_TIERS.EXTERNAL || tier === TRUST_TIERS.UNCLASSIFIED
}

/**
 * @summary Whether a tier is POSITIVELY a recognized trusted origin — the fail-closed passthrough gate.
 *
 * Returns true ONLY for a recognized, non-external/unclassified tier. A missing, malformed, or
 * unrecognized tier returns false: at this self-defense boundary, absent provenance must not mean
 * "trusted" — callers (the sanitizer) fail closed and treat it as untrusted.
 *
 * @param {String} tier a `TRUST_TIERS` value
 * @returns {Boolean}
 */
export function isTrustedTier(tier) {
    return TRUST_TIER_ORDER.includes(tier) && !isExternalTier(tier)
}
