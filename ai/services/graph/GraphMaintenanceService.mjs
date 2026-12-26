import Base                                      from 'neo.mjs/src/core/Base.mjs';
import { Memory_StorageRouter as StorageRouter } from '../../services.mjs';
import { Memory_GraphService as GraphService }   from '../../services.mjs';
import logger                                    from '../../mcp/server/memory-core/logger.mjs';

/**
 * Labels nothing writes or reads any more. Every run deletes their edgeless nodes, without the opt-in
 * that protects concepts. A label leaves this list once no deployment can still hold such a node.
 */
const RETIRED_LABELS = Object.freeze(['HARNESS_PRESENCE']);

/**
 * @class Neo.ai.daemons.services.GraphMaintenanceService
 * @extends Neo.core.Base
 * @singleton
 */
class GraphMaintenanceService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.daemons.services.GraphMaintenanceService'
         * @protected
         */
        className: 'Neo.ai.daemons.services.GraphMaintenanceService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Executes unanchored-edge pruning, the removal of retired labels and gated orphaned-`CONCEPT` apoptosis.
     *
     * An edge is unanchored only when an endpoint is missing from storage. The node cache is lazy and
     * LRU-bounded, so a node absent from it is usually just not loaded, and severing on that absence
     * deletes live rows. Without storage attached, the cache is the whole graph and decides alone.
     *
     * Because `GraphService#removeNodes` is storage-exact across both cached and evicted rows, the
     * orphan pass defaults to a dry-run census (`pruneOrphanedConcepts: false`) so automated REM
     * cycles cannot mass-delete edgeless unowned `CONCEPT` survivors without explicit opt-in. When
     * `pruneOrphanedConcepts: true` is passed, `GraphService#removeNodes` deletes cached and evicted
     * orphans alike and vector purge runs strictly for the rows that left storage.
     *
     * @param {Object} [options={}]
     * @param {Boolean} [options.pruneOrphanedConcepts=false] Opt-in gate enabling physical deletion and vector purge of orphaned unowned `CONCEPT` rows.
     * @returns {Promise<{severedEdges: Number, orphanedCount: Number, removedNodes: Number, pruned: Boolean}>}
     */
    async runGarbageCollection({pruneOrphanedConcepts = false} = {}) {
        logger.info('[GraphMaintenanceService] Initiating Graph Garbage Collection (Apoptosis)...');

        const
            edges      = GraphService.db.edges.items.slice(),
            sqlite     = GraphService.db.storage?.db,
            nodeStmt   = sqlite?.prepare('SELECT 1 FROM Nodes WHERE id = ?'),
            isAnchored = id => !!GraphService.db.nodes.get(id) || !!nodeStmt?.get(id);
        let   cullCount = 0;

        edges.forEach(e => {
            if (e.type === 'SYSTEM_TENET') return; // Protect structural system edges from fading

            if (!isAnchored(e.source) || !isAnchored(e.target)) {
                GraphService.db.removeEdge(e.id);
                cullCount++;
            }
        });

        logger.info(`[GraphMaintenanceService] Garbage Collection complete. Severed ${cullCount} unanchored edges.`);

        const retiredCount = GraphService.removeNodes(GraphService.getOrphanedNodes(RETIRED_LABELS));

        logger.info(`[GraphMaintenanceService] Removed ${retiredCount} nodes of retired labels.`);

        // Vector Apoptosis: Identify orphans and purge from Hybrid Store only when explicitly opted in.
        logger.info('[GraphMaintenanceService] Initializing Vector Apoptosis (Orphaned Node Cleanup)...');
        const orphaned = GraphService.getOrphanedNodes();

        if (orphaned.length === 0) {
            return {severedEdges: cullCount, orphanedCount: 0, removedNodes: retiredCount, pruned: false};
        }

        if (!pruneOrphanedConcepts) {
            logger.info(`[GraphMaintenanceService] Apoptosis dry-run census detected ${orphaned.length} orphaned unowned CONCEPT node(s); skipping deletion (pass {pruneOrphanedConcepts: true} to prune).`);
            return {severedEdges: cullCount, orphanedCount: orphaned.length, removedNodes: retiredCount, pruned: false};
        }

        logger.info(`[GraphMaintenanceService] Apoptosis detected ${orphaned.length} orphaned nodes. Commencing eradication...`);
        GraphService.removeNodes(orphaned);

        const removed = orphaned.filter(id => !nodeStmt?.get(id));

        try {
            // Cross-layer purge from semantic embeddings
            logger.info(`[GraphMaintenanceService] Purging semantic vectors for the ${removed.length} of ${orphaned.length} orphans that left storage.`);

            const graphColl   = await StorageRouter.getGraphCollection();
            const summaryColl = await StorageRouter.getSummaryCollection();

            if (graphColl && removed.length > 0) {
                await graphColl.delete({ ids: removed });
            }
            if (summaryColl && removed.length > 0) {
                await summaryColl.delete({ ids: removed });
            }
        } catch (e) {
            logger.warn(`[GraphMaintenanceService] Apoptosis soft-failure on Vector purge: ${e.message}`);
        }

        return {severedEdges: cullCount, orphanedCount: orphaned.length, removedNodes: retiredCount + removed.length, pruned: true};
    }
}

export default Neo.setupClass(GraphMaintenanceService);
