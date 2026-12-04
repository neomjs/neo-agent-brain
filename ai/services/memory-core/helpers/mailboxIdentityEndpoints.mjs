import {readAgentIdentityNodes}            from '../../../graph/agentIdentityParticipation.mjs';
import {BROADCAST_SENTINEL, SYSTEM_SENDER} from '../../../graph/mailboxRoots.mjs';
import {normalizeAgentIdentityNodeId}      from '../../../graph/normalizeAgentIdentityNodeId.mjs';

/**
 * @module ai/services/memory-core/helpers/mailboxIdentityEndpoints
 * @summary Graph-driven former-login alias resolution and WAL endpoint snapshot/restore helpers
 * for `MailboxService`.
 *
 * Keeps mailbox addressing and durable WAL replay bound to the active plane's own graph nodes
 * and accepted WAL records rather than any hardcoded roster module.
 */

const
    WAL_ENDPOINT_SKIP_IDS = new Set([SYSTEM_SENDER.id, BROADCAST_SENTINEL.id]),
    ALLOWED_FACT_PROPS    = ['displayName', 'githubLogin', 'trustTier'];

/**
 * @summary Normalizes one stored `formerLogins` entry to its `@<handle>` comparison form.
 * @param {*} raw Raw former-login entry from a graph node's `properties.formerLogins`.
 * @returns {String}
 * @private
 */
function normalizeFormerLoginToken(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

/**
 * @summary Normalizes a candidate mailbox handle (`@handle`, `handle`, or `AGENT:@handle`) to `@<handle>`.
 * @param {*} handle Candidate handle or mailbox target.
 * @returns {String|null}
 * @private
 */
function normalizeAliasLookupTarget(handle) {
    if (typeof handle !== 'string') return null;

    let value = handle.trim();
    if (!value) return null;

    if (value.startsWith('AGENT:')) {
        value = value.slice('AGENT:'.length).trim();
    }
    if (!value || value.includes(':')) return null;

    const bare = value.replace(/^@+/, '');
    return bare ? `@${bare}` : null;
}

/**
 * @summary Reads a top-level field from either a plain node object or a Neo record.
 * @param {Object|null|undefined} node Graph node or record instance.
 * @param {String} field Field name to read.
 * @returns {*}
 * @private
 */
function readNodeField(node, field) {
    return node?.isRecord ? node.get(field) : node?.[field];
}

/**
 * @summary Reads and parses one node record from SQLite `Nodes` by id.
 * @param {Object|null|undefined} sqliteDb Graph SQLite connection (`db.storage.db`).
 * @param {String} id Node id.
 * @returns {Object|null}
 * @private
 */
function readSqliteNodeById(sqliteDb, id) {
    if (typeof sqliteDb?.prepare !== 'function' || typeof id !== 'string' || !id) return null;
    const row = sqliteDb.prepare('SELECT data FROM Nodes WHERE id = ?').get(id);
    if (!row?.data) return null;
    try {
        return JSON.parse(row.data);
    } catch {
        return null;
    }
}

/**
 * @summary Reads one graph node by id from SQLite storage, falling back to the in-memory node map
 * when storage is absent.
 * @param {Object|null|undefined} db Graph database facade.
 * @param {String} id Canonical endpoint node id.
 * @returns {Object|null}
 * @private
 */
function readNodeForEndpointFact(db, id) {
    const sqlite = db?.storage?.db;
    return typeof sqlite?.prepare === 'function'
        ? readSqliteNodeById(sqlite, id)
        : (db?.nodes?.get?.(id) ?? null);
}

/**
 * @summary Copies only the allowlisted plain properties from an `AgentIdentity` node or WAL fact.
 * @param {Object} source Source properties object.
 * @param {Object} [base={}] Initial target properties.
 * @returns {Object}
 * @private
 */
function sanitizeIdentityFactProperties(source, base = {}) {
    const properties = {...base};
    for (const key of ALLOWED_FACT_PROPS) {
        if (typeof source[key] === 'string' && source[key]) {
            properties[key] = source[key];
        }
    }
    if (Array.isArray(source.formerLogins)) {
        const formerLogins = source.formerLogins.filter(v => typeof v === 'string' && v.trim());
        if (formerLogins.length > 0) {
            properties.formerLogins = formerLogins;
        }
    }
    return properties;
}

/**
 * @summary Builds the deterministic error thrown when multiple `AgentIdentity` nodes claim the same former login.
 * @param {String} target Normalized `@<handle>` former login.
 * @param {String[]} ownerIds Sorted canonical `@<identity>` owner ids.
 * @returns {Error}
 * @private
 */
function createAmbiguousFormerLoginError(target, ownerIds) {
    return new Error(
        `Ambiguous former login '${target}': claimed by multiple AgentIdentity nodes (${ownerIds.join(', ')}). Address the canonical recipient directly.`
    );
}

/**
 * @summary Indexes every normalized `formerLogins` token across `AgentIdentity` nodes to its claiming canonical owner ids.
 * @param {Object[]} nodes `AgentIdentity` graph node records.
 * @returns {Map<String, Set<String>>}
 * @private
 */
function buildFormerLoginOwnerMap(nodes) {
    const tokenOwners = new Map();
    if (!Array.isArray(nodes)) return tokenOwners;

    for (const node of nodes) {
        if ((node?.label && node.label !== 'AgentIdentity') || (node?.type && node.type !== 'AgentIdentity')) {
            continue;
        }
        const ownerId = normalizeAgentIdentityNodeId(node?.id);
        if (!ownerId) continue;

        const formerLogins = Array.isArray(node?.properties?.formerLogins) ? node.properties.formerLogins : [];
        for (const raw of formerLogins) {
            const token = normalizeFormerLoginToken(raw);
            if (!token) continue;
            let owners = tokenOwners.get(token);
            if (!owners) {
                owners = new Set();
                tokenOwners.set(token, owners);
            }
            owners.add(ownerId);
        }
    }

    return tokenOwners;
}

/**
 * @summary Filters an identity's `formerLogins` down to entries uniquely claimed by `ownerId` in `nodes`.
 * @param {Object[]} nodes `AgentIdentity` graph node records.
 * @param {String} ownerId Canonical `@<identity>` owner id.
 * @param {Array<*>} [formerLogins=[]] Candidate `formerLogins` array on the owner node.
 * @returns {String[]}
 */
export function filterUniqueFormerLogins(nodes, ownerId, formerLogins = []) {
    if (!Array.isArray(formerLogins) || formerLogins.length === 0) return [];

    const
        normalizedOwner = normalizeAgentIdentityNodeId(ownerId),
        tokenOwners     = buildFormerLoginOwnerMap(nodes);

    return formerLogins.filter(raw => {
        const token  = normalizeFormerLoginToken(raw);
        const owners = token ? tokenOwners.get(token) : null;
        return Boolean(owners && owners.size === 1 && owners.has(normalizedOwner));
    });
}

/**
 * @summary Resolves candidate former-login spelling(s) against an in-memory `AgentIdentity` node array,
 * distinguishing unanswered (`0` owners), uniquely resolved (`1` owner), and ambiguous (`>= 2` owners).
 * @param {Object[]} nodes `AgentIdentity` graph node records.
 * @param {*|Array<*>} candidates Single handle or candidate spellings (e.g. `[preNormalize, postNormalize]`).
 * @returns {{status: 'unanswered', alias: null, ownerIds: Array<String>} | {status: 'resolved', alias: Object, ownerIds: Array<String>, node: Object} | {status: 'ambiguous', target: String, ownerIds: Array<String>}}
 */
export function resolveFormerLoginOwnership(nodes, candidates) {
    const
        rawList = Array.isArray(candidates) ? candidates : [candidates],
        targets = [...new Set(rawList.map(normalizeAliasLookupTarget).filter(Boolean))];

    if (targets.length === 0 || !Array.isArray(nodes) || nodes.length === 0) {
        return {status: 'unanswered', alias: null, ownerIds: []};
    }

    for (const target of targets) {
        const owners = new Map();
        for (const node of nodes) {
            if ((node?.label && node.label !== 'AgentIdentity') || (node?.type && node.type !== 'AgentIdentity')) {
                continue;
            }
            const formerLogins = Array.isArray(node?.properties?.formerLogins) ? node.properties.formerLogins : [];
            if (!formerLogins.some(raw => normalizeFormerLoginToken(raw) === target)) continue;

            const canonicalId = normalizeAgentIdentityNodeId(node?.id);
            if (canonicalId && !owners.has(canonicalId)) {
                owners.set(canonicalId, node);
            }
        }

        if (owners.size >= 2) {
            return {
                status  : 'ambiguous',
                target,
                ownerIds: [...owners.keys()].sort()
            };
        }

        if (owners.size === 1) {
            const
                [[canonicalId, match]] = owners.entries(),
                displayName            = match.properties?.displayName || match.properties?.name || match.name || canonicalId,
                githubLogin            = (match.properties?.githubLogin || canonicalId).replace(/^@+/, ''),
                formerLogins           = Object.freeze(
                    filterUniqueFormerLogins(nodes, canonicalId, match.properties.formerLogins)
                );

            return {
                status  : 'resolved',
                ownerIds: [canonicalId],
                node    : match,
                alias   : Object.freeze({
                    id         : canonicalId,
                    githubLogin,
                    displayName,
                    formerLogin: target,
                    formerLogins,
                    notice     : `${target} resolved to ${canonicalId} (${displayName})`
                })
            };
        }
    }

    return {status: 'unanswered', alias: null, ownerIds: []};
}

/**
 * @summary Resolves a former maintainer handle (`@old-handle`, bare, or `AGENT:`-prefixed) or candidate list
 * against the active plane's `AgentIdentity` graph nodes (`properties.formerLogins`).
 * @param {Object|null|undefined} sqliteDb Graph SQLite connection (`db.storage.db`).
 * @param {*|Array<*>} handleOrCandidates Candidate handle, mailbox target, or candidate spellings array.
 * @param {Object} [options]
 * @param {Object[]} [options.nodes] Optional pre-read `AgentIdentity` nodes to share one graph scan across filters.
 * @returns {Readonly<{id: String, githubLogin: String, displayName: String, formerLogin: String, formerLogins: ReadonlyArray<String>, notice: String}>|null}
 * @throws {Error} When two or more `AgentIdentity` nodes claim the same former login.
 */
export function resolveGraphFormerLoginAlias(sqliteDb, handleOrCandidates, {nodes} = {}) {
    const identityNodes = nodes ?? (
        sqliteDb && typeof sqliteDb.prepare === 'function'
            ? readAgentIdentityNodes(sqliteDb)
            : null
    );
    if (!identityNodes) return null;

    const ownership = resolveFormerLoginOwnership(identityNodes, handleOrCandidates);
    if (ownership.status === 'ambiguous') {
        throw createAmbiguousFormerLoginError(ownership.target, ownership.ownerIds);
    }

    return ownership.status === 'resolved' ? ownership.alias : null;
}

/**
 * @summary Resolves one direct mailbox identity to its canonical id and uniquely-owned `formerLogins` list
 * in a single `AgentIdentity` graph read so storage-variant expansion never issues two queries.
 * @param {Object|null|undefined} sqliteDb Graph SQLite connection (`db.storage.db`).
 * @param {String} normalized Normalized `@<identity>` handle.
 * @param {Object} [options]
 * @param {Object[]} [options.nodes] Optional pre-read `AgentIdentity` nodes.
 * @returns {{canonical: String, formerLogins: String[]}}
 * @throws {Error} When `normalized` is claimed as a former login by two or more `AgentIdentity` nodes.
 */
export function resolveGraphIdentityStorageParts(sqliteDb, normalized, {nodes} = {}) {
    if (typeof normalized !== 'string' || !normalized) {
        return {canonical: normalized, formerLogins: []};
    }

    const identityNodes = nodes ?? (
        sqliteDb && typeof sqliteDb.prepare === 'function'
            ? readAgentIdentityNodes(sqliteDb)
            : null
    );
    if (!identityNodes) {
        return {canonical: normalized, formerLogins: []};
    }

    const ownership = resolveFormerLoginOwnership(identityNodes, normalized);
    if (ownership.status === 'ambiguous') {
        throw createAmbiguousFormerLoginError(ownership.target, ownership.ownerIds);
    }
    if (ownership.status === 'resolved') {
        return {
            canonical   : ownership.ownerIds[0],
            formerLogins: [...ownership.alias.formerLogins]
        };
    }

    const directNode = identityNodes.find(node => normalizeAgentIdentityNodeId(node?.id) === normalized);
    return {
        canonical   : normalized,
        formerLogins: filterUniqueFormerLogins(identityNodes, normalized, directNode?.properties?.formerLogins)
    };
}

/**
 * @summary Captures compact plain-JSON endpoint facts from the plane's graph for durable WAL replay.
 * @param {Object|null|undefined} db Graph database facade (`GraphService.db`).
 * @param {Iterable<*>} ids Endpoint ids (`[sentBy, to, ...broadcastRecipients]`).
 * @returns {Object|null} Map keyed by canonical `@<identity>` id, or `null` when none matched.
 */
export function captureWalEndpointFacts(db, ids) {
    if (!db || !ids) return null;

    const facts = {};
    for (const id of new Set(ids)) {
        if (typeof id !== 'string' || !id || WAL_ENDPOINT_SKIP_IDS.has(id)) continue;
        if (id.startsWith('role:') || id.startsWith('human:') || !id.startsWith('@')) continue;

        const node = readNodeForEndpointFact(db, id);
        if (!node) continue;

        const label = readNodeField(node, 'label') || readNodeField(node, 'type');
        if (label !== 'AgentIdentity') continue;

        const
            props       = readNodeField(node, 'properties') || {},
            name        = readNodeField(node, 'name') || props.name,
            description = readNodeField(node, 'description') || props.description,
            properties  = sanitizeIdentityFactProperties(props);

        facts[id] = {
            type: 'AgentIdentity',
            name: (typeof name === 'string' && name) ? name : (id.slice(1) || id),
            ...(typeof description === 'string' && description ? {description} : {}),
            properties
        };
    }

    return Object.keys(facts).length > 0 ? facts : null;
}

/**
 * @summary Returns a safe endpoint restore spec for replaying accepted mailbox WAL records after graph loss.
 * @param {String} id Graph node id required by a delivery-critical mailbox edge.
 * @param {Object|null} [endpointFacts=null] Optional WAL-captured `routing.endpointFacts` map.
 * @returns {Object|null}
 */
export function getMailboxEndpointRestoreSpec(id, endpointFacts = null) {
    if (typeof id !== 'string' || id.length === 0) return null;
    if (id === SYSTEM_SENDER.id) return SYSTEM_SENDER;

    if (id === BROADCAST_SENTINEL.id) {
        return {
            id        : BROADCAST_SENTINEL.id,
            type      : BROADCAST_SENTINEL.type,
            name      : BROADCAST_SENTINEL.name,
            properties: {
                accountType               : 'sentinel',
                trustTier                 : BROADCAST_SENTINEL.properties.trustTier,
                restoredFromMessageWal    : true,
                restoredFromMessageWalOnly: true
            }
        };
    }

    if (id.startsWith('@')) {
        const fact = endpointFacts && typeof endpointFacts === 'object' && Object.hasOwn(endpointFacts, id)
            ? endpointFacts[id]
            : null;

        if (fact && fact.type === 'AgentIdentity' && fact.properties && typeof fact.properties === 'object' && !Array.isArray(fact.properties)) {
            return {
                id,
                type: 'AgentIdentity',
                name: (typeof fact.name === 'string' && fact.name) ? fact.name : (id.slice(1) || id),
                ...(typeof fact.description === 'string' && fact.description ? {description: fact.description} : {}),
                properties: {
                    ...sanitizeIdentityFactProperties(fact.properties),
                    accountType           : 'wal-restored',
                    restoredFromMessageWal: true
                }
            };
        }

        return {
            id,
            type       : 'AgentIdentity',
            name       : id.slice(1) || id,
            description: 'Mailbox endpoint restored from accepted message WAL so durable messages remain addressable after graph repair.',
            properties : {
                accountType               : 'wal-restored',
                restoredFromMessageWal    : true,
                restoredFromMessageWalOnly: true
            }
        };
    }

    if (id.startsWith('role:')) {
        return {
            id,
            type      : 'ROLE',
            name      : id,
            properties: {restoredFromMessageWal: true}
        };
    }

    if (id.startsWith('human:')) {
        return {
            id,
            type      : 'HUMAN',
            name      : id,
            properties: {restoredFromMessageWal: true}
        };
    }

    return null;
}
