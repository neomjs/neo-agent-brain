import Base                           from 'neo.mjs/src/core/Base.mjs';
import GraphService                   from './GraphService.mjs';
import RequestContextService          from '../../mcp/server/shared/services/RequestContextService.mjs';
import WakeSubscriptionService        from './WakeSubscriptionService.mjs';
import logger                         from '../../mcp/server/memory-core/logger.mjs';
import {normalizeAgentIdentityNodeId} from '../../graph/normalizeAgentIdentityNodeId.mjs';

/**
 * @summary The spellings a stored edge may carry for one canonical identity: rows older than the canonical form can lack
 * the `@` or have two. A missing identity has none, so a check without one finds no edge instead of everybody's.
 * @param {String} [identity]
 * @returns {String[]}
 */
const storedSpellings = identity => !identity ? [] : identity.startsWith('@') ? [identity, identity.slice(1), `@${identity}`] : [identity];

/**
 * @summary Service for managing cross-tenant permission edges in the Native Graph.
 *
 * Implements explicit permission checks for the strict-isolation mailbox and
 * memory-sharing model. The default policy is opt-in visibility: permissions
 * are granted via Graph edges representing the capability.
 *
 * Edge Structure:
 * - A permission capability flows from the grantee to the granter.
 * - E.g. Alice `CAN_READ_INBOX_OF` Bob means:
 *   Edge source = Alice (grantee)
 *   Edge target = Bob (granter/owner)
 *   Edge type = `CAN_READ_INBOX_OF`
 *
 * @class Neo.ai.services.memory-core.PermissionService
 * @extends Neo.core.Base
 * @singleton
 */
class PermissionService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.memory-core.PermissionService'
         * @protected
         */
        className: 'Neo.ai.services.memory-core.PermissionService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @member {String[]} validScopes
     * @protected
     * @summary Whitelist of semantic edge types for agent-to-agent permissions.
     * Includes BLOCKED_BY: a negative-intent primitive ensuring hard isolation overrides.
     */
    validScopes = ['CAN_READ_INBOX_OF', 'CAN_READ_MEMORIES_OF', 'CAN_READ_SESSIONS_OF', 'CAN_REPLY_TO', 'BLOCKED_BY']

    /**
     * Grants a permission. The caller is the owner of the resource granting access TO another identity.
     * This creates a graph edge where `source = to` and `target = caller`.
     *
     * @param {Object} opts
     * @param {String} opts.to The agent identity being granted the permission
     * @param {String} opts.scope The permission scope
     * @returns {Promise<Object>}
     */
    async grantPermission({ to, scope }) {
        const boundOwner = RequestContextService.getAgentIdentityNodeId();
        if (!boundOwner) throw RequestContextService.unboundIdentityError('grant permission');
        if (!to) throw new Error("Missing 'to' parameter.");
        if (!scope) throw new Error("Missing 'scope' parameter.");

        const owner = normalizeAgentIdentityNodeId(boundOwner),
            grantee = normalizeAgentIdentityNodeId(to);

        if (!this.validScopes.includes(scope)) {
            throw new Error(`Invalid scope. Must be one of: ${this.validScopes.join(', ')}`);
        }

        // Verify target exists in SQLite directly, not in the in-memory cache. Identity
        // creation is a privileged operation (seedAgentIdentities.mjs); it should NOT be an
        // implicit side-effect of a permission grant. Stubbing with type 'AGENT' + stripped
        // metadata destroys seed data and creates type-inconsistent nodes. Use the same
        // foreign-key style existence guard as graph-link writes.
        const db         = GraphService.requireDb('PermissionService.grantPermission');
        const verifyStmt = db.storage.db.prepare('SELECT count(*) as count FROM Nodes WHERE id = ?');
        if (verifyStmt.get(grantee).count === 0) {
            throw new Error(`Cannot grant ${scope} to ${grantee}: target does not exist. Identity nodes must be pre-seeded via ai/scripts/setup/seedAgentIdentities.mjs.`);
        }

        // The capability belongs to 'to', pointing at 'owner'
        // e.g. "Alice CAN_READ_INBOX_OF Bob" (source: Alice, target: Bob)
        GraphService.linkNodes(grantee, owner, scope, 1.0);
        WakeSubscriptionService.pump().catch(e => logger.error('[wake-pump]', e));
        return { success: true, message: `Granted ${scope} to ${grantee}` };
    }

    /**
     * Revokes a permission. The caller is the owner of the resource revoking access FROM another identity.
     * @param {Object} opts
     * @param {String} opts.to The agent identity losing the permission
     * @param {String} opts.scope The permission scope
     * @returns {Promise<Object>}
     */
    async revokePermission({ to, scope }) {
        const boundOwner = RequestContextService.getAgentIdentityNodeId();
        if (!boundOwner) throw RequestContextService.unboundIdentityError('revoke permission');

        const owner = normalizeAgentIdentityNodeId(boundOwner),
            grantee = normalizeAgentIdentityNodeId(to);

        const db     = GraphService.requireDb('PermissionService.revokePermission'),
              stored = this.findEdges(db, {source: grantee, target: owner, scopes: [scope]});

        if (stored.length > 0) {
            // The edge store deletes what it holds, and a grant from before the last start is in storage only
            db.cacheStoredRows({edges: stored});
            db.edges.remove(stored.map(({id}) => id));
            WakeSubscriptionService.pump().catch(e => logger.error('[wake-pump]', e));
        }

        return { success: true, message: `Revoked ${scope} from ${grantee}` };
    }

    /**
     * @summary Lists the caller's permissions: what it may do to others, and what others may do to it.
     * @param {Object} opts
     * @param {String} [opts.forIdentity] The identity to list permissions for, which can only be the caller.
     * @returns {Promise<Object>}
     */
    async listPermissions({forIdentity} = {}) {
        const boundCaller = RequestContextService.getAgentIdentityNodeId();
        if (!boundCaller) throw RequestContextService.unboundIdentityError('list permissions');

        const identity = normalizeAgentIdentityNodeId(boundCaller),
              targetId = normalizeAgentIdentityNodeId(forIdentity || identity);

        // Prevent arbitrary enumeration of other agents' permissions unless the caller is the target
        if (targetId !== identity) {
            throw new Error(`Unauthorized: Cannot enumerate permissions for ${targetId}`);
        }

        const db = GraphService.requireDb('PermissionService.listPermissions');

        return {
            identity,
            capabilities: this.findEdges(db, {source: identity}).map(({target, type, properties}) => ({
                target   : normalizeAgentIdentityNodeId(target),
                scope    : type,
                timestamp: properties?.timestamp
            })),
            grantedToOthers: this.findEdges(db, {target: identity}).map(({source, type, properties}) => ({
                grantedTo: normalizeAgentIdentityNodeId(source),
                scope    : type,
                timestamp: properties?.timestamp
            }))
        };
    }

    /**
     * @summary The owners who granted one scope to an identity. The mailbox observer asks inside its SQLite
     * transaction, so no revoke of another process falls between the admission and the messages it admits.
     * @param {String} grantee
     * @param {String} scope
     * @returns {String[]} Canonical identities
     */
    getOwners(grantee, scope) {
        const db = GraphService.requireDb('PermissionService.getOwners');

        return this.findEdges(db, {source: normalizeAgentIdentityNodeId(grantee), scopes: [scope]})
            .map(({target}) => normalizeAgentIdentityNodeId(target))
    }

    /**
     * Synchronous check if the caller has the specified permission against the target.
     * @param {String} caller The identity attempting the action
     * @param {String} target The identity that owns the resource
     * @param {String} scope The required scope
     * @returns {Boolean}
     */
    hasPermission(caller, target, scope) {
        caller = normalizeAgentIdentityNodeId(caller);
        target = normalizeAgentIdentityNodeId(target);

        // Broadcasts are pseudo-targets; checking permission against broadcast logic
        // is typically handled at the service layer, but structurally always allowed.
        if (target === 'AGENT:*') return true;

        // Identity always has permission to their own resources
        if (caller === target) return true;

        const db = GraphService.requireDb('PermissionService.hasPermission');

        return this.findEdges(db, {source: caller, target, scopes: [scope]}).length > 0;
    }

    /**
     * @summary Reads permission edges from storage, the only place that holds all of them.
     *
     * The graph cache has an edge once a requester who may see that row loads one of its ends, which after a start
     * nobody has. Whether a permission exists does not depend on who asks, so no row filter applies.
     * @param {Neo.ai.graph.Database} db
     * @param {Object} filter
     * @param {String[]} [filter.scopes=this.validScopes]
     * @param {String} [filter.source] The grantee, as a canonical identity. Leave the key out to read every grantee.
     * @param {String} [filter.target] The owner, as a canonical identity. Leave the key out to read every owner.
     * @returns {Object[]} The edges as stored
     * @protected
     */
    findEdges(db, {scopes = this.validScopes, ...ends}) {
        const filters = [['type', scopes], ...Object.entries(ends).map(([end, identity]) => [end, storedSpellings(identity)])];

        return db.storage.db.prepare(`SELECT id, source, target, type, data FROM Edges WHERE ${
            filters.map(([column, values]) => `${column} IN (${values.map(() => '?').join(', ')})`).join(' AND ')
        }`).all(...filters.flatMap(([, values]) => values))
            .map(({data, ...edge}) => ({...edge, properties: JSON.parse(data).properties}))
    }
}

export default Neo.setupClass(PermissionService);
