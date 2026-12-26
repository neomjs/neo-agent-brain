import {readAgentIdentityNodes}       from '../../graph/agentIdentityParticipation.mjs';
import {normalizeAgentIdentityNodeId} from '../../graph/normalizeAgentIdentityNodeId.mjs';

/**
 * @module ai/services/graph/graphIdentityAliases
 * @summary Graph-backed former-login and identity-alias resolution over plane `AgentIdentity` nodes.
 *
 * Resolves historical `properties.formerLogins` aliases exclusively from the active plane's
 * `AgentIdentity` graph nodes (zero imports of static `identityRoots.mjs` or
 * `identityRootsMigration.mjs`, zero Neo/AiConfig bootstrap). Fails closed on ambiguous claims
 * (two or more nodes claiming the same former login) and reclaimed live logins (a live node's
 * current `id` or `githubLogin`), and degrades cleanly when the graph store is unavailable or
 * unseeded.
 */

const MENTION_CANDIDATE_RE = /(?<![A-Za-z0-9])@[A-Za-z0-9]/;

/**
 * @summary Reads a top-level field from a plain graph node object or a Neo Record instance.
 * @param {Object|null|undefined} node Candidate graph node.
 * @param {String} field Field name to read.
 * @returns {*}
 * @private
 */
function readNodeField(node, field) {
    return node?.isRecord ? node.get(field) : node?.[field];
}

/**
 * @summary Checks whether a graph node record represents an `AgentIdentity` node.
 * @param {Object|null|undefined} node Candidate graph node.
 * @returns {Boolean}
 * @private
 */
function isAgentIdentityNode(node) {
    if (!node || typeof node !== 'object') return false;
    const label = readNodeField(node, 'label') ?? readNodeField(node, 'type');
    return label === 'AgentIdentity';
}

/**
 * @summary Normalizes one raw handle string to its bare (`@`-stripped) spelling.
 * @param {*} raw Candidate handle string.
 * @returns {String}
 * @private
 */
function normalizeBareHandle(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    return trimmed.replace(/^@+/, '');
}

/**
 * @summary Normalizes a candidate alias lookup target (`@old`, `old`, or `AGENT:@old`) to its bare spelling.
 * @param {*} handle Candidate handle or `AGENT:` target.
 * @returns {String|null}
 * @private
 */
function normalizeAliasTargetBare(handle) {
    if (typeof handle !== 'string') return null;

    let value = handle.trim();
    if (!value) return null;

    if (value.startsWith('AGENT:')) {
        value = value.slice('AGENT:'.length).trim();
    }
    if (!value || value.includes(':')) return null;

    const bare = value.replace(/^@+/, '');
    return bare || null;
}

/**
 * @summary Escapes RegExp metacharacters in a literal handle token.
 * @param {String} value Literal token.
 * @returns {String}
 * @private
 */
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @summary Fast lexical pre-check for whether text contains at least one `@<token>` mention candidate.
 * @param {*} text Candidate query or prose string.
 * @returns {Boolean}
 */
export function hasFormerLoginMentionCandidate(text) {
    return typeof text === 'string' && text.length > 1 && MENTION_CANDIDATE_RE.test(text);
}

/**
 * @summary Reads `AgentIdentity` node records from an array, SQLite handle, or `GraphService`-like carrier.
 *
 * Degrades cleanly to `[]` whenever the store is absent, closed, or unreadable so callers never
 * fall back to static checked-in roster files.
 *
 * @param {Object|Object[]|null|undefined} graphOrDb Pre-read nodes, `better-sqlite3` handle, or `GraphService` / `Database` carrier.
 * @returns {Object[]} Parsed `AgentIdentity` node records.
 */
export function readGraphAgentIdentityNodes(graphOrDb) {
    if (Array.isArray(graphOrDb)) {
        return graphOrDb.filter(isAgentIdentityNode);
    }

    if (!graphOrDb || typeof graphOrDb !== 'object') {
        return [];
    }

    const sqliteDb = typeof graphOrDb.prepare === 'function'
        ? graphOrDb
        : (graphOrDb.db?.storage?.db ?? graphOrDb.storage?.db ?? null);

    if (sqliteDb && typeof sqliteDb.prepare === 'function') {
        try {
            return readAgentIdentityNodes(sqliteDb).filter(isAgentIdentityNode);
        } catch {
            return [];
        }
    }

    const nodeStore = graphOrDb.db?.nodes ?? graphOrDb.nodes ?? null;
    if (!nodeStore) return [];

    const iterable = nodeStore instanceof Map
        ? nodeStore.values()
        : Array.isArray(nodeStore.items)
            ? nodeStore.items
            : Array.isArray(nodeStore)
                ? nodeStore
                : [];

    const result = [];
    for (const node of iterable) {
        if (!isAgentIdentityNode(node)) continue;
        result.push({
            id        : readNodeField(node, 'id'),
            label     : 'AgentIdentity',
            name      : readNodeField(node, 'name'),
            properties: readNodeField(node, 'properties') || {}
        });
    }

    return result;
}

/**
 * @summary Compiles an unambiguous, reclaimed-login-safe former-login index from `AgentIdentity` nodes.
 *
 * Guarantees:
 * - Canonical IDs (`canonicalNodesByLower`) and current GitHub logins (`currentLoginNodesByLower`)
 *   are indexed separately so callers that know which namespace they hold can resolve deterministically,
 *   while generic lookups across both (`liveNodesByLogin`) fail closed when two distinct seats collide.
 * - Any login currently owned as a live `id` or `properties.githubLogin` is never resolved as a
 *   former-login alias to another node.
 * - Any `formerLogin` claimed by two or more distinct `AgentIdentity` nodes is excluded (fail-closed).
 * - Lookup keys are case-insensitive while preserving canonical stored spellings on returned descriptors.
 *
 * @param {Object[]} [nodes=[]] Parsed `AgentIdentity` node records.
 * @returns {{liveLogins: Set<String>, canonicalNodesByLower: Map<String, Object[]>, currentLoginNodesByLower: Map<String, Object[]>, liveNodesByLogin: Map<String, Object[]>, uniqueFormerByLower: Map<String, Readonly<Object>>, uniqueFormerLoginsByOwnerId: Map<String, ReadonlyArray<String>>}}
 */
export function buildGraphFormerLoginIndex(nodes = []) {
    const
        entries                  = [],
        liveLogins               = new Set(),
        canonicalNodesByLower    = new Map(),
        currentLoginNodesByLower = new Map(),
        liveNodesByLogin         = new Map(),
        formerOwners             = new Map();

    const addEntryToMap = (map, keyLower, entry) => {
        if (!keyLower) return;
        let list = map.get(keyLower);
        if (!list) {
            list = [];
            map.set(keyLower, list);
        }
        if (!list.some(item => item.canonicalId === entry.canonicalId)) {
            list.push(entry);
        }
    };

    const addLiveLogin = (loginLower, entry) => {
        if (!loginLower) return;
        liveLogins.add(loginLower);
        addEntryToMap(liveNodesByLogin, loginLower, entry);
    };

    for (const node of Array.isArray(nodes) ? nodes : []) {
        if (!isAgentIdentityNode(node)) continue;

        const
            rawId       = readNodeField(node, 'id'),
            canonicalId = typeof rawId === 'string' ? normalizeAgentIdentityNodeId(rawId) : '';

        if (!canonicalId || !canonicalId.startsWith('@') || canonicalId.length < 2) continue;

        const
            props       = readNodeField(node, 'properties') || {},
            bareId      = canonicalId.slice(1),
            bareLogin   = normalizeBareHandle(props.githubLogin) || bareId,
            displayName = props.displayName || props.name || readNodeField(node, 'name') || canonicalId,
            ownLowers   = new Set([bareId.toLowerCase(), bareLogin.toLowerCase()]),
            rawFormers  = Array.isArray(props.formerLogins) ? props.formerLogins : [],
            seenFormers = new Set(),
            formerItems = [];

        for (const rawFormer of rawFormers) {
            const bareFormer = normalizeBareHandle(rawFormer);
            if (!bareFormer) continue;
            const formerLower = bareFormer.toLowerCase();
            if (ownLowers.has(formerLower) || seenFormers.has(formerLower)) continue;
            seenFormers.add(formerLower);
            formerItems.push({bare: bareFormer, lower: formerLower, token: `@${bareFormer}`});
        }

        const entry = {
            canonicalId,
            bareId,
            githubLogin: bareLogin,
            displayName,
            formerItems
        };

        entries.push(entry);
        addEntryToMap(canonicalNodesByLower, bareId.toLowerCase(), entry);
        addEntryToMap(currentLoginNodesByLower, bareLogin.toLowerCase(), entry);
        addLiveLogin(bareId.toLowerCase(), entry);
        addLiveLogin(bareLogin.toLowerCase(), entry);
    }

    for (const entry of entries) {
        for (const item of entry.formerItems) {
            let owners = formerOwners.get(item.lower);
            if (!owners) {
                owners = new Map();
                formerOwners.set(item.lower, owners);
            }
            if (!owners.has(entry.canonicalId)) {
                owners.set(entry.canonicalId, {entry, formerLogin: item.token});
            }
        }
    }

    const uniqueFormerLoginsByOwnerId = new Map();
    for (const entry of entries) {
        const uniqueTokens = entry.formerItems
            .filter(item => !liveLogins.has(item.lower) && formerOwners.get(item.lower)?.size === 1)
            .map(item => item.token);

        uniqueFormerLoginsByOwnerId.set(entry.canonicalId, Object.freeze(uniqueTokens));
    }

    const uniqueFormerByLower = new Map();
    for (const [formerLower, owners] of formerOwners) {
        if (liveLogins.has(formerLower) || owners.size !== 1) continue;

        const [[canonicalId, {entry, formerLogin}]] = owners.entries();
        uniqueFormerByLower.set(
            formerLower,
            Object.freeze({
                id          : canonicalId,
                githubLogin : entry.githubLogin,
                displayName : entry.displayName,
                formerLogin,
                formerLogins: uniqueFormerLoginsByOwnerId.get(canonicalId) ?? Object.freeze([]),
                notice      : `${formerLogin} resolved to ${canonicalId} (${entry.displayName})`
            })
        );
    }

    return {
        liveLogins,
        canonicalNodesByLower,
        currentLoginNodesByLower,
        liveNodesByLogin,
        uniqueFormerByLower,
        uniqueFormerLoginsByOwnerId
    };
}

/**
 * @summary Adds a selected seat's safe `@`-stripped author-scope variants without emitting another
 * seat's canonical ID or a live handle shared across distinct seats.
 * @param {Set<String>} variants Target set receiving safe variants.
 * @param {Object} entry Compiled seat entry from {@link buildGraphFormerLoginIndex}.
 * @param {Object} index Compiled index from {@link buildGraphFormerLoginIndex}.
 * @private
 */
function addSafeEntryVariants(variants, entry, index) {
    const canonicalOwners = index.canonicalNodesByLower.get(entry.bareId.toLowerCase()) ?? [];
    if (canonicalOwners.length === 1 && canonicalOwners[0].canonicalId === entry.canonicalId) {
        variants.add(entry.bareId);
    }

    if (entry.githubLogin) {
        const liveOwners = index.liveNodesByLogin.get(entry.githubLogin.toLowerCase()) ?? [];
        if (liveOwners.length === 1 && liveOwners[0].canonicalId === entry.canonicalId) {
            variants.add(entry.githubLogin);
        }
    }

    for (const former of index.uniqueFormerLoginsByOwnerId.get(entry.canonicalId) ?? []) {
        variants.add(former.replace(/^@+/, ''));
    }
}

/**
 * @summary Resolves one former maintainer handle (`@old-handle`, bare, or `AGENT:`-prefixed) against
 * plane `AgentIdentity` graph nodes.
 * @param {Object|Object[]|null|undefined} graphOrDb `GraphService`, SQLite handle, or pre-read nodes.
 * @param {*} handle Candidate handle or mailbox target.
 * @param {Object} [options]
 * @param {Object[]} [options.nodes] Optional pre-read `AgentIdentity` nodes.
 * @returns {Readonly<{id: String, githubLogin: String, displayName: String, formerLogin: String, formerLogins: ReadonlyArray<String>, notice: String}>|null}
 */
export function resolveGraphAgentIdentityAlias(graphOrDb, handle, {nodes} = {}) {
    const bare = normalizeAliasTargetBare(handle);
    if (!bare) return null;

    const identityNodes = Array.isArray(nodes) ? nodes : readGraphAgentIdentityNodes(graphOrDb);
    if (identityNodes.length === 0) return null;

    return buildGraphFormerLoginIndex(identityNodes).uniqueFormerByLower.get(bare.toLowerCase()) ?? null;
}

/**
 * @summary Expands an `@`-stripped or `@`-prefixed handle into canonical and uniquely-owned
 * `formerLogins` bare-handle variants strictly from plane `AgentIdentity` graph nodes.
 *
 * Guarantees row-order independence across all lookup modes and never emits another seat's
 * canonical ID or a colliding live login into the selected seat's variants (through either
 * current or former input). Callers that know whether they hold a canonical identity or a
 * current GitHub login may pass `matchBy: 'identity'` or `matchBy: 'login'`; generic `'auto'`
 * lookups decline ambiguous cross-seat collisions and return only the input handle.
 *
 * Degrades cleanly to `new Set([bare])` when no graph nodes match or the graph is unavailable.
 *
 * @param {Object|Object[]|null|undefined} graphOrDb `GraphService`, SQLite handle, or pre-read nodes.
 * @param {String|null|undefined} handle Candidate handle (`@acme-orion`, `acme-legacy`, etc.).
 * @param {Object} [options]
 * @param {Object[]} [options.nodes] Optional pre-read `AgentIdentity` nodes.
 * @param {'auto'|'identity'|'login'} [options.matchBy='auto'] Lookup namespace when caller knows whether `handle` is a canonical identity or current GitHub login.
 * @returns {Set<String>|null} Set of `@`-stripped handle variants, or `null` when empty/unscoped.
 */
export function expandGraphAgentIdentityVariants(graphOrDb, handle, {nodes, matchBy = 'auto'} = {}) {
    if (!handle) return null;

    const bare = normalizeBareHandle(String(handle));
    if (!bare) return null;

    const variants      = new Set([bare]);
    const identityNodes = Array.isArray(nodes) ? nodes : readGraphAgentIdentityNodes(graphOrDb);
    if (identityNodes.length === 0) return variants;

    const
        index = buildGraphFormerLoginIndex(identityNodes),
        lower = bare.toLowerCase();

    const expandFormerAlias = targetSet => {
        const alias = index.uniqueFormerByLower.get(lower);
        if (!alias) return targetSet;
        const ownerEntry = index.canonicalNodesByLower.get(alias.id.slice(1).toLowerCase())?.[0];
        if (ownerEntry) addSafeEntryVariants(targetSet, ownerEntry, index);
        return targetSet;
    };

    if (matchBy === 'identity') {
        const canonicalEntries = index.canonicalNodesByLower.get(lower) ?? [];
        if (canonicalEntries.length === 1) {
            addSafeEntryVariants(variants, canonicalEntries[0], index);
            return variants;
        }
        if (canonicalEntries.length > 1 || index.liveLogins.has(lower)) {
            return variants;
        }
        return expandFormerAlias(variants);
    }

    if (matchBy === 'login') {
        const loginEntries = index.currentLoginNodesByLower.get(lower) ?? [];
        if (loginEntries.length === 1) {
            const loginVariants = new Set();
            addSafeEntryVariants(loginVariants, loginEntries[0], index);
            return loginVariants;
        }
        if (loginEntries.length > 1 || index.liveLogins.has(lower)) {
            return variants;
        }
        return expandFormerAlias(variants);
    }

    const liveEntries = index.liveNodesByLogin.get(lower) ?? [];
    if (liveEntries.length === 1) {
        addSafeEntryVariants(variants, liveEntries[0], index);
        return variants;
    }

    if (liveEntries.length > 1) {
        return variants;
    }

    return expandFormerAlias(variants);
}

/**
 * @summary Detects whole-token `@`-prefixed mentions of unambiguous plane `formerLogins` in text
 * without matching sibling prefixes, email addresses, filesystem paths, or bare ids.
 *
 * Degrades cleanly to `{aliases: [], expandedQuery: text, notice: null}` when no graph nodes match
 * or the graph store is unavailable.
 *
 * @param {Object|Object[]|null|undefined} graphOrDb `GraphService`, SQLite handle, or pre-read nodes.
 * @param {String} text Input query or prose.
 * @param {Object} [options]
 * @param {Object[]} [options.nodes] Optional pre-read `AgentIdentity` nodes.
 * @returns {{aliases: Object[], expandedQuery: String, notice: (String|null)}}
 */
export function resolveGraphFormerLoginMentions(graphOrDb, text, {nodes} = {}) {
    const safeText = typeof text === 'string' ? text : '';
    if (!hasFormerLoginMentionCandidate(safeText)) {
        return {aliases: [], expandedQuery: safeText, notice: null};
    }

    const identityNodes = Array.isArray(nodes) ? nodes : readGraphAgentIdentityNodes(graphOrDb);
    if (identityNodes.length === 0) {
        return {aliases: [], expandedQuery: safeText, notice: null};
    }

    const {uniqueFormerByLower} = buildGraphFormerLoginIndex(identityNodes);
    if (uniqueFormerByLower.size === 0) {
        return {aliases: [], expandedQuery: safeText, notice: null};
    }

    const
        bareHandles = [...uniqueFormerByLower.values()]
            .map(entry => entry.formerLogin.slice(1))
            .sort((a, b) => (b.length - a.length) || a.localeCompare(b)),
        pattern     = new RegExp(`(?<![A-Za-z0-9])@(${bareHandles.map(escapeRegExp).join('|')})(?![A-Za-z0-9@-])`, 'gi'),
        seen        = new Set(),
        aliases     = [];

    for (const match of safeText.matchAll(pattern)) {
        const key   = match[1].toLowerCase();
        const alias = uniqueFormerByLower.get(key);
        if (alias && !seen.has(key)) {
            seen.add(key);
            aliases.push(alias);
        }
    }

    if (aliases.length === 0) {
        return {aliases: [], expandedQuery: safeText, notice: null};
    }

    const
        canonicalTerms = [...new Set(aliases.map(alias => `${alias.id} ${alias.displayName}`))].join(' '),
        expandedQuery  = `${safeText} (${canonicalTerms})`,
        notice         = `Identity alias resolution: ${aliases.map(alias => `${alias.formerLogin} resolves to ${alias.id} (${alias.displayName})`).join('; ')}.`;

    return {aliases, expandedQuery, notice};
}
