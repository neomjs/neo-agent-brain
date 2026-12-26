import {SQLITE_IN_CLAUSE_BATCH_SIZE}                  from '../../../graph/storage/constants.mjs';
import {DEFAULT_CONCEPT_TENANT_ID, normalizeTenantId} from '../../shared/conceptIdentity.mjs';

/**
 * @module ai/services/ingestion/helpers/adoptLegacyBareConcepts
 * @summary Atomic adoption of pre-rekey bare `CONCEPT` graph nodes onto tenant-qualified core IDs.
 *
 * When a plane's Concept Ontology store is re-keyed from bare slugs (`multi-threading`) to
 * tenant-qualified core IDs (`concept:neo-shared::multi-threading`), existing graphs hold the
 * bare `CONCEPT` node alongside thousands of incident links (message `TAGGED_CONCEPT` edges,
 * ontology edges, ADR links, semantic relations). Adopting each bare node in place during
 * `ConceptIngestor.syncConceptsToGraph()` rewires every incident edge onto the qualified node,
 * merges colliding `(source, target, type, projectionSource)` tuples keeping max weight, removes
 * twin self-loops, and deletes the retired bare node — healing any plane on its first sync run
 * with zero separate migration ordering required.
 */

const CONCEPT_PAYLOAD_HASH_RE = /^[a-f0-9]{64}$/;

/**
 * @summary Runtime-owned non-ontology properties carried over from a bare `CONCEPT` node when its
 * tenant-qualified replacement is first created.
 * @type {String[]}
 */
const PRESERVED_BARE_RUNTIME_KEYS = Object.freeze([
    'capabilityGap',
    'context_source',
    'gravity_well',
    'gravity_well_asserted_at',
    'lastGapCheck',
    'logical_layer',
    'stability',
    'strategic_weight'
]);

/**
 * @summary Safely parses a numeric edge weight, defaulting to `1.0`.
 * @param {Object} edgeData
 * @returns {Number}
 * @private
 */
function readEdgeWeight(edgeData) {
    const raw = Number(edgeData?.properties?.weight ?? 1.0);
    return Number.isFinite(raw) ? raw : 1.0;
}

/**
 * @summary Builds the deduplication signature for an edge tuple and producer ownership.
 * @param {String} source
 * @param {String} target
 * @param {String} type
 * @param {Object} [properties]
 * @returns {String}
 * @private
 */
function edgeDedupSignature(source, target, type, properties) {
    return `${source}\u0000${target}\u0000${type}\u0000${properties?.projectionSource ?? ''}`;
}

/**
 * @summary Reads a node's label and properties from either a Neo Record or plain object.
 * @param {Object|null} node
 * @returns {{id: String, label: String|null, properties: Object}|null}
 * @private
 */
function unwrapNode(node) {
    if (!node) return null;
    return {
        id        : node.isRecord ? node.get('id')         : node.id,
        label     : node.isRecord ? node.get('label')      : node.label,
        properties: (node.isRecord ? node.get('properties') : node.properties) || {}
    };
}

/**
 * @summary Checks whether a bare node in storage is eligible for core-tenant adoption.
 * Refuses non-`CONCEPT` nodes and any node owned by a distinct non-core tenant.
 * @param {Object|null} nodeData
 * @param {String} defaultTenantId
 * @returns {Boolean}
 * @private
 */
function isAdoptableBareConcept(nodeData, defaultTenantId) {
    if (!nodeData || nodeData.label !== 'CONCEPT') return false;

    const bareTenant = normalizeTenantId(nodeData.properties?.tenantId ?? nodeData.properties?.tenant);
    return !bareTenant || bareTenant === defaultTenantId;
}

/**
 * @summary Extracts runtime-owned properties from an adopted bare node that should survive onto
 * its newly projected tenant-qualified replacement.
 * @param {Object} bareProperties
 * @returns {Object}
 */
export function extractPreservedBareProperties(bareProperties = {}) {
    const preserved = {};

    for (const key of PRESERVED_BARE_RUNTIME_KEYS) {
        if (bareProperties[key] !== undefined) {
            preserved[key] = bareProperties[key];
        }
    }

    const vectorId = bareProperties.semanticVectorId;
    if (typeof vectorId === 'string' && vectorId.length > 0 && !vectorId.startsWith('summary_')) {
        preserved.semanticVectorId = vectorId;
    }

    return preserved;
}

/**
 * @summary Inspects storage for existing legacy bare `CONCEPT` nodes matching `adoptionMap`
 * (`bareId -> qualifiedId`) prior to upserting qualified nodes.
 *
 * Returns only verified adoptable bare `CONCEPT` nodes alongside their preserved runtime
 * properties and historical `adoptLegacy` eligibility flag.
 *
 * @param {Object} options
 * @param {Object} options.db Mounted `GraphService.db`.
 * @param {Map<String, String>} options.adoptionMap Candidate `bareId -> qualifiedId` pairs.
 * @param {String} [options.defaultTenantId=DEFAULT_CONCEPT_TENANT_ID] Core tenant owning bare nodes.
 * @returns {Map<String, {bareId: String, qualifiedId: String, preservedProperties: Object, adoptLegacy: Boolean}>}
 */
export function inspectLegacyBareConcepts({
    db,
    adoptionMap,
    defaultTenantId = DEFAULT_CONCEPT_TENANT_ID
} = {}) {
    const active = new Map();

    if (!db || !(adoptionMap instanceof Map) || adoptionMap.size === 0) {
        return active;
    }

    const
        coreTenant = normalizeTenantId(defaultTenantId) || DEFAULT_CONCEPT_TENANT_ID,
        bareIds    = [...adoptionMap.keys()],
        sqlite     = db.storage?.db;

    const recordIfEligible = (bareId, nodeData) => {
        if (!isAdoptableBareConcept(nodeData, coreTenant)) return;

        const props = nodeData.properties || {};

        active.set(bareId, {
            bareId,
            qualifiedId        : adoptionMap.get(bareId),
            preservedProperties: extractPreservedBareProperties(props),
            adoptLegacy        : CONCEPT_PAYLOAD_HASH_RE.test(props.payloadHash || '')
                && props.conceptProjectionVersion == null
        });
    };

    if (sqlite) {
        for (let i = 0; i < bareIds.length; i += SQLITE_IN_CLAUSE_BATCH_SIZE) {
            const
                chunk        = bareIds.slice(i, i + SQLITE_IN_CLAUSE_BATCH_SIZE),
                placeholders = chunk.map(() => '?').join(', '),
                rows         = sqlite.prepare(`SELECT id, data FROM Nodes WHERE id IN (${placeholders})`).all(...chunk);

            for (const row of rows) {
                try {
                    recordIfEligible(row.id, JSON.parse(row.data));
                } catch {
                    // Malformed persisted row is never silently adopted.
                }
            }
        }
    } else {
        for (const bareId of bareIds) {
            recordIfEligible(bareId, unwrapNode(db.nodes?.get?.(bareId)));
        }
    }

    return active;
}

/**
 * @summary Rewires all incident edges from adopted bare `CONCEPT` nodes onto their already-upserted
 * tenant-qualified replacements and removes the retired bare nodes in one atomic transaction.
 *
 * Uses `Edges(source, type, target)` and `Edges(target)` indexes in bounded `IN (...)` batches
 * rather than scanning the full `Edges` table. Duplicate tuples created when both bare and
 * qualified nodes already carried the same relation collapse to one surviving edge keeping max
 * weight. Cache invalidation runs via `db.syncCache()` plus explicit vicinity clearing for all
 * touched endpoints so local and peer processes observe the healed topology immediately.
 *
 * @param {Object} options
 * @param {Object} options.db Mounted `GraphService.db`.
 * @param {Map<String, {bareId: String, qualifiedId: String}>} options.activeAdoptions Verified adoption entries.
 * @returns {{conceptsAdopted: Number, edgesRewired: Number, edgesMerged: Number}}
 */
export function adoptLegacyBareConcepts({db, activeAdoptions} = {}) {
    const result = {
        conceptsAdopted: 0,
        edgesRewired   : 0,
        edgesMerged    : 0
    };

    if (!db || !(activeAdoptions instanceof Map) || activeAdoptions.size === 0) {
        return result;
    }

    const
        bareToQualified = new Map([...activeAdoptions.entries()].map(([bareId, info]) => [bareId, info.qualifiedId])),
        bareIds         = [...bareToQualified.keys()],
        qualifiedIds    = [...new Set(bareToQualified.values())],
        sqlite          = db.storage?.db;

    if (!sqlite) {
        return result;
    }

    db.storage.assertTestWriteIsolated();

    const touchedEndpoints = new Set([...bareIds, ...qualifiedIds]);
    const deletedEdgeIds   = new Set();
    const deletedBareIds   = [];

    const executeAdoption = sqlite.transaction(() => {
        const
            incidentById  = new Map(),
            existingBySig = new Map();

        const queryEdgesForIds = (ids, collector) => {
            for (let i = 0; i < ids.length; i += SQLITE_IN_CLAUSE_BATCH_SIZE) {
                const
                    chunk        = ids.slice(i, i + SQLITE_IN_CLAUSE_BATCH_SIZE),
                    placeholders = chunk.map(() => '?').join(', ');

                for (const row of sqlite.prepare(
                    `SELECT id, user_id, source, target, type, data FROM Edges WHERE source IN (${placeholders})`
                ).all(...chunk)) {
                    collector(row);
                }

                for (const row of sqlite.prepare(
                    `SELECT id, user_id, source, target, type, data FROM Edges WHERE target IN (${placeholders})`
                ).all(...chunk)) {
                    collector(row);
                }
            }
        };

        // 1. Collect every edge touching any adopted bare concept node.
        queryEdgesForIds(bareIds, row => {
            if (!incidentById.has(row.id)) {
                incidentById.set(row.id, row);
            }
        });

        // 2. Index existing edges already anchored on the qualified target nodes (excluding edges
        //    we are actively rewiring) so collisions keep max weight without per-edge SQL lookups.
        queryEdgesForIds(qualifiedIds, row => {
            if (incidentById.has(row.id)) return;

            let parsed;
            try {
                parsed = JSON.parse(row.data);
            } catch {
                return;
            }

            const sig = edgeDedupSignature(row.source, row.target, row.type, parsed.properties);
            if (!existingBySig.has(sig)) {
                existingBySig.set(sig, {id: row.id, parsed, weight: readEdgeWeight(parsed)});
            }
        });

        const
            updateEdgeStmt = sqlite.prepare('UPDATE Edges SET source = ?, target = ?, data = ? WHERE id = ?'),
            updateDataStmt = sqlite.prepare('UPDATE Edges SET data = ? WHERE id = ?'),
            deleteEdgeStmt = sqlite.prepare('DELETE FROM Edges WHERE id = ?'),
            hasEdgeStmt    = sqlite.prepare('SELECT 1 FROM Edges WHERE source = ? OR target = ? LIMIT 1'),
            deleteNodeStmt = sqlite.prepare('DELETE FROM Nodes WHERE id = ?');

        // 3. Rewire or merge every edge touching any adopted bare concept node.
        for (const row of incidentById.values()) {
            let parsed;
            try {
                parsed = JSON.parse(row.data);
            } catch {
                parsed = {id: row.id, source: row.source, target: row.target, type: row.type, properties: {}};
            }

            const
                newSource = bareToQualified.get(row.source) ?? row.source,
                newTarget = bareToQualified.get(row.target) ?? row.target;

            touchedEndpoints.add(row.source);
            touchedEndpoints.add(row.target);
            touchedEndpoints.add(newSource);
            touchedEndpoints.add(newTarget);

            // Drop synthetic self-loops formed only when twin bare/qualified nodes linked each other.
            if (newSource === newTarget && row.source !== row.target) {
                deleteEdgeStmt.run(row.id);
                deletedEdgeIds.add(row.id);
                result.edgesMerged++;
                continue;
            }

            const
                sig    = edgeDedupSignature(newSource, newTarget, row.type, parsed.properties),
                weight = readEdgeWeight(parsed),
                keeper = existingBySig.get(sig);

            if (keeper && keeper.id !== row.id) {
                if (weight > keeper.weight) {
                    keeper.parsed.properties        = {...(keeper.parsed.properties || {}), weight};
                    keeper.weight                   = weight;
                    updateDataStmt.run(JSON.stringify(keeper.parsed), keeper.id);
                }

                deleteEdgeStmt.run(row.id);
                deletedEdgeIds.add(row.id);
                result.edgesMerged++;
                continue;
            }

            parsed.source = newSource;
            parsed.target = newTarget;
            updateEdgeStmt.run(newSource, newTarget, JSON.stringify(parsed), row.id);
            existingBySig.set(sig, {id: row.id, parsed, weight});
            result.edgesRewired++;
        }

        // 4. Delete retired bare concept nodes only once zero edges reference them.
        for (const bareId of bareIds) {
            if (!hasEdgeStmt.get(bareId, bareId)) {
                if (deleteNodeStmt.run(bareId).changes === 1) {
                    deletedBareIds.push(bareId);
                    result.conceptsAdopted++;
                }
            }
        }
    });

    executeAdoption.immediate();

    // Consume GraphLog triggers from the raw SQLite transaction and clear vicinity markers on
    // every touched endpoint (old bare nodes, new qualified targets, and all linked neighbors).
    db.syncCache?.();

    const wasAutoSave = db.autoSave;
    db.autoSave = false;

    try {
        for (const edgeId of deletedEdgeIds) {
            if (db.edges?.get?.(edgeId)) {
                db.edges.remove(edgeId);
            }
        }

        for (const bareId of deletedBareIds) {
            if (db.nodes?.get?.(bareId)) {
                db.nodes.remove(bareId);
            }
            db.lastAccessMap?.delete?.(bareId);
        }

        for (const endpointId of touchedEndpoints) {
            db.vicinityLoadedNodes?.delete?.(endpointId);
        }
    } finally {
        db.autoSave = wasAutoSave;
    }

    return result;
}
