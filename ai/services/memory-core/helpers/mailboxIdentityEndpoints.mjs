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
    ALLOWED_FACT_PROPS    = ['accountType', 'displayName', 'githubLogin', 'trustTier'];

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
 * @summary Resolves a former maintainer handle (`@old-handle`, bare, or `AGENT:`-prefixed) against
 * the active plane's `AgentIdentity` graph nodes (`properties.formerLogins`).
 * @param {Object|null|undefined} sqliteDb Graph SQLite connection (`db.storage.db`).
 * @param {*} handle Candidate handle or mailbox target.
 * @returns {Readonly<{id: String, githubLogin: String, displayName: String, formerLogin: String, formerLogins: ReadonlyArray<String>, notice: String}>|null}
 */
export function resolveGraphFormerLoginAlias(sqliteDb, handle) {
    if (!sqliteDb || typeof sqliteDb.prepare !== 'function') return null;

    const target = normalizeAliasLookupTarget(handle);
    if (!target) return null;

    const match = readAgentIdentityNodes(sqliteDb).find(node =>
        Array.isArray(node.properties?.formerLogins) &&
        node.properties.formerLogins.some(raw => normalizeFormerLoginToken(raw) === target)
    );
    if (!match) return null;

    const
        canonicalId  = normalizeAgentIdentityNodeId(match.id),
        displayName  = match.properties?.displayName || match.properties?.name || match.name || canonicalId,
        githubLogin  = (match.properties?.githubLogin || canonicalId).replace(/^@+/, ''),
        formerLogins = Object.freeze([...match.properties.formerLogins]);

    return Object.freeze({
        id         : canonicalId,
        githubLogin,
        displayName,
        formerLogin: target,
        formerLogins,
        notice     : `${target} resolved to ${canonicalId} (${displayName})`
    });
}

/**
 * @summary Resolves one direct mailbox identity to its canonical id and `formerLogins` list in a
 * single `AgentIdentity` graph read so storage-variant expansion never issues two queries.
 * @param {Object|null|undefined} sqliteDb Graph SQLite connection (`db.storage.db`).
 * @param {String} normalized Normalized `@<identity>` handle.
 * @returns {{canonical: String, formerLogins: String[]}}
 */
export function resolveGraphIdentityStorageParts(sqliteDb, normalized) {
    if (!sqliteDb || typeof sqliteDb.prepare !== 'function' || typeof normalized !== 'string' || !normalized) {
        return {canonical: normalized, formerLogins: []};
    }

    const
        nodes  = readAgentIdentityNodes(sqliteDb),
        target = normalizeAliasLookupTarget(normalized);

    let directNode = null;
    for (const node of nodes) {
        const formerLogins = Array.isArray(node.properties?.formerLogins) ? node.properties.formerLogins : [];
        if (target && formerLogins.some(raw => normalizeFormerLoginToken(raw) === target)) {
            return {canonical: normalizeAgentIdentityNodeId(node.id), formerLogins};
        }
        if (!directNode && normalizeAgentIdentityNodeId(node.id) === normalized) {
            directNode = node;
        }
    }

    return {
        canonical   : normalized,
        formerLogins: Array.isArray(directNode?.properties?.formerLogins) ? directNode.properties.formerLogins : []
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
                properties : sanitizeIdentityFactProperties(fact.properties, {
                    accountType           : 'wal-restored',
                    restoredFromMessageWal: true
                })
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
