/**
 * @module ai/daemons/orchestrator/services/dataIntegrityEvidenceGatherer
 * @summary Sweep-level evidence coordinator for the data-integrity self-heal loop: runs the coverage,
 * bounded document-presence, dimension-consistency, and KB dead-element probes with per-collection
 * failure isolation, then assembles privacy-safe per-collection evidence rows for the mode classifier.
 *
 * Strictly pure-injectable (zero `AiConfig` imports): `Orchestrator` reads resolved config leaves at the
 * use-site and injects `expectedDimension`, `collectionNames`, `storageRouter`, and probe callbacks here.
 * Transient gap ids surfaced by `interpretCoverageAudit` stay strictly in-memory for the bounded
 * document-presence probe and are never carried into assembled evidence rows, diagnoses, or probe payloads.
 *
 * @see ai/daemons/orchestrator/services/dataIntegrityCoverageDiagnosis.mjs
 * @see ai/daemons/orchestrator/services/dimensionConsistencyGatherer.mjs
 * @see ai/daemons/orchestrator/services/dataIntegrityEvidenceAssembler.mjs
 */

import {auditCollectionDocumentPresence}               from '../../../scripts/maintenance/checkChromaIntegrity.mjs';
import {interpretCoverageAudit}                        from './dataIntegrityCoverageDiagnosis.mjs';
import {assembleDataIntegrityEvidence}                 from './dataIntegrityEvidenceAssembler.mjs';
import {createLiveDimensionConsistencyOutcomeGatherer} from './dimensionConsistencyGatherer.mjs';

/**
 * @summary Maximum missing-from-vector gap ids probed per collection during one sweep cycle.
 * Matches `auditCollectionDocumentPresence`'s default bound so coverage sampling and presence reads stay aligned.
 * @type {Number}
 */
export const DEFAULT_DOCUMENT_PRESENCE_SAMPLE_SIZE = 100;

const SAFE_DOCUMENT_PRESENCE_REASONS = new Set([
    'storage-not-ready',
    'missing-gap-ids',
    'unbound-collection',
    'handle-unavailable',
    'collection-mismatch',
    'read-failed',
    'invalid-request',
    'invalid-response',
    'incomplete-response'
]);

/**
 * @summary Normalizes any document-presence error to a bounded safe reason code so raw provider errors
 * never reach diagnostic records or scheduler task details.
 * @param {*} rawError
 * @param {Boolean} [incomplete=false]
 * @returns {String}
 */
function toSafeDocumentPresenceReason(rawError, incomplete = false) {
    if (typeof rawError === 'string' && SAFE_DOCUMENT_PRESENCE_REASONS.has(rawError)) {
        return rawError;
    }
    return incomplete ? 'incomplete-response' : 'read-failed';
}

/**
 * @summary Resolves the exact matching collection handle from `storageRouter` for `collectionName`.
 * Never cross-binds an unknown or foreign collection name to a different store handle.
 *
 * @param {Object} options
 * @param {Object} options.storageRouter
 * @param {String} options.collectionName
 * @param {{memory?: String, session?: String}} options.collectionNames
 * @returns {Promise<{collection: Object|null, error: String|null}>}
 */
async function resolveBoundCollectionHandle({storageRouter, collectionName, collectionNames}) {
    let getter = null;

    if (collectionName === collectionNames.memory) {
        getter = 'getMemoryCollection';
    } else if (collectionName === collectionNames.session) {
        getter = 'getSummaryCollection';
    } else {
        return {collection: null, error: 'unbound-collection'};
    }

    if (typeof storageRouter?.[getter] !== 'function') {
        return {collection: null, error: 'handle-unavailable'};
    }

    const collection = await storageRouter[getter]();

    if (!collection || typeof collection.get !== 'function') {
        return {collection: null, error: 'handle-unavailable'};
    }

    if (collection.name !== undefined && (typeof collection.name !== 'string' || collection.name !== collectionName)) {
        return {collection: null, error: 'collection-mismatch'};
    }

    return {collection, error: null};
}

/**
 * @summary Runs bounded document-presence audits for measured collections with `missingFromVectorCount > 0`.
 *
 * Returns structured per-collection presence summaries (`documentsPresentCount`, `documentsAbsentCount`,
 * `documentsVerifiedCount`, `complete`, `bounded`) plus a privacy-safe `probe` envelope. Never leaks row
 * ids, document text, metadata payloads, or raw vectors.
 *
 * @param {Object} options
 * @param {Object} [options.missingCountsByCollection={}] `{[collectionName]: missingFromVectorCount}`.
 * @param {Object} [options.gapIdsByCollection={}] Transient `{[collectionName]: String[]}` gap ids.
 * @param {Object} options.storageRouter Memory Core storage router (`ready`, `getMemoryCollection`, `getSummaryCollection`).
 * @param {{memory?: String, session?: String}} [options.collectionNames] Configured Memory Core collection names.
 * @param {Number} [options.sampleSize=DEFAULT_DOCUMENT_PRESENCE_SAMPLE_SIZE] Maximum gap ids audited per collection.
 * @param {Function} [options.auditFn=auditCollectionDocumentPresence] Injectable document-presence audit primitive.
 * @returns {Promise<{observationsByCollection: Object, probe: Object}>}
 */
export async function gatherDocumentPresence({
    missingCountsByCollection = {},
    gapIdsByCollection        = {},
    storageRouter,
    collectionNames           = {memory: 'neo-agent-memory', session: 'neo-agent-sessions'},
    sampleSize                = DEFAULT_DOCUMENT_PRESENCE_SAMPLE_SIZE,
    auditFn                   = auditCollectionDocumentPresence
} = {}) {
    const driftedNames = Object.keys(missingCountsByCollection)
        .filter(name => Number.isSafeInteger(missingCountsByCollection[name]) && missingCountsByCollection[name] > 0);

    if (driftedNames.length === 0) {
        return {
            observationsByCollection: {},
            probe                   : {status: 'ok'}
        };
    }

    const observationsByCollection = {},
          unverifiedCollections    = [],
          boundedCollections       = [],
          errors                   = [];

    try {
        await storageRouter.ready();
    } catch {
        for (const name of driftedNames) {
            observationsByCollection[name] = {
                documentsPresentCount : null,
                documentsAbsentCount  : 0,
                documentsVerifiedCount: 0,
                complete              : false,
                bounded               : false
            };
            unverifiedCollections.push(name);
        }

        return {
            observationsByCollection,
            probe: {
                status    : 'probe-unavailable',
                probeError: 'storage-not-ready',
                unverifiedCollections
            }
        };
    }

    const boundedSampleSize = Number.isFinite(sampleSize) && sampleSize > 0
        ? Math.floor(sampleSize)
        : DEFAULT_DOCUMENT_PRESENCE_SAMPLE_SIZE;

    for (const name of driftedNames) {
        const missingCount = missingCountsByCollection[name],
              gapIds       = Array.isArray(gapIdsByCollection?.[name]) ? gapIdsByCollection[name] : [];

        if (gapIds.length === 0) {
            observationsByCollection[name] = {
                documentsPresentCount : null,
                documentsAbsentCount  : 0,
                documentsVerifiedCount: 0,
                complete              : false,
                bounded               : false
            };
            unverifiedCollections.push(name);
            errors.push(`${name}: missing-gap-ids`);
            continue;
        }

        let handle;

        try {
            handle = await resolveBoundCollectionHandle({storageRouter, collectionName: name, collectionNames});
        } catch {
            handle = {collection: null, error: 'handle-unavailable'};
        }

        if (handle.error || !handle.collection) {
            observationsByCollection[name] = {
                documentsPresentCount : null,
                documentsAbsentCount  : 0,
                documentsVerifiedCount: 0,
                complete              : false,
                bounded               : false
            };
            unverifiedCollections.push(name);
            errors.push(`${name}: ${toSafeDocumentPresenceReason(handle.error || 'handle-unavailable')}`);
            continue;
        }

        const auditedIds = gapIds.slice(0, boundedSampleSize);
        let   auditResult;

        try {
            auditResult = await auditFn({
                collection    : handle.collection,
                collectionName: name,
                ids           : auditedIds,
                sampleSize    : boundedSampleSize
            });
        } catch {
            auditResult = {
                collection           : name,
                documentsPresentCount: 0,
                sampledCount         : 0,
                error                : 'read-failed'
            };
        }

        const bounded = missingCount > auditedIds.length;

        if (auditResult?.error && auditResult.incomplete !== true) {
            observationsByCollection[name] = {
                documentsPresentCount : null,
                documentsAbsentCount  : 0,
                documentsVerifiedCount: 0,
                complete              : false,
                bounded
            };
            unverifiedCollections.push(name);
            errors.push(`${name}: ${toSafeDocumentPresenceReason(auditResult.error, false)}`);
            continue;
        }

        const verifiedCount = Number.isFinite(auditResult?.sampledCount) ? auditResult.sampledCount : 0,
              presentCount  = Number.isFinite(auditResult?.documentsPresentCount) ? auditResult.documentsPresentCount : 0,
              absentCount   = Number.isFinite(auditResult?.documentsAbsentCount)
                  ? auditResult.documentsAbsentCount
                  : Math.max(0, verifiedCount - presentCount),
              incomplete    = auditResult?.incomplete === true || verifiedCount < auditedIds.length,
              isBounded     = missingCount > verifiedCount && !incomplete,
              complete      = !incomplete && !isBounded && verifiedCount === missingCount;

        observationsByCollection[name] = {
            documentsPresentCount : presentCount,
            documentsAbsentCount  : absentCount,
            documentsVerifiedCount: verifiedCount,
            complete,
            bounded               : bounded || isBounded
        };

        if (incomplete) {
            unverifiedCollections.push(name);
            errors.push(`${name}: ${toSafeDocumentPresenceReason(auditResult?.error, true)}`);
        } else if (bounded || isBounded) {
            boundedCollections.push(name);
        }
    }

    if (errors.length > 0) {
        return {
            observationsByCollection,
            probe: {
                status    : 'probe-unavailable',
                probeError: errors.join('; '),
                unverifiedCollections,
                ...(boundedCollections.length ? {boundedCollections} : {})
            }
        };
    }

    if (boundedCollections.length > 0) {
        return {
            observationsByCollection,
            probe: {
                status: 'bounded',
                boundedCollections
            }
        };
    }

    return {
        observationsByCollection,
        probe: {status: 'ok'}
    };
}

/**
 * @summary Builds the orchestrator's data-integrity evidence gatherer closure.
 *
 * Isolates coverage, bounded document-presence, dimension-consistency, and KB dead-element probes so a
 * failure on one collection or probe never suppresses healthy siblings or independent findings, surfaces
 * structured `probes` (`coverage`, `dimensions`, `documentPresence`, `kbDeadElements`), and feeds measured
 * `collectionSizes` and structured document-presence evidence into `assembleDataIntegrityEvidence` without
 * substituting `0` for unmeasured inputs or leaking row ids/text/vectors.
 *
 * @param {Object} options
 * @param {String} options.serviceId Memory Core compose-service id.
 * @param {Number} options.expectedDimension Configured embedding dimension.
 * @param {Object} options.storageRouter Memory Core storage router.
 * @param {{memory?: String, session?: String}} [options.collectionNames] Configured Memory Core collection names.
 * @param {Function} options.gatherCoverage `async () => {collections: Object[]}` coverage audit callback.
 * @param {Function} options.gatherKbDeadElements `async (observedAt) => Object` KB dead-element callback.
 * @param {Number} [options.documentPresenceSampleSize=DEFAULT_DOCUMENT_PRESENCE_SAMPLE_SIZE]
 * @param {Number} [options.dimensionSampleSize=100]
 * @param {Function} [options.dimensionAuditFn] Injectable dimension audit primitive (for tests).
 * @param {Function} [options.documentPresenceAuditFn] Injectable document-presence audit primitive (for tests).
 * @param {Function} [options.nowFn=Date.now] Injectable clock.
 * @returns {Function} `async () => Promise<{rows: Object[], probes: Object}>`
 */
export function createDataIntegrityEvidenceGatherer({
    serviceId,
    expectedDimension,
    storageRouter,
    collectionNames            = {memory: 'neo-agent-memory', session: 'neo-agent-sessions'},
    gatherCoverage,
    gatherKbDeadElements,
    documentPresenceSampleSize = DEFAULT_DOCUMENT_PRESENCE_SAMPLE_SIZE,
    dimensionSampleSize        = 100,
    dimensionAuditFn,
    documentPresenceAuditFn,
    nowFn                      = Date.now
} = {}) {
    const dimensionGatherer = createLiveDimensionConsistencyOutcomeGatherer({
        storageRouter,
        expectedDimension,
        serviceId,
        collectionNames,
        sampleSize: dimensionSampleSize,
        auditFn   : dimensionAuditFn
    });

    return async () => {
        const observedAt = nowFn();
        let   coverage;

        try {
            coverage = interpretCoverageAudit({
                ...await gatherCoverage(),
                observedAt,
                serviceId,
                maxGapSampleSize: documentPresenceSampleSize
            });
        } catch (error) {
            coverage = {
                diagnosis                : null,
                measuredCollections      : [],
                collectionSizes          : {},
                missingCountsByCollection: {},
                gapIdsByCollection       : {},
                probe                    : {status: 'probe-unavailable', probeError: error?.message ?? String(error)}
            };
        }

        const [dimensionOutcome, documentPresenceOutcome, kbOutcome] = await Promise.all([
            dimensionGatherer(observedAt),
            gatherDocumentPresence({
                missingCountsByCollection: coverage.missingCountsByCollection,
                gapIdsByCollection       : coverage.gapIdsByCollection,
                storageRouter,
                collectionNames,
                sampleSize               : documentPresenceSampleSize,
                auditFn                  : documentPresenceAuditFn
            }),
            gatherKbDeadElements(observedAt)
        ]);

        const {diagnosis: kbDiagnosis = null, ...kbProbe} = kbOutcome || {
            status: 'probe-unavailable', probeError: 'kb dead-element gatherer returned no outcome'
        };

        const unverifiedDimensionCollections = new Set([
            ...(dimensionOutcome?.failedCollections || []),
            ...(dimensionOutcome?.incompleteCollections || [])
        ]);

        // Exclude any collection whose own dimension probe failed or returned incomplete from clean
        // measuredCollections so an unverified collection never falsely certifies clean or lifts a fence,
        // while healthy sibling collections remain eligible.
        const measuredCollections = (coverage.measuredCollections || [])
                  .filter(name => !unverifiedDimensionCollections.has(name)),
              coverageProbe       = coverage.probe,
              dimensionProbe      = dimensionOutcome?.probe || {status: 'probe-unavailable', probeError: 'dimension gatherer returned no outcome'},
              docPresenceProbe    = documentPresenceOutcome?.probe || {status: 'probe-unavailable', probeError: 'document-presence gatherer returned no outcome'},
              diagnoses           = [coverage.diagnosis, dimensionOutcome?.diagnosis, kbDiagnosis].filter(Boolean);

        if (!diagnoses.length && !measuredCollections.length && coverageProbe.status !== 'ok' && kbProbe.status !== 'clean') {
            throw new Error(`${coverageProbe.probeError}; kbDeadElements: ${kbProbe.probeError || kbProbe.reason || kbProbe.status}`);
        }

        return {
            rows: assembleDataIntegrityEvidence({
                diagnoses,
                collectionSizes             : coverage.collectionSizes,
                documentsPresentByCollection: documentPresenceOutcome?.observationsByCollection || {},
                measuredCollections,
                serviceId
            }),
            probes: {
                coverage        : coverageProbe,
                dimensions      : dimensionProbe,
                documentPresence: docPresenceProbe,
                kbDeadElements  : kbProbe
            }
        };
    };
}
