import Base                     from 'neo.mjs/src/core/Base.mjs';
import ClassSystemUtil          from 'neo.mjs/src/util/ClassSystem.mjs';
import Store                    from './Store.mjs';
import EdgeModel                from './EdgeModel.mjs';
import NodeModel                from './NodeModel.mjs';
import RequestScopedVicinitySet from './RequestScopedVicinitySet.mjs';
import StorageBase              from './storage/Base.mjs';

/**
 * @summary Coordinates Native Edge Graph stores, physical transactions and cache invalidation.
 * Operating in headless MCP server environments (Sandman, memory-core), it orchestrates local
 * Native Node embeddings tracking alongside Semantic vectors natively inside ChromaDB (GraphRAG).
 * When backed by SQLite storage, persisted edges must reference existing node IDs for both
 * `source` and `target`; the storage schema enforces this with foreign keys on `Edges`.
 *
 * Implements strict Multi-Worker Cache Coherence via SQLite Hardware Triggers & Delta Logs, combined
 * with completely Synchronous Lazy Loading architectures and automated LRU Garbage Collection
 * to guarantee V8 execution limits seamlessly evaluating massive Application ASTs natively.
 *
 * It leverages Neo.data.Store for high-speed local vicinity edge traversals smoothly safely!
 * @class Neo.ai.graph.Database
 * @extends Neo.core.Base
 */
class Database extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.graph.Database'
         * @protected
         */
        className: 'Neo.ai.graph.Database',
        /**
         * @member {Boolean} autoSave=true
         */
        autoSave: true,
        /**
         * System flag ensuring perfect isolated V8 single threading loops dynamically.
         * @member {Boolean} isExecutingTransaction=false
         * @protected
         */
        isExecutingTransaction: false,
        /**
         * Tracking vector isolating PRAGMA local constraints resolving Worker Coherence seamlessly.
         * @member {Number} lastSyncId=0
         * @protected
         */
        lastSyncId: 0,
        /**
         * @summary How many nodes the in-memory cache may hold. Past it, {@link Neo.ai.graph.Database#runGarbageCollector}
         * evicts the least recently used nodes together with their incident edges; storage keeps every row.
         * `null` keeps every node, which a global GraphRAG traversal over the whole graph needs. A long-lived
         * server must set it: its cache otherwise grows with everything the process reads and writes.
         * @member {Number|null} maxGraphNodes=null
         */
        maxGraphNodes: null,
        /**
         * @member {Object|Neo.data.Store|null} edges_=null
         * @reactive
         */
        edges_: null,
        /**
         * @member {Object|Neo.data.Store|null} nodes_=null
         * @reactive
         */
        nodes_: null,
        /**
         * Database persistence wrapper.
         * @member {Object|Neo.ai.graph.storage.Base|null} storage_=null
         * @reactive
         */
        storage_: null,
        /**
         * Requester-scoped lazy-vicinity marker set.
         * @member {Neo.ai.graph.RequestScopedVicinitySet|null} vicinityLoadedNodes_=null
         * @reactive
         */
        vicinityLoadedNodes_: null
    }

    /**
     * @summary Every node the cache holds, least recently used first: a touch re-inserts its id, so the
     * collector evicts from the front without sorting.
     * @member {Map<String, Number>} lastAccessMap
     * @protected
     */
    lastAccessMap = new Map();

    /**
     * @summary Node labels the collector never evicts: a service that reads a population straight from the
     * cache (`db.nodes.items`) pins its label, so eviction cannot shrink what it reads.
     * @member {Set<String>} pinnedNodeLabels
     */
    pinnedNodeLabels = new Set();

    /**
     * @summary Edge types the collector never removes, nor the nodes at either end, for the same reason
     * as {@link Neo.ai.graph.Database#pinnedNodeLabels}.
     * @member {Set<String>} pinnedEdgeTypes
     */
    pinnedEdgeTypes = new Set();

    /**
     * @summary Whether a collector pass is already queued for the next macrotask.
     * @member {Boolean} gcScheduled=false
     * @protected
     */
    gcScheduled = false;

    /**
     * @summary Resolves the same canonical requester key used by SQLite's RLS-filtered
     * `loadNodeVicinitySync()` query. Null is a real scope: unbound/system callers share the
     * same public/team/shared projection, while each authenticated tenant gets its own marker.
     * @returns {String|null} Canonical requester scope for lazy-vicinity caching.
     * @protected
     */
    getVicinityCacheScope() {
        const
            storage   = this.storage,
            rcs       = storage?.RequestContextService,
            rawUserId = rcs ? (rcs.getUserId?.() ?? rcs.getAgentIdentityNodeId?.()) : null;

        return rawUserId == null
            ? null
            : (storage.normalizeUserId ? storage.normalizeUserId(rawUserId) : rawUserId)
    }

    /**
     * Destroys the requester-scoped marker before the Database releases its own state.
     */
    destroy() {
        this.vicinityLoadedNodes?.destroy();

        super.destroy()
    }

    /**
     * @summary Invalidates committed graph deltas and acknowledges them only after both cache populations succeed.
     * Evaluates hardware SQLite `GraphLog` boundaries securely identifying structural mutations dynamically created by concurrent Nodes/AppWorkers.
     * Splices identified cache diffs executing perfectly accurately guaranteeing perfect isolated thread execution topologies.
     *
     * Cache-coherence invariants:
     * 1. A fresh boot (`lastSyncId === 0`) is a legitimate "catch me up" trigger, not a short-circuit skip.
     * 2. This method INVALIDATES stale cache entries; it does not upsert new ones (lazy-load handles that).
     *
     * @see Neo.ai.graph.storage.SQLite#getDeltaLog
     */
    syncCache() {
        if (!this.storage) {
            return;
        }

        // Fresh boot (`lastSyncId === 0`) is a legitimate "catch me up" signal, not a
        // short-circuit; replay the delta log so cold caches observe prior writes.
        // Supplying our storage connection's writerId skips only self-authored rows committed
        // in lockstep with RAM cache updates while still advancing lastSyncId past every row
        // and invalidating concurrent peer or raw-handle mutations.
        const writerId = typeof this.storage.writerId === 'string' && this.storage.writerId.length > 0
                ? this.storage.writerId
                : null,
              delta        = writerId
                ? this.storage.getDeltaLog(this.lastSyncId, {excludeWriterId: writerId})
                : this.storage.getDeltaLog(this.lastSyncId),
              wasTransacting = this.isExecutingTransaction,
              wasAutoSave    = this.autoSave;

        try {
            if (delta.invalidNodes.length > 0 || delta.invalidEdges.length > 0) {
                this.isExecutingTransaction = false;
                this.autoSave = false;
            }
            if (delta.invalidNodes.length > 0) {
                this.nodes.remove(delta.invalidNodes);
                delta.invalidNodes.forEach(id => {
                    this.vicinityLoadedNodes.delete(id);
                    this.lastAccessMap.delete(id);
                });
            }

            if (delta.invalidEdges.length > 0) {
                let edgeIdsToRemove = [],
                    indexedEdgeRefs = new Set();
                delta.invalidEdges.forEach(edgeRef => {
                    let edgeId = typeof edgeRef === 'string' ? edgeRef : edgeRef.id;
                    let edge   = this.edges.get(edgeId);

                    let source = edge ? edge.source : (edgeRef.source || null);
                    let target = edge ? edge.target : (edgeRef.target || null);

                    if (source) this.vicinityLoadedNodes.delete(source);
                    if (target) this.vicinityLoadedNodes.delete(target);

                    edgeIdsToRemove.push(edgeId);
                    if (edge) indexedEdgeRefs.add(edge);

                    // The Store map owns only one object per id, but a prior refresh can leave an older
                    // same-id object reachable exclusively from an index Set. Collect every indexed copy.
                    for (const [property, value] of [['source', source], ['target', target]]) {
                        if (!value) continue;

                        this.edges.getByIndex(property, value)
                            .filter(indexedEdge => indexedEdge.id === edgeId)
                            .forEach(indexedEdge => indexedEdgeRefs.add(indexedEdge))
                    }
                });

                this.edges.remove(edgeIdsToRemove);
                // Drop the exact references observed before removal as well. A refreshed Store map can
                // point at a newer object while a secondary index still retains the prior object; without
                // this cleanup the subsequent lazy reload double-counts the same persisted edge.
                this.edges.updateIndexMaps?.(null, [...indexedEdgeRefs]);
            }
            this.lastSyncId = delta.lastLogId;
        } finally {
            this.autoSave               = wasAutoSave;
            this.isExecutingTransaction = wasTransacting;
        }
    }

    /**
     * @summary Runs a synchronous cache-synchronized persistence write under this database's storage
     * writer identity so `GraphLog.writer_id` identifies self-authored rows on subsequent `syncCache()`.
     * @param {Function} fn Synchronous callback performing a cache-synchronized storage write.
     * @returns {*} Return value of `fn`.
     */
    withStorageWriter(fn) {
        return typeof this.storage?.withWriterIdentity === 'function'
            ? this.storage.withWriterIdentity(fn)
            : fn()
    }

    /**
     * @summary Evicts the least recently used nodes once the cache holds more than `maxGraphNodes`, down to
     * 80 % of the bound, so one pass buys room for many reads.
     *
     * An evicted node takes its incident edges along, and both ends of every such edge lose their
     * vicinity mark: a later {@link Neo.ai.graph.Database#getAdjacentNodes} on either reloads the whole
     * vicinity from storage rather than answering from a partial one. Pinned labels and edge types stay.
     * Eviction never writes to storage, and it waits while a transaction runs, since the cache then holds
     * state storage has not committed. Callers request it through
     * {@link Neo.ai.graph.Database#requestGarbageCollection}, so it never runs inside their synchronous flow.
     * @see Neo.ai.graph.Database#lastAccessMap
     */
    runGarbageCollector() {
        const me = this;

        if (me.maxGraphNodes === null || me.lastAccessMap.size <= me.maxGraphNodes || me.isExecutingTransaction) return;

        const
            evictCount = me.lastAccessMap.size - Math.floor(me.maxGraphNodes * 0.8),
            victims    = [],
            edgeRefs   = new Set();

        for (const id of me.lastAccessMap.keys()) {
            if (me.isPinned(id)) continue;

            victims.push(id);
            if (victims.length === evictCount) break;
        }

        for (const id of victims) {
            for (const property of ['source', 'target']) {
                for (const edge of me.edges.getByIndex(property, id)) {
                    edgeRefs.add(edge);
                    me.vicinityLoadedNodes.delete(edge.source);
                    me.vicinityLoadedNodes.delete(edge.target)
                }
            }
        }

        const wasAutoSave = me.autoSave;

        me.autoSave = false;

        try {
            if (edgeRefs.size > 0) {
                me.edges.remove([...new Set([...edgeRefs].map(edge => edge.id))]);
                // As in syncCache: an index Set can still hold an older same-id object the Store map no longer points at
                me.edges.updateIndexMaps?.(null, [...edgeRefs])
            }

            me.nodes.remove(victims);

            victims.forEach(id => {
                me.vicinityLoadedNodes.delete(id);
                me.lastAccessMap.delete(id)
            })
        } finally {
            me.autoSave = wasAutoSave
        }
    }

    /**
     * @summary Whether the collector must keep a node: its label is pinned, or an incident edge's type is.
     * @param {String} nodeId
     * @returns {Boolean}
     * @protected
     */
    isPinned(nodeId) {
        const me = this;

        if (me.pinnedNodeLabels.has(me.nodes.get(nodeId)?.label)) return true;
        if (me.pinnedEdgeTypes.size === 0) return false;

        return ['source', 'target'].some(property => me.edges.getByIndex(property, nodeId).some(edge => me.pinnedEdgeTypes.has(edge.type)))
    }

    /**
     * @summary Pins node labels and edge types against eviction, see {@link Neo.ai.graph.Database#pinnedNodeLabels}.
     * @param {Object} pins
     * @param {String[]} [pins.labels=[]]
     * @param {String[]} [pins.edgeTypes=[]]
     */
    pin({labels = [], edgeTypes = []}) {
        labels   .forEach(label => this.pinnedNodeLabels.add(label));
        edgeTypes.forEach(type  => this.pinnedEdgeTypes .add(type))
    }

    /**
     * @summary Queues one collector pass for the next macrotask once the cache is over its bound. A caller
     * that loads a vicinity and then reads or iterates the cache in the same synchronous flow never sees
     * an eviction in between.
     */
    requestGarbageCollection() {
        const me = this;

        if (me.maxGraphNodes === null || me.lastAccessMap.size <= me.maxGraphNodes || me.gcScheduled) return;

        me.gcScheduled = true;

        setImmediate(() => {
            me.gcScheduled = false;

            if (!me.isDestroyed) me.runGarbageCollector()
        })
    }

    /**
     * @summary Marks a node as the most recently used one the cache holds.
     * @param {String} nodeId
     * @protected
     */
    touchNode(nodeId) {
        this.lastAccessMap.delete(nodeId);
        this.lastAccessMap.set(nodeId, Date.now())
    }

    /**
     * Injects a relationship edge into the Native Edge Graph Database topology.
     * @param {Object} edge
     * @throws {SqliteError} When SQLite storage is attached and `edge.source` or `edge.target`
     * is not already present as a node ID. The storage schema enforces
     * `FOREIGN KEY(source|target) REFERENCES Nodes(id)`, so callers must create endpoint
     * nodes before inserting persisted edges.
     */
    addEdge(edge) {
        edge.id ??= globalThis.crypto.randomUUID();
        this.edges.add(edge);
    }

    /**
     * Injects an entity node into the Native Edge Graph Database topology.
     * @param {Object} node
     */
    addNode(node) {
        node.id ??= globalThis.crypto.randomUUID();
        this.nodes.add(node);
        this.requestGarbageCollection()
    }

    /**
     * Triggered after the storage config gets changed.
     * @param {Neo.ai.graph.storage.Base} value
     * @param {Neo.ai.graph.storage.Base} oldValue
     * @protected
     */
    afterSetStorage(value, oldValue) {
        if (value) {
            value.load();
        }
    }

    /**
     * Triggered before the edges config gets changed.
     * @param {Object|Neo.data.Store} value
     * @param {Object|Neo.data.Store} oldValue
     * @returns {Neo.data.Store}
     * @protected
     */
    beforeSetEdges(value, oldValue) {
        oldValue?.destroy();
        let store = ClassSystemUtil.beforeSetInstance(value, Store, {
            autoInitRecords: false,
            database       : this,
            indices        : [{property: 'source'}, {property: 'target'}],
            model          : EdgeModel
        });

        store?.on('mutate', this.onEdgesMutate, this);

        return store;
    }

    /**
     * Triggered before the nodes config gets changed.
     * @param {Object|Neo.data.Store} value
     * @param {Object|Neo.data.Store} oldValue
     * @returns {Neo.data.Store}
     * @protected
     */
    beforeSetNodes(value, oldValue) {
        oldValue?.destroy();
        let store = ClassSystemUtil.beforeSetInstance(value, Store, {
            autoInitRecords: false,
            database       : this,
            model          : NodeModel
        });

        store?.on('mutate', this.onNodesMutate, this);

        return store;
    }

    /**
     * Creates the requester-scoped vicinity marker through the Neo class lifecycle.
     * @param {Object|Neo.ai.graph.RequestScopedVicinitySet|null} value
     * @param {Neo.ai.graph.RequestScopedVicinitySet|null} oldValue
     * @returns {Neo.ai.graph.RequestScopedVicinitySet}
     * @protected
     */
    beforeSetVicinityLoadedNodes(value, oldValue) {
        oldValue?.destroy();

        return ClassSystemUtil.beforeSetInstance(value, RequestScopedVicinitySet, {
            scopeResolver: () => this.getVicinityCacheScope()
        })
    }

    /**
     * Triggered before the storage config gets changed.
     * @param {Object|Neo.ai.graph.storage.Base} value
     * @param {Object|Neo.ai.graph.storage.Base} oldValue
     * @returns {Neo.ai.graph.storage.Base}
     * @protected
     */
    beforeSetStorage(value, oldValue) {
        if (value) {
            value = ClassSystemUtil.beforeSetInstance(value, StorageBase, {
                database: this
            });

            value.database = this;
        }
        return value;
    }

    /**
     * @summary Puts rows that came from storage into the cache, without writing them back.
     * @param {Object} rows
     * @param {Object[]} [rows.edges=[]]
     * @param {Object[]} [rows.nodes=[]]
     * @protected
     */
    cacheStoredRows({edges = [], nodes = []}) {
        const
            me                                 = this,
            {autoSave, isExecutingTransaction} = me;

        me.autoSave               = false;
        me.isExecutingTransaction = false;

        try {
            nodes.length > 0 && me.nodes.add(nodes);
            edges.length > 0 && me.edges.add(edges)
        } finally {
            me.autoSave               = autoSave;
            me.isExecutingTransaction = isExecutingTransaction
        }
    }

    /**
     * @summary One node without its edges, from the cache or from storage.
     *
     * {@link Neo.ai.graph.Database#getAdjacentNodes} loads a whole neighbourhood. For an identity that is every message
     * it ever sent or got: tens of thousands of edges, and seconds in which the process answers nobody. Whoever needs
     * a property of a node, or whether it exists, asks here.
     * @param {String} nodeId
     * @returns {Object|null} The cached record. The cache is shared, so a request path checks its visibility.
     */
    getNode(nodeId) {
        const me = this;

        me.syncCache();

        if (!me.nodes.has(nodeId)) {
            const stored = me.storage?.loadNodeSync(nodeId);

            if (!stored) return null;

            me.cacheStoredRows({nodes: [stored]});
            me.requestGarbageCollection()
        }

        me.touchNode(nodeId);

        return me.nodes.get(nodeId)
    }

    /**
     * Extracts adjacent nodes based on semantic relationship topologies for GraphRAG evaluation smoothly dynamically loading Cache Misses synchronously!
     * Ensures strict Multi-Worker Coherence identically verifying Delta bounds, and lazily injecting requested Vicinity networks securely executing isolated.
     * @see Neo.ai.graph.Database#syncCache
     * @see Neo.ai.graph.storage.SQLite#loadNodeVicinitySync
     * @param {String} nodeId
     * @param {String} direction 'outbound' | 'inbound' | 'both'
     * @param {String} [type=null] Filter by edge type
     * @returns {Object[]} Array of adjacent nodes
     */
    getAdjacentNodes(nodeId, direction = 'outbound', type = null) {
        let me    = this,
            edges = [],
            nodes = [],
            i     = 0,
            len, edge, adjacentNode;

        // 1. Maintain Distributed Worker Cache Coherence automatically securely locally
        me.syncCache();

        // 2. Resolve Lazy Loading Vicinity Cache Misses seamlessly blocking via synchronous boundaries efficiently
        if (me.storage && !me.vicinityLoadedNodes.has(nodeId)) {
            let vicinity = me.storage.loadNodeVicinitySync(nodeId);

            me.cacheStoredRows(vicinity);

            // Empty vicinity must not mark loaded; otherwise future adjacency updates would be
            // cached out silently for this node.
            if (vicinity.nodes.length > 0 || vicinity.edges.length > 0) {
                me.vicinityLoadedNodes.add(nodeId);
            }
        }

        // 3. The anchor is the most recent access; what the vicinity load added was touched as it entered
        if (me.nodes.get(nodeId)) me.touchNode(nodeId);

        if (direction === 'outbound' || direction === 'both') {
            edges = me.edges.getByIndex('source', nodeId).slice();
        }

        if (direction === 'inbound' || direction === 'both') {
            let inboundEdges = me.edges.getByIndex('target', nodeId);

            if (direction === 'both') {
                inboundEdges.forEach(e => {
                    if (e.source !== nodeId) {
                        edges.push(e);
                    }
                });
            } else {
                edges = inboundEdges.slice();
            }
        }

        len = edges.length;

        for (; i < len; i++) {
            edge = edges[i];

            if (type && edge.type !== type) {
                continue;
            }

            adjacentNode = me.nodes.get(edge.source === nodeId ? edge.target : edge.source);

            if (adjacentNode) {
                nodes.push(adjacentNode);
            }
        }

        nodes.forEach(node => me.touchNode(node.id));
        me.requestGarbageCollection();

        return nodes;
    }

    /**
     * @summary Persists edge Store mutations and invalidates cache entries after protected-write refusal.
     * @param {Object} mutation
     */
    onEdgesMutate(mutation) {
        if (this.isExecutingTransaction) {
            this.transactionDiff.push({type: 'edges', mutation});
            return;
        }
        if (this.autoSave && this.storage) {
            try {
                this.withStorageWriter(() => {
                    if (mutation.addedItems?.length > 0 && mutation.removedItems?.length > 0) {
                        this.storage.executeTransaction([{type: 'edges', mutation}]);
                    } else {
                        if (mutation.addedItems?.length > 0) this.storage.addEdges(mutation.addedItems);
                        if (mutation.removedItems?.length > 0) this.storage.removeEdges(mutation.removedItems);
                    }
                });
            } catch (error) {
                if (error.code === 'IDENTITY_PUBLICATION_WRITE_PROTECTED') {
                    this.invalidateRejectedMutations([{type: 'edges', mutation}]);
                }
                throw error;
            }
        }
    }

    /**
     * @summary Persists node Store mutations and invalidates cache entries after protected-write refusal.
     * @param {Object} mutation
     */
    onNodesMutate(mutation) {
        // Every path into the cache passes here (vicinity loads, writes, transactions), so the LRU sees it all
        const idOf = item => typeof item === 'string' ? item : item?.id;

        mutation.addedItems?.forEach(item => this.touchNode(idOf(item)));
        mutation.removedItems?.forEach(item => this.lastAccessMap.delete(idOf(item)));

        if (this.isExecutingTransaction) {
            this.transactionDiff.push({type: 'nodes', mutation});
            return;
        }
        if (this.autoSave && this.storage) {
            try {
                this.withStorageWriter(() => {
                    if (mutation.addedItems?.length > 0 && mutation.removedItems?.length > 0) {
                        this.storage.executeTransaction([{type: 'nodes', mutation}]);
                    } else {
                        if (mutation.addedItems?.length > 0) this.storage.addNodes(mutation.addedItems);
                        if (mutation.removedItems?.length > 0) this.storage.removeNodes(mutation.removedItems);
                    }
                });
            } catch (error) {
                if (error.code === 'IDENTITY_PUBLICATION_WRITE_PROTECTED') {
                    this.invalidateRejectedMutations([{type: 'nodes', mutation}]);
                }
                throw error;
            }
        }
    }

    /**
     * Removes an edge from the Native Edge Graph Database topology.
     * @param {String} edgeId
     */
    removeEdge(edgeId) {
        this.edges.remove(edgeId);
    }

    /**
     * @summary Removes a node from both cache and attached persistence, including LRU-evicted rows.
     * Cascades cached incident edges locally while SQLite's `ON DELETE CASCADE` removes stored edge rows
     * through the same protected-mutation guard used for cached deletes.
     * @param {String} nodeId
     */
    removeNode(nodeId) {
        if (typeof nodeId !== 'string' || nodeId.length === 0) {
            throw new Error(`Graph Database removeNode requires a non-empty string node id. Received: ${String(nodeId)}`);
        }

        let me            = this,
            wasCached     = me.nodes.has(nodeId),
            outbound      = me.edges.getByIndex('source', nodeId),
            inbound       = me.edges.getByIndex('target', nodeId),
            edgesToRemove = outbound.slice();

        me.nodes.remove(nodeId);
        me.vicinityLoadedNodes.delete(nodeId);
        me.lastAccessMap.delete(nodeId);

        if (!wasCached && me.storage) {
            if (me.isExecutingTransaction) {
                me.transactionDiff.push({type: 'nodes', mutation: {removedItems: [{id: nodeId}], storageOnly: true}});
            } else if (me.autoSave) {
                try {
                    me.withStorageWriter(() => me.storage.removeNodes([nodeId]));
                } catch (error) {
                    if (error.code === 'IDENTITY_PUBLICATION_WRITE_PROTECTED') {
                        me.invalidateRejectedMutations([{type: 'nodes', mutation: {removedItems: [{id: nodeId}]}}]);
                    }
                    throw error;
                }
            }
        }

        // Cascade delete attached edges
        inbound.forEach(e => {
            if (e.source !== nodeId) {
                edgesToRemove.push(e);
            }
        });

        if (edgesToRemove.length > 0) {
            me.edges.remove(edgesToRemove);
        }
    }

    /**
     * Removes a node only when the persistence layer can prove, in the same atomic
     * write statement, that no incident edge exists and an optional source marker
     * still matches. Cache removal follows the successful physical mutation with
     * persistence disabled, preserving one coherent local view without issuing a
     * second DELETE.
     * @param {String} nodeId
     * @param {Object} [options]
     * @param {String|null} [options.requiredPropertyPath=null] Rooted dotted object path with identifier-only segments.
     * @param {String|Number|Boolean|null} [options.requiredPropertyValue]
     * @returns {Boolean} `true` only when the node was removed.
     */
    removeNodeIfUnreferenced(nodeId, options={}) {
        if (typeof nodeId !== 'string' || nodeId.length === 0) {
            throw new Error(`Graph Database removeNodeIfUnreferenced requires a non-empty string node id. Received: ${String(nodeId)}`);
        }
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw new TypeError('Graph Database removeNodeIfUnreferenced options must be an object.');
        }
        if (options.requiredPropertyPath != null
            && (typeof options.requiredPropertyPath !== 'string'
                || !/^\$\.[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(options.requiredPropertyPath))) {
            throw new TypeError('requiredPropertyPath must use rooted dotted identifier syntax, e.g. `$.properties.marker`.');
        }
        if (this.isExecutingTransaction) {
            throw new Error('removeNodeIfUnreferenced cannot run inside a Graph Database logical transaction.');
        }

        const storage = this.storage;

        if (storage) {
            if (typeof storage.removeNodeIfUnreferenced !== 'function'
                || !storage.removeNodeIfUnreferenced(nodeId, options)) {
                return false
            }

            const
                wasAutoSave    = this.autoSave,
                wasTransacting = this.isExecutingTransaction;

            this.autoSave               = false;
            this.isExecutingTransaction = false;

            try {
                this.removeNode(nodeId)
            } finally {
                this.autoSave               = wasAutoSave;
                this.isExecutingTransaction = wasTransacting;
            }

            // Do not max-ack the GraphLog here. A peer can commit between the
            // physical DELETE and cache cleanup; acknowledging the latest global
            // log id would swallow that peer invalidation. Replaying our own node
            // delete on the next sync is harmless and preserves the ordering proof.
            return true
        }

        const
            node                 = this.nodes.get(nodeId),
            requiredPropertyPath = options.requiredPropertyPath,
            requiredValue        = options.requiredPropertyValue,
            actualValue          = requiredPropertyPath == null
                ? requiredValue
                : requiredPropertyPath.slice(2).split('.')
                    .reduce((value, key) => value?.[key], node);

        if (!node
            || (requiredPropertyPath != null && actualValue !== requiredValue)
            || this.edges.getByIndex('source', nodeId).length > 0
            || this.edges.getByIndex('target', nodeId).length > 0) {
            return false
        }

        this.removeNode(nodeId);
        return true
    }

    /**
     * @summary Evicts affected cache entries after SQLite refuses a protected publication write.
     * Collection events include no-op duplicate additions, so their input lists are not an inverse.
     * Persisted state and the GraphLog cursor stay unchanged; ordinary scoped reads reload the rows.
     * @param {Object[]} diffLog The complete refused mutation batch.
     * @protected
     */
    invalidateRejectedMutations(diffLog) {
        const nodeIds = new Set(), edgeIds = new Set(), affectedNodes = new Set(), indexed = new Set();
        for (const {type, mutation} of diffLog) {
            for (const item of [...(mutation.addedItems || []), ...(mutation.removedItems || [])]) {
                (type === 'nodes' ? nodeIds : edgeIds).add(item.id);
                if (type === 'edges') {
                    affectedNodes.add(item.source);
                    affectedNodes.add(item.target);
                }
            }
        }
        // Include index-only raw objects as well as any lazily hydrated map replacements.
        const cachedEdges = new Set(this.edges.map.values());
        for (const map of this.edges.indexMaps.values()) {
            for (const references of map.values()) {
                for (const edge of references) cachedEdges.add(edge);
            }
        }
        for (const edge of cachedEdges) {
            if (nodeIds.has(edge.source) || nodeIds.has(edge.target)) edgeIds.add(edge.id);
        }
        for (const edge of cachedEdges) {
            if (edgeIds.has(edge.id)) {
                indexed.add(edge);
                affectedNodes.add(edge.source);
                affectedNodes.add(edge.target);
            }
        }
        const wasAutoSave = this.autoSave, wasTransacting = this.isExecutingTransaction;
        this.autoSave = this.isExecutingTransaction = false;
        try {
            this.edges.remove([...edgeIds]);
            this.edges.updateIndexMaps(null, [...indexed]);
            this.nodes.remove([...nodeIds]);
            for (const id of new Set([...nodeIds, ...affectedNodes])) {
                if (id == null) continue;
                this.vicinityLoadedNodes.delete(id);
                this.lastAccessMap.delete(id);
            }
        } finally {
            this.autoSave = wasAutoSave;
            this.isExecutingTransaction = wasTransacting;
        }
    }

    /**
     * Parses the identical mutation buffer inversely mapping strict `.splice()` limits natively resolving failures.
     * @param {Object[]} diffLog
     * @protected
     */
    rollbackTransaction(diffLog) {
        // Iterate backward guarantees dependencies (e.g. node deletion then edge cascade) reverse perfectly
        for (let i = diffLog.length - 1; i >= 0; i--) {
            let trace    = diffLog[i];
            let store    = trace.type === 'nodes' ? this.nodes : this.edges;
            let mutation = trace.mutation;

            // Suspend mutation monitoring cleanly natively during automated rollback logic bounds!
            let wasTransacting = this.isExecutingTransaction;
            this.isExecutingTransaction = false;
            let wasAutoSave = this.autoSave;
            this.autoSave               = false;

            if (mutation.addedItems?.length > 0) {
                store.remove(mutation.addedItems.map(item => item.id));
            }
            if (!mutation.storageOnly && mutation.removedItems?.length > 0) {
                store.add(mutation.removedItems);
            }

            this.autoSave               = wasAutoSave;
            this.isExecutingTransaction = wasTransacting;
        }
    }

    /**
     * @summary Runs one synchronous logical transaction, invalidating refused protected writes without inverse replay.
     * Utilizes a rollback buffer erasing local V8 mapped instances correctly if backend SQLite queries detonate cleanly.
     *
     * @param {Function} fn Synchronous logical closure interacting via standard `Database.addNode/removeNode`.
     * @returns {{removedNodes: Number}} Physical (or in-memory when storage-less) node deletion count.
     */
    transaction(fn) {
        if (this.isExecutingTransaction) {
            throw new Error('Graph Native Database transactions cannot be structurally nested.');
        }

        this.isExecutingTransaction = true;
        this.transactionDiff        = [];

        let stats = {removedNodes: 0};

        try {
            fn(); // Synchronous array splices apply isolating memory mappings instantaneously internally

            if (this.storage && this.transactionDiff.length > 0) {
                stats = this.withStorageWriter(() => this.storage.executeTransaction(this.transactionDiff)) || stats;
            } else if (!this.storage) {
                for (const {type, mutation} of this.transactionDiff) {
                    if (type === 'nodes' && mutation.removedItems?.length > 0) {
                        stats.removedNodes += mutation.removedItems.length;
                    }
                }
            }

            return stats;
        } catch (error) {
            if (error.code === 'IDENTITY_PUBLICATION_WRITE_PROTECTED') {
                this.invalidateRejectedMutations(this.transactionDiff);
            } else {
                this.rollbackTransaction(this.transactionDiff);
            }
            throw error;
        } finally {
            this.isExecutingTransaction = false;
            this.transactionDiff        = [];
        }
    }
}

export default Neo.setupClass(Database);
