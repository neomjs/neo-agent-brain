import {normalizeUserId} from '../../../mcp/server/shared/services/RequestContextService.mjs';
import {
    DEFAULT_CONCEPT_TENANT_ID,
    extractTenantFromGraphId,
    normalizeTenantId,
    parseConceptId,
    parseTenantFileNodeId
} from '../../shared/conceptIdentity.mjs';

/**
 * @module ai/services/memory-core/helpers/graphRlsVisibility
 * @summary Canonical row-level-security and tenant-isolation predicates for the Native Edge Graph.
 *
 * Enforces two orthogonal isolation axes at every graph read and walk boundary:
 * 1. **Tenant boundary (outer hard gate):** a node or edge carrying tenant ownership (via
 *    `properties.tenantId`, `properties.tenant`, or a tenant-qualified `concept:`/`file:` graph ID)
 *    is visible ONLY when its tenant matches the active request's resolved `tenantId` (or the
 *    shared core corpus tenant `neo-shared` when `includeShared` is enabled). Neither a matching
 *    `userId` (same principal holding dual-tenant memberships), nor `userId: null`, nor
 *    `visibility: 'team'`, nor `sharedEntity: true` can cross a tenant boundary.
 * 2. **Principal RLS (inner gate):** unchanged userId / `sharedEntity` / `visibility: 'team'` check
 *    over non-tenant or same-tenant records.
 */

const CROSS_TENANT_EDGE_SENTINEL = Symbol('cross-tenant-edge');

/**
 * @summary Resolves the canonical (normalized, no-`@`) RLS userId for the acting request.
 * @param {Object|null|undefined} rcs The request-bound RequestContextService.
 * @returns {String|null} Normalized userId, or null when no identity is bound.
 */
export function resolveRlsUserId(rcs) {
    const raw = rcs?.getUserId?.() ?? rcs?.getAgentIdentityNodeId?.() ?? null;
    return raw == null ? null : normalizeUserId(raw);
}

/**
 * @summary Resolves the active tenant gate for the acting request.
 *
 * Precedence:
 * 1. Explicit server-bound `RequestContextService.getTenantId()` — separates dual-membership
 *    principals who share one `userId` across multiple tenants (AC-3).
 * 2. Active `RequestContextService.getUserId()` — preserves single-tenant-per-user requests that
 *    bind only `{userId}`.
 * 3. Optional caller-supplied `explicitTenantId` ONLY when no request context is bound (an explicit
 *    argument can never widen past a server-bound request context).
 *
 * @param {Object|null|undefined} rcs The request-bound RequestContextService.
 * @param {String|null} [explicitTenantId=null] Optional narrowing or daemon-mode tenant filter.
 * @returns {String|null} Normalized active tenant identifier, or null in unscoped daemon mode.
 */
export function resolveRlsTenantId(rcs, explicitTenantId = null) {
    const
        contextTenant = normalizeTenantId(rcs?.getTenantId?.()),
        contextUser   = normalizeTenantId(rcs?.getUserId?.()),
        explicit      = normalizeTenantId(explicitTenantId);

    if (contextTenant) return contextTenant;
    if (contextUser)   return contextUser;

    return explicit;
}

/**
 * @summary Resolves both RLS isolation keys for the acting request in one call.
 * @param {Object|null|undefined} rcs The request-bound RequestContextService.
 * @param {String|null} [explicitTenantId=null] Optional explicit tenant filter.
 * @returns {{userId: String|null, tenantId: String|null}}
 */
export function resolveRlsContext(rcs, explicitTenantId = null) {
    return {
        userId  : resolveRlsUserId(rcs),
        tenantId: resolveRlsTenantId(rcs, explicitTenantId)
    };
}

/**
 * @summary Stamps active request-context `userId` and explicit `tenantId` onto a mutable properties
 * object whenever those keys are not already present.
 * @param {Object} properties Mutable properties target.
 * @param {Object|null|undefined} rcs Active RequestContextService.
 * @returns {Object} The mutated `properties` object.
 */
export function stampRequestContextIdentity(properties, rcs) {
    const
        currentUserId  = resolveRlsUserId(rcs),
        rawCtxTenantId = rcs?.getTenantId?.();

    if (currentUserId !== null && properties.userId === undefined) {
        properties.userId = currentUserId;
    }

    if (rawCtxTenantId && properties.tenantId === undefined) {
        properties.tenantId = normalizeUserId(rawCtxTenantId);
    }

    return properties;
}

/**
 * @summary Extracts the owning tenant identifier from a graph node or edge snapshot.
 *
 * Inspects explicit `properties.tenantId` / `properties.tenant` first, then falls back to
 * tenant-qualified graph IDs (`concept:<tenant>...` / `file:<tenant>...`) on the node itself or
 * on an edge's `source` and `target` endpoints. If an edge connects two distinct tenants, returns
 * a fail-closed mismatch sentinel.
 *
 * @param {Object|null} entity Graph node or edge (Record or plain object).
 * @returns {String|Symbol|null} Normalized tenant ID, fail-closed sentinel, or `null` when unscoped.
 */
export function extractEntityTenantId(entity) {
    if (!entity) return null;

    const
        isRecord   = Boolean(entity.isRecord),
        properties = (isRecord ? entity.get('properties') : entity.properties) || {},
        explicit   = normalizeTenantId(properties.tenantId ?? properties.tenant),
        id         = isRecord ? entity.get('id')     : entity.id,
        source     = isRecord ? entity.get('source') : entity.source,
        target     = isRecord ? entity.get('target') : entity.target;

    if (source !== undefined || target !== undefined) {
        const
            sourceTenant = extractTenantFromGraphId(source),
            targetTenant = extractTenantFromGraphId(target),
            tenants      = new Set([explicit, sourceTenant, targetTenant].filter(Boolean));

        if (tenants.size > 1) {
            return CROSS_TENANT_EDGE_SENTINEL;
        }

        return tenants.size === 1 ? [...tenants][0] : null;
    }

    const idTenant = extractTenantFromGraphId(id);

    if (explicit && idTenant && explicit !== idTenant) {
        return CROSS_TENANT_EDGE_SENTINEL;
    }

    return explicit || idTenant || null;
}

/**
 * @summary Evaluates the hard outer tenant boundary for one graph node or edge.
 * @param {Object|null} entity Graph node or edge.
 * @param {String|null} requesterTenantId Active requester tenant, or null in unscoped daemon mode.
 * @param {Object} [options]
 * @param {String} [options.sharedTenantId=DEFAULT_CONCEPT_TENANT_ID] Shared core corpus tenant.
 * @param {Boolean} [options.includeShared=true] Whether the shared core tenant is visible alongside own tenant.
 * @returns {Boolean}
 */
export function isEntityTenantVisible(entity, requesterTenantId, {
    sharedTenantId = DEFAULT_CONCEPT_TENANT_ID,
    includeShared  = true
} = {}) {
    if (!entity) return false;

    const entityTenant = extractEntityTenantId(entity);

    if (entityTenant === CROSS_TENANT_EDGE_SENTINEL) {
        return false;
    }

    const activeTenant = normalizeTenantId(requesterTenantId);

    if (!activeTenant) {
        return true;
    }

    if (!entityTenant) {
        return true;
    }

    if (entityTenant === activeTenant) {
        return true;
    }

    return Boolean(includeShared && sharedTenantId && entityTenant === normalizeTenantId(sharedTenantId));
}

/**
 * @summary Applies canonical row visibility (tenant boundary + userId RLS) to a node or edge snapshot.
 * @param {Object|null} entity Graph node or edge (Record or plain object).
 * @param {String|null} requesterUserId Normalized acting userId, or null.
 * @param {String|null} [requesterTenantId=null] Normalized acting tenantId, or null.
 * @param {Object} [options] Optional tenant visibility flags (`sharedTenantId`, `includeShared`).
 * @returns {Boolean} true when the entity is visible to the requester.
 */
export function isRlsVisible(entity, requesterUserId, requesterTenantId = null, options = {}) {
    if (!entity) {
        return false;
    }

    if (!isEntityTenantVisible(entity, requesterTenantId, options)) {
        return false;
    }

    const properties  = (entity.isRecord ? entity.get('properties') : entity.properties) || {},
          ownerUserId = properties.userId;

    return ownerUserId == null                              ||
           normalizeUserId(ownerUserId) === requesterUserId ||
           properties.sharedEntity === 1                    ||
           properties.sharedEntity === true                 ||
           properties.visibility === 'team';
}

/**
 * @summary Builds the SQL tenant-gate clause and bound parameters for `Nodes` / `Edges` queries.
 * @param {String|null} requesterTenantId Active requester tenant, or null.
 * @param {Object} [options]
 * @param {String} [options.sharedTenantId=DEFAULT_CONCEPT_TENANT_ID]
 * @param {Boolean} [options.includeShared=true]
 * @returns {{clause: String, params: Array}}
 */
export function buildTenantSqlFilter(requesterTenantId, {
    sharedTenantId = DEFAULT_CONCEPT_TENANT_ID,
    includeShared  = true
} = {}) {
    const activeTenant = normalizeTenantId(requesterTenantId);

    if (!activeTenant) {
        return {clause: '', params: []};
    }

    const
        tenantExpr = "COALESCE(json_extract(data, '$.properties.tenantId'), json_extract(data, '$.properties.tenant'))",
        shared     = includeShared ? normalizeTenantId(sharedTenantId) : null;

    if (shared && shared !== activeTenant) {
        return {
            clause: `AND (${tenantExpr} IS NULL OR ${tenantExpr} = ? OR ${tenantExpr} = ?)`,
            params: [activeTenant, shared]
        };
    }

    return {
        clause: `AND (${tenantExpr} IS NULL OR ${tenantExpr} = ?)`,
        params: [activeTenant]
    };
}

/**
 * @summary Deletes all projected `CONCEPT` nodes, tenant-scoped `FILE` stubs, and tenant-owned edges
 * belonging to `tenantId` from the Native Edge Graph while leaving all other tenants intact.
 *
 * Operates directly on the authoritative tenant key (`properties.tenantId`, `properties.tenant`,
 * or tenant-qualified `concept:` / `file:` IDs), never on `userId`, so a dual-membership principal
 * deleting tenant A leaves tenant B completely intact.
 *
 * @param {Object} db Mounted `GraphService.db` instance.
 * @param {Object} options
 * @param {String} options.tenantId Required tenant identifier to remove.
 * @param {Boolean} [options.dryRun=false] When `true`, computes deletion counts without mutating SQLite.
 * @returns {{ok: Boolean, tenantId: String, dryRun: Boolean, deletedNodes: Number, deletedEdges: Number, deletedNodeIds: String[]}}
 */
export function deleteTenantConceptGraphRows(db, {tenantId, dryRun = false} = {}) {
    const normalizedTenant = normalizeTenantId(tenantId);

    if (!normalizedTenant) {
        throw new TypeError('deleteTenantConceptGraphRows: a non-empty tenantId is required.');
    }

    if (!db) {
        return {ok: true, tenantId: normalizedTenant, dryRun: Boolean(dryRun), deletedNodes: 0, deletedEdges: 0, deletedNodeIds: []};
    }

    const
        targetNodeIds = new Set(),
        targetEdgeIds = new Set(),
        matchesNode   = node => {
            if (!node) return false;
            const
                id         = node.isRecord ? node.get('id')         : node.id,
                label      = node.isRecord ? node.get('label')      : node.label,
                properties = (node.isRecord ? node.get('properties') : node.properties) || {},
                propTenant = normalizeTenantId(properties.tenantId ?? properties.tenant),
                conceptId  = parseConceptId(id),
                fileId     = parseTenantFileNodeId(id);

            if (label === 'CONCEPT' || conceptId.qualified) {
                return (propTenant || conceptId.tenant) === normalizedTenant;
            }

            if (label === 'FILE' && (fileId.qualified || properties.isConceptEdgeStub === true)) {
                return (propTenant || fileId.tenant) === normalizedTenant;
            }

            return false;
        };

    const sqlite = db.storage?.db;

    if (sqlite) {
        const nodeRows = sqlite.prepare(`
            SELECT id, data
              FROM Nodes
             WHERE json_extract(data, '$.label') IN ('CONCEPT', 'FILE')
                OR id LIKE 'concept:%'
                OR id LIKE 'file:%'
        `).all();

        for (const row of nodeRows) {
            let parsed;
            try {
                parsed = JSON.parse(row.data);
            } catch {
                continue;
            }

            if (matchesNode(parsed)) {
                targetNodeIds.add(row.id);
            }
        }

        const edgeRows = sqlite.prepare('SELECT id, source, target, data FROM Edges').all();

        for (const row of edgeRows) {
            let parsed;
            try {
                parsed = JSON.parse(row.data);
            } catch {
                parsed = {id: row.id, source: row.source, target: row.target, properties: {}};
            }

            const
                propTenant = normalizeTenantId(parsed?.properties?.tenantId ?? parsed?.properties?.tenant),
                idTenant   = extractTenantFromGraphId(row.source) || extractTenantFromGraphId(row.target);

            if (targetNodeIds.has(row.source) || targetNodeIds.has(row.target) || propTenant === normalizedTenant || idTenant === normalizedTenant) {
                targetEdgeIds.add(row.id);
            }
        }
    } else {
        for (const node of db.nodes?.items || []) {
            if (matchesNode(node)) {
                targetNodeIds.add(node.isRecord ? node.get('id') : node.id);
            }
        }

        for (const edge of db.edges?.items || []) {
            const
                id         = edge.isRecord ? edge.get('id')         : edge.id,
                source     = edge.isRecord ? edge.get('source')     : edge.source,
                target     = edge.isRecord ? edge.get('target')     : edge.target,
                properties = (edge.isRecord ? edge.get('properties') : edge.properties) || {},
                propTenant = normalizeTenantId(properties.tenantId ?? properties.tenant);

            if (targetNodeIds.has(source) || targetNodeIds.has(target) || propTenant === normalizedTenant) {
                targetEdgeIds.add(id);
            }
        }
    }

    const deletedNodeIds = [...targetNodeIds].sort();

    if (!dryRun && (deletedNodeIds.length > 0 || targetEdgeIds.size > 0)) {
        const executeDelete = () => {
            if (sqlite) {
                db.storage.assertTestWriteIsolated();
                const delEdge = sqlite.prepare('DELETE FROM Edges WHERE id = ?');
                const delNode = sqlite.prepare('DELETE FROM Nodes WHERE id = ?');

                db.withStorageWriter(() => {
                    sqlite.transaction(() => {
                        for (const edgeId of targetEdgeIds) {
                            delEdge.run(edgeId);
                        }
                        for (const nodeId of deletedNodeIds) {
                            delNode.run(nodeId);
                        }
                    }).immediate();
                });

                const wasAutoSave = db.autoSave;
                db.autoSave = false;
                try {
                    for (const edgeId of targetEdgeIds) {
                        if (db.edges.get(edgeId)) db.edges.remove(edgeId);
                    }
                    for (const nodeId of deletedNodeIds) {
                        if (db.nodes.get(nodeId)) db.nodes.remove(nodeId);
                        db.vicinityLoadedNodes?.delete(nodeId);
                    }
                } finally {
                    db.autoSave = wasAutoSave;
                }
            } else {
                for (const edgeId of targetEdgeIds) {
                    if (db.edges.get(edgeId)) db.removeEdge(edgeId);
                }
                for (const nodeId of deletedNodeIds) {
                    if (db.nodes.get(nodeId)) db.removeNode(nodeId);
                }
            }
        };

        if (db.isExecutingTransaction || typeof db.transaction !== 'function') {
            executeDelete();
        } else {
            db.transaction(executeDelete);
        }
    }

    return {
        ok          : true,
        tenantId    : normalizedTenant,
        dryRun      : Boolean(dryRun),
        deletedNodes: deletedNodeIds.length,
        deletedEdges: targetEdgeIds.size,
        deletedNodeIds
    };
}
