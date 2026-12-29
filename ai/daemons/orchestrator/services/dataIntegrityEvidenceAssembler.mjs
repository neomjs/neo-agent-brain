/**
 * @module ai/daemons/orchestrator/services/dataIntegrityEvidenceAssembler
 * @summary The glue between the detect-producers and the self-heal classifier: assembles per-collection
 * classifier-input rows from the producers' `recovery-diagnosis` events, augmenting with the two fields the
 * producers' `evidenceFacts` do not carry — per-collection `rowCount` (the false-storm-ratio denominator)
 * and `documentsPresentCount` (the WAL-stall-vs-wipe discriminator).
 *
 * The producers emit per-SIGNAL diagnoses (coverage-drift / dimension-mismatch / count-regression /
 * sqlite-integrity / store-bloat) with raw `evidenceFacts`; the classifier reads per-COLLECTION rows. This
 * re-groups the per-collection facts (including collection-scoped KB dead-element `store-bloat`) by collection
 * and folds store-wide facts (sqlite / service-level bloat) into one store-level row keyed by `serviceId`.
 *
 * Pure (no I/O): the Orchestrator-side evidence gatherer runs the producers, reads the collection counts (the
 * coverage audit already has them) + the doc-presence audit, then calls this; the runner classifies the rows.
 *
 * @see ai/daemons/orchestrator/services/dataIntegrityModeClassifier.mjs
 * @see ai/daemons/orchestrator/services/DataIntegrityDiagnosisService.mjs
 */

/**
 * @summary Projects one collection's document-presence observation into classifier-safe numeric/boolean fields.
 * Unmeasured entries (`null`/`undefined`) stay `null` rather than collapsing to `0`, and only aggregate counts
 * and completeness flags are copied so row ids, document text, metadata payloads, and raw vectors never cross
 * into diagnostic evidence rows.
 *
 * @param {Number|Object|null|undefined} observation
 * @returns {Object}
 */
function projectDocumentPresence(observation) {
    if (Number.isFinite(observation)) {
        return {documentsPresentCount: observation};
    }

    if (observation && typeof observation === 'object') {
        return {
            documentsPresentCount   : Number.isFinite(observation.documentsPresentCount)  ? observation.documentsPresentCount  : null,
            documentsAbsentCount    : Number.isFinite(observation.documentsAbsentCount)   ? observation.documentsAbsentCount   : 0,
            documentsVerifiedCount  : Number.isFinite(observation.documentsVerifiedCount) ? observation.documentsVerifiedCount : 0,
            documentPresenceComplete: observation.complete === true,
            documentPresenceBounded : observation.bounded === true
        };
    }

    return {documentsPresentCount: null};
}

/**
 * @summary Assembles the classifier-input rows from the producers' diagnoses + the augmenting audit data.
 *
 * @param {Object} options
 * @param {Object[]} [options.diagnoses=[]] The detect-producers' `recovery-diagnosis` events (each with `evidenceFacts`).
 * @param {Object} [options.collectionSizes={}] `{collection: rowCount}` — the per-collection stored-row counts (measured only; omitted stays `null`).
 * @param {Object} [options.documentsPresentByCollection={}] `{collection: Number | {documentsPresentCount, documentsAbsentCount, documentsVerifiedCount, complete, bounded}}` — the doc-presence audit (omitted stays `null`).
 * @param {String[]} [options.measuredCollections=[]] Collections whose coverage is known. Each gets a row, and without
 *     a finding it classifies as clean, which is what ends a quarantine.
 * @param {String} [options.serviceId='mc-server'] The Memory Core compose-service id (the store-level row's collection key).
 * @returns {Object[]} Per-collection classifier-input rows (+ one store-level row when a sqlite/bloat signal fired).
 */
export function assembleDataIntegrityEvidence({
    diagnoses                    = [],
    collectionSizes              = {},
    documentsPresentByCollection = {},
    measuredCollections          = [],
    serviceId                    = 'mc-server'
} = {}) {
    const byCollection = new Map();

    let sqliteIntegrityOk = true,
        sizeAnomaly       = false;

    const ensureRow = collection => {
        if (!byCollection.has(collection)) {
            byCollection.set(collection, {
                collection,
                rowCount              : Number.isFinite(collectionSizes?.[collection]) ? collectionSizes[collection] : null,
                missingFromVectorCount: 0,
                ...projectDocumentPresence(documentsPresentByCollection?.[collection]),
                mismatchedVectorCount : 0,
                countRegressed        : false
            });
        }
        return byCollection.get(collection);
    };

    measuredCollections.forEach(ensureRow);

    for (const diagnosis of (Array.isArray(diagnoses) ? diagnoses : [])) {
        for (const fact of (Array.isArray(diagnosis?.evidenceFacts) ? diagnosis.evidenceFacts : [])) {
            switch (fact?.type) {
                case 'vector-coverage-drift':
                    ensureRow(fact.collection).missingFromVectorCount = fact.missingFromVectorCount ?? 0;
                    break;
                case 'vector-dimension-mismatch': {
                    const row = ensureRow(fact.collection);
                    row.mismatchedVectorCount = fact.mismatchedVectorCount ?? 0;
                    if (Number.isFinite(fact.sampledCount)) {
                        row.dimensionSampledCount = fact.sampledCount;
                    }
                    if (fact.incomplete === true) {
                        row.dimensionSampleIncomplete = true;
                    }
                    break;
                }
                case 'vector-count-regression':
                    ensureRow(fact.collection).countRegressed = (fact.currentCount ?? 0) < (fact.previousCount ?? 0);
                    break;
                case 'sqlite-integrity-failure':
                    sqliteIntegrityOk = false;
                    break;
                case 'store-bloat':
                    if (typeof fact.collection === 'string' && fact.collection.length > 0) {
                        const row = ensureRow(fact.collection);
                        row.sizeAnomaly = true;
                        if (Number.isFinite(fact.liveCount) && !Number.isFinite(collectionSizes?.[fact.collection])) {
                            row.rowCount = fact.liveCount;
                        }
                        if (Number.isFinite(fact.hnswOccupancy)) {
                            row.hnswOccupancy = fact.hnswOccupancy;
                        }
                        if (Number.isFinite(fact.liveCount)) {
                            row.liveCount = fact.liveCount;
                        }
                        if (Number.isFinite(fact.deadElementCount)) {
                            row.deadElementCount = fact.deadElementCount;
                        }
                        if (Number.isFinite(fact.deadFraction)) {
                            row.deadFraction = fact.deadFraction;
                        }
                    } else {
                        sizeAnomaly = true;
                    }
                    break;
            }
        }
    }

    const rows = [...byCollection.values()];

    // Store-level signals (SQLite integrity / store bloat) are not per-collection — fold them into one
    // store-level row keyed by the service id, so the classifier routes the store-level mode once.
    if (!sqliteIntegrityOk || sizeAnomaly) {
        rows.push({
            collection            : serviceId,
            rowCount              : null,
            missingFromVectorCount: 0,
            documentsPresentCount : null,
            mismatchedVectorCount : 0,
            countRegressed        : false,
            sqliteIntegrityOk,
            sizeAnomaly
        });
    }

    return rows;
}
