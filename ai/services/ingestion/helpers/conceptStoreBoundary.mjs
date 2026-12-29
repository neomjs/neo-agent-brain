import fs   from 'fs';
import path from 'path';

/**
 * @module ai/services/ingestion/helpers/conceptStoreBoundary
 * @summary Shared absent-store boundary guard between the JSONL concept store and projected graph concepts.
 *
 * `ConceptService` intentionally stays graph-agnostic and treats an absent
 * `(nodes.jsonl, edges.jsonl)` pair as an empty graph. Callers that share the
 * Native Edge Graph (`ConceptIngestor`, `ConceptDiscoveryService`) must only
 * accept an absent pair as a brand-new store when the graph holds no projected
 * ontology `CONCEPT` nodes (`label === 'CONCEPT'` with a 64-hex `payloadHash`,
 * matching `GraphService#upsertNode`). If a projected concept already exists in
 * either the in-memory Store or SQLite (cold-cache / restart safe), an absent
 * JSONL pair indicates a missing mount or misconfigured `conceptsDir` and is
 * refused like a partial store.
 */

const CONCEPT_PAYLOAD_HASH_RE = /^[a-f0-9]{64}$/;

/**
 * @summary Tests whether a graph node record is a projected ontology `CONCEPT` carrying a 64-hex `payloadHash`.
 * @param {Object|null|undefined} node Hydrated Neo Record or plain node object.
 * @returns {Boolean}
 */
export function isProjectedConceptNode(node) {
    if (!node) return false;

    const label = node.isRecord ? node.get('label') : node.label;
    if (label !== 'CONCEPT') return false;

    const
        properties  = (node.isRecord ? node.get('properties') : node.properties) || {},
        payloadHash = properties.payloadHash;

    return typeof payloadHash === 'string' && CONCEPT_PAYLOAD_HASH_RE.test(payloadHash);
}

/**
 * @summary Checks both the in-memory node Store and SQLite `Nodes` table for any projected ontology `CONCEPT`.
 * Cold-cache safe: inspects SQLite directly when the in-memory cache holds no projected concepts.
 * @param {Object|null|undefined} db Mounted `GraphService.db` instance.
 * @returns {Boolean}
 */
export function graphHasProjectedConcepts(db) {
    if (!db) return false;

    const cachedNodes = Array.isArray(db.nodes?.items)
        ? db.nodes.items
        : (typeof db.nodes?.values === 'function' ? db.nodes.values() : []);

    for (const node of cachedNodes) {
        if (isProjectedConceptNode(node)) {
            return true;
        }
    }

    const sqlite = db.storage?.db;

    if (sqlite && sqlite.open !== false && typeof sqlite.prepare === 'function') {
        const rows = sqlite.prepare(`
            SELECT json_extract(data, '$.properties.payloadHash') AS payloadHash
              FROM Nodes
             WHERE json_extract(data, '$.label') = 'CONCEPT'
               AND length(json_extract(data, '$.properties.payloadHash')) = 64
        `).all();

        for (const row of rows) {
            if (typeof row?.payloadHash === 'string' && CONCEPT_PAYLOAD_HASH_RE.test(row.payloadHash)) {
                return true;
            }
        }
    }

    return false;
}

/**
 * @summary Refuses treating an absent `(nodes.jsonl, edges.jsonl)` pair as a new store when the graph holds projected concepts or failed to initialize.
 * @param {Object} options
 * @param {String} [options.caller='ConceptStore'] Calling service name for diagnostics.
 * @param {String} options.conceptsDir Resolved concepts directory path.
 * @param {Object|null|undefined} options.graphService Mounted `GraphService` singleton.
 * @throws {Error} When the graph already holds projected `CONCEPT` nodes or is unavailable after an init error.
 */
export function assertAbsentConceptStoreAllowed({caller = 'ConceptStore', conceptsDir, graphService} = {}) {
    const db = graphService?.db || null;

    if (!db && graphService?.graphInitError) {
        throw typeof graphService.createUnavailableError === 'function'
            ? graphService.createUnavailableError(caller)
            : new Error(`[${caller}] GraphService unavailable while verifying absent concept store at ${conceptsDir}.`);
    }

    if (graphHasProjectedConcepts(db)) {
        throw new Error(
            `[${caller}] Concept store is missing at ${conceptsDir}: neither nodes.jsonl nor edges.jsonl exists, ` +
            `but the graph already holds projected CONCEPT nodes (possible missing mount or misconfigured conceptsDir).`
        );
    }
}

/**
 * @summary Reloads the active JSONL concept store after verifying an absent pair is allowed against the graph.
 * When both JSONL files are absent and the graph already holds projected concepts, clears stale
 * in-memory `ConceptService` maps, leaves `loaded = false`, and throws — matching partial-store refusal.
 * @param {Object} options
 * @param {String} [options.caller='ConceptStore'] Calling service name for diagnostics.
 * @param {Object} options.conceptService `ConceptService` singleton.
 * @param {Object|null|undefined} options.graphService `GraphService` singleton.
 * @returns {Object} Load statistics returned by `conceptService.loadGraph()`.
 */
export function loadConceptStoreForGraph({caller = 'ConceptStore', conceptService, graphService} = {}) {
    const
        conceptsDir = conceptService.getConceptsDir(),
        nodesPath   = path.join(conceptsDir, 'nodes.jsonl'),
        edgesPath   = path.join(conceptsDir, 'edges.jsonl'),
        hasNodes    = fs.existsSync(nodesPath),
        hasEdges    = fs.existsSync(edgesPath);

    if (!hasNodes && !hasEdges) {
        try {
            assertAbsentConceptStoreAllowed({caller, conceptsDir, graphService});
        } catch (error) {
            conceptService.nodes?.clear?.();
            conceptService.edgesBySource?.clear?.();
            conceptService.edgesByTarget?.clear?.();
            conceptService.aliasIndex?.clear?.();
            conceptService.loaded = false;
            throw error;
        }
    }

    return conceptService.loadGraph();
}
