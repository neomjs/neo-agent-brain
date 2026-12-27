/**
 * @module ai/graph/trustTiers
 * @summary The content-provenance trust taxonomy every plane's identity nodes carry, in trust order.
 *
 * The taxonomy belongs to the plane, not to a team. Readers import both constants directly from
 * this module rather than through `identityRoots.mjs`.
 */

/**
 * @summary Content-provenance trust taxonomy for AgentIdentity roots.
 *
 * Higher-level Memory Core query filtering and frontier weighting use these stable string
 * values; do not replace them with display labels.
 *
 * @member {Object}
 */
export const TRUST_TIERS = Object.freeze({
    SYSTEM           : 'system',
    REPO_TRUSTED     : 'repo-trusted',
    OWNER            : 'owner',
    SELF             : 'self',
    PEER_TRUSTED     : 'peer-trusted',
    INTERNAL_AUTHORED: 'internal-authored',
    EXTERNAL         : 'external',
    UNCLASSIFIED     : 'unclassified'
});

/**
 * @summary Highest-to-lowest trust ordering for the provenance taxonomy.
 *
 * The order is intentionally exported next to the enum so query-path slices can compare tiers
 * without duplicating ranking tables.
 *
 * @member {String[]}
 */
export const TRUST_TIER_ORDER = Object.freeze([
    TRUST_TIERS.SYSTEM,
    TRUST_TIERS.REPO_TRUSTED,
    TRUST_TIERS.OWNER,
    TRUST_TIERS.SELF,
    TRUST_TIERS.PEER_TRUSTED,
    TRUST_TIERS.INTERNAL_AUTHORED,
    TRUST_TIERS.EXTERNAL,
    TRUST_TIERS.UNCLASSIFIED
]);

/**
 * @summary Highest-to-lowest trust rank lookup (`0` = highest trust, `UNCLASSIFIED` = lowest).
 * @member {Map<String, Number>}
 */
export const TRUST_TIER_RANKS = new Map(TRUST_TIER_ORDER.map((tier, index) => [tier, index]));

/**
 * @summary Resolves a summary row's provenance trust tier, failing closed to `unclassified`.
 * @param {Object|null|undefined} metadata Summary metadata object carrying optional `sourceTrustTier`.
 * @returns {String} Recognized trust tier from {@link TRUST_TIERS}, or `TRUST_TIERS.UNCLASSIFIED`.
 */
export function resolveSummaryTrustTier(metadata) {
    return TRUST_TIER_RANKS.has(metadata?.sourceTrustTier)
        ? metadata.sourceTrustTier
        : TRUST_TIERS.UNCLASSIFIED
}

/**
 * @summary Returns true when `trustTier` meets or exceeds `minTrustTier` (unknown values fail closed).
 * @param {String} trustTier Candidate record's resolved trust tier.
 * @param {String|null|undefined} minTrustTier Optional minimum required trust tier.
 * @returns {Boolean}
 */
export function isTrustTierAtLeast(trustTier, minTrustTier) {
    if (!minTrustTier) {
        return true
    }

    const minRank = TRUST_TIER_RANKS.get(minTrustTier);
    return minRank !== undefined && (TRUST_TIER_RANKS.get(trustTier) ?? TRUST_TIER_RANKS.get(TRUST_TIERS.UNCLASSIFIED)) <= minRank
}
