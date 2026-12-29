import {createRecoveryDiagnosisEvent} from '../../../services/memory-core/helpers/recoveryRunStateStore.mjs';

/**
 * @module ai/daemons/orchestrator/services/dataIntegrityCoverageDiagnosis
 * @summary Pure detect-producer for the data-integrity coverage-drift signal (the first leaf of the
 * data-integrity detect-signal) — the DETECT half of the v13.1 corruption-recovery gate. Turns a Chroma
 * vector-coverage audit (`auditChromaVectorCoverage`) into a `recovery-diagnosis` when a Memory Core
 * collection is "up but data-gutted" (metadata rows present, vectors missing — the corruption-incident
 * shape), so the immune system can heal autonomously rather than report a gutted store as healthy.
 *
 * Detect-only by construction: it consumes a coverage RESULT and emits a diagnosis — it performs no
 * repair / re-embed / restore / Chroma mutation (those are the recovery actuator + defrag). It emits
 * `recoveryClass: 'data-integrity'` + raw `evidenceFacts` (the autonomous classifier's input), targeting the Memory Core
 * `compose-service` (per-collection drift carried in `evidenceFacts`/`details` — no per-collection
 * target kind, for blast-control). Mirrors the supervised-task producer-core pattern: pure, with the
 * audit result injected so it is testable in isolation.
 */

/**
 * @summary Tells what a coverage audit proves about each collection. A gap leads to a diagnosis. An unreadable index or
 * extra vectors alone prove neither damage nor health, so nothing is said about such a collection.
 *
 * Also extracts per-collection measured sizes (`collectionSizes` from `metadataRowCount`), drifted gap counts
 * (`missingCountsByCollection`), and strictly transient in-memory bounded gap ids (`gapIdsByCollection`) so the
 * sweep's document-presence gatherer can probe surviving source text without persisting any row ids into
 * diagnostic facts or durable records.
 *
 * @param {Object} options
 * @param {Object[]} options.collections The rows of `auditChromaVectorCoverage()`.
 * @param {Number} options.observedAt Epoch milliseconds when the audit was observed.
 * @param {String} options.serviceId The Memory Core compose-service identifier.
 * @param {Number} [options.maxGapSampleSize=100] Maximum transient gap ids retained per drifted collection.
 * @returns {{
 *   diagnosis                : Object|null,
 *   measuredCollections      : String[],
 *   collectionSizes          : Object,
 *   missingCountsByCollection: Object,
 *   gapIdsByCollection       : Object,
 *   probe                    : Object
 * }} `measuredCollections` names those whose coverage is known, with a gap or without one.
 */
export function interpretCoverageAudit({collections, observedAt, serviceId, maxGapSampleSize = 100}) {
    const rows     = Array.isArray(collections) ? collections : [],
          measured = rows.filter(({ok, error, indexFileAbsent, missingFromVectorCount: missing, extraInVectorCount: extra}) => {
              if (ok === true) return error == null;
              if (ok !== false || (error != null && indexFileAbsent !== true)) return false;
              return (Number.isSafeInteger(missing) && missing > 0) || (indexFileAbsent === true && missing === 0 && extra === 0);
          }),
          unresolved = rows.filter(row => !measured.includes(row)).map(({name}) => name),
          nameCounts = rows.reduce((map, row) => {
              if (typeof row?.name === 'string' && row.name.length > 0) {
                  map.set(row.name, (map.get(row.name) ?? 0) + 1);
              }
              return map;
          }, new Map()),
          collectionSizes           = {},
          missingCountsByCollection = {},
          gapIdsByCollection        = {},
          gapCap                    = Number.isFinite(maxGapSampleSize) && maxGapSampleSize > 0
              ? Math.floor(maxGapSampleSize)
              : 100;

    for (const row of measured) {
        const name        = row?.name,
              unambiguous = typeof name === 'string' &&
                  name.length > 0 &&
                  !unresolved.includes(name) &&
                  row.duplicateCollectionName !== true &&
                  nameCounts.get(name) === 1;

        if (!unambiguous) {
            continue;
        }

        if (Number.isSafeInteger(row.metadataRowCount) && row.metadataRowCount >= 0) {
            collectionSizes[name] = row.metadataRowCount;
        }

        if (Number.isSafeInteger(row.missingFromVectorCount) && row.missingFromVectorCount > 0) {
            missingCountsByCollection[name] = row.missingFromVectorCount;

            const candidateIds = Array.isArray(row.missingVectorIds)
                ? row.missingVectorIds
                : (Array.isArray(row.missingFromVectorSample) ? row.missingFromVectorSample : null);

            if (candidateIds) {
                const uniqueGapIds = [...new Set(candidateIds.filter(id => typeof id === 'string' && id.length > 0))].slice(0, gapCap);
                if (uniqueGapIds.length > 0) {
                    gapIdsByCollection[name] = uniqueGapIds;
                }
            }
        }
    }

    return {
        diagnosis: buildDataIntegrityCoverageDiagnosis({
            coverageResult: {collections: measured.filter(row => row.missingFromVectorCount > 0)},
            observedAt,
            serviceId
        }),
        // Chroma can hold a name twice. It counts as measured only if both are.
        measuredCollections: measured.map(({name}) => name).filter(name => !unresolved.includes(name)),
        collectionSizes,
        missingCountsByCollection,
        gapIdsByCollection,
        probe              : unresolved.length ? {status: 'probe-unavailable', probeError: 'Unresolved vector coverage'} : {status: 'ok'}
    }
}

/**
 * @summary Builds a data-integrity `recovery-diagnosis` from a Chroma vector-coverage audit result.
 *
 * Pure — no I/O. Returns a diagnosis when ANY collection's coverage `ok === false` (drift); returns
 * `null` when every collection is clean (never a false positive). The caller (the diagnostics daemon)
 * supplies the `auditChromaVectorCoverage()` result + the Memory Core service id.
 *
 * @param {Object} options
 * @param {Object} options.coverageResult The `auditChromaVectorCoverage()` result — `{collections:[{name, ok, ...}]}`.
 * @param {Number} options.observedAt Epoch milliseconds when the audit was observed.
 * @param {String} options.serviceId The Memory Core compose-service identifier.
 * @returns {Object|null} A `recovery-diagnosis` event (`data-integrity`, raw evidence) when drift is present, else `null`.
 * @throws {TypeError} when `serviceId` is missing/empty or `observedAt` is not a finite number.
 */
export function buildDataIntegrityCoverageDiagnosis({coverageResult, observedAt, serviceId} = {}) {
    if (typeof serviceId !== 'string' || serviceId.length === 0) {
        throw new TypeError('buildDataIntegrityCoverageDiagnosis: serviceId is required');
    }
    if (!Number.isFinite(observedAt)) {
        throw new TypeError('buildDataIntegrityCoverageDiagnosis: observedAt must be a finite number');
    }

    const collections = Array.isArray(coverageResult?.collections) ? coverageResult.collections : [],
          drifted     = collections.filter(collection => collection?.ok === false);

    // Clean coverage → no diagnosis (never a false positive).
    if (drifted.length === 0) {
        return null;
    }

    return createRecoveryDiagnosisEvent({
        diagnosisId   : `data-integrity:${serviceId}:coverage-drift:${observedAt}`,
        recoveryClass : 'data-integrity',
        confidence    : 1,
        targetIdentity: {kind: 'compose-service', id: serviceId},
        evidenceFacts : drifted.map(collection => ({
            type                  : 'vector-coverage-drift',
            collection            : collection.name,
            missingFromVectorCount: collection.missingFromVectorCount,
            extraInVectorCount    : collection.extraInVectorCount
        })),
        observedAt,
        source : 'data-integrity-coverage-monitor',
        details: {
            reasonCode        : 'data-integrity-coverage-drift',
            driftedCollections: drifted.map(collection => collection.name)
        }
    });
}
