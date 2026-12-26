import {normalizeUserId} from '../../../mcp/server/shared/services/RequestContextService.mjs';
import {
    DEFAULT_CONCEPT_TENANT_ID,
    extractTenantFromGraphId,
    normalizeTenantId,
    parseConceptId,
    parseTenantExtNodeId,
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
 * @summary Sentinel tenant scope returned by {@link resolveRlsTenantId} ONLY when the active
 * async stack explicitly declared itself a plane daemon (`RequestContextService.runAsDaemon`).
 * Requests without a login carry `null` instead and fail closed to core-only visibility.
 * @type {Symbol}
 */
export const DAEMON_TENANT_SCOPE = Symbol('daemon-tenant-scope');

/**
 * @summary Returns `true` when `rcs` represents an explicitly declared plane daemon context.
 * @param {Object|null|undefined} rcs The request-bound RequestContextService.
 * @returns {Boolean}
 */
export function isDaemonContext(rcs) {
    return Boolean(rcs?.isDaemon?.() || rcs?.get?.()?.daemon === true);
}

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
 * 1. Explicit plane daemon context (`RequestContextService.runAsDaemon`): returns an optional
 *    narrowing `explicitTenantId`, or {@link DAEMON_TENANT_SCOPE} to read across all tenants.
 * 2. Explicit server-bound `RequestContextService.getTenantId()`: separates dual-membership
 *    principals who share one `userId` across multiple tenants.
 * 3. Active `RequestContextService.getUserId()` / `getAgentIdentityNodeId()`: preserves
 *    single-tenant-per-user requests binding only one principal identity.
 * 4. Optional caller-supplied `explicitTenantId` ONLY when no request context object is bound.
 * 5. Absent/unauthenticated request context (`RequestContextService.run({})` or non-daemon caller
 *    without a login): returns `null`, which {@link isEntityTenantVisible} and
 *    {@link buildTenantSqlFilter} gate fail-closed to core-only visibility.
 *
 * @param {Object|null|undefined} rcs The request-bound RequestContextService.
 * @param {String|null} [explicitTenantId=null] Optional narrowing or daemon-mode tenant filter.
 * @returns {String|Symbol|null} Normalized tenant identifier, {@link DAEMON_TENANT_SCOPE}, or `null` (core-only).
 */
export function resolveRlsTenantId(rcs, explicitTenantId = null) {
    const explicit = normalizeTenantId(explicitTenantId);

    if (isDaemonContext(rcs)) {
        return explicit || DAEMON_TENANT_SCOPE;
    }

    const
        contextTenant = normalizeTenantId(rcs?.getTenantId?.()),
        contextUser   = normalizeTenantId(rcs?.getUserId?.() ?? rcs?.getAgentIdentityNodeId?.());

    if (contextTenant) return contextTenant;
    if (contextUser)   return contextUser;

    // An active request context with no login (e.g. RequestContextService.run({})) must never
    // accept a caller-supplied tenantId to widen past core-only visibility.
    if (rcs?.get?.() !== undefined) {
        return null;
    }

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

    // Never stamp request-scoped tenantId onto global (`userId: null`) nodes or edges.
    if (rawCtxTenantId && properties.tenantId === undefined && properties.userId !== null) {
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
 *
 * Only an explicitly declared daemon ({@link DAEMON_TENANT_SCOPE} or `daemon: true`) can read
 * across non-core tenants. A request without a login (`requesterTenantId == null`) fails closed
 * to core-only visibility (`sharedTenantId` + untagged rows) and never sees private tenant rows.
 *
 * @param {Object|null} entity Graph node or edge.
 * @param {String|Symbol|null} requesterTenantId Active requester tenant, {@link DAEMON_TENANT_SCOPE}, or `null` (core-only).
 * @param {Object} [options]
 * @param {String} [options.sharedTenantId=DEFAULT_CONCEPT_TENANT_ID] Shared core corpus tenant.
 * @param {Boolean} [options.includeShared=true] Whether the shared core tenant is visible alongside own tenant.
 * @param {Boolean} [options.daemon=false] Explicit daemon override permitting cross-tenant reads.
 * @returns {Boolean}
 */
export function isEntityTenantVisible(entity, requesterTenantId, {
    sharedTenantId = DEFAULT_CONCEPT_TENANT_ID,
    includeShared  = true,
    daemon         = false
} = {}) {
    if (!entity) return false;

    const entityTenant = extractEntityTenantId(entity);

    if (entityTenant === CROSS_TENANT_EDGE_SENTINEL) {
        return false;
    }

    if (daemon === true || requesterTenantId === DAEMON_TENANT_SCOPE) {
        return true;
    }

    if (!entityTenant) {
        return true;
    }

    const activeTenant = typeof requesterTenantId === 'symbol' ? null : normalizeTenantId(requesterTenantId);

    if (activeTenant && entityTenant === activeTenant) {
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
 *
 * Only an explicitly declared daemon ({@link DAEMON_TENANT_SCOPE} or `daemon: true`) omits the
 * SQL tenant clause. An unauthenticated request (`requesterTenantId == null`) is restricted at the
 * SQL layer to untagged rows plus `sharedTenantId` (core-only).
 *
 * @param {String|Symbol|null} requesterTenantId Active requester tenant, {@link DAEMON_TENANT_SCOPE}, or `null`.
 * @param {Object} [options]
 * @param {String} [options.sharedTenantId=DEFAULT_CONCEPT_TENANT_ID]
 * @param {Boolean} [options.includeShared=true]
 * @param {Boolean} [options.daemon=false]
 * @returns {{clause: String, params: Array}}
 */
export function buildTenantSqlFilter(requesterTenantId, {
    sharedTenantId = DEFAULT_CONCEPT_TENANT_ID,
    includeShared  = true,
    daemon         = false
} = {}) {
    if (daemon === true || requesterTenantId === DAEMON_TENANT_SCOPE) {
        return {clause: '', params: []};
    }

    const
        tenantExpr   = "COALESCE(json_extract(data, '$.properties.tenantId'), json_extract(data, '$.properties.tenant'))",
        activeTenant = typeof requesterTenantId === 'symbol' ? null : normalizeTenantId(requesterTenantId),
        shared       = includeShared ? normalizeTenantId(sharedTenantId) : null;

    if (!activeTenant) {
        return shared
            ? {clause: `AND (${tenantExpr} IS NULL OR ${tenantExpr} = ?)`, params: [shared]}
            : {clause: `AND ${tenantExpr} IS NULL`, params: []};
    }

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
                fileId     = parseTenantFileNodeId(id),
                extId      = parseTenantExtNodeId(id);

            if (label === 'CONCEPT' || conceptId.qualified) {
                return (propTenant || conceptId.tenant) === normalizedTenant;
            }

            if (label === 'FILE' && (fileId.qualified || properties.isConceptEdgeStub === true)) {
                return (propTenant || fileId.tenant) === normalizedTenant;
            }

            if (label === 'EXT' && (extId.qualified || properties.isConceptEdgeStub === true)) {
                return (propTenant || extId.tenant) === normalizedTenant;
            }

            return false;
        };

    const sqlite = db.storage?.db;

    if (sqlite) {
        const nodeRows = sqlite.prepare(`
            SELECT id, data
              FROM Nodes
             WHERE json_extract(data, '$.label') IN ('CONCEPT', 'FILE', 'EXT')
                OR id LIKE 'concept:%'
                OR id LIKE 'file:%'
                OR id LIKE 'ext:%'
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
