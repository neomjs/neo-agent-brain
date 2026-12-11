import {readAgentIdentityNodes}        from './agentIdentityParticipation.mjs';
import {normalizeAgentIdentityNodeId}  from './normalizeAgentIdentityNodeId.mjs';
import {TRUST_TIERS, TRUST_TIER_ORDER} from './trustTiers.mjs';

/**
 * @module Neo.ai.graph.agentIdentityTrust
 * @summary Graph-backed trust-tier resolution for AgentIdentity nodes.
 *
 * Reads trust tiers exclusively from live `AgentIdentity` graph nodes in the plane's SQLite store,
 * never from static checked-in roster files. Callers on unseeded or unreachable planes fail closed to
 * `unclassified` (or `null` when distinguishing unavailable MC transport from an empty roster).
 */

/**
 * @summary Trust-tier rank lookup ordered from highest (`0`) to lowest (`unclassified`).
 * @type {Map<String, Number>}
 */
export const TRUST_TIER_RANKS = new Map(TRUST_TIER_ORDER.map((tier, index) => [tier, index]));

/**
 * @summary Normalizes a GitHub login for trust-map lookup (trims, strips leading `@`, lowercases).
 * @param {*} login Candidate login string.
 * @returns {String} Normalized login, or `''` for non-strings or empty values.
 */
export function normalizeTrustLogin(login) {
    return typeof login === 'string' ? login.trim().replace(/^@/, '').toLowerCase() : ''
}

/**
 * @summary Extracts a recognized `TRUST_TIERS` value from an `AgentIdentity` node, failing closed to `unclassified`.
 * @param {Object|null|undefined} node An `AgentIdentity` `{id, properties}` record.
 * @returns {String} A recognized `TRUST_TIERS` value.
 */
export function trustTierOf(node) {
    const tier = node?.properties?.trustTier;

    return TRUST_TIER_RANKS.has(tier) ? tier : TRUST_TIERS.UNCLASSIFIED
}

/**
 * @summary Merges a `(key, tier)` claim conservatively using `TRUST_TIER_RANKS` (higher rank =
 * lower / more-restrictive trust), guaranteeing order-independent conflict resolution.
 * @param {Map<String, String>} map Target map.
 * @param {String} key Normalized lookup key.
 * @param {String} tier Validated `TRUST_TIERS` value.
 * @returns {void}
 * @private
 */
function mergeConservativeTrust(map, key, tier) {
    if (!key) return;

    const existing = map.get(key);

    if (!existing || TRUST_TIER_RANKS.get(tier) > TRUST_TIER_RANKS.get(existing)) {
        map.set(key, tier);
    }
}

/**
 * @summary Maps canonical `AgentIdentity` node ids (`@handle`) to their recorded trust tiers,
 * merging duplicate ids conservatively (more-restrictive tier wins regardless of row order).
 * @param {Object[]} [nodes=[]] Parsed `AgentIdentity` node records.
 * @returns {Map<String, String>} Canonical identity id → trust tier.
 */
export function trustByIdentity(nodes = []) {
    const map = new Map();

    for (const node of nodes || []) {
        if (typeof node?.id !== 'string' || !node.id.trim()) continue;
        mergeConservativeTrust(map, normalizeAgentIdentityNodeId(node.id), trustTierOf(node));
    }

    return map
}

/**
 * @summary Builds an order-independent, conservatively merged `githubLogin → trustTier` map from
 * local `AgentIdentity` nodes or remote `who_is_online({verbose: true})` rows.
 *
 * Every row carrying a non-empty `githubLogin` participates (including `unclassified` / invalid
 * tiers). Conflicting claims for the same normalized login resolve to the more-restrictive tier
 * in `TRUST_TIER_ORDER` regardless of row order, so a conflict never elevates trust. Entries
 * resolving to `unclassified` are omitted from the returned map so callers treat them as unanswered.
 *
 * `formerLogins` are never mapped here: a released GitHub login can be registered by an outside
 * party and confers no content-trust standing of its own.
 *
 * @param {Object[]} [records=[]] `AgentIdentity` node records (`{properties: {githubLogin, trustTier}}`)
 *   or projected remote rows (`{githubLogin, trustTier}`).
 * @returns {Map<String, String>} Normalized bare lowercase login → non-unclassified trust tier.
 */
export function buildConservativeTrustByLogin(records = []) {
    const merged = new Map();

    for (const record of records || []) {
        const rawLogin = record?.properties ? record.properties.githubLogin : record?.githubLogin;
        const rawTier  = record?.properties ? record.properties.trustTier   : record?.trustTier;
        const login    = normalizeTrustLogin(rawLogin);

        if (!login) continue;

        const tier = TRUST_TIER_RANKS.has(rawTier) ? rawTier : TRUST_TIERS.UNCLASSIFIED;
        mergeConservativeTrust(merged, login, tier);
    }

    const map = new Map();

    for (const [login, tier] of merged) {
        if (tier !== TRUST_TIERS.UNCLASSIFIED) {
            map.set(login, tier);
        }
    }

    return map
}

/**
 * @summary Maps current normalized `githubLogin` values to conservatively merged non-unclassified trust tiers.
 * @param {Object[]} [nodes=[]] Parsed `AgentIdentity` node records.
 * @returns {Map<String, String>} Normalized bare lowercase login → trust tier.
 */
export function trustByLogin(nodes = []) {
    return buildConservativeTrustByLogin(nodes)
}

/**
 * @summary Maps normalized node ids and `githubLogin` keys to conservatively merged trust tiers.
 *
 * Keys are normalized via {@link normalizeTrustLogin} so mixed-case or `@`-prefixed claims for the
 * same identity merge under the same conservative (more-restrictive wins) policy as {@link trustByLogin}.
 *
 * @param {Object[]} [nodes=[]] Parsed `AgentIdentity` node records.
 * @returns {Map<String, String>} Normalized lowercase bare keys → trust tier.
 */
export function trustByNodeKeys(nodes = []) {
    const map = new Map();

    for (const node of nodes || []) {
        const tier  = trustTierOf(node);
        const idKey = normalizeTrustLogin(node?.id);
        const lgKey = normalizeTrustLogin(node?.properties?.githubLogin);

        if (idKey) mergeConservativeTrust(map, idKey, tier);
        if (lgKey) mergeConservativeTrust(map, lgKey, tier);
    }

    return map
}

/**
 * @summary Normalizes graph node/edge records for provenance inspection.
 * @param {Object} record Graph node/edge record.
 * @returns {{id: String, type: String, properties: Object}}
 * @private
 */
function normalizeGraphRecord(record = {}) {
    return {
        id        : String(record.id || ''),
        type      : String(record.type || record.label || '').toUpperCase(),
        properties: record.properties || {}
    }
}

/**
 * @summary Extracts a recognized trust tier from one graph component.
 * @param {Object} record Graph node/edge record.
 * @param {Map<String, String>|null} identityTrustByKey Precomputed identity-key trust map.
 * @returns {String|null}
 * @private
 */
function resolveRecordTrustTier(record = {}, identityTrustByKey = null) {
    const
        normalized = normalizeGraphRecord(record),
        properties = normalized.properties,
        candidate  = properties.trustTier ||
            properties.sourceTrustTier ||
            properties.authorTrust ||
            properties.sourceTier;

    if (TRUST_TIER_RANKS.has(candidate)) return candidate;

    const identity = properties.agentIdentity || properties.from || properties.userId;
    const rawKey   = typeof identity === 'string' ? identity.trim() : '';

    if (identityTrustByKey instanceof Map && rawKey) {
        for (const key of [rawKey, rawKey.replace(/^@/, ''), rawKey.replace(/^@/, '').toLowerCase()]) {
            if (identityTrustByKey.has(key)) return identityTrustByKey.get(key);
        }
    }

    // Edges often carry only visibility / timestamp. With no explicit provenance, they are
    // neutral connectors; node/source provenance drives the aggregate.
    if (normalized.type && normalized.type !== 'TAGGED_CONCEPT') return TRUST_TIERS.UNCLASSIFIED;

    return null
}

/**
 * @summary Resolves the most-restrictive provenance trust tier across graph components.
 * @param {Object[]} records Source records.
 * @param {Object} [options]
 * @param {Map<String, String>} [options.identityTrustByKey] Precomputed key → trustTier map.
 * @param {Object[]} [options.identityNodes] Graph `AgentIdentity` node records.
 * @returns {String} Recognized trust tier, defaulting to `unclassified`.
 */
export function resolveAggregateTrustTier(records = [], {identityTrustByKey, identityNodes} = {}) {
    const trustMap = identityTrustByKey instanceof Map
        ? identityTrustByKey
        : Array.isArray(identityNodes)
            ? trustByNodeKeys(identityNodes)
            : null;
    let trustTier = null;

    for (const record of records || []) {
        const tier = resolveRecordTrustTier(record, trustMap);

        if (!tier) continue;

        if (!trustTier || TRUST_TIER_RANKS.get(tier) > TRUST_TIER_RANKS.get(trustTier)) {
            trustTier = tier;
        }
    }

    return trustTier || TRUST_TIERS.UNCLASSIFIED
}

/**
 * @summary Reads current `githubLogin` → `trustTier` mappings directly from a graph SQLite handle.
 * @param {Object|null|undefined} db better-sqlite3 handle.
 * @returns {Map<String, String>|null} Normalized login → tier map, or `null` when `db` is absent/unreadable.
 */
export function readGraphIdentityTrustByLogin(db) {
    if (!db) {
        return null
    }

    try {
        return trustByLogin(readAgentIdentityNodes(db))
    } catch {
        return null
    }
}

/**
 * @summary Reads canonical `AgentIdentity` id → `trustTier` map directly from a graph SQLite handle.
 * @param {Object|null|undefined} db better-sqlite3 handle.
 * @returns {Map<String, String>} Canonical identity id → trust tier (empty when `db` is absent/unreadable).
 */
export function readGraphIdentityTrustById(db) {
    return trustByIdentity(readSafeAgentIdentityNodes(db))
}

/**
 * @summary Looks up an identity's exact canonical trust tier in a pre-read {@link trustByIdentity} map.
 * @param {Map<String, String>} identityTiers Canonical identity id → trust tier map.
 * @param {*} identity Candidate identity string.
 * @returns {String} Recognized trust tier, or `TRUST_TIERS.UNCLASSIFIED` when absent.
 */
export function lookupIdentityTrustTier(identityTiers, identity) {
    const canonical = normalizeAgentIdentityNodeId(typeof identity === 'string' ? identity.trim() : '');

    return (canonical && identityTiers?.get(canonical)) || TRUST_TIERS.UNCLASSIFIED
}

/**
 * @summary Reads `AgentIdentity` nodes from SQLite, returning `[]` when the store is absent or unreadable.
 * @param {Object|null|undefined} db better-sqlite3 handle.
 * @returns {Object[]} Parsed `AgentIdentity` node records.
 */
export function readSafeAgentIdentityNodes(db) {
    if (!db) {
        return []
    }

    try {
        return readAgentIdentityNodes(db)
    } catch {
        return []
    }
}

/**
 * @summary Resolves an identity's provenance trust tier from live `AgentIdentity` graph nodes.
 *
 * Matches canonical `normalizeAgentIdentityNodeId(node.id)` first, then normalized
 * `node.properties.formerLogins` when `allowFormerLogins` is enabled (or checks `formerLogins`
 * first when `preferFormerLogins` is true for dormant cutover provenance). Ambiguous
 * `formerLogins` claims (two or more nodes claiming the same former spelling) fail closed.
 * Returns `TRUST_TIERS.UNCLASSIFIED` when `db` is absent/unreadable or no unambiguous match exists.
 *
 * @param {Object|null|undefined} db better-sqlite3 handle.
 * @param {String} identity Candidate `AgentIdentity` id or handle.
 * @param {Object} [options]
 * @param {Boolean} [options.allowFormerLogins=true] Whether `formerLogins` aliases may resolve.
 * @param {Boolean} [options.preferFormerLogins=false] Whether `formerLogins` aliases outrank reclaimed exact ids.
 * @param {Object[]|null} [options.nodes=null] Pre-read `AgentIdentity` nodes to avoid repeated SQLite scans in loops.
 * @returns {String} A recognized `TRUST_TIERS` value.
 */
export function resolveGraphNodeTrustTier(db, identity, {
    allowFormerLogins  = true,
    preferFormerLogins = false,
    nodes              = null
} = {}) {
    const rawId = typeof identity === 'string' ? identity.trim() : '';

    if ((!db && !Array.isArray(nodes)) || !rawId) {
        return TRUST_TIERS.UNCLASSIFIED
    }

    const identityNodes = Array.isArray(nodes) ? nodes : readSafeAgentIdentityNodes(db);
    const canonicalId   = normalizeAgentIdentityNodeId(rawId);

    if (!canonicalId || identityNodes.length === 0) {
        return TRUST_TIERS.UNCLASSIFIED
    }

    const formerMatches = allowFormerLogins
        ? identityNodes.filter(node =>
            Array.isArray(node?.properties?.formerLogins) &&
            node.properties.formerLogins.some(login => normalizeAgentIdentityNodeId(login) === canonicalId)
        )
        : [];

    if (formerMatches.length > 1) {
        return TRUST_TIERS.UNCLASSIFIED
    }

    const exactMatches = identityNodes.filter(node => normalizeAgentIdentityNodeId(node.id) === canonicalId);
    const exactNode    = exactMatches.length === 1 ? exactMatches[0] : null;
    const formerNode   = formerMatches.length === 1 ? formerMatches[0] : null;
    const matchedNode  = preferFormerLogins
        ? (formerNode || exactNode)
        : (exactNode || formerNode);

    return matchedNode ? trustTierOf(matchedNode) : TRUST_TIERS.UNCLASSIFIED
}
