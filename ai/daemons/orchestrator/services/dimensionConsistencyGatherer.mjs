/**
 * @module ai/daemons/orchestrator/services/dimensionConsistencyGatherer
 * @summary Orchestrator live-Chroma gatherer for the dimension-consistency detect signal — the audit +
 * scheduling half that `dimensionConsistencyDiagnosis` (detect-only, samples-injected) deliberately omits.
 *
 * It runs the pure, embedder-free `auditCollectionVectorDimensions` primitive across the supplied live
 * collections to produce the producer's per-collection samples, then feeds them to
 * `buildDimensionConsistencyDiagnosis` to emit a `recovery-diagnosis` (or `null` when every sampled
 * collection's vectors match the configured embedding dimension).
 *
 * Degrade-not-throw: the audit primitive returns a zero-count sample with an `error` field on probe failure
 * rather than throwing, so one unreachable collection never aborts the gather — the remaining collections'
 * mismatches still surface. The audit is a read-only `.get` and does NOT invoke the embedder, so this
 * gatherer is not gated by the embed canary. Pure-ish: the only I/O is the injected collections' reads.
 */

import {auditCollectionVectorDimensions}    from '../../../scripts/maintenance/checkChromaIntegrity.mjs';
import {buildDimensionConsistencyDiagnosis} from './dimensionConsistencyDiagnosis.mjs';

/**
 * @summary Summarizes per-collection dimension-audit outcomes into structured probe status without
 * leaking row ids or vectors. A collection whose probe threw or returned a short/malformed/duplicate/foreign
 * sample is surfaced in `failedCollections` / `incompleteCollections` so healthy siblings and independent
 * probes remain intact while incomplete collections never certify clean or targeted repair.
 *
 * @param {Object[]} samples Per-collection dimension audit samples.
 * @returns {{probe: Object, failedCollections: String[], incompleteCollections: String[]}}
 */
function summarizeDimensionSamples(samples = []) {
    const failedCollections     = [],
          incompleteCollections = [],
          errors                = [];

    for (const sample of samples) {
        const name = sample?.collection ?? 'unknown';

        if (sample?.incomplete === true) {
            incompleteCollections.push(name);
            errors.push(`${name}: ${sample.error || 'incomplete dimension sample'}`);
        } else if (sample?.error) {
            failedCollections.push(name);
            errors.push(`${name}: ${sample.error}`);
        }
    }

    if (errors.length === 0) {
        return {
            probe                : {status: 'ok'},
            failedCollections    : [],
            incompleteCollections: []
        };
    }

    return {
        probe: {
            status    : 'probe-unavailable',
            probeError: errors.join('; '),
            ...(failedCollections.length ? {failedCollections} : {}),
            ...(incompleteCollections.length ? {incompleteCollections} : {})
        },
        failedCollections,
        incompleteCollections
    };
}

/**
 * @summary Gathers per-collection vector-dimension samples from live Chroma collections and returns both
 * the `recovery-diagnosis` (or `null`) and structured probe status (`ok` / `probe-unavailable`).
 *
 * Each collection is audited independently so a probe error or short reply on one collection never
 * discards sibling collections' mismatches or healthy probes.
 *
 * @param {Object} options
 * @param {Array<{collection: Object, collectionName: String}>} [options.collections=[]] Live collections to audit.
 * @param {Number} options.expectedDimension The configured embedding dimension.
 * @param {String} options.serviceId The Memory Core compose-service identifier.
 * @param {Number} options.observedAt Epoch milliseconds when the audit is observed.
 * @param {Number} [options.sampleSize=100] Vectors to sample per collection.
 * @param {Function} [options.auditFn=auditCollectionVectorDimensions] The dimension-audit primitive — injectable for tests.
 * @returns {Promise<{diagnosis: Object|null, probe: Object, failedCollections: String[], incompleteCollections: String[]}>}
 */
export async function gatherDimensionConsistencyOutcome({
    collections      = [],
    expectedDimension,
    serviceId,
    observedAt,
    sampleSize       = 100,
    auditFn          = auditCollectionVectorDimensions
} = {}) {
    const samples = [];

    for (const {collection, collectionName} of collections) {
        try {
            samples.push(await auditFn({collection, collectionName, expectedDimension, sampleSize}));
        } catch (error) {
            samples.push({
                collection           : collectionName,
                expectedDimension,
                mismatchedVectorCount: 0,
                sampledCount         : 0,
                error                : error?.message ?? String(error)
            });
        }
    }

    return {
        diagnosis: buildDimensionConsistencyDiagnosis({samples, observedAt, serviceId}),
        ...summarizeDimensionSamples(samples)
    };
}

/**
 * @summary Gathers per-collection vector-dimension samples from live Chroma collections and builds a
 * dimension-consistency `recovery-diagnosis`.
 *
 * @param {Object} options
 * @param {Array<{collection: Object, collectionName: String}>} [options.collections=[]] Live collections to audit.
 * @param {Number} options.expectedDimension The configured embedding dimension.
 * @param {String} options.serviceId The Memory Core compose-service identifier.
 * @param {Number} options.observedAt Epoch milliseconds when the audit is observed.
 * @param {Number} [options.sampleSize=100] Vectors to sample per collection.
 * @param {Function} [options.auditFn=auditCollectionVectorDimensions] The dimension-audit primitive — injectable for tests.
 * @returns {Promise<Object|null>} A `recovery-diagnosis` event when any collection has a dimension mismatch, else `null`.
 */
export async function gatherDimensionConsistencyDiagnosis(options = {}) {
    return (await gatherDimensionConsistencyOutcome(options)).diagnosis;
}

/**
 * @summary Builds the live-Chroma dimension-consistency outcome gatherer the data-integrity sweep schedules:
 * resolves each Memory Core collection independently from the injected storage router, audits each collection's
 * stored-vector dimensions, and returns `{diagnosis, probe, failedCollections, incompleteCollections}`.
 *
 * Degrade-not-throw with structured probe status: a `storageRouter.ready()` failure or per-collection handle
 * resolution failure is NEVER silently swallowed to `null` — it surfaces `probe: {status: 'probe-unavailable', ...}`
 * while still auditing any surviving sibling collection.
 *
 * @param {Object} options
 * @param {Object} options.storageRouter The Memory Core storage router — supplies `ready()` +
 * `getMemoryCollection()` / `getSummaryCollection()`.
 * @param {Number} options.expectedDimension The configured embedding dimension (read at the orchestrator use-site).
 * @param {String} options.serviceId The Memory Core compose-service identifier.
 * @param {{memory?: String, session?: String}} [options.collectionNames] Configured Memory Core collection names.
 * @param {Number} [options.sampleSize=100] Vectors to sample per collection.
 * @param {Function} [options.auditFn] The dimension-audit primitive — passed through to the gatherer; injectable for tests.
 * @returns {Function} `async (observedAt) => Promise<{diagnosis: Object|null, probe: Object, failedCollections: String[], incompleteCollections: String[]}>`
 */
export function createLiveDimensionConsistencyOutcomeGatherer({
    storageRouter,
    expectedDimension,
    serviceId,
    collectionNames = {memory: 'neo-agent-memory', session: 'neo-agent-sessions'},
    sampleSize      = 100,
    auditFn         = auditCollectionVectorDimensions
} = {}) {
    const targets = [
        {getter: 'getMemoryCollection',  collectionName: collectionNames.memory  || 'neo-agent-memory'},
        {getter: 'getSummaryCollection', collectionName: collectionNames.session || 'neo-agent-sessions'}
    ];

    return async observedAt => {
        try {
            await storageRouter.ready();
        } catch (error) {
            const probeError        = error?.message ?? String(error),
                  failedCollections = targets.map(target => target.collectionName);

            return {
                diagnosis            : null,
                probe                : {status: 'probe-unavailable', probeError, failedCollections},
                failedCollections,
                incompleteCollections: []
            };
        }

        const samples = [];

        for (const {getter, collectionName} of targets) {
            let collection;

            try {
                collection = await storageRouter[getter]();
            } catch (error) {
                samples.push({
                    collection           : collectionName,
                    expectedDimension,
                    mismatchedVectorCount: 0,
                    sampledCount         : 0,
                    error                : error?.message ?? String(error)
                });
                continue;
            }

            try {
                samples.push(await auditFn({collection, collectionName, expectedDimension, sampleSize}));
            } catch (error) {
                samples.push({
                    collection           : collectionName,
                    expectedDimension,
                    mismatchedVectorCount: 0,
                    sampledCount         : 0,
                    error                : error?.message ?? String(error)
                });
            }
        }

        return {
            diagnosis: buildDimensionConsistencyDiagnosis({samples, observedAt, serviceId}),
            ...summarizeDimensionSamples(samples)
        };
    };
}

/**
 * @summary Builds the live-Chroma dimension-consistency diagnosis gatherer returning only the diagnosis (or null).
 *
 * @param {Object} options
 * @param {Object} options.storageRouter The Memory Core storage router — supplies `ready()` +
 * `getMemoryCollection()` / `getSummaryCollection()`.
 * @param {Number} options.expectedDimension The configured embedding dimension (read at the orchestrator use-site).
 * @param {String} options.serviceId The Memory Core compose-service identifier.
 * @param {{memory?: String, session?: String}} [options.collectionNames] Configured Memory Core collection names.
 * @param {Function} [options.auditFn] The dimension-audit primitive — passed through to the gatherer; injectable for tests.
 * @returns {Function} `async (observedAt) => Promise<Object|null>` — a dimension-mismatch recovery-diagnosis or null.
 */
export function createLiveDimensionConsistencyGatherer(options = {}) {
    const gatherOutcome = createLiveDimensionConsistencyOutcomeGatherer(options);

    return async observedAt => (await gatherOutcome(observedAt)).diagnosis;
}
